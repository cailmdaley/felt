// @vitest-environment jsdom
import * as THREE from 'three'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { settle } from '../board/testFixtures.js'
import { mapTerrainFixture } from '../../harness/map-fixtures.js'
import { layout } from './layout.js'
import { MapPage } from '../pages/MapPage.js'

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
    vi.restoreAllMocks()
  })

  afterEach(() => {
    for (const p of pages.splice(0)) p.dispose()
    document.body.replaceChildren()
    vi.unstubAllGlobals()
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

  it('wakes a sleeping page when global T / Escape shortcuts toggle the menu with focus outside the map', async () => {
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
    const beforeT = render.mock.calls.length

    // Focus stays on document.body (outside page.el); pressing T on window opens terrain menu and wakes the loop.
    expect(document.activeElement).toBe(document.body)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'T', bubbles: true }))
    await settle()
    const popover = page.el.querySelector('ui-popover') as HTMLElementTagNameMap['ui-popover']
    const collapsible = page.el.querySelector('ui-collapsible') as HTMLElementTagNameMap['ui-collapsible']
    expect(popover.open).toBe(true)
    expect(collapsible.open).toBe(true)
    expect(hasPendingRaf()).toBe(true)

    let now = 220
    flushRaf(now)
    expect(render.mock.calls.length).toBeGreaterThan(beforeT)
    for (let i = 0; i < 10 && hasPendingRaf(); i++) flushRaf((now += 60))
    expect(hasPendingRaf()).toBe(false)
    const beforeEsc = render.mock.calls.length

    // Pressing Escape on the focused control closes the popover, returns focus to ⋯, and wakes the loop again.
    ;(document.activeElement ?? window).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await settle()
    expect(popover.open).toBe(false)
    expect(document.activeElement).toBe(page.el.querySelector('.map-menu-btn'))
    expect(hasPendingRaf()).toBe(true)
    flushRaf((now += 60))
    expect(render.mock.calls.length).toBeGreaterThan(beforeEsc)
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
    expect(meridian.el.querySelector('.cl-counts')).toBeTruthy()
    expect(shoals.el.classList.contains('islet')).toBe(true)
    expect(shoals.nameEl?.childElementCount).toBe('Shoals'.length)

    const labelWanted = p.labelWanted as (l: unknown, sel: boolean, town: ReadonlySet<string>) => boolean
    const emptyTown = new Set<string>()
    // World zoom (upp > TIER0): every continent — including 5-cell islets — is named.
    p.view = { cx: 0, cz: 0, upp: 0.2 }
    expect(labelWanted.call(page, meridian, false, emptyTown)).toBe(true)
    expect(labelWanted.call(page, shoals, false, emptyTown)).toBe(true)

    // Country zoom where Meridian spans >55% of the 1280px viewport (ext 22 / 0.03 = 733 > 704):
    // Meridian hands over to its country names unless selected; Shoals (no countries) stays named.
    p.view = { cx: 0, cz: 0, upp: 0.03 }
    expect(labelWanted.call(page, meridian, false, emptyTown)).toBe(false)
    expect(labelWanted.call(page, meridian, true, emptyTown)).toBe(true)
    expect(labelWanted.call(page, shoals, false, emptyTown)).toBe(true)
  })
})
