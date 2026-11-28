// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { parseDollarsToCents } from '../../components/admin/StickerMuleAutoOrderCard';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

const SAMPLE_ITEMS = [
  {
    productId: '10000000-0000-4000-8000-000000000011',
    name: 'Yard sign sticker 4x5',
    autoReorderEnabled: true,
    inventoryOnHand: 254,
    inventoryUnit: 'each',
    lowStockThreshold: 50,
    reorderQuantity: 500,
    vendorName: 'Sticker Mule',
    adapterKey: 'stickermule',
    vendorSku: '71046032',
    itemKey: 'stickermule:71046032',
    unitPrice: 314,
    eligible: true,
  },
  {
    productId: '10000000-0000-4000-8000-000000000012',
    name: 'Termite notice sticker 5.5x4',
    autoReorderEnabled: true,
    inventoryOnHand: 101,
    inventoryUnit: 'each',
    lowStockThreshold: 10,
    reorderQuantity: 100,
    vendorName: 'Sticker Mule',
    adapterKey: 'stickermule',
    vendorSku: '71047955',
    itemKey: 'stickermule:71047955',
    unitPrice: 119,
    eligible: true,
  },
];

const OFF_POLICY = {
  enabled: false,
  approvedItems: [],
  maxPerOrderCents: null,
  maxMonthlyCents: null,
  revision: 0,
  updatedAt: null,
  updatedBy: null,
  invalid: false,
};

function Host({ role = 'admin' }) {
  return (
    <IntelligenceBarPageDataProvider>
      <Outlet context={{ user: { role } }} />
    </IntelligenceBarPageDataProvider>
  );
}

function mount({ role = 'admin', entry = '/admin/inventory?tab=restock' } = {}) {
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

describe('Sticker Mule auto-order policy card on Restock tab', () => {
  it('parseDollarsToCents converts decimal strings cleanly to integer cents without float drift', () => {
    expect(parseDollarsToCents('')).toEqual({ ok: true, cents: null });
    expect(parseDollarsToCents('350')).toEqual({ ok: true, cents: 35000 });
    expect(parseDollarsToCents('19.99')).toEqual({ ok: true, cents: 1999 });
    expect(parseDollarsToCents('$600.5')).toEqual({ ok: true, cents: 60050 });
    expect(parseDollarsToCents('0.50').ok).toBe(false);
    expect(parseDollarsToCents('abc').ok).toBe(false);
    expect(parseDollarsToCents('12.345').ok).toBe(false);
  });

  it('admin loads DB switch, sets limits and approved items, and saves exact cents + expectedRevision', async () => {
    const fetchMock = vi.fn((url, init) => {
      const path = String(url);
      if (path.includes('/auto-order-policy') && init?.method === 'PUT') {
        const sent = JSON.parse(init.body);
        return Promise.resolve(
          reply({
            policy: {
              ...sent,
              revision: sent.expectedRevision + 1,
              updatedAt: '2026-11-28T07:35:00.000Z',
              updatedBy: 'admin-1',
              invalid: false,
            },
            items: SAMPLE_ITEMS,
            canEdit: true,
          }),
        );
      }
      if (path.includes('/auto-order-policy')) {
        return Promise.resolve(reply({ policy: OFF_POLICY, items: SAMPLE_ITEMS, canEdit: true }));
      }
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [] }));
      if (path.includes('/inventory/stats')) return Promise.resolve(reply({ restockRequests: { open: 0 } }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role: 'admin' });
    expect(await screen.findByText('Sticker Mule auto-reorder')).toBeInTheDocument();
    expect(screen.getByText('Off')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/Robot may reorder approved Sticker Mule items/));
    fireEvent.change(screen.getByLabelText(/Per-order limit/), { target: { value: '350.00' } });
    fireEvent.change(screen.getByLabelText(/Monthly limit/), { target: { value: '600' } });
    fireEvent.click(screen.getByLabelText('Yard sign sticker 4x5'));
    fireEvent.click(screen.getByRole('button', { name: 'Save Sticker Mule settings' }));

    await waitFor(() => expect(screen.getByText('On')).toBeInTheDocument());
    expect(screen.getByText(/E[SD]T/)).toBeInTheDocument();
    const putCall = fetchMock.mock.calls.find(([u, init]) => String(u).includes('/auto-order-policy') && init?.method === 'PUT');
    expect(putCall).toBeTruthy();
    expect(JSON.parse(putCall[1].body)).toEqual({
      enabled: true,
      approvedItems: ['stickermule:71046032'],
      maxPerOrderCents: 35000,
      maxMonthlyCents: 60000,
      expectedRevision: 0,
    });
  });

  it('shows Reload latest on a 409 policy_revision_conflict and reloads fresh server state', async () => {
    let reads = 0;
    const fetchMock = vi.fn((url, init) => {
      const path = String(url);
      if (path.includes('/auto-order-policy') && init?.method === 'PUT') {
        return Promise.resolve(
          reply({ error: 'Auto-order settings changed in another session', code: 'policy_revision_conflict', currentRevision: 2 }, 409),
        );
      }
      if (path.includes('/auto-order-policy')) {
        reads += 1;
        return Promise.resolve(
          reply({
            policy: reads === 1
              ? OFF_POLICY
              : { ...OFF_POLICY, enabled: true, approvedItems: ['stickermule:71046032'], maxPerOrderCents: 40000, maxMonthlyCents: 80000, revision: 2 },
            items: SAMPLE_ITEMS,
            canEdit: true,
          }),
        );
      }
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [] }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role: 'admin' });
    await screen.findByText('Sticker Mule auto-reorder');
    fireEvent.click(screen.getByRole('button', { name: 'Save Sticker Mule settings' }));
    expect(await screen.findByText(/changed in another session/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reload latest' }));
    await waitFor(() => expect(screen.getByText('On')).toBeInTheDocument());
    expect(screen.getByLabelText(/Per-order limit/)).toHaveValue('400.00');
  });

  it('shows unmistakable warning banners when disabling reports in-flight and outstanding Sticker Mule orders', async () => {
    const fetchMock = vi.fn((url, init) => {
      const path = String(url);
      if (path.includes('/auto-order-policy') && init?.method === 'PUT') {
        return Promise.resolve(
          reply({
            policy: { ...OFF_POLICY, revision: 2 },
            items: SAMPLE_ITEMS,
            inFlightOrders: [{ ledgerId: 'l1', requestId: 'r1', productName: 'Yard sign sticker 4x5', vendorSku: '71046032' }],
            outstandingOrders: [
              { ledgerId: 'l2', requestId: 'r2', externalOrderNumber: 'SM-90', productName: 'Termite notice sticker 5.5x4', vendorSku: '71047955', uncertain: false },
              { ledgerId: 'l3', requestId: 'r3', externalOrderNumber: null, productName: 'Door hanger', vendorSku: '71099999', uncertain: true },
            ],
            canEdit: true,
          }),
        );
      }
      if (path.includes('/auto-order-policy')) {
        return Promise.resolve(reply({
          policy: { ...OFF_POLICY, enabled: true, approvedItems: ['stickermule:71046032'], maxPerOrderCents: 35000, maxMonthlyCents: 60000, revision: 1 },
          items: SAMPLE_ITEMS,
          inFlightOrders: [],
          outstandingOrders: [],
          canEdit: true,
        }));
      }
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [] }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role: 'admin' });
    await screen.findByText('On');
    fireEvent.click(screen.getByLabelText(/Robot may reorder approved Sticker Mule items/));
    fireEvent.click(screen.getByRole('button', { name: 'Save Sticker Mule settings' }));
    expect(await screen.findByText(/already in flight right now: Yard sign sticker 4x5 \(SKU 71046032\)/)).toBeInTheDocument();
    expect(screen.getByText(/Open automatic Sticker Mule order\(s\) already exist: Termite notice sticker 5\.5x4 \(order SM-90, SKU 71047955\)/)).toBeInTheDocument();
    expect(screen.getByText(/unconfirmed outcomes need vendor verification: Door hanger \(SKU 71099999\)/)).toBeInTheDocument();
  });

  it('keeps the off switch usable when GET catalog lookup fails and blocks turning on until reloaded', async () => {
    const fetchMock = vi.fn((url, init) => {
      const path = String(url);
      if (path.includes('/auto-order-policy') && init?.method === 'PUT') {
        return Promise.resolve(
          reply({
            policy: { ...OFF_POLICY, revision: 2 },
            inFlightOrders: [],
            outstandingOrders: [],
            itemsRefreshError: true,
            canEdit: true,
          }),
        );
      }
      if (path.includes('/auto-order-policy')) {
        return Promise.resolve(reply({
          policy: { ...OFF_POLICY, enabled: true, approvedItems: ['stickermule:71046032'], maxPerOrderCents: 35000, maxMonthlyCents: 60000, revision: 1 },
          items: [],
          itemsLoadError: true,
          inFlightOrders: [],
          outstandingOrders: [],
          canEdit: true,
        }));
      }
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [] }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role: 'admin' });
    expect(await screen.findByText(/item catalog could not load right now/i)).toBeInTheDocument();
    // Owner can still turn auto-reorder OFF while catalog is unavailable.
    fireEvent.click(screen.getByLabelText(/Robot may reorder approved Sticker Mule items/));
    fireEvent.click(screen.getByRole('button', { name: 'Save Sticker Mule settings' }));
    await waitFor(() => expect(screen.getByText('Off')).toBeInTheDocument());
    // After saving Off with itemsRefreshError (no fresh items), turning ON stays blocked until reloaded.
    expect(screen.getByLabelText(/Robot may reorder approved Sticker Mule items/)).toBeDisabled();
  });

  it('shows read-only view with no Save button for non-owner admin (canEdit false)', async () => {
    const fetchMock = vi.fn((url) => {
      const path = String(url);
      if (path.includes('/auto-order-policy')) {
        return Promise.resolve(reply({ policy: OFF_POLICY, items: SAMPLE_ITEMS, canEdit: false }));
      }
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [] }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role: 'admin' });
    expect(await screen.findByText(/only the owner account can change/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Sticker Mule settings' })).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Robot may reorder approved Sticker Mule items/)).toBeDisabled();
  });

  it('commits saved switch state and keeps existing items when post-save catalog refresh fails', async () => {
    const fetchMock = vi.fn((url, init) => {
      const path = String(url);
      if (path.includes('/auto-order-policy') && init?.method === 'PUT') {
        return Promise.resolve(
          reply({
            policy: {
              enabled: true,
              approvedItems: ['stickermule:71046032'],
              maxPerOrderCents: 35000,
              maxMonthlyCents: 60000,
              revision: 1,
              updatedAt: '2026-11-28T07:35:00.000Z',
              updatedBy: 'admin-1',
              invalid: false,
            },
            inFlightOrders: [],
            outstandingOrders: [],
            itemsRefreshError: true,
            canEdit: true,
          }),
        );
      }
      if (path.includes('/auto-order-policy')) {
        return Promise.resolve(reply({ policy: OFF_POLICY, items: SAMPLE_ITEMS, inFlightOrders: [], outstandingOrders: [], canEdit: true }));
      }
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [] }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role: 'admin' });
    await screen.findByText('Off');
    fireEvent.click(screen.getByLabelText(/Robot may reorder approved Sticker Mule items/));
    fireEvent.change(screen.getByLabelText(/Per-order limit/), { target: { value: '350.00' } });
    fireEvent.change(screen.getByLabelText(/Monthly limit/), { target: { value: '600' } });
    fireEvent.click(screen.getByLabelText('Yard sign sticker 4x5'));
    fireEvent.click(screen.getByRole('button', { name: 'Save Sticker Mule settings' }));

    await waitFor(() => expect(screen.getByText('On')).toBeInTheDocument());
    expect(screen.getByText(/item list could not refresh/i)).toBeInTheDocument();
    expect(screen.getByLabelText('Yard sign sticker 4x5')).toBeChecked();
  });

  it('technician never sees the Sticker Mule card and never requests /auto-order-policy', async () => {
    const fetchMock = vi.fn((url) => {
      const path = String(url);
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [] }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role: 'technician' });
    await screen.findByText('Restock requests');
    expect(screen.queryByTestId('stickermule-auto-order-card')).not.toBeInTheDocument();
    expect(screen.queryByText('Sticker Mule auto-reorder')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auto-order-policy'))).toBe(false);
  });
});
