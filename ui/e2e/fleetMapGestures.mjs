import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'
import { fovOf, pitchOf, placeAt, tableToScreen } from '../src/map/tableCamera.ts'

// The Fleet Map under a finger and under a mouse. A phone pinches, drags and
// taps through Chromium's real touch input (CDP), and a desktop wheels about
// its cursor. The page publishes its camera on `.pg-map[data-view]` as
// "x,z,upp,y,turn,tilt", so every check measures the camera, not where labels landed:
// labels re-place and cull as the view moves.

const url = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?page=map`
const browser = await launchBrowser({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
const sleep = ms => new Promise(done => setTimeout(done, ms))

const readView = page => page.evaluate(() => {
  const map = document.querySelector('.pg-map')
  const [x, z, upp, y, turn, tilt] = map.dataset.view.split(',').map(Number)
  return { x, z, upp, y, turn, tilt, w: map.clientWidth, h: map.clientHeight }
}).then(v => ({ ...v, dist: (v.upp * v.h) / (2 * Math.tan(fovOf(v) / 2)) }))
/**
 * How far the ground a finger took hold of at `from` ended up from `to`, px. The
 * land there may stand at any height, so the best of them counts. The table
 * rises and falls by itself once the finger is gone, which is not a slip.
 */
const slip = (before, after, from, to) => {
  let best = Infinity
  for (let y = 0; y <= 12; y += 0.02) {
    const at = placeAt(before, before, from, y)
    const now = at && tableToScreen({ ...after, y: before.y }, after, at, y)
    if (now) best = Math.min(best, Math.hypot(now.x - to.x, now.y - to.y))
  }
  return best
}
const holds = (before, after, from, to, tol, what) => {
  const px = slip(before, after, from, to)
  assert.ok(px <= tol, `${what} (off by ${px.toFixed(1)}px)`)
}

/** Wait until the camera has held still for a while: flights and coasts are done. */
async function settled(page) {
  let last = ''
  for (let still = 0, i = 0; i < 80; i++) {
    const now = await page.evaluate(
      () => new Promise(r => requestAnimationFrame(() => r(document.querySelector('.pg-map')?.dataset.view ?? ''))),
    )
    still = now && now === last ? still + 1 : 0
    last = now
    if (still >= 3) return
    await sleep(120)
  }
  throw new Error('the camera never came to rest')
}

/** The picture fills the page, whatever number of pixels it is drawn with. */
const fills = async page => {
  const [picture, whole] = await page.evaluate(() => ['.map-canvas', '.pg-map'].map(q => {
    const r = document.querySelector(q).getBoundingClientRect()
    return [r.left, r.top, r.width, r.height].map(Math.round)
  }))
  assert.deepEqual(picture, whole, 'the picture fills the page')
}

const labelAt = (page, name) => page.evaluate(name => {
  for (const el of document.querySelectorAll('.pg-map .continent-label')) {
    const r = el.getBoundingClientRect()
    if (el.style.display !== 'none' && r.width && el.textContent.includes(name)) return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }
  return null
}, name)

try {
  // ── Phone ──────────────────────────────────────────────────────────────────
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 3, hasTouch: true, isMobile: true })
  const p = await phone.newPage()
  p.setDefaultTimeout(60_000)
  const errors = []
  p.on('pageerror', error => errors.push(error.message))
  await p.goto(url)
  await p.locator('.pg-map .continent-label').first().waitFor()
  await settled(p)
  await fills(p)
  await p.evaluate(() => {
    window.__clicks = []
    document.addEventListener('click', e => window.__clicks.push(e.target.closest('.map-surface') ? 'surface' : 'elsewhere'), true)
  })
  const cdp = await phone.newCDPSession(p)
  const touches = (type, points, timestamp) => cdp.send('Input.dispatchTouchEvent', { type, timestamp, touchPoints: points.map(([x, y], id) => ({ x, y, id: id + 1, radiusX: 4, radiusY: 4, force: 1 })) })
  const tap = async (x, y) => {
    const t = Date.now() / 1000
    await touches('touchStart', [[x, y]], t)
    await touches('touchEnd', [], t + 0.05)
  }
  const drag = async (from, to, steps = 10) => {
    await touches('touchStart', [[from.x, from.y]])
    for (let i = 1; i <= steps; i++) await touches('touchMove', [[from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps]])
    await sleep(150)
    await touches('touchEnd', [])
  }
  /** Two fingers `gap` apart about `x`,`y`, the line between them turned by `way`, going from one such hold to another. */
  const hands = async (from, to, steps = 12) => {
    const at = f => {
      const mix = key => (from[key] ?? 0) + ((to[key] ?? 0) - (from[key] ?? 0)) * f
      const [dx, dy] = [(Math.cos(mix('way')) * mix('gap')) / 2, (Math.sin(mix('way')) * mix('gap')) / 2]
      return [[mix('x') - dx, mix('y') - dy], [mix('x') + dx, mix('y') + dy]]
    }
    await touches('touchStart', at(0))
    for (let i = 1; i <= steps; i++) await touches('touchMove', at(i / steps))
    await sleep(150)
    await touches('touchEnd', [])
  }
  const pinch = (c, g0, g1, steps) => hands({ ...c, gap: g0 }, { ...c, gap: g1 }, steps)

  const shown = await p.evaluate(() => [...document.querySelectorAll('.pg-map .continent-label')]
    .filter(el => el.style.display !== 'none')
    .map(el => el.getBoundingClientRect()))
  assert.ok(shown.length >= 5, `the world opens with the continents named (${shown.length})`)
  for (const r of shown) assert.ok(r.left >= 0 && r.right <= 390 && r.top >= 0 && r.bottom <= 844, 'every continent name is on screen')

  // A pinch that starts on a label zooms the map, never the page.
  const meridian = await labelAt(p, 'Meridian')
  let before = await readView(p)
  await pinch(meridian, 80, 240)
  await settled(p)
  let after = await readView(p)
  assert.ok(Math.abs(after.upp / before.upp - 1 / 3) < 0.01, `a 3x spread zooms 3x (${before.upp} -> ${after.upp})`)
  holds(before, after, meridian, meridian, 4, 'the ground under the fingers stays under them')
  assert.equal(await p.evaluate(() => visualViewport.scale), 1, 'the page never zooms')

  // One finger drags the ground with it.
  before = after
  const from = { x: 220, y: 520 }, to = { x: 140, y: 400 }
  await drag(from, to)
  await settled(p)
  after = await readView(p)
  assert.equal(after.upp, before.upp, 'a drag does not zoom')
  holds(before, after, from, to, 4, 'the ground under the finger moves with it')

  assert.equal(after.turn, 0, 'neither a pinch nor a drag turns the map')
  const compass = () => p.evaluate(() => {
    const el = document.querySelector('.map-compass'), r = el.getBoundingClientRect()
    return { shown: !el.hidden, w: r.width, h: r.height, right: r.right, own: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.map-compass') === el }
  })
  assert.equal((await compass()).shown, false, 'no compass while the map faces north')

  // Two fingers that twist turn the map about the ground between them.
  before = after
  const middle = { x: 195, y: 430 }
  await hands({ ...middle, gap: 180 }, { ...middle, gap: 180, way: 1.2 }, 24)
  await settled(p)
  after = await readView(p)
  assert.ok(after.turn < -0.9 && after.turn > -1.25, `a twist turns the map (${after.turn})`)
  assert.ok(Math.abs(after.upp / before.upp - 1) < 0.01, 'and does not zoom')
  holds(before, after, middle, middle, 5, 'the ground between the fingers stays between them')

  // Turned, one finger still drags the ground with it.
  before = after
  await drag(from, to)
  await settled(p)
  after = await readView(p)
  holds(before, after, from, to, 4, 'the ground under the finger moves with it on a turned map')

  // Two fingers that slide up together lower the eye toward the horizon, and down raise it overhead.
  before = after
  await hands({ x: 195, y: 520, gap: 120 }, { x: 195, y: 400, gap: 120 })
  await settled(p)
  after = await readView(p)
  assert.ok(pitchOf(after) < pitchOf(before) - 0.1, `sliding up looks along the ground (${pitchOf(before)} -> ${pitchOf(after)})`)
  assert.equal(after.upp, before.upp, 'and does not zoom')
  assert.equal(after.turn, before.turn, 'or turn')
  await hands({ x: 195, y: 300, gap: 120 }, { x: 195, y: 640, gap: 120 })
  await settled(p)
  after = await readView(p)
  assert.ok(pitchOf(after) > 1.15, `sliding down looks from above (${pitchOf(after)})`)

  // The compass is a thumb's size, and a tap faces north from the usual slope.
  const c = await compass()
  assert.ok(c.shown && c.own && c.w >= 44 && c.h >= 44 && c.right <= 390, `the compass takes its own taps: ${JSON.stringify(c)}`)
  await p.locator('.map-compass').tap()
  await settled(p)
  after = await readView(p)
  assert.deepEqual([after.turn, after.tilt], [0, 0], 'the compass brings north back')
  assert.equal((await compass()).shown, false, 'and goes')
  await p.evaluate(() => { window.__clicks = [] })

  await pinch({ x: 195, y: 420 }, 240, 80)
  await settled(p)

  // A finger held on a name says what is there above itself, and lifting it selects nothing.
  const under = await labelAt(p, 'Meridian')
  await touches('touchStart', [[under.x, under.y]])
  await p.waitForFunction(() => document.querySelector('.map-tooltip').style.display === 'block')
  const told = await p.evaluate(() => {
    const el = document.querySelector('.map-tooltip'), r = el.getBoundingClientRect()
    return { text: el.textContent, left: r.left, right: r.right, top: r.top, bottom: r.bottom }
  })
  assert.match(told.text, /Meridian/)
  assert.ok(told.left >= 0 && told.right <= 390 && told.top >= 0 && told.bottom < under.y, `what a held finger is told stands above it: ${JSON.stringify(told)}`)
  await touches('touchEnd', [])
  await p.waitForFunction(() => document.querySelector('.map-tooltip').style.display === 'none')
  assert.equal(await p.evaluate(() => document.querySelector('.pg-map').dataset.sheet), 'closed', 'a held finger selects nothing')

  // A tap on a continent's name selects it in a sheet over a live map, and the tap's click never lands on the sheet.
  const name = await labelAt(p, 'Meridian')
  await tap(name.x, name.y)
  await p.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'peek')
  await settled(p)
  assert.equal(await p.locator('.rd-title').textContent(), 'Meridian')
  assert.deepEqual(await p.evaluate(() => window.__clicks), [], 'no click follows a tap on the map')
  const sheet = await p.evaluate(() => document.querySelector('.map-surface').getBoundingClientRect().top)
  assert.ok(sheet > 844 * 0.5, `the sheet peeks, leaving the map above it (top ${sheet})`)

  // The sheet's body scrolls natively, and scrolling it moves neither the map nor the page.
  const view = await p.evaluate(() => document.querySelector('.pg-map').dataset.view)
  await drag({ x: 195, y: 800 }, { x: 195, y: sheet + 140 })
  await sleep(500)
  assert.ok(await p.evaluate(() => document.querySelector('.ms-body').scrollTop) > 0, 'a long sheet scrolls')
  assert.equal(await p.evaluate(() => document.querySelector('.pg-map').dataset.view), view, 'scrolling the sheet leaves the map')

  // The handle takes the sheet up; a tap on the map strip above brings it back.
  await drag({ x: 195, y: sheet + 8 }, { x: 195, y: 100 })
  await p.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'full')
  await tap(195, 30)
  await p.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'peek')
  await p.locator('.ms-close').tap()
  await p.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'closed')

  // Search is Search where it is drawn.
  const hit = await p.evaluate(() => {
    const r = [...document.querySelectorAll('.map-search-btn')].map(el => el.getBoundingClientRect()).find(b => b.width)
    return Boolean(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.map-search-btn'))
  })
  assert.ok(hit, 'the Search button takes its own taps')
  // Every dock button is a thumb's size, whole on the screen, and takes its own taps.
  const dock = await p.evaluate(() => [...document.querySelectorAll('.map-dock-btn')].map(el => {
    const r = el.getBoundingClientRect()
    return { left: r.left, right: r.right, bottom: r.bottom, w: r.width, h: r.height, own: document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('.map-dock-btn') === el }
  }))
  assert.equal(dock.length, 5)
  for (const b of dock) assert.ok(b.own && b.w >= 44 && b.h >= 44 && b.left >= 0 && b.right <= 390 && b.bottom <= 844, `a dock button under the thumb: ${JSON.stringify(b)}`)

  // One thumb zooms: tap, then hold the second tap and drag down.
  before = await readView(p)
  // The touches carry a finger's own times, so a slow frame between them does not make two taps of one gesture.
  const t0 = Date.now() / 1000
  await touches('touchStart', [[195, 420]], t0)
  await touches('touchEnd', [], t0 + 0.06)
  await touches('touchStart', [[195, 420]], t0 + 0.16)
  for (let i = 1; i <= 10; i++) await touches('touchMove', [[195, 420 + 13 * i]], t0 + 0.16 + 0.016 * i)
  await touches('touchEnd', [], t0 + 0.5)
  await settled(p)
  after = await readView(p)
  assert.ok(after.upp < before.upp * 0.7, `a held double-tap dragged down zooms in (${before.upp} -> ${after.upp})`)
  assert.equal(await p.evaluate(() => document.querySelector('.pg-map').dataset.sheet), 'closed', 'and selects nothing')

  // Asking walks to a thread that asks and opens it above the bottom sheet; Next goes on to another.
  await p.locator('.map-dock-ask').tap()
  await p.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'peek')
  await settled(p)
  const first = await p.locator('.rd-title').textContent()
  assert.match(await p.locator('.map-next').textContent(), /^Next asking · 1 of \d+$/)
  await p.locator('.map-next').tap()
  await p.waitForFunction(first => document.querySelector('.rd-title')?.textContent !== first, first)
  await settled(p)
  assert.match(await p.locator('.map-next').textContent(), /^Next asking · 2 of \d+$/)

  // Those left off screen keep a marker on the edge of the open map, clear of the sheet.
  const cover = await p.evaluate(() => document.querySelector('.map-surface').getBoundingClientRect().top)
  const markers = await p.evaluate(() => [...document.querySelectorAll('.map-beacon:not([hidden])')].map(el => el.getBoundingClientRect()).map(r => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })))
  assert.ok(markers.length > 0, 'an asking thread off screen has a marker')
  for (const m of markers) assert.ok(m.x >= 0 && m.x <= 390 && m.y >= 0 && m.y <= cover, `a marker on the open map: ${JSON.stringify(m)}`)
  await p.locator('.ms-close').tap()
  await p.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'closed')
  assert.deepEqual(errors, [])
  await phone.close()

  // ── Desktop ────────────────────────────────────────────────────────────────
  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const d = await desk.newPage()
  d.setDefaultTimeout(60_000)
  await d.goto(url)
  await d.locator('.pg-map .continent-label').first().waitFor()
  await settled(d)
  await fills(d)
  const cursor = await labelAt(d, 'Meridian')
  cursor.y += 50
  before = await readView(d)
  await d.mouse.move(cursor.x, cursor.y)
  const still = await d.evaluate(() => document.querySelector('.pg-map').dataset.view)
  for (let i = 0; i < 5; i++) await d.mouse.wheel(0, -120)
  // The wheel is sent without waiting for the page to feel it.
  await d.waitForFunction(still => document.querySelector('.pg-map').dataset.view !== still, still)
  await settled(d)
  after = await readView(d)
  assert.ok(after.upp < before.upp * 0.6, `the wheel zooms in (${before.upp} -> ${after.upp})`)
  holds(before, after, cursor, cursor, 4, 'the wheel zooms about the cursor')

  // One hand turns and tilts: the other button dragged, a scroll with a key held, keys, or the compass.
  const facing = async how => {
    await settled(d)
    const v = await readView(d)
    console.log(`${how}: turn ${v.turn} tilt ${v.tilt}`)
    return v
  }
  const northAgain = async () => {
    await d.locator('.map-compass').click()
    const v = await facing('north')
    assert.deepEqual([v.turn, v.tilt], [0, 0], 'the compass brings north back')
  }
  const mid = { x: 720, y: 520 }
  before = await readView(d)
  await d.mouse.move(mid.x, mid.y)
  await d.mouse.down({ button: 'right' })
  await d.mouse.move(mid.x + 160, mid.y, { steps: 10 })
  await d.mouse.up({ button: 'right' })
  after = await facing('right drag')
  assert.ok(Math.abs(after.turn - 0.8) < 0.05, `a right drag turns the map (${after.turn})`)
  assert.equal(after.upp, before.upp, 'and does not zoom')
  holds(before, after, mid, mid, 5, 'about the ground pressed')
  await d.mouse.down({ button: 'right' })
  await d.mouse.move(mid.x + 160, mid.y - 150, { steps: 10 })
  await d.mouse.up({ button: 'right' })
  after = await facing('right drag up')
  assert.ok(after.tilt < -0.3, `dragged up, it looks along the ground (${after.tilt})`)
  await northAgain()

  await d.mouse.move(mid.x, mid.y)
  await d.keyboard.down('Alt')
  for (let i = 0; i < 8; i++) await d.mouse.wheel(-40, 0)
  await d.waitForFunction(() => document.querySelector('.pg-map').dataset.view.split(',')[4] !== '0')
  await d.keyboard.up('Alt')
  after = await facing('scroll with a key')
  assert.ok(after.turn > 0.2, `a scroll with a key held turns the map (${after.turn})`)
  assert.equal(after.upp, before.upp, 'and does not zoom')
  await northAgain()

  await d.keyboard.press('Shift+ArrowRight')
  await d.keyboard.press('Shift+ArrowUp')
  after = await facing('keys')
  assert.ok(after.turn > 0.2 && after.tilt < 0, `keys turn and tilt the map (${after.turn}, ${after.tilt})`)
  await northAgain()

  const round = await d.locator('.map-compass').boundingBox()
  const hub = { x: round.x + round.width / 2, y: round.y + round.height / 2 }
  await d.mouse.move(hub.x, hub.y)
  await d.mouse.down()
  await d.mouse.move(hub.x - 120, hub.y + 50, { steps: 10 })
  await d.mouse.up()
  after = await facing('compass')
  assert.ok(after.turn < -0.3 && after.tilt > 0, `a drag from the compass turns and tilts the map (${after.turn}, ${after.tilt})`)
  await northAgain()

  // `r` walks what is running, and Next beside the panel is clear of the compass.
  await d.keyboard.press('r')
  await d.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'panel')
  await settled(d)
  const [next, rose, chips, side] = await d.evaluate(() => ['.map-next', '.map-compass', '.map-lenses', '.map-surface'].map(q => {
    const r = document.querySelector(q).getBoundingClientRect()
    return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }
  }))
  assert.match(await d.locator('.map-next').textContent(), /^Next working · 1 of \d+$/)
  assert.ok(next.right <= side.left && next.bottom <= rose.top && chips.right <= rose.left && rose.right <= side.left, `Next, the compass and the lenses stand clear: ${JSON.stringify({ next, rose, chips, side })}`)
  await d.keyboard.press('Escape')
  await d.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'closed')
  await d.keyboard.press('0')
  await settled(d)

  const label = await labelAt(d, 'Meridian')
  await d.mouse.click(label.x, label.y)
  await d.waitForFunction(() => document.querySelector('.pg-map').dataset.sheet === 'panel')
  const panel = await d.evaluate(() => document.querySelector('.map-surface').getBoundingClientRect().width)
  assert.ok(panel >= 360 && panel <= 520, `the panel is a third of the width (${panel})`)
  await desk.close()
  console.log('fleet map gestures: ok')
} finally {
  await browser.close()
}
