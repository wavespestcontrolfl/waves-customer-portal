// July potassium on the 12-visit plan (migration 20261230223000), through PostgreSQL: what up() writes, what it leaves alone, the way back.
const { randomUUID } = require('node:crypto');
const migration = require('../models/migrations/20261230223000_lawn_v13_july_potassium');
const titleMigration = require('../models/migrations/20261230224000_lawn_v13_july_window_title');
const { LAWN_V13_VERSION } = require('../services/lawn-program');

// CI runs a DB suite only when it carries this exact line (tests.yml greps for it).
const SKIP = !process.env.DATABASE_URL;

(SKIP ? describe.skip : describe)('lawn v13 July potassium through PostgreSQL', () => {
  let db;
  let trx;
  const julyOf = async (track) => {
    const window = await trx('lawn_protocol_windows as w').join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id')
      .where({ 'l.version': LAWN_V13_VERSION, 'l.grass_track': track, 'w.window_key': migration.WINDOW_KEY }).first('w.*');
    const rows = await trx('lawn_protocol_products').where({ lawn_protocol_window_id: window.id }).orderBy(['sort_order', 'id']);
    return { window, rows, spots: rows.filter((row) => row.product_name !== migration.PRODUCT), bags: rows.filter((row) => row.product_name === migration.PRODUCT) };
  };
  const audits = () => trx('lawn_protocol_audit_log').where({ action: migration.ACTION });

  beforeAll(() => { db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => db.destroy());
  // The migrated database already holds the new row: each test starts from July before it and rolls back.
  beforeEach(async () => { trx = await db.transaction(); await titleMigration.down(trx); await migration.down(trx); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });

  test.each(['st_augustine', 'bermuda', 'zoysia'])('%s: one 0-0-50 row at 1.0 lb, a spreader window, and the spot rows as they were', async (track) => {
    const before = await julyOf(track);
    expect([before.window.production_mode, before.bags]).toEqual(['scout_or_premium_route', []]);
    await migration.up(trx);
    const { window, rows, spots, bags } = await julyOf(track);
    expect(window).toMatchObject({ visit_type: 'granular_production_plus_spots', production_mode: 'spreader_plus_spot_backpack', title: 'July Potassium Feeding (spreader)' });
    expect(window.required_tasks).toEqual([...before.window.required_tasks, 'blackout_zero_np']);
    expect(rows[0].id).toBe(bags[0].id);
    expect(bags).toHaveLength(1);
    expect(bags[0]).toMatchObject({ default_in_plan: true, application_mode: 'broadcast', rate_unit: 'lb', gates: { fertilizerSafety: true, requiresZeroNP: true, planVisitsPerYear: 12 } });
    expect(Number(bags[0].rate_per_1000)).toBe(1);
    expect((await trx('products_catalog').where({ id: bags[0].product_id }).first('name')).name).toBe(migration.PRODUCT);
    expect(spots).toEqual(before.spots);
  });

  test('a second run writes nothing', async () => {
    await migration.up(trx);
    const count = (await audits()).length;
    await migration.up(trx);
    expect((await audits()).length).toBe(count);
    expect((await julyOf('bermuda')).bags).toHaveLength(1);
  });

  test('a July window an admin edited is left alone, row and all; the other grasses still get the step', async () => {
    const { window } = await julyOf('zoysia');
    await trx('lawn_protocol_windows').where({ id: window.id }).update({ goal: 'Office wording' });
    await migration.up(trx);
    const after = await julyOf('zoysia');
    expect([after.window.goal, after.window.production_mode, after.bags]).toEqual(['Office wording', 'scout_or_premium_route', []]);
    expect((await julyOf('bermuda')).bags).toHaveLength(1);
  });

  test('down puts July back; it does nothing once a row was edited or a visit is on v13', async () => {
    const before = await julyOf('bermuda');
    await migration.up(trx);
    const { window, bags } = await julyOf('bermuda');
    const { protocol_key: lawn_protocol_key } = await trx('lawn_protocols').where({ id: window.lawn_protocol_id }).first();
    await trx('lawn_protocol_products').where({ id: bags[0].id }).update({ rate_per_1000: 0.8 });
    await migration.down(trx);
    expect((await julyOf('zoysia')).bags).toHaveLength(1);
    await trx('lawn_protocol_products').where({ id: bags[0].id }).update({ rate_per_1000: 1 });

    const [customer_id, id] = [randomUUID(), randomUUID()];
    await trx('customers').insert({ id: customer_id, first_name: 'Sample', last_name: 'Customer', phone: '+19415550142' });
    await trx('scheduled_services').insert({ id, customer_id, service_type: 'Lawn Care', status: 'pending', scheduled_date: '2027-07-14', lawn_protocol_key, lawn_protocol_version: LAWN_V13_VERSION });
    await migration.down(trx);
    expect((await julyOf('bermuda')).bags).toHaveLength(1);
    await trx('scheduled_services').where({ id }).del();

    await migration.down(trx);
    const after = await julyOf('bermuda');
    expect([after.rows, await audits()]).toEqual([before.rows, []]);
    expect({ ...after.window, updated_at: null }).toEqual({ ...before.window, updated_at: null });
  });

  test('the title step: a neutral window title everywhere it is stored, an edited window left alone, and the way back', async () => {
    await migration.up(trx);
    const { window: edited } = await julyOf('zoysia');
    await trx('lawn_protocol_windows').where({ id: edited.id }).update({ title: 'Office title' });
    await titleMigration.up(trx);
    const { window } = await julyOf('bermuda');
    expect(window).toMatchObject(titleMigration.AFTER);
    expect(JSON.stringify(window)).not.toMatch(/[Pp]otassium|0-0-50/);
    expect((await julyOf('zoysia')).window.title).toBe('Office title');
    await titleMigration.down(trx);
    expect((await julyOf('bermuda')).window).toMatchObject(titleMigration.BEFORE);
  });
});
