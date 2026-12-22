// The world stage as data: land, water, cover map, countryside, roads, harbours
// and boats, computed from the terrain bundle with no DOM and no GPU, so it can
// be built in a worker and sent to the page as arrays and plain objects.
import {
  MIN_TREE_Y,
  SITE_FOOTING_RADIUS,
  buildCitadel,
  buildCottage,
  buildCoverFlora,
  buildDiscardedRuin,
  buildFooting,
  buildForge,
  buildHarborPier,
  buildHostPennant,
  buildLighthouse,
  buildObservatory,
  buildPlainFiberStructure,
  buildReviewPavilion,
  buildRiparianFlora,
  buildRiverBridge,
  buildRoofPrism,
  buildSailboatsForLane,
  buildSummitTemple,
  buildTemperedVillage,
  buildTree,
  clearance,
  dryWithin,
  footingReach,
  groundUnder,
  plainFiberForm,
  settle,
  site,
  siteBuilding,
} from './assets.js'
import { Batcher } from './batches.js'
import { countryFamily, resolveRegionCovers } from './country.js'
import {
  assembleCoverMap,
  buildLandmassCover,
  landmassCoverKey,
  type CoverMapData,
  type LandmassCover,
} from './coverMap.js'
import { islandInputs, makeTerrainSampler, solveIsland, terrainParams, type IslandInput, type IslandSolve, type TerrainPatch } from './geomorphology.js'
import {
  DIRECTIONS,
  RADIUS,
  TOWN_GAP,
  biomeOf,
  hash,
  hashString,
  key,
  layout,
  seatSpacing,
  unworld,
  world,
  type ShapeCache,
} from './layout.js'
import { buildAlpineConiferBelts, classifyMountainField } from './mountains.js'
import { FOOTPRINT, PROP, SITE_SLOPE } from './scale.js'
import {
  SEA_Y,
  riverWaterArrays,
  terrainArrays,
  type RiverWaterArrays,
  type TerrainArrays,
} from './terrainArrays.js'
import type {
  AssetContext,
  AtlasLayout,
  Axial,
  BatchGroup,
  BoatEntry,
  FineTile,
  HeightMode,
  MicroHex,
  MountainField,
  PickOwner,
  PlacedArea,
  PlacedContinent,
  RenderTier,
  SampledRiverPath,
  TerrainBundle,
  TerrainParams,
  TerrainSampler,
  TileOwner,
  WorldXZ,
} from './types.js'

/** What the world is built from. */
export interface WorldInput {
  bundle: TerrainBundle
  heightMode: HeightMode
  params: TerrainParams
}

/** A bridge a road crosses a river on, at its middle, and what it draws. */
export interface Bridge extends WorldXZ {
  stamp: Map<string, BatchGroup>
}

/** An orchestration road to the thread `to`, drawn while that thread is open; bridges it shares with another road are drawn once. */
export interface RoadStamp {
  to: string
  body: Map<string, BatchGroup>
  bridges: Map<string, Bridge>
}

/** The world stage as data: what the page wraps in meshes. */
export interface WorldData {
  /** The layout, its fibers settled on the solved ground. */
  atlas: AtlasLayout
  mountainField: MountainField
  patches: TerrainPatch[]
  rivers: SampledRiverPath[]
  terrain: TerrainArrays
  /** Land cover texture (region pre, border distance, building density) and per-region metadata textures. */
  coverMap: CoverMapData
  riverWater: RiverWaterArrays
  /** Plain-fiber building roof heights by fiber id, for screen-space picking and labels. */
  plainRoofs: Map<string, number>
  /** Countryside, harbours and boats. */
  batches: Map<string, BatchGroup>
  roads: RoadStamp[]
  /** Boats, whose items are in `batches`. */
  boats: BoatEntry[]
  /** The sea lanes' dashed ribbon: positions and uvs, or null with no lane at sea. */
  lane: { pos: Float32Array; uvs: Float32Array } | null
  /** Milliseconds spent solving continent islands not found in the store. */
  solveMs: number
}

/** Continents' shapes, terrain solves and cover rasters from earlier builds, kept while what each was made from holds. */
export interface WorldStore {
  shapes: ShapeCache
  islands: Map<string, { key: string; solve: IslandSolve }>
  covers: Map<string, { key: string; cover: LandmassCover }>
}

/** Where the tapestry observatory of a thread's building at (x, z) stands, world units: west of it, clear of its widest form. */
export function observatoryAt({ x, z }: WorldXZ): WorldXZ {
  return { x: x - (0.58 + FOOTPRINT.citadel) * PROP, z: z - 0.36 * PROP }
}

/** The key of everything a continent's terrain solve reads structurally (tiles, cited summits in whole doublings, Shuttle thread positions, normalized terrain params — never uncited plain fibers, raw citation counts, or river owner metadata). */
export function islandKey(input: IslandInput): string {
  const { owner: _, params, ...structural } = input
  return hashString(JSON.stringify({ ...structural, params: terrainParams(params) }))
}

/** Each continent's terrain solve: from `store` where its key holds, else solved and stored; continents gone are dropped. */
function solveIslands(inputs: IslandInput[], store: WorldStore): { solves: IslandSolve[]; solveMs: number } {
  const t0 = performance.now()
  const ids = new Set(inputs.map(g => g.id))
  for (const id of store.islands.keys()) if (!ids.has(id)) store.islands.delete(id)
  const solves = inputs.map(input => {
    const k = islandKey(input)
    const hit = store.islands.get(input.id)
    if (hit?.key === k) {
      return {
        patch: hit.solve.patch,
        rivers: hit.solve.rivers.map(r => ({ ...r, owner: input.owner })),
      }
    }
    const solved = solveIsland(input)
    const { flowAngles: _, ...patch } = solved.patch
    const solve: IslandSolve = { patch, rivers: solved.rivers }
    store.islands.set(input.id, { key: k, solve })
    return solve
  })
  return { solves, solveMs: performance.now() - t0 }
}

/** The world stage for `input`, reusing what `store` holds and keeping in it what it makes. */
export function computeWorld({ bundle, heightMode, params }: WorldInput, store: WorldStore): WorldData {
  const atlas = layout(bundle, { heightMode, shapes: store.shapes })
  const contMap = new Map(atlas.continents.map(c => [c.id, c]))
  const tileMap = new Map(atlas.tiles.map(t => [key(t), t]))
  const cityAt = new Map(atlas.fibers.map(n => [key(n), n]))

  const { solves, solveMs } = solveIslands(islandInputs(atlas, contMap, params), store)
  const patches = solves.map(s => s.patch)
  const rivers = solves.flatMap(s => s.rivers)
  const sampler = makeTerrainSampler(patches, rivers, tileMap)
  const mountainField = classifyMountainField(atlas, sampler)

  settleBuildings(atlas, sampler, contMap)

  // Land belongs to a country, or to its continent where it is the continent's seat.
  const landOwners = new Map<string, TileOwner>()
  const landOwner = (id: string, continent: string, level: number): TileOwner => {
    const k = `${level}:${id}`
    const hit = landOwners.get(k)
    if (hit) return hit
    const cont = contMap.get(continent)!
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

  const terrain = terrainArrays({
    patches,
    tileMap,
    l3Tiles: atlas.level3,
    ownerForL2: l2OwnerFor,
    ownerForL3: l3OwnerFor,
    contMap,
  })

  // Build or reuse each continent's cached cover raster, then assemble the global RGBA8 cover texture.
  const l3ByCont = new Map<string, MicroHex[]>()
  for (const m of atlas.level3) {
    let arr = l3ByCont.get(m.continent)
    if (!arr) l3ByCont.set(m.continent, (arr = []))
    arr.push(m)
  }
  const bldgByCont = new Map<string, WorldXZ[]>()
  for (const n of atlas.fibers) {
    let arr = bldgByCont.get(n.continent)
    if (!arr) bldgByCont.set(n.continent, (arr = []))
    arr.push(n)
  }
  for (const f of atlas.plainFibers) {
    let arr = bldgByCont.get(f.continent)
    if (!arr) bldgByCont.set(f.continent, (arr = []))
    arr.push(f)
  }
  const activePatchIds = new Set(patches.map(p => p.id))
  for (const id of store.covers.keys()) if (!activePatchIds.has(id)) store.covers.delete(id)
  const landmassCovers: LandmassCover[] = patches.map(patch => {
    const cells = l3ByCont.get(patch.id) ?? []
    const bldgs = bldgByCont.get(patch.id) ?? []
    const ck = landmassCoverKey(cells, bldgs)
    const hit = store.covers.get(patch.id)
    if (hit?.key === ck) return hit.cover
    const cover = buildLandmassCover(cells, bldgs)
    store.covers.set(patch.id, { key: ck, cover })
    return cover
  })
  const coverMap = assembleCoverMap(atlas, landmassCovers)
  const coverSpecs = resolveRegionCovers(atlas.regions)

  const batcher = new Batcher(id => biomeOf(id, contMap))
  const boats: BoatEntry[] = []
  const ctx: AssetContext = {
    box: batcher.box,
    cyl: batcher.cyl,
    put: batcher.put,
    ao: batcher.ao,
    scale: 1,
    // The world's builders put batch items only: no mesh, texture, signal or smoke.
    textures: {},
    hostColor: () => null,
    biomeOf: id => biomeOf(id, contMap),
    smoke: () => {},
    boats,
    signals: [],
    signal: () => {},
    halo: () => {},
    sampleHeight: (x, z) => sampler.sampleHeight(x, z),
    sampleSlope: (x, z) => sampler.sampleSlope(x, z),
    isInRiver: (x, z) => sampler.isInRiver(x, z),
    isInWater: (x, z) => sampler.isInWater(x, z),
    isNearMountain: t => DIRECTIONS.some(([dq, dr]) => mountainField.l2.has(`${t.q + dq},${t.r + dr}`)),
  }

  // Ground any of a thread's or plain fiber's buildings could stand on, so countryside keeps clear of them.
  const taken: Array<WorldXZ & { r: number }> = []
  for (const n of atlas.fibers) {
    taken.push({ x: n.x, z: n.z, r: footingReach(PROP, FOOTPRINT.citadel) * PROP })
    if (n.hasTapestry) taken.push({ ...observatoryAt(n), r: footingReach(PROP, FOOTPRINT.observatory) * PROP })
  }
  const plainRoofs = new Map<string, number>()
  for (const f of atlas.plainFibers) {
    const form = plainFiberForm(f)
    if (form !== 'field') {
      taken.push({ x: f.x, z: f.z, r: footingReach(PROP, FOOTPRINT[form]) * PROP })
    }
    plainRoofs.set(f.id, buildPlainFiberStructure(ctx, f, coverSpecs.get(f.regionId)))
  }
  // Plain-fiber batches are picked in screen space (not via 3D raycasting).
  for (const batch of batcher.batches.values()) {
    if (batch.tier === 'r_in' || batch.tier === 'r_close' || batch.tier === 'l2_only') batch.pickable = false
  }
  const blocked = clearance(taken)
  buildAlpineConiferBelts(ctx, mountainField, l2OwnerFor, blocked, 'r_in')
  buildCoverFlora(ctx, atlas, sampler, mountainField, coverSpecs, l3OwnerFor, blocked)

  // A road's boxes along `points`, `w` wide, laid on the ground; where it crosses water, bridges kept in `bridges` by place.
  const emitRoadPath = (points: Axial[], w: number, owner: PickOwner, tier: RenderTier, bridges: Map<string, Bridge>): void => {
    const stepsPerEdge = 6
    let wetRun: { ax: number; az: number; bx: number; bz: number; waterY: number } | null = null
    const flushWet = (): void => {
      if (!wetRun) return
      const { ax, az, bx, bz, waterY } = wetRun
      wetRun = null
      const spanLen = Math.hypot(bx - ax, bz - az)
      if (spanLen < 0.05) return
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
          const wy = Math.max(waterY, sampler.riverSurfaceY(mx, mz), sampler.riverSurfaceY(sax, saz), sampler.riverSurfaceY(sbx, sbz))
          bridges.set(bKey, {
            x: mx,
            z: mz,
            stamp: batcher.stamp(() => buildRiverBridge(ctx, sax, saz, sbx, sbz, wy, owner, tier, w + 0.03)),
          })
        }
      }
    }

    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]
      const b = points[i]
      // A road ends at the building it serves, where that building settled
      const A = (i === 1 && cityAt.get(key(a))) || world(a)
      const B = (i === points.length - 1 && cityAt.get(key(b))) || world(b)
      const nearRiverTile = Boolean(tileMap.get(key(a))?.river || tileMap.get(key(b))?.river)
      for (let s = 0; s < stepsPerEdge; s++) {
        const f0 = s / stepsPerEdge
        const f1 = (s + 1) / stepsPerEdge
        const ax = A.x + (B.x - A.x) * f0
        const az = A.z + (B.z - A.z) * f0
        const bx = A.x + (B.x - A.x) * f1
        const bz = A.z + (B.z - A.z) * f1
        const mx = (ax + bx) * 0.5
        const mz = (az + bz) * 0.5
        const lakeY = sampler.lakeSurfaceY(mx, mz)
        const inRiv = lakeY !== null || sampler.isInRiver(mx, mz) || (nearRiverTile && sampler.isInRiver(ax, az) && sampler.isInRiver(bx, bz))
        if (inRiv) {
          const wy = Math.max(sampler.riverSurfaceY(mx, mz), lakeY ?? -Infinity)
          if (!wetRun) wetRun = { ax, az, bx, bz, waterY: wy }
          else {
            wetRun.bx = bx
            wetRun.bz = bz
            wetRun.waterY = Math.max(wetRun.waterY, wy)
          }
        } else {
          flushWet()
          const ah = sampler.sampleHeight(ax, az) + 0.026
          const bh = sampler.sampleHeight(bx, bz) + 0.026
          const length = Math.hypot(bx - ax, bz - az)
          if (!length) continue
          const item = batcher.box('road', mx, (ah + bh) / 2, mz, w, 0.024, length + 0.05, owner, 0, Math.atan2(bx - ax, bz - az), tier)
          item.slope = -Math.atan2(bh - ah, length)
        }
      }
    }
    flushWet()
  }

  // Every orchestration road is stamped here; the dress draws those whose thread is open
  const bridgePts = new Map<string, WorldXZ>()
  const roads: RoadStamp[] = []
  for (const r of atlas.roads) {
    const c = contMap.get(r.continent)
    const owner: TileOwner = {
      isTile: true,
      continent: r.continent,
      continentName: c?.name || r.continent,
      areaName: 'Orchestration road (parent → child)',
      mass: c?.total || 0,
      cities: c?.cities || 0,
      citedBy: c?.citedBy || 0,
      shared: Boolean(c?.shared),
    }
    const bridges = new Map<string, Bridge>()
    const body = batcher.stamp(() => emitRoadPath(r.points, 0.045, owner, 'l2_only', bridges))
    roads.push({ to: r.to, body, bridges })
    for (const [k, b] of bridges) bridgePts.set(k, b)
  }

  buildRiparianFlora(ctx, sampler, atlas, mountainField, [...bridgePts.values()], coverSpecs)

  return {
    atlas,
    mountainField,
    patches,
    rivers,
    terrain,
    coverMap,
    riverWater: riverWaterArrays(sampler, terrain),
    plainRoofs,
    ...seaLanes(atlas, contMap, ctx),
    batches: batcher.batches,
    roads,
    boats,
    solveMs,
  }
}

/**
 * Settle every building (Shuttle threads and plain fibers) off water and steep
 * slopes while staying inside its own region and keeping pairwise spacing from
 * every other building.
 */
export function settleBuildings(
  atlas: AtlasLayout,
  sampler: TerrainSampler,
  contMap: ReadonlyMap<string, AtlasLayout['continents'][number]> = new Map(atlas.continents.map(c => [c.id, c])),
): void {
  const l3Radius = RADIUS * 0.5
  const l3RegionAt = new Map(atlas.level3.map(m => [key(m), m.region ?? m.area]))
  const l3CountryAt = new Map(atlas.level3.map(m => [key(m), m.area]))

  const seatCellCounts = new Map<string, number>()
  const regionCells = new Map<string, AtlasLayout['level3'][number][]>()
  const countryCells = new Map<string, AtlasLayout['level3'][number][]>()
  const contCells = new Map<string, AtlasLayout['level3'][number][]>()
  for (const m of atlas.level3) {
    const rid = m.region ?? m.area
    seatCellCounts.set(rid, (seatCellCounts.get(rid) ?? 0) + 1)
    let rc = regionCells.get(rid)
    if (!rc) regionCells.set(rid, (rc = []))
    rc.push(m)
    let ac = countryCells.get(m.area)
    if (!ac) countryCells.set(m.area, (ac = []))
    ac.push(m)
    let cc = contCells.get(m.continent)
    if (!cc) contCells.set(m.continent, (cc = []))
    cc.push(m)
  }
  const regionById = new Map(atlas.regions.map(r => [r.id, r]))
  const regionTotalCells = new Map(atlas.regions.map(r => [r.id, r.cells]))

  type Entry = {
    x: number
    z: number
    regionId: string
    area: string
    continent: string
    gap: number
    gx: number
    gz: number
    city?: AtlasLayout['fibers'][number]
    plain?: AtlasLayout['plainFibers'][number]
  }

  const entries: Entry[] = []
  const regionMemberCounts = new Map<string, number>()
  for (const n of atlas.fibers) {
    const rid = n.regionId ?? l3RegionAt.get(key(unworld(n, l3Radius))) ?? n.area
    regionMemberCounts.set(rid, (regionMemberCounts.get(rid) ?? 0) + 1)
    entries.push({ x: n.x, z: n.z, regionId: rid, area: n.area, continent: n.continent, gap: TOWN_GAP, gx: 0, gz: 0, city: n })
  }
  for (const f of atlas.plainFibers) {
    const rid = f.regionId ?? l3RegionAt.get(key(unworld(f, l3Radius))) ?? f.area
    regionMemberCounts.set(rid, (regionMemberCounts.get(rid) ?? 0) + 1)
    entries.push({ x: f.x, z: f.z, regionId: rid, area: f.area, continent: f.continent, gap: TOWN_GAP, gx: 0, gz: 0, plain: f })
  }

  const invCell = 1 / TOWN_GAP
  // Cells by number: this lookup runs for every spot a building tries.
  const cell = (gx: number, gz: number): number => gx * 0x10000 + gz
  const grid = new Map<number, number[]>()
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const cells = seatCellCounts.get(e.regionId) ?? regionTotalCells.get(e.regionId) ?? 1
    e.gap = seatSpacing(cells, regionMemberCounts.get(e.regionId) ?? 1)
    e.gx = Math.floor(e.x * invCell)
    e.gz = Math.floor(e.z * invCell)
    const gk = cell(e.gx, e.gz)
    let bucket = grid.get(gk)
    if (!bucket) grid.set(gk, (bucket = []))
    bucket.push(i)
  }

  const tooClose = (idx: number, px: number, pz: number, myGap: number): boolean => {
    const gx = Math.floor(px * invCell)
    const gz = Math.floor(pz * invCell)
    for (let ox = -1; ox <= 1; ox++) {
      for (let oz = -1; oz <= 1; oz++) {
        const bucket = grid.get(cell(gx + ox, gz + oz))
        if (!bucket) continue
        for (let bi = 0; bi < bucket.length; bi++) {
          const j = bucket[bi]
          if (j === idx) continue
          const o = entries[j]
          const minDist = (myGap + o.gap) * 0.5
          if (Math.hypot(px - o.x, pz - o.z) < minDist) return true
        }
      }
    }
    return false
  }

  // Scan candidate points inside `cells` for the nearest dry, properly-spaced spot (footing-dry preferred over bank-dry).
  const findDryInCells = (
    cells: readonly AtlasLayout['level3'][number][],
    origX: number,
    origZ: number,
    idx: number,
    myGap: number,
    footingOnly = false,
  ): WorldXZ | null => {
    let best: WorldXZ | null = null
    let bestScore = Infinity
    let bank: WorldXZ | null = null
    let bankScore = Infinity
    const consider = (px: number, pz: number): void => {
      if (tooClose(idx, px, pz, myGap)) return
      const sc = Math.hypot(px - origX, pz - origZ) + 2 * Math.max(0, sampler.sampleSlope(px, pz) - SITE_SLOPE)
      if (sc < bestScore && dryWithin(sampler, px, pz, SITE_FOOTING_RADIUS)) {
        best = { x: px, z: pz }
        bestScore = sc
      } else if (!footingOnly && sc < bankScore && !sampler.isInWater(px, pz)) {
        bank = { x: px, z: pz }
        bankScore = sc
      }
    }
    const rings = [
      { r: l3Radius * 0.34, n: 6 },
      { r: l3Radius * 0.52, n: 12 },
      { r: l3Radius * 0.72, n: 12 },
    ]
    for (const m of cells) {
      const mk = key(m)
      const c = world(m, l3Radius)
      consider(c.x, c.z)
      for (const { r, n } of rings) {
        for (let k = 0; k < n; k++) {
          const a = (k * 2 * Math.PI) / n
          const px = c.x + Math.cos(a) * r
          const pz = c.z + Math.sin(a) * r
          if (key(unworld({ x: px, z: pz }, l3Radius)) === mk) consider(px, pz)
        }
      }
    }
    return best ?? (footingOnly ? null : bank)
  }

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    const citers = e.city ? (e.city.citedBy ?? 0) : (e.plain?.citers ?? 0)
    if (dryWithin(sampler, e.x, e.z, SITE_FOOTING_RADIUS) && (citers >= 4 || sampler.sampleSlope(e.x, e.z) <= SITE_SLOPE)) continue
    const k3 = key(unworld(e, l3Radius))
    const region = l3RegionAt.get(k3)
    const country = l3CountryAt.get(k3)
    const inOwn =
      region !== undefined
        ? (px: number, pz: number) => l3RegionAt.get(key(unworld({ x: px, z: pz }, l3Radius))) === region
        : country !== undefined
          ? (px: number, pz: number) => l3CountryAt.get(key(unworld({ x: px, z: pz }, l3Radius))) === country
          : undefined
    let at = settle(sampler, e.x, e.z, inOwn, (px, pz) => tooClose(i, px, pz, e.gap))
    // If local rings missed a footing-dry spot inside the building's own region, scan all of its own cells first.
    if (!dryWithin(sampler, at.x, at.z, SITE_FOOTING_RADIUS)) {
      const ownFoot = findDryInCells(regionCells.get(region ?? e.regionId) ?? [], e.x, e.z, i, e.gap, !sampler.isInWater(at.x, at.z))
      if (ownFoot) at = ownFoot
    }
    // If the building is still in water (its own region has no available dry ground), climb ancestor regions.
    if (sampler.isInWater(at.x, at.z)) {
      let rescued: WorldXZ | null = null
      let ancId = regionById.get(region ?? e.regionId)?.parentId ?? null
      while (ancId && !rescued) {
        const anc = regionById.get(ancId)
        rescued = findDryInCells(regionCells.get(ancId) ?? [], e.x, e.z, i, e.gap)
        if (!rescued && anc && anc.depth >= 1) {
          const subCells = (contCells.get(anc.continent) ?? []).filter(m => {
            const r = regionById.get(m.region ?? m.area)
            return r ? anc.pre <= r.pre && r.pre <= anc.post : false
          })
          rescued = findDryInCells(subCells, e.x, e.z, i, e.gap)
        }
        ancId = anc?.parentId ?? null
      }
      if (!rescued) {
        rescued = findDryInCells(countryCells.get(country ?? e.area) ?? [], e.x, e.z, i, e.gap)
      }
      if (!rescued) {
        rescued = findDryInCells(contCells.get(e.continent) ?? [], e.x, e.z, i, e.gap)
      }
      if (rescued) at = rescued
    }
    if (at.x === e.x && at.z === e.z) continue

    const oldBucket = grid.get(cell(e.gx, e.gz))
    if (oldBucket) {
      const pos = oldBucket.indexOf(i)
      if (pos !== -1) oldBucket.splice(pos, 1)
    }
    e.x = at.x
    e.z = at.z
    e.gx = Math.floor(e.x * invCell)
    e.gz = Math.floor(e.z * invCell)
    const nk = cell(e.gx, e.gz)
    let nb = grid.get(nk)
    if (!nb) grid.set(nk, (nb = []))
    nb.push(i)

    const abs = unworld(at)
    if (e.city) {
      const cont = contMap.get(e.city.continent)
      Object.assign(e.city, at, abs, cont ? { local: { q: abs.q - cont.fq, r: abs.r - cont.fr } } : {})
    } else if (e.plain) {
      Object.assign(e.plain, at, abs)
    }
  }
}

/** Portolan dashed ribbon sea lanes, with a harbour pier at each end and sailboats on them. */
function seaLanes(atlas: AtlasLayout, contMap: ReadonlyMap<string, AtlasLayout['continents'][number]>, ctx: AssetContext): Pick<WorldData, 'lane'> {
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

  const harbor = (at: number, pts: WorldXZ[], here: string, there: string, toward: number): void => {
    const portKey = `${Math.round(pts[at].x * 0.5)},${Math.round(pts[at].z * 0.5)}`
    if (placedHarbors.has(portKey)) return
    placedHarbors.add(portKey)
    const c = contMap.get(here)
    const o = contMap.get(there)
    const owner: TileOwner = {
      isTile: true,
      continent: here,
      continentName: c?.name || here,
      areaName: `Harbor Pier (${c?.name || here} ↔ ${o?.name || there} sea lane)`,
      mass: c?.total || 0,
      cities: c?.cities || 0,
      citedBy: c?.citedBy || 0,
      shared: Boolean(c?.shared),
    }
    buildHarborPier(ctx, pts[at], pts[toward], owner, 'all')
  }

  for (const [laneIdx, l] of atlas.lanes.entries()) {
    const pts = l.points
    let run: WorldXZ[] = []
    for (const p of pts) {
      if (p.sea) run.push(p)
      else {
        emitDashedRibbon(run)
        run = []
      }
    }
    emitDashedRibbon(run)
    if (pts.length >= 4) {
      const lastIdx = pts.length - 1
      harbor(0, pts, l.a, l.b, Math.min(2, lastIdx))
      harbor(lastIdx, pts, l.b, l.a, Math.max(0, lastIdx - 2))
      buildSailboatsForLane(ctx, l, laneIdx)
    }
  }
  return { lane: lanePos.length ? { pos: new Float32Array(lanePos), uvs: new Float32Array(laneUvs) } : null }
}

/** What `dressWorld` needs to emit open threads' roads, buildings, and signals onto `batcher`. */
export interface DressWorldInput {
  atlas: AtlasLayout
  roads: readonly RoadStamp[]
  batcher: Batcher
  assetCtx: AssetContext
  contMap: ReadonlyMap<string, PlacedContinent>
  rawHeightAt: (p: Axial) => number
}

/**
 * Emit the standing dress stage — open threads' roads, bridges, buildings,
 * observatories, garden trees, and signals — onto `batcher` and `assetCtx`.
 */
export function dressWorld({ atlas, roads, batcher, assetCtx, contMap, rawHeightAt }: DressWorldInput): void {
  const areaMap = new Map<string, PlacedArea>()
  for (const c of atlas.continents) {
    for (const a of c.areas) areaMap.set(a.id, a)
  }
  const fiberById = new Map(atlas.fibers.map(n => [n.id, n]))
  const poured = new Set<string>()
  for (const r of roads) {
    if (fiberById.get(r.to)?.state === 'closed') continue
    batcher.pour(r.body)
    for (const [k, b] of r.bridges) {
      if (poured.has(k)) continue
      poured.add(k)
      batcher.pour(b.stamp)
    }
  }

  for (const n of atlas.fibers) {
    const { form, chalet, half, ctx, base, low, elevation } = siteBuilding(assetCtx, n)
    const { x, z } = n
    const seed = hash(n.id)
    const areaObj = areaMap.get(n.area)
    n.shared = Boolean(contMap.get(n.continent)?.shared || areaObj?.shared)
    const family = areaObj && n.area !== n.continent ? countryFamily(areaObj.uid || areaObj.id) : null
    n.elevation = elevation
    const landmark = form === 'temple' || n.state === 'ask' || n.state === 'working' || n.isOrchestrator
    const tier: RenderTier = landmark
      ? n.state === 'ask' || n.state === 'working' || n.isOrchestrator
        ? 'all'
        : 'l12'
      : 'r_in'
    if (!landmark) {
      buildRoofPrism(ctx, n, x, base, low, z, half, form, 'l1_only')
    }
    buildFooting(ctx, n, x, base, low, z, half, tier, family)
    assetCtx.signals.push({ type: 'lens-ring', n, x, y: elevation + 0.1 * PROP, z, scale: PROP, pavilion: form === 'pavilion' })

    if (form === 'ruin') {
      buildDiscardedRuin(ctx, n, x, base, z, tier)
      continue
    }
    if (form === 'village') {
      buildTemperedVillage(ctx, n, x, base, z, rawHeightAt(n), tier)
      continue
    }
    if (form === 'temple') {
      buildSummitTemple(ctx, n, x, base, z, tier)
      buildHostPennant(ctx, n, x + 0.34, base + 0.92, z - 0.14)
      if (n.state === 'ask') assetCtx.halo(n, x, base, z, true)
      else if (n.state === 'working') assetCtx.halo(n, x, base, z, false)
    } else if (form === 'lighthouse') buildLighthouse(ctx, n, x, base, z, tier)
    else if (form === 'pavilion') buildReviewPavilion(ctx, n, x, base, z, seed, tier)
    else if (form === 'citadel') buildCitadel(ctx, n, x, base, z, tier)
    else if (form === 'forge') buildForge(ctx, n, x, base, z, tier)
    else buildCottage(ctx, n, x, base, z, tier, chalet)

    if (n.hasTapestry) {
      const o = observatoryAt(n)
      const at = site(ctx.ground, o.x, ctx.ground.sampleHeight(o.x, o.z), o.z, PROP)
      const reach = footingReach(PROP, FOOTPRINT.observatory)
      if (dryWithin(at, o.x, o.z, reach * Math.SQRT2)) {
        const g = groundUnder(at, o.x, o.z, FOOTPRINT.observatory, reach)
        buildFooting(at, n, o.x, g.base, g.low, o.z, FOOTPRINT.observatory, tier, family)
        buildObservatory(at, n, o.x, g.base, o.z, seed, tier)
      }
    }
    const tx = x + 0.4 + half
    const tz = z - 0.54
    const at = ctx.toGround(tx, tz)
    if (!ctx.isInWater(tx, tz) && ctx.sampleSlope(tx, tz) <= 0.62 && ctx.ground.sampleHeight(at.x, at.z) > MIN_TREE_Y) {
      const sp = seed > 0.62 ? 'cypress' : seed > 0.32 ? 'oak' : 'pine'
      buildTree(ctx, tx, ctx.sampleHeight(tx, tz), tz, 0.62 + seed * 0.22, n, sp, 'leaf', 'r_in', seed * Math.PI * 2)
    }
  }
}

/** The buffers of a world's arrays made for it alone: the terrain's, the cover map's, the rivers' and the lanes'. Patches and landmass covers stay with the store. */
export function worldTransfer({ terrain, coverMap, riverWater, lane }: WorldData): ArrayBuffer[] {
  const arrays: ArrayBufferView[] = [
    ...Object.values(terrain).filter(ArrayBuffer.isView),
    ...(terrain.lake ? [terrain.lake.pos, terrain.lake.depths, terrain.lake.ownerIdx] : []),
    coverMap.data,
    coverMap.regionMeta,
    coverMap.regionCover,
    coverMap.regionParents,
    riverWater.positions,
    riverWater.uvs,
    riverWater.widths,
    riverWater.farLift,
    ...(lane ? [lane.pos, lane.uvs] : []),
  ]
  return arrays.map(a => a.buffer as ArrayBuffer)
}
