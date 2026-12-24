import { describe, expect, test } from 'vitest';
import { blockText, blocksPerStockUnit, shownStock, storedStock } from './bait-blocks';
import { UNIT_CHOICES, productUnits, recordedDimension, stockHolds, usualAmountFor, usualAmountText } from './fast-complete-products';

const TOMCAT = { name: 'Tomcat Bait Chunx with Bromethalin', category: 'rodenticide', inventory_unit: 'lb', unit_weight_oz: '1.0000', inventory_on_hand: '4.2500' };

describe('bait blocks', () => {
  test('stock kept in pounds reads and saves as blocks', () => {
    const product = { inventoryUnit: 'lb', unitWeightOz: 1 };
    expect(shownStock(product, 4.25)).toEqual({ amount: 68, unit: 'blocks' });
    expect(shownStock(product, 18).amount).toBe(288);
    expect(storedStock(product, '68')).toBe(4.25);
    expect(storedStock(product, '1')).toBe(0.0625);
    expect(storedStock(product, '')).toBe('');
    expect(shownStock(product, null).amount).toBeNull();
    // Every count of blocks survives the trip to pounds and back.
    for (let n = 0; n <= 2000; n += 1) expect(shownStock(product, storedStock(product, n)).amount).toBe(n);
    expect(blockText(1)).toBe('1 block');
  });

  test('every other product keeps its own unit', () => {
    for (const product of [{ inventoryUnit: 'lb', unitWeightOz: null }, { inventoryUnit: 'each', unitWeightOz: 1 }, { inventoryUnit: 'gal', unitWeightOz: 1 }, { inventoryUnit: null, unitWeightOz: 1 }]) {
      expect(blocksPerStockUnit(product)).toBeNull();
      expect(shownStock(product, 5)).toEqual({ amount: 5, unit: product.inventoryUnit || '' });
      expect(storedStock(product, '5')).toBe('5');
    }
  });

  test.each([
    ['oz', 'block', 'weight'], ['each', 'block', 'block'], ['oz', 'liquid', 'liquid'], ['lb', 'liquid', 'weight'], ['oz', 'weight', 'weight'],
    [undefined, 'block', undefined],
  ])('last time in %s on a %s product reads as %s', (unit, own, dimension) => {
    expect(recordedDimension(unit, own)).toBe(dimension);
  });

  test('a visit records them in blocks, sent as each', () => {
    expect(productUnits(TOMCAT)).toEqual({ dimension: 'block', unit: 'each' });
    expect(UNIT_CHOICES.block).toEqual([{ value: 'each', label: 'blocks' }]);
    // Amounts recorded in ounces before the change read as blocks.
    const common = { usualUnit: 'oz', usualAmount: 8 };
    expect(usualAmountText(TOMCAT, common)).toBe('8 blocks');
    expect(usualAmountFor(TOMCAT, common)).toEqual({ amount: 8, unit: 'each' });
    expect(usualAmountFor(TOMCAT, { usualUnit: 'oz', usualAmount: 0.5 })).toEqual({ amount: 0.5, unit: 'each' });
    expect(stockHolds({ ...TOMCAT, inventory_on_hand: 0 }, 'each')).toBe(true);
    expect(stockHolds(TOMCAT, 'each')).toBe(false);
  });
});
