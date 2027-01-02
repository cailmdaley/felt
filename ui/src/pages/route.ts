/**
 * A page's address. Served by the daemon, the page is the path's one segment:
 * `/thread?f=<uid>@<host>[&in=rex|map][&from=map]`, or a global page: `/desk`,
 * `/queue`, `/map` or `/channels` (`[?in=rex]`). Opened over file:// (the harness), it is
 * the `page` parameter: `index.html?page=thread&f=…` or `index.html?page=desk`.
 * `in=rex` says the page stands in a Rex pane, where going to a fiber moves Rex
 * rather than the page; `in=map` says it stands in the Fleet Map's panel, where
 * going to a fiber moves the whole tab. `from=map` says the reader came from
 * the map, which its back returns to. On the Desk, `f` names the thread open
 * beside it, and on the Queue the one shown; `new` opens the Desk's new-thread form, with the words it holds. On
 * a thread, `say` puts the words it holds in the message box, unsent, and
 * `view=tapestry` opens on its tapestry where it would open on its posts.
 */
export interface PageRoute {
  page: string
  /** The fiber the page shows, by uid and owning host; absent when `f` names none. */
  fiber?: { uid: string; host: string }
  inRex: boolean
  /** The page is framed in the Fleet Map's panel. */
  inMap: boolean
  /** The page the reader came from, when it was not the Desk. */
  from?: string
  /** The Desk opens with its new-thread form, holding these words (`new=`). */
  start?: string
  /** The thread's message box opens holding these words, unsent (`say=`). */
  say?: string
  /** The thread opens on its tapestry (`view=tapestry`). */
  tapestry?: true
}

export function parsePageRoute(location: Pick<Location, 'protocol' | 'pathname' | 'search'>): PageRoute {
  const params = new URLSearchParams(location.search)
  const page = location.protocol === 'file:' ? params.get('page') ?? '' : location.pathname.replace(/^\/+|\/+$/g, '')
  const f = params.get('f') ?? '', at = f.lastIndexOf('@')
  const fiber = at > 0 && at < f.length - 1 ? { uid: f.slice(0, at), host: f.slice(at + 1) } : undefined
  const from = params.get('from') || undefined
  const start = params.get('new'), say = params.get('say')
  return { page, fiber, inRex: params.get('in') === 'rex', inMap: params.get('in') === 'map', ...(from ? { from } : {}), ...(start === null ? {} : { start }), ...(say ? { say } : {}), ...(params.get('view') === 'tapestry' ? { tapestry: true as const } : {}) }
}

/** The address of `fiber`'s thread page, from any page at `href`, keeping its other parameters (`in` among them) but `say` and `view`, which are for one thread. */
export function threadHref(href: string, fiber: { uid: string; host: string }): string {
  const url = new URL(href)
  if (url.protocol === 'file:') url.searchParams.set('page', 'thread')
  else url.pathname = url.pathname.replace(/[^/]*$/, 'thread')
  url.searchParams.set('f', `${fiber.uid}@${fiber.host}`)
  url.searchParams.delete('say')
  url.searchParams.delete('view')
  return url.href
}

/**
 * The thread page of `fiber` as a link from the page at `href`: the page's own
 * `in` stays unless it is the map's frame, whose links open in the whole tab,
 * and `from` names the page to come back to (none, when not given).
 */
export function fiberHref(href: string, fiber: { uid: string; host: string }, from?: string): string {
  const url = new URL(threadHref(href, fiber))
  if (url.searchParams.get('in') === 'map') url.searchParams.delete('in')
  if (from) url.searchParams.set('from', from)
  else url.searchParams.delete('from')
  return url.href
}

/** The address of the global page `page` (`desk`, `queue`, `map`, `channels`), from any page at `href`, naming `fiber` or none. */
export function pageHref(href: string, page: string, fiber?: { uid: string; host: string }): string {
  const url = new URL(href)
  if (fiber) url.searchParams.set('f', `${fiber.uid}@${fiber.host}`)
  else url.searchParams.delete('f')
  url.searchParams.delete('from')
  url.searchParams.delete('new')
  url.searchParams.delete('say')
  url.searchParams.delete('view')
  if (url.protocol === 'file:') url.searchParams.set('page', page)
  else url.pathname = url.pathname.replace(/[^/]*$/, page)
  return url.href
}
