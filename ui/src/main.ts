// First, so that no module's queries run before it.
import './runtime/installUncachedQueries.js'
import './app.css'
import { KanbanModal } from './board/KanbanModal.js'
import { showToast } from './board/utils.js'
import { workerOpener } from './board/sessionHistory.js'
import { reportHoldings } from './board/holdings.js'
import { reloadOnStaleChunk } from './runtime/reloadOnStaleChunk.js'

/**
 * Entry point — mounts the kanban board against the Shuttle daemon.
 *
 * The board is a vanilla-TS/DOM widget; the Stash, Capture and Settings
 * forms are React islands loaded on first use. `shuttleBase` defaults to
 * empty (relative) so fetches are same-origin: the served bundle hits its own
 * daemon at :4000 with no CORS, and `npm run dev` reaches :4000 through the
 * Vite proxy. Override with `VITE_SHUTTLE_BASE` to target an absolute daemon.
 */
const shuttleBase =
  (import.meta.env.VITE_SHUTTLE_BASE as string | undefined) ?? ''

type Forms = typeof import('./forms/mountForms.js')
const withForms = (open: (forms: Forms) => unknown): void => {
  import('./forms/mountForms.js').then(open, () => showToast('Couldn’t load the form; reload the board', 'error'))
}

reloadOnStaleChunk()

// index.html preloads the webfonts' stylesheet so nothing waits on it; apply it.
const webfonts = document.getElementById('webfonts')
if (webfonts instanceof HTMLLinkElement) webfonts.rel = 'stylesheet'

const host = document.getElementById('app')
if (!host) throw new Error('#app host element is missing')

const board = new KanbanModal({
  shuttleBase,
  // Stash (`+`) / Capture (`✶`) header buttons — providing these callbacks is
  // what surfaces the buttons. Each opens its React island; the
  // result lands as a board toast. The board polls, so a new card appears on
  // its own once the daemon writes the fiber / the capture session claims it.
  onStashClick: () => {
    withForms(({ openStash }) => openStash({ shuttleBase, onResult: (msg, ok) => showToast(msg, ok ? 'success' : 'error') }))
  },
  onNewIdeaClick: () => {
    withForms(({ openCapture }) => openCapture({
      shuttleBase,
      onResult: (msg, ok) => showToast(msg, ok ? 'success' : 'error'),
    }))
  },
  // ⚙︎ at the right end of the tab strip, and ⌘, / , — the operator files of
  // any host in the fleet. Only a failure to even reach the daemon surfaces a
  // toast; everything else the sheet reports in place, beside the control that
  // caused it.
  onSettingsClick: () => {
    withForms(({ openSettings }) => openSettings({ shuttleBase, onResult: (msg, ok) => showToast(msg, ok ? 'success' : 'error') }))
  },
  onOpenWorker: workerOpener(shuttleBase, message => showToast(message, 'error')),
})

board.mount(host)
reportHoldings(shuttleBase)
