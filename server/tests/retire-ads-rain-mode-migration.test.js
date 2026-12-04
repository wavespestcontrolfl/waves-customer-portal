const migration = require('../models/migrations/20261204093000_retire_ads_rain_mode_job_health');

function makeFakeKnex({ hasJobHealth = true, hasSystemSettings = true } = {}) {
  const deleted = { job_health: [], system_settings: [] };
  const knex = jest.fn((table) => {
    if (table === 'job_health') {
      return {
        where: jest.fn((cond) => ({
          del: jest.fn(async () => {
            deleted.job_health.push(cond);
            return 1;
          }),
        })),
      };
    }
    if (table === 'system_settings') {
      return {
        whereIn: jest.fn((col, vals) => ({
          del: jest.fn(async () => {
            deleted.system_settings.push({ col, vals });
            return vals.length;
          }),
        })),
      };
    }
    throw new Error(`Unexpected table: ${table}`);
  });
  knex.schema = {
    hasTable: jest.fn(async (t) => (t === 'job_health' ? hasJobHealth : t === 'system_settings' ? hasSystemSettings : false)),
  };
  return { knex, deleted };
}

describe('20261204093000_retire_ads_rain_mode_job_health migration', () => {
  test('deletes only the retired ads-rain-mode job_health row and ads.rain_mode.* settings keys', async () => {
    const { knex, deleted } = makeFakeKnex();
    await migration.up(knex);
    expect(deleted.job_health).toEqual([{ job_name: 'ads-rain-mode' }]);
    expect(deleted.system_settings).toEqual([{
      col: 'key',
      vals: ['ads.rain_mode.last', 'ads.rain_mode.history', 'ads.rain_mode.days'],
    }]);
  });

  test('is safe when job_health or system_settings tables do not exist', async () => {
    const { knex, deleted } = makeFakeKnex({ hasJobHealth: false, hasSystemSettings: false });
    await expect(migration.up(knex)).resolves.toBeUndefined();
    expect(deleted.job_health).toEqual([]);
    expect(deleted.system_settings).toEqual([]);
  });

  test('down is a safe no-op', async () => {
    const { knex } = makeFakeKnex();
    await expect(migration.down(knex)).resolves.toBeUndefined();
  });
});
