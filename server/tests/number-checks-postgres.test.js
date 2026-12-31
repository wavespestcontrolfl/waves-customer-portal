// Real migrated PostgreSQL, made-up people, rolled back after every test. Each number is held against a second record: a day
// when both agree must say so, and each kind of difference must be named.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  return db;
});
process.env.SPEED_TO_LEAD_FRESH_START = '2003-06-10';
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockLeaks = jest.fn(async () => ({ leaks: [] }));
jest.mock('../routes/admin-billing-recovery', () => ({ listUninvoicedLeaks: (...args) => mockLeaks(...args) }));

jest.mock('../services/number-screens', () => ({ SCREEN_CHECKS: [] })); // number-screens-postgres.test.js

const { randomUUID } = require('node:crypto');
const { CHECKS, numberSection, runNumberChecks } = require('../services/number-checks');

test('the section names what is off, counts what agrees, and a check that broke is not counted as agreeing', () => {
  const ran = [{ meta: { number: { off: true, line: 'Stock: 1.' } } }, { meta: { number: { off: false, line: 'Fine.' } } }, { ok: false, meta: {} }];
  expect(numberSection(ran)).toEqual([{ title: 'DO THE NUMBERS AGREE', lines: ['Stock: 1.', `1 of ${CHECKS.length} numbers agree.`], need: 'fix' }]);
  expect(numberSection(ran.slice(1))[0].need).toBeUndefined();
  expect(numberSection([{ ok: true, meta: {} }])).toEqual([]);
});

test('one check that throws takes no other down', async () => {
  const seen = [];
  const runCheck = async (key, label, fn) => { seen.push(key); return fn().then((out) => ({ key, ok: true, ...out }), () => ({ key, ok: false, meta: {} })); };
  const ran = await runNumberChecks({ raw: async () => { throw new Error('down'); } }, new Date('2026-12-29T10:30:00Z'), runCheck); // a Tuesday
  expect(ran).toHaveLength(CHECKS.length + 2);
  expect(ran.filter((check) => !check.ok).length).toBeGreaterThan(5);
});

test('all four records are looked at on Mondays, yesterday\'s rates and sales tax on the other days', async () => {
  const runCheck = async (key) => ({ key, ok: true, meta: { number: { off: false, line: 'Fine.' } } });
  const weekly = ['number_free', 'number_rates', 'number_prepaid', 'number_tax'];
  const lineOn = async (day) => {
    const ran = await runNumberChecks({}, new Date(day), runCheck);
    return [ran.filter(({ key }) => weekly.includes(key)).length, numberSection(ran)[0].lines[0]];
  };
  const both = CHECKS.length + weekly.length;
  expect(await lineOn('2026-12-28T10:30:00Z')).toEqual([4, `${both} of ${both} numbers agree.`]);
  expect(await lineOn('2026-12-29T03:30:00Z')).toEqual([4, `${both} of ${both} numbers agree.`]); // still Monday evening here
  const daily = CHECKS.length + 2;
  expect(await lineOn('2026-12-29T10:30:00Z')).toEqual([2, `${daily} of ${daily} numbers agree.`]);
  expect(await lineOn('2027-01-03T10:30:00Z')).toEqual([2, `${daily} of ${daily} numbers agree.`]); // a Sunday
});

postgres('The numbers against migrated PostgreSQL', () => {
  const NOW = new Date('2003-06-30T09:30:00Z');
  let database;
  let trx;
  let serial = 100;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    const url = new URL(connection);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || !(url.pathname === '/waves_test' || /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname))) throw new Error('Use the disposable CI database or a dedicated waves_qa_<32 hex> database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => { trx = await database.transaction(); require('../models/db').connection = trx; });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  const check = async (key) => CHECKS.find(([name]) => name === key)[2](trx, NOW);
  const add = async (table, row) => (await trx(table).insert({ id: randomUUID(), ...row }).returning('id'))[0].id;
  const customer = (first_name, fields = {}) => add('customers', {
    first_name, last_name: 'Fixture', phone: `+1202555${1000 + serial++}`, active: true, pipeline_stage: 'active_customer', monthly_rate: 40, waveguard_tier: 'Bronze', member_since: '2003-01-01', ...fields,
  });
  const visit = (customer_id, scheduled_date, status, fields = {}) => add('scheduled_services', { customer_id, scheduled_date, status, service_type: 'Fixture Service', ...fields });
  const bill = (customer_id, fields = {}) => add('invoices', { customer_id, token: randomUUID(), invoice_number: `T-${serial++}`, total: 90, subtotal: 90, status: 'sent', created_at: '2003-06-01T12:00:00Z', ...fields });
  const pay = (customer_id, payment_date, amount, fields = {}) => add('payments', { customer_id, payment_date, amount, status: 'paid', processor: 'stripe', description: 'Synthetic', ...fields });
  const bank = (txn_date, amount, fields = {}) => add('bank_transactions', { account_label: 'fixture', account_type: 'bank', source: 'plaid', direction: 'credit', description: 'Synthetic', row_hash: randomUUID(), status: 'unmatched', txn_date, amount, ...fields });
  const stripe = (created_at_stripe, amount, fields = {}) => add('stripe_payout_transactions', { stripe_txn_id: `txn_${randomUUID()}`, type: 'payment', amount, fee: 0, net: amount, created_at_stripe, ...fields });
  // One bill for several visits closed together.
  const onePacket = async (customer_id, visits, invoice_id) => {
    const visit_id = await add('service_visits', { customer_id, scheduled_date: '2003-06-20', stop_base_key: randomUUID(), created_by: 'fixture' });
    const packet_id = await add('visit_completion_packets', { visit_id, idempotency_key: randomUUID(), request_hash: 'fixture', payload: '{}' });
    for (const scheduled_service_id of visits) await add('visit_completion_packet_items', { packet_id, scheduled_service_id, invoice_id, derived_idempotency_key: randomUUID() });
  };
  // The rows of the database under test are not this test's: only the made-up feed counts.
  const ownFeed = async () => {
    await trx('bank_transactions').del();
    await trx('stripe_sync_state').del();
    await trx('stripe_sync_state').insert({ sync_type: 'balance_transactions', last_sync_at: '2003-06-30T00:00:00Z' }); // 8 PM on June 29
    await trx('plaid_accounts').del();
    await trx('plaid_items').del();
    for (const label of ['main', 'quiet']) await add('plaid_accounts', { plaid_item_id: await add('plaid_items', { item_id: label, status: 'active', last_synced_at: '2003-06-30T08:00:00Z' }), account_id: label, account_label: label, account_type: 'bank', sync_from: '2003-01-01', enabled: true });
  };

  test('money in: a bank payment that cleared 9 days after Stripe took it agrees; a payment only one side has does not', async () => {
    await ownFeed();
    const pat = await customer('Pat');
    await stripe('2003-06-10T15:00:00Z', 70);
    await pay(pat, '2003-06-19', 70);
    await pay(pat, '2003-06-12', 55, { processor: null });
    await bank('2003-06-16', 55);
    await bank('2003-06-28', 1);
    expect(await check('number_money_in')).toMatchObject({ off: false, line: expect.stringContaining('$125') });
    const alone = await pay(pat, '2003-06-19', 33);
    const listed = await stripe('2003-06-20T15:00:00Z', 44);
    const typed = await pay(pat, '2003-06-13', 66, { processor: null });
    const { off, line, rows } = await check('number_money_in');
    expect(off).toBe(true);
    expect(line).toMatch(/1 payment in the portal is not on Stripe's list; 1 Stripe payment is not in the portal; 1 check, Zelle or cash payment with no deposit of that amount \(Pat Fixture\)/);
    expect(rows).toEqual([{ kind: 'not_at_stripe', table: 'payments', id: alone }, { kind: 'not_in_portal', table: 'stripe_payout_transactions', id: listed }, { kind: 'no_deposit', table: 'payments', id: typed }]);
  });

  test('money in: an estimate deposit with no payment row is named by its own record', async () => {
    await ownFeed();
    await bank('2003-06-28', 1);
    const estimate_id = await add('estimates', { customer_id: await customer('Pat'), token: randomUUID() });
    const id = await add('estimate_deposits', { estimate_id, amount: 41, status: 'received', received_at: '2003-06-19T15:00:00Z', stripe_payment_intent_id: `pi_${randomUUID()}` });
    expect((await check('number_money_in')).rows).toEqual([{ kind: 'not_at_stripe', table: 'estimate_deposits', id }]);
  });

  test('money in: a Zelle typed in 12 days after it reached the bank has its deposit, one from the month before does not', async () => {
    await ownFeed();
    await bank('2003-06-28', 1);
    const pat = await customer('Pat');
    await bank('2003-06-06', 350);
    await pay(pat, '2003-06-18', 350, { processor: null });
    expect((await check('number_money_in')).off).toBe(false);
    await bank('2003-05-28', 351);
    await pay(pat, '2003-06-18', 351, { processor: null });
    expect((await check('number_money_in')).line).toMatch(/1 check, Zelle or cash payment with no deposit/);
  });

  test('money in: a Stripe payout that never reached the bank is named, and an old bank feed breaks the check', async () => {
    await ownFeed();
    await add('stripe_payouts', { stripe_payout_id: `po_${randomUUID()}`, amount: 500, status: 'paid', arrival_date: '2003-06-20' });
    await bank('2003-06-28', 1);
    expect((await check('number_money_in')).line).toMatch(/1 of 1 Stripe payout not found in the bank/);
    await trx('plaid_items').where({ item_id: 'quiet' }).update({ last_synced_at: '2003-06-20T15:00:00Z' });
    await expect(check('number_money_in')).rejects.toMatchObject({ code: 'the bank feed ends 2003-06-20' });
  });

  test('money in: one charge for two bills agrees; one Stripe line vouches for one payment, and for its own amount only', async () => {
    await ownFeed();
    await bank('2003-06-28', 1);
    const pat = await customer('Pat');
    const charge = { stripe_payment_intent_id: `pi_${randomUUID()}` };
    const anchor = await pay(pat, '2003-06-12', 60, charge);
    await pay(pat, '2003-06-12', 40, charge);
    await stripe('2003-06-12T15:00:00Z', 100, { payment_id: anchor });
    expect((await check('number_money_in')).off).toBe(false);
    for (const day of ['2003-06-14', '2003-06-15']) await pay(pat, day, 70);
    await stripe('2003-06-14T15:00:00Z', 70);
    await stripe('2003-06-16T15:00:00Z', 80, { payment_id: await pay(pat, '2003-06-16', 81) });
    expect((await check('number_money_in')).line).toMatch(/30 days: \$321\. 1 payment in the portal is not on Stripe's list; 1 payment has another amount at Stripe\./);
  });

  test("money in: Stripe's list is judged only up to the last day it was read to the end, and an old list breaks the check", async () => {
    await ownFeed();
    await bank('2003-06-28', 1);
    const pat = await customer('Pat');
    await pay(pat, '2003-06-29', 70);
    expect((await check('number_money_in')).off).toBe(false);
    await pay(pat, '2003-06-28', 71);
    expect((await check('number_money_in')).line).toMatch(/1 payment in the portal is not on Stripe's list/);
    await trx('stripe_sync_state').update({ last_sync_at: '2003-06-26T00:00:00Z' });
    await expect(check('number_money_in')).rejects.toMatchObject({ code: "Stripe's list ends 2003-06-24" });
  });

  test('money in: a disputed payment is in the portal; a linked deposit of another amount, a personal one or a check\'s own proves nothing', async () => {
    await ownFeed();
    await bank('2003-06-28', 1);
    const [pat, sam] = [await customer('Pat'), await customer('Sam')];
    await pay(pat, '2003-06-12', 70, { status: 'disputed' });
    await stripe('2003-06-12T15:00:00Z', 70);
    expect((await check('number_money_in')).off).toBe(false);
    await pay(pat, '2003-06-11', 72, { status: 'processing' });
    await pay(pat, '2003-06-12', 72);
    await stripe('2003-06-11T15:00:00Z', 72);
    expect((await check('number_money_in')).off).toBe(false);
    await stripe('2003-06-11T15:00:00Z', 73, { payment_id: await pay(pat, '2003-06-11', 73, { status: 'failed' }) });
    expect((await check('number_money_in')).line).toMatch(/1 Stripe payment is not in the portal/);
    await stripe('2003-06-17T15:00:00Z', -73, { type: 'payment_failure_refund' });
    expect((await check('number_money_in')).off).toBe(false);
    await pay(pat, '2003-06-10', 74);
    await stripe('2003-06-10T15:00:00Z', 74);
    await stripe('2003-06-11T15:00:00Z', 74, { payment_id: await pay(pat, '2003-06-11', 74, { status: 'failed' }) });
    await stripe('2003-06-17T15:00:00Z', -74, { type: 'payment_failure_refund' });
    expect((await check('number_money_in')).off).toBe(false);
    const payout = await add('stripe_payouts', { stripe_payout_id: `po_${randomUUID()}`, amount: 500, status: 'paid', arrival_date: '2003-06-20' });
    await bank('2003-06-20', 400, { matched_payout_id: payout, status: 'matched_payout' });
    await bank('2003-06-21', 500); // someone else's: the payout has its own deposit
    await bank('2003-06-14', 67, { status: 'refund_applied' });
    await pay(sam, '2003-06-12', 67, { processor: null });
    await bank('2003-06-13', 65, { suggestion: JSON.stringify({ personal: true }) });
    await pay(sam, '2003-06-12', 65, { processor: null });
    const used = await bank('2003-06-13', 66);
    await add('check_deposits', { customer_id: pat, amount_cents: 6600, received_date: '2003-05-20', status: 'deposited', bank_transaction_id: used });
    await pay(sam, '2003-06-12', 66, { processor: null });
    expect((await check('number_money_in')).line).toMatch(/1 of 1 Stripe payout not found in the bank; 3 check, Zelle or cash payments with no deposit of that amount \(Sam Fixture, Sam Fixture, Sam Fixture\)/);
  });

  test('money in: a check for two bills is one deposit; a deposit already used or taken back proves nothing', async () => {
    await ownFeed();
    await bank('2003-06-28', 1);
    const [pat, sam, lee] = [await customer('Pat'), await customer('Sam'), await customer('Lee')];
    const deposit = await bank('2003-06-16', 150);
    const check_deposit_id = await add('check_deposits', { customer_id: pat, amount_cents: 15000, received_date: '2003-06-12', status: 'deposited', bank_transaction_id: deposit });
    for (const amount of [100, 50]) await pay(pat, '2003-06-12', amount, { processor: null, metadata: JSON.stringify({ check_deposit_id }) });
    expect((await check('number_money_in')).off).toBe(false);
    const short = await add('check_deposits', { customer_id: lee, amount_cents: 3000, received_date: '2003-06-12', status: 'deposited', bank_transaction_id: await bank('2003-06-13', 30) });
    await pay(lee, '2003-06-12', 20, { processor: null, metadata: JSON.stringify({ check_deposit_id: short }) });
    expect((await check('number_money_in')).line).toMatch(/1 check not equal to the bills paid with it \(Lee Fixture\)\./);
    await pay(sam, '2003-06-12', 150, { processor: null });
    await bank('2003-06-14', 65, { suggestion: JSON.stringify({ plaidRemoved: { at: '2003-06-15' } }) });
    await pay(lee, '2003-06-12', 65, { processor: null });
    await trx('bank_transactions').where({ id: deposit }).update({ suggestion: JSON.stringify({ plaidRemoved: { at: '2003-06-18' } }) });
    await bank('2003-06-17', 150); // Sam's now: Pat's check lost its own deposit
    expect((await check('number_money_in')).line).toMatch(/2 check, Zelle or cash payments with no deposit of that amount \(Pat Fixture, Lee Fixture\)/);
  });

  test('money owed: a part payment is already taken off; an evening payment counts, also beside an old bill of the same amount', async () => {
    if (!await trx('gl_accounts').where({ code: require('../services/accounting/coa-seed').SYSTEM_CODES.ACCOUNTS_RECEIVABLE }).first()) return;
    const [pat, sam, lee] = [await customer('Pat'), await customer('Sam'), await customer('Lee')];
    await bill(lee, { total: 100 });
    await pay(lee, '2003-06-10', 102.9, { base_amount_cents: 10000 }); // with the card fee
    const half = await bill(pat, { total: 100, amount_paid: 50, status: 'partially_paid' });
    await pay(pat, '2003-06-10', 50, { metadata: JSON.stringify({ invoice_id: half, partial_payment: true }) });
    await bill(sam, { total: 77.33, status: 'paid', paid_at: '2003-03-01T15:00:00Z', created_at: '2003-02-20T12:00:00Z' });
    await bill(sam, { total: 77.33, created_at: '2003-06-11T01:00:00Z' }); // 9 PM on June 10 in Florida
    await pay(sam, '2003-06-10', 77.33);
    const { line } = await check('number_money_owed');
    expect(line).not.toMatch(/Pat Fixture/);
    expect(line).toMatch(/Sam Fixture T-/);
    expect(line).toMatch(/Lee Fixture T-/);
  });

  test('money owed: an open bill with a payment of its amount and no other bill to go to', async () => {
    if (!await trx('gl_accounts').where({ code: require('../services/accounting/coa-seed').SYSTEM_CODES.ACCOUNTS_RECEIVABLE }).first()) return;
    const [pat, sam] = [await customer('Pat'), await customer('Sam')];
    await bill(pat, { total: 77.31 });
    await pay(pat, '2003-06-10', 77.31);
    await bill(sam, { total: 77.32 });
    await bill(sam, { total: 77.32, status: 'paid' });
    await pay(sam, '2003-06-10', 77.32);
    const { line } = await check('number_money_owed');
    expect(line).toMatch(/Pat Fixture T-/);
    expect(line).not.toMatch(/Sam Fixture/);
  });

  test('arrived, not closed: only past days, and it says when the technician went on to someone else', async () => {
    const [pat, sam] = [await customer('Pat'), await customer('Sam')];
    const technician_id = await add('technicians', { name: 'Tech Fixture' });
    await visit(pat, '2003-06-20', 'on_site', { technician_id, arrived_at: '2003-06-20T14:00:00Z' });
    await visit(sam, '2003-06-20', 'completed', { technician_id, arrived_at: '2003-06-20T16:00:00Z' });
    await visit(sam, '2003-06-30', 'on_site', { technician_id, arrived_at: '2003-06-30T09:00:00Z' });
    await visit(sam, '2003-06-19', 'pending', { technician_id });
    expect((await check('number_arrived')).line).toBe('Arrived, not closed: 1 visit, and after 1 of them the technician arrived at another customer (Pat Fixture).');
  });

  test('done, not billed: repeats the Billing recovery list', async () => {
    expect(await check('number_done')).toMatchObject({ off: false });
    mockLeaks.mockResolvedValueOnce({ leaks: [{ customer: 'Pat Fixture', scheduled_service_id: 7 }] });
    expect(await check('number_done')).toEqual({ off: true, rows: [{ kind: 'no_bill', table: 'scheduled_services', id: '7' }], line: 'Done, not billed, 60 days: 1 visit (Pat Fixture).' });
  });

  test('plan customers billed: a void bill is no bill, and a free return visit asks for none', async () => {
    const [pat, sam, lee] = [await customer('Pat'), await customer('Sam'), await customer('Lee')];
    for (const id of [pat, sam]) await visit(id, '2003-06-01', 'completed');
    await visit(lee, '2003-06-01', 'completed', { is_callback: true });
    await visit(await customer('Lou'), '2003-06-01', 'completed', { service_type: 'Waves Assessment' });
    await bill(pat, { status: 'void' });
    await bill(sam);
    const { off, line, rows } = await check('number_plans');
    expect(off).toBe(true);
    expect(rows).toEqual([{ kind: 'never_billed', table: 'customers', id: pat }]);
    expect(line).toMatch(/1 of the 2 we visited; not billed: 1 \(Pat Fixture\)/);
  });

  test('plan customers billed: a paid year counts for the visits inside it, an unpaid or later one does not', async () => {
    const [pat, sam, lee] = [await customer('Pat'), await customer('Sam'), await customer('Lee')];
    for (const id of [pat, sam, lee]) await visit(id, '2003-06-01', 'completed');
    const term = (customer_id, status, term_start, term_end) => add('annual_prepay_terms', { customer_id, status, term_start, term_end });
    await term(pat, 'active', '2003-01-01', '2003-12-31');
    await term(sam, 'payment_pending', '2003-01-01', '2003-12-31');
    await term(lee, 'active', '2003-07-01', '2004-06-30');
    const { line } = await check('number_plans');
    expect(line).toMatch(/1 of the 3 we visited; not billed: 2/);
    expect(line).not.toMatch(/Pat Fixture/);
  });

  test('leads answered: only an answer on record counts; someone who only booked is told apart', async () => {
    const lead = (first_name, fields = {}) => add('leads', { first_name, last_name: 'Fixture', phone: `+1202555${1000 + serial++}`, status: 'new', lead_type: 'form_submission', first_contact_at: '2003-06-20T15:00:00Z', ...fields });
    expect((await check('number_leads_answered')).line).toBe('Leads answered, since 2003-06-10: 0 of 0. Nobody is without an answer.');
    await lead('Late', { status: 'contacted', first_contact_at: '2003-06-30T05:00:00Z' }); // 1 AM today
    await lead('Waits', { first_contact_at: '2003-06-30T01:00:00Z' }); // 9 PM yesterday
    await lead('Marked', { status: 'contacted' });
    await lead('Booked', { status: 'won' });
    expect((await check('number_leads_answered')).line).toBe('Leads answered, since 2003-06-10: 0 of 3 (1 booked with no answer on record). 1 of the 2 not answered was marked contacted or closed.');
  });

  test('leads in: a stranger who talked a minute; not voicemail, not the test line, not a customer', async () => {
    const pat = await customer('Pat');
    const { phone } = await trx('customers').where({ id: pat }).first('phone');
    const call = (from_phone, fields = {}) => add('call_log', { direction: 'inbound', from_phone, to_phone: '+12025550999', status: 'completed', answered_by: 'human', duration_seconds: 90, created_at: '2003-06-28T15:00:00Z', ...fields });
    await call(phone);
    await customer('Spouse', { service_contact_phone: '+12025559005' });
    await call('+12025559005');
    await call('+12025559001', { answered_by: 'voicemail' });
    await call('+12025559002', { source: 'voice_relay_sandbox' });
    await call('+12025559003', { duration_seconds: 20 });
    for (const disposition of ['vendor_logged', 'spam_discarded', 'wrong_number_closed']) await call('+12025559006', { disposition });
    expect((await check('number_leads_in')).off).toBe(false);
    await call('+12025559004', { disposition: 'callback_task_created' });
    const last = await call('+12025559004', { created_at: '2003-06-29T15:00:00Z' });
    await add('leads', { first_name: 'Synthetic', phone: '+12025559004', status: 'new', deleted_at: '2003-06-29T15:00:00Z' });
    const found = await check('number_leads_in');
    expect(found.rows).toEqual([{ kind: 'caller', table: 'call_log', id: last }]);
    expect(found.line).toMatch(/1 caller talked a minute or more and is not on file \(\+12025559004\)/);
  });

  test('leads won and customers lost: a win with no visit, and a plan with nothing done or booked', async () => {
    const [pat, sam] = [await customer('Pat', { member_since: '2002-01-01' }), await customer('Sam', { member_since: '2002-01-01' })];
    for (const customer_id of [pat, sam]) await add('leads', { customer_id, first_name: 'Synthetic', status: 'won', first_contact_at: '2003-05-01T15:00:00Z', converted_at: '2003-05-02T15:00:00Z' });
    await visit(sam, '2003-05-10', 'completed');
    await pay(sam, '2003-05-11', 40);
    expect((await check('number_won')).line).toBe('Leads won 1 to 3 months ago: 2. 1 had no visit since (Pat Fixture).');
    const lost = await check('number_lost');
    expect(lost.line).toMatch(/1 more on a plan had no visit in 4 months and none booked \(Pat Fixture\)/);
  });

  test('leads won: one with no customer stays in the count, and a visit or payment from before they asked proves nothing', async () => {
    const pat = await customer('Pat');
    await visit(pat, '2003-01-10', 'completed');
    await pay(pat, '2003-01-11', 40);
    for (const fields of [{ customer_id: pat }, { last_name: 'Nobody' }]) await add('leads', { first_name: 'Synthetic', status: 'won', first_contact_at: '2003-05-01T15:00:00Z', converted_at: '2003-05-02T15:00:00Z', ...fields });
    await add('leads', { first_name: 'Synthetic', status: 'won', first_contact_at: '2003-05-31T15:00:00Z', converted_at: '2003-05-31T06:00:00Z' }); // 2 AM: a day too young
    expect((await check('number_won')).line).toBe('Leads won 1 to 3 months ago: 2. 1 not tied to a customer (Synthetic Nobody); 1 had no visit since (Pat Fixture).');
  });

  test('leads won: one who cancelled before the first visit is counted, not called wrong; a sent bill waits in Money owed, a draft does not', async () => {
    const won = async (name) => {
      const customer_id = await customer(name);
      const id = await add('leads', { customer_id, first_name: 'Synthetic', status: 'won', first_contact_at: '2003-05-01T15:00:00Z', converted_at: '2003-05-02T15:00:00Z' });
      return { customer_id, id };
    };
    const [left, looked, owes] = [await won('Left'), await won('Looked'), await won('Owes')];
    await visit(left.customer_id, '2003-05-10', 'cancelled');
    await visit(looked.customer_id, '2003-05-03', 'completed', { service_type: 'Waves Assessment' });
    await visit(looked.customer_id, '2003-05-10', 'cancelled');
    await visit(owes.customer_id, '2003-05-10', 'completed');
    const sent = await bill(owes.customer_id);
    expect(await check('number_won')).toEqual({ off: false, rows: [], line: 'Leads won 1 to 3 months ago: 3, 2 cancelled before a first visit. The others had a visit and paid or were billed.' });
    await trx('invoices').where({ id: sent }).update({ created_at: '2003-04-01T15:00:00Z' }); // a bill from before they asked is for other work
    expect((await check('number_won')).rows).toEqual([{ kind: 'no_payment', table: 'leads', id: owes.id }]);
    await trx('invoices').where({ id: sent }).update({ status: 'draft', created_at: '2003-05-11T15:00:00Z' });
    await visit(left.customer_id, '2003-05-12', 'skipped');
    expect((await check('number_won')).rows).toEqual(expect.arrayContaining([{ kind: 'no_visit', table: 'leads', id: left.id }, { kind: 'no_payment', table: 'leads', id: owes.id }]));
  });

  test('leads won: a deposit paid on the estimate is a payment', async () => {
    const pat = await customer('Pat');
    await visit(pat, '2003-05-10', 'completed');
    await add('leads', { customer_id: pat, first_name: 'Synthetic', status: 'won', first_contact_at: '2003-05-01T15:00:00Z', converted_at: '2003-05-02T15:00:00Z' });
    expect((await check('number_won')).line).toMatch(/1 had a visit and no payment since \(Pat Fixture\)/);
    const estimate_id = await add('estimates', { customer_id: pat, token: randomUUID() });
    await add('estimate_deposits', { estimate_id, amount: 40, status: 'credited', received_at: '2003-05-02T15:00:00Z', stripe_payment_intent_id: `pi_${randomUUID()}` });
    expect((await check('number_won')).off).toBe(false);
  });

  test('price billed: the setup fee is not a difference, another amount is', async () => {
    const pat = await customer('Pat', { monthly_rate: 0 });
    const done = () => visit(pat, '2003-06-20', 'completed', { estimated_price: 90 });
    await bill(pat, { scheduled_service_id: await done(), subtotal: 189, line_items: JSON.stringify([{ description: 'WaveGuard Membership — one-time setup fee', amount: 99 }, { description: 'First service application', amount: 90 }]) });
    expect((await check('number_price')).line).not.toMatch(/differ/);
    await bill(pat, { scheduled_service_id: await done(), subtotal: 109 });
    expect((await check('number_price')).line).toMatch(/1 of 2 bills differ from the visit's price \(Pat Fixture T-/);
    const together = [await done(), await done()];
    const invoice_id = await bill(pat, { scheduled_service_id: together[0], subtotal: 180 });
    expect((await check('number_price')).line).toMatch(/2 of 3 bills differ/);
    await onePacket(pat, together, invoice_id);
    expect((await check('number_price')).line).toMatch(/1 of 3 bills differ/);
  });

  test('price billed: one bill that names several visits is held against all of them', async () => {
    const pat = await customer('Pat', { monthly_rate: 0 });
    const visits = [];
    for (const estimated_price of [108, 109.8, 100.8]) visits.push(await visit(pat, '2003-06-20', 'completed', { estimated_price }));
    const lines = (ids) => JSON.stringify(ids.flatMap((id) => [{ client_id: `scheduled_${id}_primary`, amount: 1 }, { client_id: `discount_x_scheduled_${id}_primary`, amount: -1 }]));
    const id = await bill(pat, { scheduled_service_id: visits[0], subtotal: 354, discount_amount: 35.4, line_items: lines(visits) });
    expect((await check('number_price')).rows).toEqual([]);
    await trx('invoices').where({ id }).update({ line_items: lines(visits.slice(0, 2)) });
    expect((await check('number_price')).rows).toEqual([{ kind: 'other_price', table: 'invoices', id }]);
  });

  test('stock: a hand change with no record is named, a changed unit is not compared, and it is never called proven', async () => {
    await trx('product_inventory_movements').del();
    const product = async (name, inventory_on_hand, unit) => {
      const product_id = await add('products_catalog', { name, category: 'Fixture', inventory_on_hand, inventory_unit: 'oz' });
      await add('product_inventory_movements', { product_id, movement_type: 'restock', quantity: 10, unit, stock_before: 0, stock_after: 10 });
    };
    await product('Agrees Fixture', 10, 'oz');
    await product('Unit Fixture', 280, 'lb');
    expect(await check('number_stock')).toEqual({ off: false, rows: [], line: 'Stock: 1 of 2 products equal purchases less logged use; 1 changed unit and cannot be compared. Not proven by a shelf count.' });
    await add('products_catalog', { name: 'Below Fixture', category: 'Fixture', inventory_on_hand: -2, inventory_unit: 'oz' });
    await product('Below Unit Fixture', -3, 'lb');
    expect((await check('number_stock')).line).toMatch(/of 4 products, 2 below zero \(Below (Unit )?Fixture, Below (Unit )?Fixture\); 1 changed unit/);
    await trx('products_catalog').where('name', 'like', 'Below%').del();
    await product('Differs Fixture', 4, 'oz');
    expect(await check('number_stock')).toMatchObject({ off: true, line: expect.stringMatching(/of 3 products, 1 not equal to purchases less logged use \(Differs Fixture\)/) });
  });
});
