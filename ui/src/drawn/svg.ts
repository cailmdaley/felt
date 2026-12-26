// A page's vector drawings (SVG), shape by shape.
import type { Op } from '../widgets/scene.js'
import type { Pen } from './page.js'
import { colorOf, hexOf, over, pictured, type Color } from './pixels.js'
import { placed, type Matrix } from './path.js'

const SKIPPED = new Set(['defs', 'symbol', 'clipPath', 'mask', 'marker', 'pattern', 'linearGradient', 'radialGradient', 'filter', 'title', 'desc', 'style', 'script', 'metadata', 'animate', 'animateTransform'])
const n = (v: number): number => Math.round(v * 10) / 10
const num = (el: Element, name: string): number => (el as unknown as Record<string, { baseVal?: { value?: number } } | undefined>)[name]?.baseVal?.value ?? 0
const scaleOf = (m: Matrix): number => Math.sqrt(Math.abs(m.a * m.d - m.b * m.c))

/** A shape's outline in its own units. */
function shape(el: Element): string {
  if (el.tagName === 'path') return el.getAttribute('d') ?? ''
  if (el.tagName === 'line') return `M${num(el, 'x1')} ${num(el, 'y1')}L${num(el, 'x2')} ${num(el, 'y2')}`
  if (el.tagName === 'polyline' || el.tagName === 'polygon') return `M${el.getAttribute('points') ?? ''}${el.tagName === 'polygon' ? 'z' : ''}`
  if (el.tagName === 'rect') {
    const x = num(el, 'x'), y = num(el, 'y'), w = num(el, 'width'), h = num(el, 'height'), r = Math.min(num(el, 'rx') || num(el, 'ry'), w / 2, h / 2)
    if (!w || !h) return ''
    return r ? `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z` : `M${x} ${y}h${w}v${h}h${-w}z`
  }
  const cx = num(el, 'cx'), cy = num(el, 'cy'), rx = num(el, 'r') || num(el, 'rx'), ry = num(el, 'r') || num(el, 'ry')
  return rx && ry ? `M${cx - rx} ${cy}a${rx} ${ry} 0 1 1 ${2 * rx} 0a${rx} ${ry} 0 1 1 ${-2 * rx} 0z` : ''
}

/** What fills a shape: a color, or a gradient's colors from first to last. */
function paint(css: string, alpha: number, root: ParentNode): Color[] {
  const link = /url\(["']?#([^"')]+)/.exec(css)
  if (!link) return css === 'none' || !css ? [] : [((c: Color): Color => [c[0], c[1], c[2], c[3] * alpha])(colorOf(css))]
  let from = root.querySelector(`#${CSS.escape(link[1])}`)
  for (let i = 0; from && !from.querySelector('stop') && i < 4; i++) { const next = (from.getAttribute('href') ?? from.getAttribute('xlink:href'))?.slice(1); from = next ? root.querySelector(`#${CSS.escape(next)}`) : null }
  const stops = [...from?.querySelectorAll('stop') ?? []].map((stop): Color => { const cs = getComputedStyle(stop), c = colorOf(cs.stopColor); return [c[0], c[1], c[2], c[3] * Number(cs.stopOpacity) * alpha] })
  // A pattern shows through as a tint of its own ink.
  if (!stops.length && from?.firstElementChild) return paint(getComputedStyle(from.firstElementChild).fill, alpha * 0.35, root)
  return stops
}
const mean = (colors: readonly Color[]): Color => {
  const a = colors.reduce((sum, c) => sum + c[3], 0), at = (k: number): number => a ? colors.reduce((sum, c) => sum + c[k] * c[3], 0) / a : 0
  return [at(0), at(1), at(2), a / Math.max(1, colors.length)]
}

/** The arrowhead a `marker` puts at an end of a line: a triangle pointing the way the line goes. */
function head(el: Element, which: 'markerStart' | 'markerEnd', stroke: Color, width: number): { d: string; color: Color } | null {
  const link = /url\(["']?#([^"')]+)/.exec(getComputedStyle(el)[which] ?? ''), line = el as SVGGeometryElement
  const marker = link && document.querySelector(`#${CSS.escape(link[1])}`)
  if (!marker || !line.getTotalLength) return null
  const long = line.getTotalLength(), size = Math.min(long, (Number(marker.getAttribute('markerWidth')) || 3) * (marker.getAttribute('markerUnits') === 'userSpaceOnUse' ? 1 : width))
  const tip = line.getPointAtLength(which === 'markerEnd' ? long : 0), back = line.getPointAtLength(which === 'markerEnd' ? long - size : size), dx = (tip.x - back.x) / 2, dy = (tip.y - back.y) / 2
  const inner = marker.firstElementChild, cs = inner && getComputedStyle(inner), fill = cs && cs.fill !== 'none' && !/context/.test(cs.fill) ? colorOf(cs.fill) : stroke
  return { d: `M${tip.x} ${tip.y}L${back.x - dy} ${back.y + dx}L${back.x + dy} ${back.y - dx}z`, color: fill }
}

/** Puts a drawing on the page: every shape in the order the browser paints it, its words as words. */
export function drawSvg(el: Element, pen: Pen, opacity: number): void {
  if (SKIPPED.has(el.tagName)) return
  const cs = getComputedStyle(el)
  if (cs.display === 'none') return
  opacity *= Number(cs.opacity)
  if (opacity < 0.02) return
  if (el.tagName === 'foreignObject') { for (const child of el.children) pen.element(child as HTMLElement, opacity); return }
  if (el.tagName === 'text') { if (cs.visibility !== 'hidden') pen.words(el, opacity); return }
  if (['svg', 'g', 'a', 'switch', 'use'].includes(el.tagName)) { for (const child of el.children) drawSvg(child, pen, opacity); return }
  const m = (el as SVGGraphicsElement).getScreenCTM?.()
  if (!m || cs.visibility === 'hidden') return
  if (el.tagName === 'image') {
    const box = el.getBoundingClientRect(), source = pen.pictures.get(el)
    if (!source || box.bottom < 0 || box.top > pen.h) return
    const op = pictured(source, { x: 0, y: 0, w: source.naturalWidth, h: source.naturalHeight }, { x: box.x, y: box.y, w: box.width, h: box.height }, pen.behind(el), pen.share)
    if (op && op !== 'unreadable') pen.put(op)
    return
  }
  const own = shape(el)
  if (!own) return
  const root = el.ownerDocument, fills = paint(cs.fill, Number(cs.fillOpacity) * opacity, root), d = placed(own, m, pen.w, pen.h)
  if (!d) return
  if (fills.length && el.tagName !== 'line') {
    const box = el.getBoundingClientRect(), first = fills[0], last = fills[fills.length - 1]
    if (el.tagName === 'circle' && fills.length === 1) pen.put(['dots', [n(box.x + box.width / 2), n(box.y + box.height / 2)], n(box.width / 2), hexOf(first)])
    else if (el.tagName === 'rect' && fills.length > 1) {
      const link = document.querySelector(`#${CSS.escape(/#([^"')]+)/.exec(cs.fill)![1])}`), across = !(Number(link?.getAttribute('y2')?.replace('%', '')) > 0)
      pen.put(['fade', n(box.x), n(box.y), n(box.width), n(box.height), hexOf(first), hexOf(last), across ? 1 : undefined])
    } else { const color = mean(fills); if (color[3] > 0.02) pen.put(['fill', d, hexOf(color)]) }
  }
  const width = parseFloat(cs.strokeWidth) || 0, stroke = mean(paint(cs.stroke, Number(cs.strokeOpacity) * opacity, root)), k = cs.vectorEffect === 'non-scaling-stroke' ? 1 : scaleOf(m)
  if (cs.stroke !== 'none' && width && stroke[3] > 0.02) {
    const dash = cs.strokeDasharray === 'none' ? [] : (cs.strokeDasharray.match(/[\d.]+/g) ?? []).map(v => n(Number(v) * k)), hair = Math.max(0.4, n(width * k))
    pen.put(['line', d, hexOf(width * k < 0.4 ? over([stroke[0], stroke[1], stroke[2], width * k / 0.4], pen.ground) : stroke), hair, ...(dash.some(v => v > 0) ? [dash] : [])] as Op)
    for (const which of ['markerStart', 'markerEnd'] as const) { const tip = head(el, which, stroke, width), at = tip && placed(tip.d, m, pen.w, pen.h); if (tip && at) pen.put(['fill', at, hexOf(tip.color)]) }
  }
}
