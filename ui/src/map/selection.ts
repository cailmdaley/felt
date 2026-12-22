// What the Fleet Map's sheet or panel says about a selection, as data: its
// title, the line that places it, its actions and its lists. Every row in a
// list names a fiber or a place by its real name and points at something a
// tap opens; text that points at nothing is `more`, never a row.

import type {
  AtlasLayout,
  CiterItem,
  CitersResponse,
  FiberItem,
  PinSelectionItem,
  PlacedArea,
  PlacedCity,
  PlacedContinent,
  PlacedPlainFiber,
  PlacedRegion,
} from './types.js'

export type Target =
  | { kind: 'thread'; id: string }
  | { kind: 'district'; id: string }
  | { kind: 'continent'; id: string }
  | { kind: 'fiber'; id: string; name: string; status?: string; district: string }
  /** What needs the human and what is running, with nothing selected. */
  | { kind: 'now' }

export interface CitersRequest {
  id: string
  title: string
  isDirectory: boolean
  scope?: 'fiber'
}

export interface Row {
  key: string
  name: string
  meta: string
  /** A thread's state, for its dot. */
  state?: string
  /** A worker's own words, set under the name in full. */
  quote?: string
  /** How big the place is beside the others listed, and how much of it is untended, both 0 to 1. */
  bar?: { size: number; part: number }
  target: Target
  /** A thread's page. */
  href?: string
}

export interface Action {
  label: string
  /**
   * `start` opens the box that starts work here, `tidy` the same with a tidying
   * asked for; `next` goes to the next thread that needs the human; `carry`
   * picks a note up and `drop` files it here.
   */
  kind: 'open' | 'temper' | 'discard' | 'back' | 'start' | 'tidy' | 'next' | 'carry' | 'drop'
  primary?: boolean
  href?: string
  target?: Target
  busy?: boolean
  /** A discard waiting for its second press. */
  armed?: boolean
}

/** One piece of the line under the title; a piece with a target or citers opens it. */
export interface Crumb {
  text: string
  target?: Target
  /** Clicking opens the list of citing fibers from `/api/v1/map/citers`. */
  citers?: CitersRequest
}

export interface Section {
  title: string
  /** What the rows have in common, in a sentence. */
  note?: string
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
  /** The sides of the surface with nothing selected, one of them shown. */
  tabs?: Array<{ id: string; label: string; active: boolean }>
  /** The thread a view of a thread opens. */
  thread?: { uid: string; host: string }
  /** The thread takes a message from here: its host is one of this fleet's. */
  talk?: boolean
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
  /** The untended notes of the place `id` names; null where there are none. */
  untended?(id: string): { section: Section; worthTidying: boolean } | null
  /** The note picked up, while it looks for a new home. */
  carrying?: { name: string; fits(id: string): boolean }
}

const START: Action = { kind: 'start', label: 'Start here' }

const CARRY: Action = { kind: 'carry', label: 'Move' }

/** What can be done at a place or a note besides opening it: file what is carried here, start work, tidy. */
function placeActions(id: string, ctx: SelectionContext, tidy = false): Action[] {
  if (ctx.carrying) return ctx.carrying.fits(id) ? [{ kind: 'drop', label: 'Move it here', primary: true }] : []
  return [START, ...(tidy ? [{ kind: 'tidy' as const, label: 'Tidy this up' }] : [])]
}

const noteActions = (id: string, ctx?: SelectionContext): Action[] =>
  !ctx ? [START] : ctx.carrying ? placeActions(id, ctx) : [START, CARRY]

const RANK: Record<string, number> = { ask: 0, review: 1, working: 2, resting: 3, draft: 4, closed: 5 }

export function formatCount(n: number): string {
  return String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

export function plural(n: number, one: string, many = `${one}s`): string {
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

export function hostOf(city: PlacedCity): string {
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
  return (
    (RANK[a.state] ?? 6) - (RANK[b.state] ?? 6) ||
    Number(Boolean(b.isOrchestrator)) - Number(Boolean(a.isOrchestrator)) ||
    a.name.localeCompare(b.name)
  )
}

/** The region `id` names at any depth (country, county, estate, or continent). */
export function findRegion(atlas: AtlasLayout, id: string): PlacedRegion | null {
  return atlas.regions?.find(r => r.id === id) ?? null
}

/** The ancestor regions of `regionId` from continent (depth 0) down to `regionId` inclusive. */
export function regionChain(
  atlas: AtlasLayout,
  regionId: string | undefined,
  byId?: ReadonlyMap<string, PlacedRegion>,
): PlacedRegion[] {
  if (!regionId || !atlas.regions?.length) return []
  const lookup = byId ?? new Map(atlas.regions.map(r => [r.id, r]))
  const chain: PlacedRegion[] = []
  let cur = lookup.get(regionId)
  while (cur) {
    chain.push(cur)
    cur = cur.parentId ? lookup.get(cur.parentId) : undefined
  }
  chain.reverse()
  return chain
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

/** The threads that stand in a depth-1 district. */
export function threadsIn(atlas: AtlasLayout, area: PlacedArea): PlacedCity[] {
  return atlas.fibers.filter(city => city.area === area.id)
}

/** The threads standing inside `region` (including its descendant subregions). */
export function threadsInRegion(atlas: AtlasLayout, region: PlacedRegion): PlacedCity[] {
  if (region.depth === 0) return atlas.fibers.filter(c => c.continent === region.id)
  if (region.pre > 0 || region.post > 0) {
    return atlas.fibers.filter(
      c =>
        c.continent === region.continent &&
        (c.pre !== undefined ? region.pre <= c.pre && c.pre <= region.post : c.regionId === region.id || c.area === region.id),
    )
  }
  return atlas.fibers.filter(c => c.regionId === region.id || c.area === region.id)
}

/** Plain fibers standing inside `region` (including its descendant subregions). */
export function plainFibersInRegion(atlas: AtlasLayout, region: PlacedRegion): PlacedPlainFiber[] {
  const list = atlas.plainFibers || []
  if (region.depth === 0) return list.filter(f => f.continent === region.id)
  if (region.pre > 0 || region.post > 0) {
    return list.filter(f => f.continent === region.continent && region.pre <= f.pre && f.pre <= region.post)
  }
  return list.filter(f => f.regionId === region.id || f.area === region.id)
}

export function threadRow(city: PlacedCity, ctx: SelectionContext, meta: string): Row {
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

function fiberRow(item: FiberItem, districtId: string): Row {
  const meta = [item.status, item.citedBy ? plural(item.citedBy, 'citation') : ''].filter(Boolean).join(' · ')
  return {
    key: `fiber:${item.id}`,
    name: item.name || item.id,
    meta,
    target: { kind: 'fiber', id: item.id, name: item.name || item.id, status: item.status, district: districtId },
  }
}

function plainFiberRow(f: PlacedPlainFiber): Row {
  const meta = [f.isDirectory ? 'Hall' : f.isDecision ? 'Decision' : f.status, f.citers ? plural(f.citers, 'citation') : '']
    .filter(Boolean)
    .join(' · ')
  return {
    key: `fiber:${f.id}`,
    name: f.name || f.id,
    meta,
    target: { kind: 'fiber', id: f.id, name: f.name || f.id, status: f.status, district: f.regionId || f.area },
  }
}

function districtRow(area: Pick<PlacedArea, 'id' | 'name' | 'mass' | 'cities'>): Row {
  return {
    key: `district:${area.id}`,
    name: area.name,
    meta: [plural(area.mass, 'fiber'), area.cities ? plural(area.cities, 'thread') : ''].filter(Boolean).join(' · '),
    target: { kind: 'district', id: area.id },
  }
}

function chainCrumbs(chain: readonly PlacedRegion[]): Crumb[] {
  return chain.map(r => ({
    text: r.name,
    target: r.depth === 0 ? { kind: 'continent', id: r.id } : { kind: 'district', id: r.id },
  }))
}

function placeCrumbs(continent: PlacedContinent, area?: PlacedArea): Crumb[] {
  const crumbs: Crumb[] = [{ text: continent.name, target: { kind: 'continent', id: continent.id } }]
  if (area && area.id !== continent.id) crumbs.push({ text: area.name, target: { kind: 'district', id: area.id } })
  return crumbs
}

function citersCrumb(count: number | undefined, req: CitersRequest): Crumb[] {
  if (!count || count <= 0) return []
  if (req.isDirectory) return [{ text: plural(count, 'citation'), citers: req }]
  return [{ text: `Cited by ${formatCount(count)}`, citers: req }]
}

function threadView(city: PlacedCity, atlas: AtlasLayout, ctx: SelectionContext): SelectionView {
  const place = districtOf(atlas, city)
  const continent = place?.continent ?? atlas.continents.find(c => c.id === city.continent)
  const chain = regionChain(atlas, city.regionId ?? city.area)
  const address = addressOf(city)
  const host = hostOf(city)
  // The badge names the state; the line says where the thread runs and stands.
  const context: Crumb[] = []
  if (host) context.push({ text: host })
  if (!address) context.push({ text: 'No live host' })
  if (chain.length) context.push(...chainCrumbs(chain))
  else if (continent) context.push(...placeCrumbs(continent, place?.area))
  context.push(...citersCrumb(city.citedBy, { id: city.id, title: city.name, isDirectory: false, scope: 'fiber' }))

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
    if (onFleet && ctx.carrying?.fits(city.id)) actions.push({ kind: 'drop', label: 'Move it here', primary: true })
    else if (onFleet && !ctx.carrying && city.state !== 'review') actions.push(CARRY)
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
    ...(address ? { thread: address, talk: !ctx.origins || Object.prototype.hasOwnProperty.call(ctx.origins, address.host) } : {}),
  }
}

function regionBadge(depth: number): string {
  if (depth <= 1) return 'Country'
  if (depth === 2) return 'County'
  return 'Estate'
}

function regionView(region: PlacedRegion, atlas: AtlasLayout, ctx: SelectionContext): SelectionView {
  const parents = regionChain(atlas, region.parentId ?? undefined)
  const childRegions = (atlas.regions || []).filter(r => r.parentId === region.id).sort((a, b) => b.mass - a.mass)
  const threads = threadsInRegion(atlas, region).sort(byRank)
  const threadIds = new Set(threads.map(c => c.id))
  const plainAll = plainFibersInRegion(atlas, region)
    .filter(f => !threadIds.has(f.id))
    .sort((a, b) => b.citers - a.citers || a.name.localeCompare(b.name))
  const area = findDistrict(atlas, region.id)?.area
  const fallbackItems = plainAll.length === 0 ? (area?.fiberItems || []).filter(f => !threadIds.has(f.id)) : []
  const shownFibers = plainAll.length > 0 ? plainAll.slice(0, 24).map(plainFiberRow) : fallbackItems.map(f => fiberRow(f, region.id))
  const rest = Math.max(0, region.mass - threads.length - shownFibers.length)
  const untended = ctx.untended?.(region.id) ?? null

  const sections: Section[] = []
  if (childRegions.length) {
    sections.push({
      title: region.depth === 1 ? 'Counties' : 'Estates',
      rows: childRegions.map(districtRow),
    })
  }
  if (threads.length) {
    sections.push({
      title: 'Threads',
      rows: threads.map(c => threadRow(c, ctx, [stateWord(c), hostOf(c)].filter(Boolean).join(' · '))),
    })
  }
  if (shownFibers.length || rest > 0) {
    sections.push({
      title: 'Fibers',
      rows: shownFibers,
      ...(rest > 0 ? { more: `and ${plural(rest, shownFibers.length ? 'more fiber' : 'fiber')} in ${region.name}` } : {}),
    })
  }
  if (untended) sections.push(untended.section)

  return {
    badge: regionBadge(region.depth),
    tone: 'district',
    title: region.name,
    context: [
      ...chainCrumbs(parents),
      { text: plural(region.mass, 'fiber') },
      ...(threads.length ? [{ text: plural(threads.length, 'thread') }] : []),
      ...citersCrumb(region.subtreeCiters, { id: region.id, title: region.name, isDirectory: true }),
    ],
    slug: region.id,
    actions: placeActions(region.id, ctx, untended?.worthTidying),
    sections,
  }
}

function districtView(area: PlacedArea, continent: PlacedContinent, atlas: AtlasLayout, ctx: SelectionContext): SelectionView {
  const reg = findRegion(atlas, area.id)
  if (reg && reg.depth >= 1) return regionView(reg, atlas, ctx)
  const threads = threadsIn(atlas, area).sort(byRank)
  const threadIds = new Set(threads.map(c => c.id))
  const fibers = (area.fiberItems || []).filter(f => !threadIds.has(f.id))
  const rest = Math.max(0, area.mass - threads.length - fibers.length)
  const sections: Section[] = []
  if (threads.length) sections.push({ title: 'Threads', rows: threads.map(c => threadRow(c, ctx, [stateWord(c), hostOf(c)].filter(Boolean).join(' · '))) })
  if (fibers.length || rest > 0) {
    sections.push({
      title: 'Fibers',
      rows: fibers.map(f => fiberRow(f, area.id)),
      ...(rest > 0 ? { more: `and ${plural(rest, fibers.length ? 'more fiber' : 'fiber')} in ${area.name}` } : {}),
    })
  }
  return {
    badge: 'Country',
    tone: 'district',
    title: area.name,
    context: [
      ...placeCrumbs(continent),
      { text: plural(area.mass, 'fiber') },
      ...(threads.length ? [{ text: plural(threads.length, 'thread') }] : []),
      ...citersCrumb(area.citedBy, { id: area.id, title: area.name, isDirectory: true }),
    ],
    slug: area.id,
    actions: placeActions(area.id, ctx),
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
  if (districts.length) sections.push({ title: 'Countries', rows: districts.map(districtRow) })
  const untended = ctx.untended?.(continent.id) ?? null
  if (untended) sections.push(untended.section)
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
      ...citersCrumb(continent.citedBy, { id: continent.id, title: continent.name, isDirectory: true }),
    ],
    slug: continent.id,
    actions: placeActions(continent.id, ctx, untended?.worthTidying),
    sections,
  }
}

/** A plain fiber selected directly on the map or opened from a region's list. */
export function plainFiberView(fiber: PlacedPlainFiber, atlas: AtlasLayout, ctx?: SelectionContext): SelectionView {
  const chain = regionChain(atlas, fiber.regionId || fiber.area)
  const parentRegion = chain.at(-1)
  const badge = fiber.isDirectory ? 'Hall' : fiber.isDecision ? 'Decision' : 'Fiber'
  const citers: Crumb[] = [
    ...citersCrumb(fiber.citers, { id: fiber.id, title: fiber.name, isDirectory: false, scope: 'fiber' }),
    ...(fiber.isDirectory && fiber.subtreeCiters > 0 && fiber.subtreeCiters !== fiber.citers
      ? [
          {
            text: `${formatCount(fiber.subtreeCiters)} in region`,
            citers: { id: fiber.id, title: fiber.name, isDirectory: true },
          },
        ]
      : []),
  ]
  return {
    badge,
    tone: 'fiber',
    title: fiber.name,
    context: [...(fiber.status ? [{ text: fiber.status }] : []), ...chainCrumbs(chain), ...citers],
    slug: fiber.id,
    actions: [
      ...(parentRegion
        ? [
            {
              kind: 'back' as const,
              label: `← ${parentRegion.name}`,
              target: parentRegion.depth === 0 ? { kind: 'continent' as const, id: parentRegion.id } : { kind: 'district' as const, id: parentRegion.id },
            },
          ]
        : []),
      ...noteActions(fiber.id, ctx),
    ],
    sections: [],
  }
}

/** A plain fiber opened from a district's list or search: its body is read separately. */
export function fiberView(fiber: Extract<Target, { kind: 'fiber' }>, atlas: AtlasLayout, ctx?: SelectionContext): SelectionView {
  const placed = atlas.plainFibers?.find(f => f.id === fiber.id)
  if (placed) return plainFiberView(placed, atlas, ctx)
  const reg = findRegion(atlas, fiber.district)
  const chain = reg ? regionChain(atlas, reg.id) : []
  const place = findDistrict(atlas, fiber.district)
  const itemCiters = place?.area.fiberItems?.find(f => f.id === fiber.id)?.citedBy
  return {
    badge: 'Fiber',
    tone: 'fiber',
    title: fiber.name,
    context: [
      ...(fiber.status ? [{ text: fiber.status }] : []),
      ...(chain.length ? chainCrumbs(chain) : place ? placeCrumbs(place.continent, place.area) : []),
      ...citersCrumb(itemCiters, { id: fiber.id, title: fiber.name, isDirectory: false, scope: 'fiber' }),
    ],
    slug: fiber.id,
    actions: [
      ...(reg
        ? [{ kind: 'back' as const, label: `← ${reg.name}`, target: reg.depth === 0 ? { kind: 'continent' as const, id: reg.id } : { kind: 'district' as const, id: reg.id } }]
        : place
          ? [{ kind: 'back' as const, label: `← ${place.area.name}`, target: { kind: 'district' as const, id: place.area.id } }]
          : []),
      ...noteActions(fiber.id, ctx),
    ],
    sections: [],
  }
}

/** The citers list subview opened when a citation count is clicked. */
export function citersView(
  req: CitersRequest,
  response: CitersResponse | null,
  error: string | null,
  atlas: AtlasLayout,
  ctx: SelectionContext,
): SelectionView {
  const cityById = new Map(atlas.fibers.map(c => [c.id, c]))
  const plainById = new Map((atlas.plainFibers || []).map(f => [f.id, f]))

  const toRow = (item: CiterItem): Row => {
    const city = cityById.get(item.id)
    if (city) {
      const meta = [stateWord(city), hostOf(city), item.count > 1 ? `links ${item.count} fibers` : ''].filter(Boolean).join(' · ')
      return threadRow(city, ctx, meta)
    }
    if (item.isThread && item.uid && item.host) {
      const meta = [item.state, item.host, item.count > 1 ? `links ${item.count} fibers` : ''].filter(Boolean).join(' · ')
      return {
        key: `thread:${item.uid}`,
        name: item.name || item.id,
        meta,
        state: item.state,
        target: { kind: 'thread', id: item.uid },
        href: ctx.href({ uid: item.uid, host: item.host }),
      }
    }
    const plain = plainById.get(item.id)
    const meta = [
      item.state,
      item.citers ? plural(item.citers, 'citation') : '',
      item.count > 1 ? `links ${item.count} fibers` : '',
    ]
      .filter(Boolean)
      .join(' · ')
    return {
      key: `fiber:${item.id}`,
      name: item.name || plain?.name || item.id,
      meta,
      target: {
        kind: 'fiber',
        id: item.id,
        name: item.name || plain?.name || item.id,
        status: item.state || plain?.status,
        district: plain?.regionId || plain?.area || item.id.split('/').slice(0, 2).join('/'),
      },
    }
  }

  const isDir = response ? response.isDirectory : req.isDirectory
  const rows = response ? response.citers.map(toRow) : []
  const sections: Section[] = []
  if (error) {
    sections.push({ title: 'Cited by', rows: [], more: error })
  } else if (!response) {
    sections.push({ title: 'Cited by', rows: [], more: 'Loading citing fibers…' })
  } else if (rows.length) {
    sections.push({ title: 'Cited by', rows })
  } else {
    sections.push({ title: 'Cited by', rows: [], more: 'No external fibers cite this yet.' })
  }

  return {
    badge: 'Citations',
    tone: 'citers',
    title: req.title,
    context: response ? [{ text: plural(response.total, 'citing fiber') }] : [{ text: 'Loading…' }],
    summary: isDir
      ? `External fibers citing anything in ${req.title} (links between its own fibers don't count for the directory).`
      : `Fibers outside its own lineage citing ${req.title}.`,
    slug: req.id,
    actions: [{ kind: 'back', label: `← ${req.title}` }],
    sections,
  }
}

/** What the surface says about `item`. */
export function selectionView(item: PinSelectionItem, atlas: AtlasLayout, ctx: SelectionContext): SelectionView | null {
  if (item.isContinent) {
    const continent = atlas.continents.find(c => c.id === item.id)
    return continent ? continentView(continent, atlas, ctx) : null
  }
  if (item.isPlainFiber) {
    return plainFiberView(item, atlas, ctx)
  }
  if (item.isTile) {
    if (item.id) {
      const reg = findRegion(atlas, item.id)
      if (reg && reg.depth >= 1) return regionView(reg, atlas, ctx)
      const place = findDistrict(atlas, item.id)
      if (place) return districtView(place.area, place.continent, atlas, ctx)
    }
    return null
  }
  const city = atlas.fibers.find(c => threadKey(c) === threadKey(item))
  return city ? threadView(city, atlas, ctx) : null
}
