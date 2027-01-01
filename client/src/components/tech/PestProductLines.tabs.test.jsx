// @vitest-environment jsdom
// The pest sheet's products on a phone (owner 2026-12-30): tabs of cards, the visit's own first, then what is on the shelf.
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import PestProductLines from './PestProductLines';

const product = (id, name, more = {}) => ({ id, name, category: 'insecticide', formulation: 'SC', inventory_on_hand: 5, service_lines: ['pest'], ...more });
const TAURUS = product('t', 'Taurus SC');
const CROSS = product('c', 'LESCO Crosscheck Plus');
const SURF = product('s', 'LESCO 90/10 Nonionic Surfactant', { category: 'Adjuvant' });
const GEL = product('g', 'Advion Ant Bait Gel', { formulation: 'gel bait' });
const OUT = product('d', 'Demand CS', { inventory_on_hand: 0 });
const spray = (item, amount, more = {}) => ({ productId: item.id, name: item.name, product: item, active: true, dimension: 'liquid', amountUnit: 'fl_oz', totalAmount: amount, plannedGallons: 1, methodInput: 'perimeter_spray', ...more });
const ROWS = [spray(TAURUS, '0.4'), spray(CROSS, '0.63'), spray(SURF, '0.13')];

const request = vi.fn(async () => ({ products: {} }));
const spies = { onRow: vi.fn(), onScale: vi.fn(), onAdd: vi.fn() };
const sheet = (props = {}) => (
  <PestProductLines
    rows={ROWS} dosageCtx={{ visitId: 'v', dosageHints: null }} editingId={null} locked={false} methodOf={() => 'perimeter_spray'} how={() => null} doseOf={() => null}
    browse={{ catalog: [TAURUS, CROSS, SURF, GEL, OUT], request, onAdd: spies.onAdd }} onRow={spies.onRow} onScale={spies.onScale} {...props}
  />
);
const cards = () => [...document.querySelectorAll('.tech-product-card .tech-visit-product-name')].map((el) => el.textContent);
const width = window.innerWidth;
beforeEach(() => { window.innerWidth = 390; });
afterEach(() => { cleanup(); vi.clearAllMocks(); window.innerWidth = width; });

test('each spray on the visit asks its gallons by name, and the surfactant is a box on the Crosscheck card', () => {
  render(sheet());
  expect(cards()).toEqual(['Taurus', 'Crosscheck', 'Demand CS']);
  expect(screen.getByRole('group', { name: 'Gallons sprayed: Taurus' })).toBeTruthy();
  const box = within(screen.getByRole('group', { name: CROSS.name })).getByRole('switch', { name: 'Surfactant' });
  expect(box.getAttribute('aria-checked')).toBe('true');
  expect(screen.getByText('0.13 fl oz')).toBeTruthy();
  fireEvent.click(box);
  expect(spies.onScale).toHaveBeenCalledWith({ s: { active: false, waiting: false } });
});

test('a tap on a product from the shelf adds it; only one that is out has Order', async () => {
  request.mockResolvedValue({ products: { d: { sizeKey: 'x', quantity: 1, cents: 100, order: 'add' } } });
  render(sheet());
  fireEvent.click(screen.getByRole('button', { name: 'Demand CS — not used' }));
  expect(spies.onAdd).toHaveBeenCalledWith(OUT);
  await waitFor(() => expect(screen.getAllByRole('button', { name: /^Add: / })).toHaveLength(1));
  expect(spies.onScale).not.toHaveBeenCalled();
});

test('a tab counts what is picked in it, and a product just added opens its own tab', () => {
  const { rerender } = render(sheet());
  expect(screen.getByRole('tab', { name: 'Spray 2' }).getAttribute('aria-selected')).toBe('true');
  const added = { productId: 'g', name: GEL.name, product: GEL, active: true, added: true, dimension: 'weight', amountUnit: 'g', totalAmount: '' };
  rerender(sheet({ rows: [...ROWS, added], editingId: 'g' }));
  expect(screen.getByRole('tab', { name: 'Bait 1' }).getAttribute('aria-selected')).toBe('true');
  expect(cards()).toEqual(['Advion Ant Bait Gel']);
  fireEvent.click(screen.getByRole('tab', { name: /^Spray/ }));
  expect(cards()).toContain('Taurus');
});

test('a spray shows its amount; Other opens the surfactant\'s in its tank', () => {
  render(sheet({ rows: [ROWS[0], { ...ROWS[1], gallonsOther: true }, ROWS[2]] }));
  expect(within(screen.getByRole('group', { name: CROSS.name })).getAllByLabelText('How much?')).toHaveLength(2);
  expect(within(screen.getByRole('group', { name: TAURUS.name })).getAllByLabelText('How much?')).toHaveLength(1);
});

test('on a computer the visit’s products stay a list, with no tabs', () => {
  window.innerWidth = 1440;
  render(sheet());
  expect(screen.queryByRole('tab')).toBeNull();
  expect(screen.getByRole('group', { name: SURF.name })).toBeTruthy();
});

test('Usual strength is on until the technician turns it off', () => {
  render(sheet());
  const switches = screen.getAllByRole('switch', { name: /^Usual strength/ });
  expect(switches.length).toBeGreaterThan(0);
  for (const each of switches) expect(each.getAttribute('aria-checked')).toBe('true');
});

test('two products in one tank: each amount goes by its product, under them one Usual strength, off, and a missing amount is asked for', () => {
  const mixed = (productId, name, extra) => ({ ...ROWS[0], productId, name, product: { name }, sharedTank: true, tapGallons: true, mixRate: '1', plannedGallons: null, sprayedGallons: '', totalAmount: '', methodInput: 'spot_treatment', ...extra });
  render(sheet({ rows: [mixed('m1', 'Antapex', { ownMix: true, totalAmount: '4' }), mixed('m2', 'Gentrol IGR', { ownMix: true })] }));
  expect(screen.getByLabelText('Antapex', { selector: 'input' }).value).toBe('4');
  expect(screen.getByLabelText('Gentrol', { selector: 'input' }).value).toBe('');
  expect(screen.getAllByRole('switch', { name: /^Usual strength/ })).toHaveLength(1);
  expect(screen.getByRole('switch', { name: /^Usual strength/ }).getAttribute('aria-checked')).toBe('false');
  expect(within(screen.getByRole('group', { name: 'Gentrol IGR' })).getByText('How much?')).toBeTruthy();
  expect(screen.queryByText('Same tank')).toBeNull();
});

test('a different mix over the label says so, and one at the label does not', () => {
  const antapex = { ...ROWS[0], productId: 'm1', name: 'Atticus Antapex WSG', product: { name: 'Atticus Antapex WSG', default_rate: '10-30', default_unit: 'g/gal' }, dimension: 'weight', amountUnit: 'g', mixRate: '10', plannedGallons: null, sprayedGallons: 2, methodInput: 'spot_treatment', ownMix: true };
  const { rerender } = render(sheet({ rows: [{ ...antapex, totalAmount: '70' }] }));
  expect(screen.getByText(/> label max 30/)).toBeTruthy();
  rerender(sheet({ rows: [{ ...antapex, totalAmount: '60' }] }));
  expect(screen.queryByText(/label max/)).toBeNull();
});
