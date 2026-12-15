/**
 * Specialty Service Details PDF guides (PR 2B):
 *   german_roach, bed_bug, flea, wasp, mosquito_misting.
 */
jest.mock('../models/db', () => {
  const rows = { products: [], usage: [], estimate: null };
  const db = jest.fn((table) => {
    if (table === 'products_catalog') {
      const q = { where: jest.fn(() => q), select: jest.fn(() => q), orderBy: jest.fn(async () => rows.products) };
      db.__lastCatalogWhere = q.where;
      return q;
    }
    if (table === 'service_product_usage') {
      const q = { whereIn: jest.fn(() => q), select: jest.fn(async () => rows.usage) };
      return q;
    }
    if (table === 'estimates') {
      const q = { where: jest.fn(() => q), forUpdate: jest.fn(() => q), first: jest.fn(async () => rows.estimate) };
      return q;
    }
    const empty = { where: jest.fn(() => empty), whereIn: jest.fn(() => empty), select: jest.fn(async () => []), first: jest.fn(async () => null) };
    return empty;
  });
  db.__rows = rows;
  return db;
});
jest.mock('../services/logger', () => ({ warn: jest.fn(), info: jest.fn(), error: jest.fn() }));
jest.mock('express-rate-limit', () => () => (req, res, next) => next());

const db = require('../models/db');
const {
  SERVICE_DETAILS_COPY,
  serviceGuideLabel,
  serviceDetailsAvailable,
  buildServiceDetailsContent,
} = require('../services/estimate-service-details');
const { renderServiceDetailsPdf } = require('../services/pdf/service-details-pdf');
const { estimateServiceDetailsScope, availableServiceGuidesForEstimate } = require('../routes/estimate-public');

const CLEANOUT_KEYS = ['german_roach', 'bed_bug', 'flea', 'wasp', 'mosquito_misting'];

function collectStrings(value, out = []) {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, out));
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => collectStrings(v, out));
  return out;
}

describe('specialty cleanout service-details guides (PR 2B)', () => {
  beforeEach(() => {
    db.__rows.products = [];
    db.__rows.usage = [];
    db.__rows.estimate = null;
    jest.clearAllMocks();
  });

  test.each(CLEANOUT_KEYS)('%s passes FIFRA/brand/guarantee compliance and renders valid PDF', async (key) => {
    expect(serviceDetailsAvailable(key)).toBe(true);
    expect(SERVICE_DETAILS_COPY[key].title).toMatch(/Service Details$/);
    expect(serviceGuideLabel(key)).not.toBe('Service');
    const content = await buildServiceDetailsContent(key, { customer_name: 'Shakedown T.', address: '100 Main St', token: `tok-${key}` });
    const allText = collectStrings({
      title: content.title, tagline: content.tagline, included: content.included,
      process: content.process, sections: content.sections, faq: content.faq,
      safety: content.safety?.heading, ctaMicro: content.ctaMicro, ctaSubtext: content.ctaSubtext,
    }).join('\n');

    expect(allText).not.toMatch(/\b(safe|pet[- ]?safe|non[- ]?toxic|harmless|epa[- ]?approved)\b/i);
    expect(allText).not.toMatch(/\b\d+\s*(?:-\s*\d+\s*)?(?:min|minute|minutes|hour|hours)\b/i);
    expect(allText).not.toMatch(/Waves Pest Control & Lawn Care|Waves Lawn & Pest/i);
    expect(allText).not.toMatch(/money[- ]back|100% guarantee/i);

    const pdf = await renderServiceDetailsPdf(content);
    expect(Buffer.isBuffer(pdf)).toBe(true);
    expect(pdf.length).toBeGreaterThan(1500);
    expect(pdf.subarray(0, 5).toString('utf8')).toBe('%PDF-');
  }, 15000);

  test('dynamic scopes isolate to matching rows, reject vehicle_german_roach, and gate bed_bug/flea warranties & misting products', async () => {
    const heavyResidentialRoach = await buildServiceDetailsContent('german_roach', {
      estimate_data: { result: { oneTime: { items: [{ service: 'german_roach', label: 'German Roach Cleanout', price: 650, visits: 4 }] } } },
    });
    expect(heavyResidentialRoach.ctaMicro).toContain('4-visit cleanout');
    expect(heavyResidentialRoach.ctaMicro).toContain('No recurring contract');

    const commercialRoach = await buildServiceDetailsContent('german_roach', {
      estimate_data: { result: { oneTime: { items: [{ service: 'commercial_roach', label: 'Commercial Roach 4-Visit', price: 950, visits: 4 }] } } },
    });
    expect(commercialRoach.ctaMicro).toContain('4-visit commercial');
    expect(commercialRoach.faq.join('\n')).not.toContain('two visits');

    const unflaggedBedBug = await buildServiceDetailsContent('bed_bug', {
      estimate_data: { result: { oneTime: { items: [{ service: 'bed_bug', label: 'Bed Bug Treatment', price: 950 }] } } },
    });
    expect(unflaggedBedBug.included.join('\n')).not.toContain('Written 30-day treated-area callback coverage');

    db.__rows.products = [{ id: 'p-cf', name: 'Crossfire', epa_reg_number: '1021-2776', active_ingredient: 'Clothianidin' }];
    const heatBedBug = await buildServiceDetailsContent('bed_bug', {
      estimate_data: { result: { oneTime: { items: [{ service: 'bed_bug_heat', label: 'GreenTech Heat Treatment', price: 1850, warrantyEligible: true }, { service: 'german_roach', label: 'Commercial Roach', price: 600 }] } } },
    });
    expect(heatBedBug.showProducts).toBe(false);
    expect(heatBedBug.products).toEqual([]);
    expect(heatBedBug.ctaMicro).toContain('GreenTech ePro 600');
    expect(heatBedBug.included.join('\n')).toContain('Written 30-day treated-area callback');

    const interiorFlea = await buildServiceDetailsContent('flea', {
      estimate_data: { result: { oneTime: { items: [{ service: 'flea_interior', label: 'Interior Flea Treatment', price: 295 }] } } },
    });
    expect(interiorFlea.included.join('\n')).not.toContain('Exterior treatment');

    const waspTreatmentOnly = await buildServiceDetailsContent('wasp', {
      estimate_data: { result: { oneTime: { items: [{ service: 'wasp', label: 'Wasp Nest Treatment Only (no removal)', price: 175 }] } } },
    });
    expect(waspTreatmentOnly.included.join('\n')).toContain('optional add-on');

    db.__rows.products = [
      { id: 'p-ms', name: 'Sector Misting Concentrate', epa_reg_number: '1021-2562', active_ingredient: 'Permethrin' },
      { id: 'p-rp', name: 'Riposte Misting Concentrate', epa_reg_number: '1021-1871', active_ingredient: 'Pyrethrins' },
    ];
    const botanicalMisting = await buildServiceDetailsContent('mosquito_misting', {
      estimate_data: { misting: { refill: { solution: 'natural' } }, result: { oneTime: { items: [{ service: 'mosquito_misting_service', label: 'Mosquito Misting Service Plan', price: 199 }] } } },
    });
    expect(botanicalMisting.products).toEqual([]);
    expect(botanicalMisting.showProducts).toBe(false);

    const premiumMisting = await buildServiceDetailsContent('mosquito_misting', {
      estimate_data: { misting: { refill: { solution: 'premium' } }, result: { oneTime: { items: [{ service: 'mosquito_misting_service', label: 'Mosquito Misting Service Plan', price: 249 }] } } },
    });
    expect(premiumMisting.products.map((p) => p.id)).toEqual(['p-rp']);

    const subcontractHeat = await buildServiceDetailsContent('bed_bug', {
      estimate_data: { result: { oneTime: { items: [{ service: 'bed_bug', label: 'Whole-Home Thermal Treatment', equipment: 'SUBCONTRACT', price: 2900 }] } } },
    });
    expect(subcontractHeat.included.join('\n')).not.toContain('GreenTech ePro 600');
    expect(subcontractHeat.faq.map((q) => q.a).join('\n')).not.toContain('GreenTech ePro 600');
    expect(subcontractHeat.products).toEqual([]);
    expect(subcontractHeat.showProducts).toBe(false);

    const yardOnlyFlea = await buildServiceDetailsContent('flea', {
      estimate_data: { result: { oneTime: { items: [{ service: 'flea_yard', label: 'Yard Only Flea', price: 195 }] } } },
    });
    expect(yardOnlyFlea.included.join('\n')).not.toContain('Indoor broadcast');

    const addonAndHoneybee = await estimateServiceDetailsScope({
      estimate_data: {
        result: {
          oneTime: {
            items: [
              { service: 'area_addon', label: 'Flea Yard Add-On', price: 79 },
              { service: 'stinging_insect_v2', label: 'Live Honeybee Relocation', price: 450 },
            ],
          },
        },
      },
    });
    expect(addonAndHoneybee.keys.has('flea')).toBe(false);
    expect(addonAndHoneybee.keys.has('wasp')).toBe(false);

    const chemicalBedBug = await buildServiceDetailsContent('bed_bug', {
      estimate_data: { result: { oneTime: { items: [{ service: 'bed_bug_chemical', label: 'Bed Bug Chemical Treatment', price: 950 }] } } },
    });
    expect(chemicalBedBug.sections[0].bullets.join('\n')).not.toContain('GreenTech');

    const engineKeys = await estimateServiceDetailsScope({
      estimate_data: {
        result: {
          oneTime: {
            items: [
              { service: 'flea_package', label: 'Flea Package', price: 325 },
              { service: 'stinging_insect_v2', label: 'Stinging Insect Service', price: 215 },
              { service: 'mosquito_misting_installation', label: 'Misting System Install', price: 3200 },
              { service: 'rodent_guarantee_combo', label: 'Rodent Guarantee Combo', price: 399 },
            ],
          },
        },
      },
    });
    expect(engineKeys.keys.has('flea')).toBe(true);
    expect(engineKeys.keys.has('wasp')).toBe(true);
    expect(engineKeys.keys.has('mosquito_misting')).toBe(true);
    expect(engineKeys.keys.has('rodent')).toBe(true);

    const vehicleScope = await estimateServiceDetailsScope({
      estimate_data: { result: { oneTime: { items: [{ service: 'vehicle_german_roach', label: 'Vehicle German Roach Treatment (2 Visits)', price: 325 }] } } },
    });
    expect(vehicleScope.keys.has('german_roach')).toBe(false);
  });

  test('scope gating unlocks all 5 priced cleanout guides, labels each distinctly, and blocks unpriced quoteRequired rows', async () => {
    const quote = {
      estimate_data: {
        result: {
          oneTime: {
            items: [
              { service: 'german_roach', label: 'German Roach', price: 425 },
              { service: 'bed_bug', label: 'Bed Bug', price: 1200 },
              { service: 'flea', label: 'Flea', price: 325 },
              { service: 'wasp', label: 'Wasp', price: 195 },
              { service: 'mosquito_misting_install', label: 'Misting Install', price: 3200 },
            ],
          },
        },
      },
    };
    const scope = await estimateServiceDetailsScope(quote);
    CLEANOUT_KEYS.forEach((k) => expect(scope.keys.has(k)).toBe(true));
    const guides = await availableServiceGuidesForEstimate(quote);
    expect(guides).toEqual([
      { key: 'german_roach', label: 'German Roach Cleanout' },
      { key: 'bed_bug', label: 'Bed Bug Treatment' },
      { key: 'flea', label: 'Flea Treatment' },
      { key: 'wasp', label: 'Wasp & Hornet' },
      { key: 'mosquito_misting', label: 'Mosquito Misting' },
    ]);

    const unpriced = {
      estimate_data: {
        result: { oneTime: { items: [{ service: 'bed_bug_heat', label: 'Bed Bug Heat', amount: null, quoteRequired: true }] } },
      },
    };
    expect((await estimateServiceDetailsScope(unpriced)).keys.has('bed_bug')).toBe(false);
  });
});
