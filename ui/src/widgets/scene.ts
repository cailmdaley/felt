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
  /** One of {@link Scene.parts}, moved to (x, y) and scaled by k. */
  | ['use', x: number, y: number, k: number, part: string]

/** What lies under a finger in a frame: `to` shows another view of it, `open` goes to a place in Rex. */
export type Tap = [does: 'to' | 'open', x: number, y: number, w: number, h: number, where: string]

/**
 * A list longer than its window. The page on show fills the window from the
 * top, and the pages before and after it lie right above and below, out of
 * sight but for the rows that show at its foot: so turning a page moves the
 * list by `step`, as a finger would scroll it.
 */
export interface Roll {
  x: number; y: number; w: number; h: number
  /** How high a page is, and how much of the next one shows under it. */
  step: number
  peek: number
  /** Which page is on show, from 0. */
  at: number
  /** The parts that hold the page before, the page on show and the page after; empty where there is none. */
  pages: [before: string, here: string, after: string]
}

export interface View {
  /** The color at the frame's edges. */
  ground: string
  /** The part under everything, which stands still while the list rolls. */
  under: string
  roll?: Roll | undefined
  /** Drawn last, and as still. */
  over: Op[]
  /** Where the words that give an old picture's age stand, their ink, and the plate under them: its color, and how wide it is at least. */
  asOf: [x: number, y: number, align: Align, ink: string, plate: string, wide: number]
  taps: Tap[]
}

/** One size of a widget: the views of it that are drawn, and the one it opens on. */
export interface Book { first: string; views: Record<string, View> }

/**
 * The Lock Screen, where iOS sets plain words: `count` over `word` in the
 * circle under the clock, `head` and `side` over two lines of `body` in the
 * rectangle beside it, and `line` over the clock.
 */
export interface Lock {
  count: number
  word: string
  head: string
  /** Words, or a time in epoch ms, which the phone writes in its own way. */
  side: string | number
  body: string
  line: string
}

export interface Scene {
  v: 2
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

/** What Shuttle has to show in a view, whatever the size. */
export interface Subject {
  lock: Lock
  /** The view in one frame, for a widget that stands at `at`. */
  leaves(parts: Parts, frame: Frame, at: string): Leaves
}
/** One size of a view, drawn a place at a time. */
export interface Leaves {
  /** The place to open on: `at` where there is such a place, else home. */
  first: string
  home: string
  /** The places a next tap is likely to want, the likeliest first. */
  near: string[]
  view(name: string): View
}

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
  caps(x: number, y: number, w: number, face: Face, size: number, color: string, words: string, align: Align = 0, halo?: string): this {
    return this.put(['caps', n(x), n(y), n(w), face, size, color, words, align, halo])
  }
  tap(x: number, y: number, w: number, h: number, { to, open }: { to?: string | undefined; open?: string | undefined }): this {
    const where = to ?? open
    if (where !== undefined) this.taps.push([to === undefined ? 'open' : 'to', n(x), n(y), n(w), n(h), where])
    return this
  }
}

export interface Box { x: number; y: number; w: number; h: number }

/** A place in a list: the list's name and the page. */
export const place = (list: string, page: number): string => `${list}#${page}`
export function placed(name: string): { list: string; page: number } {
  const cut = name.lastIndexOf('#')
  return { list: cut < 0 ? name : name.slice(0, cut), page: cut < 0 ? 0 : Number(name.slice(cut + 1)) || 0 }
}

/** The places of `lists`, each with its last page, nearest to `here` first: on before back, and another list's top before what lies two pages off. */
export function nearest(lists: ReadonlyArray<readonly [list: string, last: number]>, here: string): string[] {
  const at = placed(here), far = (list: string, page: number): number => list === at.list ? Math.abs(page - at.page) - (page > at.page ? 0.1 : 0) : page + 1.5
  return lists.flatMap(([list, last]) => Array.from({ length: last + 1 }, (_, page) => ({ name: place(list, page), far: far(list, page) })))
    .filter(each => each.name !== here).sort((a, b) => a.far - b.far).map(each => each.name)
}

/** How a list lies in its window. */
export interface Rows {
  window: Box
  /** How high a row is, and how many of them a turn passes over. */
  high: number
  fits: number
  /** Where a finger turns back and on. */
  back: Box
  on: Box
  /** The window's foot, where the first `peek` points of the page to come show: all of it turns on, but for `back`. */
  foot?: Box
  peek?: number
}
/** A finger's height; the space between two places for one; and the height of a foot, which ends clear of its window's end. */
export const FINGER = 44, GAP = 4, FOOT = 54
/** A list turned at its foot: as many whole rows as stand above that, none lower than `least`. */
export function footed(window: Box, least: number, peek = FOOT - 12): Rows {
  const room = window.h - FOOT, fits = Math.max(1, Math.floor(room / least)), y = window.y + room, right = window.x + window.w - 8
  return { window, fits, high: room / fits, back: { x: right - 100 - GAP, y, w: 50, h: FINGER }, on: { x: right - 50, y, w: 50, h: FINGER }, foot: { x: window.x + 8, y, w: window.w - 16, h: FINGER }, peek }
}
export const lastPage = (count: number, { fits }: Rows): number => Math.max(0, Math.ceil(count / fits) - 1)

export interface List {
  rows: Rows
  /** Its name in a place, and the page on show. */
  name: string
  page: number
  count: number
  /** The part that draws a row, its top left at (0, 0). */
  row: (i: number) => string
  /** The part that stands under the last row, where the page has room for one: a phone draws no more of a page than a turn passes over. */
  after?: string | undefined
  /** Where a finger on a row leads. */
  tap: (i: number, box: Box) => void
  /** The marks' ink, and the ground the rows to come fade into. */
  ink: string
  ground: (alpha: number) => string
}
/** What of `list` rolls; and on `over`, the marks that turn it and what lies under a finger. */
export function rolled(parts: Parts, over: Sheet, size: Size, list: List): Roll {
  const { rows: { window, high, fits, back, on, foot }, name, page, count, ink } = list, last = lastPage(count, list.rows)
  const rowsOf = (at: number): number => Math.min(fits, count - at * fits)
  const held = (at: number): string => at < 0 || at > last ? '' : parts.of(`page:${size}:${place(name, at)}`, () => [
    ...Array.from({ length: rowsOf(at) }, (_, i) => list.row(at * fits + i)), ...(at === last && list.after ? [list.after] : []),
  ].map((part, i): Op => ['use', 0, n(i * high), 1, part]))
  // At a foot the marks stand low, under the first line of the rows to come.
  const mark = ({ x, y, w, h }: Box, way: 1 | -1): void => { over.put(['line', `M${n(x + w / 2 - 7)} ${n(y + h / 2 + (foot ? 9 : 0) - 3.5 * way)}l7 ${7 * way}l7 ${-7 * way}`, ink, 2.2]) }
  const lead = ({ x, y, w, h }: Box, to: number): void => { over.tap(x, y, w, h, { to: place(name, to) }) }
  for (let i = 0; i < rowsOf(page); i++) {
    // iOS keeps the frame's last 8 points for itself.
    const y = window.y + i * high, top = Math.max(8, y + 1), end = Math.min(FRAMES[size].h - 8, y + high - 1)
    list.tap(page * fits + i, { x: window.x, y: top, w: window.w, h: end - top })
  }
  if (foot && page < last) {
    // Of the rows to come the first line stands clear, and the rest fades out downwards, and to the side where the marks
    // stand on it. Beside a picture that fades into the list, only past that.
    const end = window.y + window.h, side = (page ? back : on).x - 14, start = window.x ? window.x + 26 : -12
    over.fade(start, foot.y + 26, window.x + window.w + 12 - start, end - foot.y - 26, list.ground(0), list.ground(1)).fade(side, foot.y + 22, 34, end - foot.y - 22, list.ground(0), list.ground(0.94), 1).rect(side + 34, foot.y + 22, window.x + window.w + 12 - side - 34, end - foot.y - 22, list.ground(0.94))
  }
  if (page > 0) { mark(back, -1); lead(back, page - 1) }
  if (page < last) {
    mark(on, 1)
    if (!foot) lead(on, page + 1)
    else if (page) { lead(on, page + 1); lead({ ...foot, w: back.x - GAP - foot.x }, page + 1) }
    else lead(foot, page + 1)
  }
  return { x: n(window.x), y: n(window.y), w: n(window.w), h: n(window.h), step: n(high * fits), peek: list.rows.peek ?? 0, at: page, pages: [held(page - 1), held(page), held(page + 1)] }
}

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
