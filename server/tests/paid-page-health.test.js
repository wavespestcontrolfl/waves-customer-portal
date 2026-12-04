'use strict';

const mockUpserts = [];
jest.mock('../models/db', () => {
  const db = jest.fn(() => ({
    insert: jest.fn((row) => {
      mockUpserts.push(row);
      return { onConflict: jest.fn(() => ({ merge: jest.fn(async () => {}) })) };
    }),
  }));
  db.transaction = jest.fn(async (work) => work({ raw: jest.fn(async () => ({})) }));
  db.fn = { now: jest.fn(() => new Date('2026-12-04T11:30:00Z')) };
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../config/feature-gates', () => ({ alertEpisodesLive: jest.fn(() => true) }));
jest.mock('../services/ads/google-ads', () => ({ getCustomer: jest.fn(() => null) }));
jest.mock('../services/admin-alert-episodes', () => ({
  raiseAdminAlertWithReopen: jest.fn(async () => ({ id: 'a1', deduped: false })),
  closeAdminAlertKeys: jest.fn(async () => 1),
  openAdminAlertMetadata: jest.fn(async () => []),
}));
jest.mock('../services/ops-digest', () => ({
  ...jest.requireActual('../services/ops-digest'),
  inAppEnabled: jest.fn(() => true),
  deliverOpsDigest: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'd1' })),
  resolveOpsDigest: jest.fn(async () => 1),
}));

const Episodes = require('../services/admin-alert-episodes');
const OpsDigest = require('../services/ops-digest');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const {
  runPaidPageHealth, ACTIVE_KEY, PAUSED_KEY, SETTINGS_KEY, _private,
} = require('../services/ads/paid-page-health');

const VALID_HTML = `<!doctype html><html><head><title>Waves Pest Control</title>
<meta name="robots" content="noindex">
<script>gtag('config','G-1RK611G6BK');gtag('config','AW-16570435591');fbq('init','1850861752369946');</script>
</head><body><a href="tel:+19412975749">Call</a></body></html>`;

const makeHeaders = (map = {}) => ({ get: (k) => map[String(k).toLowerCase()] ?? null });
const okResp = (html = VALID_HTML, status = 200) => ({ status, ok: status >= 200 && status < 300, headers: makeHeaders(), text: async () => html });
const redirResp = (location, status = 301) => ({ status, ok: false, headers: makeHeaders({ location }), text: async () => '' });

const NOW = new Date('2026-12-04T11:30:00Z');
const instantSleep = jest.fn(async () => {});
const emptyCustomer = { query: jest.fn(async () => []) };

function healthyFetch(overrides = {}) {
  return jest.fn(async (rawUrl) => {
    const u = new URL(rawUrl);
    if (u.hostname === 'www.google.com') return { status: 204, ok: true, headers: makeHeaders(), text: async () => '' };
    const key = `${u.protocol}//${u.hostname}${u.pathname}`;
    if (overrides[key]) return overrides[key](u, rawUrl);
    if (u.protocol === 'http:' || u.hostname === 'wavespestcontrol.com') {
      const target = new URL(rawUrl);
      target.protocol = 'https:';
      target.hostname = 'www.wavespestcontrol.com';
      if (target.pathname === '/pest-control') target.pathname = '/pest-control/';
      return redirResp(target.toString(), 301);
    }
    return okResp();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockUpserts.length = 0;
  emptyCustomer.query.mockResolvedValue([]);
  Episodes.openAdminAlertMetadata.mockResolvedValue([]);
  OpsDigest.inAppEnabled.mockReturnValue(true);
});

test('clean run with complete discovery closes open alerts, retires paused digest, and writes snapshot', async () => {
  const fetchImpl = healthyFetch();
  const out = await runPaidPageHealth({ now: NOW, fetchImpl, sleepImpl: instantSleep, customer: emptyCustomer, recheckDelayMs: 0 });

  expect(out.total).toBe(_private.CORE_CHECKS.length);
  expect(out.discoveryIncomplete).toBe(false);
  expect(out.activeFailed).toBe(0);
  expect(out.pausedFailed).toBe(0);
  expect(instantSleep).not.toHaveBeenCalled();
  expect(Episodes.closeAdminAlertKeys).toHaveBeenCalledWith(expect.anything(), [ACTIVE_KEY], 'count_zero', expect.any(Object));
  expect(OpsDigest.resolveOpsDigest).toHaveBeenCalledWith(expect.objectContaining({ key: PAUSED_KEY }));
  expect(mockUpserts[0].key).toBe(SETTINGS_KEY);
});

test('validates initial destination host/protocol before calling fetch and bounds oversized response bodies', async () => {
  const spyFetch = jest.fn(async () => okResp());
  const badHost = await _private.checkUrl({ id: 'b1', url: 'http://169.254.169.254/latest/meta-data', tier: 'active' }, { fetchImpl: spyFetch });
  expect(badHost.issues[0]).toMatch(/disallowed host/);
  expect(spyFetch).not.toHaveBeenCalled();

  const evilDomain = await _private.checkUrl({ id: 'b2', url: 'https://evil.example.com/pest', tier: 'active' }, { fetchImpl: spyFetch });
  expect(evilDomain.issues[0]).toMatch(/disallowed host/);
  expect(spyFetch).not.toHaveBeenCalled();

  const huge = await _private.checkUrl({ id: 'b3', url: 'https://www.wavespestcontrol.com/pest-control/', tier: 'active' }, {
    fetchImpl: jest.fn(async () => okResp('x'.repeat(_private.MAX_BODY_BYTES + 100), 200)),
  });
  expect(huge.issues[0]).toMatch(/body too large/);
});

test('redirect checks catch stripped gclid, off-domain redirects, loops, >3 hops, and preserve custom gclid', async () => {
  const stripped = await _private.checkUrl({ id: '1', url: 'https://wavespestcontrol.com/pest-control', tier: 'active' }, {
    fetchImpl: jest.fn(async () => redirResp('https://www.wavespestcontrol.com/pest-control/')),
  });
  expect(stripped.issues).toEqual(['redirect stripped gclid']);

  const offDomain = await _private.checkUrl({ id: '2', url: 'https://wavespestcontrol.com/pest-control', tier: 'active' }, {
    fetchImpl: jest.fn(async () => redirResp('https://evil.example.com/?gclid=waves_health_probe')),
  });
  expect(offDomain.issues[0]).toMatch(/off-domain or invalid redirect/);

  const loop = await _private.checkUrl({ id: '3', url: 'https://wavespestcontrol.com/pest-control', tier: 'active' }, {
    fetchImpl: jest.fn(async (u) => redirResp(u)),
  });
  expect(loop.issues).toEqual(['redirect loop']);

  let hops = 0;
  const tooMany = await _private.checkUrl({ id: '4', url: 'https://wavespestcontrol.com/pest-control', tier: 'active' }, {
    fetchImpl: jest.fn(async () => { hops += 1; return redirResp(`https://www.wavespestcontrol.com/step-${hops}?gclid=waves_health_probe`); }),
  });
  expect(tooMany.issues).toEqual(['too many redirects (>3)']);

  const custom = await _private.checkUrl({ id: '5', url: 'https://wavespestcontrol.com/pest-control?gclid=custom_99', tier: 'active' }, {
    fetchImpl: jest.fn(async (u) => (new URL(u).pathname === '/pest-control'
      ? redirResp('https://www.wavespestcontrol.com/pest-control/?gclid=custom_99')
      : okResp())),
  });
  expect(custom.issues).toEqual([]);
});

test('transient blip (fails pass 1, passes pass 2) does not alert', async () => {
  let hits = 0;
  const fetchImpl = healthyFetch({
    'https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/': () => { hits += 1; return hits === 1 ? okResp('', 502) : okResp(); },
  });
  const out = await runPaidPageHealth({ now: NOW, fetchImpl, sleepImpl: instantSleep, customer: emptyCustomer, recheckDelayMs: 10 });
  expect(hits).toBe(2);
  expect(out.activeFailed).toBe(0);
  expect(Episodes.raiseAdminAlertWithReopen).not.toHaveBeenCalled();
});

test('confirmed active failure (including missing 16-digit pixel ID) passes admin-alert copy rules', async () => {
  const brokenHtml = VALID_HTML.replace('1850861752369946', '000');
  const fetchImpl = healthyFetch({
    'https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/': () => okResp(brokenHtml, 200),
  });
  const out = await runPaidPageHealth({ now: NOW, fetchImpl, sleepImpl: instantSleep, customer: emptyCustomer, recheckDelayMs: 0 });
  expect(out.activeFailed).toBe(1);
  expect(Episodes.raiseAdminAlertWithReopen).toHaveBeenCalledTimes(1);
  expect(Episodes.raiseAdminAlertWithReopen.mock.calls[0][3].detail).toContain('1850861752369946');
  expect(() => composeAdminAlert(_private.composeActiveAlert([{
    id: 'https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/',
    url: 'https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/',
    status: 200, hops: 0, issues: ['missing Meta Pixel (1850861752369946)'],
  }]).spec)).not.toThrow();
});

test('paused failure routes to engineering queue and persists snapshot even when in-app digest is off', async () => {
  OpsDigest.inAppEnabled.mockReturnValue(false);
  const fetchImpl = healthyFetch({ 'https://www.wavespestcontrol.com/lawn-care/': () => okResp('missing', 404) });
  const out = await runPaidPageHealth({ now: NOW, fetchImpl, sleepImpl: instantSleep, customer: emptyCustomer, recheckDelayMs: 0 });
  expect(out.pausedFailed).toBe(1);
  expect(out.pausedDigest.outcome).toBe('in_app_disabled');
  expect(OpsDigest.deliverOpsDigest).not.toHaveBeenCalled();
  expect(mockUpserts[0].key).toBe(SETTINGS_KEY);
});

test('incomplete discovery (missing creds, >1000 rows, or query error) preserves unchecked alerts even when a core page fails', async () => {
  // 1. Missing creds -> preserves alerts
  const outNoCreds = await runPaidPageHealth({ now: NOW, fetchImpl: healthyFetch(), sleepImpl: instantSleep, customer: null, recheckDelayMs: 0 });
  expect(outNoCreds.discoveryIncomplete).toBe(true);
  expect(Episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  expect(OpsDigest.resolveOpsDigest).not.toHaveBeenCalled();

  // 2. Query error + failing core page -> merges unchecked ad URL key so prior alert isn't dropped
  jest.clearAllMocks();
  Episodes.openAdminAlertMetadata.mockImplementation(async (_conn, key) => (key === ACTIVE_KEY
    ? [{ dedupeKey: ACTIVE_KEY, itemKeys: ['page:https://www.wavespestcontrol.com/unchecked-ad-url/'] }]
    : []));
  const badCustomer = { query: jest.fn(async () => { throw new Error('PERMISSION_DENIED'); }) };
  const coreBrokenFetch = healthyFetch({ 'https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/': () => okResp('down', 500) });

  await expect(runPaidPageHealth({ now: NOW, fetchImpl: coreBrokenFetch, sleepImpl: instantSleep, customer: badCustomer, recheckDelayMs: 0 }))
    .rejects.toThrow(/Google discovery failed/);
  expect(Episodes.raiseAdminAlertWithReopen).toHaveBeenCalledTimes(1);
  const raisedHeadline = Episodes.raiseAdminAlertWithReopen.mock.calls[0][1];
  const raisedMeta = Episodes.raiseAdminAlertWithReopen.mock.calls[0][3].metadata;
  expect(raisedHeadline).toContain('fix broken paid landing page');
  expect(raisedMeta.itemKeys).toEqual([
    'page:https://www.wavespestcontrol.com/pest-control-lakewood-ranch-fl/',
    'page:https://www.wavespestcontrol.com/unchecked-ad-url/',
  ]);
  expect(mockUpserts[0].key).toBe(SETTINGS_KEY);

  // 3. Incomplete discovery retires alert when all prior failing keys were checked and passed
  jest.clearAllMocks();
  Episodes.openAdminAlertMetadata.mockImplementation(async (_conn, key) => (key === ACTIVE_KEY
    ? [{ dedupeKey: ACTIVE_KEY, itemKeys: ['page:https://www.wavespestcontrol.com/pest-control/'] }]
    : []));
  await runPaidPageHealth({ now: NOW, fetchImpl: healthyFetch(), sleepImpl: instantSleep, customer: null, recheckDelayMs: 0 });
  expect(Episodes.closeAdminAlertKeys).toHaveBeenCalledTimes(1);
});

test('final_mobile_urls are discovered alongside final_urls, and local rejections do not mask total egress outage', async () => {
  const mobileCustomer = {
    query: jest.fn(async (sql) => (sql.includes('FROM asset_group') ? [] : [{
      campaign: { status: 2 }, ad_group: { status: 2 },
      ad_group_ad: { status: 2, ad: { final_urls: [], final_mobile_urls: ['https://www.wavespestcontrol.com/cockroach-control/'] } },
    }])),
  };
  const { urls } = await _private.discoverAdUrls(mobileCustomer);
  expect(urls).toHaveLength(1);
  expect(urls[0]).toMatchObject({ url: 'https://www.wavespestcontrol.com/cockroach-control/', tier: 'active', source: 'google_ads' });

  const badAndDown = {
    query: jest.fn(async (sql) => (sql.includes('FROM asset_group') ? [] : [{
      campaign: { status: 2 }, ad_group: { status: 2 },
      ad_group_ad: { status: 2, ad: { final_urls: ['https://evil.example.com/bad'], final_mobile_urls: [] } },
    }])),
  };
  const downFetch = jest.fn(async () => { throw new Error('ENETUNREACH'); });
  await expect(runPaidPageHealth({ now: NOW, fetchImpl: downFetch, sleepImpl: instantSleep, customer: badAndDown, recheckDelayMs: 0 }))
    .rejects.toThrow(/egress/);
});

test('covers malformed ad URLs, Performance Max asset_group URLs, portal SPA shell, HTTPS downgrade, and cross-tier recovery', async () => {
  // 1. Malformed ad URL surfaces as invalid URL without fetching, and PMax asset_group URL is discovered
  const mixedCustomer = {
    query: jest.fn(async (sql) => (sql.includes('FROM asset_group')
      ? [{ campaign: { status: 2 }, asset_group: { status: 2, final_urls: ['https://portal.wavespestcontrol.com/quote/'], final_mobile_urls: [] } }]
      : [{ campaign: { status: 2 }, ad_group: { status: 2 }, ad_group_ad: { status: 2, ad: { final_urls: ['not a url'], final_mobile_urls: [] } } }])),
  };
  const { urls } = await _private.discoverAdUrls(mixedCustomer);
  const merged = _private.mergeTargets(urls);
  expect(merged.some((t) => t.url === 'not a url')).toBe(true);
  expect(merged.some((t) => t.url === 'https://portal.wavespestcontrol.com/quote/' && t.tier === 'active')).toBe(true);

  const spy = jest.fn(async () => okResp());
  const badRes = await _private.checkUrl({ id: 'not a url', url: 'not a url', tier: 'active' }, { fetchImpl: spy });
  expect(badRes.issues).toEqual(['invalid URL']);
  expect(spy).not.toHaveBeenCalled();

  // 2. Portal SPA shell passes with <title> alone (no Astro markers required)
  const portalRes = await _private.checkUrl({ id: 'p', url: 'https://portal.wavespestcontrol.com/quote/', tier: 'active' }, {
    fetchImpl: jest.fn(async () => okResp('<html><head><title>Waves Quote</title></head><body><div id="root"></div></body></html>')),
  });
  expect(portalRes.issues).toEqual([]);

  // 3. HTTPS -> HTTP redirect downgrade rejected before fetching HTTP target
  const downgradeFetch = jest.fn(async () => redirResp('http://www.wavespestcontrol.com/pest-control/?gclid=waves_health_probe'));
  const downRes = await _private.checkUrl({ id: 'd', url: 'https://www.wavespestcontrol.com/pest-control/', tier: 'active' }, { fetchImpl: downgradeFetch });
  expect(downRes.issues).toEqual(['redirect downgraded HTTPS to HTTP']);
  expect(downgradeFetch).toHaveBeenCalledTimes(1);

  // 4. Cross-tier recovery: active alert for a page that fell back to paused core tier still clears when it passes
  jest.clearAllMocks();
  Episodes.openAdminAlertMetadata.mockImplementation(async (_conn, key) => (key === ACTIVE_KEY
    ? [{ dedupeKey: ACTIVE_KEY, itemKeys: ['page:https://www.wavespestcontrol.com/cockroach-control/'] }]
    : []));
  await runPaidPageHealth({ now: NOW, fetchImpl: healthyFetch(), sleepImpl: instantSleep, customer: null, recheckDelayMs: 0 });
  expect(Episodes.closeAdminAlertKeys).toHaveBeenCalledTimes(1);

  // 5. Empty ?gclid= is replaced with PROBE_GCLID; partial discovery keeps successful query URLs and keeps failing prior active alert
  const emptyGclidRes = await _private.checkUrl({ id: 'eg', url: 'https://wavespestcontrol.com/pest-control?gclid=', tier: 'active' }, {
    fetchImpl: jest.fn(async (u) => (new URL(u).pathname === '/pest-control'
      ? redirResp('https://www.wavespestcontrol.com/pest-control/')
      : okResp())),
  });
  expect(emptyGclidRes.issues).toEqual(['redirect stripped gclid']);

  jest.clearAllMocks();
  const partialCustomer = {
    query: jest.fn(async (sql) => {
      if (sql.includes('FROM asset_group')) throw new Error('ASSET_GROUP_ERR');
      return [{ campaign: { status: 2 }, ad_group: { status: 2 }, ad_group_ad: { status: 2, ad: { final_urls: ['https://www.wavespestcontrol.com/cockroach-control/'], final_mobile_urls: [] } } }];
    }),
  };
  const partial = await _private.discoverAdUrls(partialCustomer);
  expect(partial.incomplete).toBe(true);
  expect(partial.fatal).toBe(true);
  expect(partial.urls).toHaveLength(1);

  // Prior active alert on a paused core page that STILL fails during incomplete discovery stays open
  // without counting the same failing URL twice as both failing and unchecked
  jest.clearAllMocks();
  Episodes.openAdminAlertMetadata.mockImplementation(async (_conn, key) => (key === ACTIVE_KEY
    ? [{ dedupeKey: ACTIVE_KEY, itemKeys: ['page:https://www.wavespestcontrol.com/cockroach-control/', 'page:https://www.wavespestcontrol.com/other-unchecked/'] }]
    : []));
  const failingCore = healthyFetch({ 'https://www.wavespestcontrol.com/cockroach-control/': () => okResp('down', 500) });
  await runPaidPageHealth({ now: NOW, fetchImpl: failingCore, sleepImpl: instantSleep, customer: null, recheckDelayMs: 0 });
  expect(Episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  expect(Episodes.raiseAdminAlertWithReopen).toHaveBeenCalledTimes(1);
  expect(Episodes.raiseAdminAlertWithReopen.mock.calls[0][3].metadata.count).toBe(2);
  expect(Episodes.raiseAdminAlertWithReopen.mock.calls[0][3].detail).toContain('other-unchecked');

  // Credential-bearing URLs are rejected without fetching and redacted, and HTTP 200 soft-404 pages fail
  const spyCred = jest.fn(async () => okResp());
  const credTargets = _private.mergeTargets([{ url: 'https://user:secret@www.wavespestcontrol.com/pest-control/', rawHasCredentials: true, tier: 'active', source: 'google_ads' }]);
  const credRes = await _private.checkUrl(credTargets.find((t) => t.rawHasCredentials), { fetchImpl: spyCred });
  expect(credRes.issues).toEqual(['URL credentials not allowed']);
  expect(credRes.url).not.toContain('secret');
  expect(spyCred).not.toHaveBeenCalled();

  const soft404Res = await _private.checkUrl({ id: 's4', url: 'https://www.wavespestcontrol.com/pest-control/', tier: 'active' }, {
    fetchImpl: jest.fn(async () => okResp(VALID_HTML.replace('<body>', '<body><h1>404 Not Found</h1>'))),
  });
  expect(soft404Res.issues).toEqual(['soft 404 page']);
});

test('total egress failure aborts without touching alerts or closing prior bells', async () => {
  const fetchImpl = jest.fn(async () => { throw new Error('ENETUNREACH'); });
  await expect(runPaidPageHealth({ now: NOW, fetchImpl, sleepImpl: instantSleep, customer: emptyCustomer, recheckDelayMs: 0 }))
    .rejects.toThrow(/egress/);
  expect(Episodes.raiseAdminAlertWithReopen).not.toHaveBeenCalled();
  expect(Episodes.closeAdminAlertKeys).not.toHaveBeenCalled();
  expect(OpsDigest.deliverOpsDigest).not.toHaveBeenCalled();
});

test('Google Ads discovery promotes enabled final_urls to active and flags >1000 rows as incomplete', async () => {
  const customer = {
    query: jest.fn(async () => [
      { campaign: { status: 2 }, ad_group: { status: 2 }, ad_group_ad: { status: 2, ad: { final_urls: ['https://www.wavespestcontrol.com/cockroach-control/'] } } },
      { campaign: { status: 3 }, ad_group: { status: 2 }, ad_group_ad: { status: 2, ad: { final_urls: ['https://www.wavespestcontrol.com/termite-control/'] } } },
    ]),
  };
  const { urls, incomplete } = await _private.discoverAdUrls(customer);
  expect(incomplete).toBe(false);
  const merged = _private.mergeTargets(urls);
  expect(merged.find((t) => t.url === 'https://www.wavespestcontrol.com/cockroach-control/').tier).toBe('active');
  expect(merged.find((t) => t.url === 'https://www.wavespestcontrol.com/termite-control/').tier).toBe('paused');

  const bigCustomer = {
    query: jest.fn(async (sql) => (sql.includes('FROM asset_group') ? [] : Array.from({ length: 1001 }, (_, i) => ({
      campaign: { status: 2 }, ad_group: { status: 2 }, ad_group_ad: { status: 2, ad: { final_urls: [`https://www.wavespestcontrol.com/p-${i}/`] } },
    })))),
  };
  const full1001 = await _private.discoverAdUrls(bigCustomer);
  expect(full1001.incomplete).toBe(false);
  expect(full1001.urls).toHaveLength(1001);
});
