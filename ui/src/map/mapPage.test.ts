// @vitest-environment jsdom
import * as THREE from 'three'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settle } from '../board/testFixtures.js'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { layout, key, RADIUS, unworld, world } from './layout.js'
import { MapPage } from '../pages/MapPage.js'
import { TREE_FLAG_FIBER, TREE_FLAG_UNTENDED } from './tree.js'
import type { TreeRow } from './types.js'

function mountPageWithMockRenderer(): {
  page: MapPage
  render: ReturnType<typeof vi.fn>
  flushRaf: (now: number) => boolean
  hasPendingRaf: () => boolean
} {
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

  const page = new MapPage({ base: '', route: { page: 'map', inRex: false, inMap: false }, navigate: vi.fn() })
  document.body.append(page.el)
  const render = vi.fn()
  const p = page as unknown as Record<string, unknown>
  p.renderer = {
    setRenderTarget: vi.fn(),
    render,
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    dispose: vi.fn(),
    domElement: document.createElement('canvas'),
  }
  p.scene = new THREE.Scene()
  p.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000)
  p.pixelRT = { setSize: vi.fn(), dispose: vi.fn(), texture: { minFilter: 0, magFilter: 0, needsUpdate: false } }
  p.postScene = new THREE.Scene()
  p.postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)
  p.sun = new THREE.DirectionalLight()
  const tex = () => ({ offset: new THREE.Vector2(), dispose: vi.fn() })
  p.textures = { sea: tex(), foam: tex(), shallow: tex(), river: tex() }

  return {
    page,
    render,
    flushRaf(now: number): boolean {
      if (pending.size === 0) return false
      const batch = [...pending.entries()]
      pending.clear()
      for (const [, cb] of batch) cb(now)
      return true
    },
    hasPendingRaf: () => pending.size > 0,
  }
}

describe('MapPage render loop', () => {
  const pages: MapPage[] = []

  beforeEach(() => {
    sessionStorage.clear()
    localStorage.clear()
    vi.restoreAllMocks()
  })

  afterEach(() => {
    for (const p of pages.splice(0)) p.dispose()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
  })

  it('shows an ask on a quiet continent as resting, and says why a first world did not come up', () => {
    const { page } = mountPageWithMockRenderer()
    pages.push(page)
    const p = page as unknown as Record<string, unknown> & {
      bundle: ReturnType<typeof mapTerrainFixture>
      atlas: ReturnType<typeof layout> | null
      restate(): void
      failWorld(err: unknown): void
    }
    const bundle = mapTerrainFixture()
    const asks = bundle.cities.filter(c => c.state === 'ask')
    const quiet = asks[0].continent
    p.bundle = { ...bundle, mapConfig: { ...bundle.mapConfig, quiet: [quiet] } }
    p.atlas = layout(bundle)
    p.restate()
    const asking = p.atlas.fibers.filter(f => f.state === 'ask')
    expect(asking.map(f => f.id).sort()).toEqual(asks.filter(c => c.continent !== quiet).map(c => c.id).sort())

    vi.spyOn(console, 'error').mockImplementation(() => {})
    p.failWorld(new Error('no room left'))
    const cover = page.el.querySelector<HTMLElement>('.map-loading')!
    expect(cover.hidden).toBe(false)
    expect(cover.textContent).toContain('no room left')
    expect(cover.querySelector<HTMLElement>('.map-retry')!.hidden).toBe(false)
  })

  it('sleeps once the last moving boat leaves the viewport and wakes when panned back onto it', () => {
    const { page, render, flushRaf, hasPendingRaf } = mountPageWithMockRenderer()
    pages.push(page)

    const p = page as unknown as Record<string, unknown>
    const mesh = { visible: true, setMatrixAt: vi.fn(), instanceMatrix: { needsUpdate: false } }
    const part = () => ({ x: 0, y: 0, z: 0, sx: 1, sy: 1, sz: 1, rotation: 0, owner: null, biome: null, mesh, index: 0 })
    // Region zoom (upp = 0.05 -> lodTier >= 1, visible width 64 units at 1280px).
    // Boat starts on screen (x = 0) and sails off screen (x = 200) within a few ambient frames.
    p.view = { cx: 0, cz: 0, upp: 0.05 }
    p.settledKey = '0.000,0.000,0.05000'
    page.el.dataset.view = '0.000,0.000,0.05000'
    p.boats = [
      {
        pts: [{ x: 0, z: 0 }, { x: 200, z: 0 }],
        phase0: 0,
        speed: 4,
        y0: 0,
        hull: part(),
        deck: part(),
        mast: part(),
        mainSail: part(),
        jibSail: part(),
        wake: part(),
      },
    ]

    // Kick off the loop through a real DOM event on the map.
    page.el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    expect(hasPendingRaf()).toBe(true)

    // Frame 1: boat is on screen (x ≈ 12.8), so ambient stays active.
    let now = 100
    expect(flushRaf(now)).toBe(true)
    const rendersAfterFirst = render.mock.calls.length
    expect(rendersAfterFirst).toBeGreaterThan(0)
    expect(hasPendingRaf()).toBe(true)

    // Advance ambient frames until the boat sails off screen and the loop sleeps.
    let ticks = 0
    while (hasPendingRaf() && ticks < 20) {
      now += 60
      flushRaf(now)
      ticks++
    }
    expect(ticks).toBeGreaterThanOrEqual(2)
    expect(hasPendingRaf()).toBe(false)
    const rendersAtSleep = render.mock.calls.length
    expect(rendersAtSleep).toBeGreaterThan(rendersAfterFirst)

    // Pan the camera to where the boat is now and wake through a DOM event: it stays awake at the ambient rate.
    const hull = (p.boats as Array<{ hull: { x: number; z: number } }>)[0].hull
    p.view = { cx: hull.x, cz: hull.z, upp: 0.05 }
    const nextKey = `${hull.x.toFixed(3)},${hull.z.toFixed(3)},0.05000`
    p.settledKey = nextKey
    page.el.dataset.view = nextKey
    page.el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    now += 60
    expect(flushRaf(now)).toBe(true)
    const rendersAfterWake = render.mock.calls.length
    expect(rendersAfterWake).toBeGreaterThan(rendersAtSleep)
    // Subsequent ambient tick still draws because the boat is on screen again.
    now += 60
    expect(flushRaf(now)).toBe(true)
    expect(render.mock.calls.length).toBeGreaterThan(rendersAfterWake)
    expect(hasPendingRaf()).toBe(true)
  })

  it('wakes a sleeping page when the options menu opens and closes, and opens shortcut help on ? or menu item', async () => {
    const { page, render, flushRaf, hasPendingRaf } = mountPageWithMockRenderer()
    pages.push(page)
    await settle()

    const p = page as unknown as Record<string, unknown>
    p.settledKey = '0.000,0.000,0.20000'
    page.el.dataset.view = '0.000,0.000,0.20000'
    // Draw once and let the loop sleep (no boats/ambient things on screen).
    page.el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    flushRaf(100)
    flushRaf(160)
    expect(hasPendingRaf()).toBe(false)
    const beforeOpen = render.mock.calls.length

    // Opening the ⋯ options popover wakes the loop.
    const opener = page.el.querySelector<HTMLButtonElement>('.map-menu-btn')!
    opener.focus()
    opener.click()
    await settle()
    const popover = page.el.querySelector('ui-popover') as HTMLElementTagNameMap['ui-popover']
    expect(popover.open).toBe(true)
    expect(page.el.querySelector('.map-terrain-popover')).toBeNull()
    expect(hasPendingRaf()).toBe(true)

    let now = 220
    flushRaf(now)
    expect(render.mock.calls.length).toBeGreaterThan(beforeOpen)
    for (let i = 0; i < 10 && hasPendingRaf(); i++) flushRaf((now += 60))
    expect(hasPendingRaf()).toBe(false)
    const beforeEsc = render.mock.calls.length

    // Pressing Escape on the focused control closes the popover, returns focus to ⋯, and wakes the loop again.
    ;(document.activeElement ?? window).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await settle()
    expect(popover.open).toBe(false)
    expect(document.activeElement).toBe(opener)
    expect(hasPendingRaf()).toBe(true)
    flushRaf((now += 60))
    expect(render.mock.calls.length).toBeGreaterThan(beforeEsc)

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
    const { page } = mountPageWithMockRenderer()
    pages.push(page)

    const atlas = layout(mapTerrainFixture())
    const p = page as unknown as Record<string, unknown>
    p.atlas = atlas
    p.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    p.regionById = new Map((atlas.regions ?? []).map(r => [r.id, r]))
    ;(p.createLabels as () => void).call(page)

    const labelEls = p.labelEls as Array<{
      kind: string
      el: HTMLButtonElement
      nameEl?: HTMLSpanElement
      continent?: { id: string; name: string; shared: boolean; total: number }
      maxChildExtent?: number
    }>
    const meridian = labelEls.find(l => l.kind === 'continent' && l.continent?.name === 'Meridian')!
    const shoals = labelEls.find(l => l.kind === 'continent' && l.continent?.name === 'Shoals')!
    expect(meridian).toBeTruthy()
    expect(shoals).toBeTruthy()
    expect(meridian.nameEl?.childElementCount).toBe('Meridian'.length)
    expect(meridian.el.textContent).toContain('Meridian')
    expect(meridian.el.querySelector('.shared-mark')).toBeNull()
    // Its threads wait for review, which a name does not count; Solstice has one that asks.
    expect(meridian.el.querySelector('.cl-counts')).toBeNull()
    const solstice = labelEls.find(l => l.kind === 'continent' && l.continent?.name === 'Solstice')!
    expect(solstice.el.querySelector('.cl-counts')?.textContent).toBe('◆1')
    expect(shoals.el.classList.contains('islet')).toBe(true)
    expect(shoals.nameEl?.childElementCount).toBe('Shoals'.length)

    const labelWanted = p.labelWanted as (l: unknown, sel: boolean, town: ReadonlySet<string>) => boolean
    const emptyTown = new Set<string>()
    // World zoom (upp > TIER0): every continent — including 5-cell islets — is named even with names off.
    p.view = { cx: 0, cz: 0, upp: 0.2 }
    expect(labelWanted.call(page, meridian, false, emptyTown)).toBe(true)
    expect(labelWanted.call(page, shoals, false, emptyTown)).toBe(true)

    // Region names are hidden by default when zoomed in; only selection/ancestors/search show until toggled on.
    const areaLabel = labelEls.find(l => l.kind === 'area')!
    expect(areaLabel).toBeTruthy()
    p.view = { cx: 0, cz: 0, upp: 0.03 }
    expect(labelWanted.call(page, meridian, false, emptyTown)).toBe(false)
    expect(labelWanted.call(page, meridian, true, emptyTown)).toBe(true)
    expect(labelWanted.call(page, shoals, false, emptyTown)).toBe(false)
    expect(labelWanted.call(page, areaLabel, false, emptyTown)).toBe(false)
    expect(labelWanted.call(page, areaLabel, true, emptyTown)).toBe(true)

    // Pressing N toggles place names on and persists the choice in sessionStorage.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }))
    expect(p.showNames).toBe(true)
    expect(labelWanted.call(page, meridian, false, emptyTown)).toBe(false)
    expect(labelWanted.call(page, meridian, true, emptyTown)).toBe(true)
    expect(labelWanted.call(page, shoals, false, emptyTown)).toBe(true)
    expect(JSON.parse(sessionStorage.getItem('fleet-map:view') || '{}').names).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', bubbles: true }))
    expect(p.showNames).toBe(false)
    expect(JSON.parse(sessionStorage.getItem('fleet-map:view') || '{}').names).toBe(false)

    // Continent labels size by on-screen land extent at world zoom and keep full size closer in.
    const tiers = ['xs', 'sm', 'md', 'lg', 'xl', '2xl']
    const rankOf = (el: HTMLElement) => tiers.indexOf(el.dataset.size ?? '2xl')
    p.view = { cx: 0, cz: 0, upp: 0.25 }
    ;(p.positionLabels as () => void).call(page)
    expect(rankOf(meridian.el)).toBeGreaterThan(rankOf(shoals.el))
    expect(rankOf(meridian.el)).toBeLessThan(tiers.indexOf('2xl'))

    p.view = { cx: meridian.continent ? atlas.continents[0].x : 0, cz: meridian.continent ? atlas.continents[0].z : 0, upp: 0.04 }
    ;(p.positionLabels as () => void).call(page)
    expect(meridian.el.dataset.size).toBeUndefined()
  })

  it('under a finger: a press that ran at fewer pixels rests at every pixel, though the camera never moved', () => {
    vi.stubGlobal('matchMedia', (media: string) => ({ matches: media.includes('coarse'), media, addEventListener() {}, removeEventListener() {} }))
    const { page, flushRaf } = mountPageWithMockRenderer()
    pages.push(page)
    const p = page as unknown as Record<string, unknown>
    ;(p.onResize as () => void).call(page)
    p.pickTarget = () => null
    const target = (p.pixelRT as { setSize: ReturnType<typeof vi.fn> }).setSize
    page.el.dataset.view = 'here'
    let now = performance.now()
    const frames = (n: number) => { for (let i = 0; i < n; i++) flushRaf((now += 40)) }
    ;(p.invalidate as () => void).call(page)
    frames(3)
    const width = (p.viewportSize as () => { width: number }).call(page).width
    const drawn = () => target.mock.calls.at(-1)![0] as number
    const dispatch = (e: object) => (p.dispatch as (e: object) => void).call(page, e)
    dispatch({ type: 'down', id: 1, kind: 'touch', p: { x: 100, y: 200 }, t: now, button: 0 })
    frames(20)
    expect(drawn()).toBeLessThan(width)
    dispatch({ type: 'cancel', id: 1, t: now })
    frames(3)
    expect(drawn()).toBe(width)
  })

  it('under a finger: walks to each asking thread, points to those off screen, and a double-tap takes its first tap back', () => {
    vi.stubGlobal('matchMedia', (media: string) => ({ matches: media.includes('coarse'), media, addEventListener() {}, removeEventListener() {} }))
    vi.stubGlobal('innerWidth', 390)
    vi.stubGlobal('innerHeight', 844)
    const { page, flushRaf } = mountPageWithMockRenderer()
    pages.push(page)
    const atlas = layout(mapTerrainFixture())
    // Two threads ask, as far apart as the world allows.
    const cities = [...atlas.fibers].sort((a, b) => a.x - b.x)
    const asking = [cities[0], cities[cities.length - 1]]
    for (const f of atlas.fibers) if (f.state === 'ask') f.state = 'resting'
    for (const f of asking) f.state = 'ask'
    const p = page as unknown as Record<string, unknown>
    p.atlas = atlas
    p.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    p.regionById = new Map((atlas.regions ?? []).map(r => [r.id, r]))
    p.worldBox = { minX: -200, maxX: 200, minZ: -200, maxZ: 200 }
    ;(p.onResize as () => void).call(page)

    const dock = page.el.querySelector<HTMLElement>('.map-dock')!
    const pinned = () => (p.pinned as { id: string } | null)?.id ?? null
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
    expect(asking.map(f => f.id)).toContain(first)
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
    const upp = (p.view as { upp: number }).upp
    const dispatch = (e: object) => (p.dispatch as (e: object) => void).call(page, e)
    const q = { x: 100, y: 200 }
    for (const [id, t] of [[1, 0], [2, 150]]) {
      dispatch({ type: 'down', id, kind: 'touch', p: q, t, button: 0 })
      dispatch({ type: 'up', id, p: q, t: t + 30 })
      if (id === 1) expect(pinned()).toBeNull()
    }
    expect(pinned()).toBe(first)
    land()
    expect((p.view as { upp: number }).upp).toBeCloseTo(upp / 2, 6)

    // The place is remembered past the tab.
    sessionStorage.clear()
    expect(JSON.parse(localStorage.getItem('fleet-map:view') || '{}').selection).toContain('thread:')
  })

  it('picks the deepest region >= 44 px on land clicks across mouse, touch, and every zoom band', () => {
    const { page } = mountPageWithMockRenderer()
    pages.push(page)

    const atlas = layout(mapTerrainFixture())
    const p = page as unknown as Record<string, unknown>
    p.atlas = atlas
    p.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    p.regionById = new Map((atlas.regions ?? []).map(r => [r.id, r]))
    p.l3ByKey = new Map(atlas.level3.map(m => [key(m), m]))
    p.tileMap = new Map(atlas.tiles.map(t => [key(t), t]))

    // Pick a coastal L3 cell and offset slightly outward into fractal-warped coast space.
    const sample = atlas.level3.find(m => m.coast && m.region && m.region !== m.continent) ?? atlas.level3[0]
    const hitPoint = new THREE.Vector3(sample.x + 0.65, 0.25, sample.z + 0.35)
    p.landHitAt = () => ({ point: hitPoint })

    const pickTarget = p.pickTarget as (pt: { x: number; y: number }, kind: 'mouse' | 'touch') => { item?: { isContinent?: boolean; isTile?: boolean; id?: string; depth?: number } } | null

    for (const kind of ['mouse', 'touch'] as const) {
      // World zoom (tier 0): selects the continent.
      p.view = { cx: sample.x, cz: sample.z, upp: 0.2 }
      const worldHit = pickTarget.call(page, { x: 400, y: 300 }, kind)
      expect(worldHit?.item?.isContinent).toBe(true)
      expect(worldHit?.item?.id).toBe(sample.continent)

      // Continent/region/street zoom: selects the deepest region >= 44 px (or continent).
      for (const upp of [0.09, 0.04, 0.02, 0.01]) {
        p.view = { cx: sample.x, cz: sample.z, upp }
        const hit = pickTarget.call(page, { x: 400, y: 300 }, kind)
        expect(hit?.item).toBeTruthy()
        const reg = (atlas.regions ?? []).find(r => r.id === hit!.item!.id)!
        expect(reg).toBeTruthy()
        expect(reg.depth === 0 || reg.extent >= 44 * upp).toBe(true)
      }
    }
  })

  it('outlines only a selected fiber L3 hex in the cover shader and clears it on region/continent selection', () => {
    const { page } = mountPageWithMockRenderer()
    pages.push(page)

    const atlas = layout(mapTerrainFixture())
    const p = page as unknown as Record<string, unknown>
    p.atlas = atlas
    p.contMap = new Map(atlas.continents.map(c => [c.id, c]))
    p.regionById = new Map((atlas.regions ?? []).map(r => [r.id, r]))

    const regionById = new Map<string, { id: string; pre: number; post: number }>()
    atlas.regions.forEach((r, i) => regionById.set(r.id, { id: r.id, pre: i + 1, post: i + 1 }))
    const setLineage = vi.fn()
    const setSelectedHex = vi.fn()
    p.terrainMeshes = [{ cover: { regionById, setLineage, setSelectedHex } }]

    const updateHighlight = p.updateLineageHighlight as () => void
    // Two threads in the same area: switching between them moves the selected hex even though lineage is unchanged.
    const byArea = new Map<string, typeof atlas.fibers>()
    for (const f of atlas.fibers) {
      const list = byArea.get(f.area) ?? []
      list.push(f)
      byArea.set(f.area, list)
    }
    const pair = [...byArea.values()].find(list => list.length >= 2)!
    const [t1, t2] = pair
    p.pinned = t1
    updateHighlight.call(page)
    expect(setSelectedHex).toHaveBeenLastCalledWith(world(unworld(t1, RADIUS * 0.5), RADIUS * 0.5))
    expect(setLineage.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0)

    p.pinned = t2
    updateHighlight.call(page)
    expect(setSelectedHex).toHaveBeenLastCalledWith(world(unworld(t2, RADIUS * 0.5), RADIUS * 0.5))

    // Selecting a region keeps lineage borders and clears the selected hex.
    p.pinned = { isTile: true, id: t1.area, continent: t1.continent, continentName: t1.continent, areaName: t1.area, mass: 1, cities: 1, citedBy: 0, shared: false }
    updateHighlight.call(page)
    expect(setSelectedHex).toHaveBeenLastCalledWith(null)
    expect(setLineage.mock.calls.at(-1)?.[0].length).toBeGreaterThan(0)

    // Clearing selection clears both.
    p.pinned = null
    updateHighlight.call(page)
    expect(setSelectedHex).toHaveBeenLastCalledWith(null)
    expect(setLineage).toHaveBeenLastCalledWith([])
  })

  it('restores view before warmup, compiles both shadow variants against pixelRT + postScene, and renders hidden shadow frames behind the loader', async () => {
    sessionStorage.setItem('fleet-map:view', JSON.stringify({ cx: 0, cz: 0, upp: 0.05, selection: null, lens: null }))
    const { page, render, flushRaf, hasPendingRaf } = mountPageWithMockRenderer()
    pages.push(page)
    const p = page as unknown as Record<string, unknown>

    const resolvers: Array<() => void> = []
    let activeTarget: unknown = null
    const compileCalls: Array<{ target: unknown; scene: unknown; castShadow: boolean }> = []
    const hiddenRenderCalls: Array<{ target: unknown; castShadow: boolean; loadingHidden: boolean }> = []
    const getUniforms = vi.fn()
    const getAttributes = vi.fn()
    const renderer = p.renderer as Record<string, unknown>
    const sun = p.sun as { castShadow: boolean }
    const loadingEl = p.loadingEl as HTMLElement
    loadingEl.hidden = false
    renderer.setRenderTarget = vi.fn((rt: unknown) => {
      activeTarget = rt
    })
    renderer.compileAsync = vi.fn((sc: unknown) => {
      compileCalls.push({ target: activeTarget, scene: sc, castShadow: sun.castShadow })
      return new Promise<void>(r => {
        resolvers.push(r)
      })
    })
    render.mockImplementation(() => {
      if (loadingEl.hidden === false) {
        hiddenRenderCalls.push({ target: activeTarget, castShadow: sun.castShadow, loadingHidden: loadingEl.hidden })
      }
    })
    renderer.info = { programs: [{ getUniforms, getAttributes }] }
    renderer.getContext = () => ({ flush: vi.fn() })
    p.scheduleCompositePoll = vi.fn()

    const showPromise = (p.showWorld as () => Promise<void>).call(page)
    // While compiling, frames are held back even if invalidated.
    ;(p.invalidate as () => void).call(page)
    expect(hasPendingRaf()).toBe(false)
    expect(render).not.toHaveBeenCalled()

    // Step through the sequential compileAsync passes (shadows on, shadows off, postScene).
    while (resolvers.length > 0) {
      const next = resolvers.shift()!
      next()
      await Promise.resolve()
      await Promise.resolve()
    }
    await showPromise

    expect(compileCalls).toStrictEqual([
      { target: p.pixelRT, scene: p.scene, castShadow: true },
      { target: p.pixelRT, scene: p.scene, castShadow: false },
      { target: null, scene: p.postScene, castShadow: false },
    ])
    expect(hiddenRenderCalls).toStrictEqual([
      { target: p.pixelRT, castShadow: true, loadingHidden: false },
      { target: p.pixelRT, castShadow: true, loadingHidden: false },
    ])
    expect(sun.castShadow).toBe(true)
    expect(loadingEl.hidden).toBe(true)
    expect(getUniforms).toHaveBeenCalledTimes(1)
    expect(getAttributes).toHaveBeenCalledTimes(1)
    expect(hasPendingRaf()).toBe(true)
    flushRaf(100)
    expect(render.mock.calls.length).toBeGreaterThan(1)
  })

  it('drops removed hosts from origins on composite poll and hides Temper/Discard on a pinned off-fleet review thread', async () => {
    const { page } = mountPageWithMockRenderer()
    pages.push(page)
    const p = page as unknown as Record<string, unknown>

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
    const { page } = mountPageWithMockRenderer()
    pages.push(page)
    const p = page as unknown as Record<string, unknown>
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
      const atlas = layout(p.bundle as typeof bundle)
      p.atlas = atlas
      p.contMap = new Map(atlas.continents.map(c => [c.id, c]))
      p.regionById = new Map((atlas.regions ?? []).map(r => [r.id, r]))
    }
    show()
    // The world itself is not drawn here: a change re-places the cities and redraws the surface.
    p.assemble = () => {
      show((p.bundle as typeof bundle).cities)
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
    expect((p.pinned as { id: string }).id).toBe('pelagic/engine/auth-block')
    expect(dock().querySelector('textarea')!.value).toBe('')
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
    const first = (p.pinned as { id: string }).id
    expect(page.el.querySelector('.map-now-btn')!.classList.contains('selected')).toBe(false)
    press('j')
    expect(new Set([first, (p.pinned as { id: string }).id])).toStrictEqual(new Set(['solstice/cross/mask-choice', 'pelagic/engine/auth-block']))
    press('w')
    press('Escape')
    expect(page.el.querySelector('.map-surface')!.classList.contains('open')).toBe(false)
  })

  it('starts work at a place, filed there and on the host its threads run on', async () => {
    const { page, p, calls, type, press, dock } = mountWorld()
    ;(p.goTarget as (t: object) => void).call(page, { kind: 'district', id: 'solstice/cross' })
    expect(dock().hidden).toBe(true)
    press('s')
    expect(dock().hidden).toBe(false)
    expect(document.activeElement).toBe(dock().querySelector('textarea'))
    expect(dock().querySelector('.map-work-foot')!.textContent).toMatch(/^Filed under Cross · runs on \w+$/)
    type('Try the wide mask')
    await settle()
    const sent = calls.find(c => c.path === '/api/v1/capture')!
    expect(String(sent.body.prompt)).toMatch(/^Try the wide mask\n/)
    expect(String(sent.body.prompt)).toContain('`solstice/cross`')
    expect(sent.body.origin).toBeTruthy()
    expect(dock().hidden).toBe(true)
    press('w')
    expect([...page.el.querySelectorAll('.rd-section-title')].map(el => el.textContent)).toContain('Just started')
  })

  it('starts work from Now with no place, leaving where it belongs to its agent', async () => {
    const { calls, type, press } = mountWorld()
    press('s')
    type('Look into the null test')
    await settle()
    expect(calls.find(c => c.path === '/api/v1/capture')!.body).toStrictEqual({ prompt: 'Look into the null test', message_id: expect.stringMatching(/^human-/) })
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
    p.bundle = (p.names as { take(b: unknown): unknown }).take(p.bundle)
    go({ ...NOTE, name: 'note 0' })
    await vi.waitFor(() => expect(page.el.querySelector('.map-surface .rd-title')!.textContent).toBe('What the mask leaves out'))
    button('Move')!.click()
    go({ kind: 'district', id: 'solstice/new' })
    button('Move it here')!.click()
    await settle()
    expect(calls.find(c => c.path === '/api/v1/felt-nest')!.body).toMatchObject({ fiber_id: 'u-0', parent: 'solstice/new' })
  })

  it('hands a tidying to a worker in words the human can change before they go', async () => {
    const { calls, go, button, dock } = mountNotes()
    go({ kind: 'district', id: 'solstice/new' })
    expect(button('Tidy this up')).toBeUndefined()
    go({ kind: 'district', id: 'solstice/old' })
    button('Tidy this up')!.click()
    const box = dock().querySelector('textarea')!
    expect(box.value).toContain('Tidy the notes in Old. 6 open notes')
    expect(box.value).toContain('ask me before changing anything')
    box.value = `${box.value} Start with the oldest.`
    box.dispatchEvent(new Event('input', { bubbles: true }))
    dock().querySelector<HTMLButtonElement>('.map-say-send')!.click()
    await settle()
    const prompt = String(calls.find(c => c.path === '/api/v1/capture')!.body.prompt)
    expect(prompt).toContain('Start with the oldest.')
    expect(prompt).toContain('`solstice/old`')
    expect(calls.some(c => c.path === '/api/v1/felt-nest')).toBe(false)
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
    const bundle = p.bundle as { cities: Record<string, unknown>[] }
    const uid = '01KVMP00000000000000000099'
    p.bundle = { ...bundle, cities: [...bundle.cities, { ...bundle.cities.find(c => c.id === 'pelagic/engine/lead'), id: 'pelagic/engine', uid, name: 'Engine', live: false }] }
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
})
