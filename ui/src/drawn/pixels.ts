// The pictures on a page, and its colors, as a phone's drawing can hold them.
import { cells } from '../widgets/cells.js'
import type { Op } from '../widgets/scene.js'
import type { Box } from './page.js'

/** A color as red, green and blue from 0 to 255, and how much it covers, 0 to 1. */
export type Color = readonly [r: number, g: number, b: number, a: number]

const hex = (v: number): string => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')
export const hexOf = ([r, g, b, a]: Color, opacity = 1): string => `#${hex(r)}${hex(g)}${hex(b)}${a * opacity > 0.996 ? '' : hex(a * opacity * 255)}`
export const over = ([r, g, b, a]: Color, ground: Color): Color => [r * a + ground[0] * (1 - a), g * a + ground[1] * (1 - a), b * a + ground[2] * (1 - a), 1]

const canvasOf = (w: number, h: number): CanvasRenderingContext2D => {
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  return canvas.getContext('2d', { willReadFrequently: true })!
}
let swatch: CanvasRenderingContext2D | undefined
const known = new Map<string, Color>()
/** Any color CSS can write. */
export function colorOf(css: string): Color {
  let color = known.get(css)
  if (!color) {
    swatch ??= canvasOf(1, 1)
    swatch.clearRect(0, 0, 1, 1)
    swatch.fillStyle = '#0000'
    swatch.fillStyle = css
    swatch.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = swatch.getImageData(0, 0, 1, 1).data
    known.set(css, color = [r, g, b, a / 255])
  }
  return color
}

/** The most cells a picture is drawn in, and the most letters they may take. */
const CELLS = 20_000, LETTERS = 20_000

/**
 * What `source` shows in `box`, in cells: as fine as the letters it takes
 * allow, so a plot on white comes out finer than a photograph. `from` is the
 * part of the source that the box shows, and `ground` what lies behind it.
 * `unreadable` where the page may not read it, and null where it is blank.
 */
export function pictured(source: CanvasImageSource, from: Box, box: Box, ground: Color, share = 1): Op | 'unreadable' | null {
  let cell = Math.max(1.4, Math.sqrt((box.w * box.h) / (CELLS * share)))
  for (let round = 0; ; round++) {
    // A cell is square, so the last row may hold less of the picture than of what lies behind it.
    const columns = Math.max(2, Math.ceil(box.w / cell)), high = box.h * columns / box.w, rows = Math.max(2, Math.ceil(high - 0.02)), c = canvasOf(columns, rows)
    // Halved step by step, so that thin lines keep their weight.
    let step: CanvasImageSource = source, part = from
    for (let w = from.w / 2, h = from.h / 2; w > columns * 1.5 && h > rows * 1.5; w /= 2, h /= 2) {
      const half = canvasOf(Math.ceil(w), Math.ceil(h))
      half.drawImage(step, part.x, part.y, part.w, part.h, 0, 0, half.canvas.width, half.canvas.height)
      step = half.canvas
      part = { x: 0, y: 0, w: half.canvas.width, h: half.canvas.height }
    }
    c.imageSmoothingQuality = 'high'
    let data: Uint8ClampedArray
    try {
      c.drawImage(step, part.x, part.y, part.w, part.h, 0, 0, columns, high)
      data = c.getImageData(0, 0, columns, rows).data
    } catch { return 'unreadable' }
    const rgb = new Uint8Array(columns * rows * 3)
    let shown = 0
    for (let i = 0; i < columns * rows; i++) {
      const a = data[i * 4 + 3] / 255
      shown = Math.max(shown, a)
      for (let k = 0; k < 3; k++) rgb[i * 3 + k] = data[i * 4 + k] * a + ground[k] * (1 - a)
    }
    if (shown < 0.02) return null
    const n = (v: number): number => Math.round(v * 10) / 10, op = cells(rgb, columns, [n(box.x), n(box.y), n(box.w), n(box.w * rows / columns)])
    const letters = (op[7] as string).length
    if (letters <= LETTERS * share || round > 4) return op
    cell *= Math.sqrt(letters / (LETTERS * share)) * 1.05
  }
}
