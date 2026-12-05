// Pure nested power-diagram partition on an L3 hex grid.
//
// Each directory owns a single connected region inside its parent's land, sized
// proportionally to subtree mass. Seeds start at rank-free polar coordinates
// (radius from elder masses, angle from uid hash), relax deterministically
// under continuous home-tethered hinge springs for sibling links, then solve
// soft-area power-diagram weights (log-domain Sinkhorn from target-disk weights)
// with smooth-capped anchored Lloyd pull and home-nearest connectivity repair.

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
  /** Anchored Lloyd pull strength toward soft cell centroids, smoothly capped at 0.25 * shareRadius (default: 0.3). */
  readonly lloydStrength?: number
  /** Number of soft-area solver iterations per level (default: 100). */
  readonly solverSteps?: number
  /** Number of Lloyd centroid updates distributed across the first 70% of solver steps (default: 8). */
  readonly lloydUpdates?: number
  /** Fixed sub-cell sample count independent of region size: 1 (centre) or 7 (centre + 6 hex-ring points). Default: 1. */
  readonly samplesPerCell?: 1 | 7
  /** Sibling link attraction strength during seed relaxation (default: 0.9). */
  readonly linkAttraction?: number
  /** Constant scale normalizing sibling link weights continuously via w / (w + scale) (default: 12). */
  readonly linkWeightScale?: number
  /** Fixed number of deterministic sibling-link relaxation steps (default: 12). */
  readonly linkRelaxSteps?: number
  /** Relative area-error threshold triggering home-preserving border polish for shares with target >= minRegionCells (default: 0.14). */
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
  lloydUpdates: 8,
  samplesPerCell: 1 as 1 | 7,
  linkAttraction: 0.9,
  linkWeightScale: 12,
  linkRelaxSteps: 12,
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

function coastHash2(ix: number, iz: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed, 1442695041)) | 0
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296
}

/** Smooth C2 value noise in [-1, 1]. */
function coastNoise2(x: number, z: number, seed: number): number {
  const ix = Math.floor(x)
  const iz = Math.floor(z)
  const fx = x - ix
  const fz = z - iz
  const ux = fx * fx * fx * (fx * (fx * 6 - 15) + 10)
  const uz = fz * fz * fz * (fz * (fz * 6 - 15) + 10)
  const a = coastHash2(ix, iz, seed)
  const b = coastHash2(ix + 1, iz, seed)
  const c = coastHash2(ix, iz + 1, seed)
  const d = coastHash2(ix + 1, iz + 1, seed)
  return (a + (b - a) * ux + (c - a + (a - b - c + d) * ux) * uz) * 2 - 1
}

/** Rotated multi-octave fBm in world units with zero axis alignment. */
function coastFbm(x: number, z: number, seed: number, amps: readonly number[], baseFreq: number, lacunarity = 2.04): number {
  let sum = 0
  let freq = baseFreq
  let px = x
  let pz = z
  for (let o = 0; o < amps.length; o++) {
    sum += amps[o] * coastNoise2(px * freq + o * 19.37, pz * freq - o * 13.71, seed + o * 31)
    const nx = 0.8 * px - 0.6 * pz
    const nz = 0.6 * px + 0.8 * pz
    px = nx
    pz = nz
    freq *= lacunarity
  }
  return sum
}

const COAST_FBM_AMPS = [5.4, 3.0, 1.4, 0.55] as const

/**
 * Build a connected, prefix-monotonic fractal L3 hex landmass of `cellCount` cells
 * grown from (0, 0) by priority flood over a fixed hidden landscape (gentle
 * anisotropic dome minus seeded domain-warped fBm in absolute world units).
 * Growing `cellCount` uncovers more of the fixed landscape at the coast without
 * altering interior cells or their indices.
 */
export function buildLandDisk(cellCount: number, seedUid: string, radius = L3_RADIUS): LandDiskCell[] {
  const n = Math.max(0, Math.floor(cellCount))
  if (n === 0) return []

  const seed = (hashUid(`coast-seed:${seedUid}`) * 0x7fffffff) | 0
  const theta = hashUid(`coast-ang:${seedUid}`) * Math.PI
  const cosT = Math.cos(theta)
  const sinT = Math.sin(theta)
  const aspect = 1 + 0.58 * hashUid(`coast-asp:${seedUid}`)
  const invSqrtAsp = 1 / Math.sqrt(aspect)
  const sqrtAsp = Math.sqrt(aspect)
  const ox = (hashUid(`coast-ox:${seedUid}`) - 0.5) * 240
  const oz = (hashUid(`coast-oz:${seedUid}`) - 0.5) * 240

  const score = (x: number, z: number): number => {
    const u = x * cosT + z * sinT
    const v = -x * sinT + z * cosT
    const dome = Math.pow(Math.hypot(u * invSqrtAsp, v * sqrtAsp), 0.96)
    const wx =
      x +
      4.2 * coastNoise2(x * 0.052 + ox + 11.3, z * 0.052 + oz - 7.1, seed + 101) +
      1.1 * coastNoise2(x * 0.13 + ox + 3.7, z * 0.13 + oz + 14.2, seed + 131)
    const wz =
      z +
      4.2 * coastNoise2(x * 0.052 + ox - 5.9, z * 0.052 + oz + 17.4, seed + 211) +
      1.1 * coastNoise2(x * 0.13 + ox - 12.1, z * 0.13 + oz - 4.8, seed + 241)
    const h = coastFbm(wx + ox, wz + oz, seed + 307, COAST_FBM_AMPS, 0.045, 2.04)
    return dome - h
  }

  const seen = new Set<string>(['0,0'])
  const heap: HeapItem[] = [{ score: score(0, 0), q: 0, r: 0, x: 0, z: 0 }]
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
      heapPush(heap, { score: score(pt.x, pt.z), q: nq, r: nr, x: pt.x, z: pt.z })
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

function cmpNodeBirth(a: PartitionNode, b: PartitionNode): number {
  return (a.born < b.born ? -1 : a.born > b.born ? 1 : 0) || cmpStr(a.uid, b.uid)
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
  samplesPerCell: 1 | 7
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
 * Internally canonicalizes cell geometry order and node/link ordering so results
 * depend only on geometry, topology, and uids—never on input array order.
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

  // Canonical geometric cell ordering (x asc, z asc) so results are independent of input cell order.
  const totalCells = cells.length
  const canonToOrig = new Int32Array(totalCells)
  for (let i = 0; i < totalCells; i++) canonToOrig[i] = i
  canonToOrig.sort((a, b) => cells[a].x - cells[b].x || cells[a].z - cells[b].z)

  const origToCanon = new Int32Array(totalCells)
  for (let ci = 0; ci < totalCells; ci++) origToCanon[canonToOrig[ci]] = ci

  const canonX = new Float64Array(totalCells)
  const canonZ = new Float64Array(totalCells)
  const canonAdj: number[][] = new Array(totalCells)
  for (let ci = 0; ci < totalCells; ci++) {
    const orig = cells[canonToOrig[ci]]
    canonX[ci] = orig.x
    canonZ[ci] = orig.z
    const nbs: number[] = []
    for (let j = 0; j < orig.neighbors.length; j++) {
      nbs.push(origToCanon[orig.neighbors[j]])
    }
    nbs.sort((a, b) => a - b)
    canonAdj[ci] = nbs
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

  const canonDeepest = new Array<string>(totalCells).fill(root.id)
  const canonDepthOwners: string[][] = []
  const regions = new Map<string, PartitionRegion>()

  // Reusable canonical-to-local index map for building local adjacency in O(n).
  const canonToLocal = new Int32Array(totalCells).fill(-1)

  const recordDepthOwner = (depth: number, cellIndices: readonly number[], id: string): void => {
    while (canonDepthOwners.length <= depth) {
      canonDepthOwners.push(new Array<string>(totalCells).fill(''))
    }
    const row = canonDepthOwners[depth]
    for (let i = 0; i < cellIndices.length; i++) {
      row[cellIndices[i]] = id
    }
  }

  const toCallerIndices = (canonIndices: readonly number[]): number[] => {
    const out = new Array<number>(canonIndices.length)
    for (let i = 0; i < canonIndices.length; i++) out[i] = canonToOrig[canonIndices[i]]
    return out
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
      const ci = cellIndices[i]
      sumCx += canonX[ci]
      sumCz += canonZ[ci]
      canonDeepest[ci] = node.id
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
      childDirs.sort(cmpNodeBirth)
      const origCells = toCallerIndices(cellIndices)
      regions.set(node.id, {
        id: node.id,
        uid: node.uid,
        parent: node.parent,
        depth,
        cells: origCells,
        seatCells: origCells,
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
    const ownSeatMass = Math.max(0, node.mass - childMassSum)
    const totalMass = Math.max(1, ownSeatMass + childMassSum)

    const qualifying: PartitionNode[] = []
    const hamlets: PartitionNode[] = []
    for (let i = 0; i < childDirs.length; i++) {
      const c = childDirs[i]
      const rawTarget = (n * Math.max(1, c.mass)) / totalMass
      if (rawTarget >= opts.minShareCells) qualifying.push(c)
      else hamlets.push(c)
    }

    if (qualifying.length === 0) {
      hamlets.sort(cmpNodeBirth)
      const origCells = toCallerIndices(cellIndices)
      regions.set(node.id, {
        id: node.id,
        uid: node.uid,
        parent: node.parent,
        depth,
        cells: origCells,
        seatCells: origCells,
        centroid: { x: cx, z: cz },
        seed: regionSeed,
        targetCells,
        children: [],
        hamlets: hamlets.map((h) => h.id),
      })
      return
    }

    // If a custom minShareCells ever allows more shares than cells, fold smallest into hamlets.
    let hasSeat = ownSeatMass > 0 || hamlets.length > 0
    if (qualifying.length + (hasSeat ? 1 : 0) > n) {
      qualifying.sort((a, b) => a.mass - b.mass || cmpStr(a.uid, b.uid))
      while (qualifying.length + (hasSeat ? 1 : 0) > n) {
        hamlets.push(qualifying.shift()!)
        hasSeat = true
      }
    }

    let hamletMass = 0
    for (let i = 0; i < hamlets.length; i++) hamletMass += Math.max(1, hamlets[i].mass)
    const seatMass = ownSeatMass + hamletMass
    hasSeat = seatMass > 0

    // Canonical birth/uid ordering for both shares and hamlets.
    qualifying.sort(cmpNodeBirth)
    hamlets.sort(cmpNodeBirth)

    if (!hasSeat && qualifying.length === 1) {
      const childNode = qualifying[0]
      const origCells = toCallerIndices(cellIndices)
      regions.set(node.id, {
        id: node.id,
        uid: node.uid,
        parent: node.parent,
        depth,
        cells: origCells,
        seatCells: [],
        centroid: { x: cx, z: cz },
        seed: regionSeed,
        targetCells,
        children: [childNode.id],
        hamlets: [],
      })
      subdivide(childNode, cellIndices, depth + 1, { x: cx, z: cz }, n)
      return
    }

    const shares: ActiveShare[] = hasSeat
      ? [{ id: `${node.id}#seat`, uid: node.uid, mass: seatMass, node: null }]
      : []
    for (let i = 0; i < qualifying.length; i++) {
      const c = qualifying[i]
      shares.push({ id: c.id, uid: c.uid, mass: Math.max(1, c.mass), node: c })
    }
    const K = shares.length
    const firstChild = hasSeat ? 1 : 0

    // Proportional targets summing strictly to n, with an occupied seat floored at 1 cell.
    const target = new Float64Array(K)
    if (hasSeat) {
      const rawSeatTarget = (n * seatMass) / totalMass
      if (rawSeatTarget >= 1) {
        target[0] = rawSeatTarget
        for (let k = 1; k < K; k++) target[k] = (n * shares[k].mass) / totalMass
      } else {
        target[0] = 1
        const scale = (n - 1) / (n - rawSeatTarget)
        for (let k = 1; k < K; k++) target[k] = scale * ((n * shares[k].mass) / totalMass)
      }
    } else {
      for (let k = 0; k < K; k++) target[k] = (n * shares[k].mass) / totalMass
    }

    // Rank-free polar seeds: seat at centroid when present, children at radius from elder mass and angle from uid hash.
    const Req = Math.sqrt((n * opts.cellArea) / Math.PI)
    const Rr = 0.85 * Req
    const s0x = new Float64Array(K)
    const s0z = new Float64Array(K)
    const sx = new Float64Array(K)
    const sz = new Float64Array(K)
    if (hasSeat) {
      s0x[0] = cx
      s0z[0] = cz
      sx[0] = cx
      sz[0] = cz
    }
    let accMass = seatMass
    for (let k = firstChild; k < K; k++) {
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

    // Stateless deterministic sibling-link relaxation: fixed damped steps of a
    // home-tethered hinge-spring energy. Denominators sum ALL incident edge
    // weights regardless of contact, and forces scale with max(d - dRest, 0),
    // so contact transitions are continuous and seeds remain inside the convex
    // hull of their initial homes without needing a radial clamp.
    const shareRad = new Float64Array(K)
    for (let k = 0; k < K; k++) shareRad[k] = Math.sqrt((target[k] * opts.cellArea) / Math.PI)

    if (opts.linkAttraction > 0 && opts.linkRelaxSteps > 0 && linkWeights.size > 0 && qualifying.length >= 2) {
      const edgeU: number[] = []
      const edgeV: number[] = []
      const edgeWU: number[] = []
      const edgeWV: number[] = []
      const denom = new Float64Array(K).fill(1)

      for (let i = firstChild; i < K; i++) {
        const idA = shares[i].id
        for (let j = i + 1; j < K; j++) {
          const idB = shares[j].id
          const key = idA < idB ? `${idA}\0${idB}` : `${idB}\0${idA}`
          const w = linkWeights.get(key)
          if (w !== undefined && w > 0) {
            const basePull = opts.linkAttraction * (w / (w + opts.linkWeightScale))
            const smI = Math.sqrt(shares[i].mass)
            const smJ = Math.sqrt(shares[j].mass)
            const smSum = smI + smJ
            const wU = basePull * ((2 * smJ) / smSum)
            const wV = basePull * ((2 * smI) / smSum)
            edgeU.push(i)
            edgeV.push(j)
            edgeWU.push(wU)
            edgeWV.push(wV)
            denom[i] += wU
            denom[j] += wV
          }
        }
      }

      if (edgeU.length > 0) {
        const fx = new Float64Array(K)
        const fz = new Float64Array(K)

        for (let step = 0; step < opts.linkRelaxSteps; step++) {
          for (let k = firstChild; k < K; k++) {
            fx[k] = s0x[k] - sx[k]
            fz[k] = s0z[k] - sz[k]
          }
          for (let e = 0; e < edgeU.length; e++) {
            const u = edgeU[e]
            const v = edgeV[e]
            const dx = sx[v] - sx[u]
            const dz = sz[v] - sz[u]
            const d = Math.hypot(dx, dz)
            const dRest = shareRad[u] + shareRad[v]
            if (d > dRest) {
              const s = (d - dRest) / d
              const hx = dx * s
              const hz = dz * s
              fx[u] += edgeWU[e] * hx
              fz[u] += edgeWU[e] * hz
              fx[v] -= edgeWV[e] * hx
              fz[v] -= edgeWV[e] * hz
            }
          }
          for (let k = firstChild; k < K; k++) {
            sx[k] += (0.5 * fx[k]) / denom[k]
            sz[k] += (0.5 * fz[k]) / denom[k]
          }
        }
      }
    }

    // Save post-relaxation seeds as the Lloyd anchor so light Lloyd pull keeps
    // cells compact without letting seeds drift away from their home or undo link pulls.
    const sAnchorX = new Float64Array(sx)
    const sAnchorZ = new Float64Array(sz)

    // Flat cell coordinates in canonical order.
    const px = new Float64Array(n)
    const pz = new Float64Array(n)
    for (let i = 0; i < n; i++) {
      const ci = cellIndices[i]
      px[i] = canonX[ci]
      pz[i] = canonZ[ci]
    }

    const spc: 1 | 7 = opts.samplesPerCell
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

    // Squared Euclidean distances for the power diagram (|x - s_k|^2 - w_k).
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
    let wInitMean = 0
    for (let k = 0; k < K; k++) {
      const r2 = shareRad[k] * shareRad[k]
      weights[k] = r2
      wInitMean += r2
    }
    wInitMean /= K
    for (let k = 0; k < K; k++) weights[k] -= wInitMean

    const area = new Float64Array(K)
    const sumX = new Float64Array(K)
    const sumZ = new Float64Array(K)
    const actIdx = new Int32Array(K)
    const actVal = new Float64Array(K)

    const tauBase = (0.08 * Req * Req) / Math.sqrt(Math.max(1, K))
    const tauFinal = 0.12 * tauBase
    const invSpc = 1 / spc

    const steps = Math.max(1, opts.solverSteps)
    const lloydEnd = Math.floor(steps * 0.7)
    const lloydEvery =
      opts.lloydStrength > 0 && opts.lloydUpdates > 0 ? Math.max(1, Math.floor(lloydEnd / opts.lloydUpdates)) : 0
    let lloydDone = 0

    for (let it = 0; it < steps; it++) {
      const coolT = it <= lloydEnd ? 0 : (it - lloydEnd) / Math.max(1, steps - 1 - lloydEnd)
      const tau = tauBase + (tauFinal - tauBase) * coolT
      const invTau = 1 / tau
      const maxStep = 4 * tau
      const cutoffSpan = 36 * tau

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
        let maxV = -Infinity
        for (let k = 0; k < K; k++) {
          const v = weights[k] - ds[row + k]
          if (v > maxV) maxV = v
        }
        const cutoff = maxV - cutoffSpan
        let sumE = 0
        let actLen = 0
        for (let k = 0; k < K; k++) {
          const v = weights[k] - ds[row + k]
          if (v > cutoff) {
            const e = Math.exp((v - maxV) * invTau)
            actIdx[actLen] = k
            actVal[actLen] = e
            actLen++
            sumE += e
          }
        }
        const invSumE = 1 / sumE
        if (doLloyd) {
          const x = psx[p]
          const z = psz[p]
          for (let a = 0; a < actLen; a++) {
            const k = actIdx[a]
            const e = actVal[a] * invSumE
            area[k] += e
            sumX[k] += e * x
            sumZ[k] += e * z
          }
        } else {
          for (let a = 0; a < actLen; a++) {
            area[actIdx[a]] += actVal[a] * invSumE
          }
        }
      }

      // Log-domain Sinkhorn (Bregman projection) update on the convex entropic OT dual.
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
            // Smoothly cap Lloyd displacement from sAnchor at 0.25 * shareRad[k] via tanh so
            // Lloyd smooths slivers locally without amplifying small seed moves into teleports.
            const rawDx = alpha * (sumX[k] / massE - sAnchorX[k])
            const rawDz = alpha * (sumZ[k] / massE - sAnchorZ[k])
            const d = Math.hypot(rawDx, rawDz)
            const cap = 0.25 * shareRad[k]
            const scale = d > 1e-12 ? (cap * Math.tanh(d / cap)) / d : 1
            const targetX = sAnchorX[k] + rawDx * scale
            const targetZ = sAnchorZ[k] + rawDz * scale
            sx[k] += 0.5 * (targetX - sx[k])
            sz[k] += 0.5 * (targetZ - sz[k])
          }
        }
        recomputeDs()
        lloydDone++
      }
    }

    // Deterministic distinct home cell per share (nearest unclaimed cell to its seed).
    const homeCell = new Int32Array(K).fill(-1)
    const homeTaken = new Uint8Array(n)
    for (let k = 0; k < K; k++) {
      let bestI = -1
      let bestD2 = Infinity
      for (let i = 0; i < n; i++) {
        if (homeTaken[i]) continue
        const dx = px[i] - sx[k]
        const dz = pz[i] - sz[k]
        const d2 = dx * dx + dz * dz
        if (d2 < bestD2) {
          bestD2 = d2
          bestI = i
        }
      }
      homeCell[k] = bestI
      if (bestI !== -1) homeTaken[bestI] = 1
    }

    const scaledDist = (i: number, k: number): number => {
      const dx = px[i] - sx[k]
      const dz = pz[i] - sz[k]
      return dx * dx + dz * dz - weights[k]
    }

    // Hard power-diagram assignment on cell centres.
    const lab = new Int32Array(n)
    const count = new Int32Array(K)
    for (let i = 0; i < n; i++) {
      let bestK = 0
      let bestVal = Infinity
      for (let k = 0; k < K; k++) {
        const val = scaledDist(i, k)
        if (val < bestVal) {
          bestVal = val
          bestK = k
        }
      }
      lab[i] = bestK
      count[bestK]++
    }

    // Build local adjacency list for this region's cells in canonical order.
    for (let i = 0; i < n; i++) canonToLocal[cellIndices[i]] = i
    const localAdj: number[][] = new Array(n)
    for (let i = 0; i < n; i++) {
      const gNbs = canonAdj[cellIndices[i]]
      const adj: number[] = []
      for (let j = 0; j < gNbs.length; j++) {
        const li = canonToLocal[gNbs[j]]
        if (li !== -1) adj.push(li)
      }
      localAdj[i] = adj
    }
    for (let i = 0; i < n; i++) canonToLocal[cellIndices[i]] = -1

    const stamp = new Int32Array(n)
    const queue = new Int32Array(n)
    let curStamp = 0

    // 1. Non-emptiness rescue: pick the cell closest in power distance to switching to k
    // (continuous with hard assignment; avoids jumping across the continent when a 1-cell share dips to 0).
    for (let k = 0; k < K; k++) {
      if (count[k] > 0) continue
      let bestCell = -1
      let bestScore = Infinity
      for (let pass = 0; pass < 2 && bestCell === -1; pass++) {
        for (let i = 0; i < n; i++) {
          const d = lab[i]
          if (count[d] < 2) continue
          if (pass === 0 && homeCell[d] === i) continue
          if (pass === 0 && !remainsConnectedWithout(i, d, lab, localAdj, count[d], stamp, ++curStamp, queue)) {
            continue
          }
          const score = scaledDist(i, k) - scaledDist(i, d)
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

    // 2. Home-anchored connectivity repair: retain the component containing the share's
    // homeCell (or closest cell to its seed), rather than flipping by fragment size.
    const borderCounts = new Int32Array(K)
    const visited = new Int32Array(n)
    let visStamp = 0

    while (true) {
      visStamp++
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

      let bestShare = -1
      let bestFrag: number[] | null = null
      for (let s = 0; s < K; s++) {
        const comps = compsByShare[s]
        if (comps.length <= 1) continue

        // Choose the primary component: the one containing homeCell[s], else the one closest to s's seed.
        const hc = homeCell[s]
        let mainIdx = -1
        if (hc !== -1 && lab[hc] === s) {
          for (let c = 0; c < comps.length; c++) {
            if (comps[c].includes(hc)) {
              mainIdx = c
              break
            }
          }
        }
        if (mainIdx === -1) {
          let bestMinD2 = Infinity
          for (let c = 0; c < comps.length; c++) {
            let minD2 = Infinity
            const comp = comps[c]
            for (let j = 0; j < comp.length; j++) {
              const ci = comp[j]
              const dx = px[ci] - sx[s]
              const dz = pz[ci] - sz[s]
              const d2 = dx * dx + dz * dz
              if (d2 < minD2) minD2 = d2
            }
            if (
              minD2 < bestMinD2 - 1e-12 ||
              (Math.abs(minD2 - bestMinD2) <= 1e-12 &&
                (mainIdx === -1 ||
                  comp.length > comps[mainIdx].length ||
                  (comp.length === comps[mainIdx].length && comp[0] < comps[mainIdx][0])))
            ) {
              bestMinD2 = minD2
              mainIdx = c
            }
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

    // 3. Home-preserving, connectivity-preserving area polish for any share >= minRegionCells outside areaTolerance.
    const needsAreaPolish = (): boolean => {
      for (let k = firstChild; k < K; k++) {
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
          if (homeCell[from] === i) continue // Never evict a share from its spatial home.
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
          const margin = scaledDist(i, to) - scaledDist(i, from)
          if (margin < bestMargin || (margin === bestMargin && (bestCell === -1 || i < bestCell))) {
            bestMargin = margin
            bestCell = i
          }
        }
        return bestCell
      }

      for (let move = 0; move < maxMoves; move++) {
        let worstK = -1
        let worstRel = opts.areaTolerance
        for (let k = firstChild; k < K; k++) {
          if (target[k] < opts.minRegionCells) continue
          const rel = Math.abs(count[k] - target[k]) / target[k]
          if (rel > worstRel) {
            worstRel = rel
            worstK = k
          }
        }
        if (worstK === -1) break

        const needMore = count[worstK] < target[worstK]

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
            if (
              lab[cell] === donor &&
              homeCell[donor] !== cell &&
              count[donor] > 1 &&
              remainsConnectedWithout(cell, donor, lab, localAdj, count[donor], stamp, ++curStamp, queue)
            ) {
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
            if (
              lab[cell] === donor &&
              homeCell[donor] !== cell &&
              count[donor] > 1 &&
              remainsConnectedWithout(cell, donor, lab, localAdj, count[donor], stamp, ++curStamp, queue)
            ) {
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

    // Collect cell lists per share in canonical order and store this region before recursing.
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
      cells: toCallerIndices(cellIndices),
      seatCells: hasSeat ? toCallerIndices(cellsByShare[0]) : [],
      centroid: { x: cx, z: cz },
      seed: regionSeed,
      targetCells,
      children: qualifying.map((c) => c.id),
      hamlets: hamlets.map((h) => h.id),
    })

    for (let k = firstChild; k < K; k++) {
      const childNode = shares[k].node!
      subdivide(childNode, cellsByShare[k], depth + 1, { x: sx[k], z: sz[k] }, target[k])
    }
  }

  const allCanonIndices = new Array<number>(totalCells)
  for (let i = 0; i < totalCells; i++) allCanonIndices[i] = i
  subdivide(root, allCanonIndices, 0, null, totalCells)

  // Fill deeper depth slots that stopped early with their deepest owner, then map back to caller cell indices.
  for (let d = 1; d < canonDepthOwners.length; d++) {
    const prev = canonDepthOwners[d - 1]
    const row = canonDepthOwners[d]
    for (let i = 0; i < totalCells; i++) {
      if (row[i] === '') row[i] = prev[i]
    }
  }

  const deepestOwner = new Array<string>(totalCells)
  for (let origIdx = 0; origIdx < totalCells; origIdx++) {
    deepestOwner[origIdx] = canonDeepest[origToCanon[origIdx]]
  }

  const ownersByDepth: string[][] = canonDepthOwners.map((canonRow) => {
    const origRow = new Array<string>(totalCells)
    for (let origIdx = 0; origIdx < totalCells; origIdx++) {
      origRow[origIdx] = canonRow[origToCanon[origIdx]]
    }
    return origRow
  })

  return {
    rootId: root.id,
    deepestOwner,
    ownersByDepth,
    regions,
  }
}
