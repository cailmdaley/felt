// What the notes say they found, and where agents go between them, as data:
// the questions tried or left open at a place, all that was tried on one, the
// ways out of a place that agents walk, and what was found since a visit.
//
// The daemon gathers it from the notes themselves (`felt tried`, `felt asks`)
// and from the notes each session opened.

import { relativeAge } from '../sdk/civilDay.js'
import { plural, regionChain, threadKey, type Row, type Section, type SelectionView, type Target } from './selection.js'
import type { AtlasLayout, PlacedCity, PlacedPlainFiber, PlacedRegion } from './types.js'
import type { Look } from './ways.js'

export type Answered = 'yes' | 'partly' | 'no'

export interface Attempt {
  note: string
  what: string
  answered: Answered
  how?: string
  /** YYYY-MM-DD. */
  at?: string
}

export interface Question {
  /** Its own words, which are its address. */
  text: string
  /** What was tried, the oldest first. */
  tried: Attempt[]
  /** The notes that leave it open. */
  asks: string[]
}

/** What a note concludes, and when it was filed (ms). */
export interface Found {
  note: string
  at: number
  says: string
}

/** `GET /api/v1/map/findings`. */
export interface Findings {
  questions: Question[]
  found: Found[]
}

/**
 * One row of `GET /api/v1/map/steps?from=`: a note, the sessions that went
 * between it and the place, the same with recent weeks counting more, that
 * number for every step to the note from anywhere, and the last week walked.
 */
export type Step = [note: string, sessions: number, worn: number, known: number, week: number]

const WEEK_MS = 604_800_000
const WAYS_SHOWN = 10
const QUESTIONS_SHOWN = 8
const FOUND_SHOWN = 12

/** Finds what stands at an id: its thread, its note, its region. */
export class Homes {
  private readonly cities: Map<string, PlacedCity>
  private readonly notes: Map<string, PlacedPlainFiber>
  private readonly regions: Map<string, PlacedRegion>

  private readonly atlas: AtlasLayout

  constructor(atlas: AtlasLayout) {
    this.atlas = atlas
    this.cities = new Map(atlas.fibers.map(c => [c.id, c]))
    this.notes = new Map(atlas.plainFibers.map(f => [f.id, f]))
    this.regions = new Map(atlas.regions.map(r => [r.id, r]))
  }

  /** The smallest region a note lives in; its own, where it is one. */
  region(note: string): PlacedRegion | undefined {
    for (let id = note; id; id = id.slice(0, Math.max(0, id.lastIndexOf('/')))) {
      const at = this.regions.get(id) ?? this.regions.get((this.cities.get(id) ?? this.notes.get(id))?.regionId ?? '')
      if (at) return at
    }
    return undefined
  }
  name(note: string): string {
    return (this.cities.get(note) ?? this.notes.get(note) ?? this.regions.get(note))?.name ?? note.slice(note.lastIndexOf('/') + 1)
  }
  /** Where a tap on a note goes. */
  target(note: string): Target {
    const city = this.cities.get(note)
    if (city) return { kind: 'thread', id: threadKey(city) }
    return { kind: 'fiber', id: note, name: this.name(note), status: this.notes.get(note)?.status, district: this.region(note)?.id ?? note }
  }
  /** The places a region lies in, down to it. */
  path(region: PlacedRegion | undefined): string {
    return regionChain(this.atlas, region?.id, this.regions)
      .map(r => r.name)
      .join(' › ')
  }
}

const placeTarget = (at: PlacedRegion): Target => (at.depth ? { kind: 'district', id: at.id } : { kind: 'continent', id: at.id })
const within = (note: string, place: string): boolean => note === place || note.startsWith(`${place}/`)

// ── Questions ──

const got = (q: Question, a: Answered): number => q.tried.filter(t => t.answered === a).length
/** Any attempt that says yes answers a question, however many notes ask it. */
export const answered = (q: Question): boolean => got(q, 'yes') > 0

/** What became of a question, in a few words. */
export function standing(q: Question): string {
  const parts = [
    q.tried.length ? `${formatTried(q)}, ${answered(q) ? `${got(q, 'yes')} answered it` : got(q, 'partly') ? `${got(q, 'partly')} got part of the way` : 'none answered it'}` : 'Nobody has tried it',
    q.asks.length ? `left open by ${plural(q.asks.length, 'note')}` : '',
  ]
  return parts.filter(Boolean).join(' · ')
}
const formatTried = (q: Question): string => (q.tried.length === 1 ? 'Tried once' : `Tried ${q.tried.length} times`)

/** The questions a place tried or leaves open: those nobody has answered first, then those it worked on most. */
export function questionsAt(questions: readonly Question[], place: string): Question[] {
  return questions
    .map(q => ({ q, here: q.tried.filter(t => within(t.note, place)).length + q.asks.filter(n => within(n, place)).length }))
    .filter(({ here }) => here > 0)
    .sort((a, b) => Number(answered(a.q)) - Number(answered(b.q)) || b.here - a.here || a.q.text.localeCompare(b.q.text))
    .map(({ q }) => q)
}

const questionRow = (q: Question): Row => ({
  key: `question:${q.text}`,
  name: q.text,
  meta: standing(q),
  whole: true,
  target: { kind: 'question', id: q.text },
})

export function questionsSection(questions: readonly Question[], place: string): Section[] {
  const here = questionsAt(questions, place)
  if (!here.length) return []
  const rest = here.length - QUESTIONS_SHOWN
  return [{ title: 'Questions', rows: here.slice(0, QUESTIONS_SHOWN).map(questionRow), ...(rest > 0 ? { more: `and ${plural(rest, 'more question')}` } : {}) }]
}

/** The village a question belongs to: the region most of what was tried on it was filed in. */
export function villageOf(q: Question, homes: Homes): PlacedRegion | undefined {
  const count = new Map<PlacedRegion, number>()
  for (const note of q.tried.length ? q.tried.map(t => t.note) : q.asks) {
    const at = homes.region(note)
    if (at) count.set(at, (count.get(at) ?? 0) + 1)
  }
  return [...count].sort((a, b) => b[1] - a[1] || b[0].depth - a[0].depth)[0]?.[0]
}

/** How far up the mountain an attempt came, and how its way looks: gold where it led on, rust where it gave out. */
export function climbOf(t: Attempt, i: number, picked?: string): { share: number } & Look {
  // Those that failed stop at different heights only so that their ends can be told apart.
  const share = t.answered === 'yes' ? 1 : (t.answered === 'partly' ? 0.76 : 0.46) + 0.05 * (((i * 7) % 5) / 2 - 1)
  return {
    share,
    worn: 0.55,
    lit: !picked ? 0.62 : t.note === picked ? 1 : 0.25,
    hue: t.answered === 'yes' ? 0 : t.answered === 'partly' ? 0.4 : 1,
  }
}

const day = (at: string | undefined, now: number): string => {
  const ms = at ? Date.parse(`${at}T12:00`) : NaN
  if (!Number.isFinite(ms)) return ''
  const year = new Date(ms).getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' as const }
  return new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...year })
}

/** A question with all that was tried on it: what answered it first, and the latest first among those. */
export function questionView(q: Question, homes: Homes, now: number): SelectionView {
  const here: Target = { kind: 'question', id: q.text }
  const village = villageOf(q, homes)
  const over = (note: string): Target => ({
    kind: 'fiber',
    id: note,
    name: homes.name(note),
    district: homes.region(note)?.id ?? note,
    over: { name: 'the question', target: here },
  })
  const sections = (
    [
      ['yes', 'Answered it'],
      ['partly', 'Got part of the way'],
      ['no', 'Did not answer it'],
    ] as const
  ).flatMap(([kind, title]): Section[] => {
    const rows = q.tried
      .map((t, i): [Attempt, number] => [t, i])
      .filter(([t]) => t.answered === kind)
      .reverse()
      .map(([t, i]): Row => ({
        key: `tried:${i}`,
        name: t.what,
        mark: { text: String(i + 1), tone: t.answered },
        ...(t.how ? { quote: t.how } : {}),
        meta: [day(t.at, now), homes.name(t.note)].filter(Boolean).join(' · '),
        whole: true,
        target: over(t.note),
      }))
    return rows.length ? [{ title, rows }] : []
  })
  if (q.asks.length) {
    sections.push({
      title: 'Left open by',
      rows: q.asks.map(note => ({ key: `asks:${note}`, name: homes.name(note), meta: homes.path(homes.region(note)), target: over(note) })),
    })
  }
  return {
    badge: 'Question',
    tone: 'question',
    title: q.text,
    context: [{ text: standing(q) }],
    slug: '',
    actions: [
      ...(village ? [{ kind: 'back' as const, label: `← ${village.name}`, target: placeTarget(village) }] : []),
      { kind: 'start', label: 'Try something on it' },
    ],
    sections,
  }
}

/** What the agent who takes a question up is told besides the human's words. */
export function questionPrompt(words: string, q: Question): string {
  const tried = q.tried.slice(-12).map(t => `${t.what} (${t.answered})`)
  return `${words}\n\n(This is about a question on the Fleet Map: “${q.text}” ${tried.length ? `Tried lately: ${tried.join('; ')}. ` : ''}\`felt questions "${q.text.replace(/["`$\\]/g, '')}"\` has all of it. File what you try with \`felt tried\`.)`
}

// ── Ways out of a place ──

/** A village agents go to from a place, or a single note where that lies in the same village. */
export interface Way {
  name: string
  where: string
  target: Target
  /** The note there that was opened most, where its path ends. */
  note: string
  sessions: number
  worn: number
  week: number
}

/**
 * Where the steps from `place` lead, by village. A note everyone opens from
 * everywhere says little about this place, so a way counts for the share of
 * its village's own traffic that comes from here as well as for its wear.
 */
export function waysOut(steps: readonly Step[], place: string, homes: Homes): Way[] {
  const by = new Map<string, Way & { known: number; most: number }>()
  for (const [note, sessions, worn, known, week] of steps) {
    const region = homes.region(note)
    if (!region) continue
    // Inside the place's own village the notes stand for themselves.
    const single = within(place, region.id)
    const key = single ? note : region.id
    const way = by.get(key)
    if (!way) {
      const target = single ? homes.target(note) : placeTarget(region)
      const where = homes.path(single ? region : homes.region(region.parentId ?? ''))
      by.set(key, { name: single ? homes.name(note) : region.name, where, target, note, sessions, worn, week, known, most: worn })
      continue
    }
    if (worn > way.most) [way.note, way.most] = [note, worn]
    way.sessions += sessions
    way.worn += worn
    way.known += known
    way.week = Math.max(way.week, week)
  }
  const belongs = (w: { worn: number; known: number }): number => (w.worn * w.worn) / Math.max(w.known, 1e-6)
  return [...by.values()]
    .filter(w => w.sessions > 1)
    .sort((a, b) => belongs(b) - belongs(a) || a.name.localeCompare(b.name))
    .slice(0, WAYS_SHOWN)
    .sort((a, b) => b.worn - a.worn)
}

export function waysSection(ways: readonly Way[], now: number): Section[] {
  if (!ways.length) return []
  const thisWeek = Math.floor(now / WEEK_MS)
  const last = (week: number): string => (week >= thisWeek ? 'this week' : week === thisWeek - 1 ? 'last week' : `${thisWeek - week} weeks ago`)
  return [
    {
      title: 'Where agents go from here',
      rows: ways.map(w => ({ key: `way:${w.note}`, name: w.name, meta: [w.where, `${plural(w.sessions, 'step')}, ${last(w.week)}`].filter(Boolean).join(' · '), target: w.target })),
    },
  ]
}

// ── Found since a visit ──

export function foundSince(found: readonly Found[], since: number | undefined): Found[] {
  return since === undefined ? [] : found.filter(f => f.at > since)
}

export function foundSection(found: readonly Found[], homes: Homes, now: number): Section[] {
  if (!found.length) return []
  const rest = found.length - FOUND_SHOWN
  return [
    {
      title: 'Found since you looked',
      rows: found.slice(0, FOUND_SHOWN).map(f => ({
        key: `found:${f.note}`,
        name: homes.name(f.note),
        quote: f.says,
        meta: [homes.region(f.note)?.name, relativeAge(f.at, now, { short: true })].filter(Boolean).join(' · '),
        target: homes.target(f.note),
      })),
      ...(rest > 0 ? { more: `and ${plural(rest, 'more finding')}, each a star on the map` } : {}),
    },
  ]
}
