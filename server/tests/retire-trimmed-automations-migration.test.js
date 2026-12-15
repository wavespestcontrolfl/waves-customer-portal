const migration = require('../models/migrations/20261215130000_retire_trimmed_automations_and_templates');
const { isRegisteredCronJob } = require('../utils/registered-cron-jobs');
const fs = require('fs');
const path = require('path');

function makeFakeKnex({
  hasJobHealth = true,
  hasTemplates = true,
  hasEnrollments = true,
} = {}) {
  const deleted = [];
  const updates = [];
  const knex = jest.fn((table) => {
    if (table === 'job_health') {
      return {
        whereIn: jest.fn((col, vals) => ({
          del: jest.fn(async () => {
            deleted.push({ col, vals });
            return vals.length;
          }),
        })),
      };
    }
    if (table === 'automation_templates') {
      const record = { table, whereIn: null, where: null, notExistsSql: null, payload: null };
      const chain = {
        whereIn: jest.fn((col, vals) => { record.whereIn = { col, vals }; return chain; }),
        where: jest.fn((cond) => { record.where = cond; return chain; }),
        whereNotExists: jest.fn((fn) => {
          const sub = {
            selectArg: null,
            fromTable: null,
            whereRawSql: null,
            select(arg) { this.selectArg = arg; return this; },
            from(tbl) { this.fromTable = tbl; return this; },
            whereRaw(sql) { this.whereRawSql = sql; return this; },
          };
          fn.call(sub);
          record.notExistsSql = sub;
          return chain;
        }),
        update: jest.fn(async (payload) => {
          record.payload = payload;
          updates.push(record);
          return 1;
        }),
      };
      return chain;
    }
    throw new Error(`Unexpected table: ${table}`);
  });
  knex.raw = jest.fn((sql) => ({ raw: sql }));
  knex.fn = { now: jest.fn(() => 'NOW()') };
  knex.schema = {
    hasTable: jest.fn(async (t) => {
      if (t === 'job_health') return hasJobHealth;
      if (t === 'automation_templates') return hasTemplates;
      if (t === 'automation_enrollments') return hasEnrollments;
      return false;
    }),
  };
  return { knex, deleted, updates };
}

describe('20261215130000_retire_trimmed_automations_and_templates migration', () => {
  test('deletes the 7 retired job_health rows and disables only the 6 zero-enrollment legacy templates', async () => {
    const { knex, deleted, updates } = makeFakeKnex();
    await migration.up(knex);

    expect(deleted).toEqual([{ col: 'job_name', vals: migration.RETIRED_JOBS }]);
    expect(migration.RETIRED_JOBS).toEqual([
      'mail-new-home-list',
      'mail-home-price',
      'event-normalizer',
      'event-image-backfill',
      'event-auto-curation',
      'pest-insider-issue-planner',
      'csr-follow-up-verify',
    ]);

    expect(updates).toHaveLength(1);
    expect(updates[0].whereIn).toEqual({ col: 'key', vals: migration.RETIRED_AUTOMATION_TEMPLATES });
    expect(updates[0].where).toEqual({ enabled: true });
    expect(updates[0].notExistsSql).toEqual(expect.objectContaining({
      selectArg: { raw: '1' },
      fromTable: 'automation_enrollments',
      whereRawSql: 'automation_enrollments.template_key = automation_templates.key',
    }));
    expect(updates[0].payload).toEqual({ enabled: false, updated_at: 'NOW()' });

    // Sarasota and Venice Google review thank-yous stay actively wired in automation-enroll.js.
    expect(migration.RETIRED_AUTOMATION_TEMPLATES).not.toContain('review_thank_you_sarasota');
    expect(migration.RETIRED_AUTOMATION_TEMPLATES).not.toContain('review_thank_you_venice');
  });

  test('fails closed if automation_enrollments or automation_templates or job_health does not exist', async () => {
    const a = makeFakeKnex({ hasJobHealth: false, hasEnrollments: false });
    await expect(migration.up(a.knex)).resolves.toBeUndefined();
    expect(a.deleted).toEqual([]);
    expect(a.updates).toEqual([]);

    const b = makeFakeKnex({ hasTemplates: false });
    await expect(migration.up(b.knex)).resolves.toBeUndefined();
    expect(b.updates).toEqual([]);
  });

  test('down re-enables only the 6 zero-enrollment legacy templates', async () => {
    const { knex, updates } = makeFakeKnex();
    await migration.down(knex);
    expect(updates).toHaveLength(1);
    expect(updates[0].whereIn).toEqual({ col: 'key', vals: migration.RETIRED_AUTOMATION_TEMPLATES });
    expect(updates[0].where).toEqual({ enabled: false });
    expect(updates[0].notExistsSql.fromTable).toBe('automation_enrollments');
    expect(updates[0].payload).toEqual({ enabled: true, updated_at: 'NOW()' });
  });

  test('every retired job name has no active registered cron in server code', () => {
    for (const jobName of migration.RETIRED_JOBS) {
      expect(isRegisteredCronJob(jobName)).toBe(false);
    }
  });

  test('scheduler.js no longer schedules any of the retired Core Trim Pack crons', () => {
    const schedulerSrc = fs.readFileSync(path.resolve(__dirname, '../services/scheduler.js'), 'utf8');
    for (const marker of [
      "require('./mail/new-home-list')",
      "require('./mail/home-price')",
      "require('./seo/llm-mention-prober')",
      "require('./event-ingestion')",
      "require('./event-normalizer')",
      "require('./event-image-backfill')",
      "require('./newsletter-autopilot')",
      "require('./event-curation')",
      "require('./event-dedup')",
      "require('./pest-insider/schedule')",
      "require('./csr/csr-coach')",
      "recordOwnerAlert('csr-weekly-tip'",
      '[event-expiry]',
    ]) {
      expect(schedulerSrc).not.toContain(marker);
    }
    // Manual newsletter sender and subscriber hygiene stay registered.
    expect(schedulerSrc).toContain("require('./newsletter-sender')");
    expect(schedulerSrc).toContain("require('./newsletter-subscribers')");
  });
});
