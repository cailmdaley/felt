// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { mapSwarmFixture, mapTerrainFixture, MAP_SWARM_UID } from '../../harness/map-fixtures.js'
import { mergeCompositeSnapshot } from './states.js'
import {
  ORBIT_MAX_PX,
  ORBIT_MIN_PX,
  SwarmOverlay,
  formatSwarmPill,
  orbitRadiusPx,
  workerOrbitPositions,
} from './swarmOverlay.js'
import type { PlacedCity } from './types.js'

function mockCity(overrides: Partial<PlacedCity> = {}): PlacedCity {
  const swarm = mapSwarmFixture().swarm
  return {
    id: 'meridian/shear/lead',
    uid: MAP_SWARM_UID,
    name: 'Shear Coordinator',
    continent: 'meridian',
    area: 'meridian/shear',
    state: 'working',
    column: 'in_flight',
    turn: 'working',
    host: 'basalt',
    origin: 'basalt',
    depth: 2,
    q: 0,
    r: 0,
    x: 0,
    z: 0,
    shared: true,
    shuttleSwarm: true,
    swarm,
    ...overrides,
  }
}

describe('SwarmOverlay geometry & labels', () => {
  it('clamps orbit radius smoothly between 24px and 56px across zoom levels', () => {
    expect(orbitRadiusPx(0.8)).toBe(ORBIT_MIN_PX)
    expect(orbitRadiusPx(0.28)).toBe(ORBIT_MIN_PX)
    expect(orbitRadiusPx(0.05)).toBeGreaterThan(ORBIT_MIN_PX)
    expect(orbitRadiusPx(0.05)).toBeLessThan(ORBIT_MAX_PX)
    expect(orbitRadiusPx(0.012)).toBe(ORBIT_MAX_PX)
    expect(orbitRadiusPx(0.002)).toBe(ORBIT_MAX_PX)
    expect(orbitRadiusPx(NaN)).toBe(ORBIT_MIN_PX)
  })

  it('places satellite workers at the exact orbit radius around the coordinator', () => {
    const pts = workerOrbitPositions(200, 150, 40, 5)
    expect(pts).toHaveLength(5)
    for (const pt of pts) {
      expect(Math.hypot(pt.x - 200, pt.y - 150)).toBeCloseTo(40, 5)
    }
    expect(workerOrbitPositions(100, 100, 30, 0)).toEqual([])
    expect(workerOrbitPositions(100, 100, 30, 1)).toHaveLength(1)
  })

  it('formats compact swarm pills reflecting live worker counts', () => {
    const base = mapSwarmFixture().swarm
    expect(formatSwarmPill(base)).toBe('✦ 5 · 2 working')
    expect(formatSwarmPill({ ...base, working_count: 0, waiting_count: 2 })).toBe('✦ 5 · 2 waiting')
    expect(formatSwarmPill({ ...base, working_count: 0, waiting_count: 0, done_count: 4 })).toBe('✦ 4/5 done')
    expect(formatSwarmPill({ ...base, worker_count: 0, working_count: 0, waiting_count: 0, done_count: 0, workers: [] })).toBe('✦ swarm')
  })
})

describe('SwarmOverlay DOM & interaction', () => {
  const vp = { w: 1200, h: 800 }
  const bounds = { x0: 0, y0: 40, x1: 1200, y1: 760 }

  it('draws filaments, non-coordinator worker orbs by status, and clickable pill without rebuilding on pan', () => {
    const onSelect = vi.fn()
    const overlay = new SwarmOverlay(onSelect)
    document.body.append(overlay.el)

    const city = mockCity()
    overlay.update(
      [{ city, summary: city.swarm!, at: { x: 0, y: 0, z: 0 }, screen: { x: 400, y: 300 }, upp: 0.04, selected: false, dimmed: false }],
      vp,
      bounds,
    )

    // 5 non-coordinator workers in fixture (coordinator excluded from orbiting satellites).
    const orbs = [...overlay.el.querySelectorAll<HTMLButtonElement>('.map-swarm-orb')]
    expect(orbs).toHaveLength(5)
    expect(orbs.map(o => o.dataset.status)).toEqual(['working', 'working', 'waiting', 'done', 'killed'])
    expect(overlay.el.querySelectorAll('.map-swarm-filament')).toHaveLength(5)

    const pill = overlay.el.querySelector<HTMLButtonElement>('.map-swarm-pill')!
    expect(pill.textContent).toBe('✦ 5 · 2 working')

    // Panning moves existing orb buttons in place without recreating them.
    const firstOrb = orbs[0]
    overlay.update(
      [{ city, summary: city.swarm!, at: { x: 0, y: 0, z: 0 }, screen: { x: 460, y: 320 }, upp: 0.04, selected: false, dimmed: false }],
      vp,
      bounds,
    )
    expect(overlay.el.querySelector('.map-swarm-orb')).toBe(firstOrb)

    // Clicking an orb or pill invokes onSelect and stops propagation.
    const parentClick = vi.fn()
    document.body.addEventListener('click', parentClick)
    firstOrb.click()
    pill.click()
    document.body.removeEventListener('click', parentClick)

    expect(parentClick).not.toHaveBeenCalled()
    expect(onSelect).toHaveBeenCalledTimes(2)
    expect(onSelect).toHaveBeenNthCalledWith(1, city, firstOrb.dataset.worker)
    expect(onSelect).toHaveBeenNthCalledWith(2, city)

    // Off-screen clusters are pruned cleanly.
    overlay.update(
      [{ city, summary: city.swarm!, at: { x: 0, y: 0, z: 0 }, screen: { x: -500, y: -500 }, upp: 0.04, selected: false, dimmed: false }],
      vp,
      bounds,
    )
    expect(overlay.el.querySelectorAll('.map-swarm-orb')).toHaveLength(0)
    overlay.dispose()
  })
})

describe('mergeCompositeSnapshot swarm propagation', () => {
  it('propagates runtime.swarm and marks reread & changed only when swarm state changes', () => {
    const bundle = mapTerrainFixture()
    const swarm = mapSwarmFixture().swarm
    const target = bundle.cities.find(c => c.uid === MAP_SWARM_UID)!
    const withoutSwarm = [{ ...target, swarm: undefined, shuttleSwarm: undefined }]

    const first = mergeCompositeSnapshot(withoutSwarm, {
      fibers: [{
        uid: MAP_SWARM_UID,
        column: 'in_flight',
        turn: 'working',
        origin: 'basalt',
        fiber: { uid: MAP_SWARM_UID, id: target.id, status: 'active', shuttle: { kind: 'oneshot', host: 'basalt', swarm: true } },
        runtime: { state: 'running', phase: 'working', swarm },
      }],
    })
    expect(first.changed).toBe(true)
    expect(first.reread).toBe(true)
    expect(first.cities[0].swarm?.swarm_id).toBe(swarm.swarm_id)
    expect(first.cities[0].shuttleSwarm).toBe(true)

    const same = mergeCompositeSnapshot(first.cities, {
      fibers: [{
        uid: MAP_SWARM_UID,
        column: 'in_flight',
        turn: 'working',
        origin: 'basalt',
        fiber: { uid: MAP_SWARM_UID, id: target.id, status: 'active', shuttle: { kind: 'oneshot', host: 'basalt', swarm: true } },
        runtime: { state: 'running', phase: 'working', swarm },
      }],
    })
    expect(same.changed).toBe(false)
    expect(same.reread).toBe(false)

    const updated = mergeCompositeSnapshot(first.cities, {
      fibers: [{
        uid: MAP_SWARM_UID,
        column: 'in_flight',
        turn: 'working',
        origin: 'basalt',
        fiber: { uid: MAP_SWARM_UID, id: target.id, status: 'active', shuttle: { kind: 'oneshot', host: 'basalt', swarm: true } },
        runtime: { state: 'running', phase: 'working', swarm: { ...swarm, done_count: 2, working_count: 1, last_seq: 9 } },
      }],
    })
    expect(updated.changed).toBe(true)
    expect(updated.reread).toBe(true)
    expect(updated.cities[0].swarm?.last_seq).toBe(9)
  })
})
