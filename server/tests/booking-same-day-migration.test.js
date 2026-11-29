const migration = require('../models/migrations/20261129170000_booking_same_day_advance_min');

describe('migration 20261129170000_booking_same_day_advance_min', () => {
  function fakeKnex(rows) {
    const rawCalls = [];
    const updates = [];
    const knex = (table) => ({
      where(col, val) {
        return {
          async update(patch) {
            updates.push({ table, col, val, patch });
            for (const row of rows) {
              if (row[col] === val) Object.assign(row, patch);
            }
          },
        };
      },
    });
    knex.raw = async (sql) => { rawCalls.push(sql); };
    knex._rawCalls = rawCalls;
    knex._updates = updates;
    return knex;
  }

  test('up updates advance_days_min=1 to 0, preserves custom overrides, and sets column default to 0', async () => {
    const rows = [{ id: '1', advance_days_min: 1 }, { id: '2', advance_days_min: 3 }];
    const knex = fakeKnex(rows);
    await migration.up(knex);
    expect(rows).toEqual([{ id: '1', advance_days_min: 0 }, { id: '2', advance_days_min: 3 }]);
    expect(knex._rawCalls).toEqual(['ALTER TABLE booking_config ALTER COLUMN advance_days_min SET DEFAULT 0']);
  });

  test('down restores advance_days_min=0 to 1, preserves custom overrides, and sets column default to 1', async () => {
    const rows = [{ id: '1', advance_days_min: 0 }, { id: '2', advance_days_min: 3 }];
    const knex = fakeKnex(rows);
    await migration.down(knex);
    expect(rows).toEqual([{ id: '1', advance_days_min: 1 }, { id: '2', advance_days_min: 3 }]);
    expect(knex._rawCalls).toEqual(['ALTER TABLE booking_config ALTER COLUMN advance_days_min SET DEFAULT 1']);
  });
});
