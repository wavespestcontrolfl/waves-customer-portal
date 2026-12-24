/**
 * The day feed and /api/admin/schedule/:visitId/prepaid-year through the real routers, real staff tokens and migrated
 * PostgreSQL: the office and the visit's own technician see the same question; another technician sees no visit.
 * Synthetic records only; deleted in afterAll.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.setTimeout(60000);

const SKIP = !process.env.DATABASE_URL;
const describeOrSkip = SKIP ? describe.skip : describe;
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { randomUUID } = require('node:crypto');
const { etDateString, addETDays } = require('../utils/datetime-et');

describeOrSkip('prepay next year on the Schedule', () => {
  let db; let server; let baseUrl;
  const staff = {};
  const ids = { customer: randomUUID(), term: randomUUID(), first: randomUUID(), last: randomUUID() };
  const day = (offset) => etDateString(addETDays(new Date(), offset));

  async function call(who, path, body) {
    const token = jwt.sign({ technicianId: staff[who].id, type: 'access', tokenVersion: 1 }, process.env.JWT_SECRET);
    const res = await fetch(`${baseUrl}/api/admin/schedule${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: await res.json() };
  }
  const feedRow = async (who) => (await call(who, `?date=${day(0)}`)).body.services.find((s) => s.id === ids.last);

  beforeAll(async () => {
    db = require('../models/db');
    const app = express();
    app.use(express.json());
    app.use('/api/admin/schedule/:visitId/prepaid-year', require('../routes/admin-prepaid-year'));
    app.use('/api/admin/schedule', require('../routes/admin-schedule'));
    app.use((err, req, res, next) => res.status(500).json({ error: String(err && err.message) }));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    for (const [name, role] of [['office', 'admin'], ['tech', 'technician'], ['otherTech', 'technician']]) {
      [staff[name]] = await db('technicians').insert({ name: `Prepaid Year ${name}`, role, employment_status: 'active', auth_token_version: 1 }).returning('*');
    }
    await db('customers').insert({ id: ids.customer, first_name: 'Synthetic', last_name: 'Prepaid', phone: `+1555${ids.customer.slice(0, 7)}`, active: true, billing_mode: 'annual_prepay' });
    await db('annual_prepay_terms').insert({
      id: ids.term, customer_id: ids.customer, status: 'active', term_start: day(-285), term_end: day(80), prepay_amount: 222.3,
      plan_label: 'Synthetic Annual', coverage_service_type: 'Quarterly Pest Control', coverage_visit_count: 2,
    });
    const visit = { customer_id: ids.customer, technician_id: staff.tech.id, service_type: 'Quarterly Pest Control', is_recurring: true, recurring_pattern: 'quarterly', recurring_ongoing: true, estimated_price: 117, annual_prepay_term_id: ids.term };
    await db('scheduled_services').insert({ ...visit, id: ids.first, scheduled_date: day(-90), status: 'completed' });
    await db('scheduled_services').insert({ ...visit, id: ids.last, recurring_parent_id: ids.first, scheduled_date: day(0), status: 'confirmed' });
  });

  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (!db) return;
    await db('notifications').whereRaw("metadata->>'termId' = ?", [ids.term]).del();
    await db('scheduled_services').where({ customer_id: ids.customer }).del();
    await db('annual_prepay_terms').where({ id: ids.term }).del();
    await db('customers').where({ id: ids.customer }).del();
    await db('technicians').whereIn('id', Object.values(staff).map((s) => s.id)).del();
    await db.destroy();
  });

  test('the office and the technician see it, one answer clears the card line, another technician gets no visit', async () => {
    const question = { ask: { plan: null, yearEnds: day(80), answer: null, price: 222.3, saves: 11.7 } };
    for (const who of ['office', 'tech']) {
      expect((await feedRow(who)).prepaidYearEnds).toBe(day(80));
      expect(await call(who, `/${ids.last}/prepaid-year`)).toEqual({ status: 200, body: question });
    }
    expect((await call('otherTech', `/${ids.last}/prepaid-year`)).status).toBe(404);
    expect((await call('otherTech', `/${ids.last}/prepaid-year`, { answer: 'yes' })).status).toBe(404);
    expect((await call('tech', `/${ids.last}/prepaid-year`, { answer: 'maybe' })).status).toBe(400);
    expect((await call('tech', `/${ids.last}/prepaid-year`, { answer: 'yes' })).body.ask.answer).toBe('yes');
    expect((await call('office', `/${ids.last}/prepaid-year`)).body.ask.answer).toBe('yes');
    expect((await feedRow('office')).prepaidYearEnds).toBeUndefined();
    expect((await call('office', `/${ids.first}/prepaid-year`)).body).toEqual({ ask: null });
  });
});
