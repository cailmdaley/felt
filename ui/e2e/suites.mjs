// Header, living-report and map-view journeys register with the workspace suite.
// The *-live probes require a running daemon and stay opt-in.

/** Every browser suite and its rough seconds on a CI runner, which only balance the shards. */
export const suites = {
  workspace: 185, changeSmoke: 5, consolePicker: 5, actionMenu: 9, modalOverlays: 9, threadPage: 4,
  deskPage: 7, channelsPage: 5, forms: 8, popovers: 8, channels: 37, railGesture: 58,
  fleetMapGestures: 125, fleetMapSelection: 60, fleetMapWork: 60, requestBudget: 4, performance: 10, voice: 14, drawnPage: 4,
}

/** The suites that `--shard=index/count` names, longest placed first on the lightest shard; all of them without a shard. */
export function suitesFor(shard, all = suites) {
  if (shard === undefined) return Object.keys(all)
  const [, index, count] = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard)?.map(Number) ?? []
  if (!index || index > count) throw new Error(`--shard wants index/count, such as 1/3; got ${shard}`)
  const shards = Array.from({ length: count }, () => ({ seconds: 0, names: [] }))
  for (const [name, seconds] of Object.entries(all).sort(([, a], [, b]) => b - a)) {
    const lightest = shards.reduce((a, b) => b.seconds < a.seconds ? b : a)
    lightest.names.push(name)
    lightest.seconds += seconds
  }
  return shards[index - 1].names
}
