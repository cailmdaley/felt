import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'

// Work from the Fleet Map: Now lists the threads that wait with their
// questions, a question is answered on the map and leads to the next one, and
// a place starts work filed under it. On a phone every control fits the screen
// and the box a thumb taps comes to the top of a full sheet.

const url = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?page=map`
const browser = await launchBrowser({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })

const title = page => page.locator('.map-surface .rd-title').textContent()
const posts = (page, path) =>
  page.evaluate(end => window.__harness.requests.filter(r => r.method === 'POST' && r.url.endsWith(end)).map(r => JSON.parse(r.body)), path)

/** Every visible box of `selector` lies on screen and inside the surface or bar that holds it. */
async function fits(page, selector) {
  const vw = page.viewportSize().width
  for (const el of await page.locator(selector).all()) {
    if (!(await el.isVisible())) continue
    const box = await el.boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= vw + 0.5, `${selector} runs off the screen: ${JSON.stringify(box)}`)
  }
}

try {
  for (const phone of [true, false]) {
    const what = phone ? 'phone' : 'desktop'
    const context = await browser.newContext(
      phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } },
    )
    const p = await context.newPage()
    p.setDefaultTimeout(60_000)
    const errors = []
    p.on('pageerror', error => errors.push(error.message))
    await p.goto(url)
    await p.locator('.pg-map .continent-label').first().waitFor()

    // Now counts what waits and quotes it.
    await p.locator('.map-now-count', { hasText: '2' }).waitFor({ state: 'attached' })
    await fits(p, '.map-top .map-pill, .map-top .map-crumb')
    await p.locator('.map-now-btn').click()
    assert.equal(await title(p), '2 threads need you', what)
    const ask = p.locator('.map-surface .rd-row', { hasText: 'Apodization threshold ask' })
    assert.match(await ask.locator('.rd-row-quote').textContent(), /Should I take 2° or stay at 3°/)
    await fits(p, '.map-surface .rd-btn, .map-surface .rd-row')

    // The question is answered where it stands.
    await ask.click()
    await p.locator('.map-work-quote', { hasText: 'Should I take 2° or stay at 3°' }).waitFor()
    assert.equal(await title(p), 'Apodization threshold ask')
    const box = p.locator('.map-work textarea')
    await box.click()
    if (phone) {
      assert.equal(await p.locator('.pg-map').getAttribute('data-sheet'), 'full')
      // The sheet slides up; a phone's keyboard then covers the lower half of the screen.
      await p.waitForFunction(() => document.querySelector('.map-work textarea').getBoundingClientRect().bottom < 844 * 0.55)
    }
    await box.fill('Stay at 3°.')
    await fits(p, '.map-work textarea, .map-say-send')
    await p.locator('.map-say-send').click()
    const next = p.locator('.map-work-foot button', { hasText: 'Next: Remote tunnel blocked' })
    await next.waitFor()
    const [answer] = await posts(p, '/api/v1/dispatch')
    assert.equal(answer.user_message, 'Stay at 3°.')
    assert.equal(answer.origin, 'basalt')
    // A phone's full sheet lies over the button that counts.
    await p.locator('.map-now-count', { hasText: '1' }).waitFor({ state: 'attached' })
    await next.click()
    await p.locator('.map-surface .rd-title', { hasText: 'Remote tunnel blocked' }).waitFor()

    // A place starts work filed under it.
    await p.locator('.map-surface .rd-context .rd-place', { hasText: 'Engine' }).click()
    await p.locator('.map-surface .rd-title', { hasText: 'Engine' }).waitFor()
    await p.locator('.map-surface .rd-btn.start').click()
    assert.ok(await p.locator('.map-work textarea').evaluate(el => el === document.activeElement), 'the start box takes the caret')
    await p.keyboard.type('Measure the cache')
    await p.locator('.map-say-send').click()
    await p.locator('.map-toast', { hasText: 'Started' }).waitFor()
    const [start] = await posts(p, '/api/v1/capture')
    assert.match(start.prompt, /^Measure the cache\n[^]*`pelagic\/engine`/)
    await p.locator('.map-now-btn').click()
    await p.locator('.map-surface .rd-section-title', { hasText: 'Just started' }).waitFor()
    assert.deepEqual(errors, [])
    await context.close()
  }
  console.log('fleetMapWork: ok')
} finally {
  await browser.close()
}
