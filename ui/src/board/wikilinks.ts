/**
 * wikilinks — turning a fiber body's `[[…]]` references into openable cards.
 *
 * A fiber body cites its neighbours the way felt does, in double brackets:
 * `[[project/analysis/results]]`. Those citations were dead
 * text on the reading surface; here they become the reading surface's own
 * navigation — click one and the fiber it names opens as another card beside
 * this one, itself carrying live wikilinks, so a body's references are a path
 * you can walk rather than ids to copy out.
 *
 * Two halves, split so the string half stays pure:
 *
 *   `renderMarkdown` (utils.ts) emits every `[[…]]` as an INERT anchor — it has
 *   no fiber index and cannot know what resolves. `installWikilinks` runs over
 *   the rendered DOM once the index is in hand and decides: a target that names
 *   a real fiber becomes a live link, and one that names nothing is restored to
 *   the literal `[[…]]` text it was written as. So an unresolvable reference
 *   reads exactly as it always did, and no click ever opens a broken card.
 *
 * The index is `GET /api/v1/fibers?fields=index` (ids, slugs and names), fetched
 * once per daemon base and shared — the parent picker already pays for it.
 */

import { fetchFiberIndex, type FiberIndexEntry } from './fiberSearch.js'
import { inLane } from './requestLanes.js'

export type { FiberIndexEntry }

/** One in-flight/settled index fetch per daemon base, shared by every panel.
 *  A failed fetch is dropped so the next reader retries rather than inheriting
 *  a permanently empty index (which would make every wikilink inert). */
const indexCache = new Map<string, Promise<FiberIndexEntry[]>>()

export function fiberIndex(shuttleBase: string): Promise<FiberIndexEntry[]> {
  const hit = indexCache.get(shuttleBase)
  if (hit) return hit
  // Every fiber on the host, read in the slow lane: links decorate when it lands.
  const p = inLane('slow', () => fetchFiberIndex(shuttleBase)).catch((e: unknown) => {
    indexCache.delete(shuttleBase)
    throw e
  })
  indexCache.set(shuttleBase, p)
  return p
}

/**
 * What fiber does a wikilink's text name?
 *
 * Fiber bodies cite each other by slug, so an exact id is the first and by far
 * the commonest case. The rest is deliberately conservative — a wikilink is
 * prose, and guessing wrong sends the reader to the wrong fiber, which is worse
 * than leaving the text inert:
 *
 *   1. exact id, then case-insensitively;
 *   2. a UNIQUE trailing path segment match — `[[shear_2d]]` for
 *      `science/unions/shear_2d`, which is how a body refers to a sibling;
 *   3. a UNIQUE exact `name:` match, for a body that cites a fiber by title.
 *
 * Ambiguity resolves to nothing. Two fibers ending `…/triage` mean the writer
 * has to say which, and an inert `[[triage]]` says so honestly.
 *
 * `[[store:path]]` names one fiber in one store and is matched exactly. A bare
 * link is read in `from`, the store that holds the fiber citing it, before the
 * rest of the index. The answer is the fiber's id, or its uid when two stores
 * each hold a fiber at that id.
 */
export function resolveWikilink(target: string, index: FiberIndexEntry[], from?: string): string | null {
  const raw = target.trim().replace(/^\/+|\/+$/g, '')
  if (!raw) return null

  const qualified = /^([a-z][a-z0-9-]*):([^/].*)$/.exec(raw)
  const row = (qualified && index.find((r) => r.store === qualified[1] && r.id === qualified[2]))
    ?? (from ? bareMatch(raw, index.filter((r) => r.store === from)) : undefined)
    ?? bareMatch(raw, index)
  if (!row) return null
  return row.uid && index.some((r) => r !== row && r.id === row.id) ? row.uid : row.id
}

function bareMatch(raw: string, index: FiberIndexEntry[]): FiberIndexEntry | undefined {
  const exact = index.find((r) => r.id === raw)
  if (exact) return exact

  const lower = raw.toLowerCase()
  for (const matches of [
    (r: FiberIndexEntry) => r.id.toLowerCase() === lower,
    (r: FiberIndexEntry) => r.id.toLowerCase().endsWith('/' + lower),
    (r: FiberIndexEntry) => r.name.toLowerCase() === lower,
  ]) {
    const rows = index.filter(matches)
    if (rows.length === 1) return rows[0]
  }
  return undefined
}

/**
 * Resolve every `[[…]]` anchor rendered under `root`, in place.
 *
 * Resolvable → `.kbn-wikilink-live`, a fiber id on `data-fiber`, and a click
 * that hands the id to `onOpen`. Unresolvable → replaced by a text node
 * carrying the source text, so the paragraph reads as it did before wikilinks
 * existed. Idempotent: a second pass over the same DOM finds nothing to do.
 */
export async function installWikilinks(
  root: HTMLElement,
  opts: {
    shuttleBase: string
    onOpen: (fiberId: string) => void
    /** The uid of the fiber being read, whose store its bare links are read in. */
    citing?: string
    /** Resolve targets with this instead of the wikilink rules; null leaves one plain. */
    resolve?: (target: string, index: FiberIndexEntry[]) => string | null
    /** Guard against a panel that closed (or re-rendered) while we awaited. */
    stillCurrent?: () => boolean
  },
): Promise<void> {
  const links = Array.from(root.querySelectorAll<HTMLAnchorElement>('a.kbn-wikilink'))
  if (links.length === 0) return

  let index: FiberIndexEntry[]
  try {
    index = await fiberIndex(opts.shuttleBase)
  } catch {
    // No index, no resolution — leave every reference as literal text rather
    // than offering links that cannot be trusted to open anything.
    for (const a of links) if (!a.dataset.constitution) deaden(a)
    return
  }
  if (opts.stillCurrent && !opts.stillCurrent()) return

  const from = opts.citing ? index.find((r) => r.uid === opts.citing)?.store : undefined
  for (const a of links) {
    if (a.dataset.constitution) continue
    const target = a.dataset.fiber ?? ''
    const id = opts.resolve ? opts.resolve(target, index) : resolveWikilink(target, index, from)
    if (!id) {
      deaden(a)
      continue
    }
    a.dataset.fiber = id
    a.classList.add('kbn-wikilink-live')
    a.setAttribute('role', 'link')
    a.setAttribute('tabindex', '0')
    a.title = index.some((r) => r.uid === id) ? target : id
    a.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      opts.onOpen(id)
    })
    a.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      e.preventDefault()
      opts.onOpen(id)
    })
  }
}

/** Put a reference that names no fiber back the way it was written. */
function deaden(a: HTMLAnchorElement): void {
  const raw = a.dataset.wikilinkRaw ?? `[[${a.textContent ?? ''}]]`
  a.replaceWith(document.createTextNode(raw))
}
