const { minimumWeekMinutes, applyMinimum } = require('../services/payroll-week-minimum');

// Week of Monday 2026-06-01 (Mon-Thu = 06-01..06-04). Minutes in, minutes out.
const WEEK = '2026-06-01';
const top = (over) => minimumWeekMinutes({ minimumHours: '40', weekStart: WEEK, paidMinutes: 0, ...over }).added;

describe('minimumWeekMinutes', () => {
  test('the target is the minimum less unpaid time off, also when the week already reaches it', () => {
    expect(minimumWeekMinutes({ minimumHours: '40', weekStart: WEEK, paidMinutes: 2400 })).toEqual({ target: 2400, added: 0 });
    expect(minimumWeekMinutes({ minimumHours: '40', weekStart: WEEK, paidMinutes: 1200, unpaidMinutes: 600 })).toEqual({ target: 1800, added: 600 });
  });

  test('tops a short full week up to the minimum', () => {
    expect(top({ paidMinutes: 1800 })).toBe(600); // 30 h worked -> 10 h added
  });

  test('adds nothing to a week at or over the minimum', () => {
    expect(top({ paidMinutes: 2400 })).toBe(0);
    expect(top({ paidMinutes: 2700 })).toBe(0);
  });

  test('paid time off and holidays count, passed in paidMinutes', () => {
    expect(top({ paidMinutes: 1800 + 600 })).toBe(0);
  });

  test('rule *a*: the minimum less the unpaid time-off hours', () => {
    // 20 h worked, 10 h of time off the bank could not pay: minimum 40 - 10 = 30, so 10 h added.
    expect(top({ paidMinutes: 1200, unpaidMinutes: 600 })).toBe(600);
    // A whole week of unpaid time off adds nothing.
    expect(top({ paidMinutes: 0, unpaidMinutes: 2400 })).toBe(0);
  });

  test('first week: only the scheduled days on and after the hire date', () => {
    // Hired Wednesday: Wed + Thu = 2 of 4 days = 20 h minimum.
    expect(top({ hireDate: '2026-06-03', paidMinutes: 600 })).toBe(600);
    // Hired Friday: no scheduled day in the week.
    expect(top({ hireDate: '2026-06-05', paidMinutes: 300 })).toBe(0);
  });

  test('last week: only the scheduled days up to the last day', () => {
    // Last day Tuesday: Mon + Tue = 20 h minimum, 15 h worked -> 5 h added.
    expect(top({ lastDay: '2026-06-02', paidMinutes: 900 })).toBe(300);
    // Last day on Friday: all four scheduled days count.
    expect(top({ lastDay: '2026-06-05', paidMinutes: 900 })).toBe(1500);
  });

  test('a minimum below 40 is used as set', () => {
    expect(minimumWeekMinutes({ minimumHours: '32.5', weekStart: WEEK, paidMinutes: 1800 }).added).toBe(150);
  });

  test('uses the technician work_days when configured (e.g., Wed-Sun 5-day or Tue-Fri 4-day)', () => {
    // Wed-Sun 5-day schedule [0,3,4,5,6], hired Friday 2026-06-05 -> Fri+Sat+Sun = 3 of 5 days = 24 h (1440 min).
    expect(minimumWeekMinutes({
      minimumHours: '40', weekStart: WEEK, hireDate: '2026-06-05', paidMinutes: 600, workDays: [0, 3, 4, 5, 6],
    })).toEqual({ target: 1440, added: 840 });
    // Tue-Fri 4-day schedule [2,3,4,5], last day Wed 2026-06-03 -> Tue+Wed = 2 of 4 days = 20 h (1200 min).
    expect(minimumWeekMinutes({
      minimumHours: '40', weekStart: WEEK, lastDay: '2026-06-03', paidMinutes: 600, workDays: [2, 3, 4, 5],
    })).toEqual({ target: 1200, added: 600 });
  });
});

describe('applyMinimum', () => {
  // A stand-in for knex: the technicians read returns TECHS; payroll_time_off returns UNPAID; other reads return none.
  const fakeConn = (techs, unpaidEntries = []) => {
    const conn = (table) => {
      const q = {
        whereIn: () => q, where: () => q, whereNotNull: () => q, whereRaw: () => q, whereBetween: () => q, groupBy: () => q,
        distinctOn: () => q, select: () => q,
        // The minimum of the week comes from payroll_week_minimum_changes; the rest from technicians.
        orderBy: async () => techs.map((t) => ({ technician_id: t.id, hours: t.paid_week_minimum_hours })),
        then: (ok, bad) => {
          const data = table === 'technicians' ? techs : (table === 'payroll_time_off' ? unpaidEntries : []);
          return Promise.resolve(data).then(ok, bad);
        },
      };
      return q;
    };
    conn.raw = (text) => text;
    return conn;
  };
  const row = (id, over = {}) => ({ technician_id: id, regular_minutes: '0', overtime_minutes: '0', pto_minutes: 0, holiday_minutes: 0, ...over });

  test('sets the top-up only on a technician with a minimum; others are unchanged', async () => {
    const plain = row('b', { regular_minutes: '1200' });
    const out = await applyMinimum(fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: null }]),
      [row('a', { regular_minutes: '1800' }), plain], { start: WEEK, end: '2026-06-07' });
    expect(out.rows[0].minimum_week_minutes).toBe(600);
    expect(out.rows[1]).toBe(plain);
    expect(out.holds.size).toBe(0);
  });

  test('payout hours and unpaid hours before the hire date do not count', async () => {
    const out = await applyMinimum(fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: null }]), [
      row('a', { regular_minutes: '1800', pto_minutes: 3000, pto_bank: { payoutMinutes: 3000, unpaidMinutes: 600, unpaidBeforeHireMinutes: 600 } }),
    ], { start: WEEK, end: '2026-06-07' });
    expect(out.rows[0].minimum_week_minutes).toBe(600);
  });

  test('a week before the hire date gets no minimum, also for time off booked before day 1', async () => {
    const early = row('a', { holiday_minutes: 480, pto_bank: { unpaidMinutes: 600, unpaidBeforeHireMinutes: 600 } });
    const out = await applyMinimum(fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-09-07', last_day: null }]),
      [early], { start: WEEK, end: '2026-06-07' });
    expect([out.rows[0], out.holds.size]).toEqual([early, 0]);
  });

  test('a week with only unpaid time off after the last day still pays the days up to it', async () => {
    // Last day Tuesday: Monday and Tuesday are owed; the 10 unpaid hours on Thursday are after the last day.
    const out = await applyMinimum(fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: '2026-06-02' }]), [
      row('a', { pto_bank: { unpaidMinutes: 600, paidDays: [] } }),
    ], { start: WEEK, end: '2026-06-07' });
    expect(out.rows[0].minimum_week_minutes).toBe(1200);
  });

  test('a check with no work and no time off (a pay line alone) gets no minimum', async () => {
    const lone = row('a');
    const out = await applyMinimum(fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: null }]), [lone], { start: WEEK, end: '2026-06-07' });
    expect(out.rows[0]).toBe(lone);
  });

  test('an approved 0-hour storm-closure week gets the full minimum inside stay bounds, less any explicit unpaid leave', async () => {
    const storm = await applyMinimum(
      fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: null }]),
      [row('a', { approved_zero_hours: true })],
      { start: WEEK, end: '2026-06-07' },
    );
    expect(storm.rows[0]).toMatchObject({ minimum_week_target_minutes: 2400, minimum_week_minutes: 2400 });

    const withUnpaid = await applyMinimum(
      fakeConn(
        [{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: null }],
        [{ technician_id: 'a', day: '2026-06-01', minutes: '600.00' }],
      ),
      [row('a', { approved_zero_hours: true })],
      { start: WEEK, end: '2026-06-07' },
    );
    expect(withUnpaid.rows[0]).toMatchObject({ minimum_week_target_minutes: 1800, minimum_week_minutes: 1800 });

    const afterLastDay = row('a', { approved_zero_hours: true });
    const ended = await applyMinimum(
      fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: '2026-05-28' }]),
      [afterLastDay],
      { start: WEEK, end: '2026-06-07' },
    );
    expect(ended.rows[0]).toBe(afterLastDay);
  });

  test('explicit unpaid time off lowers the minimum inside stay bounds and stacks with unpaid bank overflow', async () => {
    const unpaid = [
      { technician_id: 'a', day: '2026-06-01', minutes: '600.00' }, // 10 h Mon
      { technician_id: 'a', day: '2026-06-04', minutes: '300.00' }, // 5 h Thu (after last_day below)
    ];
    // Full week: 20 h worked, 10 h explicit unpaid (Mon), 5 h explicit unpaid (Thu), 5 h bank unpaid = 20 h unpaid -> target 20 h, added 0.
    const full = await applyMinimum(
      fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: null }], unpaid),
      [row('a', { regular_minutes: '1200', pto_bank: { unpaidMinutes: 300, unpaidBeforeHireMinutes: 0 } })],
      { start: WEEK, end: '2026-06-07' },
    );
    expect(full.rows[0]).toMatchObject({ minimum_week_target_minutes: 1200, minimum_week_minutes: 0 });

    // Last day Tue: Mon+Tue = 20 h min; Mon 10 h explicit unpaid counts, Thu 5 h after last_day does not -> target 10 h, 6 h worked -> 4 h added.
    const clipped = await applyMinimum(
      fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-01-05', last_day: '2026-06-02' }], unpaid),
      [row('a', { regular_minutes: '360' })],
      { start: WEEK, end: '2026-06-07' },
    );
    expect(clipped.rows[0]).toMatchObject({ minimum_week_target_minutes: 600, minimum_week_minutes: 240 });
  });

  test('applyMinimum forwards technicians.work_days to prorate partial weeks on custom schedules', async () => {
    const out = await applyMinimum(
      fakeConn([{ id: 'a', paid_week_minimum_hours: '40', hire_date: '2026-06-05', last_day: null, work_days: [0, 3, 4, 5, 6] }]),
      [row('a', { regular_minutes: '600' })],
      { start: WEEK, end: '2026-06-07' },
    );
    expect(out.rows[0]).toMatchObject({ minimum_week_target_minutes: 1440, minimum_week_minutes: 840 });
  });
});
