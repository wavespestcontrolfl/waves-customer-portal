const knex = require('knex');
const { roachCardKey, saveRoachKind } = require('../services/roach-kind');
const { loadJobCardFacts } = require('../services/job-card');
const { loadVisitSop } = require('../services/visit-sop');
const protocols = require('../config/protocols.json');
const { resolveCompletionProductDefaults } = require('../services/completion-product-defaults');

// The pick against real rows: what it saves, who may save it, and that the card and the close-out follow it.
const SKIP = !process.env.DATABASE_URL;
const run = SKIP ? describe.skip : describe;
jest.setTimeout(60000);

run('the roach picked on a visit', () => {
  const OFFICE = { techRole: 'admin', technicianId: null };
  let conn;
  let trx;
  let customerId;
  beforeAll(() => { conn = knex({ client: 'pg', connection: process.env.DATABASE_URL }); });
  // The card's call history is read on the app's own connection, which keeps the test process open until it is closed.
  afterAll(async () => { await conn.destroy(); await require('../models/db').destroy(); });
  beforeEach(async () => {
    trx = await conn.transaction();
    [{ id: customerId }] = await trx('customers').insert({ first_name: 'Test', last_name: 'Roach', phone: '+19415550100' }).returning('id');
  });
  afterEach(() => trx.rollback());

  const visit = async (fields = {}) => (await trx('scheduled_services').insert({
    customer_id: customerId, scheduled_date: '2026-12-28', service_type: 'Cockroach Treatment Service', service_key_snapshot: 'cockroach_control', ...fields,
  }).returning('id'))[0].id;
  const stored = (id) => trx('scheduled_services').where({ id }).first();
  const keyOf = async (id) => (await loadJobCardFacts(id, trx, {}, { displayContext: false })).cardKey;
  const closeOut = async (id) => (await resolveCompletionProductDefaults({ db: trx, serviceId: id })).matchedVisit.visit;

  test('moves the card and the close-out to the native protocol and back, and leaves the booking alone', async () => {
    const id = await visit({ estimated_price: 250, service_id: (await trx('services').where({ service_key: 'cockroach_control' }).first('id')).id });
    const { roach_kind: before, updated_at: _at, ...booked } = await stored(id);
    expect(before).toBeNull();
    expect(await closeOut(id)).toBe(1);
    expect(await saveRoachKind(OFFICE, id, 'native', trx)).toEqual({ kind: 'native' });
    expect(await keyOf(id)).toBe('picked_native_roach');
    expect(await closeOut(id)).toBe(2);
    const steps = protocols.cockroach.visits.find((step) => step.visit === 2).primary.split('\n').pop();
    expect(JSON.stringify((await loadVisitSop(id, trx)).primaryLines)).toContain(JSON.stringify(steps).slice(1, -1));
    expect(await saveRoachKind(OFFICE, id, 'german', trx)).toEqual({ kind: 'german' });
    expect(await closeOut(id)).toBe(1);
    const { roach_kind: after, updated_at: _at2, ...now } = await stored(id);
    expect(after).toBe('german');
    expect(now).toEqual(booked);
    const log = await trx('audit_log').where({ action: 'visit.roach_kind_picked', resource_id: id });
    expect(log.map((entry) => `${entry.metadata.from}>${entry.metadata.to}`).sort()).toEqual(['native>german', 'null>native']);
  });

  test('a second treatment follows the first one\'s roach until it has its own', async () => {
    const first = await visit({ status: 'completed', roach_kind: 'native' });
    const second = await visit({ followup_source_service_id: first });
    expect(await roachCardKey(trx, await stored(second), 'cockroach_control')).toBe('picked_native_roach');
    await saveRoachKind(OFFICE, second, 'german', trx);
    expect(await roachCardKey(trx, await stored(second), 'cockroach_control')).toBe('german_roach');
  });

  test('refuses a finished visit, a vehicle job, another service and an unknown pick', async () => {
    const closed = [await visit({ status: 'completed' }), await visit({ service_key_snapshot: 'vehicle_german_roach' }), await visit({ service_key_snapshot: 'pest_general_quarterly' })];
    for (const id of closed) {
      await expect(saveRoachKind(OFFICE, id, 'native', trx)).rejects.toMatchObject({ status: 409 });
      expect((await stored(id)).roach_kind).toBeNull();
    }
    await expect(saveRoachKind(OFFICE, await visit(), 'toString', trx)).rejects.toMatchObject({ status: 400 });
  });

  test('a technician reaches only their own visit', async () => {
    const [{ id: mine }] = await trx('technicians').insert({ name: 'Test Tech' }).returning('id');
    const [{ id: other }] = await trx('technicians').insert({ name: 'Other Tech' }).returning('id');
    const id = await visit({ technician_id: mine, scheduled_date: require('../utils/datetime-et').etDateString() });
    await expect(saveRoachKind({ techRole: 'technician', technicianId: other }, id, 'native', trx)).rejects.toMatchObject({ status: 403 });
    expect(await saveRoachKind({ techRole: 'technician', technicianId: mine }, id, 'native', trx)).toEqual({ kind: 'native' });
  });
});
