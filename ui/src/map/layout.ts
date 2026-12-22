// Pure axial geometry for the whole-loom atlas. Three aperture-4 LOD tiers,
// one orientation: level-1 coarse cells dilate by 2 into level-2 fine tiles,
// and deep nested level-2 tiles dilate by 2 again into level-3 micro-hexes
// (determinant four per tier, zero rotation at every scale).
import {
  L3_CELL_AREA,
  continentLandCount,
  hashUid,
  partitionContinent,
  type LandCell,
  type PartitionNode,
  type SiblingLink,
} from './partition.js'
import { territories, type Territory } from './continents.js'
import { sail } from './lanes.js'
import { buildFiberTree, type FiberTree, type TreeNode } from './tree.js'
import type {
  AreaInput,
  AtlasLayout,
  Axial,
  BiomeId,
  CityInput,
  FineTile,
  GraphLink,
  MapConfig,
  LandHex,
  PlacedArea,
  PlacedCity,
  PlacedContinent,
  PlacedPlainFiber,
  PlacedRegion,
  SeaLane,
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
  return out.sort((a, b) => distance(a) - distance(b) || Math.atan2(world(a).z, world(a).x) - Math.atan2(world(b).z, world(b).x))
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
  const keyed = items.map((item) => ({ item, b: birth(item), k: String(item.uid || item.id) }))
  keyed.sort((a, b) => cmpNum(a.b, b.b) || cmp(a.k, b.k))
  return keyed.map((x) => x.item)
}
const add = (a: Axial, b: Axial): Axial => ({ q: a.q + b.q, r: a.r + b.r })
const sub = (a: Axial, b: Axial): Axial => ({ q: a.q - b.q, r: a.r - b.r })
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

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

/** Resolve a continent's biome from a continent lookup map or deterministic fallback hash. */
export function biomeOf(continentId: string | undefined, contMap?: ReadonlyMap<string, { biome?: BiomeId }>): BiomeId {
  if (!continentId) return 'mediterranean'
  const mapped = contMap?.get(continentId)?.biome
  if (mapped) return mapped
  return normalizeBiome(undefined, continentId)
}

export interface LayoutOptions {
  lanes?: number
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

const middleOf = (points: readonly WorldXZ[]): WorldXZ => ({
  x: points.reduce((s, p) => s + p.x, 0) / points.length,
  z: points.reduce((s, p) => s + p.z, 0) / points.length,
})

/** Where a cell lies once borders are bent to wander as rivers and ridges do. */
function bend(p: WorldXZ, uid: string): WorldXZ {
  const a = 2 * Math.PI * hash(`bend:${uid}`)
  return {
    x: p.x + 1.1 * Math.sin(p.z * 0.55 + a) + 0.5 * Math.sin(p.z * 1.7 + p.x * 0.8 + 2 * a),
    z: p.z + 1.1 * Math.sin(p.x * 0.6 + 2 * a) + 0.5 * Math.sin(p.x * 1.6 - p.z * 0.7 + a),
  }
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
  tiles: readonly Axial[],
): string {
  const sortedNodes = [...contNodes].sort((a, b) => cmp(a.id, b.id))
  const own = areas.filter((a) => a.id !== c.id).sort((a, b) => cmp(a.id, b.id))
  const sortedCities = [...cities].sort((a, b) => cmp(a.id, b.id))
  const sortedLinks = links
    .map((l) => (cmp(l.a, l.b) <= 0 ? [l.a, l.b, l.weight] : [l.b, l.a, l.weight]) as [string, string, number])
    .sort((x, y) => cmp(x[0], y[0]) || cmp(x[1], y[1]) || x[2] - y[2])
  return hashString(
    JSON.stringify([
      c.id,
      c.uid || c.id,
      c.total,
      sortedNodes.map((n) => [n.id, n.uid, n.parentId, n.mass, n.born, n.isDirectory ? 1 : 0, n.isFiber ? 1 : 0]),
      own.map((a) => [a.id, a.uid || a.id, a.mass, a.bornAt]),
      sortedCities.map((n) => [n.id, n.uid || n.id, n.area, n.createdAt]),
      sortedLinks,
      tiles.map(key),
    ]),
  )
}

/**
 * A continent's nested regions at every depth, on the tiles its landmass gives
 * it (`territories`), about 1.05 L3 cells per fiber; every directory big enough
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
  tiles: readonly Axial[],
): ContinentShape {
  const uid = c.uid || c.id
  const land3 = tiles.flatMap((t) => children(t))
  const index = new Map(land3.map((m, i) => [key(m), i]))
  const cells: LandCell[] = land3.map((m) => ({
    ...world(m, L3),
    neighbors: DIRECTIONS.map(([dq, dr]) => index.get(key({ q: m.q + dq, r: m.r + dr }))).filter(
      (i): i is number => i !== undefined,
    ),
  }))

  const nodeById = new Map<string, TreeNode>(contNodes.map((n) => [n.id, n]))
  const nodeByIndex = new Map<number, TreeNode>(contNodes.map((n) => [n.index, n]))
  const dirNodes: PartitionNode[] = []
  const seenDirs = new Set<string>()
  const rootNode = nodeById.get(c.id)
  const ownAreas = areas.filter((a) => a.id !== c.id)

  // Ensure root node and every directory node at every depth are handed to partitionContinent.
  if (rootNode) {
    const dirMassSum = rootNode.children.reduce((acc, idx) => {
      const ch = nodeByIndex.get(idx)
      return acc + (ch && ch.isDirectory ? ch.mass : 0)
    }, 0)
    const dirIds = new Set(contNodes.filter((n) => n.isDirectory).map((n) => n.id))
    const seatCities = cities.filter((n) => n.area === c.id || !dirIds.has(n.area)).length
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
    const dirIds = new Set(ownAreas.filter((a) => a.mass > 1).map((a) => a.id))
    const childMassSum = ownAreas.reduce((acc, a) => acc + (a.mass > 1 ? a.mass : 0), 0)
    const seatCities = cities.filter((n) => n.area === c.id || !dirIds.has(n.area)).length
    const rootMass = seatCities > 0 ? Math.max(c.total, childMassSum + seatCities) : c.total
    dirNodes.push({ id: c.id, uid, mass: rootMass, born: 0, parent: null, isDirectory: true })
    seenDirs.add(c.id)
    for (const a of ownAreas) {
      dirNodes.push({ id: a.id, uid: a.uid || a.id, mass: a.mass, born: birth(a), parent: c.id })
      seenDirs.add(a.id)
    }
  }

  // Recurse at every depth (seats, hamlets < 2 cells, no subdivision < 8 cells).
  const part = partitionContinent(
    cells.map((cell) => ({ ...cell, ...bend(cell, uid) })),
    dirNodes,
    siblings,
  )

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
    const allInside = new Set(allIdx.map((i) => key(land3[i])))
    const centre = clampIn(allIdx, allInside, middleOf(allIdx.map((i) => cells[i])))
    const sIdx = pr.seatCells.length > 0 ? [...pr.seatCells] : allIdx
    const sInside = pr.seatCells.length > 0 ? new Set(sIdx.map((i) => key(land3[i]))) : allInside
    const seatCentre = pr.seatCells.length > 0 ? clampIn(sIdx, sInside, middleOf(sIdx.map((i) => cells[i]))) : centre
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
    const inside = new Set(seatIdx.map((i) => key(land3[i])))
    const gap = seatSpacing(seatIdx.length, members.length)
    const clamp = (p: WorldXZ): WorldXZ => clampIn(seatIdx, inside, p, gap * 0.5)
    const centre = r.seatCentre
    const seatRad = Math.sqrt((seatIdx.length * L3_CELL_AREA) / Math.PI)
    const maxSeedR = 0.85 * seatRad

    // Order: directory index hall at centre, then direct seat fibers and hamlets in birth/uid order.
    const indexMember = members.find((m) => m.isIndexHall)
    const direct = members
      .filter((m) => !m.isIndexHall && !m.hamletId)
      .sort((a, b) => cmpNum(a.born, b.born) || cmp(a.uid, b.uid))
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

  return { land3, owner: depth1, county: depth2, deepest, regions, sites, fiberRegion, fiberHamlet }
}

/** The owner most of `ids` share, the first-seen on a tie. */

/** Land for `total` fibers, in tiles: stepped, so a day's notes rarely move a coast. */
function tilesFor(total: number): number {
  const need = continentLandCount(total) / 4
  return Math.ceil(12 * Math.pow(1.06, Math.ceil(Math.log(need / 12) / Math.log(1.06) - 1e-9)))
}

/**
 * Every fiber on its own ground. Each store's countries (`continents` here, one
 * per top-level store) share a few landmasses by what they cite (`territories`);
 * inside each, every directory big enough owns land and every building stands in
 * its directory's. Nothing depends on input order, a thread's state or its host.
 */
export function layout(
  bundle: TerrainBundle,
  { lanes: laneCount = 10, mapConfig: optMapConfig, shapes: shapeCache }: LayoutOptions = {},
): AtlasLayout {
  const cities = bundle.cities || []
  if (new Set(cities.map((n) => n.id)).size !== cities.length) throw new Error('Duplicate city id')
  const inputs = [...(bundle.continents || [])].sort((a, b) => cmpNum(birth(a), birth(b)) || cmp(a.uid || a.id, b.uid || b.id))
  const tree: FiberTree = buildFiberTree(bundle)
  const nodesBy = groupBy(tree.byPre, (n) => n.continent)
  const areasBy = groupBy(bundle.areas || [], (a) => a.continent)
  // A continent listed with no entries of its own is one entry: itself.
  for (const c of inputs) if (!areasBy.has(c.id)) areasBy.set(c.id, [{ ...c, continent: c.id, mass: Math.max(1, c.total) }])
  const citiesBy = groupBy(cities, (n) => n.continent)
  if ([...citiesBy.keys()].some((id) => !inputs.some((c) => c.id === id))) throw new Error('Unknown continent in input')
  const siblingsBy = new Map<string, SiblingLink[]>(inputs.map((c) => [c.id, []]))
  for (const c of inputs) {
    const own = new Set(
      areasBy
        .get(c.id)!
        .filter((a) => a.id !== c.id)
        .map((a) => a.id),
    )
    for (const l of bundle.areaLinks || [])
      if (own.has(l.a) && own.has(l.b)) siblingsBy.get(c.id)!.push({ a: l.a, b: l.b, weight: l.w })
  }
  for (const [ia, ib, w] of bundle.treeLinks || []) {
    const a = tree.nodes[ia]
    const b = tree.nodes[ib]
    if (a && b && a.continent === b.continent) siblingsBy.get(a.continent)?.push({ a: a.id, b: b.id, weight: w })
  }

  const links = bundle.domainLinks || []
  const land = new Map(
    territories(
      inputs.map((c) => ({ id: c.id, uid: c.uid || c.id, born: birth(c), tiles: tilesFor(c.total) })),
      links,
    ).map((t) => [t.id, t]),
  )
  const isLand = new Set([...land.values()].flatMap((t) => t.tiles.map(key)))
  for (const id of shapeCache?.keys() ?? []) if (!land.has(id)) shapeCache!.delete(id)

  const seas = (optMapConfig ?? bundle.mapConfig)?.seas
  const continents: PlacedContinent[] = []
  const fibers: PlacedCity[] = []
  const regions: PlacedRegion[] = []
  const plainFibers: PlacedPlainFiber[] = []
  const tiles: FineTile[] = []
  const cells: LandHex[] = []
  const cityIds = new Set(cities.map((n) => n.id))

  for (const c of inputs) {
    const own = land.get(c.id)!
    // Its middle tile is its origin, so its shape is the same wherever its landmass is moored.
    const mid = middleOf(own.tiles.map((t) => world(t)))
    const F = own.tiles.reduce((best, t) => (gap(world(t), mid) < gap(world(best), mid) ? t : best))
    const O = world(F)
    const local = own.tiles.map((t) => sub(t, F))
    const nodes = nodesBy.get(c.id) ?? []
    const entries = areasBy.get(c.id)!
    const threads = citiesBy.get(c.id) ?? []
    const siblings = siblingsBy.get(c.id)!
    const k = shapeKey(c, nodes, entries, threads, siblings, local)
    let shape = shapeCache?.get(c.id)?.key === k ? shapeCache.get(c.id)!.shape : undefined
    if (!shape) {
      shape = shapeContinent(c, nodes, entries, threads, siblings, local)
      shapeCache?.set(c.id, { key: k, shape })
    }

    const depth0 = c.id.split('/').length
    const placed: PlacedCity[] = sortEldest(threads).map((n) => {
      const s = shape.sites.get(n.id)!
      const at = { x: O.x + s.x, z: O.z + s.z }
      const node = tree.byId.get(n.id)
      return {
        ...n,
        depth: node ? node.depth : (n.depth ?? Math.max(0, n.id.split('/').length - depth0)),
        regionId: shape.fiberRegion.get(n.id) ?? n.area,
        pre: node?.pre,
        post: node?.post,
        ...unworld(at),
        ...at,
        shared: Boolean(c.shared),
      }
    })
    fibers.push(...placed)

    shape.land3.forEach((m, i) => {
      const abs = add(nest(F), m)
      cells.push({
        ...abs,
        ...world(abs, L3),
        continent: c.id,
        area: shape.owner[i]!,
        county: shape.county[i]!,
        region: shape.deepest[i]!,
      })
    })
    own.tiles.forEach((t, i) => {
      // A tile is the country's that holds most of its four cells.
      const owners = shape.owner.slice(i * 4, i * 4 + 4)
      const area = owners.reduce((a, b) => (count(owners, b) > count(owners, a) ? b : a))
      tiles.push({
        ...t,
        ...world(t),
        continent: c.id,
        area,
        landmass: own.continent,
        coast: DIRECTIONS.some(([q, r]) => !isLand.has(key(add(t, { q, r })))),
      })
    })

    const threadsIn = new Map<string, number>()
    for (const f of placed)
      for (let r: string | undefined = f.regionId; r; r = shape.regions.get(r)?.parentId ?? undefined)
        threadsIn.set(r, (threadsIn.get(r) ?? 0) + 1)
    const entryById = new Map(entries.map((a) => [a.id, a]))
    const cited = c.citedBy ?? entries.reduce((s, a) => s + (a.citedBy || 0), 0)
    for (const [id, r] of [...shape.regions].sort((a, b) => a[1].depth - b[1].depth || cmp(a[0], b[0]))) {
      const node = tree.byId.get(id)
      const entry = entryById.get(id)
      const root = id === c.id
      regions.push({
        id,
        uid: node?.uid || entry?.uid || (root ? c.uid || c.id : id),
        name: root ? c.name : entry?.name || node?.name || id.split('/').at(-1) || id,
        continent: c.id,
        parentId: r.parentId,
        depth: r.depth,
        pre: node?.pre ?? 0,
        post: node?.post ?? 0,
        mass: root ? c.total : (node?.mass ?? entry?.mass ?? 1),
        cities: root ? c.cities : (threadsIn.get(id) ?? entry?.cities ?? 0),
        citers: node?.citers ?? 0,
        subtreeCiters: root ? (node?.subtreeCiters ?? cited) : (node?.subtreeCiters ?? entry?.citedBy ?? 0),
        cells: r.cells.length,
        extent: Math.sqrt(r.cells.length * L3_CELL_AREA),
        x: O.x + r.centre.x,
        z: O.z + r.centre.z,
        recentRatio: node?.recentRatio ?? entry?.recentRatio ?? c.recentRatio ?? 0,
        shared: Boolean(c.shared || entry?.shared),
      })
    }

    const countryOf = (id: string): string => {
      for (let r = shape.regions.get(id); r && r.id !== c.id; r = shape.regions.get(r.parentId ?? c.id))
        if (r.depth === 1) return r.id
      return c.id
    }
    for (const node of nodes) {
      const s = node.isFiber && !cityIds.has(node.id) ? shape.sites.get(node.id) : undefined
      if (!s) continue
      const regionId = shape.fiberRegion.get(node.id) ?? c.id
      const at = { x: O.x + s.x, z: O.z + s.z }
      plainFibers.push({
        isPlainFiber: true,
        id: node.id,
        uid: node.uid,
        name: node.name,
        continent: c.id,
        area: countryOf(regionId),
        regionId,
        parentId: node.parentId,
        depth: node.depth,
        pre: node.pre,
        post: node.post,
        status: node.status || 'open',
        isDirectory: node.isDirectory,
        isDecision: node.isDecision,
        citers: node.citers,
        subtreeCiters: node.subtreeCiters,
        recency: node.recency,
        ...unworld(at),
        ...at,
        shared: Boolean(c.shared),
        hamletId: shape.fiberHamlet.get(node.id),
      })
    }

    const seat = shape.regions.get(c.id)!.centre
    const areas: PlacedArea[] = [...entries]
      .sort((a, b) => cmp(a.id, b.id))
      .map((a) => {
        const r = a.id === c.id ? undefined : shape.regions.get(a.id)
        const at = r?.centre ?? seat
        return {
          ...a,
          uid: a.uid || tree.byId.get(a.id)?.uid,
          citedBy: a.citedBy || 0,
          maxDepth: a.maxDepth || 0,
          topLevelBreadth: a.topLevelBreadth || 1,
          decisionCount: a.decisionCount || 0,
          recentRatio: a.recentRatio ?? c.recentRatio ?? 0,
          cells: r?.cells.length ?? 0,
          x: O.x + at.x,
          z: O.z + at.z,
          extent: r ? Math.sqrt(r.cells.length * L3_CELL_AREA) : 0,
        }
      })
    const sea = seas?.[c.id]
    const label = typeof sea === 'string' ? sea : (sea?.biome ?? sea?.sea)
    continents.push({
      ...c,
      biome: normalizeBiome(label, c.id),
      topLevelBreadth: c.topLevelBreadth ?? entries.length,
      landmass: own.continent,
      ...F,
      ...O,
      reach: Math.max(...own.tiles.map((t) => Math.sqrt(gap(world(t), O)))),
      areas,
      citedBy: cited,
      fibers: placed,
      land: own.tiles.length,
    })
  }

  return { continents, fibers, regions, plainFibers, tiles, cells, lanes: lanesOver(links, land, isLand, laneCount) }
}

/** The strongest ties between landmasses, each as a way over the sea. */
function lanesOver(
  links: readonly GraphLink[],
  land: ReadonlyMap<string, Territory>,
  isLand: ReadonlySet<string>,
  count: number,
): SeaLane[] {
  const shore = (id: string): Axial[] =>
    land.get(id)!.tiles.filter((t) => DIRECTIONS.some(([q, r]) => !isLand.has(key(add(t, { q, r })))))
  return links
    .filter((l) => l.w >= 2 && land.has(l.a) && land.has(l.b) && land.get(l.a)!.continent !== land.get(l.b)!.continent)
    .map((l) => (cmp(l.a, l.b) <= 0 ? l : { ...l, a: l.b, b: l.a }))
    .sort((x, y) => y.w - x.w || cmp(x.a, y.a) || cmp(x.b, y.b))
    .slice(0, count)
    .flatMap((l) => {
      const points = sail(shore(l.a), shore(l.b), isLand)
      return points ? [{ a: l.a, b: l.b, weight: l.w, points }] : []
    })
}

const gap = (a: WorldXZ, b: WorldXZ): number => (a.x - b.x) ** 2 + (a.z - b.z) ** 2
const count = (all: readonly string[], one: string): number => all.reduce((n, x) => n + (x === one ? 1 : 0), 0)

function groupBy<T>(items: readonly T[], of: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>()
  for (const item of items) {
    const list = out.get(of(item))
    if (list) list.push(item)
    else out.set(of(item), [item])
  }
  return out
}
