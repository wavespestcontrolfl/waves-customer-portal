 
jest.mock('../models/db', () => jest.fn());
jest.mock('../middleware/admin-auth', () => ({
  adminAuthenticate: (_req, _res, next) => next(),
  requireAdmin: (_req, _res, next) => next(),
  requireTechOrAdmin: (_req, _res, next) => next(),
}));
jest.mock('../services/discount-engine', () => ({
  manualEligibilityFailures: jest.fn(),
  clearCache: jest.fn(),
}));

const { buildAppointmentPricing } = require('../routes/admin-schedule')._test;
const { priceOneTimeMosquito } = require('../services/pricing-engine');

describe('hand-scheduled one-time mosquito lot-ladder default', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const mosquitoService = { service_key: 'mosquito_one_time', category: 'mosquito', base_price: 149 };

  test('defaults to the engine ladder price from the customer lot size', async () => {
    const lotSqFt = 12000;
    const pricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: lotSqFt },
    });

    const expected = priceOneTimeMosquito({ lotSqFt }).price;
    expect(expected).toBeGreaterThan(149); // sanity: mid-ladder, not the SMALL entry
    expect(pricing.finalPrice).toBe(expected);
  });

  test('an explicitly typed price still wins over the ladder', async () => {
    const pricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: 200,
      serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: 40000 },
    });

    expect(pricing.finalPrice).toBe(200);
  });

  test('falls back to the catalog base price when the customer has no lot size', async () => {
    const pricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: null },
    });

    expect(pricing.finalPrice).toBe(149);
  });

  test('blank-priced mosquito ADD-ON line gets the ladder, never $0', async () => {
    const lotSqFt = 12000;
    const db = require('../models/db');
    db.mockReturnValueOnce({
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ service_key: 'mosquito_one_time', category: 'mosquito', base_price: 149 }),
    });

    const pricing = await buildAppointmentPricing({
      serviceRecord: { service_key: 'general_pest', category: 'pest_control', base_price: 150 },
      estimatedPrice: null,
      primaryLinePrice: 150,
      serviceAddons: [{ serviceId: 'svc-mosquito', name: 'One-Time Mosquito Treatment', basePrice: null, price: null }],
      customer: { id: 'customer-1', lot_sqft: lotSqFt },
    });

    const expected = priceOneTimeMosquito({ lotSqFt }).price;
    expect(pricing.addonLines[0].base).toBe(expected);
    expect(pricing.finalPrice).toBe(150 + expected);
  });

  test('blank-priced mosquito add-on with no lot data falls back to catalog base, never $0', async () => {
    const db = require('../models/db');
    db.mockReturnValueOnce({
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ service_key: 'mosquito_one_time', category: 'mosquito', base_price: 149 }),
    });

    const pricing = await buildAppointmentPricing({
      serviceRecord: { service_key: 'general_pest', category: 'pest_control', base_price: 150 },
      estimatedPrice: null,
      primaryLinePrice: 150,
      serviceAddons: [{ serviceId: 'svc-mosquito', name: 'One-Time Mosquito Treatment', basePrice: null, price: null }],
      customer: { id: 'customer-1', lot_sqft: null },
    });

    expect(pricing.addonLines[0].base).toBe(149);
    expect(pricing.finalPrice).toBe(299);
  });

  test('mosquito primary with a priced add-on in the group still gets the ladder (client sends null)', async () => {
    const lotSqFt = 40000;
    const db = require('../models/db');
    db.mockReturnValueOnce({
      where: jest.fn().mockReturnThis(),
      first: jest.fn().mockResolvedValue({ service_key: 'general_pest', category: 'pest_control', base_price: 150 }),
    });

    const pricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [{ serviceId: 'svc-pest', name: 'One-Time Pest', basePrice: 150, price: 150 }],
      customer: { id: 'customer-1', lot_sqft: lotSqFt },
    });

    const expected = priceOneTimeMosquito({ lotSqFt }).price;
    expect(pricing.finalPrice).toBe(expected + 150);
  });

  test('treated-lawn property_sqft is NEVER subtracted as a footprint (arbitration contract)', async () => {
    const lotSqFt = 12000;
    const pricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: lotSqFt, property_sqft: 8000 },
    });

    expect(pricing.finalPrice).toBe(priceOneTimeMosquito({ lotSqFt }).price);
  });

  test('recurring-plan member with no lot data gets the perk applied to the catalog base, never under the $149 minimum', async () => {
    const memberNoLot = (basePrice) => buildAppointmentPricing({
      serviceRecord: { ...mosquitoService, base_price: basePrice },
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: null, waveguard_tier: 'Gold' },
    });

    // The live catalog base (199): the full 15% off, as on an estimate for a small yard.
    expect((await memberNoLot(199)).finalPrice).toBe(169);
    expect((await memberNoLot(170)).finalPrice).toBe(149);
    // A higher catalog base clears the minimum and keeps the full 15%.
    expect((await memberNoLot(280)).finalPrice).toBe(Math.round(280 * 0.85));
    // A catalog base an admin set under the minimum: the member never pays
    // more than the catalog price a non-member pays.
    expect((await memberNoLot(149)).finalPrice).toBe(149);
  });

  test('recurring-plan customers get the canonical 15% one-time perk on the ladder default', async () => {
    const lotSqFt = 12000;
    const pricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: lotSqFt, waveguard_tier: 'Gold' },
    });

    const expected = priceOneTimeMosquito({ lotSqFt }, { isRecurringCustomer: true, planCustomerMinimum: true }).price;
    expect(expected).toBeLessThan(priceOneTimeMosquito({ lotSqFt }).price);
    expect(pricing.finalPrice).toBe(expected);
  });

  // Codex r2 on #5093 (P1): a tierless customer with LIVE RECURRING COVERAGE
  // (the "or recurring customers" half of the owner's 2026-09-27 rule) is
  // not a hasMembership() member, so the IB mosquito booking path threads
  // that evidence in as recurringMembershipBooking. The ladder must OR it
  // into its own membership check, not just the WaveGuard-plan-sale flag
  // bookingCreatesWaveGuardCoverage already sets for OTHER callers.
  test('recurringMembershipBooking (live recurring coverage, no tier/rate) also gets the member ladder rate', async () => {
    const lotSqFt = 12000;
    const customer = { id: 'customer-1', lot_sqft: lotSqFt, waveguard_tier: null, monthly_rate: 0 };
    const nonMemberPricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer,
    });
    const recurringCoveragePricing = await buildAppointmentPricing({
      serviceRecord: mosquitoService,
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer,
      recurringMembershipBooking: true,
    });

    const memberExpected = priceOneTimeMosquito({ lotSqFt }, { isRecurringCustomer: true }).price;
    expect(memberExpected).toBeLessThan(nonMemberPricing.finalPrice);
    expect(recurringCoveragePricing.finalPrice).toBe(memberExpected);
  });

  describe('the minimum matches an estimate (owner 2026-12-28)', () => {
    const { generateEstimate } = require('../services/pricing-engine');
    const SMALL_LOT = 7000;
    const book = (customer, extra = {}) => buildAppointmentPricing({
      serviceRecord: { ...mosquitoService, base_price: 199 }, estimatedPrice: null, primaryLinePrice: null, serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: SMALL_LOT, ...customer }, ...extra,
    }).then((pricing) => pricing.finalPrice);
    // The estimate line: it takes the house off the lot first, which the schedule cannot, so the same treated area is compared.
    const quoted = (lotSqFt, plan) => generateEstimate({
      homeSqFt: 0, footprint: 0, lotSqFt, stories: 1, propertyType: 'single_family', services: { oneTimeMosquito: {} },
      ...(plan ? { priorQualifyingServices: ['pest_control'], recurringCustomer: true } : {}),
    }).lineItems.find((line) => line.service === 'one_time_mosquito');

    test('a customer already on a plan pays the estimate price, $169 on a small yard', async () => {
      expect(await book({ waveguard_tier: 'Bronze' })).toBe(169);
      expect(await book({ monthly_rate: 45 })).toBe(169);
      expect(await book({}, { recurringMembershipBooking: true, alreadyOnPlan: true })).toBe(169);
      for (const lotSqFt of [3000, 7000, 12000, 30000, 80000]) {
        const [onPlan, noPlan] = [quoted(lotSqFt, true), quoted(lotSqFt, false)];
        expect(await book({ waveguard_tier: 'Gold', lot_sqft: onPlan.mosquitoTreatableSqFt })).toBe(onPlan.price);
        expect(await book({ lot_sqft: noPlan.mosquitoTreatableSqFt })).toBe(noPlan.price);
      }
    });

    test('nobody else goes under $199: no plan, a first plan on this booking, or a cancelled customer', async () => {
      expect(await book({})).toBe(199);
      expect(await book({}, { recurringMembershipBooking: true })).toBe(199);
      expect(await book({ waveguard_tier: 'Gold', active: false })).toBe(199);
    });
  });

  test('non-mosquito services keep the catalog base fallback untouched', async () => {
    const pricing = await buildAppointmentPricing({
      serviceRecord: { service_key: 'general_pest', category: 'pest_control', base_price: 150 },
      estimatedPrice: null,
      primaryLinePrice: null,
      serviceAddons: [],
      customer: { id: 'customer-1', lot_sqft: 40000 },
    });

    expect(pricing.finalPrice).toBe(150);
  });
});
