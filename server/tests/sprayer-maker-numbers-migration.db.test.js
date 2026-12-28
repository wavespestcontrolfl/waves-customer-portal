// Migration 20261227220000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('sprayer maker numbers (real PG)', () => {
  const migration = require('../models/migrations/20261227220000_sprayer_maker_numbers');
  const { stripEquipmentRow } = require('../services/equipment-tech-projection');
  const { productThumb } = require('../services/product-thumbs');
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('equipment').update({ name: 'Renamed for this test', notes: null });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(() => db.destroy());

  const add = async (name, extra) => (await trx('equipment').insert({ name, category: 'sprayer', status: 'active', ...extra }).returning('*'))[0];
  const read = ({ id }) => trx('equipment').where({ id }).first();

  test('fills in what is missing, keeps what someone entered, and writes one audit row however often it runs', async () => {
    const bg = await add('B&G 1 gal sprayer N124-S', { specs: JSON.stringify({ tank: '1 gal', max_psi: 45, valve: 'Extenda-Ban' }) });
    const blank = await add('FlowZone Typhoon 3.0 #2');
    await migration.up(trx);
    await migration.up(trx);
    const { specs } = await read(bg);
    expect(specs).toMatchObject({ tank: '1 gal', max_psi: 45, valve: 'Extenda-Ban', large_pin_stream: '8.9 oz/min, 14 min a tank' });
    expect(specs).not.toHaveProperty('tank_capacity_gal');
    expect((await read(blank)).specs).toMatchObject({ tank_capacity_gal: 4, max_psi: 115 });
    expect(await trx('audit_log').where({ resource_id: String(bg.id) })).toHaveLength(1);
  });

  test('the gray tip becomes the TeeJet one with its own chart', async () => {
    const gray = await add('LESCO gray lawn gun tip', { make: 'LESCO' });
    await migration.up(trx);
    expect(await read(gray)).toMatchObject({ name: 'TeeJet gray lawn gun tip', make: 'TeeJet', model: '25670-1.5', specs: { flow_at_2_psi: '1.4 gal/min', flow_at_10_psi: '2.9 gal/min' } });
  });

  test('the wrong pump number goes and the rest of its note stays', async () => {
    const pump = await add('Udor KAPPA-55/GR5 Pump + Honda GX160', { notes: 'Mounted in Transit. 7 GPM @ 580 PSI max. Oil change every 50hrs.' });
    await migration.up(trx);
    const { notes, specs } = await read(pump);
    expect(notes).toBe('Mounted in Transit. 15 GPM max. The PSI limit is 350 or 560, by which regulator is fitted. Oil change every 50hrs.');
    expect(specs.max_flow).toBe('15 gal/min');
    expect(specs).not.toHaveProperty('max_psi');
  });

  test('a technician sees every number it writes, and the B&G tip is added once with its picture', async () => {
    const names = ['B&G 1 gal sprayer N124-S', 'FlowZone Typhoon 2.5 #1', 'Airofog ULV 120 Flex cold fogger', 'Udor KAPPA-55/GR5 Pump + Honda GX160', 'LESCO gray lawn gun tip', 'LESCO green 3 gpm lawn gun tip'];
    const rows = [];
    for (const name of names) rows.push(await add(name));
    await migration.up(trx);
    await migration.up(trx);
    for (const row of rows) {
      const { specs } = await read(row);
      expect(stripEquipmentRow({ specs }).specs).toEqual(specs);
    }
    const tips = await trx('equipment').whereILike('name', '%tip');
    expect(tips.map((tip) => tip.name).sort()).toEqual(['B&G four-way tip', 'LESCO green 3 gpm lawn gun tip', 'TeeJet gray lawn gun tip']);
    // The part after # is the large picture's name.
    expect(tips.map((tip) => productThumb(tip.name)?.split('#')[1]).sort()).toEqual(['b-g-four-way-tip', 'lesco-green-3-gpm-lawn-gun-tip', 'teejet-gray-lawn-gun-tip']);
  });
});
