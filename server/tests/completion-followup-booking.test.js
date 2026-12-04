/**
 * completion-followup-booking — the Dispatch follow-up CTA's gates + write,
 * shared with the IB closeout repair. Covers the options only the repair
 * uses (dryRun, useSuggestedDate, expectedTechnicianId) and the booking
 * contract adoption; the CTA's gate text is pinned by
 * admin-dispatch-followup-alert.test.js.
 */
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
jest.mock('../services/complete-scheduled-service', () => ({
  parseJsonObject: (v) => (v && typeof v === 'object' ? v : {}),
  serviceDateOnly: (v) => String(v || '').slice(0, 10),
}));
jest.mock('../services/service-completion-profiles', () => ({
  resolveCompletionProfileForScheduledService: jest.fn(async () => ({ findingsType: null, followupPolicy: 'alert' })),
}));
jest.mock('../services/typed-followup-obligation', () => ({
  typedFollowupVerdict: jest.fn(),
  FOLLOWUP_CHILD_INACTIVE_STATUSES: ['cancelled', 'skipped', 'no_show'],
}));
jest.mock('../utils/customer-comms-lock', () => ({ lockCustomerComms: jest.fn(async () => {}) }));
jest.mock('../services/scheduling/window-rules', () => ({
  probeSlotOverlap: jest.fn(async () => []),
  // The real validator — the on-the-hour invariant is what's under test.
  assertAdminAppointmentWindow: jest.requireActual('../services/scheduling/window-rules').assertAdminAppointmentWindow,
  slotOverlapWarning: (date) => `overlap on ${date}`,
  rowBlockMinutes: jest.requireActual('../services/scheduling/window-rules').rowBlockMinutes,
  ADMIN_OCCUPANCY_EXCLUDE_STATUSES: ['cancelled', 'completed', 'skipped', 'no_show'],
}));
jest.mock('../services/scheduling/occupancy', () => ({ findConflictingVisits: jest.fn(async () => []) }));
jest.mock('../services/technician-eligibility', () => ({ assertAssignableTechnician: jest.fn(async () => true), dayWarningFor: jest.fn(async () => null) }));
jest.mock('../utils/datetime-et', () => ({ etDateString: () => '2026-09-28' }));
jest.mock('../services/booking/create-scheduled-service', () => ({
  completeScheduledServiceInsert: jest.fn(async (data, { source }) => ({ ...data, source_action: source.sourceAction })),
}));
jest.mock('../services/dispatch-alerts', () => ({ resolveAlert: jest.fn() }));
jest.mock('../services/tech-visit-notifications', () => ({ notifyTechVisitChange: jest.fn() }));
jest.mock('../services/appointment-reminders', () => ({ registerAppointment: jest.fn() }));
// The arrival-window routing reader stands in for arrival-route's (read at call time).
jest.mock('../services/scheduling/arrival-route', () => ({
  arrivalWindowRoutingEnabled: () => process.env.GATE_ADMIN_ARRIVAL_WINDOWS === 'true',
  placeMovedVisit: jest.fn(async () => [1]),
}));

const db = require('../models/db');
const { lockCustomerComms } = require('../utils/customer-comms-lock');
const { probeSlotOverlap } = require('../services/scheduling/window-rules');
const { findConflictingVisits } = require('../services/scheduling/occupancy');
const { assertAssignableTechnician, dayWarningFor } = require('../services/technician-eligibility');
const { completeScheduledServiceInsert } = require('../services/booking/create-scheduled-service');
const { resolveAlert } = require('../services/dispatch-alerts');
const { registerAppointment } = require('../services/appointment-reminders');
const { placeMovedVisit } = require('../services/scheduling/arrival-route');
const logger = require('../services/logger');
const { bookCompletionFollowup } = require('../services/completion-followup-booking');

const SOURCE = {
  id: 'svc-1', customer_id: 'cust-1', technician_id: 'tech-1', status: 'completed',
  scheduled_date: '2026-09-14', window_start: '09:00', window_end: '10:00', service_type: 'Bed Bug Treatment',
};
const FROZEN = { structured_notes: { typedFollowupVerdict: { required: true, suggestedDate: '2026-10-05' } } };
const COLS = { followup_source_service_id: {}, followup_included: {}, source_action: {} };

// Table-routed fake: scheduled_services serves the source row / columnInfo /
// the existing-child lookup; service_records the frozen verdict.
function install({ existing = null, record = FROZEN, inserted = { id: 'fu-1', scheduled_date: '2026-10-05', status: 'pending', technician_id: 'tech-1' } } = {}) {
  const writes = [];
  db.mockImplementation((table) => {
    const chain = {
      where: () => chain,
      whereNull: () => chain,
      whereNotIn: () => chain,
      orderBy: () => chain,
      select: async () => [],
      columnInfo: async () => COLS,
      first: async () => {
        if (table === 'service_records') return record;
        if (table === 'scheduled_services') return chain._followupLookup ? existing : SOURCE;
        return null;
      },
    };
    const origWhere = chain.where;
    chain.where = (w) => { if (w && w.followup_source_service_id) chain._followupLookup = true; return origWhere(w); };
    return chain;
  });
  db.transaction = jest.fn(async (fn) => {
    const trx = (table) => {
      const q = {
        where: () => q,
        forUpdate: () => q,
        first: async () => ({ customer_id: 'cust-1' }),
        insert: (row) => { writes.push({ table, row }); return { returning: async () => [inserted] }; },
      };
      return q;
    };
    return fn(trx);
  });
  return { writes };
}

beforeEach(() => jest.clearAllMocks());

test('dryRun + useSuggestedDate: every gate, then what would be booked — no write, no alert, no reminder', async () => {
  const { writes } = install();
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(out.status).toBe(200);
  expect(out.body).toEqual({
    dryRun: true,
    alreadyScheduled: false,
    wouldBook: {
      date: '2026-10-05',
      windowStart: '09:00',
      windowEnd: '10:00',
      technicianId: 'tech-1',
      status: 'pending',
      serviceType: 'Bed Bug Treatment',
      followupIncluded: true,
      estimatedPrice: 0,
      createInvoiceOnComplete: false,
      payerId: null,
      overlap: false,
    },
  });
  expect(writes).toEqual([]);
  expect(db.transaction).not.toHaveBeenCalled();
  expect(resolveAlert).not.toHaveBeenCalled();
  expect(registerAppointment).not.toHaveBeenCalled();
});

test('dryRun reports an inherited technician who is no longer assignable as unassigned, like the write', async () => {
  install();
  assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('out'), { code: 'TECH_NOT_ASSIGNABLE' }));
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(out.body.wouldBook.technicianId).toBeNull();
});

test('the dryRun overlap probe carries the technician the write would land with (unassignable inherited tech → null)', async () => {
  install();
  await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(findConflictingVisits.mock.calls[0][0]).toMatchObject({ technicianId: 'tech-1', windowStart: '09:00', windowEnd: '10:00' });

  findConflictingVisits.mockClear();
  assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('out'), { code: 'TECH_NOT_ASSIGNABLE' }));
  await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(findConflictingVisits.mock.calls[0][0].technicianId).toBeNull();
});

test('useSuggestedDate keeps the today-or-later rule', async () => {
  install({ record: { structured_notes: { typedFollowupVerdict: { required: true, suggestedDate: '2026-09-20' } } } });
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(out).toEqual({ status: 400, body: expect.objectContaining({ code: 'followup_date_past', suggestedDate: '2026-09-20' }) });
});

test('a dryRun that finds an existing child reports it without resolving the parked alert', async () => {
  install({ existing: { id: 'fu-old', scheduled_date: '2026-10-05', status: 'pending' } });
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(out.body).toEqual(expect.objectContaining({ dryRun: true, alreadyScheduled: true }));
  expect(resolveAlert).not.toHaveBeenCalled();
});

test('the write goes through the booking contract with the caller\'s source, then registers reminders without a text', async () => {
  const { writes } = install();
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true, actorId: 'admin-1', sourceAction: 'admin_ib', expectedTechnicianId: 'tech-1' });
  expect(out.status).toBe(200);
  expect(out.body).toEqual(expect.objectContaining({ success: true, alreadyScheduled: false, appointment: expect.objectContaining({ id: 'fu-1' }) }));
  expect(completeScheduledServiceInsert).toHaveBeenCalledWith(expect.objectContaining({ followup_source_service_id: 'svc-1', scheduled_date: '2026-10-05', status: 'pending' }), expect.objectContaining({ source: { sourceAction: 'admin_ib' } }));
  expect(writes).toEqual([{ table: 'scheduled_services', row: expect.objectContaining({ source_action: 'admin_ib', followup_included: true }) }]);
  expect(registerAppointment).toHaveBeenCalledWith('fu-1', 'cust-1', '2026-10-05T09:00', 'Bed Bug Treatment', 'booking_followup', { sendConfirmation: false });
});

// GATE_TECH_WORK_DAYS (owner 2026-10-25): an inherited technician is an automatic
// placement, so a day they do not work lands the follow-up unassigned; an admin's
// explicit technician is an office choice, which never blocks.
test('an inherited technician is checked with workDays (an off day lands the follow-up unassigned); an admin override is not', async () => {
  install();
  await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  // `hours` (GATE_TECH_SHIFT_HOURS) follows workDays: the follow-up's own block, 09:00 to 10:00.
  expect(assertAssignableTechnician).toHaveBeenLastCalledWith('tech-1', expect.objectContaining({ workDays: true, hours: { startMin: 540, endMin: 600 } }));
  assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('off day'), { code: 'TECH_NOT_ASSIGNABLE', offDay: true }));
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(out.body.wouldBook.technicianId).toBeNull();

  await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true, technicianId: 'tech-9' });
  expect(assertAssignableTechnician).toHaveBeenLastCalledWith('tech-9', expect.objectContaining({ workDays: false }));
  expect(assertAssignableTechnician.mock.calls.at(-1)[1].hours).toBeUndefined();
});

test('the write checks an inherited technician with workDays, and an off day books the follow-up unassigned', async () => {
  const { writes } = install();
  assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('off day'), { code: 'TECH_NOT_ASSIGNABLE', offDay: true }));
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: false });
  expect(out.status).toBe(200);
  expect(assertAssignableTechnician).toHaveBeenCalledWith('tech-1', expect.objectContaining({ workDays: true, hours: { startMin: 540, endMin: 600 } }));
  expect(writes[0].row.technician_id).toBeNull();
});

test('GATE_TECH_SHIFT_HOURS: a shift that does not hold the follow-up books it unassigned; an admin override is not checked on the write', async () => {
  const { writes } = install();
  assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('outside the shift'), { code: 'TECH_NOT_ASSIGNABLE', outsideShift: true }));
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: false });
  expect(out.status).toBe(200);
  expect(writes[0].row.technician_id).toBeNull();

  assertAssignableTechnician.mockClear();
  await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true, technicianId: 'tech-9' });
  expect(assertAssignableTechnician.mock.calls.at(-1)).toEqual(['tech-9', expect.objectContaining({ workDays: false })]);
  expect(assertAssignableTechnician.mock.calls.at(-1)[1].hours).toBeUndefined();
});

test('expectedTechnicianId refuses when the technician resolved under the lock differs from the approval', async () => {
  const { writes } = install();
  assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('out'), { code: 'TECH_NOT_ASSIGNABLE' }));
  await expect(bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true, expectedTechnicianId: 'tech-1' }))
    .rejects.toMatchObject({ statusCode: 409, code: 'FOLLOWUP_TECH_CHANGED' });
  expect(writes).toEqual([]);
});

test('the Dispatch CTA shape is unchanged: a typed date must match the verdict; default source is admin_manual', async () => {
  install();
  const mismatch = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-06', isAdmin: true });
  expect(mismatch).toEqual({ status: 409, body: expect.objectContaining({ code: 'followup_date_mismatch', suggestedDate: '2026-10-05' }) });
  const ok = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true });
  expect(ok.status).toBe(200);
  expect(completeScheduledServiceInsert).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ source: { sourceAction: 'admin_manual' } }));
});

test('expectedWindow: a source window changed since the approval refuses before any write', async () => {
  const { writes } = install();
  const out = await bookCompletionFollowup({
    serviceId: 'svc-1', date: '2026-10-05', isAdmin: true, expectedWindow: { start: '08:00', end: '09:00' }, expectedTechnicianId: 'tech-1',
  });
  expect(out).toEqual({ status: 409, body: expect.objectContaining({ code: 'followup_window_changed' }) });
  expect(writes).toEqual([]);
  expect(db.transaction).not.toHaveBeenCalled();
});

test('an approved date that no longer matches the verdict refuses before any write (the CTA gate)', async () => {
  const { writes } = install({ record: { structured_notes: { typedFollowupVerdict: { required: true, suggestedDate: '2026-10-12' } } } });
  const out = await bookCompletionFollowup({
    serviceId: 'svc-1', date: '2026-10-05', isAdmin: true, expectedWindow: { start: '09:00', end: '10:00' }, expectedTechnicianId: 'tech-1',
  });
  expect(out).toEqual({ status: 409, body: expect.objectContaining({ code: 'followup_date_mismatch', suggestedDate: '2026-10-12' }) });
  expect(writes).toEqual([]);
});

test('rung 1 before rung 6: the overlap probe runs first and a hit is advisory — the booking commits with a warning', async () => {
  const order = [];
  const { writes } = install();
  probeSlotOverlap.mockImplementationOnce(async () => { order.push('probe'); return [{ id: 'other' }]; });
  lockCustomerComms.mockImplementationOnce(async () => { order.push('comms'); });
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true });
  expect(order).toEqual(['probe', 'comms']);
  expect(out.status).toBe(200);
  expect(out.body.overlapWarning).toBe('overlap on 2026-10-05');
  expect(writes).toHaveLength(1);
});

// D4 part 3c: the office's own technician is told about a day off or a shift that does not hold
// the follow-up (one reader, dayWarningFor; its lines have their cases in the technician-eligibility
// suites). An inherited technician is not the office's choice: it is checked, not told.
test('an admin\'s technician: the day line is asked with the follow-up\'s own row and joins the warning; an inherited technician is not asked', async () => {
  const LINE = "Tech Nine's shift is 8:00 AM to 9:30 AM. This visit is outside those hours.";
  const { writes } = install();
  dayWarningFor.mockResolvedValueOnce(LINE);
  const told = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true, technicianId: 'tech-9' });
  expect(told.status).toBe(200);
  expect(dayWarningFor).toHaveBeenCalledTimes(1);
  expect(dayWarningFor).toHaveBeenCalledWith('tech-9', '2026-10-05', {
    conn: expect.any(Function), block: expect.objectContaining({ technician_id: 'tech-9', window_start: '09:00', window_end: '10:00' }),
  });
  expect(writes[0].row).toMatchObject({ technician_id: 'tech-9', window_start: '09:00', window_end: '10:00' });
  expect(told.body.overlapWarning).toBe(LINE);

  // With a clash on the day too, both lines.
  install();
  probeSlotOverlap.mockResolvedValueOnce([{ id: 'other' }]);
  dayWarningFor.mockResolvedValueOnce(LINE);
  const both = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true, technicianId: 'tech-9' });
  expect(both.body.overlapWarning).toBe(`overlap on 2026-10-05 ${LINE}`);

  // No line: the answer is as it was.
  install();
  const quiet = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true, technicianId: 'tech-9' });
  expect(quiet.body.overlapWarning == null).toBe(true);

  dayWarningFor.mockClear();
  install();
  await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true });
  await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: false });
  expect(dayWarningFor).not.toHaveBeenCalled();
});

test('the write probes with the technician the follow-up is saved with: inherited, or the admin override', async () => {
  install();
  await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true });
  expect(probeSlotOverlap).toHaveBeenLastCalledWith(expect.objectContaining({ date: '2026-10-05', technicianId: 'tech-1' }));
  install();
  await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true, technicianId: 'tech-2' });
  expect(probeSlotOverlap).toHaveBeenLastCalledWith(expect.objectContaining({ technicianId: 'tech-2' }));
});

test('an inherited technician who turns out unassignable: the write probes again tech-blind and warns for that clash (pre-push audit P1)', async () => {
  const { writes } = install();
  // Scoped probe (tech-1's route) is clear; the tech-blind recheck finds another technician's visit.
  probeSlotOverlap.mockImplementationOnce(async () => []);
  probeSlotOverlap.mockImplementationOnce(async () => [{ id: 'other-tech-visit' }]);
  assertAssignableTechnician.mockRejectedValueOnce(Object.assign(new Error('out'), { code: 'TECH_NOT_ASSIGNABLE' }));

  const out = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: false });

  expect(out.status).toBe(200);
  expect(writes[0].row.technician_id).toBeNull();
  expect(probeSlotOverlap).toHaveBeenCalledTimes(2);
  expect(probeSlotOverlap.mock.calls[0][0].technicianId).toBe('tech-1');
  expect(probeSlotOverlap.mock.calls[1][0]).not.toHaveProperty('technicianId');
  expect(out.body.overlapWarning).toBe('overlap on 2026-10-05');
});

test('a source visit with no technician probes tech-blind (technicianId null)', async () => {
  const { writes } = install();
  const db = require('../models/db');
  const inner = db.getMockImplementation();
  db.mockImplementation((table) => {
    const q = inner(table);
    const first = q.first;
    q.first = async () => { const r = await first(); return table === 'scheduled_services' && r && r.id === 'svc-1' ? { ...r, technician_id: null } : r; };
    return q;
  });
  await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true });
  expect(writes).toHaveLength(1);
  expect(probeSlotOverlap.mock.calls.at(-1)[0].technicianId).toBeNull();
});

test('the preview reports an overlap the write would warn about, without taking any lock', async () => {
  install();
  findConflictingVisits.mockResolvedValueOnce([{ id: 'other' }]);
  const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(out.body.wouldBook.overlap).toBe(true);
  expect(probeSlotOverlap).not.toHaveBeenCalled();
});

test('expectedCustomerId refuses under the source-row lock when the visit changed hands', async () => {
  const { writes } = install();
  await expect(bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true, expectedCustomerId: 'cust-OTHER' }))
    .rejects.toMatchObject({ statusCode: 409, code: 'FOLLOWUP_CUSTOMER_CHANGED' });
  expect(writes).toEqual([]);
});

test('an existing follow-up that differs from the approval is a 409, never a reported success', async () => {
  install({ existing: { id: 'fu-old', scheduled_date: '2026-10-05', status: 'pending', window_start: '13:00', window_end: '14:00', technician_id: 'tech-1', customer_id: 'cust-1' } });
  const out = await bookCompletionFollowup({
    serviceId: 'svc-1', date: '2026-10-05', isAdmin: true,
    expectedWindow: { start: '09:00', end: '10:00' }, expectedTechnicianId: 'tech-1', expectedCustomerId: 'cust-1',
  });
  expect(out).toEqual({ status: 409, body: expect.objectContaining({ code: 'followup_exists_differs', appointment: expect.objectContaining({ id: 'fu-old' }) }) });
});

test('an existing follow-up matching every pin is the idempotent success', async () => {
  install({ existing: { id: 'fu-old', scheduled_date: '2026-10-05', status: 'pending', window_start: '09:00', window_end: '10:00', technician_id: 'tech-1', customer_id: 'cust-1' } });
  const out = await bookCompletionFollowup({
    serviceId: 'svc-1', date: '2026-10-05', isAdmin: true,
    expectedWindow: { start: '09:00', end: '10:00' }, expectedTechnicianId: 'tech-1', expectedCustomerId: 'cust-1',
  });
  expect(out).toEqual({ status: 200, body: expect.objectContaining({ success: true, alreadyScheduled: true }) });
});

test('an inherited off-hour window (legacy :15 start) refuses before preview or write — never copied onto the follow-up', async () => {
  const { writes } = install();
  const src = require('../models/db');
  const orig = src.getMockImplementation();
  src.mockImplementation((table) => {
    const chain = orig(table);
    const first = chain.first;
    chain.first = async (...a) => {
      const row = await first(...a);
      return row && row.id === 'svc-1' ? { ...row, window_start: '09:15', window_end: '10:15' } : row;
    };
    return chain;
  });
  const preview = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, dryRun: true, isAdmin: true });
  expect(preview).toEqual({ status: 409, body: expect.objectContaining({ code: 'followup_window_invalid', error: expect.stringMatching(/start on the hour/) }) });
  const commit = await bookCompletionFollowup({ serviceId: 'svc-1', date: '2026-10-05', isAdmin: true });
  expect(commit.body.code).toBe('followup_window_invalid');
  expect(writes).toEqual([]);
});

// Route check on saves (owner 2026-10-29, Route Check Everywhere 2b): the
// follow-up is numbered in its technician's day, inside the write transaction.
describe('route check on saves', () => {
  const book = () => bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true, actorId: 'admin-1', sourceAction: 'admin_ib' });
  afterEach(() => { delete process.env.GATE_ADMIN_ARRIVAL_WINDOWS; });

  test('arrival-window routing off (unset): no placement, same booking', async () => {
    const { writes } = install();
    const out = await book();
    expect(out.status).toBe(200);
    expect(placeMovedVisit).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });

  test('placed once, on the write transaction after the insert, with its source and cache-only roads', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    const { writes } = install();
    const order = [];
    const transaction = db.transaction;
    const trxs = [];
    db.transaction = jest.fn(async (fn) => {
      const out = await transaction(async (trx) => { trxs.push(trx); return fn(trx); });
      order.push('commit');
      return out;
    });
    placeMovedVisit.mockImplementationOnce(async () => { order.push(`place:${writes.length}`); return [1]; });
    const out = await book();
    expect(out.status).toBe(200);
    expect(placeMovedVisit).toHaveBeenCalledTimes(1);
    expect(placeMovedVisit).toHaveBeenCalledWith(trxs[0], { serviceId: 'fu-1', staffSave: true, source: 'completion_followup' });
    expect(order).toEqual(['place:1', 'commit']);
  });

  test('a throwing placement: the booking still succeeds, one warning line', async () => {
    process.env.GATE_ADMIN_ARRIVAL_WINDOWS = 'true';
    install();
    placeMovedVisit.mockRejectedValueOnce(new Error('route boom'));
    const out = await book();
    expect(out.status).toBe(200);
    expect(out.body).toEqual(expect.objectContaining({ success: true, appointment: expect.objectContaining({ id: 'fu-1' }) }));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('route boom'));
  });
});

describe('cancelled split-installment Visit 2 rebook preservation', () => {
  const SPLIT_NOTE = 'Treatment 2. Split-installment visit 2 ($175.00 of $350.00).';

  function installSplitRebook({ priorChild, priorInvoice = null, priorInvoices = null, packetItem = null } = {}) {
    const writes = [];
    const cols = {
      ...COLS, estimated_price: {}, create_invoice_on_complete: {}, payer_id: {}, prepaid_amount: {}, internal_notes: {},
    };
    const invoiceList = Array.isArray(priorInvoices) ? priorInvoices : (priorInvoice ? [priorInvoice] : []);
    const makeTxOrDb = (isTx) => (table) => {
      let filter = {};
      let notInStatuses = [];
      let hasWhereIn = false;
      let linkMode = 'none';
      const evalWhereArg = (arg) => {
        if (typeof arg === 'function') {
          const qb = {
            where: (w) => { if (w && w.scheduled_service_id) linkMode = 'direct'; return qb; },
            orWhereIn: (col) => { if (col === 'service_record_id') linkMode = 'either'; return qb; },
          };
          arg(qb);
        } else if (arg) {
          filter = { ...filter, ...arg };
        }
      };
      const matchingInvoices = () => invoiceList.filter(
        (inv) => !notInStatuses.includes(inv.status) && !(inv.linkVia === 'service_record_id' && linkMode === 'direct'),
      );
      const chain = {
        where: (w) => { evalWhereArg(w); return chain; },
        whereNull: () => chain,
        whereNotNull: () => chain,
        whereIn: () => { hasWhereIn = true; return chain; },
        whereNotIn: (_col, vals) => { notInStatuses = Array.isArray(vals) ? vals : []; return chain; },
        orderBy: () => chain,
        select: () => chain,
        forUpdate: () => chain,
        columnInfo: async () => cols,
        insert: (row) => {
          writes.push({ table, row });
          return { returning: async () => [{ id: 'fu-split', scheduled_date: '2026-10-05', status: 'pending', technician_id: 'tech-1' }] };
        },
        then: (onFulfilled, onRejected) => Promise.resolve(table === 'invoices' ? matchingInvoices() : []).then(onFulfilled, onRejected),
        first: async () => {
          if (table === 'service_records') return FROZEN;
          if (table === 'visit_completion_packet_items') return packetItem;
          if (table === 'invoices') return matchingInvoices()[0] || null;
          if (table === 'scheduled_services') {
            if (hasWhereIn && filter.followup_included === false) return priorChild;
            if (filter.followup_source_service_id) return null;
            return isTx ? { customer_id: 'cust-1' } : SOURCE;
          }
          return null;
        },
      };
      return chain;
    };
    db.mockImplementation(makeTxOrDb(false));
    db.transaction = jest.fn(async (fn) => fn(makeTxOrDb(true)));
    return { writes };
  }

  test('carries outstanding $175 installment and exact payer override when rebooking a cancelled split Visit 2', async () => {
    const { writes } = installSplitRebook({
      priorChild: {
        id: 'old-fu', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, payer_id: 'payer-1', internal_notes: SPLIT_NOTE,
      },
    });
    const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(out.status).toBe(200);
    expect(writes).toHaveLength(1);
    expect(writes[0].row).toEqual(expect.objectContaining({
      followup_included: false,
      estimated_price: 175,
      create_invoice_on_complete: true,
      payer_id: 'payer-1',
      internal_notes: expect.stringContaining('Split-installment visit 2'),
    }));

    // Second cancellation: rebooking that replacement Visit 2 still preserves billing + marker
    const secondCancel = installSplitRebook({
      priorChild: {
        id: 'fu-split',
        status: 'cancelled',
        estimated_price: String(writes[0].row.estimated_price),
        create_invoice_on_complete: writes[0].row.create_invoice_on_complete,
        payer_id: writes[0].row.payer_id,
        internal_notes: writes[0].row.internal_notes,
      },
    });
    const out2 = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(out2.status).toBe(200);
    expect(secondCancel.writes[0].row).toEqual(expect.objectContaining({
      followup_included: false,
      estimated_price: 175,
      create_invoice_on_complete: true,
      payer_id: 'payer-1',
      internal_notes: expect.stringContaining('Split-installment visit 2'),
    }));

    // Cleared payer override (null) is preserved instead of falling back to parent payer_id
    const clearedPayer = installSplitRebook({
      priorChild: {
        id: 'old-fu-cleared', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, payer_id: null, internal_notes: SPLIT_NOTE,
      },
    });
    await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(clearedPayer.writes[0].row.payer_id).toBeNull();
  });

  test('enforces split provenance, single-L canceled, settled prepaid, packet holds, unsettled holds, and billing pin drift', async () => {
    // Legacy/manual priced non-split child (missing Split-installment visit 2 provenance) stays $0 included
    const legacyChild = installSplitRebook({
      priorChild: { id: 'old-legacy', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, internal_notes: 'Manual follow-up.' },
    });
    const legacyOut = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(legacyOut.status).toBe(200);
    expect(legacyChild.writes[0].row).toEqual(expect.objectContaining({ followup_included: true, estimated_price: 0 }));

    const canceledPrior = installSplitRebook({
      priorChild: { id: 'old-fu-1l', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, payer_id: null, internal_notes: SPLIT_NOTE },
      priorInvoice: { id: 'inv-1l', status: 'canceled' },
    });
    const out1l = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(out1l.status).toBe(200);
    expect(canceledPrior.writes[0].row).toEqual(expect.objectContaining({
      followup_included: false, estimated_price: 175, create_invoice_on_complete: true,
    }));

    const { InvoiceService } = { InvoiceService: require('../services/invoice') };
    expect(InvoiceService.CANCELLED_SERVICE_RESOLVED_STATUSES).toEqual(expect.arrayContaining(['canceled', 'cancelled']));

    for (const unsettledStatus of ['sent', 'sending', 'processing']) {
      const pendingSettle = installSplitRebook({
        priorChild: { id: 'old-fu-void', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, payer_id: null, internal_notes: SPLIT_NOTE },
        priorInvoice: { id: `inv-${unsettledStatus}`, status: unsettledStatus },
      });
      const held = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
      expect(held.status).toBe(409);
      expect(held.body.code).toBe('followup_prior_invoice_pending_settlement');
      expect(pendingSettle.writes).toEqual([]);
    }

    // Packet-billed child holds 409 for settlement reconciliation
    const packetHeld = installSplitRebook({
      priorChild: { id: 'old-fu-pkt', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, internal_notes: SPLIT_NOTE },
      packetItem: { invoice_id: 'pkt-inv-1' },
    });
    const pktOut = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(pktOut.status).toBe(409);
    expect(pktOut.body.code).toBe('followup_prior_invoice_pending_settlement');
    expect(packetHeld.writes).toEqual([]);

    const paid = installSplitRebook({
      priorChild: {
        id: 'old-fu', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, payer_id: null, internal_notes: SPLIT_NOTE,
      },
      priorInvoice: { id: 'inv-1', status: 'paid', total: '175.00', linkVia: 'service_record_id' },
    });
    const out = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(out.status).toBe(200);
    expect(paid.writes[0].row).toEqual(expect.objectContaining({
      followup_included: true,
      estimated_price: 0,
      create_invoice_on_complete: false,
    }));

    // Settled credit-covered prepaid invoice (paid_at set) waives charge without blocking
    const creditPrepaid = installSplitRebook({
      priorChild: { id: 'old-fu-cr', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, internal_notes: SPLIT_NOTE },
      priorInvoice: { id: 'inv-cr', status: 'prepaid', paid_at: '2026-10-01T12:00:00Z', total: '175.00' },
    });
    const crOut = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(crOut.status).toBe(200);
    expect(creditPrepaid.writes[0].row).toEqual(expect.objectContaining({ followup_included: true, estimated_price: 0 }));

    // Full prepayment on cancelled child -> does not double-charge
    const prepaid = installSplitRebook({
      priorChild: { id: 'old-fu-pre', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, prepaid_amount: '175.00', internal_notes: SPLIT_NOTE },
    });
    const prepaidOut = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
    expect(prepaidOut.status).toBe(200);
    expect(prepaid.writes[0].row).toEqual(expect.objectContaining({ followup_included: true, estimated_price: 0 }));

    // Partial paid invoice ($50 of $175) or paid + unsettled invoice -> holds 409 instead of waiving charge
    for (const invs of [
      [{ id: 'inv-part', status: 'paid', total: '50.00' }],
      [{ id: 'inv-paid', status: 'paid', total: '175.00' }, { id: 'inv-extra', status: 'sent', total: '175.00' }],
    ]) {
      const heldSettle = installSplitRebook({
        priorChild: { id: 'old-fu-mix', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, internal_notes: SPLIT_NOTE },
        priorInvoices: invs,
      });
      const heldOut = await bookCompletionFollowup({ serviceId: 'svc-1', useSuggestedDate: true, isAdmin: true });
      expect(heldOut.status).toBe(409);
      expect(heldOut.body.code).toBe('followup_prior_invoice_pending_settlement');
      expect(heldSettle.writes).toEqual([]);
    }
  });

  test('refuses commit if resolved split billing drifts from approved IB card expectation', async () => {
    const { writes } = installSplitRebook({
      priorChild: {
        id: 'old-fu', status: 'cancelled', estimated_price: '175.00', create_invoice_on_complete: true, payer_id: null, internal_notes: SPLIT_NOTE,
      },
    });
    await expect(bookCompletionFollowup({
      serviceId: 'svc-1',
      useSuggestedDate: true,
      isAdmin: true,
      expectedBilling: { followupIncluded: true, estimatedPrice: 0, createInvoiceOnComplete: false, payerId: null },
    })).rejects.toMatchObject({ statusCode: 409, code: 'FOLLOWUP_BILLING_CHANGED' });
    expect(writes).toEqual([]);
  });
});
