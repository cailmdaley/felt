import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, webkit } from 'playwright-core'
import { fovOf, placeAt, tableToScreen } from '../src/map/tableCamera.ts'
const engine = process.argv[2]
const b = await (engine === 'webkit' ? webkit : chromium).launch(engine === 'chromium' ? { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] } : {})
const t0 = Date.now(), wait = ms => new Promise(r => setTimeout(r, ms))
const log = (...a) => console.log('LOOK', engine, ((Date.now() - t0) / 1000).toFixed(1), ...a)
const end = setTimeout(() => { log('out of time'); process.exit(0) }, 9 * 60_000)
async function open(tag, query, w, h) {
  const ctx = await b.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
  const p = await ctx.newPage()
  p.on('pageerror', e => log(tag, 'pageerror', e.message.slice(0, 500)))
  p.on('console', m => { if (m.type() !== 'log') log(tag, m.type(), m.text().slice(0, 300)) })
  const ev = (fn, arg) => Promise.race([p.evaluate(fn, arg), wait(25000).then(() => 'page busy')]).catch(e => 'eval ' + e.message.slice(0, 200))
  const shot = async n => {
    try {
      const s = (await p.screenshot({ type: 'jpeg', quality: 60, timeout: 60000 })).toString('base64')
      for (let i = 0; i < s.length; i += 20000) console.log(`@@${engine}-${tag}-${n}@@${s.slice(i, i + 20000)}`)
      log(tag, 'shot', n)
    } catch (e) { log(tag, 'no shot', n, e.message.slice(0, 200)) }
  }
  const layout = async n => log(tag, n, JSON.stringify(await ev(() => {
    const seen = [...document.querySelectorAll('.pg-map button, .pg-map a, .pg-map input, .pg-map textarea, .pg-map [role=tab]')].filter(e => { const s = getComputedStyle(e), q = e.getBoundingClientRect(); return e.offsetParent !== null && s.visibility !== 'hidden' && s.pointerEvents !== 'none' && q.width && !e.closest('.map-labels') })
    return {
      scroll: [document.documentElement.scrollWidth, document.documentElement.scrollHeight],
      sheet: document.querySelector('.pg-map')?.dataset.sheet,
      c: seen.slice(0, 40).map(e => { const q = e.getBoundingClientRect(); return `${e.className || e.tagName}|${(e.getAttribute('aria-label') || e.textContent).trim().slice(0, 26)}|${[q.left, q.top, q.right, q.bottom].map(Math.round)}${e.contains(document.elementFromPoint(q.x + q.width / 2, q.y + q.height / 2)) ? '' : '|COVERED'}` }),
      labels: [...document.querySelectorAll('.pg-map .continent-label')].filter(e => e.style.display !== 'none').map(e => { const q = e.getBoundingClientRect(); return `${e.textContent.trim().slice(0, 30)}|${[q.left, q.right].map(Math.round)}` }),
    }
  })))
  const tap = async (sel, text) => { try { await p.locator(sel, text ? { hasText: text } : {}).first().tap({ timeout: 20000 }); return true } catch (e) { log(tag, 'no tap', sel, e.message.split('\n')[0]); return false } }
  await p.goto(`${pathToFileURL(resolve('harness-board-dist/index.html')).href}?page=map${query}`)
  try { await p.locator('.pg-map .continent-label').first().waitFor({ timeout: 90000 }) } catch { log(tag, 'never opened', await ev(() => document.querySelector('.map-loading')?.textContent)) }
  log(tag, 'labels up')
  await wait(9000)
  return { p, ctx, shot, layout, tap, ev }
}

const journey = async (tag, query) => {
  const { shot, ctx, ev } = await open(tag, query, 390, 740)
  const view = () => ev(() => document.querySelector('.pg-map').dataset.view)
  /** Two fingers go from one hold to another: middle, gap, and the turn of the line between them. */
  const hands = (from, to) => ev(async ([from, to]) => {
    Element.prototype.setPointerCapture = () => {}; Element.prototype.releasePointerCapture = () => {}; Element.prototype.hasPointerCapture = () => true
    const at = f => { const m = k => (from[k] ?? 0) + ((to[k] ?? 0) - (from[k] ?? 0)) * f, a = m('way'), g = m('gap') / 2; return [[m('x') - Math.cos(a) * g, m('y') - Math.sin(a) * g], [m('x') + Math.cos(a) * g, m('y') + Math.sin(a) * g]] }
    const el = document.elementFromPoint(from.x, from.y)
    const send = (type, id, [x, y]) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, composed: true, pointerId: 70 + id, pointerType: 'touch', isPrimary: !id, clientX: x, clientY: y, button: type === 'pointermove' ? -1 : 0, buttons: type === 'pointerup' ? 0 : 1 }))
    const nap = ms => new Promise(r => setTimeout(r, ms))
    at(0).forEach((q, i) => send('pointerdown', i, q))
    for (let i = 1; i <= 20; i++) { await nap(25); at(i / 20).forEach((q, k) => send('pointermove', k, q)) }
    await nap(150); at(1).forEach((q, i) => send('pointerup', i, q))
  }, [from, to])
  const c = { x: 195, y: 380 }
  log(tag, await view())
  const step = async (n, from, to) => { log(tag, n, await hands(from, to)); await wait(5000); log(tag, n, await view()); await shot(n) }
  await step('1turned', { ...c, gap: 200 }, { ...c, gap: 200, way: 1.4 })
  await step('2near', { ...c, gap: 60 }, { ...c, gap: 300 })
  await step('3low', { x: 195, y: 560, gap: 110 }, { x: 195, y: 300, gap: 110 })
  await step('4nearer', { ...c, gap: 70 }, { ...c, gap: 260 })
  await step('5round', { ...c, gap: 200 }, { ...c, gap: 200, way: -2 })
  await step('6over', { x: 195, y: 200, gap: 110 }, { x: 195, y: 620, gap: 110 })
  await ev(() => document.querySelector('.map-compass').click()); await wait(4000); log(tag, 'north', await view(), await ev(() => document.querySelector('.map-compass').hidden)); await shot('7north')
  await ctx.close()
}
await journey('phone', '')
await journey('big', '&map=loom')
clearTimeout(end)
await b.close(); process.exit(0)
