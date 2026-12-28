// @vitest-environment jsdom
// The Sticker Mule auto-reorder card is gone from the Order tab and must not come back.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { IntelligenceBarPageDataProvider } from '../../hooks/useIntelligenceBarPageData';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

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

describe('Sticker Mule auto-order policy card removed from Order tab', () => {
  it.each([
    ['admin', 'To buy'],
    ['technician', 'My asks'],
  ])('%s never sees the Sticker Mule card and never requests /auto-order-policy', async (role, expectedHeading) => {
    const fetchMock = vi.fn((url) => {
      const path = String(url);
      if (path.includes('/restock-requests?')) return Promise.resolve(reply({ requests: [], lowStock: [] }));
      if (path.includes('/inventory/stats')) return Promise.resolve(reply({ restockRequests: { open: 0 } }));
      return Promise.resolve(reply({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    mount({ role });
    await screen.findByText(expectedHeading);
    expect(screen.queryByTestId('stickermule-auto-order-card')).not.toBeInTheDocument();
    expect(screen.queryByText('Sticker Mule auto-reorder')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/auto-order-policy'))).toBe(false);
  });
});
