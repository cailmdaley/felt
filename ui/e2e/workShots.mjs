import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'
const base = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?page=map`
const which = process.argv[2]
mkdirSync('shots', { recursive: true })
const browser = await launchBrowser({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
for (const scheme of which === 'before' ? ['light'] : ['light', 'dark']) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true, colorScheme: scheme })
  const p = await ctx.newPage()
  p.setDefaultTimeout(30_000)
  p.on('pageerror', e => console.log('PAGEERROR', e.message))
  let n = 0
  const shot = async name => { await p.waitForTimeout(1500); await p.screenshot({ path: `shots/${which}-${scheme}-${n++}-${name}.jpg`, type: 'jpeg', quality: 60 }); console.log('shot', name) }
  const step = async (name, fn) => { try { await fn() } catch (e) { console.log('STEP FAILED', name, e.message.split('\n').slice(0, 4).join(' | ')) } await shot(name) }
  await p.goto(`${base}&map=loom`)
  await p.locator('.pg-map').waitFor(); await p.locator('.map-loading').waitFor({ state: 'hidden' })
  await p.locator('.map-now-btn').click(); await p.locator('.map-surface [role="tab"]', { hasText: 'Notes' }).click()
  await p.locator('.map-surface .rd-row', { hasText: /\d of \d+ notes untended/ }).first().click()
  await step('place', async () => {})
  await step('tidy', () => p.locator('.map-surface .rd-btn', { hasText: 'Tidy this up' }).click())
  if (which === 'after') {
    await step('keyboard', () => p.setViewportSize({ width: 390, height: 480 }))
    await p.setViewportSize({ width: 390, height: 844 })
    await step('spawned', () => p.locator('.form-submit').click())
  }
  await ctx.close()
}
await browser.close()
