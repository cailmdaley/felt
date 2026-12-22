// The gesture reducer's laws, over random pointer streams.
//
// Streams mix one to five pointer ids, moves, ups and cancels in any order,
// unknown ids, wheel turns, ticks and whole-session cancels, the way browsers
// actually deliver them: one finger at a time, coalesced, out of order.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { UPP_MIN, flatMoves, groundToScreen, screenToGround, type Point, type View } from './camera.js'
import {
  COAST_STOP,
  COAST_TAU,
  DOUBLE_TAP_MS,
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

const RUNS = 200
const opts = { seed: 20261205, numRuns: RUNS }
const vp = { w: 390, h: 844 }
const V0: View = { cx: 10, cz: -4, upp: 0.1 }
const BIG = 1e9

const close = (a: number, b: number, tol = 1e-6) => expect(Math.abs(a - b)).toBeLessThanOrEqual(tol)

interface Run {
  results: GestureResult<View>[]
  before: GestureState[]
  views: View[]
}

function run(events: Iterable<GestureEvent>, state: GestureState = IDLE, view: View = V0, uppMax = 0.5, stopAtRest = false): Run {
  const results: GestureResult<View>[] = []
  const before: GestureState[] = []
  const views: View[] = [view]
  for (const e of events) {
    before.push(state)
    const r = step(state, e, { view, moves: flatMoves(vp, uppMax) })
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
  type: fc.constantFrom('down', 'down', 'move', 'move', 'move', 'move', 'up', 'up', 'cancel', 'tick', 'tick', 'wheel', 'cancelAll'),
  id: fc.integer({ min: 1, max: 5 }),
  kind,
  p: point,
  dt: fc.integer({ min: 0, max: 60 }),
  dy: fc.double({ min: -300, max: 300, noNaN: true }),
  ctrl: fc.boolean(),
  button: fc.constantFrom(0, 0, 0, 1, 2),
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
        return { type: 'down', id: o.id, kind: o.kind, p: o.p, t, button: o.button }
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
        for (const v of [...streamRun.views, ...r.views]) expect(Number.isFinite(v.cx) && Number.isFinite(v.cz) && v.upp > 0).toBe(true)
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
        const later = step(last(r).state, { type: 'down', id: 9, kind: 'touch', p: q, t: 5000, button: 0 }, { view: V0, moves: flatMoves(vp, 1) })
        const up = step(later.state, { type: 'up', id: 9, p: q, t: 5050 }, { view: V0, moves: flatMoves(vp, 1) })
        expect(up.effects).toEqual([{ type: 'tap', p: q, kind: 'touch' }])
      }),
      opts,
    )
  })

  it('a quick second tap nearby is only a double-tap, which halves upp about the point; a third tap is a tap again', () => {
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
        const to = doubleTapView(V0, flatMoves(vp, BIG), q)
        close(to.upp, V0.upp / 2, 1e-12)
        const g = screenToGround(V0, vp, q)
        const back = groundToScreen(to, vp, g)
        close(back.x, q.x)
        close(back.y, q.y)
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
        close(v.upp, V0.upp * Math.exp(-dy / THUMB_ZOOM_PX), 1e-9)
        const q = groundToScreen(v, vp, screenToGround(V0, vp, p))
        close(q.x, p.x)
        close(q.y, p.y)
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

// ── Pan and pinch compose ────────────────────────────────────────────────────

describe('pan and pinch', () => {
  it('a one-finger drag keeps the ground under the finger', () => {
    fc.assert(
      fc.property(point, fc.array(point, { minLength: 1, maxLength: 10 }), (a, path) => {
        const g = screenToGround(V0, vp, a)
        const events: GestureEvent[] = [{ type: 'down', id: 1, kind: 'touch', p: a, t: 0, button: 0 }]
        path.forEach((p, i) => events.push({ type: 'move', id: 1, kind: 'touch', p, t: 1 + i }, { type: 'tick', t: 1 + i }))
        const r = run(events)
        const end = path[path.length - 1]
        const moved = Math.hypot(end.x - a.x, end.y - a.y) > SLOP_TOUCH || path.some(p => Math.hypot(p.x - a.x, p.y - a.y) > SLOP_TOUCH)
        fc.pre(moved)
        const q = groundToScreen(r.views[r.views.length - 1], vp, g)
        close(q.x, end.x)
        close(q.y, end.y)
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
  const spread = (x: { a: Point; b: Point }) => Math.hypot(x.a.x - x.b.x, x.a.y - x.b.y)
  const W0: View = { cx: 10, cz: -4, upp: 0.3 }

  it('a pinch lands the same however its moves are delivered and ticked, and keeps the midpoint ground', () => {
    fc.assert(
      fc.property(pair, fc.array(pair, { minLength: 1, maxLength: 8 }), fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }), (p0, path, order) => {
        const down: GestureEvent[] = [
          { type: 'down', id: 1, kind: 'touch', p: p0.a, t: 0, button: 0 },
          { type: 'down', id: 2, kind: 'touch', p: p0.b, t: 0, button: 0 },
        ]
        const moves = (x: { a: Point; b: Point }, t: number, bFirst: boolean): GestureEvent[] => {
          const ma: GestureEvent = { type: 'move', id: 1, kind: 'touch', p: x.a, t }
          const mb: GestureEvent = { type: 'move', id: 2, kind: 'touch', p: x.b, t }
          return bFirst ? [mb, ma] : [ma, mb]
        }
        const everyFrame = run([...down, ...path.flatMap((x, i) => [...moves(x, i + 1, false), { type: 'tick', t: i + 1 } as GestureEvent])], IDLE, W0, BIG)
        const oneFrame = run([...down, ...path.flatMap((x, i) => moves(x, i + 1, order[i])), { type: 'tick', t: 99 }], IDLE, W0, BIG)
        const perFinger = run(
          [...down, ...path.flatMap((x, i) => moves(x, i + 1, order[i]).flatMap(m => [m, { type: 'tick', t: i + 1 } as GestureEvent]))],
          IDLE,
          W0,
          BIG,
        )
        const end = path[path.length - 1]
        const a = everyFrame.views[everyFrame.views.length - 1]
        for (const other of [oneFrame, perFinger]) {
          const b = other.views[other.views.length - 1]
          close(a.upp, b.upp, 1e-9 * a.upp)
          close(a.cx, b.cx, 1e-6)
          close(a.cz, b.cz, 1e-6)
        }
        const mid0 = { x: (p0.a.x + p0.b.x) / 2, y: (p0.a.y + p0.b.y) / 2 }
        const q = groundToScreen(a, vp, screenToGround(W0, vp, mid0))
        close(q.x, (end.a.x + end.b.x) / 2)
        close(q.y, (end.a.y + end.b.y) / 2)
        expect(a.upp).toBeGreaterThan(UPP_MIN)
        close(a.upp, (W0.upp * spread(p0)) / spread(end), 1e-9)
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
          close(v.cx, settled.cx, 1e-9)
          close(v.cz, settled.cz, 1e-9)
          expect(v.upp).toBe(settled.upp)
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
    const g = screenToGround(afterUp, vp, { x: 340, y: 400 })
    expect(r.views[5]).toEqual(afterUp)
    const q = groundToScreen(r.views[7], vp, g)
    close(q.x, 320)
    close(q.y, 420)
    expect(taps(r)).toEqual([])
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
        close(va.cx, vb.cx, 1e-9)
        close(va.cz, vb.cz, 1e-9)
        const speeds = a.results.filter(x => x.state.mode === 'coasting').map(x => Math.hypot(x.state.vel.x, x.state.vel.y))
        for (let i = 1; i < speeds.length; i++) expect(speeds[i]).toBeLessThanOrEqual(speeds[i - 1])
        const xs = a.views.map(x => x.cx)
        for (let i = 1; i < xs.length; i++) expect(xs[i]).toBeLessThanOrEqual(xs[i - 1] + 1e-12)
      }),
      opts,
    )
  })

  it('stops for a touch or a wheel', () => {
    const coasting = run(flick(1.5))
    expect(last(coasting).state.mode).toBe('coasting')
    const ctx = { view: V0, moves: flatMoves(vp, 1) }
    const touched = step(last(coasting).state, { type: 'down', id: 3, kind: 'touch', p: { x: 1, y: 1 }, t: 120, button: 0 }, ctx)
    expect(touched.state.mode).toBe('pressed')
    expect(step(touched.state, { type: 'tick', t: 140 }, ctx).view).toBe(V0)
    const wheeled = step(last(coasting).state, { type: 'wheel', p: { x: 1, y: 1 }, dy: 10, ctrl: false, t: 120 }, ctx)
    expect(wheeled.state.mode).toBe('idle')
  })

  it('never comes from a mouse', () => {
    expect(last(run(flick(2, 'mouse'))).state.mode).toBe('idle')
  })

  it('does not come from a drag that held still before release', () => {
    const events = flick(2).slice(0, -1)
    events.push({ type: 'up', id: 1, p: { x: 250, y: 400 }, t: 400 })
    expect(last(run(events)).state.mode).toBe('idle')
  })
})
