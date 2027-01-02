import { type Plugin } from 'vite'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { changeAliases } from './change-build.js'
import { mapCodeVersion } from './map-version.js'
import { brotliCompressSync, constants, gzipSync } from 'node:zlib'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { keepQueriesUncached } from './src/runtime/uncachedQueries.js'

/**
 * The Shuttle UI build.
 *
 * `index.html` → `src/main.ts`: the kanban board and Stash/Capture, with
 * phone audio owned by the board (vanilla TS DOM with React form islands).
 * `pages.html` → `src/pages/main.ts`: the light pages (`/desk`, `/thread`,
 * `/channels`, `/map`), each one address, which the daemon serves from this
 * one document. The two are built apart ({@link uiConfig}).
 * The vellum/parchment look is hand-rolled CSS.
 *
 * The board fetches the daemon with a *relative* base (`/api/v1/...`):
 *
 * Prod (`npm run build`): the daemon serves the bundle at :4000 (Plug.Static,
 * backend slice), so relative fetches are same-origin — zero CORS, zero config.
 * `base: ''` keeps asset URLs relative so the bundle works from any path.
 *
 * Dev (`npm run dev`): this proxy forwards `/api` → the local daemon, so the
 * board's relative fetches reach :4000 without CORS regardless of dev port.
 * Point at a remote/non-default daemon with `VITE_SHUTTLE_API` (proxy target)
 * or `VITE_SHUTTLE_BASE` (absolute base, bypasses the proxy).
 */
const apiTarget = process.env.VITE_SHUTTLE_API ?? 'http://localhost:4000'

/**
 * Write `.gz` and `.br` beside every compressible bundle file (under `subdir`
 * of the output, when given). The daemon's Plug.Static serves them to clients
 * that accept the encoding, so the board crosses the tailnet at about a
 * quarter of its size, with no compression work per request. A hashed asset
 * compressed already, by an earlier build into the same `dist/`, is left as is.
 */
export function precompress(subdir = ''): Plugin {
  const compressible = /\.(js|css|svg|json|ttf|otf|webmanifest)$/
  let outDir = ''
  return {
    name: 'precompress',
    apply: 'build',
    configResolved(config) { outDir = resolve(config.root, config.build.outDir) },
    writeBundle() {
      const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
        .flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)])
      for (const path of walk(join(outDir, subdir))) {
        if (!compressible.test(path)) continue
        const source = readFileSync(path)
        if (source.length < 1024 || (path.includes('/assets/') && existsSync(`${path}.br`))) continue
        writeFileSync(`${path}.gz`, gzipSync(source, { level: 9 }))
        writeFileSync(`${path}.br`, brotliCompressSync(source, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }))
      }
    },
  }
}

/**
 * Each page's code, asked for with `pages.html` itself. The pages entry draws
 * a page from a chunk of its own (`src/pages/<Name>Page.ts`, served at
 * `/<name>`), which the browser would ask for only once the entry had run: a
 * round trip more before a page can draw. An inline script names, for the page
 * at the document's path, every script and stylesheet its chunk needs that the
 * entry does not, and asks for them at once, as the preloads the entry's
 * `import()` then finds in place. It stands where `pages.html` marks it, ahead
 * of every stylesheet, since a script after one waits for it to load.
 */
const PAGE_CODE = '<!-- page code -->'
export function pagePreloads(): Plugin {
  return {
    name: 'page-preloads',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle, chunk, filename }) {
        if (!bundle || !chunk || !filename.endsWith('pages.html')) return html
        const files = (name: string, into = new Set<string>()): Set<string> => {
          const each = bundle[name]
          if (each?.type !== 'chunk' || into.has(name)) return into
          into.add(name)
          for (const css of each.viteMetadata?.importedCss ?? []) into.add(css)
          for (const imported of each.imports) files(imported, into)
          return into
        }
        const entry = files(chunk.fileName)
        const pages: Record<string, string[]> = {}
        for (const each of Object.values(bundle)) {
          if (each.type !== 'chunk') continue
          // By what the chunk holds: a small page is merged into a chunk it is always loaded with.
          for (const module of each.moduleIds) {
            const name = /\/src\/pages\/(\w+)Page\.ts$/.exec(module)?.[1]
            if (name) pages[name.toLowerCase()] = [...files(each.fileName)].filter(file => !entry.has(file)).map(file => `./${file}`)
          }
        }
        const ask = `(function (pages) {
  (pages[location.pathname.split('/')[1]] || []).forEach(function (href) {
    var link = document.createElement('link')
    if (/\\.css$/.test(href)) { link.rel = 'preload'; link.as = 'style' } else link.rel = 'modulepreload'
    link.crossOrigin = ''
    link.href = href
    document.head.appendChild(link)
  })
})(${JSON.stringify(pages)})`
        return html.replace(PAGE_CODE, `<script>${ask}</script>`)
      },
    },
  }
}

/**
 * `framed-runtime.js`: the script the daemon puts at the head of an HTML page
 * it serves into a frame, which the board cannot reach to inject its own
 * runtime (a deck framed inside a report). It asks lone tag and class queries
 * as lists, so WebKit can free the page (`src/runtime/uncachedQueries.ts`).
 */
function framedRuntime(): Plugin {
  return {
    name: 'framed-runtime',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'framed-runtime.js', source: `(${keepQueriesUncached.toString()})();\n` })
    },
  }
}

/**
 * One of the two documents' builds, into the one `dist/`: the board
 * (`index.html`) first, emptying it, then the pages (`pages.html`,
 * vite.pages.config.ts). Built apart, each document's chunks are cut by its
 * own pages alone, not around every module the other shares, so a page asks
 * for a few files rather than a score.
 */
export function uiConfig(entry: 'index' | 'pages') {
  return defineConfig({
    base: '',
    // A style sheet read as text (`?raw`) is read in tests too; Vitest empties every other.
    test: { setupFiles: ['./test/setup.ts'], css: { include: [/\.css\?raw/] } },
    resolve: { alias: changeAliases },
    define: { __MAP_CODE_VERSION__: JSON.stringify(mapCodeVersion()) },
    plugins: [react(), entry === 'index' ? framedRuntime() : pagePreloads(), precompress()],
    server: {
      port: 5174,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: true },
      },
    },
    build: {
      outDir: 'dist',
      emptyOutDir: entry === 'index',
      copyPublicDir: entry === 'index',
      // A chunk smaller than this joins one it is always loaded with: over one HTTP/1.1 connection pool, each file costs a round trip.
      rollupOptions: { input: { [entry]: resolve(__dirname, `${entry}.html`) }, output: { experimentalMinChunkSize: 20_000 } },
    },
  })
}

export default uiConfig('index')
