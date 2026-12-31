// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ started: [],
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
vi.mock('../native/wavesAdminSaveCard', async (original) => ({ ...await original(), registerSaveCardRelay: () => { mocks.started.push('card relay'); return () => {}; } }));
vi.mock('../native/wavesAdminGlassesPass', () => ({ keepGlassesPass: () => { mocks.started.push('glasses pass'); return () => {}; } }));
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

function renderShell(initialPath = '/admin/dispatch?tab=schedule', recording = false) {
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

describe('AdminLayoutV2 — what the iPhone app starts', () => {
  it.each([['admin', ['card relay', 'glasses pass']], ['technician', ['glasses pass']]])('for the %s role', async (role, started) => {
    mocks.started.length = 0;
    adminFetch.mockResolvedValue({ id: 'tech-1', name: 'Fixture', role });
    renderShell('/admin/dispatch');
    await vi.waitFor(() => expect([...new Set(mocks.started)].sort()).toEqual(started));
  });
});

describe('AdminLayoutV2 — arrival alert tap protection', () => {
  it('offers touch-sized Open and Dismiss while busy and dismisses without navigating', async () => {
    mocks.fieldBusy = true;
    renderShell('/admin/dispatch');
    expect(await screen.findByTestId('loc-probe')).toHaveTextContent('/admin/dispatch');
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
    expect(screen.getByTestId('loc-probe')).toHaveTextContent(/^\/admin\/dispatch$/);
  });

  it('holds 1 pending alert banner during active dictation or fieldBusy and opens it when ready', async () => {
    renderShell('/admin/dispatch?tab=schedule', true);
    expect(await screen.findByTestId('loc-probe')).toHaveTextContent('/admin/dispatch?tab=schedule');
    act(() => { mocks.alertTapHandler('/admin/dispatch?date=2026-12-24&appointment=stop-b&alert=arrival'); });
    // Active recording is preserved and tap is held in banner (never dropped).
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/admin/dispatch?tab=schedule');
    expect(screen.getByTestId('pending-arrival-alert-banner')).toHaveTextContent(/Arrival alert waiting/i);
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/admin/dispatch?tab=schedule');

    // Once recording ends (simulated via fieldBusy toggle on clean non-recording shell), Open navigates cleanly.
    cleanup();
    mocks.fieldBusy = true;
    const busyView = renderShell('/admin/dispatch?tab=schedule', false);
    expect(await screen.findByTestId('loc-probe')).toHaveTextContent('/admin/dispatch?tab=schedule');
    act(() => { mocks.alertTapHandler('/admin/dispatch?date=2026-12-24&appointment=stop-b&alert=arrival'); });
    expect(screen.getByTestId('pending-arrival-alert-banner')).toBeInTheDocument();
    mocks.fieldBusy = false;
    busyView.rerender(
      <MemoryRouter initialEntries={['/admin/dispatch?tab=schedule']}>
        <Routes>
          <Route path="/admin/*" element={<AdminLayoutV2 />}>
            <Route path="*" element={<LocationProbe recording={false} />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(screen.getByTestId('loc-probe')).toHaveTextContent('/admin/dispatch?date=2026-12-24&appointment=stop-b&alert=arrival');
    expect(screen.queryByTestId('pending-arrival-alert-banner')).not.toBeInTheDocument();
  });
});
