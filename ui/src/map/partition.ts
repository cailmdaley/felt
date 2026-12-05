// Pure nested power-diagram partition on an L3 hex grid.
//
// Each directory owns a single connected region inside its parent's land, sized
// proportionally to subtree mass. Seeds start at rank-free polar coordinates
// (radius from elder masses, angle from uid hash), relax deterministically
// under sibling-link attraction, then solve soft-area power-diagram weights
// with light Lloyd pull and exact connectivity repair.

export const L3_RADIUS = 0.56
export const L3_CELL_AREA = ((3 * Math.sqrt(3)) / 2) * L3_RADIUS * L3_RADIUS

const HEX_DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [-1, 1],
  [-1, 0],
  [0, -1],
  [1, -1],
]

export interface LandCell {
  readonly x: number
  readonly z: number
  readonly neighbors: readonly number[]
}

export interface LandDiskCell extends LandCell {
  readonly q: number
  readonly r: number
}

export interface PartitionNode {
  readonly id: string
  readonly uid: string
  readonly mass: number
  readonly born: number
  readonly parent: string | null
  /** Explicit directory override; when omitted, a node is a directory iff it has children or `mass > 1`. */
  readonly isDirectory?: boolean
}

export interface SiblingLink {
  readonly a: string
  readonly b: string
  readonly weight: number
}

export interface PartitionOptions {
  /** Maximum recursion depth to subdivide (default: Infinity). Slice 2 uses 1. */
  readonly maxDepth?: number
  /** Regions with fewer cells than this are not subdivided (default: 8). */
  readonly minRegionCells?: number
  /** Child directories whose target is below this fold into the parent's seat as hamlets (default: 2). */
  readonly minShareCells?: number
  /** L3 hex radius used for sub-cell sample offsets (default: 0.56). */
  readonly cellRadius?: number
  /** Area of one L3 cell used for equivalent radius (default: ~0.815). */
  readonly cellArea?: number
  /** Lloyd pull strength toward soft cell centroids (default: 0.3). */
  readonly lloydStrength?: number
  /** Number of soft-area solver iterations per level (default: 120). */
  readonly solverSteps?: number
  /** Number of Lloyd centroid updates distributed across the first 75% of solver steps (default: 10). */
  readonly lloydUpdates?: number
  /** Sub-cell sample points per cell: 'auto' (7 for regions < 120 cells, 1 otherwise), 1, or 7. Default: 'auto'. */
  readonly samplesPerCell?: 'auto' | 1 | 7
  /** Sibling link attraction strength during seed relaxation (default: 2.2). */
  readonly linkAttraction?: number
  /** Constant scale normalizing sibling link weights continuously via w / (w + scale) (default: 10). */
  readonly linkWeightScale?: number
  /** Fixed number of deterministic sibling-link relaxation steps (default: 14). */
  readonly linkRelaxSteps?: number
  /** Relative area-error threshold triggering connectivity-preserving border polish for shares with target >= minRegionCells (default: 0.14). */
  readonly areaTolerance?: number
}

export interface PartitionRegion {
  readonly id: string
  readonly uid: string
  readonly parent: string | null
  readonly depth: number
  readonly cells: readonly number[]
  readonly seatCells: readonly number[]
  readonly centroid: { readonly x: number; readonly z: number }
  readonly seed: { readonly x: number; readonly z: number }
  readonly targetCells: number
  readonly children: readonly string[]
  readonly hamlets: readonly string[]
}

export interface PartitionResult {
  readonly rootId: string
  /** Deepest owning region id per cell index. */
  readonly deepestOwner: readonly string[]
  /** Owning region id per cell index at each depth `0..maxObservedDepth` (clamped at each cell's deepest owner). */
  readonly ownersByDepth: readonly (readonly string[])[]
  /** Every region that owns land, keyed by node `id`. */
  readonly regions: ReadonlyMap<string, PartitionRegion>
}

export const DEFAULT_PARTITION_OPTIONS = {
  maxDepth: Number.POSITIVE_INFINITY,
  minRegionCells: 8,
  minShareCells: 2,
  cellRadius: L3_RADIUS,
  cellArea: L3_CELL_AREA,
  lloydStrength: 0.3,
  solverSteps: 100,
  lloydUpdates: 10,
  samplesPerCell: 'auto' as 'auto' | 1 | 7,
  linkAttraction: 1.6,
  linkWeightScale: 12,
  linkRelaxSteps: 14,
  areaTolerance: 0.14,
} as const

/** Deterministic uniform hash in [0, 1) with avalanche across common prefixes (such as ULIDs). */
export function hashUid(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 16777619)
  }
  h ^= h >>> 16
  h = Math.imul(h, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  return (h >>> 0) / 4294967296
}

/** Continent L3 cell count from subtree mass: ceil(1.05 * mass), floor 48. */
export function continentLandCount(mass: number): number {
  return Math.max(48, Math.ceil(1.05 * Math.max(1, mass)))
}

/** Axial L3 hex centre in world coordinates. */
export function hexWorld(q: number, r: number, radius = L3_RADIUS): { x: number; z: number } {
  return {
    x: Math.sqrt(3) * radius * (q + r / 2),
    z: 1.5 * radius * r,
  }
}

interface HeapItem {
  score: number
  q: number
  r: number
  x: number
  z: number
}

function heapLess(a: HeapItem, b: HeapItem): boolean {
  return a.score < b.score || (a.score === b.score && (a.q < b.q || (a.q === b.q && a.r < b.r)))
}

function heapPush(heap: HeapItem[], item: HeapItem): void {
  heap.push(item)
  let i = heap.length - 1
  while (i > 0) {
    const p = (i - 1) >> 1
    if (!heapLess(heap[i], heap[p])) break
    const tmp = heap[i]
    heap[i] = heap[p]
    heap[p] = tmp
    i = p
  }
}

function heapPop(heap: HeapItem[]): HeapItem {
  const top = heap[0]
  const last = heap.pop()!
  if (heap.length > 0) {
    heap[0] = last
    let i = 0
    const n = heap.length
    while (true) {
      let best = i
      const l = i * 2 + 1
      const r = l + 1
      if (l < n && heapLess(heap[l], heap[best])) best = l
      if (r < n && heapLess(heap[r], heap[best])) best = r
      if (best === i) break
      const tmp = heap[i]
      heap[i] = heap[best]
      heap[best] = tmp
      i = best
    }
  }
  return top
}

/**
 * Build a connected, prefix-monotonic noisy L3 hex disk of `cellCount` cells
 * grown from (0, 0) in order of noisy radial distance. Growing `cellCount`
 * appends cells at the coast without altering interior cells or their indices.
 */
export function buildLandDisk(cellCount: number, seedUid: string, radius = L3_RADIUS): LandDiskCell[] {
  const n = Math.max(0, Math.floor(cellCount))
  if (n === 0) return []

  const p1 = hashUid(`disk-p1:${seedUid}`) * 2 * Math.PI
  const p2 = hashUid(`disk-p2:${seedUid}`) * 2 * Math.PI
  const score = (q: number, r: number, x: number, z: number): number => {
    const a = Math.atan2(z, x)
    const dist = Math.hypot(x, z)
    return dist * (1 + 0.16 * Math.sin(3 * a + p1) + 0.11 * Math.cos(5 * a + p2)) + hashUid(`cell:${q},${r}`) * 0.4
  }

  const seen = new Set<string>(['0,0'])
  const heap: HeapItem[] = [{ score: 0, q: 0, r: 0, x: 0, z: 0 }]
  const picked: { q: number; r: number; x: number; z: number }[] = []
  const indexByKey = new Map<string, number>()

  while (picked.length < n && heap.length > 0) {
    const cur = heapPop(heap)
    const idx = picked.length
    picked.push({ q: cur.q, r: cur.r, x: cur.x, z: cur.z })
    indexByKey.set(`${cur.q},${cur.r}`, idx)

    for (const [dq, dr] of HEX_DIRS) {
      const nq = cur.q + dq
      const nr = cur.r + dr
      const k = `${nq},${nr}`
      if (seen.has(k)) continue
      seen.add(k)
      const pt = hexWorld(nq, nr, radius)
      heapPush(heap, { score: score(nq, nr, pt.x, pt.z), q: nq, r: nr, x: pt.x, z: pt.z })
    }
  }

  return picked.map((c) => {
    const neighbors: number[] = []
    for (const [dq, dr] of HEX_DIRS) {
      const nb = indexByKey.get(`${c.q + dq},${c.r + dr}`)
      if (nb !== undefined) neighbors.push(nb)
    }
    return { q: c.q, r: c.r, x: c.x, z: c.z, neighbors }
  })
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

interface ResolvedOpts {
  maxDepth: number
  minRegionCells: number
  minShareCells: number
  cellRadius: number
  cellArea: number
  lloydStrength: number
  solverSteps: number
  lloydUpdates: number
  samplesPerCell: 'auto' | 1 | 7
  linkAttraction: number
  linkWeightScale: number
  linkRelaxSteps: number
  areaTolerance: number
}

function resolveOptions(options?: PartitionOptions): ResolvedOpts {
  return {
    maxDepth: options?.maxDepth ?? DEFAULT_PARTITION_OPTIONS.maxDepth,
    minRegionCells: options?.minRegionCells ?? DEFAULT_PARTITION_OPTIONS.minRegionCells,
    minShareCells: options?.minShareCells ?? DEFAULT_PARTITION_OPTIONS.minShareCells,
    cellRadius: options?.cellRadius ?? DEFAULT_PARTITION_OPTIONS.cellRadius,
    cellArea: options?.cellArea ?? DEFAULT_PARTITION_OPTIONS.cellArea,
    lloydStrength: options?.lloydStrength ?? DEFAULT_PARTITION_OPTIONS.lloydStrength,
    solverSteps: options?.solverSteps ?? DEFAULT_PARTITION_OPTIONS.solverSteps,
    lloydUpdates: options?.lloydUpdates ?? DEFAULT_PARTITION_OPTIONS.lloydUpdates,
    samplesPerCell: options?.samplesPerCell ?? DEFAULT_PARTITION_OPTIONS.samplesPerCell,
    linkAttraction: options?.linkAttraction ?? DEFAULT_PARTITION_OPTIONS.linkAttraction,
    linkWeightScale: options?.linkWeightScale ?? DEFAULT_PARTITION_OPTIONS.linkWeightScale,
    linkRelaxSteps: options?.linkRelaxSteps ?? DEFAULT_PARTITION_OPTIONS.linkRelaxSteps,
    areaTolerance: options?.areaTolerance ?? DEFAULT_PARTITION_OPTIONS.areaTolerance,
  }
}

interface ActiveShare {
  readonly id: string
  readonly uid: string
  readonly mass: number
  readonly node: PartitionNode | null // null for seat
}

/** Check whether removing `localIdx` from share `owner` leaves `owner` connected (given count[owner] >= 2). */
function remainsConnectedWithout(
  localIdx: number,
  owner: number,
  lab: Int32Array,
  localAdj: readonly (readonly number[])[],
  ownerCount: number,
  stamp: Int32Array,
  curStamp: number,
  queue: Int32Array,
): boolean {
  const needed = ownerCount - 1
  if (needed <= 1) return true

  // Fast path: if <= 1 neighbor of localIdx belongs to owner, removing localIdx cannot disconnect owner.
  const nbs = localAdj[localIdx]
  let start = -1
  let sameNbCount = 0
  for (let i = 0; i < nbs.length; i++) {
    const nb = nbs[i]
    if (lab[nb] === owner) {
      if (start === -1) start = nb
      sameNbCount++
    }
  }
  if (sameNbCount <= 1) return true

  let head = 0
  let tail = 0
  stamp[localIdx] = curStamp
  stamp[start] = curStamp
  queue[tail++] = start

  while (head < tail) {
    const u = queue[head++]
    const adj = localAdj[u]
    for (let i = 0; i < adj.length; i++) {
      const v = adj[i]
      if (lab[v] === owner && stamp[v] !== curStamp) {
        stamp[v] = curStamp
        queue[tail++] = v
      }
    }
  }
  return tail === needed
}

/**
 * Partition a continent's connected land cells recursively across its fiber tree.
 */
export function partitionContinent(
  cells: readonly LandCell[],
  nodes: readonly PartitionNode[],
  links: readonly SiblingLink[] = [],
  options?: PartitionOptions,
): PartitionResult {
  const opts = resolveOptions(options)
  const root = nodes.find((n) => n.parent === null)
  if (!root || cells.length === 0) {
    return {
      rootId: root?.id ?? '',
      deepestOwner: cells.map(() => root?.id ?? ''),
      ownersByDepth: [cells.map(() => root?.id ?? '')],
      regions: new Map(),
    }
  }

  const childrenByParent = new Map<string, PartitionNode[]>()
  for (const node of nodes) {
    if (node.parent !== null) {
      let arr = childrenByParent.get(node.parent)
      if (!arr) {
        arr = []
        childrenByParent.set(node.parent, arr)
      }
      arr.push(node)
    }
  }

  // Symmetric sibling-link lookup keyed by "minId\0maxId".
  const linkWeights = new Map<string, number>()
  for (const l of links) {
    if (l.a === l.b || l.weight <= 0) continue
    const k = l.a < l.b ? `${l.a}\0${l.b}` : `${l.b}\0${l.a}`
    linkWeights.set(k, (linkWeights.get(k) ?? 0) + l.weight)
  }

  // Sub-cell offsets (used when samplesPerCell === 7).
  const ringOffX = new Float64Array(7)
  const ringOffZ = new Float64Array(7)
  for (let k = 0; k < 6; k++) {
    const ang = (k * Math.PI) / 3
    ringOffX[k + 1] = 0.33 * opts.cellRadius * Math.cos(ang)
    ringOffZ[k + 1] = 0.33 * opts.cellRadius * Math.sin(ang)
  }

  const totalCells = cells.length
  const deepestOwner = new Array<string>(totalCells).fill(root.id)
  const depthOwners: string[][] = []
  const regions = new Map<string, PartitionRegion>()

  // Reusable global-to-local index map for building local adjacency in O(n).
  const globalToLocal = new Int32Array(totalCells).fill(-1)

  const recordDepthOwner = (depth: number, cellIndices: readonly number[], id: string): void => {
    while (depthOwners.length <= depth) {
      depthOwners.push(new Array<string>(totalCells).fill(''))
    }
    const row = depthOwners[depth]
    for (let i = 0; i < cellIndices.length; i++) {
      row[cellIndices[i]] = id
    }
  }

  const subdivide = (
    node: PartitionNode,
    cellIndices: number[],
    depth: number,
    seed: { x: number; z: number } | null,
    targetCells: number,
  ): void => {
    const n = cellIndices.length
    let sumCx = 0
    let sumCz = 0
    for (let i = 0; i < n; i++) {
      const c = cells[cellIndices[i]]
      sumCx += c.x
      sumCz += c.z
      deepestOwner[cellIndices[i]] = node.id
    }
    const cx = sumCx / n
    const cz = sumCz / n
    const regionSeed = seed ?? { x: cx, z: cz }
    recordDepthOwner(depth, cellIndices, node.id)

    const rawKids = childrenByParent.get(node.id) ?? []
    const childDirs: PartitionNode[] = []
    for (let i = 0; i < rawKids.length; i++) {
      const k = rawKids[i]
      const isDir = k.isDirectory ?? ((childrenByParent.get(k.id)?.length ?? 0) > 0 || k.mass > 1)
      if (isDir) childDirs.push(k)
    }

    if (depth >= opts.maxDepth || n < opts.minRegionCells || childDirs.length === 0) {
      regions.set(node.id, {
        id: node.id,
        uid: node.uid,
        parent: node.parent,
        depth,
        cells: cellIndices,
        seatCells: cellIndices,
        centroid: { x: cx, z: cz },
        seed: regionSeed,
        targetCells,
        children: [],
        hamlets: childDirs.map((c) => c.id),
      })
      return
    }

    let childMassSum = 0
    for (let i = 0; i < childDirs.length; i++) childMassSum += Math.max(1, childDirs[i].mass)
    const ownSeatMass = Math.max(1, node.mass - childMassSum)
    const totalMass = ownSeatMass + childMassSum

    const qualifying: PartitionNode[] = []
    const hamlets: PartitionNode[] = []
    for (let i = 0; i < childDirs.length; i++) {
      const c = childDirs[i]
      const rawTarget = (n * Math.max(1, c.mass)) / totalMass
      if (rawTarget >= opts.minShareCells) qualifying.push(c)
      else hamlets.push(c)
    }

    if (qualifying.length === 0) {
      regions.set(node.id, {
        id: node.id,
        uid: node.uid,
        parent: node.parent,
        depth,
        cells: cellIndices,
        seatCells: cellIndices,
        centroid: { x: cx, z: cz },
        seed: regionSeed,
        targetCells,
        children: [],
        hamlets: hamlets.map((h) => h.id),
      })
      return
    }

    // If a custom minShareCells ever allows more shares than cells, fold smallest into hamlets.
    if (qualifying.length + 1 > n) {
      qualifying.sort((a, b) => a.mass - b.mass || cmpStr(a.uid, b.uid))
      while (qualifying.length + 1 > n) {
        hamlets.push(qualifying.shift()!)
      }
    }

    let hamletMass = 0
    for (let i = 0; i < hamlets.length; i++) hamletMass += Math.max(1, hamlets[i].mass)
    const seatMass = ownSeatMass + hamletMass

    // Birth order: eldest first, tie-break strictly on uid (never path/name).
    qualifying.sort((a, b) => a.born - b.born || cmpStr(a.uid, b.uid))

    const shares: ActiveShare[] = [{ id: `${node.id}#seat`, uid: node.uid, mass: seatMass, node: null }]
    for (let i = 0; i < qualifying.length; i++) {
      const c = qualifying[i]
      shares.push({ id: c.id, uid: c.uid, mass: Math.max(1, c.mass), node: c })
    }
    const K = shares.length

    // Proportional targets summing strictly to n, with seat floored at 1 cell so every share can be non-empty.
    const target = new Float64Array(K)
    const rawSeatTarget = (n * seatMass) / totalMass
    if (rawSeatTarget >= 1) {
      target[0] = rawSeatTarget
      for (let k = 1; k < K; k++) target[k] = (n * shares[k].mass) / totalMass
    } else {
      target[0] = 1
      const scale = (n - 1) / (n - rawSeatTarget)
      for (let k = 1; k < K; k++) target[k] = scale * ((n * shares[k].mass) / totalMass)
    }

    // Rank-free polar seeds: seat at centroid, children at radius from elder mass and angle from uid hash.
    const Req = Math.sqrt((n * opts.cellArea) / Math.PI)
    const Rr = 0.85 * Req
    const s0x = new Float64Array(K)
    const s0z = new Float64Array(K)
    const sx = new Float64Array(K)
    const sz = new Float64Array(K)
    s0x[0] = cx
    s0z[0] = cz
    sx[0] = cx
    sz[0] = cz
    let accMass = seatMass
    for (let k = 1; k < K; k++) {
      const m = shares[k].mass
      const r = Rr * Math.sqrt((accMass + m * 0.5) / totalMass)
      const angle = 2 * Math.PI * hashUid(`angle:${shares[k].uid}`)
      const x = cx + r * Math.cos(angle)
      const z = cz + r * Math.sin(angle)
      s0x[k] = x
      s0z[k] = z
      sx[k] = x
      sz[k] = z
      accMass += m
    }

    // Stateless deterministic sibling-link relaxation: fixed Jacobi steps of a
    // strictly convex home-tethered Laplacian spring system (unique global minimum,
    // continuous in link weights normalized by constant linkWeightScale).
    if (opts.linkAttraction > 0 && opts.linkRelaxSteps > 0 && linkWeights.size > 0 && K > 2) {
      const edgeU: number[] = []
      const edgeV: number[] = []
      const edgePull: number[] = []
      for (let i = 1; i < K; i++) {
        const idA = shares[i].id
        for (let j = i + 1; j < K; j++) {
          const idB = shares[j].id
          const key = idA < idB ? `${idA}\0${idB}` : `${idB}\0${idA}`
          const w = linkWeights.get(key)
          if (w !== undefined && w > 0) {
            edgeU.push(i)
            edgeV.push(j)
            edgePull.push(opts.linkAttraction * (w / (w + opts.linkWeightScale)))
          }
        }
      }
      if (edgeU.length > 0) {
        const shareRad = new Float64Array(K)
        for (let k = 0; k < K; k++) shareRad[k] = Math.sqrt((target[k] * opts.cellArea) / Math.PI)
        const tx = new Float64Array(K)
        const tz = new Float64Array(K)
        const tw = new Float64Array(K)
        const maxR = 0.90 * Req

        for (let step = 0; step < opts.linkRelaxSteps; step++) {
          for (let k = 1; k < K; k++) {
            tx[k] = s0x[k]
            tz[k] = s0z[k]
            tw[k] = 1
          }
          for (let e = 0; e < edgeU.length; e++) {
            const u = edgeU[e]
            const v = edgeV[e]
            const dx = sx[v] - sx[u]
            const dz = sz[v] - sz[u]
            const d = Math.hypot(dx, dz)
            const dRest = shareRad[u] + shareRad[v]
            if (d > dRest && d > 1e-9) {
              const ux = dx / d
              const uz = dz / d
              const basePull = edgePull[e]
              const mSum = shares[u].mass + shares[v].mass
              const wU = basePull * ((2 * shares[v].mass) / mSum)
              const wV = basePull * ((2 * shares[u].mass) / mSum)
              tx[u] += wU * (sx[v] - ux * dRest)
              tz[u] += wU * (sz[v] - uz * dRest)
              tw[u] += wU
              tx[v] += wV * (sx[u] + ux * dRest)
              tz[v] += wV * (sz[u] + uz * dRest)
              tw[v] += wV
            }
          }
          for (let k = 1; k < K; k++) {
            let nx = sx[k] + 0.5 * (tx[k] / tw[k] - sx[k])
            let nz = sz[k] + 0.5 * (tz[k] / tw[k] - sz[k])
            const r = Math.hypot(nx - cx, nz - cz)
            if (r > maxR) {
              const s = maxR / r
              nx = cx + (nx - cx) * s
              nz = cz + (nz - cz) * s
            }
            sx[k] = nx
            sz[k] = nz
          }
        }
      }
    }

    // Save the post-relaxation seeds as the Lloyd anchor so light Lloyd pull
    // keeps cells compact without letting seeds slide unstably along curved borders
    // or undoing sibling-link attraction.
    const sAnchorX = new Float64Array(sx)
    const sAnchorZ = new Float64Array(sz)

    // Build flat cell coordinates and sample points.
    const px = new Float64Array(n)
    const pz = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const c = cells[cellIndices[i]]
      px[i] = c.x
      pz[i] = c.z
    }

    const spc: 1 | 7 = opts.samplesPerCell === 'auto' ? (n < 120 ? 7 : 1) : opts.samplesPerCell
    const numSamples = n * spc
    let psx: Float64Array
    let psz: Float64Array
    if (spc === 1) {
      psx = px
      psz = pz
    } else {
      psx = new Float64Array(numSamples)
      psz = new Float64Array(numSamples)
      for (let i = 0; i < n; i++) {
        const base = i * 7
        const bx = px[i]
        const bz = pz[i]
        for (let s = 0; s < 7; s++) {
          psx[base + s] = bx + ringOffX[s]
          psz[base + s] = bz + ringOffZ[s]
        }
      }
    }

    const ds = new Float64Array(numSamples * K)
    const recomputeDs = (): void => {
      for (let p = 0; p < numSamples; p++) {
        const x = psx[p]
        const z = psz[p]
        const row = p * K
        for (let k = 0; k < K; k++) {
          const dx = x - sx[k]
          const dz = z - sz[k]
          ds[row + k] = dx * dx + dz * dz
        }
      }
    }
    recomputeDs()

    const weights = new Float64Array(K)
    const area = new Float64Array(K)
    const sumX = new Float64Array(K)
    const sumZ = new Float64Array(K)
    const rowE = new Float64Array(K)

    const tauBase = (0.08 * Req * Req) / Math.sqrt(Math.max(1, K))
    const tauFinal = 0.12 * tauBase
    const invSpc = 1 / spc

    const steps = Math.max(1, opts.solverSteps)
    const lloydEnd = Math.floor(steps * 0.72)
    const lloydEvery =
      opts.lloydStrength > 0 && opts.lloydUpdates > 0 ? Math.max(1, Math.floor(lloydEnd / opts.lloydUpdates)) : 0
    let lloydDone = 0

    for (let it = 0; it < steps; it++) {
      // Smooth temperature schedule: wide tauBase during Lloyd settling for smooth gradients,
      // gently tightened to tauFinal in the final pure-weight phase so hard counts match targets tightly.
      const coolT = it <= lloydEnd ? 0 : (it - lloydEnd) / Math.max(1, steps - 1 - lloydEnd)
      const tau = tauBase + (tauFinal - tauBase) * coolT
      const invTau = 1 / tau
      const maxStep = 4 * tau

      const doLloyd =
        lloydEvery > 0 &&
        lloydDone < opts.lloydUpdates &&
        it < lloydEnd &&
        (it + 1) % lloydEvery === 0

      area.fill(0)
      if (doLloyd) {
        sumX.fill(0)
        sumZ.fill(0)
      }

      for (let p = 0; p < numSamples; p++) {
        const row = p * K
        let maxZ = -Infinity
        for (let k = 0; k < K; k++) {
          const zVal = (weights[k] - ds[row + k]) * invTau
          if (zVal > maxZ) maxZ = zVal
        }
        let sumE = 0
        for (let k = 0; k < K; k++) {
          const diff = (weights[k] - ds[row + k]) * invTau - maxZ
          if (diff > -18) {
            const e = Math.exp(diff)
            rowE[k] = e
            sumE += e
          } else {
            rowE[k] = 0
          }
        }
        const invSumE = 1 / sumE
        if (doLloyd) {
          const x = psx[p]
          const z = psz[p]
          for (let k = 0; k < K; k++) {
            const e = rowE[k] * invSumE
            if (e > 0) {
              area[k] += e
              sumX[k] += e * x
              sumZ[k] += e * z
            }
          }
        } else {
          for (let k = 0; k < K; k++) {
            const e = rowE[k] * invSumE
            if (e > 0) {
              area[k] += e
            }
          }
        }
      }

      // Log-domain Sinkhorn (Bregman projection) update: exact, scale-free, globally convergent.
      let wMean = 0
      for (let k = 0; k < K; k++) {
        const a = area[k] * invSpc
        let dw = 0.85 * tau * Math.log(target[k] / Math.max(a, 1e-12))
        if (dw > maxStep) dw = maxStep
        else if (dw < -maxStep) dw = -maxStep
        weights[k] += dw
        wMean += weights[k]
      }
      wMean /= K
      for (let k = 0; k < K; k++) weights[k] -= wMean

      if (doLloyd) {
        const alpha = opts.lloydStrength
        for (let k = 0; k < K; k++) {
          const massE = area[k]
          if (massE > 1e-9) {
            const targetX = sAnchorX[k] + alpha * (sumX[k] / massE - sAnchorX[k])
            const targetZ = sAnchorZ[k] + alpha * (sumZ[k] / massE - sAnchorZ[k])
            sx[k] += 0.5 * (targetX - sx[k])
            sz[k] += 0.5 * (targetZ - sz[k])
          }
        }
        recomputeDs()
        lloydDone++
      }
    }

    // Hard power-diagram assignment on cell centres.
    const lab = new Int32Array(n)
    const count = new Int32Array(K)
    for (let i = 0; i < n; i++) {
      const x = px[i]
      const z = pz[i]
      let bestK = 0
      let bestVal = Infinity
      for (let k = 0; k < K; k++) {
        const dx = x - sx[k]
        const dz = z - sz[k]
        const val = dx * dx + dz * dz - weights[k]
        if (val < bestVal) {
          bestVal = val
          bestK = k
        }
      }
      lab[i] = bestK
      count[bestK]++
    }

    // Build local adjacency list for this region's cells.
    for (let i = 0; i < n; i++) globalToLocal[cellIndices[i]] = i
    const localAdj: number[][] = new Array(n)
    for (let i = 0; i < n; i++) {
      const gNbs = cells[cellIndices[i]].neighbors
      const adj: number[] = []
      for (let j = 0; j < gNbs.length; j++) {
        const li = globalToLocal[gNbs[j]]
        if (li !== -1) adj.push(li)
      }
      localAdj[i] = adj
    }
    for (let i = 0; i < n; i++) globalToLocal[cellIndices[i]] = -1

    const stamp = new Int32Array(n)
    const queue = new Int32Array(n)
    let curStamp = 0

    const powerDist = (i: number, k: number): number => {
      const dx = px[i] - sx[k]
      const dz = pz[i] - sz[k]
      return dx * dx + dz * dz - weights[k]
    }

    // 1. Non-emptiness repair: rescue any share that got 0 cells on hard assignment.
    for (let k = 0; k < K; k++) {
      if (count[k] > 0) continue
      let bestCell = -1
      let bestScore = Infinity
      for (let pass = 0; pass < 2 && bestCell === -1; pass++) {
        for (let i = 0; i < n; i++) {
          const d = lab[i]
          if (count[d] < 2) continue
          if (pass === 0 && !remainsConnectedWithout(i, d, lab, localAdj, count[d], stamp, ++curStamp, queue)) {
            continue
          }
          const score = powerDist(i, k) - powerDist(i, d)
          if (score < bestScore) {
            bestScore = score
            bestCell = i
          }
        }
      }
      if (bestCell !== -1) {
        count[lab[bestCell]]--
        lab[bestCell] = k
        count[k]++
      }
    }

    // 2. Exact connectivity repair: merge every non-largest fragment into its most-bordering neighbor.
    // Recomputes live state after each merge; total components strictly decreases every move.
    const borderCounts = new Int32Array(K)
    const visited = new Int32Array(n)
    let visStamp = 0

    while (true) {
      visStamp++
      // Find all connected components per share.
      const compsByShare: number[][][] = new Array(K)
      for (let k = 0; k < K; k++) compsByShare[k] = []

      for (let i = 0; i < n; i++) {
        if (visited[i] === visStamp) continue
        const s = lab[i]
        visited[i] = visStamp
        let head = 0
        let tail = 0
        queue[tail++] = i
        while (head < tail) {
          const u = queue[head++]
          const adj = localAdj[u]
          for (let j = 0; j < adj.length; j++) {
            const v = adj[j]
            if (visited[v] !== visStamp && lab[v] === s) {
              visited[v] = visStamp
              queue[tail++] = v
            }
          }
        }
        const comp = new Array<number>(tail)
        for (let j = 0; j < tail; j++) comp[j] = queue[j]
        compsByShare[s].push(comp)
      }

      // Pick the smallest non-primary fragment across all disconnected shares.
      let bestShare = -1
      let bestFrag: number[] | null = null
      for (let s = 0; s < K; s++) {
        const comps = compsByShare[s]
        if (comps.length <= 1) continue
        // Keep the largest component (tie-break by smallest first cell index).
        let mainIdx = 0
        for (let c = 1; c < comps.length; c++) {
          if (
            comps[c].length > comps[mainIdx].length ||
            (comps[c].length === comps[mainIdx].length && comps[c][0] < comps[mainIdx][0])
          ) {
            mainIdx = c
          }
        }
        for (let c = 0; c < comps.length; c++) {
          if (c === mainIdx) continue
          const frag = comps[c]
          if (
            bestFrag === null ||
            frag.length < bestFrag.length ||
            (frag.length === bestFrag.length && (s < bestShare || (s === bestShare && frag[0] < bestFrag[0])))
          ) {
            bestShare = s
            bestFrag = frag
          }
        }
      }

      if (bestFrag === null) break

      borderCounts.fill(0)
      for (let i = 0; i < bestFrag.length; i++) {
        const adj = localAdj[bestFrag[i]]
        for (let j = 0; j < adj.length; j++) {
          const nbLabel = lab[adj[j]]
          if (nbLabel !== bestShare) borderCounts[nbLabel]++
        }
      }

      let bestTarget = -1
      let bestBorder = 0
      let bestDeficit = -Infinity
      for (let t = 0; t < K; t++) {
        const b = borderCounts[t]
        if (b === 0) continue
        const deficit = target[t] - count[t]
        if (b > bestBorder || (b === bestBorder && deficit > bestDeficit)) {
          bestBorder = b
          bestDeficit = deficit
          bestTarget = t
        }
      }

      if (bestTarget === -1) break

      for (let i = 0; i < bestFrag.length; i++) lab[bestFrag[i]] = bestTarget
      count[bestShare] -= bestFrag.length
      count[bestTarget] += bestFrag.length
    }

    // 3. Connectivity-preserving area polish for any share >= minRegionCells outside areaTolerance.
    const needsAreaPolish = (): boolean => {
      for (let k = 1; k < K; k++) {
        if (target[k] >= opts.minRegionCells) {
          if (Math.abs(count[k] - target[k]) > opts.areaTolerance * target[k]) return true
        }
      }
      return false
    }

    if (needsAreaPolish()) {
      const maxMoves = Math.min(n, 200)
      const sharePrev = new Int32Array(K)
      const shareMoveCell = new Int32Array(K)
      const shareQueue = new Int32Array(K)
      const nbSeen = new Int32Array(K)
      let nbStamp = 0

      // Maintain live per-share cell lists so border search touches only the share's own cells.
      const shareCells: number[][] = new Array(K)
      const posInShare = new Int32Array(n)
      for (let k = 0; k < K; k++) shareCells[k] = []
      for (let i = 0; i < n; i++) {
        const s = lab[i]
        posInShare[i] = shareCells[s].length
        shareCells[s].push(i)
      }

      const moveCell = (cell: number, from: number, to: number): void => {
        const list = shareCells[from]
        const pos = posInShare[cell]
        const last = list.pop()!
        if (pos < list.length) {
          list[pos] = last
          posInShare[last] = pos
        }
        posInShare[cell] = shareCells[to].length
        shareCells[to].push(cell)
        lab[cell] = to
        count[from]--
        count[to]++
      }

      const bestTransferCell = (from: number, to: number): number => {
        let bestCell = -1
        let bestMargin = Infinity
        const list = shareCells[from]
        for (let idx = 0; idx < list.length; idx++) {
          const i = list[idx]
          let touchesTo = false
          const adj = localAdj[i]
          for (let j = 0; j < adj.length; j++) {
            if (lab[adj[j]] === to) {
              touchesTo = true
              break
            }
          }
          if (!touchesTo) continue
          if (!remainsConnectedWithout(i, from, lab, localAdj, count[from], stamp, ++curStamp, queue)) continue
          const margin = powerDist(i, to) - powerDist(i, from)
          if (margin < bestMargin) {
            bestMargin = margin
            bestCell = i
          }
        }
        return bestCell
      }

      for (let move = 0; move < maxMoves; move++) {
        // Pick the worst relative-error share with target >= minRegionCells.
        let worstK = -1
        let worstRel = opts.areaTolerance
        for (let k = 1; k < K; k++) {
          if (target[k] < opts.minRegionCells) continue
          const rel = Math.abs(count[k] - target[k]) / target[k]
          if (rel > worstRel) {
            worstRel = rel
            worstK = k
          }
        }
        if (worstK === -1) break

        const needMore = count[worstK] < target[worstK]

        // BFS over actually-touching shares to find the shortest chain of valid non-articulation transfers.
        sharePrev.fill(-1)
        shareMoveCell.fill(-1)
        let head = 0
        let tail = 0
        sharePrev[worstK] = worstK
        shareQueue[tail++] = worstK

        let foundEnd = -1
        while (head < tail && foundEnd === -1) {
          const cur = shareQueue[head++]
          nbStamp++
          const curList = shareCells[cur]
          const touching: number[] = []
          for (let idx = 0; idx < curList.length; idx++) {
            const adj = localAdj[curList[idx]]
            for (let j = 0; j < adj.length; j++) {
              const nbShare = lab[adj[j]]
              if (nbShare !== cur && sharePrev[nbShare] === -1 && nbSeen[nbShare] !== nbStamp) {
                nbSeen[nbShare] = nbStamp
                touching.push(nbShare)
              }
            }
          }
          touching.sort((a, b) => a - b)

          for (let ti = 0; ti < touching.length; ti++) {
            const nbShare = touching[ti]
            const donor = needMore ? nbShare : cur
            const receiver = needMore ? cur : nbShare
            if (count[donor] <= 1) continue
            const cell = bestTransferCell(donor, receiver)
            if (cell === -1) continue
            sharePrev[nbShare] = cur
            shareMoveCell[nbShare] = cell
            const okTerminal = needMore
              ? count[nbShare] - 1 >= target[nbShare] * (1 - opts.areaTolerance) && count[nbShare] > target[nbShare]
              : count[nbShare] + 1 <= target[nbShare] * (1 + opts.areaTolerance) && count[nbShare] < target[nbShare]
            if (okTerminal) {
              foundEnd = nbShare
              break
            }
            shareQueue[tail++] = nbShare
          }
        }

        if (foundEnd === -1) {
          let bestMargin = -Infinity
          for (let s = 0; s < K; s++) {
            if (s === worstK || sharePrev[s] === -1) continue
            const ok = needMore
              ? count[s] > 1 && (target[s] < opts.minRegionCells || count[s] - 1 >= target[s] * (1 - opts.areaTolerance))
              : target[s] < opts.minRegionCells || count[s] + 1 <= target[s] * (1 + opts.areaTolerance)
            if (!ok) continue
            const slack = needMore ? count[s] - target[s] : target[s] - count[s]
            if (slack > bestMargin) {
              bestMargin = slack
              foundEnd = s
            }
          }
        }

        if (foundEnd === -1) break

        // Execute the chain of transfers so every intermediate share gains a cell before giving one.
        const chain: number[] = []
        let x = foundEnd
        while (x !== worstK) {
          chain.push(x)
          x = sharePrev[x]
        }
        const beforeWorstCount = count[worstK]
        if (needMore) {
          for (let idx = 0; idx < chain.length; idx++) {
            const donor = chain[idx]
            const receiver = sharePrev[donor]
            const cell = shareMoveCell[donor]
            if (lab[cell] === donor && count[donor] > 1 && remainsConnectedWithout(cell, donor, lab, localAdj, count[donor], stamp, ++curStamp, queue)) {
              moveCell(cell, donor, receiver)
            } else {
              const alt = bestTransferCell(donor, receiver)
              if (alt === -1) break
              moveCell(alt, donor, receiver)
            }
          }
        } else {
          for (let idx = chain.length - 1; idx >= 0; idx--) {
            const receiver = chain[idx]
            const donor = sharePrev[receiver]
            const cell = shareMoveCell[receiver]
            if (lab[cell] === donor && count[donor] > 1 && remainsConnectedWithout(cell, donor, lab, localAdj, count[donor], stamp, ++curStamp, queue)) {
              moveCell(cell, donor, receiver)
            } else {
              const alt = bestTransferCell(donor, receiver)
              if (alt === -1) break
              moveCell(alt, donor, receiver)
            }
          }
        }
        if (count[worstK] === beforeWorstCount) break
      }
    }

    // Collect cell lists per share and store this region before recursing.
    const cellsByShare: number[][] = new Array(K)
    for (let k = 0; k < K; k++) cellsByShare[k] = []
    for (let i = 0; i < n; i++) {
      cellsByShare[lab[i]].push(cellIndices[i])
    }

    regions.set(node.id, {
      id: node.id,
      uid: node.uid,
      parent: node.parent,
      depth,
      cells: cellIndices,
      seatCells: cellsByShare[0],
      centroid: { x: cx, z: cz },
      seed: regionSeed,
      targetCells,
      children: qualifying.map((c) => c.id),
      hamlets: hamlets.map((h) => h.id),
    })

    for (let k = 1; k < K; k++) {
      const childNode = shares[k].node!
      subdivide(childNode, cellsByShare[k], depth + 1, { x: sx[k], z: sz[k] }, target[k])
    }
  }

  const allIndices = new Array<number>(totalCells)
  for (let i = 0; i < totalCells; i++) allIndices[i] = i
  subdivide(root, allIndices, 0, null, totalCells)

  // Fill any deeper level slots that stopped early (seat cells / un-subdivided regions) with their deepest owner.
  for (let d = 1; d < depthOwners.length; d++) {
    const prev = depthOwners[d - 1]
    const row = depthOwners[d]
    for (let i = 0; i < totalCells; i++) {
      if (row[i] === '') row[i] = prev[i]
    }
  }

  return {
    rootId: root.id,
    deepestOwner,
    ownersByDepth: depthOwners,
    regions,
  }
}
