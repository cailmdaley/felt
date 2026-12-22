// The resolution a phone draws at while the map moves. A moving picture hides
// lost pixels and shows lost frames, so when frames run long the map draws
// fewer pixels until it rests, and at rest always draws every one.

export const SCALES = [1, 0.8, 0.62] as const
/** A smoothed frame interval above this is too slow to feel attached to the finger, ms. */
export const SLOW_MS = 24
/** Frames to watch after a change before judging again. */
export const WATCH = 8
const SMOOTH = 0.2

export class MotionQuality {
  private level = 0
  private mean = 0
  private frames = 0
  private last = 0

  /** The scale to draw this frame at. `now` in ms. */
  scale(now: number, moving: boolean): number {
    if (!moving) {
      this.last = 0
      return 1
    }
    const dt = this.last ? now - this.last : 0
    this.last = now
    // A gap is a pause in the work, not a slow frame.
    if (dt > 0 && dt < 250) {
      this.mean = this.frames ? this.mean + SMOOTH * (dt - this.mean) : dt
      this.frames++
      if (this.frames >= WATCH && this.mean > SLOW_MS && this.level < SCALES.length - 1) {
        this.level++
        this.frames = 0
      }
    }
    return SCALES[this.level]
  }
}
