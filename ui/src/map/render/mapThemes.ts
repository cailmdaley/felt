import * as THREE from 'three'
import { hash } from '../layout.js'
import { TIER0 } from '../camera.js'
import type {
  BiomeId,
  BiomePalette,
  GeometryKind,
  PlacedArea,
  PlacedCity,
  PlacedContinent,
  PlacedPlainFiber,
  PlacedRegion,
  SchemePalette,
} from '../types.js'
import type { InstanceChunk, MergedInstanceItem } from '../lod.js'

export type ContinentSizeTier = 'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl'
export const CONTINENT_SIZE_TIERS: readonly ContinentSizeTier[] = ['xs', 'sm', 'md', 'lg', 'xl', '2xl']

/**
 * Pick a continent's label size tier from its on-screen land extent (`√(land area)` in CSS px).
 * At world zoom (`upp > TIER0`), cap at `xl` (21px, or `lg` 18px on narrow screens) so large
 * continents sit modestly on their land while smaller ones step down to `xs` (12px); closer in,
 * allow `2xl` (34px on desktop, `lg` 18px on narrow screens) as a continent fills the viewport.
 */
export function continentSizeTier(extPx: number, upp: number, narrow: boolean): number {
  const maxTier = narrow ? 3 : upp > TIER0 ? 4 : 5
  let tier = extPx >= 420 ? 5 : extPx >= 210 ? 4 : extPx >= 155 ? 3 : extPx >= 105 ? 2 : extPx >= 60 ? 1 : 0
  if (narrow && upp <= TIER0 && extPx >= 240) tier = 3
  return Math.min(tier, maxTier)
}

/** Sets a region name's letters (one span each) `px` further apart than their tracking. */
export const spreadLetters = (el: HTMLElement, px: number): void => {
  el.style.gap = `${px.toFixed(1)}px`
}

export const spreadAreaWords = (el: HTMLElement, words: readonly HTMLSpanElement[], px: number): void => {
  const g = `${px.toFixed(1)}px`
  for (const w of words) w.style.gap = g
  el.style.columnGap = `${(6 + px * 1.6).toFixed(1)}px`
}

export const EMPTY_STRING_SET: ReadonlySet<string> = new Set()

/** Foliage and trunks: a tree in a building's garden is not its roof. */
export const TREE_ROLES = ['leaf', 'spruce', 'valley', 'canopyLight', 'meadow']

/** The fields of a thread that polls and verdicts change, none of which the world is built from. */
export const LIVE_FIELDS = [
  'state',
  'status',
  'column',
  'turn',
  'horizon',
  'tempered',
  'host',
  'origin',
  'outcome',
  'rexSession',
  'live',
  'askText',
  'askAt',
  'phase',
  'phaseSince',
  'projectDir',
] as const

export function isNightHour(hour: number): boolean {
  return hour < 7 || hour >= 18
}

export const TERRAIN_ROLES = new Set([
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

export const BIOME_ROLES = new Set([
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

export const SCHEMES: Record<'day' | 'night', SchemePalette> = {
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

export const BIOMES: Record<'day' | 'night', Record<BiomeId, BiomePalette>> = {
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

export function makeCanopyGeometry(): THREE.BufferGeometry {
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

export function makeGableGeometry(): THREE.BufferGeometry {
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

export function makeHipCapGeometry(): THREE.BufferGeometry {
  const geo = new THREE.ConeGeometry(Math.SQRT1_2, 1, 4)
  geo.rotateY(Math.PI / 4)
  geo.computeVertexNormals()
  return geo
}

export function makeHullGeometry(): THREE.BufferGeometry {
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

export function makeSailGeometry(): THREE.BufferGeometry {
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

export function visH(rawH: number): number {
  const scaled = Math.max(0.15, Math.min(1.05, rawH * 0.38 + 0.06))
  return Math.round(scaled / 0.085) * 0.085
}

export interface CompactedPart {
  items: MergedInstanceItem[]
  chunks: InstanceChunk[]
  masterMatrices: Float32Array
  masterColors: Float32Array
  masterGlows?: Float32Array
  lastMask: Uint8Array
}

export interface CompactedBatchMesh {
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

export interface LabelEntry {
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
