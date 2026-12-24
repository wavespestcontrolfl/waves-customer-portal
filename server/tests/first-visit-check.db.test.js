/** First visit at a home, and the technician's Wrong house button, on real PostgreSQL. Synthetic data; nothing is sent. */
const { randomUUID } = require('crypto');
const express = require('express');

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;

// Owner alerts land in the in-app bell, as in production.
process.env.GATE_OPS_DIGESTS_IN_APP = 'true';
process.env.GATE_AGENT_ACTIVITY = 'true';
let mockTech;
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../services/push-notifications', () => ({ sendToAdmin: jest.fn(async () => ({})), sendToAllAdmins: jest.fn(async () => ({})) }));
jest.mock('../middleware/admin-auth', () => ({
  ...jest.requireActual('../middleware/admin-auth'),
  adminAuthenticate: (req, _res, next) => { Object.assign(req, { techRole: 'technician', technicianId: mockTech }); next(); },
  requireTechOrAdmin: (_req, _res, next) => next(),
}));

postgres('first visit check (real queries and route)', () => {
  const { etDateString } = require('../utils/datetime-et');
  let db; let server; let url; let customerId; let other;
  const visit = async (over = {}) => {
    const id = randomUUID();
    await db('scheduled_services').insert({ id, customer_id: customerId, technician_id: mockTech, scheduled_date: etDateString(), service_type: 'Pest Control', status: 'confirmed', ...over });
    return id;
  };
  const marks = async (...ids) => {
    const rows = await db('scheduled_services').whereIn('id', ids).select('id', 'customer_id', 'status');
    await require('../services/first-visit-check').markFirstVisits(rows);
    return ids.map((id) => { const { first_visit: first, wrong_house: wrong } = rows.find((r) => r.id === id); return { first, wrong }; });
  };
  const tap = async (serviceId, wrong) => { const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ serviceId, wrong }) }); return { status: r.status, ...(await r.json()) }; };
  const bells = (id) => db('notifications').whereRaw("metadata->>'opsKey' = 'owner-alert:wrong-house'").whereRaw('link like ?', [`%${id}%`]);
  const rows = (id) => db('audit_log').where({ resource_id: id }).orderBy('created_at').pluck('action');

  beforeAll(async () => {
    db = require('../models/db');
    server = await new Promise((resolve) => { const s = express().use(express.json()).use(require('../routes/tech-sos')).listen(0, '127.0.0.1', () => resolve(s)); });
    url = `http://127.0.0.1:${server.address().port}/wrong-house`;
  });
  afterAll(async () => { await new Promise((resolve) => { server.close(resolve); }); await db.destroy(); });
  beforeEach(async () => {
    [customerId, mockTech, other] = [randomUUID(), randomUUID(), randomUUID()];
    await db('technicians').insert([mockTech, other].map((id) => ({ id, name: 'Fixture Tech' })));
    await db('customers').insert({ id: customerId, first_name: 'Fixture', last_name: 'First', phone: '+19415550101', address_line1: '418 Oak St', city: 'Bradenton', state: 'FL', zip: '34205' });
  });
  afterEach(async () => {
    const ids = await db('scheduled_services').where({ customer_id: customerId }).pluck('id');
    await db('audit_log').whereIn('resource_id', ids).del();
    for (const id of ids) await bells(id).del();
    await db('scheduled_services').whereIn('id', ids).del();
    await db('customers').where({ id: customerId }).del();
    await db('technicians').whereIn('id', [mockTech, other]).del();
  });

  test('first until a visit is finished at that home; another home is its own first', async () => {
    const next = await visit();
    const rental = await visit({ service_address_line1: '9 Pine Ct', service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34205' });
    await visit({ status: 'cancelled', scheduled_date: '2026-01-05' });
    expect(await marks(next, rental)).toEqual([{ first: true, wrong: false }, { first: true, wrong: false }]);
    await visit({ status: 'completed', scheduled_date: '2026-01-06', service_address_line1: '418 Oak Street', service_address_city: 'Bradenton', service_address_state: 'FL', service_address_zip: '34205' });
    expect(await marks(next, rental)).toEqual([{ first: false, wrong: false }, { first: true, wrong: false }]);
  });

  test('Wrong house rings once with the visit link, leaves the visit alone, and Undo closes the bell', async () => {
    const id = await visit();
    const before = await db('scheduled_services').where({ id }).first();
    expect(await tap(id, true)).toMatchObject({ status: 200, wrongHouse: true });
    expect(await tap(id, true)).toMatchObject({ status: 200, wrongHouse: true });
    const [bell, ...more] = await bells(id);
    expect(more).toEqual([]);
    expect(bell).toMatchObject({ link: `/admin/schedule?appointment=${id}&date=${etDateString()}`, done_at: null });
    expect(await rows(id)).toEqual(['tech_wrong_house']);
    expect(await marks(id)).toEqual([{ first: true, wrong: true }]);
    expect(await db('scheduled_services').where({ id }).first()).toEqual(before);
    expect(await tap(id, false)).toMatchObject({ status: 200, wrongHouse: false });
    expect((await bells(id))[0].done_at).not.toBeNull();
    expect(await rows(id)).toEqual(['tech_wrong_house', 'tech_wrong_house_undone']);
    expect(await marks(id)).toEqual([{ first: true, wrong: false }]);
    await tap(id, true);
    expect((await bells(id)).filter((b) => !b.done_at)).toHaveLength(1);
  });

  test('an Undo that could not close the bell says so, and the next Undo closes it', async () => {
    const id = await visit();
    await tap(id, true);
    // The real contract: a failed close throws only when asked to, else it returns 0.
    const close = jest.spyOn(require('../services/ops-digest'), 'resolveOpsDigest')
      .mockImplementationOnce(async ({ throwOnError }) => { if (throwOnError) throw new Error('fixture: close failed'); return 0; });
    expect(await tap(id, false)).toMatchObject({ status: 503, error: 'The office alert is still on. Tap Undo again.' });
    expect(await marks(id)).toEqual([{ first: true, wrong: true }]);
    close.mockRestore();
    expect(await tap(id, false)).toMatchObject({ status: 200, wrongHouse: false });
    expect((await bells(id)).filter((b) => !b.done_at)).toEqual([]);
    expect(await rows(id)).toEqual(['tech_wrong_house', 'tech_wrong_house_undone']);
  });

  test('a report that could not be saved leaves no office alert behind', async () => {
    const id = await visit();
    const save = jest.spyOn(require('../services/audit-log'), 'recordAuditEvent').mockRejectedValueOnce(new Error('fixture: not saved'));
    expect(await tap(id, true)).toMatchObject({ status: 503, error: 'The office alert did not go through. Call the office.' });
    save.mockRestore();
    expect((await bells(id)).filter((b) => !b.done_at)).toEqual([]);
    expect(await marks(id)).toEqual([{ first: true, wrong: false }]);
    expect(await tap(id, true)).toMatchObject({ status: 200, wrongHouse: true });
    expect((await bells(id)).filter((b) => !b.done_at)).toHaveLength(1);
  });

  test('Undo closes a bell that is on even when no report was saved', async () => {
    const id = await visit();
    await tap(id, true);
    await db('audit_log').where({ resource_id: id }).del();
    expect(await tap(id, false)).toMatchObject({ status: 200, wrongHouse: false });
    expect((await bells(id)).filter((b) => !b.done_at)).toEqual([]);
    expect(await rows(id)).toEqual([]);
  });

  test("another technician's stop is refused", async () => {
    const id = await visit({ technician_id: other });
    expect(await tap(id, true)).toMatchObject({ status: 404 });
    expect(await tap('nope', true)).toMatchObject({ status: 400 });
    expect(await bells(id)).toEqual([]);
  });
});
