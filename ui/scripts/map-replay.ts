#!/usr/bin/env node
// 20-week historical replay of a felt store through the pure L3 partition.
//
// Usage:
//   node scripts/map-replay.ts <store-path> [options]
//
// Options:
//   --weeks <n>             Number of trailing weeks to replay (default: 20)
//   --attraction <f>        Sibling link attraction strength
//   --scale <f>             Constant sibling link weight normalizer
//   --relax-steps <n>       Deterministic sibling link relaxation steps
//   --solver-steps <n>      Power-diagram solver iterations
//   --samples <1|7>         Fixed sub-cell sampling count (independent of region size)
//   --lloyd <f>             Lloyd pull strength
//   --only <continent>      Restrict replay to one continent id (e.g. pando/unions)
//   --no-link-check         Skip the single-link churn sweep
//   --png-dir <dir>         Write depth-1 and depth-2 PNGs for --png-continent
//   --png-continent <id>    Continent to render PNGs for (default: pando/unions)

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'
import {
  DEFAULT_PARTITION_OPTIONS,
  L3_RADIUS,
  buildLandDisk,
  continentLandCount,
  hashUid,
  partitionContinent,
  type LandDiskCell,
  type PartitionNode,
  type PartitionOptions,
  type PartitionResult,
  type SiblingLink,
} from '../src/map/partition.ts'

const DAY_MS = 86_400_000
const WEEK_MS = 7 * DAY_MS
const L3_CELL_STEP = Math.sqrt(3) * L3_RADIUS
const ULID_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i

interface RawFiber {
  readonly id: string
  readonly uid: string
  readonly name: string
  readonly born: number
  readonly continent: string
  readonly rawLinks: readonly string[]
}

interface StoreSnapshot {
  readonly fibers: readonly RawFiber[]
  readonly mountPrefixes: ReadonlySet<string>
  readonly latestBorn: number
}

function decodeUlidMs(uid: string): number {
  if (!ULID_RE.test(uid)) return 0
  let n = 0
  const prefix = uid.slice(0, 10).toUpperCase()
  for (let i = 0; i < prefix.length; i++) {
    const idx = ULID_ALPHABET.indexOf(prefix[i])
    if (idx < 0) return 0
    n = n * 32 + idx
  }
  return n
}

function parseIsoMs(val: string | undefined): number {
  if (!val) return 0
  const clean = val.trim().replace(/^["']|["']$/g, '')
  if (!clean || clean.startsWith('0001')) return 0
  const ms = Date.parse(clean)
  return Number.isFinite(ms) ? ms : 0
}

function stripCode(body: string): string {
  return body.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
}

function extractWikilinks(text: string): string[] {
  const out: string[] = []
  const re = /\[\[([^\[\]\n]+)\]\]/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    out.push(m[1])
  }
  return out
}

function normalizeLinkTarget(raw: string): string {
  const noAlias = raw.split('|', 1)[0] ?? ''
  const noAnchor = noAlias.split('#', 1)[0] ?? ''
  return noAnchor
    .trim()
    .replace(/\.md$/i, '')
    .replace(/^\.?\//, '')
}

function canonicalFiberId(relNoExt: string): string {
  const parts = relNoExt.split('/')
  if (parts.length >= 2 && parts[parts.length - 1] === parts[parts.length - 2]) {
    parts.pop()
  }
  return parts.join('/')
}

function continentOf(id: string, mountPrefixes: ReadonlySet<string>): string {
  const parts = id.split('/')
  if (parts.length >= 2 && mountPrefixes.has(parts[0])) {
    return `${parts[0]}/${parts[1]}`
  }
  return parts[0]
}

function expandHome(p: string): string {
  if (p === '~') return process.env.HOME ?? p
  if (p.startsWith('~/')) return path.join(process.env.HOME ?? '', p.slice(2))
  return p
}

function loadStore(inputPath: string): StoreSnapshot {
  const expanded = path.resolve(expandHome(inputPath))
  const feltDir = fs.existsSync(path.join(expanded, '.felt')) ? path.join(expanded, '.felt') : expanded
  if (!fs.existsSync(feltDir)) {
    throw new Error(`Store directory not found: ${feltDir}`)
  }

  const mountPrefixes = new Set<string>()
  const visitedDirs = new Set<string>()
  const fibers: RawFiber[] = []
  let latestBorn = 0

  const walk = (dir: string, relPrefix: string, depth: number): void => {
    let real: string
    try {
      real = fs.realpathSync(dir)
    } catch {
      return
    }
    if (visitedDirs.has(real)) return
    visitedDirs.add(real)

    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = path.join(dir, ent.name)
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
      let st: fs.Stats
      try {
        st = fs.statSync(full)
      } catch {
        continue
      }
      if (depth === 0 && ent.isSymbolicLink() && st.isDirectory()) {
        mountPrefixes.add(ent.name)
      }
      if (st.isDirectory()) {
        walk(full, rel, depth + 1)
      } else if (ent.name.endsWith('.md')) {
        let text: string
        try {
          text = fs.readFileSync(full, 'utf8')
        } catch {
          continue
        }
        const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)
        if (!fmMatch) continue
        const fm = fmMatch[1]
        const idMatch = fm.match(/^id:\s*(.+)$/im)
        if (!idMatch) continue
        const uid = idMatch[1].trim().replace(/^["']|["']$/g, '')
        if (!uid) continue

        const nameMatch = fm.match(/^name:\s*(.+)$/im)
        const createdMatch = fm.match(/^created-at:\s*(.+)$/im)
        const updatedMatch = fm.match(/^updated-at:\s*(.+)$/im)

        const createdMs = parseIsoMs(createdMatch?.[1])
        const ulidMs = decodeUlidMs(uid)
        const updatedMs = parseIsoMs(updatedMatch?.[1])
        const born = createdMs || ulidMs || updatedMs || Math.floor(st.mtimeMs)
        if (born > latestBorn && born <= Date.now() + DAY_MS) latestBorn = born

        const fiberId = canonicalFiberId(rel.slice(0, -3))
        const body = stripCode(text.slice(fmMatch[0].length))
        const rawLinks = extractWikilinks(body)

        fibers.push({
          id: fiberId,
          uid,
          name: (nameMatch?.[1] ?? fiberId.split('/').at(-1) ?? fiberId).trim().replace(/^["']|["']$/g, ''),
          born,
          continent: '',
          rawLinks,
        })
      }
    }
  }

  walk(feltDir, '', 0)

  const finalized = fibers.map((f) => ({
    ...f,
    continent: continentOf(f.id, mountPrefixes),
  }))

  return { fibers: finalized, mountPrefixes, latestBorn: latestBorn || Date.now() }
}

interface ContinentTree {
  readonly continentId: string
  readonly rootUid: string
  readonly mass: number
  readonly nodes: readonly PartitionNode[]
  readonly links: readonly SiblingLink[]
}

function buildContinentTreesAt(
  snapshot: StoreSnapshot,
  cutoffMs: number,
  onlyContinent?: string,
): Map<string, ContinentTree> {
  const fiberById = new Map<string, RawFiber>()
  for (const f of snapshot.fibers) fiberById.set(f.id, f)

  // Active fibers at cutoffMs.
  const active: RawFiber[] = []
  const activeIds = new Set<string>()
  const slugToIds = new Map<string, string[]>()

  for (const f of snapshot.fibers) {
    if (f.born > cutoffMs) continue
    active.push(f)
    activeIds.add(f.id)
    const slug = f.id.split('/').at(-1) ?? f.id
    let arr = slugToIds.get(slug)
    if (!arr) {
      arr = []
      slugToIds.set(slug, arr)
    }
    arr.push(f.id)
  }

  // Group active fibers by continent.
  const byCont = new Map<string, RawFiber[]>()
  for (const f of active) {
    if (onlyContinent && f.continent !== onlyContinent) continue
    let arr = byCont.get(f.continent)
    if (!arr) {
      arr = []
      byCont.set(f.continent, arr)
    }
    arr.push(f)
  }

  const resolveLink = (raw: string, sourceId: string): string | null => {
    const t = normalizeLinkTarget(raw)
    if (!t || t.includes('..')) return null
    if (activeIds.has(t)) return t
    const first = sourceId.split('/', 1)[0]
    if (snapshot.mountPrefixes.has(first)) {
      const m = `${first}/${t}`
      if (activeIds.has(m)) return m
    }
    for (const mp of snapshot.mountPrefixes) {
      const m = `${mp}/${t}`
      if (activeIds.has(m)) return m
    }
    const matches = slugToIds.get(t)
    if (matches && matches.length === 1) return matches[0]
    return null
  }

  const mountArr = Array.from(snapshot.mountPrefixes)
  void mountArr

  const result = new Map<string, ContinentTree>()

  for (const [contId, contFibers] of byCont) {
    if (contFibers.length < 5) continue // Skip tiny 1-4 fiber shoals in continent table
    const contDepth = contId.split('/').length

    // Materialize every node (fiber + intermediate ancestor directory) in this continent.
    const childrenMap = new Map<string, Set<string>>()
    const minDescBorn = new Map<string, number>()
    const allNodes = new Set<string>([contId])

    const ensurePath = (id: string, born: number): void => {
      const parts = id.split('/')
      let prev = contId
      const prevMin = minDescBorn.get(contId)
      if (prevMin === undefined || born < prevMin) minDescBorn.set(contId, born)
      for (let k = contDepth + 1; k <= parts.length; k++) {
        const cur = parts.slice(0, k).join('/')
        allNodes.add(cur)
        let ch = childrenMap.get(prev)
        if (!ch) {
          ch = new Set()
          childrenMap.set(prev, ch)
        }
        ch.add(cur)
        const curMin = minDescBorn.get(cur)
        if (curMin === undefined || born < curMin) minDescBorn.set(cur, born)
        prev = cur
      }
    }

    for (const f of contFibers) {
      ensurePath(f.id, f.born)
    }

    // Compute subtree masses: every materialized node with an active fiber counts as 1 + sum(children).
    const massMap = new Map<string, number>()
    const calcMass = (id: string): number => {
      const cached = massMap.get(id)
      if (cached !== undefined) return cached
      let m = activeIds.has(id) ? 1 : 0
      const ch = childrenMap.get(id)
      if (ch) {
        for (const c of ch) m += calcMass(c)
      }
      if (m === 0) m = 1
      massMap.set(id, m)
      return m
    }
    calcMass(contId)

    // Build PartitionNode list (directories + root; leaf fibers fold naturally into parent's seat via mass).
    const nodes: PartitionNode[] = []
    for (const id of allNodes) {
      const isRoot = id === contId
      const hasKids = (childrenMap.get(id)?.size ?? 0) > 0
      if (!isRoot && !hasKids) continue // Pure leaf fiber: counted in parent's mass/seat
      const meta = fiberById.get(id)
      const uid = meta?.uid ?? id
      // Keep the directory fiber's own born timestamp when known so its birth order never jumps.
      const born = meta ? meta.born : (minDescBorn.get(id) ?? cutoffMs)
      const parent = isRoot ? null : id.slice(0, id.lastIndexOf('/'))
      nodes.push({
        id,
        uid,
        mass: massMap.get(id) ?? 1,
        born,
        parent,
        isDirectory: true,
      })
    }

    // Aggregate non-lineal wikilinks between fibers in this continent up to sibling directories at their LCA.
    const linkMap = new Map<string, number>()
    const seenFiberPair = new Set<string>()
    for (const f of contFibers) {
      if (f.rawLinks.length === 0) continue
      for (const raw of f.rawLinks) {
        const target = resolveLink(raw, f.id)
        if (!target || target === f.id) continue
        if (continentOf(target, snapshot.mountPrefixes) !== contId) continue
        // Lineal links (ancestor <-> descendant) do not count.
        if (target.startsWith(`${f.id}/`) || f.id.startsWith(`${target}/`)) continue

        const dirPair = `${f.id}\0${target}`
        if (seenFiberPair.has(dirPair)) continue
        seenFiberPair.add(dirPair)

        const pA = f.id.split('/')
        const pB = target.split('/')
        let lcaLen = contDepth
        const maxLen = Math.min(pA.length, pB.length)
        while (lcaLen < maxLen && pA[lcaLen] === pB[lcaLen]) lcaLen++
        if (lcaLen >= pA.length || lcaLen >= pB.length) continue

        const sibA = pA.slice(0, lcaLen + 1).join('/')
        const sibB = pB.slice(0, lcaLen + 1).join('/')
        if (sibA === sibB) continue
        // Only count links between directories (both have children in this tree).
        if ((childrenMap.get(sibA)?.size ?? 0) === 0 || (childrenMap.get(sibB)?.size ?? 0) === 0) continue

        const key = sibA < sibB ? `${sibA}\0${sibB}` : `${sibB}\0${sibA}`
        linkMap.set(key, (linkMap.get(key) ?? 0) + 1)
      }
    }

    const links: SiblingLink[] = []
    for (const [k, weight] of linkMap) {
      const [a, b] = k.split('\0')
      links.push({ a, b, weight })
    }

    const rootMeta = fiberById.get(contId)
    result.set(contId, {
      continentId: contId,
      rootUid: rootMeta?.uid ?? contId,
      mass: massMap.get(contId) ?? contFibers.length,
      nodes,
      links,
    })
  }

  return result
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))
  return sorted[idx]
}

function regionOverlapMetrics(
  a: readonly number[],
  b: readonly number[],
): { iou: number; overlap: number; inter: number } {
  const setA = new Set(a)
  let inter = 0
  for (const x of b) if (setA.has(x)) inter++
  const union = setA.size + b.length - inter
  const minArea = Math.min(setA.size, b.length)
  return {
    inter,
    iou: union === 0 ? 1 : inter / union,
    overlap: minArea === 0 ? 1 : inter / minArea,
  }
}

interface RegionEvent {
  readonly id: string
  readonly depth: number
  readonly oldMass: number
  readonly newMass: number
  readonly oldArea: number
  readonly newArea: number
  readonly disp: number
  readonly overlap: number
  readonly iou: number
}

interface PairMetrics {
  readonly sharedCells: number
  readonly d1Changed: number
  readonly deepChanged: number
  readonly absDisps: number[]
  readonly alignedDisps: number[]
  readonly worstIoUD1: number
  readonly worstIoUAll: number
  readonly worstOvD1: number
  readonly worstOvAll: number
  readonly zeroOvCount: number
  readonly unchangedZeroOvCount: number
  readonly vanishedCount: number
  readonly worstMover: RegionEvent | null
  readonly worstOvRegion: RegionEvent | null
  readonly worstUnchangedOvRegion: RegionEvent | null
}

function compareContinentWeeks(
  before: PartitionResult,
  after: PartitionResult,
  beforeNodes: readonly PartitionNode[],
  afterNodes: readonly PartitionNode[],
  sharedCells: number,
): PairMetrics {
  const bD1 = before.ownersByDepth[1] ?? before.deepestOwner
  const aD1 = after.ownersByDepth[1] ?? after.deepestOwner
  let d1Changed = 0
  let deepChanged = 0
  for (let i = 0; i < sharedCells; i++) {
    if (bD1[i] !== aD1[i]) d1Changed++
    if (before.deepestOwner[i] !== after.deepestOwner[i]) deepChanged++
  }

  const beforeMass = new Map<string, number>()
  for (const n of beforeNodes) beforeMass.set(n.id, n.mass)
  const afterMass = new Map<string, number>()
  for (const n of afterNodes) afterMass.set(n.id, n.mass)

  const matched: {
    id: string
    ax: number
    az: number
    bx: number
    bz: number
    depth: number
    oldMass: number
    newMass: number
    oldArea: number
    newArea: number
    iou: number
    overlap: number
    big: boolean
  }[] = []
  let vanishedCount = 0

  for (const [id, regA] of before.regions) {
    if (regA.depth === 0) continue
    const regB = after.regions.get(id)
    if (!regB) {
      if (afterMass.has(id)) vanishedCount++
      continue
    }
    const big = regA.cells.length >= 8 && regB.cells.length >= 8
    const ov = regionOverlapMetrics(regA.cells, regB.cells)
    matched.push({
      id,
      ax: regA.centroid.x,
      az: regA.centroid.z,
      bx: regB.centroid.x,
      bz: regB.centroid.z,
      depth: regA.depth,
      oldMass: beforeMass.get(id) ?? 0,
      newMass: afterMass.get(id) ?? 0,
      oldArea: regA.cells.length,
      newArea: regB.cells.length,
      iou: ov.iou,
      overlap: ov.overlap,
      big,
    })
  }

  const absDisps: number[] = []
  const alignedDisps: number[] = []
  let worstIoUD1 = 1
  let worstIoUAll = 1
  let worstOvD1 = 1
  let worstOvAll = 1
  let zeroOvCount = 0
  let unchangedZeroOvCount = 0
  let worstMover: RegionEvent | null = null
  let worstOvRegion: RegionEvent | null = null
  let worstUnchangedOvRegion: RegionEvent | null = null

  if (matched.length > 0) {
    let meanAx = 0
    let meanAz = 0
    let meanBx = 0
    let meanBz = 0
    for (const m of matched) {
      meanAx += m.ax
      meanAz += m.az
      meanBx += m.bx
      meanBz += m.bz
    }
    meanAx /= matched.length
    meanAz /= matched.length
    meanBx /= matched.length
    meanBz /= matched.length

    let dot = 0
    let normA = 0
    for (const m of matched) {
      const dax = m.ax - meanAx
      const daz = m.az - meanAz
      const dbx = m.bx - meanBx
      const dbz = m.bz - meanBz
      dot += dax * dbx + daz * dbz
      normA += dax * dax + daz * daz
    }
    const scale = normA > 1e-9 ? Math.max(0.5, Math.min(2.0, dot / normA)) : 1

    for (const m of matched) {
      const absD = Math.hypot(m.bx - m.ax, m.bz - m.az) / L3_CELL_STEP
      absDisps.push(absD)
      const px = meanBx + scale * (m.ax - meanAx)
      const pz = meanBz + scale * (m.az - meanAz)
      alignedDisps.push(Math.hypot(m.bx - px, m.bz - pz) / L3_CELL_STEP)

      const ev: RegionEvent = {
        id: m.id,
        depth: m.depth,
        oldMass: m.oldMass,
        newMass: m.newMass,
        oldArea: m.oldArea,
        newArea: m.newArea,
        disp: absD,
        overlap: m.overlap,
        iou: m.iou,
      }
      if (!worstMover || absD > worstMover.disp) worstMover = ev

      if (m.big) {
        if (m.iou < worstIoUAll) worstIoUAll = m.iou
        if (m.depth === 1 && m.iou < worstIoUD1) worstIoUD1 = m.iou
        if (m.overlap < worstOvAll) worstOvAll = m.overlap
        if (m.depth === 1 && m.overlap < worstOvD1) worstOvD1 = m.overlap
        if (m.overlap === 0) {
          zeroOvCount++
          if (m.oldMass === m.newMass) unchangedZeroOvCount++
        }
        if (!worstOvRegion || m.overlap < worstOvRegion.overlap || (m.overlap === worstOvRegion.overlap && absD > worstOvRegion.disp)) {
          worstOvRegion = ev
        }
        if (
          m.oldMass === m.newMass &&
          (!worstUnchangedOvRegion ||
            m.overlap < worstUnchangedOvRegion.overlap ||
            (m.overlap === worstUnchangedOvRegion.overlap && absD > worstUnchangedOvRegion.disp))
        ) {
          worstUnchangedOvRegion = ev
        }
      }
    }
  }

  return {
    sharedCells,
    d1Changed,
    deepChanged,
    absDisps,
    alignedDisps,
    worstIoUD1,
    worstIoUAll,
    worstOvD1,
    worstOvAll,
    zeroOvCount,
    unchangedZeroOvCount,
    vanishedCount,
    worstMover,
    worstOvRegion,
    worstUnchangedOvRegion,
  }
}

// ── Minimal self-contained PNG renderer (zero external deps) ──

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const dv = new DataView(out.buffer)
  dv.setUint32(0, data.length, false)
  out[4] = type.charCodeAt(0)
  out[5] = type.charCodeAt(1)
  out[6] = type.charCodeAt(2)
  out[7] = type.charCodeAt(3)
  out.set(data, 8)
  dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)), false)
  return out
}

function encodePng(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const stride = width * 4
  const raw = new Uint8Array((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0 // Filter: None
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1)
  }
  const ihdr = new Uint8Array(13)
  const idv = new DataView(ihdr.buffer)
  idv.setUint32(0, width, false)
  idv.setUint32(4, height, false)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  const compressed = zlib.deflateSync(raw, { level: 6 })
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const c1 = pngChunk('IHDR', ihdr)
  const c2 = pngChunk('IDAT', compressed)
  const c3 = pngChunk('IEND', new Uint8Array(0))
  const out = new Uint8Array(sig.length + c1.length + c2.length + c3.length)
  let off = 0
  for (const part of [sig, c1, c2, c3]) {
    out.set(part, off)
    off += part.length
  }
  return out
}

// 5x7 uppercase/lowercase bitmap font for crisp region labels on PNG output.
const FONT_5X7: Record<string, readonly string[]> = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  G: ['01111', '10000', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10001', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  W: ['10001', '10001', '10001', '10001', '10101', '11011', '10001'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  '0': ['01110', '10011', '10101', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['01110', '10000', '11110', '10001', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00001', '01110'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  '_': ['00000', '00000', '00000', '00000', '00000', '00000', '11111'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  ',': ['00000', '00000', '00000', '00000', '00110', '00100', '01000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  ':': ['00000', '01100', '01100', '00000', '01100', '01100', '00000'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '(': ['00010', '00100', '01000', '01000', '01000', '00100', '00010'],
  ')': ['01000', '00100', '00010', '00010', '00010', '00100', '01000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
}

// Cartographic political-map palette (muted natural hues so borders and labels read cleanly).
const COUNTRY_PALETTE: readonly (readonly [number, number, number])[] = [
  [148, 186, 134],
  [214, 188, 128],
  [158, 184, 206],
  [208, 152, 140],
  [178, 160, 198],
  [134, 178, 166],
  [218, 174, 132],
  [168, 194, 146],
  [196, 156, 172],
  [146, 166, 204],
  [192, 184, 132],
  [154, 190, 186],
  [212, 164, 154],
  [174, 186, 160],
  [184, 166, 146],
  [142, 174, 146],
]

function renderPartitionPng(
  outPath: string,
  land: readonly LandDiskCell[],
  res: PartitionResult,
  mode: 'depth1' | 'depth2',
  title: string,
): void {
  const size = 1400
  const pad = 70
  const rgba = new Uint8Array(size * size * 4)

  // Sea background (#dde8ee).
  for (let i = 0; i < size * size; i++) {
    rgba[i * 4] = 221
    rgba[i * 4 + 1] = 232
    rgba[i * 4 + 2] = 238
    rgba[i * 4 + 3] = 255
  }

  let minX = Infinity
  let maxX = -Infinity
  let minZ = Infinity
  let maxZ = -Infinity
  for (const c of land) {
    if (c.x < minX) minX = c.x
    if (c.x > maxX) maxX = c.x
    if (c.z < minZ) minZ = c.z
    if (c.z > maxZ) maxZ = c.z
  }
  const span = Math.max(maxX - minX, maxZ - minZ) + 2 * L3_RADIUS
  const scale = (size - 2 * pad) / span
  const cxW = (minX + maxX) / 2
  const czW = (minZ + maxZ) / 2
  const toPx = (x: number, z: number): [number, number] => [
    size / 2 + (x - cxW) * scale,
    size / 2 + (z - czW) * scale,
  ]

  const setPixel = (x: number, y: number, r: number, g: number, b: number, a = 1): void => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    const i = (y * size + x) * 4
    if (a >= 0.999) {
      rgba[i] = r
      rgba[i + 1] = g
      rgba[i + 2] = b
    } else {
      rgba[i] = Math.round(rgba[i] * (1 - a) + r * a)
      rgba[i + 1] = Math.round(rgba[i + 1] * (1 - a) + g * a)
      rgba[i + 2] = Math.round(rgba[i + 2] * (1 - a) + b * a)
    }
  }

  const drawSegment = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    thickness: number,
    r: number,
    g: number,
    b: number,
    a = 1,
  ): void => {
    const dx = x1 - x0
    const dy = y1 - y0
    const len = Math.hypot(dx, dy)
    const steps = Math.max(1, Math.ceil(len * 1.5))
    const rad = Math.max(0, Math.floor(thickness / 2))
    for (let s = 0; s <= steps; s++) {
      const px = Math.round(x0 + (dx * s) / steps)
      const py = Math.round(y0 + (dy * s) / steps)
      for (let oy = -rad; oy <= rad; oy++) {
        for (let ox = -rad; ox <= rad; ox++) {
          if (ox * ox + oy * oy <= (thickness * 0.55) ** 2 + 0.25) {
            setPixel(px + ox, py + oy, r, g, b, a)
          }
        }
      }
    }
  }

  const drawText = (
    text: string,
    cxPx: number,
    cyPx: number,
    pxScale: number,
    r: number,
    g: number,
    b: number,
    halo = true,
  ): void => {
    const clean = text.toUpperCase()
    const charW = 6 * pxScale
    const totalW = clean.length * charW - pxScale
    const startX = Math.round(cxPx - totalW / 2)
    const startY = Math.round(cyPx - (7 * pxScale) / 2)

    const stampChar = (ch: string, ox: number, oy: number, cr: number, cg: number, cb: number, alpha: number): void => {
      const glyph = FONT_5X7[ch] ?? FONT_5X7[' ']
      for (let row = 0; row < 7; row++) {
        for (let col = 0; col < 5; col++) {
          if (glyph[row][col] !== '1') continue
          for (let sy = 0; sy < pxScale; sy++) {
            for (let sx = 0; sx < pxScale; sx++) {
              setPixel(ox + col * pxScale + sx, oy + row * pxScale + sy, cr, cg, cb, alpha)
            }
          }
        }
      }
    }

    if (halo) {
      for (let i = 0; i < clean.length; i++) {
        const x = startX + i * charW
        for (const [hx, hy] of [
          [-1, 0],
          [1, 0],
          [0, -1],
          [0, 1],
          [-1, -1],
          [1, 1],
          [-1, 1],
          [1, -1],
        ]) {
          stampChar(clean[i], x + hx, startY + hy, 252, 250, 245, 0.85)
        }
      }
    }
    for (let i = 0; i < clean.length; i++) {
      stampChar(clean[i], startX + i * charW, startY, r, g, b, 1)
    }
  }

  const d1Owners = res.ownersByDepth[1] ?? res.deepestOwner
  const d2Owners = res.ownersByDepth[2] ?? d1Owners

  const colorForCell = (cellIdx: number): [number, number, number] => {
    const c1 = d1Owners[cellIdx]
    if (c1 === res.rootId) return [235, 229, 212] // Continent seat: warm parchment
    const reg1 = res.regions.get(c1)
    const base = COUNTRY_PALETTE[Math.floor(hashUid(`col:${reg1?.uid ?? c1}`) * COUNTRY_PALETTE.length)]
    if (mode === 'depth1') return [base[0], base[1], base[2]]
    const c2 = d2Owners[cellIdx]
    if (c2 === c1) return [Math.min(255, base[0] + 16), Math.min(255, base[1] + 16), Math.min(255, base[2] + 14)]
    const reg2 = res.regions.get(c2)
    // Shift lightness/hue subtly per county uid within the country's family color.
    const h = hashUid(`var:${reg2?.uid ?? c2}`)
    const delta = Math.round((h - 0.5) * 44)
    const h2 = hashUid(`var2:${reg2?.uid ?? c2}`)
    const shiftB = Math.round((h2 - 0.5) * 26)
    return [
      Math.max(40, Math.min(245, base[0] + delta)),
      Math.max(40, Math.min(245, base[1] + Math.round(delta * 0.7))),
      Math.max(40, Math.min(245, base[2] + shiftB)),
    ]
  }

  // Fill every L3 hex cell by point-in-hex test over its pixel bounding box.
  const hexRpx = L3_RADIUS * scale
  const halfW = (Math.sqrt(3) / 2) * hexRpx
  for (let i = 0; i < land.length; i++) {
    const [cx, cy] = toPx(land[i].x, land[i].z)
    const [r, g, b] = colorForCell(i)
    const x0 = Math.max(0, Math.floor(cx - halfW - 1))
    const x1 = Math.min(size - 1, Math.ceil(cx + halfW + 1))
    const y0 = Math.max(0, Math.floor(cy - hexRpx - 1))
    const y1 = Math.min(size - 1, Math.ceil(cy + hexRpx + 1))
    for (let y = y0; y <= y1; y++) {
      const dy = Math.abs(y - cy)
      if (dy > hexRpx) continue
      for (let x = x0; x <= x1; x++) {
        const dx = Math.abs(x - cx)
        // Pointy-top hex interior: dx <= halfW and (sqrt(3)/2)*dy + 0.5*dx <= halfW (scaled by 1.02 to avoid seams).
        if (dx <= halfW * 1.03 && dy * 0.8660254 + dx * 0.5 <= halfW * 1.03) {
          setPixel(x, y, r, g, b, 1)
        }
      }
    }
  }

  // Draw borders: county borders (depth 2) first, then country borders (depth 1), then coastline.
  const hexByCoord = new Map<string, number>()
  for (let i = 0; i < land.length; i++) hexByCoord.set(`${land[i].q},${land[i].r}`, i)

  const dirs: readonly (readonly [number, number])[] = [
    [1, 0],
    [0, 1],
    [-1, 1],
    [-1, 0],
    [0, -1],
    [1, -1],
  ]

  const borderSeg = (a: LandDiskCell, nq: number, nr: number): [number, number, number, number] => {
    const bx = Math.sqrt(3) * L3_RADIUS * (nq + nr / 2)
    const bz = 1.5 * L3_RADIUS * nr
    const mx = (a.x + bx) / 2
    const mz = (a.z + bz) / 2
    const vx = -(bz - a.z)
    const vz = bx - a.x
    const len = Math.hypot(vx, vz) || 1
    const half = L3_RADIUS * 0.57735027
    const [x0, y0] = toPx(mx + (vx / len) * half, mz + (vz / len) * half)
    const [x1, y1] = toPx(mx - (vx / len) * half, mz - (vz / len) * half)
    return [x0, y0, x1, y1]
  }

  if (mode === 'depth2') {
    // Draw faint depth-3+ estate borders first, then crisper depth-2 county borders.
    for (let i = 0; i < land.length; i++) {
      const c = land[i]
      for (const [dq, dr] of dirs) {
        const nb = hexByCoord.get(`${c.q + dq},${c.r + dr}`)
        if (nb === undefined || nb <= i) continue
        if (d1Owners[i] !== d1Owners[nb]) continue
        if (d2Owners[i] !== d2Owners[nb]) {
          const [x0, y0, x1, y1] = borderSeg(c, c.q + dq, c.r + dr)
          drawSegment(x0, y0, x1, y1, 1.5, 30, 30, 34, 0.65)
        } else if (res.deepestOwner[i] !== res.deepestOwner[nb]) {
          const [x0, y0, x1, y1] = borderSeg(c, c.q + dq, c.r + dr)
          drawSegment(x0, y0, x1, y1, 1.0, 45, 45, 50, 0.32)
        }
      }
    }
  }

  for (let i = 0; i < land.length; i++) {
    const c = land[i]
    for (const [dq, dr] of dirs) {
      const nq = c.q + dq
      const nr = c.r + dr
      const nb = hexByCoord.get(`${nq},${nr}`)
      if (nb === undefined) {
        const [x0, y0, x1, y1] = borderSeg(c, nq, nr)
        drawSegment(x0, y0, x1, y1, 2.2, 65, 92, 110, 0.9)
      } else if (nb > i && d1Owners[i] !== d1Owners[nb]) {
        const [x0, y0, x1, y1] = borderSeg(c, nq, nr)
        drawSegment(x0, y0, x1, y1, 2.6, 25, 25, 28, 0.92)
      }
    }
  }

  // Label largest countries (and in depth2 mode, largest counties too) with simple collision avoidance.
  const placedBoxes: { x0: number; y0: number; x1: number; y1: number }[] = []
  const tryPlaceLabel = (label: string, wx: number, wz: number, pxScale: number, r: number, g: number, b: number): void => {
    const [cx, cy] = toPx(wx, wz)
    const w = label.length * 6 * pxScale + 6
    const h = 7 * pxScale + 6
    const box = { x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 }
    for (const p of placedBoxes) {
      if (box.x0 < p.x1 && box.x1 > p.x0 && box.y0 < p.y1 && box.y1 > p.y0) return
    }
    placedBoxes.push(box)
    drawText(label, cx, cy, pxScale, r, g, b, true)
  }

  const d1Regions = Array.from(res.regions.values())
    .filter((r) => r.depth === 1)
    .sort((a, b) => b.cells.length - a.cells.length)

  for (const reg of d1Regions) {
    if (reg.cells.length < 14) continue
    const slug = (reg.id.split('/').at(-1) ?? reg.id).slice(0, 18)
    tryPlaceLabel(slug, reg.centroid.x, reg.centroid.z, reg.cells.length >= 60 ? 2 : 1, 20, 20, 24)
  }

  if (mode === 'depth2') {
    const d2Regions = Array.from(res.regions.values())
      .filter((r) => r.depth === 2)
      .sort((a, b) => b.cells.length - a.cells.length)
    for (const reg of d2Regions) {
      if (reg.cells.length < 16) continue
      const slug = (reg.id.split('/').at(-1) ?? reg.id).slice(0, 16)
      tryPlaceLabel(slug, reg.centroid.x, reg.centroid.z, 1, 60, 50, 45)
    }
  }

  drawText(title, size / 2, 26, 2, 20, 30, 40, true)

  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, encodePng(size, size, rgba))
}

// ── CLI & Replay runner ──

interface CliArgs {
  storePath: string
  weeks: number
  only?: string
  linkCheck: boolean
  pngDir?: string
  pngContinent: string
  opts: PartitionOptions
}

function parseArgs(argv: readonly string[]): CliArgs {
  let storePath = ''
  let weeks = 20
  let only: string | undefined
  let linkCheck = true
  let pngDir: string | undefined
  let pngContinent = 'pando/unions'
  let linkAttraction: number | undefined
  let linkWeightScale: number | undefined
  let linkRelaxSteps: number | undefined
  let solverSteps: number | undefined
  let samplesPerCell: 1 | 7 | undefined
  let lloydStrength: number | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--weeks') weeks = Number(argv[++i])
    else if (a === '--attraction') linkAttraction = Number(argv[++i])
    else if (a === '--scale') linkWeightScale = Number(argv[++i])
    else if (a === '--relax-steps') linkRelaxSteps = Number(argv[++i])
    else if (a === '--solver-steps') solverSteps = Number(argv[++i])
    else if (a === '--samples') {
      samplesPerCell = Number(argv[++i]) === 7 ? 7 : 1
    } else if (a === '--lloyd') lloydStrength = Number(argv[++i])
    else if (a === '--only') only = argv[++i]
    else if (a === '--no-link-check') linkCheck = false
    else if (a === '--png-dir') pngDir = argv[++i]
    else if (a === '--png-continent') pngContinent = argv[++i]
    else if (!a.startsWith('-')) storePath = a
  }

  if (!storePath) {
    throw new Error('Usage: node scripts/map-replay.ts <store-path> [options]')
  }

  return {
    storePath,
    weeks,
    only,
    linkCheck,
    pngDir,
    pngContinent,
    opts: {
      ...(linkAttraction !== undefined ? { linkAttraction } : {}),
      ...(linkWeightScale !== undefined ? { linkWeightScale } : {}),
      ...(linkRelaxSteps !== undefined ? { linkRelaxSteps } : {}),
      ...(solverSteps !== undefined ? { solverSteps } : {}),
      ...(samplesPerCell !== undefined ? { samplesPerCell } : {}),
      ...(lloydStrength !== undefined ? { lloydStrength } : {}),
    },
  }
}

function fmtPct(x: number): string {
  return `${(x * 100).toFixed(2)}%`.padStart(7)
}

function fmtNum(x: number, w = 5): string {
  return x.toFixed(2).padStart(w)
}

function main(): void {
  const args = parseArgs(process.argv.slice(2))
  const effOpts = { ...DEFAULT_PARTITION_OPTIONS, ...args.opts }

  const tLoad = performance.now()
  const snapshot = loadStore(args.storePath)
  const loadMs = performance.now() - tLoad

  console.log(
    `Loaded ${snapshot.fibers.length} fibers (${snapshot.mountPrefixes.size} mounted sub-stores) in ${loadMs.toFixed(0)} ms`,
  )
  console.log(
    `Settings: attraction=${effOpts.linkAttraction} scale=${effOpts.linkWeightScale} relaxSteps=${effOpts.linkRelaxSteps} solverSteps=${effOpts.solverSteps} samples=${effOpts.samplesPerCell} lloyd=${effOpts.lloydStrength}`,
  )
  console.log('')

  const endMs = snapshot.latestBorn
  const weekCutoffs: number[] = []
  for (let w = args.weeks - 1; w >= 0; w--) {
    weekCutoffs.push(endMs - w * WEEK_MS)
  }

  // Cache land disks per continent (prefix-monotonic, so we build once at max needed size or per size).
  const maxLandSize = new Map<string, number>()
  const rootUidByCont = new Map<string, string>()
  const lastTrees = buildContinentTreesAt(snapshot, weekCutoffs[weekCutoffs.length - 1], args.only)
  for (const [cid, tree] of lastTrees) {
    maxLandSize.set(cid, continentLandCount(tree.mass))
    rootUidByCont.set(cid, tree.rootUid)
  }

  console.log(
    'Week  Date         Fibers  Conts  D1Churn  DeepCh   AbsCen(p50/p95/max)   AlnCen(p50/p95/max)   Ov(d1/all)   IoU(d1/all)  0Ov/Unch  Van  PartMs  MaxMs',
  )
  console.log(
    '----  ----------  -------  -----  -------  -------  --------------------  --------------------  -----------  -----------  --------  ---  ------  -----',
  )

  let prevResults = new Map<string, { res: PartitionResult; nodes: readonly PartitionNode[]; cells: number }>()
  let lastWeekResults = new Map<string, { res: PartitionResult; land: LandDiskCell[]; tree: ContinentTree; ms: number }>()

  const allWeekD1Churns: number[] = []
  const allWeekDeepChurns: number[] = []
  const allWeekAlnP95: number[] = []
  const allWeekMaxDisp: number[] = []
  const allWeekOvD1: number[] = []
  const allWeekOvAll: number[] = []
  const allWeekIoUD1: number[] = []
  const allWeekIoUAll: number[] = []
  let totalZeroOv = 0
  let totalUnchangedZeroOv = 0
  let totalVanished = 0
  let globalWorstMover: { week: string; ev: RegionEvent } | null = null
  let globalWorstUnchangedOv: { week: string; ev: RegionEvent } | null = null

  for (let wIdx = 0; wIdx < weekCutoffs.length; wIdx++) {
    const cutoff = weekCutoffs[wIdx]
    const dateStr = new Date(cutoff).toISOString().slice(0, 10)
    const weekLabel = `W${String(wIdx + 1).padStart(2, '0')}`
    const trees = wIdx === weekCutoffs.length - 1 ? lastTrees : buildContinentTreesAt(snapshot, cutoff, args.only)

    const curResults = new Map<string, { res: PartitionResult; nodes: readonly PartitionNode[]; cells: number }>()
    let totalFibers = 0
    let totalPartMs = 0
    let maxContMs = 0

    let sumShared = 0
    let sumD1Changed = 0
    let sumDeepChanged = 0
    const absDisps: number[] = []
    const alnDisps: number[] = []
    let worstIoUD1 = 1
    let worstIoUAll = 1
    let worstOvD1 = 1
    let worstOvAll = 1
    let weekZeroOv = 0
    let weekUnchangedZeroOv = 0
    let weekVanished = 0

    const isLast = wIdx === weekCutoffs.length - 1

    for (const [cid, tree] of trees) {
      totalFibers += tree.mass
      const need = continentLandCount(tree.mass)
      const land = buildLandDisk(need, tree.rootUid)
      const t0 = performance.now()
      const res = partitionContinent(land, tree.nodes, tree.links, args.opts)
      const ms = performance.now() - t0
      totalPartMs += ms
      if (ms > maxContMs) maxContMs = ms

      curResults.set(cid, { res, nodes: tree.nodes, cells: land.length })
      if (isLast) lastWeekResults.set(cid, { res, land, tree, ms })

      const prev = prevResults.get(cid)
      if (prev) {
        const m = compareContinentWeeks(prev.res, res, prev.nodes, tree.nodes, Math.min(prev.cells, land.length))
        sumShared += m.sharedCells
        sumD1Changed += m.d1Changed
        sumDeepChanged += m.deepChanged
        for (const d of m.absDisps) absDisps.push(d)
        for (const d of m.alignedDisps) alnDisps.push(d)
        if (m.worstIoUD1 < worstIoUD1) worstIoUD1 = m.worstIoUD1
        if (m.worstIoUAll < worstIoUAll) worstIoUAll = m.worstIoUAll
        if (m.worstOvD1 < worstOvD1) worstOvD1 = m.worstOvD1
        if (m.worstOvAll < worstOvAll) worstOvAll = m.worstOvAll
        weekZeroOv += m.zeroOvCount
        weekUnchangedZeroOv += m.unchangedZeroOvCount
        weekVanished += m.vanishedCount
        if (m.worstMover && (!globalWorstMover || m.worstMover.disp > globalWorstMover.ev.disp)) {
          globalWorstMover = { week: weekLabel, ev: m.worstMover }
        }
        if (
          m.worstUnchangedOvRegion &&
          (!globalWorstUnchangedOv ||
            m.worstUnchangedOvRegion.overlap < globalWorstUnchangedOv.ev.overlap ||
            (m.worstUnchangedOvRegion.overlap === globalWorstUnchangedOv.ev.overlap &&
              m.worstUnchangedOvRegion.disp > globalWorstUnchangedOv.ev.disp))
        ) {
          globalWorstUnchangedOv = { week: weekLabel, ev: m.worstUnchangedOvRegion }
        }
      }
    }

    absDisps.sort((a, b) => a - b)
    alnDisps.sort((a, b) => a - b)

    if (wIdx === 0) {
      console.log(
        `${weekLabel}   ${dateStr}  ${String(totalFibers).padStart(7)}  ${String(trees.size).padStart(5)}        -        -  -                     -                     -            -            -         -    ${totalPartMs.toFixed(0).padStart(6)}  ${maxContMs.toFixed(0).padStart(5)}`,
      )
    } else {
      const d1Churn = sumShared > 0 ? sumD1Changed / sumShared : 0
      const deepChurn = sumShared > 0 ? sumDeepChanged / sumShared : 0
      const maxDisp = absDisps[absDisps.length - 1] ?? 0
      allWeekD1Churns.push(d1Churn)
      allWeekDeepChurns.push(deepChurn)
      allWeekAlnP95.push(quantile(alnDisps, 0.95))
      allWeekMaxDisp.push(maxDisp)
      allWeekOvD1.push(worstOvD1)
      allWeekOvAll.push(worstOvAll)
      allWeekIoUD1.push(worstIoUD1)
      allWeekIoUAll.push(worstIoUAll)
      totalZeroOv += weekZeroOv
      totalUnchangedZeroOv += weekUnchangedZeroOv
      totalVanished += weekVanished

      const absStr = `${fmtNum(quantile(absDisps, 0.5))}/${fmtNum(quantile(absDisps, 0.95))}/${fmtNum(maxDisp)}`.padEnd(20)
      const alnStr = `${fmtNum(quantile(alnDisps, 0.5))}/${fmtNum(quantile(alnDisps, 0.95))}/${fmtNum(alnDisps[alnDisps.length - 1] ?? 0)}`.padEnd(20)
      const ovStr = `${worstOvD1.toFixed(2)}/${worstOvAll.toFixed(2)}`.padStart(11)
      const iouStr = `${worstIoUD1.toFixed(2)}/${worstIoUAll.toFixed(2)}`.padStart(11)
      const zStr = `${weekZeroOv}/${weekUnchangedZeroOv}`.padStart(8)
      console.log(
        `${weekLabel}   ${dateStr}  ${String(totalFibers).padStart(7)}  ${String(trees.size).padStart(5)}  ${fmtPct(d1Churn)}  ${fmtPct(deepChurn)}  ${absStr}  ${alnStr}  ${ovStr}  ${iouStr}  ${zStr}  ${String(weekVanished).padStart(3)}  ${totalPartMs.toFixed(0).padStart(6)}  ${maxContMs.toFixed(0).padStart(5)}`,
      )
    }

    prevResults = curResults
  }

  // Last-week per-continent timing breakdown (largest continents).
  console.log('\nLast week largest continents (partition time & structure):')
  const sortedConts = Array.from(lastWeekResults.entries()).sort((a, b) => b[1].tree.mass - a[1].tree.mass)
  for (const [cid, entry] of sortedConts.slice(0, 12)) {
    const d1Count = Array.from(entry.res.regions.values()).filter((r) => r.depth === 1).length
    const totalRegs = entry.res.regions.size - 1
    console.log(
      `  ${cid.padEnd(28)} mass=${String(entry.tree.mass).padStart(5)} cells=${String(entry.land.length).padStart(5)} d1=${String(d1Count).padStart(3)} regs=${String(totalRegs).padStart(3)} links=${String(entry.tree.links.length).padStart(4)} time=${entry.ms.toFixed(1).padStart(6)} ms`,
    )
  }

  // Summary medians across the 19 week-to-week transitions.
  const med = (arr: number[]): number => {
    const s = arr.slice().sort((a, b) => a - b)
    return quantile(s, 0.5)
  }
  if (allWeekD1Churns.length > 0) {
    console.log('\n20-week summary (19 weekly steps, region-centroid displacements in L3 hex steps):')
    console.log(
      `  Median weekly churn: D1=${(med(allWeekD1Churns) * 100).toFixed(2)}% (max ${(Math.max(...allWeekD1Churns) * 100).toFixed(2)}%), Deep=${(med(allWeekDeepChurns) * 100).toFixed(2)}% (max ${(Math.max(...allWeekDeepChurns) * 100).toFixed(2)}%)`,
    )
    console.log(
      `  Region-centroid disp: median aligned p95=${med(allWeekAlnP95).toFixed(2)} steps, worst single-region max=${Math.max(...allWeekMaxDisp).toFixed(2)} steps`,
    )
    console.log(
      `  Overlap (inter/minArea, >=8 cells): median worst d1=${med(allWeekOvD1).toFixed(2)} all=${med(allWeekOvAll).toFixed(2)} | min d1=${Math.min(...allWeekOvD1).toFixed(2)} all=${Math.min(...allWeekOvAll).toFixed(2)} | IoU median d1=${med(allWeekIoUD1).toFixed(2)} all=${med(allWeekIoUAll).toFixed(2)}`,
    )
    console.log(
      `  Zero-overlap events (>=8 cells): ${totalZeroOv} total (${totalUnchangedZeroOv} with unchanged mass) | Vanished regions: ${totalVanished}`,
    )
    if (globalWorstMover) {
      const e = globalWorstMover.ev
      console.log(
        `  Worst single-region displacement: ${globalWorstMover.week} ${e.id} (d=${e.depth}) mass ${e.oldMass}->${e.newMass}, area ${e.oldArea}->${e.newArea}, disp=${e.disp.toFixed(2)} steps, overlap=${e.overlap.toFixed(2)}`,
      )
    }
    if (globalWorstUnchangedOv) {
      const e = globalWorstUnchangedOv.ev
      console.log(
        `  Worst unchanged-mass overlap (>=8 cells): ${globalWorstUnchangedOv.week} ${e.id} (d=${e.depth}) mass ${e.oldMass}->${e.newMass}, area ${e.oldArea}->${e.newArea}, disp=${e.disp.toFixed(2)} steps, overlap=${e.overlap.toFixed(2)}`,
      )
    }
  }

  // Link-attraction effectiveness & single-link churn probe on the largest linked continent (UNIONS or biggest).
  const probeCont = lastWeekResults.get(args.pngContinent) ?? sortedConts[0]?.[1]
  if (probeCont) {
    const { tree, land, res } = probeCont
    const baseline = partitionContinent(land, tree.nodes, [], { ...args.opts, linkAttraction: 0 })

    // Measure how much closer linked depth-1 siblings sit vs zero-link baseline.
    const d1Links = tree.links.filter((l) => {
      const ra = res.regions.get(l.a)
      const rb = res.regions.get(l.b)
      return ra?.depth === 1 && rb?.depth === 1
    })
    const touchingD1 = (r: PartitionResult): Set<string> => {
      const d1 = r.ownersByDepth[1] ?? r.deepestOwner
      const pairs = new Set<string>()
      for (let i = 0; i < land.length; i++) {
        const a = d1[i]
        for (const nb of land[i].neighbors) {
          const b = d1[nb]
          if (a !== b) pairs.add(a < b ? `${a}\0${b}` : `${b}\0${a}`)
        }
      }
      return pairs
    }
    const baseTouch = touchingD1(baseline)
    const curTouch = touchingD1(res)

    let baseDistSum = 0
    let curDistSum = 0
    let baseStrongSum = 0
    let curStrongSum = 0
    let strongCount = 0
    let baseAdj = 0
    let curAdj = 0
    let baseStrongAdj = 0
    let curStrongAdj = 0

    for (const l of d1Links) {
      const k = l.a < l.b ? `${l.a}\0${l.b}` : `${l.b}\0${l.a}`
      const ba = baseline.regions.get(l.a)!
      const bb = baseline.regions.get(l.b)!
      const ca = res.regions.get(l.a)!
      const cb = res.regions.get(l.b)!
      const bd = Math.hypot(ba.centroid.x - bb.centroid.x, ba.centroid.z - bb.centroid.z) / L3_CELL_STEP
      const cd = Math.hypot(ca.centroid.x - cb.centroid.x, ca.centroid.z - cb.centroid.z) / L3_CELL_STEP
      baseDistSum += bd
      curDistSum += cd
      if (baseTouch.has(k)) baseAdj++
      if (curTouch.has(k)) curAdj++
      if (l.weight >= 5) {
        strongCount++
        baseStrongSum += bd
        curStrongSum += cd
        if (baseTouch.has(k)) baseStrongAdj++
        if (curTouch.has(k)) curStrongAdj++
      }
    }

    console.log(`\nLink proximity on ${tree.continentId} (${d1Links.length} depth-1 linked pairs, ${strongCount} with weight >= 5):`)
    if (d1Links.length > 0) {
      console.log(
        `  All linked pairs:    mean dist ${(baseDistSum / d1Links.length).toFixed(2)} -> ${(curDistSum / d1Links.length).toFixed(2)} cells (${(((curDistSum - baseDistSum) / baseDistSum) * 100).toFixed(1)}%), touching ${baseAdj}/${d1Links.length} -> ${curAdj}/${d1Links.length}`,
      )
    }
    if (strongCount > 0) {
      console.log(
        `  Strong links (w>=5): mean dist ${(baseStrongSum / strongCount).toFixed(2)} -> ${(curStrongSum / strongCount).toFixed(2)} cells (${(((curStrongSum - baseStrongSum) / baseStrongSum) * 100).toFixed(1)}%), touching ${baseStrongAdj}/${strongCount} -> ${curStrongAdj}/${strongCount}`,
      )
    }

    if (args.linkCheck) {
      // Single-link churn check: test adding +1 weight between pairs of depth-1 countries.
      const d1Regs = Array.from(res.regions.values())
        .filter((r) => r.depth === 1)
        .sort((a, b) => b.cells.length - a.cells.length)
      const top = d1Regs.slice(0, Math.min(18, d1Regs.length))
      const testPairs: [string, string][] = []
      for (let i = 0; i < top.length; i++) {
        for (let j = i + 1; j < top.length; j++) {
          testPairs.push([top[i].id, top[j].id])
        }
      }
      // Also include 30 pairs from the tail (small <-> big and small <-> small).
      const tail = d1Regs.slice(18)
      for (let i = 0; i < Math.min(15, tail.length); i++) {
        testPairs.push([top[i % top.length].id, tail[i].id])
        if (i + 1 < tail.length) testPairs.push([tail[i].id, tail[i + 1].id])
      }

      let worstD1 = 0
      let worstD1Idx = -1
      let worstDeep = 0
      let worstChurnPair = ''
      let worstLocalDisp = 0
      let worstLocalDispRegion = ''
      let worstLocalDispPair = ''
      let worstLocalOv = 1
      let worstLocalOvRegion = ''
      let worstLocalOvPair = ''
      let linkVanished = 0
      const d1Churns: number[] = []
      const localMaxDisps: number[] = []
      const tLink = performance.now()

      for (let ti = 0; ti < testPairs.length; ti++) {
        const [a, b] = testPairs[ti]
        const pairLabel = `${a.split('/').at(-1)} <-> ${b.split('/').at(-1)}`
        const mod = partitionContinent(land, tree.nodes, [...tree.links, { a, b, weight: 1 }], {
          ...args.opts,
          maxDepth: 1,
        })
        const bD1 = res.ownersByDepth[1] ?? res.deepestOwner
        const aD1 = mod.ownersByDepth[1] ?? mod.deepestOwner
        let changed = 0
        for (let i = 0; i < land.length; i++) if (bD1[i] !== aD1[i]) changed++
        const ch = changed / land.length
        d1Churns.push(ch)
        if (ch > worstD1) {
          worstD1 = ch
          worstD1Idx = ti
          worstChurnPair = pairLabel
        }

        // Track worst local region-centroid displacement and worst overlap INDEPENDENTLY of aggregate churn.
        let pairMaxDisp = 0
        for (const regA of d1Regs) {
          const regB = mod.regions.get(regA.id)
          if (!regB) {
            linkVanished++
            continue
          }
          const d = Math.hypot(regA.centroid.x - regB.centroid.x, regA.centroid.z - regB.centroid.z) / L3_CELL_STEP
          if (d > pairMaxDisp) pairMaxDisp = d
          if (d > worstLocalDisp) {
            worstLocalDisp = d
            worstLocalDispRegion = `${regA.id.split('/').at(-1)} (${regA.cells.length}->${regB.cells.length} cells)`
            worstLocalDispPair = pairLabel
          }
          if (regA.cells.length >= 8 && regB.cells.length >= 8) {
            const { overlap } = regionOverlapMetrics(regA.cells, regB.cells)
            if (overlap < worstLocalOv) {
              worstLocalOv = overlap
              worstLocalOvRegion = `${regA.id.split('/').at(-1)} (${regA.cells.length}->${regB.cells.length} cells, disp=${d.toFixed(2)})`
              worstLocalOvPair = pairLabel
            }
          }
        }
        localMaxDisps.push(pairMaxDisp)
      }
      if (worstD1Idx >= 0) {
        const [pa, pb] = testPairs[worstD1Idx]
        const modFull = partitionContinent(land, tree.nodes, [...tree.links, { a: pa, b: pb, weight: 1 }], args.opts)
        let deepCh = 0
        for (let i = 0; i < land.length; i++) if (res.deepestOwner[i] !== modFull.deepestOwner[i]) deepCh++
        worstDeep = deepCh / land.length
      }
      d1Churns.sort((a, b) => a - b)
      localMaxDisps.sort((a, b) => a - b)
      console.log(
        `\nSingle-link churn check on ${tree.continentId} (${testPairs.length} candidate +1 links in ${((performance.now() - tLink) / 1000).toFixed(1)}s):`,
      )
      console.log(
        `  Aggregate D1 churn: median ${(quantile(d1Churns, 0.5) * 100).toFixed(2)}% | p95 ${(quantile(d1Churns, 0.95) * 100).toFixed(2)}% | max ${(worstD1 * 100).toFixed(2)}% (deepest ${(worstDeep * 100).toFixed(2)}%) on [${worstChurnPair}]`,
      )
      console.log(
        `  Worst single-region centroid disp (independent of churn): median-of-max ${quantile(localMaxDisps, 0.5).toFixed(2)} | p95-of-max ${quantile(localMaxDisps, 0.95).toFixed(2)} | max ${worstLocalDisp.toFixed(2)} steps on ${worstLocalDispRegion} via [${worstLocalDispPair}]`,
      )
      console.log(
        `  Worst single-region overlap (>=8 cells, independent of churn): ${worstLocalOv.toFixed(3)} on ${worstLocalOvRegion} via [${worstLocalOvPair}] | Vanished: ${linkVanished}`,
      )
    }
  }

  // Render PNGs if requested.
  if (args.pngDir) {
    const target = lastWeekResults.get(args.pngContinent)
    if (!target) {
      throw new Error(`Continent ${args.pngContinent} not found in last week's replay`)
    }
    const slug = args.pngContinent.replace(/\//g, '-')
    const d1Path = path.join(args.pngDir, `${slug}-depth1.png`)
    const d2Path = path.join(args.pngDir, `${slug}-depth2.png`)
    const d1Count = Array.from(target.res.regions.values()).filter((r) => r.depth === 1).length
    const d2Count = Array.from(target.res.regions.values()).filter((r) => r.depth === 2).length
    renderPartitionPng(
      d1Path,
      target.land,
      target.res,
      'depth1',
      `${args.pngContinent} DEPTH 1 (${d1Count} COUNTRIES, ${target.tree.mass} FIBERS)`,
    )
    renderPartitionPng(
      d2Path,
      target.land,
      target.res,
      'depth2',
      `${args.pngContinent} DEPTH 1+2 (${d1Count} COUNTRIES, ${d2Count} COUNTIES)`,
    )
    console.log(`\nWrote PNGs:\n  ${d1Path}\n  ${d2Path}`)
  }
}

main()
