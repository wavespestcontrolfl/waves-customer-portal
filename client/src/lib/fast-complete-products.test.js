// "Same as last time" fills the very amount the picker shows the tech
// (lib/fast-complete-products.js usualAmountFor / usualAmountText).
import { describe, expect, test } from 'vitest';
import {
  amountText, filterRankedProducts, isNotForHomes, lawnProductGroup, noAmountNote, productGroup, productGroupFor, productUnits, usualAmountFor, usualAmountText,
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

describe('each service lists its own products first', () => {
  const own = (line, catalog) => catalog.filter((product) => productGroupFor(line)(product) === 'pest').map(({ name }) => name);
  const made = (name, service_lines, category = 'insecticide') => ({ name, category, service_lines });
  const CATALOG = [
    made('Taurus SC', ['termite', 'pest'], 'termiticide / insecticide'), made('Navigator SC', ['termite', 'pest']), made('Termidor SC', ['termite'], 'termiticide'),
    made('Termidor Foam', ['termite'], 'termiticide'), made('Bora-Care', ['termite'], 'termiticide'), made('Tim-bor Professional', ['termite']),
    made('LESCO Crosscheck Plus', ['pest', 'lawn', 'mosquito', 'termite']),
    made('Trelona ATBS Bait Station', ['termite'], 'termiticide'), made('Trelona Compressed Termite Bait Cartridges', ['termite'], 'termite bait'),
    made('HexPro Termite Monitoring Baiting System', ['termite'], 'termite monitoring'), made('Advance Termite Inspection Cartridge (TIC)', ['termite'], 'termite monitoring'),
    made('Contrac Blox', ['rodent'], 'rodenticide'), made('Snap Trap', ['rodent'], 'rodent trap'),
    made('Safari 20 SG', ['tree_shrub', 'palm']), made('Arborjet Tree-Age G-4', ['palm']), made('Arborjet NUTRIROOT', ['lawn', 'tree_shrub'], 'fertilizer'),
    made('Celsius WG', ['lawn'], 'herbicide'), made('Never tagged', null), { name: 'Yard Sign', category: 'supplies' },
  ];

  test('mosquito, rodent bait, tree and shrub, palm injection', () => {
    expect(own('mosquito', CATALOG)).toEqual(['LESCO Crosscheck Plus']);
    expect(own('rodent', CATALOG)).toEqual(['Contrac Blox']);
    expect(own('tree_shrub', CATALOG)).toEqual(['Safari 20 SG', 'Arborjet NUTRIROOT']);
    expect(own('palm', CATALOG)).toEqual(['Arborjet Tree-Age G-4']);
  });

  test('termite work, its stations and the treatment before a slab are three lists', () => {
    expect(own('termite', CATALOG)).toEqual(['Taurus SC', 'Navigator SC', 'Termidor SC', 'Termidor Foam', 'Bora-Care', 'Tim-bor Professional', 'LESCO Crosscheck Plus']);
    expect(own('stations', CATALOG)).toEqual(['Trelona ATBS Bait Station', 'Trelona Compressed Termite Bait Cartridges', 'HexPro Termite Monitoring Baiting System', 'Advance Termite Inspection Cartridge (TIC)']);
    expect(own('slab', CATALOG)).toEqual(['Taurus SC', 'Navigator SC', 'Termidor SC', 'Bora-Care']);
  });

  test('a pest visit does not list a plant product as its own; a lawn re-service searches every product', () => {
    expect(own(undefined, CATALOG)).not.toContain('Safari 20 SG');
    expect(own(undefined, CATALOG)).toEqual(expect.arrayContaining(['Taurus SC', 'LESCO Crosscheck Plus', 'Never tagged']));
    expect(own('every', CATALOG)).toEqual(expect.arrayContaining(['Safari 20 SG', 'Celsius WG', 'Contrac Blox']));
    expect(['every', 'mosquito', 'termite'].map((line) => productGroupFor(line)({ name: 'Yard Sign', category: 'supplies' }))).toEqual(['hidden', 'hidden', 'hidden']);
  });
});

test('a blank amount is named once for every product missing one', () => {
  expect(noAmountNote([])).toBeNull();
  expect(noAmountNote([{ name: 'Iron Plus' }, { name: 'Certainty' }])).toBe('No amount entered for Iron Plus, Certainty.');
});
