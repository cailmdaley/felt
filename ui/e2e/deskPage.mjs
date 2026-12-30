import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'

// The Desk alone at its own address: a row's acts under the pointer, acting
// where they stand; a click opening the thread beside the Desk (or alone,
// where the two do not fit) and nothing else; another card, a key, a reload,
// Escape and the browser's back. `DESK_SHOTS=<dir>` saves what it saw.
const browser = await launchBrowser()
const url = `${pathToFileURL(resolve('harness-board-dist/index.html')).href}?example=desk&page=desk`
const shots = process.env.DESK_SHOTS
try {
  for (const [name, viewport, touch] of [['desktop', { width: 1440, height: 900 }, false], ['half', { width: 720, height: 900 }, false], ['phone', { width: 390, height: 844 }, true]]) {
    const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, reducedMotion: 'reduce' })
    const p = await context.newPage()
    p.setDefaultTimeout(10000)
    const errors = []
    p.on('pageerror', error => errors.push(error.message))
    const shot = async tag => { if (shots) await p.screenshot({ path: `${shots}/desk-${name}-${tag}.png` }) }
    const shown = () => new URL(p.url()).searchParams.get('f')
    const writes = () => p.evaluate(() => window.__harness.requests.filter(r => r.method !== 'GET').map(r => `${new URL(r.url, location.href).pathname} ${JSON.parse(r.body ?? '{}').target ?? ''}`.trim()))
    const split = () => p.locator('.pg-desk[data-split]').count()
    await p.goto(url)
    await p.locator('.kbn-family').first().waitFor()

    const head = p.locator('.kbn-family[data-card-uid="cmbx"] > .kbn-family-head')
    const strip = head.locator('.kbn-row-acts')
    if (touch) {
      const leaves = await p.locator('.kbn-now-board > .kbn-col').evaluateAll(els => els.map(el => { const { left, top, width } = el.getBoundingClientRect(); return [Math.round(left / width), Math.round(top)] }))
      assert.deepEqual(leaves.map(([page]) => page), [0, 1, 2], 'the live sections are leaves side by side')
      assert.equal(new Set(leaves.map(([, top]) => top)).size, 1)
      assert.equal(await p.locator('.kbn-row-acts:visible').count(), 0, 'where nothing hovers, the ages stay')
      // Real touches: iOS sends no contextmenu for a held finger, so the page sends its own.
      const cdp = await context.newCDPSession(p)
      const box = await head.boundingBox()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 60, y: box.y + box.height / 2 }] })
      await p.locator('.kbn-verb-menu').waitFor()
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      await shot('held')
      assert.equal(await p.locator('.kbn-verb-menu').count(), 1, 'a held finger opens the row\'s acts, and lifting it leaves them open')
      assert.equal(await split(), 0, 'and no thread')
      await p.keyboard.press('Escape')
      await p.locator('.kbn-verb-menu').waitFor({ state: 'detached' })
      const reach = await p.locator('.kbn-ch-clear').first().evaluate(el => {
        const { left, top, width, height } = el.getBoundingClientRect()
        return [-19, 19].every(d => el.contains(document.elementFromPoint(left + width / 2, top + height / 2 + d)) && el.contains(document.elementFromPoint(left + width / 2 + d, top + height / 2)))
      })
      assert.ok(reach, 'a post\'s ✓ answers a finger a little off it')
    } else {
      assert.equal(await strip.isVisible(), false, 'at rest a row shows its age')
      await head.hover()
      await strip.waitFor()
      await shot('hover')
      const labels = await strip.locator('button').evaluateAll(els => els.map(el => el.getAttribute('aria-label')))
      assert.match(labels[0], /^Discard/, 'Discard stands farthest from the edge')
      assert.match(labels.at(-1), /^Close for review/, 'the verb its state wants stands nearest the edge')
      assert.ok(labels.some(label => /conversation/.test(label)), 'its Console is among them')
      // Its worker would stop, so the page asks first, and a stray Enter leaves it running.
      await strip.locator('button').last().click()
      await p.getByRole('dialog').waitFor()
      await p.locator('.kbn-confirm-yes').click()
      await p.waitForFunction(() => window.__harness.requests.some(r => /transition/.test(r.url)))
      assert.equal(await split(), 0, 'an act acts where it stands')
      assert.equal(shown(), null)
    }
    if (!touch) {
      // A row dragged to another section moves there, is taken back with z, and is written only once the undo has passed.
      const row = p.locator('.kbn-col-drafts .kbn-family').first()
      const dragged = await row.getAttribute('data-card-uid')
      const at = () => p.locator(`.kbn-family[data-card-uid="${dragged}"]`).evaluate(el => el.closest('.kbn-col').dataset.column)
      const lift = async to => {
        await row.scrollIntoViewIfNeeded()
        const from = await row.boundingBox()
        await p.mouse.move(from.x + 60, from.y + 10)
        await p.mouse.down()
        await p.mouse.move(from.x + 80, from.y + 24, { steps: 3 })
        const box = await p.locator(`[data-drop="${to}"]`).boundingBox()
        await p.mouse.move(box.x + 60, Math.max(4, Math.min(viewport.height - 4, box.y + 20)), { steps: 5 })
        await p.locator(`[data-drop="${to}"].kbn-drop-over`).waitFor()
      }
      const sofar = await writes()
      await lift('resting')
      await shot('drag')
      await p.mouse.up()
      assert.equal(await at(), 'resting', 'a dropped row stands where it was dropped')
      assert.equal(await split(), 0, 'and a drag is no click')
      await p.keyboard.press('z')
      assert.equal(await at(), 'drafts', 'z takes it back')
      await lift('resting')
      await p.keyboard.press('Escape')
      await p.mouse.up()
      assert.equal(await at(), 'drafts', 'Escape puts a row in the air back')
      await lift('tempered')
      await p.mouse.up()
      assert.deepEqual(await writes(), sofar, 'nothing is written while it can be taken back')
      await p.waitForFunction(() => window.__harness.requests.some(r => /transition/.test(r.url) && JSON.parse(r.body).actor === 'desk:drag'))
    }
    const before = await writes()

    const line = p.locator('.kbn-col-waiting .kbn-family-line').nth(1)
    const uid = await line.getAttribute('data-card-uid')
    await (touch ? line.tap() : line.click())
    await p.locator('.pg-desk-thread > .pg-thread:not([hidden]) .pg-bar-title').filter({ hasText: /\S/ }).waitFor()
    await shot('split')
    assert.equal(shown(), `${uid}@umber-workstation`, 'the address names the thread beside the Desk')
    assert.deepEqual(await writes(), before, 'opening a thread starts nothing')
    const rail = await p.locator('.pg-desk > .kbn-desk').isVisible()
    assert.equal(rail, name === 'desktop', 'the Desk stands beside the thread only where both fit')
    if (rail) {
      assert.deepEqual(await p.locator('.kbn-col[data-column]:not([hidden])').evaluateAll(els => els.map(el => el.dataset.column)), ['waiting'], 'the Desk narrows to the card\'s column')
      const railWidth = () => p.locator('.pg-desk > .kbn-desk').evaluate(el => el.getBoundingClientRect().width)
      assert.ok(Math.abs(await railWidth() - viewport.width / 3) < 2, 'the Desk takes a third of the width')
      const rules = await p.evaluate(() => ['.kbn-col:not([hidden]) .kbn-col-head', '.pg-desk-thread > .pg-thread:not([hidden]) .pg-nav'].map(sel => document.querySelector(sel).getBoundingClientRect().bottom))
      assert.equal(rules[0], rules[1], 'the column\'s head and the thread\'s bar are ruled on one line')
      const divider = await p.locator('.pg-desk-divider').boundingBox()
      await p.mouse.move(divider.x, 400)
      await p.mouse.down()
      await p.mouse.move(viewport.width / 2, 400, { steps: 4 })
      await p.mouse.up()
      assert.ok(Math.abs(await railWidth() - viewport.width / 2) < 2, 'a drag on the divider moves it')
      const other = p.locator('.kbn-col:not([hidden]) .kbn-family-line').nth(3)
      const next = await other.getAttribute('data-card-uid')
      await other.click()
      await p.waitForFunction(slug => document.querySelector('.pg-desk-thread > .pg-thread:not([hidden]) .pg-bar-title')?.textContent === slug, next.split('/').at(-1))
      assert.equal(shown(), `${next}@umber-workstation`, 'another card takes its place')
      await p.keyboard.press('j')
      await p.waitForFunction(was => new URL(location.href).searchParams.get('f') !== was, `${next}@umber-workstation`)
      const moved = shown()
      await p.reload()
      await p.locator('.pg-desk-thread > .pg-thread:not([hidden]) .pg-bar-title').filter({ hasText: /\S/ }).waitFor()
      assert.equal(shown(), moved, 'a reload keeps the thread beside the Desk')
      assert.equal(await p.locator('.kbn-col:not([hidden]) .kbn-key-selected').getAttribute('data-card-uid'), moved.split('@')[0], 'its card is selected')
      await p.keyboard.press('Escape')
      await p.waitForFunction(() => !document.querySelector('.pg-desk[data-split]'))
      await shot('back')
      assert.equal(shown(), null, 'Escape returns to the whole Desk')
      assert.equal(await p.locator('.kbn-key-selected').getAttribute('data-card-uid'), moved.split('@')[0], 'the card last read is selected')
      await p.goForward()
      await p.waitForFunction(() => !!document.querySelector('.pg-desk[data-split]'))
      await p.locator('.pg-desk-thread > .pg-thread:not([hidden]) .pg-back').click()
      await p.waitForFunction(() => !document.querySelector('.pg-desk[data-split]'))
    } else {
      await p.goBack()
      await p.waitForFunction(() => !document.querySelector('.pg-desk[data-split]'))
      assert.equal(shown(), null, 'the browser\'s back returns to the Desk')
    }
    assert.equal(await p.locator('.kbn-family').first().isVisible(), true)

    // The board's round ✶ stands once, at the top of the Desk, and opens the board's own form.
    const start = p.getByRole('button', { name: /^New idea/ })
    assert.equal(await start.count(), 1, 'one ✶ shows')
    await p.locator('.pg-desk').evaluate(el => { el.scrollTop = 0 })
    const disc = await start.boundingBox()
    assert.ok(Math.abs(disc.width - disc.height) < 0.5 && disc.y + disc.height <= viewport.height, 'a disc in view')
    if (touch) {
      const at = { x: disc.x + disc.width / 2, y: disc.y + disc.height / 2 }
      const reached = await p.evaluate(({ x, y }) => [[-21, 0], [21, 0], [0, -21], [0, 21]].every(([dx, dy]) => document.elementFromPoint(x + dx, y + dy)?.closest('.kbn-col-action')), at)
      assert.ok(reached, 'a thumb\'s width around it presses it')
    }
    await (touch ? start.tap() : start.click())
    const form = p.getByRole('dialog', { name: 'New idea', exact: true })
    await form.waitFor()
    if (touch) {
      const small = await form.locator('select, button, input[type=text]').evaluateAll(els => els.filter(el => el.getBoundingClientRect().height < 44).map(el => el.className))
      assert.deepEqual(small, [], 'every control is a thumb tall')
      // iOS lays its keyboard over the page: only the visual viewport shrinks.
      await p.evaluate(() => {
        Object.defineProperty(window.visualViewport, 'height', { value: 430, configurable: true })
        window.visualViewport.dispatchEvent(new Event('resize'))
      })
      await form.locator('textarea').fill('Compare the two calibration runs')
      await p.waitForFunction(() => document.querySelector('.form-submit').getBoundingClientRect().bottom <= 430)
      const words = await form.locator('textarea').boundingBox()
      assert.ok(words.y >= 0 && words.y + 60 <= 430, 'the words show above the keyboard')
      await shot('form-keys')
      await p.evaluate(() => {
        delete window.visualViewport.height
        window.visualViewport.dispatchEvent(new Event('resize'))
      })
      await shot('form')
    }
    await form.locator('textarea').fill('Compare the two calibration runs')
    await form.locator('.form-submit').click()
    await form.waitFor({ state: 'detached' })
    const asked = await p.evaluate(() => window.__harness.requests.filter(r => /\/api\/v1\/capture$/.test(r.url)).map(r => JSON.parse(r.body)))
    assert.equal(asked.length, 1)
    assert.equal(asked[0].prompt, 'Compare the two calibration runs')
    assert.ok(asked[0].origin && asked[0].project_dir, 'the form names the host and the project')
    assert.ok(!asked[0].agent, 'and leaves the agent to Shuttle')
    assert.equal(asked[0].platform, touch ? 'ios' : undefined, 'a phone asks its own Rex to move there')
    await p.locator('.pg-said').filter({ hasText: 'Started a new thread' }).waitFor()

    // An address with `new` opens it too, with its words, once.
    await p.goto(`${url}&new=Sort%20the%20masks`)
    await form.waitFor()
    assert.equal(await form.locator('textarea').inputValue(), 'Sort the masks')
    assert.equal(new URL(p.url()).searchParams.has('new'), false, 'a reload is the Desk')
    assert.deepEqual(errors, [])
    console.log(`PASS desk page (${name})`)
    await context.close()
  }

  // In Rex, a card whose worker Rex holds is shown in its window; any other card, or an ⌥-click, opens beside the Desk.
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
  const p = await context.newPage()
  p.setDefaultTimeout(10000)
  const errors = []
  p.on('pageerror', error => errors.push(error.message))
  const goes = () => p.evaluate(() => window.__harness.requests.filter(r => /\/api\/v1\/go$/.test(r.url.split('?')[0])).map(r => JSON.parse(r.body).fiber_id))
  const split = () => p.locator('.pg-desk[data-split]').count()
  await p.goto(`${url}&in=rex`)
  const held = p.locator('.kbn-family[data-card-uid="kinematic"] > .kbn-family-head')
  await held.click({ position: { x: 40, y: 8 } })
  await p.waitForFunction(() => window.__harness.requests.some(r => /\/api\/v1\/go/.test(r.url)))
  assert.deepEqual(await goes(), ['kinematic'], 'a worker Rex holds is shown in its window')
  assert.equal(await split(), 0, 'and nothing opens beside the Desk')
  await held.click({ position: { x: 40, y: 8 }, modifiers: ['Alt'] })
  await p.locator('.pg-desk-thread > .pg-thread:not([hidden]) .pg-bar-title').filter({ hasText: 'kinematic' }).waitFor()
  assert.deepEqual(await goes(), ['kinematic'], 'an ⌥-click opens its thread beside the Desk instead')
  await p.keyboard.press('Escape')
  await p.waitForFunction(() => !document.querySelector('.pg-desk[data-split]'))
  const quiet = p.locator('.kbn-col-waiting .kbn-family[data-card-uid="move"]')
  await quiet.click({ position: { x: 40, y: 8 } })
  await p.locator('.pg-desk-thread > .pg-thread:not([hidden]) .pg-bar-title').filter({ hasText: 'move' }).waitFor()
  assert.deepEqual(await goes(), ['kinematic'], 'a card with no worker opens beside the Desk')
  await p.keyboard.press('k')
  await p.waitForFunction(() => new URL(location.href).searchParams.get('f') !== 'move@umber-workstation')
  assert.deepEqual(await goes(), ['kinematic'], 'a key moves the thread beside the Desk and never Rex')
  assert.deepEqual(errors, [])
  console.log('PASS desk page (rex)')
  await context.close()
} finally {
  await browser.close()
}
