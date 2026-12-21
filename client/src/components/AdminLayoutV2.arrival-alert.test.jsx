// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  alertTapHandler: null,
  fieldBusy: false,
}));

vi.mock('../hooks/useIsMobile', () => ({ default: () => true }));
vi.mock('../hooks/useFeatureFlag', () => ({
  refetchFlags: vi.fn(() => Promise.resolve()),
  useFeatureFlag: vi.fn(() => false),
  useFeatureFlagReady: () => ({ enabled: true, ready: true }),
}));
vi.mock('../utils/admin-fetch', async (importOriginal) => ({
  ...(await importOriginal()),
  adminFetch: vi.fn(),
}));
vi.mock('../native/wavesAdminPush', () => ({
  registerInAppPush: () => () => {},
  releaseInAppPush: vi.fn(async () => {}),
  onInAppAlertTap: (fn) => { mocks.alertTapHandler = fn; return () => { mocks.alertTapHandler = null; }; },
}));
vi.mock('../native/wavesAdminReader', () => ({ prepareInAppReader: () => () => {}, registerSaveCardRelay: () => () => {} }));
vi.mock('./tech/TechNavigationLock', () => ({ useTechNavigationLock: () => ({ navigationBusy: mocks.fieldBusy }) }));
vi.mock('./NotificationBell', () => ({ default: () => null }));
vi.mock('./tech/GlassesStatusPill', () => ({ default: () => null }));
vi.mock('./admin/GlobalCommandPalette', async () => {
  const ReactModule = await import('react');
  return { default: ReactModule.forwardRef(function PaletteMock(_props, ref) { ReactModule.useImperativeHandle(ref, () => ({ open: vi.fn() })); return null; }) };
});

import AdminLayoutV2 from './AdminLayoutV2';
import { adminFetch } from '../utils/admin-fetch';

function LocationProbe({ recording = false }) {
  const loc = useLocation();
  return (
    <div>
      <div data-testid="loc-probe">{`${loc.pathname}${loc.search}`}</div>
      {recording && <div data-testid="dictation-recording-status">Recording</div>}
    </div>
  );
}

function renderShell(initialPath = '/admin/today?visit=row%3Astop-a', recording = false) {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <Routes>
        <Route path="/admin/*" element={<AdminLayoutV2 />}>
          <Route path="*" element={<LocationProbe recording={recording} />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  mocks.alertTapHandler = null;
  mocks.fieldBusy = false;
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  const store = new Map([['waves_admin_token', 'test-token']]);
  vi.stubGlobal('localStorage', {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
    key: (i) => [...store.keys()][i] ?? null,
    get length() { return store.size; },
  });
  adminFetch.mockResolvedValue({ id: 'tech-1', name: 'Fixture Admin', role: 'admin' });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AdminLayoutV2 — arrival alert tap protection & merge', () => {
  it('merges ?alertVisit= onto /admin/today?visit=row:stop-a without unmounting the active stop', async () => {
    renderShell('/admin/today?visit=row%3Astop-a', false);
    expect(await screen.findByTestId('loc-probe')).toHaveTextContent('/admin/today?visit=row%3Astop-a');
    act(() => { mocks.alertTapHandler('/admin/today?alertVisit=stop-b'); });
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/admin/today?visit=row%3Astop-a&alertVisit=stop-b');
  });

  it('offers touch-sized Open and Dismiss while busy and dismisses without navigating', async () => {
    mocks.fieldBusy = true;
    renderShell('/admin/today');
    expect(await screen.findByTestId('loc-probe')).toHaveTextContent('/admin/today');
    act(() => { mocks.alertTapHandler('/admin/schedule'); });

    const banner = screen.getByTestId('pending-arrival-alert-banner');
    expect(banner).toHaveTextContent(/Notification waiting/i);
    const open = within(banner).getByRole('button', { name: 'Open' });
    const dismiss = within(banner).getByRole('button', { name: 'Dismiss' });
    expect(open).toHaveClass('ui-btn-primary', 'ui-control-touch');
    expect(dismiss).toHaveClass('ui-control-touch');
    expect(dismiss).not.toHaveClass('ui-btn-primary');
    fireEvent.click(dismiss);
    expect(screen.queryByTestId('pending-arrival-alert-banner')).not.toBeInTheDocument();
    expect(screen.getByTestId('loc-probe')).toHaveTextContent(/^\/admin\/today$/);
  });

  it('holds 1 pending alert banner during active dictation or fieldBusy and opens merged overlay when ready', async () => {
    renderShell('/admin/today?visit=row%3Astop-a', true);
    expect(await screen.findByTestId('loc-probe')).toHaveTextContent('/admin/today?visit=row%3Astop-a');
    act(() => { mocks.alertTapHandler('/admin/today?alertVisit=stop-b'); });
    // Active recording is preserved and tap is held in banner (never dropped).
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/admin/today?visit=row%3Astop-a');
    expect(screen.getByTestId('pending-arrival-alert-banner')).toHaveTextContent(/Arrival alert waiting/i);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/admin/today?visit=row%3Astop-a');

    // Once recording ends (simulated via fieldBusy toggle on clean non-recording shell), Open navigates cleanly.
    cleanup();
    mocks.fieldBusy = true;
    const busyView = renderShell('/admin/today?visit=row%3Astop-a', false);
    expect(await screen.findByTestId('loc-probe')).toHaveTextContent('/admin/today?visit=row%3Astop-a');
    act(() => { mocks.alertTapHandler('/admin/today?alertVisit=stop-b'); });
    expect(screen.getByTestId('pending-arrival-alert-banner')).toBeInTheDocument();
    mocks.fieldBusy = false;
    busyView.rerender(
      <MemoryRouter initialEntries={['/admin/today?visit=row%3Astop-a']}>
        <Routes>
          <Route path="/admin/*" element={<AdminLayoutV2 />}>
            <Route path="*" element={<LocationProbe recording={false} />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/admin/today?visit=row%3Astop-a&alertVisit=stop-b');
    expect(screen.queryByTestId('pending-arrival-alert-banner')).not.toBeInTheDocument();
  });
});
