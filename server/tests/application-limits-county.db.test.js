// getCounty / getCounties: the county whose nitrogen rules apply to a customer. The eleven cities the function always mapped keep
// their county; the other service-area cities come from the repo's address tables (config/address-county.js); Longboat Key, which
// lies in two counties, gets both (the stricter of the two applies). Synthetic customers; real Postgres for the blackout effect.
const { createLawnHistoryDb, fixture } = require('./helpers/lawn-history-db');
const applicationLimits = require('../services/application-limits');

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const MANATEE = 'manatee_county';
const SARASOTA = 'sarasota_county';
const CHARLOTTE = 'charlotte_county';

// city -> counties, with the source of each county (see the PR notes): Wikipedia article for the city, and the repo table row.
const ADDED = [
  ['Punta Gorda', [CHARLOTTE]],
  ['Port Charlotte', [CHARLOTTE]],
  ['Anna Maria', [MANATEE]],
  ['Holmes Beach', [MANATEE]],
  ['Bradenton Beach', [MANATEE]],
  ['Myakka City', [MANATEE]],
  ['Siesta Key', [SARASOTA]],
  ['Longboat Key', [SARASOTA, MANATEE]],
];

describe('getCounties (no database)', () => {
  // The eleven cities the function always mapped, each with a normal ZIP of the SAME county: the ZIP rule changes nothing for them.
  test.each([
    ['Bradenton', '34205', MANATEE], ['Lakewood Ranch', '34202', MANATEE], ['Lakewood Ranch', '34211', MANATEE], ['Parrish', '34219', MANATEE],
    ['Palmetto', '34221', MANATEE], ['Ellenton', '34222', MANATEE],
    ['Sarasota', '34231', SARASOTA], ['Sarasota', '34236', SARASOTA], ['Venice', '34285', SARASOTA], ['Venice', '34292', SARASOTA],
    ['Nokomis', '34275', SARASOTA], ['Osprey', '34229', SARASOTA], ['North Port', '34286', SARASOTA], ['North Port', '34287', SARASOTA],
    ['Englewood', '34295', SARASOTA],
  ])('the always-mapped city %s with its own-county ZIP %s is %s, as with no ZIP', (city, zip, county) => {
    expect(applicationLimits.getCounties({ city, zip })).toEqual([county]);
    expect(applicationLimits.getCounties({ city, zip: '' })).toEqual([county]);
    expect(applicationLimits.getCounty({ city })).toBe(county);
  });

  test('the ZIP wins when city and ZIP disagree (the ZIP is the more precise datum); the city decides only when there is no usable ZIP', () => {
    expect(applicationLimits.getCounties({ city: 'Bradenton', zip: '34285' })).toEqual([SARASOTA]); // a Venice ZIP on a Bradenton city
    expect(applicationLimits.getCounties({ city: 'Venice', zip: '34205' })).toEqual([MANATEE]);
    expect(applicationLimits.getCounties({ city: 'Lakewood Ranch', zip: '34240' })).toEqual([SARASOTA]); // the Sarasota-side Lakewood Ranch ZIP
    expect(applicationLimits.getCounties({ city: 'Venice', zip: '33602' })).toEqual([SARASOTA]); // a ZIP the repo does not know: the city decides
    expect(applicationLimits.getCounties({ city: 'Venice', zip: 'n/a' })).toEqual([SARASOTA]);
    expect(applicationLimits.getCounties({ city: 'Venice', zip: null })).toEqual([SARASOTA]);
  });

  test.each(ADDED)('%s by name (no ZIP)', (city, counties) => {
    expect(applicationLimits.getCounties({ city })).toEqual(counties);
    expect(applicationLimits.getCounty({ city: city.toUpperCase() })).toBe(counties[0]);
  });

  test('Longboat Key: both counties by name and with its own ZIP 34228; a ZIP of one county wins over the name', () => {
    expect(applicationLimits.getCounties({ city: 'Longboat Key' })).toEqual([SARASOTA, MANATEE]);
    expect(applicationLimits.getCounties({ city: 'Longboat Key', zip: '' })).toEqual([SARASOTA, MANATEE]);
    expect(applicationLimits.getCounties({ city: 'Longboat Key', zip: '34228' })).toEqual([SARASOTA, MANATEE]);
    expect(applicationLimits.getCounties({ city: 'Longboat Key', zip: '34202' })).toEqual([MANATEE]);
  });

  // Each shared ZIP resolves to its own pair, as the service-area map (config/county-zips.js) lists it.
  test.each([
    ['34228', 'Longboat Key', [SARASOTA, MANATEE]],
    ['34243', 'University Park', [SARASOTA, MANATEE]],
    ['34223', 'Englewood', [SARASOTA, CHARLOTTE]],
    ['34224', 'Englewood', [SARASOTA, CHARLOTTE]],
    ['34224', 'Sarasota', [SARASOTA, CHARLOTTE]],
    ['34243', 'Sarasota', [SARASOTA, MANATEE]],
    ['34243', 'Lakewood Ranch', [SARASOTA, MANATEE]],
  ])('shared ZIP %s (city %s) is exactly %j', (zip, city, counties) => {
    expect(applicationLimits.getCounties({ city, zip })).toEqual(counties);
    expect(applicationLimits.getCounties({ city: '', zip: `${zip}-1234` })).toEqual(counties);
  });

  test('the shared ZIPs are exactly the four the service-area map lists under two counties, each pair read from the map', () => {
    const { SERVICE_AREA_COUNTY_ZIPS } = require('../config/county-zips');
    const listed = {};
    for (const [county, zips] of Object.entries(SERVICE_AREA_COUNTY_ZIPS)) for (const zip of zips) (listed[zip] = listed[zip] || []).push(`${county.toLowerCase()}_county`);
    const shared = Object.entries(listed).filter(([, counties]) => counties.length > 1);
    expect(shared.map(([zip]) => zip).sort()).toEqual(['34223', '34224', '34228', '34243']);
    for (const [zip, counties] of shared) {
      expect(applicationLimits.getCounties({ city: '', zip }).slice().sort()).toEqual(counties.slice().sort());
    }
  });

  test('Englewood: a Charlotte-side ZIP loads Charlotte (alone, or with Sarasota on the shared ZIPs), a Sarasota-only ZIP loads Sarasota, no ZIP keeps the legacy Sarasota', () => {
    expect(applicationLimits.getCounties({ city: 'Englewood', zip: '33947' })).toEqual([CHARLOTTE]); // Rotonda West, Charlotte County
    expect(applicationLimits.getCounties({ city: 'Englewood', zip: '33981' })).toEqual([CHARLOTTE]);
    expect(applicationLimits.getCounties({ city: 'Englewood', zip: '34224' })).toEqual([SARASOTA, CHARLOTTE]);
    expect(applicationLimits.getCounties({ city: 'Englewood', zip: '34295' })).toEqual([SARASOTA]);
    expect(applicationLimits.getCounties({ city: 'Englewood' })).toEqual([SARASOTA]);
    expect(applicationLimits.getCounties({ city: 'Englewood', zip: '' })).toEqual([SARASOTA]);
  });

  test('a ZIP decides when the city is not on a list; nothing found is no county, as before', () => {
    expect(applicationLimits.getCounties({ city: '', zip: '34216' })).toEqual([MANATEE]);
    expect(applicationLimits.getCounties({ city: 'Somewhere', zip: '33950-1234' })).toEqual([CHARLOTTE]);
    expect(applicationLimits.getCounties({ city: 'Tampa', zip: '33602' })).toEqual([]);
    expect(applicationLimits.getCounty({ city: 'Tampa', zip: '33602' })).toBe('all');
    expect(applicationLimits.getCounty(null)).toBe('all');
    expect(applicationLimits.getCounty({})).toBe('all');
  });
});

describeDb('the county nitrogen blackout, through checkLimits', () => {
  let owned;
  let knex;
  let fertilizer;

  async function clone(table) {
    await knex.raw('CREATE TABLE ??.?? (LIKE public.?? INCLUDING ALL)', [owned.schema, table, table]);
    const columns = await knex(table).columnInfo();
    if (String(columns.id?.defaultValue || '').includes('nextval(')) {
      await knex.raw('ALTER TABLE ??.?? ALTER COLUMN id DROP DEFAULT', [owned.schema, table]);
      await knex.raw('ALTER TABLE ??.?? ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY', [owned.schema, table]);
    }
  }
  beforeAll(async () => {
    owned = await createLawnHistoryDb(); knex = owned.knex;
    for (const table of ['products_catalog', 'product_aliases', 'lawn_protocol_products', 'product_limits', 'property_application_history']) await clone(table);
    [fertilizer] = await knex('products_catalog').insert({ name: 'Fixture 16-4-8 Fertilizer', category: 'fertilizer', active: true }).returning('*');
    // The rows the compliance seed (20260401000020) writes: June 1 to September 30, a hard block, one per county.
    await knex('product_limits').insert([SARASOTA, MANATEE].map((jurisdiction) => ({
      match_type: 'nitrogen', limit_type: 'seasonal_blackout', limit_value: 0, limit_unit: 'applications', season_start: '2026-06-01', season_end: '2026-09-30',
      jurisdiction, severity: 'hard_block', description: `${jurisdiction} blackout`,
    })));
  }, 60000);
  afterAll(async () => { if (owned) await owned.dispose(); });

  async function judge(city, date, zip = '34201') {
    const f = await fixture(knex);
    await knex('customers').where({ id: f.customerId }).update({ city, zip });
    return applicationLimits.checkLimits(f.customerId, fertilizer.id, new Date(`${date}T16:00:00Z`), knex, {});
  }
  const blackouts = (result) => result.blocks.filter((block) => block.type === 'seasonal_blackout').map((block) => block.message);

  test('a mapped city of each county is blocked in July and not in October (the baseline)', async () => {
    expect(blackouts(await judge('Bradenton', '2026-07-15', '34205'))).toEqual([expect.stringContaining('manatee county restricts nitrogen 06/01 — 09/30')]);
    expect(blackouts(await judge('Venice', '2026-07-15', '34285'))).toEqual([expect.stringContaining('sarasota county restricts nitrogen 06/01 — 09/30')]);
    expect(blackouts(await judge('Bradenton', '2026-10-15', '34205'))).toEqual([]);
  });

  test.each([
    ['Anna Maria', 'manatee', '34216'], ['Holmes Beach', 'manatee', '34217'], ['Bradenton Beach', 'manatee', '34217'],
    ['Myakka City', 'manatee', '34251'], ['Siesta Key', 'sarasota', '34242'],
  ])('%s is blocked from June 1 to September 30 like the mapped city of its county, and not in October', async (city, county, zip) => {
    expect(blackouts(await judge(city, '2026-07-15', zip))).toEqual([expect.stringContaining(`${county} county restricts nitrogen`)]);
    expect(blackouts(await judge(city, '2026-06-01', zip))).toHaveLength(1);
    expect(blackouts(await judge(city, '2026-09-30', zip))).toHaveLength(1);
    expect(blackouts(await judge(city, '2026-10-01', zip))).toEqual([]);
    expect(blackouts(await judge(city, '2026-05-31', zip))).toEqual([]);
  });

  test('a product with no nitrogen is not held by the blackout in an added city', async () => {
    const f = await fixture(knex);
    await knex('customers').where({ id: f.customerId }).update({ city: 'Anna Maria', zip: '34216' });
    const [herbicide] = await knex('products_catalog').insert({ name: 'Fixture herbicide', category: 'herbicide', active: true }).returning('*');
    expect(blackouts(await applicationLimits.checkLimits(f.customerId, herbicide.id, new Date('2026-07-15T16:00:00Z'), knex, {}))).toEqual([]);
  });

  test('Longboat Key gets both counties blackouts', async () => {
    const found = blackouts(await judge('Longboat Key', '2026-07-15', '34228'));
    expect(found).toHaveLength(2);
    expect(found.join(' ')).toMatch(/manatee county/);
    expect(found.join(' ')).toMatch(/sarasota county/);
    expect(blackouts(await judge('Longboat Key', '2026-10-15', '34228'))).toEqual([]);
  });

  test('an Englewood-area shared ZIP (34223) is Sarasota and Charlotte: only the Sarasota blackout row exists, so one entry, never Manatee', async () => {
    const found = blackouts(await judge('Somewhere', '2026-07-15', '34223'));
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(/sarasota county/);
    const lbk = blackouts(await judge('Somewhere', '2026-07-15', '34243'));
    expect(lbk.join(' ')).toMatch(/sarasota county/);
    expect(lbk.join(' ')).toMatch(/manatee county/);
  });

  test('Englewood: a Charlotte-side ZIP no longer loads Sarasota\'s blackout; a shared ZIP loads Sarasota once; a Sarasota-only ZIP and no ZIP load Sarasota', async () => {
    expect(blackouts(await judge('Englewood', '2026-07-15', '33947'))).toEqual([]);
    expect(blackouts(await judge('Englewood', '2026-07-15', '34224'))).toEqual([expect.stringMatching(/sarasota county/)]);
    expect(blackouts(await judge('Englewood', '2026-07-15', '34295'))).toEqual([expect.stringMatching(/sarasota county/)]);
    expect(blackouts(await judge('Englewood', '2026-07-15', ''))).toEqual([expect.stringMatching(/sarasota county/)]);
  });

  test('with the prod severity (warning, not hard_block) the blackout is a warning, not a block, in an added city', async () => {
    await knex('product_limits').where({ limit_type: 'seasonal_blackout' }).update({ severity: 'warning' });
    try {
      const result = await judge('Anna Maria', '2026-07-15', '34216');
      expect(blackouts(result)).toEqual([]);
      expect(result.warnings.filter((w) => w.type === 'seasonal_blackout')).toHaveLength(1);
      expect(result.allowed).toBe(true);
    } finally {
      await knex('product_limits').where({ limit_type: 'seasonal_blackout' }).update({ severity: 'hard_block' });
    }
  });

  test('Punta Gorda and Port Charlotte resolve to Charlotte County, which has no blackout row in product_limits: nothing is blocked, as before', async () => {
    expect(blackouts(await judge('Punta Gorda', '2026-07-15', '33950'))).toEqual([]);
    expect(blackouts(await judge('Port Charlotte', '2026-07-15', '33948'))).toEqual([]);
  });

  test('with North Port (Apr 1-Sep 30) and Charlotte County (Jun 1-Sep 30) warn-only rows seeded, blackouts warn cleanly without blocking or duplicating Sarasota', async () => {
    const migration = require('../models/migrations/20261201170000_north_port_charlotte_blackouts');
    await migration.up(knex);
    try {
      // Idempotent second run inserts nothing extra.
      await migration.up(knex);
      const seeded = await knex('product_limits').whereIn('jurisdiction', ['north_port', 'charlotte_county']);
      expect(seeded).toHaveLength(2);

      // North Port warns in April and May (two months earlier than Sarasota County) and stays allowed.
      const npApr = await judge('North Port', '2026-04-15', '34286');
      expect(npApr.allowed).toBe(true);
      expect(npApr.blocks).toEqual([]);
      expect(npApr.warnings.filter((w) => w.type === 'seasonal_blackout')).toHaveLength(1);
      expect(npApr.warnings.find((w) => w.type === 'seasonal_blackout').message).toMatch(/north port restricts nitrogen 04\/01 — 09\/30/);

      // North Port in July gets ONE warning (north_port suppresses duplicate sarasota_county blackout).
      const npJul = await judge('North Port', '2026-07-15', '34286');
      expect(npJul.allowed).toBe(true);
      expect(npJul.warnings.filter((w) => w.type === 'seasonal_blackout')).toHaveLength(1);
      expect(npJul.warnings.find((w) => w.type === 'seasonal_blackout').message).toMatch(/north port/);

      // North Port landscape plants (tree_shrub / palm) are outside North Port's Apr-May turf restriction,
      // both via explicit serviceLine and via production service context (serviceType / serviceKey / serviceCategory).
      const fTs = await fixture(knex);
      await knex('customers').where({ id: fTs.customerId }).update({ city: 'North Port', zip: '34286' });
      const npTsApr = await applicationLimits.checkLimits(fTs.customerId, fertilizer.id, new Date('2026-04-15T16:00:00Z'), knex, { serviceLine: 'tree_shrub' });
      expect(npTsApr.warnings.filter((w) => w.type === 'seasonal_blackout')).toEqual([]);
      expect(npTsApr.blocks.filter((b) => b.type === 'seasonal_blackout')).toEqual([]);

      const npTsContextApr = await applicationLimits.checkLimits(fTs.customerId, fertilizer.id, new Date('2026-04-15T16:00:00Z'), knex, {
        serviceType: 'Tree & Shrub Fertilization',
        serviceKey: 'tree_shrub_quarterly',
        serviceCategory: 'tree_shrub',
      });
      expect(npTsContextApr.warnings.filter((w) => w.type === 'seasonal_blackout')).toEqual([]);
      expect(npTsContextApr.blocks.filter((b) => b.type === 'seasonal_blackout')).toEqual([]);

      const npPalmApr = await applicationLimits.checkLimits(fTs.customerId, fertilizer.id, new Date('2026-04-15T16:00:00Z'), knex, {
        serviceType: 'Palm Tree Fertilization',
      });
      expect(npPalmApr.warnings.filter((w) => w.type === 'seasonal_blackout')).toEqual([]);

      const npNestedSvcApr = await applicationLimits.checkLimits(fTs.customerId, fertilizer.id, new Date('2026-04-15T16:00:00Z'), knex, {
        service: { service_type: 'Tree & Shrub Care', service_category_snapshot: 'tree_shrub' },
      });
      expect(npNestedSvcApr.warnings.filter((w) => w.type === 'seasonal_blackout')).toEqual([]);

      // North Port landscape plants STILL hit Sarasota County's Jun-Sep blackout row (seeded hard_block in this fixture).
      const npTsJun = await applicationLimits.checkLimits(fTs.customerId, fertilizer.id, new Date('2026-06-15T16:00:00Z'), knex, {
        serviceType: 'Tree & Shrub Fertilization',
        serviceKey: 'tree_shrub_quarterly',
        serviceCategory: 'tree_shrub',
      });
      const junHits = [...npTsJun.blocks, ...npTsJun.warnings].filter((w) => w.type === 'seasonal_blackout');
      expect(junHits).toHaveLength(1);
      expect(junHits[0].message).toMatch(/sarasota county/i);

      // North Port is clear outside the blackout (March 15, October 1), and gives a 14-day approaching info notice on March 31.
      const npMidMar = await judge('North Port', '2026-03-15', '34286');
      expect(npMidMar.warnings.filter((w) => w.type === 'seasonal_blackout')).toEqual([]);
      const npMar31 = await judge('North Port', '2026-03-31', '34286');
      expect(npMar31.warnings.filter((w) => w.type === 'seasonal_blackout' && w.severity === 'warning')).toEqual([]);
      expect(npMar31.warnings.filter((w) => w.type === 'seasonal_blackout' && w.severity === 'info')).toHaveLength(1);
      const npOct = await judge('North Port', '2026-10-01', '34286');
      expect(npOct.warnings.filter((w) => w.type === 'seasonal_blackout')).toEqual([]);

      // Charlotte County warns Jun 1-Sep 30 and stays allowed (clear May 15; approaching info on May 31).
      const chJul = await judge('Port Charlotte', '2026-07-15', '33948');
      expect(chJul.allowed).toBe(true);
      expect(chJul.blocks).toEqual([]);
      expect(chJul.warnings.filter((w) => w.type === 'seasonal_blackout')).toHaveLength(1);
      expect(chJul.warnings.find((w) => w.type === 'seasonal_blackout').message).toMatch(/charlotte county restricts nitrogen 06\/01 — 09\/30/);
      const chMidMay = await judge('Port Charlotte', '2026-05-15', '33948');
      expect(chMidMay.warnings.filter((w) => w.type === 'seasonal_blackout')).toEqual([]);
      const chMay31 = await judge('Port Charlotte', '2026-05-31', '33948');
      expect(chMay31.warnings.filter((w) => w.type === 'seasonal_blackout' && w.severity === 'warning')).toEqual([]);
      expect(chMay31.warnings.filter((w) => w.type === 'seasonal_blackout' && w.severity === 'info')).toHaveLength(1);
    } finally {
      await migration.down(knex);
    }
    const afterDown = await knex('product_limits').whereIn('jurisdiction', ['north_port', 'charlotte_county']);
    expect(afterDown).toHaveLength(0);
  });

  test('a city on no list (Tampa) is still judged by no county', async () => {
    expect(blackouts(await judge('Tampa', '2026-07-15', '33602'))).toEqual([]);
  });
});
