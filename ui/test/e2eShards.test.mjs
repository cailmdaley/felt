import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { suites, suitesFor } from '../e2e/suites.mjs'

describe('browser suite shards', () => {
  // A suite that falls out of every shard would leave CI green without running.
  it('run every suite exactly once, however many shards there are', () => {
    fc.assert(fc.property(
      fc.dictionary(fc.string({ minLength: 1 }), fc.nat(300)), fc.integer({ min: 1, max: 20 }),
      (all, count) => {
        const ran = Array.from({ length: count }, (_, i) => suitesFor(`${i + 1}/${count}`, all)).flat()
        expect(ran.sort()).toEqual(Object.keys(all).sort())
      },
    ))
  })

  it('refuse a shard that names none, rather than running nothing', () => {
    for (const shard of ['', '0/3', '4/3', '3', '1/0', '1/3x']) expect(() => suitesFor(shard)).toThrow(/--shard/)
  })

  it('run the real list whole without a shard', () => {
    expect(suitesFor(undefined)).toEqual(Object.keys(suites))
  })
})
