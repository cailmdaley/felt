// Continuous Grid-Free Jittered-Delaunay Terrain Mesh, Coastal Bathymetry Apron,
// Alpine Tarn Lake Mesh & Organic Drainage River Ribbon.
import * as THREE from 'three'
import type { CoverMapData } from './coverMap.js'
import { attachCoverShader, type CoverShaderController } from './coverShader.js'
import { compactChunkIndices, terrainLodMorph, useFarTerrain } from './lod.js'
import { RIVER_LOOK, SUMMIT_LOOK } from './lookTuning.js'
import {
  FAR_TERRAIN_MAX_ERR,
  SEA_Y,
  fbm2,
  noise2,
  riverWaterArrays,
  riverWorldFade,
  riverZoomFactor,
  terrainArrays,
  type RiverWaterArrays,
  type TerrainArrays,
  type TerrainArraysOptions,
} from './terrainArrays.js'
import type {
  BiomeId,
  BiomePalette,
  LensState,
  PickOwner,
  SchemePalette,
} from './types.js'

export {
  FAR_TERRAIN_MAX_ERR,
  SEA_Y,
  fbm2,
  noise2,
  riverWaterArrays,
  riverWorldFade,
  riverZoomFactor,
  terrainArrays,
  type RiverWaterArrays,
  type TerrainArrays,
  type TerrainArraysOptions,
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1)
  return t * t * (3 - 2 * t)
}

/** Seamless subtle world-space turf/granite micro-grain texture (no baked hex borders). */
export function makeTerrainDetailTexture(renderer: THREE.WebGLRenderer): THREE.CanvasTexture {
  const S = 128
  const c = document.createElement('canvas')
  c.width = c.height = S
  const ctx = c.getContext('2d')!
  ctx.fillStyle = '#f6f6f2'
  ctx.fillRect(0, 0, S, S)
  let a = 424242 >>> 0
  const rnd = (): number => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  for (let i = 0; i < 420; i++) {
    const x = Math.floor(rnd() * S)
    const y = Math.floor(rnd() * S)
    ctx.fillStyle = rnd() > 0.5 ? 'rgba(255,255,248,0.13)' : 'rgba(105,120,114,0.11)'
    ctx.fillRect(x, y, 2, 2)
  }
  const tex = new THREE.CanvasTexture(c)
  tex.colorSpace = THREE.SRGBColorSpace
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping
  tex.minFilter = THREE.LinearMipmapLinearFilter
  tex.magFilter = THREE.LinearFilter
  tex.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy())
  return tex
}

export interface TerrainColorPalettes {
  day: { scheme: SchemePalette; biomes: Record<BiomeId, BiomePalette> }
  night: { scheme: SchemePalette; biomes: Record<BiomeId, BiomePalette> }
}

export interface ErodedTerrainResult {
  mesh: THREE.Mesh
  shoalMesh: THREE.Mesh
  lakeMesh: THREE.Mesh | null
  cover: CoverShaderController
  updateColors(
    p: SchemePalette,
    bp: Record<BiomeId, BiomePalette>,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
  /** Compact visible 24-unit terrain & shoal chunks for the current zoom and ground bounds into one draw call each. */
  updateVisibleChunks(
    upp: number,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
  ): { terrainTris: number; shoalTris: number }
  triCount: number
  farTriCount: number
}

export interface RiverWaterResult {
  mesh: THREE.Mesh
  /** Update zoom-dependent river width thinning, tributary hierarchy fade, and emissive softening. */
  setView(upp: number): void
  updateColors(
    p: SchemePalette,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
}

/** Bake untinted elevation/biome/cliff/snow vertex base colours (gamma-2.0 encoded Uint8) once per world load. */
function bakeBaseColors(
  a: TerrainArrays,
  p: SchemePalette,
  bp: Record<BiomeId, BiomePalette>,
  night: boolean,
  out: Uint8Array,
): void {
  const { vBiomeIdx, vHAbove, vHNorm, vSlope, vAo, vRiverMix, vFlags, vNoise, vFine, vStrata } = a
  const totalVerts = a.positions.length / 3
  const cTmp = new THREE.Color()
  const cCliff = new THREE.Color()
  const cShallow = new THREE.Color(p.shallow)
  const cRiverBed = new THREE.Color(night ? '#263844' : '#4a5a5c')
  const makePal = (src: BiomePalette) => ({
    sand: new THREE.Color(src.sand),
    granite: new THREE.Color(src.granite),
    slate: new THREE.Color(src.slate),
    snow: new THREE.Color(src.snow),
    valley: new THREE.Color(src.valley),
    meadow: new THREE.Color(src.meadow),
    land: new THREE.Color(src.land),
    highland: new THREE.Color(src.highland),
    alpine: new THREE.Color(src.alpine),
  })
  const pals = [makePal(bp.mediterranean), makePal(bp.temperate), makePal(bp.savanna), makePal(bp.nordic)]

  for (let i = 0; i < totalVerts; i++) {
    const pal = pals[vBiomeIdx[i]]
    const hAbove = vHAbove[i]
    const hn = vHNorm[i]
    const sl = vSlope[i]
    const flags = vFlags[i]
    const isLand = (flags & 2) !== 0
    const isLakeBed = (flags & 1) !== 0
    const rMix = vRiverMix[i]
    const nVal = vNoise[i]
    const fineN = vFine[i]

    if (!isLand || hAbove <= 0.01) {
      const tShore = smoothstep(-0.34, 0.02, hAbove)
      cTmp.copy(cShallow).lerp(pal.sand, tShore * 0.85)
    } else {
      const hnMod = clamp(hn + nVal * 0.055, 0, 1.2)
      cTmp.copy(pal.valley).lerp(pal.land, clamp(hnMod / 0.16, 0, 1))
      if (hnMod > 0.13) {
        cTmp.lerp(pal.meadow, clamp((hnMod - 0.13) / 0.16, 0, 1) * (0.62 + nVal * 0.28))
      }
      if (hnMod > 0.27) {
        cTmp.lerp(pal.highland, clamp((hnMod - 0.27) / 0.2, 0, 1))
      }
      if (hnMod > 0.44) {
        cTmp.lerp(pal.alpine, clamp((hnMod - 0.44) / 0.22, 0, 1))
      }
      if (hAbove < 0.16 && sl < 0.58) {
        const sandW = (1 - hAbove / 0.16) * (1 - sl / 0.58) * 0.92
        cTmp.lerp(pal.sand, sandW)
      }
      if (rMix > 0.04 && !isLakeBed) {
        cTmp.lerp(pal.valley, clamp(rMix * 0.65, 0, 0.65))
        if (rMix > 0.55) {
          cTmp.lerp(cRiverBed, clamp((rMix - 0.55) * 0.85, 0, RIVER_LOOK.bedTintMax))
        }
      }
      if (isLakeBed) {
        cTmp.lerp(cRiverBed, 0.58)
      }
      if (sl > 0.34 || (hn > 0.52 && hAbove > 1.45)) {
        const slopeRock = clamp((sl - 0.34) / 0.4, 0, 1)
        const altRock = clamp((hn - 0.52) / 0.26, 0, 1) * 0.72
        const rockT = Math.max(slopeRock, altRock) * 0.95
        const slateT = clamp((sl - 0.55) / 0.62, 0, 1)
        cCliff.copy(pal.granite).lerp(pal.slate, slateT)
        cCliff.multiplyScalar(vStrata[i])
        cTmp.lerp(cCliff, rockT)
      }
      if (hn > SUMMIT_LOOK.vertexSnowHn && hAbove > SUMMIT_LOOK.vertexSnowHAbove) {
        const snowElev = clamp((hn - SUMMIT_LOOK.vertexSnowHn) / 0.2, 0, 1)
        const snowHold = clamp(1 - (sl - 0.42) / 0.62, 0, 1)
        const snowW = clamp(snowElev * (0.28 + 0.72 * snowHold), 0, 1)
        cTmp.lerp(pal.snow, snowW)
      }
      cTmp.multiplyScalar(vAo[i] * (1 + fineN * 0.036))
    }

    // Gamma-2.0 encode into Uint8 so dark night slopes retain 16-bit shadow precision at half the GPU memory.
    out[i * 3] = Math.round(Math.sqrt(clamp(cTmp.r, 0, 1)) * 255)
    out[i * 3 + 1] = Math.round(Math.sqrt(clamp(cTmp.g, 0, 1)) * 255)
    out[i * 3 + 2] = Math.round(Math.sqrt(clamp(cTmp.b, 0, 1)) * 255)
  }
}

/** The indexed, chunk-compacted land, shoal and lake meshes over terrain arrays, with GPU cover tint, borders, and derivative facets. */
export function buildDelaunayTerrain(
  a: TerrainArrays,
  coverData: CoverMapData,
  detailTexture: THREE.CanvasTexture | null = null,
  palettes?: TerrainColorPalettes,
): ErodedTerrainResult {
  const { positions, normals, uvs } = a
  const { owners: ownerList, shoalPos, shoalDist, shoalOwnerIdx } = a
  const totalVerts = positions.length / 3
  const shoalVertCount = shoalDist.length
  const dayColors = new Uint8Array(totalVerts * 3)
  const nightColors = new Uint8Array(totalVerts * 3)
  const shoalCol = new Float32Array(shoalVertCount * 4)

  let bakedDay = false
  let bakedNight = false
  if (palettes) {
    bakeBaseColors(a, palettes.day.scheme, palettes.day.biomes, false, dayColors)
    bakeBaseColors(a, palettes.night.scheme, palettes.night.biomes, true, nightColors)
    bakedDay = true
    bakedNight = true
  }

  const activeIndices = new Uint32Array(Math.max(a.indices.length, a.farIndices.length))
  activeIndices.set(a.indices)
  const indexAttr = new THREE.BufferAttribute(activeIndices, 1)
  indexAttr.setUsage(THREE.DynamicDrawUsage)

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('aFarY', new THREE.BufferAttribute(a.farY, 1))
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  const dayColorAttr = new THREE.BufferAttribute(dayColors, 3, true)
  const nightColorAttr = new THREE.BufferAttribute(nightColors, 3, true)
  geo.setAttribute('color', dayColorAttr)
  geo.setAttribute('aNightColor', nightColorAttr)
  geo.setIndex(indexAttr)
  geo.setDrawRange(0, a.indices.length)
  geo.computeBoundingSphere()

  const mat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    vertexColors: true,
    map: detailTexture,
    roughness: 0.88,
    metalness: 0.02,
  })
  const cover = attachCoverShader(mat, coverData)

  const mesh = new THREE.Mesh(geo, mat)
  mesh.castShadow = true
  mesh.receiveShadow = true
  mesh.frustumCulled = false
  mesh.userData.isTerrainMesh = true
  mesh.userData.tier = 'all'

  const shoalActiveIndices = new Uint32Array(Math.max(a.shoalIndices.length, a.shoalFarIndices.length))
  shoalActiveIndices.set(a.shoalIndices)
  const shoalIndexAttr = new THREE.BufferAttribute(shoalActiveIndices, 1)
  shoalIndexAttr.setUsage(THREE.DynamicDrawUsage)

  const shoalGeo = new THREE.BufferGeometry()
  shoalGeo.setAttribute('position', new THREE.BufferAttribute(shoalPos, 3))
  const shoalColAttr = new THREE.BufferAttribute(shoalCol, 4)
  shoalGeo.setAttribute('color', shoalColAttr)
  shoalGeo.setIndex(shoalIndexAttr)
  shoalGeo.setDrawRange(0, a.shoalIndices.length)
  const shoalMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
  })
  const shoalMesh = new THREE.Mesh(shoalGeo, shoalMat)
  shoalMesh.renderOrder = 1
  shoalMesh.frustumCulled = false
  shoalMesh.userData.tier = 'all'

  let terrainFarMode: boolean | null = null
  let terrainMask = new Uint8Array(Math.max(a.chunks.length, a.farChunks.length))
  let shoalMask = new Uint8Array(Math.max(a.shoalChunks.length, a.shoalFarChunks.length))

  function updateVisibleChunks(
    upp: number,
    minX: number,
    maxX: number,
    minZ: number,
    maxZ: number,
  ): { terrainTris: number; shoalTris: number } {
    const far = useFarTerrain(upp)
    const lodSwitched = far !== terrainFarMode
    if (lodSwitched) {
      terrainFarMode = far
      terrainMask.fill(2)
      shoalMask.fill(2)
    }

    const tChunks = far ? a.farChunks : a.chunks
    const tMaster = far ? a.farIndices : a.indices
    const tRes = compactChunkIndices(tMaster, tChunks, minX, maxX, minZ, maxZ, activeIndices, terrainMask, lodSwitched)
    if (tRes.changed) {
      geo.setDrawRange(0, tRes.count)
      if (tRes.count > 0) {
        indexAttr.clearUpdateRanges()
        indexAttr.addUpdateRange(0, tRes.count)
        indexAttr.needsUpdate = true
      }
    }

    const sChunks = far ? a.shoalFarChunks : a.shoalChunks
    const sMaster = far ? a.shoalFarIndices : a.shoalIndices
    const sRes = compactChunkIndices(sMaster, sChunks, minX, maxX, minZ, maxZ, shoalActiveIndices, shoalMask, lodSwitched)
    if (sRes.changed) {
      shoalGeo.setDrawRange(0, sRes.count)
      if (sRes.count > 0) {
        shoalIndexAttr.clearUpdateRanges()
        shoalIndexAttr.addUpdateRange(0, sRes.count)
        shoalIndexAttr.needsUpdate = true
      }
    }

    return { terrainTris: tRes.count / 3, shoalTris: sRes.count / 3 }
  }

  let lakeMesh: THREE.Mesh | null = null
  let lakeColAttr: THREE.BufferAttribute | null = null
  const lakeDepths = a.lake?.depths ?? null
  const lakeOwnerIdxs = a.lake?.ownerIdx ?? null
  const lakeVertCount = lakeDepths?.length ?? 0
  if (a.lake) {
    const lakeCol = new Float32Array(lakeVertCount * 3)
    const lakeGeo = new THREE.BufferGeometry()
    lakeGeo.setAttribute('position', new THREE.BufferAttribute(a.lake.pos, 3))
    lakeColAttr = new THREE.BufferAttribute(lakeCol, 3)
    lakeGeo.setAttribute('color', lakeColAttr)
    lakeGeo.computeVertexNormals()
    const lakeMat = new THREE.MeshStandardMaterial({
      color: '#ffffff',
      vertexColors: true,
      roughness: 0.14,
      metalness: 0.16,
      transparent: true,
      opacity: 0.93,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    })
    lakeMesh = new THREE.Mesh(lakeGeo, lakeMat)
    lakeMesh.receiveShadow = true
    lakeMesh.renderOrder = 1
    lakeMesh.userData.tier = 'all'
  }

  // ---------- Fast Sunlit Cartographic Color & Hover-Lens Updater ----------
  // Terrain day/night & lens colours are driven by GPU uniforms + the tiny per-region
  // lens texture in `cover`; this updater only refreshes the coastal shoal and lake meshes.
  const cTmp = new THREE.Color()
  const cGrey = new THREE.Color()
  const cShared = new THREE.Color()
  const cShallow = new THREE.Color()
  const cFoam = new THREE.Color()
  const cSea = new THREE.Color()
  const cLakeShallow = new THREE.Color()
  const cLakeDeep = new THREE.Color()
  const cShelf = new THREE.Color()
  const cFoamShallow = new THREE.Color()

  function updateColors(
    p: SchemePalette,
    bp: Record<BiomeId, BiomePalette>,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    // Lazy bake fallback when `palettes` was not supplied to `buildDelaunayTerrain`.
    if (!night && !bakedDay) {
      bakeBaseColors(a, p, bp, false, dayColors)
      dayColorAttr.needsUpdate = true
      bakedDay = true
    } else if (night && !bakedNight) {
      bakeBaseColors(a, p, bp, true, nightColors)
      nightColorAttr.needsUpdate = true
      bakedNight = true
    }

    // Update GPU uniforms + tiny per-region lens texture (no terrain vertex loop).
    cover.setLighting(night, lens, p.shared, matchesFn)

    cShallow.set(p.shallow)
    cFoam.set(p.foam)
    cSea.set(p.sea)
    cShared.set(p.shared)
    cLakeShallow.set(night ? '#2e6f82' : '#5ab7c2')
    cLakeDeep.set(night ? '#19445c' : '#35809c')

    // Precompute lens match status per unique owner once for shoal/lake vertices.
    const ownerHit = new Uint8Array(ownerList.length)
    if (lens) {
      for (let i = 0; i < ownerList.length; i++) {
        ownerHit[i] = matchesFn(ownerList[i]) ? 1 : 0
      }
    }

    const dimMul = night ? 0.18 : 0.26

    // Update coastal shoal & surf foam vertex colors
    const sArr = shoalColAttr.array as Float32Array
    cShelf.copy(cShallow).lerp(cSea, 0.56)
    cFoamShallow.copy(cFoam).lerp(cShallow, 0.62)
    for (let i = 0; i < shoalVertCount; i++) {
      const oIdx = shoalOwnerIdx[i]
      const owner = oIdx >= 0 ? ownerList[oIdx] : null
      const isHit = !lens || (oIdx >= 0 && ownerHit[oIdx] === 1)
      const dim = isHit ? 1 : night ? 0.22 : 0.3
      const sharedEdge = Boolean(owner?.shared && lens?.type === 'shared')
      const d = shoalDist[i]
      let alpha: number

      if (d <= 0.16) {
        const f = clamp(d / 0.16, 0, 1)
        cTmp.copy(cFoam).lerp(cFoamShallow, f)
        if (sharedEdge) cTmp.lerp(cShared, 0.44 - f * 0.12)
        alpha = ((night ? 0.48 : 0.78) * (1 - f) + (night ? 0.36 : 0.58) * f) * dim
      } else if (d <= 0.62) {
        const f = (d - 0.16) / 0.46
        cTmp.copy(cFoamShallow).lerp(cShallow, f)
        if (sharedEdge) cTmp.lerp(cShared, 0.32 - f * 0.1)
        alpha = ((night ? 0.36 : 0.58) * (1 - f) + (night ? 0.25 : 0.38) * f) * dim
      } else if (d <= 1.38) {
        const f = (d - 0.62) / 0.76
        cTmp.copy(cShallow).lerp(cShelf, f)
        if (sharedEdge) cTmp.lerp(cShared, 0.22 * (1 - f))
        alpha = ((night ? 0.25 : 0.38) * (1 - f) + (night ? 0.1 : 0.16) * f) * dim
      } else if (d <= 2.18) {
        const f = smoothstep(1.38, 2.18, d)
        cTmp.copy(cShelf).lerp(cSea, f)
        alpha = (night ? 0.1 : 0.16) * (1 - f) * dim
      } else {
        cTmp.copy(cSea)
        alpha = 0
      }

      if (lens && !isHit) {
        const lum = cTmp.r * 0.2126 + cTmp.g * 0.7152 + cTmp.b * 0.0722
        cGrey.setScalar(lum)
        cTmp.lerp(cGrey, 0.82).multiplyScalar(night ? 0.22 : 0.32)
      }
      sArr[i * 4] = cTmp.r
      sArr[i * 4 + 1] = cTmp.g
      sArr[i * 4 + 2] = cTmp.b
      sArr[i * 4 + 3] = alpha
    }
    shoalColAttr.needsUpdate = true

    // Update alpine tarn lake vertex colors
    if (lakeColAttr && lakeDepths && lakeOwnerIdxs) {
      const lArr = lakeColAttr.array as Float32Array
      for (let i = 0; i < lakeVertCount; i++) {
        const depth = lakeDepths[i]
        const dt = clamp(depth / 0.22, 0, 1)
        cTmp.copy(cLakeShallow).lerp(cLakeDeep, dt)
        if (depth < 0.045) {
          cTmp.lerp(cFoam, (1 - depth / 0.045) * (night ? 0.18 : 0.34))
        }
        if (lens) {
          const oIdx = lakeOwnerIdxs[i]
          const isHit = oIdx >= 0 && ownerHit[oIdx] === 1
          if (!isHit) {
            const lum = cTmp.r * 0.2126 + cTmp.g * 0.7152 + cTmp.b * 0.0722
            cGrey.setScalar(lum)
            cTmp.lerp(cGrey, 0.82).multiplyScalar(dimMul)
          }
        }
        lArr[i * 3] = cTmp.r
        lArr[i * 3 + 1] = cTmp.g
        lArr[i * 3 + 2] = cTmp.b
      }
      lakeColAttr.needsUpdate = true
    }
  }

  return { mesh, shoalMesh, lakeMesh, cover, updateColors, updateVisibleChunks, triCount: a.triCount, farTriCount: a.farTriCount }
}

/** The rivers' water mesh over its arrays, with zoom-aware thinning, far-terrain lift, and colouring. */
export function buildRiverWaterMesh(
  { positions, uvs, widths, farLift, owners }: RiverWaterArrays,
  riverTexture: THREE.CanvasTexture | null,
): RiverWaterResult {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  geo.setAttribute('aRiverHalfW', new THREE.BufferAttribute(widths, 1))
  geo.setAttribute('aFarLift', new THREE.BufferAttribute(farLift, 1))
  const colors = new Float32Array(positions.length)
  const colorAttr = new THREE.Float32BufferAttribute(colors, 3)
  geo.setAttribute('color', colorAttr)
  geo.computeVertexNormals()

  const uniforms = {
    uRiverZoom: { value: 0.0 },
    uRiverWorldFade: { value: 0.0 },
    uRiverFarTint: { value: new THREE.Vector3(...RIVER_LOOK.dayFarTint) },
    uLodMorph: { value: 0.0 },
  }

  const mat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    vertexColors: true,
    map: riverTexture || null,
    roughness: RIVER_LOOK.roughnessNearDay,
    metalness: 0.12,
    emissive: RIVER_LOOK.dayEmissive,
    emissiveIntensity: RIVER_LOOK.dayEmissiveIntensity,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })

  mat.customProgramCacheKey = () => 'river-water-v3'
  mat.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms)
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
attribute float aRiverHalfW;
attribute float aFarLift;
uniform float uLodMorph;
varying float vRiverHalfW;
varying float vRiverU;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
transformed.y += aFarLift * uLodMorph;
vRiverHalfW = aRiverHalfW;
#ifdef USE_UV
vRiverU = uv.x;
#else
vRiverU = 0.5;
#endif`,
      )
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
uniform float uRiverZoom;
uniform float uRiverWorldFade;
uniform vec3 uRiverFarTint;
varying float vRiverHalfW;
varying float vRiverU;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
float rBankDist = abs(vRiverU - 0.5) * 2.0;
float rOuter = mix(${RIVER_LOOK.outerNear.toFixed(3)}, ${RIVER_LOOK.outerFar.toFixed(3)}, uRiverZoom);
rOuter = mix(rOuter, ${RIVER_LOOK.outerWorld.toFixed(3)}, uRiverWorldFade);
float rInner = mix(${RIVER_LOOK.innerNear.toFixed(3)}, ${RIVER_LOOK.innerFar.toFixed(3)}, uRiverZoom);
float rProfile = 1.0 - smoothstep(rInner, rOuter, rBankDist);
float rProm = smoothstep(${RIVER_LOOK.prominenceLo.toFixed(3)}, ${RIVER_LOOK.prominenceHi.toFixed(3)}, vRiverHalfW);
float rScaleAlpha = mix(${RIVER_LOOK.alphaNear.toFixed(3)}, mix(${RIVER_LOOK.alphaFarMinor.toFixed(3)}, ${RIVER_LOOK.alphaFarMajor.toFixed(3)}, rProm), uRiverZoom);
float rWorldAlpha = mix(1.0, mix(${RIVER_LOOK.alphaWorldMinor.toFixed(3)}, ${RIVER_LOOK.alphaWorldMajor.toFixed(3)}, rProm), uRiverWorldFade);
float rDesat = clamp(uRiverZoom * ${RIVER_LOOK.farDesatMix.toFixed(3)} + uRiverWorldFade * ${RIVER_LOOK.worldDesatMix.toFixed(3)}, 0.0, 0.85);
float rLum = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(rLum) * uRiverFarTint, rDesat);
diffuseColor.a *= rProfile * rScaleAlpha * rWorldAlpha;
if (diffuseColor.a < 0.015) discard;`,
      )
  }

  const mesh = new THREE.Mesh(geo, mat)
  mesh.receiveShadow = true
  mesh.renderOrder = 2
  mesh.userData.tier = 'all'
  mesh.userData.isRiverMesh = true

  const cBase = new THREE.Color()
  const cDim = new THREE.Color()
  const cGrey = new THREE.Color()
  const cShared = new THREE.Color()
  const cHit = new THREE.Color()
  let baseEmissive: number = RIVER_LOOK.dayEmissiveIntensity
  let baseRoughness: number = RIVER_LOOK.roughnessNearDay

  function setView(upp: number): void {
    const z = riverZoomFactor(upp)
    uniforms.uRiverZoom.value = z
    uniforms.uRiverWorldFade.value = riverWorldFade(upp)
    uniforms.uLodMorph.value = terrainLodMorph(upp)
    mat.emissiveIntensity = baseEmissive * (1 - RIVER_LOOK.farEmissiveDamp * z)
    mat.roughness = baseRoughness + RIVER_LOOK.roughnessFarBoost * z
  }

  function updateColors(
    p: SchemePalette,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    cBase.set(night ? RIVER_LOOK.nightColor : RIVER_LOOK.dayColor)
    const farTint = night ? RIVER_LOOK.nightFarTint : RIVER_LOOK.dayFarTint
    uniforms.uRiverFarTint.value.set(farTint[0], farTint[1], farTint[2])
    cShared.set(p.shared)
    const dimMul = night ? 0.18 : 0.26
    const lum = cBase.r * 0.2126 + cBase.g * 0.7152 + cBase.b * 0.0722
    cGrey.setScalar(lum)
    cDim.copy(cBase).lerp(cGrey, 0.82).multiplyScalar(dimMul)

    mat.emissive.set(night ? RIVER_LOOK.nightEmissive : RIVER_LOOK.dayEmissive)
    baseRoughness = night ? RIVER_LOOK.roughnessNearNight : RIVER_LOOK.roughnessNearDay
    mat.roughness = baseRoughness + RIVER_LOOK.roughnessFarBoost * uniforms.uRiverZoom.value
    mat.metalness = 0.12
    baseEmissive = lens
      ? RIVER_LOOK.lensEmissiveIntensity
      : night
        ? RIVER_LOOK.nightEmissiveIntensity
        : RIVER_LOOK.dayEmissiveIntensity
    mat.emissiveIntensity = baseEmissive * (1 - RIVER_LOOK.farEmissiveDamp * uniforms.uRiverZoom.value)

    const arr = colorAttr.array as Float32Array
    const sharedMix = lens?.type === 'search' ? 0.16 : 0.1
    for (let f = 0; f < owners.length; f++) {
      const owner = owners[f]
      const isHit = !lens || matchesFn(owner)
      let col: THREE.Color
      if (!isHit) {
        col = cDim
      } else if (lens && (lens.type === 'shared' || lens.type === 'search') && owner.isTile) {
        col = cHit.copy(cBase).lerp(cShared, sharedMix)
      } else {
        col = cBase
      }
      const base = f * 9
      arr[base] = col.r
      arr[base + 1] = col.g
      arr[base + 2] = col.b
      arr[base + 3] = col.r
      arr[base + 4] = col.g
      arr[base + 5] = col.b
      arr[base + 6] = col.r
      arr[base + 7] = col.g
      arr[base + 8] = col.b
    }
    colorAttr.needsUpdate = true
  }

  return { mesh, setView, updateColors }
}

/** Single-pass transparent material for portolan dashed sea-lane ribbons. */
export function makeSeaLaneMaterial(color: string, map: THREE.Texture | null): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    color,
    map,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    side: THREE.DoubleSide,
    forceSinglePass: true,
  })
}
