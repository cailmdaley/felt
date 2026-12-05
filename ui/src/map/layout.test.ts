import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { localHour, zone } from '../sdk/civilDay.js'
import {
  BIOME_IDS,
  biomeOf,
  birth,
  children,
  DIRECTIONS,
  distance,
  key,
  layout,
  nest,
  normalizeBiome,
  parent,
  RADIUS,
  seatSpacing,
  unworld,
  type ShapeCache,
} from './layout.js'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { loomFixture } from '../../scripts/map-fixture-gen.js'
import { COTTAGE_WIDTH } from './scale.js'
import { cityState, collectHosts, hostColor, mergeCompositeSnapshot } from './states.js'
import type { AtlasLayout, TerrainBundle, TreeLink, TreeRow } from './types.js'

function syntheticBundle(): TerrainBundle {
  return {
    origins: { alpha: { stale: false, fibers: 12 }, beta: { stale: false, fibers: 8 } },
    continents: [
      {
        id: 'atlas',
        uid: '01ARZ3NDEKTSV4RRFFQ69G5C01',
        bornAt: '2025-01-10T00:00:00Z',
        name: 'Atlas',
        kind: 'project',
        shared: true,
        total: 420,
        cities: 8,
        citedBy: 950,
        maxDepth: 6,
        topLevelBreadth: 12,
        recentRatio: 0.25,
      },
      {
        id: 'beacon',
        uid: '01ARZ3NDEKTSV4RRFFQ69G5C02',
        bornAt: '2025-02-10T00:00:00Z',
        name: 'Beacon',
        kind: 'project',
        shared: false,
        total: 260,
        cities: 5,
        citedBy: 480,
        maxDepth: 4,
        topLevelBreadth: 9,
        recentRatio: 0.42,
      },
      {
        id: 'harbor',
        uid: '01ARZ3NDEKTSV4RRFFQ69G5C03',
        bornAt: '2025-03-10T00:00:00Z',
        name: 'Harbor',
        kind: 'project',
        shared: true,
        total: 140,
        cities: 3,
        citedBy: 210,
        maxDepth: 3,
        topLevelBreadth: 6,
        recentRatio: 0.14,
      },
      {
        id: 'guild',
        uid: '01ARZ3NDEKTSV4RRFFQ69G5C04',
        bornAt: '2025-04-10T00:00:00Z',
        name: 'Guild',
        kind: 'guild',
        shared: false,
        total: 180,
        cities: 2,
        citedBy: 310,
        maxDepth: 4,
        topLevelBreadth: 5,
        recentRatio: 0.3,
      },
      {
        id: 'shoals',
        uid: '01ARZ3NDEKTSV4RRFFQ69G5C05',
        bornAt: '2025-05-10T00:00:00Z',
        name: 'Shoals',
        kind: 'shoals',
        shared: false,
        total: 4,
        cities: 0,
        citedBy: 5,
        maxDepth: 1,
        topLevelBreadth: 1,
        recentRatio: 0.5,
      },
    ],
    areas: [
      { id: 'atlas/core', uid: '01ARZ3NDEKTSV4RRFFQ69G5A01', bornAt: '2025-01-11T00:00:00Z', name: 'Core', continent: 'atlas', mass: 220, cities: 5, citedBy: 620, maxDepth: 6, sampleFibers: ['Core spec'] },
      { id: 'atlas/sim', uid: '01ARZ3NDEKTSV4RRFFQ69G5A02', bornAt: '2025-01-20T00:00:00Z', name: 'Sim', continent: 'atlas', mass: 120, cities: 2, citedBy: 210, maxDepth: 4, sampleFibers: ['Sim run'] },
      { id: 'atlas/docs', uid: '01ARZ3NDEKTSV4RRFFQ69G5A03', bornAt: '2025-02-01T00:00:00Z', name: 'Docs', continent: 'atlas', mass: 80, cities: 1, citedBy: 120, maxDepth: 3, sampleFibers: ['Docs index'] },
      { id: 'beacon/engine', uid: '01ARZ3NDEKTSV4RRFFQ69G5A04', bornAt: '2025-02-11T00:00:00Z', name: 'Engine', continent: 'beacon', mass: 170, cities: 3, citedBy: 330, maxDepth: 4, sampleFibers: ['Engine loop'] },
      { id: 'beacon/ui', uid: '01ARZ3NDEKTSV4RRFFQ69G5A05', bornAt: '2025-02-20T00:00:00Z', name: 'UI', continent: 'beacon', mass: 90, cities: 2, citedBy: 150, maxDepth: 3, sampleFibers: ['UI layout'] },
      { id: 'harbor/dock', uid: '01ARZ3NDEKTSV4RRFFQ69G5A06', bornAt: '2025-03-11T00:00:00Z', name: 'Dock', continent: 'harbor', mass: 140, cities: 3, citedBy: 210, maxDepth: 3, sampleFibers: ['Dock API'] },
      { id: 'guild/roles', uid: '01ARZ3NDEKTSV4RRFFQ69G5A07', bornAt: '2025-04-11T00:00:00Z', name: 'Roles', continent: 'guild', mass: 180, cities: 2, citedBy: 310, maxDepth: 4, sampleFibers: ['Operator'] },
    ],
    areaLinks: [
      { a: 'atlas/core', b: 'atlas/sim', w: 28 },
      { a: 'atlas/sim', b: 'atlas/docs', w: 14 },
      { a: 'beacon/engine', b: 'beacon/ui', w: 18 },
    ],
    domainLinks: [
      { a: 'atlas', b: 'beacon', w: 32 },
      { a: 'atlas', b: 'harbor', w: 16 },
      { a: 'beacon', b: 'harbor', w: 6 },
    ],
    cities: [
      { id: 'atlas/core/lead', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA1', name: 'Atlas Lead', continent: 'atlas', area: 'atlas/core', parent: null, citedBy: 14, isOrchestrator: true, state: 'working', host: 'alpha' },
      { id: 'atlas/core/solver', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA2', name: 'Solver', continent: 'atlas', area: 'atlas/core', parent: 'atlas/core/lead', citedBy: 8, state: 'ask', host: 'alpha' },
      { id: 'atlas/core/check', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA3', name: 'Check', continent: 'atlas', area: 'atlas/core', parent: 'atlas/core/lead', citedBy: 1, state: 'resting', host: 'beta' },
      { id: 'atlas/core/audit', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA4', name: 'Audit', continent: 'atlas', area: 'atlas/core', parent: 'atlas/core/lead', citedBy: 3, state: 'closed', tempered: true, host: 'alpha' },
      { id: 'atlas/core/draft', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA5', name: 'Draft', continent: 'atlas', area: 'atlas/core', parent: 'atlas/core/lead', citedBy: 0, state: 'draft', host: 'beta' },
      { id: 'atlas/sim/sweep', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA6', name: 'Sweep', continent: 'atlas', area: 'atlas/sim', parent: 'atlas/core/lead', citedBy: 5, state: 'working', host: 'beta' },
      { id: 'atlas/sim/plot', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA7', name: 'Plot', continent: 'atlas', area: 'atlas/sim', parent: 'atlas/sim/sweep', citedBy: 1, state: 'resting', host: 'alpha' },
      { id: 'atlas/docs/guide', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA8', name: 'Guide', continent: 'atlas', area: 'atlas/docs', parent: null, citedBy: 4, state: 'resting', host: 'alpha' },
      { id: 'beacon/engine/core', uid: '01ARZ3NDEKTSV4RRFFQ69G5FA9', name: 'Engine Core', continent: 'beacon', area: 'beacon/engine', parent: null, citedBy: 9, isOrchestrator: true, state: 'working', host: 'beta' },
      { id: 'beacon/engine/io', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAA', name: 'IO', continent: 'beacon', area: 'beacon/engine', parent: 'beacon/engine/core', citedBy: 2, state: 'ask', host: 'beta' },
      { id: 'beacon/engine/bench', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAB', name: 'Bench', continent: 'beacon', area: 'beacon/engine', parent: 'beacon/engine/core', citedBy: 1, state: 'closed', tempered: false, host: 'alpha' },
      { id: 'beacon/ui/board', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAC', name: 'Board', continent: 'beacon', area: 'beacon/ui', parent: 'beacon/engine/core', citedBy: 6, state: 'working', host: 'alpha' },
      { id: 'beacon/ui/theme', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAD', name: 'Theme', continent: 'beacon', area: 'beacon/ui', parent: 'beacon/ui/board', citedBy: 1, state: 'resting', host: 'alpha' },
      { id: 'harbor/dock/api', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAE', name: 'Dock API', continent: 'harbor', area: 'harbor/dock', parent: null, citedBy: 7, isOrchestrator: true, state: 'resting', host: 'gamma' },
      { id: 'harbor/dock/sync', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAF', name: 'Sync', continent: 'harbor', area: 'harbor/dock', parent: 'harbor/dock/api', citedBy: 2, state: 'working', host: 'gamma' },
      { id: 'harbor/dock/auth', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAG', name: 'Auth', continent: 'harbor', area: 'harbor/dock', parent: 'harbor/dock/api', citedBy: 1, state: 'resting', host: 'alpha' },
      { id: 'guild/roles/op', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAH', name: 'Operator', continent: 'guild', area: 'guild/roles', parent: null, citedBy: 8, state: 'resting', host: 'alpha' },
      { id: 'guild/roles/watch', uid: '01ARZ3NDEKTSV4RRFFQ69G5FAJ', name: 'Watch', continent: 'guild', area: 'guild/roles', parent: null, citedBy: 3, state: 'working', host: 'beta' },
    ],
  }
}

describe('map layout geometry & determinism', () => {
  it('aperture-4 dilates without rotating: parent(nest(p)) == p and children(p) all have parent p', () => {
    expect(nest({ q: 1, r: 0 })).toEqual({ q: 2, r: 0 })
    expect(nest({ q: 0, r: 1 })).toEqual({ q: 0, r: 2 })
    expect(nest({ q: 3, r: -2 }, 3)).toEqual({ q: 24, r: -16 })
    for (let q = -6; q <= 6; q++) {
      for (let r = -6; r <= 6; r++) {
        const p = { q, r }
        expect(parent(nest(p))).toEqual(p)
        for (const c of children(p)) {
          expect(parent(c)).toEqual(p)
        }
      }
    }
    expect(birth({ uid: '7ZZZZZZZZZ0000000000000000' })).toBeGreaterThan(Date.now())
    expect(birth({ bornAt: '2026-01-02T03:04:05Z', uid: '7ZZZZZZZZZ0000000000000000' })).toBe(Date.parse('2026-01-02T03:04:05Z'))
    expect(birth({ uid: '01ARZ3NDEKTSV4RRFFQ69G5FAV' })).toBe(Date.parse('2016-07-30T23:54:10.259Z'))
    expect(birth({ id: 'no-birth' })).toBe(Infinity)
  })

  it('younger arrivals keep existing buildings within 0.35 units and non-overlapping', () => {
    const base = syntheticBundle()
    const before = layout(base)

    const younger = Array.from({ length: 6 }, (_, i) => ({
      id: `atlas/core/new-child-${i}`,
      uid: `7ZZZZZZZZZ000000000000000${i}`,
      name: `New Child ${i}`,
      continent: 'atlas',
      area: 'atlas/core',
      parent: 'atlas/core/lead',
      citedBy: 1,
      state: 'working',
      host: 'gamma',
    }))
    const grown: TerrainBundle = {
      ...base,
      cities: [...base.cities, ...younger],
      continents: base.continents.map(c => (c.id === 'atlas' ? { ...c, total: c.total + 6, cities: c.cities + 6 } : c)),
      areas: base.areas.map(a => (a.id === 'atlas/core' ? { ...a, mass: a.mass + 6, cities: a.cities + 6 } : a)),
    }
    const after = layout(grown)
    const at = new Map(after.fibers.map(n => [n.id, n]))
    const contAt = (atlas: AtlasLayout, id: string) => atlas.continents.find(c => c.id === id)!
    for (const n of before.fibers) {
      // Measured in its continent's frame: a continent may shift as its coast grows.
      const m = at.get(n.id)!
      const c0 = contAt(before, n.continent)
      const c1 = contAt(after, n.continent)
      const moved = Math.hypot(m.x - c1.x - (n.x - c0.x), m.z - c1.z - (n.z - c0.z))
      expect(moved, n.id).toBeLessThan(0.35)
    }
    for (let i = 0; i < after.fibers.length; i++) {
      for (let j = i + 1; j < after.fibers.length; j++) {
        const d = Math.hypot(after.fibers[i].x - after.fibers[j].x, after.fibers[i].z - after.fibers[j].z)
        expect(d, `${after.fibers[i].id} / ${after.fibers[j].id}`).toBeGreaterThanOrEqual(COTTAGE_WIDTH)
      }
    }
  })

  it('is invariant to input ordering, link direction, and state/host edits', () => {
    const base = syntheticBundle()
    const before = layout(base)
    const beforeCoords = new Map(before.fibers.map(n => [n.id, [n.x, n.z]]))

    const permuted: TerrainBundle = {
      ...base,
      continents: [...base.continents].reverse(),
      areas: [...base.areas].reverse(),
      cities: [...base.cities].reverse().map(n => ({ ...n, state: 'ask', host: 'delta' })),
      areaLinks: [...base.areaLinks].reverse().map(l => ({ a: l.b, b: l.a, w: l.w })),
      domainLinks: [...base.domainLinks].reverse().map(l => ({ a: l.b, b: l.a, w: l.w })),
    }
    const after = layout(permuted)
    const afterCoords = new Map(after.fibers.map(n => [n.id, [n.x, n.z]]))

    expect(afterCoords).toEqual(beforeCoords)
    expect(after.rivers).toEqual(before.rivers)
    expect(after.lanes).toEqual(before.lanes)
    expect(after.continents.map(c => c.areas.map(a => a.id))).toEqual(before.continents.map(c => c.areas.map(a => a.id)))
  })

  it('maintains exact aperture-4 L1 -> L2 -> L3 parent consistency and land-only roads/rivers', () => {
    const atlas = layout(syntheticBundle())
    const l1Keys = new Set(atlas.level1.map(c => key(c)))
    const l2Map = new Map(atlas.level2.map(t => [key(t), t]))

    for (const t of atlas.level2) {
      expect(key(parent(t))).toBe(t.cell)
      expect(l1Keys.has(t.cell)).toBe(true)
    }
    for (const m of atlas.level3) {
      expect(key(parent(m))).toBe(m.parentTile)
      expect(l2Map.has(m.parentTile)).toBe(true)
      expect(key(parent(parent(m)))).toBe(m.cell)
    }
    for (const p of [...atlas.roads, ...atlas.rivers]) {
      for (const x of p.points) expect(l2Map.has(key(x))).toBe(true)
      for (let i = 1; i < p.points.length; i++) {
        expect(distance(p.points[i - 1], p.points[i])).toBe(1)
      }
    }
    for (const l of atlas.lanes) {
      for (const pt of l.points.filter(x => x.sea)) {
        expect(l2Map.has(key(unworld(pt)))).toBe(false)
      }
    }
  })

  it('assigns biomes/seas generically without hardcoded project names and respects mapConfig.seas & pins', () => {
    // Deterministic fallback into the 4 canonical biome palettes for arbitrary ids
    for (const id of ['alpha-project', 'beta-lab', 'gamma-ops', 'delta-notes']) {
      const b = normalizeBiome(undefined, id)
      expect(BIOME_IDS).toContain(b)
      expect(normalizeBiome(undefined, id)).toBe(b)
    }
    // Accepts canonical biome names and regional aliases
    expect(normalizeBiome('science', 'x')).toBe('mediterranean')
    expect(normalizeBiome('mill-ai', 'x')).toBe('temperate')
    expect(normalizeBiome('life-guild', 'x')).toBe('savanna')
    expect(normalizeBiome('nordic', 'x')).toBe('nordic')

    // Honors optional mapConfig.seas and pins from terrain payload
    const base = syntheticBundle()
    const withConfig: TerrainBundle = {
      ...base,
      mapConfig: {
        seas: {
          atlas: { sea: 'science', x: -10, z: 8 },
          beacon: { sea: 'mill-ai', x: 10, z: -6 },
          harbor: 'nordic',
        },
      },
    }
    const atlas = layout(withConfig)
    const contMap = new Map(atlas.continents.map(c => [c.id, c]))
    expect(biomeOf('atlas', contMap)).toBe('mediterranean')
    expect(biomeOf('beacon', contMap)).toBe('temperate')
    expect(biomeOf('harbor', contMap)).toBe('nordic')
    expect(BIOME_IDS).toContain(biomeOf('guild', contMap))

    // Pins translate continent and detect ocean-buffer collisions
    const shoals = contMap.get('shoals')!
    const pinned = layout(withConfig, { pins: { shoals: { q: shoals.q - 10, r: shoals.r } } })
    expect(pinned.continents.find(c => c.id === 'shoals')?.q).toBe(shoals.q - 10)
    const atlasCont = contMap.get('atlas')!
    expect(() => layout(withConfig, { pins: { beacon: { q: atlasCont.q, r: atlasCont.r } } })).toThrow(/Ocean buffer/)
  })

  it('keeps dense same-sea spring graphs finite and bounded', () => {
    const continents = Array.from({ length: 32 }, (_, i) => ({
      id: `p${String(i).padStart(2, '0')}`,
      uid: `01ARZ3NDEKTSV4RRFFQ69G${String(i).padStart(4, '0')}`,
      bornAt: new Date(Date.UTC(2025, 0, 1) + i * 86_400_000).toISOString(),
      name: `P${i}`,
      kind: 'project',
      total: 100,
      cities: 0,
    }))
    const seas = Object.fromEntries(continents.map(c => [c.id, 'science']))
    for (const w of [300, 10_000]) {
      const domainLinks: Array<{ a: string; b: string; w: number }> = []
      for (let i = 0; i < continents.length; i++) {
        for (let j = i + 1; j < continents.length; j++) {
          domainLinks.push({ a: continents[i].id, b: continents[j].id, w })
        }
      }
      const atlas = layout({ continents, areas: [], areaLinks: [], domainLinks, cities: [], mapConfig: { seas } })
      expect(atlas.continents).toHaveLength(32)
      for (const c of atlas.continents) {
        expect(Number.isFinite(c.q) && Number.isFinite(c.r), `${c.id} w=${w}`).toBe(true)
        expect(Number.isFinite(c.x) && Number.isFinite(c.z), `${c.id} w=${w}`).toBe(true)
        expect(Math.max(Math.abs(c.q), Math.abs(c.r)), `${c.id} w=${w}`).toBeLessThanOrEqual(80)
      }
    }
  })
})

/** Reverse sibling order at every depth of a wire `tree` and remap `treeLinks` indices to match. */
function reverseTree(
  rows: readonly TreeRow[],
  links?: readonly TreeLink[],
): { tree: TreeRow[]; treeLinks: TreeLink[] | undefined } {
  const roots: number[] = []
  const kids: number[][] = Array.from({ length: rows.length }, () => [])
  for (let i = 0; i < rows.length; i++) {
    const p = rows[i][0]
    if (p < 0) roots.push(i)
    else kids[p].push(i)
  }
  const out: TreeRow[] = []
  const oldToNew = new Map<number, number>()
  const visit = (oldIdx: number, newParent: number): void => {
    const newIdx = out.length
    oldToNew.set(oldIdx, newIdx)
    const r = rows[oldIdx]
    out.push(
      r.length === 10
        ? [newParent, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9]]
        : [newParent, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]],
    )
    for (let k = kids[oldIdx].length - 1; k >= 0; k--) visit(kids[oldIdx][k], newIdx)
  }
  for (let i = roots.length - 1; i >= 0; i--) visit(roots[i], -1)
  const treeLinks = links?.map(([a, b, w]) => [oldToNew.get(b)!, oldToNew.get(a)!, w] as TreeLink).reverse()
  return { tree: out, treeLinks }
}

/** Extract a compact subset of continents (with their `tree` and `treeLinks`) from a full bundle. */
function sliceBundle(bundle: TerrainBundle, contIds: readonly string[]): TerrainBundle {
  const keep = new Set(contIds)
  const rows = bundle.tree ?? []
  const rootOfIdx: string[] = new Array(rows.length)
  const newIndex = new Map<number, number>()
  const tree: TreeRow[] = []
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]
    const root = r[0] < 0 ? r[1] : rootOfIdx[r[0]]
    rootOfIdx[i] = root
    if (!keep.has(root)) continue
    const ni = tree.length
    newIndex.set(i, ni)
    const np = r[0] < 0 ? -1 : newIndex.get(r[0])!
    tree.push(
      r.length === 10
        ? [np, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8], r[9]]
        : [np, r[1], r[2], r[3], r[4], r[5], r[6], r[7], r[8]],
    )
  }
  const keptAreaIds = new Set(bundle.areas.filter(a => keep.has(a.continent)).map(a => a.id))
  const treeLinks: TreeLink[] = []
  for (const [a, b, w] of bundle.treeLinks ?? []) {
    const na = newIndex.get(a)
    const nb = newIndex.get(b)
    if (na !== undefined && nb !== undefined) treeLinks.push([na, nb, w])
  }
  return {
    ...bundle,
    continents: bundle.continents.filter(c => keep.has(c.id)),
    areas: bundle.areas.filter(a => keep.has(a.continent)),
    cities: bundle.cities.filter(c => keep.has(c.continent)),
    areaLinks: bundle.areaLinks.filter(l => keptAreaIds.has(l.a) && keptAreaIds.has(l.b)),
    domainLinks: bundle.domainLinks.filter(l => keep.has(l.a) && keep.has(l.b)),
    tree,
    treeLinks,
  }
}

describe('the world is built from structure alone', () => {
  /** Everything a layout puts on the ground, continents', regions' and plain fibers' places included. */
  const ground = (a: AtlasLayout) => ({
    continents: a.continents.map(c => [c.id, c.q, c.r, c.x, c.z, c.areas.map(x => [x.id, x.x, x.z, x.cells, x.extent])]),
    regions: a.regions.map(r => [r.id, r.depth, r.x, r.z, r.cells, r.extent]),
    tiles: a.tiles,
    cells: a.cells,
    level3: a.level3,
    rivers: a.rivers,
    roads: a.roads,
    lanes: a.lanes,
    sites: a.fibers.map(n => [n.id, n.q, n.r, n.x, n.z, n.regionId, n.local]),
    plainFibers: a.plainFibers.map(f => [f.id, f.x, f.z, f.regionId]),
  })
  const base = syntheticBundle()
  const edit = (b: TerrainBundle, f: (b: TerrainBundle) => Partial<TerrainBundle>): TerrainBundle => ({ ...b, ...f(b) })
  const city = (id: string, f: (n: TerrainBundle['cities'][number]) => object) => (b: TerrainBundle) => ({
    cities: b.cities.map(n => (n.id === id ? { ...n, ...f(n) } : n)),
  })
  const area = (id: string, f: (a: TerrainBundle['areas'][number]) => object) => (b: TerrainBundle) => ({
    areas: b.areas.map(a => (a.id === id ? { ...a, ...f(a) } : a)),
  })
  /** One input of one continent's shape changed at a time, each of what `shapeContinent` reads: beacon's, and atlas's sibling links. */
  const edits: Record<string, TerrainBundle> = {
    'continent uid': edit(base, b => ({ continents: b.continents.map(c => (c.id === 'beacon' ? { ...c, uid: '01ARZ3NDEKTSV4RRFFQ69G5ZZZ' } : c)) })),
    'continent total': edit(base, b => ({ continents: b.continents.map(c => (c.id === 'beacon' ? { ...c, total: c.total + 60 } : c)) })),
    'area uid': edit(base, area('beacon/ui', () => ({ uid: '01ARZ3NDEKTSV4RRFFQ69G5ZZY', bornAt: undefined }))),
    'area mass': edit(base, area('beacon/ui', a => ({ mass: a.mass + 60 }))),
    'area bornAt': edit(base, area('beacon/ui', () => ({ bornAt: '2024-01-01T00:00:00Z' }))),
    'city uid': edit(base, city('beacon/ui/theme', () => ({ uid: '01ARZ3NDEKTSV4RRFFQ69G5ZZX' }))),
    'city area': edit(base, city('beacon/ui/theme', () => ({ area: 'beacon/engine' }))),
    'city createdAt': edit(base, city('beacon/ui/theme', () => ({ uid: undefined, createdAt: '2020-01-01T00:00:00Z' }))),
    'sibling link': edit(base, b => ({ areaLinks: b.areaLinks.map(l => (l.a === 'atlas/sim' ? { ...l, w: 400 } : l)) })),
    'a city added': edit(base, b => ({
      cities: [...b.cities, { id: 'beacon/ui/new', uid: '7ZZZZZZZZZ0000000000000001', name: 'New', continent: 'beacon', area: 'beacon/ui', parent: 'beacon/ui/board', state: 'working' }],
    })),
  }

  it('a warm shape cache gives what a cold layout does after any one input changes, and keeps the untouched continents', () => {
    const cold = ground(layout(base))
    const allIds = ['atlas', 'beacon', 'harbor', 'guild', 'shoals']
    for (const [name, bundle] of Object.entries(edits)) {
      const shapes: ShapeCache = new Map()
      layout(base, { shapes })
      expect(shapes.size, `${name}: initial cache size`).toBe(allIds.length)
      const before = new Map(
        allIds.map(id => {
          const entry = shapes.get(id)
          expect(entry?.shape, `${name}: initial ${id}`).toBeDefined()
          expect(entry!.key.length, `${name}: hashed shapeKey for ${id}`).toBeLessThanOrEqual(32)
          return [id, entry!.shape]
        }),
      )
      const fresh = ground(layout(bundle))
      expect(fresh, `${name} changes the ground`).not.toEqual(cold)
      expect(ground(layout(bundle, { shapes })), name).toEqual(fresh)
      const touched = name === 'sibling link' ? 'atlas' : 'beacon'
      expect(shapes.get(touched)?.shape, `${name}: ${touched} replaced`).toBeDefined()
      expect(shapes.get(touched)?.shape, `${name}: ${touched} replaced`).not.toBe(before.get(touched))
      for (const id of allIds.filter(id => id !== touched)) {
        expect(shapes.get(id)?.shape, `${name}: ${id}`).toBe(before.get(id))
      }
    }
  })

  it("threads' live fields move nothing", () => {
    const live = fc.record({
      state: fc.constantFrom('working', 'ask', 'review', 'resting', 'draft', 'closed'),
      status: fc.constantFrom('open', 'active', 'closed'),
      column: fc.constantFrom('in_flight', 'resting', 'awaiting_review', 'tempered', 'discarded', 'drafts'),
      turn: fc.constantFrom('working', 'question', 'none', 'idle'),
      horizon: fc.constantFrom('now', 'stashed'),
      tempered: fc.boolean(),
      host: fc.constantFrom('alpha', 'beta', 'delta'),
      origin: fc.constantFrom('alpha', 'beta', 'delta'),
      outcome: fc.string(),
      rexSession: fc.string(),
    })
    const cold = ground(layout(base))
    const shapes: ShapeCache = new Map()
    fc.assert(
      fc.property(fc.array(live, { minLength: base.cities.length, maxLength: base.cities.length }), lives => {
        const restated = { ...base, cities: base.cities.map((n, i) => ({ ...n, ...lives[i] })) }
        expect(ground(layout(restated))).toEqual(cold)
        expect(ground(layout(restated, { shapes }))).toEqual(cold)
      }),
      { numRuns: 15 },
    )
  })

  it('a warm shape cache stays honest across tree and treeLinks mutations on a deep tree bundle', () => {
    const loom = loomFixture()
    const [cA, cB] = loom.continents.filter(c => c.total >= 60 && c.total <= 350).slice(0, 2)
    expect(cA && cB).toBeTruthy()
    const sliced = sliceBundle(loom, [cA.id, cB.id])
    expect(sliced.tree && sliced.tree.length > 50).toBe(true)

    const shapes: ShapeCache = new Map()
    const coldBase = ground(layout(sliced))
    expect(ground(layout(sliced, { shapes }))).toEqual(coldBase)
    const shapeA0 = shapes.get(cA.id)!.shape
    const shapeB0 = shapes.get(cB.id)!.shape
    expect(shapes.get(cA.id)!.key.length).toBeLessThanOrEqual(32)
    expect(shapes.get(cB.id)!.key.length).toBeLessThanOrEqual(32)

    // Reordering tree siblings and treeLinks reuses both cached continent shapes without rebuilding.
    const rev = reverseTree(sliced.tree!, sliced.treeLinks)
    const reordered: TerrainBundle = { ...sliced, tree: rev.tree, treeLinks: rev.treeLinks }
    expect(ground(layout(reordered, { shapes }))).toEqual(coldBase)
    expect(shapes.get(cA.id)!.shape).toBe(shapeA0)
    expect(shapes.get(cB.id)!.shape).toBe(shapeB0)

    // Mutating a tree node in cA rebuilds cA while preserving cB.
    const targetIdx = sliced.tree!.findIndex((r, i) => i > 0 && r[0] >= 0 && r[3].length > 0 && (sliced.tree![r[0]][1] === cA.id || r[1].startsWith(`/${cA.id}`)))
    expect(targetIdx).toBeGreaterThan(0)
    const mutatedTree: TreeRow[] = sliced.tree!.map((r, i) =>
      i === targetIdx
        ? r.length === 10
          ? [r[0], r[1], r[2], '01ARZ3NDEKTSV4RRFFQ69G5Z99', r[4], r[5], r[6], r[7], r[8] + 100, r[9]]
          : [r[0], r[1], r[2], '01ARZ3NDEKTSV4RRFFQ69G5Z99', r[4], r[5], r[6], r[7], r[8] + 100]
        : r,
    )
    const mutated: TerrainBundle = { ...sliced, tree: mutatedTree }
    const coldMutated = ground(layout(mutated))
    expect(ground(layout(mutated, { shapes }))).toEqual(coldMutated)
    expect(shapes.get(cA.id)!.shape).not.toBe(shapeA0)
    expect(shapes.get(cB.id)!.shape).toBe(shapeB0)

    // Adding a deep treeLink inside cA invalidates cA and matches cold.
    const rootAIdx = mutatedTree.findIndex(r => r[0] < 0 && r[1] === cA.id)
    const depth2InA = mutatedTree
      .map((r, idx) => ({ r, idx }))
      .filter(({ r }) => r[0] >= 0 && mutatedTree[r[0]][0] === rootAIdx && (r[6] & 8) !== 0)
    if (depth2InA.length >= 2) {
      const linked: TerrainBundle = {
        ...mutated,
        treeLinks: [...(mutated.treeLinks ?? []), [depth2InA[0].idx, depth2InA[1].idx, 50]],
      }
      const prevA = shapes.get(cA.id)!.shape
      expect(ground(layout(linked, { shapes }))).toEqual(ground(layout(linked)))
      expect(shapes.get(cA.id)!.shape).not.toBe(prevA)
      expect(shapes.get(cB.id)!.shape).toBe(shapeB0)
    }
  })
})

describe('countries: every depth-1 directory owns its land', () => {
  const bundle = loomFixture()
  const atlas = layout(bundle)
  const cellAt = new Map(atlas.level3.map(m => [key(m), m]))

  it('every directory of two fibers or more owns one connected piece of its own continent, sized by its fibers', () => {
    for (const c of atlas.continents) {
      const land = atlas.level3.filter(m => m.continent === c.id)
      for (const a of c.areas.filter(x => x.id !== c.id && x.mass >= 2)) {
        const mine = land.filter(m => m.area === a.id)
        expect(mine.length, a.id).toBe(a.cells)
        expect(a.cells, a.id).toBeGreaterThanOrEqual(2)
        // Sized by fibers: design §11 promises within 15% of target for regions of >= 8 target cells.
        const target = a.mass * (land.length / c.total)
        if (target >= 8) expect(Math.abs(a.cells / target - 1), a.id).toBeLessThanOrEqual(0.15)
        const seen = new Set([key(mine[0])])
        const queue = [mine[0]]
        while (queue.length) {
          const m = queue.pop()!
          for (const [dq, dr] of DIRECTIONS) {
            const n = cellAt.get(key({ q: m.q + dq, r: m.r + dr }))
            if (n && n.area === a.id && !seen.has(key(n))) {
              seen.add(key(n))
              queue.push(n)
            }
          }
        }
        expect(seen.size, a.id).toBe(mine.length)
      }
      // Nothing folds away: no land belongs to anything but the continent's own countries and seat.
      const owners = new Set([c.id, ...c.areas.filter(a => a.cells > 0).map(a => a.id)])
      expect(land.every(m => owners.has(m.area))).toBe(true)
    }
  })

  it('every building stands in its own directory\'s land, or its continent\'s seat when that has none', () => {
    const regionsById = new Map(atlas.regions.map(r => [r.id, r]))
    for (const c of atlas.continents) {
      const countries = new Set(c.areas.filter(a => a.cells > 0).map(a => a.id))
      for (const n of c.fibers) {
        const ground = cellAt.get(key(unworld(n, RADIUS / 2)))
        expect(ground?.area, n.id).toBe(countries.has(n.area) ? n.area : c.id)
        const expectedRegion = n.regionId ?? (countries.has(n.area) ? n.area : c.id)
        expect(ground?.region ?? ground?.area, `${n.id} deepest region`).toBe(expectedRegion)
      }
    }
    expect(atlas.plainFibers.length).toBeGreaterThan(5000)
    expect(atlas.regions.some(r => r.depth === 2)).toBe(true)
    expect(atlas.regions.some(r => r.depth >= 3)).toBe(true)
    for (const f of atlas.plainFibers) {
      const ground = cellAt.get(key(unworld(f, RADIUS / 2)))
      expect(ground?.continent, f.id).toBe(f.continent)
      const owner = regionsById.get(f.regionId)
      expect(owner, f.id).toBeDefined()
      expect(ground?.region ?? ground?.area, `${f.id} deepest region (depth ${owner?.depth})`).toBe(f.regionId)
      if (owner && owner.depth === 0) {
        expect(ground?.area, f.id).toBe(f.continent)
      } else if (owner && owner.depth >= 1) {
        expect(ground?.area, f.id).toBe(f.area)
      }
    }
  })

  it('is deterministic and blind to input order and link direction', () => {
    const rev = bundle.tree ? reverseTree(bundle.tree, bundle.treeLinks) : { tree: undefined, treeLinks: undefined }
    const again = layout({
      ...bundle,
      continents: [...bundle.continents].reverse(),
      areas: [...bundle.areas].reverse(),
      cities: [...bundle.cities].reverse(),
      areaLinks: [...bundle.areaLinks].reverse().map(l => ({ a: l.b, b: l.a, w: l.w })),
      domainLinks: [...bundle.domainLinks].reverse().map(l => ({ a: l.b, b: l.a, w: l.w })),
      tree: rev.tree,
      treeLinks: rev.treeLinks,
    })
    const owners = (x: AtlasLayout) => new Map(x.level3.map(m => [key(m), [m.area, m.county, m.region]]))
    expect(owners(again)).toEqual(owners(atlas))
    const regions = (x: AtlasLayout) => new Map(x.regions.map(r => [r.id, [r.depth, r.x, r.z, r.cells]]))
    expect(regions(again)).toEqual(regions(atlas))
    const sites = (x: AtlasLayout) => new Map(x.fibers.map(n => [n.id, [n.x, n.z, n.regionId]]))
    expect(sites(again)).toEqual(sites(atlas))
    const plain = (x: AtlasLayout) => new Map(x.plainFibers.map(f => [f.id, [f.x, f.z, f.regionId]]))
    expect(plain(again)).toEqual(plain(atlas))
    expect(again.rivers).toEqual(atlas.rivers)
    expect(again.lanes).toEqual(atlas.lanes)
    expect(again.continents.map(c => c.areas.map(a => a.id))).toEqual(atlas.continents.map(c => c.areas.map(a => a.id)))
  })

  it('keeps every continent an isolated island with a sea gap and connects strong links via sea lanes', () => {
    const fixAtlas = layout(mapTerrainFixture())
    for (const [label, a] of [
      ['synthetic', layout(syntheticBundle())],
      ['mapTerrainFixture', fixAtlas],
      ['loomFixture', atlas],
    ] as const) {
      const tileAt = new Map(a.tiles.map(t => [key(t), t]))
      for (const t of a.tiles) {
        for (let dq = -3; dq <= 3; dq++) {
          for (let dr = -3; dr <= 3; dr++) {
            const d = Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr))
            if (d === 0 || d > 3) continue
            const nb = tileAt.get(`${t.q + dq},${t.r + dr}`)
            if (nb) expect(nb.continent, `${label}: ${t.continent} vs ${nb.continent} at hex dist ${d}`).toBe(t.continent)
          }
        }
      }
    }

    // Strongly linked same-sea continents (meridian <-> solstice) connect by a dashed sea lane, not land.
    expect(fixAtlas.lanes.some(l => (l.a === 'meridian' && l.b === 'solstice') || (l.a === 'solstice' && l.b === 'meridian'))).toBe(true)
  })

  it('omits a phantom 1-cell seat when children cover the continent and keeps crowded buildings from stacking', () => {
    const syn = layout(syntheticBundle())
    expect(syn.level3.filter(m => m.continent === 'harbor' && m.area === 'harbor')).toHaveLength(0)
    expect(syn.level3.filter(m => m.continent === 'guild' && m.area === 'guild')).toHaveLength(0)

    const crowded: TerrainBundle = {
      continents: [{ id: 'solo', name: 'Solo', kind: 'project', total: 60, cities: 8 }],
      areas: [{ id: 'solo/main', name: 'Main', continent: 'solo', mass: 59, cities: 0 }],
      areaLinks: [],
      domainLinks: [],
      cities: Array.from({ length: 8 }, (_, i) => ({
        id: `solo/c${i}`,
        uid: `01ARZ3NDEKTSV4RRFFQ69G5F0${i}`,
        name: `C${i}`,
        continent: 'solo',
        area: 'solo',
        state: 'resting',
      })),
    }
    const placed = layout(crowded)
    const mainCells = placed.level3.filter(m => m.area === 'solo/main')
    expect(mainCells.length).toBeGreaterThan(45)
    const seatCells = new Set(placed.level3.filter(m => m.area === 'solo').map(m => key(m)))
    expect(seatCells.size).toBeGreaterThanOrEqual(1)
    expect(seatCells.size).toBeLessThanOrEqual(15)
    const minGap = seatSpacing(seatCells.size, placed.fibers.length)
    for (let i = 0; i < placed.fibers.length; i++) {
      expect(seatCells.has(key(unworld(placed.fibers[i], RADIUS / 2)))).toBe(true)
      for (let j = i + 1; j < placed.fibers.length; j++) {
        const d = Math.hypot(placed.fibers[i].x - placed.fibers[j].x, placed.fibers[i].z - placed.fibers[j].z)
        expect(d).toBeGreaterThanOrEqual(minGap - 1e-6)
      }
    }
  })

  it('repulsion in large seats (> 36 fibers, spatial grid path) is deterministic and respects seat spacing', () => {
    const count = 48
    const cities = Array.from({ length: count }, (_, i) => ({
      id: `dense/c${String(i).padStart(2, '0')}`,
      uid: `01ARZ3NDEKTSV4RRFFQ69G5D${String(i).padStart(2, '0')}`,
      name: `D${i}`,
      continent: 'dense',
      area: 'dense',
      state: 'resting',
    }))
    const forward = layout({
      continents: [{ id: 'dense', name: 'Dense', kind: 'project', total: 64, cities: count }],
      areas: [],
      areaLinks: [],
      domainLinks: [],
      cities,
    })
    const reversed = layout({
      continents: [{ id: 'dense', name: 'Dense', kind: 'project', total: 64, cities: count }],
      areas: [],
      areaLinks: [],
      domainLinks: [],
      cities: [...cities].reverse(),
    })
    const posOf = (a: AtlasLayout) => new Map(a.fibers.map(f => [f.id, [f.x, f.z]]))
    expect(posOf(reversed)).toEqual(posOf(forward))
    const gap = seatSpacing(forward.level3.length, count)
    for (let i = 0; i < forward.fibers.length; i++) {
      for (let j = i + 1; j < forward.fibers.length; j++) {
        const d = Math.hypot(forward.fibers[i].x - forward.fibers[j].x, forward.fibers[i].z - forward.fibers[j].z)
        expect(d).toBeGreaterThanOrEqual(gap - 1e-6)
      }
    }
  })

  it('handles depth-1 tree directories absent from bundle.areas (e.g. merged continents) across all height modes', () => {
    // Models a map.json merge where tree root "unified" has depth-1 children "/part-a" and "/part-b"
    // that are absent from bundle.areas (which lists leaf areas like "part-a/f1").
    const merged: TerrainBundle = {
      continents: [{ id: 'unified', name: 'Unified', kind: 'project', total: 10, cities: 0, citedBy: 6 }],
      areas: [
        { id: 'part-a/f1', name: 'F1', continent: 'unified', mass: 1, cities: 0, citedBy: 2 },
        { id: 'part-b/f1', name: 'B1', continent: 'unified', mass: 1, cities: 0, citedBy: 1 },
      ],
      areaLinks: [],
      domainLinks: [],
      cities: [],
      tree: [
        [-1, 'unified', 'Unified', '', 0, '', 8, 0, 0, 6],
        [0, '/part-a', 'Part A', '', 0, '', 8, 0, 0, 4],
        [1, 'f1', 'F1', '01ARZ3NDEKTSV4RRFFQ69G5M01', 2, 'open', 1, 0.5, 20000],
        [1, 'f2', 'F2', '01ARZ3NDEKTSV4RRFFQ69G5M02', 1, 'open', 1, 0.5, 20001],
        [1, 'f3', 'F3', '01ARZ3NDEKTSV4RRFFQ69G5M03', 0, 'open', 1, 0.5, 20002],
        [1, 'f4', 'F4', '01ARZ3NDEKTSV4RRFFQ69G5M04', 0, 'open', 1, 0.5, 20003],
        [1, 'f5', 'F5', '01ARZ3NDEKTSV4RRFFQ69G5M05', 0, 'open', 1, 0.5, 20004],
        [0, '/part-b', 'Part B', '', 0, '', 8, 0, 0, 2],
        [7, 'f1', 'B1', '01ARZ3NDEKTSV4RRFFQ69G5M06', 1, 'open', 1, 0.4, 20005],
        [7, 'f2', 'B2', '01ARZ3NDEKTSV4RRFFQ69G5M07', 0, 'open', 1, 0.4, 20006],
        [7, 'f3', 'B3', '01ARZ3NDEKTSV4RRFFQ69G5M08', 0, 'open', 1, 0.4, 20007],
        [7, 'f4', 'B4', '01ARZ3NDEKTSV4RRFFQ69G5M09', 0, 'open', 1, 0.4, 20008],
        [7, 'f5', 'B5', '01ARZ3NDEKTSV4RRFFQ69G5M10', 0, 'open', 1, 0.4, 20009],
      ],
    }
    for (const heightMode of ['citations', 'depth', 'recency'] as const) {
      const atlas = layout(merged, { heightMode })
      expect(atlas.regions.map(r => r.id)).toContain('part-a')
      expect(atlas.regions.map(r => r.id)).toContain('part-b')
      expect(atlas.plainFibers).toHaveLength(10)
      for (const cell of atlas.cells) expect(Number.isFinite(cell.height)).toBe(true)
      for (const tile of atlas.tiles) expect(Number.isFinite(tile.height)).toBe(true)
    }
  })
})

describe('cityState & composite snapshot merge', () => {
  it('separates urgent asks from awaiting review and keeps idle live workers working', () => {
    expect(cityState({ column: 'in_flight', turn: 'question' })).toBe('ask')
    expect(cityState({ column: 'in_flight', turn: 'blocked' })).toBe('ask')
    expect(cityState({ column: 'in_flight', turn: 'idle' })).toBe('working')
    expect(cityState({ column: 'awaiting_review', turn: null })).toBe('review')
    expect(cityState({ column: 'awaiting_review', turn: 'none' })).toBe('review')
    expect(cityState({ column: 'orchestrator_review', turn: 'none' })).toBe('resting')
    expect(cityState({ column: 'in_flight', turn: null })).toBe('working')
    expect(cityState({ column: 'tempered', turn: 'question' })).toBe('closed')
    expect(cityState({ column: 'discarded' })).toBe('closed')
    expect(cityState({ column: 'drafts' })).toBe('draft')
    expect(cityState({ column: 'resting' })).toBe('resting')

    const base = syntheticBundle()
    const merged = mergeCompositeSnapshot(base.cities, {
      origins: { delta: { stale: false, fibers: 2 } },
      fibers: [
        {
          uid: '01ARZ3NDEKTSV4RRFFQ69G5FA1',
          column: 'in_flight',
          turn: 'question',
          origin: 'delta',
          runtime: { state: 'running' },
        },
        {
          uid: '01ARZ3NDEKTSV4RRFFQ69G5FA3',
          column: 'in_flight',
          turn: 'idle',
          origin: 'beta',
          runtime: { state: 'running' },
        },
        {
          uid: '01ARZ3NDEKTSV4RRFFQ69G5FA7',
          column: 'awaiting_review',
          turn: 'none',
          origin: 'alpha',
        },
      ],
    })
    expect(merged.matched).toBe(3)
    expect(merged.changed).toBe(true)
    expect(merged.cities.find(c => c.id === 'atlas/core/lead')?.state).toBe('ask')
    expect(merged.cities.find(c => c.id === 'atlas/core/lead')?.host).toBe('delta')
    expect(merged.cities.find(c => c.id === 'atlas/core/check')?.state).toBe('working')
    expect(merged.cities.find(c => c.id === 'atlas/sim/plot')?.state).toBe('review')

    const atlas = layout({ ...base, cities: merged.cities })
    const atlasCont = atlas.continents.find(c => c.id === 'atlas')!
    expect(atlasCont.fibers.filter(f => f.state === 'ask')).toHaveLength(2)
    expect(atlasCont.fibers.filter(f => f.state === 'review')).toHaveLength(1)

    // Roles/resting urgent turns vs quiet turns, and active-only non-empty ask semantics
    expect(cityState({ column: 'roles', turn: 'question' })).toBe('ask')
    expect(cityState({ column: 'roles', turn: 'none' })).toBe('resting')
    expect(cityState({ column: 'resting', turn: 'blocked' })).toBe('ask')
    expect(cityState({ column: 'resting', turn: 'idle' })).toBe('resting')

    expect(cityState({ column: 'resting', turn: 'none', status: 'open', ask: { text: 'stale question' } })).toBe('resting')
    expect(cityState({ column: 'in_flight', turn: 'working', status: 'active', ask: {} })).toBe('working')
    expect(cityState({ column: 'in_flight', turn: 'working', status: 'active', ask: { text: '   ' } })).toBe('working')
    expect(cityState({ column: 'in_flight', turn: 'working', status: 'active', ask: { text: 'Need decision' } })).toBe('ask')
    expect(cityState({ column: null, turn: null, status: 'active', ask: { text: 'Offline ask' } })).toBe('ask')
    expect(cityState({ column: null, turn: null, status: 'open', ask: { text: 'Stale offline ask' } })).toBe('draft')
    expect(cityState({ column: 'awaiting_review', turn: 'none', status: 'closed', ask: { text: 'old ask' } })).toBe('review')

    // Explicit state map honors 'For the human' and does not treat orchestrator 'To review' as human review
    const explicit = mergeCompositeSnapshot(base.cities, {
      fibers: [
        { uid: '01ARZ3NDEKTSV4RRFFQ69G5FA3', state: 'For the human' },
        { uid: '01ARZ3NDEKTSV4RRFFQ69G5FA7', state: 'To review' },
      ],
    })
    expect(explicit.cities.find(c => c.id === 'atlas/core/check')?.state).toBe('review')
    expect(explicit.cities.find(c => c.id === 'atlas/sim/plot')?.state).toBe('resting')

    // Transitioning review -> tempered / discarded decrements continent review count
    const settledReview = mergeCompositeSnapshot(merged.cities, {
      fibers: [
        { uid: '01ARZ3NDEKTSV4RRFFQ69G5FA7', column: 'tempered', turn: 'none', status: 'closed', tempered: true },
        { uid: '01ARZ3NDEKTSV4RRFFQ69G5FA8', column: 'discarded', turn: 'none', status: 'closed', tempered: false },
      ],
    })
    expect(settledReview.cities.find(c => c.id === 'atlas/sim/plot')?.state).toBe('closed')
    expect(settledReview.cities.find(c => c.id === 'atlas/sim/plot')?.tempered).toBe(true)
    expect(settledReview.cities.find(c => c.id === 'atlas/docs/guide')?.state).toBe('closed')
    expect(settledReview.cities.find(c => c.id === 'atlas/docs/guide')?.tempered).toBe(false)
    const afterAtlas = layout({ ...base, cities: settledReview.cities })
    expect(afterAtlas.continents.find(c => c.id === 'atlas')?.fibers.filter(f => f.state === 'review')).toHaveLength(0)

    // Host list and deterministic dot colors
    const hosts = collectHosts({ origins: merged.origins, cities: merged.cities })
    expect(hosts).toEqual(['alpha', 'beta', 'delta', 'gamma'])
    expect(hostColor('alpha')).toBe(hostColor('alpha'))
    expect(hostColor('alpha')).toMatch(/^#[0-9a-f]{6}$/i)
  })
})

describe('localHour', () => {
  it('returns fractional 24-hour wall-clock hour in [0, 24) across zones and DST', () => {
    const summer = Date.UTC(2026, 6, 15, 14, 30, 0)
    expect(localHour(summer, zone('UTC'))).toBeCloseTo(14.5, 6)
    expect(localHour(summer, zone('America/Los_Angeles'))).toBeCloseTo(7.5, 6)
    expect(localHour(summer, zone('Europe/Paris'))).toBeCloseTo(16.5, 6)

    const winter = Date.UTC(2026, 0, 15, 14, 30, 0)
    expect(localHour(winter, zone('America/Los_Angeles'))).toBeCloseTo(6.5, 6)

    // Wraps cleanly past midnight into [0, 24).
    const lateUtc = Date.UTC(2026, 6, 15, 23, 45, 0)
    expect(localHour(lateUtc, zone('Asia/Tokyo'))).toBeCloseTo(8.75, 6)
    expect(localHour(Date.UTC(2026, 6, 15, 0, 0, 0), zone('UTC'))).toBe(0)
  })
})
