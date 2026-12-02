// Core Offline Mode route chunks for /admin/* (Today, Schedule, Quotes, Menu).
// Emits admin-core-build-assets.json beside build-assets.json so the service
// worker can cache and verify core admin route chunks before promoting
// /__waves/admin-shell on a deploy, preventing offline reopens from missing
// lazy route dependencies.

export const ADMIN_CORE_BUILD_ASSETS_FILE = 'admin-core-build-assets.json';

export const ADMIN_CORE_MODULES = Object.freeze([
  '/src/components/AdminLayoutV2.jsx',
  '/src/pages/admin/TodayShell.jsx',
  '/src/pages/tech/TechHomePage.jsx',
  '/src/pages/admin/AdminDispatchPage.jsx',
  '/src/pages/admin/DispatchPageV2.jsx',
  '/src/pages/admin/EstimatesPageV2.jsx',
  '/src/pages/admin/EstimateToolViewV2.jsx',
  '/src/pages/admin/MorePage.jsx',
]);

export function adminCoreAssetFiles(bundle, base = '/') {
  const chunks = Object.values(bundle || {}).filter((item) => item?.type === 'chunk');
  const entry = chunks.find((item) => item.isEntry);
  if (!entry) return null;
  const files = new Set();
  const seen = new Set();
  const visit = (chunk) => {
    if (!chunk || seen.has(chunk.fileName)) return;
    seen.add(chunk.fileName);
    files.add(chunk.fileName);
    for (const css of chunk.viteMetadata?.importedCss || []) files.add(css);
    for (const name of chunk.imports || []) visit(bundle[name]);
  };
  visit(entry);
  for (const id of ADMIN_CORE_MODULES) {
    const chunk = chunks.find((item) => (item.moduleIds || []).some((moduleId) => moduleId.endsWith(id)));
    if (!chunk) return null;
    visit(chunk);
  }
  return [...files].sort().map((file) => `${base}${file}`);
}

export function adminCoreBuildAssetsPlugin() {
  return {
    name: 'waves-admin-core-build-assets',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = adminCoreAssetFiles(bundle);
      if (!files) {
        this.warn('no chunk for one or more admin core modules: admin-core-build-assets.json skipped.');
        return;
      }
      this.emitFile({ type: 'asset', fileName: ADMIN_CORE_BUILD_ASSETS_FILE, source: JSON.stringify(files) });
    },
  };
}
