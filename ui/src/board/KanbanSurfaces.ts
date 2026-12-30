import '@ui-sdk/web/tabs'
import { markVerdictHost } from './workspace/Verdicts.js'
import { clearable, quietReason, quietWord, type Want, type Waits } from './attention.js'
import { dueCivilDay, formatCivilDay } from '../sdk/civilDay.js'
import { DESK_COLUMNS, DESK_FOLIO_NAME, DESK_SECTION_TITLE, DESK_SECTIONS, type DeskFamily, type DeskOrder, type DeskSection } from './deskOrdering.js'
import { activeFolioIndex, folioScrollTarget } from './deskMobile.js'
import type { KanbanCard, KanbanOriginStaleness } from './KanbanTypes.js'
import { isMobileViewport } from './mobile.js'
import { stateDot } from './stateDot.js'
import { plain, threadRow } from './elements/threadRow.js'
import './desk.css'

const EMPTY: Readonly<Record<DeskSection, string>> = {
  waiting: 'Nothing waits on you.',
  working: 'No worker is running.',
  review: 'Nothing awaits review.',
  drafts: 'No drafts.',
  resting: 'Nothing is resting.',
  roles: 'No seats or schedules.',
}
/** The faint word a shelf's own name already says. */
const SAID: Partial<Record<DeskSection, string>> = { drafts: 'draft', resting: 'resting', roles: 'seat' }
/** A member a family's card names under its head: one that waits, with what it wants, or one with a live worker. */
interface FamilyMember { card: KanbanCard; want?: Want }

export interface DeskRendererOptions {
  /** What waits on the human, by fiber. */
  waits: () => Waits
  /** Opens a constitution's view, as a click on it does; `event` is the click's. */
  openDetail: (card: KanbanCard, event?: MouseEvent) => void
  /** Clears a waiting post by hand. */
  clear: (card: KanbanCard) => void
  /** A row's acts, which stand in for its age while the pointer is over it or a key has it; none drawn when absent. */
  acts?: (card: KanbanCard) => HTMLElement | null
  /** What a constitution last said, and when, where the host holds the board's records ({@link lastSaid}). */
  said?: (card: KanbanCard) => { text: string; at: number } | undefined
  /** Stash a new draft: the Desk head's `+`. */
  onStashClick?: () => void
  /** Capture an idea: the Desk head's `✶`. */
  onNewIdeaClick?: () => void
}

/**
 * The Desk in two parts: what is live (Waiting on you, Working and Awaiting
 * review) and the shelf (Drafts, Resting and Roles & standing); each section a
 * list of family cards as tall as what it holds, every family once, in its
 * section (`deskOrder`). Side by side each part scrolls whole; one above the
 * other the page does. An empty section is its head and one line. The
 * two ways to make something new stand in column heads: `+` in Waiting on
 * you's, `✶` in Working's. On a phone the columns are leaves of a pager under
 * a folio of three tabs, which carries both, and the shelf stands below it. A
 * card or a line opens a constitution's view, and a waiting post's ✓ clears it;
 * a host that lets a row be dragged attaches that itself (`DeskDrag`).
 */
export class KanbanSurfaceRenderer {
  /** Which leaf of the phone's pager is showing, held across redraws. */
  private folioIndex = 0
  private readonly o: DeskRendererOptions

  constructor(options: DeskRendererOptions) {
    this.o = options
  }

  renderDesk(order: DeskOrder, staleness?: Record<string, KanbanOriginStaleness>): HTMLElement {
    const desk = document.createElement('div')
    desk.className = 'kbn-desk-sections'
    const health = this.unreadableHealth(staleness)
    if (health) desk.append(health)
    const section = document.createElement('section')
    section.className = 'kbn-section kbn-section-now'
    section.dataset.scroll = 'live'
    section.setAttribute('role', 'region')
    section.setAttribute('aria-label', 'The desk')
    const board = document.createElement('div')
    board.className = 'kbn-now-board'
    for (const column of DESK_COLUMNS) board.append(this.column(column, order.sections[column]))
    const head = document.createElement('div')
    head.className = 'kbn-desk-head'
    const folio = this.folio(board, DESK_COLUMNS.map(column => order.sections[column].length))
    head.append(folio, ...this.actions(['draft', 'idea']))
    section.append(head, board)
    const shelf = document.createElement('div')
    shelf.className = 'kbn-desk-shelf'
    shelf.dataset.scroll = 'shelf'
    for (const each of DESK_SECTIONS) if (!DESK_COLUMNS.includes(each)) shelf.append(this.column(each, order.sections[each]))
    desk.append(section, shelf)
    this.pager(board, folio)
    return desk
  }

  /** Persistent per-host warning lines naming unreadable fiber files until they parse. */
  private unreadableHealth(staleness?: Record<string, KanbanOriginStaleness>): HTMLElement | null {
    if (!staleness) return null
    const broken = Object.entries(staleness)
      .filter(([, origin]) => origin.unreadable && origin.unreadable.length > 0)
      .sort(([a], [b]) => a.localeCompare(b))
    if (!broken.length) return null
    const region = document.createElement('div')
    region.className = 'kbn-desk-health'
    region.setAttribute('role', 'alert')
    for (const [host, origin] of broken) {
      const line = document.createElement('div')
      line.className = 'kbn-unreadable-line'
      line.dataset.host = host
      const hostEl = document.createElement('span')
      hostEl.className = 'kbn-unreadable-host'
      hostEl.textContent = `${origin.hostname ?? host}:`
      line.append(hostEl)
      const list = document.createElement('span')
      list.className = 'kbn-unreadable-list'
      origin.unreadable!.forEach((item, i) => {
        if (i > 0) list.append(document.createTextNode(' · '))
        const entry = document.createElement('span')
        entry.className = 'kbn-unreadable-item'
        const path = document.createElement('code')
        path.className = 'kbn-unreadable-path'
        path.textContent = item.path
        entry.append(path, document.createTextNode(` — ${item.error}`))
        list.append(entry)
      })
      line.append(list)
      region.append(line)
    }
    return region
  }

  /** The `+` (`draft`) and `✶` (`idea`) buttons asked for, those with a handler. */
  private actions(which: readonly ('draft' | 'idea')[]): HTMLButtonElement[] {
    const make = (glyph: string, modifier: string, label: string, run?: () => void): HTMLButtonElement[] => {
      if (!run) return []
      const button = document.createElement('button')
      button.type = 'button'
      button.className = `kbn-col-action kbn-col-action-${modifier}`
      button.textContent = glyph
      button.title = label
      button.setAttribute('aria-label', label)
      button.addEventListener('click', run)
      return [button]
    }
    return which.flatMap(kind => kind === 'draft'
      ? make('+', 'draft', 'Stash a new draft', this.o.onStashClick)
      : make('✶', 'idea', 'New idea — speak it into a card', this.o.onNewIdeaClick))
  }

  private column(column: DeskSection, families: DeskFamily[]): HTMLElement {
    const title = DESK_SECTION_TITLE[column]
    const col = document.createElement('section')
    col.className = `kbn-col kbn-col-${column}`
    col.dataset.column = column
    col.setAttribute('role', 'region')
    col.setAttribute('aria-label', `${title} (${families.length})`)
    const head = document.createElement('div')
    head.className = 'kbn-col-head'
    const label = document.createElement('div')
    label.className = 'kbn-col-head-label'
    const name = document.createElement('h2')
    name.className = 'kbn-col-title'
    appendCappedText(name, title)
    const count = document.createElement('span')
    count.className = 'kbn-col-count'
    count.textContent = String(families.length)
    label.append(name, count)
    head.append(label, ...this.actions(column === 'waiting' ? ['draft'] : column === 'working' ? ['idea'] : []))
    const list = document.createElement('div')
    list.className = 'kbn-col-list'
    list.dataset.scroll = column
    list.setAttribute('role', 'list')
    if (!families.length) {
      col.dataset.empty = ''
      const empty = document.createElement('div')
      empty.className = 'kbn-empty'
      empty.setAttribute('role', 'listitem')
      empty.textContent = EMPTY[column]
      list.append(empty)
    }
    for (const family of families) list.append(this.family(family))
    col.append(head, list)
    return col
  }

  /**
   * One family, headed by its top-level's own thread row: what it wants or is
   * doing, and how long ago (a post's ✓ and its undo window while it waits).
   * On the shelf a head's last place holds when it comes back or runs next
   * instead of its age, where it does. Under the head, every other member that
   * moves, one thread row each: those that wait on the human, then those with
   * a live worker. A line opens that member's view; anywhere else on the card
   * opens the top-level's.
   */
  private family(family: DeskFamily): HTMLElement {
    const { root } = family
    const card = document.createElement('div')
    card.className = 'kbn-family'
    card.dataset.attention = family.attention
    card.dataset.section = family.section
    card.setAttribute('role', 'listitem')
    card.title = root.unreadable ? `${root.name} — unreadable: ${root.unreadable}` : root.name
    if (root.unreadable) {
      card.classList.add('kbn-family-unreadable')
      card.dataset.unreadable = 'true'
    }
    identify(card, root)
    card.setAttribute('aria-label', `${root.name}${root.unreadable ? ', unreadable' : ''}, ${DESK_SECTION_TITLE[family.section].toLowerCase()}`)
    const own = family.waits.find(wait => wait.card === root)
    const members = [...family.waits.filter(wait => wait !== own), ...family.live.map(member => ({ card: member }))]
    card.addEventListener('click', event => {
      if ((event.target as Element).closest('button, a')) return
      const line = (event.target as Element).closest<HTMLElement>('.kbn-family-line')
      const member = line && members.find(each => fiber(each.card) === line.dataset.cardUid)
      this.o.openDetail(member ? member.card : root, event)
    })
    card.append(this.head(own ?? { card: root }, family))
    if (members.length) {
      const lines = document.createElement('div')
      lines.className = 'kbn-family-lines'
      lines.append(...members.map(member => this.line(member)))
      card.append(lines)
    }
    return card
  }

  /** The top-level's own row, at the head of its family's card. */
  private head(member: FamilyMember, { attention, section }: DeskFamily): HTMLElement {
    const { card } = member, head = this.row(member)
    head.classList.add('kbn-family-head')
    // A head that asks nothing is reached by its dot, a button.
    if (!member.want) head.querySelector('.constitution-state-dot')!.replaceWith(stateDot(card, this.o.waits(), this.o.openDetail))
    const age = head.querySelector('.thread-row-age')!, text = head.querySelector('.thread-row-doing')!
    if (card.unreadable) {
      const badge = document.createElement('span')
      badge.className = 'kbn-unreadable-badge'
      badge.textContent = 'unreadable'
      badge.title = card.unreadable
      age.before(badge)
    }
    if (attention !== 'quiet') return head
    const word = quietWord(card)
    // With nothing said, the row would repeat its faint word, or the section's name.
    if (!card.outcome?.trim() && !this.o.said?.(card)?.text.trim()) text.textContent = ''
    const when = word === SAID[section] ? '' : section === 'resting' ? word.replace(/^resting /, '') : word
    if (when) {
      const meta = document.createElement('span')
      meta.className = 'kbn-family-meta'
      meta.textContent = when
      meta.title = quietReason(card)
      age.replaceWith(meta)
    }
    return head
  }

  /** A member that moves, as a line of its family's card that opens it. */
  private line(member: FamilyMember): HTMLElement {
    const line = this.row(member)
    line.classList.add('kbn-family-line')
    line.dataset.deskLine = ''
    identify(line, member.card)
    return line
  }

  /**
   * A member as a thread row (elements/threadRow.ts: dot, slug, what it wants
   * or is doing, how long ago) that carries the member's undo window and its
   * acts; one that waits carries a post's ✓ too, at the row's end.
   */
  private row({ card, want }: FamilyMember): HTMLElement {
    const line = threadRow(card, { waits: this.o.waits(), now: Date.now(), said: this.o.said?.(card) })
    markVerdictHost(line, card)
    const acts = this.o.acts?.(card)
    if (acts) line.append(acts)
    if (!want) return line
    line.dataset.kind = want.kind
    // A close with no note says what came of it: that it is for review is the section it stands in.
    if (want.kind === 'review' && want.text === 'for review' && card.outcome?.trim()) line.querySelector('.thread-row-doing')!.textContent = plain(card.outcome)
    if (clearable(want)) {
      const clear = document.createElement('button')
      clear.type = 'button'
      clear.className = 'kbn-ch-clear'
      clear.textContent = '✓'
      clear.title = 'Clear: read, nothing to answer'
      clear.setAttribute('aria-label', `Clear ${card.name}'s post`)
      clear.addEventListener('click', () => { clear.disabled = true; this.o.clear(card) })
      line.append(clear)
    }
    return line
  }

  /**
   * The phone's folio: one tab per column, its name and count. Above 700px
   * the three columns are all on screen and the strip has no box.
   */
  private folio(board: HTMLElement, counts: number[]): HTMLElementTagNameMap['ui-tabs'] {
    const strip = document.createElement('ui-tabs')
    strip.className = 'kbn-folio'
    strip.setAttribute('default-value', String(this.folioIndex))
    strip.addEventListener('valuechange', event => {
      board.scrollTo({ left: folioScrollTarget(Number(event.detail.value), board.clientWidth, DESK_COLUMNS.length), behavior: 'smooth' })
    })
    const list = document.createElement('ui-tabs-list')
    list.className = 'kbn-folio-tabs'
    list.setAttribute('aria-label', 'Which column is showing')
    strip.append(list)
    DESK_COLUMNS.forEach((column, i) => {
      const seg = document.createElement('div')
      seg.className = `kbn-folio-seg kbn-col-${column}`
      seg.dataset.folio = String(i)
      const tab = document.createElement('button')
      tab.type = 'button'
      tab.className = 'kbn-folio-tab'
      tab.setAttribute('aria-label', `${DESK_SECTION_TITLE[column]} (${counts[i]})`)
      const name = document.createElement('span')
      name.className = 'kbn-folio-name'
      name.textContent = DESK_FOLIO_NAME[column] ?? DESK_SECTION_TITLE[column]
      const count = document.createElement('span')
      count.className = 'kbn-folio-count'
      count.textContent = String(counts[i])
      tab.append(name, count)
      const part = document.createElement('ui-tabs-tab')
      part.setAttribute('value', String(i))
      part.append(tab)
      seg.append(part)
      list.append(seg)
    })
    return strip
  }

  /** The strip follows the pager's scroll, and the pager comes back to its leaf across a redraw. */
  private pager(board: HTMLElement, strip: HTMLElementTagNameMap['ui-tabs']): void {
    const segs = [...strip.querySelectorAll<HTMLElement>('.kbn-folio-seg')]
    const paint = (index: number): void => {
      segs.forEach((seg, i) => seg.classList.toggle('kbn-folio-seg-active', i === index))
      strip.value = String(index)
    }
    const follow = (): void => {
      this.folioIndex = activeFolioIndex(board.scrollLeft, board.clientWidth, segs.length)
      paint(this.folioIndex)
    }
    paint(this.folioIndex)
    board.addEventListener('scroll', follow, { passive: true })
    if (this.folioIndex > 0 && isMobileViewport()) {
      const wanted = this.folioIndex
      window.requestAnimationFrame(() => {
        if (board.isConnected && board.clientWidth > 0) board.scrollLeft = folioScrollTarget(wanted, board.clientWidth, segs.length)
        follow()
      })
    }
  }
}

const fiber = (card: KanbanCard): string => card.uid ?? card.id
/** What the Desk's keys and the reader's return find a drawn constitution by. */
function identify(el: HTMLElement, card: KanbanCard): void {
  el.dataset.cardUid = fiber(card)
  el.dataset.cardOrigin = card.originId
  el.dataset.fiberId = card.id
}

/** Append `label` to `el` with the leading alphabetic character wrapped in
 *  a `<span class="kbn-cap" data-letter="X">X</span>` so it picks up the
 *  layered EBGI F2 + F1 dropcap treatment. */
export function appendCappedText(el: HTMLElement, label: string): void {
  if (!label) return
  const first = label.charAt(0)
  if (!/^[A-Za-z]$/.test(first)) {
    el.textContent = label
    return
  }
  const cap = document.createElement('span')
  cap.className = 'kbn-cap'
  const upper = first.toUpperCase()
  cap.dataset.letter = upper
  cap.textContent = upper
  el.append(cap)
  const rest = label.slice(1)
  if (rest) el.append(document.createTextNode(rest))
}

/** The `due <date>` chip on a card. Reads the value as the CIVIL DAY it names,
 *  never re-parsed as an instant (see civilDay.ts), so the chip agrees with
 *  the date written on the fiber across every timezone. */
export function formatDue(iso: string): string {
  return formatCivilDay(dueCivilDay(iso), { month: 'short', day: 'numeric' }) ?? iso
}
