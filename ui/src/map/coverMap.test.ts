import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { K, VIEW_DIRECTION } from './camera.js'
import { COUNTRY_TINTS, countryTints } from './country.js'
import {
  COVER_MAX_BORDER_DIST,
  COVER_MAX_DIM,
  COVER_MAX_HUE_SHIFT,
  COVER_TEXEL_SIZE,
  assembleCoverMap,
  buildLandmassCover,
  landmassCoverKey,
  type LandmassCover,
} from './coverMap.js'
import { attachCoverShader, evaluateCoverStroke, selectCoverRegion } from './coverShader.js'
import { DEFAULT_TERRAIN_PARAMS } from './geomorphology.js'
import { RADIUS, layout } from './layout.js'
import { terrainLodMorph } from './lod.js'
import type { AtlasLayout, MicroHex, PlacedRegion } from './types.js'
import { computeWorld } from './world.js'

const emptyAtlas = (regions: PlacedRegion[] = []): AtlasLayout => ({
  continents: [],
  fibers: [],
  regions,
  plainFibers: [],
  tiles: [],
  cells: [],
  level1: [],
  level2: [],
  level3: [],
  roads: [],
  rivers: [],
  lanes: [],
  heightMode: 'citations',
})

const makeCell = (q: number, r: number, area: string, county?: string, region?: string, continent = 'c'): MicroHex => ({
  q,
  r,
  x: Math.sqrt(3) * (RADIUS * 0.5) * (q + r / 2),
  z: 1.5 * (RADIUS * 0.5) * r,
  level: 3,
  parentTile: '0,0',
  cell: '0,0',
  continent,
  area,
  county: county ?? area,
  region: region ?? county ?? area,
  height: 0.3,
  valley: false,
  river: false,
  coast: false,
  citedBy: 0,
  depth: 2,
  recentRatio: 0,
})

function compileCoverShader(mat: THREE.MeshStandardMaterial) {
  const shader = {
    uniforms: {} as Record<string, { value: unknown }>,
    vertexShader: '#include <common>\n#include <begin_vertex>\n#include <project_vertex>',
    fragmentShader: '#include <common>\n#include <color_fragment>\n#include <normal_fragment_begin>\n#include <tonemapping_fragment>',
  }
  mat.onBeforeCompile(shader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer)
  return shader
}

describe('coverMap and coverShader', () => {
  it('encodes exact corner-cut ownership (R,G), border distance (B), and building density (A)', () => {
    // Region A at (0,1) surrounded at corner 2 (+90°, between dirs 1=[0,1] and 2=[-1,1]) by Region B -> degree-2 corner cut.
    const aCell = makeCell(0, 1, 'c/a')
    const cells = [aCell, makeCell(0, 2, 'c/b'), makeCell(-1, 2, 'c/b')]
    const lm = buildLandmassCover(cells, [{ x: aCell.x, z: aCell.z }])

    const sample = (wx: number, wz: number) => {
      const tx = Math.floor(wx / COVER_TEXEL_SIZE) - lm.ix0
      const tz = Math.floor(wz / COVER_TEXEL_SIZE) - lm.iz0
      expect(tx).toBeGreaterThanOrEqual(0)
      expect(tx).toBeLessThan(lm.width)
      expect(tz).toBeGreaterThanOrEqual(0)
      expect(tz).toBeLessThan(lm.height)
      const off = (tz * lm.width + tx) * 4
      return {
        id: lm.data[off] | (lm.data[off + 1] << 8),
        dist: (lm.data[off + 2] / 255) * COVER_MAX_BORDER_DIST,
        density: lm.data[off + 3],
      }
    }

    const center = sample(aCell.x, aCell.z)
    const idA = lm.localRegionIds.indexOf('c/a') + 1
    const idB = lm.localRegionIds.indexOf('c/b') + 1
    expect(center.id).toBe(idA)
    expect(center.density).toBeGreaterThanOrEqual(72)
    // Center of hex (0,1) is one L3 apothem (~0.485) from hex edges and 0.420 from the corner-cut chord.
    expect(center.dist).toBeGreaterThan(0.3)
    expect(center.dist).toBeLessThan(0.55)

    // Texel center (0.375, 1.375) lies inside hex (0,1) (cx=0.485, cz=0.840) and beyond the corner-cut chord z=1.260 -> flips to B.
    const cutSide = sample(0.375, 1.375)
    expect(cutSide.id).toBe(idB)
    // Close to the corner-cut chord (z = 0.840 + 0.75 * 0.56 = 1.260): distance ~0.115.
    expect(cutSide.dist).toBeLessThan(0.2)

    // In-bounds sea texel at the raster's padded corner: id = 0, positive distance to coast.
    const seaWx = (lm.ix0 + 0.5) * COVER_TEXEL_SIZE
    const seaWz = (lm.iz0 + 0.5) * COVER_TEXEL_SIZE
    const sea = sample(seaWx, seaWz)
    expect(sea.id).toBe(0)
    expect(sea.dist).toBeGreaterThan(0.5)
  })

  it('selects the winning region continuously across a three-region junction without midpoint jumps', () => {
    // Regression for Astra #1: three adjacent hexes (0,0)=A, (1,0)=B, (0,1)=C.
    // Both (0.524, 0.249) and (0.524, 0.251) lie inside B on opposite sides of the texel midpoint z=0.25.
    const cells = [makeCell(0, 0, 'c/a'), makeCell(1, 0, 'c/b'), makeCell(0, 1, 'c/c')]
    const lm = buildLandmassCover(cells, [])
    const idB = lm.localRegionIds.indexOf('c/b') + 1

    const evalAt = (wx: number, wz: number) => {
      const txPos = (wx - lm.ix0 * COVER_TEXEL_SIZE) / COVER_TEXEL_SIZE - 0.5
      const tzPos = (wz - lm.iz0 * COVER_TEXEL_SIZE) / COVER_TEXEL_SIZE - 0.5
      const ix = Math.floor(txPos)
      const iz = Math.floor(tzPos)
      const read = (x: number, z: number) => {
        const off = (z * lm.width + x) * 4
        return {
          id: lm.data[off] | (lm.data[off + 1] << 8),
          b: (lm.data[off + 2] / 255) * COVER_MAX_BORDER_DIST,
        }
      }
      const s00 = read(ix, iz)
      const s10 = read(ix + 1, iz)
      const s01 = read(ix, iz + 1)
      const s11 = read(ix + 1, iz + 1)
      return selectCoverRegion(s00.id, s10.id, s01.id, s11.id, s00.b, s10.b, s01.b, s11.b, txPos - ix, tzPos - iz)
    }

    expect(evalAt(0.524, 0.249)).toBe(idB)
    expect(evalAt(0.524, 0.251)).toBe(idB)
  })

  it('keeps border stroke widths uniform across flat ground, uphill, and downhill slopes', () => {
    // Regression for Astra #4: border perpendicular to Z on slopes dy/dz in {0, +0.5, -0.5}.
    const upp = 0.05
    const dpr = 2
    const nominalWidth = 1.5
    const halfWidth = nominalWidth * 0.5
    const zy = VIEW_DIRECTION.z / VIEW_DIRECTION.y

    for (const slope of [0, 0.5, -0.5]) {
      // Under orthographic camera (0, 82, 100), screen Y covers dz_per_css_px = (upp * K) / (1 - slope * Z/Y).
      const dzPerCssPx = (upp * K) / Math.abs(1 - slope * zy)
      const dXzDx: [number, number] = [upp / dpr, 0]
      const dXzDy: [number, number] = [0, dzPerCssPx / dpr]
      // Border along z = 0.125 (center of 2x2 cell spanning z in [0, 0.25]), probe at exact screen offset +halfWidth CSS px.
      const dzWorld = halfWidth * dzPerCssPx
      const tfy = 0.5 + dzWorld / COVER_TEXEL_SIZE
      const res = evaluateCoverStroke(
        false,
        false,
        true,
        true,
        0.125,
        0.125,
        0.125,
        0.125,
        0.5,
        tfy,
        COVER_TEXEL_SIZE,
        nominalWidth,
        dpr,
        dXzDx,
        dXzDy,
      )
      expect(res.distCssPx, `slope=${slope}`).toBeCloseTo(halfWidth, 4)
      expect(res.alpha, `slope=${slope}`).toBeCloseTo(0.5, 2)
    }
  })

  it('registers downsampled cover texels at destination world centers for large worlds', () => {
    // Regression for Astra #6: global extent 4101 -> stride 3. Source rows [A, B, B, B] must sample B at destination center (0.375, 0.375).
    const stride = 3
    const extent = COVER_MAX_DIM * (stride - 1) + 5 // 4101
    expect(Math.ceil(extent / COVER_MAX_DIM)).toBe(stride)

    const lm1Data = new Uint8Array(4 * 4 * 4)
    for (let tz = 0; tz < 4; tz++) {
      for (let tx = 0; tx < 4; tx++) {
        const lid = tx === 0 || tz === 0 ? 1 : 2 // row/col 0 = A (1), rows/cols 1..3 = B (2)
        const off = (tz * 4 + tx) * 4
        lm1Data[off] = lid
        lm1Data[off + 2] = 100
      }
    }
    const lm1: LandmassCover = { ix0: 0, iz0: 0, width: 4, height: 4, localRegionIds: ['c/a', 'c/b'], data: lm1Data }

    // Second landmass far away at an offset not divisible by stride (ox % 3 = 1).
    const lm2Ix0 = extent - 4 // 4097 -> 4097 % 3 = 2
    const lm2Data = new Uint8Array(4 * 4 * 4)
    for (let tz = 0; tz < 4; tz++) {
      for (let tx = 0; tx < 4; tx++) {
        const lid = tx === 2 && tz === 1 ? 1 : 2
        const off = (tz * 4 + tx) * 4
        lm2Data[off] = lid
        lm2Data[off + 2] = 80
      }
    }
    const lm2: LandmassCover = { ix0: lm2Ix0, iz0: 0, width: 4, height: 4, localRegionIds: ['c/c', 'c/d'], data: lm2Data }

    const cover = assembleCoverMap(emptyAtlas(), [lm1, lm2], new Map())
    expect(cover.texelSize).toBeCloseTo(COVER_TEXEL_SIZE * stride, 6)

    const preById = new Map(cover.regions.map(r => [r.id, r.pre]))
    const sampleDest = (dx: number, dz: number) => {
      const off = (dz * cover.width + dx) * 4
      return cover.data[off] | (cover.data[off + 1] << 8)
    }
    // Destination (0, 0) has world center (0.375, 0.375) = source texel (1, 1) = B.
    expect(sampleDest(0, 0)).toBe(preById.get('c/b'))
    // Destination dx=1366, dz=0 has source global center (1366*3 + 1, 1) = (4099, 1) -> tx = 4099 - 4097 = 2, tz = 1 -> c/c.
    expect(sampleDest(1366, 0)).toBe(preById.get('c/c'))
  })

  it('invalidates landmassCoverKey whenever building splat floor or continent membership changes', () => {
    // Regression for Astra #7: building x=0.24 vs x=0.26 floors into different texels; continent change alters corner cutting.
    const aCell = makeCell(0, 1, 'c/a', 'c/a', 'c/a', 'c1')
    const b1 = makeCell(0, 2, 'c/b', 'c/b', 'c/b', 'c1')
    const b2 = makeCell(-1, 2, 'c/b', 'c/b', 'c/b', 'c1')

    const k1 = landmassCoverKey([aCell, b1, b2], [{ x: 0.24, z: 0.5 }])
    const k2 = landmassCoverKey([aCell, b1, b2], [{ x: 0.26, z: 0.5 }])
    expect(k1).not.toBe(k2)
    const r1 = buildLandmassCover([aCell, b1, b2], [{ x: 0.24, z: 0.5 }])
    const r2 = buildLandmassCover([aCell, b1, b2], [{ x: 0.26, z: 0.5 }])
    expect(r1.data).not.toEqual(r2.data)

    const b1Other = makeCell(0, 2, 'c/b', 'c/b', 'c/b', 'c2')
    const b2Other = makeCell(-1, 2, 'c/b', 'c/b', 'c/b', 'c2')
    const kc1 = landmassCoverKey([aCell, b1, b2], [])
    const kc2 = landmassCoverKey([aCell, b1Other, b2Other], [])
    expect(kc1).not.toBe(kc2)
    const rc1 = buildLandmassCover([aCell, b1, b2], [])
    const rc2 = buildLandmassCover([aCell, b1Other, b2Other], [])
    expect(rc1.data).not.toEqual(rc2.data)
  })

  it('preserves arbitrary depth selection ancestry (> 8 levels) in the per-region texture without truncation', () => {
    // Regression for Astra #5: selecting a depth-10 region retains every ancestor from depth 10 out to depth 1 (country).
    const regions: PlacedRegion[] = []
    for (let d = 1; d <= 10; d++) {
      regions.push({
        id: `c/r${d}`,
        uid: `r${d}`,
        name: `R${d}`,
        continent: 'c',
        parentId: d === 1 ? null : `c/r${d - 1}`,
        depth: d,
        pre: d,
        post: 10,
        mass: 11 - d,
        cities: 1,
        citers: 0,
        subtreeCiters: 0,
        cells: 1,
        extent: 1,
        x: 0,
        z: 0,
        elevation: 0.5,
        recentRatio: 0,
        shared: false,
      })
    }
    const lm = buildLandmassCover([makeCell(0, 0, 'c/r1', 'c/r2', 'c/r10')], [])
    const cover = assembleCoverMap(emptyAtlas(regions), [lm], new Map())
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true })
    const ctrl = attachCoverShader(mat, cover)
    const shader = compileCoverShader(mat)

    // Pass all 10 ancestors innermost-first (depth 10 .. depth 1).
    const ancs = Array.from({ length: 10 }, (_, i) => {
      const e = ctrl.regionById.get(`c/r${10 - i}`)!
      return { pre: e.pre, post: e.post }
    })
    ctrl.setLineage(ancs)

    expect(shader.uniforms.uLineageCount.value).toBe(10)
    const lensTex = shader.uniforms.uRegionLens.value as THREE.DataTexture
    const lensBytes = lensTex.image.data as Uint8Array
    // Every single depth 1..10 must hold its exact rank (country=1, county=2, ..., selected=10) in channel G.
    for (let d = 1; d <= 10; d++) {
      const e = ctrl.regionById.get(`c/r${d}`)!
      expect(lensBytes[e.pre * 4 + 1], `depth ${d} rank`).toBe(d)
    }
    // Sea (pre 0) remains 0.
    expect(lensBytes[1]).toBe(0)

    ctrl.dispose()
    mat.dispose()
  })

  it('preserves DFS pre/post containment, parent country/county encoding, and tints across the loom fixture', { timeout: 60_000 }, () => {
    const atlas = layout(loomFixture())
    const tints = countryTints(atlas.continents)
    const lm = buildLandmassCover(atlas.level3, [...atlas.fibers, ...atlas.plainFibers])
    const cover = assembleCoverMap(atlas, [lm], tints)

    expect(cover.width).toBeLessThanOrEqual(2048)
    expect(cover.height).toBeLessThanOrEqual(2048)
    expect(cover.regionCount).toBeGreaterThan(100)

    const byId = new Map(cover.regions.map(r => [r.id, r]))
    const origById = new Map(atlas.regions.map(r => [r.id, r]))
    for (const r of cover.regions) {
      expect(r.pre).toBeGreaterThanOrEqual(1)
      expect(r.post).toBeGreaterThanOrEqual(r.pre)
      const orig = origById.get(r.id)
      if (orig?.parentId) {
        const parent = byId.get(orig.parentId)
        if (parent) {
          expect(parent.pre).toBeLessThan(r.pre)
          expect(r.post).toBeLessThanOrEqual(parent.post)
        }
      }
      // Verify encoded countryPre and countyPre match parents.
      const pOff = r.pre * 4
      const cPre = cover.regionParents[pOff] | (cover.regionParents[pOff + 1] << 8)
      const kPre = cover.regionParents[pOff + 2] | (cover.regionParents[pOff + 3] << 8)
      expect(cPre).toBeGreaterThanOrEqual(1)
      expect(kPre).toBeGreaterThanOrEqual(cPre)
      if (r.depth === 1) {
        expect(cPre).toBe(r.pre)
        expect(kPre).toBe(r.pre)
        // Depth-1 countries encode zero county hue shift (exact byte 128) and country dS/dL in G/B.
        const tIdx = tints.get(r.id) ?? 0
        const expectedTint = COUNTRY_TINTS[tIdx]
        const mOff = r.pre * 4
        expect(cover.regionMeta[mOff]).toBe(128)
        const dS = (cover.regionMeta[mOff + 1] / 255) * 2 - 1
        const dL = (cover.regionMeta[mOff + 2] / 255) * 2 - 1
        expect(Math.abs(dS - expectedTint[1])).toBeLessThan(0.01)
        expect(Math.abs(dL - expectedTint[2])).toBeLessThan(0.01)
      } else if (r.depth >= 2) {
        // Counties and deeper descendants carry only the county's ±6° hue shift (no leftover family hue rotation).
        const mOff = r.pre * 4
        const dH = ((cover.regionMeta[mOff] - 128) / 127) * COVER_MAX_HUE_SHIFT
        expect(Math.abs(dH)).toBeLessThanOrEqual(COVER_MAX_HUE_SHIFT + 1e-6)
      }
    }
  })

  it('drives lens, lineage, view, and selected-hex state via injected uniforms and uRegionLens bytes', () => {
    const store = { shapes: new Map(), islands: new Map(), covers: new Map() }
    const world = computeWorld({ bundle: mapTerrainFixture(), heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true })
    const ctrl = attachCoverShader(mat, world.coverMap)
    const shader = compileCoverShader(mat)

    expect(ctrl.regionById.size).toBe(world.coverMap.regionCount)
    expect(shader.fragmentShader).toContain('coverPickBest(')
    expect(shader.fragmentShader).toContain('dFdx(vTerrainWorldPos.xz)')
    expect(shader.vertexShader).toContain('mix(transformed.y, aFarY, uLodMorph)')

    ctrl.setView(0.04, 2)
    expect(shader.uniforms.uUpp.value).toBe(0.04)
    expect(shader.uniforms.uDpr.value).toBe(2)
    expect(shader.uniforms.uLodMorph.value).toBeCloseTo(terrainLodMorph(0.04), 6)
    expect(shader.uniforms.uCountryOpacity.value).toBeGreaterThan(0)
    expect(shader.uniforms.uCountyOpacity.value).toBeGreaterThan(0)
    expect(shader.uniforms.uEstateOpacity.value).toBe(0)

    const sample = world.coverMap.regions.find(r => r.depth >= 1)!
    ctrl.setLighting(
      true,
      { type: 'search', value: sample.id, contIds: new Set(), areaIds: new Set(), cityIds: new Set(), activeContIds: new Set() },
      '#4aa3a0',
      o => o.id === sample.area || o.id === sample.id,
    )
    expect(shader.uniforms.uNight.value).toBe(1)
    expect(shader.uniforms.uLensActive.value).toBe(1)
    const lensBytes = (shader.uniforms.uRegionLens.value as THREE.DataTexture).image.data as Uint8Array
    expect(lensBytes[sample.pre * 4]).toBe(255)
    const nonMatch = world.coverMap.regions.find(r => r.area !== sample.area && r.id !== sample.id)
    if (nonMatch) expect(lensBytes[nonMatch.pre * 4]).toBe(0)

    ctrl.setLineage([{ pre: sample.pre, post: sample.post }])
    expect(shader.uniforms.uLineageCount.value).toBe(1)
    expect(lensBytes[sample.pre * 4 + 1]).toBe(1)
    ctrl.setLineage([])
    expect(shader.uniforms.uLineageCount.value).toBe(0)
    expect(lensBytes[sample.pre * 4 + 1]).toBe(0)

    ctrl.setSelectedHex({ x: 1.5, z: -2.0 })
    expect((shader.uniforms.uSelectedHex.value as THREE.Vector3).toArray()).toEqual([1.5, -2.0, 1])
    ctrl.setSelectedHex(null)
    expect((shader.uniforms.uSelectedHex.value as THREE.Vector3).z).toBe(0)

    // Verify cover pattern shader stays within the <= 6 tiling-noise sample budget using explicit textureGrad
    // with gradients computed outside the region branch, and exposes wetness per world build in uRegionCover.
    const gradSamples = (shader.fragmentShader.match(/textureGrad\(uCoverNoise\b/g) ?? []).length
    expect(gradSamples).toBeGreaterThanOrEqual(1)
    expect(gradSamples).toBeLessThanOrEqual(6)
    expect(shader.fragmentShader).not.toContain('texture2D(uCoverNoise')
    expect(shader.fragmentShader.indexOf('vec2 coverWpDx = dFdx(coverWp)')).toBeLessThan(
      shader.fragmentShader.indexOf('if (coverInBounds)'),
    )
    const coverBytes = (shader.uniforms.uRegionCover.value as THREE.DataTexture).image.data as Uint8Array
    expect(coverBytes[sample.pre * 4] & 7).toBe(sample.familyCode)
    expect(coverBytes[sample.pre * 4 + 1]).toBe(Math.round(sample.wetness * 255))

    ctrl.dispose()
    mat.dispose()
  })
})
