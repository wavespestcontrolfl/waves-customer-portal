jest.mock('../models/db', () => {
  const mockDb = jest.fn();
  mockDb.raw = jest.fn((sql) => ({ sql, rows: [] }));
  mockDb.schema = { hasTable: jest.fn().mockResolvedValue(false) };
  return mockDb;
});
// Who waits and why a bill was not sent are read from the records (open-work-postgres.test.js); here they are given.
const mockPeopleWaiting = jest.fn(async () => []);
const mockQuietCallers = jest.fn(async () => []);
jest.mock('../services/open-work', () => ({
  ...jest.requireActual('../services/open-work'), peopleWaiting: (...args) => mockPeopleWaiting(...args),
  draftBills: jest.fn(async (ids) => ids.map((id) => ({ name: id, next: 'check it and send it' }))),
}));
jest.mock('../services/lead-followup-queue', () => ({
  ...jest.requireActual('../services/lead-followup-queue'), loadQuietCallersBucket: (...args) => mockQuietCallers(...args),
}));
jest.mock('../services/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));
jest.mock('../services/mrr-breakdown', () => {
  const actual = jest.requireActual('../services/mrr-breakdown');
  return {
    listAtRiskMrrAccounts: jest.fn(),
    whereRecurringPlanCustomer: actual.whereRecurringPlanCustomer,
  };
});
jest.mock('../services/closeout-alerts', () => {
  const actual = jest.requireActual('../services/closeout-alerts');
  return { ...actual, loadCloseoutStatuses: jest.fn(async () => new Map()) };
});
jest.mock('../services/annual-prepay-renewals', () => ({
  getCardExpiryExemptions: jest.fn(async () => ({ customerIds: new Set(), chargeMethodIdsByCustomer: new Map() })),
}));

const mockBalances = jest.fn();
jest.mock('../services/intelligence-bar/dashboard-tools', () => ({
  executeDashboardTool: (name, input) => mockBalances(name, input),
}));

const db = require('../models/db');
const logger = require('../services/logger');
const { listAtRiskMrrAccounts } = require('../services/mrr-breakdown');
const { getCardExpiryExemptions } = require('../services/annual-prepay-renewals');
const exemptions = (customerIds = [], charged = []) => ({ customerIds: new Set(customerIds), chargeMethodIdsByCustomer: new Map(charged) });
const {
  computeDashboardAlerts,
  computeDashboardAlertsUncached,
} = require('../services/dashboard-alerts');

// Fake Knex: db(table) returns a fresh chainable builder that resolves to the
// primed result for that table. Every chain method records into `capture`
// (as {table, method, args}) so tests can assert query shape. Grouped
// where(function(){...}) callbacks run against the same builder. A result may
// be a function of the builder's own recorded calls — that's how the two
// different db('leads') generators (waiting vs unattributed) get distinct rows.
const CHAIN_METHODS = [
  'where', 'whereNull', 'whereNotNull', 'whereRaw', 'whereIn', 'whereNotIn', 'whereNotExists', 'from',
  'orWhereRaw', 'orWhereNull', 'orWhere', 'orWhereNot', 'orWhereIn', 'orWhereNotIn', 'leftJoin', 'join', 'joinRaw', 'select', 'count',
  'countDistinct', 'distinct', 'orderBy', 'modify', 'limit',
];

function primeDb(results) {
  const capture = [];
  db.mockImplementation((table) => {
    const t = String(table);
    const calls = [];
    const b = {};
    for (const m of CHAIN_METHODS) {
      b[m] = function chainMethod(...args) {
        calls.push({ table: t, method: m, args });
        capture.push({ table: t, method: m, args });
        // knex hands the builder to grouped where() and modify() callbacks
        // as both `this` and the first argument.
        if (typeof args[0] === 'function') args[0].call(b, b);
        return b;
      };
    }
    const resolve = async () => {
      const r = results[t] ?? (t === 'leads as l' ? [] : undefined);
      return typeof r === 'function' ? r(calls) : r;
    };
    b.first = (...args) => {
      calls.push({ table: t, method: 'first', args });
      return resolve();
    };
    b.then = (res, rej) => resolve().then(res, rej);
    return b;
  });
  return capture;
}

// Distinguish the db('leads') generators by their unique chain calls.
// (All apply the internal-lead whereNotIn, so key on each generator's own
// signature: unattributed filters whereNull('lead_source_id'), the builder
// warranty queue filters whereNotNull('builder_warranty_expires_on').)
const leadsResult = ({ waiting, unattributed, builderWarranty }) => (calls) => {
  if (calls.some((c) => c.method === 'whereNull' && c.args[0] === 'lead_source_id')) return unattributed;
  if (calls.some((c) => c.method === 'whereNotNull' && c.args[0] === 'leads.builder_warranty_expires_on')) {
    return builderWarranty;
  }
  return waiting;
};

// listAtRiskMrrAccounts-shaped account rows for the at_risk_mrr generator.
const atRiskAccount = (id, monthlyRate, causes = ['overdue']) => ({
  id, firstName: 'A', lastName: String(id), monthlyRate, causes,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.raw.mockImplementation((sql) => ({ sql, rows: [] }));
  db.schema.hasTable.mockResolvedValue(false);
  listAtRiskMrrAccounts.mockResolvedValue([]);
  mockPeopleWaiting.mockResolvedValue([]);
  mockQuietCallers.mockResolvedValue([]);
  getCardExpiryExemptions.mockResolvedValue(exemptions());
  primeDb({});
});

describe('Action Inbox generators', () => {
  test('failed-payments-today alert leaves out never-attempted collection-hold deferrals (B10)', async () => {
    const capture = primeDb({ payments: { count: '2' } });
    const { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((alert) => alert.id === 'payments_failed_today')).toMatchObject({ count: 2, severity: 'critical' });
    const holdExclusion = capture.filter((c) => c.table === 'payments' && c.method === 'whereRaw'
      && /deferred_reason/.test(c.args[0]) && c.args[1]?.[0] === 'collection_hold');
    expect(holdExclusion.length).toBeGreaterThanOrEqual(1);
    expect(holdExclusion[0].args[0]).toMatch(/^NOT \(/);
  });

  test('churn alert opens the directory scoped to high and critical risk', async () => {
    db.raw.mockImplementation((sql) => ({
      sql,
      rows: sql.includes('FROM customer_health_scores') ? [{ c: '3' }] : [],
    }));
    const { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((alert) => alert.id === 'churn_at_risk')).toMatchObject({
      count: 3,
      href: '/admin/customers?healthRisk=at_risk',
    });
  });

  test('leads_awaiting_contact: counts and names the people who wait, with every request of theirs as a member', async () => {
    mockPeopleWaiting.mockResolvedValue([
      { name: 'Pat Fixture', next: 'call or text them back', leads: [{ id: 'lead-c', phone: '9415550000' }] },
      { name: 'Sam Fixture', next: 'call or text them back', leads: [{ id: 'lead-b', phone: '9415551234' }, { id: 'lead-a', phone: '9415551234' }] },
    ]);
    const { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'leads_awaiting_contact')).toEqual({
      id: 'leads_awaiting_contact', kind: 'action', tier: 'urgent', severity: 'critical', count: 2,
      members: ['lead-a', 'lead-b', 'lead-c'], // sorted, so a dismissal check does not depend on the order
      label: '2 people waiting for a first answer', detail: 'Pat Fixture: call or text them back. Sam Fixture: call or text them back.',
      href: '/admin/pipeline?tab=dashboard',
    });
  });

  test('one person is in one count even when only a row left out of it links their phone to their email', async () => {
    mockPeopleWaiting.mockResolvedValue([{ name: 'Pat Fixture', next: 'call or text them back', leads: [{ id: 'lead-a', phone: '9415551234' }] }]);
    primeDb({ 'estimates as d': [{ id: 'draft-a', first_name: 'Pat', phone: '9415551234', email: 'pat@example.invalid' }] });
    mockQuietCallers.mockResolvedValue([{ leadId: 'lead-b', name: 'Pat', phone: '9415550002', email: 'pat@example.invalid' }]);
    const ids = (await computeDashboardAlertsUncached()).alerts.map((a) => a.id);
    expect(ids).toContain('leads_awaiting_contact');
    expect(ids).not.toContain('estimate_drafts_unsent');
    expect(ids).not.toContain('quiet_callers');
  });

  test('two waiting requests that only a draft links are one person, and both stay members', async () => {
    mockPeopleWaiting.mockResolvedValue([
      { name: 'Pat Fixture', next: 'call or text them back', leads: [{ id: 'lead-a', phone: '9415551234' }] },
      { name: 'P Fixture', next: 'call or text them back', leads: [{ id: 'lead-b', email: 'pat@example.invalid' }] },
    ]);
    primeDb({ 'estimates as d': [{ id: 'draft-a', first_name: 'Pat', phone: '9415551234', email: 'pat@example.invalid' }] });
    const { alerts } = await computeDashboardAlertsUncached();
    const waiting = alerts.find((a) => a.id === 'leads_awaiting_contact');
    expect(waiting.count).toBe(1);
    expect(waiting.label).toBe('1 person waiting for a first answer');
    expect(waiting.members).toHaveLength(2);
    expect(alerts.map((a) => a.id)).not.toContain('estimate_drafts_unsent');
  });

  test('one person is in one count: waiting before drafts, drafts before quiet callers', async () => {
    const [phone, other] = ['(941) 555-1234', '+19415559876'];
    mockPeopleWaiting.mockResolvedValue([{ name: 'Pat Fixture', next: 'call or text them back', leads: [{ id: 'lead-a', phone }] }]);
    primeDb({ 'estimates as d': [{ id: 'draft-a', first_name: 'Pat', phone: '+19415551234' }, { id: 'draft-b', first_name: 'Sam', phone: other }] });
    mockQuietCallers.mockResolvedValue([
      { leadId: 'lead-a', name: 'Pat', phone }, { leadId: 'lead-b', name: 'Sam', phone: other }, { leadId: 'lead-d', name: 'Lee', firstName: 'Lee', phone: '9415550001' },
    ]);
    const { alerts } = await computeDashboardAlertsUncached();
    const membersOf = (id) => alerts.find((a) => a.id === id).members;
    expect([membersOf('leads_awaiting_contact'), membersOf('estimate_drafts_unsent'), membersOf('quiet_callers')]).toEqual([['lead-a'], ['draft-b'], ['lead-d']]);
  });

  test('estimates_expiring: warn action carrying the annualized at-stake amount, internal-test rows excluded', async () => {
    const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
    const capture = primeDb({
      'estimates as e': [
        { id: 'est-2', at_stake: '2000.50' },
        { id: 'est-1', at_stake: '1120.00' },
      ],
    });
    const { alerts } = await computeDashboardAlertsUncached();

    expect(alerts.find((a) => a.id === 'estimates_expiring')).toMatchObject({
      kind: 'action',
      severity: 'warn',
      count: 2,
      amount: 3120.5,
      members: ['est-1', 'est-2'], // sorted membership for dismissal checks
      href: '/admin/estimates',
    });

    // Same population as /sales-capture: both the estimate-name and the
    // joined-customer-name internal-test exclusions applied.
    const exclusions = capture.filter(
      (c) => c.table === 'estimates as e' && c.method === 'whereNotIn'
        && c.args[1] === INTERNAL_TEST_CUSTOMERS,
    );
    expect(exclusions).toHaveLength(2);

    // Undelivered self-serve quotes (plan restart, plan start, report card) never become a "call
    // before it expires" prompt (C4 zero-follow-up contract, codex #3671 r28
    // P1): source-NULL legacy rows and operator-delivered quotes stay.
    const est = capture.filter((c) => c.table === 'estimates as e');
    expect(est.some((c) => c.method === 'whereNull' && c.args[0] === 'e.source')).toBe(true);
    expect(est.some((c) => c.method === 'orWhereNotIn' && c.args[0] === 'e.source'
      && JSON.stringify(c.args[1]) === JSON.stringify(['plan_restart', 'plan_start', 'service_report_cta']))).toBe(true);
    expect(est.some((c) => c.method === 'orWhereRaw'
      && String(c.args[0]).includes("e.estimate_data #>> '{deliveryState,firstDeliveredAt}'") && String(c.args[0]).includes('IS NOT NULL'))).toBe(true);
  });

  test('estimate_drafts_unsent: one warn action for sendable estimator drafts, linking the list that shows them all', async () => {
    const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
    // Rows arrive in expires_at order (the query sorts); membership is sorted.
    const capture = primeDb({ 'estimates as d': [{ id: 'draft-b' }, { id: 'draft-a' }] });
    const { alerts } = await computeDashboardAlertsUncached();

    expect(alerts.find((a) => a.id === 'estimate_drafts_unsent')).toEqual({
      id: 'estimate_drafts_unsent',
      kind: 'action',
      tier: 'urgent',
      severity: 'warn',
      count: 2,
      members: ['draft-a', 'draft-b'],
      label: '2 estimate drafts waiting to be sent',
      detail: 'No name given: check the estimate and send it. No name given: check the estimate and send it.',
      href: '/admin/estimates?filter=drafts',
    });

    const drafts = capture.filter((c) => c.table === 'estimates as d');
    const has = (method, ...args) => drafts.some((c) => c.method === method
      && args.every((a, i) => c.args[i] === a));
    // Only the estimator's own, unarchived, still-draft rows...
    expect(has('where', 'd.status', 'draft')).toBe(true);
    expect(has('where', 'd.source', 'estimator_engine')).toBe(true);
    expect(has('whereNull', 'd.archived_at')).toBe(true);
    // ...that can still be sent (an expired draft cannot), soonest deadline first.
    expect(drafts.some((c) => c.method === 'whereRaw' && String(c.args[0]).includes('d.expires_at > NOW()'))).toBe(true);
    expect(has('orderBy', 'd.expires_at', 'asc')).toBe(true);
    // Same internal-test exclusions as estimates_expiring: estimate name + joined customer name.
    expect(drafts.filter((c) => c.method === 'whereNotIn' && c.args[1] === INTERNAL_TEST_CUSTOMERS)).toHaveLength(2);
  });

  // 'leads as l' serves both follow-up lists; only the drafts one joins estimates.
  const followUps = ({ drafts = [], callers = [] }) => (calls) => (calls.some((c) => c.method === 'join') ? drafts : callers);

  test('estimate_drafts_unsent: adds drafts an open lead has waited on, each draft once, without test customers', async () => {
    primeDb({
      'estimates as d': [{ id: 'draft-a' }],
      'leads as l': followUps({ drafts: [
        { lead_id: 'lead-1', estimate_id: 'draft-a', first_name: 'Synthetic', last_name: 'One' },
        { lead_id: 'lead-2', estimate_id: 'draft-c', first_name: 'Synthetic', last_name: 'Two' },
        { lead_id: 'lead-3', estimate_id: 'draft-t', first_name: 'Adam', last_name: 'Martinez' },
      ] }),
    });
    const { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'estimate_drafts_unsent')).toMatchObject({ count: 2, members: ['draft-a', 'draft-c'] });
  });

  test('quiet_callers: a count that opens the Leads list, or the lead when there is one; absent at zero', async () => {
    const caller = (id, phone = '+19415550100') => ({ leadId: id, name: `Synthetic ${id}`, firstName: 'Synthetic', lastName: id, phone });
    const find = async () => (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'quiet_callers');
    mockQuietCallers.mockResolvedValue([caller('lead-b', '+19415550101'), caller('lead-a')]);
    expect(await find()).toEqual({
      id: 'quiet_callers', kind: 'action', tier: 'urgent', severity: 'warn', count: 2, members: ['lead-a', 'lead-b'],
      label: '2 quiet callers with no quote yet', detail: 'Synthetic lead-b: write an estimate or call. Synthetic lead-a: write an estimate or call.', href: '/admin/pipeline?tab=leads',
    });
    mockQuietCallers.mockResolvedValue([caller('lead-a')]);
    expect(await find()).toMatchObject({ label: '1 quiet caller with no quote yet', href: '/admin/pipeline?tab=leads&lead=lead-a' });
    mockQuietCallers.mockResolvedValue([]);
    expect(await find()).toBeUndefined();
  });

  test('estimate_drafts_unsent: singular label for one draft; absent when none can be sent', async () => {
    primeDb({ 'estimates as d': [{ id: 'draft-1' }] });
    let { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'estimate_drafts_unsent')).toMatchObject({
      count: 1,
      label: '1 estimate draft waiting to be sent',
      href: '/admin/pipeline?tab=estimates&selectedQuote=draft-1',
    });

    primeDb({ 'estimates as d': [] });
    ({ alerts } = await computeDashboardAlertsUncached());
    expect(alerts.find((a) => a.id === 'estimate_drafts_unsent')).toBeUndefined();
  });

  test('builder_warranty_expiring: warn action on open leads inside the ET window; absent when empty', async () => {
    const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
    const capture = primeDb({
      leads: leadsResult({
        waiting: [],
        unattributed: [],
        builderWarranty: [{ id: 'lead-bw-2' }, { id: 'lead-bw-1' }],
      }),
    });
    const { alerts } = await computeDashboardAlertsUncached();

    const item = alerts.find((a) => a.id === 'builder_warranty_expiring');
    expect(item).toMatchObject({
      kind: 'action',
      severity: 'warn',
      count: 2,
      members: ['lead-bw-1', 'lead-bw-2'], // sorted membership for dismissal checks
      href: '/admin/leads?builder_warranty=expiring',
    });
    expect(item.label).toContain('builder termite warranty');

    // Window bounds must be ET date STRINGS compared against the DATE column —
    // a Date object (or UTC ISO slice) here would shift the boundary day for
    // 4-5 hours around midnight ET.
    const bounds = capture.filter(
      (c) => c.table === 'leads' && c.method === 'where'
        && c.args[0] === 'leads.builder_warranty_expires_on',
    );
    expect(bounds).toHaveLength(2);
    for (const bound of bounds) expect(bound.args[2]).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    // POSITIVE open-status membership (codex P2): a whereNotIn built from a
    // closed-status list silently re-includes any status it forgot
    // (unresponsive/disqualified were nagging as action items).
    const { OPEN_LEAD_STATUSES } = require('../services/lead-statuses');
    const statusMembership = capture.find(
      (c) => c.table === 'leads' && c.method === 'whereIn' && c.args[0] === 'leads.status',
    );
    expect(statusMembership).toBeDefined();
    expect(statusMembership.args[1]).toEqual(OPEN_LEAD_STATUSES);

    // Internal-test and soft-deleted leads never page the operator.
    expect(capture.find(
      (c) => c.table === 'leads' && c.method === 'whereNotIn'
        && c.args[1] === INTERNAL_TEST_CUSTOMERS,
    )).toBeDefined();
    expect(capture.find(
      (c) => c.table === 'leads' && c.method === 'whereNull' && c.args[0] === 'leads.deleted_at',
    )).toBeDefined();

    // Empty window → no alert at all (not a zero-count row).
    primeDb({
      leads: leadsResult({ waiting: [], unattributed: [], builderWarranty: [] }),
    });
    const { alerts: quiet } = await computeDashboardAlertsUncached();
    expect(quiet.find((a) => a.id === 'builder_warranty_expiring')).toBeUndefined();
  });

  test('at_risk_mrr: reuses the shared at-risk account list; absent when nothing is at risk', async () => {
    listAtRiskMrrAccounts.mockResolvedValue([
      atRiskAccount('cust-b', 400),
      atRiskAccount('cust-a', 112.5, ['autopay_paused']),
    ]);
    let { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'at_risk_mrr')).toMatchObject({
      kind: 'action',
      severity: 'warn',
      count: 2,
      amount: 512.5,
      members: ['cust-a', 'cust-b'],
      href: '/admin/billing-recovery?tab=at-risk',
    });

    listAtRiskMrrAccounts.mockResolvedValue([]);
    ({ alerts } = await computeDashboardAlertsUncached());
    expect(alerts.find((a) => a.id === 'at_risk_mrr')).toBeUndefined();
  });

  const recurringAutopayResult = ({ base, covered }) => (calls) => {
    const isCovered = calls.some((c) => c.method === 'whereRaw' && String(c.args[0]).includes('autopay_enabled'));
    return { c: String(isCovered ? covered : base) };
  };

  test('autopay_coverage_low: fires below the 50% target on recurring plans as a standing alert', async () => {
    const capture = primeDb({
      'customers as c': recurringAutopayResult({ base: 100, covered: 23 }),
    });
    const { alerts } = await computeDashboardAlertsUncached();
    const item = alerts.find((a) => a.id === 'autopay_coverage_low');
    expect(item).toMatchObject({ kind: 'action', tier: 'standing', severity: 'warn', count: 77 });
    expect(item.label).toContain('Autopay covers 23% of recurring plans — 77 without chargeable autopay');
    expect(item.label).not.toContain('billed manually');
    // Recurring-plan scope matches computeRecurringPlans (monthly_rate > 0 + WaveGuard tier, no stage mismatch).
    const recurringCalls = capture.filter((c) => c.table === 'customers as c');
    expect(recurringCalls.some((c) => c.method === 'where' && c.args[0] === 'c.monthly_rate' && c.args[1] === '>' && c.args[2] === 0)).toBe(true);
    expect(recurringCalls.some((c) => c.method === 'whereRaw' && String(c.args[0]).includes('waveguard_tier'))).toBe(true);
    expect(recurringCalls.some((c) => c.method === 'whereIn' && c.args[0] === 'c.pipeline_stage')).toBe(false);
  });

  test('autopay_coverage_low: thresholds on the raw ratio — 49.9% must fire, not round up to 50 and skip', async () => {
    primeDb({
      'customers as c': recurringAutopayResult({ base: 1000, covered: 499 }),
    });
    const { alerts } = await computeDashboardAlertsUncached();
    const item = alerts.find((a) => a.id === 'autopay_coverage_low');
    expect(item).toMatchObject({ kind: 'action', tier: 'standing', count: 501 });
    // Label shows the tile's one-decimal form, never a rounded-up 50.
    expect(item.label).toContain('Autopay covers 49.9% of recurring plans');
  });

  test('autopay_coverage_low: silent at/above target and on an empty base', async () => {
    primeDb({ 'customers as c': recurringAutopayResult({ base: 100, covered: 60 }) });
    let { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'autopay_coverage_low')).toBeUndefined();

    primeDb({ 'customers as c': recurringAutopayResult({ base: 0, covered: 0 }) });
    ({ alerts } = await computeDashboardAlertsUncached());
    expect(alerts.find((a) => a.id === 'autopay_coverage_low')).toBeUndefined();
  });

  test('tier splits standing health alerts from urgent operational fires', async () => {
    db.raw.mockImplementation((sql) => ({
      sql,
      rows: sql.includes('FROM customer_health_scores') ? [{ c: '4' }] : [],
    }));
    primeDb({
      payments: { count: '1' },
      'customers as c': recurringAutopayResult({ base: 10, covered: 2 }),
    });
    const { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'payments_failed_today')?.tier).toBe('urgent');
    expect(alerts.find((a) => a.id === 'churn_at_risk')?.tier).toBe('standing');
    expect(alerts.find((a) => a.id === 'autopay_coverage_low')?.tier).toBe('standing');
  });

  test('closeout_gaps_today: warn action over today\'s completed visits with open closeout issues; unknown/not_required never count', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const fact = (state, reason, extra = {}) => ({ state, reason, ...extra });
    const done = (o = {}) => ({
      found: true,
      facts: {
        completion: fact('done', 'record_exists'), application: fact('done', 'x'), photos: fact('not_required', 'x'),
        report: fact('done', 'x'), reportDelivery: fact('done', 'x'), invoice: fact('done', 'x'), invoiceDelivery: fact('done', 'x'),
        comms: fact('done', 'x'), followUp: fact('not_required', 'x'), license: fact('not_required', 'x'), ...o,
      },
    });
    primeDb({ scheduled_services: [{ id: 'svc-a' }, { id: 'svc-b' }, { id: 'svc-c' }, { id: 'svc-d' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([
      ['svc-a', done()],                                                                 // closed out
      ['svc-b', done({ report: fact('pending', 'no_report_artifact'), photos: fact('pending', 'photo_count_short', { required: 2, actual: 0 }) })], // 2 issues
      ['svc-c', done({ report: fact('unknown', 'requirements_unavailable') })],          // outage → not a gap
      ['svc-d', null],                                                                   // load failed → not a gap
    ]));
    const { alerts } = await computeDashboardAlertsUncached();
    const item = alerts.find((a) => a.id === 'closeout_gaps_today');
    // Members are visit:issue identities so a new issue on a listed visit re-surfaces a dismissal (GH r2).
    expect(item).toMatchObject({ kind: 'action', severity: 'warn', count: 1, href: expect.stringMatching(/^\/admin\/dispatch\?tab=schedule&date=\d{4}-\d{2}-\d{2}$/), members: ['svc-b:missing_required_photos', 'svc-b:missing_required_service_report'] });
    expect(item.label).toBe('1 completed visit today not closed out (2 open items)');
    expect(loadCloseoutStatuses).toHaveBeenCalledWith(['svc-a', 'svc-b', 'svc-c', 'svc-d'], { fresh: false });
  });

  test('closeout_gaps_today: money + comms facts count as members and hold through outages', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    const fact = (state, reason, extra = {}) => ({ state, reason, ...extra });
    const done = (o = {}) => ({
      found: true,
      facts: {
        completion: fact('done', 'record_exists'), application: fact('done', 'x'), photos: fact('not_required', 'x'),
        report: fact('done', 'x'), reportDelivery: fact('done', 'x'), invoice: fact('done', 'x'), invoiceDelivery: fact('done', 'x'),
        comms: fact('done', 'x'), followUp: fact('not_required', 'x'), license: fact('not_required', 'x'), ...o,
      },
    });
    const statuses = () => new Map([
      ['svc-a', done({ comms: fact('failed', 'completion_sms_failed'), invoice: fact('pending', 'expected_invoice_not_minted'), invoiceDelivery: fact('pending', 'no_invoice_yet') })],
      ['svc-b', done({ invoiceDelivery: fact('pending', 'receipt_queued'), comms: fact('pending', 'deferred_send_window') })], // transient → silent
    ]);
    __private.resetCloseoutCarry();
    primeDb({ scheduled_services: [{ id: 'svc-a' }, { id: 'svc-b' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(statuses());
    const item = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(item).toMatchObject({ count: 1, members: ['svc-a:completion_notice_failed', 'svc-a:invoice_not_minted:expected_invoice_not_minted'] });
    expect(item.label).toBe('1 completed visit today not closed out (2 open items)');
    // A comms outage is an incomplete read: the gap holds (no members) rather than clearing.
    __private.resetCloseoutCarry();
    primeDb({ scheduled_services: [{ id: 'svc-a' }], dashboard_alert_state: { alert_id: 'closeout_gaps_today', current_count: 1, last_label: 'x', last_seen_at: new Date().toISOString() } });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', done({ comms: fact('unknown', 'no_comms_marker_on_record') })]]));
    const held = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(held).toMatchObject({ count: 1, heldThroughOutage: true });
    expect(held.members).toBeUndefined();
  });

  test('closeout_gaps_today: a lookup outage holds the last-known gap (no clear/re-fire); a complete clean read clears it (codex r5)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    const gap = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' } } };
    const clean = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'done', reason: 'report_published' } } };
    // A failed probe that feeds a mapped fact surfaces there as 'unknown'.
    const partialNoIssue = { ...clean, facts: { ...clean.facts, reportDelivery: { state: 'unknown', reason: 'delivery_lookup_failed' } }, unavailable: [{ lookup: 'service_report_deliveries', error: 'timeout' }] };
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', gap]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toMatchObject({ count: 1 });
    // Load failed → still present.
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', null]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toMatchObject({ count: 1, members: ['svc-a:missing_required_service_report'] });
    // Partial read with no readable issue → still present.
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', partialNoIssue]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toMatchObject({ count: 1 });
    // Complete clean read → cleared, and a later outage does not resurrect it.
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', clean]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', null]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
  });

  test('closeout_gaps_today: after a restart (empty carry) an active DB state row holds the alert through an outage (codex r6)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    primeDb({
      scheduled_services: [{ id: 'svc-a' }],
      dashboard_alert_state: { alert_id: 'closeout_gaps_today', current_count: 2, last_label: '2 completed visits today not closed out (3 open items)', last_seen_at: new Date().toISOString() },
    });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', null]]));
    const item = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(item).toMatchObject({ count: 2, heldThroughOutage: true, label: expect.stringContaining('3 open items') });
    expect(item.members).toBeUndefined(); // an outage snapshot never seeds membership-aware dismissal (codex r7)
    // Yesterday's state row never becomes today's gap (codex r7).
    __private.resetCloseoutCarry();
    primeDb({
      scheduled_services: [{ id: 'svc-a' }],
      dashboard_alert_state: { alert_id: 'closeout_gaps_today', current_count: 2, last_label: 'old', last_seen_at: new Date(Date.now() - 2 * 86400000).toISOString() },
    });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', null]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
    // No active state row (alert genuinely resolved earlier) → an outage does not invent one.
    __private.resetCloseoutCarry();
    primeDb({ scheduled_services: [{ id: 'svc-a' }], dashboard_alert_state: undefined });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', null]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
  });

  test('closeout_gaps_today: partial outage with one readable gap holds count = max(readable, persisted), no members (codex r8)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    const gap = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' } } };
    primeDb({
      scheduled_services: [{ id: 'svc-a' }, { id: 'svc-b' }],
      dashboard_alert_state: { alert_id: 'closeout_gaps_today', current_count: 2, last_label: 'x', last_seen_at: new Date().toISOString() },
    });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', gap], ['svc-b', null]]));
    const item = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(item).toMatchObject({ count: 2, heldThroughOutage: true });
    expect(item.members).toBeUndefined();
    expect(item.label).toMatch(/partially unavailable/);
  });

  test('closeout_gaps_today: a partial read that still shows an issue is held (no members) and its carry merges, never shrinks (codex r12)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    const two = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' }, photos: { state: 'pending', reason: 'photo_count_short', required: 2, actual: 0 } } };
    const partialOne = { found: true, unavailable: [{ lookup: 'service_photos', error: 'timeout' }], facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' }, photos: { state: 'unknown', reason: 'service_photos_lookup_failed' } } };
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', two]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today').members).toHaveLength(2);
    // Partial read: photos unreadable but report still open → held snapshot, no members, count not shrunk.
    primeDb({ scheduled_services: [{ id: 'svc-a' }], dashboard_alert_state: { alert_id: 'closeout_gaps_today', current_count: 1, last_label: 'x', last_seen_at: new Date().toISOString() } });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', partialOne]]));
    const held = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(held).toMatchObject({ count: 1, heldThroughOutage: true });
    expect(held.members).toBeUndefined();
    // Complete read afterwards shows both issues again → exact members restored.
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', two]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today').members).toHaveLength(2);
  });

  test('closeout_gaps_today: an unreadable alert-state row with something known open holds a snapshot, not absence (codex r13)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    const gap = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' } } };
    primeDb({ scheduled_services: [{ id: 'svc-a' }, { id: 'svc-b' }], dashboard_alert_state: () => { throw new Error('state table unavailable'); } });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', gap], ['svc-b', null]]));
    const item = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(item).toMatchObject({ count: 1, heldThroughOutage: true });
    expect(item.members).toBeUndefined();
    // Nothing known open + unreadable state row → still nothing invented.
    __private.resetCloseoutCarry();
    primeDb({ scheduled_services: [{ id: 'svc-b' }], dashboard_alert_state: () => { throw new Error('state table unavailable'); } });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-b', null]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
  });

  test('closeout_gaps_today: a visit that leaves the completed set is pruned from the carry, so a later failure cannot resurrect it (GH r3)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    const gap = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' } } };
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', gap]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeDefined();
    // svc-a leaves today's completed set (un-completed / moved) → carry pruned.
    primeDb({ scheduled_services: [] });
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
    // Generator failure afterwards (no state row) must not resurrect it.
    primeDb({ scheduled_services: [{ id: 'svc-z' }], dashboard_alert_state: undefined });
    loadCloseoutStatuses.mockRejectedValueOnce(new Error('boom'));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
  });

  test('closeout_gaps_today: a gapped visit pushed past the sweep cap stays counted — a truncated clean window cannot clear it (pre-push r15)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    const gap = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' } } };
    const clean = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'done', reason: 'report_published' } } };
    primeDb({ scheduled_services: [{ id: 'svc-gap' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-gap', gap]]));
    expect((await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today')).toMatchObject({ count: 1 });
    // Backfilled earlier visits push svc-gap past the cap; the checked 50 are all clean.
    const rows = Array.from({ length: 51 }, (_, i) => ({ id: `svc-${i}` }));
    primeDb({ scheduled_services: (calls) => (calls.some((c) => c.method === 'count') ? { n: 51 } : rows) });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map(rows.slice(0, 50).map((r) => [r.id, clean])));
    const item = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(item).toMatchObject({ count: 1, members: ['svc-gap:missing_required_service_report'] });
  });

  test('closeout_gaps_today: every truncated sweep reconciles the persisted floor — one in-window gap after a restart cannot shrink a larger over-cap count (pre-push r16)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry(); // restart: in-process carry is empty
    const gap = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'pending', reason: 'no_report_artifact' } } };
    const clean = { found: true, facts: { completion: { state: 'done', reason: 'record_exists' }, report: { state: 'done', reason: 'report_published' } } };
    const rows = Array.from({ length: 51 }, (_, i) => ({ id: `svc-${i}` }));
    primeDb({
      scheduled_services: (calls) => (calls.some((c) => c.method === 'count') ? { n: 51 } : rows),
      dashboard_alert_state: { alert_id: 'closeout_gaps_today', current_count: 3, last_label: 'x', last_seen_at: new Date().toISOString() },
    });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map(rows.slice(0, 50).map((r, i) => [r.id, i === 0 ? gap : clean])));
    const item = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(item).toMatchObject({ count: 3, heldThroughOutage: true });
    expect(item.members).toBeUndefined();
  });

  test('closeout_sweep_incomplete: a day over the cap surfaces the unchecked count instead of a silent false-clean (codex r7)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    const rows53 = Array.from({ length: 53 }, (_, i) => ({ id: `svc-${i}` }));
    primeDb({ scheduled_services: (calls) => (calls.some((c) => c.method === 'count') ? { n: 53 } : rows53.slice(0, 51)) });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map());
    const { alerts } = await computeDashboardAlertsUncached();
    // The list query is capped at cap+1; the exact overflow comes from the COUNT query (codex r10).
    expect(alerts.find((a) => a.id === 'closeout_sweep_incomplete')).toMatchObject({ severity: 'warn', kind: 'alert', href: expect.stringMatching(/^\/admin\/dispatch\?tab=schedule&date=\d{4}-\d{2}-\d{2}$/), count: 3 });
    expect(loadCloseoutStatuses.mock.calls[0][0]).toHaveLength(50);
  });

  test('closeout_gaps_today: a generator failure re-emits the held alert instead of clearing it (codex r10)', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    const { __private } = require('../services/dashboard-alerts');
    __private.resetCloseoutCarry();
    primeDb({
      scheduled_services: [{ id: 'svc-a' }],
      dashboard_alert_state: { alert_id: 'closeout_gaps_today', current_count: 2, last_label: 'held label', last_seen_at: new Date().toISOString() },
    });
    loadCloseoutStatuses.mockRejectedValueOnce(new Error('loader exploded'));
    const item = (await computeDashboardAlertsUncached()).alerts.find((a) => a.id === 'closeout_gaps_today');
    expect(item).toMatchObject({ count: 2, heldThroughOutage: true, label: 'held label' });
    expect(item.members).toBeUndefined();
  });

  test('closeout_gaps_today: absent when every completed visit is closed out or there are none', async () => {
    const { loadCloseoutStatuses } = require('../services/closeout-alerts');
    primeDb({ scheduled_services: [] });
    let res = await computeDashboardAlertsUncached();
    expect(res.alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
    expect(loadCloseoutStatuses).not.toHaveBeenCalled();
    primeDb({ scheduled_services: [{ id: 'svc-a' }] });
    loadCloseoutStatuses.mockResolvedValueOnce(new Map([['svc-a', { found: true, facts: { completion: { state: 'done', reason: 'record_exists' } } }]]));
    res = await computeDashboardAlertsUncached();
    expect(res.alerts.find((a) => a.id === 'closeout_gaps_today')).toBeUndefined();
  });

  test('stale_draft_invoices: warns on billable drafts unsent 3+ days, deep-links the oldest, names the rows', async () => {
    const capture = primeDb({
      'invoices as i': [
        { id: 'inv-old', invoice_number: 'WPC-2026-0100' },
        { id: 'inv-new', invoice_number: 'WPC-2026-0200' },
      ],
    });
    const { alerts } = await computeDashboardAlertsUncached();
    const item = alerts.find((a) => a.id === 'stale_draft_invoices');
    expect(item).toMatchObject({ severity: 'warn', count: 2, href: '/admin/invoices?invoice=inv-old' });
    expect(item.label).toBe('2 draft invoices not sent for 3 days');
    // The operator must be able to FIND the rows (Codex PR r4 P2): each by name, with why it waits.
    expect(item.detail).toBe('inv-old: check it and send it. inv-new: check it and send it.');
    // Statement-accrued NET-terms drafts stay unsent BY DESIGN — the
    // predicate must exclude them.
    expect(capture.some((c) => c.table === 'invoices as i' && c.method === 'whereNull' && c.args[0] === 'i.payer_statement_id')).toBe(true);
    // Members ride along so dismissals re-surface on queue change (r5 P2).
    const item2 = alerts.find((a) => a.id === 'stale_draft_invoices');
    expect(item2.members).toEqual(['inv-new', 'inv-old']);
    // Card-lane anchors (drafts on not-yet-completed visits) are excluded.
    expect(capture.some((c) => c.table === 'invoices as i' && c.method === 'leftJoin' && c.args[0] === 'scheduled_services as ss')).toBe(true);
  });

  test('stale_draft_invoices: absent when no stale drafts exist', async () => {
    primeDb({ 'invoices as i': [] });
    const { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'stale_draft_invoices')).toBeUndefined();
  });

  test('leads_unattributed_7d: counts this week\'s sourceless leads, non-engaged statuses excluded', async () => {
    const { NON_ENGAGED_LEAD_STATUSES } = require('../services/lead-statuses');
    const capture = primeDb({
      leads: leadsResult({ waiting: [], unattributed: ['d', 'a', 'c', 'b'].map((id) => ({ id })) }),
    });
    const { alerts } = await computeDashboardAlertsUncached();

    expect(alerts.find((a) => a.id === 'leads_unattributed_7d')).toMatchObject({
      kind: 'action',
      severity: 'warn',
      count: 4,
      members: ['a', 'b', 'c', 'd'],
      href: '/admin/leads',
    });
    const excluded = capture.find(
      (c) => c.table === 'leads' && c.method === 'whereNotIn' && c.args[0] === 'leads.status',
    );
    expect(excluded.args[1]).toBe(NON_ENGAGED_LEAD_STATUSES);

    // Mirror /leads-by-source: null-source email/referral leads map to their
    // own direct buckets there, so they are NOT a data-quality gap here.
    const directBuckets = capture.find(
      (c) => c.table === 'leads' && c.method === 'whereRaw'
        && String(c.args[0]).includes("NOT IN ('email', 'referral')"),
    );
    expect(directBuckets).toBeDefined();

    // Internal/test leads with a null source must not nag either.
    const { INTERNAL_TEST_CUSTOMERS } = require('../services/internal-test-customers');
    const internal = capture.find(
      (c) => c.table === 'leads' && c.method === 'whereNotIn'
        && c.args[1] === INTERNAL_TEST_CUSTOMERS,
    );
    expect(internal).toBeDefined();

    // Soft-deleted leads are out of every Leads surface — no nagging on them.
    const notDeleted = capture.find(
      (c) => c.table === 'leads' && c.method === 'whereNull' && c.args[0] === 'deleted_at',
    );
    expect(notDeleted).toBeDefined();

    // Windowed on first_contact_at — the same basis /leads-by-source uses —
    // not created_at, which can differ for imported/backfilled leads.
    const window = capture.find(
      (c) => c.table === 'leads' && c.method === 'whereRaw'
        && String(c.args[0]).includes("first_contact_at AT TIME ZONE 'America/New_York'"),
    );
    expect(window).toBeDefined();
  });

  test('ar_overdue_60 repeats the aging card: the same read, the same count and dollars', async () => {
    primeDb({ invoice_followup_sequences: [{ invoice_id: 'b1', status: 'active' }] });
    mockBalances.mockResolvedValue({
      over_60_count: 2, over_60_amount: 500,
      top_balances: [{ invoice_id: 'b1', customer: 'Pat Fixture', days_past_due: 70 }, { invoice_id: 'b2', customer: 'Sam Fixture', days_past_due: 61 }, { invoice_id: 'b3', customer: 'Lee Fixture', days_past_due: 60 }],
    });
    const { alerts, failures } = await computeDashboardAlertsUncached();
    expect(mockBalances).toHaveBeenCalledWith('get_outstanding_balances', { list_all: true });
    expect(alerts.find((a) => a.id === 'ar_overdue_60')).toMatchObject({ count: 2, amount: 500, label: '2 invoices 60+ days overdue, 1 with reminders running',
      detail: 'Pat Fixture: reminders are running. Sam Fixture: no reminders were set up, call them.' });
    expect(failures.map((f) => f.id)).not.toContain('ar_overdue_60');
  });

  test('ar_overdue_60: a failed read is a failed check, never "nothing overdue"', async () => {
    // The alerts cron clears a row that is absent and not listed as failed.
    primeDb({});
    mockBalances.mockResolvedValue({ error: 'connection lost' });
    const { alerts, failures } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'ar_overdue_60')).toBeUndefined();
    expect(failures.map((f) => f.id)).toContain('ar_overdue_60');
  });

  test('legacy watch-state generators are back-tagged kind:"alert"', async () => {
    mockBalances.mockResolvedValue({ over_60_count: 2, over_60_amount: 500 });
    mockPeopleWaiting.mockResolvedValue([{ name: 'Pat Fixture', next: 'call or text them back', leads: [{ id: 'lead-a' }] }]);
    primeDb({});
    const { alerts } = await computeDashboardAlertsUncached();
    expect(alerts.find((a) => a.id === 'ar_overdue_60').kind).toBe('alert');
    expect(alerts.find((a) => a.id === 'leads_awaiting_contact').kind).toBe('action');
  });

  test('fail-soft: one broken generator logs and cannot blank the rest', async () => {
    listAtRiskMrrAccounts.mockResolvedValue([atRiskAccount('cust-1', 100)]);
    mockPeopleWaiting.mockRejectedValueOnce(new Error('boom'));
    primeDb({
      leads: () => { throw new Error('boom'); },
      'estimates as e': [{ id: 'est-1', at_stake: '99' }],
    });
    const { alerts, failures } = await computeDashboardAlertsUncached();

    // The failed generators are reported, so a reader can tell a missing queue from an empty one.
    expect(failures.map((f) => f.id)).toEqual(expect.arrayContaining(['leads_awaiting_contact', 'leads_unattributed_7d']));
    expect(failures.map((f) => f.id)).not.toContain('estimates_expiring');
    expect(alerts.find((a) => a.id === 'leads_awaiting_contact')).toBeUndefined();
    expect(alerts.find((a) => a.id === 'leads_unattributed_7d')).toBeUndefined();
    expect(alerts.find((a) => a.id === 'estimates_expiring')).toBeDefined();
    expect(alerts.find((a) => a.id === 'at_risk_mrr')).toBeDefined();
    const logged = logger.error.mock.calls.map((c) => String(c[0]));
    expect(logged.some((m) => m.includes('leads_awaiting_contact'))).toBe(true);
    expect(logged.some((m) => m.includes('leads_unattributed_7d'))).toBe(true);
  });
});

describe('computeDashboardAlerts memo', () => {
  test('shares one computation within the TTL; fresh:true and TTL expiry recompute', async () => {
    const nowSpy = jest.spyOn(Date, 'now');
    try {
      let now = 1_750_000_000_000;
      nowSpy.mockImplementation(() => now);

      listAtRiskMrrAccounts.mockResolvedValue([atRiskAccount('cust-1', 100)]);
      const first = await computeDashboardAlerts();
      expect(listAtRiskMrrAccounts).toHaveBeenCalledTimes(1);
      expect(first.alerts.find((a) => a.id === 'at_risk_mrr').amount).toBe(100);

      // Underlying state changes, but a second read within the TTL is served
      // from the memo — no recompute, same result object.
      listAtRiskMrrAccounts.mockResolvedValue([atRiskAccount('cust-9', 999)]);
      now += 10_000;
      const cached = await computeDashboardAlerts();
      expect(listAtRiskMrrAccounts).toHaveBeenCalledTimes(1);
      expect(cached.alerts.find((a) => a.id === 'at_risk_mrr').amount).toBe(100);

      // Write paths (dismissals, cron) must see current state.
      const forced = await computeDashboardAlerts({ fresh: true });
      expect(listAtRiskMrrAccounts).toHaveBeenCalledTimes(2);
      expect(forced.alerts.find((a) => a.id === 'at_risk_mrr').amount).toBe(999);

      // TTL expiry recomputes on the read path too.
      now += 31_000;
      await computeDashboardAlerts();
      expect(listAtRiskMrrAccounts).toHaveBeenCalledTimes(3);
    } finally {
      nowSpy.mockRestore();
    }
  });
});

describe('cards_expiring_7d — prepay-covered customers are not "autopay breaks this week"', () => {
  const cardsCalls = (capture) => capture.filter((c) => c.table === 'payment_methods');

  test('a failed expiry query is reported in failures, never read as an empty queue', async () => {
    getCardExpiryExemptions.mockResolvedValue(exemptions([]));
    primeDb({ payment_methods: () => { throw new Error('boom'); }, leads: { count: 0 } });
    const { alerts, failures } = await computeDashboardAlertsUncached();
    expect(failures.map((f) => f.id)).toContain('cards_expiring_7d');
    expect(alerts.find((a) => a.id === 'cards_expiring_7d')).toBeUndefined();
  });

  test('asks coverage at the 7-day horizon and excludes covered customers from the count', async () => {
    getCardExpiryExemptions.mockResolvedValue(exemptions(['cust-prepaid']));
    const capture = primeDb({ payment_methods: { count: 1 }, leads: { count: 0 } });
    const { alerts } = await computeDashboardAlertsUncached();

    const [asOf] = getCardExpiryExemptions.mock.calls[0];
    expect(asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const excl = cardsCalls(capture).find((c) => c.method === 'whereNotIn');
    expect(excl.args).toEqual(['customers.id', ['cust-prepaid']]);
    // Still-present alert reflects the DB count with the exclusion applied.
    expect(alerts.find((a) => a.id === 'cards_expiring_7d')).toMatchObject({ count: 1 });
  });

  // PER METHOD (#3533 follow-up): a covered customer with a charge coming
  // counts only the card(s) that charge will use; an unresolved charge
  // method (null) counts every card — no clause at all for that customer.
  test('partially covered customers count only their charge methods; unresolved ones count every card', async () => {
    getCardExpiryExemptions.mockResolvedValue(exemptions(['cust-prepaid'], [
      ['cust-hold', new Set(['pm-hold'])],
      ['cust-unknown', null],
    ]));
    const capture = primeDb({ payment_methods: { count: 1 }, leads: { count: 0 } });
    await computeDashboardAlertsUncached();
    const calls = cardsCalls(capture);
    expect(calls.find((c) => c.method === 'whereNotIn' && c.args[0] === 'customers.id' && c.args[1].includes('cust-prepaid')).args)
      .toEqual(['customers.id', ['cust-prepaid']]);
    expect(calls).toEqual(expect.arrayContaining([
      expect.objectContaining({ method: 'whereNotIn', args: ['customers.id', ['cust-hold']] }),
      expect.objectContaining({ method: 'orWhereIn', args: ['payment_methods.id', ['pm-hold']] }),
    ]));
    expect(calls.some((c) => JSON.stringify(c.args).includes('cust-unknown'))).toBe(false);
  });

  test('no covered customers → no exclusion clause (query unchanged)', async () => {
    const capture = primeDb({ payment_methods: { count: 2 }, leads: { count: 0 } });
    const { alerts } = await computeDashboardAlertsUncached();
    expect(cardsCalls(capture).some((c) => c.method === 'whereNotIn')).toBe(false);
    expect(alerts.find((a) => a.id === 'cards_expiring_7d')).toMatchObject({ count: 2 });
  });

  test('coverage lookup failure fails toward the warning (no exclusion, alert still computed)', async () => {
    getCardExpiryExemptions.mockRejectedValue(new Error('boom'));
    const capture = primeDb({ payment_methods: { count: 1 }, leads: { count: 0 } });
    const { alerts } = await computeDashboardAlertsUncached();
    expect(cardsCalls(capture).some((c) => c.method === 'whereNotIn')).toBe(false);
    expect(alerts.find((a) => a.id === 'cards_expiring_7d')).toMatchObject({ count: 1 });
  });
});
