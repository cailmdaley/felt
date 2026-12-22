import { describe, expect, it, vi } from 'vitest'
import { loomFixture } from '../../harness/map-fixture-gen.js'
import { namesUnder, wireTerrain } from '../../harness/map-wire.js'
import { NoteNames, PLACE_MOST, type NamesAnswer } from './noteNames.js'
import { expandTerrain, treeIds } from './terrainWire.js'

const full = loomFixture()
const tree = full.tree!
const ids = treeIds(tree)
const light = () => expandTerrain(wireTerrain(full))
const answer = async (under: string | null) => namesUnder(full, under)!
const size = (i: number) => {
  const next = tree.findIndex((row, j) => j > i && row[0] < i)
  return (next < 0 ? tree.length : next) - i
}
const leaf = tree.findIndex((row, i) => row.length === 9 && i > 0 && size(row[0]) <= PLACE_MOST)
/** The largest place around `leaf` that is read at once. */
const around = (i: number): number => (tree[i][0] >= 0 && size(tree[i][0]) <= PLACE_MOST ? around(tree[i][0]) : i)
const place = ids[around(leaf)]
const settled = () => new Promise(resolve => setTimeout(resolve, 100))

function reader(read: (under: string | null) => Promise<NamesAnswer> = answer) {
  const asked = vi.fn(read)
  const arrived = vi.fn()
  const names = new NoteNames(asked, arrived)
  names.take(light())
  return { names, asked: () => asked.mock.calls.map(([under]) => under), arrived }
}

describe('NoteNames', () => {
  it('reads a note with the place around it, once', async () => {
    const { names, asked, arrived } = reader()
    names.want([ids[leaf]])
    names.want([ids[leaf], ids[tree[leaf][0]], place])
    await settled()
    names.want([ids[leaf]])
    expect(asked()).toEqual([place])
    expect(arrived).toHaveBeenCalledTimes(1)
    expect(names.known.get(ids[leaf])).toEqual({ name: tree[leaf][2], uid: tree[leaf][3] })
  })

  it('reads only the notes that stand in a large place itself, and leaves its parts for when they are in hand', () => {
    const big = tree.findIndex((row, i) => row.length === 10 && size(i) > PLACE_MOST && tree.some(r => r[0] === i && r.length === 9))
    const { names, asked } = reader()
    names.want([ids[big]])
    expect(asked()).toEqual(tree.flatMap((row, i) => (row[0] === big && row.length === 9 ? [ids[i]] : [])))
  })

  it('takes up places that arrive together at once', async () => {
    const { names, asked, arrived } = reader()
    names.want(ids.slice(0, 2000))
    await settled()
    expect(asked().length).toBeGreaterThan(2)
    expect(arrived).toHaveBeenCalledTimes(1)
  })

  it('names the whole map for a search, and then asks for nothing more', async () => {
    const { names, asked } = reader()
    names.all()
    await settled()
    names.all()
    names.want(ids)
    expect(asked()).toEqual([null])
  })

  it('carries the names it has onto a newer terrain, and leaves the uids the land is raised by alone', async () => {
    const { names } = reader()
    names.all()
    await settled()
    const next = names.take(light())
    expect(next.tree!.map(row => row[2])).toEqual(tree.map(row => row[2]))
    expect(next.tree!.map(row => row[3])).toEqual(light().tree!.map(row => row[3]))
  })

  it('asks again for a place whose names did not come', async () => {
    let up = false
    const { names, asked, arrived } = reader(async under => (up ? answer(under) : Promise.reject(new Error('offline'))))
    names.want([place])
    await settled()
    expect(arrived).not.toHaveBeenCalled()
    up = true
    names.want([place])
    await settled()
    expect(asked()).toEqual([place, place])
    expect(arrived).toHaveBeenCalledTimes(1)
  })

  it('drops an answer to a terrain that has gone', async () => {
    const { names, arrived } = reader()
    names.want([place])
    names.take(light())
    await settled()
    expect(arrived).not.toHaveBeenCalled()
  })
})
