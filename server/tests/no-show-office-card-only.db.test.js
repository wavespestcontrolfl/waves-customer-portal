/**
 * GATE_NOSHOW_DETECTOR (updated owner 2026-12-23: one alert, timed by the drive, none en route):
 * - Assigned active field tech: ONE alert, due at the 2-hour window's end less the drive from
 *   where the truck is now (105 minutes when that is unknown), with no office card;
 *   NOSHOW_TECH_PING_ENABLED=false silences it and reconciles active notices.
 * - Unassigned visit: Stage-1 office card (`unassigned_overdue`) still fires at 45 min.
 * - Stage 2 (150 min): the critical office card only.
 * - Permanent `job_status_history` (`to_status = 'on_site'`) suppresses a silently
 *   rescheduled already-arrived stop.
 * Real PostgreSQL, the real sweep. Synthetic data only.
 */
const { randomUUID } = require('crypto');
const knexFactory = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../services/notification-service', () => ({ notifyAdmin: jest.fn(async () => ({})) }));
jest.mock('../services/tech-visit-notifications', () => ({
  ...jest.requireActual('../services/tech-visit-notifications'),
  pushTrackingNotice: jest.fn(async () => {}),   // no push provider in a test
}));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(30000);

postgres('no-show detector stage-1 105m default, unassigned 45m, kill switch, and arrival history (real sweep)', () => {
  let knex;
  const made = { customers: [], techs: [], visits: [], calls: [] };
  let savedGate;
  let savedPing;

  beforeAll(() => {
    savedGate = process.env.GATE_NOSHOW_DETECTOR;
    savedPing = process.env.NOSHOW_TECH_PING_ENABLED;
    process.env.GATE_NOSHOW_DETECTOR = 'true';
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } });
  });
  beforeEach(() => { delete process.env.NOSHOW_TECH_PING_ENABLED; });
  afterEach(async () => {
    for (const id of made.visits) {
      await knex('job_status_history').where({ job_id: id }).del();
      await knex('tech_notifications').whereRaw("payload->>'visit_id' = ?", [id]).del();
      await knex('dispatch_alerts').where({ job_id: id }).del();
      await knex('messaging_audit_log').where({ appointment_id: id }).del();
      await knex('scheduled_services').where({ id }).del();
    }
    for (const id of made.calls) await knex('call_log').where({ id }).del();
    for (const id of made.customers) await knex('customers').where({ id }).del();
    for (const id of made.techs) await knex('tech_status').where({ tech_id: id }).del();
    for (const id of made.techs) await knex('technicians').where({ id }).del();
    Object.assign(made, { customers: [], techs: [], visits: [], calls: [] });
  });
  afterAll(async () => {
    if (savedGate === undefined) delete process.env.GATE_NOSHOW_DETECTOR; else process.env.GATE_NOSHOW_DETECTOR = savedGate;
    if (savedPing === undefined) delete process.env.NOSHOW_TECH_PING_ENABLED; else process.env.NOSHOW_TECH_PING_ENABLED = savedPing;
    await knex.destroy();
    await require('../models/db').destroy();
  });

  // The promised window opened `minutesAgo` minutes ago: 60 = before assigned 105m (but past unassigned 45m),
  // 110 = assigned stage 1 (15m-left warning), 180 = stage 2.
  async function seedVisit({ minutesAgo, assigned, arrivedInHistoryAt = null }) {
    const { etDateString } = require('../utils/datetime-et');
    const customerId = randomUUID(); const callId = randomUUID(); const visitId = randomUUID();
    const techId = assigned ? randomUUID() : null;
    await knex('customers').insert({ id: customerId, first_name: 'Fixture', last_name: 'Customer', phone: '+19415550100' });
    if (techId) await knex('technicians').insert({ id: techId, name: 'Fixture Tech', employment_status: 'active', field_dispatchable: true });
    await knex('call_log').insert({ id: callId });
    const start = new Date(Date.now() - minutesAgo * 60 * 1000);
    const hhmm = start.toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour12: false });
    await knex('scheduled_services').insert({
      id: visitId, customer_id: customerId, technician_id: techId, scheduled_date: etDateString(start), window_start: hhmm,
      service_type: 'pest_control', status: 'confirmed', customer_confirmed: false, source_action: 'voice_agent', source_call_log_id: callId,
    });
    await knex('messaging_audit_log').insert({
      appointment_id: visitId, to_hash: 'h', to_last4: '0100', audience: 'customer', purpose: 'appointment_confirmation', channel: 'sms',
      body_hash: 'b', provider: 'twilio', provider_message_id: `SM${'a'.repeat(32)}`, sent_at: new Date(Date.now() - 24 * 3600 * 1000),
      metadata: JSON.stringify({ rendered_slot_ms: start.getTime() }),
    });
    if (arrivedInHistoryAt) {
      await knex('job_status_history').insert({
        job_id: visitId, from_status: 'en_route', to_status: 'on_site', transitioned_at: arrivedInHistoryAt,
      });
    }
    Object.assign(made, { customers: [...made.customers, customerId], techs: techId ? [...made.techs, techId] : made.techs,
      visits: [...made.visits, visitId], calls: [...made.calls, callId] });
    return visitId;
  }
  const notices = (id) => knex('tech_notifications').where({ type: 'follow_through_tracking' }).whereRaw("payload->>'visit_id' = ?", [id]);
  const alerts = (id) => knex('dispatch_alerts').where({ job_id: id }).whereRaw("payload->>'source' = 'no_show_detector'");

  test('assigned tech at 60 min (before 105 min): no tech notice and no office card', async () => {
    const id = await seedVisit({ minutesAgo: 60, assigned: true });
    await require('../services/no-show-detector').sweep(knex);
    expect(await notices(id)).toHaveLength(0);
    expect(await alerts(id)).toHaveLength(0);
  });

  test('stage 1, assigned tech at 110 min, default unset: tech warning fires with no office card; NOSHOW_TECH_PING_ENABLED=false kills and reconciles it', async () => {
    const id = await seedVisit({ minutesAgo: 110, assigned: true });
    const detector = require('../services/no-show-detector');
    await detector.sweep(knex);
    const created = await notices(id);
    expect(created).toHaveLength(1);
    expect(created[0].dismissed_at).toBeNull();
    expect(created[0].payload.stage).toBe(1);
    expect(created[0].payload.customer_full_name).toBe('Fixture Customer');
    expect(await alerts(id)).toHaveLength(0);

    // Flipping the kill switch dismisses the active Stage-1 notice automatically.
    process.env.NOSHOW_TECH_PING_ENABLED = 'false';
    await detector.sweep(knex);
    const afterKill = await notices(id);
    expect(afterKill[0].dismissed_at).not.toBeNull();
    expect(afterKill[0].payload.superseded_at).toBeTruthy();
  });

  test('stage 2, assigned tech: the critical office card, and no second alert for the tech', async () => {
    const id = await seedVisit({ minutesAgo: 180, assigned: true });
    await require('../services/no-show-detector').sweep(knex);
    expect(await notices(id)).toHaveLength(0);
    const rows = await alerts(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'tech_late', severity: 'critical' });
  });

  // The truck's last position, `miles` due north of the stop's pin.
  async function parkTruck(id, miles, { hoursAgo = 1 } = {}) {
    await knex('scheduled_services').where({ id }).update({ lat: 27.4, lng: -82.5 });
    const { technician_id: techId } = await knex('scheduled_services').where({ id }).first('technician_id');
    await knex('tech_status').insert({ tech_id: techId, status: 'idle', lat: 27.4 + miles / 69, lng: -82.5,
      location_updated_at: new Date(Date.now() - hoursAgo * 3600 * 1000) }).onConflict('tech_id').merge();
  }

  test('the drive decides when: a far truck alerts early, a near one waits, an old position falls back to 105 min', async () => {
    const detector = require('../services/no-show-detector');
    const far = await seedVisit({ minutesAgo: 80, assigned: true });
    const near = await seedVisit({ minutesAgo: 80, assigned: true });
    const old = await seedVisit({ minutesAgo: 80, assigned: true });
    const nearLate = await seedVisit({ minutesAgo: 110, assigned: true });
    await parkTruck(far, 20);                       // ~52 min away: must leave by minute 68
    await parkTruck(near, 2);                       // ~12 min away: must leave by minute 108
    await parkTruck(old, 20, { hoursAgo: 30 });
    await parkTruck(nearLate, 2);
    await detector.sweep(knex);
    expect(await notices(far)).toHaveLength(1);
    expect(await notices(near)).toHaveLength(0);
    expect(await notices(old)).toHaveLength(0);
    expect(await notices(nearLate)).toHaveLength(1);
    expect(await alerts(far)).toHaveLength(0);
  });

  test('one alert only: driving closer never clears it or sends it again', async () => {
    const detector = require('../services/no-show-detector');
    const push = require('../services/tech-visit-notifications').pushTrackingNotice;
    push.mockClear();
    const id = await seedVisit({ minutesAgo: 80, assigned: true });
    await parkTruck(id, 20);
    await detector.sweep(knex);
    await parkTruck(id, 2);                         // no longer due by the drive alone
    await detector.sweep(knex);
    await parkTruck(id, 20);
    await detector.sweep(knex);
    const rows = await notices(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].dismissed_at).toBeNull();
    expect(push.mock.calls.filter(([n]) => n.visitId === id)).toHaveLength(1);
  });

  test('en route: nothing for the tech before or after the window, and an open alert clears; the office card still comes', async () => {
    const detector = require('../services/no-show-detector');
    const driving = await seedVisit({ minutesAgo: 110, assigned: true });
    const late = await seedVisit({ minutesAgo: 180, assigned: true });
    const setsOff = await seedVisit({ minutesAgo: 110, assigned: true });
    await knex('scheduled_services').whereIn('id', [driving, late]).update({ status: 'en_route' });
    await detector.sweep(knex);
    expect(await notices(driving)).toHaveLength(0);
    expect(await notices(late)).toHaveLength(0);
    expect(await alerts(late)).toHaveLength(1);
    expect((await notices(setsOff))[0].dismissed_at).toBeNull();
    await knex('scheduled_services').where({ id: setsOff }).update({ status: 'en_route' });
    await detector.sweep(knex);
    expect((await notices(setsOff))[0].dismissed_at).not.toBeNull();
  });

  test('stage 1, no tech assigned at 60 min: the office card is still raised at 45 min', async () => {
    const id = await seedVisit({ minutesAgo: 60, assigned: false });
    await require('../services/no-show-detector').sweep(knex);
    expect(await notices(id)).toHaveLength(0);
    const rows = await alerts(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('unassigned_overdue');
  });

  test('permanent job_status_history arrival suppresses a silently reset visit (even 180m+ past promised start)', async () => {
    const arrivedAt = new Date(Date.now() - 120 * 60 * 1000);
    const id = await seedVisit({ minutesAgo: 180, assigned: true, arrivedInHistoryAt: arrivedAt });
    await require('../services/no-show-detector').sweep(knex);
    expect(await notices(id)).toHaveLength(0);
    expect(await alerts(id)).toHaveLength(0);
  });
});
