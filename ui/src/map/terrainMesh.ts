// Continuous Grid-Free Jittered-Delaunay Terrain Mesh, Coastal Bathymetry Apron,
// Alpine Tarn Lake Mesh, Organic Drainage River Ribbon & Draped Hex Borders.
import * as THREE from 'three'
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js'
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js'
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js'
import { SEA_Y, type TerrainPatch } from './geomorphology.js'
import { DIRECTIONS, RADIUS, biomeOf, key, unworld } from './layout.js'
import type {
  Axial,
  BiomeId,
  BiomePalette,
  FineTile,
  LensState,
  MicroHex,
  PickOwner,
  PlacedContinent,
  SchemePalette,
  TerrainSampler,
  TileOwner,
  WorldXZ,
} from './types.js'

export { SEA_Y }

const CORNER_ANGLES = Array.from({ length: 6 }, (_, k) => (k * Math.PI) / 3 - Math.PI / 6)
const CORNER_COS = CORNER_ANGLES.map(Math.cos)
const CORNER_SIN = CORNER_ANGLES.map(Math.sin)
// Exact integer hex-dual offsets (3q + dq, 3r + dr) for each corner k of a pointy-top hex.
const CORNER_DQ = [2, 1, -1, -2, -1, 1] as const
const CORNER_DR = [-1, 1, 2, 1, -1, -2] as const

function hash2i(ix: number, iz: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177)
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth value noise in [-1, 1]. */
export function noise2(x: number, z: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * (3 - 2 * fx)
  const uz = fz * fz * (3 - 2 * fz)
  const a = hash2i(ix, iz)
  const b = hash2i(ix + 1, iz)
  const c = hash2i(ix, iz + 1)
  const d = hash2i(ix + 1, iz + 1)
  return (a + (b - a) * ux + (c - a + (a - b - c + d) * ux) * uz) * 2 - 1
}

export function fbm2(x: number, z: number): number {
  return (
    0.55 * noise2(x, z) +
    0.3 * noise2(x * 2.13 + 17.3, z * 2.13 - 9.1) +
    0.15 * noise2(x * 4.35 - 6.4, z * 4.35 + 12.7)
  )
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

export interface ErodedTerrainResult {
  mesh: THREE.Mesh
  shoalMesh: THREE.Mesh
  lakeMesh: THREE.Mesh | null
  updateColors(
    p: SchemePalette,
    bp: Record<BiomeId, BiomePalette>,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
  triCount: number
}

export interface RiverWaterResult {
  mesh: THREE.Mesh
  updateColors(
    p: SchemePalette,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void
}

export interface TerrainArraysOptions {
  patches: readonly TerrainPatch[]
  tileMap: ReadonlyMap<string, FineTile>
  /** The land's L3 cells; each vertex, and each tap from continent zoom in, belongs to the cell's owner. */
  l3Tiles: readonly MicroHex[]
  ownerForL2(t: FineTile): PickOwner
  ownerForL3(m: MicroHex): PickOwner
  /** A country's shift of the land's colour (a hue offset; saturation and lightness scaled by one plus each), or null to leave it. */
  tintOf(owner: PickOwner): readonly [number, number, number] | null
  contMap: ReadonlyMap<string, PlacedContinent>
}

/** The land, shoal and lake meshes as arrays, with each vertex's shading inputs and owner. */
export interface TerrainArrays {
  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array
  vOwnerIdx: Int32Array
  vBiomeIdx: Uint8Array
  vHAbove: Float32Array
  vHNorm: Float32Array
  vSlope: Float32Array
  vAo: Float32Array
  vRiverMix: Float32Array
  /** Bit 0: lake bed; bit 1: land. */
  vFlags: Uint8Array
  vNoise: Float32Array
  vFine: Float32Array
  vStrata: Float32Array
  /** Each distinct owner once; vertices index into it. */
  owners: PickOwner[]
  tints: Array<readonly [number, number, number] | null>
  /** The owner of each L3 cell and each L2 tile, by axial key, for picking. */
  l3Owners: Map<string, PickOwner>
  l2Owners: Map<string, PickOwner>
  shoalPos: Float32Array
  shoalDist: Float32Array
  shoalOwnerIdx: Int32Array
  lake: { pos: Float32Array; depths: Float32Array; ownerIdx: Int32Array } | null
  triCount: number
}

const BIOME_LIST: readonly BiomeId[] = ['mediterranean', 'temperate', 'savanna', 'nordic']

function biomeIndex(b: BiomeId): number {
  const idx = BIOME_LIST.indexOf(b)
  return idx >= 0 ? idx : 0
}

/**
 * Build the continuous eroded Delaunay terrain mesh, exact shoreline bathymetry apron,
 * and flat depth-clipped alpine tarn lake mesh across the entire archipelago.
 */
/** The terrain's arrays from solved patches. */
export function terrainArrays(opts: TerrainArraysOptions): TerrainArrays {
  const { patches, tileMap, l3Tiles, ownerForL2, ownerForL3, tintOf, contMap } = opts

  // One entry per distinct owner, for vertex metadata, lens colouring and O(1) raycast picking.
  const ownerList: PickOwner[] = []
  const ownerIdx = new Map<PickOwner, number>()
  const indexOf = (owner: PickOwner): number => {
    let idx = ownerIdx.get(owner)
    if (idx === undefined) {
      idx = ownerList.length
      ownerList.push(owner)
      ownerIdx.set(owner, idx)
    }
    return idx
  }
  const l3ByKey = new Map<string, PickOwner>()
  for (const m of l3Tiles) l3ByKey.set(key(m), ownerForL3(m))

  // The owner under (x, z): its L3 cell's, else the nearest L2 tile's (coastline and shelf vertices too).
  const resolveOwner = (x: number, z: number, fallbackContId: string): { idx: number; biomeIdx: number } => {
    const c0 = unworld({ x, z }, RADIUS)
    const m = l3ByKey.get(key(unworld({ x, z }, RADIUS * 0.5)))
    let bestT = tileMap.get(key(c0)) ?? null
    if (!bestT) {
      let bestD2 = Infinity
      for (let dq = -2; dq <= 2; dq++) {
        for (let dr = -2; dr <= 2; dr++) {
          if (Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr)) > 2) continue
          const t = tileMap.get(`${c0.q + dq},${c0.r + dr}`)
          if (t) {
            const d2 = (x - t.x) * (x - t.x) + (z - t.z) * (z - t.z)
            if (d2 < bestD2) {
              bestD2 = d2
              bestT = t
            }
          }
        }
      }
    }
    const biomeIdx = biomeIndex(biomeOf(bestT?.continent ?? fallbackContId, contMap))
    if (m) return { idx: indexOf(m), biomeIdx }
    if (bestT) return { idx: indexOf(ownerForL2(bestT)), biomeIdx }
    return { idx: -1, biomeIdx }
  }

  // First pass: count kept terrain triangles, shoal triangles, and lake triangles
  const SHELF_CULL = 2.35
  const patchKeptTris: number[][] = []
  const patchShoalTris: number[][] = []
  let totalTris = 0
  let totalShoalTris = 0
  let totalLakeTris = 0

  for (const patch of patches) {
    const { mesh, distSea, distInland, h, land } = patch
    const kept: number[] = []
    const shoals: number[] = []
    for (let t = 0; t < mesh.T; t++) {
      const a = mesh.verts[3 * t]
      const b = mesh.verts[3 * t + 1]
      const c = mesh.verts[3 * t + 2]
      const hasLand = land[a] === 1 || land[b] === 1 || land[c] === 1
      const minDs = Math.min(distSea[a], distSea[b], distSea[c])
      if (hasLand || minDs <= SHELF_CULL) {
        kept.push(t)
      }
      const minDi = Math.min(distInland[a], distInland[b], distInland[c])
      const minH = Math.min(h[a], h[b], h[c])
      if (minDs <= 2.3 && (minDi <= 0.65 || minH <= SEA_Y + 0.08)) {
        shoals.push(t)
      }
    }
    patchKeptTris.push(kept)
    patchShoalTris.push(shoals)
    totalTris += kept.length
    totalShoalTris += shoals.length
    for (const lake of patch.lakes) totalLakeTris += lake.triIndices.length
  }

  // Allocate terrain mesh buffers (non-indexed for crisp alpine facets + smooth lowlands)
  const totalVerts = totalTris * 3
  const positions = new Float32Array(totalVerts * 3)
  const normals = new Float32Array(totalVerts * 3)
  const uvs = new Float32Array(totalVerts * 2)

  // Compact per-vertex shading metadata for ultra-fast Day/Night & Lens color updates
  const vOwnerIdx = new Int32Array(totalVerts)
  const vBiomeIdx = new Uint8Array(totalVerts)
  const vHAbove = new Float32Array(totalVerts)
  const vHNorm = new Float32Array(totalVerts)
  const vSlope = new Float32Array(totalVerts)
  const vAo = new Float32Array(totalVerts)
  const vRiverMix = new Float32Array(totalVerts)
  const vFlags = new Uint8Array(totalVerts) // bit 0: isLakeBed, bit 1: isLand
  const vNoise = new Float32Array(totalVerts)
  const vFine = new Float32Array(totalVerts)
  const vStrata = new Float32Array(totalVerts)

  const patchOwnerIdx: Int32Array[] = []
  let vi = 0
  const uvScale = 0.22

  for (let pi = 0; pi < patches.length; pi++) {
    const patch = patches[pi]
    const { mesh, h, slope, ao, land, riverMix, lakeId, maxLandHeight, continentIds } = patch
    const { V, vx, vz, verts } = mesh
    const fallbackCont = continentIds[0] || ''
    const kept = patchKeptTris[pi]

    // Precompute smooth area-weighted vertex normals for this patch
    const smoothNx = new Float32Array(V)
    const smoothNy = new Float32Array(V)
    const smoothNz = new Float32Array(V)
    for (let k = 0; k < kept.length; k++) {
      const t = kept[k]
      const a = verts[3 * t]
      const b = verts[3 * t + 1]
      const c = verts[3 * t + 2]
      // Note: mesh triangles are CCW in (x, z), so in Three.js Y-up right-handed coords,
      // (A, C, B) faces +Y!
      const e1x = vx[c] - vx[a]
      const e1y = h[c] - h[a]
      const e1z = vz[c] - vz[a]
      const e2x = vx[b] - vx[a]
      const e2y = h[b] - h[a]
      const e2z = vz[b] - vz[a]
      let nx = e1y * e2z - e1z * e2y
      let ny = e1z * e2x - e1x * e2z
      let nz = e1x * e2y - e1y * e2x
      if (ny < 0) {
        nx = -nx
        ny = -ny
        nz = -nz
      }
      smoothNx[a] += nx
      smoothNy[a] += ny
      smoothNz[a] += nz
      smoothNx[b] += nx
      smoothNy[b] += ny
      smoothNz[b] += nz
      smoothNx[c] += nx
      smoothNy[c] += ny
      smoothNz[c] += nz
    }
    for (let u = 0; u < V; u++) {
      const l = Math.hypot(smoothNx[u], smoothNy[u], smoothNz[u]) || 1
      smoothNx[u] /= l
      smoothNy[u] /= l
      smoothNz[u] /= l
    }

    // Resolve per-vertex owner & biome once per patch vertex
    const pOwnerIdx = new Int32Array(V)
    const pBiomeIdx = new Uint8Array(V)
    for (let u = 0; u < V; u++) {
      const resolved = resolveOwner(vx[u], vz[u], fallbackCont)
      pOwnerIdx[u] = resolved.idx
      pBiomeIdx[u] = resolved.biomeIdx
    }
    patchOwnerIdx.push(pOwnerIdx)

    const hScaleRef = Math.max(2.15, maxLandHeight)

    for (let k = 0; k < kept.length; k++) {
      const t = kept[k]
      const a = verts[3 * t]
      const b = verts[3 * t + 1]
      const c = verts[3 * t + 2]

      // Emit in Y-up front-facing winding (a, c, b)
      const e1x = vx[c] - vx[a]
      const e1y = h[c] - h[a]
      const e1z = vz[c] - vz[a]
      const e2x = vx[b] - vx[a]
      const e2y = h[b] - h[a]
      const e2z = vz[b] - vz[a]
      let fnx = e1y * e2z - e1z * e2y
      let fny = e1z * e2x - e1x * e2z
      let fnz = e1x * e2y - e1y * e2x
      const fl = Math.hypot(fnx, fny, fnz) || 1
      fnx /= fl
      fny /= fl
      fnz /= fl
      let i0 = a
      let i1 = c
      let i2 = b
      if (fny < 0) {
        fnx = -fnx
        fny = -fny
        fnz = -fnz
        i1 = b
        i2 = c
      }

      const avgHAbove = (h[i0] + h[i1] + h[i2]) / 3 - SEA_Y
      // Crisp chiseled granite faceting on steep alpine cliffs, silky smooth shading in green valleys!
      const isCrag = fny < 0.84 || (avgHAbove > 1.15 && fny < 0.92)
      const flatW = isCrag ? 0.56 : 0.06
      const smoothW = 1 - flatW
      const triSlope = Math.hypot(fnx, fnz) / Math.max(0.12, fny)

      const ids = [i0, i1, i2]
      for (let m = 0; m < 3; m++) {
        const u = ids[m]
        const px = vx[u]
        const py = h[u]
        const pz = vz[u]
        positions[vi * 3] = px
        positions[vi * 3 + 1] = py
        positions[vi * 3 + 2] = pz
        uvs[vi * 2] = px * uvScale
        uvs[vi * 2 + 1] = pz * uvScale

        const nx = fnx * flatW + smoothNx[u] * smoothW
        const ny = fny * flatW + smoothNy[u] * smoothW
        const nz = fnz * flatW + smoothNz[u] * smoothW
        const nl = Math.hypot(nx, ny, nz) || 1
        normals[vi * 3] = nx / nl
        normals[vi * 3 + 1] = ny / nl
        normals[vi * 3 + 2] = nz / nl

        const hAbove = py - SEA_Y
        vOwnerIdx[vi] = pOwnerIdx[u]
        vBiomeIdx[vi] = pBiomeIdx[u]
        vHAbove[vi] = hAbove
        vHNorm[vi] = Math.max(0, hAbove / hScaleRef)
        vSlope[vi] = Math.max(slope[u], triSlope * 0.82)
        vAo[vi] = ao[u]
        vRiverMix[vi] = riverMix[u]
        vFlags[vi] = (lakeId[u] >= 0 ? 1 : 0) | (land[u] === 1 ? 2 : 0)
        vNoise[vi] = noise2(px * 0.24, pz * 0.24)
        vFine[vi] = noise2(px * 1.35 + 9.2, pz * 1.35 - 4.7)
        vStrata[vi] = 0.95 + 0.05 * Math.sin(py * 12.5 + px * 0.32 - pz * 0.24)
        vi++
      }
    }
  }


  // ---------- Coastal Bathymetry & Surf-Foam Apron (exact Delaunay shoreline!) ----------
  const SHOAL_Y = SEA_Y + 0.01
  const shoalVertCount = totalShoalTris * 3
  const shoalPos = new Float32Array(shoalVertCount * 3)
  const shoalDist = new Float32Array(shoalVertCount)
  const shoalOwnerIdx = new Int32Array(shoalVertCount)
  let si = 0

  for (let pi = 0; pi < patches.length; pi++) {
    const patch = patches[pi]
    const { mesh: pm, distSea, distInland } = patch
    const { vx, vz, verts } = pm
    const pOwner = patchOwnerIdx[pi]
    const shoals = patchShoalTris[pi]

    for (let k = 0; k < shoals.length; k++) {
      const t = shoals[k]
      const a = verts[3 * t]
      const b = verts[3 * t + 1]
      const c = verts[3 * t + 2]
      // Front-facing +Y winding (a, c, b)
      const ids = [a, c, b]
      for (let m = 0; m < 3; m++) {
        const u = ids[m]
        const px = vx[u]
        const pz = vz[u]
        shoalPos[si * 3] = px
        shoalPos[si * 3 + 1] = SHOAL_Y
        shoalPos[si * 3 + 2] = pz
        // Signed coastal distance: 0 right at shoreline, positive out to sea, negative inland
        shoalDist[si] = distSea[u] > 0 ? distSea[u] : -distInland[u]
        shoalOwnerIdx[si] = pOwner[u]
        si++
      }
    }
  }

  // ---------- Flat Depth-Clipped Alpine Tarn Lakes ----------
  let lake: TerrainArrays['lake'] = null
  if (totalLakeTris > 0) {
    const lakeVertCount = totalLakeTris * 3
    const lakePos = new Float32Array(lakeVertCount * 3)
    const lakeDepths = new Float32Array(lakeVertCount)
    const lakeOwnerIdxs = new Int32Array(lakeVertCount)
    let li = 0
    for (let pi = 0; pi < patches.length; pi++) {
      const patch = patches[pi]
      const { mesh: pm, h } = patch
      const { vx, vz, verts } = pm
      const pOwner = patchOwnerIdx[pi]
      for (const lake of patch.lakes) {
        const wy = lake.waterY
        const tris = lake.triIndices
        for (let k = 0; k < tris.length; k++) {
          const t = tris[k]
          const a = verts[3 * t]
          const b = verts[3 * t + 1]
          const c = verts[3 * t + 2]
          const ids = [a, c, b]
          for (let m = 0; m < 3; m++) {
            const u = ids[m]
            const px = vx[u]
            const pz = vz[u]
            lakePos[li * 3] = px
            lakePos[li * 3 + 1] = wy
            lakePos[li * 3 + 2] = pz
            lakeDepths[li] = Math.max(0, wy - h[u])
            lakeOwnerIdxs[li] = pOwner[u]
            li++
          }
        }
      }
    }

    lake = { pos: lakePos, depths: lakeDepths, ownerIdx: lakeOwnerIdxs }
  }

  const l2Owners = new Map<string, PickOwner>()
  for (const [k, t] of tileMap) l2Owners.set(k, ownerForL2(t))
  return {
    positions,
    normals,
    uvs,
    vOwnerIdx,
    vBiomeIdx,
    vHAbove,
    vHNorm,
    vSlope,
    vAo,
    vRiverMix,
    vFlags,
    vNoise,
    vFine,
    vStrata,
    owners: ownerList,
    tints: ownerList.map(o => tintOf(o)),
    l3Owners: l3ByKey,
    l2Owners,
    shoalPos,
    shoalDist,
    shoalOwnerIdx,
    lake,
    triCount: totalTris,
  }
}

/** The land, shoal and lake meshes over terrain arrays, with their colouring. */
export function buildDelaunayTerrain(a: TerrainArrays, detailTexture: THREE.CanvasTexture | null = null): ErodedTerrainResult {
  const { positions, normals, uvs, vOwnerIdx, vBiomeIdx, vHAbove, vHNorm, vSlope, vAo, vRiverMix, vFlags, vNoise, vFine, vStrata } = a
  const { owners: ownerList, tints: ownerTint, shoalPos, shoalDist, shoalOwnerIdx } = a
  const totalVerts = positions.length / 3
  const shoalVertCount = shoalDist.length
  const colors = new Float32Array(totalVerts * 3)
  const shoalCol = new Float32Array(shoalVertCount * 4)

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  const colorAttr = new THREE.BufferAttribute(colors, 3)
  geo.setAttribute('color', colorAttr)
  geo.computeBoundingSphere()

  const mat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    vertexColors: true,
    map: detailTexture,
    roughness: 0.88,
    metalness: 0.02,
  })

  const mesh = new THREE.Mesh(geo, mat)
  mesh.castShadow = true
  mesh.receiveShadow = true
  mesh.userData.isTerrainMesh = true
  mesh.userData.tier = 'all'

  const shoalGeo = new THREE.BufferGeometry()
  shoalGeo.setAttribute('position', new THREE.BufferAttribute(shoalPos, 3))
  const shoalColAttr = new THREE.BufferAttribute(shoalCol, 4)
  shoalGeo.setAttribute('color', shoalColAttr)
  shoalGeo.computeVertexNormals()
  const shoalMat = new THREE.MeshBasicMaterial({
    color: '#ffffff',
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    side: THREE.FrontSide,
  })
  const shoalMesh = new THREE.Mesh(shoalGeo, shoalMat)
  shoalMesh.renderOrder = 1
  shoalMesh.userData.tier = 'all'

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
  const cTmp = new THREE.Color()
  const cCliff = new THREE.Color()
  const cGrey = new THREE.Color()
  const cShared = new THREE.Color()
  const cShallow = new THREE.Color()
  const cFoam = new THREE.Color()
  const cSea = new THREE.Color()
  const cRiverBed = new THREE.Color()
  const cLakeShallow = new THREE.Color()
  const cLakeDeep = new THREE.Color()
  const cShelf = new THREE.Color()
  const cFoamShallow = new THREE.Color()
  const hsl = { h: 0, s: 0, l: 0 }

  function updateColors(
    p: SchemePalette,
    bp: Record<BiomeId, BiomePalette>,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    cShallow.set(p.shallow)
    cFoam.set(p.foam)
    cSea.set(p.sea)
    cShared.set(p.shared)
    cRiverBed.set(night ? '#263844' : '#4a5a5c')
    cLakeShallow.set(night ? '#2e6f82' : '#5ab7c2')
    cLakeDeep.set(night ? '#19445c' : '#35809c')

    const makePal = (src: BiomePalette) => ({
      sand: new THREE.Color(src.sand),
      rock: new THREE.Color(src.rock),
      granite: new THREE.Color(src.granite),
      slate: new THREE.Color(src.slate),
      snow: new THREE.Color(src.snow),
      valley: new THREE.Color(src.valley),
      meadow: new THREE.Color(src.meadow),
      land: new THREE.Color(src.land),
      highland: new THREE.Color(src.highland),
      alpine: new THREE.Color(src.alpine),
      peak: new THREE.Color(src.peak),
    })

    const pals = [
      makePal(bp.mediterranean),
      makePal(bp.temperate),
      makePal(bp.savanna),
      makePal(bp.nordic),
    ]

    // Precompute lens match status per unique owner once (fast!)
    const ownerHit = new Uint8Array(ownerList.length)
    const ownerHL = new Uint8Array(ownerList.length)
    if (lens) {
      for (let i = 0; i < ownerList.length; i++) {
        const o = ownerList[i]
        const hit = matchesFn(o)
        ownerHit[i] = hit ? 1 : 0
        if (hit && (lens.type === 'shared' || lens.type === 'search') && o.isTile) {
          ownerHL[i] = 1
        }
      }
    }

    const colArr = colorAttr.array as Float32Array
    const dimMul = night ? 0.18 : 0.26
    const sharedMix = lens?.type === 'search' ? 0.22 : 0.13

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
        // Underwater shelf blends seamlessly from turquoise shallow into sandy beach edge
        const tShore = smoothstep(-0.34, 0.02, hAbove)
        cTmp.copy(cShallow).lerp(pal.sand, tShore * 0.85)
      } else {
        // Organic sunlit elevation ramp: valley -> land -> meadow -> highland -> alpine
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

        // Golden coastal beach sand on gentle shores
        if (hAbove < 0.16 && sl < 0.58) {
          const sandW = (1 - hAbove / 0.16) * (1 - sl / 0.58) * 0.92
          cTmp.lerp(pal.sand, sandW)
        }

        // Lush riparian green banks & dark pebble riverbeds
        if (rMix > 0.04 && !isLakeBed) {
          cTmp.lerp(pal.valley, clamp(rMix * 0.72, 0, 0.72))
          if (rMix > 0.55) {
            cTmp.lerp(cRiverBed, clamp((rMix - 0.55) * 1.25, 0, 0.55))
          }
        }
        if (isLakeBed) {
          cTmp.lerp(cRiverBed, 0.58)
        }

        // Exposed granite & slate rock escarpments on steep slopes with dramatic alpine strata
        if (sl > 0.29 || (hn > 0.46 && hAbove > 1.25)) {
          const slopeRock = clamp((sl - 0.29) / 0.38, 0, 1)
          const altRock = clamp((hn - 0.46) / 0.26, 0, 1) * 0.72
          const rockT = Math.max(slopeRock, altRock) * 0.95
          const slateT = clamp((sl - 0.55) / 0.62, 0, 1)
          cCliff.copy(pal.granite).lerp(pal.slate, slateT)
          cCliff.multiplyScalar(vStrata[i])
          cTmp.lerp(cCliff, rockT)
        }

        // Crisp alpine snow-dusted summits & high arêtes (sheds cleanly off sheer granite cliffs!)
        if (hn > 0.62 && hAbove > 1.75) {
          const snowElev = clamp((hn - 0.62) / 0.24, 0, 1)
          const snowHold = clamp(1 - (sl - 0.48) / 0.68, 0, 1)
          const crestCap = clamp((hn - 0.82) / 0.16, 0, 1) * 0.58
          const snowW = clamp(snowElev * (0.22 + 0.78 * snowHold) + crestCap, 0, 1)
          cTmp.lerp(pal.snow, snowW)
        }

        // Subtle local concavity AO & micro-grain
        cTmp.multiplyScalar(vAo[i] * (1 + fineN * 0.036))

        const tint = vOwnerIdx[i] >= 0 ? ownerTint[vOwnerIdx[i]] : null
        if (tint) {
          cTmp.getHSL(hsl)
          cTmp.setHSL(hsl.h + tint[0] + 1, clamp(hsl.s * (1 + tint[1]), 0, 1), clamp(hsl.l * (1 + tint[2]), 0, 1))
        }
      }

      if (lens) {
        const oIdx = vOwnerIdx[i]
        const isHit = oIdx >= 0 && ownerHit[oIdx] === 1
        if (!isHit) {
          const lum = cTmp.r * 0.2126 + cTmp.g * 0.7152 + cTmp.b * 0.0722
          cGrey.setScalar(lum)
          cTmp.lerp(cGrey, 0.82).multiplyScalar(dimMul)
        } else if (ownerHL[oIdx] === 1) {
          cTmp.lerp(cShared, sharedMix)
        }
      }

      colArr[i * 3] = cTmp.r
      colArr[i * 3 + 1] = cTmp.g
      colArr[i * 3 + 2] = cTmp.b
    }
    colorAttr.needsUpdate = true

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

  return { mesh, shoalMesh, lakeMesh, updateColors, triCount: a.triCount }
}

/**
 * Build continuous Chaikin-smoothed organic drainage river ribbons tucked neatly
 * inside carved valleys, tapering from alpine brooks to flared coastal estuaries.
 */
export interface RiverWaterArrays {
  positions: Float32Array
  uvs: Float32Array
  /** Each triangle's owner. */
  owners: TileOwner[]
}

/** The rivers' ribbons as arrays, each laid on the ground it runs over. */
export function riverWaterArrays(sampler: TerrainSampler): RiverWaterArrays {
  const positions: number[] = []
  const uvs: number[] = []
  const owners: TileOwner[] = []

  for (const rp of sampler.riverPaths) {
    const pts = rp.pts
    if (pts.length < 2) continue

    const rawY = pts.map((p, idx) => {
      const hCenter = sampler.sampleHeight(p.x, p.z)
      // Sample slight lateral edges so ribbons never dip beneath banked slopes
      const prev = pts[Math.max(0, idx - 1)]
      const next = pts[Math.min(pts.length - 1, idx + 1)]
      const tx = next.x - prev.x
      const tz = next.z - prev.z
      const tLen = Math.hypot(tx, tz) || 1
      const nx = -tz / tLen
      const nz = tx / tLen
      const hw = (p.halfW || 0.14) * 0.85
      const hL = sampler.sampleHeight(p.x - nx * hw, p.z - nz * hw)
      const hR = sampler.sampleHeight(p.x + nx * hw, p.z + nz * hw)
      const bedY = Math.max(hCenter, Math.max(hL, hR) * 0.55 + hCenter * 0.45)
      let wy = Math.max(SEA_Y + 0.024, bedY + 0.048)
      if (rp.isOutlet && p.frac > 0.8) {
        const mouthBlend = smoothstep(0.8, 1.0, p.frac)
        wy = wy * (1 - mouthBlend) + (SEA_Y + 0.016) * mouthBlend
      }
      return wy
    })

    // Enforce gentle downhill monotonicity & 3-point smoothing
    const monoY = rawY.slice()
    for (let i = 1; i < monoY.length; i++) {
      if (monoY[i] > monoY[i - 1] + 0.018) monoY[i] = monoY[i - 1] + 0.018
    }
    const smoothY = monoY.map((y, i) => {
      const yPrev = monoY[Math.max(0, i - 1)]
      const yNext = monoY[Math.min(monoY.length - 1, i + 1)]
      return Math.max(rawY[i] - 0.012, yPrev * 0.25 + y * 0.5 + yNext * 0.25)
    })

    const leftPts: Array<{ x: number; y: number; z: number }> = []
    const rightPts: Array<{ x: number; y: number; z: number }> = []
    const vCoords: number[] = []
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i]
      const prev = pts[Math.max(0, i - 1)]
      const next = pts[Math.min(pts.length - 1, i + 1)]
      const tx = next.x - prev.x
      const tz = next.z - prev.z
      const tLen = Math.hypot(tx, tz) || 1
      const nx = -tz / tLen
      const nz = tx / tLen
      const halfW = p.halfW || 0.14
      const waterY = smoothY[i]

      leftPts.push({ x: p.x - nx * halfW, y: waterY, z: p.z - nz * halfW })
      rightPts.push({ x: p.x + nx * halfW, y: waterY, z: p.z + nz * halfW })
      vCoords.push((p.arc || 0) * 0.45)
    }

    for (let i = 0; i < pts.length - 1; i++) {
      const l0 = leftPts[i]
      const r0 = rightPts[i]
      const l1 = leftPts[i + 1]
      const r1 = rightPts[i + 1]
      const v0 = vCoords[i]
      const v1 = vCoords[i + 1]

      positions.push(l0.x, l0.y, l0.z, r0.x, r0.y, r0.z, l1.x, l1.y, l1.z)
      uvs.push(0, v0, 1, v0, 0, v1)
      owners.push(rp.owner)

      positions.push(r0.x, r0.y, r0.z, r1.x, r1.y, r1.z, l1.x, l1.y, l1.z)
      uvs.push(1, v0, 1, v1, 0, v1)
      owners.push(rp.owner)
    }
  }
  return { positions: new Float32Array(positions), uvs: new Float32Array(uvs), owners }
}

/** The rivers' water mesh over its arrays, with its colouring. */
export function buildRiverWaterMesh(
  { positions, uvs, owners }: RiverWaterArrays,
  riverTexture: THREE.CanvasTexture | null,
): RiverWaterResult {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2))
  const colors = new Float32Array(positions.length)
  const colorAttr = new THREE.Float32BufferAttribute(colors, 3)
  geo.setAttribute('color', colorAttr)
  geo.computeVertexNormals()

  const mat = new THREE.MeshStandardMaterial({
    color: '#ffffff',
    vertexColors: true,
    map: riverTexture || null,
    roughness: 0.2,
    metalness: 0.14,
    emissive: '#1e5b6e',
    emissiveIntensity: 0.09,
    side: THREE.DoubleSide,
    polygonOffset: true,
    polygonOffsetFactor: -1,
    polygonOffsetUnits: -1,
  })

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

  function updateColors(
    p: SchemePalette,
    lens: LensState | null,
    night: boolean,
    matchesFn: (owner: PickOwner) => boolean,
  ): void {
    cBase.set(night ? '#255c78' : '#4696ab')
    cShared.set(p.shared)
    const dimMul = night ? 0.18 : 0.26
    const lum = cBase.r * 0.2126 + cBase.g * 0.7152 + cBase.b * 0.0722
    cGrey.setScalar(lum)
    cDim.copy(cBase).lerp(cGrey, 0.82).multiplyScalar(dimMul)

    mat.emissive.set(night ? '#123850' : '#1e5b6e')
    mat.roughness = night ? 0.22 : 0.2
    mat.metalness = 0.14
    mat.emissiveIntensity = lens ? 0.03 : night ? 0.16 : 0.09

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

  return { mesh, updateColors }
}

/** A straight segment from (ax, az) to (bx, bz) laid on the eroded surface (or a lake's), `lift` above it, into `verts`. */
function drape(verts: number[], sampler: TerrainSampler, ax: number, az: number, bx: number, bz: number, lift: number, steps = 4): void {
  const groundY = (x: number, z: number): number => {
    const y = sampler.sampleHeight(x, z)
    const ly = sampler.lakeSurfaceY(x, z)
    return ly !== null && ly > y ? ly : y
  }
  let prevX = ax
  let prevZ = az
  let prevY = groundY(ax, az)
  for (let s = 1; s <= steps; s++) {
    const f = s / steps
    const cx = ax + (bx - ax) * f
    const cz = az + (bz - az) * f
    const cy = groundY(cx, cz)
    if (prevY > SEA_Y + 0.02 || cy > SEA_Y + 0.02) {
      verts.push(prevX, Math.max(SEA_Y + 0.02, prevY) + lift, prevZ, cx, Math.max(SEA_Y + 0.02, cy) + lift, cz)
    }
    prevX = cx
    prevZ = cz
    prevY = cy
  }
}

/** Whisper-faint draped cartographic hex seams over segment pairs `verts`. */
export function buildDrapedHexBorders(verts: Float32Array): THREE.LineSegments {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(verts, 3))
  return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color: '#1e3236', transparent: true, opacity: 0.09, depthWrite: false }))
}

/** Hex seams conforming smoothly to the eroded Delaunay surface, as segment pairs. */
export function hexBorderVerts<T extends Axial>(
  hexList: readonly T[],
  hexRadius: number,
  toWorld: (h: T) => WorldXZ,
  sampler: TerrainSampler,
): Float32Array {
  const verts: number[] = []
  const seen = new Set<string>()
  for (const h of hexList) {
    const c = toWorld(h)
    for (let k = 0; k < 6; k++) {
      const kn = (k + 1) % 6
      const ax = c.x + hexRadius * CORNER_COS[k]
      const az = c.z + hexRadius * CORNER_SIN[k]
      const bx = c.x + hexRadius * CORNER_COS[kn]
      const bz = c.z + hexRadius * CORNER_SIN[kn]
      const ek = `${Math.round((ax + bx) * 20)},${Math.round((az + bz) * 20)}`
      if (seen.has(ek)) continue
      seen.add(ek)
      drape(verts, sampler, ax, az, bx, bz, 0.022)
    }
  }
  return new Float32Array(verts)
}

type CornerMap = Map<string, { corner: WorldXZ; mids: WorldXZ[] }>

function addCornerEdge(atCorner: CornerMap, m: Axial, c: WorldXZ, k: number, radius: number): void {
  const kn = (k + 1) % 6
  const ax = c.x + radius * CORNER_COS[k]
  const az = c.z + radius * CORNER_SIN[k]
  const bx = c.x + radius * CORNER_COS[kn]
  const bz = c.z + radius * CORNER_SIN[kn]
  const mid = { x: (ax + bx) / 2, z: (az + bz) / 2 }
  for (const [ci, x, z] of [
    [k, ax, az],
    [kn, bx, bz],
  ] as const) {
    const ck = `${3 * m.q + CORNER_DQ[ci]},${3 * m.r + CORNER_DR[ci]}`
    let entry = atCorner.get(ck)
    if (!entry) atCorner.set(ck, (entry = { corner: { x, z }, mids: [] }))
    entry.mids.push(mid)
  }
}

function cornerMapToVerts(atCorner: CornerMap, sampler: TerrainSampler, lift: number, steps = 3): Float32Array {
  const segs: number[] = []
  for (const { corner, mids } of atCorner.values()) {
    if (mids.length === 2) {
      drape(segs, sampler, mids[0].x, mids[0].z, mids[1].x, mids[1].z, lift, steps)
    } else {
      for (const mid of mids) drape(segs, sampler, mid.x, mid.z, corner.x, corner.z, lift, steps)
    }
  }
  return new Float32Array(segs)
}

export interface RegionBordersVerts {
  country: Float32Array
  county: Float32Array
  estate: Float32Array
}

/**
 * The lines between regions at every depth: every L3 edge whose two cells
 * diverge at depth 1 (country), depth 2 (county), or depth >= 3 (estate),
 * corner-cut at smooth bends and meeting cleanly at triple junctions and coasts.
 */
export function regionBorderVerts(cells: readonly MicroHex[], radius: number, sampler: TerrainSampler): RegionBordersVerts {
  const cellAt = new Map(cells.map(m => [key(m), m]))
  const countryCorners: CornerMap = new Map()
  const countyCorners: CornerMap = new Map()
  const estateCorners: CornerMap = new Map()

  for (const m of cells) {
    const mk = key(m)
    const c = { x: Math.sqrt(3) * radius * (m.q + m.r / 2), z: 1.5 * radius * m.r }
    const mCounty = m.county ?? m.area
    const mRegion = m.region ?? mCounty
    for (let k = 0; k < 6; k++) {
      const [dq, dr] = DIRECTIONS[k]
      const ok = key({ q: m.q + dq, r: m.r + dr })
      if (mk > ok) continue
      const across = cellAt.get(ok)
      if (!across || across.continent !== m.continent) continue
      if (across.area !== m.area) {
        addCornerEdge(countryCorners, m, c, k, radius)
      } else {
        const aCounty = across.county ?? across.area
        if (aCounty !== mCounty) {
          addCornerEdge(countyCorners, m, c, k, radius)
        } else {
          const aRegion = across.region ?? aCounty
          if (aRegion !== mRegion) {
            addCornerEdge(estateCorners, m, c, k, radius)
          }
        }
      }
    }
  }
  return {
    country: cornerMapToVerts(countryCorners, sampler, 0.03, 3),
    county: cornerMapToVerts(countyCorners, sampler, 0.028, 3),
    estate: cornerMapToVerts(estateCorners, sampler, 0.025, 2),
  }
}

/** Country borders only (depth 1), corner-cut and draped on the ground. */
export function countryBorderVerts(cells: readonly MicroHex[], radius: number, sampler: TerrainSampler): Float32Array {
  return regionBorderVerts(cells, radius, sampler).country
}

/**
 * Outer boundary of an ancestor region `ancestor` (selected via DFS `pre`/`post`
 * containment across the L3 cells of its continent), draped slightly above normal
 * borders so lineage highlights read clearly on selection.
 */
export function lineageBorderVerts(
  cells: readonly MicroHex[],
  radius: number,
  sampler: TerrainSampler,
  regionById: ReadonlyMap<string, { pre: number; post: number }>,
  ancestor: { continent: string; pre: number; post: number },
): Float32Array {
  const inside = new Set<string>()
  const memberCells: MicroHex[] = []
  for (const m of cells) {
    if (m.continent !== ancestor.continent) continue
    const r = regionById.get(m.region ?? m.area)
    if (!r) continue
    if (ancestor.pre <= r.pre && r.pre <= ancestor.post) {
      inside.add(key(m))
      memberCells.push(m)
    }
  }
  const corners: CornerMap = new Map()
  for (const m of memberCells) {
    const c = { x: Math.sqrt(3) * radius * (m.q + m.r / 2), z: 1.5 * radius * m.r }
    for (let k = 0; k < 6; k++) {
      const [dq, dr] = DIRECTIONS[k]
      const ok = key({ q: m.q + dq, r: m.r + dr })
      if (!inside.has(ok)) addCornerEdge(corners, m, c, k, radius)
    }
  }
  return cornerMapToVerts(corners, sampler, 0.044, 3)
}

/**
 * Draped `LineSegments2` border mesh with screen-space `linewidth` in CSS px.
 */
export function buildCountryBorders(segs: Float32Array, color: string, linewidth = 1.5, opacity = 1): LineSegments2 {
  const geo = new LineSegmentsGeometry().setPositions(segs)
  const mat = new LineMaterial({
    color,
    linewidth,
    transparent: opacity < 1,
    opacity,
    depthWrite: false,
  })
  return new LineSegments2(geo, mat)
}

/** Subtle 1 px hairline borders for estates (depth >= 3). */
export function buildEstateBorders(segs: Float32Array, color: string, opacity = 0.3): THREE.LineSegments {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(segs, 3))
  return new THREE.LineSegments(geo, new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false }))
}
