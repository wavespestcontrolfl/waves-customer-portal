// @vitest-environment jsdom
// Pause-until 60-day cap (max attribute, helper note, client validation) and
// Face ID biometric lock suppression of portaled AutopayCard modals.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addETDays, etDateString } from '../../lib/timezone';
import { BiometricLockContext } from '../BiometricGate';

const mockGetAutopay = vi.fn();
const mockPauseAutopay = vi.fn();
const mockCreateSetupIntent = vi.fn();
const mockGetStripe = vi.fn();
vi.mock('../../utils/api', () => ({
  default: {
    getAutopay: (...a) => mockGetAutopay(...a),
    pauseAutopay: (...a) => mockPauseAutopay(...a),
    createSetupIntent: (...a) => mockCreateSetupIntent(...a),
  },
}));
vi.mock('../../lib/stripeLoader', () => ({ getStripe: (...a) => mockGetStripe(...a) }));

import AutopayCard from './AutopayCard';

const base = {
  state: 'active',
  autopay_enabled: true,
  next_charge_date: null,
  next_charge_amount: 89,
  monthly_rate: 89,
  payment_methods: [],
  billing_day: 1,
};

afterEach(() => {
  cleanup();
  mockGetAutopay.mockReset();
  mockPauseAutopay.mockReset();
  mockCreateSetupIntent.mockReset();
  mockGetStripe.mockReset();
});

async function openPauseModal(locked = false) {
  mockGetAutopay.mockResolvedValue(base);
  const view = render(
    <BiometricLockContext.Provider value={locked}>
      <AutopayCard customer={{}} />
    </BiometricLockContext.Provider>,
  );
  fireEvent.click(await screen.findByRole('button', { name: /Manage Auto Pay/ }));
  if (!locked) {
    fireEvent.click(await screen.findByRole('button', { name: 'Pause payments' }));
  }
  return view;
}

describe('AutopayCard pause cap & biometric lock modal gating', () => {
  it('sets min (+1 ET day), max (+60 ET days), and helper note on #autopay-pause-until', async () => {
    await openPauseModal(false);
    const input = await screen.findByLabelText('Pause until');
    expect(input).toHaveAttribute('min', etDateString(addETDays(new Date(), 1)));
    expect(input).toHaveAttribute('max', etDateString(addETDays(new Date(), 60)));
    expect(screen.getByText('Up to 60 days')).toBeInTheDocument();
  });

  it('blocks submitting a pause date beyond 60 ET days client-side without calling the API', async () => {
    await openPauseModal(false);
    const input = await screen.findByLabelText('Pause until');
    const day61 = etDateString(addETDays(new Date(), 61));
    fireEvent.change(input, { target: { value: day61 } });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));

    expect(await screen.findByText('Auto Pay can be paused for up to 60 days.')).toBeInTheDocument();
    expect(mockPauseAutopay).not.toHaveBeenCalled();
  });

  it('submits a valid pause date within 60 ET days', async () => {
    mockPauseAutopay.mockResolvedValue({ success: true });
    await openPauseModal(false);
    const input = await screen.findByLabelText('Pause until');
    const day60 = etDateString(addETDays(new Date(), 60));
    fireEvent.change(input, { target: { value: day60 } });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));

    await screen.findByRole('button', { name: /Manage Auto Pay/ });
    expect(mockPauseAutopay).toHaveBeenCalledWith(day60, null);
  });

  it('suppresses portaled modals while BiometricLockContext is locked and restores them on unlock', async () => {
    const view = await openPauseModal(false);
    expect(screen.getByRole('dialog', { name: 'Pause Auto Pay' })).toBeInTheDocument();

    view.rerender(
      <BiometricLockContext.Provider value={true}>
        <AutopayCard customer={{}} />
      </BiometricLockContext.Provider>,
    );
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    view.rerender(
      <BiometricLockContext.Provider value={false}>
        <AutopayCard customer={{}} />
      </BiometricLockContext.Provider>,
    );
    expect(screen.getByRole('dialog', { name: 'Pause Auto Pay' })).toBeInTheDocument();
  });

  it('unmounts Stripe Payment Element and resets add-card state on biometric lock during card entry', async () => {
    const unmount = vi.fn();
    const mount = vi.fn();
    const on = vi.fn((ev, cb) => { if (ev === 'ready') cb(); });
    mockGetAutopay.mockResolvedValue({ ...base, state: 'disabled', autopay_enabled: false });
    mockCreateSetupIntent.mockResolvedValue({ publishableKey: 'pk_test', clientSecret: 'seti_1', paymentMethodTypes: ['card'] });
    mockGetStripe.mockResolvedValue({ elements: () => ({ create: () => ({ mount, unmount, on }) }) });

    vi.useFakeTimers();
    try {
      const view = render(
        <BiometricLockContext.Provider value={false}>
          <AutopayCard customer={{}} />
        </BiometricLockContext.Provider>,
      );
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      fireEvent.click(screen.getByRole('button', { name: /Turn on Auto Pay/i }));
      fireEvent.click(screen.getByRole('button', { name: /Add payment method/i }));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { vi.advanceTimersByTime(150); });
      expect(mount).toHaveBeenCalledTimes(1);

      view.rerender(
        <BiometricLockContext.Provider value={true}>
          <AutopayCard customer={{}} />
        </BiometricLockContext.Provider>,
      );
      expect(unmount).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      view.rerender(
        <BiometricLockContext.Provider value={false}>
          <AutopayCard customer={{}} />
        </BiometricLockContext.Provider>,
      );
      // Cleanly back at the Add payment method trigger, never stuck on an empty Stripe mount node.
      expect(screen.getByRole('button', { name: /Add payment method/i })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts an in-flight startAddCard initialization if biometric lock engages before setup resolves', async () => {
    let resolveSetup;
    const mount = vi.fn();
    mockGetAutopay.mockResolvedValue({ ...base, state: 'disabled', autopay_enabled: false });
    mockCreateSetupIntent.mockImplementation(() => new Promise((r) => { resolveSetup = r; }));
    mockGetStripe.mockResolvedValue({ elements: () => ({ create: () => ({ mount, unmount: vi.fn(), on: vi.fn() }) }) });

    vi.useFakeTimers();
    try {
      const view = render(
        <BiometricLockContext.Provider value={false}>
          <AutopayCard customer={{}} />
        </BiometricLockContext.Provider>,
      );
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      fireEvent.click(screen.getByRole('button', { name: /Turn on Auto Pay/i }));
      fireEvent.click(screen.getByRole('button', { name: /Add payment method/i }));

      // Lock while createSetupIntent is still in flight.
      view.rerender(
        <BiometricLockContext.Provider value={true}>
          <AutopayCard customer={{}} />
        </BiometricLockContext.Provider>,
      );
      await act(async () => {
        resolveSetup({ publishableKey: 'pk_test', clientSecret: 'seti_late', paymentMethodTypes: ['card'] });
        await Promise.resolve();
        await Promise.resolve();
      });
      await act(async () => { vi.advanceTimersByTime(150); });
      expect(mount).not.toHaveBeenCalled();
      expect(mockGetStripe).not.toHaveBeenCalled();

      view.rerender(
        <BiometricLockContext.Provider value={false}>
          <AutopayCard customer={{}} />
        </BiometricLockContext.Provider>,
      );
      expect(screen.getByRole('button', { name: /Add payment method/i })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });
});
