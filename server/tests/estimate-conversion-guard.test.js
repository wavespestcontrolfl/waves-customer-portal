/**
 * Conversion guard for estimate follow-ups.
 *
 * Pins the contract that stops the follow-up cron from nagging customers who
 * already converted out-of-band (paid an invoice, booked an appointment after
 * the estimate, or reached active_customer) while the estimate row still says
 * sent/viewed — booking/invoicing/completion never write estimate status, so
 * status alone is not a conversion signal. Also pins the daily archive sweep's
 * first-conversion semantics: pre-conversion estimates get archived_at, but an
 * upsell estimate sent to an already-converted customer is left alone.
 */

jest.mock('../models/db', () => {
  const mockDb = jest.fn();
  mockDb.raw = jest.fn((expr) => expr);
  mockDb.fn = { now: jest.fn(() => 'NOW()') };
  return mockDb;
});
jest.mock('../config/feature-gates', () => ({
  // Every gate on — except the pricing-authority send gate (#3750), whose
  // verdict these unstamped fixtures don't model.
  isEnabled: jest.fn((key) => key !== 'sendRequiresServerPricing'),
}));
jest.mock('../services/messaging/send-customer-message', () => ({
  sendCustomerMessage: jest.fn(async () => ({ sent: true })),
}));
jest.mock('../services/email-template-library', () => ({
  sendTemplate: jest.fn(),
}));
jest.mock('../services/short-url', () => ({
  shortenOrPassthrough: jest.fn(async (url) => url),
}));
jest.mock('../routes/admin-sms-templates', () => ({
  getTemplate: jest.fn(async () => 'Hello there! url'),
}));
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));
jest.mock('../services/estimate-service-lines', () => ({
  inferEstimateServiceInterest: jest.fn(() => ''),
}));

const db = require('../models/db');
const logger = require('../services/logger');
const {
  customerConvertedSince,
  archiveConvertedOpenEstimates,
  reclaimExpiredConvertedEstimates,
  BOOKED_WON_WINDOW_DAYS,
  excludePendingFirstBookings,
  NON_LIVE_APPOINTMENT_STATUSES,
} = require('../services/estimate-conversion-guard');
const { _private } = require('../services/estimate-follow-up');

// Chainable knex-builder stub. Chain methods return the builder; closures
// passed to where/orWhere run against the same builder, closures passed to
// whereExists/whereNotExists run bound to a fresh sub-builder (mirroring
// knex). Awaiting resolves by mode: first → cfg.first, update+returning →
// cfg.returning, update → cfg.update, else cfg.rows.
function makeBuilder(table, cfg = {}, calls = []) {
  const b = { _table: table, _mode: 'rows' };
  const record = (m) => (...args) => {
    calls.push({ table, m, args });
    return b;
  };
  for (const m of [
    'whereIn', 'whereNotIn', 'whereNull', 'whereNotNull',
    'whereRaw', 'select', 'from', 'groupBy', 'max', 'as', 'join', 'andWhere',
    'orWhereNull', 'orWhereIn', 'orWhereNotIn', 'orWhereRaw', 'orWhereNotNull', 'min', 'leftJoin',
  ]) {
    b[m] = jest.fn(record(m));
  }
  for (const m of ['where', 'orWhere', 'whereNot']) {
    b[m] = jest.fn((...args) => {
      calls.push({ table, m, args });
      if (typeof args[0] === 'function') args[0].call(b, b);
      return b;
    });
  }
  for (const m of ['whereExists', 'orWhereExists', 'whereNotExists']) {
    b[m] = jest.fn((fn) => {
      calls.push({ table, m });
      if (typeof fn === 'function') fn.call(makeBuilder(`${table}:sub`, {}, calls));
      return b;
    });
  }
  // knex .modify(fn, ...args) → fn(builder, ...args), returns the builder.
  b.modify = jest.fn((fn, ...args) => {
    calls.push({ table, m: 'modify' });
    if (typeof fn === 'function') fn(b, ...args);
    return b;
  });
  b.first = jest.fn((...args) => {
    calls.push({ table, m: 'first', args });
    b._mode = 'first';
    return b;
  });
  b.update = jest.fn((payload) => {
    calls.push({ table, m: 'update', args: [payload] });
    b._mode = 'update';
    return b;
  });
  b.returning = jest.fn((...args) => {
    calls.push({ table, m: 'returning', args });
    b._mode = 'returning';
    return b;
  });
  b.then = (resolve, reject) => {
    const value =
      b._mode === 'first' ? cfg.first
        : b._mode === 'returning' ? (cfg.returning ?? [])
          : b._mode === 'update' ? (cfg.update ?? 0)
            : (cfg.rows ?? []);
    if (cfg.throws) return Promise.reject(cfg.throws).then(resolve, reject);
    return Promise.resolve(
      typeof value === 'function' ? value() : value,
    ).then(resolve, reject);
  };
  return b;
}

// Routes db('<table>') to a per-table cfg; records every chained call.
function wireDb(resolvers, calls = []) {
  db.mockReset();
  db.raw = jest.fn((expr) => expr);
  db.fn = { now: jest.fn(() => 'NOW()') };
  db.mockImplementation((table) => makeBuilder(table, resolvers[table] || {}, calls));
  return calls;
}

const BASE_EST = {
  id: 'est-1',
  status: 'viewed',
  customer_id: 'cust-1',
  customer_phone: '+15550001111',
  created_at: '2026-06-25T20:11:06.024Z',
  viewed_at: '2026-06-25T20:11:10.984Z',
};

// Fixed clock so date-window assertions are deterministic.
const BUSINESS_HOURS = new Date('2026-07-01T14:00:00-04:00');

beforeEach(() => {
  jest.clearAllMocks();
});

describe('customerConvertedSince', () => {
  test('no customer_id → not converted, no queries', async () => {
    wireDb({});
    const res = await customerConvertedSince({ id: 'x', customer_id: null });
    expect(res).toEqual({ converted: false });
    expect(db).not.toHaveBeenCalled();
  });

  test('paid invoice on/after estimate creation → paid-invoice', async () => {
    const calls = wireDb({ invoices: { first: { id: 'inv-1' } } });
    const res = await customerConvertedSince(BASE_EST);
    expect(res).toEqual({ converted: true, reason: 'paid-invoice' });
    // Time-bounded to the estimate's own lifetime, not any historic payment —
    // EXCEPT a status-paid row with null paid_at, which is a valid collected
    // invoice of unknown pay time and must fail toward suppression.
    const bound = calls.find(
      (c) => c.table === 'invoices' && c.m === 'orWhere' && c.args[0] === 'paid_at',
    );
    expect(bound).toBeTruthy();
    expect(bound.args[1]).toBe('>=');
    expect(bound.args[2]).toEqual(new Date(BASE_EST.created_at));
    const nullPaidAt = calls.find(
      (c) => c.table === 'invoices' && c.m === 'whereNull' && c.args[0] === 'paid_at',
    );
    expect(nullPaidAt).toBeTruthy();
  });

  test('no invoice, live appointment created after estimate → appointment-booked', async () => {
    const calls = wireDb({
      invoices: { first: null },
      scheduled_services: { first: { id: 'svc-1' } },
    });
    const res = await customerConvertedSince(BASE_EST);
    expect(res).toEqual({ converted: true, reason: 'appointment-booked' });
    // Non-live rows never count as conversion — not just cancelled: a
    // rescheduled phantom, a skipped or no-show visit leaves no live
    // booking behind, so none of them may suppress follow-ups.
    const notLive = calls.find(
      (c) => c.table === 'scheduled_services' && c.m === 'whereNotIn',
    );
    expect(notLive.args).toEqual(['status', NON_LIVE_APPOINTMENT_STATUSES]);
    expect(NON_LIVE_APPOINTMENT_STATUSES).toEqual([
      'cancelled',
      'rescheduled',
      'skipped',
      'no_show',
    ]);
  });

  // The canonical real-customer set (customer-stages.js) — not just
  // active_customer; admin/intelligence-bar flows park customers at won.
  test.each(['active_customer', 'won', 'at_risk'])(
    'no invoice/appointment, %s stage → customer-stage',
    async (stage) => {
      wireDb({
        invoices: { first: null },
        scheduled_services: { first: null },
        customers: { first: { pipeline_stage: stage } },
      });
      const res = await customerConvertedSince(BASE_EST);
      expect(res).toEqual({
        converted: true,
        reason: `customer-stage:${stage}`,
      });
    },
  );

  test('no conversion signal anywhere → not converted', async () => {
    wireDb({
      invoices: { first: null },
      scheduled_services: { first: null },
      customers: { first: { pipeline_stage: 'estimate_sent' } },
    });
    const res = await customerConvertedSince(BASE_EST);
    expect(res).toEqual({ converted: false });
  });

  test('lookup error fails CLOSED (skip the send, no flag burn)', async () => {
    wireDb({ invoices: { throws: new Error('boom') } });
    const res = await customerConvertedSince(BASE_EST);
    expect(res).toEqual({ converted: true, reason: 'guard-error' });
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('safetyGate integration (real guard, mocked db)', () => {
  test('converted customer skips with customer-converted reason', async () => {
    wireDb({ invoices: { first: { id: 'inv-1' } } });
    const gate = await _private.safetyGate(
      { ...BASE_EST, viewed_at: '2026-06-25T20:11:10.984Z' },
      BUSINESS_HOURS,
    );
    expect(gate).toEqual({
      skip: true,
      reason: 'customer-converted:paid-invoice',
    });
  });

  test('unconverted customer still passes the gate', async () => {
    wireDb({
      invoices: { first: null },
      scheduled_services: { first: null },
      customers: { first: { pipeline_stage: 'estimate_sent' } },
      messages: { first: null }, // reply-pause lookup: no recent inbound SMS
    });
    const gate = await _private.safetyGate(BASE_EST, BUSINESS_HOURS);
    expect(gate).toEqual({ skip: false });
  });

  test('terminal status still wins before the conversion lookup', async () => {
    wireDb({});
    const gate = await _private.safetyGate(
      { ...BASE_EST, status: 'accepted' },
      BUSINESS_HOURS,
    );
    expect(gate).toEqual({ skip: true, reason: 'terminal-status:accepted' });
    expect(db).not.toHaveBeenCalled();
  });
});

describe('archiveConvertedOpenEstimates', () => {
  test('archives open estimates and reports what it touched', async () => {
    const calls = wireDb({
      estimates: {
        returning: [
          { id: 'est-1', customer_name: 'Monty Manuel', status: 'viewed' },
          { id: 'est-2', customer_name: 'Anna Gomez', status: 'viewed' },
        ],
      },
    });
    const res = await archiveConvertedOpenEstimates();
    expect(res.archived).toBe(2);
    expect(res.rows.map((r) => r.id)).toEqual(['est-1', 'est-2']);

    // Scope: only live sent/viewed, un-archived, customer-linked rows.
    expect(calls.find((c) => c.m === 'whereIn').args).toEqual([
      'status',
      ['sent', 'viewed'],
    ]);
    expect(
      calls.find((c) => c.table === 'estimates' && c.m === 'whereNull').args,
    ).toEqual(['archived_at']);
    expect(
      calls.find((c) => c.table === 'estimates' && c.m === 'whereNotNull').args,
    ).toEqual(['customer_id']);

    // Stamp is archive + disposition only — status is never rewritten
    // (no implicit accept; acceptance has money side-effects). The
    // disposition marks the row converted_other_path so win/loss analytics
    // never counts this customer's WIN as an estimate loss (estimator
    // audit 2026-08-29); COALESCE keeps any staff-stamped value.
    const update = calls.find((c) => c.m === 'update');
    expect(Object.keys(update.args[0]).sort()).toEqual([
      'archived_at',
      'disposition',
      'disposition_at',
      'disposition_source',
      'updated_at',
    ]);
    expect(update.args[0].status).toBeUndefined();
    expect(String(update.args[0].disposition.__raw ?? update.args[0].disposition)).toContain("COALESCE(disposition, 'converted_other_path')");

    // First-conversion semantics: one has-signal OR-pair (paid invoice /
    // completed visit), and a none-before NOT EXISTS per EVIDENCE source —
    // invoices, pre-estimate bookings, completed visits, service_records,
    // and the customer row itself — applied to every row (a pre-estimate
    // signal of ANY kind disqualifies — judging sources independently would
    // archive live upsell estimates). The sixth NOT EXISTS is the
    // received-deposit money guard. A seventh sits INSIDE the completed-visit
    // signal: a closeout that performed nothing (customer_declined etc.) is not a sale.
    expect(calls.filter((c) => c.m === 'whereExists')).toHaveLength(1);
    expect(calls.filter((c) => c.m === 'orWhereExists')).toHaveLength(1);
    expect(calls.filter((c) => c.m === 'whereNotExists')).toHaveLength(7);

    // A booking CREATED before the estimate (live or since completed)
    // disqualifies even before its completion/payment evidence lands —
    // nothing completes before it's created, so the completed-visit guard
    // alone would archive a live upsell sent to an already-booked customer
    // once their first visit completes. Dead bookings never disqualify.
    expect(
      calls.find(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes(
            'scheduled_services.created_at < estimates.created_at',
          ),
      ),
    ).toBeTruthy();
    const bookedBeforeStatusGate = calls.find(
      (c) =>
        c.m === 'whereNotIn' && c.args?.[0] === 'scheduled_services.status',
    );
    expect(bookedBeforeStatusGate).toBeTruthy();
    expect(bookedBeforeStatusGate.args[1]).toEqual(
      NON_LIVE_APPOINTMENT_STATUSES,
    );

    // Eligibility must NOT gate on completed_at: legacy completed visits
    // (pre-20260422000009) carry a NULL completed_at, and requiring it here
    // would leave a legacy-only customer permanently ineligible — their
    // converted estimate would fall through to expiration instead of
    // archiving. The none-before branch times those rows via scheduled_date.
    expect(
      calls.find(
        (c) =>
          c.m === 'whereNotNull' &&
          c.args?.[0] === 'scheduled_services.completed_at',
      ),
    ).toBeUndefined();

    // A completed Waves Assessment is a free consultation, not a sale (owner
    // ruling 2026-09-08): the completed-visit signal left-joins services and
    // applies the assessment SQL twin (catalog identity wins, NULL-safe for
    // legacy rows with no service_id). The paid-invoice signal is untouched.
    const completedVisitFrom = calls.findIndex(
      (c) => c.m === 'from' && c.args?.[0] === 'scheduled_services',
    );
    const servicesJoin = calls.findIndex(
      (c) =>
        c.m === 'leftJoin' &&
        c.args[0] === 'services' &&
        c.args[1] === 'services.id' &&
        c.args[2] === 'scheduled_services.service_id',
    );
    const assessmentExclusion = calls.findIndex(
      (c) =>
        c.m === 'whereRaw' &&
        typeof c.args?.[0] === 'string' &&
        c.args[0].includes('NOT (CASE WHEN ?? IS NOT NULL') &&
        c.args[1].includes('scheduled_services.service_type') &&
        c.args[1].includes('services.service_key') &&
        c.args[1].includes('lawn_inspection') &&
        c.args[1].includes('waves assessment'),
    );
    expect(completedVisitFrom).toBeGreaterThanOrEqual(0);
    expect(servicesJoin).toBeGreaterThan(completedVisitFrom);
    expect(assessmentExclusion).toBeGreaterThan(servicesJoin);
    // PR D (owner ruling 2026-12-21): a free Waves Assessment is NEVER
    // conversion evidence in any branch — completed-visit signal, both
    // scheduled_services before-guards, and the service_records before-guard
    // (joined through sr_booking -> sr_service) all exclude assessments.
    expect(calls.filter((c) => c.m === 'leftJoin')).toHaveLength(5);
    expect(
      calls.filter(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes('NOT (CASE WHEN ?? IS NOT NULL'),
      ),
    ).toHaveLength(4);
    // Paid-invoice signal still archives on its own.
    const paidInvoiceSignal = calls.findIndex(
      (c) =>
        c.m === 'where' &&
        c.args?.[0] === 'invoices.status' &&
        c.args?.[1] === 'paid',
    );
    const invoiceFrom = calls.findIndex(
      (c) => c.m === 'from' && c.args?.[0] === 'invoices',
    );
    expect(invoiceFrom).toBeGreaterThanOrEqual(0);
    expect(paidInvoiceSignal).toBeGreaterThan(invoiceFrom);
    expect(paidInvoiceSignal).toBeLessThan(completedVisitFrom);

    // Money guard: a received (unconsumed) acceptance deposit blocks the
    // archive — archived rows never expire, and the terminal-deposit refund
    // sweep only scans declined/expired estimates, so archiving would strand
    // the customer's deposit forever.
    const depositGuard = calls.find(
      (c) =>
        c.table === 'estimates:sub' &&
        c.m === 'where' &&
        c.args[0] === 'estimate_deposits.status' &&
        c.args[1] === 'received',
    );
    expect(depositGuard).toBeTruthy();

    // A null-paid_at paid invoice reads as paid at its creation time in the
    // none-before branch, so an ambiguous pre-estimate invoice counts as
    // predating and the estimate is KEPT (fail toward keeping upsells).
    const coalesceBound = calls.find(
      (c) =>
        c.m === 'whereRaw' &&
        typeof c.args?.[0] === 'string' &&
        c.args[0].includes('LEAST(invoices.created_at, COALESCE(invoices.paid_at, invoices.created_at))'),
    );
    expect(coalesceBound).toBeTruthy();

    // A legacy completed visit (pre-tracking-columns, null completed_at,
    // status='completed') reads as completed on its scheduled_date in the
    // none-before branch, so it still disqualifies the customer and a live
    // upsell estimate is KEPT (midnight understates the real completion
    // time — fails toward predating, toward keeping).
    const legacyCompletedFallback = calls.find(
      (c) =>
        c.m === 'whereRaw' &&
        typeof c.args?.[0] === 'string' &&
        c.args[0].includes(
          "COALESCE(scheduled_services.completed_at, scheduled_services.scheduled_date::timestamp AT TIME ZONE 'America/New_York')",
        ),
    );
    expect(legacyCompletedFallback).toBeTruthy();

    // Imported/legacy history disqualifies too: a completed service_records
    // row, or an established real-customer row (CUSTOMER_STAGES stage with a
    // member_since predating the estimate) — such customers may carry NO
    // scheduled_services or invoice rows at all, and archiving their live
    // upsell estimate on a later payment would be wrong.
    expect(
      calls.find(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes(
            "service_records.service_date::timestamp AT TIME ZONE 'America/New_York' < estimates.created_at",
          ),
      ),
    ).toBeTruthy();
    // member_since is an ET DATE stamped at booking time — it must compare
    // as a strictly-earlier ET calendar day, NOT a midnight timestamptz
    // cast, or a same-day post-estimate conversion would read as
    // pre-estimate and defeat the sweep + first-booking expiration hold.
    expect(
      calls.find(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes(
            "COALESCE(customers.member_since, (customers.created_at AT TIME ZONE 'America/New_York')::date) < (estimates.created_at AT TIME ZONE 'America/New_York')::date",
          ),
      ),
    ).toBeTruthy();
    const stageGate = calls.find(
      (c) => c.m === 'whereIn' && c.args?.[0] === 'customers.pipeline_stage',
    );
    expect(stageGate).toBeTruthy();
    expect(stageGate.args[1]).toEqual(['active_customer', 'won', 'at_risk']);

    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('Archived 2'),
    );
  });

  test('quiet run logs nothing-to-archive', async () => {
    wireDb({ estimates: { returning: [] } });
    const res = await archiveConvertedOpenEstimates();
    expect(res.archived).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(
      expect.stringContaining('nothing to archive'),
    );
  });
});

describe('reclaimExpiredConvertedEstimates', () => {
  test('stamps the disposition only, scoped to expired un-archived rows, inside the 90-day window', async () => {
    const calls = wireDb({ estimates: { returning: [{ id: 'est-9' }] } });
    const res = await reclaimExpiredConvertedEstimates();
    expect(res).toEqual({ reclaimed: 1, rows: [{ id: 'est-9' }] });
    expect(BOOKED_WON_WINDOW_DAYS).toBe(90);

    const est = (m) => calls.filter((c) => c.table === 'estimates' && c.m === m);
    expect(est('where').find((c) => c.args[0] === 'status').args).toEqual(['status', 'expired']);
    expect(est('whereNull').map((c) => c.args[0])).toEqual(
      expect.arrayContaining(['archived_at', 'disposition', 'disposition_source']),
    );
    expect(est('whereNotNull').map((c) => c.args[0])).toEqual(
      expect.arrayContaining(['customer_id']),
    );
    // No sent_at prerequisite: the delivery anchor (viewed-only rows too) must exist.
    expect(est('whereNotNull').map((c) => c.args[0])).not.toContain('sent_at');
    expect(calls.some((c) => c.m === 'whereRaw' && /LEAST\(.*\) IS NOT NULL$/s.test(c.args[0]))).toBe(true);
    // Only the system's own expiry classification may be replaced.
    expect(est('orWhereIn')[0].args).toEqual(['disposition', ['expired_viewed', 'expired_unviewed']]);
    expect(est('orWhere').find((c) => c.args[0] === 'disposition_source').args).toEqual(['disposition_source', 'system']);

    // A self-serve quote nobody delivered never qualifies (the shared guard).
    expect(est('orWhereNotIn')[0].args[0]).toBe('estimates.source');
    expect(est('orWhereRaw')[0].args[0]).toMatch(/IS NOT NULL/);

    // The shared signal helper carries the window on BOTH signal sources
    // (paid invoice, completed visit): from the DELIVERY instant (a self-serve
    // quote's firstDeliveredAt, else sent_at) to delivery + 90 days...
    const windowed = calls.filter((c) => c.m === 'whereRaw' && /make_interval/.test(c.args[0]));
    expect(windowed).toHaveLength(2);
    windowed.forEach((c) => {
      expect(c.args[0]).toMatch(/>= .*estimates\.sent_at.* AND .*<= .*estimates\.sent_at/s);
      expect(c.args[0]).toMatch(/firstDelivered|deliveryState,firstDeliveredAt/);
      expect(c.args[1]).toEqual([90]);
    });
    // ...and the FIRST signal is inside it: none strictly before delivery.
    const before = calls.filter(
      (c) => c.m === 'whereRaw' && !/make_interval/.test(c.args[0]) && /< \(CASE WHEN estimates\.source/.test(c.args[0]),
    );
    expect(before).toHaveLength(2);
    // The same none-before-created helper as the open sweep runs, plus the
    // two competing-estimate guards (accepted / already won elsewhere, and a
    // later delivery before the first signal).
    expect(calls.filter((c) => c.m === 'whereNotExists').length).toBeGreaterThanOrEqual(7);
    expect(calls.filter((c) => c.m === 'from' && c.args[0] === 'estimates as other')).toHaveLength(2);

    // Disposition columns ONLY: status, archived_at, expires_at and updated_at stay.
    const update = calls.find((c) => c.m === 'update');
    expect(Object.keys(update.args[0]).sort()).toEqual([
      'disposition', 'disposition_at', 'disposition_source',
    ]);
    expect(update.args[0]).toMatchObject({ disposition: 'converted_other_path', disposition_source: 'system' });
    // disposition_at is the customer's EARLIEST conversion signal (a subquery
    // over the same two sources), falling back to the run time; updated_at is now.
    expect(String(update.args[0].disposition_at)).toMatch(/^COALESCE\(\(\?\), \?\)$/);
    expect(calls.filter((c) => c.table === 'invoices' && c.m === 'select')).not.toHaveLength(0);
  });

  test('quiet run reclaims nothing and says so', async () => {
    wireDb({ estimates: { returning: [] } });
    const res = await reclaimExpiredConvertedEstimates();
    expect(res.reclaimed).toBe(0);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('nothing to reclaim'));
  });

  test('the open sweep stays un-windowed', async () => {
    const calls = wireDb({ estimates: { returning: [] } });
    await archiveConvertedOpenEstimates();
    expect(calls.filter((c) => c.m === 'whereRaw' && /make_interval/.test(String(c.args[0])))).toHaveLength(0);
  });
});

describe('excludePendingFirstBookings (expiration hold)', () => {
  test('holds only first-booking customers: pending visit after the estimate, no conversion signal before it', () => {
    const calls = wireDb({});
    excludePendingFirstBookings(db('estimates'));

    // One NOT EXISTS on the estimates query itself.
    expect(
      calls.filter((c) => c.table === 'estimates' && c.m === 'whereNotExists'),
    ).toHaveLength(1);

    // "Pending" = created on/after the estimate AND neither non-live nor
    // completed — a completed visit is the archive sweep's job (which runs
    // before expiration in the 6am chain), and a dead booking must lift the
    // hold so expiration resumes.
    const statusExcl = calls.find((c) => c.m === 'whereNotIn');
    expect(statusExcl.args).toEqual([
      'pending_visit.status',
      [...NON_LIVE_APPOINTMENT_STATUSES, 'completed'],
    ]);
    const createdBound = calls.find(
      (c) =>
        c.m === 'whereRaw' &&
        typeof c.args?.[0] === 'string' &&
        c.args[0].includes('pending_visit.created_at >= estimates.created_at'),
    );
    expect(createdBound).toBeTruthy();

    // Pending Waves Assessment does NOT hold expiration (PR D).
    const pendingAssessmentJoin = calls.find(
      (c) =>
        c.m === 'leftJoin' &&
        c.args[0] === 'services as pending_service' &&
        c.args[1] === 'pending_service.id' &&
        c.args[2] === 'pending_visit.service_id',
    );
    expect(pendingAssessmentJoin).toBeTruthy();

    // First-ever narrowing in lockstep with the archive sweep's none-before
    // guards (the shared whereNoConversionBeforeEstimate helper): a customer
    // already converted before the estimate — by invoice, visit, service
    // record, or established-customer row — is NOT held; their pending
    // visits are routine, and the hold would park a dead upsell estimate out
    // of expiration for as long as they stay on service.
    expect(
      calls.filter(
        (c) => c.table === 'estimates:sub' && c.m === 'whereNotExists',
      ),
    ).toHaveLength(5);
    expect(
      calls.find(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes('LEAST(invoices.created_at, COALESCE(invoices.paid_at, invoices.created_at))'),
      ),
    ).toBeTruthy();
    expect(
      calls.find(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes(
            "COALESCE(scheduled_services.completed_at, scheduled_services.scheduled_date::timestamp AT TIME ZONE 'America/New_York')",
          ),
      ),
    ).toBeTruthy();
    expect(
      calls.find(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes(
            "service_records.service_date::timestamp AT TIME ZONE 'America/New_York' < estimates.created_at",
          ),
      ),
    ).toBeTruthy();
    expect(
      calls.find(
        (c) =>
          c.m === 'whereRaw' &&
          typeof c.args?.[0] === 'string' &&
          c.args[0].includes(
            "COALESCE(customers.member_since, (customers.created_at AT TIME ZONE 'America/New_York')::date) < (estimates.created_at AT TIME ZONE 'America/New_York')::date",
          ),
      ),
    ).toBeTruthy();
  });
});

describe('claimStage', () => {
  test('re-checks archived_at at claim time (archive landing between the candidate read and the claim blocks the send)', async () => {
    const calls = wireDb({ estimates: { update: 0 } });
    const won = await _private.claimStage('est-1', 'followup_viewed_sent');
    expect(won).toBe(false);
    const archGuard = calls.find(
      (c) =>
        c.table === 'estimates' &&
        c.m === 'whereNull' &&
        c.args[0] === 'archived_at',
    );
    expect(archGuard).toBeTruthy();
  });

  test('winning claim returns true on exactly one affected row', async () => {
    wireDb({ estimates: { update: 1 } });
    await expect(
      _private.claimStage('est-1', 'followup_viewed_sent'),
    ).resolves.toBe(true);
  });
});
