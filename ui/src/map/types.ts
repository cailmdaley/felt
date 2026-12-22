import type * as THREE from 'three'

export type CityState = 'working' | 'ask' | 'review' | 'resting' | 'draft' | 'closed'
export type BiomeId = 'mediterranean' | 'temperate' | 'savanna' | 'nordic'
export type HeightMode = 'citations' | 'depth' | 'recency'
export type LightingMode = 'auto' | 'day' | 'night'
export type RenderTier = 'all' | 'l0' | 'l1_only' | 'l12' | 'r_in' | 'r_close' | 'l2_only'
export type MountainClass = 'foothill' | 'ridge' | 'peak' | 'high_peak'

export interface Axial {
  q: number
  r: number
}

export interface WorldXZ {
  x: number
  z: number
}

export interface SeaAnchorConfig {
  sea?: string
  biome?: string
  x?: number
  z?: number
}

export type MapSeaEntry = string | SeaAnchorConfig

export interface MapConfig {
  seas?: Record<string, MapSeaEntry>
  pins?: Record<string, Axial>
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
  /** What the live worker is doing (`working`, `waiting`, `attention`: at a permission prompt) and since when (ms). */
  phase?: string
  phaseSince?: number
  /** Where the constitution's worker runs, on its host. */
  projectDir?: string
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
  elevation: number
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
  local: Axial
  elevation: number
  shared: boolean
  scenery?: string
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
  elevation: number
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
  elevation: number
  shared: boolean
  hamletId?: string
}

export interface PlacedContinent extends ContinentInput {
  sea: string
  biome: BiomeId
  topLevelBreadth: number
  coarse: number
  rc: number
  q: number
  r: number
  fq: number
  fr: number
  x: number
  z: number
  areas: PlacedArea[]
  highland: number
  citedBy: number
  fibers: PlacedCity[]
  peak: number
  land: number
}

export interface CoarseCell extends Axial, WorldXZ {
  fq: number
  fr: number
  level: 1
  continent: string
  area: string
  height: number
  coast: boolean
  valley: boolean
  river: boolean
  citedBy: number
  maxDepth: number
  recentRatio: number
  decisionCount: number
  mass: number
}

export interface FineTile extends Axial, WorldXZ {
  level: 2
  continent: string
  /** The country that owns most of the tile, or the continent where it is the seat's. */
  area: string
  cell: string
  height: number
  valley: boolean
  river: boolean
  coast: boolean
  citedBy: number
  depth: number
  recentRatio: number
  decisionCount: number
}

export interface MicroHex extends Axial, WorldXZ {
  level: 3
  parentTile: string
  cell: string
  continent: string
  /** The country (depth 1) that owns the cell, or the continent where it is the seat's. */
  area: string
  /** The county (depth 2) that owns the cell, or `area` when not subdivided to depth 2. */
  county?: string
  /** The deepest region (depth 0..N) that owns the cell. */
  region?: string
  height: number
  valley: boolean
  river: boolean
  coast: boolean
  citedBy: number
  depth: number
  recentRatio: number
}

export interface LandRoad {
  continent: string
  from: string | null
  to: string
  points: Axial[]
}

export interface RiverRoute {
  continent: string
  link: [string, string] | null
  fromArea?: string
  toArea?: string
  weight: number
  points: Axial[]
}

export interface SeaLanePoint extends WorldXZ {
  sea: boolean
}

export interface SeaLane {
  a: string
  b: string
  weight: number
  arcLength: number
  step: number
  points: SeaLanePoint[]
}

export interface AtlasLayout {
  continents: PlacedContinent[]
  fibers: PlacedCity[]
  /** All land-owning regions at every depth (continents, countries, counties, estates). */
  regions: PlacedRegion[]
  /** Every non-Shuttle fiber placed on its own land. */
  plainFibers: PlacedPlainFiber[]
  tiles: FineTile[]
  cells: CoarseCell[]
  level1: CoarseCell[]
  level2: FineTile[]
  level3: MicroHex[]
  roads: LandRoad[]
  rivers: RiverRoute[]
  lanes: SeaLane[]
  heightMode: HeightMode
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
  elevation?: number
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

export interface SchemePalette {
  sea: string
  shallow: string
  foam: string
  sand: string
  rock: string
  granite: string
  slate: string
  snow: string
  spruce: string
  land: string
  meadow: string
  valley: string
  highland: string
  alpine: string
  peak: string
  lane: string
  shared: string
  wall: string
  trim: string
  roof: string
  active: string
  dome: string
  copper: string
  leaf: string
  canopyLight: string
  crop: string
  trunk: string
  road: string
  river: string
  metal: string
  window: string
  amber: string
  white: string
  smoke: string
  host: string
  ao: string
}

export interface BiomePalette {
  sand: string
  rock: string
  granite: string
  slate: string
  snow: string
  spruce: string
  valley: string
  meadow: string
  land: string
  highland: string
  alpine: string
  peak: string
  leaf: string
  canopyLight: string
  crop: string
  wall: string
  trim: string
  roof: string
  copper: string
}

export interface RiverSamplePoint {
  x: number
  z: number
  frac: number
  halfW: number
  arc: number
}

export interface SampledRiverPath {
  pts: RiverSamplePoint[]
  owner: TileOwner
  continent: string
  isOutlet: boolean
}

export interface RiverSegment {
  ax: number
  az: number
  bx: number
  bz: number
  halfW: number
  frac: number
  isOutlet: boolean
  owner: TileOwner
  continent: string
}

export interface TerrainParams {
  uplift: number
  erosionK: number
  aCrit: number
  valleySmooth: number
  crestSharpness: number
  talusSlope: number
  lakeLevel: number
  iterations: number
  seed: number
}

export interface NaturalSample {
  h: number
  baseH: number
  ridge: number
  slope: number
  ownTile: FineTile | null
  nearestTile: FineTile | null
  landRatio: number
}

export interface TerrainSample {
  h: number
  baseH: number
  ridge: number
  slope: number
  ownTile: FineTile | null
  nearestTile: FineTile | null
  isRiver: boolean
  riverBank: boolean
  riverOwner: TileOwner | null
  riverDist: number
  isLake: boolean
  lakeY: number | null
}

export interface TerrainSampler {
  sample(x: number, z: number): TerrainSample
  sampleNatural(x: number, z: number): NaturalSample
  sampleHeight(x: number, z: number): number
  sampleSlope(x: number, z: number): number
  isInRiver(x: number, z: number): boolean
  isInLake(x: number, z: number): boolean
  isInWater(x: number, z: number): boolean
  nearestRiver(x: number, z: number): { dist: number; seg: RiverSegment } | null
  riverSurfaceY(x: number, z: number): number
  lakeSurfaceY(x: number, z: number): number | null
  riverPaths: SampledRiverPath[]
}

export interface MountainL2Cell {
  tile: FineTile
  key: string
  continent: string
  /** Solved elevation above sea level. */
  height: number
  mClass: MountainClass
}

export interface MountainL1Entry {
  cell: CoarseCell
  key: string
  continent: string
  /** Peak solved elevation above sea among child L2 tiles. */
  height: number
  mClass: MountainClass
  mCount: number
  cx: number
  cz: number
}

export interface MountainStats {
  continent: string
  totalL2: number
  ridge: number
  peak: number
  high_peak: number
  foothill: number
  mountains: number
  l1Mountains: number
}

export interface MountainField {
  l2: Map<string, MountainL2Cell>
  l1: Map<string, MountainL1Entry>
  stats: MountainStats[]
}

export type GeometryKind =
  | 'box'
  | 'hex'
  | 'cyl'
  | 'taperCyl'
  | 'dome'
  | 'ao'
  | 'canopy'
  | 'conifer'
  | 'trunk'
  | 'gable'
  | 'hipCap'
  | 'hull'
  | 'sail'

export interface BatchItem {
  x: number
  y: number
  z: number
  sx: number
  sy: number
  sz: number
  owner: PickOwner | null
  biome: BiomeId | null
  rotation: number
  slope?: number
  custom?: string | null
  index?: number
  mesh?: THREE.InstancedMesh
}

export interface BatchGroup {
  kind: GeometryKind
  role: string
  glow: number
  custom: string | null
  tier: RenderTier
  pickable?: boolean
  items: BatchItem[]
}

/** A smoke puff, in world units: it rises `rise` from `base` and sways by `sway` about `baseX`. */
export interface SmokeEntry {
  item: BatchItem
  n: PlacedCity
  base: number
  baseX: number
  k: number
  rise: number
  sway: number
}

export interface BoatEntry {
  pts: SeaLanePoint[]
  phase0: number
  speed: number
  hull: BatchItem
  deck: BatchItem
  mast: BatchItem
  mainSail: BatchItem
  jibSail: BatchItem
  wake: BatchItem
  y0: number
}

export type SignalType =
  | 'halo'
  | 'forge-ring'
  | 'forge-glow'
  | 'lens-ring'
  | 'ring'
  | 'lantern-glow'
  | 'beam'
  | 'ask-ring'
  | 'review-glow'

export interface SignalEntry {
  type: SignalType
  n: PlacedCity
  x: number
  y: number
  z: number
  scale: number
  ask?: boolean
  pavilion?: boolean
}

export interface MapTextures {
  [key: string]: THREE.CanvasTexture
}

export interface AssetContext {
  box(
    role: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    owner?: PickOwner | null,
    glow?: number,
    rot?: number,
    tier?: RenderTier,
  ): BatchItem
  cyl(
    role: string,
    x: number,
    y: number,
    z: number,
    r: number,
    h: number,
    owner?: PickOwner | null,
    glow?: number,
    tier?: RenderTier,
  ): BatchItem
  put(
    kind: GeometryKind,
    role: string,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    owner?: PickOwner | null,
    rotation?: number,
    glow?: number,
    custom?: string | null,
    tier?: RenderTier,
  ): BatchItem
  ao(x: number, y: number, z: number, r?: number, tier?: RenderTier): BatchItem
  /** World units per unit of this context: 1 for the world, PROP inside a building's site. */
  scale: number
  /** Animate the `k`th smoke puff, placed at `item`: it sways by `sway` and rises `rise`, in this context's units. */
  smoke(item: BatchItem, n: PlacedCity, k: number, sway: number, rise: number): void
  textures: MapTextures
  hostColor(host: string | undefined): string | null
  biomeOf(continentId: string | undefined): BiomeId
  boats: BoatEntry[]
  signals: SignalEntry[]
  signal(
    type: SignalType,
    n: PlacedCity,
    x: number,
    y: number,
    z: number,
    scale?: number,
    opts?: { ask?: boolean; pavilion?: boolean },
  ): void
  halo(n: PlacedCity, x: number, y: number, z: number, ask?: boolean): void
  sampleHeight(x: number, z: number): number
  sampleSlope(x: number, z: number): number
  isInRiver(x: number, z: number): boolean
  isInWater(x: number, z: number): boolean
  isNearMountain(t: FineTile): boolean
}
