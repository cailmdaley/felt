// The Fleet Map on a phone's Home Screen: the land as the notes raised it,
// lit by the hour, with the threads that run glowing on it and a key of them
// below. A tap on land goes closer; a name goes to its thread in Rex.
import { landSeen } from '../map/land/still.js'
import { dayOfYear } from '../map/land/climate.js'
import { isNightHour } from '../map/labels.js'
import type { Land } from '../map/land/raise.js'
import { seasonOf } from '../map/land/season.js'
import { hostOf, plural, selectionView, threadKey, type Row, type SelectionContext, type SelectionView } from '../map/selection.js'
import { roseParts, SIGNS } from '../map/signs.js'
import type { AtlasLayout, PlacedCity, PlacedContinent } from '../map/types.js'
import { needsYou, nowView } from '../map/work.js'
import { cells, shoreline } from './cells.js'
import { chart } from './pigments.js'
import { clip, pages, plain, plate, Sheet, type Face, type Frame, type Op, type Scene } from './scene.js'

const { min, max, ceil, floor, hypot, abs } = Math

/** As much of the world as the picture shows: world units a point, and the world at the frame's top left. */
interface Window { upp: number; x: number; z: number }
interface Box { x: number; y: number; w: number; h: number }
interface Bounds { x0: number; z0: number; x1: number; z1: number }

/** The picture runs this far past the frame's sides, for a phone a little wider. */
const BLEED = 12
/** The most cells a phone is asked to paint in one picture. */
const MOST_CELLS = 19_000
/** The closest look: any nearer and the land shows the grid it was raised on. */
const CLOSEST = 0.085
/** The most pages of the key that are drawn ahead. */
const MOST_PAGES = 4
/** A finger's width. */
const REACH = 45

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

export function mapScene(world: { atlas: AtlasLayout; land: Land }, o: { frame: Frame; now: number; hour: number; at?: string }): Scene {
  const { atlas, land } = world, { frame, now, hour } = o, { w, h } = frame, ink = isNightHour(hour) ? chart.night : chart.day
  const here = atlas.continents.find(c => c.id === o.at?.split('#')[0]), place = here?.id ?? 'world'
  const threads = new Map(atlas.fibers.map(city => [threadKey(city), city])), needs = needsYou(atlas.fibers)
  const scene: Scene = {
    v: 1, size: frame.size, at: now, first: `${place}#0`, views: {}, grounds: {},
    lock: { count: needs.length, word: needs.length === 1 ? 'needs you' : 'need you', lines: needs.length ? needs.slice(0, 2).map(city => city.name) : [plural(atlas.fibers.filter(c => c.state === 'working').length, 'thread working', 'threads working')] },
  }

  // The key takes the frame's foot, or its right side where the frame is wide.
  const small = frame.size === 'small', medium = frame.size === 'medium', beside = medium || frame.size === 'extraWide'
  const line = medium ? 48 : 35, foot = small ? 0 : beside ? h : (frame.size === 'large' ? 2 : 5) * line + 28
  const key: Box = beside ? { x: medium ? 138 : 380, y: 0, w: w - (medium ? 138 : 380), h } : { x: 0, y: h - foot, w, h: foot }
  const top = small || medium ? 14 : 52
  const table: Box = beside ? { x: 0, y: 0, w: key.x + 26, h } : { x: 0, y: 0, w, h: small ? h : key.y + 34 }

  const reach = boundsOf(here ? atlas.tiles.filter(tile => tile.continent === here.id) : atlas.tiles)
  const room: Box = { x: 14, y: top, w: (beside ? key.x : w) - 28, h: (beside || small ? h - 12 : key.y) - top - 4 }
  const upp = max(CLOSEST, (reach.x1 - reach.x0 + 3) / room.w, (reach.z1 - reach.z0 + 3) / room.h)
  const seen: Window = { upp, x: (reach.x0 + reach.x1) / 2 - (room.x + room.w / 2) * upp, z: (reach.z0 + reach.z1) / 2 - (room.y + room.h / 2) * upp }
  const X = (x: number): number => (x - seen.x) / upp, Y = (z: number): number => (z - seen.z) / upp
  const inside = (x: number, y: number, pad = 0): boolean => x > pad && x < (beside ? key.x : w) - pad && y > pad && y < (beside || small ? h : key.y) - pad

  const ground = new Sheet('')
  const picture: Box = { x: -BLEED, y: 0, w: table.w + BLEED * (beside ? 1 : 2), h: table.h }, cell = Math.sqrt((picture.w * picture.h) / MOST_CELLS), columns = ceil(picture.w / cell), rows = ceil(picture.h / cell)
  const season = seasonOf(dayOfYear(new Date(now))), view = { x: seen.x + picture.x * upp, z: seen.z + picture.y * upp, cell: cell * upp, columns, rows }
  ground.put(cells(landSeen(land, view, { hour, season }, [...atlas.plainFibers, ...atlas.fibers]), columns, [picture.x, picture.y, columns * cell, rows * cell]))
  shore()
  if (small) ground.fade(-BLEED, h - 74, w + 2 * BLEED, 74, ink('--hud-ink', 0), ink('--hud-ink', 0.92))
  else if (beside) ground.fade(key.x - 26, 0, 52, h, ink('--hud-ink', 0), ink('--hud-ink'), 1).rect(key.x + 26, 0, w - key.x + BLEED, h, ink('--hud-ink'))
  else {
    ground.fade(-BLEED, 0, w + 2 * BLEED, 62, ink('--hud-ink', 0.62), ink('--hud-ink', 0)).fade(-BLEED, key.y - 30, w + 2 * BLEED, 64, ink('--hud-ink', 0), ink('--hud-ink'))
    ground.rect(-BLEED, key.y + 34, w + 2 * BLEED, h - key.y - 34, ink('--hud-ink'))
  }
  const names: Box[] = [], taken: Box[] = small ? [] : [{ x: 0, y: 0, w, h: top - 6 }]
  if (!here && !beside && !small) compass()
  const shown = lights()
  // The two small frames are too far off for names: there the land is a picture.
  if (!small && !medium) here ? close(here) : wide()
  scene.grounds[place] = ground.draw

  const spots = small ? [] : tiles()
  const context: SelectionContext = { href: () => '', inRex: false }
  const said: SelectionView = here ? selectionView({ isContinent: true, id: here.id } as Parameters<typeof selectionView>[0], atlas, context)! : nowView(atlas, context, { visit: null, started: [], now })
  const listed = said.sections.flatMap(section => section.rows).filter(row => row.target.kind === 'thread' && threads.get(row.target.id)?.state !== 'closed')
  const wanted = small ? 1 : beside ? floor((h - (medium ? 17 : 62)) / line) : floor((foot - 28) / line)
  const split = pages(listed, wanted), views = small ? 1 : min(split.length, MOST_PAGES)
  for (let at = 0; at < views; at++) {
    const sheet = new Sheet(ink('--hud-ink'))
    sheet.over = place
    title(sheet)
    if (small) glance(sheet)
    else {
      sheet.taps.push(...spots)
      legend(sheet, split[at], at, views)
    }
    scene.views[`${place}#${at}`] = sheet.view()
  }
  return scene

  /** The coast, as crisp as the relief is soft: a pale rim of sand over the shelf's light. */
  function shore(): void {
    const step = 2, across = ceil(picture.w / step), down = ceil(picture.h / step)
    const height = (u: number, v: number): number => {
      const x = ((u - land.x0) / land.size) * land.n - 0.5, y = ((v - land.z0) / land.size) * land.n - 0.5, i = floor(x), j = floor(y), a = x - i, b = y - j
      if (i < 0 || j < 0 || i > land.n - 2 || j > land.n - 2) return -1
      const p = land.height, k = j * land.n + i
      return (p[k] * (1 - a) + p[k + 1] * a) * (1 - b) + (p[k + land.n] * (1 - a) + p[k + land.n + 1] * a) * b
    }
    const path = shoreline((i, j) => height(view.x + i * step * upp, view.z + j * step * upp), across, down, step, 0.5)
    if (path) ground.put(['mark', picture.x, picture.y, 0.5, path, ink === chart.night ? '#8fb7c455' : '#f3e6c0b0', 1.7])
  }

  /** Where threads run the land glows, and one that waits on the human stands in a beam. */
  function lights(): Array<{ city: PlacedCity; x: number; y: number }> {
    const order: Record<string, number> = { review: 0, working: 1, ask: 2 }
    const lit = atlas.fibers.filter(live).map(city => ({ city, x: X(city.x), y: Y(city.z) })).filter(({ x, y }) => inside(x, y, 2)).sort((a, b) => order[a.city.state] - order[b.city.state])
    for (const { city, x, y } of lit) {
      const size = here ? 1.25 : small ? 0.75 : 1
      if (city.state === 'ask') {
        const tall = min(y - 4, small ? 60 : 130)
        ground.fade(x - 5, y - tall, 10, tall, '#ff9d8a00', '#ff9d8a50').fade(x - 1.3, y - tall, 2.6, tall, '#ffd3c600', '#ffe4dbee').glow(x, y, 20 * size, '#ff8f78d0').put(['fill', diamond(x, y, 4.2 * size), '#fff1ea'])
      } else if (city.state === 'working') ground.glow(x, y, 15 * size, '#ffc766b8').disc(x, y, 2 * size, '#fff6d8')
      else ground.glow(x, y, 8 * size, '#a8e6da70').disc(x, y, 1.6 * size, '#d8f5ee')
    }
    return lit.reverse()
  }

  /** The names of the lands, first those that ask and then the widest, each where it fits: on its land, else over or under it. */
  function wide(): void {
    const asking = (land: PlacedContinent): number => needs.filter(city => city.continent === land.id).length
    for (const land of [...atlas.continents].sort((a, b) => Number(asking(b) > 0) - Number(asking(a) > 0) || b.land - a.land)) {
      const asks = asking(land), size = land.land > 400 ? 17 : land.land > 90 ? 15 : 14
      const color = land.shared ? '#ffdb95' : '#fbf4e2', x = X(land.x), y = Y(land.z), away = land.reach / upp
      const wideness = land.name.length * size * 0.66 + (asks ? 22 : 0)
      const spot = settle(x, y + size * 0.35, wideness, size, [0, -size * 1.3, size * 1.3, -away - 4, away + size, -size * 2.6, size * 2.6], land.land > 40 ? 2 : 1)
      if (!spot) continue
      letter(spot.x, spot.y, land.name, size, color, asks)
    }
  }

  /** A land close to: its threads by name beside their lights, then its larger countries, faintly. */
  function close(land: PlacedContinent): void {
    for (const { city, x, y } of shown) {
      if (city.continent !== land.id && city.state !== 'ask') continue
      const words = clip(city.name, 24), size = 12, width = words.length * size * 0.54 + 4
      const right = x + 8, left = x - 8 - width, spot = [[right, y + 4], [left, y + 4], [x - width / 2, y - 9], [x - width / 2, y + 18]].find(([bx, by]) => fits({ x: bx, y: by - size, w: width, h: size + 4 }))
      if (!spot) continue
      claim({ x: spot[0], y: spot[1] - size, w: width, h: size + 4 })
      ground.text(spot[0], spot[1], width + 14, 'book 600', size, city.state === 'ask' ? '#ffd9cd' : '#fbf4e2', words, { halo: ink('--hud-ink') })
    }
    const countries = atlas.regions.filter(region => region.continent === land.id && region.depth === 1).sort((a, b) => b.mass - a.mass).slice(0, 14)
    for (const country of countries) {
      const size = 14, spot = settle(X(country.x), Y(country.z), country.name.length * size * 0.62, size, [0, -16, 16, -30, 30], 1)
      if (spot) ground.caps(spot.x, spot.y, 150, 'book 500', size, '#faf0d6c0', country.name, 1, ink('--hud-ink'))
    }
    for (const other of atlas.continents) {
      if (other.id === land.id) continue
      const spot = settle(X(other.x), Y(other.z), other.name.length * 9.6, 14, [0, -18, 18], 1)
      if (spot) letter(spot.x, spot.y, other.name, 14, other.shared ? '#ffdb95' : '#fbf4e2', 0)
    }
  }

  function letter(x: number, y: number, words: string, size: number, color: string, asks: number): void {
    ground.caps(x - (asks ? 10 : 0), y, 170, 'book 600', size, color, words, 1, ink('--hud-ink'))
    if (asks) {
      const right = x + words.length * size * 0.33 - 4
      ground.put(['fill', diamond(right + 6, y - size * 0.32, 4), '#ffbe66']).text(right + 12, y, 20, 'mono 700', size - 1, '#ffbe66', String(asks), { halo: ink('--hud-ink') })
    }
  }
  function fits(box: Box): boolean {
    return box.x > 12 && box.x + box.w < (beside ? key.x + 4 : w - 12) && box.y > 6 && box.y + box.h < (beside || small ? h - 6 : key.y - 2) && !names.some(each => overlaps(each, box, 3)) && !taken.some(each => overlaps(each, box))
  }
  function claim(box: Box): void { names.push(box) }
  /** The first of the places down `steps` from (x, y) where a name of this width stands clear, nudged in from the frame's sides. */
  function settle(x: number, y: number, width: number, size: number, steps: readonly number[], nudges: number): { x: number; y: number } | null {
    const side = (beside ? key.x + 2 : w - 14) - width / 2 - 2
    for (const step of steps) for (let k = 0; k < nudges * 2 - 1; k++) {
      const at = min(side, max(14 + width / 2, x + (k ? (k % 2 ? 26 : -26) : 0))), box = { x: at - width / 2, y: y + step - size, w: width, h: size * 1.3 }
      if (abs(at - x) > 70 || !fits(box)) continue
      claim(box)
      return { x: at, y: y + step }
    }
    return null
  }

  /** The table in finger-wide tiles. Far off, land goes closer; close to, a light opens its thread and the ground its country's own note. */
  function tiles(): Sheet['taps'] {
    const wide = (beside ? key.x : w) - 16, high = (beside ? h - 8 : key.y) - top, across = floor(wide / REACH), down = floor(high / REACH), tw = wide / across, th = high / down
    // Whose land each tile holds, and how much of it.
    const held: Array<Map<string, number>> = Array.from({ length: across * down }, () => new Map())
    for (const tile of atlas.tiles) {
      const i = floor((X(tile.x) - 8) / tw), j = floor((Y(tile.z) - top) / th)
      if (i < 0 || j < 0 || i >= across || j >= down) continue
      const name = here && tile.continent === here.id ? `in:${tile.area}` : tile.continent, at = held[j * across + i]
      at.set(name, (at.get(name) ?? 0) + 1)
    }
    const most = (at: Map<string, number>): string | undefined => [...at].sort((a, b) => b[1] - a[1])[0]?.[0]
    const owner = held.map(most)
    // A small land keeps the tile that holds most of it, so that none is out of reach.
    if (!here) for (const { id } of [...atlas.continents].sort((a, b) => b.land - a.land)) {
      if (owner.includes(id)) continue
      const best = held.map((at, k) => [k, at.get(id) ?? 0]).filter(([k, n]) => n && owner.filter(each => each === owner[k]).length > 1).sort((a, b) => b[1] - a[1])[0]
      if (best) owner[best[0]] = id
    }
    const sheet = new Sheet(''), countries = new Map(atlas.regions.map(region => [region.id, region.uid]))
    const to = (i: number, j: number): { to?: string; open?: string } => {
      const cx = 8 + (i + 0.5) * tw, cy = top + (j + 0.5) * th, name = owner[j * across + i]
      const near = here ? shown.filter(({ x, y }) => abs(x - cx) <= tw / 2 && abs(y - cy) <= th / 2).sort((a, b) => Number(b.city.state === 'ask') - Number(a.city.state === 'ask') || hypot(a.x - cx, a.y - cy) - hypot(b.x - cx, b.y - cy))[0] : undefined
      if (near) return { open: address(near.city) }
      if (!name) return {}
      return name.startsWith('in:') ? { open: noteOf(countries.get(name.slice(3))) } : { to: `${name}#0` }
    }
    for (let j = 0; j < down; j++) for (let i = 0; i < across; i++) {
      const what = to(i, j)
      let run = 1
      // Neighbors that lead to one place are one target.
      while (i + run < across && (what.to || what.open) && JSON.stringify(to(i + run, j)) === JSON.stringify(what)) run++
      sheet.tap(8 + i * tw, top + j * th, run * tw, th, what)
      i += run - 1
    }
    return sheet.taps
  }

  function title(sheet: Sheet): void {
    const x = beside ? key.x + 30 : 16, y = 34
    if (small || medium) {
      sheet.stale = [['fill', plate(12, 14, 118, 24, 7), ink('--hud-ink', 0.86)]]
      sheet.asOf = [20, 31, 0, ink('--hud')]
      return
    }
    const thread = here ? atlas.fibers.find(city => city.id === here.id) : undefined, own = thread ? address(thread) : noteOf(atlas.regions.find(region => region.id === here?.id)?.uid)
    if (here) sheet.put(['line', `M${x + 7} ${y - 13}l-6 6l6 6`, ink('--hud-gold'), 2])
    sheet.caps(x + (here ? 17 : 0), y, 170, 'book 500', 23, ink('--hud'), here?.name ?? 'World', 0, ink('--hud-ink'))
    if (here) sheet.tap(x - 8, 8, min(190, 60 + here.name.length * 14), 44, { to: 'world#0' })
    const working = (here ? here.fibers ?? atlas.fibers.filter(c => c.continent === here.id) : atlas.fibers).filter(c => c.state === 'working').length
    const asks = here ? needs.filter(c => c.continent === here.id).length : needs.length
    const right = w - 16, held = sheet.draw.length
    sheet.asOf = [right, y - 1, 2, ink('--hud-muted')]
    if (here && own) {
      sheet.text(right, y - 1, 120, 'book 600', 15, ink('--hud-gold'), 'Open in Rex ›', { align: 2, halo: ink('--hud-ink') })
      sheet.tap(right - 108, 8, 116, 44, { open: own })
    } else if (asks) {
      const words = asks === 1 ? '1 needs you' : `${asks} need you`
      sheet.text(right, y - 1, 130, 'book 600', 15, ink('--hud-gold'), `◆ ${words}`, { align: 2, halo: ink('--hud-ink') })
    } else sheet.text(right, y - 1, 120, 'book 500', 15, ink('--hud-muted'), `${working} working`, { align: 2, halo: ink('--hud-ink') })
    // Once the picture is old, its age stands where the count was.
    sheet.fresh = sheet.draw.splice(held)
  }

  /** The key: each thread's sign, its name, and where it stands. */
  function legend(sheet: Sheet, rows: readonly Row[], at: number, of: number): void {
    const x = beside ? key.x + (medium ? 18 : 30) : 16, right = w - 16, first = beside ? (medium ? 9 : 54) : key.y + 10
    rows.forEach((row, i) => {
      const city = row.target.kind === 'thread' ? threads.get(row.target.id) : undefined
      if (!city) return
      const y = first + i * line, turn = of > 1 && i === rows.length - 1 && at < of ? 58 : 0
      if (i) sheet.rule(x, y, right - x, ink('--hud', 0.14))
      mark(sheet, city, x + 9, y + line / 2)
      const [where = '', ...rest] = row.meta.split(' · '), age = rest.length && /^\d|now$/.test(rest[rest.length - 1]) ? rest.pop()! : ''
      const words = row.quote ? clip(plain(row.quote), 90) : city.name.startsWith(where) ? '' : where
      const name = ink(city.state === 'ask' ? '--hud-gold' : '--hud'), room = right - x - 29 - (turn || (age ? 34 : 0))
      if (medium) sheet.text(x + 25, y + 20, room, 'book 600', 16, name, city.name).text(x + 25, y + 39, right - x - 29 - turn, 'book 600', 16, ink('--hud-muted'), words)
      else sheet.put(['runs', x + 25, y + line / 2 + 5, room, [['book 500', 14.5, name, city.name], ...(words ? [['book 400 italic', 13, ink('--hud-muted'), clip(words, 60)] as [Face, number, string, string]] : [])]])
      if (turn) {
        sheet.text(right, y + line / 2 + 4.5, 56, 'mono 500', 12, ink('--hud-gold'), `${at + 1}/${of} ›`, { align: 2 })
        sheet.tap(right - 48, y + 1, 56, 44, { to: `${place}#${(at + 1) % of}` })
      } else if (age) sheet.text(right, medium ? y + 20 : y + line / 2 + 4.5, 34, medium ? 'mono 600' : 'mono 400', medium ? 13 : 12, ink('--hud-muted'), age, { align: 2 })
      sheet.tap(x - 6, y + 1, right - x + 12 - (turn ? 62 : 0), line - 2, { open: address(city) })
    })
    if (!rows.length) sheet.text(x, first + 24, right - x, 'book 400 italic', 15, ink('--hud-muted'), here ? 'No thread is open here.' : 'Nothing is running.', { lines: 2 })
  }

  /** A row's sign: the building the land shows for its state. */
  function mark(sheet: Sheet, city: PlacedCity, x: number, y: number): void {
    const name = city.state === 'ask' ? 'asking' : city.state === 'working' ? 'working' : city.state === 'resting' ? 'resting' : undefined
    if (!name) {
      if (city.state === 'review') sheet.put(['fill', diamond(x, y, 5), ink('--map-review')])
      else sheet.ring(x, y, 4, ink('--hud-muted'))
      return
    }
    const k = 0.62, [outline, shade] = SIGNS[name], color = city.state === 'ask' ? ink('--hud-gold') : ink('--hud')
    sheet.put(['mark', x - 16 * k, y - 16 * k, k, shade, `${color}55`], ['mark', x - 16 * k, y - 16 * k, k, outline, color, 1.9])
  }

  /** The smallest frame: the world, and the one thing to know. */
  function glance(sheet: Sheet): void {
    const working = atlas.fibers.filter(c => c.state === 'working').length, count = needs.length || working
    sheet.text(16, h - 34, 60, 'book 600', 32, ink(needs.length ? '--hud-gold' : '--hud'), String(count))
    sheet.text(16, h - 16, w - 32, 'book 600', 17, ink('--hud'), needs.length ? scene.lock.word : 'working')
    if (needs[0]) sheet.tap(8, 8, w - 16, h - 16, { open: address(needs[0]) })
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
    const ops: Op[] = roseParts().map(({ part, d }) => part === 'ring' || part === 'ticks'
      ? ['mark', best!.x, best!.y, side / 100, d, ink('--hud', 0.6), 1.5]
      : ['mark', best!.x, best!.y, side / 100, d, part.startsWith('north') ? ink('--hud-gold', part.endsWith('light') ? 1 : 0.7) : ink('--hud', part === 'light' ? 0.85 : 0.4)])
    ground.put(...ops)
  }
}

const diamond = (x: number, y: number, r: number): string => `M${(x - r).toFixed(1)} ${y.toFixed(1)}l${r} ${-r}l${r} ${r}l${-r} ${r}z`
