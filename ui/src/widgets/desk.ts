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
import { clip, EDGE, plain, LOCK_LINES, LOCK_WORDS, Sheet, STILL, type Face, type Frame, type Op, type Parts, type Subject, type View } from './scene.js'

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

/** How much of a folio a column shows: its first `fits` lines, each `high`. */
interface Block { folio: DeskSection; lines: Line[]; high: number; fits: number }
/** How high the title is of a folio that stands under another, and the foot that counts the folios left out. */
const HEAD = 42, FOOT = 42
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
/** The page all of it leads to, but for the threads. */
const PAGE = 'desk'

export function desk(index: ThreadIndex, waits: Waits, o: { now: number; night: boolean }): Subject {
  const { now, night } = o, ink = night ? board.night : board.day, quiet = ink('--kbn-ink-soft', 0.84)
  const order = deskOrder(index, waits), families = DESK_SECTIONS.flatMap(section => order.sections[section])
  const folios = DESK_COLUMNS.map(folio => ({ folio, lines: linesOf(folio, families) }))
  const opening = folios.find(each => each.lines.length) ?? folios[0], waiting = folios[0].lines, working = folios[1].lines
  return {
    lock: { count: waiting.length, word: 'waiting', head: `${waiting.length} waiting`, side: `${working.length} working`, body: lockBody(waiting), line: `${waiting.length} waiting, ${working.length} working`, open: waiting.length === 1 ? address(waiting[0].card) : PAGE },
    places: STILL,
    view: (parts, frame) => frame.size === 'small' ? glance(parts, frame) : frame.size === 'extraWide' ? spread(parts, frame) : column(parts, frame),
  }

  /** The one thread that waits, and what it says; of several, the names of the first, one a line. */
  function lockBody([first, ...more]: readonly Line[]): string {
    if (!first) return 'Nothing waits on you'
    return more.length ? [first, ...more].slice(0, LOCK_LINES).map(({ card }) => clip(slug(card), 28)).join('\n') : clip(`${slug(first.card)}: ${first.words}`, LOCK_WORDS)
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

  /** The folios one under another for as long as there is room, what waits first. */
  function column(parts: Parts, frame: Frame): View {
    const { size, w, h } = frame, tight = size === 'medium', top = tight ? 52 : 60, end = h - (tight ? EDGE : FOOT), wide = w - 36, sheet = paper(frame), blocks: Block[] = []
    let y = top
    for (const { folio, lines } of folios) {
      const high = tight ? 51 : least(folio), start = y + (blocks.length ? HEAD : 0), fits = Math.min(lines.length, Math.floor((end - start) / high))
      // Under another, a folio shows two of its lines at least, or all it has.
      if (fits < Math.max(1, Math.min(lines.length, blocks.length ? 2 : 1))) continue
      blocks.push({ folio, lines, high, fits })
      y = start + fits * high
    }
    // What room is left goes to the lines: each stands a little freer, and a lone one says more.
    const alone = tight && blocks[0]?.fits === 1, spare = (end - y) / blocks.reduce((sum, { fits }) => sum + fits, 0)
    y = top
    blocks.forEach(({ folio, lines, high, fits }, n) => {
      if (n) sheet.rule(16, y, w - 32, ink('--kbn-rule-strong'))
      title(parts, sheet, folio, tight ? null : lines.length, w, n ? y + HEAD - 9 : tight ? 37 : 48, n ? 22 : tight ? 26 : 33)
      y += n ? HEAD : 0
      const each = high + Math.min(tight ? 60 : 9, spare)
      for (const line of lines.slice(0, fits)) {
        sheet.use(0, y, row(parts, line, 18, wide, folio === 'working' ? 0 : alone ? 3 : tight ? 1 : 2, tight, line !== lines[0] && !line.under)).tap(EDGE, y, w - 2 * EDGE, each, 'open', address(line.card))
        y += each
      }
    })
    if (!blocks.length) {
      title(parts, sheet, folios[0].folio, 0, w, tight ? 37 : 48, tight ? 26 : 33)
      sheet.text(w / 2, (top + end) / 2 + 6, w - 40, tight ? 'book 600' : 'book 400 italic', 17, ink('--kbn-ink-soft'), 'Nothing waits, and nothing works.', { align: 1 })
    }
    sheet.rule(16, top, w - 32, ink('--kbn-rule-strong'))
    if (!tight) foot(sheet, frame, folios.filter(({ folio, lines }) => lines.length && !blocks.some(block => block.folio === folio)))
    return sheet.view(ink('--kbn-parchment'), sheet.rest(frame, PAGE).taps, tight ? [w - 18, 35, 130, quiet, 2] : [w - 36, h - 15, 130, quiet, 2], tight && blocks.length ? tally(blocks[0].lines.length, w, 35, 15) : [])
  }
  /** How much a folio holds, at the end of its title. */
  function tally(count: number, w: number, y: number, size: number): Op[] { return new Sheet().text(w - 18, y, 60, 'mono 600', size, quiet, String(count), { align: 2 }).draw }
  /** A folio's title on the line at `y`, its initial `high`, and how much it holds. */
  function title(parts: Parts, sheet: Sheet, folio: DeskSection, count: number | null, w: number, y: number, high: number): void {
    initial(parts, sheet, folio, 16, y, high)
    // The initial stands for the title's first letter.
    sheet.caps(16 + high * 1.06, y - 1, 210, high === 26 ? 'book 700' : 'book 500', high === 26 ? 19.5 : high * 0.67, ink('--kbn-ink'), DESK_SECTION_TITLE[folio].slice(1).toUpperCase())
    if (count !== null) sheet.put(...tally(count, w, y - 2, high > 24 ? 15 : 13))
  }
  /** The folios there was no room for, by name and count, and the sign that all of the Desk is a tap away. */
  function foot(sheet: Sheet, { w, h }: Frame, left: ReadonlyArray<{ folio: DeskSection; lines: Line[] }>): void {
    sheet.rule(16, h - FOOT + 3, w - 32, ink('--kbn-rule'))
    let x = 18
    for (const { folio, lines } of left) {
      const name = DESK_FOLIO_NAME[folio] ?? ''
      sheet.put(['runs', x, h - 15, 130, [['book 600', 14, ink('--kbn-ink-soft'), name], ['mono 500', 12.5, quiet, String(lines.length)]]])
      x += name.length * 7.6 + 46
    }
    sheet.onward(w - 22, h - 19.5, quiet)
  }

  function spread(parts: Parts, frame: Frame): View {
    const { w, h } = frame, sheet = paper(frame), column = (w - 48 - 2 * 28) / 3
    folios.forEach(({ folio, lines }, i) => {
      const x = 24 + i * (column + 28), fits = Math.floor((h - 76) / least(folio)), high = (h - 76) / fits
      initial(parts, sheet, folio, x, 48, 32)
      sheet.caps(x + 34, 47, column - 64, 'book 500', 19, ink('--kbn-ink'), DESK_SECTION_TITLE[folio].slice(1).toUpperCase())
      sheet.text(x + column, 46, 40, 'mono 500', 14, quiet, String(lines.length), { align: 2 }).rule(x, 58, column, ink('--kbn-rule-strong'))
      lines.slice(0, fits).forEach((line, n) => {
        sheet.use(x, 64 + n * high, row(parts, line, 0, column, folio === 'working' ? 0 : 2, false, n > 0 && !line.under)).tap(x - 4, 65 + n * high, column + 8, high - 2, 'open', address(line.card))
      })
      if (!lines.length) sheet.text(x, 88, column, 'book 400 italic', 15, ink('--kbn-ink-soft'), EMPTY[folio] ?? '')
    })
    return sheet.view(ink('--kbn-parchment'), sheet.rest(frame, PAGE).taps, [w - 24, 22, 160, quiet, 2])
  }

  /** The smallest frame: how many wait, and the first of them. */
  function glance(parts: Parts, frame: Frame): View {
    const { w } = frame, { folio, lines } = opening, sheet = paper(frame), first = lines[0]
    initial(parts, sheet, folio, 14, 46, 36)
    sheet.text(w - 17, 44, 70, 'book 600', 34, ink('--kbn-ink'), String(lines.length), { align: 2 }).text(16, 70, w - 32, 'book 700', 18, ink('--kbn-ink'), DESK_FOLIO_NAME[folio] ?? '').rule(16, 78, w - 32, ink('--kbn-rule-strong'))
    const words = new Sheet()
    if (first) {
      sheet.text(16, 97, w - 32, 'mono 600', 13.5, ink('--kbn-ink'), slug(first.card)).tap(8, 80, w - 16, 74, 'open', address(first.card))
      words.text(16, 117, w - 32, 'book 600', 16, ink('--kbn-ink-soft'), clip(first.words, 70) || `with ${lines.length - 1} more`, { lines: 2, lead: 18 })
    } else words.text(16, 104, w - 32, 'book 600', 17, ink('--kbn-ink-soft'), EMPTY[folio] ?? '', { lines: 2 })
    return sheet.view(ink('--kbn-parchment'), sheet.rest(frame, PAGE).taps, [16, 117, w - 32, quiet, 0], words.draw)
  }
}
