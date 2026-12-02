// A real Vite build of a part with its own stylesheet, with the
// stylesheetRetryPlugin guard, then the preload helper that build ships, run on
// a stand-in page. Proves Vite 8's native preload helper (verified at build time
// by stylesheetRetryPlugin) retries failed stylesheets, waits on in-flight
// loads, and preserves DOM cascade order on retry.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'vite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { patchStylesheetPreload, stylesheetRetryPlugin, verifyStylesheetPreload } from './stylesheetRetry';

const dirs = [];

// A part with its own stylesheet.
const PART = {
  'entry.js': "export const loadPart = () => import('./part.js');\n",
  'part.js': "import './part.css';\nexport default 'part';\n",
  'part.css': '.part { color: teal; }\n',
};
// A part that lists two stylesheets: a shared one, then its own, which sets
// the same rule. Another part imports the shared module too, so the build
// gives it a file of its own.
const PAIR = {
  'entry.js': "export const loadPart = () => import('./part.js');\nexport const loadOther = () => import('./other.js');\n",
  'part.js': "import { shared } from './shared.js';\nimport './part.css';\nexport default `part ${shared}`;\n",
  'other.js': "import { shared } from './shared.js';\nexport default `other ${shared}`;\n",
  'shared.js': "import './shared.css';\nexport const shared = 'shared';\n",
  'shared.css': '.card { color: gray; }\n',
  'part.css': '.card { color: teal; }\n',
};

async function buildPart(plugins, files = PART) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stylesheet-retry-'));
  dirs.push(dir);
  Object.entries(files).forEach(([name, text]) => fs.writeFileSync(path.join(dir, name), text));
  await build({
    root: dir,
    configFile: false,
    logLevel: 'silent',
    plugins,
    build: {
      outDir: path.join(dir, 'dist'),
      minify: false,
      rollupOptions: {
        input: path.join(dir, 'entry.js'),
        preserveEntrySignatures: 'exports-only',
        output: { entryFileNames: 'entry.js' },
      },
    },
  });
  return pathToFileURL(path.join(dir, 'dist', 'entry.js')).href;
}

// The built entry's loader, from a copy of the entry of its own: the helper's
// record of what it loaded lives in the entry, and each test starts with none.
let copies = 0;
async function freshLoader(entry) {
  copies += 1;
  return (await import(`${entry}?copy=${copies}`)).loadPart;
}

// The page as the helper uses it: <link> elements in the head, in order,
// each firing load or error when the test says.
function standInPage() {
  const links = [];
  const find = (selector) => {
    const clauses = [...selector.matchAll(/\[(\w+)="([^"]*)"\]/g)];
    return links.find((link) => selector.startsWith('link[') && clauses.every(([, name, value]) => link[name] === value)) ?? null;
  };
  globalThis.window = { dispatchEvent: () => true };
  globalThis.document = {
    head: { appendChild: (link) => links.push(link), querySelector: find },
    getElementsByTagName: () => links,
    querySelector: find,
    createElement() {
      const listeners = {};
      const link = {
        isConnected: true,
        setAttribute() {},
        addEventListener: (type, listener) => { (listeners[type] ??= []).push(listener); },
        removeEventListener: (type, listener) => {
          if (!listeners[type]) return;
          listeners[type] = listeners[type].filter((fn) => fn !== listener);
        },
        fire: (type) => [...(listeners[type] ?? [])].forEach((listener) => listener({ type })),
        remove: () => {
          link.isConnected = false;
          const idx = links.indexOf(link);
          if (idx >= 0) links.splice(idx, 1);
        },
        replaceWith: (other) => {
          link.isConnected = false;
          other.isConnected = true;
          const idx = links.indexOf(link);
          if (idx >= 0) links.splice(idx, 1, other);
        },
      };
      return link;
    },
  };
  return () => links.filter((link) => link.rel === 'stylesheet');
}

// Whether the promise settled by the time a short wait ends: an import that
// does not wait for the stylesheet settles within it.
async function settledSoon(promise) {
  let settled = false;
  promise.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  return settled;
}

let pluginEntry;
let pairEntry;
let withPlugin;
beforeAll(async () => {
  pluginEntry = await buildPart([stylesheetRetryPlugin()]);
  pairEntry = await buildPart([stylesheetRetryPlugin()], PAIR);
}, 60000);
beforeEach(async () => {
  withPlugin = await freshLoader(pluginEntry);
});
afterEach(() => {
  delete globalThis.window;
  delete globalThis.document;
});
afterAll(() => {
  dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

test('with the plugin, the next import loads a stylesheet that failed again, and fails while it is still missing', async () => {
  const stylesheets = standInPage();
  const first = withPlugin();
  expect(stylesheets()).toHaveLength(1);
  const firstLink = stylesheets()[0];
  firstLink.fire('error');
  await expect(first).rejects.toThrow(/^Unable to preload CSS for .*\/assets\/part-.+\.css$/);
  expect(stylesheets()).toHaveLength(1);
  const second = withPlugin();
  expect(stylesheets()).toHaveLength(1);
  const secondLink = stylesheets()[0];
  expect(secondLink).not.toBe(firstLink);
  secondLink.fire('error');
  await expect(second).rejects.toThrow('Unable to preload CSS');
  const third = withPlugin();
  const thirdLink = stylesheets()[0];
  expect(thirdLink).not.toBe(secondLink);
  thirdLink.fire('load');
  await expect(third).resolves.toMatchObject({ default: 'part' });
  expect(stylesheets()).toHaveLength(1);
});

test('with the plugin, an import that lists a stylesheet still loading waits for it: it fails with it, or loads once it loads', async () => {
  const stylesheets = standInPage();
  const first = withPlugin();
  const second = withPlugin();
  expect(stylesheets()).toHaveLength(1);
  expect(await settledSoon(second)).toBe(false);
  stylesheets()[0].fire('error');
  await expect(first).rejects.toThrow('Unable to preload CSS');
  await expect(second).rejects.toThrow('Unable to preload CSS');
  const third = withPlugin();
  const fourth = withPlugin();
  expect(await settledSoon(fourth)).toBe(false);
  stylesheets()[0].fire('load');
  await expect(third).resolves.toMatchObject({ default: 'part' });
  await expect(fourth).resolves.toMatchObject({ default: 'part' });
  await expect(withPlugin()).resolves.toMatchObject({ default: 'part' });
  expect(stylesheets()).toHaveLength(1);
});

// The part's own stylesheet comes after the shared one and wins where both
// set a rule. When the shared one failed and the part's loaded, the next load
// of the shared one takes its old place, so the part's still comes after it.
test('with the plugin, a stylesheet that failed loads again in its place: a stylesheet listed after it stays after it', async () => {
  const stylesheets = standInPage();
  const loadPair = await freshLoader(pairEntry);
  const first = loadPair();
  const [shared, own] = stylesheets();
  expect(shared.href).toMatch(/\/assets\/shared-.+\.css$/);
  expect(own.href).toMatch(/\/assets\/part-.+\.css$/);
  shared.fire('error');
  own.fire('load');
  await expect(first).rejects.toThrow(`Unable to preload CSS for ${shared.href}`);
  const second = loadPair();
  const retried = stylesheets().find((link) => link !== own);
  expect(retried).toBeDefined();
  expect(retried).not.toBe(shared);
  retried.fire('load');
  await expect(second).resolves.toMatchObject({ default: 'part shared' });
  expect(stylesheets()).toEqual([retried, own]);
  expect(retried.href).toBe(shared.href);
});

test('the client build uses the plugin', async () => {
  const { default: config } = await import('../../vite.config.js');
  expect(config.plugins.flat().map((plugin) => plugin?.name)).toContain('waves-stylesheet-retry');
});

test('the build stops when the helper no longer retains the invariants, or ships without it', () => {
  expect(() => verifyStylesheetPreload('const seen = {};')).toThrow("Vite's preload helper changed");
  expect(() => patchStylesheetPreload('const seen = {};')).toThrow("Vite's preload helper changed");
  const plugin = stylesheetRetryPlugin();
  const context = { error: (message) => { throw new Error(message); } };
  const bundle = { 'assets/index.js': { type: 'chunk', code: 'new Error(`Unable to preload CSS for ${dep}`)' } };
  expect(() => plugin.generateBundle.call(context, {}, bundle)).toThrow("Vite's preload helper changed");
});
