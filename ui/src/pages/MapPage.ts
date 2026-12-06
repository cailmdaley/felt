import * as THREE from 'three'
import { localHour } from '../sdk/civilDay.js'
import { daemonErrorMessage, daemonFetch, getDaemonJson, isDaemonBooting, postDaemonJson, responseError } from '../board/daemonApi.js'
import { KeymapHelp } from '../board/KeymapHelp.js'
import { ARCHIVE_FEED, LIVE_FEED } from '../board/archive.js'
import { buildingForm, plainFiberForm } from '../map/assets.js'
import {
  DIRECTIONS,
  RADIUS,
  biomeOf,
  hash,
  key,
  unworld,
  world,
} from '../map/layout.js'
import {
  DEFAULT_TERRAIN_PARAMS,
  makeTerrainSampler,
} from '../map/geomorphology.js'
import '../map/map.css'
import {
  FLIGHT_MS,
  NAMES_ALL,
  TIER0,
  TIER2,
  VIEW_DIRECTION,
  centreOn,
  clampUpp,
  ease,
  ensureVisible,
  fitBox,
  groundOf,
  groundToScreen,
  pan,
  renderTier,
  sameView,
  screenToGround,
  tween,
  uppMaxFor,
  visibleRect,
  zoomAbout,
  type Box,
  type Ground,
  type Insets,
  type Point,
  type Rect,
  type View,
  type Viewport,
} from '../map/camera.js'
import { IDLE, busy, doubleTapView, step, type GestureEvent, type GestureState, type PointerKind } from '../map/gestures.js'
import { MapHud, lensKey } from '../map/MapHud.js'
import { pickAt, regionAt, type CityPoint, type PlacedLabel, type RegionLookup } from '../map/pick.js'
import { SelectionSurface } from '../map/SelectionSurface.js'
import { SUMMIT_TEMPLE_CITERS } from '../map/relief.js'
import {
  ASK_HALO,
  BEACON,
  beaconAlpha,
  FOOTPRINT,
  PROP,
  SHADOW_EXTENT_MIN,
  WORK_HALO,
} from '../map/scale.js'
import { cityState, collectHosts, hostColor, mergeCompositeSnapshot } from '../map/states.js'
import { attachCoverShader } from '../map/coverShader.js'
import { COVER_REGION_TEX_WIDTH, type CoverMapData } from '../map/coverMap.js'
import {
  SEA_Y,
  buildDelaunayTerrain,
  buildRiverWaterMesh,
  makeSeaLaneMaterial,
  makeTerrainDetailTexture,
  type ErodedTerrainResult,
  type RiverWaterResult,
} from '../map/terrainMesh.js'
import type {
  AssetContext,
  AtlasLayout,
  Axial,
  BatchGroup,
  BatchItem,
  BiomeId,
  BiomePalette,
  BoatEntry,
  CitersResponse,
  ContinentSelection,
  FineTile,
  GeometryKind,
  HeightMode,
  LensState,
  LightingMode,
  MapTextures,
  MicroHex,
  MountainField,
  PickOwner,
  PinSelectionItem,
  PlacedArea,
  PlacedCity,
  PlacedContinent,
  PlacedPlainFiber,
  PlacedRegion,
  RenderTier,
  SchemePalette,
  SignalEntry,
  SignalType,
  SmokeEntry,
  TerrainBundle,
  TerrainSampler,
  TileOwner,
} from '../map/types.js'
import { readFiber } from '../board/workspace/fiberSource.js'
import { renderMarkdown } from '../board/utils.js'
import { searchAtlas, type SearchResult } from '../map/search.js'
import {
  citersView,
  fiberView,
  findDistrict,
  formatCount,
  regionChain,
  selectionView,
  stateWord,
  threadKey,
  threadsIn,
  threadsInRegion,
  type CitersRequest,
  type Target,
} from '../map/selection.js'
import { renderHeader, renderSections, type SelectionHandlers } from '../map/selectionDom.js'
import {
  FLAT_ROLES,
  INSTANCE_CHUNK,
  STREET_UPP,
  TERRAIN_CHUNK,
  compactInstanceParts,
  lodBand,
  planMergedBatches,
  shadowIntensity,
  shadowsEnabled,
  tierVisible,
  viewGroundBounds,
  type InstanceChunk,
  type MergedInstanceItem,
} from '../map/lod.js'
import { buildSignalBatches, type SignalBatches } from '../map/signals.js'
import { Batcher } from '../map/batches.js'
import { dressWorld, type RoadStamp, type WorldData } from '../map/world.js'
import { worldBuilder } from '../map/worldClient.js'
import { openFiber } from './openFiber.js'
import { fiberHref, type PageRoute } from './route.js'

export const MAP_POLL_MS = 30_000
/**
 * The least time between frames that only move the ambient things on screen (boats, smoke, a beam, the pin):
 * 20 fps on a phone; 30 elsewhere, smooth for drift this slow at half a 60 Hz display's draws.
 */
const AMBIENT_MS = { coarse: 50, fine: 1000 / 30 }
/** sessionStorage key for the view, selection and lens a tab comes back to. */
const VIEW_KEY = 'fleet-map:view'
/** The closest a place's fit comes: a town's every name shows, its streets still around it. */
const TOWN_UPP = 0.014
/** Spatial grid width (world units) for plain-fiber lookup. */
const WORLD_CHUNK = TERRAIN_CHUNK
/** Max plain-fiber DOM labels placed simultaneously at street zoom. */
const PLAIN_LABEL_POOL = 24
/** How long a first press on Discard waits for the second. */
const DISCARD_ARMED_MS = 4000
/** A region is named from this many CSS px across until it spans the view. */
const COUNTRY_NAMED = 120
/** The letter spacing of a continent's name, in CSS px: its least, and its most when its land is wide. */
const CONTINENT_SPREAD = [0, 6] as const
/** The letter spacing of a country's name, in CSS px: its least, and its most when its land is wide. */
const COUNTRY_SPREAD = [0, 4] as const
type ContinentSizeTier = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'
const CONTINENT_SIZE_TIERS: readonly ContinentSizeTier[] = ['xs', 'sm', 'md', 'lg', 'xl', '2xl']

/**
 * Pick a continent's label size tier from its on-screen land extent (`√(land area)` in CSS px).
 * At world zoom (`upp > TIER0`), cap at `xl` (21px, or `lg` 18px on narrow screens) so large
 * continents sit modestly on their land while smaller ones step down to `xs` (12px); closer in,
 * allow `2xl` (34px on desktop, `lg` 18px on narrow screens) as a continent fills the viewport.
 */
function continentSizeTier(extPx: number, upp: number, narrow: boolean): number {
  const maxTier = narrow ? 3 : upp > TIER0 ? 4 : 5
  let tier = extPx >= 420 ? 5 : extPx >= 210 ? 4 : extPx >= 155 ? 3 : extPx >= 105 ? 2 : extPx >= 60 ? 1 : 0
  if (narrow && upp <= TIER0 && extPx >= 240) tier = 3
  return Math.min(tier, maxTier)
}
/** Sets a region name's letters (one span each) `px` further apart than their tracking. */
const spreadLetters = (el: HTMLElement, px: number): void => {
  el.style.gap = `${px.toFixed(1)}px`
}
const spreadAreaWords = (el: HTMLElement, words: readonly HTMLSpanElement[], px: number): void => {
  const g = `${px.toFixed(1)}px`
  for (const w of words) w.style.gap = g
  el.style.columnGap = `${(6 + px * 1.6).toFixed(1)}px`
}
const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

/** Foliage and trunks: a tree in a building's garden is not its roof. */
const TREE_ROLES = ['leaf', 'spruce', 'valley', 'canopyLight', 'meadow']

/** The fields of a thread that polls and verdicts change, none of which the world is built from. */
const LIVE_FIELDS = ['state', 'status', 'column', 'turn', 'horizon', 'tempered', 'host', 'origin', 'outcome', 'rexSession'] as const

export const TERRAIN_TIMEOUT_MS = 45_000
const AUTO_LIGHT_MS = 60_000

function isNightHour(hour: number): boolean {
  return hour < 7 || hour >= 18
}

export interface MapPageOptions {
  base: string
  route: PageRoute
  navigate(href: string): void
}

const TERRAIN_ROLES = new Set([
  'land',
  'meadow',
  'valley',
  'highland',
  'alpine',
  'peak',
  'sand',
  'rock',
  'granite',
  'slate',
  'snow',
])

const BIOME_ROLES = new Set([
  'sand',
  'rock',
  'valley',
  'meadow',
  'land',
  'highland',
  'alpine',
  'peak',
  'leaf',
  'canopyLight',
  'crop',
  'field',
  'granite',
  'slate',
  'snow',
  'spruce',
  'wall',
  'trim',
  'roof',
  'copper',
])

const SCHEMES: Record<'day' | 'night', SchemePalette> = {
  day: {
    sea: '#68aeb4',
    shallow: '#86cbc0',
    foam: '#c7ece0',
    sand: '#dfcf9c',
    rock: '#afa080',
    granite: '#8e9599',
    slate: '#646d73',
    snow: '#f1f5f8',
    spruce: '#234b35',
    land: '#79945a',
    meadow: '#a2b074',
    valley: '#588456',
    highland: '#969e74',
    alpine: '#cbbda0',
    peak: '#f4efe2',
    lane: '#e4f4ee',
    shared: '#d9a048',
    wall: '#f2e5be',
    trim: '#c4ae7f',
    roof: '#b85636',
    active: '#c45f33',
    dome: '#4c8b82',
    copper: '#ad6f4b',
    leaf: '#4e6d42',
    canopyLight: '#89ad58',
    crop: '#ceb066',
    trunk: '#7a6a4c',
    road: '#c6b898',
    river: '#4d8694',
    metal: '#82704a',
    window: '#627b76',
    amber: '#ffc568',
    white: '#fff5d6',
    smoke: '#dfd4bc',
    host: '#8b9e91',
    ao: '#1a2d30',
  },
  night: {
    sea: '#1b374b',
    shallow: '#284b5c',
    foam: '#416370',
    sand: '#5c6964',
    rock: '#41515f',
    granite: '#50606c',
    slate: '#374653',
    snow: '#c4d3df',
    spruce: '#183735',
    land: '#4d5e63',
    meadow: '#546567',
    valley: '#3b5e5d',
    highland: '#637074',
    alpine: '#7d8888',
    peak: '#b6c2c0',
    lane: '#8ab6c8',
    shared: '#e5ae52',
    wall: '#8b8b7a',
    trim: '#505b60',
    roof: '#3a4651',
    active: '#bd6b3a',
    dome: '#39716f',
    copper: '#9e7755',
    leaf: '#284445',
    canopyLight: '#3d645b',
    crop: '#64634b',
    trunk: '#39494d',
    road: '#736854',
    river: '#255c78',
    metal: '#b39159',
    window: '#e5af62',
    amber: '#ffd080',
    white: '#eee4c8',
    smoke: '#99a5a5',
    host: '#a4a784',
    ao: '#08131c',
  },
}

const BIOMES: Record<'day' | 'night', Record<BiomeId, BiomePalette>> = {
  day: {
    mediterranean: {
      sand: '#e6d5a4',
      rock: '#8c8e88',
      granite: '#989a95',
      slate: '#6e7270',
      snow: '#f3f6f8',
      spruce: '#284c32',
      valley: '#5a7c4b',
      meadow: '#b0b470',
      land: '#87985c',
      highland: '#a8a67e',
      alpine: '#d6ccb6',
      peak: '#f8f5ed',
      leaf: '#4e7342',
      canopyLight: '#8da952',
      crop: '#d5b970',
      wall: '#f6ecd4',
      trim: '#cab88f',
      roof: '#c85a35',
      copper: '#b4764c',
    },
    temperate: {
      sand: '#d2c89c',
      rock: '#768582',
      granite: '#889397',
      slate: '#5c6870',
      snow: '#eef4f8',
      spruce: '#1d4933',
      valley: '#2c6e50',
      meadow: '#5aa068',
      land: '#3b8558',
      highland: '#527b61',
      alpine: '#96a89b',
      peak: '#eef5f0',
      leaf: '#2d6b47',
      canopyLight: '#66ae61',
      crop: '#b4bd64',
      wall: '#efe4c4',
      trim: '#b8a883',
      roof: '#a3553e',
      copper: '#68847c',
    },
    savanna: {
      sand: '#edd496',
      rock: '#9c8874',
      granite: '#9e9286',
      slate: '#746a62',
      snow: '#f5f2ea',
      spruce: '#425a34',
      valley: '#9f8d45',
      meadow: '#e2c268',
      land: '#c8a454',
      highland: '#b98850',
      alpine: '#d5b38c',
      peak: '#f6ebd6',
      leaf: '#c67836',
      canopyLight: '#e0a844',
      crop: '#dfb052',
      wall: '#f2dfb8',
      trim: '#c5a774',
      roof: '#9b4a2b',
      copper: '#a86c40',
    },
    nordic: {
      sand: '#bdc4bc',
      rock: '#738290',
      granite: '#8592a0',
      slate: '#586675',
      snow: '#eef5fc',
      spruce: '#1e424b',
      valley: '#3f6871',
      meadow: '#749398',
      land: '#5b7c84',
      highland: '#728092',
      alpine: '#adb8c4',
      peak: '#eff5fb',
      leaf: '#335c64',
      canopyLight: '#649488',
      crop: '#929e76',
      wall: '#e6ecef',
      trim: '#9caab4',
      roof: '#465464',
      copper: '#5c6d7a',
    },
  },
  night: {
    mediterranean: {
      sand: '#656d5d',
      rock: '#4c575c',
      granite: '#58646c',
      slate: '#3d4953',
      snow: '#c7d5e0',
      spruce: '#1a3633',
      valley: '#39554b',
      meadow: '#5e6d57',
      land: '#4d5f54',
      highland: '#68726a',
      alpine: '#8d958e',
      peak: '#cbd3ce',
      leaf: '#2d4d42',
      canopyLight: '#466a54',
      crop: '#6a674d',
      wall: '#94927f',
      trim: '#5a6367',
      roof: '#51474e',
      copper: '#a27c5a',
    },
    temperate: {
      sand: '#52655e',
      rock: '#3c5059',
      granite: '#4d5e6a',
      slate: '#344450',
      snow: '#bed0de',
      spruce: '#143331',
      valley: '#1f4f4b',
      meadow: '#366a5b',
      land: '#295950',
      highland: '#3d635d',
      alpine: '#687e7d',
      peak: '#b5ccc9',
      leaf: '#1d463f',
      canopyLight: '#346a5a',
      crop: '#4e634e',
      wall: '#8c8c7b',
      trim: '#4f5c62',
      roof: '#484852',
      copper: '#5f7d78',
    },
    savanna: {
      sand: '#746850',
      rock: '#5a514c',
      granite: '#615c5a',
      slate: '#454244',
      snow: '#cacdc9',
      spruce: '#2a3d34',
      valley: '#595840',
      meadow: '#7a6c4a',
      land: '#6a5e46',
      highland: '#6f5948',
      alpine: '#8d7a68',
      peak: '#cabfa8',
      leaf: '#7d5438',
      canopyLight: '#927042',
      crop: '#7a6846',
      wall: '#928872',
      trim: '#5d574d',
      roof: '#52413e',
      copper: '#9b7350',
    },
    nordic: {
      sand: '#4d5d69',
      rock: '#3e4f62',
      granite: '#506174',
      slate: '#364658',
      snow: '#c3d5e7',
      spruce: '#152e3a',
      valley: '#284957',
      meadow: '#415f6c',
      land: '#355161',
      highland: '#48586c',
      alpine: '#728395',
      peak: '#c1d1e2',
      leaf: '#214450',
      canopyLight: '#315f67',
      crop: '#475856',
      wall: '#838f98',
      trim: '#495865',
      roof: '#313f4f',
      copper: '#4f606e',
    },
  },
}

function makeCanopyGeometry(): THREE.BufferGeometry {
  const base = new THREE.IcosahedronGeometry(0.5, 0)
  const pos = base.attributes.position as THREE.BufferAttribute
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i)
    const y = pos.getY(i)
    const z = pos.getZ(i)
    const k = `${Math.round(x * 100)},${Math.round(y * 100)},${Math.round(z * 100)}`
    const jitter = 0.89 + hash('canopy:' + k) * 0.22
    pos.setXYZ(i, x * jitter, y * (0.94 + hash('canopyY:' + k) * 0.14), z * jitter)
  }
  const geo = base.index ? base.toNonIndexed() : base
  if (geo !== base) base.dispose()
  geo.computeVertexNormals()
  return geo
}

function makeGableGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(-0.5, -0.5)
  shape.lineTo(-0.5, -0.4)
  shape.lineTo(0, 0.5)
  shape.lineTo(0.5, -0.4)
  shape.lineTo(0.5, -0.5)
  shape.closePath()
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false, steps: 1 })
  geo.translate(0, 0, -0.5)
  geo.computeVertexNormals()
  return geo
}

function makeHipCapGeometry(): THREE.BufferGeometry {
  const geo = new THREE.ConeGeometry(Math.SQRT1_2, 1, 4)
  geo.rotateY(Math.PI / 4)
  geo.computeVertexNormals()
  return geo
}

function makeHullGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(0, 0.5)
  shape.quadraticCurveTo(0.48, 0.16, 0.42, -0.36)
  shape.lineTo(0.28, -0.5)
  shape.lineTo(-0.28, -0.5)
  shape.lineTo(-0.42, -0.36)
  shape.quadraticCurveTo(-0.48, 0.16, 0, 0.5)
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false, steps: 1 })
  geo.rotateX(Math.PI / 2)
  geo.translate(0, 0.5, 0)
  geo.computeVertexNormals()
  return geo
}

function makeSailGeometry(): THREE.BufferGeometry {
  const shape = new THREE.Shape()
  shape.moveTo(-0.48, -0.5)
  shape.lineTo(0.48, -0.42)
  shape.quadraticCurveTo(0.08, 0.06, -0.44, 0.5)
  shape.closePath()
  const geo = new THREE.ExtrudeGeometry(shape, { depth: 1, bevelEnabled: false, steps: 1 })
  geo.rotateY(-Math.PI / 2)
  geo.translate(0.5, 0, 0)
  geo.computeVertexNormals()
  return geo
}

function visH(rawH: number): number {
  const scaled = Math.max(0.15, Math.min(1.05, rawH * 0.38 + 0.06))
  return Math.round(scaled / 0.085) * 0.085
}

function prng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function hexVerts(S: number, r: number): Array<[number, number]> {
  return Array.from({ length: 6 }, (_, k) => [S * (0.5 + r * Math.cos((k * Math.PI) / 3)), S * (0.5 - r * Math.sin((k * Math.PI) / 3))])
}

function strokeHexBevel(ctx: CanvasRenderingContext2D, S: number, lightA = 0.36, darkA = 0.22, r = 0.472, lw = 2.2): void {
  const v = hexVerts(S, r)
  ctx.lineWidth = lw
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (let k = 0; k < 6; k++) {
    const a = v[k]
    const b = v[(k + 1) % 6]
    const sunlit = k >= 3
    ctx.beginPath()
    ctx.moveTo(a[0], a[1])
    ctx.lineTo(b[0], b[1])
    ctx.strokeStyle = sunlit ? `rgba(255,253,242,${lightA})` : `rgba(38,54,50,${darkA})`
    ctx.stroke()
  }
  const outer = hexVerts(S, 0.492)
  ctx.beginPath()
  outer.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1])))
  ctx.closePath()
  ctx.lineWidth = 1.2
  ctx.strokeStyle = 'rgba(36,52,48,.16)'
  ctx.stroke()
}

interface CompactedPart {
  items: MergedInstanceItem[]
  chunks: InstanceChunk[]
  masterMatrices: Float32Array
  masterColors: Float32Array
  masterGlows?: Float32Array
  lastMask: Uint8Array
}

interface CompactedBatchMesh {
  key: string
  kind: GeometryKind
  role: string
  hasGlow: boolean
  capacity: number
  mesh: THREE.InstancedMesh
  glowAttr?: THREE.InstancedBufferAttribute
  worldPart: CompactedPart | null
  dressPart: CompactedPart | null
  dirty: boolean
}

interface LabelEntry {
  kind: 'continent' | 'area' | 'node' | 'plain'
  isIslet?: boolean
  el: HTMLButtonElement
  /** For continents, the letter-spaced name span so counts stay tight beside it. */
  nameEl?: HTMLSpanElement
  /** For area labels, one inline-flex span per word so long names wrap cleanly at word breaks. */
  wordEls?: HTMLSpanElement[]
  /** Inter-letter gaps across words for an area label. */
  letterGaps?: number
  p: THREE.Vector3
  northP?: THREE.Vector3
  /** Largest depth-1 country extent on a continent, for handover to country names. */
  maxChildExtent?: number
  continent?: PlacedContinent
  area?: PlacedArea
  region?: PlacedRegion
  node?: PlacedCity
  plain?: PlacedPlainFiber
  /** Measured width and height, indexed by variant or size tier. */
  sizes: Array<[number, number] | undefined>
  /** For continents, measured width of `.cl-name` per size tier so names stay within their land at world zoom. */
  nameWidths?: Array<number | undefined>
}

/**
 * The interactive 3D Fleet Map page (`/map`).
 * Fetches terrain from `/api/v1/map/terrain`, renders the 3-tier aperture-4
 * diorama through a fixed-tilt orthographic camera that `camera.ts` states in
 * screen terms and `gestures.ts` drives from the canvas alone, and polls
 * the composite's live read (`LIVE_FEED`) every 30s with ETag revalidation
 * while visible, reading the archive when a city leaves it.
 */
export class MapPage {
  readonly el = document.createElement('div')
  private readonly opts: MapPageOptions
  private readonly canvasHost = document.createElement('main')
  private readonly labelsEl = document.createElement('div')
  private readonly hud: MapHud
  private readonly keymapHelp: KeymapHelp
  private readonly surface: SelectionSurface
  private readonly rdBody = document.createElement('div')
  private readonly searchModal = document.createElement('div')
  private readonly searchInput = document.createElement('input')
  private readonly searchCount = document.createElement('span')
  private readonly searchClose = document.createElement('button')
  private readonly searchList = document.createElement('ul')
  private readonly tooltipEl = document.createElement('div')
  private readonly toastEl = document.createElement('div')
  private readonly loadingEl = document.createElement('div')
  private readonly loadingMsg = document.createElement('div')
  private readonly retryBtn = document.createElement('button')

  private bundle: TerrainBundle | null = null
  private atlas: AtlasLayout | null = null
  private contMap = new Map<string, PlacedContinent>()
  private tileMap = new Map<string, FineTile>()
  private regionById = new Map<string, PlacedRegion>()
  private l3ByKey = new Map<string, MicroHex>()
  private plainFiberById = new Map<string, PlacedPlainFiber>()
  private plainRoofs = new Map<string, number>()
  private rawHeights = new Map<string, number>()

  private night = true
  private lighting: LightingMode = 'auto'
  private showNames = false
  private cameraViewKey = ''
  private heightMode: HeightMode = 'citations'
  private lens: LensState | null = null
  private locked: LensState | null = null
  private lodTier = 0
  private lodBandIdx = 0
  private pinned: PinSelectionItem | null = null
  private pinnedPos: { x: number; y: number; z: number } | null = null
  /** The desktop panel's view of a thread: its page, or the threads around it. */
  private drawerTab: 'thread' | 'nearby' = 'thread'
  /** A plain fiber read in the surface, over the district it was opened from. */
  private note: Extract<Target, { kind: 'fiber' }> | null = null
  /** The note's rendered body, kept while the same fiber shows. */
  private noteBody: { id: string; el: HTMLElement } | null = null
  /** Active citers list overlay in the sheet, with its fetched rows. */
  private citersState: { req: CitersRequest; loading: boolean; data: CitersResponse | null; error: string | null } | null = null
  private citersReqSeq = 0
  /** The selection the surface last drew. */
  private renderedKey = ''
  private searchOpen = false
  private searchResults: SearchResult[] = []
  private searchIndex = 0

  // Three.js engine state (created once terrain loads)
  private renderer: THREE.WebGLRenderer | null = null
  private scene: THREE.Scene | null = null
  private camera: THREE.OrthographicCamera | null = null
  private pixelRT: THREE.WebGLRenderTarget | null = null
  private postScene: THREE.Scene | null = null
  private postCam: THREE.OrthographicCamera | null = null
  private postMat: THREE.ShaderMaterial | null = null
  private postQuad: THREE.Mesh | null = null
  private hemi: THREE.HemisphereLight | null = null
  private sun: THREE.DirectionalLight | null = null
  private terrainDetailTex: THREE.CanvasTexture | null = null
  private textures: MapTextures | null = null
  private haloTexture: THREE.CanvasTexture | null = null
  /** Screen-space marks on asking, review and working threads, one Points per shape. */
  private beacons: { points: THREE.Points; fibers: PlacedCity[] }[] = []
  private templeFires: THREE.Points | null = null
  private beaconTextures: Record<'disc' | 'diamond', THREE.CanvasTexture> | null = null
  private geos: Record<GeometryKind, THREE.BufferGeometry> | null = null

  /** The stage being built: where builders add meshes and put batch items. */
  private root: THREE.Group | null = null
  private readonly batcher = new Batcher(id => biomeOf(id, this.contMap))
  /** The world stage, and the structure it was built from (`structureKey`). */
  private worldRoot: THREE.Group | null = null
  private worldKey = ''
  /** Builds worlds in a worker; one build is under way at a time. */
  private readonly worlds = worldBuilder()
  private worldBuilding = false
  private compiling = false
  /** Dummy meshes holding precompiled map shaders while the initial world builds in the worker. */
  private warmupGroup: THREE.Group | null = null
  private warmupPromise: Promise<unknown> | null = null
  /** Terrain bundles loaded: continents, areas and links change only with a load. */
  private bundleLoads = 0
  /** The dress stage, rebuilt on every change. */
  private dressRoot: THREE.Group | null = null
  /** Stages taken out of the scene, freed once a frame has drawn without them. */
  private retired: THREE.Group[] = []
  private worldParts = new Map<string, { kind: GeometryKind; role: string; part: CompactedPart }>()
  private compactedBatches = new Map<string, CompactedBatchMesh>()
  private worldAnimated: THREE.InstancedMesh[] = []
  private dressAnimated: THREE.InstancedMesh[] = []
  private roads: RoadStamp[] = []
  private terrainMeshes: ErodedTerrainResult[] = []
  private riverWater: RiverWaterResult | null = null
  private worldGen = 0
  private lineageRenderedKey = ''
  private level3ByCont = new Map<string, MicroHex[]>()
  private plainFiberGrid = new Map<string, PlacedPlainFiber[]>()
  private plainLabelSizes = new Map<string, { w: number; h: number }>()
  private readonly scratchV = new THREE.Vector3()
  private citersArcsGroup: THREE.Group | null = null
  private plainLabelPool: Array<{ entry: LabelEntry; txt: HTMLSpanElement; key: string }> = []
  private seaLaneLines: THREE.Mesh[] = []
  private smokes: SmokeEntry[] = []
  private boats: BoatEntry[] = []
  private signals: SignalEntry[] = []
  private signalBatches: SignalBatches | null = null
  private pickables: THREE.Object3D[] = []
  private labelEls: LabelEntry[] = []
  /** Each thread's highest roof, by id: where its label's stem lands and what the picker aims at. */
  private roofs = new Map<string, number>()
  /** The labels the last frame placed, for the picker. */
  private placedLabels: PlacedLabel<LabelEntry>[] = []
  private terrainSampler: TerrainSampler | null = null
  private mountainField: MountainField | null = null
  private seaMesh: THREE.Mesh | null = null

  private dpr = 1
  private get shadowSize(): number {
    return this.coarse ? 2048 : 4096
  }
  private rtW = 1
  private rtH = 1
  private rtFilter: THREE.TextureFilter = THREE.LinearFilter

  private readonly dummy = new THREE.Object3D()
  private readonly tmpCol = new THREE.Color()
  private readonly tmpGrey = new THREE.Color()
  private readonly tmpShared = new THREE.Color()
  private readonly sunDir = new THREE.Vector3(-72, 62, 48).normalize()
  private readonly sunRight = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(-72, 62, 48).normalize()).normalize()
  private readonly sunUp = new THREE.Vector3()
  private readonly shadowCenter = new THREE.Vector3()
  private readonly direction = new THREE.Vector3(VIEW_DIRECTION.x, VIEW_DIRECTION.y, VIEW_DIRECTION.z).normalize()
  private readonly renderCenter = new THREE.Vector3()
  private readonly ray = new THREE.Raycaster()
  private readonly pointer = new THREE.Vector2()

  /** The camera: the ground at the screen centre and world units per CSS px. */
  private view: View = { cx: 0, cz: 0, upp: 0.2 }
  /** The frustum's height in world units, `view.upp` times the map's height. */
  private span = 180
  private gesture: GestureState = IDLE
  private flight: { from: View; to: View; t0: number } | null = null
  private worldBox: Box | null = null
  /** Map px the top bar and the lens chips cover. */
  private hudCover = { top: 0, bottom: 0 }
  private settledKey = ''
  private labelsKey = ''
  private labelsGen = 0
  private lastRenderMs = 0
  /** Whether the scene changed since the last frame drew it. */
  private dirty = true
  /** Whether something that moves on its own is on screen, as of the last frame drawn at rest. */
  private ambient = false
  private readonly coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches
  /** The places the breadcrumb names, from the continent down. */
  private crumbTargets: PinSelectionItem[] = []
  private lastFrameMs = 0
  private simTime = 0
  private rafId: number | null = null

  private etag: string | null = null
  private pollEpoch = 0
  private readonly pendingVerdicts = new Map<string, 'tempered' | 'composted'>()
  /** The thread whose Discard was pressed once; a second press within DISCARD_ARMED_MS discards it. */
  private armedDiscard: { key: string; timer: number } | null = null
  /** Cities the archive was read for once they left the live read. */
  private readonly archiveAsked = new Set<string>()
  private pollTimer: number | undefined
  private autoLightTimer: number | undefined
  private toastTimer: number | undefined
  private abortController: AbortController | null = null
  private resizeObserver: ResizeObserver | null = null
  private disposed = false

  constructor(opts: MapPageOptions) {
    this.opts = opts
    this.sunUp.crossVectors(this.sunDir, this.sunRight).normalize()
    this.keymapHelp = new KeymapHelp(
      () => 'view',
      () => !this.disposed && !this.searchOpen,
      'Map',
    )
    this.hud = new MapHud({
      onCrumb: depth => this.onCrumb(depth),
      onSearch: () => (this.searchOpen ? this.closeSearch() : this.openSearch(this.searchInput.value)),
      onLighting: mode => this.setMode(mode),
      onNames: show => this.setNames(show),
      onShortcuts: () => {
        this.hud.setMenu(false)
        this.keymapHelp.open()
      },
      onHold: lens => {
        this.locked = lensKey(this.locked) === lensKey(lens) ? null : lens
        if (this.searchOpen) this.closeSearch()
        else this.setLens(this.locked)
      },
      onPreview: lens => {
        if (!this.searchOpen) this.setLens(lens ?? this.locked)
      },
      onMenuChange: () => this.invalidate(),
    })
    this.surface = new SelectionSurface({
      onClose: () => this.clearPin(),
      onSettle: reframe => this.onSurfaceSettle(reframe),
      onCover: () => this.syncCover(),
    })

    this.el.className = 'pg-map'
    this.el.dataset.sheet = 'closed'
    document.documentElement.classList.add('map-page')
    this.buildDom()
    this.bindUiEvents()
    this.applyInitialTheme()
  }

  start(): void {
    document.title = 'Fleet Map'
    void this.loadTerrain()
    void document.fonts?.ready.then(() => {
      if (!this.disposed) this.forgetLabelSizes()
    })
  }

  dispose(): void {
    this.disposed = true
    this.keymapHelp.dispose()
    this.worlds.dispose()
    this.stopLoop()
    clearTimeout(this.pollTimer)
    clearInterval(this.autoLightTimer)
    clearTimeout(this.toastTimer)
    clearTimeout(this.armedDiscard?.timer)
    this.abortController?.abort()
    this.abortController = null

    window.removeEventListener('resize', this.onResize)
    window.visualViewport?.removeEventListener('resize', this.fitSearchToKeyboard)
    window.visualViewport?.removeEventListener('scroll', this.fitSearchToKeyboard)
    window.removeEventListener('keydown', this.onWindowKeydown)
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    document.documentElement.classList.remove('map-page')

    this.disposeSceneRoot()
    if (this.geos) {
      for (const g of Object.values(this.geos)) g.dispose()
      this.geos = null
    }
    if (this.textures) {
      for (const tex of new Set(Object.values(this.textures))) tex.dispose()
      this.textures = null
    }
    this.terrainDetailTex?.dispose()
    this.terrainDetailTex = null
    this.haloTexture?.dispose()
    this.haloTexture = null
    for (const t of Object.values(this.beaconTextures ?? {})) t.dispose()
    this.beaconTextures = null
    this.pixelRT?.dispose()
    this.pixelRT = null
    if (this.postQuad) {
      this.postQuad.geometry.dispose()
      this.postQuad = null
    }
    this.postMat?.dispose()
    this.postMat = null
    if (this.renderer) {
      this.renderer.dispose()
      this.renderer.domElement.remove()
      this.renderer = null
    }
  }

  private viewportSize(): { width: number; height: number } {
    const w = this.el.clientWidth || window.innerWidth || 1280
    const h = this.el.clientHeight || window.innerHeight || 800
    return { width: Math.max(1, w), height: Math.max(1, h) }
  }

  private applyInitialTheme(): void {
    this.night = isNightHour(localHour())
    this.el.classList.toggle('night', this.night)
  }

  private buildDom(): void {
    this.canvasHost.className = 'map-canvas-host'
    this.canvasHost.setAttribute('aria-label', 'Interactive fleet archipelago')
    this.labelsEl.className = 'map-labels'

    this.hud.setLighting(this.lighting)

    // Selection: the surface's header and body hold the reader
    this.rdBody.className = 'rd-body'
    this.surface.body.append(this.rdBody)

    // Search modal
    this.searchModal.className = 'map-search-modal'
    this.searchModal.setAttribute('role', 'dialog')
    this.searchModal.setAttribute('aria-label', 'Search atlas')
    this.searchModal.setAttribute('aria-hidden', 'true')
    const searchBar = document.createElement('div')
    searchBar.className = 'search-bar'
    const slashSpan = document.createElement('span')
    slashSpan.className = 'search-slash'
    slashSpan.textContent = '/'
    this.searchInput.className = 'map-search-input'
    this.searchInput.type = 'text'
    this.searchInput.placeholder = 'Search threads, fibers, districts…'
    this.searchInput.autocomplete = 'off'
    this.searchInput.spellcheck = false
    this.searchCount.className = 'map-search-count'
    this.searchClose.className = 'map-search-close'
    this.searchClose.type = 'button'
    this.searchClose.title = 'Close search (Esc)'
    this.searchClose.setAttribute('aria-label', 'Close search')
    const key = document.createElement('span')
    key.className = 'key'
    key.textContent = 'ESC'
    const word = document.createElement('span')
    word.className = 'word'
    word.textContent = 'Cancel'
    this.searchClose.append(key, word)
    searchBar.append(slashSpan, this.searchInput, this.searchCount, this.searchClose)
    this.searchList.className = 'map-search-results'
    this.searchList.setAttribute('role', 'listbox')
    this.searchModal.append(searchBar, this.searchList)

    // Tooltip, Toast, Loading overlay
    this.tooltipEl.className = 'map-tooltip'
    this.tooltipEl.setAttribute('role', 'tooltip')
    this.toastEl.className = 'map-toast'
    this.toastEl.setAttribute('role', 'status')
    this.loadingEl.className = 'map-loading'
    this.loadingMsg.className = 'map-loading-msg'
    this.loadingMsg.textContent = 'Charting the fleet…'
    this.retryBtn.className = 'map-retry'
    this.retryBtn.textContent = 'Retry'
    this.retryBtn.hidden = true
    this.loadingEl.append(this.loadingMsg, this.retryBtn)

    // The top bar comes first in the tab order; its z-index keeps it over the labels.
    this.el.append(
      this.canvasHost,
      this.hud.top,
      this.labelsEl,
      this.hud.chips,
      this.surface.el,
      this.searchModal,
      this.tooltipEl,
      this.toastEl,
      this.loadingEl,
    )
  }

  private bindUiEvents(): void {
    // What a press, a key or an edit opens or closes moves labels, so it draws
    for (const type of ['pointerdown', 'wheel', 'keydown', 'click', 'input']) {
      this.el.addEventListener(type, () => this.invalidate(), { capture: true, passive: true })
    }
    this.retryBtn.onclick = () => void this.loadTerrain()
    this.searchClose.onclick = e => {
      e.stopPropagation()
      this.closeSearch()
    }
    this.searchInput.addEventListener('input', () => this.updateSearch(this.searchInput.value))
    this.searchInput.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        if (this.searchResults.length) {
          this.searchIndex = (this.searchIndex + 1) % this.searchResults.length
          this.renderSearchResults()
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        if (this.searchResults.length) {
          this.searchIndex = (this.searchIndex - 1 + this.searchResults.length) % this.searchResults.length
          this.renderSearchResults()
        }
      } else if (e.key === 'Enter') {
        e.preventDefault()
        if (this.searchResults[this.searchIndex]) this.activateSearchResult(this.searchResults[this.searchIndex])
      }
    })

    document.addEventListener('visibilitychange', this.onVisibilityChange)
    window.addEventListener('keydown', this.onWindowKeydown)
    window.addEventListener('resize', this.onResize)
    window.visualViewport?.addEventListener('resize', this.fitSearchToKeyboard)
    window.visualViewport?.addEventListener('scroll', this.fitSearchToKeyboard)

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.onResize())
      this.resizeObserver.observe(this.el)
    }
  }

  private setLens(value: LensState | null): void {
    this.lens = value
    this.el.classList.toggle('lens-active', Boolean(value))
    this.hud.showLens(value, this.locked)
    this.applyColors()
  }

  private async loadTerrain(): Promise<void> {
    if (this.disposed) return
    // A world on screen stays there while the next one loads.
    this.loadingEl.hidden = Boolean(this.atlas)
    this.retryBtn.hidden = true
    this.loadingMsg.textContent = 'Charting the fleet…'

    this.abortController?.abort()
    const ctrl = new AbortController()
    this.abortController = ctrl

    let timedOut = false
    const timeoutId = window.setTimeout(() => {
      timedOut = true
      ctrl.abort('timeout')
    }, TERRAIN_TIMEOUT_MS)

    try {
      const url = `${this.opts.base.replace(/\/+$/, '')}/api/v1/map/terrain`
      const resp = await daemonFetch(url, { signal: ctrl.signal })
      if (!resp.ok) {
        throw new Error(await responseError(resp, 'Could not load map terrain'))
      }
      const data = (await resp.json()) as TerrainBundle
      if (this.disposed) return

      this.bundle = {
        ...data,
        continents: Array.isArray(data.continents) ? data.continents : [],
        areas: Array.isArray(data.areas) ? data.areas : [],
        cities: Array.isArray(data.cities)
          ? data.cities.map(n => ({
              ...n,
              state: n.column
                ? cityState({
                    column: n.column,
                    turn: n.turn,
                    status: n.status,
                    horizon: n.horizon,
                    kind: n.kind,
                  })
                : n.state,
            }))
          : [],
        areaLinks: Array.isArray(data.areaLinks) ? data.areaLinks : [],
        domainLinks: Array.isArray(data.domainLinks) ? data.domainLinks : [],
      }
      this.bundleLoads++

      if (!this.initThree()) {
        this.loadingMsg.textContent = 'WebGL is unavailable in this environment.'
        this.retryBtn.hidden = true
        return
      }

      this.assemble()
      if (!this.atlas) this.warmupShaders()
      if (this.atlas) this.scheduleCompositePoll(true)
    } catch (err) {
      if (this.disposed) return
      const timeout = timedOut || ctrl.signal.reason === 'timeout'
      if (!timeout && (ctrl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError'))) return
      this.loadingEl.hidden = false
      if (timeout) {
        this.loadingMsg.textContent = 'Timed out loading fleet map after 45s.'
        this.retryBtn.hidden = false
        return
      }
      this.loadingMsg.textContent = isDaemonBooting(err)
        ? 'The daemon is starting…'
        : `Could not load fleet map: ${daemonErrorMessage(err)}`
      this.retryBtn.hidden = false
    } finally {
      clearTimeout(timeoutId)
    }
  }

  private initThree(): boolean {
    if (this.renderer) return true
    try {
      const { width, height } = this.viewportSize()
      const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: false })
      this.dpr = Math.min(window.devicePixelRatio || 1, 2)
      renderer.setPixelRatio(this.dpr)
      renderer.setSize(width, height)
      renderer.shadowMap.enabled = true
      renderer.shadowMap.type = THREE.PCFShadowMap
      renderer.toneMapping = THREE.ACESFilmicToneMapping
      renderer.toneMappingExposure = 1.12
      this.canvasHost.replaceChildren(renderer.domElement)

      const scene = new THREE.Scene()
      const camera = new THREE.OrthographicCamera(-120, 120, 75, -75, 0.1, 750)

      // A phone's budget: half the MSAA and a quarter of the shadow map.
      const msaaSamples = renderer.capabilities.isWebGL2 ? Math.min(this.coarse ? 2 : 4, renderer.capabilities.maxSamples || 4) : 0
      const supportsHalfFloat =
        renderer.capabilities.isWebGL2 && Boolean(renderer.extensions.get('EXT_color_buffer_float'))
      this.rtW = Math.max(1, Math.round(width * this.dpr))
      this.rtH = Math.max(1, Math.round(height * this.dpr))
      this.rtFilter = THREE.LinearFilter
      const pixelRT = new THREE.WebGLRenderTarget(this.rtW, this.rtH, {
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        type: supportsHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType,
        samples: msaaSamples,
        depthBuffer: true,
        stencilBuffer: false,
      })

      const postScene = new THREE.Scene()
      const postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
      const postMat = new THREE.ShaderMaterial({
        uniforms: {
          tDiffuse: { value: pixelRT.texture },
          uNight: { value: 1.0 },
        },
        vertexShader: `
          varying vec2 vUv;
          void main(){
            vUv=uv;
            gl_Position=vec4(position.xy,0.0,1.0);
          }
        `,
        fragmentShader: `
          uniform sampler2D tDiffuse;
          uniform float uNight;
          varying vec2 vUv;
          void main(){
            vec4 raw=texture2D(tDiffuse,vUv);
            gl_FragColor=raw;
            #include <tonemapping_fragment>
            #include <colorspace_fragment>
            vec3 c=gl_FragColor.rgb;
            float lum=dot(c,vec3(0.299,0.587,0.114));
            vec3 shadowTint=mix(vec3(0.988,0.996,1.012),vec3(0.972,0.994,1.024),uNight);
            vec3 hiTint=mix(vec3(1.012,1.004,0.990),vec3(1.018,1.004,0.980),uNight);
            c*=mix(shadowTint,hiTint,smoothstep(0.18,0.80,lum));
            gl_FragColor=vec4(clamp(c,0.0,1.0),1.0);
          }
        `,
        depthTest: false,
        depthWrite: false,
        toneMapped: true,
      })
      const postQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMat)
      postScene.add(postQuad)

      const hemi = new THREE.HemisphereLight('#fff4dc', '#4a6062', 1.05)
      scene.add(hemi)
      const sun = new THREE.DirectionalLight('#fff0cc', 3.25)
      sun.position.copy(this.sunDir).multiplyScalar(240)
      sun.castShadow = shadowsEnabled(this.view.upp)
      sun.shadow.intensity = shadowIntensity(this.view.upp)
      sun.shadow.mapSize.set(this.shadowSize, this.shadowSize)
      Object.assign(sun.shadow.camera, { left: -150, right: 150, top: 150, bottom: -150, near: 10, far: 480 })
      sun.shadow.bias = -0.00022
      sun.shadow.normalBias = 0.015
      sun.shadow.radius = 2.0
      scene.add(sun)
      scene.add(sun.target)

      const aoPlane = new THREE.PlaneGeometry(1, 1)
      aoPlane.rotateX(-Math.PI / 2)
      this.geos = {
        box: new THREE.BoxGeometry(1, 1, 1),
        hex: new THREE.CylinderGeometry(0.985, 1, 1, 6),
        cyl: new THREE.CylinderGeometry(1, 1, 1, 12),
        taperCyl: new THREE.CylinderGeometry(0.76, 1, 1, 12),
        dome: new THREE.SphereGeometry(1, 12, 6, 0, Math.PI * 2, 0, Math.PI / 2),
        ao: aoPlane,
        canopy: makeCanopyGeometry(),
        conifer: new THREE.ConeGeometry(0.5, 1, 7),
        trunk: new THREE.CylinderGeometry(1, 1, 1, 5, 1, true),
        gable: makeGableGeometry(),
        hipCap: makeHipCapGeometry(),
        hull: makeHullGeometry(),
        sail: makeSailGeometry(),
      }

      this.terrainDetailTex = makeTerrainDetailTexture(renderer)
      this.textures = this.buildTextures(renderer)
      this.renderer = renderer
      this.scene = scene
      this.camera = camera
      this.pixelRT = pixelRT
      this.postScene = postScene
      this.postCam = postCam
      this.postMat = postMat
      this.postQuad = postQuad
      this.hemi = hemi
      this.sun = sun
      return true
    } catch {
      return false
    }
  }

  private makeCanvasTex(
    renderer: THREE.WebGLRenderer,
    S: number,
    draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
    opts: { w?: number; h?: number; nearest?: boolean; repeat?: [number, number] } = {},
  ): THREE.CanvasTexture {
    const c = document.createElement('canvas')
    c.width = opts.w || S
    c.height = opts.h || S
    const ctx = c.getContext('2d')!
    draw(ctx, c.width, c.height)
    const tex = new THREE.CanvasTexture(c)
    tex.colorSpace = THREE.SRGBColorSpace
    tex.minFilter = THREE.LinearMipmapLinearFilter
    tex.magFilter = opts.nearest ? THREE.NearestFilter : THREE.LinearFilter
    tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy())
    if (opts.repeat) {
      tex.wrapS = tex.wrapT = THREE.RepeatWrapping
      tex.repeat.set(opts.repeat[0], opts.repeat[1])
    }
    return tex
  }

  private buildTextures(renderer: THREE.WebGLRenderer): MapTextures {
    const T_MAP: MapTextures = {}
    const inHex = (x: number, y: number, S: number, r = 0.43): boolean => Math.hypot(x - S / 2, y - S / 2) < S * r
    for (const [role, seed, base, tufts, dappleA] of [
      ['land', 101, '#f2f4ed', 14, 0.26],
      ['meadow', 202, '#f6f6ec', 24, 0.32],
      ['valley', 303, '#eef4ee', 18, 0.28],
    ] as const) {
      T_MAP[role] = this.makeCanvasTex(renderer, 128, (ctx, S) => {
        const rnd = prng(seed)
        ctx.fillStyle = base
        ctx.fillRect(0, 0, S, S)
        for (let i = 0; i < 24; i++) {
          const x = rnd() * S
          const y = rnd() * S
          const rx = 6 + rnd() * 13
          const ry = 4 + rnd() * 9
          ctx.fillStyle = rnd() > 0.48 ? `rgba(255,254,238,${dappleA})` : `rgba(162,184,154,${dappleA * 0.85})`
          ctx.beginPath()
          ctx.ellipse(x, y, rx, ry, rnd() * Math.PI, 0, Math.PI * 2)
          ctx.fill()
        }
        for (let i = 0; i < 220; i++) {
          const x = Math.floor(rnd() * S)
          const y = Math.floor(rnd() * S)
          ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,246,.22)' : 'rgba(132,156,128,.16)'
          ctx.fillRect(x, y, 2, 2)
        }
        for (let i = 0; i < tufts; i++) {
          const x = S * 0.14 + rnd() * S * 0.72
          const y = S * 0.14 + rnd() * S * 0.72
          if (!inHex(x, y, S, 0.41)) continue
          ctx.strokeStyle = 'rgba(104,132,98,.34)'
          ctx.lineWidth = 1.35
          ctx.lineCap = 'round'
          ctx.beginPath()
          ctx.moveTo(x - 2.2, y - 2.5)
          ctx.lineTo(x, y + 1)
          ctx.lineTo(x + 2.4, y - 2.2)
          ctx.stroke()
          ctx.strokeStyle = 'rgba(255,255,232,.40)'
          ctx.lineWidth = 1.0
          ctx.beginPath()
          ctx.moveTo(x, y + 1)
          ctx.lineTo(x + 0.4, y - 3.4)
          ctx.stroke()
        }
        strokeHexBevel(ctx, S, 0.36, 0.2)
      })
    }

    T_MAP.highland = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(404)
      ctx.fillStyle = '#f1f2ec'
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 7; i++) {
        const y = 10 + i * 17 + rnd() * 5
        ctx.fillStyle = i % 2 ? 'rgba(255,254,244,.26)' : 'rgba(176,184,172,.22)'
        ctx.fillRect(0, y, S, 5 + rnd() * 5)
      }
      for (let i = 0; i < 190; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        const sz = rnd() > 0.8 ? 2 : 1.5
        ctx.fillStyle = rnd() > 0.48 ? 'rgba(255,255,248,.32)' : 'rgba(118,128,118,.25)'
        ctx.fillRect(x, y, sz, sz)
      }
      strokeHexBevel(ctx, S, 0.42, 0.26)
    })

    T_MAP.alpine = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(505)
      ctx.fillStyle = '#f1f2ef'
      ctx.fillRect(0, 0, S, S)
      const v = hexVerts(S, 0.48)
      const cx = S * 0.46
      const cy = S * 0.46
      for (let k = 0; k < 6; k++) {
        const a = v[k]
        const b = v[(k + 1) % 6]
        ctx.beginPath()
        ctx.moveTo(cx, cy)
        ctx.lineTo(a[0], a[1])
        ctx.lineTo(b[0], b[1])
        ctx.closePath()
        ctx.fillStyle = k >= 3 ? 'rgba(255,255,250,.26)' : 'rgba(148,160,166,.22)'
        ctx.fill()
      }
      for (let i = 0; i < 220; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,.36)' : 'rgba(112,122,128,.26)'
        ctx.fillRect(x, y, 2, 2)
      }
      strokeHexBevel(ctx, S, 0.48, 0.3)
    })

    T_MAP.peak = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(606)
      ctx.fillStyle = '#f7f9f7'
      ctx.fillRect(0, 0, S, S)
      const v = hexVerts(S, 0.48)
      const cx = S * 0.45
      const cy = S * 0.44
      for (let k = 0; k < 6; k++) {
        const a = v[k]
        const b = v[(k + 1) % 6]
        ctx.beginPath()
        ctx.moveTo(cx, cy)
        ctx.lineTo(a[0], a[1])
        ctx.lineTo(b[0], b[1])
        ctx.closePath()
        ctx.fillStyle = k >= 3 ? 'rgba(255,255,255,.34)' : 'rgba(164,180,192,.24)'
        ctx.fill()
      }
      for (let i = 0; i < 150; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.55 ? 'rgba(255,255,255,.42)' : 'rgba(145,158,168,.20)'
        ctx.fillRect(x, y, 2, 1.5)
      }
      strokeHexBevel(ctx, S, 0.52, 0.28)
    })

    T_MAP.rock = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(707)
      ctx.fillStyle = '#edece6'
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 10; i++) {
        const y = i * 13 + rnd() * 3
        const h = 4 + rnd() * 5
        ctx.fillStyle = i % 2 ? 'rgba(255,253,246,.24)' : 'rgba(118,128,136,.24)'
        ctx.fillRect(0, y, S, h)
        ctx.fillStyle = 'rgba(84,94,104,.22)'
        ctx.fillRect(0, y + h, S, 1.2)
      }
      for (let i = 0; i < 200; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,254,248,.24)' : 'rgba(98,108,116,.24)'
        ctx.fillRect(x, y, 2, 2)
      }
    })

    T_MAP.sand = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(808)
      ctx.fillStyle = '#f6f3e8'
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 300; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.48 ? 'rgba(255,252,238,.36)' : 'rgba(168,150,114,.24)'
        ctx.fillRect(x, y, 2, 2)
      }
      strokeHexBevel(ctx, S, 0.34, 0.18)
    })

    T_MAP.foam = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(909)
      ctx.fillStyle = '#f4f8f6'
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 180; i++) {
        const x = Math.floor(rnd() * S)
        const y = Math.floor(rnd() * S)
        ctx.fillStyle = rnd() > 0.45 ? 'rgba(255,255,255,.38)' : 'rgba(155,186,184,.22)'
        ctx.fillRect(x, y, 2, 2)
      }
    })

    T_MAP.shallow = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const rnd = prng(1010)
      ctx.fillStyle = '#eef6f4'
      ctx.fillRect(0, 0, S, S)
      for (let i = 0; i < 16; i++) {
        const x = rnd() * S
        const y = rnd() * S
        const len = 10 + rnd() * 18
        ctx.strokeStyle = i % 2 ? 'rgba(255,255,255,.32)' : 'rgba(130,174,178,.24)'
        ctx.lineWidth = 1.5
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.moveTo(x - len / 2, y)
        ctx.quadraticCurveTo(x, y - 2.5, x + len / 2, y)
        ctx.stroke()
      }
    })

    T_MAP.sea = this.makeCanvasTex(
      renderer,
      256,
      (ctx, S) => {
        const rnd = prng(1111)
        ctx.fillStyle = '#f6f8f8'
        ctx.fillRect(0, 0, S, S)
        for (let i = 0; i < 900; i++) {
          const x = Math.floor(rnd() * S)
          const y = Math.floor(rnd() * S)
          ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,255,.042)' : 'rgba(92,132,150,.036)'
          ctx.fillRect(x, y, 2, 1)
        }
        ctx.lineCap = 'round'
        for (let i = 0; i < 44; i++) {
          const x = rnd() * S
          const y = rnd() * S
          const w = 7 + rnd() * 9
          for (const ox of [-S, 0, S]) {
            for (const oy of [-S, 0, S]) {
              ctx.strokeStyle = 'rgba(255,255,255,.11)'
              ctx.lineWidth = 1.0
              ctx.beginPath()
              ctx.moveTo(x + ox - w * 0.5, y + oy)
              ctx.quadraticCurveTo(x + ox, y + oy - 1.3, x + ox + w * 0.5, y + oy)
              ctx.stroke()
              ctx.strokeStyle = 'rgba(84,124,146,.075)'
              ctx.lineWidth = 0.9
              ctx.beginPath()
              ctx.moveTo(x + ox - w * 0.42, y + oy + 1.2)
              ctx.quadraticCurveTo(x + ox, y + oy + 0.1, x + ox + w * 0.42, y + oy + 1.2)
              ctx.stroke()
            }
          }
        }
      },
      { repeat: [64, 64] },
    )

    T_MAP.laneDash = this.makeCanvasTex(renderer, 64, (ctx, S) => {
      ctx.clearRect(0, 0, S, S)
      const gX = ctx.createLinearGradient(0, 0, S, 0)
      gX.addColorStop(0, 'rgba(255,255,255,0)')
      gX.addColorStop(0.16, 'rgba(255,255,255,1)')
      gX.addColorStop(0.84, 'rgba(255,255,255,1)')
      gX.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.fillStyle = gX
      ctx.fillRect(0, 0, S, S)
      ctx.globalCompositeOperation = 'destination-in'
      const gY = ctx.createLinearGradient(0, 0, 0, S)
      gY.addColorStop(0, 'rgba(255,255,255,0)')
      gY.addColorStop(0.14, 'rgba(255,255,255,1)')
      gY.addColorStop(0.86, 'rgba(255,255,255,1)')
      gY.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.fillStyle = gY
      ctx.fillRect(0, 0, S, S)
    })

    T_MAP.river = this.makeCanvasTex(
      renderer,
      64,
      (ctx, S) => {
        const rnd = prng(1212)
        ctx.fillStyle = '#d9ecee'
        ctx.fillRect(0, 0, S, S)
        const depth = ctx.createLinearGradient(0, 0, S, 0)
        depth.addColorStop(0, 'rgba(242,252,250,.48)')
        depth.addColorStop(0.14, 'rgba(210,238,240,.22)')
        depth.addColorStop(0.38, 'rgba(92,138,152,.22)')
        depth.addColorStop(0.5, 'rgba(76,120,136,.30)')
        depth.addColorStop(0.62, 'rgba(92,138,152,.22)')
        depth.addColorStop(0.86, 'rgba(210,238,240,.22)')
        depth.addColorStop(1, 'rgba(242,252,250,.48)')
        ctx.fillStyle = depth
        ctx.fillRect(0, 0, S, S)
        for (let i = 0; i < 12; i++) {
          const x = 9 + rnd() * (S - 18)
          const y = rnd() * S
          const h = 11 + rnd() * 16
          const w = 1.4 + rnd() * 1.6
          ctx.fillStyle = rnd() > 0.45 ? 'rgba(240,252,252,.24)' : 'rgba(176,220,228,.20)'
          for (const oy of [-S, 0, S]) ctx.fillRect(x, y + oy, w, h)
        }
      },
      { repeat: [1, 2] },
    )

    T_MAP.lanternGlow = this.makeCanvasTex(renderer, 128, (ctx, S) => {
      const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2)
      g.addColorStop(0, 'rgba(255,252,228,.98)')
      g.addColorStop(0.22, 'rgba(255,224,132,.78)')
      g.addColorStop(0.52, 'rgba(255,192,82,.30)')
      g.addColorStop(1, 'rgba(255,176,60,0)')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, S, S)
    })

    T_MAP.beam = this.makeCanvasTex(
      renderer,
      64,
      (ctx, W, H) => {
        const g = ctx.createLinearGradient(0, 0, 0, H)
        g.addColorStop(0, 'rgba(255,248,214,.88)')
        g.addColorStop(0.22, 'rgba(255,226,144,.52)')
        g.addColorStop(0.58, 'rgba(255,200,96,.18)')
        g.addColorStop(1, 'rgba(255,186,72,0)')
        ctx.fillStyle = g
        ctx.fillRect(0, 0, W, H)
      },
      { w: 64, h: 128 },
    )

    T_MAP.wall = this.makeCanvasTex(
      renderer,
      128,
      (ctx, S) => {
        const rnd = prng(1313)
        ctx.fillStyle = '#f6f5f0'
        ctx.fillRect(0, 0, S, S)
        for (let row = 0; row < 8; row++) {
          const y = row * 16
          ctx.fillStyle = row % 2 ? 'rgba(255,254,248,.16)' : 'rgba(155,146,128,.10)'
          ctx.fillRect(0, y, S, 15)
          ctx.fillStyle = 'rgba(116,108,94,.13)'
          ctx.fillRect(0, y + 15, S, 1)
        }
        for (let i = 0; i < 240; i++) {
          const x = Math.floor(rnd() * S)
          const y = Math.floor(rnd() * S)
          ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,250,.18)' : 'rgba(128,120,106,.12)'
          ctx.fillRect(x, y, 2, 2)
        }
      },
      { repeat: [1, 1] },
    )

    T_MAP.roof = this.makeCanvasTex(
      renderer,
      128,
      (ctx, S) => {
        const rnd = prng(1414)
        ctx.fillStyle = '#f3f1ee'
        ctx.fillRect(0, 0, S, S)
        for (let row = 0; row < 10; row++) {
          const y = Math.round(row * 12.8)
          ctx.fillStyle = row % 2 ? 'rgba(255,252,246,.15)' : 'rgba(118,96,88,.14)'
          ctx.fillRect(0, y, S, 11)
          ctx.fillStyle = 'rgba(72,56,52,.22)'
          ctx.fillRect(0, y + 11, S, 1.5)
          const off = (row % 2) * 8
          for (let col = 0; col < 8; col++) {
            ctx.fillStyle = 'rgba(84,66,60,.14)'
            ctx.fillRect((col * 16 + off) % S, y, 1, 11)
          }
        }
        for (let i = 0; i < 160; i++) {
          const x = Math.floor(rnd() * S)
          const y = Math.floor(rnd() * S)
          ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,250,244,.14)' : 'rgba(92,74,68,.12)'
          ctx.fillRect(x, y, 2, 2)
        }
      },
      { repeat: [1, 1] },
    )
    T_MAP.active = T_MAP.roof

    T_MAP.ao = this.makeCanvasTex(renderer, 64, (ctx, S) => {
      const g = ctx.createRadialGradient(S / 2, S / 2, S * 0.08, S / 2, S / 2, S * 0.48)
      g.addColorStop(0, 'rgba(255,255,255,.72)')
      g.addColorStop(0.45, 'rgba(255,255,255,.38)')
      g.addColorStop(0.82, 'rgba(255,255,255,.08)')
      g.addColorStop(1, 'rgba(255,255,255,0)')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, S, S)
    })

    return T_MAP
  }

  private rawHeightAt(p: Axial): number {
    return this.rawHeights.get(key(p)) ?? 0.5
  }

  private ensureHaloTexture(): THREE.CanvasTexture {
    if (!this.haloTexture) {
      const c = document.createElement('canvas')
      c.width = c.height = 128
      const ctx = c.getContext('2d')!
      const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64)
      g.addColorStop(0, 'rgba(255,204,96,.82)')
      g.addColorStop(0.36, 'rgba(255,180,68,.42)')
      g.addColorStop(0.72, 'rgba(255,162,52,.14)')
      g.addColorStop(1, 'rgba(255,155,48,0)')
      ctx.fillStyle = g
      ctx.fillRect(0, 0, 128, 128)
      this.haloTexture = new THREE.CanvasTexture(c)
    }
    return this.haloTexture
  }

  private halo = (n: PlacedCity, x: number, y: number, z: number, ask = false): void => {
    if (!this.root) return
    this.signals.push({ type: 'halo', n, x, y: y + 0.055 * PROP, z, scale: ask ? ASK_HALO : WORK_HALO, ask })
    if (!ask) {
      this.signals.push({ type: 'forge-ring', n, x, y: y + 0.062 * PROP, z, scale: PROP })
      this.signals.push({ type: 'forge-glow', n, x, y: y + 1.38 * PROP, z, scale: 2.75 * PROP })
    }
  }

  private getAssetCtx(): AssetContext {
    return {
      box: this.batcher.box,
      cyl: this.batcher.cyl,
      put: this.batcher.put,
      ao: this.batcher.ao,
      scale: 1,
      textures: this.textures!,
      hostColor: h => (h ? hostColor(h) : null),
      biomeOf: id => biomeOf(id, this.contMap),
      smoke: (item, n, k, sway, rise) => this.smokes.push({ item, n, base: item.y, baseX: item.x, k, rise, sway }),
      boats: this.boats,
      signals: this.signals,
      signal: (type: SignalType, n, x, y, z, scale = 1, opts) => {
        this.signals.push({ type, n, x, y, z, scale, ...opts })
      },
      halo: this.halo,
      sampleHeight: (x, z) => (this.terrainSampler ? this.terrainSampler.sampleHeight(x, z) : 0.26),
      sampleSlope: (x, z) => (this.terrainSampler ? this.terrainSampler.sampleSlope(x, z) : 0),
      isInRiver: (x, z) => (this.terrainSampler ? this.terrainSampler.isInRiver(x, z) : false),
      isInWater: (x, z) => (this.terrainSampler ? this.terrainSampler.isInWater(x, z) : false),
      isNearMountain: t => {
        if (!this.mountainField?.l2) return false
        for (const [dq, dr] of DIRECTIONS) {
          if (this.mountainField.l2.has(`${t.q + dq},${t.r + dr}`)) return true
        }
        return false
      },
    }
  }

  /** A beacon's sprite: a disc (working) or a diamond (asking, review), white so the state colour shows through, with a darker rim. */
  private beaconTexture(shape: 'disc' | 'diamond'): THREE.CanvasTexture {
    const c = document.createElement('canvas')
    c.width = c.height = 64
    const g = c.getContext('2d')!
    g.beginPath()
    if (shape === 'disc') g.arc(30, 34, 22, 0, Math.PI * 2)
    else {
      g.moveTo(30, 8)
      g.lineTo(56, 34)
      g.lineTo(30, 60)
      g.lineTo(4, 34)
      g.closePath()
    }
    g.fillStyle = '#ffffff'
    g.fill()
    g.lineWidth = 6
    g.strokeStyle = 'rgba(70,52,40,.9)'
    g.stroke()
    return new THREE.CanvasTexture(c)
  }

  private makeBeaconMaterial(shape: 'disc' | 'diamond'): THREE.PointsMaterial {
    this.beaconTextures ??= { disc: this.beaconTexture('disc'), diamond: this.beaconTexture('diamond') }
    const mat = new THREE.PointsMaterial({
      size: BEACON.px + 2,
      sizeAttenuation: false,
      vertexColors: true,
      map: this.beaconTextures[shape],
      transparent: true,
      depthTest: false,
      depthWrite: false,
    })
    mat.customProgramCacheKey = () => 'map-beacon-host-v1'
    mat.onBeforeCompile = shader => {
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nattribute vec4 aHostColor;\nvarying vec4 vHostColor;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHostColor = aHostColor;')
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\nvarying vec4 vHostColor;')
        .replace(
          '#include <map_particle_fragment>',
          `#include <map_particle_fragment>
if (vHostColor.a > 0.5) {
  float td = length(gl_PointCoord - vec2(0.79, 0.21));
  if (td < 0.21) {
    vec3 tCol = td < 0.145 ? vHostColor.rgb : vec3(0.16, 0.12, 0.09);
    float ta = 1.0 - smoothstep(0.175, 0.21, td);
    diffuseColor.rgb = mix(diffuseColor.rgb, tCol, ta);
    diffuseColor.a = max(diffuseColor.a, ta * opacity * vColor.a);
  }
}`,
        )
    }
    return mat
  }

  private peekSavedUpp(): number | null {
    try {
      const saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null') as { upp?: unknown } | null
      return typeof saved?.upp === 'number' && Number.isFinite(saved.upp) && saved.upp > 0 ? saved.upp : null
    } catch {
      return null
    }
  }

  /**
   * Kick off asynchronous compilation of the map's shader programs (both
   * shadows-off and shadows-on variants) while the initial world builds in the
   * worker, so the GPU process links shaders in parallel with world generation
   * and neither the first frame nor zooming into region view stalls.
   */
  private warmupShaders(): void {
    if (this.warmupGroup || !this.renderer || !this.scene || !this.camera || !this.postScene || !this.postCam || !this.geos || !this.textures) return
    if (typeof this.renderer.compileAsync !== 'function') return

    const group = new THREE.Group()
    const sea = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshStandardMaterial({ color: SCHEMES.day.sea, map: this.textures.sea, roughness: 0.38, metalness: 0.04 }),
    )
    sea.receiveShadow = true
    group.add(sea)

    const terrainGeo = new THREE.BufferGeometry()
    terrainGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3))
    terrainGeo.setAttribute('aFarY', new THREE.BufferAttribute(new Float32Array(3), 1))
    terrainGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3))
    terrainGeo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(6), 2))
    terrainGeo.setAttribute('color', new THREE.BufferAttribute(new Uint8Array(9), 3, true))
    terrainGeo.setAttribute('aNightColor', new THREE.BufferAttribute(new Uint8Array(9), 3, true))
    const terrainMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      map: this.terrainDetailTex,
      roughness: 0.88,
      metalness: 0.02,
    })
    const dummyCover: CoverMapData = {
      minX: 0,
      minZ: 0,
      texelSize: 1,
      width: 1,
      height: 1,
      data: new Uint8Array(4),
      regionCount: 0,
      regionRows: 1,
      regionMeta: new Uint8Array(COVER_REGION_TEX_WIDTH),
      regionCover: new Uint8Array(COVER_REGION_TEX_WIDTH * 4),
      regionParents: new Uint8Array(COVER_REGION_TEX_WIDTH * 4),
      regions: [],
    }
    const cover = attachCoverShader(terrainMat, dummyCover)
    group.userData.onDispose = () => cover.dispose()
    const terrain = new THREE.Mesh(terrainGeo, terrainMat)
    terrain.castShadow = true
    terrain.receiveShadow = true
    group.add(terrain)

    const shoalGeo = new THREE.BufferGeometry()
    shoalGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3))
    shoalGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(12), 4))
    group.add(
      new THREE.Mesh(
        shoalGeo,
        new THREE.MeshBasicMaterial({ color: '#ffffff', vertexColors: true, transparent: true, depthWrite: false, side: THREE.FrontSide }),
      ),
    )

    const lakeGeo = new THREE.BufferGeometry()
    lakeGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3))
    lakeGeo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0]), 3))
    lakeGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(9), 3))
    const lake = new THREE.Mesh(
      lakeGeo,
      new THREE.MeshStandardMaterial({ color: '#ffffff', vertexColors: true, roughness: 0.14, metalness: 0.16, transparent: true, opacity: 0.93 }),
    )
    lake.receiveShadow = true
    group.add(lake)

    const river = buildRiverWaterMesh(
      { positions: new Float32Array(9), uvs: new Float32Array(6), widths: new Float32Array(3), farLift: new Float32Array(3), owners: [] },
      this.textures.river,
    )
    group.add(river.mesh)

    group.add(new THREE.Mesh(new THREE.PlaneGeometry(1, 1), makeSeaLaneMaterial(SCHEMES.day.lane, this.textures.laneDash)))

    const beaconGeo = new THREE.BufferGeometry()
    beaconGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(3), 3))
    beaconGeo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(4), 4))
    beaconGeo.setAttribute('aHostColor', new THREE.BufferAttribute(new Float32Array(4), 4))
    group.add(new THREE.Points(beaconGeo, this.makeBeaconMaterial('disc')))

    const addInst = (kind: GeometryKind, role: string, perInstanceGlow: boolean): void => {
      let geo = this.geos![kind]
      if (perInstanceGlow) {
        geo = geo.clone()
        geo.setAttribute('aGlow', new THREE.InstancedBufferAttribute(new Float32Array(1), 1))
      }
      const m = new THREE.InstancedMesh(geo, this.makeBatchMaterial(kind, role, 0, perInstanceGlow), 1)
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3), 3)
      m.receiveShadow = role !== 'ao'
      group.add(m)
    }
    addInst('ao', 'ao', false)
    for (const kind of ['box', 'canopy'] as const) {
      for (const role of ['leaf', 'wall'] as const) {
        for (const perInstanceGlow of [false, true]) {
          addInst(kind, role, perInstanceGlow)
        }
      }
    }

    this.warmupGroup = group
    const savedUpp = this.peekSavedUpp()
    const wantShadow = shadowsEnabled(savedUpp ?? this.view.upp)
    const run = async (): Promise<void> => {
      for (const cast of [!wantShadow, wantShadow]) {
        if (this.disposed || !this.renderer || !this.scene || !this.camera) return
        if (this.sun) this.sun.castShadow = cast
        this.renderer.setRenderTarget(this.pixelRT)
        const p = this.renderer.compileAsync(group, this.camera, this.scene)
        this.renderer.setRenderTarget(null)
        this.renderer.getContext?.().flush()
        await p
      }
      if (this.disposed || !this.renderer || !this.postScene || !this.postCam) return
      const postCompile = this.renderer.compileAsync(this.postScene, this.postCam)
      this.renderer.getContext?.().flush()
      await postCompile
    }
    this.warmupPromise = run()
  }

  private buildBeacons(fibers: readonly PlacedCity[]): void {
    this.beacons = []
    this.beaconTextures ??= { disc: this.beaconTexture('disc'), diamond: this.beaconTexture('diamond') }
    const colour: Record<string, string> = { working: '#e0862c', ask: '#e2532d', review: '#4c8b82' }
    for (const [shape, states] of [
      ['disc', ['working']],
      ['diamond', ['ask', 'review']],
    ] as const) {
      // Drawn in reverse order of `states`, so an asking diamond lies over a review diamond beside it
      const order = states as readonly string[]
      const marked = fibers.filter(f => order.includes(f.state)).sort((a, b) => order.indexOf(b.state) - order.indexOf(a.state))
      if (!marked.length) continue
      const pos = new Float32Array(marked.length * 3)
      const col = new Float32Array(marked.length * 4)
      const hostCol = new Float32Array(marked.length * 4)
      const c = new THREE.Color()
      const hc = new THREE.Color()
      marked.forEach((f, i) => {
        pos.set([f.x, this.roofOf(f) + 0.05, f.z], i * 3)
        c.set(colour[f.state])
        col.set([c.r, c.g, c.b, 1], i * 4)
        const h = f.origin || f.host
        if (h) {
          hc.set(hostColor(h))
          hostCol.set([hc.r, hc.g, hc.b, 1], i * 4)
        }
      })
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
      geo.setAttribute('color', new THREE.BufferAttribute(col, 4))
      geo.setAttribute('aHostColor', new THREE.BufferAttribute(hostCol, 4))
      const mat = this.makeBeaconMaterial(shape)
      const points = new THREE.Points(geo, mat)
      points.renderOrder = 20
      points.frustumCulled = false
      this.root!.add(points)
      this.beacons.push({ points, fibers: marked })
    }
  }

  /** One Points draw call for the warm beacon-fire glow atop every summit temple (>= 16 citers). */
  private buildTempleFires(atlas: AtlasLayout): void {
    this.templeFires = null
    const sites: Array<{ x: number; y: number; z: number }> = []
    for (const f of atlas.fibers) {
      if ((f.citedBy ?? 0) >= SUMMIT_TEMPLE_CITERS) {
        sites.push({ x: f.x, y: f.elevation + 1.68 * PROP, z: f.z })
      }
    }
    for (const f of atlas.plainFibers || []) {
      if (f.citers >= SUMMIT_TEMPLE_CITERS) {
        sites.push({ x: f.x, y: f.elevation + 1.68 * PROP, z: f.z })
      }
    }
    if (!sites.length || !this.textures?.lanternGlow) return
    const pos = new Float32Array(sites.length * 3)
    sites.forEach((s, i) => pos.set([s.x, s.y, s.z], i * 3))
    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    const points = new THREE.Points(
      geo,
      new THREE.PointsMaterial({
        size: 14,
        sizeAttenuation: false,
        color: '#ffb84d',
        map: this.textures.lanternGlow,
        transparent: true,
        opacity: 0.72,
        blending: THREE.AdditiveBlending,
        depthTest: true,
        depthWrite: false,
      }),
    )
    points.renderOrder = 15
    points.frustumCulled = false
    this.root!.add(points)
    this.templeFires = points
  }

  /** How much beacons show at this zoom, as their buildings grow. Three scales their size by the pixel ratio. */
  private syncBeacons(): void {
    const alpha = beaconAlpha(this.view.upp)
    for (const { points } of this.beacons) {
      points.visible = alpha > 0.01
      ;(points.material as THREE.PointsMaterial).opacity = alpha
    }
    if (this.templeFires) {
      const vis = this.view.upp <= TIER0
      this.templeFires.visible = vis
      if (vis) {
        const mat = this.templeFires.material as THREE.PointsMaterial
        const t = Math.min(1, Math.max(0, (TIER0 - this.view.upp) / (TIER0 - 0.008)))
        mat.size = 10 + t * 14
        mat.opacity = this.night ? 0.92 : 0.62
      }
    }
  }

  /**
   * Takes a stage's group out of the scene, to be freed after the next frame
   * has drawn its successor, so shader programs its materials share with the
   * new stage's stay linked; with no frame coming (a hidden page), at once.
   */
  private retire(group: THREE.Group | null): void {
    if (!group) return
    this.scene?.remove(group)
    this.retired.push(group)
    if (document.visibilityState === 'visible' && this.renderer && !this.disposed) this.invalidate()
    else this.freeRetired()
  }

  /** Frees what retired groups alone hold. */
  private freeRetired(): void {
    if (!this.retired.length) return
    const sharedGeos = new Set<THREE.BufferGeometry>(Object.values(this.geos ?? {}))
    const mats = new Set<THREE.Material>()
    for (const group of this.retired.splice(0)) {
      if (typeof group.userData.onDispose === 'function') {
        ;(group.userData.onDispose as () => void)()
        group.userData.onDispose = null
      }
      group.traverse(o => {
        if (o instanceof THREE.InstancedMesh) {
          o.dispose()
          o.userData.batch = null
        }
        const meshObj = o as { material?: THREE.Material | THREE.Material[]; geometry?: THREE.BufferGeometry }
        if (meshObj.material) {
          if (Array.isArray(meshObj.material)) meshObj.material.forEach(m => mats.add(m))
          else mats.add(meshObj.material)
        }
        if (!(o instanceof THREE.Sprite) && meshObj.geometry && !sharedGeos.has(meshObj.geometry)) {
          meshObj.geometry.dispose()
        }
      })
    }
    for (const m of mats) m.dispose()
  }

  private disposeSceneRoot(): void {
    this.retire(this.worldRoot)
    this.retire(this.dressRoot)
    if (this.warmupGroup) {
      this.retired.push(this.warmupGroup)
      this.warmupGroup = null
      this.warmupPromise = null
    }
    this.freeRetired()
    this.worldRoot = null
    this.dressRoot = null
    this.worldParts.clear()
    this.compactedBatches.clear()
    this.worldAnimated = []
    this.dressAnimated = []
    this.signalBatches = null
    this.root = null
    this.seaMesh = null
    this.worldKey = ''
  }

  private applyMatrix(item: BatchItem): void {
    this.dummy.position.set(item.x, item.y, item.z)
    this.dummy.scale.set(item.sx, item.sy, item.sz)
    this.dummy.rotation.set(item.slope || 0, item.rotation, 0, 'YXZ')
    this.dummy.updateMatrix()
  }

  private syncLOD(): void {
    const upp = this.view.upp
    this.lodTier = renderTier(upp)
    this.lodBandIdx = lodBand(upp)
    if (this.sun) {
      this.sun.castShadow = shadowsEnabled(upp)
      this.sun.shadow.intensity = shadowIntensity(upp)
    }
    for (const m of [...this.worldAnimated, ...this.dressAnimated]) {
      const b = m.userData.batch as BatchGroup
      m.visible = tierVisible(b.tier, upp)
    }
    for (const tm of this.terrainMeshes) {
      const vis = tierVisible(tm.mesh.userData.tier as RenderTier, upp)
      tm.mesh.visible = vis
      tm.shoalMesh.visible = vis
      if (tm.lakeMesh) tm.lakeMesh.visible = vis
    }
    if (this.riverWater) {
      this.riverWater.mesh.visible = tierVisible(this.riverWater.mesh.userData.tier as RenderTier, upp)
    }
    this.signalBatches?.updateLighting(this.night, this.lodTier, this.lens, this.matches)
    this.cameraViewKey = ''
    this.syncVisibleChunks()
    this.pickables = [
      ...this.terrainMeshes.filter(tm => tm.mesh.visible).map(tm => tm.mesh),
      ...(this.riverWater && this.riverWater.mesh.visible ? [this.riverWater.mesh] : []),
    ]
  }

  /**
   * Compact visible 24-unit terrain/shoal chunks and merged instance batches for
   * the current camera ground box and zoom band. No-ops when the visible chunk
   * set and colours are unchanged.
   */
  private syncVisibleChunks(): void {
    if (!this.terrainMeshes.length && !this.compactedBatches.size) return
    const vp = this.vp()
    if (vp.w <= 0 || vp.h <= 0) return
    const upp = this.view.upp
    // Terrain needs wider padding on +Z/+X for tall mountains and their sun-direction shadows.
    const tBox = viewGroundBounds(this.view, vp, 4, 4, 9)
    for (const tm of this.terrainMeshes) {
      tm.updateVisibleChunks(upp, tBox.minX, tBox.maxX + 2, tBox.minZ, tBox.maxZ)
    }
    // Instance chunk bounds are already projected from 3D transformed geometry into camera ground coordinates.
    const iBox = viewGroundBounds(this.view, vp, 0.5, 0.5, 0.5)
    const iMinX = iBox.minX
    const iMaxX = iBox.maxX + (shadowsEnabled(upp) ? 1.5 : 0)
    const iMinZ = iBox.minZ
    const iMaxZ = iBox.maxZ

    for (const cb of this.compactedBatches.values()) {
      const outMat = cb.mesh.instanceMatrix.array as Float32Array
      const outCol = cb.mesh.instanceColor!.array as Float32Array
      const outGlow = cb.glowAttr ? (cb.glowAttr.array as Float32Array) : null
      const res = compactInstanceParts(
        [cb.worldPart, cb.dressPart],
        upp,
        iMinX,
        iMaxX,
        iMinZ,
        iMaxZ,
        outMat,
        outCol,
        outGlow,
        cb.dirty,
      )
      if (!res.changed) continue
      const write = res.count
      cb.mesh.count = write
      cb.mesh.visible = write > 0
      if (write > 0) {
        cb.mesh.instanceMatrix.clearUpdateRanges()
        cb.mesh.instanceMatrix.addUpdateRange(0, write * 16)
        cb.mesh.instanceMatrix.needsUpdate = true
        cb.mesh.instanceColor!.clearUpdateRanges()
        cb.mesh.instanceColor!.addUpdateRange(0, write * 3)
        cb.mesh.instanceColor!.needsUpdate = true
        if (cb.glowAttr) {
          cb.glowAttr.clearUpdateRanges()
          cb.glowAttr.addUpdateRange(0, write)
          cb.glowAttr.needsUpdate = true
        }
      }
      cb.dirty = false
    }
  }

/**
   * Draws the atlas: the world (land, water, countryside, roads, harbours) when
   * the fleet's structure or the terrain's parameters changed, and the dress
   * (buildings, their signals and labels) every time. A change of threads'
   * states alone redresses the standing world.
   */
  private assemble(): void {
    if (!this.bundle || !this.scene || !this.geos || !this.textures) return
    const worldKey = this.structureKey()
    if (worldKey !== this.worldKey) this.requestWorld(worldKey)
    if (!this.atlas) return
    this.restate()
    this.dress(false)
    this.invalidate()
  }

  /**
   * Builds the world for structure `key` off the page's thread, unless a build
   * is under way. When it lands it replaces the standing world if the structure
   * still holds; if the structure moved meanwhile, it is dropped and the newest
   * structure built.
   */
  private requestWorld(key: string): void {
    if (this.worldBuilding) return
    this.worldBuilding = true
    this.worlds
      .build({ bundle: this.bundle!, heightMode: this.heightMode, params: DEFAULT_TERRAIN_PARAMS })
      .then(
        data => {
          this.worldBuilding = false
          if (this.disposed || !this.scene) return
          const now = this.structureKey()
          if (now !== key) {
            if (now !== this.worldKey) this.requestWorld(now)
            return
          }
          const first = !this.atlas
          if (first) {
            this.lighting = 'auto'
            this.night = isNightHour(localHour())
            this.hud.setLighting('auto')
          }
          this.buildWorld(data)
          this.worldKey = key
          this.restate()
          this.dress(true, !first)
          if (first) void this.showWorld()
          else this.invalidate()
        },
        (err: unknown) => {
          this.worldBuilding = false
          if (this.disposed) return
          if (this.scene) {
            const now = this.structureKey()
            if (now !== key && now !== this.worldKey) {
              this.requestWorld(now)
              return
            }
          }
          if (this.atlas) return
          this.loadingEl.hidden = false
          this.loadingMsg.textContent = `Could not chart the fleet: ${err instanceof Error ? err.message : String(err)}`
          this.retryBtn.hidden = false
        },
      )
  }

  /** Brings the first world on screen: restores view, precompiles both shadow variants, renders one hidden shadow frame behind the loader, then starts the frame loop and polls. */
  private async showWorld(): Promise<void> {
    this.compiling = true
    this.stopLoop()
    try {
      this.onResize()
      if (!this.restoreView()) this.setView(this.worldView() ?? this.view)
      this.syncLOD()
      if (this.warmupPromise) {
        await this.warmupPromise
        this.warmupPromise = null
        if (this.disposed) return
      }
      if (typeof this.renderer?.compileAsync === 'function' && this.scene && this.camera && this.postScene && this.postCam) {
        const wantShadow = shadowsEnabled(this.view.upp)
        for (const cast of [true, false]) {
          if (this.sun) this.sun.castShadow = cast
          this.renderer.setRenderTarget(this.pixelRT)
          const sceneCompile = this.renderer.compileAsync(this.scene, this.camera)
          this.renderer.setRenderTarget(null)
          this.renderer.getContext?.().flush()
          await sceneCompile
          if (this.disposed) return
        }
        const postCompile = this.renderer.compileAsync(this.postScene, this.postCam)
        this.renderer.getContext?.().flush()
        await postCompile
        if (this.disposed) return
        for (const p of this.renderer.info?.programs ?? []) {
          p.getUniforms()
          p.getAttributes()
        }
        // Render hidden shadow frames into pixelRT behind the loader so both the shadow-on transition
        // (`numDirLightShadows = 0` from the preceding shadows-off state) and steady-state (`= 1`) depth programs link now.
        if (this.sun && this.pixelRT) {
          const { width } = this.viewportSize()
          this.syncCamera()
          this.sun.castShadow = true
          this.sun.shadow.intensity = 1
          const restoredMeshes: Array<{ mesh: THREE.InstancedMesh; visible: boolean; count: number }> = []
          for (const cb of this.compactedBatches.values()) {
            if (cb.mesh.castShadow && (!cb.mesh.visible || cb.mesh.count === 0) && cb.capacity > 0) {
              restoredMeshes.push({ mesh: cb.mesh, visible: cb.mesh.visible, count: cb.mesh.count })
              cb.mesh.count = 1
              cb.mesh.visible = true
              break
            }
          }
          this.syncShadowCamera(width)
          this.renderer.setRenderTarget(this.pixelRT)
          this.renderer.render(this.scene, this.camera)
          this.renderer.render(this.scene, this.camera)
          this.renderer.setRenderTarget(null)
          for (const r of restoredMeshes) {
            r.mesh.count = r.count
            r.mesh.visible = r.visible
          }
          this.sun.castShadow = wantShadow
          this.sun.shadow.intensity = shadowIntensity(this.view.upp)
        }
      }
    } finally {
      this.compiling = false
    }
    if (this.warmupGroup) {
      this.retired.push(this.warmupGroup)
      this.warmupGroup = null
    }
    this.loadingEl.hidden = true
    this.bindCanvas()
    this.onResize()
    this.createLabels()
    this.syncLOD()
    if (this.pinned) this.syncCrumbs()
    this.invalidate()
    this.scheduleCompositePoll(true)
    clearInterval(this.autoLightTimer)
    this.autoLightTimer = window.setInterval(() => {
      if (this.lighting === 'auto') this.setMode('auto')
    }, AUTO_LIGHT_MS)
  }

  /** What the world is built from: the loaded bundle, each thread's place in it, and the height mode. */
  private structureKey(): string {
    const cities = this.bundle!.cities.map(c => [
      c.id,
      c.uid || c.id,
      c.continent,
      c.area,
      c.parent,
      c.depth,
      c.createdAt,
      c.isOrchestrator,
      c.hasTapestry,
    ])
    return JSON.stringify([this.bundleLoads, this.heightMode, cities])
  }

  /** Carries the bundle's thread states (and uids, which polls fill in) onto the standing atlas's fibers; the dress sets their scenery afresh. */
  private restate(): void {
    const byId = new Map(this.bundle!.cities.map(c => [c.id, c]))
    for (const f of this.atlas!.fibers) {
      // A thread gone from the bundle stays as it was until the world built without it lands.
      const c = byId.get(f.id)
      if (!c) continue
      for (const k of LIVE_FIELDS) (f as unknown as Record<string, unknown>)[k] = c[k]
      f.uid = c.uid
      delete f.scenery
    }
  }

  /** A stage's group, added to the scene and made where its builders put what they draw. */
  private stage(): THREE.Group {
    const group = new THREE.Group()
    this.scene!.add(group)
    this.root = group
    this.batcher.batches = new Map()
    return group
  }

  /** Wraps a world's data in meshes on a new world stage, retiring the old one: land, water, countryside, roads that serve any thread, harbours and boats. */
  private buildWorld(data: WorldData): void {
    this.retire(this.worldRoot)
    this.worldRoot = this.stage()
    this.terrainMeshes = []
    this.cameraViewKey = ''
    this.worldGen++
    this.lineageRenderedKey = ''
    this.citersArcsGroup = null
    this.seaLaneLines = []
    this.plainLabelSizes.clear()

    const atlas = data.atlas
    this.atlas = atlas
    this.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    this.regionById = new Map((atlas.regions || []).map(r => [r.id, r]))
    this.l3ByKey = new Map(atlas.level3.map(m => [key(m), m]))
    this.level3ByCont = new Map()
    for (const m of atlas.level3) {
      let bucket = this.level3ByCont.get(m.continent)
      if (!bucket) this.level3ByCont.set(m.continent, (bucket = []))
      bucket.push(m)
    }
    this.plainFiberById = new Map((atlas.plainFibers || []).map(f => [f.id, f]))
    this.plainFiberGrid = new Map()
    for (const f of atlas.plainFibers || []) {
      const ck = `${Math.floor(f.x / WORLD_CHUNK)},${Math.floor(f.z / WORLD_CHUNK)}`
      let bucket = this.plainFiberGrid.get(ck)
      if (!bucket) this.plainFiberGrid.set(ck, (bucket = []))
      bucket.push(f)
    }
    this.plainRoofs = data.plainRoofs ?? new Map()
    this.rawHeights = new Map(atlas.tiles.map(t => [key(t), t.height]))
    this.tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    this.worldBox = this.boxOf(atlas.tiles.map(t => ({ x: t.x, y: 0, z: t.z })))
    this.mountainField = data.mountainField
    this.terrainSampler = makeTerrainSampler(data.patches, data.rivers, this.tileMap)

    const sea = new THREE.Mesh(
      new THREE.PlaneGeometry(2400, 2400),
      new THREE.MeshStandardMaterial({
        color: SCHEMES.day.sea,
        map: this.textures!.sea,
        roughness: 0.38,
        metalness: 0.04,
      }),
    )
    sea.rotation.x = -Math.PI / 2
    sea.position.y = SEA_Y
    sea.receiveShadow = true
    this.worldRoot.add(sea)
    this.seaMesh = sea

    const terrain = buildDelaunayTerrain(data.terrain, data.coverMap, this.terrainDetailTex, {
      day: { scheme: SCHEMES.day, biomes: BIOMES.day },
      night: { scheme: SCHEMES.night, biomes: BIOMES.night },
    })
    terrain.cover.setView(this.view.upp, this.renderer?.getPixelRatio?.() ?? 1)
    this.worldRoot.userData.onDispose = () => terrain.cover.dispose()
    this.worldRoot.add(terrain.mesh, terrain.shoalMesh)
    if (terrain.lakeMesh) this.worldRoot.add(terrain.lakeMesh)
    this.terrainMeshes.push(terrain)

    this.riverWater = buildRiverWaterMesh(data.riverWater, this.textures!.river)
    this.riverWater.setView(this.view.upp)
    this.worldRoot.add(this.riverWater.mesh)

    this.citersArcsGroup = new THREE.Group()
    this.worldRoot.add(this.citersArcsGroup)

    this.roads = data.roads
    this.boats = data.boats
    this.batcher.batches = data.batches

    if (data.lane) {
      const laneGeo = new THREE.BufferGeometry()
      laneGeo.setAttribute('position', new THREE.BufferAttribute(data.lane.pos, 3))
      laneGeo.setAttribute('uv', new THREE.BufferAttribute(data.lane.uvs, 2))
      const laneMat = makeSeaLaneMaterial(SCHEMES.day.lane, this.textures!.laneDash)
      const laneMesh = new THREE.Mesh(laneGeo, laneMat)
      laneMesh.renderOrder = 2
      this.worldRoot.add(laneMesh)
      this.seaLaneLines.push(laneMesh)
    }

    const boatItems = new Set<BatchItem>()
    for (const b of this.boats) {
      boatItems.add(b.hull)
      boatItems.add(b.deck)
      boatItems.add(b.mast)
      boatItems.add(b.mainSail)
      boatItems.add(b.jibSail)
      boatItems.add(b.wake)
    }
    this.compactedBatches.clear()
    this.worldParts = this.buildCompactedParts(boatItems)
    this.worldAnimated = this.instantiateAnimated(this.worldRoot, boatItems)
  }

  /** Buildings, their signals, open threads' roads, beacons and labels: what threads' states draw, on the standing world. */
  private dress(worldRebuilt: boolean, attachLabels = true): void {
    const atlas = this.atlas!
    this.retire(this.dressRoot)
    this.dressRoot = this.stage()
    this.signals = []
    this.smokes = []

    this.hud.setChips(
      { ask: atlas.fibers.filter(f => f.state === 'ask').length, review: atlas.fibers.filter(f => f.state === 'review').length },
      atlas.continents.some(c => Boolean(c.shared)),
    )
    this.syncHosts()

    dressWorld({
      atlas,
      roads: this.roads,
      batcher: this.batcher,
      assetCtx: this.getAssetCtx(),
      contMap: this.contMap,
      rawHeightAt: p => this.rawHeightAt(p),
    })

    this.roofs = new Map()
    for (const batch of this.batcher.batches.values()) {
      if (!FLAT_ROLES.has(batch.role) && batch.kind !== 'trunk' && !TREE_ROLES.includes(batch.role)) {
        const geo = this.geos![batch.kind]
        if (!geo.boundingBox) geo.computeBoundingBox()
        const top = geo.boundingBox!.max.y
        for (const item of batch.items) {
          const owner = item.owner
          if (!owner || owner.isTile || owner.isContinent || owner.isPlainFiber) continue
          this.roofs.set(owner.id, Math.max(this.roofs.get(owner.id) ?? owner.elevation, item.y + item.sy * top))
        }
      }
    }
    this.buildBeacons(atlas.fibers)
    this.buildTempleFires(atlas)
    this.signalBatches = buildSignalBatches(
      this.signals,
      this.textures!,
      this.signals.some(s => s.type === 'halo') ? this.ensureHaloTexture() : this.haloTexture,
    )
    this.dressRoot.add(this.signalBatches.group)
    const smokeItems = new Set<BatchItem>()
    for (const s of this.smokes) smokeItems.add(s.item)
    const dressParts = this.buildCompactedParts(smokeItems)
    this.syncCompactedBatches(dressParts)
    this.dressAnimated = this.instantiateAnimated(this.dressRoot, smokeItems)
    if (attachLabels && !this.compiling && typeof this.renderer?.compile === 'function' && this.scene && this.camera) {
      // Attach newly created dress materials to the already-linked programs before freeRetired() releases the previous stage.
      this.renderer.setRenderTarget(this.pixelRT)
      this.renderer.compile(this.dressRoot, this.camera, this.scene)
      this.renderer.setRenderTarget(null)
    }

    this.syncLOD()
    if (attachLabels) this.createLabels()
    this.applyColors(worldRebuilt)
    if (this.pinned) {
      this.refreshPinnedSelection(worldRebuilt)
    }
    // An open search reads threads' states and hosts afresh
    if (this.searchOpen) this.updateSearch(this.searchInput.value, this.searchIndex)
  }

  private makeBatchMaterial(kind: GeometryKind, role: string, glow: number, perInstanceGlow = false): THREE.Material {
    if (role === 'ao') {
      return new THREE.MeshBasicMaterial({
        color: '#ffffff',
        map: this.textures!.ao,
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      })
    }
    const useTex = kind === 'box' || kind === 'hex' || kind === 'gable'
    const rockRole = useTex && (role === 'rock' || role === 'granite' || role === 'slate')
    const archTexRole = useTex && (role === 'wall' || role === 'roof' || role === 'active')
    const tex =
      kind === 'hex' || rockRole || archTexRole || (useTex && role === 'river')
        ? this.textures![rockRole ? 'rock' : role] || null
        : null
    const isMetal = kind === 'dome' || role === 'dome' || role === 'copper' || role === 'metal'
    const rough =
      role === 'river'
        ? 0.24
        : role === 'shallow'
          ? 0.3
          : isMetal
            ? 0.42
            : role === 'snow'
              ? 0.76
              : 0.86
    const metal =
      isMetal
        ? 0.24
        : role === 'river'
          ? 0.1
          : 0
    const stdMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      map: tex,
      roughness: rough,
      metalness: metal,
      emissive: '#ffffff',
      emissiveIntensity: perInstanceGlow ? 1 : glow,
      flatShading:
        kind === 'canopy' ||
        kind === 'conifer' ||
        kind === 'gable' ||
        kind === 'hipCap' ||
        kind === 'hull' ||
        kind === 'sail',
    })
    if (perInstanceGlow) {
      stdMat.customProgramCacheKey = () => 'inst-per-glow-v1'
      stdMat.onBeforeCompile = shader => {
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nattribute float aGlow;\nvarying float vGlow;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvGlow = aGlow;')
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', '#include <common>\nvarying float vGlow;')
          .replace(
            '#include <emissivemap_fragment>',
            '#include <emissivemap_fragment>\n#if defined(USE_COLOR) || defined(USE_INSTANCING_COLOR)\ntotalEmissiveRadiance *= vColor.rgb * vGlow;\n#else\ntotalEmissiveRadiance *= vGlow;\n#endif',
          )
      }
    } else {
      stdMat.onBeforeCompile = shader => {
        shader.fragmentShader = shader.fragmentShader.replace(
          '#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\n#if defined(USE_COLOR) || defined(USE_INSTANCING_COLOR)\ntotalEmissiveRadiance *= vColor.rgb;\n#endif',
        )
      }
    }
    if (role === 'smoke') {
      stdMat.transparent = true
      stdMat.opacity = 0.72
      stdMat.depthWrite = false
    }
    return stdMat
  }

  /** Precompute chunk-ordered matrices and glow values for every static merged batch in `this.batcher`. */
  private buildCompactedParts(
    animatedItems: ReadonlySet<BatchItem>,
  ): Map<string, { kind: GeometryKind; role: string; part: CompactedPart }> {
    const out = new Map<string, { kind: GeometryKind; role: string; part: CompactedPart }>()
    const plans = planMergedBatches(this.batcher.batches.values(), it => animatedItems.has(it), INSTANCE_CHUNK)
    for (const plan of plans) {
      const n = plan.items.length
      const masterMatrices = new Float32Array(n * 16)
      const masterColors = new Float32Array(n * 3)
      const hasGlow = plan.materialRole !== 'ao' && plan.items.some(e => e.glow > 0)
      const masterGlows = hasGlow ? new Float32Array(n) : undefined
      for (let i = 0; i < n; i++) {
        this.applyMatrix(plan.items[i].item)
        this.dummy.matrix.toArray(masterMatrices, i * 16)
        if (masterGlows) masterGlows[i] = plan.items[i].glow
      }
      out.set(plan.key, {
        kind: plan.kind,
        role: plan.materialRole,
        part: {
          items: plan.items,
          chunks: plan.chunks,
          masterMatrices,
          masterColors,
          masterGlows,
          lastMask: new Uint8Array(plan.chunks.length).fill(2),
        },
      })
    }
    return out
  }

  /**
   * Pair `this.worldParts` and `dressParts` into one shared `InstancedMesh` per
   * `(kind, materialKey)` on `worldRoot`. Reuses existing GPU buffers in place
   * across states-only polls unless a new key arrives or dress count outgrows capacity.
   */
  private syncCompactedBatches(dressParts: Map<string, { kind: GeometryKind; role: string; part: CompactedPart }>): void {
    if (!this.worldRoot) return
    const allKeys = new Set<string>([...this.worldParts.keys(), ...dressParts.keys(), ...this.compactedBatches.keys()])
    for (const key of allKeys) {
      const wEntry = this.worldParts.get(key)
      const dEntry = dressParts.get(key)
      const existing = this.compactedBatches.get(key)
      if (!wEntry && !dEntry) {
        if (existing) {
          existing.dressPart = null
          existing.worldPart = null
          existing.mesh.count = 0
          existing.mesh.visible = false
          existing.dirty = false
        }
        continue
      }
      const kind = (wEntry ?? dEntry)!.kind
      const role = (wEntry ?? dEntry)!.role
      const wp = wEntry?.part ?? null
      const dp = dEntry?.part ?? null
      const need = (wp?.items.length ?? 0) + (dp?.items.length ?? 0)
      const hasGlow = Boolean(wp?.masterGlows || dp?.masterGlows)

      if (existing && need <= existing.capacity && (!hasGlow || existing.hasGlow)) {
        existing.worldPart = wp
        existing.dressPart = dp
        existing.dirty = true
        continue
      }

      if (existing) {
        this.worldRoot.remove(existing.mesh)
        const oldGroup = new THREE.Group()
        oldGroup.add(existing.mesh)
        this.retire(oldGroup)
      }
      // Allocate modest headroom above dress count so subsequent state polls reuse GPU buffers without reallocating.
      const capacity = (wp?.items.length ?? 0) + Math.ceil((dp?.items.length ?? 0) * 1.25 + (dp ? 64 : 0))
      const material = this.makeBatchMaterial(kind, role, 0, hasGlow)
      let geo = this.geos![kind]
      let glowAttr: THREE.InstancedBufferAttribute | undefined
      if (hasGlow) {
        geo = geo.clone()
        glowAttr = new THREE.InstancedBufferAttribute(new Float32Array(capacity), 1)
        glowAttr.setUsage(THREE.DynamicDrawUsage)
        geo.setAttribute('aGlow', glowAttr)
      }
      const m = new THREE.InstancedMesh(geo, material, capacity)
      m.castShadow = !FLAT_ROLES.has(role)
      m.receiveShadow = role !== 'ao'
      m.frustumCulled = false
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3)
      m.instanceColor.setUsage(THREE.DynamicDrawUsage)
      m.count = 0
      m.visible = false
      this.worldRoot.add(m)
      this.compactedBatches.set(key, {
        key,
        kind,
        role,
        hasGlow,
        capacity,
        mesh: m,
        glowAttr,
        worldPart: wp,
        dressPart: dp,
        dirty: true,
      })
    }
  }

  /** Tiny uncompacted `InstancedMesh`es for per-frame animated items (boats, smoke). */
  private instantiateAnimated(group: THREE.Group, animatedItems: ReadonlySet<BatchItem>): THREE.InstancedMesh[] {
    const animated: THREE.InstancedMesh[] = []
    if (animatedItems.size === 0) return animated
    for (const batch of this.batcher.batches.values()) {
      const anim = batch.items.filter(it => animatedItems.has(it))
      if (!anim.length) continue
      const material = this.makeBatchMaterial(batch.kind, batch.role, batch.glow)
      const subBatch: BatchGroup = { ...batch, items: anim }
      const m = new THREE.InstancedMesh(this.geos![batch.kind], material, anim.length)
      m.castShadow = !FLAT_ROLES.has(batch.role)
      m.receiveShadow = batch.role !== 'ao'
      m.userData.batch = subBatch
      anim.forEach((item, i) => {
        item.index = i
        item.mesh = m
        this.applyMatrix(item)
        m.setMatrixAt(i, this.dummy.matrix)
      })
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      group.add(m)
      animated.push(m)
    }
    return animated
  }

  private matches = (n: PickOwner | null | undefined): boolean => {
    const lens = this.lens
    if (!lens) return true
    if (!n) return false
    if (lens.type === 'shared') return Boolean(n.shared)
    if (lens.type === 'search') {
      if (n.isTile) return lens.contIds.has(n.continent) || (Boolean(n.id) && lens.areaIds.has(n.id!))
      if (n.isPlainFiber) {
        return lens.areaIds.has(n.regionId) || lens.areaIds.has(n.area) || lens.contIds.has(n.continent)
      }
      return lens.cityIds.has(n.id) || lens.areaIds.has(n.area) || (Boolean(n.regionId) && lens.areaIds.has(n.regionId!)) || lens.contIds.has(n.continent)
    }
    if (n.isTile || n.isPlainFiber) return false
    if (lens.type === 'host') return (n.origin || n.host) === lens.value
    return lens.value === 'tapestry' ? Boolean(n.hasTapestry) : n.state === lens.value
  }

  /** Colours the scene for the lighting and lens; with `world` false, only the dress, the world's colours standing. */
  private applyColors(world = true): void {
    if (!this.scene || !this.renderer || !this.postMat || !this.hemi || !this.sun || !this.seaMesh) return
    const mode = this.night ? 'night' : 'day'
    const p = SCHEMES[mode]
    const bp = BIOMES[mode]
    this.tmpShared.set(p.shared)
    this.postMat.uniforms.uNight.value = this.night ? 1.0 : 0.0

    if (world) {
      for (const tm of this.terrainMeshes) {
        tm.updateColors(p, bp, this.lens, this.night, this.matches)
      }
      if (this.riverWater) {
        this.riverWater.updateColors(p, this.lens, this.night, this.matches)
      }
      for (const line of this.seaLaneLines) {
        const mat = line.material as THREE.MeshBasicMaterial
        mat.color.set(p.lane)
        mat.opacity = this.lens ? 0.08 : this.night ? 0.5 : 0.48
      }
    }

    const schemeCols: Record<string, THREE.Color> = {}
    for (const [rk, hex] of Object.entries(p)) schemeCols[rk] = new THREE.Color(hex)
    const biomeCols: Record<BiomeId, Record<string, THREE.Color>> = {
      mediterranean: {},
      temperate: {},
      savanna: {},
      nordic: {},
    }
    for (const bk of Object.keys(bp) as BiomeId[]) {
      for (const [rk, hex] of Object.entries(bp[bk])) {
        biomeCols[bk][rk] = new THREE.Color(hex)
      }
    }

    const dimMul = this.night ? 0.18 : 0.26
    const sharedMix = this.lens?.type === 'search' ? 0.22 : 0.13

    const customCache = new Map<string, THREE.Color>()
    const colorOf = (role: string, custom: string | null, item: BatchItem): void => {
      const colorRole = role === 'field' ? 'crop' : role
      let fallback: THREE.Color
      if (custom) {
        let cc = customCache.get(custom)
        if (!cc) {
          cc = new THREE.Color(custom)
          customCache.set(custom, cc)
        }
        fallback = cc
      } else {
        fallback = schemeCols[colorRole] || schemeCols.land
      }
      const useBiome = !custom && BIOME_ROLES.has(role)
      const src = (useBiome && item.biome && biomeCols[item.biome]?.[colorRole]) || fallback
      this.tmpCol.copy(src)
      if (this.lens) {
        if (!item.owner || !this.matches(item.owner)) {
          this.tmpGrey.setScalar(this.tmpCol.r * 0.2126 + this.tmpCol.g * 0.7152 + this.tmpCol.b * 0.0722)
          this.tmpCol.lerp(this.tmpGrey, 0.82).multiplyScalar(dimMul)
        } else if ((this.lens.type === 'shared' || this.lens.type === 'search') && item.owner.isTile && TERRAIN_ROLES.has(role)) {
          this.tmpCol.lerp(this.tmpShared, sharedMix)
        }
      }
    }

    const fillPart = (part: CompactedPart | null): void => {
      if (!part) return
      const mc = part.masterColors
      for (let i = 0; i < part.items.length; i++) {
        const entry = part.items[i]
        colorOf(entry.role, entry.custom, entry.item)
        mc[i * 3] = this.tmpCol.r
        mc[i * 3 + 1] = this.tmpCol.g
        mc[i * 3 + 2] = this.tmpCol.b
      }
    }
    for (const cb of this.compactedBatches.values()) {
      if (world) fillPart(cb.worldPart)
      fillPart(cb.dressPart)
      if (world || cb.dressPart) cb.dirty = true
      if (cb.role === 'ao') {
        ;(cb.mesh.material as THREE.MeshBasicMaterial).opacity = this.night ? 0.52 : 0.72
      } else {
        ;(cb.mesh.material as THREE.MeshStandardMaterial).emissiveIntensity = cb.hasGlow ? (this.night ? 1.65 : 0.48) : 0
      }
    }
    this.syncVisibleChunks()

    for (const m of world ? [...this.worldAnimated, ...this.dressAnimated] : this.dressAnimated) {
      const b = m.userData.batch as BatchGroup
      const items = b.items
      for (let i = 0; i < items.length; i++) {
        colorOf(b.role, items[i].custom ?? b.custom, items[i])
        m.setColorAt(i, this.tmpCol)
      }
      if (m.instanceColor) m.instanceColor.needsUpdate = true
      if (b.role === 'ao') {
        ;(m.material as THREE.MeshBasicMaterial).opacity = this.night ? 0.52 : 0.72
      } else {
        ;(m.material as THREE.MeshStandardMaterial).emissiveIntensity = b.glow * (this.night ? 1.65 : 0.48)
      }
    }

    if (world) {
      const seaMat = this.seaMesh.material as THREE.MeshStandardMaterial
      seaMat.color.set(p.sea)
      seaMat.roughness = this.night ? 0.42 : 0.36
      this.scene.background = new THREE.Color(p.sea)
      this.hemi.color.set(this.night ? '#b5cae8' : '#fff5dc')
      this.hemi.groundColor.set(this.night ? '#243748' : '#465c5e')
      this.hemi.intensity = this.night ? 1.95 : 1.05
      this.sun.color.set(this.night ? '#a7c2e4' : '#fff0c8')
      this.sun.intensity = this.night ? 1.95 : 3.25
      this.renderer.toneMappingExposure = this.night ? 1.16 : 1.08
    }



    for (const { points, fibers } of this.beacons) {
      const col = points.geometry.getAttribute('color') as THREE.BufferAttribute
      fibers.forEach((f, i) => col.setW(i, !this.lens || this.matches(f) ? 1 : 0.15))
      col.needsUpdate = true
    }
    this.signalBatches?.updateLighting(this.night, this.lodTier, this.lens, this.matches)

    this.el.classList.toggle('night', this.night)
    // A held lens quiets the places it finds nothing in.
    const lensed = this.lens && this.lens.type !== 'shared' && this.lens.type !== 'search' && this.atlas
      ? new Set(this.atlas.fibers.filter(this.matches).map(c => c.continent))
      : null
    for (const l of this.labelEls) {
      if (l.continent) {
        if (!this.lens) l.el.style.opacity = '1'
        else if (this.lens.type === 'shared') l.el.style.opacity = l.continent.shared ? '1' : '.32'
        else if (this.lens.type === 'search') {
          const hitCont = this.lens.contIds.has(l.continent.id) || this.lens.activeContIds.has(l.continent.id)
          const hitArea = Boolean(l.area && (this.lens.areaIds.has(l.area.id) || this.lens.contIds.has(l.continent.id)))
          l.el.style.opacity = (l.kind === 'area' ? hitArea : hitCont) ? '1' : '.28'
        } else {
          l.el.style.opacity = l.kind === 'node' || lensed?.has(l.continent.id) ? '1' : '.32'
        }
      }
    }
    this.invalidate()
  }

  private setMode(mode: LightingMode): void {
    this.lighting = mode
    this.night = mode === 'night' || (mode === 'auto' && isNightHour(localHour()))
    this.hud.setLighting(mode)
    this.applyColors()
  }

  // ── Camera ────────────────────────────────────────────────────────────────

  private vp(): Viewport {
    const { width, height } = this.viewportSize()
    return { w: width, h: height }
  }

  /** CSS px of map covered by the top bar, the lens chips, and the sheet or panel. */
  private insets(): Insets {
    const cover = this.surface.cover()
    const chipsShown = !(this.surface.narrow && this.surface.isOpen)
    return {
      top: this.hudCover.top,
      right: cover.right,
      bottom: Math.max(cover.bottom, chipsShown ? this.hudCover.bottom : 0),
      left: 0,
    }
  }

  /** The part of the map the HUD, sheet and panel leave, in map px; null when none is left. */
  visibleRect(): Rect | null {
    return visibleRect(this.vp(), this.insets())
  }

  private uppMax(): number {
    return this.worldBox ? uppMaxFor(this.worldBox, this.vp(), this.insets()) : 1
  }

  /** Measure what the top bar and lens chips cover. */
  private measureHud(): void {
    const root = this.el.getBoundingClientRect()
    const top = this.hud.top.getBoundingClientRect()
    const chips = this.hud.chips.getBoundingClientRect()
    this.hudCover = {
      top: top.height ? top.bottom - root.top : 0,
      bottom: chips.height ? root.bottom - chips.top : 0,
    }
  }

  /**
   * The ground box that frames `points` as the camera sees them (a raised point
   * frames as the ground it hides), padded by `pad` and at least `min` across.
   */
  private boxOf(points: ReadonlyArray<{ x: number; y: number; z: number }>, min = 0, pad = RADIUS): Box | null {
    if (!points.length) return null
    let minX = Infinity
    let maxX = -Infinity
    let minZ = Infinity
    let maxZ = -Infinity
    for (const p of points) {
      const g = groundOf(p.x, p.y, p.z)
      minX = Math.min(minX, g.x)
      maxX = Math.max(maxX, g.x)
      minZ = Math.min(minZ, g.z)
      maxZ = Math.max(maxZ, g.z)
    }
    const padX = pad + Math.max(0, min - (maxX - minX)) / 2
    const padZ = pad + Math.max(0, min - (maxZ - minZ)) / 2
    return { minX: minX - padX, maxX: maxX + padX, minZ: minZ - padZ, maxZ: maxZ + padZ }
  }

  private worldView(): View | null {
    return this.worldBox ? fitBox(this.worldBox, this.vp(), this.insets(), this.uppMax()) : null
  }

  /** The land under tiles, at the height the camera sees it. */
  private landOf(tiles: ReadonlyArray<{ x: number; z: number }>): { x: number; y: number; z: number }[] {
    return tiles.map(t => ({ x: t.x, y: this.terrainSampler ? Math.max(0, this.terrainSampler.sampleHeight(t.x, t.z)) : 0, z: t.z }))
  }

  /** A town's footprint and roofs. */
  private townOf(cities: ReadonlyArray<PlacedCity>): { x: number; y: number; z: number }[] {
    return cities.flatMap(c => [
      { x: c.x, y: c.elevation, z: c.z },
      { x: c.x, y: this.roofOf(c), z: c.z },
    ])
  }

  /** What framing a selection shows: a continent's land, a region's cells/town, or a plain fiber's neighbourhood. */
  private boxFor(item: PinSelectionItem): Box | null {
    if (!this.atlas) return null
    if (item.isContinent) return this.boxOf(this.landOf(this.atlas.tiles.filter(t => t.continent === item.id)), 12)
    if (item.isPlainFiber) {
      return this.boxOf([{ x: item.x, y: item.elevation, z: item.z }], 4, 1.2)
    }
    if (item.isTile) {
      const id = item.id
      const reg = id ? this.regionById.get(id) : undefined
      if (reg && reg.depth >= 1) {
        const contCells = this.level3ByCont.get(reg.continent) ?? this.atlas.level3
        const cells = contCells.filter(m => {
          if (m.continent !== reg.continent) return false
          const r = this.regionById.get(m.region ?? m.area)
          return r ? reg.pre <= r.pre && r.pre <= reg.post : m.area === reg.id
        })
        if (cells.length) return this.boxOf(this.landOf(cells), Math.min(10, Math.max(4, reg.extent * 1.1)))
        return this.boxOf(this.landOf([reg]), 6)
      }
      const found = id ? findDistrict(this.atlas, id) : null
      const town = found ? threadsIn(this.atlas, found.area) : []
      if (town.length) return this.boxOf(this.townOf(town), 6, 1.6)
      const cells = this.atlas.level3.filter(m => m.area === id)
      if (cells.length) return this.boxOf(this.landOf(cells), 10)
      return found ? this.boxOf(this.landOf([found.area]), 6) : null
    }
    return null
  }

  private roofOf(city: PlacedCity): number {
    return this.roofs.get(city.id) ?? city.elevation + 1
  }

  private plainRoofOf(fiber: PlacedPlainFiber): number {
    return this.plainRoofs.get(fiber.id) ?? fiber.elevation + 0.25
  }

  /** The ground point that shows where the selection stands: a building's roof, a continent's name, a region's pin. */
  private pinGround(): Ground | null {
    const p = this.pinnedPos
    const pinned = this.pinned
    if (!p || !pinned) return null
    if (pinned.isContinent) {
      const l = this.labelEls.find(e => e.kind === 'continent' && e.continent?.id === pinned.id)
      const at = l && (l.maxChildExtent && l.northP ? l.northP : l.p)
      if (at) return groundOf(at.x, at.y, at.z)
    }
    if (pinned.isPlainFiber) {
      return groundOf(p.x, this.plainRoofOf(pinned), p.z)
    }
    return groundOf(p.x, pinned.isTile || pinned.isContinent ? p.y : this.roofOf(pinned), p.z)
  }

  /** Write the camera now; any flight in progress ends. */
  private setView(v: View): void {
    this.flight = null
    this.applyView(v)
  }

  private applyView(v: View): void {
    this.view = v
    this.invalidate()
    this.el.dataset.view = `${v.cx.toFixed(3)},${v.cz.toFixed(3)},${v.upp.toFixed(5)}`
  }

  /** Fly to `to` over FLIGHT_MS; a pointer, a wheel or another flight interrupts it. */
  private fly(to: View | null): void {
    if (!to || sameView(to, this.view)) return
    this.tooltipEl.style.display = 'none'
    this.flight = { from: this.view, to, t0: performance.now() }
    this.invalidate()
  }

  private flyWorld(): void {
    this.fly(this.worldView())
  }

  private onSurfaceSettle(reframe = false): void {
    this.el.dataset.sheet = !this.surface.isOpen ? 'closed' : this.surface.narrow ? this.surface.detent : 'panel'
    this.syncCover()
    if (reframe && !this.surface.narrow) this.keepInView()
  }

  private syncCover(): void {
    this.el.style.setProperty('--cover-right', `${this.surface.cover().right}px`)
    // The panel's width moves the chips, which may wrap mid-drag: cover first, then measure.
    this.measureHud()
    this.labelsKey = ''
    this.invalidate()
  }

  private syncHosts(): void {
    if (!this.bundle) return
    this.hud.setHosts(
      collectHosts(this.bundle).filter(h => h !== 'local'),
      hostColor,
    )
    this.hud.showLens(this.lens, this.locked)
  }

  private onCrumb(depth: number): void {
    if (this.surface.narrow && this.surface.detent === 'full') this.surface.setDetent('peek')
    if (depth === 0) {
      this.flyWorld()
      return
    }
    const item = this.crumbTargets[depth - 1]
    if (item) this.select(item, 'fit')
  }

  private regionLookup(): RegionLookup {
    return { l3ByKey: this.l3ByKey, l2ByKey: this.tileMap, regionById: this.regionById }
  }

  /**
   * Name where the map is in the breadcrumb: the full region path (and fiber
   * name) of the selection while it is in sight, else the region chain under
   * the centre of the visible map; at world zoom, the world.
   */
  private syncCrumbs(): void {
    const r = this.visibleRect()
    const world = this.worldView()
    const near = renderTier(this.view.upp) > 0 && (!world || this.view.upp < world.upp * 0.8)
    const g = this.pinGround()
    const at = g && groundToScreen(this.view, this.vp(), g)
    const pinned = near && r && at && at.x >= r.x0 && at.x <= r.x1 && at.y >= r.y0 && at.y <= r.y1 ? this.pinned : null
    const targets: PinSelectionItem[] = []
    const names: string[] = []

    const pushChain = (regionId: string | undefined): void => {
      if (!this.atlas || !regionId) return
      const chain = regionChain(this.atlas, regionId)
      for (const reg of chain) {
        const sel = reg.depth === 0 ? this.continentSelection(reg.id) : this.districtSelection(reg.id)
        if (sel) {
          targets.push(sel)
          names.push(reg.name)
        }
      }
    }

    if (pinned) {
      if (pinned.isContinent) {
        pushChain(pinned.id)
      } else if (pinned.isTile) {
        pushChain(pinned.id ?? pinned.continent)
      } else if (pinned.isPlainFiber) {
        const rid = pinned.regionId || pinned.area || pinned.continent
        pushChain(rid)
        if (pinned.id !== rid) {
          targets.push(pinned)
          names.push(pinned.name)
        }
      } else {
        pushChain(pinned.regionId || pinned.area || pinned.continent)
        targets.push(pinned)
        names.push(pinned.name)
      }
    } else if (r && near) {
      const hit = this.landHitAt({ x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 })
      const reg = hit ? regionAt(hit.point.x, hit.point.z, 44 * this.view.upp, this.regionLookup()) : null
      if (reg) pushChain(reg.id)
    }

    this.crumbTargets = targets
    this.hud.setCrumbs(names)
  }

  /** The camera came to rest: name the place, and remember the view for coming back. Before a world there is neither. */
  private onSettle(): void {
    if (!this.atlas) return
    this.syncCrumbs()
    this.saveView()
  }

  private continentSelection(id: string | undefined): ContinentSelection | null {
    const cont = id ? this.contMap.get(id) : undefined
    return cont ? { ...cont, isContinent: true } : null
  }

  private districtSelection(regionId: string | undefined): TileOwner | null {
    if (!this.atlas || !regionId) return null
    const reg = this.regionById.get(regionId)
    if (reg && reg.depth >= 1) {
      const c = this.contMap.get(reg.continent)
      const area = c?.areas.find(x => x.id === reg.id)
      return {
        isTile: true,
        level: Math.min(3, reg.depth + 1),
        id: reg.id,
        continent: reg.continent,
        continentName: c?.name ?? reg.continent,
        areaName: reg.name,
        depth: reg.depth,
        parentId: reg.parentId,
        pre: reg.pre,
        post: reg.post,
        mass: reg.mass,
        cities: reg.cities,
        citedBy: reg.subtreeCiters,
        shared: Boolean(c?.shared || reg.shared),
        sampleFibers: area?.sampleFibers || [],
        x: reg.x,
        z: reg.z,
      }
    }
    for (const c of this.atlas.continents) {
      const a = c.areas.find(x => x.id === regionId)
      if (!a) continue
      return {
        isTile: true,
        level: 2,
        id: a.id,
        continent: c.id,
        continentName: c.name,
        areaName: a.name,
        depth: 1,
        parentId: c.id,
        mass: a.mass,
        cities: a.cities,
        citedBy: a.citedBy || 0,
        shared: Boolean(c.shared || a.shared),
        sampleFibers: a.sampleFibers || [],
        x: a.x,
        z: a.z,
      }
    }
    return null
  }

  /**
   * Select `item` and move the camera by the rule for how it was chosen: `fit`
   * frames a place, `ensure` brings the selection into the visible map without
   * zooming, `search` flies to it, `restore` leaves the camera where it is.
   */
  select(item: PinSelectionItem, how: 'fit' | 'ensure' | 'search' | 'restore', at?: { x: number; y: number; z: number }): void {
    this.pinSelection(item, at ?? null)
    if (how === 'restore') return
    const g = this.pinGround()
    const vp = this.vp()
    const insets = this.insets()
    if (!g || !visibleRect(vp, insets)) return
    const box = this.boxFor(item)
    if (box && (how === 'fit' || how === 'search')) {
      const fit = fitBox(box, vp, insets, this.uppMax())
      // A small town fits closer than its names need; stop where a street begins.
      this.fly(fit && fit.upp < TOWN_UPP ? centreOn({ x: (box.minX + box.maxX) / 2, z: (box.minZ + box.maxZ) / 2 }, TOWN_UPP, vp, insets) : fit)
    } else if (how === 'search') {
      this.fly(centreOn(g, Math.min(this.view.upp, NAMES_ALL * 0.8), vp, insets))
    } else {
      this.fly(ensureVisible(this.view, vp, insets, g))
    }
  }

  private selectionKey(item: PinSelectionItem): string {
    if (item.isContinent) return `continent:${item.id}`
    if (item.isTile) return `district:${item.id ?? ''}`
    if (item.isPlainFiber) return `fiber:${item.id}`
    return `thread:${item.uid || item.id}`
  }

  private itemForKey(key: string): PinSelectionItem | null {
    if (!this.atlas) return null
    const [kind, ...rest] = key.split(':')
    const id = rest.join(':')
    if (kind === 'continent') return this.continentSelection(id)
    if (kind === 'district') return this.districtSelection(id)
    if (kind === 'fiber') return this.plainFiberById.get(id) ?? null
    return this.atlas.fibers.find(f => f.uid === id || f.id === id) ?? null
  }

  private setNames(show: boolean, toast = false): void {
    if (this.showNames === show) return
    this.showNames = show
    this.hud.setNames(show)
    this.labelsKey = ''
    this.invalidate()
    if (this.atlas) this.saveView()
    if (toast) this.showToast(show ? 'Place names on (N)' : 'Place names off (N)', 1800)
  }

  private saveView(): void {
    try {
      sessionStorage.setItem(
        VIEW_KEY,
        JSON.stringify({
          cx: this.view.cx,
          cz: this.view.cz,
          upp: this.view.upp,
          selection: this.pinned ? this.selectionKey(this.pinned) : null,
          lens: this.locked && this.locked.type !== 'search' ? this.locked : null,
          names: this.showNames,
        }),
      )
    } catch {
      // Storage refused (private mode, quota): coming back starts from the world.
    }
  }

  /** Come back to the view, selection, lens and names toggle this tab left; false when there is none. */
  private restoreView(): boolean {
    let saved: { cx: number; cz: number; upp: number; selection: string | null; lens: LensState | null; names?: boolean } | null = null
    try {
      saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null')
    } catch {
      saved = null
    }
    if (!saved || !Number.isFinite(saved.cx) || !Number.isFinite(saved.cz) || !(saved.upp > 0)) return false
    if (typeof saved.names === 'boolean') {
      this.showNames = saved.names
      this.hud.setNames(saved.names)
    }
    if (saved.lens) {
      this.locked = saved.lens
      this.setLens(saved.lens)
    }
    const item = saved.selection ? this.itemForKey(saved.selection) : null
    if (item) this.select(item, 'restore')
    this.setView({ cx: saved.cx, cz: saved.cz, upp: clampUpp(saved.upp, this.uppMax()) })
    return true
  }

  private syncRenderTarget(_curSpan: number): void {
    if (!this.pixelRT) return
    const { width, height } = this.viewportSize()
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    const nextFilter = THREE.LinearFilter
    const rw = Math.max(1, Math.round(width * this.dpr))
    const rh = Math.max(1, Math.round(height * this.dpr))
    if (rw !== this.rtW || rh !== this.rtH) {
      this.rtW = rw
      this.rtH = rh
      this.pixelRT.setSize(rw, rh)
    }
    if (nextFilter !== this.rtFilter) {
      this.rtFilter = nextFilter
      this.pixelRT.texture.minFilter = nextFilter as THREE.MinificationTextureFilter
      this.pixelRT.texture.magFilter = nextFilter as THREE.MagnificationTextureFilter
      this.pixelRT.texture.needsUpdate = true
    }
  }

  /** After the map changes shape: the zoom inside its new limits, the selection inside what is left visible. */
  private keepInView(): void {
    if (!this.worldBox) return
    const vp = this.vp()
    const insets = this.insets()
    const max = this.uppMax()
    let v = this.flight?.to ?? this.view
    if (v.upp > max) v = zoomAbout(v, vp, { x: vp.w / 2, y: vp.h / 2 }, max / v.upp, max)
    const g = this.pinGround()
    if (g) v = ensureVisible(v, vp, insets, g)
    if (!sameView(v, this.view)) this.setView(v)
  }

  private readonly onResize = (): void => {
    const { width, height } = this.viewportSize()
    const narrow = this.surface.narrow
    this.surface.resize(width, height)
    // A sheet and a panel read a selection differently; the sheet's peek is measured from what it reads.
    if (narrow !== this.surface.narrow) {
      this.renderSelection()
      if (this.surface.isOpen) this.surface.setDetent(this.surface.detent)
    }
    this.onSurfaceSettle()
    this.forgetLabelSizes()
    this.cameraViewKey = ''
    this.dispatch({ type: 'cancelAll', t: performance.now() })
    this.keepInView()
    this.invalidate()
    if (!this.renderer) return
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    this.renderer.setPixelRatio(this.dpr)
    this.renderer.setSize(width, height)
    this.syncRenderTarget(this.span)
  }

  private createLabels(): void {
    for (const l of this.labelEls) l.el.remove()
    for (const p of this.plainLabelPool) p.entry.el.remove()
    this.labelEls = []
    this.plainLabelPool = []
    this.placedLabels = []
    this.labelsGen++
    if (!this.atlas) return

    const maxChildByCont = new Map<string, number>()
    for (const r of this.atlas.regions || []) {
      if (r.depth === 1 && r.cells > 0) {
        const prev = maxChildByCont.get(r.continent) ?? 0
        if (r.extent > prev) maxChildByCont.set(r.continent, r.extent)
      }
    }

    for (const c of [...this.atlas.continents].sort((a, b) => b.total - a.total)) {
      const isIslet = c.total < 50
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'continent-label' + (c.shared ? ' shared' : '') + (isIslet ? ' islet' : '')
      const nameEl = document.createElement('span')
      nameEl.className = 'cl-name'
      nameEl.replaceChildren(...[...c.name].map(ch => Object.assign(document.createElement('span'), { textContent: ch === ' ' ? '\u00a0' : ch })))
      b.append(nameEl)
      const ask = c.fibers.filter(f => f.state === 'ask').length
      const review = c.fibers.filter(f => f.state === 'review').length
      if (ask > 0 || review > 0) {
        const counts = document.createElement('span')
        counts.className = 'cl-counts'
        counts.setAttribute('aria-hidden', 'true')
        if (ask > 0) {
          const askMark = document.createElement('span')
          askMark.className = 'cl-count ask'
          askMark.textContent = `◆${ask}`
          counts.append(askMark)
        }
        if (review > 0) {
          const reviewMark = document.createElement('span')
          reviewMark.className = 'cl-count review'
          reviewMark.textContent = `◇${review}`
          counts.append(reviewMark)
        }
        b.append(counts)
      }
      const statParts = [`${formatCount(c.total)} fibers`]
      if (c.cities) statParts.push(`${c.cities} threads`)
      if (ask) statParts.push(`${ask} asking`)
      if (review) statParts.push(`${review} in review`)
      if (c.shared) statParts.push('Shared')
      b.setAttribute('aria-label', `${c.name}: ${statParts.join(', ')}`)

      const contReg = this.regionById.get(c.id)
      const coreTiles = this.atlas.tiles.filter(t => t.continent === c.id)
      const cx = contReg ? contReg.x : coreTiles.length ? coreTiles.reduce((acc, t) => acc + t.x, 0) / coreTiles.length : c.x
      const cz = contReg ? contReg.z : coreTiles.length ? coreTiles.reduce((acc, t) => acc + t.z, 0) / coreTiles.length : c.z
      const minZ = coreTiles.length ? Math.min(...coreTiles.map(t => t.z)) : cz - c.rc
      const cy = this.terrainSampler ? Math.max(0.2, this.terrainSampler.sampleHeight(cx, cz)) : visH(contReg?.elevation || c.peak * 0.45)
      const northTiles = coreTiles.filter(t => t.z <= minZ + Math.max(2.5, (cz - minZ) * 0.32))
      const northAvgX = northTiles.length ? northTiles.reduce((acc, t) => acc + t.x, 0) / northTiles.length : cx
      const northX = cx * 0.65 + northAvgX * 0.35
      const northZ = minZ + Math.min(0.5, (cz - minZ) * 0.05)
      const northY = this.terrainSampler ? Math.max(0.2, this.terrainSampler.sampleHeight(northX, northZ)) : cy
      this.addLabel({
        kind: 'continent',
        isIslet,
        el: b,
        nameEl,
        p: new THREE.Vector3(cx, cy + 0.1, cz),
        northP: new THREE.Vector3(northX, northY + 0.15, northZ),
        maxChildExtent: maxChildByCont.get(c.id) ?? 0,
        continent: c,
        region: contReg,
        sizes: [],
      })
    }

    // Regions at every depth (countries, counties, estates), deepest first then largest first.
    const namedRegions = (this.atlas.regions || [])
      .filter(r => r.depth >= 1 && r.cells > 0)
      .sort((x, y) => y.depth - x.depth || y.extent - x.extent || (x.id < y.id ? -1 : 1))
    for (const r of namedRegions) {
      const c = this.contMap.get(r.continent)
      if (!c) continue
      const b = document.createElement('button')
      b.type = 'button'
      const depthCls = r.depth === 2 ? ' county' : r.depth >= 3 ? ' estate' : ''
      b.className = 'area-label' + depthCls + (c.shared || r.shared ? ' shared' : '')
      const words = r.name.split(/\s+/).filter(Boolean)
      const wordEls: HTMLSpanElement[] = []
      const children: Node[] = []
      let letterGaps = 0
      for (let wi = 0; wi < words.length; wi++) {
        if (wi > 0) children.push(document.createTextNode(' '))
        const wEl = document.createElement('span')
        wEl.className = 'al-word'
        const chars = [...words[wi]]
        letterGaps += Math.max(0, chars.length - 1)
        wEl.replaceChildren(...chars.map(ch => Object.assign(document.createElement('span'), { textContent: ch })))
        wordEls.push(wEl)
        children.push(wEl)
      }
      b.replaceChildren(...children)
      b.setAttribute('aria-label', `${r.name}, ${c.name}: ${formatCount(r.mass)} fibers`)
      const ay = this.terrainSampler ? Math.max(0.2, this.terrainSampler.sampleHeight(r.x, r.z)) : visH(r.elevation || 0.6)
      const area = c.areas.find(a => a.id === r.id)
      this.addLabel({
        kind: 'area',
        el: b,
        wordEls,
        letterGaps,
        p: new THREE.Vector3(r.x, ay + 0.1, r.z),
        area,
        region: r,
        continent: c,
        sizes: [],
      })
    }

    for (const n of this.atlas.fibers.filter(f => f.state !== 'closed')) {
      const b = document.createElement('button')
      b.type = 'button'
      const tone = n.state === 'ask' || n.state === 'working' || n.state === 'review' ? n.state : 'resting'
      b.className = 'node-label ' + tone + (n.isOrchestrator ? ' orchestrator' : '')
      const dot = document.createElement('span')
      dot.className = 'nl-dot'
      const txt = document.createElement('span')
      txt.className = 'nl-text'
      txt.textContent = n.name
      b.append(dot, txt)
      const host = n.origin || n.host
      b.setAttribute('aria-label', `${n.name}: ${stateWord(n)}${host ? `, ${host}` : ''}`)
      this.addLabel({
        kind: 'node',
        el: b,
        p: new THREE.Vector3(n.x, this.roofOf(n) + 0.1, n.z),
        node: n,
        continent: this.contMap.get(n.continent),
        sizes: [],
      })
    }

    // Small pooled label set for plain-fiber names at street zoom S (zero DOM bloat farther out).
    for (let i = 0; i < PLAIN_LABEL_POOL; i++) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'node-label plain-fiber'
      b.tabIndex = -1
      b.style.display = 'none'
      const dot = document.createElement('span')
      dot.className = 'nl-dot'
      const txt = document.createElement('span')
      txt.className = 'nl-text'
      b.append(dot, txt)
      const entry: LabelEntry = { kind: 'plain', el: b, p: new THREE.Vector3(), sizes: [] }
      b.onclick = () => this.selectLabel(entry)
      this.labelsEl.append(b)
      this.plainLabelPool.push({ entry, txt, key: '' })
    }
    this.plainLabelSizes.clear()
  }

  /** Measure labels afresh: their width limits follow the viewport, and their fonts arrive late. */
  private forgetLabelSizes(): void {
    for (const l of this.labelEls) {
      l.sizes = []
      l.nameWidths = undefined
    }
    this.plainLabelSizes.clear()
    this.labelsKey = ''
    this.invalidate()
  }

  /** Labels are drawn, never hit by a pointer; the keyboard can still press one. */
  private addLabel(l: LabelEntry): void {
    l.el.tabIndex = -1
    l.el.style.display = 'none'
    l.el.onclick = () => this.selectLabel(l)
    this.labelsEl.append(l.el)
    this.labelEls.push(l)
  }

  private selectLabel(l: LabelEntry): void {
    if (l.kind === 'continent') {
      const c = this.continentSelection(l.continent?.id)
      if (c) this.select(c, 'fit')
    } else if (l.kind === 'area') {
      const d = this.districtSelection(l.region?.id ?? l.area?.id)
      if (d) this.select(d, 'fit')
    } else if (l.kind === 'plain' && l.plain) {
      this.select(l.plain, 'ensure')
    } else if (l.node) {
      this.select(l.node, 'ensure')
    }
  }

  /** Which labels show at this zoom: selection, its ancestors, world-zoom continents, and search hits always; region and fiber names only when `showNames` is on. */
  private labelWanted(
    l: LabelEntry,
    selected: boolean,
    town: ReadonlySet<string>,
    selectedAncestors: ReadonlySet<string> = EMPTY_STRING_SET,
  ): boolean {
    if (selected) return true
    const upp = this.view.upp
    const lens = this.lens
    if (l.kind === 'continent') {
      if (l.continent && selectedAncestors.has(l.continent.id)) return true
      if (lens?.type === 'search' && l.continent && lens.contIds.has(l.continent.id)) return true
      const world = this.worldView()
      if (upp > TIER0 || (world !== null && upp >= world.upp * 0.8)) return true
      if (upp <= NAMES_ALL) return false
      const ext = l.region?.extent ?? (l.continent ? l.continent.rc * 1.6 : 0)
      const across = ext / upp
      const hasCountries = (l.maxChildExtent ?? 0) / upp >= COUNTRY_NAMED
      if (!this.showNames) return hasCountries && across <= this.vp().w * 0.55
      return across <= (hasCountries ? this.vp().w * 0.55 : this.vp().w)
    }
    if (l.kind === 'area') {
      const reg = l.region
      const id = reg?.id ?? l.area?.id ?? ''
      const extent = reg?.extent ?? l.area?.extent ?? 0
      const depth = reg?.depth ?? 1
      const shared = Boolean(l.continent?.shared || reg?.shared || l.area?.shared)
      if (selectedAncestors.has(id)) return true
      if (lens?.type === 'search' && lens.areaIds.has(id)) return true
      if (!this.showNames) return false
      if (lens?.type === 'shared' && !shared) return false
      if (depth === 1 && this.countryOfSelection(l)) return true
      if (upp > TIER0) return false
      // A region is named while it spans between COUNTRY_NAMED px and the view's width.
      const across = extent / upp
      return across >= COUNTRY_NAMED && across <= this.vp().w
    }
    const n = l.node
    if (!n) return false
    if (lens?.type === 'search' && lens.cityIds.has(n.id) && lens.cityIds.size <= 18) return true
    if (!this.showNames) return false
    // A region's threads are what selecting it is for when names are on.
    if (town.has(n.id) && this.matches(n)) return true
    if (!this.matches(n)) return false
    // A thread's name waits for street zoom, a hover or a selection: from farther out the land is named by its regions.
    return upp <= NAMES_ALL
  }

  /** A selected continent names its countries before anything else when names are on. */
  private countryOfSelection(l: LabelEntry): boolean {
    return l.kind === 'area' && (l.region?.depth ?? 1) === 1 && Boolean(this.pinned?.isContinent) && this.pinned!.id === l.continent?.id
  }

  /** Placement order: selection and its ancestors; then urgent threads, continents, and regions sized for the current zoom band. */
  private labelRank(
    l: LabelEntry,
    selected: boolean,
    selectedAncestors: ReadonlySet<string> = EMPTY_STRING_SET,
  ): number {
    if (selected) return 0
    const rid = l.kind === 'continent' ? l.continent?.id : l.kind === 'area' ? (l.region?.id ?? l.area?.id) : ''
    if (rid && selectedAncestors.has(rid)) return 0.3
    if (this.showNames && this.countryOfSelection(l)) return 0.5
    if (l.kind === 'continent') return 5
    if (l.kind === 'area') {
      const depth = l.region?.depth ?? 1
      const sizeBonus = Math.min(0.09, (l.region?.extent ?? 0) / 400)
      // At continent/region zoom, major countries claim the budget ahead of small counties; at district/street zoom, deepest regions win.
      if (this.view.upp > TIER2) return 6 + (depth - 1) * 0.2 - sizeBonus
      return 6 - Math.min(0.4, (depth - 1) * 0.15) - sizeBonus
    }
    const n = l.node!
    return n.state === 'ask' ? 1 : n.state === 'review' ? 2 : n.state === 'working' ? 3 : n.isOrchestrator ? 4 : 7
  }

  /** Whether screen point `(sx, sy)` at terrain elevation `elev` lies over land. */
  private isOnLand(sx: number, sy: number, elev: number, vp: Viewport): boolean {
    if (this.l3ByKey.size === 0 && this.tileMap.size === 0) return true
    const g = screenToGround(this.view, vp, { x: sx, y: sy })
    const wx = g.x
    const wz = g.z + (elev * VIEW_DIRECTION.z) / VIEW_DIRECTION.y
    const c3 = unworld({ x: wx, z: wz }, RADIUS * 0.5)
    if (this.l3ByKey.has(key(c3))) return true
    const c2 = unworld({ x: wx, z: wz }, RADIUS)
    return this.tileMap.has(key(c2))
  }

  /** Whether an area label's span sits over land (at most ~12 px coastal tolerance at each end). */
  private fitsOnLand(rect: Rect, elev: number, vp: Viewport): boolean {
    if (this.l3ByKey.size === 0 && this.tileMap.size === 0) return true
    const cy = (rect.y0 + rect.y1) / 2
    const edge = Math.min(12, (rect.x1 - rect.x0) * 0.18)
    const cx = (rect.x0 + rect.x1) / 2
    return (
      this.isOnLand(cx, cy, elev, vp) &&
      this.isOnLand(rect.x0 + edge, cy, elev, vp) &&
      this.isOnLand(rect.x1 - edge, cy, elev, vp)
    )
  }

  private applyContinentTier(l: LabelEntry, tier: number): void {
    const name = CONTINENT_SIZE_TIERS[tier]
    if (name === '2xl') delete l.el.dataset.size
    else l.el.dataset.size = name
  }

  private measureContinentTier(l: LabelEntry, tier: number, sel: boolean): [number, number] {
    const slot = tier * 2 + (sel ? 1 : 0)
    if (l.sizes[slot]) return l.sizes[slot]!
    this.applyContinentTier(l, tier)
    if (l.nameEl) spreadLetters(l.nameEl, CONTINENT_SPREAD[0])
    l.el.style.display = ''
    const size: [number, number] = [l.el.offsetWidth, l.el.offsetHeight]
    if (l.nameEl) {
      l.nameWidths ??= []
      l.nameWidths[tier] = l.nameEl.offsetWidth
    }
    l.el.style.display = 'none'
    l.sizes[slot] = size
    return size
  }

  private measureAreaVariant(l: LabelEntry, variant: 0 | 1 | 2 | 3, maxWidthPx?: number): [number, number] {
    if (l.sizes[variant]) return l.sizes[variant]!
    const wrapped = variant === 2 || variant === 3
    const compact = variant === 1 || variant === 3
    l.el.classList.toggle('wrapped', wrapped)
    l.el.classList.toggle('compact', compact)
    l.el.style.maxWidth = wrapped && maxWidthPx ? `${maxWidthPx}px` : ''
    if (l.wordEls) spreadAreaWords(l.el, l.wordEls, variant === 0 ? COUNTRY_SPREAD[0] : 0)
    l.el.style.display = ''
    const size: [number, number] = [l.el.offsetWidth, l.el.offsetHeight]
    l.el.style.display = 'none'
    l.sizes[variant] = size
    return size
  }

  private positionLabels(): void {
    if (!this.camera) return
    const { width, height } = this.viewportSize()
    const vp: Viewport = { w: width, h: height }
    const bounds = this.visibleRect() ?? { x0: 0, y0: 0, x1: 0, y1: 0 }
    const root = this.el.getBoundingClientRect()
    const pad = 10
    const occupied: Rect[] = []
    for (const el of [this.searchOpen ? this.searchModal : null, this.hud.menuOpen ? this.hud.menu : null]) {
      const r = el?.getBoundingClientRect()
      if (r && r.width > 0) occupied.push({ x0: r.left - root.left, y0: r.top - root.top, x1: r.right - root.left, y1: r.bottom - root.top })
    }
    const pinnedKey = this.pinned ? this.selectionKey(this.pinned) : ''
    const isSelected = (l: LabelEntry): boolean =>
      Boolean(pinnedKey) &&
      ((l.kind === 'continent' && pinnedKey === `continent:${l.continent?.id}`) ||
        (l.kind === 'area' && pinnedKey === `district:${l.region?.id ?? l.area?.id}`) ||
        (l.kind === 'node' && pinnedKey === `thread:${l.node?.uid || l.node?.id}`))
    const selectedAncestors = new Set<string>()
    if (this.pinned && this.atlas && !this.pinned.isContinent) {
      const pinnedRegionId = this.pinned.isTile
        ? this.pinned.id
        : this.pinned.regionId || this.pinned.area || this.pinned.continent
      if (pinnedRegionId) {
        const selfId = this.pinned.isTile ? this.pinned.id : ''
        const chain = regionChain(this.atlas, pinnedRegionId, this.regionById).filter(r => r.id !== selfId)
        for (const r of chain.slice(-2)) selectedAncestors.add(r.id)
      }
    }
    const pinnedReg = this.pinned?.isTile && this.pinned.id ? this.regionById.get(this.pinned.id) : undefined
    const town = new Set(pinnedReg && this.atlas ? threadsInRegion(this.atlas, pinnedReg).map(c => c.id) : [])
    const offsets: Record<LabelEntry['kind'], ReadonlyArray<[number, number]>> = {
      continent: [[0, 0], [0, -16], [0, 16], [-30, -10], [30, -10], [-30, 10], [30, 10], [0, -34], [0, 34], [-60, 0], [60, 0]],
      area: [[0, 0], [0, -18], [0, 18], [-28, -12], [28, -12], [-28, 12], [28, 12], [-44, 0], [44, 0], [0, -32], [0, 32]],
      // A positive dy hangs a thread's label below its roof, its caret pointing up.
      node: [[0, -4], [0, -22], [-32, -12], [32, -12], [0, -36], [-46, -22], [46, -22], [0, 6], [-32, 6], [32, 6]],
      plain: [[0, -4], [0, -18], [-24, -10], [24, -10], [0, 6]],
    }

    const order = this.labelEls
      .map(l => ({ l, sel: isSelected(l) }))
      .map(x => ({
        ...x,
        want: this.labelWanted(x.l, x.sel, town, selectedAncestors),
        rank: this.labelRank(x.l, x.sel, selectedAncestors),
      }))
      .sort((a, b) => a.rank - b.rank)
    this.placedLabels = []
    if (!this.visibleRect()) {
      for (const { l } of order) l.el.style.display = 'none'
      return
    }
    const narrow = width < 900
    const continentTierOf = (l: LabelEntry): number => {
      const regExtent = l.region?.extent ?? (l.continent ? l.continent.rc * 1.6 : 0)
      const extPx = regExtent > 0 ? regExtent / this.view.upp : 0
      return continentSizeTier(extPx, this.view.upp, narrow)
    }
    const slotOf = (l: LabelEntry, sel: boolean, tier = 0): number =>
      l.kind === 'continent' ? tier * 2 + (sel ? 1 : 0) : sel && l.kind === 'node' ? 1 : 0
    // Batch DOM writes before measuring unmeasured labels so layout flushes at most once.
    const toMeasure: Array<{ l: LabelEntry; slot: number; tier?: number }> = []
    for (const { l, sel, want } of order) {
      l.el.classList.toggle('selected', sel)
      l.el.tabIndex = -1
      const tier = l.kind === 'continent' ? continentTierOf(l) : 0
      const slot = slotOf(l, sel, tier)
      if (want && !l.sizes[slot]) {
        if (l.kind === 'area') {
          l.el.classList.remove('wrapped', 'compact')
          l.el.style.maxWidth = ''
          if (l.wordEls) spreadAreaWords(l.el, l.wordEls, COUNTRY_SPREAD[0])
        } else if (l.kind === 'continent') {
          this.applyContinentTier(l, tier)
          if (l.nameEl) spreadLetters(l.nameEl, CONTINENT_SPREAD[0])
        }
        l.el.style.display = ''
        toMeasure.push({ l, slot, tier: l.kind === 'continent' ? tier : undefined })
      } else {
        l.el.style.display = 'none'
      }
    }
    for (const { l, slot, tier } of toMeasure) {
      l.sizes[slot] = [l.el.offsetWidth, l.el.offsetHeight]
      if (tier !== undefined && l.nameEl) {
        l.nameWidths ??= []
        l.nameWidths[tier] = l.nameEl.offsetWidth
      }
    }

    // Pixel budget for non-selected, non-search names when zoomed in.
    const mapArea = Math.max(1, (bounds.x1 - bounds.x0) * (bounds.y1 - bounds.y0))
    const maxNames = Math.max(5, Math.min(12, Math.floor(mapArea / 75_000)))
    const areaBudget = mapArea * 0.045
    let placedBudgetCount = 0
    let placedBudgetArea = 0

    // Pre-project continent centres so coastal area labels can nudge slightly inland toward their landmass.
    const contScreen = new Map<string, Point>()
    for (const l of this.labelEls) {
      if (l.kind !== 'continent' || !l.continent) continue
      const cv = l.p.clone().project(this.camera)
      contScreen.set(l.continent.id, { x: (cv.x * 0.5 + 0.5) * width, y: (-cv.y * 0.5 + 0.5) * height })
    }

    const overlaps = (rect: Rect, room: number): boolean =>
      occupied.some(r => rect.x0 - room < r.x1 + pad && rect.x1 + room + pad > r.x0 && rect.y0 < r.y1 + pad && rect.y1 + pad > r.y0)

    const insideBounds = (rect: Rect): boolean =>
      rect.x0 >= bounds.x0 + 4 && rect.x1 <= bounds.x1 - 4 && rect.y0 >= bounds.y0 + 4 && rect.y1 <= bounds.y1 - 4

    for (const { l, sel, want } of order) {
      if (!want) continue
      const rid = l.kind === 'continent' ? l.continent?.id : l.kind === 'area' ? (l.region?.id ?? l.area?.id) : ''
      const isAncestor = Boolean(rid && selectedAncestors.has(rid))
      const isSearchHit =
        this.lens?.type === 'search' &&
        ((l.kind === 'continent' && Boolean(l.continent && this.lens.contIds.has(l.continent.id))) ||
          (l.kind === 'area' && Boolean(rid && this.lens.areaIds.has(rid))) ||
          (l.kind === 'node' && Boolean(l.node && this.lens.cityIds.has(l.node.id))))
      const budgetExempt = sel || isAncestor || isSearchHit || (l.kind === 'continent' && this.view.upp > TIER0)
      if (!budgetExempt && placedBudgetCount >= maxNames) {
        l.el.style.display = 'none'
        continue
      }
      const countriesShowing =
        l.kind === 'continent' &&
        Boolean(l.maxChildExtent) &&
        (this.showNames
          ? sel || (this.view.upp <= TIER0 && l.maxChildExtent! / this.view.upp >= COUNTRY_NAMED)
          : isAncestor)
      const anchor = countriesShowing && l.northP ? l.northP : l.p
      const v = anchor.clone().project(this.camera)
      if (v.z <= -1 || v.z >= 1) {
        l.el.style.display = 'none'
        continue
      }
      const x0 = (v.x * 0.5 + 0.5) * width
      const y0 = (-v.y * 0.5 + 0.5) * height

      if (l.kind === 'area') {
        const [wBase, hBase] = l.sizes[0]!
        if (x0 < bounds.x0 || x0 > bounds.x1 || y0 < bounds.y0 || y0 > bounds.y1 + hBase) {
          l.el.style.display = 'none'
          continue
        }
        const regExtent = l.region?.extent ?? l.area?.extent ?? 0
        const across = regExtent / this.view.upp
        const canWrap = Boolean(l.wordEls && l.wordEls.length >= 2)
        const wrapMax = canWrap ? Math.max(84, Math.ceil(wBase * 0.58)) : undefined

        // Build candidate offsets, starting with anchor and inland nudges toward the continent's centre.
        const areaOffsets: Array<[number, number]> = [[0, 0]]
        const cc = l.continent ? contScreen.get(l.continent.id) : undefined
        if (cc) {
          const dx = cc.x - x0
          const dy = cc.y - y0
          const d = Math.hypot(dx, dy)
          if (d > 24) {
            const ux = dx / d
            const uy = dy / d
            areaOffsets.push([Math.round(ux * 26), Math.round(uy * 26)], [Math.round(ux * 52), Math.round(uy * 52)])
          }
        }
        for (const off of offsets.area) if (off[0] !== 0 || off[1] !== 0) areaOffsets.push(off)

        // Try variants: normal single-line (when it fits the region's span), wrapped, compact, wrapped+compact.
        const variants: Array<0 | 1 | 2 | 3> =
          wBase <= across * 0.9
            ? canWrap
              ? [0, 2, 1, 3]
              : [0, 1]
            : canWrap
              ? [2, 1, 3, 0]
              : [1, 0]

        const tryPlaceArea = (requireLand: boolean): { rect: Rect; w: number; h: number; variant: 0 | 1 | 2 | 3; spread: number } | null => {
          for (const variant of variants) {
            const [vw, vh] = variant === 0 ? [wBase, hBase] : this.measureAreaVariant(l, variant, wrapMax)
            let w = vw
            const h = vh
            let spread = variant === 0 ? (COUNTRY_SPREAD[0] as number) : 0
            if (variant === 0 && regExtent > 0 && l.letterGaps && l.letterGaps > 0 && vw < across * 0.65) {
              const [lo, hi] = COUNTRY_SPREAD
              spread = Math.min(hi, Math.max(lo, lo + ((0.45 * across) - vw) / l.letterGaps))
              w += l.letterGaps * (spread - lo)
            }
            if (!budgetExempt && placedBudgetArea + w * h > areaBudget) continue
            const room = variant === 0 ? 2 * COUNTRY_SPREAD[1] : 6
            for (const [ox, dy] of areaOffsets) {
              const x = Math.min(Math.max(x0 + ox, bounds.x0 + 4 + w / 2), bounds.x1 - 4 - w / 2)
              const y = y0 + dy + h / 2
              const rect = { x0: x - w / 2, y0: y - h, x1: x + w / 2, y1: y }
              if (!insideBounds(rect)) continue
              if (overlaps(rect, room)) continue
              if (requireLand && !this.fitsOnLand(rect, l.p.y, vp)) continue
              return { rect, w, h, variant, spread }
            }
          }
          return null
        }

        const hit = tryPlaceArea(true) ?? (sel || isAncestor ? tryPlaceArea(false) : null)
        if (!hit) {
          l.el.style.display = 'none'
          continue
        }
        const room = hit.variant === 0 ? 2 * COUNTRY_SPREAD[1] : 6
        occupied.push({ ...hit.rect, x0: hit.rect.x0 - room, x1: hit.rect.x1 + room })
        this.placedLabels.push({ rect: { x: hit.rect.x0, y: hit.rect.y0, w: hit.w, h: hit.h }, item: l })
        const wrapped = hit.variant === 2 || hit.variant === 3
        const compact = hit.variant === 1 || hit.variant === 3
        l.el.classList.toggle('wrapped', wrapped)
        l.el.classList.toggle('compact', compact)
        l.el.style.maxWidth = wrapped && wrapMax ? `${wrapMax}px` : ''
        if (l.wordEls) spreadAreaWords(l.el, l.wordEls, hit.spread)
        l.el.style.display = ''
        l.el.tabIndex = 0
        l.el.style.left = `${(hit.rect.x0 + hit.rect.x1) / 2}px`
        l.el.style.top = `${hit.rect.y1}px`
        if (!budgetExempt) {
          placedBudgetCount++
          placedBudgetArea += hit.w * hit.h
        }
        continue
      }

      const regExtent = l.region?.extent ?? (l.continent ? l.continent.rc * 1.6 : 0)
      const extPx = regExtent > 0 ? regExtent / this.view.upp : 0
      let contTier = l.kind === 'continent' ? continentTierOf(l) : 0
      let [w, h] = l.sizes[slotOf(l, sel, contTier)]!
      if (l.kind === 'continent' && this.view.upp > TIER0 && extPx > 0) {
        // Keep continent names within their landmass at world zoom.
        while (contTier > 0 && (l.nameWidths?.[contTier] ?? w) > extPx * 1.3) {
          contTier--
          ;[w, h] = this.measureContinentTier(l, contTier, sel)
        }
      }
      const spreadTarget = l.kind === 'continent' ? l.nameEl : undefined
      let spread = CONTINENT_SPREAD[0] as number
      if (spreadTarget && regExtent > 0) {
        // A continent spreads its letters across half its land.
        const gaps = Math.max(0, spreadTarget.childElementCount - 1)
        const [lo, hi] = CONTINENT_SPREAD
        if (gaps > 0) {
          spread = Math.min(hi, Math.max(lo, lo + ((0.5 * regExtent) / this.view.upp - w) / gaps))
          w += gaps * (spread - lo)
        }
      }
      if (!budgetExempt && placedBudgetArea + w * h > areaBudget) {
        l.el.style.display = 'none'
        continue
      }
      let placed: Rect | null = null
      let at: [number, number] = [0, 0]
      if (x0 < bounds.x0 || x0 > bounds.x1 || y0 < bounds.y0 || y0 > bounds.y1 + h) {
        l.el.style.display = 'none'
        continue
      }
      for (const [ox, dy] of offsets[l.kind]) {
        // A label near the edge slides inside the visible map rather than vanish.
        const x = Math.min(Math.max(x0 + ox, bounds.x0 + 4 + w / 2), bounds.x1 - 4 - w / 2)
        const dx = x - x0
        const y =
          l.kind === 'node' && dy > 0
            ? y0 + dy + h
            : l.kind === 'continent' && !countriesShowing
              ? y0 + dy + h / 2
              : y0 + dy
        const rect = { x0: x - w / 2, y0: y - h, x1: x + w / 2, y1: y }
        if (!insideBounds(rect)) continue
        if (overlaps(rect, 0)) continue
        placed = rect
        at = [dx, dy]
        break
      }
      if (!placed) {
        l.el.style.display = 'none'
        continue
      }
      occupied.push(placed)
      this.placedLabels.push({ rect: { x: placed.x0, y: placed.y0, w, h }, item: l })
      if (l.kind === 'continent') this.applyContinentTier(l, contTier)
      if (spreadTarget) spreadLetters(spreadTarget, spread)
      l.el.style.display = ''
      l.el.tabIndex = 0
      l.el.style.left = `${(placed.x0 + placed.x1) / 2}px`
      l.el.style.top = `${placed.y1}px`
      if (l.kind === 'node') {
        l.el.style.setProperty('--tail-x', `${Math.round(Math.max(11, Math.min(w - 11, w / 2 - at[0])))}px`)
        l.el.classList.toggle('tail-up', at[1] > 0)
      }
      if (!budgetExempt) {
        placedBudgetCount++
        placedBudgetArea += w * h
      }
    }

    // Plain-fiber names in view at street zoom S (when names are on) or for a selected plain fiber, using a fixed DOM pool.
    const pinnedPlain = this.pinned?.isPlainFiber ? this.pinned : null
    const wantStreetPlain = this.showNames && this.view.upp <= STREET_UPP && placedBudgetCount < maxNames
    if ((wantStreetPlain || pinnedPlain) && this.atlas && this.plainLabelPool.length > 0) {
      const gTL = screenToGround(this.view, vp, { x: bounds.x0 - 40, y: bounds.y0 - 40 })
      const gBR = screenToGround(this.view, vp, { x: bounds.x1 + 40, y: bounds.y1 + 60 })
      const minX = Math.min(gTL.x, gBR.x) - 2
      const maxX = Math.max(gTL.x, gBR.x) + 2
      const minZ = Math.min(gTL.z, gBR.z) - 4
      const maxZ = Math.max(gTL.z, gBR.z) + 6
      const placedRegions = new Set<string>()
      for (const l of this.labelEls) {
        if (l.kind === 'area' && l.el.style.display !== 'none') {
          const rid = l.region?.id ?? l.area?.id
          if (rid) placedRegions.add(rid)
        }
      }
      const candidates: PlacedPlainFiber[] = []
      if (pinnedPlain) candidates.push(pinnedPlain)
      if (wantStreetPlain) {
        const cx0 = Math.floor(minX / WORLD_CHUNK)
        const cx1 = Math.floor(maxX / WORLD_CHUNK)
        const cz0 = Math.floor(minZ / WORLD_CHUNK)
        const cz1 = Math.floor(maxZ / WORLD_CHUNK)
        for (let cx = cx0; cx <= cx1; cx++) {
          for (let cz = cz0; cz <= cz1; cz++) {
            const chunk = this.plainFiberGrid.get(`${cx},${cz}`)
            if (!chunk) continue
            for (let i = 0; i < chunk.length; i++) {
              const f = chunk[i]
              if (pinnedPlain && f.id === pinnedPlain.id) continue
              if (f.isDirectory && placedRegions.has(f.id)) continue
              if (f.x < minX || f.x > maxX || f.z < minZ || f.z > maxZ) continue
              if (this.lens && !this.matches(f)) continue
              candidates.push(f)
            }
          }
        }
        candidates.sort((a, b) => {
          const sa = pinnedPlain && a.id === pinnedPlain.id ? 1 : 0
          const sb = pinnedPlain && b.id === pinnedPlain.id ? 1 : 0
          if (sa !== sb) return sb - sa
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1
          if (a.citers !== b.citers) return b.citers - a.citers
          const oa = a.status === 'closed' ? 0 : 1
          const ob = b.status === 'closed' ? 0 : 1
          return ob - oa || a.name.localeCompare(b.name)
        })
      }
      const batch = candidates.slice(0, this.plainLabelPool.length)
      const measured: Array<{
        slot: { entry: LabelEntry; txt: HTMLSpanElement; key: string }
        f: PlacedPlainFiber
        sizeKey: string
        w: number
        h: number
        needsMeasure: boolean
      }> = []
      for (let i = 0; i < batch.length; i++) {
        const f = batch[i]
        const slot = this.plainLabelPool[i]
        const isSel = Boolean(pinnedPlain && pinnedPlain.id === f.id)
        const sizeKey = `${f.id}|${f.isDirectory ? 1 : 0}|${isSel ? 1 : 0}`
        if (slot.key !== sizeKey) {
          slot.txt.textContent = f.name
          slot.entry.el.classList.toggle('hall', f.isDirectory)
          slot.entry.el.classList.toggle('selected', isSel)
          slot.entry.el.setAttribute('aria-label', `${f.name}: ${f.status}`)
          slot.key = sizeKey
        }
        slot.entry.plain = f
        const cached = this.plainLabelSizes.get(sizeKey)
        if (cached) {
          measured.push({ slot, f, sizeKey, w: cached.w, h: cached.h, needsMeasure: false })
        } else {
          slot.entry.el.style.display = ''
          measured.push({ slot, f, sizeKey, w: 0, h: 0, needsMeasure: true })
        }
      }
      for (let i = batch.length; i < this.plainLabelPool.length; i++) {
        const slot = this.plainLabelPool[i]
        slot.entry.el.style.display = 'none'
        slot.entry.el.tabIndex = -1
        slot.entry.plain = undefined
      }
      for (const m of measured) {
        if (!m.needsMeasure) continue
        m.w = m.slot.entry.el.offsetWidth
        m.h = m.slot.entry.el.offsetHeight
        if (m.w > 0 && m.h > 0) this.plainLabelSizes.set(m.sizeKey, { w: m.w, h: m.h })
      }
      const vTmp = this.scratchV
      for (const { slot, f, w, h } of measured) {
        const isSel = Boolean(pinnedPlain && pinnedPlain.id === f.id)
        if (!isSel && (placedBudgetCount >= maxNames || placedBudgetArea + w * h > areaBudget)) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        vTmp.set(f.x, this.plainRoofOf(f) + 0.08, f.z).project(this.camera)
        if (vTmp.z <= -1 || vTmp.z >= 1) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        const x0 = (vTmp.x * 0.5 + 0.5) * width
        const y0 = (-vTmp.y * 0.5 + 0.5) * height
        if (x0 < bounds.x0 || x0 > bounds.x1 || y0 < bounds.y0 || y0 > bounds.y1 + h) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        let placed: Rect | null = null
        for (const [ox, dy] of offsets.plain) {
          const x = Math.min(Math.max(x0 + ox, bounds.x0 + 4 + w / 2), bounds.x1 - 4 - w / 2)
          const y = dy > 0 ? y0 + dy + h : y0 + dy
          const rect = { x0: x - w / 2, y0: y - h, x1: x + w / 2, y1: y }
          if (!insideBounds(rect)) continue
          if (overlaps(rect, 0)) continue
          placed = rect
          break
        }
        if (!placed) {
          slot.entry.el.style.display = 'none'
          slot.entry.el.tabIndex = -1
          continue
        }
        occupied.push(placed)
        this.placedLabels.push({ rect: { x: placed.x0, y: placed.y0, w, h }, item: slot.entry })
        slot.entry.el.style.display = ''
        slot.entry.el.tabIndex = 0
        slot.entry.el.style.left = `${(placed.x0 + placed.x1) / 2}px`
        slot.entry.el.style.top = `${placed.y1}px`
        if (!isSel) {
          placedBudgetCount++
          placedBudgetArea += w * h
        }
      }
    } else {
      for (const slot of this.plainLabelPool) {
        slot.entry.el.style.display = 'none'
        slot.entry.el.tabIndex = -1
        slot.entry.plain = undefined
      }
    }
  }

  private updateSearch(raw: string, index = 0): void {
    if (!this.atlas) return
    const q = raw.trim()
    const found = searchAtlas(this.atlas, q)
    this.searchResults = found.results
    this.searchIndex = Math.min(index, Math.max(0, found.results.length - 1))
    this.searchCount.textContent = q ? `${found.total} match${found.total === 1 ? '' : 'es'}` : ''
    if (q) {
      const { contIds, areaIds, cityIds, activeContIds } = found
      this.setLens({ type: 'search', value: q, contIds, areaIds, cityIds, activeContIds })
    } else {
      this.setLens(this.locked)
    }
    this.renderSearchResults()
  }

  private renderSearchResults(): void {
    this.searchList.replaceChildren()
    if (!this.searchResults.length) {
      const li = document.createElement('li')
      li.className = 'res-empty'
      li.textContent = 'No thread, fiber, district or continent by that name'
      this.searchList.append(li)
      return
    }
    this.searchResults.forEach((r, idx) => {
      const li = document.createElement('li')
      li.className = idx === this.searchIndex ? 'active' : ''
      li.setAttribute('role', 'option')
      li.setAttribute('aria-selected', String(idx === this.searchIndex))
      const badge = document.createElement('span')
      badge.className = `res-badge ${r.tone}`
      badge.textContent = r.badge
      const text = document.createElement('span')
      text.className = 'res-text'
      const title = document.createElement('span')
      title.className = 'res-title'
      title.textContent = r.title
      const meta = document.createElement('span')
      meta.className = 'res-meta'
      meta.textContent = r.meta
      text.append(title, meta)
      li.append(badge, text)
      li.onmouseenter = () => {
        this.searchIndex = idx
        this.searchList.querySelectorAll('li').forEach((el, i) => el.classList.toggle('active', i === idx))
      }
      li.onclick = () => this.activateSearchResult(r)
      this.searchList.append(li)
    })
    this.searchList.children[this.searchIndex]?.scrollIntoView({ block: 'nearest' })
  }

  private activateSearchResult(r: SearchResult): void {
    this.closeSearch()
    this.goTarget(r.target, 'search')
  }

  private openSearch(initialQuery = ''): void {
    this.searchOpen = true
    this.searchModal.classList.add('open')
    this.searchModal.setAttribute('aria-hidden', 'false')
    this.hud.setSearchOpen(true)
    this.searchInput.value = initialQuery
    // Focus inside the tap that opened search, so a phone raises its keyboard.
    this.searchInput.focus()
    this.updateSearch(this.searchInput.value)
    this.fitSearchToKeyboard()
  }

  /** Search's results end above a phone's keyboard; the map under them stays where it is. */
  private readonly fitSearchToKeyboard = (): void => {
    const vv = window.visualViewport
    if (!vv || !this.searchOpen) return
    const top = this.searchList.getBoundingClientRect().top
    this.searchModal.style.setProperty('--search-room', `${Math.max(120, Math.round(vv.offsetTop + vv.height - top - 12))}px`)
  }

  private closeSearch(): void {
    this.searchOpen = false
    this.searchModal.classList.remove('open')
    this.searchModal.setAttribute('aria-hidden', 'true')
    this.hud.setSearchOpen(false)
    this.searchInput.blur()
    this.setLens(this.locked)
  }

  private clearPin(): void {
    this.pinned = null
    this.pinnedPos = null
    this.note = null
    this.citersState = null
    this.citersReqSeq++
    this.drawerTab = 'thread'
    this.updateLineageHighlight()
    this.updateCitersArcs()
    this.invalidate()
    if (this.surface.isOpen) this.surface.close()
    this.surface.header.replaceChildren()
    this.rdBody.replaceChildren()
    this.syncCrumbs()
  }

  /** The thread page of `fiber` as a link from the map. */
  private fiberLink(fiber: { uid: string; host: string }): string {
    const here = this.opts.base ? new URL(`${this.opts.base.replace(/\/+$/, '')}/`, window.location.href).href : window.location.href
    return fiberHref(here, fiber, 'map')
  }

  /** The thread page framed in the desktop panel: no bar of its own, its links moving the whole tab. */
  private frameLink(fiber: { uid: string; host: string }): string {
    const url = new URL(this.fiberLink(fiber))
    url.searchParams.delete('from')
    url.searchParams.set('in', this.opts.route.inRex ? 'rex' : 'map')
    return url.href
  }

  private cityFor(key: string): PlacedCity | null {
    return this.atlas?.fibers.find(c => threadKey(c) === key) ?? null
  }

  /** Go where a row, a crumb or a search result points: select a place, thread, or plain fiber on the land. */
  private goTarget(target: Target, how: 'fit' | 'ensure' | 'search' = 'fit', fallbackHref?: string): void {
    if (target.kind === 'fiber') {
      this.citersState = null
      this.citersReqSeq++
      this.updateCitersArcs()
      const placed = this.plainFiberById.get(target.id)
      if (placed) {
        this.select(placed, how === 'search' ? 'search' : 'ensure')
        if (this.surface.narrow) this.surface.setDetent('full')
        return
      }
      this.openNote(target, how)
      return
    }
    const item =
      target.kind === 'thread' ? this.cityFor(target.id) : target.kind === 'district' ? this.districtSelection(target.id) : this.continentSelection(target.id)
    if (item) {
      this.select(item, target.kind === 'thread' && how === 'fit' ? 'ensure' : how)
      return
    }
    if (target.kind === 'thread' && fallbackHref) {
      this.saveView()
      this.opts.navigate(fallbackHref)
    }
  }

  /** Open the citers list subview for a fiber or directory and draw citation arcs on the map. */
  private openCiters(req: CitersRequest): void {
    const seq = ++this.citersReqSeq
    this.citersState = { req, loading: true, data: null, error: null }
    this.renderSelection()
    this.surface.open(this.surface.narrow ? 'full' : 'peek')
    const base = this.opts.base.replace(/\/+$/, '')
    const qs = `id=${encodeURIComponent(req.id)}${req.scope === 'fiber' ? '&scope=fiber' : ''}`
    daemonFetch(`${base}/api/v1/map/citers?${qs}`)
      .then(async resp => {
        if (!resp.ok) throw new Error(await responseError(resp, 'Could not load citing fibers'))
        return (await resp.json()) as CitersResponse
      })
      .then(data => {
        if (this.disposed || seq !== this.citersReqSeq || !this.citersState) return
        this.citersState = { req, loading: false, data, error: null }
        this.renderSelection()
        this.updateCitersArcs()
      })
      .catch((err: unknown) => {
        if (this.disposed || seq !== this.citersReqSeq || !this.citersState) return
        this.citersState = { req, loading: false, data: null, error: daemonErrorMessage(err) }
        this.renderSelection()
      })
  }

  private closeCiters(): void {
    this.citersState = null
    this.citersReqSeq++
    this.updateCitersArcs()
    this.renderSelection()
  }

  /** Update the cover shader's lineage and selected-hex uniforms around the current selection. */
  private updateLineageHighlight(): void {
    if (!this.terrainMeshes.length) return
    const regionId =
      !this.pinned || this.pinned.isContinent || !this.atlas
        ? ''
        : this.pinned.isTile
          ? (this.pinned.id ?? '')
          : this.pinned.regionId || this.pinned.area
    const hexCenter =
      this.pinned && !this.pinned.isContinent && !this.pinned.isTile
        ? world(unworld({ x: this.pinned.x, z: this.pinned.z }, RADIUS * 0.5), RADIUS * 0.5)
        : null
    const hexKey = hexCenter ? `${hexCenter.x.toFixed(3)},${hexCenter.z.toFixed(3)}` : ''
    const nextKey = `${this.worldGen}:${regionId}:${hexKey}`
    if (nextKey === this.lineageRenderedKey) return
    this.lineageRenderedKey = nextKey

    if (!regionId || !this.atlas) {
      for (const tm of this.terrainMeshes) {
        tm.cover.setLineage([])
        tm.cover.setSelectedHex(hexCenter)
      }
      this.invalidate()
      return
    }
    const chain = regionChain(this.atlas, regionId, this.regionById).filter(r => r.depth >= 1).reverse()
    for (const tm of this.terrainMeshes) {
      const ancs: Array<{ pre: number; post: number }> = []
      for (const r of chain) {
        const entry = tm.cover.regionById.get(r.id)
        if (entry) ancs.push({ pre: entry.pre, post: entry.post })
      }
      tm.cover.setLineage(ancs)
      tm.cover.setSelectedHex(hexCenter)
    }
    this.invalidate()
  }

  /** Draw curved citation arcs from each citing fiber to the selected target while the citers list is open. */
  private updateCitersArcs(): void {
    if (!this.citersArcsGroup) return
    while (this.citersArcsGroup.children.length > 0) {
      const child = this.citersArcsGroup.children.pop()!
      const obj = child as { geometry?: THREE.BufferGeometry; material?: THREE.Material }
      obj.geometry?.dispose()
      obj.material?.dispose()
    }
    const data = this.citersState?.data
    if (!data || !data.citers.length || !this.atlas || !this.pinnedPos) {
      this.invalidate()
      return
    }
    const dst = this.pinnedPos
    const cityById = new Map(this.atlas.fibers.map(c => [c.id, c]))
    const verts: number[] = []
    const SEGMENTS = 16
    for (const item of data.citers) {
      const city = cityById.get(item.id)
      const plain = this.plainFiberById.get(item.id)
      const reg = this.regionById.get(item.id)
      const src = city
        ? { x: city.x, y: this.roofOf(city), z: city.z }
        : plain
          ? { x: plain.x, y: this.plainRoofOf(plain), z: plain.z }
          : reg
            ? { x: reg.x, y: reg.elevation + 0.3, z: reg.z }
            : null
      if (!src) continue
      const dist = Math.hypot(dst.x - src.x, dst.z - src.z)
      if (dist < 0.05) continue
      const mx = (src.x + dst.x) / 2
      const mz = (src.z + dst.z) / 2
      const apex = Math.max(src.y, dst.y) + Math.min(8, 0.8 + dist * 0.14)
      let px = src.x
      let py = src.y + 0.12
      let pz = src.z
      for (let s = 1; s <= SEGMENTS; s++) {
        const t = s / SEGMENTS
        const u = 1 - t
        const nx = u * u * src.x + 2 * u * t * mx + t * t * dst.x
        const ny = u * u * (src.y + 0.12) + 2 * u * t * apex + t * t * (dst.y + 0.15)
        const nz = u * u * src.z + 2 * u * t * mz + t * t * dst.z
        verts.push(px, py, pz, nx, ny, nz)
        px = nx
        py = ny
        pz = nz
      }
    }
    if (verts.length) {
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.Float32BufferAttribute(verts, 3))
      const mat = new THREE.LineBasicMaterial({
        color: this.night ? '#ffd369' : '#b86b24',
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
      })
      const lines = new THREE.LineSegments(geo, mat)
      lines.renderOrder = 5
      this.citersArcsGroup.add(lines)
    }
    this.invalidate()
  }

  /** Read a plain fiber in the surface, over its district. */
  private openNote(fiber: Extract<Target, { kind: 'fiber' }>, how: 'fit' | 'ensure' | 'search' = 'ensure'): void {
    if (!this.pinned?.isTile || this.pinned.id !== fiber.district) {
      const district = this.districtSelection(fiber.district)
      if (district) this.select(district, how === 'search' ? 'search' : 'ensure')
    }
    this.note = fiber
    this.renderSelection()
    this.surface.open(this.surface.narrow ? 'full' : 'peek')
  }

  /** Whether `host` is a daemon in this fleet's origin table (absent table means unfiltered). */
  private isOnFleet(host: string): boolean {
    const origins = this.bundle?.origins
    return !origins || Object.prototype.hasOwnProperty.call(origins, host)
  }

  /** Leave the map for a thread's page, or show it in Rex. */
  private openThread(city: PlacedCity): void {
    const host = city.origin || city.host
    if (!city.uid || !host) return
    this.saveView()
    const onFleet = this.isOnFleet(host)
    const route = onFleet ? this.opts.route : { ...this.opts.route, inRex: false }
    if (route.inRex) this.showToast(`Opening in Rex · ${city.name}`)
    openFiber({ base: this.opts.base, route, navigate: this.opts.navigate, say: text => this.showToast(text) }, { uid: city.uid, host }, city.name, 'map')
  }

  private readonly selectionHandlers: SelectionHandlers = {
    row: row => {
      if (row.target.kind === 'thread' && this.surface.narrow) {
        const city = this.cityFor(row.target.id)
        if (city) this.openThread(city)
        else if (row.href) {
          this.saveView()
          this.opts.navigate(row.href)
        }
        return
      }
      this.goTarget(row.target, 'fit', row.href)
    },
    select: target => this.goTarget(target),
    action: action => {
      if (this.citersState && action.kind === 'back') {
        this.closeCiters()
        return
      }
      const city = this.pinned && !this.pinned.isTile && !this.pinned.isContinent && !this.pinned.isPlainFiber ? (this.pinned as PlacedCity) : null
      if (action.kind === 'back' && action.target) this.goTarget(action.target)
      else if (action.kind === 'open' && city) this.openThread(city)
      else if (city && action.kind === 'temper') void this.runVerdict(city, 'tempered')
      else if (city && action.kind === 'discard') this.pressDiscard(city)
    },
    citers: req => this.openCiters(req),
  }

  /** Draw the selection, the citers list, or the plain fiber read over it, into the sheet or panel. */
  private renderSelection(): void {
    if (!this.atlas || !this.pinned) return
    const selCtx = {
      href: (f: { uid: string; host: string }) => this.fiberLink(f),
      inRex: this.opts.route.inRex,
      origins: this.bundle?.origins,
      pending: this.pendingVerdicts,
      armed: this.armedDiscard?.key,
    }
    if (this.citersState) {
      const view = citersView(this.citersState.req, this.citersState.data, this.citersState.error, this.atlas, selCtx)
      renderHeader(this.surface.header, view, this.selectionHandlers)
      this.surface.el.dataset.kind = 'citers'
      const key = `citers:${this.citersState.req.id}:${this.citersState.req.scope ?? ''}`
      if (key !== this.renderedKey) this.surface.body.scrollTop = 0
      this.renderedKey = key
      this.rdBody.replaceChildren(renderSections(view, this.selectionHandlers, this.surface.narrow))
      return
    }
    const view = this.note ? fiberView(this.note, this.atlas) : selectionView(this.pinned, this.atlas, selCtx)
    if (!view) return
    renderHeader(this.surface.header, view, this.selectionHandlers)
    this.surface.el.dataset.kind = this.note ? 'fiber' : view.tone
    // A new selection reads from its top; a refresh of the same one keeps its place.
    const key = this.note ? `fiber:${this.note.id}` : this.selectionKey(this.pinned)
    if (key !== this.renderedKey) this.surface.body.scrollTop = 0
    this.renderedKey = key

    if (this.note) {
      this.rdBody.replaceChildren(this.noteEl(this.note))
      return
    }
    if (this.pinned.isPlainFiber) {
      this.rdBody.replaceChildren(this.noteEl({ id: this.pinned.id }))
      return
    }
    const narrow = this.surface.narrow
    if (!view.thread || narrow) {
      if (!this.pinned.isContinent && !this.pinned.isTile && !view.thread) {
        const hostless = this.noteEl({ id: this.pinned.id })
        const sections = renderSections(view, this.selectionHandlers, narrow)
        this.rdBody.replaceChildren(hostless, sections)
      } else {
        this.rdBody.replaceChildren(renderSections(view, this.selectionHandlers, narrow))
      }
      return
    }
    // The desktop panel reads a thread in its own page, with the threads around it a tab away.
    const thread = view.thread
    const tabs = document.createElement('div')
    tabs.className = 'rd-tabs'
    tabs.setAttribute('role', 'tablist')
    for (const [id, label] of [
      ['thread', 'Thread'],
      ['nearby', 'Nearby'],
    ] as const) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'rd-tab' + (this.drawerTab === id ? ' active' : '')
      b.setAttribute('role', 'tab')
      b.setAttribute('aria-selected', String(this.drawerTab === id))
      b.textContent = label
      b.onclick = () => {
        this.drawerTab = id
        this.renderSelection()
      }
      tabs.append(b)
    }
    this.surface.header.firstElementChild?.append(tabs)
    if (this.drawerTab === 'nearby') {
      this.rdBody.replaceChildren(renderSections(view, this.selectionHandlers, false))
      return
    }
    const src = this.frameLink(thread)
    const existing = this.rdBody.firstElementChild
    if (existing instanceof HTMLIFrameElement && existing.dataset.threadSrc === src) return
    const iframe = document.createElement('iframe')
    iframe.className = 'rd-preview-frame'
    iframe.title = `Thread: ${view.title}`
    iframe.dataset.threadSrc = src
    iframe.src = src
    this.rdBody.replaceChildren(iframe)
  }

  /** A fiber's note (outcome + body), read from the daemon serving the map. */
  private noteEl(fiber: { id: string }): HTMLElement {
    if (this.noteBody?.id === fiber.id) return this.noteBody.el
    const el = document.createElement('div')
    el.className = 'rd-pad rd-note'
    const prose = document.createElement('div')
    prose.className = 'rd-note-body'
    prose.textContent = 'Reading…'
    const slug = document.createElement('div')
    slug.className = 'rd-slug'
    slug.textContent = fiber.id
    el.append(prose, slug)
    this.noteBody = { id: fiber.id, el }
    readFiber(this.opts.base.replace(/\/+$/, ''), fiber.id, 'local').then(
      entry => {
        const outcome = entry.fiber.outcome?.trim() || ''
        const body = entry.fiber.body?.trim() || ''
        const parts: string[] = []
        if (outcome) parts.push(`> ${outcome.replace(/\n/g, '\n> ')}`)
        if (body) parts.push(body)
        if (parts.length) prose.innerHTML = renderMarkdown(parts.join('\n\n'))
        else prose.textContent = 'This fiber has no body yet.'
      },
      (error: unknown) => {
        prose.textContent = error instanceof Error ? error.message : String(error)
        if (this.noteBody?.el === el) this.noteBody = null
      },
    )
    return el
  }

  private resolvePinnedItem(
    item: PinSelectionItem,
    worldRebuilt: boolean,
  ): { item: PinSelectionItem; pos: { x: number; y: number; z: number } } | null {
    if (!this.atlas) return null
    if (item.isContinent) {
      const cont = this.atlas.continents.find(c => c.id === item.id)
      if (!cont) return null
      const fresh: ContinentSelection = { ...cont, isContinent: true }
      const y = this.terrainSampler ? this.terrainSampler.sampleHeight(cont.x, cont.z) : 0.5
      return { item: fresh, pos: { x: cont.x, y, z: cont.z } }
    }
    if (item.isPlainFiber) {
      const fresh = this.plainFiberById.get(item.id)
      if (!fresh) return null
      return { item: fresh, pos: { x: fresh.x, y: fresh.elevation, z: fresh.z } }
    }
    if (item.isTile) {
      const cont = this.contMap.get(item.continent)
      if (item.id) {
        const fresh = this.districtSelection(item.id)
        if (!fresh) return null
        const px = (worldRebuilt ? fresh.x : (this.pinnedPos?.x ?? fresh.x)) ?? 0
        const pz = (worldRebuilt ? fresh.z : (this.pinnedPos?.z ?? fresh.z)) ?? 0
        const py = this.terrainSampler ? this.terrainSampler.sampleHeight(px, pz) : (this.pinnedPos?.y ?? 0.4)
        return { item: fresh, pos: { x: px, y: py, z: pz } }
      }
      if (!cont) return null
      const fresh: TileOwner = {
        ...item,
        continentName: cont.name,
        shared: Boolean(cont.shared),
      }
      const px = worldRebuilt ? cont.x : (this.pinnedPos?.x ?? cont.x)
      const pz = worldRebuilt ? cont.z : (this.pinnedPos?.z ?? cont.z)
      const py = this.terrainSampler ? this.terrainSampler.sampleHeight(px, pz) : (this.pinnedPos?.y ?? 0.4)
      return { item: fresh, pos: { x: px, y: py, z: pz } }
    }
    const city = item as PlacedCity
    const fresh =
      (city.uid ? this.atlas.fibers.find(f => f.uid === city.uid) : undefined) ??
      this.atlas.fibers.find(f => f.id === city.id)
    if (!fresh) return null
    return { item: fresh, pos: { x: fresh.x, y: fresh.elevation, z: fresh.z } }
  }

  private refreshPinnedSelection(worldRebuilt: boolean): void {
    if (!this.pinned) return
    const resolved = this.resolvePinnedItem(this.pinned, worldRebuilt)
    if (!resolved) {
      this.clearPin()
      return
    }
    this.pinned = resolved.item
    this.pinnedPos = resolved.pos
    this.updateLineageHighlight()
    if (worldRebuilt) {
      this.noteBody = null
      if (this.citersState) {
        this.openCiters(this.citersState.req)
        return
      }
    }
    this.updateCitersArcs()
    this.renderSelection()
  }

  private pinSelection(item: PinSelectionItem | null, worldPos: { x?: number; y?: number; z?: number } | null = null): void {
    if (!item) {
      this.clearPin()
      return
    }
    this.pinned = item
    this.note = null
    this.citersState = null
    this.citersReqSeq++
    this.drawerTab = 'thread'
    const px = worldPos?.x ?? item.x ?? 0
    const pz = worldPos?.z ?? item.z ?? 0
    const py =
      worldPos?.y ??
      ('elevation' in item ? item.elevation : undefined) ??
      (this.terrainSampler ? this.terrainSampler.sampleHeight(px, pz) : 0.18)
    this.pinnedPos = { x: px, y: py, z: pz }
    this.updateLineageHighlight()
    this.updateCitersArcs()
    this.invalidate()

    this.renderSelection()
    this.surface.open(this.surface.isOpen && this.surface.detent !== 'full' ? this.surface.detent : 'peek')
    this.syncCrumbs()
  }

  /** Discard asks twice: the first press arms it for a moment, the second discards. */
  private pressDiscard(city: PlacedCity): void {
    const key = threadKey(city)
    const armed = this.armedDiscard?.key === key
    clearTimeout(this.armedDiscard?.timer)
    this.armedDiscard = null
    if (armed) {
      void this.runVerdict(city, 'composted')
      return
    }
    const timer = window.setTimeout(() => {
      this.armedDiscard = null
      if (!this.disposed) this.renderSelection()
    }, DISCARD_ARMED_MS)
    this.armedDiscard = { key, timer }
    this.renderSelection()
  }

  /** Temper or discard a thread in review from the surface, one verdict at a time. */
  private async runVerdict(city: PlacedCity, target: 'tempered' | 'composted'): Promise<void> {
    const key = threadKey(city)
    if (this.pendingVerdicts.has(key)) return
    this.pendingVerdicts.set(key, target)
    this.renderSelection()
    try {
      await this.verdictCity(city, target, city.origin || city.host || '')
    } finally {
      this.pendingVerdicts.delete(key)
      if (!this.disposed) this.renderSelection()
    }
  }

  private async verdictCity(city: PlacedCity, target: 'tempered' | 'composted', host: string): Promise<boolean> {
    const fiberId = city.uid || city.id
    const verb = target === 'tempered' ? 'Temper' : 'Discard'
    const done = target === 'tempered' ? 'Tempered' : 'Discarded'
    try {
      await postDaemonJson(
        this.opts.base.replace(/\/+$/, ''),
        '/api/v1/transition',
        { fiber_id: fiberId, target, ...(host ? { origin: host } : {}) },
        `${verb} failed`,
      )
      if (this.disposed || !this.bundle) return true
      const isTempered = target === 'tempered'
      this.pollEpoch++
      this.etag = null
      this.pendingVerdicts.delete(fiberId)
      this.bundle = {
        ...this.bundle,
        cities: this.bundle.cities.map(c =>
          (city.uid && c.uid === city.uid) || c.id === city.id
            ? {
                ...c,
                state: 'closed',
                status: 'closed',
                column: isTempered ? 'tempered' : 'discarded',
                turn: 'none',
                tempered: isTempered,
              }
            : c,
        ),
      }
      this.assemble()
      const frame = this.rdBody.firstElementChild
      if (frame instanceof HTMLIFrameElement) frame.src = frame.dataset.threadSrc ?? frame.src
      this.showToast(`${done} · ${city.name}`)
      return true
    } catch (err) {
      this.showToast(`${verb} failed · ${daemonErrorMessage(err)}`)
      return false
    }
  }

  private showToast(msg: string, ms = 4200): void {
    if (this.disposed) return
    this.toastEl.textContent = msg
    this.toastEl.style.opacity = '1'
    clearTimeout(this.toastTimer)
    this.toastTimer = window.setTimeout(() => {
      if (!this.disposed) this.toastEl.style.opacity = '0'
    }, ms)
  }

  /** Keep the orthographic camera matrices and visible terrain chunks in sync with `this.view`. */
  private syncCamera(): void {
    if (!this.camera) return
    const { width, height } = this.viewportSize()
    const key = `${this.view.cx.toFixed(4)}|${this.view.cz.toFixed(4)}|${this.view.upp.toFixed(6)}|${width}|${height}`
    if (key === this.cameraViewKey) return
    this.cameraViewKey = key
    this.span = this.view.upp * height
    this.camera.left = (-this.view.upp * width) / 2
    this.camera.right = (this.view.upp * width) / 2
    this.camera.top = this.span / 2
    this.camera.bottom = -this.span / 2
    this.renderCenter.set(this.view.cx, 0, this.view.cz)
    this.camera.position.copy(this.renderCenter).addScaledVector(this.direction, 220)
    this.camera.lookAt(this.renderCenter)
    this.camera.updateProjectionMatrix()
    this.camera.updateMatrixWorld()
    this.syncVisibleChunks()
  }

  /** Raycast terrain and rivers to find the 3D ground hit at screen point `p`, or null over sea. */
  private landHitAt(p: Point): { point: THREE.Vector3 } | null {
    if (!this.camera) return null
    this.syncCamera()
    const { w, h } = this.vp()
    this.pointer.set((p.x / w) * 2 - 1, 1 - (p.y / h) * 2)
    this.ray.setFromCamera(this.pointer, this.camera)
    for (const hit of this.ray.intersectObjects(this.pickables, false)) {
      if (hit.point.y >= SEA_Y - 0.05) return { point: hit.point }
    }
    return null
  }

  /** Buildings on screen, for the picker: Shuttle threads from continent zoom in, plus plain fibers at street zoom S (or mouse hover/click at district zoom). */
  private cityPoints(kind: PointerKind): CityPoint<PlacedCity | PlacedPlainFiber>[] {
    if (!this.atlas || !this.camera) return []
    const { w, h } = this.vp()
    const v = this.scratchV
    const out: CityPoint<PlacedCity | PlacedPlainFiber>[] = []
    for (const n of this.atlas.fibers) {
      const r = (FOOTPRINT[buildingForm(n)] * PROP) / this.view.upp
      v.set(n.x, (n.elevation + this.roofOf(n)) / 2, n.z).project(this.camera)
      if (v.z < -1 || v.z > 1) continue
      out.push({ p: { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h }, r, item: n })
    }
    const pickPlain = this.view.upp <= STREET_UPP || (kind === 'mouse' && this.view.upp <= TIER2)
    if (pickPlain && this.atlas.plainFibers?.length) {
      const vp = { w, h }
      const gTL = screenToGround(this.view, vp, { x: -40, y: -40 })
      const gBR = screenToGround(this.view, vp, { x: w + 40, y: h + 60 })
      const minX = Math.min(gTL.x, gBR.x) - 2
      const maxX = Math.max(gTL.x, gBR.x) + 2
      const minZ = Math.min(gTL.z, gBR.z) - 4
      const maxZ = Math.max(gTL.z, gBR.z) + 6
      const cx0 = Math.floor(minX / WORLD_CHUNK)
      const cx1 = Math.floor(maxX / WORLD_CHUNK)
      const cz0 = Math.floor(minZ / WORLD_CHUNK)
      const cz1 = Math.floor(maxZ / WORLD_CHUNK)
      for (let cx = cx0; cx <= cx1; cx++) {
        for (let cz = cz0; cz <= cz1; cz++) {
          const chunk = this.plainFiberGrid.get(`${cx},${cz}`)
          if (!chunk) continue
          for (let i = 0; i < chunk.length; i++) {
            const f = chunk[i]
            if (f.x < minX || f.x > maxX || f.z < minZ || f.z > maxZ) continue
            const r = (FOOTPRINT[plainFiberForm(f)] * PROP) / this.view.upp
            v.set(f.x, (f.elevation + this.plainRoofOf(f)) / 2, f.z).project(this.camera)
            if (v.z < -1 || v.z > 1) continue
            out.push({ p: { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h }, r, item: f })
          }
        }
      }
    }
    return out
  }

  /** What a press or hover at `p` lands on: a label, a building (thread or plain fiber), the region under it via `regionAt`, or the sea. */
  private pickTarget(
    p: Point,
    kind: PointerKind,
  ): { label: LabelEntry } | { item: PinSelectionItem; how: 'ensure'; at?: { x: number; y: number; z: number } } | null {
    const tier = renderTier(this.view.upp)
    const picked = pickAt<LabelEntry | PlacedCity | PlacedPlainFiber>(p, kind, this.placedLabels, this.cityPoints(kind), tier)
    if (picked && 'kind' in picked && 'el' in picked) return { label: picked }
    if (picked) return { item: picked as PlacedCity | PlacedPlainFiber, how: 'ensure' }
    const hit = this.landHitAt(p)
    if (!hit) return null
    const at = { x: hit.point.x, y: hit.point.y, z: hit.point.z }
    const minWorldSize = tier === 0 ? Number.POSITIVE_INFINITY : 44 * this.view.upp
    const reg = regionAt(at.x, at.z, minWorldSize, this.regionLookup())
    if (!reg) return null
    const item = reg.depth === 0 ? this.continentSelection(reg.id) : this.districtSelection(reg.id)
    return item ? { item, how: 'ensure', at } : null
  }

  /** A tap on the map: a label, a town, the land under it, or the sea. */
  private onTap(p: Point, kind: PointerKind): void {
    const dismiss = this.hud.menuOpen || this.searchOpen || (this.surface.narrow && this.surface.detent === 'full')
    if (dismiss) {
      // A tap that only put something away is no first half of a double-tap.
      this.gesture = { ...this.gesture, lastTap: null }
      if (this.hud.menuOpen) this.hud.setMenu(false)
      else if (this.searchOpen) this.closeSearch()
      else this.surface.setDetent('peek')
      return
    }
    const target = this.pickTarget(p, kind)
    if (!target) this.clearPin()
    else if ('label' in target) this.selectLabel(target.label)
    else this.select(target.item, target.how, target.at)
  }

  /** A mouse at rest names what a click there would select, unless a label already does. */
  private onHover(p: Point): void {
    if (!this.renderer) return
    const target = this.pickTarget(p, 'mouse')
    this.renderer.domElement.style.cursor = target ? 'pointer' : 'grab'
    const item = target && 'item' in target ? target.item : null
    this.tooltipEl.style.display = item ? 'block' : 'none'
    if (!item) return
    this.tooltipEl.replaceChildren()
    const row = document.createElement('div')
    row.className = 'tt-row'
    const title = document.createElement('strong')
    const sub = document.createElement('small')
    if (item.isContinent) {
      title.textContent = item.name
      sub.textContent = [`${formatCount(item.total)} fibers`, item.cities ? `${item.cities} threads` : ''].filter(Boolean).join(' · ')
    } else if (item.isPlainFiber) {
      const path = this.atlas ? regionChain(this.atlas, item.regionId || item.area).map(r => r.name).join(' › ') : item.continent
      title.textContent = item.name
      sub.textContent = [path, item.isDirectory ? 'hall' : item.status, item.citers ? `${item.citers} cited` : ''].filter(Boolean).join(' · ')
    } else if (item.isTile) {
      const path = this.atlas && item.id ? regionChain(this.atlas, item.id).map(r => r.name).join(' › ') : `${item.continentName} › ${item.areaName}`
      title.textContent = path || `${item.continentName} › ${item.areaName}`
      sub.textContent = `${formatCount(item.mass || 0)} fibers`
    } else {
      title.textContent = item.name
      sub.textContent = [stateWord(item), item.origin || item.host].filter(Boolean).join(' · ')
    }
    row.append(title, sub)
    this.tooltipEl.append(row)
    const { width, height } = this.viewportSize()
    this.tooltipEl.style.left = Math.min(p.x + 16, width - 300) + 'px'
    this.tooltipEl.style.top = Math.min(p.y + 14, height - 140) + 'px'
  }

  /** Feed one event to the gesture reducer and act on what it says. */
  private dispatch(e: GestureEvent): void {
    const r = step(this.gesture, e, { view: this.view, vp: this.vp(), uppMax: this.uppMax() })
    this.gesture = r.state
    if (busy(r.state)) this.invalidate()
    if (r.view !== this.view) this.setView(r.view)
    for (const fx of r.effects) {
      if (fx.type === 'tap') this.onTap(fx.p, fx.kind)
      else if (fx.type === 'doubleTap') this.fly(doubleTapView(this.view, this.vp(), fx.p, this.uppMax()))
      else this.onHover(fx.p)
    }
  }

  private canvasPoint(e: MouseEvent): Point {
    const r = this.renderer!.domElement.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  /** The canvas is the map's only hit target: labels are drawn over it, never hit. */
  private bindCanvas(): void {
    const canvas = this.renderer?.domElement
    if (!canvas || canvas.dataset.bound) return
    canvas.dataset.bound = '1'
    const kind = (e: PointerEvent): PointerKind => (e.pointerType === 'mouse' ? 'mouse' : e.pointerType === 'pen' ? 'pen' : 'touch')
    canvas.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return
      canvas.setPointerCapture(e.pointerId)
      this.flight = null
      this.tooltipEl.style.display = 'none'
      this.dispatch({ type: 'down', id: e.pointerId, kind: kind(e), p: this.canvasPoint(e), t: e.timeStamp, button: e.button })
    })
    canvas.addEventListener('pointermove', e => {
      this.dispatch({ type: 'move', id: e.pointerId, kind: kind(e), p: this.canvasPoint(e), t: e.timeStamp })
    })
    canvas.addEventListener('pointerup', e => this.dispatch({ type: 'up', id: e.pointerId, p: this.canvasPoint(e), t: e.timeStamp }))
    canvas.addEventListener('pointercancel', e => this.dispatch({ type: 'cancel', id: e.pointerId, t: e.timeStamp }))
    canvas.addEventListener('lostpointercapture', e => this.dispatch({ type: 'cancel', id: e.pointerId, t: e.timeStamp }))
    canvas.addEventListener('pointerleave', () => {
      this.tooltipEl.style.display = 'none'
    })
    canvas.addEventListener(
      'wheel',
      e => {
        e.preventDefault()
        this.flight = null
        this.tooltipEl.style.display = 'none'
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? this.vp().h : 1
        this.dispatch({ type: 'wheel', p: this.canvasPoint(e), dy: e.deltaY * unit, ctrl: e.ctrlKey, t: e.timeStamp })
      },
      { passive: false },
    )
    // No compatibility click after a touch: the sheet a tap opens must not take it.
    canvas.addEventListener(
      'touchend',
      e => {
        if (e.cancelable) e.preventDefault()
      },
      { passive: false },
    )
  }

  private readonly onWindowKeydown = (e: KeyboardEvent): void => {
    if (e.defaultPrevented || this.keymapHelp.isOpen) return
    const active = document.activeElement
    const typing = Boolean(
      active &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName) || (active as HTMLElement).isContentEditable),
    )
    if (e.key === 'Escape') {
      if (this.searchOpen) {
        e.preventDefault()
        this.closeSearch()
      } else if (this.hud.menuOpen) {
        e.preventDefault()
        this.hud.setMenu(false)
      } else if (this.pinned) {
        e.preventDefault()
        this.clearPin()
      }
      return
    }
    if (typing || this.searchOpen || e.metaKey || e.ctrlKey || e.altKey) return
    const vp = this.vp()
    const r = this.visibleRect() ?? { x0: 0, y0: 0, x1: vp.w, y1: vp.h }
    const mid = { x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 }
    const arrows: Record<string, Point> = { ArrowLeft: { x: 80, y: 0 }, ArrowRight: { x: -80, y: 0 }, ArrowUp: { x: 0, y: 80 }, ArrowDown: { x: 0, y: -80 } }
    if (e.key === '/') {
      e.preventDefault()
      this.openSearch('')
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault()
      this.setNames(!this.showNames, true)
    } else if (e.key === '+' || e.key === '=') {
      e.preventDefault()
      this.fly(zoomAbout(this.flight?.to ?? this.view, vp, mid, 0.5, this.uppMax()))
    } else if (e.key === '-' || e.key === '_') {
      e.preventDefault()
      this.fly(zoomAbout(this.flight?.to ?? this.view, vp, mid, 2, this.uppMax()))
    } else if (e.key === '0') {
      e.preventDefault()
      this.flyWorld()
    } else if (arrows[e.key]) {
      if (active instanceof Element && active.closest('[role="radiogroup"], [role="toolbar"], [role="dialog"]')) return
      e.preventDefault()
      const d = arrows[e.key]
      this.fly(pan(this.flight?.to ?? this.view, vp, { x: 0, y: 0 }, d))
    }
  }

  private readonly onVisibilityChange = (): void => {
    if (this.disposed || !this.bundle) return
    if (document.visibilityState === 'visible') {
      this.invalidate()
      this.scheduleCompositePoll(true)
    } else {
      // A page hidden mid-gesture may never hear its pointers leave.
      this.dispatch({ type: 'cancelAll', t: performance.now() })
      this.flight = null
      this.stopLoop()
      this.freeRetired()
      clearTimeout(this.pollTimer)
    }
  }

  private scheduleCompositePoll(immediate: boolean): void {
    clearTimeout(this.pollTimer)
    if (this.disposed || !this.bundle || document.visibilityState !== 'visible') return
    if (immediate) {
      void this.pollComposite().finally(() => {
        if (!this.disposed && document.visibilityState === 'visible') {
          clearTimeout(this.pollTimer)
          this.pollTimer = window.setTimeout(() => this.scheduleCompositePoll(true), MAP_POLL_MS)
        }
      })
    } else {
      this.pollTimer = window.setTimeout(() => this.scheduleCompositePoll(true), MAP_POLL_MS)
    }
  }

  private async pollComposite(): Promise<void> {
    if (this.disposed || !this.bundle) return
    const epoch = this.pollEpoch
    const headers: Record<string, string> = {}
    if (this.etag) headers['If-None-Match'] = this.etag
    try {
      const base = this.opts.base.replace(/\/+$/, '')
      const resp = await daemonFetch(`${base}${LIVE_FEED}`, { headers })
      if (this.disposed || epoch !== this.pollEpoch || resp.status === 304) return
      if (!resp.ok) return
      const nextEtag = resp.headers.get('ETag')
      const data: unknown = await resp.json()
      if (this.disposed || !this.bundle || epoch !== this.pollEpoch) return

      let merged = mergeCompositeSnapshot(this.bundle.cities, data)
      // A city the live read no longer holds was tempered or discarded: the archive says which, asked once per city.
      const vanished = new Set(merged.vanished)
      for (const id of this.archiveAsked) if (!vanished.has(id)) this.archiveAsked.delete(id)
      const unasked = merged.vanished.filter(id => !this.archiveAsked.has(id))
      if (unasked.length) {
        const archive = await getDaemonJson(`${base}${ARCHIVE_FEED}`).catch(() => null)
        if (this.disposed || !this.bundle || epoch !== this.pollEpoch) return
        if (archive) {
          for (const id of unasked) this.archiveAsked.add(id)
          const archived = mergeCompositeSnapshot(merged.cities, archive)
          merged = { ...merged, cities: archived.cities, changed: merged.changed || archived.changed }
        }
      }
      if (nextEtag) this.etag = nextEtag
      const prevOrigins = this.bundle.origins
      const nextOrigins = merged.origins ?? prevOrigins
      const originsChanged =
        nextOrigins !== prevOrigins &&
        (!prevOrigins ||
          !nextOrigins ||
          Object.keys(prevOrigins).length !== Object.keys(nextOrigins).length ||
          Object.keys(nextOrigins).some(k => !Object.prototype.hasOwnProperty.call(prevOrigins, k)))
      this.bundle = {
        ...this.bundle,
        origins: nextOrigins,
        cities: merged.cities,
      }
      this.syncHosts()
      if (merged.changed) {
        this.assemble()
      } else if (originsChanged && this.pinned) {
        this.renderSelection()
      }
    } catch {
      // Transient poll failure leaves current atlas undisturbed until next tick.
    }
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId)
      this.rafId = null
    }
    this.lastFrameMs = 0
  }

  /** Asks for a frame: the scene, the camera or what lies over the map changed. */
  private invalidate(): void {
    this.dirty = true
    this.startLoop()
  }

  /** Runs frames while there is something to draw; with nothing, the loop sleeps until `invalidate`. */
  private startLoop(): void {
    if (this.compiling || this.rafId !== null || this.disposed || !this.renderer || document.visibilityState !== 'visible') return
    this.lastFrameMs = 0
    const tick = (now: number): void => {
      if (this.disposed || document.visibilityState !== 'visible' || !this.frame(now)) {
        this.rafId = null
        this.lastFrameMs = 0
        return
      }
      this.rafId = requestAnimationFrame(tick)
    }
    this.rafId = requestAnimationFrame(tick)
  }

  /** Keep the directional sun's shadow frustum snapped to texels around the visible view. */
  private syncShadowCamera(width: number): void {
    if (!this.sun) return
    const shadowReach = Math.hypot((this.view.upp * width) / 2, this.span * 0.85)
    const shadowExtent = Math.round(Math.min(150, Math.max(SHADOW_EXTENT_MIN, shadowReach)) * 2) / 2
    const shadowTexel = (2 * shadowExtent) / this.shadowSize
    const sunU = Math.round(this.renderCenter.dot(this.sunRight) / shadowTexel) * shadowTexel
    const sunV = Math.round(this.renderCenter.dot(this.sunUp) / shadowTexel) * shadowTexel
    this.shadowCenter.set(0, 0, 0).addScaledVector(this.sunRight, sunU).addScaledVector(this.sunUp, sunV)
    this.sun.position.copy(this.shadowCenter).addScaledVector(this.sunDir, 240)
    this.sun.target.position.copy(this.shadowCenter)
    this.sun.target.updateMatrixWorld()
    if (this.sun.shadow.camera.right !== shadowExtent) {
      Object.assign(this.sun.shadow.camera, {
        left: -shadowExtent,
        right: shadowExtent,
        top: shadowExtent,
        bottom: -shadowExtent,
      })
      this.sun.shadow.camera.updateProjectionMatrix()
    }
  }

  /**
   * Draws a frame when the scene changed or the camera moves, and at the
   * ambient rate while something that moves on its own is on screen. Returns
   * whether frames are still wanted.
   */
  private frame(now: number): boolean {
    if (this.compiling || !this.renderer || !this.scene || !this.camera || !this.pixelRT || !this.postScene || !this.postCam || !this.sun || !this.textures) {
      return false
    }
    this.dispatch({ type: 'tick', t: now })
    if (this.flight) {
      const f = this.flight
      const e = ease((now - f.t0) / FLIGHT_MS)
      this.applyView(tween(f.from, f.to, e))
      if (e >= 1) this.flight = null
    }
    const moving = busy(this.gesture) || this.flight !== null || (this.surface.narrow && this.surface.dragging)
    const settling = !moving && this.el.dataset.view !== this.settledKey
    const fresh = this.dirty || moving || settling
    if (!fresh) {
      if (!this.ambient) return false
      if (now - this.lastRenderMs < AMBIENT_MS[this.coarse ? 'coarse' : 'fine']) return true
    }
    this.dirty = false
    this.lastRenderMs = now

    const dt = this.lastFrameMs > 0 ? Math.min(Math.max(0, (now - this.lastFrameMs) / 1000), 0.05) || 0.016 : 0.016
    this.lastFrameMs = now

    const { width, height } = this.viewportSize()
    this.span = this.view.upp * height
    if (lodBand(this.view.upp) !== this.lodBandIdx) this.syncLOD()
    this.syncRenderTarget(this.span)
    this.syncBeacons()

    const dpr = this.renderer?.getPixelRatio?.() ?? 1
    for (const tm of this.terrainMeshes) {
      tm.cover.setView(this.view.upp, dpr)
    }
    this.riverWater?.setView(this.view.upp)
    this.syncCamera()
    if (settling) {
      this.settledKey = this.el.dataset.view ?? ''
      this.onSettle()
    }

    // The sun's square must hold the ground's whole view, corners included, when shadows are active (bands R/D/S).
    if (this.sun.castShadow) {
      this.sun.shadow.intensity = shadowIntensity(this.view.upp)
      this.syncShadowCamera(width)
    }

    this.simTime += dt
    const t = this.simTime
    this.textures.sea.offset.set((t * 0.014) % 1, Math.sin(t * 0.28) * 0.016)
    this.textures.foam.offset.set(Math.sin(t * 1.15) * 0.022, Math.cos(t * 0.95) * 0.022)
    this.textures.shallow.offset.set(Math.cos(t * 0.75) * 0.016, Math.sin(t * 0.85) * 0.016)
    this.textures.river.offset.y = -((t * 0.38) % 1)

    for (const b of this.boats) {
      const nPts = b.pts.length
      if (nPts < 2) continue
      const u = (((b.phase0 + t * b.speed) % 1) + 1) % 1
      const fIdx = u * (nPts - 1)
      const i0 = Math.min(nPts - 2, Math.floor(fIdx))
      const frac = fIdx - i0
      const pA = b.pts[i0]
      const pB = b.pts[i0 + 1]
      const bx = pA.x + (pB.x - pA.x) * frac
      const bz = pA.z + (pB.z - pA.z) * frac
      const dir = b.speed >= 0 ? 1 : -1
      const yaw = Math.atan2((pB.x - pA.x) * dir, (pB.z - pA.z) * dir)
      const bob = Math.sin(t * 2.4 + b.phase0 * 12) * 0.012
      const ux = Math.sin(yaw)
      const uz = Math.cos(yaw)
      const syncPart = (item: BatchItem, offFwd: number, offY: number, rotOff = 0): void => {
        item.x = bx + ux * offFwd
        item.z = bz + uz * offFwd
        item.y = b.y0 + offY + bob
        item.rotation = yaw + rotOff
        this.applyMatrix(item)
        if (item.mesh && item.index !== undefined) {
          item.mesh.setMatrixAt(item.index, this.dummy.matrix)
          item.mesh.instanceMatrix.needsUpdate = true
        }
      }
      syncPart(b.hull, 0, 0.03)
      syncPart(b.deck, -0.04, 0.065)
      syncPart(b.mast, 0.02, 0.24)
      syncPart(b.mainSail, -0.02, 0.26)
      syncPart(b.jibSail, 0.14, 0.22)
      syncPart(b.wake, -0.28, -0.015)
    }

    for (const s of this.smokes) {
      const phase = (t * 0.4 + s.k * 0.2) % 1
      s.item.y = s.base + phase * s.rise
      s.item.x = s.baseX + Math.sin(t * 0.5 + s.k) * s.sway
      this.applyMatrix(s.item)
      if (s.item.mesh && s.item.index !== undefined) {
        s.item.mesh.setMatrixAt(s.item.index, this.dummy.matrix)
        s.item.mesh.instanceMatrix.needsUpdate = true
      }
    }

    this.signalBatches?.animate(t)

    const labelsKey = [
      this.el.dataset.view,
      width,
      height,
      this.labelsGen,
      this.showNames,
      lensKey(this.lens),
      this.pinned ? this.selectionKey(this.pinned) : '',
      this.searchOpen,
      this.hud.menuOpen,
      this.el.dataset.sheet,
      this.surface.cover().bottom,
      this.surface.cover().right,
    ].join('|')
    if (labelsKey !== this.labelsKey) {
      this.labelsKey = labelsKey
      this.positionLabels()
    }
    this.renderer.setRenderTarget(this.pixelRT)
    this.renderer.render(this.scene, this.camera)
    this.renderer.setRenderTarget(null)
    this.renderer.render(this.postScene, this.postCam)
    this.freeRetired()
    if (!moving) this.ambient = this.ambientOnScreen()
    return true
  }

  /** Whether anything that moves on its own is on screen: from region zoom in, a boat, smoke, a lighthouse's beam or rings. Water lies calm at rest and flows whenever a frame draws. */
  private ambientOnScreen(): boolean {
    const vp = this.vp()
    const on = (x: number, y: number, z: number): boolean => {
      const p = groundToScreen(this.view, vp, groundOf(x, y, z))
      return p.x >= 0 && p.x <= vp.w && p.y >= 0 && p.y <= vp.h
    }
    // At world zoom boats, smoke and a lighthouse are specks: they wait with the water
    if (this.lodTier === 0) return false
    for (const b of this.boats) if (b.hull.mesh?.visible && on(b.hull.x, b.hull.y, b.hull.z)) return true
    for (const s of this.smokes) if (s.item.mesh?.visible && on(s.baseX, s.base, s.item.z)) return true
    if (this.signalBatches?.hasVisibleAmbient(on)) return true
    return false
  }
}
