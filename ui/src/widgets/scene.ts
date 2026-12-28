// A picture of Shuttle small enough for a phone's Home Screen. Everything a
// widget shows is worked out here, by the code the Desk, Channels and the
// Fleet Map run on; the widget itself only paints a scene and says what was
// tapped. So a scene is plain data: what to draw, in order, and what lies
// under a finger.

/** `book`, `mono` and `sign` are the board's three voices (styles/type.css), the others those that a worker's own page may speak in; the painter sets each in the phone's nearest face. */
export type Voice = 'book' | 'mono' | 'sign' | 'sans' | 'rounded' | 'georgia' | 'palatino' | 'baskerville' | 'hoefler' | 'didot' | 'cochin' | 'times' | 'avenir' | 'futura' | 'optima'
/** A voice, its weight, and `italic`: `book 600`, `book 400 italic`. */
export type Face = `${Voice} ${number}` | `${Voice} ${number} italic`
export type Align = 0 | 1 | 2

/** One thing to draw. Colors are `#rrggbb` or `#rrggbbaa`; places are points from the frame's top left; text stands on its baseline. */
export type Op =
  /** A shape filled, or stroked `width` wide, in dashes where they are given. */
  | ['fill', path: string, color: string]
  | ['line', path: string, color: string, width: number, dash?: number[]]
  /** A drawing in its own units, moved to (x, y) and scaled by k. */
  | ['mark', x: number, y: number, k: number, path: string, color: string, width?: number]
  /** Words wrapped to `w`, at most `lines` of them, `lead` apart; the last ends in an ellipsis where words are left over. */
  | ['text', x: number, y: number, w: number, lines: number, face: Face, size: number, lead: number, color: string, words: string, align?: Align | undefined, halo?: string | undefined]
  /** One line set to be `w` wide whatever the phone's face makes of it, and turned `turn` degrees round its start. */
  | ['set', x: number, y: number, w: number, face: Face, size: number, color: string, words: string, turn?: number]
  /** One line in small caps, tracked, and set smaller where it is wider than `w`. */
  | ['caps', x: number, y: number, w: number, face: Face, size: number, color: string, words: string, align?: Align | undefined, halo?: string | undefined]
  /** Dots of one kind, their places one after another (x, y, x, y…), filled, or drawn `width` wide. */
  | ['dots', at: number[], r: number, color: string, width?: number]
  /** One line of runs, one after another; the last gives way where they do not fit in `w`. */
  | ['runs', x: number, y: number, w: number, runs: Array<[face: Face, size: number, color: string, words: string]>]
  /** Lights of one kind, each falling off to nothing at `r`. */
  | ['glows', at: number[], r: number, color: string]
  /** One color turning into another from top to bottom, or from left to right where `across` is 1. */
  | ['fade', x: number, y: number, w: number, h: number, from: string, to: string, across?: 1]
  /** A picture in cells, left to right and down: a palette (six hex digits a color) and one letter of {@link CELLS} a cell, a run of one written as the letter, `!`, and its length in base 36, `;`. */
  | ['cells', x: number, y: number, w: number, h: number, columns: number, palette: string, cells: string]
  /** Things of which only what lies in a rectangle shows. At the outermost one's edges shapes are cut, while a line of words stands whole or not at all, and so does a rectangle no higher than a line can be, 40. */
  | ['within', x: number, y: number, w: number, h: number, ops: Op[]]
  /** One of {@link Scene.parts}, moved to (x, y) and scaled by k. */
  | ['use', x: number, y: number, k: number, part: string]

/**
 * What lies under a finger in a frame. `open` goes to Rex: to a thread
 * (`<uid>@<origin>`), to a thread's tapestry (`page:<uid>@<origin>`), or to one
 * of Shuttle's own pages (`desk`, `map`, `channels`). `on` goes to another
 * place of the widget, the next or one further in, and `back` returns.
 */
export type Tap = [does: 'open' | 'on' | 'back', x: number, y: number, w: number, h: number, where: string]

export interface View {
  /** The color at the frame's edges. */
  ground: string
  draw: Op[]
  /** What stands where an old picture gives its age, drawn for as long as the picture is fresh. */
  fresh: Op[]
  /** What stands there once it is old. The phone puts the age ("As of 9:58") into the `text` that has no words. */
  old: Op[]
  taps: Tap[]
}

/** One size of a widget: the views of it that are drawn, and the one it opens on. */
export interface Book { first: string; views: Record<string, View> }

/** How many lines `Lock.body` has, and about how many letters fill them. */
export const LOCK_LINES = 3, LOCK_WORDS = 120

/**
 * The Lock Screen, where iOS sets plain words: `count` over `word` in the
 * circle under the clock, `head` and `side` over three lines of `body` in the
 * rectangle beside it, and `line` over the clock.
 */
export interface Lock {
  count: number
  word: string
  head: string
  side: string
  body: string
  line: string
  /** Where a tap on the rectangle leads, as the tap `open` does. */
  open: string
}

export interface Scene {
  v: 3
  /** When it was drawn, epoch ms. */
  at: number
  lock: Lock
  sizes: Partial<Record<Size, Book>>
  /** What more than one view draws, once. */
  parts: Record<string, Op[]>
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
export const SIZES = Object.keys(FRAMES) as Size[]
export interface Frame { size: Size; w: number; h: number }
/** The frame for a size a phone names; one with no picture of its own (the Lock Screen) is drawn as the smallest. */
export const frameOf = (size: unknown): Frame => {
  const known = typeof size === 'string' && size in FRAMES ? size as Size : 'small'
  return { size: known, ...FRAMES[known] }
}

export const CELLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'

const n = (v: number): number => Math.round(v * 10) / 10

/** What the views of a scene draw alike. */
export class Parts {
  readonly drawn = new Map<string, Op[]>()
  private readonly names = new Map<string, string>()
  /** The name of the part called `key`, which `draw` makes the first time it is asked for. */
  of(key: string, draw: () => Op[]): string {
    let name = this.names.get(key)
    if (name === undefined) {
      this.names.set(key, name = this.names.size.toString(36))
      this.drawn.set(name, draw())
    }
    return name
  }
}

/** What Shuttle has to show in a widget, whatever the size. */
export interface Subject {
  lock: Lock
  /** Where the widget can stand, in the order a finger steps through them; it opens on the first. */
  places: string[]
  /** Whether it can stand at a place that only a tap leads to, such as a thread. */
  knows?(place: string): boolean
  /** Whether a place can be drawn before a finger asks for it; every one can where this is absent. */
  ahead?(place: string): boolean
  view(parts: Parts, frame: Frame, place: string): View
}
/** The one place of a picture that has no next. */
export const STILL = ['']

/** Things being drawn, and what lies under a finger. */
export class Sheet {
  readonly draw: Op[] = []
  readonly taps: Tap[] = []

  put(...ops: Op[]): this { this.draw.push(...ops); return this }
  use(x: number, y: number, part: string, k = 1): this { return this.put(['use', n(x), n(y), Math.round(k * 1e4) / 1e4, part]) }
  rect(x: number, y: number, w: number, h: number, color: string): this { return this.put(['fill', `M${n(x)} ${n(y)}h${n(w)}v${n(h)}h${n(-w)}z`, color]) }
  rule(x: number, y: number, w: number, color: string, width = 0.7): this { return this.put(['line', `M${n(x)} ${n(y)}h${n(w)}`, color, width]) }
  disc(x: number, y: number, r: number, color: string): this { return this.put(['dots', [n(x), n(y)], n(r), color]) }
  ring(x: number, y: number, r: number, color: string, width = 1.2): this { return this.put(['dots', [n(x), n(y)], n(r), color, width]) }
  glow(x: number, y: number, r: number, color: string): this { return this.put(['glows', [n(x), n(y)], n(r), color]) }
  fade(x: number, y: number, w: number, h: number, from: string, to: string, across?: 1): this { return this.put(['fade', n(x), n(y), n(w), n(h), from, to, across]) }
  text(x: number, y: number, w: number, face: Face, size: number, color: string, words: string, o: { lines?: number; lead?: number; align?: Align; halo?: string } = {}): this {
    return words ? this.put(['text', n(x), n(y), n(w), o.lines ?? 1, face, size, o.lead ?? Math.round(size * 1.28), color, words, o.align, o.halo]) : this
  }
  /** This sheet as a view on `ground`. What is `fresh` gives way to the picture's age at (x, y), on `under` where the picture is too bright for words. */
  view(ground: string, taps: Tap[], [x, y, w, color, align]: [x: number, y: number, w: number, color: string, align: Align], fresh: Op[] = [], under: Op[] = []): View {
    return { ground, draw: this.draw, fresh, old: [...under, ['text', n(x), n(y), n(w), 1, 'book 600', 13, 16, color, '', align]], taps }
  }
  /** The sign, its point at (x, y), that a tap leads on to more. */
  onward(x: number, y: number, color: string): this { return this.put(['line', `M${n(x - 5)} ${n(y - 5.5)}l5.5 5.5l-5.5 5.5`, color, 1.8]) }
  /** The sign that a tap returns, as far to the left of its finger's place. */
  homeward(x: number, y: number, color: string): this { return this.put(['line', `M${n(x)} ${n(y - 5.5)}l-5.5 5.5l5.5 5.5`, color, 1.8]) }
  /** Two fingers' places at the right of a foot `high` high: to the page after this one, and to the one before. */
  pager({ w, h }: Frame, high: number, color: string, after?: string, before?: string): this {
    const y = h - high, tall = high - EDGE
    if (after !== undefined) this.onward(w - 21, h - 20.5, color).tap(w - EDGE - PAGER, y, PAGER, tall, 'on', after)
    if (before !== undefined) this.homeward(w - EDGE - 1.5 * PAGER + 3, h - 20.5, color).tap(w - EDGE - 2 * PAGER, y, PAGER, tall, 'back', before)
    return this
  }
  caps(x: number, y: number, w: number, face: Face, size: number, color: string, words: string, align: Align = 0, halo?: string): this {
    return this.put(['caps', n(x), n(y), n(w), face, size, color, words, align, halo])
  }
  tap(x: number, y: number, w: number, h: number, does: Tap[0], where: string): this { this.taps.push([does, n(x), n(y), n(w), n(h), where]); return this }
  /** Lets what is left of the frame open `where`, in every gap between the places that lead elsewhere that a finger can hit. */
  rest({ w, h }: Frame, where: string): this {
    const cuts = [...new Set([EDGE, h - EDGE, ...this.taps.flatMap(([, , y, , high]) => [y, n(y + high)])])].filter(y => y >= EDGE && y <= h - EDGE).sort((a, b) => a - b)
    const gaps: Box[] = []
    let above: Box[] = []
    cuts.slice(1).forEach((end, i) => {
      const y = cuts[i], beside = this.taps.filter(([, , top, , high]) => top < end && y < n(top + high)).sort((a, b) => a[1] - b[1]), here: Box[] = []
      let x = EDGE
      for (const [left, right] of [...beside.map(([, left, , wide]) => [left, n(left + wide)]), [w - EDGE, w]]) {
        if (left > x) {
          // A gap under one just as wide goes on with it.
          const gap = above.find(each => each.x === x && n(each.x + each.w) === left)
          if (gap) gap.h = n(end - gap.y)
          else gaps.push({ x, y, w: n(left - x), h: n(end - y) })
          here.push(gap ?? gaps[gaps.length - 1])
        }
        x = Math.max(x, right)
      }
      above = here
    })
    for (const gap of gaps) if (gap.w >= LEAST && gap.h >= LEAST) this.tap(gap.x, gap.y, gap.w, gap.h, 'open', where)
    return this
  }
}

export interface Box { x: number; y: number; w: number; h: number }
/** What iOS keeps of a frame at each edge, and the least a finger can hit. */
export const EDGE = 8
const LEAST = 32
/** How wide each of a pager's two places is. */
export const PAGER = 44

export const plate = (x: number, y: number, w: number, h: number, r: number): string =>
  `M${n(x + r)} ${n(y)}h${n(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n(h - 2 * r)}a${r} ${r} 0 0 1 ${-r} ${r}h${n(2 * r - w)}a${r} ${r} 0 0 1 ${-r} ${-r}v${n(2 * r - h)}a${r} ${r} 0 0 1 ${r} ${-r}z`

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
