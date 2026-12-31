// Walking the threads of one state: each step goes to the nearest one not yet
// visited, so a walk crosses the land instead of jumping about it. When all are
// visited the walk starts over.

import type { Ground } from '../camera.js'

export interface Stop {
  id: string
  at: Ground
}

export class Walk {
  private readonly visited = new Set<string>()
  private readonly trail: string[] = []

  /** The next stop from `from`; null when there is none. The selected thread counts as visited. */
  next(stops: readonly Stop[], from: Ground, selected: string | null = null): Stop | null {
    if (!stops.length) return null
    const here = new Set(stops.map(s => s.id))
    for (const id of this.visited) if (!here.has(id)) this.visited.delete(id)
    for (let i = this.trail.length - 1; i >= 0; i--) if (!here.has(this.trail[i])) this.trail.splice(i, 1)
    if (selected !== null && here.has(selected)) this.record(selected)
    let open = stops.filter(s => !this.visited.has(s.id))
    if (!open.length) {
      this.visited.clear()
      open = stops.length > 1 ? stops.filter(s => s.id !== selected) : [...stops]
    }
    const far = (s: Stop): number => Math.hypot(s.at.x - from.x, s.at.z - from.z)
    const stop = open.reduce((a, b) => (far(b) < far(a) || (far(b) === far(a) && b.id < a.id) ? b : a))
    this.record(stop.id)
    return stop
  }

  /** Step back to the previous stop in the walk, or the farthest remaining stop if at the start. */
  prev(stops: readonly Stop[], from: Ground, selected: string | null = null): Stop | null {
    if (!stops.length) return null
    const byId = new Map(stops.map(s => [s.id, s]))
    for (const id of this.visited) if (!byId.has(id)) this.visited.delete(id)
    for (let i = this.trail.length - 1; i >= 0; i--) if (!byId.has(this.trail[i])) this.trail.splice(i, 1)
    if (selected !== null && this.trail[this.trail.length - 1] === selected) this.trail.pop()
    const back = this.trail[this.trail.length - 1]
    if (back && back !== selected && byId.has(back)) return byId.get(back)!
    const pool = stops.length > 1 ? stops.filter(s => s.id !== selected) : [...stops]
    const far = (s: Stop): number => Math.hypot(s.at.x - from.x, s.at.z - from.z)
    const stop = pool.reduce((a, b) => (far(b) > far(a) || (far(b) === far(a) && b.id > a.id) ? b : a))
    this.record(stop.id)
    return stop
  }

  /** The walk went to `id` by another way: an edge marker. */
  visit(id: string): void {
    this.record(id)
  }

  /** How many of `stops` this walk has been to. */
  seen(stops: readonly Stop[]): number {
    return stops.filter(s => this.visited.has(s.id)).length
  }

  private record(id: string): void {
    this.visited.add(id)
    if (this.trail[this.trail.length - 1] !== id) this.trail.push(id)
  }
}
