// 20270101160000 on real PostgreSQL: the bed weed plan's service row, as the scheduler, the closeout and the tax read find it. All fixtures roll back.
jest.setTimeout(60000);
const url = process.env.REPAIR_TEST_DATABASE_URL;
const local = url && ['localhost', '127.0.0.1'].includes(new URL(url).hostname) && /^\/waves_(test|qa_\w+)$/.test(new URL(url).pathname);
if (url && !local) throw new Error('This suite writes: it needs a local test database.');
const suite = local ? describe : describe.skip;
const migration = require('../models/migrations/20270101160000_bed_weed_plan_catalog');
const { classifyCatalogRow } = require('../config/completion-lane-registry');
const { AREA_ADDONS } = require('../services/pricing-engine/constants');
const KEY = 'bed_weed_control';
const TABLES = ['service_completion_profiles', 'service_taxability', 'service_discount_rules', 'services'];

suite('the bed weed plan in the service list', () => {
  let db;
  beforeAll(() => { db = require('knex')({ client: 'pg', connection: url, pool: { min: 0, max: 2 } }); });
  afterAll(async () => { await db?.destroy(); await require('../models/db').destroy(); });
  const rolledBack = async (run) => {
    const trx = await db.transaction();
    try {
      for (const table of TABLES) await trx(table).where({ service_key: KEY }).del();
      await migration.up(trx);
      await run(trx);
    } finally { await trx.rollback(); }
  };
  const row = (trx, table) => trx(table).where({ service_key: KEY }).first();

  test('6 visits a year, off online booking, not a WaveGuard service, and taxed and licensed like the one-time job', () => rolledBack(async (trx) => {
    const service = await row(trx, 'services');
    const oneTime = await trx('services').where({ service_key: 'area_addon_bed_pre_emergent' }).first();
    expect(service).toMatchObject({
      name: 'Bed Weed Control', billing_type: 'recurring', frequency: 'bimonthly', visits_per_year: 6, is_active: true,
      is_waveguard: false, booking_enabled: false, public_quote_selectable: false, engine_keys: [KEY],
      category: oneTime.category, is_taxable: oneTime.is_taxable, requires_license: oneTime.requires_license,
      groupable: oneTime.groupable, group_family: oneTime.group_family,
    });
    const prices = AREA_ADDONS.items.bed_pre_emergent.planPrices;
    expect([Number(service.price_range_min), Number(service.price_range_max)]).toEqual([Math.min(...prices), Math.max(...prices)]);
    const tax = await row(trx, 'service_taxability');
    expect(tax).toMatchObject({ service_label: 'Bed Weed Control', residential_taxable: false });
    expect(await row(trx, 'service_discount_rules')).toMatchObject({ tier_qualifier: false, exclude_from_pct_discount: true });
    const profile = await row(trx, 'service_completion_profiles');
    expect(profile).toMatchObject({ project_type: null, billing_type: 'recurring', completion_mode: 'service_report' });
    expect(classifyCatalogRow({ ...service, ...profile, profile_active: profile.active }).lane).toMatch(/^recurring_generic/);
  }));

  test('a second run changes nothing, and undo removes it all', () => rolledBack(async (trx) => {
    const { id } = await row(trx, 'services');
    await migration.up(trx);
    expect((await row(trx, 'services')).id).toBe(id);
    await migration.down(trx);
    for (const table of TABLES) expect(await row(trx, table)).toBeUndefined();
  }));

  test('a row the office made itself is never touched', () => rolledBack(async (trx) => {
    await trx('services').where({ service_key: KEY }).update({ internal_notes: 'Ours', base_price: 95 });
    await migration.up(trx);
    await migration.down(trx);
    expect(await row(trx, 'services')).toMatchObject({ is_active: true, internal_notes: 'Ours', base_price: '95.00' });
  }));
});
