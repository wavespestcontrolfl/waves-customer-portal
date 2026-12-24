// Migration 20261224153100 on real Postgres, always rolled back, and the report's own rule reading what it writes.
const SKIP = !process.env.DATABASE_URL;
jest.setTimeout(30000);

(SKIP ? describe.skip : describe)('lawn label re-entry (real PG)', () => {
  const migration = require('../models/migrations/20261224153100_lawn_label_reentry');
  const { productReentry } = require('../services/service-report/lawn-report-facts');
  const { approvedReportProductFacts } = require('../services/service-report/report-data');
  const { FILLS, DRY, WATERED, FILLER } = migration;
  const LIVE_DRY = 'Keep people and pets off treated areas until sprays have dried completely.';
  let db;
  beforeAll(() => { db = require('../models/db'); });
  afterAll(async () => { if (db) await db.destroy(); });
  const rolledBack = async (work) => {
    const rollback = new Error('rollback');
    await expect(db.transaction(async (trx) => {
      await trx('products_catalog').whereIn('name', FILLS.map((fill) => fill.name)).update({ name: trx.raw("name || ' (set aside)'") });
      await work(trx);
      throw rollback;
    })).rejects.toBe(rollback);
  };
  const add = async (trx, name, change = {}) => {
    const { epas } = FILLS.find((fill) => fill.name === name);
    const [row] = await trx('products_catalog').insert({ name, epa_reg_number: epas?.[0] ?? null, category: 'herbicide', approved_for_service_report: true, ...change }).returning('id');
    return () => trx('products_catalog').where({ id: row.id }).first();
  };
  const ruleOf = (row, method) => productReentry({ id: row.id, application_method: method, approved_report_product_facts: approvedReportProductFacts(row) }).rule;

  test('the live wording reads as unknown before and "dry" after; the older text keeps its words', () => rolledBack(async (trx) => {
    const read = await add(trx, 'Certainty Turf Herbicide', { reentry_text: LIVE_DRY });
    expect(ruleOf(await read(), 'spot_treatment')).toBeNull();
    await migration.up(trx);
    expect(await read()).toMatchObject({ reentry_text: LIVE_DRY, reentry_summary: DRY });
    expect(ruleOf(await read(), 'spot_treatment')).toBe('dry');
  }));

  test('a watered-in granule and a spray with a water-in rule both read "watered in and dry"', () => rolledBack(async (trx) => {
    const water = { post_application_watering: JSON.stringify({ mode: 'water_in', source: 'owner', water_in_inches: 0.25, water_in_by_hours: 24 }) };
    const granule = await add(trx, 'Dylox 6.2 G Granular Insecticide', { formulation: 'granular', ...water });
    const spray = await add(trx, 'Tetrino Insecticide', water);
    await migration.up(trx);
    expect((await granule()).reentry_summary).toBe(WATERED);
    expect((await spray()).reentry_summary).toBe(DRY);
    expect([ruleOf(await granule(), 'granular_broadcast'), ruleOf(await spray(), 'broadcast_spray')]).toEqual(['watered_in_and_dry', 'watered_in_and_dry']);
  }));

  test('blanks and filler lines are filled in both columns; any other summary stands', () => rolledBack(async (trx) => {
    const filler = await add(trx, 'Torque SC', { reentry_text: FILLER[0], reentry_summary: FILLER[0] });
    const office = await add(trx, 'Velista', { reentry_summary: 'Office wording.' });
    await migration.up(trx);
    expect(await filler()).toMatchObject({ reentry_text: DRY, reentry_summary: DRY });
    expect(await office()).toMatchObject({ reentry_text: null, reentry_summary: 'Office wording.' });
  }));

  test('an office line in the older column is never shadowed by a summary', () => rolledBack(async (trx) => {
    const reentry_text = 'Keep pets off treated areas for 48 hours.';
    const blank = await add(trx, 'Velista', { reentry_text });
    const filler = await add(trx, 'Torque SC', { reentry_text, reentry_summary: FILLER[0] });
    await migration.up(trx);
    expect(await blank()).toMatchObject({ reentry_text, reentry_summary: null });
    expect(await filler()).toMatchObject({ reentry_text, reentry_summary: FILLER[0] });
    expect(ruleOf(await blank(), 'broadcast_spray')).toBeNull();
  }));

  test('a row under an EPA number whose label was not read is left alone', () => rolledBack(async (trx) => {
    const read = await add(trx, 'Velista', { epa_reg_number: '1-1' });
    await migration.up(trx);
    expect((await read()).reentry_summary).toBeNull();
  }));

  test('Anuew EZ gets its number only when it has none, and a second run writes nothing', () => rolledBack(async (trx) => {
    const read = await add(trx, 'Anuew EZ Plant Growth Regulator', { epa_reg_number: null });
    await migration.up(trx);
    expect(await read()).toMatchObject({ epa_reg_number: '1001-92', reentry_summary: DRY });
    const audits = async () => Number((await trx('audit_log').where({ action: 'migration:20261224153100:reentry_filled' }).count('* as n').first()).n);
    const first = await audits();
    expect(first).toBeGreaterThan(0);
    await migration.up(trx);
    expect(await audits()).toBe(first);
  }));

  test('no product is listed twice', () => {
    expect(new Set(FILLS.map((fill) => fill.name)).size).toBe(FILLS.length);
  });
});
