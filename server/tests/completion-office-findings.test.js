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
