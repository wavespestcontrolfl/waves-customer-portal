// A real Vite build with this app's own list steps (vite.config.js), on a small stand-in app whose pages share one
// stylesheet. Vite gives that stylesheet a script of its own, then drops the script and keeps the styles. A list that
// still named it kept the service worker (public/sw.js) from ever holding a whole copy of the app: every phone asked the
// server for a file that answered 404.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { build } from 'vite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import config from '../../vite.config.js';
import { CUSTOMER_BUILD_ASSETS_FILE } from './customerBuildAssets';
import { ADMIN_CORE_BUILD_ASSETS_FILE, ADMIN_CORE_MODULES } from './fieldViewAssets';

const PAGES = ['/src/pages/PortalPage.jsx', ...ADMIN_CORE_MODULES];
const LIST_STEPS = ['waves-build-assets-manifest', 'waves-customer-build-assets', 'waves-admin-core-build-assets', 'waves-precompress-assets'];
let root;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'build-asset-lists-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write('src/theme.css', '.theme { color: teal; }\n');
  write('src/main.jsx', `export const pages = [${PAGES.map((page) => `() => import('.${page.slice('/src'.length)}')`).join(', ')}];\n`);
  PAGES.forEach((page) => write(page, `import '${path.posix.relative(path.posix.dirname(page), '/src/theme.css')}';\nexport default '${page}';\n`));
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: config.plugins.flat(Infinity).filter((plugin) => LIST_STEPS.includes(plugin?.name)),
    build: { rollupOptions: { input: path.join(root, 'src/main.jsx'), preserveEntrySignatures: 'exports-only' } },
  });
});
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe("the build's lists of its own files", () => {
  it.each(['build-assets.json', CUSTOMER_BUILD_ASSETS_FILE, ADMIN_CORE_BUILD_ASSETS_FILE])('%s names only files the build kept, the shared stylesheet with them', (list) => {
    const files = JSON.parse(fs.readFileSync(path.join(root, 'dist', list), 'utf8'));
    expect(files.filter((file) => !fs.existsSync(path.join(root, 'dist', file)))).toEqual([]);
    expect(files).toContainEqual(expect.stringMatching(/^\/assets\/theme-.+\.css$/));
  });

  it('names no compressed copy, and every script and stylesheet has one that holds the same code', () => {
    const files = JSON.parse(fs.readFileSync(path.join(root, 'dist/build-assets.json'), 'utf8'));
    expect(files.filter((file) => file.endsWith('.br'))).toEqual([]);
    const code = files.filter((file) => /\.(?:js|css)$/.test(file));
    expect(code.length).toBeGreaterThan(3);
    for (const file of code) {
      const kept = path.join(root, 'dist', file);
      expect(brotliDecompressSync(fs.readFileSync(`${kept}.br`)).equals(fs.readFileSync(kept))).toBe(true);
    }
  });
});
