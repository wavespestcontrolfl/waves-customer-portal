/**
 * Powderpost beetles and bed bug heat on the staff estimator (owner 2026-12-28). Synthetic data only.
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret';
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const { generateEstimate } = require('../services/pricing-engine');
const { mapV1ToLegacyShape } = require('../services/pricing-engine/v1-legacy-mapper');
const { translateV2CallToV1Input } = require('../routes/property-lookup-v2');
const { assertEstimateSendable } = require('../routes/admin-estimates')._internals;
const { evaluateMultiHourOfficeSchedule } = require('../services/pricing-engine/service-duration');
const { bedBugMethodPrices } = require('../services/bed-bug-method-prices');
const { furnitureReplaceAdvice } = require('../services/pricing-engine/powderpost-beetle');
const { classifyCatalogRow } = require('../config/completion-lane-registry');
const migration = require('../models/migrations/20261228235500_powderpost_beetle_catalog');
const furnitureMigration = require('../models/migrations/20261228235900_beetle_furniture_catalog');
const { POWDERPOST_BEETLE } = require('../services/pricing-engine/constants');

const PROFILE = { homeSqFt: 1400, lotSqFt: 7500, stories: 1 };
const input = (options, selected = ['POWDERPOST_BEETLE']) => translateV2CallToV1Input(PROFILE, selected, options);
const quote = (options, opts) => generateEstimate(input(options), opts);
const line = (options, opts) => quote(options, opts).lineItems[0];
const TRIM = { beetleItem: 'finished_trim', beetleAreaSqFt: '100' };

describe('beetle prices', () => {
  test.each([[100, 1295], [200, 1295], [200.5, 1395], [300, 1395], [400, 1495], [500, 1595], [600, 1695]])('heat for %p sq ft is $%i', (area, price) => {
    expect(line({ ...TRIM, beetleAreaSqFt: area })).toMatchObject({ service: 'powderpost_beetle', price, onSiteMinutes: 600, quoteRequired: false });
    expect(line({ beetleItem: 'finished_floor', beetleFloorBase: 'raised', beetleAreaSqFt: area }).price).toBe(price);
  });

  test.each([
    ['over 600 sq ft', { ...TRIM, beetleAreaSqFt: 601 }],
    ['no size', { beetleItem: 'finished_trim' }],
    ['a negative size', { ...TRIM, beetleAreaSqFt: -5 }],
    ['a floor on a slab', { beetleItem: 'finished_floor', beetleFloorBase: 'slab', beetleAreaSqFt: 100 }],
    ['a floor with no base chosen', { beetleItem: 'finished_floor', beetleAreaSqFt: 100 }],
    ['behind drywall', { beetleItem: 'concealed', beetleAreaSqFt: 100 }],
    ['furniture with no vendor cost', { beetleItem: 'furniture' }],
    ['nothing chosen', {}],
  ])('%s is a quote with a reason, never a price', (_name, options) => {
    expect(line(options)).toMatchObject({ service: 'powderpost_beetle', price: null, quoteRequired: true, customQuoteReason: expect.stringMatching(/\w/) });
  });

  test('furniture is the vendor cost x 1.25, rounded up', () => {
    expect(line({ beetleItem: 'furniture', beetleSubcontractCost: '400' }).price).toBe(500);
    expect(line({ beetleItem: 'furniture', beetleSubcontractCost: '401' }).price).toBe(502);
  });

  test('furniture names its own library row, priced or not, and heat keeps the beetle row', () => {
    expect(line({ beetleItem: 'furniture', beetleSubcontractCost: 400 }).catalogServiceKey).toBe('powderpost_beetle_furniture');
    expect(line({ beetleItem: 'furniture' }).catalogServiceKey).toBe('powderpost_beetle_furniture');
    expect(line(TRIM).catalogServiceKey).toBe('powderpost_beetle');
  });

  test.each([
    // replacement cost, chamber cost, what staff are told
    ['500', '', /unless the chamber charges \$200 or less/],
    ['500', '300', /^Recommend replacing it\. Offer an inspection/],
    ['749', '300', /^Recommend replacing it\./],
    ['750', '300', null],
    ['', '300', null],
  ])('furniture that costs $%s to replace, chamber $%s', (beetleReplacementCost, beetleSubcontractCost, advice) => {
    const options = { beetleItem: 'furniture', beetleReplacementCost, beetleSubcontractCost };
    const told = furnitureReplaceAdvice(input(options).services);
    if (advice) expect(told).toMatch(advice); else expect(told).toBeNull();
    // Staff advice never rides on the estimate, which the customer's page reads.
    expect(JSON.stringify(mapV1ToLegacyShape(quote(options)))).not.toMatch(/recommend/i);
  });

  test('bare wood is sold as Bora-Care plus $100; Bora-Care picked by itself keeps its price', () => {
    expect(line({ beetleItem: 'bare_floor', beetleAreaSqFt: 100 })).toMatchObject({ service: 'bora_care', surfaceSqFt: 100, price: 355 });
    expect(line({ beetleItem: 'open_walls', beetleWallLinearFt: 40, beetleWallHeightFt: 8 })).toMatchObject({ service: 'bora_care', surfaceSqFt: 320, price: 587 });
    const v1 = input({ beetleItem: 'bare_floor', beetleAreaSqFt: 100 });
    const boraCareOnly = { ...v1, services: { boraCare: { ...v1.services.boraCare, beetleWork: undefined } } };
    expect(generateEstimate(boraCareOnly).lineItems[0].price).toBe(255);
    // Beetle work put in place of an old Bora-Care job of the same size is a new sale: the old job's pinned price is not its price.
    const pin = { pinnedPrice: 255, pinnedSurfaceSqFt: 100 };
    const priced = (request) => generateEstimate({ ...request, boraCarePricingKnobs: pin }).lineItems[0].price;
    expect([priced(boraCareOnly), priced(v1)]).toEqual([255, 355]);
    // Reopened from what was saved, the $100 is still there, once.
    const saved = { engineInputs: v1, engineResult: generateEstimate(v1) };
    expect(generateEstimate(require('../routes/estimate-public').extractEngineInputs(saved)).lineItems[0].price).toBe(355);
  });

  test('bare wood with Bora-Care already picked is refused, not dropped or charged twice', () => {
    expect(() => input({ beetleItem: 'bare_floor', beetleAreaSqFt: 100, boracareSqft: 1000 }, ['BORACARE', 'POWDERPOST_BEETLE']))
      .toThrow(expect.objectContaining({ statusCode: 400 }));
  });

  test('the member perk never lowers it', () => {
    const member = generateEstimate({ ...input(TRIM), recurringCustomer: true });
    expect(mapV1ToLegacyShape(member).oneTime.total).toBe(1295);
  });
});

describe('the hold on heat prices', () => {
  const estimate = (options, opts) => ({
    status: 'draft', token: 'synthetic-token', pricing_authority: 'SERVER', onetime_total: 1295, monthly_total: 0,
    estimate_data: { result: mapV1ToLegacyShape(quote(options, opts)) },
  });

  test('cannot be sent until the owner review is ticked', () => {
    expect(() => assertEstimateSendable(estimate(TRIM))).toThrow(/Manager approval is required/);
    expect(() => assertEstimateSendable(estimate({ ...TRIM, beetlePriceReviewed: true }))).not.toThrow();
  });

  test('a technician can neither release the hold nor set a vendor price', () => {
    const tech = { operatorAdjustmentsAllowed: false };
    expect(line({ ...TRIM, beetlePriceReviewed: true }, tech)).toMatchObject({ price: 1295, requiresManagerApproval: true });
    expect(line({ beetleItem: 'furniture', beetleSubcontractCost: 1 }, tech)).toMatchObject({ price: null, quoteRequired: true });
  });
});

test('a technician can price any beetle job; ticking the owner review or typing a vendor cost is refused', () => {
  const { scopeCalculateEstimateBody } = require('../routes/tech-walkup-estimates');
  const scope = (options) => scopeCalculateEstimateBody({ id: 'intake-1' }, { profile: PROFILE, selectedServices: ['POWDERPOST_BEETLE'], options }, { isAdmin: false });
  for (const options of [TRIM, { ...TRIM, beetlePriceReviewed: false }, { beetleItem: 'furniture', beetleReplacementCost: '500' }]) {
    expect(scope(options).selectedServices).toEqual(['POWDERPOST_BEETLE']);
  }
  expect(() => scope({ ...TRIM, beetlePriceReviewed: true })).toThrow();
  expect(() => scope({ beetleItem: 'furniture', beetleSubcontractCost: 300 })).toThrow();
});

describe('booking', () => {
  const booked = (v1) => evaluateMultiHourOfficeSchedule({}, { result: mapV1ToLegacyShape(v1) }, { serviceMode: 'one_time' });
  test('beetle heat books 10 hours and bed bug heat 8, both by the office; chemical stays 1 hour', () => {
    expect(booked(quote({ ...TRIM, beetlePriceReviewed: true }))).toMatchObject({ multiHourOfficeSchedule: true, onSiteMinutes: 600 });
    const bedBug = (method) => generateEstimate({ ...PROFILE, services: { bedBug: { rooms: 1, method, severity: 'light', prepStatus: 'ready', occupancyType: 'singleFamily', ...(method === 'CHEMICAL' ? {} : { equipment: 'INHOUSE', heatScope: 'ROOMS_ONLY', heatAreaSqFt: 150 }) } } });
    expect(booked(bedBug('HEAT'))).toMatchObject({ multiHourOfficeSchedule: true, onSiteMinutes: 480 });
    expect(booked(bedBug('CHEMICAL'))).toMatchObject({ multiHourOfficeSchedule: false, onSiteMinutes: 60 });
  });

  test('furniture sent out is a one hour stop, still booked by the office', () => {
    expect(booked(quote({ beetleItem: 'furniture', beetleSubcontractCost: 400 }))).toMatchObject({ multiHourOfficeSchedule: true, onSiteMinutes: 60 });
  });

  test('the catalog row is staff-sold and reports on the generic form', () => {
    const { services, service_completion_profiles: profile } = migration.ROWS;
    expect(services).toMatchObject({ service_key: 'powderpost_beetle', booking_enabled: false, public_quote_selectable: false });
    expect(classifyCatalogRow({ ...services, findings_type: profile.project_type, project_type: profile.project_type }).lane).toBeTruthy();
  });

  test('the furniture row matches the heat row except for its name, its minutes and its engine key', () => {
    const heat = migration.ROWS;
    const furniture = furnitureMigration.ROWS;
    expect(furniture.services).toMatchObject({ service_key: 'powderpost_beetle_furniture', default_duration_minutes: POWDERPOST_BEETLE.furnitureOnSiteMinutes });
    expect(furniture.services.engine_keys).toBeUndefined();
    const own = ['service_key', 'name', 'short_name', 'description', 'internal_notes', 'engine_keys', 'base_price', 'price_range_min', 'price_range_max', 'default_duration_minutes', 'max_duration_minutes', 'service_name_snapshot', 'service_label', 'notes'];
    const shared = (row) => Object.fromEntries(Object.entries(row).filter(([column]) => !own.includes(column)));
    for (const table of Object.keys(heat)) expect(shared(furniture[table])).toEqual(shared(heat[table]));
    expect(classifyCatalogRow({ ...furniture.services, findings_type: null, project_type: null }).lane).toBe(classifyCatalogRow({ ...heat.services, findings_type: null, project_type: null }).lane);
  });
});

describe('bed bug prices side by side', () => {
  const options = { bedbugRooms: 1, bedbugMethod: 'CHEMICAL', bedbugSeverity: 'light', bedbugPrepStatus: 'ready', bedbugOccupancyType: 'singleFamily', bedbugHeatAreaSqFt: '200' };
  const prices = (extra) => bedBugMethodPrices(input({ ...options, ...extra }, ['BEDBUG']), 'admin');
  test('one and two rooms', () => {
    expect(prices()).toEqual({ CHEMICAL: 549, HEAT: 1295, HYBRID: 1545 });
    expect(prices({ bedbugRooms: 2, bedbugHeatAreaSqFt: '350' })).toEqual({ CHEMICAL: 898, HEAT: 1495, HYBRID: 1745 });
  });
  test('a method it cannot price is null, and no bed bug work gives nothing', () => {
    expect(prices({ bedbugMethod: 'HEAT', bedbugEquipment: 'SUBCONTRACT' })).toEqual({ CHEMICAL: 549, HEAT: null, HYBRID: null });
    expect(prices({ bedbugHeatAreaSqFt: '' })).toEqual({ CHEMICAL: 549, HEAT: null, HYBRID: null });
    expect(bedBugMethodPrices(input(TRIM), 'admin')).toBeNull();
  });
});
