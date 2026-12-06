// GPU terrain cover shader injected via `onBeforeCompile` into the terrain
// MeshStandardMaterial:
//   - screen-space derivative crag faceting over indexed smooth normals
//   - zero-cost day/night switch via `uNight` between static day & night base colors
//   - procedural land-cover patterns for all 7 country families, county variants,
//     and continuous recency wetness (applied per world build, outside every cache key)
//     from one 256^2 tiling noise texture (3 samples/frag with explicit gradients)
//   - altitude belts (foothill conifer skirt, alpine granite/slate rock strata, summit snow)
//   - zero-vertex-recolour lens dimming & shared/search highlight via `uRegionLens`
//   - analytical sub-texel anti-aliased borders at 3 depths (country, county, estate)
//   - uniform-driven continuous near/far terrain geomorph via `aFarY` + `uLodMorph`
//   - per-region texture-encoded lineage-on-selection highlight (arbitrary depth in `uRegionLens.g`)
//   - uniform-driven thin gold L3 hex outline around a selected fiber (`uSelectedHex`)

import * as THREE from 'three'
import { TIER0, TIER2 } from './camera.js'
import {
  COVER_MAX_BORDER_DIST,
  COVER_MAX_HUE_SHIFT,
  COVER_REGION_TEX_WIDTH,
  type CoverMapData,
  type CoverRegionEntry,
} from './coverMap.js'
import { SEA_Y } from './geomorphology.js'
import { RADIUS } from './layout.js'
import { REGION_UPP, terrainLodMorph } from './lod.js'
import { COVER_PALETTE, SUMMIT_LOOK, glslVec3 } from './lookTuning.js'
import type { LensState, PickOwner, TileOwner } from './types.js'

export const COUNTRY_BORDER = { color: '#4a3624', night: '#d9c69c' } as const
export const COUNTY_BORDER = { color: '#5c4632', night: '#c4b28a' } as const
export const ESTATE_BORDER = { color: '#634f3b', night: '#a89979' } as const
export const SELECTED_HEX_COLOR = '#ffe484'

const L3_RADIUS = RADIUS * 0.5
const L3_APOTHEM = Math.sqrt(3) * 0.5 * L3_RADIUS
const L3_HALF_SIDE = 0.5 * L3_RADIUS

/**
 * Resolve sub-texel region id from a 2x2 cover-map neighborhood by picking the
 * candidate id with the highest bilinearly weighted signed border score.
 * Matches `coverPickBest` in the cover fragment shader identically.
 */
export function selectCoverRegion(
  id00: number,
  id10: number,
  id01: number,
  id11: number,
  b00: number,
  b10: number,
  b01: number,
  b11: number,
  tfx: number,
  tfy: number,
): number {
  if (id00 === id10 && id00 === id01 && id00 === id11) return id00
  const w00 = (1 - tfx) * (1 - tfy) * b00
  const w10 = tfx * (1 - tfy) * b10
  const w01 = (1 - tfx) * tfy * b01
  const w11 = tfx * tfy * b11
  const sc00 = w00 + (id10 === id00 ? w10 : 0) + (id01 === id00 ? w01 : 0) + (id11 === id00 ? w11 : 0)
  const sc10 = (id00 === id10 ? w00 : 0) + w10 + (id01 === id10 ? w01 : 0) + (id11 === id10 ? w11 : 0)
  const sc01 = (id00 === id01 ? w00 : 0) + (id10 === id01 ? w10 : 0) + w01 + (id11 === id01 ? w11 : 0)
  const sc11 = (id00 === id11 ? w00 : 0) + (id10 === id11 ? w10 : 0) + (id01 === id11 ? w01 : 0) + w11
  let bestId = id00
  let bestSc = sc00
  if (sc10 > bestSc) {
    bestSc = sc10
    bestId = id10
  }
  if (sc01 > bestSc) {
    bestSc = sc01
    bestId = id01
  }
  if (sc11 > bestSc) bestId = id11
  return bestId
}

/**
 * Evaluate the cover shader's stroke alpha from a 2x2 signed-distance cell and
 * screen-space world-XZ derivatives (`dXzDx`, `dXzDy` per framebuffer pixel).
 * Matches `coverStroke` in the cover fragment shader identically.
 */
export function evaluateCoverStroke(
  s00: boolean,
  s10: boolean,
  s01: boolean,
  s11: boolean,
  b00: number,
  b10: number,
  b01: number,
  b11: number,
  tfx: number,
  tfy: number,
  texelSize: number,
  widthCssPx: number,
  dpr: number,
  dXzDx: readonly [number, number],
  dXzDy: readonly [number, number],
): { distCssPx: number; alpha: number } {
  if (s00 === s10 && s00 === s01 && s00 === s11) return { distCssPx: Infinity, alpha: 0 }
  const sd00 = s00 ? b00 : -b00
  const sd10 = s10 ? b10 : -b10
  const sd01 = s01 ? b01 : -b01
  const sd11 = s11 ? b11 : -b11
  const sd = (sd00 + (sd10 - sd00) * tfx) * (1 - tfy) + (sd01 + (sd11 - sd01) * tfx) * tfy
  const gx = ((sd10 - sd00) * (1 - tfy) + (sd11 - sd01) * tfy) / texelSize
  const gz = ((sd01 - sd00) * (1 - tfx) + (sd11 - sd10) * tfx) / texelSize
  const dpx = gx * dXzDx[0] + gz * dXzDx[1]
  const dpy = gx * dXzDy[0] + gz * dXzDy[1]
  const sdPerCssPx = Math.hypot(dpx, dpy) * dpr
  const distCssPx = Math.abs(sd) / Math.max(sdPerCssPx, 1e-5)
  const gradLen = Math.max(Math.hypot(gx, gz), 1e-5)
  const worldPerCssPx = Math.max(sdPerCssPx / gradLen, 1e-4)
  const maxHalfPx = (0.92 * texelSize) / worldPerCssPx
  const halfW = Math.min(widthCssPx * 0.5, maxHalfPx)
  const aa = 0.55 / dpr
  const e0 = Math.max(0, halfW - aa)
  const e1 = halfW + aa
  const t = Math.max(0, Math.min(1, (distCssPx - e0) / Math.max(e1 - e0, 1e-6)))
  return { distCssPx, alpha: 1 - t * t * (3 - 2 * t) }
}

/** A country border's width in CSS px: 1.0 at continent zoom, thickening gently as the land comes closer. */
export function countryBorderWidth(upp: number): number {
  return Math.min(1.85, Math.max(1.0, 1.0 * (0.09 / Math.max(upp, 1e-4)) ** 0.35))
}

/** A county border's width in CSS px: 0.6 at region zoom, staying fainter than country borders. */
export function countyBorderWidth(upp: number): number {
  return Math.min(1.0, Math.max(0.6, 0.6 * (0.05 / Math.max(upp, 1e-4)) ** 0.25))
}

/** Smooth `[0, 1]` fade for a border level over ±10% of `upp` around `edge`. */
export function borderFade(upp: number, edge: number): number {
  const hi = edge * 1.1
  const lo = edge * 0.9
  if (upp >= hi) return 0
  if (upp <= lo) return 1
  const t = (hi - upp) / (hi - lo)
  return t * t * (3 - 2 * t)
}

export interface CoverShaderController {
  /** Dense DFS region metadata indexed by region id (for O(1) lineage uniform lookup). */
  readonly regionById: ReadonlyMap<string, CoverRegionEntry>
  /** Update zoom-dependent uniforms (`upp`, device pixel ratio, and border widths). */
  setView(upp: number, dpr?: number): void
  /** Update day/night and lens uniforms + the small per-region lens texture (no vertex recolour). */
  setLighting(
    night: boolean,
    lens: LensState | null,
    sharedHex: string,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
  /** Highlight the outer boundaries of the selected region's ancestor chain (innermost first). */
  setLineage(ancestors: ReadonlyArray<{ pre: number; post: number }>): void
  /** Outline the selected fiber's L3 hex at world centre `(x, z)` in thin gold, or clear with `null`. */
  setSelectedHex(center: { x: number; z: number } | null): void
  /** Dispose the cover, region metadata, cover, parent, noise, and lens textures. */
  dispose(): void
}

const COVER_NOISE_SIZE = 256
let cachedNoisePixels: Uint8Array | null = null

function hash2p(ix: number, iz: number, period: number, seed: number): number {
  const px = ((ix % period) + period) % period
  const pz = ((iz % period) + period) % period
  let h = (Math.imul(px, 374761393) + Math.imul(pz, 668265263) + Math.imul(seed, 1442695041)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

function tileValueNoise(u: number, v: number, period: number, seed: number): number {
  const x = u * period
  const y = v * period
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  const fx = x - ix
  const fy = y - iy
  const ux = fx * fx * (3 - 2 * fx)
  const uy = fy * fy * (3 - 2 * fy)
  const a = hash2p(ix, iy, period, seed)
  const b = hash2p(ix + 1, iy, period, seed)
  const c = hash2p(ix, iy + 1, period, seed)
  const d = hash2p(ix + 1, iy + 1, period, seed)
  return a + (b - a) * ux + (c - a + (a - b - c + d) * ux) * uy
}

function tileWorleyF1(u: number, v: number, period: number, seed: number): number {
  const x = u * period
  const y = v * period
  const ix = Math.floor(x)
  const iy = Math.floor(y)
  let best = 4
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const cx = ix + ox
      const cy = iy + oy
      const jx = cx + 0.14 + 0.72 * hash2p(cx, cy, period, seed)
      const jy = cy + 0.14 + 0.72 * hash2p(cx, cy, period, seed + 97)
      const dx = x - jx
      const dy = y - jy
      const d2 = dx * dx + dy * dy
      if (d2 < best) best = d2
    }
  }
  return Math.min(1, Math.sqrt(best))
}

/**
 * Deterministic 256x256 seamless tiling RGBA8 noise texture shared across all
 * cover patterns: R = macro fBM, G = fine fBM, B = Worley cellular F1, A = ridged.
 */
function buildCoverNoisePixels(): Uint8Array {
  if (cachedNoisePixels) return cachedNoisePixels
  const S = COVER_NOISE_SIZE
  const data = new Uint8Array(S * S * 4)
  for (let y = 0; y < S; y++) {
    const v = y / S
    for (let x = 0; x < S; x++) {
      const u = x / S
      const macro =
        0.56 * tileValueNoise(u, v, 8, 11) +
        0.3 * tileValueNoise(u, v, 16, 29) +
        0.14 * tileValueNoise(u, v, 32, 53)
      const fine =
        0.5 * tileValueNoise(u, v, 16, 101) +
        0.32 * tileValueNoise(u, v, 32, 149) +
        0.18 * tileValueNoise(u, v, 64, 197)
      const worley = tileWorleyF1(u, v, 12, 251)
      const r0 = 1 - Math.abs(tileValueNoise(u, v, 12, 311) * 2 - 1)
      const r1 = 1 - Math.abs(tileValueNoise(u, v, 24, 389) * 2 - 1)
      const ridged = 0.65 * r0 * r0 + 0.35 * r1 * r1

      const off = (y * S + x) * 4
      data[off] = Math.max(0, Math.min(255, Math.round(macro * 255)))
      data[off + 1] = Math.max(0, Math.min(255, Math.round(fine * 255)))
      data[off + 2] = Math.max(0, Math.min(255, Math.round(worley * 255)))
      data[off + 3] = Math.max(0, Math.min(255, Math.round(ridged * 255)))
    }
  }
  cachedNoisePixels = data
  return data
}

function makeCoverNoiseTex(): THREE.DataTexture {
  const tex = new THREE.DataTexture(buildCoverNoisePixels(), COVER_NOISE_SIZE, COVER_NOISE_SIZE, THREE.RGBAFormat, THREE.UnsignedByteType)
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.generateMipmaps = true
  tex.flipY = false
  tex.colorSpace = THREE.NoColorSpace
  tex.needsUpdate = true
  return tex
}

function makeDataTex(
  data: Uint8Array,
  width: number,
  height: number,
  format: THREE.PixelFormat = THREE.RGBAFormat,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, format, THREE.UnsignedByteType)
  tex.minFilter = THREE.NearestFilter
  tex.magFilter = THREE.NearestFilter
  tex.wrapS = THREE.ClampToEdgeWrapping
  tex.wrapT = THREE.ClampToEdgeWrapping
  tex.generateMipmaps = false
  tex.flipY = false
  tex.colorSpace = THREE.NoColorSpace
  tex.needsUpdate = true
  return tex
}

/**
 * Attach the terrain cover & derivative-facet shader to `mat` and return the
 * controller that drives its uniforms and small per-region lens texture.
 */
export function attachCoverShader(mat: THREE.MeshStandardMaterial, cover: CoverMapData): CoverShaderController {
  const coverTex = makeDataTex(cover.data, cover.width, cover.height)
  const metaTex = makeDataTex(cover.regionMeta, COVER_REGION_TEX_WIDTH, cover.regionRows, THREE.RedFormat)
  const regionCoverTex = makeDataTex(cover.regionCover, COVER_REGION_TEX_WIDTH, cover.regionRows)
  const parentsTex = makeDataTex(cover.regionParents, COVER_REGION_TEX_WIDTH, cover.regionRows)
  const noiseTex = makeCoverNoiseTex()

  const lensData = new Uint8Array(COVER_REGION_TEX_WIDTH * cover.regionRows * 4)
  for (let i = 0; i < lensData.length; i += 4) lensData[i] = 128
  const lensTex = makeDataTex(lensData, COVER_REGION_TEX_WIDTH, cover.regionRows)

  const regionById = new Map<string, CoverRegionEntry>()
  for (const r of cover.regions) regionById.set(r.id, r)

  let curUpp = 0.09
  let curDpr = 1.0
  let curNight = false
  let curLens: LensState | null = null
  let prevLineageCount = 0

  const uniforms = {
    uCoverMap: { value: coverTex },
    uRegionMeta: { value: metaTex },
    uRegionCover: { value: regionCoverTex },
    uRegionParents: { value: parentsTex },
    uRegionLens: { value: lensTex },
    uCoverNoise: { value: noiseTex },
    uCoverOrigin: { value: new THREE.Vector2(cover.minX, cover.minZ) },
    uCoverTexelSize: { value: cover.texelSize },
    uCoverInvSize: { value: new THREE.Vector2(1 / cover.width, 1 / cover.height) },
    uCoverMaxX: { value: cover.minX + cover.width * cover.texelSize },
    uCoverMaxZ: { value: cover.minZ + cover.height * cover.texelSize },
    uRegionRows: { value: cover.regionRows },
    uNight: { value: 0.0 },
    uUpp: { value: curUpp },
    uLodMorph: { value: terrainLodMorph(curUpp) },
    uLensActive: { value: 0.0 },
    uLensDimMul: { value: 0.26 },
    uLensSharedColor: { value: new THREE.Color('#4aa3a0') },
    uLensSharedMix: { value: 0.13 },
    uCountryColor: { value: new THREE.Color(COUNTRY_BORDER.color) },
    uCountryWidth: { value: 1.0 },
    uCountryOpacity: { value: 0.86 },
    uCountyColor: { value: new THREE.Color(COUNTY_BORDER.color) },
    uCountyWidth: { value: 0.6 },
    uCountyOpacity: { value: 0.0 },
    uEstateColor: { value: new THREE.Color(ESTATE_BORDER.color) },
    uEstateWidth: { value: 0.45 },
    uEstateOpacity: { value: 0.0 },
    uDpr: { value: curDpr },
    uLineageCount: { value: 0 },
    uLineageCol0: { value: new THREE.Color('#ffd369') },
    uLineageCol1: { value: new THREE.Color('#e8b85a') },
    uLineageCol2: { value: new THREE.Color('#d4a64e') },
    uSelectedHex: { value: new THREE.Vector3(0, 0, 0) },
    uSelectedHexColor: { value: new THREE.Color(SELECTED_HEX_COLOR) },
  }

  function syncBorders(): void {
    const upp = curUpp
    const lens = curLens
    const night = curNight
    uniforms.uUpp.value = upp
    uniforms.uLodMorph.value = terrainLodMorph(upp)
    uniforms.uCountryWidth.value = countryBorderWidth(upp)
    uniforms.uCountyWidth.value = countyBorderWidth(upp)
    uniforms.uCountryOpacity.value = borderFade(upp, TIER0) * (lens ? 0.12 : night ? 0.82 : 0.88)
    uniforms.uCountyOpacity.value = borderFade(upp, REGION_UPP) * (lens ? 0.08 : night ? 0.38 : 0.44)
    uniforms.uEstateOpacity.value = borderFade(upp, TIER2) * (lens ? 0.05 : night ? 0.15 : 0.19)
    uniforms.uCountryColor.value.set(night ? COUNTRY_BORDER.night : COUNTRY_BORDER.color)
    uniforms.uCountyColor.value.set(night ? COUNTY_BORDER.night : COUNTY_BORDER.color)
    uniforms.uEstateColor.value.set(night ? ESTATE_BORDER.night : ESTATE_BORDER.color)
    uniforms.uDpr.value = curDpr
  }

  // Reusable owner probe object so lens evaluation allocates zero garbage per region.
  const probeOwner: TileOwner = {
    isTile: true,
    level: 3,
    id: '',
    continent: '',
    continentName: '',
    areaName: '',
    mass: 0,
    cities: 0,
    citedBy: 0,
    shared: false,
  }

  function setLighting(
    night: boolean,
    lens: LensState | null,
    sharedHex: string,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    curNight = night
    curLens = lens
    uniforms.uNight.value = night ? 1.0 : 0.0
    uniforms.uLensActive.value = lens ? 1.0 : 0.0
    uniforms.uLensDimMul.value = night ? 0.18 : 0.26
    uniforms.uLensSharedColor.value.set(sharedHex)
    uniforms.uLensSharedMix.value = lens?.type === 'search' ? 0.22 : 0.13
    syncBorders()

    if (lens) {
      const highlightKind = lens.type === 'shared' || lens.type === 'search'
      for (let i = 0; i < cover.regions.length; i++) {
        const r = cover.regions[i]
        probeOwner.id = r.area
        probeOwner.continent = r.continent
        probeOwner.shared = r.shared
        // Match either by region id directly (for deep county/estate search hits) or by its country/continent.
        let hit = matchesFn(probeOwner)
        if (!hit && r.id !== r.area) {
          probeOwner.id = r.id
          hit = matchesFn(probeOwner)
        }
        lensData[r.pre * 4] = hit ? (highlightKind ? 255 : 128) : 0
      }
      lensTex.needsUpdate = true
    }
  }

  function setView(upp: number, dpr = curDpr): void {
    curUpp = upp
    curDpr = Math.max(1.0, dpr)
    syncBorders()
  }

  function setLineage(ancestors: ReadonlyArray<{ pre: number; post: number }>): void {
    const n = Math.min(255, ancestors.length)
    uniforms.uLineageCount.value = n
    if (n === 0 && prevLineageCount === 0) return
    prevLineageCount = n
    // Encode ancestor rank (1 = outermost, n = innermost, 0 = outside) in `uRegionLens.g` for arbitrary tree depth.
    for (let p = 0; p <= cover.regionCount; p++) lensData[p * 4 + 1] = 0
    for (let i = n - 1; i >= 0; i--) {
      const rank = n - i
      const lo = Math.max(1, ancestors[i].pre)
      const hi = Math.min(cover.regionCount, ancestors[i].post)
      for (let p = lo; p <= hi; p++) lensData[p * 4 + 1] = rank
    }
    lensTex.needsUpdate = true
  }

  function setSelectedHex(center: { x: number; z: number } | null): void {
    if (center) uniforms.uSelectedHex.value.set(center.x, center.z, 1.0)
    else uniforms.uSelectedHex.value.set(0, 0, 0.0)
  }

  mat.customProgramCacheKey = () => 'terrain-cover-v7'
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec3 aNightColor;
attribute float aFarY;
uniform float uLodMorph;
varying vec3 vTerrainWorldPos;
varying vec3 vNightColor;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
transformed.y = mix(transformed.y, aFarY, uLodMorph);`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
vNightColor = aNightColor;`,
      )

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform sampler2D uCoverMap;
uniform sampler2D uRegionMeta;
uniform sampler2D uRegionCover;
uniform sampler2D uRegionParents;
uniform sampler2D uRegionLens;
uniform sampler2D uCoverNoise;
uniform vec2 uCoverOrigin;
uniform float uCoverTexelSize;
uniform vec2 uCoverInvSize;
uniform float uCoverMaxX;
uniform float uCoverMaxZ;
uniform float uRegionRows;
uniform float uNight;
uniform float uUpp;
uniform float uLensActive;
uniform float uLensDimMul;
uniform vec3 uLensSharedColor;
uniform float uLensSharedMix;
uniform vec3 uCountryColor;
uniform float uCountryWidth;
uniform float uCountryOpacity;
uniform vec3 uCountyColor;
uniform float uCountyWidth;
uniform float uCountyOpacity;
uniform vec3 uEstateColor;
uniform float uEstateWidth;
uniform float uEstateOpacity;
uniform float uDpr;
uniform int uLineageCount;
uniform vec3 uLineageCol0;
uniform vec3 uLineageCol1;
uniform vec3 uLineageCol2;
uniform vec3 uSelectedHex;
uniform vec3 uSelectedHexColor;
varying vec3 vTerrainWorldPos;
varying vec3 vNightColor;

vec2 coverRegUv(float pre) {
  float col = mod(pre, ${COVER_REGION_TEX_WIDTH.toFixed(1)});
  float row = floor(pre / ${COVER_REGION_TEX_WIDTH.toFixed(1)});
  return vec2((col + 0.5) / ${COVER_REGION_TEX_WIDTH.toFixed(1)}, (row + 0.5) / uRegionRows);
}

float coverDecode16(float lo, float hi) {
  return floor(lo * 255.0 + 0.5) + floor(hi * 255.0 + 0.5) * 256.0;
}

// Resolve sub-texel region id across 2..4 distinct corner ids via bilinearly weighted signed border score.
float coverPickBest(
  float id00, float id10, float id01, float id11,
  float b00, float b10, float b01, float b11, vec2 tf
) {
  if (id00 == id10 && id00 == id01 && id00 == id11) return id00;
  float w00 = (1.0 - tf.x) * (1.0 - tf.y) * b00;
  float w10 = tf.x * (1.0 - tf.y) * b10;
  float w01 = (1.0 - tf.x) * tf.y * b01;
  float w11 = tf.x * tf.y * b11;
  float sc00 = w00 + (id10 == id00 ? w10 : 0.0) + (id01 == id00 ? w01 : 0.0) + (id11 == id00 ? w11 : 0.0);
  float sc10 = (id00 == id10 ? w00 : 0.0) + w10 + (id01 == id10 ? w01 : 0.0) + (id11 == id10 ? w11 : 0.0);
  float sc01 = (id00 == id01 ? w00 : 0.0) + (id10 == id01 ? w10 : 0.0) + w01 + (id11 == id01 ? w11 : 0.0);
  float sc11 = (id00 == id11 ? w00 : 0.0) + (id10 == id11 ? w10 : 0.0) + (id01 == id11 ? w01 : 0.0) + w11;
  float bestId = id00;
  float bestSc = sc00;
  if (sc10 > bestSc) { bestSc = sc10; bestId = id10; }
  if (sc01 > bestSc) { bestSc = sc01; bestId = id01; }
  if (sc11 > bestSc) { bestId = id11; }
  return bestId;
}

vec3 coverRgb2Hsl(vec3 c) {
  float mx = max(c.r, max(c.g, c.b));
  float mn = min(c.r, min(c.g, c.b));
  float l = (mx + mn) * 0.5;
  float d = mx - mn;
  float h = 0.0;
  float s = 0.0;
  if (d > 1e-6) {
    s = l <= 0.5 ? d / (mx + mn) : d / (2.0 - mx - mn);
    if (mx == c.r) h = (c.g - c.b) / d + (c.g < c.b ? 6.0 : 0.0);
    else if (mx == c.g) h = (c.b - c.r) / d + 2.0;
    else h = (c.r - c.g) / d + 4.0;
    h /= 6.0;
  }
  return vec3(h, s, l);
}

float coverHue2Rgb(float p, float q, float t) {
  t = fract(t);
  if (t < 1.0 / 6.0) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < 2.0 / 3.0) return p + (q - p) * (2.0 / 3.0 - t) * 6.0;
  return p;
}

vec3 coverHsl2Rgb(vec3 hsl) {
  if (hsl.y <= 1e-6) return vec3(hsl.z);
  float q = hsl.z <= 0.5 ? hsl.z * (1.0 + hsl.y) : hsl.z + hsl.y - hsl.z * hsl.y;
  float p = 2.0 * hsl.z - q;
  return vec3(
    coverHue2Rgb(p, q, hsl.x + 1.0 / 3.0),
    coverHue2Rgb(p, q, hsl.x),
    coverHue2Rgb(p, q, hsl.x - 1.0 / 3.0)
  );
}

// Analytical sub-texel anti-aliased stroke along the zero-crossing of bilinearly interpolated signed border distance,
// converted to CSS pixels using surface screen-space XZ derivatives so widths stay uniform on slopes.
float coverStroke(
  bool s00, bool s10, bool s01, bool s11,
  float b00, float b10, float b01, float b11,
  vec2 tf, float widthCssPx, vec2 dXzDx, vec2 dXzDy
) {
  if (s00 == s10 && s00 == s01 && s00 == s11) return 0.0;
  float sd00 = s00 ? b00 : -b00;
  float sd10 = s10 ? b10 : -b10;
  float sd01 = s01 ? b01 : -b01;
  float sd11 = s11 ? b11 : -b11;
  float sd = mix(mix(sd00, sd10, tf.x), mix(sd01, sd11, tf.x), tf.y);
  vec2 gradSd = vec2(
    mix(sd10 - sd00, sd11 - sd01, tf.y),
    mix(sd01 - sd00, sd11 - sd10, tf.x)
  ) / uCoverTexelSize;
  float sdPerCssPx = length(vec2(dot(gradSd, dXzDx), dot(gradSd, dXzDy))) * uDpr;
  float distCssPx = abs(sd) / max(sdPerCssPx, 1e-5);
  // Clamp half-width inside the 1-texel neighborhood (matching the minB fallback reach) so strokes never clip on slopes or at far zoom.
  float gradLen = max(length(gradSd), 1e-5);
  float worldPerCssPx = max(sdPerCssPx / gradLen, 1e-4);
  float maxHalfPx = 0.92 * uCoverTexelSize / worldPerCssPx;
  float halfW = min(widthCssPx * 0.5, maxHalfPx);
  float aa = 0.55 / uDpr;
  return 1.0 - smoothstep(max(0.0, halfW - aa), halfW + aa, distCssPx);
}

vec3 coverBlendLineage(
  vec3 rgb, float thr, float linCountF,
  float rk00, float rk10, float rk01, float rk11,
  float b00, float b10, float b01, float b11,
  vec2 tf, vec2 dXzDx, vec2 dXzDy
) {
  float idx = linCountF - thr;
  float lw = idx < 0.5 ? 2.6 : (idx < 1.5 ? 1.9 : 1.4);
  float lo = idx < 0.5 ? 0.95 : (idx < 1.5 ? 0.65 : 0.42);
  vec3 lc = idx < 0.5 ? uLineageCol0 : (idx < 1.5 ? uLineageCol1 : uLineageCol2);
  float la = coverStroke(rk00 >= thr, rk10 >= thr, rk01 >= thr, rk11 >= thr, b00, b10, b01, b11, tf, lw, dXzDx, dXzDy);
  return la > 0.001 ? mix(rgb, lc, la * lo) : rgb;
}

// Exact signed distance to a pointy-top L3 hexagon centred at (0, 0).
float coverHexSd(vec2 p) {
  const float a = ${L3_APOTHEM.toFixed(6)};
  const float h = ${L3_HALF_SIDE.toFixed(6)};
  p = abs(p);
  const vec2 m = vec2(-0.5, 0.866025404);
  p -= 2.0 * max(dot(m, p), 0.0) * m;
  vec2 d = p - vec2(a, clamp(p.y, -h, h));
  return length(d) * sign(p.x - a);
}
// Procedural land-cover colour in linear RGB for the 7 country families,
// modulated by continuous wetness (0 = dry/dormant, 1 = wet/tended), county
// variant (field orientation, size, canopy density), and zoom attenuation.
// Uses only 3 samples of uCoverNoise passed in as nMacro, nMid, nFine.
vec3 coverFamilyColor(
  float fam, float wet, float fSize, float canopy,
  vec2 rotP, vec4 nMacro, vec4 nMid, vec4 nFine,
  float slope, float patMacro, float patDetail, float patFine,
  out float outPoolShine
) {
  outPoolShine = 0.0;
  // Linear RGB helpers (sRGB^2) for warm cartographic day tones.
  if (fam < 1.5) {
    // 1: Woodland — wet broadleaf forest -> dry pine & dusty olive scrub
    float canopyPatch = smoothstep(0.24, 0.72, (1.0 - nMid.b) * canopy * 0.88 + nMacro.r * 0.32);
    float clearing = smoothstep(0.62 + wet * 0.14, 0.84, nMacro.r);
    float dapple = mix(0.45, canopyPatch, patMacro) * (1.0 - clearing * 0.5 * patMacro);
    float fineCrown = mix(0.5, 1.0 - nFine.b, patDetail * 0.6);
    vec3 wetDeep = ${glslVec3(COVER_PALETTE.woodland.wetDeep)};
    vec3 wetSun = ${glslVec3(COVER_PALETTE.woodland.wetSun)};
    vec3 wetGlade = ${glslVec3(COVER_PALETTE.woodland.wetGlade)};
    vec3 dryPine = ${glslVec3(COVER_PALETTE.woodland.dryPine)};
    vec3 dryScrub = ${glslVec3(COVER_PALETTE.woodland.dryScrub)};
    vec3 dryClear = ${glslVec3(COVER_PALETTE.woodland.dryClear)};
    vec3 cDark = mix(dryPine, wetDeep, wet);
    vec3 cLit = mix(dryScrub, wetSun, wet);
    vec3 cOpen = mix(dryClear, wetGlade, wet);
    vec3 col = mix(cDark, cLit, clamp(dapple * 0.72 + fineCrown * 0.28, 0.0, 1.0));
    return mix(col, cOpen, clearing * (0.42 + 0.38 * patMacro));
  } else if (fam < 2.5) {
    // 2: Farmland — oriented strip fields & crop quilt -> pale golden stubble
    vec2 fp = rotP / (0.95 * fSize);
    float stripIdx = floor(fp.x * 1.1);
    float blockIdx = floor(fp.y * 0.42 + sin(stripIdx * 1.7) * 0.35);
    float cellHash = fract(sin(stripIdx * 127.1 + blockIdx * 311.7) * 43758.5453);
    float stripFx = fract(fp.x * 1.1);
    float seam = (1.0 - smoothstep(0.0, 0.065, stripFx) * smoothstep(0.0, 0.065, 1.0 - stripFx)) * patDetail;
    float furrow = (0.5 + 0.5 * sin(fp.x * 24.0)) * patFine * 0.18;
    vec3 wetWheat = ${glslVec3(COVER_PALETTE.farmland.wetWheat)};
    vec3 wetCrop = ${glslVec3(COVER_PALETTE.farmland.wetCrop)};
    vec3 wetLoam = ${glslVec3(COVER_PALETTE.farmland.wetLoam)};
    vec3 dryStubble = ${glslVec3(COVER_PALETTE.farmland.dryStubble)};
    vec3 dryStraw = ${glslVec3(COVER_PALETTE.farmland.dryStraw)};
    vec3 dryEarth = ${glslVec3(COVER_PALETTE.farmland.dryEarth)};
    vec3 cA = mix(dryStubble, wetWheat, wet);
    vec3 cB = mix(dryStraw, wetCrop, wet);
    vec3 cC = mix(dryEarth, wetLoam, wet);
    float macroPatch = mix(0.45, cellHash, patMacro);
    vec3 col = macroPatch < 0.45
      ? mix(cA, cB, macroPatch / 0.45)
      : mix(cB, cC, (macroPatch - 0.45) / 0.55);
    col = mix(col, cC * ${COVER_PALETTE.farmland.seamDarken.toFixed(3)}, seam * ${COVER_PALETTE.farmland.seamMix.toFixed(3)});
    return col * (1.0 - furrow + (nFine.g - 0.5) * 0.1 * patDetail);
  } else if (fam < 3.5) {
    // 3: Pasture — rolling meadow grass & subtle paddocks -> yellow dry grass
    vec2 pp = rotP / (1.55 * fSize);
    float padX = min(fract(pp.x), 1.0 - fract(pp.x));
    float padY = min(fract(pp.y * 0.85), 1.0 - fract(pp.y * 0.85));
    float hedgeLine = (1.0 - smoothstep(0.018, 0.07, min(padX, padY))) * patDetail;
    float swell = mix(0.5, nMacro.r * 0.65 + nMid.g * 0.35, patMacro);
    vec3 wetGrass = ${glslVec3(COVER_PALETTE.pasture.wetGrass)};
    vec3 wetSun = ${glslVec3(COVER_PALETTE.pasture.wetSun)};
    vec3 wetHedge = ${glslVec3(COVER_PALETTE.pasture.wetHedge)};
    vec3 dryYellow = ${glslVec3(COVER_PALETTE.pasture.dryYellow)};
    vec3 dryHay = ${glslVec3(COVER_PALETTE.pasture.dryHay)};
    vec3 dryEdge = ${glslVec3(COVER_PALETTE.pasture.dryEdge)};
    vec3 col = mix(mix(dryYellow, wetGrass, wet), mix(dryHay, wetSun, wet), swell);
    col = mix(col, mix(dryEdge, wetHedge, wet), hedgeLine * 0.62);
    return col * (1.0 + (nFine.g - 0.5) * 0.12 * patDetail);
  } else if (fam < 4.5) {
    // 4: Heath & Moor — purple heather, bog moss & dark peat -> russet bracken & grey-tan moor
    float heather = smoothstep(0.32, 0.66, nMacro.r * 0.60 + nMid.r * 0.40);
    float peat = smoothstep(0.50, 0.76, (1.0 - nMacro.r) * 0.5 + nMid.b * 0.5);
    vec3 wetMoss = ${glslVec3(COVER_PALETTE.heath.wetMoss)};
    vec3 wetHeather = ${glslVec3(COVER_PALETTE.heath.wetHeather)};
    vec3 wetPeat = ${glslVec3(COVER_PALETTE.heath.wetPeat)};
    vec3 dryMoor = ${glslVec3(COVER_PALETTE.heath.dryMoor)};
    vec3 dryBracken = ${glslVec3(COVER_PALETTE.heath.dryBracken)};
    vec3 dryPeat = ${glslVec3(COVER_PALETTE.heath.dryPeat)};
    vec3 col = mix(mix(dryMoor, wetMoss, wet), mix(dryBracken, wetHeather, wet), mix(0.5, heather, patMacro));
    col = mix(col, mix(dryPeat, wetPeat, wet), peat * (${COVER_PALETTE.heath.peatWeightBase.toFixed(3)} + ${COVER_PALETTE.heath.peatWeightDetail.toFixed(3)} * patDetail));
    return col * (1.0 + (nFine.r - 0.5) * 0.14 * patDetail);
  } else if (fam < 5.5) {
    // 5: Wetland — lush blue-green fen & shimmering pools -> cracked mudflats & pale chalky salt pans
    float flatMask = 1.0 - smoothstep(0.16, 0.38, slope);
    float basinField = (1.0 - nMacro.b) * 0.62 + (1.0 - nMid.r) * 0.38;
    float poolThresh = mix(0.56, 0.46, wet);
    float pool = smoothstep(poolThresh, poolThresh + 0.11, basinField) * flatMask * (0.42 + 0.58 * patMacro);
    vec3 wetSedge = ${glslVec3(COVER_PALETTE.wetland.wetSedge)};
    vec3 wetReed = ${glslVec3(COVER_PALETTE.wetland.wetReed)};
    vec3 wetPool = ${glslVec3(COVER_PALETTE.wetland.wetPool)};
    vec3 dryMud = ${glslVec3(COVER_PALETTE.wetland.dryMud)};
    vec3 drySedge = ${glslVec3(COVER_PALETTE.wetland.drySedge)};
    vec3 drySalt = ${glslVec3(COVER_PALETTE.wetland.drySalt)};
    float crack = smoothstep(0.60, 0.80, nFine.a) * (1.0 - wet) * patFine;
    vec3 landCol = mix(mix(drySedge, wetSedge, wet), mix(dryMud, wetReed, wet), mix(0.5, nMid.g, patMacro));
    vec3 poolCol = mix(drySalt, wetPool, smoothstep(0.18, 0.52, wet));
    vec3 col = mix(landCol, poolCol, pool);
    col = mix(col, dryMud * 0.58, crack * 0.48);
    outPoolShine = pool * smoothstep(0.25, 0.65, wet);
    return col;
  } else if (fam < 6.5) {
    // 6: Steppe — sage open grassland -> warm golden desert sand with wind-sculpted dune ripples
    float dryness = 1.0 - wet;
    float wave = sin(rotP.y * 4.2 / fSize + nMacro.r * 5.0 + nMid.a * 2.4);
    float ripple = (0.5 + 0.5 * wave);
    float fineRipple = (0.5 + 0.5 * sin(rotP.y * 13.0 / fSize + nMid.r * 3.0)) * patFine;
    vec3 wetSage = ${glslVec3(COVER_PALETTE.steppe.wetSage)};
    vec3 wetGrass = ${glslVec3(COVER_PALETTE.steppe.wetGrass)};
    vec3 drySand = ${glslVec3(COVER_PALETTE.steppe.drySand)};
    vec3 drySlip = ${glslVec3(COVER_PALETTE.steppe.drySlip)};
    vec3 dryCrest = ${glslVec3(COVER_PALETTE.steppe.dryCrest)};
    vec3 wetCol = mix(wetSage, wetGrass, mix(0.5, nMacro.r * 0.6 + nMid.g * 0.4, patMacro));
    vec3 dryCol = mix(drySlip, drySand, mix(0.45, ripple, patMacro));
    dryCol = mix(dryCol, dryCrest, smoothstep(0.58, 0.92, ripple) * (0.28 + 0.52 * patDetail) + fineRipple * 0.14);
    return mix(wetCol, dryCol, smoothstep(0.05, 0.88, dryness));
  } else {
    // 7: Orchard & Vineyard — parallel dotted olive-vine rows on warm soil -> dusty olive on baked terracotta
    vec2 op = rotP / (0.78 * fSize);
    float rowWave = 0.5 + 0.5 * cos(op.x * 10.5);
    float bead = 0.5 + 0.5 * cos(op.y * 9.0 + sin(floor(op.x * 1.67) * 3.1));
    float rowMask = smoothstep(0.30, 0.70, rowWave * (0.64 + 0.36 * bead * patFine)) * clamp(canopy * 0.88, 0.55, 1.0);
    float patRow = mix(0.44, rowMask, patDetail * 0.82 + patMacro * 0.18);
    vec3 wetSoil = ${glslVec3(COVER_PALETTE.orchard.wetSoil)};
    vec3 wetVine = ${glslVec3(COVER_PALETTE.orchard.wetVine)};
    vec3 drySoil = ${glslVec3(COVER_PALETTE.orchard.drySoil)};
    vec3 dryOlive = ${glslVec3(COVER_PALETTE.orchard.dryOlive)};
    return mix(mix(drySoil, wetSoil, wet), mix(dryOlive, wetVine, wet), patRow);
  }
}
`,
      )
      .replace(
        '#include <color_fragment>',
        `vec3 coverBase = mix(vColor.rgb * vColor.rgb, vNightColor * vNightColor, uNight);
float coverId00 = 0.0, coverId10 = 0.0, coverId01 = 0.0, coverId11 = 0.0;
float coverB00 = 1.0, coverB10 = 1.0, coverB01 = 1.0, coverB11 = 1.0;
vec2 coverTf = vec2(0.0);
float coverExactId = 0.0;
float coverPoolShine = 0.0;
vec3 coverFaceRaw = cross(dFdx(vTerrainWorldPos), dFdy(vTerrainWorldPos));
vec2 coverWp = vTerrainWorldPos.xz;
vec2 coverWpDx = dFdx(coverWp);
vec2 coverWpDy = dFdy(coverWp);
float coverFaceLen = length(coverFaceRaw);
vec3 coverFaceW = vec3(0.0, 1.0, 0.0);
if (coverFaceLen > 1e-7) {
  coverFaceW = coverFaceRaw / coverFaceLen;
  if (coverFaceW.y < 0.0) coverFaceW = -coverFaceW;
}
float coverHAbove = vTerrainWorldPos.y - (${SEA_Y.toFixed(4)});
float coverSlope = sqrt(max(0.0, 1.0 - coverFaceW.y * coverFaceW.y)) / max(coverFaceW.y, 0.15);
bool coverInBounds = vTerrainWorldPos.x >= uCoverOrigin.x && vTerrainWorldPos.x <= uCoverMaxX
  && vTerrainWorldPos.z >= uCoverOrigin.y && vTerrainWorldPos.z <= uCoverMaxZ;
if (coverInBounds) {
  vec2 tPos = (vTerrainWorldPos.xz - uCoverOrigin) / uCoverTexelSize - 0.5;
  vec2 tFloor = floor(tPos);
  coverTf = tPos - tFloor;
  vec4 s00 = texture2D(uCoverMap, clamp((tFloor + 0.5) * uCoverInvSize, vec2(0.0), vec2(1.0)));
  vec4 s10 = texture2D(uCoverMap, clamp((tFloor + vec2(1.5, 0.5)) * uCoverInvSize, vec2(0.0), vec2(1.0)));
  vec4 s01 = texture2D(uCoverMap, clamp((tFloor + vec2(0.5, 1.5)) * uCoverInvSize, vec2(0.0), vec2(1.0)));
  vec4 s11 = texture2D(uCoverMap, clamp((tFloor + vec2(1.5, 1.5)) * uCoverInvSize, vec2(0.0), vec2(1.0)));
  coverId00 = coverDecode16(s00.r, s00.g);
  coverId10 = coverDecode16(s10.r, s10.g);
  coverId01 = coverDecode16(s01.r, s01.g);
  coverId11 = coverDecode16(s11.r, s11.g);
  coverB00 = s00.b * ${COVER_MAX_BORDER_DIST.toFixed(4)};
  coverB10 = s10.b * ${COVER_MAX_BORDER_DIST.toFixed(4)};
  coverB01 = s01.b * ${COVER_MAX_BORDER_DIST.toFixed(4)};
  coverB11 = s11.b * ${COVER_MAX_BORDER_DIST.toFixed(4)};

  coverExactId = coverPickBest(coverId00, coverId10, coverId01, coverId11, coverB00, coverB10, coverB01, coverB11, coverTf);

  // Land-cover family patterns, wetness, county variant, and altitude rock/snow belts above sea level.
  if (coverExactId > 0.5 && coverHAbove > 0.01) {
    vec2 regUv = coverRegUv(coverExactId);
    vec4 meta = texture2D(uRegionMeta, regUv);
    vec4 cov = texture2D(uRegionCover, regUv);
    float rByte = floor(cov.r * 255.0 + 0.5);
    float fam = mod(rByte, 8.0);
    float fSize = 0.75 + floor(rByte / 8.0) * (0.60 / 31.0);
    float wet = cov.g;
    float orient = cov.b * 3.14159265;
    float canopy = 0.65 + cov.a * 0.70;

    float co = cos(orient);
    float si = sin(orient);
    vec2 rotP = vec2(coverWp.x * co - coverWp.y * si, coverWp.x * si + coverWp.y * co);
    vec2 rotDx = vec2(coverWpDx.x * co - coverWpDx.y * si, coverWpDx.x * si + coverWpDx.y * co);
    vec2 rotDy = vec2(coverWpDy.x * co - coverWpDy.y * si, coverWpDy.x * si + coverWpDy.y * co);

    // Three samples of the single 256^2 tiling noise texture (<= 6 budget) with explicit gradients
    // computed outside the branch so county orientation jumps never cause coarse mip seams.
    vec4 nMacro = textureGrad(uCoverNoise, coverWp * 0.075, coverWpDx * 0.075, coverWpDy * 0.075);
    vec4 nMid = textureGrad(uCoverNoise, rotP * 0.24, rotDx * 0.24, rotDy * 0.24);
    vec4 nFine = textureGrad(uCoverNoise, rotP * 0.92, rotDx * 0.92, rotDy * 0.92);

    float patMacro = smoothstep(0.22, 0.075, uUpp);
    float patDetail = smoothstep(0.115, 0.042, uUpp);
    float patFine = smoothstep(0.044, 0.014, uUpp);

    // Preserve beaches, shallow shores, and riverbeds while applying cover cleanly across inland terrain.
    float shoreMask = smoothstep(0.06, 0.22, coverHAbove);
    float baseLum = dot(coverBase, vec3(0.2126, 0.7152, 0.0722));
    float midLum = mix(0.26, 0.095, uNight);
    float aoEnv = clamp(${COVER_PALETTE.aoBase.toFixed(3)} + ${COVER_PALETTE.aoScale.toFixed(3)} * (baseLum / max(midLum, 0.05)), ${COVER_PALETTE.aoMin.toFixed(3)}, ${COVER_PALETTE.aoMax.toFixed(3)});

    if (fam > 0.5) {
      float poolShine = 0.0;
      vec3 famCol = coverFamilyColor(
        fam, wet, fSize, canopy, rotP, nMacro, nMid, nFine,
        coverSlope, patMacro, patDetail, patFine, poolShine
      );
      // Night moonlight attenuation while keeping family identity legible.
      vec3 nightTint = mix(vec3(1.0), ${glslVec3(COVER_PALETTE.nightTint)}, uNight);
      famCol *= nightTint * aoEnv;

      // Blend ~76% family cover over ~24% continent climate base so both country family and climate read clearly.
      float altFade = 1.0 - smoothstep(1.38, 2.05, coverHAbove);
      float covW = shoreMask * altFade * (0.72 + 0.12 * patMacro);
      coverBase = mix(coverBase, famCol, covW);
      coverPoolShine = poolShine * covW * (1.0 - uNight * 0.5);

      // County hue shift (±6°); byte 128 decodes to 0 and skips the HSL round trip.
      float dH = ((meta.r * 255.0 - 128.0) / 127.0) * ${COVER_MAX_HUE_SHIFT.toFixed(6)};
      if (abs(dH) > 1e-4) {
        vec3 hsl = coverRgb2Hsl(coverBase);
        hsl.x = fract(hsl.x + dH + 1.0);
        coverBase = coverHsl2Rgb(hsl);
      }
    } else {
      // Continent seat: subtle wetness shift so dormant seats dry gently too.
      vec3 drySeat = mix(${glslVec3(COVER_PALETTE.drySeatDay)}, ${glslVec3(COVER_PALETTE.drySeatNight)}, uNight) * aoEnv;
      coverBase = mix(coverBase, drySeat, (1.0 - wet) * 0.32 * shoreMask * (1.0 - smoothstep(1.3, 1.9, coverHAbove)));
    }

    // Subtle built-up village blush at far zoom from cover-map building density (A channel).
    float bldgDens = mix(mix(s00.a, s10.a, coverTf.x), mix(s01.a, s11.a, coverTf.x), coverTf.y);
    if (bldgDens > 0.04) {
      vec3 townTint = mix(${glslVec3(COVER_PALETTE.townTintDay)}, ${glslVec3(COVER_PALETTE.townTintNight)}, uNight);
      float farTown = smoothstep(0.035, 0.11, uUpp) * bldgDens * 0.24;
      coverBase = mix(coverBase, townTint, farTown);
    }

    // Directional horizontal aspect relative to the NW sun (-72, 62, 48) for Imhof alpine light/shadow relief.
    vec2 coverHorizN = coverFaceW.xz;
    float coverHorizLen = length(coverHorizN);
    float alpineAspect = coverHorizLen > 1e-4
      ? dot(coverHorizN / coverHorizLen, normalize(vec2(-72.0, 48.0))) * smoothstep(0.08, 0.42, coverSlope)
      : 0.0;

    // Height belts on top of family:
    // 1. Foothill conifer belt framing cited slopes without washing over lowland countries.
    float coniferBelt = smoothstep(${SUMMIT_LOOK.coniferLo.toFixed(3)}, ${SUMMIT_LOOK.coniferHi.toFixed(3)}, coverHAbove)
      * (1.0 - smoothstep(${SUMMIT_LOOK.coniferFadeLo.toFixed(3)}, ${SUMMIT_LOOK.coniferFadeHi.toFixed(3)}, coverHAbove))
      * (1.0 - smoothstep(0.45, 0.78, coverSlope));
    if (coniferBelt > 0.01) {
      float conClump = mix(0.62, 1.0 - nMid.b * 0.65, patMacro);
      vec3 conCol = mix(${glslVec3(SUMMIT_LOOK.coniferDay)}, ${glslVec3(SUMMIT_LOOK.coniferNight)}, uNight) * aoEnv;
      coverBase = mix(coverBase, conCol, coniferBelt * conClump * ${SUMMIT_LOOK.coniferStrength.toFixed(3)});
    }

    // 2. Alpine bare rock (faceted sunlit granite ribs vs cool slate shadows on cited peaks and steep cliffs).
    float altRock = smoothstep(${SUMMIT_LOOK.rockAltLo.toFixed(3)}, ${SUMMIT_LOOK.rockAltHi.toFixed(3)}, coverHAbove + (nMacro.r - 0.5) * 0.30 + (nMid.a - 0.5) * 0.22);
    float slopeRock = smoothstep(${SUMMIT_LOOK.rockSlopeLo.toFixed(3)}, ${SUMMIT_LOOK.rockSlopeHi.toFixed(3)}, coverSlope + (nMid.a - 0.5) * 0.20);
    float rockW = clamp(max(altRock * 0.96, slopeRock * 0.90), 0.0, 1.0) * shoreMask;
    float ribField = nMid.a * 0.62 + nFine.a * 0.38;
    float sharpRib = smoothstep(0.48, 0.80, ribField);
    if (rockW > 0.01) {
      float strata = 0.5 + 0.5 * sin(coverHAbove * 16.0 + nMacro.r * 4.6 + nMid.a * 2.2);
      float ridgeCrack = pow(clamp(ribField, 0.0, 1.0), 1.35);
      float screeBand = smoothstep(0.30, 0.72, nMacro.b * 0.50 + strata * 0.50);
      float lightSide = smoothstep(-0.62, 0.58, alpineAspect + (sharpRib - 0.5) * 0.45);
      float crag = clamp(ridgeCrack * 0.42 + screeBand * 0.23 + lightSide * 0.45 + (nFine.r - 0.5) * 0.24 * patDetail, 0.0, 1.0);
      vec3 granite = mix(${glslVec3(SUMMIT_LOOK.graniteDay)}, ${glslVec3(SUMMIT_LOOK.graniteNight)}, uNight);
      vec3 slate = mix(${glslVec3(SUMMIT_LOOK.slateDay)}, ${glslVec3(SUMMIT_LOOK.slateNight)}, uNight);
      vec3 rockCol = mix(slate, granite, crag) * (0.82 + 0.22 * aoEnv);
      coverBase = mix(coverBase, rockCol, rockW);
    }

    // 3. Sculpted summit snow caps with sunlit ivory/glacial-blue shadow split and exposed granite ribs.
    float snowLine = ${SUMMIT_LOOK.snowLineBase.toFixed(3)} + (nMacro.r - 0.5) * ${SUMMIT_LOOK.snowLineMacroNoise.toFixed(3)} + (nMid.a - 0.5) * ${SUMMIT_LOOK.snowLineMidNoise.toFixed(3)};
    if (coverHAbove > snowLine - 0.16) {
      float snowAlt = smoothstep(snowLine, snowLine + ${SUMMIT_LOOK.snowRamp.toFixed(3)}, coverHAbove);
      float apexCrown = smoothstep(snowLine + 0.36, snowLine + 0.85, coverHAbove);
      float snowHold = 1.0 - smoothstep(${SUMMIT_LOOK.snowHoldSlopeLo.toFixed(3)}, ${SUMMIT_LOOK.snowHoldSlopeHi.toFixed(3)}, coverSlope + (1.0 - nMid.a) * 0.22);
      float rockRib = smoothstep(${SUMMIT_LOOK.snowRibLo.toFixed(3)}, ${SUMMIT_LOOK.snowRibHi.toFixed(3)}, nMid.a * 0.64 + nMacro.a * 0.36)
        * (0.45 + 0.55 * smoothstep(0.14, 0.46, coverSlope))
        * (1.0 - apexCrown * 0.22);
      float snowDrift = smoothstep(0.24, 0.72, nMacro.r * 0.5 + nFine.g * 0.5);
      float snowW = clamp(snowAlt * (0.24 + 0.76 * snowHold) * (0.64 + 0.36 * snowDrift) * (1.0 - rockRib * ${SUMMIT_LOOK.snowRibCut.toFixed(3)}), 0.0, 1.0);
      vec3 snowCol = mix(${glslVec3(SUMMIT_LOOK.snowSunDay)}, ${glslVec3(SUMMIT_LOOK.snowSunNight)}, uNight);
      vec3 snowShadow = mix(${glslVec3(SUMMIT_LOOK.snowShadowDay)}, ${glslVec3(SUMMIT_LOOK.snowShadowNight)}, uNight);
      float snowLight = smoothstep(-0.58, 0.48, alpineAspect + (nFine.g - 0.5) * 0.26);
      vec3 sCol = mix(snowShadow, snowCol, snowLight);
      coverBase = mix(coverBase, sCol, snowW);
    }
  }
}

// Lens dimming and shared/search highlight (evaluated per region from uRegionLens, zero vertex recolour).
if (uLensActive > 0.5) {
  float lensId = coverExactId;
  if (lensId < 0.5) {
    lensId = coverId00 > 0.5 ? coverId00 : (coverId10 > 0.5 ? coverId10 : (coverId01 > 0.5 ? coverId01 : coverId11));
  }
  float lVal = lensId > 0.5 ? texture2D(uRegionLens, coverRegUv(lensId)).r : 0.0;
  if (lVal < 0.25) {
    float lum = dot(coverBase, vec3(0.2126, 0.7152, 0.0722));
    coverBase = mix(coverBase, vec3(lum), 0.82) * uLensDimMul;
  } else if (lVal > 0.75) {
    coverBase = mix(coverBase, uLensSharedColor, uLensSharedMix);
  }
}
diffuseColor.rgb *= coverBase;`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
roughnessFactor = mix(roughnessFactor, 0.22, coverPoolShine);`,
      )
      .replace(
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
if (coverFaceLen > 1e-7) {
  float alpineFacets = smoothstep(${SUMMIT_LOOK.facetAltLo.toFixed(3)}, ${SUMMIT_LOOK.facetAltHi.toFixed(3)}, coverHAbove)
    * smoothstep(0.992, 0.93, coverFaceW.y);
  float cliffFacets = smoothstep(0.90, 0.80, coverFaceW.y);
  float tFlatW = mix(0.06, ${SUMMIT_LOOK.facetFlatWeight.toFixed(3)}, max(alpineFacets, cliffFacets));
  vec3 tFaceV = normalize((viewMatrix * vec4(coverFaceW, 0.0)).xyz);
  normal = normalize(mix(normal, tFaceV, tFlatW));
}`,
      )
      .replace(
        '#include <tonemapping_fragment>',
        `vec2 coverDxzDx = dFdx(vTerrainWorldPos.xz);
vec2 coverDxzDy = dFdy(vTerrainWorldPos.xz);
if (coverInBounds && vTerrainWorldPos.y > ${(SEA_Y + 0.005).toFixed(4)}) {
  bool anyDiff = coverId00 != coverId10 || coverId00 != coverId01 || coverId00 != coverId11;
  float minB = min(min(coverB00, coverB10), min(coverB01, coverB11));
  if (anyDiff) {
    // Normal land-to-land borders (estate -> county -> country): propagate land ids over sea corners so coasts never stroke.
    float l00 = coverId00 > 0.5 ? coverId00 : (coverId10 > 0.5 ? coverId10 : (coverId01 > 0.5 ? coverId01 : coverId11));
    float l10 = coverId10 > 0.5 ? coverId10 : (coverId00 > 0.5 ? coverId00 : (coverId11 > 0.5 ? coverId11 : coverId01));
    float l01 = coverId01 > 0.5 ? coverId01 : (coverId11 > 0.5 ? coverId11 : (coverId00 > 0.5 ? coverId00 : coverId10));
    float l11 = coverId11 > 0.5 ? coverId11 : (coverId01 > 0.5 ? coverId01 : (coverId10 > 0.5 ? coverId10 : coverId00));

    if (l00 != l10 || l00 != l01 || l00 != l11) {
      vec4 p00 = texture2D(uRegionParents, coverRegUv(l00));
      vec4 p10 = texture2D(uRegionParents, coverRegUv(l10));
      vec4 p01 = texture2D(uRegionParents, coverRegUv(l01));
      vec4 p11 = texture2D(uRegionParents, coverRegUv(l11));
      float c00 = coverDecode16(p00.r, p00.g);
      float c10 = coverDecode16(p10.r, p10.g);
      float c01 = coverDecode16(p01.r, p01.g);
      float c11 = coverDecode16(p11.r, p11.g);
      float k00 = coverDecode16(p00.b, p00.a);
      float k10 = coverDecode16(p10.b, p10.a);
      float k01 = coverDecode16(p01.b, p01.a);
      float k11 = coverDecode16(p11.b, p11.a);

      float refL = coverPickBest(l00, l10, l01, l11, coverB00, coverB10, coverB01, coverB11, coverTf);
      float refK = coverPickBest(k00, k10, k01, k11, coverB00, coverB10, coverB01, coverB11, coverTf);
      float refC = coverPickBest(c00, c10, c01, c11, coverB00, coverB10, coverB01, coverB11, coverTf);

      float ca = 0.0, ka = 0.0, ea = 0.0;
      if (uCountryOpacity > 0.001 && (c00 != c10 || c00 != c01 || c00 != c11)) {
        ca = coverStroke(c00 == refC, c10 == refC, c01 == refC, c11 == refC, coverB00, coverB10, coverB01, coverB11, coverTf, uCountryWidth, coverDxzDx, coverDxzDy);
      }
      if (uCountyOpacity > 0.001 && (k00 != k10 || k00 != k01 || k00 != k11)) {
        ka = coverStroke(k00 == refK, k10 == refK, k01 == refK, k11 == refK, coverB00, coverB10, coverB01, coverB11, coverTf, uCountyWidth, coverDxzDx, coverDxzDy) * (1.0 - ca);
      }
      if (uEstateOpacity > 0.001) {
        ea = coverStroke(l00 == refL, l10 == refL, l01 == refL, l11 == refL, coverB00, coverB10, coverB01, coverB11, coverTf, uEstateWidth, coverDxzDx, coverDxzDy) * (1.0 - max(ca, ka));
      }
      if (ea > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uEstateColor, ea * uEstateOpacity);
      if (ka > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uCountyColor, ka * uCountyOpacity);
      if (ca > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uCountryColor, ca * uCountryOpacity);
    }

    // Lineage-on-selection highlight (outer to inner so innermost gold dominates; includes coastal edges).
    if (uLineageCount > 0) {
      float rk00 = floor(texture2D(uRegionLens, coverRegUv(coverId00)).g * 255.0 + 0.5);
      float rk10 = floor(texture2D(uRegionLens, coverRegUv(coverId10)).g * 255.0 + 0.5);
      float rk01 = floor(texture2D(uRegionLens, coverRegUv(coverId01)).g * 255.0 + 0.5);
      float rk11 = floor(texture2D(uRegionLens, coverRegUv(coverId11)).g * 255.0 + 0.5);
      if (rk00 != rk10 || rk00 != rk01 || rk00 != rk11) {
        float s0 = min(rk00, rk10), s1 = max(rk00, rk10);
        float s2 = min(rk01, rk11), s3 = max(rk01, rk11);
        float t0 = min(s0, s2), t2 = max(s0, s2);
        float t1 = min(s1, s3), t3 = max(s1, s3);
        float m1 = min(t1, t2), m2 = max(t1, t2);
        float linCountF = float(uLineageCount);
        if (m1 > t0) gl_FragColor.rgb = coverBlendLineage(gl_FragColor.rgb, m1, linCountF, rk00, rk10, rk01, rk11, coverB00, coverB10, coverB01, coverB11, coverTf, coverDxzDx, coverDxzDy);
        if (m2 > m1) gl_FragColor.rgb = coverBlendLineage(gl_FragColor.rgb, m2, linCountF, rk00, rk10, rk01, rk11, coverB00, coverB10, coverB01, coverB11, coverTf, coverDxzDx, coverDxzDy);
        if (t3 > m2) gl_FragColor.rgb = coverBlendLineage(gl_FragColor.rgb, t3, linCountF, rk00, rk10, rk01, rk11, coverB00, coverB10, coverB01, coverB11, coverTf, coverDxzDx, coverDxzDy);
      }
    }
  } else if (minB < 0.96 * uCoverTexelSize) {
    // Border passes close to a texel center so all 4 corners lie on one side; step 1 texel downhill in B to find the neighbor region.
    float dB = mix(mix(coverB00, coverB10, coverTf.x), mix(coverB01, coverB11, coverTf.x), coverTf.y);
    vec2 grad = vec2(
      mix(coverB10 - coverB00, coverB11 - coverB01, coverTf.y),
      mix(coverB01 - coverB00, coverB11 - coverB10, coverTf.x)
    ) / uCoverTexelSize;
    float gLen = length(grad);
    vec2 stepDir = gLen > 1e-4 ? -(grad / gLen) : vec2(0.0);
    float bPerCssPx = length(vec2(dot(grad, coverDxzDx), dot(grad, coverDxzDy))) * uDpr;
    float unitPerCssPx = gLen > 1e-4
      ? bPerCssPx / gLen
      : max(length(coverDxzDx), length(coverDxzDy)) * uDpr;
    float distCssPx = dB / max(max(bPerCssPx, unitPerCssPx), 1e-5);
    if (distCssPx < 3.0) {
      vec2 probeW = vTerrainWorldPos.xz + stepDir * (dB + uCoverTexelSize * 0.55);
      vec2 probeUv = clamp((probeW - uCoverOrigin) / uCoverTexelSize * uCoverInvSize, vec2(0.0), vec2(1.0));
      vec4 sAcross = texture2D(uCoverMap, probeUv);
      float acrossId = coverDecode16(sAcross.r, sAcross.g);
      float myId = coverId00;
      if (acrossId != myId) {
        if (myId > 0.5 && acrossId > 0.5) {
          vec4 pMy = texture2D(uRegionParents, coverRegUv(myId));
          vec4 pAc = texture2D(uRegionParents, coverRegUv(acrossId));
          float cMy = coverDecode16(pMy.r, pMy.g);
          float cAc = coverDecode16(pAc.r, pAc.g);
          float kMy = coverDecode16(pMy.b, pMy.a);
          float kAc = coverDecode16(pAc.b, pAc.a);
          float w = 0.0;
          float op = 0.0;
          vec3 col = uEstateColor;
          if (cMy != cAc && uCountryOpacity > 0.001) { w = uCountryWidth; op = uCountryOpacity; col = uCountryColor; }
          else if (kMy != kAc && uCountyOpacity > 0.001) { w = uCountyWidth; op = uCountyOpacity; col = uCountyColor; }
          else if (uEstateOpacity > 0.001) { w = uEstateWidth; op = uEstateOpacity; col = uEstateColor; }
          if (op > 0.001) {
            float halfW = w * 0.5;
            float aa = 0.55 / uDpr;
            float a = 1.0 - smoothstep(max(0.0, halfW - aa), halfW + aa, distCssPx);
            if (a > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, col, a * op);
          }
        }
        if (uLineageCount > 0) {
          float rkMy = floor(texture2D(uRegionLens, coverRegUv(myId)).g * 255.0 + 0.5);
          float rkAc = floor(texture2D(uRegionLens, coverRegUv(acrossId)).g * 255.0 + 0.5);
          if (rkMy != rkAc) {
            float idx = float(uLineageCount) - max(rkMy, rkAc);
            float lw = idx < 0.5 ? 2.6 : (idx < 1.5 ? 1.9 : 1.4);
            float lo = idx < 0.5 ? 0.95 : (idx < 1.5 ? 0.65 : 0.42);
            vec3 lc = idx < 0.5 ? uLineageCol0 : (idx < 1.5 ? uLineageCol1 : uLineageCol2);
            float halfW = lw * 0.5;
            float aa = 0.55 / uDpr;
            float la = 1.0 - smoothstep(max(0.0, halfW - aa), halfW + aa, distCssPx);
            if (la > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, lc, la * lo);
          }
        }
      }
    }
  }
}
if (uSelectedHex.z > 0.5) {
  float hsd = coverHexSd(vTerrainWorldPos.xz - uSelectedHex.xy);
  float hFw = max(length(vec2(dFdx(hsd), dFdy(hsd))) * uDpr, uUpp * 0.5);
  if (vTerrainWorldPos.y > ${(SEA_Y + 0.005).toFixed(4)}) {
    float hDistPx = abs(hsd) / max(hFw, 1e-5);
    float hHalfW = uCountryWidth * 0.55;
    float hAa = 0.55 / uDpr;
    float ha = 1.0 - smoothstep(max(0.0, hHalfW - hAa), hHalfW + hAa, hDistPx);
    if (ha > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uSelectedHexColor, ha * 0.95);
  }
}
#include <tonemapping_fragment>`,
      )
  }

  return {
    regionById,
    setView,
    setLighting,
    setLineage,
    setSelectedHex,
    dispose() {
      coverTex.dispose()
      metaTex.dispose()
      regionCoverTex.dispose()
      parentsTex.dispose()
      lensTex.dispose()
      noiseTex.dispose()
    },
  }
}
