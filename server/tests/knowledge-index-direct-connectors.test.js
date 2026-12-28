'use strict';

/**
 * Direct knowledge-index connectors (Phase 1 of Waves Knowledge Base unification):
 * company_facts, product_catalog, pricing, and cogs.
 */

const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
jest.mock('../services/logger', () => mockLogger);

const mockReadVerifiedFacts = jest.fn();
jest.mock('../services/company-facts-bank', () => ({
  readVerifiedFacts: (...args) => mockReadVerifiedFacts(...args),
}));

const mockSyncConstantsFromDB = jest.fn();
const mockPricingConstants = {
  PEST: {
    base: 159,
    floor: 129,
    footprintBrackets: [{ sqft: 2000, adj: 0 }, { sqft: 3500, adj: 20 }],
    aboveTableStartSqFt: 5500,
    aboveTablePer1000: 8,
    additionalAdjustments: {
      poolCageSmall: 5, poolCageMedium: 10, poolCageLarge: 15, poolCageOversized: 20, poolNoCage: 0,
      shrubs_light: 0, shrubs_moderate: 5, shrubs_heavy: 10,
      complexity_simple: 0, complexity_moderate: 5, complexity_complex: 10,
      nearWater: 5, indoor: 10, attachedGarage: 0,
    },
    frequencyDiscounts: { v2: { quarterly: 1, bimonthly: 0.9, monthly: 0.8 } },
    pestInitialRoach: {
      regular: [{ price: 249 }, { price: 299 }],
      german: [{ price: 399 }],
      regular_standalone: [{ price: 279 }],
    },
    initialFee: 99,
  },
  PROPERTY_TYPE_ADJ: { townhome_end: -10, townhome_interior: -15, duplex: 0, condo_ground: -20, condo_upper: -25 },
  WAVEGUARD: { tiers: { bronze: { discount: 0 }, silver: { discount: 0.05 }, gold: { discount: 0.1 }, platinum: { discount: 0.15 } } },
  LAWN_TIERS: { complete: { label: 'Complete', hidden: false } },
  LAWN_PRICING_V2: { pricingVersion: 'LAWN_PRICING_V2' },
  SPECIALTY: { germanRoach: { price: 350, visits: 2 } },
};
jest.mock('../services/pricing-engine', () => ({
  syncConstantsFromDB: (...args) => mockSyncConstantsFromDB(...args),
  constants: mockPricingConstants,
}));

let mockProducts = [];
let mockUsage = [];
const mockDbCalls = [];

jest.mock('../models/db', () => jest.fn((table) => {
  const rec = { table, selectArgs: null, whereArgs: [], orderByArgs: null };
  mockDbCalls.push(rec);
  const qb = {
    where(...args) { rec.whereArgs.push(args); return qb; },
    join() { return qb; },
    orderBy(arg) { rec.orderByArgs = arg; return qb; },
    select(...args) { rec.selectArgs = args; return qb; },
    then(resolve, reject) {
      const rows = table === 'products_catalog' ? mockProducts : table === 'service_product_usage' ? mockUsage : [];
      return Promise.resolve(rows).then(resolve, reject);
    },
  };
  return qb;
}));

const { CONNECTORS, loadCorpus } = require('../services/knowledge-index/connectors');
const { COMPANY_FACTS } = require('../services/sms-company-facts');

const connector = (source) => CONNECTORS.find((c) => c.source === source);

beforeEach(() => {
  mockLogger.error.mockClear();
  mockLogger.warn.mockClear();
  mockReadVerifiedFacts.mockReset().mockResolvedValue({ facts: [], consideredIds: [] });
  mockSyncConstantsFromDB.mockReset().mockResolvedValue(true);
  mockProducts = [];
  mockUsage = [];
  mockDbCalls.length = 0;
});

describe('company_facts connector', () => {
  test('indexes standing COMPANY_FACTS lines plus verified bank rows with stable IDs', async () => {
    mockReadVerifiedFacts.mockResolvedValue({
      facts: [{ id: 'fact-uuid-1', topic: 'Billing', text: 'We accept checks mailed to the office.', approvedAt: '2026-11-28T12:00:00Z' }],
      consideredIds: ['fact-uuid-1'],
    });

    const docs = await loadCorpus(connector('company_facts'));
    expect(docs).not.toBeNull();
    expect(docs.length).toBe(COMPANY_FACTS.length + 1);

    const bankDoc = docs.find((d) => d.sourceId === 'bank-fact-uuid-1');
    expect(bankDoc).toEqual({
      sourceId: 'bank-fact-uuid-1',
      title: 'Company Fact — Billing',
      content: 'We accept checks mailed to the office.',
      metadata: { origin: 'bank', topic: 'Billing', audience: 'customer' },
      sourceUpdatedAt: '2026-11-28T12:00:00Z',
    });

    const payingDoc = docs.find((d) => d.content.startsWith('Paying:'));
    expect(payingDoc.sourceId).toMatch(/^code-[0-9a-f]{12}$/);
    expect(payingDoc.title).toBe('Company Fact — Paying');
    expect(payingDoc.metadata).toEqual({ origin: 'code', audience: 'customer' });
  });

  test('fails closed (returns null via loadCorpus) when bank verification fails', async () => {
    mockReadVerifiedFacts.mockRejectedValue(new Error('db offline'));
    const docs = await loadCorpus(connector('company_facts'));
    expect(docs).toBeNull();
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('connector company_facts failed'));
  });
});

describe('product_catalog connector', () => {
  test('keeps real product category and never selects or emits vendor prices', async () => {
    mockProducts = [
      {
        id: 11, name: 'Nitrile Gloves', category: 'ppe', container_size: '100 ct box',
        best_price: '19.99', best_vendor: 'Supply Co', updated_at: '2026-11-20T00:00:00Z',
      },
      {
        id: 22, name: 'Sample Herbicide', category: 'herbicide', active_ingredient: 'Sampleazole',
        default_rate: '2', default_unit: 'oz', signal_word: 'Caution',
        best_price: '139.50', best_vendor: 'Vendor X', updated_at: '2026-11-21T00:00:00Z',
      },
    ];

    const docs = await loadCorpus(connector('product_catalog'));
    expect(docs).toHaveLength(2);

    const gloves = docs.find((d) => d.sourceId === '11');
    expect(gloves.metadata.category).toBe('ppe');
    expect(gloves.content).toContain('Category: ppe');
    expect(gloves.content).not.toMatch(/19\.99|Supply Co|Best Price/);

    const herb = docs.find((d) => d.sourceId === '22');
    expect(herb.content).toContain('Default Rate: 2 oz');
    expect(herb.content).not.toMatch(/139\.50|Vendor X|Best Price/);

    const selectCols = mockDbCalls.find((c) => c.table === 'products_catalog').selectArgs;
    expect(selectCols).not.toContain('best_price');
    expect(selectCols).not.toContain('best_vendor');
  });
});

describe('pricing connector', () => {
  test('renders live pricing constants after DB sync', async () => {
    const docs = await loadCorpus(connector('pricing'));
    expect(mockSyncConstantsFromDB).toHaveBeenCalledTimes(1);
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      sourceId: 'pricing-engine-current',
      title: 'Pest & Lawn Pricing Engine',
      metadata: { category: 'pricing', audience: 'internal' },
    });
    expect(docs[0].content).toContain('Base price: $159/visit | Floor: $129');
  });

  test('fails closed when syncConstantsFromDB returns false', async () => {
    mockSyncConstantsFromDB.mockResolvedValue(false);
    const docs = await loadCorpus(connector('pricing'));
    expect(docs).toBeNull();
    expect(mockLogger.error).toHaveBeenCalledWith(expect.stringContaining('connector pricing failed'));
  });
});

describe('cogs connector', () => {
  test('groups per-service COGS deterministically and skips blank service_type rows', async () => {
    mockUsage = [
      {
        service_type: 'General Pest', product_name: 'Sample SC', active_ingredient: 'Fipronil 9.1%',
        best_price: '174.72', unit_size_oz: '78.00', cost_per_unit: null, cost_unit: null,
        usage_amount: '1.0000', usage_unit: 'bottle', usage_per_1000sf: null, notes: '',
      },
      {
        service_type: '  ', product_name: 'Ignored', best_price: '10', usage_amount: '1', usage_unit: 'bottle',
      },
    ];

    const docs = await loadCorpus(connector('cogs'));
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      sourceId: 'general-pest',
      title: 'General Pest — Cost of Goods',
      metadata: { serviceType: 'General Pest', audience: 'internal' },
    });
    expect(docs[0].content).toContain('Total COGS per application: $174.72');
  });
});
