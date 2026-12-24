import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { launchBrowser } from './browser.mjs'

// Work from the Fleet Map: Now lists the threads that wait with their
// questions, a question is answered on the map and leads to the next one, and
// a place starts work filed under it, in the board's form for new work. On a
// phone every control fits the screen, the box a thumb taps comes to the top
// of a full sheet, the form's words and buttons stay in reach of a keyboard,
// and a thread opens in the iPhone's Rex. Over a full loom the notes side
// leads to a place that has grown over, reads it and asks an agent to tidy it,
// and a note moves to another home and back.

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
    const spill = await el.evaluate(e => (e.matches('.rd-btn:not(.back)') ? e.scrollWidth - e.clientWidth : 0))
    assert.ok(spill <= 0, `${selector} "${await el.textContent()}" holds more than fits it, by ${spill}px`)
  }
}

try {
  for (const phone of [true, false]) {
    const what = phone ? 'phone' : 'desktop'
    const errors = []
    /** The map at `address`, as someone sees it who has not been there before. */
    const open = async address => {
      const context = await browser.newContext(
        phone ? { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true } : { viewport: { width: 1440, height: 900 } },
      )
      const page = await context.newPage()
      page.setDefaultTimeout(60_000)
      page.on('pageerror', error => errors.push(error.message))
      await page.goto(address)
      await page.locator('.pg-map').waitFor()
      await page.locator('.map-loading').waitFor({ state: 'hidden' })
      return page
    }
    let p = await open(url)

    // Now counts what waits and quotes it.
    await p.locator('.map-now-dot:not([hidden])').waitFor({ state: 'attached' })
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
    await p.locator('.map-now-dot:not([hidden])').waitFor({ state: 'attached' })
    await next.click()
    await p.locator('.map-surface .rd-title', { hasText: 'Remote tunnel blocked' }).waitFor()

    // On a phone the thread opens in the iPhone's Rex, and its text is a tap away.
    if (phone) {
      await fits(p, '.map-surface .rd-btn')
      assert.equal(await p.locator('.map-surface .rd-btn.open').textContent(), 'Read')
      await p.locator('.map-surface .rd-btn.rex').click()
      await p.locator('.map-toast', { hasText: /Remote tunnel blocked/ }).waitFor()
      const pill = p.locator('.map-next')
      if (await pill.isVisible()) {
        const [notice, onward] = [await p.locator('.map-toast').boundingBox(), await pill.boundingBox()]
        assert.ok(notice.y + notice.height <= onward.y, `a notice covers Next: ${JSON.stringify({ notice, onward })}`)
      }
      const [went] = await posts(p, '/api/v1/go')
      assert.deepEqual({ ...went, fiber_id: undefined }, { fiber_id: undefined, origin: 'cedar', platform: 'ios' })
    }

    // A place starts work filed under it.
    await p.locator('.map-surface .rd-context .rd-place', { hasText: 'Engine' }).click()
    await p.locator('.map-surface .rd-title', { hasText: 'Engine' }).waitFor()
    await p.locator('.map-surface .rd-btn.start').click()
    const form = p.locator('.app-dialog-card')
    await form.getByText('Start work at Engine').waitFor()
    await form.getByText('Filed under Engine').waitFor()
    // Its threads' own host and project are chosen already, and the rest is the board's form as it is.
    const chosen = await form.locator('.form-select').evaluateAll(els => els.map(el => el.selectedOptions[0].textContent))
    assert.equal(chosen.length, 4, `host, project, agent and effort: ${chosen}`)
    assert.ok(['umber', 'basalt', 'cedar'].includes(chosen[0]), `the place's own host: ${chosen}`)
    assert.match(chosen[1], /pelagic/)
    const words = form.locator('.capture-yap')
    await words.fill('Measure the cache')
    await fits(p, '.app-dialog-card, .capture-yap, .form-select, .form-btn')
    // Keys go to the form, and Escape closes it alone.
    await p.keyboard.press('Escape')
    await form.waitFor({ state: 'detached' })
    assert.equal(await title(p), 'Engine')
    await p.locator('.map-surface .rd-btn.start').click()
    await words.fill('Measure the cache')
    await form.locator('.form-submit').click()
    await p.locator('.map-toast', { hasText: `Started on ${chosen[0]}` }).waitFor()
    const [start] = await posts(p, '/api/v1/capture')
    assert.match(start.prompt, /^Measure the cache\n[^]*`pelagic\/engine`/)
    assert.equal(start.origin, chosen[0])
    assert.equal(start.project_dir, '/work/pelagic')
    assert.ok(!start.agent, 'the agent is left to Shuttle')
    await p.locator('.map-now-btn').click()
    await p.locator('.map-surface .rd-section-title', { hasText: 'Just started' }).waitFor()

    // The notes: how big each place is, and where they have grown over.
    await p.context().close()
    p = await open(`${url}&map=loom`)
    await p.locator('.map-now-btn').click()
    await p.locator('.map-surface [role="tab"]', { hasText: 'Notes' }).click()
    await p.locator('.map-surface .rd-title', { hasText: /notes and/ }).waitFor()
    assert.ok((await p.locator('.map-surface .rd-row-bar').count()) >= 5, 'every place shows its size')
    await fits(p, '.map-surface .rd-row, .map-surface .rd-row-bar, .map-surface [role="tab"]')
    const overgrown = p.locator('.map-surface .rd-row', { hasText: /\d of \d+ notes untended/ }).first()
    const place = await overgrown.locator('.rd-row-name').textContent()
    await overgrown.click()
    await p.locator('.map-surface .rd-title', { hasText: place }).waitFor()
    await p.locator('.map-surface .rd-btn', { hasText: 'Tidy this up' }).click()
    const tidy = p.locator('.app-dialog-card')
    const asked = tidy.locator('.capture-yap')
    await asked.waitFor()
    assert.match(await asked.inputValue(), /^Tidy the notes in [^]*make your best judgment/)
    await fits(p, '.app-dialog-card, .capture-yap, .form-select, .form-btn')
    const cut = await asked.evaluate(el => el.scrollHeight - el.clientHeight)
    assert.ok(cut <= 0, `the words are cut off by ${cut}px`)
    if (phone) {
      // With half the screen gone to the keyboard, Spawn is still in reach.
      await p.setViewportSize({ width: 390, height: 480 })
      const spawn = await tidy.locator('.form-submit').boundingBox()
      assert.ok(spawn.y >= 0 && spawn.y + spawn.height <= 480, `Spawn is off the screen: ${JSON.stringify(spawn)}`)
      await p.setViewportSize({ width: 390, height: 844 })
    }
    await tidy.locator('.form-cancel').click()
    await tidy.waitFor({ state: 'detached' })

    // The place is a note of its own: it is read over the map, and back returns to it.
    await p.locator('.map-surface .rd-btn.read').click()
    await p.locator('.map-surface .rd-note').waitFor()
    await fits(p, '.map-surface .rd-btn')
    await p.locator('.map-surface .rd-btn.back').click()
    await p.locator('.map-surface .rd-btn', { hasText: 'Tidy this up' }).waitFor()

    // A note is picked up, filed somewhere else, and put back.
    const stale = p.locator('.map-surface .rd-section', { has: p.locator('.rd-section-title', { hasText: 'Untended' }) }).locator('.rd-row').first()
    const name = await stale.locator('.rd-row-name').textContent()
    await stale.click()
    await p.locator('.map-surface .rd-title', { hasText: name }).waitFor()
    await p.locator('.map-surface .rd-btn', { hasText: /^Move$/ }).click()
    await p.locator('.map-carry', { hasText: `Moving ${name}` }).waitFor()
    await fits(p, '.map-carry, .map-carry .rd-btn')
    await p.locator('.map-now-btn').click()
    await p.locator('.map-surface [role="tab"]', { hasText: 'Notes' }).click()
    await p.locator('.map-surface .rd-section', { hasText: 'What the rest leans on' }).locator('.rd-row').nth(1).click()
    await p.locator('.map-surface .rd-btn', { hasText: 'Move it here' }).click()
    await p.locator('.map-carry', { hasText: 'now lives in' }).waitFor()
    await p.locator('.map-carry .rd-btn', { hasText: 'Put it back' }).click()
    await p.locator('.map-carry').waitFor({ state: 'hidden' })
    const moves = await posts(p, '/api/v1/felt-nest')
    assert.equal(moves.length, 2)
    assert.ok(moves[0].fiber_id && moves[0].parent, JSON.stringify(moves))
    assert.deepEqual(errors, [])
    await p.context().close()
  }
  console.log('fleetMapWork: ok')
} finally {
  await browser.close()
}
