// Real PostgreSQL transactions (rolled back) and the REAL notification service: "Prepay next year?" on the last visit
// of a prepaid year. Names are synthetic. Same harness as prepay-year-end-bell-postgres.test.js.
// The exact marker line CI's DB-gated step greps for (.github/workflows/tests.yml); any other gate form never runs there.
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  db.transaction = (...args) => db.connection.transaction(...args);
  Object.defineProperty(db, 'schema', { get: () => db.connection.schema });
  Object.defineProperty(db, 'fn', { get: () => db.connection.fn });
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const { randomUUID } = require('node:crypto');
const { readAsk, answerAsk, yearEndsByVisit } = require('../services/prepaid-year-ask');
const { runPrepayYearEndBell } = require('../services/prepay-year-end-bell');
const { runTermiteBondBell } = require('../services/termite-bond-ask');
const { etDateString, addETDays } = require('../utils/datetime-et');

const day = (offset) => etDateString(addETDays(new Date(), offset));
const ADMIN = { techRole: 'admin' };

jest.setTimeout(30000);
postgres('prepay next year, asked on the last visit (PostgreSQL)', () => {
  let database;
  let trx;
  let tech;

  // A quarterly pest plan on a prepaid year whose last visit is today and whose year ends in 80 days.
  async function plan({ customer = {}, term = {}, visits = [-270, -180, -90, 0], price = 117 } = {}) {
    const ids = { customer: randomUUID(), term: randomUUID(), visits: visits.map(() => randomUUID()) };
    await trx('customers').insert({
      id: ids.customer, first_name: 'Sample', last_name: 'Owner', phone: `fixture-${ids.customer.slice(0, 8)}`,
      email: `${ids.customer}@example.invalid`, billing_mode: 'annual_prepay', active: true, ...customer,
    });
    await trx('annual_prepay_terms').insert({
      id: ids.term, customer_id: ids.customer, status: 'active', term_start: day(-285), term_end: day(80), prepay_amount: 444.6,
      plan_label: 'Synthetic Annual', coverage_service_type: 'Quarterly Pest Control', coverage_visit_count: 4, ...term,
    });
    await trx('scheduled_services').insert(visits.map((offset, i) => ({
      id: ids.visits[i], customer_id: ids.customer, service_type: 'Quarterly Pest Control', scheduled_date: day(offset), technician_id: tech,
      status: offset < 0 ? 'completed' : 'confirmed', is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true,
      recurring_parent_id: i ? ids.visits[0] : null, estimated_price: price, annual_prepay_term_id: ids.term,
    })));
    return { ...ids, last: ids.visits.at(-1) };
  }
  const bells = (termId) => trx('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'termId' = ?", [termId]).select('id', 'title', 'body', 'done_at');
  const asked = async (visitId, req = ADMIN) => (await readAsk(req, visitId))?.ask;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    const privateQa = process.env.WAVES_DATABASE_ENVIRONMENT === 'test' && /^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) && !privateQa) {
      throw new Error('Use an isolated local/CI database or labeled private QA database');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });
  beforeEach(async () => {
    trx = await database.transaction();
    require('../models/db').connection = trx;
    [{ id: tech }] = await trx('technicians').insert({ name: 'Synthetic Tech', role: 'technician', employment_status: 'active' }).returning('id');
  });
  afterEach(async () => { if (trx) await trx.rollback(); });
  afterAll(async () => { if (database) await database.destroy(); });

  test('asks on the last paid visit only, months before the year ends, with visits x price minus 5%', async () => {
    const p = await plan();
    expect(await asked(p.last)).toEqual({ plan: null, yearEnds: day(80), answer: null, price: 444.6, saves: 23.4 });
    expect(await asked(p.visits[2])).toBeNull();
    expect(await yearEndsByVisit(trx, p.visits)).toEqual(new Map([[p.last, { yearEnds: day(80), plan: 'Prepaid year' }]]));
  });

  test('a year whose paid visits are not all booked asks only near its end', async () => {
    const early = await plan({ visits: [-10] });
    expect(await asked(early.last)).toBeNull();
    const ending = await plan({ visits: [-90, 0], term: { term_end: day(20) } });
    expect(await asked(ending.last)).toMatchObject({ yearEnds: day(20) });
  });

  test('a cancelled later visit does not hide the question', async () => {
    const p = await plan({ visits: [-270, -180, -90, 0, 30] });
    await trx('scheduled_services').where({ id: p.last }).update({ status: 'cancelled' });
    expect(await asked(p.visits[3])).toMatchObject({ yearEnds: day(80) });
  });

  test.each([
    ['a termite plan not installed yet', { term: { annual_plan_version: 'v3' } }],
    ['a decided year', { term: { renewal_decision: 'renew', status: 'renewed' } }],
    ['a customer moved off prepay', { customer: { billing_mode: 'per_application' } }],
  ])('never asks for %s', async (_name, overrides) => {
    expect(await asked((await plan(overrides)).last)).toBeNull();
  });

  test('stops asking, and refuses an answer, once next year is invoiced', async () => {
    const p = await plan();
    await trx('annual_prepay_terms').insert({
      id: randomUUID(), customer_id: p.customer, status: 'payment_pending', term_start: day(81), term_end: day(445),
      prepay_amount: 444.6, plan_label: 'Next', coverage_service_type: 'Quarterly Pest Control', coverage_visit_count: 4,
    });
    expect(await asked(p.last)).toBeNull();
    await expect(answerAsk(ADMIN, p.last, 'yes')).rejects.toMatchObject({ status: 409 });
    expect(await bells(p.term)).toEqual([]);
  });

  test('leaves the price to the office for a taxed commercial account, a third-party payer or an unpriced plan', async () => {
    const [payer] = await trx('payers').insert({ display_name: 'Synthetic Payer' }).returning('id');
    expect(await asked((await plan({ customer: { payer_id: payer.id } })).last)).toMatchObject({ price: null, saves: null });
    expect(await asked((await plan({ customer: { property_type: 'commercial' } })).last)).toMatchObject({ price: null, saves: null });
    expect(await asked((await plan({ price: null })).last)).toMatchObject({ price: null, saves: null });
  });

  test('a technician reads and answers only their own visit', async () => {
    const p = await plan();
    const mine = { techRole: 'technician', technicianId: tech };
    const other = { techRole: 'technician', technicianId: randomUUID() };
    expect(await readAsk(other, p.last)).toBeNull();
    expect(await answerAsk(other, p.last, 'yes')).toBeNull();
    expect((await answerAsk(mine, p.last, 'yes')).ask).toMatchObject({ answer: 'yes', price: 444.6 });
    expect(await trx('annual_prepay_terms').where({ id: p.term }).first('next_year_answer', 'next_year_answered_by', 'next_year_answer_visit_id', 'status', 'renewal_decision'))
      .toEqual({ next_year_answer: 'yes', next_year_answered_by: tech, next_year_answer_visit_id: p.last, status: 'active', renewal_decision: null });
  });

  test('each answer writes the one office bell; the same answer twice does not ring again', async () => {
    const p = await plan();
    await answerAsk(ADMIN, p.last, 'yes');
    const [first, ...none] = await bells(p.term);
    expect(none).toEqual([]);
    expect(first.title).toBe("Billing — send Sample Owner next year's prepay");
    expect(first.body).toMatch(/^Said yes at the visit; the prepaid year ends /);
    await trx('notifications').where({ id: first.id }).update({ done_at: new Date() });
    await answerAsk(ADMIN, p.last, 'yes');
    expect((await bells(p.term))[0].done_at).not.toBeNull();
    // A changed answer is news, even after the office closed the first one.
    await answerAsk(ADMIN, p.last, 'no');
    const after = await bells(p.term);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ id: first.id, done_at: null, title: 'Billing — ask Sample Owner about paying per visit' });
    await answerAsk(ADMIN, p.last, 'unsure');
    expect((await bells(p.term))[0].title).toBe("Billing — call Sample Owner about next year's prepay");
    expect(await yearEndsByVisit(trx, [p.last])).toEqual(new Map());
  });

  test('the daily bell keeps an answered year as it stands and closes it when billing moves off prepay', async () => {
    const p = await plan({ term: { term_end: day(20) } });
    await answerAsk(ADMIN, p.last, 'no');
    const [bell] = await bells(p.term);
    await runPrepayYearEndBell({ conn: trx });
    expect(await bells(p.term)).toEqual([bell]);
    await trx('customers').where({ id: p.customer }).update({ billing_mode: 'per_application' });
    await runPrepayYearEndBell({ conn: trx });
    expect((await bells(p.term))[0].done_at).not.toBeNull();
  });

  test('an unknown answer is refused and saves nothing', async () => {
    const p = await plan();
    await expect(answerAsk(ADMIN, p.last, 'later')).rejects.toMatchObject({ status: 400 });
    expect(await bells(p.term)).toEqual([]);
  });

  // A termite plan: installed, one visit a year, and the customer's own billing is not prepay.
  const termitePlan = (term = {}) => plan({
    visits: [0], customer: { billing_mode: 'per_application' },
    term: { annual_plan_version: 'v3', installation_anchored_at: new Date(), prepay_amount: 249, coverage_service_type: 'Termite Bait Station', coverage_visit_count: 1, ...term },
  });

  test('a termite plan is asked about like a prepaid year, at its own annual fee, and rings the office', async () => {
    const p = await termitePlan();
    expect(await asked(p.last)).toEqual({ plan: 'Termite plan', yearEnds: day(80), answer: null, price: 249, saves: null });
    expect(await yearEndsByVisit(trx, [p.last])).toEqual(new Map([[p.last, { yearEnds: day(80), plan: 'Termite plan' }]]));
    await answerAsk(ADMIN, p.last, 'yes');
    const [bell] = await bells(p.term);
    expect(bell.title).toBe('Billing — send Sample Owner the termite plan invoice');
    expect(bell.body).toMatch(/^Said yes to renewing at the visit; the termite plan ends /);
  });

  test("a termite plan nobody asked about rings the office, and next year's termite prepay closes it", async () => {
    const p = await termitePlan({ term_end: day(20) });
    await runPrepayYearEndBell({ conn: trx });
    expect((await bells(p.term))[0]).toMatchObject({ title: 'Billing — ask Sample Owner about the termite plan', done_at: null });
    const next = { customer_id: p.customer, status: 'active', term_start: day(21), term_end: day(385), prepay_amount: 249, plan_label: 'Next' };
    await trx('annual_prepay_terms').insert({ id: randomUUID(), ...next, coverage_service_type: 'Quarterly Pest Control' });
    await runPrepayYearEndBell({ conn: trx });
    expect((await bells(p.term))[0].done_at).toBeNull(); // a pest prepay is not a termite plan
    await trx('annual_prepay_terms').insert({ id: randomUUID(), ...next, coverage_service_type: 'Termite Bait Station' });
    await runPrepayYearEndBell({ conn: trx });
    expect((await bells(p.term))[0].done_at).not.toBeNull();
    expect(await asked(p.last)).toBeNull();
  });

  test("a termite plan never counts as a pest customer's next prepaid year", async () => {
    const p = await plan();
    await trx('annual_prepay_terms').insert({
      id: randomUUID(), customer_id: p.customer, status: 'active', term_start: day(81), term_end: day(445), prepay_amount: 249,
      plan_label: 'Termite', annual_plan_version: 'v3',
    });
    expect(await asked(p.last)).toMatchObject({ plan: null, yearEnds: day(80) });
  });

  // A one-year termite bond serviced quarterly, whose last visit is today and which ends in 20 days.
  async function bond({ visits = [-345, -270, -180, -90, 0], ends = 20 } = {}) {
    const p = await plan({ visits, customer: { billing_mode: 'per_application' } });
    await trx('scheduled_services').where({ customer_id: p.customer }).update({ annual_prepay_term_id: null, service_type: 'Termite Bond (1-Year Term)' });
    await trx('annual_prepay_terms').where({ id: p.term }).del();
    const [row] = await trx('termite_bonds').insert({
      customer_id: p.customer, scheduled_service_id: p.visits[0], service_type: 'Termite Bond (1-Year Term)', term_years: 1,
      started_at: day(ends - 365), renews_at: day(ends), status: 'active',
    }).returning('id');
    return { ...p, bond: row.id };
  }
  const bondBells = (id) => trx('notifications').where({ recipient_type: 'admin' })
    .whereRaw("metadata->>'bondId' = ?", [String(id)]).select('id', 'title', 'body', 'done_at');

  test('a termite bond is asked about on its last visit before the renewal date', async () => {
    const b = await bond({ visits: [-345, -270, -180, -90, 0, 60] });
    expect(await asked(b.visits[4])).toEqual({ plan: 'Termite bond', yearEnds: day(20), answer: null, price: null, saves: null });
    expect(await yearEndsByVisit(trx, b.visits)).toEqual(new Map([[b.visits[4], { yearEnds: day(20), plan: 'Termite bond' }]]));
  });

  test("a bond's answer is saved on the bond and rewrites its one office bell", async () => {
    const b = await bond();
    await runTermiteBondBell({ conn: trx });
    const [first] = await bondBells(b.bond);
    expect(first.title).toBe('Billing — ask Sample Owner about the termite bond');
    expect((await answerAsk({ techRole: 'technician', technicianId: tech }, b.last, 'no')).ask).toMatchObject({ answer: 'no' });
    expect(await trx('termite_bonds').where({ id: b.bond }).first('next_year_answer', 'next_year_answered_by', 'next_year_answer_visit_id', 'status'))
      .toEqual({ next_year_answer: 'no', next_year_answered_by: tech, next_year_answer_visit_id: b.last, status: 'active' });
    await runTermiteBondBell({ conn: trx });
    expect(await bondBells(b.bond)).toEqual([expect.objectContaining({ id: first.id, title: "Billing — close out Sample Owner's termite bond", done_at: null })]);
  });

  test('a newer bond on the same home closes the old one and stops the question', async () => {
    const b = await bond();
    await runTermiteBondBell({ conn: trx });
    await trx('termite_bonds').insert({
      customer_id: b.customer, service_type: 'Termite Bond (1-Year Term)', term_years: 1, started_at: day(0), renews_at: day(365), status: 'active',
    });
    await runTermiteBondBell({ conn: trx });
    expect((await bondBells(b.bond))[0].done_at).not.toBeNull();
    expect(await asked(b.last)).toBeNull();
  });

  test('a bond months from its renewal date asks and rings nothing', async () => {
    const b = await bond({ ends: 150 });
    await runTermiteBondBell({ conn: trx });
    expect(await bondBells(b.bond)).toEqual([]);
    expect(await asked(b.last)).toBeNull();
  });
});
