import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

// The app's own pages (setup check, settings), bundled into the app as its frontend.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  base: './',
  build: { outDir: fileURLToPath(new URL('../build/ui', import.meta.url)), emptyOutDir: true, target: 'safari15', assetsInlineLimit: 0 },
});
