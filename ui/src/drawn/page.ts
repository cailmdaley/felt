// A page as a drawing: the first screen of a document as the browser laid it
// out, told in the few operations a phone's widget can paint. Boxes, rules and
// vector drawings stay shapes and words stay words, each line set to the width
// it has on the page; only pictures become cells.
import type { Face, Op, Voice } from '../widgets/scene.js'
import { colorOf, hexOf, over, pictured, type Color } from './pixels.js'
import { drawSvg } from './svg.js'

export interface Box { x: number; y: number; w: number; h: number }
/** What a frame of `w` by `h` shows of a page, in the page's own pixels. */
export interface Drawing {
  w: number
  h: number
  /** The page's first heading, or its title, and where the heading stands, from its top to its foot. */
  heading: string
  head: [from: number, to: number]
  /** Where its first words or picture begin. */
  top: number
  /** The color at its edges. */
  ground: string
  ops: Op[]
}
/** What the drawing of a page may weigh as JSON, in letters. */
const WEIGHT = 34_000

const n = (v: number): number => Math.round(v * 10) / 10
const px = (css: string): number => parseFloat(css) || 0
const meet = (a: Box, b: Box): Box => { const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y); return { x, y, w: Math.min(a.x + a.w, b.x + b.w) - x, h: Math.min(a.y + a.h, b.y + b.h) - y } }
const boxOf = ({ x, y, width, height }: DOMRect): Box => ({ x, y, w: width, h: height })

/** The faces a phone has, by the names pages give them; the first that a page's list names is the one its reader sees there. */
const VOICES: ReadonlyArray<[RegExp, Voice]> = [
  [/georgia/, 'georgia'], [/palatino|book antiqua/, 'palatino'], [/baskerville/, 'baskerville'], [/hoefler/, 'hoefler'], [/didot|bodoni/, 'didot'], [/cochin/, 'cochin'], [/times/, 'times'],
  [/avenir/, 'avenir'], [/futura/, 'futura'], [/optima/, 'optima'], [/gill sans/, 'sign'], [/rounded/, 'rounded'],
  [/mono|menlo|consolas|courier|code/, 'mono'], [/sans|system-ui|apple-system|inter|helvetica|arial|roboto|segoe|grotesk|figtree|lato/, 'sans'], [/serif|garamond|charter|iowan|new york|spectral|lora|newsreader|crimson|literata|fraunces/, 'book'],
]
function faceOf(cs: CSSStyleDeclaration): Face {
  let voice: Voice = 'book'
  for (const name of cs.fontFamily.toLowerCase().split(',')) { const found = VOICES.find(([is]) => is.test(name)); if (found) { voice = found[1]; break } }
  return `${voice} ${Math.max(300, Math.min(900, Math.round(Number(cs.fontWeight) / 100) * 100))}${/italic|oblique/.test(cs.fontStyle) ? ' italic' : ''}` as Face
}

/** The parts of a page that no element holds, made elements: `::before` and `::after`. */
function solidify(root: HTMLElement): void {
  const made: Array<() => void> = []
  for (const el of root.querySelectorAll<HTMLElement>('*')) {
    if (el instanceof SVGElement || made.length > 300) continue
    for (const which of ['::before', '::after'] as const) {
      const cs = getComputedStyle(el, which)
      if (cs.content === 'none' || cs.content === 'normal' || cs.display === 'none') continue
      const nth = [...el.parentElement?.children ?? []].filter(each => each.tagName === el.tagName).indexOf(el) + 1
      const words = [...cs.content.matchAll(/"((?:[^"\\]|\\.)*)"|counters?\(|attr\(([\w-]+)/g)].map(([all, text, name]) => text !== undefined ? text.replace(/\\(.)/g, '$1') : name ? el.getAttribute(name) ?? '' : all.startsWith('counter') ? String(nth) : '').join('')
      const style = [...cs].map(name => `${name}:${cs.getPropertyValue(name)}`).join(';')
      made.push(() => {
        const span = document.createElement('span')
        span.textContent = words
        span.style.cssText = style
        el.setAttribute(`data-drawn-${which.slice(2)}`, '')
        if (which === '::before') el.prepend(span); else el.append(span)
      })
    }
  }
  const rule = document.createElement('style')
  rule.textContent = '[data-drawn-before]::before,[data-drawn-after]::after{content:none!important;display:none!important}'
  root.append(rule)
  for (const make of made) make()
  // What a `use` stands for is drawn where it stands.
  for (const use of root.querySelectorAll('svg use')) {
    const target = document.querySelector((use.getAttribute('href') ?? use.getAttribute('xlink:href')) || '#-')
    if (!target) continue
    const group = document.createElementNS('http://www.w3.org/2000/svg', 'g')
    for (const { name, value } of use.attributes) if (!/href|^[xy]$|width|height/.test(name)) group.setAttribute(name, value)
    group.setAttribute('transform', `${use.getAttribute('transform') ?? ''} translate(${use.getAttribute('x') ?? 0} ${use.getAttribute('y') ?? 0})`)
    group.append(...(target.tagName === 'symbol' ? [...target.children] : [target]).map(each => each.cloneNode(true)))
    use.replaceWith(group)
  }
}

/** The pictures that a page's styles and drawings name, loaded: an `Image` for each element or address. */
async function gather(root: HTMLElement): Promise<Map<unknown, HTMLImageElement>> {
  const held = new Map<unknown, HTMLImageElement>()
  const there = (key: unknown, image: HTMLImageElement): Promise<void> => new Promise(resolve => {
    const done = (): void => { if (image.naturalWidth) held.set(key, image); resolve() }
    if (image.complete) done(); else { image.addEventListener('load', done); image.addEventListener('error', done) }
  })
  const load = (key: unknown, src: string): Promise<void> => there(key, Object.assign(new Image(), { src })), waits: Array<Promise<void>> = []
  for (const el of root.querySelectorAll<HTMLElement>('*')) {
    if (el.tagName === 'image') waits.push(load(el, el.getAttribute('href') ?? el.getAttribute('xlink:href') ?? ''))
    else if (el instanceof HTMLImageElement) { if (el.loading !== 'lazy' || el.complete) waits.push(there(el, el)) }
    else if (!(el instanceof SVGElement)) for (const [, src] of getComputedStyle(el).backgroundImage.matchAll(/url\("([^"]+)"\)/g)) if (!held.has(src)) waits.push(load(src, src))
  }
  await Promise.all(waits)
  return held
}

/** A rectangle with its corners rounded by `radii`, from the top left on round. */
function plate({ x, y, w, h }: Box, radii: readonly number[]): string {
  const [a, b, c, d] = radii.map(r => n(Math.min(Math.max(0, r), w / 2, h / 2)))
  if (!a && !b && !c && !d) return `M${n(x)} ${n(y)}h${n(w)}v${n(h)}h${n(-w)}z`
  const turn = (r: number, dx: number, dy: number): string => r ? `a${r} ${r} 0 0 1 ${n(dx * r)} ${n(dy * r)}` : ''
  return `M${n(x + a)} ${n(y)}h${n(w - a - b)}${turn(b, 1, 1)}v${n(h - b - c)}${turn(c, -1, 1)}h${n(c + d - w)}${turn(d, -1, -1)}v${n(a + d - h)}${turn(a, 1, -1)}z`
}

/** Draws a page's elements in the order the browser paints them. */
export class Pen {
  private readonly items: Array<{ key: readonly number[]; op: Op }> = []
  /** The layer being drawn in: a level and a place among its like, for every layer it lies in. */
  private at: readonly number[] = []
  private clip: Box
  private readonly ruler = document.createElement('canvas').getContext('2d')!
  readonly w: number
  readonly h: number
  readonly ground: Color
  readonly pictures: ReadonlyMap<unknown, HTMLImageElement>
  /** How much of the room for pictures this drawing may use. */
  readonly share: number
  /** Where the first words or picture begin. */
  top = Infinity
  constructor(w: number, h: number, ground: Color, pictures: ReadonlyMap<unknown, HTMLImageElement>, share = 1) {
    this.w = w; this.h = h; this.ground = ground; this.pictures = pictures; this.share = share
    this.clip = { x: -2, y: -2, w: w + 4, h: h + 4 }
  }

  put(op: Op): void { this.items.push({ key: [...this.at, 0, this.items.length], op }) }
  /** Puts down what belongs to a line of words of `size` on `base`, in a frame that shows where the line does and not where it doesn't. */
  private beside(x: number, w: number, base: number, size: number, op: Op): void { this.put(['within', n(x), n(base - size * 0.75), n(w), n(size * 1.2), [op]]) }

  /** An element, its ground and edges first, then what it holds. */
  element(el: HTMLElement, opacity = 1): void {
    if (['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'HEAD'].includes(el.tagName)) return
    const cs = getComputedStyle(el)
    // An element that makes no box of its own shows what it holds.
    if (cs.display === 'contents') { this.held(el, cs, opacity); return }
    if (!el.checkVisibility()) return
    const box = boxOf(el.getBoundingClientRect()), was = this.at, clip = this.clip
    opacity *= Number(cs.opacity)
    if (opacity < 0.02 || box.y > this.h + 40) return
    const z = Number(cs.zIndex) || 0, lifted = cs.position !== 'static' || (cs.zIndex !== 'auto' && /flex|grid/.test(getComputedStyle(el.parentElement ?? el).display)) || Number(cs.opacity) < 1 || cs.transform !== 'none'
    if (lifted) this.at = [...was, z < 0 ? z : z + 0.5, this.items.length]
    const seen = cs.visibility !== 'hidden'
    if (seen && box.w && box.h) {
      // Words with a ground of their own have it line by line, each in a frame as high as the line, so that both show or neither.
      if (cs.display === 'inline') for (const line of [...el.getClientRects()].map(boxOf)) this.within({ x: line.x - 1, y: line.y - 1, w: line.w + 2, h: line.h + 3 }, () => this.surface(el, cs, line, opacity))
      else this.surface(el, cs, box, opacity)
    }
    if (cs.overflowX !== 'visible' || cs.overflowY !== 'visible') this.clip = meet(clip, box)
    if (this.clip.w > 0 && this.clip.h > 0) {
      if (seen && box.w && box.h && /^(svg|img|canvas|input|select|textarea)$/i.test(el.tagName)) this.top = Math.min(this.top, box.y)
      if (el.tagName.toLowerCase() === 'svg') this.within(cs.overflow === 'visible' ? null : meet(box, this.clip), () => { for (const child of el.children) drawSvg(child, this, opacity) })
      else if (seen && this.replaced(el, cs, box, opacity)) { /* It holds no text of its own. */ }
      else this.held(el, cs, opacity)
      if (seen && cs.display === 'list-item') this.marker(el, cs, box, opacity)
    }
    this.at = was
    this.clip = clip
  }

  /** Draws what `draw` puts down as one thing, cut to `box` where one is given. */
  private within(box: Box | null, draw: () => void): void {
    if (!box) { draw(); return }
    const from = this.items.length
    draw()
    const ops = joined(this.items.splice(from).sort(byLayer).map(({ op }) => op))
    if (ops.length) this.put(['within', n(box.x), n(box.y), n(box.w), n(box.h), ops])
  }
  /** The color an element stands on: the nearest ground under it that covers. */
  behind(el: Element): Color {
    for (let each: Element | null = el; each; each = each.parentElement) { const ground = colorOf(getComputedStyle(each).backgroundColor); if (ground[3] > 0.5) return over(ground, this.ground) }
    return this.ground
  }

  /** The words and elements in an element. */
  private held(el: HTMLElement, cs: CSSStyleDeclaration, opacity: number): void {
    for (const child of el.childNodes) {
      if (child instanceof Element) this.element(child as HTMLElement, opacity)
      else if (child instanceof Text && cs.visibility !== 'hidden') this.lines(child, el, cs, opacity)
    }
  }

  /** The ground of an element, its picture and its borders. */
  private surface(el: HTMLElement, cs: CSSStyleDeclaration, box: Box, opacity: number): void {
    if (el === document.body || el === document.documentElement) { this.picture(cs, { x: 0, y: 0, w: this.w, h: this.h }, opacity, []); return }
    const seen = meet(box, this.clip)
    if (seen.w <= 0 || seen.h <= 0 || (el instanceof HTMLInputElement && /range|checkbox|radio/.test(el.type))) return
    const radii = [[cs.borderTopLeftRadius, seen.x === box.x && seen.y === box.y], [cs.borderTopRightRadius, seen.x + seen.w >= box.x + box.w - 0.01 && seen.y === box.y], [cs.borderBottomRightRadius, seen.x + seen.w >= box.x + box.w - 0.01 && seen.y + seen.h >= box.y + box.h - 0.01], [cs.borderBottomLeftRadius, seen.x === box.x && seen.y + seen.h >= box.y + box.h - 0.01]]
      .map(([r, whole]) => whole ? /%/.test(r as string) ? px(r as string) / 100 * Math.min(box.w, box.h) : px(r as string) : 0)
    const ground = colorOf(cs.backgroundColor), sides = (['Top', 'Right', 'Bottom', 'Left'] as const).map(side => ({ wide: cs[`border${side}Style`] === 'none' ? 0 : px(cs[`border${side}Width`]), color: hexOf(colorOf(cs[`border${side}Color`]), opacity), dashed: /dash|dot/.test(cs[`border${side}Style`]) })), [top, right, bottom, left] = sides
    // A rounded box with one strong edge: the plate in the color of its other edges, the strong one laid along its side, and the ground inside them.
    const strong = sides.findIndex(side => side.wide === Math.max(...sides.map(each => each.wide))), edged = radii.some(r => r > 2) && ground[3] * opacity > 0.99 && sides[strong].wide > 1 && sides.some(side => side.wide !== sides[strong].wide)
    if (edged) {
      const { wide, color } = sides[strong], thin = sides.find(side => side.wide && side.wide !== wide), deep = wide + Math.max(...radii)
      const strip = [{ ...seen, h: deep }, { ...seen, x: seen.x + seen.w - deep, w: deep }, { ...seen, y: seen.y + seen.h - deep, h: deep }, { ...seen, w: deep }][strong]
      this.put(['fill', plate(seen, radii), thin?.color ?? hexOf(ground)])
      this.put(['fill', plate(meet(strip, seen), radii.map((r, i) => i === strong || i === (strong + 1) % 4 ? r : 0)), color])
      this.put(['fill', plate(meet({ x: box.x + left.wide, y: box.y + top.wide, w: box.w - left.wide - right.wide, h: box.h - top.wide - bottom.wide }, seen), radii.map((r, i) => Math.max(0, r - Math.max(i < 2 ? top.wide : bottom.wide, i === 0 || i === 3 ? left.wide : right.wide)))), hexOf(ground)])
    } else if (ground[3] * opacity > 0.01 && cs.backgroundClip !== 'text') this.put(['fill', plate(seen, radii), hexOf(ground, opacity)])
    if (cs.backgroundClip !== 'text') this.picture(cs, seen, opacity, radii, box)
    if (edged) return
    if (top.wide && sides.every(side => side.wide === top.wide && side.color === top.color) && radii.some(Boolean)) {
      const half = top.wide / 2
      if (!top.color.endsWith('00')) this.put(['line', plate({ x: seen.x + half, y: seen.y + half, w: seen.w - top.wide, h: seen.h - top.wide }, radii.map(r => r - half)), top.color, n(top.wide), ...(top.dashed ? [[4, 3]] : [])] as Op)
      return
    }
    const edge = (side: typeof top, at: Box): void => {
      const shown = meet(at, this.clip)
      if (!side.wide || shown.w <= 0 || shown.h <= 0 || /^#.{6}00$/.test(side.color)) return
      if (side.dashed) this.put(['line', at.w > at.h ? `M${n(at.x)} ${n(at.y + at.h / 2)}h${n(at.w)}` : `M${n(at.x + at.w / 2)} ${n(at.y)}v${n(at.h)}`, side.color, n(side.wide), [4, 3]])
      else this.put(['fill', plate(shown, [0, 0, 0, 0]), side.color])
    }
    edge(top, { ...box, h: top.wide }); edge(bottom, { ...box, y: box.y + box.h - bottom.wide, h: bottom.wide })
    edge(left, { ...box, w: left.wide }); edge(right, { ...box, x: box.x + box.w - right.wide, w: right.wide })
  }

  /** What `background-image` paints in `box`: a gradient, or a loaded picture. */
  private picture(cs: CSSStyleDeclaration, box: Box, opacity: number, radii: readonly number[], whole = box): void {
    if (cs.backgroundImage === 'none') return
    // The first named lies on top.
    for (const layer of cs.backgroundImage.split(/,\s*(?=(?:repeating-)?(?:linear|radial|conic)-gradient|url\()/).reverse()) {
      const src = /^url\("([^"]+)"\)/.exec(layer)?.[1]
      if (src) {
        const image = this.pictures.get(src)
        if (!image) continue
        const k = cs.backgroundSize === 'cover' ? Math.max(whole.w / image.naturalWidth, whole.h / image.naturalHeight) : cs.backgroundSize === 'contain' ? Math.min(whole.w / image.naturalWidth, whole.h / image.naturalHeight) : (px(cs.backgroundSize) && /px/.test(cs.backgroundSize) ? px(cs.backgroundSize) : image.naturalWidth) / image.naturalWidth
        const wide = Math.min(whole.w, image.naturalWidth * k), high = Math.min(whole.h, image.naturalHeight * k), spot = { x: whole.x + (whole.w - wide) / 2, y: whole.y + (whole.h - high) / 2, w: wide, h: high }
        const op = pictured(image, { x: (image.naturalWidth - wide / k) / 2, y: (image.naturalHeight - high / k) / 2, w: wide / k, h: high / k }, spot, over(colorOf(cs.backgroundColor), this.ground), this.share)
        if (op && op !== 'unreadable') this.put(op)
        continue
      }
      const stops = [...layer.matchAll(/(rgba?\([^)]*\)|(?:color|oklch|oklab|lab|lch|hsla?)\([^)]*\)|#[0-9a-f]{3,8})(?:\s+(-?[\d.]+)(%|px))?/gi)].map(([, css, at, unit]) => ({ color: colorOf(css), at: at === undefined ? null : unit === '%' ? Number(at) / 100 : null }))
      if (stops.length < 2) continue
      const solid = (): Color => { const a = stops.reduce((sum, s) => sum + s.color[3], 0) || 1, of = (k: number): number => stops.reduce((sum, s) => sum + s.color[k] * s.color[3], 0) / a; return [of(0), of(1), of(2), a / stops.length] }
      if (layer.startsWith('radial')) {
        const [cx, cy] = (/at\s+([\d.]+)%\s+([\d.]+)%/.exec(layer) ?? [0, 50, 50]).slice(1).map(v => Number(v) / 100), r = Math.max(whole.w, whole.h) * 0.6
        if (stops[stops.length - 1].color[3] > 0.02) this.put(['fill', plate(box, radii.length ? radii : [0, 0, 0, 0]), hexOf(stops[stops.length - 1].color, opacity)])
        if (stops[0].color[3] > 0.02) this.put(['glows', [n(whole.x + whole.w * cx), n(whole.y + whole.h * cy)], n(r), hexOf(stops[0].color, opacity)])
        continue
      }
      // A small or a rounded one is seen as one color, and a pattern as its tint.
      if (!layer.startsWith('linear') || radii.some(r => r > 5) || Math.min(box.w, box.h) < 14) { const color = solid(); if (color[3] * opacity > 0.02) this.put(['fill', plate(box, radii.length ? radii : [0, 0, 0, 0]), hexOf(color, opacity)]); continue }
      const said = /^linear-gradient\(\s*(?:(-?[\d.]+)deg|to ([a-z ]+)|(-?[\d.]+)turn)?/.exec(layer), turn = said?.[1] ? Number(said[1]) : said?.[3] ? Number(said[3]) * 360 : { top: 0, right: 90, bottom: 180, left: 270 }[said?.[2]?.split(' ')[0] ?? 'bottom'] ?? 180
      const across = Math.abs(Math.sin(turn * Math.PI / 180)) > 0.71, back = across ? Math.sin(turn * Math.PI / 180) < 0 : Math.cos(turn * Math.PI / 180) > 0
      stops.forEach((stop, i) => { stop.at ??= i / (stops.length - 1) })
      const line = back ? stops.map(({ color, at }) => ({ color, at: 1 - at! })).reverse() : stops
      if (line[0].at! > 0.001) line.unshift({ ...line[0], at: 0 })
      if (line[line.length - 1].at! < 0.999) line.push({ ...line[line.length - 1], at: 1 })
      line.slice(1).forEach((stop, i) => {
        const from = line[i], start = from.at!, long = stop.at! - start
        if (long <= 0 || (from.color[3] * opacity < 0.01 && stop.color[3] * opacity < 0.01)) return
        const spot = meet(across ? { ...whole, x: whole.x + whole.w * start, w: whole.w * long } : { ...whole, y: whole.y + whole.h * start, h: whole.h * long }, box)
        if (spot.w > 0 && spot.h > 0) this.put(['fade', n(spot.x), n(spot.y), n(spot.w), n(spot.h), hexOf(from.color, opacity), hexOf(stop.color, opacity), across ? 1 : undefined])
      })
    }
  }

  /** An element that shows something of its own instead of what it holds: a picture, a canvas, a control. */
  private replaced(el: HTMLElement, cs: CSSStyleDeclaration, box: Box, opacity: number): boolean {
    const ink = hexOf(colorOf(cs.color), opacity)
    if (el instanceof HTMLImageElement || el instanceof HTMLCanvasElement) {
      const wide = el instanceof HTMLImageElement ? el.naturalWidth : el.width, high = el instanceof HTMLImageElement ? el.naturalHeight : el.height
      if (!wide || !high || meet(box, this.clip).h <= 2) return true
      const inner = { x: box.x + px(cs.borderLeftWidth) + px(cs.paddingLeft), y: box.y + px(cs.borderTopWidth) + px(cs.paddingTop), w: el.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight), h: el.clientHeight - px(cs.paddingTop) - px(cs.paddingBottom) }
      const k = cs.objectFit === 'cover' ? Math.max(inner.w / wide, inner.h / high) : cs.objectFit === 'contain' ? Math.min(inner.w / wide, inner.h / high) : 0
      const spot = k ? { x: inner.x + (inner.w - Math.min(inner.w, wide * k)) / 2, y: inner.y + (inner.h - Math.min(inner.h, high * k)) / 2, w: Math.min(inner.w, wide * k), h: Math.min(inner.h, high * k) } : inner
      // Only what the frame shows of it is worth its letters.
      const seen = meet(spot, this.clip), part = { w: k ? spot.w / k : wide, h: k ? spot.h / k : high }, left = (wide - part.w) / 2, top = (high - part.h) / 2
      if (seen.w <= 2 || seen.h <= 2) return true
      const op = pictured(el, { x: left + part.w * (seen.x - spot.x) / spot.w, y: top + part.h * (seen.y - spot.y) / spot.h, w: part.w * seen.w / spot.w, h: part.h * seen.h / spot.h }, seen, this.behind(el), this.share)
      if (op) this.put(op === 'unreadable' ? ['fill', plate(seen, [0, 0, 0, 0]), hexOf(colorOf(cs.color), 0.12 * opacity)] : op)
      return true
    }
    if (el instanceof HTMLInputElement && el.type === 'range') {
      const least = Number(el.min || 0), most = Number(el.max || 100), at = box.x + 8 + (box.w - 16) * (Number(el.value) - least) / Math.max(1e-9, most - least), y = n(box.y + box.h / 2), accent = cs.accentColor === 'auto' ? '#0075ff' : hexOf(colorOf(cs.accentColor))
      this.put(['line', `M${n(box.x + 3)} ${y}H${n(box.x + box.w - 3)}`, hexOf(colorOf(cs.color), 0.2 * opacity), 6]); this.put(['line', `M${n(box.x + 3)} ${y}H${n(at)}`, accent, 6]); this.put(['dots', [n(at), y], 8, accent])
      return true
    }
    if (el instanceof HTMLSelectElement || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
      if (el instanceof HTMLInputElement && /checkbox|radio/.test(el.type)) {
        const side = Math.min(box.w, box.h), at = { x: box.x, y: box.y, w: side, h: side }
        this.put(['line', plate(at, Array<number>(4).fill(el.type === 'radio' ? side / 2 : 2.5)), hexOf(colorOf(cs.color), 0.6 * opacity), 1])
        if (el.checked) this.put(el.type === 'radio' ? ['dots', [n(box.x + side / 2), n(box.y + side / 2)], n(side * 0.27), ink] : ['line', `M${n(box.x + side * 0.24)} ${n(box.y + side * 0.52)}l${n(side * 0.2)} ${n(side * 0.2)}l${n(side * 0.34)}-${n(side * 0.42)}`, ink, 1.6])
        return true
      }
      const words = el instanceof HTMLSelectElement ? el.selectedOptions[0]?.text ?? '' : el.value || el.placeholder, size = px(cs.fontSize)
      if (words && el.type !== 'hidden') this.put(['text', n(box.x + px(cs.borderLeftWidth) + px(cs.paddingLeft) + 2), n(box.y + box.h / 2 + size * 0.34), n(box.w - 12), 1, faceOf(cs), n(size), n(size), ink, words])
      return true
    }
    return ['IFRAME', 'VIDEO', 'OBJECT', 'EMBED', 'AUDIO', 'PROGRESS', 'METER'].includes(el.tagName)
  }

  /** The mark before an item of a list. */
  private marker(el: HTMLElement, cs: CSSStyleDeclaration, box: Box, opacity: number): void {
    const kind = cs.listStyleType
    if (kind === 'none') return
    const range = document.createRange()
    range.selectNodeContents(el)
    const first = [...range.getClientRects()].find(rect => rect.width > 1 && rect.height > 4)
    if (!first) return
    const own = getComputedStyle(el, '::marker'), color = hexOf(colorOf(own.color), opacity), size = px(cs.fontSize), y = first.top + first.height / 2, x = box.x + px(cs.borderLeftWidth) + px(cs.paddingLeft)
    if (y > this.clip.y + this.clip.h) return
    const mark = (op: Op): void => this.beside(x - size * 1.2, size * 2, y + size * 0.34, size, op)
    if (/disclosure/.test(kind)) mark(['fill', kind === 'disclosure-open' ? `M${n(x)} ${n(y - 2)}h8l-4 6z` : `M${n(x + 1)} ${n(y - 4)}v8l6-4z`, color])
    else if (/disc|circle|square/.test(kind)) mark(['dots', [n(x - size * 0.78), n(y + size * 0.04)], n(size * 0.17), color, ...(kind === 'circle' ? [1] : [])] as Op)
    else {
      const items = [...el.parentElement?.children ?? []].filter(each => each.tagName === 'LI'), place = (Number(el.parentElement?.getAttribute('start') ?? 1) || 1) + items.indexOf(el)
      const words = /alpha/.test(kind) ? String.fromCharCode((/upper/.test(kind) ? 64 : 96) + place) : /^".*"$/.test(kind) ? kind.slice(1, -1) : String(place)
      this.put(['text', n(x - size * 0.35), n(y + size * 0.34), 40, 1, faceOf(own.fontFamily ? own : cs), n(size), n(size), color, /^"/.test(kind) ? words : `${words}.`, 2])
    }
  }

  /** The words of a text node, a line at a time, each set to its width on the page. */
  private lines(node: Text, el: Element, cs: CSSStyleDeclaration, opacity: number): void {
    const range = document.createRange(), lines: Array<{ from: number; to: number; top: number }> = []
    const read = (from: number, to: number): DOMRectList => { range.setStart(node, from); range.setEnd(node, to); return range.getClientRects() }
    const add = (from: number, to: number, rect: DOMRect | undefined): boolean => {
      const line = lines[lines.length - 1]
      if (!rect || rect.top > this.clip.y + this.clip.h) return false
      if (line && Math.abs(rect.top - line.top) < rect.height * 0.4) line.to = to
      else lines.push({ from, to, top: rect.top })
      return true
    }
    for (const { index, 0: word } of node.data.matchAll(/\S+/g)) {
      const rects = read(index, index + word.length)
      // A word may break over a line's end, at a hyphen or anywhere.
      if (rects.length > 1 && Math.abs(rects[0].top - rects[rects.length - 1].top) > 2) { for (let i = index; i < index + word.length; i++) if (!add(i, i + 1, read(i, i + 1)[0])) break }
      else if (!add(index, index + word.length, rects[0])) break
    }
    for (const { from, to } of lines) {
      const words = node.data.slice(from, to).replace(/\s+/g, ' ')
      this.set(cs.textTransform === 'uppercase' ? words.toUpperCase() : cs.textTransform === 'lowercase' ? words.toLowerCase() : words, read(from, to)[0], el, cs, opacity)
    }
  }

  /** One line of words where the page has it. */
  private set(words: string, rect: DOMRect | undefined, el: Element, cs: CSSStyleDeclaration, opacity: number): void {
    if (!rect || rect.width < 0.5) return
    const y = rect.top + rect.height / 2
    if (y < this.clip.y || y > this.clip.y + this.clip.h + rect.height || rect.right < this.clip.x || rect.left > this.clip.x + this.clip.w) return
    const { size, up } = this.measure(cs, rect.height), svg = el instanceof SVGElement
    const shown = cs.backgroundClip === 'text' ? /(rgba?\([^)]*\)|(?:color|oklch|oklab)\([^)]*\))/.exec(cs.backgroundImage)?.[1] ?? cs.color : svg ? cs.fill : cs.color, color = colorOf(shown === 'none' ? cs.color : shown)
    if (color[3] * opacity < 0.03 || size < 1.5) return
    this.top = Math.min(this.top, rect.top)
    const ink = hexOf(color, opacity), base = rect.top + up
    // A label on a chart may be outlined in the ground's color, so that lines stop short of it.
    if (svg && cs.stroke !== 'none' && /^stroke/.test(cs.paintOrder)) this.put(['fill', plate({ x: rect.left - 1, y: base - size * 0.8, w: rect.width + 2, h: size * 0.95 }, [2, 2, 2, 2]), hexOf(colorOf(cs.stroke), opacity)])
    if (/small-caps/.test(cs.fontVariantCaps)) this.put(['caps', n(rect.left + rect.width / 2), n(base), n(rect.width), faceOf(cs), n(size), ink, cs.fontVariantCaps === 'all-small-caps' ? words.toLowerCase() : words, 1])
    else this.put(['set', n(rect.left), n(base), n(rect.width), faceOf(cs), n(size), ink, words])
    for (let each: Element | null = el; each && !svg; each = each.parentElement) {
      const own = getComputedStyle(each)
      if (/underline/.test(own.textDecorationLine)) { this.beside(rect.left - 1, rect.width + 2, base, size, ['line', `M${n(rect.left)} ${n(base + size * 0.13)}h${n(rect.width)}`, hexOf(colorOf(own.textDecorationColor), opacity), Math.max(0.7, n(size * 0.055))]); break }
      if (!/^inline/.test(own.display)) break
    }
  }
  /** The size letters really have where a line of them is `high`, and how far its base lies below its top. */
  private measure(cs: CSSStyleDeclaration, high: number): { size: number; up: number } {
    this.ruler.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`
    const { fontBoundingBoxAscent: up, fontBoundingBoxDescent: down } = this.ruler.measureText('x'), k = high / (Math.round(up) + Math.round(down) || high), scale = Math.abs(k - 1) < 0.08 ? 1 : k
    return { size: px(cs.fontSize) * scale, up: Math.round(up) * k }
  }

  /** The words of an SVG `text`, turned as it is. */
  words(el: Element, opacity: number): void {
    const text = el as SVGTextElement, m = text.getScreenCTM()
    if (!m || !text.getNumberOfChars()) return
    const turn = Math.atan2(m.b, m.a) * 180 / Math.PI + text.getRotationOfChar(0)
    if (Math.abs(turn) > 1) {
      const cs = getComputedStyle(text), k = Math.sqrt(Math.abs(m.a * m.d - m.b * m.c)), { x, y } = text.getStartPositionOfChar(0).matrixTransform(m), color = colorOf(cs.fill)
      if (x > -20 && x < this.w + 20 && y > -20 && y < this.h + 40) this.put(['set', n(x), n(y), n(text.getComputedTextLength() * k), faceOf(cs), n(px(cs.fontSize) * k), hexOf(color, opacity), (text.textContent ?? '').trim().replace(/\s+/g, ' '), Math.round(turn)])
      return
    }
    for (const walk = document.createTreeWalker(text, NodeFilter.SHOW_TEXT); walk.nextNode();) { const node = walk.currentNode as Text, holder = node.parentElement!; this.lines(node, holder, getComputedStyle(holder), opacity) }
  }

  /** Everything put down, back to front. */
  drawing(): Op[] { return joined(this.items.sort(byLayer).map(({ op }) => op)) }
}

const byLayer = (a: { key: readonly number[] }, b: { key: readonly number[] }): number => {
  for (let i = 0; i < Math.max(a.key.length, b.key.length); i++) { const d = (a.key[i] ?? -Infinity) - (b.key[i] ?? -Infinity); if (d) return d }
  return 0
}
/** Operations in their order, those alike that follow on each other made one. */
function joined(ops: readonly Op[]): Op[] {
  const out: Op[] = []
  for (const each of ops) {
    const op = [...each] as Op, last = out[out.length - 1]
    while (op[op.length - 1] === undefined) op.pop()
    // A minus sign parts two numbers by itself.
    if (op[0] === 'fill' || op[0] === 'line') op[1] = op[1].replace(/ -/g, '-')
    if (op[0] === 'fill' && last?.[0] === 'fill' && last[2] === op[2]) last[1] += op[1]
    else if (op[0] === 'line' && last?.[0] === 'line' && last[2] === op[2] && last[3] === op[3] && String(last[4]) === String(op[4])) last[1] += op[1]
    else if (op[0] === 'dots' && last?.[0] === 'dots' && last[2] === op[2] && last[3] === op[3] && last[4] === op[4]) last[1] = [...last[1], ...op[1]]
    else out.push(op)
  }
  return out
}

/** The first `h` of a page `w` wide, once its letters, pictures and scripts are there. */
export async function drawPage(w: number, h: number): Promise<Drawing> {
  await document.fonts.ready
  const root = document.documentElement, body = document.body
  solidify(root)
  const pictures = await gather(root), white: Color = [255, 255, 255, 1]
  const under = colorOf(getComputedStyle(root).backgroundColor), page = colorOf(getComputedStyle(body).backgroundColor)
  // A page that says it is made for the dark stands on the browser's own dark ground.
  const blank = /dark/.test(getComputedStyle(root).colorScheme) && matchMedia('(prefers-color-scheme: dark)').matches ? colorOf('#121212') : white, ground = over(under[3] > 0.01 ? under : page, blank)
  const heading = [...document.querySelectorAll('h1, h2')].find(el => el.checkVisibility() && el.textContent?.trim()), at = heading?.getBoundingClientRect()
  for (let share = 1; ; share *= 0.6) {
    const pen = new Pen(w, h, ground, pictures, share)
    pen.element(root)
    const drawing: Drawing = { w, h, heading: (heading?.textContent ?? document.title).trim().replace(/\s+/g, ' ').slice(0, 160), head: [n(at?.top ?? 0), n(at?.bottom ?? 0)], top: n(Math.min(h, Math.max(0, pen.top))), ground: hexOf(ground), ops: pen.drawing() }
    if (JSON.stringify(drawing).length < WEIGHT || share < 0.1) return drawing
  }
}
