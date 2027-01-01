import { describe, expect, it } from 'vitest';
import { bagCountText, itemCountText } from './stock-count-text';

const each = (name, containerSize) => ({ name, containerSize, inventoryUnit: 'each' });

describe('stock counts in plain words', () => {
  it.each([
    ['Vulcan Blue Nitrile Gloves (box)', '1 box', 3.5, '3.5 boxes'],
    ['DAP Concrete sealant, gray (tube)', '1 tube', 1, '1 tube'],
    ['GE Seal & Fill caulk (10 oz)', '10 oz', 2, '2 tubes'],
    ['Kirkland Signature 5W-30 Full Synthetic Motor Oil', '1 qt', 6, '6 bottles'],
    ['Yard sign sticker 4x5', '500 count', 185, '185 stickers'],
    ['Yard sign stake 16in plastic', '25 each', 274, '274 stakes'],
    ['Pesticide application sign 4x5 (yard sign card)', '25 each', 274, '274 signs'],
    ['Trelona Compressed Termite Bait Cartridges', '25 cartridges', 2, '2 cartridges'],
    ['In2Care In2Mix Refill Sachets', '1 box', 12, '12 sachets'],
    ['Waves shirt patch 2.5 in (full color)', '25 count', 2, '2 patches'],
    ['Refill packets', '1 box', 12, null],
    ['Something nobody named', '5-pack', 2, null],
  ])('reads %s (%s), %s on hand, as %s', (name, size, amount, text) => {
    expect(itemCountText(each(name, size), amount)).toBe(text);
  });

  it('never names the pieces of a measured product', () => {
    expect(itemCountText({ name: 'Trap spray', containerSize: '1 can', inventoryUnit: 'fl_oz' }, 2)).toBeNull();
  });

  it.each([
    ['lb', 100, '50 lb', '2 bags'],
    ['lb', 50, '50 lb', '1 bag'],
    ['lb', 60.74, '50 lb', '1.2 bags'],
    ['lb', 0, '50 lb', null],
    ['lb', 5, '5 lb', null],
    ['fl_oz', 320, '2.5 gal', null],
  ])('counts bags for %s: %s of a %s pack is %s', (inventoryUnit, inventoryOnHand, containerSize, text) => {
    expect(bagCountText({ inventoryUnit, inventoryOnHand, containerSize })).toBe(text);
  });
});
