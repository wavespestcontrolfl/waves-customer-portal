// Tests step B of the Google Local Services lead job (owner 2026-11-23, "do step
// b next"): relabelMatches in services/ads/google-lsa-leads.js and the
// lsaSummary the Ads page reads (services/ads/lsa-summary.js).
// Behavior: a matched call's funnel row is filed as google_lsa only when the
// row is the pipeline's waves_website row FOR THAT CALL; no row -> one is
// created; google_lsa stays; any other source (first touch) and any
// waves_website row without this call's id stay as they are. Everything runs in
// one transaction per lead with the lead locked before its funnel row. A
// database error is logged with the step and code only.
// Regression guarded: a Local Services call counted as an organic website
// call, a web-form lead's channel overwritten, another call's row relabeled.

const mockOps = [];
const mockLsa = { id: 'lsa-1', call_log_id: '11111111-1111-4111-8111-111111111111', lead_id: 'lead-1', customer_id: 'cust-1', lead_created_at: new Date('2026-11-20T19:05:00Z') };
let mockState = {};

function builder(rawTable, inTrx) {
  const table = rawTable.split(' as ')[0]; // 'ad_service_attribution as asa' -> the table
  const b = {};
  const record = (op) => (...args) => { mockOps.push({ table, op, args, trx: inTrx }); return b; };
  for (const op of ['where', 'whereNot', 'whereNull', 'whereNotNull', 'whereIn', 'whereRaw', 'select', 'orderBy', 'limit', 'forUpdate', 'update', 'insert', 'leftJoin']) b[op] = jest.fn(record(op));
  b.returning = jest.fn((...args) => {
    mockOps.push({ table, op: 'returning', args, trx: inTrx });
    const rows = mockState.returning?.[table] || [{ id: 'lsa-src-1', name: 'Google Local Services Ads', source_type: 'google_lsa', channel: 'paid' }];
    return Promise.resolve(rows);
  });
  b.first = jest.fn((...args) => {
    mockOps.push({ table, op: 'first', args, trx: inTrx });
    // Defaults: the lsa_leads row still holds the batch's match; the lead was
    // born from the matched call (CA-1).
    const lockedLsa = () => {
      const keyed = mockOps.filter((o) => o.table === 'lsa_leads' && o.op === 'where' && o.trx && o.args[0]?.id).pop();
      const rows = mockState.rows?.lsa_leads || [mockLsa];
      const hit = rows.find((r) => r.id === keyed?.args[0].id) || mockLsa;
      return { ...hit, match_basis: 'phone_time', relabeled_at: null };
    };
    const v = mockState.first && table in mockState.first ? mockState.first[table] : (table === 'lsa_leads' && inTrx ? lockedLsa() : undefined);
    return Promise.resolve(typeof v === 'function' ? v() : v);
  });
  b.then = (res, rej) => {
    const rows = mockState.rows?.[table] || [];
    return Promise.resolve(rows).then(res, rej);
  };
  return b;
}
const mockDb = jest.fn((table) => builder(table, false));
mockDb.raw = jest.fn((sql) => ({ raw: sql }));
mockDb.schema = { hasTable: jest.fn() };
mockDb.transaction = jest.fn(async (fn) => {
  if (mockState.txError) throw mockState.txError;
  const trx = (table) => builder(table, true);
  trx.raw = mockDb.raw;
  return fn(trx);
});
jest.mock('../models/db', () => mockDb);
jest.mock('../services/logger', () => ({ error: jest.fn(), warn: jest.fn(), info: jest.fn() }));
const mockRecord = jest.fn();
const mockProvenance = jest.fn();
jest.mock('../services/ads/call-attribution', () => ({
  recordCallPpcAttribution: (...a) => mockRecord(...a),
  resolveSourceCallProvenanceLocked: (...a) => mockProvenance(...a),
}));
const mockBridgeStage = jest.fn();
jest.mock('../services/lead-funnel-bridge', () => ({ bridgeLeadFunnelStage: (...a) => mockBridgeStage(...a) }));
jest.mock('google-ads-api', () => ({ GoogleAdsApi: jest.fn(() => ({ Customer: () => ({ query: jest.fn() }) })) }));

const logger = require('../services/logger');
const Leads = require('../services/ads/google-lsa-leads');
const { lsaSummary, lsaSpend, costPerWon } = require('../services/ads/lsa-summary');
const {
  resolveLsaCampaignId,
  linkUnlinkedLsaCampaignRows,
  relabelAction,
  relabelInTransaction,
  relabelMatches,
  LSA_LEAD_SOURCE_NAME,
  CAMPAIGN_LINK_BASIS,
  ensureLsaLeadSource,
  canRepointLeadSource,
  repointLeadInTransaction,
  repointMatchedLeadSources,
} = Leads._private;

const CALL_ID = '11111111-1111-4111-8111-111111111111';
const LSA = mockLsa;
const ops = (table, op, trx) => mockOps.filter((o) => o.table === table && o.op === op && (trx === undefined || o.trx === trx));

beforeEach(() => {
  mockOps.length = 0;
  mockState = {};
  mockRecord.mockReset();
  mockProvenance.mockReset();
  mockProvenance.mockResolvedValue({ sourceCallId: '11111111-1111-4111-8111-111111111111' });
  mockBridgeStage.mockReset();
  mockBridgeStage.mockResolvedValue({ updated: 1 });
  mockDb.mockClear();
  mockDb.transaction.mockClear();
  logger.error.mockClear();
  logger.warn.mockClear();
});

describe('relabelAction (pure)', () => {
  test('no funnel row: create one', () => {
    expect(relabelAction(null, LSA)).toEqual({ type: 'create' });
    expect(relabelAction(undefined, LSA)).toEqual({ type: 'create' });
  });

  test('a google_lsa row stays: already_lsa', () => {
    expect(relabelAction({ lead_source: 'google_lsa', source_call_id: null }, LSA)).toEqual({ type: 'keep', result: 'already_lsa' });
  });

  test('a waves_website row from THIS call is relabeled, remembering where it came from', () => {
    expect(relabelAction({ lead_source: 'waves_website', source_call_id: CALL_ID }, LSA))
      .toEqual({ type: 'relabel', from: 'waves_website', result: 'relabeled' });
  });

  test('a waves_website row from another call or from no call is unproven and untouched', () => {
    expect(relabelAction({ lead_source: 'waves_website', source_call_id: 'other' }, LSA)).toEqual({ type: 'keep', result: 'unproven' });
    expect(relabelAction({ lead_source: 'waves_website', source_call_id: null }, LSA)).toEqual({ type: 'keep', result: 'unproven' });
  });

  test('first touch wins: any other source is kept and named in the result', () => {
    for (const source of ['web_form', 'google_ads', 'referral', 'facebook']) {
      expect(relabelAction({ lead_source: source, source_call_id: CALL_ID }, LSA)).toEqual({ type: 'keep', result: `kept_${source}` });
    }
  });

  test('a long source is cut to 40 characters; a missing source reads kept_none', () => {
    const out = relabelAction({ lead_source: 'x'.repeat(60), source_call_id: null }, LSA);
    expect(out.result).toHaveLength(40);
    expect(out.result.startsWith('kept_xxx')).toBe(true);
    expect(relabelAction({ lead_source: null, source_call_id: null }, LSA).result).toBe('kept_none');
  });
});

describe('relabelInTransaction', () => {
  test('relabel: locks the lead then its funnel row, updates the row and records relabeled_from in one transaction', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: { id: 'a-1', lead_source: 'waves_website', source_call_id: CALL_ID } };
    const out = await relabelInTransaction((t) => builderFor(t), LSA, null);
    expect(out).toEqual({ result: 'relabeled' });
    // lead lock comes before the funnel row lock
    const order = mockOps.filter((o) => o.op === 'forUpdate').map((o) => o.table);
    expect(order).toEqual(['lsa_leads', 'leads', 'ad_service_attribution']);
    const [attr] = ops('ad_service_attribution', 'update', true);
    expect(attr.args[0]).toMatchObject({ lead_source: 'google_lsa', is_paid: true, lead_source_detail: 'Local Services', attribution_basis: 'lsa_lead_match' });
    expect(attr.args[0].updated_at).toBeInstanceOf(Date);
    const [mark] = ops('lsa_leads', 'update', true);
    expect(mark.args[0]).toMatchObject({ relabel_result: 'relabeled', relabeled_from: 'waves_website' });
    expect(mark.args[0].relabeled_at).toBeInstanceOf(Date);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test('keep branches write only the lsa_leads mark (no change to the funnel row)', async () => {
    for (const [row, result, from] of [
      [{ id: 'a', lead_source: 'google_lsa', source_call_id: null }, 'already_lsa', null],
      [{ id: 'a', lead_source: 'waves_website', source_call_id: 'other' }, 'unproven', null],
      [{ id: 'a', lead_source: 'web_form', source_call_id: CALL_ID }, 'kept_web_form', null],
    ]) {
      mockOps.length = 0;
      mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: row };
      const out = await relabelInTransaction((t) => builderFor(t), LSA, null);
      expect(out).toEqual({ result });
      expect(ops('ad_service_attribution', 'update')).toHaveLength(0);
      expect(mockRecord).not.toHaveBeenCalled();
      expect(ops('lsa_leads', 'update')[0].args[0]).toMatchObject({ relabel_result: result, relabeled_from: from });
    }
  });

  test('no funnel row: creates a google_lsa row through the pipeline writer on the transaction, dated by the call', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: undefined };
    mockRecord.mockResolvedValue({ recorded: true });
    const startedAt = new Date('2026-11-20T19:04:00Z');
    const out = await relabelInTransaction((t) => builderFor(t), LSA, startedAt);
    expect(out).toEqual({ result: 'created' });
    const arg = mockRecord.mock.calls[0][0];
    expect(arg).toMatchObject({
      customerId: 'cust-1', leadId: 'lead-1', leadSource: 'google_lsa', isPaid: true,
      leadSourceDetail: 'Local Services', leadDate: startedAt, sourceCallId: CALL_ID, attributionBasis: 'lsa_lead_match',
    });
    expect(typeof arg.dbc).toBe('function');
    expect(ops('lsa_leads', 'update')[0].args[0]).toMatchObject({ relabel_result: 'created', relabeled_from: null });
  });

  test('create falls back to the lead time when the call has no start', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' } };
    mockRecord.mockResolvedValue({ recorded: true });
    await relabelInTransaction((t) => builderFor(t), LSA, null);
    expect(mockRecord.mock.calls[0][0].leadDate).toBe(LSA.lead_created_at);
  });

  test('create refused for a transient reason: nothing is marked, so the next run retries', async () => {
    for (const reason of ['no_customer', 'no_lead', 'error', undefined]) {
      mockOps.length = 0;
      mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' } };
      mockRecord.mockResolvedValue({ recorded: false, reason });
      const out = await relabelInTransaction((t) => builderFor(t), LSA, null);
      expect(out).toEqual({ retry: reason || 'not_recorded' });
      expect(ops('lsa_leads', 'update')).toHaveLength(0);
    }
  });

  test('create refused because the lead\'s row is not provably this call\'s: final, marked unproven with the code', async () => {
    for (const reason of ['other_source', 'other_call', 'unprovenanced_row', 'web_attributed']) {
      mockOps.length = 0;
      mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' } };
      mockRecord.mockResolvedValue({ recorded: false, reason });
      const out = await relabelInTransaction((t) => builderFor(t), LSA, null);
      expect(out).toEqual({ result: 'unproven' });
      const [mark] = ops('lsa_leads', 'update', true);
      expect(mark.args[0]).toMatchObject({ relabel_result: 'unproven', relabeled_from: reason });
      expect(mark.args[0].relabeled_at).toBeInstanceOf(Date);
      expect(ops('ad_service_attribution', 'update')).toHaveLength(0);
    }
  });

  test('a lead that is gone: retry, no write', async () => {
    mockState.first = { leads: undefined };
    const out = await relabelInTransaction((t) => builderFor(t), LSA, null);
    expect(out).toEqual({ retry: 'no_lead' });
    expect(mockOps.some((o) => o.table === 'ad_service_attribution')).toBe(false);
    expect(mockRecord).not.toHaveBeenCalled();
  });
});

// A transaction handle for tests that call relabelInTransaction directly.
function builderFor(table) { return builder(table, true); }

describe('relabelMatches', () => {
  test('reads only phone_time matches with every id, not yet done, and handles each lead in its own transaction', async () => {
    mockState.rows = {
      lsa_leads: [LSA, { ...LSA, id: 'lsa-2', call_log_id: 'call-2', lead_id: 'lead-2' }],
      call_log: [{ id: CALL_ID, twilio_call_sid: 'CA-1', created_at: new Date('2026-11-20T19:04:00Z'), metadata: {}, duration_seconds: 60 }],
    };
    mockState.first = { leads: { id: 'x', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: { id: 'a', lead_source: 'google_lsa' } };
    const counts = await relabelMatches();
    expect(mockDb.transaction).toHaveBeenCalledTimes(2);
    expect(counts).toEqual({ relabeled: 0, created: 0, kept: 2, retry: 0, failed: 0 });
    const wheres = ops('lsa_leads', 'where').map((o) => o.args);
    expect(wheres[0][0]).toEqual({ match_basis: 'phone_time' });
    expect(ops('lsa_leads', 'whereNotNull').map((o) => o.args[0]).sort()).toEqual(['call_log_id', 'customer_id', 'lead_id']);
    expect(ops('lsa_leads', 'whereNull').map((o) => o.args[0])).toEqual(['relabeled_at']);
    const since = wheres.find((a) => a[0] === 'lead_created_at');
    const ageDays = (Date.now() - since[2].getTime()) / 86400000;
    expect(since[1]).toBe('>=');
    expect(ageDays).toBeGreaterThan(89.9);
    expect(ageDays).toBeLessThan(90.1);
    // the call read is keyed by id
    expect(ops('call_log', 'whereIn')[0].args[0]).toBe('id');
  });

  test('nothing to do: no call_log read, no transaction', async () => {
    mockState.rows = { lsa_leads: [] };
    expect(await relabelMatches()).toEqual({ relabeled: 0, created: 0, kept: 0, retry: 0, failed: 0 });
    expect(mockDb.transaction).not.toHaveBeenCalled();
    expect(ops('call_log', 'whereIn')).toHaveLength(0);
  });

  test('counts relabeled, created and retry leads', async () => {
    mockState.rows = { lsa_leads: [LSA], call_log: [{ id: CALL_ID, twilio_call_sid: 'CA-1', created_at: new Date('2026-11-20T19:04:00Z') }] };
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: { id: 'a', lead_source: 'waves_website', source_call_id: CALL_ID } };
    expect((await relabelMatches()).relabeled).toBe(1);

    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' } };
    mockRecord.mockResolvedValueOnce({ recorded: true });
    expect((await relabelMatches()).created).toBe(1);

    mockRecord.mockResolvedValueOnce({ recorded: false, reason: 'no_customer' });
    const counts = await relabelMatches();
    expect(counts.retry).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no_customer'));

    mockRecord.mockResolvedValueOnce({ recorded: false, reason: 'other_source' });
    const final = await relabelMatches();
    expect(final).toMatchObject({ kept: 1, retry: 0 });
  });

  test('a database error is logged as step, code and table only, counted, and the next lead still runs', async () => {
    mockState.rows = { lsa_leads: [LSA, { ...LSA, id: 'lsa-2', lead_id: 'lead-2' }], call_log: [] };
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: { id: 'a', lead_source: 'google_lsa' } };
    mockDb.transaction.mockImplementationOnce(async () => {
      throw Object.assign(new Error('duplicate key value violates unique constraint, Key (consumer_phone)=(+19415550142)'), { code: '23505', table: 'ad_service_attribution' });
    });
    const counts = await relabelMatches();
    expect(counts).toMatchObject({ failed: 1, kept: 1 });
    const logged = logger.error.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).toContain('step relabel');
    expect(logged).toContain('code 23505');
    expect(logged).not.toContain('19415550142');
  });
});

describe('lsaSummary', () => {
  const campaigns = [
    { campaign_type: 'google_lsa', last30d: { spend: 70.005 } },
    { campaign_type: 'google_lsa', last30d: { spend: 30 } },
    { campaign_type: 'SEARCH', last30d: { spend: 999 } },
  ];

  test('lsaSpend counts only Local Services campaign rows; costPerWon is null with nothing booked', () => {
    expect(lsaSpend(campaigns)).toBe(100.01);
    expect(lsaSpend(undefined)).toBe(0);
    expect(costPerWon(100, 0)).toBeNull();
    expect(costPerWon(100, 3)).toBe(33.33);
  });

  test('builds the numbers over [since, until) Eastern days', async () => {
    mockDb.schema.hasTable.mockResolvedValue(true);
    mockState.first = {
      lsa_leads: { leads: '4', charged: '3', matched: '3' },
      ad_service_attribution: { booked: '2', recurring: '1' },
    };
    const out = await lsaSummary(campaigns, { since: '2026-10-24', until: '2026-11-23' });
    expect(out).toEqual({
      leads: 4, charged: 3, matched: 3, calls: 0, messages: 0, bookings: 0,
      booked: 2, recurring: 1, spend: 100.01, costPerWon: 50.01,
    });
    const created = ops('lsa_leads', 'where').map((o) => o.args);
    expect(created[0][0]).toBe('lead_created_at');
    expect(created[0][2].toISOString()).toBe('2026-10-24T04:00:00.000Z');
    expect(created[1][2].toISOString()).toBe('2026-11-23T05:00:00.000Z');
    expect(ops('ad_service_attribution', 'where')[0].args[0]).toEqual({ 'asa.lead_source': 'google_lsa' });
    expect(ops('ad_service_attribution', 'whereIn')[0].args).toEqual(['asa.funnel_stage', ['booked', 'completed']]);
    const sql = mockDb.raw.mock.calls.map((c) => c[0]).join('\n');
    expect(sql).toContain("credit_state, '') <> 'CREDITED'");
    expect(sql).toContain("match_basis IN ('phone_time', 'phone_customer')");
    expect(sql).toContain('asa.is_recurring IS TRUE');
  });

  test('booked and recurring go through the caller\'s lead exclusions; the lead count does not', async () => {
    mockDb.schema.hasTable.mockResolvedValue(true);
    mockState.first = { lsa_leads: { leads: '1', charged: '0', matched: '0' }, ad_service_attribution: { booked: '1', recurring: '0' } };
    const excludeRows = jest.fn((qb) => qb);
    await lsaSummary(campaigns, { since: '2026-10-24', until: '2026-11-23', excludeRows });
    expect(excludeRows).toHaveBeenCalledTimes(1);
    expect(mockDb.mock.calls.map((c) => c[0])).toContain('ad_service_attribution as asa');
  });

  test('no booked jobs: costPerWon is null', async () => {
    mockDb.schema.hasTable.mockResolvedValue(true);
    mockState.first = { lsa_leads: { leads: '1', charged: '1', matched: '0' }, ad_service_attribution: { booked: '0', recurring: '0' } };
    const out = await lsaSummary(campaigns, { since: '2026-10-24', until: '2026-11-23' });
    expect(out.booked).toBe(0);
    expect(out.costPerWon).toBeNull();
  });

  test('P1-4: when metadata.performance_max_present is true on an LSA campaign, costPerWon is nulled and flagged', async () => {
    mockDb.schema.hasTable.mockResolvedValue(true);
    mockState.first = { lsa_leads: { leads: '4', charged: '3', matched: '3' }, ad_service_attribution: { booked: '2', recurring: '1' } };
    const pmaxCampaigns = [
      { campaign_type: 'google_lsa', last30d: { spend: 100 }, metadata: { lsa_customer_id: '7636809139', performance_max_present: true } },
    ];
    const out = await lsaSummary(pmaxCampaigns, { since: '2026-10-24', until: '2026-11-23' });
    expect(out.costPerWon).toBeNull();
    expect(out.performanceMaxPresent).toBe(true);
    expect(out.cplUnavailableReason).toMatch(/Performance Max/i);
  });

  test('a missing table returns null and a failed read returns null without a row value in the log', async () => {
    mockDb.schema.hasTable.mockResolvedValue(false);
    expect(await lsaSummary(campaigns, { since: '2026-10-24', until: '2026-11-23' })).toBeNull();

    mockDb.schema.hasTable.mockRejectedValue(Object.assign(new Error('boom (+19415550142)'), { code: '42P01' }));
    expect(await lsaSummary(campaigns, { since: '2026-10-24', until: '2026-11-23' })).toBeNull();
    const logged = logger.warn.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).toContain('42P01');
    expect(logged).not.toContain('19415550142');
  });
});

// The exclusion fragment the campaigns route hands to lsaSummary is the one the
// dashboard's channel ROI uses (admin-ads.js applyAttributionExclusions).
describe('the route\'s lead exclusions', () => {
  test('soft-deleted leads and the internal test name drop out, through left joins', () => {
    jest.isolateModules(() => {
      jest.doMock('../middleware/admin-auth', () => ({ adminAuthenticate: (q, r, n) => n(), requireAdmin: (q, r, n) => n() }));
      const { applyAttributionExclusions, LSA_SUMMARY_EXCLUDE } = require('../routes/admin-ads');
      const calls = [];
      const qb = {};
      for (const m of ['leftJoin', 'whereRaw']) qb[m] = (...a) => { calls.push([m, ...a]); return qb; };
      expect(applyAttributionExclusions(qb, LSA_SUMMARY_EXCLUDE)).toBe(qb);
      expect(calls.filter((c) => c[0] === 'leftJoin').map((c) => c[1])).toEqual(['leads as l', 'customers as c']);
      const raws = calls.filter((c) => c[0] === 'whereRaw').map((c) => c[1]).join('\n');
      expect(raws).toContain('l.deleted_at IS NULL');
      expect(raws).toContain("LOWER(COALESCE(l.first_name, '')");
      expect(raws).toContain("LOWER(COALESCE(c.first_name, '')");
      expect(LSA_SUMMARY_EXCLUDE.internalNames).toEqual(require('../services/internal-test-customers').INTERNAL_TEST_CUSTOMERS);
    });
  });
});

describe('pre-push audit guards (step B)', () => {
  test('the match moved since the batch read: nothing is written, the lead retries', async () => {
    mockState.first = { lsa_leads: { ...LSA, lead_id: 'lead-9', match_basis: 'phone_time', relabeled_at: null } };
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ retry: 'match_changed' });
    expect(ops('lsa_leads', 'update', true)).toHaveLength(0);
    expect(ops('leads', 'forUpdate', true)).toHaveLength(0);
  });

  test('the lead now belongs to another customer: the lead retries', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-9', twilio_call_sid: 'CA-1' } };
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ retry: 'customer_changed' });
    expect(ops('lsa_leads', 'update', true)).toHaveLength(0);
  });

  test('no funnel row and the lead was not born from this call: no row is created (first touch)', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-OLDER' } };
    mockProvenance.mockResolvedValueOnce({ sourceCallId: 'older-call' });
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ result: 'unproven' });
    expect(mockRecord).not.toHaveBeenCalled();
    const [mark] = ops('lsa_leads', 'update', true);
    expect(mark.args[0]).toMatchObject({ relabel_result: 'unproven', relabeled_from: 'lead_not_from_call' });
  });

  test('a writer error counts as a failure, not a wait', async () => {
    mockState.rows = { lsa_leads: [LSA], call_log: [{ id: CALL_ID, twilio_call_sid: 'CA-1', created_at: new Date('2026-11-20T19:04:00Z') }] };
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' } };
    mockRecord.mockResolvedValueOnce({ recorded: false, reason: 'error' });
    expect(await relabelMatches()).toMatchObject({ failed: 1, retry: 0 });
  });
});

describe('Codex r1 on #8387', () => {
  test('a call the processor rejected never regains credit: no row, no relabel, marked unproven', async () => {
    for (const row of [undefined, { id: 'a', lead_source: 'waves_website', source_call_id: CALL_ID }]) {
      mockOps.length = 0;
      mockRecord.mockReset();
      mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: row, call_log: { metadata: { no_attribution: true } } };
      mockProvenance.mockResolvedValueOnce({ refusedReason: 'call_rejected' });
      expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ result: 'unproven' });
      expect(mockRecord).not.toHaveBeenCalled();
      expect(ops('ad_service_attribution', 'update', true)).toHaveLength(0);
      expect(ops('lsa_leads', 'update', true)[0].args[0]).toMatchObject({ relabel_result: 'unproven', relabeled_from: 'call_rejected' });
    }
  });

  test('a call still being processed waits for the next run', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' } };
    mockProvenance.mockResolvedValueOnce({ refusedReason: 'call_unsettled' });
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ retry: 'call_unsettled' });
    expect(ops('lsa_leads', 'update', true)).toHaveLength(0);
  });

  test('the proof runs on the locked lead, inside the transaction', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: { id: 'a', lead_source: 'google_lsa' } };
    await relabelInTransaction((t) => builderFor(t), LSA, null);
    expect(mockProvenance).toHaveBeenCalledWith(expect.any(Function), { leadId: 'lead-1', twilioCallSid: 'CA-1' });
  });

  test('a created row replays the lead\'s current status through the stage bridge', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1', status: 'won' } };
    mockRecord.mockResolvedValueOnce({ recorded: true });
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ result: 'created' });
    expect(mockBridgeStage).toHaveBeenCalledWith('lead-1', 'won', expect.any(Function));
  });

  test('a relabel does not replay (the row already carries its stage)', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1', status: 'won' }, ad_service_attribution: { id: 'a', lead_source: 'waves_website', source_call_id: CALL_ID } };
    await relabelInTransaction((t) => builderFor(t), LSA, null);
    expect(mockBridgeStage).not.toHaveBeenCalled();
  });
});

describe('RECURRING counts plan members from booking (Codex r1 P2)', () => {
  test('the recurring count joins the customer and uses the shared member rule', async () => {
    mockDb.schema.hasTable.mockResolvedValue(true);
    mockState.first = { lsa_leads: { leads: '1', charged: '0', matched: '1' }, ad_service_attribution: { booked: '1', recurring: '1' } };
    await lsaSummary([], { since: '2026-10-24', until: '2026-11-23' });
    expect(ops('ad_service_attribution', 'leftJoin')[0].args).toEqual(['customers as lsa_mc', 'lsa_mc.id', 'asa.customer_id']);
    const sql = mockDb.raw.mock.calls.map((c) => c[0]).find((q) => /AS recurring/.test(q));
    expect(sql).toContain('asa.is_recurring IS TRUE OR');
    expect(sql).toContain('lsa_mc.waveguard_tier');
    expect(sql).toContain('lsa_mc.monthly_rate');
  });
});

describe('pre-push audit r3 (step B)', () => {
  test('call_rejected without the durable verdict (a reprocess holds the call) waits', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, call_log: { metadata: {} } };
    mockProvenance.mockResolvedValueOnce({ refusedReason: 'call_rejected' });
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ retry: 'call_processing' });
    expect(ops('lsa_leads', 'update', true)).toHaveLength(0);
  });

  test('a lead with no owner now waits; no paid row is created', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: null, twilio_call_sid: 'CA-1' } };
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null)).toEqual({ retry: 'customer_changed' });
    expect(mockRecord).not.toHaveBeenCalled();
  });

  test('a failed stage replay throws so the new row rolls back', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1', status: 'won' } };
    mockRecord.mockResolvedValueOnce({ recorded: true });
    mockBridgeStage.mockResolvedValueOnce({ updated: 0, reason: 'error' });
    await expect(relabelInTransaction((t) => builderFor(t), LSA, null)).rejects.toMatchObject({ code: 'stage_replay' });
    expect(ops('lsa_leads', 'update', true)).toHaveLength(0);
  });
});

describe('Step C: repointMatchedLeadSources (Leads screen source)', () => {
  const OFFICE_SRC_ID = 'src-bradenton-office';
  const LSA_SRC_ID = 'src-google-lsa';
  const officeIds = new Set([OFFICE_SRC_ID]);
  const callLead = (over = {}) => ({
    id: 'lead-1',
    customer_id: 'cust-1',
    twilio_call_sid: 'CA-1',
    lead_source_id: OFFICE_SRC_ID,
    first_contact_channel: 'call',
    lead_type: 'inbound_call',
    extracted_data: null,
    deleted_at: null,
    ...over,
  });

  test('canRepointLeadSource only allows call-origin leads with empty or office source and no persisted evidence', () => {
    expect(canRepointLeadSource(callLead(), officeIds, LSA_SRC_ID)).toBe(true);
    expect(canRepointLeadSource(callLead({ lead_source_id: null }), officeIds, LSA_SRC_ID)).toBe(true);
    expect(canRepointLeadSource(callLead({ lead_source_id: LSA_SRC_ID }), officeIds, LSA_SRC_ID)).toBe(false);
    expect(canRepointLeadSource(callLead({ lead_source_id: 'manual-referral-src' }), officeIds, LSA_SRC_ID)).toBe(false);
    expect(canRepointLeadSource(callLead({ deleted_at: new Date() }), officeIds, LSA_SRC_ID)).toBe(false);
    expect(canRepointLeadSource(callLead({ first_contact_channel: 'form', lead_type: 'quote_wizard' }), officeIds, LSA_SRC_ID)).toBe(false);
    expect(canRepointLeadSource(callLead({
      extracted_data: { source_evidence: { kind: 'website', label: 'Website', basis: 'Observed visit.' } },
    }), officeIds, LSA_SRC_ID)).toBe(false);
  });

  test('ensureLsaLeadSource returns existing active phone-less google_lsa row without a transaction', async () => {
    const existing = { id: LSA_SRC_ID, name: LSA_LEAD_SOURCE_NAME, source_type: 'google_lsa', channel: 'paid' };
    mockState.first = { lead_sources: existing };
    const out = await ensureLsaLeadSource();
    expect(out).toEqual(existing);
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  test('ensureLsaLeadSource creates the phone-less row under an advisory lock when missing', async () => {
    mockState.first = { lead_sources: undefined };
    const created = { id: LSA_SRC_ID, name: LSA_LEAD_SOURCE_NAME, source_type: 'google_lsa', channel: 'paid' };
    mockState.returning = { lead_sources: [created] };
    const out = await ensureLsaLeadSource();
    expect(out).toEqual(created);
    expect(mockDb.transaction).toHaveBeenCalledTimes(1);
    expect(mockDb.raw).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock(hashtext(?))', [`lead_source:${LSA_LEAD_SOURCE_NAME}`]);
    const [ins] = ops('lead_sources', 'insert', true);
    expect(ins.args[0]).toMatchObject({
      name: LSA_LEAD_SOURCE_NAME,
      source_type: 'google_lsa',
      channel: 'paid',
      cost_type: 'paid',
      twilio_phone_number: null,
      is_active: true,
    });
  });

  test('repointLeadInTransaction locks in order and repoints leads.lead_source_id when funnel row is proven google_lsa', async () => {
    mockState.first = {
      lsa_leads: { lead_id: 'lead-1', customer_id: 'cust-1', call_log_id: CALL_ID, match_basis: 'phone_time', relabel_result: 'created' },
      leads: callLead(),
      ad_service_attribution: { id: 'attr-1', lead_source: 'google_lsa', source_call_id: CALL_ID },
    };
    const out = await repointLeadInTransaction((t) => builderFor(t), { ...LSA, relabel_result: 'created' }, LSA_SRC_ID, officeIds);
    expect(out).toEqual({ repointed: true });
    const order = mockOps.filter((o) => o.op === 'forUpdate').map((o) => o.table);
    expect(order).toEqual(['lsa_leads', 'leads', 'ad_service_attribution']);
    const [upd] = ops('leads', 'update', true);
    expect(upd.args[0]).toMatchObject({ lead_source_id: LSA_SRC_ID });
  });

  test('repointLeadInTransaction skips when call provenance fails, source was edited, or funnel row is not this call', async () => {
    mockState.first = {
      lsa_leads: { lead_id: 'lead-1', customer_id: 'cust-1', call_log_id: CALL_ID, match_basis: 'phone_time', relabel_result: 'created' },
      leads: callLead(),
      ad_service_attribution: { id: 'attr-1', lead_source: 'google_lsa', source_call_id: CALL_ID },
    };
    mockProvenance.mockResolvedValueOnce({ refusedReason: 'call_unsettled' });
    expect(await repointLeadInTransaction((t) => builderFor(t), LSA, LSA_SRC_ID, officeIds)).toEqual({ skipped: 'call_unsettled' });
    expect(ops('leads', 'update', true)).toHaveLength(0);

    mockOps.length = 0;
    mockState.first = {
      lsa_leads: { lead_id: 'lead-1', customer_id: 'cust-1', call_log_id: CALL_ID, match_basis: 'phone_time', relabel_result: 'relabeled' },
      leads: callLead({ lead_source_id: 'manual-referral-src' }),
      ad_service_attribution: { id: 'attr-1', lead_source: 'google_lsa', source_call_id: CALL_ID },
    };
    expect(await repointLeadInTransaction((t) => builderFor(t), LSA, LSA_SRC_ID, officeIds)).toEqual({ skipped: 'kept_source' });
    expect(ops('leads', 'update', true)).toHaveLength(0);

    mockOps.length = 0;
    mockState.first = {
      lsa_leads: { lead_id: 'lead-1', customer_id: 'cust-1', call_log_id: CALL_ID, match_basis: 'phone_time', relabel_result: 'created' },
      leads: callLead(),
      ad_service_attribution: { id: 'attr-1', lead_source: 'waves_website', source_call_id: CALL_ID },
    };
    expect(await repointLeadInTransaction((t) => builderFor(t), LSA, LSA_SRC_ID, officeIds)).toEqual({ skipped: 'funnel_not_lsa' });
    expect(ops('leads', 'update', true)).toHaveLength(0);
  });

  test('repointMatchedLeadSources skips cleanly on empty rows and non-office leads without opening transactions', async () => {
    mockState.rows = { lsa_leads: [] };
    expect(await repointMatchedLeadSources()).toEqual({ repointed: 0, skipped: 0, failed: 0 });
    expect(mockDb.transaction).not.toHaveBeenCalled();

    mockState.rows = {
      lsa_leads: [{ ...LSA, relabel_result: 'created' }],
      lead_sources: [{ id: OFFICE_SRC_ID, source_type: 'main_site', twilio_phone_number: '+19413187612' }],
      leads: [callLead({ lead_source_id: 'manual-referral-src' })],
    };
    expect(await repointMatchedLeadSources()).toEqual({ repointed: 0, skipped: 1, failed: 0 });
    expect(mockDb.transaction).not.toHaveBeenCalled();
  });

  test('repointMatchedLeadSources repoints eligible already-relabeled leads and logs DB errors safely', async () => {
    mockState.rows = {
      lsa_leads: [
        { ...LSA, relabel_result: 'created' },
        { ...LSA, id: 'lsa-2', call_log_id: '22222222-2222-4222-8222-222222222222', lead_id: 'lead-2', relabel_result: 'already_lsa' },
      ],
      lead_sources: [{ id: OFFICE_SRC_ID, source_type: 'main_site', twilio_phone_number: '+19413187612' }],
      leads: [callLead(), callLead({ id: 'lead-2' })],
    };
    mockState.first = {
      lead_sources: { id: LSA_SRC_ID, name: LSA_LEAD_SOURCE_NAME, source_type: 'google_lsa', channel: 'paid' },
      lsa_leads: { lead_id: 'lead-2', customer_id: 'cust-1', call_log_id: '22222222-2222-4222-8222-222222222222', match_basis: 'phone_time', relabel_result: 'already_lsa' },
      leads: callLead({ id: 'lead-2' }),
      ad_service_attribution: { id: 'attr-2', lead_source: 'google_lsa', source_call_id: '22222222-2222-4222-8222-222222222222' },
    };
    mockDb.transaction.mockImplementationOnce(async () => {
      throw Object.assign(new Error('Key (phone)=(+19415550142) failed'), { code: '23505', table: 'leads' });
    });
    mockProvenance.mockResolvedValueOnce({ sourceCallId: '22222222-2222-4222-8222-222222222222' });
    const out = await repointMatchedLeadSources();
    expect(out).toEqual({ repointed: 1, skipped: 0, failed: 1 });
    const logged = logger.error.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).toContain('step repoint');
    expect(logged).toContain('code 23505');
    expect(logged).not.toContain('19415550142');
  });
});

describe('LSA campaign_id linking', () => {
  test('resolveLsaCampaignId looks up the account campaign row by metadata.lsa_customer_id', async () => {
    expect(await resolveLsaCampaignId(null)).toBeNull();
    mockState.rows = { ad_campaigns: [{ id: 'camp-lsa-1' }] };
    expect(await resolveLsaCampaignId('7636809139')).toBe('camp-lsa-1');
    expect(ops('ad_campaigns', 'where')[0].args[0]).toEqual({ platform: 'google_lsa' });
    expect(ops('ad_campaigns', 'whereRaw')[0].args).toEqual(["metadata ->> 'lsa_customer_id' = ?", ['7636809139']]);
  });

  test('relabelInTransaction passes lsaCampaignId on create, fills null campaign_id on relabel/already_lsa, and never overwrites an existing campaign_id', async () => {
    mockState.first = { leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' }, ad_service_attribution: undefined };
    mockRecord.mockResolvedValueOnce({ recorded: true });
    await relabelInTransaction((t) => builderFor(t), LSA, null, 'camp-lsa-1');
    expect(mockRecord.mock.calls[0][0]).toMatchObject({ campaignId: 'camp-lsa-1', campaignLinkBasis: CAMPAIGN_LINK_BASIS });

    mockOps.length = 0;
    mockState.first = {
      leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' },
      ad_service_attribution: { id: 'a-1', lead_source: 'waves_website', source_call_id: CALL_ID, campaign_id: null },
    };
    await relabelInTransaction((t) => builderFor(t), LSA, null, 'camp-lsa-1');
    expect(ops('ad_service_attribution', 'update', true)[0].args[0]).toMatchObject({
      lead_source: 'google_lsa',
      campaign_id: 'camp-lsa-1',
      campaign_link_basis: CAMPAIGN_LINK_BASIS,
    });

    mockOps.length = 0;
    mockState.first = {
      leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' },
      ad_service_attribution: { id: 'a-1', lead_source: 'google_lsa', source_call_id: CALL_ID, campaign_id: null },
    };
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null, 'camp-lsa-1')).toEqual({ result: 'already_lsa' });
    expect(ops('ad_service_attribution', 'update', true)[0].args[0]).toMatchObject({
      campaign_id: 'camp-lsa-1',
      campaign_link_basis: CAMPAIGN_LINK_BASIS,
    });

    mockOps.length = 0;
    mockState.first = {
      leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' },
      ad_service_attribution: { id: 'a-1', lead_source: 'google_lsa', source_call_id: CALL_ID, campaign_id: 'existing-camp' },
    };
    expect(await relabelInTransaction((t) => builderFor(t), LSA, null, 'camp-lsa-1')).toEqual({ result: 'already_lsa' });
    expect(ops('ad_service_attribution', 'update', true)).toHaveLength(0);
  });

  test('linkUnlinkedLsaCampaignRows only backfills google_lsa rows with NULL campaign_id belonging to the account', async () => {
    await linkUnlinkedLsaCampaignRows('7636809139', 'camp-lsa-1');
    expect(ops('ad_service_attribution', 'where')[0].args[0]).toEqual({ lead_source: 'google_lsa' });
    expect(ops('ad_service_attribution', 'whereNull')[0].args[0]).toBe('campaign_id');
    expect(ops('ad_service_attribution', 'whereIn')[0].args[0]).toBe('lead_id');
    expect(ops('lsa_leads', 'where')[0].args[0]).toEqual({ account_id: '7636809139' });
    expect(ops('lsa_leads', 'whereNotNull')[0].args[0]).toBe('lead_id');
    expect(ops('ad_service_attribution', 'update')[0].args[0]).toMatchObject({
      campaign_id: 'camp-lsa-1',
      campaign_link_basis: CAMPAIGN_LINK_BASIS,
    });
  });

  test('relabelInTransaction ignores lsaCampaignId when locked lsa_leads row belongs to another account', async () => {
    mockState.first = {
      lsa_leads: { ...LSA, match_basis: 'phone_time', relabeled_at: null, account_id: 'old-account' },
      leads: { id: 'lead-1', customer_id: 'cust-1', twilio_call_sid: 'CA-1' },
      ad_service_attribution: { id: 'a-1', lead_source: 'google_lsa', source_call_id: CALL_ID, campaign_id: null },
    };
    await relabelInTransaction((t) => builderFor(t), LSA, null, 'camp-new-account', 'new-account');
    expect(ops('ad_service_attribution', 'update', true)).toHaveLength(0);
  });
});
