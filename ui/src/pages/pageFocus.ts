import { postDaemonJson } from '../board/daemonApi.js'
import type { KanbanCard } from '../board/KanbanTypes.js'

/**
 * The thread a page's lifecycle keys act on, told to the daemon. In Rex the
 * ⌥⌘ chords are Rex's own (`shuttle.lua`), and RexWeb hands them to Rex
 * before the page hears them; a global page's tab shows many threads, so Rex
 * asks the daemon which one its page has open (`Shuttle.PageFocus`). The
 * answer is the page's own: every {@link PageActions} registers what its keys
 * act on, and the first that names a card is the page's.
 */
const targets = new Set<() => KanbanCard | undefined>()

/** Registers what one set of a page's acts targets; returns its removal. */
export function actsOn(target: () => KanbanCard | undefined): () => void {
  targets.add(target)
  return () => { targets.delete(target) }
}

/** The card the page's keys act on now, if any. */
export function actedOn(): KanbanCard | undefined {
  for (const target of targets) {
    const card = target()
    if (card) return card
  }
  return undefined
}

/** What changes the card a page's keys act on, checked once the page has handled it. */
const MOVES = ['click', 'contextmenu', 'keyup', 'focusin', 'focusout', 'popstate'] as const

/**
 * Tells the daemon the card the global page `page` (`desk`, `queue`, `channels`) acts
 * on whenever it changes. Only a page that has the keyboard tells: it tells
 * again whenever it regains the window, so the copy last used wins where the
 * same page is open twice, and with each read its feed lands, which also
 * brings the card a page opened at its address and refills a daemon that
 * restarted. Returns its stop.
 */
export function reportPageFocus(base: string, page: string, feed: { subscribe(listener: () => void): () => void }): () => void {
  let told: string | null = null
  let writes = Promise.resolve()
  const tell = (again = false): void => {
    const card = actedOn()
    const focus = card ? { fiber_id: card.uid ?? card.id, origin: card.originId } : {}
    const key = JSON.stringify(focus)
    if (key === told && !again) return
    told = key
    writes = writes
      .then(() => postDaemonJson(base, '/api/v1/palette/focus', { page, ...focus }, 'Could not report the open thread'))
      .then(() => {}, () => { if (told === key) told = null })
  }
  const moved = (): void => { window.setTimeout(() => tell(), 0) }
  const regained = (): void => tell(true)
  for (const name of MOVES) document.addEventListener(name, moved, true)
  window.addEventListener('focus', regained)
  const used = (): void => { if (document.hasFocus()) tell(true) }
  const unsubscribe = feed.subscribe(() => { window.setTimeout(used, 0) })
  used()
  return () => {
    for (const name of MOVES) document.removeEventListener(name, moved, true)
    window.removeEventListener('focus', regained)
    unsubscribe()
  }
}
