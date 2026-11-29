process.env.GATE_REPORT_CROSS_SELL = 'true';
process.env.PEST_REPORT_V2 = 'true';
process.env.GATE_RESERVICE_REPORT_COPY = 'true';

jest.mock('../models/db', () => {
  const mock = jest.fn();
  mock.fn = { now: jest.fn(() => 'NOW') };
  mock.raw = (sql) => ({ toString: () => sql });
  return mock;
});
jest.mock('../config', () => ({
  s3: { bucket: 'test-bucket', region: 'us-east-1' },
  jwt: { secret: 'test-jwt-secret' },
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/service-report/report-data', () => {
  const actual = jest.requireActual('../services/service-report/report-data');
  return {
    ...actual,
    buildReportV1Data: jest.fn(),
  };
});
jest.mock('../services/service-report/dynamic-context', () => {
  const actual = jest.requireActual('../services/service-report/dynamic-context');
  return {
    ...actual,
    buildServiceReportDynamicContext: jest.fn(),
  };
});
jest.mock('../services/service-report/cross-sell', () => ({
  buildReportCrossSell: jest.fn(),
}));
jest.mock('../services/referral-share', () => ({
  composeReferralCard: jest.fn(),
}));
jest.mock('../services/pest-forecast/forecast', () => ({
  getForecastFast: jest.fn(),
}));

const { buildServiceReportV1ResponseData } = require('../routes/reports-public');
const { buildReportV1Data } = require('../services/service-report/report-data');
const { buildServiceReportDynamicContext } = require('../services/service-report/dynamic-context');
const { buildReportCrossSell } = require('../services/service-report/cross-sell');
const { composeReferralCard } = require('../services/referral-share');
const { getForecastFast } = require('../services/pest-forecast/forecast');
const actualReportData = jest.requireActual('../services/service-report/report-data');
const actualDynamicContext = jest.requireActual('../services/service-report/dynamic-context');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Wave 1A: parallel report assembly', () => {
  const envSnapshot = { ...process.env };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_REPORT_CROSS_SELL = 'true';
    process.env.PEST_REPORT_V2 = 'true';
    process.env.GATE_RESERVICE_REPORT_COPY = 'true';
  });

  afterAll(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in envSnapshot)) delete process.env[key];
    }
    Object.assign(process.env, envSnapshot);
  });

  test('starts cross-sell, referral, and seasonal forecast concurrently with buildReportV1Data', async () => {
    const reportGate = deferred();
    const events = [];

    buildReportV1Data.mockImplementation(async () => {
      events.push('report_start');
      await reportGate.promise;
      events.push('report_end');
      return {
        reportVersion: 'service_report_v1',
        serviceLine: 'pest',
        pestPressure: { displayedScore: 1.2 },
        applications: [],
        findings: [],
        isCallback: false,
      };
    });
    buildReportCrossSell.mockImplementation(async () => {
      events.push('cross_sell_start');
      return { mode: 'quote', serviceKey: 'lawn_care', label: 'Lawn Care' };
    });
    composeReferralCard.mockImplementation(async () => {
      events.push('referral_start');
      return { headline: 'Share Waves' };
    });
    getForecastFast.mockImplementation(async () => {
      events.push('forecast_start');
      return { season: 'fall', pests: [] };
    });
    buildServiceReportDynamicContext.mockResolvedValue({
      mode: 'live',
      premiumExperience: { defenseStatus: { status: 'protected' } },
    });

    const service = {
      id: 'sr-parallel-1',
      customer_id: 'cust-parallel-1',
      report_template_version: 'service_report_v1',
      service_line: 'pest',
      service_type: 'Quarterly Pest Control Service',
      zip: '34205',
      is_callback: false,
      structured_notes: '{}',
    };

    const pending = buildServiceReportV1ResponseData(service, '0123456789abcdef0123456789abcdef', {
      mode: 'live',
      composeOffers: true,
    });

    // Yield microtasks so concurrent tasks launched before reportGate resolves can start.
    await new Promise((r) => setImmediate(r));

    expect(events).toContain('report_start');
    expect(events).toContain('cross_sell_start');
    expect(events).toContain('referral_start');
    expect(events).toContain('forecast_start');
    expect(events).not.toContain('report_end');

    reportGate.resolve();
    const out = await pending;

    expect(out.crossSell).toEqual({ mode: 'quote', serviceKey: 'lawn_care', label: 'Lawn Care' });
    expect(out.referral).toEqual({ headline: 'Share Waves' });
    expect(getForecastFast).toHaveBeenCalledTimes(1);
    expect(buildReportCrossSell).toHaveBeenCalledTimes(1);
    expect(composeReferralCard).toHaveBeenCalledTimes(1);
  });

  test('never starts cross-sell or referral when suppressed, callback, non-live, or composeOffers is false', async () => {
    buildReportV1Data.mockResolvedValue({
      reportVersion: 'service_report_v1',
      serviceLine: 'pest',
      pestPressure: null,
      applications: [],
      findings: [],
      isCallback: false,
    });
    buildServiceReportDynamicContext.mockResolvedValue({ mode: 'live' });

    const baseService = {
      id: 'sr-guard-1',
      customer_id: 'cust-guard-1',
      report_template_version: 'service_report_v1',
      service_line: 'pest',
      service_type: 'Quarterly Pest Control Service',
      zip: '34205',
      structured_notes: '{}',
    };

    await buildServiceReportV1ResponseData(baseService, 'tok', { mode: 'live', composeOffers: false });
    await buildServiceReportV1ResponseData(baseService, 'tok', { mode: 'pdf', composeOffers: true });
    await buildServiceReportV1ResponseData({ ...baseService, is_callback: true }, 'tok', { mode: 'live', composeOffers: true });
    await buildServiceReportV1ResponseData(
      { ...baseService, structured_notes: JSON.stringify({ typedReportDelivery: 'internal_only' }) },
      'tok',
      { mode: 'live', composeOffers: true },
    );

    expect(buildReportCrossSell).not.toHaveBeenCalled();
    expect(composeReferralCard).not.toHaveBeenCalled();
  });

  test('propagates buildReportV1Data rejection cleanly without unhandled rejections from concurrent offers', async () => {
    const unhandled = [];
    const onUnhandled = (err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      buildReportV1Data.mockRejectedValue(Object.assign(new Error('pinned missing'), { code: 'pinned_assessment_unavailable' }));
      buildReportCrossSell.mockRejectedValue(new Error('cross-sell exploded'));
      composeReferralCard.mockRejectedValue(new Error('referral exploded'));

      const service = {
        id: 'sr-reject-1',
        customer_id: 'cust-reject-1',
        report_template_version: 'service_report_v1',
        service_line: 'pest',
        service_type: 'Quarterly Pest Control Service',
        zip: '34205',
        structured_notes: '{}',
      };

      await expect(
        buildServiceReportV1ResponseData(service, 'tok', { mode: 'live', composeOffers: true }),
      ).rejects.toThrow('pinned missing');
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  test('buildReportV1Data skips turf_height_readings query on non-lawn pest reports', async () => {
    const tablesQueried = [];
    const fakeKnex = (table) => {
      tablesQueried.push(table);
      const q = new Proxy(() => q, {
        get(_, prop) {
          if (prop === 'then') return (res, rej) => Promise.resolve([]).then(res, rej);
          if (prop === 'catch') return () => Promise.resolve([]);
          if (prop === 'first') return () => Promise.resolve(null);
          if (prop === 'columnInfo') return () => Promise.resolve({});
          if (prop === 'distinct') return () => Promise.resolve([]);
          return () => q;
        },
      });
      return q;
    };
    fakeKnex.raw = (sql) => sql;
    fakeKnex.fn = { now: () => new Date() };

    const data = await actualReportData.buildReportV1Data({
      id: 'sr-pest-no-turf',
      customer_id: 'cust-pest-1',
      service_line: 'pest',
      service_type: 'Quarterly Pest Control Service',
      service_date: '2026-11-28',
      status: 'completed',
      structured_notes: '{}',
      service_data: '{}',
      first_name: 'Pat',
      last_name: 'Sample',
    }, '0123456789abcdef0123456789abcdef', fakeKnex, { mode: 'live' });

    expect(data.serviceLine).toBe('pest');
    expect(tablesQueried).not.toContain('turf_height_readings');
  });

  test('buildServiceReportDynamicContext preloads AI summary and premium rows during the main parallel batch', async () => {
    const tableOrder = [];
    const recordRow = {
      id: 'sr-dyn-1',
      customer_id: 'cust-dyn-1',
      service_line: 'pest',
      service_type: 'Quarterly Pest Control Service',
      status: 'completed',
      service_date: '2026-11-28',
      started_at: '2026-11-28T14:00:00Z',
      structured_notes: '{}',
      zip: '34205',
    };
    const fakeKnex = (table) => {
      tableOrder.push(table);
      let rows = table === 'service_records' ? [recordRow] : [];
      const q = new Proxy(() => q, {
        get(_, prop) {
          if (prop === 'then') return (res, rej) => Promise.resolve(rows).then(res, rej);
          if (prop === 'catch') return () => Promise.resolve(rows);
          if (prop === 'first') return () => Promise.resolve(rows[0] || null);
          if (prop === 'columnInfo') return () => Promise.resolve({});
          return () => q;
        },
      });
      return q;
    };
    fakeKnex.raw = (sql) => sql;
    fakeKnex.fn = { now: () => new Date() };

    const ctx = await actualDynamicContext.buildServiceReportDynamicContext({
      recordId: 'sr-dyn-1',
      mode: 'live',
      omitPestPressureContext: true,
      knex: fakeKnex,
    });

    expect(ctx.mode).toBe('live');
    expect(ctx.premiumExperience).toBeDefined();
    // Both findings and products tables are queried BEFORE the ai_summaries cache lookup.
    const aiCacheIdx = tableOrder.indexOf('service_report_ai_summaries');
    expect(aiCacheIdx).toBeGreaterThan(-1);
    expect(tableOrder.slice(0, aiCacheIdx)).toContain('service_findings');
    expect(tableOrder.slice(0, aiCacheIdx)).toContain('service_products');
  });
});
