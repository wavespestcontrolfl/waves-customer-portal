import { describe, expect, it } from 'vitest';
import { ouncesPerStockUnit, readStock, stockInOunces } from './dry-ounces';

describe('dry products rated in ounces read in weight ounces', () => {
  it('turns stored pounds and grams into ounces', () => {
    expect(stockInOunces({ inventoryUnit: 'lb', rateUnit: 'oz' }, 3.5709)).toBe(57.1);
    expect(stockInOunces({ inventoryUnit: 'g', rateUnit: 'oz/acre' }, 226.7959)).toBe(8);
    expect(stockInOunces({ inventoryUnit: 'lb', rateUnit: 'oz' }, 0.0394)).toBe(0.63);
    expect(stockInOunces({ inventoryUnit: 'lb', rateUnit: 'oz' }, 0)).toBe(0);
  });

  it.each([
    ['granular bags, rated by the pound', { inventoryUnit: 'lb', rateUnit: 'lb' }],
    ['a product rated in grams', { inventoryUnit: 'g', rateUnit: 'g' }],
    ['a liquid rated in fluid ounces', { inventoryUnit: 'gal', rateUnit: 'fl_oz' }],
    ['a liquid whose rate says oz', { inventoryUnit: 'gal', rateUnit: 'oz' }],
    ['a product with no rate unit', { inventoryUnit: 'lb', rateUnit: null }],
  ])('leaves %s in the stock unit', (_, product) => {
    expect(ouncesPerStockUnit(product)).toBeNull();
    expect(stockInOunces(product, 5)).toBeNull();
  });

  it('keeps an uncounted amount uncounted', () => {
    expect(stockInOunces({ inventoryUnit: 'lb', rateUnit: 'oz' }, null)).toBeNull();
    expect(stockInOunces({ inventoryUnit: 'lb', rateUnit: 'oz' }, '')).toBeNull();
  });

  it('reads bait in blocks, even when its rate is in ounces', () => {
    const bait = { inventoryUnit: 'lb', rateUnit: 'oz', unitWeightOz: 1 };
    expect(readStock(bait, 2)).toEqual({ amount: 32, unit: 'blocks' });
    expect(stockInOunces(bait, 2)).toBeNull();
    expect(readStock({ inventoryUnit: 'lb', rateUnit: 'oz' }, 2)).toEqual({ amount: 32, unit: 'oz' });
    expect(readStock({ inventoryUnit: 'lb', rateUnit: 'lb' }, 2)).toEqual({ amount: 2, unit: 'lb' });
    expect(readStock(bait, null)).toEqual({ amount: null, unit: 'blocks' });
  });
});
