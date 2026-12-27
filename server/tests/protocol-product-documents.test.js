jest.mock('../models/db', () => jest.fn());
jest.mock('../services/epa-label-check-keep', () => ({
  ...jest.requireActual('../services/epa-label-check-keep'),
  keptEpaSourceStatus: jest.fn(),
}));

const db = require('../models/db');
const { keptEpaSourceStatus } = require('../services/epa-label-check-keep');
const protocols = require('../config/protocols.json');
const { loadFieldServiceDetail, loadFieldProduct } = require('../services/protocol-service-library');

const SVC_TREE_SHRUB = {
  id: '10000000-0000-4000-8000-000000000011',
  service_key: 'tree_shrub_program',
  category: 'tree_shrub',
  name: 'Tree & Shrub Care Program',
};
const SVC_BED_BUG = {
  id: '10000000-0000-4000-8000-000000000012',
  service_key: 'bed_bug_treatment',
  category: 'specialty',
  name: 'Bed Bug Treatment',
};
const SVC_BEE_WASP = {
  id: '10000000-0000-4000-8000-000000000013',
  service_key: 'bee_wasp_removal',
  category: 'specialty',
  name: 'Bee & Wasp Removal',
};
const SVC_FIRE_ANT = {
  id: '10000000-0000-4000-8000-000000000014',
  service_key: 'fire_ant',
  category: 'specialty',
  name: 'Fire Ant Control',
};
const SVC_FIRE_ANT_YARD = {
  id: '10000000-0000-4000-8000-000000000015',
  service_key: 'area_addon_fire_ant_yard',
  category: 'lawn_care',
  name: 'Fire Ant Yard Treatment',
};

const STALE_TOPCHOICE_URL = 'https://www3.epa.gov/pesticides/chem_search/ppls/000432-01217-20180320.pdf';
const LESCO_13013_GUIDE_URL = '/labels/lesco-13-0-13-510245WB-label.pdf';
const LESCO_13013_PUBLIC_URL = 'https://portal.wavespestcontrol.com/labels/lesco-13-0-13-510245WB-label.pdf';

const DIPEL_ROW = {
  id: '20000000-0000-4000-8000-000000000001',
  active: true,
  name: 'DiPel PRO DF Biological Insecticide',
  epa_reg_number: '73049-39',
  formulation: 'DF',
  label_url: 'https://example.test/dipel-pro-df-label.pdf',
  sds_url: 'https://example.test/dipel-pro-df-sds.pdf',
};

const ZYLAM_ROW = {
  id: '20000000-0000-4000-8000-000000000002',
  active: true,
  name: 'Zylam Insecticide',
  epa_reg_number: '2217-937',
  formulation: 'SL',
  label_url: 'https://example.test/zylam-label.pdf',
  sds_url: 'https://example.test/zylam-sds.pdf',
};

const LESCO_13013_ROW = {
  id: '20000000-0000-4000-8000-000000000003',
  active: true,
  name: 'LESCO 13-0-13 60% PolyPlus Landscape',
  epa_reg_number: 'N/A',
  formulation: 'granular',
  label_url: LESCO_13013_GUIDE_URL,
  sds_url: 'https://example.test/lesco-13-0-13-sds.pdf',
};

const TOPCHOICE_ROW = {
  id: '20000000-0000-4000-8000-000000000004',
  active: true,
  name: 'Topchoice Granular Insecticide',
  epa_reg_number: '101563-36',
  formulation: 'granular',
  label_url: STALE_TOPCHOICE_URL,
  sds_url: 'https://example.test/topchoice-sds.pdf',
};

function stubDb(serviceRows, catalogRows = []) {
  db.mockImplementation((table) => {
    if (table === 'services') {
      return {
        where: (cond) => {
          const filtered = serviceRows.filter((r) => !cond.id || r.id === cond.id);
          return {
            select: () => ({ orderBy: async () => filtered }),
            first: async () => filtered[0] || null,
          };
        },
      };
    }
    if (table === 'products_catalog') {
      return {
        where: (cond) => ({
          select: async () => catalogRows.filter((row) =>
            Object.entries(cond).every(([key, value]) => (['active', 'tech_selectable'].includes(key) ? (row[key] ?? true) : row[key]) === value)),
        }),
      };
    }
    return {};
  });
}

function approvedRateReview(row) {
  return {
    active: {
      status: 'approved',
      productSnapshot: {
        name: row.name,
        epa_reg_number: row.epa_reg_number,
        formulation: row.formulation,
      },
      source: { url: 'https://example.test/reviewed-label.pdf', pageCount: 5 },
      facts: {
        directions: [{
          page: 2,
          quote: 'Apply at labeled ornamental rate.',
          useSite: 'Ornamentals',
          targets: 'Listed pests',
          method: 'Foliar spray',
        }],
      },
    },
  };
}

async function productsFor(service, catalogRows = [], options = {}) {
  stubDb([service], catalogRows);
  const detail = await loadFieldServiceDetail(db, protocols, service.id, options);
  expect(detail.available).toBe(true);
  return detail.products;
}

function entriesNamed(products, name) {
  const matches = products.filter((p) => p.product === name);
  expect(matches.length).toBeGreaterThan(0);
  return matches;
}

describe('protocol-product-documents (service detail lookup)', () => {
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => jest.restoreAllMocks());

  test('tree_shrub_program (Dec) binds DiPel PRO DF only to uniquely active matching EPA and DF formulation', async () => {
    const okProducts = await productsFor(
      SVC_TREE_SHRUB,
      [DIPEL_ROW, { ...DIPEL_ROW, id: '20000000-0000-4000-8000-000000000099', active: false }],
      { month: 'Dec' },
    );
    for (const entry of entriesNamed(okProducts, 'DiPel PRO DF')) {
      expect(entry.id).toBe(DIPEL_ROW.id);
      expect(entry.labelUrl).toBe(DIPEL_ROW.label_url);
      expect(entry.sdsUrl).toBe(DIPEL_ROW.sds_url);
      expect(entry.directions).toEqual([]);
    }

    const mismatchCases = [
      [{ ...DIPEL_ROW, epa_reg_number: '73049-99' }],
      [DIPEL_ROW, { ...DIPEL_ROW, id: '20000000-0000-4000-8000-000000000010' }],
      [{ ...DIPEL_ROW, formulation: 'WDG' }],
      [{ ...DIPEL_ROW, active: false }],
    ];
    for (const catalog of mismatchCases) {
      const products = await productsFor(SVC_TREE_SHRUB, catalog, { month: 'Dec' });
      for (const entry of entriesNamed(products, 'DiPel PRO DF')) {
        expect(entry.id).toBeUndefined();
        expect(entry.labelUrl).toBeNull();
        expect(entry.sdsUrl).toBeNull();
        expect(entry.directions).toEqual([]);
      }
    }
  });

  test('tree_shrub_program (Dec) binds Zylam Liquid only to uniquely active Zylam Insecticide (2217-937, SL)', async () => {
    const okProducts = await productsFor(SVC_TREE_SHRUB, [ZYLAM_ROW], { month: 'Dec' });
    for (const entry of entriesNamed(okProducts, 'Zylam Liquid')) {
      expect(entry.labelUrl).toBe(ZYLAM_ROW.label_url);
      expect(entry.sdsUrl).toBe(ZYLAM_ROW.sds_url);
      expect(entry.directions).toEqual([]);
    }

    const mismatchCases = [
      [{ ...ZYLAM_ROW, epa_reg_number: '2217-000' }],
      [{ ...ZYLAM_ROW, formulation: 'DF' }],
      [ZYLAM_ROW, { ...ZYLAM_ROW, id: '20000000-0000-4000-8000-000000000011' }],
    ];
    for (const catalog of mismatchCases) {
      const products = await productsFor(SVC_TREE_SHRUB, catalog, { month: 'Dec' });
      for (const entry of entriesNamed(products, 'Zylam Liquid')) {
        expect(entry.labelUrl).toBeNull();
        expect(entry.sdsUrl).toBeNull();
        expect(entry.directions).toEqual([]);
      }
    }
  });

  test('tree_shrub_program (Dec) binds nonregistered LESCO 13-0-13 only on exact full name, field guide URL, granular, and N/A EPA', async () => {
    const okProducts = await productsFor(SVC_TREE_SHRUB, [LESCO_13013_ROW], { month: 'Dec' });
    for (const entry of entriesNamed(okProducts, 'LESCO 13-0-13')) {
      expect(entry.labelUrl).toBe(LESCO_13013_PUBLIC_URL);
      expect(entry.sdsUrl).toBe(LESCO_13013_ROW.sds_url);
      expect(entry.directions).toEqual([]);
    }

    const mismatchCases = [
      [{ ...LESCO_13013_ROW, label_url: '/labels/wrong-lesco-13-0-13-label.pdf' }],
      [{ ...LESCO_13013_ROW, formulation: 'liquid' }],
      [{ ...LESCO_13013_ROW, epa_reg_number: '10404-120' }],
      [LESCO_13013_ROW, { ...LESCO_13013_ROW, id: '20000000-0000-4000-8000-000000000012' }],
    ];
    for (const catalog of mismatchCases) {
      const products = await productsFor(SVC_TREE_SHRUB, catalog, { month: 'Dec' });
      for (const entry of entriesNamed(products, 'LESCO 13-0-13')) {
        expect(entry.labelUrl).toBeNull();
        expect(entry.sdsUrl).toBeNull();
        expect(entry.directions).toEqual([]);
      }
    }
  });

  test('alias links never attach rate directions even when catalog rows have approved rate reviews', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, GATE_LABEL_PIPELINE: 'true', GATE_LABEL_RATE_REVIEW: 'true' });
    keptEpaSourceStatus.mockResolvedValue('current');

    const catalog = [
      { ...DIPEL_ROW, label_rate_review: approvedRateReview(DIPEL_ROW) },
      { ...ZYLAM_ROW, label_rate_review: approvedRateReview(ZYLAM_ROW) },
      { ...LESCO_13013_ROW, label_rate_review: approvedRateReview(LESCO_13013_ROW) },
    ];
    const products = await productsFor(SVC_TREE_SHRUB, catalog, { month: 'Dec' });

    for (const [shortName, expectedUrl] of [
      ['DiPel PRO DF', DIPEL_ROW.label_url],
      ['Zylam Liquid', ZYLAM_ROW.label_url],
      ['LESCO 13-0-13', LESCO_13013_PUBLIC_URL],
    ]) {
      for (const entry of entriesNamed(products, shortName)) {
        expect(entry.labelUrl).toBe(expectedUrl);
        expect(entry.directions).toEqual([]);
      }
    }
  });

  const { PRODUCTS } = require('../models/migrations/20261227190000_diagnose_products_hidden');
  const HIDDEN = PRODUCTS.map((product, i) => ({ id: `hidden-${i}`, ...product, tech_selectable: false }));
  test.each([['absent from catalog', []], ['on it but hidden from technicians', HIDDEN]])('bed_bug_treatment CimeXa and bee_wasp_removal PT Wasp-Freeze II expose public https document links when %s', async (_state, rows) => {
    const bedBugProducts = await productsFor(SVC_BED_BUG, rows);
    for (const cimexa of entriesNamed(bedBugProducts, 'CimeXa Insecticide Dust')) {
      expect(cimexa.labelUrl).toMatch(/^https:\/\/[^\s]+$/i);
      expect(cimexa.sdsUrl).toMatch(/^https:\/\/[^\s]+$/i);
      expect(cimexa.directions).toEqual([]);
    }

    const beeWaspProducts = await productsFor(SVC_BEE_WASP, rows);
    for (const waspFreeze of entriesNamed(beeWaspProducts, 'PT Wasp-Freeze II')) {
      expect(waspFreeze.labelUrl).toMatch(/^https:\/\/[^\s]+$/i);
      expect(waspFreeze.sdsUrl).toMatch(/^https:\/\/[^\s]+$/i);
      expect(waspFreeze.directions).toEqual([]);
    }
  });

  test('fire_ant old registration 432-1217 returns only historical PDF link, no sdsUrl or directions, and documentNote referencing 101563-36', async () => {
    const products = await productsFor(SVC_FIRE_ANT, []);
    for (const topchoice of entriesNamed(products, 'Topchoice Granular Insecticide')) {
      expect(topchoice.labelUrl).toMatch(/^https:\/\/.+\/000432-01217-20180320\.pdf$/i);
      expect(topchoice.sdsUrl).toBeNull();
      expect(topchoice.directions).toEqual([]);
      expect(topchoice.documentNote).toContain('101563-36');
    }
  });

  test('an archived registration stays read-only even if a catalog record reappears', async () => {
    const old = { ...TOPCHOICE_ROW, tech_selectable: true, epa_reg_number: '432-1217', label_url: 'https://example.test/wrong.pdf' };
    const products = await productsFor(SVC_FIRE_ANT, [old]);
    const expected = { archived: true, labelUrl: STALE_TOPCHOICE_URL, sdsUrl: null, directions: [] };
    expect(products.find(p => p.product === old.name)).toMatchObject(expected);
    expect(await loadFieldProduct(db, old.id)).toMatchObject(expected);
  });

  test('area_addon_fire_ant_yard replaces stale 432-1217 Topchoice URL with Envu Bynder PDF and leaves a future updated URL untouched', async () => {
    const staleProducts = await productsFor(SVC_FIRE_ANT_YARD, [TOPCHOICE_ROW]);
    for (const topchoice of entriesNamed(staleProducts, 'Topchoice Granular Insecticide')) {
      expect(topchoice.labelUrl).toMatch(/^https:\/\/bynder\.envu\.com\/.+\.pdf$/i);
      expect(topchoice.labelUrl).not.toBe(STALE_TOPCHOICE_URL);
      expect(topchoice.sdsUrl).toBe(TOPCHOICE_ROW.sds_url);
    }

    const futureUrl = 'https://www3.epa.gov/pesticides/chem_search/ppls/101563-00036-20261201.pdf';
    const updatedProducts = await productsFor(SVC_FIRE_ANT_YARD, [{ ...TOPCHOICE_ROW, label_url: futureUrl }]);
    for (const topchoice of entriesNamed(updatedProducts, 'Topchoice Granular Insecticide')) {
      expect(topchoice.labelUrl).toBe(futureUrl);
      expect(topchoice.sdsUrl).toBe(TOPCHOICE_ROW.sds_url);
    }
  });
});

describe('document links are edition-specific', () => {
  const { labelSections, searchAliases, referenceList } = require('../services/protocol-product-documents');
  const product = { ...DIPEL_ROW, label_url: 'https://www3.epa.gov/pesticides/chem_search/ppls/073049-00039-20260901.pdf' };

  test('a new edition, formulation, name or registration never inherits a page number', () => {
    expect(labelSections(product)).toEqual([{ title: 'Ornamentals', page: 18 }]);
    for (const key of ['label_url', 'name', 'epa_reg_number', 'formulation']) {
      expect(labelSections({ ...product, [key]: 'changed' })).toBeUndefined();
    }
    expect(searchAliases([product]).get(product.id)).toBe('DiPel PRO DF');
    expect(searchAliases([product, product]).size).toBe(0);
  });

  test('separates read-only references from inventory and drops a reference after an exact match', () => {
    const refs = referenceList([{ product: TOPCHOICE_ROW.name, epa: '101563-36' }]);
    expect(refs.find(r => r.epa === '432-1217')).toMatchObject({ archived: true, documentOnly: true });
    expect(refs.every(r => r.documentOnly && !r.directions)).toBe(true);
    expect(referenceList(refs)).toEqual([]);
  });
});
