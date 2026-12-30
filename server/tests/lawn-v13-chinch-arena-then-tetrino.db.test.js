// Chinch bugs: Arena first, Tetrino the backup, in any month (owner 2026-12-29; migration 20261229040000), through PostgreSQL: the
// staged rows, the ladder that reads them, and the way back. Self-skips without DATABASE_URL.
const { randomUUID } = require('node:crypto');
const migration = require('../models/migrations/20261229040000_lawn_v13_chinch_arena_then_tetrino');
const later = require('../models/migrations/20261230070000_tetrino_mixes_stonewall_number');
const { LAWN_V13_VERSION } = require('../services/lawn-program');

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const MAY = 'may_v13_tetrino_hose';
const JULY = 'jul_v13_inspect_spot';

describeDb('v13 chinch bugs: Arena, then Tetrino (20261229040000) through PostgreSQL', () => {
  let db;
  let trx;
  const rowsOf = async (track) => {
    const rows = await trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id').join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id')
      .where({ 'l.version': LAWN_V13_VERSION, 'l.grass_track': track }).select('p.*', 'w.window_key').orderBy(['w.month', 'p.sort_order', 'p.id']);
    return rows.filter((row) => row.gates?.retired !== true);
  };
  const inWindow = (rows, key, name) => rows.filter((row) => row.window_key === key && row.product_name.startsWith(name));

  beforeAll(() => { db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => db.destroy());
  // The migrated database already holds the new rows: each test starts from the rows before them and rolls back.
  beforeEach(async () => {
    trx = await db.transaction();
    await later.down(trx); // its Tetrino rows come from this migration's
    await migration.down(trx);
  });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });

  test.each(['st_augustine', 'bermuda', 'zoysia'])('%s: one Arena and one Tetrino row in every window from April to October; July Crosscheck is for caterpillars', async (track) => {
    const before = await rowsOf(track);
    expect(inWindow(before, JULY, 'Arena')).toHaveLength(0);
    await migration.up(trx);
    await migration.up(trx); // a second run adds nothing
    const rows = await rowsOf(track);
    for (const key of migration.WINDOWS) {
      const [arena, ...moreArena] = inWindow(rows, key, 'Arena');
      const [tetrino, ...moreTetrino] = inWindow(rows, key, 'Tetrino');
      expect([key, moreArena.length, moreTetrino.length]).toEqual([key, 0, 0]);
      expect(arena).toMatchObject({ application_mode: 'spot', default_in_plan: false, rate_unit: 'oz', gates: { trigger: migration.ARENA_TRIGGER, annualMaxApps: 1 } });
      expect([Number(arena.rate_per_1000), Number(arena.carrier_gal_per_1000)]).toEqual([0.2203, 4]);
      expect(tetrino).toMatchObject({ application_mode: 'spot', role: 'insecticide_spot', default_in_plan: false, rate_unit: 'fl oz' });
      expect([Number(tetrino.rate_per_1000), Number(tetrino.carrier_gal_per_1000)]).toEqual([0.367, 2]);
      expect(tetrino.gates).toEqual({ trigger: key === MAY ? migration.MAY_TRIGGER : migration.BACKUP_TRIGGER, minDistanceFromWaterFt: 25, applyAlone: true, flowZone: '#2 or #3' });
      expect(arena.product_id && tetrino.product_id).toBeTruthy();
    }
    // The chinch bug rate (1 fl oz) leaves with the chinch bugs: the row is October's.
    const [july] = inWindow(rows, JULY, 'LESCO Crosscheck');
    const [october] = inWindow(rows, 'oct_v13_spreader_fall', 'LESCO Crosscheck');
    expect([july.gates.trigger, july.rate_per_1000, july.rate_unit]).toEqual([migration.CATERPILLAR_TRIGGER, null, 'label_rate']);
    expect([october.gates.trigger, october.rate_per_1000, october.rate_unit]).toEqual([july.gates.trigger, july.rate_per_1000, july.rate_unit]);
  });

  test('the ladder reads them: Arena, then Tetrino; no bifenthrin', async () => {
    await migration.up(trx);
    const protocol = await trx('lawn_protocols').where({ version: LAWN_V13_VERSION, grass_track: 'st_augustine' }).first('id');
    const { chinchLadderSets } = require('../services/lawn-treatment-guide');
    const { ladder, only } = await chinchLadderSets({ structured: { id: protocol.id, version: LAWN_V13_VERSION }, knex: trx });
    const names = new Map((await trx('products_catalog').whereIn('id', ladder).select('id', 'name')).map((row) => [String(row.id), row.name]));
    expect(ladder.map((id) => names.get(String(id)).split(' ')[0])).toEqual(['Arena', 'Tetrino', 'Suprado']);
    expect(only.map((id) => names.get(String(id)).split(' ')[0])).toEqual(['Arena']);
  });

  test('down puts every row back; a changed row or a visit on v13 leaves everything as it is', async () => {
    const strip = (rows) => rows.map(({ updated_at: _updated, ...row }) => row);
    const before = strip(await rowsOf('st_augustine'));
    await migration.up(trx);
    const written = strip(await rowsOf('st_augustine'));
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    const protocol = await trx('lawn_protocols').where({ version: LAWN_V13_VERSION, grass_track: 'st_augustine' }).first('*');
    const window = await trx('lawn_protocol_windows').where({ lawn_protocol_id: protocol.id }).first('*');
    await trx.raw("SET LOCAL session_replication_role = 'replica'");
    await trx('lawn_protocol_service_completions').insert({ service_record_id: randomUUID(), lawn_protocol_id: protocol.id, lawn_protocol_window_id: window.id, protocol_key: protocol.protocol_key, protocol_version: protocol.version, window_key: window.window_key });
    await migration.down(trx);
    expect(strip(await rowsOf('st_augustine'))).toEqual(written);
    await trx('lawn_protocol_service_completions').where({ lawn_protocol_id: protocol.id }).del();
    const changed = inWindow(written, JULY, 'Tetrino')[0].id;
    await trx('lawn_protocol_products').where({ id: changed }).update({ rate_per_1000: 0.5 });
    await migration.down(trx);
    expect(inWindow(await rowsOf('st_augustine'), JULY, 'Arena')).toHaveLength(1);
    await trx('lawn_protocol_products').where({ id: changed }).update({ rate_per_1000: 0.367 });
    await migration.down(trx);
    expect(strip(await rowsOf('st_augustine'))).toEqual(before);
    expect(log).toHaveBeenCalledTimes(2);
  });
});
