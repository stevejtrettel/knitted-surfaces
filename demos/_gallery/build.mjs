/**
 * Build one gallery demo as a portable, self-contained folder:
 *
 *   node demos/_gallery/build.mjs woven-surfaces     → dist-gallery/woven-surfaces/
 *   node demos/_gallery/build.mjs hyperbolic-weave   → dist-gallery/hyperbolic-weave/
 *
 * Relative asset paths (base './'), so the folder works from any URL or iframe.
 * The path tracer is a separate lazy chunk, fetched only when Render is pressed.
 */
import { build } from 'vite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const slug = process.argv[2];
if (!slug) { console.error('usage: node demos/_gallery/build.mjs <demo>'); process.exit(1); }

await build({
  configFile: false,
  root: path.join(repo, 'demos', slug),
  base: './',
  logLevel: 'warn',
  resolve: { alias: { '@': path.join(repo, 'src') } },
  worker: { format: 'es' },
  build: {
    outDir: path.join(repo, 'dist-gallery', slug),
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
  },
});
console.log(`built dist-gallery/${slug}`);
