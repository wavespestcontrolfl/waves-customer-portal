'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  manualSmsPromisesTimeForDate,
  loadManualSmsTimePromiseIds,
  EXCLUDED_SMS_STATUSES,
} = require('../services/auto-dispatch/manual-sms-lock');
const { loadSentReminder24hIds } = require('../services/auto-dispatch/route-tiers');
const {
  planDay,
  countIllegalOverlaps,
  OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN,
} = require('../services/day-replan/planner');
const { finalVerdict } = require('../services/day-replan/app-sim');
const { _internals: applyInternals } = require('../services/day-replan/apply');
const nightlyAuditEmail = require('../services/auto-dispatch/nightly-audit-email');

const HQ = { lat: 27.4331, lng: -82.4057 };
const H = (hr) => hr * 60;

describe('1. Manual staff SMS time-promise guard ($0 deterministic)', () => {
  test('matches explicit dates + time windows and rejects other dates', () => {
    const msg = 'Hi Alex, we moved your pest visit to Thursday, December 10, between 12:00 PM and 2:00 PM.';
    expect(manualSmsPromisesTimeForDate(msg, '2026-12-10', '2026-12-02T13:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(msg, '2026-12-11', '2026-12-02T13:00:00Z')).toBe(false);

    const abbr = 'We can treat inside and out on Thursday, Dec 17, between 2 and 4 PM.';
    expect(manualSmsPromisesTimeForDate(abbr, '2026-12-17', '2026-11-17T22:25:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(abbr, '2026-12-08', '2026-11-17T22:25:00Z')).toBe(false);

    const slash = 'We moved the property to Mon 12/7 (4-6 PM arrival).';
    expect(manualSmsPromisesTimeForDate(slash, '2026-12-07', '2026-12-05T14:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(slash, '2026-12-11', '2026-12-05T14:00:00Z')).toBe(false);

    const ordinal = 'Hey Jordan, does 9 AM work for you on the 17th?';
    expect(manualSmsPromisesTimeForDate(ordinal, '2026-12-17', '2026-12-03T21:13:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate(ordinal, '2026-12-18', '2026-12-03T21:13:00Z')).toBe(false);
  });

  test('resolves today/tomorrow in America/New_York and enforces weekday + 14-day horizon', () => {
    // 2026-12-09T03:00:00Z is 2026-12-08 22:00 ET -> "tomorrow" is 2026-12-09 ET
    const lateEveningUtc = '2026-12-09T03:00:00Z';
    expect(manualSmsPromisesTimeForDate('See you tomorrow between 9 and 11 AM.', '2026-12-09', lateEveningUtc)).toBe(true);
    expect(manualSmsPromisesTimeForDate('See you tomorrow between 9 and 11 AM.', '2026-12-10', lateEveningUtc)).toBe(false);

    expect(manualSmsPromisesTimeForDate('We can come Thursday around 2.', '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate('We can come Thursday around 2.', '2026-12-09', '2026-12-07T15:00:00Z')).toBe(false);
    expect(manualSmsPromisesTimeForDate('We can come Thursday around 2.', '2026-12-24', '2026-12-07T15:00:00Z')).toBe(false);
    // "today" in greeting must not short-circuit a weekday promise later in the same message
    expect(manualSmsPromisesTimeForDate("Thanks for calling today. We'll arrive Thursday at 2 PM.", '2026-12-10', '2026-12-07T15:00:00Z')).toBe(true);
    expect(manualSmsPromisesTimeForDate("Thanks for calling today. We'll arrive Thursday at 2 PM.", '2026-12-09', '2026-12-07T15:00:00Z')).toBe(false);
  });

  test('unit guard ignores durations, distances, greetings, and non-time chat', () => {
    const cases = [
      'Hold off on watering after 2 days if possible.',
      'Hit the turf with herbicide, lay off the water for 48 hrs.',
      'Spreader broadcast variation is 8 to 12 feet.',
      'Good morning! Sending that estimate later this afternoon.',
      'Great, thank you!',
      '👍',
    ];
    for (const body of cases) {
      expect(manualSmsPromisesTimeForDate(body, '2026-12-10', '2026-12-07T14:00:00Z')).toBe(false);
    }
  });

  test('loadManualSmsTimePromiseIds batches by customer, excludes failed/rain_out_pick, and fails CLOSED on DB error', async () => {
    const captured = { whereNotIn: [], whereRaw: [], selectCount: 0 };
    const makeConn = (rows, fail = false) => () => {
      const q = {
        whereIn: () => q,
        where: () => q,
        whereNotIn: (col, vals) => { captured.whereNotIn.push([col, vals]); return q; },
        whereNotNull: () => q,
        whereRaw: (sql) => { captured.whereRaw.push(sql); return q; },
        select: async () => {
          captured.selectCount += 1;
          if (fail) throw new Error('sms_log unavailable');
          return rows;
        },
      };
      return q;
    };

    const visits = [
      { id: 'v1', customer_id: 'c1' },
      { id: 'v2', customer_id: 'c2' },
    ];
    const locked = await loadManualSmsTimePromiseIds(
      makeConn([
        { customer_id: 'c1', message_body: 'We moved your visit to Thursday, December 10, between 12:00 PM and 2:00 PM.', created_at: '2026-12-02T13:00:00Z' },
        { customer_id: 'c2', message_body: 'Thanks!', created_at: '2026-12-05T13:00:00Z' },
      ]),
      visits,
      '2026-12-10',
      new Date('2026-12-08T09:40:00Z'),
    );
    expect([...locked]).toEqual(['v1']);
    expect(captured.selectCount).toBe(1);
    expect(captured.whereNotIn).toContainEqual(['status', EXCLUDED_SMS_STATUSES]);
    expect(captured.whereRaw.some((s) => s.includes("rain_out_pick%"))).toBe(true);
    expect(captured.whereRaw.some((s) => s.includes('human_authored'))).toBe(true);

    // Fail closed when DB throws: every visit stays locked
    const closed = await loadManualSmsTimePromiseIds(makeConn([], true), visits, '2026-12-10', new Date('2026-12-08T09:40:00Z'));
    expect([...closed].sort()).toEqual(['v1', 'v2']);
  });
});

describe('2. Shared suppressed_by_sibling 24h-reminder helper & transactional batching', () => {
  const makeReminderConn = (firstRows, ownerRows) => {
    let call = 0;
    return () => {
      const q = {
        whereIn: () => q,
        where: () => q,
        select: async () => {
          call += 1;
          return call === 1 ? firstRows : ownerRows;
        },
      };
      return q;
    };
  };

  test('unfreezes suppressed co-visit when deliverable owner has not sent, freezes when owner sent, and fails closed on orphans', async () => {
    const slot = '2026-12-10T13:00:00.000Z';
    const placeholder = {
      scheduled_service_id: 'covisit-sub', customer_id: 'cust-co', appointment_time: slot,
      reminder_24h_sent: true, suppressed_by_sibling: true,
    };

    // Owner unsent -> unfrozen
    const unsent = await loadSentReminder24hIds(
      makeReminderConn([placeholder], [{ customer_id: 'cust-co', appointment_time: slot, reminder_24h_sent: false }]),
      ['covisit-sub'],
    );
    expect(unsent.has('covisit-sub')).toBe(false);

    // Owner sent -> frozen
    const sent = await loadSentReminder24hIds(
      makeReminderConn([placeholder], [{ customer_id: 'cust-co', appointment_time: slot, reminder_24h_sent: true }]),
      ['covisit-sub'],
    );
    expect(sent.has('covisit-sub')).toBe(true);

    // Orphaned suppressed row (no deliverable owner row exists) -> fails closed (frozen)
    const orphan = await loadSentReminder24hIds(makeReminderConn([placeholder], []), ['covisit-sub']);
    expect(orphan.has('covisit-sub')).toBe(true);

    // Cancelled unsent owner cannot unlock a suppressed placeholder -> fails closed (frozen)
    const cancelledOwner = await loadSentReminder24hIds(
      makeReminderConn([placeholder], [{ customer_id: 'cust-co', appointment_time: slot, reminder_24h_sent: false, cancelled: true }]),
      ['covisit-sub'],
    );
    expect(cancelledOwner.has('covisit-sub')).toBe(true);

    // Unreadable appointment_time with reminder_24h_sent=true -> fails closed
    const badTime = await loadSentReminder24hIds(
      makeReminderConn([{ ...placeholder, appointment_time: 'not-a-date' }], []),
      ['covisit-sub'],
    );
    expect(badTime.has('covisit-sub')).toBe(true);
  });

  test('preloadRecheckSets batches reminder + manual-SMS reads once for all moved visits', async () => {
    const loadReminder24hSent = jest.fn(async () => new Set());
    const loadManualSmsTimePromiseIds = jest.fn(async () => new Set(['m2']));
    const trx = (table) => ({
      whereIn: () => ({
        select: async () => (table === 'scheduled_services'
          ? [{ id: 'm1', customer_id: 'c1' }, { id: 'm2', customer_id: 'c2' }, { id: 'm3', customer_id: 'c3' }]
          : []),
      }),
    });
    const pre = await applyInternals.preloadRecheckSets(
      trx,
      { loadReminder24hSent, loadManualSmsTimePromiseIds, now: () => new Date('2026-12-08T09:40:00Z') },
      { moveIds: ['m1', 'm2', 'm3'], dateStr: '2026-12-10' },
    );
    expect(loadReminder24hSent).toHaveBeenCalledTimes(1);
    expect(loadManualSmsTimePromiseIds).toHaveBeenCalledTimes(1);
    expect(pre.manualSmsLocked.has('m2')).toBe(true);
  });
});

describe('3. Same-day overlap clearing in day-replan planner + appSim', () => {
  const stop = (id, hour, { movable = true, workMin = 30, slotWidthMin = 60, shareable = true, lng = HQ.lng + 0.01 } = {}) => ({
    id, lat: HQ.lat, lng, slotStartMin: H(hour), slotWidthMin, workMin, movable, shareable, pref: null,
  });

  test('countIllegalOverlaps matches step() occupancy rules for maxPerHour 1 and 2', () => {
    const s9a = stop('a', 9);
    const s9b = stop('b', 9);
    const s10 = stop('c', 10);
    // Adjacent 9 AM and 10 AM never count as overlapping
    expect(countIllegalOverlaps([s9a, s10], { a: H(9), c: H(10) }, 1)).toBe(0);
    // Two stops at 9 AM: illegal under maxPerHour=1, legal under maxPerHour=2
    expect(countIllegalOverlaps([s9a, s9b], { a: H(9), b: H(9) }, 1)).toBe(1);
    expect(countIllegalOverlaps([s9a, s9b], { a: H(9), b: H(9) }, 2)).toBe(0);
    // Three shareable stops at 9 AM under maxPerHour=2 => 1 illegal overlap
    const s9c = stop('d', 9);
    expect(countIllegalOverlaps([s9a, s9b, s9c], { a: H(9), b: H(9), d: H(9) }, 2)).toBe(1);
    // Unshareable + shareable at 9 AM under maxPerHour=2 => 1 illegal overlap (symmetric in both orders)
    const big = stop('big', 9, { slotWidthMin: 90, workMin: 90, shareable: false });
    expect(countIllegalOverlaps([s9a, big], { a: H(9), big: H(9) }, 2)).toBe(1);
    expect(countIllegalOverlaps([big, s9a], { a: H(9), big: H(9) }, 2)).toBe(1);
  });

  test('clears a 9 AM overlap with +6 min drive (rejected by normal floor, accepted as overlap_cleared with 1 stop moved)', () => {
    const stops = [
      stop('locked8', 8, { movable: false, workMin: 40, slotWidthMin: 60, lng: HQ.lng + 0.005 }),
      stop('locked9', 9, { movable: false, workMin: 30, slotWidthMin: 30, lng: HQ.lng + 0.01 }),
      stop('flex9', 9, { movable: true, workMin: 40, slotWidthMin: 60, lng: HQ.lng + 0.02 }),
      stop('locked12', 12, { movable: false, workMin: 40, slotWidthMin: 60, lng: HQ.lng + 0.03 }),
    ];
    // 10 AM (locked9->flex9) adds +6 min drive vs current; 1 PM (locked12->flex9) is far (+25 min).
    const legMin = (a, b) => {
      if (a.id === 'locked9' && b.id === 'flex9') return 16;
      if (a.id === 'locked12' && b.id === 'flex9') return 35;
      return 10;
    };

    const normal = planDay({ stops, origin: HQ, departureMin: H(8), legMin });
    expect(normal.accepted).toBe(false);
    expect(normal.reason).toBe('saving_below_floor');

    const cleared = planDay({
      stops, origin: HQ, departureMin: H(8), legMin,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(cleared.accepted).toBe(true);
    expect(cleared.reason).toBe('overlap_cleared');
    expect(cleared.currentOverlaps).toBe(1);
    expect(cleared.plannedOverlaps).toBe(0);
    expect(cleared.changes).toEqual([{ id: 'flex9', fromMin: H(9), toMin: H(10) }]);
  });

  test('overlap mode ranks fewest changed stops ahead of small drive savings (prevents multi-stop churn)', () => {
    const stops = [
      stop('locked9', 9, { movable: false, lng: HQ.lng + 0.01 }),
      stop('clash9', 9, { movable: true, lng: HQ.lng + 0.02 }),
      stop('mid11', 11, { movable: true, lng: HQ.lng + 0.15 }),
      stop('far13', 13, { movable: true, lng: HQ.lng + 0.03 }),
    ];
    // Moving only clash9 (9->10) has 1 change; reshuffling mid11/far13 too saves ~3 min but has 3 changes
    const legMin = (a, b) => Math.round(Math.abs((a.lng || HQ.lng) - (b.lng || HQ.lng)) * 30);
    const res = planDay({
      stops, origin: HQ, departureMin: H(8), legMin,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(res.accepted).toBe(true);
    expect(res.reason).toBe('overlap_cleared');
    expect(res.changes).toHaveLength(1);
    expect(res.changes[0].id).toBe('clash9');
  });

  test('in-budget 2-change overlap repair beats an over-budget 1-change route (return leg included)', () => {
    const stops = [
      stop('locked8', 8, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
      stop('locked9', 9, { movable: false, workMin: 30, lng: HQ.lng + 0.01 }),
      stop('clash9', 9, { movable: true, workMin: 30, lng: HQ.lng + 0.02 }),
      stop('flex10', 10, { movable: true, workMin: 30, lng: HQ.lng + 0.03 }),
    ];
    // Current order [locked8, locked9, clash9, flex10]: total drive = 5+5+5+5+5 = 25.
    // 1-change order [locked8, locked9, flex10, clash9] puts clash9 last with a huge return leg (25) -> drive = 5+5+5+5+25 = 45 (+20, OVER +15 cap).
    // 2-change order [locked8, locked9, clash9(10), flex10(11)] keeps flex10 last with return leg 5 -> drive = 25 (+0, IN budget).
    const legMin = (a, b) => {
      if (a.id === 'clash9' && b === HQ) return 25;
      return 5;
    };
    const res = planDay({
      stops, origin: HQ, departureMin: H(8), legMin,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(res.accepted).toBe(true);
    expect(res.reason).toBe('overlap_cleared');
    expect(res.best.driveMin).toBeLessThanOrEqual(res.current.driveMin + OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN);
    expect(res.changes.map((c) => c.id).sort()).toEqual(['clash9', 'flex10']);
  });

  test('keeps normal accepted reason when >=10m saved, rejects fixed+fixed overlap, and enforces drive/end caps in finalVerdict', () => {
    // Fixed + fixed overlap: cannot reduce overlaps -> saving_below_floor
    const fixedPair = [stop('f1', 9, { movable: false }), stop('f2', 9, { movable: false })];
    const stuck = planDay({
      stops: fixedPair, origin: HQ, departureMin: H(8), legMin: () => 5,
      options: { overlapClearAllowanceMin: OVERLAP_CLEAR_MAX_EXTRA_DRIVE_MIN },
    });
    expect(stuck.accepted).toBe(false);

    // finalVerdict: >=10m saved keeps 'accepted'; +16m drive exceeds +15 cap -> 'app_sim_rejects'; +65m end exceeds +60 cap -> 'app_sim_rejects'
    const okDrive = finalVerdict(
      { accepted: true, reason: 'accepted', currentOverlaps: 1, plannedOverlaps: 0 },
      { current: { driveMin: 100, endMin: H(15) }, planned: { driveMin: 88, endMin: H(15), kept: true } },
      10,
      { overlapClearAllowanceMin: 15, overlapClearMaxExtraEndMin: 60, closeMin: H(17) },
    );
    expect(okDrive).toEqual({ accepted: true, reason: 'accepted', savedMin: 12 });

    const tooMuchDrive = finalVerdict(
      { accepted: true, reason: 'overlap_cleared', currentOverlaps: 1, plannedOverlaps: 0 },
      { current: { driveMin: 100, endMin: H(15) }, planned: { driveMin: 116, endMin: H(15), kept: true } },
      10,
      { overlapClearAllowanceMin: 15, overlapClearMaxExtraEndMin: 60, closeMin: H(17) },
    );
    expect(tooMuchDrive.accepted).toBe(false);
    expect(tooMuchDrive.reason).toBe('app_sim_rejects');

    const tooLateEnd = finalVerdict(
      { accepted: true, reason: 'overlap_cleared', currentOverlaps: 1, plannedOverlaps: 0 },
      { current: { driveMin: 100, endMin: H(15) }, planned: { driveMin: 105, endMin: H(16) + 5, kept: true } },
      10,
      { overlapClearAllowanceMin: 15, overlapClearMaxExtraEndMin: 60, closeMin: H(17) },
    );
    expect(tooLateEnd.accepted).toBe(false);
    expect(tooLateEnd.reason).toBe('app_sim_rejects');
  });
});

describe('4. Nightly audit email Day Replan Applied section', () => {
  test('renders applied day-replan overlap_cleared moves in text and HTML', () => {
    const composed = nightlyAuditEmail._private.composeNightlyAuditEmail({
      todayEt: '2026-12-08',
      run: { status: 'completed', total_evaluated: 90, total_skipped: 20, total_failed: 0 },
      moves: [],
      dayReplanLines: ['Sample Customer (ZoneA) (2026-12-10): 9 AM → 10 AM (overlap cleared).'],
      failures: [],
      proofreaderHolds: [],
      unexpectedSms: [],
      overlaps: [],
      splitVisits: [],
    });
    expect(composed.text).toContain('Day Replan Applied (1):');
    expect(composed.text).toContain('9 AM → 10 AM (overlap cleared).');
    expect(composed.html).toContain('<h3>Day Replan Applied (1)</h3>');
  });

  test('propagates day_replan_plans DB errors to query_failed so catch-up can retry', async () => {
    const failingConn = () => ({
      where: () => ({
        where: () => ({
          where: () => ({ select: async () => { throw new Error('day_replan_plans unreadable'); } }),
        }),
      }),
    });
    await expect(
      nightlyAuditEmail._private.loadAppliedDayReplanLines(failingConn, new Date('2026-12-08T05:00:00Z'), new Date('2026-12-09T05:00:00Z')),
    ).rejects.toThrow('day_replan_plans unreadable');
  });
});
