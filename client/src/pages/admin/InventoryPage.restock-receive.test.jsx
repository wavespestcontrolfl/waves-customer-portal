// @vitest-environment jsdom
// Admin audit 12-19: a cleared amount was sent as "nothing typed", and the server
// then received the whole order. An action also re-read the queue it started on,
// not the one on screen.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const REQUEST = {
  id: '20000000-0000-4000-8000-000000000002', productId: '10000000-0000-4000-8000-000000000002',
  productName: 'Synthetic herbicide', status: 'ordered', priority: 'normal',
  requestedQuantity: 4, unit: 'gal', inventoryUnit: 'gal', order: null,
};
const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
let act;
const calls = (part) => fetch.mock.calls.filter(([url]) => String(url).includes(part));
const sent = () => calls('/action').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  act = () => reply({ success: true });
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url);
    if (path.includes('/action')) return Promise.resolve(act());
    if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [REQUEST] }));
    return Promise.resolve(reply({}));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function Host() {
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>;
}
async function open() {
  render(<MemoryRouter initialEntries={['/admin/inventory?tab=restock']}><Routes>
    <Route element={<Host />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>);
  return screen.findByRole('button', { name: 'Receive' });
}
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it('an untouched form sends no amount, so the server receives what was ordered', async () => {
  fireEvent.click(await open());
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toEqual({ action: 'receive' });
});

it('a typed amount is the amount received', async () => {
  const receive = await open();
  type('Amount received', '2.5');
  fireEvent.click(receive);
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toEqual({ action: 'receive', quantity: '2.5' });
});

it.each([['Amount received', ''], ['Amount received', '0'], ['Unit received', '']])(
  'a cleared or zero box never receives the whole order (%s "%s")', async (label, value) => {
    const receive = await open();
    type(label, value);
    fireEvent.click(receive);
    expect(await screen.findByText('Enter the amount and unit received')).toBeInTheDocument();
    expect(sent()).toHaveLength(0);
  },
);

it('a cleared amount does not stop a request from being cancelled', async () => {
  await open();
  type('Amount received', '');
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0].action).toBe('cancel');
});

it('after an action the queue on screen is the one that is read again', async () => {
  let finish;
  act = () => new Promise((resolve) => { finish = () => resolve(reply({ success: true })); });
  fireEvent.click(await open());
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'received' } });
  await waitFor(() => expect(calls('status=received')).toHaveLength(1));
  const before = calls('status=active').length;
  finish();
  await waitFor(() => expect(calls('status=received')).toHaveLength(2));
  expect(calls('status=active')).toHaveLength(before);
});

it('a refused receive keeps what was typed and says why', async () => {
  act = () => reply({ error: 'Receive it in gal' }, 409);
  const receive = await open();
  type('Amount received', '2');
  fireEvent.click(receive);
  expect(await screen.findByText('Failed: Receive it in gal')).toBeInTheDocument();
  expect(screen.getByLabelText('Amount received')).toHaveValue(2);
});
