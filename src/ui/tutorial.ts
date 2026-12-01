import { spawnEvent } from '../sim/events'
import { spawnRaid } from '../sim/combat'
import type { GameState, Track } from '../sim/types'
import { store } from './store'

export interface TStep {
  id: string; title: string
  text: (st: GameState, d: Record<string, any>) => string
  target?: string[]           // data-tut ids to highlight (first visible one wins)
  ring?: boolean              // pulse a ring around d.ent on the radar
  next?: boolean              // show a NEXT button
  enter?: (st: GameState, d: Record<string, any>) => void
  done?: (st: GameState, d: Record<string, any>) => boolean
}
const trackFor = (st: GameState, id?: string): Track | undefined => (id ? st.tracks[st.trackByEntity[id]] : undefined)
const ensureSpawn = (st: GameState, d: Record<string, any>, ev: string) => { if (d.ent && st.aircraft[d.ent]) return; const ac = spawnEvent(st, ev) as { id: string } | null | undefined; if (ac?.id) d.ent = ac.id }

export const STEPS: TStep[] = [
  { id: 'welcome', title: 'WELCOME, CONTROLLER', next: true, enter: () => { store.paused = true },
    text: () => 'You run the radar for the whole of the UK. Aircraft fly themselves — your job is to work out who they are, help anyone in trouble, and stop hostile raiders. This practice shift walks you through it. The clock is paused while you read.' },
  { id: 'map', title: 'MOVE THE RADAR', next: true, enter: (_, d) => { d.v0 = JSON.stringify(store.view); d.t0 = performance.now() },
    done: (_, d) => JSON.stringify(store.view) !== d.v0 && performance.now() - d.t0 > 1500,
    text: () => 'Drag the map to move it. Scroll the mouse wheel — or pinch on a touchscreen — to zoom in and out. Give it a try.' },
  { id: 'colours', title: 'READING THE RADAR', next: true, target: ['legend'],
    text: () => 'Every plane is colour-coded. WHITE is a normal flight. YELLOW is unknown — check it. PURPLE is suspicious. RED is a confirmed hostile. ORANGE is an emergency. GREEN planes are your own jets and tankers, and blue triangles are your missile batteries.' },
  { id: 'find', title: 'AN UNKNOWN AIRCRAFT', ring: true, target: ['check'],
    enter: (st, d) => { store.setSpeed(1); ensureSpawn(st, d, 'missing') },
    done: (st, d) => { ensureSpawn(st, d, 'missing'); const tr = trackFor(st, d.ent); if (tr && !d.centred) { d.centred = true; store.centreOn(tr, 260) } return !!tr && store.sel.track === tr.id },
    text: () => 'A YELLOW plane has appeared — it is squawking, but we have no flight plan for it. Click it on the radar (look for the pulsing ring), or press CHECK IT in the popup.' },
  { id: 'check', title: 'CHECK IT', target: ['check'], ring: true,
    done: (st, d) => !!trackFor(st, d.ent)?.checks.atc || !st.aircraft[d.ent],
    text: () => 'Press CHECK IT. Air traffic control and the aircraft register will answer over the radio in a few seconds — watch the CONTACT panel.' },
  { id: 'safe', title: 'MARK IT SAFE', target: ['safe'], ring: true,
    done: (st, d) => !!trackFor(st, d.ent)?.manual || !st.aircraft[d.ent],
    text: () => 'ATC knows this flight — its flight plan simply never reached us. Everything checks out, so press MARK SAFE. Correct calls earn Skycoins; marking a real threat as safe costs you.' },
  { id: 'emerg', title: 'MAYDAY!', target: ['alert'], ring: true,
    enter: (st, d) => { d.ent = undefined; ensureSpawn(st, d, '7700'); if (d.ent) { const tr = trackFor(st, d.ent); if (tr) store.centreOn(tr, 300) } },
    done: (st, d) => { if (!d.ent) return true; const inc = st.incidents.find((i) => i.entityId === d.ent); return !!inc && (inc.actioned || inc.closed !== null) },
    text: () => 'An airliner has declared an emergency — squawk 7700 — and is diverting to the nearest big airport. Press ALERT AIRPORT in the orange popup so the runway and fire crews are ready before it lands.' },
  { id: 'raid', title: 'FAST UNKNOWN INBOUND', target: ['scramble', 'sendjet'], ring: true,
    enter: (st, d) => { store.sel = {}; const r = spawnRaid(st, 1, 'BFJ', { target: 'Newcastle', from: 60, dist: 120 }); d.ent = r[0]?.id; store.centreOn({ lat: 55.6, lon: -0.2 }, 260) },
    done: (st, d) => !st.aircraft[d.ent] || Object.values(st.ops).some((o) => o.entityId === d.ent && o.status === 'ACTIVE') || !!trackFor(st, d.ent)?.hostile,
    text: () => 'Something fast with no transponder is heading for Newcastle — that is what a raider looks like. Press SCRAMBLE JET in the red popup (or select it and press SEND JET TO LOOK) to send an interceptor.' },
  { id: 'wait', title: 'INTERCEPT', target: ['speed4'], ring: true,
    done: (st, d) => !st.aircraft[d.ent] || !!trackFor(st, d.ent)?.hostile,
    text: () => 'Your jet is on its way — the dashed green line shows where it is heading. Press 4x to speed up time while it closes in for a visual identification.' },
  { id: 'engage', title: 'WEAPONS FREE', target: ['engage'], ring: true,
    enter: () => store.setSpeed(1),
    done: (st, d) => st.splashes > 0 || !st.aircraft[d.ent],
    text: () => 'Your pilot confirms it: a hostile jet ignoring all calls. You can only fire at aircraft confirmed hostile like this — never at civil traffic. Press ENGAGE WITH JET.' },
  { id: 'result', title: 'DEBRIEF', next: true, enter: () => store.setSpeed(1),
    text: (st) => (st.splashes > 0 ? 'SPLASH! Target destroyed before it reached Newcastle. ' : 'The raider got away this time — in a real shift, scramble earlier and use MAX speed. ') + 'Tip: if a raider is not yet confirmed hostile, WARN / ORDER AWAY with a jet alongside — many turn back, and the ones that refuse become fair game. Missile batteries can fire too when a hostile flies into their ring.' },
  { id: 'jets', title: 'YOUR AIRCRAFT', next: true, target: ['sorties'],
    done: () => !!store.sel.asset,
    text: () => 'GREEN planes are yours. Click one (or a row in SORTIES) to see its fuel, missiles and orders. Fighters have four speeds: AUTO (full speed when intercepting), MAX (fastest, burns fuel), CRUISE and ECO (slower, saves fuel). Tankers stay airborne all shift — when a jet runs low, a popup lets you SEND TANKER.' },
  { id: 'more', title: 'BETWEEN SHIFTS', next: true,
    text: () => 'Every shift earns Skycoins and experience. Spend them in the SHOP on faster jets, missile batteries, ground radars and upgrades — they are placed in the best spots automatically. Play the CAMPAIGN for ten story missions, or FREE SHIFT for endless raids. Good luck, controller!' },
]
export const TUTORIAL_REWARD = 500

/** Called every frame by the store while the tutorial runs. */
export function tutTick() {
  const st = store.st, t = store.tut; if (!st || !t) return
  const step = STEPS[t.i]; if (!step) return
  if (!t.entered) { t.entered = true; step.enter?.(st, t.d) }
  store.tutRing = step.ring ? (t.d.ent as string | undefined) ?? null : null
  if (step.done?.(st, t.d)) advance()
}
export function advance() {
  const t = store.tut; if (!t) return
  if (t.i >= STEPS.length - 1) { store.finishTutorial(); return }
  const keep = t.d.ent
  t.i++; t.entered = false; t.d = { ent: STEPS[t.i].id === 'check' || STEPS[t.i].id === 'safe' || STEPS[t.i].id === 'wait' || STEPS[t.i].id === 'engage' || STEPS[t.i].id === 'result' ? keep : undefined }
  store.notify()
}
store.tutTick = tutTick
