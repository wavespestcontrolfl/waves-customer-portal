// Migrations 20261227210000 and 20261227211000 on real Postgres, inside a transaction that is always rolled back.
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('equipment count corrections (real PG)', () => {
  const migration = require('../models/migrations/20261227210000_equipment_count_corrections');
  const { productThumb } = require('../services/product-thumbs');
  const MASK = 'Full-face gas mask (reusable respirator)';
  const DUSTER = 'Invatech Italia Mister Duster backpack mist sprayer (2-cycle)';
  const GONE = [
    'Voipvvii folding hand truck (500 lb, 6 wheels)', 'Victron 500VA inverter (truck)', 'Oakley Meta HSTN camera glasses (Clear / Transitions Grey)',
    'GopherHawk gopher + mole trap set #3', 'LESCO 80 lb broadcast spreader (stainless) #2',
  ];
  const KEPT = ['GopherHawk gopher + mole trap', 'GopherHawk gopher + mole trap set #2', 'LESCO 80 lb broadcast spreader (stainless) #1'];
  let db;
  let trx;
  beforeAll(() => { db = require('../models/db'); });
  beforeEach(async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    trx = await db.transaction();
    await trx('equipment').whereIn('name', [...GONE, ...KEPT, MASK, DUSTER, `${MASK} #2`, `${DUSTER} #2`]).update({ name: 'Renamed for this test' });
  });
  afterEach(async () => { jest.restoreAllMocks(); await trx.rollback(); });
  afterAll(() => db.destroy());

  const add = async (table, row) => (await trx(table).insert(row).returning('*'))[0];
  const item = (name, extra) => add('equipment', { name, category: 'tool', status: 'active', ...extra });
  const named = (name) => trx('equipment').where({ name });

  test('retires the five items with their reminders, once, and keeps the others', async () => {
    const rows = [];
    for (const name of GONE) rows.push(await item(name));
    for (const name of KEPT) await item(name);
    const reminder = await add('maintenance_schedules', { equipment_id: rows[0].id, task_name: 'Check', is_active: true });
    await migration.up(trx);
    await migration.up(trx);
    expect(await trx('equipment').whereIn('name', GONE).pluck('status')).toEqual(GONE.map(() => 'retired'));
    expect(await trx('equipment').whereIn('name', KEPT).pluck('status')).toEqual(KEPT.map(() => 'active'));
    expect((await trx('maintenance_schedules').where({ id: reminder.id }).first()).is_active).toBe(false);
    expect(await trx('audit_log').where({ resource_id: String(rows[0].id) })).toHaveLength(1);
  });

  test('adds one second mask and duster, with the kit key and picture but no price or serial', async () => {
    await item(MASK, { make: 'Maker', purchase_price: 40, serial_number: 'A1' });
    await item(DUSTER, { kit_key: 'mist_blower' });
    await migration.up(trx);
    await migration.up(trx);
    const masks = await named(`${MASK} #2`);
    expect(masks).toHaveLength(1);
    expect(masks[0]).toMatchObject({ make: 'Maker', status: 'active', purchase_price: null, serial_number: null, current_hours: null });
    expect(await named(`${DUSTER} #2`)).toMatchObject([{ kit_key: 'mist_blower', status: 'active' }]);
    for (const name of [MASK, DUSTER]) expect(productThumb(`${name} #2`)).toBe(productThumb(name));
  });

  test('an item with an open truck check alert waits for its outcome', async () => {
    const inverter = await item(GONE[1]);
    await add('maintenance_alerts', { equipment_id: inverter.id, alert_type: 'tool_missing', severity: 'high', title: 'Missing', status: 'new' });
    await migration.up(trx);
    expect((await named(GONE[1]).first()).status).toBe('active');
  });

  test('the Airofog sprayer gives way to one fogger with its own picture', async () => {
    const airofog = require('../models/migrations/20261227211000_airofog_is_the_fogger');
    await trx('equipment').whereILike('name', 'airofog%').update({ name: 'Renamed for this test' });
    const sprayer = await item('Airofog Airo Pro 1 gal sprayer (18 in)');
    await airofog.up(trx);
    await airofog.up(trx);
    expect((await trx('equipment').where({ id: sprayer.id }).first()).status).toBe('retired');
    const live = await trx('equipment').whereILike('name', 'airofog%').where({ status: 'active' });
    expect(live).toMatchObject([{ name: 'Airofog ULV 120 Flex cold fogger', model: 'ULV 120 Flex' }]);
    expect(productThumb(live[0].name)).toMatch(/#airofog-ulv-120-flex-cold-fogger$/);
  });
});
