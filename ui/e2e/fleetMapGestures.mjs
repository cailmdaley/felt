import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'
import { fovOf, placeAt, tableToScreen } from '../src/map/tableCamera.ts'

// The Fleet Map under a finger and under a mouse. A phone pinches, drags and
// taps through Chromium's real touch input (CDP), and a desktop wheels about
// its cursor. The page publishes its camera on `.pg-map[data-view]` as
// "x,z,upp,y", so every check measures the camera, not where labels landed:
// labels re-place and cull as the view moves.

const url = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?page=map`
const browser = await launchBrowser({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
const sleep = ms => new Promise(done => setTimeout(done, ms))

const readView = page => page.evaluate(() => {
  const map = document.querySelector('.pg-map')
  const [x, z, upp, y] = map.dataset.view.split(',').map(Number)
  return { x, z, upp, y, w: map.clientWidth, h: map.clientHeight }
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
  const tap = async (x, y) => { await touches('touchStart', [[x, y]]); await touches('touchEnd', []) }
  const drag = async (from, to, steps = 10) => {
    await touches('touchStart', [[from.x, from.y]])
    for (let i = 1; i <= steps; i++) await touches('touchMove', [[from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps]])
    await sleep(150)
    await touches('touchEnd', [])
  }
  const pinch = async (c, g0, g1, steps = 12) => {
    const at = g => [[c.x - g / 2, c.y], [c.x + g / 2, c.y]]
    await touches('touchStart', at(g0))
    for (let i = 1; i <= steps; i++) await touches('touchMove', at(g0 + ((g1 - g0) * i) / steps))
    await touches('touchEnd', [])
  }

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

  await pinch({ x: 195, y: 420 }, 240, 80)
  await settled(p)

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
