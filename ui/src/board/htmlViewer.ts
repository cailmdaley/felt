/**
 * HTML iframe viewer for workspace pages — srcdoc asset-base rewriting,
 * single-frame holder handoff, embedded PDF/audio coordination, and viewport/weight helpers.
 */

import { remotePage, remotePageFrame } from '../sdk/remotePage.js'
import type { DecisionInput } from './decisions.js'
import { watchLiveFile, type LiveFileSubscription } from './LiveFileRefresh.js'
import { recallText } from './documentResources.js'
import type { ReferenceTarget } from './workspace/ChannelReferences.js'
import { DecisionTray } from './workspace/DecisionTray.js'
import { documentKind, linkedFile } from './workspace/documents.js'
import {
  carryReading,
  connectDocumentFrame,
  frameBridge,
  DOCUMENT_SANDBOX,
  withWorkspaceKeyBridge,
  type DocumentKey,
  type FrameBridge,
} from './workspace/DocumentBridge.js'
import type { SwipeSignal } from './workspace/PhoneGestures.js'
import { basename, escapeHtml, fileBytesUrl } from './utils.js'
import type { FileViewerOptions } from './FileViewerPanel.js'

export type EmbeddedMediaState = {
  active: boolean
  bridge: FrameBridge | null
  shown(active: boolean): void
}

export interface HtmlViewerHost {
  readonly embeddedMediaViewers: WeakMap<HTMLElement, EmbeddedMediaState>
  readonly embeddedPlayers: Set<EmbeddedMediaState>
  readonly players: Set<HTMLMediaElement>
  readonly liveViewSubscriptions: WeakMap<HTMLElement, LiveFileSubscription>
  readonly viewerDisposers: WeakMap<HTMLElement, () => void>
  pauseOtherPlayers(except?: EmbeddedMediaState): void
  loadingVeil(fullPath: string, options?: FileViewerOptions): HTMLElement
  showLoadError(veil: HTMLElement, wrap: HTMLElement, fullPath: string, error: unknown): void
}

/**
 * Each HTML document runs in one frame at a time. Its viewers, by its URL:
 * the one shown holds the frame, and a hidden one holds it only while no
 * other viewer does. A remote page runs only while shown, since the board
 * cannot reach into it to pause it.
 */
type DocumentHolder = { readonly active: boolean; readonly live: boolean; release(): void; restore(): void }
const documentHolders = new Map<string, Set<DocumentHolder>>()

export function buildHtmlViewer(
  shuttleBase: string,
  src: string,
  fullPath: string,
  originId: string,
  host: HtmlViewerHost,
  onFrameLoad?: (iframe: HTMLIFrameElement, refreshed: boolean) => void,
  options: FileViewerOptions = {},
): HTMLElement {
  const {
    embeddedMediaViewers,
    embeddedPlayers,
    players,
    liveViewSubscriptions,
    viewerDisposers,
    pauseOtherPlayers,
    loadingVeil,
    showLoadError,
  } = host
  const wrap = document.createElement('div')
  wrap.className = 'kbn-fileview-frame-wrap'
  const embedded: EmbeddedMediaState = { active: options.active !== false, bridge: null, shown: () => {} }
  embeddedMediaViewers.set(wrap, embedded)
  embeddedPlayers.add(embedded)
  const veil = loadingVeil(fullPath, options)
  const isReceived = fullPath.includes('/received-posts/')
  const decisionHost = options.decisions
  let currentBridge: FrameBridge | null = null
  const hydrateBridge = (bridge: FrameBridge | null): void => {
    if (!bridge || !decisionHost || isReceived) return
    const own = decisionHost.fiber
    const sorted = [...decisionHost.hydrated()].sort((a, b) => {
      const aOwn = !a.fiber || a.fiber === own ? 0 : 1
      const bOwn = !b.fiber || b.fiber === own ? 0 : 1
      return aOwn - bOwn
    })
    const items = sorted.slice(0, 200).map(item => {
      const clean: Record<string, unknown> = { id: item.id, choice: item.choice, kind: item.kind }
      if (item.label !== undefined) clean.label = item.label
      if (item.value !== undefined) clean.value = item.value
      if (item.note !== undefined) clean.note = item.note
      if (item.mode !== undefined) clean.mode = item.mode
      if (item.delivered !== undefined) clean.delivered = item.delivered
      if (item.at !== undefined) clean.at = item.at
      if (item.fiber !== undefined) clean.fiber = item.fiber
      return clean
    })
    bridge.command('decision:hydrate', { items, ownFiber: own })
  }
  const decisionTray = decisionHost
    ? new DecisionTray({
      fiber: decisionHost.fiber,
      label: decisionHost.label,
      readOnly: isReceived,
      onSubmit: async (groups, note) => {
        await decisionHost.submit(groups, note)
        hydrateBridge(currentBridge)
      },
      onClear: () => hydrateBridge(currentBridge),
      onChallenge: decisionHost.onChallenge,
    })
    : null
  const unsubDecisions = decisionHost?.subscribe?.(() => {
    if (!disposed) hydrateBridge(currentBridge)
  })
  const pdfLayer = document.createElement('div')
  pdfLayer.className = 'kbn-fileview-embedded-pdfs'
  pdfLayer.setAttribute('aria-label', 'Embedded PDFs')
  type EmbeddedPdf = { element: HTMLElement; controller: AbortController; dispose?: () => void; src: string }
  const pdfs = new Map<string, EmbeddedPdf>()
  const pdfWeights = new Map<string, number>()
  let htmlWeight = 1
  let publishedWeight = 0
  const publishWeight = (): void => {
    const weight = htmlWeight + [...pdfWeights.values()].reduce((sum, item) => sum + item, 0)
    if (weight === publishedWeight) return
    publishedWeight = weight
    options.onWeight?.(weight)
  }
  let disposed = false
  let failed = false
  let initialLoadHandled = false
  let generation = 0
  let stagingFrame: HTMLIFrameElement | null = null
  let stagingBridge: FrameBridge | null = null
  const byteWeights = new WeakMap<HTMLIFrameElement, number>()
  const frameWeights = new WeakMap<HTMLIFrameElement, number>()
  const audioTargets = new Map<string, { owner: string; path: string }>()
  let inlineAudio: HTMLAudioElement | null = null
  let inlineCandidate: string | null = null
  const publishInlinePlayback = (bridge: FrameBridge | null, candidates: string[]): void => {
    if (!bridge || !candidates.length) return
    const states = candidates.map(candidate => {
      const active = candidate === inlineCandidate && inlineAudio !== null
      const duration = active ? inlineAudio!.duration : 0
      return {
        candidate,
        playing: active && !inlineAudio!.paused && !inlineAudio!.ended,
        progress: active && Number.isFinite(duration) && duration > 0 ? inlineAudio!.currentTime / duration : 0,
      }
    })
    bridge.command('references:playback', { states })
  }
  const resolveInlineAudio = (candidates: string[], bridge: FrameBridge): ReferenceTarget[] => {
    audioTargets.clear()
    const targets: ReferenceTarget[] = []
    for (const candidate of candidates) {
      if (!candidate.includes('/')) continue
      const target = linkedFile({ owner: originId, path: fullPath }, candidate, window.location.href)
      if (!target || documentKind(target.path) !== 'audio') continue
      audioTargets.set(candidate, { owner: target.owner, path: target.path })
      targets.push({ candidate, title: basename(target.path), audio: true })
    }
    if (inlineCandidate && audioTargets.has(inlineCandidate)) {
      const current = inlineCandidate
      queueMicrotask(() => { if (!disposed && embedded.bridge === bridge) publishInlinePlayback(bridge, [current]) })
    }
    return targets
  }
  const handleInlineAudio = (type: 'select' | 'play' | 'pause', candidate: string): void => {
    const target = audioTargets.get(candidate)
    if (!target) return
    const same = inlineCandidate === candidate && inlineAudio !== null
    if (type === 'pause' || (type === 'select' && same && !inlineAudio!.paused)) {
      inlineAudio?.pause()
      publishInlinePlayback(embedded.bridge, [candidate])
      return
    }
    if (!inlineAudio) {
      inlineAudio = new Audio()
      inlineAudio.preload = 'metadata'
      players.add(inlineAudio)
      const sync = (): void => { if (!disposed && inlineCandidate) publishInlinePlayback(embedded.bridge, [inlineCandidate]) }
      for (const event of ['play', 'pause', 'ended', 'timeupdate', 'durationchange', 'loadedmetadata']) {
        inlineAudio.addEventListener(event, sync)
      }
    }
    const prev = inlineCandidate
    pauseOtherPlayers()
    if (!same) {
      inlineCandidate = candidate
      inlineAudio.src = fileBytesUrl(shuttleBase, target.path, target.owner)
    }
    void inlineAudio.play().catch(() => { if (!disposed && inlineCandidate) publishInlinePlayback(embedded.bridge, [inlineCandidate]) })
    publishInlinePlayback(embedded.bridge, prev && prev !== candidate ? [prev, candidate] : [candidate])
  }
  const createFrame = (ready: (frame: HTMLIFrameElement, bridge: FrameBridge) => void): HTMLIFrameElement => {
    const frame = document.createElement('iframe')
    frame.className = 'kbn-fileview-frame'
    frame.title = basename(fullPath)
    frame.setAttribute('sandbox', DOCUMENT_SANDBOX)
    frame.allowFullscreen = true
    let announced = false
    let charged = 0
    let resolved = new Set<string>()
    const charge = (media = false): void => {
      const weight = Math.max(charged, byteWeights.get(frame) ?? 1, media ? 2 : 1)
      if (weight <= charged) return
      charged = weight
      frameWeights.set(frame, charged)
      if (frame === iframe) { htmlWeight = weight; publishWeight() }
    }
    // A file another person's post carried (`received-posts` under the host's data directory).
    if (fullPath.includes('/received-posts/')) frame.dataset.received = ''
    const bridge = connectDocumentFrame(frame, message => {
      if (disposed) return
      if (message.type === 'pdf:layout' && frame === iframe) {
        const entries = message.payload.items as { id: string; src: string; x: number; y: number; width: number; height: number }[]
        const live = new Set(entries.map(item => item.id))
        for (const [id, pdf] of pdfs) if (!live.has(id)) {
          pdf.controller.abort(); pdf.dispose?.(); pdf.element.remove(); pdfs.delete(id)
          pdfWeights.delete(id)
        }
        publishWeight()
        const frameBox = frame.getBoundingClientRect(), layerBox = pdfLayer.getBoundingClientRect()
        const scaleX = frameBox.width / Math.max(1, frame.clientWidth), scaleY = frameBox.height / Math.max(1, frame.clientHeight)
        for (const entry of entries) {
          let pdf = pdfs.get(entry.id)
          const bytesUrl = embeddedPdfBytesUrl(shuttleBase, src, originId, entry.src)
          if (!bytesUrl) continue
          if (pdf && pdf.src !== bytesUrl) {
            pdf.controller.abort(); pdf.dispose?.(); pdf.element.remove(); pdfs.delete(entry.id); pdf = undefined
            pdfWeights.delete(entry.id)
            publishWeight()
          }
          if (!pdf) {
            const pdfId = entry.id
            const element = document.createElement('div')
            element.className = 'kbn-fileview-embedded-pdf'
            const controller = new AbortController()
            pdf = { element, controller, src: bytesUrl }
            pdfs.set(entry.id, pdf)
            pdfLayer.append(element)
            void fetch(bytesUrl, { cache: 'no-cache', signal: controller.signal }).then(async response => {
              if (!response.ok) throw new Error(response.status === 404 ? '404 Not Found' : `${response.status} ${response.statusText}`)
              const bytes = await response.arrayBuffer()
              if (controller.signal.aborted || disposed) return
              if (bytes.byteLength < 5 || String.fromCharCode(...new Uint8Array(bytes, 0, 5)) !== '%PDF-') throw new Error('response is not a PDF')
              pdfWeights.set(pdfId, bytes.byteLength > 2 * 1024 * 1024 ? 2 : 1)
              publishWeight()
              const { mountPdfViewer } = await import('./pdfViewer')
              if (controller.signal.aborted || disposed) return
              const mounted = mountPdfViewer(element, bytes, () => {}, error => {
                if (!controller.signal.aborted) element.textContent = `Could not render embedded PDF: ${error}`
              })
              pdf!.dispose = mounted.dispose
              await mounted.ready
            }).catch(error => {
              if (!controller.signal.aborted && !disposed) element.textContent = `Could not load embedded PDF: ${error instanceof Error ? error.message : 'request failed'}`
            })
          }
          const left = frameBox.left - layerBox.left + entry.x * scaleX + pdfLayer.scrollLeft
          const top = frameBox.top - layerBox.top + entry.y * scaleY + pdfLayer.scrollTop
          Object.assign(pdf.element.style, { left: `${left}px`, top: `${top}px`, width: `${entry.width * scaleX}px`, height: `${entry.height * scaleY}px` })
        }
      } else if (message.type === 'height' && options.fit && frame === iframe) {
        fit(message.payload.height as number)
        // The page grown or shrunk to its rewrite's height: its reader returns beside their passage, unless they have scrolled since.
        if (carried && carried.scroller.scrollTop === carried.at) carried.scroller.scrollTop = carried.top
        carried = null
      } else if (message.type === 'reveal' && options.fit && frame === iframe) {
        // The board's own scroller carries a fitted page: bring the fragment's
        // offset to its top, as the page would have scrolled itself.
        const mark = document.createElement('div')
        // The margin keeps the passage clear of a bar pinned over the top of the scroll.
        mark.style.cssText = `position:absolute;left:0;top:${message.payload.top as number}px;width:1px;height:1px;pointer-events:none;scroll-margin-top:48px`
        wrap.append(mark)
        mark.scrollIntoView({ block: 'start' })
        mark.remove()
      } else if (message.type === 'ready') {
        if (announced) return
        announced = true
        charge(message.payload.media === true)
        ready(frame, bridge)
      } else if (message.type === 'references' && embedded.bridge === bridge) {
        // The frame bridge validates the bounded candidate batch before dispatch.
        const candidates = message.payload.candidates as string[]
        const targets = options.resolveReferences
          ? options.resolveReferences(candidates)
          : !options.onReferenceIntent
            ? resolveInlineAudio(candidates, bridge)
            : []
        resolved = new Set(targets.map(target => target.candidate))
        bridge.command('references:resolved', { targets })
      } else if (['select', 'play', 'pause'].includes(message.type) && embedded.bridge === bridge && embedded.active) {
        const candidate = message.payload.candidate
        if (typeof candidate !== 'string' || !resolved.has(candidate)) return
        if (options.onReferenceIntent) options.onReferenceIntent(message.type as 'select' | 'play' | 'pause', candidate)
        else if (!options.resolveReferences) handleInlineAudio(message.type as 'select' | 'play' | 'pause', candidate)
      } else if (message.type === 'navigate' && embedded.bridge === bridge && embedded.active) {
        options.onNavigate?.(message.payload.href as string)
      } else if (message.type === 'key' && embedded.bridge === bridge && embedded.active && typeof message.payload.key === 'string') {
        options.onDocumentKey?.(message.payload as unknown as DocumentKey)
      } else if (message.type === 'swipe' && embedded.bridge === bridge && embedded.active) {
        options.onDocumentSwipe?.(message.payload as unknown as SwipeSignal)
      } else if (message.type === 'media') {
        charge(true)
        if (embedded.bridge !== bridge || !embedded.active) bridge.command('pause')
        else pauseOtherPlayers(embedded)
      } else if (message.type === 'decision:set' && embedded.bridge === bridge && embedded.active) {
        decisionTray?.stage(message.payload as unknown as DecisionInput)
      } else if (message.type === 'decision:clear' && embedded.bridge === bridge && embedded.active) {
        decisionTray?.unstage(String(message.payload.id), typeof message.payload.fiber === 'string' ? message.payload.fiber : undefined)
      } else if (message.type === 'decision:submit' && embedded.bridge === bridge && embedded.active) {
        decisionTray?.focusSend(typeof message.payload.note === 'string' ? message.payload.note : undefined)
      }
    })
    return frame
  }
  // A page whose height follows its frame's (a script sizing itself by the window)
  // grows by the same step on every report; it keeps the height it had.
  let fitted = 0, step = 0, coupled = false
  /** Where a fitted page's scroller stands after a rewrite, once the rewrite has its height. */
  let carried: { scroller: HTMLElement; top: number; at: number } | null = null
  const fit = (height: number): void => {
    if (coupled) return
    // A viewport-sized page (e.g. a 16:9 deck with height: 100%) fills the wrap's CSS min-height;
    // leaving style.height unset lets CSS keep tracking width changes cleanly in both directions.
    if (!wrap.style.height && height <= Math.ceil(wrap.getBoundingClientRect().height)) return
    if (height > fitted && fitted && height - fitted === step) { coupled = true; return }
    step = height - fitted
    fitted = height
    wrap.style.height = `${height}px`
  }
  /** The first page a served frame shows, ready: the veil lifts and the host binds to it. */
  const firstReady = (frame: HTMLIFrameElement, bridge: FrameBridge): void => {
    if (initialLoadHandled || iframe !== frame) return
    initialLoadHandled = true
    embedded.bridge = bridge
    if (options.fit) bridge.command('fit')
    bridge.command('active', { active: embedded.active })
    bridge.command('pdf:scan')
    hydrateBridge(bridge)
    failed = false
    veil.remove()
    onFrameLoad?.(frame, false)
    options.onState?.({ status: 'ready' })
  }
  /** The served frame on show and its bridge, from the first page it shows until it is dropped. */
  let iframe: HTMLIFrameElement | null = null
  wrap.append(pdfLayer, veil, ...decisionTray ? [decisionTray.el] : [])
  /** A page declared remote, framed as itself in the served frame's place. */
  let remote: { url: string; frame: HTMLIFrameElement } | null = null
  /** A declared page that landed on the board's own origin: the served file shows instead. */
  let refused: string | null = null
  /** The page as last read, shown again when this viewer takes the document back. */
  let latest: string | null = null
  const holders = documentHolders.get(src) ?? documentHolders.set(src, new Set()).get(src)!
  const holder: DocumentHolder = {
    get active() { return embedded.active },
    get live() { return !!remote || !!iframe },
    release: () => { dropServed(); remote?.frame.remove(); remote = null },
    restore: () => { if (latest !== null) show(latest) },
  }
  holders.add(holder)
  /** A viewer of the document still shown that another took it from. */
  const heir = (): DocumentHolder | undefined => [...holders].find(other => other !== holder && other.active && !other.live)
  embedded.shown = active => {
    if (active) { if (!holder.live) holder.restore(); return }
    inlineAudio?.pause()
    if (!holder.live) return
    // Hidden, it gives the document back to a viewer still shown, and keeps no remote page.
    const next = heir()
    if (next || remote) holder.release()
    next?.restore()
  }
  /** The served frame, whatever was staged for it and the height it was fitted to leave. */
  const dropServed = (): void => {
    generation++
    stagingBridge?.dispose()
    stagingFrame?.remove()
    stagingFrame = null
    stagingBridge = null
    for (const pdf of pdfs.values()) { pdf.controller.abort(); pdf.dispose?.(); pdf.element.remove() }
    pdfs.clear()
    pdfWeights.clear()
    currentBridge?.command('pause')
    currentBridge?.dispose()
    iframe?.remove()
    iframe = null
    currentBridge = null
    embedded.bridge = null
    initialLoadHandled = false
    wrap.style.height = ''
    fitted = 0; step = 0; coupled = false
  }
  const showRemote = (url: string): void => {
    if (remote?.url === url) return
    dropServed()
    remote?.frame.remove()
    const frame = remotePageFrame(url, basename(fullPath), () => {
      if (disposed || remote?.frame !== frame || latest === null) return
      refused = url
      show(latest)
    })
    frame.className = 'kbn-fileview-frame'
    remote = { url, frame }
    frame.addEventListener('load', () => {
      if (disposed || remote?.frame !== frame) return
      initialLoadHandled = true
      failed = false
      veil.remove()
      onFrameLoad?.(frame, false)
      options.onState?.({ status: 'ready' })
    }, { once: true })
    wrap.prepend(frame)
  }

  const show = (html: string): void => {
    options.onThumbnailSource?.(html, recallText(src)?.etag)
    veil.classList.remove('kbn-fileview-loading-error')
    latest = html
    const declared = remotePage(html, [location.href, src])
    const url = declared === refused ? null : declared
    // Hidden, it waits while another viewer runs the document, and runs no remote page.
    if (!embedded.active && (url || [...holders].some(other => other !== holder && other.live))) { holder.release(); return }
    for (const other of holders) if (other !== holder) other.release()
    if (url) { showRemote(url); return }
    if (remote) { remote.frame.remove(); remote = null; initialLoadHandled = false }
    const withBase = htmlWithBase(html, src)
    const srcdoc = options.transformHtml?.(withBase) ?? withWorkspaceKeyBridge(options.fit ? pinViewportUnits(withBase, window.innerHeight) : withBase)
    const weight = pageWeight(html)
    if (!iframe) {
      iframe = createFrame(firstReady)
      currentBridge = frameBridge(iframe)!
      byteWeights.set(iframe, weight)
      wrap.prepend(iframe)
      iframe.srcdoc = srcdoc
      return
    }

    stagingBridge?.dispose()
    stagingFrame?.remove()
    // The page on show measures where its passages stand, for the rewrite to keep the reader beside theirs.
    currentBridge!.command('anchors')
    const currentGeneration = ++generation
    let loaded = false
    const next = createFrame((frame, bridge) => {
      // A dropped served frame raises the generation, so a frame staged for it never lands.
      if (loaded || currentGeneration !== generation) return
      loaded = true
      const position = initialLoadHandled ? currentBridge!.position : undefined
      // The reader stays beside the passage they were reading, whatever the rewrite changed around it.
      const before = currentBridge!.anchors
      const scroller = options.fit && initialLoadHandled ? scrollingAncestor(wrap) : null
      if (scroller) {
        const y = scroller.getBoundingClientRect().top - wrap.getBoundingClientRect().top
        const top = scroller.scrollTop + carryReading(before, bridge.anchors, y) - y
        carried = y > 0 && top !== scroller.scrollTop ? { scroller, top, at: 0 } : null
      }
      currentBridge!.command('pause')
      currentBridge!.dispose()
      for (const pdf of pdfs.values()) { pdf.controller.abort(); pdf.dispose?.(); pdf.element.remove() }
      pdfs.clear()
      pdfWeights.clear()
      currentBridge = bridge
      embedded.bridge = bridge
      bridge.command('active', { active: embedded.active })
      if (options.fit) bridge.command('fit')
      // The staged page has loaded at the size it will show at: a shorter one clamps.
      if (position) bridge.command('restore', { x: position.x, y: carryReading(before, bridge.anchors, position.y), clamp: true })
      // Moving a frame reloads its document, so the staged frame already sits
      // where it will stay and the swap only removes its predecessor.
      iframe!.remove()
      iframe = frame
      if (carried) { carried.scroller.scrollTop = carried.top; carried.at = carried.scroller.scrollTop }
      htmlWeight = frameWeights.get(frame) ?? byteWeights.get(frame) ?? 1
      publishWeight()
      bridge.command('pdf:scan')
      hydrateBridge(bridge)
      stagingFrame = null
      stagingBridge = null
      frame.style.cssText = ''
      const firstVisibleContent = !initialLoadHandled
      if (firstVisibleContent) { initialLoadHandled = true; veil.remove() }
      failed = false
      onFrameLoad?.(frame, !firstVisibleContent)
      options.onState?.({ status: 'ready' })
    })
    next.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;opacity:0;pointer-events:none'
    stagingFrame = next
    byteWeights.set(next, weight)
    stagingBridge = frameBridge(next) ?? null
    iframe.before(next)
    next.srcdoc = srcdoc
  }

  const stop = watchLiveFile(
    src,
    html => { if (!disposed) show(html) },
    (error) => {
      if (disposed) return
      failed = true
      if (!iframe && !remote) showLoadError(veil, wrap, fullPath, error)
      options.onState?.({ status: 'error', error, hasContent: initialLoadHandled })
    },
    {
      active: options.active, loadOnce: options.active === false,
      onRecover: () => {
        if (!disposed && failed && initialLoadHandled && !stagingFrame) {
          failed = false
          options.onState?.({ status: 'ready' })
        }
      },
    },
  )
  liveViewSubscriptions.set(wrap, stop)
  viewerDisposers.set(wrap, () => {
    disposed = true
    unsubDecisions?.()
    decisionTray?.dispose()
    if (inlineAudio) {
      inlineAudio.pause()
      inlineAudio.removeAttribute('src')
      inlineAudio.load()
      players.delete(inlineAudio)
      inlineAudio = null
    }
    inlineCandidate = null
    audioTargets.clear()
    const held = holder.live
    holder.release()
    embeddedPlayers.delete(embedded)
    embeddedMediaViewers.delete(wrap)
    holders.delete(holder)
    if (!holders.size) documentHolders.delete(src)
    else if (held) heir()?.restore()
  })
  return wrap
}

/** The element that scrolls a fitted page with the rest of its host. */
function scrollingAncestor(el: HTMLElement): HTMLElement | null {
  for (let at = el.parentElement; at; at = at.parentElement) {
    if (at.scrollHeight > at.clientHeight && /auto|scroll/.test(getComputedStyle(at).overflowY)) return at
  }
  return document.scrollingElement as HTMLElement | null
}

/** Only fetch PDFs inside the current host's file-assets namespace. */
function embeddedPdfBytesUrl(base: string, htmlSrc: string, owner: string, raw: string): string | undefined {
  try {
    const assetBase = new URL(htmlAssetUrl(htmlSrc), document.baseURI)
    const target = new URL(raw, assetBase)
    const prefix = `/api/v1/file-assets/${encodeURIComponent(owner)}/`
    if (target.origin !== assetBase.origin || !target.pathname.startsWith(prefix) || !/\.pdf$/i.test(target.pathname)) return undefined
    const relative = target.pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/')
    if (!relative || relative.split('/').some(part => part === '.' || part === '..')) return undefined
    return fileBytesUrl(base, `/${relative}`, owner)
  } catch { return undefined }
}

/** A path-shaped owner route lets the browser resolve CSS, scripts and sibling images. */
export function htmlAssetUrl(src: string): string {
  const url = new URL(src, document.baseURI)
  const path = url.searchParams.get('path')
  if (!url.pathname.endsWith('/api/v1/file') || !path?.startsWith('/')) return url.href
  const owner = url.searchParams.get('origin') || 'local'
  url.pathname = url.pathname.slice(0, -'/file'.length) + `/file-assets/${encodeURIComponent(owner)}` + path.split('/').map(encodeURIComponent).join('/')
  url.search = ''
  return url.href
}

/** Srcdoc inherits its parent's URL, so install the byte-owning report's asset base. */
export function htmlWithBase(html: string, src: string): string {
  // The first cascade layer and zero specificity keep report-authored styles in charge.
  const mediaStyle = '<style data-shuttle-media-fit>@layer shuttle-media-fit { :where(img, svg, video, canvas) { max-width: 100%; height: auto; } }</style>'
  if (!html.includes('data-shuttle-media-fit')) {
    const head = /<head\b[^>]*>/i
    const htmlTag = /<html\b[^>]*>/i
    const doctype = /<!doctype\b[^>]*>/i
    if (head.test(html)) html = html.replace(head, match => `${match}${mediaStyle}`)
    else if (htmlTag.test(html)) html = html.replace(htmlTag, match => `${match}<head>${mediaStyle}</head>`)
    else if (doctype.test(html)) html = html.replace(doctype, match => `${match}${mediaStyle}`)
    else html = `${mediaStyle}${html}`
  }
  const asset = htmlAssetUrl(src)
  const declared = /<base\b[^>]*>/i.exec(html)
  if (declared) {
    const template = document.createElement('template')
    template.innerHTML = declared[0]
    const base = template.content.querySelector('base')!
    base.href = new URL(base.getAttribute('href') ?? '', asset).href
    return html.slice(0, declared.index) + base.outerHTML + html.slice(declared.index + declared[0].length)
  }
  const base = `<base href="${escapeHtml(asset)}">`
  const head = /<head\b[^>]*>/i
  if (head.test(html)) return html.replace(head, (match) => `${match}${base}`)
  const htmlTag = /<html\b[^>]*>/i
  if (htmlTag.test(html)) return html.replace(htmlTag, (match) => `${match}<head>${base}</head>`)
  const doctype = /<!doctype\b[^>]*>/i
  if (doctype.test(html)) return html.replace(doctype, (match) => `${match}${base}`)
  return `${base}${html}`
}

/**
 * Rewrites a page's viewport-height units, in its style sheets and style
 * attributes, as pixels of a viewport `height` tall, so a page drawn at its
 * full height keeps the proportions it has on a screen.
 */
export function pinViewportUnits(html: string, height: number): string {
  const pin = (css: string): string => css.replace(/(-?(?:\d+\.?\d*|\.\d+))[sdl]?vh\b/g, (_, n: string) => `${+(Number(n) * height / 100).toFixed(2)}px`)
  return html
    .replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_, open: string, css: string, close: string) => open + pin(css) + close)
    .replace(/(\sstyle\s*=\s*)(["'])([\s\S]*?)\2/gi, (_, attr: string, quote: string, css: string) => attr + quote + pin(css) + quote)
}

/**
 * How many of the reader's live-document slots a page costs. A slot is about
 * one ordinary page; every ten images or embedded documents cost another,
 * since WebKit keeps each decoded (an SVG figure is a document of its own),
 * so a report with a hundred figures fills the budget by itself. A page past
 * 2 MB or one with audio or video costs at least two.
 */
export function pageWeight(html: string): number {
  const media = html.match(/<(?:img|iframe|object|embed)\b/gi)?.length ?? 0
  const heavy = new Blob([html]).size > 2 * 1024 * 1024 || /<(?:audio|video)\b/i.test(html) ? 1 : 0
  return Math.min(10, 1 + heavy + Math.floor(media / 10))
}
