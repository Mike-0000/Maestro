import { resolve } from 'node:path';
import { defineConfig } from 'vite';

// The web client's boot script (`src/core/features/web-client/browser/web-boot.ts`). The host's
// remote-access listener serves the desktop renderer (`out/renderer`) at `/app/` and injects this
// module ahead of it; this build emits it to `out/web-client`, which electron-builder packages
// with the rest of `out/`. The renderer itself is not rebuilt: a browser runs the same bundle a
// desktop window does.

export default defineConfig({
  base: '/app/web-boot/',
  publicDir: false,
  resolve: {
    // The renderer build's aliases (electron.vite.config.ts), minus what a boot script never uses.
    alias: {
      '@': resolve('src'),
      '@core': resolve('src/core'),
      '@root': resolve('.'),
      'node:buffer': 'buffer',
    },
    // Workspace packages publish their sources under the `development` condition, as the
    // remote web app's build does.
    conditions: ['module', 'browser', 'development'],
  },
  build: {
    outDir: resolve('out/web-client'),
    emptyOutDir: true,
    target: ['es2022', 'safari16'],
    sourcemap: false,
    modulePreload: false,
    // One chunk on purpose: it holds the desktop contracts, which the page needs before boot.
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: resolve('src/core/features/web-client/browser/web-boot.ts'),
      output: {
        entryFileNames: 'web-boot.js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
      },
    },
  },
});
