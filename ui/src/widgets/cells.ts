// A picture as text: its colors sorted into a small palette, and one letter
// a cell, so that a relief a phone can paint travels in some twenty kilobytes.
import { CELLS, type Op } from './scene.js'

/** The palette that shows `rgb` best, by k-means from an even spread of its own colors, and each cell's place in it. */
export function quantize(rgb: Uint8Array, size: number = CELLS.length): { palette: Uint8Array; index: Uint8Array } {
  const count = rgb.length / 3, order = Uint32Array.from({ length: count }, (_, i) => i)
  const light = (i: number): number => rgb[i * 3] * 0.35 + rgb[i * 3 + 1] * 0.5 + rgb[i * 3 + 2] * 0.15 + (rgb[i * 3] > rgb[i * 3 + 2] ? 1000 : 0)
  order.sort((a, b) => light(a) - light(b))
  const centers = new Float32Array(size * 3), index = new Uint8Array(count)
  for (let k = 0; k < size; k++) for (let c = 0; c < 3; c++) centers[k * 3 + c] = rgb[order[Math.min(count - 1, Math.floor(((k + 0.5) / size) * count))] * 3 + c]
  for (let round = 0; round < 9; round++) {
    const sum = new Float64Array(size * 3), held = new Uint32Array(size)
    for (let i = 0; i < count; i++) {
      const r = rgb[i * 3], g = rgb[i * 3 + 1], b = rgb[i * 3 + 2]
      let best = Infinity, at = 0
      for (let k = 0; k < size; k++) {
        const dr = r - centers[k * 3], dg = g - centers[k * 3 + 1], db = b - centers[k * 3 + 2], d = dr * dr * 2 + dg * dg * 3 + db * db
        if (d < best) { best = d; at = k }
      }
      index[i] = at
      held[at]++
      sum[at * 3] += r; sum[at * 3 + 1] += g; sum[at * 3 + 2] += b
    }
    // A color that nothing took goes where the cells are, so that none is wasted.
    for (let k = 0; k < size; k++) for (let c = 0; c < 3; c++) centers[k * 3 + c] = held[k] ? sum[k * 3 + c] / held[k] : rgb[((k * 7919 + round * 104729) % count) * 3 + c]
  }
  return { palette: Uint8Array.from(centers, v => Math.round(v)), index }
}

/** The picture `rgb` laid at (x, y), `w` wide and `h` high, as a scene's `cells`. */
export function cells(rgb: Uint8Array, columns: number, [x, y, w, h]: readonly [number, number, number, number]): Op {
  const { palette, index } = quantize(rgb)
  let text = ''
  for (let i = 0; i < index.length;) {
    let run = 1
    while (index[i + run] === index[i]) run++
    text += run > 5 ? `${CELLS[index[i]]}!${run.toString(36)};` : CELLS[index[i]].repeat(run)
    i += run
  }
  return ['cells', x, y, w, h, columns, Array.from(palette, v => v.toString(16).padStart(2, '0')).join(''), text]
}

/**
 * The outlines of what `field` holds above zero, as one path in whole units of
 * `unit`: the lines of equal height that marching squares finds, joined end to end.
 */
export function shoreline(field: (column: number, row: number) => number, columns: number, rows: number, step: number, unit: number): string {
  const value = new Float32Array((columns + 1) * (rows + 1))
  for (let j = 0; j <= rows; j++) for (let i = 0; i <= columns; i++) value[j * (columns + 1) + i] = field(i, j)
  const at = (i: number, j: number): number => value[j * (columns + 1) + i]
  // A crossing is named by the grid edge it lies on: even for the edge going right from a corner, odd for the one going down.
  const place = new Map<number, [number, number]>(), next = new Map<number, number[]>()
  const edge = (i: number, j: number, down: 0 | 1): number => {
    const id = (j * (columns + 1) + i) * 2 + down
    if (!place.has(id)) {
      const a = at(i, j), b = down ? at(i, j + 1) : at(i + 1, j), t = a === b ? 0.5 : a / (a - b)
      place.set(id, [(i + (down ? 0 : t)) * step, (j + (down ? t : 0)) * step])
    }
    return id
  }
  const join = (a: number, b: number): void => { for (const [p, q] of [[a, b], [b, a]]) { const held = next.get(p); if (held) held.push(q); else next.set(p, [q]) } }
  for (let j = 0; j < rows; j++) for (let i = 0; i < columns; i++) {
    const nw = at(i, j) > 0, ne = at(i + 1, j) > 0, se = at(i + 1, j + 1) > 0, sw = at(i, j + 1) > 0
    const sides: number[] = []
    if (nw !== ne) sides.push(edge(i, j, 0))
    if (ne !== se) sides.push(edge(i + 1, j, 1))
    if (se !== sw) sides.push(edge(i, j + 1, 0))
    if (sw !== nw) sides.push(edge(i, j, 1))
    if (sides.length === 2) join(sides[0], sides[1])
    else if (sides.length === 4) { const [a, b, c, d] = sides; if (nw) { join(a, b); join(c, d) } else { join(a, d); join(b, c) } }
  }
  const seen = new Set<number>()
  let path = ''
  // The open ends first, so that a line cut by the frame is walked whole.
  for (const start of [...next.keys()].sort((a, b) => next.get(a)!.length - next.get(b)!.length)) {
    if (seen.has(start)) continue
    const line: Array<[number, number]> = []
    let here: number | undefined = start
    while (here !== undefined && !seen.has(here)) { seen.add(here); line.push(place.get(here)!); here = next.get(here)!.find(id => !seen.has(id)) }
    if (line.length < 5) continue
    const closed = next.get(start)!.length === 2
    const smooth = line.map(([x, y], i): [number, number] => {
      const a = line[i - 1] ?? (closed ? line[line.length - 1] : [x, y]), b = line[i + 1] ?? (closed ? line[0] : [x, y])
      return [Math.round((a[0] + 2 * x + b[0]) / 4 / unit), Math.round((a[1] + 2 * y + b[1]) / 4 / unit)]
    })
    let [px, py] = smooth[0]
    path += `M${px} ${py}l`
    let first = true
    for (const [x, y] of smooth.slice(1)) {
      if (x === px && y === py) continue
      path += `${first ? '' : ' '}${x - px} ${y - py}`
      first = false; px = x; py = y
    }
    if (closed) path += 'z'
  }
  // A minus sign parts two numbers by itself.
  return path.replace(/ -/g, '-').replace(/l(?=M|z|$)/g, '')
}
