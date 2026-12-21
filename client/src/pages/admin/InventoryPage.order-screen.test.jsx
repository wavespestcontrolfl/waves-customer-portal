// @vitest-environment jsdom
// PR 1: Inventory "Order" screen UI tests (Low now, inline How many + Size,
// technician "My asks" + "Sent to the office" + "Ask for another product",
// deep links, and zero prices for technicians).
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const PROD_TAURUS = '33333333-3333-4333-8333-333333333333';
const PROD_TEKKO = '33333333-3333-4333-8333-333333333334';
const PROD_CYPER = '44444444-4444-4444-8444-444444444444';
const PROD_OTHER = '55555555-5555-4555-8555-555555555555';
const REQ_MATT = '66666666-6666-4666-8666-666666666666';
const REQ_ADAM = '77777777-7777-4777-8777-777777777777';

const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

const LOW_ADMIN = [
  {
    id: PROD_TEKKO,
    name: 'Tekko Pro IGR',
    inventoryOnHand: -4,
    lowStockThreshold: 6.2,
    inventoryUnit: 'fl_oz',
    lastCountedAt: '2026-12-18T16:00:00.000Z',
    sizeOptions: [{ key: 'unit:fl_oz', label: 'fl oz', unit: 'fl_oz', amountPerUnit: 1, isPack: false }],
    activeRequest: null,
  },
  {
    id: PROD_TAURUS,
    name: 'Taurus SC',
    inventoryOnHand: 54.8,
    lowStockThreshold: 82,
    inventoryUnit: 'fl_oz',
    lastCountedAt: '2026-12-18T16:00:00.000Z',
    sizeOptions: [
      { key: 'pack:78:fl_oz', label: 'bottle, 78 fl oz', unit: 'fl_oz', amountPerUnit: 78, isPack: true },
      { key: 'unit:fl_oz', label: 'fl oz', unit: 'fl_oz', amountPerUnit: 1, isPack: false },
    ],
    activeRequest: null,
  },
  {
    id: PROD_CYPER,
    name: 'Cyper TC',
    inventoryOnHand: 8,
    lowStockThreshold: 21.5,
    inventoryUnit: 'fl_oz',
    lastCountedAt: '2026-10-28T16:00:00.000Z',
    sizeOptions: [{ key: 'unit:fl_oz', label: 'fl oz', unit: 'fl_oz', amountPerUnit: 1, isPack: false }],
    activeRequest: { id: REQ_MATT, status: 'open', label: 'Asked by Matt', isOwn: false },
  },
];

const MATT_ASK_ROW = {
  id: REQ_MATT,
  productId: PROD_CYPER,
  productName: 'Cyper TC',
  productCategory: 'Insecticide',
  status: 'open',
  priority: 'normal',
  requestedQuantity: 128,
  unit: 'fl_oz',
  liveStock: 8,
  inventoryUnit: 'fl_oz',
  source: 'tech_order_ask',
  createdByName: 'Matt Smith',
  createdAt: '2026-12-21T14:00:00.000Z',
  order: null,
};

function Host({ role }) {
  return (
    <IntelligenceBarPageDataProvider>
      <Outlet context={{ user: { role } }} />
    </IntelligenceBarPageDataProvider>
  );
}

function mount(entry, role) {
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<Host role={role} />}>
          <Route path="/admin/inventory" element={<InventoryPage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Order screen (PR 1)', () => {
  it('labels the restock tab Order with count, renders Low now card, and opens inline Add form before saving', async () => {
    const fetchMock = vi.fn((url, init) => {
      const path = String(url);
      if (path.includes('/inventory/stats')) return Promise.resolve(reply({ products: { total: 253, lowStock: 3 }, restockRequests: { open: 1 } }));
      if (path.includes('/restock-requests?') && (!init || init.method !== 'POST')) {
        return Promise.resolve(reply({ requests: [MATT_ASK_ROW], lowStock: LOW_ADMIN }));
      }
      if (path.endsWith('/restock-requests') && init?.method === 'POST') {
        return Promise.resolve(reply({ success: true, existing: false, alreadyOnList: false, restockRequest: { id: REQ_ADAM } }));
      }
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount('/admin/inventory?tab=restock', 'admin');

    expect(await screen.findByRole('button', { name: 'Order (1)' })).toBeInTheDocument();
    expect(screen.getByText('Low now · 3')).toBeInTheDocument();
    expect(screen.getByText('To buy')).toBeInTheDocument();

    // Negative stock shows minus sign in alert red; active request shows "Asked by Matt" without a button.
    const tekkoRow = screen.getByTestId(`order-product-row-${PROD_TEKKO}`);
    expect(within(tekkoRow).getByText('−4')).toHaveClass('text-alert-fg');
    const cyperRow = screen.getByTestId(`order-product-row-${PROD_CYPER}`);
    expect(within(cyperRow).getByText('Asked by Matt')).toBeInTheDocument();
    expect(within(cyperRow).queryByRole('button', { name: 'Add to order' })).not.toBeInTheDocument();

    // Tapping "Add to order" opens How many + Size inline without saving yet.
    const taurusRow = screen.getByTestId(`order-product-row-${PROD_TAURUS}`);
    fireEvent.click(within(taurusRow).getByRole('button', { name: 'Add to order' }));
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    expect(within(taurusRow).getByLabelText('How many')).toHaveValue(1);
    expect(within(taurusRow).getByLabelText('Size')).toHaveValue('pack:78:fl_oz');

    // Cancel closes without saving.
    fireEvent.click(within(taurusRow).getByRole('button', { name: 'Cancel' }));
    expect(within(taurusRow).queryByLabelText('How many')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);

    // Open again, enter 2, and tap Add.
    fireEvent.click(within(taurusRow).getByRole('button', { name: 'Add to order' }));
    fireEvent.change(within(taurusRow).getByLabelText('How many'), { target: { value: '2' } });
    fireEvent.click(within(taurusRow).getByRole('button', { name: 'Add' }));

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/restock-requests') && init?.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(JSON.parse(posts[0][1].body)).toEqual({
        productId: PROD_TAURUS,
        count: 2,
        sizeKey: 'pack:78:fl_oz',
      });
    });
    expect(await screen.findByText('Added to order list.')).toBeInTheDocument();
  });

  it('shows technician My asks, Sent to the office, Ask for this inline flow, and Ask for another product search', async () => {
    const lowTech = [
      LOW_ADMIN[1],
      { ...LOW_ADMIN[2], activeRequest: { id: REQ_MATT, status: 'open', label: 'Asked by you', isOwn: true } },
    ];
    const fetchMock = vi.fn((url, init) => {
      const path = String(url);
      if (path.includes('/inventory/stats')) return Promise.resolve(reply({ products: { total: 200, lowStock: 2 }, restockRequests: { open: 1 } }));
      if (path.includes('/restock-requests?') && (!init || init.method !== 'POST')) {
        return Promise.resolve(reply({ requests: [MATT_ASK_ROW], lowStock: lowTech }));
      }
      if (path.includes('/order-catalog?')) {
        return Promise.resolve(reply({
          products: [{
            id: PROD_OTHER,
            name: 'Demand CS',
            inventoryOnHand: 40,
            lowStockThreshold: null,
            inventoryUnit: 'fl_oz',
            sizeOptions: [{ key: 'pack:32:fl_oz', label: 'bottle, 32 fl oz', unit: 'fl_oz', amountPerUnit: 32, isPack: true }],
            activeRequest: null,
          }],
        }));
      }
      if (path.endsWith('/restock-requests') && init?.method === 'POST') {
        return Promise.resolve(reply({ success: true, existing: false, alreadyOnList: false, restockRequest: { id: 'new-1' } }));
      }
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount('/admin/inventory?tab=restock', 'technician');

    expect(await screen.findByText('My asks')).toBeInTheDocument();
    expect(screen.getByText('Sent to the office')).toBeInTheDocument();
    expect(screen.queryByText('View only')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Receive' })).not.toBeInTheDocument();
    expect(screen.getByTestId('ask-another-product-card')).toBeInTheDocument();

    // Ask for another product via search box.
    const searchBox = screen.getByLabelText('Search products to ask for');
    fireEvent.change(searchBox, { target: { value: 'Demand' } });
    const otherRow = await screen.findByTestId(`order-product-row-${PROD_OTHER}`);
    fireEvent.click(within(otherRow).getByRole('button', { name: 'Ask for this' }));
    fireEvent.click(within(otherRow).getByRole('button', { name: 'Send ask' }));

    await waitFor(() => {
      const posts = fetchMock.mock.calls.filter(([u, init]) => String(u).endsWith('/restock-requests') && init?.method === 'POST');
      expect(posts).toHaveLength(1);
      expect(JSON.parse(posts[0][1].body)).toEqual({
        productId: PROD_OTHER,
        count: 1,
        sizeKey: 'pack:32:fl_oz',
      });
    });
    expect(await screen.findByText('Ask sent to the office.')).toBeInTheDocument();
  });

  it('shows a clean not-found state on a technician deep link to someone else\'s requestId', async () => {
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [], lowStock: [] }));
      return Promise.resolve(reply({}));
    }));

    mount(`/admin/inventory?tab=restock&requestId=${REQ_ADAM}`, 'technician');
    expect(await screen.findByText('This request is not in your list.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show all requests' })).toBeInTheDocument();
  });
});
