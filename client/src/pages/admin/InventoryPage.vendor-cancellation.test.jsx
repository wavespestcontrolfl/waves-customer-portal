// @vitest-environment jsdom
// "Record vendor cancellation" on the Restock tab: an automatic order that is
// out offers it in place of Cancel. Record stays disabled until the admin
// confirms the vendor cancelled the order; it posts the order the tab showed
// once, then closes and reloads the queue. A 409 shows its message in the
// dialog. A late order on a received request keeps the request received.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const requestId = '20000000-0000-4000-8000-000000000002';
const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const ORDER = {
  id: '30000000-0000-4000-8000-000000000003',
  version: '2026-11-06T15:00:00.000Z',
  status: 'placed',
  adapter: 'siteone',
  externalOrderNumber: 'SO-1001',
  placedAt: '2026-11-05T14:00:00.000Z',
  revokedAt: null,
  orderedQuantity: 4,
  landedAfterReceive: false,
};
const ORDERED_REQUEST = {
  id: requestId,
  productId: '10000000-0000-4000-8000-000000000002',
  productName: 'Synthetic liquid herbicide',
  status: 'ordered',
  priority: 'normal',
  requestedQuantity: 4,
  unit: 'gal',
  inventoryUnit: 'gal',
  order: ORDER,
};
const CONFIRM = 'SiteOne confirmed that order #SO-1001 is cancelled';

let queue;
function installFetch({ requests = [ORDERED_REQUEST], record = () => reply({ success: true, requestStatus: 'cancelled' }) } = {}) {
  queue = vi.fn((url) => {
    const path = String(url);
    if (path.includes('/vendor-cancellation')) return Promise.resolve(record());
    if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests }));
    if (path.includes('/inventory/stats')) return Promise.resolve(reply({ restockRequests: { open: 1 } }));
    return Promise.resolve(reply({}));
  });
  vi.stubGlobal('fetch', queue);
}
const recordCalls = () => queue.mock.calls.filter(([url]) => String(url).includes('/vendor-cancellation'));
const queueLoads = () => queue.mock.calls.filter(([url]) => String(url).includes('/restock-requests?')).length;

function Host() {
  return <IntelligenceBarPageDataProvider><Outlet context={{ user: { role: 'admin' } }} /></IntelligenceBarPageDataProvider>;
}
function mount() {
  render(<MemoryRouter initialEntries={[`/admin/inventory?tab=restock&requestId=${requestId}`]}><Routes>
    <Route element={<Host />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>);
}
async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: 'Record vendor cancellation' }));
  return screen.findByRole('dialog');
}

beforeEach(() => { vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' }); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Record vendor cancellation', () => {
  it('an order that is out offers it in place of Cancel', async () => {
    installFetch();
    mount();
    expect(await screen.findByRole('button', { name: 'Record vendor cancellation' })).toBeEnabled();
    expect(screen.getByText('Order out — receive it when it arrives, or record a vendor cancellation.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('a post-submit park without its placed time still offers it (the server marks it outstanding), never Cancel', async () => {
    const request = { ...ORDERED_REQUEST, status: 'open', order: { ...ORDER, status: 'needs_review', placedAt: null, error: 'ambiguous_after_submit: unknown', outstanding: true } };
    installFetch({ requests: [request] });
    mount();
    expect(await screen.findByRole('button', { name: 'Record vendor cancellation' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  it('Mark Ordered is hidden for an open request whose order may be out (the status cell uses the same outstanding check)', async () => {
    const maybeOut = { ...ORDERED_REQUEST, status: 'open', order: { ...ORDER, status: 'needs_review', placedAt: null, error: 'ambiguous_after_submit: unknown', outstanding: true } };
    installFetch({ requests: [maybeOut] });
    mount();
    await screen.findByRole('button', { name: 'Record vendor cancellation' });
    expect(screen.queryByRole('button', { name: 'Mark Ordered' })).not.toBeInTheDocument();
    cleanup();
    // A pre-click park (nothing out) still offers it.
    installFetch({ requests: [{ ...ORDERED_REQUEST, status: 'open', order: { ...ORDER, status: 'needs_review', placedAt: null, error: 'item_not_found: x', outstanding: false } }] });
    mount();
    expect(await screen.findByRole('button', { name: 'Mark Ordered' })).toBeEnabled();
  });

  it('a cancelled request whose order may be out offers Receive, Close already counted and Record vendor cancellation, never Cancel', async () => {
    const cancelled = { ...ORDERED_REQUEST, status: 'cancelled', order: { ...ORDER, status: 'needs_review', placedAt: null, error: 'ambiguous_after_submit: unknown', outstanding: true } };
    installFetch({ requests: [cancelled] });
    mount();
    expect(await screen.findByRole('button', { name: 'Record vendor cancellation' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Receive' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Close, already counted' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark Ordered' })).not.toBeInTheDocument();
  });

  it('Record stays disabled until the vendor cancellation is confirmed, and Keep order sends nothing', async () => {
    installFetch();
    mount();
    const dialog = await openDialog();
    expect(within(dialog).getByText(/Do this only after SiteOne confirms that order #SO-1001 is cancelled\./)).toBeInTheDocument();
    expect(within(dialog).getByText(/The request is cancelled\./)).toBeInTheDocument();
    const record = within(dialog).getByRole('button', { name: 'Record cancellation' });
    expect(record).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: CONFIRM }));
    expect(record).toBeEnabled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep order' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(recordCalls()).toHaveLength(0);
  });

  it('Record posts the order the tab showed once, then closes, confirms and reloads the queue', async () => {
    installFetch();
    mount();
    const dialog = await openDialog();
    const loadsBefore = queueLoads();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: CONFIRM }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record cancellation' }));
    expect(await screen.findByText('Vendor cancellation recorded. The request is cancelled.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(recordCalls()).toHaveLength(1);
    const [url, options] = recordCalls()[0];
    expect(String(url)).toContain(`/admin/inventory/restock-requests/${requestId}/vendor-cancellation`);
    expect(options.method).toBe('POST');
    expect(JSON.parse(options.body)).toEqual({ orderId: ORDER.id, version: ORDER.version, cancelledWithVendor: true });
    await waitFor(() => expect(queueLoads()).toBeGreaterThan(loadsBefore));
  });

  it('an order cancelled with the vendor no longer reads as ordered', async () => {
    installFetch({ requests: [{ ...ORDERED_REQUEST, status: 'cancelled', order: { ...ORDER, revokedAt: '2026-11-07T15:00:00.000Z', outstanding: false } }] });
    mount();
    expect(await screen.findByText('Vendor order cancelled · #SO-1001')).toBeInTheDocument();
    expect(screen.queryByText(/Ordered automatically/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Record vendor cancellation' })).not.toBeInTheDocument();
  });

  it('a 409 shows its message and keeps the dialog open', async () => {
    installFetch({ record: () => reply({ error: 'This order changed after the Restock tab loaded. Reload it and check the order again.', code: 'order_changed' }, 409) });
    mount();
    const dialog = await openDialog();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: CONFIRM }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record cancellation' }));
    expect(await within(dialog).findByText('This order changed after the Restock tab loaded. Reload it and check the order again.')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Record cancellation' })).toBeEnabled();
    expect(recordCalls()).toHaveLength(1);
  });

  it('a late order on a received request keeps the request received', async () => {
    installFetch({
      requests: [{ ...ORDERED_REQUEST, status: 'received', order: { ...ORDER, status: 'needs_review', landedAfterReceive: true } }],
      record: () => reply({ success: true, requestStatus: 'received' }),
    });
    mount();
    expect(await screen.findByText('Late auto-order — receive it, or record a vendor cancellation.')).toBeInTheDocument();
    const dialog = await openDialog();
    expect(within(dialog).getByText(/The request stays received\./)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: CONFIRM }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Record cancellation' }));
    expect(await screen.findByText('Vendor cancellation recorded. The request stays received.')).toBeInTheDocument();
  });
});

// Owner 2026-12-20: buttons never stack. A request's three or four actions share one row that swipes when
// it is too narrow.
describe('Restock action row', () => {
  const labels = (row) => [...row.children].map((el) => el.textContent);

  it('an order that is out keeps Receive, Close and Record vendor cancellation in one swipe row', async () => {
    installFetch();
    mount();
    const row = (await screen.findByRole('button', { name: 'Record vendor cancellation' })).parentElement;
    expect(labels(row)).toEqual(['Receive', 'Close, already counted', 'Record vendor cancellation']);
    expect(row).toHaveClass('u-scroll-strip');
  });

  it('an open request with nothing out keeps all four actions in one swipe row', async () => {
    installFetch({ requests: [{ ...ORDERED_REQUEST, status: 'open', order: null }] });
    mount();
    const row = (await screen.findByRole('button', { name: 'Mark Ordered' })).parentElement;
    expect(labels(row)).toEqual(['Receive', 'Mark Ordered', 'Close, already counted', 'Cancel']);
    expect(row).toHaveClass('u-scroll-strip');
  });

});
