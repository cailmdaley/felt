import { mkdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { webkit, devices } from 'playwright-core'
const out = resolve('shots-out'); mkdirSync(out, { recursive: true })
const base = pathToFileURL(resolve('harness-board-dist/index.html')).href
const browser = await webkit.launch()
const phone = { ...devices['iPhone 14'], deviceScaleFactor: 1.5, viewport: { width: 390, height: 760 }, reducedMotion: 'reduce' }
const at = async (name, query, ready, steps = []) => {
  const context = await browser.newContext(phone), p = await context.newPage()
  p.setDefaultTimeout(8000)
  try {
    await p.goto(`${base}?${query}`)
    await p.locator(ready).first().waitFor()
    await p.waitForTimeout(500)
    await p.screenshot({ path: `${out}/${name}.jpg`, type: 'jpeg', quality: 55 })
    for (const [tag, act] of steps) {
      try { await act(p); await p.waitForTimeout(500) } catch (e) { console.log(name, tag, String(e).slice(0, 300)) }
      await p.screenshot({ path: `${out}/${name}-${tag}.jpg`, type: 'jpeg', quality: 55 })
    }
  } catch (e) { console.log(name, String(e).slice(0, 300)); await p.screenshot({ path: `${out}/${name}-failed.jpg`, type: 'jpeg', quality: 55 }) }
  await context.close()
}
const small = async p => {
  const rows = await p.evaluate(() => [...document.querySelectorAll('button, a[href], [role=button], input, textarea')].filter(e => e.offsetParent).map(e => { const r = e.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, on = (x, y) => { const h = document.elementFromPoint(x, y); return !!h && e.contains(h) }; const reach = (dx, dy) => { let n = 0; while (n < 40 && on(cx + dx * n, cy + dy * n)) n++; return n }; return [e.getAttribute('aria-label') || e.className + ':' + e.textContent.trim().slice(0, 40), reach(1, 0) + reach(-1, 0), reach(0, 1) + reach(0, -1), r.top] }).filter(([, w, h, t]) => (w < 32 || h < 32) && t >= 0 && t < innerHeight).map(r => r.slice(0, 3).join(' | ')))
  console.log(new URL(p.url()).search, 'small targets:\n  ' + rows.join('\n  '))
}
await Promise.all([
  at('desk', 'example=desk&page=desk', '.kbn-family', [
    ['targets', small],
    ['menu', p => p.locator('.kbn-family-head').first().dispatchEvent('contextmenu', { clientX: 90, clientY: 200 })],
    ['foot', async p => { await p.keyboard.press('Escape'); await p.locator('.pg-desk').evaluate(e => { for (const x of [document.scrollingElement, e, ...e.querySelectorAll('*')]) if (x.scrollHeight > x.clientHeight + 40 && getComputedStyle(x).overflowY !== 'visible') { x.scrollTop = 99999; break } }) }],
  ]),
  at('desk-search', 'example=desk&page=desk', '.kbn-family', [['typed', async p => { await p.locator('.pg-desk-search-input').tap(); await p.locator('.pg-desk-search-input').fill('a') }]]),
  at('desk-thread', 'example=desk&page=desk', '.kbn-family', [['open', async p => { await p.locator('.kbn-family-head').nth(1).tap(); await p.locator('.pg-bar-title').first().waitFor() }], ['targets', small]]),
  at('thread', 'example=desk&page=thread&f=cmbx@umber-workstation', '.pg-thread', [
    ['files', p => p.locator('.pg-mode-pill[data-mode="files"]').tap()], ['changes', p => p.locator('.pg-mode-pill[data-mode="changes"]').tap()]]),
  at('survey', 'example=desk&page=thread&f=survey@umber-workstation', '.pg-thread', [
    ['files', p => p.locator('.pg-mode-pill[data-mode="files"]').tap()],
    ['typing', async p => { await p.locator('.pg-mode-pill[data-mode="posts"]').tap(); await p.locator('textarea:visible, [contenteditable]:visible').last().tap() }]]),
  at('channels', 'example=channels&page=channels', '.kbn-ch-pick', [
    ['stream', p => p.locator('.kbn-ch-pick[data-channel="channel:unions"]').tap()], ['targets', small]]),
])
await browser.close()
import { readdirSync, readFileSync } from 'node:fs'
for (const f of readdirSync(out)) console.log(`PIC ${f} ${readFileSync(`${out}/${f}`).toString('base64')}`)
