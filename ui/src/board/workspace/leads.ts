import { head, RESOURCE_PRIORITY } from '../documentResources.js'
import type { MapFile } from '../family/model.js'
import type { KanbanCard } from '../KanbanTypes.js'
import { fileBytesUrl } from '../utils.js'
import { unseenSince } from './DocumentSeen.js'
import { COMPANION_NAMES, docKey } from './documents.js'

/**
 * The first companion page a fiber's directory holds, skipping past any
 * `listed` already names, which ends the search: undefined when it holds
 * none, null when its owner could not say. It asks no further once `gone`
 * (its reader was disposed), answering undefined.
 */
export async function companion(base: string, fiberDir: string, owner: string, listed: (path: string) => boolean = () => false, gone: () => boolean = () => false): Promise<{ path: string; name: string; modifiedAt?: string } | null | undefined> {
  let unknown = false
  for (const file of COMPANION_NAMES) {
    const path = `${fiberDir}/${file}`
    if (listed(path)) return undefined
    const result = await head(fileBytesUrl(base, path, owner), RESOURCE_PRIORITY.neighbour, { fresh: true })
    if (gone()) return undefined
    if (result?.exists) return { path, name: file[0].toUpperCase() + file.slice(1, -5), modifiedAt: result.modifiedAt ?? undefined }
    unknown ||= !result
  }
  return unknown ? null : undefined
}

/** Each constitution's tapestry or report, read once and again when its card's file changes or its owner could not say. */
export class Leads {
  private readonly reads = new Map<string, { stamp: string; read: Promise<MapFile | null | undefined> }>()
  private readonly base: string
  private readonly gone: () => boolean
  /** `gone` says its reader was disposed: no read then asks further. */
  constructor(base: string, gone: () => boolean = () => false) { this.base = base; this.gone = gone }

  of(card: KanbanCard): Promise<MapFile | null | undefined> {
    const key = `${card.originId}:${card.uid ?? card.id}`, known = this.reads.get(key)
    const stamp = `${card.modifiedAt ?? ''}\0${card.reportPath ?? ''}`
    if (known && known.stamp === stamp) return known.read
    const read = this.read(card)
    this.reads.set(key, { stamp, read })
    void read.then(found => { if (found === null && this.reads.get(key)?.read === read) this.reads.delete(key) })
    return read
  }

  private async read(card: KanbanCard): Promise<MapFile | null | undefined> {
    if (card.reportPath) {
      const file = card.reportPath.split('/').pop() ?? 'tapestry.html'
      const stem = file.replace(/\.html?$/i, '') || 'tapestry'
      const name = stem[0].toUpperCase() + stem.slice(1)
      const key = docKey(card.originId, card.reportPath, card.originId, card.fiberDir)
      const at = Date.parse(card.modifiedAt ?? '') || 0
      return { key, name, at, unread: at > 0 && unseenSince(key, at) }
    }
    if (!card.fiberDir) return undefined
    const found = await companion(this.base, card.fiberDir, card.originId, undefined, this.gone)
    if (!found) return found
    const key = docKey(card.originId, found.path, card.originId, card.fiberDir), at = Date.parse(found.modifiedAt ?? '') || 0
    return { key, name: found.name, at, unread: at > 0 && unseenSince(key, at) }
  }
}
