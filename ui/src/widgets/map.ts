// The Fleet Map on a phone's Home Screen: the land as the notes raised it,
// lit by the hour, with the threads that run glowing on it and a key of them
// below. A finger on a land goes closer to it, and the head leads to the map
// itself.
import { landSeen } from '../map/land/still.js'
import { dayOfYear } from '../map/land/climate.js'
import { isNightHour } from '../map/labels.js'
import type { Land } from '../map/land/raise.js'
import { seasonOf } from '../map/land/season.js'
import { roseParts, SIGNS } from '../map/signs.js'
import type { AtlasLayout, PlacedCity, PlacedContinent } from '../map/types.js'
import { hostOf, selectionView, threadKey } from '../map/selection.js'
import { needsYou, nowView } from '../map/work.js'
import { cells, shoreline } from './cells.js'
import { chart } from './pigments.js'
import { clip, EDGE, plain, Sheet, STILL, type Tap, type Box, type Frame, type Op, type Parts, type Subject, type View } from './scene.js'

const { min, max, ceil, floor, hypot, abs } = Math

interface Bounds { x0: number; z0: number; x1: number; z1: number }
/** A window on the world, `w` by `h` units: a unit is `upp` of the world, and the top left corner stands at (x, z). */
interface Window { x: number; z: number; w: number; h: number; upp: number }
/** The land seen in it, whose rim dissolves into the open sea, all of it `sea`. */
interface Ground extends Window { draw: Op[]; sea: string }
/** The grounds of a world as they were last drawn, each kept while the light on it is the same: the whole world, and the lands a finger went closer to. */
const lit = new WeakMap<AtlasLayout, { light: number; grounds: Map<string, Ground> }>()

/** A thread in the key, and what the map's own panel says of it. */
interface Listed { city: PlacedCity; meta: string; quote?: string | undefined }

/** The picture runs this far past the frame's sides, for a phone a little wider. */
const BLEED = 12
/** The cells the land is drawn in: as many as leave a phone room for the words and lights of every size. */
const CELLS = 18_000
/** The cells of a land close to, the finest worth drawing in units, and the closest look in world units a point: any nearer and the land shows the grid it was raised on. */
const CLOSE_CELLS = 13_000, FINEST = 2.2, CLOSEST = 0.085
/** A finger's width. */
const REACH = 45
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
  const asked = needs.length === 1 ? '1 needs you' : `${needs.length} need you`, keys = new Map<string, Listed[]>()
  const day = floor(dayOfYear(new Date(now))), light = day * 24 + hour, whole = boundsOf(atlas.tiles)
  const grounds = lit.get(atlas)?.light === light ? lit.get(atlas)!.grounds : new Map<string, Ground>()
  lit.set(atlas, { light, grounds })
  const landOf = (place: string): PlacedContinent | undefined => atlas.continents.find(each => each.id === place)
  return {
    lock: {
      count: working.length, word: 'working', head: `${working.length} working`, side: '',
      body: busy.length ? busy.map(({ name, n }) => `${name} ${n}`).join(', ') : 'Nothing is running', line: needs.length ? `${asked}, ${working.length} working` : `${working.length} working`,
      open: PAGE,
    },
    places: STILL,
    knows: place => !!landOf(place),
    // A land close to is a picture of its own, drawn once a finger asks for it.
    ahead: place => !landOf(place),
    view,
  }

  /** World units a point, for a land to fill `room`. */
  function fill(reach: Bounds, room: { w: number; h: number }): number { return max(CLOSEST, (reach.x1 - reach.x0 + 3) / room.w, (reach.z1 - reach.z0 + 3) / room.h) }
  /** The whole world in one picture for every frame, at the size of the frame that shows it largest. */
  function world(): Ground {
    const upp = fill(whole, { w: 314, h: 295 }), window = { x: whole.x0 - SHELF * upp, z: whole.z0 - SHELF * upp, w: (whole.x1 - whole.x0) / upp + 2 * SHELF, h: (whole.z1 - whole.z0) / upp + 2 * SHELF, upp }
    return groundOf('', window, SHELF, Math.sqrt((window.w * window.h) / CELLS))
  }
  /** The land in a window, whose outer `shelf` units dissolve into the sea, drawn once for as long as its light holds. */
  function groundOf(name: string, { x, z, w: wide, h: high, upp }: Window, shelf: number, cell: number): Ground {
    const held = grounds.get(name)
    if (held) return held
    const columns = ceil(wide / cell), rows = ceil(high / cell), w = columns * cell, h = rows * cell
    const picture = landSeen(land, { x, z, cell: cell * upp, columns, rows }, { hour, season: seasonOf(day) }, [...atlas.plainFibers, ...atlas.fibers])
    const sea = dissolve(picture, columns, rows, shelf / cell), sheet = new Sheet().put(cells(picture, columns, [0, 0, w, h])), path = coast(x, z, upp, w, h)
    if (path) sheet.put(['mark', 0, 0, 0.5, path, ink === chart.night ? '#8fb7c455' : '#f3e6c0b0', 1.9])
    const ground: Ground = { x, z, w, h, upp, draw: sheet.draw, sea }
    grounds.set(name, ground)
    return ground
  }
  /** Turns the picture's outer `shelf` cells bit by bit into the color its rim of sea has, which it answers. */
  function dissolve(rgb: Uint8Array, columns: number, rows: number, shelf: number): string {
    let rSum = 0, gSum = 0, bSum = 0, seen = 0
    for (let j = 0; j < rows; j++) {
      const dj = j < rows - 1 - j ? j : rows - 1 - j
      const rowOff = j * columns * 3
      for (let i = 0; i < columns; i++) {
        const di = i < columns - 1 - i ? i : columns - 1 - i
        if ((di < dj ? di : dj) > 1) continue
        const at = rowOff + i * 3
        if (rgb[at + 2] <= rgb[at]) continue
        rSum += rgb[at]; gSum += rgb[at + 1]; bSum += rgb[at + 2]
        seen++
      }
    }
    const sea0 = seen ? Math.round(rSum / seen) : 10
    const sea1 = seen ? Math.round(gSum / seen) : 44
    const sea2 = seen ? Math.round(bSum / seen) : 68
    if (shelf) {
      const invShelf = 1 / shelf
      for (let j = 0; j < rows; j++) {
        const dj = j < rows - 1 - j ? j : rows - 1 - j
        const rowOff = j * columns * 3
        for (let i = 0; i < columns; i++) {
          const di = i < columns - 1 - i ? i : columns - 1 - i
          const away = di < dj ? di : dj
          if (away >= shelf) continue
          const t = away * invShelf, here = t * t * (3 - 2 * t), at = rowOff + i * 3
          rgb[at] = Math.round(sea0 + (rgb[at] - sea0) * here)
          rgb[at + 1] = Math.round(sea1 + (rgb[at + 1] - sea1) * here)
          rgb[at + 2] = Math.round(sea2 + (rgb[at + 2] - sea2) * here)
        }
      }
    }
    return `#${sea0.toString(16).padStart(2, '0')}${sea1.toString(16).padStart(2, '0')}${sea2.toString(16).padStart(2, '0')}`
  }
  /** The coast, as crisp as the relief is soft: a pale rim of sand over the shelf's light. */
  function coast(x: number, z: number, upp: number, w: number, h: number): string {
    const step = 2, ln = land.n, ln2 = ln - 2, at = land.height
    const scale = (step * upp * ln) / land.size
    const ax0 = ((x - land.x0) * ln) / land.size - 0.5
    const bz0 = ((z - land.z0) * ln) / land.size - 0.5
    return shoreline((ci, cj) => {
      const a = ax0 + ci * scale, b = bz0 + cj * scale
      const i = floor(a), j = floor(b)
      if (i < 0 || j < 0 || i > ln2 || j > ln2) return -1
      const p = a - i, q = b - j, k = j * ln + i
      return (at[k] * (1 - p) + at[k + 1] * p) * (1 - q) + (at[k + ln] * (1 - p) + at[k + ln + 1] * p) * q
    }, ceil(w / step), ceil(h / step), step, 0.5)
  }

  function view(parts: Parts, frame: Frame, place: string): View {
    const { size, w, h } = frame, small = size === 'small', medium = size === 'medium', beside = medium || size === 'extraWide'
    // The smallest frame is too small to go closer in.
    const here = small ? undefined : landOf(place), reach = here ? boundsOf(atlas.tiles.filter(tile => tile.continent === here.id)) : whole, said = listed(here?.id ?? '')
    // The key takes the frame's foot, or its right side where the frame is wide.
    const rows = small ? 0 : size === 'large' ? 2 : medium ? 3 : size === 'extraWide' ? 7 : 4, high = medium ? 48.6 : 45, foot = small ? 0 : rows * high + EDGE + 4
    const key: Box = beside ? { x: medium ? 138 : 380, y: 0, w: w - (medium ? 138 : 380), h } : { x: 0, y: h - foot, w, h: foot }, first = medium ? 8 : beside ? 30 : key.y + 4, inset = medium ? 14 : beside ? 30 : 16
    const top = small || (medium && !here) ? 14 : 46, room: Box = { x: 14, y: top, w: (beside ? key.x : w) - 28, h: (beside || small ? h - 12 : key.y) - top - 4 }, upp = fill(reach, room)
    const left = (reach.x0 + reach.x1) / 2 - (room.x + room.w / 2) * upp, above = (reach.z0 + reach.z1) / 2 - (room.y + room.h / 2) * upp
    // An old picture gives its age over the land, which darkens there.
    const shade = new Sheet().fade(-BLEED, 0, (beside ? key.x : w + BLEED) + BLEED, 52, ink('--hud-ink', 0.9), ink('--hud-ink', 0)).draw
    // Close to, what lies next to the land fills the frame.
    const near: Window = { x: left - BLEED * upp, z: above, w: beside ? key.x + 26 + BLEED : w + 2 * BLEED, h: beside ? h : key.y + 6, upp }
    const ground = here ? groundOf(`${here.id}:${size}`, near, 0, max(FINEST, Math.sqrt((near.w * near.h) / CLOSE_CELLS))) : world(), X = (x: number): number => (x - left) / upp, Y = (z: number): number => (z - above) / upp
    const inside = (x: number, y: number, pad = 0): boolean => x > pad && x < (beside ? key.x : w) - pad && y > pad && y < (beside || small ? h : key.y) - pad
    const sheet = new Sheet().rect(-BLEED, 0, w + 2 * BLEED, h, ground.sea).use(X(ground.x), Y(ground.z), parts.of(`land:${here ? `${here.id}:${size}` : ''}`, () => ground.draw), ground.upp / upp), names: Box[] = [], taken: Box[] = small ? [] : [{ x: 0, y: 0, w, h: top - 6 }]
    if (small) sheet.fade(-BLEED, h - 74, w + 2 * BLEED, 74, ink('--hud-ink', 0), ink('--hud-ink', 0.92))
    else if (beside) sheet.fade(key.x - 26, 0, 52, h, ink('--hud-ink', 0), ink('--hud-ink'), 1).rect(key.x + 26, 0, w - key.x + BLEED, h, ink('--hud-ink'))
    else {
      sheet.fade(-BLEED, 0, w + 2 * BLEED, 62, ink('--hud-ink', 0.62), ink('--hud-ink', 0)).fade(-BLEED, key.y - 34, w + 2 * BLEED, 38, ink('--hud-ink', 0), ink('--hud-ink'))
      sheet.rect(-BLEED, key.y + 4, w + 2 * BLEED, h - key.y - 4, ink('--hud-ink'))
    }
    if (!beside && !small && !here) compass()
    const shown = lights()
    // The two small frames are too far off for names: there the land is a picture.
    if (here) close(here)
    else if (!small && !medium) letters()
    if (!small) sheet.taps.push(...tiles())
    if (small) {
      const count = needs.length || working.length
      sheet.text(16, h - 34, 60, 'book 600', 32, ink(needs.length ? '--hud-gold' : '--hud'), String(count)).text(16, h - 16, w - 32, 'book 600', 17, ink('--hud'), needs.length === 1 ? 'needs you' : needs.length ? 'need you' : 'working')
      return sheet.view(ink('--hud-ink'), sheet.rest(frame, PAGE).taps, [16, 28, w - 32, ink('--hud'), 0], [], shade)
    }
    const fresh = here ? heading(here) : medium ? [] : title()
    said.slice(0, rows).forEach((each, i) => {
      const y = first + i * high
      sheet.use(key.x, y, row(each)).tap(beside ? key.x + inset - 8 : EDGE, y, (beside ? key.w - inset + 8 : w - EDGE) - EDGE, high, 'open', address(each.city))
    })
    if (!said.length) sheet.text(key.x + inset, first + 26, key.w - 32, 'book 400 italic', 15, ink('--hud-muted'), here ? 'No thread is open here.' : 'Nothing is running.', { lines: 2 })
    return sheet.view(ink('--hud-ink'), sheet.rest(frame, PAGE).taps, [here ? 33 : 16, here ? 33 : medium ? 28 : 32, medium && here ? key.x - 40 : 126, ink('--hud'), 0], fresh, shade)

    /** What waits on the human, and the sign that the map is a tap away; and, answered, what runs. */
    function title(): Op[] {
      const y = 33, halo = ink('--hud-ink')
      sheet.onward(w - 18, y - 6, ink(needs.length ? '--hud-gold' : '--hud-muted'))
      if (needs.length) sheet.text(w - 30, y - 1, 130, 'book 600', 15, ink('--hud-gold'), `◆ ${asked}`, { align: 2, halo })
      return new Sheet().caps(16, y, 170, 'book 500', 21, ink('--hud'), `${working.length} working`, 0, halo).draw
    }

    /** The name of the land that a finger went closer to, the way back, and the way on to the map itself. */
    function heading(land: PlacedContinent): Op[] {
      const y = 33, right = beside ? key.x : w, halo = ink('--hud-ink')
      if (medium) sheet.fade(-BLEED, 0, key.x + BLEED, 52, ink('--hud-ink', 0.8), ink('--hud-ink', 0))
      sheet.put(['line', `M23 ${y - 12}l-5.5 5.5l5.5 5.5`, ink('--hud-gold'), 2]).tap(EDGE, EDGE, beside ? right - EDGE - 4 : right / 2, 38, 'back', '')
      if (!beside) sheet.onward(w - 18, y - 6, ink('--hud-muted'))
      return new Sheet().caps(33, y, right - 60, medium ? 'book 700' : 'book 500', medium ? 17 : 21, ink('--hud'), land.name, 0, halo).draw
    }

    /** The land in finger-wide tiles, neighbors that lead to one place made one: far off a finger goes closer to a land, and close to a light opens its thread. */
    function tiles(): Tap[] {
      const wide = (beside ? key.x : w) - 2 * EDGE, high = (beside ? h - EDGE : key.y) - top, across = floor(wide / REACH), down = floor(high / REACH), tw = wide / across, th = high / down
      const held = Array.from({ length: across * down }, () => new Map<string, number>())
      if (!here) for (const tile of atlas.tiles) {
        const i = floor((X(tile.x) - EDGE) / tw), j = floor((Y(tile.z) - top) / th)
        if (i >= 0 && j >= 0 && i < across && j < down) held[j * across + i].set(tile.continent, (held[j * across + i].get(tile.continent) ?? 0) + 1)
      }
      const owner = held.map((at, n) => {
        if (!here) return [...at].sort((a, b) => b[1] - a[1])[0]?.[0]
        const cx = EDGE + (n % across + 0.5) * tw, cy = top + (floor(n / across) + 0.5) * th
        const lamp = shown.filter(({ x, y }) => abs(x - cx) <= tw / 2 && abs(y - cy) <= th / 2).sort((a, b) => Number(b.city.state === 'ask') - Number(a.city.state === 'ask') || hypot(a.x - cx, a.y - cy) - hypot(b.x - cx, b.y - cy))[0]
        return lamp && address(lamp.city)
      })
      // A small land keeps the tile that holds most of it, so that none is out of reach.
      if (!here) for (const { id } of [...atlas.continents].sort((a, b) => b.land - a.land)) {
        if (owner.includes(id)) continue
        const best = held.map((at, n) => [n, at.get(id) ?? 0]).filter(([n, much]) => much && owner.filter(each => each === owner[n]).length > 1).sort((a, b) => b[1] - a[1])[0]
        if (best) owner[best[0]] = id
      }
      const board = new Sheet()
      for (let j = 0; j < down; j++) for (let i = 0, run = 1; i < across; i += run, run = 1) {
        const to = owner[j * across + i]
        while (i + run < across && owner[j * across + i + run] === to) run++
        if (to) board.tap(EDGE + i * tw, top + j * th, run * tw, th, here ? 'open' : 'on', to)
      }
      return board.taps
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
    function lights(): Array<{ city: PlacedCity; x: number; y: number }> {
      const shining = atlas.fibers.filter(live).map(city => ({ city, x: X(city.x), y: Y(city.z) })).filter(({ x, y }) => inside(x, y, 2)), scale = here ? 1.25 : small ? 0.75 : 1
      const all = (state: string): number[] => shining.filter(each => each.city.state === state).flatMap(({ x, y }) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10])
      for (const [state, glow, r, halo, core] of [['review', 8, 1.6, '#a8e6da70', '#d8f5ee'], ['working', 15, 2, '#ffc766b8', '#fff6d8']] as const) {
        const at = all(state)
        if (at.length) sheet.put(['glows', at, glow * scale, halo], ['dots', at, r * scale, core])
      }
      for (const { x, y } of shining.filter(each => each.city.state === 'ask')) {
        const tall = min(y - 4, small ? 60 : 130)
        sheet.fade(x - 5, y - tall, 10, tall, '#ff9d8a00', '#ff9d8a50').fade(x - 1.3, y - tall, 2.6, tall, '#ffd3c600', '#ffe4dbee').glow(x, y, 20 * scale, '#ff8f78d0').put(['fill', diamond(x, y, 4.2 * scale), '#fff1ea'])
      }
      return shining
    }

    /** A land close to: its threads by name beside their lights, then its larger countries, faintly. */
    function close(land: PlacedContinent): void {
      const rank = (city: PlacedCity): number => ['ask', 'working', 'review'].indexOf(city.state)
      for (const { city, x, y } of [...shown].sort((a, b) => rank(a.city) - rank(b.city))) {
        if (medium || (city.continent !== land.id && city.state !== 'ask')) continue
        const words = clip(city.name, 24), size = 12.5, width = words.length * size * 0.54 + 4
        const spot = [[x + 8, y + 4], [x - 8 - width, y + 4], [x - width / 2, y - 9], [x - width / 2, y + 18]].find(([bx, by]) => fits({ x: bx, y: by - size, w: width, h: size + 4 }))
        if (!spot) continue
        names.push({ x: spot[0], y: spot[1] - size, w: width, h: size + 4 })
        sheet.text(spot[0], spot[1], width + 14, 'book 600', size, city.state === 'ask' ? '#ffd9cd' : '#fbf4e2', words, { halo: ink('--hud-ink') })
      }
      for (const country of atlas.regions.filter(region => region.continent === land.id && region.depth === 1).sort((a, b) => b.mass - a.mass).slice(0, medium ? 0 : 14)) {
        const spot = settle(X(country.x), Y(country.z), country.name.length * 8.7, 14, [0, -16, 16, -30, 30], 1)
        if (spot) sheet.caps(spot.x, spot.y, 150, 'book 500', 14, '#faf0d6c0', country.name, 1, ink('--hud-ink'))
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

  /** The open threads of the fleet, or of one land, those that wait on the human first, as the map's own panels list them. */
  function listed(id: string): Listed[] {
    const held = keys.get(id), context = { href: () => '', inRex: false }
    if (held) return held
    const said = id ? selectionView({ isContinent: true, id } as Parameters<typeof selectionView>[0], atlas, context)! : nowView(atlas, context, { visit: null, started: [], now })
    const rows = said.sections.flatMap(section => section.rows).flatMap(({ target, meta, quote }): Listed[] => {
      const city = target.kind === 'thread' ? threads.get(target.id) : undefined
      return city && city.state !== 'closed' ? [{ city, meta, quote }] : []
    })
    keys.set(id, rows)
    return rows
  }
}
