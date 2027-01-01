process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';
// The Bed Weed Control plan from the accepted quote to the calendar: it goes by its own name in every list that sorts services,
// never as lawn work ("weed") or shrub work ("bed"), and it is 6 visits, one every two months.
jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }));

const seeder = require('../services/recurring-appointment-seeder');
const slots = require('../services/estimate-slot-availability');
const reservation = require('../services/slot-reservation');
const { recurringServiceKey, estimatePageServiceKey } = require('../services/estimates/recurring-service-key');
const { isBedWeedPlan } = require('../utils/bed-weed-plan-identity');

const ROW = { service: 'bed_weed_control', name: 'Bed Weed Control', mo: 44.5, annual: 534, perTreatment: 89, visitsPerYear: 6, estimatedDurationMinutes: 20 };

test.each(['bed_weed_control', 'Bed Weed Control', 'Bed Weed Control Service', 'bed-weed-control'])('%s is the plan in every list', (name) => {
  expect(isBedWeedPlan(name)).toBe(true);
  expect(seeder.serviceKeyFor({ service_type: name })).toBe('bed_weed_control');
  expect(recurringServiceKey({ name })).toBe('bed_weed_control');
  expect(estimatePageServiceKey({ name })).toBe('bed_weed_control');
});

test.each(['One-Time Bed Weed Control', 'Shell, Rock & Paver Weed Control', 'Lawn Weed Control', 'Tree & Shrub + Bed Weed Control', ''])('%s is not the plan', (name) => {
  expect(isBedWeedPlan(name)).toBe(false);
  expect(seeder.serviceKeyFor({ service_type: name })).not.toBe('bed_weed_control');
});

test('a hold for it is named and linked as itself, and only at 6 visits', () => {
  const key = (visitsPerYear) => reservation.cadenceCatalogKeyForProfile({ service: 'bed_weed_control', visitsPerYear }, false);
  expect(key(6)).toBe('bed_weed_control');
  expect(key(4)).not.toBe('bed_weed_control');
  expect(reservation._internals.canonicalServiceTypeForProfile({ services: [{ ...ROW }] })).toBe('Bed Weed Control');
});

test('the times offered are for the minutes its own row states', () => {
  const profile = slots.resolveEstimateSlotProfile({ id: 'e', estimate_data: { result: { recurring: { services: [ROW] } } } });
  expect(profile.services.map((entry) => entry.service || entry.key)).toEqual(['bed_weed_control']);
});

test('a bed-only quote never offers a lawn visit, whatever the quote is titled and however its 6 visits are picked', () => {
  const estimate = { id: 'e', service_interest: 'Bed Weed Control', estimate_data: { result: { recurring: { services: [ROW] } } } };
  for (const selectedFrequency of ['bimonthly', 'bi_monthly', '']) {
    const profile = slots.resolveEstimateSlotProfile(estimate, { serviceMode: 'recurring', selectedFrequency });
    expect(JSON.stringify(profile)).not.toMatch(/lawn/i);
    expect(profile.firstVisitChoices || []).toHaveLength(0);
  }
});

// The whole path from a priced quote to what is booked and billed.
describe('a sold plan', () => {
  const converter = require('../services/estimate-converter');
  const mapper = require('../services/pricing-engine/v1-legacy-mapper');
  const { generateEstimate } = require('../services/pricing-engine/estimate-engine');
  const GATES = ['GATE_BED_WEEDS', 'GATE_AREA_ADDONS'];
  const saved = Object.fromEntries(GATES.map((gate) => [gate, process.env[gate]]));
  beforeAll(() => { for (const gate of GATES) process.env[gate] = 'true'; });
  afterAll(() => { for (const gate of GATES) { if (saved[gate] === undefined) delete process.env[gate]; else process.env[gate] = saved[gate]; } });
  const quote = (others = {}) => {
    const input = { homeSqFt: 2200, stories: 1, lotSqFt: 12000, propertyType: 'single_family', services: { bedWeedControl: { areaSqFt: 1800 }, ...others } };
    return { result: mapper.mapV1ToLegacyShape(generateEstimate(input)), engineInputs: input };
  };
  const planRow = (data) => data.result.recurring.services.find((row) => row.service === 'bed_weed_control');

  test('books six visits, one every two months, under its own service row, whatever the pest plan beside it does', () => {
    const row = planRow(quote());
    expect(row).toMatchObject({ name: 'Bed Weed Control', visitsPerYear: 6, perTreatment: 89 });
    for (const fallback of ['bimonthly', 'quarterly', 'monthly', undefined]) {
      expect(converter.converterFollowUpSeedingPattern(row, { service_type: row.name }, fallback)).toBe('bimonthly');
    }
    expect(converter.remainingUnitCatalogKey(row)).toBe('bed_weed_control');
    expect(converter.seedingFamilyKey(row)).toBe('bed_weed_control');
  });

  test('any other count, or a commercial one, is left for the office', () => {
    const row = planRow(quote());
    for (const bad of [{ visitsPerYear: 4 }, { visitsPerYear: 12 }, { visitsPerYear: 6, visits: 4 }]) {
      expect(converter.converterFollowUpSeedingPattern({ ...row, ...bad }, { service_type: row.name }, 'bimonthly')).toBeNull();
    }
    expect(converter.supportsConverterFollowUpSeeding(row, { service_type: 'Commercial Bed Weed Control' }, 'bimonthly')).toBe(false);
  });

  test('adds no setup fee and no second discount for paying the year', () => {
    const data = quote();
    const row = planRow(data);
    expect(converter.shouldIncludeWaveGuardSetupFeeForRecurring({ recurringServices: [row], estimateData: data })).toBe(false);
    expect(converter.resolveAnnualPrepayInvoiceTotal({ baseAnnual: row.annual, recurringServices: [row], estimateData: data })).toEqual({ amount: 534, discount: 0, rate: 0 });
  });

  test('does not count toward the WaveGuard tier', () => {
    const rows = quote({ pest: { frequency: 'quarterly' } }).result.recurring.services;
    expect(rows.map((row) => row.service)).toContain('bed_weed_control');
    expect(converter.countTierQualifyingRecurringServices(rows)).toBe(1);
  });
});

test('a customer on the plan owns it, and it is not a WaveGuard tier service', () => {
  const { ownershipKeysForRow, qualifyingKeysForRow } = require('../services/waveguard-existing-services');
  const row = { service_key: 'bed_weed_control', service_name: 'Bed Weed Control', service_type: 'Bed Weed Control', is_recurring: true, status: 'pending' };
  expect(ownershipKeysForRow(row)).toEqual(['bed_weed_control']);
  expect(qualifyingKeysForRow(row)).toEqual([]);
});

test('the quote list and the chooser name a bed quote by its own name, never Lawn Care', () => {
  const { serviceKeysFromText, SERVICE_LINE_LABELS, inferEstimateServiceInterest } = require('../services/estimate-service-lines');
  expect(serviceKeysFromText('bed_weed_control', 'Bed Weed Control')).toEqual(['bed_weed_control']);
  expect(serviceKeysFromText('Lawn Care', 'Bed Weed Control')).toEqual(['bed_weed_control', 'lawn']);
  expect(serviceKeysFromText('lawn weed control')).toEqual(['lawn']);
  expect(SERVICE_LINE_LABELS.bed_weed_control).toBe('Bed Weed Control');
  const estimateData = { result: { recurring: { services: [ROW] } } };
  expect(inferEstimateServiceInterest({ estimateData })).toBe('Bed Weed Control');
});

test('with the switch off nobody new is booked the plan, by its key or its name; on, both are open', () => {
  const { retiredSaleServiceKeys, retiredSaleKeyForLabel } = require('../services/pricing-engine/retired-sale-catalog');
  const before = process.env.GATE_BED_WEEDS;
  try {
    delete process.env.GATE_BED_WEEDS;
    expect(retiredSaleServiceKeys().has('bed_weed_control')).toBe(true);
    expect(retiredSaleKeyForLabel('Bed Weed Control')).toBe('bed_weed_control');
    process.env.GATE_BED_WEEDS = 'true';
    expect(retiredSaleServiceKeys().has('bed_weed_control')).toBe(false);
    expect(retiredSaleKeyForLabel('Bed Weed Control')).toBeNull();
  } finally {
    if (before === undefined) delete process.env.GATE_BED_WEEDS; else process.env.GATE_BED_WEEDS = before;
  }
});
