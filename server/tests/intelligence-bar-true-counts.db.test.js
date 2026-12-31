// Owner 2026-12-26: a list tool must say how many match, not how many it showed ("30 quiet leads" when 45 matched).
// Real PostgreSQL, inside one transaction that is rolled back. Synthetic rows only.
const SKIP = !process.env.DATABASE_URL;

jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const db = require('../models/db');

(SKIP ? describe.skip : describe)('list tools report every match', () => {
  const { executeLeadsTool } = require('../services/intelligence-bar/leads-tools');
  const { executeEmailTool } = require('../services/intelligence-bar/email-tools');
  const { executeProcurementTool } = require('../services/intelligence-bar/procurement-tools');
  const { executeReviewTool } = require('../services/intelligence-bar/review-tools');
  const { executeSeoTool } = require('../services/intelligence-bar/seo-tools');
  const { executeCommsTool } = require('../services/intelligence-bar/comms-tools');
  const MARK = 'zz-true-count';
  let knex;
  let trx;
  beforeAll(() => { knex = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } }); });
  beforeEach(async () => { trx = await knex.transaction(); db.connection = trx; });
  afterEach(async () => { await trx?.rollback(); });
  afterAll(async () => { await knex?.destroy(); });

  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const daysAgo = (n) => new Date(Date.now() - n * 86400000);

  test('45 quiet leads are 45, though 30 are listed; a search counts only its matches', async () => {
    const before = (await executeLeadsTool('get_stale_leads', { status: 'contacted' })).total;
    await trx('leads').insert(many(45, (i) => ({ id: randomUUID(), first_name: MARK, last_name: String(i), status: 'contacted', first_contact_at: daysAgo(9), updated_at: daysAgo(9) })));
    const stale = await executeLeadsTool('get_stale_leads', { status: 'contacted' });
    expect(stale).toMatchObject({ total: before + 45, returned_count: 30, has_more: true });
    expect(stale.note).toContain(`${before + 45} leads`);
    const page = await executeLeadsTool('query_leads', { search: MARK });
    expect(page).toMatchObject({ total: 45, returned_count: 20, has_more: true });
    expect(await executeLeadsTool('query_leads', { search: MARK, limit: 100 })).toMatchObject({ total: 45, returned_count: 45, has_more: false });
  });

  test('why leads were lost: declined and unanswered estimates, people who went quiet, and the competitors named', async () => {
    const ask = () => executeLeadsTool('get_lost_analysis', { days: 90 });
    const countOf = (answer, reason) => answer.reasons.find((r) => r.reason === reason)?.count || 0;
    const before = await ask();
    expect(before.error).toBeUndefined();
    const lead = (i, status, fields) => ({ id: randomUUID(), first_name: MARK, last_name: String(i), phone: `+1202555020${i}`, status, first_contact_at: daysAgo(9), ...fields });
    await trx('leads').insert([
      lead(1, 'lost', { lost_reason: 'price' }), lead(2, 'lost', { lost_reason: 'competitor', lost_to_competitor: MARK }),
      lead(3, 'unresponsive', { lost_reason: 'no_response' }), lead(4, 'contacted'),
    ]);
    await trx('estimates').insert({
      id: randomUUID(), token: randomUUID(), customer_name: MARK, status: 'expired', disposition: 'expired_viewed',
      created_at: daysAgo(20), sent_at: daysAgo(20), viewed_at: daysAgo(19), expires_at: daysAgo(5),
    });
    const after = await ask();
    expect(after.total_lost).toBe(before.total_lost + 4);
    for (const reason of ['price', 'competitor', 'no_response', 'expired_viewed']) expect(countOf(after, reason)).toBe(countOf(before, reason) + 1);
    expect(after.competitors_named).toContain(MARK);
  });

  test('emails', async () => {
    await trx('emails').insert(many(25, (i) => ({ id: randomUUID(), gmail_id: `${MARK}-${i}`, gmail_thread_id: `${MARK}-${i}`, to_address: 'b@example.com', from_address: 'a@example.com', subject: MARK, received_at: daysAgo(1) })));
    expect(await executeEmailTool('search_emails', { search: MARK })).toMatchObject({ total: 25, returned_count: 20, has_more: true, days_searched: 30 });
  });

  test('products and stock', async () => {
    await trx('products_catalog').insert(many(55, (i) => ({ name: `${MARK} ${i}`, category: 'test' })));
    expect(await executeProcurementTool('query_products', { search: MARK })).toMatchObject({ total: 55, returned_count: 50, has_more: true });
    expect(await executeProcurementTool('query_stock', { search: MARK })).toMatchObject({ total: 55, returned_count: 50, has_more: true });
  });

  test('reviews with no reply', async () => {
    const location = 'zz-loc';
    await trx('google_reviews').insert(many(14, (i) => ({ id: randomUUID(), google_review_id: `${MARK}-${i}`, location_id: location, reviewer_name: MARK, star_rating: 2, review_text: MARK, review_created_at: daysAgo(2) })));
    expect(await executeReviewTool('get_unresponded_reviews', { location })).toMatchObject({ total: 14, returned_count: 10, has_more: true });
    expect(await executeReviewTool('search_reviews', { search: MARK, limit: 5 })).toMatchObject({ total: 14, returned_count: 5, has_more: true });
  });

  test('a grouped search list counts its groups, not its rows', async () => {
    const domain = 'zz-true-count.example';
    const day = daysAgo(5).toISOString().slice(0, 10);
    const dayBefore = daysAgo(6).toISOString().slice(0, 10);
    await trx('gsc_queries').insert([day, dayBefore].flatMap((date) => many(4, (i) => ({ query: `${MARK} ${i}`, date, domain, clicks: i, impressions: 10, position: 3 }))));
    expect(await executeSeoTool('query_top_queries', { domain, limit: 3 })).toMatchObject({ total: 4, returned_count: 3, has_more: true });
  });

  test('waiting texts past the page read as "at least"', async () => {
    await trx('sms_log').insert(many(4, (i) => ({ id: randomUUID(), direction: 'inbound', from_phone: `+1941555990${i}`, to_phone: '+19415550100', message_body: MARK, message_type: 'inbound', status: 'received', created_at: new Date() })));
    const out = await executeCommsTool('get_unanswered_threads', { limit: 3 });
    expect(out).toMatchObject({ total: '3+', returned_count: 3, has_more: true });
    expect(out.unanswered_threads).toHaveLength(3);
  });
});
