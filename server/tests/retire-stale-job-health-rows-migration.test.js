const migration = require('../models/migrations/20261204123000_retire_stale_job_health_rows');
const { isRegisteredCronJob } = require('../utils/registered-cron-jobs');

function makeFakeKnex({ hasJobHealth = true } = {}) {
  const deleted = [];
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
    throw new Error(`Unexpected table: ${table}`);
  });
  knex.schema = {
    hasTable: jest.fn(async (t) => (t === 'job_health' ? hasJobHealth : false)),
  };
  return { knex, deleted };
}

describe('20261204123000_retire_stale_job_health_rows migration', () => {
  test('deletes only the 8 verified retired job_health rows', async () => {
    const { knex, deleted } = makeFakeKnex();
    await migration.up(knex);
    expect(deleted).toEqual([{
      col: 'job_name',
      vals: migration.RETIRED_JOBS,
    }]);
    expect(migration.RETIRED_JOBS).toEqual([
      'internal-link-candidate-sweep',
      'internal-link-gsc-targets',
      'day-agreement-shadow',
      'email-template-automation-lifecycle-sweep',
      'route-tiers-nightly',
      'wiki-kb-sync',
      'wiki-yellow-digest',
      'call-followup-autopilot',
    ]);
  });

  test('is safe when job_health table does not exist', async () => {
    const { knex, deleted } = makeFakeKnex({ hasJobHealth: false });
    await expect(migration.up(knex)).resolves.toBeUndefined();
    expect(deleted).toEqual([]);
  });

  test('down is a safe no-op', async () => {
    const { knex } = makeFakeKnex();
    await expect(migration.down(knex)).resolves.toBeUndefined();
  });

  test('every retired job name has no active registered cron in server code', () => {
    for (const jobName of migration.RETIRED_JOBS) {
      expect(isRegisteredCronJob(jobName)).toBe(false);
    }
  });
});
