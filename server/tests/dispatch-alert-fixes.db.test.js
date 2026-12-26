/**
 * dispatch-alert-fixes.js against live Postgres: an open alert resolves itself once the record says its problem is gone,
 * and not before. Made-up records; every row is deleted after.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

maybeDescribe('dispatch alerts whose problem is gone (live Postgres)', () => {
  let db;
  let closeFixedAlerts;
  let customer;
  const made = [];

  const insert = async (table, row) => {
    const [saved] = await db(table).insert(row).returning('*');
    made.unshift([table, saved.id]);
    return saved;
  };
  const alert = (type, payload, visit) => insert('dispatch_alerts', { type, severity: 'warn', job_id: visit?.id, payload: JSON.stringify(payload) });
  const visitThat = (trackState, more = {}) => insert('scheduled_services', {
    customer_id: customer.id, scheduled_date: '2099-01-15', service_type: 'Fixture Lawn Care', status: 'confirmed', track_state: trackState, ...more,
  });
  let bills = 0;
  const invoiceThat = (patch) => insert('invoices', {
    customer_id: customer.id, invoice_number: `FIX-${process.pid}-${bills += 1}`, token: `fixture-fix-${process.pid}-${bills}`, status: 'draft', total: 10, ...patch,
  });
  const now = ({ id }) => db('dispatch_alerts').where({ id }).first('resolved_at', 'resolved_by', 'payload');
  const isOpen = async (row) => (await now(row)).resolved_at === null;

  beforeAll(async () => {
    db = require('../models/db');
    ({ closeFixedAlerts } = require('../services/dispatch-alert-fixes'));
    customer = await insert('customers', { first_name: 'Pat', last_name: 'Fixture', phone: '+15555557303', active: true, pipeline_stage: 'active_customer' });
  });
  afterEach(() => { delete process.env.ATTENTION_BELLS; });
  afterAll(async () => {
    for (const [table, id] of made) await db(table).where({ id }).del();
    await db.destroy();
  });

  const STATES = ['scheduled', 'en_route', 'on_property', 'complete', 'cancelled'];
  test.each([
    ['mark_en_route', ['en_route', 'on_property', 'complete', 'cancelled']],
    ['mark_on_property', ['on_property', 'complete', 'cancelled']],
    ['mark_complete', ['complete', 'cancelled']],
    ['cancel', ['cancelled']],
  ])('a status that did not save (%s) resolves once the visit has it, or has gone further', async (action, fixedAt) => {
    const rows = [];
    for (const state of STATES) rows.push([state, await alert('track_transition_failed', { action, error: 'returned ok=false' }, await visitThat(state))]);
    await closeFixedAlerts();
    const closed = [];
    for (const [state, row] of rows) if (!await isOpen(row)) closed.push(state);
    expect(closed).toEqual(fixedAt);
  });

  // A visit moved to a later day keeps the status of its earlier attempt when clearing it is what failed (stale_heal_failed).
  test.each([
    ['only an earlier attempt', { en_route_at: '2099-01-10T15:00:00Z', arrived_at: '2099-01-10T15:30:00Z' }, true],
    ["the visit's own day", { en_route_at: '2099-01-15T15:00:00Z', arrived_at: '2099-01-15T15:30:00Z' }, false],
    ['both', { en_route_at: '2099-01-15T15:00:00Z', actual_start_time: '2099-01-10T15:30:00Z' }, false],
  ])('a status that stands on %s: still open is %p', async (_what, stamps, open) => {
    const row = await alert('track_transition_failed', { action: 'mark_on_property', error: 'stale_heal_failed' }, await visitThat('on_property', stamps));
    await closeFixedAlerts();
    expect(await isOpen(row)).toBe(open);
  });

  const SEND_AT = { status: 'scheduled', scheduled_send_at: '2099-01-15T15:00:00Z' };
  test.each([
    [{ status: 'draft' }, true], [{ status: 'sending' }, true],
    [SEND_AT, false], [{ ...SEND_AT, scheduled_send_attempts: 4 }, false],
    // `scheduled`, and yet nothing will send it: parked without a time, out of tries, or waiting for a review.
    [{ status: 'scheduled' }, true], [{ ...SEND_AT, scheduled_send_attempts: 5 }, true],
    [{ ...SEND_AT, scheduled_send_error: 'chemical_addon_review: waits' }, true],
    [{ status: 'sent' }, false], [{ status: 'paid' }, false], [{ status: 'void' }, false],
    [{ status: 'draft', archived_at: new Date() }, false],
  ])('a held invoice that is %p: still open is %p', async (patch, open) => {
    const invoice = await invoiceThat(patch);
    const row = await alert('collection_hold_invoice_queue_failed', { invoiceId: invoice.id, customerId: customer.id });
    await closeFixedAlerts();
    expect(await isOpen(row)).toBe(open);
  });

  test('nobody judged it: no person is on it, and the same problem may raise a new alert', async () => {
    const row = await alert('track_transition_failed', { action: 'mark_complete' }, await visitThat('complete'));
    expect(await closeFixedAlerts()).toBe(1);
    expect(await now(row)).toMatchObject({ resolved_by: null, payload: { action: 'mark_complete', superseded_at: expect.any(String) } });
    expect(await closeFixedAlerts()).toBe(0);
  });

  test("a person's to judge, or money: these stay until Done", async () => {
    const visit = await visitThat('complete');
    await invoiceThat({ status: 'sent' });
    const rows = [
      await alert('customer_concern', { note: 'Brown patches' }, visit),
      await alert('application_limit', { product_name: 'Sample 65 WG' }, visit),
      await alert('setup_fee_office_billing', { amount: 99, customerId: customer.id }, visit),
      await alert('collection_hold_invoice_queue_failed', { invoiceId: 'not an id' }),
    ];
    expect(await closeFixedAlerts()).toBe(0);
    for (const row of rows) expect(await isOpen(row)).toBe(true);
  });

  test('off with the bells (ATTENTION_BELLS=off)', async () => {
    const row = await alert('track_transition_failed', { action: 'mark_complete' }, await visitThat('complete'));
    process.env.ATTENTION_BELLS = 'off';
    expect(await closeFixedAlerts()).toBe(0);
    expect(await isOpen(row)).toBe(true);
  });
});
