// The Tank search works Crosscheck out from the sprayer's test, as the visit card does (services/pest-band-sprayer.js).
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));
const { buildJobCard, mixForProduct } = require('../services/job-card');

const NOW = new Date('2026-12-23T18:00:00Z');
const CROSSCHECK = { id: 'cc', name: 'LESCO Crosscheck Plus', epa_reg_number: '10404-120', category: 'insecticide', default_rate: '0.33-1', default_unit: 'fl_oz/gal', label_verified_at: '2026-07-12' };
const VISIT = { customer_id: 'c1', technician_id: 'tech-1', scheduled_date: '2026-12-23', service_type: 'Quarterly Pest Control', assigned_equipment_system_id: 'sys-2' };
const waterTest = (extra) => ({ equipment_system_id: 'sys-2', system_name: 'FlowZone #2', technician_id: null, gal_per_1000: '2.000', ...extra });

function dbWith(tables) {
  const dbh = (table) => {
    const rows = tables[String(table).split(' as ')[0]] ?? [];
    const answer = () => (rows instanceof Error ? Promise.reject(rows) : Promise.resolve(rows));
    const ends = {
      first: async () => rows[0] ?? null,
      catch: (fn) => answer().catch(fn),
      then: (res, rej) => answer().then(res, rej),
    };
    // Every other query step gives the same query back.
    const chain = new Proxy(ends, { get: (target, step) => target[step] || (() => chain) });
    return chain;
  };
  dbh.raw = (sql) => sql;
  return dbh;
}
const search = (tests, { visit = {}, addons = [] } = {}) => mixForProduct('cc', 1, {
  serviceId: 'svc1', now: NOW, deps: { getHourly: async () => [] },
  dbh: dbWith({ scheduled_services: [{ ...VISIT, ...visit }], products_catalog: [CROSSCHECK], scheduled_service_addons: addons, sprayer_method_tests: tests }),
});
const said = ({ warnings }) => warnings.filter((text) => /mixed weaker|could not be read/.test(text));

test('a sprayer tested over the target gets the lowered mix, and the reason', async () => {
  const mix = await search([waterTest()]);
  expect(mix).toMatchObject({ amount: 0.5, ratePerGallon: { lo: 0.5 } });
  expect(said(mix)).toEqual([expect.stringMatching(/2 fl oz per 4 gal, not 2\.5\. FlowZone #2 puts down 2 gal/)]);
  // The sprayer's own band test is its volume here: nothing says to use another sprayer or that it has no calibration.
  expect(mix.warnings.join(' ')).not.toMatch(/Use a sprayer at|No sprayer calibration/);
});

test('not tested, or tested within the label: the house mix, with nothing extra said', async () => {
  for (const tests of [[], [waterTest({ gal_per_1000: '1.500' })]]) {
    const mix = await search(tests);
    expect(mix.amount).toBeCloseTo(0.625, 2);
    expect(said(mix)).toEqual([]);
  }
});

test('tests that cannot be read are said beside the amount', async () => {
  expect(said(await search(new Error('down')))).toEqual(['The sprayer test could not be read. Check it before you mix.']);
});

test('a tick visit keeps its own Crosscheck rate', async () => {
  const mix = await search([waterTest()], { visit: { service_type: 'Tick Control Service' } });
  expect(mix.amount).toBe(0.5);
  expect(said(mix)).toEqual([]);
});

test('a pest add-on on another service gets the lowered mix too', async () => {
  const mix = await search([waterTest()], {
    visit: { service_type: 'Tree & Shrub Care', service_category: 'tree_shrub' },
    addons: [{ service_name: 'Quarterly Pest Control', category: 'pest_control' }],
  });
  expect(mix).toMatchObject({ amount: 0.5, context: { line: 'Quarterly Pest Control' } });
  expect(said(mix)).toHaveLength(1);
});

test('the visit card shows the same lowered mix, on the visit and on a pest add-on', async () => {
  const pestRow = ({ procedure }) => procedure.mixRates.find((row) => row.product === CROSSCHECK.name);
  const card = (visit, addons = []) => buildJobCard('svc1', {
    now: NOW, deps: { getHourly: async () => [] },
    dbh: dbWith({ scheduled_services: [{ id: 'svc1', ...VISIT, ...visit }], products_catalog: [CROSSCHECK], scheduled_service_addons: addons, sprayer_method_tests: [waterTest()] }),
  });
  const { protocol } = await card({});
  expect(pestRow(protocol)).toMatchObject({ perGallon: { amount: 0.5 }, note: expect.stringMatching(/mixed weaker/) });
  const other = await card({ service_type: 'Tree & Shrub Care', service_category: 'tree_shrub' }, [{ service_name: 'Quarterly Pest Control', category: 'pest_control' }]);
  expect(pestRow(other.protocol.addons[0])).toMatchObject({ perGallon: { amount: 0.5 } });
});
