// The one unit each product is used in (owner 2026-12-26: "specific to what the typical usage rate is for what we're using").
import { expect, test } from 'vitest';
import { UNIT_CHOICES, productUnits } from './fast-complete-products';

const shownUnit = (product) => {
  const { dimension, unit } = productUnits(product);
  return UNIT_CHOICES[dimension].find((choice) => choice.value === unit).label;
};

test.each([
  // Liquids
  [{ name: 'Taurus SC', default_unit: 'fl_oz/gal' }, 'fl oz'],
  [{ name: 'LESCO Crosscheck Plus', default_rate_per_1000: '0.5', rate_unit: 'fl_oz' }, 'fl oz'],
  [{ name: 'LESCO K-Flow 0-0-25', category: 'fertilizer' }, 'fl oz'],
  // Dry, mixed and sprayed, or a gel
  [{ name: 'Certainty Turf Herbicide', default_rate_per_1000: '0.794', rate_unit: 'g' }, 'g'],
  [{ name: 'Certainty Turf Herbicide', formulation: 'dry', default_rate: '1.25-2', default_unit: 'oz/acre' }, 'g'],
  [{ name: 'Celsius WG', default_unit: 'g/1000sf' }, 'oz'],
  [{ name: 'Safari 20 SG', formulation: 'SG' }, 'g'],
  [{ name: 'Atticus Antapex WSG', default_unit: 'g/gal', inventory_unit: 'oz' }, 'g'],
  [{ name: 'Advion Cockroach Gel Bait', inventory_unit: 'each' }, 'g'],
  // Spread dry
  [{ name: 'Advion Insect Granule', default_unit: 'lb/1000sf' }, 'lb'],
  [{ name: '0-0-16 Winterizer', category: 'fertilizer' }, 'lb'],
  [{ name: 'LESCO 24-0-11', category: 'fertilizer', formulation: 'granular' }, 'lb'],
  // Counted
  [{ name: 'Contrac Blox', inventory_unit: 'lb', unit_weight_oz: 1 }, 'blocks'],
  [{ name: 'JT Eaton Bait Block 2G', category: 'rodenticide' }, 'blocks'],
  [{ name: 'Trelona ATBS Bait Station', default_unit: 'each/20ft' }, 'each'],
  [{ name: 'Trelona ATBS', category: 'termite bait' }, 'each'],
  [{ name: 'Advance Termite Inspection Cartridge (TIC)' }, 'each'],
  [{ name: 'Trapper T-Rex Rat Snap Trap' }, 'each'],
  [{ name: 'Talpirid', category: 'bait' }, 'each'],
])('%o is used in %s', (product, unit) => {
  expect(shownUnit(product)).toBe(unit);
});
