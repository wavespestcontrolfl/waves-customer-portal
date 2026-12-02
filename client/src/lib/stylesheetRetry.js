// Build time: verifies Vite's preload helper preserves Waves' stylesheet retry
// and concurrency invariants. Prior to Vite 8, Vite's preload helper marked a
// stylesheet as seen when preloading started and skipped subsequent imports even
// while still loading or after failing, so this plugin patched the helper at
// build time.
//
// Vite 8 implements both invariants upstream via `preloadOnce` (reusing
// `seen[href]` while in flight and deleting it on error) and `failedCssLinks`
// (replacing failed `<link>` elements in place via `failedCssLink.replaceWith`
// so CSS cascade order is preserved). This plugin fails the build if Vite's
// preload helper ever drops those invariants.

export const PRELOAD_HELPER_ID = '\0vite/preload-helper.js';

const CHANGED = "Vite's preload helper changed: client/src/lib/stylesheetRetry.js cannot patch how it loads a stylesheet.";

// Required invariants in Vite's preload helper:
// 1. Concurrent imports await the in-flight promise (`seen[href]`)
// 2. Failed preloads delete `seen[href]` so the next import retries
// 3. Failed CSS `<link>` nodes are tracked in `failedCssLinks[dep.href]`
// 4. Retries replace the failed `<link>` in place (`replaceWith`) to preserve cascade order
const REQUIRED_PATTERNS = [
  /if\s*\(\s*href\s+in\s+seen\s*\)\s*return\s+seen\[href\]\s*;?/,
  /delete\s+seen\[href\]\s*;?/,
  /failedCssLinks\[dep\.href\]\s*=\s*link\s*;?/,
  /failedCssLink[\s\S]{0,40}failedCssLink\.replaceWith\(\s*link\s*\)/,
];

// Verify Vite's preload helper retains all required invariants; throws if missing.
export function verifyStylesheetPreload(code) {
  const missing = REQUIRED_PATTERNS.some((pattern) => !pattern.test(code));
  if (missing) throw new Error(CHANGED);
  return code;
}

export const patchStylesheetPreload = verifyStylesheetPreload;

export function stylesheetRetryPlugin() {
  let verified = false;
  return {
    name: 'waves-stylesheet-retry',
    apply: 'build',
    transform(code, id) {
      if (id !== PRELOAD_HELPER_ID) return null;
      verifyStylesheetPreload(code);
      verified = true;
      return null;
    },
    generateBundle(_options, bundle) {
      const shipped = Object.values(bundle).some((item) => item.type === 'chunk' && item.code.includes('Unable to preload CSS'));
      if (shipped && !verified) this.error(CHANGED);
    },
  };
}
