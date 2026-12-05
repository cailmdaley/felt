// What the Fleet Map's sheet or panel says about a selection, as data: its
// title, the line that places it, its actions and its lists. Every row in a
// list names a fiber or a place by its real name and points at something a
// tap opens; text that points at nothing is `more`, never a row.

import type { AtlasLayout, FiberItem, PinSelectionItem, PlacedArea, PlacedCity, PlacedContinent } from './types.js'

export type Target =
  | { kind: 'thread'; id: string }
  | { kind: 'district'; id: string }
  | { kind: 'continent'; id: string }
  | { kind: 'fiber'; id: string; name: string; status?: string; district: string }

export interface Row {
  key: string
  name: string
  meta: string
  /** A thread's state, for its dot. */
  state?: string
  target: Target
  /** A thread's page. */
  href?: string
}

export interface Action {
  label: string
  kind: 'open' | 'temper' | 'discard' | 'back'
  primary?: boolean
  href?: string
  target?: Target
  busy?: boolean
  /** A discard waiting for its second press. */
  armed?: boolean
}

/** One piece of the line under the title; a piece with a target is a place to go to. */
export interface Crumb {
  text: string
  target?: Target
}

export interface Section {
  title: string
  rows: Row[]
  more?: string
}

export interface SelectionView {
  badge: string
  /** The badge's colour: a thread's state, or the kind of place. */
  tone: string
  title: string
  context: Crumb[]
  summary?: string
  /** The fiber or place id, shown small where there is room. */
  slug: string
  actions: Action[]
  sections: Section[]
  /** The thread a view of a thread opens. */
  thread?: { uid: string; host: string }
}

export interface SelectionContext {
  /** The thread page of `fiber`, as a link from the map. */
  href(fiber: { uid: string; host: string }): string
  inRex: boolean
  /** Hosts this fleet runs, keyed by host name. When given, threads on other hosts hide verdict actions and Rex navigation. */
  origins?: Readonly<Record<string, unknown>>
  /** Verdicts under way, by thread uid or id. */
  pending?: ReadonlyMap<string, 'tempered' | 'composted'>
  /** The thread, by uid or id, whose Discard was pressed once and waits for a second press. */
  armed?: string
}

const RANK: Record<string, number> = { ask: 0, review: 1, working: 2, resting: 3, draft: 4, closed: 5 }

export function formatCount(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${formatCount(n)} ${n === 1 ? one : many}`
}

/** A thread's state in words. */
export function stateWord(city: Pick<PlacedCity, 'state' | 'tempered'>): string {
  switch (city.state) {
    case 'ask':
      return 'Asking'
    case 'review':
      return 'In review'
    case 'working':
      return 'Working'
    case 'resting':
      return 'Resting'
    case 'draft':
      return 'Draft'
    case 'closed':
      return city.tempered === false ? 'Discarded' : 'Tempered'
    default:
      return city.state ? city.state[0].toUpperCase() + city.state.slice(1) : 'Thread'
  }
}

function hostOf(city: PlacedCity): string {
  return city.origin || city.host || ''
}

function addressOf(city: PlacedCity): { uid: string; host: string } | null {
  const host = hostOf(city)
  return city.uid && host ? { uid: city.uid, host } : null
}

export function threadKey(city: PlacedCity): string {
  return city.uid || city.id
}

function byRank(a: PlacedCity, b: PlacedCity): number {
  return (RANK[a.state] ?? 6) - (RANK[b.state] ?? 6) || Number(Boolean(b.isOrchestrator)) - Number(Boolean(a.isOrchestrator)) || a.name.localeCompare(b.name)
}

/** The district `id` names, among the continents' depth-1 entries. */
export function findDistrict(atlas: AtlasLayout, id: string): { area: PlacedArea; continent: PlacedContinent } | null {
  for (const continent of atlas.continents) {
    const area = continent.areas.find(a => a.id === id)
    if (area) return { area, continent }
  }
  return null
}

/** The district a thread belongs to: its depth-1 entry. */
export function districtOf(atlas: AtlasLayout, city: PlacedCity): { area: PlacedArea; continent: PlacedContinent } | null {
  const continent = atlas.continents.find(c => c.id === city.continent)
  const area = continent?.areas.find(a => a.id === city.area)
  return continent && area ? { area, continent } : null
}

/** The threads that stand in a district. */
export function threadsIn(atlas: AtlasLayout, area: PlacedArea): PlacedCity[] {
  return atlas.fibers.filter(city => city.area === area.id)
}

function threadRow(city: PlacedCity, ctx: SelectionContext, meta: string): Row {
  const address = addressOf(city)
  return {
    key: `thread:${threadKey(city)}`,
    name: city.name,
    meta,
    state: city.state,
    target: { kind: 'thread', id: threadKey(city) },
    ...(address ? { href: ctx.href(address) } : {}),
  }
}

function fiberRow(item: FiberItem, area: PlacedArea): Row {
  const meta = [item.status, item.citedBy ? plural(item.citedBy, 'citation') : ''].filter(Boolean).join(' · ')
  return {
    key: `fiber:${item.id}`,
    name: item.name || item.id,
    meta,
    target: { kind: 'fiber', id: item.id, name: item.name || item.id, status: item.status, district: area.id },
  }
}

function districtRow(area: PlacedArea): Row {
  return {
    key: `district:${area.id}`,
    name: area.name,
    meta: [plural(area.mass, 'fiber'), area.cities ? plural(area.cities, 'thread') : ''].filter(Boolean).join(' · '),
    target: { kind: 'district', id: area.id },
  }
}

function placeCrumbs(continent: PlacedContinent, area?: PlacedArea): Crumb[] {
  const crumbs: Crumb[] = [{ text: continent.name, target: { kind: 'continent', id: continent.id } }]
  if (area && area.id !== continent.id) crumbs.push({ text: area.name, target: { kind: 'district', id: area.id } })
  return crumbs
}

function threadView(city: PlacedCity, atlas: AtlasLayout, ctx: SelectionContext): SelectionView {
  const place = districtOf(atlas, city)
  const continent = place?.continent ?? atlas.continents.find(c => c.id === city.continent)
  const address = addressOf(city)
  const host = hostOf(city)
  // The badge names the state; the line says where the thread runs and stands.
  const context: Crumb[] = []
  if (host) context.push({ text: host })
  if (!address) context.push({ text: 'No live host' })
  if (continent) context.push(...placeCrumbs(continent, place?.area))

  const actions: Action[] = []
  if (address) {
    const onFleet = !ctx.origins || Object.prototype.hasOwnProperty.call(ctx.origins, address.host)
    const pending = ctx.pending?.get(threadKey(city))
    if (onFleet && city.state === 'review') {
      actions.push(
        pending === 'composted'
          ? { kind: 'discard', label: 'Discarding…', busy: true }
          : ctx.armed === threadKey(city)
            ? { kind: 'discard', label: 'Discard?', armed: true, busy: Boolean(pending) }
            : { kind: 'discard', label: 'Discard', busy: Boolean(pending) },
        { kind: 'temper', label: pending === 'tempered' ? 'Tempering…' : 'Temper', busy: Boolean(pending) },
      )
    }
    actions.push({ kind: 'open', label: ctx.inRex && onFleet ? 'Show in Rex ›' : 'Open thread ›', primary: true, href: ctx.href(address) })
  }

  const open = (c: PlacedCity): boolean => c.state !== 'closed' && threadKey(c) !== threadKey(city)
  const sections: Section[] = []
  const listed = new Set<string>()
  if (city.channel) {
    const peers = atlas.fibers.filter(c => open(c) && c.channel === city.channel).sort(byRank)
    for (const c of peers) listed.add(threadKey(c))
    if (peers.length) {
      sections.push({
        title: `In #${city.channel}`,
        rows: peers.slice(0, 24).map(c => threadRow(c, ctx, [stateWord(c), districtOf(atlas, c)?.area.name].filter(Boolean).join(' · '))),
        ...(peers.length > 24 ? { more: `and ${plural(peers.length - 24, 'more thread')} in #${city.channel}` } : {}),
      })
    }
  }
  if (place) {
    const near = threadsIn(atlas, place.area).filter(c => open(c) && !listed.has(threadKey(c))).sort(byRank)
    if (near.length) {
      sections.push({
        title: `Nearby in ${place.area.name}`,
        rows: near.slice(0, 12).map(c => threadRow(c, ctx, [stateWord(c), hostOf(c)].filter(Boolean).join(' · '))),
      })
    }
  }

  return {
    badge: stateWord(city),
    tone: city.state === 'closed' ? (city.tempered === false ? 'discarded' : 'tempered') : city.state,
    title: city.name,
    context,
    summary: city.outcome || city.summary || undefined,
    slug: city.id,
    actions,
    sections,
    ...(address ? { thread: address } : {}),
  }
}

function districtView(area: PlacedArea, continent: PlacedContinent, atlas: AtlasLayout, ctx: SelectionContext): SelectionView {
  const threads = threadsIn(atlas, area).sort(byRank)
  const threadIds = new Set(threads.map(c => c.id))
  const fibers = (area.fiberItems || []).filter(f => !threadIds.has(f.id))
  const rest = area.mass - threads.length - fibers.length
  const sections: Section[] = []
  if (threads.length) sections.push({ title: 'Threads', rows: threads.map(c => threadRow(c, ctx, [stateWord(c), hostOf(c)].filter(Boolean).join(' · '))) })
  if (fibers.length || rest > 0) {
    sections.push({
      title: 'Fibers',
      rows: fibers.map(f => fiberRow(f, area)),
      ...(rest > 0 ? { more: `and ${plural(rest, fibers.length ? 'more fiber' : 'fiber')} in ${area.name}` } : {}),
    })
  }
  return {
    badge: 'District',
    tone: 'district',
    title: area.name,
    context: [
      ...placeCrumbs(continent),
      { text: plural(area.mass, 'fiber') },
      ...(threads.length ? [{ text: plural(threads.length, 'thread') }] : []),
    ],
    slug: area.id,
    actions: [],
    sections,
  }
}

function continentView(continent: PlacedContinent, atlas: AtlasLayout, ctx: SelectionContext): SelectionView {
  const threads = atlas.fibers.filter(c => c.continent === continent.id).sort(byRank)
  const meta = (c: PlacedCity): string => [districtOf(atlas, c)?.area.name, hostOf(c)].filter(Boolean).join(' · ')
  const sections: Section[] = []
  for (const [state, title] of [
    ['ask', 'Asking'],
    ['review', 'In review'],
    ['working', 'Working'],
    ['resting', 'Resting'],
    ['draft', 'Drafts'],
  ] as const) {
    const rows = threads.filter(c => c.state === state).map(c => threadRow(c, ctx, meta(c)))
    if (rows.length) sections.push({ title, rows })
  }
  const districts = [...continent.areas].sort((a, b) => b.mass - a.mass)
  if (districts.length) sections.push({ title: 'Districts', rows: districts.map(districtRow) })
  const asking = threads.filter(c => c.state === 'ask').length
  const review = threads.filter(c => c.state === 'review').length
  return {
    badge: 'Continent',
    tone: 'continent',
    title: continent.name,
    context: [
      { text: plural(continent.total, 'fiber') },
      ...(continent.cities ? [{ text: plural(continent.cities, 'thread') }] : []),
      ...(asking ? [{ text: `${asking} asking` }] : []),
      ...(review ? [{ text: `${review} in review` }] : []),
    ],
    slug: continent.id,
    actions: [],
    sections,
  }
}

/** A plain fiber, opened from a district's list: its body is read separately. */
export function fiberView(fiber: Extract<Target, { kind: 'fiber' }>, atlas: AtlasLayout): SelectionView {
  const place = findDistrict(atlas, fiber.district)
  return {
    badge: 'Fiber',
    tone: 'fiber',
    title: fiber.name,
    context: [...(fiber.status ? [{ text: fiber.status }] : []), ...(place ? placeCrumbs(place.continent, place.area) : [])],
    slug: fiber.id,
    actions: place ? [{ kind: 'back', label: `← ${place.area.name}`, target: { kind: 'district', id: place.area.id } }] : [],
    sections: [],
  }
}

/** What the surface says about `item`. */
export function selectionView(item: PinSelectionItem, atlas: AtlasLayout, ctx: SelectionContext): SelectionView | null {
  if (item.isContinent) {
    const continent = atlas.continents.find(c => c.id === item.id)
    return continent ? continentView(continent, atlas, ctx) : null
  }
  if (item.isTile) {
    const place = item.id ? findDistrict(atlas, item.id) : null
    return place ? districtView(place.area, place.continent, atlas, ctx) : null
  }
  const city = atlas.fibers.find(c => threadKey(c) === threadKey(item))
  return city ? threadView(city, atlas, ctx) : null
}
