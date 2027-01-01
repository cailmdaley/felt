// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settle } from '../board/testFixtures.js'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { CountingGl } from './land/countingGl.js'
import { Engine } from './land/engine.js'
import { layout } from './layout.js'
import { openCapture, type OpenCaptureOptions } from '../forms/mountForms.js'
import { MapPage } from '../pages/MapPage.js'
import type { TableView } from './tableCamera.js'
import { TREE_FLAG_FIBER, TREE_FLAG_UNTENDED } from './tree.js'
import type { AtlasLayout, LandHex, TreeRow } from './types.js'
import { buildWorld, type World } from './world.js'

vi.mock('../forms/mountForms.js', () => ({ openCapture: vi.fn(async () => {}) }))

type Inside = Record<string, unknown> & {
  atlas: AtlasLayout | null
  view: TableView
  pinned: { id?: string } | null
  bundle: ReturnType<typeof mapTerrainFixture>
}

/** The fixture's world, raised once for every test. */
let raised: World | undefined
const world = (): World => {
  raised ??= Object.assign({}, ...[...buildWorld({ bundle: mapTerrainFixture(), finest: 256 }, { shapes: new Map(), atlas: null, land: null, towns: null })].filter(Boolean)) as World
  return { land: raised.land, atlas: structuredClone(raised.atlas), towns: structuredClone(raised.towns) }
}

/** A page whose graphics card draws nothing, and whose frames come when the test says. */
function mountPage() {
  let nextId = 1
  const pending = new Map<number, FrameRequestCallback>()
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = nextId++
    pending.set(id, cb)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    pending.delete(id)
  })
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(((kind: string) => (kind === 'webgl2' ? new CountingGl(1280, 720).context : null)) as never)
  const render = vi.spyOn(Engine.prototype, 'render').mockImplementation(() => {})
  const page = new MapPage({ base: '', route: { page: 'map', inRex: false, inMap: false }, navigate: vi.fn() })
  document.body.append(page.el)
  const p = page as unknown as Inside
  return {
    page,
    p,
    render,
    flushRaf(now: number): boolean {
      if (pending.size === 0) return false
      const batch = [...pending.entries()]
      pending.clear()
      for (const [, cb] of batch) cb(now)
      return true
    },
    hasPendingRaf: () => pending.size > 0,
    call: (name: string, ...args: unknown[]) => (p[name] as (...a: unknown[]) => unknown).apply(page, args),
  }
}

/** The same page with the fixture's world on screen, as after its first load. */
function mountShown(change: (w: World) => void = () => {}) {
  const m = mountPage()
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })))
  m.p.scheduleCompositePoll = vi.fn()
  m.p.refreshTerrain = vi.fn(async () => undefined)
  const w = world()
  m.p.bundle = mapTerrainFixture()
  m.call('openLandscape')
  m.call('placeWorld', w)
  m.call('restate')
  change(w)
  m.call('dress', true, false)
  m.call('showWorld')
  return m
}

const touch = (media: string) => ({ matches: media.includes('coarse'), media, addEventListener() {}, removeEventListener() {} })

describe('MapPage', () => {
  const pages: MapPage[] = []
  const open = <T extends { page: MapPage }>(m: T): T => {
    pages.push(m.page)
    return m
  }

  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    vi.restoreAllMocks()
    vi.mocked(openCapture).mockClear()
  })

  afterEach(() => {
    for (const p of pages.splice(0)) p.dispose()
    document.body.replaceChildren()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows an ask on a quiet continent as resting, and says why a first world did not come up', () => {
    const { page, p, call } = open(mountPage())
    const bundle = mapTerrainFixture()
    const asks = bundle.cities.filter(c => c.state === 'ask')
    const quiet = asks[0].continent
    p.bundle = { ...bundle, mapConfig: { ...bundle.mapConfig, quiet: [quiet] } }
    p.atlas = layout(bundle)
    call('restate')
    const asking = p.atlas.fibers.filter(f => f.state === 'ask')
    expect(asking.map(f => f.id).sort()).toEqual(asks.filter(c => c.continent !== quiet).map(c => c.id).sort())

    vi.spyOn(console, 'error').mockImplementation(() => {})
    call('failWorld', new Error('no room left'))
    const cover = page.el.querySelector<HTMLElement>('.map-loading')!
    expect(cover.hidden).toBe(false)
    expect(cover.textContent).toContain('no room left')
    expect(cover.querySelector<HTMLElement>('.map-retry')!.hidden).toBe(false)
  })

  it('shows the whole world at first, and the place it was left at after that, before the cover lifts', () => {
    const first = open(mountShown())
    const cover = () => first.page.el.querySelector<HTMLElement>('.map-loading')!
    expect(cover().hidden).toBe(true)
    expect(first.render).toHaveBeenCalled()
    const whole = first.p.view.dist
    const near = first.p.atlas!.continents[1]!
    first.p.view = { ...first.p.view, x: near.x + 0.5, z: near.z - 0.5, y: 0.4, dist: whole / 5 }
    first.call('saveView')
    // It is kept by the country it looks at, wherever that lay at the time.
    const kept = JSON.parse(sessionStorage.getItem('fleet-map:view')!)
    sessionStorage.setItem('fleet-map:view', JSON.stringify({ ...kept, x: 400, z: 400 }))
    const again = open(mountShown()).p.view
    expect(again.x).toBeCloseTo(near.x + 0.5, 6)
    expect(again.z).toBeCloseTo(near.z - 0.5, 6)
    expect(again.dist).toBeCloseTo(whole / 5, 6)
    // A view kept by an old map says nothing about this one.
    sessionStorage.setItem('fleet-map:view', JSON.stringify({ x: 3, z: -2, y: 0.4, dist: whole / 5, selection: null, lens: null }))
    expect(open(mountShown()).p.view.dist).toBeCloseTo(whole, 6)
    // It raises the whole world three times over.
  }, 20_000)

  it('draws while the eye travels, breathes while a light is in view, then sleeps until something stirs it', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    const { page, render, flushRaf, hasPendingRaf } = open(mountShown())
    let now = performance.now()
    /** Runs `ms` of the page's life at 60 frames a second and returns how many of them it drew. */
    const live = (ms: number): number => {
      const before = render.mock.calls.length
      for (const end = now + ms; now < end; ) {
        now += 16
        vi.advanceTimersByTime(16)
        flushRaf(now)
      }
      return render.mock.calls.length - before
    }
    live(3000)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '+', bubbles: true, cancelable: true }))
    expect(live(320)).toBeGreaterThan(12)
    live(2000)
    // At most ten breaths a second.
    const breaths = live(5000)
    expect(breaths).toBeGreaterThan(20)
    expect(breaths).toBeLessThanOrEqual(50)
    live(20_000)
    expect(live(5000)).toBe(0)
    expect(hasPendingRaf()).toBe(false)
    page.el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    expect(hasPendingRaf()).toBe(true)
  })

  it('under a finger: draws fewer pixels while it drags, and every pixel at rest', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    vi.stubGlobal('matchMedia', touch)
    vi.stubGlobal('devicePixelRatio', 3)
    const { p, call, render, flushRaf } = open(mountShown())
    p.pickTarget = () => null
    let now = performance.now()
    const live = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        now += 16
        vi.advanceTimersByTime(16)
        flushRaf(now)
      }
    }
    const scale = () => render.mock.calls.at(-1)![5] as number
    live(200)
    expect(scale()).toBe(1)
    call('dispatch', { type: 'down', id: 1, kind: 'touch', p: { x: 100, y: 200 }, t: now, button: 0 })
    for (let i = 1; i < 12; i++) {
      call('dispatch', { type: 'move', id: 1, p: { x: 100 + i * 9, y: 200 }, t: now })
      live(1)
    }
    expect(scale()).toBeLessThan(1)
    call('dispatch', { type: 'cancel', id: 1, t: now })
    live(60)
    expect(scale()).toBe(1)
  })

  it('turns under two fingers, brings up a compass, and faces north again on a press', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] })
    vi.stubGlobal('matchMedia', touch)
    const { page, p, call, flushRaf, hasPendingRaf } = open(mountShown())
    p.pickTarget = () => null
    let now = performance.now()
    const live = (frames: number) => {
      for (let i = 0; i < frames; i++) {
        now += 16
        vi.advanceTimersByTime(16)
        flushRaf(now)
      }
    }
    const compass = page.el.querySelector<HTMLElement>('.map-compass')!
    /** Two fingers set down, turned by `angle` clockwise about the middle of the map, and lifted. */
    const twist = (angle: number) => {
      const at = (id: number, a: number) => ({ x: 200 + 80 * Math.cos(a + id * Math.PI), y: 300 + 80 * Math.sin(a + id * Math.PI) })
      for (const id of [1, 2]) call('dispatch', { type: 'down', id, kind: 'touch', p: at(id, 0), t: now, button: 0 })
      for (let i = 1; i <= 30; i++) {
        for (const id of [1, 2]) call('dispatch', { type: 'move', id, p: at(id, (angle * i) / 30), t: now })
        live(1)
      }
      for (const id of [1, 2]) call('dispatch', { type: 'up', id, p: at(id, angle), t: now })
    }
    live(200)
    expect(compass.hidden).toBe(true)
    twist(0.8)
    live(90)
    expect(p.view.turn).toBeLessThan(-0.5)
    expect(compass.hidden).toBe(false)
    expect(compass.innerHTML).toContain(`rotate(${(-p.view.turn).toFixed(3)}rad)`)
    // A page left turned comes back turned.
    call('saveView')
    expect(JSON.parse(sessionStorage.getItem('fleet-map:view')!).turn).toBeCloseTo(p.view.turn, 2)
    compass.click()
    live(200)
    expect(p.view).toMatchObject({ turn: 0, tilt: 0 })
    expect(compass.hidden).toBe(true)
    live(1500)
    expect(hasPendingRaf()).toBe(false)
  })

  it('wakes a sleeping page when the options menu opens and closes, and opens shortcut help on ? or menu item', async () => {
    const { page, flushRaf, hasPendingRaf } = open(mountShown())
    await settle()
    let now = performance.now()
    const sleep = () => {
      now += 60_000
      for (let i = 0; i < 20 && hasPendingRaf(); i++) flushRaf((now += 200))
      expect(hasPendingRaf()).toBe(false)
    }
    sleep()

    // Opening the ⋯ options popover wakes the loop.
    const opener = page.el.querySelector<HTMLButtonElement>('.map-menu-btn')!
    opener.focus()
    opener.click()
    await settle()
    const popover = page.el.querySelector('ui-popover') as HTMLElementTagNameMap['ui-popover']
    expect(popover.open).toBe(true)
    expect(hasPendingRaf()).toBe(true)
    sleep()

    // Pressing Escape on the focused control closes the popover, returns focus to ⋯, and wakes the loop again.
    ;(document.activeElement ?? window).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await settle()
    expect(popover.open).toBe(false)
    expect(document.activeElement).toBe(opener)
    expect(hasPendingRaf()).toBe(true)

    // Pressing ? opens the board's KeymapHelp with the Map section, and ? closes it.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }))
    await settle()
    const dialog = document.querySelector('.kbn-keymap-dialog')
    expect(dialog).toBeTruthy()
    expect(dialog?.querySelector('.kbn-keymap-sections h3')?.textContent).toBe('Map')
    expect(dialog?.textContent).toContain('Show or hide place names')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: '?', shiftKey: true, bubbles: true, cancelable: true }))
    await settle()
    expect(document.querySelector('.kbn-keymap-dialog')).toBeNull()

    // Clicking "Keyboard shortcuts" inside ⋯ closes the popover and opens KeymapHelp.
    opener.click()
    await settle()
    expect(popover.open).toBe(true)
    page.el.querySelector<HTMLButtonElement>('.map-shortcuts-btn')!.click()
    await settle()
    expect(popover.open).toBe(false)
    expect(document.querySelector('.kbn-keymap-dialog')).toBeTruthy()
  })

  it('letters continents across their land with inline state counts and hands over to countries on zoom', () => {
    const { p, call } = open(mountShown())
    const labelEls = p.labelEls as Array<{
      kind: string
      el: HTMLButtonElement
      nameEl?: HTMLSpanElement
      p: { x: number; y: number; z: number }
      continent?: { id: string; name: string; shared: boolean; total: number }
    }>
    const named = (name: string) => labelEls.find(l => l.kind === 'continent' && l.continent?.name === name)!
    const meridian = named('Meridian')
    const shoals = named('Shoals')
    expect(meridian.nameEl?.childElementCount).toBe('Meridian'.length)
    expect(meridian.el.textContent).toContain('Meridian')
    expect(meridian.el.querySelector('.shared-mark')).toBeNull()
    // Its threads wait for review, which a name does not count; Solstice has one that asks.
    expect(meridian.el.querySelector('.cl-counts')).toBeNull()
    expect(named('Solstice').el.querySelector('.cl-counts')?.textContent).toBe('◆1')
    expect(shoals.el.classList.contains('islet')).toBe(true)
    expect(shoals.nameEl?.childElementCount).toBe('Shoals'.length)

    const emptyTown = new Set<string>()
    const wanted = (l: unknown, sel = false) => call('labelWanted', l, sel, emptyTown)
    const whole = p.view
    /** The eye over `at`, `k` times as near as where it sees the whole world. */
    const near = (k: number, at = meridian.p): void => {
      p.view = { x: at.x, y: at.y, z: at.z, dist: whole.dist / k, turn: 0, tilt: 0 }
    }
    // From afar every continent, small islands too, is named even with names off.
    expect(wanted(meridian)).toBe(true)
    expect(wanted(shoals)).toBe(true)

    // Region names are hidden when zoomed in; only what is selected is named until they are turned on.
    const areaLabel = labelEls.find(l => l.kind === 'area')!
    near(12)
    expect(wanted(meridian)).toBe(false)
    expect(wanted(meridian, true)).toBe(true)
    expect(wanted(shoals)).toBe(false)
    expect(wanted(areaLabel)).toBe(false)
    expect(wanted(areaLabel, true)).toBe(true)

    // Pressing N toggles place names on and keeps the choice for the session.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }))
    expect(p.showNames).toBe(true)
    expect(JSON.parse(sessionStorage.getItem('fleet-map:view') || '{}').names).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', bubbles: true }))
    expect(p.showNames).toBe(false)
    expect(JSON.parse(sessionStorage.getItem('fleet-map:view') || '{}').names).toBe(false)

    // A continent's name is sized by its land on screen from afar.
    const tiers = ['xs', 'sm', 'md', 'lg', 'xl', '2xl']
    const rankOf = (el: HTMLElement) => tiers.indexOf(el.dataset.size ?? '2xl')
    p.view = whole
    call('positionLabels')
    expect(rankOf(meridian.el)).toBeGreaterThan(rankOf(shoals.el))
  })

  it('under a finger: walks to each asking thread, points to those off screen, and a double-tap takes its first tap back', () => {
    vi.stubGlobal('matchMedia', touch)
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 844)
    let asking: string[] = []
    const { page, p, call, flushRaf } = open(
      mountShown(({ atlas }) => {
        // Two threads ask, as far apart as the world allows.
        const cities = [...atlas.fibers].sort((a, b) => a.x - b.x)
        const two = [cities[0], cities[cities.length - 1]]
        for (const f of atlas.fibers) if (f.state === 'ask') f.state = 'resting'
        for (const f of two) f.state = 'ask'
        asking = two.map(f => f.id)
      }),
    )

    const dock = page.el.querySelector<HTMLElement>('.map-dock')!
    const pinned = () => p.pinned?.id ?? null
    let now = performance.now()
    const land = () => {
      now = performance.now() + 5000
      flushRaf(now)
      flushRaf(now + 20)
    }
    const beacons = () => [...page.el.querySelectorAll<HTMLButtonElement>('.map-beacon:not([hidden])')]

    // Close in on the first: the other lies off screen, and the map's edge says so.
    dock.querySelector<HTMLButtonElement>('.map-dock-ask')!.click()
    const first = pinned()!
    expect(asking).toContain(first)
    land()
    expect(beacons()).toHaveLength(1)
    const next = page.el.querySelector<HTMLButtonElement>('.map-next')!
    expect(next.hidden).toBe(false)
    expect(next.textContent).toBe('Next asking · 1 of 2')

    // Next, the edge marker and the walk's wrap each reach the other one.
    next.click()
    const second = pinned()!
    expect(second).not.toBe(first)
    land()
    beacons()[0].click()
    expect(pinned()).toBe(first)
    land()

    // A double-tap on the sea zooms in and keeps the thread selected.
    p.pickTarget = () => null
    const { dist } = p.view
    const q = { x: 100, y: 200 }
    for (const [id, t] of [[1, 0], [2, 150]]) {
      call('dispatch', { type: 'down', id, kind: 'touch', p: q, t, button: 0 })
      call('dispatch', { type: 'up', id, p: q, t: t + 30 })
      if (id === 1) expect(pinned()).toBeNull()
    }
    expect(pinned()).toBe(first)
    land()
    expect(p.view.dist / dist).toBeCloseTo(0.5, 1)

    // The place is remembered past the tab.
    sessionStorage.clear()
    expect(JSON.parse(localStorage.getItem('fleet-map:view') || '{}').selection).toContain('thread:')
  })

  it('with a mouse, a trackpad or keys: turns and tilts, walks what runs and asks, and points off screen', () => {
    const { page, p, flushRaf } = open(
      mountShown(({ atlas }) => {
        const cities = [...atlas.fibers].sort((a, b) => a.x - b.x)
        for (const f of cities) f.state = 'resting'
        for (const f of [cities[0], cities[cities.length - 1]]) f.state = 'ask'
        for (const f of cities.slice(1, 3)) f.state = 'working'
      }),
    )
    const canvas = page.el.querySelector<HTMLCanvasElement>('canvas')!
    canvas.setPointerCapture = () => {}
    let now = performance.now()
    const land = () => {
      now = performance.now() + 5000
      for (let i = 0; i < 4; i++) flushRaf((now += 200))
    }
    const press = (key: string, more: KeyboardEventInit = {}) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...more }))
      land()
    }
    const at = (type: string, x: number, y: number, more: Record<string, unknown> = {}) => {
      const e = new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, cancelable: true })
      const { target = canvas, ...set } = more as { target?: Element }
      Object.assign(e, { pointerId: 1, pointerType: 'mouse' })
      for (const [k, v] of Object.entries(set)) Object.defineProperty(e, k, { value: v })
      target.dispatchEvent(e)
      return e
    }
    const way = () => [p.view.turn, p.view.tilt]
    const compass = page.el.querySelector<HTMLButtonElement>('.map-compass')!
    const north = () => {
      compass.click()
      land()
      expect(way()).toEqual([0, 0])
    }
    land()

    // The other button, dragged right and up: turned, and looking along the ground.
    expect(compass.hidden).toBe(false)
    at('pointerdown', 400, 400, { button: 2 })
    at('pointermove', 500, 340)
    land()
    at('pointerup', 500, 340)
    land()
    expect(p.view.turn).toBeCloseTo(0.5, 6)
    expect(p.view.tilt).toBeLessThan(-0.2)
    expect(at('contextmenu', 500, 340).defaultPrevented).toBe(true)
    north()

    // A scroll with a key held; without one it zooms.
    const { dist } = p.view
    for (let i = 0; i < 10; i++) at('wheel', 400, 400, { deltaX: -60, deltaY: 0, deltaMode: 0, altKey: true })
    land()
    expect(p.view.turn).toBeCloseTo(1.5, 6)
    expect(p.view.dist).toBe(dist)
    north()

    // Safari's trackpad: two fingers twist by 40 degrees and spread by half.
    at('gesturestart', 400, 400, { scale: 1, rotation: 0 })
    for (let i = 1; i <= 20; i++) {
      at('gesturechange', 400, 400, { scale: 1 + i / 40, rotation: 2 * i })
      flushRaf((now += 16))
    }
    at('wheel', 400, 400, { deltaX: 0, deltaY: -100, deltaMode: 0, ctrlKey: true })
    at('gestureend', 400, 400, { scale: 1.5, rotation: 40 })
    land()
    expect(p.view.turn).toBeLessThan(-0.4)
    expect(p.view.turn).toBeGreaterThan(-0.7)
    expect(p.view.dist / dist).toBeCloseTo(1 / 1.5, 2)
    north()

    // Keys, and the compass under a hand.
    press('ArrowRight', { shiftKey: true })
    press('ArrowUp', { shiftKey: true })
    expect(way()).toEqual([Math.PI / 12, -0.25])
    north()
    at('pointerdown', 10, 10, { target: compass, button: 0 })
    at('pointermove', 60, 10, { target: compass })
    at('pointerup', 60, 10, { target: compass })
    at('click', 60, 10, { target: compass, detail: 1 })
    land()
    expect(p.view.turn).toBeCloseTo(0.25, 6)

    // What runs is one key away, and Next goes on from it beside the panel.
    const next = page.el.querySelector<HTMLButtonElement>('.map-next')!
    expect(next.hidden).toBe(true)
    press('r')
    const first = p.pinned?.id
    expect(next.textContent).toBe('Next working · 1 of 2')
    next.click()
    land()
    expect(p.pinned?.id).not.toBe(first)
    expect(page.el.querySelectorAll('.map-beacon:not([hidden])').length).toBeGreaterThan(0)
  })

  it('names what a still finger is on, above it, until the finger goes', () => {
    vi.stubGlobal('matchMedia', touch)
    const { page, p, call, flushRaf } = open(mountShown())
    const fiber = p.atlas!.fibers[0]
    p.pickTarget = () => ({ item: fiber, how: 'ensure' })
    const tip = page.el.querySelector<HTMLElement>('.map-tooltip')!
    const t = performance.now()
    call('dispatch', { type: 'down', id: 1, kind: 'touch', p: { x: 100, y: 300 }, t, button: 0 })
    flushRaf(t + 100)
    expect(tip.style.display).not.toBe('block')
    flushRaf(t + 600)
    expect(tip.style.display).toBe('block')
    expect(tip.textContent).toContain(fiber.name)
    expect(parseFloat(tip.style.top)).toBeLessThan(300)
    call('dispatch', { type: 'up', id: 1, p: { x: 100, y: 300 }, t: t + 700 })
    expect(tip.style.display).toBe('none')
    expect(p.pinned).toBeNull()

    // Holding a finger on a continent label tells what is there above the finger; hovering a mouse over it does not.
    const continent = p.atlas!.continents[0]
    const labelEl = document.createElement('div')
    const label = { kind: 'continent' as const, continent, el: labelEl, p: { x: 0, y: 0, z: 0 } }
    p.placedLabels = [{ item: label, rect: { x: 60, y: 280, w: 80, h: 24 } }]
    p.pickTarget = () => ({ label })
    call('onHover', { x: 100, y: 292 })
    expect(tip.style.display).toBe('none')
    call('onHold', { x: 100, y: 292 })
    expect(tip.style.display).toBe('block')
    expect(tip.textContent).toContain(continent.name)
    expect(parseFloat(tip.style.top)).toBeLessThan(292)
    call('untell')
    expect(tip.style.display).toBe('none')
  })

  it('finds under a click the deepest region at least 44 px across, by mouse and touch, however near', () => {
    const { p, call } = open(mountShown())
    const atlas = p.atlas!
    const sample = atlas.cells.find(m => m.region !== m.continent)!
    p.landHitAt = () => ({ point: { x: sample.x, y: 0.25, z: sample.z } })
    p.cityPoints = () => []
    const upp = call('upp') as number
    const whole = p.view.dist
    /** The eye over the sample, where a pixel covers `at` world units. */
    const see = (at: number): void => {
      p.view = { x: sample.x, z: sample.z, y: 0.25, dist: (whole * at) / upp, turn: 0, tilt: 0 }
    }
    for (const kind of ['mouse', 'touch'] as const) {
      const pick = () => call('pickTarget', { x: 400, y: 300 }, kind) as { item?: { isContinent?: boolean; id?: string } } | null
      see(0.2)
      expect(pick()?.item).toMatchObject({ isContinent: true, id: sample.continent })
      for (const near of [0.09, 0.04, 0.02, 0.01]) {
        see(near)
        const reg = atlas.regions.find(r => r.id === pick()?.item?.id)!
        expect(reg).toBeTruthy()
        expect(reg.depth === 0 || reg.extent >= 44 * (call('upp') as number)).toBe(true)
      }
    }
  })

  it('draws the border of the country a selection lives in, and of what a search finds, and none for neither', () => {
    const { p, call } = open(mountShown())
    const atlas = p.atlas!
    const mark = vi.spyOn(p.landscape as { mark(own: LandHex[] | null, others: LandHex[], cell: number): void }, 'mark')
    const own = () => mark.mock.calls.at(-1)![0]
    const thread = atlas.fibers.find(f => f.regionId && f.regionId !== f.continent)!
    p.pinned = thread
    call('updateLineageHighlight')
    const home = atlas.regions.find(r => r.id === thread.regionId)!
    const within = new Set(atlas.regions.filter(r => r.continent === home.continent && home.pre <= r.pre && r.pre <= home.post).map(r => r.id))
    expect(own()!.length).toBeGreaterThan(0)
    expect(own()!.every(m => within.has(m.region))).toBe(true)
    expect(own()!.length + mark.mock.calls.at(-1)![1].length).toBe(atlas.cells.length)

    p.pinned = null
    p.lens = { type: 'search', value: 'x', contIds: new Set([thread.continent]), areaIds: new Set(), cityIds: new Set(), activeContIds: new Set() }
    call('updateLineageHighlight')
    expect(new Set(own()!.map(m => m.continent))).toEqual(new Set([thread.continent]))

    p.lens = null
    call('updateLineageHighlight')
    expect(own()).toBeNull()
  })

  it('lights what runs or asks from afar, and a finished thread only when it is picked or looked for', () => {
    const { page, p, call } = open(mountShown())
    const lit = () => (call('lights') as Array<{ kind: string }>).filter(l => l.kind === 'review').length
    const finished = (p.atlas as World['atlas']).fibers.filter(f => f.state === 'review')
    expect(finished.length).toBeGreaterThan(1)
    expect((call('lights') as unknown[]).length).toBeGreaterThan(0)
    expect(lit()).toBe(0)
    p.pinned = finished[0]
    expect(lit()).toBe(1)
    p.pinned = null
    p.lens = { type: 'state', value: 'review' }
    expect(lit()).toBe(finished.length)
    page.dispose()
  })

  it('drops removed hosts from origins on composite poll and hides Temper/Discard on a pinned off-fleet review thread', async () => {
    const { page, p } = open(mountPage())

    const base = mapTerrainFixture()
    const reviewCity = base.cities.find(c => c.id === 'solstice/cross/kappa-gal')!
    expect(reviewCity.state).toBe('review')
    expect(reviewCity.origin).toBe('partner-cluster')

    // Initially terrain claims partner-cluster is in origins (stale terrain cache).
    const staleBundle = {
      ...base,
      origins: { ...base.origins, 'partner-cluster': { stale: false, fibers: 1 } },
    }
    const atlas = layout(staleBundle)
    p.bundle = staleBundle
    p.atlas = atlas
    p.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    p.regionById = new Map((atlas.regions ?? []).map(r => [r.id, r]))
    const placed = atlas.fibers.find(f => f.id === reviewCity.id)!
    p.pinned = placed
    ;(p.renderSelection as () => void).call(page)

    const actionLabels = () =>
      [...page.el.querySelectorAll('.map-surface .rd-actions button, .map-surface .rd-actions a')].map(el => el.textContent)
    expect(actionLabels()).toStrictEqual(['Discard', 'Temper', 'Open in Rex ›', 'Open thread ›'])

    // Live composite poll reports the authoritative fleet origins without partner-cluster.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify({ origins: base.origins, fibers: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    )

    await (p.pollComposite as () => Promise<void>).call(page)

    expect(Object.keys((p.bundle as { origins: Record<string, unknown> }).origins)).not.toContain('partner-cluster')
    expect(actionLabels()).toStrictEqual(['Open thread ›'])
  })

  /** A page over the fixture's world, answering its polls with nothing. */
  function mountWorld(tree?: TreeRow[]) {
    const { page, p } = open(mountPage())
    const calls: { path: string; body: Record<string, unknown> }[] = []
    const answers: Record<string, () => Response> = {}
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const path = String(url).split('?')[0]
        if (init?.method === 'POST') calls.push({ path, body: JSON.parse(String(init.body)) })
        return answers[path]?.() ?? new Response('{}', { status: 200 })
      }),
    )
    const bundle = { ...mapTerrainFixture(), ...(tree ? { tree } : {}) }
    const show = (cities = bundle.cities): void => {
      p.bundle = { ...bundle, cities }
      const atlas = layout(p.bundle)
      p.atlas = atlas
      p.contMap = new Map(atlas.continents.map(c => [c.id, c]))
      p.regionById = new Map((atlas.regions ?? []).map(r => [r.id, r]))
    }
    show()
    // The world itself is not drawn here: a change re-places the cities and redraws the surface.
    p.assemble = () => {
      show((p.bundle).cities)
      const at = p.pinned as { id?: string; isTile?: boolean } | null
      if (at && !at.isTile) p.pinned = (p.atlas as ReturnType<typeof layout>).fibers.find(f => f.id === at.id) ?? at
      ;(p.renderSelection as () => void).call(page)
    }
    const pin = (id: string): void => {
      p.pinned = (p.atlas as ReturnType<typeof layout>).fibers.find(f => f.id === id)!
      ;(p.renderSelection as () => void).call(page)
    }
    const type = (text: string): void => {
      const input = page.el.querySelector<HTMLTextAreaElement>('.map-work textarea')!
      input.value = text
      input.dispatchEvent(new Event('input', { bubbles: true }))
      page.el.querySelector<HTMLButtonElement>('.map-say-send')!.click()
    }
    const press = (key: string): void => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    }
    const dock = () => page.el.querySelector<HTMLElement>('.map-work')!
    return { page, p, calls, answers, pin, type, press, dock }
  }

  it('lists what was found and what a place leaves open, each leading to its note', async () => {
    const { page, p, answers } = mountWorld()
    const atlas = p.atlas as ReturnType<typeof layout>
    const note = atlas.plainFibers.find(f => f.regionId && f.regionId !== f.continent && f.regionId !== f.id)!
    const text = 'What leaves the excess at large scales?'
    answers['/api/v1/map/findings'] = () =>
      new Response(JSON.stringify({ questions: [{ text, asks: [note.id] }], found: [{ note: note.id, at: Date.now(), says: 'The mask is wide enough.' }] }))
    p.live = true
    p.visit = { at: Date.now() - 60_000, states: {} }
    const row = (words: string) => [...page.el.querySelectorAll<HTMLElement>('.map-surface .rd-row')].find(r => r.textContent!.includes(words))
    ;(p.openNow as () => void).call(page)
    await vi.waitFor(() => expect(row('The mask is wide enough.')).toBeTruthy())
    expect((p.lights as () => Array<{ kind: string }>).call(page).filter(l => l.kind === 'found')).toHaveLength(1)
    ;(p.goTarget as (t: object) => void).call(page, { kind: 'district', id: note.regionId })
    row(text)!.click()
    expect(page.el.querySelector('.map-surface .rd-title')!.textContent).toBe(note.name)
  })

  it('picks out a path and tells its end, step by step down to it, from its row in the panel', () => {
    const { page, p } = mountWorld()
    const region = (p.atlas as ReturnType<typeof layout>).regions.find(r => r.depth > 0)!
    ;(p.goTarget as (t: object) => void).call(page, { kind: 'district', id: region.id })
    const way = (note: string, name: string) => ({ name, where: ['Far', 'Farther'], note, target: { kind: 'district', id: note }, sessions: 2, worn: 1, week: 1 })
    const long = 'A place whose name no line in the panel has the room for'
    p.ways = [way('far/a', 'Near'), way('far/b', long)]
    p.paths = [0, 1].map(k => ({ xz: [0, 0, k, 1], sea: [false, false], along: 0, worn: 0.5, lit: 0.2, to: [k] }))
    ;(p.wayMarks as { set(m: object[]): void }).set([0, 1].map(k => ({ at: { x: region.x, y: 0, z: region.z }, route: [], name: `${k}`, go: () => {} })))
    ;(p.renderSelection as () => void).call(page)
    const item = page.el.querySelector<HTMLElement>('[data-key="way:far/b"]')!
    const setWays = vi.fn<(ways: Array<{ lit: number }>, grown?: boolean) => void>()
    p.landscape = { setWays, dispose: () => {} }
    const over = (el: Element) => el.dispatchEvent(Object.assign(new MouseEvent('pointerover', { bubbles: true }), { pointerType: 'mouse' }))
    const card = page.el.querySelector<HTMLElement>('.map-tooltip')!
    over(item.querySelector('.rd-row-name')!)
    const [first, second] = setWays.mock.lastCall![0].map(w => w.lit)
    expect(second).toBeGreaterThan(first)
    expect([item.classList.contains('pointed'), [...card.children].map(el => el.textContent)]).toStrictEqual([true, ['Far', 'Farther', long]])
    over(page.el.querySelector('.ms-close')!)
    expect([item.classList.contains('pointed'), card.style.display]).toStrictEqual([false, 'none'])
    expect(setWays.mock.lastCall![0].map(w => w.lit)).toStrictEqual([0.2, 0.2])
  })

  it('answers a question where it is asked, keeps the box through a redraw, and offers the next thread that waits', async () => {
    const { page, p, calls, pin, type, dock } = mountWorld()
    pin('solstice/cross/mask-choice')
    expect(dock().hidden).toBe(false)
    expect(dock().querySelector('.map-work-quote')!.textContent).toContain('Should I take 2° or stay at 3°')
    const input = dock().querySelector('textarea')!
    input.focus()
    input.value = 'Stay'
    ;(p.renderSelection as () => void).call(page)
    expect(document.activeElement).toBe(input)
    expect(dock().querySelector('textarea')!.value).toBe('Stay')

    type('Stay at 3°.')
    await settle()
    const sent = calls.find(c => c.path === '/api/v1/dispatch')!
    expect(sent.body).toMatchObject({
      fiber_id: '01KVMP00000000000000000011',
      origin: 'basalt',
      user_message: 'Stay at 3°.',
      resume_mode: 'continue',
      force: true,
      ad_hoc: true,
    })
    expect((p.pinned as { state: string }).state).toBe('working')
    expect(dock().querySelector<HTMLElement>('.map-work-quote')!.hidden).toBe(true)
    const next = dock().querySelector<HTMLButtonElement>('.map-work-foot button')!
    expect(next.textContent).toBe('Next: Remote tunnel blocked ›')
    next.click()
    expect(p.pinned!.id).toBe('pelagic/engine/auth-block')
    expect(dock().querySelector('textarea')!.value).toBe('')
  })

  it('says what a worker is thinking, takes words to it, and shows its answer where it was asked', async () => {
    const { page, p, calls, pin, type, dock } = mountWorld()
    const atlas = p.atlas as ReturnType<typeof layout>
    const city = atlas.fibers.find(c => c.state === 'working')!
    const say = (text: string, at: number) => (p.patchCity as (c: object, patch: object) => void).call(page, city, { thinking: { text, unsure: 'the narrow mask', at } })
    say('Why the two fits differ.', 1)
    pin(city.id)
    const quote = () => dock().querySelector('.map-work-quote')!.textContent
    const foot = () => dock().querySelector('.map-work-foot')!.textContent
    expect(quote()).toContain('Working on')
    expect(quote()).toContain('Why the two fits differ.')
    expect(quote()).toContain('Least sure of')
    expect(quote()).toContain('the narrow mask')
    expect(dock().querySelector('.map-thought-unsure .map-thought-body')!.textContent).toBe('the narrow mask')
    type('Is it the mask?')
    await settle()
    expect((calls.find(c => c.path === '/api/v1/dispatch')!.body as { user_message: string }).user_message).toMatch(/^Is it the mask\?\n[^]*shuttle thinking/)
    expect(foot()).toContain('Its answer comes here')
    say('Said before the question came.', 2)
    ;(p.renderSelection as () => void).call(page)
    expect(foot()).toContain('Its answer comes here')
    say('Yes: with the same mask they agree.', Date.now() + 1000)
    ;(p.renderSelection as () => void).call(page)
    expect(quote()).toContain('Yes: with the same mask they agree.')
    expect(foot()).toContain('It has spoken since')

    // A worker that stops while words are being written to it leaves them their box.
    const box = dock().querySelector('textarea')!
    box.focus()
    box.value = 'And the wide'
    ;(p.patchCity as (c: object, patch: object) => void).call(page, city, { thinking: undefined, state: 'resting' })
    ;(p.renderSelection as () => void).call(page)
    expect(dock().hidden).toBe(false)
    expect(dock().querySelector('textarea')).toBe(box)
  })

  it('keeps an answer its owner refused, and the thread still asking', async () => {
    const { p, answers, pin, type, dock } = mountWorld()
    answers['/api/v1/dispatch'] = () => new Response(JSON.stringify({ message: 'basalt is not answering' }), { status: 502 })
    pin('solstice/cross/mask-choice')
    type('Stay at 3°.')
    await settle()
    expect((p.pinned as { state: string }).state).toBe('ask')
    expect(dock().querySelector('textarea')!.value).toBe('Stay at 3°.')
    expect(dock().querySelector('.map-say-note')!.textContent).toContain('basalt is not answering')
  })

  it('opens Now with W, goes to each waiting thread with J, and closes with Escape', () => {
    const { page, p, press } = mountWorld()
    press('w')
    const title = () => page.el.querySelector('.map-surface .rd-title')?.textContent
    expect(title()).toBe('2 threads need you')
    expect(page.el.querySelector('.map-now-btn')!.classList.contains('selected')).toBe(true)
    expect(page.el.querySelector('.rd-row-quote')).toBeTruthy()
    press('j')
    const first = p.pinned!.id
    expect(page.el.querySelector('.map-now-btn')!.classList.contains('selected')).toBe(false)
    press('j')
    expect(new Set([first, p.pinned!.id])).toStrictEqual(new Set(['solstice/cross/mask-choice', 'pelagic/engine/auth-block']))
    press('w')
    press('Escape')
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(false)
  })

  /** What the map asked the board's form for new work to open on. */
  const formAsked = async (): Promise<OpenCaptureOptions> => {
    await vi.waitFor(() => expect(openCapture).toHaveBeenCalledOnce())
    return vi.mocked(openCapture).mock.calls[0][0]
  }

  it('starts work at a place in the form for new work, filed there and on the host its threads run on', async () => {
    const { page, p, press, dock } = mountWorld()
    ;(p.goTarget as (t: object) => void).call(page, { kind: 'district', id: 'solstice/cross' })
    press('s')
    const { start, onLaunched } = await formAsked()
    expect(start).toMatchObject({ title: 'Start work at Cross', words: undefined, note: 'Filed under Cross', host: expect.stringMatching(/^\w+$/) })
    expect(start!.compose!('Try the wide mask')).toMatch(/^Try the wide mask\n[^]*`solstice\/cross`/)
    expect(dock().hidden).toBe(true)
    onLaunched!({ tmuxSession: 'capture-1', words: 'Try the wide mask\nand the narrow one', host: 'basalt', went: false })
    expect(page.el.querySelector('.map-toast')!.textContent).toContain('Started on basalt. It appears here')
    onLaunched!({ tmuxSession: 'capture-2', words: 'Try the wide mask\nand the narrow one', host: 'basalt', went: true })
    expect(page.el.querySelector('.map-toast')!.textContent).toContain('Started on basalt. Rex shows it')
    press('w')
    const started = [...page.el.querySelectorAll('.map-surface .rd-section')].find(el => el.textContent!.includes('Just started'))!
    expect(started.querySelector('.rd-row-name')!.textContent).toBe('Try the wide mask')
  })

  it('starts work with nothing selected, leaving where it belongs to its agent', async () => {
    const { press } = mountWorld()
    press('s')
    const { start } = await formAsked()
    expect(start).toMatchObject({ title: 'Start something new', host: undefined, projectDir: undefined })
    expect(start!.compose!('Look into the null test')).toBe('Look into the null test')
  })

  it('leaves the keys to a form that lies over the map', () => {
    const { page, press } = mountWorld()
    press('w')
    const form = document.createElement('div')
    form.setAttribute('role', 'dialog')
    form.setAttribute('aria-modal', 'true')
    document.body.append(form)
    press('Escape')
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(true)
    form.remove()
    press('Escape')
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(false)
  })

  /** Two homes in one continent: Old, with six untended notes, and New, with none. */
  function mountNotes() {
    const row = (parent: number, slug: string, name: string, recency: number, flags = 1): TreeRow => [parent, slug, name, '', 0, 'open', flags, recency, 0]
    const world = mountWorld([
      row(-1, 'solstice', 'Solstice', 1, 9),
      row(0, 'old', 'Old', 1, 9),
      ...[0.05, 0.04, 0.03, 0.02, 0.01, 0].map((r, i) => row(1, `note-${i}`, `Note ${i}`, r, TREE_FLAG_FIBER | TREE_FLAG_UNTENDED)),
      row(0, 'new', 'New', 1, 9),
      row(8, 'fresh', 'Fresh', 1),
      row(0, 'loose', 'Loose', 1, 8),
      row(10, 'leaf', 'Leaf', 1),
      row(10, 'stem', 'Stem', 1),
    ])
    const { page, p } = world
    // The terrain is read again after a move; this page's world stays as it is.
    p.loadTerrain = vi.fn(async () => undefined)
    return {
      ...world,
      go: (target: object) => (p.goTarget as (t: object) => void).call(page, target),
      button: (label: string) => [...page.el.querySelectorAll<HTMLButtonElement>('.map-surface .rd-btn, .map-carry .rd-btn')].find(b => b.textContent === label),
      carry: () => page.el.querySelector<HTMLElement>('.map-carry')!,
      title: () => page.el.querySelector('.map-surface .rd-title')?.textContent,
    }
  }
  const NOTE = { kind: 'fiber', id: 'solstice/old/note-0', name: 'Note 0', status: 'open', district: 'solstice/old' }

  it('shows the notes with T, beside Now, and goes to the place that has grown over', () => {
    const { page, press, title } = mountNotes()
    press('t')
    expect(title()).toBe('12 notes and 0 threads')
    const tabs = [...page.el.querySelectorAll<HTMLButtonElement>('.map-surface [role="tab"]')]
    expect(tabs.map(t => [t.textContent, t.getAttribute('aria-selected')])).toStrictEqual([['Now', 'false'], ['Notes', 'true']])
    tabs[0].click()
    expect(title()).toBe('2 threads need you')
    press('t')
    const row = [...page.el.querySelectorAll<HTMLElement>('.map-surface .rd-row')].find(r => r.textContent!.includes('6 of 7 notes untended'))!
    row.click()
    expect(title()).toBe('Old')
    expect([...page.el.querySelectorAll('.rd-section-title')].map(el => el.textContent)).toContain('Untended')
    press('t')
    press('t')
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(false)
  })

  it('names the notes of a place once it is opened, and moves one by its uid', async () => {
    const { page, p, calls, answers, go, button } = mountNotes()
    answers['/api/v1/map/names'] = () =>
      new Response(JSON.stringify({ tree: [[-1, 'solstice', 'Solstice', ''], [0, 'old', 'Old', 'u-old'], [1, 'note-0', 'What the mask leaves out', 'u-0']] }))
    p.bundle = (p.names as { take<T>(b: T): T }).take(p.bundle)
    go({ ...NOTE, name: 'note 0' })
    await vi.waitFor(() => expect(page.el.querySelector('.map-surface .rd-title')!.textContent).toBe('What the mask leaves out'))
    button('Move')!.click()
    go({ kind: 'district', id: 'solstice/new' })
    button('Move it here')!.click()
    await settle()
    expect(calls.find(c => c.path === '/api/v1/felt-nest')!.body).toMatchObject({ fiber_id: 'u-0', parent: 'solstice/new' })
  })

  it('opens the form for new work on a tidying its worker decides by itself', async () => {
    const { calls, go, button } = mountNotes()
    go({ kind: 'district', id: 'solstice/new' })
    expect(button('Tidy this up')).toBeUndefined()
    go({ kind: 'district', id: 'solstice/old' })
    button('Tidy this up')!.click()
    const { start } = await formAsked()
    expect(start).toMatchObject({ title: 'Tidy Old', note: 'Filed under Old' })
    expect(start!.words).toMatch(/^Tidy the notes in Old\.\n\n6 open notes [^]*best judgment/)
    expect(start!.compose!(start!.words!)).toContain('`solstice/old`')
    expect(calls).toStrictEqual([])
  })

  it('moves a note to a home that can hold it, and puts it back', async () => {
    const { calls, go, button, carry } = mountNotes()
    go(NOTE)
    button('Move')!.click()
    expect(carry().hidden).toBe(false)
    go({ kind: 'district', id: 'solstice/old' })
    expect(button('Move it here')).toBeUndefined()
    expect(carry().textContent).toContain('lives in Old now')
    go({ kind: 'district', id: 'solstice/loose' })
    expect(button('Move it here')).toBeUndefined()
    expect(carry().textContent).toContain('Loose can’t hold Note 0')
    go({ kind: 'district', id: 'solstice/new' })
    expect(calls).toStrictEqual([])
    button('Move it here')!.click()
    await settle()
    expect(carry().textContent).toContain('Note 0 now lives in New. The land catches up in a minute or two.')
    button('Put it back')!.click()
    await settle()
    expect(calls).toStrictEqual([
      { path: '/api/v1/felt-nest', body: { fiber_id: 'solstice/old/note-0', parent: 'solstice/new' } },
      { path: '/api/v1/felt-nest', body: { fiber_id: 'solstice/new/note-0', parent: 'solstice/old' } },
    ])
    expect(carry().hidden).toBe(true)
  })

  it('keeps a note in hand when its move is refused, until Escape puts it down', async () => {
    const { page, answers, press, go, button, carry } = mountNotes()
    answers['/api/v1/felt-nest'] = () => new Response(JSON.stringify({ error: 'parent is in another store' }), { status: 400 })
    go(NOTE)
    button('Move')!.click()
    go({ kind: 'district', id: 'solstice/new' })
    button('Move it here')!.click()
    await settle()
    expect(page.el.querySelector('.map-toast')!.textContent).toContain('parent is in another store')
    expect(button('Move it here')).toBeTruthy()
    press('Escape')
    expect(carry().hidden).toBe(true)
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(true)
  })

  /** A phone in hand: every pointer query matches, and Rex answers `answer`. */
  function onPhone(world: ReturnType<typeof mountWorld>, answer: object) {
    vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList)
    world.answers['/api/v1/go'] = () => new Response(JSON.stringify(answer), { status: 200 })
    const press = (label: string): void => [...world.page.el.querySelectorAll<HTMLButtonElement>('.map-surface .rd-btn')].find(b => b.textContent === label)!.click()
    return { press, said: () => world.page.el.querySelector('.map-toast')!.textContent }
  }

  it('opens a thread in the iPhone’s Rex, and says when Rex is not there or the thread has no live session', async () => {
    const world = mountWorld()
    const phone = onPhone(world, { went: true, place: 'live' })
    world.pin('pelagic/engine/lead')
    phone.press('Open in Rex ›')
    await settle()
    expect(world.calls).toStrictEqual([{ path: '/api/v1/go', body: { fiber_id: '01KVMP00000000000000000020', origin: 'umber', platform: 'ios' } }])
    expect(phone.said()).toBe('Switched Rex to Pelagic Dispatcher — tap ✓')
    for (const [answer, words] of [
      [{ went: true, place: 'view' }, 'Pelagic Dispatcher has no live session. Rex shows its page — tap ✓'],
      [{ went: false, place: 'live' }, 'Rex on iPhone is not connected.'],
      [{ went: false, place: 'none' }, 'Pelagic Dispatcher is not running.'],
    ] as const) {
      world.answers['/api/v1/go'] = () => new Response(JSON.stringify(answer), { status: 200 })
      phone.press('Open in Rex ›')
      await settle()
      expect(phone.said()).toBe(words)
    }
  })

  it('opens, reads and answers a place that is itself a thread', async () => {
    const world = mountWorld()
    const { page, p, calls, type, dock } = world
    const phone = onPhone(world, { went: true, place: 'live' })
    const { bundle } = p
    const uid = '01KVMP00000000000000000099'
    p.bundle = { ...bundle, cities: [...bundle.cities, { ...bundle.cities.find(c => c.id === 'pelagic/engine/lead')!, id: 'pelagic/engine', uid, name: 'Engine', live: false }] }
    ;(p.assemble as () => void)()
    ;(p.goTarget as (t: object) => void).call(page, { kind: 'district', id: 'pelagic/engine' })
    expect(dock().querySelector('.map-work-foot')!.textContent).toBe('Sending this starts its session.')
    type('Look at the cache')
    await settle()
    expect(calls.at(-1)).toMatchObject({ path: '/api/v1/dispatch', body: { fiber_id: uid, origin: 'umber', user_message: 'Look at the cache' } })
    phone.press('Read')
    expect(dock().hidden).toBe(true)
    expect(page.el.querySelector('.rd-note')).toBeTruthy()
    phone.press('Open in Rex ›')
    expect(calls.at(-1)).toStrictEqual({ path: '/api/v1/go', body: { fiber_id: uid, origin: 'umber', platform: 'ios' } })
    phone.press('← Engine')
    expect(page.el.querySelector('.rd-title')!.textContent).toBe('Engine')
    expect(page.el.querySelector('.rd-note')).toBeNull()
  })

  it('opens a note in Rex from the daemon that serves the map', () => {
    const world = mountNotes()
    const phone = onPhone(world as unknown as ReturnType<typeof mountWorld>, { went: true, place: 'view' })
    world.go(NOTE)
    phone.press('Open in Rex ›')
    expect(world.calls).toStrictEqual([{ path: '/api/v1/go', body: { fiber_id: 'solstice/old/note-0', platform: 'ios' } }])
  })

  it('lets search keystrokes paint before searching, debounces the map lens, and flushes on Enter', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { page, p, flushRaf } = open(mountShown())
    const mark = vi.spyOn(p.landscape as { mark(own: LandHex[] | null, others: LandHex[], cell: number): void }, 'mark')
    page.el.querySelector<HTMLButtonElement>('.map-search-btn')!.click()
    const input = page.el.querySelector<HTMLInputElement>('.map-search-input')!
    const count = () => page.el.querySelector('.map-search-count')!.textContent
    expect(mark).not.toHaveBeenCalled()

    input.value = 'mask'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    // Nothing ran synchronously inside the input event, so the typed text paints first.
    expect(count()).toBe('')
    expect(p.lens).toBeNull()
    expect(mark).not.toHaveBeenCalled()

    // After the paint frame and macrotask, the list updates while the heavy map lens still waits.
    flushRaf(performance.now())
    vi.advanceTimersByTime(0)
    expect(count()).toMatch(/match/)
    expect(p.lens).toBeNull()
    expect(mark).not.toHaveBeenCalled()

    // Once typing pauses, the map lens highlights the matches.
    vi.advanceTimersByTime(200)
    expect(p.lens).toMatchObject({ type: 'search', value: 'mask' })
    expect(mark).toHaveBeenCalled()

    // Pressing Enter while an edit is still pending activates the match for the new text.
    input.value = 'solstice'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(p.pinned?.id).toBe('solstice')
  })

  it('waits for a mouse to rest before opening a hover card, and cancels when it leaves', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { page, p, call } = open(mountShown())
    const fiber = p.atlas!.fibers[0]
    p.pickTarget = () => ({ item: fiber, how: 'ensure' })
    const tip = page.el.querySelector<HTMLElement>('.map-tooltip')!

    call('onHover', { x: 100, y: 200 })
    expect(tip.style.display).not.toBe('block')
    vi.advanceTimersByTime(200)
    expect(tip.style.display).not.toBe('block')

    // Moving away before the dwell finishes cancels the card.
    p.pickTarget = () => null
    call('onHover', { x: 120, y: 200 })
    vi.advanceTimersByTime(500)
    expect(tip.style.display).not.toBe('block')

    // Resting on a place opens the card after the delay.
    p.pickTarget = () => ({ item: fiber, how: 'ensure' })
    call('onHover', { x: 100, y: 200 })
    vi.advanceTimersByTime(360)
    expect(tip.style.display).toBe('block')
    expect(tip.textContent).toContain(fiber.name)
  })

  it('shows live counts on Working/Asking/Review, steps with Next and J/K, lights Resting, and opens Notes on Untended', async () => {
    const { page, p, call } = open(mountShown())
    await settle()
    const chip = (lens: string) => page.el.querySelector<HTMLButtonElement>(`.map-chip[data-lens="${lens}"]`)!
    expect(chip('state:tapestry')).toBeNull()
    const atlas = p.atlas!
    const counts = {
      working: atlas.fibers.filter(f => f.state === 'working').length,
      ask: atlas.fibers.filter(f => f.state === 'ask').length,
      review: atlas.fibers.filter(f => f.state === 'review').length,
    }
    expect(chip('state:working').querySelector('.map-chip-count')?.textContent).toBe(String(counts.working))
    expect(chip('state:ask').querySelector('.map-chip-count')?.textContent).toBe(String(counts.ask))
    expect(chip('state:review').querySelector('.map-chip-count')?.textContent).toBe(String(counts.review))

    // Hovering a chip changes no lens.
    chip('state:review').dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    expect(p.lens).toBeNull()

    // Clicking Review lights review threads, shows Next review, and steps forward/back with J/K.
    chip('state:review').click()
    await settle()
    const lights = () => call('lights') as Array<{ kind: string; dim?: number }>
    expect(lights().filter(l => l.kind === 'review').length).toBe(counts.review)
    expect(lights().filter(l => l.kind === 'working').every(l => (l.dim ?? 1) < 1)).toBe(true)
    const next = page.el.querySelector<HTMLButtonElement>('.map-next')!
    expect(next.hidden).toBe(false)
    expect(next.textContent).toBe(`Next review · ${counts.review}`)

    const press = (key: string) => window.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
    press('j')
    const first = p.pinned?.id
    expect(first).toBeTruthy()
    expect(next.textContent).toBe(`Next review · 1 of ${counts.review}`)
    press('j')
    const second = p.pinned?.id
    expect(second).not.toBe(first)
    press('k')
    expect(p.pinned?.id).toBe(first)

    // Escape closes selection first, then clears the active filter.
    press('Escape')
    expect(p.pinned).toBeNull()
    expect(p.lens).toMatchObject({ type: 'state', value: 'review' })
    press('Escape')
    expect(p.lens).toBeNull()
    expect(next.hidden).toBe(true)

    // Resting threads have no light by default, and shine softly while Resting is active.
    expect(lights().filter(l => l.kind === 'resting')).toHaveLength(0)
    chip('state:resting').click()
    await settle()
    expect(lights().filter(l => l.kind === 'resting').length).toBeGreaterThan(0)
    chip('state:resting').click()
    await settle()
    expect(lights().filter(l => l.kind === 'resting')).toHaveLength(0)

    // Untended opens the Notes upkeep list alongside the sprawl overlay and closes it on toggle-off.
    chip('tend:untended').click()
    await settle()
    expect(p.lens).toMatchObject({ type: 'tend', value: 'untended' })
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(true)
    expect(page.el.querySelector('.map-surface [role="tab"][aria-selected="true"]')?.textContent).toBe('Notes')
    chip('tend:untended').click()
    await settle()
    expect(p.lens).toBeNull()
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(false)
  })
})
