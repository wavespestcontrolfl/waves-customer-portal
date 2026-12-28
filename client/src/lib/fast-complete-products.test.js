// "Same as last time" fills the very amount the picker shows the tech
// (lib/fast-complete-products.js usualAmountFor / usualAmountText).
import { describe, expect, test } from 'vitest';
import {
  amountText, filterRankedProducts, isNotForHomes, lawnProductGroup, noAmountNote, stationProductGroup, productGroup, productUnits, usualAmountFor, usualAmountText,
} from './fast-complete-products';

const liquid = { id: 'p1', name: 'Taurus SC', category: 'Insecticide' };
const gel = { id: 'p2', name: 'Advion Ant Bait Gel', category: 'Bait' };

describe('usualAmountFor', () => {
  test.each([
    [liquid, { usualAmount: 4, usualUnit: 'fl_oz' }],
    [liquid, { usualAmount: 0.25, usualUnit: 'fl_oz' }],
    [liquid, { usualAmount: 30, usualUnit: 'ml' }],
    [gel, { usualAmount: 5, usualUnit: 'g' }],
  ])('reads as the picker writes it: %o %o', (product, common) => {
    const text = usualAmountText(product, common);
    const usual = usualAmountFor(product, common);
    // whatever the picker shows, the filled amount words the same
    if (usual) expect(amountText(usual.amount, usual.unit)).toBe(text);
    else expect(text == null || usual === null).toBe(true);
  });

  test('a sub-ounce liquid stays in fl oz, never spoons (owner 2026-12-26)', () => {
    expect(usualAmountFor(liquid, { usualAmount: 0.25, usualUnit: 'fl_oz' })).toEqual({ amount: 0.25, unit: 'fl_oz' });
  });

  test("the usual amount reads in the product's own unit, whatever it was recorded in", () => {
    const granule = { name: 'Advion Insect Granule', default_unit: 'lb/1000sf' };
    const usual = { usualAmount: 8, usualUnit: 'oz' };
    expect([usualAmountText(granule, usual), productUnits(granule, { common: usual }).unit]).toEqual(['0.5 lb', 'lb']);
    const usualOunce = { usualAmount: 1, usualUnit: 'oz' };
    expect(usualAmountText({ name: 'Certainty Turf Herbicide', default_unit: 'g/1000sf' }, usualOunce)).toBe('28.35 g');
    // Its cup is marked in ounces.
    expect(usualAmountText({ name: 'Celsius WG', default_unit: 'g/1000sf' }, usualOunce)).toBe('1 oz');
  });

  test('nothing known is null', () => {
    expect(usualAmountFor(liquid, null)).toBeNull();
    expect(usualAmountFor(liquid, { usualAmount: 0, usualUnit: 'fl_oz' })).toBeNull();
  });
});

test('Talus 70 DF is never offered: its label bars residential areas', () => {
  const talus = { name: 'Talus 70 DF IGR', epa_reg_number: '71711-21-67690', category: 'igr' };
  const other = { name: 'Tekko Pro IGR', epa_reg_number: '53883-335', category: 'igr' };
  expect([talus, { name: 'Renamed', epaRegNumber: '71711-21' }, other, { name: 'Other', epa_reg_number: '71711-210' }].map(isNotForHomes)).toEqual([true, true, false, false]);
  expect([productGroup(talus), lawnProductGroup(talus), productGroup(other)]).toEqual(['hidden', 'hidden', 'pest']);
  expect(filterRankedProducts([talus, other], '')).toEqual([other]);
  expect(filterRankedProducts([talus, other], 'talus')).not.toContain(talus);
});

test('station products are listed on a termite station visit only', () => {
  const hexpro = { name: 'HexPro Termite Monitoring Baiting System', category: 'termite monitoring' };
  expect([productGroup(hexpro), lawnProductGroup(hexpro), stationProductGroup(hexpro)]).toEqual(['hidden', 'hidden', 'pest']);
  expect(stationProductGroup({ name: 'Yard Sign', category: 'supplies' })).toBe('hidden');
});

test('a blank amount is named once for every product missing one', () => {
  expect(noAmountNote([])).toBeNull();
  expect(noAmountNote([{ name: 'Iron Plus' }, { name: 'Certainty' }])).toBe('No amount entered for Iron Plus, Certainty.');
});
