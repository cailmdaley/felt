// Walking the threads of one state: each step goes to the nearest one not yet
// visited, so a walk crosses the land instead of jumping about it. When all are
// visited the walk starts over.

import { K, type Ground } from '../camera.js'

export interface Stop {
  id: string
  at: Ground
}

export class Walk {
  private readonly visited = new Set<string>()

  /** The next stop from `from`; null when there is none. The selected thread counts as visited. */
  next(stops: readonly Stop[], from: Ground, selected: string | null = null): Stop | null {
    if (!stops.length) return null
    const here = new Set(stops.map(s => s.id))
    for (const id of this.visited) if (!here.has(id)) this.visited.delete(id)
    if (selected !== null && here.has(selected)) this.visited.add(selected)
    let open = stops.filter(s => !this.visited.has(s.id))
    if (!open.length) {
      this.visited.clear()
      open = stops.length > 1 ? stops.filter(s => s.id !== selected) : [...stops]
    }
    const far = (s: Stop): number => Math.hypot(s.at.x - from.x, (s.at.z - from.z) / K)
    const stop = open.reduce((a, b) => (far(b) < far(a) || (far(b) === far(a) && b.id < a.id) ? b : a))
    this.visited.add(stop.id)
    return stop
  }

  /** The walk went to `id` by another way: an edge marker. */
  visit(id: string): void {
    this.visited.add(id)
  }

  /** How many of `stops` this walk has been to. */
  seen(stops: readonly Stop[]): number {
    return stops.filter(s => this.visited.has(s.id)).length
  }
}
