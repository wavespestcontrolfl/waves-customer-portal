// @vitest-environment jsdom
// PR 1 (Order screen): Sticker Mule auto-reorder card was removed from the
// Order tab (PR 3 deletes the remaining robot code). Keep the pure parser
// test intact while verifying the card no longer mounts or fetches on Order.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import InventoryPage from './InventoryPage';
import { parseDollarsToCents } from '../../components/admin/StickerMuleAutoOrderCard';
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
  it('parseDollarsToCents converts decimal strings cleanly to integer cents without float drift', () => {
    expect(parseDollarsToCents('')).toEqual({ ok: true, cents: null });
    expect(parseDollarsToCents('350')).toEqual({ ok: true, cents: 35000 });
    expect(parseDollarsToCents('19.99')).toEqual({ ok: true, cents: 1999 });
    expect(parseDollarsToCents('$600.5')).toEqual({ ok: true, cents: 60050 });
    expect(parseDollarsToCents('0.50').ok).toBe(false);
    expect(parseDollarsToCents('abc').ok).toBe(false);
    expect(parseDollarsToCents('12.345').ok).toBe(false);
  });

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
