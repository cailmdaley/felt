import { go } from './go.js'
import { fiberHref, type PageRoute } from './route.js'

/** What a page lends `openFiber`: its daemon, its address, how it navigates and how it says a passing word. */
export interface FiberOpener {
  base: string
  route: PageRoute
  navigate(href: string): void
  say(text: string): void
}

/**
 * The one "go to a fiber" every page shares. In a Rex pane Rex moves to the
 * fiber's live worker and the page stays, saying so when Rex could not;
 * anywhere else the tab opens the fiber's thread page, whose back returns to
 * `from` when given.
 */
export function openFiber(page: FiberOpener, fiber: { uid: string; host: string }, name: string, from?: string): void {
  if (!page.route.inRex) {
    const href = fiberHref(window.location.href, fiber, from)
    if (from) leftFor(href)
    page.navigate(href)
    return
  }
  go(page.base, fiber).then(
    answer => {
      if (!answer.went) page.say(answer.place === 'live' || answer.place === 'view' ? `Rex could not show ${name}.` : `${name} is not running.`)
    },
    (error: unknown) => page.say(error instanceof Error ? error.message : String(error)),
  )
}

const LEFT_KEY = 'pages:left-for'

/** Note that this tab left a page for `href`, so the page at `href` can go back rather than forward. */
function leftFor(href: string): void {
  try {
    sessionStorage.setItem(LEFT_KEY, href)
  } catch {
    // Storage refused: the way back navigates forward instead.
  }
}

/**
 * Whether the history entry before `href` is the page that opened it through
 * `openFiber`. The note is read once: a reload, a new tab or a later visit to
 * the same address navigates instead.
 */
export function openedFrom(href: string): boolean {
  try {
    const left = sessionStorage.getItem(LEFT_KEY)
    sessionStorage.removeItem(LEFT_KEY)
    return left === href && window.history.length > 1
  } catch {
    return false
  }
}
