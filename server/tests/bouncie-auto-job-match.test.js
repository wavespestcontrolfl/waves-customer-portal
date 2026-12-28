/**
 * Auto-business tagging for job-matched Bouncie trips (owner 2026-12-18 "miles rec").
 * Guards:
 *  - Worked non-test job match auto-tags under classification_method='auto_job_match'
 *    with date-effective IRS rate (H1 0.725 vs H2 0.76).
 *  - Unworked/cancelled/skipped/confirmed visits and internal test customers (incl.
 *    owner home test record & Shakedown Test) are NEVER matched.
 *  - Personal geo-fence trips are NEVER overwritten as business.
 *  - Dates past the verified IRS rate horizon (2027-01-01) fail closed as
 *    'rate_pending_job' ($0, unclassified) and self-heal un-windowed once rate > 0.
 *  - Manual overrides ('manual', 'manual_review') and sticky reverts ('auto_reverted')
 *    are NEVER overwritten by auto-matching.
 *  - Legacy 'job_match_suggested' rows are NEVER silently promoted by the nightly pass.
 *  - 1-step revert resets ONLY 'auto_job_match' rows to 'auto_reverted'/$0 and
 *    recomputes affected daily & monthly summaries.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const mockDb = jest.fn();
mockDb.fn = { now: jest.fn(() => 'now()') };
mockDb.raw = jest.fn((sql) => sql);

jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  requireAdmin: (_req, _res, next) => next(),
  adminAuthenticate: (req, _res, next) => { req.techRole = 'admin'; next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const express = require('express');
const mileageService = require('../services/bouncie-mileage');
const adminMileageRouter = require('../routes/admin-mileage');
const { parseArgs, runBackfill } = require('../scripts/backfill-auto-job-match-mileage');

function makeChain(rows = [], { updateCount = 1, returningRows = null } = {}) {
  const state = { where: [], whereIn: [], whereRaw: [], whereNull: [], whereNotNull: [], updates: [] };
  const chain = {
    _state: state,
    join: jest.fn(() => chain),
    leftJoin: jest.fn(() => chain),
    where: jest.fn((...args) => { state.where.push(args); return chain; }),
    orWhere: jest.fn(() => chain),
    whereIn: jest.fn((...args) => { state.whereIn.push(args); return chain; }),
    whereNot: jest.fn(() => chain),
    whereNotIn: jest.fn(() => chain),
    whereNull: jest.fn((col) => { state.whereNull.push(col); return chain; }),
    whereNotNull: jest.fn((col) => { state.whereNotNull.push(col); return chain; }),
    whereRaw: jest.fn((sql) => { state.whereRaw.push(sql); return chain; }),
    select: jest.fn(() => chain),
    orderBy: jest.fn(() => chain),
    first: jest.fn(async () => (Array.isArray(rows) ? rows[0] || null : rows)),
    count: jest.fn(() => ({ first: jest.fn(async () => ({ cnt: '0' })) })),
    insert: jest.fn((payload) => ({ returning: jest.fn(async () => [{ id: 'trip-new', ...payload }]) })),
    update: jest.fn((payload) => {
      state.updates.push(payload);
      if (returningRows !== null) {
        return { returning: jest.fn(async () => returningRows) };
      }
      return Promise.resolve(updateCount);
    }),
    then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('buildJobMatchClassification', () => {
  const match = { job_id: 'job-1', customer_id: 'cust-1', customer_name: 'Pat Sample', distance_m: 42 };

  test('tags verified 2026 H1 & H2 worked-job matches as auto_job_match with date-effective IRS rates', () => {
    const h1 = mileageService.buildJobMatchClassification({
      distanceMiles: 10, tripDate: '2026-06-30', jobMatch: match, currentPurpose: 'unclassified',
    });
    expect(h1).toMatchObject({
      is_business: true,
      purpose: 'business',
      method: 'auto_job_match',
      irs_rate: 0.725,
      deduction_amount: 7.25,
    });

    const h2 = mileageService.buildJobMatchClassification({
      distanceMiles: 10, tripDate: '2026-07-01', jobMatch: match, currentPurpose: 'unclassified',
    });
    expect(h2).toMatchObject({
      is_business: true,
      purpose: 'business',
      method: 'auto_job_match',
      irs_rate: 0.76,
      deduction_amount: 7.6,
    });
  });

  test('NEVER overwrites a personal geo-fence classification', () => {
    const res = mileageService.buildJobMatchClassification({
      distanceMiles: 12, tripDate: '2026-12-10', jobMatch: match, currentPurpose: 'personal',
    });
    expect(res).toBeNull();
  });

  test('FAILS CLOSED past the 2026-12-31 IRS rate horizon as rate_pending_job ($0, unclassified)', () => {
    const res = mileageService.buildJobMatchClassification({
      distanceMiles: 15, tripDate: '2027-01-02', jobMatch: match, currentPurpose: 'unclassified',
    });
    expect(res).toMatchObject({
      is_business: false,
      purpose: 'unclassified',
      method: 'rate_pending_job',
      irs_rate: 0,
      deduction_amount: 0,
    });
  });

  test('keeps every classification_method token <= 20 chars for varchar(20) column', () => {
    for (const token of [
      mileageService.AUTO_JOB_MATCH_METHOD,
      mileageService.AUTO_JOB_RETURN_METHOD,
      mileageService.RATE_PENDING_JOB_METHOD,
      mileageService.AUTO_REVERTED_METHOD,
    ]) {
      expect(token.length).toBeLessThanOrEqual(20);
    }
  });
});

describe('matchTripToJob worked-status and test-customer guards', () => {
  test('queries only worked statuses (completed/on_site/en_route) and excludes internal test contacts', async () => {
    const servicesChain = makeChain([
      {
        job_id: 'job-owner-home', customer_id: 'cust-test', technician_id: 'tech-1',
        status: 'completed', first_name: 'Adam', last_name: 'Martinez',
        email: 'test@example.com', phone: '9415550100', latitude: 27.4300, longitude: -82.4100,
      },
      {
        job_id: 'job-shakedown', customer_id: 'cust-shake', technician_id: 'tech-1',
        status: 'completed', first_name: 'Shakedown', last_name: 'Test Customer',
        email: 'shake@example.com', phone: '9415550101', latitude: 27.4300, longitude: -82.4100,
      },
      {
        job_id: 'job-real', customer_id: 'cust-real', technician_id: 'tech-1',
        status: 'completed', first_name: 'Pat', last_name: 'Sample',
        email: 'pat@example.com', phone: '9415550199', latitude: 27.4305, longitude: -82.4100,
      },
    ]);
    const conn = jest.fn(() => servicesChain);
    const match = await mileageService.matchTripToJob(27.4300, -82.4100, '2026-12-10', { conn });

    expect(servicesChain._state.whereIn).toEqual([['ss.status', ['completed', 'on_site', 'en_route']]]);
    expect(match).toMatchObject({ job_id: 'job-real', customer_id: 'cust-real', customer_name: 'Pat Sample' });
  });

  test('returns null when only internal test contacts are within 200m', async () => {
    const servicesChain = makeChain([
      {
        job_id: 'job-demo', customer_id: '3274944a-f509-413c-9dee-a8b0cdb16493', technician_id: 'tech-1',
        status: 'completed', first_name: 'Demo', last_name: 'Account',
        email: 'appreview+demo@wavespestcontrol.com', phone: '9415550102', latitude: 27.4300, longitude: -82.4100,
      },
    ]);
    const conn = jest.fn(() => servicesChain);
    const match = await mileageService.matchTripToJob(27.4300, -82.4100, '2026-12-10', { conn });
    expect(match).toBeNull();
  });
});

describe('autoMatchUnclassifiedTrips guards, sticky revert protection & rate_pending self-heal', () => {
  test('guards SELECT and UPDATE against manual, manual_review, auto_reverted, personal, and non-bouncie rows', async () => {
    const selectChain = makeChain([
      {
        id: 'ml-1', trip_date: '2026-12-14', distance_miles: 10,
        start_lat: 27.49, start_lng: -82.57, end_lat: 27.43, end_lng: -82.41,
        bouncie_trip_id: 'b-1', vehicle_id: 'imei-1', technician_id: 'tech-1', equipment_id: 'eq-1', purpose: 'unclassified',
      },
    ]);
    const fencesChain = makeChain([]);
    const webhookLogChain = makeChain([{ payload: { transactionId: 'b-1', end: { timestamp: '2026-12-14T15:00:00Z' } } }]);
    const updateChain = makeChain([], { updateCount: 1 });
    const pendingChain = makeChain([]);
    const calls = [selectChain, fencesChain, webhookLogChain, updateChain, pendingChain];
    const conn = jest.fn(() => calls.shift());
    conn.fn = { now: () => 'now()' };

    const matcherSpy = jest.fn(async () => ({
      job_id: 'job-1', customer_id: 'cust-1', customer_name: 'Pat Sample', distance_m: 18,
    }));
    const dailySpy = jest.fn(async () => {});
    const monthlySpy = jest.fn(async () => {});
    const result = await mileageService.autoMatchUnclassifiedTrips({
      sinceDate: '2026-12-12',
      conn,
      deps: {
        matchTripToJob: matcherSpy,
        computeDailySummary: dailySpy,
        computeMonthlySummary: monthlySpy,
      },
    });

    expect(result).toMatchObject({ scanned: 1, matched: 1, autoTagged: 1, ratePending: 0, promoted: 0 });
    expect(selectChain._state.whereNotNull).toEqual(expect.arrayContaining(['start_lat', 'start_lng', 'end_lat', 'end_lng']));
    expect(matcherSpy).toHaveBeenCalledWith(27.43, -82.41, '2026-12-14', expect.objectContaining({
      technicianId: 'tech-1',
      eventTime: new Date('2026-12-14T15:00:00Z'),
    }));
    for (const c of [selectChain, updateChain]) {
      expect(c._state.where).toContainEqual(['source', 'bouncie']);
      expect(c._state.whereRaw).toEqual(expect.arrayContaining([
        "classification_method IS DISTINCT FROM 'manual'",
        "classification_method IS DISTINCT FROM 'manual_review'",
        "classification_method IS DISTINCT FROM 'auto_reverted'",
        "purpose IS DISTINCT FROM 'personal'",
      ]));
    }
    expect(updateChain._state.updates[0]).toMatchObject({
      is_business: true,
      purpose: 'business',
      classification_method: 'auto_job_match',
      irs_rate: 0.76,
      deduction_amount: 7.6,
    });
    expect(dailySpy).toHaveBeenCalledWith('eq-1', '2026-12-14');
    expect(monthlySpy).toHaveBeenCalledWith('eq-1', '2026-12-01');
  });

  test('rechecks active personal geo-fences on coordinate-filled start/end coords and skips auto-business', async () => {
    const selectChain = makeChain([
      {
        id: 'ml-personal-start', trip_date: '2026-12-14', distance_miles: 8,
        start_lat: 27.5000, start_lng: -82.5000, end_lat: 27.4300, end_lng: -82.4100,
        bouncie_trip_id: 'b-p1', vehicle_id: 'imei-1', technician_id: 'tech-1', equipment_id: 'eq-1', purpose: 'unclassified',
      },
    ]);
    const fencesChain = makeChain([{ lat: 27.5000, lng: -82.5000, radius_meters: 200 }]);
    const webhookLogChain = makeChain([]);
    const pendingChain = makeChain([]);
    const calls = [selectChain, fencesChain, webhookLogChain, pendingChain];
    const conn = jest.fn(() => calls.shift());
    conn.fn = { now: () => 'now()' };

    const matcherSpy = jest.fn();
    const res = await mileageService.autoMatchUnclassifiedTrips({
      sinceDate: '2026-12-12',
      conn,
      deps: { matchTripToJob: matcherSpy },
    });

    expect(res).toMatchObject({ scanned: 1, matched: 0, autoTagged: 0 });
    expect(matcherSpy).not.toHaveBeenCalled();
  });

  test('promotes un-windowed rate_pending_job rows once IRS rate > 0, re-verifying worked job status', async () => {
    const unmatchedChain = makeChain([]);
    const fencesChain = makeChain([]);
    const pendingChain = makeChain([
      {
        id: 'ml-rp-1', trip_date: '2026-12-10', distance_miles: 5,
        start_lat: 27.49, start_lng: -82.57, end_lat: 27.43, end_lng: -82.41,
        equipment_id: 'eq-1', job_id: 'job-ok', classification_notes: 'Job matched',
      },
      {
        id: 'ml-rp-2', trip_date: '2026-12-10', distance_miles: 8,
        start_lat: 27.49, start_lng: -82.57, end_lat: 27.43, end_lng: -82.41,
        equipment_id: 'eq-1', job_id: 'job-cancelled', classification_notes: 'Job matched',
      },
    ]);
    const jobOkChain = makeChain([{
      status: 'completed', customer_id: 'cust-1', first_name: 'Pat', last_name: 'Sample', email: 'p@example.com', phone: '9415550199',
    }]);
    const promoteUpdateChain = makeChain([], { updateCount: 1 });
    const jobCancelledChain = makeChain([{
      status: 'cancelled', customer_id: 'cust-2', first_name: 'Sam', last_name: 'Other', email: 's@example.com', phone: '9415550198',
    }]);

    const calls = [unmatchedChain, fencesChain, pendingChain, jobOkChain, promoteUpdateChain, jobCancelledChain];
    const conn = jest.fn(() => calls.shift());
    conn.fn = { now: () => 'now()' };

    const dailySpy = jest.fn(async () => {});
    const monthlySpy = jest.fn(async () => {});
    const res = await mileageService.autoMatchUnclassifiedTrips({
      sinceDate: '2026-12-16',
      conn,
      deps: { computeDailySummary: dailySpy, computeMonthlySummary: monthlySpy },
    });

    expect(pendingChain._state.where).toContainEqual([{ source: 'bouncie', classification_method: 'rate_pending_job' }]);
    expect(res).toMatchObject({ scanned: 0, autoTagged: 0, promoted: 1 });
    expect(promoteUpdateChain._state.updates[0]).toMatchObject({
      is_business: true,
      purpose: 'business',
      classification_method: 'auto_job_match',
      irs_rate: 0.76,
      deduction_amount: 3.8,
    });
    expect(dailySpy).toHaveBeenCalledWith('eq-1', '2026-12-10');
    expect(monthlySpy).toHaveBeenCalledWith('eq-1', '2026-12-01');
  });
});

describe('revertAutoJobMatchedTrips & POST /admin/mileage/revert-auto-job-match', () => {
  test('sticky-reverts ONLY auto_job_match rows to auto_reverted/$0 and recomputes daily & monthly summaries', async () => {
    const updateChain = makeChain([], {
      returningRows: [
        { id: 'ml-1', equipment_id: 'eq-1', trip_date: '2026-11-15', distance_miles: '10.5' },
        { id: 'ml-2', equipment_id: 'eq-1', trip_date: '2026-12-02', distance_miles: '4.5' },
      ],
    });
    const trx = jest.fn(() => updateChain);
    trx.fn = { now: () => 'now()' };
    const conn = { transaction: jest.fn(async (cb) => cb(trx)) };

    const dailySpy = jest.fn(async () => {});
    const monthlySpy = jest.fn(async () => {});
    const result = await mileageService.revertAutoJobMatchedTrips({
      startDate: '2026-11-01',
      endDate: '2026-12-31',
      conn,
      deps: { computeDailySummary: dailySpy, computeMonthlySummary: monthlySpy },
    });

    expect(updateChain._state.whereIn).toEqual([['classification_method', ['auto_job_match', 'auto_job_return']]]);
    expect(updateChain._state.where).toEqual([
      ['trip_date', '>=', '2026-11-01'],
      ['trip_date', '<=', '2026-12-31'],
    ]);
    expect(updateChain._state.updates[0]).toMatchObject({
      is_business: false,
      purpose: 'unclassified',
      classification_method: 'auto_reverted',
      irs_rate: 0,
      deduction_amount: 0,
    });
    expect(result).toMatchObject({ reverted: 2, miles: 15 });
    expect(dailySpy).toHaveBeenCalledTimes(2);
    expect(monthlySpy).toHaveBeenCalledWith('eq-1', '2026-11-01');
    expect(monthlySpy).toHaveBeenCalledWith('eq-1', '2026-12-01');
  });

  test('route validates ISO dates and rejects invalid/inverted date ranges with 400', async () => {
    const app = express();
    app.use(express.json());
    app.use('/admin/mileage', adminMileageRouter);
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      const badDate = await fetch(`${baseUrl}/admin/mileage/revert-auto-job-match`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ start_date: '2026-02-30' }),
      });
      expect(badDate.status).toBe(400);

      const inverted = await fetch(`${baseUrl}/admin/mileage/revert-auto-job-match`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ start_date: '2026-12-10', end_date: '2026-12-01' }),
      });
      expect(inverted.status).toBe(400);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('backfill-auto-job-match-mileage CLI', () => {
  test('defaults to dry-run, validates calendar dates, revalidates legacy rows via coords + eventTime, and writes nothing without --apply', async () => {
    expect(parseArgs([])).toEqual({ apply: false, includeUnmatched: false, since: null, until: null });
    expect(() => parseArgs(['--since', '2026-02-30'])).toThrow('YYYY-MM-DD');
    const rowsChain = makeChain([
      {
        id: 'ml-hist-1', trip_date: '2026-11-10', distance_miles: 10, job_id: 'job-1',
        bouncie_trip_id: 'bt-1', vehicle_id: 'imei-1', customer_id: 'cust-1', technician_id: 'tech-1', equipment_id: 'eq-1',
        start_lat: 27.49, start_lng: -82.57, end_lat: 27.43, end_lng: -82.41, purpose: 'unclassified', classification_method: 'job_match_suggested',
      },
      {
        id: 'ml-hist-stale', trip_date: '2026-11-10', distance_miles: 6, job_id: 'job-1',
        bouncie_trip_id: 'bt-late', vehicle_id: 'imei-1', customer_id: 'cust-1', technician_id: 'tech-1', equipment_id: 'eq-1',
        start_lat: 27.49, start_lng: -82.57, end_lat: 27.43, end_lng: -82.41, purpose: 'unclassified', classification_method: 'job_match_suggested',
      },
    ]);
    const fencesChain = makeChain([]);
    // 2026-11-10 10:00 EST = 15:00Z (in window); 2026-11-10 20:00 EST = 2026-11-11T01:00Z (>4h outside 09:00-11:00 window!)
    const webhookLogChain = makeChain([
      { payload: { transactionId: 'bt-1', end: { timestamp: '2026-11-10T15:00:00Z' } } },
      { payload: { transactionId: 'bt-late', end: { timestamp: '2026-11-11T01:00:00Z' } } },
    ]);
    const svcRow = {
      job_id: 'job-1', customer_id: 'cust-1', technician_id: 'tech-1', status: 'completed',
      window_start: '09:00:00', window_end: '11:00:00',
      first_name: 'Pat', last_name: 'Sample', email: 'pat@example.com', phone: '9415550199',
      latitude: 27.43, longitude: -82.41,
    };
    const calls = [rowsChain, fencesChain, webhookLogChain, makeChain([svcRow]), makeChain([svcRow])];
    const conn = jest.fn(() => calls.shift());
    const result = await runBackfill(conn, { apply: false });
    expect(result).toMatchObject({ apply: false, scanned: 2, eligible: 1, skippedUnworked: 1, updated: 0, miles: 10, deduction: 7.6 });
  });
});

describe('resolveWebhookJobClassification (personal-fence & partial-coordinate deferral)', () => {
  test('defers matching & business tagging when start coordinates are missing or fence lookup failed', async () => {
    const matcher = jest.fn(async () => ({ job_id: 'j1', customer_id: 'c1', customer_name: 'Pat', distance_m: 10 }));
    const partialClass = { is_business: false, purpose: 'unclassified', method: 'needs_review', notes: 'missing' };
    const partialRes = await mileageService.resolveWebhookJobClassification(partialClass, {
      startLat: null, startLng: null, endLat: 27.43, endLng: -82.41, distanceMiles: 8, tripDate: '2026-12-10', matcher,
    });
    expect(partialRes).toEqual({ irsRate: 0.76, deductionAmount: 0, jobMatch: null });
    expect(partialClass.is_business).toBe(false);
    expect(matcher).not.toHaveBeenCalled();

    const errClass = { is_business: false, purpose: 'unclassified', method: 'needs_review', notes: 'err', fenceCheckFailed: true };
    const errRes = await mileageService.resolveWebhookJobClassification(errClass, {
      startLat: 27.40, startLng: -82.40, endLat: 27.43, endLng: -82.41, distanceMiles: 8, tripDate: '2026-12-10', matcher,
    });
    expect(errRes.jobMatch).toBeNull();
    expect(errClass.is_business).toBe(false);
    expect(matcher).not.toHaveBeenCalled();

    const okClass = { is_business: false, purpose: 'unclassified', method: 'needs_review', notes: 'ok' };
    const okRes = await mileageService.resolveWebhookJobClassification(okClass, {
      startLat: 27.40, startLng: -82.40, endLat: 27.43, endLng: -82.41, distanceMiles: 10, tripDate: '2026-12-10', matcher,
    });
    expect(okRes).toMatchObject({ irsRate: 0.76, deductionAmount: 7.6, jobMatch: { job_id: 'j1' } });
    expect(okClass).toMatchObject({ is_business: true, purpose: 'business', method: 'auto_job_match' });
  });
});
