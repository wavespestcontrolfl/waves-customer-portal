'use strict';

jest.mock('../services/sms-template-renderer', () => ({
  renderSmsTemplate: jest.fn(async (key, vars) => {
    if (key === 'appointment_series_rescheduled') {
      return `Hi ${vars.first_name}, your recurring Waves visits now start ${vars.start_date}${vars.window_text}.\n\nYou'll get a reminder before each visit.`;
    }
    if (key === 'appointment_rescheduled') {
      return `Hi ${vars.first_name}, your ${vars.service_type} with Waves is now ${vars.day}, ${vars.date}, ${vars.window}.\n\n${vars.different_time_line}`;
    }
    return null;
  }),
}));

jest.mock('../services/day-only-move-notice', () => ({
  DAY_RESCHEDULED_KEY: 'appointment_rescheduled_day_v1',
  DAY_SERIES_KEYS: {
    appointment_series_rescheduled: 'appointment_series_rescheduled_day_v1',
    appointment_recurring_placement_confirmed: 'appointment_recurring_placement_confirmed_day_v1',
  },
  renderDayRow: jest.fn(async (key, vars) => {
    if (key === 'appointment_series_rescheduled_day_v1') {
      return `Hi ${vars.first_name}, your recurring Waves visits now start ${vars.start_date}.\n\nWe'll text the arrival window the day before each visit.`;
    }
    if (key === 'appointment_rescheduled_day_v1') {
      return `Hi ${vars.first_name}, your Waves ${vars.service_type} is now ${vars.day}, ${vars.date}. We'll text your arrival window the day before.\n\n${vars.different_time_line}`;
    }
    return null;
  }),
}));

jest.mock('../services/reschedule-link', () => ({
  buildRescheduleLink: jest.fn(async () => ({ url: 'https://portal.wavespestcontrol.com/r/abc' })),
  smsLineFor: (url) => (url ? `Reschedule here: ${url}\n\n` : ''),
  dayOnlyLineFor: (url) => (url ? `Need a different day or a set time? ${url}\n\n` : 'Need a different day or a set time? Reply here or call.\n\n'),
  RESCHEDULED_REPLY_LINE: 'Need a different time? Reply here.',
}));

jest.mock('../services/appointment-reminders', () => ({
  smsServiceLabelStored: jest.fn((v) => v),
  renderConfirmationBody: jest.fn(async ({ firstName, serviceLabel, day, date, dayOnly, ladder, previewOverrides }) => {
    if (ladder) {
      ladder.templateKey = dayOnly ? 'appointment_confirmation_day_v2' : 'appointment_confirmation_v2';
      if (dayOnly) ladder.dayOnly = true;
    }
    if (dayOnly) {
      return `Hi ${firstName}, your Waves ${serviceLabel} is booked for ${day}, ${date}. We'll text your arrival window the day before.\n\n${previewOverrides.appointmentLine}`;
    }
    return `Hi ${firstName}, your Waves ${serviceLabel} is booked for ${day}, ${date}, ${previewOverrides.window}.\n\n${previewOverrides.appointmentLine}`;
  }),
}));

const { renderSmsTemplate } = require('../services/sms-template-renderer');
const { renderDayRow } = require('../services/day-only-move-notice');
const { buildRescheduleLink } = require('../services/reschedule-link');
const AppointmentReminders = require('../services/appointment-reminders');
const {
  applyGuardedSeriesCopy,
  buildSaveSmsPreview,
  dedupeStrandedSeriesConfirmations,
  recoverStrandedConfirmations,
} = require('../services/save-sms-preview');

function makeSeriesConn(scheduledRows, { stampedBatches = [], visitMembers = [], reminderServiceType = null } = {}) {
  return (table) => {
    const clean = String(table).split(/\s+/)[0];
    if (clean === 'scheduled_services') {
      const chain = {
        leftJoin: () => chain,
        whereIn: () => ({ select: async () => scheduledRows }),
        where: (cond) => ({
          first: async () => scheduledRows[0] || null,
          whereNotIn: () => ({ select: async () => (cond?.visit_id ? visitMembers : scheduledRows) }),
        }),
      };
      return chain;
    }
    if (clean === 'appointment_reminders') {
      const filters = {};
      let moveHoldNull = false;
      const chain = {
        where: (cond) => { Object.assign(filters, cond); return chain; },
        whereNull: (col) => { if (col === 'move_hold_until') moveHoldNull = true; return chain; },
        first: async () => (reminderServiceType ? { service_type: reminderServiceType } : null),
        update: async (patch) => {
          stampedBatches.push({ filters: { ...filters }, moveHoldNull, patch });
          return 1;
        },
      };
      return chain;
    }
    return { where: () => ({ first: async () => null }) };
  };
}

describe('save-sms-preview & GATE_SAVE_TIME_PROMISE_GUARD', () => {
  const prevGate = process.env.GATE_SAVE_TIME_PROMISE_GUARD;

  afterEach(() => {
    jest.clearAllMocks();
    if (prevGate === undefined) delete process.env.GATE_SAVE_TIME_PROMISE_GUARD;
    else process.env.GATE_SAVE_TIME_PROMISE_GUARD = prevGate;
  });

  test('applyGuardedSeriesCopy preserves gate-OFF fallback, custom edits, and placement notices', () => {
    const seeded = "Hi Alex, your recurring Waves visits now start Sunday, Dec 20.\n\nWe'll text the arrival window the day before each visit.";
    delete process.env.GATE_SAVE_TIME_PROMISE_GUARD;
    expect(applyGuardedSeriesCopy(seeded, 'appointment_series_rescheduled')).toBe(seeded);

    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const updated = applyGuardedSeriesCopy(seeded, 'appointment_series_rescheduled');
    expect(updated).toContain('your next Waves visit is now Sunday, Dec 20.');
    expect(updated).toContain("We'll text your arrival window the day before each visit.");
    expect(updated).not.toContain('now start');

    const custom = 'Hi Alex, custom recurring notice for Sunday, Dec 20.';
    expect(applyGuardedSeriesCopy(custom, 'appointment_series_rescheduled')).toBe(custom);
    expect(applyGuardedSeriesCopy(seeded, 'appointment_recurring_placement_confirmed')).toBe(seeded);
  });

  test('buildSaveSmsPreview uses audit:false, live reschedule-link helpers, and honors disabled templates', async () => {
    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const now = new Date('2026-12-18T22:22:00Z');
    const agreed = await buildSaveSmsPreview(null, {
      kind: 'series_move', firstName: 'Alex', serviceType: 'Quarterly Pest Control Service',
      date: '2026-12-20', originalDate: '2026-12-10', windowStart: '13:00',
      timePromiseMode: 'agreed_time', reminder24hOn: true,
    }, now);

    expect(agreed.dayOnly).toBe(false);
    expect(agreed.locksTime).toBe(true);
    expect(agreed.body).toContain('your next Waves visit is now Sunday, Dec 20, 1:00 PM - 3:00 PM');
    expect(renderSmsTemplate).toHaveBeenCalledWith(
      'appointment_series_rescheduled', expect.any(Object), expect.any(Object), { audit: false },
    );

    // Single move with reply-only link fallback (buildRescheduleLink returns null URL)
    buildRescheduleLink.mockResolvedValueOnce({ url: null });
    const singleReplyOnly = await buildSaveSmsPreview(null, {
      kind: 'move', serviceId: 'svc-1', firstName: 'Alex', serviceType: 'Quarterly Pest Control Service',
      date: '2026-12-20', originalDate: '2026-12-10', windowStart: '13:00',
      timePromiseMode: 'agreed_time', reminder24hOn: true,
    }, now);
    expect(singleReplyOnly.body).toContain('Need a different time? Reply here.');

    // Move into self-serve cutoff (inside 2h before start) suppresses reschedule link even if buildRescheduleLink would return one
    const insideCutoff = await buildSaveSmsPreview(null, {
      kind: 'move', serviceId: 'svc-1', firstName: 'Alex', serviceType: 'Quarterly Pest Control Service',
      date: '2026-12-18', originalDate: '2026-12-10', windowStart: '18:00',
      timePromiseMode: 'agreed_time', reminder24hOn: true,
    }, now);
    expect(insideCutoff.body).toContain('Need a different time? Reply here.');

    // Grouped visit member moving from 11:00 -> 13:00 while earliest member is 10:00 previews 12:00-2:00 PM landed stop window
    // and prefers add-on-inclusive appointment_reminders.service_type over the raw primary name
    const groupedConn = makeSeriesConn(
      [{ id: 'svc-2', customer_id: 'c1', service_type: 'Mosquito', scheduled_date: '2026-12-10', window_start: '11:00', visit_id: 'v-1', status: 'confirmed' }],
      { visitMembers: [{ window_start: '10:00' }, { window_start: '11:00' }], reminderServiceType: 'Pest Control & Mosquito' },
    );
    const grouped = await buildSaveSmsPreview(groupedConn, {
      kind: 'move', serviceId: 'svc-2', firstName: 'Alex', serviceType: 'Mosquito',
      date: '2026-12-20', originalDate: '2026-12-10', windowStart: '13:00',
      timePromiseMode: 'agreed_time', reminder24hOn: true,
    }, now);
    expect(grouped.body).toContain('12');
    expect(grouped.body).toContain('Pest Control & Mosquito');

    // Split move (comboMove:'separate') preserves the selected member's 13:00 (1 PM) start
    const splitMove = await buildSaveSmsPreview(groupedConn, {
      kind: 'move', serviceId: 'svc-2', firstName: 'Alex', serviceType: 'Mosquito',
      date: '2026-12-20', originalDate: '2026-12-10', windowStart: '13:00', comboMove: 'separate',
      timePromiseMode: 'agreed_time', reminder24hOn: true,
    }, now);
    expect(splitMove.body).toContain('1');
    expect(splitMove.body).not.toContain('12');

    // Disabled templates must NOT invent fallback copy
    renderDayRow.mockResolvedValueOnce(null);
    renderSmsTemplate.mockResolvedValueOnce(null);
    const disabled = await buildSaveSmsPreview(null, {
      kind: 'series_move', firstName: 'Alex', serviceType: 'Quarterly Pest Control Service',
      date: '2026-12-20', originalDate: '2026-12-10', windowStart: '13:00',
      timePromiseMode: 'day_only', reminder24hOn: true,
    }, now);
    expect(disabled.disabled).toBe(true);
    expect(disabled.body).toBeNull();
  });

  test('buildSaveSmsPreview for create delegates to AppointmentReminders.renderConfirmationBody with read-only previewOverrides', async () => {
    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const now = new Date('2026-12-18T22:22:00Z');
    const res = await buildSaveSmsPreview(null, {
      kind: 'create', firstName: 'Alex', serviceType: 'Quarterly Pest Control Service',
      date: '2026-12-22', windowStart: '10:00', timePromiseMode: 'day_only', reminder24hOn: true,
    }, now);
    expect(AppointmentReminders.renderConfirmationBody).toHaveBeenCalledWith(expect.objectContaining({
      scheduledServiceId: null,
      dayOnly: true,
      time: '10:00 AM',
      rescheduleLine: 'Reschedule here: portal.wavespestcontrol.com/l/your-link\n\n',
      previewOverrides: expect.objectContaining({
        appointmentLine: expect.stringContaining('portal.wavespestcontrol.com/l/your-link'),
      }),
    }));
    expect(res.templateKey).toBe('appointment_confirmation_day_v2');
    expect(res.dayOnly).toBe(true);
  });

  test('dedupeStrandedSeriesConfirmations suppresses sibling bursts ONLY after winner actually delivers (never suppresses single stranded parent)', async () => {
    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const rows = [
      { id: 'svc-dec', is_recurring: true, recurring_parent_id: null, scheduled_date: '2026-12-08', rem_id: 'rem-dec', rem_appointment_time: '2026-12-08T14:00:00Z', rem_updated_at: '2026-12-01T20:00:00Z' },
      { id: 'svc-mar', is_recurring: true, recurring_parent_id: 'svc-dec', scheduled_date: '2027-03-09', rem_id: 'rem-mar', rem_appointment_time: '2027-03-09T14:00:00Z', rem_updated_at: '2026-12-01T20:00:00Z' },
      { id: 'svc-jun', is_recurring: true, recurring_parent_id: 'svc-dec', scheduled_date: '2027-06-08', rem_id: 'rem-jun', rem_appointment_time: '2027-06-08T14:00:00Z', rem_updated_at: '2026-12-01T20:00:00Z' },
      { id: 'svc-one', is_recurring: false, recurring_parent_id: null, scheduled_date: '2026-12-12' },
    ];
    const now = new Date('2026-12-01T21:45:00Z');
    const logger = { info: jest.fn(), error: jest.fn() };

    // 1. Single stranded parent (e.g., children had sendConfirmation:false) MUST ALWAYS send
    const lone = await dedupeStrandedSeriesConfirmations(makeSeriesConn([rows[0]]), ['svc-dec'], now);
    expect(lone.toSendIds).toEqual(['svc-dec']);
    expect(lone.toStampOnlyIds).toEqual([]);

    // 2. Quiet hours / move hold / failed delivery: sendConfirmationFn returns false -> siblings MUST stay pending
    const quietStamps = [];
    const quietSend = jest.fn(async () => false);
    await recoverStrandedConfirmations(makeSeriesConn(rows, { stampedBatches: quietStamps }), ['svc-mar', 'svc-dec', 'svc-jun', 'svc-one'], now, quietSend, logger);
    expect(quietSend).toHaveBeenCalledTimes(2);
    expect(quietStamps).toEqual([]);

    // 3. Daytime delivery succeeds (sendConfirmationFn returns true) -> batch siblings ARE suppressed with version fences
    const sentStamps = [];
    const realSend = jest.fn(async () => true);
    await recoverStrandedConfirmations(makeSeriesConn(rows, { stampedBatches: sentStamps }), ['svc-mar', 'svc-dec', 'svc-jun', 'svc-one'], now, realSend, logger);
    expect(realSend).toHaveBeenCalledTimes(2);
    expect(sentStamps).toHaveLength(2);
    expect(sentStamps.map((s) => s.filters.scheduled_service_id)).toEqual(['svc-mar', 'svc-jun']);
    expect(sentStamps[0].moveHoldNull).toBe(true);
    expect(sentStamps[0].filters.id).toBe('rem-mar');
    expect(sentStamps[0].filters.updated_at).toBe('2026-12-01T20:00:00Z');

    // 3b. Independently re-armed reschedule notices (move_hold_until or updated_at > created_at + 5s) are NEVER suppressed
    const reschedRows = [
      { id: 'svc-r1', is_recurring: true, recurring_parent_id: null, scheduled_date: '2026-12-08', status: 'rescheduled', move_hold_until: null, rem_created_at: '2026-12-01T10:00:00Z', rem_updated_at: '2026-12-02T10:00:00Z' },
      { id: 'svc-r2', is_recurring: true, recurring_parent_id: 'svc-r1', scheduled_date: '2027-03-09', status: 'confirmed', move_hold_until: '2026-12-01T21:00:00Z', rem_created_at: '2026-12-01T10:00:00Z', rem_updated_at: '2026-12-01T10:00:00Z' },
    ];
    const reschedPlan = await dedupeStrandedSeriesConfirmations(makeSeriesConn(reschedRows), ['svc-r1', 'svc-r2'], now);
    expect(reschedPlan.toSendIds).toEqual(['svc-r1', 'svc-r2']);
    expect(reschedPlan.toStampOnlyIds).toEqual([]);

    // 4. Gate OFF is a no-op
    delete process.env.GATE_SAVE_TIME_PROMISE_GUARD;
    const off = await dedupeStrandedSeriesConfirmations(null, ['a', 'b']);
    expect(off.toSendIds).toEqual(['a', 'b']);
    expect(off.toStampOnlyIds).toEqual([]);
  });
});
