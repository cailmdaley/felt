// Pure fiber tree over the compact `tree` payload from `/api/v1/map/terrain`.
//
// Each node carries mass, lineage-excluded citers, whole-doubling count,
// recency, birth time, uid, and DFS pre/post numbers so containment
// ("r is inside A") is a single range check: `pre(A) <= pre(r) <= post(A)`.

import type { TerrainBundle, TreeRow } from './types.js'

export const TREE_FLAG_FIBER = 1
export const TREE_FLAG_THREAD = 2
export const TREE_FLAG_DECISION = 4
export const TREE_FLAG_DIRECTORY = 8
export const TREE_FLAG_TEMPERED = 16
/** Nobody looks after it, by the rule of `felt ls --untended`. */
export const TREE_FLAG_UNTENDED = 32

const DAY_MS = 86_400_000
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i

export interface TreeNode {
  /** Index in the wire `tree` array (also its pre-order rank when built from wire order). */
  readonly index: number
  /** Full reconstructed fiber or directory path. */
  readonly id: string
  /** Felt ULID when known, else `id` for stable hashing. */
  readonly uid: string
  readonly hasUid: boolean
  readonly segment: string
  readonly name: string
  readonly continent: string
  /** Parent index in `nodes`, or -1 for continent roots. */
  readonly parent: number
  readonly parentId: string | null
  readonly children: readonly number[]
  /** 0 = continent, 1 = country, 2 = county, 3+ = estate / deeper. */
  readonly depth: number
  /** Fibers in this subtree (itself included if `isFiber`), floored at 1. */
  readonly mass: number
  /** Own fiber's external citers (outside its lineage). */
  readonly citers: number
  /** Directory subtree's external citers (equals `citers` for leaves). */
  readonly subtreeCiters: number
  /** Whole doublings of `citers`: `floor(log2(1 + citers))`. */
  readonly doublings: number
  readonly status: string
  readonly flags: number
  readonly isFiber: boolean
  readonly isThread: boolean
  readonly isDecision: boolean
  readonly isDirectory: boolean
  readonly isTempered: boolean
  readonly recency: number
  /** Mean recency of fibers in this subtree. */
  readonly recentRatio: number
  /** Birth timestamp in ms (from `bornDay`, else ULID timestamp, else `Infinity`). */
  readonly born: number
  /** DFS pre-order number (0-based). */
  readonly pre: number
  /** Maximum DFS pre-order number in this subtree. */
  readonly post: number
}

export interface FiberTree {
  readonly nodes: readonly TreeNode[]
  readonly roots: readonly number[]
  readonly byId: ReadonlyMap<string, TreeNode>
  readonly byPre: readonly TreeNode[]
}

/** Whole doublings of external citers: one contour per doubling. */
export function citerDoublings(citers: number): number {
  return citers > 0 ? Math.floor(Math.log2(1 + citers)) : 0
}

/** Whether `node` is `ancestor` or a descendant of `ancestor`. */
export function isInside(node: Pick<TreeNode, 'pre'>, ancestor: Pick<TreeNode, 'pre' | 'post'>): boolean {
  return ancestor.pre <= node.pre && node.pre <= ancestor.post
}

/** Ancestor chain from continent root down to `node` inclusive. */
export function ancestorsOf(tree: FiberTree, node: TreeNode): TreeNode[] {
  const chain: TreeNode[] = []
  let cur: TreeNode | undefined = node
  while (cur) {
    chain.push(cur)
    cur = cur.parent >= 0 ? tree.nodes[cur.parent] : undefined
  }
  chain.reverse()
  return chain
}

function decodeUlidMs(uid: string | undefined): number {
  if (!uid || !ULID_RE.test(uid)) return 0
  let n = 0
  const prefix = uid.slice(0, 10).toUpperCase()
  for (let i = 0; i < 10; i++) n = n * 32 + ULID_ALPHABET.indexOf(prefix[i])
  return n
}

function parseBornMs(bornDay: number, uid: string): number {
  if (bornDay > 0) return bornDay * DAY_MS
  const u = decodeUlidMs(uid)
  return u > 0 ? u : Number.POSITIVE_INFINITY
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso || iso.startsWith('0001')) return 0
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : 0
}

interface DraftNode {
  index: number
  id: string
  uid: string
  hasUid: boolean
  segment: string
  name: string
  continent: string
  parent: number
  parentId: string | null
  children: number[]
  depth: number
  mass: number
  citers: number
  subtreeCiters: number
  status: string
  flags: number
  isFiber: boolean
  isThread: boolean
  isDecision: boolean
  isDirectory: boolean
  isTempered: boolean
  recency: number
  recentRatio: number
  born: number
  pre: number
  post: number
}

function finalizeDrafts(drafts: DraftNode[]): FiberTree {
  const n = drafts.length
  const roots: number[] = []
  for (let i = 0; i < n; i++) {
    const d = drafts[i]
    if (d.parent < 0) roots.push(i)
    else drafts[d.parent].children.push(i)
  }
  const byDraftId = (a: number, b: number): number => (drafts[a].id < drafts[b].id ? -1 : drafts[a].id > drafts[b].id ? 1 : 0)
  roots.sort(byDraftId)
  for (let i = 0; i < n; i++) {
    if (drafts[i].children.length > 1) drafts[i].children.sort(byDraftId)
  }

  // Assign DFS pre/post numbers and bottom-up mass, min-descendant birth (for virtual dirs),
  // eldest descendant fiber uid (for uid-less directories), and mean recency.
  let clock = 0
  const byPre: TreeNode[] = new Array(n)

  const dfs = (
    idx: number,
    depth: number,
    continent: string,
  ): { mass: number; recSum: number; minBorn: number; eldestBorn: number; eldestUid: string } => {
    const d = drafts[idx]
    d.depth = depth
    d.continent = continent
    d.pre = clock++
    let mass = d.isFiber ? 1 : 0
    let recSum = d.isFiber ? d.recency : 0
    let minBorn = d.born
    let eldestBorn = d.isFiber && d.hasUid ? d.born : Number.POSITIVE_INFINITY
    let eldestUid = d.isFiber && d.hasUid ? d.uid : ''
    for (const cIdx of d.children) {
      const sub = dfs(cIdx, depth + 1, continent)
      mass += sub.mass
      recSum += sub.recSum
      if (sub.minBorn < minBorn) minBorn = sub.minBorn
      if (
        sub.eldestUid &&
        (sub.eldestBorn < eldestBorn || (sub.eldestBorn === eldestBorn && (!eldestUid || sub.eldestUid < eldestUid)))
      ) {
        eldestBorn = sub.eldestBorn
        eldestUid = sub.eldestUid
      }
    }
    d.post = clock - 1
    d.isDirectory = d.isDirectory || d.children.length > 0
    if (d.mass <= 0) d.mass = Math.max(1, mass)
    if (!d.isFiber && !Number.isFinite(d.born) && Number.isFinite(minBorn)) {
      d.born = minBorn
    }
    if (!d.hasUid && eldestUid) {
      d.uid = eldestUid
    }
    if (d.recentRatio <= 0 && mass > 0) {
      d.recentRatio = Math.min(1, recSum / mass)
    }
    return { mass, recSum, minBorn, eldestBorn, eldestUid }
  }

  for (const rIdx of roots) {
    dfs(rIdx, 0, drafts[rIdx].id)
  }

  const nodes: TreeNode[] = new Array(n)
  const byId = new Map<string, TreeNode>()
  for (let i = 0; i < n; i++) {
    const d = drafts[i]
    const node: TreeNode = {
      index: d.index,
      id: d.id,
      uid: d.uid,
      hasUid: d.hasUid,
      segment: d.segment,
      name: d.name,
      continent: d.continent,
      parent: d.parent,
      parentId: d.parentId,
      children: d.children,
      depth: d.depth,
      mass: d.mass,
      citers: d.citers,
      subtreeCiters: d.isDirectory ? d.subtreeCiters : d.citers,
      doublings: citerDoublings(d.citers),
      status: d.status,
      flags: d.flags,
      isFiber: d.isFiber,
      isThread: d.isThread,
      isDecision: d.isDecision,
      isDirectory: d.isDirectory,
      isTempered: d.isTempered,
      recency: d.recency,
      recentRatio: d.recentRatio,
      born: d.born,
      pre: d.pre,
      post: d.post,
    }
    nodes[i] = node
    byId.set(node.id, node)
    byPre[node.pre] = node
  }

  return { nodes, roots, byId, byPre }
}

/** The words of a path's last part: what a note is called until its title is read. */
export function slugWords(id: string): string {
  const slug = id.split('/').at(-1) || id
  return slug.replace(/[-_]+/g, ' ').trim() || slug
}

/** Parse the compact `tree` wire rows into a `FiberTree`. */
export function parseTreeRows(rows: readonly TreeRow[]): FiberTree {
  const drafts: DraftNode[] = new Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]
    const parent = row[0]
    const segment = row[1]
    const name = row[2]
    const rawUid = row[3] || ''
    const citers = row[4] || 0
    const status = row[5] || ''
    const flags = row[6] || 0
    const recency = row[7] || 0
    const bornDay = row[8] || 0
    const subtreeCiters = row[9] ?? citers

    const parentNode = parent >= 0 ? drafts[parent] : undefined
    const id =
      parent < 0
        ? segment
        : segment.startsWith('/')
          ? segment.slice(1)
          : `${parentNode!.id}/${segment}`
    const hasUid = rawUid.length > 0
    const uid = hasUid ? rawUid : id

    drafts[i] = {
      index: i,
      id,
      uid,
      hasUid,
      segment,
      name: name || slugWords(id),
      continent: parentNode ? parentNode.continent : id,
      parent,
      parentId: parentNode ? parentNode.id : null,
      children: [],
      depth: parentNode ? parentNode.depth + 1 : 0,
      mass: 0,
      citers,
      subtreeCiters,
      status,
      flags,
      isFiber: (flags & TREE_FLAG_FIBER) !== 0,
      isThread: (flags & TREE_FLAG_THREAD) !== 0,
      isDecision: (flags & TREE_FLAG_DECISION) !== 0,
      isDirectory: (flags & TREE_FLAG_DIRECTORY) !== 0,
      isTempered: (flags & TREE_FLAG_TEMPERED) !== 0,
      recency,
      recentRatio: 0,
      born: parseBornMs(bornDay, rawUid),
      pre: 0,
      post: 0,
    }
  }
  return finalizeDrafts(drafts)
}

/**
 * Build a `FiberTree` from a `TerrainBundle`. Uses `bundle.tree` when present;
 * otherwise synthesizes a 2-level tree from continents, areas, cities, and
 * `area.fiberItems`.
 */
export function buildFiberTree(bundle: TerrainBundle): FiberTree {
  if (bundle.tree && bundle.tree.length > 0) {
    return parseTreeRows(bundle.tree)
  }

  const drafts: DraftNode[] = []
  const idxById = new Map<string, number>()

  const pushDraft = (d: Omit<DraftNode, 'index' | 'children' | 'depth' | 'pre' | 'post'>): number => {
    const existing = idxById.get(d.id)
    if (existing !== undefined) return existing
    const index = drafts.length
    drafts.push({ ...d, index, children: [], depth: 0, pre: 0, post: 0 })
    idxById.set(d.id, index)
    return index
  }

  for (const c of bundle.continents || []) {
    const hasUid = Boolean(c.uid)
    const born = parseIsoMs(c.bornAt) || decodeUlidMs(c.uid) || Number.POSITIVE_INFINITY
    pushDraft({
      id: c.id,
      uid: c.uid || c.id,
      hasUid,
      segment: c.id,
      name: c.name,
      continent: c.id,
      parent: -1,
      parentId: null,
      mass: Math.max(1, c.total),
      citers: c.citedBy ?? 0,
      subtreeCiters: c.citedBy ?? 0,
      status: '',
      flags: TREE_FLAG_DIRECTORY,
      isFiber: false,
      isThread: false,
      isDecision: false,
      isDirectory: true,
      isTempered: false,
      recency: c.recentRatio ?? 0,
      recentRatio: c.recentRatio ?? 0,
      born,
    })
  }

  for (const a of bundle.areas || []) {
    const pIdx = idxById.get(a.continent)
    if (pIdx === undefined || a.id === a.continent) continue
    const hasUid = Boolean(a.uid)
    const born = parseIsoMs(a.bornAt) || decodeUlidMs(a.uid) || Number.POSITIVE_INFINITY
    const seg = a.id.startsWith(`${a.continent}/`) ? a.id.slice(a.continent.length + 1) : `/${a.id}`
    const isDir = a.mass > 1
    pushDraft({
      id: a.id,
      uid: a.uid || a.id,
      hasUid,
      segment: seg,
      name: a.name,
      continent: a.continent,
      parent: pIdx,
      parentId: a.continent,
      mass: Math.max(1, a.mass),
      citers: a.citedBy ?? 0,
      subtreeCiters: a.citedBy ?? 0,
      status: 'open',
      flags: (isDir ? TREE_FLAG_DIRECTORY : 0) | TREE_FLAG_FIBER,
      isFiber: !isDir,
      isThread: false,
      isDecision: false,
      isDirectory: isDir,
      isTempered: false,
      recency: a.recentRatio ?? 0,
      recentRatio: a.recentRatio ?? 0,
      born,
    })
  }

  const cityIds = new Set<string>()
  for (const city of bundle.cities || []) {
    cityIds.add(city.id)
    const parentId = idxById.has(city.area) ? city.area : city.continent
    const pIdx = idxById.get(parentId)
    if (pIdx === undefined) continue
    if (idxById.has(city.id)) {
      const existing = drafts[idxById.get(city.id)!]
      existing.isFiber = true
      existing.isThread = true
      existing.flags |= TREE_FLAG_FIBER | TREE_FLAG_THREAD
      existing.citers = city.citedBy ?? existing.citers
      continue
    }
    const hasUid = Boolean(city.uid)
    const born = parseIsoMs(city.createdAt) || decodeUlidMs(city.uid) || Number.POSITIVE_INFINITY
    const seg = city.id.startsWith(`${parentId}/`) ? city.id.slice(parentId.length + 1) : `/${city.id}`
    pushDraft({
      id: city.id,
      uid: city.uid || city.id,
      hasUid,
      segment: seg,
      name: city.name,
      continent: city.continent,
      parent: pIdx,
      parentId,
      mass: 1,
      citers: city.citedBy ?? 0,
      subtreeCiters: city.citedBy ?? 0,
      status: city.status || (city.state === 'closed' ? 'closed' : 'open'),
      flags: TREE_FLAG_FIBER | TREE_FLAG_THREAD | (city.tempered !== false ? TREE_FLAG_TEMPERED : 0),
      isFiber: true,
      isThread: true,
      isDecision: false,
      isDirectory: false,
      isTempered: city.tempered !== false,
      recency: 0.5,
      recentRatio: 0.5,
      born,
    })
  }

  for (const a of bundle.areas || []) {
    const parentId = idxById.has(a.id) ? a.id : a.continent
    const pIdx = idxById.get(parentId)
    if (pIdx === undefined) continue
    for (const item of a.fiberItems || []) {
      if (cityIds.has(item.id) || idxById.has(item.id)) continue
      const seg = item.id.startsWith(`${parentId}/`) ? item.id.slice(parentId.length + 1) : `/${item.id}`
      pushDraft({
        id: item.id,
        uid: item.id,
        hasUid: false,
        segment: seg,
        name: item.name || item.id.split('/').at(-1) || item.id,
        continent: a.continent,
        parent: pIdx,
        parentId,
        mass: 1,
        citers: item.citedBy ?? 0,
        subtreeCiters: item.citedBy ?? 0,
        status: item.status || 'open',
        flags: TREE_FLAG_FIBER,
        isFiber: true,
        isThread: false,
        isDecision: false,
        isDirectory: false,
        isTempered: false,
        recency: a.recentRatio ?? 0.3,
        recentRatio: a.recentRatio ?? 0.3,
        born: Number.POSITIVE_INFINITY,
      })
    }
  }

  return finalizeDrafts(drafts)
}
