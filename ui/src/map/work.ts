// What the Fleet Map says about work under way, as data: who is waiting on
// the human, who is running, what changed while they were away, and where new
// work started from a place on the map would run and be filed.

import { relativeAge } from '../sdk/civilDay.js'
import {
  districtOf,
  hostOf,
  plural,
  stateWord,
  threadKey,
  threadRow,
  type Row,
  type Section,
  type SelectionContext,
  type SelectionView,
  type Target,
} from './selection.js'
import type { AtlasLayout, CityInput, PlacedCity } from './types.js'

/** Work asked for from the map, until the constitution its agent files is on the map. */
export interface StartedWork {
  /** The first line of what was asked. */
  name: string
  at: number
  host: string
  /** Where on the map it was asked for. */
  place?: { name: string; target: Target }
}

/** The threads as they stood when the human last looked away. */
export interface Visit {
  at: number
  /** Every open thread's state, by {@link threadKey}. */
  states: Record<string, string>
}

export interface Change {
  city: PlacedCity
  word: string
}

const FINISHED_SHOWN = 6
const RUNNING_SHOWN = 24
const CHANGES_SHOWN = 12

/** Threads whose worker is waiting on the human, the longest wait first; a wait of unknown length last. */
export function needsYou(cities: readonly PlacedCity[]): PlacedCity[] {
  return cities
    .filter(c => c.state === 'ask')
    .sort((a, b) => (a.askAt ?? a.phaseSince ?? Infinity) - (b.askAt ?? b.phaseSince ?? Infinity) || a.name.localeCompare(b.name))
}

/** The thread to look at after `key` among those waiting: the next one down, round to the first; null when none but it waits. */
export function nextNeed(cities: readonly PlacedCity[], key?: string): PlacedCity | null {
  const waiting = needsYou(cities)
  if (!key) return waiting[0] ?? null
  const at = waiting.findIndex(c => threadKey(c) === key)
  const next = waiting[(at + 1) % waiting.length]
  return next && threadKey(next) !== key ? next : null
}

/** What a waiting thread is waiting for, in its own words where it gave any. */
export function needWords(city: Pick<PlacedCity, 'askText' | 'phase' | 'turn' | 'outcome'>): string {
  if (city.askText) return city.askText
  if (city.phase === 'attention') return 'Stopped at a prompt in its terminal. Open the thread to answer it.'
  return city.outcome || (city.turn === 'blocked' ? 'Blocked, and gave no reason.' : 'Waiting on you.')
}

/** What a thread's worker says it is working out, structured for a card or dock. */
export interface ThinkingNote {
  text: string
  unsure?: string
  age: string
}

/** What a thread's worker says it is working out, with how long ago it said so. */
export function thinkingNote({ thinking }: Pick<PlacedCity, 'thinking'>, now: number): ThinkingNote | null {
  if (!thinking) return null
  return {
    text: thinking.text,
    ...(thinking.unsure ? { unsure: thinking.unsure } : {}),
    age: relativeAge(thinking.at, now),
  }
}

/** What goes to a worker with words written under its light, so that its answer comes back there. */
export const toLight = (words: string): string =>
  `${words}\n\n(Written under your light on the Fleet Map, in answer to what you are thinking. Answer there, in a sentence or two of plain words: \`shuttle thinking "<your answer>"\`. Then go on.)`

export function visitOf(cities: readonly CityInput[], at: number): Visit {
  const states: Record<string, string> = {}
  for (const c of cities) if (c.state !== 'closed') states[c.uid || c.id] = String(c.state)
  return { at, states }
}

/**
 * What happened to threads since `visit`: finished, tempered or discarded,
 * started, gone to rest. One that asks is left out, being listed as a need.
 */
export function changesSince(cities: readonly PlacedCity[], visit: Visit | null): Change[] {
  if (!visit) return []
  const out: Array<Change & { rank: number }> = []
  for (const city of cities) {
    const was = visit.states[threadKey(city)]
    if (city.state === was || city.state === 'ask') continue
    if (was === undefined) {
      if (city.state === 'closed') continue
      if (city.state === 'review') {
        out.push({ city, word: 'Finished', rank: 0 })
        continue
      }
      const born = city.createdAt ? Date.parse(city.createdAt) : NaN
      out.push({ city, word: born > visit.at ? 'New' : 'Picked up again', rank: 1 })
    } else if (city.state === 'review') out.push({ city, word: 'Finished', rank: 0 })
    else if (city.state === 'closed') out.push({ city, word: stateWord(city), rank: 3 })
    else if (city.state === 'working') out.push({ city, word: was === 'ask' ? 'Working again' : 'Started', rank: 2 })
    else if (city.state === 'resting') out.push({ city, word: 'Went to rest', rank: 4 })
  }
  return out.sort((a, b) => a.rank - b.rank || a.city.name.localeCompare(b.city.name)).map(({ city, word }) => ({ city, word }))
}

function rowsOf<T>(items: readonly T[], shown: number, row: (item: T) => Row, one: string): Pick<Section, 'rows' | 'more'> {
  const rest = items.length - shown
  return { rows: items.slice(0, shown).map(row), ...(rest > 0 ? { more: `and ${plural(rest, `more ${one}`)}` } : {}) }
}

/** The surface with nothing selected: what needs the human, what is running, what changed. */
export function nowView(
  atlas: AtlasLayout,
  ctx: SelectionContext,
  { visit, started, now, found = [] }: { visit: Visit | null; started: readonly StartedWork[]; now: number; /** What the notes found since the visit. */ found?: readonly Section[] },
): SelectionView {
  const needs = needsYou(atlas.fibers)
  const running = atlas.fibers
    .filter(c => c.state === 'working')
    .sort((a, b) => Number(b.phase === 'working') - Number(a.phase === 'working') || (b.phaseSince ?? 0) - (a.phaseSince ?? 0) || a.name.localeCompare(b.name))
  const changes = changesSince(atlas.fibers, visit)
  const told = new Set(changes.map(c => threadKey(c.city)))
  const finished = atlas.fibers.filter(c => c.state === 'review' && !told.has(threadKey(c))).sort((a, b) => a.name.localeCompare(b.name))
  const place = (c: PlacedCity): string => districtOf(atlas, c)?.area.name ?? ''
  const meta = (...parts: Array<string | undefined>): string => parts.filter(Boolean).join(' · ')
  const since = (ms: number | undefined): string => (ms ? relativeAge(ms, now, { short: true }) : '')

  const sections: Section[] = []
  if (needs.length) {
    sections.push({
      title: 'Needs you',
      rows: needs.map(c => ({ ...threadRow(c, ctx, meta(place(c), hostOf(c), since(c.askAt ?? c.phaseSince))), quote: needWords(c) })),
    })
  }
  if (started.length) {
    sections.push({
      title: 'Just started',
      rows: started.map((s, i) => ({
        key: `started:${i}`,
        name: s.name,
        meta: meta(s.place?.name, s.host, since(s.at)),
        state: 'working',
        target: s.place?.target ?? { kind: 'now' },
      })),
    })
  }
  if (running.length) {
    sections.push({
      title: 'Running',
      ...rowsOf(
        running,
        RUNNING_SHOWN,
        c => ({ ...threadRow(c, ctx, meta(place(c), hostOf(c), c.phase === 'waiting' ? 'quiet' : '', since(c.phaseSince))), ...(c.thinking ? { quote: `${c.thinking.text} · ${relativeAge(c.thinking.at, now)}` } : {}) }),
        'thread',
      ),
    })
  }
  sections.push(...found)
  if (changes.length && visit) {
    sections.push({
      title: `Since you looked, ${relativeAge(visit.at, now)}`,
      ...rowsOf(changes, CHANGES_SHOWN, ({ city, word }) => threadRow(city, ctx, meta(word, place(city), hostOf(city))), 'change'),
    })
  }
  if (finished.length) {
    sections.push({
      title: 'Finished, to look at when you like',
      ...rowsOf(finished, FINISHED_SHOWN, c => threadRow(c, ctx, meta(place(c), hostOf(c))), 'thread'),
    })
  }

  return {
    badge: 'Now',
    tone: 'now',
    title: needs.length ? `${plural(needs.length, 'thread')} ${needs.length === 1 ? 'needs' : 'need'} you` : 'Nothing needs you',
    context: running.length ? [] : [{ text: 'Nothing running' }],
    slug: '',
    actions: [
      { kind: 'start', label: 'Start something new' },
      ...(needs.length ? [{ kind: 'next' as const, label: 'Take me there ›', primary: true }] : []),
    ],
    sections,
  }
}

/** Where work started from a place runs and is filed. */
export interface StartPlace {
  name: string
  id: string
  uid?: string
  target: Target
  host?: string
  projectDir?: string
}

function commonest(values: Iterable<string | undefined>): string | undefined {
  const counts = new Map<string, number>()
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1)
  let best: string | undefined
  for (const [v, n] of counts) if (!best || n > counts.get(best)!) best = v
  return best
}

/**
 * The host most of a place's threads run on, and the directory most of those
 * run in: open threads speak first, and only hosts that answer count.
 */
export function homeOf(
  threads: readonly CityInput[],
  origins?: Readonly<Record<string, { stale?: boolean }>>,
): { host?: string; projectDir?: string } {
  const up = (c: CityInput): boolean => {
    const host = c.origin || c.host
    if (!host) return false
    if (!origins) return true
    return Object.prototype.hasOwnProperty.call(origins, host) && !origins[host].stale
  }
  const live = threads.filter(up)
  const open = live.filter(c => c.state !== 'closed')
  const speaking = open.length ? open : live
  const host = commonest(speaking.map(c => c.origin || c.host))
  if (!host) return {}
  const projectDir = commonest(speaking.filter(c => (c.origin || c.host) === host).map(c => c.projectDir))
  return { host, ...(projectDir ? { projectDir } : {}) }
}

/** The capture prompt: the human's words as typed, then a line of the map's own naming the place to file under. */
export function startPrompt(words: string, place?: Pick<StartPlace, 'name' | 'id' | 'uid'>): string {
  if (!place) return words
  const uid = place.uid && place.uid !== place.id ? `, uid ${place.uid}` : ''
  return `${words}\n\n(From the Fleet Map: asked at “${place.name}”. File this constitution under the fiber \`${place.id}\`${uid}, and read what is there first.)`
}
