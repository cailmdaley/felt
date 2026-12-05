import * as THREE from 'three'
import type { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import type { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { localHour } from '../sdk/civilDay.js'
import { daemonErrorMessage, daemonFetch, getDaemonJson, isDaemonBooting, postDaemonJson, responseError } from '../board/daemonApi.js'
import { ARCHIVE_FEED, LIVE_FEED } from '../board/archive.js'
import {
  buildCitadel,
  buildCottage,
  buildCountryside,
  buildDiscardedRuin,
  buildForge,
  buildHarborPier,
  buildLighthouse,
  buildObservatory,
  buildReviewPavilion,
  buildRiparianFlora,
  buildRiverBridge,
  buildSailboatsForLane,
  buildTemperedVillage,
  buildFooting,
  buildTree,
  buildingForm,
  clearance,
  dryWithin,
  MIN_TREE_Y,
  footingReach,
  groundUnder,
  settle,
  site,
  siteBuilding,
  type BuildingSite,
} from '../map/assets.js'
import {
  DIRECTIONS,
  RADIUS,
  biomeOf,
  distance,
  hash,
  key,
  layout,
  nest,
  unworld,
  world,
  type ShapeCache,
} from '../map/layout.js'
import {
  DEFAULT_TERRAIN_PARAMS,
  solveArchipelagoGeomorphology,
  type GeomorphologyResult,
} from '../map/geomorphology.js'
import '../map/map.css'
import {
  FLIGHT_MS,
  NAMES_ALL,
  NAMES_PRIORITY,
  TIER0,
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
import { pickAt, type CityPoint, type PlacedLabel } from '../map/pick.js'
import { SelectionSurface } from '../map/SelectionSurface.js'
import { buildAlpineConiferBelts, computeMountainField } from '../map/mountains.js'
import {
  ASK_HALO,
  BEACON,
  beaconAlpha,
  FOOTPRINT,
  PIN_RADIUS,
  PROP,
  SHADOW_EXTENT_MIN,
  WORK_HALO,
} from '../map/scale.js'
import { cityState, collectHosts, hostColor, mergeCompositeSnapshot } from '../map/states.js'
import {
  SEA_Y,
  buildDelaunayTerrain,
  buildCountryBorders,
  buildDrapedHexBorders,
  buildRiverWaterMesh,
  makeTerrainDetailTexture,
  type ErodedTerrainResult,
  type RiverWaterResult,
} from '../map/terrainMesh.js'
import type {
  AreaInput,
  AssetContext,
  AtlasLayout,
  Axial,
  BatchGroup,
  BatchItem,
  BiomeId,
  BiomePalette,
  BoatEntry,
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
  RenderTier,
  SchemePalette,
  SignalEntry,
  SmokeEntry,
  TerrainBundle,
  TerrainParams,
  TerrainSampler,
  TileOwner,
  WorldXZ,
} from '../map/types.js'
import { readFiber } from '../board/workspace/fiberSource.js'
import { renderMarkdown } from '../board/utils.js'
import { searchAtlas, type SearchResult } from '../map/search.js'
import { fiberView, findDistrict, formatCount, selectionView, stateWord, threadKey, threadsIn, type Target } from '../map/selection.js'
import { renderHeader, renderSections, type SelectionHandlers } from '../map/selectionDom.js'
import { COUNTRY_TINTS, countryTints } from '../map/country.js'
import { openFiber } from './openFiber.js'
import { fiberHref, type PageRoute } from './route.js'

export const MAP_POLL_MS = 30_000
/**
 * The least time between frames that only move the ambient things on screen (boats, smoke, a beam, the pin):
 * 20 fps on a phone; 30 elsewhere, smooth for drift this slow at half a 60 Hz display's draws.
 */
const AMBIENT_MS = { coarse: 50, fine: 1000 / 30 }
/** Signals that animate every frame. */
const AMBIENT_SIGNALS = new Set(['beam', 'ring', 'ask-ring', 'lantern-glow'])
/** sessionStorage key for the view, selection and lens a tab comes back to. */
const VIEW_KEY = 'fleet-map:view'
/** The closest a place's fit comes: a town's every name shows, its streets still around it. */
const TOWN_UPP = 0.014
/** How long a first press on Discard waits for the second. */
const DISCARD_ARMED_MS = 4000
/** A country is named from this many CSS px across until it spans the view. */
const COUNTRY_NAMED = 120
/** The letter spacing of a country's name, in CSS px: its least, and its most when its land is wide. */
const COUNTRY_SPREAD = [4, 10] as const
/** Sets a region name's letters (one span each) `px` further apart than their tracking. */
const spreadLetters = (el: HTMLElement, px: number): void => {
  el.style.gap = `${px.toFixed(1)}px`
}
/** The line drawn between two countries. */
const COUNTRY_BORDER = { color: '#4a3624', night: '#d9c69c' }
/** A country border's width in CSS px: 1.5 at continent zoom, thickening as the land comes closer. */
function countryBorderWidth(upp: number): number {
  return Math.min(2.75, Math.max(1.5, 1.5 * (0.09 / upp) ** 0.35))
}

/** Batches that lie on the ground or drift above it: they cast no shadow and raise no roof. */
const FLAT_ROLES = ['shallow', 'foam', 'road', 'river', 'smoke', 'lane', 'ao']
/** Foliage and trunks: a tree in a building's garden is not its roof. */
const TREE_ROLES = ['leaf', 'spruce', 'valley', 'canopyLight', 'meadow']

/** Where the tapestry observatory of a thread's building at (x, z) stands, world units: west of it, clear of its widest form. */
function observatoryAt({ x, z }: WorldXZ): WorldXZ {
  return { x: x - (0.58 + FOOTPRINT.citadel) * PROP, z: z - 0.36 * PROP }
}

/** The fields of a thread that polls and verdicts change, none of which the world is built from. */
const LIVE_FIELDS = ['state', 'status', 'column', 'turn', 'horizon', 'tempered', 'host', 'origin', 'outcome', 'rexSession'] as const

/** A bridge a road crosses a river on, at its middle, and what it draws. */
interface Bridge extends WorldXZ {
  stamp: Map<string, BatchGroup>
}

/** An orchestration road to the thread `to`, drawn while that thread is open; bridges it shares with another road are drawn once. */
interface RoadStamp {
  to: string
  body: Map<string, BatchGroup>
  bridges: Map<string, Bridge>
}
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
    river: '#4696ab',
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

function tierVisible(tier: RenderTier, lod: number): boolean {
  if (tier === 'all') return true
  if (tier === 'l0') return lod === 0
  if (tier === 'l1_only') return lod === 1
  if (tier === 'l12') return lod >= 1
  if (tier === 'l2_only') return lod === 2
  return true
}

interface LabelEntry {
  kind: 'continent' | 'area' | 'node'
  isIslet?: boolean
  el: HTMLButtonElement
  p: THREE.Vector3
  northP?: THREE.Vector3
  continent?: PlacedContinent
  area?: PlacedArea
  node?: PlacedCity
  /** Measured width and height, at world zoom and zoomed in. */
  sizes: Array<[number, number] | undefined>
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
  private readonly surface: SelectionSurface
  private readonly terrainPopover = document.createElement('div')
  private readonly terrainTimeEl = document.createElement('span')
  private readonly terrainInputs = new Map<keyof TerrainParams, { input: HTMLInputElement; val: HTMLSpanElement }>()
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
  private areaMap = new Map<string, AreaInput>()
  private contMap = new Map<string, PlacedContinent>()
  private tileMap = new Map<string, FineTile>()
  private heights = new Map<string, number>()
  private rawHeights = new Map<string, number>()

  private night = true
  private lighting: LightingMode = 'auto'
  private heightMode: HeightMode = 'citations'
  private lens: LensState | null = null
  private locked: LensState | null = null
  private lodTier = 0
  private pinned: PinSelectionItem | null = null
  private pinnedPos: { x: number; y: number; z: number } | null = null
  /** The desktop panel's view of a thread: its page, or the threads around it. */
  private drawerTab: 'thread' | 'nearby' = 'thread'
  /** A plain fiber read in the surface, over the district it was opened from. */
  private note: Extract<Target, { kind: 'fiber' }> | null = null
  /** The note's rendered body, kept while the same fiber shows. */
  private noteBody: { id: string; el: HTMLElement } | null = null
  /** The selection the surface last drew. */
  private renderedKey = ''
  private searchOpen = false
  private searchResults: SearchResult[] = []
  private searchIndex = 0
  private terrainParams: TerrainParams = { ...DEFAULT_TERRAIN_PARAMS }
  private lastSolveMs = 0
  private terrainRebuildTimer: number | undefined
  private lastAssembledTerrainParamsKey = ''
  private geoCache: {
    key: string
    geoResult: GeomorphologyResult
    mountainField: MountainField
    /** Where a building laid out at "x,z" stands on this terrain. */
    settled: Map<string, WorldXZ>
  } | null = null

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
  private beaconTextures: Record<'disc' | 'diamond', THREE.CanvasTexture> | null = null
  private geos: Record<GeometryKind, THREE.BufferGeometry> | null = null

  /** The stage being built: where builders add meshes and put batch items. */
  private root: THREE.Group | null = null
  private batches = new Map<string, BatchGroup>()
  /** The world stage, and the structure it was built from (`structureKey`). */
  private worldRoot: THREE.Group | null = null
  private worldKey = ''
  /** Terrain bundles loaded: continents, areas and links change only with a load. */
  private bundleLoads = 0
  /** The dress stage, rebuilt on every change. */
  private dressRoot: THREE.Group | null = null
  /** Stages taken out of the scene, freed once a frame has drawn without them. */
  private retired: THREE.Group[] = []
  private worldInstances: THREE.InstancedMesh[] = []
  private dressInstances: THREE.InstancedMesh[] = []
  private instances: THREE.InstancedMesh[] = []
  private roads: RoadStamp[] = []
  /** Continents' land and countries, kept across layouts while their inputs hold. */
  private readonly shapes: ShapeCache = new Map()
  private terrainMeshes: ErodedTerrainResult[] = []
  private riverWater: RiverWaterResult | null = null
  private borderLines: Array<THREE.LineSegments | LineSegments2> = []
  private countryBorders: LineSegments2 | null = null
  private seaLaneLines: THREE.Mesh[] = []
  private smokes: SmokeEntry[] = []
  private boats: BoatEntry[] = []
  private signals: SignalEntry[] = []
  private pickables: THREE.Object3D[] = []
  private labelEls: LabelEntry[] = []
  /** Each thread's highest roof, by id: where its label's stem lands and what the picker aims at. */
  private roofs = new Map<string, number>()
  /** The labels the last frame placed, for the picker. */
  private placedLabels: PlacedLabel<LabelEntry>[] = []
  private terrainSampler: TerrainSampler | null = null
  private pinGroup: THREE.Group | null = null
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
    this.hud = new MapHud({
      onCrumb: depth => this.onCrumb(depth),
      onSearch: () => (this.searchOpen ? this.closeSearch() : this.openSearch(this.searchInput.value)),
      onLighting: mode => this.setMode(mode),
      onHold: lens => {
        this.locked = lensKey(this.locked) === lensKey(lens) ? null : lens
        if (this.searchOpen) this.closeSearch()
        else this.setLens(this.locked)
      },
      onPreview: lens => {
        if (!this.searchOpen) this.setLens(lens ?? this.locked)
      },
    })
    this.surface = new SelectionSurface({
      onClose: () => this.clearPin(),
      onSettle: () => this.onSurfaceSettle(),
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
    this.stopLoop()
    clearTimeout(this.pollTimer)
    clearInterval(this.autoLightTimer)
    clearTimeout(this.toastTimer)
    clearTimeout(this.terrainRebuildTimer)
    clearTimeout(this.armedDiscard?.timer)
    this.abortController?.abort()
    this.abortController = null

    window.removeEventListener('resize', this.onResize)
    window.visualViewport?.removeEventListener('resize', this.fitSearchToKeyboard)
    window.visualViewport?.removeEventListener('scroll', this.fitSearchToKeyboard)
    window.removeEventListener('keydown', this.onWindowKeydown)
    document.removeEventListener('click', this.onDocumentClick)
    document.removeEventListener('visibilitychange', this.onVisibilityChange)
    this.resizeObserver?.disconnect()
    this.resizeObserver = null
    document.documentElement.classList.remove('map-page')

    this.disposeSceneRoot()
    this.shapes.clear()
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

    // Terrain tuning, inside the ⋯ menu
    this.terrainPopover.className = 'map-terrain-popover'
    this.terrainPopover.setAttribute('aria-label', 'Terrain parameters')

    const tpHead = document.createElement('div')
    tpHead.className = 'tp-head'
    const tpTitle = document.createElement('span')
    tpTitle.className = 'tp-title'
    tpTitle.textContent = 'Last solve'
    this.terrainTimeEl.className = 'tp-time'
    this.terrainTimeEl.textContent = '—'
    tpHead.append(tpTitle, this.terrainTimeEl)
    this.terrainPopover.append(tpHead)

    const sliderSpecs: ReadonlyArray<{
      key: keyof TerrainParams
      label: string
      min: number
      max: number
      step: number
      fmt: (v: number) => string
    }> = [
      { key: 'uplift', label: 'Uplift', min: 0.4, max: 1.8, step: 0.05, fmt: v => v.toFixed(2) },
      { key: 'erosionK', label: 'Erosion', min: 0.3, max: 2.0, step: 0.05, fmt: v => v.toFixed(2) },
      { key: 'aCrit', label: 'Valleys', min: 4, max: 36, step: 1, fmt: v => String(Math.round(v)) },
      { key: 'valleySmooth', label: 'Smoothing', min: 0.3, max: 2.2, step: 0.05, fmt: v => v.toFixed(2) },
      { key: 'crestSharpness', label: 'Crests', min: 0.5, max: 1.0, step: 0.02, fmt: v => v.toFixed(2) },
      { key: 'lakeLevel', label: 'Lakes', min: 0.0, max: 1.8, step: 0.05, fmt: v => v.toFixed(2) },
    ]
    for (const spec of sliderSpecs) {
      const row = document.createElement('label')
      row.className = 'tp-row'
      const top = document.createElement('div')
      top.className = 'tp-row-top'
      const nameSpan = document.createElement('span')
      nameSpan.textContent = spec.label
      const valSpan = document.createElement('span')
      valSpan.className = 'tp-val'
      valSpan.textContent = spec.fmt(this.terrainParams[spec.key])
      top.append(nameSpan, valSpan)

      const inp = document.createElement('input')
      inp.type = 'range'
      inp.min = String(spec.min)
      inp.max = String(spec.max)
      inp.step = String(spec.step)
      inp.value = String(this.terrainParams[spec.key])
      inp.addEventListener('input', () => {
        const nextV = Number(inp.value)
        this.terrainParams = { ...this.terrainParams, [spec.key]: nextV }
        valSpan.textContent = spec.fmt(nextV)
        this.scheduleTerrainRebuild(180)
      })
      inp.addEventListener('change', () => {
        const nextV = Number(inp.value)
        this.terrainParams = { ...this.terrainParams, [spec.key]: nextV }
        valSpan.textContent = spec.fmt(nextV)
        this.scheduleTerrainRebuild(0)
      })
      row.append(top, inp)
      this.terrainPopover.append(row)
      this.terrainInputs.set(spec.key, { input: inp, val: valSpan })
    }

    const tpFoot = document.createElement('div')
    tpFoot.className = 'tp-foot'
    const seedBtn = document.createElement('button')
    seedBtn.className = 'tp-btn'
    seedBtn.textContent = 'New seed'
    seedBtn.onclick = e => {
      e.stopPropagation()
      this.terrainParams = { ...this.terrainParams, seed: (this.terrainParams.seed + 1) % 9999 }
      this.scheduleTerrainRebuild(0)
    }
    const resetBtn = document.createElement('button')
    resetBtn.className = 'tp-btn'
    resetBtn.textContent = 'Reset'
    resetBtn.onclick = e => {
      e.stopPropagation()
      this.terrainParams = { ...DEFAULT_TERRAIN_PARAMS }
      for (const spec of sliderSpecs) {
        const entry = this.terrainInputs.get(spec.key)
        if (entry) {
          entry.input.value = String(this.terrainParams[spec.key])
          entry.val.textContent = spec.fmt(this.terrainParams[spec.key])
        }
      }
      this.scheduleTerrainRebuild(0)
    }
    tpFoot.append(seedBtn, resetBtn)
    this.terrainPopover.append(tpFoot)
    this.hud.terrainSlot.append(this.terrainPopover)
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

    document.addEventListener('click', this.onDocumentClick)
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

  private terrainParamsKey(tp: TerrainParams): string {
    return [
      tp.uplift,
      tp.erosionK,
      tp.aCrit,
      tp.valleySmooth,
      tp.crestSharpness,
      tp.lakeLevel,
      tp.seed,
      tp.iterations,
    ].join('|')
  }

  private tileLayoutKey(atlas: AtlasLayout): string {
    const parts: string[] = [
      this.heightMode,
      String(atlas.tiles.length),
      String(atlas.continents.length),
      String(atlas.isthmuses.length),
    ]
    for (const c of atlas.continents) {
      parts.push(`${c.id}:${c.land}`)
    }
    for (const isth of atlas.isthmuses) {
      parts.push(`i:${isth.a}-${isth.b}:${isth.cells.length}`)
    }
    for (const t of atlas.tiles) {
      parts.push(`${t.q},${t.r},${t.continent},${t.height.toFixed(3)},${t.citedBy || 0}`)
    }
    for (const n of atlas.fibers) {
      parts.push(`c:${n.q},${n.r},${n.isOrchestrator ? 1 : 0}`)
    }
    return parts.join(';')
  }

  private scheduleTerrainRebuild(delayMs: number): void {
    clearTimeout(this.terrainRebuildTimer)
    if (this.terrainParamsKey(this.terrainParams) === this.lastAssembledTerrainParamsKey) return
    if (delayMs <= 0) {
      if (!this.disposed && this.bundle) this.assemble()
      return
    }
    this.terrainRebuildTimer = window.setTimeout(() => {
      if (
        !this.disposed &&
        this.bundle &&
        this.terrainParamsKey(this.terrainParams) !== this.lastAssembledTerrainParamsKey
      ) {
        this.assemble()
      }
    }, delayMs)
  }

  private setLens(value: LensState | null): void {
    this.lens = value
    this.el.classList.toggle('lens-active', Boolean(value))
    this.hud.showLens(value, this.locked)
    this.applyColors()
  }

  private async loadTerrain(): Promise<void> {
    if (this.disposed) return
    this.loadingEl.hidden = false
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
      this.areaMap = new Map(this.bundle.areas.map(a => [a.id, a]))
      this.geoCache = null
      this.bundleLoads++

      if (!this.initThree()) {
        this.loadingMsg.textContent = 'WebGL is unavailable in this environment.'
        this.retryBtn.hidden = true
        return
      }

      this.assemble()
      this.setMode('auto')
      this.loadingEl.hidden = true
      this.bindCanvas()
      this.onResize()
      if (!this.restoreView()) this.setView(this.worldView() ?? this.view)
      this.syncLOD()

      this.startLoop()
      this.scheduleCompositePoll(true)
      clearInterval(this.autoLightTimer)
      this.autoLightTimer = window.setInterval(() => {
        if (this.lighting === 'auto') this.setMode('auto')
      }, AUTO_LIGHT_MS)
    } catch (err) {
      if (this.disposed) return
      if (timedOut || ctrl.signal.reason === 'timeout') {
        this.loadingMsg.textContent = 'Timed out loading fleet map after 45s.'
        this.retryBtn.hidden = false
        return
      }
      if (ctrl.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return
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
      renderer.shadowMap.type = THREE.PCFSoftShadowMap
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
      sun.castShadow = true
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

  private put = (
    kind: GeometryKind,
    role: string,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    owner: PickOwner | null = null,
    rotation = 0,
    glow = 0,
    custom: string | null = null,
    tier: RenderTier = 'all',
  ): BatchItem => {
    const k = [kind, role, glow, custom || '', tier].join('/')
    let group = this.batches.get(k)
    if (!group) {
      group = { kind, role, glow, custom, tier, items: [] }
      this.batches.set(k, group)
    }
    const biome = owner?.continent ? biomeOf(owner.continent, this.contMap) : null
    const item: BatchItem = { x, y, z, sx, sy, sz, owner, biome, rotation }
    group.items.push(item)
    return item
  }

  private box = (
    role: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    owner: PickOwner | null = null,
    g = 0,
    rot = 0,
    tier: RenderTier = 'all',
  ): BatchItem => this.put('box', role, x, y, z, w, h, d, owner, rot, g, null, tier)

  private cyl = (
    role: string,
    x: number,
    y: number,
    z: number,
    r: number,
    h: number,
    owner: PickOwner | null = null,
    g = 0,
    tier: RenderTier = 'all',
  ): BatchItem => this.put('cyl', role, x, y, z, r, h, r, owner, 0, g, null, tier)

  private ao = (x: number, y: number, z: number, r = 1.2, tier: RenderTier = 'all'): BatchItem =>
    this.put('ao', 'ao', x, y + 0.003, z, r, 1, r, null, 0, 0, null, tier)

  private heightAt(p: Axial): number {
    return this.heights.get(key(p)) ?? 0.26
  }

  private rawHeightAt(p: Axial): number {
    return this.rawHeights.get(key(p)) ?? 0.5
  }

  private halo = (n: PlacedCity, x: number, y: number, z: number, ask = false): void => {
    if (!this.root) return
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
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(ask ? ASK_HALO : WORK_HALO, ask ? ASK_HALO : WORK_HALO),
      new THREE.MeshBasicMaterial({ map: this.haloTexture, transparent: true, depthWrite: false, opacity: 0.86 }),
    )
    m.rotation.x = -Math.PI / 2
    m.position.set(x, y + 0.055 * PROP, z)
    this.root.add(m)
    this.signals.push({ type: 'halo', m, n, ask })
    if (!ask) {
      const ring = new THREE.Mesh(
        new THREE.RingGeometry(0.76 * PROP, 0.9 * PROP, 36),
        new THREE.MeshBasicMaterial({ color: '#f2b254', transparent: true, opacity: 0.72, depthWrite: false }),
      )
      ring.rotation.x = -Math.PI / 2
      ring.position.set(x, y + 0.062 * PROP, z)
      this.root.add(ring)
      this.signals.push({ type: 'forge-ring', m: ring, n })

      const glow = new THREE.Sprite(
        new THREE.SpriteMaterial({
          map: this.haloTexture,
          color: '#ffc86b',
          transparent: true,
          opacity: 0.95,
          blending: THREE.AdditiveBlending,
          depthWrite: false,
        }),
      )
      glow.position.set(x, y + 1.38 * PROP, z)
      glow.scale.set(2.75 * PROP, 2.75 * PROP, 1)
      this.root.add(glow)
      this.signals.push({ type: 'forge-glow', m: glow, n })
    }
  }

  private getAssetCtx(): AssetContext {
    return {
      box: this.box,
      cyl: this.cyl,
      put: this.put,
      ao: this.ao,
      scale: 1,
      root: this.root!,
      textures: this.textures!,
      hostColor: h => (h ? hostColor(h) : null),
      biomeOf: id => biomeOf(id, this.contMap),
      smoke: (item, n, k, sway, rise) => this.smokes.push({ item, n, base: item.y, baseX: item.x, k, rise, sway }),
      boats: this.boats,
      signals: this.signals,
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

  private emitRoadPath(
    points: Axial[],
    w: number,
    role = 'road',
    g = 0,
    owner: PickOwner | null = null,
    tier: RenderTier = 'l12',
    bridges: Map<string, Bridge> | null = null,
    assetCtx: AssetContext | null = null,
    ends: Map<string, WorldXZ> | null = null,
  ): void {
    const stepsPerEdge = 6
    let wetRun: { ax: number; az: number; bx: number; bz: number; waterY: number } | null = null
    const flushWet = (): void => {
      if (!wetRun) return
      const { ax, az, bx, bz, waterY } = wetRun
      wetRun = null
      const spanLen = Math.hypot(bx - ax, bz - az)
      if (spanLen < 0.05) return
      if (assetCtx && bridges) {
        const segs = Math.max(1, Math.ceil(spanLen / 1.45))
        for (let k = 0; k < segs; k++) {
          const f0 = k / segs
          const f1 = (k + 1) / segs
          const sax = ax + (bx - ax) * f0
          const saz = az + (bz - az) * f0
          const sbx = ax + (bx - ax) * f1
          const sbz = az + (bz - az) * f1
          const mx = (sax + sbx) * 0.5
          const mz = (saz + sbz) * 0.5
          const bKey = `${tier}:${Math.round(mx * 1.35)},${Math.round(mz * 1.35)}`
          if (!bridges.has(bKey)) {
            const wy = this.terrainSampler
              ? Math.max(
                  waterY,
                  this.terrainSampler.riverSurfaceY(mx, mz),
                  this.terrainSampler.riverSurfaceY(sax, saz),
                  this.terrainSampler.riverSurfaceY(sbx, sbz),
                )
              : waterY
            bridges.set(bKey, {
              x: mx,
              z: mz,
              stamp: this.stamp(() => buildRiverBridge(assetCtx, sax, saz, sbx, sbz, wy, owner, tier, w + 0.03)),
            })
          }
        }
      }
    }

    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]
      const b = points[i]
      // A road ends at the building it serves, where that building settled
      const A = (i === 1 && ends?.get(key(a))) || world(a)
      const B = (i === points.length - 1 && ends?.get(key(b))) || world(b)
      const tileA = this.tileMap.get(key(a))
      const tileB = this.tileMap.get(key(b))
      const nearRiverTile = Boolean(tileA?.river || tileB?.river)
      for (let s = 0; s < stepsPerEdge; s++) {
        const f0 = s / stepsPerEdge
        const f1 = (s + 1) / stepsPerEdge
        const ax = A.x + (B.x - A.x) * f0
        const az = A.z + (B.z - A.z) * f0
        const bx = A.x + (B.x - A.x) * f1
        const bz = A.z + (B.z - A.z) * f1
        const mx = (ax + bx) * 0.5
        const mz = (az + bz) * 0.5
        const ts = this.terrainSampler
        const lakeY = ts?.lakeSurfaceY(mx, mz) ?? null
        const inRiv =
          lakeY !== null ||
          Boolean(ts?.isInRiver(mx, mz)) ||
          (nearRiverTile && Boolean(ts?.isInRiver(ax, az) && ts?.isInRiver(bx, bz)))
        if (inRiv) {
          const wy = ts ? Math.max(ts.riverSurfaceY(mx, mz), lakeY ?? -Infinity) : 0.1
          if (!wetRun) wetRun = { ax, az, bx, bz, waterY: wy }
          else {
            wetRun.bx = bx
            wetRun.bz = bz
            wetRun.waterY = Math.max(wetRun.waterY, wy)
          }
        } else {
          flushWet()
          const ah = (this.terrainSampler ? this.terrainSampler.sampleHeight(ax, az) : this.heightAt(a)) + 0.026
          const bh = (this.terrainSampler ? this.terrainSampler.sampleHeight(bx, bz) : this.heightAt(b)) + 0.026
          const length = Math.hypot(bx - ax, bz - az)
          if (!length) continue
          const item = this.box(role, mx, (ah + bh) / 2, mz, w, 0.024, length + 0.05, owner, g, Math.atan2(bx - ax, bz - az), tier)
          item.slope = -Math.atan2(bh - ah, length)
        }
      }
    }
    flushWet()
  }

  /** A beacon's sprite: a disc (working) or a diamond (asking, review), white so the state colour shows through, with a darker rim. */
  private beaconTexture(shape: 'disc' | 'diamond'): THREE.CanvasTexture {
    const c = document.createElement('canvas')
    c.width = c.height = 64
    const g = c.getContext('2d')!
    g.beginPath()
    if (shape === 'disc') g.arc(32, 32, 26, 0, Math.PI * 2)
    else {
      g.moveTo(32, 2)
      g.lineTo(62, 32)
      g.lineTo(32, 62)
      g.lineTo(2, 32)
      g.closePath()
    }
    g.fillStyle = '#ffffff'
    g.fill()
    g.lineWidth = 7
    g.strokeStyle = 'rgba(70,52,40,.9)'
    g.stroke()
    return new THREE.CanvasTexture(c)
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
      const c = new THREE.Color()
      marked.forEach((f, i) => {
        pos.set([f.x, this.roofOf(f) + 0.05, f.z], i * 3)
        c.set(colour[f.state])
        col.set([c.r, c.g, c.b, 1], i * 4)
      })
      const geo = new THREE.BufferGeometry()
      geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
      geo.setAttribute('color', new THREE.BufferAttribute(col, 4))
      const points = new THREE.Points(
        geo,
        new THREE.PointsMaterial({
          size: BEACON.px,
          sizeAttenuation: false,
          vertexColors: true,
          map: this.beaconTextures[shape],
          transparent: true,
          depthTest: false,
          depthWrite: false,
        }),
      )
      points.renderOrder = 20
      points.frustumCulled = false
      this.root!.add(points)
      this.beacons.push({ points, fibers: marked })
    }
  }

  /** How much beacons show at this zoom, as their buildings grow. Three scales their size by the pixel ratio. */
  private syncBeacons(): void {
    const alpha = beaconAlpha(this.view.upp)
    for (const { points } of this.beacons) {
      points.visible = alpha > 0.01
      ;(points.material as THREE.PointsMaterial).opacity = alpha
    }
  }

  /** A thread's building on its site, with its observatory and garden tree. */
  private buildCityStructure(n: PlacedCity, { form, chalet, half, ctx, base, low, elevation }: BuildingSite): void {
    const { x, z } = n
    const seed = hash(n.id)
    n.shared = Boolean(this.contMap.get(n.continent)?.shared || this.areaMap.get(n.area)?.shared)
    const y = base
    n.elevation = elevation
    const settled = form === 'ruin' || form === 'village'
    const tier: RenderTier = settled ? 'l12' : n.state === 'ask' || n.state === 'working' || n.isOrchestrator ? 'all' : 'l12'
    buildFooting(ctx, n, x, base, low, z, half, tier)

    const lensRing = new THREE.Mesh(
      new THREE.RingGeometry(0.94 * PROP, 1.04 * PROP, 36),
      new THREE.MeshBasicMaterial({
        color: form === 'pavilion' ? '#7dd3c4' : '#ffce63',
        transparent: true,
        opacity: 1,
        depthWrite: false,
      }),
    )
    lensRing.rotation.x = -Math.PI / 2
    lensRing.position.set(x, elevation + 0.1 * PROP, z)
    this.root!.add(lensRing)
    this.signals.push({ type: 'lens-ring', m: lensRing, n })

    if (form === 'ruin') return buildDiscardedRuin(ctx, n, x, y, z, tier)
    if (form === 'village') return buildTemperedVillage(ctx, n, x, y, z, this.rawHeightAt(n), tier)
    if (form === 'lighthouse') buildLighthouse(ctx, n, x, y, z, tier)
    else if (form === 'pavilion') buildReviewPavilion(ctx, n, x, y, z, seed, tier)
    else if (form === 'citadel') buildCitadel(ctx, n, x, y, z, tier)
    else if (form === 'forge') buildForge(ctx, n, x, y, z, tier)
    else buildCottage(ctx, n, x, y, z, tier, chalet)
    if (n.hasTapestry) {
      const o = observatoryAt(n)
      const at = site(ctx.ground, o.x, ctx.ground.sampleHeight(o.x, o.z), o.z, PROP)
      const reach = footingReach(PROP, FOOTPRINT.observatory)
      if (dryWithin(at, o.x, o.z, reach * Math.SQRT2)) {
        const g = groundUnder(at, o.x, o.z, FOOTPRINT.observatory, reach)
        buildFooting(at, n, o.x, g.base, g.low, o.z, FOOTPRINT.observatory, tier)
        buildObservatory(at, n, o.x, g.base, o.z, seed, tier)
      }
    }
    const tx = x + 0.4 + half
    const tz = z - 0.54
    const at = ctx.toGround(tx, tz)
    if (!ctx.isInWater(tx, tz) && ctx.sampleSlope(tx, tz) <= 0.62 && ctx.ground.sampleHeight(at.x, at.z) > MIN_TREE_Y) {
      const sp = seed > 0.62 ? 'cypress' : seed > 0.32 ? 'oak' : 'pine'
      buildTree(ctx, tx, ctx.sampleHeight(tx, tz), tz, 0.62 + seed * 0.22, n, sp, 'leaf', 'l12', seed * Math.PI * 2)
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
    for (const group of this.retired.splice(0)) {
      group.traverse(o => {
        if (o instanceof THREE.InstancedMesh) {
          o.dispose()
          o.userData.batch = null
        }
        const meshObj = o as { material?: THREE.Material | THREE.Material[]; geometry?: THREE.BufferGeometry }
        if (meshObj.material) {
          if (Array.isArray(meshObj.material)) meshObj.material.forEach(m => m.dispose())
          else meshObj.material.dispose()
        }
        if (!(o instanceof THREE.Sprite) && meshObj.geometry && !sharedGeos.has(meshObj.geometry)) {
          meshObj.geometry.dispose()
        }
      })
    }
  }

  private disposeSceneRoot(): void {
    this.retire(this.worldRoot)
    this.retire(this.dressRoot)
    this.freeRetired()
    this.worldRoot = null
    this.dressRoot = null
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
    this.lodTier = renderTier(this.view.upp)
    for (const m of this.instances) {
      const b = m.userData.batch as BatchGroup
      m.visible = tierVisible(b.tier, this.lodTier)
    }
    for (const tm of this.terrainMeshes) {
      const vis = tierVisible(tm.mesh.userData.tier as RenderTier, this.lodTier)
      tm.mesh.visible = vis
      tm.shoalMesh.visible = vis
      if (tm.lakeMesh) tm.lakeMesh.visible = vis
    }
    if (this.riverWater) {
      this.riverWater.mesh.visible = tierVisible(this.riverWater.mesh.userData.tier as RenderTier, this.lodTier)
    }
    for (const bl of this.borderLines) {
      bl.visible = tierVisible(bl.userData.tier as RenderTier, this.lodTier)
    }
    this.syncReviewSignals()
    this.pickables = [
      ...this.instances.filter(m => {
        const b = m.userData.batch as BatchGroup
        return m.visible && b.pickable !== false && b.items.some(i => i.owner)
      }),
      ...this.terrainMeshes.filter(tm => tm.mesh.visible).map(tm => tm.mesh),
      ...(this.riverWater && this.riverWater.mesh.visible ? [this.riverWater.mesh] : []),
    ]
  }

  private syncReviewSignals(): void {
    for (const s of this.signals) {
      if (s.type !== 'review-glow') continue
      const hit = !this.lens || this.matches(s.n)
      s.m.visible = (this.lodTier >= 1 || Boolean(s.n.isOrchestrator)) && hit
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
    const rebuilt = worldKey !== this.worldKey
    if (rebuilt) {
      this.buildWorld()
      this.worldKey = worldKey
    } else {
      this.restate()
    }
    this.dress(rebuilt)
    this.invalidate()
  }

  /** What the world is built from: the loaded bundle, each thread's place in it, the height mode and the terrain's parameters. */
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
    return JSON.stringify([this.bundleLoads, this.heightMode, this.terrainParams, cities])
  }

  /** Carries the bundle's thread states (and uids, which polls fill in) onto the standing atlas's fibers; the dress sets their scenery afresh. */
  private restate(): void {
    const byId = new Map(this.bundle!.cities.map(c => [c.id, c]))
    for (const f of this.atlas!.fibers) {
      const c = byId.get(f.id)!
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
    this.batches = new Map()
    return group
  }

  /** The batches `draw` puts, kept aside from the stage's. */
  private stamp(draw: () => void): Map<string, BatchGroup> {
    const stage = this.batches
    this.batches = new Map()
    draw()
    const stamped = this.batches
    this.batches = stage
    return stamped
  }

  /** Puts copies of a stamp's items into the stage's batches, so the stamp holds no mesh they are drawn in. */
  private pour(stamp: Map<string, BatchGroup>): void {
    for (const [k, g] of stamp) {
      let group = this.batches.get(k)
      if (!group) this.batches.set(k, (group = { ...g, items: [] }))
      for (const item of g.items) group.items.push({ ...item })
    }
  }

  /** Land, water, countryside, roads that serve any thread, harbours and boats: what no thread's state changes. */
  private buildWorld(): void {
    this.retire(this.worldRoot)
    this.worldRoot = this.stage()
    this.terrainMeshes = []
    this.riverWater = null
    this.borderLines = []
    this.countryBorders = null
    this.seaLaneLines = []
    this.boats = []

    const atlas = layout(this.bundle!, { heightMode: this.heightMode, shapes: this.shapes })
    this.atlas = atlas
    this.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    this.rawHeights = new Map(atlas.tiles.map(t => [key(t), t.height]))
    this.tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
    this.worldBox = this.boxOf(atlas.tiles.map(t => ({ x: t.x, y: 0, z: t.z })))

    const cityAt = new Map(atlas.fibers.map(n => [key(n), n]))

    const tpKey = this.terrainParamsKey(this.terrainParams)
    const geoCacheKey = `${tpKey}##${this.tileLayoutKey(atlas)}`
    if (this.geoCache?.key !== geoCacheKey) {
      const mountainField = computeMountainField(atlas, this.tileMap, cityAt)
      const geoResult = solveArchipelagoGeomorphology(atlas, this.tileMap, this.contMap, mountainField, this.terrainParams)
      this.geoCache = { key: geoCacheKey, geoResult, mountainField, settled: new Map() }
    }
    const { geoResult, settled } = this.geoCache
    this.mountainField = this.geoCache.mountainField
    this.lastAssembledTerrainParamsKey = tpKey
    this.lastSolveMs = geoResult.stats.solveMs
    this.terrainTimeEl.textContent = `${Math.round(this.lastSolveMs)} ms`
    this.terrainSampler = geoResult.sampler
    const l3OwnerAt = new Map(atlas.level3.map(m => [key(m), m.area]))
    for (const n of atlas.fibers) {
      const owner = l3OwnerAt.get(key(unworld(n, RADIUS * 0.5)))
      const laid = `${n.x},${n.z},${owner ?? ''}`
      let at = settled.get(laid)
      if (!at) {
        const inCountry =
          owner !== undefined ? (px: number, pz: number) => l3OwnerAt.get(key(unworld({ x: px, z: pz }, RADIUS * 0.5))) === owner : undefined
        settled.set(laid, (at = settle(this.terrainSampler, n.x, n.z, inCountry)))
      }
      if (at.x !== n.x || at.z !== n.z) {
        const abs = unworld(at)
        const cont = this.contMap.get(n.continent)
        Object.assign(n, at, abs, cont ? { local: { q: abs.q - cont.fq, r: abs.r - cont.fr } } : {})
      }
    }
    this.heights = new Map()
    for (const t of atlas.tiles) {
      const tk = key(t)
      this.heights.set(tk, this.terrainSampler.sampleHeight(t.x, t.z))
    }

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

    const assetCtx = this.getAssetCtx()

    // Land belongs to a country, or to its continent where it is the continent's seat.
    const landOwners = new Map<string, TileOwner>()
    const landOwner = (id: string, continent: string, level: number): TileOwner => {
      const k = `${level}:${id}`
      const hit = landOwners.get(k)
      if (hit) return hit
      const cont = this.contMap.get(continent)!
      const a = id === continent ? null : cont.areas.find(x => x.id === id)
      const owner: TileOwner = {
        isTile: true,
        level,
        id,
        continent,
        continentName: cont.name,
        areaName: a?.name ?? cont.name,
        mass: a?.mass ?? cont.total,
        cities: a?.cities ?? cont.cities,
        citedBy: a?.citedBy ?? cont.citedBy,
        maxDepth: a?.maxDepth ?? cont.maxDepth,
        recentRatio: a?.recentRatio ?? cont.recentRatio,
        shared: Boolean(cont.shared || a?.shared),
        sampleFibers: a?.sampleFibers ?? [],
      }
      landOwners.set(k, owner)
      return owner
    }
    const l2OwnerFor = (t: FineTile): TileOwner => landOwner(t.area, t.continent, 2)
    const l3OwnerFor = (m: MicroHex): TileOwner => landOwner(m.area, m.continent, 3)
    const tints = countryTints(atlas.level3, atlas.continents)

    const terrain = buildDelaunayTerrain({
      patches: geoResult.patches,
      tileMap: this.tileMap,
      l3Tiles: atlas.level3,
      ownerForL2: l2OwnerFor,
      ownerForL3: l3OwnerFor,
      tintOf: o => {
        const t = o.isTile && o.id ? tints.get(o.id) : undefined
        return t ? COUNTRY_TINTS[t] : null
      },
      contMap: this.contMap,
      detailTexture: this.terrainDetailTex,
    })
    this.worldRoot.add(terrain.mesh, terrain.shoalMesh)
    if (terrain.lakeMesh) this.worldRoot.add(terrain.lakeMesh)
    this.terrainMeshes.push(terrain)

    this.riverWater = buildRiverWaterMesh(this.terrainSampler, this.textures!.river)
    this.worldRoot.add(this.riverWater.mesh)

    const bL0 = buildDrapedHexBorders(atlas.level1, RADIUS * 2, p => world(nest(p)), this.terrainSampler)
    bL0.userData = { tier: 'l0' }
    this.worldRoot.add(bL0)
    this.borderLines.push(bL0)

    const bL1 = buildDrapedHexBorders(atlas.level2, RADIUS, p => world(p), this.terrainSampler)
    bL1.userData = { tier: 'l1_only' }
    this.worldRoot.add(bL1)
    this.borderLines.push(bL1)

    const bL2 = buildDrapedHexBorders(atlas.level3, RADIUS * 0.5, p => world(p, RADIUS * 0.5), this.terrainSampler)
    bL2.userData = { tier: 'l2_only' }
    this.worldRoot.add(bL2)
    this.borderLines.push(bL2)

    // Country borders, from continent zoom in.
    const borders = buildCountryBorders(atlas.level3, RADIUS * 0.5, this.terrainSampler, COUNTRY_BORDER.color)
    borders.userData = { tier: 'l12', country: true }
    // After the land it lies on, which it does not hide from depth.
    borders.renderOrder = 1
    this.worldRoot.add(borders)
    this.borderLines.push(borders)
    this.countryBorders = borders

    this.pinGroup = new THREE.Group()
    const pinInner = new THREE.Mesh(
      new THREE.RingGeometry(0.64 * PIN_RADIUS, 0.84 * PIN_RADIUS, 36),
      new THREE.MeshBasicMaterial({
        color: '#ffd369',
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    )
    pinInner.rotation.x = -Math.PI / 2
    const pinOuter = new THREE.Mesh(
      new THREE.RingGeometry(0.87 * PIN_RADIUS, PIN_RADIUS, 36),
      new THREE.MeshBasicMaterial({
        color: '#fff2b8',
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    )
    pinOuter.rotation.x = -Math.PI / 2
    this.pinGroup.add(pinInner, pinOuter)
    this.pinGroup.userData = { inner: pinInner, outer: pinOuter }
    this.pinGroup.visible = false
    this.worldRoot.add(this.pinGroup)

    // Ground any of a thread's buildings could stand on, and its observatory's, so the countryside keeps clear of it whatever the thread's state
    const taken: Array<WorldXZ & { r: number }> = []
    for (const n of atlas.fibers) {
      taken.push({ x: n.x, z: n.z, r: footingReach(PROP, FOOTPRINT.citadel) * PROP })
      if (n.hasTapestry) taken.push({ ...observatoryAt(n), r: footingReach(PROP, FOOTPRINT.observatory) * PROP })
    }
    const blocked = clearance(taken)
    buildAlpineConiferBelts(assetCtx, this.mountainField, l2OwnerFor, blocked, 'l12')

    for (const t of atlas.level2) {
      if (!this.mountainField.l2.has(key(t))) {
        buildCountryside(assetCtx, t, t.x, this.heightAt(t), t.height, t.z, l2OwnerFor(t), this.areaMap.get(t.area), 'l12', blocked)
      }
    }

    // Every orchestration road is stamped here; the dress draws those whose thread is open
    const bridgePts = new Map<string, WorldXZ>()
    const isthmusBridges = new Map<string, Bridge>()
    this.roads = []
    for (const r of atlas.roads) {
      const c = this.contMap.get(r.continent)
      const cTo = r.toContinent ? this.contMap.get(r.toContinent) : undefined
      const owner: TileOwner = {
        isTile: true,
        continent: r.continent,
        continentName: c?.name || r.continent,
        areaName: r.isthmus
          ? `Overland isthmus road (${c?.name || r.continent} ↔ ${cTo?.name || r.toContinent})`
          : 'Orchestration road (parent → child)',
        mass: c?.total || 0,
        cities: c?.cities || 0,
        citedBy: c?.citedBy || 0,
        shared: Boolean(c?.shared || cTo?.shared),
      }
      if (r.isthmus) {
        this.emitRoadPath(r.points, 0.105, 'road', 0, owner, 'l12', isthmusBridges, assetCtx, cityAt)
        continue
      }
      const bridges = new Map<string, Bridge>()
      const body = this.stamp(() => this.emitRoadPath(r.points, 0.045, 'road', 0, owner, 'l2_only', bridges, assetCtx, cityAt))
      this.roads.push({ to: r.to, body, bridges })
      for (const [k, b] of bridges) bridgePts.set(k, b)
    }
    for (const [k, b] of isthmusBridges) {
      this.pour(b.stamp)
      bridgePts.set(k, b)
    }

    buildRiparianFlora(assetCtx, this.terrainSampler, atlas, this.mountainField, [...bridgePts.values()])

    for (const isth of atlas.isthmuses || []) {
      const cA = this.contMap.get(isth.a)
      const cB = this.contMap.get(isth.b)
      const owner: TileOwner = {
        isTile: true,
        continent: isth.a,
        continentName: `${cA?.name || isth.a} ↔ ${cB?.name || isth.b}`,
        areaName: 'Overland isthmus stone road',
        mass: (cA?.total || 0) + (cB?.total || 0),
        cities: (cA?.cities || 0) + (cB?.cities || 0),
        citedBy: (cA?.citedBy || 0) + (cB?.citedBy || 0),
        shared: Boolean(cA?.shared || cB?.shared),
      }
      for (let i = 1; i < isth.cells.length; i++) {
        const a = isth.cells[i - 1]
        const b = isth.cells[i]
        if (distance(a, b) !== 1) continue
        const A = world(nest(a))
        const B = world(nest(b))
        const ah = this.terrainSampler.sampleHeight(A.x, A.z) + 0.028
        const bh = this.terrainSampler.sampleHeight(B.x, B.z) + 0.028
        const length = Math.hypot(B.x - A.x, B.z - A.z)
        if (!length) continue
        const item = this.box(
          'road',
          (A.x + B.x) / 2,
          (ah + bh) / 2,
          (A.z + B.z) / 2,
          0.15,
          0.028,
          length + 0.04,
          owner,
          0,
          Math.atan2(B.x - A.x, B.z - A.z),
          'l0',
        )
        item.slope = -Math.atan2(bh - ah, length)
      }
    }

    // Portolan dashed ribbon sea lanes + harbor piers + sailboats
    const placedHarbors = new Set<string>()
    const lanePos: number[] = []
    const laneUvs: number[] = []
    const LANE_Y = SEA_Y + 0.025
    const LANE_HALF_W = 0.08
    const DASH_LEN = 1.22
    const GAP_LEN = 0.74
    const PERIOD = DASH_LEN + GAP_LEN

    const emitDashedRibbon = (run: WorldXZ[]): void => {
      if (run.length < 2) return
      const cum = [0]
      for (let i = 1; i < run.length; i++) {
        cum.push(cum[i - 1] + Math.hypot(run[i].x - run[i - 1].x, run[i].z - run[i - 1].z))
      }
      const total = cum[cum.length - 1]
      if (total < 0.6) return
      const sampleAt = (s: number) => {
        const sc = Math.max(0, Math.min(total, s))
        let i = 0
        while (i < cum.length - 2 && cum[i + 1] < sc) i++
        const segL = cum[i + 1] - cum[i] || 1
        const f = (sc - cum[i]) / segL
        const a = run[i]
        const b = run[i + 1]
        const tx = (b.x - a.x) / segL
        const tz = (b.z - a.z) / segL
        return { x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, nx: -tz, nz: tx }
      }
      for (let s0 = 0.25; s0 < total - 0.25; s0 += PERIOD) {
        const s1 = Math.min(total - 0.2, s0 + DASH_LEN)
        if (s1 - s0 < 0.25) continue
        const steps = Math.max(1, Math.ceil((s1 - s0) / 0.45))
        let prev = sampleAt(s0)
        let prevV = 0
        for (let k = 1; k <= steps; k++) {
          const v = k / steps
          const cur = sampleAt(s0 + (s1 - s0) * v)
          const pLx = prev.x - prev.nx * LANE_HALF_W
          const pLz = prev.z - prev.nz * LANE_HALF_W
          const pRx = prev.x + prev.nx * LANE_HALF_W
          const pRz = prev.z + prev.nz * LANE_HALF_W
          const cLx = cur.x - cur.nx * LANE_HALF_W
          const cLz = cur.z - cur.nz * LANE_HALF_W
          const cRx = cur.x + cur.nx * LANE_HALF_W
          const cRz = cur.z + cur.nz * LANE_HALF_W
          lanePos.push(pLx, LANE_Y, pLz, pRx, LANE_Y, pRz, cLx, LANE_Y, cLz)
          laneUvs.push(0, prevV, 1, prevV, 0, v)
          lanePos.push(pRx, LANE_Y, pRz, cRx, LANE_Y, cRz, cLx, LANE_Y, cLz)
          laneUvs.push(1, prevV, 1, v, 0, v)
          prev = cur
          prevV = v
        }
      }
    }

    for (const [laneIdx, l] of atlas.lanes.entries()) {
      const pts = l.points
      let run: WorldXZ[] = []
      const flushRun = (): void => {
        emitDashedRibbon(run)
        run = []
      }
      for (const p of pts) {
        if (p.sea) run.push(p)
        else flushRun()
      }
      flushRun()
      if (pts.length >= 4) {
        const cA = this.contMap.get(l.a)
        const cB = this.contMap.get(l.b)
        const portKeyA = `${Math.round(pts[0].x * 0.5)},${Math.round(pts[0].z * 0.5)}`
        if (!placedHarbors.has(portKeyA)) {
          placedHarbors.add(portKeyA)
          const ownerA: TileOwner = {
            isTile: true,
            continent: l.a,
            continentName: cA?.name || l.a,
            areaName: `Harbor Pier (${cA?.name || l.a} ↔ ${cB?.name || l.b} sea lane)`,
            mass: cA?.total || 0,
            cities: cA?.cities || 0,
            citedBy: cA?.citedBy || 0,
            shared: Boolean(cA?.shared),
          }
          buildHarborPier(assetCtx, pts[0], pts[Math.min(2, pts.length - 1)], ownerA, 'all')
        }
        const lastIdx = pts.length - 1
        const portKeyB = `${Math.round(pts[lastIdx].x * 0.5)},${Math.round(pts[lastIdx].z * 0.5)}`
        if (!placedHarbors.has(portKeyB)) {
          placedHarbors.add(portKeyB)
          const ownerB: TileOwner = {
            isTile: true,
            continent: l.b,
            continentName: cB?.name || l.b,
            areaName: `Harbor Pier (${cB?.name || l.b} ↔ ${cA?.name || l.a} sea lane)`,
            mass: cB?.total || 0,
            cities: cB?.cities || 0,
            citedBy: cB?.citedBy || 0,
            shared: Boolean(cB?.shared),
          }
          buildHarborPier(assetCtx, pts[lastIdx], pts[Math.max(0, lastIdx - 2)], ownerB, 'all')
        }
        buildSailboatsForLane(assetCtx, l, laneIdx)
      }
    }

    if (lanePos.length) {
      const laneGeo = new THREE.BufferGeometry()
      laneGeo.setAttribute('position', new THREE.Float32BufferAttribute(lanePos, 3))
      laneGeo.setAttribute('uv', new THREE.Float32BufferAttribute(laneUvs, 2))
      const laneMat = new THREE.MeshBasicMaterial({
        color: SCHEMES.day.lane,
        map: this.textures!.laneDash,
        transparent: true,
        opacity: 0.42,
        depthWrite: false,
        side: THREE.DoubleSide,
      })
      const laneMesh = new THREE.Mesh(laneGeo, laneMat)
      laneMesh.renderOrder = 2
      this.worldRoot.add(laneMesh)
      this.seaLaneLines.push(laneMesh)
    }

    this.worldInstances = this.instantiate(this.worldRoot)
  }

  /** Buildings, their signals, open threads' roads, beacons and labels: what threads' states draw, on the standing world. */
  private dress(worldRebuilt: boolean): void {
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

    const fiberById = new Map(atlas.fibers.map(n => [n.id, n]))
    const poured = new Set<string>()
    for (const r of this.roads) {
      if (fiberById.get(r.to)?.state === 'closed') continue
      this.pour(r.body)
      for (const [k, b] of r.bridges) {
        if (poured.has(k)) continue
        poured.add(k)
        this.pour(b.stamp)
      }
    }

    const assetCtx = this.getAssetCtx()
    for (const n of atlas.fibers) this.buildCityStructure(n, siteBuilding(assetCtx, n))

    this.roofs = new Map()
    for (const batch of this.batches.values()) {
      if (!FLAT_ROLES.includes(batch.role) && batch.kind !== 'trunk' && !TREE_ROLES.includes(batch.role)) {
        const geo = this.geos![batch.kind]
        if (!geo.boundingBox) geo.computeBoundingBox()
        const top = geo.boundingBox!.max.y
        for (const item of batch.items) {
          const owner = item.owner
          if (!owner || owner.isTile || owner.isContinent) continue
          this.roofs.set(owner.id, Math.max(this.roofs.get(owner.id) ?? owner.elevation, item.y + item.sy * top))
        }
      }
    }
    this.buildBeacons(atlas.fibers)
    this.dressInstances = this.instantiate(this.dressRoot)
    this.instances = [...this.worldInstances, ...this.dressInstances]

    this.syncLOD()
    this.createLabels()
    this.applyColors(worldRebuilt)
    if (this.pinned) {
      this.refreshPinnedSelection()
    }
  }

  /** The stage's batches as instanced meshes in `group`. */
  private instantiate(group: THREE.Group): THREE.InstancedMesh[] {
    const out: THREE.InstancedMesh[] = []
    for (const batch of this.batches.values()) {
      let material: THREE.Material
      if (batch.role === 'ao') {
        material = new THREE.MeshBasicMaterial({
          color: '#ffffff',
          map: this.textures!.ao,
          transparent: true,
          opacity: 0.72,
          depthWrite: false,
          polygonOffset: true,
          polygonOffsetFactor: -1,
          polygonOffsetUnits: -1,
        })
      } else {
        const rockRole = batch.role === 'rock' || batch.role === 'granite' || batch.role === 'slate'
        const archTexRole = batch.role === 'wall' || batch.role === 'roof' || batch.role === 'active'
        const tex =
          batch.kind === 'hex' || rockRole || archTexRole || batch.role === 'river'
            ? this.textures![rockRole ? 'rock' : batch.role] || null
            : null
        const rough =
          batch.role === 'river'
            ? 0.24
            : batch.role === 'shallow'
              ? 0.3
              : batch.role === 'dome' || batch.role === 'copper' || batch.role === 'metal'
                ? 0.42
                : batch.role === 'snow'
                  ? 0.76
                  : 0.86
        const metal =
          batch.role === 'dome' || batch.role === 'copper' || batch.role === 'metal'
            ? 0.24
            : batch.role === 'river'
              ? 0.1
              : 0
        const stdMat = new THREE.MeshStandardMaterial({
          color: '#ffffff',
          map: tex,
          roughness: rough,
          metalness: metal,
          emissive: '#ffffff',
          emissiveIntensity: batch.glow,
          flatShading:
            batch.kind === 'canopy' ||
            batch.kind === 'conifer' ||
            batch.kind === 'gable' ||
            batch.kind === 'hipCap' ||
            batch.kind === 'hull' ||
            batch.kind === 'sail',
        })
        stdMat.onBeforeCompile = shader => {
          shader.fragmentShader = shader.fragmentShader.replace(
            '#include <emissivemap_fragment>',
            '#include <emissivemap_fragment>\n#if defined(USE_COLOR) || defined(USE_INSTANCING_COLOR)\ntotalEmissiveRadiance *= vColor.rgb;\n#endif',
          )
        }
        if (batch.role === 'smoke') {
          stdMat.transparent = true
          stdMat.opacity = 0.72
          stdMat.depthWrite = false
        }
        material = stdMat
      }
      const m = new THREE.InstancedMesh(this.geos![batch.kind], material, batch.items.length)
      m.castShadow = !FLAT_ROLES.includes(batch.role)
      m.receiveShadow = batch.role !== 'ao'
      m.userData.batch = batch
      batch.items.forEach((item, i) => {
        item.index = i
        item.mesh = m
        this.applyMatrix(item)
        m.setMatrixAt(i, this.dummy.matrix)
      })
      m.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
      group.add(m)
      out.push(m)
    }

    return out
  }

  private matches = (n: PickOwner | null | undefined): boolean => {
    const lens = this.lens
    if (!lens) return true
    if (!n) return false
    if (lens.type === 'shared') return Boolean(n.shared)
    if (lens.type === 'search') {
      if (n.isTile) return lens.contIds.has(n.continent) || (Boolean(n.id) && lens.areaIds.has(n.id!))
      return lens.cityIds.has(n.id) || lens.areaIds.has(n.area) || lens.contIds.has(n.continent)
    }
    if (n.isTile) return false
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

    for (const tm of world ? this.terrainMeshes : []) {
      tm.updateColors(p, bp, this.lens, this.night, this.matches)
    }
    if (world && this.riverWater) {
      this.riverWater.updateColors(p, this.lens, this.night, this.matches)
    }
    for (const line of this.seaLaneLines) {
      const mat = line.material as THREE.MeshBasicMaterial
      mat.color.set(p.lane)
      mat.opacity = this.lens ? 0.08 : this.night ? 0.5 : 0.48
    }
    for (const bl of this.borderLines) {
      const mat = bl.material as THREE.LineBasicMaterial | LineMaterial
      if (bl.userData.country) {
        // Opaque, so the round joints of its segments do not darken where they overlap.
        mat.color.set(this.night ? COUNTRY_BORDER.night : COUNTRY_BORDER.color)
        if (mat.transparent !== Boolean(this.lens)) {
          mat.transparent = Boolean(this.lens)
          mat.needsUpdate = true
        }
        mat.opacity = this.lens ? 0.12 : 1
        continue
      }
      mat.color.set(this.night ? '#9cc2d4' : '#1c3438')
      // The hex seams stay faint beside the country borders.
      const baseOp = bl.userData.tier === 'l0' ? 0.16 : this.night ? 0.035 : 0.07
      mat.opacity = this.lens ? 0.04 : baseOp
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

    for (const m of world ? this.instances : this.dressInstances) {
      const b = m.userData.batch as BatchGroup
      const fallback = b.custom ? new THREE.Color(b.custom) : schemeCols[b.role] || schemeCols.land
      const useBiome = !b.custom && BIOME_ROLES.has(b.role)
      const items = b.items
      for (let i = 0; i < items.length; i++) {
        const item = items[i]
        const src = (useBiome && item.biome && biomeCols[item.biome]?.[b.role]) || fallback
        this.tmpCol.copy(src)
        if (this.lens) {
          if (!item.owner || !this.matches(item.owner)) {
            this.tmpGrey.setScalar(this.tmpCol.r * 0.2126 + this.tmpCol.g * 0.7152 + this.tmpCol.b * 0.0722)
            this.tmpCol.lerp(this.tmpGrey, 0.82).multiplyScalar(dimMul)
          } else if (
            (this.lens.type === 'shared' || this.lens.type === 'search') &&
            item.owner.isTile &&
            TERRAIN_ROLES.has(b.role)
          ) {
            this.tmpCol.lerp(this.tmpShared, sharedMix)
          }
        }
        m.setColorAt(i, this.tmpCol)
      }
      if (m.instanceColor) m.instanceColor.needsUpdate = true
      if (b.role === 'ao') {
        ;(m.material as THREE.MeshBasicMaterial).opacity = this.night ? 0.52 : 0.72
      } else {
        ;(m.material as THREE.MeshStandardMaterial).emissiveIntensity = b.glow * (this.night ? 1.65 : 0.48)
      }
    }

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

    for (const { points, fibers } of this.beacons) {
      const col = points.geometry.getAttribute('color') as THREE.BufferAttribute
      fibers.forEach((f, i) => col.setW(i, !this.lens || this.matches(f) ? 1 : 0.15))
      col.needsUpdate = true
    }
    for (const s of this.signals) {
      const hit = !this.lens || this.matches(s.n)
      const dim = hit ? 1 : 0.06
      const liveCity = !['closed', 'settled'].includes(s.n.state)
      const searchDirect = this.lens?.type === 'search' && this.lens.cityIds.has(s.n.id)
      const reviewLens = this.lens?.type === 'state' && this.lens.value === 'review'
      s.m.visible =
        s.type === 'lens-ring'
          ? Boolean(this.lens) &&
            this.matches(s.n) &&
            (this.lens?.type === 'search' ? searchDirect || liveCity : this.lens?.type !== 'shared' || liveCity)
          : s.type === 'review-glow'
            ? (this.lodTier >= 1 || Boolean(s.n.isOrchestrator)) && dim > 0.1
            : dim > 0.1
      if (s.type === 'review-glow') {
        ;((s.m as THREE.Sprite).material as THREE.SpriteMaterial).opacity =
          (reviewLens ? (this.night ? 0.66 : 0.42) : this.night ? 0.46 : 0.22) * dim
      }
      if (s.type === 'halo') {
        ;((s.m as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity =
          (this.night ? (s.ask ? 0.88 : 0.86) : s.ask ? 0.24 : 0.16) * dim
      }
      if (s.type === 'forge-glow') {
        ;((s.m as THREE.Sprite).material as THREE.SpriteMaterial).opacity = (this.night ? 0.95 : 0.28) * dim
      }
      if (s.type === 'forge-ring') {
        ;((s.m as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = (this.night ? 0.78 : 0.62) * dim
      }
      if (s.type === 'ask-ring') {
        ;((s.m as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = (this.night ? 0.8 : 0.62) * dim
      }
      if (s.type === 'ring') {
        ;((s.m as THREE.Mesh).material as THREE.MeshBasicMaterial).opacity = (this.night ? 0.86 : 0.62) * dim
      }
      if (s.type === 'lantern-glow') {
        ;((s.m as THREE.Sprite).material as THREE.SpriteMaterial).opacity = (this.night ? 0.94 : 0.58) * dim
      }
      if (s.type === 'beam' && s.mesh) {
        const bm = s.mesh.material as THREE.MeshBasicMaterial
        bm.opacity = (this.night ? 0.56 : 0.24) * dim
        bm.blending = this.night ? THREE.AdditiveBlending : THREE.NormalBlending
        bm.needsUpdate = true
      }
    }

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

  /** What framing a selection shows: a continent's land, a district's town (its land when it has none). */
  private boxFor(item: PinSelectionItem): Box | null {
    if (!this.atlas) return null
    if (item.isContinent) return this.boxOf(this.landOf(this.atlas.tiles.filter(t => t.continent === item.id && !t.isthmus)), 12)
    if (item.isTile) {
      const id = item.id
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

  /** The ground point that shows where the selection stands: a thread's roof, a continent's name, a district's pin. */
  private pinGround(): Ground | null {
    const p = this.pinnedPos
    const pinned = this.pinned
    if (!p || !pinned) return null
    if (pinned.isContinent) {
      const l = this.labelEls.find(e => e.kind === 'continent' && e.continent?.id === pinned.id)
      const at = l && (this.view.upp <= NAMES_PRIORITY && l.northP ? l.northP : l.p)
      if (at) return groundOf(at.x, at.y, at.z)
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

  private onSurfaceSettle(): void {
    this.el.dataset.sheet = !this.surface.isOpen ? 'closed' : this.surface.narrow ? this.surface.detent : 'panel'
    // The panel's width moves the chips, which may wrap: cover first, then measure.
    this.syncCover()
    this.measureHud()
  }

  private syncCover(): void {
    this.el.style.setProperty('--cover-right', `${this.surface.cover().right}px`)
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

  /**
   * Name where the map is in the breadcrumb: the selection's place while it is
   * in sight, else the place under the centre of the visible map; at world
   * zoom, the world.
   */
  private syncCrumbs(): void {
    const r = this.visibleRect()
    const world = this.worldView()
    const near = renderTier(this.view.upp) > 0 && (!world || this.view.upp < world.upp * 0.8)
    const g = this.pinGround()
    const at = g && groundToScreen(this.view, this.vp(), g)
    const pinned = near && r && at && at.x >= r.x0 && at.x <= r.x1 && at.y >= r.y0 && at.y <= r.y1 ? this.pinned : null
    const owner = pinned ?? (r && near ? this.hitAt({ x: (r.x0 + r.x1) / 2, y: (r.y0 + r.y1) / 2 }, 1)?.owner : null)
    const targets: PinSelectionItem[] = []
    if (owner) {
      const cont = this.continentSelection(owner.isContinent ? owner.id : owner.continent)
      if (cont) targets.push(cont)
      if (pinned ? !pinned.isContinent : this.view.upp <= NAMES_ALL) {
        const district = this.districtSelection(owner.isTile ? owner.id : owner.isContinent ? undefined : owner.area)
        // A continent's seat area is the continent itself, not a separate district crumb.
        if (district && district.id !== cont?.id) targets.push(district)
      }
    }
    this.crumbTargets = targets
    this.hud.setCrumbs(targets.map(t => (t.isTile ? t.areaName : t.name)))
  }

  /** The camera came to rest: name the place, and remember the view for coming back. */
  private onSettle(): void {
    this.syncCrumbs()
    this.saveView()
  }

  private continentSelection(id: string | undefined): ContinentSelection | null {
    const cont = id ? this.contMap.get(id) : undefined
    return cont ? { ...cont, isContinent: true } : null
  }

  private districtSelection(areaId: string | undefined): TileOwner | null {
    if (!this.atlas || !areaId) return null
    for (const c of this.atlas.continents) {
      const a = c.areas.find(x => x.id === areaId)
      if (!a) continue
      return {
        isTile: true,
        level: 2,
        id: a.id,
        continent: c.id,
        continentName: c.name,
        areaName: a.name,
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
    return `thread:${item.uid || item.id}`
  }

  private itemForKey(key: string): PinSelectionItem | null {
    if (!this.atlas) return null
    const [kind, ...rest] = key.split(':')
    const id = rest.join(':')
    if (kind === 'continent') return this.continentSelection(id)
    if (kind === 'district') return this.districtSelection(id)
    return this.atlas.fibers.find(f => f.uid === id || f.id === id) ?? null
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
        }),
      )
    } catch {
      // Storage refused (private mode, quota): coming back starts from the world.
    }
  }

  /** Come back to the view, selection and lens this tab left; false when there is none. */
  private restoreView(): boolean {
    let saved: { cx: number; cz: number; upp: number; selection: string | null; lens: LensState | null } | null = null
    try {
      saved = JSON.parse(sessionStorage.getItem(VIEW_KEY) || 'null')
    } catch {
      saved = null
    }
    if (!saved || !Number.isFinite(saved.cx) || !Number.isFinite(saved.cz) || !(saved.upp > 0)) return false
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
    this.labelEls = []
    this.placedLabels = []
    this.labelsGen++
    if (!this.atlas) return

    for (const c of [...this.atlas.continents].sort((a, b) => b.total - a.total)) {
      const isIslet = c.total < 50
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'continent-label' + (c.shared ? ' shared' : '') + (isIslet ? ' islet' : '')
      if (c.shared) {
        const mark = document.createElement('span')
        mark.className = 'shared-mark'
        mark.textContent = '◈'
        b.append(mark)
      }
      b.append(c.name)
      const ask = c.fibers.filter(f => f.state === 'ask').length
      const review = c.fibers.filter(f => f.state === 'review').length
      if (ask > 0) {
        const askBadge = document.createElement('em')
        askBadge.className = 'badge-ask'
        askBadge.textContent = String(ask)
        b.append(askBadge)
      }
      if (review > 0) {
        const reviewBadge = document.createElement('em')
        reviewBadge.className = 'badge-review'
        reviewBadge.textContent = `◇ ${review}`
        b.append(reviewBadge)
      }
      const statParts = [`${formatCount(c.total)} fibers`]
      if (c.cities) statParts.push(`${c.cities} threads`)
      if (ask) statParts.push(`${ask} asking`)
      if (review) statParts.push(`${review} in review`)
      if (c.shared) statParts.push('Shared')
      b.setAttribute('aria-label', `${c.name}: ${statParts.join(', ')}`)

      const coreTiles = this.atlas.tiles.filter(t => t.continent === c.id && !t.isthmus)
      const cx = coreTiles.length ? coreTiles.reduce((acc, t) => acc + t.x, 0) / coreTiles.length : c.x
      const cz = coreTiles.length ? coreTiles.reduce((acc, t) => acc + t.z, 0) / coreTiles.length : c.z
      const minZ = coreTiles.length ? Math.min(...coreTiles.map(t => t.z)) : cz - c.rc
      const cy = Math.min(1.2, c.peak * 0.45 + 0.6)
      const worldZ = isIslet ? cz - (cz - minZ) * 0.18 : cz - (cz - minZ) * 0.45
      const northTiles = coreTiles.filter(t => t.z <= minZ + Math.max(2.5, (cz - minZ) * 0.32))
      const northAvgX = northTiles.length ? northTiles.reduce((acc, t) => acc + t.x, 0) / northTiles.length : cx
      const northX = cx * 0.65 + northAvgX * 0.35
      const northZ = minZ + Math.min(0.5, (cz - minZ) * 0.05)
      this.addLabel({
        kind: 'continent',
        isIslet,
        el: b,
        p: new THREE.Vector3(cx, cy, worldZ),
        northP: new THREE.Vector3(northX, cy, northZ),
        continent: c,
        sizes: [],
      })
    }

    // Countries, largest first: placement keeps the first of two that overlap.
    const countries = this.atlas.continents
      .flatMap(c => c.areas.filter(a => a.cells > 0).map(a => ({ a, c })))
      .sort((x, y) => y.a.extent - x.a.extent || (x.a.id < y.a.id ? -1 : 1))
    for (const { a, c } of countries) {
      const b = document.createElement('button')
      b.type = 'button'
      b.className = 'area-label' + (c.shared || a.shared ? ' shared' : '')
      b.replaceChildren(...[...a.name].map(ch => Object.assign(document.createElement('span'), { textContent: ch === ' ' ? '\u00a0' : ch })))
      b.setAttribute('aria-label', `${a.name}, ${c.name}: ${formatCount(a.mass)} fibers`)
      const ay = this.terrainSampler ? Math.max(0.2, this.terrainSampler.sampleHeight(a.x, a.z)) : visH(a.elevation || 0.6)
      this.addLabel({ kind: 'area', el: b, p: new THREE.Vector3(a.x, ay + 0.1, a.z), area: a, continent: c, sizes: [] })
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
  }

  /** Measure labels afresh: their width limits follow the viewport, and their fonts arrive late. */
  private forgetLabelSizes(): void {
    for (const l of this.labelEls) l.sizes = []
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
      const d = this.districtSelection(l.area?.id)
      if (d) this.select(d, 'fit')
    } else if (l.node) {
      this.select(l.node, 'ensure')
    }
  }

  /** Which labels show at this zoom: the selection's always, else by band (section 4 of the design). */
  private labelWanted(l: LabelEntry, selected: boolean, town: ReadonlySet<string>): boolean {
    if (selected) return true
    // A district's threads are what selecting it is for.
    if (l.node && town.has(l.node.id) && this.matches(l.node)) return true
    const upp = this.view.upp
    const lens = this.lens
    if (l.kind === 'continent') return upp > NAMES_ALL
    if (l.kind === 'area' && l.area) {
      if (lens?.type === 'search' && lens.areaIds.has(l.area.id)) return true
      if (upp > TIER0) return false
      if (lens?.type === 'shared' && !(l.continent?.shared || l.area.shared)) return false
      // A country is named while it spans between COUNTRY_NAMED px and the view's width.
      const across = l.area.extent / upp
      return across >= COUNTRY_NAMED && across <= this.vp().w
    }
    const n = l.node
    if (!n) return false
    if (lens?.type === 'search' && lens.cityIds.has(n.id) && lens.cityIds.size <= 18) return true
    if (!this.matches(n)) return false
    if (upp <= NAMES_ALL) return true
    return upp <= NAMES_PRIORITY && (n.state === 'ask' || n.state === 'review')
  }

  /** Placement order: the selection, what needs a human, what is working, then places, then the resting. */
  private labelRank(l: LabelEntry, selected: boolean): number {
    if (selected) return 0
    if (l.kind === 'continent') return 5
    if (l.kind === 'area') return 6
    const n = l.node!
    return n.state === 'ask' ? 1 : n.state === 'review' ? 2 : n.state === 'working' ? 3 : n.isOrchestrator ? 4 : 7
  }

  private positionLabels(): void {
    if (!this.camera) return
    const { width, height } = this.viewportSize()
    const bounds = this.visibleRect() ?? { x0: 0, y0: 0, x1: 0, y1: 0 }
    const root = this.el.getBoundingClientRect()
    const pad = 8
    const occupied: Rect[] = []
    for (const el of [this.searchOpen ? this.searchModal : null, this.hud.menuOpen ? this.hud.top.querySelector('.map-menu') : null]) {
      const r = el?.getBoundingClientRect()
      if (r && r.width > 0) occupied.push({ x0: r.left - root.left, y0: r.top - root.top, x1: r.right - root.left, y1: r.bottom - root.top })
    }
    const pinnedKey = this.pinned ? this.selectionKey(this.pinned) : ''
    const isSelected = (l: LabelEntry): boolean =>
      Boolean(pinnedKey) &&
      ((l.kind === 'continent' && pinnedKey === `continent:${l.continent?.id}`) ||
        (l.kind === 'area' && pinnedKey === `district:${l.area?.id}`) ||
        (l.kind === 'node' && pinnedKey === `thread:${l.node?.uid || l.node?.id}`))
    const zoomedIn = this.view.upp <= NAMES_PRIORITY
    const district = this.pinned?.isTile && this.pinned.id && this.atlas ? findDistrict(this.atlas, this.pinned.id) : null
    const town = new Set(district && this.atlas ? threadsIn(this.atlas, district.area).map(c => c.id) : [])
    const offsets: Record<LabelEntry['kind'], ReadonlyArray<[number, number]>> = {
      continent: [[0, 0], [0, -16], [0, 16], [-30, -10], [30, -10], [-30, 10], [30, 10], [0, -34], [0, 34], [-60, 0], [60, 0]],
      area: [[0, 0], [0, -18], [0, 18], [-30, -12], [30, -12], [-30, 12], [30, 12], [-46, 0], [46, 0], [0, -34], [0, 34]],
      // A positive dy hangs a thread's label below its roof, its caret pointing up.
      node: [[0, -4], [0, -22], [-32, -12], [32, -12], [0, -36], [-46, -22], [46, -22], [0, 6], [-32, 6], [32, 6]],
    }

    const order = this.labelEls
      .map(l => ({ l, sel: isSelected(l) }))
      .map(x => ({ ...x, want: this.labelWanted(x.l, x.sel, town), rank: this.labelRank(x.l, x.sel) }))
      .sort((a, b) => a.rank - b.rank)
    this.placedLabels = []
    if (!this.visibleRect()) {
      for (const { l } of order) l.el.style.display = 'none'
      return
    }
    const slotOf = (l: LabelEntry): 0 | 1 => (l.kind === 'continent' && zoomedIn ? 1 : 0)
    // Batch DOM writes before measuring unmeasured labels so layout flushes at most once.
    const toMeasure: Array<{ l: LabelEntry; slot: 0 | 1 }> = []
    for (const { l, sel, want } of order) {
      if (l.kind === 'continent') l.el.classList.toggle('zoomed-in', zoomedIn)
      l.el.classList.toggle('selected', sel)
      l.el.tabIndex = -1
      const slot = slotOf(l)
      if (want && !l.sizes[slot]) {
        if (l.kind === 'area') spreadLetters(l.el, COUNTRY_SPREAD[0])
        l.el.style.display = ''
        toMeasure.push({ l, slot })
      } else {
        l.el.style.display = 'none'
      }
    }
    for (const { l, slot } of toMeasure) l.sizes[slot] = [l.el.offsetWidth, l.el.offsetHeight]

    for (const { l, want } of order) {
      if (!want) continue
      const anchor = l.kind === 'continent' && zoomedIn && l.northP ? l.northP : l.p
      const v = anchor.clone().project(this.camera)
      if (v.z <= -1 || v.z >= 1) {
        l.el.style.display = 'none'
        continue
      }
      const x0 = (v.x * 0.5 + 0.5) * width
      const y0 = (-v.y * 0.5 + 0.5) * height
      let [w, h] = l.sizes[slotOf(l)]!
      let spread = COUNTRY_SPREAD[0] as number
      if (l.kind === 'area' && l.area) {
        // A country's name spreads its letters across half its land.
        const gaps = Math.max(0, l.el.childElementCount - 1)
        const [lo, hi] = COUNTRY_SPREAD
        if (gaps > 0) {
          spread = Math.min(hi, Math.max(lo, lo + ((0.5 * l.area.extent) / this.view.upp - w) / gaps))
          w += gaps * (spread - lo)
        }
      }
      // A word's width of clear ground either side, so two names never read as one.
      const room = l.kind === 'area' ? 2 * COUNTRY_SPREAD[1] : 0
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
        const y = l.kind === 'node' && dy > 0 ? y0 + dy + h : y0 + dy
        const rect = { x0: x - w / 2, y0: y - h, x1: x + w / 2, y1: y }
        if (rect.x0 < bounds.x0 + 4 || rect.x1 > bounds.x1 - 4 || rect.y0 < bounds.y0 + 4 || rect.y1 > bounds.y1 - 4) continue
        if (occupied.some(r => rect.x0 - room < r.x1 + pad && rect.x1 + room + pad > r.x0 && rect.y0 < r.y1 + pad && rect.y1 + pad > r.y0)) continue
        placed = rect
        at = [dx, dy]
        break
      }
      if (!placed) {
        l.el.style.display = 'none'
        continue
      }
      occupied.push({ ...placed, x0: placed.x0 - room, x1: placed.x1 + room })
      this.placedLabels.push({ rect: { x: placed.x0, y: placed.y0, w, h }, item: l })
      if (l.kind === 'area') spreadLetters(l.el, spread)
      l.el.style.display = ''
      l.el.tabIndex = 0
      l.el.style.left = `${(placed.x0 + placed.x1) / 2}px`
      l.el.style.top = `${placed.y1}px`
      if (l.kind === 'node') {
        l.el.style.setProperty('--tail-x', `${Math.round(Math.max(11, Math.min(w - 11, w / 2 - at[0])))}px`)
        l.el.classList.toggle('tail-up', at[1] > 0)
      }
    }
  }

  private updateSearch(raw: string): void {
    if (!this.atlas) return
    const q = raw.trim()
    const found = searchAtlas(this.atlas, q)
    this.searchResults = found.results
    this.searchIndex = 0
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
    this.drawerTab = 'thread'
    if (this.pinGroup) this.pinGroup.visible = false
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

  /** Go where a row, a crumb or a search result points: select a place or thread, or read a plain fiber. */
  private goTarget(target: Target, how: 'fit' | 'ensure' | 'search' = 'fit'): void {
    if (target.kind === 'fiber') {
      this.openNote(target, how)
      return
    }
    const item =
      target.kind === 'thread' ? this.cityFor(target.id) : target.kind === 'district' ? this.districtSelection(target.id) : this.continentSelection(target.id)
    if (item) this.select(item, target.kind === 'thread' && how === 'fit' ? 'ensure' : how)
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

  /** Leave the map for a thread's page, or show it in Rex. */
  private openThread(city: PlacedCity): void {
    const host = city.origin || city.host
    if (!city.uid || !host) return
    this.saveView()
    if (this.opts.route.inRex) this.showToast(`Opening in Rex · ${city.name}`)
    openFiber({ base: this.opts.base, route: this.opts.route, navigate: this.opts.navigate, say: text => this.showToast(text) }, { uid: city.uid, host }, city.name, 'map')
  }

  private readonly selectionHandlers: SelectionHandlers = {
    row: row => {
      if (row.target.kind === 'thread' && this.surface.narrow) {
        const city = this.cityFor(row.target.id)
        if (city) this.openThread(city)
        return
      }
      this.goTarget(row.target)
    },
    select: target => this.goTarget(target),
    action: action => {
      const city = this.pinned && !this.pinned.isTile && !this.pinned.isContinent ? (this.pinned as PlacedCity) : null
      if (action.kind === 'back' && action.target) this.goTarget(action.target)
      else if (action.kind === 'open' && city) this.openThread(city)
      else if (city && action.kind === 'temper') void this.runVerdict(city, 'tempered')
      else if (city && action.kind === 'discard') this.pressDiscard(city)
    },
  }

  /** Draw the selection, or the plain fiber read over it, into the sheet or panel. */
  private renderSelection(): void {
    if (!this.atlas || !this.pinned) return
    const view = this.note
      ? fiberView(this.note, this.atlas)
      : selectionView(this.pinned, this.atlas, {
          href: f => this.fiberLink(f),
          inRex: this.opts.route.inRex,
          pending: this.pendingVerdicts,
          armed: this.armedDiscard?.key,
        })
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
    const narrow = this.surface.narrow
    if (!view.thread || narrow) {
      this.rdBody.replaceChildren(renderSections(view, this.selectionHandlers, narrow))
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

  /** A plain fiber's body, read from the daemon serving the map. */
  private noteEl(fiber: Extract<Target, { kind: 'fiber' }>): HTMLElement {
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
        const text = entry.fiber.body?.trim() || entry.fiber.outcome?.trim() || ''
        if (text) prose.innerHTML = renderMarkdown(text)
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
  ): { item: PinSelectionItem; pos: { x: number; y: number; z: number } } | null {
    if (!this.atlas) return null
    if (item.isContinent) {
      const cont = this.atlas.continents.find(c => c.id === item.id)
      if (!cont) return null
      const fresh: ContinentSelection = { ...cont, isContinent: true }
      const y = this.terrainSampler ? this.terrainSampler.sampleHeight(cont.x, cont.z) : 0.5
      return { item: fresh, pos: { x: cont.x, y, z: cont.z } }
    }
    if (item.isTile) {
      const cont = this.contMap.get(item.continent)
      if (item.id) {
        let area: PlacedArea | undefined
        for (const c of this.atlas.continents) {
          area = c.areas.find(a => a.id === item.id)
          if (area) break
        }
        if (!area) return null
        const fresh: TileOwner = {
          ...item,
          continentName: cont?.name || item.continentName,
          mass: area.mass,
          cities: area.cities,
          citedBy: area.citedBy || item.citedBy,
          shared: Boolean(cont?.shared || area.shared),
          sampleFibers: area.sampleFibers || item.sampleFibers,
        }
        const px = this.pinnedPos?.x ?? area.x
        const pz = this.pinnedPos?.z ?? area.z
        const py = this.terrainSampler ? this.terrainSampler.sampleHeight(px, pz) : (this.pinnedPos?.y ?? 0.4)
        return { item: fresh, pos: { x: px, y: py, z: pz } }
      }
      if (!cont) return null
      const fresh: TileOwner = {
        ...item,
        continentName: cont.name,
        shared: Boolean(cont.shared),
      }
      const px = this.pinnedPos?.x ?? cont.x
      const pz = this.pinnedPos?.z ?? cont.z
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

  private refreshPinnedSelection(): void {
    if (!this.pinned) return
    const resolved = this.resolvePinnedItem(this.pinned)
    if (!resolved) {
      this.clearPin()
      return
    }
    this.pinned = resolved.item
    this.pinnedPos = resolved.pos
    if (this.pinGroup) {
      this.pinGroup.position.set(resolved.pos.x, Math.max(SEA_Y + 0.08, resolved.pos.y) + 0.085 * PROP, resolved.pos.z)
      this.pinGroup.visible = true
    }
    this.renderSelection()
  }

  private pinSelection(item: PinSelectionItem | null, worldPos: { x?: number; y?: number; z?: number } | null = null): void {
    if (!item) {
      this.clearPin()
      return
    }
    this.pinned = item
    this.note = null
    this.drawerTab = 'thread'
    const px = worldPos?.x ?? item.x ?? 0
    const pz = worldPos?.z ?? item.z ?? 0
    const py =
      worldPos?.y ??
      ('elevation' in item ? item.elevation : undefined) ??
      (this.terrainSampler ? this.terrainSampler.sampleHeight(px, pz) : 0.18)
    this.pinnedPos = { x: px, y: py, z: pz }
    if (this.pinGroup) {
      this.pinGroup.position.set(px, Math.max(SEA_Y + 0.08, py) + 0.085 * PROP, pz)
      this.pinGroup.visible = true
    }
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

  /** What the scene shows at map point `p`, its terrain answering at render tier `lod`. */
  private hitAt(p: Point, lod: number): { owner: PickOwner; point: THREE.Vector3 } | null {
    if (!this.camera) return null
    const { w, h } = this.vp()
    this.pointer.set((p.x / w) * 2 - 1, 1 - (p.y / h) * 2)
    this.ray.setFromCamera(this.pointer, this.camera)
    let tileHit: { owner: PickOwner; point: THREE.Vector3 } | null = null
    for (const hit of this.ray.intersectObjects(this.pickables, false)) {
      let n: PickOwner | null = null
      if (hit.object.userData.isTerrainMesh || hit.object.userData.isRiverMesh) {
        const fn = hit.object.userData.ownerForHit as ((hit: THREE.Intersection, lod: number) => PickOwner | null) | undefined
        n = fn ? fn(hit, lod) : null
      } else if (hit.object.userData.batch && hit.instanceId !== undefined) {
        const batch = hit.object.userData.batch as BatchGroup
        n = batch.items[hit.instanceId]?.owner || null
      }
      if (!n) continue
      if (!n.isTile) return { owner: n, point: hit.point }
      if (!tileHit) tileHit = { owner: n, point: hit.point }
    }
    return tileHit
  }

  /** Town buildings on screen, for the picker: each one's middle, and how far it reaches. */
  private cityPoints(): CityPoint<PlacedCity>[] {
    if (!this.atlas || !this.camera) return []
    const { w, h } = this.vp()
    const v = new THREE.Vector3()
    const out: CityPoint<PlacedCity>[] = []
    for (const n of this.atlas.fibers) {
      const r = (FOOTPRINT[buildingForm(n)] * PROP) / this.view.upp
      v.set(n.x, (n.elevation + this.roofOf(n)) / 2, n.z).project(this.camera)
      if (v.z < -1 || v.z > 1) continue
      out.push({ p: { x: ((v.x + 1) / 2) * w, y: ((1 - v.y) / 2) * h }, r, item: n })
    }
    return out
  }

  /** What a press at `p` lands on: a label, a town, the land (a continent at world zoom, else the country under it, or the continent where it is the seat's), or the sea. */
  private pickTarget(
    p: Point,
    kind: PointerKind,
  ): { label: LabelEntry } | { item: PinSelectionItem; how: 'ensure'; at?: { x: number; y: number; z: number } } | null {
    const tier = renderTier(this.view.upp)
    const picked = pickAt<LabelEntry | PlacedCity>(p, kind, this.placedLabels, this.cityPoints(), tier)
    if (picked && 'kind' in picked && 'el' in picked) return { label: picked }
    if (picked) return { item: picked as PlacedCity, how: 'ensure' }
    const res = this.hitAt(p, tier === 0 ? 0 : 1)
    if (!res) return null
    const at = { x: res.point.x, y: res.point.y, z: res.point.z }
    if (!res.owner.isTile && tier > 0) return { item: res.owner, how: 'ensure' }
    // Roads, bridges and piers belong to no country: they mean their continent.
    const item = (tier > 0 && res.owner.id !== res.owner.continent && this.districtSelection(res.owner.id)) || this.continentSelection(res.owner.continent)
    return item ? { item, how: 'ensure', at } : null
  }

  /** A tap on the map: a label, a town, the land under it, or the sea. */
  private onTap(p: Point, kind: PointerKind): void {
    const dismiss = this.hud.menuOpen || this.searchOpen || (this.surface.narrow && this.surface.detent === 'full')
    if (dismiss) {
      // A tap that only put something away is no first half of a double-tap.
      this.gesture = { ...this.gesture, lastTap: null }
      if (this.hud.menuOpen) this.hud.setMenu(false, false)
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
    } else if (item.isTile) {
      title.textContent = `${item.continentName} › ${item.areaName}`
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

  private readonly onDocumentClick = (e: MouseEvent): void => {
    if (this.hud.menuOpen && !this.hud.containsMenu(e.target as Node)) this.hud.setMenu(false, false)
  }

  private readonly onWindowKeydown = (e: KeyboardEvent): void => {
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
        this.hud.setMenu(false, false)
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
    } else if (e.key === 't' || e.key === 'T') {
      e.preventDefault()
      this.hud.setMenu(!this.hud.terrainOpen, true)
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
      const mergedOrigins = merged.origins ? { ...(this.bundle.origins || {}), ...merged.origins } : this.bundle.origins
      this.bundle = {
        ...this.bundle,
        origins: mergedOrigins,
        cities: merged.cities,
      }
      this.syncHosts()
      if (merged.changed) {
        this.assemble()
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
    if (this.rafId !== null || this.disposed || !this.renderer || document.visibilityState !== 'visible') return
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

  /**
   * Draws a frame when the scene changed or the camera moves, and at the
   * ambient rate while something that moves on its own is on screen. Returns
   * whether frames are still wanted.
   */
  private frame(now: number): boolean {
    if (!this.renderer || !this.scene || !this.camera || !this.pixelRT || !this.postScene || !this.postCam || !this.sun || !this.textures) {
      return false
    }
    this.dispatch({ type: 'tick', t: now })
    if (this.flight) {
      const f = this.flight
      const e = ease((now - f.t0) / FLIGHT_MS)
      this.applyView(tween(f.from, f.to, e))
      if (e >= 1) this.flight = null
    }
    const moving = busy(this.gesture) || this.flight !== null || this.surface.dragging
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
    if (renderTier(this.view.upp) !== this.lodTier) this.syncLOD()
    this.syncRenderTarget(this.span)
    this.syncBeacons()

    if (this.countryBorders) {
      this.countryBorders.material.resolution.set(width, height)
      this.countryBorders.material.linewidth = countryBorderWidth(this.view.upp)
    }
    this.camera.left = (-this.view.upp * width) / 2
    this.camera.right = (this.view.upp * width) / 2
    this.camera.top = this.span / 2
    this.camera.bottom = -this.span / 2
    this.renderCenter.set(this.view.cx, 0, this.view.cz)

    this.camera.position.copy(this.renderCenter).addScaledVector(this.direction, 220)
    this.camera.lookAt(this.renderCenter)
    this.camera.updateProjectionMatrix()
    this.camera.updateMatrixWorld()
    if (settling) {
      this.settledKey = this.el.dataset.view ?? ''
      this.onSettle()
    }

    // The sun's square must hold the ground's whole view, corners included, at any heading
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

    for (const s of this.signals) {
      if (s.type === 'beam') s.m.rotation.y = t * 0.52 + hash(s.n.id) * 6
      if (s.type === 'ring' || s.type === 'ask-ring') {
        const scale = 1 + Math.sin(t * 2.3) * 0.1
        s.m.scale.setScalar(scale)
      }
      if (s.type === 'lantern-glow') {
        const scale = 1.45 * (1 + Math.sin(t * 2.3 + hash(s.n.id) * 6) * 0.07)
        s.m.scale.set(scale, scale, 1)
      }
    }

    if (this.pinGroup && this.pinGroup.visible) {
      const pulse = 1 + Math.sin(t * 3.8) * 0.1
      const inner = this.pinGroup.userData.inner as THREE.Mesh
      const outer = this.pinGroup.userData.outer as THREE.Mesh
      inner.scale.setScalar(pulse)
      outer.scale.setScalar(1 + Math.sin(t * 3.8 - 0.7) * 0.18)
      ;(outer.material as THREE.MeshBasicMaterial).opacity = 0.32 + 0.26 * (0.5 + 0.5 * Math.sin(t * 3.8))
    }

    const labelsKey = [
      this.el.dataset.view,
      width,
      height,
      this.labelsGen,
      lensKey(this.lens),
      this.pinned ? this.selectionKey(this.pinned) : '',
      this.searchOpen,
      this.hud.menuOpen,
      this.hud.terrainOpen,
      this.el.dataset.sheet,
      this.surface.cover().bottom,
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
    if (fresh && !moving) this.ambient = this.ambientOnScreen()
    return true
  }

  /** Whether anything that moves on its own is on screen: a boat, smoke, a lighthouse's beam or rings, the pin. Water lies calm at rest and flows whenever a frame draws. */
  private ambientOnScreen(): boolean {
    const vp = this.vp()
    const on = (x: number, y: number, z: number): boolean => {
      const p = groundToScreen(this.view, vp, groundOf(x, y, z))
      return p.x >= 0 && p.x <= vp.w && p.y >= 0 && p.y <= vp.h
    }
    if (this.pinGroup?.visible && on(this.pinGroup.position.x, this.pinGroup.position.y, this.pinGroup.position.z)) return true
    for (const b of this.boats) if (b.hull.mesh?.visible && b.pts.some(p => on(p.x, b.y0, p.z))) return true
    for (const s of this.smokes) if (s.item.mesh?.visible && on(s.baseX, s.base, s.item.z)) return true
    for (const s of this.signals) {
      if (AMBIENT_SIGNALS.has(s.type) && s.m.visible && on(s.n.x, s.n.elevation, s.n.z)) return true
    }
    return false
  }
}
