// @vitest-environment jsdom
// Admin audit 12-19: a cleared amount was sent as "nothing typed", and the server
// then received the whole order. An action also re-read the queue it started on,
// not the one on screen.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
let usual;
let request;
const calls = (part) => fetch.mock.calls.filter(([url]) => String(url).includes(part));
const sent = () => calls('/action').map(([, init]) => JSON.parse(init.body));

beforeEach(() => {
  act = () => reply({ success: true });
  usual = null;
  request = REQUEST;
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url);
    if (path.includes('/action')) return Promise.resolve(act());
    if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [request], usual }));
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
  // The rare actions open with a tap on the line.
  fireEvent.click(await screen.findByRole('button', { name: /^Synthetic herbicide/ }));
  return screen.findByRole('button', { name: 'Receive' });
}
const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

it('an untouched form sends no amount, so the server receives what was ordered', async () => {
  fireEvent.click(await open());
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toEqual({ action: 'receive' });
});

it('a typed amount is the amount received, and the boxes are locked while it is sent', async () => {
  const receive = await open();
  type('Amount received', '2.5');
  fireEvent.click(receive);
  // A finished action clears the boxes, so nothing can be typed while it is sent.
  for (const box of ['Amount received', 'Unit received']) expect(screen.getByLabelText(box)).toBeDisabled();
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

it.each([
  ['Not buying', 'Take Synthetic herbicide off the list? It cannot be reopened.', 'Not buying', 'cancel'],
  ['Close, already counted', 'Close the restock request for Synthetic herbicide as received? Stock does not change.', 'Close request', 'close_counted'],
])('"%s" asks first, then ends the request once, with a cleared amount too', async (button, question, yes, action) => {
  await open();
  type('Amount received', '');
  fireEvent.click(screen.getByRole('button', { name: button }));
  const first = screen.getByRole('dialog');
  expect(within(first).getByText(question)).toBeInTheDocument();
  fireEvent.click(within(first).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(sent()).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: button }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: yes }));
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0].action).toBe(action);
});

it('the received unit is picked from the units the server can count in', async () => {
  const receive = await open();
  type('Unit received', 'lb');
  fireEvent.click(receive);
  await waitFor(() => expect(sent()).toHaveLength(1));
  expect(sent()[0]).toEqual({ action: 'receive', unit: 'lb' });
});

it('after an action the queue on screen is the one that is read again', async () => {
  let finish;
  act = () => new Promise((resolve) => { finish = () => resolve(reply({ success: true })); });
  fireEvent.click(await open());
  fireEvent.click(screen.getByRole('button', { name: 'All' }));
  await waitFor(() => expect(calls('status=all')).toHaveLength(1));
  const before = calls('status=active').length;
  finish();
  await waitFor(() => expect(calls('status=all')).toHaveLength(2));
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

it('a received delivery refreshes the stock beside the usual products', async () => {
  const product = (left, low) => ({ id: REQUEST.productId, name: 'Synthetic spray', inventoryOnHand: left, inventoryUnit: 'gal', low,
    orderSize: { key: 'unit:gal', label: 'gal' }, onList: null });
  usual = [product(0.5, true)];
  act = () => { usual = [product(4.5, false)]; return reply({ success: true }); };
  const receive = await open();
  expect(screen.getByText('Low: 0.5 gal left')).toBeInTheDocument();
  fireEvent.click(receive);
  expect(await screen.findByText('4.5 gal left')).toBeInTheDocument();
});

it('a request shows its days as days: the server sends timestamps, and a late evening is still that day', async () => {
  request = { ...REQUEST, amountText: '1 \u00d7 4 gal', createdByName: 'Sam Fixture', neededBy: '2026-12-22T00:00:00.000Z', createdAt: '2026-12-19T01:30:00.000Z' };
  await open();
  expect(screen.getByText('1 \u00d7 4 gal \u00b7 Sam \u00b7 Dec 18')).toBeInTheDocument();
  expect(screen.getByText('Needed Dec 22')).toBeInTheDocument();
});

it('a request for a visit shows the visit day, not the day before', async () => {
  request = { ...REQUEST, scheduledDate: '2026-12-23T00:00:00.000Z', serviceType: 'Lawn care', createdAt: '2026-12-18T15:00:00.000Z' };
  await open();
  expect(screen.getByText('Lawn care, Dec 23')).toBeInTheDocument();
});
