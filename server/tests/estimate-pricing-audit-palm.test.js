/** Pricing audit: a palm injection is costed from its own treatment's list, for every palm on the quote (owner 2026-12-22). */
const { buildEstimatePricingAudit } = require('../services/estimate-pricing-audit');
const { pricePalmInjection } = require('../services/pricing-engine/service-pricing');
const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');

const product = (service_type, product_name, usage_amount, usage_unit, best_price, unit_size_oz, container_size) => ({
  service_type, product_name, usage_amount, usage_unit, best_price, unit_size_oz, container_size,
  usage_per_1000sf: null, notes: null, cost_per_unit: null, unit_weight_oz: null, inventory_unit: null,
});
const inventory = {
  available: true,
  rows: [
    product('Palm Nutrition Injection', 'Palm-Jet', '0.5', 'fl_oz', '125.63', '33.814', '1 L'),
    product('Palm Insecticide Injection', 'Ima-Jet 10', '0.5', 'fl_oz', '427.75', '33.814', '1 L'),
    product('Palm Fungal Injection', 'PHOSPHO-Jet', '1.35', 'fl_oz', '80.35', '33.814', '1 L'),
    product('Palm Fusarium Wilt Injection', 'Propizol', '2.7', 'fl_oz', '79.99', '33.814', '1 L'),
    product('Palm Lethal Bronzing Injection', 'Arbor OTC', '2.8', 'g', '625', '5', '5 oz'),
    product('Palm Tree-Age Injection', 'Tree-Age G-4', '1', 'fl_oz', '476', '32', '1 qt'),
  ],
};
const audit = async (data) => {
  const { lines } = await buildEstimatePricingAudit({ estimate_data: data }, { inventory });
  return lines.filter((line) => line.serviceKey === 'palm_injection');
};
const mapped = (injection) => ({ result: { recurring: { services: [], palmInjectionMo: 50, palmInjectionAnn: 600 }, results: { injection } } });

describe('estimate pricing audit: palm injection', () => {
  test('lethal bronzing costs each palm on each of its four visits, on both saved shapes', async () => {
    const engineLine = pricePalmInjection({}, { treatmentType: 'lethalBronzing', palmCount: 3, palmStatus: 'healthy_preventive', customPricePerPalm: 125 });
    const [raw] = await audit({ engineResult: { lineItems: [engineLine] } });
    const [summary] = await audit(mapped({ palms: 3, treatmentLabel: engineLine.treatmentLabel, appsPerYear: 4 }));
    for (const line of [raw, summary]) {
      expect(line.cogs.lines).toEqual([expect.objectContaining({ productName: 'Arbor OTC', costTiming: 'per_visit' })]);
      expect(line.cogs).toMatchObject({ totalPerVisit: 37.04, fixedCost: 0, visitsPerYear: 4, estimatedCost: 148.16 });
      expect(line.warnings.join()).not.toMatch(/count|normalized|Missing/);
    }
  });

  test.each([
    ['Palm Nutrition Injection', ['Palm-Jet']],
    ['Preventive Palm Insecticide', ['Ima-Jet 10']],
    ['Palm Fungal Treatment', ['PHOSPHO-Jet']],
    ['Tree-Age G-4 Specialty Injection', ['Tree-Age G-4']],
    ['Nutrition + Insecticide', ['Palm-Jet', 'Ima-Jet 10']],
  ])('%s uses only its own products', async (treatmentLabel, products) => {
    const [line] = await audit(mapped({ palms: 2, treatmentLabel, appsPerYear: 1 }));
    expect(line.cogs.lines.map((row) => row.productName)).toEqual(products);
  });

  test('a fungal quote costs the product it picked, on both saved shapes', async () => {
    const quote = (selectedProduct) => generateEstimate({
      homeSqFt: 2000, lotSqFt: 9000,
      services: { palm: { treatmentType: 'fungal', palmCount: 2, selectedProduct, intervalMonths: 4, diagnosisConfirmed: true } },
    });
    for (const [selected, name, cost] of [['Propizol', 'Propizol', 12.77], ['PHOSPHO-Jet', 'PHOSPHO-Jet', 6.42]]) {
      const engine = quote(selected);
      const summary = mapV1ToLegacyShape(engine);
      expect(summary.results.injection.selectedProduct).toBe(selected);
      for (const data of [{ engineResult: engine }, { result: summary }]) {
        const [line] = await audit(data);
        expect(line.cogs.lines.map((row) => row.productName)).toEqual([name]);
        expect(line.cogs.totalPerVisit).toBe(cost);
        expect(line.warnings.join()).not.toMatch(/not saved/);
      }
    }
  });

  test('an older fungal quote without its product says the cost is PHOSPHO-jet', async () => {
    const [line] = await audit(mapped({ palms: 2, treatmentLabel: 'Palm Fungal Treatment', appsPerYear: 1 }));
    expect(line.cogs.lines.map((row) => row.productName)).toEqual(['PHOSPHO-Jet']);
    expect(line.warnings).toContain('Fungal product not saved, so the cost uses PHOSPHO-jet');
  });

  test('with no saved palm count the cost covers one palm and says so', async () => {
    const [line] = await audit(mapped({ treatmentLabel: 'Palm Nutrition Injection' }));
    expect(line.cogs.totalPerVisit).toBe(1.86);
    expect(line.warnings).toContain('Palm-Jet: palm count not saved, so the cost covers one palm');
  });

  test('an unknown treatment stays without a cost', async () => {
    const [line] = await audit(mapped({ palms: 2, treatmentLabel: 'Something else' }));
    expect(line.cogs.status).toBe('missing_cogs');
  });
});
