'use strict';

/** The nightly audit checks the online date pickers: what each pick costs in driving, and what would have been better (owner 2026-12-29). */
const logger = require('../services/logger');
const { _private, runAutoDispatchAuditEmail } = require('../services/auto-dispatch/nightly-audit-email');
const { runPickerCheck } = require('../services/auto-dispatch/picker-audit');

const TODAY = '2026-12-29';
const NOW = new Date('2026-12-29T09:41:00Z');
const data = (over = {}) => ({
  todayEt: TODAY, run: { id: 'r1', status: 'completed', total_evaluated: 0, total_skipped: 0, total_failed: 0 }, skipReasons: [], stayReasons: [],
  moves: [], repackMoves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [], ...over,
});
const compose = (pickerCheck) => _private.composeNightlyAuditEmail(data({ pickerCheck }));
const slot = (date, start_time, detour_minutes) => ({ date, start_time, detour_minutes });
const pickOf = (over = {}) => ({
  id: 'v1', customer_id: 'c1', technician_id: 't1', scheduled_date: '2027-01-04', window_start: '10:00:00', first_name: 'Pat', last_name: 'Zq', city: 'Parrish',
  lat: 27.5, lng: -82.4, from: 'estimate', ...over,
});
const result = (over = {}) => ({ pick: pickOf(), picked: slot('2027-01-04', '10:00', 24), compared: true, best: null, move: null, tried: 0, cut: false, ...over });
const ROOM = { checked: 15, found: 1, timedOut: 3, moved: 2 };
const MOVE = { other: pickOf({ first_name: 'Sam', city: 'Palmetto', scheduled_date: '2027-01-06' }), spot: slot('2027-01-06', '09:00', 4), next: slot('2027-01-07', '13:00', 2), savingMin: 31 };

// A database whose reads answer by table; `scheduled_services as s` answers the booked read, then the moved read.
const connFor = ({ booked = [], moved = [] }) => {
  let visitReads = 0;
  const conn = (table) => {
    const rows = table === 'scheduled_services as s' ? [booked, moved][visitReads++] : [];
    const q = { select: async () => rows, first: async () => (table === 'reschedule_log' ? { n: '2' } : { checked: 15, found: 1, timed_out: 3 }) };
    for (const m of ['join', 'leftJoin', 'whereNotExists', 'whereNull', 'whereNotNull', 'whereIn', 'where', 'countDistinct']) q[m] = () => q;
    return q;
  };
  conn.raw = (sql) => sql;
  return conn;
};
const listing = (slots) => ({ days: slots.map((s) => ({ date: s.date, slots: [s] })) });
const deps = (slots, listed = slots) => ({ find: jest.fn(async () => ({ slots })), build: jest.fn(async () => listing(listed)), loadClosed: async () => new Set(['2027-01-05']), loadSnapshot: async () => ({ degraded: false, stops: [], days: [], rawRows: [] }) });

describe('nightly picker check', () => {
  afterEach(() => jest.restoreAllMocks());

  test('the email says what each pick costs, the better time, the move worth making and what make-room did', () => {
    const email = compose({ picks: [result({ best: slot('2027-01-05', '13:00', 6), move: MOVE, tried: 8 }), result({ tried: 2 }), result({ picked: null, compared: false })], makeRoom: ROOM, movesChecked: true });
    for (const line of [
      'Online date picks (last 24 hours): 3. 1 took a time within 10 min of the best one open; 1 could have saved 10 min or more at another open time; 1 could not be measured.',
      'Pat Zq (Parrish), estimate: picked Mon Jan 4 10 AM, which adds 24 min of driving. Best time still open: Tue Jan 5 1 PM, adds 6 min.',
      'Moving Sam Zq (Palmetto) from Wed Jan 6 to Thu Jan 7 1 PM would open Wed Jan 6 9 AM for Pat Zq (Parrish) and save 31 min in total. Nothing was moved.',
      'Tried moving another visit 10 times; it would have opened a better spot for 1 of the picks.',
      'Making room for online bookings: 15 estimate lists checked, a spot found on 1, out of time on 3; 2 visits moved later the same day.',
    ]) {
      expect(email.text.split('\n')).toContain(line);
      expect(email.html).toContain(`<p>${line}</p>`);
    }
    expect(email.issues).toEqual([]);
  });

  test('no picks, a failed check and an unfinished check each say so', () => {
    expect(compose({ picks: [], makeRoom: ROOM, movesChecked: true }).text).toContain('Online date picks (last 24 hours): none.');
    expect(compose({ failed: true }).text).toContain('Online date picks (last 24 hours): the check did not finish tonight.');
    expect(compose({ picks: [result()], makeRoom: null, movesChecked: false }).text).toContain('The check for other visits worth moving was not completed tonight.');
    expect(compose({ picks: [result()], makeRoom: null, movesChecked: true }).text).toContain('the record could not be read');
    expect(compose(undefined).text).not.toContain('Online date picks');
  });

  test('each picker is named, services booked together are one pick, and a move the visit has since left is not one', async () => {
    const booked = [
      pickOf({ id: 'e1' }), pickOf({ id: 'e2' }),
      pickOf({ id: 'b1', customer_id: 'c2', self_booking_id: 's1', booked_source: 'direct' }),
      pickOf({ id: 'b2', customer_id: 'c3', self_booking_id: 's2', booked_source: 'reservice_link' }),
    ];
    const moved = [
      pickOf({ id: 'm1', customer_id: 'c4', new_date: '2027-01-04', new_window: '10:00:00-11:00:00' }),
      pickOf({ id: 'm2', customer_id: 'c5', new_date: '2027-01-08', new_window: '10:00:00-11:00:00' }),
    ];
    const check = await runPickerCheck(connFor({ booked, moved }), NOW, deps([]));
    expect(check.picks.map((r) => [r.pick.id, r.pick.from])).toEqual([['m1', 'reschedule'], ['e1', 'estimate'], ['b1', 'booking page'], ['b2', 're-service']]);
    expect(check.makeRoom).toEqual({ checked: 15, found: 1, timedOut: 3, moved: 2 });
  });

  test('a pick for later today is measured, against other days only, on the free clock and every hour', async () => {
    const find = deps([slot(TODAY, '15:00', 24), slot(TODAY, '16:00', 0), slot('2027-01-06', '09:00', 5)]);
    const check = await runPickerCheck(connFor({ booked: [pickOf({ scheduled_date: TODAY, window_start: '15:00:00' })] }), NOW, find);
    expect(check.picks[0]).toMatchObject({ picked: { detour_minutes: 24 }, best: { date: '2027-01-06' } });
    expect(find.find.mock.calls[0][0]).toMatchObject({ dateFrom: TODAY, providerTravel: false, slotStepMinutes: 60, everyStepStart: true });
  });

  test.each([
    ['reschedule', '2027-01-19', '2027-01-20'], ['re-service', '2027-01-12', '2027-01-13'],
    ['booking page', '2027-03-29', '2027-03-30'], ['estimate', '2027-03-29', '2027-03-30'],
  ])('a %s pick is never compared with a date its page would refuse', async (from, last, past) => {
    const pick = pickOf({ scheduled_date: last, self_booking_id: 's1', booked_source: 'direct' });
    const rows = {
      reschedule: { moved: [{ ...pick, new_date: last, new_window: '10:00:00-11:00:00' }] },
      're-service': { booked: [{ ...pick, booked_source: 'reservice_link' }] }, 'booking page': { booked: [pick] },
      estimate: { booked: [{ ...pick, self_booking_id: null }] },
    }[from];
    const run = async (...slots) => (await runPickerCheck(connFor(rows), NOW, deps([slot(last, '10:00', 24), ...slots]))).picks[0];
    expect(await run(slot(past, '09:00', 0))).toMatchObject({ pick: { from }, picked: { detour_minutes: 24 }, best: null });
    expect((await run(slot(past, '09:00', 0), slot(last, '14:00', 5))).best).toMatchObject({ date: last, start_time: '14:00' });
  });

  test('only a time the online pages would list counts, asked for free and for the whole stop', async () => {
    const wanted = slot('2027-01-07', '09:00', 6);
    const d = deps([slot('2027-01-04', '10:00', 24), slot('2027-01-06', '08:00', 0), wanted], [wanted]);
    expect((await runPickerCheck(connFor({ booked: [pickOf()] }), NOW, d)).picks[0].best).toMatchObject({ date: '2027-01-07' });
    expect(d.build.mock.calls[0][0]).toMatchObject({ paidLookups: false, allowMakeRoom: false, mintSignedOffers: false, excludeServiceIds: ['v1'], technicianId: 't1' });
  });

  test('a mosquito visit is never offered a date outside its season, nor a lawn round a date outside its round', async () => {
    const at = async (pattern, picked, other, now) => {
      const row = pickOf({ recurring_pattern: pattern, scheduled_date: picked, new_date: picked, new_window: '10:00:00-11:00:00' });
      return (await runPickerCheck(connFor({ moved: [row] }), new Date(now), deps([slot(picked, '10:00', 24), slot(other, '09:00', 2)]))).picks[0];
    };
    expect((await at('seasonal_feb_oct', '2027-10-29', '2027-11-02', '2027-10-25T09:41:00Z'))).toMatchObject({ compared: true, best: null });
    expect((await at('seasonal_feb_oct', '2027-10-27', '2027-10-29', '2027-10-25T09:41:00Z')).best).toMatchObject({ date: '2027-10-29' });
    const { leavesOwnRound } = require('../services/rebooker');
    const [from, to] = Array.from({ length: 300 }, (_, i) => [i, i + 5].map((n) => new Date(Date.UTC(2027, 1, 1 + n)).toISOString().slice(0, 10)))
      .find(([a, b]) => leavesOwnRound('lawn_rounds_9', a, b));
    const now = `${new Date(Date.parse(from) - 86400000 * 2).toISOString().slice(0, 10)}T09:41:00Z`;
    expect(await at('lawn_rounds_9', from, to, now)).toMatchObject({ compared: true, best: null });
  });

  test('a pick whose comparison did not finish is never called a good one', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const d = deps([slot('2027-01-04', '10:00', 24), slot('2027-01-06', '09:00', 2)]);
    d.build.mockRejectedValue(new Error('down'));
    const check = await runPickerCheck(connFor({ booked: [pickOf()] }), NOW, d);
    expect(check.picks[0]).toMatchObject({ picked: { detour_minutes: 24 }, compared: false, best: null });
    expect(compose(check).text).toContain('Online date picks (last 24 hours): 1. 0 took a time within 10 min of the best one open; 0 could have saved 10 min or more at another open time; 1 could not be compared with the other open times.');
  });

  test('capacity mode says other visits were not checked', async () => {
    const before = process.env.GATE_SCHEDULING_CAPACITY;
    process.env.GATE_SCHEDULING_CAPACITY = 'true';
    try {
      const check = await runPickerCheck(connFor({ booked: [pickOf()] }), NOW, deps([slot('2027-01-04', '10:00', 24)]));
      expect(check).toMatchObject({ movesChecked: false, picks: [{ tried: 0, picked: { detour_minutes: 24 } }] });
    } finally {
      if (before === undefined) delete process.env.GATE_SCHEDULING_CAPACITY; else process.env.GATE_SCHEDULING_CAPACITY = before;
    }
  });

  test('a closed day is never the better time, and a difference under 10 minutes is not reported', async () => {
    const closed = await runPickerCheck(connFor({ booked: [pickOf()] }), NOW, deps([slot('2027-01-04', '10:00', 24), slot('2027-01-05', '13:00', 0), slot('2027-01-06', '09:00', 15)]));
    expect(closed.picks[0]).toMatchObject({ picked: { detour_minutes: 24 }, best: null });
    const better = await runPickerCheck(connFor({ booked: [pickOf()] }), NOW, deps([slot('2027-01-04', '10:00', 24), slot('2027-01-06', '09:00', 14)]));
    expect(better.picks[0].best).toMatchObject({ date: '2027-01-06' });
  });

  test('a time limit or one failed route never costs the other picks or the email', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const conn = () => connFor({ booked: [pickOf(), pickOf({ id: 'v2', customer_id: 'c2' })] });
    const late = await runPickerCheck(conn(), NOW, { ...deps([]), budgetMs: 0 });
    expect(late.picks.map((r) => [r.picked, r.cut])).toEqual([[null, true], [null, true]]);
    expect(warn).not.toHaveBeenCalled();
    const one = deps([slot('2027-01-04', '10:00', 3)]);
    one.find.mockRejectedValueOnce(new Error('Pat Zq route failed'));
    const check = await runPickerCheck(conn(), NOW, one);
    expect(check.picks.map((r) => Boolean(r.picked))).toEqual([false, true]);
    expect(await runPickerCheck(() => { throw new Error('down'); }, NOW)).toEqual({ failed: true });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('Pat');
  });

  test('the check runs only when the email is written, and logs counts without a name', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const pickerCheck = deps([slot('2027-01-04', '10:00', 24), slot('2027-01-06', '09:00', 6)]);
    const opts = {
      force: true, nowDate: NOW, db: connFor({ booked: [pickOf()] }), runPlanner: async () => ({ status: 'off' }), pickerCheck,
      supersedePriorAlerts: async () => 0, stampSentToday: async () => {}, to: 'audit@example.invalid', sendgrid: { sendOne: jest.fn(async () => ({})) },
    };
    await runAutoDispatchAuditEmail({ ...opts, loadData: async () => data({ run: { status: 'running' } }) });
    expect(pickerCheck.find).not.toHaveBeenCalled();
    await runAutoDispatchAuditEmail({ ...opts, loadData: async () => data() });
    expect(pickerCheck.find).toHaveBeenCalledTimes(1);
    const line = info.mock.calls.map((c) => c[0]).find((m) => m.includes(' picks '));
    expect(line).toBe(`[auto-dispatch-audit] picks ${TODAY}: {"failed":false,"picks":1,"measured":1,"compared":1,"better_open":1,"better_with_move":0,"moves_tried":0,"cut":0,"moves_checked":true,"make_room":{"checked":15,"found":1,"timedOut":3,"moved":2}}`);
  });
});
