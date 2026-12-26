// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

const m = vi.hoisted(() => ({ native: true, permission: vi.fn(), request: vi.fn(), get: vi.fn(), put: vi.fn() }));
vi.mock('../../native/nativePush', () => ({
  isNativeApp: () => m.native, nativePushPermissionState: m.permission, requestNativePushPermission: m.request, nativePushConnectionState: vi.fn(),
}));
vi.mock('../../native/appRating', () => ({ pageBusy: () => false }));
vi.mock('../BiometricGate', () => ({ useBiometricLock: () => false }));
vi.mock('../../utils/api', () => ({ default: { getNotificationPrefs: m.get, updateNotificationPrefs: m.put } }));

import AppAlertsInvite from './AppAlertsInvite';
import { APP_ALERTS_ALLOWED_EVENT } from '../../native/appAlerts';

const PREFS = {
  appPreferencesAvailable: true, pushEnabled: true, visitChannelsChosen: ['enRouteChannel'],
  appointmentConfirmationChannel: 'sms', serviceReminder72hChannel: 'sms', serviceReminder24hChannel: 'both',
  enRouteChannel: 'sms', techArrivedChannel: 'push', serviceCompleteChannel: 'sms', requestChannel: 'email', paymentConfirmationChannel: 'sms',
};
const BEFORE = { appointmentConfirmationChannel: 'sms', serviceReminder72hChannel: 'sms', serviceReminder24hChannel: 'both', serviceCompleteChannel: 'sms', requestChannel: 'email' };
const MOVED = Object.fromEntries(Object.keys(BEFORE).map((key) => [key, 'push']));

const settle = (ms = 1300) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async (props = {}) => { render(<AppAlertsInvite customerId="c1" quiet {...props} />); await settle(); };
const tap = async (name) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); }); };

beforeEach(() => {
  vi.useFakeTimers();
  window.scrollTo = vi.fn();
  vi.clearAllMocks();
  localStorage.clear();
  m.native = true;
  m.permission.mockResolvedValue('prompt');
  m.request.mockResolvedValue('granted');
  m.get.mockResolvedValue(PREFS);
  m.put.mockResolvedValue({});
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('AppAlertsInvite', () => {
  it('shows our screen first and raises the phone pop-up only after Turn on alerts', async () => {
    await show();
    expect(screen.getByRole('dialog', { name: 'Know when we’re coming' })).toBeInTheDocument();
    expect(m.request).not.toHaveBeenCalled();
    await tap('Turn on alerts');
    expect(m.request).toHaveBeenCalledTimes(1);
  });

  it('moves the untouched visit updates to the app, never a channel the customer chose or a billing one', async () => {
    await show();
    await tap('Turn on alerts');
    expect(m.put).toHaveBeenCalledTimes(1);
    expect(m.put).toHaveBeenCalledWith(MOVED);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Visit updates now come in the app.');
  });

  it('Keep texts puts every moved update back as it was', async () => {
    await show();
    await tap('Turn on alerts');
    await tap('Keep texts');
    expect(m.put).toHaveBeenLastCalledWith(BEFORE);
    expect(screen.queryByRole('button', { name: 'Keep texts' })).toBeNull();
  });

  it('changes nothing when the customer taps Don’t Allow', async () => {
    m.request.mockResolvedValue('denied');
    await show();
    await tap('Turn on alerts');
    expect(m.put).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the screen open with an error when the phone or the save fails', async () => {
    m.put.mockRejectedValue(new Error('409'));
    await show();
    await tap('Turn on alerts');
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Visit updates now come in the app.')).toBeNull();
  });

  it('Not now changes nothing and asks again after 30 days', async () => {
    await show();
    await tap('Not now');
    expect(m.request).not.toHaveBeenCalled();
    expect(m.put).not.toHaveBeenCalled();
    cleanup();
    await show();
    expect(screen.queryByRole('dialog')).toBeNull();
    cleanup();
    vi.setSystemTime(Date.now() + 31 * 86400000);
    await show();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('asks an existing customer who already allowed alerts but still gets texts', async () => {
    m.permission.mockResolvedValue('granted');
    await show();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it.each([
    ['alerts were refused on this phone', () => m.permission.mockResolvedValue('denied')],
    ['the server switch is off', () => m.get.mockResolvedValue({ ...PREFS, visitChannelsChosen: undefined })],
    ['app notifications are turned off for the account', () => m.get.mockResolvedValue({ ...PREFS, pushEnabled: false })],
    ['every update is already in the app or chosen', () => m.get.mockResolvedValue({ ...PREFS, ...MOVED })],
    ['this is the website', () => { m.native = false; }],
    ['the settings could not be read', () => m.get.mockRejectedValue(new Error('offline'))],
  ])('does not ask when %s', async (_name, arrange) => {
    arrange();
    await show();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('waits until Home is quiet', async () => {
    await show({ quiet: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('says what will move before moving anything when alerts are allowed from the bell', async () => {
    await show({ quiet: false });
    await act(async () => { window.dispatchEvent(new Event(APP_ALERTS_ALLOWED_EVENT)); });
    expect(screen.getByRole('dialog')).toHaveTextContent('here instead of by text');
    expect(m.put).not.toHaveBeenCalled();
    await tap('Turn on alerts');
    expect(m.put).toHaveBeenCalledWith(MOVED);
  });
});
