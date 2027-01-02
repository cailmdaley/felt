import { PageFeed } from './feed.js'
import { reportPageFocus } from './pageFocus.js'
import { PageVoice } from './pageVoice.js'
import type { PageRoute } from './route.js'
import { tryReloadOnChunkError } from '../runtime/reloadOnStaleChunk.js'
import '../styles/type.css'
import '../board/palette.css'
import '../board/workspace/tokens.css'
import './pages.css'

/**
 * Draws the page `route` names into `host`; an unknown page says so. Each
 * page's code is a chunk of its own (`<Name>Page`), which `pages.html` asks
 * for with the document (vite.config.ts, `pagePreloads`), and a page that
 * reads the board starts its feed before that code has run.
 */
export function mountPage(host: HTMLElement, route: PageRoute, base: string): void {
  // Framed in the map's panel, a page's links move the whole tab.
  const navigate = (href: string): void => (route.inMap ? window.top ?? window : window).location.assign(href)
  const draw = <T>(name: string, code: Promise<T>, mount: (code: T) => void, feed?: PageFeed): void => {
    feed?.start()
    code.then(mount).catch((error: unknown) => {
      feed?.stop()
      if (tryReloadOnChunkError(error)) return
      host.replaceChildren()
      host.textContent = `Could not load ${name}: ${error instanceof Error ? error.message : String(error)}`
      host.className = 'pg-missing'
    })
  }
  if (route.page === 'desk') {
    const feed = new PageFeed(base)
    if (route.inRex) reportPageFocus(base, route.page, feed)
    draw('the Desk', import('./DeskPage.js'), ({ DeskPage }) => { host.append(new DeskPage(feed, { base, route, navigate }).el) }, feed)
  } else if (route.page === 'decide') {
    const feed = new PageFeed(base, undefined, { sends: true })
    if (route.inRex) reportPageFocus(base, route.page, feed)
    draw('the Tasting Table', import('./DecidePage.js'), ({ DecidePage }) => { host.append(new DecidePage(feed, { base, route, navigate }).el) }, feed)
  } else if (route.page === 'channels') {
    const feed = new PageFeed(base, undefined, { sends: true, archive: true })
    if (route.inRex) reportPageFocus(base, route.page, feed)
    draw('channels', import('./ChannelsPage.js'), ({ ChannelsPage }) => { host.append(new ChannelsPage(feed, { base, route, navigate }).el) }, feed)
  } else if (route.page === 'map') {
    draw('map', import('./MapPage.js'), ({ MapPage }) => {
      const page = new MapPage({ base, route, navigate })
      host.append(page.el)
      page.start()
    })
  } else if (route.page === 'thread' && route.fiber) {
    const feed = new PageFeed(base, route.fiber)
    draw('thread', import('./ThreadPage.js'), ({ ThreadPage }) => {
      const page = new ThreadPage(feed, { base, route, navigate, voice: new PageVoice(base) })
      host.append(page.el)
      if (route.say) page.fill(route.say)
    }, feed)
  } else {
    host.textContent = route.page === 'thread' ? 'No thread named: add ?f=<uid>@<host>.' : `No page called “${route.page}”.`
    host.className = 'pg-missing'
  }
}
