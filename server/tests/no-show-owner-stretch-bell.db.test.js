/**
 * Real PostgreSQL + real NotificationService integration tests for owner ruling
 * `no owner late` (2026-12-18):
 * - Owner stops (admin + IB_FULL_ACCESS_EMAILS) stay visible on the Dispatch Board
 *   (`dispatch_alerts`) with zero office Admin Bells (`notifications`).
 * - Non-owner assigned stops (Tech #2+) ring at most 1 office Admin Bell per ET
 *   half-day stretch (`tech-late-stretch:<techId>:<etDate>:<am|pm>`), keeping every
 *   stop's `dispatch_alerts` row on the Dispatch Board.
 * - `reconcileStretchBells` closes a stretch bell only when 0 unresolved alerts
 *   remain for its key (no early close on stop #1 resolve, heals write skew),
 *   quietly reopens dispatch-auto-closed bells with read_at preserved (0 extra rings)
 *   if another stop in the same half-day goes late, and never reopens a human Done.
 * - Unassigned overdue stops keep per-stop office Admin Bells unchanged.
 * - `cleanupAfterDisable` resolves alerts and closes open stretch bells.
 * Synthetic data only.
 */
const { randomUUID } = require('crypto');
const knexFactory = require('knex');

jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
jest.mock('../sockets', () => ({ getIo: jest.fn(() => null) }));
jest.mock('../services/bell-banners', () => ({ bannerAfterWrite: jest.fn() }));
jest.mock('../services/tech-visit-notifications', () => ({
  ...jest.requireActual('../services/tech-visit-notifications'),
  pushTrackingNotice: jest.fn(async () => {}),
}));

// CI's DB-gated step selects suites by this exact line (.github/workflows/tests.yml).
const SKIP = !process.env.DATABASE_URL;
const postgres = SKIP ? describe.skip : describe;
jest.setTimeout(30000);

postgres('no-show detector owner-stop mute and Tech #2 stretch bell lifecycle (real Postgres)', () => {
  let knex;
  const made = { customers: [], techs: [], visits: [], calls: [], stretchKeys: [], alertIds: [] };
  let savedGate;
  let savedAllowlist;
  let sid = 0;

  beforeAll(() => {
    savedGate = process.env.GATE_NOSHOW_DETECTOR;
    savedAllowlist = process.env.IB_FULL_ACCESS_EMAILS;
    process.env.GATE_NOSHOW_DETECTOR = 'true';
    knex = knexFactory({ client: 'pg', connection: process.env.DATABASE_URL, pool: { min: 0, max: 6 } });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.GATE_NOSHOW_DETECTOR = 'true';
    delete process.env.IB_FULL_ACCESS_EMAILS;
  });

  afterEach(async () => {
    for (const key of made.stretchKeys) {
      await knex('notifications').whereRaw("metadata->>'late_stretch_key' = ?", [key]).del();
    }
    for (const id of made.visits) {
      const alertRows = await knex('dispatch_alerts').where({ job_id: id }).select('id', 'payload');
      for (const a of alertRows) {
        await knex('notifications').whereRaw("metadata->>'dispatch_alert_id' = ?", [String(a.id)]).del();
        if (a.payload?.late_stretch_key) {
          await knex('notifications').whereRaw("metadata->>'late_stretch_key' = ?", [String(a.payload.late_stretch_key)]).del();
        }
      }
      await knex('tech_notifications').whereRaw("payload->>'visit_id' = ?", [id]).del();
      await knex('dispatch_alerts').where({ job_id: id }).del();
      await knex('messaging_audit_log').where({ appointment_id: id }).del();
      await knex('scheduled_services').where({ id }).del();
    }
    for (const id of made.calls) await knex('call_log').where({ id }).del();
    for (const id of made.customers) await knex('customers').where({ id }).del();
    for (const id of made.techs) await knex('technicians').where({ id }).del();
    Object.assign(made, { customers: [], techs: [], visits: [], calls: [], stretchKeys: [], alertIds: [] });
  });

  afterAll(async () => {
    if (savedGate === undefined) delete process.env.GATE_NOSHOW_DETECTOR; else process.env.GATE_NOSHOW_DETECTOR = savedGate;
    if (savedAllowlist === undefined) delete process.env.IB_FULL_ACCESS_EMAILS; else process.env.IB_FULL_ACCESS_EMAILS = savedAllowlist;
    await knex.destroy();
    await require('../models/db').destroy();
  });

  async function seedTech({ name, email, role = 'technician' }) {
    const id = randomUUID();
    await knex('technicians').insert({
      id, name, email, role, employment_status: 'active', field_dispatchable: true,
    });
    made.techs.push(id);
    return id;
  }

  async function seedVisit({ minutesAgo, techId = null }) {
    const { etDateString } = require('../utils/datetime-et');
    const customerId = randomUUID();
    const callId = randomUUID();
    const visitId = randomUUID();
    sid += 1;
    await knex('customers').insert({ id: customerId, first_name: `Fixture${sid}`, last_name: 'Client', phone: '+19415550100' });
    await knex('call_log').insert({ id: callId });
    const start = new Date(Date.now() - minutesAgo * 60 * 1000);
    const hhmm = start.toLocaleTimeString('en-GB', { timeZone: 'America/New_York', hour12: false });
    await knex('scheduled_services').insert({
      id: visitId, customer_id: customerId, technician_id: techId, scheduled_date: etDateString(start), window_start: hhmm,
      service_type: 'pest_control', status: 'confirmed', customer_confirmed: false, source_action: 'voice_agent', source_call_log_id: callId,
    });
    await knex('messaging_audit_log').insert({
      appointment_id: visitId, to_hash: 'h', to_last4: '0100', audience: 'customer', purpose: 'appointment_confirmation', channel: 'sms',
      body_hash: 'b', provider: 'twilio', provider_message_id: `SM${String(sid).padStart(32, '0')}`,
      sent_at: new Date(start.getTime() - 24 * 3600000), metadata: JSON.stringify({ rendered_slot_ms: start.getTime() }),
    });
    made.customers.push(customerId);
    made.calls.push(callId);
    made.visits.push(visitId);
    return visitId;
  }

  const alertsFor = (visitId) => knex('dispatch_alerts').where({ job_id: visitId }).whereRaw("payload->>'source' = 'no_show_detector'");
  const stretchBellsFor = (key) => knex('notifications').where({ recipient_type: 'admin' }).whereRaw("metadata->>'late_stretch_key' = ?", [key]);

  test('owner stop creates Dispatch Board alert and tech notice, but 0 office Admin Bells', async () => {
    const ownerEmail = `owner-${randomUUID().slice(0, 8)}@wavespestcontrol.com`;
    process.env.IB_FULL_ACCESS_EMAILS = ownerEmail;
    const ownerId = await seedTech({ name: 'Adam Owner', email: ownerEmail, role: 'admin' });
    const visitId = await seedVisit({ minutesAgo: 180, techId: ownerId });

    const { bannerAfterWrite } = require('../services/bell-banners');
    await require('../services/no-show-detector').sweep(knex);

    const rows = await alertsFor(visitId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ type: 'tech_late', severity: 'critical', tech_id: ownerId });
    expect(rows[0].payload.late_stretch_key).toBeUndefined();
    expect(rows[0].payload.email).toBeUndefined();

    const adminBells = await knex('notifications')
      .where({ recipient_type: 'admin' })
      .where((q) => q
        .whereRaw("metadata->>'dispatch_alert_id' = ?", [String(rows[0].id)])
        .orWhereRaw("metadata->>'technician_id' = ?", [ownerId]));
    expect(adminBells).toHaveLength(0);
    expect(bannerAfterWrite).not.toHaveBeenCalled();
  });

  test('non-owner Tech #2: 2 late stops share 1 stretch bell, stop #1 resolve keeps it open, stop #2 resolve closes it, stop #3 quietly reopens without a 2nd ring', async () => {
    const tech2Id = await seedTech({ name: 'Mike Carter', email: `mike-${randomUUID().slice(0, 8)}@wavespestcontrol.com`, role: 'technician' });
    const v1 = await seedVisit({ minutesAgo: 185, techId: tech2Id });
    const v2 = await seedVisit({ minutesAgo: 175, techId: tech2Id });

    const detector = require('../services/no-show-detector');
    const dispatchAlerts = require('../services/dispatch-alerts');
    const { bannerAfterWrite } = require('../services/bell-banners');

    await detector.sweep(knex);

    const [a1] = await alertsFor(v1);
    const [a2] = await alertsFor(v2);
    expect(a1).toBeTruthy();
    expect(a2).toBeTruthy();
    const stretchKey = a1.payload.late_stretch_key;
    expect(stretchKey).toMatch(new RegExp(`^tech-late-stretch:${tech2Id}:\\d{4}-\\d{2}-\\d{2}:(am|pm)$`));
    expect(a2.payload.late_stretch_key).toBe(stretchKey);
    made.stretchKeys.push(stretchKey);

    // Exactly 1 office Admin Bell for both stops, unread once, generic copy, no per-stop metadata.
    const bells = await stretchBellsFor(stretchKey);
    expect(bells).toHaveLength(1);
    expect(bells[0].done_at).toBeNull();
    expect(bells[0].read_at).toBeNull();
    expect(bells[0].title).toMatch(/^Schedule — Mike running late \((morning|afternoon)\)$/);
    expect(bells[0].metadata.dispatch_alert_id).toBeUndefined();
    expect(bells[0].metadata.customerId).toBeUndefined();
    expect(bells[0].metadata.scheduled_service_id).toBeUndefined();
    // Second stop returned { deduped: true } -> bannerAfterWrite received only 1 fresh row.
    const freshWrites = bannerAfterWrite.mock.calls.filter(([written]) => written && !written.deduped);
    expect(freshWrites).toHaveLength(1);

    // Resolve stop #1 while stop #2 is still overdue -> stretch bell MUST stay open.
    await dispatchAlerts.resolveAlert({ id: a1.id, resolvedBy: tech2Id });
    await detector.sweep(knex);
    const afterStop1 = await stretchBellsFor(stretchKey);
    expect(afterStop1).toHaveLength(1);
    expect(afterStop1[0].done_at).toBeNull();

    // Resolve stop #2 (0 unresolved alerts left) -> sweep auto-closes the stretch bell even with 0 new cards.
    await dispatchAlerts.resolveAlert({ id: a2.id, resolvedBy: tech2Id });
    await detector.sweep(knex);
    const afterStop2 = await stretchBellsFor(stretchKey);
    expect(afterStop2).toHaveLength(1);
    expect(afterStop2[0].done_at).not.toBeNull();
    expect(afterStop2[0].done_by).toBe('dispatch');

    // A 3rd stop goes overdue in the same half-day -> creates alert #3, 0 new bells,
    // 0 new rings, and quietly reopens the dispatch-closed bell with read_at set.
    bannerAfterWrite.mockClear();
    const v3 = await seedVisit({ minutesAgo: 170, techId: tech2Id });
    await detector.sweep(knex);
    const [a3] = await alertsFor(v3);
    expect(a3.payload.late_stretch_key).toBe(stretchKey);

    const afterStop3 = await stretchBellsFor(stretchKey);
    expect(afterStop3).toHaveLength(1);
    expect(afterStop3[0].id).toBe(bells[0].id);
    expect(afterStop3[0].done_at).toBeNull();
    expect(afterStop3[0].done_by).toBeNull();
    expect(afterStop3[0].read_at).not.toBeNull(); // quiet reopen: no unread badge spike
    const newFreshWrites = bannerAfterWrite.mock.calls.filter(([written]) => written && !written.deduped);
    expect(newFreshWrites).toHaveLength(0);
  });

  test('human Done on a stretch bell is never overwritten to dispatch and never reopened by later stops', async () => {
    const tech2Id = await seedTech({ name: 'Sam Cruz', email: `sam-${randomUUID().slice(0, 8)}@wavespestcontrol.com`, role: 'technician' });
    const v1 = await seedVisit({ minutesAgo: 185, techId: tech2Id });
    const detector = require('../services/no-show-detector');
    const dispatchAlerts = require('../services/dispatch-alerts');

    await detector.sweep(knex);
    const [a1] = await alertsFor(v1);
    const stretchKey = a1.payload.late_stretch_key;
    made.stretchKeys.push(stretchKey);

    const humanAdminId = randomUUID();
    await knex('notifications')
      .whereRaw("metadata->>'late_stretch_key' = ?", [stretchKey])
      .update({ done_at: new Date(), done_by: humanAdminId, resolution: 'Handled by office' });

    // Resolving stop #1 must NOT overwrite human done_by to 'dispatch'.
    await dispatchAlerts.resolveAlert({ id: a1.id, auto: true });
    await detector.sweep(knex);
    const afterResolve = await stretchBellsFor(stretchKey);
    expect(afterResolve[0].done_by).toBe(humanAdminId);

    // Another late stop in the same half-day must NOT reopen the human-dismissed bell.
    await seedVisit({ minutesAgo: 175, techId: tech2Id });
    await detector.sweep(knex);
    const afterSecond = await stretchBellsFor(stretchKey);
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond[0].done_at).not.toBeNull();
    expect(afterSecond[0].done_by).toBe(humanAdminId);
  });

  test('unassigned overdue stop still rings its own per-stop office Admin Bell at 45 min', async () => {
    const visitId = await seedVisit({ minutesAgo: 60, techId: null });
    await require('../services/no-show-detector').sweep(knex);

    const [alert] = await alertsFor(visitId);
    expect(alert.type).toBe('unassigned_overdue');
    expect(alert.payload.late_stretch_key).toBeUndefined();

    const bells = await knex('notifications')
      .where({ recipient_type: 'admin' })
      .whereRaw("metadata->>'dispatch_alert_id' = ?", [String(alert.id)]);
    expect(bells).toHaveLength(1);
    expect(bells[0].done_at).toBeNull();
    expect(bells[0].metadata.dedupeKey).toBe(`dispatch-alert:${alert.id}`);
  });

  test('non-owner Tech #2 AM and PM stretches each ring once independently (1 AM + 1 PM)', async () => {
    const tech2Id = await seedTech({ name: 'Nina Cole', email: `nina-${randomUUID().slice(0, 8)}@wavespestcontrol.com`, role: 'technician' });
    const vAm = await seedVisit({ minutesAgo: 185, techId: tech2Id });
    const vPm = await seedVisit({ minutesAgo: 175, techId: tech2Id });
    const detector = require('../services/no-show-detector');
    const recipientTech = { id: tech2Id, name: 'Nina Cole', email: 'nina@wavespestcontrol.com', role: 'technician' };
    const amClock = new Date('2027-01-05T15:30:00Z'); // 10:30 AM ET
    const pmClock = new Date('2027-01-05T18:30:00Z'); // 1:30 PM ET
    const live = { stage: 2, message: 'No arrival recorded.', promised_window: { start_at: '2027-01-05T13:00:00Z', end_at: '2027-01-05T15:00:00Z' }, evidence: 'missing_tracking' };

    await knex.transaction(async (trx) => {
      await detector.reconcileOfficeAlert(trx, {
        card: { id: vAm, first_name: 'Am', last_name: 'Client', scheduled_date: '2027-01-05' },
        visit: { scheduled_date: '2027-01-05', window_start: '08:00:00', window_end: '10:00:00' },
        live, key: `k-am-${vAm}`, type: 'tech_late', recipient: tech2Id, recipientTech, office: true, now: amClock,
      });
      await detector.reconcileOfficeAlert(trx, {
        card: { id: vPm, first_name: 'Pm', last_name: 'Client', scheduled_date: '2027-01-05' },
        visit: { scheduled_date: '2027-01-05', window_start: '13:00:00', window_end: '15:00:00' },
        live, key: `k-pm-${vPm}`, type: 'tech_late', recipient: tech2Id, recipientTech, office: true, now: pmClock,
      });
    });

    const amKey = `tech-late-stretch:${tech2Id}:2027-01-05:am`;
    const pmKey = `tech-late-stretch:${tech2Id}:2027-01-05:pm`;
    made.stretchKeys.push(amKey, pmKey);
    const amBells = await stretchBellsFor(amKey);
    const pmBells = await stretchBellsFor(pmKey);
    expect(amBells).toHaveLength(1);
    expect(pmBells).toHaveLength(1);
    expect(amBells[0].title).toBe('Schedule — Nina running late (morning)');
    expect(pmBells[0].title).toBe('Schedule — Nina running late (afternoon)');
  });

  test('cleanupAfterDisable resolves open alerts and closes open stretch bells', async () => {
    const tech2Id = await seedTech({ name: 'Leo Park', email: `leo-${randomUUID().slice(0, 8)}@wavespestcontrol.com`, role: 'technician' });
    const visitId = await seedVisit({ minutesAgo: 185, techId: tech2Id });
    const detector = require('../services/no-show-detector');

    await detector.sweep(knex);
    const [alert] = await alertsFor(visitId);
    const stretchKey = alert.payload.late_stretch_key;
    made.stretchKeys.push(stretchKey);
    expect((await stretchBellsFor(stretchKey))[0].done_at).toBeNull();

    // Backdate created_at beyond DISABLED_CLEANUP_GRACE_MS so cleanupAfterDisable runs immediately.
    const oldTs = new Date(Date.now() - 30 * 60000);
    const prevHealth = await knex('job_health').where({ job_name: 'no-show-detector' }).first('last_started_at');
    try {
      await knex('dispatch_alerts').where({ id: alert.id }).update({ created_at: oldTs });
      await knex('tech_notifications').whereRaw("payload->>'visit_id' = ?", [visitId]).update({ created_at: oldTs });
      if (prevHealth) await knex('job_health').where({ job_name: 'no-show-detector' }).update({ last_started_at: oldTs });
      process.env.GATE_NOSHOW_DETECTOR = 'false';

      const cleaned = await detector.cleanupAfterDisable(knex);
      expect(cleaned.deferred).toBeUndefined();
      const afterBells = await stretchBellsFor(stretchKey);
      expect(afterBells[0].done_at).not.toBeNull();
      expect(afterBells[0].done_by).toBe('dispatch');
    } finally {
      if (prevHealth) await knex('job_health').where({ job_name: 'no-show-detector' }).update({ last_started_at: prevHealth.last_started_at });
    }
  });
});
