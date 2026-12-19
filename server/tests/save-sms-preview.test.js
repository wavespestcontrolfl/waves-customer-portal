'use strict';

jest.mock('../services/sms-template-renderer', () => ({
  renderSmsTemplate: jest.fn(async () => null),
}));

jest.mock('../services/day-only-move-notice', () => ({
  DAY_RESCHEDULED_KEY: 'appointment_rescheduled_day_v1',
  renderDayRow: jest.fn(async () => null),
}));

const {
  renderSeriesMoveCopy,
  buildSaveSmsPreview,
  dedupeStrandedSeriesConfirmations,
} = require('../services/save-sms-preview');

function makeSeriesConn(scheduledRows, confirmedRows = []) {
  return (table) => {
    const clean = String(table).split(/\s+/)[0];
    if (clean === 'scheduled_services' && !String(table).includes(' as ')) {
      return {
        whereIn: () => ({
          select: async () => scheduledRows,
        }),
        where: () => ({
          first: async () => scheduledRows[0] || null,
        }),
      };
    }
    if (clean === 'scheduled_services') {
      return {
        join: () => ({
          where: () => ({
            where: () => ({
              where: () => ({
                select: async () => confirmedRows,
              }),
            }),
          }),
        }),
      };
    }
    return {
      where: () => ({
        first: async () => null,
      }),
    };
  };
}

describe('save-sms-preview & GATE_SAVE_TIME_PROMISE_GUARD', () => {
  const prevGate = process.env.GATE_SAVE_TIME_PROMISE_GUARD;

  afterEach(() => {
    if (prevGate === undefined) delete process.env.GATE_SAVE_TIME_PROMISE_GUARD;
    else process.env.GATE_SAVE_TIME_PROMISE_GUARD = prevGate;
  });

  test('gate OFF returns null for renderSeriesMoveCopy (byte-identical fallback)', () => {
    delete process.env.GATE_SAVE_TIME_PROMISE_GUARD;
    expect(renderSeriesMoveCopy({
      firstName: 'Alex',
      displayDate: 'Sunday, Dec 20',
      windowText: ', 1:00 PM - 3:00 PM',
      dayOnly: false,
      isPlacement: false,
    })).toBeNull();
  });

  test('gate ON renders clearer recurring-move copy for agreed time and day-only (GSM-7, Waves only)', () => {
    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const agreed = renderSeriesMoveCopy({
      firstName: 'Alex',
      displayDate: 'Sunday, Dec 20',
      windowText: ', 1:00 PM - 3:00 PM',
      dayOnly: false,
      isPlacement: false,
    });
    expect(agreed).toContain('your next Waves visit is now Sunday, Dec 20, 1:00 PM - 3:00 PM.');
    expect(agreed).not.toContain('now start');
    expect(agreed).not.toContain('Waves Pest Control');

    const dayOnly = renderSeriesMoveCopy({
      firstName: 'Alex',
      displayDate: 'Sunday, Dec 20',
      windowText: '',
      dayOnly: true,
      isPlacement: false,
    });
    expect(dayOnly).toContain('your next Waves visit is now Sunday, Dec 20.');
    expect(dayOnly).toContain("We'll text your arrival window the day before each visit.");

    // Placement notice stays on its own template
    expect(renderSeriesMoveCopy({
      firstName: 'Alex',
      displayDate: 'Sunday, Dec 20',
      isPlacement: true,
    })).toBeNull();
  });

  test('buildSaveSmsPreview renders agreed_time with window and locksTime=true vs day_only', async () => {
    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const now = new Date('2026-12-18T22:22:00Z'); // Fri Dec 18 5:22 PM ET
    const agreed = await buildSaveSmsPreview(null, {
      kind: 'series_move',
      firstName: 'Alex',
      serviceType: 'Quarterly Pest Control Service',
      date: '2026-12-20',
      originalDate: '2026-12-10',
      windowStart: '13:00',
      timePromiseMode: 'agreed_time',
      reminder24hOn: true,
    }, now);

    expect(agreed.dayOnly).toBe(false);
    expect(agreed.locksTime).toBe(true);
    expect(agreed.body).toContain('Sunday, Dec 20, 1:00 PM - 3:00 PM');

    const dayOnly = await buildSaveSmsPreview(null, {
      kind: 'series_move',
      firstName: 'Alex',
      serviceType: 'Quarterly Pest Control Service',
      date: '2026-12-20',
      originalDate: '2026-12-10',
      windowStart: '13:00',
      timePromiseMode: 'day_only',
      reminder24hOn: true,
    }, now);

    expect(dayOnly.dayOnly).toBe(true);
    expect(dayOnly.locksTime).toBe(false);
    expect(dayOnly.body).toContain("We'll text your arrival window the day before each visit.");
  });

  test('dedupeStrandedSeriesConfirmations prevents recurring multi-visit confirmation bursts when gate ON', async () => {
    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const rows = [
      { id: 'svc-dec', is_recurring: true, recurring_parent_id: null, scheduled_date: '2026-12-08' },
      { id: 'svc-mar', is_recurring: true, recurring_parent_id: 'svc-dec', scheduled_date: '2027-03-09' },
      { id: 'svc-jun', is_recurring: true, recurring_parent_id: 'svc-dec', scheduled_date: '2027-06-08' },
      { id: 'svc-one', is_recurring: false, recurring_parent_id: null, scheduled_date: '2026-12-12' },
    ];
    const conn = makeSeriesConn(rows, []);
    const res = await dedupeStrandedSeriesConfirmations(
      conn,
      ['svc-mar', 'svc-dec', 'svc-jun', 'svc-one'],
      new Date('2026-12-01T21:45:00Z'),
    );
    expect(res.toSendIds).toEqual(expect.arrayContaining(['svc-dec', 'svc-one']));
    expect(res.toSendIds).toHaveLength(2);
    expect(res.toStampOnlyIds).toEqual(expect.arrayContaining(['svc-mar', 'svc-jun']));
    expect(res.toStampOnlyIds).toHaveLength(2);
  });

  test('dedupeStrandedSeriesConfirmations suppresses all stranded siblings when series already confirmed', async () => {
    process.env.GATE_SAVE_TIME_PROMISE_GUARD = 'true';
    const rows = [
      { id: 'svc-mar', is_recurring: true, recurring_parent_id: 'svc-dec', scheduled_date: '2027-03-09' },
      { id: 'svc-jun', is_recurring: true, recurring_parent_id: 'svc-dec', scheduled_date: '2027-06-08' },
    ];
    const conn = makeSeriesConn(rows, [{ id: 'svc-dec', recurring_parent_id: null }]);
    const res = await dedupeStrandedSeriesConfirmations(conn, ['svc-mar', 'svc-jun'], new Date('2026-12-01T21:45:00Z'));
    expect(res.toSendIds).toEqual([]);
    expect(res.toStampOnlyIds).toEqual(['svc-mar', 'svc-jun']);
  });

  test('dedupeStrandedSeriesConfirmations is a no-op when gate OFF', async () => {
    delete process.env.GATE_SAVE_TIME_PROMISE_GUARD;
    const res = await dedupeStrandedSeriesConfirmations(null, ['a', 'b']);
    expect(res).toEqual({ toSendIds: ['a', 'b'], toStampOnlyIds: [] });
  });
});
