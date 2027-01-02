// A picture as text: its colors sorted into a small palette, and one letter
// a cell, so that a relief a phone can paint travels in some twenty kilobytes.
import { CELLS, type Op } from './scene.js'

const LIGHT_BUCKETS = 25_101

/** The palette that shows `rgb` best, by k-means from an even spread of its own colors, and each cell's place in it. */
export function quantize(rgb: Uint8Array, size: number = CELLS.length): { palette: Uint8Array; index: Uint8Array } {
  const count = rgb.length / 3
  const index = new Uint8Array(count)
  if (count === 0) return { palette: new Uint8Array(size * 3), index }

  // Counting sort by scaled luminance (`20 * (0.35r + 0.5g + 0.15b + (r > b ? 1000 : 0))`)
  // picks the same evenly spread starting centers without O(N log N) comparator calls.
  const hist = new Uint32Array(LIGHT_BUCKETS)
  const pixelKey = new Uint16Array(count)
  for (let i = 0, o = 0; i < count; i++, o += 3) {
    const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2]
    const key = r * 7 + g * 10 + b * 3 + (r > b ? 20_000 : 0)
    pixelKey[i] = key
    hist[key]++
  }
  for (let k = 1; k < LIGHT_BUCKETS; k++) hist[k] += hist[k - 1]
  const order = new Uint32Array(count)
  for (let i = count - 1; i >= 0; i--) order[--hist[pixelKey[i]]] = i

  const cr = new Float32Array(size), cg = new Float32Array(size), cb = new Float32Array(size)
  for (let k = 0; k < size; k++) {
    const base = order[Math.min(count - 1, Math.floor(((k + 0.5) / size) * count))] * 3
    cr[k] = rgb[base]; cg[k] = rgb[base + 1]; cb[k] = rgb[base + 2]
  }

  // Deduplicate identical RGB triples so k-means runs on weighted unique colors.
  let tableSize = 1024
  while (tableSize < count * 2) tableSize <<= 1
  const mask = tableSize - 1
  const tableKey = new Int32Array(tableSize).fill(-1)
  const tableId = new Uint32Array(tableSize)
  const ur = new Uint8Array(count), ug = new Uint8Array(count), ub = new Uint8Array(count)
  const uw = new Uint32Array(count), uProj = new Float32Array(count)
  const pixelToUnique = new Uint32Array(count)
  let uniqueCount = 0
  for (let i = 0, o = 0; i < count; i++, o += 3) {
    const r = rgb[o], g = rgb[o + 1], b = rgb[o + 2]
    const packed = (r << 16) | (g << 8) | b
    let slot = Math.imul(packed, 2654435761) & mask
    while (true) {
      const heldKey = tableKey[slot]
      if (heldKey === -1) {
        tableKey[slot] = packed
        tableId[slot] = uniqueCount
        ur[uniqueCount] = r; ug[uniqueCount] = g; ub[uniqueCount] = b
        uw[uniqueCount] = 1
        uProj[uniqueCount] = r * 2 + g * 3 + b
        pixelToUnique[i] = uniqueCount
        uniqueCount++
        break
      }
      if (heldKey === packed) {
        const id = tableId[slot]
        uw[id]++
        pixelToUnique[i] = id
        break
      }
      slot = (slot + 1) & mask
    }
  }

  const uIndex = new Uint8Array(uniqueCount)
  const sumR = new Float64Array(size), sumG = new Float64Array(size), sumB = new Float64Array(size)
  const held = new Uint32Array(size)
  const sBound = new Float64Array(size)
  const cProj = new Float64Array(size)
  const sortedK = new Uint16Array(size)
  const sr = new Float32Array(size), sg = new Float32Array(size), sb = new Float32Array(size)
  const sProj = new Float64Array(size)

  for (let round = 0; round < 9; round++) {
    sumR.fill(0); sumG.fill(0); sumB.fill(0); held.fill(0)

    // Precompute exact triangle-inequality half-distance bounds and 1D projection order.
    for (let k = 0; k < size; k++) {
      cProj[k] = cr[k] * 2 + cg[k] * 3 + cb[k]
      sortedK[k] = k
    }
    for (let i = 1; i < size; i++) {
      const ki = sortedK[i], pi = cProj[ki]
      let j = i - 1
      while (j >= 0 && cProj[sortedK[j]] > pi) { sortedK[j + 1] = sortedK[j]; j-- }
      sortedK[j + 1] = ki
    }
    for (let p = 0; p < size; p++) {
      const k = sortedK[p]
      sr[p] = cr[k]; sg[p] = cg[k]; sb[p] = cb[k]; sProj[p] = cProj[k]
    }
    if (round > 0) {
      for (let k = 0; k < size; k++) {
        let minD = Infinity
        const rk = cr[k], gk = cg[k], bk = cb[k]
        for (let j = 0; j < size; j++) {
          if (j === k) continue
          const dr = rk - cr[j], dg = gk - cg[j], db = bk - cb[j]
          const d = dr * dr * 2 + dg * dg * 3 + db * db
          if (d < minD) minD = d
        }
        sBound[k] = minD * 0.249999
      }
    }

    for (let u = 0; u < uniqueCount; u++) {
      const r = ur[u], g = ug[u], b = ub[u], pProj = uProj[u]
      let best = Infinity, at = 0
      let done = false

      if (round > 0) {
        const prev = uIndex[u]
        const dr = r - cr[prev], dg = g - cg[prev], db = b - cb[prev]
        best = dr * dr * 2 + dg * dg * 3 + db * db
        at = prev
        if (best < sBound[prev]) done = true
      }

      if (!done) {
        // Binary search `sProj` for `pProj`, then scan outward with exact Cauchy-Schwarz pruning:
        // (2*dr + 3*dg + db)^2 <= 6 * (2*dr^2 + 3*dg^2 + db^2).
        let lo = 0, hi = size
        while (lo < hi) {
          const mid = (lo + hi) >>> 1
          if (sProj[mid] < pProj) lo = mid + 1
          else hi = mid
        }
        let left = lo - 1, right = lo
        if (round === 0) {
          const init = right < size ? right : left
          const dr = r - sr[init], dg = g - sg[init], db = b - sb[init]
          best = dr * dr * 2 + dg * dg * 3 + db * db
          at = sortedK[init]
        }
        let limit = best * 6.000001
        while (left >= 0) {
          const dp = pProj - sProj[left]
          if (dp * dp > limit) break
          const dr = r - sr[left], dg = g - sg[left], db = b - sb[left]
          const d = dr * dr * 2 + dg * dg * 3 + db * db
          const k = sortedK[left]
          if (d < best || (d === best && k < at)) { best = d; at = k; limit = best * 6.000001 }
          left--
        }
        while (right < size) {
          const dp = sProj[right] - pProj
          if (dp * dp > limit) break
          const dr = r - sr[right], dg = g - sg[right], db = b - sb[right]
          const d = dr * dr * 2 + dg * dg * 3 + db * db
          const k = sortedK[right]
          if (d < best || (d === best && k < at)) { best = d; at = k; limit = best * 6.000001 }
          right++
        }
      }

      uIndex[u] = at
      const w = uw[u]
      held[at] += w
      sumR[at] += r * w; sumG[at] += g * w; sumB[at] += b * w
    }

    // A color that nothing took goes where the cells are, so that none is wasted.
    for (let k = 0; k < size; k++) {
      const h = held[k]
      if (h) {
        cr[k] = sumR[k] / h; cg[k] = sumG[k] / h; cb[k] = sumB[k] / h
      } else {
        const base = ((k * 7919 + round * 104729) % count) * 3
        cr[k] = rgb[base]; cg[k] = rgb[base + 1]; cb[k] = rgb[base + 2]
      }
    }
  }

  for (let i = 0; i < count; i++) index[i] = uIndex[pixelToUnique[i]]
  const palette = new Uint8Array(size * 3)
  for (let k = 0, o = 0; k < size; k++, o += 3) {
    palette[o] = Math.round(cr[k])
    palette[o + 1] = Math.round(cg[k])
    palette[o + 2] = Math.round(cb[k])
  }
  return { palette, index }
}

/** The picture `rgb` laid at (x, y), `w` wide and `h` high, as a scene's `cells`. */
export function cells(rgb: Uint8Array, columns: number, [x, y, w, h]: readonly [number, number, number, number]): Op {
  const { palette, index } = quantize(rgb)
  const chunks: string[] = []
  for (let i = 0, len = index.length; i < len;) {
    const c = index[i]
    let run = 1
    while (i + run < len && index[i + run] === c) run++
    chunks.push(run > 5 ? `${CELLS[c]}!${run.toString(36)};` : CELLS[c].repeat(run))
    i += run
  }
  let hex = ''
  for (let i = 0; i < palette.length; i++) hex += palette[i].toString(16).padStart(2, '0')
  return ['cells', x, y, w, h, columns, hex, chunks.join('')]
}

/**
 * The outlines of what `field` holds above zero, as one path in whole units of
 * `unit`: the lines of equal height that marching squares finds, joined end to end.
 */
export function shoreline(field: (column: number, row: number) => number, columns: number, rows: number, step: number, unit: number): string {
  const stride = columns + 1
  const value = new Float32Array(stride * (rows + 1))
  for (let j = 0; j <= rows; j++) {
    const rowOff = j * stride
    for (let i = 0; i <= columns; i++) value[rowOff + i] = field(i, j)
  }

  // A crossing is named by the grid edge it lies on: even for the edge going right from a corner, odd for the one going down.
  const nEdges = stride * (rows + 1) * 2
  const n0 = new Int32Array(nEdges).fill(-1)
  const n1 = new Int32Array(nEdges).fill(-1)
  const active: number[] = []

  const join = (a: number, b: number): void => {
    if (n0[a] === -1) { n0[a] = b; active.push(a) } else n1[a] = b
    if (n0[b] === -1) { n0[b] = a; active.push(b) } else n1[b] = b === a ? n1[b] : a
  }

  for (let j = 0; j < rows; j++) {
    const row0 = j * stride, row1 = row0 + stride
    for (let i = 0; i < columns; i++) {
      const k0 = row0 + i, k1 = row1 + i
      const nw = value[k0] > 0 ? 1 : 0
      const ne = value[k0 + 1] > 0 ? 1 : 0
      const se = value[k1 + 1] > 0 ? 1 : 0
      const sw = value[k1] > 0 ? 1 : 0
      const mask = nw | (ne << 1) | (se << 2) | (sw << 3)
      if (mask === 0 || mask === 15) continue
      let s0 = -1, s1 = -1, s2 = -1, s3 = -1, n = 0
      if (nw !== ne) { s0 = k0 * 2; n = 1 }
      if (ne !== se) { const e = (k0 + 1) * 2 + 1; if (n === 0) s0 = e; else s1 = e; n++ }
      if (se !== sw) { const e = k1 * 2; if (n === 0) s0 = e; else if (n === 1) s1 = e; else s2 = e; n++ }
      if (sw !== nw) { const e = k0 * 2 + 1; if (n === 1) s1 = e; else s3 = e; n++ }
      if (n === 2) join(s0, s1)
      else if (n === 4) { if (nw) { join(s0, s1); join(s2, s3) } else { join(s0, s3); join(s1, s2) } }
    }
  }

  const seen = new Uint8Array(nEdges)
  const parts: string[] = []
  const lx: number[] = [], ly: number[] = []

  // Open ends first, then closed loops, so a line cut by the frame is walked whole.
  for (let pass = 0; pass < 2; pass++) {
    for (let ai = 0; ai < active.length; ai++) {
      const start = active[ai]
      if (seen[start]) continue
      const isClosed = n1[start] !== -1
      if ((pass === 0 && isClosed) || (pass === 1 && !isClosed)) continue
      lx.length = 0; ly.length = 0
      let here = start
      while (here !== -1 && !seen[here]) {
        seen[here] = 1
        const down = here & 1, idx = here >>> 1
        const j = (idx / stride) | 0, i = idx - j * stride
        const a = value[idx], b = value[down ? idx + stride : idx + 1]
        const t = a === b ? 0.5 : a / (a - b)
        lx.push((i + (down ? 0 : t)) * step)
        ly.push((j + (down ? t : 0)) * step)
        const a0 = n0[here], a1 = n1[here]
        here = a0 !== -1 && !seen[a0] ? a0 : a1 !== -1 && !seen[a1] ? a1 : -1
      }
      const len = lx.length
      if (len < 5) continue

      const ax0 = isClosed ? lx[len - 1] : lx[0], ay0 = isClosed ? ly[len - 1] : ly[0]
      let px = Math.round((ax0 + 2 * lx[0] + lx[1]) / 4 / unit)
      let py = Math.round((ay0 + 2 * ly[0] + ly[1]) / 4 / unit)
      let seg = `M${px}${py < 0 ? py : ` ${py}`}`
      let wroteL = false
      for (let i = 1; i < len; i++) {
        const bx = i + 1 < len ? lx[i + 1] : isClosed ? lx[0] : lx[i]
        const by = i + 1 < len ? ly[i + 1] : isClosed ? ly[0] : ly[i]
        const sx = Math.round((lx[i - 1] + 2 * lx[i] + bx) / 4 / unit)
        const sy = Math.round((ly[i - 1] + 2 * ly[i] + by) / 4 / unit)
        if (sx === px && sy === py) continue
        const dx = sx - px, dy = sy - py
        seg += wroteL ? (dx < 0 ? `${dx}` : ` ${dx}`) : `l${dx}`
        seg += dy < 0 ? `${dy}` : ` ${dy}`
        wroteL = true
        px = sx; py = sy
      }
      if (isClosed) seg += 'z'
      parts.push(seg)
    }
  }
  return parts.join('')
}
