// @vitest-environment jsdom
// Fast Complete: any product on the sheet. The Products bar searches the catalog
// (hidden non-applied items excepted), an
// added product records only the amount the tech typed in a unit a truck can
// measure (never mL; tsp goes as fl oz), its own way of going down, and a
// tracked stock at zero holds Complete. The house mix, validation and the
// request contract are pinned in FastCompleteSheet.test.jsx.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { dropProduct, isOnVisit, openLine, pickProduct, productLine, searchProducts, sprayBothTanks, tapGallons } from './productLinesTestKit';
import FastCompleteSheet, { isSendableRateUnit } from './FastCompleteSheet';
import { mergeRowPatch, normalizeRowAmountPatch } from './FastCompleteProductSizing';
import { gallonsPatch, perGallonOf } from '../../lib/spray-gallons';
import { productUnits } from '../../lib/fast-complete-products';
import RATE_UNITS from '../../../../shared/rate-units.json';
import { pickedFeetByStop } from '../../lib/pest-tanks';

beforeEach(() => { vi.spyOn(window, 'scrollTo').mockImplementation(() => {}); });
afterEach(() => {
  cleanup();
  pickedFeetByStop.clear();
  vi.restoreAllMocks();
});

const CATALOG = [
  // The house mix (lib/pest-default-mix.js). Numeric stock arrives as a
  // string, the way the database sends numerics.
  { id: 'taurus', name: 'Taurus SC', category: 'insecticide', active_ingredient: 'fipronil', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', inventory_unit: 'fl_oz', inventory_on_hand: '120.0000' },
  { id: 'crosscheck', name: 'LESCO Crosscheck Plus', category: 'insecticide', active_ingredient: 'bifenthrin', inventory_unit: 'fl_oz', inventory_on_hand: 96 },
  // Retired as the house bifenthrin 2026-11-18; still a valid product (leftover stock) the picker lists.
  { id: 'talak', name: 'Atticus Talak 7.9 F', category: 'insecticide', active_ingredient: 'bifenthrin', inventory_unit: 'fl_oz', inventory_on_hand: 4 },
  { id: 'lesco', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
  // Stock kept in a bare oz says nothing; it is usually recorded in grams.
  { id: 'alpine', name: 'Alpine WSG', category: 'insecticide', active_ingredient: 'dinotefuran', inventory_unit: 'oz', inventory_on_hand: 10 },
  { id: 'delta', name: 'Delta Dust', category: 'insecticide', active_ingredient: 'deltamethrin', inventory_unit: 'lb', inventory_on_hand: 4 },
  { id: 'gentrol', name: 'Gentrol IGR', category: 'igr', active_ingredient: 'hydroprene', inventory_unit: 'fl_oz', inventory_on_hand: 32 },
  { id: 'demand', name: 'Demand CS', category: 'insecticide', active_ingredient: 'lambda-cyhalothrin', inventory_unit: 'fl_oz', inventory_on_hand: '0.0000' },
  // Nothing but a usual bare oz and its form: a liquid.
  { id: 'onslaught', name: 'Onslaught Fastcap', category: 'insecticide', active_ingredient: 'esfenvalerate' },
  // The catalog row (migration 20260816000010): a label band per spot.
  { id: 'advion', name: 'Advion Ant Bait Gel', category: 'bait', active_ingredient: 'indoxacarb', default_rate: '0.1-1', default_unit: 'g/spot', application_method: 'bait_placement' },
  { id: 'tekko', name: 'Tekko Pro', category: 'igr', active_ingredient: 'novaluron', default_rate: '0.5-1', default_unit: 'fl_oz/gal' },
  { id: 'blox', name: 'Contrac Blox', category: 'rodenticide', active_ingredient: 'bromadiolone', inventory_unit: 'each', inventory_on_hand: 50 },
  { id: 'imid2f', name: 'Imidacloprid 2F', category: 'insecticide', active_ingredient: 'imidacloprid' },
  { id: 'qualipro', name: 'Quali-Pro Imidacloprid 2F', category: 'insecticide', active_ingredient: 'imidacloprid' },
  { id: 'bifen', name: 'Bifen XTS', display_name: 'Bifen + Imidacloprid', category: 'insecticide', active_ingredient: 'bifenthrin, imidacloprid' },
  { id: 'temprid', name: 'Temprid FX', category: 'insecticide', active_ingredient: 'imidacloprid, beta-cyfluthrin' },
  // A label rate kept in mL, and a catalog rate unit /complete would refuse.
  { id: 'treeage', name: 'TREE-age G4', category: 'insecticide', active_ingredient: 'emamectin benzoate', default_rate: '2-10', default_unit: 'ml/inch dbh' },
  { id: 'cyzmic', name: 'Cyzmic CS', category: 'insecticide', active_ingredient: 'lambda-cyhalothrin', default_rate: '0.5', default_unit: 'percent_solution' },
  // Not a pest product: behind "Show other products".
  { id: 'celsius', name: 'Celsius WG', category: 'herbicide', active_ingredient: 'thiencarbazone' },
  // Never applied to a property: never listed.
  { id: 'sign', name: 'Yard Sign', category: 'supplies' },
  { id: 'cleaner', name: 'Tank Neutralizer', category: 'cleaner' },
  { id: 'trap', name: 'Snap Trap', category: 'rodent_trap' },
  { id: 'monitor', name: 'Termite Monitor', category: 'termite monitoring' },
];

// A gel bait its name doesn't call one (its formulation does), kept in
// tubes counted "each", at zero.
const VENDETTA = {
  id: 'vendetta', name: 'Vendetta Plus', category: 'bait', formulation: 'gel bait', default_rate: '0.25-0.5',
  default_unit: 'g/spot', application_method: 'bait_placement', inventory_unit: 'each', inventory_on_hand: 0,
};

// Server order: most visits first. The house mix leads it but is always on
// the sheet; an id the catalog no longer has is skipped.
const COMMON = [
  { productId: 'taurus', visits: 120, usualUnit: 'oz', usualAmount: 4 },
  { productId: 'alpine', visits: 74, usualUnit: 'g', usualAmount: 5 },
  { productId: 'delta', visits: 36, usualUnit: 'g', usualAmount: 4 },
  { productId: 'gentrol', visits: 34, usualUnit: 'oz', usualAmount: 1 },
  { productId: 'demand', visits: 25, usualUnit: 'oz', usualAmount: 4 },
  { productId: 'onslaught', visits: 7, usualUnit: 'oz', usualAmount: 2 },
  { productId: 'retired', visits: 3, usualUnit: 'g', usualAmount: 1 },
];

// This home's Taurus count so far this year (room under the yearly label limit, so the house mix keeps Taurus).
const HOUSE_COUNT = { count: 0, high: 0, low: 0, eligible: true, year: 2026 };
const CONTEXT_SERVICE = {
  id: 'svc-1', customerName: 'Pat Jones', customerId: 'cust-1', propertyId: 'prop-1',
  serviceType: 'Pest Control Re-Service', scheduledDate: '2026-09-26', address: { line1: '123 Main St' },
  serviceKey: 'pest_re_service', status: 'confirmed',
};
const SERVICE = { id: 'svc-1', customerName: 'Pat Jones', serviceType: 'Pest Re-Service', address: '123 Main St', timeLabel: '2:00 PM' };

// A regular visit is sized by the home; a re-service opens blank.
const QUARTERLY = { serviceType: 'Quarterly Pest Control', serviceKey: 'pest_general_quarterly' };
const openQuarterly = (request) => openSheet(request, { service: { ...SERVICE, ...QUARTERLY, reportFlow: true } });

// `products` may be a function: each context read then gets its current rows.
function makeRequest({ products = CATALOG, commonProducts = COMMON, stockAdvisory = false, service = CONTEXT_SERVICE } = {}) {
  const calls = [];
  const request = vi.fn(async (path, options) => {
    calls.push({ path, options });
    if (path.split('?')[0].endsWith('/pest-recap/context')) {
      const rows = typeof products === 'function' ? products() : products;
      return { ok: true, eligible: true, ...(service === CONTEXT_SERVICE ? {} : { reportFlow: true }), service, products: rows, commonProducts, existingRecord: null, taurusYearly: HOUSE_COUNT, ...(stockAdvisory ? { stockAdvisory: true } : {}) };
    }
    if (path.endsWith('/tech-rating-allowed')) return { allowed: false };
    if (path.endsWith('/tech-tips')) return { available: false };
    if (path.endsWith('/photos')) return { photos: [] };
    if (path.endsWith('/complete')) return { success: true };
    return {};
  });
  request.calls = calls;
  return request;
}

async function openSheet(request = makeRequest(), props = {}) {
  render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} {...props} />);
  await screen.findByRole('button', { name: /Taurus SC/ });
  sprayBothTanks();
  return request;
}

const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const option = (picker, name) => within(picker).getByRole('button', { name: new RegExp(`^${escapeRe(name)}\\b`) });
const optionNames = (group) => within(group).getAllByRole('button')
  .map((button) => button.querySelector('.tech-product-option-name').textContent);

// Adds a product from the bar and returns its line.
function addProduct(name) {
  pickProduct(name);
  return productLine(name);
}
// `unit`: the one unit its box is in, with no other to pick.
function enterAmount(editor, amount, unit) {
  expect(within(editor).queryByRole('group', { name: 'Unit' })).toBeNull();
  if (unit) expect(within(editor).getByText(unit)).toBeTruthy();
  fireEvent.change(within(editor).getByLabelText('How much?'), { target: { value: String(amount) } });
}
const howChoice = (editor, label) => within(within(editor).getByRole('group', { name: 'How' })).getByRole('button', { name: label });
const visitHowRow = () => screen.getByRole('heading', { name: 'How', level: 3 }).closest('section');

function fillVisit() {
  fireEvent.click(screen.getByRole('button', { name: 'Ants' }));
  fireEvent.click(screen.getByRole('button', { name: 'Outside' }));
}
async function completeBody(request) {
  fireEvent.click(screen.getByRole('button', { name: 'Send and finish' }));
  await waitFor(() => expect(request.calls.some((c) => c.path.endsWith('/complete'))).toBe(true));
  return JSON.parse(request.calls.find((c) => c.path.endsWith('/complete')).options.body);
}
const productIn = (body, id) => body.products.find((p) => p.productId === id);
function expectNoRate(product) {
  expect(product).not.toHaveProperty('rate');
  expect(product).not.toHaveProperty('rateUnit');
}

describe('FastCompleteSheet products bar', () => {
  test('never lists supplies, cleaner, traps or termite monitors, and shows a usual amount in the product\'s own measure', async () => {
    await openSheet();
    expect(screen.queryByRole('button', { name: '+ Other product' })).toBeNull();
    for (const text of ['Yard Sign', 'Tank Neutralizer', 'Snap Trap', 'Termite Monitor']) expect(searchProducts(text)).toBeNull();
    expect(screen.getByText('No products match.')).toBeTruthy();
    // A liquid's bare oz is a fluid ounce.
    expect(option(searchProducts('gentrol'), 'Gentrol IGR').textContent).toContain('IGR · usually 1 fl oz');
    expect(option(searchProducts('alpine'), 'Alpine WSG').textContent).toContain('Insecticide · usually 5 g');
  });

  test('search ranks a name start, then the name, short name, active ingredient and category', async () => {
    await openSheet();
    expect(optionNames(searchProducts('IMIDA'))).toEqual(['Imidacloprid 2F', 'Quali-Pro Imidacloprid 2F', 'Bifen XTS', 'Temprid FX']);
    expect(optionNames(searchProducts('igr'))).toEqual(['Gentrol IGR', 'Tekko Pro']);
    // Not a pest product, still found by name.
    expect(optionNames(searchProducts('celsius'))).toEqual(['Celsius WG']);
  });

  test('a product already on the sheet cannot be added twice', async () => {
    const request = await openSheet();
    const taurus = option(searchProducts('taurus'), 'Taurus SC');
    expect(taurus.disabled).toBe(true);
    expect(taurus.textContent).toContain('Already on the sheet');

    pickProduct('Alpine WSG');
    const alpine = option(searchProducts('alpine'), 'Alpine WSG');
    expect(alpine.disabled).toBe(true);
    expect(alpine.textContent).toContain('Already on the sheet');
    fireEvent.click(alpine);
    enterAmount(productLine('Alpine WSG'), 5);
    fillVisit();
    const body = await completeBody(request);
    expect(body.products.filter((p) => p.productId === 'alpine')).toHaveLength(1);
  });

  test('without stockAdvisory a tracked stock at zero holds: Complete names it until the product comes off', async () => {
    await openSheet();
    const editor = addProduct('Demand CS');
    enterAmount(editor, 4);
    fillVisit();
    const tile = screen.getByRole('button', { name: 'Demand CS — 4 fl oz' });
    // Name and amount are separate lines on the tile; the amount keeps its unit.
    expect(tile.querySelector('.tech-visit-product-name').textContent).toBe('Demand CS');
    expect(tile.querySelector('.tech-visit-product-amount').textContent).toBe('4 fl oz');
    const hold = screen.getByText('Demand CS shows 0 in stock. Update inventory or remove it.');
    // A warning, not a hint: the footer reason reads amber.
    expect(hold.classList.contains('tech-visit-status--warn')).toBe(true);
    const submit = screen.getByRole('button', { name: 'Send and finish' });
    expect(submit.disabled).toBe(true);

    dropProduct('Demand CS');
    expect(isOnVisit('Demand CS')).toBe(false);
    expect(screen.queryByText(/shows 0 in stock/)).toBeNull();
    expect(submit.disabled).toBe(false);
  });

  test('a house-mix stock at zero holds Complete too, and Check stock re-reads it once restocked', async () => {
    let taurusStock = '0.0000';
    const request = makeRequest({ products: () => CATALOG.map((p) => (p.id === 'taurus' ? { ...p, inventory_on_hand: taurusStock } : p)) });
    await openSheet(request);
    fillVisit();
    const submit = screen.getByRole('button', { name: 'Send and finish' });
    expect(screen.getByText('Taurus SC shows 0 in stock. Update inventory or remove it.')).toBeTruthy();
    expect(submit.disabled).toBe(true);

    // The office restocks it: the open sheet holds until the tech checks.
    taurusStock = '64.0000';
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check stock' }));
    await waitFor(() => expect(submit.disabled).toBe(false));
    expect(screen.queryByText(/shows 0 in stock/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check stock' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Taurus SC — ¾ gal · 0.3 fl oz' })).toBeTruthy();
    // Only the sheet's first read asks for the most-used aggregate; the stock
    // re-read (and the recap modal, which shares the endpoint) never does.
    const contextReads = request.calls.map((c) => c.path).filter((p) => p.includes('/pest-recap/context'));
    expect(contextReads).toEqual([
      '/admin/dispatch/svc-1/pest-recap/context?include=common_products',
      '/admin/dispatch/svc-1/pest-recap/context',
    ]);

    const body = await completeBody(request);
    expect(productIn(body, 'taurus')).toMatchObject({ totalAmount: 0.3, amountUnit: 'fl_oz', targets: ['Ants'] });
  });

  // Owner 2026-10-20, "dont block": /complete takes the stock below zero instead.
  test('stockAdvisory: a house-mix stock at zero holds nothing and says nothing', async () => {
    const request = makeRequest({ products: CATALOG.map((p) => (p.id === 'taurus' ? { ...p, inventory_on_hand: '0.0000' } : p)), stockAdvisory: true });
    await openSheet(request);
    fillVisit();
    expect(screen.queryByText(/in stock/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Check stock' })).toBeNull();
    const body = await completeBody(request);
    expect(productIn(body, 'taurus')).toMatchObject({ totalAmount: 0.3, amountUnit: 'fl_oz' });
  });

  test('a stock the amount can\'t be counted against never holds Complete', async () => {
    // The server deducts only an amount it can convert to the stock's unit:
    // a gel weighed in grams against tubes counted "each" is never refused.
    const request = await openSheet(makeRequest({ products: [...CATALOG, VENDETTA] }));
    const editor = addProduct('Vendetta Plus');
    enterAmount(editor, 2);
    fillVisit();
    expect(screen.getByRole('button', { name: 'Vendetta Plus — 2 g' })).toBeTruthy();
    expect(screen.queryByText(/in stock/)).toBeNull();

    const body = await completeBody(request);
    expect(productIn(body, 'vendetta')).toMatchObject({ totalAmount: 2, amountUnit: 'g', applicationMethod: 'bait_placement' });
  });
});

describe('FastCompleteSheet added product amounts', () => {
  test('a liquid is entered, shown and sent in fl oz, with no other unit to pick (owner 2026-12-26)', async () => {
    const request = await openSheet();
    const editor = addProduct('Gentrol IGR');
    // Fresh from the picker, the amount is the next thing to enter.
    expect(document.activeElement).toBe(within(editor).getByLabelText('How much?'));
    expect(within(editor).getByLabelText('How much?').value).toBe('');
    expect(screen.getByRole('button', { name: 'Gentrol IGR — How much?' })).toBeTruthy();
    enterAmount(editor, 0.5, 'fl oz');
    expect(screen.getByRole('button', { name: 'Gentrol IGR — 0.5 fl oz' })).toBeTruthy();

    fillVisit();
    const body = await completeBody(request);
    expect(productIn(body, 'gentrol')).toMatchObject({ totalAmount: 0.5, amountUnit: 'fl_oz', applicationMethod: 'spot_treatment', targets: ['Ants'], applicationArea: 'Outside' });
  });

  test('teaspoons are nowhere on the sheet', async () => {
    await openSheet();
    for (const name of ['Gentrol IGR', 'Onslaught Fastcap', 'Alpine WSG', 'Contrac Blox']) enterAmount(addProduct(name), 0.25);
    expect(document.body.textContent).not.toMatch(/\btsp\b/);
  });

  test('the usual amount reads in the unit the box is in, whatever it was recorded in', async () => {
    await openSheet(makeRequest({
      products: [...CATALOG, VENDETTA],
      commonProducts: [
        { productId: 'tekko', visits: 9, usualUnit: 'fl_oz', usualAmount: 0.25 },
        { productId: 'delta', visits: 8, usualUnit: 'oz', usualAmount: 0.5 },
        { productId: 'advion', visits: 7, usualUnit: 'oz', usualAmount: 2 },
      ],
    }));
    expect(option(searchProducts('tekko'), 'Tekko Pro').textContent).toContain('usually 0.25 fl oz');
    expect(option(searchProducts('delta'), 'Delta Dust').textContent).toContain('usually 14.17 g');
    expect(option(searchProducts('advion'), 'Advion Ant Bait Gel').textContent).toContain('usually 56.7 g');
    enterAmount(addProduct('Delta Dust'), 14, 'g');
    enterAmount(addProduct('Advion Ant Bait Gel'), 5, 'g');
    // A gel its name doesn't call one is weighed too, whatever its stock is counted in.
    enterAmount(addProduct('Vendetta Plus'), 2, 'g');
  });

  test('the unit its stock is kept in settles a product\'s measure before its usual unit', async () => {
    // Gentrol IGR is stocked in fl oz: a usual unit of g never makes it a weight.
    await openSheet(makeRequest({ commonProducts: [{ productId: 'gentrol', visits: 3, usualUnit: 'g', usualAmount: 5 }] }));
    enterAmount(addProduct('Gentrol IGR'), 1, 'fl oz');
  });

  test('the house mix keeps its own units: a usual unit never relabels a house total', async () => {
    // Taurus usually logged in gal: its house 0.3 fl oz must not open as 0.3 gal.
    const request = await openSheet(makeRequest({ commonProducts: [{ productId: 'taurus', visits: 120, usualUnit: 'gal', usualAmount: 1 }] }));
    expect(screen.getByRole('button', { name: 'Taurus SC — ¾ gal · 0.3 fl oz' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'LESCO 90/10 Nonionic Surfactant — 2 gal · 0.13 fl oz' })).toBeTruthy();

    fillVisit();
    const body = await completeBody(request);
    expect(productIn(body, 'taurus')).toMatchObject({ totalAmount: 0.3, amountUnit: 'fl_oz' });
    expect(productIn(body, 'lesco')).toMatchObject({ totalAmount: 0.125, amountUnit: 'fl_oz' });
  });

  test('a dry product is weighed in g, a gel bait goes down as a bait placement, a bait block is counted', async () => {
    const request = await openSheet();
    enterAmount(addProduct('Alpine WSG'), 5, 'g');
    expect(screen.getByRole('button', { name: 'Alpine WSG — 5 g' })).toBeTruthy();

    const gel = addProduct('Advion Ant Bait Gel');
    expect(howChoice(gel, 'Bait placement').getAttribute('aria-pressed')).toBe('true');
    expect(within(gel).queryByText("Same as the visit's How")).toBeNull();
    enterAmount(gel, 2, 'g');
    enterAmount(addProduct('Contrac Blox'), 3, 'blocks');

    fillVisit();
    const body = await completeBody(request);
    expect(productIn(body, 'alpine')).toMatchObject({ totalAmount: 5, amountUnit: 'g', applicationMethod: 'spot_treatment' });
    expect(productIn(body, 'advion')).toMatchObject({ totalAmount: 2, amountUnit: 'g', applicationMethod: 'bait_placement' });
    expect(productIn(body, 'blox')).toMatchObject({ totalAmount: 3, amountUnit: 'each', applicationMethod: 'bait_placement' });
  });

  test('a rate unit /complete would refuse is left off the record', async () => {
    // Neither a catalog oddity (percent_solution) nor a unit that only looks like one of the server's (fl_oz/1000sf is not on its
    // list) is shown or sent: either would make the server refuse the whole visit. A tank's own rate goes instead.
    const products = CATALOG.map((p) => (p.id === 'crosscheck' ? { ...p, default_rate_per_1000: '0.5', default_unit: 'fl_oz/1000sf' } : p));
    const request = await openSheet(makeRequest({ products }));
    enterAmount(addProduct('Cyzmic CS'), 2);
    fillVisit();
    const body = await completeBody(request);
    expect(productIn(body, 'cyzmic')).toMatchObject({ totalAmount: 2, amountUnit: 'fl_oz' });
    expectNoRate(productIn(body, 'cyzmic'));
    expect(productIn(body, 'crosscheck')).toMatchObject({ rate: 0.625, rateUnit: 'fl_oz/gal' });
  });

  test('a product entered by its amount records no rate; the tanks record theirs, at any How', async () => {
    const request = await openSheet();
    enterAmount(addProduct('Gentrol IGR'), 1);
    enterAmount(addProduct('Advion Ant Bait Gel'), 2);
    fireEvent.click(within(visitHowRow()).getByRole('button', { name: 'Perimeter spray' }));
    fillVisit();
    fireEvent.change(screen.getByLabelText('Linear ft sprayed'), { target: { value: '100' } });
    const body = await completeBody(request);
    expectNoRate(productIn(body, 'gentrol'));
    expectNoRate(productIn(body, 'advion'));
    expect(productIn(body, 'taurus')).toMatchObject({ rate: 0.4, rateUnit: 'fl_oz/gal' });
  });

  test('a label rate kept in mL is never shown: the tank keeps its own', async () => {
    const products = CATALOG.map((p) => (p.id === 'taurus' ? { ...p, default_rate: '6-24', default_unit: 'ml/gal' } : p));
    const request = await openSheet(makeRequest({ products }));
    expect(within(productLine('Taurus SC')).getByText('0.4 fl oz per gallon')).toBeTruthy();
    fillVisit();
    expect(productIn(await completeBody(request), 'taurus')).toMatchObject({ totalAmount: 0.3, amountUnit: 'fl_oz', rate: 0.4, rateUnit: 'fl_oz/gal' });
  });

  test('a tap takes an added product off the record, another puts it back with its amount', async () => {
    const request = await openSheet();
    const editor = addProduct('Alpine WSG');
    // A fresh product's reason is a hint, not the amber stock warning.
    const hint = screen.getByText('Enter the amount for Alpine WSG.');
    expect(hint.classList.contains('tech-visit-status--warn')).toBe(false);
    enterAmount(editor, 5);
    dropProduct('Alpine WSG');
    expect(isOnVisit('Alpine WSG')).toBe(false);
    expect(within(editor).queryByLabelText('How much?')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Alpine WSG — not used' }));
    expect(screen.getByRole('button', { name: 'Alpine WSG — 5 g' })).toBeTruthy();
    dropProduct('Alpine WSG');

    fillVisit();
    const body = await completeBody(request);
    expect(body.products.map((p) => p.productId).sort()).toEqual(['crosscheck', 'lesco', 'taurus']);
  });
});

describe('gallons sprayed from the two pest tanks', () => {
  const tank = (name) => within(openLine(name)).getByRole('group', { name: 'Gallons sprayed' });

  test('a regular visit opens on its planned gallons: outlined, never picked in advance', async () => {
    await openQuarterly(makeRequest({ service: { ...CONTEXT_SERVICE, ...QUARTERLY } }));
    for (const name of ['Taurus SC', 'LESCO Crosscheck Plus']) {
      expect(within(tank(name)).queryAllByRole('button', { pressed: true })).toEqual([]);
      expect(tank(name).querySelectorAll('.tech-gallons-planned')).toHaveLength(1);
    }
  });

  test('a re-service opens blank, and only the products tapped are recorded (owner 2026-12-26)', async () => {
    const request = makeRequest();
    render(<FastCompleteSheet service={SERVICE} request={request} onClose={() => {}} />);
    await screen.findByRole('button', { name: 'Taurus SC — How much?' });
    fillVisit();
    expect(screen.getByText('Select at least one product.')).toBeTruthy();
    tapGallons('Taurus SC', '2');
    const body = await completeBody(request);
    expect(body.products.map((p) => p.productId)).toEqual(['taurus']);
    expect(body.products[0]).toMatchObject({ sprayedGallons: 2, totalAmount: 0.8, amountUnit: 'fl_oz', rate: 0.4, rateUnit: 'fl_oz/gal' });
  });

  test('a tap on the product takes it off the record and another puts it back; the surfactant goes with Crosscheck', async () => {
    const request = await openSheet();
    dropProduct('Taurus SC');
    expect(within(productLine('Taurus SC')).queryByRole('group', { name: 'Gallons sprayed' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Taurus SC — not used' }));
    expect(tank('Taurus SC')).toBeTruthy();
    dropProduct('LESCO Crosscheck Plus');
    expect(isOnVisit('LESCO 90/10 Nonionic Surfactant')).toBe(false);
    fillVisit();
    expect((await completeBody(request)).products.map((p) => p.productId)).toEqual(['taurus']);
  });

  test('one tap records the whole tank: Crosscheck and its surfactant, not Taurus', async () => {
    const request = await openSheet();
    tapGallons('LESCO Crosscheck Plus', '4');
    fillVisit();
    const body = await completeBody(request);
    expect(productIn(body, 'crosscheck')).toMatchObject({ sprayedGallons: 4, totalAmount: 2.5, rate: 0.625, rateUnit: 'fl_oz/gal' });
    expect(productIn(body, 'lesco')).toMatchObject({ sprayedGallons: 4, totalAmount: 0.25 });
    expect(productIn(body, 'taurus')).toMatchObject({ sprayedGallons: 0.75, totalAmount: 0.3 });
  });

  test('more Crosscheck than its label allows at this home warns', async () => {
    const base = makeRequest({ service: { ...CONTEXT_SERVICE, ...QUARTERLY } });
    await openQuarterly(vi.fn(async (path, options) => {
      const data = await base(path, options);
      return path.split('?')[0].endsWith('/pest-recap/context') ? { ...data, dosageHints: { linearFtPerimeter: 240 }, propertySizedAutofill: true } : data;
    }));
    expect(screen.queryByText(/Over the label limit/)).toBeNull();
    tapGallons('LESCO Crosscheck Plus', '4');
    expect(screen.getByText('Over the label limit for 240 ft: 1.44 fl oz.')).toBeTruthy();
  });
});

describe('the rest of a regular visit in the same row (owner 2026-12-29)', () => {
  const ANTAPEX = { id: 'antapex', name: 'Atticus Antapex WSG', category: 'insecticide', default_rate: '10-30', default_unit: 'g/gal', inventory_unit: 'g' };
  const GENTROL = { ...CATALOG.find(({ id }) => id === 'gentrol'), default_rate: '1', default_unit: 'fl_oz/gal' };
  const products = [{ id: 'ec3', name: 'Gentrol Complete EC3', category: 'igr' }, GENTROL, ANTAPEX, ...CATALOG.filter(({ id }) => id !== 'gentrol')];
  const visit = async (service = QUARTERLY) => {
    const base = makeRequest({ products, service: { ...CONTEXT_SERVICE, ...service } });
    const request = vi.fn(async (path, options) => ({ ...await base(path, options), ...(path.includes('/pest-recap/context') && { materials: [{ label: 'Glue boards', productIds: ['boards'], step: 1 }] }) }));
    await openSheet(request, { service: { ...SERVICE, ...service, reportFlow: true } });
  };
  const names = () => [...document.querySelectorAll('.tech-pest-lines .tech-visit-product-name')].map((el) => el.textContent);

  test('Taurus, Crosscheck, surfactant, Antapex, Gentrol, then glue boards, with nothing put on the visit untapped', async () => {
    await visit();
    expect(names()).toEqual(['Taurus SC', 'LESCO Crosscheck Plus', 'LESCO 90/10 Nonionic Surfactant', 'Atticus Antapex WSG', 'Gentrol IGR', 'Glue boards']);
    for (const name of ['Atticus Antapex WSG', 'Gentrol IGR', 'Glue boards']) expect(isOnVisit(name)).toBe(false);
    expect(screen.queryByText('Materials used')).toBeNull();
  });

  test('one tap records what an average home takes, 1 g of Antapex or 0.1 fl oz of Gentrol, each on its own', async () => {
    await visit();
    fireEvent.click(screen.getByRole('button', { name: 'Atticus Antapex WSG — not used' }));
    expect(screen.getByRole('button', { name: 'Atticus Antapex WSG — 0.1 gal · 1 g' })).toBeTruthy();
    expect(isOnVisit('Gentrol IGR')).toBe(false);
    dropProduct('Atticus Antapex WSG');
    fireEvent.click(screen.getByRole('button', { name: 'Gentrol IGR — not used' }));
    expect(screen.getByRole('button', { name: 'Gentrol IGR — 0.1 gal · 0.1 fl oz' })).toBeTruthy();
    tapGallons('Gentrol IGR', '⅛');
    expect(screen.getByRole('button', { name: 'Gentrol IGR — ⅛ gal · 0.13 fl oz' })).toBeTruthy();
    expect(isOnVisit('Atticus Antapex WSG')).toBe(false);
  });

  test('a re-service has the glue boards in its row and no Gentrol', async () => {
    await visit({});
    expect(names()).not.toContain('Gentrol IGR');
    expect(names().at(-1)).toBe('Glue boards');
  });
});

describe('gallons sprayed on an added product', () => {
  const gallons = (editor) => within(editor).queryByRole('group', { name: 'Gallons sprayed' });
  const TAURUS_BY_THE_GALLON = { id: 'demand', name: 'Demand CS', category: 'insecticide', formulation: 'CS', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal' };

  test('the gallons work out the amount, show beside it, and both are recorded with the rate', async () => {
    const request = await openSheet(makeRequest({ products: [...CATALOG.filter((p) => p.id !== 'demand'), TAURUS_BY_THE_GALLON] }));
    const editor = addProduct('Demand CS');
    expect(within(editor).getByText('0.2 fl oz per gallon')).toBeTruthy();
    tapGallons('Demand CS', '2');
    expect(screen.getByRole('button', { name: 'Demand CS — 2 gal · 0.4 fl oz' })).toBeTruthy();
    fillVisit();
    expect(productIn(await completeBody(request), 'demand')).toMatchObject({ sprayedGallons: 2, totalAmount: 0.4, amountUnit: 'fl_oz', rate: 0.2, rateUnit: 'fl_oz/gal' });
  });

  test('Other stays open while the gallons are typed', async () => {
    await openSheet(makeRequest({ products: [...CATALOG.filter((p) => p.id !== 'demand'), TAURUS_BY_THE_GALLON] }));
    const editor = addProduct('Demand CS');
    tapGallons('Demand CS', 'Other');
    for (const value of ['1', '12']) fireEvent.change(within(editor).getByLabelText('Gallons sprayed', { selector: 'input' }), { target: { value } });
    expect(within(editor).getByLabelText('Gallons sprayed', { selector: 'input' }).value).toBe('12');
    expect(screen.getByRole('button', { name: 'Demand CS — 12 gal · 2.4 fl oz' })).toBeTruthy();
  });

  test('a rate the technician types is the strength for these gallons and the next ones', () => {
    const picked = { product: TAURUS_BY_THE_GALLON, name: 'Demand CS', ...productUnits(TAURUS_BY_THE_GALLON, { method: 'spot_treatment' }), amountUnit: 'fl_oz' };
    const each = (row) => perGallonOf(row, 'spot_treatment');
    const two = { ...picked, ...gallonsPatch(picked, each(picked), { sprayedGallons: 2 }) };
    expect(two.totalAmount).toBe('0.4');
    const typed = mergeRowPatch(two, normalizeRowAmountPatch(two, { rateInput: '0.8' }, 'spot_treatment'));
    expect(typed).toMatchObject({ rateInput: '0.8', totalAmount: '1.6', sprayedGallons: 2 });
    const three = { ...typed, ...gallonsPatch(typed, each(typed), { sprayedGallons: 3 }) };
    expect(three).toMatchObject({ rateInput: '0.8', totalAmount: '2.4' });
    expect(gallonsPatch(three, each(three), { sprayedGallons: 1 }).totalAmount).toBe('0.8');
  });

  test('the visit card sets the strength, not the bottom of the label; two cards that differ leave it to the technician', async () => {
    const openWith = async (cardStartRate) => {
      const request = makeRequest({ products: [...CATALOG.filter((p) => p.id !== 'demand'), TAURUS_BY_THE_GALLON] });
      await openSheet(vi.fn(async (url, options) => (String(url).includes('/default-products')
        ? { source: 'none', programKey: 'pest', products: [], cardRates: [{ id: 'demand', cardStartRate }] }
        : request(url, options))));
      return addProduct('Demand CS');
    };
    await openWith(0.8);
    tapGallons('Demand CS', '1');
    expect(screen.getByRole('button', { name: 'Demand CS — 1 gal · 0.8 fl oz' })).toBeTruthy();
    cleanup();
    expect(gallons(await openWith(''))).toBeNull();
  });

  test('a product with no rate per gallon asks only how much', async () => {
    await openSheet();
    expect(gallons(addProduct('Advion Ant Bait Gel'))).toBeNull();
  });
});

describe('FastCompleteSheet added product method', () => {
  const waysOf = (editor) => within(within(editor).getByRole('group', { name: 'How' })).getAllByRole('button').map((b) => b.textContent);

  test.each([
    ['Gentrol IGR', ['Spot treatment', 'Perimeter spray']],
    ['Celsius WG', ['Spot treatment', 'Broadcast spray']],
    ['Example 24-0-11', ['Granular']],
    ['Example Green Flo', ['Broadcast spray']],
    ['Advion Ant Bait Gel', ['Bait placement']],
    ['Delta Dust', ['Spot treatment', 'Perimeter spray', 'Bait placement', 'Granular']],
  ])('%s offers only the ways it goes down', async (name, ways) => {
    const products = [...CATALOG,
      { id: 'feed', name: 'Example 24-0-11', category: 'fertilizer', formulation: 'granular' },
      { id: 'flo', name: 'Example Green Flo', category: 'fertilizer', formulation: 'liquid' }];
    await openSheet(makeRequest({ products }));
    expect(waysOf(addProduct(name))).toEqual(ways);
  });

  test('a weed killer never follows a perimeter spray picked for the visit', async () => {
    const request = await openSheet();
    const editor = addProduct('Celsius WG');
    enterAmount(editor, 1);
    fillVisit();
    fireEvent.click(within(visitHowRow()).getByRole('button', { name: 'Perimeter spray' }));
    const body = await completeBody(request);
    expect(productIn(body, 'taurus').applicationMethod).toBe('perimeter_spray');
    expect(productIn(body, 'celsius').applicationMethod).toBe('spot_treatment');
  });

  test('a spray follows the visit\'s How until the tech picks another way, and that way is sent', async () => {
    const request = await openSheet();
    const editor = addProduct('Onslaught Fastcap');
    expect(howChoice(editor, 'Spot treatment').getAttribute('aria-pressed')).toBe('true');
    expect(within(editor).getByText("Same as the visit's How")).toBeTruthy();

    fireEvent.click(howChoice(editor, 'Perimeter spray'));
    expect(howChoice(editor, 'Perimeter spray').getAttribute('aria-pressed')).toBe('true');
    expect(within(editor).queryByText("Same as the visit's How")).toBeNull();
    enterAmount(editor, 2);

    fillVisit();
    const body = await completeBody(request);
    expect(productIn(body, 'onslaught')).toMatchObject({ applicationMethod: 'perimeter_spray', totalAmount: 2, amountUnit: 'fl_oz' });
    expect(productIn(body, 'taurus').applicationMethod).toBe('spot_treatment');
  });

  test('a perimeter spray picked for one product offers its linear feet (optional) while the How row says spot', async () => {
    const request = await openSheet();
    const editor = addProduct('Gentrol IGR');
    enterAmount(editor, 1);
    fillVisit();
    expect(screen.queryByLabelText('Linear ft sprayed')).toBeNull();

    fireEvent.click(howChoice(editor, 'Perimeter spray'));
    expect(within(visitHowRow()).getByRole('button', { name: 'Spot treatment' }).getAttribute('aria-pressed')).toBe('true');
    // Linear feet are optional (owner 2026-10-22): the box shows, an empty one holds nothing.
    expect(screen.queryByText('Enter the linear feet you sprayed.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(false);
    fireEvent.change(screen.getByLabelText('Linear ft sprayed'), { target: { value: '120' } });

    const body = await completeBody(request);
    expect(productIn(body, 'gentrol')).toMatchObject({ applicationMethod: 'perimeter_spray', areaValue: 120, areaUnit: 'linear_ft' });
    expect(productIn(body, 'taurus').applicationMethod).toBe('spot_treatment');
    expect('areaValue' in productIn(body, 'taurus')).toBe(false);
  });

  test('an empty Linear ft box sends a perimeter spray with no length, never 0', async () => {
    const request = await openSheet();
    const editor = addProduct('Gentrol IGR');
    enterAmount(editor, 1);
    fillVisit();
    fireEvent.click(howChoice(editor, 'Perimeter spray'));
    expect(screen.getByLabelText('Linear ft sprayed').value).toBe('');

    const body = await completeBody(request);
    expect(productIn(body, 'gentrol')).toMatchObject({ applicationMethod: 'perimeter_spray', areaValue: null, areaUnit: 'linear_ft' });
  });

  // An empty box is fine, but a typed 0 is a mistake to correct, never sent as no length (Codex #6452).
  test('a typed Linear ft of 0 holds the completion until it is fixed or cleared', async () => {
    await openSheet();
    const editor = addProduct('Gentrol IGR');
    enterAmount(editor, 1);
    fillVisit();
    fireEvent.click(howChoice(editor, 'Perimeter spray'));
    fireEvent.change(screen.getByLabelText('Linear ft sprayed'), { target: { value: '0' } });
    expect(screen.getByText('Enter the linear feet above 0, or leave the box empty.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Linear ft sprayed'), { target: { value: '' } });
    expect(screen.queryByText('Enter the linear feet above 0, or leave the box empty.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Send and finish' }).disabled).toBe(false);
  });

  test('a bait block or granule with no catalog method goes down by its form, not the visit\'s spray', async () => {
    const granule = { id: 'granule', name: 'Talstar XTRA Granular', category: 'insecticide' };
    const request = await openSheet(makeRequest({ products: [...CATALOG, granule] }));
    fireEvent.click(within(visitHowRow()).getByRole('button', { name: 'Perimeter spray' }));
    let editor = addProduct('Contrac Blox');
    expect(howChoice(editor, 'Bait placement').getAttribute('aria-pressed')).toBe('true');
    expect(within(editor).queryByText("Same as the visit's How")).toBeNull();
    enterAmount(editor, 2);
    editor = addProduct('Talstar XTRA Granular');
    expect(howChoice(editor, 'Granular').getAttribute('aria-pressed')).toBe('true');
    enterAmount(editor, 1, 'lb');
    // A dry form that is mixed and sprayed still follows the How row.
    editor = addProduct('Alpine WSG');
    expect(within(editor).getByText("Same as the visit's How")).toBeTruthy();
    enterAmount(editor, 5);
    fillVisit();
    fireEvent.change(screen.getByLabelText('Linear ft sprayed'), { target: { value: '150' } });

    const body = await completeBody(request);
    expect(productIn(body, 'blox')).toMatchObject({ applicationMethod: 'bait_placement', totalAmount: 2, amountUnit: 'each' });
    expect(productIn(body, 'blox')).not.toHaveProperty('areaValue');
    expect(productIn(body, 'granule')).toMatchObject({ applicationMethod: 'granular_broadcast', totalAmount: 1, amountUnit: 'lb' });
    expect(productIn(body, 'alpine')).toMatchObject({ applicationMethod: 'perimeter_spray', areaValue: 150, areaUnit: 'linear_ft' });
  });

  // Onslaught Fastcap at a 240 ft home: 1 fl oz. `hints` adds to the home's own facts, `saveFeet` answers the size saves.
  const openAtHome = (hints = {}, saveFeet = async (feet) => ({ feet })) => {
    const base = makeRequest({ service: { ...CONTEXT_SERVICE, ...QUARTERLY }, products: CATALOG.map((product) => (product.id === 'onslaught' ? { ...product, epa_reg_number: '1021-2574' } : product)) });
    return openQuarterly(vi.fn(async (path, options) => {
      if (path.endsWith('/home-feet')) return saveFeet(JSON.parse(options.body).feet);
      const data = await base(path, options);
      return path.split('?')[0].endsWith('/pest-recap/context') ? { ...data, dosageHints: { linearFtPerimeter: 240, ...hints }, propertySizedAutofill: true } : data;
    }));
  };
  const NO_SIZE = { linearFtPerimeter: null, feetUnknown: true };
  const onslaught = () => within(productLine('Onslaught Fastcap')).getAllByRole('button')[0].textContent;
  const goesDown = (label) => fireEvent.click(howChoice(productLine('Onslaught Fastcap'), label));
  const feetChoice = () => screen.queryByRole('group', { name: 'Feet around the home' });
  const tapFeet = (label) => fireEvent.click(within(feetChoice()).getByRole('button', { name: label }));

  test('an outside spray gets its amount for the home when the tech picks Perimeter spray for it', async () => {
    await openAtHome();
    addProduct('Onslaught Fastcap');
    expect(onslaught()).toContain('How much?');
    goesDown('Perimeter spray');
    expect(onslaught()).toContain('1 fl oz');
    goesDown('Spot treatment');
    expect(onslaught()).toContain('How much?');
    // The home's size is on file, so nothing is asked.
    goesDown('Perimeter spray');
    expect(feetChoice()).toBeNull();
  });

  test('with no size on file the tech picks the feet once: it sizes the spray and is saved for the home', async () => {
    const saved = [];
    await openAtHome(NO_SIZE, async (feet) => { saved.push(feet); return { feet }; });
    addProduct('Onslaught Fastcap');
    goesDown('Perimeter spray');
    expect(onslaught()).toContain('How much?');
    expect(screen.getByText('Linear feet missing')).toBeTruthy();
    tapFeet('240 ft');
    expect(onslaught()).toContain('1 fl oz');
    expect(await screen.findByText('Size saved for this home.')).toBeTruthy();
    expect(screen.queryByText('Linear feet missing')).toBeNull();
    expect(saved).toEqual([240]);
    goesDown('Spot treatment');
    goesDown('Perimeter spray');
    expect(onslaught()).toContain('1 fl oz');
  });

  test('two quick taps on the feet are saved in the order tapped, so the last one stays', async () => {
    const waiting = [];
    await openAtHome(NO_SIZE, (feet) => new Promise((resolve) => { waiting.push({ feet, finish: () => resolve({ feet }) }); }));
    addProduct('Onslaught Fastcap');
    goesDown('Perimeter spray');
    tapFeet('400 ft');
    tapFeet('240 ft');
    await waitFor(() => expect(waiting.map((save) => save.feet)).toEqual([400]));
    waiting[0].finish();
    await waitFor(() => expect(waiting.map((save) => save.feet)).toEqual([400, 240]));
    expect(screen.queryByText('Size saved for this home.')).toBeNull();
    waiting[1].finish();
    expect(await screen.findByText('Size saved for this home.')).toBeTruthy();
  });

  test("a product's own How takes the worked-out amount back", async () => {
    await openAtHome();
    const editor = addProduct('Onslaught Fastcap');
    goesDown('Perimeter spray');
    fireEvent.click(howChoice(editor, 'Spot treatment'));
    expect(onslaught()).toContain('How much?');
    fireEvent.click(howChoice(editor, 'Perimeter spray'));
    expect(onslaught()).toContain('1 fl oz');
  });

  test("an amount from gallons the tech picked stays when the How changes, both ways", async () => {
    await openAtHome();
    const editor = addProduct('Onslaught Fastcap');
    goesDown('Perimeter spray');
    fireEvent.click(within(within(editor).getByRole('group', { name: 'Gallons sprayed' })).getByRole('button', { name: '1' }));
    const picked = onslaught();
    expect(picked).toContain('1 gal · 0.5 fl oz');
    fireEvent.click(howChoice(editor, 'Spot treatment'));
    expect(onslaught()).toBe(picked);
    fireEvent.click(howChoice(editor, 'Perimeter spray'));
    expect(onslaught()).toBe(picked);
  });

  test('a How picked for a product never changes the amount it was given', async () => {
    const request = await openSheet();
    const editor = addProduct('Tekko Pro');
    tapGallons('Tekko Pro', '2');
    fireEvent.click(howChoice(editor, 'Perimeter spray'));
    expect(screen.getByRole('button', { name: 'Tekko Pro — 2 gal · 1 fl oz' })).toBeTruthy();
    fillVisit();
    fireEvent.change(screen.getByLabelText('Linear ft sprayed'), { target: { value: '80' } });
    expect(productIn(await completeBody(request), 'tekko')).toMatchObject({ applicationMethod: 'perimeter_spray', totalAmount: 1, amountUnit: 'fl_oz' });
  });
});

test('nothing on the sheet is in mL', async () => {
  await openSheet();
  enterAmount(addProduct('TREE-age G4'), 2, 'fl oz');
  expect(document.body.textContent).not.toMatch(/\bml\b/i);
  searchProducts('tree');
  expect(document.body.textContent).not.toMatch(/\bml\b/i);
});

describe('FastCompleteSheet catalog formulation and rate units', () => {
  test('a product that is granular only in its catalog formulation is weighed and broadcast, never sprayed', async () => {
    // "granular" is only in the formulation: no method, stock unit or label
    // unit of its own (Codex on #5313: Heritage G, Pillar G Intrinsic).
    const products = [...CATALOG, { id: 'heritage', name: 'Heritage G', category: 'fungicide', formulation: 'granular' }];
    const request = await openSheet(makeRequest({ products }));
    const editor = addProduct('Heritage G');
    expect(howChoice(editor, 'Granular').getAttribute('aria-pressed')).toBe('true');
    enterAmount(editor, 2, 'lb');
    fillVisit();
    // Nothing goes down as a perimeter spray, so no linear feet are asked for.
    expect(screen.queryByLabelText('Linear ft sprayed')).toBeNull();
    const heritage = productIn(await completeBody(request), 'heritage');
    expect(heritage).toMatchObject({ applicationMethod: 'granular_broadcast', totalAmount: 2, amountUnit: 'lb' });
  });

  test("a sprayed dry formulation (soluble granules) is weighed but follows the visit's How", async () => {
    const products = [...CATALOG, { id: 'soluble', name: 'Example 20 Insecticide', category: 'insecticide', formulation: 'soluble granular' }];
    const request = await openSheet(makeRequest({ products }));
    const editor = addProduct('Example 20 Insecticide');
    expect(howChoice(editor, 'Spot treatment').getAttribute('aria-pressed')).toBe('true');
    expect(within(editor).getByText("Same as the visit's How")).toBeTruthy();
    enterAmount(editor, 5, 'g');
    fillVisit();
    const soluble = productIn(await completeBody(request), 'soluble');
    expect(soluble).toMatchObject({ applicationMethod: 'spot_treatment', totalAmount: 5, amountUnit: 'g' });
  });

  test("a rate goes only in a unit on the server's own list, never one of its mL units", () => {
    // shared/rate-units.json is the list /complete checks (inventory-units.js).
    for (const unit of RATE_UNITS) {
      expect(isSendableRateUnit(unit)).toBe(unit.split('/')[0] !== 'ml');
    }
    expect(isSendableRateUnit(' FL_OZ/GAL ')).toBe(true);
    expect(isSendableRateUnit('percent_solution')).toBe(false);
    expect(isSendableRateUnit('tsp')).toBe(false);
  });
});
