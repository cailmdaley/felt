// The Desk on a phone's Home Screen: what waits on the human, what works, and
// what was closed for review, a folio each, as the board's own Desk has them.
import { lastActive, type Waits } from '../board/attention.js'
import { DESK_COLUMNS, DESK_FOLIO_NAME, DESK_SECTIONS, DESK_SECTION_TITLE, deskOrder, type DeskFamily, type DeskSection } from '../board/deskOrdering.js'
import type { KanbanCard } from '../board/KanbanTypes.js'
import { slug } from '../board/threadOutline.js'
import type { ThreadIndex } from '../board/threads.js'
import { turnOf } from '../board/turn.js'
import { relativeAge } from '../sdk/civilDay.js'
import { EM, INITIALS } from './initials.js'
import { board } from './pigments.js'
import { clip, FINGER, footed, GAP, lastPage, nearest, place, placed, plain, plate, rolled, Sheet, type Box, type Face, type Frame, type Leaves, type Parts, type Rows, type Subject, type View } from './scene.js'

interface Line {
  card: KanbanCard
  /** What it wants; empty where it only works. */
  words: string
  at: number
  /** Its worker is mid-turn: the board's dot breathes, and here it glows. */
  busy: boolean
  family: string
  /** A thread standing under its family's own line. */
  under: boolean
}

/** A folio that begins under the end of the one before: `fits` of its lines stand there, each `high`. */
interface Next { folio: DeskSection; lines: Line[]; high: number; fits: number }
/** How high its title stands there. */
const HEAD = 42
/** The least height of a folio's line: what wants something says it, under its name. */
const least = (folio: DeskSection): number => folio === 'working' ? 34 : 58

/** Every line of a folio, in the Desk's order. */
function linesOf(folio: DeskSection, families: readonly DeskFamily[]): Line[] {
  if (folio === 'working') {
    return families.flatMap(family => {
      const busy = [family.root, ...family.live].filter(card => turnOf(card).turn !== 'none')
      return busy.map((card): Line => ({
        card, words: '', at: lastActive(card), family: slug(family.root), under: card !== family.root && busy[0] === family.root,
        busy: turnOf(card).turn === 'working',
      }))
    })
  }
  return families
    .flatMap(family => family.waits.map(wait => ({ family, ...wait })))
    .filter(({ want }) => (want.kind === 'review') === (folio === 'review'))
    .sort((a, b) => Number(b.want.kind === 'ask') - Number(a.want.kind === 'ask') || b.want.at - a.want.at)
    .map(({ family, card, want }): Line => ({
      card, at: want.at, family: slug(family.root), under: false, busy: false,
      words: plain(want.kind === 'review' && want.text === 'for review' ? card.outcome ?? want.text : want.text),
    }))
}

const EMPTY: Readonly<Partial<Record<DeskSection, string>>> = { waiting: 'Nothing waits on you.', working: 'Nothing is working.', review: 'Nothing to review.' }
const address = (card: KanbanCard): string => `${card.uid ?? card.id}@${card.originId}`
/** The one place of the frames that show the whole Desk at once. */
const WHOLE = 'desk#0'

export function desk(index: ThreadIndex, waits: Waits, o: { now: number; night: boolean }): Subject {
  const { now, night } = o, ink = night ? board.night : board.day, quiet = ink('--kbn-ink-soft', 0.84)
  const order = deskOrder(index, waits), families = DESK_SECTIONS.flatMap(section => order.sections[section])
  const folios = DESK_COLUMNS.map(folio => ({ folio, lines: linesOf(folio, families) }))
  const opening = folios.find(each => each.lines.length) ?? folios[0], waiting = folios[0].lines, working = folios[1].lines
  return {
    lock: { count: waiting.length, word: 'waiting', head: `${waiting.length} waiting`, side: waiting[0]?.at ?? '', body: waiting[0] ? clip(`${slug(waiting[0].card)}: ${waiting[0].words}`, 90) : 'Nothing waits on you', line: `${waiting.length} waiting, ${working.length} working` },
    leaves(parts, frame, at) {
      // The smallest frame has room for a count; the widest lays the three folios side by side, as the board does.
      if (frame.size !== 'small' && frame.size !== 'extraWide') return leaves(parts, frame, at)
      return { first: WHOLE, home: WHOLE, near: [], view: () => frame.size === 'small' ? glance(parts, frame) : spread(parts, frame) }
    },
  }

  /** A folio's illuminated initial, `size` high, standing at (x, y). */
  function initial(parts: Parts, sheet: Sheet, folio: DeskSection, x: number, y: number, size: number): void {
    const letter = DESK_SECTION_TITLE[folio][0] as 'W' | 'A', [body, frill] = INITIALS[letter], k = size / EM
    sheet.use(x, y, parts.of(`frill:${letter}`, () => [['fill', frill, ink('--kbn-ink-muted', night ? 0.7 : 0.62)]]), k)
    sheet.use(x, y, parts.of(`initial:${folio}`, () => [['fill', body, ink(folio === 'working' ? '--kbn-agent' : '--kbn-owed-bright')]]), k)
  }
  function paper({ w, h }: Frame): Sheet { return new Sheet().fade(-12, 0, w + 24, h, ink('--kbn-sheet'), ink('--kbn-parchment')) }

  /** A line of a folio, `width` wide from the row's left edge, with `lines` of what it wants. The small frames are read from farther off, so their letters stand heavier. */
  function row(parts: Parts, line: Line, x: number, width: number, lines: number, tight: boolean, ruled: boolean): string {
    return parts.of(`line:${line.card.uid ?? line.card.id}:${line.words ? 'waits' : 'works'}:${x}:${width}:${lines}:${ruled}`, () => {
      const sheet = new Sheet(), book = (slope = ''): Face => `book ${tight ? 600 : 400}${slope}` as Face, inset = line.under ? 15 : 0, left = x + 16 + inset, first = lines ? 18 : 22
      if (ruled) sheet.rule(x + 16, 0, width - 14, ink('--kbn-rule'))
      // The board's state dot (stateDot.ts): gold for what waits on the human, blue for work.
      const dot = ink(line.words ? '--kbn-owed-bright' : '--kbn-agent')
      if (line.busy) sheet.glow(x + 4.5 + inset, first - 4.8, 9.5, dot)
      sheet.disc(x + 4.5 + inset, first - 4.8, line.busy || line.words ? 4 : 3.4, dot)
      const name: [Face, number, string, string] = [`mono ${line.under ? 400 : 600}`, 13.5, ink(line.under ? '--kbn-ink-soft' : '--kbn-ink'), slug(line.card)], alone = line.family === slug(line.card) || line.under
      sheet.put(['runs', left, first, x + width - left - 38, alone ? [name] : [name, [book(' italic'), tight ? 16 : 13, quiet, line.family]]])
      sheet.text(x + width, first, 40, tight ? 'mono 600' : 'mono 400', tight ? 13 : 12, quiet, relativeAge(line.at, now, { short: true }), { align: 2 })
      if (lines) sheet.text(left, first + (tight ? 19 : 18), x + width - left, book(), tight ? 16 : 13.5, ink('--kbn-ink-soft'), clip(line.words, 116), { lines, lead: 17 })
      return sheet.draw
    })
  }

  /** One folio at a time, its tabs along the foot, or, where the frame is low, the title that leads to the next. */
  function leaves(parts: Parts, frame: Frame, at: string): Leaves {
    const { size, w, h } = frame, tight = size === 'medium', top = tight ? 52 : 60, strip = tight ? 0 : 58, window: Box = { x: 0, y: top, w, h: h - top - strip }, wide = w - 36 - (tight ? FINGER : 0)
    const rowsOf = (folio: DeskSection): Rows => tight
      ? { window, high: window.h / 2, fits: 2, back: { x: w - 8 - FINGER, y: top + GAP, w: FINGER, h: FINGER }, on: { x: w - 8 - FINGER, y: h - 8 - FINGER, w: FINGER, h: FINGER } }
      : footed(window, least(folio))
    const lists = folios.map(({ folio, lines }) => [folio as string, lastPage(lines.length, rowsOf(folio))] as const)
    const wanted = placed(at), found = lists.find(([list]) => list === wanted.list), home = place(opening.folio, 0), first = found ? place(found[0], Math.min(found[1], wanted.page)) : home
    return { first, home, near: nearest(lists, first), view }

    function view(name: string): View {
      const { list, page } = placed(name), { folio, lines } = folios.find(each => each.folio === list) ?? opening, over = new Sheet(), words = folio === 'working' ? 0 : tight ? 1 : 2
      const rows = rowsOf(folio), last = lastPage(lines.length, rows), end = (lines.length - last * rows.fits) * rows.high, next = tight || !lines.length ? undefined : following(folio, rows.fits * rows.high - end)
      const roll = lines.length ? rolled(parts, over, size, {
        rows, name: folio, page, count: lines.length, row: i => row(parts, lines[i], 18, wide, words, tight, i > 0 && !lines[i].under), after: next && title(next),
        ink: quiet, ground: alpha => ink('--kbn-parchment', alpha), tap: (i, box) => { over.tap(14, box.y, wide + 8, box.h, { open: address(lines[i].card) }) },
      }) : undefined
      if (next && page === last) {
        over.tap(8, top + end + 1, w - 16, HEAD - 2, { to: place(next.folio, 0) })
        next.lines.slice(0, next.fits).forEach((line, i) => { over.tap(14, top + end + HEAD + i * next.high + 1, wide + 8, next.high - 2, { open: address(line.card) }) })
      }
      if (!lines.length) over.text(w / 2, top + window.h / 2, w - 40, 'book 400 italic', 17, ink('--kbn-ink-soft'), EMPTY[folio] ?? '', { align: 1 })
      if (tight) over.tap(8, 8, w - 16, FINGER, { to: place(folios[(folios.findIndex(each => each.folio === folio) + 1) % folios.length].folio, 0) })
      else folios.forEach((each, i) => { const { x, y, w: wide } = tab(frame, i); if (each.folio !== folio || page) over.tap(x, y - 3, wide, FINGER, { to: place(each.folio, 0) }) })
      return { ground: ink('--kbn-parchment'), under: under(parts, frame, folio, lines.length), roll, over: over.draw, asOf: [w - 18, tight ? 35 : 46, 2, quiet, ink('--kbn-sheet'), 0], taps: over.taps }
    }
    /** The next folio with something in it, where at least one of its lines stands whole in `room`, under its title. */
    function following(folio: DeskSection, room: number): Next | undefined {
      const next = folios.slice(folios.findIndex(each => each.folio === folio) + 1).find(each => each.lines.length), high = next ? least(next.folio) : 0, fits = next ? Math.min(next.lines.length, Math.floor((room - HEAD) / high)) : 0
      return next && fits > 0 ? { ...next, high, fits } : undefined
    }
    /** The top of a folio, as it stands under the end of the one before. */
    function title({ folio, lines, high, fits }: Next): string {
      return parts.of(`next:${size}:${folio}:${fits}`, () => {
        const sheet = new Sheet().rule(16, 0, w - 32, ink('--kbn-rule-strong')), size = 22, y = HEAD - 9
        initial(parts, sheet, folio, 16, y, size)
        sheet.caps(16 + size * 1.06, y - 1, 210, 'book 500', 15.5, ink('--kbn-ink'), DESK_SECTION_TITLE[folio].slice(1).toUpperCase()).text(w - 18, y - 1, 60, 'mono 600', 13, quiet, String(lines.length), { align: 2 })
        for (let i = 0; i < fits; i++) sheet.use(0, HEAD + i * high, row(parts, lines[i], 18, wide, folio === 'working' ? 0 : 2, false, i > 0 && !lines[i].under))
        return sheet.draw
      })
    }
  }
  /** Paper, the folio's title and how much it holds, and its tabs. */
  function under(parts: Parts, frame: Frame, folio: DeskSection, count: number): string {
    return parts.of(`under:${frame.size}:${folio}`, () => {
      const { size, w } = frame, tight = size === 'medium', sheet = paper(frame), high = tight ? 26 : 33, y = tight ? 37 : 48
      initial(parts, sheet, folio, 16, y, high)
      // The initial stands for the title's first letter.
      sheet.caps(16 + high * 1.06, y - 1, 210, tight ? 'book 700' : 'book 500', tight ? 19.5 : 22, ink('--kbn-ink'), DESK_SECTION_TITLE[folio].slice(1).toUpperCase())
      sheet.text(w - 18, y - 2, 60, 'mono 600', 15, quiet, tight ? `${count} ›` : String(count), { align: 2 })
      // Where the first row's own rule falls, on any page.
      sheet.rule(16, tight ? 52 : 60, w - 32, ink('--kbn-rule-strong'))
      if (!tight) tabs(sheet, frame, folio)
      return sheet.draw
    })
  }
  function tab({ w, h }: Frame, i: number): { x: number; y: number; w: number } { const each = (w - 28 - 2 * 8) / 3; return { x: 14 + i * (each + 8), y: h - 50, w: each } }
  function tabs(sheet: Sheet, frame: Frame, on: DeskSection): void {
    folios.forEach(({ folio, lines }, i) => {
      const { x, y, w: wide } = tab(frame, i), here = folio === on
      sheet.put(['fill', plate(x, y, wide, 38, 4), ink(here ? '--kbn-plate' : '--kbn-paper', here ? 1 : 0.55)], ['line', plate(x, y, wide, 38, 4), ink(here ? '--kbn-owed-bright' : '--kbn-rule-strong'), here ? 1.1 : 0.8])
      sheet.text(x + 9, y + 24, wide - 33, 'book 600', 14, ink(here ? '--kbn-ink' : '--kbn-ink-soft'), DESK_FOLIO_NAME[folio] ?? '')
      if (!here) sheet.text(x + wide - 8, y + 23.5, 40, 'mono 500', 12, quiet, String(lines.length), { align: 2 })
    })
  }

  function spread(parts: Parts, frame: Frame): View {
    const { w, h } = frame, sheet = paper(frame), column = (w - 48 - 2 * 28) / 3
    folios.forEach(({ folio, lines }, i) => {
      const x = 24 + i * (column + 28), fits = Math.floor((h - 76) / least(folio)), high = (h - 76) / fits
      initial(parts, sheet, folio, x, 48, 32)
      sheet.caps(x + 34, 47, column - 64, 'book 500', 19, ink('--kbn-ink'), DESK_SECTION_TITLE[folio].slice(1).toUpperCase())
      sheet.text(x + column, 46, 40, 'mono 500', 14, quiet, String(lines.length), { align: 2 }).rule(x, 58, column, ink('--kbn-rule-strong'))
      lines.slice(0, fits).forEach((line, n) => {
        sheet.use(x, 64 + n * high, row(parts, line, 0, column, folio === 'working' ? 0 : 2, false, n > 0 && !line.under)).tap(x - 4, 65 + n * high, column + 8, high - 2, { open: address(line.card) })
      })
      if (!lines.length) sheet.text(x, 88, column, 'book 400 italic', 15, ink('--kbn-ink-soft'), EMPTY[folio] ?? '')
    })
    return { ground: ink('--kbn-parchment'), under: parts.of(`under:${frame.size}`, () => sheet.draw), over: [], asOf: [w - 24, 22, 2, quiet, ink('--kbn-sheet'), 0], taps: sheet.taps }
  }

  /** The smallest frame: how many wait, and the first of them. */
  function glance(parts: Parts, frame: Frame): View {
    const { w } = frame, { folio, lines } = opening, sheet = paper(frame), first = lines[0]
    initial(parts, sheet, folio, 14, 46, 36)
    sheet.text(w - 17, 44, 70, 'book 600', 34, ink('--kbn-ink'), String(lines.length), { align: 2 }).text(16, 70, w - 32, 'book 700', 18, ink('--kbn-ink'), DESK_FOLIO_NAME[folio] ?? '').rule(16, 78, w - 32, ink('--kbn-rule-strong'))
    if (first) {
      sheet.text(16, 97, w - 32, 'mono 600', 13.5, ink('--kbn-ink'), slug(first.card)).text(16, 117, w - 32, 'book 600', 16, ink('--kbn-ink-soft'), clip(first.words, 70) || `with ${lines.length - 1} more`, { lines: 2, lead: 18 })
      sheet.tap(8, 80, w - 16, 74, { open: address(first.card) })
    } else sheet.text(16, 104, w - 32, 'book 600', 17, ink('--kbn-ink-soft'), EMPTY[folio] ?? '', { lines: 2 })
    return { ground: ink('--kbn-parchment'), under: parts.of(`under:${frame.size}`, () => sheet.draw), over: [], asOf: [16, 135, 0, quiet, ink('--kbn-parchment'), w - 32], taps: sheet.taps }
  }
}
