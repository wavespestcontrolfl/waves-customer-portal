import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { appSharedGroup, startFileOf, startModules } from './appSharedChunk';

// index.html loads main, which loads the app, a button and styles. The pages load later; both use the button.
const GRAPH = {
  'index.html': { importedIds: ['main.js'] },
  'main.js': { importedIds: ['App.jsx', 'index.css'] },
  'App.jsx': { importedIds: ['Button.jsx', 'menu.js'], dynamicallyImportedIds: ['Schedule.jsx', 'Inventory.jsx'] },
  'Button.jsx': { importedIds: ['colors.js', 'button.css'] },
  'Schedule.jsx': { importedIds: ['Button.jsx', 'day.js'], dynamicallyImportedIds: ['Sheet.jsx'] },
  'Inventory.jsx': { importedIds: ['Button.jsx'] },
  'Sheet.jsx': { importedIds: ['menu.js', 'sheet.css'] },
};
const infoOf = (id) => GRAPH[id] || null;
const fileOf = (id) => startFileOf(id, startModules('index.html', infoOf));

describe('the start of the app in files of its own', () => {
  it('puts what a later page also needs in app-shared, however deep the page is, and never the entry', () => {
    expect(['Button.jsx', 'colors.js', 'menu.js'].map(fileOf)).toEqual(['app-shared', 'app-shared', 'app-shared']);
    expect(['index.html', 'main.js', 'App.jsx'].map(fileOf)).toEqual([null, null, null]);
    expect(['Schedule.jsx', 'day.js', 'Sheet.jsx'].map(fileOf)).toEqual([null, null, null]);
  });

  it("puts every style of the start in one file, so their order is main.jsx's, and leaves a page's own", () => {
    expect(['index.css', 'button.css', 'sheet.css'].map(fileOf)).toEqual(['app-styles', 'app-styles', null]);
  });

  it('asks the build for the graph as a method of its own object', () => {
    const graph = { rows: GRAPH, getModuleInfo(id) { return this.rows[id] || null; } };
    expect(appSharedGroup('index.html').name('Button.jsx', graph)).toBe('app-shared');
  });
});

// The source files `file` loads at once: its imports, and theirs.
const SRC = fileURLToPath(new URL('..', import.meta.url));
function importedFiles(file) {
  const code = /\.jsx?$/.test(file) ? readFileSync(file, 'utf8') : '';
  return [...code.matchAll(/^\s*(?:import|export)\s+(?:[\w*{][\s\S]*?\bfrom\s*)?['"](\.[^'"]+)['"]/gm)]
    .map(([, name]) => ['', '.js', '.jsx', '/index.js'].map((end) => resolve(dirname(file), name) + end).find((path) => existsSync(path) && /\.\w+$/.test(path)))
    .filter(Boolean);
}
function loadedAtOnce(file) {
  const seen = new Set([join(SRC, file)]);
  for (const path of seen) importedFiles(path).forEach((next) => seen.add(next));
  return [...seen].map((path) => path.slice(SRC.length));
}

describe('what opens a screen', () => {
  it("Schedule's first view loads no completion form: one small import of SchedulePage.jsx brought all 360 KB of it", () => {
    const files = loadedAtOnce('pages/admin/DispatchPageV2.jsx');
    expect(files.length).toBeGreaterThan(200);
    expect(files).not.toContain('pages/admin/SchedulePage.jsx');
    expect(files).not.toContain('components/tech/FastCompleteReport.jsx');
  });

  it.each(['components/tech/FastCompleteSheet.jsx', 'pages/admin/ProtocolReferenceTabV2.jsx'])('%s loads without the long completion form', (file) => {
    expect(loadedAtOnce(file)).not.toContain('pages/admin/SchedulePage.jsx');
  });

  it('nothing but App.jsx, with import(), loads the table of every page', () => {
    for (const file of ['components/AdminLayoutV2.jsx', 'pages/admin/DispatchPageV2.jsx', 'App.jsx']) {
      expect(loadedAtOnce(file)).not.toContain('pages/adminRouteLoaders.js');
    }
  });
});
