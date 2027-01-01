import { describe, expect, test } from 'vitest';
import { addOnRowPatch, addOnRowsHold, areaTotal, isAddOnRow, seedAddOnRows, withSpotSprays } from './area-addon-report-rows';
import { addOnActualsProblem, addOnRecordMissingProblem } from './areaAddOns';
import { reportFlowFields } from './pest-fast-complete';

const governed = { ratePer1000: 3.45, rateUnit: 'lb', productId: 'snap', productName: 'Snapshot 2.5TG', withheld: null };
const own = { key: 'area_addon_bed_pre_emergent', governed };
const products = [{ id: 'other', name: 'Other' }, { id: 'snap', name: 'Snapshot (renamed)' }];
const build = (product) => ({ product, productId: product.id, name: product.name, dimension: 'weight', active: true });

describe('areaTotal', () => {
  test.each([
    [3.45, 'lb', 900, { totalAmount: '3.105', amountUnit: 'lb' }],
    ['0.184', 'fl_oz', '4000', { totalAmount: '0.736', amountUnit: 'fl_oz' }],
    [2, 'oz/1000sf', 500, { totalAmount: '1', amountUnit: 'oz' }],
    [43.56, 'lb/acre', 1000, { totalAmount: '1', amountUnit: 'lb' }],
  ])('%s %s over %s sq ft', (rate, unit, area, total) => expect(areaTotal(rate, unit, area)).toEqual(total));
  test('a tank mix, a missing area and a missing rate come to nothing', () => {
    expect(areaTotal(1, 'fl_oz/gal', 900)).toBeNull();
    expect(areaTotal(2, 'lb', '')).toBeNull();
    expect(areaTotal('', 'lb', 900)).toBeNull();
  });
});

test('the visit opens with its governed product, found by id, at the governed rate', () => {
  expect(seedAddOnRows(own, products, build)).toEqual([expect.objectContaining({
    productId: 'snap', methodInput: 'granular_broadcast', rateInput: '3.45', rateUnitOverride: 'lb',
  })]);
});

test.each([
  ['area_addon_fire_ant_yard', 'granular_broadcast'],
  // The whole lawn, never the sheet's own spot treatment.
  ['area_addon_lawn_insect_preventive', 'broadcast_spray'],
  // Spot work follows the sheet.
  ['area_addon_hardscape_weed', undefined],
  ['area_addon_lawn_insect_spot', undefined],
])('%s is recorded as %s', (key, method) => {
  expect(seedAddOnRows({ ...own, key }, products, () => ({}))[0].methodInput).toBe(method);
});

test('the whole area starts at what the estimate sold, with its total, until the tech types another; spot work stays blank', () => {
  const [row] = seedAddOnRows({ ...own, areaSqFt: 900 }, products, build);
  expect(row).toMatchObject({ areaSqFt: '900', areaEstimated: true, totalAmount: '3.105', amountUnit: 'lb' });
  expect(addOnRowPatch({ areaSqFt: '1000' }, { rate: '3.45', rateUnit: 'lb', areaSqFt: '900' })).toMatchObject({ areaSqFt: '1000', areaEstimated: false, totalAmount: '3.45' });
  expect(seedAddOnRows({ ...own, areaSqFt: 900, governed: { ...governed, withheld: 'Not verified.' } }, products, build)[0]).not.toHaveProperty('totalAmount');
  for (const key of ['area_addon_hardscape_weed', 'area_addon_lawn_insect_spot']) expect(seedAddOnRows({ ...own, key, areaSqFt: 900 }, products, build)[0]).not.toHaveProperty('areaSqFt');
});

test('a rate the server holds back starts blank; no product, no row; a web sweep and an ordinary visit seed nothing', () => {
  const [held] = seedAddOnRows({ ...own, governed: { ...governed, withheld: 'The label rate is not verified yet.' } }, products, build);
  expect(held).toMatchObject({ rateInput: '' });
  expect(seedAddOnRows({ ...own, governed: { ...governed, productId: null } }, products, build)).toEqual([]);
  expect(seedAddOnRows({ key: 'area_addon_web_sweep', governed: null }, products, build)).toEqual([]);
  expect(seedAddOnRows(null, products, build)).toEqual([]);
});

test('a cleared area clears the total it gave; a tank-mix rate leaves the typed total alone', () => {
  expect(addOnRowPatch({ areaSqFt: '' }, { rate: 2, rateUnit: 'lb', areaSqFt: '900' })).toEqual({ areaSqFt: '', areaEstimated: false, totalAmount: '' });
  expect(addOnRowPatch({ areaSqFt: '900' }, { rate: 1, rateUnit: 'fl_oz/gal' })).toEqual({ areaSqFt: '900', areaEstimated: false });
  expect(addOnRowPatch({ rate: '3' }, { rate: 2, rateUnit: 'lb', areaSqFt: '1000' })).toMatchObject({ rateInput: '3', rateUnitOverride: 'lb', totalAmount: '3' });
});

test('the hold names what is missing, on a chemical add-on only', () => {
  const row = build(products[1]);
  const rateOf = () => ({ rate: '3.45', rateUnit: 'lb' });
  expect(addOnRowsHold(own.key, [row], rateOf)).toBe('Enter the treated square feet for Snapshot (renamed): see Area treated.');
  expect(addOnRowsHold(own.key, [{ ...row, areaSqFt: '900' }], rateOf)).toBe('');
  // A label that names no usable unit is rated in the product's own measure, so the tech is never asked for a unit.
  expect(addOnRowsHold(own.key, [{ ...row, areaSqFt: '900' }], () => ({ rate: '1', rateUnit: '' }))).toBe('');
  expect(addOnRowsHold('area_addon_web_sweep', [row], rateOf)).toBe('');
  expect(addOnRowsHold('fire_ant', [row], rateOf)).toBe('');
});

test('the schedule row hands the sheet the add-on only as a lane visit, and an attached add-on stays on the full form', () => {
  const visit = {
    laneVoiceFillEnabled: true, fastCompleteReportEnabled: true, status: 'on_site', areaAddOnOwn: own,
    completionProfile: { serviceKey: own.key, category: 'lawn_care' },
  };
  expect(reportFlowFields(visit)).toMatchObject({ reportFlow: true, laneKey: own.key, areaAddOnOwn: own });
  // The server turns the flag off for a visit with add-on rows attached.
  expect(reportFlowFields({ ...visit, fastCompleteReportEnabled: false, areaAddOnRowsAttached: true })).toMatchObject({ reportFlow: false, laneKey: null });
});

test('a spot spray the bed card allows takes its amount only; the granules still need the area, and must be on the visit', () => {
  const beds = { ...own, spotSprayIds: ['ranger'] };
  const service = { serviceKey: beds.key, serviceType: 'Bed Weed Control', areaAddOnOwn: beds };
  const lane = own.key;
  const spray = { ...build({ id: 'ranger', name: 'Ranger Pro' }), lane, totalAmount: '2' };
  const granules = { ...build(products[1]), lane };
  const rateOf = () => ({ rate: '2', rateUnit: 'fl_oz/gal' });
  const rows = withSpotSprays(beds, [spray, granules]);
  expect(rows.map(isAddOnRow)).toEqual([false, true]);
  expect(addOnRowsHold(lane, [rows[0]], rateOf)).toBe('');
  expect(addOnRowsHold(lane, rows, () => ({ rate: '4', rateUnit: 'lb' }))).toBe('Enter the treated square feet for Snapshot (renamed): see Area treated.');
  // The Full form reads the same rule.
  expect(addOnActualsProblem(service, [spray])).toBeNull();
  expect(addOnRecordMissingProblem(service, [spray])).toMatch(/no product is recorded/);
  // An add-on that allows none is as before.
  expect(withSpotSprays(own, [spray])[0].spotSpray).toBeUndefined();
});

describe('a Bed Weed Control plan visit', () => {
  const planOwn = { key: 'area_addon_bed_pre_emergent', governed: null, plan: true };
  const rows = withSpotSprays(planOwn, [{ productId: 'spray', name: 'Ranger Pro', lane: planOwn.key }, { productId: 'bar', name: 'Stonewall', lane: planOwn.key, bedDose: true }]);
  test('asks square feet for the granules and only an amount for the spray', () => {
    expect(rows.map(isAddOnRow)).toEqual([false, true]);
  });
  test('granules added by hand are still put down by area', () => {
    const [row] = withSpotSprays(planOwn, [{ productId: 'snap', lane: planOwn.key, product: { formulation: 'granular (2.5TG)' } }]);
    expect(isAddOnRow(row)).toBe(true);
  });
  test('a month with a spray and no granules is not held', () => {
    expect(addOnRowsHold(planOwn.key, [rows[0]], () => ({}))).toBe('');
    expect(addOnRecordMissingProblem({ serviceType: 'Bed Weed Control', serviceKey: 'bed_weed_control', areaAddOnOwn: planOwn }, [rows[0]])).toBeFalsy();
  });
});
