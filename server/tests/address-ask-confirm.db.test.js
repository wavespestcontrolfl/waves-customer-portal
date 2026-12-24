/** Confirm on the address box, through the real route and card close, on PostgreSQL. Synthetic data. */
const { randomUUID } = require('crypto');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
}));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('POST /admin/triage/confirm-address', () => {
  const db = require('../models/db');
  const router = require('../routes/admin-triage');
  const { officeClosedCall } = require('../services/call-booking-miss-watchdog');
  const handler = (path, method) => router.stack.find((l) => l.route?.path === path && l.route.methods[method]).route.stack[0].handle;
  const HOME = { address_line1: '418 Oak St', city: 'Bradenton', zip: '34205' };
  let customerId; let homeId; let callIds;

  const run = async (path, method, req) => {
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
    await handler(path, method)({ techRole: 'admin', technicianId: null, params: {}, query: {}, body: {}, ...req }, res);
    return { status: res.statusCode, ...JSON.parse(JSON.stringify(res.body)) };
  };
  const box = async (over = { property_id: homeId }) => (await run('/', 'get', {
    query: { status: 'active', address_confirmation: 'true', customer_id: customerId, ...over },
  })).address_notice;
  const confirm = (notice, over = { property_id: homeId }) => run('/confirm-address', 'post', {
    body: { customer_id: customerId, ...notice.confirm, ...over },
  });
  const card = async (callLogId, reason, street) => {
    const id = randomUUID();
    await db('triage_items').insert({
      id, call_log_id: callLogId, category: 'address_review', severity: 'high', reason_code: reason, status: 'open',
      payload: JSON.stringify({ heard_address: { street_line_1: street } }),
    });
    return id;
  };
  const cards = () => db('triage_items').whereIn('call_log_id', callIds).select('*');

  beforeEach(async () => {
    [customerId, homeId, callIds] = [randomUUID(), randomUUID(), [randomUUID(), randomUUID()]];
    await db('customers').insert({ id: customerId, first_name: 'Fixture', phone: '+19415550100', ...HOME, state: 'FL' });
    await db('customer_properties').where({ customer_id: customerId }).del();
    await db('customer_properties').insert({ id: homeId, customer_id: customerId, active: true, is_primary: true, ...HOME, state: 'FL', address_key: '418oakstreet34205' });
    await db('call_log').insert(callIds.map((id) => ({ id, customer_id: customerId, ai_address_validation: JSON.stringify({ status: 'missing_component' }) })));
  });
  afterEach(async () => {
    await db('triage_items').whereIn('call_log_id', callIds).del();
    await db('call_log').whereIn('id', callIds).del();
    await db('customer_properties').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
  });
  afterAll(() => db.destroy());

  test('one tap closes the address cards of both calls and nothing else, and the box stays gone', async () => {
    await card(callIds[0], 'address_unverified', '418 Oak St');
    await card(callIds[1], 'address_unverified', '418 Oak Street');
    const unrelated = await card(callIds[0], 'low_confidence_service', null);

    expect(await confirm(await box())).toEqual({ status: 200, ok: true, address_notice: null });
    expect(await box()).toBeNull();
    const after = await cards();
    expect(after.filter((c) => c.status === 'open').map((c) => c.id)).toEqual([unrelated]);
    expect(after.filter((c) => c.status === 'resolved').map((c) => [c.resolution_source, c.resolution_rule, c.resolution_note]))
      .toEqual(Array(2).fill(['human', 'address_confirmed', 'Address confirmed: 418 Oak St, Bradenton, 34205']));
  });

  test('the call is not counted as handled by the office, so its held visit stays', async () => {
    await card(callIds[0], 'address_unverified', '418 Oak St');
    await confirm(await box());
    expect(officeClosedCall(await cards())).toBe(false);
  });

  test('a card refreshed after the box was shown closes nothing and answers what is wrong now', async () => {
    const id = await card(callIds[0], 'address_unverified', '418 Oak St');
    await card(callIds[1], 'address_unverified', '418 Oak St');
    const seen = await box();
    await db('triage_items').where({ id }).update({
      payload: JSON.stringify({ heard_address: { street_line_1: '412 Oak St' } }), updated_at: new Date(Date.now() + 5000),
    });
    expect(await confirm(seen)).toMatchObject({ status: 409, address_notice: { kind: 'differs', confirm: null } });
    expect((await cards()).map((c) => c.status)).toEqual(['open', 'open']);
  });

  test('a call that arrived after the box was shown is not confirmed unseen', async () => {
    await card(callIds[0], 'address_unverified', '418 Oak St');
    const seen = await box();
    await card(callIds[1], 'address_unverified', '418 Oak St');
    const refused = await confirm(seen);
    expect(refused).toMatchObject({ status: 409, address_notice: { kind: 'unconfirmed' } });
    expect((await cards()).map((c) => c.status)).toEqual(['open', 'open']);
    expect(await confirm(refused.address_notice)).toMatchObject({ status: 200, address_notice: null });
  });

  test('an address edited after the box was shown is not confirmed in its place', async () => {
    await card(callIds[0], 'missing_service_address', null);
    await db('call_log').where({ id: callIds[0] }).update({ call_summary: 'Caller just moved into a house.' });
    const seen = await box();
    expect(seen).toMatchObject({ kind: 'other_home', confirm: { address: '418 Oak St, Bradenton, 34205' } });
    await db('customer_properties').where({ id: homeId }).update({ address_line1: '419 Oak St', address_key: '419oakstreet34205' });
    const refused = await confirm(seen);
    expect(refused).toMatchObject({ status: 409, address_notice: { confirm: { address: '419 Oak St, Bradenton, 34205' } } });
    expect((await cards()).map((c) => c.status)).toEqual(['open']);
  });

  test('a call moved to another customer during the tap keeps its card open', async () => {
    await card(callIds[0], 'address_unverified', '418 Oak St');
    const seen = await box();
    const relink = await db.transaction();
    await relink('call_log').where({ id: callIds[0] }).update({ customer_id: null });
    const tap = confirm(seen);
    const waiting = async () => (await db.raw("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows.length;
    for (let i = 0; i < 100 && !(await waiting()); i += 1) await new Promise((resolve) => { setTimeout(resolve, 20); });
    await relink.commit();
    expect(await tap).toMatchObject({ status: 409, address_notice: null });
    expect((await cards()).map((c) => c.status)).toEqual(['open']);
  });

  test('an estimate for an address the customer does not have on file cannot be confirmed', async () => {
    await card(callIds[0], 'address_unverified', '77 New Rd');
    const typed = { service_address: '77 New Rd, Venice, FL 34293' };
    expect(await box(typed)).toMatchObject({ kind: 'unconfirmed', confirm: null });
    expect(await confirm({ confirm: { cards: [] } }, typed)).toMatchObject({ status: 409 });
    expect(await box({ service_address: '418 Oak St, Bradenton, FL 34205' })).toMatchObject({ kind: 'differs' });
  });

  test('refuses without a customer', async () => {
    expect(await run('/confirm-address', 'post', { body: {} })).toMatchObject({ status: 400 });
  });
});
