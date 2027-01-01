// @vitest-environment jsdom
// The Products card on a finished visit, and its sheet on a pest visit: one save, what it sends, and what a refusal leaves.
import React from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import LateProducts from './LateProducts';

const { adminFetch } = vi.hoisted(() => ({ adminFetch: vi.fn() }));
vi.mock('../../utils/admin-fetch', async (load) => ({ ...(await load()), adminFetch }));
vi.mock('../ProductPhoto', async (load) => ({ ...(await load()), BesideProductPhoto: ({ children }) => children }));

const CATALOG = [
  { id: 'taurus', name: 'Navigator SC', category: 'insecticide', active_ingredient: 'fipronil', default_rate: '0.2-0.8', default_unit: 'fl_oz/gal', inventory_unit: 'fl_oz', inventory_on_hand: '120' },
  { id: 'crosscheck', name: 'LESCO Crosscheck Plus', category: 'insecticide', active_ingredient: 'bifenthrin', inventory_unit: 'fl_oz', inventory_on_hand: 96 },
  { id: 'lesco', name: 'LESCO 90/10 Nonionic Surfactant', category: 'adjuvant' },
];
const VISIT = { id: 'v1', status: 'completed', serviceType: 'Quarterly Pest Control', scheduledDate: '2026-12-21' };
const VIEW = { eligible: true, line: 'pest', serviceId: 'v1', customerName: 'Pat Jones', serviceType: VISIT.serviceType, visitDate: '2026-12-21', version: 'one', products: [] };
const LINE = { id: 'l1', productId: 'crosscheck', name: 'LESCO Crosscheck Plus', category: 'insecticide', totalAmount: 1.25, amountUnit: 'fl_oz', rate: 0.625, rateUnit: 'fl_oz/gal', applicationMethod: 'spot_treatment', targets: [] };

let view;
let put;
const puts = () => adminFetch.mock.calls.filter(([, options]) => options?.method === 'PUT').map(([, options]) => JSON.parse(options.body));
beforeEach(() => {
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
  view = VIEW;
  put = async () => ({ ...VIEW, version: 'two', products: [LINE] });
  adminFetch.mockReset().mockImplementation(async (path, options) => {
    if (options?.method === 'PUT') return put();
    if (path.endsWith('/late-products')) return view;
    if (path.includes('/pest-recap/context')) {
      return {
        ok: true, eligible: true, reportFlow: true, products: CATALOG, commonProducts: [], existingRecord: null, taurusYearly: { count: 0, high: 0, low: 0, eligible: true, eligibleHigh: true, year: 2026 },
        service: { id: 'v1', customerName: 'Pat Jones', customerId: 'c1', serviceType: VISIT.serviceType, serviceKey: 'pest_general_quarterly', status: 'completed', scheduledDate: '2026-12-21' },
      };
    }
    return {};
  });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const open = async (name) => {
  render(<LateProducts service={VISIT} />);
  await waitFor(() => expect(screen.getByRole('button', { name }).disabled).toBe(false));
  fireEvent.click(screen.getByRole('button', { name }));
  const sheet = await screen.findByRole('dialog', { name: 'Products' }, { timeout: 8000 });
  await within(sheet).findByRole('group', { name: 'LESCO Crosscheck Plus' });
  return sheet;
};
const press = (sheet, name) => fireEvent.click(within(sheet).getByRole('button', { name }));

test('no card on a visit still open, one with no products, or one that is not this technician\'s', async () => {
  const { container, rerender } = render(<LateProducts service={{ ...VISIT, status: 'confirmed' }} />);
  expect(adminFetch).not.toHaveBeenCalled();
  view = { eligible: false };
  rerender(<LateProducts service={VISIT} />);
  await waitFor(() => expect(container.innerHTML).toBe(''));
  adminFetch.mockRejectedValue(Object.assign(new Error('no'), { status: 403 }));
  rerender(<LateProducts service={{ ...VISIT, id: 'v2' }} />);
  await waitFor(() => expect(container.innerHTML).toBe(''));
});

test('the usual products are filled in: Save works at once, once, and the card shows what was recorded', async () => {
  const sheet = await open('Product');
  press(sheet, 'Save');
  press(sheet, 'Save');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Products' })).toBeNull());
  expect(puts()).toHaveLength(1);
  expect(puts()[0]).toMatchObject({ version: 'one', removed: [] });
  expect(puts()[0].products.map(({ productId }) => productId)).toEqual(expect.arrayContaining(['taurus', 'crosscheck']));
  // Nobody tapped gallons, so none are recorded, as on Complete service.
  expect(puts()[0].products.some((product) => 'sprayedGallons' in product)).toBe(false);
  expect(screen.getByText('1.25 fl oz')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Edit products' })).toBeTruthy();
});

test('a save that failed keeps the sheet, and trying again carries the same key', async () => {
  const answer = put;
  put = async () => { throw new Error('The products did not save.'); };
  const sheet = await open('Product');
  press(sheet, 'Save');
  await within(sheet).findByText('The products did not save.');
  put = answer;
  press(sheet, 'Save');
  await waitFor(() => expect(puts()).toHaveLength(2));
  expect(puts()[1]).toEqual(puts()[0]);
});

test('the last product can be taken off', async () => {
  view = { ...VIEW, products: [LINE] };
  const sheet = await open('Edit products');
  fireEvent.click(within(within(sheet).getByRole('group', { name: 'LESCO Crosscheck Plus' })).getAllByRole('button')[0]);
  press(sheet, 'Save');
  await waitFor(() => expect(puts()).toHaveLength(1));
  expect(puts()[0]).toMatchObject({ products: [], removed: ['l1'] });
});

test('nothing changed: Save only closes', async () => {
  view = { ...VIEW, products: [LINE] };
  const sheet = await open('Edit products');
  press(sheet, 'Save');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Products' })).toBeNull());
  expect(puts()).toHaveLength(0);
});

test('somebody else saved first: nothing is overwritten, and the sheet starts from what the visit has now', async () => {
  put = async () => { throw Object.assign(new Error('The products on this visit changed.'), { status: 409, details: { current: { ...VIEW, version: 'two', products: [LINE] } } }); };
  const sheet = await open('Product');
  press(sheet, 'Save');
  await within(sheet).findByText('The products on this visit changed.');
  await waitFor(() => expect(within(within(sheet).getByRole('group', { name: 'Navigator SC' })).getAllByRole('button')[0].getAttribute('aria-label')).toBeTruthy());
  put = async () => ({ ...VIEW, version: 'three', products: [LINE] });
  press(sheet, 'Save');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Products' })).toBeNull());
  expect(puts()).toHaveLength(1);
});
