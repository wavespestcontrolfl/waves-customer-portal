// A portal release killed the Monday site audit on 2026-12-21 and 2026-12-28 and
// nothing started it again. The Monday cron now looks hourly.
jest.mock('../models/db', () => jest.fn());

const fs = require('fs');
const path = require('path');
const knex = require('knex')({ client: 'pg' });
const db = require('../models/db');
const auditor = require('../services/seo/site-auditor');

const now = new Date('2026-12-28T07:30:00.000Z'); // Monday 2:30 AM ET
let query;

function answerWith(row) {
  db.mockImplementation((table) => {
    const qb = knex(table);
    qb.first = (...cols) => {
      query = qb.select(cols).limit(1).toSQL().toNative();
      return Promise.resolve(row);
    };
    return qb;
  });
}

describe('weekly site audit restart', () => {
  let run;
  beforeEach(() => { run = jest.spyOn(auditor, 'runSiteAudit').mockResolvedValue({ pages: 206 }); });
  afterEach(() => { run.mockRestore(); db.mockReset(); });

  test('starts the audit when this morning has no finished or live run', async () => {
    answerWith(undefined);
    await expect(auditor.runWeeklySiteAuditIfNeeded({ now })).resolves.toEqual({ pages: 206 });
    expect(run).toHaveBeenCalledTimes(1);
  });

  test.each(['completed', 'running'])('does nothing when this morning already has a %s run', async (status) => {
    answerWith({ id: 'a', status });
    await expect(auditor.runWeeklySiteAuditIfNeeded({ now })).resolves.toEqual({ skipped: true, reason: status });
    expect(run).not.toHaveBeenCalled();
  });

  test('counts a finished run only from Monday itself, and a running row only while its heartbeat is fresh', async () => {
    answerWith(undefined);
    await auditor.runWeeklySiteAuditIfNeeded({ now });
    expect(query.sql).toContain('"domain" = $1 and (("status" = $2 and "run_date" >= $3) or ("status" = $4 and "updated_at" >= $5))');
    // Midnight ET, so an audit someone ran on Sunday evening does not cancel Monday's.
    expect(query.bindings.slice(0, 5)).toEqual([
      'wavespestcontrol.com',
      'completed',
      new Date('2026-12-28T05:00:00.000Z'),
      'running',
      new Date('2026-12-28T07:00:00.000Z'),
    ]);
  });

  test('a run cut short while saving its issues never reads completed', async () => {
    run.mockRestore();
    const updates = [];
    db.mockImplementation((table) => {
      const q = { then: (ok, bad) => Promise.resolve([]).then(ok, bad) };
      ['where', 'whereIn', 'orWhereNull', 'orderBy', 'select', 'onConflict', 'merge'].forEach((m) => { q[m] = () => q; });
      q.first = async () => null;
      q.returning = async () => [{ id: 'run-1' }];
      q.update = async (patch) => { updates.push(patch.status); return 1; };
      q.insert = () => (table === 'seo_audit_issue_trends' ? Promise.reject(new Error('cut short')) : q);
      return q;
    });
    const spies = [
      jest.spyOn(auditor, 'discoverUrlsFromSitemaps').mockResolvedValue([]),
      jest.spyOn(auditor, 'auditPage').mockImplementation(async (url) => ({
        url, technical_health_score: 90, issue_count_critical: 0, issue_count_warning: 1,
        issues: JSON.stringify([{ category: 'images', type: 'missing_alt', severity: 'warning' }]),
      })),
      jest.spyOn(global, 'fetch').mockImplementation(async (url) => ({ status: 200, url, text: async () => '' })),
    ];
    try {
      await expect(auditor.runSiteAudit()).rejects.toThrow('cut short');
      expect(updates).not.toContain('completed');
      expect(updates[updates.length - 1]).toBe('failed');
    } finally { spies.forEach((spy) => spy.mockRestore()); }
  });

  test('the Monday cron looks again each hour, one instance at a time', () => {
    const src = fs.readFileSync(path.join(__dirname, '../services/scheduler.js'), 'utf8');
    expect(src).toMatch(/cron\.schedule\('30 1-6 \* \* 1', async \(\) => \{(?:(?!cron\.schedule)[\s\S])*runExclusive\('site-audit-weekly', \(\) => require\('\.\/seo\/site-auditor'\)\.runWeeklySiteAuditIfNeeded\(\)\)/);
  });
});
