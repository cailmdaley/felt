// Client-side parent-picker search over the Shuttle daemon's fiber index.
//
// The caller fetches `GET :4000/api/v1/fibers?fields=index` once (ids, slugs
// and names only) and filters per keystroke with `filterParentCandidates`, so
// there's no per-keystroke round trip to the daemon.

import { getDaemonJson } from './daemonApi.js'

export interface FiberIndexEntry {
  id: string
  name: string
  uid?: string
  /** The name of the store that holds the fiber, when felt names it. */
  store?: string
}

export interface FiberSearchResult {
  id: string
  name: string
  depth: number
}

/**
 * Fetch the daemon's fiber index, reduced to `{id, name}` rows. The response
 * envelope is `{host, fibers: [{fiber: {id, slug, name, store}}]}`; a daemon without
 * the `fields=index` projection answers full felt JSON rows, read the same way.
 */
export async function fetchFiberIndex(
  shuttleBase: string,
): Promise<FiberIndexEntry[]> {
  const body = await getDaemonJson<{
    fibers?: Array<{ fiber?: { id?: unknown; uid?: unknown; slug?: unknown; name?: unknown; store?: unknown } }>
  }>(`${shuttleBase}/api/v1/fibers?fields=index`, 'Fiber index unavailable')
  const out: FiberIndexEntry[] = []
  const seen = new Set<string>()
  for (const row of body.fibers ?? []) {
    // Same id rule as `mapFeltJsonToFiber`: felt's wire `id` may be the
    // intrinsic ULID; `slug` carries the addressable path when present.
    const wireId = typeof row.fiber?.id === 'string' ? row.fiber.id : ''
    const slug = typeof row.fiber?.slug === 'string' && row.fiber.slug ? row.fiber.slug : undefined
    const id = slug ?? wireId
    const store = typeof row.fiber?.store === 'string' && row.fiber.store ? row.fiber.store : undefined
    // Overlapping stores (one and the project stores it symlinks) list a fiber
    // twice; two named stores may each hold their own fiber at one id.
    const key = store ? `${store}:${id}` : id
    if (!id || seen.has(key)) continue
    seen.add(key)
    const name = typeof row.fiber?.name === 'string' && row.fiber.name ? row.fiber.name : id
    // The wire `id` is the uid when a `slug` carries the path.
    const uid = typeof row.fiber?.uid === 'string' && row.fiber.uid ? row.fiber.uid : slug ? wireId : undefined
    out.push({ id, name, ...(uid && { uid }), ...(store && { store }) })
  }
  return out
}

/**
 * Parent-candidate filter: scope to the excluded fiber's project prefix
 * (none when `excludeId` is empty — the stash form's brand-new fiber can
 * nest anywhere), drop self + descendants; an empty query lists structural
 * anchors (direct children of the prefix), a query substring-matches
 * name/id capped at 30. Top-level first, then alphabetical. A parent is named
 * by its id, so an id two stores share is offered once.
 */
export function filterParentCandidates(
  allFibers: Array<{ id: string; name: string }>,
  q: string,
  excludeId: string,
): FiberSearchResult[] {
  const query = q.trim().toLowerCase()

  const excludeSegments = excludeId ? excludeId.split('/') : []
  const projectPrefix = excludeSegments.length >= 2
    ? excludeSegments.slice(0, -1).join('/')
    : excludeSegments[0] ?? ''

  const offered = new Set<string>()
  const candidateFilter = (f: { id: string }): boolean => {
    if (!f.id || offered.has(f.id)) return false
    offered.add(f.id)
    if (f.id === excludeId) return false
    if (excludeId && f.id.startsWith(excludeId + '/')) return false
    if (projectPrefix && !f.id.startsWith(projectPrefix)) return false
    return true
  }

  let results: Array<{ id: string; name: string }>
  if (!query) {
    const prefixDepth = projectPrefix ? projectPrefix.split('/').length : 0
    results = allFibers
      .filter(candidateFilter)
      .filter((f) => f.id.split('/').length === prefixDepth + 1)
  } else {
    results = allFibers
      .filter(candidateFilter)
      .filter((f) =>
        f.name.toLowerCase().includes(query) || f.id.toLowerCase().includes(query),
      )
      .slice(0, 30)
  }

  results.sort((a, b) => {
    const da = a.id.split('/').length
    const db = b.id.split('/').length
    if (da !== db) return da - db
    return a.name.localeCompare(b.name)
  })

  return results.map((f) => ({
    id: f.id,
    name: f.name,
    depth: f.id.split('/').length,
  }))
}
