/**
 * visit-customer-asked.js: the "Customer asked" facts on the tech Visit Brief. Each of the four sources shows; an
 * office-only message, a call-derived item and a closed portal request never do; the property, writer and
 * appointment filters are in the SQL, before the row limit; no money keys; a failed read omits the key; the caps hold.
 * The re-service gather itself is proven in reservice-asks.test.js and is stubbed here.
 */

jest.mock('../models/db', () => {
  const fn = () => { throw new Error('global db must not be used: dbh is passed explicitly'); };
  fn.transaction = jest.fn();
  return fn;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const mockGather = jest.fn();
jest.mock('../services/reservice-asks', () => ({
  ...jest.requireActual('../services/reservice-asks'),
  gatherReserviceAsks: (...args) => mockGather(...args),
}));
const mockSingle = jest.fn();
jest.mock('../services/reservice-property-scope', () => ({ accountProvesSinglePremises: (...args) => mockSingle(...args) }));

const knexLib = require('knex');
const { customerAskedFacts, MAX_ITEMS, MAX_TEXT_CHARS, _test } = require('../services/visit-customer-asked');
const logger = require('../services/logger');

const SVC = {
  id: 'svc-1',
  customer_id: 'cust-1',
  property_id: null,
  self_booking_id: null,
  service_type: 'Pest Control Re-Service',
  created_at: '2026-11-20T15:00:00.000Z',
  notes: null,
};

// A stub dbh: service_requests resolves to `rows`, self_booked_appointments to `booking`; `fail` makes every read throw.
function fakeDbh({ rows = [], booking = { customer_notes: null, source: 'direct' }, props = [], customer, messages = [], prefs = [], filed = [], codesFail = false, fail = false } = {}) {
  const calls = [];
  const dbh = (table) => {
    calls.push(['table', table]);
    const q = {};
    for (const m of ['where', 'whereIn', 'whereNotNull', 'whereRaw', 'orderBy', 'orderByRaw', 'limit', 'join']) {
      q[m] = (...args) => { calls.push([table, m, ...args]); if (m === 'where' && args[0]?.id) q.id = args[0].id; if (m === 'where' && args[0]?.is_primary) q.primary = true; if (m === 'where' && args[0]?.source === 'customer_portal_reschedule') q.resched = true; if (m === 'where' && table === 'self_booked_appointments') q.bookingWhere = args[0]; return q; };
    }
    q.select = async () => {
      if (table === 'property_preferences' || table === 'customer_access_codes') {
        if (codesFail) throw Object.assign(new Error('codes down'), { code: 'XX001' });
        return table === 'property_preferences' ? prefs : filed;
      }
      if (fail) throw Object.assign(new Error('boom with customer text'), { code: 'ECONNRESET' });
      if (table === 'messages as m') return messages.map((m, n) => ({ id: `m${n}`, ...m }));
      if (table === 'service_requests') return rows.filter((r) => (r.source === 'customer_portal_reschedule') === Boolean(q.resched));
      return table === 'customer_properties' ? props : rows;
    };
    q.first = async () => {
      if (fail) throw Object.assign(new Error('boom with customer text'), { code: 'ECONNRESET' });
      if (table === 'customer_properties') return (q.primary ? props.find((p) => p.is_primary) : props.find((p) => p.id === q.id)) || undefined;
      if (table === 'customers') return customer;
      if (table === 'self_booked_appointments') {
        const bound = q.bookingWhere || {};
        return booking && (!booking.customer_id || booking.customer_id === bound.customer_id) && (!bound.id || bound.id === (booking.id || bound.id)) ? booking : undefined;
      }
      return undefined;
    };
    return q;
  };
  dbh.calls = calls;
  return dbh;
}

const HOME = { id: 'prop-1', is_primary: true, address_line1: '100 Example Ave', address_line2: null, city: 'Bradenton', zip: '34205' };
const RENTAL = { id: 'prop-2', is_primary: false, address_line1: '200 Sample St', address_line2: null, city: 'Parrish', zip: '34219' };
const asks = (items) => ({ ok: true, lane: 'pest', window: {}, items });
const askItem = (over) => ({ id: 'text:1', source: 'text', at: '2026-11-22T14:00:00.000Z', text: 'Ants are back in the kitchen.', quoted: true, pests: ['Ants'], ...over });
const formRow = (over) => ({ subject: 'Pest issue', description: 'Ants in room 3', source: null, created_at: '2026-11-23T10:00:00.000Z', ...over });

beforeEach(() => {
  mockGather.mockReset();
  mockGather.mockResolvedValue({ ok: false, reason: 'not_reservice' });
  mockSingle.mockReset();
  mockSingle.mockResolvedValue(true);
  process.env.GATE_RESERVICE_ASKS = 'true';
  logger.warn.mockClear();
});
afterAll(() => { delete process.env.GATE_RESERVICE_ASKS; });

describe('customerAskedFacts: the sources', () => {
  test('shows all four sources, newest first', async () => {
    mockGather.mockResolvedValue(asks([
      askItem({ id: 'booking:svc-1', source: 'request_form', at: '2026-11-20T15:00:00.000Z', text: 'Ants in the kitchen.', pests: ['Ants'] }),
      askItem({ id: 'text:9', at: '2026-11-22T14:00:00.000Z', text: 'They are worse today.', pests: [] }),
    ]));
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Please text before you arrive — Unit: 5' };
    const dbh = fakeDbh({ rows: [formRow({ subject: 'Lawn Care', description: 'Brown patch by the gate' })] });
    const facts = await customerAskedFacts(svc, dbh);
    expect(facts.items.map((i) => i.kind)).toEqual(['portal_request', 'reservice_words', 'reservice_reason', 'booking_note']);
    expect(facts.items[0]).toEqual({ kind: 'portal_request', at: '2026-11-23T10:00:00.000Z', text: 'Lawn Care: Brown patch by the gate', source: 'portal' });
    expect(facts.items[1]).toMatchObject({ text: 'They are worse today.', source: 'text' });
    expect(facts.items[2]).toMatchObject({ text: 'Ants in the kitchen.', source: 'picker', pests: ['Ants'] });
    expect(facts.items[3]).toEqual({ kind: 'booking_note', at: SVC.created_at, text: 'Please text before you arrive' });
  });

  test('the gather runs with skipCalls like the technician route; an office-only message is not shown', async () => {
    mockGather.mockResolvedValue(asks([
      askItem({ id: 'text:2', text: 'Ants are back.', officeOnly: 'refund' }),
      askItem({ id: 'text:4', text: '', officeOnly: 'damage' }),
      askItem({ id: 'booking:svc-1', source: 'request_form', text: 'Ants in the kitchen.' }),
    ]));
    const dbh = fakeDbh();
    const facts = await customerAskedFacts(SVC, dbh);
    expect(mockGather).toHaveBeenCalledWith('svc-1', { knex: dbh, skipCalls: true, holdText: expect.any(Function) });
    expect(facts.items).toHaveLength(1);
    expect(facts.items[0]).toMatchObject({ kind: 'reservice_reason', text: 'Ants in the kitchen.' });
    expect(JSON.stringify(facts)).not.toMatch(/refund/);
  });

  test('with the gate off the re-service gather never runs; no money keys', async () => {
    process.env.GATE_RESERVICE_ASKS = 'false';
    const facts = await customerAskedFacts({ ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Gate is open' }, fakeDbh());
    expect(mockGather).not.toHaveBeenCalled();
    expect(Object.keys(facts.items[0]).sort()).toEqual(['at', 'kind', 'text']);
    expect(JSON.stringify(facts)).not.toMatch(/price|total|amount|discount|invoice|pricing/i);
  });
});

describe('customerAskedFacts: booking note', () => {
  test('the original booking customer_notes win over the visit notes line, and keep their lines', async () => {
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Cut short — Unit: 5' };
    const dbh = fakeDbh({ booking: { customer_notes: 'Side gate sticks.\nPlease text first.', source: 'direct' } });
    const facts = await customerAskedFacts(svc, dbh);
    expect(facts.items).toEqual([{ kind: 'booking_note', at: SVC.created_at, text: 'Side gate sticks. Please text first.' }]);
  });

  test('without the booking row, continuation lines of the notes line are kept up to the appendix', async () => {
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Side gate sticks.\nPlease text first. — Unit: 5' };
    const facts = await customerAskedFacts(svc, fakeDbh());
    expect(facts.items[0].text).toBe('Side gate sticks. Please text first.');
  });

  test('an unreadable booking row proves nothing: no note', async () => {
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Beware of the dog' };
    expect(await customerAskedFacts(svc, fakeDbh({ fail: true }))).toBeNull();
  });

  test('a booking the AI assistant made (no source on its row) is not the customer typing', async () => {
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Customer prefers mornings' };
    expect(await customerAskedFacts(svc, fakeDbh({ booking: { customer_notes: 'Customer prefers mornings', source: null } }))).toBeNull();
    expect((await customerAskedFacts(svc, fakeDbh({ booking: { customer_notes: 'Customer prefers mornings', source: 'direct' } }))).items).toHaveLength(1);
    expect((await customerAskedFacts(svc, fakeDbh({ booking: { customer_notes: 'Customer prefers mornings', source: 'reservice_link' } }))).items).toHaveLength(1);
  });

  test('a re-service request line in the notes is the reason, not a booking note', async () => {
    const facts = await customerAskedFacts({ ...SVC, notes: 'Self-booked. Notes: Re-service request: ants are back — Unit: 5' }, fakeDbh());
    expect(facts).toBeNull();
  });
});

describe('customerAskedFacts: portal requests', () => {
  const pg = () => knexLib({ client: 'pg' });
  const sqlOf = (svc, propertyIds) => _test.portalRowsQuery(pg(), svc, propertyIds).toSQL();

  test('the filters run in SQL before the row limit: open, own customer, categories, writer, no pricing column', () => {
    const { sql, bindings } = sqlOf(SVC, ['prop-1']);
    expect(sql).toMatch(/"customer_id" = \?/);
    expect(sql).toMatch(/"status" is null or "status" not in \(\?, \?, \?\)/);
    expect(sql).toMatch(/"category" in \(\?, \?, \?, \?, \?, \?\)/);
    expect(sql).toMatch(/"source" in \(\?, \?, \?\) or \("source" is null and \(metadata->>'writer' IN/);
    expect(sql).toMatch(/order by "created_at" desc limit \?/);
    expect(sql).not.toMatch(/updated_at/);
    expect(sql).toMatch(/select "subject", "description", "source", "created_at", "metadata" from/);
    expect(sql).not.toMatch(/pricing_revision/);
    expect(bindings).toEqual(expect.arrayContaining(['cust-1', 'resolved', 'closed', 'cancelled', 'pest_issue']));
    expect(bindings).not.toContain('cancellation');
    expect(sql.indexOf('limit')).toBeGreaterThan(sql.lastIndexOf('where'));
  });

  test('a multi-premises account matches the request property id to the visit premises ids', () => {
    const { sql, bindings } = sqlOf(SVC, ['prop-1', 'prop-9']);
    expect(sql).toContain("metadata->>'propertyId' IN (?, ?)");
    expect(bindings).toEqual(expect.arrayContaining(['prop-1', 'prop-9']));
  });

  test('premises that cannot be matched withhold the property-scoped rows', () => {
    expect(sqlOf(SVC, []).sql).toContain('false');
  });

  test('a provably single-premises account has no property filter; a request naming no property shows', () => {
    const { sql } = sqlOf(SVC, null);
    expect(sql).not.toContain("metadata->>'propertyId' IN");
    expect(sql).not.toMatch(/and false/);
  });

  test('only a null-source row the portal form wrote shows its description; the cancel flow row is excluded in SQL', () => {
    const { sql } = sqlOf(SVC, null);
    expect(sql).toContain("metadata->>'writer' IN ('portal_form', 'portal_flow') OR metadata->>'propertyId' IS NOT NULL OR metadata->'photoIdSource' IS NOT NULL");
  });

  test('this appointment\'s reschedule requests have their own query: anchored header, no 40-row dependence', () => {
    const portal = sqlOf(SVC, null);
    expect(portal.sql).not.toContain('left(COALESCE(description');
    expect(portal.bindings).not.toContain('customer_portal_reschedule');
    const { sql, bindings } = _test.rescheduleRowsQuery(pg(), SVC).toSQL();
    expect(sql).toContain("left(COALESCE(description, ''), ?) = ?");
    expect(sql).not.toContain('strpos');
    expect(sql).toMatch(/"customer_id" = \? and "category" = \? and "source" = \?/);
    expect(bindings).toEqual(expect.arrayContaining(['cust-1', 'schedule_change', 'customer_portal_reschedule', 'Appointment svc-1: '.length, 'Appointment svc-1: ']));
    expect(bindings[bindings.length - 1]).toBe(5);
  });

  describe('which properties the visit is on (not single premises)', () => {
    const { resolveVisitPropertyScope } = require('../services/service-report/visit-property-scope');
    const idsOf = async (svc, dbh) => _test.visitPropertyIds(svc, dbh, await resolveVisitPropertyScope(svc, dbh));
    beforeEach(() => mockSingle.mockResolvedValue(false));

    test('a visit with no stamp, property or estimate is on the primary property', async () => {
      expect(await idsOf(SVC, fakeDbh({ props: [HOME, RENTAL] }))).toEqual(['prop-1']);
    });

    test('a stamped service address resolves to the property it matches, even with no property_id', async () => {
      const svc = { ...SVC, service_address_line1: '200 Sample St', service_address_city: 'Parrish', service_address_zip: '34219' };
      expect(await idsOf(svc, fakeDbh({ props: [HOME, RENTAL] }))).toEqual(['prop-2']);
    });

    test("a visit's property_id resolves through that property's current address", async () => {
      expect(await idsOf({ ...SVC, property_id: 'prop-2' }, fakeDbh({ props: [HOME, { ...RENTAL, id: 'prop-2' }] }))).toEqual(['prop-2']);
    });

    test('a stamp that matches no property, or an unreadable read, withholds', async () => {
      const stray = { ...SVC, service_address_line1: '300 Nowhere Rd', service_address_city: 'Sarasota', service_address_zip: '34236' };
      expect(await idsOf(stray, fakeDbh({ props: [HOME, RENTAL] }))).toEqual([]);
      expect(await idsOf(SVC, fakeDbh({ fail: true }))).toEqual([]);
    });
  });

  test('a premises proof that fails is not single: the request is withheld by property', async () => {
    mockSingle.mockRejectedValue(Object.assign(new Error('x'), { code: 'XX000' }));
    await customerAskedFacts({ ...SVC, property_id: 'prop-1' }, fakeDbh({ rows: [], props: [HOME] }));
    expect(logger.warn.mock.calls.map((c) => c[0]).join('\n')).toContain('XX000');
  });

  test('a card or chat row shows only its service, never its description', async () => {
    const rows = [formRow({ subject: 'Quote requested in portal chat: Lawn Care', description: 'Their words: x. $149 per visit', source: 'portal_chat' })];
    const facts = await customerAskedFacts(SVC, fakeDbh({ rows }));
    expect(facts.items).toEqual([{ kind: 'portal_request', at: '2026-11-23T10:00:00.000Z', text: 'Quote requested in portal chat: Lawn Care', source: 'portal' }]);
    expect(JSON.stringify(facts)).not.toMatch(/149/);
  });

  describe('reschedule notes', () => {
    const header = 'Appointment svc-1: Pest Control on 2026-12-01\nPreferred date: 2026-12-03\nCustomer notes: Out of town that week.';
    const update = '\nCustomer updated 2026-11-25:\nPreferred date: 2026-12-10\nCustomer notes: Back on the 9th, any time after.';

    test('the newest note shows, dated by the update that supplied it, marked as this appointment\'s', async () => {
      const rows = [formRow({ subject: 'Reschedule request: Pest Control', description: header + update, source: 'customer_portal_reschedule', created_at: '2026-11-20T10:00:00.000Z' })];
      const facts = await customerAskedFacts(SVC, fakeDbh({ rows }));
      expect(facts.items).toEqual([{ kind: 'portal_request', at: '2026-11-25T17:00:00.000Z', text: 'Back on the 9th, any time after.', source: 'portal', appointment: true }]);
      expect(JSON.stringify(facts)).not.toMatch(/Preferred|2026-12/);
    });

    test('the first block is dated by the row; an update with no note falls back to the earlier note', () => {
      expect(_test.rescheduleNote(header, '2026-11-20T10:00:00.000Z')).toEqual({ note: 'Out of town that week.', at: '2026-11-20T10:00:00.000Z' });
      const quiet = `${header}\nCustomer updated 2026-11-25:\nPreferred date: 2026-12-10`;
      expect(_test.rescheduleNote(quiet, '2026-11-20T10:00:00.000Z').note).toBe('Out of town that week.');
    });

    test('a reschedule request with no typed note shows nothing', async () => {
      const rows = [formRow({ description: 'Appointment svc-1: Pest Control on 2026-12-01\nPreferred date: 2026-12-03', source: 'customer_portal_reschedule' })];
      expect(await customerAskedFacts(SVC, fakeDbh({ rows }))).toBeNull();
    });
  });
});

describe('customerAskedFacts: the address the request stored', () => {
  const STAMPED = { ...SVC, service_address_line1: '100 Example Ave', service_address_city: 'Bradenton', service_address_zip: '34205' };
  const withAddress = (address, over) => formRow({ metadata: { writer: 'portal_form', propertyId: 'prop-1', property: { id: 'prop-1', address } }, ...over });

  test('on a provably single-premises account, a request filed for another address is withheld', async () => {
    const rows = [withAddress('200 Sample St, Parrish, FL 34219', { description: 'Roaches at the rental' })];
    expect(await customerAskedFacts(STAMPED, fakeDbh({ rows }))).toBeNull();
  });

  test('a request whose stored address is this visit premises shows, spelled differently', async () => {
    const rows = [withAddress('100 Example Avenue, Bradenton, FL 34205', { description: 'Gate sticks' })];
    const facts = await customerAskedFacts(STAMPED, fakeDbh({ rows }));
    expect(facts.items[0].text).toBe('Pest issue: Gate sticks');
  });

  test('a request with no stored address keeps the property-id rule alone', () => {
    const scope = { hasEvidence: true, key: 'x|y|z' };
    expect(_test.storedAddressMatches({ metadata: null }, scope)).toBe(true);
    expect(_test.storedAddressMatches({ metadata: '{"writer":"portal_form"}' }, scope)).toBe(true);
  });

  test('a stored address cannot be matched when the visit premises are unresolved or the address is unreadable', () => {
    const row = { metadata: { property: { address: '100 Example Ave, Bradenton, FL 34205' } } };
    expect(_test.storedAddressMatches(row, { hasEvidence: true, key: null })).toBe(false);
    expect(_test.storedAddressMatches({ metadata: { property: { address: 'the yellow house' } } }, { hasEvidence: true, key: '100exampleave|bradenton|34205' })).toBe(false);
  });

  describe('an unstamped primary visit checks the saved primary address', () => {
    const row = (address) => withAddress(address, { description: 'Gate sticks' });
    test('a request for the primary address shows', async () => {
      const facts = await customerAskedFacts(SVC, fakeDbh({ props: [HOME], rows: [row('100 Example Avenue, Bradenton, FL 34205')] }));
      expect(facts.items[0].text).toBe('Pest issue: Gate sticks');
    });
    test('a request for another address is withheld', async () => {
      expect(await customerAskedFacts(SVC, fakeDbh({ props: [HOME], rows: [row('200 Sample St, Parrish, FL 34219')] }))).toBeNull();
    });
    test('the customer row address stands in when no property row exists', async () => {
      const customer = { address_line1: '100 Example Ave', address_line2: null, city: 'Bradenton', zip: '34205' };
      expect((await customerAskedFacts(SVC, fakeDbh({ customer, rows: [row('100 Example Ave, Bradenton, FL 34205')] }))).items).toHaveLength(1);
    });
    test('an unresolvable primary address withholds a request that carries an address', async () => {
      expect(await customerAskedFacts(SVC, fakeDbh({ rows: [row('100 Example Ave, Bradenton, FL 34205')] }))).toBeNull();
    });
    test('nothing is read for the primary when no request carries an address', async () => {
      const dbh = fakeDbh({ rows: [formRow()] });
      await customerAskedFacts(SVC, dbh);
      expect(dbh.calls.filter((c) => c[0] === 'customers')).toEqual([]);
    });
  });

  test('the query reads more rows than it shows, so a dropped row does not hide a valid one', () => {
    const { sql, bindings } = _test.portalRowsQuery(knexLib({ client: 'pg' }), SVC, null).toSQL();
    expect(sql).toMatch(/select "subject", "description", "source", "created_at", "metadata" from/);
    expect(bindings[bindings.length - 1]).toBe(40);
  });
});

describe('customerAskedFacts: the eight slots', () => {
  test('the return reason keeps its slot when ten newer messages exist; the display is newest first', async () => {
    mockGather.mockResolvedValue(asks([
      askItem({ id: 'booking:svc-1', source: 'request_form', at: '2026-11-01T15:00:00.000Z', text: 'Ants in the kitchen.' }),
      ...Array.from({ length: 10 }, (_, n) => askItem({ id: `text:${n}`, at: `2026-11-${String(10 + n).padStart(2, '0')}T14:00:00.000Z`, text: `Message number ${n}.` })),
    ]));
    const facts = await customerAskedFacts(SVC, fakeDbh());
    expect(facts.items).toHaveLength(MAX_ITEMS);
    expect(facts.items.filter((i) => i.kind === 'reservice_reason')).toHaveLength(1);
    // The 7 newest messages (n = 3..9) fill the other slots; the reason is oldest, so it sorts last.
    expect(facts.items.map((i) => i.text)).toEqual([...Array.from({ length: 7 }, (_, k) => `Message number ${9 - k}.`), 'Ants in the kitchen.']);
  });
});

describe('customerAskedFacts: entries first, then the limit', () => {
  test('empty reschedule rows (a preferred date only) do not use up the five slots', async () => {
    const quiet = (n) => formRow({ subject: `Reschedule ${n}`, description: 'Appointment svc-1: Pest Control on 2026-12-01\nPreferred date: 2026-12-03', source: 'customer_portal_reschedule', created_at: `2026-11-2${n}T10:00:00.000Z` });
    const rows = [...[1, 2, 3, 4, 5].map(quiet), formRow({ subject: 'Lawn Care', description: 'Brown patch', created_at: '2026-11-10T10:00:00.000Z' })];
    const facts = await customerAskedFacts(SVC, fakeDbh({ rows }));
    expect(facts.items.map((i) => i.text)).toEqual(['Lawn Care: Brown patch']);
  });
});

describe('customerAskedFacts: the generated self-serve note', () => {
  test('a re-service booked with no details is not a booking note, from the notes line or the booking row', async () => {
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Re-service requested via self-serve link — Unit: 5' };
    expect(await customerAskedFacts(svc, fakeDbh({ booking: { customer_notes: 'Re-service requested via self-serve link' } }))).toBeNull();
    expect(await customerAskedFacts({ ...svc, self_booking_id: null }, fakeDbh())).toBeNull();
  });
});

describe('customerAskedFacts: a seeded follow-up does not repeat the booking note', () => {
  test('the visit the customer booked shows it; a recurring child that copied the notes does not', async () => {
    const notes = 'Self-booked. Notes: Please text first — Unit: 5';
    expect((await customerAskedFacts({ ...SVC, self_booking_id: 'sb-1', notes }, fakeDbh())).items).toHaveLength(1);
    expect(await customerAskedFacts({ ...SVC, self_booking_id: null, recurring_parent_id: 'svc-0', notes }, fakeDbh())).toBeNull();
  });
});

describe('customerAskedFacts: portal messages', () => {
  const GATE = 'GATE_PORTAL_MESSAGES';
  const VISIT = { ...SVC, scheduled_date: '2026-11-27' };
  const message = (body, over) => ({ body, created_at: '2026-11-24T15:00:00.000Z', ...over });
  beforeEach(() => { process.env[GATE] = 'true'; });
  afterAll(() => { delete process.env[GATE]; });

  test('the customer\'s own messages show, newest first, kind portal_message, no home flag on a single-premises account', async () => {
    const rows = [message('Please come after noon', { created_at: '2026-11-25T15:00:00.000Z' }), message('Dog is in the yard')];
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: rows }));
    expect(facts.items.map((i) => [i.kind, i.text])).toEqual([['portal_message', 'Please come after noon'], ['portal_message', 'Dog is in the yard']]);
    expect(facts.items[0]).toEqual({ kind: 'portal_message', at: '2026-11-25T15:00:00.000Z', text: 'Please come after noon', source: 'portal' });
  });

  test('on an account that may have several homes the message is marked account-wide', async () => {
    mockSingle.mockResolvedValue(false);
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: [message('Please come after noon')], props: [HOME, RENTAL] }));
    expect(facts.items.find((i) => i.kind === 'portal_message').accountWide).toBe(true);
  });

  test('the query reads only the customer\'s inbound portal messages of the 7 days before the visit', async () => {
    const dbh = fakeDbh({ messages: [] });
    await customerAskedFacts(VISIT, dbh);
    const where = dbh.calls.find((c) => c[0] === 'messages as m' && c[1] === 'where');
    expect(where[2]).toEqual({ 'c.customer_id': 'cust-1', 'c.channel': 'portal', 'm.channel': 'portal', 'm.direction': 'inbound', 'm.author_type': 'customer', 'm.message_type': 'portal_message' });
    const { since, until } = _test.messageWindow(VISIT, new Date('2026-12-30T00:00:00Z'));
    expect(since.toISOString()).toBe('2026-11-20T05:00:00.000Z'); // ET midnight, 7 days before the visit day
    expect(until.toISOString()).toBe('2026-11-28T05:00:00.000Z'); // end of the visit day
    expect(_test.messageWindow(VISIT, new Date('2026-11-25T12:00:00Z')).until.toISOString()).toBe('2026-11-25T12:00:00.000Z');
  });

  test.each([
    ['a price sign', 'Is it $50 for the extra spot'],
    ['a refund', 'I want a refund'],
    ['a link', 'see www.example.com please'],
    ['a link with a scheme', 'look at https://example.org/x'],
    ['a run of 3 digits', 'My gate code is 4455'],
    ['an office-only complaint', 'Nobody came today and your tech was rude'],
  ])('a message with %s is left out', async (_name, body) => {
    expect(await customerAskedFacts(VISIT, fakeDbh({ messages: [message(body)] }))).toBeNull();
  });

  test('a question about cost stays (owner 2026-12-23); an amount does not', async () => {
    expect((await customerAskedFacts(VISIT, fakeDbh({ messages: [message('How much will it cost?')] }))).items[0].text).toBe('How much will it cost?');
  });

  test('a message with two digits and no money word stays; an empty body does not', async () => {
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: [message('Come at 9 if you can, the dog is out by 10'), message('   ')] }));
    expect(facts.items).toHaveLength(1);
  });

  test('with the portal messages gate off nothing is read', async () => {
    process.env[GATE] = 'false';
    const dbh = fakeDbh({ messages: [message('Please come after noon')] });
    expect(await customerAskedFacts(VISIT, dbh)).toBeNull();
    expect(dbh.calls.filter((c) => c[0] === 'messages as m')).toEqual([]);
  });
});

describe('customerAskedFacts: portal entries rank by their own date', () => {
  test('entries are ranked by the date derived from the request, not the row order, before the cap of five', async () => {
    // Row order (SQL order) puts an older ask first; the revised reschedule note is the newest ask.
    const stale = (n) => formRow({ subject: `Ask ${n}`, description: `Words ${n}`, created_at: `2026-11-0${n}T10:00:00.000Z` });
    const rows = [1, 2, 3, 4, 5].map(stale).concat(formRow({
      subject: 'Reschedule', source: 'customer_portal_reschedule', created_at: '2026-10-01T10:00:00.000Z',
      description: 'Appointment svc-1: Pest Control on 2026-12-01\nCustomer notes: first\nCustomer updated 2026-11-25:\nCustomer notes: moved to Friday',
    }));
    const facts = await customerAskedFacts(SVC, fakeDbh({ rows }));
    expect(facts.items).toHaveLength(MAX_ITEMS - 3);
    expect(facts.items[0]).toMatchObject({ text: 'moved to Friday', appointment: true });
  });

  test('the SQL read is ordered by creation time alone and never casts a date found in free text', () => {
    const { sql } = _test.portalRowsQuery(knexLib({ client: 'pg' }), SVC, null).toSQL();
    expect(sql).toMatch(/order by "created_at" desc limit \?/);
    expect(sql).not.toMatch(/updated_at|regexp_matches|::date|::timestamptz/);
  });
});

describe('customerAskedFacts: no prices on a technician screen', () => {
  const flow = (over) => formRow({ subject: 'Service pricing review requested', description: 'Customer asked WAVES AI: "lawn price". Lawn care is $149.00 per visit.', metadata: { writer: 'portal_flow', propertyId: 'prop-1' }, ...over });
  const stamped = (description) => formRow({ subject: 'Lawn plan', description, metadata: { propertyId: 'prop-1' } });

  test('a pricing-flow row never shows its generated description: its subject only, and only if the subject passes the screen', async () => {
    expect((await customerAskedFacts(SVC, fakeDbh({ rows: [flow()] }))).items.map((i) => i.text)).toEqual(['Service pricing review requested']);
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [flow({ subject: 'Lawn care at $149 per visit' })] }))).toBeNull();
    const facts = await customerAskedFacts(SVC, fakeDbh({ rows: [flow({ subject: 'Lawn care review requested' })] }));
    expect(facts.items.map((i) => i.text)).toEqual(['Lawn care review requested']);
    expect(JSON.stringify(facts)).not.toMatch(/149|WAVES AI/);
  });

  test('a typed request with an amount in its words shows nothing: its subject comes from the description', async () => {
    const held = formRow({ subject: 'Ants in the kitchen', description: 'Ants in the kitchen, last company charged $120 and never fixed it', metadata: { writer: 'portal_form' } });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [held] }))).toBeNull();
    const dropped = formRow({ subject: 'Was charged $120 twice', description: 'Was charged $120 twice, please fix', metadata: { writer: 'portal_form' } });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [dropped] }))).toBeNull();
  });

  test('an older row with only the stamp shows its description only if it passes the whole screen', async () => {
    expect((await customerAskedFacts(SVC, fakeDbh({ rows: [stamped('Brown patch by the gate')] }))).items[0].text).toBe('Lawn plan: Brown patch by the gate');
    for (const generated of ['Customer asked WAVES AI: "price". It is $149 per visit.', 'Quote for lawn care came to 1,200 a year', 'Total was 49.95']) {
      // An older stamp-only row's subject is not an independent label: a held description shows nothing.
      expect(await customerAskedFacts(SVC, fakeDbh({ rows: [stamped(generated)] }))).toBeNull();
    }
  });

  test('every other kind drops an item whose words carry an amount', async () => {
    mockGather.mockResolvedValue(asks([
      askItem({ id: 'booking:svc-1', source: 'request_form', text: 'Ants again, the $89 visit did not work.' }),
      askItem({ id: 'text:5', text: 'Roaches in the garage.' }),
    ]));
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Pay the $50 deposit first' };
    const facts = await customerAskedFacts(svc, fakeDbh({ booking: { customer_notes: 'Pay the $50 deposit first', source: 'direct' } }));
    expect(facts.items.map((i) => i.text)).toEqual(['Roaches in the garage.']);
  });

  test('a message with an amount is dropped, as are reschedule notes', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    expect(await customerAskedFacts({ ...SVC, scheduled_date: '2026-11-27' }, fakeDbh({ messages: [{ body: 'It was $50', created_at: '2026-11-24T15:00:00.000Z' }] }))).toBeNull();
    delete process.env.GATE_PORTAL_MESSAGES;
    const row = formRow({ source: 'customer_portal_reschedule', description: 'Appointment svc-1: Pest on 2026-12-01\nCustomer notes: only if it is under $100' });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [row] }))).toBeNull();
  });
});

describe('customerAskedFacts: a request whose description starts with its subject', () => {
  test('is shown by its description alone', async () => {
    const description = 'There are ants all along the back lanai door and they keep coming in every morning since the rain stopped last week';
    const row = formRow({ subject: description.slice(0, 80), description, metadata: { writer: 'portal_form' } });
    expect((await customerAskedFacts(SVC, fakeDbh({ rows: [row] }))).items[0].text).toBe(description);
  });
  test('a different subject keeps both', () => {
    expect(_test.requestRowText({ subject: 'Lawn Care', description: 'Brown patch', source: null, metadata: { writer: 'portal_form' } })).toBe('Lawn Care: Brown patch');
    expect(_test.requestRowText({ subject: 'LAWN care', description: 'lawn care: brown patch', source: null, metadata: '{"writer":"portal_form"}' })).toBe('lawn care: brown patch');
  });
});

describe('customerAskedFacts: reschedule note dates are derived in JS, with validation', () => {
  const created = '2026-11-10T10:00:00.000Z';
  const now = new Date('2026-11-27T12:00:00Z');
  const head = 'Appointment svc-1: Pest on 2026-12-01\nCustomer notes: first';
  const update = (day) => `${head}\nCustomer updated ${day}:\nCustomer notes: second`;

  test('a real update date is noon Eastern, the one timestamp used to rank and to show', () => {
    expect(_test.rescheduleNote(update('2026-11-25'), created, now)).toEqual({ note: 'second', at: new Date('2026-11-25T17:00:00.000Z') });
  });

  test.each([
    ['not a calendar date', '2026-13-45'],
    ['a date in the future', '2027-01-05'],
    ['a date before the request was filed', '2026-11-01'],
  ])('%s falls back to the row date', (_n, day) => {
    expect(_test.rescheduleNote(update(day), created, now)).toEqual({ note: 'second', at: created });
  });

  test('the displayed and ranked time are the same value', async () => {
    const row = formRow({ source: 'customer_portal_reschedule', created_at: created, description: update('2026-11-25') });
    const facts = await customerAskedFacts(SVC, fakeDbh({ rows: [row] }));
    expect(facts.items[0].at).toBe('2026-11-25T17:00:00.000Z');
  });
});

describe('customerAskedFacts: a visit with no customer reads nothing', () => {
  const HOLD = { ...SVC, customer_id: null };
  test('a reservation hold performs no reads at all, and every builder refuses a missing customer', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const dbh = fakeDbh({ rows: [formRow()], messages: [{ body: 'hello', created_at: '2026-11-24T15:00:00.000Z' }] });
    expect(await customerAskedFacts(HOLD, dbh)).toBeNull();
    expect(await customerAskedFacts({ ...SVC, customer_id: undefined }, dbh)).toBeNull();
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(dbh.calls).toEqual([]);
    expect(mockGather).not.toHaveBeenCalled();
    expect(mockSingle).not.toHaveBeenCalled();
    expect(() => _test.portalRowsQuery(dbh, HOLD, null)).toThrow('customer_id required');
    expect(() => _test.rescheduleRowsQuery(dbh, HOLD)).toThrow('customer_id required');
    expect(dbh.calls).toEqual([]);
  });

  test('the helpers guard themselves too: no premises proof, property read, primary read or message read', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const dbh = fakeDbh({ props: [HOME] });
    expect(await _test.visitPropertyIds(HOLD, dbh, { hasEvidence: false, key: null })).toEqual([]);
    expect(await _test.portalMessageItems(HOLD, dbh, Promise.resolve(true))).toEqual([]);
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(dbh.calls).toEqual([]);
  });
});

describe('customerAskedFacts: whole-number amounts with a pricing word or billing unit', () => {
  test.each([
    'quoted 149 per application', 'I was quoted 149', 'it is 149/month', '149 a visit', 'for 149', '$149', 'about 149 dollars',
    'the 149 price', '149 total cost', 'charged 85 last time', 'it was 85 each visit', '85 per month',
  ])('"%s" is a price', (text) => expect(_test.moneyFree(text)).toBe(false));

  test.each([
    'room 149', '3 dogs in the yard', 'gate code is the one on the lockbox', 'Please come at 9 or 10', 'Unit 12, back door', 'apartment 305 building B',
    'two cats and 4 kids', 'ants since 2025',
  ])('"%s" stays', (text) => expect(_test.moneyFree(text)).toBe(true));

  test('an item with such a phrase is dropped by the shared screen', async () => {
    mockGather.mockResolvedValue(asks([askItem({ id: 'text:1', text: 'They quoted 149 per application for ants.' }), askItem({ id: 'text:2', text: 'Ants in room 12.' })]));
    expect((await customerAskedFacts(SVC, fakeDbh())).items.map((i) => i.text)).toEqual(['Ants in room 12.']);
  });
});

describe('customerAskedFacts: the reschedule ranking time is bounded to now', () => {
  const created = '2026-11-27T13:00:00.000Z'; // 8 AM ET
  const text = (day) => `Appointment svc-1: Pest on 2026-12-01\nCustomer notes: first\nCustomer updated ${day}:\nCustomer notes: second`;

  test('a same-morning update ranks at now, not at the noon still ahead', () => {
    const now = new Date('2026-11-27T14:00:00.000Z'); // 9 AM ET
    expect(_test.rescheduleNote(text('2026-11-27'), created, now)).toEqual({ note: 'second', at: now });
  });

  test('a same-day update after noon ranks at noon; one filed after noon keeps the request time', () => {
    expect(_test.rescheduleNote(text('2026-11-27'), created, new Date('2026-11-27T20:00:00.000Z')).at).toEqual(new Date('2026-11-27T17:00:00.000Z'));
    expect(_test.rescheduleNote(text('2026-11-27'), '2026-11-27T19:00:00.000Z', new Date('2026-11-27T20:00:00.000Z')).at).toEqual(new Date('2026-11-27T19:00:00.000Z'));
  });

  test('a day still ahead of today falls back to the row date', () => {
    expect(_test.rescheduleNote(text('2026-11-28'), created, new Date('2026-11-27T14:00:00.000Z')).at).toBe(created);
  });

  test('end to end: the same-morning update is not outranked by an older ask', async () => {
    const realNow = Date.now;
    jest.useFakeTimers({ now: new Date('2026-11-27T14:00:00.000Z'), doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] });
    try {
      const rows = [
        formRow({ subject: 'Older ask', description: 'Brown patch', metadata: { writer: 'portal_form' }, created_at: '2026-11-27T12:00:00.000Z' }),
        formRow({ subject: 'Reschedule', source: 'customer_portal_reschedule', created_at: created, description: text('2026-11-27') }),
      ];
      const facts = await customerAskedFacts(SVC, fakeDbh({ rows }));
      expect(facts.items[0]).toMatchObject({ text: 'second', at: '2026-11-27T14:00:00.000Z' });
    } finally {
      jest.useRealTimers();
      Date.now = realNow;
    }
  });
});

describe('customerAskedFacts: this appointment\'s reschedule requests do not depend on the portal read depth', () => {
  test('a reschedule row is returned by its own query even when the portal read returns nothing', async () => {
    const rows = [formRow({ subject: 'Reschedule', source: 'customer_portal_reschedule', description: 'Appointment svc-1: Pest on 2026-12-01\nCustomer notes: Friday please' })];
    const dbh = fakeDbh({ rows });
    const facts = await customerAskedFacts(SVC, dbh);
    expect(facts.items[0]).toMatchObject({ text: 'Friday please', appointment: true });
    expect(dbh.calls.filter((c) => c[0] === 'service_requests' && c[1] === 'where' && c[2]?.source === 'customer_portal_reschedule')).toHaveLength(1);
  });
});

describe('customerAskedFacts: every screen runs on the full text, before the 280-character cut', () => {
  const filler = `${'The ants keep coming in by the back door. '.repeat(8)}`; // well past 280 characters
  const withPriceLate = `${filler}They quoted 149 per application last time.`;
  const withLinkLate = `${filler}Photos are at photos.example.dev/yard`;

  test('a price after the cut: a typed request is reduced to its subject, other kinds are dropped', async () => {
    const row = formRow({ subject: 'Ants at the back door', description: withPriceLate, metadata: { writer: 'portal_form' } });
    mockGather.mockResolvedValue(asks([askItem({ id: 'text:1', text: withPriceLate })]));
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const svc = { ...SVC, self_booking_id: 'sb-1', scheduled_date: '2026-11-27', notes: `Self-booked. Notes: ${withPriceLate}` };
    const facts = await customerAskedFacts(svc, fakeDbh({ rows: [row], booking: { customer_notes: withPriceLate, source: 'direct' }, messages: [{ body: withPriceLate, created_at: '2026-11-24T15:00:00.000Z' }] }));
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(facts).toBeNull();
  });

  test('a link after the cut drops the item', async () => {
    const row = formRow({ subject: 'Ants', description: withLinkLate, metadata: { writer: 'portal_form' } });
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: `Self-booked. Notes: ${withLinkLate}` };
    const facts = await customerAskedFacts(svc, fakeDbh({ rows: [row], booking: { customer_notes: withLinkLate, source: 'direct' } }));
    expect(facts).toBeNull();
  });
});

describe('customerAskedFacts: the link screen is the texts screen, on every kind', () => {
  const LINKS = ['bit.ly/abc', 'is.gd/x1', 'rb.gy/zz', 'photos.example.dev/yard', 'see example.dev', 'www.example.com', 'https://example.org/x'];

  test.each(LINKS)('a bare or shortened link (%s) drops an item of every kind', async (link) => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const words = `Ants are back, details at ${link}`;
    mockGather.mockResolvedValue(asks([
      askItem({ id: 'booking:svc-1', source: 'request_form', text: words }),
      askItem({ id: 'text:1', text: words }),
    ]));
    const rows = [
      formRow({ subject: 'Ants', description: words, metadata: { writer: 'portal_form' } }),
      formRow({ subject: 'Reschedule', source: 'customer_portal_reschedule', description: `Appointment svc-1: Pest on 2026-12-01\nCustomer notes: ${words}` }),
    ];
    const svc = { ...SVC, self_booking_id: 'sb-1', scheduled_date: '2026-11-27', notes: `Self-booked. Notes: ${words}` };
    const facts = await customerAskedFacts(svc, fakeDbh({ rows, booking: { customer_notes: words, source: 'direct' }, messages: [{ body: words, created_at: '2026-11-24T15:00:00.000Z' }] }));
    delete process.env.GATE_PORTAL_MESSAGES;
    // The typed request's subject comes from its description, so it is held with it: nothing survives.
    expect(facts).toBeNull();
  });

  test('ordinary sentences are not links', async () => {
    mockGather.mockResolvedValue(asks([askItem({ id: 'text:1', text: 'Ants are back. Thanks, see you Tuesday.' })]));
    expect((await customerAskedFacts(SVC, fakeDbh())).items).toHaveLength(1);
  });
});

describe('customerAskedFacts: one copy per wording within a scope, the newest kept', () => {
  test('words that are the booking note and also an account-wide message both show', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const svc = { ...SVC, self_booking_id: 'sb-1', scheduled_date: '2026-11-27', notes: 'Self-booked. Notes: Please text first' };
    const facts = await customerAskedFacts(svc, fakeDbh({ booking: { customer_notes: 'Please text first', source: 'direct' }, messages: [{ body: 'Please text first', created_at: '2026-11-24T15:00:00.000Z' }] }));
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(facts.items.map((i) => i.kind).sort()).toEqual(['booking_note', 'portal_message']);
  });

  test('within the account scope the first by priority wins: the portal request before the portal message', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const rows = [formRow({ subject: 'Dog is in the yard', description: 'Dog is in the yard', metadata: { writer: 'portal_form' }, created_at: '2026-11-20T10:00:00.000Z' })];
    const facts = await customerAskedFacts({ ...SVC, scheduled_date: '2026-11-27' }, fakeDbh({ rows, messages: [{ body: 'Dog is in the yard', created_at: '2026-11-25T15:00:00.000Z' }] }));
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(facts.items).toHaveLength(1);
    expect(facts.items[0]).toMatchObject({ kind: 'portal_request', at: '2026-11-20T10:00:00.000Z' });
  });

  test('a reschedule note and the same words said account-wide both show', async () => {
    const rows = [
      formRow({ subject: 'Move it', source: 'customer_portal_reschedule', created_at: '2026-11-21T10:00:00.000Z', description: 'Appointment svc-1: Pest on 2026-12-01\nCustomer notes: Friday works' }),
      formRow({ subject: 'Friday works', description: 'Friday works', metadata: { writer: 'portal_form' }, created_at: '2026-11-22T10:00:00.000Z' }),
    ];
    const facts = await customerAskedFacts(SVC, fakeDbh({ rows }));
    expect(facts.items).toHaveLength(2);
  });
});

describe('customerAskedFacts: the texts feature\'s body screen on every free-text item', () => {
  const VISIT = { ...SVC, scheduled_date: '2026-11-27' };
  const prefs = [{ neighborhood_gate_code: null, property_gate_code: '#7788', garage_code: null, lockbox_code: 'blue42' }];
  const card = 'My card is 4111 1111 1111 1111 for the deposit';

  test('a booking note with a card number is dropped', async () => {
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: `Self-booked. Notes: ${card}` };
    expect(await customerAskedFacts(svc, fakeDbh({ booking: { customer_notes: card, source: 'direct' } }))).toBeNull();
  });

  test('a portal message that names another property\'s stored lockbox code is dropped, an ordinary one shows', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const messages = [
      { body: 'The lockbox is blue42 at the rental', created_at: '2026-11-24T15:00:00.000Z' },
      { body: 'Please come after noon', created_at: '2026-11-24T16:00:00.000Z' },
    ];
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages, prefs }));
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(facts.items.map((i) => i.text)).toEqual(['Please come after noon']);
  });

  test('a filed access code is a stored code too', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: [{ body: 'use the code zebra on the side door', created_at: '2026-11-24T15:00:00.000Z' }], filed: [{ code: 'zebra' }] }));
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(facts).toBeNull();
  });

  test('a request that says "gate 4521" is dropped, subject included', async () => {
    const row = formRow({ subject: 'Gate 4521 is stuck', description: 'Gate 4521 is stuck', metadata: { writer: 'portal_form' } });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [row] }))).toBeNull();
  });

  test('a typed request whose full description is held shows nothing, though its subject alone would pass', async () => {
    const row = formRow({ subject: 'Ants in the kitchen', description: 'Ants in the kitchen. The gate code is 4521 if needed.', metadata: { writer: 'portal_form' } });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [row] }))).toBeNull();
  });

  test('only a generated service label may stand alone: a pricing flow row and a card or chat row keep their subject', async () => {
    const flow = formRow({ subject: 'Lawn care review requested', description: 'Customer asked: price? It is $149.', metadata: { writer: 'portal_flow' } });
    const card = formRow({ subject: 'Quote requested in portal chat: Lawn Care', description: 'Their words: gate 4521', source: 'portal_chat' });
    expect((await customerAskedFacts(SVC, fakeDbh({ rows: [flow, card] }))).items.map((i) => i.text).sort()).toEqual(['Lawn care review requested', 'Quote requested in portal chat: Lawn Care']);
  });

  test('credential, sign-in and payment cues are held; times, dates and plain asks are not', async () => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    const bodies = ['my verification code is on the way', 'password: hunter2', 'my account number is on file', 'the cvv is on the back', 'Please come between 9:30 and 11:00 on 11/30', 'Nov 30 works if the dog is inside'];
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: bodies.map((body, n) => ({ body, created_at: `2026-11-24T1${n}:00:00.000Z` })) }));
    delete process.env.GATE_PORTAL_MESSAGES;
    expect(facts.items.map((i) => i.text).sort()).toEqual(['Nov 30 works if the dog is inside', 'Please come between 9:30 and 11:00 on 11/30']);
  });

  test('the stored codes are read once per call, and unreadable codes return no free-text item at all', async () => {
    const dbh = fakeDbh({ rows: [formRow()], codesFail: true });
    mockGather.mockResolvedValue(asks([askItem({ id: 'booking:svc-1', source: 'request_form', text: 'Ants in the kitchen.' })]));
    expect(await customerAskedFacts(SVC, dbh)).toBeNull();
    expect(dbh.calls.filter((c) => c[0] === 'service_requests')).toEqual([]);
    expect(mockGather).not.toHaveBeenCalled();
    const ok = fakeDbh({ rows: [formRow()] });
    await customerAskedFacts(SVC, ok);
    expect(ok.calls.filter((c) => c[0] === 'property_preferences' && c[1] === 'where')).toHaveLength(1);
    expect(ok.calls.filter((c) => c[0] === 'customer_access_codes' && c[1] === 'where')).toHaveLength(1);
  });
});

describe('customerAskedFacts: portal messages are screened as a sequence, like the texts', () => {
  const VISIT = { ...SVC, scheduled_date: '2026-11-27' };
  const at = (n) => `2026-11-24T1${n}:00:00.000Z`;
  beforeEach(() => { process.env.GATE_PORTAL_MESSAGES = 'true'; });
  afterAll(() => { delete process.env.GATE_PORTAL_MESSAGES; });

  test('"my verification code is" / "48" / "1": all dropped, the later ordinary ask stays', async () => {
    // Read newest first, as the query returns them.
    const messages = [
      { body: 'Please come after noon', created_at: at(5) },
      { body: '1', created_at: at(3) },
      { body: '48', created_at: at(2) },
      { body: 'my verification code is', created_at: at(1) },
    ];
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages }));
    expect(facts.items.map((i) => i.text)).toEqual(['Please come after noon']);
  });

  test('a card number sent a few digits at a time is dropped, the pieces included', async () => {
    const messages = [
      { body: '1111', created_at: at(4) }, { body: '1111', created_at: at(3) }, { body: '4111', created_at: at(2) },
      { body: 'Dog is in the yard', created_at: at(1) },
    ];
    expect((await customerAskedFacts(VISIT, fakeDbh({ messages }))).items.map((i) => i.text)).toEqual(['Dog is in the yard']);
  });

  test('the sequence runs over the whole window before the display cap, so a held message past the five shown still holds its reply', async () => {
    const ordinary = Array.from({ length: 5 }, (_, n) => ({ body: `Gate is open ${'a'.repeat(n)}`, created_at: `2026-11-25T1${n}:00:00.000Z` }));
    const messages = [...ordinary.reverse(), { body: '7', created_at: at(2) }, { body: 'my verification code is', created_at: at(1) }];
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages }));
    expect(facts.items).toHaveLength(5);
    expect(JSON.stringify(facts)).not.toMatch(/verification|"7"/);
  });

  test('an ordinary word reply after an ordinary message is not held; a bare number never shows', async () => {
    const messages = [{ body: 'Thanks', created_at: at(3) }, { body: '9', created_at: at(2) }, { body: 'How many techs will come', created_at: at(1) }];
    expect((await customerAskedFacts(VISIT, fakeDbh({ messages }))).items.map((i) => i.text).sort()).toEqual(['How many techs will come', 'Thanks']);
  });
});

describe('customerAskedFacts: a portal message with no letters never shows, at either cutoff', () => {
  const VISIT = { ...SVC, scheduled_date: '2026-11-27' };
  beforeEach(() => { process.env.GATE_PORTAL_MESSAGES = 'true'; });
  afterAll(() => { delete process.env.GATE_PORTAL_MESSAGES; });
  const ordinary = (n) => ({ body: `Gate is open ${'a'.repeat(n)}`, created_at: `2026-11-25T1${n % 10}:00:00.000Z` });

  test.each(['48', '1', ' 4 5 ', '4-8', '１２', '(48).', '٤٨'])('"%s" is dropped whatever surrounds it', async (body) => {
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: [ordinary(1), { body, created_at: '2026-11-21T10:00:00.000Z' }] }));
    expect(facts.items.map((i) => i.text)).toEqual(['Gate is open a']);
  });

  test('the credential prompt just outside the 7-day window: its "48" and "1" inside show nothing', async () => {
    // The window query never returns the prompt; only its digit replies are inside.
    const messages = [{ body: '1', created_at: '2026-11-20T10:05:00.000Z' }, { body: '48', created_at: '2026-11-20T10:01:00.000Z' }];
    expect(await customerAskedFacts(VISIT, fakeDbh({ messages }))).toBeNull();
  });

  test('the credential prompt just outside the 40-row read: the oldest rows "48" and "1" show nothing', async () => {
    const recent = Array.from({ length: 38 }, (_, n) => ({ body: `see photos.example.dev/${n}`, created_at: `2026-11-26T${String(10 + (n % 10)).padStart(2, '0')}:00:00.000Z` }));
    const messages = [...recent, { body: '1', created_at: '2026-11-21T10:05:00.000Z' }, { body: '48', created_at: '2026-11-21T10:01:00.000Z' }];
    expect(messages).toHaveLength(40);
    expect(await customerAskedFacts(VISIT, fakeDbh({ messages }))).toBeNull();
  });

  test('a message with letters and a short number stays', async () => {
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: [{ body: 'Come at 9 please', created_at: '2026-11-25T10:00:00.000Z' }] }));
    expect(facts.items).toHaveLength(1);
  });
});

describe('customerAskedFacts: office-only words show nothing, in every free-text kind', () => {
  const OFFICE = 'The tech killed my dog\'s favorite plants with the spray';
  test('a typed request, a booking note and a reschedule note that are office-only are dropped', async () => {
    const row = formRow({ subject: OFFICE, description: OFFICE, metadata: { writer: 'portal_form' } });
    const resched = formRow({ subject: 'Reschedule', source: 'customer_portal_reschedule', description: `Appointment svc-1: Pest on 2026-12-01\nCustomer notes: ${OFFICE}` });
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: `Self-booked. Notes: ${OFFICE}` };
    expect(await customerAskedFacts(svc, fakeDbh({ rows: [row, resched], booking: { customer_notes: OFFICE, source: 'direct' } }))).toBeNull();
  });

  test('ordinary words in the same kinds still show', async () => {
    const row = formRow({ subject: 'Ants in the kitchen', description: 'Ants in the kitchen', metadata: { writer: 'portal_form' } });
    expect((await customerAskedFacts(SVC, fakeDbh({ rows: [row] }))).items).toHaveLength(1);
  });
});

describe('customerAskedFacts: the booking row must be this customer\'s', () => {
  const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Please text first' };
  test('the lookup binds both the booking id and the visit\'s customer', async () => {
    const dbh = fakeDbh({ booking: { customer_id: 'cust-1', customer_notes: 'Please text first', source: 'direct' } });
    expect((await customerAskedFacts(svc, dbh)).items[0].text).toBe('Please text first');
    expect(dbh.calls.find((c) => c[0] === 'self_booked_appointments' && c[1] === 'where')[2]).toEqual({ id: 'sb-1', customer_id: 'cust-1' });
  });
  test('a booking row of another customer yields no note, even though the visit notes carry words', async () => {
    expect(await customerAskedFacts(svc, fakeDbh({ booking: { customer_id: 'cust-9', customer_notes: 'Other words', source: 'direct' } }))).toBeNull();
  });
});

describe('customerAskedFacts: the complete request text passes every screen on both branches', () => {
  const OFFICE = 'The tech killed my plants with the spray';
  test('a typed request whose SUBJECT differs from its description is screened as one text', async () => {
    const row = formRow({ subject: 'Gate 4521 problem', description: 'Please call me', metadata: { writer: 'portal_form' } });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [row] }))).toBeNull();
    const office = formRow({ subject: OFFICE, description: 'Please call me', metadata: { writer: 'portal_form' } });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [office] }))).toBeNull();
  });
  test('a row marked portal_flow, or a card row, is not trusted: its subject shows only if it passes every screen', async () => {
    const flowBad = formRow({ subject: 'Lawn care at $149 per visit', description: 'x', metadata: { writer: 'portal_flow' } });
    const flowOffice = formRow({ subject: OFFICE, description: 'x', metadata: { writer: 'portal_flow' } });
    const cardBad = formRow({ subject: 'Open the gate with 4521', description: 'x', source: 'portal_chat' });
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [flowBad, flowOffice, cardBad] }))).toBeNull();
    const ok = formRow({ subject: 'Lawn care review requested', description: 'x', metadata: { writer: 'portal_flow' } });
    expect((await customerAskedFacts(SVC, fakeDbh({ rows: [ok] }))).items[0].text).toBe('Lawn care review requested');
  });
});

describe('customerAskedFacts: a marked typed row with no description', () => {
  test('shows its subject when the subject passes every screen; held or unmarked shows nothing', async () => {
    const empty = (subject, metadata = { writer: 'portal_form' }) => formRow({ subject, description: '', metadata });
    expect((await customerAskedFacts(SVC, fakeDbh({ rows: [empty('Ants in the kitchen')] }))).items.map((i) => i.text)).toEqual(['Ants in the kitchen']);
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [empty('Gate 4521 problem')] }))).toBeNull();
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [empty('My dog got sick after your spray')] }))).toBeNull();
    expect(await customerAskedFacts(SVC, fakeDbh({ rows: [empty('Ants in the kitchen', { propertyId: 'prop-1' })] }))).toBeNull();
  });
});

describe('customerAskedFacts: cadence prices with no dollar sign', () => {
  test.each([
    '49 a month', '49/mo', '49 per month', '45 monthly', '99 a year', '35/visit', '40 per visit', '60 a quarter', '49 bucks', '5 a visit',
    '99 yearly', '20 weekly', '45 / month', '４９ a month', 'it was 49 per application',
  ])('"%s" is a price', (text) => expect(_test.moneyFree(text)).toBe(false));

  test.each([
    '2 dogs', '3 times a month', 'twice a month', 'once a week', 'every 2 weeks', '3 a day', 'room 12', 'ants for 2 weeks', 'a month ago', '2 cats and 4 kids',
  ])('"%s" stays', (text) => expect(_test.moneyFree(text)).toBe(true));
});

describe('customerAskedFacts: repeated wording takes no slot before a source\'s cap', () => {
  const VISIT = { ...SVC, scheduled_date: '2026-11-27' };
  beforeEach(() => { process.env.GATE_PORTAL_MESSAGES = 'true'; });
  afterAll(() => { delete process.env.GATE_PORTAL_MESSAGES; });

  test('six copies of one message do not push distinct older messages out of the five', async () => {
    const copies = Array.from({ length: 6 }, (_, n) => ({ body: 'Please come after noon', created_at: `2026-11-25T1${n}:00:00.000Z` }));
    const older = ['Dog is in the yard', 'Side gate sticks', 'Call before you arrive'].map((body, n) => ({ body, created_at: `2026-11-22T1${n}:00:00.000Z` }));
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages: [...copies.reverse(), ...older.reverse()] }));
    expect(facts.items.map((i) => i.text).sort()).toEqual(['Call before you arrive', 'Dog is in the yard', 'Please come after noon', 'Side gate sticks']);
  });

  test('spelling does not hide a repeat: case, spaces, full-width letters and trailing punctuation', async () => {
    const messages = ['Gate is open!', 'gate  is   open', 'Ｇａｔｅ is open.', 'GATE IS OPEN...'].map((body, n) => ({ body, created_at: `2026-11-25T1${n}:00:00.000Z` }));
    expect((await customerAskedFacts(VISIT, fakeDbh({ messages }))).items).toHaveLength(1);
  });

  test('five requests and five messages: wording repeated across them takes one slot, the distinct ones all show', async () => {
    const rows = ['A', 'B', 'C', 'D', 'E'].map((x, n) => formRow({ subject: `Ask ${x}`, description: `Ask ${x}`, metadata: { writer: 'portal_form' }, created_at: `2026-11-1${n}T10:00:00.000Z` }));
    const messages = [
      ...['Ask A', 'Ask B', 'Ask C', 'Ask D', 'Ask E'].map((body, n) => ({ body, created_at: `2026-11-24T1${n}:00:00.000Z` })),
      { body: 'Brand new question', created_at: '2026-11-23T10:00:00.000Z' },
    ];
    const facts = await customerAskedFacts(VISIT, fakeDbh({ rows, messages }));
    expect(facts.items.map((i) => i.text).sort()).toEqual(['Ask A', 'Ask B', 'Ask C', 'Ask D', 'Ask E', 'Brand new question']);
  });

  test('Codex #8699: a copy cut by its own source cap does not hide the same words in a source with room', async () => {
    // Six distinct requests: the oldest (Ask F) is past the five-request cap. A message repeating it must still show.
    const rows = ['A', 'B', 'C', 'D', 'E', 'F'].map((x, n) => formRow({ subject: `Ask ${x}`, description: `Ask ${x}`, metadata: { writer: 'portal_form' }, created_at: `2026-11-1${9 - n}T10:00:00.000Z` }));
    const messages = [{ body: 'Ask F', created_at: '2026-11-25T10:00:00.000Z' }];
    const facts = await customerAskedFacts(VISIT, fakeDbh({ rows, messages }));
    const shown = facts.items.map((i) => `${i.kind}:${i.text}`);
    expect(shown.filter((x) => x.startsWith('portal_request:'))).toHaveLength(5);
    expect(shown).toContain('portal_message:Ask F');
    expect(shown).not.toContain('portal_request:Ask F');
  });

  test('the return reason keeps its slot', async () => {
    mockGather.mockResolvedValue(asks([askItem({ id: 'booking:svc-1', source: 'request_form', at: '2026-11-01T15:00:00.000Z', text: 'Ants in the kitchen.' })]));
    const messages = Array.from({ length: 12 }, (_, n) => ({ body: `Message number ${'x'.repeat(n + 1)}`, created_at: `2026-11-2${n % 10}T15:00:00.000Z` }));
    const facts = await customerAskedFacts(VISIT, fakeDbh({ messages }));
    expect(facts.items.some((i) => i.kind === 'reservice_reason')).toBe(true);
    expect(facts.items.length).toBeLessThanOrEqual(8);
  });
});

describe('customerAskedFacts: the return reason is never the copy that yields', () => {
  test('a booking note or a reschedule note with the same words does not displace it', async () => {
    mockGather.mockResolvedValue(asks([askItem({ id: 'booking:svc-1', source: 'request_form', at: '2026-11-20T15:00:00.000Z', text: 'Ants in the kitchen.' })]));
    const rows = [formRow({ subject: 'Reschedule', source: 'customer_portal_reschedule', created_at: '2026-11-25T10:00:00.000Z', description: 'Appointment svc-1: Pest on 2026-12-01\nCustomer notes: Ants in the kitchen.' })];
    const svc = { ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Ants in the kitchen.' };
    const facts = await customerAskedFacts(svc, fakeDbh({ rows, booking: { customer_notes: 'Ants in the kitchen.', source: 'direct' } }));
    expect(facts.items.map((i) => i.kind)).toEqual(['reservice_reason']);
    expect(facts.items[0].text).toBe('Ants in the kitchen.');
  });
});

describe('customerAskedFacts: account-wide re-service messages', () => {
  test('the account-wide flag is kept, on the texts that carry it only', async () => {
    mockGather.mockResolvedValue(asks([
      askItem({ id: 'text:1', text: 'Roaches at the rental.', accountWide: true }),
      askItem({ id: 'booking:svc-1', source: 'request_form', text: 'Ants in the kitchen.' }),
    ]));
    const facts = await customerAskedFacts(SVC, fakeDbh());
    expect(facts.items.find((i) => i.kind === 'reservice_words').accountWide).toBe(true);
    expect(facts.items.find((i) => i.kind === 'reservice_reason').accountWide).toBeUndefined();
  });
});

describe('customerAskedFacts: failures and caps', () => {
  test('every read failing omits the key, logs error codes only, and never throws', async () => {
    mockGather.mockRejectedValue(Object.assign(new Error('customer text in message'), { code: 'XX000' }));
    const facts = await customerAskedFacts({ ...SVC, self_booking_id: 'sb-1' }, fakeDbh({ fail: true }));
    expect(facts).toBeNull();
    const logged = logger.warn.mock.calls.map((c) => c[0]).join('\n');
    expect(logged).toContain('XX000');
    expect(logged).toContain('ECONNRESET');
    expect(logged).not.toMatch(/customer text/);
  });

  test('one failed source leaves the others', async () => {
    mockGather.mockResolvedValue(asks([askItem({ id: 'booking:svc-1', source: 'request_form', text: 'Ants in the kitchen.' })]));
    const dbh = fakeDbh({ fail: true });
    const facts = await customerAskedFacts({ ...SVC, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Beware of the dog' }, dbh);
    expect(facts.items.map((i) => i.kind)).toEqual(['reservice_reason']);
  });

  test('caps: 8 items, 280 characters each, repeats of one wording collapse', async () => {
    const long = `${'word '.repeat(100)}end`;
    mockGather.mockResolvedValue(asks(Array.from({ length: 10 }, (_, n) => askItem({
      id: `text:${n}`, at: `2026-11-${String(10 + n).padStart(2, '0')}T14:00:00.000Z`, text: n === 9 ? long : `Ants in room ${n}.`,
    }))));
    const rows = [
      formRow({ created_at: '2026-11-01T10:00:00.000Z' }),
      formRow({ created_at: '2026-11-02T10:00:00.000Z' }),
    ];
    const facts = await customerAskedFacts(SVC, fakeDbh({ rows }));
    expect(facts.items).toHaveLength(MAX_ITEMS);
    expect(facts.items[0].text.length).toBeLessThanOrEqual(MAX_TEXT_CHARS);
    expect(facts.items[0].text.endsWith('…')).toBe(true);
    const times = facts.items.map((i) => Date.parse(i.at));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
  });
});

describe('customerAskedFacts: only what was said since the last completed service', () => {
  const VISIT = { ...SVC, scheduled_date: '2026-11-27' };
  const rows = [
    formRow({ description: 'Wasps on the porch', created_at: '2026-11-24T15:00:00.000Z' }),
    formRow({ description: 'Ants last month', created_at: '2026-10-02T15:00:00.000Z' }),
    { subject: 'Reschedule', source: 'customer_portal_reschedule', created_at: '2026-10-01T15:00:00.000Z', description: 'Appointment svc-1: Pest on 2026-11-20\nCustomer notes: Mornings are better' },
  ];
  const messages = [
    // 11:30 PM Eastern on Nov 22, the day before the service, though Nov 23 in UTC; then the morning of the service day.
    { body: 'Please skip the shed', created_at: '2026-11-23T04:30:00.000Z' },
    { body: 'Dog will be inside', created_at: '2026-11-23T14:00:00.000Z' },
  ];
  let lastDay;
  beforeEach(() => {
    process.env.GATE_PORTAL_MESSAGES = 'true';
    lastDay = jest.spyOn(require('../services/tech-visit-texts'), 'lastServiceDay');
  });
  afterEach(() => { lastDay.mockRestore(); delete process.env.GATE_PORTAL_MESSAGES; });
  const texts = async (svc = VISIT) => (await customerAskedFacts(svc, fakeDbh({ rows, messages }))).items.map((i) => i.text);

  test('older portal requests and messages are left out by Eastern day; this appointment\'s own reschedule note stays', async () => {
    lastDay.mockResolvedValue('2026-11-23');
    expect(await texts()).toEqual(['Pest issue: Wasps on the porch', 'Dog will be inside', 'Mornings are better']);
  });

  test('the booking note and the re-service words stay whatever their age', async () => {
    lastDay.mockResolvedValue('2026-11-26');
    mockGather.mockResolvedValue(asks([askItem({ id: 'booking:svc-1', source: 'request_form', text: 'Ants in the kitchen.' }), askItem({ text: 'Worse today.' })]));
    expect(await texts({ ...VISIT, self_booking_id: 'sb-1', notes: 'Self-booked. Notes: Please text first' }))
      .toEqual(expect.arrayContaining(['Ants in the kitchen.', 'Worse today.', 'Please text first', 'Mornings are better']));
  });

  test('with no known last service nothing is left out', async () => {
    lastDay.mockResolvedValue(null);
    expect(await texts()).toHaveLength(5);
  });
});
