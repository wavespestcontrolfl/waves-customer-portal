'use strict';

/**
 * Dispatch audit email gaps (owner 2026-12-22): a refused overnight plan, the final hour after a same-night re-time,
 * the other stops re-timed on that day, and a stop with no route number. Synthetic names only.
 */
const { _private } = require('../services/auto-dispatch/nightly-audit-email');
const { loadRepackNeighborMoves } = require('../services/auto-dispatch/protected-move-audit');

const { composeNightlyAuditEmail, loadDayReplanAuditData, computeProjectedLateDays } = _private;
const TODAY = '2026-12-22';
const DAY_START = new Date('2026-12-22T05:00:00Z');
const DAY_END = new Date('2026-12-23T05:00:00Z');

const chainConn = (rowsFor) => (table) => {
  const q = { select: async () => rowsFor(table) };
  for (const m of ['where', 'whereIn', 'leftJoin']) q[m] = () => q;
  return q;
};
const HEALTH = [{ last_started_at: '2026-12-22T09:40:00Z', last_success_at: '2026-12-22T09:41:00Z', last_status: 'success' }];
const loadReplan = (plans, svcRows = []) => loadDayReplanAuditData(chainConn((t) => {
  if (t === 'day_replan_plans') return plans;
  return t === 'job_health' ? HEALTH : svcRows;
}), DAY_START, DAY_END, TODAY, 'apply');
const compose = (over = {}) => composeNightlyAuditEmail({
  todayEt: TODAY,
  run: { status: 'completed', total_evaluated: 50, total_skipped: 47, total_failed: 0 },
  moves: [], repackMoves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [],
  ...over,
});
const refusedPlan = (over = {}) => ({
  id: 'p-refused', mode: 'apply', service_date: '2026-12-30', technician_id: 't1', accepted: true, reason: 'accepted',
  current_drive_min: '228.00', planned_drive_min: '186.00', current_end_min: 980, planned_end_min: 916, saved_min: '42.00',
  changes: [], apply_status: 'skipped', apply_reason: 'visit_not_movable:reminder_24h_sent', created_at: '2026-12-22T09:40:04Z', ...over,
});

describe('same-home bunching in the audit', () => {
  const GATE = 'GATE_DAY_REPLAN_JOIN_SAME_HOME';
  const saved = process.env[GATE];
  beforeEach(() => { process.env[GATE] = 'true'; });
  afterAll(() => { if (saved === undefined) delete process.env[GATE]; else process.env[GATE] = saved; });

  const joined = (over = {}) => refusedPlan({
    id: 'j1', service_date: '2026-12-29', reason: 'same_home_joined', saved_min: '-6.00', apply_status: 'applied', apply_reason: 'applied',
    changes: [{ id: 's1', from: '10:00', to: '09:00' }], close_gaps: { join: { reason: 'same_home_joined' } }, ...over,
  });
  const left = (reason, over = {}) => refusedPlan({
    id: `l-${reason}`, service_date: '2026-12-31', accepted: false, reason: 'saving_below_floor', apply_status: null, apply_reason: null,
    close_gaps: JSON.stringify({ join: { reason } }), ...over,
  });
  const split = (over = {}) => ({ scheduled_date: '2026-12-31', technician_id: 't1', tech: 'Sam', customer: 'Sample Zeta', city: 'Parrish', start_a: '08:00', start_b: '13:00', ...over });

  test('says what was put back to back, what it cost in drive, and what was left and why', async () => {
    const email = compose({ dayReplan: await loadReplan([joined(), left('no_feasible_order')], [{ id: 's1', customer_id: 'c1', first_name: 'Sample', last_name: 'Eta', city: 'Venice' }]) });
    expect(email.text).toContain('Same-home bunching: put visits back to back on 1 day; left 1 day as booked (no order fit the locks, promised times and limits).');
    expect(email.text).toMatch(/Spent ~\$\d+ \(\+6 min estimated\) putting same-home visits back to back on 1 day\./);
    expect(email.text).not.toContain('Added ~$');
    expect(email.text).toContain('Same-home visits put back to back. Drive +6 min (est.).');
    expect(email.html).toContain('Same-home bunching: put visits back to back on 1 day');
    expect(email.issues).toEqual([]);
  });

  test('a pair still split says why bunching left it, only for its own day and technician', async () => {
    const dayReplan = await loadReplan([left('join_drive_over_limit')]);
    const email = compose({ dayReplan, splitVisits: [split(), split({ technician_id: 't2' }), split({ scheduled_date: '2027-01-02' })] });
    expect(email.issues.map((i) => i.why)).toEqual(['join_drive_over_limit', undefined, undefined]);
    expect(email.issues[0].text).toMatch(/with another stop in between\. Bunching left it: it would add more than 10 minutes of drive\.$/);
    expect(email.issues[1].text).toMatch(/with another stop in between\.$/);
  });

  test('a plan that was not saved, and a step that failed, are issues', async () => {
    const dayReplan = await loadReplan([joined({ apply_status: 'skipped', apply_reason: 'slot_taken' }), left('join_failed')]);
    const email = compose({ dayReplan, splitVisits: [split({ scheduled_date: '2026-12-29' })] });
    expect(email.issues.map((i) => [i.type, i.date])).toEqual(expect.arrayContaining([
      ['plan_not_saved', '2026-12-29'], ['same_home_join_failed', '2026-12-31'], ['split_same_home', '2026-12-29'],
    ]));
    expect(email.issues.find((i) => i.type === 'split_same_home').text).toContain('Bunching found a fix that was not saved.');
    expect(email.text).toContain('1 day planned but not saved');
  });

  test('on with nothing to join says so; off says nothing; shadow says would', async () => {
    expect(compose({ dayReplan: await loadReplan([]) }).text).toContain('Same-home bunching: nothing to join.');
    expect(compose({ dayReplan: await loadReplan([joined({ mode: 'shadow', apply_status: null })]) }).text).toContain('would put visits back to back on 1 day');
    delete process.env[GATE];
    expect(compose({ dayReplan: await loadReplan([]) }).text).not.toContain('bunching');
  });
});

describe('the issue line in the logs', () => {
  const logger = require('../services/logger');
  const { runAutoDispatchAuditEmail } = require('../services/auto-dispatch/nightly-audit-email');
  const night = (over) => ({
    todayEt: TODAY, run: { status: 'completed', total_evaluated: 50, total_skipped: 47, total_failed: 0 },
    moves: [], repackMoves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [], ...over,
  });
  const logged = async (data) => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      await runAutoDispatchAuditEmail({
        nowDate: new Date('2026-12-22T09:45:00Z'), alreadySentToday: async () => false, loadData: async () => data,
        sendgrid: { isConfigured: () => true, sendOne: async () => {} }, raiseAdminAlert: async () => {}, stampSentToday: async () => {},
      });
      return info.mock.calls.map((c) => String(c[0]));
    } finally { info.mockRestore(); }
  };

  test('names each issue by type, severity and date, never by customer', async () => {
    const lines = await logged(night({
      dayReplan: await loadReplan([refusedPlan()]),
      failures: [{ first_name: 'Sample', last_name: 'Zeta', city: 'Parrish', old_scheduled_date: '2026-12-29', error_message: 'Sample Zeta failed' }],
      splitVisits: [{ customer: 'Sample Zeta', city: 'Parrish', scheduled_date: '2026-12-31', start_a: '08:00', start_b: '13:00' }],
    }));
    const line = lines.find((l) => l.startsWith('[auto-dispatch-audit] issues 2026-12-22: '));
    expect(line).toContain('{"type":"move_failed","severity":"high","date":"2026-12-29"}');
    expect(line).toContain('{"type":"split_same_home","severity":"medium","date":"2026-12-31"}');
    expect(line).toContain('{"type":"plan_not_saved","severity":"medium","date":"2026-12-30"}');
    expect(line).not.toContain('"type":"other"');
    expect(lines.join('\n')).not.toMatch(/Zeta|Parrish/);
  });

  test('a clean night logs no issue line', async () => {
    expect((await logged(night())).some((l) => l.includes('issues 2026-12-22:'))).toBe(false);
  });
});

describe('a refused overnight plan', () => {
  test('is one medium issue with drive, end time and a plain reason, and shows in the status line', async () => {
    const email = compose({ dayReplan: await loadReplan([refusedPlan()]) });
    const line = 'Wed Dec 30: a shorter route was found but not saved (~228 to ~186 est. drive min, done by 3:16 PM instead of 4:20 PM). Reason: a visit on that day already had its day-before reminder.';
    expect(email.issues).toEqual([{ type: 'plan_not_saved', date: '2026-12-30', severity: 'medium', text: line }]);
    expect(email.highCount).toBe(0);
    expect(email.subject).toMatch(/^Auto-Dispatch Audit .* 1 issue,/);
    expect(email.text).toContain('Overnight route re-plan: ran, 1 shorter route not saved.');
    expect(email.html).toContain(line);
  });

  test.each([
    ['the end stays the same', { current_end_min: 995, planned_end_min: 995 }],
    ['the planned end is later', { planned_end_min: 990 }],
    ['the planned end is missing', { planned_end_min: null }],
    ['the current end is missing', { current_end_min: null }],
  ])('leaves the end time out when %s', async (_name, over) => {
    const email = compose({ dayReplan: await loadReplan([refusedPlan({ apply_reason: 'route_order_not_coherent', ...over })]) });
    expect(email.issues.map((i) => i.text)).toEqual([
      'Wed Dec 30: a shorter route was found but not saved (~228 to ~186 est. drive min). Reason: the planned route failed its final check.',
    ]);
  });

  test('a refused tighter schedule is not called a shorter route', async () => {
    const email = compose({ dayReplan: await loadReplan([refusedPlan({ reason: 'packed', planned_drive_min: '228.00' })]) });
    expect(email.issues[0].text).toContain('Wed Dec 30: a tighter schedule was found but not saved');
    expect(email.text).not.toContain('shorter route');
  });

  test('a refused same-home plan is named as one', async () => {
    const email = compose({ dayReplan: await loadReplan([refusedPlan({ reason: 'same_home_joined' })]) });
    expect(email.issues[0].text).toContain('a plan to put same-home visits back to back was found but not saved');
    expect(email.text).toContain('1 same-home plan not saved');
  });

  test('a refused double-booking repair stays in its own section only, with the same reason words', async () => {
    const dayReplan = await loadReplan(
      [refusedPlan({ reason: 'overlap_cleared', saved_min: '-5.00', changes: [{ id: 's1', from: '09:00', to: '10:00' }] })],
      [{ id: 's1', customer_id: 'c1', first_name: 'Sample', last_name: 'Gamma', city: 'Parrish' }],
    );
    const email = compose({ dayReplan });
    expect(email.issueCount).toBe(0);
    expect(email.text).toContain('Double-Booking Fixes Not Applied — Needs Person (1):');
    expect(email.text).toContain('Sample Gamma (Parrish) (9 AM → 10 AM) — a visit on that day already had its day-before reminder.');
    expect(email.text).toContain('Overnight route re-plan: ran.');
  });

  test('shadow, applied, failed and rolled-back plans are never listed as refused', async () => {
    const dayReplan = await loadReplan([
      refusedPlan({ id: 'a', service_date: '2026-12-26', mode: 'shadow', apply_status: null, apply_reason: null }),
      refusedPlan({ id: 'b', service_date: '2026-12-27', apply_status: 'applied', apply_reason: 'applied' }),
      refusedPlan({ id: 'c', service_date: '2026-12-28', apply_status: 'failed' }),
      refusedPlan({ id: 'd', service_date: '2026-12-29', apply_status: 'rolled_back' }),
    ]);
    expect(compose({ dayReplan }).text).not.toContain('not saved');
  });

  test('a refusal that a later try the same night saved is not listed', async () => {
    const dayReplan = await loadReplan([
      refusedPlan(),
      refusedPlan({ id: 'p-again', apply_status: 'applied', apply_reason: 'applied', created_at: '2026-12-22T09:50:00Z' }),
    ]);
    expect(compose({ dayReplan }).text).not.toContain('not saved');
  });
});

describe('same-day hour changes after a day move', () => {
  const MOVE = {
    scheduled_service_id: 'v-moved', customer_id: 'c-moved', first_name: 'Sample', last_name: 'Moved', city: 'Venice', service_type: 'Quarterly Pest',
    old_scheduled_date: '2027-01-21', old_window_start: '13:00:00', new_scheduled_date: '2027-01-20', new_window_start: '12:00:00',
    created_at: '2026-12-22T09:11:32Z', route_metrics_snapshot: { drive_saving_minutes: 20 },
  };
  // The later move whose landing re-timed the others; its audit row is written just after their rows.
  const MOVER = {
    ...MOVE, scheduled_service_id: 'v-mover', customer_id: 'c-mover', last_name: 'Mover', created_at: '2026-12-22T09:13:03Z',
    constraints_checked: { full_day_repack: { shifted_neighbor_ids: ['v-moved', 'Alpha', 'Beta', 'beta-2', 'Same', 'Twice', 'Back'] } },
  };
  const moves = [MOVE, MOVER];
  const row = (id, from, to, over = {}) => ({
    reschedule_log_id: `r-${id}`, scheduled_service_id: id, customer_id: `c-${id}`, first_name: 'Sample', last_name: id, city: 'Osprey',
    old_scheduled_date: '2027-01-20', new_scheduled_date: '2027-01-20', original_window: `${from}:00-${from}:59`, new_window: `${to}-${to}`,
    pre_move_at: '2026-12-22T09:12:01Z', service_type: 'Quarterly Pest', ...over,
  });
  const load = (rows) => loadRepackNeighborMoves(chainConn(() => rows), DAY_START, DAY_END);

  test('prints the final hour on the move line and lists the other stops once each', async () => {
    const repackMoves = await load([
      row('v-moved', '12:00', '10:00', { customer_id: 'c-moved', last_name: 'Moved', city: 'Venice' }),
      row('Alpha', '11:00', '12:00'),
      row('Beta', '16:00', '08:00'),
      row('beta-2', '16:00', '08:00', { customer_id: 'c-Beta', last_name: 'Beta' }),
      row('Same', '14:00', '14:00'),
    ]);
    const email = compose({ moves, repackMoves });
    expect(email.text).toContain('Sample Moved (Venice) (Quarterly Pest): 2027-01-21 1 PM → 2027-01-20 10 AM');
    expect(email.text).not.toContain('Sample Moved (Venice): Wed Jan 20');
    expect(email.text).toContain([
      'Other stops re-timed to fit those moves (2):',
      '- Sample Alpha (Osprey): Wed Jan 20, 11 AM → 12 PM.',
      '- Sample Beta (Osprey): Wed Jan 20, 4 PM → 8 AM.',
    ].join('\n'));
    expect(email.text.indexOf('Moves Applied (2):')).toBeLessThan(email.text.indexOf('Other stops re-timed'));
    expect(email.html).toContain('<h3>Other stops re-timed to fit those moves (2)</h3>');
    expect(email.html).toContain('<li>Sample Alpha (Osprey): Wed Jan 20, 11 AM → 12 PM.</li>');
    expect(email.text).toContain('Moved: 2 · Re-timed to fit: 2 · Failed: 0');
    expect(email.subject).toContain('2 moves,');
  });

  test('a stop re-timed twice shows its first and last hour, and drops out when it ends where it began', async () => {
    const later = { pre_move_at: '2026-12-22T09:13:00Z' };
    const repackMoves = await load([
      row('Twice', '12:00', '13:00', later), row('Twice', '11:00', '12:00'),
      row('Back', '09:00', '10:00'), row('Back', '10:00', '09:00', later),
    ]);
    const email = compose({ moves, repackMoves });
    expect(email.text).toContain('Other stops re-timed to fit those moves (1):\n- Sample Twice (Osprey): Wed Jan 20, 11 AM → 1 PM.');
    expect(email.text).not.toContain('Sample Back');
  });

  test('a stop re-timed by another run the same day is not listed or counted', async () => {
    const repackMoves = await load([row('Alpha', '11:00', '12:00'), row('Office', '09:00', '10:00')]);
    const email = compose({ moves, repackMoves });
    expect(email.text).toContain('Re-timed to fit: 1 ·');
    expect(email.text).not.toContain('Sample Office');
  });

  test('an office run later the same day does not hide or change what the night did', async () => {
    const office = { pre_move_at: '2026-12-22T15:00:00Z' };
    const repackMoves = await load([
      row('Alpha', '11:00', '12:00'), row('Alpha', '12:00', '11:00', office),
      row('v-moved', '12:00', '10:00'), row('v-moved', '10:00', '15:00', office),
    ]);
    const email = compose({ moves, repackMoves });
    expect(email.text).toContain('- Sample Alpha (Osprey): Wed Jan 20, 11 AM → 12 PM.');
    expect(email.text).toContain('1 PM → 2027-01-20 10 AM');
  });

  test('a re-time written before the move, or on another day, is not folded into the move line', async () => {
    const repackMoves = await load([
      row('v-moved', '09:00', '10:00', { pre_move_at: '2026-12-22T09:10:00Z' }),
      row('v-moved', '14:00', '15:00', { old_scheduled_date: '2027-01-22', new_scheduled_date: '2027-01-22' }),
    ]);
    expect(compose({ moves, repackMoves }).text).toContain('1 PM → 2027-01-20 12 PM');
  });
});

describe('a stop with no route number', () => {
  const stop = (id, start, routeOrder, over = {}) => ({
    id, scheduled_date: TODAY, technician_id: 't1', tech: 'Adam Sample', tech_role: 'technician', customer_id: `c-${id}`,
    customer_name: `Sample ${id}`, customer_city: 'Bradenton', window_start: `${start}:00`, estimated_duration_minutes: 30,
    lat: 27.4989, lng: -82.5748, route_order: routeOrder, status: 'confirmed', ...over,
  });
  const lateDays = (stops) => computeProjectedLateDays(chainConn(() => []), stops, TODAY);

  test('is its own medium issue and leaves the late figure', async () => {
    const email = compose({ projectedLateDays: await lateDays([stop('Seven', '07:00', null), stop('One', '13:00', 1), stop('Two', '14:00', 2)]) });
    expect(email.issues).toEqual([{
      type: 'stop_without_route_number',
      date: '2026-12-22',
      severity: 'medium',
      text: 'Tue Dec 22 (Adam): the 7 AM stop for Sample Seven (Bradenton) has no place in the route order, so some lists show it last.',
    }]);
    expect(email.text).not.toContain('Projected late days');
  });

  test('two services at one house are one issue, and other late stops stay in the late figure', async () => {
    const stops = [
      stop('Nine', '09:00', null), stop('Nine-b', '09:00', null, { customer_id: 'c-Nine', customer_name: 'Sample Nine' }),
      stop('One', '13:00', 1), stop('Late', '08:00', 2),
    ];
    const email = compose({ projectedLateDays: await lateDays(stops) });
    expect(email.issueCount).toBe(1);
    expect(email.text).toMatch(/Projected late days \(1\): Tue Dec 22 \(Adam Sample: 1 stop late, up to \d+m\)\./);
  });

  test('a stop that is late in clock order too keeps its delay in the late figure', async () => {
    const days = await lateDays([stop('Long', '08:00', 1, { estimated_duration_minutes: 240 }), stop('Nine', '09:00', null)]);
    const email = compose({ projectedLateDays: days });
    expect(email.issueCount).toBe(1);
    expect(email.text).toMatch(/Projected late days \(1\): Tue Dec 22 \(Adam Sample: 1 stop late, up to \d+m\)\./);
  });

  test('a numbered stop that is late only in the board\'s order is counted', async () => {
    const days = await lateDays([stop('Long', '08:00', null, { estimated_duration_minutes: 300 }), stop('Ten', '10:00', 1)]);
    const email = compose({ projectedLateDays: days });
    expect(email.issues.map((i) => i.text)).toEqual([expect.stringContaining('the 8 AM stop for Sample Long')]);
    expect(email.text).toMatch(/Projected late days \(1\): Tue Dec 22 \(Adam Sample: 1 stop late, up to \d+m\)\./);
  });

  test('a stop late in both orders shows its delay in the board\'s order', async () => {
    const long = (id, start, order, min) => stop(id, start, order, { estimated_duration_minutes: min });
    const days = await lateDays([long('Eight', '08:00', 1, 200), stop('Nine', '09:00', 2), long('Seven', '07:00', null, 300)]);
    expect(days[0].lateCount).toBe(2);
    expect(days[0].maxLateMin).toBeGreaterThan(300);
  });

  test('a day where no stop has a number stays as it is', async () => {
    const days = await lateDays([stop('A', '07:00', null, { estimated_duration_minutes: 400 }), stop('B', '08:00', null), stop('C', '09:00', null)]);
    const email = compose({ projectedLateDays: days });
    expect(email.issueCount).toBe(0);
    expect(email.text).toContain('Projected late days (1)');
  });
});

test('a clean night still says none found, with no new lines', async () => {
  const email = compose({ dayReplan: await loadReplan([]), projectedLateDays: [] });
  expect(email.text).toContain('Bugs & Issues (0):\n- None found.');
  expect(email.text).toContain('Overnight route re-plan: ran.');
  expect(email.text).not.toMatch(/re-timed|Re-timed|not saved/);
});
