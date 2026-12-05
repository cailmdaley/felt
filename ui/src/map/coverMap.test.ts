import * as THREE from 'three'
import { describe, expect, it } from 'vitest'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { COUNTRY_TINTS, countryTints } from './country.js'
import {
  COVER_MAX_BORDER_DIST,
  COVER_TEXEL_SIZE,
  assembleCoverMap,
  buildLandmassCover,
} from './coverMap.js'
import { attachCoverShader } from './coverShader.js'
import { DEFAULT_TERRAIN_PARAMS } from './geomorphology.js'
import { RADIUS, layout } from './layout.js'
import type { MicroHex } from './types.js'
import { computeWorld } from './world.js'

const makeCell = (q: number, r: number, area: string, county?: string, region?: string): MicroHex => ({
  q,
  r,
  x: Math.sqrt(3) * (RADIUS * 0.5) * (q + r / 2),
  z: 1.5 * (RADIUS * 0.5) * r,
  level: 3,
  parentTile: '0,0',
  cell: '0,0',
  continent: 'c',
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

describe('coverMap and coverShader', () => {
  it('encodes exact corner-cut ownership (R,G), border distance (B), and building density (A)', () => {
    // Region A at (0,1) surrounded at corner 2 (+90°, between dirs 1=[0,1] and 2=[-1,1]) by Region B -> degree-2 corner cut.
    const aCell = makeCell(0, 1, 'c/a')
    const cells = [aCell, makeCell(0, 2, 'c/b'), makeCell(-1, 2, 'c/b')]
    const lm = buildLandmassCover(cells, [{ x: aCell.x, z: aCell.z }])

    const sample = (wx: number, wz: number) => {
      const tx = Math.floor(wx / COVER_TEXEL_SIZE) - lm.ix0
      const tz = Math.floor(wz / COVER_TEXEL_SIZE) - lm.iz0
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

    // Texel center (0.375, 1.375) lies inside hex (0,1) (cx=0.485, cz=0.840) and beyond the corner-cut chord z=1.260 -> flips to B.
    expect(sample(0.375, 1.375).id).toBe(idB)

    // Far out in sea: id = 0.
    expect(sample(-10, -10).id || 0).toBe(0)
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
        // Verify HSL tint encoding matches COUNTRY_TINTS.
        const tIdx = tints.get(r.id) ?? 0
        const expectedTint = COUNTRY_TINTS[tIdx]
        const mOff = r.pre * 4
        const dH = ((cover.regionMeta[mOff] / 255) * 2 - 1) * 0.25
        const dS = (cover.regionMeta[mOff + 1] / 255) * 2 - 1
        const dL = (cover.regionMeta[mOff + 2] / 255) * 2 - 1
        expect(Math.abs(dH - expectedTint[0])).toBeLessThan(0.005)
        expect(Math.abs(dS - expectedTint[1])).toBeLessThan(0.01)
        expect(Math.abs(dL - expectedTint[2])).toBeLessThan(0.01)
      }
    }
  })

  it('drives lens and lineage via uniforms / tiny region texture with no vertex loop', () => {
    const store = { shapes: new Map(), islands: new Map(), covers: new Map() }
    const world = computeWorld({ bundle: mapTerrainFixture(), heightMode: 'citations', params: { ...DEFAULT_TERRAIN_PARAMS } }, store)
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true })
    const ctrl = attachCoverShader(mat, world.coverMap)

    expect(ctrl.regionById.size).toBe(world.coverMap.regionCount)
    ctrl.setView(0.04)
    ctrl.setLighting(true, { type: 'shared', value: 'shared' }, '#4aa3a0', o => Boolean(o.shared))
    const sample = world.coverMap.regions.find(r => r.depth >= 1)!
    ctrl.setLineage([{ pre: sample.pre, post: sample.post }])
    ctrl.setSelectedHex({ x: 1.5, z: -2.0 })
    ctrl.setSelectedHex(null)
    ctrl.dispose()
    mat.dispose()
  })
})
