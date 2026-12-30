import { describe, expect, test } from 'vitest';
import { PRODUCT_TABS, inSharedWater, keepTankGallons, productSections, productsForTab, stockState, surfactantBoxNote, surfactantOf, tabOf, takesSurfactant, tankKeyOf, weedGroupOf, withTankArea } from './lawn-product-tabs';

const product = (id, category, extra = {}) => ({ id, name: id, category, service_lines: ['lawn'], ...extra });
const stocked = (id, category, onHand, extra = {}) => product(id, category, { inventory_on_hand: onHand, ...extra });

test('a product is in the section of what it does, and the sections are A to Z', () => {
  const tabs = [['herbicide', 'Herbicide'], ['Pre-Emergent', 'Herbicide'], ['fungicide', 'Fungicide'], ['insecticide', 'Insecticide'], ['fertilizer', 'Fertilizer'], ['pgr', 'Fertilizer']];
  for (const [category, tab] of tabs) expect(tabOf({ category })).toBe(tab);
  expect(PRODUCT_TABS).toEqual([...PRODUCT_TABS].sort());
});

test('the owner\'s own moves: what is not a feed or a weed killer has its own section', () => {
  const inSection = {
    Micros: [['LESCO Nutra-TECH T&O Micronutrient Package'], ['LESCO Chelated AM + Micros Turf & Ornamental Liquid Micronutrient', 'micronutrient fertilizer'], ['LESCO Chelated Iron Plus'], ['LESCO Spar-TECH Micro Mix'], ['LESCO Green Flo 6-0-0 10% Ca']],
    Soil: [['Bloom City Clean Kelp'], ['Blue Planet Nutrients Liquid Seaweed .3-.2-1'], ['LESCO CarbonPro-L w/ MobilEX Biostimulant Liquid Soil Amendment', 'soil_amendment'], ['The Andersons Humic DG', 'soil_amendment'], ['Hydretain Liquid', 'soil moisture management aid'], ['LESCO-Wet Plus Nonionic Wetting Agent', 'adjuvant']],
    Dyes: [['Endurant PR Turf Colorant', 'adjuvant'], ['LESCO Tracker Green Spray Indicator Dye', 'adjuvant'], ['BRANDT Indicate 5', 'adjuvant']],
    Fertilizer: [['LESCO 20-0-0 60% CRN Plus Micros Turfgrass Liquid Fertilizer'], ['LESCO Green Flo Phyte Plus 0-0-26 + Micros Liquid Fertilizer'], ['LESCO Spar-TECH 13-0-0']],
  };
  for (const [section, products] of Object.entries(inSection)) for (const [name, category = 'fertilizer'] of products) expect([name, tabOf({ name, category })]).toEqual([name, section]);
});

test('a weed killer is under the kind of weed it is rated for first, and one that kills the lawn is never beside the others', () => {
  const group = (name, target_pests, subcategory) => weedGroupOf({ name, target_pests, subcategory });
  expect(group('Celsius WG', ['Dollarweed', 'Doveweed'])).toBe('Broadleaf');
  expect(group('Atrazine 4L', ['Annual bluegrass (Poa annua)', 'Dollarweed'])).toBe('Broadleaf');
  expect(group('Certainty Turf Herbicide', ['Purple nutsedge'])).toBe('Sedge');
  expect(group('Atticus Sertay', null, 'Post-emergent sedge / broadleaf (Certainty generic)')).toBe('Sedge');
  expect(group('Prodiamine 65 WDG', ['Crabgrass (pre-emergent)'])).toBe('Pre-emergent');
  expect(group('LESCO Stonewall 0.43% 15-0-15', [])).toBe('Pre-emergent');
  expect(group('Fusilade II Post Emergent Liquid Herbicide', ['Torpedograss', 'Crabgrass'])).toBe('Grass');
  expect(group('Roundup QuikPRO Dry', ['Crabgrass', 'Nutsedge', 'Spurge'])).toBe('Non-selective');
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

  test('every lawn product A to Z, the month\'s, what is out and what nobody has counted too', () => {
    expect(names()).toEqual(['Ace in stock', 'Empty', 'Low', 'Month first', 'Month second', 'Never counted', 'Zed in stock']);
  });

  test('a palm feed nobody has counted is not offered on a lawn, until it is on the visit', () => {
    const catalog = [product('LESCO 8-0-12 Palm Fertilizer', 'fertilizer'), stocked('LESCO 8-2-12 Palm Fertilizer', 'fertilizer', '40')];
    const shown = (onIds) => productsForTab('Fertilizer', { catalog, monthIds: [], onIds }).map(({ id }) => id);
    expect(shown([])).toEqual(['LESCO 8-2-12 Palm Fertilizer']);
    expect(shown(['LESCO 8-0-12 Palm Fertilizer'])).toHaveLength(2);
  });
});

test('a soil wetting agent and a dye have their own cards; a surfactant has none until it is on a visit where no box shows it', () => {
  const catalog = [stocked('Dispatch Sprayable Wetting Agent', 'adjuvant', '9'), stocked('LESCO-Wet Plus Nonionic Wetting Agent', 'adjuvant', '9'), stocked('LESCO Tracker Green Spray Indicator Dye', 'adjuvant', '9'), stocked('LESCO 90/10 Nonionic Surfactant', 'adjuvant', '9')];
  const names = (tab, monthIds = [], onIds = []) => productsForTab(tab, { catalog, monthIds, onIds }).map(({ id }) => id);
  expect(names('Soil')).toEqual(['Dispatch Sprayable Wetting Agent', 'LESCO-Wet Plus Nonionic Wetting Agent']);
  expect(names('Dyes')).toEqual(['LESCO Tracker Green Spray Indicator Dye']);
  expect(names('Herbicide', ['LESCO 90/10 Nonionic Surfactant'])).toEqual([]);
  expect(names('Herbicide', [], ['LESCO 90/10 Nonionic Surfactant'])).toEqual(['LESCO 90/10 Nonionic Surfactant']);
});

test('a section\'s headings: the month\'s own whatever is left of it, then what is in stock, and what is not apart', () => {
  const products = [stocked('Month', 'fungicide', '0'), stocked('Ace', 'fungicide', '9'), stocked('Low', 'fungicide', '1', { low_stock_threshold: '2' }), stocked('Empty', 'fungicide', '0'), product('Never counted', 'fungicide')];
  const named = (tab, list, month) => { const { lists, out } = productSections(tab, list, month); return [...lists, ['out', out]].map(([heading, under]) => [heading, under.map(({ id }) => id)]); };
  expect(named('Fungicide', products, ['month'])).toEqual([['This month', ['Month']], ['In stock', ['Ace', 'Low']], ['out', ['Empty', 'Never counted']]]);
  const weeds = [stocked('SedgeHammer', 'herbicide', '9', { target_pests: ['Purple nutsedge'] }), stocked('Celsius', 'herbicide', '9', { target_pests: ['Dollarweed'] })];
  expect(named('Herbicide', weeds, [])).toEqual([['Broadleaf', ['Celsius']], ['Sedge', ['SedgeHammer']], ['out', []]]);
});

test('a feed, a micronutrient and a soil product share a tank, and a dye goes in with the weed killers', () => {
  const key = (name, category) => tankKeyOf({ product: { name, category }, method: 'broadcast_spray' });
  expect(new Set([key('LESCO 20-0-0', 'fertilizer'), key('LESCO Chelated Iron Plus', 'fertilizer'), key('Hydretain Liquid', 'soil moisture management aid')]).size).toBe(1);
  expect(key('LESCO Tracker Green Spray Indicator Dye', 'adjuvant')).toBe(key('Celsius WG', 'herbicide'));
});

test('square feet typed for a tank stay when the product they were typed on leaves it', () => {
  const row = (productId, category, extra = {}) => ({ productId, product: { category }, method: 'broadcast_spray', ...extra });
  const before = [row('A', 'herbicide', { treatedSqft: '1500' }), row('B', 'herbicide'), row('E', 'fungicide')];
  const kept = (after) => keepTankGallons(before, after).map(({ productId, treatedSqft }) => [productId, treatedSqft]);
  expect(kept(before.slice(1))).toEqual([['B', '1500'], ['E', undefined]]);
  expect(kept([{ ...before[0], treatedSqft: '' }, ...before.slice(1)])).toEqual([['A', ''], ['B', undefined], ['E', undefined]]);
  expect(kept([before[1], { ...before[2], treatedSqft: '900' }])).toEqual([['B', '1500'], ['E', '900']]);
});

test('square feet typed for a tank are every product\'s in it, one added later too; gallons picked or an amount entered stand', () => {
  const row = (productId, category, extra = {}) => ({ productId, product: { category }, method: 'broadcast_spray', ...extra });
  const rows = withTankArea([row('A', 'herbicide', { treatedSqft: '1500' }), row('B', 'herbicide'), row('C', 'herbicide', { sprayedGallons: 2 }), row('D', 'herbicide', { amountEntered: true }), row('E', 'fungicide')]);
  expect(rows.map(({ treatedSqft }) => treatedSqft)).toEqual(['1500', '1500', undefined, undefined, undefined]);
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
