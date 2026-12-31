// The map's picture: the canvas, the land drawn on it, and when it is drawn.
//
// The page says what is true (which land, who lives there, what each thread is
// doing, where the eye is) and asks for frames. Everything here can be told
// before there is a land to show, or while a phone has taken the graphics
// away; it is all put back when there is.

import type { Point, Viewport } from './camera.js'
import type { Place } from './framing.js'
import { Engine, type Current, type Light, type Shown } from './land/engine.js'
import { Forest } from './land/forest.js'
import { Paths } from './land/paths.js'
import { BREATH_MS, Pace, type Machine } from './land/pace.js'
import type { Dweller, TownPlan } from './land/plan.js'
import type { Land } from './land/raise.js'
import { Readout } from './land/readout.js'
import { spread } from './land/spread.js'
import { Towns, type TownMark } from './land/towns.js'
import { fovOf, pitchOf, tableToScreen, type Heights, type TableView } from './tableCamera.js'
import type { Piece } from './ways.js'

/** Most pixels a canvas has. */
const MOST_PIXELS: Record<Machine, number> = { soft: 350_000, small: 1_350_000, large: 5_200_000 }
/** How fast the lens over sprawl, or a border, comes and goes, ms. */
const FADE_MS = 260
/** How long new ways take to reach their ends, ms. */
const GROW_MS = 1100

/** Days the seasons of the land on show may fall behind before it is drawn anew. */
const DAYS_LATE = 4

/** A building: its floor, the top of its roof and half its width. */
export interface Spot extends Place {
  top: number
  r: number
}
type Cell = { x: number; z: number }

export class Landscape {
  readonly canvas = document.createElement('canvas')
  hour = 12
  /** Day of the year. See `turn`. */
  private day = 172
  private engine: Engine
  private towns = new Towns()
  private forest = new Forest()
  private readonly small: boolean
  private readonly still: boolean
  private readonly machine: Machine
  private readonly pace: Pace
  private readout: Readout | null = null
  private vp: Viewport = { w: 1, h: 1 }
  private lost = false
  private land: Land | null = null
  /** A land raised out of sight, and the work on the next one. */
  private next: { land: Land; shown: Shown } | null = null
  private raising: Promise<unknown> = Promise.resolve()
  private plan: TownPlan | null = null
  private people: readonly Dweller[] = []
  private lights: Light[] = []
  private currents: Current[] = []
  /** The ways on the ground, once there have been any. */
  private paths: Paths | null = null
  private ways: readonly Piece[] = []
  private grown = 0
  private marked: { own: Cell[]; others: Cell[]; cell: number } | null = null
  /** What fades in and out: where each is, and where it is going. */
  private readonly fades = {
    sprawl: { at: 0, to: 0, ms: FADE_MS },
    picked: { at: 0, to: 0, ms: FADE_MS },
    currents: { at: 0, to: 0, ms: FADE_MS },
    ways: { at: 0, to: 0, ms: GROW_MS },
  }
  private lastMs = 0
  private readonly changed: () => void
  private readonly settled: () => void

  /** Throws where there is no WebGL2. `changed` is called when the picture must be drawn again, `settled` when the buildings stand, or stand elsewhere. */
  constructor(small: boolean, still: boolean, changed: () => void, settled: () => void) {
    this.changed = changed
    this.settled = settled
    this.small = small
    this.still = still
    this.engine = this.start()
    this.machine = this.engine.soft ? 'soft' : small ? 'small' : 'large'
    this.pace = new Pace(this.machine, still)
    this.canvas.addEventListener('webglcontextlost', this.onLost)
    this.canvas.addEventListener('webglcontextrestored', this.onRestored)
  }

  private start(): Engine {
    const gl = this.canvas.getContext('webgl2', {
      antialias: false,
      alpha: false,
      depth: false,
      powerPreference: 'high-performance',
    })
    if (!gl) throw new Error('No WebGL2')
    const engine = new Engine(gl, this.small)
    this.towns = new Towns(() => {
      this.forest.along(this.towns.roads)
      this.settled()
      this.stir()
    })
    this.forest = new Forest(() => this.stir())
    this.paths = null
    engine.day = this.day
    engine.stand(this.forest)
    engine.stand(this.towns)
    // while the first land is on its way
    this.raising = spread(engine.ready(true), () => engine === this.engine && !this.lost).catch(() => {})
    return engine
  }

  // iOS takes the graphics away from a page in the background, and gives them back empty.
  private readonly onLost = (e: Event): void => {
    e.preventDefault()
    this.lost = true
  }
  private readonly onRestored = (): void => {
    this.next = null
    this.engine = this.start()
    this.lost = false
    if (this.plan) this.house(this.plan)
    if (this.land) this.engine.setLand(this.land)
    this.engine.setLights(this.lights)
    this.engine.setCurrents(this.currents)
    this.putWays()
    this.putMark()
    this.stir()
  }

  // ---- what is true

  get ready(): boolean {
    return !!this.land
  }
  /** Raise a land out of sight, a little at a time, so that `setLand` shows it at once. */
  prepare(land: Land): Promise<void> {
    const done = this.raising.then(async () => {
      if (this.stands(land)) return
      const { engine } = this,
        shown = await spread(engine.raise(land, true), () => engine === this.engine && !this.lost)
      if (!shown) return
      if (this.next) engine.forget(this.next.shown)
      this.next = { land, shown }
    })
    this.raising = done.catch(() => {})
    return done
  }
  private stands(land: Land): boolean {
    return !!land.key && land.key === this.land?.key && !this.late()
  }
  /** Whether the seasons of the land on show have fallen behind. A few days change nothing that can be seen. */
  private late(): boolean {
    const shown = this.engine.season?.day ?? this.day,
      apart = Math.abs(this.day - shown)
    return Math.min(apart, 365 - apart) > DAYS_LATE
  }
  /** It is this day of the year. The land is drawn anew, out of sight, once its snow and leaves have fallen behind. */
  turn(day: number): void {
    this.day = this.engine.day = day
    const { land } = this
    if (!land || !this.late()) return
    void this.prepare(land).then(() => {
      if (this.land === land && this.next?.land === land) this.setLand(land)
    })
  }
  setLand(land: Land): void {
    if (this.stands(land)) return
    this.land = land
    if (this.lost) return
    if (this.next?.land === land) {
      this.engine.show(this.next.shown)
      this.next = null
    } else this.engine.setLand(land)
    this.putMark()
    this.stir()
  }
  /** Show who lives where. Threads change what they are doing without moving house. */
  setTowns(plan: TownPlan, people: readonly Dweller[]): void {
    const moved = plan !== this.plan
    this.plan = plan
    this.people = people
    if (this.lost) return
    if (moved) this.house(plan)
    else this.towns.restate(people)
  }
  private house(plan: TownPlan): void {
    this.forest.around(plan)
    this.towns.populate(plan, this.people)
    // The plan is made once; what each thread is doing now is said on top of it.
    this.towns.restate(this.people)
  }
  setLights(lights: Light[]): void {
    this.lights = lights
    if (this.lost) return
    this.engine.setLights(lights)
    this.stir()
  }
  /** The currents that run between places; none fades the ones there were. */
  setCurrents(currents: Current[]): void {
    this.fades.currents.to = +!!currents.length
    if (!currents.length && this.fades.currents.at > 0) {
      this.stir()
      return
    }
    this.currents = currents
    if (this.lost) return
    this.engine.setCurrents(currents)
    this.stir()
  }
  /** Lay ways on the ground in place of the ones there, growing from where they begin unless `grown`; none takes them away. */
  setWays(ways: readonly Piece[], grown = false): void {
    if (!ways.length && !this.ways.length) return
    this.ways = ways
    this.fades.ways.at = +(grown || this.still)
    this.fades.ways.to = 1
    this.putWays()
  }
  private putWays(): void {
    if (this.lost || (!this.paths && !this.ways.length)) return
    if (!this.paths) {
      const { engine } = this
      const paths = (this.paths = new Paths())
      engine.stand(paths)
      // The map goes on while the shaders compile.
      void spread(engine.gl.compiled(true), () => paths === this.paths && !this.lost).then(() => {
        if (paths === this.paths && !this.lost) this.putWays()
      })
      return
    }
    this.paths.lay(this.ways)
    this.paths.grow(this.fades.ways.at)
    this.stir()
  }
  /** Draw the border of the country that owns the cells `own`; null for none. */
  mark(own: Cell[] | null, others: Cell[] = [], cell = 1): void {
    if (own) this.marked = { own, others, cell }
    this.fades.picked.to = +!!own
    if (own) this.putMark()
    this.stir()
  }
  private putMark(): void {
    if (this.marked && !this.lost) this.engine.mark(this.marked.own, this.marked.others, this.marked.cell)
  }
  /** Turn the land over to where notes sprawl, or back. */
  showSprawl(on: boolean): void {
    this.fades.sprawl.to = +on
    this.stir()
  }

  // ---- where things are

  /** The land on show, to find ways over. */
  get ground(): Land | null {
    return this.land
  }
  readonly heights: Heights = (x, z) => (this.land && !this.lost ? this.engine.ground(x, z) : 0)
  /** The building of a note, once the towns stand. */
  spot(id: string): Spot | null {
    return this.towns.place(id)
  }
  /** The note whose building or field is at a place. */
  noteAt(x: number, z: number, slack: number): string | null {
    return this.towns.at(x, z, slack)
  }
  get marks(): readonly TownMark[] {
    return this.towns.marks
  }
  /** Look from `view`, for `pick` and `hidden` before a frame is drawn. */
  aim(view: TableView, vp: Viewport): void {
    this.engine.eye = { x: view.x, z: view.z, dist: view.dist, pitch: pitchOf(view), turn: view.turn, fov: fovOf(vp), y: view.y }
    this.engine.aim(vp.w, vp.h)
  }
  /** The ground or sea under a point of the screen as last aimed, or null in the sky. */
  pick(p: Point): Place | null {
    return this.engine.pick(p.x, p.y)
  }
  /** Whether a place is on land. */
  dry(at: { x: number; z: number }): boolean {
    return this.lost || this.engine.heightAt(at.x, at.z) > 0
  }
  /** Whether a hill stands before a place. */
  hidden(at: Place): boolean {
    return this.engine.hidden(at.x, at.y, at.z)
  }

  // ---- frames

  /** Say how fast the map draws, in the line this returns; `false` takes the line away. */
  tell(on: boolean): HTMLElement | null {
    this.readout?.el.remove()
    this.readout = on ? new Readout() : null
    this.stir()
    return this.readout?.el ?? null
  }

  resize(vp: Viewport): void {
    this.vp = vp
    const most = MOST_PIXELS[this.machine]
    const dpr = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(most / (vp.w * vp.h)))
    const [w, h] = [Math.max(1, Math.round(vp.w * dpr)), Math.max(1, Math.round(vp.h * dpr))]
    if (this.canvas.width !== w) this.canvas.width = w
    if (this.canvas.height !== h) this.canvas.height = h
    this.stir()
  }
  /** Something changed: draw it. */
  private stir(): void {
    this.pace.stir(performance.now())
    this.changed()
  }
  private fade(now: number): boolean {
    const passed = this.lastMs ? now - this.lastMs : 16
    this.lastMs = now
    let going = false
    for (const f of Object.values(this.fades)) {
      if (f.at === f.to) continue
      const step = passed / f.ms
      f.at = f.to > f.at ? Math.min(f.to, f.at + step) : Math.max(f.to, f.at - step)
      going = true
    }
    if (going && this.fades.ways.at !== this.grown) this.paths?.grow((this.grown = this.fades.ways.at))
    if (!going) this.lastMs = 0
    return going
  }
  /** Whether the light of a thread at work, or of one that asks, shows: those breathe. */
  private lit(view: TableView): boolean {
    return this.lights.some(l => {
      if (l.kind === 'review' || l.kind === 'found' || l.kind === 'resting') return false
      const p = tableToScreen(view, this.vp, l, l.y ?? 0)
      return !!p && p.x > 0 && p.y > 0 && p.x < this.vp.w && p.y < this.vp.h
    })
  }

  /** Draw the frame `now` calls for, if any. `moving` while the eye travels. Returns how long until the next is wanted, ms: Infinity for none. */
  frame(now: number, view: TableView, moving: boolean): number {
    if (!this.land || this.lost) return Infinity
    const fading = this.fade(now)
    const step = this.pace.next(now, moving || fading, this.lit(view)),
      scale = step === 'move' ? this.pace.scale(this.canvas.width, this.canvas.height) : 1
    this.readout?.frame(now, step, this.canvas.width * scale, this.canvas.height * scale)
    if (step === 'sleep') return Infinity
    if (step !== 'wait') this.draw(now, view, scale)
    // Calm water leaves only the lights, which breathe slowly: the page can sleep in between.
    return fading || this.pace.flow(now) > 0 ? 0 : step === 'wait' ? 24 : BREATH_MS - 16
  }
  /** Draw at once. */
  draw(now: number, view: TableView, scale = 1): void {
    if (!this.land || this.lost) return
    const { engine, fades } = this
    engine.hour = this.hour
    engine.sprawl = fades.sprawl.at
    engine.picked = fades.picked.at
    engine.currents = fades.currents.at
    engine.flow = this.pace.flow(now)
    this.aim(view, this.vp)
    engine.render(now / 1000, this.vp.w, this.vp.h, this.canvas.width, this.canvas.height, scale)
  }

  dispose(): void {
    this.canvas.removeEventListener('webglcontextlost', this.onLost)
    this.canvas.removeEventListener('webglcontextrestored', this.onRestored)
    if (!this.lost) this.engine.dispose()
    this.lost = true
    this.readout?.el.remove()
    this.canvas.remove()
  }
}
