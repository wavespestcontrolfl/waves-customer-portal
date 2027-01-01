// The cheaper spring products (migrations 20270101080000 to 082000, owner 2027-01-01) on the migrated database, each test inside a
// transaction that is rolled back. Skips without DATABASE_URL; CI runs it.
const SKIP = !process.env.DATABASE_URL;
const crypto = require('crypto');
const migration = require('../models/migrations/20270101080000_lawn_v13_cheaper_spring_products');
const kb = require('../models/migrations/20270101081000_kb_certainty_only_for_sedge');
const mixRule = require('../models/migrations/20270101082000_mix_rule_certainty_only_for_sedge');
const { V13_VERSION, NAMES } = require('../models/migrations/20261005120000_lawn_protocol_v13_staged');
const { DIMENSION, APRIL_WINDOW } = require('../models/migrations/20261006150000_lawn_v13_april_9x_branch');

const { STONEWALL, NEW_FEED, OLD_FEED, FEBRUARY_WINDOW, CERTAINTY_TRIGGER, ACTION } = migration;

(SKIP ? describe.skip : describe)('cheaper spring products', () => {
  const db = require('../models/db');
  let trx;
  beforeEach(async () => { trx = await db.transaction(); jest.spyOn(console, 'log').mockImplementation(() => {}); });
  afterEach(async () => { await trx.rollback(); jest.restoreAllMocks(); });
  afterAll(() => db.destroy());

  const rows = (where = {}) => trx('lawn_protocol_products as p').join('lawn_protocol_windows as w', 'p.lawn_protocol_window_id', 'w.id')
    .join('lawn_protocols as l', 'w.lawn_protocol_id', 'l.id').where({ 'l.version': V13_VERSION, ...where }).orderBy('p.id').select('p.*', 'w.window_key');
  const live = (all) => all.filter((row) => !row.gates.retired);
  const idOf = async (name) => (await trx('products_catalog').where({ name }).first('id')).id;
  const audits = async () => (await trx('lawn_protocol_audit_log').where({ action: ACTION })).length;

  // The rows as they stood before the migration.
  async function before() {
    const [dimension, oldFeed] = [await idOf(DIMENSION), await idOf(OLD_FEED)];
    for (const row of live(await rows())) {
      const { trigger: _trigger, annualCounter, ...gates } = row.gates;
      const back = (values) => trx('lawn_protocol_products').where({ id: row.id }).update(values);
      if (row.window_key === APRIL_WINDOW && row.product_name === STONEWALL) await back({ product_name: DIMENSION, product_id: dimension, gates: JSON.stringify(gates), annual_counter: '{}' });
      if (row.product_name === NEW_FEED) await back({ product_name: OLD_FEED, product_id: oldFeed });
      if (row.product_name === NAMES.CER) await back({ gates: JSON.stringify({ ...gates, ...(annualCounter && { annualCounter }) }) });
    }
  }

  test('round 2 of the 9-visit plan is October\'s bag at the same rate and nitrogen, and it counts prodiamine, on every grass', async () => {
    const april = live(await rows({ 'w.window_key': APRIL_WINDOW }));
    expect(april.filter((row) => row.product_name === DIMENSION)).toEqual([]);
    const bags = april.filter((row) => row.product_name === STONEWALL);
    expect(bags).toHaveLength(4);
    for (const row of bags) {
      expect([row.product_id, Number(row.rate_per_1000), row.rate_unit]).toEqual([await idOf(STONEWALL), 4.04, 'lb']);
      expect(row.gates).toMatchObject({ targetN: '0.73 lb N/1000', targetK2O: '0.4 lb K2O/1000', planVisitsPerYear: 9, northPortBlocked: true, blackoutSensitive: true, annualCounter: 'prodiamine_lb_per_1000' });
    }
  });

  test('February and the 12-visit April feed with the 24-0-10, sized from its own analysis', async () => {
    for (const key of [FEBRUARY_WINDOW, APRIL_WINDOW]) {
      const all = live(await rows({ 'w.window_key': key }));
      expect(all.filter((row) => row.product_name === OLD_FEED)).toEqual([]);
      const feeds = all.filter((row) => row.product_name === NEW_FEED);
      expect(feeds).toHaveLength(4);
      for (const row of feeds) expect([row.product_id, row.rate_per_1000, row.rate_unit]).toEqual([await idOf(NEW_FEED), null, 'lb_n']);
    }
    const bag = await trx('products_catalog').where({ name: NEW_FEED }).first();
    expect([bag.analysis_n, bag.analysis_p, bag.analysis_k, bag.slow_release_n_pct].map(Number)).toEqual([24, 0, 10, 75]);
  });

  test('every Certainty row waits for sedge, kyllinga or crowfootgrass and stays in the Celsius tank', async () => {
    const all = live(await rows({ 'p.product_name': NAMES.CER }));
    expect(all.length).toBeGreaterThan(0);
    for (const row of all) expect(row.gates).toMatchObject({ tankMixWith: NAMES.CEL, trigger: CERTAINTY_TRIGGER });
  });

  test('an edited row is kept, the others change with one log row each, and a second run writes nothing', async () => {
    await before();
    const waiting = live(await rows()).filter((row) => row.product_name === OLD_FEED || row.product_name === NAMES.CER || (row.product_name === DIMENSION && row.window_key === APRIL_WINDOW));
    const edited = waiting.find((row) => row.product_name === DIMENSION);
    await trx('lawn_protocol_products').where({ id: edited.id }).update({ rate_per_1000: 3.5 });
    const logged = await audits();
    await migration.up(trx);
    expect(await trx('lawn_protocol_products').where({ id: edited.id }).first()).toMatchObject({ product_name: DIMENSION, product_id: edited.product_id });
    expect(await audits()).toBe(logged + waiting.length - 1);
    expect(live(await rows({ 'p.product_name': OLD_FEED }))).toEqual([]);
    const log = await trx('lawn_protocol_audit_log').where({ action: ACTION }).orderBy('created_at', 'desc').first();
    expect(log.before_snapshot.rowId).toBe(log.after_snapshot.rowId);
    await migration.up(trx);
    expect(await audits()).toBe(logged + waiting.length - 1);
  });

  test('the catalog row is filled only where empty, and other figures stop the migration', async () => {
    await before();
    const bag = () => trx('products_catalog').where({ name: NEW_FEED });
    await bag().update({ analysis_n: null, analysis_p: null, analysis_k: null, slow_release_n_pct: null, display_name: 'Kept' });
    await migration.up(trx);
    expect(await bag().first()).toMatchObject({ display_name: 'Kept' });
    expect(Number((await bag().first()).analysis_n)).toBe(24);
    await bag().update({ analysis_k: 11 });
    await expect(migration.up(trx)).rejects.toThrow(/holds another analysis_k/);
  });

  describe('prodiamine a calendar year, on one lawn', () => {
    const checker = require('../services/application-limits');
    const FL_OZ = 'LESCO Stonewall 4FL Prodiamine 40.7% Pre-Emergent Liquid Herbicide';
    // October's bag on a lawn that already has these: [product, rate, unit, day].
    async function october(...applications) {
      const customerId = crypto.randomUUID();
      await trx('customers').insert({ id: customerId, first_name: 'Prodiamine', last_name: 'Test', phone: '+19415550142', address_line1: '1 Test St', city: 'Bradenton', zip: '34202' });
      for (const [name, rate, unit, day] of applications) {
        const product = await trx('products_catalog').where({ name }).first();
        await trx('property_application_history').insert({
          customer_id: customerId, product_id: product.id, application_date: day, active_ingredient: product.active_ingredient, category: 'herbicide',
          application_rate: rate, rate_unit: unit, quantity_applied: rate * 5, quantity_unit: unit, area_treated_sqft: 5000,
        });
      }
      const result = await checker.checkLimits(customerId, await idOf(STONEWALL), new Date('2027-10-12T16:00:00Z'), trx, { proposed: { ratePer1000: 4.04, unit: 'lb' } });
      const said = (list) => list.filter((found) => /prodiamine/.test(found.message)).map((found) => found.message);
      return { blocks: said(result.blocks), warnings: said(result.warnings) };
    }
    const ROUND_2 = [STONEWALL, 4.04, 'lb', '2027-02-10'];

    test('October after round 2 is inside the label year, and the total is shown at 87%', async () => {
      const { blocks, warnings } = await october(ROUND_2);
      expect(blocks).toEqual([]);
      expect(warnings).toEqual([expect.stringMatching(/prodiamine across all products this year is 43\.\d%.*brings it to 86\.9%/)]);
    });

    test.each([['a third bag', [STONEWALL, 4.04, 'lb', '2027-06-15']], ['another prodiamine', [FL_OZ, 0.37, 'fl oz', '2027-01-08']]])('%s in the same year is over the label', async (_name, extra) => {
      expect((await october(ROUND_2, extra)).blocks).toEqual([expect.stringContaining('THIS APPLICATION WOULD EXCEED IT')]);
    });

    test('last October\'s bag is another label year', async () => {
      expect(await october([STONEWALL, 4.04, 'lb', '2026-10-12'])).toEqual({ blocks: [], warnings: [] });
    });
  });

  test('the article and the mixing rule say when Certainty goes in, and go back', async () => {
    const [from, to] = kb.LINES[0];
    await trx('knowledge_base').where({ slug: kb.SLUG }).del();
    await trx('knowledge_base').insert({ path: 'kb/test/celsius.md', slug: kb.SLUG, title: 'Celsius WG, Application Limits', category: 'products', content: `Before. ${from}. After.` });
    const content = async () => (await trx('knowledge_base').where({ slug: kb.SLUG }).first()).content;
    await kb.up(trx);
    expect(await content()).toBe(`Before. ${to}. After.`);
    await kb.up(trx);
    expect(await content()).toBe(`Before. ${to}. After.`);
    await kb.down(trx);
    expect(await content()).toBe(`Before. ${from}. After.`);

    const ids = await trx('products_catalog').whereIn('name', mixRule.PAIR).pluck('id');
    const rule = () => trx('product_mix_rules').whereIn('product_a_id', ids).whereIn('product_b_id', ids).first();
    expect((await rule()).reason).toBe(mixRule.AFTER);
    await mixRule.down(trx);
    expect((await rule()).reason).toBe(mixRule.BEFORE);
    await trx('product_mix_rules').where({ id: (await rule()).id }).update({ reason: 'Edited by the office.' });
    await mixRule.up(trx);
    expect((await rule()).reason).toBe('Edited by the office.');
  });
});

test('a new company brain is seeded with the lines the migration writes', () => {
  const seed = require('fs').readFileSync(require('path').join(__dirname, '../../scripts/seed-knowledge-base.js'), 'utf8');
  for (const [from, to] of require('../models/migrations/20270101081000_kb_certainty_only_for_sedge').LINES) {
    expect(seed).toContain(to);
    expect(seed).not.toContain(from);
  }
});
