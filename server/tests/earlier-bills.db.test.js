/**
 * Which earlier bills a money card warns about (services/intelligence-bar/earlier-bills.js), on real PostgreSQL.
 * The real case (Dec 28): a job at a customer's house was billed by hand on the property manager's OWN customer record, tied
 * to no visit, so a check by visit alone missed it. Synthetic people and addresses; everything rolls back.
 */
const { randomUUID } = require('crypto');
const { testPhone } = require('./helpers/test-phone');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

postgres('earlier bills for the same job', () => {
  const { findEarlierBills, earlierBillLines, earlierBillsPin } = require('../services/intelligence-bar/earlier-bills');
  let db; let trx; let home; let manager; let stranger; let payerId;

  const person = async (over) => {
    const id = randomUUID();
    const [row] = await trx('customers').insert({ id, first_name: 'Test', last_name: `Example${id.slice(0, 6)}`, phone: testPhone(), ...over }).returning('*');
    return row;
  };
  const bill = async (customer, over = {}) => {
    const id = randomUUID();
    await trx('invoices').insert({ id, customer_id: customer.id, invoice_number: `TST-${id.slice(0, 8)}`, token: id.replace(/-/g, ''), status: 'sent', subtotal: 95, total: 95, title: 'Pest visit', ...over });
    return id;
  };
  const found = async (over) => (await findEarlierBills(trx, { customer: home, payerId, ...over })).map(({ id, tie }) => ({ id, tie }));

  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    const email = `ap-${randomUUID().slice(0, 8)}@example.invalid`;
    [{ id: payerId }] = await trx('payers').insert({ display_name: `Example Group ${email.slice(3, 11)}`, ap_email: email, payment_terms: 'due_on_receipt' }).returning('id');
    home = await person({ address_line1: '4120 Example Heron Drive', zip: '34205', payer_id: payerId });
    manager = await person({ email: ` ${email.toUpperCase()}`, address_line1: '9 Sample Office Way', zip: '34236' });
    stranger = await person({ address_line1: '77 Sample Finch Ct', zip: '34205' });
  });
  afterEach(() => trx.rollback());

  test('a bill on the payer’s own record counts when it is tied to no visit or names the address, however it was typed', async () => {
    const byHand = await bill(manager);
    expect(await found()).toEqual([{ id: byHand, tie: 'is on a customer record that matches the payer and is linked to no visit' }]);
    await trx('invoices').where({ id: byHand }).update({ notes: 'Visit at 4120 Example Heron Dr., paid on receipt' });
    expect(await found()).toEqual([{ id: byHand, tie: 'is on a customer record that matches the payer and seems to name this address' }]);
    await trx('invoices').where({ id: byHand }).update({ notes: null, line_items: JSON.stringify([{ description: 'Ants, 4120 example heron', amount: 95 }]) });
    expect(await found()).toEqual([{ id: byHand, tie: 'is on a customer record that matches the payer and seems to name this address' }]);
  });

  test('the payer’s record is also found by name or phone; a shared surname is not the payer', async () => {
    await trx('customers').where({ id: manager.id }).update({ email: null });
    const byHand = await bill(manager);
    expect(await found()).toEqual([]);
    const { ap_email: apEmail } = await trx('payers').where({ id: payerId }).first('ap_email');
    await trx('notification_prefs').insert({ customer_id: manager.id, billing_email: apEmail.toUpperCase() });
    expect((await found()).map((b) => b.id)).toEqual([byHand]);
    await trx('notification_prefs').where({ customer_id: manager.id }).del();
    await trx('payers').where({ id: payerId }).update({ ap_phone: '(941) 555-0142' });
    await trx('customers').where({ id: manager.id }).update({ phone: '+19415550142' });
    expect((await found()).map((b) => b.id)).toEqual([byHand]);
    await trx('payers').where({ id: payerId }).update({ ap_phone: null, display_name: `Test ${manager.last_name}` });
    expect((await found()).map((b) => b.id)).toEqual([byHand]);
    await trx('payers').where({ id: payerId }).update({ display_name: manager.last_name });
    expect(await found()).toEqual([]);
  });

  test('the payer’s bill for another customer’s home is not this job; this customer’s own, a neighbour record’s and a saved property’s are', async () => {
    const elsewhere = await bill(stranger, { payer_id: payerId, notes: 'Work at 77 Sample Finch Ct' });
    expect(await found()).toEqual([]);
    await trx('invoices').where({ id: elsewhere }).update({ notes: 'Work at 4120 Example Heron Drive' });
    expect(await found()).toEqual([{ id: elsewhere, tie: 'is on another customer record and seems to name this address' }]);
    await trx('invoices').where({ id: elsewhere }).del();
    const own = await bill(home);
    expect(await found()).toEqual([{ id: own, tie: 'is already on this customer’s account' }]);
    expect(await found({ exceptInvoiceIds: [own] })).toEqual([]);
    const previous = await person({ address_line1: '4120 EXAMPLE HERON DR', zip: '34205-1234' });
    const theirs = await bill(previous, { customer_address_snapshot: JSON.stringify({ address_line1: '4120 EXAMPLE HERON DR' }) });
    expect((await found({ exceptInvoiceIds: [own] })).map((b) => b.id)).toEqual([theirs]);
    await trx('invoices').where({ id: theirs }).update({ customer_address_snapshot: null });
    expect(await found({ exceptInvoiceIds: [own] })).toEqual([{ id: theirs, tie: 'is on another customer record at this address' }]);
    await trx('customer_properties').insert({ customer_id: home.id, address_line1: '15 Sample Egret Lane', city: 'Bradenton', zip: '34205', address_key: `t-${randomUUID()}` });
    await trx('invoices').whereIn('id', [own, theirs]).del();
    const second = await bill(manager, { title: 'Ant job 15 Sample Egret Ln' });
    expect(await found()).toEqual([{ id: second, tie: 'is on a customer record that matches the payer and seems to name this address' }]);
  });

  test('another street that starts the same, or another house on this street, is not this address', async () => {
    for (const notes of ['Work at 4120 Example Lake Ave', 'Work at 4120 Example Heron Lake Ave', 'Work at 4120 Example Heron Ave', 'Work at 4120 Example Heron Bay Ave', 'Work at 4121 Example Heron Dr', 'Work at 14120 Example Heron Dr']) {
      await bill(stranger, { payer_id: payerId, notes });
    }
    expect(await found()).toEqual([]);
    await bill(stranger, { payer_id: payerId, notes: 'Work at 4120 Example Heron', status: 'scheduled', scheduled_send_at: new Date(Date.now() + 86400000) });
    expect(earlierBillLines(await findEarlierBills(trx, { customer: home, payerId }))).toEqual([{ kind: 'billing', text: expect.stringMatching(/\(\$95\.00, set to send, made .*\) is on another customer record and seems to name this address\./) }]);
  });

  test('a bill whose linked visit was at this address counts, though its own customer record is elsewhere', async () => {
    const visitId = randomUUID();
    await trx('scheduled_services').insert({ id: visitId, customer_id: stranger.id, scheduled_date: '2099-01-05', service_type: 'Pest visit', service_address_line1: '77 Sample Finch Ct' });
    const id = await bill(stranger, { payer_id: payerId, scheduled_service_id: visitId });
    expect(await found()).toEqual([]);
    await trx('scheduled_services').where({ id: visitId }).update({ service_address_line1: '4120 Example Heron Dr' });
    expect(await found()).toEqual([{ id, tie: 'is on another customer record and seems to name this address' }]);
    // The same bill linked only through the visit's service record.
    const recordId = randomUUID();
    await trx('service_records').insert({ id: recordId, customer_id: stranger.id, scheduled_service_id: visitId, service_date: '2099-01-05', service_type: 'Pest visit', status: 'completed' });
    await trx('invoices').where({ id }).update({ scheduled_service_id: null, service_record_id: recordId });
    expect((await found()).map((b) => b.id)).toEqual([id]);
    // Ties by address or customer come before a bill tied only by the payer, so the five shown are the likeliest.
    const loose = await bill(manager);
    expect((await found()).map((b) => b.id)).toEqual([id, loose]);
  });

  test('the billed visit’s own address counts when the customer has since moved', async () => {
    const visitId = randomUUID();
    await trx('scheduled_services').insert({ id: visitId, customer_id: home.id, scheduled_date: '2099-01-05', service_type: 'Pest visit', service_address_line1: '58 Example Old Oak Ln', service_address_zip: '34205' });
    const id = await bill(manager, { notes: 'Work at 58 Example Old Oak Lane' });
    const tie = (list) => list.map((b) => [b.id, /name this address/.test(b.tie)]);
    expect(tie(await found())).toEqual([[id, false]]);
    expect(tie(await found({ scheduledServiceId: visitId }))).toEqual([[id, true]]);
  });

  test('a bill made at midnight UTC shows the Eastern day it was made', async () => {
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const midnight = new Date(`${etDateString(addETDays(new Date(), -3))}T00:00:00Z`);
    await bill(home, { created_at: midnight });
    expect((await findEarlierBills(trx, { customer: home, payerId }))[0].date).toBe(etDateString(addETDays(new Date(), -4)));
  });

  test('a visit at this address on an account that is tied to no payer counts; the same house number on another street does not', async () => {
    const visitId = randomUUID();
    await trx('scheduled_services').insert({ id: visitId, customer_id: stranger.id, scheduled_date: '2099-01-05', service_type: 'Pest visit', service_address_line1: '4120 Example Heron Dr', service_address_zip: '34205' });
    const id = await bill(stranger, { scheduled_service_id: visitId });
    expect(await found({ payerId: null })).toEqual([{ id, tie: 'is on another customer record and seems to name this address' }]);
    await trx('scheduled_services').where({ id: visitId }).update({ service_address_line1: '4120 Sample Finch Dr' });
    expect(await found({ payerId: null })).toEqual([]);
  });

  test('north and south are different streets, and a direction left out still matches', async () => {
    await trx('customers').where({ id: home.id }).update({ address_line1: '4120 N Example Main Rd' });
    home.address_line1 = '4120 N Example Main Rd';
    await bill(stranger, { payer_id: payerId, notes: 'Work at 4120 S Example Main Road' });
    await bill(stranger, { payer_id: payerId, notes: 'Work at 4120 Example Main Rd S' });
    expect(await found()).toEqual([]);
    const same = await bill(stranger, { payer_id: payerId, notes: 'Work at 4120 Example Main Rd' });
    const north = await bill(stranger, { payer_id: payerId, notes: 'Work at 4120 North Example Main' });
    expect((await found()).map((b) => b.id).sort()).toEqual([same, north].sort());
  });

  test('a part payment is said, and one recorded since the card is a change', async () => {
    const id = await bill(home);
    const pin = async () => earlierBillsPin(await findEarlierBills(trx, { customer: home, payerId }));
    const before = await pin();
    await trx('invoices').where({ id }).update({ status: 'viewed' });
    expect(await pin()).toEqual(before);
    await trx('invoices').where({ id }).update({ amount_paid: 40 });
    expect(await pin()).not.toEqual(before);
    expect(earlierBillLines(await findEarlierBills(trx, { customer: home, payerId }))[0].text).toMatch(/\(\$95\.00, unpaid, \$40\.00 paid so far, made /);
    const partPaid = await pin();
    await trx('invoices').where({ id }).update({ credit_applied: 5 });
    expect(await pin()).not.toEqual(partPaid);
    await trx('invoices').where({ id }).update({ credit_applied: 0, status: 'scheduled' });
    expect(await pin()).not.toEqual(partPaid);
    const parked = await pin();
    expect(parked[0]).toContain('on hold');
    expect(parked[0]).not.toContain('not sent');
    await trx('invoices').where({ id }).update({ scheduled_send_at: new Date(Date.now() + 86400000) });
    expect((await pin())[0]).toContain('set to send');
    await trx('invoices').where({ id }).update({ scheduled_send_attempts: 5 });
    expect(await pin()).toEqual(parked);
  });

  test('voided, refunded and older bills do not count, and the card shows five and counts the rest', async () => {
    await bill(home, { status: 'void' });
    await bill(home, { status: 'refunded' });
    // The window opens at Eastern midnight 60 days back, whatever the database's own timezone is.
    const { startOfETDay, addETDays } = require('../utils/datetime-et');
    const opens = startOfETDay(addETDays(new Date(), -60));
    await trx.raw("SET LOCAL TIME ZONE 'UTC'");
    await bill(home, { created_at: new Date(opens.getTime() - 1000) });
    expect(await found()).toEqual([]);
    const first = await bill(home, { created_at: opens });
    expect((await found()).map((b) => b.id)).toEqual([first]);
    await trx('invoices').where({ id: first }).del();
    for (let i = 0; i < 7; i += 1) await bill(home, { status: i ? 'draft' : 'paid' });
    const bills = await findEarlierBills(trx, { customer: home, payerId: null });
    const lines = earlierBillLines(bills).map((l) => l.text);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toMatch(/^Check it is not billed twice: TST-\w+ \(\$95\.00, (draft|paid), made \d{4}-\d\d-\d\d\) is already on this customer’s account\.$/);
    expect(lines[5]).toBe('Check it is not billed twice: 2 more bills from the last 60 days also match.');
    expect(earlierBillsPin(bills)).toHaveLength(7);
  });

  // Fail-first: without lockPayerDrafts both creates pass, because neither sees the other's uncommitted draft.
  test('two cards for one payer bill confirmed at once make one draft', async () => {
    const tools = require('../services/intelligence-bar/create-invoice-tools');
    const held = process.env.GATE_IB_PLATFORM;
    process.env.GATE_IB_PLATFORM = 'true';
    const [payer] = await db('payers').insert({ display_name: 'Example Pair Group', ap_email: `ap-${randomUUID()}@example.invalid`, payment_terms: 'due_on_receipt' }).returning('*');
    const [customer] = await db('customers').insert({ id: randomUUID(), first_name: 'Test', last_name: 'Pairexample', phone: '+19415550177', address_line1: '88 Example Pair Way', zip: '34205', payer_id: payer.id }).returning('*');
    try {
      const card = await tools.executeCreateInvoiceTool('create_invoice', { customer_id: customer.id, title: 'Ants', line_items: [{ description: 'Ants', unit_price: 95 }] }, { isAdmin: true });
      const create = (order) => db.transaction(async (conn) => {
        await tools.recheckApprovedScope(conn, card._approved);
        order.push('passed');
        await new Promise((resolve) => { setTimeout(resolve, 300); });
        const id = randomUUID();
        await conn('invoices').insert({ id, customer_id: customer.id, payer_id: payer.id, invoice_number: `TST-${id.slice(0, 8)}`, token: id.replace(/-/g, ''), status: 'draft', subtotal: 95, total: 95 });
      });
      const order = [];
      const results = await Promise.allSettled([create(order), create(order)]);
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(results.find((r) => r.status === 'rejected').reason).toMatchObject({ code: 'IB_SCOPE_CHANGED', message: expect.stringMatching(/earlier bills for this job changed/) });
      expect(order).toEqual(['passed']);
      expect(await db('invoices').where({ customer_id: customer.id })).toHaveLength(1);
    } finally {
      await db('invoices').where({ customer_id: customer.id }).del();
      await db('customers').where({ id: customer.id }).del();
      await db('payers').where({ id: payer.id }).del();
      if (held === undefined) delete process.env.GATE_IB_PLATFORM; else process.env.GATE_IB_PLATFORM = held;
    }
  });
});
