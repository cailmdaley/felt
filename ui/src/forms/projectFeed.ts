import { parseCompositeFeed, type CompositeFeed } from '../board/KanbanComposite.js'
import { daemonFetch } from '../board/daemonApi.js'
import { deriveProjects, type ProjectModel } from './projectModel'

/** The host and project sets the forms pick from, and the tags in use. */
export interface LoadedFeed {
  model: ProjectModel
  tags: string[]
}

/**
 * Read the composite feed and the store registry, and derive the forms' hosts
 * and projects from them (see projectModel). Throws when the feed is out of
 * reach; the registry is optional. A page that holds the feed gives it as
 * `held`, and only the registry is read.
 */
export async function loadFeed(shuttleBase: string, held?: CompositeFeed): Promise<LoadedFeed> {
  const [feed, storesRes] = await Promise.all([
    held ?? readFeed(shuttleBase),
    daemonFetch(`${shuttleBase}/api/v1/felt-stores`).catch(() => null),
  ])
  const storesJson: unknown = storesRes?.ok ? await storesRes.json().catch(() => undefined) : undefined
  const tagSet = new Set<string>()
  for (const e of feed.entries) for (const t of e.fiber.tags ?? []) tagSet.add(t)
  return { model: deriveProjects(feed, storesJson), tags: [...tagSet].sort() }
}

async function readFeed(shuttleBase: string): Promise<CompositeFeed> {
  const res = await daemonFetch(`${shuttleBase}/api/v1/fibers/composite`)
  if (!res.ok) throw new Error(`composite ${res.status}`)
  return parseCompositeFeed(await res.json())
}
