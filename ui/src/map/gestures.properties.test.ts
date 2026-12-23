// The gesture reducer's laws, over random pointer streams.
//
// Streams mix one to five pointer ids, moves, ups and cancels in any order,
// unknown ids, wheel turns, ticks and whole-session cancels, the way browsers
// actually deliver them: one finger at a time, coalesced, out of order.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import type { Point } from './camera.js'
import {
  COAST_STOP,
  COAST_TAU,
  DOUBLE_TAP_MS,
  HOLD_MS,
  TWIST_SLOP,
  IDLE,
  SLOP_MOUSE,
  SLOP_TOUCH,
  doubleTapView,
  THUMB_ZOOM_PX,
  step,
  type GestureEffect,
  type GestureEvent,
  type GestureResult,
  type GestureState,
  type PointerKind,
} from './gestures.js'
import { screenToTable, tableMoves, type TableView } from './tableCamera.js'

const RUNS = 200
const opts = { seed: 20261205, numRuns: RUNS }
const vp = { w: 390, h: 844 }
const V0: TableView = { x: 10, z: -4, dist: 100, y: 1, turn: 0.6, tilt: 0 }
const BIG = 1e9
const movesTo = (maxDist: number) => tableMoves(vp, { minDist: 1e-6, maxDist, minX: -BIG, maxX: BIG, minZ: -BIG, maxZ: BIG })

const close = (a: number, b: number, tol = 1e-6) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tol)

/** The ground `v` shows at `p` is the ground `w` shows at `q`. */
const sameGround = (v: TableView, p: Point, w: TableView, q: Point) => {
  const [a, b] = [screenToTable(v, vp, p), screenToTable(w, vp, q)]
  close(a.x, b.x)
  close(a.z, b.z)
}

interface Run {
  results: GestureResult<TableView>[]
  before: GestureState[]
  views: TableView[]
}

function run(events: Iterable<GestureEvent>, state: GestureState = IDLE, view: TableView = V0, maxDist = 500, stopAtRest = false): Run {
  const results: GestureResult<TableView>[] = []
  const before: GestureState[] = []
  const views: TableView[] = [view]
  for (const e of events) {
    before.push(state)
    const r = step(state, e, { view, moves: movesTo(maxDist) })
    results.push(r)
    state = r.state
    view = r.view
    views.push(view)
    if (stopAtRest && e.type === 'tick' && state.mode === 'idle') break
  }
  return { results, before, views }
}

const last = (r: Run) => r.results[r.results.length - 1]
const effectsOf = (r: Run): GestureEffect[] => r.results.flatMap(x => x.effects)
const taps = (r: Run) => effectsOf(r).filter(e => e.type === 'tap' || e.type === 'doubleTap')

// ── Streams ──────────────────────────────────────────────────────────────────

const point = fc.record({ x: fc.double({ min: 0, max: vp.w, noNaN: true }), y: fc.double({ min: 0, max: vp.h, noNaN: true }) })
const kind = fc.constantFrom<PointerKind>('touch', 'touch', 'touch', 'pen', 'mouse')

const op = fc.record({
  type: fc.constantFrom('down', 'down', 'move', 'move', 'move', 'move', 'up', 'up', 'cancel', 'tick', 'tick', 'wheel', 'orbit', 'cancelAll'),
  id: fc.integer({ min: 1, max: 5 }),
  kind,
  p: point,
  dt: fc.integer({ min: 0, max: 60 }),
  dy: fc.double({ min: -300, max: 300, noNaN: true }),
  ctrl: fc.boolean(),
  button: fc.constantFrom(0, 0, 0, 1, 2),
  orbit: fc.boolean(),
})
type Op = typeof op extends fc.Arbitrary<infer T> ? T : never

function toEvents(ops: Op[]): GestureEvent[] {
  let t = 1000
  const kinds = new Map<number, PointerKind>()
  return ops.map((o): GestureEvent => {
    t += o.dt
    switch (o.type) {
      case 'down':
        kinds.set(o.id, o.kind)
        return { type: 'down', id: o.id, kind: o.kind, p: o.p, t, button: o.button, orbit: o.orbit && o.kind === 'mouse' }
      case 'move':
        return { type: 'move', id: o.id, kind: kinds.get(o.id) ?? o.kind, p: o.p, t }
      case 'up':
        return { type: 'up', id: o.id, p: o.p, t }
      case 'cancel':
        return { type: 'cancel', id: o.id, t }
      case 'tick':
        return { type: 'tick', t }
      case 'wheel':
        return { type: 'wheel', p: o.p, dy: o.dy, ctrl: o.ctrl, t }
      case 'orbit':
        return { type: 'orbit', p: o.p, dx: o.dy, dy: -o.dy / 2, t }
      default:
        return { type: 'cancelAll', t }
    }
  })
}

const stream = fc.array(op, { minLength: 1, maxLength: 60 }).map(toEvents)

/** Lift every pointer, then tick for up to twenty seconds. */
function* drain(events: GestureEvent[]): Generator<GestureEvent> {
  let t = events.length ? events[events.length - 1].t : 0
  for (let id = 1; id <= 5; id++) yield { type: 'up', id, p: { x: 0, y: 0 }, t: ++t }
  for (let i = 0; i < 1250; i++) yield { type: 'tick', t: (t += 16) }
}

describe('any stream', () => {
  it('never throws, and comes to rest once every pointer leaves', () => {
    fc.assert(
      fc.property(stream, events => {
        const streamRun = run(events)
        const r = run(drain(events), last(streamRun).state, last(streamRun).view, 0.5, true)
        expect(last(r).state.mode).toBe('idle')
        expect(last(r).state.active).toEqual([])
        expect(last(r).state.ignored).toEqual([])
        for (const v of [...streamRun.views, ...r.views]) expect(Number.isFinite(v.x) && Number.isFinite(v.z) && v.dist > 0).toBe(true)
      }),
      opts,
    )
  })

  it('moves the camera at a down, up or cancel only by what the moves since the last tick recorded', () => {
    fc.assert(
      fc.property(stream, events => {
        const ticked = events.flatMap(e =>
          e.type === 'down' || e.type === 'up' || e.type === 'cancel' ? [{ type: 'tick', t: e.t } as GestureEvent, e] : [e],
        )
        const r = run(ticked)
        ticked.forEach((e, i) => {
          if (e.type === 'down' || e.type === 'up' || e.type === 'cancel') expect(r.views[i + 1]).toEqual(r.views[i])
        })
      }),
      opts,
    )
  })

  it('never lets an ignored finger move the camera, whatever the order of its events', () => {
    fc.assert(
      fc.property(stream, events => {
        const r = run(events)
        events.forEach((e, i) => {
          if (e.type !== 'move' && e.type !== 'up' && e.type !== 'cancel') return
          if (!r.before[i].ignored.includes(e.id)) return
          expect(r.views[i + 1]).toEqual(r.views[i])
          if (e.type === 'move') expect(r.results[i].state).toEqual(r.before[i])
        })
      }),
      opts,
    )
  })
})

// ── Taps ─────────────────────────────────────────────────────────────────────

const within = (r: number) =>
  fc.record({ a: fc.double({ min: 0, max: 2 * Math.PI, noNaN: true }), d: fc.double({ min: 0, max: r, noNaN: true }) })

describe('taps', () => {
  it('an isolated press within slop is exactly one tap, at the press', () => {
    fc.assert(
      fc.property(kind, point, fc.array(within(1), { maxLength: 8 }), fc.integer({ min: 0, max: 2000 }), (k, p, wobble, hold) => {
        const s = k === 'mouse' ? SLOP_MOUSE : SLOP_TOUCH
        const events: GestureEvent[] = [{ type: 'down', id: 7, kind: k, p, t: 0, button: 0 }]
        wobble.forEach((w, i) =>
          events.push({ type: 'move', id: 7, kind: k, p: { x: p.x + Math.cos(w.a) * w.d * s, y: p.y + Math.sin(w.a) * w.d * s }, t: i + 1 }),
        )
        events.push({ type: 'up', id: 7, p, t: hold + 10 })
        const r = run(events)
        expect(taps(r)).toEqual([{ type: 'tap', p, kind: k }])
        expect(r.views.every(v => v === V0)).toBe(true)
      }),
      opts,
    )
  })

  const session = fc.oneof(
    // Two pointers down together, released in either order.
    fc.tuple(point, point, fc.boolean()).map(([a, b, flip]): GestureEvent[] => [
      { type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 },
      { type: 'down', id: 2, kind: 'touch', p: b, t: 5, button: 0 },
      { type: 'up', id: flip ? 1 : 2, p: flip ? a : b, t: 40 },
      { type: 'up', id: flip ? 2 : 1, p: flip ? b : a, t: 60 },
    ]),
    // A finger that passed slop, even if it came back.
    fc.tuple(point, fc.double({ min: SLOP_TOUCH + 0.5, max: 200, noNaN: true })).map(([a, d]): GestureEvent[] => [
      { type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 },
      { type: 'move', id: 1, kind: 'touch', p: { x: a.x + d, y: a.y }, t: 20 },
      { type: 'move', id: 1, kind: 'touch', p: a, t: 40 },
      { type: 'up', id: 1, p: a, t: 60 },
    ]),
    // A cancelled pointer.
    point.map((a): GestureEvent[] => [
      { type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 },
      { type: 'cancel', id: 1, t: 30 },
    ]),
    // A press that stopped a coast.
    point.map((a): GestureEvent[] => [
      { type: 'down', id: 1, kind: 'touch', p: { x: 100, y: 400 }, t: 0, button: 0 },
      { type: 'move', id: 1, kind: 'touch', p: { x: 140, y: 400 }, t: 16 },
      { type: 'move', id: 1, kind: 'touch', p: { x: 180, y: 400 }, t: 32 },
      { type: 'up', id: 1, p: { x: 180, y: 400 }, t: 33 },
      { type: 'tick', t: 50 },
      { type: 'down', id: 2, kind: 'touch', p: a, t: 60, button: 0 },
      { type: 'up', id: 2, p: a, t: 90 },
    ]),
  )

  it('no tap comes from a session with two fingers, a drag, a cancel, or a press that stopped a coast; a later tap still works', () => {
    fc.assert(
      fc.property(session, point, (events, q) => {
        const r = run(events)
        expect(taps(r)).toEqual([])
        const later = step(last(r).state, { type: 'down', id: 9, kind: 'touch', p: q, t: 5000, button: 0 }, { view: V0, moves: movesTo(1000) })
        const up = step(later.state, { type: 'up', id: 9, p: q, t: 5050 }, { view: V0, moves: movesTo(1000) })
        expect(up.effects).toEqual([{ type: 'tap', p: q, kind: 'touch' }])
      }),
      opts,
    )
  })

  it('a quick second tap nearby is only a double-tap, which halves the distance about the point; a third tap is a tap again', () => {
    fc.assert(
      fc.property(point, within(30), fc.integer({ min: 20, max: DOUBLE_TAP_MS - 30 }), (p, w, gap) => {
        const q = { x: p.x + Math.cos(w.a) * w.d, y: p.y + Math.sin(w.a) * w.d }
        const tap = (id: number, at: Point, t: number): GestureEvent[] => [
          { type: 'down', id, kind: 'touch', p: at, t, button: 0 },
          { type: 'up', id, p: at, t: t + 20 },
        ]
        const r = run([...tap(1, p, 0), ...tap(2, q, 20 + gap), ...tap(3, p, 60 + 2 * gap)])
        expect(taps(r).map(e => e.type)).toEqual(['tap', 'doubleTap', 'tap'])
        const dbl = taps(r)[1] as { type: 'doubleTap'; p: Point }
        expect(dbl.p).toEqual(q)
        const to = doubleTapView(V0, movesTo(BIG), q)
        close(to.dist, V0.dist / 2, 1e-12)
        sameGround(to, q, V0, q)
      }),
      opts,
    )
  })

  it('a double-tap held and dragged zooms about where it landed, down for closer, and is no tap of its own', () => {
    fc.assert(
      fc.property(point, fc.double({ min: SLOP_TOUCH + 1, max: 150, noNaN: true }), fc.boolean(), (p, d, down) => {
        const dy = down ? d : -d
        const r = run([
          { type: 'down', id: 1, kind: 'touch', p, t: 0, button: 0 },
          { type: 'up', id: 1, p, t: 40 },
          { type: 'down', id: 2, kind: 'touch', p, t: 160, button: 0 },
          { type: 'move', id: 2, kind: 'touch', p: { x: p.x, y: p.y + dy / 2 }, t: 180 },
          { type: 'tick', t: 181 },
          { type: 'move', id: 2, kind: 'touch', p: { x: p.x, y: p.y + dy }, t: 200 },
          { type: 'tick', t: 201 },
          { type: 'up', id: 2, p: { x: p.x, y: p.y + dy }, t: 210 },
        ], IDLE, V0, BIG)
        expect(taps(r).map(e => e.type)).toEqual(['tap'])
        const v = r.views[r.views.length - 1]
        close(v.dist, V0.dist * Math.exp(-dy / THUMB_ZOOM_PX), 1e-9)
        sameGround(v, p, V0, p)
        expect(last(r).state.mode).toBe('idle')
      }),
      opts,
    )
  })

  it('two fingers that land and lift together tap as a pair; a spread, a rest or a third finger does not', () => {
    const pairTaps = (events: GestureEvent[]) => effectsOf(run(events)).filter(e => e.type === 'pairTap')
    fc.assert(
      fc.property(point, point, within(SLOP_TOUCH - 1), fc.boolean(), (a, b, w, flip) => {
        const down: GestureEvent[] = [
          { type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 },
          { type: 'down', id: 2, kind: 'touch', p: b, t: 30, button: 0 },
        ]
        const up = (t: number): GestureEvent[] => [
          { type: 'up', id: flip ? 1 : 2, p: flip ? a : b, t },
          { type: 'up', id: flip ? 2 : 1, p: flip ? b : a, t: t + 20 },
        ]
        const wobble: GestureEvent = { type: 'move', id: 1, kind: 'touch', p: { x: a.x + Math.cos(w.a) * w.d, y: a.y + Math.sin(w.a) * w.d }, t: 50 }
        expect(pairTaps([...down, wobble, ...up(120)])).toEqual([{ type: 'pairTap', p: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }])
        const spread: GestureEvent = { type: 'move', id: 1, kind: 'touch', p: { x: a.x + SLOP_TOUCH + 5, y: a.y }, t: 50 }
        expect(pairTaps([...down, spread, ...up(120)])).toEqual([])
        expect(pairTaps([...down, ...up(900)])).toEqual([])
        const third: GestureEvent[] = [
          { type: 'down', id: 3, kind: 'touch', p: a, t: 50, button: 0 },
          { type: 'up', id: 3, p: a, t: 70 },
        ]
        expect(pairTaps([...down, ...third, ...up(120)])).toEqual([])
      }),
      opts,
    )
  })

  it('a non-primary mouse button does nothing', () => {
    const r = run([
      { type: 'down', id: 1, kind: 'mouse', p: { x: 5, y: 5 }, t: 0, button: 2 },
      { type: 'up', id: 1, p: { x: 5, y: 5 }, t: 10 },
    ])
    expect(effectsOf(r)).toEqual([])
    expect(last(r).state.mode).toBe('idle')
  })
})

describe('a twist that one slow frame brings whole', () => {
  it('turns the map all but the part that makes it plain', () => {
    const at = (way: number, id: number): Point => ({ x: 200 + (id - 1.5) * 200 * Math.cos(way), y: 400 + (id - 1.5) * 200 * Math.sin(way) })
    const r = run([
      ...[1, 2].map((id): GestureEvent => ({ type: 'down', id, kind: 'touch', p: at(0, id), t: id, button: 0 })),
      ...[1, 2].map((id): GestureEvent => ({ type: 'move', id, kind: 'touch', p: at(0.9, id), t: 10 + id })),
      { type: 'tick', t: 500 },
    ])
    expect(Math.abs(r.views[r.views.length - 1].turn - V0.turn)).toBeCloseTo(0.9 - TWIST_SLOP, 9)
  })
})

// ── One hand turns and tilts ─────────────────────────────────────────────────

describe('an orbit', () => {
  const far = fc.double({ min: 20, max: 150, noNaN: true })

  it('from a mouse: across turns the map about the ground pressed, down looks from above, and neither carries, zooms, coasts or taps', () => {
    fc.assert(
      fc.property(fc.record({ x: fc.double({ min: 40, max: 350, noNaN: true }), y: fc.double({ min: 500, max: 800, noNaN: true }) }), far, fc.boolean(), fc.constantFrom(0, 2), (p, d, back, button) => {
        const go = (dx: number, dy: number) =>
          run([
            { type: 'down', id: 1, kind: 'mouse', p, t: 0, button, orbit: true },
            { type: 'move', id: 1, kind: 'mouse', p: { x: p.x + dx / 2, y: p.y + dy / 2 }, t: 10 },
            { type: 'tick', t: 11 },
            { type: 'move', id: 1, kind: 'mouse', p: { x: p.x + dx, y: p.y + dy }, t: 20 },
            { type: 'up', id: 1, p: { x: p.x + dx, y: p.y + dy }, t: 21 },
          ])
        const by = back ? -d : d
        const across = go(by, 0)
        const v = across.views[across.views.length - 1]
        expect(Math.sign(v.turn - V0.turn)).toBe(Math.sign(by))
        expect([v.dist, v.tilt]).toEqual([V0.dist, V0.tilt])
        sameGround(v, p, V0, p)
        const down = go(0, by)
        const w = down.views[down.views.length - 1]
        expect(Math.sign(w.tilt)).toBe(Math.sign(by))
        expect([w.x, w.z, w.dist, w.turn]).toEqual([V0.x, V0.z, V0.dist, V0.turn])
        for (const r of [across, down]) {
          expect(effectsOf(r)).toEqual([])
          expect(last(r).state.mode).toBe('idle')
        }
      }),
      opts,
    )
  })

  it('from a scroll or the compass: is under way until nothing more of it comes', () => {
    const push = (t: number): GestureEvent => ({ type: 'orbit', p: { x: 200, y: 400 }, dx: 5, dy: 0, t })
    const r = run([push(0), { type: 'tick', t: 100 }, push(150), { type: 'tick', t: 300 }, { type: 'tick', t: 400 }])
    expect(r.results.map(x => x.state.mode)).toEqual(['scrolling', 'scrolling', 'scrolling', 'scrolling', 'idle'])
    expect(r.views[1].turn).toBeGreaterThan(V0.turn)
  })
})

describe('a finger held still', () => {
  const p = { x: 100, y: 300 }
  const down: GestureEvent = { type: 'down', id: 1, kind: 'touch', p, t: 0, button: 0 }

  it('asks once what is under it, and lifting it selects nothing', () => {
    const r = run([down, { type: 'tick', t: 100 }, { type: 'tick', t: HOLD_MS }, { type: 'tick', t: 900 }, { type: 'up', id: 1, p, t: 1000 }])
    expect(effectsOf(r)).toEqual([{ type: 'hold', p }])
  })

  it('is still a tap when only the frame came late', () => {
    const r = run([down, { type: 'tick', t: HOLD_MS + 50 }, { type: 'up', id: 1, p, t: 60 }])
    expect(taps(r)).toEqual([{ type: 'tap', p, kind: 'touch' }])
  })

  it('drags the map from there', () => {
    const q = { x: 160, y: 380 }
    const r = run([down, { type: 'tick', t: HOLD_MS }, { type: 'move', id: 1, kind: 'touch', p: q, t: 700 }, { type: 'tick', t: 701 }])
    sameGround(r.views[r.views.length - 1], q, V0, p)
  })
})

// ── Pan and pinch compose ────────────────────────────────────────────────────

describe('pan and pinch', () => {
  it('a one-finger drag keeps the ground under the finger', () => {
    fc.assert(
      fc.property(point, fc.array(point, { minLength: 1, maxLength: 10 }), (a, path) => {
        const events: GestureEvent[] = [{ type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 }]
        path.forEach((p, i) => events.push({ type: 'move', id: 1, kind: 'touch', p, t: 1 + i }, { type: 'tick', t: 1 + i }))
        const r = run(events)
        const end = path[path.length - 1]
        const moved = Math.hypot(end.x - a.x, end.y - a.y) > SLOP_TOUCH || path.some(p => Math.hypot(p.x - a.x, p.y - a.y) > SLOP_TOUCH)
        fc.pre(moved)
        sameGround(r.views[r.views.length - 1], end, V0, a)
      }),
      opts,
    )
  })

  // Spreads of 60 to 400 px from a start of 0.3 upp never reach the zoom limits,
  // even between one finger's move and the other's.
  const pair = fc
    .record({ m: point, a: fc.double({ min: 0, max: 2 * Math.PI, noNaN: true }), d: fc.double({ min: 60, max: 400, noNaN: true }) })
    .map(({ m, a, d }) => ({
      a: { x: m.x - (Math.cos(a) * d) / 2, y: m.y - (Math.sin(a) * d) / 2 },
      b: { x: m.x + (Math.cos(a) * d) / 2, y: m.y + (Math.sin(a) * d) / 2 },
    }))
  const pairDown = (a: Point, b: Point): GestureEvent[] => [
    { type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 },
    { type: 'down', id: 2, kind: 'touch', p: b, t: 0, button: 0 },
  ]
  /** Two fingers that go from `a`, `b` to `a1`, `b1` in `n` even steps, one frame each. */
  const glide = (a: Point, b: Point, a1: Point, b1: Point, n = 12): GestureEvent[] => {
    const at = (p: Point, q: Point, f: number): Point => ({ x: p.x + (q.x - p.x) * f, y: p.y + (q.y - p.y) * f })
    return [
      ...pairDown(a, b),
      ...Array.from({ length: n }, (_, i): GestureEvent[] => [
        { type: 'move', id: 1, kind: 'touch', p: at(a, a1, (i + 1) / n), t: 16 * (i + 1) },
        { type: 'move', id: 2, kind: 'touch', p: at(b, b1, (i + 1) / n), t: 16 * (i + 1) },
        { type: 'tick', t: 16 * (i + 1) },
      ]).flat(),
    ]
  }
  const spread = (x: { a: Point; b: Point }) => Math.hypot(x.a.x - x.b.x, x.a.y - x.b.y)
  const W0: TableView = { x: 10, z: -4, dist: 300, y: 1, turn: -2, tilt: 0.2 }

  it('a pinch lands the same however often it is ticked, keeps the ground between the fingers, and does not turn the map', () => {
    const still = fc.record({ m: point, d: fc.double({ min: 60, max: 400, noNaN: true }) })
    fc.assert(
      fc.property(pair, fc.array(still, { minLength: 1, maxLength: 8 }), fc.boolean(), (p0, steps, bFirst) => {
        const way = Math.atan2(p0.b.y - p0.a.y, p0.b.x - p0.a.x)
        const path = steps.map(({ m, d }) => ({
          a: { x: m.x - (Math.cos(way) * d) / 2, y: m.y - (Math.sin(way) * d) / 2 },
          b: { x: m.x + (Math.cos(way) * d) / 2, y: m.y + (Math.sin(way) * d) / 2 },
        }))
        const moves = (x: { a: Point; b: Point }, t: number): GestureEvent[] => {
          const ma: GestureEvent = { type: 'move', id: 1, kind: 'touch', p: x.a, t }
          const mb: GestureEvent = { type: 'move', id: 2, kind: 'touch', p: x.b, t }
          return bFirst ? [mb, ma] : [ma, mb]
        }
        const everyFrame = run([...pairDown(p0.a, p0.b), ...path.flatMap((x, i) => [...moves(x, i + 1), { type: 'tick', t: i + 1 } as GestureEvent])], IDLE, W0, BIG)
        const oneFrame = run([...pairDown(p0.a, p0.b), ...path.flatMap((x, i) => moves(x, i + 1)), { type: 'tick', t: 99 }], IDLE, W0, BIG)
        fc.pre(last(everyFrame).state.mode === 'pinching' && last(oneFrame).state.mode === 'pinching')
        const end = path[path.length - 1]
        const a = everyFrame.views[everyFrame.views.length - 1]
        const b = oneFrame.views[oneFrame.views.length - 1]
        close(a.dist, b.dist, 1e-9 * a.dist)
        close(a.x, b.x, 1e-6)
        close(a.z, b.z, 1e-6)
        expect(a.turn).toBe(W0.turn)
        expect(a.tilt).toBe(W0.tilt)
        const mid0 = { x: (p0.a.x + p0.b.x) / 2, y: (p0.a.y + p0.b.y) / 2 }
        sameGround(a, { x: (end.a.x + end.b.x) / 2, y: (end.a.y + end.b.y) / 2 }, W0, mid0)
        close(a.dist, (W0.dist * spread(p0)) / spread(end), 1e-9)
      }),
      opts,
    )
  })

  it('a third finger never joins the pinch, even after a pair finger lifts', () => {
    fc.assert(
      fc.property(point, point, point, fc.array(point, { minLength: 1, maxLength: 6 }), fc.boolean(), (a, b, c, path, liftFirst) => {
        const events: GestureEvent[] = [
          { type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 },
          { type: 'down', id: 2, kind: 'touch', p: b, t: 1, button: 0 },
          { type: 'down', id: 3, kind: 'touch', p: c, t: 2, button: 0 },
          { type: 'tick', t: 3 },
        ]
        if (liftFirst) events.push({ type: 'up', id: 1, p: a, t: 4 }, { type: 'up', id: 2, p: b, t: 5 })
        path.forEach((p, i) => events.push({ type: 'move', id: 3, kind: 'touch', p, t: 10 + i }, { type: 'tick', t: 10 + i }))
        const r = run(events)
        const settled = r.views[4]
        for (const v of r.views.slice(4)) {
          close(v.x, settled.x, 1e-9)
          close(v.z, settled.z, 1e-9)
          expect(v.dist).toBe(settled.dist)
        }
      }),
      opts,
    )
  })

  it('a finger that wobbled within slop before the second landed starts the pinch where it is', () => {
    const r = run([
      { type: 'down', id: 1, kind: 'touch', p: { x: 100, y: 100 }, t: 0, button: 0 },
      { type: 'move', id: 1, kind: 'touch', p: { x: 109, y: 100 }, t: 10 },
      { type: 'down', id: 2, kind: 'touch', p: { x: 139, y: 100 }, t: 20, button: 0 },
      { type: 'tick', t: 21 },
    ])
    expect(r.views[4]).toEqual(V0)
  })

  it('a pinch that loses a finger pans on the survivor without a jump', () => {
    const r = run([
      { type: 'down', id: 1, kind: 'touch', p: { x: 100, y: 400 }, t: 0, button: 0 },
      { type: 'down', id: 2, kind: 'touch', p: { x: 300, y: 400 }, t: 0, button: 0 },
      { type: 'move', id: 2, kind: 'touch', p: { x: 340, y: 400 }, t: 16 },
      { type: 'up', id: 1, p: { x: 100, y: 400 }, t: 20 },
      { type: 'tick', t: 21 },
      { type: 'move', id: 2, kind: 'touch', p: { x: 320, y: 420 }, t: 40 },
      { type: 'tick', t: 41 },
    ])
    const afterUp = r.views[4]
    expect(r.views[5]).toEqual(afterUp)
    sameGround(r.views[7], { x: 320, y: 420 }, afterUp, { x: 340, y: 400 })
    expect(taps(r)).toEqual([])
  })

  it('turns the map with fingers that twist, once they plainly do', () => {
    // A quarter turn clockwise about the middle of the screen, an arc and not a straight line.
    const round = (deg: number, n = 24): GestureEvent[] => {
      const at = (i: number, side: number): Point => {
        const w = (deg * Math.PI * i) / (180 * n)
        return { x: 195 + side * 90 * Math.cos(w), y: 422 + side * 90 * Math.sin(w) }
      }
      return [
        ...pairDown(at(0, -1), at(0, 1)),
        ...Array.from({ length: n }, (_, i): GestureEvent[] => [
          { type: 'move', id: 1, kind: 'touch', p: at(i + 1, -1), t: 16 * (i + 1) },
          { type: 'move', id: 2, kind: 'touch', p: at(i + 1, 1), t: 16 * (i + 1) },
          { type: 'tick', t: 16 * (i + 1) },
        ]).flat(),
      ]
    }
    const v = (deg: number) => run(round(deg)).views.at(-1)!
    expect(v(8).turn).toBe(V0.turn)
    expect(v(-8).turn).toBe(V0.turn)
    // The eye goes the other way round from the ground.
    expect(v(90).turn).toBeLessThan(V0.turn - 1.3)
    expect(v(-90).turn).toBeGreaterThan(V0.turn + 1.3)
    expect(v(90).tilt).toBe(V0.tilt)
    close(v(90).dist, V0.dist)
  })

  it('leans the view with fingers that slide up or down together, and nothing else', () => {
    const slide = (dy: number, dx = 0) => run(glide({ x: 140, y: 500 }, { x: 250, y: 470 }, { x: 140 + dx, y: 500 + dy }, { x: 250 + dx, y: 470 + dy })).views.at(-1)!
    expect(slide(-80).tilt).toBeLessThan(-0.3)
    expect(slide(80).tilt).toBeGreaterThan(0.3)
    for (const v of [slide(-80), slide(80)]) expect({ ...v, tilt: 0 }).toEqual(V0)
    // Sideways it is a drag.
    expect(slide(0, 80).tilt).toBe(V0.tilt)
    sameGround(slide(0, 80), { x: 275, y: 485 }, V0, { x: 195, y: 485 })
  })

  it('knows a slide from a pinch when one finger sets out first, or holds still', () => {
    const [a, b] = [{ x: 140, y: 500 }, { x: 250, y: 470 }]
    const late = run([
      ...pairDown(a, b),
      { type: 'move', id: 1, kind: 'touch', p: { x: 140, y: 490 }, t: 16 },
      { type: 'tick', t: 16 },
      { type: 'move', id: 1, kind: 'touch', p: { x: 140, y: 480 }, t: 32 },
      { type: 'move', id: 2, kind: 'touch', p: { x: 250, y: 456 }, t: 32 },
      { type: 'tick', t: 32 },
    ])
    expect(last(late).state.mode).toBe('leaning')
    const thumb = run(glide({ x: 195, y: 600 }, { x: 195, y: 450 }, { x: 195, y: 600 }, { x: 195, y: 300 }))
    expect(last(thumb).state.mode).toBe('pinching')
    close(thumb.views.at(-1)!.dist, V0.dist / 2, 1e-9)
    expect(thumb.views.at(-1)!.tilt).toBe(V0.tilt)
  })
})

// ── Coasting ─────────────────────────────────────────────────────────────────

/** A touch flick at `speed` px/ms to the right, released at t = 100. */
function flick(speed: number, k: PointerKind = 'touch'): GestureEvent[] {
  const out: GestureEvent[] = [{ type: 'down', id: 1, kind: k, p: { x: 50, y: 400 }, t: 0, button: 0 }]
  for (let t = 10; t <= 100; t += 10) out.push({ type: 'move', id: 1, kind: k, p: { x: 50 + speed * t, y: 400 }, t })
  out.push({ type: 'tick', t: 100 }, { type: 'up', id: 1, p: { x: 50 + speed * 100, y: 400 }, t: 100 })
  return out
}

describe('coasting', () => {
  const speed = fc.double({ min: 0.4, max: 3, noNaN: true })

  it('decays monotonically and travels the same distance whatever the tick size', () => {
    fc.assert(
      fc.property(speed, fc.integer({ min: 4, max: 60 }), fc.integer({ min: 4, max: 60 }), (v, dtA, dtB) => {
        const horizon = Math.floor(COAST_TAU * Math.log(v / COAST_STOP) * 0.9)
        const ticks = (dt: number): GestureEvent[] => {
          const out: GestureEvent[] = []
          for (let t = 100 + dt; t < 100 + horizon; t += dt) out.push({ type: 'tick', t })
          out.push({ type: 'tick', t: 100 + horizon })
          return out
        }
        const a = run([...flick(v), ...ticks(dtA)])
        const b = run([...flick(v), ...ticks(dtB)])
        expect(last(a).state.mode).toBe('coasting')
        const va = a.views[a.views.length - 1]
        const vb = b.views[b.views.length - 1]
        close(va.x, vb.x, 1e-9)
        close(va.z, vb.z, 1e-9)
        const speeds = a.results.filter(x => x.state.mode === 'coasting').map(x => Math.hypot(x.state.vel.x, x.state.vel.y))
        for (let i = 1; i < speeds.length; i++) expect(speeds[i]).toBeLessThanOrEqual(speeds[i - 1])
        const xs = a.views.map(x => x.x)
        for (let i = 1; i < xs.length; i++) expect(xs[i]).toBeLessThanOrEqual(xs[i - 1] + 1e-12)
      }),
      opts,
    )
  })

  it('stops for a touch or a wheel', () => {
    const coasting = run(flick(1.5))
    expect(last(coasting).state.mode).toBe('coasting')
    const ctx = { view: V0, moves: movesTo(1000) }
    const touched = step(last(coasting).state, { type: 'down', id: 3, kind: 'touch', p: { x: 1, y: 1 }, t: 120, button: 0 }, ctx)
    expect(touched.state.mode).toBe('pressed')
    expect(step(touched.state, { type: 'tick', t: 140 }, ctx).view).toBe(V0)
    const wheeled = step(last(coasting).state, { type: 'wheel', p: { x: 1, y: 1 }, dy: 10, ctrl: false, t: 120 }, ctx)
    expect(wheeled.state.mode).toBe('idle')
  })

  it('comes from a mouse as from a finger', () => {
    expect(last(run(flick(2, 'mouse'))).state.mode).toBe('coasting')
  })

  it('does not come from a drag that held still before release', () => {
    const events = flick(2).slice(0, -1)
    events.push({ type: 'up', id: 1, p: { x: 250, y: 400 }, t: 400 })
    expect(last(run(events)).state.mode).toBe('idle')
  })
})
