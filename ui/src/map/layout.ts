// Pure axial geometry for the whole-loom atlas. Three aperture-4 LOD tiers,
// one orientation: level-1 coarse cells dilate by 2 into level-2 fine tiles,
// and deep nested level-2 tiles dilate by 2 again into level-3 micro-hexes
// (determinant four per tier, zero rotation at every scale).
import {
  L3_CELL_AREA,
  buildLandDisk,
  continentLandCount,
  hashUid,
  partitionContinent,
  type LandCell,
  type PartitionNode,
  type SiblingLink,
} from './partition.js'
import { buildFiberTree, type FiberTree, type TreeNode } from './tree.js'
import type {
  AreaInput,
  AtlasLayout,
  Axial,
  BiomeId,
  CityInput,
  CoarseCell,
  FineTile,
  GraphLink,
  HeightMode,
  Isthmus,
  LandRoad,
  MapConfig,
  MapSeaEntry,
  MicroHex,
  PlacedArea,
  PlacedCity,
  PlacedContinent,
  PlacedPlainFiber,
  PlacedRegion,
  RiverRoute,
  SeaLane,
  SeaLanePoint,
  TerrainBundle,
  WorldXZ,
} from './types.js'

export const DIRECTIONS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [0, -1],
  [1, -1],
]
export const SUB_OFFSETS: readonly (readonly [number, number])[] = [
  [0, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
]
export const BIOME_IDS: readonly BiomeId[] = ['mediterranean', 'temperate', 'savanna', 'nordic']
export const RADIUS = 1.12

export const key = ({ q, r }: Axial): string => `${q},${r}`
export const distance = (a: Axial, b: Axial = { q: 0, r: 0 }): number =>
  Math.max(Math.abs(a.q - b.q), Math.abs(a.r - b.r), Math.abs(a.q + a.r - b.q - b.r))
export const nest = ({ q, r }: Axial, level = 1): Axial => ({
  q: q * 2 ** level,
  r: r * 2 ** level,
})
export const world = ({ q, r }: Axial, radius = RADIUS): WorldXZ => ({
  x: Math.sqrt(3) * radius * (q + r / 2),
  z: 1.5 * radius * r,
})

export function hash(s: string): number {
  let h = 2166136261
  const str = String(s)
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 16777619)
  }
  return (h >>> 0) / 4294967296
}

export function round({ q, r }: Axial): Axial {
  let x = Math.round(q)
  let z = Math.round(r)
  const y = Math.round(-q - r)
  const dx = Math.abs(x - q)
  const dz = Math.abs(z - r)
  const dy = Math.abs(y + q + r)
  if (dx > dy && dx > dz) x = -y - z
  else if (dy <= dz) z = -x - y
  return { q: x + 0, r: z + 0 }
}

/** The parent cell in the next-coarser aperture-4 tier: nearest dilated centre. */
export const parent = ({ q, r }: Axial): Axial => round({ q: q / 2, r: r / 2 })

/** The four exact child cells in the next-finer aperture-4 tier (parent(c) == p). */
export const children = (p: Axial): Axial[] => {
  const f = nest(p)
  return SUB_OFFSETS.map(([dq, dr]) => ({ q: f.q + dq, r: f.r + dr }))
}

export const unworld = ({ x, z }: WorldXZ, radius = RADIUS): Axial =>
  round({ q: ((Math.sqrt(3) / 3) * x - z / 3) / radius, r: ((2 / 3) * z) / radius })

export function disk(radius: number): Axial[] {
  const out: Axial[] = []
  for (let q = -radius; q <= radius; q++) {
    for (let r = -radius; r <= radius; r++) {
      if (distance({ q, r }) <= radius) out.push({ q, r })
    }
  }
  return out.sort(
    (a, b) =>
      distance(a) - distance(b) || Math.atan2(world(a).z, world(a).x) - Math.atan2(world(b).z, world(b).x),
  )
}

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i

function ulidMs(uid: string | undefined): number {
  if (!uid || !ULID_RE.test(uid)) return Infinity
  let n = 0
  const prefix = uid.slice(0, 10).toUpperCase()
  for (let i = 0; i < 10; i++) n = n * 32 + ALPHABET.indexOf(prefix[i])
  return n
}

export function birth(node: { uid?: string; id?: string; createdAt?: string; bornAt?: string }): number {
  const iso = node.bornAt || node.createdAt
  if (iso && !iso.startsWith('0001')) {
    const parsed = Date.parse(iso)
    if (Number.isFinite(parsed)) return parsed
  }
  return ulidMs(node.uid || node.id)
}

const cmpNum = (a: number, b: number): number => (a < b ? -1 : a > b ? 1 : 0)

function sortEldest<T extends { uid?: string; id: string; createdAt?: string }>(items: readonly T[]): T[] {
  if (items.length <= 1) return items.slice()
  const keyed = items.map(item => ({ item, b: birth(item), k: String(item.uid || item.id) }))
  keyed.sort((a, b) => cmpNum(a.b, b.b) || cmp(a.k, b.k))
  return keyed.map(x => x.item)
}
const add = (a: Axial, b: Axial): Axial => ({ q: a.q + b.q, r: a.r + b.r })
const sub = (a: Axial, b: Axial): Axial => ({ q: a.q - b.q, r: a.r - b.r })
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)
const pairKey = (a: string, b: string): string => [a, b].sort(cmp).join('↔')


/**
 * Minimum coarse distance between two continent centres: each continent's
 * core land stays within rc+1 of its centre, leaving a 3-coarse-cell channel
 * that either remains open ocean (>=2 fine sea hexes) or is bridged by a
 * plate-tectonic peninsula/isthmus when strongly linked within a supercontinent.
 */
const buffer = (a: { rc: number }, b: { rc: number }): number => a.rc + b.rc + 5

const BIOME_ALIASES: Record<string, BiomeId> = {
  mediterranean: 'mediterranean',
  science: 'mediterranean',
  temperate: 'temperate',
  'mill-ai': 'temperate',
  forest: 'temperate',
  savanna: 'savanna',
  'life-guild': 'savanna',
  autumn: 'savanna',
  nordic: 'nordic',
  boreal: 'nordic',
  taiga: 'nordic',
}

/** Map a sea/biome label (or fallback continent id) deterministically to one of the 4 biome palettes. */
export function normalizeBiome(label: string | undefined, fallbackKey: string): BiomeId {
  const norm = label?.trim().toLowerCase()
  if (norm && BIOME_ALIASES[norm]) return BIOME_ALIASES[norm]
  const seedKey = norm || fallbackKey
  return BIOME_IDS[Math.floor(hash(`biome:${seedKey}`) * BIOME_IDS.length) % BIOME_IDS.length]
}

interface ResolvedSeaInfo {
  sea: string | null
  biome: BiomeId
  anchor?: WorldXZ
}

function resolveSeaEntry(id: string, entry: MapSeaEntry | undefined): ResolvedSeaInfo {
  if (!entry) {
    return { sea: null, biome: normalizeBiome(undefined, id) }
  }
  if (typeof entry === 'string') {
    return { sea: entry, biome: normalizeBiome(entry, id) }
  }
  const sea = entry.sea ?? entry.biome ?? null
  const biome = normalizeBiome(entry.biome ?? entry.sea, id)
  const anchor =
    typeof entry.x === 'number' && Number.isFinite(entry.x) && typeof entry.z === 'number' && Number.isFinite(entry.z)
      ? { x: entry.x, z: entry.z }
      : undefined
  return { sea, biome, anchor }
}

/** Resolve a continent's biome from a continent lookup map or deterministic fallback hash. */
export function biomeOf(
  continentId: string | undefined,
  contMap?: ReadonlyMap<string, { biome?: BiomeId }>,
): BiomeId {
  if (!continentId) return 'mediterranean'
  const mapped = contMap?.get(continentId)?.biome
  if (mapped) return mapped
  return normalizeBiome(undefined, continentId)
}

interface WorkingContinent {
  id: string
  uid?: string
  bornAt?: string
  name: string
  kind: string
  shared?: boolean
  stores?: string[]
  total: number
  cities: number
  citedBy?: number
  maxDepth?: number
  topLevelBreadth: number
  decisionCount?: number
  recentRatio?: number
  lastUpdated?: string | null
  sea: string
  explicitSea: string | null
  biome: BiomeId
  anchor?: WorldXZ
  coarse: number
  rc: number
  q: number
  r: number
}

/** A link pull reaches half its strength at this many cross-project links. */
const LINK_HALF = 60
/** An unanchored continent's seed sits SEED_STEP·√(fibers of its elders + half its own) from the origin. */
const SEED_STEP = 0.6

// Deterministic regional-sea + domain-wikilink spring layout: continents
// organize by optional mapConfig sea anchors while domain wikilinks pull linked
// partners together. Every input enters continuously: a pull is w / (w +
// LINK_HALF), growing from zero with the first link; unanchored continents start
// at a radius set by the fibers of their elders and an angle hashed from their uid.
function placeProjects(projects: WorkingContinent[], links: GraphLink[]): Axial[] {
  const n = projects.length
  if (n === 0) return []
  const idx = new Map(projects.map((c, i) => [c.id, i]))
  const pull = new Float64Array(n * n)
  for (const l of links) {
    const ia = idx.get(l.a)
    const ib = idx.get(l.b)
    if (ia !== undefined && ib !== undefined) {
      const w = l.w / (l.w + LINK_HALF)
      pull[ia * n + ib] = w
      pull[ib * n + ia] = w
    }
  }
  const seed = new Map<string, WorldXZ>()
  let elders = 0
  for (const c of [...projects].sort((a, b) => cmpNum(birth(a), birth(b)) || cmp(a.uid || a.id, b.uid || b.id))) {
    const r = SEED_STEP * Math.sqrt(elders + c.total / 2)
    const a = 2 * Math.PI * hashUid(`continent:${c.uid || c.id}`)
    seed.set(c.id, { x: Math.cos(a) * r, z: Math.sin(a) * r })
    elders += c.total
  }
  const P = projects.map(c => ({ ...(c.anchor ?? seed.get(c.id)!) }))
  const rad = projects.map(c => Math.sqrt(c.coarse / Math.PI))
  const sameSeaOf = (i: number, j: number): boolean =>
    Boolean(projects[i].explicitSea && projects[i].explicitSea === projects[j].explicitSea)
  const want = (i: number, j: number): number =>
    (sameSeaOf(i, j) ? 1.08 : 1.32) * (rad[i] + rad[j] + 5)

  const fx = new Float64Array(n)
  const fz = new Float64Array(n)
  const stiff = new Float64Array(n)
  for (let it = 0; it < 1400; it++) {
    const cool = it < 1000 ? 1 : Math.max(0, (1400 - it) / 400)
    fx.fill(0)
    fz.fill(0)
    stiff.fill(0)
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const dx = P[j].x - P[i].x
        const dz = P[j].z - P[i].z
        const d = Math.hypot(dx, dz) || 1e-6
        const w = want(i, j)
        const ux = dx / d
        const uz = dz / d
        let f = 0
        let kst = 0
        if (d < w) {
          kst = 0.25 * cool
          f = -(w - d) * kst
        } else {
          const k = pull[i * n + j]
          const sameSea = sameSeaOf(i, j)
          const linkPull = sameSea ? Math.max(k, 0.25) : k * 0.35
          kst = 0.11 * linkPull * cool
          f = kst * (d - w) - (1 - linkPull) * Math.min(0.8, 10 / (d * d)) * cool
        }
        fx[i] += ux * f
        fz[i] += uz * f
        fx[j] -= ux * f
        fz[j] -= uz * f
        stiff[i] += kst
        stiff[j] += kst
      }
    }
    for (let i = 0; i < n; i++) {
      const anc = projects[i].anchor
      const kt = (anc ? 0.045 : 0.006) * cool
      const tx = anc ? (anc.x - P[i].x) * kt : -P[i].x * kt
      const tz = anc ? (anc.z - P[i].z) * kt : -P[i].z * kt
      // Bound each node's Jacobi step by 2·Σk_ij + k_tether so the iteration stays contractive on dense graphs.
      const step = 1 / Math.max(1, 2 * stiff[i] + kt)
      P[i].x += (fx[i] + tx) * step
      P[i].z += (fz[i] + tz) * step
    }
  }
  return P.map(p => round({ q: (Math.sqrt(3) / 3) * p.x - p.z / 3, r: (2 / 3) * p.z }))
}

// The nearest lattice cell (by hex distance, then address) that keeps every
// core continent buffer open; continents already placed never move.
function settle(c: WorkingContinent, placed: WorkingContinent[]): void {
  const ok = (p: Axial): boolean => placed.every(o => distance(p, o) >= buffer(c, o))
  for (let ring = 0; ring < 200; ring++) {
    const hits = disk(ring)
      .filter(d => distance(d) === ring)
      .map(d => ({ q: c.q + d.q, r: c.r + d.r }))
      .filter(ok)
    if (hits.length) {
      const best = hits.sort((a, b) => cmp(key(a), key(b)))[0]
      c.q = best.q
      c.r = best.r
      return
    }
  }
  throw new Error(`Cannot settle ${c.id}`)
}

function shortest(
  from: Axial,
  goal: (p: Axial) => boolean,
  cells: Set<string> | Map<string, unknown>,
  cost: (p: Axial) => number = () => 1,
): Axial[] {
  const start = key(from)
  const dist = new Map<string, number>([[start, 0]])
  const prev = new Map<string, Axial | null>([[start, null]])
  const open: Array<[number, Axial]> = [[0, from]]
  while (open.length) {
    let bi = 0
    for (let i = 1; i < open.length; i++) if (open[i][0] < open[bi][0]) bi = i
    const [d, p] = open.splice(bi, 1)[0]
    if (d > (dist.get(key(p)) ?? Infinity)) continue
    if (goal(p)) {
      const out: Axial[] = []
      let x: Axial | null = p
      while (x) {
        out.unshift(x)
        x = prev.get(key(x)) ?? null
      }
      return out
    }
    for (const [dq, dr] of DIRECTIONS) {
      const np = { q: p.q + dq, r: p.r + dr }
      const k = key(np)
      if (!cells.has(k)) continue
      const nd = d + cost(np)
      if (nd < (dist.get(k) ?? Infinity)) {
        dist.set(k, nd)
        prev.set(k, p)
        open.push([nd, np])
      }
    }
  }
  throw new Error('Disconnected land path')
}

interface IsthmusCandidate {
  a: string
  b: string
  w: number
  sea: string
  dist: number
  score: number
}

// Select intra-supercontinent isthmus links: strong cross-links within a regional sea
// join major provinces (coarse >= 6) into connected multi-province supercontinents.
function selectIsthmusLinks(
  continents: WorkingContinent[],
  allDomainLinks: GraphLink[],
): IsthmusCandidate[] {
  const linkWeight = new Map<string, number>()
  for (const l of allDomainLinks) linkWeight.set(pairKey(l.a, l.b), l.w)
  const chosen: IsthmusCandidate[] = []
  const hasExplicitSeas = continents.some(c => c.explicitSea !== null)
  const seas = new Map<string, WorkingContinent[]>()
  for (const c of continents) {
    if (c.kind === 'shoals' || c.coarse < 6) continue
    const groupKey = hasExplicitSeas ? c.explicitSea : '__all__'
    if (!groupKey) continue
    let list = seas.get(groupKey)
    if (!list) {
      list = []
      seas.set(groupKey, list)
    }
    list.push(c)
  }
  const minWeight = hasExplicitSeas ? 7 : 12
  for (const [sea, provs] of seas) {
    if (provs.length < 2) continue
    const candidates: IsthmusCandidate[] = []
    for (let i = 0; i < provs.length; i++) {
      for (let j = i + 1; j < provs.length; j++) {
        const a = provs[i]
        const b = provs[j]
        const pk = pairKey(a.id, b.id)
        const w = linkWeight.get(pk) || 0
        const dist = distance(a, b) - a.rc - b.rc
        if (w >= minWeight && dist <= 9) {
          const score = (a.kind === 'project' && b.kind === 'project' ? 200 : 0) + w * 2 - dist * 12
          candidates.push({ a: a.id, b: b.id, w, sea: hasExplicitSeas ? sea : a.sea, dist, score })
        }
      }
    }
    candidates.sort((x, y) => y.score - x.score || cmp(pairKey(x.a, x.b), pairKey(y.a, y.b)))
    const comp = new Map(provs.map(c => [c.id, c.id]))
    const find = (x: string): string => {
      const p = comp.get(x)!
      if (p === x) return x
      const r = find(p)
      comp.set(x, r)
      return r
    }
    for (const e of candidates) {
      const ra = find(e.a)
      const rb = find(e.b)
      if (ra !== rb) {
        comp.set(ra, rb)
        chosen.push(e)
      }
    }
  }
  return chosen
}

export interface LayoutOptions {
  pins?: Record<string, Axial>
  lanes?: number
  heightMode?: HeightMode
  mapConfig?: MapConfig
  /** Each continent's land and countries from earlier layouts, reused while what they were cut from is unchanged; continents gone from the bundle are dropped. */
  shapes?: ShapeCache
}

/** Continent shapes by continent id, each with the key of the inputs it was cut from. */
export type ShapeCache = Map<string, { key: string; shape: ContinentShape }>

/** An L3 cell's hex radius: half an L2 tile's, the grid land is partitioned on. */
const L3 = RADIUS / 2
/** Distance from an L3 hex centre to each of its six flat edges. */
const L3_INRADIUS = (Math.sqrt(3) / 2) * L3
/** Outward unit normals of the six L3 hex faces, parallel to `DIRECTIONS`. */
const HEX_NORMALS: readonly WorldXZ[] = DIRECTIONS.map(([dq, dr]) => {
  const w = world({ q: dq, r: dr }, 1)
  const len = Math.hypot(w.x, w.z)
  return { x: w.x / len, z: w.z / len }
})
/** A building's seed sits TOWN_STEP·√(elders + ½) from its town's middle: about one building per 1.2 units². */
const TOWN_STEP = 0.62
/** Buildings closer than this push apart. */
export const TOWN_GAP = 0.45
const TOWN_MAX_STEPS = 48
/** The longest orchestration road, in L2 tiles. */
const ROAD_MAX_TILES = 4

/** Minimum centre-to-centre building spacing in a seat of `cellCount` L3 cells holding `memberCount` buildings. */
export function seatSpacing(cellCount: number, memberCount: number): number {
  if (memberCount <= 1) return TOWN_GAP
  const densityGap = 0.72 * Math.sqrt((Math.max(1, cellCount) * L3_CELL_AREA) / memberCount)
  return Math.min(TOWN_GAP, densityGap)
}

/** A region (continent, country, county, or estate) as the land stage sees it; coordinates are the continent's own. */
interface Region {
  id: string
  parentId: string | null
  depth: number
  /** All L3 cells in this region (including its child regions). */
  cells: number[]
  /** L3 cells in this region's own seat (village). */
  seatCells: number[]
  /** The middle of this region, inside its land. */
  centre: WorldXZ
  /** The middle of its seat, inside its seat land. */
  seatCentre: WorldXZ
  /** Child directory ids too small for land, folded into this seat as hamlets. */
  hamlets: string[]
}

/** A continent's land in its own coordinates (L1, L2 and L3 axial about its centre), cut recursively across its tree. */
export interface ContinentShape {
  blob: Map<string, Axial>
  fine: Map<string, Axial>
  land3: Axial[]
  /** Depth-1 country owner of each L3 cell (or the continent for its seat). */
  owner: string[]
  /** Depth-2 county owner of each L3 cell (or depth-1 owner when not subdivided). */
  county: string[]
  /** Deepest owning region of each L3 cell. */
  deepest: string[]
  regions: Map<string, Region>
  /** Each fiber's (thread or plain fiber) spot, in continent-local world coords. */
  sites: Map<string, WorldXZ>
  /** Deepest land-owning region id per placed fiber id. */
  fiberRegion: Map<string, string>
  /** Optional hamlet directory id per placed fiber id. */
  fiberHamlet: Map<string, string>
}

interface SeatMember {
  id: string
  uid: string
  born: number
  isIndexHall: boolean
  hamletId?: string
}

/** A string's 53-bit hash, in base 36. */
export function hashString(s: string): string {
  let h1 = 0xdeadbeef
  let h2 = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 2654435761)
    h2 = Math.imul(h2 ^ c, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)
}

/** Everything `shapeContinent` reads, canonicalised and hashed to a compact key. */
function shapeKey(
  c: { id: string; uid?: string; total: number },
  contNodes: readonly TreeNode[],
  areas: readonly AreaInput[],
  cities: readonly CityInput[],
  links: readonly SiblingLink[],
): string {
  const sortedNodes = [...contNodes].sort((a, b) => cmp(a.id, b.id))
  const own = areas.filter(a => a.id !== c.id).sort((a, b) => cmp(a.id, b.id))
  const sortedCities = [...cities].sort((a, b) => cmp(a.id, b.id))
  const sortedLinks = links
    .map(l => (cmp(l.a, l.b) <= 0 ? [l.a, l.b, l.weight] : [l.b, l.a, l.weight]) as [string, string, number])
    .sort((x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]) || x[2] - y[2])
  return hashString(
    JSON.stringify([
      c.id,
      c.uid || c.id,
      c.total,
      sortedNodes.map(n => [n.id, n.uid, n.parentId, n.mass, n.born, n.isDirectory ? 1 : 0, n.isFiber ? 1 : 0]),
      own.map(a => [a.id, a.uid || a.id, a.mass, a.bornAt]),
      sortedCities.map(n => [n.id, n.uid || n.id, n.area, n.createdAt]),
      sortedLinks,
    ]),
  )
}

/**
 * A continent's land and its nested regions at every depth. Land is 1.05 L3
 * cells per fiber, a noisy disk grown from the centre (`buildLandDisk`), kept
 * as the L2 tiles holding at least two of its cells; every directory big enough
 * owns a connected piece of its parent sized by its fibers
 * (`partitionContinent`), and directories too small for land become hamlets
 * inside their parent's seat. Every fiber (thread or plain) stands at its seed
 * inside its own region's seat, pushed apart deterministically and clamped
 * inside the seat.
 */
function shapeContinent(
  c: { id: string; uid?: string; total: number },
  contNodes: readonly TreeNode[],
  areas: readonly AreaInput[],
  cities: readonly CityInput[],
  siblings: readonly SiblingLink[],
): ContinentShape {
  const uid = c.uid || c.id
  const disk = buildLandDisk(continentLandCount(c.total), uid, L3)
  const held = new Map<string, { p: Axial; n: number }>()
  for (const d of disk) {
    const p = parent(d)
    const e = held.get(key(p))
    if (e) e.n++
    else held.set(key(p), { p, n: 1 })
  }
  // The tiles holding two disk cells or more, as the one piece around the centre.
  const fine = new Map<string, Axial>([['0,0', { q: 0, r: 0 }]])
  for (const s of fine.values()) {
    for (const [dq, dr] of DIRECTIONS) {
      const k = key({ q: s.q + dq, r: s.r + dr })
      const e = held.get(k)
      if (e && e.n >= 2 && !fine.has(k)) fine.set(k, e.p)
    }
  }
  const blob = new Map<string, Axial>()
  for (const s of fine.values()) blob.set(key(parent(s)), parent(s))

  // Cells in the disk's order, so growth appends at the coast; then the rest of each tile's cells.
  const land3: Axial[] = []
  const index = new Map<string, number>()
  const take = (m: Axial): void => {
    if (index.has(key(m)) || !fine.has(key(parent(m)))) return
    index.set(key(m), land3.length)
    land3.push(m)
  }
  for (const d of disk) take(d)
  for (const s of [...fine.values()].sort((a, b) => cmp(key(a), key(b)))) for (const m of children(s)) take(m)
  const cells: LandCell[] = land3.map(m => ({
    ...world(m, L3),
    neighbors: DIRECTIONS.map(([dq, dr]) => index.get(key({ q: m.q + dq, r: m.r + dr }))).filter((i): i is number => i !== undefined),
  }))

  const nodeById = new Map<string, TreeNode>(contNodes.map(n => [n.id, n]))
  const nodeByIndex = new Map<number, TreeNode>(contNodes.map(n => [n.index, n]))
  const dirNodes: PartitionNode[] = []
  const seenDirs = new Set<string>()
  const rootNode = nodeById.get(c.id)
  const ownAreas = areas.filter(a => a.id !== c.id)

  // Ensure root node and every directory node at every depth are handed to partitionContinent.
  if (rootNode) {
    const dirMassSum = rootNode.children.reduce((acc, idx) => {
      const ch = nodeByIndex.get(idx)
      return acc + (ch && ch.isDirectory ? ch.mass : 0)
    }, 0)
    const dirIds = new Set(contNodes.filter(n => n.isDirectory).map(n => n.id))
    const seatCities = cities.filter(n => n.area === c.id || !dirIds.has(n.area)).length
    const rootMass = seatCities > 0 ? Math.max(c.total, rootNode.mass, dirMassSum + seatCities) : Math.max(c.total, rootNode.mass)
    dirNodes.push({ id: c.id, uid: rootNode.uid || uid, mass: rootMass, born: 0, parent: null, isDirectory: true })
    seenDirs.add(c.id)
    for (const n of contNodes) {
      if (n.id === c.id || !n.isDirectory) continue
      dirNodes.push({
        id: n.id,
        uid: n.uid || n.id,
        mass: Math.max(1, n.mass),
        born: n.born,
        parent: n.parentId ?? c.id,
        isDirectory: true,
      })
      seenDirs.add(n.id)
    }
  } else {
    const dirIds = new Set(ownAreas.filter(a => a.mass > 1).map(a => a.id))
    const childMassSum = ownAreas.reduce((acc, a) => acc + (a.mass > 1 ? a.mass : 0), 0)
    const seatCities = cities.filter(n => n.area === c.id || !dirIds.has(n.area)).length
    const rootMass = seatCities > 0 ? Math.max(c.total, childMassSum + seatCities) : c.total
    dirNodes.push({ id: c.id, uid, mass: rootMass, born: 0, parent: null, isDirectory: true })
    seenDirs.add(c.id)
    for (const a of ownAreas) {
      dirNodes.push({ id: a.id, uid: a.uid || a.id, mass: a.mass, born: birth(a), parent: c.id })
      seenDirs.add(a.id)
    }
  }

  // Recurse at every depth (seats, hamlets < 2 cells, no subdivision < 8 cells).
  const part = partitionContinent(cells, dirNodes, siblings)

  const clampIn = (idx: readonly number[], inside: ReadonlySet<string>, p: WorldXZ, borderMargin = 0): WorldXZ => {
    let h = unworld(p, L3)
    let x = p.x
    let z = p.z
    if (!inside.has(key(h))) {
      let bestIdx = idx[0]
      let bd = Infinity
      for (const i of idx) {
        const d = (cells[i].x - x) ** 2 + (cells[i].z - z) ** 2
        if (d < bd) {
          bd = d
          bestIdx = i
        }
      }
      h = land3[bestIdx]
      const c0 = cells[bestIdx]
      const dx = x - c0.x
      const dz = z - c0.z
      const d = Math.hypot(dx, dz)
      if (d <= 1e-9) return { x: c0.x, z: c0.z }
      const reach = Math.min(d, Math.max(0.01, L3_INRADIUS - borderMargin))
      x = c0.x + (dx / d) * reach
      z = c0.z + (dz / d) * reach
    }
    const c0 = world(h, L3)
    const margin = Math.min(borderMargin, L3_INRADIUS * 0.65)
    const outerLimit = L3_INRADIUS - Math.max(margin, 1e-3)
    let lx = x - c0.x
    let lz = z - c0.z
    for (let pass = 0; pass < 3; pass++) {
      let clipped = false
      for (let dIdx = 0; dIdx < 6; dIdx++) {
        const [dq, dr] = DIRECTIONS[dIdx]
        if (inside.has(key({ q: h.q + dq, r: h.r + dr }))) continue
        const n = HEX_NORMALS[dIdx]
        const proj = lx * n.x + lz * n.z
        if (proj > outerLimit) {
          const excess = proj - outerLimit
          lx -= excess * n.x
          lz -= excess * n.z
          clipped = true
        }
      }
      if (!clipped) break
    }
    const res = { x: c0.x + lx, z: c0.z + lz }
    if (inside.has(key(unworld(res, L3)))) return res
    return { x: c0.x, z: c0.z }
  }

  const regions = new Map<string, Region>()
  const hamletLookup = new Map<string, Set<string>>()
  for (const [id, pr] of part.regions) {
    const allIdx = [...pr.cells]
    const allInside = new Set(allIdx.map(i => key(land3[i])))
    const centre = clampIn(allIdx, allInside, pr.centroid)
    const sIdx = pr.seatCells.length > 0 ? [...pr.seatCells] : allIdx
    const sInside = pr.seatCells.length > 0 ? new Set(sIdx.map(i => key(land3[i]))) : allInside
    const seatCentre =
      pr.seatCells.length > 0
        ? clampIn(sIdx, sInside, {
            x: sIdx.reduce((acc, i) => acc + cells[i].x, 0) / sIdx.length,
            z: sIdx.reduce((acc, i) => acc + cells[i].z, 0) / sIdx.length,
          })
        : centre
    regions.set(id, {
      id,
      parentId: pr.parent,
      depth: pr.depth,
      cells: allIdx,
      seatCells: [...pr.seatCells],
      centre,
      seatCentre,
      hamlets: [...pr.hamlets],
    })
    if (pr.hamlets.length > 0) hamletLookup.set(id, new Set(pr.hamlets))
  }

  // Assign every fiber (plain + thread) to its deepest land-owning region's seat.
  const town = new Map<string, SeatMember[]>()
  const fiberRegion = new Map<string, string>()
  const fiberHamlet = new Map<string, string>()
  const placedIds = new Set<string>()

  const pushSeat = (regionId: string, m: SeatMember): void => {
    let list = town.get(regionId)
    if (!list) town.set(regionId, (list = []))
    list.push(m)
    fiberRegion.set(m.id, regionId)
    if (m.hamletId) fiberHamlet.set(m.id, m.hamletId)
    placedIds.add(m.id)
  }

  const resolveRegionAndHamlet = (node: TreeNode): { regionId: string; hamletId?: string; isIndexHall: boolean } => {
    if (regions.has(node.id)) {
      return { regionId: node.id, isIndexHall: true }
    }
    let cur: TreeNode | undefined = node
    let lastNonRegion: string | undefined
    while (cur && !regions.has(cur.id)) {
      if (cur.isDirectory) lastNonRegion = cur.id
      cur = cur.parentId ? nodeById.get(cur.parentId) : undefined
    }
    const regionId = cur ? cur.id : c.id
    const hSet = hamletLookup.get(regionId)
    const hamletId = lastNonRegion && hSet?.has(lastNonRegion) ? lastNonRegion : undefined
    return { regionId, hamletId, isIndexHall: false }
  }

  for (const n of contNodes) {
    if (!n.isFiber) continue
    const { regionId, hamletId, isIndexHall } = resolveRegionAndHamlet(n)
    pushSeat(regionId, { id: n.id, uid: n.uid, born: n.born, isIndexHall, hamletId })
  }

  // Ensure every Shuttle city in `cities` is placed even if absent from `tree`.
  for (const city of cities) {
    if (placedIds.has(city.id)) continue
    const tn = nodeById.get(city.id)
    if (tn) {
      const { regionId, hamletId, isIndexHall } = resolveRegionAndHamlet(tn)
      pushSeat(regionId, { id: city.id, uid: city.uid || city.id, born: birth(city), isIndexHall, hamletId })
    } else {
      const regionId = city.area !== c.id && regions.has(city.area) ? city.area : c.id
      pushSeat(regionId, { id: city.id, uid: city.uid || city.id, born: birth(city), isIndexHall: false })
    }
  }

  const sites = new Map<string, WorldXZ>()
  for (const [id, r] of regions) {
    const members = town.get(id)
    if (!members || members.length === 0) continue
    const seatIdx = r.seatCells.length > 0 ? r.seatCells : r.cells
    const inside = new Set(seatIdx.map(i => key(land3[i])))
    const gap = seatSpacing(seatIdx.length, members.length)
    const clamp = (p: WorldXZ): WorldXZ => clampIn(seatIdx, inside, p, gap * 0.5)
    const centre = r.seatCentre
    const seatRad = Math.sqrt((seatIdx.length * L3_CELL_AREA) / Math.PI)
    const maxSeedR = 0.85 * seatRad

    // Order: directory index hall at centre, then direct seat fibers and hamlets in birth/uid order.
    const indexMember = members.find(m => m.isIndexHall)
    const direct = members.filter(m => !m.isIndexHall && !m.hamletId).sort((a, b) => cmpNum(a.born, b.born) || cmp(a.uid, b.uid))
    const byHamlet = new Map<string, SeatMember[]>()
    for (const m of members) {
      if (m.isIndexHall || !m.hamletId) continue
      let arr = byHamlet.get(m.hamletId)
      if (!arr) byHamlet.set(m.hamletId, (arr = []))
      arr.push(m)
    }
    const hamletEntries = [...byHamlet.entries()]
      .map(([hid, arr]) => {
        arr.sort((a, b) => cmpNum(a.born, b.born) || cmp(a.uid, b.uid))
        const hNode = nodeById.get(hid)
        return { hid, uid: hNode?.uid ?? hid, born: hNode?.born ?? arr[0].born, arr }
      })
      .sort((a, b) => cmpNum(a.born, b.born) || cmp(a.uid, b.uid))

    const ordered: SeatMember[] = []
    const pts: WorldXZ[] = []
    const totalCount = Math.max(1, members.length)
    const step = Math.min(TOWN_STEP, totalCount > 0 ? maxSeedR / Math.sqrt(totalCount) : TOWN_STEP)

    if (indexMember) {
      ordered.push(indexMember)
      pts.push(clamp({ x: centre.x, z: centre.z }))
    }
    let acc = indexMember ? 1 : 0
    for (const m of direct) {
      const rad = step * Math.sqrt(acc + 0.5)
      const a = 2 * Math.PI * hashUid(`town:${m.uid}`)
      ordered.push(m)
      pts.push(clamp({ x: centre.x + rad * Math.cos(a), z: centre.z + rad * Math.sin(a) }))
      acc++
    }
    for (const h of hamletEntries) {
      const hRad = step * Math.sqrt(acc + h.arr.length * 0.5)
      const hAng = 2 * Math.PI * hashUid(`hamlet:${h.uid}`)
      const hx = centre.x + hRad * Math.cos(hAng)
      const hz = centre.z + hRad * Math.sin(hAng)
      const hCentre = clamp({ x: hx, z: hz })
      for (let j = 0; j < h.arr.length; j++) {
        const m = h.arr[j]
        const jr = 0.24 * Math.sqrt(j + 0.5)
        const ja = 2 * Math.PI * hashUid(`town:${m.uid}`)
        ordered.push(m)
        pts.push(clamp({ x: hCentre.x + jr * Math.cos(ja), z: hCentre.z + jr * Math.sin(ja) }))
      }
      acc += h.arr.length
    }

    // Repulsion spacing: 0.45 when the seat has room, scaled smoothly when a tiny seat is overpacked.
    const nPts = pts.length
    const targetGap = gap * 1.002

    if (nPts > 1) {
      const useGrid = nPts > 36
      const invCell = 1 / (targetGap * 1.05)
      const gxs = useGrid ? new Int32Array(nPts) : null
      const gzs = useGrid ? new Int32Array(nPts) : null
      const dxBuf = new Float64Array(nPts)
      const dzBuf = new Float64Array(nPts)
      const maxStepDisp = targetGap * 0.6

      const relaxStep = (useSpatialGrid: boolean): number => {
        dxBuf.fill(0)
        dzBuf.fill(0)
        let maxOverlap = 0
        const pushPair = (i: number, j: number): void => {
          const dx = pts[j].x - pts[i].x
          const dz = pts[j].z - pts[i].z
          const d = Math.hypot(dx, dz)
          if (d >= targetGap) return
          const overlap = targetGap - d
          if (overlap > maxOverlap) maxOverlap = overlap
          const a = d > 1e-9 ? Math.atan2(dz, dx) : 2 * Math.PI * hashUid(`apart:${ordered[i].uid}:${ordered[j].uid}`)
          const push = overlap * 0.5
          const px = Math.cos(a) * push
          const pz = Math.sin(a) * push
          dxBuf[i] -= px
          dzBuf[i] -= pz
          dxBuf[j] += px
          dzBuf[j] += pz
        }
        if (!useSpatialGrid) {
          for (let i = 0; i < nPts; i++) {
            for (let j = i + 1; j < nPts; j++) pushPair(i, j)
          }
        } else {
          const grid = new Map<string, number[]>()
          for (let i = 0; i < nPts; i++) {
            const gx = Math.floor(pts[i].x * invCell)
            const gz = Math.floor(pts[i].z * invCell)
            gxs![i] = gx
            gzs![i] = gz
            const gk = `${gx},${gz}`
            let bucket = grid.get(gk)
            if (!bucket) grid.set(gk, (bucket = []))
            bucket.push(i)
          }
          for (let i = 0; i < nPts; i++) {
            const gx = gxs![i]
            const gz = gzs![i]
            for (let ox = -1; ox <= 1; ox++) {
              for (let oz = -1; oz <= 1; oz++) {
                const bucket = grid.get(`${gx + ox},${gz + oz}`)
                if (!bucket) continue
                for (let bi = 0; bi < bucket.length; bi++) {
                  const j = bucket[bi]
                  if (j > i) pushPair(i, j)
                }
              }
            }
          }
        }
        for (let i = 0; i < nPts; i++) {
          let mx = dxBuf[i]
          let mz = dzBuf[i]
          if (mx === 0 && mz === 0) continue
          const mag = Math.hypot(mx, mz)
          if (mag > maxStepDisp) {
            const s = maxStepDisp / mag
            mx *= s
            mz *= s
          }
          pts[i] = clamp({ x: pts[i].x + mx, z: pts[i].z + mz })
        }
        return maxOverlap
      }

      for (let st = 0; st < TOWN_MAX_STEPS; st++) {
        if (relaxStep(useGrid) < 1e-4) break
      }

      // If a pinched or collinear seat wedged two buildings closer than `gap`, relocate the younger one to the roomiest spot in the seat and finish relaxing.
      const findClosestPair = (): { i: number; j: number; d: number } | null => {
        let bestI = -1
        let bestJ = -1
        let bestD = gap - 1e-5
        for (let i = 0; i < nPts; i++) {
          for (let j = i + 1; j < nPts; j++) {
            const d = Math.hypot(pts[j].x - pts[i].x, pts[j].z - pts[i].z)
            if (d < bestD) {
              bestD = d
              bestI = i
              bestJ = j
            }
          }
        }
        return bestI >= 0 ? { i: bestI, j: bestJ, d: bestD } : null
      }

      if (findClosestPair()) {
        const candidates: WorldXZ[] = []
        const ringR = Math.max(0.05, L3_INRADIUS - Math.min(gap * 0.5, L3_INRADIUS * 0.65))
        for (const ci of seatIdx) {
          const cc = cells[ci]
          candidates.push(clamp(cc))
          if (seatIdx.length <= 4) {
            for (let k = 0; k < 6; k++) {
              const ang = (k * Math.PI) / 3 + Math.PI / 6
              candidates.push(clamp({ x: cc.x + Math.cos(ang) * ringR, z: cc.z + Math.sin(ang) * ringR }))
            }
          }
        }
        for (let reloc = 0; reloc < Math.min(nPts, 16); reloc++) {
          const hit = findClosestPair()
          if (!hit) break
          const moveIdx = hit.j
          let bestPt: WorldXZ | null = null
          let bestClear = hit.d
          for (const cand of candidates) {
            let minD = Infinity
            for (let k = 0; k < nPts; k++) {
              if (k === moveIdx) continue
              const d = Math.hypot(cand.x - pts[k].x, cand.z - pts[k].z)
              if (d < minD) minD = d
            }
            if (minD > bestClear) {
              bestClear = minD
              bestPt = cand
            }
          }
          if (!bestPt) break
          pts[moveIdx] = bestPt
          for (let st = 0; st < 16; st++) {
            if (relaxStep(useGrid) < 1e-4) break
          }
        }
      }
    }

    for (let i = 0; i < ordered.length; i++) sites.set(ordered[i].id, pts[i])
  }

  const depth1 = part.ownersByDepth[1] ? [...part.ownersByDepth[1]] : [...part.deepestOwner]
  const depth2 = part.ownersByDepth[2] ? [...part.ownersByDepth[2]] : [...depth1]
  const deepest = [...part.deepestOwner]

  return { blob, fine, land3, owner: depth1, county: depth2, deepest, regions, sites, fiberRegion, fiberHamlet }
}

/** The owner most of `ids` share, the first-seen on a tie. */
function majority(ids: readonly string[]): string {
  const n = new Map<string, number>()
  let best = ids[0]
  for (const id of ids) {
    n.set(id, (n.get(id) ?? 0) + 1)
    if (n.get(id)! > n.get(best)!) best = id
  }
  return best
}

/** What the heights, rivers and tiles read about a country or a seat. */
interface RegionStats {
  id: string
  citedBy: number
  mass: number
  maxDepth: number
  recentRatio: number
  decisionCount: number
  /** Its land in L1 cells' worth. */
  coarse: number
  /** The L1 cell and L2 tile at its town's middle, continent-local. */
  anchor: Axial
  centreFine: Axial
}

interface ContinentPassState {
  C: Axial
  F: Axial
  shape: ContinentShape
  blob: Map<string, Axial>
  fine: Map<string, Axial>
  local: PlacedCity[]
  isthmusLocal: Set<string>
}

/**
 * Continents are placed by a spring layout (or pins, in coarse axial
 * coordinates); inside each, every depth-1 directory big enough owns its own
 * country and every building stands in its directory's land (`shapeContinent`).
 * Nothing depends on input order, a thread's state or its host.
 */
export function layout(
  bundle: TerrainBundle,
  { pins: optPins, lanes: laneCount = 10, heightMode = 'citations', mapConfig: optMapConfig, shapes: shapeCache }: LayoutOptions = {},
): AtlasLayout {
  const cities = bundle.cities || []
  if (new Set(cities.map(n => n.id)).size !== cities.length) throw new Error('Duplicate city id')
  const rawContinents = bundle.continents || []
  if (rawContinents.length === 0) {
    shapeCache?.clear()
    return {
      continents: [],
      fibers: [],
      regions: [],
      plainFibers: [],
      tiles: [],
      cells: [],
      level1: [],
      level2: [],
      level3: [],
      roads: [],
      rivers: [],
      lanes: [],
      isthmuses: [],
      heightMode,
    }
  }

  const tree: FiberTree = buildFiberTree(bundle)
  const contTreeNodes = new Map<string, TreeNode[]>()
  for (const node of tree.byPre) {
    let arr = contTreeNodes.get(node.continent)
    if (!arr) contTreeNodes.set(node.continent, (arr = []))
    arr.push(node)
  }

  const mapConfig = optMapConfig ?? bundle.mapConfig
  const pins: Record<string, Axial> = { ...(mapConfig?.pins ?? {}), ...(optPins ?? {}) }
  const seasConfig = mapConfig?.seas
  const areaLinks = bundle.areaLinks || []

  const deepLinksByCont = new Map<string, SiblingLink[]>()
  for (const [ia, ib, w] of bundle.treeLinks || []) {
    const na = tree.nodes[ia]
    const nb = tree.nodes[ib]
    if (!na || !nb || na.continent !== nb.continent) continue
    let arr = deepLinksByCont.get(na.continent)
    if (!arr) deepLinksByCont.set(na.continent, (arr = []))
    arr.push({ a: na.id, b: nb.id, weight: w })
  }

  const areasBy = new Map<string, AreaInput[]>()
  for (const a of bundle.areas || []) {
    let list = areasBy.get(a.continent)
    if (!list) areasBy.set(a.continent, (list = []))
    list.push(a)
  }
  // A continent listed with no entries of its own is one entry: itself.
  for (const c of rawContinents) {
    if (!areasBy.has(c.id)) areasBy.set(c.id, [{ ...c, continent: c.id, mass: Math.max(1, c.total) }])
  }
  const citiesBy = new Map<string, CityInput[]>()
  for (const n of cities) {
    let list = citiesBy.get(n.continent)
    if (!list) citiesBy.set(n.continent, (list = []))
    list.push(n)
  }
  if ([...citiesBy.keys()].some(id => !rawContinents.some(c => c.id === id))) throw new Error('Unknown continent in input')

  const shapes = new Map<string, ContinentShape>()
  for (const id of shapeCache?.keys() ?? []) if (!rawContinents.some(c => c.id === id)) shapeCache!.delete(id)
  const workingContinents: WorkingContinent[] = rawContinents
    .map(c => {
      const cNodes = contTreeNodes.get(c.id) ?? []
      const cAreas = areasBy.get(c.id) ?? []
      const ownIds = new Set(cAreas.filter(a => a.id !== c.id).map(a => a.id))
      const siblings: SiblingLink[] = [
        ...areaLinks.filter(l => ownIds.has(l.a) && ownIds.has(l.b)).map(l => ({ a: l.a, b: l.b, weight: l.w })),
        ...(deepLinksByCont.get(c.id) ?? []),
      ]
      const cCities = citiesBy.get(c.id) ?? []
      const k = shapeKey(c, cNodes, cAreas, cCities, siblings)
      let shape = shapeCache?.get(c.id)?.key === k ? shapeCache.get(c.id)!.shape : undefined
      if (!shape) {
        shape = shapeContinent(c, cNodes, cAreas, cCities, siblings)
        shapeCache?.set(c.id, { key: k, shape })
      }
      shapes.set(c.id, shape)
      const resolved = resolveSeaEntry(c.id, seasConfig?.[c.id])
      return {
        ...c,
        sea: resolved.sea ?? resolved.biome,
        explicitSea: resolved.sea,
        biome: resolved.biome,
        anchor: resolved.anchor,
        topLevelBreadth: c.topLevelBreadth ?? (areasBy.get(c.id)?.length || 1),
        coarse: shape.blob.size,
        // Its land reaches at most rc + 1 cells from its centre.
        rc: Math.max(0, ...[...shape.blob.values()].map(p => distance(p) - 1)),
        q: 0,
        r: 0,
      }
    })
    .sort((a, b) => cmpNum(birth(a), birth(b)) || cmp(a.uid || a.id, b.uid || b.id))

  const byId = new Map(workingContinents.map(c => [c.id, c]))
  const projects = workingContinents.filter(c => c.kind === 'project')
  const domainLinks = bundle.domainLinks || []
  const domain = domainLinks.filter(
    l => byId.get(l.a)?.kind === 'project' && byId.get(l.b)?.kind === 'project',
  )
  placeProjects(projects, domain).forEach((p, i) => {
    projects[i].q = p.q
    projects[i].r = p.r
  })

  const placed: WorkingContinent[] = []
  for (const c of projects) {
    if (!pins[c.id]) settle(c, placed)
    placed.push(c)
  }

  const west = projects.length
    ? Math.min(...projects.map(c => world(c, 1).x - c.rc * 1.8))
    : 0
  const nonProjects = workingContinents.filter(c => c.kind !== 'project')
  // Place guild continents before shoals so shoals can anchor off a guild if one exists.
  nonProjects.sort((a, b) => (a.kind === 'guild' ? 0 : 1) - (b.kind === 'guild' ? 0 : 1) || cmp(a.id, b.id))
  for (const c of nonProjects) {
    const guild = workingContinents.find(x => x.kind === 'guild')
    const sameSeaProjects = projects.filter(p => p.sea === c.sea)
    const targetZ = sameSeaProjects.length
      ? sameSeaProjects.reduce((acc, p) => acc + world(p, 1).z, 0) / sameSeaProjects.length
      : 0
    let p: Axial
    if (c.anchor) {
      p = unworld(c.anchor, 1)
    } else if (c.kind === 'guild' || !guild || guild.id === c.id) {
      p = unworld({ x: west - (c.rc + 3) * 1.6, z: targetZ }, 1)
    } else {
      const gw = world(guild, 1)
      p = unworld({ x: gw.x + 2, z: gw.z + (guild.rc + c.rc + 5) * 1.55 }, 1)
    }
    c.q = p.q
    c.r = p.r
    if (!pins[c.id]) settle(c, placed)
    placed.push(c)
  }

  for (const [id, p] of Object.entries(pins)) {
    const c = byId.get(id)
    if (c) {
      c.q = p.q
      c.r = p.r
    }
  }

  for (let i = 0; i < workingContinents.length; i++) {
    for (let j = 0; j < i; j++) {
      const a = workingContinents[i]
      const b = workingContinents[j]
      if (distance(a, b) < buffer(a, b)) throw new Error(`Ocean buffer violated: ${a.id} / ${b.id}`)
    }
  }

  const fibers: PlacedCity[] = []
  const placedRegions: PlacedRegion[] = []
  const plainFibers: PlacedPlainFiber[] = []
  const tiles: FineTile[] = []
  const cells: CoarseCell[] = []
  const level3: MicroHex[] = []
  const roads: LandRoad[] = []
  const rivers: RiverRoute[] = []
  const land = new Map<string, FineTile>()
  const cityIdSet = new Set(cities.map(n => n.id))

  // ---- Pass 1: each continent's land and buildings, at its place ----
  const stateByCont = new Map<string, ContinentPassState>()
  const globalCoarseOwner = new Map<string, string>()

  for (const c of workingContinents) {
    const C: Axial = { q: c.q, r: c.r }
    const F = nest(C)
    const O = world(C, RADIUS * 2)
    const shape = shapes.get(c.id)!
    const rootDepth = c.id.split('/').length
    const local: PlacedCity[] = []
    for (const n of sortEldest(citiesBy.get(c.id) ?? [])) {
      const s = shape.sites.get(n.id)!
      const at = { x: O.x + s.x, z: O.z + s.z }
      const abs = unworld(at)
      const tn = tree.byId.get(n.id)
      const placedCity: PlacedCity = {
        ...n,
        depth: tn ? tn.depth : (n.depth ?? Math.max(0, n.id.split('/').length - rootDepth)),
        regionId: shape.fiberRegion.get(n.id) ?? n.area,
        pre: tn?.pre,
        post: tn?.post,
        ...abs,
        ...at,
        local: sub(abs, F),
        elevation: 0.26,
        shared: Boolean(c.shared),
      }
      fibers.push(placedCity)
      local.push(placedCity)
    }
    for (const p of shape.blob.values()) globalCoarseOwner.set(key(add(C, p)), c.id)
    stateByCont.set(c.id, {
      C,
      F,
      shape,
      blob: new Map(shape.blob),
      fine: new Map(shape.fine),
      local,
      isthmusLocal: new Set(),
    })
  }

  // ---- Pass 1.5: Plate Tectonics — Organic Peninsulas & Supercontinent Isthmuses ----
  const isthmusCandidates = selectIsthmusLinks(workingContinents, domainLinks)
  const isthmuses: Isthmus[] = []
  const isthmusPairSet = new Set<string>()
  const clearOfOthers = (absP: Axial, idA: string, idB: string): boolean => {
    for (let dq = -1; dq <= 1; dq++) {
      for (let dr = -1; dr <= 1; dr++) {
        if (distance({ q: dq, r: dr }) > 1) continue
        const ow = globalCoarseOwner.get(key({ q: absP.q + dq, r: absP.r + dr }))
        if (ow && ow !== idA && ow !== idB) return false
      }
    }
    return true
  }

  for (const link of isthmusCandidates) {
    const cA = byId.get(link.a)
    const cB = byId.get(link.b)
    if (!cA || !cB) continue
    const sA = stateByCont.get(cA.id)!
    const sB = stateByCont.get(cB.id)!
    const cellsA = [...sA.blob.values()].map(p => add(sA.C, p))
    const cellsB = [...sB.blob.values()].map(p => add(sB.C, p))
    let startA: Axial | null = null
    let goalB: Axial | null = null
    let bestD = Infinity
    for (const a of cellsA) {
      for (const b of cellsB) {
        const d = distance(a, b)
        if (d < bestD || (d === bestD && startA && goalB && cmp(key(a) + key(b), key(startA) + key(goalB)) < 0)) {
          bestD = d
          startA = a
          goalB = b
        }
      }
    }
    if (!startA || !goalB) continue
    const mid: Axial = { q: Math.round((startA.q + goalB.q) / 2), r: Math.round((startA.r + goalB.r) / 2) }
    const searchRadius = distance(startA, goalB) + 4
    const validCoarse = new Set<string>()
    for (const d of disk(searchRadius)) {
      const p = add(mid, d)
      if (clearOfOthers(p, cA.id, cB.id)) validCoarse.add(key(p))
    }
    let spine: Axial[] | null = null
    try {
      spine = shortest(
        startA,
        p => key(p) === key(goalB!),
        validCoarse,
        p => {
          const ow = globalCoarseOwner.get(key(p))
          if (ow === cA.id || ow === cB.id) return 0.6
          return 1 + hash(cA.id + cB.id + key(p)) * 0.25
        },
      )
    } catch {
      continue
    }
    if (!spine || spine.length < 2) continue

    const bridgeMap = new Map<string, Axial>(spine.map(p => [key(p), p]))
    for (const endIdx of [1, spine.length - 2]) {
      const center = spine[endIdx]
      if (!center) continue
      const hostCont = endIdx === 1 ? cA.id : cB.id
      for (const [dq, dr] of DIRECTIONS) {
        const nb = { q: center.q + dq, r: center.r + dr }
        const nbK = key(nb)
        if (bridgeMap.has(nbK) || globalCoarseOwner.has(nbK)) continue
        if (!clearOfOthers(nb, cA.id, cB.id)) continue
        const touchesHost = DIRECTIONS.some(
          ([q2, r2]) => globalCoarseOwner.get(key({ q: nb.q + q2, r: nb.r + r2 })) === hostCont,
        )
        if (touchesHost) {
          bridgeMap.set(nbK, nb)
          break
        }
      }
    }

    const bridgeCells = [...bridgeMap.values()]
    for (const absP of bridgeCells) {
      const k = key(absP)
      const existing = globalCoarseOwner.get(k)
      if (existing === cA.id) {
        sA.isthmusLocal.add(key(sub(absP, sA.C)))
        continue
      }
      if (existing === cB.id) {
        sB.isthmusLocal.add(key(sub(absP, sB.C)))
        continue
      }
      const dA = distance(absP, startA)
      const dB = distance(absP, goalB)
      if (dA <= dB) {
        const lp = sub(absP, sA.C)
        const lk = key(lp)
        sA.blob.set(lk, lp)
        for (const f of children(lp)) sA.fine.set(key(f), f)
        sA.isthmusLocal.add(lk)
        globalCoarseOwner.set(k, cA.id)
      } else {
        const lp = sub(absP, sB.C)
        const lk = key(lp)
        sB.blob.set(lk, lp)
        for (const f of children(lp)) sB.fine.set(key(f), f)
        sB.isthmusLocal.add(lk)
        globalCoarseOwner.set(k, cB.id)
      }
    }
    isthmusPairSet.add(pairKey(cA.id, cB.id))
    isthmuses.push({ a: cA.id, b: cB.id, sea: cA.sea, weight: link.w, cells: bridgeCells })
  }

  // Compute global fine tile ownership across all continents so coastlines wrap around joined supercontinents
  const globalFineOwner = new Map<string, string>()
  for (const c of workingContinents) {
    const { F, fine } = stateByCont.get(c.id)!
    for (const s of fine.values()) globalFineOwner.set(key(add(F, s)), c.id)
  }

  // ---- Pass 2: Elevation fields, rivers, L1/L2/L3 terrain hexes, and intra-continent roads ----
  const placedContinents: PlacedContinent[] = []
  const placedContById = new Map<string, PlacedContinent>()

  for (const c of workingContinents) {
    const { C, F, shape, blob, fine, local, isthmusLocal } = stateByCont.get(c.id)!
    const O = world(C, RADIUS * 2)
    const inputs = areasBy.get(c.id) ?? []
    const areaInputById = new Map(inputs.map(a => [a.id, a]))

    // Every tile and cell takes the owner most of its land shares; bridge land is the seat's.
    const ownerOf3 = new Map(shape.land3.map((m, i) => [key(m), shape.owner[i]]))
    const countyOf3 = new Map(shape.land3.map((m, i) => [key(m), shape.county[i]]))
    const deepestOf3 = new Map(shape.land3.map((m, i) => [key(m), shape.deepest[i]]))
    const fineOwner = new Map<string, string>()
    for (const [k, s] of fine) {
      const own = children(s).map(m => ownerOf3.get(key(m))).filter((id): id is string => id !== undefined)
      fineOwner.set(k, own.length ? majority(own) : c.id)
    }
    const coarseOwner = new Map<string, string>()
    for (const [k, p] of blob) {
      const own = children(p).filter(s => fine.has(key(s))).flatMap(s => children(s).map(m => ownerOf3.get(key(m))))
      const ids = own.filter((id): id is string => id !== undefined)
      coarseOwner.set(k, ids.length ? majority(ids) : c.id)
    }

    const statsOf = (id: string, a?: AreaInput): RegionStats => {
      const r = shape.regions.get(id)!
      const tn = tree.byId.get(id)
      const centreFine = parent(unworld(r.centre, L3))
      return {
        id,
        citedBy: a?.citedBy ?? tn?.subtreeCiters ?? 0,
        mass: a?.mass ?? tn?.mass ?? 1,
        maxDepth: a?.maxDepth ?? 0,
        recentRatio: a?.recentRatio ?? tn?.recentRatio ?? c.recentRatio ?? 0,
        decisionCount: a?.decisionCount ?? 0,
        coarse: r.cells.length / 16,
        anchor: parent(centreFine),
        centreFine,
      }
    }
    const stats = new Map<string, RegionStats>()
    for (const [rid, r] of shape.regions) {
      if (rid === c.id || r.depth !== 1) continue
      stats.set(rid, statsOf(rid, areaInputById.get(rid)))
    }
    const countryStats = [...stats.values()]
    const seat = statsOf(c.id)
    seat.mass = Math.max(1, c.total - countryStats.reduce((acc, a) => acc + a.mass, 0))
    seat.citedBy = Math.max(0, (c.citedBy ?? 0) - countryStats.reduce((acc, a) => acc + a.citedBy, 0))
    seat.maxDepth = c.maxDepth ?? 0
    seat.decisionCount = Math.max(0, (c.decisionCount ?? 0) - countryStats.reduce((acc, a) => acc + a.decisionCount, 0))
    stats.set(c.id, seat)
    const regionList = [...stats.values()]

    const contCited = c.citedBy ?? inputs.reduce((acc, a) => acc + (a.citedBy || 0), 0)
    const contDepth = c.maxDepth ?? inputs.reduce((m, a) => Math.max(m, a.maxDepth || 0), 0)
    const contRecent =
      c.recentRatio ??
      inputs.reduce((acc, a) => acc + (a.recentRatio || 0) * a.mass, 0) / Math.max(1, c.total || 1)
    const highland =
      heightMode === 'depth'
        ? Math.min(1, Math.max(0, contDepth / 7.5))
        : heightMode === 'recency'
          ? Math.min(1, Math.max(0, contRecent * 1.35))
          : Math.min(1, Math.max(0, Math.log2(1 + contCited) / 11.2))
    const anchorKeys = new Set(regionList.map(a => key(a.anchor)))
    const cellHeight = new Map<string, number>()

    for (const [k, p] of blob) {
      const absC = add(C, p)
      const a = stats.get(coarseOwner.get(k)!) ?? seat
      const coast = DIRECTIONS.some(([q, r]) => !globalCoarseOwner.has(key(add(absC, { q, r }))))
      const edge = Math.max(0, 1 - distance(p) / (c.rc + 1.5))
      let cellSignal: number
      let contSignal: number
      if (heightMode === 'depth') {
        cellSignal = Math.pow(a.maxDepth, 1.15) * 1.24
        contSignal = Math.pow(contDepth, 1.05) * 0.96
      } else if (heightMode === 'recency') {
        const recentDensity = Math.log2(1 + (a.recentRatio * a.mass) / Math.max(1, a.coarse * 0.45))
        cellSignal = Math.pow(a.recentRatio, 1.45) * 11.2 + recentDensity * 0.58
        contSignal = Math.pow(contRecent, 1.45) * 12.6
      } else {
        cellSignal = Math.log2(1 + a.citedBy / Math.max(1, a.coarse * 0.45))
        contSignal = Math.log2(1 + contCited)
      }
      const near = Math.max(0, 1 - distance(p, a.anchor) / (1.42 + Math.sqrt(a.coarse) * 0.78))
      const ridge = hash(c.id + k + 'ridge') * 0.08 * (0.35 + highland)
      let height =
        0.26 +
        0.2 * edge +
        (0.28 * cellSignal + 0.1 * contSignal) * (0.34 + 0.66 * near * near) * (0.55 + 0.45 * edge) +
        ridge
      if (isthmusLocal.has(k)) height = Math.min(height, 0.38 + hash(k + 'isth') * 0.06)
      else if (coast) height = Math.min(height, 0.35 + hash(k) * 0.05)
      cellHeight.set(k, height)
    }

    // 2-pass hexagonal Laplacian smoothing on coarse elevation field
    for (let pass = 0; pass < 2; pass++) {
      const next = new Map<string, number>()
      for (const [k, p] of blob) {
        const absC = add(C, p)
        const h0 = cellHeight.get(k)!
        const coast = DIRECTIONS.some(([q, r]) => !globalCoarseOwner.has(key(add(absC, { q, r }))))
        let nSum = 0
        for (const [dq, dr] of DIRECTIONS) {
          const nh = cellHeight.get(key(add(p, { q: dq, r: dr })))
          const foreignLand = nh === undefined && globalCoarseOwner.has(key(add(absC, { q: dq, r: dr })))
          nSum += nh !== undefined ? nh : foreignLand ? 0.34 : 0.2
        }
        const nAvg = nSum / 6
        const alpha = anchorKeys.has(k) && !coast ? 0.08 : coast ? 0.46 : 0.4
        next.set(k, h0 * (1 - alpha) + nAvg * alpha)
      }
      for (const [k, v] of next) cellHeight.set(k, v)
    }

    const fineAnchorKeys = new Set(regionList.map(a => key(a.centreFine)))
    const fineCoast = new Set<string>()
    for (const [k, s] of fine) {
      const absS = add(F, s)
      if (DIRECTIONS.some(([q, r]) => !globalFineOwner.has(key(add(absS, { q, r }))))) fineCoast.add(k)
    }

    const fineHeight = new Map<string, number>()
    for (const [k, s] of fine) {
      const ps = parent(s)
      const a = stats.get(fineOwner.get(k)!) ?? seat
      const dAnchor = distance(s, a.centreFine)
      const W = world(s)
      let sum = 0
      let wt = 0
      for (const d of [[0, 0], ...DIRECTIONS] as const) {
        const cp = { q: ps.q + d[0], r: ps.r + d[1] }
        const ch = cellHeight.get(key(cp))
        if (ch === undefined) continue
        const cw = world(nest(cp))
        const dd = Math.hypot(cw.x - W.x, cw.z - W.z)
        const w = Math.exp((-dd * dd) / 5.2)
        sum += ch * w
        wt += w
      }
      let height = (wt > 0 ? sum / wt : 0.3) + (hash(c.id + k) - 0.5) * 0.022
      if (dAnchor === 0 && !fineCoast.has(k)) height += 0.13 * (0.35 + highland)
      else if (dAnchor >= 2 && !fineCoast.has(k)) height *= 0.92 - Math.min(0.12, (dAnchor - 2) * 0.028)
      if (fineCoast.has(k)) height = Math.min(height, 0.24 + Math.min(0.2, height * 0.12) + hash(k) * 0.028)
      fineHeight.set(k, height)
    }

    for (let pass = 0; pass < 2; pass++) {
      const next = new Map<string, number>()
      for (const [k, s] of fine) {
        const absS = add(F, s)
        const h0 = fineHeight.get(k)!
        const isCoast = fineCoast.has(k)
        let nSum = 0
        for (const [dq, dr] of DIRECTIONS) {
          const nh = fineHeight.get(key(add(s, { q: dq, r: dr })))
          const foreignLand = nh === undefined && globalFineOwner.has(key(add(absS, { q: dq, r: dr })))
          nSum += nh !== undefined ? nh : foreignLand ? 0.3 : 0.18
        }
        const nAvg = nSum / 6
        const alpha = fineAnchorKeys.has(k) && !isCoast ? 0.06 : isCoast ? 0.45 : 0.42
        next.set(k, h0 * (1 - alpha) + nAvg * alpha)
      }
      for (const [k, v] of next) fineHeight.set(k, v)
    }

    // Rivers = Knowledge/Data Flow downhill from higher-elevation peaks
    const valley = new Map<string, number>()
    const cityAt = new Set(local.map(n => key(n.local)))
    const flow = (p: Axial): number => 1 + (fineHeight.get(key(p)) ?? 0.3) * 4 + (cityAt.has(key(p)) ? 30 : 0)
    const regionFor = (id: string): string => (stats.has(id) ? id : c.id)
    const inCont = new Set(inputs.map(a => a.id))
    const pairs = areaLinks
      .filter(l => inCont.has(l.a) && inCont.has(l.b))
      .map(l => {
        const ra = regionFor(l.a)
        const rb = regionFor(l.b)
        return cmp(ra, rb) <= 0 ? { ...l, a: ra, b: rb } : { ...l, a: rb, b: ra }
      })
      .filter(l => l.a !== l.b && stats.has(l.a) && stats.has(l.b))
      .sort((x, y) => y.w - x.w || cmp(pairKey(x.a, x.b), pairKey(y.a, y.b)))
    const seen = new Set<string>()
    const chosen: Array<[RegionStats, RegionStats, number]> = []
    for (const l of pairs) {
      const A0 = stats.get(l.a)!
      const B0 = stats.get(l.b)!
      const k = [key(A0.centreFine), key(B0.centreFine)].sort().join('|')
      if (key(A0.centreFine) === key(B0.centreFine) || seen.has(k)) continue
      seen.add(k)
      const hA = fineHeight.get(key(A0.centreFine)) ?? 0
      const hB = fineHeight.get(key(B0.centreFine)) ?? 0
      const [high, low] = A0.citedBy >= B0.citedBy && hA >= hB - 0.1 ? [A0, B0] : [B0, A0]
      chosen.push([high, low, l.w])
      if (chosen.length >= (c.coarse >= 40 ? 3 : c.coarse >= 18 ? 1 : 0)) break
    }
    let longest: Axial[] | null = null
    for (const [A, B, w] of chosen) {
      const from = A.centreFine
      const to = B.centreFine
      if (!fine.has(key(from)) || !fine.has(key(to))) continue
      const path = shortest(from, p => key(p) === key(to), fine, flow)
      rivers.push({
        continent: c.id,
        link: [A.id, B.id],
        weight: w,
        points: path.map(p => add(F, p)),
      })
      if (!longest || path.length > longest.length) longest = path
      for (const p of path) valley.set(key(p), 0)
    }
    if (longest) {
      const coastFine = (p: Axial): boolean => fineCoast.has(key(p))
      const mouth = shortest(longest[longest.length - 1], coastFine, fine, flow)
      rivers.push({ continent: c.id, link: null, weight: 0, points: mouth.map(p => add(F, p)) })
      for (const p of mouth) valley.set(key(p), 0)
    }
    for (const [k, s] of fine) {
      if (!valley.has(k) && DIRECTIONS.some(([q, r]) => valley.get(key(add(s, { q, r }))) === 0)) {
        valley.set(k, 1)
      }
    }

    const byID = new Map(local.map(n => [n.id, n]))

    // Level-1 coarse cells (LOD 0)
    for (const [k, p] of blob) {
      const a = stats.get(coarseOwner.get(k)!) ?? seat
      const abs = add(C, p)
      const wPos = world(nest(abs))
      const coast = DIRECTIONS.some(([q, r]) => !globalCoarseOwner.has(key(add(abs, { q, r }))))
      const isthmus = isthmusLocal.has(k)
      const childKeys = children(p).map(key)
      const hasRiver = childKeys.some(ck => valley.get(ck) === 0)
      const hasValley = childKeys.some(ck => valley.has(ck))
      let height = cellHeight.get(k)!
      if (hasRiver) height = Math.max(0.18, Math.min(height - 0.16, 0.52 + height * 0.25))
      cells.push({
        ...abs,
        fq: abs.q * 2,
        fr: abs.r * 2,
        x: wPos.x,
        z: wPos.z,
        level: 1,
        continent: c.id,
        area: a.id,
        height,
        coast,
        isthmus,
        valley: hasValley,
        river: hasRiver,
        citedBy: a.citedBy,
        maxDepth: a.maxDepth,
        recentRatio: a.recentRatio,
        decisionCount: a.decisionCount,
        mass: a.mass / Math.max(1, a.coarse),
      })
    }

    // Level-2 fine tiles (LOD 1) + Level-3 micro-hexes (LOD 2), every cell of the continent's own land
    for (const [k, s] of fine) {
      const v = valley.get(k)
      const abs = add(F, s)
      let height = fineHeight.get(k)!
      if (v === 0) height = Math.max(0.14, Math.min(height - 0.2, 0.45 + height * 0.22))
      else if (v === 1) height = Math.max(0.2, height - 0.1)
      const cp = parent(s)
      const a = stats.get(fineOwner.get(k)!) ?? seat
      const tile: FineTile = {
        ...abs,
        ...world(abs),
        level: 2,
        continent: c.id,
        area: a.id,
        cell: key(add(C, cp)),
        height,
        valley: v !== undefined,
        river: v === 0,
        coast: fineCoast.has(k),
        isthmus: isthmusLocal.has(key(cp)),
        citedBy: a.citedBy,
        depth: a.maxDepth,
        recentRatio: a.recentRatio,
        decisionCount: a.decisionCount,
      }
      tiles.push(tile)
      land.set(key(abs), tile)

      for (const [idx, m] of children(s).entries()) {
        const mk = key(m)
        const owner = ownerOf3.get(mk) ?? (tile.isthmus ? c.id : undefined)
        if (owner === undefined) continue
        const am = stats.get(owner) ?? seat
        const mAbs = add(nest(F), m)
        const mw = world(mAbs, L3)
        level3.push({
          ...mAbs,
          x: mw.x,
          z: mw.z,
          level: 3,
          parentTile: key(abs),
          cell: tile.cell,
          continent: c.id,
          area: owner,
          county: countyOf3.get(mk) ?? owner,
          region: deepestOf3.get(mk) ?? owner,
          height: Math.max(0.14, height + (hash(c.id + key(mAbs) + 'l3') - 0.45) * 0.08 + (idx === 0 ? 0.04 : 0)),
          valley: tile.valley,
          river: tile.river,
          coast: tile.coast,
          citedBy: am.citedBy,
          depth: Math.max(2, am.maxDepth),
          recentRatio: am.recentRatio,
        })
      }
    }

    // Roads = Orchestration Hierarchy strictly (parent -> child threads), between neighbours: a long one would rule the land in straight lines
    for (const n of local) {
      const p = n.parent ? byID.get(n.parent) : undefined
      if (!p) continue
      const from: Axial = p.local
      if (key(from) === key(n.local) || !fine.has(key(from)) || !fine.has(key(n.local))) continue
      const points = shortest(from, q => key(q) === key(n.local), fine, q => 1 + (valley.get(key(q)) === 0 ? 6 : 0))
      if (points.length > ROAD_MAX_TILES) continue
      roads.push({ continent: c.id, from: p.id, to: n.id, points: points.map(q => add(F, q)) })
    }

    const elevationAt = (p: WorldXZ): number => fineHeight.get(key(parent(unworld(p, L3)))) ?? 0.5
    const seatCentre = shape.regions.get(c.id)!.centre

    // Emit every land-owning region at every depth (continent 0, country 1, county 2, estate 3+).
    const cityCountsByRegion = new Map<string, number>()
    for (const f of local) {
      let cur = f.regionId
      while (cur) {
        cityCountsByRegion.set(cur, (cityCountsByRegion.get(cur) ?? 0) + 1)
        cur = shape.regions.get(cur)?.parentId ?? undefined
      }
    }
    for (const [rid, r] of [...shape.regions.entries()].sort((a, b) => a[1].depth - b[1].depth || cmp(a[0], b[0]))) {
      const tn = tree.byId.get(rid)
      const ai = areaInputById.get(rid)
      const isRoot = rid === c.id
      placedRegions.push({
        id: rid,
        uid: tn?.uid || ai?.uid || (isRoot ? c.uid || c.id : rid),
        name: isRoot ? c.name : (ai?.name || tn?.name || rid.split('/').at(-1) || rid),
        continent: c.id,
        parentId: r.parentId,
        depth: r.depth,
        pre: tn?.pre ?? 0,
        post: tn?.post ?? 0,
        mass: isRoot ? c.total : (tn?.mass ?? ai?.mass ?? 1),
        cities: isRoot ? c.cities : (cityCountsByRegion.get(rid) ?? ai?.cities ?? 0),
        citers: tn?.citers ?? 0,
        subtreeCiters: isRoot ? (tn?.subtreeCiters ?? contCited) : (tn?.subtreeCiters ?? ai?.citedBy ?? 0),
        cells: r.cells.length,
        extent: Math.sqrt(r.cells.length * L3_CELL_AREA),
        x: O.x + r.centre.x,
        z: O.z + r.centre.z,
        elevation: elevationAt(r.centre),
        recentRatio: tn?.recentRatio ?? ai?.recentRatio ?? c.recentRatio ?? 0,
        shared: Boolean(c.shared || ai?.shared),
      })
    }

    // Emit every plain (non-Shuttle) fiber placed in this continent.
    const cTreeNodes = contTreeNodes.get(c.id) ?? []
    const countryOf = (regionId: string): string => {
      let cur = regionId
      while (cur && cur !== c.id) {
        const reg = shape.regions.get(cur)
        if (!reg) break
        if (reg.depth === 1) return reg.id
        cur = reg.parentId ?? c.id
      }
      return c.id
    }
    for (const tn of cTreeNodes) {
      if (!tn.isFiber || cityIdSet.has(tn.id)) continue
      const s = shape.sites.get(tn.id)
      if (!s) continue
      const regionId = shape.fiberRegion.get(tn.id) ?? c.id
      const at = { x: O.x + s.x, z: O.z + s.z }
      const abs = unworld(at)
      plainFibers.push({
        isPlainFiber: true,
        id: tn.id,
        uid: tn.uid,
        name: tn.name,
        continent: c.id,
        area: countryOf(regionId),
        regionId,
        parentId: tn.parentId,
        depth: tn.depth,
        pre: tn.pre,
        post: tn.post,
        status: tn.status || 'open',
        isDirectory: tn.isDirectory,
        isDecision: tn.isDecision,
        citers: tn.citers,
        subtreeCiters: tn.subtreeCiters,
        recency: tn.recency,
        ...abs,
        ...at,
        elevation: elevationAt(s),
        shared: Boolean(c.shared),
        hamletId: shape.fiberHamlet.get(tn.id),
      })
    }

    const areas: PlacedArea[] = inputs
      .slice()
      .sort((a, b) => cmp(a.id, b.id))
      .map(a => {
      const r = a.id !== c.id ? shape.regions.get(a.id) : undefined
      const at = r?.centre ?? seatCentre
      return {
        ...a,
        citedBy: a.citedBy || 0,
        maxDepth: a.maxDepth || 0,
        topLevelBreadth: a.topLevelBreadth || 1,
        decisionCount: a.decisionCount || 0,
        recentRatio: a.recentRatio ?? c.recentRatio ?? 0,
        cells: r?.cells.length ?? 0,
        x: O.x + at.x,
        z: O.z + at.z,
        elevation: elevationAt(at),
        extent: r ? Math.sqrt(r.cells.length * L3_CELL_AREA) : 0,
      }
    })

    const peakVal = fine.size ? Math.max(...[...fine.keys()].map(k => fineHeight.get(k) ?? 0.3)) : 0.3
    const placedCont: PlacedContinent = {
      id: c.id,
      name: c.name,
      kind: c.kind,
      shared: Boolean(c.shared),
      stores: c.stores,
      total: c.total,
      cities: c.cities,
      maxDepth: c.maxDepth,
      decisionCount: c.decisionCount,
      recentRatio: c.recentRatio,
      lastUpdated: c.lastUpdated,
      sea: c.sea,
      biome: c.biome,
      topLevelBreadth: c.topLevelBreadth,
      coarse: c.coarse,
      rc: c.rc,
      q: c.q,
      r: c.r,
      fq: F.q,
      fr: F.r,
      ...world(F),
      areas,
      highland,
      citedBy: contCited,
      fibers: local,
      peak: peakVal,
      land: fine.size,
    }
    placedContinents.push(placedCont)
    placedContById.set(c.id, placedCont)
  }

  // ---- Pass 3: Overland Stone Roads crossing each Isthmus Peninsula ----
  for (const isth of isthmuses) {
    const cA = placedContById.get(isth.a)
    const cB = placedContById.get(isth.b)
    if (!cA || !cB) continue
    const pairFine = new Map<string, FineTile>()
    for (const t of tiles) if (t.continent === cA.id || t.continent === cB.id) pairFine.set(key(t), t)
    const midCell = isth.cells[Math.floor(isth.cells.length / 2)]
    const midFine = nest(midCell)
    const pickHub = (c: PlacedContinent): { id?: string; q: number; r: number } => {
      if (c.fibers.length) {
        return c.fibers.slice().sort((x, y) => distance(x, midFine) - distance(y, midFine) || cmp(x.id, y.id))[0]
      }
      return nest({ q: c.q, r: c.r })
    }
    const hubA = pickHub(cA)
    const hubB = pickHub(cB)
    const startPt: Axial = { q: hubA.q, r: hubA.r }
    const goalPt: Axial = { q: hubB.q, r: hubB.r }
    if (pairFine.has(key(startPt)) && pairFine.has(key(goalPt)) && key(startPt) !== key(goalPt)) {
      try {
        const path = shortest(
          startPt,
          p => key(p) === key(goalPt),
          pairFine,
          p => {
            const t = pairFine.get(key(p))
            return (t?.isthmus ? 0.75 : 1.1) + (t?.river ? 4 : 0) + (t?.coast ? 0.4 : 0)
          },
        )
        isth.road = path
        roads.push({
          continent: cA.id,
          toContinent: cB.id,
          isthmus: true,
          from: hubA.id || cA.id,
          to: hubB.id || cB.id,
          points: path,
        })
      } catch {
        // Ignore if no land path connects hubs.
      }
    }
  }

  // ---- Pass 4: Cross-Ocean Sea Lanes between distinct sea-separated landmasses ----
  const DASH_CYCLE = 1.8
  const HALF_STEP = DASH_CYCLE / 2
  const lanes: SeaLane[] = []
  const crossOceanLinks = domain
    .filter(l => !isthmusPairSet.has(pairKey(l.a, l.b)) && l.w >= 2)
    .map(l => (cmp(l.a, l.b) <= 0 ? l : { ...l, a: l.b, b: l.a }))
    .sort((a, b) => b.w - a.w || cmp(pairKey(a.a, a.b), pairKey(b.a, b.b)))
    .slice(0, laneCount)

  for (const l of crossOceanLinks) {
    const A = placedContById.get(l.a)
    const B = placedContById.get(l.b)
    if (!A || !B) continue
    const shoresA = tiles.filter(t => t.continent === A.id && t.coast && !t.isthmus)
    const shoresB = tiles.filter(t => t.continent === B.id && t.coast && !t.isthmus)
    if (!shoresA.length || !shoresB.length) continue
    const topA = shoresA
      .slice()
      .sort((x, y) => Math.hypot(x.x - B.x, x.z - B.z) - Math.hypot(y.x - B.x, y.z - B.z))
      .slice(0, 12)
    const topB = shoresB
      .slice()
      .sort((x, y) => Math.hypot(x.x - A.x, x.z - A.z) - Math.hypot(y.x - A.x, y.z - A.z))
      .slice(0, 12)

    const sampleArc = (a: WorldXZ, b: WorldXZ, sign: number, mag = 0.16) => {
      const dx = b.x - a.x
      const dz = b.z - a.z
      const len = Math.hypot(dx, dz) || 1
      const bend = sign * mag * len
      const cx = (a.x + b.x) / 2 - (dz / len) * bend
      const cz = (a.z + b.z) / 2 + (dx / len) * bend
      const evalArc = (t: number): WorldXZ => ({
        x: (1 - t) ** 2 * a.x + 2 * (1 - t) * t * cx + t * t * b.x,
        z: (1 - t) ** 2 * a.z + 2 * (1 - t) * t * cz + t * t * b.z,
      })
      const SAMPLES = 256
      const cum = [0]
      const ts = [0]
      let prev = evalArc(0)
      let totalLen = 0
      for (let i = 1; i <= SAMPLES; i++) {
        const t = i / SAMPLES
        const cur = evalArc(t)
        totalLen += Math.hypot(cur.x - prev.x, cur.z - prev.z)
        cum.push(totalLen)
        ts.push(t)
        prev = cur
      }
      const steps = Math.max(6, Math.round(totalLen / HALF_STEP))
      const stepLen = totalLen / steps
      const points: SeaLanePoint[] = []
      let si = 0
      let seaCount = 0
      let landHits = 0
      for (let i = 0; i <= steps; i++) {
        const targetS = i * stepLen
        while (si < SAMPLES - 1 && cum[si + 1] < targetS) si++
        const seg = cum[si + 1] - cum[si]
        const frac = seg > 1e-9 ? (targetS - cum[si]) / seg : 0
        const t = ts[si] + frac * (ts[si + 1] - ts[si])
        const { x, z } = evalArc(t)
        const cell = unworld({ x, z })
        const isSea = !land.has(key(cell)) && !DIRECTIONS.some(([q, r]) => land.has(key(add(cell, { q, r }))))
        if (isSea) seaCount++
        else if (i > 1 && i < steps - 1) landHits++
        points.push({ x, z, sea: isSea })
      }
      const score = seaCount * 3 - landHits * 18 - totalLen * 0.35
      return { totalLen, stepLen, points, seaCount, landHits, score }
    }

    const pref = hash(pairKey(l.a, l.b)) > 0.5 ? 1 : -1
    let best: ReturnType<typeof sampleArc> | null = null
    for (let ia = 0; ia < topA.length; ia += 3) {
      for (let ib = 0; ib < topB.length; ib += 3) {
        for (const sign of [pref, -pref]) {
          const cand = sampleArc(topA[ia], topB[ib], sign, 0.16)
          if (!best || cand.score > best.score) best = cand
        }
      }
    }
    if (best) {
      lanes.push({
        a: l.a,
        b: l.b,
        weight: l.w,
        arcLength: Number(best.totalLen.toFixed(2)),
        step: Number(best.stepLen.toFixed(3)),
        points: best.points,
      })
    }
  }

  return {
    continents: placedContinents,
    fibers,
    regions: placedRegions,
    plainFibers,
    tiles,
    cells,
    level1: cells,
    level2: tiles,
    level3,
    roads,
    rivers,
    lanes,
    isthmuses,
    heightMode,
  }
}
