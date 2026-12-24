import { afterEach, describe, expect, it } from 'vitest';
import { pestFeetInUse, pestTankPatches, productSizingBadge, sizedForMethod, withOutsideSpray } from './fast-complete-dosage';
import { filterRankedProducts, isNotForHomes, lawnProductGroup, productGroup } from './fast-complete-products';
import { nestRateFor, outsideSprayFor, outsideSprayMix, tracedSprayFill } from './outside-spray-rules';
import { pickedFeetByStop } from './pest-tanks';
import { resolveRatePrefill } from './product-rate-prefill';
import { needsLabel, perGallonOf } from './spray-gallons';

const HOME = 240; // 1,440 sq ft of band, 2.16 gal, so 2 gal
const pest = { applicationMethod: 'perimeter_spray', serviceLine: 'pest' };
const spray = (name, epa, extra = {}) => ({ id: name, name, epa_reg_number: epa, category: 'insecticide', default_unit: 'fl_oz/gal', default_rate: '0.2-0.8', ...extra });
const close = (value) => expect.closeTo(value, 2);

describe('outside sprays open at the label rate for the feet around the home', () => {
  it.each([
    // name, EPA number, per gallon, gallons, fl oz for the home, most per 1,000 sq ft
    ['Suspend Polyzone', '101563-143', 0.5, 2, 1, 1.5],
    ['Suspend SC', '101563-4', 0.5, 2, 1, 1.5],
    ['Adjourn SC', '91234-243', 0.5, 2, 1, 1.5],
    ['Onslaught Fastcap', '1021-2574', 0.5, 2, 1, 1],
    ['Demand CS', '100-1066', 0.2, 2, 0.4, 0.8],
    ['Cyzmic CS', '53883-389', 0.2, 2, 0.4, 0.8],
    ['Scion Insecticide', '101563-363', 0.16, 2, 0.31, 0.64],
    ['Temprid FX', '101563-165', 0.18, 2, 0.35, 0.54],
    ['Cyper TC', '53883-92', 0.51, 3, 1.5, null], // at least 2 gal per 1,000 sq ft, rounded up
  ])('%s', (name, epa, perGal, gallons, flOz, most) => {
    const product = spray(name, epa);
    expect(resolveRatePrefill(product, pest)).toMatchObject({ rate: close(perGal), rateUnit: 'fl_oz/gal', amountUnit: 'fl_oz', usePestSprayDefault: false, checkLabel: false, byFeet: true });
    const sized = outsideSprayFor(product, HOME);
    expect(sized).toMatchObject({ gallons, flOz: close(flOz) });
    // Whatever a tested sprayer puts out, the most per 1,000 sq ft holds.
    for (const galPer1000 of [1, 1.5, 2.2, 4, 6]) {
      const mix = outsideSprayMix(product, { galPer1000 });
      if (most) expect(mix.perGal * mix.galPer1000).toBeLessThanOrEqual(most + 1e-9);
    }
  });

  it.each([
    ['Gentrol Complete EC3', '89459-119'], ['Dominion 2L 27.5 oz', '53883-229'], ['Permethrin SFR', '53883-90'], ['Navigator SC', '93182-23'],
    ['Tekko Pro IGR', '53883-335'], ['Syngenta Archer Insect Growth Regulator', '100-1111'], ['Avid Insecticide', '100-896'], ['Some New Spray', '1-1'], ['No number', null],
  ])('%s opens blank, not at 4 and not at its catalog band', (name, epa) => {
    const product = spray(name, epa);
    expect(resolveRatePrefill(product, pest)).toMatchObject({ rate: '', labelMaxRate: 0.8, checkLabel: true, usePestSprayDefault: false }); // a typed rate is still checked
    expect(resolveRatePrefill({ ...product, default_unit: 'ml/gal' }, pest)).toMatchObject({ rate: '', rateUnit: '', checkLabel: true });
    const row = { product, dimension: 'liquid' };
    expect(perGallonOf(row, 'perimeter_spray')).toBeNull();
    expect(needsLabel(row, 'perimeter_spray')).toBe(true);
    expect(withOutsideSpray(row, {}, 'perimeter_spray')).toBe(row);
  });

  it('leaves the house mix and Termidor SC as they were, and every other kind of work', () => {
    expect(resolveRatePrefill(spray('Taurus SC', '53883-279'), pest)).toMatchObject({ rate: 0.292, rateUnit: 'oz', usePestSprayDefault: true });
    expect(resolveRatePrefill(spray('Termidor SC', '7969-210'), pest)).toMatchObject({ rate: 0.292, rateUnit: 'oz' });
    expect(resolveRatePrefill(spray('LESCO Crosscheck Plus', '10404-120'), pest)).toMatchObject({ rate: 1.25, rateUnit: 'oz' });
    expect(resolveRatePrefill(spray('Navigator SC', '93182-23', { default_rate: '0.4-0.8' }), { applicationMethod: 'spot_treatment', serviceLine: 'termite' })).toMatchObject({ rate: 0.4 });
    expect(resolveRatePrefill(spray('Demand CS', '100-1066'), { applicationMethod: 'spot_treatment', serviceLine: 'pest' })).toMatchObject({ rate: 0.2, rateUnit: 'fl_oz/gal' });
    expect(resolveRatePrefill(spray('Demand CS', '100-1066', { default_rate_per_1000: 0.5, default_unit: 'fl_oz' }), pest)).toMatchObject({ rate: 0.5 });
  });
});

describe('the quick sheet', () => {
  afterEach(() => pickedFeetByStop.clear());
  const row = (extra = {}) => ({ productId: 'd', active: true, name: 'Demand CS', product: spray('Demand CS', '100-1066'), amountUnit: 'fl_oz', dimension: 'liquid', totalAmount: '', ...extra });
  const ctx = (dosageHints, extra = {}) => ({ propertySizedAutofill: true, visit: { id: 'v1' }, dosageHints, ...extra });

  it('fills the amount from this home, and the size buttons change it', () => {
    const sized = withOutsideSpray(row(), ctx({ linearFtPerimeter: HOME }), 'perimeter_spray');
    expect(sized).toMatchObject({ takesFeet: true, plannedGallons: 2, rateInput: '0.2', rateUnitOverride: 'fl_oz/gal' });
    expect(Number(sized.totalAmount)).toBeCloseTo(0.4, 1);
    expect(pestFeetInUse([sized], HOME)).toBe(HOME);
    const bigger = { ...sized, ...pestTankPatches([sized], 400).d };
    expect(bigger.plannedGallons).toBe(3.5);
    expect(pestFeetInUse([bigger], HOME)).toBe(400);
  });
  it('no size on file, or shared walls: only the strength, no amount', () => {
    for (const hints of [null, {}, { homeSqft: 1500, firstFloorSqft: 1500, feetUnknown: true }]) {
      const sized = withOutsideSpray(row(), ctx(hints), 'perimeter_spray');
      expect(sized).toMatchObject({ takesFeet: true, mixRate: '0.2', totalAmount: '' });
      expect(sized.plannedGallons).toBeUndefined();
    }
    pickedFeetByStop.set('v1', HOME);
    expect(withOutsideSpray(row(), ctx({ feetUnknown: true }), 'perimeter_spray').plannedGallons).toBe(2);
  });
  it('the line above the buttons names the size the amounts are for', () => {
    const sized = withOutsideSpray(row(), ctx({ linearFtPerimeter: HOME }), 'perimeter_spray');
    const at = (feet, dosageHints) => productSizingBadge({ houseMix: true, rows: [{ ...sized, ...pestTankPatches([sized], feet).d }], dosageHints });
    expect(at(HOME, { linearFtPerimeter: HOME })).toMatchObject({ text: 'Auto · 240 ft around' });
    expect(at(400, { linearFtPerimeter: HOME })).toMatchObject({ text: 'Picked · 400 ft around', size: '400 ft around' });
    expect(at(400, {})).toMatchObject({ text: 'Picked · 400 ft around', unknown: false });
    expect(at(HOME, {})).toMatchObject({ unknown: true });
  });
  it('leaves spot work, a visit card rate and a lane alone', () => {
    const hints = ctx({ linearFtPerimeter: HOME });
    for (const [item, method] of [[row(), 'spot_treatment'], [row({ mixRate: '0.4' }), 'perimeter_spray'], [row({ rateInput: '0.4' }), 'perimeter_spray'], [row({ lane: 'mosquito' }), 'perimeter_spray']]) {
      expect(withOutsideSpray(item, hints, method)).toBe(item);
    }
  });
  it('follows the way it goes down: sized around the home, taken back for spot work, and an entered amount always stays', () => {
    const hints = ctx({ linearFtPerimeter: HOME });
    const spot = row({ added: true });
    const around = sizedForMethod(spot, hints, 'perimeter_spray');
    expect(around).toMatchObject({ takesFeet: true, plannedGallons: 2 });
    expect(sizedForMethod(around, hints, 'perimeter_spray')).toBe(around);
    const back = sizedForMethod(around, hints, 'spot_treatment');
    expect(back).toMatchObject({ takesFeet: false, totalAmount: '', plannedGallons: null, rateInput: null });
    expect(sizedForMethod(back, hints, 'perimeter_spray')).toEqual({ ...back, ...around });
    const typed = { ...spot, totalAmount: '3' };
    expect(sizedForMethod(typed, hints, 'perimeter_spray')).toBe(typed);
    expect(sizedForMethod({ ...around, totalAmount: '3', rateInput: null, rateAutoSized: false }, hints, 'spot_treatment')).toMatchObject({ takesFeet: false, totalAmount: '3' });
    // A row the visit opened with, not one the technician added, is left alone.
    expect(sizedForMethod(row(), hints, 'perimeter_spray').takesFeet).toBeUndefined();
  });
  it('Temprid FX on a nest or fire ant visit is spot work at 0.54 per gallon', () => {
    const temprid = row({ product: spray('Temprid FX', '101563-165') });
    expect(withOutsideSpray(temprid, ctx({ linearFtPerimeter: HOME }, { visitReason: 'wasp_nest' }), 'perimeter_spray')).toMatchObject({ methodInput: 'spot_treatment', mixRate: '0.54', totalAmount: '' });
    expect(nestRateFor(temprid.product, 'fire_ant_service')).toBe(0.54);
    expect(nestRateFor(temprid.product, 'quarterly_pest')).toBeNull();
    expect(nestRateFor(spray('Demand CS', '100-1066'), 'wasp_nest')).toBeNull();
  });
});

it('the full form fills once from a trace and never over what was entered', () => {
  const row = { byFeet: true, epaRegNumber: '101563-143', carrierGallons: '', totalAmount: '', rate: 0.5, rateUnit: 'fl_oz/gal', amountUnit: 'fl_oz' };
  expect(tracedSprayFill(row, HOME)).toEqual({ carrierGallons: 2, totalAmount: 1 });
  for (const other of [{ ...row, totalAmount: 3 }, { ...row, carrierGallons: 1 }, { ...row, byFeet: false }]) expect(tracedSprayFill(other, HOME)).toEqual({});
  // The rate and the unit the technician chose before tracing hold; one that cannot be converted leaves the amount to them.
  expect(tracedSprayFill({ ...row, amountUnit: 'tsp' }, HOME)).toEqual({ carrierGallons: 2, totalAmount: 6 });
  expect(tracedSprayFill({ ...row, rate: '0.75' }, HOME)).toEqual({ carrierGallons: 2, totalAmount: 1.5 });
  for (const other of [{ ...row, amountUnit: 'gal' }, { ...row, rate: '' }, { ...row, rateUnit: 'oz/1000sf' }]) expect(tracedSprayFill(other, HOME)).toEqual({});
  // A tested sprayer's own output sets the gallons, as when the row opened.
  expect(tracedSprayFill(row, HOME, { galPer1000: 1 }).carrierGallons).toBe(outsideSprayFor(row, HOME, { galPer1000: 1 }).gallons);
});

it('Talus 70 DF is never offered: its label bars residential areas', () => {
  const talus = spray('Talus 70 DF IGR', '71711-21-67690', { category: 'igr' });
  const other = spray('Tekko Pro IGR', '53883-335', { category: 'igr' });
  expect([talus, { name: 'Renamed', epaRegNumber: '71711-21' }, other, { name: 'Other', epa_reg_number: '71711-210' }].map(isNotForHomes)).toEqual([true, true, false, false]);
  expect([productGroup(talus), lawnProductGroup(talus), productGroup(other)]).toEqual(['hidden', 'hidden', 'pest']);
  expect(filterRankedProducts([talus, other], '')).toEqual([other]);
  expect(filterRankedProducts([talus, other], 'talus')).not.toContain(talus);
});
