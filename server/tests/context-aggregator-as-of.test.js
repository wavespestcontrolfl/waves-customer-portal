/**
 * getContextForCustomer({ asOf }): late drafts (services/sms-late-drafter.js) cap every MESSAGE
 * source at the inbound's own instant, so a reply staff sent in between never reaches the prompt.
 * Unset, the reads are exactly today's (no extra where on any of these tables).
 */
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/visit-loops-facts', () => ({
  loadVisitLoops: jest.fn(async () => ({ lateAlert: null, pastWindow: null, weOwe: [], customerWaiting: [] })),
  emptyVisitLoops: () => ({ lateAlert: null, pastWindow: null, weOwe: [], customerWaiting: [] }),
}));

jest.mock('../services/sms-staff-facts', () => ({
  loadEstimateFacts: jest.fn(async () => ({ perApplication: [{ label: 'Pest Control', cents: 12500, applications: 4 }] })),
  loadPrepaidPlanFacts: jest.fn(async () => [{ label: 'Quarterly Pest Control', remaining: 3, paid: 4 }]),
  loadPrepGuideFacts: jest.fn(async () => ({ source: 'booked', key: 'prep.interior_pest', label: 'Interior Pest Treatment', sections: [{ heading: null, sentences: ['Please clear the area under the sinks.'] }] })),
  loadReportDeliveryFacts: jest.fn(async () => ({ visits: [] })),
}));

const db = require('../models/db');
db.schema = { hasTable: async () => true };
const { loadVisitLoops } = require('../services/visit-loops-facts');
const ContextAggregator = require('../services/context-aggregator');

// A chainable fake knex that records every builder call per table. modify() runs its callback on
// the chain so the call_log bounds (applied inside modify) are recorded too.
let queries;
function recordingQuery(table, rows = []) {
  const calls = [];
  queries.push({ table, calls });
  const proxy = new Proxy(function () {}, {
    get(_target, prop) {
      if (prop === 'then') return (res, rej) => Promise.resolve(rows).then(res, rej);
      if (prop === 'catch') return (rej) => Promise.resolve([]).then(undefined, rej);
      if (prop === 'first') return () => Promise.resolve(null);
      if (prop === 'count') return () => ({ first: async () => ({ count: '0', c: '0' }) });
      if (prop === 'modify') return (fn) => { fn(proxy); return proxy; };
      return (...args) => { calls.push([prop, args]); return proxy; };
    },
  });
  return proxy;
}

const customer = {
  id: 'cust-asof-1', first_name: 'Pat', last_name: 'Doe', phone: '+19415551234',
  email: 'pat@example.com', address_line1: '1 Main St', city: 'Bradenton', zip: '34205',
  waveguard_tier: null, monthly_rate: 0, pipeline_stage: 'active_customer', lead_score: null,
  customer_since: '2024-01-01', deleted_at: null, autopay_enabled: false,
  billing_mode: null, ach_status: null, autopay_paused_until: null, autopay_payment_method_id: null,
};

const ASOF = new Date('2026-11-01T14:00:00Z');
const cap = (calls, column, op) => calls.some(([m, a]) => m === 'where' && a[0] === column && a[1] === op && a[2] instanceof Date && a[2].getTime() === ASOF.getTime());
const forTable = (table) => queries.filter((q) => q.table === table);

afterEach(() => { delete process.env.GATE_SMS_REAL_ANSWERS; });

beforeEach(() => {
  jest.clearAllMocks();
  // the visit loops load only while GATE_SMS_REAL_ANSWERS is on
  process.env.GATE_SMS_REAL_ANSWERS = 'true';
  queries = [];
  db.mockImplementation((table) => recordingQuery(table));
});

describe('getContextForCustomer asOf', () => {
  test('caps the sms_log thread (the 20 newest rows) at the inbound instant, inclusive', async () => {
    await ContextAggregator.getContextForCustomer(customer, { asOf: ASOF });
    const thread = forTable('sms_log');
    expect(thread).toHaveLength(1);
    expect(cap(thread[0].calls, 'created_at', '<=')).toBe(true);
    // the cap is applied before the limit, so a later reply cannot crowd an earlier row out
    const methods = thread[0].calls.map(([m]) => m);
    expect(methods.indexOf('where')).toBeLessThan(methods.indexOf('limit'));
  });

  test('caps the interaction log, the complaint list and the reschedule requests', async () => {
    await ContextAggregator.getContextForCustomer(customer, { asOf: ASOF });
    const interactions = forTable('customer_interactions');
    expect(interactions).toHaveLength(2);
    for (const q of interactions) expect(cap(q.calls, 'created_at', '<=')).toBe(true);
    const reschedules = forTable('reschedule_log');
    expect(reschedules).toHaveLength(1);
    expect(cap(reschedules[0].calls, 'created_at', '<=')).toBe(true);
  });

  test('caps call summaries and transcripts: the call must have started AND last been written by the inbound instant', async () => {
    await ContextAggregator.getContextForCustomer(customer, { asOf: ASOF });
    const calls = forTable('call_log');
    expect(calls).toHaveLength(1);
    expect(cap(calls[0].calls, 'created_at', '<=')).toBe(true);
    expect(cap(calls[0].calls, 'updated_at', '<=')).toBe(true);
  });

  test('hands the instant to the visit loops, which cap open promises and asks', async () => {
    await ContextAggregator.getContextForCustomer(customer, { includeVisitLoops: true, asOf: ASOF });
    expect(loadVisitLoops).toHaveBeenCalledTimes(1);
    expect(loadVisitLoops.mock.calls[0][0].asOf).toEqual(ASOF);
  });

  test('without asOf nothing is capped: no created_at <= on any message table, no asOf to the visit loops', async () => {
    await ContextAggregator.getContextForCustomer(customer, { includeVisitLoops: true });
    for (const table of ['sms_log', 'customer_interactions', 'reschedule_log', 'call_log']) {
      for (const q of forTable(table)) {
        expect(q.calls.some(([m, a]) => m === 'where' && a[0] === 'created_at' && a[1] === '<=')).toBe(false);
        expect(q.calls.some(([m, a]) => m === 'where' && a[0] === 'updated_at')).toBe(false);
      }
    }
    expect(loadVisitLoops.mock.calls[0][0]).not.toHaveProperty('asOf');
  });

  test('an invalid asOf is ignored like an unset one', async () => {
    await ContextAggregator.getContextForCustomer(customer, { includeVisitLoops: true, asOf: 'not a date' });
    expect(forTable('sms_log')[0].calls.some(([m, a]) => m === 'where' && a[0] === 'created_at')).toBe(false);
    expect(loadVisitLoops.mock.calls[0][0]).not.toHaveProperty('asOf');
  });

  test('getRecentCalls keeps its own before bound and adds the asOf bounds beside it', async () => {
    const before = new Date('2026-11-01T13:00:00Z');
    await ContextAggregator.getRecentCalls(customer.id, { before, asOf: ASOF });
    const [{ calls }] = forTable('call_log');
    expect(calls.some(([m, a]) => m === 'where' && a[0] === 'created_at' && a[1] === '<' && a[2] === before)).toBe(true);
    expect(cap(calls, 'created_at', '<=')).toBe(true);
    expect(cap(calls, 'updated_at', '<=')).toBe(true);
  });
});

// Texting AI facts (owner 2026-11-25): the open estimate's per-application price, the prepaid visits left and the booked visit's prep guide are OPT IN
// (includeSmsStaffFacts): never for another caller or a frozen replay; the drafting callers pass the gate as the opt-in, and the send-time recheck
// names the number facts it re-renders (it never reads the guide).
describe('getContextForCustomer texting AI staff facts', () => {
  const staffFacts = require('../services/sms-staff-facts');
  const reads = () => staffFacts.loadEstimateFacts.mock.calls.length + staffFacts.loadPrepaidPlanFacts.mock.calls.length + staffFacts.loadPrepGuideFacts.mock.calls.length;
  const GUIDE = { source: 'booked', key: 'prep.interior_pest', label: 'Interior Pest Treatment', sections: [{ heading: null, sentences: ['Please clear the area under the sinks.'] }] };

  test('an opted-in live context carries all three, read for the customer (the estimate facts for the pending estimate, the guide for the customer\'s last service)', async () => {
    const context = await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: true });
    expect(context.prepaidPlans).toEqual([{ label: 'Quarterly Pest Control', remaining: 3, paid: 4 }]);
    expect(context.estimateFacts).toEqual({ perApplication: [{ label: 'Pest Control', cents: 12500, applications: 4 }] });
    expect(context.prepGuide).toEqual(GUIDE);
    expect(staffFacts.loadPrepaidPlanFacts).toHaveBeenCalledWith(customer.id, { db });
    expect(staffFacts.loadEstimateFacts).toHaveBeenCalledWith(null, { db }); // (no pending estimate in this fake: the loader answers "nothing listed")
    expect(staffFacts.loadPrepGuideFacts).toHaveBeenCalledWith(customer.id, [], { db }); // (no completed service in this fake: the services of the latest service day, none)
  });

  test('every other caller (no opt-in, or the drafter\'s gate off) and a frozen replay read none of it', async () => {
    const plain = await ContextAggregator.getContextForCustomer(customer, { includeVisitLoops: true });
    expect([plain.prepaidPlans, plain.estimateFacts, plain.prepGuide]).toEqual([null, null, null]);
    const gateOff = await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: false });
    expect([gateOff.prepaidPlans, gateOff.estimateFacts, gateOff.prepGuide]).toEqual([null, null, null]);
    const replay = await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: true, asOf: ASOF });
    expect([replay.prepaidPlans, replay.estimateFacts, replay.prepGuide]).toEqual([null, null, null]);
    expect(reads()).toBe(0);
  });

  test('the send-time recheck reads only the number facts a copy needs, never the guide, and still reads them after the drafting gate is rolled back', async () => {
    delete process.env.GATE_SMS_REAL_ANSWERS;
    const prepaidOnly = await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: { prepaid: true } });
    expect(prepaidOnly.prepaidPlans).toHaveLength(1);
    expect([prepaidOnly.estimateFacts, prepaidOnly.prepGuide]).toEqual([null, null]);
    const estimateOnly = await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: { estimate: true } });
    expect(estimateOnly.estimateFacts.perApplication).toHaveLength(1);
    expect([estimateOnly.prepaidPlans, estimateOnly.prepGuide]).toEqual([null, null]);
    expect(staffFacts.loadPrepGuideFacts).not.toHaveBeenCalled();
  });

  test('the guide alone can be asked for; a failed guide read stays null in the context (the drafter writes without it, the fingerprint refuses)', async () => {
    const guideOnly = await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: { guide: true } });
    expect(guideOnly.prepGuide).toEqual(GUIDE);
    expect([guideOnly.estimateFacts, guideOnly.prepaidPlans]).toEqual([null, null]);
    expect(staffFacts.loadEstimateFacts).not.toHaveBeenCalled();
    staffFacts.loadPrepGuideFacts.mockResolvedValueOnce(null);
    expect((await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: true })).prepGuide).toBeNull();
  });

  test('the guide fallback is handed the completed services of the latest service day, and none when that day fills the history page', async () => {
    const withHistory = (rows) => db.mockImplementation((table) => recordingQuery(table, table === 'service_records' ? rows : []));
    const record = (id, day) => ({ id, service_date: day, service_type: 'Pest Control', scheduled_service_id: `ss-${id}`, status: 'completed' });
    const handed = async (rows) => {
      staffFacts.loadPrepGuideFacts.mockClear();
      withHistory(rows);
      await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: true });
      return staffFacts.loadPrepGuideFacts.mock.calls[0][1];
    };
    // two services of the latest day, an older one: the two of the latest day
    expect((await handed([record('a', '2026-11-20'), record('b', '2026-11-20'), record('c', '2026-11-01')])).map((r) => r.id)).toEqual(['a', 'b']);
    // no history: none
    expect(await handed([])).toEqual([]);
    // five rows all on one day: the day may run past the page, so no completed service is named
    expect(await handed(['a', 'b', 'c', 'd', 'e'].map((id) => record(id, '2026-11-20')))).toBeNull();
    // five rows over two days: the latest day is complete
    expect((await handed([record('a', '2026-11-20'), record('b', '2026-11-20'), record('c', '2026-11-20'), record('d', '2026-11-20'), record('e', '2026-11-01')])).length).toBe(4);
  });
});

// Texting AI gap 2 (owner 2026-11-26): the latest visits' report delivery is OPT IN the same way; the key is absent for every other caller.
describe('getContextForCustomer report delivery (texting AI gap 2)', () => {
  const staffFacts = require('../services/sms-staff-facts');
  const record = (id, day) => ({ id, service_date: day, service_type: 'Pest Control', status: 'completed' });

  test('an opted-in live context carries it, read for the customer\'s completed history', async () => {
    const rows = [record('a', '2026-11-20'), record('b', '2026-10-20')];
    db.mockImplementation((table) => recordingQuery(table, table === 'service_records' ? rows : []));
    staffFacts.loadReportDeliveryFacts.mockResolvedValueOnce({ visits: [{ recordId: 'a', state: 'pending' }] });
    const context = await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: true });
    expect(context.reportDeliveries).toEqual({ visits: [{ recordId: 'a', state: 'pending' }] });
    expect(staffFacts.loadReportDeliveryFacts).toHaveBeenCalledWith(customer.id, rows, { db });
    staffFacts.loadReportDeliveryFacts.mockResolvedValueOnce(null);
    expect((await ContextAggregator.getContextForCustomer(customer, { includeSmsStaffFacts: true })).reportDeliveries).toBeNull(); // a failed read stays null
  });

  test('every other caller, the send-time recheck\'s named facts and a frozen replay read none of it and carry no key', async () => {
    for (const options of [{ includeVisitLoops: true }, { includeSmsStaffFacts: false }, { includeSmsStaffFacts: { prepaid: true } }, { includeSmsStaffFacts: true, asOf: ASOF }]) {
      const context = await ContextAggregator.getContextForCustomer(customer, options);
      expect(context).not.toHaveProperty('reportDeliveries');
    }
    expect(staffFacts.loadReportDeliveryFacts).not.toHaveBeenCalled();
  });
});

describe('getRecentCalls transcriptLimit and inboundOnly', () => {
  const sampleCalls = [
    { direction: 'outbound', to_phone: '+19415551234', call_summary: 'Follow-up call', transcription: 'Agent: Following up', created_at: new Date('2026-11-01T12:00:00Z') },
    { direction: 'inbound', from_phone: '+19415551234', call_summary: 'Customer complaint', transcription: 'Caller: This charge is wrong', created_at: new Date('2026-11-01T10:00:00Z') },
    { direction: 'inbound', from_phone: '+19415551234', call_summary: 'Older inbound call', transcription: 'Caller: Rain check', created_at: new Date('2026-10-30T10:00:00Z') },
  ];

  test('default transcriptLimit returns transcript only for newest call; transcriptLimit=4 returns all bounded transcripts', async () => {
    db.mockImplementation((table) => recordingQuery(table, table === 'call_log' ? sampleCalls : []));
    const defaultCalls = await ContextAggregator.getRecentCalls(customer.id);
    expect(defaultCalls.map((c) => c.transcript)).toEqual(['Agent: Following up', null, null]);

    const nullLimitCalls = await ContextAggregator.getRecentCalls(customer.id, { transcriptLimit: null });
    expect(nullLimitCalls.map((c) => c.transcript)).toEqual(['Agent: Following up', null, null]);

    const multiCalls = await ContextAggregator.getRecentCalls(customer.id, { transcriptLimit: 4 });
    expect(multiCalls.map((c) => c.transcript)).toEqual(['Agent: Following up', 'Caller: This charge is wrong', 'Caller: Rain check']);
  });

  test('inboundOnly adds the SQL inbound direction filter', async () => {
    db.mockImplementation((table) => recordingQuery(table, table === 'call_log' ? sampleCalls.slice(1) : []));
    await ContextAggregator.getRecentCalls(customer.id, { transcriptLimit: 4, inboundOnly: true });
    const [{ calls }] = forTable('call_log');
    expect(calls.some(([m, a]) => m === 'whereRaw' && String(a[0]).includes("direction ILIKE 'inbound%'"))).toBe(true);
  });
});
