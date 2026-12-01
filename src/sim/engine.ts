import { Rng } from './rng'
import type { Category, GameConfig, GameState, OpType } from './types'
import { initWeather, tickWeather } from './weather'
import { applySpeedModes, initAirfields, recoverAsset, spawnAssetAircraft, stepAssets } from './assets'
import { ASSET_TYPES } from './data/aircraftTypes'
import { makeRadars, maintainTracks, stepRadars } from './radar'
import { stepSensors } from './sensors'
import { stepAircraft } from './aircraft'
import { airborneCivil, fileFlight, launchFlight, planDraft, plansPending, populate, targetCount } from './traffic'
import { classifyTracks, declare, inADIZ, interrogate, queryAtc, queryRegistry, runScheduled } from './identification'
import { abortOp, createOp, stepOps, type OpSpec } from './operations'
import { ackIncident } from './incidents'
import { assessIntel, directorStep, dispatchEngineers, eventScheduled, monitorIncidents, notifyAirfield, spawnEvent, stepRadarHealth } from './events'
import { newLedger } from './scoring'
import { say, rt } from './comms'
import { evaluateObjectives, scenarioScheduled, setupScenario } from './scenarios'
import { missionStep, setupMission } from './campaign'
import { hostileDirector, initBatteries, samFire, scheduledCombat, spawnRaid, stepCombat, warn } from './combat'

export type Command =
  | { c: 'declare'; trackId: string; cat: Category | 'CLEAR' | 'CLUTTER' }
  | { c: 'registry'; trackId: string } | { c: 'atc'; trackId: string } | { c: 'interrogate'; trackId: string }
  | { c: 'ack'; incidentId: string } | { c: 'alertAirfield'; incidentId: string }
  | { c: 'op'; spec: OpSpec } | { c: 'abortOp'; opId: string }
  | { c: 'readiness'; assetId: string; state: 'R5' | 'R30' | 'R60' }
  | { c: 'engineers'; radarId: string; kind: 'REPAIR' | 'PM' }
  | { c: 'intel'; id: string; verdict: 'CREDIBLE' | 'DOUBTFUL' | 'DISREGARD'; trackId?: string }
  | { c: 'watch'; trackId: string; on: boolean }
  | { c: 'spawn'; event: string }
  | { c: 'closeAirfield'; icao: string; open: boolean }
  | { c: 'warn'; trackId: string } | { c: 'samFire'; batteryId: string; trackId: string } | { c: 'samAuto'; batteryId: string; on: boolean } | { c: 'raid'; size: number } | { c: 'speedMode'; assetId: string; mode: 'AUTO' | 'ECO' | 'CRUISE' | 'MAX' }

export const defaultConfig = (over: Partial<GameConfig> = {}): GameConfig => ({
  mode: 'COMBAT', seed: 1998, startHour: 6, traffic: 1, weather: 'CLEAR', complexity: 0.6, radarOff: [], incidents: true, tension0: 0.03, prepSeconds: 0, maxAssetsDown: 0, growth: true,
  assetsEnabled: true, radarFaults: true, intel: true, fastStart: false, ...over,
})

export function createState(cfg: GameConfig): GameState {
  const startT = cfg.startHour * 3600
  const st: GameState = {
    t: startT, startT, tick: 0, cfg, rng: new Rng(cfg.seed), nextId: 0, aircraft: {}, plans: {}, squawkInUse: new Set(), tracks: {}, trackByEntity: {}, trackNum: 0,
    radars: [], weather: null as never, assets: {}, airfields: {}, ops: {}, messages: [], intel: [], incidents: [], score: newLedger(), tension: cfg.tension0,
    engineersFree: 3, engineersTotal: 3, nextSpawn: 0, nextEvent: startT + (cfg.mode === 'INSTANT' ? 20 : 420), nextIntel: startT + 600, scheduled: [], pending: [], events: [], ended: false, paused: false,
    objectives: [], flags: {}, stats: { spawned: 0, removed: 0, maxTracks: 0 },
    batteries: [], missiles: [], airspace: 100, coins: 0, splashes: 0, coinLog: [],
  }
  st.weather = initWeather(st)
  initAirfields(st)
  st.radars = makeRadars(st)
  initBatteries(st)
  populate(st, Math.round(78 * cfg.traffic * (0.35 + 0.65 * 0.8)))
  return st
}

export class SimEngine {
  st: GameState
  constructor(cfg: GameConfig) { this.st = createState(cfg) }
  dispatch(cmd: Command): string | null { return dispatch(this.st, cmd) }
  step(n = 1) { for (let i = 0; i < n; i++) tick(this.st) }
  /** Warm-up: run silently so radar tracks exist when the watch begins. */
  warm(seconds: number) { for (let i = 0; i < seconds; i++) tick(this.st); this.st.t = this.st.startT; this.st.tick = 0; this.st.events.length = 0; this.st.messages.length = 0
    for (const tr of Object.values(this.st.tracks)) { tr.created = this.st.t; tr.unknownSince = tr.unknownSince === null ? null : this.st.t }
    this.st.score = newLedger(); this.st.incidents = []; this.st.pending = []
    // scenario scripting starts once the picture has formed, so opening incidents are not wiped
    setupScenario(this.st)
    setupMission(this.st)
    if (this.st.cfg.hostiles || this.st.cfg.mission || this.st.cfg.tutorial) { startTankers(this.st); startCap(this.st) } }
}

export function dispatch(st: GameState, cmd: Command): string | null {
  switch (cmd.c) {
    case 'declare': declare(st, cmd.trackId, cmd.cat); return null
    case 'registry': queryRegistry(st, cmd.trackId); return null
    case 'atc': queryAtc(st, cmd.trackId); return null
    case 'interrogate': interrogate(st, cmd.trackId); return null
    case 'ack': ackIncident(st, cmd.incidentId); return null
    case 'alertAirfield': notifyAirfield(st, cmd.incidentId); return null
    case 'op': { const r = createOp(st, cmd.spec); if (!r.ok) { say(st, { channel: 'OPS', from: 'SYSTEM', to: 'OPS', text: `Tasking rejected: ${r.error}`, voice: 'SYSTEM', sev: 'PRIORITY', speak: false }); return r.error } st.events.push({ type: 'ui', name: 'opCreated:' + r.id }); return null }
    case 'abortOp': abortOp(st, cmd.opId); return null
    case 'readiness': { const a = st.assets[cmd.assetId]; if (a) a.readiness = cmd.state; return null }
    case 'engineers': return dispatchEngineers(st, cmd.radarId, cmd.kind)
    case 'intel': assessIntel(st, cmd.id, cmd.verdict, cmd.trackId); return null
    case 'watch': { const t = st.tracks[cmd.trackId]; if (t) t.watch = cmd.on; return null }
    case 'spawn': spawnEvent(st, cmd.event); return null
    case 'warn': return warn(st, cmd.trackId)
    case 'samFire': return samFire(st, cmd.batteryId, cmd.trackId)
    case 'samAuto': { const b = st.batteries.find((x) => x.id === cmd.batteryId); if (b) b.auto = cmd.on; return null }
    case 'raid': spawnRaid(st, cmd.size); return null
    case 'speedMode': { const a = st.assets[cmd.assetId]; if (a) a.speedMode = cmd.mode; return null }
    case 'closeAirfield': { const af = st.airfields[cmd.icao]; if (af) { af.open = cmd.open; af.closedReason = cmd.open ? '' : 'Closed by operations' } return null }
  }
}

function closeFlight(st: GameState, id: string, why: 'landed' | 'exited') {
  const ac = st.aircraft[id]; if (!ac) return
  const plan = ac.planId ? st.plans[ac.planId] : null
  if (plan) { plan.status = 'CLOSED'; plan.aircraftId = null; st.squawkInUse.delete(plan.squawk) }
  delete st.aircraft[id]; st.stats.removed++
  if (why === 'exited' && plan && ac.role === 'AIRLINER' && st.stats.removed % 3 === 0) say(st, { channel: 'ATC', from: 'AREA CONTROL', to: 'OPS', text: `${rt(ac)} transferred to adjacent centre, leaving surveillance area.`, voice: 'CONTROLLER', speak: false, ref: ac.id })
}

export function tick(st: GameState) {
  const dt = 1
  st.t += dt; st.tick++
  // --- civil scheduling
  for (const p of Object.values(st.plans)) if (p.status === 'FILED' && p.etd <= st.t) {
    launchFlight(st, p, 0)
    if (st.tick > 5 && st.stats.spawned % 4 === 0 && p.role === 'AIRLINER') say(st, { channel: 'ATC', from: 'AREA CONTROL', to: 'OPS', text: `${p.callsign} ${p.dep}-${p.arr} ${p.typeId} airborne/entering, FL${Math.round(p.rfl / 100)}, squawk ${p.squawk}.`, voice: 'CONTROLLER', speak: false, ref: p.id })
  }
  if (st.tick % 3 === 0) {
    const want = targetCount(st)
    const have = airborneCivil(st) + plansPending(st) * 0.4
    if (have < want && st.rng.chance(Math.min(0.9, (want - have) / 28 + want / 3300 * 3))) { const d = planDraft(st); if (d) fileFlight(st, d, st.t + st.rng.range(120, 1500)) }
  }
  // --- movement
  for (const ac of Object.values(st.aircraft)) {
    if (ac.deviateAt && ac.kind === 'phenomenon' && st.t > ac.deviateAt) { delete st.aircraft[ac.id]; continue }
    const r = stepAircraft(st, ac, dt)
    if (r === 'landed') {
      if (ac.kind === 'asset') recoverAsset(st, st.assets[ac.id], ac.nav.dest!)
      else closeFlight(st, ac.id, 'landed')
    } else if (r === 'exited') closeFlight(st, ac.id, 'exited')
  }
  stepAssets(st, dt)
  stepOps(st, dt)
  applySpeedModes(st)
  stepCombat(st, dt)
  if (st.cfg.mission && st.flags.started) missionStep(st)
  if (st.tick % 5 === 0) tickWeather(st, 5)
  // --- surveillance
  stepRadars(st, dt)
  stepSensors(st)
  maintainTracks(st)
  classifyTracks(st)
  if (st.tick % 10 === 0) stepRadarHealth(st)
  // --- events and incidents
  directorStep(st)
  if (st.flags.started) hostileDirector(st)
  monitorIncidents(st)
  runScheduled(st, (fn, args) => { eventScheduled(st, fn, args); scenarioScheduled(st, fn); scheduledCombat(st, fn, args) })
  // --- bookkeeping
  if (st.tick % 5 === 0) {
    let live = 0
    for (const tr of Object.values(st.tracks)) {
      if (tr.dropped) continue
      live++
    }
    st.stats.maxTracks = Math.max(st.stats.maxTracks, live)
    // clean old plans / intel noise
    if (st.tick % 600 === 0) for (const [id, p] of Object.entries(st.plans)) if (p.status === 'CLOSED' && st.t - p.eta > 5400) delete st.plans[id]
    for (const af of Object.values(st.airfields)) if (af.alert && st.t > af.alert.until) af.alert = null
    if (st.cfg.intel && st.t >= st.nextIntel && st.cfg.incidents) { spawnEvent(st, 'noise'); st.nextIntel = st.t + st.rng.range(900, 2400) / (0.5 + st.tension) }
    evaluateObjectives(st)
  }
}

/** Air-to-air refuelling areas where tankers hold for the whole shift. */
export const AARA = [{ lat: 55.9, lon: -0.6 }, { lat: 53.7, lon: -0.4 }, { lat: 54.5, lon: -4.6 }, { lat: 52.3, lon: -3.0 }, { lat: 57.6, lon: -1.2 }]
export function startTankers(st: GameState) {
  let i = 0
  for (const a of Object.values(st.assets)) {
    const t = ASSET_TYPES[a.typeId]
    if (t.role !== 'TANKER' || a.status !== 'READY' || !a.locationId) continue
    const p = AARA[i++ % AARA.length]
    const ac = spawnAssetAircraft(st, a)
    ac.lat = p.lat + 0.1; ac.lon = p.lon; ac.alt = t.patrolAlt; ac.tgtAlt = t.patrolAlt; ac.gs = t.cruiseKt * 0.8; ac.phase = 'ENROUTE'
    createOp(st, { type: 'PATROL', assetId: a.id, point: p, radius: 15, durationMin: 9999 })
  }
  st.events = st.events.filter((e) => e.type !== 'msg')
}

/** CAP AT START upgrade: the best fighters begin the shift already on patrol. */
export const CAP_POINTS = [{ lat: 56.4, lon: -0.5 }, { lat: 54.2, lon: 0.6 }, { lat: 57.8, lon: -6.5 }]
export function startCap(st: GameState) {
  const n = st.cfg.upgrades?.capStart ?? 0; if (!n) return
  const ftrs = Object.values(st.assets).filter((a) => ASSET_TYPES[a.typeId].role === 'FIGHTER' && a.status === 'READY').sort((a, b) => ASSET_TYPES[b.typeId].maxKt * (b.maxMissiles + 1) - ASSET_TYPES[a.typeId].maxKt * (a.maxMissiles + 1))
  ftrs.slice(0, n).forEach((a, i) => {
    const t = ASSET_TYPES[a.typeId], p = CAP_POINTS[i % CAP_POINTS.length]
    const ac = spawnAssetAircraft(st, a)
    ac.lat = p.lat; ac.lon = p.lon; ac.alt = t.patrolAlt; ac.tgtAlt = t.patrolAlt; ac.gs = t.cruiseKt * 0.8; ac.phase = 'ENROUTE'
    createOp(st, { type: 'PATROL', assetId: a.id, point: p, radius: 20, durationMin: 60 })
  })
  st.events = st.events.filter((e) => e.type !== 'msg')
}
