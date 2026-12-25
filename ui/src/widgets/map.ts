// The Fleet Map on a phone's Home Screen: the land as the notes raised it,
// lit by the hour, with the threads that run glowing on it and a key of them
// below. A tap on land goes closer; a name goes to its thread in Rex.
import { landSeen } from '../map/land/still.js'
import { dayOfYear } from '../map/land/climate.js'
import { isNightHour } from '../map/labels.js'
import type { Land } from '../map/land/raise.js'
import { seasonOf } from '../map/land/season.js'
import { hostOf, selectionView, threadKey, type SelectionContext } from '../map/selection.js'
import { roseParts, SIGNS } from '../map/signs.js'
import type { AtlasLayout, PlacedCity, PlacedContinent } from '../map/types.js'
import { needsYou, nowView } from '../map/work.js'
import { cells, shoreline } from './cells.js'
import { chart } from './pigments.js'
import { clip, FINGER, footed, GAP, lastPage, nearest, place, placed, plain, rolled, Sheet, type Box, type Frame, type Leaves, type Op, type Parts, type Rows, type Subject, type Tap, type View } from './scene.js'

const { min, max, ceil, floor, hypot, abs } = Math

interface Bounds { x0: number; z0: number; x1: number; z1: number }
/** A window on the world, `w` by `h` units: a unit is `upp` of the world, and the top left corner stands at (x, z). */
interface Window { x: number; z: number; w: number; h: number; upp: number }
/** The land seen in it, whose outer `shelf` units dissolve into the open sea, all of it `sea`. */
interface Ground extends Window { name: string; draw: Op[]; shelf: number; sea: string }
/** The grounds of a world as they were last drawn, each kept while the light on it is the same: going closer and back again draws none twice. */
const lit = new WeakMap<AtlasLayout, { light: number; grounds: Map<string, Ground> }>()

/** A thread in the key, and what the map's own panel says of it. */
interface Listed { city: PlacedCity; meta: string; quote?: string | undefined }

/** The picture runs this far past the frame's sides, for a phone a little wider. */
const BLEED = 12
/** The most cells a ground is drawn in, so that two of them and their words go into what a phone keeps; and the finest worth drawing, in units. */
const MOST_CELLS = 14_000, FINEST = 2.2
/** The sea drawn round the whole world, in units of its picture. */
const SHELF = 40
/** The closest look: any nearer and the land shows the grid it was raised on. */
const CLOSEST = 0.085
/** A finger's width. */
const REACH = 45
/** The whole world, as a place. */
const WORLD = 'world'

const boundsOf = (points: Iterable<{ x: number; z: number }>): Bounds => {
  const b = { x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity }
  for (const { x, z } of points) { b.x0 = min(b.x0, x); b.x1 = max(b.x1, x); b.z0 = min(b.z0, z); b.z1 = max(b.z1, z) }
  return b
}
const overlaps = (a: Box, b: Box, pad = 0): boolean => a.x < b.x + b.w + pad && b.x < a.x + a.w + pad && a.y < b.y + b.h + pad && b.y < a.y + a.h + pad
const live = (city: PlacedCity): boolean => city.state === 'ask' || city.state === 'working' || city.state === 'review'
const address = (city: PlacedCity): string => `${threadKey(city)}@${hostOf(city)}`
/** The place's own note, which every host of the fleet can show; none where it is only a directory. */
const noteOf = (uid: string | undefined): string | undefined => uid && /^[0-9A-HJKMNP-TV-Z]{26}$/.test(uid) ? `${uid}@` : undefined
const diamond = (x: number, y: number, r: number): string => `M${(x - r).toFixed(1)} ${y.toFixed(1)}l${r} ${-r}l${r} ${r}l${-r} ${r}z`

export function map(world: { atlas: AtlasLayout; land: Land }, o: { now: number; hour: number }): Subject {
  // The light moves on every quarter of an hour.
  const { atlas, land } = world, { now } = o, hour = floor(o.hour * 4) / 4, ink = isNightHour(hour) ? chart.night : chart.day
  const threads = new Map(atlas.fibers.map(city => [threadKey(city), city])), needs = needsYou(atlas.fibers), working = atlas.fibers.filter(city => city.state === 'working')
  const busy = atlas.continents.map(({ id, name }) => ({ name, n: working.filter(city => city.continent === id).length })).filter(each => each.n).sort((a, b) => b.n - a.n)
  const asked = needs.length === 1 ? '1 needs you' : `${needs.length} need you`, keys = new Map<string, Listed[]>()
  const day = dayOfYear(new Date(now)), light = day * 24 + hour
  const grounds = lit.get(atlas)?.light === light ? lit.get(atlas)!.grounds : new Map<string, Ground>()
  lit.set(atlas, { light, grounds })
  return {
    lock: {
      count: working.length, word: 'working', head: `${working.length} working`, side: '',
      body: busy.length ? busy.map(({ name, n }) => `${name} ${n}`).join(', ') : 'Nothing is running', line: needs.length ? `${asked}, ${working.length} working` : `${working.length} working`,
    },
    leaves,
  }

  function boundsOfLand(id: string): Bounds { return boundsOf(id === WORLD ? atlas.tiles : atlas.tiles.filter(tile => tile.continent === id)) }
  /** World units a point, for a land to fill `room`. */
  function fill(reach: Bounds, room: { w: number; h: number }): number { return max(CLOSEST, (reach.x1 - reach.x0 + 3) / room.w, (reach.z1 - reach.z0 + 3) / room.h) }

  /** The land in a window, drawn once for as long as its light holds. */
  function groundOf(name: string, window: Window, shelf: number): Ground {
    const held = grounds.get(name)
    if (held) return held
    const { x, z, upp } = window, cell = max(FINEST, Math.sqrt((window.w * window.h) / MOST_CELLS)), columns = ceil(window.w / cell), rows = ceil(window.h / cell), w = columns * cell, h = rows * cell
    const picture = landSeen(land, { x, z, cell: cell * upp, columns, rows }, { hour, season: seasonOf(day) }, [...atlas.plainFibers, ...atlas.fibers])
    const sea = dissolve(picture, columns, rows, shelf / cell), sheet = new Sheet().put(cells(picture, columns, [0, 0, w, h])), path = coast(x, z, upp, w, h)
    if (path) sheet.put(['mark', 0, 0, 0.5, path, ink === chart.night ? '#8fb7c455' : '#f3e6c0b0', 1.9])
    const ground: Ground = { ...window, name, draw: sheet.draw, w, h, shelf, sea }
    grounds.set(name, ground)
    return ground
  }
  /** The whole world in one picture for every frame, at the size of the frame that shows it largest. */
  function worldGround(): Ground {
    const reach = boundsOfLand(WORLD), upp = fill(reach, { w: 314, h: 295 })
    return groundOf(WORLD, { x: reach.x0 - SHELF * upp, z: reach.z0 - SHELF * upp, w: (reach.x1 - reach.x0) / upp + 2 * SHELF, h: (reach.z1 - reach.z0) / upp + 2 * SHELF, upp }, SHELF)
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

  function leaves(parts: Parts, frame: Frame, at: string): Leaves {
    const { size, w, h } = frame, small = size === 'small', medium = size === 'medium', beside = medium || size === 'extraWide'
    // The key takes the frame's foot, or its right side where the frame is wide.
    const held = size === 'large' ? 2 : 4, foot = small ? 0 : held * FINGER + 12, key: Box = beside ? { x: medium ? 138 : 380, y: 0, w: w - (medium ? 138 : 380), h } : { x: 0, y: h - foot, w, h: foot }
    const top = small || medium ? 14 : 52, inset = medium ? 18 : beside ? 30 : 16, turning = { x: w - 8 - FINGER, y: h - 8 - FINGER, w: FINGER, h: FINGER }
    const rows: Rows = medium ? footed({ ...key, y: 12, h: h - 12 }, 48, 26) : beside ? footed({ ...key, y: 46, h: h - 46 }, FINGER)
      : { window: { x: 0, y: key.y + 4, w, h: held * FINGER }, high: FINGER, fits: held, back: { ...turning, y: turning.y - GAP - FINGER }, on: turning }
    const scenes = new Map<string, ReturnType<typeof look>>(), looked = (id: string): ReturnType<typeof look> => { const seen = scenes.get(id) ?? look(id); scenes.set(id, seen); return seen }
    const wanted = placed(at), id = !small && atlas.continents.some(each => each.id === wanted.list) ? wanted.list : WORLD
    const lists = [...new Set([id, WORLD])].map(list => [list, lastPage(small ? 1 : listed(list).length, rows)] as const), first = place(id, id === wanted.list ? min(lists[0][1], wanted.page) : 0)
    return { first, home: place(WORLD, 0), near: small ? [] : nearest(lists, first), view }

    function view(name: string): View {
      const { list, page } = placed(name), { under, taps } = looked(list), over = new Sheet()
      if (small) {
        const count = needs.length || working.length
        over.text(16, h - 34, 60, 'book 600', 32, ink(needs.length ? '--hud-gold' : '--hud'), String(count)).text(16, h - 16, w - 32, 'book 600', 17, ink('--hud'), needs.length === 1 ? 'needs you' : needs.length ? 'need you' : 'working')
        if (needs[0]) over.tap(8, 8, w - 16, h - 16, { open: address(needs[0]) })
        return { ground: ink('--hud-ink'), under, over: over.draw, asOf: [20, 31, 0, ink('--hud'), ink('--hud-ink', 0.86), 0], taps: over.taps }
      }
      const shown = listed(list)
      over.taps.push(...taps)
      const roll = shown.length ? rolled(parts, over, size, {
        rows, name: list, page, count: shown.length, row: i => row(list, shown[i]), ink: ink('--hud-gold'), ground: alpha => ink('--hud-ink', alpha),
        tap: (i, box) => { over.tap(key.x + inset - 8, box.y, (beside ? w - 8 : rows.on.x - 2) - key.x - inset + 8, box.h, { open: address(shown[i].city) }) },
      }) : undefined
      if (!shown.length) over.text(key.x + inset, rows.window.y + 26, key.w - 48, 'book 400 italic', 15, ink('--hud-muted'), list === WORLD ? 'Nothing is running.' : 'No thread is open here.', { lines: 2 })
      return { ground: ink('--hud-ink'), under, roll, over: over.draw, asOf: medium ? [20, 31, 0, ink('--hud'), ink('--hud-ink', 0.86), 0] : [w - 16, 33, 2, ink('--hud-muted'), ink('--hud-ink', 0.94), 122], taps: over.taps }
    }

    /** The place's name, and what stands there to be done. */
    function title(sheet: Sheet, list: string): void {
      if (small || medium) return
      const here = atlas.continents.find(each => each.id === list), x = key.x + inset, y = 34, right = w - 16
      const thread = here && atlas.fibers.find(city => city.id === here.id), own = thread ? address(thread) : noteOf(atlas.regions.find(region => region.id === here?.id)?.uid)
      if (here) sheet.put(['line', `M${x + 7} ${y - 13}l-6 6l6 6`, ink('--hud-gold'), 2]).tap(x - 8, 8, min(190, 60 + here.name.length * 14), FINGER, { to: place(WORLD, 0) })
      sheet.caps(x + (here ? 17 : 0), y, 170, 'book 500', 23, ink('--hud'), here?.name ?? 'World', 0, ink('--hud-ink'))
      if (here && own) sheet.text(right, y - 1, 120, 'book 600', 15, ink('--hud-gold'), 'Open in Rex ›', { align: 2, halo: ink('--hud-ink') }).tap(right - 108, 8, 116, FINGER, { open: own })
      else if (needs.length) sheet.text(right, y - 1, 130, 'book 600', 15, ink('--hud-gold'), `◆ ${asked}`, { align: 2, halo: ink('--hud-ink') })
      else sheet.text(right, y - 1, 120, 'book 500', 15, ink('--hud-muted'), `${working.length} working`, { align: 2, halo: ink('--hud-ink') })
    }

    /** A thread of the key: its sign, its name, and what it asks or where it stands; a long name takes that line too. */
    function row(list: string, { city, meta, quote }: Listed): string {
      const right = beside ? key.w - 16 : rows.on.x - 4
      return parts.of(`row:${list}:${threadKey(city)}:${inset}:${right}`, () => {
        const sheet = new Sheet().rule(inset, 0, right - inset, ink('--hud', 0.14)), [where = '', ...rest] = meta.split(' · '), age = !medium && rest.length && /^\d|now$/.test(rest[rest.length - 1]) ? rest[rest.length - 1] : ''
        const left = inset + 25, wide = right - left - (age ? 38 : 0), size = medium ? 16 : 14.5, long = city.name.length * size * 0.47 > wide
        const words = quote ? clip(plain(quote), 90) : long || city.name.toLowerCase().startsWith(where.toLowerCase()) ? '' : where, lines = words || !long ? 1 : 2
        const middle = rows.high / 2, base = words || lines > 1 ? middle - 4 : middle + 5, lead = medium ? 19 : 17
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

    /** A place in this frame: the land with its lights and names, and where a finger on it leads. */
    function look(id: string): { under: string; taps: Tap[] } {
      const here = atlas.continents.find(each => each.id === id), reach = boundsOfLand(id)
      const room: Box = { x: 14, y: top, w: (beside ? key.x : w) - 28, h: (beside || small ? h - 12 : key.y) - top - 4 }, upp = fill(reach, room)
      const left = (reach.x0 + reach.x1) / 2 - (room.x + room.w / 2) * upp, above = (reach.z0 + reach.z1) / 2 - (room.y + room.h / 2) * upp
      // Close to, what lies next to the land fills the frame.
      const ground = here ? groundOf(`${id}:${size}`, { x: left - BLEED * upp, z: above, w: beside ? key.x + 26 + BLEED : w + 2 * BLEED, h: beside ? h : key.y + 6, upp }, 0) : worldGround(), k = ground.upp / upp
      const X = (x: number): number => (x - left) / upp, Y = (z: number): number => (z - above) / upp
      const inside = (x: number, y: number, pad = 0): boolean => x > pad && x < (beside ? key.x : w) - pad && y > pad && y < (beside || small ? h : key.y) - pad
      /** Whether a place in the world shows in the picture. */
      const drawn = ({ x, z }: { x: number; z: number }): boolean => { const u = (x - ground.x) / ground.upp, v = (z - ground.z) / ground.upp; return min(u, v, ground.w - u, ground.h - v) > ground.shelf / 2 }
      const sheet = new Sheet().rect(-BLEED, 0, w + 2 * BLEED, h, ground.sea).use(X(ground.x), Y(ground.z), parts.of(`land:${ground.name}`, () => ground.draw), k), names: Box[] = [], taken: Box[] = small ? [] : [{ x: 0, y: 0, w, h: top - 6 }]
      if (small) sheet.fade(-BLEED, h - 74, w + 2 * BLEED, 74, ink('--hud-ink', 0), ink('--hud-ink', 0.92))
      else if (beside) sheet.fade(key.x - 26, 0, 52, h, ink('--hud-ink', 0), ink('--hud-ink'), 1).rect(key.x + 26, 0, w - key.x + BLEED, h, ink('--hud-ink'))
      else {
        sheet.fade(-BLEED, 0, w + 2 * BLEED, 62, ink('--hud-ink', 0.62), ink('--hud-ink', 0)).fade(-BLEED, key.y - 34, w + 2 * BLEED, 38, ink('--hud-ink', 0), ink('--hud-ink'))
        sheet.rect(-BLEED, key.y + 4, w + 2 * BLEED, h - key.y - 4, ink('--hud-ink'))
      }
      if (!here && !beside && !small) compass()
      const shown = lights()
      // The two small frames are too far off for names: there the land is a picture.
      if (!small && !medium) here ? close(here) : wide()
      if (!small) sheet.taps.push(...tiles())
      title(sheet, id)
      return { under: parts.of(`under:${size}:${id}`, () => sheet.draw), taps: sheet.taps }

      /** Where threads run the land glows, and one that waits on the human stands in a beam. */
      function lights(): Array<{ city: PlacedCity; x: number; y: number }> {
        const shining = atlas.fibers.filter(city => live(city) && drawn(city)).map(city => ({ city, x: X(city.x), y: Y(city.z) })).filter(({ x, y }) => inside(x, y, 2)), scale = here ? 1.25 : small ? 0.75 : 1
        const all = (state: string): number[] => shining.filter(each => each.city.state === state).flatMap(({ x, y }) => [Math.round(x * 10) / 10, Math.round(y * 10) / 10])
        for (const [state, glow, r, halo, core] of [['review', 8, 1.6, '#a8e6da70', '#d8f5ee'], ['working', 15, 2, '#ffc766b8', '#fff6d8']] as const) {
          const at = all(state)
          if (at.length) sheet.put(['glows', at, glow * scale, halo], ['dots', at, r * scale, core])
        }
        const asking = shining.filter(each => each.city.state === 'ask')
        for (const { x, y } of asking) {
          const tall = min(y - 4, small ? 60 : 130)
          sheet.fade(x - 5, y - tall, 10, tall, '#ff9d8a00', '#ff9d8a50').fade(x - 1.3, y - tall, 2.6, tall, '#ffd3c600', '#ffe4dbee').glow(x, y, 20 * scale, '#ff8f78d0').put(['fill', diamond(x, y, 4.2 * scale), '#fff1ea'])
        }
        return [...asking, ...shining.filter(each => each.city.state === 'working'), ...shining.filter(each => each.city.state === 'review')]
      }

      /** The names of the lands, first those that ask and then the widest, each where it fits: on its land, else over or under it. */
      function wide(): void {
        const asking = (land: PlacedContinent): number => needs.filter(city => city.continent === land.id).length
        for (const land of [...atlas.continents].sort((a, b) => Number(asking(b) > 0) - Number(asking(a) > 0) || b.land - a.land)) {
          const asks = asking(land), size = land.land > 400 ? 17 : land.land > 90 ? 15 : 14, y = Y(land.z), away = land.reach / upp
          const spot = settle(X(land.x), y + size * 0.35, land.name.length * size * 0.66 + (asks ? 22 : 0), size, [0, -size * 1.3, size * 1.3, -away - 4, away + size, -size * 2.6, size * 2.6], land.land > 40 ? 2 : 1)
          if (spot) letter(spot.x, spot.y, land.name, size, land.shared ? '#ffdb95' : '#fbf4e2', asks)
        }
      }
      /** A land close to: its threads by name beside their lights, then its larger countries, faintly, and what lies next to it. */
      function close(land: PlacedContinent): void {
        for (const { city, x, y } of shown) {
          if (city.continent !== land.id && city.state !== 'ask') continue
          const words = clip(city.name, 24), size = 12, width = words.length * size * 0.54 + 4
          const spot = [[x + 8, y + 4], [x - 8 - width, y + 4], [x - width / 2, y - 9], [x - width / 2, y + 18]].find(([bx, by]) => fits({ x: bx, y: by - size, w: width, h: size + 4 }))
          if (!spot) continue
          names.push({ x: spot[0], y: spot[1] - size, w: width, h: size + 4 })
          sheet.text(spot[0], spot[1], width + 14, 'book 600', size, city.state === 'ask' ? '#ffd9cd' : '#fbf4e2', words, { halo: ink('--hud-ink') })
        }
        for (const country of atlas.regions.filter(region => region.continent === land.id && region.depth === 1).sort((a, b) => b.mass - a.mass).slice(0, 14)) {
          const spot = settle(X(country.x), Y(country.z), country.name.length * 8.7, 14, [0, -16, 16, -30, 30], 1)
          if (spot) sheet.caps(spot.x, spot.y, 150, 'book 500', 14, '#faf0d6c0', country.name, 1, ink('--hud-ink'))
        }
        for (const other of atlas.continents) {
          if (other.id === land.id || !drawn(other)) continue
          const spot = settle(X(other.x), Y(other.z), other.name.length * 9.6, 14, [0, -18, 18], 1)
          if (spot) letter(spot.x, spot.y, other.name, 14, other.shared ? '#ffdb95' : '#fbf4e2', 0)
        }
      }
      function letter(x: number, y: number, words: string, size: number, color: string, asks: number): void {
        sheet.caps(x - (asks ? 10 : 0), y, 170, 'book 600', size, color, words, 1, ink('--hud-ink'))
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

      /** The table in finger-wide tiles. Far off, land goes closer; close to, a light opens its thread and the ground its country's own note. */
      function tiles(): Tap[] {
        const wide = (beside ? key.x : w) - 16, high = (beside ? h - 8 : key.y) - top, across = floor(wide / REACH), down = floor(high / REACH), tw = wide / across, th = high / down
        // Whose land each tile holds, and how much of it.
        const held: Array<Map<string, number>> = Array.from({ length: across * down }, () => new Map())
        for (const tile of atlas.tiles) {
          const i = floor((X(tile.x) - 8) / tw), j = floor((Y(tile.z) - top) / th)
          if (i < 0 || j < 0 || i >= across || j >= down || !drawn(tile)) continue
          const name = here && tile.continent === here.id ? `in:${tile.area}` : tile.continent, at = held[j * across + i]
          at.set(name, (at.get(name) ?? 0) + 1)
        }
        const owner = held.map(at => [...at].sort((a, b) => b[1] - a[1])[0]?.[0])
        // A small land keeps the tile that holds most of it, so that none is out of reach.
        if (!here) for (const { id } of [...atlas.continents].sort((a, b) => b.land - a.land)) {
          if (owner.includes(id)) continue
          const best = held.map((at, n) => [n, at.get(id) ?? 0]).filter(([n, much]) => much && owner.filter(each => each === owner[n]).length > 1).sort((a, b) => b[1] - a[1])[0]
          if (best) owner[best[0]] = id
        }
        const board = new Sheet(), countries = new Map(atlas.regions.map(region => [region.id, region.uid]))
        const to = (i: number, j: number): { to?: string | undefined; open?: string | undefined } => {
          const cx = 8 + (i + 0.5) * tw, cy = top + (j + 0.5) * th, name = owner[j * across + i]
          const near = here ? shown.filter(({ x, y }) => abs(x - cx) <= tw / 2 && abs(y - cy) <= th / 2).sort((a, b) => Number(b.city.state === 'ask') - Number(a.city.state === 'ask') || hypot(a.x - cx, a.y - cy) - hypot(b.x - cx, b.y - cy))[0] : undefined
          if (near) return { open: address(near.city) }
          if (!name) return {}
          return name.startsWith('in:') ? { open: noteOf(countries.get(name.slice(3))) } : { to: place(name, 0) }
        }
        for (let j = 0; j < down; j++) for (let i = 0; i < across; i++) {
          const what = to(i, j)
          let run = 1
          // Neighbors that lead to one place are one target.
          while (i + run < across && (what.to || what.open) && JSON.stringify(to(i + run, j)) === JSON.stringify(what)) run++
          board.tap(8 + i * tw, top + j * th, run * tw, th, what)
          i += run - 1
        }
        return board.taps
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
  }

  /** The key of a place: its open threads, those that wait on the human first. */
  function listed(id: string): Listed[] {
    const held = keys.get(id)
    if (held) return held
    const context: SelectionContext = { href: () => '', inRex: false }
    const said = id === WORLD ? nowView(atlas, context, { visit: null, started: [], now }) : selectionView({ isContinent: true, id } as Parameters<typeof selectionView>[0], atlas, context)!
    const rows = said.sections.flatMap(section => section.rows).flatMap(({ target, meta, quote }): Listed[] => {
      const city = target.kind === 'thread' ? threads.get(target.id) : undefined
      return city && city.state !== 'closed' ? [{ city, meta, quote }] : []
    })
    keys.set(id, rows)
    return rows
  }
}
