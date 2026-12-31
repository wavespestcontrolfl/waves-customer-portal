// These are the alerts as a technician gets them; tech-alerts-off*.test.js covers the switch off.
process.env.GATE_TECH_ALERTS = 'true';

const {
  LEAD_CALLBACK_SOURCE,
  LEAD_CALLBACK_BLOCK_TYPE,
  ScheduleBlockError,
  createBlock,
  deleteBlock,
  resolveAdamTechnicianId,
  upsertLeadCallbackReminderBlock,
  deleteLeadCallbackReminderBlocks,
  deliverBlockReminder,
  processDueScheduleBlockReminders,
  formatTime12,
} = require('../services/schedule-block-reminders');

jest.mock('../services/audit-log', () => ({
  recordAuditEvent: jest.fn(async () => null),
}));

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const TECH_ID = '22222222-2222-4222-8222-222222222222';
const BLOCK_ID = '33333333-3333-4333-8333-333333333333';
const NEXT_YEAR = new Date().getUTCFullYear() + 1;

function makeMockDb({ tech, visits = [], insertedRow = null, deletedRow = null, claimedRows = [] }) {
  const techNotifs = [];
  const blockUpdates = [];
  const fn = (table) => {
    if (table === 'technicians') {
      return {
        where: () => ({ first: async () => tech }),
      };
    }
    if (table === 'scheduled_services') {
      const chain = {
        where: () => chain,
        whereNotIn: () => chain,
        select: async () => visits,
      };
      return chain;
    }
    if (table === 'tech_schedule_blocks') {
      return {
        insert: (row) => ({
          returning: async () => [insertedRow || { id: BLOCK_ID, ...row }],
        }),
        where: (cond) => ({
          update: async (patch) => { blockUpdates.push({ cond, patch }); return 1; },
          whereNotNull: () => ({
            del: () => ({
              returning: async () => (deletedRow ? [deletedRow] : []),
            }),
          }),
        }),
      };
    }
    if (table === 'tech_notifications') {
      return {
        insert: async (row) => { techNotifs.push(row); return [row]; },
      };
    }
    throw new Error(`Unexpected table ${table}`);
  };
  fn.raw = (sql, bindings) => ({ sql, bindings, rows: claimedRows });
  fn._techNotifs = techNotifs;
  fn._blockUpdates = blockUpdates;
  return fn;
}

describe('schedule-block-reminders unit guards', () => {
  test('formatTime12 formats 24h times into 12h AM/PM', () => {
    expect(formatTime12('14:00:00')).toBe('2:00 PM');
    expect(formatTime12('09:15')).toBe('9:15 AM');
    expect(formatTime12('00:30')).toBe('12:30 AM');
    expect(formatTime12('12:00')).toBe('12:00 PM');
  });

  test('createBlock rejects impossible dates, past dates, invalid times, and long titles', async () => {
    const db = makeMockDb({ tech: { id: ADMIN_ID, name: 'Adam', role: 'admin' } });
    await expect(createBlock({ technicianId: ADMIN_ID, date: `${NEXT_YEAR}-02-30`, startTime: '14:00', endTime: '14:30', title: 'Bad date' }, db))
      .rejects.toMatchObject({ status: 400 });
    await expect(createBlock({ technicianId: ADMIN_ID, date: '2020-01-01', startTime: '14:00', endTime: '14:30', title: 'Past' }, db))
      .rejects.toMatchObject({ status: 400 });
    await expect(createBlock({ technicianId: ADMIN_ID, date: `${NEXT_YEAR}-03-01`, startTime: '15:00', endTime: '14:30', title: 'Backwards' }, db))
      .rejects.toMatchObject({ status: 400 });
    await expect(createBlock({ technicianId: ADMIN_ID, date: `${NEXT_YEAR}-03-01`, startTime: '14:00', endTime: '14:30', title: 'x'.repeat(81) }, db))
      .rejects.toMatchObject({ status: 400 });
  });

  test('createBlock truncates notes to 255 characters to match DB column', async () => {
    const db = makeMockDb({ tech: { id: ADMIN_ID, name: 'Adam', role: 'admin' } });
    const created = await createBlock({
      technicianId: ADMIN_ID,
      date: `${NEXT_YEAR}-03-01`,
      startTime: '14:00',
      endTime: '14:30',
      title: 'Long Notes Test',
      notes: 'n'.repeat(280),
      reminderMinutesBefore: 15,
      actorId: ADMIN_ID,
    }, db);
    expect(created.notes).toHaveLength(255);
  });

  test('createBlock returns 409 when overlapping an open scheduled visit', async () => {
    const db = makeMockDb({
      tech: { id: TECH_ID, name: 'Matt', role: 'technician' },
      visits: [{ id: 'v1', window_start: '13:30:00', estimated_duration_minutes: 60 }],
    });

    await expect(createBlock({
      technicianId: TECH_ID,
      date: `${NEXT_YEAR}-03-01`,
      startTime: '14:00',
      endTime: '14:30',
      title: 'Meeting',
      reminderMinutesBefore: 15,
      actorId: ADMIN_ID,
    }, db)).rejects.toMatchObject({
      status: 409,
      code: 'OVERLAPS_SCHEDULED_VISITS',
      conflictCount: 1,
    });
  });

  test('createBlock detects overlaps across explicit window_end and combined v2 appointments', async () => {
    const mix = { version: 2, allocatedServiceIds: ['v1', 'v2', 'v3'] };
    const date = `${NEXT_YEAR}-03-02`;
    const db = makeMockDb({
      tech: { id: TECH_ID, name: 'Matt', role: 'technician' },
      visits: [
        { id: 'v1', customer_id: 'c1', technician_id: TECH_ID, scheduled_date: date, window_start: '09:00:00', window_end: null, estimated_duration_minutes: 60, reservation_service_mix: mix },
        { id: 'v2', customer_id: 'c1', technician_id: TECH_ID, scheduled_date: date, window_start: '09:00:00', window_end: null, estimated_duration_minutes: 60, reservation_service_mix: mix },
        { id: 'v3', customer_id: 'c1', technician_id: TECH_ID, scheduled_date: date, window_start: '09:00:00', window_end: null, estimated_duration_minutes: 60, reservation_service_mix: mix },
      ],
    });

    await expect(createBlock({
      technicianId: TECH_ID,
      date,
      startTime: '10:30',
      endTime: '11:00',
      title: 'Mid-combo block',
      reminderMinutesBefore: 15,
      actorId: ADMIN_ID,
    }, db)).rejects.toMatchObject({ status: 409, code: 'OVERLAPS_SCHEDULED_VISITS' });
  });

  test('deleteBlock returns 404 when row has null title or does not exist', async () => {
    const db = makeMockDb({ tech: null, deletedRow: null });
    await expect(deleteBlock(BLOCK_ID, ADMIN_ID, db)).rejects.toBeInstanceOf(ScheduleBlockError);
    await expect(deleteBlock(BLOCK_ID, ADMIN_ID, db)).rejects.toMatchObject({ status: 404 });
  });

  test('deliverBlockReminder routes admin to admin bell + push and tech to tech_notifications + push', async () => {
    const ADMIN_BELL = '00000000-0000-4000-8000-0000000000b1';
    const pushes = [];
    const bells = [];
    const PushService = { sendToAdminUser: async (id, payload) => pushes.push({ id, payload }) };
    const AdminAlert = {
      raiseAdminAlert: async (cat, spec, opts) => { bells.push({ cat, spec, opts }); return { id: ADMIN_BELL }; },
      breaksAlertRules: () => false,
      cutAtWord: (s) => s,
    };

    const adminDb = makeMockDb({ tech: { id: ADMIN_ID, name: 'Adam', role: 'admin' } });
    await deliverBlockReminder({
      id: BLOCK_ID,
      technician_id: ADMIN_ID,
      date: '2026-12-15',
      start_time: '14:00:00',
      end_time: '14:30:00',
      title: 'CareerSource OJT',
      notes: 'Call Janella',
      reminder_at: '2026-12-15T18:45:00Z',
    }, { db: adminDb, PushService, AdminAlert });

    expect(bells).toHaveLength(1);
    expect(bells[0].spec.action).toBe('CareerSource OJT at 2:00 PM');
    expect(adminDb._techNotifs).toHaveLength(0);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].payload.tag).toBe(`schedule-block-reminder:${BLOCK_ID}:${ADMIN_ID}:${Date.parse('2026-12-15T18:45:00Z')}`);
    // Each push names the row its person clears.
    expect(pushes[0].payload.alertRef).toEqual({ source: 'bell', ids: [ADMIN_BELL] });

    const techDb = makeMockDb({ tech: { id: TECH_ID, name: 'Matt', role: 'technician' } });
    await deliverBlockReminder({
      id: BLOCK_ID,
      technician_id: TECH_ID,
      date: '2026-12-15',
      start_time: '15:00:00',
      end_time: '15:30:00',
      title: 'Safety Check',
      notes: null,
    }, { db: techDb, PushService, AdminAlert });

    expect(techDb._techNotifs).toHaveLength(1);
    expect(techDb._techNotifs[0].type).toBe('schedule_block_reminder');
    expect(techDb._techNotifs[0].payload.headline).toBe('Safety Check at 3:00 PM');
    expect(pushes).toHaveLength(2);
    expect(pushes[1].payload.alertRef).toEqual({ source: 'card', ids: [techDb._techNotifs[0].id] });
  });

  test('processDueScheduleBlockReminders skips inactive staff cleanly', async () => {
    const pushes = [];
    const db = makeMockDb({
      tech: null,
      claimedRows: [{ id: BLOCK_ID, technician_id: TECH_ID, date: '2026-12-15', start_time: '14:00:00', end_time: '14:30:00', title: 'Skip Me' }],
    });
    const res = await processDueScheduleBlockReminders({
      db,
      PushService: { sendToAdminUser: async () => pushes.push(1) },
      AdminAlert: { raiseAdminAlert: async () => {}, breaksAlertRules: () => false, cutAtWord: (s) => s },
    });
    expect(res).toEqual({ claimed: 1, delivered: 0, errors: 0 });
    expect(pushes).toHaveLength(0);
  });

  test('processDueScheduleBlockReminders clears reminder_sent_at when delivery throws so next tick retries', async () => {
    const db = makeMockDb({
      tech: { id: ADMIN_ID, name: 'Adam', role: 'admin' },
      claimedRows: [{ id: BLOCK_ID, technician_id: ADMIN_ID, date: '2026-12-15', start_time: '14:00:00', end_time: '14:30:00', title: 'Retry Me' }],
    });
    const res = await processDueScheduleBlockReminders({
      db,
      PushService: { sendToAdminUser: async () => {} },
      AdminAlert: { raiseAdminAlert: async () => { throw new Error('db blip'); }, breaksAlertRules: () => false, cutAtWord: (s) => s },
    });
    expect(res).toEqual({ claimed: 1, delivered: 0, errors: 1 });
    expect(db._blockUpdates).toEqual([{ cond: { id: BLOCK_ID }, patch: { reminder_sent_at: null } }]);
  });

  test('resolveAdamTechnicianId prefers ADAM_TECHNICIAN_ID, then active Adam admin, then first active admin', async () => {
    const OTHER_ADMIN = '44444444-4444-4444-8444-444444444444';
    const makeTechConn = (admins) => (table) => {
      if (table !== 'technicians') throw new Error(`Unexpected table ${table}`);
      let filter = {};
      const chain = {
        where: (cond) => { filter = { ...filter, ...cond }; return chain; },
        orderBy: () => chain,
        first: async () => admins.find((a) => a.id === filter.id && a.active !== false) || null,
        select: async () => admins.filter((a) => a.active !== false && (!filter.role || a.role === filter.role)),
      };
      return chain;
    };

    const prev = process.env.ADAM_TECHNICIAN_ID;
    try {
      delete process.env.ADAM_TECHNICIAN_ID;
      const connWithAdam = makeTechConn([
        { id: OTHER_ADMIN, name: 'Office Admin', role: 'admin', active: true },
        { id: ADMIN_ID, name: 'Adam', role: 'admin', active: true },
      ]);
      await expect(resolveAdamTechnicianId(connWithAdam)).resolves.toBe(ADMIN_ID);

      const connNoAdam = makeTechConn([
        { id: OTHER_ADMIN, name: 'Office Admin', role: 'admin', active: true },
      ]);
      await expect(resolveAdamTechnicianId(connNoAdam)).resolves.toBe(OTHER_ADMIN);

      process.env.ADAM_TECHNICIAN_ID = OTHER_ADMIN;
      await expect(resolveAdamTechnicianId(connWithAdam)).resolves.toBe(OTHER_ADMIN);
    } finally {
      if (prev === undefined) delete process.env.ADAM_TECHNICIAN_ID;
      else process.env.ADAM_TECHNICIAN_ID = prev;
    }
  });

  test('upsertLeadCallbackReminderBlock writes a non-blocking 15-min ET reminder block with null reminder_at', async () => {
    const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
    const rawCalls = [];
    const conn = (table) => {
      if (table === 'technicians') {
        const chain = {
          where: () => chain,
          orderBy: () => chain,
          select: async () => [{ id: ADMIN_ID, name: 'Adam', role: 'admin' }],
        };
        return chain;
      }
      throw new Error(`Unexpected table ${table}`);
    };
    conn.raw = async (sql, bindings) => {
      rawCalls.push({ sql, bindings });
      return {
        rows: [{
          id: BLOCK_ID,
          technician_id: bindings[0],
          date: bindings[1],
          start_time: bindings[2],
          end_time: bindings[3],
          block_type: bindings[4],
          title: bindings[5],
          notes: bindings[6],
          reminder_minutes_before: null,
          reminder_at: null,
          source: bindings[7],
          source_id: bindings[8],
        }],
      };
    };

    const prev = process.env.ADAM_TECHNICIAN_ID;
    delete process.env.ADAM_TECHNICIAN_ID;
    try {
      // 2026-12-21 08:00 AM EST = 13:00Z
      const winter = await upsertLeadCallbackReminderBlock({
        requestId: REQUEST_ID,
        customerName: 'Pat Sample',
        phone: '+19415550100',
        scheduledFor: new Date('2026-12-21T13:00:00Z'),
      }, conn);
      expect(winter).toMatchObject({
        technician_id: ADMIN_ID,
        date: '2026-12-21',
        start_time: '08:00:00',
        end_time: '08:15:00',
        block_type: LEAD_CALLBACK_BLOCK_TYPE,
        title: 'Callback: Pat Sample',
        notes: 'Booked lead callback · (941) 555-0100 · Auto-rings at 8:00 AM',
        reminder_minutes_before: null,
        reminder_at: null,
        source: LEAD_CALLBACK_SOURCE,
        source_id: REQUEST_ID,
      });

      // 2026-07-15 10:00 AM EDT = 14:00Z
      const summer = await upsertLeadCallbackReminderBlock({
        requestId: REQUEST_ID,
        customerName: 'Pat Sample',
        phone: '+19415550100',
        scheduledFor: new Date('2026-07-15T14:00:00Z'),
      }, conn);
      expect(summer).toMatchObject({
        date: '2026-07-15',
        start_time: '10:00:00',
        end_time: '10:15:00',
      });
      expect(rawCalls).toHaveLength(2);
      expect(rawCalls[0].sql).toMatch(/ON CONFLICT \(source, source_id\)/);
    } finally {
      if (prev === undefined) delete process.env.ADAM_TECHNICIAN_ID;
      else process.env.ADAM_TECHNICIAN_ID = prev;
    }
  });

  test('deleteLeadCallbackReminderBlocks deletes only lead_callback rows for valid UUIDs', async () => {
    const REQUEST_ID = '55555555-5555-4555-8555-555555555555';
    const seen = [];
    const conn = (table) => ({
      where: (cond) => ({
        whereIn: (col, ids) => ({
          del: async () => { seen.push({ table, cond, col, ids }); return ids.length; },
        }),
      }),
    });

    await expect(deleteLeadCallbackReminderBlocks(['not-a-uuid', null], conn)).resolves.toBe(0);
    expect(seen).toHaveLength(0);

    await expect(deleteLeadCallbackReminderBlocks([REQUEST_ID, REQUEST_ID, 'bad'], conn)).resolves.toBe(1);
    expect(seen).toEqual([{
      table: 'tech_schedule_blocks',
      cond: { source: LEAD_CALLBACK_SOURCE },
      col: 'source_id',
      ids: [REQUEST_ID],
    }]);
  });
});
