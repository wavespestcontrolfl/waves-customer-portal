/**
 * IB split_visit through the real splitChild on a real Postgres. Self-skips without DATABASE_URL. Synthetic customers
 * only; nothing is sent.
 */
const { randomUUID } = require('crypto');
const postgres = process.env.DATABASE_URL ? describe : describe.skip;
jest.setTimeout(60000);

postgres('split_visit on real Postgres', () => {
  const OFFICE = { isAdmin: true, fullAccess: false, technicianId: null };
  let db; let tool; const saved = {}; const made = [];
  beforeAll(() => {
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
    for (const key of ['GATE_IB_PLATFORM', 'GATE_IB_SPLIT_VISIT']) { saved[key] = process.env[key]; process.env[key] = 'true'; }
    db = require('../models/db');
    tool = require('../services/intelligence-bar/split-visit-tools').executeSplitVisitTool;
  });
  afterAll(async () => {
    await db('scheduled_services').whereIn('customer_id', made).del().catch(() => {});
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    await db.destroy();
  });

  // One stop; windows is [start, end] per service.
  async function seed(windows) {
    const f = { customerId: randomUUID(), stop: randomUUID(), ids: windows.map(() => randomUUID()) };
    made.push(f.customerId);
    await db('customers').insert({ id: f.customerId, first_name: 'Fixture', last_name: 'Split', phone: '+12025550195', email: `${f.customerId}@example.invalid` });
    await db('service_visits').insert({ id: f.stop, customer_id: f.customerId, scheduled_date: '2027-03-02', status: 'open', created_by: 'dispatch', stop_base_key: `ibtest:${f.stop}` });
    await db('scheduled_services').insert(windows.map(([start, end], i) => ({
      id: f.ids[i], customer_id: f.customerId, visit_id: f.stop, scheduled_date: '2027-03-02', window_start: start, window_end: end, service_type: `Service ${i}`, status: 'confirmed',
    })));
    return f;
  }
  const run = (id, card) => tool('split_visit', { appointment_id: id, ...(card ? { confirmed: true, _verified_split_visit_version: JSON.parse(JSON.stringify(card._version)) } : {}) }, OFFICE);
  const stops = async (f) => {
    const rows = await db('scheduled_services').whereIn('id', f.ids).select('id', 'visit_id');
    return f.ids.map((id) => rows.find((row) => row.id === id).visit_id);
  };
  const SAME = ['09:00', '10:00'];

  test('the card writes nothing; Confirm separates the service, once', async () => {
    const f = await seed([SAME, SAME]);
    const card = await run(f.ids[0]);
    expect(card).toMatchObject({ preview: true, stays_at_stop: ['Service 1'] });
    expect(await stops(f)).toEqual([f.stop, f.stop]);
    expect(await run(f.ids[0], card)).toMatchObject({ success: true });
    expect(await stops(f)).toEqual([null, null]);
    expect((await db('service_visits').where({ id: f.stop }).first()).status).toBe('dissolved');
    expect(await run(f.ids[0], card)).toMatchObject({ code: 'not_grouped' });
  });

  test('with three services, the other two stay together', async () => {
    const f = await seed([SAME, SAME, SAME]);
    expect(await run(f.ids[0], await run(f.ids[0]))).toMatchObject({ success: true, note: 'Service 0 is now its own visit.' });
    expect(await stops(f)).toEqual([null, f.stop, f.stop]);
  });

  test('when the middle service held the times together, the answer says the others came apart too', async () => {
    const f = await seed([['10:00', '11:30'], ['09:00', '10:30'], ['11:00', '12:00']]);
    expect(await run(f.ids[0], await run(f.ids[0]))).toMatchObject({ success: true, note: expect.stringMatching(/don’t connect without it/) });
    expect(await stops(f)).toEqual([null, null, null]);
  });

  test('a stop with an invoice is refused and left alone', async () => {
    const f = await seed([SAME, SAME]);
    const card = await run(f.ids[0]);
    await db('invoices').insert({ token: randomUUID(), invoice_number: `SPL-${f.stop.slice(0, 8)}`, customer_id: f.customerId, scheduled_service_id: f.ids[1], title: 'Test', status: 'draft', total: 10, subtotal: 10, line_items: '[]' });
    expect(await run(f.ids[0], card)).toMatchObject({ code: 'child_artifacts', preview_changed: true });
    expect(await stops(f)).toEqual([f.stop, f.stop]);
  });

  test('a change at the stop between the last check and the split is refused under the stop’s lock', async () => {
    const f = await seed([SAME, SAME]);
    const card = await run(f.ids[0]);
    const groups = require('../services/visit-groups');
    const real = groups.splitChild;
    jest.spyOn(groups, 'splitChild').mockImplementationOnce(async (args) => {
      await db('scheduled_services').where({ id: f.ids[1] }).update({ window_start: '13:00', window_end: '14:00' });
      return real(args);
    });
    expect(await run(f.ids[0], card)).toMatchObject({ code: 'preview_changed', preview_changed: true });
    expect(await stops(f)).toEqual([f.stop, f.stop]);
  });
});
