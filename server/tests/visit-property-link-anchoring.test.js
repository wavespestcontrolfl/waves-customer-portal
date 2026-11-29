/**
 * Visits must not be born (or stay) without a saved-property link.
 *
 * Prod 2026-11-29: 11/11 November self-booked visits (inspection_link,
 * estimate_assessment_link, reservice_link) and every health-alert complimentary
 * visit landed with property_id NULL on single-property accounts, and 68
 * older quote-booked visits stayed unlinked because hygiene refused every
 * estimate-created visit with a blank street.
 *
 * Pins:
 *   - quote-address matching in the data-hygiene normalizer (exact street + ZIP
 *     against the SOLE active property only; second-home quotes never link)
 *   - the live writers (createSelfBooking, health-alert comp visit) resolve the
 *     sole-property anchor before their insert (static source ratchet)
 *   - the apply step re-asserts the quote + sole-property rule in its guarded UPDATE
 */
const fs = require('fs');
const path = require('path');

jest.mock('../config/feature-gates', () => ({ isEnabled: jest.fn(() => true) }));
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const {
  normalizationCandidatesForScheduledService,
  findExactPropertyMatch,
} = require('../services/data-hygiene/normalizers');

const SOLE = [{ id: 'prop-1', address_line1: '17005 1st Drive East', address_line2: null, city: 'Bradenton', zip: '34212' }];
const quoteVisit = (extra = {}) => ({
  id: 'v1',
  customer_id: 'c1',
  property_id: null,
  source_estimate_id: 'est-1',
  service_address_line1: '',
  quote_address: '17005 1st Dr E, Bradenton, FL 34212, USA',
  ...extra,
});

describe('data-hygiene: quote-booked visit links via the quote\'s own address', () => {
  test('exact street + ZIP (abbreviation-insensitive) links to the sole active property', () => {
    const out = normalizationCandidatesForScheduledService({ visit: quoteVisit(), properties: SOLE });
    expect(out).toHaveLength(1);
    expect(out[0].proposed_value).toBe('prop-1');
    expect(out[0].evidence.match_kind).toBe('quote_address_sole_property');
  });

  test('a second-home quote (different street) never links', () => {
    const visit = quoteVisit({ quote_address: '900 Gulf Blvd, Bradenton, FL 34212, USA' });
    expect(normalizationCandidatesForScheduledService({ visit, properties: SOLE })).toEqual([]);
  });

  test('same street but different ZIP never links', () => {
    const visit = quoteVisit({ quote_address: '17005 1st Dr E, Bradenton, FL 34202, USA' });
    expect(normalizationCandidatesForScheduledService({ visit, properties: SOLE })).toEqual([]);
  });

  test('missing or unparseable quote address never links', () => {
    expect(normalizationCandidatesForScheduledService({ visit: quoteVisit({ quote_address: null }), properties: SOLE })).toEqual([]);
    expect(normalizationCandidatesForScheduledService({ visit: quoteVisit({ quote_address: 'Bradenton' }), properties: SOLE })).toEqual([]);
    expect(normalizationCandidatesForScheduledService({ visit: quoteVisit({ quote_address: '17005 1st Dr E, Bradenton' }), properties: SOLE })).toEqual([]);
  });

  test('unit identity is preserved: same unit links, different or missing unit never links', () => {
    const unitProp = [{ id: 'prop-u4', address_line1: '123 Main Street', address_line2: 'Unit 4', city: 'Bradenton', zip: '34231' }];
    const q = (addr) => quoteVisit({ quote_address: addr });
    const same = normalizationCandidatesForScheduledService({ visit: q('123 Main St Apt 4, Bradenton, FL 34231, USA'), properties: unitProp });
    expect(same).toHaveLength(1);
    expect(same[0].proposed_value).toBe('prop-u4');
    expect(normalizationCandidatesForScheduledService({ visit: q('123 Main St Apt 5, Bradenton, FL 34231, USA'), properties: unitProp })).toEqual([]);
    expect(normalizationCandidatesForScheduledService({ visit: q('123 Main St, Bradenton, FL 34231, USA'), properties: unitProp })).toEqual([]);
    const noUnitProp = [{ id: 'prop-m', address_line1: '123 Main St', address_line2: null, city: 'Bradenton', zip: '34231' }];
    expect(normalizationCandidatesForScheduledService({ visit: q('123 Main St Apt 4, Bradenton, FL 34231, USA'), properties: noUnitProp })).toEqual([]);
  });

  test('multi-property customers never link, even on an exact quote match', () => {
    const two = [...SOLE, { id: 'prop-2', address_line1: '900 Gulf Blvd', address_line2: null, city: 'Bradenton', zip: '34212' }];
    expect(normalizationCandidatesForScheduledService({ visit: quoteVisit(), properties: two })).toEqual([]);
  });

  test('an open second_service_address hold blocks the link', () => {
    expect(findExactPropertyMatch({ visit: quoteVisit(), properties: SOLE, hasSecondAddressHold: true })).toBeNull();
  });

  test('a partial stamp (city/zip without street) still blocks the link', () => {
    expect(findExactPropertyMatch({ visit: quoteVisit({ service_address_zip: '34212' }), properties: SOLE })).toBeNull();
    expect(findExactPropertyMatch({ visit: quoteVisit({ service_address_city: 'Bradenton' }), properties: SOLE })).toBeNull();
  });

  test('estimate-created visits never take the blind sole-property fallback', () => {
    const visit = quoteVisit({ quote_address: null });
    expect(findExactPropertyMatch({ visit, properties: SOLE })).toBeNull();
  });

  test('non-estimate blank visits keep the existing sole-property fallback', () => {
    const visit = { id: 'v2', customer_id: 'c1', property_id: null, service_address_line1: '' };
    expect(findExactPropertyMatch({ visit, properties: SOLE }).match_kind).toBe('single_property_blank_visit_addr');
  });
});

describe('static ratchet: live visit writers anchor the sole property', () => {
  const read = (rel) => fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');

  test('createSelfBooking resolves the property anchor before its scheduled_services insert', () => {
    const src = read('routes/booking.js');
    const start = src.indexOf('async function createSelfBooking(');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start);
    const anchorAt = body.indexOf('selfBookingPropertyId(trx');
    const insertAt = body.indexOf("const [scheduledRow] = await trx('scheduled_services').insert({");
    expect(anchorAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(anchorAt);
    expect(body.slice(insertAt, insertAt + 700)).toMatch(/property_id: selfBookingPropertyAnchor/);
    expect(src).toMatch(/anchorSoleProperty\(target, cols, trx\)/);
  });

  test('health-alert complimentary visit resolves soleActivePropertyId before its insert', () => {
    const src = read('services/health-alerts.js');
    const anchorAt = src.indexOf('soleActivePropertyId(customer.id, trx)');
    const insertAt = src.indexOf("return trx('scheduled_services').insert({");
    expect(anchorAt).toBeGreaterThan(-1);
    expect(insertAt).toBeGreaterThan(anchorAt);
    expect(src.slice(insertAt, insertAt + 400)).toMatch(/property_id: compPropertyId/);
  });

  test('hygiene apply re-asserts the same quote and sole-property rule in the guarded UPDATE', () => {
    const src = read('services/data-hygiene/auto-apply.js');
    const block = src.slice(src.indexOf("matched.match_kind === 'quote_address_sole_property'"));
    expect(block.slice(0, 600)).toMatch(/\.where\('source_estimate_id', visit\.source_estimate_id\)/);
    expect(block.slice(0, 600)).toMatch(/cp2\.active = true\) = 1/);
    expect(src).toMatch(/est\.address as quote_address/);
  });

  test('hygiene scan loads the quote address', () => {
    expect(read('services/data-hygiene/index.js')).toMatch(/est\.address as quote_address/);
  });
});
