/**
 * The bells for dispatch alerts that rang nowhere (dispatch-alert-bell-kinds.js) against live Postgres: each kind says
 * what it is and opens the right record, and Done settles the alert and its bell from either side. Made-up records;
 * every row is deleted after.
 */
const SKIP = !process.env.DATABASE_URL;
const maybeDescribe = SKIP ? describe.skip : describe;

jest.setTimeout(60000);

const BACKLOG_KEY = 'attention_bells_backlog';
const DAY = '2099-01-15';
const FOLLOW_UPS = '/admin/dispatch?tab=schedule&view=follow-ups';
const INVOICE = '00000000-0000-4000-8000-0000000000a1';

maybeDescribe('bells for open dispatch alerts (live Postgres)', () => {
  let db;
  let alerts;
  let bells;
  let NotificationService;
  let runAttentionBells;
  let savedBacklog;
  let customer;
  let person;
  let visit;
  const made = [];
  let mine = [];

  const insert = async (table, row) => {
    const [saved] = await db(table).insert(row).returning('*');
    made.unshift([table, saved.id]);
    return saved;
  };
  const alert = async (type, payload = null, row = {}) => {
    const saved = await insert('dispatch_alerts', {
      type, severity: 'warn', tech_id: person.id, job_id: visit.id, payload: payload && JSON.stringify(payload), ...row,
    });
    mine.push(saved.id);
    return saved;
  };
  // The real kinds over the alerts this test made.
  const run = () => runAttentionBells({
    kinds: bells.DISPATCH_ALERT_KINDS.map((kind) => ({ ...kind, load: async () => (await kind.load()).filter(({ id }) => mine.includes(id)) })),
  });
  const bell = (key) => db('notifications').whereRaw("metadata->>'dedupeKey' = ?", [key]).orderBy('created_at', 'desc').first();
  const bellOf = (row) => db('notifications').whereRaw("metadata->>'dispatchAlertId' = ?", [row.id]).orderBy('created_at', 'desc').first();
  const setBacklog = (value) => db('system_settings').insert({ key: BACKLOG_KEY, value: JSON.stringify(value) }).onConflict('key').merge(['value']);
  const clearBells = async () => {
    await db('notifications').whereRaw("metadata->>'dispatchAlertId' = ANY(?::text[])", [made.map(([, id]) => String(id))]).del();
    await db('notifications').whereRaw("starts_with(metadata->>'dedupeKey', 'attention-group:')").del();
  };
  const visitDay = () => `/admin/dispatch?tab=schedule&date=${DAY}&appointment=${visit.id}`;
  const customerPage = () => `/admin/customers?customerId=${customer.id}`;

  beforeAll(async () => {
    db = require('../models/db');
    alerts = require('../services/dispatch-alerts');
    bells = require('../services/dispatch-alert-bell-kinds');
    NotificationService = require('../services/notification-service');
    ({ runAttentionBells } = require('../services/attention-bells'));
    savedBacklog = await db('system_settings').where({ key: BACKLOG_KEY }).first();
    person = await insert('technicians', { name: 'Fixture Office', active: true });
    customer = await insert('customers', { first_name: 'Pat', last_name: 'Fixture', phone: '+15555557302', active: true, pipeline_stage: 'active_customer' });
    visit = await insert('scheduled_services', {
      customer_id: customer.id, technician_id: person.id, scheduled_date: DAY, service_type: 'Fixture Lawn Care', status: 'completed',
    });
  });
  // Every kind already had its first run, with nothing waiting.
  beforeEach(async () => {
    mine = [];
    await clearBells();
    await setBacklog(Object.fromEntries(bells.DISPATCH_ALERT_KINDS.map(({ prefix }) => [prefix, []])));
  });
  afterAll(async () => {
    await clearBells();
    for (const [table, id] of made) await db(table).where({ id }).del();
    await db('system_settings').where({ key: BACKLOG_KEY }).del();
    if (savedBacklog) await db('system_settings').insert(savedBacklog);
    await db.destroy();
  });

  test.each([
    ['customer_concern', { note: 'Brown patches came back. Call 555-555-0101.' }, "Schedule — Pat Fixture has a concern", 'Brown patches came back.', visitDay],
    ['customer_concern', null, 'Schedule — Pat Fixture has a concern', 'They were told we will follow up.', visitDay],
    ['application_limit', { product_name: 'Sample 65 WG', message: 'Sample 65 WG: 104% of the yearly label cap.' },
      "Schedule — Pat Fixture's visit went over a product limit", 'Sample 65 WG: 104% of the yearly label cap.', visitDay],
    ['track_transition_failed', { action: 'mark_complete', error: 'returned ok=false', actor_id: 'x' },
      "Schedule — Pat Fixture's visit status did not save", 'It should say completed.', visitDay],
    ['new_kind_of_problem', { status: 'open' }, 'Schedule — Pat Fixture, new kind of problem', 'Open it to see what it is about.', visitDay],
    ['visit_closeout_review', { payment: 'office_required', reason: 'payer_assigned', delivery: 'delivery_review' },
      "Billing — Pat Fixture's closeout needs a check", 'The bill moved to another payer.', visitDay],
    ['visit_closeout_review', { payment: 'office_required' }, "Billing — Pat Fixture's closeout needs a check", 'The payment needs a check.', visitDay],
    ['setup_fee_office_billing', { amount: 1099, seriesId: 'x' }, "Billing — Pat Fixture's setup fee needs billing", '$1,099.00 is not billed yet.', customerPage],
  ])('%s says what it is and opens its record', async (type, payload, title, body, link) => {
    const row = await alert(type, payload);
    await run();
    expect(await bellOf(row)).toMatchObject({ title, body, link: link(), read_at: null, done_at: null });
  });

  test('an alert without a visit names its customer and opens its invoice', async () => {
    const row = await alert('collection_hold_invoice_queue_failed', { invoiceId: INVOICE, customerId: customer.id, error: 'timeout' }, { job_id: null });
    await run();
    expect(await bellOf(row)).toMatchObject({
      title: "Billing — Pat Fixture's held invoice will not send", link: `/admin/invoices?invoice=${INVOICE}`, category: 'billing',
      metadata: { customerId: customer.id },
    });
  });

  test('photos to check and a product rotation wait in the bell without ringing', async () => {
    const photos = await alert('service_photo_reconciliation_required', { message: 'Recovered photos belong to an older completion record. The office must reconcile the correct report.' });
    const rotation = await alert('moa_violation', { product_name: 'Sample 65 WG', message: 'MOA rotation due: 3 consecutive Group 3A.' });
    await run();
    expect(await bellOf(photos)).toMatchObject({ title: "Schedule — Pat Fixture's visit photos need a check", body: 'Recovered photos belong to an older completion record.', done_at: null });
    expect(await bellOf(rotation)).toMatchObject({ title: 'Schedule — Pat Fixture needs another product next time', body: 'MOA rotation due: 3 consecutive Group 3A.', done_at: null });
    expect((await bellOf(photos)).read_at).not.toBeNull();
    expect((await bellOf(rotation)).read_at).not.toBeNull();
  });

  test.each(['tech_late', 'unassigned_overdue', 'visit_not_closed_out', 'follow_up_needed', 'visit_incomplete', 'schedule_route_quality'])(
    '%s rings elsewhere, or not at all', async (type) => {
      const row = await alert(type, { message: 'Fixture' });
      await run();
      expect(await bellOf(row)).toBeUndefined();
    },
  );

  test('Done in Follow-ups closes the bell at once', async () => {
    const row = await alert('customer_concern');
    await run();
    expect(await alerts.resolveAlertAsDispatcher({ id: row.id, resolvedBy: person.id })).toMatchObject({ outcome: 'resolved' });
    expect(await bellOf(row)).toMatchObject({ resolution: 'It was checked, or fixed' });
    expect((await bellOf(row)).done_at).not.toBeNull();
    await run();
    expect((await bellOf(row)).done_at).not.toBeNull();
  });

  test('Done on the bell settles the alert, and Undo is not offered', async () => {
    const { lastCleared } = require('../services/bell-inbox');
    const row = await alert('setup_fee_office_billing', { amount: 99 });
    await run();
    const { id } = await bellOf(row);
    await NotificationService.markAdminDone([id], { by: person.id, role: 'admin', technicianId: person.id });
    expect(await lastCleared({ technicianId: person.id, fullAccess: true })).toMatchObject({ id });
    expect(await bells.settleAlertOfDoneBell(db, id, { resolvedBy: person.id })).toMatchObject({ outcome: 'resolved' });
    expect(await db('dispatch_alerts').where({ id: row.id }).first()).toMatchObject({ resolved_by: person.id, resolved_at: expect.any(Date) });
    expect((await lastCleared({ technicianId: person.id, fullAccess: true }))?.id).not.toBe(id);
  });

  test('Done on any other bell settles nothing', async () => {
    const row = await alert('customer_concern');
    const other = await NotificationService.notifyAdmin('schedule', 'Schedule — Pat Fixture moved a visit', 'Fixture.', { bell: true, metadata: { dispatchAlertId: row.id } });
    expect(await bells.settleAlertOfDoneBell(db, other.id, { resolvedBy: person.id })).toBeNull();
    expect((await db('dispatch_alerts').where({ id: row.id }).first()).resolved_at).toBeNull();
  });

  test('an alert that closes by itself takes its bell along on the next pass', async () => {
    const row = await alert('visit_closeout_review', { payment: 'office_required' });
    await run();
    await alerts.resolveAlert({ id: row.id, auto: true });
    expect((await bellOf(row)).done_at).toBeNull();
    await run();
    expect(await bellOf(row)).toMatchObject({ resolution: 'It was checked, or fixed' });
  });

  test('what was already waiting on the first run is counted in one bell, and photos only wait in Follow-ups', async () => {
    await setBacklog({});
    const [first, second, photos] = [await alert('customer_concern'), await alert('application_limit'), await alert('tree_shrub_assessment_partial_photos')];
    const fee = await alert('setup_fee_office_billing', { amount: 99 });
    await run();
    for (const row of [first, second, photos, fee]) expect(await bellOf(row)).toBeUndefined();
    expect(await bell('attention-group:visit-alert')).toMatchObject({ title: 'Schedule — 2 visits to check', link: FOLLOW_UPS, done_at: null });
    expect(await bell('attention-group:billing-alert')).toMatchObject({ title: 'Billing — 1 bill to check', link: FOLLOW_UPS, done_at: null });
    expect(await bell('attention-group:visit-check')).toBeUndefined();
    await alerts.resolveAlertAsDispatcher({ id: fee.id, resolvedBy: person.id });
    await run();
    expect(await bell('attention-group:billing-alert')).toMatchObject({ resolution: 'All of them are done' });
  });

  test('a bell that cannot be closed never undoes the resolve', async () => {
    const row = await alert('customer_concern');
    await run();
    const close = jest.spyOn(require('../services/admin-alert-episodes'), 'closeAdminAlertKeys').mockRejectedValueOnce(new Error('down'));
    expect(await alerts.resolveAlertAsDispatcher({ id: row.id, resolvedBy: person.id })).toMatchObject({ outcome: 'resolved' });
    close.mockRestore();
    expect((await db('dispatch_alerts').where({ id: row.id }).first()).resolved_at).not.toBeNull();
    expect((await bellOf(row)).done_at).toBeNull();
  });
});
