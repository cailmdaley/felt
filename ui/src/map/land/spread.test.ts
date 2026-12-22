import { describe, expect, it } from 'vitest'
import { spread, whole, type Steps } from './spread.js'

function* counting(upTo: number, seen: number[], each = () => {}): Steps<string> {
  for (let i = 0; i < upTo; i++) {
    seen.push(i)
    each()
    yield
  }
  return 'done'
}
const turn = () => new Promise(next => setTimeout(next))

describe('long work', () => {
  it('can be done at once', () => {
    const seen: number[] = []
    expect(whole(counting(3, seen))).toBe('done')
    expect(seen).toEqual([0, 1, 2])
  })
  it('is done in turns, with others in between', async () => {
    const seen: number[] = []
    const work = spread(counting(3, seen), () => true, 0)
    expect(seen).toEqual([])
    await turn()
    expect(seen.length).toBeLessThan(3)
    expect(await work).toBe('done')
    expect(seen).toEqual([0, 1, 2])
  })
  it('stops when it is no longer wanted', async () => {
    const seen: number[] = []
    expect(await spread(counting(99, seen), () => seen.length < 2, 0)).toBeNull()
    expect(seen).toEqual([0, 1])
  })
  it('says when it fails', async () => {
    const failing = counting(3, [], () => {
      throw new Error('no graphics')
    })
    await expect(spread(failing)).rejects.toThrow('no graphics')
  })
})
