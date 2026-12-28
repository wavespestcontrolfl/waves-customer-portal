jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const { generateEstimate } = require('../services/pricing-engine');
const {
  resolveEstimateWritePayload,
  resolveServerAuthoritativePricing,
} = require('../services/admin-estimate-persistence');
const {
  buildCommercialManualQuoteResult,
} = require('../services/pricing-engine/commercial-helpers');
const {
  priceBaitSetup,
  priceCommercialGermanRoach,
} = require('../services/pricing-engine/service-pricing');
const {
  commercialAutoPricedServices,
  hasCommercialAutoPricedRow,
  applyCommercialReplayPins,
} = require('../services/commercial-floor-replay');
const {
  sanitizeClientIdentityFields,
} = require('../services/estimate-client-identity-fields');
const TaxCalculator = require('../services/tax-calculator');
const { HILLSBOROUGH_ZIPS, MANATEE_ZIPS } = require('../config/county-zips');
const hillsboroughMigration = require('../models/migrations/20261202200000_seed_hillsborough_tax_rate');

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';

function fakeTaxDb({ customerZip = '33572', rates = {}, failRates = false } = {}) {
  return (table) => {
    const where = {};
    const builder = {
      where(arg, value) {
        if (typeof arg === 'function') arg.call(builder, builder);
        else if (arg && typeof arg === 'object') Object.assign(where, arg);
        else if (value !== undefined) where[arg] = value;
        return builder;
      },
      orWhere() { return builder; },
      andWhere(arg) {
        if (typeof arg === 'function') arg.call(builder, builder);
        return builder;
      },
      whereNull() { return builder; },
      orWhereNotNull() { return builder; },
      orderBy() { return builder; },
      join() { return builder; },
      async first() {
        if (table === 'customers') {
          return {
            id: CUSTOMER_ID,
            property_type: 'commercial',
            zip: customerZip,
            building_use: null,
          };
        }
        if (table === 'tax_rates') {
          if (failRates) return null;
          return rates[where.county] || null;
        }
        return null;
      },
    };
    return builder;
  };
}

function baseCommercialInput(overrides = {}) {
  return {
    homeSqFt: 3200,
    footprintSqFt: 3200,
    stories: 1,
    lotSqFt: 20000,
    propertyType: 'commercial',
    commercialSubtype: 'office_retail',
    buildingSizeMeasured: true,
    lotSizeMeasured: true,
    features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
    paymentMethod: 'card',
    services: {},
    ...overrides,
  };
}

describe('Commercial compliance, Hillsborough tax, and manual gating', () => {
  afterEach(() => {
    delete process.env.GATE_TAX_SERVICE_COUNTY;
    delete process.env.GATE_COMMERCIAL_MANUAL_ONLY;
  });

  describe('South Hillsborough 7.5% tax routing & seed migration', () => {
    test('keeps 33572 unmapped when GATE_TAX_SERVICE_COUNTY is off, maps all 8 ZIPs when on', async () => {
      expect(HILLSBOROUGH_ZIPS).toEqual([
        '33534', '33569', '33570', '33572',
        '33573', '33578', '33579', '33598',
      ]);
      expect(TaxCalculator.inferCountyFromZip('33572')).toBeNull();
      expect(TaxCalculator.canonicalCountyKey('hillsborough')).toBe('Hillsborough');

      process.env.GATE_TAX_SERVICE_COUNTY = 'true';
      for (const zip of HILLSBOROUGH_ZIPS) {
        expect(TaxCalculator.inferCountyFromZip(zip)).toBe('Hillsborough');
      }
      expect(TaxCalculator.inferCountyFromZip('33601')).toBeNull();

      // Seeded DB row path
      const seededDb = fakeTaxDb({
        customerZip: '33572',
        rates: {
          Hillsborough: {
            county: 'Hillsborough',
            state_rate: '0.0600',
            county_surtax: '0.0150',
            combined_rate: '0.0750',
          },
        },
      });
      const seededTax = await TaxCalculator.calculateTax(
        CUSTOMER_ID,
        'nonresidential_pest_control',
        200,
        { database: seededDb },
      );
      expect(seededTax.county).toBe('Hillsborough');
      expect(seededTax.rate).toBeCloseTo(0.075, 4);
      expect(seededTax.amount).toBe(15);

      // Neighbor-county fallback path when no tax_rates row is returned
      const fallbackDb = fakeTaxDb({ customerZip: '33578', rates: {} });
      const fallbackTax = await TaxCalculator.calculateTax(
        CUSTOMER_ID,
        'nonresidential_pest_control',
        200,
        { database: fallbackDb },
      );
      expect(fallbackTax.county).toBe('Hillsborough');
      expect(fallbackTax.rate).toBeCloseTo(0.075, 4);
      expect(fallbackTax.amount).toBe(15);

      // Tampa remains unknown default 7%
      const tampaDb = fakeTaxDb({ customerZip: '33601', rates: {} });
      const tampaTax = await TaxCalculator.calculateTax(
        CUSTOMER_ID,
        'nonresidential_pest_control',
        200,
        { database: tampaDb },
      );
      expect(tampaTax.county).toBe('unknown');
      expect(tampaTax.rate).toBeCloseTo(0.07, 4);
    });

    test('Hillsborough tax_rates migration inserts active 7.5% row idempotently', async () => {
      const inserted = [];
      let existingRow = null;
      const knexMock = (table) => {
        expect(table).toBe('tax_rates');
        const builder = {
          where() { return builder; },
          async first() { return existingRow; },
          async insert(payload) {
            inserted.push(payload);
            existingRow = { id: 'seed-1', ...payload };
            return [existingRow];
          },
          async update() { return 1; },
        };
        return builder;
      };
      knexMock.fn = { now: () => 'NOW()' };

      await hillsboroughMigration.up(knexMock);
      expect(inserted).toHaveLength(1);
      expect(inserted[0]).toMatchObject({
        county: 'Hillsborough',
        state: 'FL',
        state_rate: 0.06,
        county_surtax: 0.015,
        combined_rate: 0.075,
        effective_date: '2026-01-01',
        active: true,
      });

      // Second run is a no-op because row already exists
      await hillsboroughMigration.up(knexMock);
      expect(inserted).toHaveLength(1);
      expect(MANATEE_ZIPS.length).toBeGreaterThan(0);
    });
  });

  describe('Commercial tax, discount exclusion, and German Roach footprint fixes', () => {
    test('buildCommercialManualQuoteResult marks discountable: false and excludeFromPctDiscount: true', () => {
      const manual = buildCommercialManualQuoteResult('one_time_pest', {
        propertyType: 'commercial',
      });
      expect(manual.discountable).toBe(false);
      expect(manual.excludeFromPctDiscount).toBe(true);
      expect(manual.taxable).toBe(true);
      expect(manual.taxCategory).toBe('nonresidential_pest_control');

      const est = generateEstimate(baseCommercialInput({
        isRecurringCustomer: true,
        priorQualifyingServices: ['pest_control'],
        services: { oneTimePest: true },
      }));
      const line = est.lineItems.find((i) => i.service === 'commercial_pest');
      expect(line).toBeDefined();
      expect(line.quoteRequired).toBe(true);
      expect(line.discountable).toBe(false);
      expect(line.excludeFromPctDiscount).toBe(true);
      expect(line.discount.effectiveDiscount).toBe(0);
    });

    test('priceCommercialGermanRoach uses footprint fallback and sets commercial tax/discount fields on every branch', () => {
      const priced = priceCommercialGermanRoach(
        { footprint: 2500 },
        { hasActiveCommercialPestPlan: true },
      );
      expect(priced.price).toBe(650);
      expect(priced.quoteRequired).toBe(false);
      expect(priced).toMatchObject({
        propertyType: 'commercial',
        isCommercial: true,
        discountable: false,
        excludeFromPctDiscount: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
      });

      // Zero homeSqFt must still fall through to positive footprintSqFt / footprint
      const zeroHomeFallback = priceCommercialGermanRoach(
        { homeSqFt: 0, footprint: 2500 },
        { hasActiveCommercialPestPlan: true },
      );
      expect(zeroHomeFallback.price).toBe(650);
      expect(zeroHomeFallback.quoteRequired).toBe(false);
      expect(zeroHomeFallback).toMatchObject({
        propertyType: 'commercial',
        isCommercial: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
      });

      const needsPlan = priceCommercialGermanRoach(
        { footprintSqFt: 4000 },
        { hasActiveCommercialPestPlan: false },
      );
      expect(needsPlan.quoteRequired).toBe(true);
      expect(needsPlan).toMatchObject({
        propertyType: 'commercial',
        isCommercial: true,
        discountable: false,
        excludeFromPctDiscount: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
      });

      const overLimit = priceCommercialGermanRoach({ footprint: 12000 });
      expect(overLimit.quoteRequired).toBe(true);
      expect(overLimit).toMatchObject({
        propertyType: 'commercial',
        isCommercial: true,
        discountable: false,
        excludeFromPctDiscount: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
      });

      const missingSize = priceCommercialGermanRoach({ homeSqFt: 0 });
      expect(missingSize.quoteRequired).toBe(true);
      expect(missingSize).toMatchObject({
        propertyType: 'commercial',
        isCommercial: true,
        discountable: false,
        excludeFromPctDiscount: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
      });
    });

    test('commercial rodent_bait_setup is taxable while residential stays exempt', () => {
      const commercialSetup = priceBaitSetup({ waived: false, isCommercial: true });
      expect(commercialSetup.price).toBe(99);
      expect(commercialSetup).toMatchObject({
        propertyType: 'commercial',
        isCommercial: true,
        taxable: true,
        taxCategory: 'nonresidential_pest_control',
      });

      const residentialSetup = priceBaitSetup({ waived: false });
      expect(residentialSetup.price).toBe(99);
      expect(residentialSetup.taxable).not.toBe(true);
      expect(residentialSetup.isCommercial).not.toBe(true);

      // Legacy auto-priced commercial rodent bait quote still generates taxable setup line
      process.env.GATE_COMMERCIAL_MANUAL_ONLY = 'true';
      const replayEst = generateEstimate(baseCommercialInput({
        legacyCommercialAutoPriceServices: ['commercial_rodent_bait'],
        services: { rodentBait: true },
      }));
      const setupLine = replayEst.lineItems.find((i) => i.service === 'rodent_bait_setup');
      expect(setupLine).toBeDefined();
      expect(setupLine.price).toBe(99);
      expect(setupLine.taxable).toBe(true);
      expect(setupLine.taxCategory).toBe('nonresidential_pest_control');
    });
  });

  describe('oneTimeMosquito $199 floor (a quote made before the $149 minimum) discount metadata parity', () => {
    test('reports 0%, partial, and full 15% effectiveDiscount cleanly across floor boundary', () => {
      const smallEst = generateEstimate({
        homeSqFt: 1800,
        stories: 1,
        lotSqFt: 4000,
        propertyType: 'single_family',
        isRecurringCustomer: true,
        priorQualifyingServices: ['pest_control'],
        features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
        services: { oneTimeMosquito: true },
        legacyOneTimeMosquitoMin199: true,
        paymentMethod: 'card',
      });
      const smallLine = smallEst.lineItems.find((i) => i.service === 'one_time_mosquito');
      expect(smallLine.price).toBe(199);
      expect(smallLine.recurringCustomerDiscountAmount).toBe(0);
      expect(smallLine.discount.effectiveDiscount).toBe(0);
      expect(smallLine.discount.totalDiscount).toBe(0);
      expect(smallLine.discount.appliedDiscounts).toEqual([]);

      // Partially absorbed discount: treatable ~12,500 sqft -> $217 list, 15% = $184 -> floored at $199 ($18 saved)
      const partialEst = generateEstimate({
        homeSqFt: 2000,
        stories: 1,
        lotSqFt: 14500,
        propertyType: 'single_family',
        isRecurringCustomer: true,
        priorQualifyingServices: ['pest_control'],
        features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
        services: { oneTimeMosquito: true },
        legacyOneTimeMosquitoMin199: true,
        paymentMethod: 'card',
      });
      const partialLine = partialEst.lineItems.find((i) => i.service === 'one_time_mosquito');
      expect(partialLine.price).toBe(199);
      expect(partialLine.subtotalBeforeRecurringCustomerDiscount).toBeGreaterThan(199);
      expect(partialLine.floorAppliedAfterDiscount).toBe(true);
      expect(partialLine.recurringCustomerDiscountAmount).toBeGreaterThan(0);
      const expectedPartialRate = Math.round(
        (partialLine.recurringCustomerDiscountAmount / partialLine.subtotalBeforeRecurringCustomerDiscount) * 10000,
      ) / 10000;
      expect(partialLine.discount.effectiveDiscount).toBe(expectedPartialRate);
      expect(partialLine.discount.effectiveDiscount).toBeGreaterThan(0);
      expect(partialLine.discount.effectiveDiscount).toBeLessThan(0.15);
      expect(partialLine.discount.appliedDiscounts).toEqual([
        { type: 'recurring_customer_one_time_perk', amount: expectedPartialRate },
      ]);

      const largeEst = generateEstimate({
        homeSqFt: 2400,
        stories: 1,
        lotSqFt: 35000,
        propertyType: 'single_family',
        isRecurringCustomer: true,
        priorQualifyingServices: ['pest_control'],
        features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
        services: { oneTimeMosquito: true },
        legacyOneTimeMosquitoMin199: true,
        paymentMethod: 'card',
      });
      const largeLine = largeEst.lineItems.find((i) => i.service === 'one_time_mosquito');
      expect(largeLine.recurringCustomerDiscountAmount).toBeGreaterThan(0);
      expect(largeLine.price).toBeLessThan(largeLine.subtotalBeforeRecurringCustomerDiscount);
      expect(largeLine.discount.effectiveDiscount).toBe(0.15);
      expect(largeLine.discount.appliedDiscounts).toEqual([
        { type: 'recurring_customer_one_time_perk', amount: 0.15 },
      ]);
    });
  });

  describe('GATE_COMMERCIAL_MANUAL_ONLY routing & auto-price replay safety', () => {
    test('routes all 6 commercial recurring lines to manual_quote when gate is on without affecting residential or hiding one-time manual lines', () => {
      process.env.GATE_COMMERCIAL_MANUAL_ONLY = 'true';
      const est = generateEstimate(baseCommercialInput({
        services: {
          pest: { frequency: 'monthly' },
          lawn: { frequency: 8 },
          treeShrub: { treeCount: 10 },
          mosquito: { program: 'monthly' },
          termite: { program: 'annual' },
          rodentBait: true,
        },
      }));

      const expectedTaxable = {
        commercial_pest: { taxable: true, taxCategory: 'nonresidential_pest_control' },
        commercial_lawn: { taxable: false, taxCategory: 'lawn_spraying_or_treatment' },
        commercial_tree_shrub: { taxable: false, taxCategory: 'lawn_spraying_or_treatment' },
        commercial_mosquito: { taxable: true, taxCategory: 'nonresidential_pest_control' },
        commercial_termite_bait: { taxable: true, taxCategory: 'nonresidential_pest_control' },
        commercial_rodent_bait: { taxable: true, taxCategory: 'nonresidential_pest_control' },
      };

      for (const [serviceKey, taxExpect] of Object.entries(expectedTaxable)) {
        const line = est.lineItems.find((i) => i.service === serviceKey);
        expect(line).toBeDefined();
        expect(line.commercialPricingMode).toBe('manual_quote');
        expect(line.commercialManualScope).toBe('recurring');
        expect(line.quoteRequired).toBe(true);
        expect(line.requiresManualReview).toBe(true);
        expect(line.discountable).toBe(false);
        expect(line.excludeFromPctDiscount).toBe(true);
        expect(line.price).toBeNull();
        expect(line.monthly).toBeNull();
        expect(line.annual).toBeNull();
        expect(line.taxable).toBe(taxExpect.taxable);
        expect(line.taxCategory).toBe(taxExpect.taxCategory);
      }

      // Unpriced rodent bait must not attach a $99 setup line
      expect(est.lineItems.find((i) => i.service === 'rodent_bait_setup')).toBeUndefined();
      expect(est.lineItems.filter((i) => !i.quoteRequired)).toEqual([]);

      // Combined recurring + one-time commercial lawn keeps BOTH scopes
      const combinedEst = generateEstimate(baseCommercialInput({
        services: {
          lawn: { frequency: 8 },
          oneTimeLawn: true,
        },
      }));
      const lawnLines = combinedEst.lineItems.filter((i) => i.service === 'commercial_lawn');
      expect(lawnLines).toHaveLength(2);
      expect(lawnLines.some((i) => i.commercialManualScope === 'recurring')).toBe(true);
      expect(lawnLines.some((i) => i.commercialManualScope !== 'recurring')).toBe(true);

      // Residential quote remains auto-priced
      const resEst = generateEstimate({
        homeSqFt: 2000,
        stories: 1,
        lotSqFt: 10000,
        propertyType: 'single_family',
        features: { shrubs: 'moderate', trees: 'moderate', complexity: 'standard' },
        services: { pest: { frequency: 'quarterly' } },
        paymentMethod: 'card',
      });
      const resPest = resEst.lineItems.find((i) => i.service === 'pest_control');
      expect(resPest).toBeDefined();
      expect(resPest.quoteRequired).not.toBe(true);
      expect(resPest.annual).toBeGreaterThan(0);
    });

    test('strips client-supplied replay flags and exempts ONLY previously auto-priced commercial services on revision', () => {
      process.env.GATE_COMMERCIAL_MANUAL_ONLY = 'true';

      const sanitized = sanitizeClientIdentityFields({
        homeSqFt: 3200,
        legacyCommercialAutoPrice: true,
        legacyCommercialAutoPriceServices: ['commercial_pest', 'commercial_lawn'],
        commercialFloorsArmedServices: ['commercial_pest'],
      });
      expect(sanitized.legacyCommercialAutoPrice).toBeUndefined();
      expect(sanitized.legacyCommercialAutoPriceServices).toBeUndefined();
      expect(sanitized.commercialFloorsArmedServices).toBeUndefined();

      // Saved estimate only had auto-priced commercial_pest; revising to add commercial_lawn must keep pest auto-priced and gate lawn to manual_quote
      const savedData = {
        recurring: {
          services: [{ service: 'commercial_pest', commercialPricingMode: 'auto_estimate', annual: 1800 }],
        },
      };
      expect(commercialAutoPricedServices(savedData)).toEqual(['commercial_pest']);
      expect(hasCommercialAutoPricedRow(savedData)).toBe(true);

      const pins = applyCommercialReplayPins({}, savedData, { clearEmpty: true });
      expect(pins.legacyCommercialAutoPriceServices).toEqual(['commercial_pest']);
      expect(pins.legacyCommercialAutoPrice).toBeUndefined();

      const replayEst = generateEstimate(baseCommercialInput({
        ...pins,
        services: {
          pest: { frequency: 'monthly' },
          lawn: { frequency: 8 },
        },
      }));
      const pestLine = replayEst.lineItems.find((i) => i.service === 'commercial_pest');
      const lawnLine = replayEst.lineItems.find((i) => i.service === 'commercial_lawn');
      expect(pestLine.quoteRequired).toBe(false);
      expect(pestLine.annual).toBeGreaterThan(0);
      expect(lawnLine.quoteRequired).toBe(true);
      expect(lawnLine.commercialPricingMode).toBe('manual_quote');

      expect(hasCommercialAutoPricedRow({
        lineItems: [{ service: 'commercial_lawn', commercialPricingMode: 'manual_quote', quoteRequired: true }],
      })).toBe(false);
      expect(hasCommercialAutoPricedRow({
        recurring: {
          services: [{ service: 'pest_control', annual: 400 }],
        },
      })).toBe(false);
    });

    test('resolveServerAuthoritativePricing blocks unapproved commercial prices on fallback saves and preserves prior priced services on staff revisions', async () => {
      process.env.GATE_COMMERCIAL_MANUAL_ONLY = 'true';

      const browserForgedData = {
        result: {
          recurring: {
            services: [{
              service: 'commercial_pest',
              commercialPricingMode: 'auto_estimate',
              annual: 1800,
              monthly: 150,
            }],
          },
        },
      };

      // Missing engineInputs hits CLIENT_FALLBACK — must fail closed (409) when GATE_COMMERCIAL_MANUAL_ONLY is on
      await expect(resolveServerAuthoritativePricing({
        estimateData: JSON.parse(JSON.stringify(browserForgedData)),
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
      })).rejects.toMatchObject({ statusCode: 409 });

      // quoteRequired: true early-return branch also blocks unapproved commercial auto-priced rows
      await expect(resolveServerAuthoritativePricing({
        estimateData: JSON.parse(JSON.stringify(browserForgedData)),
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: true,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
      })).rejects.toMatchObject({ statusCode: 409 });

      // Monthly-only browser payload without annual or commercialPricingMode also gets rejected on fallback save
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            results: {
              recurring: {
                services: [{ service: 'commercial_pest', mo: 150 }],
              },
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
      })).rejects.toMatchObject({ statusCode: 409 });

      // Commercial row marked manual/quoteRequired CANNOT smuggle positive billable amounts through fallback save
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              services: [{
                service: 'commercial_pest',
                commercialPricingMode: 'manual_quote',
                quoteRequired: true,
                mo: 150,
              }],
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: true,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
      })).rejects.toMatchObject({ statusCode: 409 });

      // Fallback revision CANNOT alter stored commercial price ($1800/$150 -> $1200/$100)
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              services: [{
                service: 'commercial_pest',
                commercialPricingMode: 'auto_estimate',
                annual: 1200,
                monthly: 100,
              }],
            },
          },
        },
        clientPreview: { annualTotal: 1200, monthlyTotal: 100, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      })).rejects.toMatchObject({ statusCode: 409 });

      // Fallback revision CANNOT smuggle conflicting price aliases (ann=1800 vs annual=1200)
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              services: [{
                service: 'commercial_pest',
                commercialPricingMode: 'auto_estimate',
                ann: 1800,
                annual: 1200,
                monthly: 150,
              }],
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      })).rejects.toMatchObject({ statusCode: 409 });

      // Fallback revision CANNOT alter grandTotal/clientPreview totals while leaving approved row untouched
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              grandTotal: 95,
              services: JSON.parse(JSON.stringify(browserForgedData.result.recurring.services)),
            },
          },
        },
        clientPreview: { annualTotal: 1140, monthlyTotal: 95, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      })).rejects.toMatchObject({ statusCode: 409 });

      // Fallback revision CANNOT tamper with converter net-price fields like annualAfterDiscount
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              services: [{
                service: 'commercial_pest',
                commercialPricingMode: 'auto_estimate',
                annual: 1800,
                monthly: 150,
                annualAfterDiscount: 600,
              }],
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      })).rejects.toMatchObject({ statusCode: 409 });

      // Residential CLIENT_FALLBACK estimate with positive recurring totals succeeds even while GATE_COMMERCIAL_MANUAL_ONLY=true
      const residentialFallback = await resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              grandTotal: 45,
              annualTotal: 540,
              services: [{ service: 'pest_control', monthly: 45, annual: 540 }],
            },
          },
        },
        clientPreview: { annualTotal: 540, monthlyTotal: 45, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
      });
      expect(residentialFallback.audit.pricing_authority).toBe('CLIENT_FALLBACK');

      // Manual commercial row in specItems CANNOT carry a negative price (would reduce signed oneTimeTotal)
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            specItems: [{
              service: 'commercial_lawn',
              quoteRequired: true,
              price: -100,
            }],
          },
        },
        clientPreview: { annualTotal: 0, monthlyTotal: 0, onetimeTotal: 0 },
        quoteRequired: true,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
      })).rejects.toMatchObject({ statusCode: 409 });

      // Fallback revision CANNOT smuggle annualAfterDiscount: 0 or alter recurring totals by 1 cent ($150.00 -> $150.01)
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              services: [{
                service: 'commercial_pest',
                commercialPricingMode: 'auto_estimate',
                annual: 1800,
                monthly: 150,
                annualAfterDiscount: 0,
              }],
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      })).rejects.toMatchObject({ statusCode: 409 });
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              grandTotal: 150.01,
              services: JSON.parse(JSON.stringify(browserForgedData.result.recurring.services)),
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150.01, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      })).rejects.toMatchObject({ statusCode: 409 });

      // Commercial manual line tucked into specItems / oneTime.specItems CANNOT smuggle a positive price
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            oneTime: {
              specItems: [{
                service: 'commercial_lawn',
                quoteRequired: true,
                price: 250,
              }],
            },
            specItems: [{
              service: 'commercial_lawn',
              quoteRequired: true,
              price: 250,
            }],
          },
        },
        clientPreview: { annualTotal: 0, monthlyTotal: 0, onetimeTotal: 250 },
        quoteRequired: true,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
      })).rejects.toMatchObject({ statusCode: 409 });

      // Clearing or zeroing a stored perVisit price while preserving monthly/annual totals is rejected (409)
      const storedWithPerVisit = {
        result: {
          recurring: {
            services: [{
              service: 'commercial_pest',
              commercialPricingMode: 'auto_estimate',
              annual: 1800,
              monthly: 150,
              perVisit: 150,
            }],
          },
        },
      };
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              services: [{
                service: 'commercial_pest',
                commercialPricingMode: 'auto_estimate',
                annual: 1800,
                monthly: 150,
              }],
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(storedWithPerVisit)),
      })).rejects.toMatchObject({ statusCode: 409 });
      await expect(resolveServerAuthoritativePricing({
        estimateData: {
          result: {
            recurring: {
              services: [{
                service: 'commercial_pest',
                commercialPricingMode: 'auto_estimate',
                annual: 1800,
                monthly: 150,
                perVisit: 0,
              }],
            },
          },
        },
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(storedWithPerVisit)),
      })).rejects.toMatchObject({ statusCode: 409 });

      // Mixed quote-required revision through the normal resolveEstimateWritePayload save entry point:
      // retains unchanged stored commercial_pest price + adds manual commercial_lawn without failing on zeroed preview totals
      const fakeDbChain = {
        where: () => fakeDbChain,
        whereIn: () => fakeDbChain,
        whereNull: () => fakeDbChain,
        whereNotNull: () => fakeDbChain,
        andWhere: () => fakeDbChain,
        orWhere: () => fakeDbChain,
        orderBy: () => fakeDbChain,
        select: () => fakeDbChain,
        first: async () => null,
        then: (res, rej) => Promise.resolve([]).then(res, rej),
      };
      const mixedPayload = await resolveEstimateWritePayload({
        database: () => fakeDbChain,
        body: {
          monthlyTotal: 150,
          annualTotal: 1800,
          onetimeTotal: 0,
          estimateData: {
            result: {
              recurring: {
                services: [{
                  service: 'commercial_pest',
                  commercialPricingMode: 'auto_estimate',
                  annual: 1800,
                  monthly: 150,
                  perVisit: 150,
                }],
              },
              oneTime: {
                specItems: [{
                  service: 'commercial_lawn',
                  commercialPricingMode: 'manual_quote',
                  quoteRequired: true,
                  price: null,
                }],
              },
              specItems: [{
                service: 'commercial_lawn',
                commercialPricingMode: 'manual_quote',
                quoteRequired: true,
                price: null,
              }],
              quoteRequired: true,
            },
          },
        },
        technicianId: 'tech-1',
        technician: { id: 'tech-1', role: 'admin' },
        now: () => new Date('2026-12-03T01:00:00Z'),
        storedEstimateData: JSON.parse(JSON.stringify(storedWithPerVisit)),
      });
      const savedMixedData = JSON.parse(mixedPayload.estimate_data);
      expect(mixedPayload.pricing_authority).toBeNull();
      expect(savedMixedData.result.quoteRequired).toBe(true);
      expect(savedMixedData.result.recurring.services[0].annual).toBe(1800);

      // Fallback revision keeping EXACT stored commercial amounts succeeds without error
      const matchingFallback = await resolveServerAuthoritativePricing({
        estimateData: JSON.parse(JSON.stringify(browserForgedData)),
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      });
      expect(matchingFallback.audit.pricing_authority).toBe('CLIENT_FALLBACK');

      // Stale rodentLegacyPin.commercialAnnual does NOT override manual-only decision unless commercial_rodent_bait is in legacyCommercialAutoPriceServices
      const gatedRodentPin = generateEstimate(baseCommercialInput({
        rodentBaitLegacyReplay: { commercialAnnual: 900, commercialVisits: 4 },
        services: { rodentBait: true },
      }));
      const gatedRodentLine = gatedRodentPin.lineItems.find((i) => i.service === 'commercial_rodent_bait');
      expect(gatedRodentLine.commercialPricingMode).toBe('manual_quote');
      expect(gatedRodentLine.quoteRequired).toBe(true);
      expect(gatedRodentLine.annual).toBeNull();

      // Authoritative manual_quote engineResult beats stale top-level priced rows on replay
      expect(commercialAutoPricedServices({
        engineResult: {
          lineItems: [{ service: 'commercial_pest', commercialPricingMode: 'manual_quote', quoteRequired: true }],
        },
        recurring: {
          services: [{ service: 'commercial_pest', commercialPricingMode: 'auto_estimate', annual: 1800 }],
        },
      })).toEqual([]);

      // Legacy saved quotes stored in result.results.recurring.services preserve their replay exemption
      expect(commercialAutoPricedServices({
        result: {
          results: {
            recurring: {
              services: [{ service: 'commercial_pest', mo: 150 }],
            },
          },
        },
      })).toEqual(['commercial_pest']);

      // Real staff revision: storedEstimateData had auto-priced commercial_pest; adding lawn keeps pest auto-priced & gates lawn to manual_quote
      const revisionData = {
        engineInputs: baseCommercialInput({
          legacyCommercialAutoPrice: false,
          services: {
            pest: { frequency: 'monthly' },
            lawn: { frequency: 8 },
          },
        }),
        result: {
          recurring: {
            services: [{
              service: 'commercial_pest',
              commercialPricingMode: 'auto_estimate',
              annual: 1800,
            }],
          },
        },
      };
      const resolved = await resolveServerAuthoritativePricing({
        estimateData: revisionData,
        clientPreview: { annualTotal: 1800, monthlyTotal: 150, oneTimeTotal: 0 },
        quoteRequired: false,
        now: () => new Date('2026-12-03T01:00:00Z'),
        priorQualifyingServices: [],
        setupWaiverPriorQualifyingServices: [],
        recurringCustomer: false,
        storedEstimateData: JSON.parse(JSON.stringify(browserForgedData)),
      });
      expect(resolved.audit.pricing_authority).toBe('SERVER');
      const revPest = revisionData.engineResult.lineItems.find((i) => i.service === 'commercial_pest');
      const revLawn = revisionData.engineResult.lineItems.find((i) => i.service === 'commercial_lawn');
      expect(revPest.quoteRequired).toBe(false);
      expect(revPest.annual).toBeGreaterThan(0);
      expect(revLawn.quoteRequired).toBe(true);
      expect(revLawn.commercialPricingMode).toBe('manual_quote');
    });
  });
});
