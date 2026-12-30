// Tetrino mixes as its label allows, and Stonewall 4FL has its EPA number (owner 2026-12-30; migration 20261230070000), through
// PostgreSQL. Self-skips without DATABASE_URL.
const migration = require('../models/migrations/20261230070000_tetrino_mixes_stonewall_number');
const { LAWN_V13_VERSION } = require('../services/lawn-program');
const { labelFacts } = require('../config/product-label-facts');
const { labelRainRuleFor } = require('../config/label-rain-rules');
const { carrierFor } = require('../services/lawn-rounds-catchup');
const engine = require('../services/waveguard-plan-engine');

const SKIP = !process.env.DATABASE_URL;

test('Stonewall 4FL reads the Barricade 4FL label by its own number', () => {
  expect(labelFacts(migration.EPA)).toMatchObject({ name: 'LESCO Stonewall 4FL', mixes: ['herbicide'] });
  expect(labelRainRuleFor({ epa_reg_number: migration.EPA }).waterIn.quote).toContain('at least 0.5 inch');
});

test('the plan: Tetrino beside Arena is no block, and its dose keeps its own water', () => {
  const row = { gates: { minDistanceFromWaterFt: 25, flowZone: '#2 or #3', ownWater: true }, carrierGalPer1000: 2 };
  const lines = ['tetrino', 'arena'].map((id) => ({ product: { id, name: id }, selected: true }));
  expect(engine.v13SelectionBlocks(lines, (line) => (line.product.id === 'tetrino' ? row : { gates: {} }), {})).toEqual([]);
  expect(carrierFor({}, row, 1)).toBe(2);
  expect(engine.v13GateNotes(row.gates).map(({ key }) => key)).toEqual(['minDistanceFromWaterFt', 'flowZone']);
});

test('no lawn card, note or spot says Tetrino goes alone', () => {
  const text = JSON.stringify([require('../config/lawn-protocol-v13.json'), require('../config/lawn-card-spots'), require('../config/label-rate-steps')]);
  const said = text.split(/\\n|"|(?<=\.) /).filter((sentence) => /Tetrino|FlowZone #2 or #3/.test(sentence));
  expect(said.length).toBeGreaterThan(0);
  expect(said.filter((sentence) => /by itself|(applied|go(es)?) alone|own tank/i.test(sentence))).toEqual([]);
});

(SKIP ? describe.skip : describe)('the migration, through PostgreSQL', () => {
  let db;
  let trx;
  const gates = async () => (await trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'w.id', 'p.lawn_protocol_window_id').join('lawn_protocols as l', 'l.id', 'w.lawn_protocol_id')
    .where({ 'l.version': LAWN_V13_VERSION, 'p.product_name': migration.TETRINO }).orderBy('p.id').select('p.gates')).map((row) => row.gates);
  const rule = () => trx('product_mix_rules').where({ group_b: 'any', reason: migration.ALONE }).first('active');
  const number = async () => (await trx('products_catalog').where({ name: migration.STONEWALL }).first('epa_reg_number')).epa_reg_number;

  beforeAll(() => { db = require('knex')({ client: 'pg', connection: process.env.DATABASE_URL }); });
  afterAll(() => db.destroy());
  // The migrated database already holds the change: each test starts from the rows before it and rolls back.
  beforeEach(async () => { trx = await db.transaction(); await migration.down(trx); });
  afterEach(() => trx.rollback());

  test('up removes the rule, frees every Tetrino row and fills the blank number; down puts them back', async () => {
    const before = await gates();
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((row) => row.applyAlone === true && !row.ownWater)).toBe(true);
    await trx('products_catalog').where({ name: migration.STONEWALL }).update({ epa_reg_number: null });
    await migration.up(trx);
    expect(await gates()).toEqual(before.map(({ applyAlone, ...rest }) => ({ ...rest, ownWater: true })));
    expect(await rule()).toEqual({ active: false });
    expect(await number()).toBe(migration.EPA);
    await migration.down(trx);
    expect([await gates(), await rule(), await number()]).toEqual([before, { active: true }, null]);
  });

  test('a rule the office changed and a number already on file stay', async () => {
    await trx('product_mix_rules').where({ reason: migration.ALONE }).update({ verdict: 'caution' });
    await trx('products_catalog').where({ name: migration.STONEWALL }).update({ epa_reg_number: '10404-122' });
    await migration.up(trx);
    expect([await rule(), await number()]).toEqual([{ active: true }, '10404-122']);
  });
});
