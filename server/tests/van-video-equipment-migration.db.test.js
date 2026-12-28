// Migration 20261227212000 on real Postgres. Each test runs inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('van video equipment (real PG)', () => {
  const migration = require('../models/migrations/20261227212000_van_video_equipment');
  const MATCH = "name ~* 'battery.*(box|switch)|remote|total ?mount|(green|gray).*tip'";
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  beforeEach(async () => {
    trx = await db.transaction();
    await trx('equipment').whereRaw(MATCH).update({ name: 'Renamed for this test' });
  });
  afterEach(async () => { await trx.rollback(); });
  const found = () => trx('equipment').whereRaw(MATCH).orderBy('name').select('name', 'status', 'current_hours');

  test('adds the six items once, in use, with no made-up hours', async () => {
    await migration.up(trx);
    await migration.up(trx);
    const rows = await found();
    expect(rows).toHaveLength(6);
    expect(rows.every((row) => row.status === 'active' && row.current_hours === null)).toBe(true);
    const tips = await trx('equipment').whereRaw("name ~* '(green|gray).*tip'").select('make', 'notes');
    expect(tips.map((tip) => [tip.make, /LESCO Lawn Spray Gun/.test(tip.notes)])).toEqual([['LESCO', true], ['LESCO', true]]);
  });

  test('leaves an item the office already lists', async () => {
    await trx('equipment').insert({ name: 'NOCO Group 31 battery box', category: 'other', status: 'retired' });
    await migration.up(trx);
    const boxes = (await found()).filter((row) => /box/i.test(row.name));
    expect(boxes.map((row) => [row.name, row.status])).toEqual([['NOCO Group 31 battery box', 'retired']]);
  });

  test.each([
    ['TotalMount remote holders, white (set of 2)', 'Wireless UP/DOWN remotes, blue (set of 2)'],
    ['Wireless UP/DOWN remotes, blue (set of 2)', 'TotalMount remote holders, white (set of 2)'],
  ])('with only "%s" listed, still adds "%s"', async (listed, missing) => {
    await trx('equipment').insert({ name: listed, category: 'other', status: 'active' });
    await migration.up(trx);
    const remotes = (await found()).map((row) => row.name).filter((name) => /remote/i.test(name));
    expect(remotes.sort()).toEqual([listed, missing].sort());
  });
});
