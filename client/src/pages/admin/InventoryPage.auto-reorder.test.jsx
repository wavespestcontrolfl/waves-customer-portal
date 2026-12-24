// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: the auto-reorder boxes had no names on the phone (the amount and the use
// per visit were told apart by their greyed example text only), and a line took two taps to pick.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const PRODUCT = {
  id: 'p1', name: 'Synthetic Station', active: true, inventoryOnHand: 10, inventoryUnit: 'fl_oz',
  vendorPricing: [{ vendorId: 'v2', vendorName: 'Costly Supply', price: 30, isBest: false }, { vendorId: 'v1', vendorName: 'Synthetic Supply', price: 24.25, isBest: true }],
  autoReorderEnabled: false, autoReorderVendorId: null, reorderQuantity: 24, perCompletionUsage: null, perCompletionServiceLines: null,
};
const reply = (data) => ({ ok: true, json: async () => data });
const sent = () => fetch.mock.calls.filter(([, init]) => init?.method === 'PUT').map(([url, init]) => [String(url), JSON.parse(init.body)]);

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    if (path.includes('/inventory/vendors')) return reply({ vendors: [{ id: 'v2', name: 'Costly Supply', active: true }, { id: 'v1', name: 'Synthetic Supply', active: true }] });
    if (path.includes('/movements')) return reply({ movements: [] });
    if (path.includes('/inventory?')) return reply({ products: [PRODUCT], total: 1 });
    return reply({});
  }));
  render(<MemoryRouter initialEntries={['/admin/inventory?tab=products&productId=p1']}><Routes>
    <Route element={<IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>}>
      <Route path="/admin/inventory" element={<InventoryPage />} />
    </Route>
  </Routes></MemoryRouter>);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const settingsReady = async () => {
  await screen.findByText('Auto-reorder');
  await waitFor(() => expect(within(screen.getByLabelText('Vendor')).getByRole('option', { name: 'Synthetic Supply' })).toBeInTheDocument());
};

it('shows the reorder boxes only while reorder is on, starting on the best-price vendor', async () => {
  await settingsReady();
  const save = screen.getByRole('button', { name: 'Save' });
  expect(screen.queryByLabelText('Reorder from')).not.toBeInTheDocument();
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Reorder when low'));
  expect(screen.getByLabelText('Reorder from')).toHaveValue('v1');
  expect(screen.getByLabelText('Reorder amount (fl oz)')).toHaveValue(24);
  // Off again leaves nothing to save: the suggested vendor goes with it.
  fireEvent.click(screen.getByLabelText('Reorder when low'));
  expect(screen.queryByLabelText('Reorder from')).not.toBeInTheDocument();
  expect(save).toBeDisabled();
});

it('asks which visits only once an amount per visit is entered', async () => {
  await settingsReady();
  expect(screen.queryByRole('group', { name: 'Used on' })).not.toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Used per visit (fl oz)'), { target: { value: '1.5' } });
  const usedOn = within(screen.getByRole('group', { name: 'Used on' }));
  expect(usedOn.getByLabelText('All')).toBeChecked();
  fireEvent.click(usedOn.getByLabelText('Lawn'));
  expect(usedOn.getByLabelText('All')).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(sent()).toEqual([[expect.stringMatching(/\/admin\/inventory\/p1$/), { perCompletionUsage: 1.5, perCompletionServiceLines: ['lawn'] }]]));
});

it('one Save sends every changed setting together, then has nothing left to send', async () => {
  await settingsReady();
  fireEvent.click(screen.getByLabelText('Reorder when low'));
  fireEvent.change(screen.getByLabelText('Reorder from'), { target: { value: 'v2' } });
  fireEvent.change(screen.getByLabelText('Reorder amount (fl oz)'), { target: { value: '48' } });
  fireEvent.click(within(screen.getByRole('group', { name: 'Show techs this product for' })).getByLabelText('Pest'));
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(sent()).toEqual([[expect.stringMatching(/\/admin\/inventory\/p1$/), {
    autoReorderEnabled: true, autoReorderVendorId: 'v2', reorderQuantity: 48, serviceLines: ['pest'],
  }]]));
  expect(await screen.findByText('Saved')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled());
});
