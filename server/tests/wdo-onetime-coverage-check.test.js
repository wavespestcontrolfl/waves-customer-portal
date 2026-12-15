'use strict';

// Guards for always-on daily read-only WDO/one-time coverage check (waves-lesson):
// 1. Catches blank-price WDO / fixed one-time visits in the exact 0-48h instant window
//    (skipping already-started visits and visits >48h out, with no 7-day creation limit).
// 2. Uses Postgres ARE-compatible non-alphanumeric WDO word boundaries (never \b).
// 3. Delivers via the real ops-digest deliverOpsDigest contract (supplying sendEmail).
// 4. Retires cleanly ONLY when zero uncovered visits AND zero lookup errors occurred.

const knexFactory = require('knex');
const opsDigest = require('../services/ops-digest');
const notificationService = require('../services/notification-service');
const paymentConsents = require('../services/payment-method-consents');
const payerService = require('../services/payer');
const billingPartyGuard = require('../services/call-billing-payer-guard');
const autopayEligibility = require('../services/autopay-eligibility');
const disclaimedNumberHolds = require('../services/disclaimed-number-holds');
const {
  runWdoOneTimeCardCoverageCheck,
  WDO_ONETIME_COVERAGE_OPS_KEY,
  WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY,
  WDO_LABEL_SQL_REGEX,
  QUERY_LIMIT,
} = require('../services/wdo-onetime-coverage-check');

function makeCheckDb(rows = []) {
  const whereCalls = [];
  const topWhereCalls = [];
  const whereRawCalls = [];
  const topWhereNullCols = [];
  const whereNotExistsSql = [];
  const subChain = {
    select() { return subChain; },
    from(tbl) { whereNotExistsSql.push(`from:${tbl}`); return subChain; },
    join(tbl) { whereNotExistsSql.push(`join:${tbl}`); return subChain; },
    where(...args) {
      if (typeof args[0] === 'function') args[0](subChain);
      else whereNotExistsSql.push(`where:${args.join(':')}`);
      return subChain;
    },
    orWhere(...args) {
      if (typeof args[0] === 'function') args[0](subChain);
      else whereNotExistsSql.push(`orWhere:${args.join(':')}`);
      return subChain;
    },
    whereRaw(s) { whereNotExistsSql.push(`raw:${s}`); return subChain; },
    orWhereRaw(s) { whereNotExistsSql.push(`orRaw:${s}`); return subChain; },
    whereIn(col, vals) { whereNotExistsSql.push(`in:${col}:${vals.join(',')}`); return subChain; },
    whereNotIn(col) { whereNotExistsSql.push(`notIn:${col}`); return subChain; },
    whereNull(col) { whereNotExistsSql.push(`null:${col}`); return subChain; },
    whereNotNull(col) { whereNotExistsSql.push(`notNull:${col}`); return subChain; },
    orWhereNotNull(col) { whereNotExistsSql.push(`orNotNull:${col}`); return subChain; },
  };
  let depth = 0;
  const chain = {
    join() { return chain; },
    leftJoin() { return chain; },
    where(...args) {
      whereCalls.push(args);
      if (depth === 0 && typeof args[0] === 'string') topWhereCalls.push(args);
      if (typeof args[0] === 'function') { depth += 1; args[0](chain); depth -= 1; }
      return chain;
    },
    orWhere(...args) {
      whereCalls.push(args);
      if (typeof args[0] === 'function') { depth += 1; args[0](chain); depth -= 1; }
      return chain;
    },
    whereNull(col) { if (depth === 0) topWhereNullCols.push(col); return chain; },
    orWhereNull() { return chain; },
    whereNotNull() { return chain; },
    whereIn() { return chain; },
    whereBetween() { return chain; },
    whereRaw(...args) { whereRawCalls.push(args); return chain; },
    orWhereRaw(...args) { whereRawCalls.push(args); return chain; },
    whereNotExists(fn) { if (typeof fn === 'function') fn.call(subChain); return chain; },
    orderBy() { return chain; },
    select() { return chain; },
    limit() { return Promise.resolve(rows); },
  };
  const dbh = jest.fn(() => chain);
  dbh.raw = (sql) => sql;
  dbh._baseChain = chain;
  dbh._whereCalls = whereCalls;
  dbh._topWhereCalls = topWhereCalls;
  dbh._whereRawCalls = whereRawCalls;
  dbh._topWhereNullCols = topWhereNullCols;
  dbh._whereNotExistsSql = whereNotExistsSql;
  return dbh;
}

describe('Always-on daily read-only WDO/one-time coverage check (waves-lesson)', () => {
  const prevInApp = process.env.GATE_OPS_DIGESTS_IN_APP;
  const prevActivity = process.env.GATE_AGENT_ACTIVITY;

  afterEach(() => {
    jest.restoreAllMocks();
    if (prevInApp === undefined) delete process.env.GATE_OPS_DIGESTS_IN_APP;
    else process.env.GATE_OPS_DIGESTS_IN_APP = prevInApp;
    if (prevActivity === undefined) delete process.env.GATE_AGENT_ACTIVITY;
    else process.env.GATE_AGENT_ACTIVITY = prevActivity;
  });

  test('catches blank-price WDO inside 48h, skips started/>48h visits, uses Postgres-safe WDO regex, and delivers through real deliverOpsDigest', async () => {
    process.env.GATE_OPS_DIGESTS_IN_APP = 'true';
    process.env.GATE_AGENT_ACTIVITY = 'true';
    const notifySpy = jest.spyOn(notificationService, 'notifyAdmin').mockResolvedValue({ id: 'notif-1' });
    const retire = jest.fn(async () => 0);
    const now = new Date('2026-12-10T13:17:00Z');
    const blankWdo = {
      id: 'visit-wdo-blank',
      customer_id: 'cust-new',
      scheduled_date: '2026-12-10',
      service_type: 'WDO Inspection Service',
      estimated_price: null,
      booking_source: 'phone_call',
      call_sms_cleared_at: '2026-12-10T12:02:45Z',
      call_sms_cleared_recipient: '+19415550101',
      customer_phone: '+19415550101',
    };
    const startedVisit = { ...blankWdo, id: 'visit-started' };
    const over48hVisit = { ...blankWdo, id: 'visit-over48h' };
    const apptTimes = {
      'visit-wdo-blank': new Date('2026-12-10T18:00:00Z'),
      'visit-started': new Date('2026-12-10T13:00:00Z'),
      'visit-over48h': new Date('2026-12-12T15:00:00Z'),
    };
    const dbh = makeCheckDb([blankWdo, startedVisit, over48hVisit]);
    // Exercise the REAL opsDigest.deliverOpsDigest (proves sendEmail callback & contract).
    const res = await runWdoOneTimeCardCoverageCheck(dbh, {
      now,
      deliver: opsDigest.deliverOpsDigest,
      retire,
      apptTimeLookup: async (id) => apptTimes[id],
    });
    expect(res).toMatchObject({ total: 1, blankPrice: 1, uncoveredPriced: 0, lookupErrors: 0, truncated: false, partial: false, itemKeys: ['visit-wdo-blank'] });
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(retire).toHaveBeenCalledWith(WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY);
    expect(retire).not.toHaveBeenCalledWith(WDO_ONETIME_COVERAGE_OPS_KEY);
    expect(dbh._whereCalls.some((c) => c[0] === 's.created_at' && c[1] === '>=')).toBe(false);
    // The 1-hour card-request grace period applies only to priced visits, never blank-price WDOs.
    expect(dbh._topWhereCalls.some((c) => c[0] === 's.created_at')).toBe(false);
    expect(dbh._whereCalls.some((c) => c[0] === 's.created_at' && c[1] === '<=')).toBe(true);
    expect(dbh._whereCalls.some((c) => c[0] === 'svc.billing_type' && c[1] === 'one_time')).toBe(true);
    expect(dbh._whereCalls.some((c) => c[0] === 'svc.base_price' && c[1] === '>' && c[2] === 0)).toBe(true);
    // Card-coverage exclusions (like s.card_link_sent_at) must stay inside the priced branch, not top-level (so blank-price WDOs still surface).
    expect(dbh._topWhereNullCols).not.toContain('s.card_link_sent_at');
    // Stale card_link_sent_at claims (>10m old) without a sent/satisfied request must NOT hide uncovered visits, while fresh/parked claims stay excluded.
    expect(dbh._whereCalls.some((c) => c[0] === 's.card_link_sent_at' && c[1] === '<')).toBe(true);
    expect(dbh._whereNotExistsSql.some((s) => s.startsWith('where:v3.card_link_sent_at:>='))).toBe(true);
    // Closed/past/unpriced sibling links, unsent/released/revoked-satisfied requests, and reassigned-customer rows must not suppress coverage findings.
    expect(dbh._whereNotExistsSql).toContain('raw:r.customer_id = s.customer_id');
    expect(dbh._whereNotExistsSql).toContain('where:r.status:pending');
    expect(dbh._whereNotExistsSql).toContain('raw:r2.customer_id = s.customer_id');
    expect(dbh._whereNotExistsSql).toContain('where:r2.status:pending');
    expect(dbh._whereNotExistsSql).toContain('in:v2.status:pending,confirmed');
    expect(dbh._whereNotExistsSql).toContain('where:v2.scheduled_date:>=:2026-12-10');
    expect(dbh._whereNotExistsSql).toContain('where:v2.estimated_price:>:0');
    expect(dbh._whereNotExistsSql).toContain('in:v3.status:pending,confirmed');
    expect(dbh._whereNotExistsSql).toContain('raw:s.card_link_sent_at IS NOT NULL');
    expect(dbh._whereNotExistsSql).toContain('notNull:v2.card_link_sent_at');
    expect(dbh._whereNotExistsSql).toContain('notNull:r.sent_at');
    expect(dbh._whereNotExistsSql).toContain('notNull:r2.sent_at');
    // Explicit recurring_pattern='one_time' markers must stay eligible (not treated as recurring).
    expect(dbh._topWhereNullCols).not.toContain('s.recurring_pattern');
    expect(dbh._whereRawCalls.some((c) => String(c[0]).includes("COALESCE(s.recurring_pattern, '') IN ('', 'one_time')"))).toBe(true);
    expect(dbh._whereNotExistsSql.some((s) => s.includes("COALESCE(rec.recurring_pattern, '') NOT IN ('', 'one_time')"))).toBe(true);
    const wdoRaw = dbh._whereRawCalls.find((c) => String(c[0]).includes('~* ?') && Array.isArray(c[1]) && c[1][0] === WDO_LABEL_SQL_REGEX);
    expect(wdoRaw).toBeTruthy();
    expect(WDO_LABEL_SQL_REGEX).not.toContain('\\b');
  });

  test('throws when in-app ops digest gates are disabled and findings exist (surfaces job-health failure without emailing)', async () => {
    process.env.GATE_OPS_DIGESTS_IN_APP = 'false';
    process.env.GATE_AGENT_ACTIVITY = 'true';
    const blankWdo = {
      id: 'visit-wdo-undelivered',
      customer_id: 'cust-u',
      scheduled_date: '2026-12-10',
      service_type: 'WDO Inspection Service',
      estimated_price: null,
      booking_source: 'portal',
      call_sms_cleared_at: null,
      customer_phone: '+19415550101',
    };
    await expect(runWdoOneTimeCardCoverageCheck(makeCheckDb([blankWdo]), {
      now: new Date('2026-12-10T13:17:00Z'),
      apptTimeLookup: async () => new Date('2026-12-10T18:00:00Z'),
    })).rejects.toThrow(/in-app ops digest disabled/);
  });

  test('mixed findings + lookup failure writes non-overwriting partial digest and throws scan-incomplete without retiring standing alert', async () => {
    const deliver = jest.fn(async () => ({ ok: true, channel: 'in_app' }));
    const retire = jest.fn(async () => 1);
    const blankWdo = {
      id: 'visit-wdo-ok',
      customer_id: 'cust-a',
      scheduled_date: '2026-12-10',
      service_type: 'WDO Inspection Service',
      estimated_price: null,
      booking_source: 'portal',
      call_sms_cleared_at: null,
      customer_phone: '+19415550101',
    };
    const erroredVisit = { ...blankWdo, id: 'visit-wdo-err', customer_id: 'cust-b' };
    await expect(runWdoOneTimeCardCoverageCheck(makeCheckDb([blankWdo, erroredVisit]), {
      now: new Date('2026-12-10T13:17:00Z'),
      deliver,
      retire,
      apptTimeLookup: async (id) => (id === 'visit-wdo-ok' ? new Date('2026-12-10T18:00:00Z') : null),
    })).rejects.toThrow(/scan incomplete/);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      key: WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY,
    }));
    expect(deliver.mock.calls[0][0].dedupeKey).toBeUndefined();
    expect(deliver.mock.calls[0][0].refreshOnDedupe).toBeUndefined();
    expect(retire).not.toHaveBeenCalled();
  });

  test('lookup failures (apptTime throw, null apptTime, saved-card error, autopay error, or truncated scan) preserve standing alert, throw scan-incomplete, and NEVER call retireIfClean', async () => {
    const retire = jest.fn(async () => 1);
    const visit = {
      id: 'visit-err-1',
      customer_id: 'cust-1',
      scheduled_date: '2026-12-10',
      service_type: 'One-Time Pest Control Service',
      estimated_price: '250.00',
      booking_source: 'portal',
      call_sms_cleared_at: null,
      customer_phone: '+19415550101',
    };
    await expect(runWdoOneTimeCardCoverageCheck(makeCheckDb([visit]), {
      now: new Date('2026-12-10T13:17:00Z'),
      retire,
      apptTimeLookup: async () => { throw new Error('db timeout'); },
    })).rejects.toThrow(/scan incomplete \(1 lookup error/);
    expect(retire).not.toHaveBeenCalled();

    await expect(runWdoOneTimeCardCoverageCheck(makeCheckDb([visit]), {
      now: new Date('2026-12-10T13:17:00Z'),
      retire,
      apptTimeLookup: async () => null,
    })).rejects.toThrow(/scan incomplete \(1 lookup error/);
    expect(retire).not.toHaveBeenCalled();

    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockRejectedValueOnce(new Error('stripe down'));
    await expect(runWdoOneTimeCardCoverageCheck(makeCheckDb([visit]), {
      now: new Date('2026-12-10T13:17:00Z'),
      retire,
      apptTimeLookup: async () => new Date('2026-12-10T18:00:00Z'),
    })).rejects.toThrow(/scan incomplete \(1 lookup error/);
    expect(retire).not.toHaveBeenCalled();

    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValueOnce(null);
    jest.spyOn(disclaimedNumberHolds, 'disclaimedNumberHeld').mockResolvedValueOnce(false);
    jest.spyOn(payerService, 'resolveForInvoice').mockResolvedValueOnce({ payerId: null });
    jest.spyOn(billingPartyGuard, 'checkOpenUnresolvedBillingPartyHold').mockResolvedValueOnce(null);
    jest.spyOn(autopayEligibility, 'customerOnAutopay').mockRejectedValueOnce(new Error('autopay db down'));
    const dbAutopayErr = makeCheckDb([visit]);
    dbAutopayErr.mockImplementation((table) => {
      if (table === 'triage_items as t') return { join() { return this; }, where() { return this; }, whereIn() { return this; }, first() { return Promise.resolve(null); } };
      if (table === 'estimate_card_holds') return { where() { return this; }, orderByRaw() { return this; }, first() { return Promise.resolve(null); } };
      if (table === 'customers') return { where() { return this; }, first() { return Promise.resolve({ id: 'cust-1', autopay_enabled: true }); } };
      return dbAutopayErr._baseChain;
    });
    await expect(runWdoOneTimeCardCoverageCheck(dbAutopayErr, {
      now: new Date('2026-12-10T13:17:00Z'),
      retire,
      apptTimeLookup: async () => new Date('2026-12-10T18:00:00Z'),
    })).rejects.toThrow(/scan incomplete \(1 lookup error/);
    expect(retire).not.toHaveBeenCalled();

    const overflowRows = Array.from({ length: QUERY_LIMIT + 1 }, (_, i) => ({ ...visit, id: `visit-over-${i}` }));
    await expect(runWdoOneTimeCardCoverageCheck(makeCheckDb(overflowRows), {
      now: new Date('2026-12-10T13:17:00Z'),
      retire,
      apptTimeLookup: async () => new Date('2026-12-15T18:00:00Z'),
    })).rejects.toThrow(/truncated=true/);
    expect(retire).not.toHaveBeenCalled();
  });

  test('newest parked estimate_card_hold is NOT masked by an older unparked hold (matches heldCardForScheduledService ordering)', async () => {
    const deliver = jest.fn(async () => ({ ok: true, channel: 'in_app' }));
    const retire = jest.fn(async () => 0);
    jest.spyOn(paymentConsents, 'findConsentedChargeableCard').mockResolvedValueOnce(null);
    jest.spyOn(disclaimedNumberHolds, 'disclaimedNumberHeld').mockResolvedValueOnce(false);
    jest.spyOn(payerService, 'resolveForInvoice').mockResolvedValueOnce({ payerId: null });
    jest.spyOn(billingPartyGuard, 'checkOpenUnresolvedBillingPartyHold').mockResolvedValueOnce(null);
    jest.spyOn(autopayEligibility, 'customerOnAutopay').mockResolvedValueOnce(false);
    const visit = {
      id: 'visit-parked-hold',
      customer_id: 'cust-hold',
      scheduled_date: '2026-12-10',
      service_type: 'One-Time Pest Control Service',
      estimated_price: '250.00',
      booking_source: 'portal',
      call_sms_cleared_at: null,
      customer_phone: '+19415550101',
    };
    let holdOrderSql = null;
    const dbHold = makeCheckDb([visit]);
    dbHold.mockImplementation((table) => {
      if (table === 'triage_items as t') return { join() { return this; }, where() { return this; }, whereIn() { return this; }, first() { return Promise.resolve(null); } };
      if (table === 'estimate_card_holds') {
        return {
          where() { return this; },
          orderByRaw(sql) { holdOrderSql = sql; return this; },
          first() { return Promise.resolve({ customer_id: 'cust-hold', parked_at: '2026-12-10T10:00:00Z' }); },
        };
      }
      if (table === 'customers') return { where() { return this; }, first() { return Promise.resolve({ id: 'cust-hold', autopay_enabled: false }); } };
      return dbHold._baseChain;
    });
    const res = await runWdoOneTimeCardCoverageCheck(dbHold, {
      now: new Date('2026-12-10T13:17:00Z'),
      deliver,
      retire,
      apptTimeLookup: async () => new Date('2026-12-10T18:00:00Z'),
    });
    expect(holdOrderSql).toBe('held_at DESC NULLS LAST, created_at DESC');
    expect(res).toMatchObject({ total: 1, uncoveredPriced: 1, itemKeys: ['visit-parked-hold'] });
  });

  test('retires cleanly and sends zero digests when zero uncovered visits and zero lookup errors occur', async () => {
    const deliver = jest.fn(async () => ({ ok: true, channel: 'in_app' }));
    const retire = jest.fn(async () => 1);
    const res = await runWdoOneTimeCardCoverageCheck(makeCheckDb([]), {
      now: new Date('2026-12-15T13:17:00Z'),
      deliver,
      retire,
      apptTimeLookup: async () => new Date('2026-12-15T18:00:00Z'),
    });
    expect(res).toEqual({ total: 0, blankPrice: 0, uncoveredPriced: 0, lookupErrors: 0, truncated: false, retired: true });
    expect(retire).toHaveBeenCalledWith(WDO_ONETIME_COVERAGE_OPS_KEY);
    expect(retire).toHaveBeenCalledWith(WDO_ONETIME_COVERAGE_PARTIAL_OPS_KEY);
    expect(deliver).not.toHaveBeenCalled();
  });

  test('WDO_LABEL_SQL_REGEX matches whole-word/key WDO labels and rejects unrelated words', () => {
    const re = new RegExp(WDO_LABEL_SQL_REGEX, 'i');
    for (const label of ['WDO Inspection Service', 'wdo_inspection', 'WDO', 'Pre-Closing WDO-Report']) {
      expect(re.test(label)).toBe(true);
    }
    for (const label of ['Window Cleaning', 'Shadow Service', 'Pest Control Service', '']) {
      expect(re.test(label)).toBe(false);
    }
  });

  const pgDescribe = process.env.DATABASE_URL ? describe : describe.skip;
  pgDescribe('PostgreSQL real ~* predicate agreement for WDO_LABEL_SQL_REGEX', () => {
    let pgKnex;
    beforeAll(() => {
      pgKnex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 1 } });
    });
    afterAll(async () => { await pgKnex.destroy(); });
    test.each([
      ['WDO Inspection Service', true],
      ['wdo_inspection', true],
      ['WDO', true],
      ['Pre-Closing WDO-Report', true],
      ['Window Cleaning', false],
      ['Shadow Service', false],
      ['', false],
    ])('Postgres ~* evaluates %j as %s', async (label, expected) => {
      const row = await pgKnex.raw('SELECT ? ~* ? AS matched', [label, WDO_LABEL_SQL_REGEX]);
      expect(row.rows[0].matched).toBe(expected);
    });
  });
});
