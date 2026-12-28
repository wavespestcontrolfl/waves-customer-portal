// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

const IS_SAFE_TEST_DB = Boolean(
  process.env.DATABASE_URL
  && /(test|ci|scratch|qa)/i.test(new URL(process.env.DATABASE_URL).pathname),
);
const describeDb = IS_SAFE_TEST_DB ? describe : describe.skip;

const { randomUUID } = require('node:crypto');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

describeDb('schedule-block-reminders (Postgres)', () => {
  let db;
  let service;
  let server;
  let baseUrl;
  let adminId;
  let techId;
  let inactiveTechId;
  let customerId;
  let jwtSecret;
  const NEXT_YEAR = new Date().getUTCFullYear() + 1;

  beforeAll(async () => {
    const config = require('../config');
    jwtSecret = config.jwt.secret;
    db = require('../models/db');
    service = require('../services/schedule-block-reminders');

    adminId = randomUUID();
    techId = randomUUID();
    inactiveTechId = randomUUID();
    customerId = randomUUID();

    await db('technicians').insert([
      { id: adminId, name: 'Test Admin', email: `admin-${adminId}@waves.test`, role: 'admin', active: true, auth_token_version: 1 },
      { id: techId, name: 'Test Tech', email: `tech-${techId}@waves.test`, role: 'technician', active: true, auth_token_version: 1 },
      { id: inactiveTechId, name: 'Inactive Tech', email: `inactive-${inactiveTechId}@waves.test`, role: 'technician', active: false, auth_token_version: 1 },
    ]);
    await db('customers').insert({
      id: customerId,
      first_name: 'Overlap',
      last_name: 'Customer',
      email: `cust-${customerId}@waves.test`,
      phone: '+19415550199',
    });

    const app = express();
    app.use(express.json());
    app.use('/api/admin/schedule/blocks', require('../routes/admin-schedule-blocks'));
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  afterEach(async () => {
    await db('tech_schedule_blocks').whereIn('technician_id', [adminId, techId, inactiveTechId]).del();
    await db('tech_notifications').whereIn('technician_id', [adminId, techId, inactiveTechId]).del();
    await db('scheduled_services').where({ customer_id: customerId }).del();
  });

  afterAll(async () => {
    await db('scheduled_services').where({ customer_id: customerId }).del();
    await db('customers').where({ id: customerId }).del();
    await db('tech_schedule_blocks').whereIn('technician_id', [adminId, techId, inactiveTechId]).del();
    await db('tech_notifications').whereIn('technician_id', [adminId, techId, inactiveTechId]).del();
    await db('technicians').whereIn('id', [adminId, techId, inactiveTechId]).del();
    if (server) await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  });

  function signToken(id, role) {
    return jwt.sign({ technicianId: id, role, type: 'access', tokenVersion: 1 }, jwtSecret, { expiresIn: '1h' });
  }

  test('computes DST-accurate UTC reminder_at for winter (EST) and summer (EDT)', async () => {
    const winterDate = `${NEXT_YEAR}-01-15`;
    const winter = await service.createBlock({
      technicianId: adminId,
      date: winterDate,
      startTime: '14:00',
      endTime: '14:30',
      title: 'Winter Call',
      reminderMinutesBefore: 15,
      actorId: adminId,
    }, db);
    // 14:00 EST (UTC-5) = 19:00 UTC; minus 15m = 18:45 UTC
    expect(new Date(winter.reminder_at).toISOString()).toBe(`${winterDate}T18:45:00.000Z`);

    const summerDate = `${NEXT_YEAR}-07-15`;
    const summer = await service.createBlock({
      technicianId: adminId,
      date: summerDate,
      startTime: '14:00',
      endTime: '14:30',
      title: 'Summer Call',
      reminderMinutesBefore: 15,
      actorId: adminId,
    }, db);
    // 14:00 EDT (UTC-4) = 18:00 UTC; minus 15m = 17:45 UTC
    expect(new Date(summer.reminder_at).toISOString()).toBe(`${summerDate}T17:45:00.000Z`);
  });

  test('returns 409 when block overlaps an open scheduled visit for that technician', async () => {
    const overlapDate = `${NEXT_YEAR}-02-10`;
    await db('scheduled_services').insert({
      id: randomUUID(),
      customer_id: customerId,
      technician_id: techId,
      scheduled_date: overlapDate,
      window_start: '13:30:00',
      estimated_duration_minutes: 60,
      service_type: 'General Pest Control',
      status: 'confirmed',
    });

    await expect(service.createBlock({
      technicianId: techId,
      date: overlapDate,
      startTime: '14:00',
      endTime: '14:30',
      title: 'Overlapping Meeting',
      reminderMinutesBefore: 15,
      actorId: adminId,
    }, db)).rejects.toMatchObject({
      status: 409,
      code: 'OVERLAPS_SCHEDULED_VISITS',
      conflictCount: 1,
    });
  });

  test('two concurrent claimDueBlocks calls claim a due reminder only once', async () => {
    const [row] = await db('tech_schedule_blocks').insert({
      technician_id: techId,
      date: '2099-06-15',
      start_time: '14:00:00',
      end_time: '14:30:00',
      block_type: 'blocked',
      title: 'Race Test Block',
      reminder_minutes_before: 15,
      reminder_at: new Date(Date.now() - 60_000),
    }).returning('*');

    const [first, second] = await Promise.all([
      service.claimDueBlocks(db),
      service.claimDueBlocks(db),
    ]);
    const claimedIds = [...first, ...second].map((r) => r.id).filter((id) => id === row.id);
    expect(claimedIds).toHaveLength(1);
  });

  test('does not claim a block whose start time has already passed', async () => {
    const [past] = await db('tech_schedule_blocks').insert({
      technician_id: techId,
      date: '2020-01-15',
      start_time: '14:00:00',
      end_time: '14:30:00',
      block_type: 'blocked',
      title: 'Already Started',
      reminder_minutes_before: 15,
      reminder_at: new Date('2020-01-15T18:45:00Z'),
    }).returning('*');

    const claimed = await service.claimDueBlocks(db);
    expect(claimed.map((r) => r.id)).not.toContain(past.id);
  });

  test('claims at-start (0 min) reminders right after start time while block is still active', async () => {
    // Derive start (2 min ago) and end (30 min ahead) from Postgres ET clock so the
    // ordinary future-start predicate is FALSE and only the 0-min grace window matches.
    const { rows: [win] } = await db.raw(`
      SELECT
        to_char((NOW() AT TIME ZONE 'America/New_York') - interval '2 minutes', 'YYYY-MM-DD') AS d,
        to_char((NOW() AT TIME ZONE 'America/New_York') - interval '2 minutes', 'HH24:MI:SS') AS st,
        to_char((NOW() AT TIME ZONE 'America/New_York') + interval '30 minutes', 'HH24:MI:SS') AS en
    `);
    // Guard midnight wraparound in Eastern time (only runs cleanly when start < end on same day).
    if (win.st >= win.en) return;
    const [atStart] = await db('tech_schedule_blocks').insert({
      technician_id: techId,
      date: win.d,
      start_time: win.st,
      end_time: win.en,
      block_type: 'blocked',
      title: 'At Start Reminder',
      reminder_minutes_before: 0,
      reminder_at: db.raw("NOW() - interval '2 minutes'"),
    }).returning('*');

    const claimed = await service.claimDueBlocks(db);
    expect(claimed.map((r) => r.id)).toContain(atStart.id);
  });

  test('deleteBlock refuses non-feature rows where title is NULL', async () => {
    const [other] = await db('tech_schedule_blocks').insert({
      technician_id: techId,
      date: `${NEXT_YEAR}-03-01`,
      start_time: '12:00:00',
      end_time: '13:00:00',
      block_type: 'lunch',
      title: null,
    }).returning('*');

    await expect(service.deleteBlock(other.id, adminId, db)).rejects.toMatchObject({ status: 404 });
    const stillThere = await db('tech_schedule_blocks').where({ id: other.id }).first();
    expect(stillThere).toBeTruthy();
  });

  test('delivers role-appropriate bell and phone push, skipping inactive staff', async () => {
    const pushCalls = [];
    const adminBells = [];
    const deps = {
      db,
      PushService: { sendToAdminUser: async (id, payload) => pushCalls.push({ id, payload }) },
      AdminAlert: {
        raiseAdminAlert: async (cat, spec, opts) => adminBells.push({ cat, spec, opts }),
        breaksAlertRules: () => false,
        cutAtWord: (s) => s,
      },
    };

    const [adminBlock] = await db('tech_schedule_blocks').insert({
      technician_id: adminId,
      date: '2099-06-15',
      start_time: '14:00:00',
      end_time: '14:30:00',
      block_type: 'blocked',
      title: 'CareerSource OJT',
      notes: 'Call Janella',
      reminder_minutes_before: 15,
      reminder_at: new Date(Date.now() - 60_000),
    }).returning('*');

    const [techBlock] = await db('tech_schedule_blocks').insert({
      technician_id: techId,
      date: '2099-06-15',
      start_time: '15:00:00',
      end_time: '15:30:00',
      block_type: 'blocked',
      title: 'Truck Safety Check',
      reminder_minutes_before: 15,
      reminder_at: new Date(Date.now() - 60_000),
    }).returning('*');

    await db('tech_schedule_blocks').insert({
      technician_id: inactiveTechId,
      date: '2099-06-15',
      start_time: '16:00:00',
      end_time: '16:30:00',
      block_type: 'blocked',
      title: 'Should Skip',
      reminder_minutes_before: 15,
      reminder_at: new Date(Date.now() - 60_000),
    });

    const summary = await service.processDueScheduleBlockReminders(deps);
    expect(summary.delivered).toBe(2);

    // Admin received admin bell + push (no tech_notifications row)
    expect(adminBells).toHaveLength(1);
    expect(adminBells[0].spec.action).toBe('CareerSource OJT at 2:00 PM');
    expect(adminBells[0].opts.dedupeKey).toBe(`schedule-block-reminder:${adminBlock.id}`);

    // Tech received tech_notifications row + push
    const techCards = await db('tech_notifications').where({ technician_id: techId, type: 'schedule_block_reminder' });
    expect(techCards).toHaveLength(1);
    expect(techCards[0].payload.headline).toBe('Truck Safety Check at 3:00 PM');

    // Push sent to admin and active tech only (never inactive tech)
    expect(pushCalls.map((c) => c.id).sort()).toEqual([adminId, techId].sort());
    expect(pushCalls.find((c) => c.id === techId).payload.tag).toBe(`schedule-block-reminder:${techBlock.id}`);
  });

  test('tech-role token receives 403 on GET, POST, and DELETE /api/admin/schedule/blocks', async () => {
    const techToken = signToken(techId, 'technician');
    const headers = { Authorization: `Bearer ${techToken}`, 'Content-Type': 'application/json' };
    const getRes = await fetch(`${baseUrl}/api/admin/schedule/blocks`, { headers });
    expect(getRes.status).toBe(403);

    const postRes = await fetch(`${baseUrl}/api/admin/schedule/blocks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ technician_id: techId, date: `${NEXT_YEAR}-04-01`, start_time: '10:00', end_time: '10:30', title: 'Blocked' }),
    });
    expect(postRes.status).toBe(403);

    const delRes = await fetch(`${baseUrl}/api/admin/schedule/blocks/${randomUUID()}`, {
      method: 'DELETE',
      headers,
    });
    expect(delRes.status).toBe(403);
  });

  test('upsertLeadCallbackReminderBlock is non-blocking, idempotent, skips visit 409 and claimDueBlocks, and deletes cleanly', async () => {
    const { loadDayBlocks } = require('../services/scheduling/day-blocks');
    const date = `${NEXT_YEAR}-02-12`;
    const requestId = randomUUID();

    // Existing 8:00–9:00 AM visit on the admin must NOT block creating the 8:00–8:15 AM callback reminder.
    await db('scheduled_services').insert({
      id: randomUUID(),
      customer_id: customerId,
      technician_id: adminId,
      scheduled_date: date,
      window_start: '08:00:00',
      window_end: '09:00:00',
      estimated_duration_minutes: 60,
      service_type: 'General Pest Control',
      status: 'confirmed',
    });

    const prevAdamEnv = process.env.ADAM_TECHNICIAN_ID;
    process.env.ADAM_TECHNICIAN_ID = adminId;
    try {
      // 8:00 AM EST = 13:00Z
      const first = await service.upsertLeadCallbackReminderBlock({
        requestId,
        customerName: 'Pat Sample',
        phone: '+19415550100',
        scheduledFor: new Date(`${date}T13:00:00Z`),
      }, db);
      expect(first).toMatchObject({
        technician_id: adminId,
        date,
        start_time: '08:00:00',
        end_time: '08:15:00',
        block_type: 'reminder',
        source: 'lead_callback',
        source_id: requestId,
        reminder_minutes_before: null,
        reminder_at: null,
      });

      // Second upsert with same requestId updates the same row (partial unique index).
      const second = await service.upsertLeadCallbackReminderBlock({
        requestId,
        customerName: 'Pat Sample',
        phone: '+19415550100',
        scheduledFor: new Date(`${date}T13:15:00Z`),
      }, db);
      expect(second.id).toBe(first.id);
      expect(second.start_time).toBe('08:15:00');
      expect(second.end_time).toBe('08:30:00');

      const listed = await service.listBlocks({ from: date, to: date, technicianId: adminId }, db);
      expect(listed).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: first.id, block_type: 'reminder', source: 'lead_callback', source_id: requestId }),
      ]));

      // Reminder-only callback row must NOT enter loadDayBlocks capacity blocks, while a hard block still does.
      await db('tech_schedule_blocks').insert({
        technician_id: adminId,
        date,
        start_time: '14:00:00',
        end_time: '14:30:00',
        block_type: 'blocked',
        title: 'Hard Block',
      });
      const dayBlocks = await loadDayBlocks(db, {
        date,
        technicianId: adminId,
        includeScheduleBlocks: true,
        includeReminders: false,
      });
      expect(dayBlocks.map((b) => b.title)).toEqual(['Hard Block']);

      // claimDueBlocks never claims callback rows because reminder_at is NULL.
      const claimed = await service.claimDueBlocks(db);
      expect(claimed.map((r) => r.id)).not.toContain(first.id);

      const deletedCount = await service.deleteLeadCallbackReminderBlocks([requestId], db);
      expect(deletedCount).toBe(1);
      expect(await db('tech_schedule_blocks').where({ id: first.id }).first()).toBeUndefined();
    } finally {
      if (prevAdamEnv === undefined) delete process.env.ADAM_TECHNICIAN_ID;
      else process.env.ADAM_TECHNICIAN_ID = prevAdamEnv;
    }
  });
});
