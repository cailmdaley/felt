import { announce } from '@ui-sdk/core'
import { marked } from 'marked'
import createDOMPurify, { type Config } from 'dompurify'
import type { BoardFeed } from './boardFeed.js'
import { mathDollars, typesetSanitized } from './mathDollars.js'
import './math.css'

// Configure marked for safe rendering with KaTeX math support.
// `breaks` stays OFF (CommonMark): a fiber's outcome/body is real markdown —
// often a hard-wrapped paragraph stored as a `|-` block scalar — so a soft
// newline must fold to a space, not a `<br>`. With `breaks:true` a wrapped
// outcome (e.g. science/cmbx's) rendered as a ragged wall of forced line
// breaks; CommonMark folding matches the vellum/PretextProse render, which is
// the parity target. Intentional breaks still work via GFM (two trailing
// spaces / backslash); blank lines still separate paragraphs.
marked.setOptions({
  gfm: true,        // GitHub Flavored Markdown
})

// $..$ inline math, $$..$$ display math — Pandoc's dollar rules, so prices
// ("$5 … $1,232") stay prose. See mathDollars.ts.
marked.use(mathDollars())

// Custom renderer for code blocks to integrate with Prism
const renderer = new marked.Renderer()
renderer.code = ({ text, lang }: { text: string; lang?: string }) => {
  const language = lang?.split(/\s/)[0].replace(/[^\w+-]/g, '') || 'plaintext'
  // Prism will highlight after DOM insertion
  const escapedCode = escapeHtml(text)
  return `<pre class="md-code-block language-${language}"><code class="language-${language}">${escapedCode}</code></pre>`
}

renderer.codespan = ({ text }: { text: string }) => {
  return `<code class="md-inline-code">${escapeHtml(text)}</code>`
}

renderer.link = ({ href, text }: { href: string; text: string }) => renderLink(href, text)
renderer.html = ({ text }: { text: string }) => untrustedEnabled ? escapeHtml(text) : text

// Strip math placeholders from image alt text (the math extension renders $…$ inside alt)
renderer.image = ({ href, text: alt }: { href: string; text?: string }) => renderImage(href, alt)

marked.use({ renderer })

// GFM del rule matches ~text~ (single tilde) as well as ~~text~~ (double).
// Tilde is common as an approximation sign (~2 days), so escape lone tildes
// before parsing — but only outside code spans and fenced code blocks.
marked.use({
  hooks: {
    preprocess(src: string): string {
      // Split on code regions (fenced blocks or backtick spans) and only
      // process the non-code segments.
      const CODE_REGION = /(```[\s\S]*?```|`[^`]*`)/g
      const parts = src.split(CODE_REGION)
      return parts.map((part, i) => {
        // Odd indices are the captured code regions — leave untouched
        if (i % 2 === 1) return part
        // Even indices are plain text — escape lone tildes
        return part.replace(/~+/g, (m) => {
          const pairs = Math.floor(m.length / 2)
          const rem = m.length % 2
          return '~~'.repeat(pairs) + (rem ? '&#126;' : '')
        })
      }).join('')
    },
  },
})

/**
 * `[[wikilink]]` — a fiber body's reference to another fiber.
 *
 * Rendered as an anchor carrying the raw target, NOT as resolved-or-not: this
 * is pure string work with no fiber index in hand, and the index arrives async.
 * The anchor is inert and unstyled until `installWikilinks` (wikilinks.ts)
 * resolves it against the daemon's index — one that resolves becomes a live
 * link, one that doesn't is restored to the literal `[[…]]` text it was
 * written as. `data-wikilink-raw` is what makes that restoration exact.
 *
 * `[[target|label]]` shows the label; a bare `[[target]]` shows the target.
 * Nothing here is a fiber-id rule — the resolver owns that.
 *
 * OPT-IN, via `wikilinks: true`. Only a surface that will run the resolver may
 * render anchors: everywhere else — a card's outcome on the board grid, say —
 * a `[[…]]` renders as the literal text it always did. A surface
 * that stripped the brackets without ever resolving anything would be claiming
 * a reference is a link when nothing there can open it.
 */
const WIKILINK_RE = /^\[\[([^[\]|]+?)(?:\|([^[\]]+?))?\]\]/

/** Set for the duration of one `renderMarkdown` call (synchronous, so this is
 *  simply how a per-call option reaches marked's global extension table). */
let wikilinksEnabled = false

interface WikilinkToken {
  type: 'wikilink'
  raw: string
  target: string
  label: string
}

marked.use({
  extensions: [{
    name: 'wikilink',
    level: 'inline',
    start(src: string) {
      const i = src.indexOf('[[')
      return i < 0 ? undefined : i
    },
    tokenizer(src: string) {
      const m = WIKILINK_RE.exec(src)
      if (!m) return undefined
      return {
        type: 'wikilink',
        raw: m[0],
        target: m[1].trim(),
        label: (m[2] ?? m[1]).trim(),
      } as WikilinkToken
    },
    renderer(token) {
      const t = token as unknown as WikilinkToken
      if (!wikilinksEnabled) return escapeHtml(t.raw)
      return (
        `<a class="kbn-wikilink" data-fiber="${escapeAttr(t.target)}"` +
        ` data-wikilink-raw="${escapeAttr(t.raw)}">${escapeHtml(t.label)}</a>`
      )
    },
  }],
})

/** Escape text for HTML content without requiring a DOM.
 * Attribute values also need quote escaping; use `escapeAttr` for those.
 */
export function escapeHtml(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\u00a0/g, '&nbsp;')
}

/** Set for one synchronous render, like the wikilink option below. */
let untrustedEnabled = false

function safeTranscriptHref(href: string): boolean {
  return /^(https?:|mailto:|#)/i.test(href)
}

function renderLink(href: string, text: string): string {
  if (untrustedEnabled && !safeTranscriptHref(href)) return text
  return `<a href="${escapeAttr(href)}" class="md-link">${text}</a>`
}

function renderImage(href: string, alt: string | undefined): string {
  const cleanAlt = (alt || '').replace(/<[^>]*>/g, '')
  if (untrustedEnabled) return ''
  return `<img src="${escapeAttr(href)}" alt="${escapeAttr(cleanAlt)}" loading="lazy" />`
}

export interface RenderMarkdownOptions {
  /** Base directory for resolving relative image paths (e.g. city path) */
  basePath?: string
  /** Origin ID for remote (owner-routed) file access */
  originId?: string
  /**
   * The fiber's `shuttle.project_dir` — the SECOND place a relative link may
   * mean. A body written by a worker says `[AGENTS.md](AGENTS.md)` meaning the
   * repo it was working in, not the fiber's own folder in the felt store; those
   * are different directories and only one of them holds the file. Emitted as
   * an alternate candidate the host probes; see `installBodyFileLinks`.
   */
  projectDir?: string
  /**
   * Render `[[wikilinks]]` as anchors the caller will resolve with
   * `installWikilinks`. Off by default — see the extension above: a surface
   * that cannot open a reference must not dress one up as a link.
   */
  wikilinks?: boolean
  /** Treat content as worker-authored: Markdown's own output, safe links, no images, and math only through its contained box. */
  untrusted?: boolean
}

// Only prose, code, tables and math placeholders belong in Markdown output.
// No SVG/MathML, embedded documents, forms, arbitrary data attributes or handlers.
// A placeholder's `data-tex` is TeX and a wikilink's `data-fiber` a fiber address
// (`store:path` looks like a URL's scheme); neither is a URL, so URI rules do not apply.
const MARKDOWN_SANITIZER: Config = {
  ALLOWED_TAGS: [
    'a', 'b', 'blockquote', 'br', 'code', 'del', 'details', 'div', 'em',
    'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'input', 'kbd',
    'li', 'ol', 'p', 'pre', 's', 'span', 'strong', 'sub', 'summary', 'sup',
    'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul',
  ],
  ALLOWED_ATTR: [
    'alt', 'aria-hidden', 'checked', 'class', 'disabled', 'href', 'loading',
    'rel', 'src', 'start', 'style', 'target', 'title', 'type', 'align',
    'data-fiber', 'data-wikilink-raw', 'data-file-path', 'data-file-url-alt',
    'data-file-path-alt', 'data-tex', 'data-display',
  ],
  ADD_URI_SAFE_ATTR: ['data-tex', 'data-fiber'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
}
// Worker-authored text gets Markdown's own output and nothing more: no style or
// layout, and only the classes this renderer writes, so it can neither paint over
// code, load a URL nor pose as board UI. `align`, `start` and `checked` carry table
// alignment, list numbering and task state, and affect nothing outside their element.
// The one addition is the math placeholder, a span carrying exactly its class and
// `data-tex`/`data-display`: KaTeX's styles come after sanitizing, with `trust: false`,
// inside a box that clips what the formula paints (mathDollars.ts, math.css).
const UNTRUSTED_MARKDOWN_SANITIZER: Config = {
  ALLOWED_TAGS: [
    'a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'hr', 'input', 'li', 'ol', 'p', 'pre', 'strong', 'table', 'tbody', 'td', 'th',
    'thead', 'tr', 'ul',
  ],
  ALLOWED_ATTR: ['align', 'checked', 'class', 'data-tex', 'data-display', 'href', 'start'],
  ADD_URI_SAFE_ATTR: ['data-tex'],
  ALLOW_DATA_ATTR: false,
  ALLOW_ARIA_ATTR: false,
}
const UNTRUSTED_CLASS = /^(?:md-link|md-inline-code|md-code-block|language-[\w+-]+)$/
const PLACEHOLDER_CLASS = 'math-pending'
const PLACEHOLDER_ATTR = new Set(['class', 'data-tex', 'data-display'])
let markdownPurifier: ReturnType<typeof createDOMPurify> | undefined
function sanitizeMarkdown(html: string, untrusted: boolean): string {
  if (!markdownPurifier) {
    markdownPurifier = createDOMPurify(window)
    markdownPurifier.addHook('uponSanitizeElement', (node, data) => {
      if (untrustedEnabled && data.tagName === 'span') data.allowedTags.span = (node as Element).classList.contains(PLACEHOLDER_CLASS)
    })
    markdownPurifier.addHook('uponSanitizeAttribute', (node, attr) => {
      const placeholder = node.nodeName === 'SPAN'
      if (untrustedEnabled && (placeholder ? !PLACEHOLDER_ATTR.has(attr.attrName) : attr.attrName.startsWith('data-'))) {
        attr.keepAttr = false
        return
      }
      if (untrustedEnabled && attr.attrName === 'class') {
        attr.attrValue = attr.attrValue.split(/\s+/).filter(name => placeholder ? name === PLACEHOLDER_CLASS : UNTRUSTED_CLASS.test(name)).join(' ')
        attr.keepAttr = attr.attrValue !== ''
        return
      }
      if (attr.attrName !== 'href' && attr.attrName !== 'src') return
      if (untrustedEnabled) {
        attr.keepAttr = safeTranscriptHref(attr.attrValue)
        return
      }
      // One URL policy for raw HTML and every renderer path. DOMPurify permits
      // some data images by default; Markdown has no need for embedded data URLs.
      try {
        const protocol = new URL(attr.attrValue, 'https://markdown.invalid/').protocol
        if (!['http:', 'https:', 'mailto:'].includes(protocol)) attr.keepAttr = false
      } catch {
        attr.keepAttr = false
      }
    })
    markdownPurifier.addHook('afterSanitizeAttributes', (node) => {
      // GFM task lists need inert checkboxes, not arbitrary interactive inputs.
      if (node.nodeName === 'INPUT') {
        node.setAttribute('type', 'checkbox')
        node.setAttribute('disabled', '')
      }
      if (node.nodeName === 'A' && node.hasAttribute('href')) {
        node.setAttribute('rel', 'noopener noreferrer')
        node.setAttribute('target', '_blank')
      }
    })
  }
  untrustedEnabled = untrusted
  try {
    return markdownPurifier.sanitize(html, untrusted ? UNTRUSTED_MARKDOWN_SANITIZER : MARKDOWN_SANITIZER)
  } finally {
    untrustedEnabled = false
  }
}

/**
 * Render Markdown to sanitized HTML for every consumer, including transcripts.
 * Relative image paths resolve through the Shuttle /file route when basePath is provided.
 */
export function renderMarkdown(text: string, opts?: RenderMarkdownOptions): string {
  wikilinksEnabled = opts?.wikilinks === true
  untrustedEnabled = opts?.untrusted === true
  let html: string
  try {
    // Use a per-call renderer to handle image path resolution
    if (opts?.basePath) {
      const localRenderer = new marked.Renderer()
      // Inherit code/codespan from the global renderer
      localRenderer.code = renderer.code
      localRenderer.codespan = renderer.codespan
      localRenderer.html = renderer.html
      // LINKS resolve like images do. Inheriting the global link renderer left
      // `[AGENTS.md](AGENTS.md)` pointing at the page origin, so every relative
      // link in a fiber body opened a 404 on `localhost:4000/AGENTS.md` — the
      // image beside it worked, because only the image renderer was overridden
      // here. A relative href is a path in the fiber's own directory and
      // belongs on the same owner-routed `/file` route.
      //
      // `data-file-path` carries the resolved absolute path so the workspace
      // reader can intercept the click and open the target as a document.
      // Without such a host the href alone is already a working URL.
      localRenderer.link = ({ href, text }: { href: string; text: string }) => {
        if (untrustedEnabled) return renderLink(href, text)
        const external = /^(https?:|mailto:|data:)/i.test(href) || href.startsWith('#')
        const resolved = external ? null : fileUrl(href, opts)
        if (resolved === null) return renderer.link({ href, text } as never)
        // TWO candidates, because a relative link in a fiber body is genuinely
        // ambiguous. The fiber's own directory is the first guess and the right
        // one for an attachment written beside the fiber. But a worker writing
        // `[AGENTS.md](AGENTS.md)` means the repo it was dispatched into —
        // `shuttle.project_dir` — and in the store's one real instance of this
        // the fiber-dir candidate does not exist while the project-dir one is a
        // 44KB file. Which is right cannot be known from the markdown, so both
        // ride out and the host probes; see `installBodyFileLinks`.
        const altBase = opts.projectDir
        const alt =
          altBase && altBase !== opts.basePath
            ? fileUrl(href, { ...opts, basePath: altBase })
            : null
        const altPath =
          alt !== null ? resolveAbs(href, { ...opts, basePath: altBase }) : null
        return (
          `<a href="${escapeAttr(resolved)}" class="md-link md-link-file"` +
          ` data-file-path="${escapeAttr(resolveAbs(href, opts) ?? href)}"` +
          (alt !== null && altPath !== null
            ? ` data-file-url-alt="${escapeAttr(alt)}" data-file-path-alt="${escapeAttr(altPath)}"`
            : '') +
          `>${text}</a>`
        )
      }
      localRenderer.image = ({ href, text: alt }: { href: string; text?: string }) => {
        if (untrustedEnabled) return renderImage(href, alt)
        // Relative/absolute local paths resolve through /file; http(s)/data
        // URLs (and an unresolvable relative path) pass through unchanged.
        const src = fileUrl(href, opts) ?? href
        const cleanAlt = (alt || '').replace(/<[^>]*>/g, '')
        return `<img src="${escapeAttr(src)}" alt="${escapeAttr(cleanAlt)}" loading="lazy" />`
      }
      html = marked.parse(text, { renderer: localRenderer }) as string
    } else {
      html = marked.parse(text) as string
    }
  } catch (e) {
    console.error('Markdown render error:', e)
    html = escapeHtml(text)
  } finally {
    wikilinksEnabled = false
    untrustedEnabled = false
  }
  // Last step: marked's HTML/text token state and renderer callbacks are not
  // a security boundary. Only KaTeX's output, built from a placeholder's TeX,
  // may add markup after this sanitization.
  return typesetSanitized(sanitizeMarkdown(html, opts?.untrusted === true))
}

/**
 * Attribute-safe escape: `escapeHtml` (textContent→innerHTML) escapes `<`, `>`,
 * and `&` but NOT quotes, so a value with a `"` could break out of a double-
 * quoted attribute. Escaping the quote too makes the result safe inside
 * `attr="…"`.
 */
function escapeAttr(text: string): string {
  return escapeHtml(text).replace(/"/g, '&quot;')
}

/**
 * The URL a path in rendered markdown resolves to. `http(s)`/`data` URLs pass
 * through unchanged; a local path goes through the owner-routed file route,
 * relative to the page, so both the daemon-served bundle and the dev proxy
 * reach :4000 without CORS. A relative path needs `opts.basePath` (the fiber's
 * absolute dir — fiber bodies have one, card outcomes do not); without one it
 * returns `null` so the caller can fall back to a placeholder.
 */
function fileUrl(rawPath: string, opts?: RenderMarkdownOptions): string | null {
  if (/^https?:\/\//.test(rawPath) || /^data:/.test(rawPath)) return rawPath
  const abs = resolveAbs(rawPath, opts)
  if (abs === null) return null
  return fileBytesUrl('', abs, opts?.originId)
}

/**
 * Resolve a relative or absolute artifact path to the absolute path the daemon
 * routes require. Absolute (`/…`) passes through; relative needs `opts.basePath`
 * (the fiber's dir); otherwise `null`.
 */
function resolveAbs(rawPath: string, opts?: RenderMarkdownOptions): string | null {
  if (rawPath.startsWith('/')) return rawPath
  if (opts?.basePath) return `${opts.basePath}/${rawPath}`
  return null
}

/**
 * Percent-encode a path for a query param. `encodeURIComponent` leaves `~` raw
 * (an unreserved mark), but the body is fed through `marked`, whose tilde-
 * preprocess hook rewrites a lone `~` to `&#126;` outside code regions — which
 * would corrupt a path under `~user`. Percent-encode it so the URL survives.
 */
function encodePathParam(abs: string): string {
  return encodeURIComponent(abs).replace(/~/g, '%7E')
}

/**
 * The board's one builder for a file's *raw bytes*: the daemon's owner-routed
 * file route (`GET /api/v1/file?path=<ABSOLUTE>&origin=`). The daemon streams
 * html/pdf/image/audio/text with the right Content-Type, and HTML served as
 * `text/html` is natively iframe-scrollable — no `standalone`
 * height-handshake. `origin` is appended only for a remote-owned file, the
 * route's local-when-absent contract. `base` is the shuttle daemon base
 * (`:4000`), '' for a same-origin (daemon-served) bundle.
 */
export function fileBytesUrl(base: string, fullPath: string, originId: string | undefined): string {
  const abs = fullPath.startsWith('/') ? fullPath : `/${fullPath}`
  const url = `${base}/api/v1/file?path=${encodePathParam(abs)}`
  return originId && originId !== 'local' ? `${url}&origin=${encodeURIComponent(originId)}` : url
}

/** The daemon's document route for one fiber id. Each id SEGMENT is encoded
 *  on its own, so a slug id (`cycles/before`) keeps its separators and
 *  reconstructs as the same id on the daemon's wildcard route. */
export function fiberDocUrl(shuttleBase: string, id: string): string {
  return `${shuttleBase}/api/v1/fibers/${id.split('/').map(encodeURIComponent).join('/')}`
}

/** File kind vocabulary shared by documents, readers, and thumbnails. */
export const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'avif'])
export const AUDIO_EXTS = new Set(['wav', 'mp3', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'opus'])
export const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm'])
/**
 * Extensions whose bytes are TEXT the browser can lay out itself, given the
 * chance. The daemon serves most of these as `application/octet-stream`, so an
 * iframe would download them or show a wall of unwrapped source; fetched and
 * rendered in-page they are readable — markdown through `renderMarkdown`, the
 * rest as a code block. That is the whole reason the set exists: it marks the
 * kinds the Reader renders ITSELF rather than handing to an iframe.
 */
export const TEXT_EXTS = new Set([
  'md', 'markdown', 'txt', 'log', 'json', 'yaml', 'yml', 'toml', 'ini', 'csv', 'tsv',
  'py', 'ts', 'tsx', 'js', 'jsx', 'sh', 'bash', 'zsh', 'rs', 'go', 'c', 'h', 'cpp',
  'hpp', 'java', 'rb', 'sql', 'css', 'tex', 'bib', 'xml', 'diff', 'patch',
])
/** The two extensions that are markdown rather than merely text — they render
 *  as prose, not as a code block. */
export const MARKDOWN_EXTS = new Set(['md', 'markdown'])
export function basename(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path
}

export function fileExt(path: string): string {
  // Strip a trailing `?query` / `#frag` off the EXTENSION rather than off the
  // whole basename: stripping first is right for a URL embed (`plot.png?v=2`)
  // but loses the extension on a filesystem path (`figure#1.png`), and the
  // sent-file viewer only ever passes filesystem paths.
  const base = basename(path)
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).split(/[?#]/)[0].toLowerCase() : ''
}

/**
 * Show a toast notification
 */
/** A toast at the foot of the board; with `undo`, it carries an undo button for as long as it stands. */
export function showToast(message: string, type: 'success' | 'warning' | 'error' = 'success', duration = 3000, undo?: () => void): void {
  // Remove existing toasts
  const existing = document.querySelector('.shuttle-toast')
  if (existing) existing.remove()

  const toast = document.createElement('div')
  toast.className = 'shuttle-toast'
  toast.innerHTML = `
    <span class="toast-icon">${type === 'success' ? '✓' : type === 'warning' ? '⚠' : '✕'}</span>
    <span class="toast-message">${escapeHtml(message)}</span>
  `

  // Inject styles if not present
  if (!document.getElementById('shuttle-toast-styles')) {
    const style = document.createElement('style')
    style.id = 'shuttle-toast-styles'
    style.textContent = `
      .shuttle-toast {
        position: fixed;
        bottom: 24px;
        left: 50%;
        transform: translateX(-50%) translateY(100px);
        background: var(--kbn-toast);
        color: var(--kbn-toast-ink);
        padding: 12px 20px;
        border-radius: 8px;
        display: flex;
        align-items: center;
        gap: 10px;
        font-family: var(--font-serif);
        font-size: var(--type-note);
        box-shadow: 0 0 0 1px var(--kbn-toast-edge), 0 4px 20px color-mix(in srgb, var(--kbn-shade) 40%, transparent);
        z-index: 10000;
        opacity: 0;
        animation: toast-in 0.3s ease forwards;
      }
      .shuttle-toast.toast-out {
        animation: toast-out 0.3s ease forwards;
      }
      .shuttle-toast .toast-undo {
        background: none; border: 0; padding: 0; color: inherit; font: inherit;
        text-decoration: underline; cursor: pointer;
      }
      .shuttle-toast .toast-icon {
        font-size: var(--type-row);
        font-weight: bold;
      }
      .shuttle-toast.success .toast-icon { color: var(--kbn-owed-bright); }
      .shuttle-toast.warning .toast-icon { color: var(--kbn-owed-bright); }
      .shuttle-toast.error .toast-icon { color: var(--kbn-alarm); }
      @keyframes toast-in {
        from { opacity: 0; transform: translateX(-50%) translateY(100px); }
        to { opacity: 1; transform: translateX(-50%) translateY(0); }
      }
      @keyframes toast-out {
        from { opacity: 1; transform: translateX(-50%) translateY(0); }
        to { opacity: 0; transform: translateX(-50%) translateY(100px); }
      }
    `
    document.head.appendChild(style)
  }

  toast.classList.add(type)
  if (undo) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'toast-undo'
    button.textContent = 'undo'
    button.addEventListener('click', () => { toast.remove(); undo() })
    toast.append(button)
  }
  document.body.appendChild(toast)
  // The toast is drawn for the eye; screen readers hear it from the shared live region, errors at once.
  announce(message, { priority: type === 'error' ? 'assertive' : 'polite' })

  setTimeout(() => {
    toast.classList.add('toast-out')
    setTimeout(() => toast.remove(), 300)
  }, duration)
}

/** How long a clear's undo stands. */
export const CLEAR_UNDO_MS = 6000

/** The clears whose undo still stands, which one toast takes back together. */
let clears: { undos: Array<() => void>; until: number } | null = null

/**
 * Says a clear was made, with an undo for {@link CLEAR_UNDO_MS}. A clear made
 * while an earlier one's undo stands joins it: the toast counts them, and its
 * undo takes back every one.
 */
export function clearToast(message: string, undo: () => void): void {
  const now = Date.now()
  if (!clears || now > clears.until || !document.querySelector('.shuttle-toast .toast-undo')) clears = { undos: [], until: 0 }
  const batch = clears
  batch.undos.push(undo)
  batch.until = now + CLEAR_UNDO_MS
  showToast(batch.undos.length > 1 ? `Cleared ${batch.undos.length} lines.` : message, 'success', CLEAR_UNDO_MS, () => {
    if (clears === batch) clears = null
    for (const each of batch.undos) each()
  })
}

/** Runs `task` on each of `items`, at most `limit` at once, taking them in order; resolves with each result in its item's place. */
export async function fewAtATime<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  const lane = async (): Promise<void> => {
    while (next < items.length) {
      const at = next++
      results[at] = await task(items[at])
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
  return results
}

/**
 * A waiting post's ✓, from any surface: the board clears it, then a toast
 * says so with an undo for a few seconds, which makes it wait again. A refused
 * clear throws; a refused undo says so.
 */
export async function clearPost(board: BoardFeed, uid: string, name: string): Promise<void> {
  const at = await board.clear(uid)
  if (at === undefined) return
  clearToast(`Cleared ${name}'s post.`, () => {
    void board.unclear(uid, at).catch(() => showToast(`${name}'s post could not be brought back; it stays cleared.`, 'error'))
  })
}
