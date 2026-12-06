import type { BatchGroup, BatchItem, BiomeId, GeometryKind, PickOwner, RenderTier } from './types.js'

/** A stage's batch items by batch key, each kind, role, glow and tier one group; custom colour rides per item. */
export class Batcher {
  batches = new Map<string, BatchGroup>()

  private readonly biomeOf: (continent: string) => BiomeId

  constructor(biomeOf: (continent: string) => BiomeId) {
    this.biomeOf = biomeOf
  }

  put = (
    kind: GeometryKind,
    role: string,
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    owner: PickOwner | null = null,
    rotation = 0,
    glow = 0,
    custom: string | null = null,
    tier: RenderTier = 'all',
  ): BatchItem => {
    const k = [kind, role, glow, tier].join('/')
    let group = this.batches.get(k)
    if (!group) {
      group = { kind, role, glow, custom: null, tier, items: [] }
      this.batches.set(k, group)
    }
    const biome = owner?.continent ? this.biomeOf(owner.continent) : null
    const item: BatchItem = custom
      ? { x, y, z, sx, sy, sz, owner, biome, rotation, custom }
      : { x, y, z, sx, sy, sz, owner, biome, rotation }
    group.items.push(item)
    return item
  }

  box = (
    role: string,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    owner: PickOwner | null = null,
    g = 0,
    rot = 0,
    tier: RenderTier = 'all',
  ): BatchItem => this.put('box', role, x, y, z, w, h, d, owner, rot, g, null, tier)

  cyl = (
    role: string,
    x: number,
    y: number,
    z: number,
    r: number,
    h: number,
    owner: PickOwner | null = null,
    g = 0,
    tier: RenderTier = 'all',
  ): BatchItem => this.put('cyl', role, x, y, z, r, h, r, owner, 0, g, null, tier)

  ao = (x: number, y: number, z: number, r = 1.2, tier: RenderTier = 'all'): BatchItem =>
    this.put('ao', 'ao', x, y + 0.003, z, r, 1, r, null, 0, 0, null, tier)

  /** The batches `draw` puts, kept aside from the stage's. */
  stamp(draw: () => void): Map<string, BatchGroup> {
    const stage = this.batches
    this.batches = new Map()
    draw()
    const stamped = this.batches
    this.batches = stage
    return stamped
  }

  /** Puts copies of a stamp's items into the stage's batches, so the stamp holds no mesh they are drawn in. */
  pour(stamp: Map<string, BatchGroup>): void {
    for (const [k, g] of stamp) {
      let group = this.batches.get(k)
      if (!group) this.batches.set(k, (group = { ...g, items: [] }))
      for (const item of g.items) group.items.push({ ...item })
    }
  }
}
