'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/audit-log', () => ({
  auditServiceCatalogChange: jest.fn(async () => ({})),
  auditServicePackageChange: jest.fn(async () => ({})),
}));

const db = require('../models/db');
const fixtures = require('../../shared/fixtures/search-match-fixtures.json');
const {
  cleanSearchInput,
  normalizeSearchText,
  joinHyphenApostropheText,
  tokenizeSearch,
  escapeLikePattern,
  isPhoneOnlyQuery,
  extractPhoneSearchDigits,
  parseMixedSearch,
  matchesRecordQuery,
} = require('../../shared/search-query.cjs');
const {
  filterAndRankServices,
  servicePickerSubtitle,
  isTermiteInspectionSearch,
  WDO_PICKER_SUBTITLE,
} = require('../../shared/service-search.cjs');
const serviceLibrary = require('../services/service-library');

describe('shared search-query normalization and phone extraction', () => {
  test.each(fixtures.normalizationCases)('$label', (tc) => {
    if (tc.cleaned !== undefined) expect(cleanSearchInput(tc.input)).toBe(tc.cleaned);
    if (tc.normalized !== undefined) expect(normalizeSearchText(tc.input)).toBe(tc.normalized);
    if (tc.joined !== undefined) expect(joinHyphenApostropheText(tc.input)).toBe(tc.joined);
    if (tc.tokens !== undefined) expect(tokenizeSearch(tc.input)).toEqual(tc.tokens);
    if (tc.phoneOnlyDigits !== undefined) expect(extractPhoneSearchDigits(tc.input)).toBe(tc.phoneOnlyDigits);
    if (tc.escapedLike !== undefined) expect(escapeLikePattern(tc.input)).toBe(tc.escapedLike);
  });

  test.each(fixtures.phoneCases)('phone parsing for "$input"', (tc) => {
    expect(isPhoneOnlyQuery(tc.input)).toBe(tc.phoneOnly);
    expect(extractPhoneSearchDigits(tc.input)).toBe(tc.digits);
  });

  test('mixed search keeps house numbers matchable as text OR phone without forcing phone-only', () => {
    const parsed = parseMixedSearch('smith 1450');
    expect(parsed.phoneOnlyDigits).toBe('');
    expect(parsed.searchUnits).toEqual([
      { text: 'smith', phoneDigits: '', phoneOnly: false },
      { text: '1450', phoneDigits: '1450', phoneOnly: false },
    ]);
    expect(matchesRecordQuery(['Example Smith', '1450 Oak Ln'], 'smith 1450', { phones: ['+19415550100'] })).toBe(true);
    expect(matchesRecordQuery(['Example Smith', '200 Pine St'], 'smith 1450', { phones: ['+19415551450'] })).toBe(true);
    expect(matchesRecordQuery(['Example Smith', '200 Pine St'], 'smith 1450', { phones: ['+19415550100'] })).toBe(false);
  });

  test('mixed search collapses formatted phone spans alongside a name', () => {
    const parsed = parseMixedSearch('smith (941) 555-0199');
    expect(parsed.searchUnits).toEqual([
      { text: '941 555 0199', phoneDigits: '9415550199', phoneOnly: false },
      { text: 'smith', phoneDigits: '', phoneOnly: false },
    ]);
    expect(matchesRecordQuery(['Example Smith'], 'smith (941) 555-0199', { phones: ['+19415550199'] })).toBe(true);
    expect(matchesRecordQuery(['Example Smith'], 'smith (941) 555-0199', { phones: ['+19415550100'] })).toBe(false);
  });
});

describe('shared service-search fixtures (picker & catalog modes)', () => {
  test.each(fixtures.servicePickerCases)('picker query "$query"', (tc) => {
    const ranked = filterAndRankServices(fixtures.catalogServices, tc.query, { includeDescription: false });
    const keys = ranked.map((s) => s.service_key);
    if (tc.expectedKeys) expect(keys).toEqual(tc.expectedKeys);
    if (tc.expectedTopKey) expect(keys[0]).toBe(tc.expectedTopKey);
  });

  test.each(fixtures.serviceCatalogDescriptionCases)('catalog mode query "$query" ranks title/alias above description', (tc) => {
    const ranked = filterAndRankServices(fixtures.catalogServices, tc.query, { includeDescription: true });
    const keys = ranked.map((s) => s.service_key);
    expect(keys[0]).toBe(tc.expectedTopKey);
    for (const k of tc.mustIncludeKeys) expect(keys).toContain(k);
  });

  test('WDO carries always-on paid real-estate label; other services carry none', () => {
    expect(servicePickerSubtitle({ service_key: 'wdo_inspection', name: 'WDO Inspection Service' })).toBe(WDO_PICKER_SUBTITLE);
    expect(servicePickerSubtitle({ service_key: 'termite_bond_1yr', name: 'Termite Bond Service (1-Year Term)' })).toBeNull();
  });

  test('termite inspection hint fires for termite+insp/check/member/free and not termite bond or bare wdo', () => {
    expect(isTermiteInspectionSearch('termite insp')).toBe(true);
    expect(isTermiteInspectionSearch('termite check')).toBe(true);
    expect(isTermiteInspectionSearch('free termite')).toBe(true);
    expect(isTermiteInspectionSearch('termite bond')).toBe(false);
    expect(isTermiteInspectionSearch('annual termite')).toBe(false);
    expect(isTermiteInspectionSearch('wdo')).toBe(false);
    expect(isTermiteInspectionSearch('termite')).toBe(false);
  });
});

describe('serviceLibrary.getServices search & picker ranking', () => {
  function mockServicesQuery(rows) {
    const builder = {
      select: jest.fn(() => builder),
      orderBy: jest.fn(() => builder),
      where: jest.fn(() => builder),
      clone: jest.fn(() => builder),
      clearSelect: jest.fn(() => builder),
      clearOrder: jest.fn(() => builder),
      count: jest.fn(() => builder),
      first: jest.fn(async () => ({ total: String(rows.length) })),
      limit: jest.fn(() => builder),
      offset: jest.fn(async () => rows),
      then: (resolve, reject) => Promise.resolve(rows).then(resolve, reject),
    };
    db.mockImplementation(() => builder);
    return builder;
  }

  beforeEach(() => jest.clearAllMocks());

  test('picker=true drops hidden-description matches and returns ranked WDO for "termite insp"', async () => {
    mockServicesQuery(fixtures.catalogServices);
    const result = await serviceLibrary.getServices({ search: 'termite insp', isActive: 'true', picker: true, limit: 50 });
    expect(result.services.map((s) => s.service_key)).toEqual(['wdo_inspection']);
    expect(result.total).toBe(1);
  });

  test('picker=false keeps description matches but ranks WDO #1 above description-only bond rows', async () => {
    mockServicesQuery(fixtures.catalogServices);
    const result = await serviceLibrary.getServices({ search: 'termite insp', isActive: 'true', picker: false, limit: 50 });
    expect(result.services[0].service_key).toBe('wdo_inspection');
    expect(result.services.map((s) => s.service_key)).toContain('termite_renewal');
    expect(result.total).toBe(result.services.length);
  });

  test('punctuation-only search returns 0 rows instead of full catalog', async () => {
    mockServicesQuery(fixtures.catalogServices);
    const result = await serviceLibrary.getServices({ search: '---', isActive: 'true', picker: true });
    expect(result.services).toEqual([]);
    expect(result.total).toBe(0);
  });

  test('pagination applies AFTER relevance ranking', async () => {
    mockServicesQuery(fixtures.catalogServices);
    const page1 = await serviceLibrary.getServices({ search: 'lawn fert', picker: true, limit: 2, offset: 0 });
    const page2 = await serviceLibrary.getServices({ search: 'lawn fert', picker: true, limit: 2, offset: 2 });
    expect(page1.total).toBe(3);
    expect(page1.services.map((s) => s.service_key)).toEqual(['lawn_care_monthly', 'lawn_care_recurring']);
    expect(page2.services.map((s) => s.service_key)).toEqual(['lawn_care_quarterly']);
  });
});
