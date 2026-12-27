const { approvedHighRates, savedRuleFindings } = require('../services/completion-office-findings');
const { productNotForGrass, loadVisitGrassProfile } = require('../services/lawn-product-grass-warnings');

const block = { code: 'high_rate_application', productId: 'p1', productName: 'Fixture', message: 'Fixture rate 2 fl oz/1k exceeds label max 1 fl oz/1k.' };

test('a rate an admin approved at the closeout does not ring; one only recorded does', () => {
  expect([...approvedHighRates({ approvedByRole: 'admin', blocks: [block] })]).toEqual(['p1']);
  expect([...approvedHighRates({ advisory: true, blocks: [block] })]).toEqual([]);
  expect([...approvedHighRates(null)]).toEqual([]);
  expect(savedRuleFindings({ manager: { advisory: true, blocks: [block] }, treeShrub: [] })).toHaveLength(1);
});

test("a product is held only on the lawn's main grass", () => {
  expect(productNotForGrass('Celsius WG', { grassType: 'bahia' })).toMatchObject({ grassLabel: expect.stringMatching(/bahia/i) });
  expect(productNotForGrass('Celsius WG', { grassType: 'st_augustine', otherGrasses: ['bahiagrass'] })).toBeNull(); // a patch
  expect(productNotForGrass('Certainty Turf Herbicide', { grassType: 'bahia' })).toBeNull(); // a caution
  expect(productNotForGrass('Celsius WG', { grassType: null })).toBeNull();
});

test('a grass read that failed is an error to a strict caller and an empty profile to the sheets', async () => {
  const failing = () => { throw new Error('synthetic'); };
  const svc = { id: 'v1', customer_id: 'c1', property_id: null };
  await expect(loadVisitGrassProfile(svc, failing, { strict: true })).rejects.toThrow('synthetic');
  await expect(loadVisitGrassProfile(svc, failing)).resolves.toEqual({ grassType: null, otherGrasses: [] });
});

test('a visit whose rows could not be read is one "could not be checked" finding', async () => {
  const { recordedLabelFindings } = require('../services/completion-label-audit');
  const failing = () => { throw new Error('synthetic'); };
  failing.isTransaction = true;
  failing.transaction = async (read) => read(failing);
  await expect(recordedLabelFindings({ svc: { service_type: 'Lawn Care' }, record: { id: 'r1' }, database: failing }))
    .resolves.toEqual([expect.objectContaining({ code: 'application_limit_check_unavailable' })]);
});

test('termite spot and foam work over 0.8 fl oz a gallon reaches the office, and soil work up to 1.6 does not', async () => {
  const { recordedLabelFindings } = require('../services/completion-label-audit');
  const row = (over) => ({
    product_id: 'p1', name: 'Taurus SC', application_rate: '1.2', rate_unit: 'fl_oz/gal', service_lines: ['termite'], label_verified_at: '2026-01-01',
    use_site_rates: [{ site: 'termite_soil', siteLabel: 'Soil', serviceLines: ['termite'], basis: 'per_gallon', unit: 'fl oz', rateMin: 0.8, rateMax: 1.6 }], ...over,
  });
  const ratesFor = async (rows, serviceType = 'Termite Spot Treatment') => {
    const chain = new Proxy(() => {}, { get: (_, key) => (key === 'then' ? (done) => done(rows) : () => chain) });
    const database = Object.assign(() => chain, { isTransaction: true, raw: async () => ({ rows: [] }) });
    database.transaction = async (read) => read(database);
    const found = await recordedLabelFindings({ svc: { service_type: serviceType, scheduled_date: '2026-12-26' }, record: { id: 'r1' }, database });
    return found.filter(({ code }) => code === 'high_rate_warning').map(({ message }) => message);
  };
  const OVER = ['Taurus SC rate 1.2 fl oz/gal exceeds label max 0.8 fl oz/gal.'];
  expect(await ratesFor([row({ application_method: 'spot_treatment' })])).toEqual(OVER);
  expect(await ratesFor([row({ product_method: 'foam' })])).toEqual(OVER);
  expect(await ratesFor([row({ application_method: 'soil_drench' })])).toEqual([]);
  // The same strength in another unit, and with nothing on file to judge by.
  expect(await ratesFor([row({ application_rate: '1.2', rate_unit: 'oz/gal', application_method: 'foam', use_site_rates: [] })])).toEqual(OVER);
  expect(await ratesFor([row({ application_rate: '120', rate_unit: 'fl_oz/100gal', application_method: 'foam' })])).toEqual(OVER);
  expect(await ratesFor([row({ application_rate: '0.8', application_method: 'foam' })])).toEqual([]);
  expect(await ratesFor([row({ application_method: 'soil_drench', application_rate: '1.8' })])).toEqual(['Taurus SC rate 1.8 fl oz/gal exceeds label max 1.6 fl oz/gal.']);
});
