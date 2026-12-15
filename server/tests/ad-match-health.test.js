'use strict';

const mockState = {
  googleUploads: [],
  googleWhereCalls: [],
  googleWhereRawCalls: [],
  metaUploads: [],
  leads: [],
  upserts: [],
};

jest.mock('../models/db', () => {
  const builder = (table) => {
    const q = {};
    for (const m of ['leftJoin', 'where', 'whereIn', 'whereNull', 'whereNotIn', 'whereRaw', 'groupBy']) {
      q[m] = jest.fn((...args) => {
        if (table === 'google_ads_conversion_uploads') {
          if (m === 'where') mockState.googleWhereCalls.push(args);
          if (m === 'whereRaw') mockState.googleWhereRawCalls.push(args);
        }
        return q;
      });
    }
    q.select = jest.fn(async () => {
      if (table === 'google_ads_conversion_uploads') return mockState.googleUploads;
      if (table === 'meta_conversion_uploads') return mockState.metaUploads;
      if (table.startsWith('leads')) return mockState.leads;
      return [];
    });
    q.insert = jest.fn((row) => {
      mockState.upserts.push(row);
      return { onConflict: jest.fn(() => ({ merge: jest.fn(async () => {}) })) };
    });
    return q;
  };
  const db = jest.fn((table) => builder(table));
  db.raw = jest.fn((sql) => sql);
  db.fn = { now: jest.fn(() => new Date('2026-12-04T12:25:00Z')) };
  return db;
});
const mockDmCustomerCtor = jest.fn(() => ({ query: jest.fn(async () => []) }));
jest.mock('google-ads-api', () => ({
  GoogleAdsApi: jest.fn(() => ({ Customer: mockDmCustomerCtor })),
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/ads/google-ads', () => ({ getCustomer: jest.fn() }));
jest.mock('../services/admin-alert-episodes', () => ({ openAdminAlertMetadata: jest.fn(async () => []) }));
jest.mock('../services/ops-digest', () => ({
  ...jest.requireActual('../services/ops-digest'),
  inAppEnabled: jest.fn(() => true),
  deliverOpsDigest: jest.fn(async () => ({ ok: true, channel: 'in_app', id: 'd1' })),
  resolveOpsDigest: jest.fn(async () => 1),
}));

const OpsDigest = require('../services/ops-digest');
const Episodes = require('../services/admin-alert-episodes');
const { composeAdminAlert } = require('../services/admin-alert-compose');
const {
  runAdMatchHealth, DIGEST_KEY, SETTINGS_KEY, _private,
} = require('../services/ads/ad-match-health');

const NOW = new Date('2026-12-04T12:25:00Z'); // 7:25 AM ET on Dec 4 -> Google settled window 2026-11-26..2026-12-02

function mockCustomerWith(summaryRows) {
  return { query: jest.fn(async () => summaryRows) };
}

function mockMetaFetch({ Lead = 10, Purchase = 5, PageView = 1000, status = 200 } = {}) {
  return jest.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => (status >= 400
      ? { error: { code: 100, message: 'Missing Permission' } }
      : {
        data: [{
          start_time: '2026-12-01T05:00:00+0000',
          data: [
            { value: 'Lead', count: Lead },
            { value: 'Purchase', count: Purchase },
            { value: 'PageView', count: PageView },
          ],
        }],
      }),
  }));
}

function makeLead(over = {}) {
  return {
    id: 'l1',
    customer_id: null,
    phone: '9415551234',
    email: 'prospect@example.com',
    first_name: 'Jane',
    last_name: 'Doe',
    lead_source_id: 'src-1',
    source_name: 'Main Site',
    source_type: 'website',
    ...over,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockState.googleUploads = [];
  mockState.googleWhereCalls = [];
  mockState.googleWhereRawCalls = [];
  mockState.metaUploads = [];
  mockState.leads = [];
  mockState.upserts = [];
  OpsDigest.inAppEnabled.mockReturnValue(true);
  Episodes.openAdminAlertMetadata.mockResolvedValue([]);
  process.env.META_CAPI_PIXEL_ID = '1850861752369946';
  process.env.META_ADS_ACCESS_TOKEN = 'ads_tok';
  process.env.META_CAPI_ACCESS_TOKEN = 'capi_tok';
  process.env.ADAM_PHONE = '9415553489';
});

test('healthy Google (multi-row summary), Meta, and lead sources retire digest and write snapshot', async () => {
  mockState.googleUploads = [
    { conversion_type: 'qualified_lead', n: 10 },
    { conversion_type: 'completed_job_revenue', n: 8 },
  ];
  mockState.metaUploads = [
    { event_name: 'Lead', n: 10 },
    { event_name: 'Purchase', n: 5 },
  ];
  mockState.leads = Array.from({ length: 12 }, (_, i) => makeLead({ id: `l${i}` }));

  const customer = mockCustomerWith([
    // Client 1 (Data Manager) accepted inside settled window + out-of-window day ignored
    {
      offline_conversion_upload_conversion_action_summary: {
        conversion_action_name: 'Waves - Qualified Lead',
        daily_summaries: [
          { upload_date: '2026-11-28 06:40:00', successful_count: 6 },
          { upload_date: '2026-12-02 06:40:00', successful_count: 4 },
          { upload_date: '2026-12-03 06:40:00', successful_count: 99 }, // outside settled window
        ],
      },
    },
    {
      offline_conversion_upload_conversion_action_summary: {
        conversion_action_name: 'Waves - Completed Job Revenue',
        daily_summaries: [{ upload_date: '2026-12-02 06:40:10', successful_count: 8 }],
      },
    },
    // Client 2 (adjustments) row with successful_count must be excluded from Data Manager counts
    {
      offline_conversion_upload_conversion_action_summary: {
        conversion_action_name: 'Waves - Completed Job Revenue',
        client: 2,
        daily_summaries: [{ upload_date: '2026-12-02 06:20:05', successful_count: 9, failed_count: 1 }],
      },
    },
    {
      offline_conversion_upload_conversion_action_summary: {
        conversion_action_name: 'Waves - Qualified Lead',
        client: 'GOOGLE_ADS_API',
        daily_summaries: [{ upload_date: '2026-12-02 06:20:05', successful_count: 5 }],
      },
    },
  ]);

  const fetchImpl = mockMetaFetch({ Lead: 10, Purchase: 5, PageView: 1200 });
  const out = await runAdMatchHealth({ now: NOW, customer, fetchImpl });

  expect(out.google.window).toBe('2026-11-27..2026-12-02');
  expect(out.issueCount).toBe(0);
  expect(fetchImpl.mock.calls[0][1].headers.Authorization).toBe('Bearer ads_tok');
  expect(OpsDigest.deliverOpsDigest).not.toHaveBeenCalled();
  expect(OpsDigest.resolveOpsDigest).toHaveBeenCalledWith(expect.objectContaining({ key: DIGEST_KEY }));
  expect(mockState.upserts[0].key).toBe(SETTINGS_KEY);
});

test('flags Google drop, Meta drop/overcount/zero-PageView, and high unknown-source lead share', async () => {
  mockState.googleUploads = [{ conversion_type: 'qualified_lead', n: 8 }];
  mockState.metaUploads = [
    { event_name: 'Lead', n: 6 },
    { event_name: 'Purchase', n: 2 },
  ];
  mockState.leads = [
    ...Array.from({ length: 8 }, (_, i) => makeLead({ id: `k${i}` })),
    ...Array.from({ length: 4 }, (_, i) => makeLead({ id: `u${i}`, lead_source_id: null, source_name: null, source_type: null })),
    // Internal test contacts are excluded from denominator
    makeLead({ id: 'test1', first_name: 'Adam', last_name: 'Martinez', lead_source_id: null }),
    makeLead({ id: 'test2', phone: '9415553489', lead_source_id: null }),
  ];

  const customer = mockCustomerWith([{
    offline_conversion_upload_conversion_action_summary: {
      conversion_action_name: 'Waves - Qualified Lead',
      daily_summaries: [{ upload_date: '2026-12-01 06:40:00', successful_count: 2 }],
    },
  }]);
  const fetchImpl = mockMetaFetch({ Lead: 1, Purchase: 10, PageView: 0 });
  const out = await runAdMatchHealth({ now: NOW, customer, fetchImpl });

  expect(out.leads.total).toBe(12);
  expect(out.leads.unknown).toBe(4);
  expect(out.leads.unknownPct).toBe(33);
  expect(out.issues).toEqual([
    'google:Waves - Qualified Lead:low',
    'meta:Lead:low',
    'meta:Purchase:high',
    'meta:pageview-zero',
    'leads:unknown-source-high',
  ]);
  expect(OpsDigest.deliverOpsDigest).toHaveBeenCalledWith(expect.objectContaining({
    key: DIGEST_KEY,
    audience: 'engineering',
    fallOff: true,
    count: 5,
  }));
  const composed = _private.composeMatchDigest(out.issues.map((k) => ({ key: k, line: `- ${k}` })));
  expect(() => composeAdminAlert(composed.spec)).not.toThrow();
});

test('low-volume guards avoid false alarms when sent < 3 or real leads < 10', async () => {
  mockState.googleUploads = [{ conversion_type: 'qualified_lead', n: 2 }];
  mockState.metaUploads = [{ event_name: 'Lead', n: 2 }];
  mockState.leads = Array.from({ length: 8 }, (_, i) => makeLead({ id: `u${i}`, lead_source_id: null }));

  const out = await runAdMatchHealth({
    now: NOW,
    customer: mockCustomerWith([]),
    fetchImpl: mockMetaFetch({ Lead: 0, Purchase: 0, PageView: 50 }),
  });
  expect(out.issueCount).toBe(0);
  expect(OpsDigest.deliverOpsDigest).not.toHaveBeenCalled();
});

test('reader error keeps other checks running, preserves existing digest, and throws for job_health', async () => {
  mockState.leads = Array.from({ length: 10 }, (_, i) => makeLead({ id: `k${i}` }));
  const badMetaFetch = mockMetaFetch({ status: 400 });
  await expect(runAdMatchHealth({ now: NOW, customer: mockCustomerWith([]), fetchImpl: badMetaFetch }))
    .rejects.toThrow(/ad match health: Meta match read/);
  expect(OpsDigest.resolveOpsDigest).not.toHaveBeenCalled();
  expect(mockState.upserts[0].key).toBe(SETTINGS_KEY);
});

test('unconfigured or failing platform retains unresolved prior issues instead of retiring/overwriting them', async () => {
  delete process.env.META_ADS_ACCESS_TOKEN;
  delete process.env.META_CAPI_ACCESS_TOKEN;
  Episodes.openAdminAlertMetadata.mockResolvedValue([
    { opsKey: DIGEST_KEY, itemKeys: ['meta:Lead:low'] },
  ]);
  mockState.googleUploads = [{ conversion_type: 'qualified_lead', n: 5 }];
  mockState.leads = Array.from({ length: 10 }, (_, i) => makeLead({ id: `k${i}` }));
  const out = await runAdMatchHealth({
    now: NOW,
    customer: mockCustomerWith([{
      offline_conversion_upload_conversion_action_summary: {
        conversion_action_name: 'Waves - Qualified Lead',
        daily_summaries: [{ upload_date: '2026-12-01 06:40:00', successful_count: 1 }],
      },
    }]),
    fetchImpl: mockMetaFetch(),
  });
  expect(out.issues).toEqual(['google:Waves - Qualified Lead:low', 'meta:Lead:low']);
  expect(OpsDigest.resolveOpsDigest).not.toHaveBeenCalled();

  // Resolved Google issue with no open Meta issues retires cleanly even when Meta is unconfigured
  jest.clearAllMocks();
  Episodes.openAdminAlertMetadata.mockResolvedValue([{ opsKey: DIGEST_KEY, itemKeys: ['google:Waves - Qualified Lead:low'] }]);
  await runAdMatchHealth({
    now: NOW,
    customer: mockCustomerWith([{
      offline_conversion_upload_conversion_action_summary: {
        conversion_action_name: 'Waves - Qualified Lead',
        daily_summaries: [{ upload_date: '2026-12-01 06:40:00', successful_count: 5 }],
      },
    }]),
    fetchImpl: mockMetaFetch(),
  });
  expect(OpsDigest.resolveOpsDigest).toHaveBeenCalledTimes(1);
});

test('Meta stats pagination overflow throws instead of flagging truncated counts', async () => {
  mockState.metaUploads = [{ event_name: 'Lead', n: 5 }];
  const pagingFetch = jest.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      data: [{ start_time: '2026-12-01T05:00:00+0000', data: [{ value: 'PageView', count: 10 }] }],
      paging: { next: 'https://graph.facebook.com/v25.0/1850861752369946/stats?after=next' },
    }),
  }));
  await expect(runAdMatchHealth({ now: NOW, customer: mockCustomerWith([]), fetchImpl: pagingFetch }))
    .rejects.toThrow(/Meta stats exceeded 10 pages/);
  expect(OpsDigest.deliverOpsDigest).not.toHaveBeenCalled();
});

test('resolveDataManagerCustomer uses GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID when distinct from GOOGLE_ADS_CUSTOMER_ID', () => {
  process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'dev';
  process.env.GOOGLE_ADS_CLIENT_ID = 'cid';
  process.env.GOOGLE_ADS_CLIENT_SECRET = 'sec';
  process.env.GOOGLE_ADS_REFRESH_TOKEN = 'ref';
  process.env.GOOGLE_ADS_CUSTOMER_ID = '111-111-1111';
  process.env.GOOGLE_ADS_DATA_MANAGER_CUSTOMER_ID = '222-222-2222';
  process.env.GOOGLE_ADS_DATA_MANAGER_LOGIN_CUSTOMER_ID = '333-333-3333';

  const handle = _private.resolveDataManagerCustomer();
  expect(handle).toBeTruthy();
  expect(mockDmCustomerCtor).toHaveBeenCalledWith({
    customer_id: '2222222222',
    refresh_token: 'ref',
    login_customer_id: '3333333333',
  });
});

test('readGoogleMatch filters google_ads_conversion_uploads by liveAttemptedAt with created_at fallback', async () => {
  const win = _private.settledGoogleWindow(NOW);
  await _private.readGoogleMatch(NOW, mockCustomerWith([]));

  const expectedExpr = "COALESCE(NULLIF(payload_summary->>'liveAttemptedAt', '')::timestamptz, created_at)";
  expect(mockState.googleWhereCalls).toEqual([['validate_only', false]]);
  expect(mockState.googleWhereRawCalls).toEqual([
    [`${expectedExpr} >= ?`, [win.sinceTs]],
    [`${expectedExpr} < ?`, [win.untilTs]],
  ]);
  const rawSql = mockState.googleWhereRawCalls.map(([sql]) => sql).join(' ');
  expect(rawSql).not.toMatch(/\bsent_at\b|\bupdated_at\b/);
});
