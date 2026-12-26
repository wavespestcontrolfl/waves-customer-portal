import { describe, expect, test } from 'vitest';
import { gallonsPatches, sharesGallons } from './pest-sheet-rows';
import { roachRows } from './roach-sheet-rows';

const row = (productId, name, unit, rate) => ({
  productId, name, product: { id: productId, name, default_rate: rate, default_unit: `${unit}/gal` }, dimension: unit === 'g' ? 'weight' : 'liquid',
  amountUnit: unit, totalAmount: '', methodInput: 'spot_treatment', active: true,
});

test('plain Gentrol IGR has one label rate, so no level changes it', () => {
  const [igr] = roachRows({ rows: [row('igr', 'Gentrol IGR', 'fl_oz', '1')], card: { programKey: 'cockroach', matchedVisit: { reason: 'german_roach_cleanout' } }, products: [] });
  expect(igr.levels).toBeUndefined();
});

describe('a German roach re-service', () => {
  const rows = roachRows({
    rows: [row('antapex', 'Atticus Antapex WSG', 'g', '10-30'), row('gentrol', 'Gentrol Complete EC3', 'fl_oz', '1.3-5.2')],
    card: { programKey: 'cockroach', matchedVisit: { reason: 'reservice_german_roach' } }, products: [], blankStart: true,
  });

  test('opens with nothing picked, and the first gallons put the whole tank on the visit', () => {
    expect(rows.map(({ active, waiting }) => [active, waiting])).toEqual([[false, true], [false, true]]);
    expect(rows.map((item) => sharesGallons(rows, item))).toEqual([false, true]);
    const patches = gallonsPatches(rows, rows[0], { amount: 10, unit: 'g' }, { sprayedGallons: 1, gallonsOther: false });
    expect(patches.antapex).toMatchObject({ active: true, totalAmount: '10', amountUnit: 'g' });
    expect(patches.gentrol).toMatchObject({ active: true, totalAmount: '1.3', amountUnit: 'fl_oz' });
  });
});
