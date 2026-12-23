import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, webkit, devices } from 'playwright-core'
const engine = process.argv[2]
const b = await (engine === 'webkit' ? webkit : chromium).launch()
const base = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?example=desk&page=desk`
for (const scheme of ['light', 'dark']) {
  const { defaultBrowserType, ...iphone } = devices['iPhone 15']
  const c = await b.newContext({ ...iphone, colorScheme: scheme })
  const p = await c.newPage(); p.setDefaultTimeout(15000)
  if (scheme === 'dark') await p.addInitScript(() => localStorage.setItem('shuttle.appearance', '{"mode":"dark"}'))
  p.on('pageerror', e => console.log('LOOK ERR', e.message))
  const shot = async (n, opts = {}) => {
    // A headless page draws no frames of its own between calls.
    await p.evaluate(async () => { for (let i = 0; i < 30; i++) await new Promise(r => requestAnimationFrame(r)); await Promise.all(document.getAnimations().map(a => a.finished.catch(() => {}))) })
    console.log(`LOOK ${n}`, await p.evaluate(() => { const d = document.querySelector('.app-dialog-card'); return d ? [getComputedStyle(d).opacity, getComputedStyle(d).transform, document.elementFromPoint(196, 60)?.className] : 'no form' }))
    await p.screenshot()
    const s = (await p.screenshot({ type: 'jpeg', quality: 70, ...opts })).toString('base64')
    for (let i = 0; i < s.length; i += 20000) console.log(`@@${engine}-${scheme}-${n}@@${s.slice(i, i + 20000)}`)
  }
  await p.goto(base); await p.locator('.kbn-family').first().waitFor()
  console.log('LOOK viewport', await p.evaluate(() => [innerWidth, innerHeight, visualViewport.height]))
  if (scheme === 'dark') await p.evaluate(() => { document.documentElement.dataset.wsAppearance = 'dark'; document.documentElement.dataset.wsDarkTheme = 'night-chart' })
  await shot('desk')
  await p.locator('.pg-desk').evaluate(el => el.scrollTo(0, 0)); await p.waitForTimeout(300)
  await shot('end')
  await p.locator('.kbn-desk-head .kbn-col-action-idea').tap()
  await p.getByRole('dialog').waitFor(); await p.waitForTimeout(500)
  await shot('form')
  console.log('LOOK ' + (await p.locator('.app-dialog-card :is(select,button,textarea,input)').evaluateAll(els => els.map(e => { const r = e.getBoundingClientRect(); return `${e.tagName} ${e.className} ${Math.round(r.width)}x${Math.round(r.height)} ${getComputedStyle(e).fontSize} ${(e.selectedOptions?.[0]?.textContent ?? e.textContent).slice(0, 30)}` }).join(' ;; '))))
  await p.evaluate(() => { const v = window.visualViewport; Object.defineProperty(v, 'height', { value: innerHeight - 336, configurable: true }); v.dispatchEvent(new Event('resize')) })
  await p.locator('textarea').fill('Compare the two calibration runs and say which bins move, then draft the figure'); await p.waitForTimeout(300)
  const h = await p.evaluate(() => innerHeight - 336)
  await shot('keys', { clip: { x: 0, y: 0, width: 393, height: h } })
  await p.locator('.form-submit').tap()
  await p.locator('.pg-said:not([hidden])').waitFor()
  await shot('said')
  await c.close()
}
await b.close()
{
  const b2 = await (engine === 'webkit' ? webkit : chromium).launch()
  for (const [n, w, h] of [['wide', 1440, 900], ['half', 640, 900], ['side', 932, 430]]) {
    const c = await b2.newContext({ viewport: { width: w, height: h }, ...(n === 'side' ? { hasTouch: true, isMobile: true } : {}) })
    const p = await c.newPage(); await p.goto(base); await p.locator('.kbn-family').first().waitFor(); await p.waitForTimeout(800)
    const s = (await p.screenshot({ type: 'jpeg', quality: 70 })).toString('base64')
    for (let i = 0; i < s.length; i += 20000) console.log(`@@${engine}-light-${n}@@${s.slice(i, i + 20000)}`)
  }
  await b2.close()
}
