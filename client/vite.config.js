import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { precompressAssetsPlugin } from './src/lib/precompressAssets.js';
import { fieldViewAssetsPlugin, adminCoreBuildAssetsPlugin } from './src/lib/fieldViewAssets.js';
import { customerBuildAssetsPlugin } from './src/lib/customerBuildAssets.js';
import { stylesheetRetryPlugin } from './src/lib/stylesheetRetry.js';
import { appSharedGroup } from './src/lib/appSharedChunk.js';

// Stable entry-vendor chunk boundary: isolates core React + React Router into
// an immutable vendor-react chunk so routine deploys shrink the busted entry
// bundle by ~54% (~431 KB -> ~199 KB) without grouping native Capacitor plugins
// (which customerBuildAssets.js detects by node_modules facadeModuleId) or lazy
// chart/map/socket libraries.
export const VENDOR_CHUNK_RULES = Object.freeze([
  ['vendor-react', /[\\/]node_modules[\\/](react|react-dom|scheduler|react-router|react-router-dom|@remix-run)[\\/]/],
]);

export function matchVendorChunk(id) {
  if (!id || !id.includes('node_modules')) return undefined;
  for (const [name, pattern] of VENDOR_CHUNK_RULES) {
    if (pattern.test(id)) return name;
  }
  return undefined;
}
import { createRequire } from 'node:module';
const devContext = createRequire(import.meta.url)('../scripts/dev/context.js');
const coverageFloorFiles = createRequire(import.meta.url)('./coverage-floor-files.json');
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const apiProxyTarget = process.env.VITE_API_PROXY_TARGET || 'http://localhost:3001';
// Cap local Vitest worker count on the 24 GB Mac so parallel worktrees do not
// spawn 10-worker Vitest pools on top of Jest runs. CI keeps full runner cores.
const isCiEnv = /^(1|true)$/i.test(String(process.env.CI || '').trim());
const rawVitestWorkers = String(process.env.VITEST_MAX_WORKERS || '2').trim();
const localVitestMaxWorkers = isCiEnv
  ? undefined
  : (/^\d+$/.test(rawVitestWorkers) && Number.parseInt(rawVitestWorkers, 10) >= 1
    ? Number.parseInt(rawVitestWorkers, 10)
    : 2);

// Opt-in DEV-ONLY shim (CAP_SHIM=1): alias the native Capacitor plugins to tiny
// web stubs so the full app boots in a checkout that lacks the native deps. Never
// affects `vite build` / the native iOS bundle (which uses the real, installed
// plugins) — this only activates when the env flag is set for the dev server.
const capShim = process.env.CAP_SHIM === '1';
const shim = (p) => new URL(`./src/native/_capWebShim/${p}`, import.meta.url).pathname;
const capShimAlias = capShim ? {
  '@capacitor/core': shim('core.js'),
  '@capacitor/app': shim('app.js'),
  '@capacitor/camera': shim('camera.js'),
  '@capacitor/filesystem': shim('filesystem.js'),
  '@capacitor/push-notifications': shim('push.js'),
  '@capacitor/share': shim('share.js'),
  '@capacitor/status-bar': shim('status-bar.js'),
  '@aparajita/capacitor-biometric-auth': shim('biometric.js'),
  '@capacitor-community/in-app-review': shim('in-app-review.js'),
} : {};

export default defineConfig({
  plugins: [react(), stylesheetRetryPlugin(), {
    // Every production build writes the list of hashed files it emitted. The
    // service worker caches this beside that build's shell, so it can tell
    // which chunks a retained generation actually owns. An /assets/ request
    // cannot reveal that on its own — the worker has no way to know which
    // tab asked — so without this list it has to guess, and a guess either
    // keeps dead chunks or drops live ones. After Vite's own steps, so it
    // names no script that one of them dropped (customerBuildAssets.js).
    name: 'waves-build-assets-manifest',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const assets = Object.keys(bundle)
        .filter(fileName => fileName.startsWith('assets/'))
        .map(fileName => `/${fileName}`)
        .sort();
      this.emitFile({ type: 'asset', fileName: 'build-assets.json', source: JSON.stringify(assets) });
    },
  }, {
    // PDF.js asks for these two by name, from the folder pdfDocument.js gives it, to read some scanned pictures. The portal's
    // security policy blocks its WebAssembly readers, so only their plain script versions ship.
    name: 'waves-pdf-picture-readers',
    apply: 'build',
    generateBundle() {
      const from = createRequire(import.meta.url);
      const { version } = from('pdfjs-dist/package.json');
      for (const name of ['jbig2_nowasm_fallback.js', 'openjpeg_nowasm_fallback.js']) {
        this.emitFile({ type: 'asset', fileName: `assets/pdfjs-${version}/${name}`, source: readFileSync(from.resolve(`pdfjs-dist/wasm/${name}`)) });
      }
    },
  }, customerBuildAssetsPlugin(), adminCoreBuildAssetsPlugin(), fieldViewAssetsPlugin(), precompressAssetsPlugin(), {
    // Every production build names itself in index.html: a short hash of the
    // page as built, which lists the hashed entry files, so any code change
    // moves it. The server stamps the live name on each staff API answer
    // (server/middleware/portal-build-header.js), and an open staff tab
    // compares it with its own (src/lib/portalVersion.js).
    // After the Field view step, so its asset list is part of the hash.
    name: 'waves-portal-build',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        const build = createHash('sha256').update(html).digest('hex').slice(0, 12);
        return html.replace(/<\/head>/i, `  <meta name="portal-build" content="${build}">\n  </head>`);
      },
    },
  }, {
    name: 'waves-preview-checkout',
    apply: 'serve',
    configureServer(server) {
      const stamp = devContext.checkoutStamp(fileURLToPath(new URL('..', import.meta.url)));
      server.middlewares.use((_req, res, next) => {
        res.setHeader('X-Waves-Checkout', stamp);
        next();
      });
    },
  }],
  resolve: { alias: { ...capShimAlias, '@proposal-bid': fileURLToPath(new URL('../shared/proposal-bid.cjs', import.meta.url)), '@estimate-copy-claims': fileURLToPath(new URL('../shared/estimate-copy-claims.cjs', import.meta.url)), '@estimate-monthly-average': fileURLToPath(new URL('../shared/estimate-monthly-average.cjs', import.meta.url)), '@estimate-call-today': fileURLToPath(new URL('../shared/estimate-call-today.cjs', import.meta.url)), '@estimate-purchased-warranty': fileURLToPath(new URL('../shared/estimate-purchased-warranty.cjs', import.meta.url)), '@estimate-termite-scope': fileURLToPath(new URL('../shared/estimate-termite-scope.cjs', import.meta.url)), '@lawn-scores': fileURLToPath(new URL('../shared/lawn-scores.cjs', import.meta.url)), '@lawn-named-weeds': fileURLToPath(new URL('../shared/lawn-named-weeds.cjs', import.meta.url)), '@legacy-visit-money-submission': fileURLToPath(new URL('../shared/legacy-visit-money-submission.cjs', import.meta.url)), '@pricing-regime-marker': fileURLToPath(new URL('../shared/pricing-regime-marker.cjs', import.meta.url)), '@kpi-targets': fileURLToPath(new URL('../shared/kpi-targets.cjs', import.meta.url)), '@bid-kit-catalog': fileURLToPath(new URL('../shared/bid-kit-catalog.cjs', import.meta.url)), '@bid-checklist-kit-map': fileURLToPath(new URL('../shared/bid-checklist-kit-map.cjs', import.meta.url)), '@lawn-water-card': fileURLToPath(new URL('../shared/lawn-water-card.cjs', import.meta.url)), '@commercial-agreement-terms': fileURLToPath(new URL('../shared/commercial-agreement-terms.cjs', import.meta.url)), '@taurus-concentration': fileURLToPath(new URL('../shared/taurus-concentration.cjs', import.meta.url)), '@surfactant-rules': fileURLToPath(new URL('../shared/surfactant-rules.cjs', import.meta.url)), '@generic-first': fileURLToPath(new URL('../shared/generic-first.cjs', import.meta.url)), '@application-method': fileURLToPath(new URL('../shared/application-method.cjs', import.meta.url)), '@search-query': fileURLToPath(new URL('../shared/search-query.cjs', import.meta.url)), '@search-period': fileURLToPath(new URL('../shared/search-period.cjs', import.meta.url)), '@truck-cards': fileURLToPath(new URL('../shared/truck-cards.cjs', import.meta.url)), '@tank-sheet': fileURLToPath(new URL('../shared/tank-sheet.cjs', import.meta.url)), '@tank-options': fileURLToPath(new URL('../shared/tank-options.cjs', import.meta.url)), '@product-label': fileURLToPath(new URL('../shared/product-label.cjs', import.meta.url)), '@service-search': fileURLToPath(new URL('../shared/service-search.cjs', import.meta.url)) } },
  // Vitest reads this block. The global setup shims window.matchMedia (jsdom
  // omits it) so tests can mount the liquid-glass scene, which now renders on
  // every customer surface.
  test: {
    setupFiles: ['./src/test-setup.js'],
    // The defaults (5 s and 10 s) fail good tests on a busy machine.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    execArgv: ['--no-webstorage'],
    ...(localVitestMaxWorkers ? { maxWorkers: localVitestMaxWorkers } : {}),
    server: {
      deps: {
        inline: ['@testing-library/jest-dom'],
      },
    },
    coverage: {
      provider: 'v8',
      reporter: ['text', 'json-summary'],
      // Keep this gate on customer-app shell code with executable unit tests.
      // PortalPage remains a large mixed-responsibility module and its current
      // render tests do not justify a low, misleading repo-wide percentage.
      // Split that page before adding it here; lowering this floor to include
      // thousands of unexercised lines would turn the gate into theatre.
      // The gated files live in coverage-floor-files.json: CI's
      // `npm run test:coverage-floor` runs the tests that import one of them.
      include: coverageFloorFiles,
      // Re-measured 2026-07-17 after the #2788 UI-only revert restored the
      // pre-audit shell components (whose #2788-era tests left with the new
      // UI): 73.86 statements, 73.84 lines, 68.08 branches, 65.82 functions.
      // These rounded-down floors leave normal instrumentation variance
      // while preventing an untested regression from here.
      thresholds: {
        statements: 73,
        branches: 64,
        functions: 62,
        lines: 73,
      },
    },
  },
  // Managed runners never load VITE_* values from a copied production .env.
  envDir: process.env.WAVES_LOCAL_DEV === '1' ? '../.tmp/dev/vite-env' : undefined,
  server: {
    port: 5173,
    strictPort: true,
    // Keep Vite's default secret exclusions and also block managed dev state.
    // /@fs/ otherwise exposes workspace files outside the client directory.
    fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/.tmp/**'] },
    proxy: {
      '/api': {
        target: apiProxyTarget,
        changeOrigin: true,
      },
      '/estimate': {
        target: apiProxyTarget,
        changeOrigin: true,
        // Dev-only: browser DOCUMENT loads render the SPA estimate view
        // (EstimateViewPage) instead of proxying to the API server. The
        // server's use_v2_view fallthrough serves the SPA from client/dist,
        // which doesn't exist in dev, so proxied v2 estimates 404'd. The
        // page's /api/estimates/:token/data fetch still proxies normally.
        // To view the LEGACY server-HTML renderer in dev, hit the API
        // origin directly (e.g. localhost:3001/estimate/<token>).
        bypass(req) {
          if (req.headers.accept && req.headers.accept.includes('text/html')) return '/index.html';
        },
      },
      // Socket.io needs ws: true for the upgrade handshake. Without
      // this, the client connects to localhost:5173/socket.io/ and
      // never reaches the backend in dev. Codex P2 on PR #296.
      '/socket.io': {
        target: apiProxyTarget,
        changeOrigin: true,
        ws: true,
      },
    },
  },
  // Force esbuild to pre-bundle the CJS workspace package so Rollup receives
  // proper ESM named exports instead of a raw module.exports object. Linked
  // workspace packages are excluded from pre-bundling by default, which causes
  // Rollup's static analysis to fail with "X is not exported by …" errors.
  // See: https://vitejs.dev/config/dep-optimization-options#optimizedeps-include
  optimizeDeps: {
    include: ['@application-method', '@surfactant-rules', '@generic-first', '@estimate-copy-claims', '@estimate-monthly-average', '@estimate-call-today', '@proposal-bid', '@estimate-purchased-warranty', '@estimate-termite-scope', '@lawn-scores', '@lawn-named-weeds', '@lawn-water-card', '@legacy-visit-money-submission', '@pricing-regime-marker', '@kpi-targets', '@bid-kit-catalog', '@bid-checklist-kit-map', '@commercial-agreement-terms', '@taurus-concentration', '@tank-sheet', '@truck-cards', '@tank-options', '@product-label', '@search-query', '@search-period', '@service-search', '@waves/irrigation-runtime', '@waves/lawn-cost-floor', '@waves/report-redaction', '@waves/invoice-property-groups'],
  },
  build: {
    outDir: 'dist',
    // No production source maps: dist/ is served statically, so emitted .map
    // files (even "hidden" ones without a sourceMappingURL comment) were
    // publicly fetchable at the chunk URL + '.map' and embedded original source.
    sourcemap: false,
    chunkSizeWarningLimit: 2000,
    rollupOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: matchVendorChunk, priority: 2 },
            appSharedGroup(fileURLToPath(new URL('./index.html', import.meta.url))),
          ],
        },
      },
    },
    // Ensure @rollup/plugin-commonjs also processes the linked CJS package
    // during production builds, complementing the optimizeDeps.include above.
    commonjsOptions: {
      include: [/shared\/estimate-copy-claims\.cjs$/, /shared\/estimate-monthly-average\.cjs$/, /shared\/estimate-call-today\.cjs$/, /shared\/proposal-bid\.cjs$/, /shared\/estimate-purchased-warranty\.cjs$/, /shared\/estimate-termite-scope\.cjs$/, /shared\/lawn-scores\.cjs$/, /shared\/lawn-named-weeds\.cjs$/, /shared\/lawn-water-card\.cjs$/, /shared\/legacy-visit-money-submission\.cjs$/, /shared\/pricing-regime-marker\.cjs$/, /shared\/kpi-targets\.cjs$/, /shared\/bid-kit-catalog\.cjs$/, /shared\/bid-checklist-kit-map\.cjs$/, /shared\/commercial-agreement-terms\.cjs$/, /shared\/taurus-concentration\.cjs$/, /shared\/surfactant-rules\.cjs$/, /shared\/generic-first\.cjs$/, /shared\/application-method\.cjs$/, /shared\/search-query\.cjs$/, /shared\/tank-sheet\.cjs$/, /shared\/truck-cards\.cjs$/, /shared\/tank-options\.cjs$/, /shared\/product-label\.cjs$/, /shared\/service-search\.cjs$/, /irrigation-runtime/, /lawn-cost-floor/, /report-redaction/, /invoice-property-groups/, /node_modules/],
    },
  },
});
