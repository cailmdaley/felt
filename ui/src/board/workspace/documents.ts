import { extractEmbeds, fileKind } from '../attachments.js'
import { declaredTitle } from './DocumentTitles.js'

export type DocKey = string

type Provenance =
  | { kind: 'fiber' }
  | { kind: 'family' }
  | { kind: 'embed'; title?: string }
  | { kind: 'sent'; session?: string; time: number; worker?: string; caption?: string }
  | { kind: 'link'; title?: string }
  /** A page opened by its address before the channel's own reads list it. */
  | { kind: 'routed' }
  /** A constitution's change, baked by its owner each time the page opens; with two or more PRs it opens on their list. */
  | { kind: 'baked'; uid: string; prs: number[] }

export interface WorkspaceDocument {
  key: DocKey
  owner: string
  path: string
  name: string
  /** `fiber` is the fiber's own prose; `family` the board-drawn view of its threads. */
  kind: 'fiber' | 'family' | 'html' | 'pdf' | 'image' | 'audio' | 'video' | 'text' | 'other' | 'change'
  provenance: Provenance[]
  /** Owner-daemon file modification time; absent when unknown. */
  modifiedAt?: string
}

export interface Channel {
  uid: string
  owner: string
  name: string
  documents: WorkspaceDocument[]
  labels: string[]
  /** The source body, including embed directives. Fiber prose removes directives when rendering. */
  body: string
  outcome?: string
}

export interface ChannelInput {
  uid: string
  owner: string
  name: string
  path: string
  fiberDir: string
  body: string
  outcome?: string
  /** True when the fiber carries a `shuttle:` block. */
  isConstitution?: boolean
  /** The fiber belongs to a family of threads, whose view leads its run of pages. */
  family?: boolean
  /** The constitution has a project, whose change its Change page bakes. */
  change?: boolean
  /** The GitHub PRs its Change page follows, in the order named. */
  changePRs?: number[]
  /** The fiber's genuine owner-daemon modification time, never its creation time. */
  modifiedAt?: string
  embeds?: { path: string; title?: string }[]
  sent?: { path: string; owner?: string; session?: string; time: number; worker?: string; caption?: string }[]
  links?: { path: string; owner?: string; title?: string }[]
  /** Pages opened by address that no read has listed yet. */
  routed?: { path: string; owner?: string }[]
  previous?: Channel
  /** Owner-routed file mtimes indexed by normalized document identity. */
  fileModifiedAt?: ReadonlyMap<DocKey, string>
}

export interface ParsedDocKey {
  owner: string
  path: string
}

/** Lexical POSIX normalization; no filesystem, URL decoding or cwd dependency. */
export function normalizeAbsolutePath(path: string, base = '/'): string {
  const absolute = path.startsWith('/') ? path : `${normalizeAbsolutePath(base)}/${path}`
  const parts: string[] = []
  for (const part of absolute.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return `/${parts.join('/')}`
}

/** One of the board's own pages, by its address from the root. The document bridge serializes it into each document's runtime. */
export const isPageHref = (href: string): boolean => /^\/(?:thread|desk|map|channels|decide)(?:[?#]|$)/.test(href)

/** An href with a scheme or a host, or one of the board's pages: the browser's to open, not a file's. */
export const isExternalHref = (href: string): boolean => isPageHref(href) || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)

/**
 * The file a link in the document at `source` names: an
 * `/api/v1/file?path=…&origin=…` address names one outright, owned by its
 * origin, and any other href that is not external resolves against the
 * document's directory. Undefined for an external href and for one no file
 * path comes from, such as a malformed escape.
 */
export function linkedFile(source: ParsedDocKey, href: string, base: string): (ParsedDocKey & { hash: string }) | undefined {
  let path: string, owner = source.owner, url: URL
  try {
    url = new URL(href, base)
    if (url.pathname === '/api/v1/file' && url.searchParams.has('path')) {
      path = url.searchParams.get('path')!
      owner = url.searchParams.get('origin') || owner
    } else {
      if (isExternalHref(href)) return undefined
      path = decodeURIComponent(href.split(/[?#]/)[0])
    }
  } catch { return undefined }
  if (!path || path.includes('\0') || path.includes('\\')) return undefined
  return { owner, path: normalizeAbsolutePath(path, source.path.slice(0, source.path.lastIndexOf('/'))), hash: url.hash }
}

/** A fiber's companion pages, in order of precedence. */
export const COMPANION_NAMES = ['tapestry.html', 'artifact.html', 'report.html'] as const

/** Choose the fiber's own companion before the newest receipt. Candidates are newest first. */
export function leadReceipt<T>(receipts: readonly T[], fiberDir: string | undefined, path: (receipt: T) => string, own: (receipt: T) => boolean = () => true): T | undefined {
  if (fiberDir !== undefined) {
    for (const name of COMPANION_NAMES) {
      const target = normalizeAbsolutePath(name, fiberDir)
      const match = receipts.find(receipt => own(receipt) && normalizeAbsolutePath(path(receipt), fiberDir) === target)
      if (match) return match
    }
  }
  return receipts[0]
}

function resolveOwner(owner: string | undefined, fiberOwner: string): string {
  return !owner || owner === 'local' ? fiberOwner : owner
}

/** A file identity is its byte-owning host and its normalized absolute path. */
export function docKey(owner: string, path: string, fiberOwner: string, base?: string): DocKey {
  return `${resolveOwner(owner, fiberOwner)}:${normalizeAbsolutePath(path, base)}`
}

/** Decode a file key, excluding the distinct `fiber:<owner>:<uid>` namespace. */
export function parseDocKey(key: DocKey): ParsedDocKey | null {
  const separator = key.indexOf(':/')
  if (separator <= 0) return null
  const owner = key.slice(0, separator)
  const path = key.slice(separator + 1)
  if (!owner || normalizeAbsolutePath(path) !== path) return null
  return { owner, path }
}

export function fiberKey(owner: string, uid: string): DocKey {
  return `fiber:${owner}:${uid}`
}
export function familyKey(owner: string, uid: string): DocKey {
  return `family:${owner}:${uid}`
}
export function changeKey(owner: string, uid: string): DocKey {
  return `change:${owner}:${uid}`
}
/** A constitution's Change page: no file until its owner bakes one on open. */
export const bakeOf = (doc: Pick<WorkspaceDocument, 'provenance'>): { uid: string; prs: number[] } | undefined => {
  const baked = doc.provenance.find(p => p.kind === 'baked')
  return baked?.kind === 'baked' ? { uid: baked.uid, prs: baked.prs } : undefined
}
export const isBaked = (doc: Pick<WorkspaceDocument, 'provenance'>): boolean => bakeOf(doc) !== undefined
/** A page the board draws itself, with no file behind it. */
export const isDrawn = (doc: Pick<WorkspaceDocument, 'kind'>): boolean => doc.kind === 'fiber' || doc.kind === 'family'

/** Each kind of page's mark, shared by thumbnails and the reader's tabs. */
export const KIND_GLYPH: Record<WorkspaceDocument['kind'], string> = { fiber: '§', family: '⋔', html: '▣', image: '▨', pdf: '▧', text: '≡', audio: '♪', video: '▹', other: '□', change: '±' }

/** Reuse the extension vocabulary that drives FileViewerPanel. */
export function documentKind(path: string): Exclude<WorkspaceDocument['kind'], 'family'> {
  if (/\.change\.json$/i.test(path)) return 'change'
  const kind = fileKind(path)
  if (kind === 'markdown' || kind === 'text') return 'text'
  return kind
}

function provenanceKey(p: Provenance): string {
  switch (p.kind) {
    case 'fiber': case 'family': return p.kind
    case 'embed': case 'link': return JSON.stringify([p.kind, p.title ?? ''])
    case 'routed': case 'baked': return p.kind
    case 'sent': return JSON.stringify([p.kind, p.session ?? '', p.time, p.worker ?? ''])
  }
}

function receiptOrder(a: Provenance, b: Provenance): number {
  if (a.kind !== 'sent' || b.kind !== 'sent') return 0
  const at = Number.isFinite(a.time) ? a.time : Infinity
  const bt = Number.isFinite(b.time) ? b.time : Infinity
  return at - bt || (provenanceKey(a) < provenanceKey(b) ? -1 : provenanceKey(a) > provenanceKey(b) ? 1 : 0)
}

function sentProvenance(document: WorkspaceDocument, previous?: WorkspaceDocument): Provenance[] {
  const receipts = new Map<string, Provenance>()
  for (const source of [document, previous]) {
    for (const item of source?.provenance ?? []) {
      if (item.kind === 'sent') receipts.set(provenanceKey(item), { ...item })
    }
  }
  return [...receipts.values()].sort(receiptOrder)
}

/** Latest known receipt or owner-file activity; unknown dates sort last. */
export function documentActivity(document: WorkspaceDocument): number | undefined {
  const times = document.provenance.flatMap(p => p.kind === 'sent' && Number.isFinite(p.time) ? [p.time] : [])
  const modified = document.modifiedAt ? Date.parse(document.modifiedAt) : NaN
  if (Number.isFinite(modified)) times.push(modified)
  return times.length ? Math.max(...times) : undefined
}

/** The latest receipt's time; undefined when no receipt carries a valid time. */
export function lastSent(document: WorkspaceDocument): number | undefined {
  const times = document.provenance.flatMap(p => p.kind === 'sent' && Number.isFinite(p.time) ? [p.time] : [])
  return times.length ? Math.max(...times) : undefined
}

/** Receipt-backed files, newest first. */
export function sentDocuments(channel: Channel): WorkspaceDocument[] {
  return channel.documents.filter(doc => doc.provenance.some(p => p.kind === 'sent'))
    .sort((a, b) => (lastSent(b) ?? 0) - (lastSent(a) ?? 0) || a.key.localeCompare(b.key))
}

/** Why it was last sent, from its latest receipt that said. */
export function sentCaption(document: WorkspaceDocument): string | undefined {
  for (const p of [...document.provenance].reverse()) if (p.kind === 'sent' && p.caption) return p.caption
  return undefined
}

/** True when the body declares the document, as an embed or a link. */
function isDeclared(document: WorkspaceDocument): boolean {
  return document.provenance.some(p => p.kind === 'embed' || p.kind === 'link')
}

function isReport(document: WorkspaceDocument): boolean {
  return COMPANION_NAMES.some(name => name === document.name.toLowerCase())
}

/** True when the document runs left of the fiber page: the body declares it. */
function runsLeft(document: WorkspaceDocument): boolean {
  return isDeclared(document)
}

/**
 * Each side's order outward from the fiber page. On the left, a declared
 * report comes first, then the other declarations in body order; on the
 * right, documents run by their latest receipt, newest first, then sends
 * whose time is unknown, so a re-send moves its document beside the fiber
 * page. Identity breaks every tie. `declared` maps a document to its position
 * among the body's declarations.
 */
export function compareDocuments(declared: ReadonlyMap<DocKey, number> = new Map()) {
  const rank = (doc: WorkspaceDocument): [number, number] => {
    if (runsLeft(doc)) return [0, isReport(doc) ? -1 : declared.get(doc.key) ?? Infinity]
    const sent = lastSent(doc)
    if (sent !== undefined) return [1, -sent]
    return doc.provenance.some(p => p.kind === 'sent') ? [2, 0] : [3, 0]
  }
  return (a: WorkspaceDocument, b: WorkspaceDocument): number => {
    const [ag, av] = rank(a), [bg, bv] = rank(b)
    return ag - bg || (av === bv ? 0 : av < bv ? -1 : 1) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  }
}

/**
 * A channel's run of pages with the fiber page at its centre: declared
 * documents to its left, sent and routed ones to its right, each
 * side ordered outward from it by `compareDocuments`.
 */
function arrangeDocuments(prose: WorkspaceDocument, others: Iterable<WorkspaceDocument>, declared: ReadonlyMap<DocKey, number> = new Map()): WorkspaceDocument[] {
  const outward = [...others].sort(compareDocuments(declared))
  return [...outward.filter(runsLeft).reverse(), prose, ...outward.filter(d => !runsLeft(d))]
}

/** The fiber's own page in a channel's run. */
export function proseDocument(channel: Channel): WorkspaceDocument | undefined {
  return channel.documents.find(d => d.kind === 'fiber')
}

/** The channel's own companion or newest sent document. */
export function channelLead(channel: Channel): WorkspaceDocument | undefined {
  const prose = proseDocument(channel)
  const dir = prose?.path.slice(0, prose.path.lastIndexOf('/')) || '/'
  const files = channel.documents.filter(d => !isDrawn(d))
  const sent = files.filter(d => lastSent(d) !== undefined).sort((a, b) => (lastSent(b) ?? 0) - (lastSent(a) ?? 0))
  const companions = files.filter(d => d.owner === channel.owner && isReport(d) && normalizeAbsolutePath(d.path.slice(0, d.path.lastIndexOf('/')) || '/') === normalizeAbsolutePath(dir))
  return leadReceipt([...sent, ...companions.filter(d => !sent.includes(d))], dir, d => d.path, d => d.owner === channel.owner)
}

/** Build one owner-aware row, retaining receipt history without mutating inputs. */
export function buildChannel(input: ChannelInput): Channel {
  const extracted = extractEmbeds(input.body)
  const documents = new Map<DocKey, WorkspaceDocument>()
  const prose: WorkspaceDocument = {
    key: fiberKey(input.owner, input.uid), owner: input.owner,
    path: normalizeAbsolutePath(input.path, input.fiberDir), name: input.name,
    kind: 'fiber', provenance: [{ kind: 'fiber' }],
    ...(input.modifiedAt !== undefined ? { modifiedAt: input.modifiedAt } : {}),
  }
  documents.set(prose.key, prose)

  const add = (path: string, owner: string | undefined, provenance: Provenance): void => {
    const absolute = normalizeAbsolutePath(path, input.fiberDir)
    const resolvedOwner = resolveOwner(owner, input.owner)
    const key = docKey(resolvedOwner, absolute, input.owner)
    let document = documents.get(key)
    if (!document) {
      const name = absolute.split('/').pop() || absolute
      document = {
        key, owner: resolvedOwner, path: absolute, name,
        kind: documentKind(absolute), provenance: [], modifiedAt: input.fileModifiedAt?.get(key),
      }
      documents.set(key, document)
    }
    if (!document.provenance.some((item) => provenanceKey(item) === provenanceKey(provenance))) {
      document.provenance.push({ ...provenance })
    }
  }

  // Declarations keep their body order: embeds, then links.
  const declared = new Map<DocKey, number>()
  const declare = (path: string, owner: string | undefined): void => {
    const key = docKey(resolveOwner(owner, input.owner), normalizeAbsolutePath(path, input.fiberDir), input.owner)
    if (!declared.has(key)) declared.set(key, declared.size)
  }
  for (const embed of input.embeds ?? extracted.attachments) {
    declare(embed.path, input.owner)
    add(embed.path, input.owner, { kind: 'embed', ...(embed.title ? { title: embed.title } : {}) })
  }

  // Sort receipts chronologically within each document's provenance.
  const sent = [...(input.sent ?? [])].sort((a, b) => {
    const at = Number.isFinite(a.time) ? a.time : Infinity
    const bt = Number.isFinite(b.time) ? b.time : Infinity
    const ak = docKey(a.owner ?? '', a.path, input.owner, input.fiberDir)
    const bk = docKey(b.owner ?? '', b.path, input.owner, input.fiberDir)
    return at - bt || (ak < bk ? -1 : ak > bk ? 1 : 0)
  })
  for (const receipt of sent) {
    add(receipt.path, receipt.owner, {
      kind: 'sent', time: receipt.time,
      ...(receipt.session ? { session: receipt.session } : {}),
      ...(receipt.worker ? { worker: receipt.worker } : {}),
      ...(receipt.caption ? { caption: receipt.caption } : {}),
    })
  }
  for (const link of input.links ?? []) {
    declare(link.path, link.owner)
    add(link.path, link.owner, { kind: 'link', ...(link.title ? { title: link.title } : {}) })
  }
  for (const page of input.routed ?? []) add(page.path, page.owner, { kind: 'routed' })

  const previous = input.previous?.uid === input.uid && input.previous.owner === input.owner
    ? input.previous : undefined
  for (const document of documents.values()) {
    if (document.kind === 'fiber') continue
    const old = previous?.documents.find((candidate) => candidate.key === document.key)
    if (!old) continue
    const currentNonReceipts = document.provenance.filter((item) => item.kind !== 'sent')
    document.provenance = [
      ...currentNonReceipts.filter((item) => item.kind === 'embed'),
      ...sentProvenance(document, old),
      ...currentNonReceipts.filter((item) => item.kind === 'link' || item.kind === 'routed'),
    ]
  }

  documents.delete(prose.key)
  const arranged = arrangeDocuments(prose, documents.values(), declared)
  // The Change page sits right of the fiber page; its path is the fiber's, which places its story's links and its review.
  const change: WorkspaceDocument = { key: changeKey(input.owner, input.uid), owner: input.owner, path: prose.path, name: 'Change', kind: 'change', provenance: [{ kind: 'baked', uid: input.uid, prs: input.changePRs ?? [] }] }
  const pages = input.change ? arranged.flatMap(doc => doc === prose ? [prose, change] : [doc]) : arranged
  const run = input.family ? [{ key: familyKey(input.owner, input.uid), owner: input.owner, path: prose.path, name: 'Family', kind: 'family' as const, provenance: [{ kind: 'family' as const }] }, ...pages] : pages
  const channel: Channel = {
    uid: input.uid, owner: input.owner, name: input.name,
    documents: run, labels: documentLabels(run, input.isConstitution), body: input.body,
  }
  if (input.outcome !== undefined) channel.outcome = input.outcome
  return channel
}

/** A label's summary: its words, and the instants among them, which the label draws as the elements' time. */
export type Summary = Array<string | { at: number }>

/** The frame owns document naming and arrival metadata; renderers own content only. */
export function documentLabelMetadata(doc: WorkspaceDocument, label: string, channelOwner: string): { title: string; summary: Summary } {
  if (doc.kind === 'family') return { title: '', summary: [] }
  if (isBaked(doc)) return { title: label, summary: ['baked on open'] }
  if (doc.kind === 'fiber') {
    const time = doc.modifiedAt ? Date.parse(doc.modifiedAt) : NaN
    return { title: '', summary: Number.isFinite(time) ? ['Last changed ', { at: time }] : ['Last changed unknown'] }
  }
  const sent = doc.provenance.filter(p => p.kind === 'sent')
  const latest = sent.filter(p => Number.isFinite(p.time)).sort((a, b) => b.time - a.time)[0]
  const embed = doc.provenance.find(p => p.kind === 'embed')
  const linked = doc.provenance.some(p => p.kind === 'link')
  const summary: Summary = sent.length ? latest ? ['sent ', { at: latest.time }] : ['sent · time unknown'] : [embed ? 'embedded' : linked ? 'linked from body' : 'opened by address']
  if (sent.length > 1) summary.push(` · ${sent.length} receipts`)
  if (doc.owner !== channelOwner) summary.push(` · ${doc.owner}`)
  return { title: declaredTitle(doc.key)?.title ?? (embed?.kind === 'embed' && embed.title ? embed.title : label), summary }
}

export function defaultSelection(channel: Channel): DocKey {
  const reports = channel.documents.filter(isReport)
  const report = channelLead(channel)
    ?? reports.find(document => document.provenance.some(item => item.kind === 'embed'))
    ?? reports.find(document => !isDeclared(document)) ?? reports[0]
  const prose = channel.documents.find((document) => document.kind === 'fiber')
  const first = report ?? prose ?? channel.documents[0]
  if (!first) throw new Error('Cannot select a document from an empty constitution')
  return first.key
}

/**
 * Keep selection if it survives; otherwise walk the old run from it toward
 * the fiber page and take the first page that
 * survives, else the anchor.
 */
export function fallbackSelection(previousKeys: DocKey[], nextKeys: DocKey[], selected: DocKey): DocKey | undefined {
  if (!nextKeys.length) return undefined
  if (nextKeys.includes(selected)) return selected
  const survives = new Set(nextKeys)
  const isAnchor = (key: DocKey): boolean => key.startsWith('fiber:')
  const from = previousKeys.indexOf(selected)
  const anchor = previousKeys.findIndex(isAnchor)
  if (from >= 0 && anchor >= 0) {
    const step = anchor > from ? 1 : -1
    for (let i = from + step; i !== anchor + step; i += step) if (survives.has(previousKeys[i])) return previousKeys[i]
  }
  return nextKeys.find(isAnchor) ?? nextKeys[0]
}

/** Use the shortest unique path suffix, with report pages named for their folder. */
export function documentLabels(documents: WorkspaceDocument[], isConstitution = false): string[] {
  const candidates = documents.map((document) => {
    const labels: string[] = []
    const add = (label: string): void => { if (label && !labels.includes(label)) labels.push(label) }
    if (document.kind === 'family') return ['Family']
    if (isBaked(document)) return ['Change']
    if (document.kind === 'fiber') {
      add(isConstitution ? 'Constitution' : 'Note')
      return labels
    }

    add(declaredTitle(document.key)?.title ?? '')
    const title = document.provenance.find(p => p.kind === 'embed' && p.title)
    if (title?.kind === 'embed') add(title.title ?? '')
    const parts = document.path.split('/').filter(Boolean)
    const reportPage = /^(?:report|index)\.html$/i.test(document.name)
    if (reportPage) {
      const folders = parts.slice(0, -1)
      for (let depth = 1; depth <= folders.length; depth++) {
        const first = folders.length - depth
        if (first > 0 && folders[first].length <= 2) continue
        add(folders.slice(first).join('/'))
      }
      if (!folders.length) add(document.name)
      for (let depth = 2; depth <= parts.length; depth++) {
        const first = parts.length - depth
        if (first > 0 && parts[first].length <= 2) continue
        add(parts.slice(first).join('/'))
      }
    } else {
      add(document.name)
      for (let depth = 2; depth <= parts.length; depth++) {
        const first = parts.length - depth
        if (first > 0 && parts[first].length <= 2) continue
        add(parts.slice(first).join('/'))
      }
    }
    if (!labels.length) add(document.name)
    return labels
  })

  const positions = documents.map(() => 0)
  const ownerQualified = documents.map(() => false)
  const fallback = documents.map(() => false)
  const labelAt = (index: number): string => {
    const document = documents[index]
    if (document.kind === 'family') return 'Family'
    if (isBaked(document)) return 'Change'
    if (fallback[index]) return document.kind === 'fiber'
      ? `${document.owner}:${isConstitution ? 'Constitution' : 'Note'}`
      : `${document.owner}:${document.path}`
    const label = candidates[index][positions[index]]
    return ownerQualified[index] ? `${document.owner}:${label}` : label
  }

  let changed = true
  while (changed) {
    changed = false
    const groups = new Map<string, number[]>()
    for (let index = 0; index < documents.length; index++) {
      const label = labelAt(index)
      const group = groups.get(label) ?? []
      group.push(index)
      groups.set(label, group)
    }
    for (const group of groups.values()) {
      if (group.length < 2) continue
      const byPath = new Map<string, number[]>()
      for (const index of group) {
        const path = documents[index].path
        byPath.set(path, [...(byPath.get(path) ?? []), index])
      }
      const ownerTies = new Set<number>()
      for (const samePath of byPath.values()) {
        const owners = new Set(samePath.map((index) => documents[index].owner))
        const qualifiedLabels = new Set(samePath.map((index) => `${documents[index].owner}:${candidates[index][positions[index]]}`))
        if (samePath.length < 2 || owners.size !== samePath.length || qualifiedLabels.size !== samePath.length) continue
        for (const index of samePath) {
          if (!ownerQualified[index]) {
            ownerQualified[index] = true
            changed = true
          }
          ownerTies.add(index)
        }
      }
      for (const index of group) {
        if (ownerTies.has(index)) continue
        if (positions[index] + 1 < candidates[index].length) {
          positions[index]++
          changed = true
        } else if (!ownerQualified[index]) {
          ownerQualified[index] = true
          changed = true
        } else if (!fallback[index]) {
          fallback[index] = true
          changed = true
        }
      }
    }
  }

  const used = new Set<string>()
  return documents.map((document, index) => {
    let label = labelAt(index)
    let suffix = 2
    while (used.has(label)) label = `${document.owner}:${document.path} (${suffix++})`
    used.add(label)
    return label
  })
}
