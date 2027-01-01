// The closeout never refuses for a hard product count limit (annual_max_apps, min_interval_days):
// it records what was applied and FLAGS an over-limit application (or an unreadable limit) for the
// office. Mocked database; the real counts are in lawn-v13-count-caps.db.test.js and the real
// closeout in complete-scheduled-service-application-limits-postgres.test.js.
process.env.JWT_SECRET = 'completion-service-test-secret';

// No job of these visits waits with the customer's other linked jobs (linked-day-hold.js).
jest.mock('../services/linked-day-hold', () => ({ ...jest.requireActual('../services/linked-day-hold'), heldReply: jest.fn(async () => null), dayToHold: jest.fn(async () => null), hold: jest.fn(async () => {}) }));
jest.mock('../models/db', () => {
  const db = jest.fn();
  db.raw = jest.fn((sql) => sql);
  db.schema = { hasColumn: jest.fn(async () => false), hasTable: jest.fn(async () => false) };
  db.transaction = jest.fn(async (callback) => callback(db));
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/completion-attempts', () => ({
  COMPLETION_SMS_DEFINITE_REJECTION_PREFIX: jest.requireActual('../services/completion-attempts').COMPLETION_SMS_DEFINITE_REJECTION_PREFIX,
  STALE_SIDE_EFFECTS_MS: jest.requireActual('../services/completion-attempts').STALE_SIDE_EFFECTS_MS,
  claimCompletionAttempt: jest.fn(),
  hashCompletionRequest: jest.fn(() => 'synthetic-request-hash'),
  markCompletionAttemptFailed: jest.fn(async () => {}),
}));
jest.mock('../services/service-completion-profiles', () => ({
  ...jest.requireActual('../services/service-completion-profiles'),
  resolveCompletionProfileForScheduledService: jest.fn(async () => ({})),
}));
jest.mock('../services/visit-groups', () => ({ lockStopForRow: jest.fn(async () => {}), stopBaseKey: jest.fn(() => 'fixture-stop') }));
jest.mock('../services/feature-flags', () => ({ isUserFeatureEnabled: jest.fn(async () => false) }));

const db = require('../models/db');
const attempts = require('../services/completion-attempts');
const limits = require('../services/application-limits');
const { completeScheduledService, submittedProductLimitFindings, recordedProductLimitFindings, rawProductsTooManyPayload, notifyOfficeOfLimitFindings } = require('../services/complete-scheduled-service');
const { etDateString } = require('../utils/datetime-et');
const completionObservationCatalog = require('../../shared/service-completion-observations.json');

const SERVICE_ID = '00000000-0000-4000-8000-000000000201';
const TECH_ID = '00000000-0000-4000-8000-000000000202';
const PROPERTY_ID = '00000000-0000-4000-8000-000000000204';
const CELSIUS_ID = '00000000-0000-4000-8000-000000000301';
const DEFAULT_ID = '00000000-0000-4000-8000-000000000302';
const actor = { techRole: 'technician', technicianId: TECH_ID };
let service;
let checkLimits;
// What the two batched limit reads answer: the catalog rows that exist and the products that carry a
// hard product-level count limit. `queried` records every table the closeout's limit check touched.
let catalogRows;
let limitedIds;
let programTaggedIds;
let queried;

const celsiusViolation = { type: 'annual_max_apps', message: 'Celsius WG: 2/2 other applications in the year — LIMIT REACHED.', current: 2, max: 2 };

beforeEach(() => {
  jest.clearAllMocks();
  process.env.GATE_LAWN_V13 = 'true';
  service = {
    id: SERVICE_ID,
    customer_id: '00000000-0000-4000-8000-000000000203',
    property_id: PROPERTY_ID,
    technician_id: TECH_ID,
    service_type: 'Every 6 Weeks Lawn Care Service',
    scheduled_date: etDateString(),
    status: 'on_site',
  };
  const builder = {};
  for (const method of ['where', 'leftJoin', 'select', 'orderBy', 'whereNot', 'whereIn', 'whereRaw', 'forUpdate', 'whereNotNull', 'whereNull', 'limit']) {
    builder[method] = jest.fn(() => builder);
  }
  builder.first = jest.fn(async () => service);
  builder.columnInfo = jest.fn(async () => ({}));
  // A plain await of a query reads as no rows.
  builder.then = (resolve, reject) => Promise.resolve([]).then(resolve, reject);
  // The batched reads: products_catalog by id, product_limits by product_id.
  const batched = (table, answer) => {
    const q = { ids: null };
    for (const method of ['where', 'select', 'leftJoin', 'orderBy', 'whereNot', 'whereRaw', 'whereNotNull', 'whereNull', 'limit', 'forUpdate']) q[method] = jest.fn(() => q);
    q.whereIn = jest.fn((column, ids) => { if (Array.isArray(ids) && !q.ids) q.ids = ids; return q; });
    q.first = jest.fn(async () => service);
    q.columnInfo = jest.fn(async () => ({}));
    q.then = (resolve, reject) => Promise.resolve(q.ids ? answer(q.ids) : []).then(resolve, reject);
    queried.push(table);
    return q;
  };
  catalogRows = [{ id: CELSIUS_ID, name: 'Celsius WG' }, { id: DEFAULT_ID, name: 'Default fixture' }];
  limitedIds = new Set([CELSIUS_ID]);
  programTaggedIds = new Set();
  queried = [];
  db.mockImplementation((table) => {
    if (table === 'products_catalog') return batched(table, (ids) => catalogRows.filter((row) => ids.includes(row.id)));
    if (table === 'product_limits') return batched(table, (ids) => ids.filter((id) => limitedIds.has(id)).map((id) => ({ product_id: id, match_value: programTaggedIds.has(id) ? 'bermuda_removal' : null })));
    return builder;
  });
  attempts.claimCompletionAttempt.mockResolvedValue({ action: 'proceed', attempt: { id: 'fixture-attempt' } });
  // The closeout audit returns the violated hard limits (an array; empty = within every limit).
  checkLimits = jest.spyOn(limits, 'auditHardCountLimits').mockImplementation(async (customerId, productId) => (
    productId === CELSIUS_ID ? [celsiusViolation] : []
  ));
});
afterEach(() => { delete process.env.GATE_LAWN_V13; jest.restoreAllMocks(); });

const complete = (products) => completeScheduledService({ serviceId: SERVICE_ID, body: { products }, actor });
// A closeout that passes this check meets the next refusal down the line (mutually exclusive
// observations, a 422 raised before any write), which proves the request got past the limits check.
const conflicting = completionObservationCatalog.lawn.filter(([id]) => ['dry-root-zone', 'saturated-soil'].includes(id)).map(([, label]) => label);
const completePastLimits = (products) => completeScheduledService({ serviceId: SERVICE_ID, body: { products, structuredObservations: conflicting }, actor });
const passed = (result) => expect(result).toMatchObject({ status: 422, body: { code: 'conflicting_structured_observations' } });
const applied = (productId) => ({ productId, productName: 'fixture', amount: 1, unit: 'oz' });

describe('closeout: hard count limits flag, they never refuse', () => {
  const findings = (productIds, extra = {}) => submittedProductLimitFindings({ svc: service, productIds, database: db, ...extra });

  test('a submitted product already at its yearly count does NOT refuse the closeout: it passes this point and meets the next ordinary check', async () => {
    passed(await completePastLimits([applied(CELSIUS_ID)]));
    expect(attempts.markCompletionAttemptFailed).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ message: 'application_limit_reached' }), expect.anything());
    // The limits are not even read before the products are recorded.
    expect(checkLimits).not.toHaveBeenCalled();
  });

  test('over the yearly count: one finding that names the product and carries no removal instruction', async () => {
    const out = await findings([CELSIUS_ID]);
    expect(out).toEqual([{
      code: 'application_limit_exceeded', productId: CELSIUS_ID, productName: 'Celsius WG', limitType: 'annual_max_apps', current: 2, max: 2,
      message: 'Recorded. The office will review: Celsius WG is over its yearly application limit.',
    }]);
    expect(out[0].message).not.toMatch(/remove|delete/i);
    // Scoped to the treated property, leaving the visit's own ledger rows out.
    expect(checkLimits).toHaveBeenCalledWith(service.customer_id, CELSIUS_ID, expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), expect.anything(), { propertyId: PROPERTY_ID, excludeScheduledServiceId: SERVICE_ID });
  });

  test('a hard minimum interval is a finding too, worded for the interval', async () => {
    limitedIds.add(DEFAULT_ID);
    checkLimits.mockResolvedValue([{ type: 'min_interval_days', message: 'only 10 days from another application (min 60).', current: 10, max: 60 }]);
    const out = await findings([DEFAULT_ID]);
    expect(out).toEqual([expect.objectContaining({ code: 'application_limit_exceeded', limitType: 'min_interval_days', current: 10, max: 60, message: 'Recorded. The office will review: Default fixture is over its minimum days between applications.' })]);
  });

  test('a default product with no hard count limit is never asked of the audit', async () => {
    expect(await findings([DEFAULT_ID])).toEqual([]);
    expect(checkLimits).not.toHaveBeenCalled();
    // Only product-level hard count limits are audited (the audit method returns nothing else).
    checkLimits.mockResolvedValue([]);
    expect(await findings([CELSIUS_ID])).toEqual([]);
  });

  test('a product whose only hard rows are the bermuda removal step\'s own (program-tagged) is never asked of the audit (codex #6035 r45 P2)', async () => {
    limitedIds.add(DEFAULT_ID);
    programTaggedIds.add(DEFAULT_ID);
    expect(await findings([DEFAULT_ID])).toEqual([]);
    expect(checkLimits).not.toHaveBeenCalled();
  });

  test('EVERY violated hard limit of a product is its own finding (yearly count and minimum interval), each worded for its limit', async () => {
    checkLimits.mockResolvedValue([
      celsiusViolation,
      { type: 'min_interval_days', message: 'only 19 days from another application (min 60).', current: 19, max: 60 },
    ]);
    const out = await findings([CELSIUS_ID]);
    expect(out.map((f) => [f.code, f.limitType, f.current, f.max])).toEqual([
      ['application_limit_exceeded', 'annual_max_apps', 2, 2],
      ['application_limit_exceeded', 'min_interval_days', 19, 60],
    ]);
    expect(out.map((f) => f.message)).toEqual([
      'Recorded. The office will review: Celsius WG is over its yearly application limit.',
      'Recorded. The office will review: Celsius WG is over its minimum days between applications.',
    ]);
  });

  test('the v13 caps that live in code (Arena, Certainty, Blindside) are audited even though no limit row is stored for them', async () => {
    const ARENA_ID = '00000000-0000-4000-8000-000000000303';
    catalogRows.push({ id: ARENA_ID, name: 'Arena 50 WDG' });
    checkLimits.mockResolvedValue([{ type: 'annual_max_apps', message: 'x', current: 2, max: 2 }]);
    expect(limitedIds.has(ARENA_ID)).toBe(false);
    expect(await findings([ARENA_ID])).toEqual([expect.objectContaining({ code: 'application_limit_exceeded', productName: 'Arena 50 WDG' })]);
    expect(checkLimits).toHaveBeenCalledTimes(1);
  });

  test('a lawn visit with the gate off and an empty list read nothing', async () => {
    delete process.env.GATE_LAWN_V13;
    expect(await findings([CELSIUS_ID])).toEqual([]);
    process.env.GATE_LAWN_V13 = 'true';
    expect(await findings([])).toEqual([]);
    expect(queried).toEqual([]);
    expect(checkLimits).not.toHaveBeenCalled();
  });

  test('a limits read that fails is a finding, never a refusal: application_limit_check_unavailable', async () => {
    checkLimits.mockRejectedValue(new Error('read failed'));
    expect(await findings([CELSIUS_ID])).toEqual([expect.objectContaining({
      code: 'application_limit_check_unavailable', productId: CELSIUS_ID,
      message: 'Recorded. The office will review: product limits could not be checked for this visit.',
    })]);
    // The closeout itself still passes this point.
    passed(await completePastLimits([applied(CELSIUS_ID)]));
  });

  test('a failed batch read is one unavailable finding', async () => {
    db.mockImplementation(() => { throw new Error('synthetic outage'); });
    expect(await findings([CELSIUS_ID])).toEqual([expect.objectContaining({ code: 'application_limit_check_unavailable' })]);
  });

  test('two batched reads whatever the list: unknown, malformed and duplicate ids cost no per-id query', async () => {
    const unknown = Array.from({ length: 50 }, (_, i) => `00000000-0000-4000-8000-${String(i + 3000).padStart(12, '0')}`);
    const out = await findings([...unknown, 'not-a-uuid', CELSIUS_ID, CELSIUS_ID, DEFAULT_ID, null]);
    expect(out).toHaveLength(1);
    expect(queried).toEqual(['products_catalog', 'product_limits']);
    expect(checkLimits).toHaveBeenCalledTimes(1);
    queried.length = 0;
    expect(await findings(['00000000-0000-4000-8000-000000009999'])).toEqual([]);
    expect(queried).toEqual(['products_catalog']);
  });
});

describe('closeout: a spot application is audited at its place (GATE_LAWN_TROUBLE_AREAS)', () => {
  const record = { id: 'record-1', service_date: etDateString() };
  // The ledger lookup answers `rows`; every other table is the suite's mocked database.
  const placedLedger = (rows) => (table) => (table === 'property_application_history'
    ? { where: () => ({ whereNull: () => ({ whereNotNull: () => ({ distinct: async (...columns) => { placedLedger.columns = columns; return rows; } }) }) }) }
    : db(table));

  test('the place of the recorded product is handed to the audit; a product with none is audited on the lawn', async () => {
    process.env.GATE_LAWN_SPOT_RULES = 'true';
    process.env.GATE_LAWN_TROUBLE_AREAS = 'true'; process.env.GATE_LAWN_TREATMENT_GUIDE = 'true';
    try {
      const database = placedLedger([{ product_id: CELSIUS_ID, treated_place: 'back' }, { product_id: DEFAULT_ID, treated_place: null }]);
      limitedIds.add(DEFAULT_ID);
      await recordedProductLimitFindings({ svc: service, record, database });
      expect(placedLedger.columns).toEqual(['product_id', 'treated_place', 'treated_places']);
      expect(checkLimits).toHaveBeenCalledWith(service.customer_id, CELSIUS_ID, expect.any(String), expect.anything(), { propertyId: PROPERTY_ID, excludeScheduledServiceId: SERVICE_ID, place: 'back' });
      expect(checkLimits).toHaveBeenCalledWith(service.customer_id, DEFAULT_ID, expect.any(String), expect.anything(), { propertyId: PROPERTY_ID, excludeScheduledServiceId: SERVICE_ID });
    } finally { delete process.env.GATE_LAWN_SPOT_RULES; delete process.env.GATE_LAWN_TROUBLE_AREAS; delete process.env.GATE_LAWN_TREATMENT_GUIDE; }
  });

  test('one application on two places is audited at each, and a limit it breaks at both is one finding', async () => {
    process.env.GATE_LAWN_SPOT_RULES = 'true';
    process.env.GATE_LAWN_TROUBLE_AREAS = 'true'; process.env.GATE_LAWN_TREATMENT_GUIDE = 'true';
    try {
      // A ledger row names its places as a list; a second row of the same product (another spot) adds its place; the list wins over the single column.
      const database = placedLedger([
        { product_id: CELSIUS_ID, treated_place: 'back', treated_places: ['back', 'front'] },
        { product_id: CELSIUS_ID, treated_place: 'left_side', treated_places: null },
      ]);
      const out = await recordedProductLimitFindings({ svc: service, record, database });
      for (const place of ['back', 'front', 'left_side']) {
        expect(checkLimits).toHaveBeenCalledWith(service.customer_id, CELSIUS_ID, expect.any(String), expect.anything(), { propertyId: PROPERTY_ID, excludeScheduledServiceId: SERVICE_ID, place });
      }
      expect(checkLimits).toHaveBeenCalledTimes(3);
      expect(out.filter((finding) => finding.limitType === 'annual_max_apps')).toHaveLength(1);
    } finally { delete process.env.GATE_LAWN_SPOT_RULES; delete process.env.GATE_LAWN_TROUBLE_AREAS; delete process.env.GATE_LAWN_TREATMENT_GUIDE; }
  });

  test('gate off: the ledger is read for the product ids alone and the audit gets no place', async () => {
    const database = placedLedger([{ product_id: CELSIUS_ID }]);
    await recordedProductLimitFindings({ svc: service, record, database });
    expect(placedLedger.columns).toEqual(['product_id']);
    expect(checkLimits).toHaveBeenCalledWith(service.customer_id, CELSIUS_ID, expect.any(String), expect.anything(), { propertyId: PROPERTY_ID, excludeScheduledServiceId: SERVICE_ID });
  });
});

describe('the findings path never goes quiet', () => {
  const record = { id: 'record-1', service_date: etDateString() };
  const unavailable = [expect.objectContaining({ code: 'application_limit_check_unavailable', message: 'Recorded. The office will review: product limits could not be checked for this visit.' })];

  test('a failed ledger lookup is the unavailable finding (eligible lawn visit, gate on), not a silent log', async () => {
    const failing = jest.fn(() => { throw new Error('ledger lookup failed'); });
    expect(await recordedProductLimitFindings({ svc: service, record, database: failing })).toEqual(unavailable);
    expect(failing).toHaveBeenCalledWith('property_application_history');
  });

  test('a ledger lookup that returns nothing means nothing was recorded: no finding', async () => {
    const empty = () => ({ where: () => ({ whereNull: () => ({ whereNotNull: () => ({ distinct: async () => [] }) }) }) });
    expect(await recordedProductLimitFindings({ svc: service, record, database: empty })).toEqual([]);
  });

  test('a lawn visit with the gate off stays quiet', async () => {
    const failing = jest.fn(() => { throw new Error('ledger lookup failed'); });
    delete process.env.GATE_LAWN_V13;
    expect(await recordedProductLimitFindings({ svc: service, record, database: failing })).toEqual([]);
    expect(failing).not.toHaveBeenCalled();
  });

  test('a bell that is not recorded (notifyAdmin returns null) is logged, never thrown', async () => {
    const notify = jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValue(null);
    const logger = require('../services/logger');
    await expect(notifyOfficeOfLimitFindings({ svc: service, record, findings: [{ code: 'application_limit_check_unavailable', productId: null }] })).resolves.toBeUndefined();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/bell NOT recorded for record record-1/));
  });
});

// Codex round 18 P1 on #6135: a Tree & Shrub or pest host that carries a chemical area add-on was never audited (the audit returned
// early for a non-lawn host and needed GATE_LAWN_V13). When a row of the closeout is tagged to an add-on the audit runs for the
// products of the tagged rows whatever the host's line and the gate; a host with no add-on row behaves exactly as before.
describe('closeout: an add-on row on a non-lawn host (or with GATE_LAWN_V13 off) is audited', () => {
  const OTHER_ID = '00000000-0000-4000-8000-000000000303';
  // The ledger lookup and the tagged-row lookup the recorded path adds, ahead of the module's own catalog and limit mocks.
  const withLedger = (ledgerIds, taggedIds, queries = []) => (table) => {
    queries.push(table);
    if (table === 'property_application_history') {
      return { where: () => ({ whereNull: () => ({ whereNotNull: () => ({ distinct: async () => ledgerIds.map((id) => ({ product_id: id })) }) }) }) };
    }
    if (table === 'service_products') {
      return {
        columnInfo: async () => ({ area_addon_key: {} }),
        where: () => ({ whereNotNull: () => ({ whereNotNull: () => ({ select: async () => taggedIds.map((id) => ({ product_id: id })) }) }) }),
      };
    }
    return db(table);
  };
  const record = { id: 'record-1', service_date: etDateString() };
  beforeEach(() => { limitedIds.add(OTHER_ID); catalogRows.push({ id: OTHER_ID, name: 'Other limited' }); });

  test.each([
    ['a Tree & Shrub host', 'Tree & Shrub Care', true],
    ['a pest host', 'Quarterly Pest Control', true],
    ['a lawn host with GATE_LAWN_V13 off', 'Every 6 Weeks Lawn Care Service', false],
  ])('%s: the tagged row\'s product is audited', async (_label, serviceType, gate) => {
    if (!gate) delete process.env.GATE_LAWN_V13;
    service.service_type = serviceType;
    const out = await submittedProductLimitFindings({ svc: service, productIds: [CELSIUS_ID], database: db, addOnRows: true });
    expect(out).toEqual([expect.objectContaining({ code: 'application_limit_exceeded', productId: CELSIUS_ID, limitType: 'annual_max_apps' })]);
    expect(checkLimits).toHaveBeenCalledTimes(1);
  });

  test('recorded path on a lawn visit with the gate off: only the products of the TAGGED rows are audited, a host program row is not', async () => {
    delete process.env.GATE_LAWN_V13;
    const queries = [];
    // The host's own limited product (OTHER) and the add-on's product (CELSIUS) are both in the ledger; only CELSIUS is tagged.
    const out = await recordedProductLimitFindings({ svc: service, record, database: withLedger([CELSIUS_ID, OTHER_ID], [CELSIUS_ID], queries), addOnRows: true });
    expect(out).toEqual([expect.objectContaining({ productId: CELSIUS_ID })]);
    expect(checkLimits).toHaveBeenCalledTimes(1);
    expect(checkLimits).toHaveBeenCalledWith(service.customer_id, CELSIUS_ID, expect.anything(), expect.anything(), expect.objectContaining({ addOnRows: true }));
    expect(queries).toContain('service_products');
  });

  // Owner 2026-12-26: technicians are not warned before the spray, so the office hears of every visit's own products.
  test.each(['Quarterly Pest Control', 'Tree & Shrub Care', 'Mosquito Control'])('recorded path on a %s visit: its own products are audited, add-on or not', async (type) => {
    service.service_type = type;
    const queries = [];
    const out = await recordedProductLimitFindings({ svc: service, record, database: withLedger([CELSIUS_ID], [], queries), addOnRows: false });
    expect(out).toEqual([expect.objectContaining({ productId: CELSIUS_ID })]);
    expect(queries).not.toContain('service_products');
  });

  test('recorded path on a lawn visit with the gate off and no add-on row: no ledger query at all', async () => {
    delete process.env.GATE_LAWN_V13;
    const queries = [];
    expect(await recordedProductLimitFindings({ svc: service, record, database: withLedger([CELSIUS_ID], [], queries), addOnRows: false })).toEqual([]);
    expect(queries).toEqual([]);
  });

  test('a lawn host under the gate keeps auditing every product it recorded (the tagged lookup is not made)', async () => {
    const queries = [];
    const out = await recordedProductLimitFindings({ svc: service, record, database: withLedger([CELSIUS_ID], [], queries), addOnRows: false });
    expect(out).toEqual([expect.objectContaining({ productId: CELSIUS_ID })]);
    expect(queries).not.toContain('service_products');
  });
});

describe('the raw products array is capped at the closeout entry', () => {
  test('more than 200 entries is a 400 before the claim, a lookup or any write; 200 is fine', async () => {
    const many = Array.from({ length: 201 }, () => applied(DEFAULT_ID));
    expect(await complete(many)).toMatchObject({ status: 400, body: { code: 'too_many_submitted_products', max: 200 } });
    expect(attempts.claimCompletionAttempt).not.toHaveBeenCalled();
    expect(queried).toEqual([]);
    expect(rawProductsTooManyPayload(many.slice(0, 200))).toBeNull();
    expect(rawProductsTooManyPayload(undefined)).toBeNull();
    expect(rawProductsTooManyPayload(many)).toMatchObject({ code: 'too_many_submitted_products' });
  });
});

describe('the office notification for a finding (raised through the admin alert composer)', () => {
  const record = { id: 'record-1' };
  const over = { code: 'application_limit_exceeded', productId: CELSIUS_ID, productName: 'Celsius WG', limitType: 'annual_max_apps', current: 2, max: 2 };
  const notifyFor = () => jest.spyOn(require('../services/notification-service'), 'notifyAdmin').mockResolvedValue({ id: 'n1' });

  test('each finding is a needs-you alert with area, headline, why, link, subject, done-when and who; the dedupe key is per record + code + product + limit type', async () => {
    const notify = notifyFor();
    await notifyOfficeOfLimitFindings({ svc: service, record, findings: [over, { code: 'application_limit_check_unavailable', productId: null }] });
    expect(notify).toHaveBeenCalledTimes(2);
    const [category, headline, why, opts] = notify.mock.calls[0];
    expect(category).toBe('service');
    expect(headline).toBe('Schedule — review Celsius WG over its limit');
    expect(why).toBe('Celsius WG is over its yearly limit: 2 of 2 already used.');
    expect(opts).toMatchObject({
      bell: true,
      link: `/admin/customers?customerId=${service.customer_id}`,
      dedupeKey: `application-limit-finding:record-1:application_limit_exceeded:${CELSIUS_ID}:annual_max_apps`,
      detail: expect.stringMatching(/Celsius WG was recorded on a .* visit and is over its yearly application limit \(2 of 2 already used\)/),
      metadata: expect.objectContaining({
        area: 'Schedule', severity: 'needs-you', who: 'person', doneWhen: 'limit_overage_reviewed',
        subject: { type: 'visit', id: SERVICE_ID }, code: 'application_limit_exceeded', productName: 'Celsius WG', limitType: 'annual_max_apps',
      }),
    });
    const unavailable = notify.mock.calls[1];
    expect(unavailable[1]).toBe('Schedule — review product limits not checked');
    expect(unavailable[3].dedupeKey).toBe('application-limit-finding:record-1:application_limit_check_unavailable:all:all');
    expect(unavailable[3].metadata).toMatchObject({ doneWhen: 'limits_checked', subject: { type: 'visit', id: SERVICE_ID } });
  });

  test('the alert names the customer, and a name with an initial or a date still leaves the office its alert', async () => {
    const notify = notifyFor();
    const whyFor = async (first_name, last_name) => {
      notify.mockClear();
      await notifyOfficeOfLimitFindings({ svc: { ...service, first_name, last_name }, record, findings: [over] });
      return notify.mock.calls.map(([, , why]) => why);
    };
    expect(await whyFor('Pat', 'Example')).toEqual(['Pat Example: Celsius WG is over its yearly limit: 2 of 2 already used.']);
    expect(await whyFor('J.', 'Fixture')).toEqual(['J Fixture: Celsius WG is over its yearly limit: 2 of 2 already used.']);
    expect(await whyFor('Moved', '2026-12-01')).toEqual(['Celsius WG is over its yearly limit: 2 of 2 already used.']);
  });

  test('a product over both limits rings once per limit type, the interval one worded in days', async () => {
    const notify = notifyFor();
    await notifyOfficeOfLimitFindings({ svc: service, record, findings: [over, { ...over, limitType: 'min_interval_days', current: 19, max: 60 }] });
    expect(notify.mock.calls.map((call) => call[3].dedupeKey)).toEqual([
      `application-limit-finding:record-1:application_limit_exceeded:${CELSIUS_ID}:annual_max_apps`,
      `application-limit-finding:record-1:application_limit_exceeded:${CELSIUS_ID}:min_interval_days`,
    ]);
    expect(notify.mock.calls[1][2]).toBe('Celsius WG: only 19 days since another application, minimum 60.');
    expect(notify.mock.calls[1][3].detail).toMatch(/minimum days between applications \(only 19 days from another application, minimum 60\)/);
  });

  test.each(['Celsius WG', 'Arena 50 WDG', 'Certainty Turf Herbicide', 'Blindside Herbicide', 'LESCO Dimension 0.21% 18-0-10 50% PolyPlus OPTI45 MOP Pre-Emergent Plus Fertilizer'])('%s: the composed alert obeys the notification rule (headline 60, why 110, one sentence), both limits', async (productName) => {
    const notify = notifyFor();
    const logger = require('../services/logger');
    await notifyOfficeOfLimitFindings({ svc: service, record, findings: [
      { ...over, productName }, { ...over, productName, limitType: 'min_interval_days', current: 19, max: 60 },
    ] });
    // In test mode a rule violation throws inside the composer and is logged, never rung: both must ring.
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringMatching(/notification failed/));
    expect(notify).toHaveBeenCalledTimes(2);
    for (const call of notify.mock.calls) {
      expect(call[1].length).toBeLessThanOrEqual(60);
      expect(call[2].length).toBeLessThanOrEqual(110);
    }
  });

  test('an add-on\'s own yearly limit finding obeys the notification rule too and names the add-on\'s limit in its detail', async () => {
    const notify = notifyFor();
    const logger = require('../services/logger');
    const detail = 'Snapshot 2.5TG was applied or booked 1 time at this property in the 12 months up to 2026-10-09 (limit 4 in 12 months, at least 60 days apart). Last on 2026-09-19. The next one is allowed on 2026-11-18.';
    await notifyOfficeOfLimitFindings({ svc: { ...service, service_type: 'Tree & Shrub Care' }, record, findings: [
      { code: 'application_limit_exceeded', productId: 'p-snap', productName: 'LESCO Snapshot 2.5TG Specialty Herbicide Granular Plus', limitType: 'area_addon_yearly_limit', current: 1, max: 4, detail, message: `Recorded. The office will review: ${detail}` },
    ] });
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringMatching(/notification failed/));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1].length).toBeLessThanOrEqual(60);
    expect(notify.mock.calls[0][2]).toMatch(/^LESCO Snapshot 2\.5TG[^.]* is over its add-on yearly limit: 1 before it in 12 months, limit 4\.$/);
    expect(notify.mock.calls[0][2].length).toBeLessThanOrEqual(110);
    expect(notify.mock.calls[0][3].detail).toContain("is over the add-on's yearly limit. Snapshot 2.5TG was applied or booked 1 time");
  });

  test('a 13-0-13 row whose county cap could not be checked rings a needs-you alert with a clear reason, deduped per record and product', async () => {
    const notify = notifyFor();
    const name = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const finding = { code: 'application_limit_exceeded', productId: 'p-orn', productName: name, limitType: 'ornamental_fertilizer_rate_unchecked', reason: 'area_missing', current: null, max: 7.5 };
    await notifyOfficeOfLimitFindings({ svc: { ...service, service_type: 'Tree & Shrub Care' }, record, findings: [finding] });
    expect(notify).toHaveBeenCalledTimes(1);
    const [, headline, why, opts] = notify.mock.calls[0];
    expect(headline).toBe('Schedule — review LESCO 13-0-13 60%… limit not checked');
    expect(why).toBe('LESCO 13-0-13 60%… recorded with no treated sq ft; county cap not checked.');
    expect(why.length).toBeLessThanOrEqual(110);
    expect(headline.length).toBeLessThanOrEqual(60);
    expect(opts.detail).toContain('county limit is 7.5 lb per 1,000 sq ft (0.75 lb per 100 sq ft)');
    expect(opts.detail).toContain('recorded with no treated sq ft; county cap not checked');
    expect(opts.metadata.dedupeKey).toBe('application-limit-finding:record-1:application_limit_exceeded:p-orn:ornamental_fertilizer_rate_unchecked');
  });

  test('the unchecked 13-0-13 findings are done when checked (limits_checked), and a rate-unchecked and a history-unchecked finding on one record ring separately', async () => {
    const notify = notifyFor();
    const name = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const base = { code: 'application_limit_exceeded', productId: 'p-orn', productName: name, current: null, max: 7.5 };
    await notifyOfficeOfLimitFindings({ svc: { ...service, service_type: 'Tree & Shrub Care' }, record, findings: [
      { ...base, limitType: 'ornamental_fertilizer_rate_unchecked', reason: 'area_missing' },
      { ...base, limitType: 'ornamental_fertilizer_history_unchecked', reason: 'history_unavailable' },
      { ...base, limitType: 'ornamental_fertilizer_rate', current: 10 },
    ] });
    expect(notify).toHaveBeenCalledTimes(3);
    const [rateCall, historyCall, overCall] = notify.mock.calls.map((call) => call[3]);
    expect(rateCall.metadata.doneWhen).toBe('limits_checked');
    expect(historyCall.metadata.doneWhen).toBe('limits_checked');
    expect(overCall.metadata.doneWhen).toBe('limit_overage_reviewed');
    expect(new Set([rateCall, historyCall, overCall].map((opts) => opts.metadata.dedupeKey)).size).toBe(3);
    expect(historyCall.metadata.dedupeKey).toBe('application-limit-finding:record-1:application_limit_exceeded:p-orn:ornamental_fertilizer_history_unchecked');
    expect(notify.mock.calls[1][1]).toBe('Schedule — review LESCO 13-0-13 60%… history not checked');
    expect(notify.mock.calls[1][2]).toBe('LESCO 13-0-13 60%… recorded but its history could not be read; 2-a-year and 5-month rules not checked.');
    expect(historyCall.detail).toContain('Check this property\'s 13-0-13 history');
  });

  test('a 13-0-13 whose post-save read failed rings a needs-you alert (limits_checked) with its own dedupe key', async () => {
    const notify = notifyFor();
    const name = 'LESCO 13-0-13 60% PolyPlus Landscape';
    const message = '13-0-13 limits could not be checked for this visit; the office will review.';
    const audit = { code: 'application_limit_exceeded', productName: name, limitType: 'ornamental_fertilizer_audit_unavailable', reason: 'audit_unavailable', current: null, max: 7.5, message };
    await notifyOfficeOfLimitFindings({ svc: { ...service, service_type: 'Lawn Care' }, record, findings: [audit, { ...audit, productId: 'p-orn', limitType: 'ornamental_fertilizer_rate_unchecked', reason: 'area_missing' }] });
    expect(notify).toHaveBeenCalledTimes(2);
    const [, headline, why, opts] = notify.mock.calls[0];
    expect(headline).toBe('Schedule — review LESCO 13-0-13 60%… limits not checked');
    expect(why).toBe('LESCO 13-0-13 60%… limits could not be checked for this visit.');
    expect(opts.metadata.doneWhen).toBe('limits_checked');
    expect(opts.detail).toContain('could not be read back');
    expect(opts.metadata.dedupeKey).toBe('application-limit-finding:record-1:application_limit_exceeded:all:ornamental_fertilizer_audit_unavailable');
    expect(notify.mock.calls[1][3].metadata.dedupeKey).not.toBe(opts.metadata.dedupeKey);
    for (const call of notify.mock.calls) { expect(call[1].length).toBeLessThanOrEqual(60); expect(call[2].length).toBeLessThanOrEqual(110); }
  });

  test('the 13-0-13 rate and history findings obey the notification rule and name the county limit and the reason', async () => {
    const notify = notifyFor();
    const name = 'LESCO 13-0-13 60% PolyPlus Landscape';
    await notifyOfficeOfLimitFindings({ svc: { ...service, service_type: 'Tree & Shrub Care' }, record, findings: [
      { code: 'application_limit_exceeded', productId: 'p-orn', productName: name, limitType: 'ornamental_fertilizer_rate', current: 10, max: 7.5 },
      { code: 'application_limit_exceeded', productId: 'p-orn', productName: name, limitType: 'ornamental_fertilizer_history', current: null, max: null, reason: 'The last 13-0-13 application was less than five months ago.' },
    ] });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0][2]).toBe('LESCO 13-0-13 60%… was applied at 10 lb per 1,000 sq ft, over the 7.5 county limit.');
    expect(notify.mock.calls[0][3].detail).toContain('The county limit is 7.5 lb per 1,000 sq ft (0.75 lb per 100 sq ft, 1 lb of nitrogen per 1,000 sq ft)');
    expect(notify.mock.calls[1][2]).toMatch(/: The last 13-0-13 application was less than five months ago\.$/);
    expect(notify.mock.calls[1][3].detail).toContain('the last 13-0-13 application was less than five months ago. The program allows 2 in 12 months, at least 5 months apart, none June 1 to Sept. 30.');
    for (const call of notify.mock.calls) {
      expect(call[1].length).toBeLessThanOrEqual(60);
      expect(call[2].length).toBeLessThanOrEqual(110);
    }
  });

  test('the closeout calls the 13-0-13 check on every completion (the row is the trigger, not the service line), after the save, with the office notifier', () => {
    const src = require('fs').readFileSync(require.resolve('../services/complete-scheduled-service'), 'utf8');
    const at = src.indexOf('tsOrnamental.flagOrnamentalFertilizer({');
    expect(at).toBeGreaterThan(0);
    // No service-line gate on the line before the call.
    expect(src.slice(at - 120, at)).not.toMatch(/detectServiceLine|tree_shrub/);
    expect(src).toContain('tsOrnamental.flagOrnamentalFertilizer({ svc, record, database: db, advisory: applicationLimitAdvisory, notify: notifyOfficeOfLimitFindings, submittedProductNames, submittedProductIds: payloadProductIds(products) })');
  });

  test('a bell that is not recorded (null) is logged, a failure never throws', async () => {
    const notify = notifyFor();
    notify.mockResolvedValue(null);
    const logger = require('../services/logger');
    await expect(notifyOfficeOfLimitFindings({ svc: service, record, findings: [over] })).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(/bell NOT recorded for record record-1/));
    notify.mockRejectedValue(new Error('bell down'));
    await expect(notifyOfficeOfLimitFindings({ svc: service, record, findings: [over] })).resolves.toBeUndefined();
  });
});
