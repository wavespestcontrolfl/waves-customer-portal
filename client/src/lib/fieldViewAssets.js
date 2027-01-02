// Schedule's files for one build. Field view opens the phone on Schedule, so an
// open with no signal needs its code on the phone, and the service worker
// keeps a file only once the app asked for it (see warmFieldViewLanding in
// fieldView.js). The build writes the list into index.html as JSON in this
// element (vite.config.js). Not as src or href attributes: the service worker
// reads those as the shell's own files and would make every customer's phone
// download Schedule.
export const FIELD_VIEW_ASSETS_ID = 'field-view-assets';

// The modules /admin/dispatch loads: App.jsx's route, the page inside it, and a technician's clock above that. Then
// what a tap there loads and the phone must hold with no signal too: the long completion form with the job card
// (SchedulePage.jsx), and a finished visit's own screen.
export const FIELD_VIEW_MODULES = Object.freeze([
  '/src/pages/admin/AdminDispatchPage.jsx',
  '/src/pages/admin/DispatchPageV2.jsx',
  '/src/pages/admin/SchedulePage.jsx',
  '/src/components/tech/FinishedVisitSheet.jsx',
  '/src/pages/admin/FieldNotices.jsx',
]);

// Build time: the chunk of each module, every chunk it imports statically and
// their CSS, which are the files Vite loads to open the page. Null when the
// bundle has no chunk for a module (a rename): then the page has no list and
// Field view says Schedule is not ready, rather than claiming it is.
export function fieldViewAssetFiles(bundle, base = '/') {
  const chunks = Object.values(bundle || {}).filter((item) => item?.type === 'chunk');
  const files = new Set();
  const visit = (chunk) => {
    if (!chunk || files.has(chunk.fileName)) return;
    files.add(chunk.fileName);
    for (const css of chunk.viteMetadata?.importedCss || []) files.add(css);
    for (const name of chunk.imports || []) visit(bundle[name]);
  };
  for (const id of FIELD_VIEW_MODULES) {
    const chunk = chunks.find((item) => (item.moduleIds || []).some((moduleId) => moduleId.endsWith(id)));
    if (!chunk) return null;
    visit(chunk);
  }
  return [...files].sort().map((file) => `${base}${file}`);
}

// The build step (vite.config.js). It runs last, when every chunk has its
// final name, and writes this build's list into each page it emits, so a
// page warms the files of the build it runs, never a newer deploy's.
export function fieldViewAssetsPlugin() {
  return {
    name: 'waves-field-view-assets',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(_html, ctx) {
        const files = fieldViewAssetFiles(ctx?.bundle);
        if (!files) {
          console.warn(`[waves-field-view-assets] no chunk for ${FIELD_VIEW_MODULES.join(' or ')}: Field view will say Schedule is not ready.`);
          return undefined;
        }
        return [{ tag: 'script', attrs: { type: 'application/json', id: FIELD_VIEW_ASSETS_ID }, children: JSON.stringify(files), injectTo: 'head' }];
      },
    },
  };
}

// Run time: the list this page's own build wrote, or null when the page has
// none (the dev server, or a build that could not list Schedule).
export function readFieldViewAssets(doc = typeof document === 'undefined' ? null : document) {
  try {
    const list = JSON.parse(doc?.getElementById(FIELD_VIEW_ASSETS_ID)?.textContent || 'null');
    if (!Array.isArray(list) || !list.length) return null;
    return list.every((file) => typeof file === 'string' && file.startsWith('/assets/')) ? list : null;
  } catch {
    return null;
  }
}

// Core Offline Mode route chunks for /admin/* (Schedule, Quotes, Menu).
// Emits admin-core-build-assets.json beside build-assets.json so the service
// worker can cache and verify core admin route chunks before promoting
// /__waves/admin-shell on a deploy, preventing offline reopens from missing
// lazy route dependencies.
export const ADMIN_CORE_BUILD_ASSETS_FILE = 'admin-core-build-assets.json';

export const ADMIN_CORE_MODULES = Object.freeze([
  '/src/components/AdminLayoutV2.jsx',
  '/src/pages/admin/AdminDispatchPage.jsx',
  '/src/pages/admin/DispatchPageV2.jsx',
  '/src/pages/admin/SchedulePage.jsx',
  '/src/components/tech/FinishedVisitSheet.jsx',
  '/src/pages/admin/FieldNotices.jsx',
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

// After Vite's own steps, as with the customer list (customerBuildAssets.js).
export function adminCoreBuildAssetsPlugin() {
  return {
    name: 'waves-admin-core-build-assets',
    apply: 'build',
    enforce: 'post',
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
