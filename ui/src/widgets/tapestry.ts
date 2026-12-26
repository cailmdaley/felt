// The latest tapestries on a phone's Home Screen: the first screen of a page
// that a worker wrote, as the page drew itself (ui/src/drawn/), the newest
// first and one a place. A finger steps to the one before it, and the page
// opens the tapestry itself in Rex.
import { ARCHIVE_FEED, LIVE_FEED } from '../board/archive.js'
import { parseCompositeFeed, type CompositeEntry } from '../board/KanbanComposite.js'
import { slug } from '../board/threadOutline.js'
import type { Drawing } from '../drawn/page.js'
import { relativeAge } from '../sdk/civilDay.js'
import type { Read } from './index.js'
import { board } from './pigments.js'
import { clip, EDGE, plain, Sheet, type Face, type Frame, type Parts, type Subject, type View } from './scene.js'

/** A tapestry, when its page last changed, and the page as it drew itself, by day and by night. */
interface Leaf { entry: CompositeEntry; at: number; pages?: { light: Drawing; dark: Drawing } }

/** How many tapestries a finger can step through, how many of the likeliest are asked when they last changed, and of how many of the newest it is asked whether they are private. */
const LEAVES = 12, ASKED = 90, NEWEST = 30
/** How many steps away from where a widget stands the pages are drawn before a finger asks for them. */
const AHEAD = 3
/** How long an answer may take, in ms: a phone waits for 15 seconds. A page takes about a second to draw, and none when it was drawn before. */
const PATIENCE = 11_000
/** The most letters a page's drawing may take up of what a phone remembers. */
const MOST = 40_000

const address = ({ fiber, origin }: CompositeEntry): string => `${fiber.uid ?? fiber.id}@${origin}`
/** When a thread last moved, as its row has it: its page changed then or before, but a worker that runs may write it at any moment. */
const moved = ({ fiber, runtime }: CompositeEntry): number => runtime ? Number.MAX_SAFE_INTEGER : Math.max(...[fiber.modifiedAt, fiber.closedAt, fiber.createdAt].map(at => Date.parse(at ?? '') || 0))
/** What `promise` gives within `ms`; nothing when it takes longer, or fails. */
const within = <T>(ms: number, promise: Promise<T>): Promise<T | undefined> => new Promise(resolve => {
  const timer = setTimeout(resolve, ms, undefined)
  promise.then(resolve, () => resolve(undefined)).finally(() => clearTimeout(timer))
})

/** What the owner of `entry` says of the file at `path`; nothing where it is away. */
const about = async (read: Read, { origin }: CompositeEntry, path: string): Promise<{ modified_at?: number; ignored?: boolean } | undefined> =>
  await within(2_500, read(`/api/v1/file-info?${new URLSearchParams({ path, origin, ignored: '1' })}`)) as { modified_at?: number; ignored?: boolean } | undefined
/** The note beside a page, `<folder>/<folder's name>.md`. */
const noteOf = (page: string): string => { const folder = page.slice(0, page.lastIndexOf('/')); return `${folder}/${folder.slice(folder.lastIndexOf('/') + 1)}.md` }

/** A folder or store that says it is private: `personal/`, `notes-personal/`, `wedding/`. */
const PRIVATE = /(^|[/_-])(personal|private|wedding)(?=[/_-])/i

/** The tapestries of every machine that changed last, newest first. A Home Screen is seen by others, so a private thread stays off it: one in a folder that says so, or whose note is kept out of Git. A page alone may be kept out for its size. */
async function latest(read: Read): Promise<Leaf[]> {
  const feeds = await Promise.all([read(LIVE_FEED), read(ARCHIVE_FEED)]), seen = new Set<string>()
  const rows = feeds.flatMap(feed => parseCompositeFeed(feed).entries).filter(entry => entry.reportPath && !PRIVATE.test(entry.reportPath) && !entry.from && !seen.has(address(entry)) && !!seen.add(address(entry)))
  const told = await Promise.all(rows.sort((a, b) => moved(b) - moved(a)).slice(0, ASKED).map(async (entry): Promise<Leaf[]> => {
    const page = await about(read, entry, entry.reportPath!)
    return page?.modified_at ? [{ entry, at: page.modified_at * 1000 }] : []
  }))
  const newest = told.flat().sort((a, b) => b.at - a.at).slice(0, NEWEST)
  const open = await Promise.all(newest.map(async ({ entry }) => (await about(read, entry, noteOf(entry.reportPath!)))?.ignored === false))
  return newest.filter((_, i) => open[i])
}

/** Whether a page came out as a drawing that a phone has room for. */
const drawing = (it: Partial<Drawing> | undefined): it is Drawing => Array.isArray(it?.ops) && JSON.stringify(it.ops).length < MOST

/** Asks for the pages of `leaves` one after another, until `until`. A slow one holds up the others for five seconds at most; the daemon goes on with it and has it at the next ask. */
async function draw(leaves: readonly Leaf[], until: number, read: Read): Promise<void> {
  for (const leaf of leaves) {
    const left = until - Date.now()
    if (left < 200) return
    const pages = await within(Math.min(left, 5_000), read(`/api/v1/drawing?${new URLSearchParams({ path: leaf.entry.reportPath!, origin: leaf.entry.origin, at: String(leaf.at / 1000) })}`)) as Leaf['pages']
    if (drawing(pages?.light)) leaf.pages = { light: pages!.light, dark: drawing(pages!.dark) ? pages!.dark : pages!.light }
  }
}

/** The color `share` of the way from one `#rrggbb` to another. */
const mixed = (from: string, to: string, share: number): string => `#${[1, 3, 5].map(i => Math.round(parseInt(from.slice(i, i + 2), 16) * (1 - share) + parseInt(to.slice(i, i + 2), 16) * share).toString(16).padStart(2, '0')).join('')}`
const dark = (color: string): boolean => 0.3 * parseInt(color.slice(1, 3), 16) + 0.59 * parseInt(color.slice(3, 5), 16) + 0.11 * parseInt(color.slice(5, 7), 16) < 120

/** Where on its page a frame starts that shows `high` of it: at the top, but past one that is bare, and at the heading where there is room for little else. */
function start({ h, top, head: [from, to] }: Drawing, high: number): number {
  const bare = top > 60 ? top - 0.18 * high : 0, air = high - (to - from)
  return high < h * 0.9 ? Math.max(0, Math.min(high < 200 && to > bare + high && from < h ? from - (air > 0 && air < 28 ? air / 2 : 14) : bare, h - high)) : 0
}

/** `standing` are the places that widgets on this phone stand at. */
export async function tapestries(read: Read, o: { now: number; night: boolean; standing: readonly string[]; startOfDay: number }): Promise<Subject> {
  const { now, night } = o, until = Date.now() + PATIENCE, all = await latest(read), leaves = all.slice(0, LEAVES), at = (place: string): number => Math.max(0, leaves.findIndex(leaf => address(leaf.entry) === place))
  // What a widget shows comes first, then what a finger steps to from there, the nearest first.
  const stands = o.standing.map(at), near = Array.from({ length: AHEAD }, (_, k) => stands.flatMap(i => [i + k + 1, i - k - 1])).flat()
  await draw([...new Set([...stands, 0, ...near])].flatMap(i => leaves[i] ?? []), until, read)
  const today = all.filter(leaf => leaf.at >= o.startOfDay).length, first = leaves[0]
  const headline = ({ entry, pages }: Leaf): string => pages?.light.heading || entry.fiber.name
  return {
    lock: first
      ? { count: today, word: 'today', head: slug(first.entry.fiber), side: first.at, body: clip(headline(first), 90), line: clip(`${slug(first.entry.fiber)}: ${headline(first)}`, 60) }
      : { count: 0, word: 'today', head: 'Tapestries', side: '', body: 'No tapestries yet', line: 'No tapestries yet' },
    places: leaves.length ? leaves.map(leaf => address(leaf.entry)) : [''],
    ahead: place => !!leaves[at(place)]?.pages,
    view,
  }

  function view(parts: Parts, frame: Frame, place: string): View {
    const { w, h } = frame, small = frame.size === 'small', i = at(place), leaf = leaves[i]
    const page = leaf?.pages?.[night ? 'dark' : 'light'], ground = page?.ground ?? (night ? board.night : board.day)('--kbn-sheet')
    const ink = dark(ground) ? '#f4ecd9' : '#241f18', soft = mixed(ink, ground, 0.32), foot = 42, sheet = new Sheet().rect(-12, 0, w + 24, h, ground)
    if (!leaf) {
      sheet.text(w / 2, h / 2, w - 32, 'book 600', small ? 14 : 17, soft, 'No tapestries yet.', { align: 1 })
      return sheet.view(ground, sheet.rest(frame, 'desk').taps, [w - 18, h - 16, 120, soft, 2])
    }
    const { fiber } = leaf.entry, name = slug(fiber), family = fiber.id.split('/').slice(-2, -1)[0] ?? '', older = i < leaves.length - 1, newer = i > 0, top = h - foot
    // The smallest frame has room for the page's headline alone, and so has one whose page is not drawn yet.
    if (small) sheet.text(16, 29, w - 32, 'mono 600', 13, soft, name).text(16, 50, w - 32, 'book 600', 16, ink, clip(headline(leaf), 90), { lines: 4, lead: 18.5 })
    else if (page) {
      const k = Math.min(1, w / page.w)
      sheet.put(['within', 0, 0, w, top, new Sheet().use((w - page.w * k) / 2, -start(page, top / k) * k, parts.of(`page:${place}`, () => page.ops), k).draw])
    } else sheet.text(18, 46, w - 36, 'book 600', 24, ink, clip(fiber.name, 110), { lines: 3, lead: 28 }).text(18, h > 200 ? 146 : 104, w - 36, 'book 400', 15, soft, h > 200 ? clip(plain(fiber.outcome ?? ''), 420) : '', { lines: 9, lead: 20 })
    // The page goes on below; its foot names it and steps to the next.
    const bar = small ? ground : mixed(ground, ink, 0.05), hit = 44
    if (!small) sheet.rect(-12, top, w + 24, foot + 12, bar).rule(-12, top, w + 24, mixed(ground, ink, 0.2))
    const y = h - 15, left = newer ? small ? 34 : 48 : small ? 16 : 18, right = older ? w - 48 : w - 18
    if (newer) sheet.put(['line', `M26 ${y - 10}l-5.5 5.5l5.5 5.5`, ink, 2]).tap(EDGE, h - EDGE - hit, hit, hit, 'back', address(leaves[i - 1].entry))
    if (older) sheet.onward(w - 21, y - 4.5, ink).tap(w - EDGE - hit, h - EDGE - hit, hit, hit, 'on', address(leaves[i + 1].entry))
    if (!small) {
      // Its family stands whole beside the name, or not at all.
      const room = right - left - 40, whole = family && family !== name && name.length * 8.2 + family.length * 6.5 + 7 < room
      sheet.put(['runs', left, y, room, [['mono 600', 13.5, ink, name], ...(whole ? [['sign 600', 13, soft, family] as [Face, number, string, string]] : [])]])
    }
    const age = new Sheet().text(small ? left : right, y, 60, 'mono 600', 13, soft, relativeAge(leaf.at, now, { short: true }), { align: small ? 0 : 2 }).draw
    // The age of an old picture is longer ("As of 11:05 AM"): it stands over the end of a long name.
    const over = small ? [] : new Sheet().fade(right - 122, y - 14, 14, 20, `${bar}00`, bar, 1).rect(right - 108, y - 14, 108, 20, bar).draw
    return sheet.view(bar, sheet.rest(frame, `page:${place}`).taps, small ? [left, y, w - left - (older ? 31 : 16), soft, 0] : [right, y, 106, soft, 2], age, over)
  }
}
