// The outlines of a page's own drawings (SVG path data), moved to where they
// stand on the page and written as briefly as a phone wants them.

/** A 2D transform, as SVG and CSS give it: x' = ax + cy + e, y' = bx + dy + f. */
export interface Matrix { a: number; b: number; c: number; d: number; e: number; f: number }
type Point = [x: number, y: number]
/** A stroke of an outline: move, line, curve (two handles and an end), or close. */
type Segment = ['M' | 'L', Point] | ['C', Point, Point, Point] | ['Z']

const { abs, cos, sin, sqrt, hypot, max, min, ceil, atan2, tan, PI } = Math

/** How far a line may stray from the page's own, in its pixels. */
const STRAY = 0.35

/** The numbers after each command. An arc's two flags may stand with no space after them. */
function commands(d: string): Array<[string, number[]]> {
  return [...d.matchAll(/([a-zA-Z])([^a-zA-Z]*(?:e[-+]?\d+[^a-zA-Z]*)*)/g)].map(([, letter, rest]) => {
    if (letter !== 'a' && letter !== 'A') return [letter, (rest.match(/[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/gi) ?? []).map(Number)]
    const all: number[] = [], one = /\s*,?\s*(?:([-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?))/giy, flag = /\s*,?\s*([01])/y
    for (let at = 0; ;) {
      const read = all.length % 7 === 3 || all.length % 7 === 4 ? flag : one
      read.lastIndex = at
      const found = read.exec(rest)
      if (!found) break
      all.push(Number(found[1]))
      at = read.lastIndex
    }
    return [letter, all]
  })
}

/** An elliptic arc as curves of a quarter turn at most. */
function arc([x0, y0]: Point, rx: number, ry: number, turn: number, large: number, sweep: number, [x, y]: Point): Segment[] {
  rx = abs(rx); ry = abs(ry)
  if (!rx || !ry || (x0 === x && y0 === y)) return [['L', [x, y]]]
  const phi = turn * PI / 180, C = cos(phi), S = sin(phi), hx = (x0 - x) / 2, hy = (y0 - y) / 2, px = C * hx + S * hy, py = -S * hx + C * hy
  const over = (px / rx) ** 2 + (py / ry) ** 2
  if (over > 1) { rx *= sqrt(over); ry *= sqrt(over) }
  const k = (large === sweep ? -1 : 1) * sqrt(max(0, (rx * ry) ** 2 / ((rx * py) ** 2 + (ry * px) ** 2) - 1)), qx = k * rx * py / ry, qy = -k * ry * px / rx
  const cx = C * qx - S * qy + (x0 + x) / 2, cy = S * qx + C * qy + (y0 + y) / 2
  const from = atan2((py - qy) / ry, (px - qx) / rx)
  let round = atan2((-py - qy) / ry, (-px - qx) / rx) - from
  if (sweep && round < 0) round += 2 * PI
  if (!sweep && round > 0) round -= 2 * PI
  const n = max(1, ceil(abs(round) / (PI / 2) - 1e-6)), step = round / n, reach = 4 / 3 * tan(step / 4)
  const at = (t: number, u: number, v: number): Point => { const ex = rx * (cos(t) * u - sin(t) * v), ey = ry * (sin(t) * u + cos(t) * v); return [cx + C * ex - S * ey, cy + S * ex + C * ey] }
  return Array.from({ length: n }, (_, i): Segment => { const t = from + i * step, end = t + step; return ['C', at(t, 1, reach), at(end, 1, -reach), at(end, 1, 0)] })
}

/** Path data as absolute moves, lines and curves. */
function outline(d: string): Segment[] {
  const out: Segment[] = []
  let at: Point = [0, 0], start: Point = [0, 0], handle: Point | null = null, was = ''
  for (const [letter, n] of commands(d)) {
    const kind = letter.toUpperCase(), rel = letter !== kind, size = { M: 2, L: 2, H: 1, V: 1, C: 6, S: 4, Q: 4, T: 2, A: 7, Z: 0 }[kind]
    if (size === undefined) continue
    if (kind === 'Z') { out.push(['Z']); at = start; handle = null; was = 'Z'; continue }
    for (let i = 0; i + size <= n.length; i += size) {
      const v = n.slice(i, i + size), p = (k: number): Point => rel ? [at[0] + v[k], at[1] + v[k + 1]] : [v[k], v[k + 1]]
      const again: Point = handle ? [2 * at[0] - handle[0], 2 * at[1] - handle[1]] : at
      let next: Point, held: Point | null = null
      if (kind === 'M') { next = p(0); if (i) out.push(['L', next]); else { out.push(['M', next]); start = next } }
      else if (kind === 'L') { next = p(0); out.push(['L', next]) }
      else if (kind === 'H') { next = [rel ? at[0] + v[0] : v[0], at[1]]; out.push(['L', next]) }
      else if (kind === 'V') { next = [at[0], rel ? at[1] + v[0] : v[0]]; out.push(['L', next]) }
      else if (kind === 'A') { next = p(5); out.push(...arc(at, v[0], v[1], v[2], v[3], v[4], next)) }
      else if (kind === 'C' || kind === 'S') {
        const first = kind === 'C' ? p(0) : 'CS'.includes(was) ? again : at
        held = p(kind === 'C' ? 2 : 0); next = p(kind === 'C' ? 4 : 2)
        out.push(['C', first, held, next])
      } else {
        held = kind === 'Q' ? p(0) : 'QT'.includes(was) ? again : at; next = p(kind === 'Q' ? 2 : 0)
        const toward = ([x, y]: Point): Point => [x + (held![0] - x) * 2 / 3, y + (held![1] - y) * 2 / 3]
        out.push(['C', toward(at), toward(next), next])
      }
      at = next; handle = held; was = kind
    }
  }
  return out
}

/** A run of points without those a line between its neighbors passes within {@link STRAY} of. */
function thinned(points: Point[]): Point[] {
  if (points.length < 3) return points
  const keep = new Set([0, points.length - 1]), spans: Array<[number, number]> = [[0, points.length - 1]]
  while (spans.length) {
    const [i, j] = spans.pop()!, [ax, ay] = points[i], [bx, by] = points[j], long = hypot(bx - ax, by - ay)
    let far = 0, most = STRAY
    for (let k = i + 1; k < j; k++) {
      const [x, y] = points[k], away = long ? abs((bx - ax) * (ay - y) - (ax - x) * (by - ay)) / long : hypot(x - ax, y - ay)
      if (away > most) { most = away; far = k }
    }
    if (far) { keep.add(far); spans.push([i, far], [far, j]) }
  }
  return points.filter((_, i) => keep.has(i))
}

const brief = (v: number): string => String(Math.round(v * 10) / 10 || 0).replace(/^(-?)0\./, '$1.')
/** Path data for a phone: moved by `m`, thinned, each stroke counted from the last and rounded to a tenth. Empty where none of it stands in `[0, 0, w, h]`. */
export function placed(d: string, m: Matrix, w: number, h: number): string {
  const move = ([x, y]: Point): Point => [m.a * x + m.c * y + m.e, m.b * x + m.d * y + m.f]
  const segments = outline(d).map((segment): Segment => segment[0] === 'Z' ? segment : [segment[0], ...segment.slice(1).map(p => move(p as Point))] as Segment)
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const [, ...points] of segments) for (const [x, y] of points as Point[]) { x0 = min(x0, x); x1 = max(x1, x); y0 = min(y0, y); y1 = max(y1, y) }
  if (!(x1 >= 0 && x0 <= w && y1 >= 0 && y0 <= h)) return ''
  let out = '', at: Point = [0, 0], start: Point = [0, 0]
  const go = (letter: string, points: Point[]): void => {
    const rounded = points.map(([x, y]): Point => [Math.round(x * 10) / 10, Math.round(y * 10) / 10]), from = letter === 'M' ? [0, 0] : at
    out += letter + rounded.flatMap(([x, y]) => [brief(x - from[0]), brief(y - from[1])]).join(' ').replace(/ -/g, '-')
    at = rounded[rounded.length - 1]
    if (letter === 'M') start = at
  }
  let run: Point[] = []
  const flush = (): void => { for (const point of thinned(run).slice(1)) go('l', [point]); run = [] }
  let here: Point = [0, 0], opened: Point = [0, 0]
  for (const segment of segments) {
    if (segment[0] === 'L') { if (!run.length) run.push(here); run.push(segment[1]); here = segment[1]; continue }
    flush()
    if (segment[0] === 'M') { go('M', [segment[1]]); here = opened = segment[1] }
    else if (segment[0] === 'C') { go('c', segment.slice(1) as Point[]); here = segment[3] }
    else { out += 'z'; at = start; here = opened }
  }
  flush()
  return out
}
