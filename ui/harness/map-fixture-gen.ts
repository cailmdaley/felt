// A synthetic loom for the Fleet Map: about 10.5k fibers in 16 projects, with the
// depth, branching and citation shape of a real store and invented names, emitted
// as the `/api/v1/map/terrain` payload. Deterministic: the same bundle on every call.
//
// Shape targets (a real loom, counted): ~10.5k fibers, ~1.7k directories, depth
// at most 10, a median of 3 children per directory and a largest directory of
// ~150; one project of ~2.1k fibers with ~104 top-level entries; ~13% of fibers
// are Shuttle threads, most of them closed; citations heavy-tailed, the most-cited
// fiber cited ~70 times.
//
// The harness serves it at `?page=map&map=loom`. Screenshots of it are safe to share.

import type { AreaInput, CityInput, ContinentInput, FiberItem, GraphLink, MapSeaEntry, TerrainBundle, TreeLink, TreeRow } from '../src/map/types.js'
import { TREE_FLAG_DECISION, TREE_FLAG_DIRECTORY, TREE_FLAG_FIBER, TREE_FLAG_TEMPERED, TREE_FLAG_THREAD, TREE_FLAG_UNTENDED } from '../src/map/tree.js'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const WORDS_A = [
  'amber', 'basin', 'cinder', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper', 'kestrel', 'lumen',
  'marble', 'nimbus', 'onyx', 'prism', 'quartz', 'raven', 'sable', 'tundra', 'umbra', 'vertex', 'willow', 'zephyr',
  'aster', 'birch', 'cobalt', 'dune', 'flint', 'glacier', 'heron', 'iris', 'lichen', 'moss', 'nova', 'opal', 'pine',
  'reef', 'slate', 'tide', 'vale', 'wren',
]
const WORDS_B = [
  'survey', 'catalog', 'mask', 'shear', 'kernel', 'bands', 'mocks', 'chains', 'priors', 'covariance', 'pipeline',
  'release', 'audit', 'notes', 'plan', 'review', 'figures', 'draft', 'tests', 'deploy', 'queue', 'ledger', 'atlas',
  'index', 'filters', 'weights', 'spectra', 'maps', 'bins', 'checks', 'runs', 'grid', 'model', 'fits', 'tables',
  'paper', 'talk', 'budget', 'roles', 'cache',
]
const TITLE_HEAD = [
  'Fit', 'Check', 'Rerun', 'Compare', 'Validate', 'Draft', 'Plan', 'Sweep', 'Calibrate', 'Profile', 'Trace', 'Bin',
  'Mask', 'Stack', 'Archive', 'Reconcile', 'Audit', 'Port', 'Measure', 'Summarise',
]
const TITLE_TAIL = [
  'the residual map', 'tile weights', 'the null suite', 'covariance blocks', 'the release notes', 'mock catalogs',
  'the posterior', 'bandpowers', 'the noise model', 'beam windows', 'the scheduler', 'source counts', 'redshift bins',
  'the depth map', 'shape noise', 'the jackknife', 'the figure set', 'chain convergence', 'the transfer function',
  'the outlier tail', 'the error budget', 'the cache layout', 'response terms', 'the selection function',
]
const PROJECTS = [
  'Meridian', 'Solstice', 'Pelagic', 'Vesper', 'Halcyon', 'Boreal', 'Cascade', 'Lattice', 'Orrery', 'Tessera',
  'Quarry', 'Saltmarsh', 'Lanthorn', 'Fennel', 'Skerry', 'Wick',
]
const HOSTS = ['umber', 'basalt', 'cedar', 'ochre', 'tallow', 'sienna', 'gneiss', 'loess', 'marl']
const AGENTS = ['claude-opus', 'claude-fable', 'agy-neon', 'codex-sol', 'claude-sonnet', 'pi-luna', 'codex-terra']
const SEAS = ['mediterranean', 'temperate', 'savanna', 'nordic'] as const

/** Projects: [fibers, top-level entries, kind]. Shaped like a real loom, sizes invented. */
const SHAPE: ReadonlyArray<readonly [number, number, string]> = [
  [2900, 17, 'project'],
  [2099, 104, 'project'],
  [1750, 72, 'project'],
  [1210, 36, 'project'],
  [675, 8, 'guild'],
  [525, 20, 'project'],
  [305, 18, 'project'],
  [275, 31, 'project'],
  [262, 12, 'project'],
  [211, 6, 'project'],
  [187, 24, 'project'],
  [173, 9, 'project'],
  [9, 7, 'project'],
  [4, 2, 'project'],
  [3, 1, 'project'],
  [1, 0, 'project'],
]

export interface Node {
  id: string
  name: string
  depth: number
  parent: Node | null
  children: Node[]
  mass: number
  citedBy: number
  status: 'open' | 'closed' | 'active'
  decision: boolean
  recent: number
  born: number
  city: CityInput | null
}

/** Children of a node of subtree mass m: about KIDS_C·m^KIDS_BETA, lognormal spread KIDS_SIGMA. */
const KIDS_C = 1.0
const KIDS_BETA = 0.75
const KIDS_SIGMA = 0.6
/** The chance that a child is a directory; directories split their mass by Pareto(SHARE_ALPHA). */
const DIR_P = 0.18
const SHARE_ALPHA = 1.8
/** Citations: Pareto(CITE_ALPHA) − 1, times CITE_SCALE. */
const CITE_ALPHA = 2.2
const CITE_SCALE = 1.2

const DAY = 86_400_000
const NOW = Date.parse('2026-12-01T12:00:00Z')
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

function ulid(time: number, rnd: () => number): string {
  let s = ''
  let t = Math.floor(time)
  for (let i = 0; i < 10; i++) {
    s = CROCKFORD[t % 32] + s
    t = Math.floor(t / 32)
  }
  for (let i = 0; i < 16; i++) s += CROCKFORD[Math.floor(rnd() * 32)]
  return s
}

/** The synthetic store as a tree: one root per project, every fiber a node. */
export function loomTree(rnd = mulberry32(0x5eed10)): Node[] {
  const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(rnd() * xs.length)]
  const pareto = (alpha: number): number => Math.pow(1 - rnd(), -1 / alpha)
  const normal = (): number => Math.sqrt(-2 * Math.log(1 - rnd())) * Math.cos(2 * Math.PI * rnd())
  const used = new Set<string>()
  const slug = (parentId: string): string => {
    for (let i = 0; ; i++) {
      const s = i < 6 ? `${pick(WORDS_A)}-${pick(WORDS_B)}` : `${pick(WORDS_A)}-${pick(WORDS_B)}-${i}`
      if (!used.has(`${parentId}/${s}`)) {
        used.add(`${parentId}/${s}`)
        return s
      }
    }
  }
  const title = (): string => `${pick(TITLE_HEAD)} ${pick(TITLE_TAIL)}`

  // A node of subtree mass `m` has a number of children growing with `m` (a
  // median of 3 over directories, at most 153) sharing its `m - 1` descendants:
  // most children are leaves and a few carry deep subtrees. Depth stops at 10.
  const grow = (node: Node, m: number, breadth?: number): void => {
    node.mass = m
    let rest = m - 1
    if (rest <= 0) return
    let k = breadth ?? Math.round(KIDS_C * Math.pow(m, KIDS_BETA) * Math.exp(KIDS_SIGMA * normal()))
    if (node.depth >= 9) k = rest
    k = Math.min(rest, Math.max(2, Math.min(k, 153)))
    // A child is a directory with probability DIR_P; directories share what the
    // leaves leave, in heavy-tailed parts of at least 2.
    let dirs = 0
    for (let i = 0; i < k; i++) if (rnd() < DIR_P) dirs++
    if (rest > k && !dirs) dirs = 1
    while (dirs && rest - (k - dirs) < 2 * dirs) dirs--
    const pool = rest - (k - dirs)
    const w = Array.from({ length: dirs }, () => pareto(SHARE_ALPHA))
    const W = w.reduce((a, b) => a + b, 0)
    const shares = [...w.map(x => 2 + Math.floor((x / W) * (pool - 2 * dirs))), ...Array<number>(k - dirs).fill(1)]
    let sum = shares.reduce((a, b) => a + b, 0)
    for (let i = 0; sum < rest; i = (i + 1) % Math.max(1, dirs), sum++) shares[i]++
    shares.sort((a, b) => b - a)
    for (const share of shares) {
      const s = slug(node.id)
      const child: Node = {
        id: `${node.id}/${s}`,
        name: share > 1 ? s.replace(/-/g, ' ') : title(),
        depth: node.depth + 1,
        parent: node,
        children: [],
        mass: 1,
        citedBy: 0,
        status: 'open',
        decision: false,
        recent: 0,
        born: 0,
        city: null,
      }
      node.children.push(child)
      grow(child, share)
      rest -= share
    }
  }

  const roots = SHAPE.map(([total, breadth], ci) => {
    const name = PROJECTS[ci]
    const root: Node = {
      id: ci < 4 ? `shared/${name.toLowerCase()}` : name.toLowerCase(),
      name, depth: 0, parent: null, children: [], mass: 1, citedBy: 0, status: 'open',
      decision: false, recent: 0, born: 0, city: null,
    }
    grow(root, total, breadth)
    return root
  })

  // A project has an age and a pulse; its fibers are born over its life, the
  // recent ones more likely open. Citations are heavy-tailed, directories cited
  // more as they grow.
  roots.forEach((root, ci) => {
    const life = 60 + rnd() * 500
    const pulse = rnd()
    walk(root, n => {
      const age = n.depth === 0 ? life : Math.pow(rnd(), 0.7 + pulse) * life
      n.born = NOW - age * DAY
      n.recent = Math.exp(-age / 45)
      n.status = n.children.length ? 'open' : rnd() < 0.42 + 0.4 * (1 - n.recent) ? 'closed' : rnd() < 0.03 ? 'active' : 'open'
      n.decision = !n.children.length && rnd() < 0.06
      const hub = n.children.length ? 1 + 0.6 * Math.log2(n.mass) : 1
      n.citedBy = Math.min(73, Math.floor((pareto(CITE_ALPHA) - 1) * CITE_SCALE * hub * (ci < 4 ? 1.2 : 1)))
    })
  })
  return roots
}

/** A fiber's own ULID, from its birth and its id: fixed without drawing on the shared random stream. */
function uidOf(n: Node): string {
  let h = 2166136261
  for (let i = 0; i < n.id.length; i++) h = Math.imul(h ^ n.id.charCodeAt(i), 16777619)
  return ulid(n.born, mulberry32(h))
}

function walk(n: Node, f: (n: Node) => void): void {
  f(n)
  for (const c of n.children) walk(c, f)
}

export function loomFixture(): TerrainBundle {
  const rnd = mulberry32(0x10a3)
  const pick = <T>(xs: ReadonlyArray<T>): T => xs[Math.floor(rnd() * xs.length)]
  const pareto = (alpha: number): number => Math.pow(1 - rnd(), -1 / alpha)
  const roots = loomTree()
  const all: Node[] = []
  for (const r of roots) walk(r, n => all.push(n))
  const continents: ContinentInput[] = []
  const areas: AreaInput[] = []
  const cities: CityInput[] = []
  const seas: Record<string, MapSeaEntry> = {}

  // Shuttle threads: ~13% of fibers, most of them closed. Orchestrators lead
  // directories; a thread's parent is its nearest thread ancestor.
  const hostOf = new Map<string, string>()
  for (const r of roots) hostOf.set(r.id, pick(HOSTS))
  for (const n of all) {
    if (n.depth === 0) continue
    const dir = n.children.length > 0
    if (rnd() > (dir ? 0.2 : 0.11)) continue
    const fresh = n.recent
    const u = rnd()
    let state: string
    let column: string | undefined
    let turn: string | undefined = 'none'
    let tempered: boolean | undefined
    if (u < 0.004 + 0.02 * fresh) { state = 'ask'; column = 'in_flight'; turn = 'blocked' }
    else if (u < 0.013 + 0.05 * fresh) { state = 'working'; column = 'in_flight'; turn = rnd() < 0.5 ? 'working' : 'idle' }
    else if (u < 0.04 + 0.12 * fresh) { state = 'review'; column = 'awaiting_review' }
    else if (u < 0.058 + 0.12 * fresh) { state = 'draft'; column = 'drafts' }
    else if (u < 0.12 + 0.15 * fresh) { state = 'resting'; column = 'resting' }
    else { state = 'closed'; tempered = rnd() > 0.06; column = tempered ? 'tempered' : 'discarded' }
    let par = n.parent
    while (par && !par.city) par = par.parent
    let root = n
    while (root.parent) root = root.parent
    const area = n.id.split('/').slice(0, root.id.split('/').length + 1).join('/')
    const host = rnd() < 0.7 ? hostOf.get(root.id)! : pick(HOSTS)
    n.city = {
      id: n.id,
      uid: ulid(n.born, rnd),
      name: n.name.length > 3 && n.children.length ? n.name[0].toUpperCase() + n.name.slice(1) : n.name,
      continent: root.id,
      area,
      parent: par?.city?.id ?? null,
      depth: n.depth,
      citedBy: n.citedBy,
      state,
      column,
      turn,
      status: state === 'closed' || state === 'review' ? 'closed' : state === 'working' || state === 'ask' ? 'active' : 'open',
      kind: rnd() < 0.01 ? 'standing' : 'oneshot',
      tempered,
      host,
      origin: host,
      agent: pick(AGENTS),
      channel: root.name.toLowerCase(),
      createdAt: new Date(n.born).toISOString(),
      isOrchestrator: dir && rnd() < 0.25,
      hasTapestry: rnd() < 0.35,
    }
    cities.push(n.city)
  }

  const subtree = (n: Node): Node[] => {
    const out: Node[] = []
    walk(n, x => out.push(x))
    return out
  }
  const maxDepth = (n: Node): number => (n.children.length ? 1 + Math.max(...n.children.map(maxDepth)) : 0)
  const last = (ns: Node[]): string => new Date(Math.max(...ns.map(x => x.born))).toISOString()
  // Modulate emitted recency per depth-1 country (without touching rnd/born/status)
  // so every continent shows realistic dormant-vs-tended contrast like a real loom.
  const countryActivity = (n: Node): number => {
    let cur: Node | null = n
    while (cur && cur.depth > 1) cur = cur.parent
    if (!cur || cur.depth === 0) return n.recent
    let h = 2166136261
    for (let i = 0; i < cur.id.length; i++) h = Math.imul(h ^ cur.id.charCodeAt(i), 16777619)
    const u = ((h ^ (h >>> 16)) >>> 0) / 4294967296
    const target = u < 0.28 ? 0.01 + u * 0.18 : u < 0.65 ? 0.14 + (u - 0.28) * 1.15 : 0.68 + (u - 0.65) * 0.88
    return Math.max(0, Math.min(1, target * 0.82 + n.recent * 0.18))
  }
  const ratio = (ns: Node[]): number => +(ns.reduce((a, x) => a + countryActivity(x), 0) / ns.length).toFixed(3)
  const items = (ns: Node[]): FiberItem[] =>
    [...ns]
      .sort((a, b) => b.citedBy - a.citedBy || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, 24)
      .map(x => ({ id: x.id, name: x.name, status: x.status, citedBy: x.citedBy }))
  const areaOf = (n: Node, continent: string, shared: boolean): AreaInput => {
    const ns = n.depth === 0 ? [n] : subtree(n)
    return {
      id: n.id,
      uid: uidOf(n),
      bornAt: new Date(n.born).toISOString(),
      name: n.depth === 0 ? n.name : n.name[0].toUpperCase() + n.name.slice(1),
      continent,
      mass: ns.length,
      cities: ns.filter(x => x.city).length,
      shared,
      citedBy: ns.reduce((a, x) => a + x.citedBy, 0),
      maxDepth: n.depth === 0 ? 0 : maxDepth(n),
      topLevelBreadth: n.depth === 0 ? 1 : Math.max(1, n.children.length),
      decisionCount: ns.filter(x => x.decision).length,
      recentRatio: ratio(ns),
      lastUpdated: last(ns),
      sampleFibers: ns.slice(0, 8).map(x => x.name.slice(0, 50)),
      fiberItems: items(ns),
    }
  }

  roots.forEach((root, ci) => {
    const ns = subtree(root)
    const shared = ci < 4
    continents.push({
      id: root.id,
      uid: uidOf(root),
      bornAt: new Date(root.born).toISOString(),
      name: root.name,
      kind: SHAPE[ci][2],
      shared,
      stores: [shared ? 'shared' : 'loom'],
      total: ns.length,
      cities: ns.filter(x => x.city).length,
      citedBy: ns.reduce((a, x) => a + x.citedBy, 0),
      maxDepth: maxDepth(root),
      topLevelBreadth: Math.max(1, root.children.length),
      decisionCount: ns.filter(x => x.decision).length,
      recentRatio: ratio(ns),
      lastUpdated: last(ns),
    })
    areas.push(areaOf(root, root.id, shared))
    for (const c of root.children) areas.push(areaOf(c, root.id, shared))
    if (ci < 9) {
      const a = (ci / 9) * Math.PI * 2 + rnd() * 0.4
      const r = 6 + 14 * rnd()
      seas[root.id] = { sea: SEAS[ci % 4], x: Math.round(Math.cos(a) * r), z: Math.round(Math.sin(a) * r) }
    }
  })

  // Links between top-level areas of one project (most) and across projects (a few),
  // and project-to-project weights: heavy-tailed, median ~3.
  const areaLinks: GraphLink[] = []
  const seen = new Set<string>()
  const byCont = new Map<string, AreaInput[]>()
  for (const a of areas) byCont.set(a.continent, [...(byCont.get(a.continent) ?? []), a])
  for (const [, list] of byCont) {
    if (list.length < 2) continue
    const n = Math.round(list.length * 1.1)
    for (let i = 0; i < n; i++) {
      const a = list[Math.floor(Math.pow(rnd(), 1.6) * list.length)]
      const b = list[Math.floor(rnd() * list.length)]
      const k = [a.id, b.id].sort().join('|')
      if (a === b || seen.has(k)) continue
      seen.add(k)
      areaLinks.push({ a: a.id, b: b.id, w: Math.min(90, Math.floor(1 + (pareto(1.1) - 1) * 2.2)) })
    }
  }
  for (let i = 0; i < 13; i++) {
    const a = pick(areas)
    const b = pick(areas)
    if (a.continent === b.continent) continue
    areaLinks.push({ a: a.id, b: b.id, w: 1 + Math.floor(rnd() * 4) })
  }
  const domainLinks: GraphLink[] = []
  for (let i = 0; i < roots.length; i++) {
    for (let j = i + 1; j < roots.length; j++) {
      if (rnd() > 0.5 - 0.02 * (i + j)) continue
      domainLinks.push({ a: roots[i].id, b: roots[j].id, w: Math.floor(1 + (pareto(0.8) - 1) * 4) })
    }
  }

  const origins: TerrainBundle['origins'] = {}
  // Keep `marl` outside origins so the loom harness exercises off-fleet threads alongside fleet hosts.
  for (const h of HOSTS) {
    if (h === 'marl') continue
    origins[h] = { stale: false, fibers: cities.filter(c => c.host === h).length }
  }

  // Emit the full compact `tree` in DFS pre-order and depth >= 2 sibling directory `treeLinks`.
  const tree: TreeRow[] = []
  const idxByNode = new Map<Node, number>()
  const emitTree = (n: Node, parentIdx: number): void => {
    const idx = tree.length
    idxByNode.set(n, idx)
    const isDir = n.children.length > 0
    const seg = parentIdx < 0 ? n.id : n.id.slice(n.id.lastIndexOf('/') + 1)
    const uid = n.city?.uid ?? uidOf(n)
    const recency = Number(countryActivity(n).toFixed(3))
    const untended = !isDir && n.citedBy === 0 && n.status !== 'closed' && recency <= Math.exp(-60 / 21)
    const flags =
      TREE_FLAG_FIBER |
      (n.city ? TREE_FLAG_THREAD : 0) |
      (n.decision ? TREE_FLAG_DECISION : 0) |
      (isDir ? TREE_FLAG_DIRECTORY : 0) |
      (n.city && n.city.tempered !== false ? TREE_FLAG_TEMPERED : 0) |
      (untended ? TREE_FLAG_UNTENDED : 0)
    const bornDay = Math.floor(n.born / DAY)
    const displayName =
      n.depth === 0
        ? n.name
        : isDir && n.name.length > 3
          ? n.name[0].toUpperCase() + n.name.slice(1)
          : n.name
    if (isDir) {
      const sub = subtree(n)
      const subtreeCiters = Math.min(240, Math.round(sub.reduce((acc, x) => acc + x.citedBy, 0) * 0.45) + n.citedBy)
      tree.push([parentIdx, seg, displayName, uid, n.citedBy, n.status, flags, recency, bornDay, subtreeCiters])
    } else {
      tree.push([parentIdx, seg, displayName, uid, n.citedBy, n.status, flags, recency, bornDay])
    }
    for (const c of n.children) emitTree(c, idx)
  }
  for (const r of roots) emitTree(r, -1)

  // Depth >= 2 sibling directory links for link affinity inside countries/counties.
  const treeLinks: TreeLink[] = []
  const linkSeen = new Set<string>()
  const addDeepLinks = (n: Node): void => {
    const dirKids = n.children.filter(c => c.children.length > 0)
    if (n.depth >= 1 && dirKids.length >= 2) {
      const count = Math.round(dirKids.length * 0.9)
      for (let i = 0; i < count; i++) {
        const a = dirKids[Math.floor(rnd() * dirKids.length)]
        const b = dirKids[Math.floor(rnd() * dirKids.length)]
        if (a === b) continue
        const ia = idxByNode.get(a)!
        const ib = idxByNode.get(b)!
        const lo = Math.min(ia, ib)
        const hi = Math.max(ia, ib)
        const lk = `${lo}:${hi}`
        if (linkSeen.has(lk)) continue
        linkSeen.add(lk)
        treeLinks.push([lo, hi, 2 + Math.floor(rnd() * 8)])
      }
    }
    for (const c of n.children) addDeepLinks(c)
  }
  for (const r of roots) addDeepLinks(r)

  return {
    generatedAt: new Date(NOW).toISOString(),
    origins,
    continents,
    areas,
    cities,
    areaLinks,
    domainLinks,
    tree,
    treeLinks,
    mapConfig: { seas, pins: {} },
  }
}
