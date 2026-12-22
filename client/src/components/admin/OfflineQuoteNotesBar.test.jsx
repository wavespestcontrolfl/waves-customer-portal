// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import OfflineQuoteNotesBar from './OfflineQuoteNotesBar';
import MobilePaymentSheet from '../schedule/MobilePaymentSheet';
import { blockOfflineEnRoute, fetchScheduleWithOfflineFallback } from '../../pages/admin/dispatchOfflineSupport';
import {
  ADMIN_OFFLINE_SCHEDULE_CACHE_KEY,
  TECH_OFFLINE_ONSITE_KEY,
  clearStaffDeviceData,
  etDateString,
} from '../../lib/adminAuth';
import { allowedOfflineScheduleDates, saveOfflineScheduleSnapshot } from '../../lib/adminOfflineCore';
import { queueOfflineOnSite } from '../../pages/tech/offlineOnSite';
import { accessLinesOf } from '../../lib/schedule-access';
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
  useCanHandleBilling: () => true,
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
  it('captures customer notes offline with zero price math and hands them over without an address lookup', () => {
    setNavigatorOnline(false);
    const onLoadNote = vi.fn();

    render(
      <OfflineQuoteNotesBar
        form={{
          customerName: 'Sam Neighbor',
          customerPhone: '941-555-0188',
          customerEmail: '',
          address: '220 Oak Rd, Bradenton, FL 34203',
          svcPest: true,
          svcOnetimePest: true,
          svcWdo: true,
          svcRodentBait: true,
          notes: 'Gate on left side',
        }}
        onLoadNote={onLoadNote}
      />,
    );

    expect(screen.getByTestId('offline-quote-notes-bar')).toHaveTextContent('Offline mode');
    fireEvent.click(screen.getByRole('button', { name: 'Save offline note' }));
    expect(screen.getByTestId('offline-quote-note-row')).toHaveTextContent('Sam Neighbor');
    expect(screen.getByTestId('offline-quote-note-row')).toHaveTextContent('General Pest, WDO Inspection, Rodent Bait, One-time Pest');

    fireEvent.click(screen.getByRole('button', { name: 'Load into quote' }));
    expect(onLoadNote).toHaveBeenCalledTimes(1);
    expect(onLoadNote).toHaveBeenCalledWith({
      customerName: 'Sam Neighbor',
      customerPhone: '941-555-0188',
      customerEmail: '',
      address: '220 Oak Rd, Bradenton, FL 34203',
      svcPest: true,
      svcOnetimePest: true,
      svcWdo: true,
      svcRodentBait: true,
      notes: 'Gate on left side',
    }, '');

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByTestId('offline-quote-note-row')).toBeNull();
  });
});

describe('Offline Core Mode hard blocks and schedule snapshot fallback', () => {
  it('blocks En Route alerts offline without making a network request', () => {
    setNavigatorOnline(false);
    const notify = vi.fn();
    expect(blockOfflineEnRoute(notify)).toBe(true);
    expect(notify).toHaveBeenCalledWith(expect.stringMatching(/Offline.*On my way/i), {
      title: 'Offline', confirmLabel: 'OK', cancelLabel: null,
    });
    expect(adminFetch).not.toHaveBeenCalled();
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

  it('falls back to cached today schedule stops and propertyAlerts gate codes on network failure', async () => {
    const today = etDateString(Date.now());
    saveOfflineScheduleSnapshot({
      staffId: 'admin-1',
      role: 'admin',
      date: today,
      scheduleData: {
        date: today,
        services: [{
          id: 'stop-1',
          customerName: 'Cached Stop',
          status: 'pending',
          propertyAlerts: [{ type: 'gate', text: 'Gate: #2468' }],
        }],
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
    expect(accessLinesOf(res.scheduleData.services[0])).toMatchObject([{ label: 'Gate', value: '#2468' }]);
  });

  it('rejects late schedule snapshot writes if the staff session clears or signs out while in flight', async () => {
    const today = etDateString(Date.now());
    let release;
    const pending = new Promise((resolve) => { release = resolve; });

    const run = fetchScheduleWithOfflineFallback({
      date: today,
      staffId: 'admin-1',
      role: 'admin',
      loadLive: () => pending,
    });

    // Simulate MFA/401 clearStaffDeviceData() even while token stays in storage.
    clearStaffDeviceData();
    release([
      { date: today, services: [{ id: 'stop-late', customerName: 'Private Stop' }], techSummary: [] },
      { products: [] },
    ]);

    const res = await run;
    expect(res.sessionEnded).toBe(true);
    expect(localStorage.getItem(ADMIN_OFFLINE_SCHEDULE_CACHE_KEY)).toBeNull();
  });

  it('preserves today queued offline On site arrivals when viewing tomorrow on Schedule', async () => {
    const [today, tomorrow] = allowedOfflineScheduleDates(Date.now());
    queueOfflineOnSite({ techId: 'admin-1', date: today, serviceId: 'svc-today-1' });

    await fetchScheduleWithOfflineFallback({
      date: tomorrow,
      staffId: 'admin-1',
      role: 'admin',
      loadLive: async () => [
        { date: tomorrow, services: [{ id: 'svc-tomorrow-1', status: 'pending' }], techSummary: [] },
        { products: [] },
      ],
    });

    expect(localStorage.getItem(TECH_OFFLINE_ONSITE_KEY)).toContain('svc-today-1');
  });

  it('accepts a silent same-session JWT renewal while a schedule load is in flight', async () => {
    const makeJwt = (sig) => {
      const enc = (v) => btoa(JSON.stringify(v)).replace(/=+$/, '');
      return `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({
        technicianId: 'admin-1',
        role: 'admin',
        type: 'access',
        tokenVersion: 1,
        mfa: true,
        exp: Math.floor(Date.now() / 1000) + 3600,
      })}.${sig}`;
    };
    const today = etDateString(Date.now());
    localStorage.setItem('waves_admin_token', makeJwt('sig-old'));
    let release;
    const pending = new Promise((resolve) => { release = resolve; });

    const run = fetchScheduleWithOfflineFallback({
      date: today,
      staffId: 'admin-1',
      role: 'admin',
      loadLive: () => pending,
    });

    // Silent token renewal for the exact same staff session while request is pending.
    localStorage.setItem('waves_admin_token', makeJwt('sig-renewed'));
    release([
      { date: today, services: [{ id: 'stop-renewed', status: 'pending' }], techSummary: [] },
      { products: [] },
    ]);

    const res = await run;
    expect(res.sessionEnded).toBe(false);
    expect(res.scheduleData.services[0].id).toBe('stop-renewed');
    expect(localStorage.getItem(ADMIN_OFFLINE_SCHEDULE_CACHE_KEY)).toContain('stop-renewed');
  });

  it('accepts verified sessions when optional waves_admin_user is absent from storage', async () => {
    const today = etDateString(Date.now());
    localStorage.removeItem('waves_admin_user');
    const res = await fetchScheduleWithOfflineFallback({
      date: today,
      staffId: 'admin-1',
      role: 'admin',
      loadLive: async () => [
        { date: today, services: [{ id: 'stop-no-profile-cache', status: 'pending' }], techSummary: [] },
        { products: [] },
      ],
    });
    expect(res.sessionEnded).toBe(false);
    expect(res.scheduleData.services[0].id).toBe('stop-no-profile-cache');
  });
});
