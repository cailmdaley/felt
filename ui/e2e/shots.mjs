import { mkdir, readdir, readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { webkit } from 'playwright-core'
import { launchBrowser } from './browser.mjs'
const base = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?page=map`
await mkdir('shots', { recursive: true })
const sleep = ms => new Promise(r => setTimeout(r, ms))
const phoneShape = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true }
const deskShape = { viewport: { width: 1440, height: 900 } }
async function still(p) {
  let last = '', n = 0
  for (let i = 0; i < 100 && n < 4; i++) { const v = await p.evaluate(() => document.querySelector('.pg-map')?.dataset.view); n = v && v === last ? n + 1 : 0; last = v; await sleep(150) }
}
const run = async (tag, b, shape, q, time, steps) => {
  const c = await b.newContext({ ...shape, timezoneId: 'Europe/Paris' })
  const p = await c.newPage(); p.setDefaultTimeout(90_000)
  await p.clock.setFixedTime(new Date(time)).catch(() => {})
  p.on('pageerror', e => console.log(tag, 'ERR', e.message)); p.on('console', m => /error|warn/.test(m.type()) && console.log(tag, m.type(), m.text().slice(0, 300)))
  await p.addInitScript(() => { window.__long = []; try { new PerformanceObserver(l => { for (const e of l.getEntries()) window.__long.push([Math.round(e.startTime), Math.round(e.duration)]) }).observe({ type: 'longtask', buffered: true }) } catch {} })
  try {
    const t0 = Date.now()
    await p.goto(base + q)
    await p.locator('.pg-map .continent-label').first().waitFor()
    const t1 = Date.now()
    await still(p); await sleep(6000)
    console.log(tag, 'labels', t1 - t0, 'long', JSON.stringify(await p.evaluate(() => window.__long)))
    const shot = async n => { await p.screenshot({ path: `shots/${tag}-${n}.jpg`, type: 'jpeg', quality: 80 }); console.log(tag, n, await p.evaluate(() => document.querySelector('.pg-map').dataset.view)) }
    await shot('world')
    await steps?.(p, shot)
  } catch (e) { console.log(tag, 'FAILED', e.message); await p.screenshot({ path: `shots/${tag}-failed.jpg`, type: 'jpeg' }).catch(() => {}) }
  await c.close()
}
const wheelIn = async (p, shot, w, h) => {
  const l = await p.evaluate(() => [...document.querySelectorAll('.pg-map .continent-label')].filter(e => e.style.display !== 'none').map(e => { const r = e.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, t: e.textContent } }))
  console.log(JSON.stringify(l))
  const at = l.sort((a, b) => Math.hypot(a.x - w / 2, a.y - h / 2) - Math.hypot(b.x - w / 2, b.y - h / 2))[0]
  for (const [n, k] of [['near', 5], ['close', 6], ['town', 6]]) {
    await p.mouse.move(at.x, at.y + 30)
    for (let i = 0; i < k; i++) { await p.mouse.wheel(0, -120); await sleep(60) }
    await still(p); await sleep(2500); await shot(n)
  }
}
const tapFirst = async (p, shot) => {
  await p.locator('.map-now-btn, .map-dock-ask').first().click().catch(e => console.log(e.message.slice(0, 200)))
  await still(p); await sleep(1500); await shot('now')
}
const day = '2026-06-21T09:00:00Z', eve = '2026-06-21T18:30:00Z', night = '2026-06-21T22:00:00Z'
const b = await launchBrowser({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
await run('phone-loom', b, phoneShape, '&map=loom', day, async (p, s) => { await wheelIn(p, s, 390, 844) })
await run('phone-small', b, phoneShape, '', eve, async (p, s) => { await tapFirst(p, s) })
await b.close()
const w = await webkit.launch()
await run('webkit-loom', w, phoneShape, '&map=loom', eve, async (p, s) => {
  for (const n of ['one', 'two']) { const l = p.locator('.map-dock-ask'); await l.tap(); await still(p); await sleep(3000); await s(n) }
})
await run('webkit-small', w, phoneShape, '', night, async (p, s) => { await tapFirst(p, s) })
await w.close()
const d = await launchBrowser({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] })
await run('desk-loom', d, { viewport: { width: 1000, height: 640 } }, '&map=loom', day, async (p, s) => { await wheelIn(p, s, 1000, 640) })
await d.close()
// the pictures, for whoever reads the log
for (const f of (await readdir('shots')).sort()) {
  const all = (await readFile(`shots/${f}`)).toString('base64')
  for (let i = 0; i < all.length; i += 4000) console.log(`@@${f} ${all.slice(i, i + 4000)}`)
}
