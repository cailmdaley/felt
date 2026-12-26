// The Fleet Map on a phone's Home Screen: the land as the notes raised it,
// lit by the hour, with the threads that run glowing on it and a key of them
// below. A name goes to its thread in Rex, and the land to the map itself.
import { landSeen } from '../map/land/still.js'
import { dayOfYear } from '../map/land/climate.js'
import { isNightHour } from '../map/labels.js'
import type { Land } from '../map/land/raise.js'
import { seasonOf } from '../map/land/season.js'
import { hostOf, threadKey } from '../map/selection.js'
import { roseParts, SIGNS } from '../map/signs.js'
import type { AtlasLayout, PlacedCity, PlacedContinent } from '../map/types.js'
import { needsYou, nowView } from '../map/work.js'
import { cells, shoreline } from './cells.js'
import { chart } from './pigments.js'
import { clip, EDGE, plain, Sheet, STILL, type Box, type Frame, type Op, type Parts, type Subject, type View } from './scene.js'

const { min, max, ceil, floor, hypot, abs } = Math

interface Bounds { x0: number; z0: number; x1: number; z1: number }
/** A window on the world, `w` by `h` units: a unit is `upp` of the world, and the top left corner stands at (x, z). */
interface Window { x: number; z: number; w: number; h: number; upp: number }
/** The land seen in it, whose rim dissolves into the open sea, all of it `sea`. */
interface Ground extends Window { draw: Op[]; sea: string }
/** The ground of a world as it was last drawn, kept while the light on it is the same. */
const lit = new WeakMap<AtlasLayout, { light: number; ground: Ground }>()

/** A thread in the key, and what the map's own panel says of it. */
interface Listed { city: PlacedCity; meta: string; quote?: string | undefined }

/** The picture runs this far past the frame's sides, for a phone a little wider. */
const BLEED = 12
/** The cells the land is drawn in: as many as leave a phone room for the words and lights of every size. */
const CELLS = 18_000
/** The sea drawn round the whole world, in units of its picture. */
const SHELF = 40
/** The page all of it leads to, but for the threads of the key. */
const PAGE = 'map'

const boundsOf = (points: Iterable<{ x: number; z: number }>): Bounds => {
  const b = { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity }
  for (const { x, z } of points) { b.x0 = min(b.x0, x); b.x1 = max(b.x1, x); b.z0 = min(b.z0, z); b.z1 = max(b.z1, z) }
  return b
}
const overlaps = (a: Box, b: Box, pad = 0): boolean => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad
const live = (city: PlacedCity): boolean => city.state === 'ask' || city.state === 'working' || city.state === 'review'
const address = (city: PlacedCity): string => `${threadKey(city)}@${hostOf(city)}`
const diamond = (x: number, y: number, r: number): string => `M${(x - r).toFixed(1)} ${y.toFixed(1)}l${r} ${-r}l${r} ${r}l${-r} ${r}z`

export function map({ atlas, land }: { atlas: AtlasLayout; land: Land }, o: { now: number; hour: number }): Subject {
  // The light moves on every quarter of an hour.
  const { now } = o, hour = floor(o.hour * 4) / 4, ink = isNightHour(hour) ? chart.night : chart.day
  const threads = new Map(atlas.fibers.map(city => [threadKey(city), city])), needs = needsYou(atlas.fibers), working = atlas.fibers.filter(city => city.state === 'working')
  const busy = atlas.continents.map(({ id, name }) => ({ name, n: working.filter(city => city.continent === id).length })).filter(each => each.n).sort((a, b) => b.n - a.n)
  const asked = needs.length === 1 ? '1 needs you' : `${needs.length} need you`, said = listed()
  const day = dayOfYear(new Date(now)), light = day * 24 + hour, reach = boundsOf(atlas.tiles)
  return {
    lock: {
      count: working.length, word: 'working', head: `${working.length} working`, side: '',
      body: busy.length ? busy.map(({ name, n }) => `${name} ${n}`).join(', ') : 'Nothing is running', line: needs.length ? `${asked}, ${working.length} working` : `${working.length} working`,
    },
    places: STILL,
    view,
  }

  /** World units a point, for the whole world to fill `room`. */
  function fill(room: { w: number; h: number }): number { return max((reach.x1 - reach.x0 + 3) / room.w, (reach.z1 - reach.z0 + 3) / room.h) }
  /** The whole world in one picture for every frame, at the size of the frame that shows it largest, drawn once for as long as its light holds. */
  function world(): Ground {
    const held = lit.get(atlas)
    if (held?.light === light) return held.ground
    const upp = fill({ w: 314, h: 295 }), x = reach.x0 - SHELF * upp, z = reach.z0 - SHELF * upp, wide = (reach.x1 - reach.x0) / upp + 2 * SHELF, high = (reach.z1 - reach.z0) / upp + 2 * SHELF
    const cell = Math.sqrt((wide * high) / CELLS), columns = ceil(wide / cell), rows = ceil(high / cell), w = columns * cell, h = rows * cell
    const picture = landSeen(land, { x, z, cell: cell * upp, columns, rows }, { hour, season: seasonOf(day) }, [...atlas.plainFibers, ...atlas.fibers])
    const sea = dissolve(picture, columns, rows, SHELF / cell), sheet = new Sheet().put(cells(picture, columns, [0, 0, w, h])), path = coast(x, z, upp, w, h)
    if (path) sheet.put(['mark', 0, 0, 0.5, path, ink === chart.night ? '#8fb7c455' : '#f3e6c0b0', 1.9])
    const ground: Ground = { x, z, w, h, upp, draw: sheet.draw, sea }
    lit.set(atlas, { light, ground })
    return ground
  }
  /** Turns the picture's outer `shelf` cells bit by bit into the color its rim of sea has, which it answers. */
  function dissolve(rgb: Uint8Array, columns: number, rows: number, shelf: number): string {
    const rim = [0, 0, 0], away = (i: number, j: number): number => min(i, j, columns - 1 - i, rows - 1 - j)
    let seen = 0
    for (let j = 0; j < rows; j++) for (let i = 0; i < columns; i++) {
      const at = (j * columns + i) * 3
      if (away(i, j) > 1 || rgb[at + 2] <= rgb[at]) continue
      for (let c = 0; c < 3; c++) rim[c] += rgb[at + c]
      seen++
    }
    const sea = seen ? rim.map(v => Math.round(v / seen)) : [10, 44, 68]
    for (let j = 0; j < rows; j++) for (let i = 0; i < columns; i++) {
      const t = shelf ? min(1, away(i, j) / shelf) : 1, here = t * t * (3 - 2 * t), at = (j * columns + i) * 3
      if (here < 1) for (let c = 0; c < 3; c++) rgb[at + c] = Math.round(sea[c] + (rgb[at + c] - sea[c]) * here)
    }
    return `#${sea.map(v => v.toString(16).padStart(2, '0')).join('')}`
  }
  /** The coast, as crisp as the relief is soft: a pale rim of sand over the shelf's light. */
  function coast(x: number, z: number, upp: number, w: number, h: number): string {
    const step = 2, height = (u: number, v: number): number => {
      const a = ((u - land.x0) / land.size) * land.n - 0.5, b = ((v - land.z0) / land.size) * land.n - 0.5, i = floor(a), j = floor(b), p = a - i, q = b - j
      if (i < 0 || j < 0 || i > land.n - 2 || j > land.n - 2) return -1
      const at = land.height, k = j * land.n + i
      return (at[k] * (1 - p) + at[k + 1] * p) * (1 - q) + (at[k + land.n] * (1 - p) + at[k + land.n + 1] * p) * q
    }
    return shoreline((i, j) => height(x + i * step * upp, z + j * step * upp), ceil(w / step), ceil(h / step), step, 0.5)
  }

  function view(parts: Parts, frame: Frame): View {
    const { size, w, h } = frame, small = size === 'small', medium = size === 'medium', beside = medium || size === 'extraWide'
    // The key takes the frame's foot, or its right side where the frame is wide.
    const rows = small ? 0 : size === 'large' ? 2 : medium ? 3 : size === 'extraWide' ? 7 : 4, high = medium ? 48.6 : 45, foot = small ? 0 : rows * high + EDGE + 4
    const key: Box = beside ? { x: medium ? 138 : 380, y: 0, w: w - (medium ? 138 : 380), h } : { x: 0, y: h - foot, w, h: foot }, first = medium ? 8 : beside ? 30 : key.y + 4, inset = medium ? 14 : beside ? 30 : 16
    const top = small || medium ? 14 : 46, room: Box = { x: 14, y: top, w: (beside ? key.x : w) - 28, h: (beside || small ? h - 12 : key.y) - top - 4 }, upp = fill(room)
    const left = (reach.x0 + reach.x1) / 2 - (room.x + room.w / 2) * upp, above = (reach.z0 + reach.z1) / 2 - (room.y + room.h / 2) * upp
    // An old picture gives its age over the land, which darkens there.
    const shade = new Sheet().fade(-BLEED, 0, (beside ? key.x : w + BLEED) + BLEED, 52, ink('--hud-ink', 0.9), ink('--hud-ink', 0)).draw
    const ground = world(), X = (x: number): number => (x - left) / upp, Y = (z: number): number => (z - above) / upp
    const inside = (x: number, y: number, pad = 0): boolean => x > pad && x < (beside ? key.x : w) - pad && y > pad && y < (beside || small ? h : key.y) - pad
    const sheet = new Sheet().rect(-BLEED, 0, w + 2 * BLEED, h, ground.sea).use(X(ground.x), Y(ground.z), parts.of('land', () => ground.draw), ground.upp / upp), names: Box[] = [], taken: Box[] = small ? [] : [{ x: 0, y: 0, w, h: top - 6 }]
    if (small) sheet.fade(-BLEED, h - 74, w + 2 * BLEED, 74, ink('--hud-ink', 0), ink('--hud-ink', 0.92))
    else if (beside) sheet.fade(key.x - 26, 0, 52, h, ink('--hud-ink', 0), ink('--hud-ink'), 1).rect(key.x + 26, 0, w - key.x + BLEED, h, ink('--hud-ink'))
    else {
      sheet.fade(-BLEED, 0, w + 2 * BLEED, 62, ink('--hud-ink', 0.62), ink('--hud-ink', 0)).fade(-BLEED, key.y - 34, w + 2 * BLEED, 38, ink('--hud-ink', 0), ink('--hud-ink'))
      sheet.rect(-BLEED, key.y + 4, w + 2 * BLEED, h - key.y - 4, ink('--hud-ink'))
    }
    if (!beside && !small) compass()
    lights()
    // The two small frames are too far off for names: there the land is a picture.
    if (!small && !medium) letters()
    if (small) {
      const count = needs.length || working.length
      sheet.text(16, h - 34, 60, 'book 600', 32, ink(needs.length ? '--hud-gold' : '--hud'), String(count)).text(16, h - 16, w - 32, 'book 600', 17, ink('--hud'), needs.length === 1 ? 'needs you' : needs.length ? 'need you' : 'working')
      return sheet.view(ink('--hud-ink'), sheet.rest(frame, PAGE).taps, [16, 28, w - 32, ink('--hud'), 0], [], shade)
    }
    const fresh = medium ? [] : title()
    said.slice(0, rows).forEach((each, i) => {
      const y = first + i * high
      sheet.use(key.x, y, row(each)).tap(beside ? key.x + inset - 8 : EDGE, y, (beside ? key.w - inset + 8 : w - EDGE) - EDGE, high, 'open', address(each.city))
    })
    if (!said.length) sheet.text(key.x + inset, first + 26, key.w - 32, 'book 400 italic', 15, ink('--hud-muted'), 'Nothing is running.')
    return sheet.view(ink('--hud-ink'), sheet.rest(frame, PAGE).taps, [16, medium ? 28 : 32, 126, ink('--hud'), 0], fresh, shade)

    /** What waits on the human, and the sign that the map is a tap away; and, answered, what runs. */
    function title(): Op[] {
      const y = 33, halo = ink('--hud-ink')
      sheet.onward(w - 18, y - 6, ink(needs.length ? '--hud-gold' : '--hud-muted'))
      if (needs.length) sheet.text(w - 30, y - 1, 130, 'book 600', 15, ink('--hud-gold'), `◆ ${asked}`, { align: 2, halo })
      return new Sheet().caps(16, y, 170, 'book 500', 21, ink('--hud'), `${working.length} working`, 0, halo).draw
    }

    /** A thread of the key: its sign, its name, and what it asks or where it stands; a long name takes that line too. */
    function row({ city, meta, quote }: Listed): string {
      const right = key.w - 16
      return parts.of(`row:${threadKey(city)}:${inset}:${right}`, () => {
        const sheet = new Sheet().rule(inset, 0, right - inset, ink('--hud', 0.14)), [where = '', ...rest] = meta.split(' · '), age = !medium && rest.length && /^\d|now$/.test(rest[rest.length - 1]) ? rest[rest.length - 1] : ''
        const left = inset + 25, wide = right - left - (age ? 38 : 0), size = medium ? 16 : 14.5, long = city.name.length * size * 0.47 > wide
        const words = quote ? clip(plain(quote), 90) : long || city.name.toLowerCase().startsWith(where.toLowerCase()) ? '' : where, lines = words || !long ? 1 : 2
        const base = words || lines > 1 ? high / 2 - 4 : high / 2 + 5, lead = medium ? 19 : 17
        sheet.use(inset + 9, base - 5, sign(city)).text(left, base, wide, medium ? 'book 600' : 'book 500', size, ink(city.state === 'ask' ? '--hud-gold' : '--hud'), city.name, { lines, lead })
        if (age) sheet.text(right, base, 34, 'mono 400', 12, ink('--hud-muted'), age, { align: 2 })
        return sheet.text(left, base + lead, right - left, medium ? 'book 600' : 'book 400 italic', medium ? 16 : 13, ink('--hud-muted'), words).draw
      })
    }
    /** The building the land shows for a thread's state, round (0, 0). */
    function sign(city: PlacedCity): string {
      const name = city.state === 'ask' ? 'asking' : city.state === 'working' ? 'working' : city.state === 'resting' ? 'resting' : undefined
      return parts.of(`sign:${name ?? city.state}`, () => {
        if (!name) return city.state === 'review' ? [['fill', diamond(0, 0, 5), ink('--map-review')]] : new Sheet().ring(0, 0, 4, ink('--hud-muted')).draw
        const k = 0.62, [outline, shade] = SIGNS[name], color = city.state === 'ask' ? ink('--hud-gold') : ink('--hud')
        return [['mark', -16 * k, -16 * k, k, shade, `${color}55`], ['mark', -16 * k, -16 * k, k, outline, color, 1.9]]
      })
    }

    /** Where threads run the land glows, and one that waits on the human stands in a beam. */
    function lights(): void {
      const shining = atlas.fibers.filter(live).map(city => ({ city, x: X(city.x), y: Y(city.z) })).filter(({ x, y }) => inside(x, y, 2)), scale = small ? 0.75 : 1
      const all = (state: string): number[] => shining.filter(each => each.city.state === state).flatMap(({ x, y }) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10])
      for (const [state, glow, r, halo, core] of [['review', 8, 1.6, '#a8e6da70', '#d8f5ee'], ['working', 15, 2, '#ffc766b8', '#fff6d8']] as const) {
        const at = all(state)
        if (at.length) sheet.put(['glows', at, glow * scale, halo], ['dots', at, r * scale, core])
      }
      for (const { x, y } of shining.filter(each => each.city.state === 'ask')) {
        const tall = min(y - 4, small ? 60 : 130)
        sheet.fade(x - 5, y - tall, 10, tall, '#ff9d8a00', '#ff9d8a50').fade(x - 1.3, y - tall, 2.6, tall, '#ffd3c600', '#ffe4dbee').glow(x, y, 20 * scale, '#ff8f78d0').put(['fill', diamond(x, y, 4.2 * scale), '#fff1ea'])
      }
    }

    /** The names of the lands, first those that ask and then the widest, each where it fits: on its land, else over or under it. */
    function letters(): void {
      const asking = (land: PlacedContinent): number => needs.filter(city => city.continent === land.id).length
      for (const land of [...atlas.continents].sort((a, b) => Number(asking(b) > 0) - Number(asking(a) > 0) || b.land - a.land)) {
        const asks = asking(land), size = land.land > 400 ? 17 : land.land > 90 ? 15 : 14, y = Y(land.z), away = land.reach / upp
        const spot = settle(X(land.x), y + size * 0.35, land.name.length * size * 0.66 + (asks ? 22 : 0), size, [0, -size * 1.3, size * 1.3, -away - 4, away + size, -size * 2.6, size * 2.6], land.land > 40 ? 2 : 1)
        if (spot) letter(spot.x, spot.y, land.name, size, land.shared ? '#ffdb95' : '#fbf4e2', asks)
      }
    }
    function letter(x: number, y: number, words: string, size: number, color: string, asks: number): void {
      // The lights dim behind a name.
      const wide = words.length * size * 0.6 + (asks ? 26 : 0), steps = max(1, Math.round(wide / size)), dim = Array.from({ length: steps }, (_, i) => [Math.round(x + (steps > 1 ? (i / (steps - 1) - 0.5) * wide : 0)), Math.round(y - size * 0.35)])
      sheet.put(['glows', dim.flat(), Math.round(size * 1.15), ink('--hud-ink', 0.62)]).caps(x - (asks ? 10 : 0), y, 170, 'book 600', size, color, words, 1, ink('--hud-ink'))
      if (!asks) return
      const right = x + words.length * size * 0.33 - 4
      sheet.put(['fill', diamond(right + 6, y - size * 0.32, 4), '#ffbe66']).text(right + 12, y, 20, 'mono 700', size - 1, '#ffbe66', String(asks), { halo: ink('--hud-ink') })
    }
    function fits(box: Box): boolean {
      return box.x > 12 && box.x + box.w < (beside ? key.x + 4 : w - 12) && box.y > 6 && box.y + box.h < (beside || small ? h - 6 : key.y - 2) && !names.some(each => overlaps(each, box, 3)) && !taken.some(each => overlaps(each, box))
    }
    /** The first of the places down `steps` from (x, y) where a name of this width stands clear, nudged in from the frame's sides. */
    function settle(x: number, y: number, width: number, size: number, steps: readonly number[], nudges: number): { x: number; y: number } | null {
      const side = (beside ? key.x + 2 : w - 14) - width / 2 - 2
      for (const step of steps) for (let n = 0; n < nudges * 2 - 1; n++) {
        const at = min(side, max(14 + width / 2, x + (n ? (n % 2 ? 26 : -26) : 0))), box = { x: at - width / 2, y: y + step - size, w: width, h: size * 1.3 }
        if (abs(at - x) > 70 || !fits(box)) continue
        names.push(box)
        return { x: at, y: y + step }
      }
      return null
    }

    /** The rose stands in the widest open sea. */
    function compass(): void {
      const side = 58
      let best: { x: number; y: number; clear: number } | null = null
      for (let y = top + 6; y + side < key.y - 6; y += 12) for (let x = 14; x + side < w - 12; x += 12) {
        let clear = Infinity
        for (const tile of atlas.tiles) clear = min(clear, hypot(X(tile.x) - x - side / 2, Y(tile.z) - y - side / 2))
        if (!best || clear > best.clear) best = { x, y, clear }
      }
      if (!best || best.clear < side * 0.72) return
      taken.push({ x: best.x - 2, y: best.y - 2, w: side + 4, h: side + 4 })
      sheet.use(best.x, best.y, parts.of('rose', () => roseParts().map(({ part, d }): Op => part === 'ring' || part === 'ticks'
        ? ['mark', 0, 0, 1, d, ink('--hud', 0.6), 1.5]
        : ['mark', 0, 0, 1, d, part.startsWith('north') ? ink('--hud-gold', part.endsWith('light') ? 1 : 0.7) : ink('--hud', part === 'light' ? 0.85 : 0.4)])), side / 100)
    }
  }

  /** The open threads of the fleet, those that wait on the human first, as the map's own panel lists them. */
  function listed(): Listed[] {
    return nowView(atlas, { href: () => '', inRex: false }, { visit: null, started: [], now }).sections.flatMap(section => section.rows).flatMap(({ target, meta, quote }): Listed[] => {
      const city = target.kind === 'thread' ? threads.get(target.id) : undefined
      return city && city.state !== 'closed' ? [{ city, meta, quote }] : []
    })
  }
}
