// Stable entry-vendor chunk boundaries for Vite/Rolldown production builds.
//
// Splitting React + React Router into an immutable vendor-react chunk shrinks
// the app entry chunk by ~54% (~431 KB -> ~199 KB) so routine app deploys do
// not bust browser/service-worker cache for React itself.
//
// Deliberately leaves native Capacitor plugins (@capacitor/*, @aparajita/*)
// ungrouped so customerBuildAssets.js still identifies them as node_modules
// package chunks via facadeModuleId, and leaves lazy heavy libraries (recharts,
// Google Maps, @dnd-kit, socket.io-client) to automatic route code-splitting so
// no circular dependency pulls charts or maps into the entry graph.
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
