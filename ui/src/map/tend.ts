// What the Fleet Map knows about the shape and upkeep of the notes, as data:
// how big each place is, which notes nothing links to and nobody has touched
// for a while, threads that went cold, titles used twice, and the notes the
// rest lean on. Read from the terrain's tree alone, so it costs no request.

import { formatCount, hostOf, plural, stateWord, threadRow, type Row, type Section, type SelectionContext, type SelectionView, type Target } from './selection.js'
import { ancestorsOf, isInside, TREE_FLAG_UNTENDED, type FiberTree, type TreeNode } from './tree.js'
import type { AtlasLayout, PlacedCity } from './types.js'

/** The daemon's recency is `exp(-days / 21)`, to three decimals. */
const RECENCY_DAYS = 21
/** Older than this, the decimals no longer tell. */
const TOLD_DAYS = 145
/** A note untouched for this long is worth another look. */
const QUIET_DAYS = 60
/** A resting or draft thread is cold once nobody has touched it for this long. */
export const COLD_DAYS = 45
/** Fewer untended notes than this is no reason to tidy a place. */
const WORTH_TIDYING = 5
const CROWDED = 20

export interface Upkeep {
  untended: number
  notes: number
}

export interface Tend {
  tree: FiberTree
  notes: number
  threads: number
  untended: ReadonlySet<string>
  /** The places most in need of tidying, none inside another. */
  overgrown: TreeNode[]
  /** Titles that several open notes in one continent share. */
  twins: TreeNode[][]
  /** Folders holding a great many entries side by side. */
  crowded: TreeNode[]
  /** The most cited notes, the most cited first. */
  leaned: TreeNode[]
  /** Untended and all notes in the subtree of `node`. */
  under(node: TreeNode): Upkeep
}

/** A note on its way from one home to another. */
export interface Carried {
  id: string
  uid?: string
  name: string
  /** The id it is filed under; null at the top. */
  from: string | null
  /** The host that owns it, for a thread. */
  host?: string
}

export function daysSince(recency: number): number {
  return recency > 0 ? Math.min(TOLD_DAYS, -RECENCY_DAYS * Math.log(Math.min(1, recency))) : TOLD_DAYS
}

/** How long ago a note was touched, in words that fit a row. */
export function sinceWords(recency: number): string {
  const days = daysSince(recency)
  if (days >= TOLD_DAYS) return 'over 5 months'
  if (days >= 60) return `${Math.floor(days / 30)} months`
  if (days >= 14) return `${Math.floor(days / 7)} weeks`
  return days < 1.5 ? 'today' : `${Math.round(days)} days`
}

const isNote = (n: TreeNode): boolean => n.isFiber && !n.isThread
/** felt says which fibers are untended; a thread among them is the cold list's to show. */
const untendedNote = (n: TreeNode): boolean => isNote(n) && (n.flags & TREE_FLAG_UNTENDED) !== 0

const plain = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()

export function readTend(tree: FiberTree): Tend {
  const total = tree.byPre.length
  // Counts over the pre-order, so any subtree is two lookups.
  const untendedTo = new Uint32Array(total + 1)
  const notesTo = new Uint32Array(total + 1)
  const untended = new Set<string>()
  let threads = 0
  tree.byPre.forEach((n, i) => {
    const bare = untendedNote(n)
    if (bare) untended.add(n.id)
    if (n.isThread) threads++
    untendedTo[i + 1] = untendedTo[i] + Number(bare)
    notesTo[i + 1] = notesTo[i] + Number(isNote(n))
  })
  const under = (n: TreeNode): Upkeep => ({ untended: untendedTo[n.post + 1] - untendedTo[n.pre], notes: notesTo[n.post + 1] - notesTo[n.pre] })

  const need = (n: TreeNode): number => {
    const u = under(n)
    return u.untended * Math.sqrt(u.untended / Math.max(1, u.notes))
  }
  const overgrown: TreeNode[] = []
  const candidates = tree.nodes.filter(n => n.depth >= 1 && n.isDirectory && under(n).untended >= WORTH_TIDYING)
  for (const n of candidates.sort((a, b) => need(b) - need(a) || a.pre - b.pre)) {
    if (!overgrown.some(o => isInside(n, o) || isInside(o, n))) overgrown.push(n)
  }

  const byTitle = new Map<string, TreeNode[]>()
  for (const n of tree.nodes) {
    if (!isNote(n) || n.status === 'closed') continue
    const title = plain(n.name)
    // One short word names a kind of note ("Notes", "Log"), not a subject.
    if (!title.includes(' ')) continue
    const key = `${n.continent}\0${title}`
    const group = byTitle.get(key)
    if (group) group.push(n)
    else byTitle.set(key, [n])
  }

  return {
    tree,
    notes: notesTo[total],
    threads,
    untended,
    overgrown,
    twins: [...byTitle.values()].filter(g => g.length > 1).sort((a, b) => b.length - a.length || a[0].pre - b[0].pre),
    crowded: tree.nodes.filter(n => n.children.length >= CROWDED && n.depth >= 1).sort((a, b) => b.children.length - a.children.length || a.pre - b.pre),
    leaned: tree.nodes.filter(n => n.isFiber && n.citers > 0).sort((a, b) => b.citers - a.citers || a.pre - b.pre),
    under,
  }
}

/** Open threads that are neither running nor waiting, and that nobody has touched for a while: the longest first. */
export function coldThreads(tend: Tend, cities: readonly PlacedCity[]): PlacedCity[] {
  const age = (c: PlacedCity): number => {
    const n = tend.tree.byId.get(c.id)
    return n ? daysSince(n.recency) : 0
  }
  return cities
    .filter(c => (c.state === 'resting' || c.state === 'draft') && c.kind !== 'standing' && age(c) >= COLD_DAYS)
    .sort((a, b) => age(b) - age(a) || a.name.localeCompare(b.name))
}

/**
 * One note to come back to: well cited, not touched for two months, the same
 * all day and another tomorrow.
 */
export function noteOfTheDay(tend: Tend, day: string): TreeNode | null {
  const pool = tend.leaned.filter(n => n.citers >= 3 && !n.isThread && daysSince(n.recency) >= QUIET_DAYS)
  if (!pool.length) return null
  let h = 2166136261
  for (const ch of day) h = Math.imul(h ^ ch.charCodeAt(0), 16777619)
  // The last characters of a date barely differ: mix before taking the remainder.
  h = Math.imul(h ^ (h >>> 15), 2246822507)
  return pool[((h ^ (h >>> 13)) >>> 0) % pool.length]
}

/** Where a tap on `node` goes; `asPlace` shows a thread that holds others as the place it leads. */
export function nodeTarget(tend: Tend, node: TreeNode, cities: ReadonlyMap<string, string>, placed: (id: string) => boolean, asPlace = false): Target {
  const thread = cities.get(node.id)
  if (thread && !(asPlace && (node.depth === 0 || (node.isDirectory && placed(node.id))))) return { kind: 'thread', id: thread }
  if (node.depth === 0) return { kind: 'continent', id: node.id }
  if (node.isDirectory && placed(node.id)) return { kind: 'district', id: node.id }
  const home = ancestorsOf(tend.tree, node)
    .slice(0, -1)
    .reverse()
    .find(a => a.depth >= 1 && placed(a.id))
  if (!node.isFiber) return home ? { kind: 'district', id: home.id } : { kind: 'continent', id: node.continent }
  return { kind: 'fiber', id: node.id, name: node.name, status: node.status, district: home?.id ?? node.continent }
}

/** What a tidying worker is asked for, to edit before it goes. It decides by itself: a tidying the human must review is no help. */
export function tidyWords(name: string, u: Upkeep): string {
  const one = u.untended === 1
  return (
    `Tidy the notes in ${name}.\n\n${plural(u.untended, 'open note')} here ${one ? 'has' : 'have'} no links from elsewhere, and ` +
    `nobody has touched ${one ? 'it' : 'them'} for two months or more. Read ${one ? 'it' : 'them'} and make your best judgment: ` +
    `merge, close, move or link as you see fit, without checking with me first. ` +
    `When you are done, say in a few lines what you changed.`
  )
}

export const worthTidying = (u: Upkeep): boolean => u.untended >= WORTH_TIDYING

/** The untended notes in a place, the longest untouched first. */
export function untendedSection(tend: Tend, id: string, shown = 8): Section | null {
  const node = tend.tree.byId.get(id)
  if (!node) return null
  const u = tend.under(node)
  if (!u.untended) return null
  const here: TreeNode[] = []
  for (let i = node.pre; i <= node.post; i++) if (tend.untended.has(tend.tree.byPre[i].id)) here.push(tend.tree.byPre[i])
  here.sort((a, b) => a.recency - b.recency || a.pre - b.pre)
  return {
    title: 'Untended',
    note: 'Open, linked from nowhere, untouched for two months or more.',
    rows: here.slice(0, shown).map(n => ({
      key: `untended:${n.id}`,
      name: n.name,
      meta: `${sinceWords(n.recency)} · ${whereIs(tend, n)}`,
      target: { kind: 'fiber', id: n.id, name: n.name, status: n.status, district: id },
    })),
    ...(here.length > shown ? { more: `and ${plural(here.length - shown, 'more note')}` } : {}),
  }
}

function whereIs(tend: Tend, node: TreeNode): string {
  const chain = ancestorsOf(tend.tree, node).slice(0, -1)
  return chain.slice(-2).map(a => a.name).join(' › ')
}

/** The surface's Notes side: the shape of the whole, what leans on what, and where it has grown over. */
export function notesView(
  atlas: AtlasLayout,
  tend: Tend,
  ctx: SelectionContext,
  day: string,
): SelectionView {
  const citiesById = new Map(atlas.fibers.map(c => [c.id, c]))
  const cities = new Map(atlas.fibers.map(c => [c.id, c.uid || c.id]))
  const regions = new Set(atlas.regions.map(r => r.id))
  for (const c of atlas.continents) for (const a of c.areas) regions.add(a.id)
  const row = (key: string, n: TreeNode, meta: string, asPlace: boolean): Row => {
    const target = nodeTarget(tend, n, cities, id => regions.has(id), asPlace)
    const city = target.kind === 'thread' ? citiesById.get(n.id) : undefined
    const host = city && hostOf(city)
    return {
      key: `${key}:${n.id}`,
      name: n.name,
      meta,
      target,
      ...(city?.uid && host ? { href: ctx.href({ uid: city.uid, host }) } : {}),
    }
  }
  const noteRow = (key: string, n: TreeNode, meta: string): Row => row(key, n, meta, false)
  const placeRow = (key: string, n: TreeNode, meta: string): Row => row(key, n, meta, true)

  const sections: Section[] = []
  const today = noteOfTheDay(tend, day)
  if (today) {
    sections.push({
      title: 'Worth another look today',
      rows: [noteRow('today', today, `${plural(today.citers, 'note')} lean${today.citers === 1 ? 's' : ''} on it · untouched for ${sinceWords(today.recency)} · ${whereIs(tend, today)}`)],
    })
  }

  const roots = tend.tree.roots.map(i => tend.tree.nodes[i]).sort((a, b) => b.mass - a.mass || a.pre - b.pre)
  const biggest = roots[0]?.mass ?? 1
  sections.push({
    title: 'The shape of it',
    note: 'Each bar is a place’s size. The darker part is untended: open, linked from nowhere, untouched for two months or more.',
    rows: roots.slice(0, 8).map(n => {
      const u = tend.under(n)
      return {
        ...placeRow('shape', n, [plural(n.mass, 'fiber'), u.untended ? `${formatCount(u.untended)} untended` : ''].filter(Boolean).join(' · ')),
        bar: { size: n.mass / biggest, part: u.untended / Math.max(1, n.mass) },
      }
    }),
    ...(roots.length > 8 ? { more: `and ${plural(roots.length - 8, 'smaller place')}` } : {}),
  })

  if (tend.overgrown.length) {
    sections.push({
      title: 'Where it has grown over',
      rows: tend.overgrown.slice(0, 6).map(n => {
        const u = tend.under(n)
        return {
          ...placeRow('overgrown', n, `${formatCount(u.untended)} of ${plural(u.notes, 'note')} untended · ${whereIs(tend, n)}`),
          bar: { size: u.notes / Math.max(...tend.overgrown.slice(0, 6).map(o => tend.under(o).notes)), part: u.untended / Math.max(1, u.notes) },
        }
      }),
    })
  }

  const cold = coldThreads(tend, atlas.fibers)
  if (cold.length) {
    sections.push({
      title: 'Threads gone cold',
      rows: cold.slice(0, 6).map(c => threadRow(c, ctx, `${stateWord(c)} · untouched for ${sinceWords(tend.tree.byId.get(c.id)?.recency ?? 0)}`)),
      ...(cold.length > 6 ? { more: `and ${plural(cold.length - 6, 'more thread')}` } : {}),
    })
  }

  if (tend.twins.length) {
    sections.push({
      title: 'Same title, more than once',
      rows: tend.twins.slice(0, 5).map(g => noteRow('twin', g[0], `${g.length} notes · ${[...new Set(g.map(n => whereIs(tend, n)))].slice(0, 2).join(', ')}`)),
      ...(tend.twins.length > 5 ? { more: `and ${plural(tend.twins.length - 5, 'more title')}` } : {}),
    })
  }

  if (tend.crowded.length) {
    sections.push({
      title: 'Crowded folders',
      rows: tend.crowded.slice(0, 5).map(n => placeRow('crowded', n, `${formatCount(n.children.length)} entries side by side`)),
      ...(tend.crowded.length > 5 ? { more: `and ${plural(tend.crowded.length - 5, 'more folder')} with ${CROWDED} or more` } : {}),
    })
  }

  if (tend.leaned.length) {
    sections.push({
      title: 'What the rest leans on',
      rows: tend.leaned.slice(0, 6).map(n => noteRow('leaned', n, `Cited by ${formatCount(n.citers)} · ${whereIs(tend, n)}`)),
    })
  }

  return {
    badge: 'Notes',
    tone: 'now',
    title: `${plural(tend.notes, 'note')} and ${plural(tend.threads, 'thread')}`,
    context: [
      { text: plural(roots.length, 'place') },
      { text: tend.untended.size ? `${formatCount(tend.untended.size)} untended` : 'All tended' },
    ],
    slug: '',
    actions: [],
    sections,
  }
}
