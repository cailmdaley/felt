// GPU terrain cover shader injected via `onBeforeCompile` into the terrain
// MeshStandardMaterial:
//   - screen-space derivative crag faceting over indexed smooth normals
//   - zero-cost day/night switch via `uNight` between static day & night base colors
//   - per-fragment country HSL tint from the cover map + regionMeta texture
//   - zero-vertex-recolour lens dimming & shared/search highlight via `uRegionLens`
//   - analytical sub-texel anti-aliased borders at 3 depths (country, county, estate)
//   - uniform-driven lineage-on-selection highlight (`uLineageAnc[8]` pre/post ranges)

import * as THREE from 'three'
import { K, TIER0, TIER2 } from './camera.js'
import {
  COVER_MAX_BORDER_DIST,
  COVER_REGION_TEX_WIDTH,
  type CoverMapData,
  type CoverRegionEntry,
} from './coverMap.js'
import { SEA_Y } from './geomorphology.js'
import { REGION_UPP } from './lod.js'
import { CONTOUR_BASE, CONTOUR_INTERVAL } from './relief.js'
import type { LensState, PickOwner, TileOwner } from './types.js'

export const COUNTRY_BORDER = { color: '#4a3624', night: '#d9c69c' } as const
export const COUNTY_BORDER = { color: '#5c4632', night: '#c4b28a' } as const
export const ESTATE_BORDER = { color: '#634f3b', night: '#a89979' } as const
export const CONTOUR_LINE = { color: '#3f2f1e', night: '#d2c29b' } as const

export const MAX_LINEAGE_ANCESTORS = 8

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
  /** Update zoom-dependent uniforms (`upp`, device pixel ratio, border widths, and contour visibility). */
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

  const lineageArr = Array.from({ length: MAX_LINEAGE_ANCESTORS }, () => new THREE.Vector2(0, 0))

  let curUpp = 0.09
  let curDpr = 1.0
  let curNight = false
  let curLens: LensState | null = null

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
    uContourColor: { value: new THREE.Color(CONTOUR_LINE.color) },
    uContourMajorOpacity: { value: 0.0 },
    uContourMinorOpacity: { value: 0.0 },
    uContourDpr: { value: curDpr },
    uLineageCount: { value: 0 },
    uLineageAnc: { value: lineageArr },
    uLineageCol0: { value: new THREE.Color('#ffd369') },
    uLineageCol1: { value: new THREE.Color('#e8b85a') },
    uLineageCol2: { value: new THREE.Color('#d4a64e') },
  }

  function syncBorders(): void {
    const upp = curUpp
    const lens = curLens
    const night = curNight
    uniforms.uUpp.value = upp
    uniforms.uCountryWidth.value = countryBorderWidth(upp)
    uniforms.uCountyWidth.value = countyBorderWidth(upp)
    uniforms.uCountryOpacity.value = upp <= TIER0 ? (lens ? 0.12 : night ? 0.82 : 0.88) : 0.0
    uniforms.uCountyOpacity.value = upp <= REGION_UPP ? (lens ? 0.08 : night ? 0.38 : 0.44) : 0.0
    uniforms.uEstateOpacity.value = upp <= TIER2 ? (lens ? 0.05 : night ? 0.18 : 0.22) : 0.0
    uniforms.uCountryColor.value.set(night ? COUNTRY_BORDER.night : COUNTRY_BORDER.color)
    uniforms.uCountyColor.value.set(night ? COUNTY_BORDER.night : COUNTY_BORDER.color)
    uniforms.uEstateColor.value.set(night ? ESTATE_BORDER.night : ESTATE_BORDER.color)
    uniforms.uContourColor.value.set(night ? CONTOUR_LINE.night : CONTOUR_LINE.color)
    uniforms.uContourDpr.value = curDpr
    // Contours at `0.6 + 0.5*j`: every second ring (1.1, 2.1, 3.1, ...) at continent zoom,
    // every ring from region zoom in, fainter at district/street zoom, none at world zoom.
    const lensScale = lens ? 0.35 : 1.0
    if (upp > TIER0) {
      uniforms.uContourMajorOpacity.value = 0.0
      uniforms.uContourMinorOpacity.value = 0.0
    } else if (upp > REGION_UPP) {
      uniforms.uContourMajorOpacity.value = (night ? 0.3 : 0.38) * lensScale
      uniforms.uContourMinorOpacity.value = 0.0
    } else if (upp > TIER2) {
      uniforms.uContourMajorOpacity.value = (night ? 0.36 : 0.44) * lensScale
      uniforms.uContourMinorOpacity.value = (night ? 0.24 : 0.3) * lensScale
    } else {
      uniforms.uContourMajorOpacity.value = (night ? 0.24 : 0.3) * lensScale
      uniforms.uContourMinorOpacity.value = (night ? 0.16 : 0.2) * lensScale
    }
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
    const n = Math.min(MAX_LINEAGE_ANCESTORS, ancestors.length)
    uniforms.uLineageCount.value = n
    for (let i = 0; i < n; i++) {
      lineageArr[i].set(ancestors[i].pre, ancestors[i].post)
    }
  }

  mat.customProgramCacheKey = () => 'terrain-cover-v2'
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute vec3 aNightColor;
varying vec3 vTerrainWorldPos;
varying vec3 vNightColor;`,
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
uniform vec3 uContourColor;
uniform float uContourMajorOpacity;
uniform float uContourMinorOpacity;
uniform float uContourDpr;
uniform int uLineageCount;
uniform vec2 uLineageAnc[${MAX_LINEAGE_ANCESTORS}];
uniform vec3 uLineageCol0;
uniform vec3 uLineageCol1;
uniform vec3 uLineageCol2;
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

// Analytical sub-texel anti-aliased stroke along the zero-crossing of bilinearly interpolated signed border distance.
float coverStroke(
  bool s00, bool s10, bool s01, bool s11,
  float b00, float b10, float b01, float b11,
  vec2 tf, float widthCssPx
) {
  if (s00 == s10 && s00 == s01 && s00 == s11) return 0.0;
  float sd00 = s00 ? b00 : -b00;
  float sd10 = s10 ? b10 : -b10;
  float sd01 = s01 ? b01 : -b01;
  float sd11 = s11 ? b11 : -b11;
  float sd = mix(mix(sd00, sd10, tf.x), mix(sd01, sd11, tf.x), tf.y);
  float dSdDx = mix(sd10 - sd00, sd11 - sd01, tf.y) / uCoverTexelSize;
  float dSdDz = mix(sd01 - sd00, sd11 - sd10, tf.x) / uCoverTexelSize;
  float sdPerCssPx = length(vec2(dSdDx * uUpp, dSdDz * uUpp * ${K.toFixed(4)}));
  float distCssPx = abs(sd) / max(sdPerCssPx, 1e-5);
  // Clamp half-width inside the 2x2 texel cell footprint so strokes never clip at cell edges at far zoom.
  float maxHalfPx = 0.46 * uCoverTexelSize / max(uUpp, 1e-4);
  float halfW = min(widthCssPx * 0.5, maxHalfPx);
  float aa = 0.55 / uContourDpr;
  return 1.0 - smoothstep(max(0.0, halfW - aa), halfW + aa, distCssPx);
}

// Anti-aliased elevation contour stroke at h0 + interval * m for integer m >= 0.
float coverContour(float hAbove, float h0, float interval, float widthCssPx) {
  if (hAbove < h0 - 0.12) return 0.0;
  float fw = length(vec2(dFdx(hAbove), dFdy(hAbove)));
  if (fw < 1e-5) return 0.0;
  float fwCss = fw * uContourDpr;
  float idx = max(0.0, floor((hAbove - h0) / interval + 0.5));
  float dh = abs(hAbove - (h0 + idx * interval));
  float distCssPx = dh / max(fwCss, 1e-4);
  float slopeMask = smoothstep(0.0015, 0.009, fwCss);
  float halfW = widthCssPx * 0.5;
  float aa = 0.65 / uContourDpr;
  return (1.0 - smoothstep(max(0.0, halfW - aa), halfW + aa, distCssPx)) * slopeMask;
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

  // Sub-texel region id matching the exact border zero-crossing so country tint never staircases.
  float nearId = coverTf.x < 0.5 ? (coverTf.y < 0.5 ? coverId00 : coverId01) : (coverTf.y < 0.5 ? coverId10 : coverId11);
  coverExactId = nearId;
  if (coverId00 != nearId || coverId10 != nearId || coverId01 != nearId || coverId11 != nearId) {
    float otherId = coverId00 != nearId ? coverId00 : (coverId10 != nearId ? coverId10 : (coverId01 != nearId ? coverId01 : coverId11));
    float sdNear = mix(
      mix(coverId00 == nearId ? coverB00 : -coverB00, coverId10 == nearId ? coverB10 : -coverB10, coverTf.x),
      mix(coverId01 == nearId ? coverB01 : -coverB01, coverId11 == nearId ? coverB11 : -coverB11, coverTf.x),
      coverTf.y
    );
    coverExactId = sdNear >= 0.0 ? nearId : otherId;
  }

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
        `{
  float contourH = vTerrainWorldPos.y - (${SEA_Y.toFixed(4)});
  if (contourH > ${(CONTOUR_BASE - 0.1).toFixed(4)} && (uContourMajorOpacity > 0.001 || uContourMinorOpacity > 0.001)) {
    float cStep = ${(CONTOUR_INTERVAL * 2).toFixed(4)};
    float cMaj = uContourMajorOpacity > 0.001
      ? coverContour(contourH, ${(CONTOUR_BASE + CONTOUR_INTERVAL).toFixed(4)}, cStep, 1.15) * uContourMajorOpacity
      : 0.0;
    float cMin = uContourMinorOpacity > 0.001
      ? coverContour(contourH, ${CONTOUR_BASE.toFixed(4)}, cStep, 0.85) * uContourMinorOpacity
      : 0.0;
    float cAlpha = max(cMaj, cMin);
    if (cAlpha > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uContourColor, cAlpha);
  }
}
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

      float refL = coverTf.x < 0.5 ? (coverTf.y < 0.5 ? l00 : l01) : (coverTf.y < 0.5 ? l10 : l11);
      float refK = coverTf.x < 0.5 ? (coverTf.y < 0.5 ? k00 : k01) : (coverTf.y < 0.5 ? k10 : k11);
      float refC = coverTf.x < 0.5 ? (coverTf.y < 0.5 ? c00 : c01) : (coverTf.y < 0.5 ? c10 : c11);

      float ca = 0.0, ka = 0.0, ea = 0.0;
      if (uCountryOpacity > 0.001 && (c00 != c10 || c00 != c01 || c00 != c11)) {
        ca = coverStroke(c00 == refC, c10 == refC, c01 == refC, c11 == refC, coverB00, coverB10, coverB01, coverB11, coverTf, uCountryWidth);
      }
      if (uCountyOpacity > 0.001 && (k00 != k10 || k00 != k01 || k00 != k11)) {
        ka = coverStroke(k00 == refK, k10 == refK, k01 == refK, k11 == refK, coverB00, coverB10, coverB01, coverB11, coverTf, uCountyWidth) * (1.0 - ca);
      }
      if (uEstateOpacity > 0.001) {
        ea = coverStroke(l00 == refL, l10 == refL, l01 == refL, l11 == refL, coverB00, coverB10, coverB01, coverB11, coverTf, uEstateWidth) * (1.0 - max(ca, ka));
      }
      if (ea > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uEstateColor, ea * uEstateOpacity);
      if (ka > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uCountyColor, ka * uCountyOpacity);
      if (ca > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, uCountryColor, ca * uCountryOpacity);
    }

    // Lineage-on-selection highlight (outer to inner so innermost gold dominates; includes coastal edges).
    if (uLineageCount > 0) {
      for (int idx = ${MAX_LINEAGE_ANCESTORS - 1}; idx >= 0; idx--) {
        if (idx >= uLineageCount) continue;
        vec2 anc = uLineageAnc[idx];
        bool i00 = coverId00 >= anc.x && coverId00 <= anc.y;
        bool i10 = coverId10 >= anc.x && coverId10 <= anc.y;
        bool i01 = coverId01 >= anc.x && coverId01 <= anc.y;
        bool i11 = coverId11 >= anc.x && coverId11 <= anc.y;
        float lw = idx == 0 ? 2.6 : (idx == 1 ? 1.9 : 1.4);
        float lo = idx == 0 ? 0.95 : (idx == 1 ? 0.65 : 0.42);
        vec3 lc = idx == 0 ? uLineageCol0 : (idx == 1 ? uLineageCol1 : uLineageCol2);
        float la = coverStroke(i00, i10, i01, i11, coverB00, coverB10, coverB01, coverB11, coverTf, lw);
        if (la > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, lc, la * lo);
      }
    }
  } else if (minB < 0.24) {
    // Border passes close to a texel center so all 4 corners lie on one side; step 1 texel downhill in B to find the neighbor region.
    float dB = mix(mix(coverB00, coverB10, coverTf.x), mix(coverB01, coverB11, coverTf.x), coverTf.y);
    float dBdx = mix(coverB10 - coverB00, coverB11 - coverB01, coverTf.y) / uCoverTexelSize;
    float dBdz = mix(coverB01 - coverB00, coverB11 - coverB10, coverTf.x) / uCoverTexelSize;
    float bPerCssPx = length(vec2(dBdx * uUpp, dBdz * uUpp * ${K.toFixed(4)}));
    float distCssPx = dB / max(bPerCssPx, uUpp);
    if (distCssPx < 3.0) {
      vec2 grad = vec2(dBdx, dBdz);
      float gLen = length(grad);
      vec2 stepDir = gLen > 1e-4 ? -(grad / gLen) : vec2(0.0);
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
            float aa = 0.55 / uContourDpr;
            float a = 1.0 - smoothstep(max(0.0, halfW - aa), halfW + aa, distCssPx);
            if (a > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, col, a * op);
          }
        }
        if (uLineageCount > 0) {
          for (int idx = ${MAX_LINEAGE_ANCESTORS - 1}; idx >= 0; idx--) {
            if (idx >= uLineageCount) continue;
            vec2 anc = uLineageAnc[idx];
            bool inMy = myId >= anc.x && myId <= anc.y;
            bool inAc = acrossId >= anc.x && acrossId <= anc.y;
            if (inMy == inAc) continue;
            float lw = idx == 0 ? 2.6 : (idx == 1 ? 1.9 : 1.4);
            float lo = idx == 0 ? 0.95 : (idx == 1 ? 0.65 : 0.42);
            vec3 lc = idx == 0 ? uLineageCol0 : (idx == 1 ? uLineageCol1 : uLineageCol2);
            float halfW = lw * 0.5;
            float aa = 0.55 / uContourDpr;
            float la = 1.0 - smoothstep(max(0.0, halfW - aa), halfW + aa, distCssPx);
            if (la > 0.001) gl_FragColor.rgb = mix(gl_FragColor.rgb, lc, la * lo);
          }
        }
      }
    }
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
    dispose() {
      coverTex.dispose()
      metaTex.dispose()
      parentsTex.dispose()
      lensTex.dispose()
    },
  }
}
