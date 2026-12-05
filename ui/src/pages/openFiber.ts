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
    page.navigate(fiberHref(window.location.href, fiber, from))
    return
  }
  go(page.base, fiber).then(
    answer => {
      if (!answer.went) page.say(answer.place === 'live' || answer.place === 'view' ? `Rex could not show ${name}.` : `${name} is not running.`)
    },
    (error: unknown) => page.say(error instanceof Error ? error.message : String(error)),
  )
}
