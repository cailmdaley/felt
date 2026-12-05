// Searching the Fleet Map by name: threads, plain fibers, districts and
// continents, ranked by how well the query matches each one's name, with the
// match's place in words.

import { districtOf, formatCount, regionChain, stateWord, threadKey, type Target } from './selection.js'
import type { AtlasLayout } from './types.js'

export interface SearchResult {
  key: string
  title: string
  meta: string
  /** The kind of thing in words, or a thread's state. */
  badge: string
  tone: string
  score: number
  target: Target
}

export interface SearchMatch {
  results: SearchResult[]
  total: number
  /** What matched, for the search lens: continents, districts and threads by id. */
  contIds: Set<string>
  areaIds: Set<string>
  cityIds: Set<string>
  activeContIds: Set<string>
}

const STATE_TIE: Record<string, number> = { ask: 0.5, review: 0.4, working: 0.3, resting: 0.2 }

/**
 * How well `q` matches a thing called `name`: the exact name, then a prefix
 * of it, a prefix of one of its words, anywhere in it; then anywhere in its
 * `other` words (id, host, channel). Zero is no match.
 */
export function scoreSearch(q: string, name: string, other: ReadonlyArray<string | undefined> = []): number {
  const query = q.trim().toLowerCase()
  const text = name.toLowerCase()
  if (!query) return 0
  if (text === query) return 100
  if (text.startsWith(query)) return 90
  if (text.split(/[\s/_-]+/).some(word => word.startsWith(query))) return 80
  if (text.includes(query)) return 70
  const words = query.split(/\s+/).filter(Boolean)
  if (words.length > 1 && words.every(w => text.includes(w))) return 60
  return other.some(o => o?.toLowerCase().includes(query)) ? 40 : 0
}

function plural(n: number, one: string): string {
  return `${formatCount(n)} ${one}${n === 1 ? '' : 's'}`
}

/** Everything in `atlas` whose name matches `q`, best first; with no query, the continents by size. */
export function searchAtlas(atlas: AtlasLayout, q: string, limit = 9): SearchMatch {
  const match: SearchMatch = { results: [], total: 0, contIds: new Set(), areaIds: new Set(), cityIds: new Set(), activeContIds: new Set() }
  const all: SearchResult[] = []
  const continentMeta = (c: AtlasLayout['continents'][number]): string =>
    [plural(c.total, 'fiber'), c.cities ? plural(c.cities, 'thread') : ''].filter(Boolean).join(' · ')

  if (!q.trim()) {
    match.results = [...atlas.continents]
      .sort((a, b) => b.total - a.total)
      .slice(0, limit)
      .map(c => ({ key: `continent:${c.id}`, title: c.name, meta: continentMeta(c), badge: 'Continent', tone: 'continent', score: 0, target: { kind: 'continent', id: c.id } }))
    match.total = match.results.length
    return match
  }

  for (const c of atlas.continents) {
    const score = scoreSearch(q, c.name, [c.id])
    if (!score) continue
    match.contIds.add(c.id)
    match.activeContIds.add(c.id)
    all.push({ key: `continent:${c.id}`, title: c.name, meta: continentMeta(c), badge: 'Continent', tone: 'continent', score, target: { kind: 'continent', id: c.id } })
  }

  const threadIds = new Set(atlas.fibers.map(f => f.id))
  for (const city of atlas.fibers) {
    const host = city.origin || city.host
    const score = scoreSearch(q, city.name, [city.id, host, city.channel])
    if (!score) continue
    match.cityIds.add(city.id)
    match.activeContIds.add(city.continent)
    const place = districtOf(atlas, city)
    const continent = place?.continent ?? atlas.continents.find(c => c.id === city.continent)
    const where = place
      ? place.area.id === place.continent.id
        ? place.continent.name
        : `${place.continent.name} › ${place.area.name}`
      : (continent?.name ?? '')
    all.push({
      key: `thread:${threadKey(city)}`,
      title: city.name,
      meta: [where, host].filter(Boolean).join(' · '),
      badge: stateWord(city),
      tone: city.state,
      score: score + (STATE_TIE[city.state] ?? 0),
      target: { kind: 'thread', id: threadKey(city) },
    })
  }

  const seenRegionIds = new Set<string>()
  for (const c of atlas.continents) {
    for (const area of c.areas) {
      // A continent's own area is the continent, found as one; the fibers in it are still found.
      const score = area.id === c.id ? 0 : scoreSearch(q, area.name, [area.id])
      if (score) {
        seenRegionIds.add(area.id)
        match.areaIds.add(area.id)
        match.activeContIds.add(c.id)
        all.push({ key: `district:${area.id}`, title: area.name, meta: `${c.name} · ${plural(area.mass, 'fiber')}`, badge: 'Country', tone: 'district', score, target: { kind: 'district', id: area.id } })
      }
      for (const item of area.fiberItems || []) {
        if (threadIds.has(item.id)) continue
        const fs = scoreSearch(q, item.name || '', [item.id])
        if (!fs) continue
        match.areaIds.add(area.id)
        match.activeContIds.add(c.id)
        all.push({
          key: `fiber:${item.id}`,
          title: item.name || item.id,
          meta: `Fiber · ${c.name} › ${area.name}`,
          badge: 'Fiber',
          tone: 'fiber',
          score: fs - 1,
          target: { kind: 'fiber', id: item.id, name: item.name || item.id, status: item.status, district: area.id },
        })
      }
    }
  }

  for (const reg of atlas.regions || []) {
    if (reg.depth < 2 || seenRegionIds.has(reg.id)) continue
    const score = scoreSearch(q, reg.name, [reg.id])
    if (!score) continue
    match.areaIds.add(reg.id)
    match.activeContIds.add(reg.continent)
    const chain = regionChain(atlas, reg.parentId ?? undefined).map(r => r.name).join(' › ')
    all.push({
      key: `district:${reg.id}`,
      title: reg.name,
      meta: [chain, plural(reg.mass, 'fiber')].filter(Boolean).join(' · '),
      badge: reg.depth === 2 ? 'County' : 'Estate',
      tone: 'district',
      score,
      target: { kind: 'district', id: reg.id },
    })
  }

  const contNames = new Map(atlas.continents.map(c => [c.id, c.name]))
  for (const pf of atlas.plainFibers || []) {
    if (threadIds.has(pf.id)) continue
    const fs = scoreSearch(q, pf.name || '', [pf.id])
    if (!fs) continue
    match.areaIds.add(pf.regionId || pf.area)
    match.activeContIds.add(pf.continent)
    const where = regionChain(atlas, pf.regionId || pf.area).map(r => r.name).join(' › ') || contNames.get(pf.continent) || ''
    all.push({
      key: `fiber:${pf.id}`,
      title: pf.name || pf.id,
      meta: [pf.isDirectory ? 'Hall' : 'Fiber', where].filter(Boolean).join(' · '),
      badge: pf.isDirectory ? 'Hall' : 'Fiber',
      tone: 'fiber',
      score: fs - 1,
      target: { kind: 'fiber', id: pf.id, name: pf.name || pf.id, status: pf.status, district: pf.regionId || pf.area },
    })
  }

  const seen = new Set<string>()
  const unique = all.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).filter(r => !seen.has(r.key) && Boolean(seen.add(r.key)))
  match.total = unique.length
  match.results = unique.slice(0, limit)
  return match
}
