// move-rules.js: which candidate may move a visit (owner 2026-10-09).
const {
  moveGain, meetsDriveFloor, rankCandidates, driveSavingMinutes, mustMove,
} = require('../services/auto-dispatch/move-rules');

const CONFIG = { minDayMoveDriveSavingMinutes: 6 };
const SERVICE = { id: 's1', window_start: '13:00', recurring_dispatch_due_date: null };
const CURRENT = { is_current: true, date: '2026-12-03', start_time: '13:00', detour_minutes: 12 };
const score = (total, defaultTime = 0) => ({ total_score: total, default_time_score: defaultTime });
const dayMove = (over = {}) => ({ date: '2026-12-01', start_time: '08:00', detour_minutes: 12, ...over });
const sameDay = (over = {}) => ({ date: '2026-12-03', start_time: '08:00', detour_minutes: 12, ...over });

function rank(scored, { current = CURRENT, service = SERVICE, threshold = 15, currentScore = score(60, 0) } = {}) {
  return rankCandidates({
    service, current, currentScore, scored, threshold, config: CONFIG,
  });
}

describe('moveGain', () => {
  test('a same-day re-time leaves the default time window out of its gain too (owner 2026-10-09)', () => {
    expect(moveGain({
      service: SERVICE, current: CURRENT, currentScore: score(60, 0), cand: sameDay(), candScore: score(75, 12.5),
    })).toBe(2.5);
  });

  test('a day move leaves the default time window out on both sides', () => {
    expect(moveGain({
      service: SERVICE, current: CURRENT, currentScore: score(60, 0), cand: dayMove(), candScore: score(87.5, 12.5),
    })).toBe(15);
    expect(moveGain({
      service: SERVICE, current: CURRENT, currentScore: score(72.5, 12.5), cand: dayMove(), candScore: score(80, 0),
    })).toBe(20);
  });

  test('a time the customer set is not a default: it stays in a day move (default_time_score 0)', () => {
    expect(moveGain({
      service: SERVICE, current: CURRENT, currentScore: score(60), cand: dayMove(), candScore: score(80),
    })).toBe(20);
  });

  test('an unplaced due-date visit is ranked on its raw score', () => {
    const unplaced = { id: 's1', window_start: null, recurring_dispatch_due_date: '2026-12-03' };
    expect(moveGain({
      service: unplaced, current: { ...CURRENT, start_time: null }, currentScore: score(60, 12.5), cand: dayMove(), candScore: score(50, 0),
    })).toBe(-10);
  });
});

describe('drive floor', () => {
  test('a day move and a same-day re-time both need the configured drive saving', () => {
    expect(driveSavingMinutes(CURRENT, dayMove({ detour_minutes: 7 }))).toBe(5);
    expect(meetsDriveFloor({ current: CURRENT, cand: dayMove({ detour_minutes: 7 }), config: CONFIG })).toBe(false);
    expect(meetsDriveFloor({ current: CURRENT, cand: dayMove({ detour_minutes: 6 }), config: CONFIG })).toBe(true);
    expect(meetsDriveFloor({ current: CURRENT, cand: sameDay({ detour_minutes: 12 }), config: CONFIG })).toBe(false);
    expect(meetsDriveFloor({ current: CURRENT, cand: sameDay({ detour_minutes: 6 }), config: CONFIG })).toBe(true);
  });

  test('0 turns the floor off', () => {
    expect(meetsDriveFloor({ current: CURRENT, cand: dayMove(), config: { minDayMoveDriveSavingMinutes: 0 } })).toBe(true);
    // Off means off: a day move that adds drive is left to the score bar.
    expect(meetsDriveFloor({ current: CURRENT, cand: dayMove({ detour_minutes: 20 }), config: { minDayMoveDriveSavingMinutes: 0 } })).toBe(true);
  });

  test('a legacy grouped current placement has no detour to test, so the floor does not apply (Codex #6207 r1 P1)', () => {
    const blind = { ...CURRENT, detour_minutes: 0, detour_group_blind: true };
    expect(meetsDriveFloor({ current: blind, cand: dayMove({ detour_minutes: 3 }), config: CONFIG })).toBe(true);
    expect(meetsDriveFloor({ current: blind, cand: sameDay({ detour_minutes: 3 }), config: CONFIG })).toBe(true);
    expect(meetsDriveFloor({ current: { ...blind, detour_group_blind: undefined }, cand: dayMove({ detour_minutes: 3 }), config: CONFIG })).toBe(false);
  });
});

describe('rankCandidates', () => {
  test('the 2026-10 pattern does not move: no drive saved, gain from the default window and a lighter day', () => {
    // 395d3b82: detour 5 -> 5, +12.5 default time, +10 cluster, +5 workload.
    const current = { ...CURRENT, detour_minutes: 5 };
    const result = rank([{ cand: dayMove({ detour_minutes: 5 }), sc: score(90.31, 12.5) }], { current, currentScore: score(62.81, 0) });
    expect(result.qualifies).toBe(false);
    expect(result.gain).toBe(15);
    expect(result.floorFailed).toBe(true);
    expect(result.ranked).toEqual([]);
  });

  test('a day move that saves drive and clears the bar without the default window moves', () => {
    const cand = dayMove({ detour_minutes: 2 });
    const result = rank([{ cand, sc: score(90, 12.5) }]);
    expect(result).toMatchObject({ qualifies: true, best: cand, gain: 17.5, floorFailed: false });
  });

  test('a same-day re-time with no drive saved no longer qualifies on the default window alone', () => {
    // A 2 PM pest visit re-timed to 8 AM: +12.5 default window, +5 elsewhere, no drive saved.
    const retime = sameDay({ detour_minutes: 12 });
    const result = rank([{ cand: retime, sc: score(77.5, 12.5) }]);
    expect(result).toMatchObject({ qualifies: false, gain: 5, floorFailed: false });
    // Even with a gain over the bar, the floor refuses it.
    const big = rank([{ cand: retime, sc: score(90, 0) }]);
    expect(big).toMatchObject({ qualifies: false, floorFailed: true });
  });

  test('a same-day re-time that saves the floor and clears the bar without the default window moves', () => {
    const retime = sameDay({ detour_minutes: 5 });
    const refused = dayMove({ detour_minutes: 10 });
    const result = rank([{ cand: refused, sc: score(95, 12.5) }, { cand: retime, sc: score(80, 0) }]);
    expect(result.best).toBe(retime);
    expect(result.ranked).toEqual([retime]);
  });

  // After its overlapping partner leaves, a visit is evaluated with no
  // conflict: this says whether it would still move then (Codex #6207 r8 P2).
  test('a visit in conflict says whether an ordinary optimization would move it anyway', () => {
    const conflict = { kind: 'overlap', date: CURRENT.date, with: ['o1'] };
    const strong = rank([{ cand: dayMove({ detour_minutes: 2 }), sc: score(90, 12.5) }], { current: { ...CURRENT, conflict } });
    expect(strong).toMatchObject({ qualifies: true, movesWithoutConflict: true });
    const weak = rank([{ cand: dayMove({ detour_minutes: 0 }), sc: score(70) }], { current: { ...CURRENT, conflict } });
    expect(weak).toMatchObject({ qualifies: true, movesWithoutConflict: false });
    expect(rank([{ cand: dayMove({ detour_minutes: 2 }), sc: score(90, 12.5) }]).movesWithoutConflict).toBe(false);
    // A slot kept past the cap only for the conflict repair is not an ordinary candidate (r11 P2).
    const pastCap = rank([{ cand: { ...dayMove({ detour_minutes: 2 }), past_cap: true }, sc: score(90, 12.5) }], { current: { ...CURRENT, conflict } });
    expect(pastCap).toMatchObject({ qualifies: true, movesWithoutConflict: false });
    expect(pastCap.normalBest).toBeUndefined();
  });

  test('under the bar: the audit shows the nearest miss and no fallback list', () => {
    const cand = dayMove({ detour_minutes: 0 });
    const result = rank([{ cand, sc: score(70) }]);
    expect(result).toMatchObject({ qualifies: false, best: cand, gain: 10, floorFailed: false });
  });

  test('every fallback candidate passed the same rule, best gain first, ties in encounter order', () => {
    const a = dayMove({ detour_minutes: 0, date: '2026-12-01' });
    const b = dayMove({ detour_minutes: 0, date: '2026-12-02' });
    const c = dayMove({ detour_minutes: 11, date: '2026-12-04' });
    const result = rank([{ cand: a, sc: score(80) }, { cand: c, sc: score(99) }, { cand: b, sc: score(80) }]);
    expect(result.ranked).toEqual([a, b]);
  });

  test('an overlapping visit moves without the bar or the floor, same day first', () => {
    const current = { ...CURRENT, conflict: { kind: 'overlap', date: CURRENT.date, with: ['x1'] } };
    const far = dayMove({ detour_minutes: 0 });
    const retime = sameDay({ detour_minutes: 20 });
    const result = rank([{ cand: far, sc: score(95) }, { cand: retime, sc: score(50) }], { current });
    expect(mustMove(SERVICE, current)).toBe(true);
    expect(result.qualifies).toBe(true);
    expect(result.best).toBe(retime);
    expect(result.ranked).toEqual([retime, far]);
  });

  test('a visit on a closed day takes the best gain (no same-day preference)', () => {
    const current = { ...CURRENT, conflict: { kind: 'closed_day', date: CURRENT.date } };
    const worse = dayMove({ detour_minutes: 30, date: '2026-12-02' });
    const better = dayMove({ detour_minutes: 15, date: '2026-12-04' });
    const result = rank([{ cand: worse, sc: score(40) }, { cand: better, sc: score(55) }], { current });
    expect(result.best).toBe(better);
    expect(result.ranked).toEqual([better, worse]);
  });

  test('an unplaced due-date visit accepts any placement, as before', () => {
    const unplaced = { id: 's1', window_start: null, recurring_dispatch_due_date: '2026-12-03' };
    const cand = dayMove({ detour_minutes: 40 });
    const result = rank([{ cand, sc: score(40) }], { service: unplaced, current: { ...CURRENT, start_time: null } });
    expect(result).toMatchObject({ qualifies: true, best: cand, gain: -20 });
  });
});

describe('conflict moves: least added drive, with a ceiling (replay 2026-10-09)', () => {
  const { rankCandidates } = require('../services/auto-dispatch/move-rules');
  const cur = { date: '2026-12-07', detour_minutes: 14, conflict: { kind: 'overlap', date: '2026-12-07', with: ['o1'] } };
  const score = (total) => ({ total_score: total, default_time_score: 0 });
  const cfg = { minDayMoveDriveSavingMinutes: 6, conflictMaxAddedDriveMinutes: 15 };
  const rank = (cands) => rankCandidates({
    service: { id: 's1', window_start: '10:00' }, current: cur, currentScore: score(60), threshold: 15, config: cfg,
    scored: cands.map((c) => ({ cand: c, sc: score(c.total) })),
  });

  test('same day first, then the slot that adds the least drive, whatever the score', () => {
    const r = rank([
      { date: '2026-12-09', start_time: '09:00', detour_minutes: 4, total: 90 },
      { date: '2026-12-07', start_time: '14:00', detour_minutes: 24, total: 30 },
      { date: '2026-12-07', start_time: '12:00', detour_minutes: 16, total: 20 },
    ]);
    expect(r.qualifies).toBe(true);
    expect(r.ranked.map((c) => c.start_time)).toEqual(['12:00', '14:00', '09:00']);
  });

  test('the legacy grouped shape has no detour to compare, so the ceiling does not apply (Codex r6 P1)', () => {
    const { withinConflictCeiling } = require('../services/auto-dispatch/move-rules');
    const cand = { date: '2026-12-09', detour_minutes: 20 };
    expect(withinConflictCeiling({ current: { ...cur, detour_minutes: 0, detour_group_blind: true }, cand, config: cfg })).toBe(true);
    expect(withinConflictCeiling({ current: { ...cur, detour_minutes: 0 }, cand, config: cfg })).toBe(false);
  });

  test('a slot that adds more than the ceiling is never taken; none left means the visit stays', () => {
    const far = { date: '2026-12-09', start_time: '15:00', detour_minutes: 52, total: 30 };
    const near = { date: '2026-12-10', start_time: '09:00', detour_minutes: 29, total: 20 };
    expect(rank([far, near]).ranked).toEqual([near]);
    const none = rank([far]);
    expect(none).toMatchObject({ qualifies: false, ceilingFailed: true, floorFailed: false, best: far });
  });
});

// GATE_AUTO_DISPATCH_DAY_RULES opens Sundays to the search; the owner wants
// them only when nothing else works (2026-10-24, "think sundays should be a
// last resort"). 2026-12-05 is a Saturday, 2026-12-06 a Sunday.
describe('Sunday is the last resort (owner 2026-10-24)', () => {
  test('a qualifying Saturday beats a Sunday with a bigger gain', () => {
    const sunday = dayMove({ date: '2026-12-06', detour_minutes: 0 });
    const saturday = dayMove({ date: '2026-12-05', detour_minutes: 4 });
    const result = rank([{ cand: sunday, sc: score(99) }, { cand: saturday, sc: score(80) }]);
    expect(result.best).toBe(saturday);
    expect(result.ranked).toEqual([saturday, sunday]);
  });

  test('a Sunday is taken when no other day qualifies', () => {
    const sunday = dayMove({ date: '2026-12-06', detour_minutes: 0 });
    const weakTuesday = dayMove({ date: '2026-12-01', detour_minutes: 4 });
    const result = rank([{ cand: weakTuesday, sc: score(70) }, { cand: sunday, sc: score(90) }]);
    expect(result).toMatchObject({ qualifies: true, best: sunday });
    expect(result.ranked).toEqual([sunday]);
  });

  test('an overlap on a Sunday visit still takes a free hour that same Sunday first', () => {
    const current = { ...CURRENT, date: '2026-12-06', conflict: { kind: 'overlap', date: '2026-12-06', with: ['x1'] } };
    const sameSunday = dayMove({ date: '2026-12-06', start_time: '11:00', detour_minutes: 20 });
    const monday = dayMove({ date: '2026-12-07', detour_minutes: 0 });
    const result = rank([{ cand: monday, sc: score(95) }, { cand: sameSunday, sc: score(50) }], { current });
    expect(result.ranked).toEqual([sameSunday, monday]);
  });

  test('the move a visit in conflict would make anyway also prefers a weekday', () => {
    const current = { ...CURRENT, conflict: { kind: 'overlap', date: CURRENT.date, with: ['x1'] } };
    const sunday = dayMove({ date: '2026-12-06', detour_minutes: 0 });
    const friday = dayMove({ date: '2026-12-04', detour_minutes: 0 });
    const result = rank([{ cand: sunday, sc: score(99) }, { cand: friday, sc: score(80) }], { current });
    expect(result.normalBest).toBe(friday);
  });
});

test('a day move compares totals clamped WITHOUT the default-time credit (Codex #6207 r7 P2)', () => {
  const { moveGain } = require('../services/auto-dispatch/move-rules');
  // Components total 105 with 12.5 default-time points: capped total 100, default-free 92.5 (not 87.5).
  const cand = { total_score: 100, default_time_score: 12.5, total_without_default_time: 92.5 };
  const current = { total_score: 60, default_time_score: 0, total_without_default_time: 60 };
  expect(moveGain({ service: { window_start: '10:00' }, current: { date: '2026-12-07' }, currentScore: current, cand: { date: '2026-12-09' }, candScore: cand })).toBe(32.5);
});

// Owner 2026-11-24 *all rec* (minutes rule): a first day move that saves 10 modeled detour minutes
// qualifies below the score bar when customer preference and technician fit do not drop.
describe('minutes rule', () => {
  const MINUTES = { ...CONFIG, roadCheckEnabled: true, minutesRuleSavingMinutes: 10 };
  const full = (total, pref = 12.5, tech = 9.75, workload = 5) => ({
    total_score: total, default_time_score: 0, customer_preference_score: pref, technician_score: tech, workload_score: workload,
  });
  const CUR = { ...CURRENT, detour_minutes: 23 };
  const rankM = (scored, { service = SERVICE, current = CUR, threshold = 15, config = MINUTES, currentScore = full(50) } = {}) => rankCandidates({
    service, current, currentScore, scored, threshold, config,
  });

  test('a day move that saves 16 min but gains only 12 points now moves, marked as the minutes rule', () => {
    const r = rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62) }]);
    expect(r).toMatchObject({ qualifies: true, byMinutes: true, gain: 12 });
    expect(r.rankedRows[0].byMinutes).toBe(true);
  });

  test('off when the setting is 0 or missing: the score bar alone decides, as before', () => {
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62) }], { config: CONFIG }).qualifies).toBe(false);
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62) }], { config: { ...MINUTES, minutesRuleSavingMinutes: 0 } }).qualifies).toBe(false);
  });

  test('a saving under 10 min, a lost preference, technician fit, or workload overload does not qualify; synthetic score penalties do not veto a real drive win', () => {
    expect(rankM([{ cand: dayMove({ detour_minutes: 14 }), sc: full(62) }]).qualifies).toBe(false); // 9 min
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62, 6.25) }]).qualifies).toBe(false); // lost pref
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62, 12.5, 6) }]).qualifies).toBe(false); // lost tech fit
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62, 12.5, 9.75, 2) }]).qualifies).toBe(false); // workload overload
    // Equal pref/tech/workload with 16 min saved still qualifies even when stabilityPenalty/continuity/detour-cap gives gain <= 0.
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(48) }])).toMatchObject({ qualifies: true, byMinutes: true });
  });

  // Owner 2026-11-24 "do whatever you rec": a visit already moved needs 15 minutes, not the 20-point bar.
  test('off when the ordinary drive floor is 0 or the road check is off: minutes must be confirmed on roads', () => {
    const zero = { ...MINUTES, minDayMoveDriveSavingMinutes: 0 };
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62) }], { config: zero }).qualifies).toBe(false);
    const noRoads = { ...MINUTES, roadCheckEnabled: false };
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62) }], { config: noRoads }).qualifies).toBe(false);
  });

  test('the service default window is not the customer\'s preference: losing it does not block the rule', () => {
    // Current sits in the default window (6.25 of its 12.5 preference is default credit); the candidate does not.
    const cur = { ...full(56.25), default_time_score: 6.25 };
    const cand = full(62, 6.25);
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: cand }], { currentScore: cur })).toMatchObject({ qualifies: true, byMinutes: true });
  });

  test('equal own preference compares equal despite floating point (16.67 - 4.17 vs 12.5)', () => {
    const cur = { ...full(50, 16.67), default_time_score: 4.17 };
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(58, 12.5) }], { currentScore: cur }).qualifies).toBe(true);
  });

  test('a second move needs 15 minutes saved: 16 moves, 14 does not, and 0 turns that half off', () => {
    const moved = { ...SERVICE, auto_dispatch_change_count: 1 };
    const second = { ...MINUTES, minutesRuleSecondMoveSavingMinutes: 15 };
    const at = (detour, config = second) => rankM([{ cand: dayMove({ detour_minutes: detour }), sc: full(69) }], { service: moved, threshold: 20, config });
    expect(at(7)).toMatchObject({ qualifies: true, byMinutes: true }); // 16 min
    expect(at(9).qualifies).toBe(false); // 14 min
    expect(at(7, MINUTES).qualifies).toBe(false); // second-move half not set
  });

  test('a grouped visit (siblings move with it) keeps the score bar: the minutes rule does not apply', () => {
    expect(rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62) }], { current: { ...CUR, grouped: true } }).qualifies).toBe(false);
  });

  test('a same-day re-time is not a day move: the minutes rule does not apply', () => {
    expect(rankM([{ cand: sameDay({ detour_minutes: 7 }), sc: full(62) }]).qualifies).toBe(false);
  });

  test('Sunday stays last: a minutes-rule Saturday beats a Sunday that clears the bar', () => {
    const r = rankM([
      { cand: dayMove({ date: '2026-12-06', detour_minutes: 12 }), sc: full(66) }, // Sunday, clears the bar
      { cand: dayMove({ date: '2026-12-05', detour_minutes: 7 }), sc: full(62) }, // Saturday, minutes rule
    ]);
    expect(r.ranked.map((c) => c.date)).toEqual(['2026-12-05', '2026-12-06']);
    expect(r.byMinutes).toBe(true);
  });

  test('a visit in conflict: the move it would make once the conflict is gone counts the minutes rule too', () => {
    const conflicted = { ...CUR, conflict: { kind: 'overlap' } };
    const r = rankM([{ cand: dayMove({ detour_minutes: 7 }), sc: full(62) }], { current: conflicted });
    expect(r.movesWithoutConflict).toBe(true);
    expect(r.normalBestMinutesFloor).toBe(10);
  });

  test('among qualifying non-Sunday slots, the bigger real drive saving ranks first even when another slot cleared the synthetic bar', () => {
    const r = rankM([
      { cand: dayMove({ date: '2026-12-02', detour_minutes: 10 }), sc: full(63) }, // 13 min, gain 13 (minutes rule)
      { cand: dayMove({ date: '2026-12-04', detour_minutes: 3 }), sc: full(61) }, // 20 min, gain 11 (minutes rule)
      { cand: dayMove({ date: '2026-12-05', detour_minutes: 12 }), sc: full(66) }, // 11 min, gain 16 (clears bar)
    ]);
    expect(r.ranked.map((c) => c.date)).toEqual(['2026-12-04', '2026-12-02', '2026-12-05']);
    expect(r.byMinutes).toBe(true);
  });
});

describe('same-service-family bounded tie-break (owner 2026-12-14)', () => {
  const CUR_TIE = { ...CURRENT, detour_minutes: 20 };

  test('matching-family day wins within <= 3 min drive swing; > 3 min raw drive saving still wins', () => {
    // Same-family day saves 8 min (+1.5 => 9.5 eff) vs opposite-family day saves 10 min (-1.5 => 8.5 eff).
    const close = rank([
      { cand: dayMove({ date: '2026-12-02', detour_minutes: 10, service_family_tie: -1.5 }), sc: score(80) },
      { cand: dayMove({ date: '2026-12-04', detour_minutes: 12, service_family_tie: 1.5 }), sc: score(80) },
    ], { current: CUR_TIE });
    expect(close.ranked.map((c) => c.date)).toEqual(['2026-12-04', '2026-12-02']);

    // Opposite-family day saves 12 min (-1.5 => 10.5 eff) vs same-family day saves 8 min (+1.5 => 9.5 eff): raw drive wins.
    const wider = rank([
      { cand: dayMove({ date: '2026-12-02', detour_minutes: 8, service_family_tie: -1.5 }), sc: score(80) },
      { cand: dayMove({ date: '2026-12-04', detour_minutes: 12, service_family_tie: 1.5 }), sc: score(80) },
    ], { current: CUR_TIE });
    expect(wider.ranked.map((c) => c.date)).toEqual(['2026-12-02', '2026-12-04']);
  });

  test('never qualifies a move that fails the raw drive floor', () => {
    // Raw saving = 20 - 15 = 5 min (< 6 min floor), even with +1.5 family tie.
    const r = rank([
      { cand: dayMove({ date: '2026-12-04', detour_minutes: 15, service_family_tie: 1.5 }), sc: score(90) },
    ], { current: CUR_TIE });
    expect(r.qualifies).toBe(false);
  });

  test('neutral co-visits keep raw saving order, win on equal savings, and ranking stays transitive across all permutations', () => {
    // Neutral co-visit saving 9 min must NOT beat a neutral ordinary candidate saving 10 min.
    const neutral = rank([
      { cand: dayMove({ date: '2026-12-01', detour_minutes: 11, same_tech_co_visit: true }), sc: score(80) }, // 9 min saved
      { cand: dayMove({ date: '2026-12-02', detour_minutes: 10 }), sc: score(80) }, // 10 min saved
    ], { current: CUR_TIE });
    expect(neutral.ranked.map((c) => c.date)).toEqual(['2026-12-02', '2026-12-01']);

    // On equal raw saving with matching/neutral ties, co-visit wins; across all 6 permutations ranking is strictly transitive.
    const coVisit = { cand: dayMove({ date: '2026-12-01', detour_minutes: 10, same_tech_co_visit: true, service_family_tie: 1.5 }), sc: score(80) };
    const sameFam = { cand: dayMove({ date: '2026-12-02', detour_minutes: 10, service_family_tie: 1.5 }), sc: score(80) };
    const oppFam = { cand: dayMove({ date: '2026-12-04', detour_minutes: 10, service_family_tie: -1.5 }), sc: score(80) };

    const perms = [
      [coVisit, sameFam, oppFam],
      [coVisit, oppFam, sameFam],
      [sameFam, coVisit, oppFam],
      [sameFam, oppFam, coVisit],
      [oppFam, coVisit, sameFam],
      [oppFam, sameFam, coVisit],
    ];
    for (const perm of perms) {
      const r = rank(perm, { current: CUR_TIE });
      expect(r.ranked.map((c) => c.date)).toEqual(['2026-12-01', '2026-12-02', '2026-12-04']);
    }
  });
});
