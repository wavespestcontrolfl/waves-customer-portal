// The lawn bug list (migrations 20270101090000, 20270101150000 and 20270101160000, owner 2027-01-01) on the migrated database, each test inside a transaction that is rolled
// back. Skips without DATABASE_URL; CI runs it.
const SKIP = !process.env.DATABASE_URL;
const bugList = require('../models/migrations/20270101090000_lawn_v13_liquid_bug_list');
const mounds = require('../models/migrations/20270101150000_lawn_v13_mounds_counted');
const grubRate = require('../models/migrations/20270101160000_lawn_v13_arena_grub_rate');
const { V13_VERSION } = require('../models/migrations/20261005120000_lawn_protocol_v13_staged');
const v13 = require('../config/lawn-protocol-v13.json');

const { ACTION, DYLOX, CROSSCHECK, ARENA, OFF_THE_PLAN } = bugList;
// All three, in the order a database runs them.
const migration = {
  up: async (knex) => { await bugList.up(knex); await mounds.up(knex); await grubRate.up(knex); },
  down: async (knex) => { await grubRate.down(knex); await mounds.down(knex); await bugList.down(knex); },
};
const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];

(SKIP ? describe.skip : describe)('the liquid bug list', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => { trx = await db.transaction(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  const rows = (where = {}) => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id').where({ 'l.version': V13_VERSION, ...where }).orderBy('p.id').select('p.*', 'w.month', 'l.protocol_key');
  const live = async (where) => (await rows(where)).filter((row) => !row.gates.retired);
  const programs = async () => (await trx('lawn_protocols').where({ version: V13_VERSION })).length;
  const count = (all, month) => all.filter((row) => row.month === month).length;
  const state = async () => JSON.stringify([
    await trx('lawn_protocol_products').orderBy('id').select('id', 'product_id', 'product_name', 'rate_per_1000', 'rate_unit', 'carrier_gal_per_1000', 'gates', 'sort_order'),
    await trx('lawn_protocol_windows').orderBy('id').select('id', 'goal', 'service_report_context'),
  ]);

  test('the five products are off every program and keep their catalog rows', async () => {
    for (const name of OFF_THE_PLAN) {
      expect(await live({ 'p.product_name': name })).toEqual([]);
      expect((await rows({ 'p.product_name': name })).length).toBeGreaterThan(0);
      expect(await trx('products_catalog').where({ name }).first('id')).toBeTruthy();
    }
  });

  test('April to October: Arena first, Dylox 420 SL beside it at 6.9 fl oz in 2 gal, twice a year at most', async () => {
    const all = await programs();
    const [arena, dylox] = [await live({ 'p.product_name': ARENA }), await live({ 'p.product_name': DYLOX })];
    for (const month of MONTHS) expect([month, count(arena, month), count(dylox, month)]).toEqual([month, ...(month >= 4 && month <= 10 ? [all, all] : [0, 0])]);
    for (const row of arena) expect([row.gates.trigger, Number(row.rate_per_1000), row.gates.grubRatePer1000]).toEqual(['chinch_first_product_or_grubs', 0.2203, 0.2938]);
    for (const row of dylox) {
      expect([Number(row.rate_per_1000), row.rate_unit, Number(row.carrier_gal_per_1000), row.default_in_plan, row.application_mode]).toEqual([6.9, 'fl oz', 2, false, 'spot']);
      expect(row.gates).toMatchObject({ trigger: 'chinch_second_product_or_large_grubs', annualMaxApps: 2, minIntervalDays: 7, minDistanceFromWaterFt: 25 });
    }
    expect(Number((await trx('products_catalog').where({ name: DYLOX }).first()).default_rate_per_1000)).toBe(6.9);
  });

  test('the treatment guide offers Arena, then Dylox 420 SL, and neither counts as chinch bugs by itself', async () => {
    const protocol = await trx('lawn_protocols').where({ version: V13_VERSION, grass_track: 'st_augustine' }).first('id');
    const { ladder, only } = await require('../services/lawn-treatment-guide').chinchLadderSets({ structured: { id: protocol.id, version: V13_VERSION }, knex: trx });
    const names = new Map((await trx('products_catalog').whereIn('id', ladder).select('id', 'name')).map((row) => [row.id, row.name]));
    expect(ladder.map((id) => names.get(String(id)))).toEqual([ARENA, DYLOX]);
    expect(only).toEqual([]);
  });

  test('Crosscheck is in every month once: crickets and mounds in June and July, mounds alone in the others', async () => {
    const all = await live({ 'p.product_name': CROSSCHECK });
    for (const month of MONTHS) expect([month, count(all, month)]).toEqual([month, await programs()]);
    for (const row of all) {
      const crickets = [6, 7].includes(row.month);
      expect([row.month, row.gates.trigger, row.rate_per_1000 && Number(row.rate_per_1000)]).toEqual([row.month, crickets ? 'small_mole_crickets_or_fire_ant_mounds' : 'fire_ant_mounds', crickets ? 0.5 : null]);
      expect([row.gates.flOzPerMound, row.gates.flOzPerGal]).toEqual([1, undefined]);
    }
  });

  test('every spot insect product of the recipe has a live row in its month, and the other way round', async () => {
    const staged = (await live()).filter((row) => /^insecticide/.test(row.role));
    for (const visit of v13.st_augustine.visits) {
      const named = visit.secondary.split('\n').map((line) => line.split(' — ')[0]).filter((name) => /Arena|Dylox|Crosscheck|Acelepryn|Insecticide/.test(name));
      expect([visit.month, [...new Set(staged.filter((row) => row.month === v13.st_augustine.visits.indexOf(visit) + 1).map((row) => row.product_name))].sort()]).toEqual([visit.month, [...new Set(named)].sort()]);
    }
  });

  test('down puts back what was there, up writes the same again, and a second up writes nothing', async () => {
    const after = await live();
    await migration.down(trx);
    expect(await live({ 'p.product_name': DYLOX })).toEqual([]);
    for (const name of OFF_THE_PLAN) expect((await live({ 'p.product_name': name })).length).toBeGreaterThan(0);
    await migration.up(trx);
    const words = (all) => all.map((row) => [row.protocol_key, row.month, row.product_name, row.gates.trigger, row.rate_per_1000]).map(String).sort();
    expect(words(await live())).toEqual(words(after));
    const before = await state();
    await mounds.up(trx);
    await grubRate.up(trx);
    expect(await state()).toBe(before);
    await grubRate.down(trx);
    await mounds.down(trx);
    const first = await state();
    const logged = await trx('lawn_protocol_audit_log').where({ action: ACTION }).count('* as n').first();
    await bugList.up(trx);
    expect(await state()).toBe(first);
    expect(await trx('lawn_protocol_audit_log').where({ action: ACTION }).count('* as n').first()).toEqual(logged);
  });

  test('a rollback stops before its first write when one row was changed since', async () => {
    const [row] = await live({ 'p.product_name': DYLOX });
    await trx('lawn_protocol_products').where({ id: row.id }).update({ rate_per_1000: 6 });
    const before = await state();
    await expect(migration.down(trx)).rejects.toThrow('Nothing was rolled back');
    expect(await state()).toBe(before);
  });

  test('the customer is told to water Dylox 420 SL in the same day, after a 24-hour weed spray too, where the catalog row had to be added', async () => {
    const { approvedReportProductFacts } = require('../services/service-report/report-data');
    const { buildWateringInstruction } = require('../services/service-report/lawn-watering-instruction');
    await migration.down(trx);
    await trx('products_catalog').where({ name: DYLOX }).del();
    await bugList.up(trx);
    const read = async () => approvedReportProductFacts(await trx('products_catalog').where({ name: DYLOX }).first());
    expect(await read()).toBeNull();
    await mounds.up(trx);
    const facts = await read();
    expect(facts.reentrySummary).toBe('Stay off treated areas until the application has dried.');
    const dylox = { name: DYLOX, rule: facts.wateringRule };
    for (const rules of [[dylox], [dylox, { name: 'Celsius WG', rule: { mode: 'hold', hold_hours: 24, source: 'label', label_minimum: { hold_until: 'dry' } } }]]) {
      const said = buildWateringInstruction({ rules, completedAt: new Date('2027-07-06T14:00:00Z'), labelFirst: true });
      expect(said.noClaim || null).toBeNull();
      expect(new Date(said.waterInBy) <= new Date('2027-07-07T04:00:00Z')).toBe(true);
    }
  });

  test('a Dylox 420 SL row the office has written report words on is left as it is', async () => {
    await migration.down(trx);
    await trx('products_catalog').where({ name: DYLOX }).update({ approved_for_service_report: false, service_report_summary: 'Ours.', customer_precaution_summary: null, reentry_summary: null });
    await migration.up(trx);
    expect(await trx('products_catalog').where({ name: DYLOX }).first('approved_for_service_report', 'service_report_summary', 'reentry_summary')).toEqual({ approved_for_service_report: false, service_report_summary: 'Ours.', reentry_summary: null });
  });

  test('the May visit\'s report title no longer names Tetrino, and a title the office changed is kept', async () => {
    const titles = async () => [...new Set((await trx('lawn_protocol_windows as w').join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id').where({ 'l.version': V13_VERSION, 'w.month': 5 }).select('w.service_report_context')).map((row) => row.service_report_context.title))];
    expect(await titles()).toEqual(['May feeding and spot care']);
    await mounds.down(trx);
    expect(await titles()).toEqual(['May Tetrino on Sunny Turf (hose)']);
    await trx('lawn_protocol_windows').where({ month: 5 }).update({ service_report_context: JSON.stringify({ title: 'Ours' }) });
    await mounds.up(trx);
    expect(await titles()).toEqual(['Ours']);
  });

  test('a catalog rate the office set is kept', async () => {
    await migration.down(trx);
    await trx('products_catalog').where({ name: DYLOX }).update({ default_rate_per_1000: 5 });
    await migration.up(trx);
    expect(Number((await trx('products_catalog').where({ name: DYLOX }).first()).default_rate_per_1000)).toBe(5);
  });
});
