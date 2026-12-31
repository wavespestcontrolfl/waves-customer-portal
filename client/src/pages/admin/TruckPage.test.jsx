// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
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
const kit = { truck: { id: 'v1', name: 'Sample truck' }, truckParts: [], kit: [{ id: 'e1', name: 'Moisture meter', asset_tag: null, open_issue: null }] };
const truck = (technicianId, name) => ({ id: name, name, technicianId, technicianName: null, toolsListed: true, missingTools: [] });

let answers;
const hubHeader = (own) => <AdminCommandHeader title="Schedule" {...own} />;
const Where = () => <output data-testid="address">{useLocation().search}</output>;
function mount(role, path = '/admin/dispatch?tab=truck', props = {}) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes><Route element={<><Outlet context={{ user: { id: 'u', role } }} /><Where /></>}><Route path="/admin/dispatch" element={<TruckPage renderHubHeader={hubHeader} {...props} />} /></Route></Routes>
    </MemoryRouter>,
  );
}

describe('TruckPage', () => {
  beforeEach(() => {
    window.innerWidth = 390;
    answers = {
      [`/admin/schedule?date=${etDateString()}`]: { services: [visit('1', 't1', 'Sam'), visit('2', 't2', 'Alex')] },
      '/tech/truck-day': { date: etDateString(), trucks: [truck('t1', 'Truck A'), truck('t2', 'Truck B')], gas: { t1: { percent: 22, readAt: new Date().toISOString() } }, missingGateCodes: ['1'], pickups: [{ name: 'SiteOne', website: null }] },
      '/admin/staff-chat/threads': { enabled: true, threads: [{ technicianId: 't1' }] },
      '/admin/inventory/order-cart': { readAt: 'a', lines: [] },
      '/admin/inventory/tech-cart': { readAt: 'a', lines: [] },
    };
    adminFetch.mockImplementation(async (path) => { if (answers[path]) return answers[path]; throw new Error(`Unexpected ${path}`); });
    vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => (url.includes('/tech/truck-check') ? kit : {
      enabled: true,
      visits: new URL(url, 'http://x').searchParams.get('serviceIds').split(',').map((id) => ({ serviceId: id, checkedAt: 'now', ordersReadAt: 'a', issues: [], products, stock: id === '1' ? stock : [] })),
    }) })));
  });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

  it('the office lists every truck and opens one, with Message and Text only opening a conversation', async () => {
    mount('admin');
    fireEvent.click(await screen.findByRole('button', { name: /Sam, Truck A.*Short 2 things/ }));
    expect(screen.queryByText(/Alex/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Message Sam' }).getAttribute('href')).toBe('/admin/communications#tab=sms&staff=t1');
    expect(screen.getByRole('link', { name: 'Text Sample Customer' }).getAttribute('href')).toContain('action=sms');
    expect(screen.getByText('Product A (0.6 oz)')).toBeTruthy();
    expect(screen.getByText('Get gas (22% left)')).toBeTruthy();
    expect(screen.getByText('Stop at SiteOne')).toBeTruthy();
    // One at a time, gas and the store first.
    expect(screen.getAllByRole('list')[0].getAttribute('aria-label')).toBe('Stops');
    expect(screen.getByText('1 of 2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('button', { name: /Alex, Truck B.*Ready/ })).toBeTruthy();
    expect(adminFetch.mock.calls.every(([, options]) => !options?.method)).toBe(true);
  });

  it.each(['admin', 'technician'])('the %s taps Picked up on an order that is ready: its card and the number on the tab are read again', async (role) => {
    const onPickedUp = vi.fn(async () => {});
    answers[`/admin/schedule?date=${etDateString()}`].services = [];
    answers['/tech/truck-day'] = { ...answers['/tech/truck-day'], trucks: [truck('t1', 'Truck A')], pickups: [{ name: 'SiteOne', website: null, stopKey: 'siteone:9', branch: 'Sarasota', ready: { number: 'M900000001', by: '2099-01-09', products: [] } }] };
    answers['/tech/truck-day/picked-up'] = { number: 'M900000001' };
    mount(role, undefined, { onPickedUp });
    fireEvent.click(await screen.findByRole('button', { name: 'SiteOne order ready (Sarasota)' }));
    answers['/tech/truck-day'] = { ...answers['/tech/truck-day'], pickups: [] };
    fireEvent.click(screen.getByRole('button', { name: 'Picked up' }));
    await waitFor(() => expect(screen.queryByText('SiteOne order ready (Sarasota)')).toBeNull());
    expect(onPickedUp).toHaveBeenCalledTimes(1);
    expect(screen.getByText('No stops.')).toBeTruthy();
  });

  it('a corrected phone number reaches Text on the next refresh, without starting the checks over', async () => {
    mount('admin', '/admin/dispatch?tab=truck&tech=t1');
    const text = await screen.findByRole('link', { name: 'Text Sample Customer' });
    expect(decodeURIComponent(text.getAttribute('href'))).toContain('2025550100');
    await screen.findByText('Product A (0.6 oz)');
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

  it('each sprayer says the water its visits take, and how many lawns are not in it', async () => {
    const gear = ['lawn_gun_tip', 'backpack_sprayer', 'mist_blower'].map((key) => ({ key, name: `Sample ${key}`, checklist: null, flow: key === 'backpack_sprayer' ? 'Up to 1 gal/min' : undefined }));
    fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ enabled: true, visits: [{ serviceId: '1', checkedAt: 'now', ordersReadAt: 'a', issues: [], products, stock: [], gear }] }) }));
    answers[`/admin/schedule?date=${etDateString()}`].services.pop();
    answers['/tech/truck-day'].water = { t1: { gallons: { lawn_gun_tip: 26, backpack_sprayer: 0, bg_sprayer: 0 }, lawnsNotMeasured: 1 }, t2: { gallons: { lawn_gun_tip: 90 } } };
    mount('technician');
    const bring = within(await screen.findByRole('list', { name: 'Bring' }));
    expect(bring.getAllByRole('listitem').map((item) => item.textContent.replace(/\u00a0/g, ' '))).toEqual(['Sample lawn_gun_tip (26 gal of water)1 lawn not measured', 'Sample backpack_sprayerUp to 1 gal/min', 'Sample mist_blower']);
  });

  it.each(['admin', 'technician'])('the %s sees a full tank, less for a top-off, and nothing past what the tank holds', async (role) => {
    const tanks = [{ gallons: 38.53, products: [{ productId: 'n', name: 'Micros', perGallon: 3, unit: 'fl oz' }] }];
    fetch.mockImplementation(async () => ({ ok: true, json: async () => ({ enabled: true, visits: [{ serviceId: '1', checkedAt: 'now', ordersReadAt: 'a', issues: [], products, stock: [], tanks }] }) }));
    answers[`/admin/schedule?date=${etDateString()}`].services.pop();
    answers['/tech/truck-day'].trucks.pop();
    mount(role);
    const rows = () => within(screen.getByRole('list', { name: 'Tank' })).getAllByRole('listitem').map((item) => item.textContent);
    const water = await screen.findByLabelText('Water to add (gal)');
    expect(rows()).toEqual(['Micros2.58 gal (330 fl oz)', 'Today uses38.5 gal']);
    fireEvent.change(water, { target: { value: '40' } });
    expect(rows()[0]).toBe('Micros120 fl oz');
    fireEvent.change(water, { target: { value: '200' } });
    expect(rows()[0]).toBe('Micros');
    expect(screen.getByRole('alert').textContent).toBe('The tank holds 110 gal');
  });

  it('one truck out is open already; a low product is said once, and another day has its own things', async () => {
    const [date, other] = ['2099-01-02', '2099-01-03'];
    answers = { ...answers, [`/admin/schedule?date=${date}`]: { services: [visit('1', 't1', 'Sam')] }, '/tech/truck-day': { date, trucks: [], gas: {}, missingGateCodes: [] },
      [`/admin/schedule?date=${other}`]: { services: [visit('2', 't1', 'Sam')] }, [`/tech/truck-day?date=${other}`]: { date: other, trucks: [], gas: {}, missingGateCodes: [] } };
    mount('admin');
    expect(await screen.findByRole('button', { name: 'Order Product A' })).toBeTruthy();
    expect(screen.getAllByText('Product A (0.6 oz)')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Back' })).toBeNull();
    expect(screen.queryByText('Load')).toBeNull();
    expect(screen.queryByText('Stops')).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: 'Saturday, January 3, 2099' }));
    expect(screen.queryByText('Product A (0.6 oz)')).toBeNull();
    expect(await screen.findByText('Load')).toBeTruthy();
    expect(screen.queryByText('Low')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Order Product A' })).toBeNull();
  });

  it('an empty tank reads as 0%, and a picked day that has passed gives way to the day the server sends', async () => {
    const day = '2099-01-02';
    answers['/tech/truck-day'] = { ...answers['/tech/truck-day'], date: day, trucks: [truck('t1', 'Truck A')], gas: { t1: { percent: 0, readAt: new Date().toISOString() } } };
    answers[`/admin/schedule?date=${day}`] = { services: [visit('1', 't1', 'Sam')] };
    // The server moves a day that is over on to the next route.
    answers['/tech/truck-day?date=2099-01-03'] = answers['/tech/truck-day'];
    mount('admin');
    expect(await screen.findByText('Get gas (0% left)')).toBeTruthy();
    fireEvent.click(screen.getByRole('option', { name: 'Saturday, January 3, 2099' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/tech/truck-day?date=2099-01-03'));
    expect(await screen.findByText('Get gas (0% left)')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Friday, January 2, 2099' }).getAttribute('aria-selected')).toBe('true');
  });

  it.each(['admin', 'technician'])('Check opens the truck check (%s); once saved it says so and reads the day again', async (role) => {
    answers['/tech/truck-check'] = { check: { id: 'k' } };
    mount(role);
    fireEvent.click(await screen.findByRole('button', { name: 'Check' }));
    const check = within(await screen.findByRole('dialog', { name: 'Truck check' }));
    fireEvent.click(await check.findByRole('button', { name: 'Damaged' }));
    fireEvent.click(check.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Truck check saved.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [, { body }] = adminFetch.mock.calls.find(([path]) => path === '/tech/truck-check');
    expect(JSON.parse(body).results).toEqual([{ equipmentId: 'e1', state: 'damaged', note: '' }]);
    await waitFor(() => expect(adminFetch.mock.calls.filter(([path]) => path === '/tech/truck-day')).toHaveLength(2));
    // The next one starts clean.
    fireEvent.click(screen.getByRole('button', { name: 'Check' }));
    expect(screen.queryByText('Truck check saved.')).toBeNull();
  });

  it('a link opens the truck check, and Close leaves the page as it was', async () => {
    mount('admin', '/admin/dispatch?tab=truck&tech=t1&check=1');
    const check = within(await screen.findByRole('dialog', { name: 'Truck check' }));
    fireEvent.click(check.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('address').textContent).toBe('?tab=truck&tech=t1');
  });

  it.each(['admin', 'technician'])('Photos opens the truck photos (%s)', async (role) => {
    mount(role);
    fireEvent.click(await screen.findByRole('button', { name: 'Photos' }));
    const photos = within(await screen.findByRole('dialog', { name: 'Truck photos' }));
    expect(await photos.findByLabelText('Take Chemical box')).toBeTruthy();
    fireEvent.click(photos.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('leaves out what has no reading, and says so when nothing loads', async () => {
    answers['/tech/truck-day'] = { date: etDateString(), trucks: [], gas: {}, missingGateCodes: [] };
    const page = mount('admin', '/admin/dispatch?tab=truck&tech=t2');
    expect(await screen.findByText('Product A (0.6 oz)')).toBeTruthy();
    expect(screen.queryByText(/gas/i)).toBeNull();
        page.unmount();
    delete answers['/tech/truck-day'];
    mount('technician');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy());
  });

  it('Count saves what is on that truck, then Load asks only for the rest', async () => {
    const day = answers['/tech/truck-day'];
    day.stock = {};
    answers['/tech/truck-day/count'] = { id: 'm1' };
    mount('admin', '/admin/dispatch?tab=truck&tech=t2');
    fireEvent.click(await screen.findByRole('button', { name: 'Count Product A' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Product A' }));
    expect(dialog.getByRole('button', { name: 'Save' }).disabled).toBe(true);
    fireEvent.change(dialog.getByLabelText('On the truck, oz'), { target: { value: '0.5' } });
    answers['/tech/truck-day'] = { ...day, stock: { t2: [{ productId: 'p1', name: 'Product A', amount: 0.5, unit: 'oz' }] } };
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Product A (0.1 oz)')).toBeTruthy();
    expect(within(screen.getByRole('list', { name: 'Stock' })).getByText('Product A (0.5 oz)')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    const [, options] = adminFetch.mock.calls.find(([path]) => path === '/tech/truck-day/count');
    expect(JSON.parse(options.body)).toEqual({ technicianId: 't2', truckId: 'Truck B', productId: 'p1', quantity: 0.5, unit: 'oz' });
  });

  it('something low is counted from Low the first time, and from Stock after that', async () => {
    answers['/tech/truck-day'].stock = {};
    answers['/tech/truck-day/count'] = { id: 'm1' };
    mount('admin', '/admin/dispatch?tab=truck&tech=t1');
    const low = within(await screen.findByRole('list', { name: 'Low' }));
    fireEvent.click(low.getByRole('button', { name: 'Count Product A' }));
    fireEvent.change(screen.getByLabelText('On the truck, oz'), { target: { value: '2' } });
    answers['/tech/truck-day'] = { ...answers['/tech/truck-day'], stock: { t1: [{ productId: 'p1', name: 'Product A', amount: 2, unit: 'oz' }] } };
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const stockList = within(await screen.findByRole('list', { name: 'Stock' }));
    expect(stockList.getByRole('button', { name: 'Count Product A' })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: 'Count Product A' })).toHaveLength(1);
  });

  it('a count that did not save says why and keeps what was typed', async () => {
    answers[`/admin/schedule?date=${etDateString()}`].services.pop();
    answers['/tech/truck-day'].trucks.pop();
    // Product A is short on this stop, so what there is to count is what is on the truck.
    answers['/tech/truck-day'].stock = { t1: [{ productId: 'p1', name: 'Product A', amount: 2, unit: 'oz' }] };
    mount('technician');
    fireEvent.click(await screen.findByRole('button', { name: 'Count Product A' }));
    const field = screen.getByLabelText('On the truck, oz');
    fireEvent.change(field, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Unexpected/)).toBeTruthy();
    expect(field.value).toBe('3');
  });
});
