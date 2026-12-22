'use strict';

// Light days (owner 2026-12-21, "combine"): the clearing passes look 14 days ahead, and the nightly
// email lists each light day left and why.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const twoStop = require('../services/auto-dispatch/two-stop-clear');
const loneStop = require('../services/auto-dispatch/lone-stop-clear');
const { loadLightDayLines, lightDaysOf, whyKept } = require('../services/auto-dispatch/light-days-ahead');
const { _private: { composeNightlyAuditEmail } } = require('../services/auto-dispatch/nightly-audit-email');

const TODAY = '2026-12-21';

const entry = (id, date) => [id, {
  service: { id, technician_id: 't1', scheduled_date: date, window_start: '10:00:00', visit_id: null },
  evalResult: { kind: 'no_change', conflict: null },
}];

describe('the light-day passes look 14 days ahead', () => {
  const eligible = new Map([
    entry('one14', '2027-01-04'), entry('one15', '2027-01-05'),
    entry('a13', '2027-01-03'), entry('b13', '2027-01-03'), entry('a16', '2027-01-06'), entry('b16', '2027-01-06'),
  ]);

  test('one-stop days: day 14 is in, day 15 is out', () => {
    const keys = (today) => loneStop.groupLoneCandidateBuckets(eligible, new Set(), new Set(), new Set(), today).map(([k]) => k);
    expect(keys(TODAY)).toEqual(['t1|2027-01-04']);
    expect(keys(null)).toEqual(['t1|2027-01-04', 't1|2027-01-05']);
  });

  test('two-stop days: day 13 is in, day 16 is out', () => {
    const keys = twoStop._internals.groupCandidateBuckets(eligible, new Set(), new Set(), new Set(), TODAY).map(([k]) => k);
    expect(keys).toEqual(['t1|2027-01-03']);
  });

  test('both passes hand the run date to the window', async () => {
    const run = {
      today: TODAY, pairEligible: new Map([entry('far1', '2027-01-20'), entry('far2', '2027-01-20'), entry('far3', '2027-01-22')]),
      quarantinedIds: new Set(), claimedPairIds: new Set(), priorLoneStopClearIds: new Set(), totals: { changed: 0, failed: 0 },
      config: { mode: 'dry_run', roadCheckEnabled: true, minDayMoveDriveSavingMinutes: 6, minutesRuleSavingMinutes: 10, minutesRuleSecondMoveSavingMinutes: 15, loneStopClearMaxPerRun: 3 },
    };
    const saved = process.env.GATE_AUTO_DISPATCH_SHARED_MODEL;
    process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = 'true';
    const db = require('../models/db');
    db.mockClear();
    try {
      expect(await loneStop.runLoneStopClearPass(run, {})).toBe(0);
      expect(await twoStop.runTwoStopClearPass(run, {})).toBe(0);
    } finally {
      if (saved === undefined) delete process.env.GATE_AUTO_DISPATCH_SHARED_MODEL; else process.env.GATE_AUTO_DISPATCH_SHARED_MODEL = saved;
    }
    // A day inside the window is read from the database first; days outside it never get that far.
    expect(db).not.toHaveBeenCalled();
    expect(run.totals.failed).toBe(0);
  });
});

describe('the nightly email lists each light day left', () => {
  const stop = (id, date, extra = {}) => ({ id, scheduled_date: date, technician_id: 't1', tech: 'Adam', visit_id: null, ...extra });
  const stops = [
    stop('today', TODAY),
    stop('a', '2026-12-24'), stop('b', '2026-12-24'),
    // Four rows, three stops: two services done in one trip.
    stop('c', '2026-12-28', { visit_id: 'trip' }), stop('d', '2026-12-28', { visit_id: 'trip' }), stop('e', '2026-12-28'), stop('f', '2026-12-28'),
    // A full day, a day past the window, and a visit with no technician.
    ...['g', 'h', 'i', 'j'].map((id) => stop(id, '2026-12-30')), stop('far', '2027-01-05'), stop('none', '2026-12-26', { technician_id: null }),
  ];
  const connWith = (rows) => {
    const q = { whereIn: jest.fn(() => q), orderBy: () => q, select: async () => { if (rows instanceof Error) throw rows; return rows; } };
    return Object.assign(jest.fn(() => q), { q });
  };

  test('counts one trip once and leaves out today, full days, far days and unassigned visits', () => {
    expect(lightDaysOf(stops, TODAY).map((d) => [d.date, d.stops.size])).toEqual([['2026-12-24', 2], ['2026-12-28', 3]]);
  });

  test('says why each day stayed, once for each reason', async () => {
    const conn = connWith([
      { scheduled_service_id: 'a', action: 'skipped', reason_code: 'REMINDER_SENT_FROZEN' },
      { scheduled_service_id: 'b', action: 'no_change', reason_code: 'NO_SCORE_IMPROVEMENT' },
      { scheduled_service_id: 'c', action: 'changed', reason_code: 'RAIN_TERM_MOVED', old_scheduled_date: '2026-12-24', new_scheduled_date: '2026-12-28' },
      { scheduled_service_id: 'd', action: 'changed', reason_code: 'CHANGE_APPLIED', old_scheduled_date: '2026-12-28', new_scheduled_date: '2026-12-28' },
      { scheduled_service_id: 'e', action: 'skipped', reason_code: 'A_NEW_CODE' },
    ]);
    expect(await loadLightDayLines(conn, { scheduledStops: stops, runIds: ['r1'], todayEt: TODAY })).toEqual([
      'Thu Dec 24 (Adam, 2 stops): customer already told; no other day saves enough drive.',
      'Mon Dec 28 (Adam, 3 stops): moved there last night; got a new time last night; kept by another rule; not checked last night.',
    ]);
    expect(conn.q.whereIn).toHaveBeenCalledWith('auto_dispatch_run_id', ['r1']);
  });

  test('no run, no light day and a failed read never block the email', async () => {
    const noRun = connWith([]);
    expect(await loadLightDayLines(noRun, { scheduledStops: stops.slice(0, 2), runIds: [], todayEt: TODAY })).toEqual(['Thu Dec 24 (Adam, 1 stop): not checked last night.']);
    expect(noRun).not.toHaveBeenCalled();
    expect(await loadLightDayLines(noRun, { scheduledStops: [], runIds: ['r1'], todayEt: TODAY })).toEqual([]);
    expect(await loadLightDayLines(connWith(new Error('down')), { scheduledStops: stops, runIds: ['r1'], todayEt: TODAY })).toEqual([]);
    expect(whyKept(null)).toBe('not checked last night');
  });

  test('the section is in the text and the page, and is left out when no light day is left', () => {
    const base = { todayEt: TODAY, run: { status: 'completed' }, moves: [], overlaps: [] };
    const mail = composeNightlyAuditEmail({ ...base, lightDayLines: ['Thu Dec 24 (Adam, 2 stops): customer already told.'] });
    expect(mail.text).toContain('Light Days Ahead (1):\n- Thu Dec 24 (Adam, 2 stops): customer already told.');
    expect(mail.html).toContain('<h3>Light Days Ahead (1)</h3>\n<ul><li>Thu Dec 24 (Adam, 2 stops): customer already told.</li></ul>');
    expect(mail.issueCount).toBe(0);
    const none = composeNightlyAuditEmail(base);
    expect(none.text + none.html).not.toContain('Light Days Ahead');
  });
});
