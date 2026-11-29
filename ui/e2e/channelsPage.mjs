import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'

// Channels alone at its own address: the board's rail and streams with no
// workspace and no console. In a browser an item opens its thread's page; in
// a Rex pane it asks the owner to go there and the page stays.
const browser = await launchBrowser()
const base = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?example=channels&page=channels`
try {
  for (const width of [390, 1280]) {
    const phone = width < 1000
    const context = await browser.newContext({ viewport: { width, height: 800 }, hasTouch: phone, isMobile: phone, reducedMotion: 'reduce' })
    const p = await context.newPage()
    p.setDefaultTimeout(10000)
    const errors = []
    p.on('pageerror', error => errors.push(error.message))
    await p.goto(base)
    await p.locator('.kbn-ch-pick[data-channel="channel:unions"]').waitFor()
    assert.equal(await p.locator('.ws-dock').count(), 0, 'no console is seated')
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, 'nothing runs past the page')
    await p.locator('.kbn-ch-pick[data-channel="channel:unions"]').click()
    const item = p.locator('.kbn-ch-item [data-item]').first()
    await item.waitFor()
    await item.click()
    await p.waitForURL(/page=thread&f=/)
    assert.deepEqual(errors, [])

    await p.goto(`${base}&in=rex`)
    await p.locator('.kbn-ch-pick[data-channel="channel:unions"]').click()
    await p.locator('.kbn-ch-item [data-item]').first().click()
    await p.waitForFunction(() => window.__harness.requests.some(r => /\/api\/v1\/go/.test(r.url)))
    assert.match(p.url(), /page=channels/, 'a Rex pane stays where it is')
    assert.deepEqual(errors, [])
    console.log(`PASS channels page (${width})`)
    await context.close()
  }
} finally {
  await browser.close()
}
