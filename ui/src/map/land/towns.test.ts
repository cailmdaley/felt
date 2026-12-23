import { beforeAll, describe, expect, it, vi } from 'vitest'
import { raise as build, Yard } from './build'
import { formOf, planTowns, type Dweller, type Place, type TownPlan } from './plan'
import { raise, type Land, type LandSource } from './raise'
import { dwellers } from './people'
import { Towns } from './towns'
import type { AtlasLayout } from '../types'

const FOLDERS = ['garden', 'garden/roses', 'garden/roses/pruning', 'kitchen', 'kitchen/bread']

/** An invented garden and kitchen: five folders of notes on one mass of land. */
function notes(): Dweller[] {
  const all: Dweller[] = []
  const add = (id: string, x: number, z: number, more: Partial<Dweller> = {}) =>
    all.push({ id, root: 'home', x, z, cited: 0, fresh: 0.5, state: 'open', ...more })
  FOLDERS.forEach((folder, f) => {
    const cx = (f % 3) * 9 - 9,
      cz = floorHalf(f) * 9 - 4
    add(folder, cx, cz, { cited: 5 })
    for (let i = 0; i < 40; i++) {
      const a = i * 2.4,
        r = 0.55 * Math.sqrt(i + 1)
      add(`${folder}/note-${i}`, cx + r * Math.cos(a), cz + r * Math.sin(a), {
        state: i % 3 === 0 ? 'closed' : i === 1 ? 'working' : i === 2 ? 'ask' : i === 4 ? 'review' : 'open',
        thread: i < 5,
        cited: i === 5 ? 30 : i % 4,
        decision: i === 7,
        discarded: i === 8,
        keeper: i === 10,
        fresh: i === 11 ? 0 : 0.5,
      })
    }
  })
  return all
}
const floorHalf = (f: number) => (f < 3 ? 0 : 1)

function landOf(all: readonly Dweller[]): Land {
  const f = (pick: (d: Dweller) => number) => Float32Array.from(all, pick)
  const tile = { x: [] as number[], z: [] as number[] }
  for (let i = -9; i <= 9; i++)
    for (let j = -8; j <= 9; j++) if (Math.hypot(i * 2, j * 1.75) < 18) (tile.x.push(i * 2 + (j & 1)), tile.z.push(j * 1.75))
  const src = {
    size: 64,
    x0: -32,
    z0: -32,
    groups: 1,
    note: {
      x: f((d) => d.x),
      z: f((d) => d.z),
      cited: f((d) => d.cited),
      fresh: f((d) => d.fresh),
      flag: new Uint8Array(all.length),
    },
    tile: {
      x: Float32Array.from(tile.x),
      z: Float32Array.from(tile.z),
      group: new Uint8Array(tile.x.length),
      tone: new Float32Array(tile.x.length).fill(0.5),
    },
  } as unknown as LandSource
  let last: Land | undefined
  for (const land of raise(src, 512)) if (land) last = land
  return last!
}

describe('what stands for a note', () => {
  const note: Dweller = { id: 'a', root: 'a', x: 0, z: 0, cited: 0, fresh: 0.5, state: 'open' }
  it.each<[Partial<Dweller>, string]>([
    [{}, 'house'],
    [{ state: 'closed' }, 'field'],
    [{ fresh: 0 }, 'shell'],
    [{ state: 'working', thread: true }, 'kiln'],
    [{ state: 'ask', thread: true }, 'beacon'],
    [{ state: 'review', thread: true }, 'hall'],
    [{ keeper: true, thread: true }, 'keep'],
    [{ decision: true }, 'stone'],
    [{ discarded: true, thread: true, state: 'closed' }, 'ruin'],
    [{ cited: 40 }, 'abbey'],
  ])('%o is a %s', (more, form) => expect(formOf({ ...note, ...more }, false)).toBe(form))
})

describe('planning towns', () => {
  const all = notes()
  let land: Land, plan: TownPlan
  const under = (x: number, z: number) =>
    land.height[
      Math.round(((z - land.z0) / land.size) * (land.n - 1)) * land.n + Math.round(((x - land.x0) / land.size) * (land.n - 1))
    ]
  const solid = (p: Place) => p.form !== 'field'
  beforeAll(() => {
    land = landOf(all)
    plan = planTowns(all, land)
  })

  it('gives every note one building or one field', () => {
    expect(plan.places.map((p) => p.note).sort((a, b) => a - b)).toEqual(all.map((_, i) => i))
  })
  it('gives every folder a town, joined by a road to the folder above', () => {
    expect(plan.towns.map((t) => t.id)).toEqual(expect.arrayContaining(FOLDERS))
    const roses = plan.towns.find((t) => t.id === 'garden/roses')!
    expect(plan.towns[roses.parent].id).toBe('garden')
    expect(plan.roads.some((r) => !r.street)).toBe(true)
  })
  it('builds on dry ground', () => {
    for (const p of plan.places.filter(solid)) expect(under(p.x, p.z)).toBeGreaterThan(0)
  })
  it('leaves room between buildings', () => {
    const s = plan.places.filter(solid)
    for (let i = 0; i < s.length; i++)
      for (let j = 0; j < i; j++) expect(Math.hypot(s[i].x - s[j].x, s[i].z - s[j].z)).toBeGreaterThan(0.045)
  })
  it('keeps notes near where the map put them', () => {
    const moves = plan.places.map((p) => Math.hypot(p.x - all[p.note].x, p.z - all[p.note].z)).sort((a, b) => a - b)
    expect(moves[moves.length >> 1]).toBeLessThan(8)
  })
  it('stands a town on its own land when the middle of its notes is a neighbour\'s', () => {
    const round = (folder: string, cx: number, cz: number, count: number, from = 0) =>
      Array.from({ length: count }, (_, i): Dweller => ({
        ...all[0],
        id: `${folder}/note-${from + i}`,
        x: cx + 0.5 * Math.sqrt(i) * Math.cos(i * 2.4),
        z: cz + 0.5 * Math.sqrt(i) * Math.sin(i * 2.4),
      }))
    const split = [...round('split', -7, 0, 12), ...round('split', 7, 0, 12, 12), ...round('middle', 0, 0, 60)]
    const { towns } = planTowns(split, land),
      town = towns.find((t) => t.id === 'split')!
    const nearest = split.reduce((a, b) => (Math.hypot(b.x - town.x, b.z - town.z) < Math.hypot(a.x - town.x, a.z - town.z) ? b : a))
    expect(nearest.id).toMatch(/^split\//)
  })
  it('stands a town where the eye, which looks north, can see it past a hill', () => {
    const was = plan.towns.find((t) => t.id === 'kitchen')!
    const height = land.height.slice()
    for (let j = 0, i = 0; j < land.n; j++) {
      for (let k = 0; k < land.n; k++, i++) {
        const x = land.x0 + (k / (land.n - 1)) * land.size,
          z = land.z0 + (j / (land.n - 1)) * land.size
        if (Math.abs(x - was.x) < 3 && z > was.z + was.r + 0.4 && z < was.z + was.r + 1.6) height[i] += 3
      }
    }
    const { towns } = planTowns(all, { ...land, height }),
      now = towns.find((t) => t.id === 'kitchen')!
    const before = (t: { x: number; z: number }) => Math.abs(t.x - was.x) < 3 && t.z < was.z + was.r + 1.6 && t.z > was.z - 6
    expect(before(was)).toBe(true)
    expect(before(now)).toBe(false)
  })
  it('plans the same towns every time', () => {
    expect(planTowns(all, land)).toEqual(plan)
  })

  it('builds every form out of a few parts, standing on the ground', () => {
    const yard = new Yard()
    plan.places.filter(solid).forEach((p, i) => {
      const s = build(i, p, all[p.note], { ground: under, steep: () => 0.1, lush: () => 0.5 }, yard)
      expect(s.top).toBeGreaterThan(s.y)
      expect(s.y).toBeGreaterThan(-0.2)
    })
    const parts = yard.done()
    expect(parts.count / plan.places.filter(solid).length).toBeLessThan(12)
  })

  it('finds the note under a point of the ground', () => {
    const towns = new Towns()
    towns.populate(plan, all)
    towns.settle(silentGl(), land, under)
    for (const p of plan.places.slice(0, 40)) expect(towns.at(p.x, p.z, 0.02)).toBe(all[p.note].id)
    expect(towns.at(-31, -31)).toBeNull()
    expect(towns.place('garden')).toMatchObject({ x: expect.any(Number), top: expect.any(Number) })
    expect(towns.marks).toHaveLength(plan.towns.length)
  })
  it('raises buildings in short steps when somebody waits for them, and only the newest', async () => {
    let woken = 0
    const towns = new Towns(() => woken++)
    towns.populate({ ...plan, places: [] }, all)
    towns.settle(silentGl(), land, under)
    towns.populate(plan, all)
    expect(towns.marks).toHaveLength(0)
    await vi.waitFor(() => expect(woken).toBe(1))
    expect(towns.place('garden')).not.toBeNull()
  })
  it('changes a building in place when its thread asks, and says when notes came or went', () => {
    const towns = new Towns()
    towns.populate(plan, all)
    towns.settle(silentGl(), land, under)
    const i = all.findIndex((n) => n.state === 'working'),
      was = towns.place(all[i].id)!,
      asks = all.map((n, j): Dweller => (j === i ? { ...n, state: 'ask' } : n)).reverse()
    expect(towns.restate(asks)).toBe(true)
    expect(towns.place(all[i].id)).toMatchObject({ x: was.x, z: was.z })
    expect(towns.place(all[i].id)!.top).not.toBe(was.top)
    expect(towns.at(was.x, was.z, 0.02)).toBe(all[i].id)
    expect(towns.restate(all.slice(1))).toBe(false)
    expect(towns.restate([...all.slice(1), { ...all[0], id: 'garden/new' }])).toBe(false)
  })
})

describe('who lives in the towns', () => {
  it('reads threads and plain notes from the layout', () => {
    const thread = { id: 'garden/roses', uid: '1', continent: 'garden', x: 1, z: 2, citedBy: 3 },
      layout = {
        fibers: [
          { ...thread, state: 'working', isOrchestrator: true },
          { ...thread, id: 'shed/hinge', continent: 'store', state: 'closed', tempered: false },
        ],
        plainFibers: [{ id: 'garden/soil', continent: 'garden', x: 5, z: 6, citers: 2, status: 'closed', isDecision: true }],
      } as unknown as AtlasLayout
    const [rose, hinge, soil] = dwellers(layout, (id) => (id === 'garden/soil' ? 0.4 : 1))
    expect(rose).toMatchObject({ root: 'garden', cited: 3, state: 'working', thread: true, keeper: true, discarded: false })
    expect(hinge).toMatchObject({ root: 'shed', state: 'closed', discarded: true })
    expect(soil).toMatchObject({ x: 5, z: 6, cited: 2, state: 'closed', decision: true, fresh: 0.4 })
  })
})

/** A canvas nobody looks at: every call answers with an empty object. */
function silentGl(): Parameters<Towns['settle']>[0] {
  const gl = new Proxy({}, { get: () => () => ({}) })
  return { gl, program: () => undefined } as unknown as Parameters<Towns['settle']>[0]
}
