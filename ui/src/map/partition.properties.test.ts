// Property and stability laws for the nested L3 power-diagram partition.
//
// Tests structural invariants (non-empty, connected, nested, area-accurate,
// deterministic, order-independent) over heavy-tailed random trees to depth
// 6-10, plus per-edit-type stability promises on cell ownership, region
// centroids, and IoU.

import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import {
  L3_RADIUS,
  buildLandDisk,
  continentLandCount,
  partitionContinent,
  type LandCell,
  type PartitionNode,
  type PartitionOptions,
  type PartitionResult,
  type SiblingLink,
} from './partition.js'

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
      // Deterministic PRNG inside the sample so fast-check shrinking stays clean.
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

      // Build a spine down to targetDepth so deep nesting (depth 6-10) is always exercised.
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

      // Attach remaining directories with preferential attachment (heavy-tailed branching).
      for (let i = dirs.length; i <= numDirs; i++) {
        // 65% chance attach to root or a hub (preferential by degree + 2), 35% uniform.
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

      // Distribute remaining mass across directories with heavy-tailed (squared) weights.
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

      // Generate sibling links between sibling directories.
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

function regionIoU(a: readonly number[], b: readonly number[]): number {
  const setA = new Set(a)
  let inter = 0
  for (const x of b) if (setA.has(x)) inter++
  const union = setA.size + b.length - inter
  return union === 0 ? 1 : inter / union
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

function comparePartitions(
  before: PartitionResult,
  after: PartitionResult,
  sharedCells: number,
  excludeIds: ReadonlySet<string> = new Set(),
): {
  depth1Churn: number
  deepestChurn: number
  p95CentroidCells: number
  outsideP95CentroidCells: number
  worstIoUD1: number
  worstIoU: number
} {
  let d1Changed = 0
  let deepChanged = 0
  const bD1 = before.ownersByDepth[1] ?? before.deepestOwner
  const aD1 = after.ownersByDepth[1] ?? after.deepestOwner
  for (let i = 0; i < sharedCells; i++) {
    if (bD1[i] !== aD1[i]) d1Changed++
    if (before.deepestOwner[i] !== after.deepestOwner[i]) deepChanged++
  }

  const allDisps: number[] = []
  const outsideDisps: number[] = []
  let worstIoUD1 = 1
  let worstIoU = 1

  for (const [id, regA] of before.regions) {
    if (regA.depth === 0) continue
    const regB = after.regions.get(id)
    if (!regB) continue
    const dist = Math.hypot(regA.centroid.x - regB.centroid.x, regA.centroid.z - regB.centroid.z) / L3_CELL_STEP
    allDisps.push(dist)
    if (!excludeIds.has(id)) outsideDisps.push(dist)
    if (regA.cells.length >= 8 && regB.cells.length >= 8 && !excludeIds.has(id)) {
      const iou = regionIoU(regA.cells, regB.cells)
      if (iou < worstIoU) worstIoU = iou
      if (regA.depth === 1 && iou < worstIoUD1) worstIoUD1 = iou
    }
  }
  allDisps.sort((a, b) => a - b)
  outsideDisps.sort((a, b) => a - b)

  return {
    depth1Churn: sharedCells > 0 ? d1Changed / sharedCells : 0,
    deepestChurn: sharedCells > 0 ? deepChanged / sharedCells : 0,
    p95CentroidCells: quantile(allDisps, 0.95),
    outsideP95CentroidCells: quantile(outsideDisps, 0.95),
    worstIoUD1,
    worstIoU,
  }
}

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
          // Non-empty and connected (both whole region and its seat).
          expect(reg.cells.length).toBeGreaterThanOrEqual(1)
          expect(isConnected(land, reg.cells)).toBe(true)
          expect(reg.seatCells.length).toBeGreaterThanOrEqual(1)
          expect(isConnected(land, reg.seatCells)).toBe(true)

          // Inside parent.
          if (reg.parent !== null) {
            const par = res.regions.get(reg.parent)!
            expect(par).toBeDefined()
            const parSet = new Set(par.cells)
            for (const c of reg.cells) expect(parSet.has(c)).toBe(true)
            expect(reg.depth).toBe(par.depth + 1)
          }

          // Children + seat form an exact disjoint partition of reg.cells.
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

          // Regions under 8 cells are not subdivided.
          if (reg.cells.length < 8) {
            expect(reg.children.length).toBe(0)
          }

          // Regions with target >= 8 cells stay within 15% of target.
          if (reg.depth >= 1 && reg.targetCells >= 8) {
            const relErr = Math.abs(reg.cells.length - reg.targetCells) / reg.targetCells
            expect(relErr).toBeLessThanOrEqual(0.15)
          }
        }

        // ownersByDepth and deepestOwner match regions.
        expect(res.deepestOwner.length).toBe(land.length)
        for (let i = 0; i < land.length; i++) {
          const ownerReg = res.regions.get(res.deepestOwner[i])
          expect(ownerReg).toBeDefined()
        }
      }),
      { seed: 20261205, numRuns: 24 },
    )
  })

  it('is deterministic and independent of node/link input order', () => {
    fc.assert(
      fc.property(arbHeavyTailedTree(6, 20, 80, 180, false), fc.integer({ min: 1, max: 9999 }), ({ nodes, links }, permSeed) => {
        const root = nodes.find((n) => n.parent === null)!
        const land = buildLandDisk(continentLandCount(root.mass), root.uid)

        const a = partitionContinent(land, nodes, links)
        const b = partitionContinent(land, nodes, links)
        expect(a.deepestOwner).toEqual(b.deepestOwner)

        // Reverse / shuffle node order and flip link directions.
        const shuffledNodes = nodes.slice().sort((x, y) => {
          const hx = Math.imul(x.uid.charCodeAt(x.uid.length - 1) ^ permSeed, 2654435761)
          const hy = Math.imul(y.uid.charCodeAt(y.uid.length - 1) ^ permSeed, 2654435761)
          return hx - hy
        })
        const flippedLinks = links
          .slice()
          .reverse()
          .map((l, idx) => (idx % 2 === 0 ? { a: l.b, b: l.a, weight: l.weight } : l))

        const c = partitionContinent(land, shuffledNodes, flippedLinks)
        expect(c.deepestOwner).toEqual(a.deepestOwner)
        expect(c.ownersByDepth).toEqual(a.ownersByDepth)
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

describe('stability promises per kind of edit', () => {
  // Large-enough continents (~250-400 fibers) so single-fiber edits represent small mass fractions g.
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

  it('append a fiber: low depth-1 churn, tiny centroid displacement, high IoU', () => {
    const d1Churns: number[] = []
    const p95Disps: number[] = []
    const outsideDisps: number[] = []
    const worstIoUs: number[] = []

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

        // Exclude ancestors on the edited path from the "outside edited path" check.
        const editedPath = new Set<string>()
        const byId = new Map(nodes.map((n) => [n.id, n]))
        let cur: PartitionNode | undefined = target
        while (cur) {
          editedPath.add(cur.id)
          cur = cur.parent ? byId.get(cur.parent) : undefined
        }

        const m = comparePartitions(before, after, Math.min(landBefore.length, landAfter.length), editedPath)
        d1Churns.push(m.depth1Churn)
        p95Disps.push(m.p95CentroidCells)
        outsideDisps.push(m.outsideP95CentroidCells)
        worstIoUs.push(m.worstIoU)

        // Every single trial: no reshuffle.
        expect(m.depth1Churn).toBeLessThan(0.08)
        expect(m.p95CentroidCells).toBeLessThan(1.5)
        expect(m.worstIoU).toBeGreaterThanOrEqual(0.75)
      }),
      { seed: 20261209, numRuns: 16 },
    )

    d1Churns.sort((a, b) => a - b)
    outsideDisps.sort((a, b) => a - b)
    worstIoUs.sort((a, b) => a - b)
    // Median across random heavy-tailed trees matches design §11 promise tightly.
    expect(quantile(d1Churns, 0.5)).toBeLessThan(0.025)
    expect(quantile(outsideDisps, 0.5)).toBeLessThan(0.5)
    expect(quantile(worstIoUs, 0.5)).toBeGreaterThanOrEqual(0.85)
  })

  it('promote a leaf to a directory mid-order: rank-free seeds absorb it without reshuffling siblings', () => {
    const d1Churns: number[] = []
    const worstIoUD1s: number[] = []
    const worstIoUs: number[] = []

    fc.assert(
      fc.property(stableTree, ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const depth1 = nodes.filter((n) => n.parent === root.id).sort((a, b) => a.born - b.born)
        if (depth1.length < 3) return

        // Insert a brand-new 3-fiber directory at the median birth timestamp among depth-1 siblings.
        const midBorn = Math.floor((depth1[Math.floor(depth1.length / 2)].born + depth1[Math.floor(depth1.length / 2) - 1].born) / 2)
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
        worstIoUD1s.push(m.worstIoUD1)
        worstIoUs.push(m.worstIoU)

        // Contrast with rank-based sunflower seeds which reshuffled 80% of country cells.
        expect(m.depth1Churn).toBeLessThan(0.15)
        expect(m.p95CentroidCells).toBeLessThan(2.0)
      }),
      { seed: 20261210, numRuns: 16 },
    )

    d1Churns.sort((a, b) => a - b)
    worstIoUD1s.sort((a, b) => a - b)
    worstIoUs.sort((a, b) => a - b)
    expect(quantile(d1Churns, 0.5)).toBeLessThan(0.06)
    expect(quantile(worstIoUD1s, 0.5)).toBeGreaterThanOrEqual(0.8)
    expect(quantile(worstIoUs, 0.5)).toBeGreaterThanOrEqual(0.7)
  })

  it('delete an elder: remaining regions absorb the change smoothly without global reshuffle', () => {
    const d1Churns: number[] = []

    fc.assert(
      fc.property(stableTree, ({ nodes, links }) => {
        const root = nodes.find((n) => n.parent === null)!
        const depth1 = nodes.filter((n) => n.parent === root.id).sort((a, b) => a.born - b.born)
        // Pick an elder directory that is <= 8% of the continent's mass so the edit itself is bounded.
        const elder = depth1.find((d) => d.mass <= root.mass * 0.08 && d.mass >= 2)
        if (!elder) return

        const removed = new Set<string>([elder.id])
        const afterNodes = nodes
          .filter((n) => !(n.id === elder.id || n.id.startsWith(`${elder.id}/`)))
          .map((n) => (n.id === root.id ? { ...n, mass: Math.max(1, n.mass - elder.mass) } : n))
        const afterLinks = links.filter(
          (l) => !(l.a === elder.id || l.a.startsWith(`${elder.id}/`) || l.b === elder.id || l.b.startsWith(`${elder.id}/`)),
        )
        const afterRoot = afterNodes.find((n) => n.parent === null)!

        const landBefore = buildLandDisk(continentLandCount(root.mass), root.uid)
        const landAfter = buildLandDisk(continentLandCount(afterRoot.mass), afterRoot.uid)
        const before = partitionContinent(landBefore, nodes, links)
        const after = partitionContinent(landAfter, afterNodes, afterLinks)

        const m = comparePartitions(before, after, Math.min(landBefore.length, landAfter.length), removed)
        d1Churns.push(m.depth1Churn)

        // Churn bounded by roughly a small multiple of the deleted elder's own share.
        expect(m.depth1Churn).toBeLessThan(0.25)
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

  it('add one link between siblings: pulls them closer without flipping the layout', () => {
    const d1Churns: number[] = []
    const p95Disps: number[] = []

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
        p95Disps.push(m.p95CentroidCells)

        // A single added link never flips the layout.
        expect(m.depth1Churn).toBeLessThan(0.12)
        expect(m.p95CentroidCells).toBeLessThan(1.5)
      }),
      { seed: 20261213, numRuns: 16 },
    )

    d1Churns.sort((a, b) => a - b)
    expect(quantile(d1Churns, 0.5)).toBeLessThan(0.04)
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

    // Pick the farthest pair of depth-1 countries under zero links.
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
    const raAfter = withLink.regions.get(bestPair[0])!
    const rbAfter = withLink.regions.get(bestPair[1])!
    const linkedDist = Math.hypot(raAfter.centroid.x - rbAfter.centroid.x, raAfter.centroid.z - rbAfter.centroid.z)

    // Strongly linked distant siblings visibly pull significantly closer together.
    expect(linkedDist).toBeLessThan(maxDist * 0.82)

    // Adding an unrelated giant link elsewhere does NOT rescale the (a, b) pull (constant normalization).
    const others = nodes
      .filter((n) => n.parent === 'c' && n.id !== bestPair[0] && n.id !== bestPair[1])
      .map((n) => n.id)
    const withUnrelatedGiant = partitionContinent(
      land,
      nodes,
      [
        { a: bestPair[0], b: bestPair[1], weight: 20 },
        { a: others[0], b: others[1], weight: 500 },
      ],
      opts,
    )
    const raGiant = withUnrelatedGiant.regions.get(bestPair[0])!
    const rbGiant = withUnrelatedGiant.regions.get(bestPair[1])!
    const distWithGiant = Math.hypot(raGiant.centroid.x - rbGiant.centroid.x, raGiant.centroid.z - rbGiant.centroid.z)
    expect(distWithGiant).toBeLessThan(maxDist * 0.85)
  })
})
