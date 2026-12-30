// What the notes say they found, and where agents go between them, as data:
// the questions still open at a place, the ways out of it that agents walk, and
// what was found since a visit.
//
// The daemon gathers it from the notes themselves (`felt tried`, `felt asks`)
// and from the notes each session opened.

import { relativeAge } from '../sdk/civilDay.js'
import { hostOf, plural, regionChain, threadKey, type Section, type SelectionContext, type Target } from './selection.js'
import type { AtlasLayout, PlacedCity, PlacedPlainFiber, PlacedRegion } from './types.js'

/** A question that notes leave open and nobody has answered. */
export interface Question {
  text: string
  /** The notes that ask it. */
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
const QUESTIONS_SHOWN = 5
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
  /** A thread note's page URL, when it has a live address. */
  href(note: string, link?: SelectionContext['href']): string | undefined {
    const city = this.cities.get(note)
    const host = city && hostOf(city)
    return city?.uid && host && link ? link({ uid: city.uid, host }) : undefined
  }
  /** The places a region lies in, down to it. */
  path(region: PlacedRegion | undefined): string[] {
    return regionChain(this.atlas, region?.id, this.regions).map(r => r.name)
  }
}

const placeTarget = (at: PlacedRegion): Target => (at.depth ? { kind: 'district', id: at.id } : { kind: 'continent', id: at.id })
const within = (note: string, place: string): boolean => note === place || note.startsWith(`${place}/`)

// ── Questions ──

/** What the notes of a place ask and nobody has answered; a row opens the note that asks. */
export function openSection(questions: readonly Question[], place: string, homes: Homes, href?: SelectionContext['href']): Section[] {
  const here = questions.flatMap(({ text, asks }) => {
    const note = asks.find(n => within(n, place))
    return note === undefined ? [] : [{ text, note }]
  })
  if (!here.length) return []
  const rest = here.length - QUESTIONS_SHOWN
  return [
    {
      title: 'Still open here',
      rows: here.slice(0, QUESTIONS_SHOWN).map(({ text, note }) => {
        const link = homes.href(note, href)
        return { key: `open:${text}`, name: text, meta: homes.name(note), target: homes.target(note), ...(link ? { href: link } : {}) }
      }),
      ...(rest > 0 ? { more: `and ${rest} more` } : {}),
    },
  ]
}

// ── Ways out of a place ──

/** A village agents go to from a place, or a single note where that lies in the same village. */
export interface Way {
  name: string
  /** The places it lies in, from the largest down. */
  where: readonly string[]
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

/** The panel's row of a way. */
export const wayKey = (w: Way): string => `way:${w.note}`

export function waysSection(ways: readonly Way[], now: number, homes?: Homes, href?: SelectionContext['href']): Section[] {
  if (!ways.length) return []
  const thisWeek = Math.floor(now / WEEK_MS)
  const last = (week: number): string => (week >= thisWeek ? 'this week' : week === thisWeek - 1 ? 'last week' : `${thisWeek - week} weeks ago`)
  return [
    {
      title: 'Where agents go from here',
      rows: ways.map(w => {
        const link = w.target.kind === 'thread' ? homes?.href(w.note, href) : undefined
        return {
          key: wayKey(w),
          name: w.name,
          meta: [w.where.join(' › '), `${plural(w.sessions, 'step')}, ${last(w.week)}`].filter(Boolean).join(' · '),
          target: w.target,
          ...(link ? { href: link } : {}),
        }
      }),
    },
  ]
}

// ── Found since a visit ──

export function foundSince(found: readonly Found[], since: number | undefined): Found[] {
  return since === undefined ? [] : found.filter(f => f.at > since)
}

export function foundSection(found: readonly Found[], homes: Homes, now: number, href?: SelectionContext['href']): Section[] {
  if (!found.length) return []
  const rest = found.length - FOUND_SHOWN
  return [
    {
      title: 'Found since you looked',
      rows: found.slice(0, FOUND_SHOWN).map(f => {
        const link = homes.href(f.note, href)
        return {
          key: `found:${f.note}`,
          name: homes.name(f.note),
          quote: f.says,
          meta: [homes.region(f.note)?.name, relativeAge(f.at, now, { short: true })].filter(Boolean).join(' · '),
          target: homes.target(f.note),
          ...(link ? { href: link } : {}),
        }
      }),
      ...(rest > 0 ? { more: `and ${plural(rest, 'more finding')}, each a star on the map` } : {}),
    },
  ]
}
