'use strict';

jest.mock('../models/db', () => jest.fn());
jest.mock('../services/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const path = require('path');
const fs = require('fs');
const esbuild = require('esbuild');

const {
  LAWN_V13_WHOLE_LAWN_PER_1K_YR,
  LAWN_V13_SPOT_RESERVE_PER_1K_VISIT,
  LAWN_V13_ANNUAL_PER_1K_YR,
  LAWN_MATERIAL_BUDGETS,
  lawnMaterialBudget,
} = require('@waves/lawn-cost-floor');
const constants = require('../services/pricing-engine/constants');
const { generateEstimate, pricePreSlabTermiticide, pricePreSlabTermidor, priceMosquito } = require('../services/pricing-engine');
const { plannedWorkMinutes, placedVisitMinutes, PLANNING_MINUTES } = require('../services/scheduling/planning-minutes');

function loadClientEstimateEngine() {
  const enginePath = path.resolve(__dirname, '../../client/src/lib/estimateEngine.js');
  const out = esbuild.buildSync({
    stdin: {
      contents: fs.readFileSync(enginePath, 'utf8'),
      resolveDir: path.dirname(enginePath),
      sourcefile: 'estimateEngine.js',
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'node',
    write: false,
    logLevel: 'silent',
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out.outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports;
}

describe('Batch 2 — Item 1: Lawn V13 cost basis & retired mosquito cost cleanup', () => {
  test('packages/lawn-cost-floor uses Lawn V13 $22.87/1k/yr base + $0.75/1k/visit spot reserve ($31.87/1k/yr)', () => {
    expect(LAWN_V13_WHOLE_LAWN_PER_1K_YR).toBe(22.87);
    expect(LAWN_V13_SPOT_RESERVE_PER_1K_VISIT).toBe(0.75);
    expect(LAWN_V13_ANNUAL_PER_1K_YR).toBe(31.87);
    expect(LAWN_MATERIAL_BUDGETS.st_augustine).toEqual({ 4: 48, 6: 72, 9: 108, 12: 144 });
    expect(lawnMaterialBudget('bermuda', 12)).toBe(144);
    expect(lawnMaterialBudget('zoysia', 9)).toBe(108);
    expect(lawnMaterialBudget('bahia', 6)).toBe(72);
  });

  test('MOSQUITO constants drop retired Scion lines and update Tekko Pro IGR to $53.50/16 without moving prices', () => {
    expect(constants.MOSQUITO.productCosts.scionOz).toBeUndefined();
    expect(constants.MOSQUITO.productUsage.scionBaseOz).toBeUndefined();
    expect(constants.MOSQUITO.productUsage.scionOzPer1000).toBeUndefined();
    expect(constants.MOSQUITO.productCosts.tekkoProOz).toBeCloseTo(53.50 / 16, 6);
    const quote = priceMosquito({ lotSqFt: 10000 });
    expect(quote.perVisit).toBeGreaterThan(0);
    expect(quote.annual).toBeGreaterThan(0);
  });

  test('client estimateEngine exports CATALOG_BOTTLE_COST_BASIS while keeping customer list prices identical', () => {
    const clientEngine = loadClientEstimateEngine();
    expect(clientEngine.CATALOG_BOTTLE_COST_BASIS).toEqual({
      taurusSc78oz: 86.63,
      boraCareGal: 88.75,
      termidorFoamCan: 37.37,
      lawnV13WholeLawnPer1kYr: 22.87,
      lawnV13SpotReservePer1kVisit: 0.75,
      lawnV13AnnualPer1kYr: 31.87,
    });
  });
});

describe('Batch 2 — Item 2: Block manual discounts from stacking past Pre-Slab builder volume tiers', () => {
  test('pricePreSlabTermiticide marks 5plus and 10plus volume tiers as nonDiscountable, leaving none discountable', () => {
    const none = pricePreSlabTermiticide({ slabSqFt: 2500 }, { volumeDiscount: 'none', labelConfirmed: true });
    const five = pricePreSlabTermiticide({ slabSqFt: 2500 }, { volumeDiscount: '5plus', labelConfirmed: true });
    const ten = pricePreSlabTermiticide({ slabSqFt: 2500 }, { volumeDiscount: '10plus', labelConfirmed: true });
    const legacyTen = pricePreSlabTermidor({ slabSqFt: 2500 }, '10plus');

    expect(none.nonDiscountable).toBeUndefined();
    expect(none.discountable).toBeUndefined();
    expect(five).toMatchObject({ discountable: false, discountEligible: false, nonDiscountable: true });
    expect(ten).toMatchObject({ discountable: false, discountEligible: false, nonDiscountable: true });
    expect(legacyTen).toMatchObject({ discountable: false, discountEligible: false, nonDiscountable: true });
  });

  test('generateEstimate blocks PERCENT and FIXED manual discounts from stacking on Pre-Slab 10+ volume tier', () => {
    const baseInput = {
      homeSqFt: 2500,
      lotSqFt: 10000,
      services: {
        preSlabTermiticide: {
          slabSqFt: 2500,
          volumeDiscount: '10plus',
          labelConfirmed: true,
        },
      },
    };
    const withoutManual = generateEstimate(baseInput);
    const withPercent = generateEstimate({
      ...baseInput,
      manualDiscount: { type: 'PERCENT', value: 15, label: 'Extra 15%' },
    });
    const withFixed = generateEstimate({
      ...baseInput,
      manualDiscount: { type: 'FIXED', value: 100, label: '$100 off' },
    });

    expect(withPercent.summary.specialtyTotal).toBe(withoutManual.summary.specialtyTotal);
    expect(withPercent.summary.oneTimeTotal).toBe(withoutManual.summary.oneTimeTotal);
    expect(withPercent.summary.manualDiscount?.specialtyAmount || 0).toBe(0);
    expect(withPercent.summary.manualDiscount?.oneTimeAmount || 0).toBe(0);

    expect(withFixed.summary.specialtyTotal).toBe(withoutManual.summary.specialtyTotal);
    expect(withFixed.summary.oneTimeTotal).toBe(withoutManual.summary.oneTimeTotal);
    expect(withFixed.summary.manualDiscount?.specialtyAmount || 0).toBe(0);
    expect(withFixed.summary.manualDiscount?.oneTimeAmount || 0).toBe(0);
  });

  test('generateEstimate still allows manual discount on standalone Pre-Slab with volumeDiscount=none', () => {
    const baseInput = {
      homeSqFt: 2500,
      lotSqFt: 10000,
      services: {
        preSlabTermiticide: {
          slabSqFt: 2500,
          volumeDiscount: 'none',
          labelConfirmed: true,
        },
      },
    };
    const withoutManual = generateEstimate(baseInput);
    const withFixed = generateEstimate({
      ...baseInput,
      manualDiscount: { type: 'FIXED', value: 50, label: 'Goodwill' },
    });
    const baseTotal = withoutManual.summary.specialtyTotal + withoutManual.summary.oneTimeTotal;
    const discountedTotal = withFixed.summary.specialtyTotal + withFixed.summary.oneTimeTotal;
    expect(discountedTotal).toBe(baseTotal - 50);
  });
});

describe('Batch 2 — Item 3: Mosquito Misting Service Plan (30m) & Refill (20m) out of 60m bucket', () => {
  beforeEach(() => { process.env.GATE_SCHEDULING_CAPACITY = 'true'; });
  afterEach(() => { delete process.env.GATE_SCHEDULING_CAPACITY; });

  const row = (service_type, extra = {}) => ({
    service_type,
    window_start: '09:00',
    window_end: '10:00',
    estimated_duration_minutes: 60,
    ...extra,
  });

  test.each([
    ['Mosquito Misting Service Plan', PLANNING_MINUTES.mistingServicePlan, 30],
    ['Misting Plan', PLANNING_MINUTES.mistingServicePlan, 30],
    ['Mosquito Misting System Service', PLANNING_MINUTES.mistingServicePlan, 30],
    ['Mosquito Misting Maintenance', PLANNING_MINUTES.mistingServicePlan, 30],
    ['Mosquito Misting Refill', PLANNING_MINUTES.mistingRefill, 20],
    ['Mosquito Misting System Refill', PLANNING_MINUTES.mistingRefill, 20],
    ['Misting Refill', PLANNING_MINUTES.mistingRefill, 20],
  ])('%s plans at %i minutes (not trapped in 60m bucket)', (name, constantVal, expected) => {
    expect(constantVal).toBe(expected);
    expect(plannedWorkMinutes(row(name))).toBe(expected);
    expect(placedVisitMinutes({ service_type: name }, 60)).toBe(expected);
  });

  test('Mosquito Misting Service Plan carrying a refill add-on preserves its combined 50m duration', () => {
    expect(plannedWorkMinutes(row('Mosquito Misting Service Plan', { estimated_duration_minutes: 50 }))).toBe(50);
    expect(plannedWorkMinutes(row('Mosquito Misting Service Plan', { estimated_duration_minutes: 30 }))).toBe(30);
    expect(plannedWorkMinutes(row('Mosquito Misting Service Plan', { estimated_duration_minutes: 60 }))).toBe(30);
  });

  test.each([
    'Mosquito Misting System Installation',
    'Mosquito Misting Installation',
    'Misting Install',
    'Mosquito Misting System',
  ])('%s remains in SIZED_JOB (null -> keeps 60m / stored estimate)', (name) => {
    expect(plannedWorkMinutes(row(name))).toBeNull();
    expect(placedVisitMinutes({ service_type: name }, 60)).toBeNull();
  });
});
