import { describe, expect, it } from 'vitest';
import { reportProductPicture } from './reportProductPictures';

describe('reportProductPicture', () => {
  it.each([
    ['Taurus SC', 'taurus-sc'],
    [' taurus sc ', 'taurus-sc'],
    ['Tekko Pro IGR', 'tekko-pro'],
    ['Scion Insecticide', 'scion'],
    ['Celsius WG', 'celsius-wg'],
    ['Arena 50 WDG', 'arena-50-wdg'],
    ['Trelona ATBS Bait Station', 'trelona-station'],
    ['Trelona Compressed Termite Bait Cartridges', 'trelona-station'],
    ['LESCO 24-0-10 75% PolyPlus OPTI45 Spar-TECH 10% Cl MOP Turfgrass Granular Fertilizer 50 lb. Bag', 'lesco-fertilizer-bag'],
  ])('shows our picture of %s', (name, file) => {
    expect(reportProductPicture(name)).toContain(file);
  });

  it.each([
    'Navigator SC',
    'Advion Ant Bait Gel',
    'Nufarm Arena 0.25G Clothianidin 0.25 Systemic Granular Insecticide',
    'LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer',
    'LESCO 8-0-10 50% PolyPlus OPTI45 Palm & Tropical Ornamental Granular Fertilizer',
    'LESCO Stonewall 0.43% 0-0-8 AM Pre-Emergent Mini Granular Herbicide Plus Fertilizer',
    'Product application',
    '',
    null,
  ])('shows no picture for %s', (name) => {
    expect(reportProductPicture(name)).toBeNull();
  });
});
