// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settle } from '../board/testFixtures.js'
import { MapHud, lensKey } from './MapHud.js'
import type { LensState, LightingMode } from './types.js'

function key(target: Element, k: string): void {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }))
}

describe('MapHud UI SDK controls', () => {
  afterEach(() => {
    document.body.replaceChildren()
  })

  function mountHud() {
    const onCrumb = vi.fn()
    const onSearch = vi.fn()
    const onNow = vi.fn()
    const onLighting = vi.fn()
    const onNames = vi.fn()
    const onSpeed = vi.fn()
    const onShortcuts = vi.fn()
    let held: LensState | null = null
    const onHold = vi.fn((lens: LensState) => {
      held = lensKey(held) === lensKey(lens) ? null : lens
      hud.showLens(held, held)
    })
    const onMenuChange = vi.fn()
    const hud = new MapHud({ onCrumb, onSearch, onNow, onLighting, onNames, onSpeed, onShortcuts, onHold, onMenuChange })
    hud.setLighting('auto')
    hud.setChips(true)
    hud.setCounts({ working: 4, ask: 2, review: 7 })
    hud.setHosts(['basalt', 'kelvin'], () => '#888')
    const root = document.createElement('div')
    root.className = 'pg-map'
    root.append(hud.top, hud.chips)
    document.body.append(root)
    return { hud, root, onNow, onLighting, onNames, onSpeed, onShortcuts, onHold, onMenuChange, getHeld: () => held }
  }

  it('opens Now from its button, which has a dot while a thread needs the human', () => {
    const { hud, root, onNow } = mountHud()
    const btn = root.querySelector<HTMLButtonElement>('.map-now-btn')!
    const dot = btn.querySelector<HTMLElement>('.map-now-dot')!
    expect(dot.hidden).toBe(true)
    hud.setNow(true)
    expect(dot.hidden).toBe(false)
    expect(btn.textContent).toBe('Now')
    expect(btn.getAttribute('aria-label')).toBe('Now: something needs you')
    hud.setNow(false)
    expect(btn.getAttribute('aria-label')).toBe('Now')
    btn.click()
    expect(onNow).toHaveBeenCalledOnce()
  })

  it('opens the options popover from its button, moves lighting with arrow keys, and returns focus on Escape', async () => {
    const { hud, root, onLighting } = mountHud()
    await settle()

    const opener = root.querySelector<HTMLButtonElement>('button[aria-label="Map options"]')!
    expect(opener).toBeTruthy()
    expect(hud.menuOpen).toBe(false)

    opener.focus()
    opener.click()
    await settle()
    expect(hud.menuOpen).toBe(true)
    expect(opener.getAttribute('aria-expanded')).toBe('true')
    expect(hud.menu.getAttribute('role')).toBe('dialog')

    const lighting = root.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Lighting"]')!
    expect(lighting).toBeTruthy()
    const autoBtn = lighting.querySelector<HTMLButtonElement>('[data-mode="auto"]')!
    const dayBtn = lighting.querySelector<HTMLButtonElement>('[data-mode="day"]')!
    const nightBtn = lighting.querySelector<HTMLButtonElement>('[data-mode="night"]')!
    expect(autoBtn.getAttribute('aria-checked')).toBe('true')

    autoBtn.focus()
    key(autoBtn, 'ArrowRight')
    await settle()
    expect(onLighting).toHaveBeenLastCalledWith('day' satisfies LightingMode)
    expect(dayBtn.getAttribute('aria-checked')).toBe('true')
    expect(document.activeElement).toBe(dayBtn)

    key(dayBtn, 'ArrowRight')
    await settle()
    expect(onLighting).toHaveBeenLastCalledWith('night' satisfies LightingMode)
    expect(nightBtn.getAttribute('aria-checked')).toBe('true')

    key(document.activeElement!, 'Escape')
    await settle()
    expect(hud.menuOpen).toBe(false)
    expect(document.activeElement).toBe(opener)
  })

  it('keeps Search and options tooltips wired, omits terrain tuning, and triggers keyboard shortcuts from the menu', async () => {
    const { hud, root, onShortcuts } = mountHud()
    await settle()

    const tips = [...root.querySelectorAll('[role="tooltip"]')].map(el => el.textContent)
    expect(tips).toContain('Search continents, districts and threads (/)')
    expect(tips).toContain('Lighting, names, hosts and shortcuts')
    expect(root.querySelector('.map-disclosure')).toBeNull()
    expect(root.querySelector('ui-collapsible')).toBeNull()

    hud.setMenu(true)
    await settle()
    expect(hud.menuOpen).toBe(true)

    const shortcutsBtn = root.querySelector<HTMLButtonElement>('.map-shortcuts-btn')!
    expect(shortcutsBtn).toBeTruthy()
    expect(shortcutsBtn.textContent).toContain('Keyboard shortcuts')
    expect(shortcutsBtn.querySelector('kbd')?.textContent).toBe('?')
    shortcutsBtn.click()
    expect(onShortcuts).toHaveBeenCalledTimes(1)
  })

  it('drives lens chips through an SDK toolbar of toggle buttons and syncs host toggles', async () => {
    const { hud, root, onHold, getHeld } = mountHud()
    await settle()

    expect(hud.chips.getAttribute('role')).toBe('toolbar')
    const working = root.querySelector<HTMLButtonElement>('.map-chip[data-lens="state:working"]')!
    const asking = root.querySelector<HTMLButtonElement>('.map-chip[data-lens="state:ask"]')!
    const review = root.querySelector<HTMLButtonElement>('.map-chip[data-lens="state:review"]')!
    const basalt = root.querySelector<HTMLButtonElement>('.map-host[data-lens="host:basalt"]')!

    expect(root.querySelector('.map-chip[data-lens="state:tapestry"]')).toBeNull()
    expect(working.querySelector('.map-chip-count')?.textContent).toBe('4')
    expect(asking.querySelector('.map-chip-count')?.textContent).toBe('2')
    expect(review.querySelector('.map-chip-count')?.textContent).toBe('7')
    const chipTips = [...hud.chips.querySelectorAll('[role="tooltip"]')].map(el => el.textContent)
    expect(chipTips).toContain('Open notes that nothing links to, untouched for 60 days.')
    expect(chipTips).toContain('Finished threads awaiting your review. Click to highlight and step through.')

    // Hovering a chip explains it and does not trigger a lens change.
    working.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }))
    expect(onHold).not.toHaveBeenCalled()

    working.focus()
    key(working, 'ArrowRight')
    await settle()
    expect(document.activeElement).toBe(asking)
    expect(onHold).not.toHaveBeenCalled()

    asking.click()
    await settle()
    expect(getHeld()).toEqual({ type: 'state', value: 'ask' })
    expect(asking.getAttribute('aria-pressed')).toBe('true')
    expect(working.getAttribute('aria-pressed')).toBe('false')

    // Holding a host lens unpresses the bottom lens chip.
    basalt.click()
    await settle()
    expect(getHeld()).toEqual({ type: 'host', value: 'basalt' })
    expect(basalt.getAttribute('aria-pressed')).toBe('true')
    expect(asking.getAttribute('aria-pressed')).toBe('false')
    expect(root.querySelector('.map-lens-caption')).toBeNull()
    expect(hud.chips.textContent).not.toMatch(/hover to see/i)
  })

  it('toggles place names inside the options popover and syncs programmatic state', async () => {
    const { hud, root, onNames } = mountHud()
    await settle()

    const namesBtn = root.querySelector<HTMLButtonElement>('.map-names-toggle')!
    expect(namesBtn).toBeTruthy()
    expect(namesBtn.getAttribute('aria-pressed')).toBe('false')

    namesBtn.click()
    await settle()
    expect(onNames).toHaveBeenLastCalledWith(true)
    expect(namesBtn.getAttribute('aria-pressed')).toBe('true')

    hud.setNames(false)
    await settle()
    expect(namesBtn.getAttribute('aria-pressed')).toBe('false')
  })

  it('shows how fast the map draws only when asked', async () => {
    const { root, onSpeed } = mountHud()
    await settle()
    const btn = root.querySelector<HTMLButtonElement>('.map-speed-toggle')!
    expect(btn.getAttribute('aria-pressed')).toBe('false')
    btn.click()
    await settle()
    expect(onSpeed).toHaveBeenLastCalledWith(true)
    btn.click()
    await settle()
    expect(onSpeed).toHaveBeenLastCalledWith(false)
  })
})
