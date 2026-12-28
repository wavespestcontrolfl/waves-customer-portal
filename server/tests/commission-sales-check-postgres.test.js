// Real PostgreSQL (rolled back): the office's sales list and check (services/commission-sales-check.js).
// All names are synthetic. CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { listSales, checkSale, REFUSALS } = require('../services/commission-sales-check');

jest.setTimeout(60000);

test('every rule the verifier can refuse on has office wording, except the refund rules this screen never sends', () => {
  const messages = ['verified-commission-plan', 'walkup-scan-credit'].flatMap((name) =>
    [...readFileSync(require.resolve(`../services/${name}`), 'utf8').matchAll(/new Error\('([^']+)'/g)].map((m) => m[1]));
  const missing = [...new Set(messages)].filter((message) => !REFUSALS.has(message) && !/refund/i.test(message));
  expect(missing).toEqual([]);
  expect(messages.length).toBeGreaterThan(20);
});

postgres('sales check', () => {
  let database;
  let trx;
  let nowSpy;
  let phone = 0;
  const OLD_GATE = process.env.GATE_DYNAMIC_SALES_LADDER;
  const ADMIN = randomUUID();
  const idOf = (row) => row.id ?? row;
  const setToday = (ymd) => nowSpy.mockReturnValue(Date.parse(`${ymd}T17:00:00Z`));
  const list = (ymd) => listSales({ now: new Date(`${ymd}T17:00:00Z`) });
  const itemFor = async (ymd, estimateId) => (await list(ymd)).items.find((item) => item.estimateId === estimateId);
  const start = (effectiveOn) => trx('system_settings').insert({
    key: 'tech_rewards.sales_pilot', value: JSON.stringify({ effectiveOn, noticeRef: 'notice-1' }),
  });

  const seller = async (patch = {}) => {
    const id = randomUUID();
    await trx('technicians').insert({ id, name: 'Sample Seller', employment_type: 'w2', employment_status: 'active', hire_date: '2027-01-04', ...patch });
    return id;
  };
  const sale = async (technicianId, soldOn, patch = {}) => {
    phone += 1;
    const customerId = idOf((await trx('customers').insert({
      first_name: 'Pat', last_name: 'Sample', phone: `+1941555${String(3000 + phone)}`,
    }).returning('id'))[0]);
    return idOf((await trx('estimates').insert({
      customer_id: customerId, status: 'accepted', accepted_at: `${soldOn}T15:00:00Z`, accepted_service_mode: 'recurring', annual_total: '600.00',
      sold_by_technician_id: technicianId, sold_by_source: 'office', sold_by_set_at: `${soldOn}T14:00:00Z`, sold_by_set_by: ADMIN, ...patch,
    }).returning('id'))[0]);
  };
  const visit = async (estimateId, day, patch = {}) => {
    const { customer_id: customerId } = await trx('estimates').where({ id: estimateId }).first('customer_id');
    const id = idOf((await trx('scheduled_services').insert({
      customer_id: customerId, scheduled_date: day, service_type: 'Sample pest control', source_estimate_id: estimateId,
      status: 'completed', completed_at: `${day}T16:00:00Z`, is_recurring: true, ...patch,
    }).returning('id'))[0]);
    return { id, customerId };
  };
  const CHECK = {
    kind: 'check', evidenceRef: 'call-1042', originationVerified: true, priceListVerified: true,
    serviceCategory: 'pest', isRecurring: true, isAnnualPrepay: false, firstYearValueCents: 60000, flatValueCents: 0,
  };
  const save = async (estimateId, body = CHECK) => {
    const preview = await checkSale(estimateId, body, { actorId: ADMIN });
    return checkSale(estimateId, { ...body, expectedRateBps: preview.rateBps }, { actorId: ADMIN, apply: true });
  };
  const paidAhead = (day) => ({ estimated_price: '80.00', prepaid_amount: '80.00', prepaid_method: 'cash', prepaid_at: `${day}T12:00:00Z` });
  const step = (estimateId, dates) => save(estimateId, { kind: 'step', evidenceRef: 'invoice-7', ...dates });

  beforeAll(() => {
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 1, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    // Tests share one database: take the ladder start lock before writing the setting, in the order a real save does.
    await require('../services/payroll-lock').lockLadderStartShared(trx);
    mockConnection = trx;
    nowSpy = jest.spyOn(Date, 'now');
    setToday('2027-01-20');
    process.env.GATE_DYNAMIC_SALES_LADDER = 'true';
    await trx('system_settings').where({ key: 'tech_rewards.sales_pilot' }).del();
    await trx('technicians').insert({ id: ADMIN, name: 'Sample Admin', role: 'admin', active: true, employment_type: '1099' });
  });
  afterEach(async () => {
    nowSpy.mockRestore();
    await trx.rollback();
    if (OLD_GATE === undefined) delete process.env.GATE_DYNAMIC_SALES_LADDER; else process.env.GATE_DYNAMIC_SALES_LADDER = OLD_GATE;
  });
  afterAll(() => database.destroy());

  it('lists only sales that wait for the office', async () => {
    const tech = await seller({ hire_date: '2026-01-04' });
    const recurring = await sale(tech, '2027-01-08');
    const oneTime = await sale(tech, '2027-01-09', { accepted_service_mode: 'one_time' });
    const old = await sale(tech, '2026-12-20');
    const oldOneTime = await sale(tech, '2026-12-21', { accepted_service_mode: 'one_time' });
    const unknown = await sale(tech, '2026-12-23', { accepted_service_mode: null });
    const scanned = await sale(tech, '2026-12-22', { accepted_service_mode: 'one_time', sold_by_source: 'scan', sold_by_set_by: null });
    await sale(await seller({ employment_type: '1099' }), '2027-01-08');
    const ids = async () => (await list('2027-01-20')).items.map((item) => item.estimateId);
    // Every sale that is not surely a plan needs a check, whatever its date.
    expect(await ids()).toEqual([oldOneTime, scanned, unknown, recurring, oneTime]);
    await trx('commission_sales').insert({
      estimate_id: unknown, technician_id: tech, customer_id: (await trx('estimates').where({ id: unknown }).first()).customer_id,
      accepted_on: '2026-12-23', window_end: '2027-12-22', rate_bps: 1000,
    });
    expect([(await itemFor('2027-01-20', unknown)).inLedger, (await itemFor('2027-01-20', scanned)).inLedger]).toEqual([true, false]);
    // The form asks no lawn part of a sale from before 2027.
    expect([(await itemFor('2027-01-20', unknown)).oneRate, (await itemFor('2027-01-20', recurring)).oneRate]).toEqual([true, false]);
    // A plan payroll already pays by its invoices is checked without a plan value, at the rate it has.
    const { firstYearValueCents: _value, flatValueCents: _flat, ...inLedger } = CHECK;
    expect(await checkSale(unknown, inLedger, { actorId: ADMIN })).toMatchObject({ rateBps: 1000 });
    // With a written ladder start, plans from that day on need one too.
    await start('2026-12-15');
    expect(await ids()).toEqual([old, oldOneTime, scanned, unknown, recurring, oneTime]);
    expect(await itemFor('2027-01-20', recurring)).toMatchObject({
      customerName: 'Pat Sample', technicianName: 'Sample Seller', step: 'check', due: true, soldOn: '2027-01-08',
      source: 'office', estimateAnnualCents: 60000, tooLate: false,
    });
  });

  it('previews without saving, then locks the rate it showed', async () => {
    await start('2027-01-01');
    const tech = await seller();
    const id = await sale(tech, '2027-01-08');
    expect(await checkSale(id, CHECK, { actorId: ADMIN })).toMatchObject({ rateBps: 500, applied: false });
    expect(await trx('commission_plan_events').where({ estimate_id: id })).toHaveLength(0);
    expect(await trx('audit_log').where({ resource_id: id })).toHaveLength(0);
    await expect(checkSale(id, { ...CHECK, expectedRateBps: 750 }, { actorId: ADMIN, apply: true })).rejects.toMatchObject({ statusCode: 409 });
    expect(await trx('commission_plan_events').where({ estimate_id: id })).toHaveLength(0);
    expect(await save(id)).toMatchObject({ rateBps: 500, applied: true });
    expect(await trx('audit_log').where({ resource_id: id, action: 'commission.verified' })).toHaveLength(1);
    await expect(checkSale(id, CHECK, { actorId: ADMIN })).rejects.toThrow('This sale changed. Reload the page.');
  });

  it('shows what the ladder would pay while it is off', async () => {
    await start('2027-01-01');
    const tech = await seller();
    for (const day of ['2027-01-06', '2027-01-07']) await save(await sale(tech, day));
    const third = await sale(tech, '2027-01-08');
    expect(await checkSale(third, CHECK, { actorId: ADMIN })).toMatchObject({ rateBps: 750, previewBps: 750 });
    delete process.env.GATE_DYNAMIC_SALES_LADDER;
    expect(await checkSale(third, CHECK, { actorId: ADMIN })).toMatchObject({ rateBps: 500, previewBps: 750 });
  });

  it('walks a plan through its visits and day 180, offering the dates on record', async () => {
    const tech = await seller();
    const id = await sale(tech, '2027-01-08');
    await save(id);
    expect(await itemFor('2027-01-20', id)).toMatchObject({ step: 'first', due: false, suggestedOn: null, rateBps: 500 });
    const first = await visit(id, '2027-01-12', paidAhead('2027-01-12'));
    // None of these is a plan visit, so none counts as the second one.
    await visit(id, '2027-01-14', { is_callback: true });
    await visit(id, '2027-01-15', { followup_included: true });
    await visit(id, '2027-01-16', { is_recurring: false, recurring_parent_id: first.id });
    await visit(id, '2027-01-17', { is_recurring: false });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ step: 'first', due: true, suggestedOn: '2027-01-12' });
    await step(id, { firstCompletedOn: '2027-01-12' });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ step: 'second', due: false, doneOn: null });

    // The second visit is a child of the first and carries no estimate of its own. Done is not enough: it must be paid.
    const second = await visit(id, '2027-04-13', { source_estimate_id: null, recurring_parent_id: first.id });
    expect(await itemFor('2027-04-20', id)).toMatchObject({ step: 'second', due: false, suggestedOn: null, doneOn: '2027-04-13' });
    await trx('invoices').insert({
      customer_id: second.customerId, scheduled_service_id: second.id, invoice_number: 'SAMPLE-SC-1', token: randomUUID(),
      status: 'paid', paid_at: '2027-04-16T16:00:00Z', subtotal: '100.00', total: '100.00', line_items: '[]',
    });
    expect(await itemFor('2027-04-20', id)).toMatchObject({ step: 'second', due: true, suggestedOn: '2027-04-16' });
    setToday('2027-04-20');
    await step(id, { secondPaidOn: '2027-04-16' });

    expect(await itemFor('2027-04-20', id)).toMatchObject({ step: 'day180', due: false, suggestedOn: null, dueOn: '2027-07-11' });
    expect(await itemFor('2027-07-10', id)).toMatchObject({ step: 'day180', due: false });
    expect(await itemFor('2027-07-12', id)).toMatchObject({ step: 'day180', due: true, suggestedOn: '2027-07-12' });
    await expect(step(id, { day180ActiveVerifiedOn: '2027-04-20' })).rejects.toThrow(/Day 180 comes after/);
    setToday('2027-07-12');
    await expect(step(id, { day180ActiveVerifiedOn: '2027-07-10' })).rejects.toThrow(/Day 180 comes after/);
    await step(id, { day180ActiveVerifiedOn: '2027-07-12' });
    expect(await itemFor('2027-07-12', id)).toBeUndefined();
  });

  it('counts a visit paid ahead in full or on a shared invoice, never a part payment or a yearly stamp', async () => {
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    await visit(id, '2027-01-11', paidAhead('2027-01-11'));
    const second = await visit(id, '2027-01-14', { estimated_price: '80.00', prepaid_amount: '40.00', prepaid_method: 'cash', prepaid_at: '2027-01-13T16:00:00Z' });
    await step(id, { firstCompletedOn: '2027-01-11' });
    const change = (patch) => trx('scheduled_services').where({ id: second.id }).update(patch);
    const waiting = { step: 'second', due: false, suggestedOn: null, doneOn: '2027-01-14' };
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    await change({ prepaid_amount: '80.00', prepaid_method: 'annual_prepay_invoice' });
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    await change({ prepaid_method: 'cash' });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-14' });

    await change({ prepaid_amount: null, prepaid_method: null, prepaid_at: null });
    const invoiceId = idOf((await trx('invoices').insert({
      customer_id: second.customerId, invoice_number: 'SAMPLE-SC-3', token: randomUUID(), status: 'paid', paid_at: '2027-01-15T16:00:00Z',
      subtotal: '80.00', total: '80.00', line_items: '[]',
    }).returning('id'))[0]);
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    const visitId = idOf((await trx('service_visits').insert({
      customer_id: second.customerId, scheduled_date: '2027-01-14', stop_base_key: `sample-${randomUUID()}`, created_by: 'fixture',
    }).returning('id'))[0]);
    const packetId = idOf((await trx('visit_completion_packets').insert({
      visit_id: visitId, idempotency_key: randomUUID(), request_hash: 'sample', payload: '{}', status: 'done',
    }).returning('id'))[0]);
    await trx('visit_completion_packet_items').insert({
      packet_id: packetId, scheduled_service_id: second.id, derived_idempotency_key: randomUUID(), status: 'done', invoice_id: invoiceId,
    });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-15' });

    // Or it is one of the customer's linked same-day jobs on another job's invoice.
    await trx('visit_completion_packet_items').where({ packet_id: packetId }).del();
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    const groupId = idOf((await trx('linked_day_groups').insert({ customer_id: second.customerId, service_date: '2027-01-14', status: 'sent' }).returning('id'))[0]);
    await trx('linked_day_jobs').insert({ scheduled_service_id: second.id, group_id: groupId, state: 'sent', idempotency_key: 'k', request_hash: 'h', invoice_id: invoiceId });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-15' });
  });

  it('waits until every service done on the second visit day is paid', async () => {
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    await visit(id, '2027-01-11', paidAhead('2027-01-11'));
    await step(id, { firstCompletedOn: '2027-01-11' });
    const bill = async ({ id: serviceId, customerId }, patch) => idOf((await trx('invoices').insert({
      customer_id: customerId, scheduled_service_id: serviceId, invoice_number: `SAMPLE-${serviceId.slice(0, 8)}`, token: randomUUID(),
      subtotal: '80.00', total: '80.00', line_items: '[]', ...patch,
    }).returning('id'))[0]);
    const waiting = { step: 'second', due: false, suggestedOn: null, doneOn: '2027-01-14' };
    // Entirely free: no payment for the second visit, so nothing is suggested.
    await visit(id, '2027-01-14', { estimated_price: '0.00', primary_line_price: '40.00' });
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    await bill(await visit(id, '2027-01-14', { estimated_price: '80.00' }), { status: 'paid', paid_at: '2027-01-15T16:00:00Z' });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-15' });

    const lawn = await visit(id, '2027-01-14', { estimated_price: '80.00' });
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    const invoiceId = await bill(lawn, { status: 'sent' });
    // Dues paid for the month do not settle a day with an invoice still open.
    await trx('customers').where({ id: lawn.customerId }).update({ billing_mode: 'monthly_membership', monthly_rate: '50.00' });
    await trx('payments').insert({ customer_id: lawn.customerId, amount: '50.00', payment_date: '2027-01-16', description: 'WaveGuard Monthly', status: 'paid' });
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    await trx('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: '2027-01-18T16:00:00Z' });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-18' });
  });

  it('counts settled monthly dues as paying for a member visit, never a card on file or money still processing', async () => {
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    await visit(id, '2027-01-11', { is_recurring: true });
    const { customerId } = await visit(id, '2027-01-14', { is_recurring: true, estimated_price: '50.00' });
    await step(id, { firstCompletedOn: '2027-01-11' });
    await trx('customers').where({ id: customerId }).update({ billing_mode: 'monthly_membership', monthly_rate: '50.00', autopay_enabled: true });
    const waiting = { step: 'second', due: false, suggestedOn: null };
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    const pay = (patch) => trx('payments').insert({
      customer_id: customerId, amount: '50.00', payment_date: '2027-01-16', description: 'WaveGuard Monthly', ...patch,
    });
    await pay({ status: 'processing' });
    await pay({ status: 'paid', metadata: JSON.stringify({ billed_month: '2026-12' }) });
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    await pay({ status: 'paid', metadata: JSON.stringify({ billed_month: '2027-01' }) });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ step: 'second', due: true, suggestedOn: '2027-01-16' });
    // The same money does not pay for a visit billed on its own.
    await trx('customers').where({ id: customerId }).update({ billing_mode: 'per_application' });
    expect(await itemFor('2027-01-20', id)).toMatchObject(waiting);
    await trx('payments').where({ customer_id: customerId }).del();
    await trx('customers').where({ id: customerId }).update({ billing_mode: 'monthly_membership' });
    await trx('invoices').insert({
      customer_id: customerId, invoice_number: 'SAMPLE-SC-2', token: randomUUID(), status: 'paid', paid_at: '2027-01-12T16:00:00Z',
      subtotal: '50.00', total: '50.00', line_items: JSON.stringify([{ description: 'Dues', membership_dues_month: '2027-01' }]),
    });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-14' });
  });

  it('refuses the first half while the dues invoice of the month is open', async () => {
    setToday('2027-01-25');
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    await visit(id, '2027-01-11');
    const { customerId } = await visit(id, '2027-01-14');
    await step(id, { firstCompletedOn: '2027-01-11' });
    await trx('customers').where({ id: customerId }).update({ billing_mode: 'monthly_membership', monthly_rate: '50.00' });
    const invoiceId = idOf((await trx('invoices').insert({
      customer_id: customerId, invoice_number: 'SAMPLE-SC-8', token: randomUUID(), status: 'sent',
      subtotal: '50.00', total: '50.00', line_items: JSON.stringify([{ description: 'Dues', membership_dues_month: '2027-01' }]),
    }).returning('id'))[0]);
    await expect(step(id, { secondPaidOn: '2027-01-20' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    // Nor does a paid invoice of the visit's own hide it.
    await trx('invoices').insert((await trx('scheduled_services').where({ source_estimate_id: id }).select('id')).map((row, n) => ({
      customer_id: customerId, scheduled_service_id: row.id, invoice_number: `SAMPLE-SC-9${n}`, token: randomUUID(),
      status: 'paid', paid_at: '2027-01-15T16:00:00Z', subtotal: '10.00', total: '10.00', line_items: '[]',
    })));
    await expect(step(id, { secondPaidOn: '2027-01-20' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    // Dues paid for the month do not hide the open bill.
    await trx('payments').insert({ customer_id: customerId, amount: '50.00', payment_date: '2027-01-16', description: 'WaveGuard Monthly', status: 'paid' });
    await expect(step(id, { secondPaidOn: '2027-01-20' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    await trx('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: '2027-01-19T16:00:00Z' });
    // All cleared: the last one is the day, not the dues payment before it.
    expect(await itemFor('2027-01-25', id)).toMatchObject({ due: true, suggestedOn: '2027-01-19' });
    await step(id, { secondPaidOn: '2027-01-19' });
  });

  it('offers the second visit of a plan paid for the year without a visit invoice, and needs a reason to cancel', async () => {
    const id = await sale(await seller(), '2027-01-08');
    await save(id, { ...CHECK, isAnnualPrepay: true });
    await visit(id, '2027-01-12');
    await visit(id, '2027-01-19');
    await step(id, { firstCompletedOn: '2027-01-12' });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ step: 'second', due: true, suggestedOn: '2027-01-19' });
    await expect(step(id, { cancelledOn: '2027-01-20', cancelReason: 'nope' })).rejects.toThrow('Choose why they cancelled.');
  });

  it('reads the visits booked for the yearly term, and waits for its open invoice', async () => {
    setToday('2027-01-25');
    const id = await sale(await seller(), '2027-01-08');
    await save(id, { ...CHECK, isAnnualPrepay: true });
    const { customer_id: customerId } = await trx('estimates').where({ id }).first('customer_id');
    const invoiceId = idOf((await trx('invoices').insert({
      customer_id: customerId, invoice_number: 'SAMPLE-SC-10', token: randomUUID(), status: 'sent', subtotal: '600.00', total: '600.00', line_items: '[]',
    }).returning('id'))[0]);
    const termId = idOf((await trx('annual_prepay_terms').insert({
      customer_id: customerId, source_estimate_id: id, prepay_invoice_id: invoiceId, term_start: '2027-01-11', term_end: '2028-01-10', status: 'payment_pending',
    }).returning('id'))[0]);
    const first = await visit(id, '2027-01-12', { source_estimate_id: null, annual_prepay_term_id: termId });
    await visit(id, '2027-01-19', { source_estimate_id: null, recurring_parent_id: first.id });
    expect(await itemFor('2027-01-25', id)).toMatchObject({ step: 'first', due: true, suggestedOn: '2027-01-12' });
    await step(id, { firstCompletedOn: '2027-01-12' });
    expect(await itemFor('2027-01-25', id)).toMatchObject({ step: 'second', due: false });
    await expect(step(id, { secondPaidOn: '2027-01-19' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    await trx('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: '2027-01-21T16:00:00Z' });
    expect(await itemFor('2027-01-25', id)).toMatchObject({ due: true, suggestedOn: '2027-01-21' });
  });

  it('keeps a cancelled plan listed until what it earned first is recorded', async () => {
    const paidPlan = async (tech, cancelledOn) => {
      const id = await sale(tech, '2027-01-08');
      await save(id, { ...CHECK, isAnnualPrepay: true });
      await visit(id, '2027-01-12');
      await visit(id, '2027-01-19');
      await step(id, { cancelledOn, cancelReason: 'other' });
      return id;
    };
    setToday('2027-01-25');
    const tech = await seller();
    expect(await itemFor('2027-01-25', await paidPlan(tech, '2027-01-18'))).toBeUndefined();
    const id = await paidPlan(tech, '2027-01-20');
    expect(await itemFor('2027-01-25', id)).toMatchObject({ step: 'first', due: true, suggestedOn: '2027-01-12', cancelledOn: '2027-01-20' });
    await step(id, { firstCompletedOn: '2027-01-12' });
    expect(await itemFor('2027-01-25', id)).toMatchObject({ step: 'second', due: true, suggestedOn: '2027-01-19' });
    await step(id, { secondPaidOn: '2027-01-19' });
    expect(await itemFor('2027-01-25', id)).toBeUndefined();

    // Cancelled after day 180, and day 180 was never recorded.
    setToday('2027-08-10');
    const late = await sale(tech, '2027-01-08');
    await save(late);
    await step(late, { firstCompletedOn: '2027-01-12', secondPaidOn: '2027-04-13' });
    await step(late, { cancelledOn: '2027-08-01', cancelReason: 'other' });
    expect(await itemFor('2027-08-10', late)).toMatchObject({ step: 'day180', due: true, suggestedOn: '2027-07-11' });
    await step(late, { day180ActiveVerifiedOn: '2027-07-11' });
    expect(await itemFor('2027-08-10', late)).toBeUndefined();
  });

  it('waits for the first visit to be paid too, and refuses a day before both were', async () => {
    setToday('2027-01-25');
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    const first = await visit(id, '2027-01-11');
    await visit(id, '2027-01-14', paidAhead('2027-01-14'));
    await step(id, { firstCompletedOn: '2027-01-11' });
    expect(await itemFor('2027-01-25', id)).toMatchObject({ step: 'second', due: false, suggestedOn: null, firstUnpaidOn: '2027-01-11' });
    const invoiceId = idOf((await trx('invoices').insert({
      customer_id: first.customerId, scheduled_service_id: first.id, invoice_number: 'SAMPLE-SC-4', token: randomUUID(),
      status: 'sent', subtotal: '80.00', total: '80.00', line_items: '[]',
    }).returning('id'))[0]);
    await expect(step(id, { secondPaidOn: '2027-01-14' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    await expect(step(id.toUpperCase(), { secondPaidOn: '2027-01-14' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    await trx('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: '2027-01-20T16:00:00Z' });
    // The later of the two payments is the day.
    expect(await itemFor('2027-01-25', id)).toMatchObject({ due: true, suggestedOn: '2027-01-20', firstUnpaidOn: null });
    await expect(step(id, { secondPaidOn: '2027-01-19' })).rejects.toThrow(/not both done and paid by that day/);
    await step(id, { secondPaidOn: '2027-01-20' });
    expect(await trx('commission_plan_events').where({ estimate_id: id }).first(trx.raw("to_char(day_180_on, 'YYYY-MM-DD') AS due")))
      .toEqual({ due: '2027-07-10' });
  });

  it('refuses a day before a visit or payment on record, though the other visit shows no payment', async () => {
    setToday('2027-01-25');
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    await visit(id, '2027-01-11', paidAhead('2027-01-12'));
    await visit(id, '2027-01-14');
    await step(id, { firstCompletedOn: '2027-01-11' });
    await expect(step(id, { secondPaidOn: '2027-01-13' })).rejects.toThrow(/not both done and paid by that day/);
    // From there on the office decides: the records only lack a payment.
    await step(id, { secondPaidOn: '2027-01-15' });
  });

  it('refuses a day before a payment for one service, though another that day shows none', async () => {
    setToday('2027-01-25');
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    await visit(id, '2027-01-11', paidAhead('2027-01-11'));
    await visit(id, '2027-01-14', paidAhead('2027-01-18'));
    await visit(id, '2027-01-14');
    await step(id, { firstCompletedOn: '2027-01-11' });
    expect(await itemFor('2027-01-25', id)).toMatchObject({ due: false, suggestedOn: null });
    await expect(step(id, { secondPaidOn: '2027-01-16' })).rejects.toThrow(/not both done and paid by that day/);
  });

  it('counts only visits that were performed', async () => {
    const tech = await seller();
    const id = await sale(tech, '2027-01-08');
    await save(id);
    const declined = await visit(id, '2027-01-11');
    await trx('service_records').insert({
      customer_id: declined.customerId, technician_id: tech, scheduled_service_id: declined.id, service_date: '2027-01-11',
      service_type: 'Sample pest control', status: 'completed', structured_notes: JSON.stringify({ visitOutcome: 'customer_declined' }),
    });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ step: 'first', due: false });
    await visit(id, '2027-01-14');
    expect(await itemFor('2027-01-20', id)).toMatchObject({ step: 'first', due: true, suggestedOn: '2027-01-14' });
  });

  it('dates a visit with two invoices by the last one paid', async () => {
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    await visit(id, '2027-01-11', paidAhead('2027-01-11'));
    const second = await visit(id, '2027-01-14');
    await step(id, { firstCompletedOn: '2027-01-11' });
    for (const [n, day] of [[6, '15'], [7, '18']]) {
      await trx('invoices').insert({
        customer_id: second.customerId, scheduled_service_id: second.id, invoice_number: `SAMPLE-SC-${n}`, token: randomUUID(),
        status: 'paid', paid_at: `2027-01-${day}T16:00:00Z`, subtotal: '80.00', total: '80.00', line_items: '[]',
      });
    }
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-18' });
  });

  it('refuses the first half while the second visit is still booked with an open bill', async () => {
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    const first = await visit(id, '2027-01-11', paidAhead('2027-01-11'));
    await step(id, { firstCompletedOn: '2027-01-11' });
    const [second, third] = [await visit(id, '2027-01-14', { status: 'confirmed', completed_at: null }),
      await visit(id, '2027-04-14', { status: 'pending', completed_at: null })];
    const [invoiceId] = (await trx('invoices').insert({
      customer_id: first.customerId, scheduled_service_id: second.id, invoice_number: 'SAMPLE-SC-11', token: randomUUID(), status: 'sent',
      subtotal: '80.00', total: '80.00', line_items: '[]',
    }).returning('id')).map(idOf);
    await expect(step(id, { secondPaidOn: '2027-01-14' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    // A bill for a visit after the first two does not matter.
    await trx('invoices').where({ id: invoiceId }).update({ scheduled_service_id: third.id });
    await step(id, { secondPaidOn: '2027-01-14' });
  });

  it('counts a first-day visit as billed by the combined first-application invoice on the visit beside it', async () => {
    const id = await sale(await seller(), '2027-01-08');
    await save(id);
    const first = await visit(id, '2027-01-11');
    const beside = await visit(id, '2027-01-11');
    await visit(id, '2027-01-14', paidAhead('2027-01-14'));
    await step(id, { firstCompletedOn: '2027-01-11' });
    const invoiceId = idOf((await trx('invoices').insert({
      customer_id: first.customerId, scheduled_service_id: first.id, invoice_number: 'SAMPLE-SC-5', token: randomUUID(), status: 'sent',
      subtotal: '80.00', total: '80.00', line_items: '[]',
    }).returning('id'))[0]);
    await trx('scheduled_services').whereIn('id', [first.id, beside.id]).update({ first_application_invoice_id: invoiceId });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: false });
    // The bill holds the visit beside it, whatever day its own visit is on now.
    await trx('scheduled_services').where({ id: first.id }).update({ status: 'cancelled', completed_at: null });
    await expect(step(id, { secondPaidOn: '2027-01-14' })).rejects.toThrow('The first or second visit still has an unpaid bill.');
    await trx('invoices').where({ id: invoiceId }).update({ status: 'paid', paid_at: '2027-01-15T16:00:00Z' });
    expect(await itemFor('2027-01-20', id)).toMatchObject({ due: true, suggestedOn: '2027-01-15' });
  });

  it('keeps a checked one-time sale listed until its job is finished, in any order', async () => {
    const tech = await seller();
    const ONE_TIME = { kind: 'check', evidenceRef: 'call-1042', originationVerified: true, priceListVerified: true,
      serviceCategory: 'one_time', isRecurring: false, isAnnualPrepay: false };
    const older = await sale(tech, '2027-01-08', { accepted_service_mode: 'one_time' });
    const byHand = await sale(tech, '2027-01-09', { accepted_service_mode: 'one_time' });
    await save(await sale(tech, '2027-01-10'));
    // A newer checked plan does not lock a one-time sale out.
    expect(await itemFor('2027-01-20', older)).toMatchObject({ step: 'check', tooLate: false });
    await save(older, ONE_TIME);
    await save(byHand, ONE_TIME);
    expect(await itemFor('2027-01-20', older)).toMatchObject({ step: 'job', due: false, suggestedOn: null });
    await visit(older, '2027-01-12', { is_recurring: false });
    expect(await itemFor('2027-01-20', older)).toBeUndefined();
    // A job with no visit on record: the office enters the day.
    await step(byHand, { firstCompletedOn: '2027-01-13' });
    expect(await itemFor('2027-01-20', byHand)).toBeUndefined();
  });

  it('asks for the lawn and tree and shrub part of a plan that can climb the ladder', async () => {
    const tech = await seller();
    const id = await sale(tech, '2027-01-08');
    await expect(save(id, { ...CHECK, flatValueCents: undefined })).rejects.toThrow(/Enter 0 if none/);
    await expect(save(id, { ...CHECK, flatValueCents: 60000 })).rejects.toThrow(/must be less than the first-year value/);
    await save(id, { ...CHECK, flatValueCents: 20000 });
    // Before 2027 there is one rate for the whole quote.
    const old = await sale(tech, '2026-12-20', { accepted_service_mode: null });
    await trx('technicians').where({ id: tech }).update({ hire_date: '2026-01-04' });
    await trx('commission_plan_events').where({ estimate_id: id }).update({ accepted_on: '2026-12-19' });
    await save(old, { ...CHECK, flatValueCents: 20000 });
    const lawn = await sale(tech, '2027-01-09');
    await save(lawn, { ...CHECK, serviceCategory: 'lawn', flatValueCents: undefined });
    const flat = async (estimateId) => (await trx('commission_plan_events').where({ estimate_id: estimateId }).first()).flat_value_cents;
    expect([await flat(id), await flat(old), await flat(lawn)]).toEqual(['20000', '0', '0']);
  });

  it('marks an older sale that a newer check locked out, and refuses it in plain words', async () => {
    const tech = await seller();
    const older = await sale(tech, '2027-01-08');
    await save(await sale(tech, '2027-01-10'));
    expect(await itemFor('2027-01-20', older)).toMatchObject({ step: 'check', tooLate: true });
    await expect(save(older)).rejects.toMatchObject({ statusCode: 409, message: expect.stringMatching(/newer sale .* already checked/) });
  });

  it('refuses unproven credit, a missing value, bad ids, and fields it does not take', async () => {
    const tech = await seller();
    const writer = await sale(tech, '2027-01-08', { sold_by_source: 'creator', sold_by_set_by: null });
    await expect(save(writer)).rejects.toThrow(/do not show that this technician brought in/);
    const id = await sale(tech, '2027-01-09');
    await expect(save(id, { ...CHECK, originationVerified: false })).rejects.toThrow(/do not show/);
    await expect(save(id, { ...CHECK, firstYearValueCents: undefined })).rejects.toThrow('Enter the first-year value.');
    await expect(save(id, { ...CHECK, evidenceRef: '' })).rejects.toThrow(/Enter the proof/);
    await expect(save('nope')).rejects.toMatchObject({ statusCode: 404 });
    await expect(save(randomUUID())).rejects.toMatchObject({ statusCode: 404 });
    await save(id, { ...CHECK, actorId: tech, origin: 'made_up', milestoneRefundCents: 500 });
    expect(await trx('commission_plan_events').where({ estimate_id: id }).first('milestone_refund_cents')).toEqual({ milestone_refund_cents: '0' });
  });
});
