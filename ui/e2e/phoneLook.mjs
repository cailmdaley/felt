import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { chromium, webkit } from 'playwright-core'
import { fovOf, placeAt, tableToScreen } from '../src/map/tableCamera.ts'
const engine = process.argv[2]
const b = await (engine === 'webkit' ? webkit : chromium).launch(engine === 'chromium' ? { args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'] } : {})
const t0 = Date.now(), wait = ms => new Promise(r => setTimeout(r, ms))
const log = (...a) => console.log('LOOK', engine, ((Date.now() - t0) / 1000).toFixed(1), ...a)
const end = setTimeout(() => { log('out of time'); process.exit(0) }, 9 * 60_000)
async function open(tag, query, w, h, desk) {
  const ctx = await b.newContext(desk ? { viewport: { width: w, height: h } } : { viewport: { width: w, height: h }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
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


const view = o => o.ev(() => document.querySelector('.pg-map').dataset.view)
{
  const o = await open('desk', '', 1280, 800, true), { p, shot, ev } = o
  const say = async n => { await wait(4000); log('desk', n, await view(o)) }
  log('desk', await view(o)); await shot('0open')
  await p.mouse.move(640, 480); await p.mouse.down({ button: 'right' }); await p.mouse.move(800, 480, { steps: 8 }); await p.mouse.move(800, 360, { steps: 8 }); await p.mouse.up({ button: 'right' })
  await say('right drag'); await shot('1right')
  await p.locator('.map-compass').click(); await say('north')
  await p.mouse.move(640, 480); await p.keyboard.down('Shift'); for (let i = 0; i < 6; i++) await p.mouse.wheel(-40, 0); await p.keyboard.up('Shift'); await say('shift scroll')
  await p.locator('.map-compass').click(); await say('north')
  log('desk', 'gesture', await ev(async () => {
    const c = document.querySelector('.map-canvas'), nap = () => new Promise(r => setTimeout(r, 25))
    const send = (type, scale, rotation) => { const e = new MouseEvent(type, { clientX: 640, clientY: 420, bubbles: true, cancelable: true }); Object.defineProperty(e, 'scale', { value: scale }); Object.defineProperty(e, 'rotation', { value: rotation }); c.dispatchEvent(e); return e.defaultPrevented }
    const ok = [send('gesturestart', 1, 0)]
    for (let i = 1; i <= 20; i++) { await nap(); send('gesturechange', 1 + i / 20, 2.5 * i) }
    ok.push(send('gestureend', 2, 50)); return ok
  })); await say('trackpad twist'); await shot('2twist')
  await p.locator('.map-compass').click(); await say('north')
  await p.keyboard.press('r'); await say('r'); await o.layout('running'); await shot('3running')
  await p.keyboard.press('Escape'); await p.keyboard.press('?'); await wait(800); await shot('4guide')
  await o.ctx.close()
}
{
  const o = await open('phone', '', 390, 740), { p, shot, ev } = o
  const at = await ev(() => { const l = [...document.querySelectorAll('.continent-label')].filter(e => e.style.display !== 'none')[1].getBoundingClientRect(); return { x: l.x + l.width / 2, y: l.y + l.height / 2 } })
  const send = (type) => ev(([type, at]) => { Element.prototype.setPointerCapture = () => {}; document.querySelector('.map-canvas').dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 70, pointerType: 'touch', isPrimary: true, clientX: at.x, clientY: at.y, button: 0, buttons: 1 })) }, [type, at])
  await send('pointerdown'); await wait(2500); await shot('0hold'); await send('pointerup')
  log('phone', 'sheet', await ev(() => [document.querySelector('.pg-map').dataset.sheet, document.querySelector('.map-tooltip').style.display]))
  await o.tap('.map-menu-btn, [aria-label="Menu"], .map-more'); await wait(600); await shot('1menu')
  await o.tap('.map-menu-footer'); await wait(800); await shot('2guide')
  await o.ctx.close()
}
clearTimeout(end)
await b.close(); process.exit(0)
