import { describe, expect, test } from 'vitest';
import { PRODUCT_TABS, inSharedWater, keepTankGallons, productSections, productsForTab, stockState, surfactantBoxNote, surfactantOf, tabOf, takesSurfactant } from './lawn-product-tabs';

const product = (id, category, extra = {}) => ({ id, name: id, category, service_lines: ['lawn'], ...extra });
const stocked = (id, category, onHand, extra = {}) => product(id, category, { inventory_on_hand: onHand, ...extra });

test('a product is in the tab of what it does', () => {
  const tabs = [['herbicide', 'Herbicide'], ['Pre-Emergent', 'Herbicide'], ['fungicide', 'Fungicide'], ['insecticide', 'Insecticide'], ['fertilizer', 'Fertilizer'], ['micronutrient', 'Fertilizer'], ['pgr', 'Fertilizer']];
  for (const [category, tab] of tabs) expect(tabOf({ category })).toBe(tab);
  expect(PRODUCT_TABS).toEqual(['Herbicide', 'Fungicide', 'Insecticide', 'Fertilizer']);
});

test('stock is out at nothing (or less), low at its threshold, and quiet when nobody has counted it', () => {
  expect([null, '', '-0.005', '0', '1', '1.1'].map((onHand) => stockState({ inventory_on_hand: onHand, low_stock_threshold: '1' }))).toEqual(['', '', 'out', 'out', 'low', '']);
});

describe('the order in a tab', () => {
  const catalog = [
    stocked('Empty', 'fungicide', '0'), stocked('Low', 'fungicide', '1', { low_stock_threshold: '2' }), stocked('Zed in stock', 'fungicide', '9'), stocked('Ace in stock', 'fungicide', '9'),
    product('Never counted', 'fungicide'), stocked('Month second', 'fungicide', '9'), stocked('Month first', 'fungicide', '0'), stocked('Pest only', 'fungicide', '9', { service_lines: ['pest'] }), stocked('Weed killer', 'herbicide', '9'),
  ];
  const names = (extra = {}) => productsForTab('Fungicide', { catalog, monthIds: ['Month first', 'Month second'], onIds: [], ...extra }).map(({ id }) => id);

  test('the month first in its own order, then in stock, low, and out; one nobody has counted stays in the search', () => {
    expect(names()).toEqual(['Month first', 'Month second', 'Ace in stock', 'Zed in stock', 'Low', 'Empty']);
  });

  test('a product found in the search has its card while it is on the visit', () => {
    expect(names({ onIds: ['Never counted'] })).toContain('Never counted');
  });
});

test('a soil wetting agent and a dye have their own cards; a surfactant has none until it is on a visit where no box shows it', () => {
  const catalog = [stocked('Dispatch Sprayable Wetting Agent', 'adjuvant', '9'), stocked('LESCO-Wet Plus Nonionic Wetting Agent', 'adjuvant', '9'), stocked('LESCO Tracker Green Spray Indicator Dye', 'adjuvant', '9'), stocked('LESCO 90/10 Nonionic Surfactant', 'adjuvant', '9')];
  const names = (tab, monthIds = [], onIds = []) => productsForTab(tab, { catalog, monthIds, onIds }).map(({ id }) => id);
  expect(names('Fertilizer')).toEqual(['Dispatch Sprayable Wetting Agent', 'LESCO-Wet Plus Nonionic Wetting Agent']);
  expect(names('Herbicide', ['LESCO 90/10 Nonionic Surfactant'])).toEqual(['LESCO Tracker Green Spray Indicator Dye']);
  expect(names('Herbicide', [], ['LESCO 90/10 Nonionic Surfactant'])).toEqual(['LESCO 90/10 Nonionic Surfactant', 'LESCO Tracker Green Spray Indicator Dye']);
});

test('a tab\'s headings: the month\'s own whatever is left of it, in stock with low last, one nobody counted, and out', () => {
  const products = [stocked('Month', 'fungicide', '0'), stocked('Ace', 'fungicide', '9'), stocked('Low', 'fungicide', '1', { low_stock_threshold: '2' }), stocked('Empty', 'fungicide', '0'), product('Never counted', 'fungicide')];
  const named = Object.fromEntries(Object.entries(productSections(products, ['month'])).map(([place, list]) => [place, list.map(({ id }) => id)]));
  expect(named).toEqual({ month: ['Month'], inStock: ['Ace', 'Low'], uncounted: ['Never counted'], out: ['Empty'] });
});

describe('the surfactant box', () => {
  test('is on the products whose label says to add one, and Celsius says when', () => {
    const boxed = ['Celsius WG', 'Certainty Turf Herbicide', 'Sedgehammer Halosulfuron-methyl 75%', 'SedgeHammer+', 'Recognition Post Emergent Herbicide', 'Blindside Herbicide', 'Dismiss NXT', 'Artavia 2 SC (Azoxy)'].filter((name) => takesSurfactant({ name }));
    expect(boxed).toEqual(['Celsius WG', 'Certainty Turf Herbicide', 'Sedgehammer Halosulfuron-methyl 75%', 'Recognition Post Emergent Herbicide']);
    expect(boxed.filter((name) => surfactantBoxNote({ name }))).toEqual(['Celsius WG']);
  });

  test('adds the month\'s own surfactant, else the one with the most in stock, never a dye or a soil wetting agent', () => {
    const catalog = [
      stocked('LESCO-Wet Plus Nonionic Wetting Agent', 'adjuvant', '320'), stocked('LESCO Tracker Green Spray Indicator Dye', 'adjuvant', '320'),
      stocked('LESCO 90/10 Nonionic Surfactant', 'adjuvant', '200'), product('Surf-AC 910 Nonionic Surfactant', 'adjuvant'),
    ];
    expect(surfactantOf(catalog, []).name).toBe('LESCO 90/10 Nonionic Surfactant');
    expect(surfactantOf(catalog, ['Surf-AC 910 Nonionic Surfactant']).name).toBe('Surf-AC 910 Nonionic Surfactant');
    expect(surfactantOf(catalog.slice(0, 2), [])).toBeNull();
  });
});

test('products of one tank take the most water any of them calls for; spots, the whole lawn and another tab are their own tanks; a granule has none', () => {
  const row = (category, method, water) => ({ product: { category }, method, plannedCarrierGalPer1000: water });
  const rows = [row('herbicide', 'spot_treatment', 1), row('herbicide', 'spot_treatment', 2), row('herbicide', 'broadcast_spray', 1), row('fungicide', 'spot_treatment', 3), row('insecticide', 'spot_treatment'), row('fertilizer', 'granular_broadcast')];
  expect(inSharedWater(rows).map((item) => item.plannedCarrierGalPer1000)).toEqual([2, 2, 1, 3, 2, undefined]);
});

test('a product that moves to a tank with gallons picked takes those, and a surfactant for the whole lawn holds none', () => {
  const row = (productId, method, sprayedGallons = '', extra = {}) => ({ productId, product: { category: 'herbicide', name: productId }, method, sprayedGallons, gallonsOther: false, ...extra });
  const before = [row('A', 'broadcast_spray', 4, { totalAmount: 4, amountPicked: true, amountEntered: true }), row('B', 'spot_treatment', 2), row('Tank Surfactant', 'broadcast_spray')];
  const after = keepTankGallons(before, [{ ...before[0], method: 'spot_treatment' }, before[1], before[2]]);
  expect(after[0]).toMatchObject({ sprayedGallons: '', totalAmount: '', amountEntered: false });
  expect(after.slice(1)).toEqual(before.slice(1));
});
