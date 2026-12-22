// The fixtures' terrain as the daemon sends it, and the names it leaves out
// (`Shuttle.MapTerrain.Wire` in daemon/lib/shuttle/map_terrain/wire.ex).

import type { NamesAnswer } from '../src/map/noteNames.js'
import { treeIds, type ClosedThread, type WireTerrain } from '../src/map/terrainWire.js'
import type { CityInput, TerrainBundle, TreeRow } from '../src/map/types.js'

export function wireTerrain(bundle: TerrainBundle): WireTerrain {
  const tree = bundle.tree ?? []
  const at = new Map(treeIds(tree).map((id, i) => [id, i]))
  return {
    ...bundle,
    cities: bundle.cities.map(c => (c.state === 'closed' && at.has(c.id) ? closed(c, at.get(c.id)!) : c)),
    ...(bundle.tree ? { tree: tree.map(([parent, segment, name, , ...rest]): TreeRow => [parent, segment, rest.length > 5 ? name : '', '', ...rest]) } : {}),
  }
}

/** The answer of `/api/v1/map/names`, or null for a place that is not there. */
export function namesUnder(bundle: TerrainBundle, under: string | null): NamesAnswer | null {
  const tree = bundle.tree ?? []
  const open = ([parent, segment, name, uid]: TreeRow): NamesAnswer['tree'][number] => [parent, segment, name, uid]
  if (under === null) return { tree: tree.map(open) }
  const from = treeIds(tree).indexOf(under)
  if (from < 0) return null
  const next = tree.findIndex((row, i) => i > from && row[0] < from)
  const [place, ...within] = tree.slice(from, next < 0 ? undefined : next).map(open)
  return { tree: [[-1, under, place[2], place[3]], ...within.map(([up, ...row]): NamesAnswer['tree'][number] => [up - from, ...row])] }
}

function closed(c: CityInput, at: number): ClosedThread {
  return {
    at,
    uid: c.uid,
    host: c.host,
    ...(c.kind && c.kind !== 'oneshot' ? { kind: c.kind } : {}),
    ...(c.tempered === false ? { tempered: false } : {}),
    ...(c.channel ? { channel: c.channel } : {}),
    ...(c.isOrchestrator ? { isOrchestrator: true } : {}),
    ...(c.hasTapestry ? { hasTapestry: true } : {}),
  }
}
