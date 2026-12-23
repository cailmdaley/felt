// The Fleet Map's gesture reducer: pointer events in, camera views and taps out.
//
// It never looks inside a view. A camera hands it `Moves`, the ways a
// finger can move that camera, so the same gestures drive any of them.
//
// One reducer serves mouse, pen and touch. Moves only record where each pointer
// is; the camera follows on `tick`, once per animation frame, from where each
// pointer was last applied to where it is now. A down, up or cancel first
// applies what the moves since the last tick recorded, then changes the
// pointer set, so no motion is lost and nothing jumps.
//
// A contact session runs from the first pointer down to the last pointer up.
// Its first two pointers are the active pair; a third and later finger is
// ignored until it leaves and is never promoted.
//
// Two gestures serve the hand that holds the phone: a double-tap held and
// dragged zooms with one thumb, and a tap with two fingers steps back out.
//
// Two fingers can mean three things, told apart by how they set out. Sliding up
// or down side by side leans the view, and until a finger leaves it does nothing
// else. Anything else pinches and drags, and a pinch does not turn the map until
// the fingers have plainly twisted; from there it turns with them.
//
// A hand that has no two fingers on the map turns and leans it in one: `orbit`,
// a drag with the mouse's other button or a key held, a scroll with a key held,
// or the compass. A trackpad that tells how its fingers twist sends them here as
// two fingers.
//
// A finger held still asks what is under it, as a mouse at rest does.

import type { Point } from './camera.js'

/** The ways a finger moves a camera whose views are `V`. */
export interface Moves<V> {
  /** Carry the ground under `from` to `to`. */
  pan(v: V, from: Point, to: Point): V
  /** Step back by the factor `f` (closer below 1); the ground under `p` stays there. */
  zoomAbout(v: V, p: Point, f: number): V
  /** From one finger pair to the next: zoom by their spread, pan by their midpoint, and turn by `twist`, radians clockwise. */
  pinch(v: V, a0: Point, b0: Point, a1: Point, b1: Point, twist: number): V
  /** Two fingers slid `dy` px down the screen: up leans the view toward the horizon, down toward straight above. */
  lean(v: V, dy: number): V
  /** Turn by the way across and lean by the way down of a hand that went `dx`, `dy` px; the ground under `p` stays there as it turns. */
  orbit(v: V, p: Point, dx: number, dy: number): V
}

export type PointerKind = 'mouse' | 'touch' | 'pen'

export type GestureEvent =
  /** `orbit`: a drag from here turns and leans the view and does not carry it. */
  | { type: 'down'; id: number; kind: PointerKind; p: Point; t: number; button: number; orbit?: boolean }
  | { type: 'move'; id: number; kind: PointerKind; p: Point; t: number }
  | { type: 'up'; id: number; p: Point; t: number }
  | { type: 'cancel'; id: number; t: number }
  /** Every pointer is gone at once: the page hid, the canvas resized, the map closed. */
  | { type: 'cancelAll'; t: number }
  | { type: 'tick'; t: number }
  /** `dy` in CSS px; `ctrl` marks a trackpad pinch. */
  | { type: 'wheel'; p: Point; dy: number; ctrl: boolean; t: number }
  /** A hand elsewhere than on the map, a scroll or the compass, went `dx`, `dy` px to turn and lean it about `p`. */
  | { type: 'orbit'; p: Point; dx: number; dy: number; t: number }

export type GestureEffect =
  | { type: 'tap'; p: Point; kind: PointerKind }
  | { type: 'doubleTap'; p: Point }
  /** Two fingers tapped together: step back out about their midpoint. */
  | { type: 'pairTap'; p: Point }
  | { type: 'hover'; p: Point }
  /** A finger held still. Lifting it selects nothing. */
  | { type: 'hold'; p: Point }

interface Track {
  id: number
  kind: PointerKind
  start: Point
  cur: Point
  applied: Point
}

/** `paired` is two fingers that have not yet shown what they mean; `scrolling` is an orbit from off the map that may go on. */
export type GestureMode =
  | 'idle'
  | 'pressed'
  | 'panning'
  | 'paired'
  | 'pinching'
  | 'twisting'
  | 'leaning'
  | 'zooming'
  | 'orbiting'
  | 'scrolling'
  | 'coasting'
  | 'waiting'

export interface GestureState {
  mode: GestureMode
  active: Track[]
  ignored: number[]
  tappable: boolean
  samples: { t: number; p: Point }[]
  /** Coast velocity, px/ms. */
  vel: Point
  /** Where the finger let go: a coast carries on from there. */
  from: Point
  /** When the coast was last advanced, or the last orbit from off the map came. */
  clock: number
  lastTap: { p: Point; t: number } | null
  /** This press is a double-tap's second: a drag from here zooms about where it began. */
  second: boolean
  /** Two fingers that landed together and have not moved. */
  pair: { p: Point; t: number } | null
  /** How far this pinch has twisted without turning the map, radians clockwise. */
  twisted: number
  /** This press turns and leans. */
  orbit: boolean
  /** When the first pointer came down. */
  since: number
  /** This press was held still long enough to ask what is under it. */
  asked: boolean
}

export interface GestureContext<V> {
  view: V
  moves: Moves<V>
}

export interface GestureResult<V> {
  state: GestureState
  view: V
  effects: GestureEffect[]
}

export const SLOP_TOUCH = 10
export const SLOP_MOUSE = 4
export const DOUBLE_TAP_MS = 300
export const DOUBLE_TAP_PX = 30
/** How long two fingers may rest and still have tapped together. */
export const PAIR_TAP_MS = 350
/** Px of thumb travel that zooms by a factor of e. */
export const THUMB_ZOOM_PX = 130
/** Two fingers mean something once they have moved this far together or apart, px. */
export const PAIR_SLOP = 6
/** How far one finger may go up or down alone before the other is taken to be holding still, px. */
export const PAIR_WAIT = 14
/** A pinch turns the map once it has twisted this far, radians. */
export const TWIST_SLOP = 0.18
/** How long a still finger waits before it is told what is under it. */
export const HOLD_MS = 500
/** An orbit from off the map is over once nothing more of it came for this long. */
export const ORBIT_REST_MS = 180
export const VELOCITY_WINDOW_MS = 80
/** Release speed above which a drag coasts, px/ms. */
export const COAST_START = 0.25
/** A coast never starts faster than this, px/ms, however hard the flick. */
export const COAST_MAX = 3
/** Speed below which a coast stops, px/ms. */
export const COAST_STOP = 0.02
/** Time constant of the coast's exponential decay, ms. */
export const COAST_TAU = 325
export const WHEEL_ZOOM = 0.0011
export const PINCH_WHEEL_ZOOM = 0.01

export const IDLE: GestureState = {
  mode: 'idle',
  active: [],
  ignored: [],
  tappable: false,
  samples: [],
  vel: { x: 0, y: 0 },
  from: { x: 0, y: 0 },
  clock: 0,
  lastTap: null,
  second: false,
  pair: null,
  twisted: 0,
  orbit: false,
  since: 0,
  asked: false,
}

const slop = (kind: PointerKind): number => (kind === 'mouse' ? SLOP_MOUSE : SLOP_TOUCH)
const dist = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y)

/** How far the line from one finger to the other turned, radians clockwise, the short way round. */
function twistOf(a0: Point, b0: Point, a1: Point, b1: Point): number {
  const d = Math.atan2(b1.y - a1.y, b1.x - a1.x) - Math.atan2(b0.y - a0.y, b0.x - a0.x)
  return d - 2 * Math.PI * Math.round(d / (2 * Math.PI))
}

/** What two fingers mean by how they have moved since they landed; null while that could be anything. */
function meant(a: Track, b: Track): 'leaning' | 'pinching' | null {
  const da = { x: a.cur.x - a.start.x, y: a.cur.y - a.start.y }
  const db = { x: b.cur.x - b.start.x, y: b.cur.y - b.start.y }
  const both = { x: (da.x + db.x) / 2, y: (da.y + db.y) / 2 }
  const together = Math.hypot(both.x, both.y)
  const apart = Math.hypot(da.x - db.x, da.y - db.y) / 2
  if (Math.max(together, apart) < PAIR_SLOP) return null
  if (Math.abs(both.y) < 1.7 * Math.abs(both.x) || da.y * db.y < 0) return 'pinching'
  if (Math.min(Math.abs(da.y), Math.abs(db.y)) > PAIR_SLOP / 2 && apart < 0.6 * together) return 'leaning'
  // One finger sets out before the other: give the other a moment to follow.
  return Math.max(dist(a.cur, a.start), dist(b.cur, b.start)) < PAIR_WAIT ? null : 'pinching'
}

/** The view a double-tap at `p` flies to: twice as close, `p` kept in place. */
export function doubleTapView<V>(view: V, moves: Moves<V>, p: Point): V {
  return moves.zoomAbout(view, p, 0.5)
}

/** The view a two-finger tap at `p` flies to: twice as far, `p` kept in place. */
export function pairTapView<V>(view: V, moves: Moves<V>, p: Point): V {
  return moves.zoomAbout(view, p, 2)
}

/** Displacement over the last VELOCITY_WINDOW_MS of samples ending at `t`, in px/ms. */
function releaseVelocity(samples: { t: number; p: Point }[], t: number): Point {
  if (samples.length === 0) return { x: 0, y: 0 }
  const end = samples[samples.length - 1]
  let ref = samples[0]
  for (const s of samples) if (s.t <= t - VELOCITY_WINDOW_MS) ref = s
  const dt = t - ref.t
  if (dt <= 0) return { x: 0, y: 0 }
  return { x: (end.p.x - ref.p.x) / dt, y: (end.p.y - ref.p.y) / dt }
}

export function step<V>(state: GestureState, e: GestureEvent, ctx: GestureContext<V>): GestureResult<V> {
  const s: GestureState = { ...state, active: state.active.map(t => ({ ...t })), ignored: [...state.ignored], samples: [...state.samples] }
  const { moves } = ctx
  let view = ctx.view
  const effects: GestureEffect[] = []

  /** Apply the motion the moves since the last tick recorded. */
  const flush = (): void => {
    if (s.mode === 'panning' && s.active.length === 1) {
      const [a] = s.active
      if (a.applied === a.cur) return
      view = moves.pan(view, a.applied, a.cur)
      a.applied = a.cur
    } else if (s.mode === 'zooming' && s.active.length === 1) {
      // Down comes closer, up steps back, as on every map a thumb has learned.
      const [a] = s.active
      if (a.applied === a.cur) return
      view = moves.zoomAbout(view, a.start, Math.exp((a.applied.y - a.cur.y) / THUMB_ZOOM_PX))
      a.applied = a.cur
    } else if (s.mode === 'orbiting' && s.active.length === 1) {
      const [a] = s.active
      if (a.applied === a.cur) return
      view = moves.orbit(view, a.start, a.cur.x - a.applied.x, a.cur.y - a.applied.y)
      a.applied = a.cur
    } else if (s.active.length === 2) {
      const [a, b] = s.active
      if (a.applied === a.cur && b.applied === b.cur) return
      if (s.mode === 'paired') {
        const now = meant(a, b)
        if (!now) return
        s.mode = now
      }
      if (s.mode === 'leaning') {
        view = moves.lean(view, (a.cur.y - a.applied.y + b.cur.y - b.applied.y) / 2)
      } else {
        const twist = twistOf(a.applied, b.applied, a.cur, b.cur)
        let turn = s.mode === 'twisting' ? twist : 0
        s.twisted += twist
        if (s.mode !== 'twisting' && Math.abs(s.twisted) > TWIST_SLOP) {
          // A slow frame brings much of the twist at once: only what makes it plain is not turned.
          s.mode = 'twisting'
          turn = s.twisted - Math.sign(s.twisted) * TWIST_SLOP
        }
        view = moves.pinch(view, a.applied, b.applied, a.cur, b.cur, turn)
      }
      a.applied = a.cur
      b.applied = b.cur
    }
  }

  /** The active pointer `id` left; carry on with what remains. */
  const leave = (id: number, t: number, released: boolean): void => {
    const gone = s.active.find(a => a.id === id)!
    s.active = s.active.filter(a => a.id !== id)
    if (s.active.length === 1) {
      const [survivor] = s.active
      survivor.applied = survivor.cur
      s.mode = 'panning'
      s.samples = [{ t, p: survivor.cur }]
      return
    }
    if (s.ignored.length) {
      s.mode = 'waiting'
      return
    }
    if (released && s.mode === 'panning') {
      const vel = releaseVelocity(s.samples, t)
      const speed = Math.hypot(vel.x, vel.y)
      if (speed > COAST_START) {
        const k = Math.min(1, COAST_MAX / speed)
        s.mode = 'coasting'
        s.vel = { x: vel.x * k, y: vel.y * k }
        s.from = gone.cur
        s.clock = t
        s.samples = []
        return
      }
    }
    s.mode = 'idle'
    s.samples = []
  }

  switch (e.type) {
    case 'down': {
      if (e.kind === 'mouse' && e.button !== 0 && !e.orbit) break
      if (s.active.some(a => a.id === e.id) || s.ignored.includes(e.id)) break
      const track: Track = { id: e.id, kind: e.kind, start: e.p, cur: e.p, applied: e.p }
      if (s.mode === 'waiting' || s.active.length === 2) {
        flush()
        s.ignored.push(e.id)
        s.tappable = false
        s.pair = null
        break
      }
      if (s.active.length === 0) {
        s.tappable = s.mode !== 'coasting' && e.button === 0
        s.second = e.kind !== 'mouse' && s.lastTap !== null && e.t - s.lastTap.t <= DOUBLE_TAP_MS && dist(e.p, s.lastTap.p) <= DOUBLE_TAP_PX
        s.pair = null
        s.orbit = Boolean(e.orbit)
        s.since = e.t
        s.asked = false
        s.mode = 'pressed'
        s.active = [track]
        s.samples = [{ t: e.t, p: e.p }]
        s.vel = { x: 0, y: 0 }
        break
      }
      flush()
      s.pair =
        s.mode === 'pressed' && s.tappable && e.t - (s.samples[0]?.t ?? e.t) <= DOUBLE_TAP_MS
          ? { p: { x: (s.active[0].cur.x + e.p.x) / 2, y: (s.active[0].cur.y + e.p.y) / 2 }, t: e.t }
          : null
      // A wobble within slop never moved the camera; the pinch starts from where the finger is.
      s.active[0].start = s.active[0].applied = s.active[0].cur
      s.active.push(track)
      s.mode = 'paired'
      s.twisted = 0
      s.tappable = false
      s.lastTap = null
      s.samples = []
      break
    }
    case 'move': {
      const a = s.active.find(x => x.id === e.id)
      if (a) {
        a.cur = e.p
        if (s.pair && dist(a.cur, a.start) > slop(a.kind)) s.pair = null
        if (s.active.length === 1) {
          const last = s.samples[s.samples.length - 1]
          if (!last || last.t !== e.t) s.samples.push({ t: e.t, p: e.p })
          else s.samples[s.samples.length - 1] = { t: e.t, p: e.p }
          if (s.samples.length > 32) s.samples.shift()
        }
        if (s.mode === 'pressed' && dist(a.cur, a.start) > slop(a.kind)) {
          s.mode = s.orbit ? 'orbiting' : s.second ? 'zooming' : 'panning'
          s.tappable = false
          s.lastTap = null
        }
      } else if (!s.ignored.includes(e.id) && e.kind === 'mouse' && s.mode === 'idle') {
        effects.push({ type: 'hover', p: e.p })
      }
      break
    }
    case 'up':
    case 'cancel': {
      if (s.ignored.includes(e.id)) {
        s.ignored = s.ignored.filter(id => id !== e.id)
        if (s.mode === 'waiting' && s.ignored.length === 0) s.mode = 'idle'
        break
      }
      const a = s.active.find(x => x.id === e.id)
      if (!a) break
      flush()
      if (e.type === 'cancel') {
        s.tappable = false
        s.lastTap = null
        s.pair = null
        leave(e.id, e.t, false)
        break
      }
      // A frame that came late may have told a quick tap what is under it; it is still a tap.
      if (s.mode === 'pressed' && s.asked && e.t - s.since >= HOLD_MS) s.lastTap = null
      else if (s.mode === 'pressed' && s.tappable) {
        const p = a.start
        if (s.lastTap && e.t - s.lastTap.t <= DOUBLE_TAP_MS && dist(p, s.lastTap.p) <= DOUBLE_TAP_PX) {
          effects.push({ type: 'doubleTap', p })
          s.lastTap = null
        } else {
          effects.push({ type: 'tap', p, kind: a.kind })
          s.lastTap = { p, t: e.t }
        }
      }
      if (s.pair && s.active.length === 1) {
        if (e.t - s.pair.t <= PAIR_TAP_MS) effects.push({ type: 'pairTap', p: s.pair.p })
        s.pair = null
      }
      leave(e.id, e.t, true)
      break
    }
    case 'cancelAll': {
      return { state: IDLE, view, effects }
    }
    case 'tick': {
      flush()
      if (s.mode === 'scrolling' && e.t - s.clock > ORBIT_REST_MS) s.mode = 'idle'
      if (s.mode === 'pressed' && s.tappable && !s.second && !s.asked && s.active[0].kind !== 'mouse' && e.t - s.since >= HOLD_MS) {
        s.asked = true
        effects.push({ type: 'hold', p: s.active[0].cur })
      }
      if (s.mode === 'coasting') {
        const dt = e.t - s.clock
        if (dt > 0) {
          const a = Math.exp(-dt / COAST_TAU)
          const d = { x: s.vel.x * COAST_TAU * (1 - a), y: s.vel.y * COAST_TAU * (1 - a) }
          view = moves.pan(view, s.from, { x: s.from.x + d.x, y: s.from.y + d.y })
          s.vel = { x: s.vel.x * a, y: s.vel.y * a }
          s.clock = e.t
          if (Math.hypot(s.vel.x, s.vel.y) < COAST_STOP) {
            s.mode = 'idle'
            s.vel = { x: 0, y: 0 }
          }
        }
      }
      break
    }
    case 'wheel': {
      view = moves.zoomAbout(view, e.p, Math.exp(e.dy * (e.ctrl ? PINCH_WHEEL_ZOOM : WHEEL_ZOOM)))
      s.lastTap = null
      if (s.mode === 'coasting') {
        s.mode = 'idle'
        s.vel = { x: 0, y: 0 }
      }
      break
    }
    case 'orbit': {
      view = moves.orbit(view, e.p, e.dx, e.dy)
      s.lastTap = null
      if (s.active.length === 0 && s.ignored.length === 0) {
        s.mode = 'scrolling'
        s.vel = { x: 0, y: 0 }
        s.clock = e.t
      }
      break
    }
  }
  return { state: s, view, effects }
}

/** Whether the reducer is moving the camera or holding a pointer. */
export function busy(state: GestureState): boolean {
  return state.mode !== 'idle'
}
