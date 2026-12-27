// Real migrated PostgreSQL, synthetic records, rolled back after every test. The 5:30 AM email's lines for bills
// still open after the saved card failed, late bills, and Google reviews with no reply.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { checkDeclinedCards, checkReviewWaits, checkReviewReplyWording } = require('../services/morning-ops-audit-list-checks');
const { checkAutopayNeverTried, checkAgreedNotBooked } = require('../services/morning-ops-audit-gap-checks');
const { _private: { checkYesterdayCloseout, checkUpcomingPrices } } = require('../services/morning-ops-audit-checks');
const { etDateString, addETDays } = require('../utils/datetime-et');

jest.setTimeout(120000);

postgres('morning email checks on real tables', () => {
  const NOW = new Date();
  const daysAgo = (n) => new Date(NOW.getTime() - n * 86400000);
  let database;
  let trx;
  let customerId;

  beforeAll(() => {
    const connection = process.env.DATABASE_URL;
    if (!['localhost', '127.0.0.1'].includes(new URL(connection).hostname)) throw new Error('Use disposable CI or a private local QA database');
    database = require('knex')({ client: 'pg', connection, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    // CI suites share the database: whatever they left must not count here.
    await trx('invoices').update({ archived_at: NOW });
    await trx('payments').where({ status: 'failed' }).update({ retry_count: 0, failure_reason: null });
    await trx('google_reviews').update({ dismissed: true });
    await trx('notifications').whereNull('done_at').update({ done_at: NOW });
    customerId = randomUUID();
    await trx('customers').insert({
      id: customerId, first_name: 'Synthetic', last_name: 'Bill', phone: '+12025550123',
      email: `${customerId}@example.invalid`, property_type: 'residential', autopay_enabled: false,
    });
  });
  afterEach(async () => { await trx.rollback(); });
  afterAll(async () => { await database.destroy(); });

  async function invoice({ total, paid = 0, status = 'sent', daysLate = 10, attempts = [] }) {
    const id = randomUUID();
    const due = etDateString(addETDays(NOW, -daysLate));
    await trx('invoices').insert({
      id, customer_id: customerId, invoice_number: `TEST-${id.slice(0, 8)}`, token: randomUUID().replace(/-/g, ''),
      status, total, subtotal: total, amount_paid: paid, due_date: due, service_date: due,
    });
    for (const [i, attemptStatus] of attempts.entries()) {
      await trx('stripe_invoice_charge_attempts').insert({
        invoice_id: id, stripe_payment_method_id: 'pm_synthetic', idempotency_key: randomUUID(),
        status: attemptStatus, amount: total, created_at: daysAgo(attempts.length - i),
      });
    }
    return id;
  }
  const lateBills = async () => (await checkYesterdayCloseout(trx, NOW)).items.find((i) => i.key.startsWith('overdue-invoices:'));

  test('a bill whose newest card charge failed is listed once, in the failed-card line', async () => {
    await invoice({ total: 80, attempts: ['failed'] });
    await invoice({ total: 60, paid: 20, daysLate: 0, attempts: ['succeeded', 'failed'] });
    await invoice({ total: 500 });

    const { items } = await checkDeclinedCards(trx);
    expect(items).toEqual([expect.objectContaining({
      title: '2 bills still open after the saved card or bank account failed ($120)', dollarImpact: 120, urgent48h: false,
    })]);
    expect(await lateBills()).toMatchObject({ title: '1 invoice >7d past due ($500)', dollarImpact: 500 });
  });

  test.each(['succeeded', 'claimed', 'ambiguous'])('a newer %s charge clears it, and a late bill goes back to the late line', async (newer) => {
    await invoice({ total: 80, attempts: ['failed', newer] });
    expect((await checkDeclinedCards(trx)).items).toEqual([]);
    expect(await lateBills()).toMatchObject({ dollarImpact: 80 });
  });

  test('a visit made free on purpose is not a missing price', async () => {
    const visit = async (fields) => (await trx('scheduled_services').insert({
      customer_id: customerId, scheduled_date: etDateString(addETDays(NOW, 1)), service_type: 'Quarterly Pest Control Service', status: 'confirmed', ...fields,
    }).returning('id'))[0].id;
    await visit({ estimated_price: 0, primary_line_price: 120 });
    const unpriced = await visit({ estimated_price: null });
    const { items } = await checkUpcomingPrices(trx, NOW, {});
    expect(items.map((i) => i.key).filter((key) => key.startsWith('zero-visit:'))).toEqual([`zero-visit:${unpriced}`]);
  });

  test('a late bill that a payer pays on its statement is not collection work', async () => {
    const id = await invoice({ total: 80 });
    expect(await lateBills()).toMatchObject({ ids: [id] });
    const [payer] = await trx('payers').insert({ display_name: 'Synthetic payer' }).returning('id');
    await trx('invoices').where({ id }).update({ payer_id: payer.id });
    expect(await lateBills()).toBeUndefined();
  });

  test('paid, void and draft invoices are not listed', async () => {
    for (const status of ['paid', 'void', 'draft']) await invoice({ total: 80, status, attempts: ['failed'] });
    expect((await checkDeclinedCards(trx)).items).toEqual([]);
  });

  test('a monthly payment counts once its 3 retries are used, until another payment replaces it', async () => {
    const payment = (extra) => trx('payments').insert({
      customer_id: customerId, amount: 45, status: 'failed', payment_date: etDateString(NOW), description: 'Synthetic', ...extra,
    }).returning('id');
    await payment({ retry_count: 2 });
    expect((await checkDeclinedCards(trx)).items).toEqual([]);
    const [{ id }] = await payment({ retry_count: 3 });
    expect((await checkDeclinedCards(trx)).items).toEqual([expect.objectContaining({
      title: '1 bill still open after the saved card or bank account failed ($45)',
    })]);
    const [replacement] = await payment({ retry_count: 0, status: 'paid' });
    await trx('payments').where({ id }).update({ superseded_by_payment_id: replacement.id });
    expect((await checkDeclinedCards(trx)).items).toEqual([]);
    // Ended early, with retries left: the card was refused for good.
    await payment({ retry_count: 1, failure_reason: 'Final retry failed (retry ladder stopped): Permanent card decline' });
    expect((await checkDeclinedCards(trx)).items).toHaveLength(1);
    // Ended because AutoPay was switched off after a failed debit.
    await payment({ retry_count: 1, failure_reason: 'Insufficient funds — retry ladder stopped: autopay disabled (collect manually)' });
    expect((await checkDeclinedCards(trx)).items[0].title).toContain('2 bills');
  });

  describe('a late bill AutoPay never tried', () => {
    const neverTried = async () => (await checkAutopayNeverTried(trx, NOW)).items;
    const saveMethod = (extra) => trx('payment_methods').insert({
      customer_id: customerId, processor: 'stripe', stripe_payment_method_id: 'pm_synthetic', method_type: 'card',
      exp_month: '12', exp_year: '2099', is_default: true, autopay_enabled: true, created_at: daysAgo(60), ...extra,
    });
    const autopayOn = () => trx('customers').where({ id: customerId }).update({ autopay_enabled: true });

    test('is listed once, in its own line', async () => {
      await autopayOn();
      await saveMethod();
      await invoice({ total: 70 });
      await invoice({ total: 90, daysLate: 6 });
      await invoice({ total: 40, attempts: ['succeeded'] });
      expect(await neverTried()).toEqual([expect.objectContaining({
        title: 'AutoPay is on but never tried 1 late bill ($70)', dollarImpact: 70, bucket: 'office',
      })]);
      expect(await lateBills()).toMatchObject({ dollarImpact: 40 });
    });

    test.each([
      ['AutoPay is off', { customer: { autopay_enabled: false } }],
      ['AutoPay is paused', { customer: { autopay_enabled: true, autopay_paused_until: '2099-01-01' } }],
      ['the only card has expired', { method: { exp_year: '2020' } }],
      ['the card was saved after the bill', { method: { created_at: new Date(Date.now() + 60000) } }],
      ['the visit is still ahead', { bill: { service_date: '2099-01-01' } }],
    ])('stays in the late line when %s', async (_label, { customer, method, bill }) => {
      await autopayOn();
      if (customer) await trx('customers').where({ id: customerId }).update(customer);
      await saveMethod(method);
      const id = await invoice({ total: 70 });
      if (bill) await trx('invoices').where({ id }).update(bill);
      expect(await neverTried()).toEqual([]);
      expect(await lateBills()).toMatchObject({ dollarImpact: 70 });
    });

    test('a yearly prepay bill stays in the late line', async () => {
      await autopayOn();
      await saveMethod();
      const id = await invoice({ total: 70 });
      const termId = randomUUID();
      await trx('annual_prepay_terms').insert({ id: termId, customer_id: customerId, term_start: '2026-01-01', term_end: '2027-01-01' });
      await trx('invoices').where({ id }).update({ annual_prepay_term_id: termId });
      expect(await neverTried()).toEqual([]);
      expect(await lateBills()).toMatchObject({ dollarImpact: 70 });
    });

    const visitBill = async (visit = {}) => {
      await autopayOn();
      await saveMethod();
      const id = await invoice({ total: 70 });
      const visitId = randomUUID();
      await trx('scheduled_services').insert({
        id: visitId, customer_id: customerId, scheduled_date: '2026-01-05', service_type: 'Synthetic', status: 'completed', ...visit,
      });
      await trx('invoices').where({ id }).update({ scheduled_service_id: visitId });
      return visitId;
    };

    test.each([
      ['the customer has a payer', async (payerId) => trx('customers').where({ id: customerId }).update({ payer_id: payerId })],
      ['the visit has a payer', async (payerId, visitId) => trx('scheduled_services').where({ id: visitId }).update({ payer_id: payerId })],
      ['the bill was moved to a payer', async (_payerId, visitId) => trx('invoices').where({ scheduled_service_id: visitId })
        .update({ scheduled_send_error: 'payer_billed:synthetic' })],
    ])('a bill someone else pays stays in the late line: %s', async (_label, assign) => {
      const visitId = await visitBill();
      expect(await neverTried()).toHaveLength(1);
      const [payer] = await trx('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
      await assign(payer.id, visitId);
      expect(await neverTried()).toEqual([]);
      expect(await lateBills()).toMatchObject({ dollarImpact: 70 });
    });

    test('a customer billed by invoice stays in the late line', async () => {
      const estimateId = randomUUID();
      await trx('estimates').insert({
        id: estimateId, status: 'accepted', bill_by_invoice: true,
        estimate_data: JSON.stringify({ proposal: {
          enabled: true, title: 'Synthetic', commercialTerms: { paymentTerms: 'net30' },
          buildings: [{ name: 'A', lineItems: [{ description: 'Pest', quantity: 1, unitPrice: 70, frequency: 'monthly', amount: 70 }] }],
        } }),
      });
      await visitBill({ source_estimate_id: estimateId });
      expect(await neverTried()).toEqual([]);
      expect(await lateBills()).toMatchObject({ dollarImpact: 70 });
    });

    test('a visit closed with "do not charge the saved card" stays in the late line', async () => {
      const visitId = await visitBill();
      expect(await neverTried()).toHaveLength(1);
      await trx('service_records').insert({
        customer_id: customerId, scheduled_service_id: visitId, service_date: '2026-01-05', service_type: 'Synthetic',
        structured_notes: JSON.stringify({ cardChargeSkippedAtCloseout: { reason: 'check' } }),
      });
      expect(await neverTried()).toEqual([]);
      expect(await lateBills()).toMatchObject({ dollarImpact: 70 });
    });

    test('a payment recorded for the bill counts as a try', async () => {
      await autopayOn();
      await saveMethod();
      const id = await invoice({ total: 70 });
      await trx('payments').insert({
        customer_id: customerId, amount: 70, status: 'failed', payment_date: etDateString(NOW), description: 'Synthetic',
        metadata: JSON.stringify({ invoice_id: id }),
      });
      expect(await neverTried()).toEqual([]);
      expect(await lateBills()).toMatchObject({ dollarImpact: 70 });
    });
  });

  test('an agreed visit with no booking is listed after 24 hours, once per call, until its alert closes', async () => {
    const alert = (call, extra = {}) => trx('notifications').insert({
      recipient_type: 'admin', category: 'schedule', title: 'Synthetic', created_at: daysAgo(2),
      metadata: JSON.stringify({ dedupeKey: `call-booking-miss:${call}`, call_log_id: call }), ...extra,
    });
    await alert('call-a');
    await alert('call-a');
    await alert('call-b', { done_at: NOW });
    await alert('call-c', { created_at: new Date(NOW.getTime() - 23 * 3600000) });
    await alert('call-e', { metadata: JSON.stringify({ dedupeKey: 'call-booking-miss-date:call-e:1', call_log_id: 'call-e' }) });
    await alert('call-d', { metadata: JSON.stringify({ dedupeKey: 'something-else' }) });
    expect((await checkAgreedNotBooked(trx, NOW)).items).toEqual([expect.objectContaining({
      title: '1 caller agreed to a visit that is not booked', bucket: 'office', urgent48h: true,
    })]);
  });

  test('a review counts after 7 days with no real reply; a saved draft is not a reply', async () => {
    const review = (extra) => trx('google_reviews').insert({
      google_review_id: randomUUID(), location_id: 'synthetic', reviewer_name: 'Synthetic Reviewer', star_rating: 5,
      review_created_at: daysAgo(8), created_at: daysAgo(8), dismissed: false, ...extra,
    });
    await review({ star_rating: 4 });
    await review({ star_rating: 2, review_reply: '[DRAFT] Thank you' });
    await review({ star_rating: 3, created_at: daysAgo(1) }); // posted 8 days ago, imported late
    await review({ star_rating: 5, review_created_at: null });
    await review({ star_rating: 1, review_reply: 'Thank you' });
    await review({ star_rating: 1, review_created_at: daysAgo(6), created_at: daysAgo(6) });
    await review({ star_rating: 1, dismissed: true });
    await review({ star_rating: 1, missing_since: daysAgo(1) });
    await review({ star_rating: 1, reviewer_name: '_stats' });
    expect((await checkReviewWaits(trx, NOW)).items).toEqual([expect.objectContaining({
      title: '4 Google reviews with no reply for over 7 days', detail: 'Lowest: 2 stars', alwaysOpen: true,
    })]);
  });

  describe('automatic Google replies that break the wording rules', () => {
    const signed = (body) => `Hi Dana,\n\n${body}\n\nThe 🌊 Waves Pest Control Sarasota Team`;
    const BAD = signed('Thanks for choosing us for the Pest Control. We appreciate the rating.');
    const posted = async (text, extra = {}) => {
      const id = randomUUID();
      await trx('google_reviews').insert({
        id, google_review_id: randomUUID(), location_id: 'sarasota', reviewer_name: 'Dana Synthetic', star_rating: 5,
        review_text: 'Great pest control.', review_created_at: daysAgo(3), created_at: daysAgo(3), dismissed: false,
        review_reply: text, auto_reply_draft: text, auto_reply_status: 'posted', auto_reply_published_at: daysAgo(2), ...extra,
      });
      return id;
    };

    test('silent when every reply reads right, was reworded by a person, is older, or is gone from Google', async () => {
      await posted(signed('Thanks for choosing us for pest control. We appreciate the rating.'));
      await posted(BAD, { review_reply: signed('Thanks for choosing us for the Pest Control, from the office.') });
      await posted(BAD, { auto_reply_published_at: daysAgo(8) });
      await posted(BAD, { missing_since: daysAgo(1) });
      await posted(signed('Thanks for choosing us for pest control. Good to hear from you.'), { reviewer_name: 'Renamed Synthetic' });
      expect((await checkReviewReplyWording(trx, NOW)).items).toEqual([]);
    });

    test('lists a label-style service name and "years" for a 14-month customer, also after a renamed profile', async () => {
      const label = await posted(BAD);
      await trx('customers').where({ id: customerId }).update({ member_since: etDateString(addETDays(NOW, -425)) });
      await trx('scheduled_services').insert([400, 200].map((d) => ({
        customer_id: customerId, status: 'completed', service_type: 'Pest Control', scheduled_date: etDateString(addETDays(NOW, -d)),
      })));
      const years = await posted(signed('Thanks for sticking with us over the years.'), { customer_id: customerId, reviewer_name: 'Renamed Synthetic' });
      const { items } = await checkReviewReplyWording(trx, NOW);
      expect(items).toEqual([expect.objectContaining({ title: '2 automatic Google replies break our wording rules (last 7 days)', bucket: 'adam' })]);
      expect(items[0].ids.sort()).toEqual([label, years].sort());
    });

    test('judged by the facts saved when it was posted, not by a visit since then', async () => {
      await trx('customers').where({ id: customerId }).update({ member_since: etDateString(addETDays(NOW, -900)) });
      await trx('scheduled_services').insert([5, 1].map((d) => ({
        customer_id: customerId, status: 'completed', service_type: 'Pest Control', scheduled_date: etDateString(addETDays(NOW, -d)),
      })));
      const saved = (account) => ({ customer_id: customerId, auto_reply_grounding: JSON.stringify({ account: { serviceCategories: [], servicesPerformed: ['Pest Control'], city: null, ...account } }) });
      await posted(signed('Thanks for choosing us for your first visit.'), saved({ relationship: 'first_visit', tenure: 'new' }));
      // A copy saved before the two-year bucket existed says long_term for a customer of 900 days.
      await posted(signed('Thanks for sticking with us over the years.'), saved({ relationship: 'recurring', tenure: 'long_term' }));
      expect((await checkReviewReplyWording(trx, NOW)).items).toEqual([]);
      const early = await posted(signed('Thanks for sticking with us over the years.'), saved({ relationship: 'recurring', tenure: 'established' }));
      expect((await checkReviewReplyWording(trx, NOW)).items[0].ids).toEqual([early]);
    });

    test('a customer record that cannot be read is "did not report", never clean and never a false flag', async () => {
      await posted(signed('Thanks for choosing us for pest control.'), { customer_id: customerId });
      const broken = Object.assign((table) => { if (table === 'customers') throw new Error('down'); return trx(table); }, { raw: trx.raw.bind(trx) });
      await expect(checkReviewReplyWording(broken, NOW)).rejects.toMatchObject({ code: 'did not report' });
    });
  });
});
