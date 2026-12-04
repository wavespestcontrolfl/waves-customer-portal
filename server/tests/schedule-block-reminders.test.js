const {
  ScheduleBlockError,
  createBlock,
  deleteBlock,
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
    const pushes = [];
    const bells = [];
    const PushService = { sendToAdminUser: async (id, payload) => pushes.push({ id, payload }) };
    const AdminAlert = {
      raiseAdminAlert: async (cat, spec, opts) => bells.push({ cat, spec, opts }),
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
    }, { db: adminDb, PushService, AdminAlert });

    expect(bells).toHaveLength(1);
    expect(bells[0].spec.action).toBe('CareerSource OJT at 2:00 PM');
    expect(adminDb._techNotifs).toHaveLength(0);
    expect(pushes).toHaveLength(1);
    expect(pushes[0].payload.tag).toBe(`schedule-block-reminder:${BLOCK_ID}`);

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
});
