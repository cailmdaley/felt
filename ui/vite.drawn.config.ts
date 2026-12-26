import { defineConfig } from 'vite'
import { resolve } from 'node:path'
import { precompress } from './vite.config.js'

/**
 * A page as a drawing: `dist/sdk/drawn-runtime.js`, the script the daemon puts
 * at the head of a page asked for as one (`src/drawn/runtime.ts`), and
 * `dist/sdk/drawn.html` (`public/sdk/drawn.html`), which frames that page by
 * day and by night and holds what both hand it.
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
      input: resolve(__dirname, 'src/drawn/runtime.ts'),
      output: { format: 'iife', entryFileNames: 'sdk/drawn-runtime.js', inlineDynamicImports: true },
    },
    modulePreload: { polyfill: false },
  },
})
