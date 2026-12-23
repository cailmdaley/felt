// Property, regression, and stability laws for the nested L3 power-diagram partition.
//
// Tests structural invariants (non-empty, connected, nested, area-accurate,
// deterministic, cell- and node-order independent) over heavy-tailed random
// trees to depth 6-10, concrete regression fixtures from independent review,
// and per-edit-type stability measured on worst single-region centroid
// displacement, overlap = intersection / min(oldArea, newArea), IoU, and
// vanished regions.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  DEFAULT_PARTITION_OPTIONS,
  continentLandCount,
  L3_RADIUS,
  partitionContinent,
  type LandCell,
  type PartitionNode,
  type PartitionOptions,
  type PartitionResult,
  type SiblingLink,
} from './partition.js'
import { buildLandDisk, hexWorld } from '../../harness/land-disk.js'

const L3_CELL_STEP = Math.sqrt(3) * L3_RADIUS // ~0.97 units, centre-to-centre L3 hex spacing

interface GeneratedTree {
  readonly nodes: PartitionNode[]
  readonly links: SiblingLink[]
  readonly maxDepth: number
}

const ULID_ALPHA = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function syntheticUlid(bornMs: number, serial: number): string {
  // Encode timestamp in first 10 Crockford chars + deterministic random tail so
  // generated trees exercise ULID common-prefix hashing just like real stores.
  let t = Math.max(0, Math.floor(bornMs))
  let prefix = ''
  for (let i = 0; i < 10; i++) {
    prefix = ULID_ALPHA[t % 32] + prefix
    t = Math.floor(t / 32)
  }
  let x = (serial + 1) * 0x9e3779b1
  let tail = ''
  for (let i = 0; i < 16; i++) {
    x = Math.imul(x ^ (x >>> 15), 0x85ebca6b)
    x ^= x >>> 13
    tail += ULID_ALPHA[(x >>> 0) % 32]
  }
  return prefix + tail
}

/**
 * Heavy-tailed random fiber tree generator reaching depths 6-10 with Pareto-like
 * branching (a mix of broad directories, small subdirs, hamlets, and deep chains).
 */
function arbHeavyTailedTree(
  minDirs = 8,
  maxDirs = 36,
  minMass = 80,
  maxMass = 320,
  requireDeep = true,
): fc.Arbitrary<GeneratedTree> {
  return fc
    .record({
      seed: fc.integer({ min: 1, max: 0x7fffffff }),
      numDirs: fc.integer({ min: minDirs, max: maxDirs }),
      targetMass: fc.integer({ min: minMass, max: maxMass }),
      targetDepth: fc.integer({ min: requireDeep ? 6 : 2, max: 10 }),
      linkDensity: fc.double({ min: 0, max: 0.35, noNaN: true }),
    })
    .map(({ seed, numDirs, targetMass, targetDepth, linkDensity }) => {
      let state = seed >>> 0
      const nextU32 = (): number => {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0
        return state
      }
      const nextUnit = (): number => nextU32() / 4294967296

      const baseTime = 1_750_000_000_000
      let serial = 0

      interface DraftDir {
        id: string
        uid: string
        parent: string | null
        depth: number
        born: number
        ownLeaves: number
        children: DraftDir[]
        mass: number
      }

      const root: DraftDir = {
        id: 'cont',
        uid: syntheticUlid(baseTime, serial++),
        parent: null,
        depth: 0,
        born: baseTime,
        ownLeaves: 3 + (nextU32() % 8),
        children: [],
        mass: 0,
      }
      const dirs: DraftDir[] = [root]

      let spine = root
      const spineDepth = Math.min(targetDepth, numDirs)
      for (let d = 1; d <= spineDepth; d++) {
        const born = baseTime + (d * 1000 + (nextU32() % 500)) * 1000
        const child: DraftDir = {
          id: `${spine.id}/s${d}`,
          uid: syntheticUlid(born, serial++),
          parent: spine.id,
          depth: d,
          born,
          ownLeaves: 1 + (nextU32() % 4),
          children: [],
          mass: 0,
        }
        spine.children.push(child)
        dirs.push(child)
        spine = child
      }

      for (let i = dirs.length; i <= numDirs; i++) {
        let parent: DraftDir
        if (nextUnit() < 0.65) {
          let totalW = 0
          for (const d of dirs) {
            if (d.depth < 10) totalW += d.children.length + (d.depth === 0 ? 4 : 1)
          }
          let pick = nextUnit() * totalW
          parent = root
          for (const d of dirs) {
            if (d.depth >= 10) continue
            pick -= d.children.length + (d.depth === 0 ? 4 : 1)
            if (pick <= 0) {
              parent = d
              break
            }
          }
        } else {
          const elig = dirs.filter((d) => d.depth < 10)
          parent = elig[nextU32() % elig.length]
        }
        const born = baseTime + (1 + (nextU32() % 200_000)) * 1000
        const child: DraftDir = {
          id: `${parent.id}/d${i}`,
          uid: syntheticUlid(born, serial++),
          parent: parent.id,
          depth: parent.depth + 1,
          born,
          ownLeaves: 1 + (nextU32() % 3),
          children: [],
          mass: 0,
        }
        parent.children.push(child)
        dirs.push(child)
      }

      const baseLeaves = dirs.reduce((acc, d) => acc + d.ownLeaves, 0)
      const extra = Math.max(0, targetMass - baseLeaves)
      const weights = dirs.map(() => {
        const u = nextUnit()
        return 1 / Math.pow(Math.max(0.05, 1 - u), 1.4)
      })
      const wSum = weights.reduce((a, b) => a + b, 0)
      for (let i = 0; i < extra; i++) {
        let pick = nextUnit() * wSum
        let chosen = 0
        for (let j = 0; j < dirs.length; j++) {
          pick -= weights[j]
          if (pick <= 0) {
            chosen = j
            break
          }
        }
        dirs[chosen].ownLeaves++
      }

      const computeMass = (d: DraftDir): number => {
        let m = d.ownLeaves
        for (const c of d.children) m += computeMass(c)
        d.mass = m
        return m
      }
      computeMass(root)

      const nodes: PartitionNode[] = dirs.map((d) => ({
        id: d.id,
        uid: d.uid,
        mass: d.mass,
        born: d.born,
        parent: d.parent,
        isDirectory: true,
      }))

      const links: SiblingLink[] = []
      for (const d of dirs) {
        const ch = d.children
        if (ch.length < 2) continue
        for (let i = 0; i < ch.length; i++) {
          for (let j = i + 1; j < ch.length; j++) {
            if (nextUnit() < linkDensity) {
              links.push({ a: ch[i].id, b: ch[j].id, weight: 1 + (nextU32() % 12) })
            }
          }
        }
      }

      const maxDepth = dirs.reduce((m, d) => Math.max(m, d.depth), 0)
      return { nodes, links, maxDepth }
    })
}

function isConnected(cells: readonly LandCell[], indices: readonly number[]): boolean {
  if (indices.length <= 1) return true
  const set = new Set(indices)
  const seen = new Set<number>([indices[0]])
  const stack = [indices[0]]
  while (stack.length > 0) {
    const u = stack.pop()!
    for (const v of cells[u].neighbors) {
      if (set.has(v) && !seen.has(v)) {
        seen.add(v)
        stack.push(v)
      }
    }
  }
  return seen.size === indices.length
}

function overlapStats(a: readonly number[], b: readonly number[]): { iou: number; overlap: number } {
  const setA = new Set(a)
  let inter = 0
  for (const x of b) if (setA.has(x)) inter++
  const union = setA.size + b.length - inter
  const minArea = Math.min(setA.size, b.length)
  return {
    iou: union === 0 ? 1 : inter / union,
    overlap: minArea === 0 ? 1 : inter / minArea,
  }
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))
  return sorted[idx]
}

/** Recompute subtree masses bottom-up after an edit (preserving each directory's own-leaf count). */
function withRecomputedMasses(
  nodes: readonly PartitionNode[],
  ownLeafDelta: ReadonlyMap<string, number>,
): PartitionNode[] {
  const kids = new Map<string, PartitionNode[]>()
  for (const n of nodes) {
    if (n.parent !== null) {
      let arr = kids.get(n.parent)
      if (!arr) {
        arr = []
        kids.set(n.parent, arr)
      }
      arr.push(n)
    }
  }
  const ownLeaves = new Map<string, number>()
  for (const n of nodes) {
    const ch = kids.get(n.id) ?? []
    const childSum = ch.reduce((s, c) => s + c.mass, 0)
    const baseOwn = Math.max(1, n.mass - childSum)
    ownLeaves.set(n.id, Math.max(1, baseOwn + (ownLeafDelta.get(n.id) ?? 0)))
  }
  const newMass = new Map<string, number>()
  const calc = (id: string): number => {
    const cached = newMass.get(id)
    if (cached !== undefined) return cached
    let m = ownLeaves.get(id) ?? 1
    for (const c of kids.get(id) ?? []) m += calc(c.id)
    newMass.set(id, m)
    return m
  }
  for (const n of nodes) calc(n.id)
  return nodes.map((n) => ({ ...n, mass: newMass.get(n.id)! }))
}

interface PartitionComparison {
  readonly depth1Churn: number
  readonly deepestChurn: number
  readonly maxRegionCentroidSteps: number
  readonly maxD1CentroidSteps: number
  readonly outsideMaxCentroidSteps: number
  readonly p95RegionCentroidSteps: number
  readonly worstOverlapD1: number
  readonly worstOverlapAll: number
  readonly worstIoUD1: number
  readonly worstIoUAll: number
  readonly vanishedCount: number
}

function comparePartitions(
  before: PartitionResult,
  after: PartitionResult,
  sharedCells: number,
  excludeIds: ReadonlySet<string> = new Set(),
): PartitionComparison {
  let d1Changed = 0
  let deepChanged = 0
  const bD1 = before.ownersByDepth[1] ?? before.deepestOwner
  const aD1 = after.ownersByDepth[1] ?? after.deepestOwner
  for (let i = 0; i < sharedCells; i++) {
    if (bD1[i] !== aD1[i]) d1Changed++
    if (before.deepestOwner[i] !== after.deepestOwner[i]) deepChanged++
  }

  const allDisps: number[] = []
  let maxRegionCentroidSteps = 0
  let maxD1CentroidSteps = 0
  let outsideMaxCentroidSteps = 0
  let worstOverlapD1 = 1
  let worstOverlapAll = 1
  let worstIoUD1 = 1
  let worstIoUAll = 1
  let vanishedCount = 0

  for (const [id, regA] of before.regions) {
    if (regA.depth === 0) continue
    const regB = after.regions.get(id)
    if (!regB) {
      if (!excludeIds.has(id)) vanishedCount++
      continue
    }
    const dist = Math.hypot(regA.centroid.x - regB.centroid.x, regA.centroid.z - regB.centroid.z) / L3_CELL_STEP
    allDisps.push(dist)
    if (dist > maxRegionCentroidSteps) maxRegionCentroidSteps = dist
    if (regA.depth === 1 && dist > maxD1CentroidSteps) maxD1CentroidSteps = dist
    if (!excludeIds.has(id) && dist > outsideMaxCentroidSteps) outsideMaxCentroidSteps = dist
    if (regA.cells.length >= 8 && regB.cells.length >= 8 && !excludeIds.has(id)) {
      const { iou, overlap } = overlapStats(regA.cells, regB.cells)
      if (overlap < worstOverlapAll) worstOverlapAll = overlap
      if (regA.depth === 1 && overlap < worstOverlapD1) worstOverlapD1 = overlap
      if (iou < worstIoUAll) worstIoUAll = iou
      if (regA.depth === 1 && iou < worstIoUD1) worstIoUD1 = iou
    }
  }
  allDisps.sort((a, b) => a - b)

  return {
    depth1Churn: sharedCells > 0 ? d1Changed / sharedCells : 0,
    deepestChurn: sharedCells > 0 ? deepChanged / sharedCells : 0,
    maxRegionCentroidSteps,
    maxD1CentroidSteps,
    outsideMaxCentroidSteps,
    p95RegionCentroidSteps: quantile(allDisps, 0.95),
    worstOverlapD1,
    worstOverlapAll,
    worstIoUD1,
    worstIoUAll,
    vanishedCount,
  }
}

describe('buildLandDisk structural invariants', () => {
  it('buildLandDisk(n) is a prefix of buildLandDisk(n + k), connected, and deterministic', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 600 }),
        fc.integer({ min: 1, max: 400 }),
        fc.string({ minLength: 1, maxLength: 32 }),
        (n, k, uid) => {
          const small = buildLandDisk(n, uid)
          const again = buildLandDisk(n, uid)
          const grown = buildLandDisk(n + k, uid)

          // Deterministic
          expect(again).toEqual(small)
          expect(small.length).toBe(n)
          expect(grown.length).toBe(n + k)
          expect(small[0].q).toBe(0)
          expect(small[0].r).toBe(0)

          // Exact prefix: same (q, r, x, z) order and every prior adjacency edge preserved
          for (let i = 0; i < n; i++) {
            expect(grown[i].q).toBe(small[i].q)
            expect(grown[i].r).toBe(small[i].r)
            expect(grown[i].x).toBe(small[i].x)
            expect(grown[i].z).toBe(small[i].z)
            for (const nb of small[i].neighbors) {
              expect(grown[i].neighbors).toContain(nb)
            }
          }

          // Unique cells & single connected landmass at both sizes
          expect(new Set(grown.map((c) => `${c.q},${c.r}`)).size).toBe(n + k)
          expect(isConnected(small, Array.from({ length: n }, (_, i) => i))).toBe(true)
          expect(isConnected(grown, Array.from({ length: n + k }, (_, i) => i))).toBe(true)
        },
      ),
      { seed: 20261204, numRuns: 40 },
    )
  })
})

describe('partitionContinent structural invariants', () => {
  it('every region is non-empty, connected, nested in its parent, and regions >= 8 cells are within 15% of target', () => {
    fc.assert(
      fc.property(arbHeavyTailedTree(8, 32, 90, 280, true), ({ nodes, links, maxDepth }) => {
        expect(maxDepth).toBeGreaterThanOrEqual(6)
        const root = nodes.find((n) => n.parent === null)!
        const land = buildLandDisk(continentLandCount(root.mass), root.uid)
        const res = partitionContinent(land, nodes, links)

        expect(res.rootId).toBe(root.id)
        expect(res.regions.has(root.id)).toBe(true)

        const rootReg = res.regions.get(root.id)!
        expect(rootReg.cells.length).toBe(land.length)

        for (const reg of res.regions.values()) {
          expect(reg.cells.length).toBeGreaterThanOrEqual(1)
          expect(isConnected(land, reg.cells)).toBe(true)
          expect(reg.seatCells.length).toBeGreaterThanOrEqual(1)
          expect(isConnected(land, reg.seatCells)).toBe(true)

          if (reg.parent !== null) {
            const par = res.regions.get(reg.parent)!
            expect(par).toBeDefined()
            const parSet = new Set(par.cells)
            for (const c of reg.cells) expect(parSet.has(c)).toBe(true)
            expect(reg.depth).toBe(par.depth + 1)
          }

          const seen = new Set<number>()
          for (const c of reg.seatCells) {
            expect(seen.has(c)).toBe(false)
            seen.add(c)
          }
          for (const cid of reg.children) {
            const childReg = res.regions.get(cid)!
            expect(childReg).toBeDefined()
            for (const c of childReg.cells) {
              expect(seen.has(c)).toBe(false)
              seen.add(c)
            }
          }
          expect(seen.size).toBe(reg.cells.length)

          if (reg.cells.length < 8) {
            expect(reg.children.length).toBe(0)
          }

          if (reg.depth >= 1 && reg.targetCells >= 8) {
            const relErr = Math.abs(reg.cells.length - reg.targetCells) / reg.targetCells
            expect(relErr).toBeLessThanOrEqual(0.15)
          }
        }

        expect(res.deepestOwner.length).toBe(land.length)
        for (let i = 0; i < land.length; i++) {
          expect(res.regions.get(res.deepestOwner[i])).toBeDefined()
        }
      }),
      { seed: 20261205, numRuns: 24 },
    )
  })

  it('is deterministic and invariant to cell-array permutation, node-array permutation, and link orientation', () => {
    fc.assert(
      fc.property(arbHeavyTailedTree(6, 20, 80, 180, false), fc.integer({ min: 1, max: 9999 }), ({ nodes, links }, permSeed) => {
        const root = nodes.find((n) => n.parent === null)!
        const land = buildLandDisk(continentLandCount(root.mass), root.uid)

        const a = partitionContinent(land, nodes, links)
        const b = partitionContinent(land, nodes, links)
        expect(a.deepestOwner).toEqual(b.deepestOwner)

        // Permute cells deterministically and remap neighbors.
        const n = land.length
        const perm = Array.from({ length: n }, (_, i) => i).sort((i, j) => {
          const hi = Math.imul((i + 1) ^ permSeed, 2654435761) >>> 0
          const hj = Math.imul((j + 1) ^ permSeed, 2654435761) >>> 0
          return hi - hj
        })
        const inv = new Int32Array(n)
        for (let newI = 0; newI < n; newI++) inv[perm[newI]] = newI
        const permLand: LandCell[] = perm.map((oldI) => ({
          x: land[oldI].x,
          z: land[oldI].z,
          neighbors: land[oldI].neighbors.map((nb) => inv[nb]),
        }))

        // Shuffle node order and flip link directions.
        const shuffledNodes = nodes.slice().sort((x, y) => {
          const hx = Math.imul(x.uid.charCodeAt(x.uid.length - 1) ^ permSeed, 2654435761)
          const hy = Math.imul(y.uid.charCodeAt(y.uid.length - 1) ^ permSeed, 2654435761)
          return hx - hy
        })
        const flippedLinks = links
          .slice()
          .reverse()
          .map((l, idx) => (idx % 2 === 0 ? { a: l.b, b: l.a, weight: l.weight } : l))

        const c = partitionContinent(permLand, shuffledNodes, flippedLinks)

        // Every physical cell gets the exact same owner at every depth.
        for (let newI = 0; newI < n; newI++) {
          const oldI = perm[newI]
          expect(c.deepestOwner[newI]).toBe(a.deepestOwner[oldI])
          for (let d = 0; d < a.ownersByDepth.length; d++) {
            expect(c.ownersByDepth[d][newI]).toBe(a.ownersByDepth[d][oldI])
          }
        }

        // Full region metadata (children, hamlets, centroid, seed, physical cell sets) matches identically.
        expect(c.regions.size).toBe(a.regions.size)
        for (const [id, ra] of a.regions) {
          const rc = c.regions.get(id)!
          expect(rc).toBeDefined()
          expect(rc.children).toEqual(ra.children)
          expect(rc.hamlets).toEqual(ra.hamlets)
          expect(rc.centroid.x).toBeCloseTo(ra.centroid.x, 12)
          expect(rc.centroid.z).toBeCloseTo(ra.centroid.z, 12)
          expect(rc.seed.x).toBeCloseTo(ra.seed.x, 12)
          expect(rc.seed.z).toBeCloseTo(ra.seed.z, 12)
          expect(rc.cells.map((idx) => perm[idx])).toEqual(ra.cells)
          expect(rc.seatCells.map((idx) => perm[idx])).toEqual(ra.seatCells)
        }
      }),
      { seed: 20261206, numRuns: 16 },
    )
  })

  it('maxDepth = 1 matches the depth-1 layer of full recursive partitioning', () => {
    fc.assert(
      fc.property(arbHeavyTailedTree(6, 20, 80, 180, false), ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const land = buildLandDisk(continentLandCount(root.mass), root.uid)
        const full = partitionContinent(land, nodes, links)
        const d1Only = partitionContinent(land, nodes, links, { maxDepth: 1 })

        const fullD1 = full.ownersByDepth[1] ?? full.deepestOwner
        expect(d1Only.deepestOwner).toEqual(fullD1)
        for (const reg of d1Only.regions.values()) {
          expect(reg.depth).toBeLessThanOrEqual(1)
        }
      }),
      { seed: 20261207, numRuns: 12 },
    )
  })
})

describe('regression tests from independent review', () => {
  const teleportMasses = [215, 8, 53, 70, 41, 4, 31, 14, 5, 62, 37]
  const teleportNodes: PartitionNode[] = [
    { id: 'r', uid: 'root236', parent: null, mass: 543, born: 0 },
    ...teleportMasses.map((mass, i) => ({
      id: `d${i}`,
      uid: `u236-${i}`,
      parent: 'r',
      mass,
      born: i + 1,
    })),
  ]

  it('root236 single weak link (d8<->d1, weight 1) does not teleport unchanged country d1', () => {
    const land = buildLandDisk(571, 'root236')
    const before = partitionContinent(land, teleportNodes)
    const after = partitionContinent(land, teleportNodes, [{ a: 'd8', b: 'd1', weight: 1 }])

    const m = comparePartitions(before, after, land.length)
    const d1Before = before.regions.get('d1')!
    const d1After = after.regions.get('d1')!
    const d1Disp = Math.hypot(d1Before.centroid.x - d1After.centroid.x, d1Before.centroid.z - d1After.centroid.z) / L3_CELL_STEP
    const d1Ov = overlapStats(d1Before.cells, d1After.cells)

    // Previously d1 teleported 15.49 hex steps with IoU = 0 and overlap = 0.
    expect(d1Disp).toBeLessThan(2.0)
    expect(d1Ov.overlap).toBeGreaterThanOrEqual(0.7)
    expect(m.maxRegionCentroidSteps).toBeLessThan(2.0)
    expect(m.worstOverlapD1).toBeGreaterThanOrEqual(0.7)
    expect(m.vanishedCount).toBe(0)
  })

  it('root236 near-transition weight pair and dense [0..1] sweep exhibit no discontinuous cliff', () => {
    const land = buildLandDisk(571, 'root236')
    const lo = partitionContinent(land, teleportNodes, [{ a: 'd8', b: 'd1', weight: 0.13208117944086556 }], {
      maxDepth: 1,
    })
    const hi = partitionContinent(land, teleportNodes, [{ a: 'd8', b: 'd1', weight: 0.13208117944101105 }], {
      maxDepth: 1,
    })

    // Previously 16 labels flipped on a ~1.1e-13 seed change.
    const pairChanged = lo.deepestOwner.filter((v, i) => v !== hi.deepestOwner[i]).length
    expect(pairChanged).toBeLessThanOrEqual(2)

    let prev = partitionContinent(land, teleportNodes, [], { maxDepth: 1 })
    for (let step = 1; step <= 40; step++) {
      const cur = partitionContinent(land, teleportNodes, [{ a: 'd8', b: 'd1', weight: step * 0.025 }], {
        maxDepth: 1,
      })
      const m = comparePartitions(prev, cur, land.length)
      expect(m.maxRegionCentroidSteps).toBeLessThan(1.5)
      expect(m.worstOverlapD1).toBeGreaterThanOrEqual(0.75)
      expect(m.vanishedCount).toBe(0)
      prev = cur
    }
  })

  it('sibling link relaxation is continuous across touching distance d = dRest (constant denominator)', () => {
    const nodes: PartitionNode[] = [
      { id: 'r', uid: 'touch0', parent: null, mass: 103, born: 0 },
      ...Array.from({ length: 5 }, (_, i) => ({
        id: `d${i}`,
        uid: `touch0-${i}`,
        mass: 20,
        parent: 'r',
        born: i + 1,
      })),
    ]
    const land = buildLandDisk(109, 'touch0')
    const baseLinks: SiblingLink[] = [
      { a: 'd0', b: 'd2', weight: 15 },
      { a: 'd1', b: 'd2', weight: 15 },
      { a: 'd2', b: 'd3', weight: 15 },
      { a: 'd3', b: 'd4', weight: 15 },
    ]
    // Sweep weights across contact transitions and check tiny perturbations never jump seeds.
    for (const w of [0.5, 4.0, 8.01606009698, 15.0, 30.0]) {
      const a = partitionContinent(land, nodes, [...baseLinks, { a: 'd0', b: 'd4', weight: w }], {
        maxDepth: 1,
        solverSteps: 1,
        lloydStrength: 0,
      })
      const b = partitionContinent(land, nodes, [...baseLinks, { a: 'd0', b: 'd4', weight: w + 1e-11 }], {
        maxDepth: 1,
        solverSteps: 1,
        lloydStrength: 0,
      })
      for (let i = 0; i < 5; i++) {
        const ra = a.regions.get(`d${i}`)!
        const rb = b.regions.get(`d${i}`)!
        const jump = Math.hypot(ra.seed.x - rb.seed.x, ra.seed.z - rb.seed.z)
        expect(jump).toBeLessThan(1e-8)
      }
    }
  })

  it('uses a single size-independent sampling rule across the 119->120 cell boundary', () => {
    expect(DEFAULT_PARTITION_OPTIONS.samplesPerCell).toBe(1)
    const nodes: PartitionNode[] = [
      { id: 'r', uid: 'quad119', mass: 113, parent: null, born: 0 },
      { id: 'd0', uid: 'q0', mass: 30, parent: 'r', born: 1 },
      { id: 'd1', uid: 'q1', mass: 25, parent: 'r', born: 2 },
      { id: 'd2', uid: 'q2', mass: 35, parent: 'r', born: 3 },
      { id: 'd3', uid: 'q3', mass: 18, parent: 'r', born: 4 },
    ]
    const l119 = buildLandDisk(119, 'quad119')
    const l120 = buildLandDisk(120, 'quad119')
    const next = nodes.map((n) => (n.id === 'r' ? { ...n, mass: 114 } : n))

    // Default matches explicit samplesPerCell: 1 identically on both sides of 120.
    expect(partitionContinent(l119, nodes, [], { maxDepth: 1 }).deepestOwner).toEqual(
      partitionContinent(l119, nodes, [], { maxDepth: 1, samplesPerCell: 1 }).deepestOwner,
    )
    expect(partitionContinent(l120, next, [], { maxDepth: 1 }).deepestOwner).toEqual(
      partitionContinent(l120, next, [], { maxDepth: 1, samplesPerCell: 1 }).deepestOwner,
    )
  })

  it('ring cell-order reversal and hamlet node-order reversal change nothing', () => {
    const hexDirs: readonly (readonly [number, number])[] = [
      [1, 0],
      [0, 1],
      [-1, 1],
      [-1, 0],
      [0, -1],
      [1, -1],
    ]
    const coords: { q: number; r: number; x: number; z: number }[] = []
    for (let q = -4; q <= 4; q++) {
      for (let r = -4; r <= 4; r++) {
        if (Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r)) === 4) {
          coords.push({ q, r, ...hexWorld(q, r) })
        }
      }
    }
    const ring: LandCell[] = coords.map((c) => ({
      x: c.x,
      z: c.z,
      neighbors: hexDirs
        .map(([dq, dr]) => coords.findIndex((o) => o.q === c.q + dq && o.r === c.r + dr))
        .filter((i) => i >= 0),
    }))
    const ringNodes: PartitionNode[] = [
      { id: 'r', uid: 'ring', mass: 24, born: 0, parent: null },
      { id: 'a', uid: 'aa119', mass: 8, born: 1, parent: 'r' },
      { id: 'b', uid: 'bb119', mass: 8, born: 2, parent: 'r' },
    ]
    const revRing: LandCell[] = ring
      .slice()
      .reverse()
      .map((c) => ({ x: c.x, z: c.z, neighbors: c.neighbors.map((i) => ring.length - 1 - i) }))

    const resA = partitionContinent(ring, ringNodes)
    const resB = partitionContinent(revRing, ringNodes)
    const physicalDiffs = resA.deepestOwner.filter((v, i) => v !== resB.deepestOwner[ring.length - 1 - i]).length
    expect(physicalDiffs).toBe(0)

    // Hamlet metadata order stays canonical regardless of input node order.
    const hamletNodes: PartitionNode[] = [
      { id: 'r', uid: 'r', parent: null, mass: 30, born: 0 },
      { id: 'a', uid: 'a', parent: 'r', mass: 2, born: 1 },
      { id: 'b', uid: 'b', parent: 'r', mass: 2, born: 2 },
    ]
    const hLand = buildLandDisk(8, 'r')
    expect(partitionContinent(hLand, hamletNodes).regions.get('r')!.hamlets).toEqual(['a', 'b'])
    expect(partitionContinent(hLand, hamletNodes.slice().reverse()).regions.get('r')!.hamlets).toEqual(['a', 'b'])
  })
})

describe('stability promises per kind of edit (measured on worst single region)', () => {
  const stableTree = arbHeavyTailedTree(10, 22, 260, 420, false)

  it('rename (same uid, new path) moves nothing at all', () => {
    fc.assert(
      fc.property(stableTree, ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const depth1 = nodes.filter((n) => n.parent === root.id)
        if (depth1.length === 0) return
        const target = depth1[0]
        const renamedId = `${root.id}/renamed-segment`

        const mapId = (id: string): string =>
          id === target.id ? renamedId : id.startsWith(`${target.id}/`) ? renamedId + id.slice(target.id.length) : id

        const renamedNodes = nodes.map((n) => ({
          ...n,
          id: mapId(n.id),
          parent: n.parent === null ? null : mapId(n.parent),
        }))
        const renamedLinks = links.map((l) => ({ a: mapId(l.a), b: mapId(l.b), weight: l.weight }))

        const land = buildLandDisk(continentLandCount(root.mass), root.uid)
        const before = partitionContinent(land, nodes, links)
        const after = partitionContinent(land, renamedNodes, renamedLinks)

        for (let i = 0; i < land.length; i++) {
          expect(after.deepestOwner[i]).toBe(mapId(before.deepestOwner[i]))
        }
        for (const [id, regA] of before.regions) {
          const regB = after.regions.get(mapId(id))!
          expect(regB.cells).toEqual(regA.cells)
          expect(regB.centroid.x).toBeCloseTo(regA.centroid.x, 12)
          expect(regB.centroid.z).toBeCloseTo(regA.centroid.z, 12)
        }
      }),
      { seed: 20261208, numRuns: 16 },
    )
  })

  it('append a fiber: bounded worst single-region centroid displacement, high overlap, no vanished regions', () => {
    const d1Churns: number[] = []
    const maxD1Disps: number[] = []
    const worstOverlaps: number[] = []

    fc.assert(
      fc.property(stableTree, fc.integer({ min: 0, max: 100 }), ({ nodes, links }, pick) => {
        const root = nodes.find((n) => n.parent === null)!
        const target = nodes[pick % nodes.length]
        const afterNodes = withRecomputedMasses(nodes, new Map([[target.id, 1]]))
        const afterRoot = afterNodes.find((n) => n.parent === null)!

        const landBefore = buildLandDisk(continentLandCount(root.mass), root.uid)
        const landAfter = buildLandDisk(continentLandCount(afterRoot.mass), afterRoot.uid)
        const before = partitionContinent(landBefore, nodes, links)
        const after = partitionContinent(landAfter, afterNodes, links)

        const editedPath = new Set<string>()
        const byId = new Map(nodes.map((n) => [n.id, n]))
        let cur: PartitionNode | undefined = target
        while (cur) {
          editedPath.add(cur.id)
          cur = cur.parent ? byId.get(cur.parent) : undefined
        }

        const m = comparePartitions(before, after, Math.min(landBefore.length, landAfter.length), editedPath)
        d1Churns.push(m.depth1Churn)
        maxD1Disps.push(m.maxD1CentroidSteps)
        worstOverlaps.push(m.worstOverlapD1)

        // Worst single country (not just p95) stays put; deeper regions stay bounded too.
        expect(m.depth1Churn).toBeLessThan(0.08)
        expect(m.deepestChurn).toBeLessThan(0.14)
        expect(m.maxD1CentroidSteps).toBeLessThan(2.5)
        expect(m.worstOverlapD1).toBeGreaterThanOrEqual(0.75)
        expect(m.worstOverlapAll).toBeGreaterThanOrEqual(0.6)
        expect(m.vanishedCount).toBe(0)
      }),
      { seed: 20261209, numRuns: 16 },
    )

    d1Churns.sort((a, b) => a - b)
    maxD1Disps.sort((a, b) => a - b)
    worstOverlaps.sort((a, b) => a - b)
    expect(quantile(d1Churns, 0.5)).toBeLessThan(0.025)
    expect(quantile(maxD1Disps, 0.5)).toBeLessThan(0.8)
    expect(quantile(worstOverlaps, 0.5)).toBeGreaterThanOrEqual(0.9)
  })

  it('promote a leaf to a directory mid-order: rank-free seeds absorb it without reshuffling siblings', () => {
    const d1Churns: number[] = []
    const worstOvD1s: number[] = []

    fc.assert(
      fc.property(stableTree, ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const depth1 = nodes.filter((n) => n.parent === root.id).sort((a, b) => a.born - b.born)
        if (depth1.length < 3) return

        const midBorn = Math.floor(
          (depth1[Math.floor(depth1.length / 2)].born + depth1[Math.floor(depth1.length / 2) - 1].born) / 2,
        )
        const promoted: PartitionNode = {
          id: `${root.id}/promoted-mid`,
          uid: syntheticUlid(midBorn, 99991),
          mass: 3,
          born: midBorn,
          parent: root.id,
          isDirectory: true,
        }
        const afterNodes = nodes
          .map((n) => (n.id === root.id ? { ...n, mass: n.mass + promoted.mass } : n))
          .concat(promoted)

        const landBefore = buildLandDisk(continentLandCount(root.mass), root.uid)
        const landAfter = buildLandDisk(continentLandCount(root.mass + promoted.mass), root.uid)
        const before = partitionContinent(landBefore, nodes, links)
        const after = partitionContinent(landAfter, afterNodes, links)

        const m = comparePartitions(before, after, Math.min(landBefore.length, landAfter.length))
        d1Churns.push(m.depth1Churn)
        worstOvD1s.push(m.worstOverlapD1)

        expect(m.depth1Churn).toBeLessThan(0.15)
        expect(m.maxD1CentroidSteps).toBeLessThan(3.5)
        expect(m.worstOverlapD1).toBeGreaterThanOrEqual(0.65)
      }),
      { seed: 20261210, numRuns: 16 },
    )

    d1Churns.sort((a, b) => a - b)
    worstOvD1s.sort((a, b) => a - b)
    expect(quantile(d1Churns, 0.5)).toBeLessThan(0.06)
    expect(quantile(worstOvD1s, 0.5)).toBeGreaterThanOrEqual(0.85)
  })

  it('delete an elder: remaining regions absorb the change smoothly without global reshuffle', () => {
    const d1Churns: number[] = []

    fc.assert(
      fc.property(stableTree, ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const depth1 = nodes.filter((n) => n.parent === root.id).sort((a, b) => a.born - b.born)
        const elder = depth1.find((d) => d.mass <= root.mass * 0.08 && d.mass >= 2)
        if (!elder) return

        const removed = new Set<string>(
          nodes.filter((n) => n.id === elder.id || n.id.startsWith(`${elder.id}/`)).map((n) => n.id),
        )
        const afterNodes = nodes
          .filter((n) => !removed.has(n.id))
          .map((n) => (n.id === root.id ? { ...n, mass: Math.max(1, n.mass - elder.mass) } : n))
        const afterLinks = links.filter((l) => !removed.has(l.a) && !removed.has(l.b))
        const afterRoot = afterNodes.find((n) => n.parent === null)!

        const landBefore = buildLandDisk(continentLandCount(root.mass), root.uid)
        const landAfter = buildLandDisk(continentLandCount(afterRoot.mass), afterRoot.uid)
        const before = partitionContinent(landBefore, nodes, links)
        const after = partitionContinent(landAfter, afterNodes, afterLinks)

        const m = comparePartitions(before, after, Math.min(landBefore.length, landAfter.length), removed)
        d1Churns.push(m.depth1Churn)

        expect(m.depth1Churn).toBeLessThan(0.25)
        expect(m.worstOverlapD1).toBeGreaterThanOrEqual(0.5)
      }),
      { seed: 20261211, numRuns: 16 },
    )

    if (d1Churns.length > 0) {
      d1Churns.sort((a, b) => a - b)
      expect(quantile(d1Churns, 0.5)).toBeLessThan(0.12)
    }
  })

  it('nest an old directory under a sibling: other siblings remain largely put', () => {
    const d1Churns: number[] = []

    fc.assert(
      fc.property(stableTree, ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const depth1 = nodes.filter((n) => n.parent === root.id)
        if (depth1.length < 4) return
        const small = depth1.find((d) => d.mass <= root.mass * 0.06 && d.mass >= 2)
        const host = depth1.find((d) => d.id !== small?.id && d.mass >= 15)
        if (!small || !host) return

        const afterNodes = nodes.map((n) => {
          if (n.id === small.id) return { ...n, parent: host.id }
          if (n.id === host.id) return { ...n, mass: n.mass + small.mass }
          return n
        })
        const afterLinks = links.filter((l) => l.a !== small.id && l.b !== small.id)

        const land = buildLandDisk(continentLandCount(root.mass), root.uid)
        const before = partitionContinent(land, nodes, links)
        const after = partitionContinent(land, afterNodes, afterLinks)

        const exclude = new Set([small.id, host.id])
        const m = comparePartitions(before, after, land.length, exclude)
        d1Churns.push(m.depth1Churn)
        expect(m.depth1Churn).toBeLessThan(0.22)
      }),
      { seed: 20261212, numRuns: 16 },
    )

    if (d1Churns.length > 0) {
      d1Churns.sort((a, b) => a - b)
      expect(quantile(d1Churns, 0.5)).toBeLessThan(0.12)
    }
  })

  it('add one link between siblings: bounded worst single-region displacement and overlap, zero vanished regions', () => {
    const d1Churns: number[] = []
    const maxDisps: number[] = []

    fc.assert(
      fc.property(stableTree, ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const depth1 = nodes.filter((n) => n.parent === root.id && n.mass >= 4)
        if (depth1.length < 3) return
        const a = depth1[0]
        const b = depth1[depth1.length - 1]

        const land = buildLandDisk(continentLandCount(root.mass), root.uid)
        const before = partitionContinent(land, nodes, links)
        const after = partitionContinent(land, nodes, [...links, { a: a.id, b: b.id, weight: 1 }])

        const m = comparePartitions(before, after, land.length)
        d1Churns.push(m.depth1Churn)
        maxDisps.push(m.maxD1CentroidSteps)

        // Check worst single country directly (not p95, which can hide a single teleporting country).
        expect(m.depth1Churn).toBeLessThan(0.12)
        expect(m.maxD1CentroidSteps).toBeLessThan(3.0)
        expect(m.worstOverlapD1).toBeGreaterThanOrEqual(0.6)
        expect(m.vanishedCount).toBe(0)
      }),
      { seed: 20261213, numRuns: 16 },
    )

    d1Churns.sort((a, b) => a - b)
    maxDisps.sort((a, b) => a - b)
    expect(quantile(d1Churns, 0.5)).toBeLessThan(0.03)
    expect(quantile(maxDisps, 0.5)).toBeLessThan(1.0)
  })

  it('sibling link attraction visibly pulls strongly linked siblings closer and normalizes by a constant (not max weight)', () => {
    const baseTime = 1_750_000_000_000
    const nodes: PartitionNode[] = [
      { id: 'c', uid: syntheticUlid(baseTime, 0), mass: 205, born: baseTime, parent: null, isDirectory: true },
    ]
    for (let i = 1; i <= 10; i++) {
      nodes.push({
        id: `c/d${i}`,
        uid: syntheticUlid(baseTime + i * 10000, i),
        mass: 20,
        born: baseTime + i * 10000,
        parent: 'c',
        isDirectory: true,
      })
    }
    const land = buildLandDisk(continentLandCount(205), nodes[0].uid)
    const opts: PartitionOptions = { maxDepth: 1 }

    const noLinks = partitionContinent(land, nodes, [], opts)

    let bestPair: [string, string] = ['c/d1', 'c/d2']
    let maxDist = -1
    for (let i = 1; i <= 10; i++) {
      for (let j = i + 1; j <= 10; j++) {
        const ra = noLinks.regions.get(`c/d${i}`)!
        const rb = noLinks.regions.get(`c/d${j}`)!
        const d = Math.hypot(ra.centroid.x - rb.centroid.x, ra.centroid.z - rb.centroid.z)
        if (d > maxDist) {
          maxDist = d
          bestPair = [`c/d${i}`, `c/d${j}`]
        }
      }
    }

    const withLink = partitionContinent(land, nodes, [{ a: bestPair[0], b: bestPair[1], weight: 20 }], opts)
    const raBefore = noLinks.regions.get(bestPair[0])!
    const rbBefore = noLinks.regions.get(bestPair[1])!
    const raAfter = withLink.regions.get(bestPair[0])!
    const rbAfter = withLink.regions.get(bestPair[1])!
    const seedDistBefore = Math.hypot(raBefore.seed.x - rbBefore.seed.x, raBefore.seed.z - rbBefore.seed.z)
    const seedDistAfter = Math.hypot(raAfter.seed.x - rbAfter.seed.x, raAfter.seed.z - rbAfter.seed.z)
    const linkedDist = Math.hypot(raAfter.centroid.x - rbAfter.centroid.x, raAfter.centroid.z - rbAfter.centroid.z)
    expect(seedDistAfter).toBeLessThan(seedDistBefore * 0.8)
    expect(linkedDist).toBeLessThan(maxDist * 0.95)

    // Adding an unrelated giant link elsewhere does NOT rescale the (a, b) pull (constant normalization).
    const others = nodes
      .filter((n) => n.parent === 'c' && n.id !== bestPair[0] && n.id !== bestPair[1])
      .map((n) => n.id)
    const noLloydA = partitionContinent(land, nodes, [{ a: bestPair[0], b: bestPair[1], weight: 20 }], {
      maxDepth: 1,
      lloydStrength: 0,
    })
    const noLloydB = partitionContinent(
      land,
      nodes,
      [
        { a: bestPair[0], b: bestPair[1], weight: 20 },
        { a: others[0], b: others[1], weight: 500 },
      ],
      { maxDepth: 1, lloydStrength: 0 },
    )
    // Relaxed seeds of bestPair are bit-for-bit invariant to unrelated link weights.
    expect(noLloydB.regions.get(bestPair[0])!.seed).toEqual(noLloydA.regions.get(bestPair[0])!.seed)
    expect(noLloydB.regions.get(bestPair[1])!.seed).toEqual(noLloydA.regions.get(bestPair[1])!.seed)
  })
})
