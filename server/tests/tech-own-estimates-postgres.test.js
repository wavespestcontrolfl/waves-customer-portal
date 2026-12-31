// Real migrated PostgreSQL, synthetic records, rolled back after every test. A technician's Estimates page lists every
// estimate of a customer on their route and the ones they made, and nobody else's (owner 2026-12-30).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => {
  const db = (...args) => db.connection(...args);
  db.raw = (...args) => db.connection.raw(...args);
  return db;
});
let mockStaff;
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { technician: mockStaff, technicianId: mockStaff.id, techRole: mockStaff.role }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
  requireAdmin: (_req, res) => res.status(403).json({ error: 'Admin access required' }),
}));

const { randomUUID } = require('node:crypto');
const express = require('express');

jest.setTimeout(60000);

postgres("a technician's own estimates against migrated PostgreSQL", () => {
  let database;
  let trx;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use a disposable local or CI database');
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 4 } });
  });
  beforeEach(async () => {
    process.env.GATE_WALKUP_TECH_ESTIMATE = 'true';
    trx = await database.transaction();
    require('../models/db').connection = trx;
    mockStaff = await technician();
  });
  afterEach(async () => { delete process.env.GATE_WALKUP_TECH_ESTIMATE; delete process.env.GATE_TECH_BILLING; if (trx) await trx.rollback(); });
  afterAll(async () => { await database?.destroy(); });

  async function technician(fields = {}) {
    const id = randomUUID();
    return (await trx('technicians').insert({ id, name: 'Synthetic Tech', email: `${id}@example.invalid`, role: 'technician', active: true, can_create_estimates: true, ...fields }).returning('*'))[0];
  }
  async function estimate(fields = {}) {
    const id = randomUUID();
    return (await trx('estimates').insert({ id, token: `fixture-${id}`, status: 'draft', customer_name: 'Office Name', address: '9 Office Rd, Bradenton, FL', monthly_total: 59, ...fields }).returning('*'))[0];
  }
  async function walkup(tech, estimateFields, intakeFields = {}) {
    const est = await estimate(estimateFields);
    const customerId = randomUUID();
    await trx('customers').insert({ id: customerId, first_name: 'Dana', last_name: 'Sample', phone: `fixture-${customerId.slice(0, 8)}` });
    const [intake] = await trx('tech_walkup_intakes').insert({
      technician_id: tech.id, customer_id: customerId, estimate_id: est.id, customer_was_created: true,
      submitted_first_name: 'Dana', submitted_last_name: 'Sample', submitted_phone_raw: '9415550103', submitted_address: '1 Main St',
      consent_text_version: 'v', consent_text: 't', consent_phone_normalized: '+19415550103', consent_at: new Date(),
      idempotency_key: randomUUID(), expires_at: new Date(Date.now() + 3600000), ...intakeFields,
    }).returning('*');
    return { est, intake };
  }
  async function mine() {
    const app = express();
    app.use('/e', require('../routes/tech-walkup-estimates'));
    app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
    const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/e/mine`);
      return { status: res.status, body: await res.json() };
    } finally { await new Promise((resolve) => { server.close(resolve); }); }
  }

  test('lists their walk-up and visit estimates, newest first, and never another person\'s, an archived one or a revoked one', async () => {
    const day = (n) => new Date(Date.now() - n * 86400000);
    const open = await walkup(mockStaff, { created_at: day(0) });
    const old = await walkup(mockStaff, { created_at: day(2), status: 'sent', sent_at: day(2), onetime_total: 99 }, { expires_at: day(1) });
    const visit = await estimate({ created_at: day(3) });
    await trx('tech_estimates').insert({ technician_id: mockStaff.id, estimate_id: visit.id });
    await walkup(await technician(), {});
    await walkup(mockStaff, { archived_at: new Date() });
    await walkup(mockStaff, { created_by_technician_id: mockStaff.id }, { revoked_at: new Date() });
    await estimate();

    const { status, body } = await mine();
    expect(status).toBe(200);
    expect(body.map(({ id }) => id)).toEqual([open.est.id, old.est.id, visit.id]);
    expect(body[0]).toEqual({
      id: open.est.id, name: 'Dana Sample', address: '1 Main St', status: 'draft', createdAt: expect.any(String), sentAt: null, acceptedAt: null,
      monthlyTotal: 59, oneTimeTotal: null, oneTimeInstead: false, token: open.est.token, editIntakeId: open.intake.id,
      menu: null, // not a customer on their route, so there is nothing to do with it from here
    });
    // After its 24 hours a walk-up can be looked at and no longer edited. A visit estimate's page is not opened from here.
    expect(body[1]).toMatchObject({ token: old.est.token, editIntakeId: null, oneTimeTotal: 99 });
    expect(body[2]).toMatchObject({ name: 'Office Name', address: '9 Office Rd', token: null, editIntakeId: null });
  });

  test('lists every estimate of a customer on their route, whoever made it, and no other customer\'s', async () => {
    const { etDateString, addETDays } = require('../utils/datetime-et');
    const visitOf = async (tech, days, fields = {}) => {
      const id = randomUUID();
      await trx('customers').insert({ id, first_name: 'Route', last_name: 'Sample', phone: `fixture-${id.slice(0, 8)}` });
      await trx('scheduled_services').insert({ id: randomUUID(), customer_id: id, technician_id: tech.id, scheduled_date: etDateString(addETDays(new Date(), days)), service_type: 'Synthetic', status: 'confirmed', ...fields });
      return id;
    };
    const open = { status: 'sent', sent_at: new Date(), expires_at: new Date(Date.now() + 5 * 86400000) };
    const today = await estimate({ customer_id: await visitOf(mockStaff, 0), ...open });
    await estimate({ customer_id: await visitOf(await technician(), 0), ...open });
    await estimate({ customer_id: await visitOf(mockStaff, -9, { status: 'completed' }), ...open });
    await estimate({ customer_id: await visitOf(mockStaff, 0, { status: 'cancelled' }), ...open });

    expect((await mine()).body).toEqual([expect.objectContaining({ id: today.id, token: today.token, editIntakeId: `estimate-${today.id}`,
      menu: expect.objectContaining({ followedUp: false, canWin: false, disposition: null }) })]);
    // What the office's list holds back, held back here: a price being redone, a business type not settled, a quote that never went out.
    mockStaff = { ...mockStaff, can_manage_billing: true };
    process.env.GATE_TECH_BILLING = 'true';
    const menuOf = async (fields) => {
      await trx('estimates').where({ id: today.id }).update(fields);
      const { menu } = (await mine()).body.find((row) => row.id === today.id);
      return [menu.extendEligible, menu.repricePending, menu.riskTypeNeedsReview];
    };
    expect(await menuOf({ status: 'sent' })).toEqual([true, false, false]);
    expect(await menuOf({ estimate_data: { riskTypeNeedsReview: true } })).toEqual([true, false, true]);
    expect(await menuOf({ estimate_data: { estimatorEngine: { reprice_pending_at: new Date().toISOString() } }, status: 'send_failed' })).toEqual([false, true, false]);
    await trx('estimates').where({ id: today.id }).update({ estimate_data: {}, status: 'sent' });
    await trx('estimates').where({ id: today.id }).update({ customer_phone: '+19415550131' });
    const phone = async () => (await mine()).body.find((row) => row.id === today.id).menu.customerPhone;
    expect(await phone()).toBe('+19415550131');
    const typed = await walkup(await technician(), {});
    await trx('tech_walkup_intakes').where({ id: typed.intake.id }).update({ estimate_id: today.id, typed_by_tech: true });
    expect(await phone()).toBeNull(); // goes by email only
    // A text a person sent from it since the customer last looked: the office's own rule hides Follow up.
    await trx('messaging_audit_log').insert({
      id: randomUUID(), to_hash: 'x', to_last4: '0131', audience: 'customer', purpose: 'estimate_followup', channel: 'sms', body_hash: 'x', validators_passed: [], validators_failed: [],
      entry_point: 'admin_estimate_follow_up', provider_message_id: 'SMfixture', estimate_id: today.id, sent_at: new Date(Date.now() + 60000) });
    const [followed] = (await mine()).body;
    expect(followed.menu).toMatchObject({ followedUp: true });
    expect(followed.menu).not.toHaveProperty('token'); // Copy goes by the row's own, which is empty once the page does not open
  });

  test('offers Preview only while the page opens', async () => {
    const day = (n) => new Date(Date.now() - n * 86400000);
    await walkup(mockStaff, { created_at: day(1), status: 'send_failed' });
    await walkup(mockStaff, { created_at: day(2), status: 'sent', sent_at: day(9), expires_at: day(1) });
    const open = await walkup(mockStaff, { created_at: day(3), status: 'sent', sent_at: day(3), expires_at: day(-5) });

    expect((await mine()).body.map(({ token }) => token)).toEqual([null, null, open.est.token]);
  });

  test('an answered estimate is not offered for editing', async () => {
    await walkup(mockStaff, { status: 'accepted', accepted_at: new Date() });
    expect((await mine()).body[0]).toMatchObject({ status: 'accepted', editIntakeId: null });
  });

  test('a technician the office has not let make estimates gets no list', async () => {
    mockStaff = await technician({ can_create_estimates: false });
    expect((await mine()).status).toBe(404);
  });
});
