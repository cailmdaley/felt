import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import { precompress } from './vite.config.js'

/**
 * What Shuttle's phone widgets show, as one self-contained ES module,
 * `dist/sdk/shuttle-widgets.js`. The connector a phone's widget asks loads it
 * from the daemon and runs it in Node (`src/widgets/index.ts`), so it touches
 * no page.
 */
export default defineConfig({
  base: '',
  plugins: [precompress('sdk')],
  build: {
    outDir: 'dist',
    emptyOutDir: false,
    copyPublicDir: false,
    target: 'es2022',
    rollupOptions: {
      input: resolve(__dirname, 'src/widgets/index.ts'),
      preserveEntrySignatures: 'strict',
      output: { format: 'es', entryFileNames: 'sdk/shuttle-widgets.js', inlineDynamicImports: true },
    },
    modulePreload: { polyfill: false },
  },
})
