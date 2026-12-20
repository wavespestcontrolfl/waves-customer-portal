/**
 * The Customers search finds what its filters find, and the sections above the list hold the right customers, through the real
 * list route on a migrated PostgreSQL database. Synthetic rows only; every row this suite inserts is deleted in afterAll.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';

const SKIP = !process.env.DATABASE_URL;

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
// The role comes from a header so one server plays admin and technician.
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => {
    req.techRole = req.headers['x-test-role'] || 'admin';
    req.technicianId = req.headers['x-test-tech'] || null;
    return next();
  },
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

const { randomUUID } = require('crypto');
const { readStatusWords } = require('../services/customer-status-search');

jest.setTimeout(120000);

// Customers page: a view saved with the old status filter now searches for the stage by these words.
test.each([
  'new lead', 'contacted', 'estimate sent', 'estimate viewed', 'follow up', 'won', 'active customer', 'at risk', 'churned',
  'past customer', 'lost',
])('"%s" is one status word', (word) => {
  expect(readStatusWords(word)).toEqual({ words: [word], text: '' });
});

test('a ZIP code and a visit phrase leave the status words alone; a house number and an email turn them into text', () => {
  expect(readStatusWords('34209 gold owes')).toEqual({ words: ['gold', 'owes'], text: '34209' });
  expect(readStatusWords('gold visited 30 days owes')).toEqual({ words: ['gold', 'visited 30 days', 'owes'], text: '' });
  for (const search of ['12 Silver Oak Ct', 'gold@example.invalid', '941-555-0100 owes']) {
    expect(readStatusWords(search)).toEqual({ words: [], text: search });
  }
});

(SKIP ? describe.skip : describe)('customer search words and sections', () => {
  const express = require('express');
  let db;
  let server;
  let techId;
  // Letters that spell no status word, so a row is found by its state and never by its text.
  const tag = `zq${randomUUID().slice(0, 8).replace(/[^x]/g, (c) => 'bcdfghjkmnpqrtvz'[parseInt(c, 16) || 0])}`;
  const rows = {};
  const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

  const customer = (key, extra = {}) => {
    const n = Object.keys(rows).length;
    rows[key] = {
      id: randomUUID(), first_name: 'Zqbf', last_name: `Zqb${'bcdfghjkmn'[n]}x`, company_name: tag,
      phone: `+1941556${String(n).padStart(4, '0')}`, active: true, pipeline_stage: 'active_customer', ...extra,
    };
    return rows[key];
  };
  const list = async (params, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/admin/customers?${new URLSearchParams({ limit: '500', ...params })}`, { headers });
    const body = await res.json();
    const found = new Set((body.customers || []).map((row) => row.id));
    return { status: res.status, body, keys: Object.keys(rows).filter((key) => found.has(rows[key].id)).sort() };
  };
  const word = (search) => list({ searchStatus: '1', search });

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use('/admin/customers', require('../routes/admin-customers'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    server = app.listen(0);
    await db('customers').insert([
      customer('goldowes', { waveguard_tier: 'Gold', zip: '34209' }),
      customer('silver', { waveguard_tier: 'Silver' }),
      customer('bronzewon', { waveguard_tier: 'Bronze', pipeline_stage: 'won' }),
      customer('platinum', { waveguard_tier: 'Platinum' }),
      customer('stagerisk', { waveguard_tier: 'One-Time', pipeline_stage: 'at_risk' }),
      customer('lead', { pipeline_stage: 'new_lead' }),
      customer('leadowes', { pipeline_stage: 'estimate_sent', zip: '34285' }),
      customer('pastrisk', { pipeline_stage: 'churned' }),
      customer('offrisk', { active: false }),
      customer('lost', { pipeline_stage: 'lost' }),
    ]);
    techId = randomUUID();
    await db('technicians').insert({ id: techId, name: `Tech ${tag}` });
    await db('scheduled_services').insert({
      customer_id: rows.goldowes.id, technician_id: techId, scheduled_date: day(2), service_type: 'Pest Control', status: 'confirmed',
    });
    const invoice = (key) => ({
      invoice_number: `${tag}-${key}`, customer_id: rows[key].id, status: 'sent', total: 50, token: randomUUID().replace(/-/g, ''),
    });
    await db('invoices').insert([invoice('goldowes'), invoice('leadowes')]);
    await db('home_notes').insert({ customer_id: rows.silver.id, body: 'Synthetic note', updated_by_type: 'admin' });
    const visit = (key, offset) => ({ customer_id: rows[key].id, service_date: day(offset), service_type: 'Pest Control', status: 'completed' });
    await db('service_records').insert([visit('goldowes', -10), visit('silver', -60), visit('platinum', -150)]);
    const health = (key, score_grade, churn_risk) => ({ customer_id: rows[key].id, overall_score: 50, score_grade, churn_risk, scored_at: new Date() });
    await db('customer_health_scores').insert([
      health('goldowes', 'A', 'low'), health('silver', 'B', 'moderate'), health('platinum', 'D', 'high'),
      health('pastrisk', 'F', 'critical'), health('offrisk', 'F', 'critical'),
    ]);
  });

  afterAll(async () => {
    const mine = Object.values(rows).map((row) => row.id);
    for (const table of ['customer_health_scores', 'service_records', 'home_notes', 'invoices', 'scheduled_services']) {
      await db(table).whereIn('customer_id', mine).del();
    }
    await db('technicians').where({ id: techId }).del();
    await db('customers').whereIn('id', mine).del();
    await new Promise((resolve) => { server.close(resolve); });
    await db.destroy();
  });

  test.each([
    ['gold', { tier: 'Gold' }], ['silver', { tier: 'Silver' }], ['bronze', { tier: 'Bronze' }], ['platinum', { tier: 'Platinum' }],
    ['one time', { tier: 'One-Time' }], ['no tier', { tier: 'none' }],
    ['active customer', { stage: 'active_customer' }],
    ['new lead', { stage: 'new_lead' }], ['est. sent', { stage: 'estimate_sent' }], ['won', { stage: 'won' }],
    ['churned', { stage: 'churned' }], ['lost', { stage: 'lost' }],
    ['owes', { hasBalance: 'true' }], ['has balance', { hasBalance: 'true' }],
    ['no card', { cards: 'none' }], ['has note', { homeNotes: 'has' }], ['missing note', { homeNotes: 'missing' }],
    ['never visited', { lastVisited: 'never' }], ['visited 30 days', { lastVisited: '30' }],
    ['visited 90 days', { lastVisited: '90' }], ['visited 180 days', { lastVisited: '180' }],
    ['grade a', { healthGrade: 'A' }], ['no grade', { healthGrade: 'ungraded' }],
    ['low risk', { healthRisk: 'low' }], ['moderate risk', { healthRisk: 'moderate' }], ['critical risk', { healthRisk: 'critical' }],
  ])('"%s" finds the same customers as its filter', async (search, filters) => {
    const byFilter = await list(filters);
    const bySearch = await word(search);
    expect(bySearch.status).toBe(200);
    expect(byFilter.keys.length).toBeGreaterThan(0);
    expect(bySearch.keys).toEqual(byFilter.keys);
  });

  test('two words narrow together, in any order, and a name narrows a word', async () => {
    expect((await word('gold owes')).keys).toEqual(['goldowes']);
    expect((await word('owes no tier')).keys).toEqual(['leadowes']);
    expect((await word(`${rows.silver.last_name} no card`)).keys).toEqual(['silver']);
    expect((await word(`${rows.silver.last_name} owes`)).keys).toEqual([]);
    expect((await word('34209 active customer owes no house note')).keys).toEqual(['goldowes']);
    expect((await word('owes 34285')).keys).toEqual(['leadowes']);
    expect((await word('visited 90 days no card')).keys).toEqual(['goldowes', 'silver']);
    expect((await word('gold visited 30 days')).keys).toEqual(['goldowes']);
  });

  test('a search from another screen, without the opt-in, never reads the words', async () => {
    expect((await list({ search: 'gold' })).keys).toEqual([]);
    expect((await list({ search: 'owes' })).keys).toEqual([]);
  });

  test.each([
    ['active', ['bronzewon', 'goldowes', 'offrisk', 'platinum', 'silver', 'stagerisk']],
    ['leads', ['lead', 'leadowes']],
    ['owes', ['goldowes', 'leadowes']],
    // Health risk on a live customer: a churned or switched-off one is not one to save.
    ['at_risk', ['platinum']],
    ['no_house_note', ['bronzewon', 'goldowes', 'platinum', 'stagerisk']],
    ['past', ['lost', 'pastrisk']],
  ])('the %s section holds the right customers, and search works inside it', async (section, keys) => {
    expect((await list({ section })).keys).toEqual(keys);
    expect((await list({ section, search: rows[keys[0]].last_name })).keys).toEqual([keys[0]]);
  });

  test('a technician learns nothing from a word or a section, only their own assigned customers', async () => {
    const asTech = { 'x-test-role': 'technician', 'x-test-tech': techId };
    expect((await list({}, asTech)).keys).toEqual(['goldowes']);
    for (const params of [{ section: 'leads' }, { section: 'past' }, { section: 'owes' }]) {
      expect((await list(params, asTech)).keys).toEqual(['goldowes']);
    }
    // Their one customer is Gold, owes money, has no card and is low risk: none of these words may say so.
    for (const search of ['owes', 'gold', 'no card', 'low risk']) {
      const forged = await list({ searchStatus: '1', search }, asTech);
      expect([search, forged.status, forged.body.total, forged.keys]).toEqual([search, 200, 0, []]);
    }
  });
});
