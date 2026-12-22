// Real migrated PostgreSQL, synthetic records, rolled back after every test. The 5:30 AM email's lines for bills
// still open after the saved card failed, late bills, and Google reviews with no reply.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

const { randomUUID } = require('node:crypto');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { checkDeclinedCards, checkReviewWaits } = require('../services/morning-ops-audit-list-checks');
const { _private: { checkYesterdayCloseout } } = require('../services/morning-ops-audit-checks');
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
    await trx('payments').where({ status: 'failed' }).update({ retry_count: 0 });
    await trx('google_reviews').update({ dismissed: true });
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
      title: '2 bills still open after the saved card failed ($120)', dollarImpact: 120, urgent48h: false,
    })]);
    expect(await lateBills()).toMatchObject({ title: '1 invoice >7d past due ($500)', dollarImpact: 500 });
  });

  test.each(['succeeded', 'claimed', 'ambiguous'])('a newer %s charge clears it, and a late bill goes back to the late line', async (newer) => {
    await invoice({ total: 80, attempts: ['failed', newer] });
    expect((await checkDeclinedCards(trx)).items).toEqual([]);
    expect(await lateBills()).toMatchObject({ dollarImpact: 80 });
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
      title: '1 bill still open after the saved card failed ($45)',
    })]);
    const [replacement] = await payment({ retry_count: 0, status: 'paid' });
    await trx('payments').where({ id }).update({ superseded_by_payment_id: replacement.id });
    expect((await checkDeclinedCards(trx)).items).toEqual([]);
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
});
