import type { SwarmSummary } from '../board/swarmTypes.js'

/** A worker's own words on its light: what it is trying to figure out, the choice it is least sure of, and when it said so (ms). */
export interface Thinking {
  text: string
  unsure?: string
  at: number
}

export type CityState = 'working' | 'ask' | 'review' | 'resting' | 'draft' | 'closed'
export type LightingMode = 'auto' | 'day' | 'night'

export interface Axial {
  q: number
  r: number
}

export interface WorldXZ {
  x: number
  z: number
}

export interface MapConfig {
  /** Continents whose threads ask someone else: an ask there shows as resting, so nothing counts it or points to it. */
  quiet?: string[]
}

export interface FiberItem {
  id: string
  name: string
  status?: string
  citedBy?: number
}

export interface OriginInfo {
  stale?: boolean
  fibers?: number
}

export interface ContinentInput {
  id: string
  /** The ULID of the fiber at the continent's path; absent when it has no fiber of its own. */
  uid?: string
  /** When that fiber was born (ISO). */
  bornAt?: string
  name: string
  kind: 'project' | 'guild' | 'shoals' | string
  shared?: boolean
  stores?: string[]
  total: number
  cities: number
  citedBy?: number
  maxDepth?: number
  topLevelBreadth?: number
  decisionCount?: number
  recentRatio?: number
  lastUpdated?: string | null
}

export interface AreaInput {
  id: string
  /** The ULID of the fiber at the directory's path; absent when it has no fiber of its own. */
  uid?: string
  /** When that fiber was born (ISO). */
  bornAt?: string
  name: string
  continent: string
  mass: number
  cities: number
  shared?: boolean
  citedBy?: number
  maxDepth?: number
  topLevelBreadth?: number
  decisionCount?: number
  recentRatio?: number
  lastUpdated?: string | null
  sampleFibers?: string[]
  fiberItems?: FiberItem[]
}

export interface CityInput {
  id: string
  uid?: string
  nid?: string
  name: string
  continent: string
  area: string
  parent?: string | null
  depth?: number
  citedBy?: number
  state: CityState | string
  column?: string
  turn?: string
  status?: string
  horizon?: string
  kind?: string
  tempered?: boolean
  host?: string
  origin?: string
  channel?: string
  agent?: string
  outcome?: string
  summary?: string
  createdAt?: string
  isOrchestrator?: boolean
  hasTapestry?: boolean
  rexSession?: string
  /** Whether the owner holds a worker for the thread. */
  live?: boolean
  /** The worker's open question, in its words, and when it asked (ms). */
  askText?: string
  askAt?: number
  /** What the worker says it is working out, in its words. */
  thinking?: Thinking
  /** What the live worker is doing (`working`, `waiting`, `attention`: at a permission prompt) and since when (ms). */
  phase?: string
  phaseSince?: number
  /** Where the constitution's worker runs, on its host. */
  projectDir?: string
  /** Live Antigravity `/swarm` summary stamped onto a running coordinator. */
  swarm?: SwarmSummary
  /** True when the fiber's `shuttle:` block configures `/swarm`. */
  shuttleSwarm?: boolean
}

export interface GraphLink {
  a: string
  b: string
  w: number
}

/**
 * Compact wire row in `/api/v1/map/terrain`'s `tree`:
 * `[parentIndex, segment, name, uid, citers, status, flags, recency, bornDay, subtreeCiters?]`
 */
export type TreeRow = readonly [
  parentIndex: number,
  segment: string,
  name: string,
  uid: string,
  citers: number,
  status: string,
  flags: number,
  recency: number,
  bornDay: number,
  subtreeCiters?: number,
]

/** Depth >= 2 sibling directory link: `[treeIdxA, treeIdxB, weight]`. */
export type TreeLink = readonly [number, number, number]

export interface CiterItem {
  id: string
  name: string
  uid?: string | null
  host?: string | null
  state?: string
  isThread?: boolean
  citers: number
  count: number
}

export interface CitersResponse {
  id: string
  isDirectory: boolean
  total: number
  citers: CiterItem[]
}

export interface TerrainBundle {
  generatedAt?: string
  origins?: Record<string, OriginInfo>
  continents: ContinentInput[]
  areas: AreaInput[]
  cities: CityInput[]
  areaLinks: GraphLink[]
  domainLinks: GraphLink[]
  tree?: TreeRow[]
  treeLinks?: TreeLink[]
  mapConfig?: MapConfig
}

/**
 * A depth-1 entry of a continent. A directory big enough owns land: a country,
 * one connected piece of its continent. A plain fiber, or a directory too small
 * for land, stands in its continent's seat.
 */
export interface PlacedArea extends AreaInput {
  citedBy: number
  maxDepth: number
  topLevelBreadth: number
  decisionCount: number
  recentRatio: number
  /** L3 cells of its own land; 0 when it stands in the seat. */
  cells: number
  /** Where its name goes: inside its land (or the seat), near the middle. */
  x: number
  z: number
  /** Its land's size across in world units, the square root of its area (0 without land). */
  extent: number
}

export interface PlacedCity extends CityInput {
  isTile?: false
  isContinent?: false
  isPlainFiber?: false
  depth: number
  /** Deepest land-owning region id containing this thread. */
  regionId?: string
  /** DFS pre/post numbers in the fiber tree. */
  pre?: number
  post?: number
  q: number
  r: number
  x: number
  z: number
  shared: boolean
}

/** A region at any depth (continent 0, country 1, county 2, estate 3+) that owns land. */
export interface PlacedRegion {
  id: string
  uid: string
  name: string
  continent: string
  parentId: string | null
  depth: number
  pre: number
  post: number
  mass: number
  cities: number
  /** Own index fiber external citers (if an index fiber exists at this path). */
  citers: number
  /** Subtree external citers (matches `/api/v1/map/citers?id=<id>`). */
  subtreeCiters: number
  cells: number
  extent: number
  x: number
  z: number
  recentRatio: number
  shared: boolean
}

/** A plain (non-Shuttle) fiber placed on the map inside its own region's seat. */
export interface PlacedPlainFiber {
  isPlainFiber: true
  isTile?: false
  isContinent?: false
  id: string
  uid: string
  name: string
  continent: string
  /** Depth-1 country id (or continent id for the continent's seat). */
  area: string
  /** Deepest land-owning region id containing this fiber. */
  regionId: string
  parentId: string | null
  depth: number
  pre: number
  post: number
  status: string
  isDirectory: boolean
  isDecision: boolean
  citers: number
  subtreeCiters: number
  recency: number
  q: number
  r: number
  x: number
  z: number
  shared: boolean
  hamletId?: string
}

/** One top-level store's land, called a continent since it once stood alone: now it may share a landmass. */
export interface PlacedContinent extends ContinentInput {
  topLevelBreadth: number
  /** The landmass it stands on. Those sharing one share a number. */
  landmass: number
  q: number
  r: number
  x: number
  z: number
  /** How far its land reaches from its middle. */
  reach: number
  areas: PlacedArea[]
  citedBy: number
  fibers: PlacedCity[]
  /** Its land, in tiles. */
  land: number
}

export interface FineTile extends Axial, WorldXZ {
  continent: string
  /** The country that owns most of the tile, or the continent where it is the seat's. */
  area: string
  landmass: number
  coast: boolean
}

/** A quarter of a tile, the grain land is divided at. */
export interface LandHex extends Axial, WorldXZ {
  continent: string
  /** The country (depth 1) that owns the cell, or the continent where it is the seat's. */
  area: string
  /** The county (depth 2) that owns the cell, or `area` when not subdivided to depth 2. */
  county: string
  /** The deepest region (depth 0..N) that owns the cell. */
  region: string
}

export interface SeaLane {
  a: string
  b: string
  weight: number
  points: WorldXZ[]
}

export interface AtlasLayout {
  continents: PlacedContinent[]
  fibers: PlacedCity[]
  /** All land-owning regions at every depth (continents, countries, counties, estates). */
  regions: PlacedRegion[]
  /** Every non-Shuttle fiber placed on its own land. */
  plainFibers: PlacedPlainFiber[]
  tiles: FineTile[]
  cells: LandHex[]
  lanes: SeaLane[]
}

export interface TileOwner {
  isTile: true
  isContinent?: false
  isPlainFiber?: false
  level?: number
  id?: string
  name?: string
  continent: string
  continentName: string
  areaName: string
  /** Region depth: 0 continent, 1 country, 2 county, 3+ estate. */
  depth?: number
  parentId?: string | null
  pre?: number
  post?: number
  mass: number
  cities: number
  citedBy: number
  maxDepth?: number
  recentRatio?: number
  shared: boolean
  sampleFibers?: string[]
  x?: number
  z?: number
}

export interface ContinentSelection extends PlacedContinent {
  isContinent: true
  isTile?: false
  isPlainFiber?: false
}

export type PickOwner = PlacedCity | PlacedPlainFiber | TileOwner
export type PinSelectionItem = PlacedCity | PlacedPlainFiber | TileOwner | ContinentSelection

export type LensState =
  | { type: 'state'; value: string }
  | { type: 'shared'; value: 'shared' }
  | { type: 'host'; value: string }
  /** Notes nothing links to and nobody has touched for a while. */
  | { type: 'tend'; value: 'untended' }
  | {
      type: 'search'
      value: string
      contIds: Set<string>
      areaIds: Set<string>
      cityIds: Set<string>
      activeContIds: Set<string>
    }
