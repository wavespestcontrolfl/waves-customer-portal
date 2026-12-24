// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';
import { adminFetch } from '../../utils/admin-fetch';
import AdminCommandHeader from '../../components/admin/AdminCommandHeader';
import TruckPage from './TruckPage';

vi.mock('../../utils/admin-fetch', async (original) => ({ ...(await original()), adminFetch: vi.fn() }));

const order = { photoUrl: null, orderSize: { key: 'k', label: '10 oz bottle', unit: 'oz', amountPerUnit: 10 }, onList: null, request: null };
const stock = [{ productId: 'p1', name: 'Product A', status: 'hold', share: 0, note: 'Out of stock', order }];
const products = [{ productId: 'p1', name: 'Product A', need: 0.6, unit: 'oz' }];
const visit = (id, technicianId, technicianName) => ({ id, technicianId, technicianName, status: 'confirmed', serviceType: 'Lawn care', windowStart: '08:00:00', city: 'Venice', customerId: `c${id}`, customerName: 'Sample Customer', customerPhone: '+12025550100' });
const truck = (technicianId, name) => ({ id: name, name, technicianId, technicianName: null, toolsListed: true, missingTools: [] });

let answers;
const hubHeader = (own) => <AdminCommandHeader title="Schedule" {...own} />;
function mount(role, path = '/admin/dispatch?tab=truck') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route element={<Outlet context={{ user: { id: 'u', role } }} />}><Route path="/admin/dispatch" element={<TruckPage renderHubHeader={hubHeader} />} /></Route></Routes>
    </MemoryRouter>,
  );
}

describe('TruckPage', () => {
  beforeEach(() => {
    window.innerWidth = 390;
    answers = {
      [`/admin/schedule?date=${etDateString()}`]: { services: [visit('1', 't1', 'Sam'), visit('2', 't2', 'Alex')] },
      '/tech/truck-day': { date: etDateString(), trucks: [truck('t1', 'Truck A'), truck('t2', 'Truck B')], gas: { t1: { percent: 22, readAt: new Date().toISOString() } }, missingGateCodes: ['1'] },
      '/admin/staff-chat/threads': { enabled: true, threads: [{ technicianId: 't1' }] },
      '/admin/inventory/order-cart': { readAt: 'a', lines: [] },
      '/admin/inventory/order-cart/low': { readAt: 'a', low: [] },
      '/admin/inventory/tech-cart': { readAt: 'a', lines: [] },
    };
    adminFetch.mockImplementation(async (path) => { if (answers[path]) return answers[path]; throw new Error(`Unexpected ${path}`); });
    vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => ({
      enabled: true,
      visits: new URL(url, 'http://x').searchParams.get('serviceIds').split(',').map((id) => ({ serviceId: id, checkedAt: 'now', ordersReadAt: 'a', issues: [], products, stock: id === '1' ? stock : [] })),
    }) })));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('the office lists every truck and opens one, with Message and Text only opening a conversation', async () => {
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: /Sam, Truck A.*Short 2 things.*22%/ }));
    expect(screen.queryByText(/Alex/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Message Sam' }).getAttribute('href')).toBe('/admin/communications#tab=sms&staff=t1');
    expect(screen.getByRole('link', { name: 'Text Sample Customer' }).getAttribute('href')).toContain('action=sms');
    expect(screen.getByRole('button', { name: 'Add Product A' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Stops' }));
    const stop = within(screen.getByTestId('truck-stop-1'));
    expect(stop.getByText('Product A (0.6 oz)')).toBeTruthy();
    expect(stop.getByRole('button', { name: 'Add Product A' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('button', { name: /Alex, Truck B.*Ready/ })).toBeTruthy();
    expect(adminFetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it('a corrected phone number reaches Text on the next refresh, without starting the checks over', async () => {
    mount('admin', '/admin/dispatch?tab=truck&tech=t1');
    const text = await screen.findByRole('link', { name: 'Text Sample Customer' });
    expect(decodeURIComponent(text.getAttribute('href'))).toContain('2025550100');
    await screen.findByRole('button', { name: 'Add Product A' });
    const checks = fetch.mock.calls.length;
    const day = `/admin/schedule?date=${etDateString()}`;
    answers[day] = { services: answers[day].services.map((row) => ({ ...row, customerPhone: '+12025550199' })) };
    window.dispatchEvent(new Event('online')); // refreshes the page only; focus also re-reads the checks
    await waitFor(() => expect(decodeURIComponent(screen.getByRole('link', { name: 'Text Sample Customer' }).getAttribute('href'))).toContain('2025550199'));
    expect(fetch.mock.calls.length).toBe(checks);
  });

  it('a technician sees their own truck: Ask, no list of trucks, no office reads', async () => {
    answers[`/admin/schedule?date=${etDateString()}`].services.pop();
    answers['/tech/truck-day'].trucks.pop();
    mount('technician');
    expect(await screen.findByRole('button', { name: 'Ask Product A' })).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Trucks' })).toBeNull();
    expect(screen.queryByRole('link', { name: /Text|Message/ })).toBeNull();
    expect(adminFetch.mock.calls.map(([path]) => path).sort()).toEqual(['/admin/inventory/tech-cart', `/admin/schedule?date=${etDateString()}`, '/tech/truck-day']);
  });

  it('one truck out is open already, on the next day with visits, with what to buy under its load', async () => {
    const date = '2099-01-02';
    answers = { ...answers, [`/admin/schedule?date=${date}`]: { services: [visit('1', 't1', 'Sam')] }, '/tech/truck-day': { date, trucks: [], gas: {}, missingGateCodes: [] } };
    answers['/admin/inventory/order-cart/low'].low = [{ productId: 'p9', name: 'Lawn bag', note: 'Out of stock', forVisits: false, count: 1, order }];
    mount('admin');
    expect(await screen.findByText('Friday, Jan 2')).toBeTruthy();
    const load = await screen.findByRole('button', { name: 'Add Product A' });
    const low = await screen.findByRole('region', { name: 'Running low' });
    expect(load.compareDocumentPosition(low) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Needed for visits' })).toBeNull();
  });

  it.each([
    [1, 'is not offered again below its own Add', 1],
    [3, 'is offered again when more containers are needed', 2],
  ])('a loaded product to buy %i of %s', async (count, _name, adds) => {
    answers[`/admin/schedule?date=${etDateString()}`].services.pop();
    answers['/tech/truck-day'].trucks.pop();
    answers['/admin/inventory/order-cart/low'].low = [{ productId: 'p1', name: 'Product A', note: 'Out of stock, booked visits need 0.6 oz', forVisits: true, count, order }];
    mount('admin');
    await screen.findByText(count === 1 ? 'Nothing else to buy.' : /Buy 3/);
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Add Product A' })).toHaveLength(adds));
    expect(screen.queryByText('Nothing to buy.')).toBeNull();
  });

  it('leaves out what has no reading, and says so when nothing loads', async () => {
    answers['/tech/truck-day'] = { date: etDateString(), trucks: [], gas: {}, missingGateCodes: [] };
    const page = mount('admin', '/admin/dispatch?tab=truck&tech=t2');
    expect(await screen.findByText('Product A (0.6 oz)')).toBeTruthy();
    expect(screen.queryByText('Gas')).toBeNull();
    expect(screen.queryByText('Ready', { selector: 'span' })).toBeNull();
    page.unmount();
    delete answers['/tech/truck-day'];
    mount('technician');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy());
  });
});
