'use strict';

const mockRaises = [];
const mockCloses = [];

function createChain(rowsRef, tableState) {
  const state = {
    table: tableState.name,
    whereCalls: [],
    whereInCalls: [],
    whereNotCalls: [],
    inserted: null,
    updated: null,
    firstOnly: false,
  };
  const chain = {
    leftJoin() { return chain; },
    select() { return chain; },
    where(...args) {
      if (typeof args[0] === 'function') {
        args[0](chain);
      } else {
        state.whereCalls.push(args);
      }
      return chain;
    },
    whereIn(...args) { state.whereInCalls.push(args); return chain; },
    whereNot(...args) { state.whereNotCalls.push(args); return chain; },
    orWhere(...args) {
      if (typeof args[0] === 'function') {
        args[0](chain);
      } else {
        state.whereCalls.push(args);
      }
      return chain;
    },
    orderBy() { return chain; },
    orderByRaw() { return chain; },
    insert(payload) { state.inserted = payload; return chain; },
    update(payload) { state.updated = payload; return chain; },
    returning() { return chain; },
    first() {
      state.firstOnly = true;
      return Promise.resolve(tableState.resolve(state));
    },
    then(onFulfilled, onRejected) {
      return Promise.resolve(tableState.resolve(state)).then(onFulfilled, onRejected);
    },
  };
  return chain;
}

const UUID_1 = '11111111-1111-4111-8111-111111111111';
const UUID_2 = '22222222-2222-4222-8222-222222222222';
const UUID_3 = '33333333-3333-4333-8333-333333333333';
const REM_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

let dbState;

function resetDbState() {
  mockRaises.length = 0;
  mockCloses.length = 0;
  dbState = {
    technicians: [
      { id: UUID_1, name: 'Chris Owner', role: 'admin', active: true },
      { id: UUID_2, name: 'Dylan Tech', role: 'technician', active: true },
      { id: UUID_3, name: 'Sam Field', role: 'technician', active: true },
    ],
    reminders: [],
    lastQuery: null,
  };
}

const mockDb = jest.fn((tableRaw) => {
  const name = String(tableRaw).split(' as ')[0].trim();
  return createChain(dbState, {
    name,
    resolve(state) {
      dbState.lastQuery = state;
      if (name === 'technicians') {
        let rows = dbState.technicians.filter((t) => {
          const cond = Object.assign({}, ...state.whereCalls.filter((a) => typeof a[0] === 'object').map((a) => a[0]));
          if (cond.id && t.id !== cond.id) return false;
          if (cond.active !== undefined && t.active !== cond.active) return false;
          return true;
        });
        return state.firstOnly ? (rows[0] || null) : rows;
      }
      if (name === 'calendar_reminders') {
        if (state.inserted) {
          const created = {
            id: REM_1,
            completed_at: null,
            ...state.inserted,
          };
          dbState.reminders.push(created);
          return [created];
        }
        if (state.updated) {
          const cond = Object.assign({}, ...state.whereCalls.filter((a) => typeof a[0] === 'object').map((a) => a[0]));
          const target = dbState.reminders.find((r) => {
            const match = Object.entries(cond).every(([k, v]) => (
              k === 'id' ? String(r[k]).toLowerCase() === String(v).toLowerCase() : r[k] === v
            ));
            if (!match) return false;
            return state.whereInCalls.every(([col, vals]) => vals.includes(r[col]));
          });
          if (!target) return [];
          Object.assign(target, state.updated);
          return [target];
        }
        const idEq = state.whereCalls.find((a) => a[0] === 'cr.id' || (typeof a[0] === 'object' && a[0].id));
        if (idEq) {
          const idVal = String(typeof idEq[0] === 'object' ? idEq[0].id : idEq[1]).toLowerCase();
          const found = dbState.reminders.find((r) => String(r.id).toLowerCase() === idVal) || null;
          if (!found) return state.firstOnly ? null : [];
          const enriched = enrichRow(found);
          return state.firstOnly ? enriched : [enriched];
        }
        const enrichedAll = dbState.reminders.map(enrichRow);
        return state.firstOnly ? (enrichedAll[0] || null) : enrichedAll;
      }
      return [];
    },
  });
});

mockDb.transaction = jest.fn(async (fn) => {
  const snapshot = structuredClone(dbState.reminders);
  try {
    return await fn(mockDb);
  } catch (err) {
    dbState.reminders = snapshot;
    throw err;
  }
});

function enrichRow(row) {
  const assignee = dbState.technicians.find((t) => t.id === row.assigned_to_id);
  const creator = dbState.technicians.find((t) => t.id === row.created_by_id);
  return {
    ...row,
    assigned_to_name: assignee?.name || '',
    created_by_name: creator?.name || '',
  };
}

jest.mock('../models/db', () => mockDb);

jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

jest.mock('../services/admin-alert-compose', () => {
  const actual = jest.requireActual('../services/admin-alert-compose');
  return {
    ...actual,
    raiseAdminAlert: jest.fn(async (category, spec, opts) => {
      // Prove spec passes real docs/admin-notifications.md rules.
      const composed = actual.composeAdminAlert(spec);
      mockRaises.push({ category, spec, opts, composed });
      return { id: 'notif-1', ...composed };
    }),
  };
});

jest.mock('../services/admin-alert-episodes', () => ({
  closeAdminAlertKeys: jest.fn(async (_conn, keys, reason, opts) => {
    mockCloses.push({ keys, reason, opts });
    return 1;
  }),
}));

const service = require('../services/calendar-reminders');
const router = require('../routes/admin-calendar-reminders');

describe('calendar-reminders service', () => {
  beforeEach(() => {
    resetDbState();
  });

  test('listTeammates hides last names from technicians but shows full names to admins', async () => {
    const techView = await service.listTeammates({ isAdmin: false });
    expect(techView).toEqual([
      { id: UUID_1, name: 'Chris', role: 'admin' },
      { id: UUID_2, name: 'Dylan', role: 'technician' },
      { id: UUID_3, name: 'Sam', role: 'technician' },
    ]);

    const adminView = await service.listTeammates({ isAdmin: true });
    expect(adminView[0].name).toBe('Chris Owner');
  });

  test('tech self-reminder saves directly as active without ringing admin bell', async () => {
    const created = await service.createReminder({
      input: {
        kind: 'drive_by',
        title: 'Check wasp nest on soffit',
        reminderDate: '2026-12-03',
        reminderTime: '14:30',
        address: '123 Palm Ave, Sarasota, FL',
        assignedToId: UUID_2,
      },
      actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
    });

    expect(created.status).toBe('active');
    expect(created.kind).toBe('drive_by');
    expect(created.address).toBe('123 Palm Ave, Sarasota, FL');
    expect(created.assignedToName).toBe('Dylan');
    expect(mockRaises).toHaveLength(0);
  });

  test('tech reminder for teammate saves pending_approval and raises valid admin bell', async () => {
    const created = await service.createReminder({
      input: {
        kind: 'reminder',
        title: 'Drop off termite bait refill',
        reminderDate: '2026-12-04',
        assignedToId: UUID_3,
      },
      actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
    });

    expect(created.status).toBe('pending_approval');
    expect(mockRaises).toHaveLength(1);
    expect(mockRaises[0].category).toBe('schedule');
    expect(mockRaises[0].opts.dedupeKey).toBe(`calendar-reminder:approval:${REM_1}`);
    expect(mockRaises[0].composed.headline).toBe('Schedule — Approve Dylan reminder for Sam');
    expect(mockRaises[0].composed.link).toBe('/admin/dispatch?tab=schedule&date=2026-12-04');
    expect(mockRaises[0].composed.why).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  });

  test('admin reminder for teammate skips approval queue and activates immediately', async () => {
    const created = await service.createReminder({
      input: {
        kind: 'reminder',
        title: 'Call HOA office',
        reminderDate: '2026-12-03',
        assignedToId: UUID_3,
      },
      actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
    });

    expect(created.status).toBe('active');
    expect(mockRaises).toHaveLength(0);
  });

  test('admin can approve pending request and clear standing bell', async () => {
    dbState.reminders.push({
      id: REM_1,
      kind: 'drive_by',
      title: 'Drive by oak yard',
      reminder_date: '2026-12-03',
      assigned_to_id: UUID_3,
      created_by_id: UUID_2,
      status: 'pending_approval',
      created_at: new Date(),
    });

    const approved = await service.approveReminder({
      reminderId: REM_1,
      decision: 'approve',
      actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
    });

    expect(approved.status).toBe('active');
    expect(mockCloses).toEqual([
      {
        keys: [`calendar-reminder:approval:${REM_1}`],
        reason: 'reminder_reviewed',
        opts: { resolution: 'Cleared: reminder request approved' },
      },
    ]);

    await expect(
      service.approveReminder({
        reminderId: REM_1,
        decision: 'decline',
        actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
      })
    ).rejects.toMatchObject({ status: 409, code: 'ALREADY_REVIEWED' });
  });

  test('non-admin cannot approve or mutate another tech reminder', async () => {
    dbState.reminders.push({
      id: REM_1,
      kind: 'reminder',
      title: 'Sam item',
      reminder_date: '2026-12-03',
      assigned_to_id: UUID_3,
      created_by_id: UUID_1,
      status: 'active',
      created_at: new Date(),
    });

    await expect(
      service.approveReminder({
        reminderId: REM_1,
        decision: 'approve',
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      service.updateReminder({
        reminderId: REM_1,
        patch: { status: 'completed' },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 403 });
  });

  test('creator can withdraw own pending teammate request and close bell', async () => {
    dbState.reminders.push({
      id: REM_1,
      kind: 'reminder',
      title: 'Pending request',
      reminder_date: '2026-12-03',
      assigned_to_id: UUID_3,
      created_by_id: UUID_2,
      status: 'pending_approval',
      created_at: new Date(),
    });

    const withdrawn = await service.updateReminder({
      reminderId: REM_1,
      patch: { status: 'dismissed' },
      actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
    });

    expect(withdrawn.status).toBe('dismissed');
    expect(mockCloses).toHaveLength(1);
  });

  test('rolls back pending reminder when approval bell fails or returns suppressed', async () => {
    const { raiseAdminAlert } = require('../services/admin-alert-compose');
    raiseAdminAlert.mockResolvedValueOnce({ id: null, suppressed: true });

    await expect(
      service.createReminder({
        input: {
          kind: 'reminder',
          title: 'Drop off ant bait',
          reminderDate: '2026-12-04',
          assignedToId: UUID_3,
        },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 503, code: 'ALERT_UNAVAILABLE' });

    expect(dbState.reminders).toHaveLength(0);
  });

  test('withdrawal fails cleanly with 409 if an admin approved concurrently before update', async () => {
    dbState.reminders.push({
      id: REM_1,
      kind: 'reminder',
      title: 'Concurrent request',
      reminder_date: '2026-12-03',
      assigned_to_id: UUID_3,
      created_by_id: UUID_2,
      status: 'pending_approval',
      created_at: new Date(),
    });

    const origFirst = dbState;
    const realImpl = mockDb.getMockImplementation();
    let flipOnUpdate = true;
    mockDb.mockImplementation((tableRaw) => {
      const chain = realImpl(tableRaw);
      const origUpdate = chain.update.bind(chain);
      chain.update = (payload) => {
        if (flipOnUpdate && String(tableRaw).includes('calendar_reminders')) {
          flipOnUpdate = false;
          origFirst.reminders[0].status = 'active';
        }
        return origUpdate(payload);
      };
      return chain;
    });

    await expect(
      service.updateReminder({
        reminderId: REM_1,
        patch: { status: 'dismissed' },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 409, code: 'CONCURRENT_UPDATE' });

    mockDb.mockImplementation(realImpl);
  });

  test('listReminders scopes tech visibility to own date items plus own pending requests', async () => {
    await service.listReminders({
      date: '2026-12-03',
      actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
    });

    const whereCalls = dbState.lastQuery.whereCalls;
    expect(whereCalls).toContainEqual(['cr.reminder_date', '2026-12-03']);
    expect(whereCalls).toContainEqual(['cr.assigned_to_id', UUID_2]);
    expect(whereCalls).toContainEqual(['cr.created_by_id', UUID_2]);
    expect(whereCalls).toContainEqual(['cr.status', 'pending_approval']);
    expect(dbState.lastQuery.whereInCalls).toContainEqual(['cr.status', ['active', 'completed']]);
  });

  test('tech cannot resurrect a dismissed reminder and invalid dates fail cleanly', async () => {
    dbState.reminders.push({
      id: REM_1,
      kind: 'reminder',
      title: 'Declined item',
      reminder_date: '2026-12-03',
      assigned_to_id: UUID_2,
      created_by_id: UUID_3,
      status: 'dismissed',
      created_at: new Date(),
    });

    await expect(
      service.updateReminder({
        reminderId: REM_1,
        patch: { status: 'active' },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 403 });

    await expect(
      service.createReminder({
        input: { kind: 'reminder', title: 'X', reminderDate: '2026-02-31', assignedToId: UUID_2 },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      service.listReminders({
        date: '2026-02-31',
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  test('normalizes uppercase UUIDs when closing bells, keeps date filter for admin active reads, and blocks admin PATCH on pending rows', async () => {
    dbState.reminders.push({
      id: REM_1,
      kind: 'reminder',
      title: 'Pending item',
      reminder_date: '2026-12-03',
      assigned_to_id: UUID_3,
      created_by_id: UUID_2,
      status: 'pending_approval',
      created_at: new Date(),
    });

    await expect(
      service.updateReminder({
        reminderId: REM_1,
        patch: { status: 'active' },
        actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
      })
    ).rejects.toMatchObject({ status: 409, code: 'USE_APPROVE_ENDPOINT' });

    await service.approveReminder({
      reminderId: REM_1.toUpperCase(),
      decision: 'approve',
      actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
    });
    expect(mockCloses[0].keys).toEqual([`calendar-reminder:approval:${REM_1}`]);

    await service.listReminders({
      date: '2026-12-03',
      status: 'active',
      actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
    });
    expect(dbState.lastQuery.whereCalls).toContainEqual(['cr.reminder_date', '2026-12-03']);
    expect(dbState.lastQuery.whereCalls).toContainEqual(['cr.status', 'active']);

    await service.listReminders({
      date: '2026-12-03',
      status: 'pending_approval',
      actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
    });
    expect(dbState.lastQuery.whereCalls).not.toContainEqual(['cr.reminder_date', '2026-12-03']);
    expect(dbState.lastQuery.whereCalls).toContainEqual(['cr.status', 'pending_approval']);
  });

  test('validates input fields strictly', async () => {
    await expect(
      service.createReminder({
        input: { kind: 'appointment', title: 'X', reminderDate: '2026-12-03', assignedToId: UUID_2 },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      service.createReminder({
        input: { kind: 'reminder', title: '   ', reminderDate: '2026-12-03', assignedToId: UUID_2 },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      service.createReminder({
        input: { kind: 'reminder', title: 'A'.repeat(161), reminderDate: '2026-12-03', assignedToId: UUID_2 },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 400, message: 'Title must be 160 characters or less.' });

    const selfUpper = await service.createReminder({
      input: {
        kind: 'reminder',
        title: 'Self uppercase UUID check',
        reminderDate: '2026-12-03',
        assignedToId: UUID_2.toUpperCase(),
      },
      actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
    });
    expect(selfUpper.status).toBe('active');
    expect(mockRaises).toHaveLength(0);
  });

  test('router enforces requireAdmin on /:id/approve', () => {
    const approveLayer = router.stack.find((l) => l.route?.path === '/:id/approve');
    expect(approveLayer).toBeTruthy();
    const middlewareNames = approveLayer.route.stack.map((s) => s.name);
    expect(middlewareNames).toContain('requireAdmin');
  });

  test('defaults durationMinutes to 30, validates 15..480 bounds, and supports full field edits via updateReminder', async () => {
    const created = await service.createReminder({
      input: {
        kind: 'drive_by',
        title: 'Manatee Tax Collector',
        reminderDate: '2026-12-15',
        reminderTime: '11:00',
        address: '904 301 Blvd W, Bradenton, FL 34205',
        assignedToId: UUID_1,
      },
      actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
    });
    expect(created.durationMinutes).toBe(30);

    await expect(
      service.createReminder({
        input: { kind: 'reminder', title: 'Too short', reminderDate: '2026-12-15', durationMinutes: 10, assignedToId: UUID_1 },
        actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
      })
    ).rejects.toMatchObject({ status: 400 });

    await expect(
      service.createReminder({
        input: { kind: 'reminder', title: 'Too long', reminderDate: '2026-12-15', durationMinutes: 500, assignedToId: UUID_1 },
        actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
      })
    ).rejects.toMatchObject({ status: 400 });

    // Seed existing coordinates, then change address -> coordinates clear for re-geocode
    dbState.reminders[0].lat = 27.4702;
    dbState.reminders[0].lng = -82.5694;
    dbState.reminders[0].geocode_attempted_at = new Date();

    const edited = await service.updateReminder({
      reminderId: REM_1,
      patch: {
        title: 'Tax Collector — DL Branch',
        durationMinutes: 45,
        reminderTime: '11:30',
        address: '600 301 Blvd W, Bradenton, FL 34205',
        assignedToId: UUID_2,
      },
      actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
    });
    expect(edited.title).toBe('Tax Collector — DL Branch');
    expect(edited.durationMinutes).toBe(45);
    expect(edited.reminderTime).toBe('11:30');
    expect(edited.assignedToId).toBe(UUID_2);
    expect(edited.lat).toBeNull();
    expect(edited.lng).toBeNull();
    expect(edited.geocodeAttemptedAt).toBeNull();

    // Tech can edit own reminder title/duration, but CANNOT reassign to another tech
    const techEdited = await service.updateReminder({
      reminderId: REM_1,
      patch: { durationMinutes: 60 },
      actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
    });
    expect(techEdited.durationMinutes).toBe(60);

    await expect(
      service.updateReminder({
        reminderId: REM_1,
        patch: { assignedToId: UUID_3 },
        actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
      })
    ).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN' });

    // Row lock + in-transaction serialization prevents post-commit admin reassignment leak
    const origTrx = mockDb.transaction.getMockImplementation();
    mockDb.transaction.mockImplementationOnce(async (fn) => {
      const out = await fn(mockDb);
      // Simulate admin reassigning + editing notes immediately after tech commit
      dbState.reminders[0].assigned_to_id = UUID_3;
      dbState.reminders[0].notes = 'Private admin note for Sam';
      return out;
    });
    const safeResult = await service.updateReminder({
      reminderId: REM_1,
      patch: { title: 'Dylan own update' },
      actor: { id: UUID_2, role: 'technician', name: 'Dylan Tech' },
    });
    expect(safeResult.title).toBe('Dylan own update');
    expect(safeResult.notes).not.toBe('Private admin note for Sam');
    expect(safeResult.assignedToId).toBe(UUID_2);
    mockDb.transaction.mockImplementation(origTrx);
  });

  test('guard: creating or updating a reminder NEVER touches customer comms, scheduled_services, or day-replan', async () => {
    const touchedTables = [];
    const origImpl = mockDb.getMockImplementation();
    mockDb.mockImplementation((tableRaw) => {
      touchedTables.push(String(tableRaw).split(' as ')[0].trim());
      return origImpl(tableRaw);
    });

    try {
      await service.createReminder({
        input: {
          kind: 'drive_by',
          title: 'Drop off check',
          reminderDate: '2026-12-15',
          reminderTime: '11:00',
          durationMinutes: 30,
          address: '904 301 Blvd W, Bradenton, FL 34205',
          assignedToId: UUID_1,
        },
        actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
      });
      await service.updateReminder({
        reminderId: REM_1,
        patch: { durationMinutes: 45, title: 'Updated check drop' },
        actor: { id: UUID_1, role: 'admin', name: 'Chris Owner' },
      });
    } finally {
      mockDb.mockImplementation(origImpl);
    }

    // Must ONLY touch technicians and calendar_reminders (never sms/messages/scheduled_services/replan)
    expect([...new Set(touchedTables)].sort()).toEqual(['calendar_reminders', 'technicians']);
    // Must not import SMS, email, auto-dispatch, or day-replan modules
    const src = require('fs').readFileSync(require.resolve('../services/calendar-reminders'), 'utf8');
    const requireCalls = (src.match(/require\([^)]+\)/g) || []).join('\n');
    expect(requireCalls).not.toMatch(/twilio|sms|email|day-replan|auto-dispatch/i);
  });
});
