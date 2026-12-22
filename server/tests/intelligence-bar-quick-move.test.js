/**
 * quick_move (owner 2026-12-21, build 3 PR 3A): the Intelligence Bar Quick Moves ONE of today's visits through the
 * Dispatch board's Quick Move sheet's own handlers. The options read and the commit are the REAL admin-dispatch
 * handlers (quickMoveReply), run in process; only the Quick Move engine (services/rain-out) and the database are
 * fakes, so the suite proves what the handler hands the engine. Made-up people and ids only.
 *
 * Guard tests (written to fail first): no text unless asked; a later-dated visit refuses; a changed schedule
 * refuses; two confirms run the handler once; a plan's later visits are listed on the card.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
jest.setTimeout(30000);

const tables = {};
const writes = [];

// Chainable fake: every builder method chains; first() is the table's first row, awaiting is the table's rows.
jest.mock('../models/db', () => {
  const builder = (table) => {
    const q = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'then') return (resolve, reject) => Promise.resolve(tables[table] || []).then(resolve, reject);
        if (prop === 'first') return () => Promise.resolve((tables[table] || [])[0] && { ...(tables[table] || [])[0] });
        if (['insert', 'update', 'del', 'delete'].includes(prop)) return (...args) => { writes.push({ table, op: prop, args }); return q; };
        return () => q;
      },
    });
    return q;
  };
  const db = jest.fn((table) => builder(table));
  db.schema = { hasTable: async () => true };
  db.raw = jest.fn(async () => ({ rows: [] }));
  db.fn = { now: jest.fn() };
  db.transaction = jest.fn(async (cb) => cb(db));
  return db;
});
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));
const mockEngine = {
  getOptions: jest.fn(),
  checkTarget: jest.fn(),
  previewMovedSms: jest.fn(),
  commit: jest.fn(),
};
jest.mock('../services/rain-out', () => ({
  getOptions: (...a) => mockEngine.getOptions(...a),
  checkTarget: (...a) => mockEngine.checkTarget(...a),
  previewMovedSms: (...a) => mockEngine.previewMovedSms(...a),
  commit: (...a) => mockEngine.commit(...a),
}));

const SeriesMove = require('../services/intelligence-bar/series-move');
const Rebooker = require('../services/rebooker');
const { executeQuickMoveTool, QUICK_MOVE_TOOLS } = require('../services/intelligence-bar/quick-move-tools');
const AuthorizationContract = require('../services/intelligence-bar/authorization-contract');
const { WRITE_TWO_STEP_TOOL_NAMES } = require('../services/intelligence-bar/write-gates');
const ActionRegistry = require('../services/intelligence-bar/action-registry');

const VISIT_ID = '00000000-0000-0000-0000-0000000c0001';
const TECH_ID = '00000000-0000-0000-0000-0000000c0002';
const ADMIN = { isAdmin: true, technicianId: TECH_ID };
const etToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const dayAfter = (n) => { const d = new Date(`${etToday}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const TOMORROW = dayAfter(1);
const INPUT = { appointment_id: VISIT_ID, reason: 'weather_rain', new_date: TOMORROW, time: '10:00 AM' };
const confirmed = (card, input = INPUT) => ({ ...input, confirmed: true, _verified_quick_move_version: card._version });
const propose = (input = INPUT, ctx = ADMIN) => executeQuickMoveTool('quick_move', input, ctx);

function seed(visit = {}) {
  tables.scheduled_services = [{
    id: VISIT_ID, status: 'confirmed', scheduled_date: etToday, window_start: '09:00:00', window_end: '10:00:00', technician_id: TECH_ID,
    service_type: 'Quarterly Pest Control Service', is_recurring: false, recurring_pattern: null, visit_id: null,
    service_address_line1: '1 Example Way', service_address_city: 'Bradenton', first_name: 'Robin', last_name: 'Sample',
    technician_name: 'Test Tech', customer_id: '00000000-0000-0000-0000-0000000c0003', ...visit,
  }];
}

let options;
beforeEach(() => {
  jest.restoreAllMocks();
  writes.length = 0;
  process.env.GATE_IB_QUICK_MOVE = 'true';
  delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR;
  seed();
  options = {
    ok: true,
    service: { id: VISIT_ID, hasPhone: true },
    sameDay: [{ kind: 'same_day', date: etToday, window: { start: '14:00', end: '15:00' }, conflicts: [] }],
    days: [
      { kind: 'day', date: TOMORROW, window: { start: '10:00', end: '11:00' } },
      { kind: 'day', date: dayAfter(2), window: { start: '08:00', end: '09:00' } },
      { kind: 'day', date: dayAfter(3), window: { start: '13:00', end: '14:00' } },
    ],
    extraReasonsEnabled: true,
  };
  jest.spyOn(SeriesMove, 'linkedVisitRefusal').mockResolvedValue(null);
  jest.spyOn(Rebooker, 'previewMoveConflicts').mockResolvedValue([]);
  mockEngine.getOptions.mockReset().mockImplementation(async () => options);
  mockEngine.checkTarget.mockReset().mockImplementation(async () => ({ ok: true, conflicts: [], routeConflicts: [] }));
  mockEngine.previewMovedSms.mockReset().mockImplementation(async () => ({ ok: true, previewBody: 'Hi Robin, Waves moved your Quarterly Pest Control Service to tomorrow due to rain.' }));
  // The engine's commit: the visit lands on the target (the fake row moves), nothing texted unless asked.
  mockEngine.commit.mockReset().mockImplementation(async ({ serviceId, target, notifyCustomer }) => {
    Object.assign(tables.scheduled_services[0], { scheduled_date: target.date, window_start: `${target.window.start}:00`, window_end: `${target.window.end}:00` });
    return { ok: true, movedCount: 1, failedCount: 0, results: [{ id: serviceId, ok: true, newDate: target.date, newWindow: target.window, smsSent: notifyCustomer === true }], qualityDates: [] };
  });
});
afterEach(() => { delete process.env.GATE_IB_QUICK_MOVE; delete process.env.GATE_COLLECTIVE_SERIES_ANCHOR; });

describe('the card', () => {
  test('a named time shows who, the old and new slot, the technician and "No text to the customer"; it writes nothing', async () => {
    const card = await propose();
    expect(card).toMatchObject({ preview: true, quick_move: true, customer_name: 'Robin S.', address: '1 Example Way, Bradenton', technician: 'Test Tech', notifies_customer: false, customer_text: null });
    expect(card.old_slot).toMatch(/9:00 AM to 10:00 AM/);
    expect(card.new_slot).toMatch(/10:00 AM to 11:00 AM/);
    const { confirmationDisplayParams } = require('../routes/admin-intelligence-bar');
    const displayParams = confirmationDisplayParams('quick_move', INPUT, card);
    const lines = AuthorizationContract.buildContract({ toolName: 'quick_move', params: INPUT, displayParams, preview: card }).effects.map((e) => e.label);
    // Each fact once: who and where, the move, the technician, the reason, the text.
    expect(lines.filter((l) => l.includes('No text to the customer'))).toEqual(['No text to the customer.']);
    expect(lines.filter((l) => l.includes('1 Example Way'))).toEqual(['customer: Robin S., 1 Example Way, Bradenton']);
    expect(lines.filter((l) => l.includes(card.new_slot))).toHaveLength(1);
    expect(mockEngine.previewMovedSms).not.toHaveBeenCalled();
    expect(mockEngine.commit).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  test('the sheet\'s own check runs for the named time, and each overlap is on the card as the sheet words it', async () => {
    mockEngine.checkTarget.mockImplementation(async () => ({
      ok: true,
      conflicts: [{ customerName: 'Sam Example', windowStart: '10:00', windowEnd: '11:00', serviceType: 'Lawn Care' }],
      shiftWarning: 'Test\'s shift is 8:00 AM to 4:00 PM. This visit is outside those hours.',
    }));
    const card = await propose();
    expect(mockEngine.checkTarget).toHaveBeenCalledWith(expect.objectContaining({ serviceId: VISIT_ID, target: { date: TOMORROW, window: { start: '10:00', end: '11:00' } }, caller: { isAdmin: true, technicianId: TECH_ID } }));
    expect(card.overlaps).toEqual(['This time overlaps Sam Example, 10:00 AM-11:00 AM (lawn care)']);
    expect(card.shift_warning).toMatch(/Shift hours alone do not block this move\.$/);
  });

  test('no time: up to three of the sheet\'s own open times, in its order, and nothing proposed', async () => {
    const out = await propose({ appointment_id: VISIT_ID, reason: 'weather_rain' });
    expect(out.code).toBe('time_required');
    expect(out.error).toMatch(/Nothing was moved\.$/);
    expect(out.open_times).toHaveLength(3);
    expect(out.open_times.map((t) => t.date)).toEqual([etToday, TOMORROW, dayAfter(2)]);
    expect(out.preview).toBeUndefined();
  });

  test('guard: a later-dated visit refuses in the route\'s own words', async () => {
    seed({ scheduled_date: TOMORROW });
    const out = await propose({ ...INPUT, new_date: dayAfter(2) });
    expect(out.code).toBe('future_scheduled_date');
    expect(out.error).toBe("This job is scheduled for a future date — rain-out applies to today's route. Nothing was moved.");
    expect(mockEngine.checkTarget).not.toHaveBeenCalled();
  });

  test('guard: a plan\'s later visits are listed on the card', async () => {
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    seed({ is_recurring: true, recurring_pattern: 'quarterly' });
    const plan = {
      anchor_id: VISIT_ID, new_date: TOMORROW, window: { start: '10:00', end: '11:00' }, occurrence_ids: [VISIT_ID, 'v2'],
      occurrences: [
        { id: VISIT_ID, from_date: etToday, from_start: '09:00', from_end: '10:00', to_date: TOMORROW, to_start: '10:00', to_end: '11:00' },
        { id: 'v2', from_date: dayAfter(91), from_start: '09:00', from_end: '10:00', to_date: dayAfter(92), to_start: '09:00', to_end: '10:00' },
      ],
      skipped_count: 0, conflict_dates: [], conflict_snapshot: [], rewound_ids: [],
    };
    const spy = jest.spyOn(SeriesMove, 'planSeriesMove').mockResolvedValue({ plan });
    const card = await propose();
    expect(spy).toHaveBeenCalledWith({ appointmentId: VISIT_ID, newDate: TOMORROW, window: { start: '10:00', end: '11:00' } });
    const text = JSON.stringify(AuthorizationContract.buildContract({ toolName: 'quick_move', params: INPUT, preview: card }));
    expect(text).toContain('1 later visit moves with this one');
    expect(text).toContain(`${card.new_slot}, and 1 later plan visit moves too`);
    expect(text).toContain(`Visit ${dayAfter(91)} 09:00-10:00 → ${dayAfter(92)} 09:00-10:00`);
    expect(text).not.toContain('No customer text is sent');
  });

  test('a plan the card cannot fully show refuses before any card', async () => {
    process.env.GATE_COLLECTIVE_SERIES_ANCHOR = 'true';
    seed({ is_recurring: true, recurring_pattern: 'quarterly' });
    jest.spyOn(SeriesMove, 'planSeriesMove').mockResolvedValue({ refusal: { error: 'A visit in this recurring plan shares its stop with another service. Nothing was proposed.', code: 'grouped_visit_move_unsupported' } });
    const out = await propose();
    expect(out).toMatchObject({ code: 'grouped_visit_move_unsupported' });
    expect(out.preview).toBeUndefined();
  });
});

describe('only what the card shows moves', () => {
  test.each([
    ['a one-time visit on another day', {}, INPUT],
    ['a plan visit later today', { is_recurring: true, recurring_pattern: 'quarterly' }, { ...INPUT, new_date: etToday, time: '11:00 PM' }],
  ])('guard: a grouped stop refuses before any card: %s', async (_label, visit, input) => {
    seed({ ...visit, visit_id: '00000000-0000-0000-0000-0000000c0009' });
    const out = await propose(input);
    expect(out.code).toBe('grouped_visit_move_unsupported');
    expect(out.preview).toBeUndefined();
  });

  test('guard: a linked second treatment or follow-up that would move too refuses before any card', async () => {
    SeriesMove.linkedVisitRefusal.mockResolvedValue({ error: 'A linked visit would shift.', code: 'linked_follow_up_move_unsupported' });
    expect(await propose()).toMatchObject({ code: 'linked_follow_up_move_unsupported', error: 'This visit has a linked second visit that this card cannot show. Use Quick Move on the Dispatch board. Nothing was moved.' });
  });

  test('the sheet\'s overlap read failed (it shows none): the commit\'s own probe names the overlap', async () => {
    Rebooker.previewMoveConflicts.mockResolvedValue([{ conflict_id: 'x', conflict_start: '10:00', conflict_end: '11:00', service_type: 'Lawn Care' }]);
    expect((await propose()).overlaps).toEqual(['This time overlaps another appointment, 10:00 AM-11:00 AM (lawn care)']);
  });
});

describe('running late moves a visit later only', () => {
  const late = { appointment_id: VISIT_ID, reason: 'running_late' };

  test('guard: an open time at or before the current start today is not offered', async () => {
    seed({ window_start: '14:00:00', window_end: '15:00:00' });
    options.sameDay = ['13:00', '14:00', '16:00'].map((start) => ({ date: etToday, window: { start, end: '17:00' } }));
    expect((await propose(late)).open_times.map((t) => t.time)).toEqual(['4:00 PM', '10:00 AM', '8:00 AM']);
    // Rain may pull it earlier, as on the sheet.
    expect((await propose({ ...late, reason: 'weather_rain' })).open_times[0].time).toBe('1:00 PM');
  });

  test('guard: a named earlier time today refuses before any card; another day may be earlier', async () => {
    seed({ window_start: '14:00:00', window_end: '15:00:00' });
    const out = await propose({ ...late, time: '1:00 PM' });
    expect(out.code).toBe('target_not_later');
    expect((await propose({ ...late, new_date: TOMORROW, time: '8:00 AM' })).preview).toBe(true);
  });
});

describe('the text', () => {
  test('guard: no text unless asked: the handler hands the engine notifyCustomer false', async () => {
    const card = await propose();
    const out = await propose(confirmed(card));
    expect(out).toMatchObject({ success: true, quick_move: true, customer_text: 'none, as asked' });
    expect(mockEngine.commit).toHaveBeenCalledTimes(1);
    expect(mockEngine.commit.mock.calls[0][0]).toMatchObject({ serviceId: VISIT_ID, scope: 'job', notifyCustomer: false, initiatedBy: 'admin', target: { date: TOMORROW, window: { start: '10:00', end: '11:00' } } });
  });

  test('asked for a text: the card quotes it, and the handler sends it', async () => {
    const input = { ...INPUT, notify_customer: true };
    const card = await propose(input);
    expect(card.customer_text).toMatch(/^Hi Robin, Waves moved your/);
    const contract = AuthorizationContract.buildContract({ toolName: 'quick_move', params: input, preview: card });
    expect(JSON.stringify(contract)).toContain('Text to the customer: \\"Hi Robin');
    const out = await propose(confirmed(card, input));
    expect(out.customer_text).toBe('sent');
    expect(mockEngine.commit.mock.calls[0][0].notifyCustomer).toBe(true);
  });

  test('a customer with no phone cannot be texted: refused, never a silent no-text card', async () => {
    options.service.hasPhone = false;
    const out = await propose({ ...INPUT, notify_customer: true });
    expect(out.code).toBe('no_phone');
  });
});

describe('Confirm', () => {
  test('guard: a changed schedule refuses and nothing runs', async () => {
    const card = await propose();
    tables.scheduled_services[0].window_start = '11:00:00';
    const out = await propose(confirmed(card));
    expect(out.preview_changed).toBe(true);
    expect(mockEngine.commit).not.toHaveBeenCalled();
  });

  test('guard: the handler hands the engine what the card was approved on, and no request body can', async () => {
    const card = await propose();
    await propose(confirmed(card));
    expect(mockEngine.commit.mock.calls[0][0].approved).toMatchObject({
      expect: { status: 'confirmed', scheduled_date: etToday, window_start: '09:00:00', window_end: '10:00:00', technician_id: TECH_ID, visit_id: null },
      occurrences: null, conflictSnapshot: [], moveGuard: expect.any(Function),
    });
    seed();
    mockEngine.commit.mockClear();
    await require('../routes/admin-dispatch').quickMoveReply('commit', {
      serviceId: VISIT_ID, body: { reasonCode: 'weather_rain', target: { date: TOMORROW, window: { start: '10:00', end: '11:00' } }, notifyCustomer: false, approved: {}, approvedMove: {} },
    });
    expect(mockEngine.commit.mock.calls[0][0].approved).toBeNull();
  });

  test('the writer refusing under its locks says nothing moved; a fault says unknown', async () => {
    const card = await propose();
    const failed = (statusCode) => async ({ serviceId }) => ({ ok: false, reason: 'x', movedCount: 0, results: [{ id: serviceId, ok: false, error: 'appointment changed concurrently', statusCode }] });
    mockEngine.commit.mockImplementation(failed(409));
    const out = await propose(confirmed(card));
    expect(out).toMatchObject({ code: 'not_moved', preview_changed: true });
    expect(out.error).toMatch(/Nothing was moved\.$/);
    mockEngine.commit.mockImplementation(failed(500));
    expect(await propose(confirmed(card))).toMatchObject({ outcome_unknown: true });
  });

  test('a new overlap since the card refuses', async () => {
    const card = await propose();
    mockEngine.checkTarget.mockImplementation(async () => ({ ok: true, conflicts: [{ customerName: 'Sam Example', windowStart: '10:00' }] }));
    const out = await propose(confirmed(card));
    expect(out.preview_changed).toBe(true);
    expect(mockEngine.commit).not.toHaveBeenCalled();
  });

  test('guard: two confirms of one card run the handler once', async () => {
    const card = await propose();
    const first = await propose(confirmed(card));
    const second = await propose(confirmed(card));
    expect(first.success).toBe(true);
    expect(second.success).toBeUndefined();
    expect(second.preview_changed).toBe(true);
    expect(mockEngine.commit).toHaveBeenCalledTimes(1);
  });

  test('a lost answer is unknown, never done and never "nothing changed"', async () => {
    const card = await propose();
    mockEngine.commit.mockImplementation(async () => { throw new Error('socket hang up'); });
    const out = await propose(confirmed(card));
    expect(out).toMatchObject({ outcome_unknown: true, code: 'execution_interrupted' });
    expect(out.error).not.toMatch(/Nothing was moved/);
  });

  test('an answer that does not name the visit is unknown too', async () => {
    const card = await propose();
    mockEngine.commit.mockImplementation(async () => ({ ok: true, movedCount: 0, results: [], qualityDates: [] }));
    expect(await propose(confirmed(card))).toMatchObject({ outcome_unknown: true });
  });

  test('a call without the card\'s version never runs', async () => {
    const out = await propose({ ...INPUT, confirmed: true });
    expect(out.error).toMatch(/confirmation card/);
    expect(mockEngine.commit).not.toHaveBeenCalled();
  });
});

describe('policy', () => {
  test('dark: gate off refuses and the tool is not offered', async () => {
    delete process.env.GATE_IB_QUICK_MOVE;
    expect((await propose()).code).toBe('quick_move_not_enabled');
    expect(ActionRegistry.allowed(ActionRegistry.actions.get('quick_move'), { role: 'admin', fullAccess: true })).toBe(false);
    process.env.GATE_IB_QUICK_MOVE = 'true';
    expect(ActionRegistry.allowed(ActionRegistry.actions.get('quick_move'), { role: 'admin', fullAccess: true })).toBe(true);
  });

  test('external action, always a card, admin only, never on the no-card list', async () => {
    expect(require('../services/intelligence-bar/action-policy.json').quick_move).toMatchObject({ kind: 'external_action', approval: 'ui_confirm', role: 'admin' });
    expect(WRITE_TWO_STEP_TOOL_NAMES.has('quick_move')).toBe(true);
    expect(require('../services/intelligence-bar/owner-direct').OWNER_DIRECT_TOOL_NAMES.has('quick_move')).toBe(false);
    expect((await propose(INPUT, { isAdmin: false })).code).toBe('permission_denied');
  });

  test('the description carries the operator\'s words', () => {
    const d = QUICK_MOVE_TOOLS[0].description;
    for (const words of ['quick move', 'push her to 3', 'rain here, move this one']) expect(d).toContain(words);
  });
});
