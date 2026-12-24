// A picture of Shuttle small enough for a phone's Home Screen. Everything a
// widget shows is worked out here, by the code the Desk, Channels and the
// Fleet Map run on; the widget itself only paints a scene and says what was
// tapped. So a scene is plain data: what to draw, in order, and what lies
// under a finger.

/** `book`, `mono` and `sign` are the board's three voices (styles/type.css); the painter sets each in the phone's nearest face. */
export type Voice = 'book' | 'mono' | 'sign'
/** A voice, its weight, and `italic`: `book 600`, `book 400 italic`. */
export type Face = `${Voice} ${number}` | `${Voice} ${number} italic`
export type Align = 0 | 1 | 2

/** One thing to draw. Colors are `#rrggbb` or `#rrggbbaa`; places are points from the frame's top left; text stands on its baseline. */
export type Op =
  /** A shape filled, or stroked `width` wide. */
  | ['fill', path: string, color: string]
  | ['line', path: string, color: string, width: number]
  /** A drawing in its own units, moved to (x, y) and scaled by k. */
  | ['mark', x: number, y: number, k: number, path: string, color: string, width?: number]
  /** Words wrapped to `w`, at most `lines` of them, `lead` apart; the last ends in an ellipsis where words are left over. */
  | ['text', x: number, y: number, w: number, lines: number, face: Face, size: number, lead: number, color: string, words: string, align?: Align | undefined, halo?: string | undefined]
  /** One line in small caps, tracked, and set smaller where it is wider than `w`. */
  | ['caps', x: number, y: number, w: number, face: Face, size: number, color: string, words: string, align?: Align | undefined, halo?: string | undefined]
  /** A dot, filled, or drawn `width` wide. */
  | ['dot', x: number, y: number, r: number, color: string, width?: number]
  /** One line of runs, one after another; the last gives way where they do not fit in `w`. */
  | ['runs', x: number, y: number, w: number, runs: Array<[face: Face, size: number, color: string, words: string]>]
  /** Light that falls off to nothing at `r`. */
  | ['glow', x: number, y: number, r: number, color: string]
  /** One color turning into another from top to bottom, or from left to right where `across` is 1. */
  | ['fade', x: number, y: number, w: number, h: number, from: string, to: string, across?: 1]
  /** A picture in cells, left to right and down: a palette (six hex digits a color) and one letter of {@link CELLS} a cell, a run of one written as the letter, `!`, and its length in base 36, `;`. */
  | ['cells', x: number, y: number, w: number, h: number, columns: number, palette: string, cells: string]

/** What lies under a finger: `to` shows another view of this scene, `open` goes to a place in Rex. */
export interface Tap { x: number; y: number; w: number; h: number; to?: string; open?: string }

export interface View {
  /** The color at the frame's edges. */
  ground: string
  /** The name in {@link Scene.grounds} of what is drawn first, where views share it. */
  over?: string | undefined
  draw: Op[]
  /** Drawn only while the picture is new. */
  fresh?: Op[] | undefined
  /** Drawn only once it is old, under the words that say so, which stand at `asOf`. */
  stale?: Op[] | undefined
  asOf: [x: number, y: number, align: Align, color: string]
  taps: Tap[]
}

export interface Scene {
  v: 1
  /** The size it was drawn for. */
  size: Size
  /** When it was drawn, epoch ms. */
  at: number
  /** The view to open on. */
  first: string
  views: Record<string, View>
  grounds: Record<string, Op[]>
  /** The same in a few words, where no picture can be: the Lock Screen. */
  lock: { count: number; word: string; lines: string[] }
}

/** The sizes a widget comes in, in points. */
export const FRAMES = {
  small: { w: 162, h: 162 },
  medium: { w: 342, h: 162 },
  large: { w: 342, h: 358 },
  extraLarge: { w: 342, h: 554 },
  extraWide: { w: 742, h: 358 },
} as const
export type Size = keyof typeof FRAMES
export interface Frame { size: Size; w: number; h: number }
/** The frame for a size a phone names; one with no picture of its own (the Lock Screen) is drawn as the smallest. */
export const frameOf = (size: unknown): Frame => {
  const known = typeof size === 'string' && size in FRAMES ? size as Size : 'small'
  return { size: known, ...FRAMES[known] }
}

export const CELLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

const n = (v: number): number => Math.round(v * 10) / 10

/** A view being drawn. */
export class Sheet {
  readonly draw: Op[] = []
  readonly taps: Tap[] = []
  asOf: View['asOf'] = [0, 0, 0, '#000000']
  fresh?: Op[]
  stale?: Op[]
  over?: string
  readonly ground: string
  constructor(ground: string) { this.ground = ground }

  put(...ops: Op[]): this { this.draw.push(...ops); return this }
  rect(x: number, y: number, w: number, h: number, color: string): this { return this.put(['fill', `M${n(x)} ${n(y)}h${n(w)}v${n(h)}h${n(-w)}z`, color]) }
  rule(x: number, y: number, w: number, color: string, width = 0.7): this { return this.put(['line', `M${n(x)} ${n(y)}h${n(w)}`, color, width]) }
  disc(x: number, y: number, r: number, color: string): this { return this.put(['dot', n(x), n(y), n(r), color]) }
  ring(x: number, y: number, r: number, color: string, width = 1.2): this { return this.put(['dot', n(x), n(y), n(r), color, width]) }
  glow(x: number, y: number, r: number, color: string): this { return this.put(['glow', n(x), n(y), n(r), color]) }
  fade(x: number, y: number, w: number, h: number, from: string, to: string, across?: 1): this { return this.put(['fade', n(x), n(y), n(w), n(h), from, to, across]) }
  text(x: number, y: number, w: number, face: Face, size: number, color: string, words: string, o: { lines?: number; lead?: number; align?: Align; halo?: string } = {}): this {
    return words ? this.put(['text', n(x), n(y), n(w), o.lines ?? 1, face, size, o.lead ?? Math.round(size * 1.28), color, words, o.align, o.halo]) : this
  }
  caps(x: number, y: number, w: number, face: Face, size: number, color: string, words: string, align: Align = 0, halo?: string): this {
    return this.put(['caps', n(x), n(y), n(w), face, size, color, words, align, halo])
  }
  tap(x: number, y: number, w: number, h: number, what: Pick<Tap, 'to' | 'open'>): this {
    if (what.to !== undefined || what.open !== undefined) this.taps.push({ x: n(x), y: n(y), w: n(w), h: n(h), ...what })
    return this
  }
  view(): View { return { ground: this.ground, over: this.over, draw: this.draw, fresh: this.fresh, stale: this.stale, asOf: this.asOf, taps: this.taps } }
}

export const plate = (x: number, y: number, w: number, h: number, r: number): string =>
  `M${n(x + r)} ${n(y)}h${n(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n(h - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${r}h${n(2 * r - w)}a${r} ${r} 0 0 1 ${-r} ${-r}v${n(2 * r - h)}a${r} ${r} 0 0 1 ${r} ${-r}z`

/** `items` in pages of `size`. There is always a first page. */
export function pages<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = []
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size))
  return out.length ? out : [[]]
}

/** What a worker wrote, as one plain line: the marks of Markdown would only be in the way. */
export function plain(text: string): string {
  return text
    .replace(/```[^]*?```/g, ' ')
    .replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)\s]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+\.)\s+/gm, '')
    .replace(/\*\*|__|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}
/** The first `most` letters of `words`, cut at a word: more than any row has room for, and less than a phone wants to carry. */
export function clip(words: string, most: number): string {
  if (words.length <= most) return words
  const cut = words.slice(0, most), at = cut.lastIndexOf(' ')
  return `${cut.slice(0, at > most * 0.6 ? at : most).replace(/[\s,;:.–-]+$/, '')}…`
}
