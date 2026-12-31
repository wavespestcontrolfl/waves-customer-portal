'use strict';

/** The nightly audit says why the dispatch run skipped visits (owner 2026-12-29). */
const fs = require('fs');
const path = require('path');
const logger = require('../services/logger');
const { _private, runAutoDispatchAuditEmail } = require('../services/auto-dispatch/nightly-audit-email');
const { REASON_TEXT, loadSkipReasons } = require('../services/auto-dispatch/skip-reasons-audit');

const TODAY = '2026-12-29';
const run = (over = {}) => ({ id: 'r1', status: 'completed', total_evaluated: 88, total_skipped: 39, total_failed: 0, ...over });
const data = (over = {}) => ({
  todayEt: TODAY, run: run(), skipReasons: [],
  moves: [], repackMoves: [], failures: [], proofreaderHolds: [], unexpectedSms: [], overlaps: [], splitVisits: [], ...over,
});
const compose = (over) => _private.composeNightlyAuditEmail(data(over));
const REASONS = [
  { code: 'OFFICE_SHARED_HOUR', count: 20 }, { code: 'RECURRING_FIRST_VISIT', count: 10 },
  { code: 'MANUALLY_LOCKED', count: 5 }, { code: 'AUTO_DISPATCH_EXCLUDED', count: 4 },
];
const connFor = (result) => {
  const seen = {};
  const q = { where: (w) => { seen.where = w; return q; }, groupBy: () => q, select: () => q, count: async () => { if (result instanceof Error) throw result; return result; } };
  return { seen, conn: (table) => { seen.table = table; return q; } };
};

describe('skip reasons in the nightly audit', () => {
  afterEach(() => jest.restoreAllMocks());

  test('the email counts skips by reason, out of every visit looked at', () => {
    const email = compose({ skipReasons: REASONS });
    const line = 'Why skipped (39 of 127 visits): 20 shares an hour with another customer, and a person placed at least one of them; 10 first visit of a plan; 9 staff locked it.';
    expect(email.text.split('\n')[1]).toBe(line);
    expect(email.html).toContain(`<p>${line}</p>`);
    expect(email.issues).toEqual([]);
  });

  test('skips with no row, and a code with no wording yet, are still counted', () => {
    expect(compose({ skipReasons: [{ code: 'SOME_NEW_RULE', count: 30 }] }).text)
      .toContain('Why skipped (39 of 127 visits): 30 some new rule; 9 no reason recorded.');
  });

  test('a failed read says so; no skips and no run add no line', () => {
    expect(compose({ skipReasons: null }).text).toContain('Why skipped (39 of 127 visits): the reasons could not be read.');
    expect(compose({ run: run({ total_skipped: 0 }) }).text).not.toContain('Why skipped');
    expect(compose({ run: null }).text).not.toContain('Why skipped');
  });

  test('reads the one run, most common first, and never fails the audit', async () => {
    const { conn, seen } = connFor([{ reason_code: 'MISSING_GEO', visits: '1' }, { reason_code: null, visits: '2' }, { reason_code: 'WITHIN_73H', visits: '12' }]);
    expect(await loadSkipReasons(conn, run())).toEqual([
      { code: 'WITHIN_73H', count: 12 }, { code: 'NO_REASON_RECORDED', count: 2 }, { code: 'MISSING_GEO', count: 1 },
    ]);
    expect(seen).toEqual({ table: 'auto_dispatch_audit_logs', where: { auto_dispatch_run_id: 'r1', action: 'skipped' } });
    expect(await loadSkipReasons(conn, null)).toEqual([]);
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    expect(await loadSkipReasons(connFor(new Error('down')).conn, run())).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  test('the log line carries the count per code', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    await runAutoDispatchAuditEmail({
      force: true, nowDate: new Date('2026-12-29T09:40:00Z'), db: () => { throw new Error('unused'); },
      loadData: async () => data({ skipReasons: REASONS }), supersedePriorAlerts: async () => 0, stampSentToday: async () => {},
      to: 'contact@wavespestcontrol.com', sendgrid: { sendOne: async () => ({}) },
    });
    expect(info.mock.calls.map((c) => c[0])).toContain(
      '[auto-dispatch-audit] skips 2026-12-29: 39 of 127 {"OFFICE_SHARED_HOUR":20,"RECURRING_FIRST_VISIT":10,"MANUALLY_LOCKED":5,"AUTO_DISPATCH_EXCLUDED":4}',
    );
  });

  test('every eligibility refusal has its own wording', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/auto-dispatch/eligibility.js'), 'utf8');
    const codes = [...src.matchAll(/(?:deny\(|reason_code: )'([A-Z0-9_]+)'/g)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThan(10);
    expect(codes.filter((c) => !REASON_TEXT[c] && !['NOT_FOUND', 'INVALID_DATE'].includes(c))).toEqual([]);
  });
});
