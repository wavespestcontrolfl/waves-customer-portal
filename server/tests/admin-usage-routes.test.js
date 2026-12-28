process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

jest.mock('../models/db', () => {
  const fn = jest.fn();
  fn.raw = jest.fn((sql) => ({ __raw: sql }));
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, res, next) => {
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const users = {
      admin: { id: 'a0000000-0000-4000-8000-000000000001', role: 'admin', name: 'Owner' },
      tech: { id: 'b0000000-0000-4000-8000-000000000002', role: 'technician', name: 'Tech' },
    };
    const user = users[token];
    if (!user) return res.status(401).json({ error: 'Admin authentication required' });
    req.technician = user;
    req.technicianId = user.id;
    req.techRole = user.role;
    return next();
  },
  requireAdmin: (req, res, next) => (
    req.techRole === 'admin' ? next() : res.status(403).json({ error: 'Admin access required' })
  ),
  requireTechOrAdmin: (req, res, next) => (
    ['admin', 'technician'].includes(req.techRole)
      ? next()
      : res.status(403).json({ error: 'Staff access required' })
  ),
}));

const express = require('express');
const db = require('../models/db');
const adminUsageRouter = require('../routes/admin-usage');

function appServer() {
  const app = express();
  app.use(express.json());
  app.use('/admin/usage', adminUsageRouter);
  app.use((err, _req, res, _next) => {
    res.status(err.status || 500).json({ error: err.message });
  });
  const server = app.listen(0);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl };
}

async function withServer(fn) {
  const { server, baseUrl } = appServer();
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// Minimal chainable knex fake. Every builder method returns the chain; the
// chain records calls and resolves to `result` (or `firstResult` after
// .first()). insert() resolves immediately and records the row.
function makeChain(result = []) {
  const calls = { where: [], insert: null, firstCalled: false };
  const chain = {
    calls,
    then(resolve, reject) {
      return Promise.resolve(calls.firstCalled ? chain.__first : result)
        .then(resolve, reject);
    },
    catch() { return this; },
  };
  for (const m of [
    'select', 'count', 'countDistinct', 'max', 'groupBy', 'orderBy',
    'whereNotNull', 'join',
  ]) {
    chain[m] = jest.fn(() => chain);
  }
  chain.where = jest.fn((...args) => {
    calls.where.push(args);
    return chain;
  });
  chain.first = jest.fn(() => {
    calls.firstCalled = true;
    return chain;
  });
  chain.insert = jest.fn((row) => {
    calls.insert = row;
    return Promise.resolve([]);
  });
  chain.__first = undefined;
  return chain;
}

beforeEach(() => {
  jest.clearAllMocks();
  db.raw.mockImplementation((sql) => ({ __raw: sql }));
});

describe('admin usage: auth gating', () => {
  test('POST /track requires authentication', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageKey: 'dashboard' }),
      });
      expect(res.status).toBe(401);
    });
  });

  test('GET /summary scope=all rejects non-admin staff', async () => {
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/summary?scope=all`, {
        headers: { Authorization: 'Bearer tech' },
      });
      expect(res.status).toBe(403);
    });
  });
});

describe('admin usage: POST /track', () => {
  test('logs how long known screens took to open, drops anything else, and keeps the page view either way', async () => {
    const logger = require('../services/logger');
    const track = async (opens) => {
      logger.info.mockClear();
      const chain = makeChain();
      db.mockImplementation(() => chain);
      await withServer(async (baseUrl) => {
        const res = await fetch(`${baseUrl}/admin/usage/track`, {
          method: 'POST',
          headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' },
          body: JSON.stringify({ pageKey: 'customers', path: '/admin/customers', opens }),
        });
        expect(res.status).toBe(204);
      });
      expect(chain.calls.insert).not.toHaveProperty('opens');
      return logger.info.mock.calls;
    };
    expect(await track([
      { screen: 'schedule', ms: 412, note: 'Alice Smith' }, { screen: 'Alice Smith', ms: 5 }, { screen: 'customers', ms: '9' }, { screen: 'customers', ms: 1e9 }, null,
    ])).toEqual([['[admin-timing] screen open', { screen: 'schedule', ms: 412 }]]);
    expect(await track(Array(40).fill({ screen: 'schedule', ms: 1 }))).toHaveLength(10);
    expect(await track('schedule')).toEqual([]);
  });

  test('valid page view inserts a row for the authenticated staff member', async () => {
    const chain = makeChain();
    db.mockImplementation(() => chain);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pageKey: 'customers',
          path: '/admin/customers/:id',
          tab: 'notes',
          source: 'sidebar',
        }),
      });
      expect(res.status).toBe(204);
      expect(chain.calls.insert).toEqual({
        technician_id: 'a0000000-0000-4000-8000-000000000001',
        event_type: 'page_view',
        page_key: 'customers',
        path: '/admin/customers/:id',
        tab: 'notes',
        source: 'sidebar',
        stale_build: null,
        reload_hold: null,
      });
    });
  });

  test('strips raw identifier segments from path server-side (privacy backstop)', async () => {
    const chain = makeChain();
    db.mockImplementation(() => chain);
    await withServer(async (baseUrl) => {
      const post = (body) => fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      // A regressed/hostile client posting a raw customer uuid must not
      // persist it — the server strips it exactly like the client normalizer.
      // 'notes' is not a route-table subpage — deep segments collapse
      // unless they are known structure (Codex #2961 r20).
      let res = await post({
        pageKey: 'customers',
        path: '/admin/customers/8f14e45f-ceea-4671-9aa5-1c6ff2f3e9b1/notes',
      });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/customers/:id/:id');
      // Numeric ids and opaque tokens collapse too…
      res = await post({
        pageKey: 'estimates',
        path: '/admin/estimates/12345/aVeryLongOpaqueToken_1234567890',
      });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/estimates/:id/:id');
      // …but long hyphenated lowercase ROUTE words are structure, not tokens.
      res = await post({ pageKey: 'pricing-reality-check', path: '/admin/pricing-reality-check' });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/pricing-reality-check');
      // Slug-like NAMES are identifiers regardless of length (Codex r3):
      // mixed case / underscores are never route structure…
      res = await post({ pageKey: 'customers', path: '/admin/customers/John_Smith' });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/customers/:id');
      // …and the segment after an entity list route is an identifier even
      // when it is shape-indistinguishable from a route word…
      res = await post({ pageKey: 'customers', path: '/admin/customers/acme' });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/customers/:id');
      // …while that route's known static subpages stay intact.
      res = await post({ pageKey: 'customers', path: '/admin/customers/new' });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/customers/new');
      // customers/duplicates is a real page (App.jsx), not a record slug.
      res = await post({ pageKey: 'customers', path: '/admin/customers/duplicates' });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/customers/duplicates');
      // The underscore-prefixed design-system family canonicalizes to a
      // trackable slug (old clients may still send the raw path).
      res = await post({ pageKey: 'design-system', path: '/admin/_design-system/flags' });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/design-system/flags');
      // Bare /admin agrees with the 'dashboard' key (mirrors the client).
      res = await post({ pageKey: 'dashboard', path: '/admin' });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin');
    });
  });

  test('collapses route-word-shaped deep segments on NON-entity routes too', async () => {
    const chain = makeChain();
    db.mockImplementation(() => chain);
    await withServer(async (baseUrl) => {
      // '/admin/settings/alice-smith': the page key is real, the deep
      // segment is a name in route-word clothing — it must collapse, not
      // ride a registered page key into the path column (Codex r20).
      let res = await fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageKey: 'settings', path: '/admin/settings/alice-smith' }),
      });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/settings/:id');
      // …while the route table's real static subpages stay intact.
      res = await fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageKey: 'settings', path: '/admin/settings/duplicates' }),
      });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.path).toBe('/admin/settings/duplicates');
    });
  });

  test('accepts hyphenated tab slugs (Settings leaf keys)', async () => {
    const chain = makeChain();
    db.mockImplementation(() => chain);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageKey: 'settings', path: '/admin/settings', tab: 'service-reports' }),
      });
      expect(res.status).toBe(204);
      expect(chain.calls.insert.tab).toBe('service-reports');
    });
  });

  test.each([
    ['pageKey with uppercase', { pageKey: 'Customers' }],
    ['pageKey with slash', { pageKey: 'customers/detail' }],
    ['uuid pageKey', { pageKey: '8f14e45f-ceea-4671-9aa5-1c6ff2f3e9b1' }],
    ['numeric pageKey', { pageKey: '12345' }],
    ['path with query string', { pageKey: 'leads', path: '/admin/leads?source_name=x' }],
    ['path outside /admin', { pageKey: 'leads', path: '/tech/route' }],
    ['pageKey/path mismatch (name-shaped key)', { pageKey: 'alice-smith', path: '/admin/customers/:id' }],
    // A MATCHING pair still fails: 'alice-smith' passes every shape check,
    // but only real admin routes are in the page-key registry (Codex r20).
    ['name-shaped key with matching path', { pageKey: 'alice-smith', path: '/admin/alice-smith' }],
    ['arbitrary colon placeholder in path', { pageKey: 'customers', path: '/admin/customers/:john-smith' }],
    ['tab with spaces', { pageKey: 'leads', path: '/admin/leads', tab: 'my search' }],
    ['digits-only tab (phone-shaped)', { pageKey: 'leads', path: '/admin/leads', tab: '5551234567' }],
    ['underscore tab (name-shaped)', { pageKey: 'leads', path: '/admin/leads', tab: 'john_smith' }],
    // A lowercased 32-hex token passes the slug shape; the opaque
    // backstop (≥20 chars AND digit-bearing) rejects it (Codex r21).
    ['32-hex-token tab (opaque)', { pageKey: 'leads', path: '/admin/leads', tab: 'abcdef0123456789abcdef0123456789' }],
    ['unknown source', { pageKey: 'leads', path: '/admin/leads', source: 'carrier-pigeon' }],
    ['unknown eventType', { pageKey: 'leads', path: '/admin/leads', eventType: 'click' }],
    ['missing pageKey', {}],
    // path is REQUIRED: a path-less payload would bypass the path/key
    // agreement check — the last route for a name-shaped key (Codex r9).
    ['missing path (name-shaped key alone)', { pageKey: 'alice-smith' }],
  ])('rejects %s with 400 and writes nothing', async (_label, body) => {
    const chain = makeChain();
    db.mockImplementation(() => chain);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
      expect(chain.calls.insert).toBeNull();
    });
  });
});

describe('admin usage: POST /track tab build', () => {
  // The tab's build and the name of what kept its last page move from
  // reloading it (client/src/lib/adminUsage.js), for a nightly read-only
  // check.
  const { setPortalBuildForTests } = require('../middleware/portal-build-header');
  afterEach(() => setPortalBuildForTests(undefined));
  const track = (baseUrl, extra) => fetch(`${baseUrl}/admin/usage/track`, {
    method: 'POST',
    headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' },
    body: JSON.stringify({ pageKey: 'pipeline', path: '/admin/pipeline', ...extra }),
  });
  const stored = async (extra) => {
    const chain = makeChain();
    db.mockImplementation(() => chain);
    let row;
    await withServer(async (baseUrl) => {
      expect((await track(baseUrl, extra)).status).toBe(204);
      row = { stale_build: chain.calls.insert.stale_build, reload_hold: chain.calls.insert.reload_hold };
    });
    return row;
  };

  test('keeps whether the tab is out of date, and its blocker name only when it is', async () => {
    setPortalBuildForTests('bbb222bbb222');
    await expect(stored({ build: 'AAA111AAA111', reloadHold: 'card-payment' })).resolves.toEqual({ stale_build: true, reload_hold: 'card-payment' });
    await expect(stored({ build: 'aaa111aaa111' })).resolves.toEqual({ stale_build: true, reload_hold: null });
    await expect(stored({ build: 'BBB222bbb222', reloadHold: 'current' })).resolves.toEqual({ stale_build: false, reload_hold: null });
  });

  test.each([
    ['a build of the wrong shape', { build: 'not a build', reloadHold: 'current' }, null, null],
    ['a build that is not text', { build: 12, reloadHold: 'current' }, null, null],
    ['a name with spaces', { build: 'aaa111aaa111', reloadHold: 'John Smith' }, true, null],
    ['a slug-shaped name off the list, which could be an identifier', { build: 'aaa111aaa111', reloadHold: 'customer-12345' }, true, null],
    ['an opaque token as the name', { build: 'aaa111aaa111', reloadHold: 'abcdef0123456789abcdef0123456789' }, true, null],
    ['a name that is not text', { build: 'aaa111aaa111', reloadHold: 7 }, true, null],
  ])('keeps the page view and drops %s', async (_label, extra, staleBuild, reloadHold) => {
    setPortalBuildForTests('bbb222bbb222');
    await expect(stored(extra)).resolves.toEqual({ stale_build: staleBuild, reload_hold: reloadHold });
  });

  test('an older server, still draining during a deploy, records both fields as unknown', async () => {
    const { BOOT } = require('../middleware/portal-build-header');
    setPortalBuildForTests('bbb222bbb222');
    const tab = { build: 'aaa111aaa111', reloadHold: 'card-payment' };
    // The tab has heard from a server that started after this one, on
    // another build or on a build the tab does not name.
    await expect(stored({ ...tab, boot: Number(BOOT) + 1, liveBuild: 'ccc333ccc333' })).resolves.toEqual({ stale_build: null, reload_hold: null });
    await expect(stored({ ...tab, boot: Number(BOOT) + 1 })).resolves.toEqual({ stale_build: null, reload_hold: null });
    await expect(stored({ ...tab, boot: Number(BOOT) + 1, liveBuild: 7 })).resolves.toEqual({ stale_build: null, reload_hold: null });
    // It heard from this server, or from an older one: this server judges.
    await expect(stored({ ...tab, boot: Number(BOOT) })).resolves.toEqual({ stale_build: true, reload_hold: 'card-payment' });
    await expect(stored({ ...tab, boot: Number(BOOT) - 60000 })).resolves.toEqual({ stale_build: true, reload_hold: 'card-payment' });
    // A start time that is not a number is not read.
    await expect(stored({ ...tab, boot: String(Number(BOOT) + 1) })).resolves.toEqual({ stale_build: true, reload_hold: 'card-payment' });
  });

  test('a newer server on this server\'s build (a restart, another replica) leaves this server to judge', async () => {
    const { BOOT } = require('../middleware/portal-build-header');
    setPortalBuildForTests('bbb222bbb222');
    // The newer server names this server's build, so this build is the live one.
    const newer = { boot: Number(BOOT) + 1, liveBuild: 'BBB222bbb222' };
    await expect(stored({ build: 'aaa111aaa111', reloadHold: 'card-payment', ...newer })).resolves.toEqual({ stale_build: true, reload_hold: 'card-payment' });
    await expect(stored({ build: 'bbb222bbb222', reloadHold: 'current', ...newer })).resolves.toEqual({ stale_build: false, reload_hold: null });
  });

  test('without a build tag on the server, whether the tab is out of date is unknown', async () => {
    setPortalBuildForTests(null);
    await expect(stored({ build: 'aaa111aaa111', reloadHold: 'current' })).resolves.toEqual({ stale_build: null, reload_hold: null });
  });

  // The list is what keeps an identifier out of reload_hold, but a
  // hardcoded list drifts. This test reads every code name the reload module
  // quotes and each hold the client registers, and fails when one is added or
  // removed without updating RELOAD_BLOCKERS in routes/admin-usage.js.
  test('RELOAD_BLOCKERS holds every name a tab can send, and no other', () => {
    const fs = require('fs');
    const path = require('path');
    const { RELOAD_BLOCKERS } = require('../routes/admin-usage');
    const src = path.join(__dirname, '..', '..', 'client', 'src');
    const read = (file) => fs.readFileSync(path.join(src, file), 'utf8');
    // Quoted in portalReload.js but never sent: a storage key, a typeof
    // check, the page-use events, 'moved' (the gate drops it) and
    // 'not-staff' (the beacon logs staff pages only).
    const notSent = new Set(['portal-reloaded-for', 'undefined', 'pointerdown', 'click', 'keydown', 'input', 'change', 'moved', 'not-staff']);
    const names = new Set([...read('lib/portalReload.js').matchAll(/'([a-z][a-z0-9-]*)'/g)].map((m) => m[1]).filter((name) => !notSent.has(name)));
    // The gate notes only what the reload module returns: it quotes no name.
    expect([...read('components/PortalUpdate.jsx').matchAll(/noteMoveOutcome\([^)]*'[a-z-]+'/g)]).toHaveLength(0);
    const sources = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(file);
      return /\.jsx?$/.test(entry.name) && !/\.test\./.test(entry.name) ? [file] : [];
    });
    const holds = sources(src).flatMap((file) => [...fs.readFileSync(file, 'utf8').matchAll(/(?:registerReloadHold|holdReloadWhileSending)\(\s*["']([a-z0-9-]+)["']/g)].map((m) => m[1]));
    expect(holds.length).toBeGreaterThan(10);
    holds.forEach((name) => names.add(name));
    expect([...RELOAD_BLOCKERS].sort()).toEqual([...names].sort());
  });
});

describe('admin usage: GET /summary', () => {
  function primeSummaryChains({ pages = [], sources = [], tabs = [], totals, users = [] } = {}) {
    const chains = [];
    // The route fires 4 queries for scope=me (pages, sources, tabs, totals)
    // and a 5th (users) for scope=all — db() is called once per query.
    db.mockImplementation(() => {
      const idx = chains.length;
      let chain;
      if (idx === 0) chain = makeChain(pages);
      else if (idx === 1) chain = makeChain(sources);
      else if (idx === 2) chain = makeChain(tabs);
      else if (idx === 3) {
        chain = makeChain([]);
        chain.__first = totals || { views: 0, active_days: 0 };
      } else chain = makeChain(users);
      chains.push(chain);
      return chain;
    });
    return chains;
  }

  test('scope defaults to me: every aggregate is filtered to the caller', async () => {
    const chains = primeSummaryChains({
      pages: [{
        page_key: 'dispatch', views: '42', active_days: '9',
        last_used: '2026-07-22T14:00:00.000Z',
      }],
      sources: [{ page_key: 'dispatch', source: 'sidebar', views: '30' }],
      tabs: [{ page_key: 'dispatch', tab: 'board', views: '12' }],
      totals: { views: '42', active_days: '9' },
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/summary?days=30`, {
        headers: { Authorization: 'Bearer tech' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();

      expect(body.windowDays).toBe(30);
      expect(body.scope).toBe('me');
      expect(body.users).toBeUndefined();
      expect(body.totals).toEqual({ views: 42, activeDays: 9 });
      expect(body.pages).toEqual([{
        pageKey: 'dispatch',
        views: 42,
        activeDays: 9,
        lastUsed: '2026-07-22T14:00:00.000Z',
        sources: { sidebar: 30 },
        tabs: [{ tab: 'board', views: 12 }],
      }]);

      // 4 queries, each windowed by a REAL Date (timestamptz leak guard) and
      // filtered to the caller's technician_id.
      expect(chains).toHaveLength(4);
      for (const chain of chains) {
        const windowWhere = chain.calls.where.find((a) => a[0] === 'created_at');
        expect(windowWhere).toBeDefined();
        expect(windowWhere[1]).toBe('>=');
        expect(windowWhere[2]).toBeInstanceOf(Date);
        const scopeWhere = chain.calls.where.find((a) => a[0] === 'technician_id');
        expect(scopeWhere).toEqual(['technician_id', 'b0000000-0000-4000-8000-000000000002']);
      }
    });
  });

  test('scope=all (admin) skips the technician filter and returns per-user rows', async () => {
    const chains = primeSummaryChains({
      totals: { views: '7', active_days: '3' },
      users: [{ id: 'x', name: 'Owner', views: '7' }],
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/summary?scope=all&days=7`, {
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.scope).toBe('all');
      expect(body.users).toEqual([{ name: 'Owner', views: 7 }]);
      expect(chains).toHaveLength(5);
      for (const chain of chains.slice(0, 4)) {
        expect(chain.calls.where.find((a) => a[0] === 'technician_id')).toBeUndefined();
      }
    });
  });

  test('prototype-key page keys cannot wedge the summary (constructor)', async () => {
    // 'constructor' passes the slug shape; on plain-object accumulators it
    // resolves the inherited Object constructor and .push() throws — every
    // summary in the window would 500 (Codex r4). Null-proto maps make it
    // just another key.
    primeSummaryChains({
      pages: [{ page_key: 'constructor', views: '2', active_days: '1', last_used: '2026-07-23T14:00:00.000Z' }],
      sources: [{ page_key: 'constructor', source: 'load', views: '2' }],
      tabs: [{ page_key: 'constructor', tab: 'general', views: '1' }],
      totals: { views: '2', active_days: '1' },
    });
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/summary?days=7`, {
        headers: { Authorization: 'Bearer admin' },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pages).toEqual([{
        pageKey: 'constructor',
        views: 2,
        activeDays: 1,
        lastUsed: '2026-07-23T14:00:00.000Z',
        sources: { load: 2 },
        tabs: [{ tab: 'general', views: 1 }],
      }]);
    });
  });

  test('days is clamped to [1, 365] and defaults to 30', async () => {
    await withServer(async (baseUrl) => {
      const get = async (qs) => {
        primeSummaryChains({ totals: { views: 0, active_days: 0 } });
        const res = await fetch(`${baseUrl}/admin/usage/summary${qs}`, {
          headers: { Authorization: 'Bearer admin' },
        });
        return (await res.json()).windowDays;
      };
      expect(await get('?days=100000')).toBe(365);
      expect(await get('?days=-4')).toBe(1);
      expect(await get('?days=abc')).toBe(30);
      expect(await get('')).toBe(30);
    });
  });
});

describe('admin usage: page-key registry tracks the App.jsx route table', () => {
  // The registry is what lets the server tell 'alice-smith' the person
  // from a real admin page (Codex r20) — but a hardcoded list drifts. This
  // test parses the /admin route block out of client/src/App.jsx (all its
  // children are self-closing, so the first </Route> after the block start
  // closes it) and fails when a route is added or removed without updating
  // KNOWN_PAGE_KEYS in routes/admin-usage.js.
  test('KNOWN_PAGE_KEYS matches the /admin layout route block exactly', () => {
    const fs = require('fs');
    const path = require('path');
    const src = fs.readFileSync(
      path.join(__dirname, '..', '..', 'client', 'src', 'App.jsx'),
      'utf8',
    );
    // 'path="/admin" ' (closing quote + space) so /admin/login and friends
    // — standalone auth routes outside the admin layout, which never
    // beacon — don't match.
    const attr = src.indexOf('path="/admin" ');
    expect(attr).toBeGreaterThan(-1);
    // Scan from the layout <Route tag itself so it opens depth 1.
    const start = src.lastIndexOf('<Route', attr);
    expect(start).toBeGreaterThan(-1);
    // Nesting-aware: /admin/today is a layout route with its own children
    // (tools, more, protocols, …), which beacon as pageKey "today" — only the
    // layout's DIRECT children are page keys. A <Route …> tag's attributes
    // hold JSX (element={<Suspense …><Page /></Suspense>}), so the tag end is
    // found by walking braces, not by the first '>'.
    const fromRoutes = new Set(['dashboard']); // the bare /admin index
    const tagEnd = (from) => {
      let braces = 0;
      for (let k = from; k < src.length; k += 1) {
        const ch = src[k];
        if (ch === '{') braces += 1;
        else if (ch === '}') braces -= 1;
        else if (ch === '>' && braces === 0) return k;
      }
      return -1;
    };
    let depth = 0;
    let end = -1;
    let cursor = start;
    for (;;) {
      const open = src.indexOf('<Route', cursor);
      const close = src.indexOf('</Route>', cursor);
      if (close === -1) break;
      if (open !== -1 && open < close && /[\s>]/.test(src[open + 6])) {
        const gt = tagEnd(open);
        expect(gt).toBeGreaterThan(open);
        const tag = src.slice(open, gt + 1);
        const selfClosing = src[gt - 1] === '/';
        const pathMatch = /\spath="([^"]+)"/.exec(tag);
        if (depth === 1 && pathMatch && pathMatch[1] !== '*') {
          const first = pathMatch[1].split('/')[0];
          fromRoutes.add(first === '_design-system' ? 'design-system' : first);
        }
        if (!selfClosing) depth += 1;
        cursor = gt + 1;
      } else {
        depth -= 1;
        cursor = close + 8;
        if (depth === 0) { end = close; break; }
      }
    }
    expect(end).toBeGreaterThan(start);
    expect([...fromRoutes].sort()).toEqual(
      [...adminUsageRouter.KNOWN_PAGE_KEYS].sort(),
    );
  });
});

describe('admin usage: migration DDL', () => {
  // Codex #2961 P2 claimed created_at is a naive `timestamp`, which would
  // make the ET-day expression read UTC wall-clock as ET. Compile the
  // migration's OWN createTable callback on the real pg client: knex's
  // t.timestamp() defaults to timestamptz on PostgreSQL (the same idiom as
  // audit_log and the rest of this schema), so `created_at AT TIME ZONE
  // 'America/New_York'` converts the stored UTC instant to ET correctly.
  test('created_at compiles to timestamptz on the pg client', async () => {
    const realKnex = require('knex')({ client: 'pg' });
    const migration = require('../models/migrations/20260723000001_admin_usage_events');
    let statements = null;
    const fakeKnex = {
      // Real Raw instances so defaultTo(raw) compiles identically, but with
      // execution neutered: the migration top-level-awaits the CREATE
      // EXTENSION raw, and the real .then would try to open a connection.
      raw: (...args) => {
        const raw = realKnex.raw(...args);
        raw.then = (resolve) => Promise.resolve(undefined).then(resolve);
        return raw;
      },
      fn: realKnex.fn,
      schema: {
        hasTable: async () => false,
        createTable: async (name, cb) => {
          statements = realKnex.schema.createTable(name, cb).toSQL();
        },
      },
    };
    await migration.up(fakeKnex);
    const ddl = statements.map((s) => s.sql).join(';\n');
    expect(ddl).toContain('create table "admin_usage_events"');
    expect(ddl).toContain('"created_at" timestamptz not null');
    expect(ddl).not.toMatch(/"created_at" timestamp[^t]/);
    realKnex.destroy();
  });
});

describe('admin usage: SQL compiles', () => {
  // The summary aggregates use knex's object-alias forms with a raw ET-day
  // expression. Prove the exact chain compiles on the pg client — a mocked
  // route test can't catch a knex API mismatch.
  test('ET-day distinct aggregate compiles on the pg client', () => {
    const realKnex = require('knex')({ client: 'pg' });
    const ET_DAY_SQL = "(created_at AT TIME ZONE 'America/New_York')::date";
    const { sql, bindings } = realKnex('admin_usage_events')
      .where('created_at', '>=', new Date('2026-07-01T04:00:00.000Z'))
      .where('technician_id', 'abc')
      .select('page_key')
      .count({ views: '*' })
      .countDistinct({ active_days: realKnex.raw(ET_DAY_SQL) })
      .max({ last_used: 'created_at' })
      .groupBy('page_key')
      .orderBy([{ column: 'active_days', order: 'desc' }, { column: 'views', order: 'desc' }])
      .toSQL();
    expect(sql).toContain('count(*) as "views"');
    expect(sql).toContain(
      'count(distinct (created_at AT TIME ZONE \'America/New_York\')::date) as "active_days"',
    );
    expect(sql).toContain('max("created_at") as "last_used"');
    expect(bindings[0]).toBeInstanceOf(Date);
    realKnex.destroy();
  });
});

describe('admin usage: GET /timings', () => {
  test('requires admin role (401 unauthenticated, 403 technician, 200 admin with no-store)', async () => {
    const { server, baseUrl } = appServer();
    try {
      const r401 = await fetch(`${baseUrl}/admin/usage/timings`);
      expect(r401.status).toBe(401);

      const r403 = await fetch(`${baseUrl}/admin/usage/timings`, {
        headers: { Authorization: 'Bearer tech' },
      });
      expect(r403.status).toBe(403);

      const r200 = await fetch(`${baseUrl}/admin/usage/timings?sort=p95&limit=20`, {
        headers: { Authorization: 'Bearer admin' },
      });
      expect(r200.status).toBe(200);
      expect(r200.headers.get('cache-control')).toBe('private, no-store');
      const body = await r200.json();
      expect(body).toMatchObject({
        sort: 'p95',
        sampleCount: expect.any(Number),
        maxSamples: expect.any(Number),
        slowThresholdMs: expect.any(Number),
        slowQueryThreshold: expect.any(Number),
        routes: expect.any(Array),
      });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe('admin usage: field Protocols /admin/today/reference', () => {
  test('records /admin/today/reference verbatim for a technician login', async () => {
    const chain = makeChain();
    db.mockReset();
    db.mockImplementation(() => chain);
    await withServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/admin/usage/track`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tech', 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageKey: 'today', path: '/admin/today/reference', source: 'in-app' }),
      });
      expect(res.status).toBe(204);
      expect(chain.calls.insert).toMatchObject({
        technician_id: 'b0000000-0000-4000-8000-000000000002',
        page_key: 'today',
        path: '/admin/today/reference',
        source: 'in-app',
      });
    });
  });
});
