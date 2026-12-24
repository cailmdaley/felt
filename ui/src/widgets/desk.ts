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
import { clip, pages, plain, plate, Sheet, type Face, type Frame, type Scene } from './scene.js'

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
/** The most pages of a folio that are drawn ahead; the rest is for the board. */
const MOST_PAGES = 5
const address = (card: KanbanCard): string => `${card.uid ?? card.id}@${card.originId}`

export function deskScene(index: ThreadIndex, waits: Waits, o: { frame: Frame; now: number; night: boolean }): Scene {
  const { frame, now, night } = o, { w, h } = frame, ink = night ? board.night : board.day
  const order = deskOrder(index, waits), families = DESK_SECTIONS.flatMap(section => order.sections[section])
  const folios = DESK_COLUMNS.map(folio => ({ folio, lines: linesOf(folio, families) }))
  const tight = frame.size === 'medium' || frame.size === 'small'
  const scene: Scene = { v: 1, size: frame.size, at: now, first: `${folios.find(each => each.lines.length)?.folio ?? 'waiting'}:0`, views: {}, grounds: {}, lock: lockOf(folios[0].lines, folios[1].lines.length) }
  if (frame.size === 'small') glance()
  // The widest frame lays the three folios side by side, as the board does.
  else if (frame.size === 'extraWide') spread()
  else leaves()
  return scene

  /** Quiet lettering, still dark enough to read small. */
  function quiet(): string { return ink('--kbn-ink-soft', 0.84) }
  /** The small frames are read from farther off, so their letters stand heavier. */
  function book(slope = ''): Face { return `book ${tight ? 600 : 400}${slope}` as Face }
  function paper(): Sheet {
    const sheet = new Sheet(ink('--kbn-parchment'))
    return sheet.put(['fade', -12, 0, w + 24, h, ink('--kbn-sheet'), ink('--kbn-parchment')])
  }
  /** A folio's illuminated initial, `size` high, standing at (x, y). */
  function initial(sheet: Sheet, folio: DeskSection, x: number, y: number, size: number): void {
    const [body, frill] = INITIALS[DESK_SECTION_TITLE[folio][0] as 'W' | 'A'], k = size / EM
    sheet.put(['mark', x, y, k, frill, ink('--kbn-ink-muted', night ? 0.7 : 0.62)], ['mark', x, y, k, body, ink(folio === 'working' ? '--kbn-agent' : '--kbn-owed-bright')])
  }
  function row(sheet: Sheet, line: Line, x: number, y: number, width: number, height: number, lines: number): void {
    const inset = line.under ? 15 : 0, left = x + 16 + inset, first = y + (lines ? 17 : height / 2 + 5)
    // The board's state dot (stateDot.ts): gold for what waits on the human, blue for work.
    const dot = ink(line.words ? '--kbn-owed-bright' : '--kbn-agent')
    if (line.busy) sheet.glow(x + 4.5 + inset, first - 4.8, 9.5, dot)
    sheet.disc(x + 4.5 + inset, first - 4.8, line.busy || line.words ? 4 : 3.4, dot)
    const name: [Face, number, string, string] = [`mono ${line.under ? 400 : 600}`, 13.5, ink(line.under ? '--kbn-ink-soft' : '--kbn-ink'), slug(line.card)]
    const alone = line.family === slug(line.card) || line.under
    sheet.put(['runs', left, first, width - 16 - inset - 38, alone ? [name] : [name, [book(' italic'), tight ? 16 : 13, quiet(), line.family]]])
    sheet.text(x + width, first, 40, tight ? 'mono 600' : 'mono 400', tight ? 13 : 12, quiet(), relativeAge(line.at, now, { short: true }), { align: 2 })
    if (lines) sheet.text(left, first + 18, width - 16, book(), tight ? 16 : 13.5, ink('--kbn-ink-soft'), clip(line.words, 58 * lines), { lines, lead: 17 })
    sheet.tap(x - 4, y + 1, width + 8, height - 2, { open: address(line.card) })
  }

  /** One folio at a time, its tabs along the foot; the tab of the one on show turns its page. */
  function leaves(): void {
    const strip = tight ? 0 : 48, top = tight ? 46 : 64, room = h - top - strip - 10
    for (const { folio, lines } of folios) {
      const ground = paper(), size = tight ? 26 : 33, y = tight ? 36 : 48
      initial(ground, folio, 16, y, size)
      // The initial stands for the title's first letter.
      ground.caps(16 + size * 1.06, y - 1, 186, tight ? 'book 700' : 'book 500', tight ? 19.5 : 22, ink('--kbn-ink'), DESK_SECTION_TITLE[folio].slice(1).toUpperCase())
      ground.rule(16, top - 6, w - 32, ink('--kbn-rule-strong'))
      if (strip) tabs(ground, folio)
      scene.grounds[folio] = ground.draw
      const high = folio === 'working' ? 34 : tight ? 52 : 61, fits = Math.max(1, Math.floor(room / high)), pitch = room / fits, split = pages(lines, fits), shown = Math.min(split.length, MOST_PAGES)
      for (let at = 0; at < shown; at++) {
        const sheet = new Sheet(ground.ground)
        sheet.over = folio
        const count = shown > 1 ? `${at * fits + 1}–${at * fits + split[at].length} of ${lines.length}` : String(lines.length)
        sheet.fresh = [['text', w - 18, y - 2, 110, 1, 'mono 600', shown > 1 ? 13 : 15, 18, quiet(), count, 2]]
        sheet.asOf = [w - 18, y - 2, 2, quiet()]
        split[at].forEach((each, i) => {
          // A page that begins inside a family says whose thread its first line is.
          const line = i ? each : { ...each, under: false }, y = top + i * pitch
          if (i && !line.under) sheet.rule(34, y, w - 50, ink('--kbn-rule'))
          row(sheet, line, 18, y, w - 36, pitch, folio === 'working' ? 0 : Math.max(1, Math.min(3, Math.floor((pitch - 24) / 17))))
        })
        if (!lines.length) sheet.text(w / 2, top + room / 2, w - 40, 'book 400 italic', 17, ink('--kbn-ink-soft'), EMPTY[folio] ?? '', { align: 1 })
        if (strip) turn(sheet, folio, at, shown)
        scene.views[`${folio}:${at}`] = sheet.view()
      }
    }
  }
  function tab(i: number): { x: number; y: number; w: number } { const each = (w - 28 - 2 * 8) / 3; return { x: 14 + i * (each + 8), y: h - 50, w: each } }
  function tabs(sheet: Sheet, on: DeskSection): void {
    folios.forEach(({ folio, lines }, i) => {
      const { x, y, w: wide } = tab(i), here = folio === on
      sheet.put(['fill', plate(x, y, wide, 38, 4), ink(here ? '--kbn-plate' : '--kbn-paper', here ? 1 : 0.55)], ['line', plate(x, y, wide, 38, 4), ink(here ? '--kbn-owed-bright' : '--kbn-rule-strong'), here ? 1.1 : 0.8])
      sheet.text(x + 9, y + 24, wide - 33, 'book 600', 14, ink(here ? '--kbn-ink' : '--kbn-ink-soft'), DESK_FOLIO_NAME[folio] ?? '')
      if (!here) sheet.text(x + wide - 8, y + 23.5, 40, 'mono 500', 12, quiet(), String(lines.length), { align: 2 })
    })
  }
  /** The tabs' taps, and the mark on the shown one that it turns its page. */
  function turn(sheet: Sheet, on: DeskSection, at: number, of: number): void {
    folios.forEach(({ folio }, i) => {
      const { x, y, w: wide } = tab(i), here = folio === on
      if (here && of > 1) sheet.text(x + wide - 10, y + 24, 20, 'book 700', 19, ink('--kbn-ink-soft'), '›', { align: 2 })
      sheet.tap(x, y - 3, wide, 44, { to: here ? of > 1 ? `${folio}:${(at + 1) % of}` : undefined : `${folio}:0` })
    })
  }

  function spread(): void {
    const sheet = paper(), column = (w - 48 - 2 * 28) / 3
    sheet.asOf = [w - 24, 28, 2, quiet()]
    folios.forEach(({ folio, lines }, i) => {
      const x = 24 + i * (column + 28), high = folio === 'working' ? 34 : 58
      initial(sheet, folio, x, 48, 32)
      sheet.caps(x + 34, 47, column - 64, 'book 500', 19, ink('--kbn-ink'), DESK_SECTION_TITLE[folio].slice(1).toUpperCase())
      sheet.text(x + column, 46, 40, 'mono 500', 14, quiet(), String(lines.length), { align: 2 })
      sheet.rule(x, 58, column, ink('--kbn-rule-strong'))
      lines.slice(0, Math.floor((h - 78) / high)).forEach((line, n) => row(sheet, line, x, 64 + n * high, column, high, folio === 'working' ? 0 : 2))
      if (!lines.length) sheet.text(x, 88, column, 'book 400 italic', 15, ink('--kbn-ink-soft'), EMPTY[folio] ?? '')
    })
    scene.first = 'desk'
    scene.views.desk = sheet.view()
  }

  /** The smallest frame: how many wait, and the first of them. */
  function glance(): void {
    const { folio, lines } = folios.find(each => each.lines.length) ?? folios[0], sheet = paper(), first = lines[0]
    initial(sheet, folio, 14, 46, 36)
    sheet.text(w - 17, 44, 70, 'book 600', 34, ink('--kbn-ink'), String(lines.length), { align: 2 })
    sheet.text(16, 70, w - 32, 'book 700', 18, ink('--kbn-ink'), DESK_SECTION_TITLE[folio])
    sheet.rule(16, 78, w - 32, ink('--kbn-rule-strong'))
    if (first) {
      sheet.text(16, 97, w - 32, 'mono 600', 13.5, ink('--kbn-ink'), slug(first.card))
      sheet.fresh = [['text', 16, 117, w - 32, 2, 'book 600', 16, 18, ink('--kbn-ink-soft'), clip(first.words, 70) || `with ${lines.length - 1} more`]]
      sheet.asOf = [16, 117, 0, quiet()]
      sheet.tap(8, 80, w - 16, 74, { open: address(first.card) })
    } else sheet.text(16, 104, w - 32, 'book 600', 17, ink('--kbn-ink-soft'), EMPTY[folio] ?? '', { lines: 2 })
    scene.first = 'desk'
    scene.views.desk = sheet.view()
  }
}

function lockOf(waiting: readonly Line[], working: number): Scene['lock'] {
  return { count: waiting.length, word: 'waiting', lines: waiting.length ? waiting.slice(0, 2).map(line => slug(line.card)) : [`${working} working`] }
}
