// When the map draws, and how finely.
//
// The map is a picture that changes only when something on it does, so a page nobody touches
// should cost nothing. While the eye travels, frames are drawn small enough for a phone to keep
// up. The moment it stops, the ground is drawn once at the screen's own sharpness and kept. The
// water eases to calm, the lights of living threads breathe a little longer, and then drawing
// stops until something stirs.

/**
 * What to do with an animation frame.
 * - `move`: draw, at `scale`.
 * - `rest`: draw at full sharpness; the water is settling, or a light breathes.
 * - `wait`: draw nothing, but ask for the next frame.
 * - `sleep`: draw nothing and stop asking. `stir` and a new frame wake it.
 */
export type Step = 'move' | 'rest' | 'wait' | 'sleep'

/** What draws the map: no graphics card at all, a phone, or anything larger. */
export type Machine = 'soft' | 'small' | 'large'
/** Pixels drawn for each frame while the eye travels. */
export const MOVING_PIXELS: Record<Machine, number> = { soft: 70_000, small: 450_000, large: 2_000_000 }
/** Without movement for this long, the picture is sharpened. */
export const SHARPEN_MS = 140
/** The water has settled by now. */
export const CALM_MS = 1400
/** Lights breathe this long after the last movement, this far apart. */
export const BREATHE_MS = 20_000
export const BREATH_MS = 120

/** Frames closer than this are skipped, so a 120 Hz screen is drawn at 60. */
const SHORTEST = 11
const WINDOW = 12
const FINEST = 1,
  COARSEST = 0.6,
  NOTCH = 0.8

export class Pace {
  /** Milliseconds between frames while travelling: the middle one of the last few. */
  interval = 0
  private readonly pixels: number
  private readonly still: boolean
  private moved = -Infinity
  private drawn = -Infinity
  private last: Step = 'sleep'
  private rested = false
  private gaps: number[] = []
  private notch = FINEST
  private trial: { notch: number; interval: number } | null = null
  /** The pace this screen keeps however little is drawn: 30 a second in Low Power Mode. */
  private floor = 0
  private smooth = 0
  private patience = 120

  /** `still`: the person asked for less motion, so water and lights do not move by themselves. Nor do they where every pixel costs dear. */
  constructor(machine: Machine, still = false) {
    this.pixels = MOVING_PIXELS[machine]
    this.still = still || machine === 'soft'
  }

  /** Something on the map changed: draw it, then settle again. */
  stir(now: number): void {
    this.moved = Math.max(this.moved, now)
    this.rested = false
  }

  /** `moving`: the eye or something under it is travelling. `lit`: a living thread's light is in view. */
  next(now: number, moving: boolean, lit: boolean): Step {
    if (moving) this.stir(now)
    const since = now - this.moved,
      gap = now - this.drawn
    let step: Step
    if (moving || since < SHARPEN_MS) step = gap < SHORTEST ? 'wait' : 'move'
    else if (!this.rested) step = 'rest'
    else if (this.still) step = 'sleep'
    else if (since < CALM_MS) step = gap < SHORTEST ? 'wait' : 'rest'
    else if (lit && since < BREATHE_MS) step = gap < BREATH_MS - 4 ? 'wait' : 'rest'
    else step = 'sleep'
    if (step === 'wait') return step
    if (step === 'move' && moving && this.last === 'move') this.watch(gap)
    else this.gaps = []
    if (step === 'rest') this.rested = true
    if (step !== 'sleep') this.drawn = now
    this.last = step
    return step
  }

  /** How fast water and cloud run: 1 while travelling, easing to 0 as the map comes to rest. */
  flow(now: number): number {
    if (this.still) return 0
    const t = Math.min(1, Math.max(0, (now - this.moved) / (CALM_MS - 100)))
    return 1 - t * t * (3 - 2 * t)
  }

  /** The share of a canvas's width and height to draw at while moving. */
  scale(width: number, height: number): number {
    return Math.min(1, Math.sqrt(this.pixels / Math.max(1, width * height))) * this.notch
  }

  /**
   * Draw fewer pixels when frames run late, and more again after a long smooth run. If fewer
   * pixels bring no faster frames, the pixels were not the trouble: take them back and accept the
   * pace. That is what a phone in Low Power Mode looks like.
   */
  private watch(gap: number): void {
    if (gap > 250) {
      this.gaps = []
      return
    }
    this.gaps.push(gap)
    if (this.gaps.length < WINDOW) return
    const interval = (this.interval = this.gaps.sort((a, b) => a - b)[WINDOW / 2]!)
    this.gaps = []
    const { trial } = this
    this.trial = null
    if (trial && interval > trial.interval * 0.88) {
      this.notch = trial.notch
      this.floor = trial.interval
      return
    }
    if (interval < this.floor * 0.75) this.floor = 0
    const target = Math.max(16.7, this.floor)
    if (interval > target * 1.3) {
      this.smooth = 0
      if (this.notch <= COARSEST) return
      // each time sharpness has to be given back, wait longer before trying it again
      this.patience = Math.min(this.patience * 2, 7200)
      this.trial = { notch: this.notch, interval }
      this.notch = Math.max(COARSEST, this.notch * NOTCH)
    } else {
      this.smooth += WINDOW
      if (this.smooth < this.patience || this.notch >= FINEST) return
      this.smooth = 0
      this.notch = Math.min(FINEST, this.notch / NOTCH)
    }
  }
}
