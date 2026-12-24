// Searching the Fleet Map by name: threads, plain fibers, districts and
// continents, ranked by how well the query matches each one's name, with the
// match's place in words.

import { formatCount, stateWord, threadKey, type Target } from './selection.js'
import { standing, type Question } from './findings.js'
import type { AtlasLayout, PlacedCity } from './types.js'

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

interface StaticEntry {
  kind: 'continent' | 'district' | 'fiber'
  key: string
  title: string
  nameLower: string
  nameWords: readonly string[]
  otherLower: readonly string[]
  badge: string
  tone: string
  scoreOffset: number
  contId: string
  areaId?: string
  target: Target
  formatMeta(): string
}

interface ThreadEntry {
  key: string
  city: PlacedCity
  nameLower: string
  nameWords: readonly string[]
  idLower: string
  where: string
}

export interface SearchIndex {
  readonly continentsSorted: readonly SearchResult[]
  readonly staticEntries: readonly StaticEntry[]
  readonly threads: readonly ThreadEntry[]
}

const STATE_TIE: Record<string, number> = { ask: 0.5, review: 0.4, working: 0.3, resting: 0.2 }
const WORD_SPLIT = /[\s/_-]+/

const indexCache = new WeakMap<AtlasLayout, SearchIndex>()

/** The names on this atlas changed: the next search reads them afresh. */
export function forgetIndex(atlas: AtlasLayout): void {
  indexCache.delete(atlas)
}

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
  if (text.split(WORD_SPLIT).some(word => word.startsWith(query))) return 80
  if (text.includes(query)) return 70
  const words = query.split(/\s+/).filter(Boolean)
  if (words.length > 1 && words.every(w => text.includes(w))) return 60
  return other.some(o => o?.toLowerCase().includes(query)) ? 40 : 0
}

function scoreIndexed(
  query: string,
  queryWords: readonly string[],
  nameLower: string,
  nameWords: readonly string[],
  otherLower: readonly string[],
): number {
  if (nameLower === query) return 100
  if (nameLower.startsWith(query)) return 90
  for (let i = 0; i < nameWords.length; i++) {
    if (nameWords[i].startsWith(query)) return 80
  }
  if (nameLower.includes(query)) return 70
  if (queryWords.length > 1) {
    let all = true
    for (let i = 0; i < queryWords.length; i++) {
      if (!nameLower.includes(queryWords[i])) {
        all = false
        break
      }
    }
    if (all) return 60
  }
  for (let i = 0; i < otherLower.length; i++) {
    if (otherLower[i].includes(query)) return 40
  }
  return 0
}

function plural(n: number, one: string): string {
  return `${formatCount(n)} ${one}${n === 1 ? '' : 's'}`
}

function continentMeta(c: AtlasLayout['continents'][number]): string {
  return [plural(c.total, 'fiber'), c.cities ? plural(c.cities, 'thread') : ''].filter(Boolean).join(' · ')
}

/** Build the per-atlas search index once so each keystroke scans pre-tokenized entries in O(N). */
export function buildSearchIndex(atlas: AtlasLayout): SearchIndex {
  const contById = new Map(atlas.continents.map(c => [c.id, c]))
  const regionById = new Map((atlas.regions || []).map(r => [r.id, r]))
  const regionPath = new Map<string, string>()
  const pathOf = (id: string | null | undefined): string => {
    if (!id) return ''
    const cached = regionPath.get(id)
    if (cached !== undefined) return cached
    const reg = regionById.get(id)
    if (!reg) return ''
    const parentPath = pathOf(reg.parentId)
    const full = parentPath ? `${parentPath} › ${reg.name}` : reg.name
    regionPath.set(id, full)
    return full
  }

  const areaNameByCont = new Map<string, Map<string, string>>()
  for (const c of atlas.continents) {
    const m = new Map<string, string>()
    for (const a of c.areas) m.set(a.id, a.name)
    areaNameByCont.set(c.id, m)
  }

  const continentsSorted: SearchResult[] = [...atlas.continents]
    .sort((a, b) => b.total - a.total)
    .map(c => ({
      key: `continent:${c.id}`,
      title: c.name,
      meta: continentMeta(c),
      badge: 'Continent',
      tone: 'continent',
      score: 0,
      target: { kind: 'continent', id: c.id },
    }))

  const seenKeys = new Set<string>()
  const staticEntries: StaticEntry[] = []

  for (const c of atlas.continents) {
    const key = `continent:${c.id}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const nameLower = c.name.toLowerCase()
    staticEntries.push({
      kind: 'continent',
      key,
      title: c.name,
      nameLower,
      nameWords: nameLower.split(WORD_SPLIT),
      otherLower: [c.id.toLowerCase()],
      badge: 'Continent',
      tone: 'continent',
      scoreOffset: 0,
      contId: c.id,
      target: { kind: 'continent', id: c.id },
      formatMeta: () => continentMeta(c),
    })
  }

  const threadIds = new Set<string>()
  const threads: ThreadEntry[] = []
  for (const city of atlas.fibers) {
    threadIds.add(city.id)
    const key = `thread:${threadKey(city)}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const cont = contById.get(city.continent)
    const areaName = areaNameByCont.get(city.continent)?.get(city.area)
    const where =
      cont && areaName !== undefined
        ? city.area === cont.id
          ? cont.name
          : `${cont.name} › ${areaName}`
        : (cont?.name ?? '')
    const nameLower = city.name.toLowerCase()
    threads.push({
      key,
      city,
      nameLower,
      nameWords: nameLower.split(WORD_SPLIT),
      idLower: city.id.toLowerCase(),
      where,
    })
  }

  const seenRegionIds = new Set<string>()

  for (const c of atlas.continents) {
    for (const area of c.areas) {
      if (area.id !== c.id) {
        seenRegionIds.add(area.id)
        const key = `district:${area.id}`
        if (!seenKeys.has(key)) {
          seenKeys.add(key)
          const nameLower = area.name.toLowerCase()
          staticEntries.push({
            kind: 'district',
            key,
            title: area.name,
            nameLower,
            nameWords: nameLower.split(WORD_SPLIT),
            otherLower: [area.id.toLowerCase()],
            badge: 'Country',
            tone: 'district',
            scoreOffset: 0,
            contId: c.id,
            areaId: area.id,
            target: { kind: 'district', id: area.id },
            formatMeta: () => `${c.name} · ${plural(area.mass, 'fiber')}`,
          })
        }
      }
    }
  }

  for (const reg of atlas.regions || []) {
    if (reg.depth < 2 || seenRegionIds.has(reg.id)) continue
    seenRegionIds.add(reg.id)
    const key = `district:${reg.id}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const nameLower = reg.name.toLowerCase()
    staticEntries.push({
      kind: 'district',
      key,
      title: reg.name,
      nameLower,
      nameWords: nameLower.split(WORD_SPLIT),
      otherLower: [reg.id.toLowerCase()],
      badge: reg.depth === 2 ? 'County' : 'Estate',
      tone: 'district',
      scoreOffset: 0,
      contId: reg.continent,
      areaId: reg.id,
      target: { kind: 'district', id: reg.id },
      formatMeta: () => [pathOf(reg.parentId), plural(reg.mass, 'fiber')].filter(Boolean).join(' · '),
    })
  }

  // Index `plainFibers` before `area.fiberItems` so Hall badges and deep region paths win dedup.
  for (const pf of atlas.plainFibers || []) {
    if (threadIds.has(pf.id)) continue
    const key = `fiber:${pf.id}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    const rawName = pf.name || ''
    const nameLower = rawName.toLowerCase()
    const title = rawName || pf.id
    const district = pf.regionId || pf.area
    const badge = pf.isDirectory ? 'Hall' : 'Fiber'
    staticEntries.push({
      kind: 'fiber',
      key,
      title,
      nameLower,
      nameWords: nameLower.split(WORD_SPLIT),
      otherLower: [pf.id.toLowerCase()],
      badge,
      tone: 'fiber',
      scoreOffset: -1,
      contId: pf.continent,
      areaId: district,
      target: { kind: 'fiber', id: pf.id, name: title, status: pf.status, district },
      formatMeta: () => {
        const where = pathOf(district) || contById.get(pf.continent)?.name || ''
        return [badge, where].filter(Boolean).join(' · ')
      },
    })
  }

  for (const c of atlas.continents) {
    for (const area of c.areas) {
      for (const item of area.fiberItems || []) {
        if (threadIds.has(item.id)) continue
        const key = `fiber:${item.id}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)
        const rawName = item.name || ''
        const nameLower = rawName.toLowerCase()
        const title = rawName || item.id
        staticEntries.push({
          kind: 'fiber',
          key,
          title,
          nameLower,
          nameWords: nameLower.split(WORD_SPLIT),
          otherLower: [item.id.toLowerCase()],
          badge: 'Fiber',
          tone: 'fiber',
          scoreOffset: -1,
          contId: c.id,
          areaId: area.id,
          target: { kind: 'fiber', id: item.id, name: title, status: item.status, district: area.id },
          formatMeta: () => `Fiber · ${c.name} › ${area.name}`,
        })
      }
    }
  }

  return { continentsSorted, staticEntries, threads }
}

function getSearchIndex(atlas: AtlasLayout): SearchIndex {
  let idx = indexCache.get(atlas)
  if (!idx) {
    idx = buildSearchIndex(atlas)
    indexCache.set(atlas, idx)
  }
  return idx
}

interface Candidate {
  score: number
  title: string
  build(): SearchResult
}

function beats(score: number, title: string, other: Candidate): boolean {
  if (score !== other.score) return score > other.score
  return title.localeCompare(other.title) < 0
}

/** Everything in `atlas` whose name matches `q`, and every one of `questions` whose words do, best first; with no query, the continents by size. */
export function searchAtlas(atlas: AtlasLayout, q: string, limit = 9, questions: readonly Question[] = []): SearchMatch {
  const match: SearchMatch = { results: [], total: 0, contIds: new Set(), areaIds: new Set(), cityIds: new Set(), activeContIds: new Set() }
  const idx = getSearchIndex(atlas)
  const query = q.trim().toLowerCase()

  if (!query) {
    match.results = idx.continentsSorted.slice(0, limit)
    match.total = match.results.length
    return match
  }

  const queryWords = query.split(/\s+/).filter(Boolean)
  const useTopK = limit > 0 && limit <= 64
  const top: Candidate[] = []

  const pushCandidate = (score: number, title: string, build: () => SearchResult): void => {
    match.total++
    if (limit <= 0) return
    if (!useTopK) {
      top.push({ score, title, build })
      return
    }
    if (top.length === limit && !beats(score, title, top[limit - 1])) return
    const cand: Candidate = { score, title, build }
    let pos = top.length
    while (pos > 0 && beats(score, title, top[pos - 1])) pos--
    top.splice(pos, 0, cand)
    if (top.length > limit) top.pop()
  }

  for (let i = 0; i < idx.staticEntries.length; i++) {
    const e = idx.staticEntries[i]
    const raw = scoreIndexed(query, queryWords, e.nameLower, e.nameWords, e.otherLower)
    if (!raw) continue
    if (e.kind === 'continent') {
      match.contIds.add(e.contId)
    } else if (e.areaId) {
      match.areaIds.add(e.areaId)
    }
    match.activeContIds.add(e.contId)
    const score = raw + e.scoreOffset
    pushCandidate(score, e.title, () => ({
      key: e.key,
      title: e.title,
      meta: e.formatMeta(),
      badge: e.badge,
      tone: e.tone,
      score,
      target: e.target,
    }))
  }

  for (let i = 0; i < idx.threads.length; i++) {
    const t = idx.threads[i]
    const city = t.city
    const host = city.origin || city.host
    const other: string[] = [t.idLower]
    if (host) other.push(host.toLowerCase())
    if (city.channel) other.push(city.channel.toLowerCase())
    const raw = scoreIndexed(query, queryWords, t.nameLower, t.nameWords, other)
    if (!raw) continue
    match.cityIds.add(city.id)
    match.activeContIds.add(city.continent)
    const score = raw + (STATE_TIE[city.state] ?? 0)
    pushCandidate(score, city.name, () => ({
      key: t.key,
      title: city.name,
      meta: [t.where, host].filter(Boolean).join(' · '),
      badge: stateWord(city),
      tone: city.state,
      score,
      target: { kind: 'thread', id: threadKey(city) },
    }))
  }

  for (const question of questions) {
    const score = scoreSearch(query, question.text)
    if (!score) continue
    pushCandidate(score, question.text, () => ({
      key: `question:${question.text}`,
      title: question.text,
      meta: standing(question),
      badge: 'Question',
      tone: 'question',
      score,
      target: { kind: 'question', id: question.text },
    }))
  }

  if (!useTopK) {
    top.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title))
    match.results = top.slice(0, limit).map(c => c.build())
  } else {
    match.results = top.map(c => c.build())
  }
  return match
}
