// The board's own pigments, read out of its style sheets, for a surface that
// has no style sheet of its own. A token means here what it means on the
// board, in either appearance.
import paletteCss from '../board/palette.css?raw'
import mapCss from '../map/map.css?raw'

type Tokens = Map<string, string>

/** The custom properties each of `selectors` sets, a later one over an earlier. */
function tokens(css: string, selectors: readonly string[]): Tokens {
  const out: Tokens = new Map()
  const blocks = [...css.replace(/\/\*[^]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.slice(selector.lastIndexOf(';') + 1).trim(), body }))
  for (const wanted of selectors) for (const { selector, body } of blocks) {
    if (selector !== wanted) continue
    for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(name, value.trim())
  }
  return out
}

type Rgba = [r: number, g: number, b: number, a: number]
const hex = (v: number): string => Math.round(Math.min(255, Math.max(0, v))).toString(16).padStart(2, '0')
const write = ([r, g, b, a]: Rgba): string => `#${hex(r)}${hex(g)}${hex(b)}${a < 0.999 ? hex(a * 255) : ''}`

/** The arguments of a CSS function, split at its own commas. */
function split(inner: string): string[] {
  const out = ['']
  let depth = 0
  for (const c of inner) {
    if (c === '(') depth++
    if (c === ')') depth--
    if (c === ',' && !depth) out.push('')
    else out[out.length - 1] += c
  }
  return out.map(each => each.trim())
}

function read(value: string, known: Tokens): Rgba {
  const text = value.trim()
  if (text === 'transparent') return [0, 0, 0, 0]
  if (text.startsWith('#')) {
    const digits = text.length < 6 ? text.slice(1).replace(/./g, d => d + d) : text.slice(1)
    const at = (i: number): number => parseInt(digits.slice(i, i + 2), 16)
    return [at(0), at(2), at(4), digits.length > 6 ? at(6) / 255 : 1]
  }
  const call = /^([\w-]+)\((.*)\)$/s.exec(text)
  if (call?.[1] === 'var') {
    const [name, fallback] = split(call[2])
    const found = known.get(name) ?? fallback
    if (found === undefined) throw new Error(`No pigment called ${name}`)
    return read(found, known)
  }
  if (call?.[1] === 'color-mix') {
    const [, ...parts] = split(call[2])
    const [a, b] = parts.map(part => { const share = /\s([\d.]+)%$/.exec(part); return { color: read(share ? part.slice(0, share.index) : part, known), share: share ? Number(share[1]) / 100 : undefined } })
    const p = a.share ?? 1 - (b.share ?? 0.5), q = b.share ?? 1 - p
    // Mixed as CSS does it: by premultiplied alpha.
    const alpha = a.color[3] * p + b.color[3] * q
    const mix = (i: 0 | 1 | 2): number => alpha ? (a.color[i] * a.color[3] * p + b.color[i] * b.color[3] * q) / alpha : 0
    return [mix(0), mix(1), mix(2), alpha / (p + q) * Math.min(1, p + q)]
  }
  throw new Error(`Not a pigment: ${text}`)
}

const pigments = (known: Tokens) => (name: string, alpha = 1): string => {
  const [r, g, b, a] = read(`var(${name})`, known)
  return write([r, g, b, a * alpha])
}
/** A named token as `#rrggbb`, thinned to `alpha`. */
export type Pigments = ReturnType<typeof pigments>

const DARK = ":root[data-ws-appearance='dark']"
/** The board's palette on paper, and on the night chart. */
export const board = { day: pigments(tokens(paletteCss, [':root'])), night: pigments(tokens(paletteCss, [':root', DARK])) }
/** The Fleet Map's lettering and the panel beside it. */
export const chart = { day: pigments(tokens(mapCss, ['.pg-map'])), night: pigments(tokens(mapCss, ['.pg-map', '.pg-map.night'])) }
