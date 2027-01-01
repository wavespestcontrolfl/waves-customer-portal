import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { FIELD_VIEW_ASSETS_ID } from './lib/fieldViewAssets';

const source = fs.readFileSync(path.resolve(process.cwd(), 'public/sw.js'), 'utf8');

// Claim ids without the provisional marker: tests that only care THAT a build
// claims an entry, not whether the claim was read off a shell or inferred.
const claimIds = response => response.headers.get('x-waves-build').split(',').map(t => t.replace(/^~/, ''));

// Minimal Cache API double: URL-keyed, enough for the shell-refresh path.
function fakeCache() {
  const store = new Map();
  const asRequest = (key) => (typeof key === 'string' ? { url: `https://portal.test${key}` } : key);
  // Like the browser: an entry whose response says "Vary: Origin" answers only a request with the
  // Origin header it was stored with, unless the caller ignores Vary.
  const origins = new Map();
  const originOf = (key) => asRequest(key).headers?.get('origin') ?? null;
  const variesFrom = (hit, key) => /\borigin\b/i.test(hit?.headers?.get?.('vary') || '') && (origins.get(asRequest(key).url) ?? null) !== originOf(key);
  return {
    store,
    gate: null, // a test may park keys() (the prune's first step) on a promise
    // Like the browser, every match hands out a fresh Response over the
    // stored body — the caller's text()/clone() never lock the stored copy.
    matchGate: null, // a test may park match() (the asset batch's first step)
    async match(key, { ignoreVary = false } = {}) {
      if (this.matchGate) await this.matchGate;
      const hit = store.get(asRequest(key).url);
      return !ignoreVary && variesFrom(hit, key) ? undefined : hit && hit.clone();
    },
    deleteGate: null, // a test may park delete() (the prune's last step)
    failPut: null, // a test may make put() reject for some URLs (quota)
    putGate: null, // a test may park put() for some URLs on a promise
    async put(key, response) {
      const url = asRequest(key).url;
      if (this.putGate) { const gate = this.putGate(url); if (gate) await gate; }
      if (this.failPut && this.failPut(url)) { const e = new Error('Quota exceeded'); e.name = 'QuotaExceededError'; throw e; }
      // The real put reads the whole body before it stores: a stalled one hangs here.
      if (response.body && response.body.gate) await response.body.gate;
      origins.set(url, originOf(key));
      store.set(url, response);
    },
    async delete(key) { if (this.deleteGate) await this.deleteGate; return store.delete(asRequest(key).url); },
    async keys() { if (this.gate) await this.gate; return [...store.keys()].map(url => ({ url })); },
  };
}

// Response double with the surface the worker touches: ok/status, headers,
// body, clone(), text(), json(). `new Response(body, init)` in the sandbox builds the
// same shape, so tagWithBuild's re-wrap round-trips through it.
class FakeResponse {
  constructor(body, init = {}) {
    this.status = init.status ?? 200;
    this.ok = this.status >= 200 && this.status < 300;
    this.statusText = init.statusText || '';
    this.headers = new Headers(init.headers);
    this.body = body;
    this.bodyUsed = false;
    // A fetched response keeps its URL, through clone() and Cache Storage; one
    // the worker builds has none. Only a test passes `url`, for the first kind.
    this.url = init.url || '';
    this.redirected = Boolean(init.redirected);
  }
  clone() {
    // The real Response throws once its body is locked by a consumer.
    if (this.bodyUsed) throw new TypeError('Response body is already used');
    return new this.constructor(this.body, { status: this.status, statusText: this.statusText, headers: this.headers, gate: this.gate, url: this.url, redirected: this.redirected });
  }
  async text() {
    if (this.gate) await this.gate;
    // A body that sends its headers and then never ends (see StalledBody).
    if (this.body && this.body.gate) await this.body.gate;
    this.bodyUsed = true;
    return this.body instanceof ArrayBuffer ? new TextDecoder().decode(this.body) : String(this.body);
  }
  async arrayBuffer() { return new TextEncoder().encode(await this.text()).buffer; }
  async json() { return JSON.parse(await this.text()); }
}
// A response whose body read is parked on a promise the test releases.
class GatedResponse extends FakeResponse {
  constructor(body, init = {}) { super(body, init); this.gate = init.gate; }
}
// A body the test parks on a promise. Used as `body`, it stalls whoever reads it.
class StalledBody {
  constructor(gate = new Promise(() => {})) { this.gate = gate; }
  toString() { return 'stalled body'; }
}
const fakeResponse = (body, ok = true) => new FakeResponse(body, { status: ok ? 200 : 500 });
const gatedResponse = (body, gate) => new GatedResponse(body, { gate });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

// Evaluate the worker in a sandbox whose fetch() serves any /assets/* URL, and
// hand back the functions the shell-refresh path is built from plus a way to
// drive the fetch handler the way the browser would.
// Web Locks double shared between worker instances: one chain per name.
function fakeLocks() {
  const chains = new Map();
  return {
    request(name, fn) {
      const prev = chains.get(name) || Promise.resolve();
      const run = prev.then(fn);
      chains.set(name, run.catch(() => {}));
      return run;
    },
  };
}

function loadWorker(cache, { locks, cacheNames = [], cachesByName = {}, now, clientList = [], badgeApi = {} } = {}) {
  const listeners = {};
  const names = new Set([...cacheNames, ...Object.keys(cachesByName)]);
  const workerClients = {
    claim: vi.fn(async () => {}),
    openWindow: vi.fn(async () => {}),
    matchAll: async () => clientList,
  };
  const showNotification = vi.fn(async () => {});
  const skipWaiting = vi.fn(async () => {});
  const sandbox = {
    self: {
      addEventListener(name, fn) { listeners[name] = fn; },
      navigator: { ...badgeApi, ...(locks ? { locks } : {}) }, location: { origin: 'https://portal.test' },
      registration: { showNotification },
      skipWaiting, clients: workerClients,
    },
    caches: {
      names,
      async open(name) { if (cachesByName[name]) return cachesByName[name]; names.add(name); return cache; },
      async keys() { return [...names]; },
      async delete(name) { return names.delete(name); },
    },
    Request: class { constructor(url, init = {}) { this.url = url; this.cache = init.cache; } },
    // A test may freeze the clock the worker reads, so two instances can
    // start within the same Date.now() tick on purpose.
    Date: now ? class extends Date { static now() { return now(); } } : Date,
    Response: FakeResponse,
    Headers,
    URL,
    fetch: async (request) => fakeResponse(`asset:${request.url}`),
    // Looked up when called, so a test's fake timers (installed before the
    // worker loads or after) drive the slow-network timer.
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (timer) => clearTimeout(timer),
    clients: workerClients,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${source}\n;this.__exports = { cacheCompleteShellResponse, pruneStaleAssets, buildIdOf, shellAssetUrls };`, sandbox);
  // Simulate the page requesting a URL: returns the handler's response after
  // its extend-lifetime work has settled (unless the caller wants to hold it).
  async function dispatchFetch(pathname, { mode = 'no-cors', settle = true, method = 'GET', headers } = {}) {
    const pending = [];
    let responded;
    listeners.fetch({
      request: { url: `https://portal.test${pathname}`, method, mode, headers: new Headers(headers), destination: mode === 'navigate' ? 'document' : 'script' },
      respondWith(promise) { responded = promise; },
      waitUntil(promise) { pending.push(promise); },
    });
    const response = await responded;
    if (settle) await Promise.all(pending);
    return { response, settled: () => Promise.all(pending) };
  }
  const setFetch = (fn) => { sandbox.fetch = fn; };
  // Fire the install event and resolve when its extend-lifetime work settles.
  async function dispatchInstall() {
    const pending = [];
    listeners.install({ waitUntil(promise) { pending.push(promise); } });
    await Promise.all(pending);
  }
  async function dispatchActivate() {
    const pending = [];
    listeners.activate({ waitUntil(promise) { pending.push(promise); } });
    await Promise.all(pending);
  }
  async function dispatchPush(data) {
    const pending = [];
    listeners.push({
      data: { json: () => data },
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.all(pending);
  }
  async function dispatchNotificationClick(data) {
    const pending = [];
    const close = vi.fn();
    listeners.notificationclick({
      notification: { data, close },
      waitUntil(promise) { pending.push(promise); },
    });
    await Promise.all(pending);
    return close;
  }
  return {
    ...sandbox.__exports, dispatchFetch, setFetch, dispatchInstall, dispatchActivate, dispatchPush,
    dispatchNotificationClick, showNotification, skipWaiting, workerClients, cacheNames: names,
  };
}

const shellHtml = (assets) => `<html><head>${assets.map(a => `<script src="${a}"></script>`).join('')}</head></html>`;
// A build's published file list, plus a fetch double that serves it for the
// named shell. `owns` defaults to exactly the shell's own hashed assets.
const manifestOf = (cache, buildId) => cache.match(`/__waves/manifest/${buildId}`);
const serveBuild = (shellAssets, owns = shellAssets) => async (request) => {
  if (request.url.includes('/build-assets.json')) return fakeResponse(JSON.stringify(owns));
  if (request.mode === 'navigate') return fakeResponse(shellHtml(shellAssets));
  return fakeResponse(`asset:${request.url}`);
};
const cachedAssets = async (cache) => (await cache.keys()).map(r => new URL(r.url).pathname).filter(p => p.startsWith('/assets/')).sort();

describe('customer service-worker update contract', () => {
  // Field view writes Today's files into index.html for the page to warm
  // (src/lib/fieldViewAssets.js). The worker must not read that list as the
  // shell's own files, or every phone would download Today with each deploy.
  it('does not read the Field view file list in index.html as shell files', () => {
    const worker = loadWorker(fakeCache());
    const files = ['/assets/TodayShell-b2.js', '/assets/TechHomePage-d4.css'];
    const html = '<head><script type="module" crossorigin src="/assets/index-a1.js"></script>'
      + `<script type="application/json" id="${FIELD_VIEW_ASSETS_ID}">${JSON.stringify(files)}</script></head>`;
    expect([...worker.shellAssetUrls(html)]).toEqual(['/assets/index-a1.js']);
  });

  it('reloads shell assets and finishes their writes before replacing the shell or activating', async () => {
    const cache = fakeCache();
    const previous = shellHtml(['/assets/index-OLD.js']);
    await cache.put('/', fakeResponse(previous));
    const worker = loadWorker(cache);
    const assets = ['/assets/index-NEW.js', '/assets/index-NEW.css'];
    const fetch = vi.fn(async request => fakeResponse(request.url === '/' ? shellHtml(assets) : 'asset'));
    worker.setFetch(fetch);
    let releaseWrite;
    const gate = new Promise(resolve => { releaseWrite = resolve; });
    let writeStarted;
    const started = new Promise(resolve => { writeStarted = resolve; });
    cache.putGate = url => {
      if (url.endsWith('/index-NEW.css')) { writeStarted(); return gate; }
      return null;
    };

    const install = worker.dispatchInstall();
    try {
      await started;
      expect(await (await cache.match('/')).text()).toBe(previous);
      expect(worker.skipWaiting).not.toHaveBeenCalled();
      for (const url of ['/', ...assets]) expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ url, cache: 'reload' }));
    } finally {
      releaseWrite();
      await install;
    }
    expect(await (await cache.match('/')).text()).toBe(shellHtml(assets));
    for (const asset of assets) expect(await cache.match(asset)).toBeTruthy();
    expect(worker.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('uses cache lock names shared with previously installed workers', async () => {
    // Two instances of this source alone cannot catch a uniform rename that
    // stops coordinating with the older worker still serving an open page.
    const locks = fakeLocks();
    const request = vi.spyOn(locks, 'request');
    const worker = loadWorker(fakeCache(), { locks });
    await worker.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    expect(request).toHaveBeenCalledWith('waves-shell-refresh', expect.any(Function));
    expect(request).toHaveBeenCalledWith('waves-asset-writes', expect.any(Function));
  });

  it('waits for every started asset write before rolling back a failed install', async () => {
    const cache = fakeCache();
    const previous = shellHtml(['/assets/index-OLD.js']);
    await cache.put('/', fakeResponse(previous));
    const worker = loadWorker(cache);
    worker.setFetch(async request => fakeResponse(request.url === '/' ? shellHtml(['/assets/fail.js', '/assets/slow.js']) : 'asset'));
    let releaseWrite;
    const gate = new Promise(resolve => { releaseWrite = resolve; });
    let writeStarted;
    const started = new Promise(resolve => { writeStarted = resolve; });
    const put = cache.put.bind(cache);
    cache.put = async (key, response) => {
      if (key === '/assets/fail.js') throw new TypeError('Asset write failed');
      if (key === '/assets/slow.js') { writeStarted(); await gate; }
      return put(key, response);
    };
    let settled = false;
    const install = worker.dispatchInstall().catch(err => err).finally(() => { settled = true; });
    try {
      await started;
      await tick();
      expect(settled).toBe(false);
      expect(await (await cache.match('/')).text()).toBe(previous);
      expect(worker.skipWaiting).not.toHaveBeenCalled();
    } finally {
      releaseWrite();
      await install;
    }
    expect((await install).message).toBe('Asset write failed');
    expect(await cachedAssets(cache)).toEqual([]);
    expect(await (await cache.match('/')).text()).toBe(previous);
    expect(worker.skipWaiting).not.toHaveBeenCalled();
  });

  it('activates by sweeping only stale Waves buckets and preserving current, badge, and unrelated caches', async () => {
    const worker = loadWorker(fakeCache(), { cacheNames: [
      'waves-v10-admin-activation-stable', 'waves-customer-v11-shell-atomic',
      'waves-customer-v12-shell-pruned', 'waves-customer-v13-private-links', 'waves-badge-state', 'another-app-cache',
    ] });
    await worker.dispatchActivate();
    expect([...worker.cacheNames].sort()).toEqual([
      'another-app-cache', 'waves-badge-state', 'waves-customer-v13-private-links',
    ]);
    expect(worker.workerClients.claim).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['/admin/?tab=inbox#latest', '/admin/?tab=inbox#latest'],
    ['https://portal.test/tech/?day=today#route', '/tech/?day=today#route'],
    ['https://outside.test/admin/', '/'],
    ['//outside.test/admin/', '/'],
    ['https://portal.test.outside.test/admin/', '/'],
    ['javascript:alert(1)', '/'],
    ['https://[invalid', '/'],
    [undefined, '/'],
  ])('constrains pushed notification URL %s through click navigation to %s', async (url, destination) => {
    const worker = loadWorker(fakeCache());
    await worker.dispatchPush({ title: 'New activity', url });
    expect(worker.showNotification).toHaveBeenCalledTimes(1);
    expect(worker.showNotification).toHaveBeenCalledWith('New activity', expect.objectContaining({ data: { url: destination } }));
    const close = await worker.dispatchNotificationClick(worker.showNotification.mock.calls[0][1].data);
    expect(close).toHaveBeenCalledTimes(1);
    expect(worker.workerClients.openWindow).toHaveBeenCalledTimes(1);
    expect(worker.workerClients.openWindow).toHaveBeenCalledWith(destination);
  });

  it('sets positive unread badges and clears zero without Web Locks support', async () => {
    const badgeApi = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    const worker = loadWorker(fakeCache(), { badgeApi });
    await worker.dispatchPush({ badge: 3 });
    expect(badgeApi.setAppBadge).toHaveBeenCalledTimes(1);
    expect(badgeApi.setAppBadge).toHaveBeenCalledWith(3);
    expect(badgeApi.clearAppBadge).not.toHaveBeenCalled();
    await worker.dispatchPush({ badge: 0 });
    expect(badgeApi.setAppBadge).toHaveBeenCalledTimes(1);
    expect(badgeApi.clearAppBadge).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, null, '3', true, 1.5, NaN, Infinity])('ignores non-integer badge %s while still showing the notification', async badge => {
    const badgeApi = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    const worker = loadWorker(fakeCache(), { badgeApi });
    await worker.dispatchPush({ badge, badgeAt: 100 });
    expect(badgeApi.setAppBadge).not.toHaveBeenCalled();
    expect(badgeApi.clearAppBadge).not.toHaveBeenCalled();
    expect(worker.showNotification).toHaveBeenCalledTimes(1);
  });

  it('still shows a notification when the Badging API is unavailable', async () => {
    const worker = loadWorker(fakeCache());
    await worker.dispatchPush({ badge: 3, badgeAt: 100 });
    expect(worker.showNotification).toHaveBeenCalledTimes(1);
    expect(worker.cacheNames.has('waves-badge-state')).toBe(false);
  });

  it('preserves badge ordering through activation and restart, including equal stamps and a newer clear', async () => {
    const badgeCache = fakeCache();
    const badgeApi = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    const options = { badgeApi, locks: fakeLocks(), cachesByName: { 'waves-badge-state': badgeCache } };
    const first = loadWorker(fakeCache(), options);
    await first.dispatchPush({ badge: 4, badgeAt: 200 });
    await first.dispatchActivate();
    expect(first.cacheNames.has('waves-badge-state')).toBe(true);
    const restarted = loadWorker(fakeCache(), options);
    for (const [badge, badgeAt] of [[9, 100], [3, 200], [4, 200]]) await restarted.dispatchPush({ badge, badgeAt });
    expect(badgeApi.setAppBadge.mock.calls).toEqual([[4]]);
    await restarted.dispatchPush({ badge: 6, badgeAt: 200 });
    expect(badgeApi.setAppBadge.mock.calls).toEqual([[4], [6]]);
    await restarted.dispatchPush({ badge: 0, badgeAt: 201 });
    await restarted.dispatchPush({ badge: 8, badgeAt: 200 });
    expect(badgeApi.clearAppBadge).toHaveBeenCalledTimes(1);
    expect(badgeApi.setAppBadge.mock.calls).toEqual([[4], [6]]);
    expect(await (await badgeCache.match('/__badge-seq')).json()).toEqual({ seq: 201, count: 0 });
  });

  it('omits vibration for muted alerts and keeps the normal vibration for audible alerts', async () => {
    const worker = loadWorker(fakeCache());
    await worker.dispatchPush({ title: 'Estimate accepted', silent: true, vibrate: [100] });
    const options = worker.showNotification.mock.calls[0][1];
    expect(options.silent).toBe(true);
    expect(options).not.toHaveProperty('vibrate');
    await worker.dispatchPush({ title: 'Reminder' });
    expect(worker.showNotification.mock.calls[1][1].vibrate).toEqual([200, 100, 200]);
  });

  it('waits for the page badge lock so a delayed push cannot undo a newer page clear', async () => {
    const locks = fakeLocks();
    const badgeCache = fakeCache();
    const badgeApi = { setAppBadge: vi.fn(async () => {}), clearAppBadge: vi.fn(async () => {}) };
    const worker = loadWorker(fakeCache(), { locks, badgeApi, cachesByName: { 'waves-badge-state': badgeCache } });
    let releasePage;
    const pageGate = new Promise(resolve => { releasePage = resolve; });
    // NotificationBell's page path uses this same lock, cache and key.
    const pageClear = locks.request('waves-badge', async () => {
      await pageGate;
      await badgeCache.put('/__badge-seq', fakeResponse(JSON.stringify({ seq: 200, count: 0 })));
    });
    const push = worker.dispatchPush({ badge: 5, badgeAt: 100 });
    try {
      await tick();
      expect(badgeApi.setAppBadge).not.toHaveBeenCalled();
    } finally {
      releasePage();
      await Promise.all([pageClear, push]);
    }
    expect(badgeApi.setAppBadge).not.toHaveBeenCalled();
    expect(badgeApi.clearAppBadge).not.toHaveBeenCalled();
    expect(await (await badgeCache.match('/__badge-seq')).json()).toEqual({ seq: 200, count: 0 });
  });

  it('asks visible pages to refresh their unread counts after a push', async () => {
    const cache = fakeCache();
    const visible = { visibilityState: 'visible', postMessage: vi.fn() };
    const hidden = { visibilityState: 'hidden', postMessage: vi.fn() };
    const { dispatchPush } = loadWorker(cache, { clientList: [visible, hidden] });

    await dispatchPush({ title: 'New activity' });

    expect(visible.postMessage).toHaveBeenCalledWith({ type: 'waves:push-received' });
    expect(hidden.postMessage).not.toHaveBeenCalled();
  });
});

describe('service-worker private link pages', () => {
  // A job-offer URL is the applicant's private signing link. The worker never
  // handles it, in any request mode: nothing stored (a stored response or
  // request keeps its URL), and no offline shell served in its place (that
  // shell carries another page's headers, without no-referrer).
  const token = 'a'.repeat(64);
  const offerPaths = [`/careers/offer/${token}`, `/Careers/Offer/${token}/`, `/careers/%6Fffer/${token}`, `/careers/offer/${token}//`];

  it('leaves a job-offer URL to the browser in every request mode, online and offline', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    setFetch(serveBuild(['/assets/index-AAA.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    const before = await (await cache.match('/')).text();
    expect(before).toContain('index-AAA');
    setFetch(serveBuild(['/assets/index-BBB.js']));
    for (const offerPath of offerPaths) {
      for (const mode of ['navigate', 'cors']) {
        const { response } = await dispatchFetch(offerPath, { mode });
        expect(response).toBeUndefined(); // no respondWith: the browser fetches it
      }
    }
    setFetch(async () => { throw new TypeError('Failed to fetch'); }); // offline
    for (const offerPath of offerPaths) {
      const { response } = await dispatchFetch(offerPath, { mode: 'navigate' });
      expect(response).toBeUndefined(); // never the cached shell of another page
    }
    expect(await (await cache.match('/')).text()).toBe(before);
    expect([...cache.store.keys()].some(url => /careers/i.test(url))).toBe(false);
  });

  it('leaves a new-home postcard page (/h/<token>) to the browser in every mode, online and offline', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    setFetch(serveBuild(['/assets/index-AAA.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    const homeToken = '0123456789abcdef0123456789abcdef';
    const homePaths = [`/h/${homeToken}`, `/H/${homeToken}/`, `/%68/${homeToken}`, `//h/${homeToken}`];
    for (const mode of ['navigate', 'cors']) {
      for (const path of homePaths) expect((await dispatchFetch(path, { mode })).response).toBeUndefined();
    }
    setFetch(async () => { throw new TypeError('Failed to fetch'); }); // offline
    for (const path of homePaths) expect((await dispatchFetch(path, { mode: 'navigate' })).response).toBeUndefined();
    expect([...cache.store.keys()].some(url => url.includes(homeToken))).toBe(false);
  });

  // The server routes /API/ as /api/, so an offer read in another letter case
  // returns the applicant's offer, with the token in its URL.
  it('leaves an API call in any letter case to the browser', async () => {
    const cache = fakeCache();
    const worker = loadWorker(cache);
    worker.setFetch(async () => fakeResponse('{"state":"open"}'));
    for (const path of [`/API/public/careers/offer/${token}`, `/aPi/public/careers/offer/${token}`, `/api/public/careers/offer/${token}`]) {
      for (const mode of ['cors', 'same-origin', 'no-cors']) {
        const { response } = await worker.dispatchFetch(path, { mode });
        expect(response).toBeUndefined(); // no respondWith: the browser fetches it
      }
    }
    expect([...cache.store.keys()]).toEqual([]);
  });

  // The worker on main stores each page it opens as the shell, and any other
  // same-origin GET under its URL, so its bucket can hold the link. This
  // worker's bucket has a new name, so the activate sweep drops that bucket
  // whole, before this worker claims a page.
  it('drops the bucket an older worker filled, offer links and all, before it claims a page', async () => {
    const older = fakeCache();
    for (const key of ['/', ...offerPaths, `/API/public/careers/offer/${token}`, '/manifest.json']) {
      await older.put(key, new FakeResponse('stored', { url: `https://portal.test/careers/offer/${token}` }));
    }
    const worker = loadWorker(fakeCache(), {
      cachesByName: { 'waves-customer-v12-shell-pruned': older },
      cacheNames: ['waves-customer-v13-private-links', 'waves-badge-state'],
    });
    let namesAtClaim = null;
    worker.workerClients.claim.mockImplementation(async () => { namesAtClaim = [...worker.cacheNames].sort(); });
    await worker.dispatchActivate();
    expect(namesAtClaim).toEqual(['waves-badge-state', 'waves-customer-v13-private-links']);
  });

  // A sweep can fail, and an older worker's last shell refresh, in flight at
  // the takeover, can open its bucket again after the sweep. Each page load
  // drops such a bucket, and never this worker's or a newer installer's.
  it('drops an older bucket a page load finds, an offer page included, and keeps its own and newer ones', async () => {
    const worker = loadWorker(fakeCache(), { cacheNames: ['waves-customer-v13-private-links', 'waves-badge-state'] });
    worker.setFetch(serveBuild(['/assets/index-AAA.js']));
    await worker.dispatchActivate();
    worker.cacheNames.add('waves-customer-v12-shell-pruned');
    worker.cacheNames.add('waves-customer-v14-next'); // a newer worker installing
    const { response } = await worker.dispatchFetch(offerPaths[1], { mode: 'navigate' });
    expect(response).toBeUndefined(); // still left to the browser
    expect([...worker.cacheNames].sort()).toEqual(['waves-badge-state', 'waves-customer-v13-private-links', 'waves-customer-v14-next']);
    worker.cacheNames.add('waves-v10-admin-activation-stable');
    worker.cacheNames.add('waves-customer-v9-old');
    await worker.dispatchFetch('/dashboard', { mode: 'navigate' });
    expect([...worker.cacheNames].sort()).toEqual(['waves-badge-state', 'waves-customer-v13-private-links', 'waves-customer-v14-next']);
  });

  // A stored response keeps the URL it came from and a stored request keeps
  // its own, so the link could sit in a query, a fragment or a redirect's
  // target. The worker stores no such URL: every entry is rebuilt without its
  // URL, under a key with no query or fragment, and a redirected response is
  // served but not stored.
  it('stores no URL that could carry the link: no query or fragment key, no response URL, no redirected response', async () => {
    const cache = fakeCache();
    const worker = loadWorker(cache);
    const nested = [`/careers/./offer/${token}`, `/careers/x/../offer/${token}`, `/Careers/Offer/${token}`];
    for (const [i, inner] of nested.entries()) {
      const path = `/login?next=${encodeURIComponent(inner)}`;
      worker.setFetch(async (request) => (String(request.url).includes('/assets/')
        ? fakeResponse('asset')
        : new FakeResponse(shellHtml([`/assets/index-${i}.js`]), { url: `https://portal.test${path}` })));
      const { response } = await worker.dispatchFetch(path, { mode: 'navigate' });
      expect(response.url).toBe(`https://portal.test${path}`); // the page still loads
    }
    expect(await (await cache.match('/')).text()).toContain('index-2');
    // A shell whose asset answers with a redirect is not stored either.
    worker.setFetch(async (request) => (String(request.url).includes('/assets/')
      ? new FakeResponse('asset', { url: `https://portal.test/careers/offer/${token}`, redirected: true })
      : fakeResponse(shellHtml(['/assets/index-9.js']))));
    await worker.dispatchFetch('/dashboard', { mode: 'navigate' });
    expect(await (await cache.match('/')).text()).toContain('index-2');
    // Nor a shell that itself answers with a redirect: its page is another URL's. It is served; the shell stays.
    worker.setFetch(async (request) => (String(request.url).includes('/assets/')
      ? fakeResponse('asset')
      : new FakeResponse(shellHtml(['/assets/index-8.js']), { url: `https://portal.test/careers/offer/${token}`, redirected: true })));
    const redirected = await worker.dispatchFetch('/dashboard', { mode: 'navigate' });
    expect(redirected.response.redirected).toBe(true);
    await tick();
    expect(await (await cache.match('/')).text()).toContain('index-2');
    // Nor a shell whose asset reference is not a plain /assets/ path: each reference becomes a cache key.
    for (const ref of [
      `/assets/index-7.js?next=/careers/offer/${token}`, `/assets/index-7.js#/careers/offer/${token}`,
      `/assets/../careers/offer/${token}`, `/assets/%2e%2e/careers/offer/${token}`, `/assets/careers/offer/${token}`,
    ]) {
      worker.setFetch(async (request) => (String(request.url).includes('/assets/') ? fakeResponse('asset') : fakeResponse(shellHtml([ref]))));
      await worker.dispatchFetch('/dashboard', { mode: 'navigate' });
      await tick();
      expect(await (await cache.match('/')).text()).toContain('index-2');
    }
    for (const inner of nested) {
      for (const path of [`/go?next=${inner}`, `/assets/chunk.js?next=${inner}`, `/manifest.json#${inner}`]) {
        const { response } = await worker.dispatchFetch(path, { mode: 'cors' });
        expect(response).toBeUndefined(); // no respondWith: the browser fetches it
      }
    }
    const offerUrl = `https://portal.test/careers/offer/${token}`;
    worker.setFetch(async () => new FakeResponse('body', { url: offerUrl, redirected: true }));
    for (const path of ['/images/go-1.png', '/assets/chunk-1.js']) {
      const { response } = await worker.dispatchFetch(path, { mode: 'cors' });
      expect(response.url).toBe(offerUrl); // served, not stored
    }
    // Only a plain static file path is a key. Any other path is left to the browser, so an offer link encoded inside
    // it (dotted or not) or a token used as a file name never becomes a key.
    worker.setFetch(async () => fakeResponse('body'));
    for (const path of [
      `/go/careers%2Fx%2F..%2Foffer%2F${token}`, `/images/careers%2F..%2Fcareers%2Foffer%2F${token}.png`,
      `/images/${token}.png`, `/assets/x%2Fcareers%2Foffer%2F${token}.js`, '/go/1',
    ]) {
      const { response } = await worker.dispatchFetch(path, { mode: 'cors' });
      expect(response).toBeUndefined();
    }
    worker.setFetch(async () => new FakeResponse('{}', { url: 'https://portal.test/manifest.json' }));
    await worker.dispatchFetch('/manifest.json', { mode: 'cors' });
    await tick();
    const keys = [...cache.store.keys()].map(url => url.replace('https://portal.test', ''));
    expect(keys.filter(key => !/^\/assets\/index-\d\.js$/.test(key)).sort()).toEqual(['/', '/__waves/customer-shell', '/manifest.json']);
    expect([...cache.store.values()].map(response => response.url).filter(Boolean)).toEqual([]);
  });

  it('still serves and refreshes the shell for every other page', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    setFetch(serveBuild(['/assets/index-AAA.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    setFetch(serveBuild(['/assets/index-BBB.js']));
    const { response } = await dispatchFetch('/careers/offers', { mode: 'navigate' });
    expect(response.ok).toBe(true);
    expect(await (await cache.match('/')).text()).toContain('index-BBB');
    setFetch(async () => { throw new TypeError('Failed to fetch'); });
    const { response: offline } = await dispatchFetch('/careers/offers', { mode: 'navigate' });
    expect(await offline.text()).toContain('index-BBB');
  });
});

describe('service-worker shell refresh keeps the asset cache bounded to two builds', () => {
  it('keeps the current and previous build, page chunks included, and prunes everything older', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js', '/assets/index-AAA.css'])));
    // A page chunk of build AAA, loaded on use through the /assets/ branch.
    await dispatchFetch('/assets/DashboardPageV2-AAA.js');
    // An icon cached by the network-first branch — not an /assets/ entry, must survive.
    await cache.put('/waves-logo.png', fakeResponse('png'));

    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js', '/assets/index-AAA.css'])));
    // A page chunk loaded for BBB.
    await dispatchFetch('/assets/DashboardPageV2-BBB.js');

    // Codex pre-push P1s: a tab still running AAA must keep its entry chunk
    // AND its page chunks after BBB ships, so the whole previous generation
    // is retained — chunks are tagged with their build, not guessed from HTML.
    expect(await cachedAssets(cache)).toEqual([
      '/assets/DashboardPageV2-AAA.js', '/assets/DashboardPageV2-BBB.js',
      '/assets/index-AAA.css', '/assets/index-AAA.js', '/assets/index-BBB.js',
    ]);
    expect(await cache.match('/waves-logo.png')).toBeTruthy();

    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js', '/assets/index-CCC.css'])));

    // Two deploys later AAA is dead weight (index-AAA.css was re-tagged as
    // BBB's when BBB's shell referenced it); BBB is the retained generation.
    expect(await cachedAssets(cache)).toEqual([
      '/assets/DashboardPageV2-BBB.js', '/assets/index-AAA.css', '/assets/index-BBB.js',
      '/assets/index-CCC.css', '/assets/index-CCC.js',
    ]);
  });

  it('serializes overlapping refreshes so the stored shell always has its assets', async () => {
    // Codex pre-push P1: refresh A (old build) and refresh B (new build) in
    // flight together. Unserialized, both store their shell, then A's prune
    // deletes B's assets and B's prune deletes A's — leaving '/' pointing
    // at an entry script that is gone. The gate parks both prunes so they
    // would run back-to-back after both shells were written.
    const cache = fakeCache();
    const { cacheCompleteShellResponse } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));
    const shellA = shellHtml(['/assets/index-AAA.js', '/assets/index-AAA.css']);
    const shellB = shellHtml(['/assets/index-BBB.js', '/assets/index-BBB.css']);

    let release;
    cache.gate = new Promise(resolve => { release = resolve; });
    const refreshes = Promise.all([
      cacheCompleteShellResponse(fakeResponse(shellA)),
      cacheCompleteShellResponse(fakeResponse(shellB)),
    ]);
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await refreshes;

    const stored = await cache.match('/');
    const referenced = [...(await stored.text()).matchAll(/src="(\/assets\/[^"]+)"/g)].map(m => m[1]);
    expect(referenced.length).toBeGreaterThan(0);
    for (const asset of referenced) expect(await cache.match(asset), asset).toBeTruthy();
    // Whichever refresh won, the loser's build is the retained previous
    // generation; build 000 (two generations back) must be gone.
    const assetsLeft = await cachedAssets(cache);
    expect(assetsLeft).not.toContain('/assets/index-000.js');
    expect(assetsLeft.length).toBe(4);
  });

  it('re-tags a chunk shared unchanged across builds when the newer build serves it', async () => {
    // Codex pre-push P1: Shared-XYZ.js has the same hash in AAA and BBB. Loaded
    // under AAA it is tagged AAA; a cache hit under BBB must move it to BBB,
    // or CCC's prune deletes it while BBB is still the retained build.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await dispatchFetch('/assets/Shared-XYZ.js');
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js'])));
    const { response: hit } = await dispatchFetch('/assets/Shared-XYZ.js');
    expect(await hit.text()).toBe('asset:https://portal.test/assets/Shared-XYZ.js');
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));

    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('tags chunks loaded before the new shell lands with the build the page received', async () => {
    // Codex pre-push P1: a navigation returns build B's HTML at once, but B's
    // shell refresh (asset preload + prune) runs in the background. A page
    // chunk B loads in that window belongs to B — tagging it with the still
    // cached A would let C's prune delete it while B is the retained build.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));

    let releaseAssets;
    const assetsGate = new Promise(resolve => { releaseAssets = resolve; });
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) await assetsGate; // B's preload is still in flight
      return fakeResponse(`asset:${request.url}`);
    });

    const nav = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    expect(await nav.response.text()).toBe(shellHtml(['/assets/index-BBB.js']));
    // Page B lazy-loads a route while its shell refresh is parked.
    await dispatchFetch('/assets/DashboardPageV2-BBB.js');
    expect((await cache.match('/assets/DashboardPageV2-BBB.js')).headers.get('x-waves-build').split(',')[0])
      .toBe(buildIdOf(['/assets/index-BBB.js']));

    releaseAssets();
    await nav.settled();
    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));

    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-BBB.js', '/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('keeps the newest navigation as the live build when an older refresh finishes later', async () => {
    // Codex pre-push P1: navigation A's preload is still parked when
    // navigation B arrives and advances the live build to B. When A's queued
    // refresh completes afterwards it must not write A back, or a chunk B
    // loads next is tagged A and C's prune removes it while B is retained.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));

    const gates = {};
    const park = (name) => new Promise(resolve => { gates[name] = resolve; });
    const gateA = park('A');
    const gateB = park('B');
    let navHtml = shellHtml(['/assets/index-AAA.js']);
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(navHtml);
      if (request.url.includes('index-AAA.js')) await gateA;
      if (request.url.includes('index-BBB.js')) await gateB;
      return fakeResponse(`asset:${request.url}`);
    });

    const navA = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    navHtml = shellHtml(['/assets/index-BBB.js']);
    const navB = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });

    gates.A();
    await navA.settled(); // A's refresh landed after B's navigation
    await dispatchFetch('/assets/DashboardPageV2-BBB.js');
    expect((await cache.match('/assets/DashboardPageV2-BBB.js')).headers.get('x-waves-build').split(',')[0])
      .toBe(buildIdOf(['/assets/index-BBB.js']));

    gates.B();
    await navB.settled();
    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));

    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-BBB.js', '/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('lets an older refresh landing late keep the chunks the newest navigation cached', async () => {
    // Codex pre-push P1: refresh A is parked; navigation B arrives and its
    // page caches a lazy chunk tagged B. When A finally lands, its prune must
    // protect B (the live build), not just A and A's predecessor — B's own
    // queued refresh restores the shell's direct assets only.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));

    let releaseA;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    let navHtml = shellHtml(['/assets/index-AAA.js']);
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(navHtml);
      if (request.url.includes('index-AAA.js')) await gateA;
      return fakeResponse(`asset:${request.url}`);
    });

    const navA = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    navHtml = shellHtml(['/assets/index-BBB.js']);
    const navB = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    await dispatchFetch('/assets/DashboardPageV2-BBB.js'); // B's page loads a route while A is parked

    releaseA();
    await navA.settled();
    expect(await cache.match('/assets/DashboardPageV2-BBB.js')).toBeTruthy();
    await navB.settled();
    // A's refresh was superseded by B's navigation and never committed
    // (see 'skips a superseded refresh'), so 000 remains the previous build.
    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-BBB.js', '/assets/index-000.js', '/assets/index-BBB.js']);
  });

  it('does not touch cached page chunks when the same shell is refreshed', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch } = loadWorker(cache);
    const shell = shellHtml(['/assets/index-AAA.js']);
    await cacheCompleteShellResponse(fakeResponse(shell));
    await dispatchFetch('/assets/DashboardPageV2-AAA.js');

    // Every navigation refreshes the shell in the background; an unchanged
    // build must not evict the page chunks the admin just downloaded.
    await cacheCompleteShellResponse(fakeResponse(shell));

    expect(await cache.match('/assets/DashboardPageV2-AAA.js')).toBeTruthy();
  });

  it('serves a cached chunk without refetching and tags a fresh one with the live build', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    let fetches = 0;
    setFetch(async (request) => { fetches += 1; return fakeResponse(`asset:${request.url}`); });

    const { response: first } = await dispatchFetch('/assets/Chunk-AAA.js');
    expect(first.headers.get('x-waves-build')).toBeNull(); // the page gets the network response untouched
    const cached = await cache.match('/assets/Chunk-AAA.js');
    expect(cached.headers.get('x-waves-build')).toBe(buildIdOf(['/assets/index-AAA.js']));
    expect(await cached.text()).toBe('asset:https://portal.test/assets/Chunk-AAA.js');
    expect(fetches).toBe(1);

    const stored = cache.store.get('https://portal.test/assets/Chunk-AAA.js');
    const { response: second } = await dispatchFetch('/assets/Chunk-AAA.js');
    expect(await second.text()).toBe('asset:https://portal.test/assets/Chunk-AAA.js');
    expect(fetches).toBe(1); // served from cache
    expect(cache.store.get('https://portal.test/assets/Chunk-AAA.js')).toBe(stored); // same build → no re-stamp
  });

  it('does not let a cold-start seed overwrite a navigation that landed while it was reading', async () => {
    // Codex #4335 P1: a cold worker serves an /assets/ miss by seeding the
    // live build from the cached shell A; a navigation to B arrives while
    // that read is in flight. The seed's continuation must not write A back
    // over B, or B's chunks are tagged A and C's prune removes them.
    const cache = fakeCache();
    let releaseShell;
    const shellGate = new Promise(resolve => { releaseShell = resolve; });
    await cache.put('/', gatedResponse(shellHtml(['/assets/index-AAA.js']), shellGate));
    await cache.put('/assets/index-AAA.js', fakeResponse('a'));
    const { dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      return fakeResponse(`asset:${request.url}`);
    });

    const miss = await dispatchFetch('/assets/DashboardPageV2-BBB.js', { settle: false }); // seed parked on A's body
    const nav = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    await tick(); // B's navigation advanced the live build
    releaseShell();
    await miss.settled();
    await nav.settled();

    const bbb = buildIdOf(['/assets/index-BBB.js']);
    expect((await cache.match('/assets/DashboardPageV2-BBB.js')).headers.get('x-waves-build').split(',')[0]).toBe(bbb);
    await dispatchFetch('/assets/Later-BBB.js');
    expect((await cache.match('/assets/Later-BBB.js')).headers.get('x-waves-build').split(',')[0]).toBe(bbb);
  });

  it('keeps a chunk that a retained build re-tagged while the prune was deleting it', async () => {
    // Codex #4335 P1: C's prune has read Shared-XYZ.js as tagged A and is
    // about to delete it; a page still on the retained build hits the same
    // chunk and re-tags it. Unserialized, the delete lands after the re-tag
    // and the retained build loses a chunk it just used.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await dispatchFetch('/assets/Shared-XYZ.js'); // tagged A
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js'])));
    setFetch(async (request) => fakeResponse(`asset:${request.url}`));

    let releaseDelete;
    cache.deleteGate = new Promise(resolve => { releaseDelete = resolve; });
    const refreshC = cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    await tick(); // C's prune has read the tags and is parked on delete()
    const hit = await dispatchFetch('/assets/Shared-XYZ.js', { settle: false }); // re-tag under the live build
    await tick();
    releaseDelete();
    await refreshC;
    await hit.settled();

    expect(await cache.match('/assets/Shared-XYZ.js')).toBeTruthy();
    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('queues an installing worker\'s prune behind the active worker\'s re-tag (two instances, one lock)', async () => {
    // Codex #4335 P1 (cross-instance): the installing worker precaches C and
    // prunes while the active worker, a separate global scope on the same
    // cache, re-tags Shared-XYZ.js for the retained build. Two module-local
    // chains cannot order these; the origin-wide lock must.
    const cache = fakeCache();
    const locks = fakeLocks();
    const active = loadWorker(cache, { locks });
    await active.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await active.dispatchFetch('/assets/Shared-XYZ.js'); // tagged A
    await active.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js'])));

    const installer = loadWorker(cache, { locks });
    let releaseDelete;
    cache.deleteGate = new Promise(resolve => { releaseDelete = resolve; });
    const install = installer.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    await tick(); // the installer's prune read the tags and is parked on delete()
    const hit = await active.dispatchFetch('/assets/Shared-XYZ.js', { settle: false }); // active worker re-tags
    await tick();
    releaseDelete();
    await install;
    await hit.settled();

    expect(await cache.match('/assets/Shared-XYZ.js')).toBeTruthy();
    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('ignores an older navigation whose body finishes after a newer one', async () => {
    // Codex #4335 P1: navigations A then B overlap a deploy; A's HTML body
    // resolves after B's. A's callback must not reset the live build to A,
    // or B's lazy chunks are tagged A and C's prune drops them.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));

    let releaseA;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    let navResponse = () => gatedResponse(shellHtml(['/assets/index-AAA.js']), gateA);
    setFetch(async (request) => {
      if (request.mode === 'navigate') return navResponse();
      return fakeResponse(`asset:${request.url}`);
    });

    const navA = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    navResponse = () => fakeResponse(shellHtml(['/assets/index-BBB.js']));
    const navB = await dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    await tick(); // B's body parsed; A's is still parked
    releaseA();
    await navA.settled();
    await navB.settled();

    await dispatchFetch('/assets/DashboardPageV2-BBB.js');
    expect((await cache.match('/assets/DashboardPageV2-BBB.js')).headers.get('x-waves-build').split(',')[0])
      .toBe(buildIdOf(['/assets/index-BBB.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-BBB.js', '/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('re-tags a cache hit on a cold worker even after the page has consumed the body', async () => {
    // Codex #4335 P1: on a cold worker the hit is returned to respondWith
    // before the build lookup (which reads the cached shell) resolves. The
    // page locks the body in that window; a clone() taken afterwards throws
    // and the swallowed error leaves the older tag in place.
    const cache = fakeCache();
    let releaseShell;
    const shellGate = new Promise(resolve => { releaseShell = resolve; });
    await cache.put('/', gatedResponse(shellHtml(['/assets/index-BBB.js']), shellGate));
    await cache.put('/assets/Shared-XYZ.js', new FakeResponse('shared', { headers: { 'x-waves-build': '/assets/index-AAA.js' } }));
    const { dispatchFetch, buildIdOf } = loadWorker(cache);

    const hit = await dispatchFetch('/assets/Shared-XYZ.js', { settle: false });
    expect(await hit.response.text()).toBe('shared'); // the page consumes the body first
    releaseShell();
    await hit.settled();

    expect((await cache.match('/assets/Shared-XYZ.js')).headers.get('x-waves-build'))
      .toBe(`${buildIdOf(['/assets/index-BBB.js'])},/assets/index-AAA.js`);
  });

  it('derives a short build id from the asset set regardless of order', () => {
    const { buildIdOf } = loadWorker(fakeCache());
    expect(buildIdOf(['/assets/a.js', '/assets/b.css'])).toBe(buildIdOf(['/assets/b.css', '/assets/a.js']));
    expect(buildIdOf(['/assets/a.js'])).not.toBe(buildIdOf(['/assets/a.js', '/assets/b.css']));
    // A digest, not the asset list: ~300 assets per build would otherwise put
    // megabytes of header text into the index WebKit reads on first open.
    const many = Array.from({ length: 300 }, (_, i) => `/assets/Chunk-${i.toString(36).padStart(8, 'x')}.js`);
    expect(buildIdOf(many)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('keeps a retained build\'s claim on a chunk that a never-cached live build also used', async () => {
    // Pre-push Codex P1: shell A and its route chunk are cached. A navigation
    // to B advances the live build, but B's shell refresh fails (asset
    // preload 500), so the cached shell stays A. An A tab then hits its
    // chunk: the re-tag must ADD B, not replace A — when C ships, retention
    // is {C, A} and a chunk tagged only B would be deleted from under A.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await dispatchFetch('/assets/DashboardPageV2-AAA.js');

    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) return fakeResponse('boom', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' }); // B is live; its refresh failed
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-AAA.js']));

    await dispatchFetch('/assets/DashboardPageV2-AAA.js'); // A's tab loads its route
    // A used this chunk while it was the live build, so its claim is firm and
    // a later provisional guess must not downgrade it.
    // B is the live build and claims it firmly; the cached build A is the
    // worker's guess about which tab asked, so its claim is provisional.
    expect((await cache.match('/assets/DashboardPageV2-AAA.js')).headers.get('x-waves-build'))
      .toBe(`${buildIdOf(['/assets/index-BBB.js'])},${buildIdOf(['/assets/index-AAA.js'])}`);

    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-AAA.js', '/assets/index-AAA.js', '/assets/index-CCC.js']);
  });

  it('keeps the cached build\'s claim through a run of navigations whose refreshes all fail', async () => {
    // Pre-push Codex P1: with shell A cached, navigations to B, C and D each
    // fail their shell preload, and A's tab hits its route chunk after each.
    // A bounded most-recent-first tag list would shed A after three; the
    // cached shell's build is pinned because the next prune retains it.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await dispatchFetch('/assets/DashboardPageV2-AAA.js');

    for (const build of ['BBB', 'CCC', 'DDD']) {
      setFetch(async (request) => {
        if (request.mode === 'navigate') return fakeResponse(shellHtml([`/assets/index-${build}.js`]));
        if (request.url.includes(`index-${build}.js`)) return fakeResponse('boom', false);
        return fakeResponse(`asset:${request.url}`);
      });
      await dispatchFetch('/admin/', { mode: 'navigate' });
      await dispatchFetch('/assets/DashboardPageV2-AAA.js');
    }
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-AAA.js']));
    expect((await cache.match('/assets/DashboardPageV2-AAA.js')).headers.get('x-waves-build').split(',').length).toBe(3);

    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-EEE.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-AAA.js', '/assets/index-AAA.js', '/assets/index-EEE.js']);
  });

  it('lets the cached build claim a chunk first loaded while a never-cached build is live', async () => {
    // Pre-push Codex P1: the worker cannot tell which tab requested a miss.
    // Shell A cached; a navigation to B fails its refresh (B live, never
    // cached); an A tab then loads a route for the first time. Tagged only
    // B, C's prune (retaining C and A) would delete it under the A tab.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) return fakeResponse('boom', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' });
    await dispatchFetch('/assets/DashboardPageV2-AAA.js'); // first load, from the A tab
    expect((await cache.match('/assets/DashboardPageV2-AAA.js')).headers.get('x-waves-build'))
      .toBe(`${buildIdOf(['/assets/index-BBB.js'])},~${buildIdOf(['/assets/index-AAA.js'])}`);

    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-AAA.js', '/assets/index-AAA.js', '/assets/index-CCC.js']);
  });

  it('frees chunks held only by an inferred claim when the bucket is out of room', async () => {
    // Codex #4335 r12 P1 (sw.js:535): a chunk loaded by a build whose own
    // shell refresh failed is claimed by that build AND, provisionally, by
    // the cached one. The cached build is always retained, so a run of
    // never-cached builds fills the bucket with entries no retention set
    // can drop, and the device can never cache a newer shell again — the
    // exact failure this worker exists to prevent. Once the bucket is out
    // of room the inferred claim has to stop protecting them.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));

    // Three deploys in a row whose shell refresh fails; each page loads one
    // route chunk, so the cache stays on A while the bucket fills.
    for (const build of ['BBB', 'CCC', 'DDD']) {
      setFetch(async (request) => {
        if (request.mode === 'navigate') return fakeResponse(shellHtml([`/assets/index-${build}.js`]));
        if (request.url.includes(`index-${build}.js`)) return fakeResponse('boom', false);
        return fakeResponse(`asset:${request.url}`);
      });
      await dispatchFetch('/admin/', { mode: 'navigate' });
      await dispatchFetch(`/assets/Route-${build}.js`);
    }
    expect(await cachedAssets(cache)).toEqual([
      '/assets/Route-BBB.js', '/assets/Route-CCC.js', '/assets/Route-DDD.js', '/assets/index-AAA.js',
    ]);
    // Nothing but the inferred claim on A is keeping them alive.
    for (const build of ['BBB', 'CCC', 'DDD']) {
      expect((await cache.match(`/assets/Route-${build}.js`)).headers.get('x-waves-build').split(','))
        .toContain(`~${buildIdOf(['/assets/index-AAA.js'])}`);
    }

    // The bucket is full: an asset write only succeeds once the wedge clears.
    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    const assetCount = () => [...cache.store.keys()].filter(u => u.includes('/assets/')).length;
    cache.failPut = (url) => url.includes('/assets/') && assetCount() >= 4;

    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-EEE.js'])));

    // The wedge is cleared: E is cached, where the old worker could never
    // store another shell again. The chunks kept alive only by the inferred
    // claim are gone; the assets A's and E's own shells list stayed, and so
    // did D's route — D was the live build when the escalated prune ran, so
    // it still held a firm claim of its own.
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-EEE.js']));
    expect(await cachedAssets(cache)).toEqual([
      '/assets/Route-DDD.js', '/assets/index-AAA.js', '/assets/index-EEE.js',
    ]);
  });

  it('claims a chunk firmly for the build whose file list names it', async () => {
    // With a published file list the worker no longer has to guess which
    // build a chunk belongs to, so A's claim is firm and survives the
    // quota prune that drops entries held only by a guess.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, pruneStaleAssets, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    const aaa = buildIdOf(['/assets/index-AAA.js']);
    setFetch(serveBuild(['/assets/index-AAA.js'], ['/assets/index-AAA.js', '/assets/Route-AAA.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    expect(await manifestOf(cache, aaa)).toBeTruthy();

    // B goes live and its own refresh fails, so B publishes no list; an A
    // tab then loads a route A's list does name.
    setFetch(async (request) => {
      if (request.url.includes('/build-assets.json')) return fakeResponse('nope', false);
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) return fakeResponse('boom', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' });
    await dispatchFetch('/assets/Route-AAA.js');
    expect((await cache.match('/assets/Route-AAA.js')).headers.get('x-waves-build').split(','))
      .toContain(aaa); // firm: no '~' marker

    await pruneStaleAssets(cache, [aaa], { firmOnly: true });
    expect(await cachedAssets(cache)).toContain('/assets/Route-AAA.js');
  });

  it('upgrades a provisional claim once the build publishes a list naming the chunk', async () => {
    // Pre-push Codex P1: the hit shortcuts compared claim IDS, and a
    // provisional tag reads as the same id as a firm claim. A chunk cached
    // before its build's list existed therefore stayed a guess forever, and
    // the quota prune could drop it even though the list proves it belongs.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, pruneStaleAssets, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    const aaa = buildIdOf(['/assets/index-AAA.js']);
    const noManifest = async (request) => {
      if (request.url.includes('/build-assets.json')) return fakeResponse('nope', false);
      return fakeResponse(`asset:${request.url}`);
    };

    // A is cached before any list is published.
    setFetch(noManifest);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    // B goes live with a failed refresh; an A tab loads a route, so A's
    // claim on it is only the worker's guess.
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) return fakeResponse('boom', false);
      return noManifest(request);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' });
    await dispatchFetch('/assets/Route-AAA.js');
    expect((await cache.match('/assets/Route-AAA.js')).headers.get('x-waves-build').split(','))
      .toContain(`~${aaa}`);

    // A refresh now publishes A's list, which names that route.
    setFetch(serveBuild(['/assets/index-AAA.js'], ['/assets/index-AAA.js', '/assets/Route-AAA.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await dispatchFetch('/assets/Route-AAA.js'); // a hit must upgrade the guess

    const tags = (await cache.match('/assets/Route-AAA.js')).headers.get('x-waves-build').split(',');
    expect(tags).toContain(aaa);
    expect(tags).not.toContain(`~${aaa}`);
    await pruneStaleAssets(cache, [aaa], { firmOnly: true });
    expect(await cachedAssets(cache)).toContain('/assets/Route-AAA.js');
  });

  it('does not claim a chunk for a build whose file list leaves it out', async () => {
    // The guess used to give every chunk the cached build's claim, which
    // kept chunks that build never owned. A published list settles it.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    const aaa = buildIdOf(['/assets/index-AAA.js']);
    setFetch(serveBuild(['/assets/index-AAA.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));

    setFetch(async (request) => {
      if (request.url.includes('/build-assets.json')) return fakeResponse('nope', false);
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) return fakeResponse('boom', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' });
    await dispatchFetch('/assets/Route-BBB.js'); // B's chunk; A's list omits it
    const tags = (await cache.match('/assets/Route-BBB.js')).headers.get('x-waves-build').split(',');
    expect(tags).not.toContain(aaa);
    expect(tags).not.toContain(`~${aaa}`);
  });

  it('ignores a file list that does not match the shell it was fetched with', async () => {
    // A deploy landing between the shell fetch and the list fetch would file
    // the NEXT build's list under this build's id. The shell's own assets are
    // in its own list by construction, so their absence proves the mismatch.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, setFetch, buildIdOf } = loadWorker(cache);
    setFetch(serveBuild(['/assets/index-AAA.js'], ['/assets/index-BBB.js', '/assets/Route-BBB.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    expect(await manifestOf(cache, buildIdOf(['/assets/index-AAA.js']))).toBeFalsy();
  });

  it('drops the file list of a build it stops retaining', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, setFetch, buildIdOf } = loadWorker(cache);
    const [aaa, bbb, ccc] = [['/assets/index-AAA.js'], ['/assets/index-BBB.js'], ['/assets/index-CCC.js']].map(buildIdOf);
    for (const build of ['AAA', 'BBB', 'CCC']) {
      setFetch(serveBuild([`/assets/index-${build}.js`]));
      await cacheCompleteShellResponse(fakeResponse(shellHtml([`/assets/index-${build}.js`])));
    }
    expect(await manifestOf(cache, ccc)).toBeTruthy();
    expect(await manifestOf(cache, bbb)).toBeTruthy(); // the retained previous build
    expect(await manifestOf(cache, aaa)).toBeFalsy();  // two deploys old
  });

  it('lets a hit claim the cached build for a chunk stored two builds ago', async () => {
    // Pre-push Codex P1: Shared-XYZ.js was stored under Z; the refresh to A
    // never referenced it, so it carries no A tag. B then goes live with a
    // failed refresh, and an A tab hits the chunk: the hit must claim A
    // (not just B), or C's prune — retaining C and A — deletes it under A.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-ZZZ.js'])));
    await dispatchFetch('/assets/Shared-XYZ.js'); // tagged Z
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) return fakeResponse('boom', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' }); // B live, never cached
    await dispatchFetch('/assets/Shared-XYZ.js'); // hit from the A tab
    expect(claimIds(await cache.match('/assets/Shared-XYZ.js')))
      .toContain(buildIdOf(['/assets/index-AAA.js']));

    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-AAA.js', '/assets/index-CCC.js']);
  });

  it('reclaims quota from the old bucket without taking the active shell, then retries the precache', async () => {
    // Codex #4335 P1s: on a phone whose v11 bucket holds the origin's whole
    // quota, the v12 precache rejects with QuotaExceededError and install
    // would fail forever (stale buckets are only swept at activate). The
    // recovery must not delete the active worker's bucket outright: if
    // the retry fails too, that worker still needs its offline shell.
    const cache = fakeCache();
    const v11 = fakeCache();
    await v11.put('/', fakeResponse(shellHtml(['/assets/index-OLD.js'])));
    await v11.put('/assets/index-OLD.js', fakeResponse('old'));
    for (let i = 0; i < 50; i += 1) await v11.put(`/assets/Chunk-${i}.js`, fakeResponse('bloat'));
    await v11.put('/waves-logo.png', fakeResponse('png'));
    // Codex #4335 r6 P1: a device that never ran a v11 worker still serves
    // from the pre-prefix v10 bucket, so it gets the same trim, not a delete.
    const v10 = fakeCache();
    await v10.put('/', fakeResponse(shellHtml(['/assets/index-V10.js'])));
    await v10.put('/assets/index-V10.js', fakeResponse('v10'));
    for (let i = 0; i < 20; i += 1) await v10.put(`/assets/Old-${i}.js`, fakeResponse('bloat'));
    const { dispatchInstall, cacheNames, setFetch } = loadWorker(cache, {
      cachesByName: { 'waves-customer-v11-shell-atomic': v11, 'waves-v10-admin-activation-stable': v10 },
      cacheNames: ['waves-badge-state'],
    });
    setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-AAA.js'])) : fakeResponse(`asset:${request.url}`)));
    cache.failPut = () => v11.store.size > 3 || v10.store.size > 2; // no room until both buckets lose their bloat

    await dispatchInstall();

    expect([...cacheNames].sort()).toEqual(['waves-badge-state', 'waves-customer-v11-shell-atomic', 'waves-customer-v13-private-links', 'waves-v10-admin-activation-stable']);
    expect([...v11.store.keys()].map(u => new URL(u).pathname).sort()).toEqual(['/', '/assets/index-OLD.js', '/waves-logo.png']);
    expect([...v10.store.keys()].map(u => new URL(u).pathname).sort()).toEqual(['/', '/assets/index-V10.js']);
    expect(await cache.match('/')).toBeTruthy();
    expect(await cache.match('/assets/index-AAA.js')).toBeTruthy();
  });

  it('leaves the active worker its shell when the quota retry fails as well', async () => {
    const cache = fakeCache();
    const v11 = fakeCache();
    await v11.put('/', fakeResponse(shellHtml(['/assets/index-OLD.js'])));
    await v11.put('/assets/index-OLD.js', fakeResponse('old'));
    await v11.put('/assets/Chunk-1.js', fakeResponse('bloat'));
    const { dispatchInstall, cacheNames, setFetch } = loadWorker(cache, { cachesByName: { 'waves-customer-v11-shell-atomic': v11 } });
    let shellFetches = 0;
    setFetch(async (request) => {
      if (request.url === '/') { shellFetches += 1; if (shellFetches > 1) throw new TypeError('Failed to fetch'); return fakeResponse(shellHtml(['/assets/index-AAA.js'])); }
      return fakeResponse(`asset:${request.url}`);
    });
    cache.failPut = () => shellFetches === 1; // first attempt hits the quota; the retry then loses connectivity

    await expect(dispatchInstall()).rejects.toThrow(/Failed to fetch/);
    expect(cacheNames.has('waves-customer-v11-shell-atomic')).toBe(true);
    expect(await v11.match('/')).toBeTruthy();
    expect(await v11.match('/assets/index-OLD.js')).toBeTruthy();
  });

  it('fetches the install shell under the shared refresh lock so an older installer cannot overwrite a newer commit', async () => {
    // Codex #4335 P2: the installer's shell fetch is slow; the active worker
    // (separate instance, same cache and lock) commits a newer build C
    // meanwhile. The installer's non-supersedable commit of B must not
    // then replace C. Holding the lock across the fetch orders them.
    // Both instances read a FIXED, distinct clock. installCommittedAfter
    // treats an equal timestamp as superseding (deliberately — see the
    // equal-timestamp tests below), so on the real clock this test comes
    // down to whether the installer and the navigation land in the same
    // millisecond, and the navigation correctly stands down when they do.
    // That raced ~40% of runs. Pinning the installer strictly earlier keeps
    // the ordering under test — the lock, not the tie-break — deterministic.
    const cache = fakeCache();
    const locks = fakeLocks();
    const active = loadWorker(cache, { locks, now: () => 2000 });
    await active.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    const installer = loadWorker(cache, { locks, now: () => 1000 });
    let releaseInstall;
    const installGate = new Promise(resolve => { releaseInstall = resolve; });
    installer.setFetch(async (request) => {
      if (request.url === '/') { await installGate; return fakeResponse(shellHtml(['/assets/index-BBB.js'])); }
      return fakeResponse(`asset:${request.url}`);
    });
    active.setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-CCC.js']));
      return fakeResponse(`asset:${request.url}`);
    });

    const install = installer.dispatchInstall();
    await tick();
    const nav = await active.dispatchFetch('/admin/', { mode: 'navigate', settle: false });
    await tick();
    releaseInstall();
    await install;
    await nav.settled();

    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-CCC.js']));
  });

  it('does not sweep buckets when the precache fails for a non-quota reason', async () => {
    const cache = fakeCache();
    const { dispatchInstall, cacheNames, setFetch, skipWaiting } = loadWorker(cache, { cacheNames: ['waves-customer-v11-shell-atomic'] });
    setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-AAA.js'])) : fakeResponse('down', false)));
    await expect(dispatchInstall()).rejects.toThrow(/Shell asset failed/);
    expect(cacheNames.has('waves-customer-v11-shell-atomic')).toBe(true);
    expect(skipWaiting).not.toHaveBeenCalled();
  });

  it('does not let a stale shell read reset the cached-build memo after a refresh', async () => {
    // Codex #4335 P1: a miss's read of shell A is still parked when a refresh
    // commits shell B. Publishing A into the memo afterwards makes the hit
    // fast path believe A is the cached build, so a chunk tagged C,A (C the
    // live build) never gains B's claim and D's prune drops it under B.
    const cache = fakeCache();
    let releaseShell;
    const shellGate = new Promise(resolve => { releaseShell = resolve; });
    await cache.put('/', gatedResponse(shellHtml(['/assets/index-AAA.js']), shellGate));
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);

    const miss = await dispatchFetch('/assets/Early-AAA.js', { settle: false }); // shell read parked
    await tick();
    cache.store.set('https://portal.test/', fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js']))); // memo → B
    releaseShell();
    await miss.settled(); // the stale read must not publish A

    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-CCC.js']));
      if (request.url.includes('index-CCC.js')) return fakeResponse('boom', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' }); // C live, never cached
    const ccc = buildIdOf(['/assets/index-CCC.js']);
    const aaa = buildIdOf(['/assets/index-AAA.js']);
    await cache.put('/assets/Shared-XYZ.js', new FakeResponse('shared', { headers: { 'x-waves-build': `${ccc},${aaa}` } }));
    await dispatchFetch('/assets/Shared-XYZ.js'); // a B tab's hit must add B
    expect(claimIds(await cache.match('/assets/Shared-XYZ.js')))
      .toContain(buildIdOf(['/assets/index-BBB.js']));

    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-DDD.js'])));
    expect(await cachedAssets(cache)).toContain('/assets/Shared-XYZ.js');
  });

  it('keeps the cached build\'s claim on a shared asset through refreshes that fail mid-write', async () => {
    // Codex #4335 P1: refreshes C1..C3 each re-write the shared asset, then
    // fail storing a new asset (quota). The shell stays B, but the shared
    // entry's tags would fill with uncommitted builds and shed B; D's prune
    // (retaining D and B) would then delete an asset B's shell needs.
    const cache = fakeCache();
    const { cacheCompleteShellResponse } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js', '/assets/Shared-XYZ.js'])));

    cache.failPut = (url) => /index-C\d\.js$/.test(url);
    for (const build of ['C1', 'C2', 'C3']) {
      await expect(cacheCompleteShellResponse(fakeResponse(shellHtml([`/assets/index-${build}.js`, '/assets/Shared-XYZ.js']))))
        .rejects.toThrow(/Quota/);
    }
    cache.failPut = null;
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-BBB.js', '/assets/Shared-XYZ.js']));

    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-DDD.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-BBB.js', '/assets/index-DDD.js']);
  });

  it('removes the entries a failed refresh batch created and keeps prior claims on the rest', async () => {
    // Codex #4335 P1: a refresh to C stores C's new entry script, then fails
    // storing another asset (quota). Tagging the new script with the cached
    // build would make the failed generation unprunable while B stays
    // cached — and hold the quota every later refresh needs.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js', '/assets/Shared-XYZ.js'])));

    cache.failPut = (url) => url.endsWith('/assets/vendor-CCC.js');
    await expect(cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js', '/assets/vendor-CCC.js', '/assets/Shared-XYZ.js']))))
      .rejects.toThrow(/Quota/);
    cache.failPut = null;

    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-BBB.js']); // index-CCC.js rolled back
    expect((await cache.match('/assets/Shared-XYZ.js')).headers.get('x-waves-build').split(','))
      .toContain(buildIdOf(['/assets/index-BBB.js', '/assets/Shared-XYZ.js']));
  });

  it('drops the older retained generation and retries when the current bucket itself is full', async () => {
    // Codex #4335 r7 P1: builds A and B are retained with A's route chunks;
    // the refresh to C hits the quota writing its own assets, before the
    // prune that would have dropped A. Without recovery every later refresh
    // and install repeats the failure (the stale-bucket reclaim never
    // touches the current bucket) until storage is cleared by hand.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    for (let i = 0; i < 5; i += 1) await dispatchFetch(`/assets/Route-A${i}.js`);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js'])));
    expect(await cachedAssets(cache)).toHaveLength(7); // A, its five routes, B

    cache.failPut = () => cache.store.size >= 8; // no room for C while A's generation is still there
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    cache.failPut = null;

    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-CCC.js']));
    expect(await cachedAssets(cache)).toEqual(['/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('removes a refresh\'s new entries when storing the shell itself hits the quota', async () => {
    // Pre-push Codex P1: the asset batch succeeds, then cache.put('/') rejects.
    // '/' still describes A, so nothing ever prunes B's, C's and D's
    // entries; they would hold the quota every later refresh needs.
    const cache = fakeCache();
    const { cacheCompleteShellResponse } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js', '/assets/Shared-XYZ.js'])));

    cache.failPut = (url) => url === 'https://portal.test/';
    for (const build of ['BBB', 'CCC', 'DDD']) {
      await expect(cacheCompleteShellResponse(fakeResponse(shellHtml([`/assets/index-${build}.js`, '/assets/Shared-XYZ.js']))))
        .rejects.toThrow(/Quota/);
    }
    cache.failPut = null;

    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-AAA.js', '/assets/Shared-XYZ.js']));
    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-AAA.js']);
  });

  it('abandons an older refresh that is superseded while its asset batch is being written', async () => {
    // Codex #4335 r8 P1: refresh A passes the pre-commit order check, then
    // spends time in the asset-write batch; navigation B lands meanwhile
    // and advances the live build. If A still commits its shell and B's
    // own refresh then fails, the cache describes A while the page runs
    // B, and B's chunks get tagged with A's build — pruned next deploy.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    const shell000 = shellHtml(['/assets/index-000.js']);
    await cacheCompleteShellResponse(fakeResponse(shell000));

    let navs = 0;
    setFetch(async (request) => {
      if (request.mode === 'navigate') {
        navs += 1;
        return fakeResponse(shellHtml([navs === 1 ? '/assets/index-AAA.js' : '/assets/index-BBB.js']));
      }
      if (request.url.endsWith('/assets/index-BBB.js')) return fakeResponse('gone', false); // B's refresh fails
      return fakeResponse(`asset:${request.url}`);
    });

    let releaseBatch;
    cache.matchGate = new Promise(resolve => { releaseBatch = resolve; });
    const navAPromise = dispatchFetch('/admin/', { mode: 'navigate' }); // A's batch parks on its first match()
    await tick(); await tick();
    const navBPromise = dispatchFetch('/admin/', { mode: 'navigate' }); // B lands: live build moves on
    await tick();
    cache.matchGate = null;
    releaseBatch();
    await Promise.all([navAPromise, navBPromise]);

    expect(await (await cache.match('/')).text()).toBe(shell000); // neither A (superseded) nor B (failed)
    expect(await cachedAssets(cache)).toEqual(['/assets/index-000.js']); // A's batch rolled back
  });

  it('keeps a rolled-back entry that a newer page claimed after the batch released the lock', async () => {
    // Codex #4335 r9 P1: refresh A creates Shared-XYZ, then its shell write
    // fails (quota). Between the batch and the rollback a page loaded the
    // entry and claimed it for the cached build; deleting it would leave
    // that page without the chunk offline or after the next deploy.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));

    let releaseShellPut;
    const shellGate = new Promise(resolve => { releaseShellPut = resolve; });
    cache.putGate = (url) => (url === 'https://portal.test/' ? shellGate : null);
    cache.failPut = (url) => url === 'https://portal.test/';
    const refreshA = cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js', '/assets/Shared-XYZ.js']))).catch(err => err);
    await tick(); await tick(); // batch committed, shell write parked
    await dispatchFetch('/assets/Shared-XYZ.js'); // a page loads A's new entry: claimed for the cached build
    releaseShellPut();
    expect((await refreshA).message).toMatch(/Quota/);

    expect(await cache.match('/assets/Shared-XYZ.js')).toBeTruthy(); // claimed since: kept
    expect(await cache.match('/assets/index-AAA.js')).toBeUndefined(); // solely A's: rolled back
  });

  it('does not let an active navigation that began before an install replace the installed shell (two instances)', async () => {
    // Codex #4335 r9 P1: the active worker's navigation fetch runs outside
    // the shell-refresh lock, so an installing worker can commit B while
    // that (older) request is still pending; its response must then not
    // replace B. Instance state cannot order this; the install leaves a
    // mark in the cache.
    const cache = fakeCache();
    const locks = fakeLocks();
    let now = 1000;
    const active = loadWorker(cache, { locks, now: () => now });
    await active.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));
    let releaseA;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    active.setFetch(async (request) => {
      if (request.mode === 'navigate') { await gateA; return fakeResponse(shellHtml(['/assets/index-AAA.js'])); }
      return fakeResponse(`asset:${request.url}`);
    });
    const navA = active.dispatchFetch('/admin/', { mode: 'navigate' }); // began first, response parked
    now = 2000; // the install starts strictly after the active request

    const installer = loadWorker(cache, { locks, now: () => now });
    installer.setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-BBB.js'])) : fakeResponse(`asset:${request.url}`)));
    await installer.dispatchInstall(); // commits B
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-BBB.js']));

    releaseA();
    await navA;
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-BBB.js']));
    expect(await cachedAssets(cache)).toEqual(['/assets/index-000.js', '/assets/index-BBB.js']); // A's batch rolled back

    // A navigation that begins after the install may still move the shell on.
    now = 3000;
    active.setFetch(async (request) => (request.mode === 'navigate' ? fakeResponse(shellHtml(['/assets/index-CCC.js'])) : fakeResponse(`asset:${request.url}`)));
    await active.dispatchFetch('/admin/', { mode: 'navigate' });
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-CCC.js']));
  });

  it('restores the prior shell when a refresh is superseded while its shell write is pending', async () => {
    // Codex #4335 r10 P1: refresh A passes the final order check, then its
    // cache.put('/') yields; navigation B lands and advances the live
    // build before the write completes. The check and the write cannot be
    // atomic, so A must notice afterward and put the prior shell back.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch } = loadWorker(cache);
    const shell000 = shellHtml(['/assets/index-000.js']);
    await cacheCompleteShellResponse(fakeResponse(shell000));

    let navs = 0;
    setFetch(async (request) => {
      if (request.mode === 'navigate') {
        navs += 1;
        return fakeResponse(shellHtml([navs === 1 ? '/assets/index-AAA.js' : '/assets/index-BBB.js']));
      }
      if (request.url.endsWith('/assets/index-BBB.js')) return fakeResponse('gone', false); // B's refresh fails
      return fakeResponse(`asset:${request.url}`);
    });

    let releaseShellPut;
    const shellGate = new Promise(resolve => { releaseShellPut = resolve; });
    let shellPuts = 0;
    cache.putGate = (url) => (url === 'https://portal.test/' && ++shellPuts === 1 ? shellGate : null); // park A's shell write only
    const navAPromise = dispatchFetch('/admin/', { mode: 'navigate' });
    await tick(); await tick(); await tick();
    expect(shellPuts).toBe(1); // A is inside cache.put('/')
    const navBPromise = dispatchFetch('/admin/', { mode: 'navigate' }); // B lands: live build moves on
    await tick();
    releaseShellPut();
    await Promise.all([navAPromise, navBPromise]);

    expect(await (await cache.match('/')).text()).toBe(shell000); // A restored the prior shell; B failed
    expect(await cachedAssets(cache)).toEqual(['/assets/index-000.js']);
  });

  it('leaves the cached-build memo on the restored shell when a refresh is superseded mid-write', async () => {
    // Codex #4335 r11 P1: the restore that undoes a superseded shell write
    // moves the cached build back, but left the memo alone. A miss that
    // read the temporarily written shell publishes that build; after the
    // restore the memo names a generation the cache no longer holds, the
    // hit fast path stops adding the restored build's claim to a shared
    // chunk, and the next deploy's prune deletes a chunk a live tab needs.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    const shell000 = shellHtml(['/assets/index-000.js']);
    await cacheCompleteShellResponse(fakeResponse(shell000));

    let navs = 0;
    setFetch(async (request) => {
      if (request.mode === 'navigate') {
        navs += 1;
        return fakeResponse(shellHtml([navs === 1 ? '/assets/index-AAA.js' : '/assets/index-BBB.js']));
      }
      if (request.url.endsWith('/assets/index-BBB.js')) return fakeResponse('gone', false); // B live, never cached
      return fakeResponse(`asset:${request.url}`);
    });

    let releaseCommit; const commitGate = new Promise(resolve => { releaseCommit = resolve; });
    let releaseRestore; const restoreGate = new Promise(resolve => { releaseRestore = resolve; });
    let shellPuts = 0;
    cache.putGate = (url) => {
      if (url !== 'https://portal.test/') return null;
      shellPuts += 1;
      if (shellPuts === 1) return commitGate; // A commits shell AAA
      if (shellPuts === 2) return restoreGate; // A puts shell 000 back
      return null;
    };

    const navAPromise = dispatchFetch('/admin/', { mode: 'navigate' });
    await tick(); await tick(); await tick();
    expect(shellPuts).toBe(1);
    const navBPromise = dispatchFetch('/admin/', { mode: 'navigate' }); // B lands: live build moves on
    await tick();
    releaseCommit();
    await tick(); await tick(); await tick(); await tick();
    expect(shellPuts).toBe(2); // A is inside the restore, shell AAA momentarily cached
    await dispatchFetch('/assets/Temp-AAA.js'); // a miss reads the temporary shell
    releaseRestore();
    await Promise.all([navAPromise, navBPromise]);
    expect(await (await cache.match('/')).text()).toBe(shell000);

    const bbb = buildIdOf(['/assets/index-BBB.js']);
    const aaa = buildIdOf(['/assets/index-AAA.js']);
    await cache.put('/assets/Shared-XYZ.js', new FakeResponse('shared', { headers: { 'x-waves-build': `${bbb},${aaa}` } }));
    await dispatchFetch('/assets/Shared-XYZ.js'); // a hit must still claim the cached (restored) build
    expect(claimIds(await cache.match('/assets/Shared-XYZ.js')))
      .toContain(buildIdOf(['/assets/index-000.js']));

    cache.putGate = null;
    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-DDD.js'])));
    expect(await cachedAssets(cache)).toContain('/assets/Shared-XYZ.js');
  });

  it('treats an install that began in the same tick as an older navigation as superseding it (two instances)', async () => {
    // Codex #4335 r11 P1: Date.now() resolution is coarse (coarser still
    // with reduced timer precision), so an active navigation and an
    // installer can read the same value. Under a strict `>` the navigation
    // read the tie as "not superseded" and replaced the installed shell
    // with its own older one, leaving the cache on the wrong generation.
    const cache = fakeCache();
    const locks = fakeLocks();
    const clock = 1_757_000_000_000;
    const now = () => clock; // both instances start within one tick
    const active = loadWorker(cache, { locks, now });
    await active.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));

    let releaseA;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    active.setFetch(async (request) => {
      if (request.mode === 'navigate') { await gateA; return fakeResponse(shellHtml(['/assets/index-AAA.js'])); }
      return fakeResponse(`asset:${request.url}`);
    });
    const navA = active.dispatchFetch('/admin/', { mode: 'navigate' }); // response parked
    await tick();

    const installer = loadWorker(cache, { locks, now });
    installer.setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-BBB.js'])) : fakeResponse(`asset:${request.url}`)));
    await installer.dispatchInstall();
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-BBB.js']));

    releaseA();
    await navA;
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-BBB.js'])); // the tie did not let A win
    expect(await cachedAssets(cache)).toEqual(['/assets/index-000.js', '/assets/index-BBB.js']); // A's batch rolled back
  });

  it('fails the install when its ordering marker cannot be stored, keeping the prior shell', async () => {
    // Codex #4335 r10 P1: with the marker swallowed, an install could
    // succeed without the cross-worker ordering guard, and an older
    // in-flight navigation of the active worker could overwrite the shell
    // it just stored. The marker is part of the commit.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchInstall, setFetch } = loadWorker(cache);
    const shell000 = shellHtml(['/assets/index-000.js']);
    await cacheCompleteShellResponse(fakeResponse(shell000));
    setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-BBB.js'])) : fakeResponse(`asset:${request.url}`)));
    cache.failPut = (url) => url === 'https://portal.test/__waves/install-commit';

    await expect(dispatchInstall()).rejects.toThrow(/Quota/);

    expect(await (await cache.match('/')).text()).toBe(shell000);
    expect(await cache.match('/__waves/install-commit')).toBeUndefined();
    expect(await cachedAssets(cache)).toEqual(['/assets/index-000.js']); // B's batch rolled back
  });

  it('rolls the customer copy back too when the install marker cannot be stored', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchInstall, setFetch } = loadWorker(cache);
    const shell000 = shellHtml(['/assets/index-000.js']);
    await cacheCompleteShellResponse(fakeResponse(shell000), undefined, { customerShell: true });
    expect(await (await cache.match('/__waves/customer-shell')).text()).toBe(shell000);
    setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-BBB.js'])) : fakeResponse(`asset:${request.url}`)));
    cache.failPut = (url) => url === 'https://portal.test/__waves/install-commit';

    await expect(dispatchInstall()).rejects.toThrow(/Quota/);

    // The customer copy never names B, whose assets the rollback deleted.
    expect(await (await cache.match('/__waves/customer-shell')).text()).toBe(shell000);
    expect(await cachedAssets(cache)).toEqual(['/assets/index-000.js']);
  });

  it('publishes the customer copy only after the install marker is stored', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchInstall, setFetch } = loadWorker(cache);
    const shell000 = shellHtml(['/assets/index-000.js']);
    await cacheCompleteShellResponse(fakeResponse(shell000), undefined, { customerShell: true });
    setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-BBB.js'])) : fakeResponse(`asset:${request.url}`)));
    let release;
    const parked = new Promise(resolve => { release = resolve; });
    let reached;
    const atMarker = new Promise(resolve => { reached = resolve; });
    cache.putGate = (url) => (url === 'https://portal.test/__waves/install-commit' ? (reached(), parked) : null);
    const install = dispatchInstall();
    await atMarker;
    // Mid-commit: '/' moved, but a slow customer load still reads the old copy.
    expect(await (await cache.match('/__waves/customer-shell')).text()).toBe(shell000);
    release();
    await install;
    expect(await (await cache.match('/__waves/customer-shell')).text()).toBe(shellHtml(['/assets/index-BBB.js']));
  });

  it('takes its install marker back when the customer copy write fails', async () => {
    const cache = fakeCache();
    const { dispatchInstall, setFetch } = loadWorker(cache);
    setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-BBB.js'])) : fakeResponse(`asset:${request.url}`)));
    cache.failPut = (url) => url === 'https://portal.test/__waves/customer-shell';
    await expect(dispatchInstall()).rejects.toThrow(/Quota/);
    expect(await cache.match('/__waves/install-commit')).toBeUndefined();
    expect(await cache.match('/')).toBeUndefined();
  });

  it('removes a first customer copy when its generation rolls back', async () => {
    const cache = fakeCache();
    const { dispatchInstall, setFetch } = loadWorker(cache);
    setFetch(async (request) => (request.url === '/' ? fakeResponse(shellHtml(['/assets/index-BBB.js'])) : fakeResponse(`asset:${request.url}`)));
    cache.failPut = (url) => url === 'https://portal.test/__waves/install-commit';
    await expect(dispatchInstall()).rejects.toThrow(/Quota/);
    expect(await cache.match('/__waves/customer-shell')).toBeUndefined();
  });

  it('removes a first root shell too when its generation rolls back', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse } = loadWorker(cache);
    cache.failPut = (url) => url === 'https://portal.test/__waves/customer-shell';
    await expect(cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-BBB.js'])), undefined, { customerShell: true }))
      .rejects.toThrow(/Quota/);
    expect(await cache.match('/')).toBeUndefined();
    expect(await cachedAssets(cache)).toEqual([]);
  });

  it('keeps the customer copy\'s files by path after they lose its build tag', async () => {
    const cache = fakeCache();
    const { cacheCompleteShellResponse } = loadWorker(cache);
    const customer = shellHtml(['/assets/index-000.js', '/assets/shared.css']);
    await cacheCompleteShellResponse(fakeResponse(customer), undefined, { customerShell: true });
    // Staff builds that share the stylesheet push the customer build's tag
    // off the cap, then stop using it.
    for (const build of ['AAA', 'BBB', 'CCC', 'DDD']) {
      await cacheCompleteShellResponse(fakeResponse(shellHtml([`/assets/index-${build}.js`, '/assets/shared.css'])));
    }
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-EEE.js'])));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-FFF.js'])));
    expect(await (await cache.match('/__waves/customer-shell')).text()).toBe(customer);
    const left = await cachedAssets(cache);
    expect(left).toContain('/assets/index-000.js');
    expect(left).toContain('/assets/shared.css');
  });

  it('skips a superseded refresh: an earlier navigation whose response lands after a newer one', async () => {
    // Codex #4335 P1: navigation A begins before a deploy but its response is
    // slow; navigation B begins later, is answered by the new build and its
    // refresh commits shell B. When A's (older) response finally lands it
    // must neither replace shell B nor become the live build.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-000.js'])));

    let releaseA;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    let navs = 0;
    setFetch(async (request) => {
      if (request.mode === 'navigate') {
        navs += 1;
        if (navs === 1) { await gateA; return fakeResponse(shellHtml(['/assets/index-AAA.js'])); }
        return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      }
      return fakeResponse(`asset:${request.url}`);
    });

    const navAPromise = dispatchFetch('/admin/', { mode: 'navigate' }); // begins first, response parked
    await tick();
    await dispatchFetch('/admin/', { mode: 'navigate' }); // begins later, lands first, commits B
    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-BBB.js']));
    releaseA();
    await navAPromise;

    expect(await (await cache.match('/')).text()).toBe(shellHtml(['/assets/index-BBB.js']));
    await dispatchFetch('/assets/DashboardPageV2-BBB.js');
    expect((await cache.match('/assets/DashboardPageV2-BBB.js')).headers.get('x-waves-build').split(',')[0])
      .toBe(buildIdOf(['/assets/index-BBB.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/DashboardPageV2-BBB.js', '/assets/index-BBB.js', '/assets/index-CCC.js']);
  });

  it('merges a queued re-tag into the entry a refresh re-wrote meanwhile', async () => {
    // Pre-push Codex P1: shell A cached, B live after a failed refresh. A hit
    // on Shared-XYZ.js is parked while it reads the cached shell; refresh C,
    // whose shell references that asset, re-writes the entry tagged C. The
    // resumed re-tag must merge into that entry, not overwrite it with its
    // pre-refresh copy — or D's prune deletes it although C is retained.
    const cache = fakeCache();
    const { cacheCompleteShellResponse, dispatchFetch, setFetch, buildIdOf } = loadWorker(cache);
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    await dispatchFetch('/assets/Shared-XYZ.js'); // tagged A
    setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(shellHtml(['/assets/index-BBB.js']));
      if (request.url.includes('index-BBB.js')) return fakeResponse('boom', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await dispatchFetch('/admin/', { mode: 'navigate' }); // B live, never cached

    let releaseShell;
    const shellGate = new Promise(resolve => { releaseShell = resolve; });
    cache.store.set('https://portal.test/', gatedResponse(shellHtml(['/assets/index-AAA.js']), shellGate));
    const hit = await dispatchFetch('/assets/Shared-XYZ.js', { settle: false }); // parked reading the shell
    await tick();
    cache.store.set('https://portal.test/', fakeResponse(shellHtml(['/assets/index-AAA.js'])));
    setFetch(async (request) => fakeResponse(`asset:${request.url}`));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-CCC.js', '/assets/Shared-XYZ.js'])));
    releaseShell();
    await hit.settled();

    const tags = (await cache.match('/assets/Shared-XYZ.js')).headers.get('x-waves-build').split(',');
    expect(tags).toContain(buildIdOf(['/assets/index-CCC.js', '/assets/Shared-XYZ.js']));
    await cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-DDD.js'])));
    expect(await cachedAssets(cache)).toEqual(['/assets/Shared-XYZ.js', '/assets/index-CCC.js', '/assets/index-DDD.js']);
  });
});

// On weak cell signal a page load hangs instead of failing, so the worker
// answers it from the saved app copy after SLOW_NAV_MS, while the fetch runs on.
describe('service-worker slow page loads', () => {
  const OLD = ['/assets/index-OLD.js'];
  const NEW = ['/assets/index-NEW.js'];
  const savedHtml = shellHtml(OLD);
  const networkHtml = shellHtml(NEW);
  afterEach(() => { vi.useRealTimers(); });

  // The network answers a page load only once the test releases `gate`.
  function gatedNetwork() {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const serve = async (request) => {
      if (request.mode === 'navigate') { await gate; return fakeResponse(networkHtml); }
      if (request.url.includes('/build-assets.json')) return fakeResponse('[]', false);
      return fakeResponse(`asset:${request.url}`);
    };
    return { release, serve };
  }
  // Stored shells as the worker writes them: '/' holds the last page's HTML,
  // and the customer app's own copy sits apart. `saved: 'other'` stores only
  // another page's HTML at '/'.
  const CUSTOMER_SHELL_URL = '/__waves/customer-shell';
  async function start({ saved = true } = {}) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const cache = fakeCache();
    if (saved) await cache.put('/', fakeResponse(savedHtml));
    if (saved && saved !== 'other') await cache.put(CUSTOMER_SHELL_URL, fakeResponse(savedHtml));
    const worker = loadWorker(cache);
    const network = gatedNetwork();
    worker.setFetch(network.serve);
    // dispatchFetch resolves when the page's response does: track it.
    const load = (pathname = '/', options = {}) => {
      const state = { done: false };
      state.promise = worker.dispatchFetch(pathname, { mode: 'navigate', settle: false, ...options })
        .then(result => { state.done = true; return result; });
      return state;
    };
    return { cache, worker, network, load };
  }
  const bodyOf = (result) => result.response.body;

  it('serves the saved copy at 3 s, and the late network page still refreshes the saved copy', async () => {
    const { cache, network, load } = await start();
    const nav = load();
    await vi.advanceTimersByTimeAsync(2999);
    expect(nav.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(savedHtml);
    expect(await (await cache.match('/')).text()).toBe(savedHtml);
    network.release();
    await result.settled();
    expect(await (await cache.match('/')).text()).toBe(networkHtml);
  });

  it('does not move the live build to the late response the page never ran', async () => {
    const { cache, worker, network, load } = await start();
    // The new build's entry file 404s, so its refresh cannot commit and only
    // an advance from the late response could move the live build.
    const serve = network.serve;
    worker.setFetch(async (request) => (request.url.includes('index-NEW.js') ? fakeResponse('gone', false) : serve(request)));
    const nav = load();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await nav.promise;
    network.release();
    await result.settled();
    await worker.dispatchFetch('/assets/Lazy-XYZ.js');
    const lead = (await cache.match('/assets/Lazy-XYZ.js')).headers.get('x-waves-build').split(',')[0].replace(/^~/, '');
    expect(lead).toBe(worker.buildIdOf(OLD));
  });

  it('waits for the network when no saved copy exists, and returns its page', async () => {
    const { network, load } = await start({ saved: false });
    const nav = load();
    await vi.advanceTimersByTimeAsync(20000);
    expect(nav.done).toBe(false);
    network.release();
    expect(bodyOf(await nav.promise)).toBe(networkHtml);
  });

  it('answers a fast network at once, as before, and leaves no timer behind', async () => {
    const { cache, network, load } = await start();
    network.release();
    const result = await load().promise;
    expect(bodyOf(result)).toBe(networkHtml);
    await result.settled();
    expect(vi.getTimerCount()).toBe(0);
    expect(await (await cache.match('/')).text()).toBe(networkHtml);
  });

  it('still falls back to the saved copy when the network fails outright', async () => {
    const { worker, load } = await start();
    worker.setFetch(async () => { throw new TypeError('Failed to fetch'); });
    expect(bodyOf(await load().promise)).toBe(savedHtml);
  });

  it('starts no timer for a non-GET page load, and never saves its answer as the customer copy', async () => {
    const { cache, network, load } = await start();
    const nav = load('/', { method: 'POST' });
    await vi.advanceTimersByTimeAsync(20000);
    expect(nav.done).toBe(false);
    network.release();
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(networkHtml);
    await result.settled();
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(savedHtml);
  });

  it.each(['/login', '/?tab=billing'])('serves the saved copy at 3 s for the customer screen %s', async (path) => {
    const { load } = await start();
    const nav = load(path);
    await vi.advanceTimersByTimeAsync(3000);
    expect(bodyOf(await nav.promise)).toBe(savedHtml);
  });

  it.each([
    '/dashboard',
    `/pay/${'c'.repeat(32)}`,
    `/estimate/${'d'.repeat(32)}`,
    `/report/${'e'.repeat(32)}`,
    '/admin/dispatch',
    '/tech',
  ])('waits for the network on %s, which is not a customer app screen', async (path) => {
    const { network, load } = await start();
    const nav = load(path);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(20000);
    expect(nav.done).toBe(false);
    network.release();
    expect(bodyOf(await nav.promise)).toBe(networkHtml);
  });

  it('serves the saved copy when the HTML body breaks off before 3 s', async () => {
    const { worker, load } = await start();
    worker.setFetch(async (request) => (request.mode === 'navigate'
      ? gatedResponse(networkHtml, Promise.reject(new TypeError('network connection was lost')))
      : fakeResponse(`asset:${request.url}`)));
    const nav = load();
    await vi.advanceTimersByTimeAsync(10);
    expect(nav.done).toBe(true);
    expect(bodyOf(await nav.promise)).toBe(savedHtml);
  });

  it('shows the reconnect page when the HTML body breaks off and no saved copy exists', async () => {
    const { worker, load } = await start({ saved: false });
    worker.setFetch(async (request) => (request.mode === 'navigate'
      ? gatedResponse(networkHtml, Promise.reject(new TypeError('network connection was lost')))
      : fakeResponse(`asset:${request.url}`)));
    const result = await load().promise;
    expect(String(bodyOf(result))).toContain('Reconnecting');
  });

  it('serves the saved copy when the headers land fast but the HTML body stalls', async () => {
    const { worker, load } = await start();
    let releaseBody;
    const bodyGate = new Promise(resolve => { releaseBody = resolve; });
    worker.setFetch(async (request) => (request.mode === 'navigate'
      ? gatedResponse(networkHtml, bodyGate)
      : fakeResponse(`asset:${request.url}`)));
    const nav = load();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(savedHtml);
    releaseBody();
    await result.settled();
  });

  it('never answers a failed home load with a shell another page stored', async () => {
    const { worker, load } = await start({ saved: 'other' });
    worker.setFetch(async () => { throw new TypeError('Failed to fetch'); });
    expect(String(bodyOf(await load('/').promise))).toContain('Reconnecting');
  });

  it('never answers a slow home load with a shell another page stored', async () => {
    const { network, load } = await start({ saved: 'other' });
    const nav = load();
    await vi.advanceTimersByTimeAsync(20000);
    expect(nav.done).toBe(false);
    network.release();
    expect(bodyOf(await nav.promise)).toBe(networkHtml);
  });

  it('keeps the customer copy, and its assets, when a report page moves the shell', async () => {
    const { cache, worker, network, load } = await start();
    const oldEntry = fakeResponse('old entry');
    oldEntry.headers.set('x-waves-build', worker.buildIdOf(OLD));
    await cache.put('/assets/index-OLD.js', oldEntry);
    network.release();
    // A report page of a new build stores its HTML at '/' and prunes.
    await (await load(`/report/${'f'.repeat(32)}`).promise).settled();
    expect(await (await cache.match('/')).text()).toBe(networkHtml);
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(savedHtml);
    expect(await cache.match('/assets/index-OLD.js')).toBeTruthy();
  });

  it('rolls the customer copy back with its generation when its write fails', async () => {
    const { cache, network, load } = await start();
    cache.failPut = (url) => url.endsWith(CUSTOMER_SHELL_URL);
    network.release();
    await (await load('/').promise).settled();
    // Quota on both tries: the generation is not committed, '/' and the
    // customer copy keep the old build, and the new entry file is gone.
    expect(await (await cache.match('/')).text()).toBe(savedHtml);
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(savedHtml);
    expect(await cache.match('/assets/index-NEW.js')).toBeUndefined();
  });

  it('takes no shell-refresh turn for a body that stalls after the saved copy answered', async () => {
    const { cache, worker, load } = await start();
    const stalled = new Promise(() => {});
    worker.setFetch(async (request) => (request.mode === 'navigate'
      ? gatedResponse(networkHtml, stalled)
      : fakeResponse(`asset:${request.url}`)));
    const nav = load();
    await vi.advanceTimersByTimeAsync(3000);
    expect(bodyOf(await nav.promise)).toBe(savedHtml);
    // A healthy load right after still refreshes the shell: no lock is held.
    worker.setFetch(async (request) => (request.mode === 'navigate'
      ? fakeResponse(networkHtml)
      : fakeResponse(`asset:${request.url}`)));
    await (await load('/').promise).settled();
    expect(await (await cache.match('/')).text()).toBe(networkHtml);
  });

  it('keeps the files of the copy it served through the late refresh\'s prune', async () => {
    const { cache, network, load } = await start();
    // The served build's entry file lost its own tag (shared, capped).
    const entry = fakeResponse('old entry');
    entry.headers.set('x-waves-build', 'zzzzzzzzzzzzzzzz');
    await cache.put('/assets/index-OLD.js', entry);
    const nav = load();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(savedHtml);
    network.release();
    await result.settled();
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(networkHtml);
    expect(await cache.match('/assets/index-OLD.js')).toBeTruthy();
  });

  it('a customer screen load refreshes the customer copy', async () => {
    const { cache, network, load } = await start();
    network.release();
    await (await load('/').promise).settled();
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(networkHtml);
  });

  it('answers a failed home load offline with the customer copy after a report page moved the shell', async () => {
    const { cache, worker, network, load } = await start();
    network.release();
    await (await load(`/report/${'f'.repeat(32)}`).promise).settled();
    worker.setFetch(async () => { throw new TypeError('Failed to fetch'); });
    expect(bodyOf(await load('/').promise)).toBe(savedHtml);
    expect(await (await cache.match('/')).text()).toBe(networkHtml);
  });

  it('keeps the saved build live after the late refresh commits the new one', async () => {
    const { cache, worker, network, load } = await start();
    const nav = load();
    await vi.advanceTimersByTimeAsync(3000);
    const result = await nav.promise;
    network.release();
    await result.settled();
    // The refresh committed: the saved copy is now the new build.
    expect(await (await cache.match('/')).text()).toBe(networkHtml);
    await worker.dispatchFetch('/assets/Lazy-XYZ.js');
    const tags = (await cache.match('/assets/Lazy-XYZ.js')).headers.get('x-waves-build').split(',').map(t => t.replace(/^~/, ''));
    expect(tags).toContain(worker.buildIdOf(OLD));
  });

  it('leaves an offer link to the browser, with no timer', async () => {
    const { load } = await start();
    const result = await load(`/careers/offer/${'a'.repeat(64)}`).promise;
    expect(result.response).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  describe('the network-only mark', () => {
    it('makes a marked customer-screen load wait for the network', async () => {
      const { network, load } = await start();
      const nav = load('/?tab=visits&waves-network=1');
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(20000);
      expect(nav.done).toBe(false);
      network.release();
      expect(bodyOf(await nav.promise)).toBe(networkHtml);
    });

    it('shows the reconnect page, never the saved copy, when a marked load fails outright', async () => {
      const { worker, load } = await start();
      worker.setFetch(async () => { throw new TypeError('Failed to fetch'); });
      expect(String(bodyOf(await load('/?waves-network=1').promise))).toContain('Reconnecting');
    });

    it('shows the reconnect page when a marked load breaks off mid-page', async () => {
      const { worker, load } = await start();
      worker.setFetch(async (request) => (request.mode === 'navigate'
        ? gatedResponse(networkHtml, Promise.reject(new TypeError('network connection was lost')))
        : fakeResponse(`asset:${request.url}`)));
      expect(String(bodyOf(await load('/?waves-network=1').promise))).toContain('Reconnecting');
    });

    it('rides on its own load only: the next unmarked load gets the saved copy again', async () => {
      const { worker, network, load } = await start();
      network.release();
      await (await load('/?waves-network=1').promise).settled();
      const next = gatedNetwork();
      worker.setFetch(next.serve);
      const nav = load('/');
      await vi.advanceTimersByTimeAsync(3000);
      expect(bodyOf(await nav.promise)).toBe(networkHtml); // the marked load refreshed the saved copy
      next.release();
    });
  });
});

describe('service-worker saved-first customer copy', () => {
  const HOUR = 60 * 60 * 1000;
  const CUSTOMER_SHELL_URL = '/__waves/customer-shell';
  const OLD = ['/assets/index-OLD.js'];
  const NEW = ['/assets/index-NEW.js'];
  const OLD_FILES = ['/assets/index-OLD.js', '/assets/Portal-OLD.js'];
  const NEW_FILES = ['/assets/index-NEW.js', '/assets/Portal-NEW.js'];
  const savedHtml = shellHtml(OLD);
  const networkHtml = shellHtml(NEW);
  afterEach(() => { vi.useRealTimers(); });

  // The new build's answers, with the network held until the test releases
  // it. `customerList` is what /customer-build-assets.json says (null: 404).
  function gatedNetwork({ customerList = NEW_FILES, failFile = null } = {}) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const serve = async (request) => {
      if (request.mode === 'navigate') { await gate; return fakeResponse(networkHtml); }
      if (request.url.includes('/build-assets.json')) return fakeResponse(JSON.stringify([...NEW_FILES, '/assets/Other-NEW.js']));
      if (request.url.includes('/customer-build-assets.json')) return customerList ? fakeResponse(JSON.stringify(customerList)) : fakeResponse('', false);
      if (failFile && request.url.endsWith(failFile)) return fakeResponse('gone', false);
      return fakeResponse(`asset:${request.url}`);
    };
    return { release, serve };
  }
  // The customer copy as a commit stores it. `savedAt` null: no stamp;
  // `files` null: no file list; `cached`: which of the files are in the cache.
  async function start({ savedAt = 0, files = OLD_FILES, cached = OLD_FILES, network = {} } = {}) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const cache = fakeCache();
    const headers = {};
    if (savedAt !== null) headers['x-waves-saved-at'] = String(Date.now() - savedAt);
    if (files) headers['x-waves-copy-files'] = files.join(',');
    await cache.put('/', fakeResponse(savedHtml));
    await cache.put(CUSTOMER_SHELL_URL, new FakeResponse(savedHtml, { headers }));
    for (const file of cached) await cache.put(file, fakeResponse(`old:${file}`));
    const worker = loadWorker(cache);
    const net = gatedNetwork(network);
    worker.setFetch(net.serve);
    const load = (pathname = '/', options = {}) => {
      const state = { done: false };
      state.promise = worker.dispatchFetch(pathname, { mode: 'navigate', settle: false, ...options })
        .then(result => { state.done = true; return result; });
      return state;
    };
    return { cache, worker, net, load };
  }
  const bodyOf = (result) => result.response.body;
  // The page opens before 3 s: the saved-first rule, not the slow-network one.
  async function servedFirst(nav) {
    await vi.advanceTimersByTimeAsync(10);
    return nav.done;
  }

  it('serves a young, whole copy before the network answers, with no slow-network timer', async () => {
    const { net, load } = await start({ savedAt: 2 * HOUR });
    const nav = load();
    expect(await servedFirst(nav)).toBe(true);
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(savedHtml);
    expect(vi.getTimerCount()).toBe(0);
    net.release();
    await result.settled();
  });

  it('saves the new build in the background, so the next open serves it first', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR });
    const nav = load();
    expect(await servedFirst(nav)).toBe(true);
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(savedHtml);
    net.release();
    await result.settled();
    const copy = await cache.match(CUSTOMER_SHELL_URL);
    expect(await copy.text()).toBe(networkHtml);
    expect(Number(copy.headers.get('x-waves-saved-at'))).toBe(Date.now());
    expect(copy.headers.get('x-waves-copy-files')).toBe(NEW_FILES.join(','));
    // The new build's customer chunk is cached, tagged with that build.
    expect(await cachedAssets(cache)).toEqual(expect.arrayContaining(NEW_FILES));
    expect(claimIds(await cache.match('/assets/Portal-NEW.js'))).toContain(worker.buildIdOf(NEW));
    // A file outside the customer list (another page of the build) is not fetched.
    expect(await cache.match('/assets/Other-NEW.js')).toBeUndefined();
    // The next open: the new copy, before the network answers.
    const next = load();
    expect(await servedFirst(next)).toBe(true);
    expect(bodyOf(await next.promise)).toBe(networkHtml);
  });

  it('keeps the saved build live while the page runs it, and the served build\'s files through the prune', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR });
    const nav = load();
    const result = await nav.promise;
    net.release();
    await result.settled();
    await worker.dispatchFetch('/assets/Lazy-XYZ.js');
    expect(claimIds(await cache.match('/assets/Lazy-XYZ.js'))[0]).toBe(worker.buildIdOf(OLD));
    expect(await cache.match('/assets/Portal-OLD.js')).toBeTruthy();
  });

  it('keeps a copy\'s listed files through a prune even when the build has no file list and lost its tags', async () => {
    const { cache, worker } = await start({ savedAt: HOUR });
    const stray = fakeResponse('x');
    stray.headers.set('x-waves-build', 'zzzzzzzzzzzzzzzz');
    await cache.put('/assets/Portal-OLD.js', stray);
    await worker.pruneStaleAssets(cache, ['aaaaaaaaaaaaaaaa']);
    expect(await cache.match('/assets/Portal-OLD.js')).toBeTruthy();
  });

  it.each([
    ['too old (25 h)', { savedAt: 25 * HOUR }],
    ['saved in the future', { savedAt: -HOUR }],
    ['unstamped', { savedAt: null }],
    ['without a file list', { files: null }],
    ['missing one of its chunks', { cached: ['/assets/index-OLD.js'] }],
    ['listing files that omit its own entry file', { files: ['/assets/Portal-OLD.js'] }],
  ])('takes the slow-network path for a copy %s', async (_name, options) => {
    const { net, load } = await start({ savedAt: HOUR, ...options });
    const nav = load();
    await vi.advanceTimersByTimeAsync(2999);
    expect(nav.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(savedHtml);
    net.release();
    await result.settled();
  });

  it('serves a copy just inside 24 h first', async () => {
    const { load } = await start({ savedAt: 24 * HOUR - 1000 });
    expect(await servedFirst(load())).toBe(true);
  });

  it('answers a fast network page with the network page when the copy is not young', async () => {
    const { net, load } = await start({ savedAt: 25 * HOUR });
    net.release();
    expect(bodyOf(await load().promise)).toBe(networkHtml);
  });

  it('never serves the copy first to a network-only load, a heal reload', async () => {
    const { net, load } = await start({ savedAt: HOUR });
    const nav = load('/?tab=visits&waves-network=1');
    await vi.advanceTimersByTimeAsync(20000);
    expect(nav.done).toBe(false);
    net.release();
    expect(bodyOf(await nav.promise)).toBe(networkHtml);
  });

  it.each([
    '/admin/dispatch',
    '/tech',
    `/report/${'e'.repeat(32)}`,
    `/pay/${'c'.repeat(32)}`,
    '/dashboard',
  ])('leaves %s to the network, which is not a customer screen', async (path) => {
    const { net, load } = await start({ savedAt: HOUR });
    const nav = load(path);
    await vi.advanceTimersByTimeAsync(20000);
    expect(nav.done).toBe(false);
    net.release();
    expect(bodyOf(await nav.promise)).toBe(networkHtml);
  });

  it('leaves a form post to the network', async () => {
    const { net, load } = await start({ savedAt: HOUR });
    const nav = load('/', { method: 'POST' });
    await vi.advanceTimersByTimeAsync(20000);
    expect(nav.done).toBe(false);
    net.release();
    expect(bodyOf(await nav.promise)).toBe(networkHtml);
  });

  it.each(['/login', '/?tab=billing'])('serves the copy first on the customer screen %s', async (path) => {
    const { load } = await start({ savedAt: HOUR });
    expect(await servedFirst(load(path))).toBe(true);
  });

  it('stamps the copy the install stores, with its customer files', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const cache = fakeCache();
    const worker = loadWorker(cache);
    const net = gatedNetwork();
    net.release();
    // The install asks for '/' with no request mode.
    worker.setFetch(async (request) => net.serve(request.url === '/' ? { ...request, mode: 'navigate' } : request));
    await worker.dispatchInstall();
    const copy = await cache.match(CUSTOMER_SHELL_URL);
    expect(await copy.text()).toBe(networkHtml);
    expect(Number(copy.headers.get('x-waves-saved-at'))).toBe(Date.now());
    expect(copy.headers.get('x-waves-copy-files')).toBe(NEW_FILES.join(','));
    // The install fetches no chunk beyond the shell's own files, so it is never slowed by them.
    expect(await cache.match('/assets/Portal-NEW.js')).toBeUndefined();
  });

  it('stamps a copy with no file list when the build publishes none, so it is never served first', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR, network: { customerList: null } });
    net.release();
    await (await load('/?waves-network=1').promise).settled();
    const copy = await cache.match(CUSTOMER_SHELL_URL);
    expect(await copy.text()).toBe(networkHtml);
    expect(copy.headers.get('x-waves-copy-files')).toBeNull();
    worker.setFetch(gatedNetwork().serve);
    const next = load();
    await vi.advanceTimersByTimeAsync(2999);
    expect(next.done).toBe(false);
  });

  it('refuses a customer list that does not name the shell\'s own files', async () => {
    const { cache, net, load } = await start({ savedAt: HOUR, network: { customerList: ['/assets/Portal-NEW.js'] } });
    net.release();
    await (await load('/?waves-network=1').promise).settled();
    expect((await cache.match(CUSTOMER_SHELL_URL)).headers.get('x-waves-copy-files')).toBeNull();
  });

  it('keeps serving the slow-network copy while a chunk of the new build failed, and a later refresh completes it', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR, network: { failFile: 'Portal-NEW.js' } });
    net.release();
    await (await load('/?waves-network=1').promise).settled();
    // The new copy is committed, but one chunk is missing: not served first.
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(networkHtml);
    expect(await cache.match('/assets/Portal-NEW.js')).toBeUndefined();
    const still = gatedNetwork({ failFile: 'Portal-NEW.js' });
    worker.setFetch(still.serve);
    const blocked = load();
    await vi.advanceTimersByTimeAsync(2999);
    expect(blocked.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    still.release();
    await (await blocked.promise).settled();
    // The signal is back: the next refresh fetches only what is missing.
    const healthy = gatedNetwork();
    healthy.release();
    worker.setFetch(healthy.serve);
    await (await load('/?waves-network=1').promise).settled();
    expect(await cache.match('/assets/Portal-NEW.js')).toBeTruthy();
    expect(await servedFirst(load())).toBe(true);
  });

  it('answers with a ready network page while the cache check is still reading', async () => {
    const { cache, net, load } = await start({ savedAt: HOUR });
    let releaseCache;
    cache.matchGate = new Promise(resolve => { releaseCache = resolve; });
    net.release();
    const nav = load();
    await vi.advanceTimersByTimeAsync(10);
    expect(nav.done).toBe(true);
    expect(bodyOf(await nav.promise)).toBe(networkHtml);
    releaseCache();
  });

  it('counts the 3 s deadline from the start of the navigation, not from the end of a slow cache check', async () => {
    const { cache, net, load } = await start({ savedAt: null });
    let releaseCache;
    cache.matchGate = new Promise(resolve => { releaseCache = resolve; });
    const nav = load();
    await vi.advanceTimersByTimeAsync(2000);
    releaseCache();
    await vi.advanceTimersByTimeAsync(999);
    expect(nav.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const result = await nav.promise;
    expect(bodyOf(result)).toBe(savedHtml);
    net.release();
    await result.settled();
  });

  it('releases the shell-refresh lock before the chunk warm, so a hung chunk fetch holds back no install', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR });
    worker.setFetch(async (request) => (request.url.endsWith('Portal-NEW.js') ? new Promise(() => {}) : net.serve(request)));
    net.release();
    const nav = await load('/?waves-network=1').promise;
    const settled = nav.settled();
    await vi.advanceTimersByTimeAsync(1000);
    // The new copy is committed; the warm of Portal-NEW.js is still hanging.
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(networkHtml);
    // An install takes the same lock: it finishes while the warm hangs.
    worker.setFetch(async (request) => (request.url.endsWith('Portal-NEW.js') ? new Promise(() => {}) : net.serve(request.url === '/' ? { ...request, mode: 'navigate' } : request)));
    await worker.dispatchInstall();
    // Each warm fetch ends at its own limit, and the event's work then settles.
    await vi.advanceTimersByTimeAsync(20000);
    await settled;
    expect(await cache.match('/assets/Portal-NEW.js')).toBeUndefined();
  });

  it('writes no chunk for a build the customer copy has moved past', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR });
    let releaseChunk;
    const chunkGate = new Promise(resolve => { releaseChunk = resolve; });
    worker.setFetch(async (request) => {
      if (request.url.endsWith('Portal-NEW.js')) { await chunkGate; return fakeResponse('late chunk'); }
      return net.serve(request);
    });
    net.release();
    const settled = (await load('/?waves-network=1').promise).settled();
    await vi.advanceTimersByTimeAsync(10);
    // A newer build's copy lands while the old build's chunk is still on its way.
    await cache.put(CUSTOMER_SHELL_URL, new FakeResponse(shellHtml(['/assets/index-NEWER.js']), { headers: { 'x-waves-saved-at': String(Date.now()) } }));
    releaseChunk();
    await settled;
    expect(await cache.match('/assets/Portal-NEW.js')).toBeUndefined();
  });

  it('reads a chunk body under its deadline before the write lock, so a body that stalls after its headers blocks no write', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR });
    worker.setFetch(async (request) => (request.url.endsWith('Portal-NEW.js')
      ? new FakeResponse(new StalledBody(), { status: 200 })
      : net.serve(request)));
    net.release();
    const settled = (await load('/?waves-network=1').promise).settled();
    await vi.advanceTimersByTimeAsync(1000);
    // The asset-write lock is free while the body is still stalled: a prune runs.
    let pruned = false;
    worker.pruneStaleAssets(cache, [worker.buildIdOf(NEW)]).then(() => { pruned = true; });
    await vi.advanceTimersByTimeAsync(10);
    expect(pruned).toBe(true);
    await vi.advanceTimersByTimeAsync(20000);
    await settled;
    expect(await cache.match('/assets/Portal-NEW.js')).toBeUndefined();
  });

  it('stores a chunk that arrives in time with its status, headers and a build tag', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR });
    worker.setFetch(async (request) => (request.url.endsWith('Portal-NEW.js')
      ? new FakeResponse('portal code', { status: 200, headers: { 'content-type': 'text/javascript' } })
      : net.serve(request)));
    net.release();
    await (await load('/?waves-network=1').promise).settled();
    const stored = await cache.match('/assets/Portal-NEW.js');
    expect(await stored.text()).toBe('portal code');
    expect(stored.status).toBe(200);
    expect(stored.headers.get('content-type')).toBe('text/javascript');
    expect(claimIds(stored)).toContain(worker.buildIdOf(NEW));
  });

  describe('the customer file list read', () => {
    const stalls = {
      'headers that never arrive': () => new Promise(() => {}),
      'a body that never ends': () => new FakeResponse(new StalledBody(), { status: 200 }),
    };
    it.each(Object.keys(stalls))('ends at 5 s with %s: the copy is stored with no list and no chunk is fetched', async (name) => {
      const { cache, worker, net, load } = await start({ savedAt: HOUR });
      const fetched = [];
      worker.setFetch(async (request) => {
        fetched.push(request.url);
        return request.url.includes('/customer-build-assets.json') ? stalls[name]() : net.serve(request);
      });
      net.release();
      const settled = (await load('/?waves-network=1').promise).settled();
      await vi.advanceTimersByTimeAsync(4999);
      expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(savedHtml);
      await vi.advanceTimersByTimeAsync(1);
      await settled;
      const copy = await cache.match(CUSTOMER_SHELL_URL);
      expect(await copy.text()).toBe(networkHtml);
      expect(copy.headers.get('x-waves-copy-files')).toBeNull();
      expect(fetched.some(url => url.endsWith('Portal-NEW.js'))).toBe(false);
    });
  });

  it('does not fetch a chunk it already holds, and only claims it for the new build', async () => {
    const { cache, worker, net, load } = await start({ savedAt: HOUR, cached: [...OLD_FILES, '/assets/Portal-NEW.js'] });
    const fetched = [];
    worker.setFetch(async (request) => { fetched.push(request.url); return net.serve(request); });
    net.release();
    await (await load('/?waves-network=1').promise).settled();
    expect(fetched.filter(url => url.endsWith('Portal-NEW.js'))).toEqual([]);
    expect(claimIds(await cache.match('/assets/Portal-NEW.js'))).toContain(worker.buildIdOf(NEW));
  });
});

describe('admin isolated shell slow-network fallback', () => {
  const ADMIN_SHELL_URL = '/__waves/admin-shell';
  const CUSTOMER_SHELL_URL = '/__waves/customer-shell';

  it('stores /admin/* shell under ADMIN_SHELL_URL without overwriting CUSTOMER_SHELL_URL and excludes /admin/login', async () => {
    const cache = fakeCache();
    const customerHtml = `<html><head><title>Customer</title><script src="/assets/index-CUST.js"></script></head></html>`;
    const adminHtml = `<html><head><title>Waves Admin</title><script src="/assets/index-ADMIN.js"></script></head></html>`;
    await cache.put(CUSTOMER_SHELL_URL, fakeResponse(customerHtml));
    await cache.put('/', fakeResponse(customerHtml));
    const worker = loadWorker(cache);
    worker.setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(adminHtml);
      return fakeResponse(`asset:${request.url}`);
    });

    await worker.dispatchFetch('/admin/login', { mode: 'navigate' });
    expect(await cache.match(ADMIN_SHELL_URL)).toBeUndefined();

    await worker.dispatchFetch('/admin/schedule', { mode: 'navigate' });
    expect(await (await cache.match(ADMIN_SHELL_URL)).text()).toBe(adminHtml);
    expect(await (await cache.match(CUSTOMER_SHELL_URL)).text()).toBe(customerHtml);
  });

  it('serves network-first for fast /admin/* loads, falls back to ADMIN_SHELL_URL past 3 s, and respects waves-network=1', async () => {
    vi.useFakeTimers();
    try {
      const cache = fakeCache();
      const cachedAdminHtml = `<html><head><title>Admin Old</title><script src="/assets/index-OLD.js"></script></head></html>`;
      const freshAdminHtml = `<html><head><title>Admin New</title><script src="/assets/index-NEW.js"></script></head></html>`;
      await cache.put(ADMIN_SHELL_URL, fakeResponse(cachedAdminHtml));
      const worker = loadWorker(cache);

      // Fast network wins (network-first, never saved-first).
      worker.setFetch(async (request) => (request.mode === 'navigate' ? fakeResponse(freshAdminHtml) : fakeResponse('asset')));
      const fast = await worker.dispatchFetch('/admin/schedule', { mode: 'navigate' });
      expect(await fast.response.text()).toBe(freshAdminHtml);

      // Slow network (>3 s) falls back to ADMIN_SHELL_URL.
      await cache.put(ADMIN_SHELL_URL, fakeResponse(cachedAdminHtml));
      let releaseSlow;
      worker.setFetch(async (request) => {
        if (request.mode === 'navigate') return new Promise((resolve) => { releaseSlow = () => resolve(fakeResponse(freshAdminHtml)); });
        return fakeResponse('asset');
      });
      const slowNav = worker.dispatchFetch('/admin/quotes', { mode: 'navigate', settle: false });
      await vi.advanceTimersByTimeAsync(3005);
      const { response: slowRes, settled } = await slowNav;
      expect(await slowRes.text()).toBe(cachedAdminHtml);
      releaseSlow();
      await settled();

      // ?waves-network=1 skips ADMIN_SHELL_URL even when offline.
      worker.setFetch(async () => { throw new TypeError('offline'); });
      const heal = await worker.dispatchFetch('/admin/schedule?waves-network=1', { mode: 'navigate' });
      expect(await heal.response.text()).toContain('Reconnecting');
    } finally {
      vi.useRealTimers();
    }
  });

  it('retains ADMIN_SHELL_URL build assets during pruneStaleAssets', async () => {
    const cache = fakeCache();
    const adminHtml = shellHtml(['/assets/index-ADMIN.js']);
    const worker = loadWorker(cache);
    const adminBuild = worker.buildIdOf(['/assets/index-ADMIN.js']);
    await cache.put(ADMIN_SHELL_URL, fakeResponse(adminHtml));
    await cache.put('/assets/index-ADMIN.js', new FakeResponse('admin-entry', {
      status: 200,
      headers: { 'x-waves-build': adminBuild },
    }));
    await cache.put('/assets/stale-OTHER.js', new FakeResponse('stale', {
      status: 200,
      headers: { 'x-waves-build': 'oldbuild' },
    }));

    await worker.pruneStaleAssets(cache, ['currentbuild']);
    expect(await cache.match('/assets/index-ADMIN.js')).toBeTruthy();
    expect(await cache.match('/assets/stale-OTHER.js')).toBeUndefined();
  });

  it('caches and retains listed admin core route chunks before promoting ADMIN_SHELL_URL', async () => {
    const cache = fakeCache();
    const adminHtml = '<html><head><script src="/assets/index-NEW.js"></script>'
      + `<script type="application/json" id="${FIELD_VIEW_ASSETS_ID}">${JSON.stringify(['/assets/TodayShell-NEW.js'])}</script>`
      + '</head></html>';
    const worker = loadWorker(cache);
    worker.setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(adminHtml);
      if (request.url.includes('/build-assets.json')) {
        return fakeResponse(JSON.stringify(['/assets/index-NEW.js', '/assets/TodayShell-NEW.js', '/assets/DispatchPageV2-NEW.js']));
      }
      if (request.url.includes('/admin-core-build-assets.json')) {
        return fakeResponse(JSON.stringify(['/assets/index-NEW.js', '/assets/TodayShell-NEW.js', '/assets/DispatchPageV2-NEW.js']));
      }
      return fakeResponse(`asset:${request.url}`);
    });

    await worker.dispatchFetch('/admin/schedule', { mode: 'navigate' });
    expect(await (await cache.match(ADMIN_SHELL_URL)).text()).toBe(adminHtml);
    expect(await cache.match('/assets/TodayShell-NEW.js')).toBeTruthy();
    expect(await cache.match('/assets/DispatchPageV2-NEW.js')).toBeTruthy();

    // Even after a future build prunes stale assets, ADMIN_SHELL_URL retains its core chunks.
    await worker.pruneStaleAssets(cache, ['newerbuild']);
    expect(await cache.match('/assets/TodayShell-NEW.js')).toBeTruthy();
    expect(await cache.match('/assets/DispatchPageV2-NEW.js')).toBeTruthy();
  });

  it('retains the previous complete ADMIN_SHELL_URL copy if a new build core route chunk fails to cache', async () => {
    const cache = fakeCache();
    const oldAdminHtml = '<html><head><script src="/assets/index-OLD.js"></script>'
      + `<script type="application/json" id="${FIELD_VIEW_ASSETS_ID}">${JSON.stringify(['/assets/TodayShell-OLD.js'])}</script>`
      + '</head></html>';
    const newAdminHtml = '<html><head><script src="/assets/index-NEW.js"></script>'
      + `<script type="application/json" id="${FIELD_VIEW_ASSETS_ID}">${JSON.stringify(['/assets/TodayShell-NEW.js'])}</script>`
      + '</head></html>';
    const worker = loadWorker(cache);

    // First, cache the complete old admin shell + Today chunk.
    worker.setFetch(async (request) => (request.mode === 'navigate' ? fakeResponse(oldAdminHtml) : fakeResponse(`asset:${request.url}`)));
    await worker.dispatchFetch('/admin/schedule', { mode: 'navigate' });
    expect(await (await cache.match(ADMIN_SHELL_URL)).text()).toBe(oldAdminHtml);
    expect(await cache.match('/assets/TodayShell-OLD.js')).toBeTruthy();

    // Next deploy: TodayShell-NEW.js fails (404). ADMIN_SHELL_URL must stay on the complete old build.
    worker.setFetch(async (request) => {
      if (request.mode === 'navigate') return fakeResponse(newAdminHtml);
      if (request.url.endsWith('/assets/TodayShell-NEW.js')) return fakeResponse('missing', false);
      return fakeResponse(`asset:${request.url}`);
    });
    await worker.dispatchFetch('/admin/schedule', { mode: 'navigate' });
    expect(await (await cache.match(ADMIN_SHELL_URL)).text()).toBe(oldAdminHtml);
    expect(await cache.match('/assets/TodayShell-OLD.js')).toBeTruthy();
    expect(await cache.match('/assets/TodayShell-NEW.js')).toBeUndefined();
  });
});

describe("a page load uses the app's first files that are saved already", () => {
  const ADMIN_SHELL_URL = '/__waves/admin-shell';
  const SHARED = '/assets/app-shared-S.js';
  // Build N: its first file and one that every build shares.
  const filesOf = (n) => [`/assets/index-${n}.js`, SHARED];
  // `has` is the build whose files this server holds; `html` the build whose page it sends.
  const serverOn = (html, has = html) => vi.fn(async (request) => {
    const path = request.url.replace('https://portal.test', '');
    if (path === '/build-assets.json') return fakeResponse(JSON.stringify(filesOf(has)));
    if (path.endsWith('build-assets.json')) return fakeResponse('none', false);
    if (!path.startsWith('/assets/')) return fakeResponse(shellHtml(filesOf(html)));
    return fakeResponse(`asset:${path}`, filesOf(has).includes(path));
  });
  const filesAsked = (server) => server.mock.calls.map(([request]) => request.url).filter((url) => url.startsWith('/assets/'));
  async function opened(n, page = '/admin/dispatch') {
    const cache = fakeCache();
    const worker = loadWorker(cache);
    worker.setFetch(serverOn(n));
    await worker.dispatchFetch(page, { mode: 'navigate' });
    return { cache, worker };
  }

  it.each(['/admin/dispatch', '/'])('opening %s again downloads none of them, and after a release only the new one', async (page) => {
    const { cache, worker } = await opened('A', page);
    const same = serverOn('A');
    worker.setFetch(same);
    await worker.dispatchFetch(page, { mode: 'navigate' });
    expect(filesAsked(same)).toEqual([]);
    const next = serverOn('B');
    worker.setFetch(next);
    await worker.dispatchFetch(page, { mode: 'navigate' });
    expect(filesAsked(next)).toEqual(['/assets/index-B.js']);
    expect(await (await cache.match('/')).text()).toBe(shellHtml(filesOf('B')));
    expect(await cachedAssets(cache)).toEqual([SHARED, '/assets/index-A.js', '/assets/index-B.js']);
  });

  it('a used file is kept for the build that uses it now, however many releases later', async () => {
    const { cache, worker } = await opened('A');
    for (const n of ['B', 'C', 'D', 'E']) {
      worker.setFetch(serverOn(n));
      await worker.dispatchFetch('/admin/dispatch', { mode: 'navigate' });
    }
    expect(await cachedAssets(cache)).toEqual([SHARED, '/assets/index-D.js', '/assets/index-E.js']);
  });

  it('a release between the page and its files leaves the saved app whole', async () => {
    const { cache, worker } = await opened('A');
    worker.setFetch(serverOn('B', 'C'));
    await worker.dispatchFetch('/admin/dispatch', { mode: 'navigate' });
    expect(await (await cache.match('/')).text()).toBe(shellHtml(filesOf('A')));
    expect(await (await cache.match(ADMIN_SHELL_URL)).text()).toBe(shellHtml(filesOf('A')));
    expect(await cachedAssets(cache)).toEqual([SHARED, '/assets/index-A.js']);
  });

  it('a page whose files are all saved is kept even when the server has moved on', async () => {
    const { cache, worker } = await opened('A');
    worker.setFetch(serverOn('B'));
    await worker.dispatchFetch('/admin/dispatch', { mode: 'navigate' });
    worker.setFetch(serverOn('A', 'B'));
    await worker.dispatchFetch('/admin/dispatch', { mode: 'navigate' });
    expect(await (await cache.match('/')).text()).toBe(shellHtml(filesOf('A')));
    for (const file of filesOf('A')) expect(await cache.match(file)).toBeTruthy();
  });

  it('an install asks the server for every one of them', async () => {
    const { worker } = await opened('A');
    const server = serverOn('A');
    worker.setFetch(server);
    await worker.dispatchInstall();
    expect(filesAsked(server)).toEqual(filesOf('A'));
  });
});

// The server answers every file with "Vary: Origin". A page asks for its scripts with an Origin
// header, and the worker asks without one, so the cache kept each one's files from the other:
// opened with no signal, the app stayed blank.
describe('files the server answers with "Vary: Origin"', () => {
  const page = { mode: 'cors', headers: { origin: 'https://portal.test' } };
  const varied = (body) => new FakeResponse(body, { headers: { Vary: 'Origin' } });
  const noSignal = async () => { throw new TypeError('Failed to fetch'); };

  it('gives a page its scripts with no signal, from the files the worker stored', async () => {
    const worker = loadWorker(fakeCache());
    worker.setFetch(async (request) => varied(`asset:${request.url}`));
    await worker.cacheCompleteShellResponse(fakeResponse(shellHtml(['/assets/index-AAA.js'])));

    worker.setFetch(noSignal);
    const { response } = await worker.dispatchFetch('/assets/index-AAA.js', page);
    expect(await response.text()).toBe('asset:/assets/index-AAA.js');
  });

  it('finds the file a page asked for when the worker looks for it by its path', async () => {
    const cache = fakeCache();
    const worker = loadWorker(cache);
    worker.setFetch(async (request) => varied(`asset:${request.url}`));
    await worker.dispatchFetch('/assets/Chunk-AAA.js', page);

    expect(await (await cache.match('/assets/Chunk-AAA.js')).text()).toBe('asset:https://portal.test/assets/Chunk-AAA.js');
  });

  it('gives a page the file an older worker stored with its Vary header', async () => {
    const cache = fakeCache();
    await cache.put('/assets/index-AAA.js', varied('saved before'));
    const worker = loadWorker(cache);
    worker.setFetch(noSignal);

    const { response } = await worker.dispatchFetch('/assets/index-AAA.js', page);
    expect(await response.text()).toBe('saved before');
  });
});
