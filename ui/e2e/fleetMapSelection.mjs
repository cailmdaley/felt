import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'

// Every fiber the Fleet Map lists opens: on a phone a district's thread row
// leaves for the thread's page, whose ← Map comes back to the same place and
// selection; a plain fiber's row reads its note in the sheet. On a desktop a
// thread row shows the thread in the panel. Labels name things by their names,
// never a slug, and never overlap each other or the map's chrome.

const url = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?page=map`
const browser = await launchBrowser({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
const sleep = ms => new Promise(done => setTimeout(done, ms))

async function settled(page) {
  let last = ''
  for (let still = 0, i = 0; i < 80; i++) {
    const now = await page.evaluate(
      () => new Promise(r => requestAnimationFrame(() => r(document.querySelector('.pg-map')?.dataset.view))),
    )
    still = now && now === last ? still + 1 : 0
    last = now
    if (still >= 3) return
    await sleep(120)
  }
  throw new Error('the camera never came to rest')
}

const sheet = page => page.evaluate(() => ({ state: document.querySelector('.pg-map').dataset.sheet, title: document.querySelector('.rd-title')?.textContent }))

/** The labels on screen and the chrome they must keep clear of. */
async function checkLabels(page, what) {
  const { labels, chrome } = await page.evaluate(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { x0: r.left, y0: r.top, x1: r.right, y1: r.bottom, text: el.textContent } }
    return {
      labels: [...document.querySelectorAll('.map-labels > *')].filter(el => el.style.display !== 'none').map(box),
      chrome: [...document.querySelectorAll('.map-top > *, .map-surface.open')].map(box).filter(b => b.x1 > b.x0),
    }
  })
  const overlap = (a, b) => a.x0 < b.x1 - 1 && b.x0 < a.x1 - 1 && a.y0 < b.y1 - 1 && b.y0 < a.y1 - 1
  for (const [i, a] of labels.entries()) {
    assert.ok(!a.text.startsWith('/'), `${what}: a label reads like a slug: ${a.text}`)
    for (const b of labels.slice(i + 1)) assert.ok(!overlap(a, b), `${what}: ${a.text} overlaps ${b.text}`)
    for (const c of chrome) assert.ok(!overlap(a, c), `${what}: ${a.text} overlaps the map's chrome`)
  }
  return labels.map(l => l.text)
}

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
  await checkLabels(p, 'world')

  await p.locator('.pg-map .continent-label', { hasText: 'Meridian' }).evaluate(el => el.click())
  await settled(p)
  assert.deepEqual(await sheet(p), { state: 'peek', title: 'Meridian' })
  // Region names are hidden by default when zoomed in; toggling N reveals them with no overlaps.
  const defaultLabels = await checkLabels(p, 'Meridian (names off)')
  assert.ok(!defaultLabels.includes('Catalog'), `region names stay hidden by default: ${defaultLabels}`)
  await p.keyboard.press('n')
  await settled(p)
  const districts = await checkLabels(p, 'Meridian (names on)')
  assert.ok(districts.includes('Catalog'), `district labels by name when toggled on: ${districts}`)
  await p.keyboard.press('n')

  await p.locator('.rd-row[data-target="district"]', { hasText: 'Catalog' }).tap()
  await settled(p)
  assert.deepEqual(await sheet(p), { state: 'peek', title: 'Catalog' })
  const crumbs = await p.locator('.map-crumbs').textContent()

  // A plain fiber reads its note in the sheet, and goes back to its district.
  await p.locator('.rd-row[data-target="fiber"]').first().tap()
  await p.locator('.rd-note-body', { hasText: 'synthetic note' }).waitFor()
  assert.equal((await sheet(p)).state, 'full')
  await p.locator('.rd-btn.back').tap()
  assert.equal((await sheet(p)).title, 'Catalog')

  // A thread row leaves for the thread's page, which names the map as the way back.
  const row = p.locator('.rd-row[data-target="thread"]').first()
  const href = await row.getAttribute('href')
  assert.match(href, /page=thread&f=01KVMP\w+%40\w+&from=map/)
  await row.tap()
  await p.waitForURL(/page=thread/)
  assert.equal(await p.locator('.pg-back').textContent(), '← Map')
  await p.locator('.pg-back').tap()
  await p.waitForURL(/page=map/)
  await p.locator('.pg-map .map-surface.open').waitFor()
  await settled(p)
  assert.deepEqual(await sheet(p), { state: 'peek', title: 'Catalog' })
  assert.equal(await p.locator('.map-crumbs').textContent(), crumbs)
  assert.deepEqual(errors, [])
  await phone.close()

  // ── Desktop ────────────────────────────────────────────────────────────────
  const desk = await browser.newContext({ viewport: { width: 1440, height: 900 } })
  const d = await desk.newPage()
  d.setDefaultTimeout(60_000)
  await d.goto(url)
  await d.locator('.pg-map .continent-label').first().waitFor()
  await settled(d)
  await d.locator('.pg-map .continent-label', { hasText: 'Solstice' }).evaluate(el => el.click())
  await settled(d)
  assert.deepEqual(await sheet(d), { state: 'panel', title: 'Solstice' })
  await d.locator('.rd-row[data-target="thread"]', { hasText: 'Apodization threshold ask' }).click()
  await settled(d)
  assert.equal((await sheet(d)).title, 'Apodization threshold ask')
  assert.match(await d.locator('iframe.rd-preview-frame').getAttribute('src'), /page=thread&f=01KVMP0+11%40basalt&in=map/)
  await checkLabels(d, 'desktop thread')

  // Off-fleet review thread offers only Open (no Temper/Discard) while its page names the foreign host;
  // on-fleet review thread offers Discard, Temper, Open in Rex, and Open.
  await d.locator('.pg-map .continent-label', { hasText: 'Solstice' }).evaluate(el => el.click())
  await settled(d)
  await d.locator('.rd-row[data-target="thread"]', { hasText: 'Kappa-galaxy cross run' }).click()
  await settled(d)
  assert.deepEqual(
    await d.locator('.map-surface .rd-actions button, .map-surface .rd-actions a').allTextContents(),
    ['Open thread ›'],
  )
  await d.frameLocator('iframe.rd-preview-frame').locator('.pg-status', { hasText: 'Runs on partner-cluster, outside this fleet.' }).waitFor()

  await d.locator('.pg-map .continent-label', { hasText: 'Solstice' }).evaluate(el => el.click())
  await settled(d)
  await d.locator('.rd-row[data-target="thread"]', { hasText: 'Beam window function' }).click()
  await settled(d)
  assert.deepEqual(
    await d.locator('.map-surface .rd-actions button, .map-surface .rd-actions a').allTextContents(),
    ['Discard', 'Temper', 'Open in Rex ›', 'Open thread ›'],
  )
  console.log('fleetMapSelection: ok')
} finally {
  await browser.close()
}
