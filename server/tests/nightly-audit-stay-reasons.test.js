'use strict';

/** The nightly audit says why checked visits stayed, and what the test-only multi-day planner would save (owner 2026-12-29). */
const logger = require('../services/logger');
const { _private, runAutoDispatchAuditEmail } = require('../services/auto-dispatch/nightly-audit-email');
const { loadStayReasons, runPlannerPreview, formatPlannerLine } = require('../services/auto-dispatch/stay-reasons-audit');

const TODAY = '2026-12-29';
const data = (over = {}) => ({
  todayEt: TODAY, run: { id: 'r1', status: 'completed', total_evaluated: 88, total_skipped: 0, total_failed: 0 }, skipReasons: [], stayReasons: [],
  moves: [], repackMoves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [], ...over,
});
const compose = (over) => _private.composeNightlyAuditEmail(data(over));
const REASONS = [{ code: 'NO_DRIVE_SAVING', count: 50 }, { code: 'NO_VALID_SLOT', count: 20 }, { code: 'SAME_TECH_CO_VISIT_KEPT', count: 10 }, { code: 'WITHIN_73H', count: 1 }];
const PLAN = { status: 'shadow', degraded: false, moves: [{}, {}], savedDriveMin: 216.4 };
const connFor = (rows, stamped = []) => (table) => {
  const q = { select: async () => { if (rows instanceof Error) throw rows; return table === 'scheduled_services' ? stamped.map((id) => ({ id })) : rows; } };
  for (const m of ['where', 'whereNot', 'orderBy']) q[m] = () => q;
  return q;
};
const row = (id, action, reason_code, scheduled_service_id = null) => ({ id, action, reason_code, scheduled_service_id });

describe('why checked visits stayed, and the planner estimate', () => {
  afterEach(() => jest.restoreAllMocks());

  test('the email has both lines, in text and html, and neither is an issue', () => {
    const email = compose({ stayReasons: REASONS, planner: PLAN });
    const stay = 'Why checked visits stayed (81): 50 would not save enough driving; 20 no open slot; 10 kept with another visit at the same home; 1 less than 25 hours away.';
    const plan = 'Multi-day planner (test only, nothing moved): moving 2 visits to other days would save about 216 min of driving in total over the next 30 days.';
    for (const line of [stay, plan]) {
      expect(email.text.split('\n')).toContain(line);
      expect(email.html).toContain(`<p>${line}</p>`);
    }
    expect(email.issues).toEqual([]);
  });

  test('each visit counts once, by its last decision, and a visit that moved is not counted', async () => {
    expect(await loadStayReasons(connFor([
      row(1, 'no_change', 'NO_DRIVE_SAVING', 'a'), row(2, 'no_change', 'SUPERSEDED_DURING_RUN', 'b'), row(3, 'no_change', 'NO_VALID_SLOT', 'b'),
      row(4, 'changed', 'CHANGE_APPLIED', 'c'), row(5, 'no_change', 'NO_VALID_SLOT', 'c'), row(6, 'failed', 'ERROR', 'd'), row(7, 'no_change', null), row(8, 'no_change', 'NO_VALID_SLOT'),
    ]), { id: 'r1' })).toEqual([
      { code: 'NO_VALID_SLOT', count: 2 }, { code: 'ERROR', count: 1 }, { code: 'NO_DRIVE_SAVING', count: 1 }, { code: 'NO_REASON_RECORDED', count: 1 },
    ]);
  });

  test('a sibling that moved with its group is not counted as staying', async () => {
    const rows = [row(1, 'changed', 'CHANGE_APPLIED', 'head'), row(2, 'no_change', 'SUPERSEDED_DURING_RUN', 'sibling'), row(3, 'no_change', 'NO_VALID_SLOT', 'other')];
    expect(await loadStayReasons(connFor(rows, ['head', 'sibling']), { id: 'r1' })).toEqual([{ code: 'NO_VALID_SLOT', count: 1 }]);
  });

  test('a failed read says so; nothing checked adds no line', async () => {
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    expect(await loadStayReasons(connFor(new Error('down')), { id: 'r1' })).toBeNull();
    expect(compose({ stayReasons: null }).text).toContain('Why checked visits stayed: the reasons could not be read.');
    expect(compose({ run: null, stayReasons: [] }).text).not.toContain('Why checked visits stayed');
  });

  test('the planner line never shows a number the planner did not prove', () => {
    expect(formatPlannerLine({ status: 'off' })).toBe('');
    expect(formatPlannerLine(undefined)).toBe('');
    expect(formatPlannerLine({ ...PLAN, degraded: true })).toMatch(/no estimate tonight/);
    expect(formatPlannerLine({ ...PLAN, moves: [] })).toMatch(/found no move worth making/);
    expect(formatPlannerLine({ ...PLAN, moves: [], savedDriveMin: null, timedOut: true })).toMatch(/did not finish tonight/);
    expect(formatPlannerLine({ status: 'failed' })).toMatch(/did not finish tonight/);
  });

  test('a planner that fails or hangs never holds the email', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const now = new Date('2026-12-29T09:41:00Z');
    expect(await runPlannerPreview(now, { run: async () => { throw new Error('down'); } })).toEqual({ status: 'failed' });
    expect(await runPlannerPreview(now, { run: () => new Promise(() => {}), waitMs: 5 })).toEqual({ status: 'failed' });
    expect(await runPlannerPreview(now, { run: async () => PLAN })).toBe(PLAN);
    expect(warn).toHaveBeenCalledTimes(2);
  });

  test('the planner runs once, only when the email is written, and the reasons are logged by code', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const runPlanner = jest.fn(async () => PLAN);
    const sendOne = jest.fn(async () => ({}));
    const opts = {
      force: true, nowDate: new Date('2026-12-29T09:41:00Z'), db: () => { throw new Error('unused'); }, runPlanner,
      supersedePriorAlerts: async () => 0, stampSentToday: async () => {}, to: 'contact@wavespestcontrol.com', sendgrid: { sendOne },
    };
    await runAutoDispatchAuditEmail({ ...opts, loadData: async () => data({ run: { status: 'running' } }) });
    expect(runPlanner).not.toHaveBeenCalled();
    await runAutoDispatchAuditEmail({ ...opts, loadData: async () => data({ stayReasons: REASONS }) });
    expect(runPlanner).toHaveBeenCalledTimes(1);
    expect(sendOne.mock.calls[0][0].text).toContain('would save about 216 min');
    expect(info.mock.calls.map((c) => c[0])).toContain(
      '[auto-dispatch-audit] stays 2026-12-29: 81 {"NO_DRIVE_SAVING":50,"NO_VALID_SLOT":20,"SAME_TECH_CO_VISIT_KEPT":10,"WITHIN_73H":1}',
    );
  });
});
