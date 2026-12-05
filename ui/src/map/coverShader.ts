// GPU terrain cover shader injected via `onBeforeCompile` into the terrain
// MeshStandardMaterial:
//   - screen-space derivative crag faceting over indexed smooth normals
//   - zero-cost day/night switch via `uNight` between static day & night base colors
//   - per-fragment country HSL tint from the cover map + regionMeta texture
//   - zero-vertex-recolour lens dimming & shared/search highlight via `uRegionLens`
//   - analytical sub-texel anti-aliased borders at 3 depths (country, county, estate)
//   - uniform-driven continuous near/far terrain geomorph via `aFarY` + `uLodMorph`
//   - per-region texture-encoded lineage-on-selection highlight (arbitrary depth in `uRegionLens.g`)
//   - uniform-driven thin gold L3 hex outline around a selected fiber (`uSelectedHex`)

import * as THREE from 'three'
import { TIER0, TIER2 } from './camera.js'
import {
  COVER_MAX_BORDER_DIST,
  COVER_REGION_TEX_WIDTH,
  type CoverMapData,
  type CoverRegionEntry,
} from './coverMap.js'
import { SEA_Y } from './geomorphology.js'
import { RADIUS } from './layout.js'
import { REGION_UPP, terrainLodMorph } from './lod.js'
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
  /** Dispose the cover, region metadata, parent, and lens textures. */
  dispose(): void
}

function makeDataTex(data: Uint8Array, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.UnsignedByteType)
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
  const metaTex = makeDataTex(cover.regionMeta, COVER_REGION_TEX_WIDTH, cover.regionRows)
  const parentsTex = makeDataTex(cover.regionParents, COVER_REGION_TEX_WIDTH, cover.regionRows)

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
    uRegionParents: { value: parentsTex },
    uRegionLens: { value: lensTex },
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
    uniforms.uCountryOpacity.value = upp <= TIER0 ? (lens ? 0.12 : night ? 0.82 : 0.88) : 0.0
    uniforms.uCountyOpacity.value = upp <= REGION_UPP ? (lens ? 0.08 : night ? 0.38 : 0.44) : 0.0
    uniforms.uEstateOpacity.value = upp <= TIER2 ? (lens ? 0.05 : night ? 0.15 : 0.19) : 0.0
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

  mat.customProgramCacheKey = () => 'terrain-cover-v4'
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
uniform sampler2D uRegionParents;
uniform sampler2D uRegionLens;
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
`,
      )
      .replace(
        '#include <color_fragment>',
        `vec3 coverBase = mix(vColor.rgb * vColor.rgb, vNightColor * vNightColor, uNight);
float coverId00 = 0.0, coverId10 = 0.0, coverId01 = 0.0, coverId11 = 0.0;
float coverB00 = 1.0, coverB10 = 1.0, coverB01 = 1.0, coverB11 = 1.0;
vec2 coverTf = vec2(0.0);
float coverExactId = 0.0;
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

  // Country HSL tint on land above sea level.
  if (coverExactId > 0.5 && vTerrainWorldPos.y > ${(SEA_Y + 0.01).toFixed(4)}) {
    vec4 meta = texture2D(uRegionMeta, coverRegUv(coverExactId));
    float dH = (meta.r * 2.0 - 1.0) * 0.25;
    float dS = meta.g * 2.0 - 1.0;
    float dL = meta.b * 2.0 - 1.0;
    if (abs(dH) > 1e-4 || abs(dS) > 1e-4 || abs(dL) > 1e-4) {
      vec3 hsl = coverRgb2Hsl(coverBase);
      hsl.x = fract(hsl.x + dH + 1.0);
      hsl.y = clamp(hsl.y * (1.0 + dS), 0.0, 1.0);
      hsl.z = clamp(hsl.z * (1.0 + dL), 0.0, 1.0);
      coverBase = coverHsl2Rgb(hsl);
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
        '#include <normal_fragment_begin>',
        `#include <normal_fragment_begin>
vec3 tFaceRaw = cross(dFdx(vTerrainWorldPos), dFdy(vTerrainWorldPos));
float tFaceLen = length(tFaceRaw);
if (tFaceLen > 1e-7) {
  vec3 tFaceW = tFaceRaw / tFaceLen;
  if (tFaceW.y < 0.0) tFaceW = -tFaceW;
  float tHAbove = vTerrainWorldPos.y - (${SEA_Y.toFixed(4)});
  float tFlatW = (tFaceW.y < 0.84 || (tHAbove > 1.15 && tFaceW.y < 0.92)) ? 0.56 : 0.06;
  vec3 tFaceV = normalize((viewMatrix * vec4(tFaceW, 0.0)).xyz);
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
      parentsTex.dispose()
      lensTex.dispose()
    },
  }
}
