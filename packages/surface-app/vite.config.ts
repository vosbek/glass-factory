// Vite builds the app into dist/, which the surface server serves (R-14). DevPin's tokens.css names its fonts as
// fonts/<file>.woff2 beside it; the files are never committed (ledger ruling T1-6), so these aliases point those names
// at the geist 1.10.0 package, and the build copies them into dist/assets.
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const font = (dir: string, file: string) => fileURLToPath(new URL(`../../node_modules/geist/dist/fonts/${dir}/${file}`, import.meta.url));

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  resolve: {
    alias: [
      { find: /^(?:\.\/)?fonts\/Geist-Variable\.woff2$/, replacement: font('geist-sans', 'Geist-Variable.woff2') },
      { find: /^(?:\.\/)?fonts\/GeistMono-Variable\.woff2$/, replacement: font('geist-mono', 'GeistMono-Variable.woff2') },
    ],
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // Fonts and images are files of their own: the CSP allows no data: fonts.
    assetsInlineLimit: 0,
    // CSS is served as written: npm leaves lightningcss's platform binary out of this workspace's lockfile, and the
    // sheets are small. JavaScript is still minified.
    cssMinify: false,
  },
});
