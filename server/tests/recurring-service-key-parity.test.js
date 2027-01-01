// The estimate page and acceptance must agree on what service a saved row is: the page's key decides the tier discount
// the customer is shown, acceptance's key decides what is scheduled and billed. They were two hand-kept copies and had
// drifted: the page did not know recurring termite foam by name.
const fs = require('fs');
const path = require('path');
const pub = require('../routes/estimate-public');
const converter = require('../services/estimate-converter');
const shared = require('../services/estimates/recurring-service-key');

const pageKey = pub.recurringServiceKey;
const acceptKey = converter.recurringServiceKey;
const cents = (dollars) => Math.round(dollars * 100);

describe('one implementation', () => {
  test('the page and acceptance use the shared module', () => {
    expect(pageKey).toBe(shared.estimatePageServiceKey);
    expect(acceptKey).toBe(shared.recurringServiceKey);
  });

  test('the shared module imports no route or service, so estimate-public cannot load in a circle', () => {
    const source = fs.readFileSync(path.join(__dirname, '../services/estimates/recurring-service-key.js'), 'utf8');
    expect([...source.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1])).toEqual(['../../utils/mosquito-misting-system', '../../utils/bed-weed-plan-identity']);
  });

  test('both are safe to hand to .map(), which passes an index and the list', () => {
    const rows = [{ service: 'rodent_trapping' }, { service: 'rodent_trapping' }];
    expect(rows.map(acceptKey)).toEqual(['rodent_trapping', 'rodent_trapping']);
    expect(rows.map(pageKey)).toEqual(['rodent', 'rodent']);
  });
});

describe('the page and acceptance give a recurring row the same key', () => {
  test.each([
    [{ service: 'pest_control', serviceKey: 'lawn_care' }, 'pest_control'],
    [{ service: null, key: 'mosquito', name: 'Lawn Care' }, 'mosquito'],
    // Recurring termite foam, by key and by each name it has been saved under.
    [{ service: 'foam_recurring' }, 'foam_recurring'],
    [{ name: 'Recurring Termite Foam' }, 'foam_recurring'],
    [{ name: 'Recurring Termite Foam Service' }, 'foam_recurring'],
    [{ name: 'Recurring Termite Foam Treatment' }, 'foam_recurring'],
    [{ name: 'Recurring Foam Treatment (Quarterly)' }, 'foam_recurring'],
    [{ service: 'commercial_foam_recurring' }, 'commercial_foam_recurring'],
    // Commercial lines keep their own keys.
    [{ service: 'commercial_lawn' }, 'commercial_lawn'],
    [{ name: 'Commercial Turf Treatment Program' }, 'commercial_lawn'],
    [{ service: 'commercial_tree_shrub' }, 'commercial_tree_shrub'],
    [{ service: 'commercial_mosquito' }, 'commercial_mosquito'],
    [{ service: 'commercial_termite_bait' }, 'commercial_termite_bait'],
    [{ service: 'commercial_rodent_bait' }, 'commercial_rodent_bait'],
    [{ service: 'commercial_pest' }, 'commercial_pest'],
    [{ name: 'Commercial Rodent Trapping' }, 'commercial_rodent_trapping'],
    // Residential programs.
    [{ service: 'rodent_bait' }, 'rodent_bait'],
    [{ name: 'Rodent Monitoring' }, 'rodent_bait'],
    [{ service: 'mosquito' }, 'mosquito'],
    [{ name: 'Mosquito Misting Service Plan' }, 'mosquito_misting'],
    [{ service: 'termite_bait' }, 'termite_bait'],
    [{ service: 'termite_bond_1yr' }, 'termite_bond_1yr'],
    [{ service: 'termite_bond_5yr' }, 'termite_bond_5yr'],
    [{ service: 'termite_bond_10yr' }, 'termite_bond_10yr'],
    [{ service: 'termite_station_rental' }, 'termite_station_rental'],
    [{ service: 'lawn_care_premium' }, 'lawn_care'],
    [{ name: 'Tree & Shrub' }, 'tree_shrub'],
    [{ name: 'Palmetto Bug Pest Control' }, 'pest_control'],
    [{}, ''],
  ])('%j is %s', (row, key) => {
    expect({ page: pageKey(row), acceptance: acceptKey(row) }).toEqual({ page: key, acceptance: key });
  });
});

describe('one-time work: the page groups it for copy, acceptance keeps its own identity', () => {
  test.each([
    [{ service: 'rodent_trapping' }, 'rodent', 'rodent_trapping'],
    [{ service: 'rodent_exclusion' }, 'rodent', 'rodent_exclusion'],
    [{ service: 'rodent_bundle_discount' }, 'rodent', 'rodent_bundle_discount'],
    [{ service: 'termite_trenching' }, 'termite_trenching', 'termite_trenching'],
    [{ name: 'Liquid Termite Treatment' }, 'termite_trenching', 'liquid_termite_treatment'],
    [{ service: 'pre_slab_termiticide' }, 'pre_slab_termiticide', 'pre_slab_termiticide'],
    [{ service: 'termite_slab_pretreat' }, 'pre_slab_termiticide', 'termite_slab_pretreat'],
  ])('%j', (row, page, acceptance) => {
    expect({ page: pageKey(row), acceptance: acceptKey(row) }).toEqual({ page, acceptance });
    // The names differ; the money must not. Neither key takes a tier discount or counts toward the tier.
    expect(pub.recurringServiceReceivesTierDiscount(row)).toBe(false);
    expect(pub.recurringServiceCountsTowardTier(row)).toBe(false);
    expect(converter.tierQualifyingRecurringServiceKeys([row])).toHaveLength(0);
  });
});

// The page's pest split, frozen prices and visit sizing go by a row's name, so its key must not trust these fields alone.
test('only acceptance reads serviceKey / service_key', () => {
  for (const row of [{ service_key: 'palm_injection', name: 'Tree Treatment' }, { serviceKey: 'palm_injection', name: 'Tree Treatment' }]) {
    expect({ page: pageKey(row), acceptance: acceptKey(row) }).toEqual({ page: 'tree_shrub', acceptance: 'palm_injection' });
  }
});

describe('quote money', () => {
  // Pest is $100 a visit; the second line is $150. A line that earns the Silver tier is 10% off.
  const quoteFor = async (line) => {
    const services = [
      { service: 'pest_control', name: 'Pest Control', mo: 33.33, perTreatment: 100, visitsPerYear: 4 },
      { mo: 50, perTreatment: 150, visitsPerYear: 4, ...line },
    ];
    const { frequencies: [frequency] } = await pub.buildPricingBundle({
      status: 'sent',
      waveguard_tier: 'Silver',
      estimate_data: { result: {
        recurring: { discount: 0.1, services },
        results: { pestTiers: [{ label: 'Quarterly', mo: 33.33, ann: 400, pa: 100, apps: 4 }] },
      } },
    });
    return {
      shown: frequency.perServiceTreatments.map((row) => [pageKey(row), cents(row.displayPrice)]),
      firstVisit: cents(pub.sameDayVisitTotalForPricingFrequency(frequency, { services })),
    };
  };

  test.each([
    ['foam saved by name only', { name: 'Recurring Termite Foam Treatment' }, 'foam_recurring', 15000],
    ['foam saved by service', { service: 'foam_recurring', name: 'Recurring Foam Treatment (Quarterly)' }, 'foam_recurring', 15000],
    ['commercial lawn', { service: 'commercial_lawn', name: 'Commercial Turf Treatment Program' }, 'commercial_lawn', 15000],
    ['palm', { service: 'palm_injection', name: 'Palm Injection' }, 'palm_injection', 15000],
    ['tree and shrub, which earns the tier', { service: 'tree_shrub', name: 'Tree & Shrub' }, 'tree_shrub', 13500],
  ])('%s', async (_label, line, key, price) => {
    expect(await quoteFor(line)).toEqual({ shown: [['pest_control', 9000], [key, price]], firstVisit: 9000 + price });
    expect(converter.tierQualifyingRecurringServiceKeys([line])).toHaveLength(price === 13500 ? 1 : 0);
  });
});
