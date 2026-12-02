// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OfflineQuoteNotesBar from './OfflineQuoteNotesBar';
import MobilePaymentSheet from '../schedule/MobilePaymentSheet';
import { blockOfflineEnRoute, fetchScheduleWithOfflineFallback } from '../../pages/admin/dispatchOfflineSupport';
import { etDateString } from '../../lib/adminAuth';
import { saveOfflineScheduleSnapshot } from '../../lib/adminOfflineCore';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({
  adminFetch: vi.fn(),
  adminLoginUrl: () => '/admin/login',
}));

vi.mock('../../lib/tapToPay', () => ({
  launchTapToPay: vi.fn(),
}));

vi.mock('../../hooks/useStaffRole', () => ({
  useIsStaffAdmin: () => true,
}));

function setNavigatorOnline(value) {
  Object.defineProperty(window.navigator, 'onLine', { configurable: true, value });
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'tok-test');
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
  setNavigatorOnline(true);
  adminFetch.mockReset();
});

afterEach(() => {
  cleanup();
  setNavigatorOnline(true);
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('OfflineQuoteNotesBar', () => {
  it('captures customer notes offline with zero price math and loads them back into the form', () => {
    setNavigatorOnline(false);
    const setForm = vi.fn();
    const pendingAutoLookupRef = { current: '' };

    render(
      <OfflineQuoteNotesBar
        form={{
          customerName: 'Sam Neighbor',
          customerPhone: '941-555-0188',
          customerEmail: 'sam@example.invalid',
          address: '220 Oak Rd, Bradenton, FL 34203',
          svcPest: true,
          svcMosquito: true,
          notes: 'Gate on left side',
        }}
        setForm={setForm}
        pendingAutoLookupRef={pendingAutoLookupRef}
      />,
    );

    expect(screen.getByTestId('offline-quote-notes-bar')).toHaveTextContent('Offline mode');
    fireEvent.click(screen.getByRole('button', { name: 'Save offline note' }));
    expect(screen.getByTestId('offline-quote-note-row')).toHaveTextContent('Sam Neighbor');
    expect(screen.getByTestId('offline-quote-note-row')).toHaveTextContent('General Pest, Mosquito');

    fireEvent.click(screen.getByRole('button', { name: 'Load into quote' }));
    expect(setForm).toHaveBeenCalledTimes(1);
    const updater = setForm.mock.calls[0][0];
    const next = updater({ customerName: '', address: '', svcPest: false, svcMosquito: false, notes: '' });
    expect(next).toMatchObject({
      customerName: 'Sam Neighbor',
      address: '220 Oak Rd, Bradenton, FL 34203',
      svcPest: true,
      svcMosquito: true,
      notes: 'Gate on left side',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByTestId('offline-quote-note-row')).toBeNull();
  });
});

describe('Offline Core Mode hard blocks and schedule snapshot fallback', () => {
  it('blocks En Route alerts offline without making a network request', () => {
    setNavigatorOnline(false);
    const alertSpy = vi.spyOn(window, 'alert').mockImplementation(() => {});
    expect(blockOfflineEnRoute()).toBe(true);
    expect(alertSpy).toHaveBeenCalledWith(expect.stringMatching(/Offline.*On my way/i));
  });

  it('disables Tap to Pay and card tenders on MobilePaymentSheet when offline', () => {
    setNavigatorOnline(false);
    render(
      <MobilePaymentSheet
        service={{ id: 'svc-1', customerName: 'Test' }}
        invoiceId="inv-1"
        invoiceToken="tok-1"
        amount={75}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByTestId('payment-offline-block')).toHaveTextContent(/Offline.*card charges and Tap to Pay/i);
    expect(screen.getByRole('button', { name: /Tap to Pay on iPhone/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Card on File/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Invoice/i })).toBeDisabled();
  });

  it('falls back to cached today schedule stops and gate codes on network failure', async () => {
    const today = etDateString(Date.now());
    saveOfflineScheduleSnapshot({
      staffId: 'admin-1',
      role: 'admin',
      date: today,
      scheduleData: {
        date: today,
        services: [{ id: 'stop-1', customerName: 'Cached Stop', gateCode: '#2468', status: 'pending' }],
        techSummary: [],
      },
    });
    setNavigatorOnline(false);
    adminFetch.mockRejectedValue(new TypeError('Failed to fetch'));

    const res = await fetchScheduleWithOfflineFallback({
      date: today,
      staffId: 'admin-1',
      role: 'admin',
      loadLive: () => Promise.all([
        adminFetch(`/admin/schedule?date=${today}`),
        adminFetch('/admin/dispatch/products/catalog'),
      ]),
    });
    expect(res.offlineSnapshotAt).toBeTruthy();
    expect(res.scheduleData.services[0]).toMatchObject({ id: 'stop-1', gateCode: '#2468' });
  });
});
