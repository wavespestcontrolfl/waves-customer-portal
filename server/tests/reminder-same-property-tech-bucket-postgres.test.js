/**
 * Reminder same-property + same-technician bucket guard (owner 2026-12-01).
 *
 * Verifies both app-level registration/merged-label queries
 * (appointment-reminders.js) and the Postgres sync/promotion triggers
 * (20261201180000_reminder_same_property_tech_bucket.js) against real
 * PostgreSQL so multi-property accounts and two-truck days never merge or
 * suppress each other's reminders while same-property same-tech co-visits
 * still receive one merged reminder.
 */
jest.setTimeout(30000);

let mockConnection;
jest.mock('../models/db', () => new Proxy((...args) => mockConnection(...args), {
  get(_target, key) {
    const value = mockConnection?.[key];
    return typeof value === 'function' ? value.bind(mockConnection) : value;
  },
}));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/messaging/send-customer-message', () => ({ sendCustomerMessage: jest.fn() }));
jest.mock('../services/estimate-card-holds', () => ({ cardHoldReminderLine: jest.fn(async () => '') }));

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

describe('20261201180000_reminder_same_property_tech_bucket migration contract', () => {
  const migrationPath = path.resolve(
    __dirname,
    '../models/migrations/20261201180000_reminder_same_property_tech_bucket.js',
  );
  const src = fs.readFileSync(migrationPath, 'utf8');

  test('exports up/down and preserves windows_preclosed, reservation_arrival_start, and 9-arg promotion compat', () => {
    const mod = require(migrationPath);
    expect(typeof mod.up).toBe('function');
    expect(typeof mod.down).toBe('function');
    expect(src).toContain('CREATE OR REPLACE FUNCTION reminder_same_service_bucket');
    expect(src).toContain('AND ar2.windows_preclosed = false');
    expect(src).toContain('reservation_arrival_start(ss2.id)');
    expect(src).toContain('reservation_arrival_start(NEW.id)');
    expect(src).toContain('p_explicit_bucket boolean DEFAULT false');
    expect(src).toContain('AFTER UPDATE OF scheduled_date, window_start, status, technician_id, property_id');
  });
});

const postgres = process.env.DATABASE_URL ? describe : describe.skip;

postgres('reminder same-property + same-tech bucket guard — real Postgres round trip', () => {
  const AppointmentReminders = require('../services/appointment-reminders');
  const { liveReminderServiceLabel } = AppointmentReminders._test;
  let database;
  let trx;

  beforeAll(() => {
    const url = new URL(process.env.DATABASE_URL);
    if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw new Error('Use an isolated local/CI database');
    if (!/^\/waves_qa_[a-f0-9]{32}$/.test(url.pathname) && process.env.CI !== 'true') {
      throw new Error('Use a verified, task-private waves_qa_ database (or CI)');
    }
    database = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 2 } });
  });

  beforeEach(async () => {
    trx = await database.transaction();
    mockConnection = trx;
  });

  afterEach(async () => {
    if (trx) await trx.rollback();
    mockConnection = database;
  });

  afterAll(async () => {
    if (database) await database.destroy();
  });

  async function seedFixture() {
    const custId = randomUUID();
    const techA = randomUUID();
    const techB = randomUUID();
    const propA = randomUUID();
    const propB = randomUUID();
    await trx('customers').insert({
      id: custId,
      first_name: 'Test',
      last_name: 'Landlord',
      email: `landlord-${custId.slice(0, 8)}@example.test`,
      phone: '9415550199',
      address_line1: '100 Main St',
      city: 'Sarasota',
      state: 'FL',
      zip: '34236',
    });
    await trx('technicians').insert([
      {
        id: techA,
        name: 'Tech A',
        email: `techa-${techA.slice(0, 8)}@example.test`,
        password_hash: 'test-hash',
        role: 'technician',
      },
      {
        id: techB,
        name: 'Tech B',
        email: `techb-${techB.slice(0, 8)}@example.test`,
        password_hash: 'test-hash',
        role: 'technician',
      },
    ]);
    const hasProps = await trx.schema.hasTable('customer_properties');
    if (hasProps) {
      await trx('customer_properties').insert([
        { id: propA, customer_id: custId, address_line1: '3817 Villa Franca', city: 'Sarasota', state: 'FL', zip: '34236', is_primary: true },
        { id: propB, customer_id: custId, address_line1: '3819 Villa Franca', city: 'Sarasota', state: 'FL', zip: '34236', is_primary: false },
      ]);
    }
    return { custId, techA, techB, propA: hasProps ? propA : null, propB: hasProps ? propB : null };
  }

  async function insertService({
    custId, techId, propId, addr1 = '3817 Villa Franca', date = '2099-06-15', start = '13:00', end = '14:00',
    serviceType = 'Lawn Care Service', status = 'confirmed',
  }) {
    const id = randomUUID();
    await trx('scheduled_services').insert({
      id,
      customer_id: custId,
      technician_id: techId,
      property_id: propId,
      service_address_line1: addr1,
      service_address_city: 'Sarasota',
      service_address_zip: '34236',
      scheduled_date: date,
      window_start: start,
      window_end: end,
      service_type: serviceType,
      status,
    });
    return id;
  }

  test('same property + same tech merges into one reminder; different property or different tech stay separate', async () => {
    const { custId, techA, techB, propA, propB } = await seedFixture();
    const svcExcl = await insertService({
      custId, techId: techA, propId: propA, addr1: '3817 Villa Franca',
      serviceType: 'Rodent Exclusion', start: '13:00', end: '15:00',
    });
    const svcLawn = await insertService({
      custId, techId: techA, propId: propA, addr1: '3817 Villa Franca',
      serviceType: 'Lawn Care Service', start: '13:00', end: '14:00',
    });
    const svcOtherProp = await insertService({
      custId, techId: techA, propId: propB, addr1: '3819 Villa Franca',
      serviceType: 'General Pest Control', start: '13:00', end: '14:00',
    });
    const svcOtherTech = await insertService({
      custId, techId: techB, propId: propA, addr1: '3817 Villa Franca',
      serviceType: 'Mosquito Control', start: '13:00', end: '14:00',
    });

    const r1 = await AppointmentReminders.registerVisitReminderInTx(trx, {
      scheduledServiceId: svcExcl, customerId: custId, appointmentTime: '2099-06-15T13:00', serviceType: 'Rodent Exclusion',
    });
    const r2 = await AppointmentReminders.registerVisitReminderInTx(trx, {
      scheduledServiceId: svcLawn, customerId: custId, appointmentTime: '2099-06-15T13:00', serviceType: 'Lawn Care Service',
    });
    const rOtherProp = await AppointmentReminders.registerVisitReminderInTx(trx, {
      scheduledServiceId: svcOtherProp, customerId: custId, appointmentTime: '2099-06-15T13:00', serviceType: 'General Pest Control',
    });
    const rOtherTech = await AppointmentReminders.registerVisitReminderInTx(trx, {
      scheduledServiceId: svcOtherTech, customerId: custId, appointmentTime: '2099-06-15T13:00', serviceType: 'Mosquito Control',
    });

    expect(r1.suppressed_by_sibling).toBe(false);
    expect(r2.suppressed_by_sibling).toBe(true);
    expect(rOtherProp.suppressed_by_sibling).toBe(false);
    expect(rOtherTech.suppressed_by_sibling).toBe(false);

    const ownerR1 = await trx('appointment_reminders').where({ id: r1.id }).first();
    expect(ownerR1.service_type).toBe('Rodent Exclusion & Lawn Care Service');

    // Live send-time label rebuild stays scoped to each bucket!
    expect(await liveReminderServiceLabel(ownerR1)).toBe('Rodent Exclusion & Lawn Care Service');
    expect(await liveReminderServiceLabel(rOtherProp)).toBe('General Pest Control');
    expect(await liveReminderServiceLabel(rOtherTech)).toBe('Mosquito Control');
  });

  test('sync trigger suppresses same-bucket moves, keeps cross-property moves armed, and re-decides ownership on technician reassignment', async () => {
    const { custId, techA, techB, propA, propB } = await seedFixture();
    const svcOwner = await insertService({
      custId, techId: techA, propId: propA, addr1: '3817 Villa Franca',
      serviceType: 'Rodent Exclusion', date: '2099-06-15', start: '13:00', end: '15:00',
    });
    const svcSameBucket = await insertService({
      custId, techId: techA, propId: propA, addr1: '3817 Villa Franca',
      serviceType: 'Lawn Care Service', date: '2099-06-18', start: '10:00', end: '11:00',
    });
    const svcOtherProp = await insertService({
      custId, techId: techA, propId: propB, addr1: '3819 Villa Franca',
      serviceType: 'General Pest Control', date: '2099-06-19', start: '10:00', end: '11:00',
    });

    for (const [id, dt, label] of [
      [svcOwner, '2099-06-15T13:00', 'Rodent Exclusion'],
      [svcSameBucket, '2099-06-18T10:00', 'Lawn Care Service'],
      [svcOtherProp, '2099-06-19T10:00', 'General Pest Control'],
    ]) {
      await AppointmentReminders.registerVisitReminderInTx(trx, {
        scheduledServiceId: id, customerId: custId, appointmentTime: dt, serviceType: label,
      });
    }

    // Move same-property same-tech visit onto 2099-06-15 13:00 -> suppressed under svcOwner.
    await trx('scheduled_services').where({ id: svcSameBucket }).update({ scheduled_date: '2099-06-15', window_start: '13:00', window_end: '14:00' });
    // Move second-property visit onto 2099-06-15 13:00 -> stays ARMED (different property!).
    await trx('scheduled_services').where({ id: svcOtherProp }).update({ scheduled_date: '2099-06-15', window_start: '13:00', window_end: '14:00' });

    const afterMoveSame = await trx('appointment_reminders').where({ scheduled_service_id: svcSameBucket }).first();
    const afterMoveOtherProp = await trx('appointment_reminders').where({ scheduled_service_id: svcOtherProp }).first();
    expect(afterMoveSame.suppressed_by_sibling).toBe(true);
    expect(afterMoveOtherProp.suppressed_by_sibling).toBe(false);
    expect(afterMoveOtherProp.reminder_24h_sent).toBe(false);

    // Reassign suppressed svcSameBucket from techA -> techB -> un-suppresses and re-arms!
    await trx('scheduled_services').where({ id: svcSameBucket }).update({ technician_id: techB });
    const afterReassignToB = await trx('appointment_reminders').where({ scheduled_service_id: svcSameBucket }).first();
    expect(afterReassignToB.suppressed_by_sibling).toBe(false);
    expect(afterReassignToB.reminder_72h_sent).toBe(false);
    expect(afterReassignToB.reminder_24h_sent).toBe(false);

    // Reassign svcSameBucket back to techA -> suppresses under svcOwner again!
    await trx('scheduled_services').where({ id: svcSameBucket }).update({ technician_id: techA });
    const afterReassignBackA = await trx('appointment_reminders').where({ scheduled_service_id: svcSameBucket }).first();
    expect(afterReassignBackA.suppressed_by_sibling).toBe(true);

    // Mark svcOwner 72h sent, then reassign svcOwner to techB -> svcSameBucket promotes on techA AND inherits 72h sent;
    // svcOwner stays owner on techB AND keeps its 72h sent flag (no duplicate reminder!).
    await trx('appointment_reminders').where({ scheduled_service_id: svcOwner }).update({ reminder_72h_sent: true, reminder_72h_sent_at: new Date() });
    await trx('scheduled_services').where({ id: svcOwner }).update({ technician_id: techB });
    const promotedSame = await trx('appointment_reminders').where({ scheduled_service_id: svcSameBucket }).first();
    const movedOwner = await trx('appointment_reminders').where({ scheduled_service_id: svcOwner }).first();
    expect(promotedSame.suppressed_by_sibling).toBe(false);
    expect(promotedSame.reminder_72h_sent).toBe(true);
    expect(promotedSame.reminder_24h_sent).toBe(false);
    expect(movedOwner.suppressed_by_sibling).toBe(false);
    expect(movedOwner.reminder_72h_sent).toBe(true);

    // 9-arg promote_suppressed_reminder_sibling backward-compatibility check (outbound-review-confirm.js signature).
    await expect(trx.raw(
      `SELECT promote_suppressed_reminder_sibling(
         ?::uuid, ?::uuid, ?::timestamptz,
         ((?::timestamptz) AT TIME ZONE 'America/New_York')::date,
         ((?::timestamptz) AT TIME ZONE 'America/New_York')::time,
         ?, ?, ?, ?)`,
      [custId, svcOwner, movedOwner.appointment_time, movedOwner.appointment_time, movedOwner.appointment_time, false, null, false, null],
    )).resolves.toBeDefined();
  });
});
