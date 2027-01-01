'use strict';

/**
 * Real PostgreSQL: the two 6 PM office checks find a visit that was closed out days after its own date. A closed-out old
 * visit carries its own day in completed_at, so only the status history says when it was really marked completed.
 *
 *   REPAIR_TEST_DATABASE_URL=postgresql://waves:waves@localhost:5432/waves_test \
 *     npx jest --runInBand server/tests/visit-completed-since-postgres.test.js
 */
jest.mock('../services/admin-alert-compose', () => ({ ...jest.requireActual('../services/admin-alert-compose'), raiseAdminAlert: jest.fn(async () => ({ id: 'alert-1' })) }));
jest.mock('../services/admin-alert-episodes', () => ({
  openAdminAlertKeys: jest.fn(async () => []),
  closeAdminAlertKeys: jest.fn(async () => 1),
}));

const knexLib = require('knex');
const { randomUUID } = require('crypto');
const { raiseAdminAlert } = require('../services/admin-alert-compose');
const { runTechHandoffCheckin } = require('../services/tech-handoff-checkin');
const { runAssessmentUnquotedAlarm } = require('../services/assessment-unquoted-alarm');

const describeOrSkip = process.env.REPAIR_TEST_DATABASE_URL ? describe : describe.skip;
const NOW = new Date('2026-12-09T23:15:00Z'); // Wednesday, 6:15 PM ET

describeOrSkip('visits closed out days after their own date — real Postgres', () => {
  let db;
  const schema = `closed_late_${randomUUID().replace(/-/g, '')}`;

  beforeAll(async () => {
    const url = new URL(process.env.REPAIR_TEST_DATABASE_URL);
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !['/invoice_repair_test', '/waves_test'].includes(url.pathname)) {
      throw new Error('This test requires a local invoice_repair_test or waves_test database');
    }
    db = knexLib({ client: 'pg', connection: url.toString(), searchPath: [schema], pool: { min: 0, max: 2 } });
    await db.raw('CREATE SCHEMA ??', [schema]);
    await db.raw(`
      CREATE TABLE customers (id uuid PRIMARY KEY, first_name text, last_name text);
      CREATE TABLE technicians (id uuid PRIMARY KEY, name text, role text);
      CREATE TABLE services (id uuid PRIMARY KEY, service_key text, name text);
      CREATE TABLE scheduled_services (id uuid PRIMARY KEY, customer_id uuid, technician_id uuid, service_id uuid, status text,
        scheduled_date date, window_start time, arrived_at timestamptz, en_route_at timestamptz, completed_at timestamptz,
        is_recurring boolean, recurring_parent_id uuid, is_callback boolean, followup_included boolean, service_type text);
      CREATE TABLE job_status_history (job_id uuid, to_status text, transitioned_at timestamptz);
      CREATE TABLE estimates (customer_id uuid, status text, source text, created_at timestamptz, sent_at timestamptz,
        viewed_at timestamptz, accepted_at timestamptz, estimate_data jsonb, archived_at timestamptz);
    `);
  });
  afterAll(async () => {
    if (!db) return;
    await db.raw('DROP SCHEMA IF EXISTS ?? CASCADE', [schema]);
    await db.destroy();
  });
  beforeEach(async () => {
    jest.clearAllMocks();
    await db.raw('TRUNCATE customers, technicians, services, scheduled_services, job_status_history, estimates');
  });

  async function addVisit({ customerId, technicianId = null, date, closedAt, ...rest }) {
    const id = randomUUID();
    await db('scheduled_services').insert({
      id, customer_id: customerId, technician_id: technicianId, status: 'completed', scheduled_date: date,
      completed_at: `${date}T17:00:00Z`, service_type: 'Quarterly Pest Control', ...rest,
    });
    await db('job_status_history').insert({ job_id: id, to_status: 'completed', transitioned_at: closedAt });
    return id;
  }

  test('an assessment closed out two days late raises the alert for its own date; one closed on time long ago does not', async () => {
    const [late, old] = [randomUUID(), randomUUID()];
    await db('customers').insert([{ id: late, first_name: 'Pat', last_name: 'Smith' }, { id: old, first_name: 'Sam', last_name: 'Jones' }]);
    await addVisit({ customerId: late, date: '2026-12-07', closedAt: '2026-12-09T15:00:00Z', service_type: 'Waves Assessment' });
    await addVisit({ customerId: old, date: '2026-12-03', closedAt: '2026-12-03T17:00:00Z', service_type: 'Waves Assessment' });

    await runAssessmentUnquotedAlarm({ now: NOW, database: db });

    expect(raiseAdminAlert.mock.calls.map(([, , opts]) => opts.dedupeKey)).toEqual(['assessment-unquoted-eod:2026-12-07']);
  });

  test('another service closed out late does not bring back its day\'s old assessments', async () => {
    const [customerId, other] = [randomUUID(), randomUUID()];
    await db('customers').insert([{ id: customerId, first_name: 'Sam' }, { id: other, first_name: 'Lee' }]);
    await addVisit({ customerId, date: '2026-12-03', closedAt: '2026-12-03T17:00:00Z', service_type: 'Waves Assessment' });
    await addVisit({ customerId: other, date: '2026-12-03', closedAt: '2026-12-09T15:00:00Z' });

    await runAssessmentUnquotedAlarm({ now: NOW, database: db });

    expect(raiseAdminAlert).not.toHaveBeenCalled();
  });

  test('a first visit with a new technician is checked when it is closed out late, and not when it was closed long ago', async () => {
    const [late, old, owner, newTech] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await db('customers').insert([{ id: late, first_name: 'Pat' }, { id: old, first_name: 'Sam' }]);
    await db('technicians').insert([{ id: owner, name: 'Owner', role: 'admin' }, { id: newTech, name: 'Jordan Lee', role: 'technician' }]);
    for (const customerId of [late, old]) {
      await addVisit({ customerId, technicianId: owner, date: '2026-09-01', closedAt: '2026-09-01T17:00:00Z', is_recurring: true });
    }
    const lateVisit = await addVisit({ customerId: late, technicianId: newTech, date: '2026-12-07', closedAt: '2026-12-09T15:00:00Z', is_recurring: true });
    await addVisit({ customerId: old, technicianId: newTech, date: '2026-12-03', closedAt: '2026-12-03T17:00:00Z', is_recurring: true });

    await runTechHandoffCheckin({ now: NOW, database: db });

    expect(raiseAdminAlert.mock.calls.map(([, , opts]) => opts.dedupeKey)).toEqual([`tech-handoff-checkin:${lateVisit}`]);
  });
});
