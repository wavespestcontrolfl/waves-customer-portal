// Migration 20261226090000 on real Postgres. Runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('Black+Decker tape measure (real PG)', () => {
  const migration = require('../models/migrations/20261226090000_black_decker_tape_measure');
  const STANLEY = 'Stanley PowerLock 25 ft tape measure';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });

  const tapesAfter = async (...listed) => {
    const rollback = new Error('rollback');
    let names;
    await expect(db.transaction(async (trx) => {
      await trx('equipment').whereILike('name', '%tape%').update({ name: 'Renamed for this test' });
      for (const row of listed) await trx('equipment').insert({ category: 'tool', status: 'active', ...row });
      await migration.up(trx);
      await migration.up(trx);
      names = await trx('equipment').whereILike('name', '%tape%').orderBy('name').pluck('name');
      throw rollback;
    })).rejects.toBe(rollback);
    return names;
  };

  test('is added once beside another maker\'s tape', async () => {
    expect(await tapesAfter({ name: STANLEY, make: 'Stanley' })).toEqual(['Black+Decker 10 ft tape measure', STANLEY]);
  });

  test.each([
    { name: 'BLACK & DECKER tape' },
    { name: 'Tape measure 10 ft', make: 'Black and Decker', status: 'retired' },
  ])('leaves a Black+Decker tape already listed: $name', async (row) => {
    expect(await tapesAfter(row)).toEqual([row.name]);
  });
});
