// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const platformState = vi.hoisted(() => ({ platform: 'ios', listeners: [], hasSession: true }));

vi.mock('../native/platform', () => ({
  isNativeApp: () => true,
  hasSessionToken: () => platformState.hasSession,
  nativePlatform: () => platformState.platform,
}));
vi.mock('../native/biometric', () => ({
  NEEDS_PHONE_CODE: 'needs-phone-code',
  authenticateBiometric: vi.fn(() => new Promise(() => {})),
}));
vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (name, fn) => {
      if (name === 'appStateChange') platformState.listeners.push(fn);
      return { remove: vi.fn() };
    }),
    minimizeApp: vi.fn(async () => {}),
    exitApp: vi.fn(async () => {}),
  },
}));

import BiometricGate, { UNLOCK_GRACE_MS, UNLOCK_GRACE_STORAGE_KEY } from './BiometricGate';
import CustomerDialogHost, { showCustomerAlert } from './brand/CustomerDialogHost';
import { handleAndroidBackButton, _resetNativeBackButtonForTests } from '../native/nativeBackButton';

beforeEach(async () => {
  sessionStorage.clear();
  platformState.platform = 'ios';
  platformState.hasSession = true;
  platformState.listeners.length = 0;
  const { authenticateBiometric } = await import('../native/biometric');
  authenticateBiometric.mockReset();
  authenticateBiometric.mockImplementation(() => new Promise(() => {}));
  Object.defineProperty(window, 'scrollTo', { value: vi.fn(), writable: true });
});

afterEach(() => {
  cleanup();
  _resetNativeBackButtonForTests();
  vi.useRealTimers();
});

it('makes account content inert and suppresses portaled customer dialogs while locked', () => {
  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
      <CustomerDialogHost />
    </BiometricGate>,
  );

  showCustomerAlert('Background request finished.');

  const lock = screen.getByRole('dialog', { name: /Waves is locked/i });
  expect(lock).toBeInTheDocument();
  expect(screen.getByTestId('account-content').parentElement).toHaveAttribute('aria-hidden', 'true');
  expect(screen.queryByText('Background request finished.')).not.toBeInTheDocument();
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
});

it('keeps the lock and offers the phone code sign-in when Face ID cannot run', async () => {
  const { authenticateBiometric } = await import('../native/biometric');
  authenticateBiometric.mockImplementationOnce(async () => 'needs-phone-code');
  const assign = vi.fn();
  Object.defineProperty(window, 'location', { value: { ...window.location, assign }, writable: true });
  localStorage.setItem('waves_token', 't');
  localStorage.setItem('waves_refresh_token', 'r');
  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
    </BiometricGate>,
  );
  const btn = await screen.findByRole('button', { name: 'Sign in with a text code' });
  expect(screen.getByRole('dialog', { name: /Sign in with a text code/i })).toBeInTheDocument();
  expect(screen.getByTestId('account-content').parentElement).toHaveAttribute('aria-hidden', 'true');
  fireEvent.click(btn);
  await vi.waitFor(() => expect(assign).toHaveBeenCalledWith('/login'));
  expect(localStorage.getItem('waves_token')).toBeNull();
  expect(localStorage.getItem('waves_refresh_token')).toBeNull();
});

it('says when the check failed, by the phone\'s own name for it, and clears it on the next try', async () => {
  const { authenticateBiometric } = await import('../native/biometric');
  authenticateBiometric.mockImplementationOnce(async () => false);
  render(<BiometricGate><div>Private account details</div></BiometricGate>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Face ID didn’t work. Try again.');
  fireEvent.click(screen.getByRole('button', { name: 'Unlock' }));
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  cleanup();

  platformState.platform = 'android';
  authenticateBiometric.mockImplementationOnce(async () => false);
  render(<BiometricGate><div>Private account details</div></BiometricGate>);
  expect(await screen.findByRole('alert')).toHaveTextContent('Phone unlock didn’t work. Try again.');
});

it('uses platform-accurate lock copy on Android instead of hardcoding Face ID', () => {
  platformState.platform = 'android';
  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
    </BiometricGate>,
  );
  const dialog = screen.getByRole('dialog');
  expect(dialog).toHaveAttribute('aria-label', 'Waves is locked. Unlock to view your account.');
  expect(dialog.getAttribute('aria-label')).not.toMatch(/Face ID/i);
});

it('covers on background but skips re-prompting within the 5-minute grace window, then re-prompts after it expires', async () => {
  vi.useFakeTimers();
  const { authenticateBiometric } = await import('../native/biometric');
  authenticateBiometric.mockResolvedValue(true);

  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
    </BiometricGate>,
  );

  // Initial launch unlock runs once.
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(authenticateBiometric).toHaveBeenCalledTimes(1);

  // Move past the 700ms prompt-dismiss suppression window, stay inside the 5-minute grace period.
  await vi.advanceTimersByTimeAsync(1500);
  platformState.listeners.forEach((fn) => fn({ isActive: false }));
  await vi.waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());

  // Returning within 5 minutes clears the privacy cover without re-prompting.
  await vi.advanceTimersByTimeAsync(10_000);
  platformState.listeners.forEach((fn) => fn({ isActive: true }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(authenticateBiometric).toHaveBeenCalledTimes(1);

  // After the 5-minute grace period expires, a background/foreground cycle re-prompts.
  await vi.advanceTimersByTimeAsync(UNLOCK_GRACE_MS + 1000);
  platformState.listeners.forEach((fn) => fn({ isActive: false }));
  await vi.waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());
  platformState.listeners.forEach((fn) => fn({ isActive: true }));
  await vi.waitFor(() => expect(authenticateBiometric).toHaveBeenCalledTimes(2));
});

it('expires biometric grace and re-prompts when the device clock moves backward', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
  const { authenticateBiometric } = await import('../native/biometric');
  authenticateBiometric.mockResolvedValue(true);

  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
    </BiometricGate>,
  );

  await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(authenticateBiometric).toHaveBeenCalledTimes(1);

  // Advance past the 700ms prompt-dismiss suppression window, lock on background,
  // then roll the wall clock backward before returning to foreground.
  await vi.advanceTimersByTimeAsync(1500);
  platformState.listeners.forEach((fn) => fn({ isActive: false }));
  await vi.waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());

  vi.setSystemTime(new Date('2026-11-27T11:55:00Z'));
  platformState.listeners.forEach((fn) => fn({ isActive: true }));
  await vi.waitFor(() => expect(authenticateBiometric).toHaveBeenCalledTimes(2));
});

it('prevents a backward wall-clock adjustment from reviving an expired grace window', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-27T12:00:00Z'));
  const { authenticateBiometric } = await import('../native/biometric');
  authenticateBiometric.mockResolvedValue(true);

  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
    </BiometricGate>,
  );

  await vi.waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(authenticateBiometric).toHaveBeenCalledTimes(1);

  // Advance 10 minutes (past the 5-minute grace window on both wall & monotonic clocks).
  await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
  platformState.listeners.forEach((fn) => fn({ isActive: false }));
  await vi.waitFor(() => expect(screen.getByRole('dialog')).toBeInTheDocument());

  // Move wall clock backward into the original 5-minute window (12:02, +2 min after unlock).
  // Monotonic elapsed time is still 10 minutes, so the lock MUST re-prompt.
  vi.setSystemTime(new Date('2026-11-27T12:02:00Z'));
  platformState.listeners.forEach((fn) => fn({ isActive: true }));
  await vi.waitFor(() => expect(authenticateBiometric).toHaveBeenCalledTimes(2));
});

it('minimizes the app on Android Back while locked instead of dismissing the lock', async () => {
  platformState.platform = 'android';
  const { App } = await import('@capacitor/app');
  App.minimizeApp.mockClear();

  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
    </BiometricGate>,
  );
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  const result = await handleAndroidBackButton({ canGoBack: true }, App);
  expect(result).toBe('handled');
  await vi.waitFor(() => expect(App.minimizeApp).toHaveBeenCalledTimes(1));
  expect(screen.getByRole('dialog')).toBeInTheDocument();
});

it('renders the transparent cutout UI logo instead of the opaque square PWA icon tile', () => {
  render(
    <BiometricGate>
      <div data-testid="account-content">Private account details</div>
    </BiometricGate>,
  );

  const lock = screen.getByRole('dialog', { name: /Waves is locked/i });
  const logo = lock.querySelector('img');
  expect(logo).toBeInTheDocument();
  expect(logo).toHaveAttribute('src', '/waves-logo-ui.png');
  expect(logo).not.toHaveAttribute('src', '/waves-logo-512.png');
});

it('preserves unlocked state across an in-session reload within 5 minutes, but fails closed when expired, rolled back, or signed out', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-15T12:00:00Z'));
  const { authenticateBiometric } = await import('../native/biometric');
  authenticateBiometric.mockResolvedValue(true);

  // Fresh in-session grace timestamp (2 min old) skips re-prompting on reload.
  sessionStorage.setItem(UNLOCK_GRACE_STORAGE_KEY, JSON.stringify({ wall: Date.now() - 2 * 60 * 1000 }));
  const first = render(<BiometricGate><div>Account</div></BiometricGate>);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  expect(authenticateBiometric).not.toHaveBeenCalled();
  first.unmount();

  // Expired timestamp (>5 min) initializes locked and clears storage.
  sessionStorage.setItem(UNLOCK_GRACE_STORAGE_KEY, JSON.stringify({ wall: Date.now() - UNLOCK_GRACE_MS - 1000 }));
  authenticateBiometric.mockImplementationOnce(() => new Promise(() => {}));
  const second = render(<BiometricGate><div>Account</div></BiometricGate>);
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(sessionStorage.getItem(UNLOCK_GRACE_STORAGE_KEY)).toBeNull();
  second.unmount();

  // Clock rollback (saved timestamp in the future) initializes locked and clears storage.
  sessionStorage.setItem(UNLOCK_GRACE_STORAGE_KEY, JSON.stringify({ wall: Date.now() + 60_000 }));
  authenticateBiometric.mockImplementationOnce(() => new Promise(() => {}));
  const third = render(<BiometricGate><div>Account</div></BiometricGate>);
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  expect(sessionStorage.getItem(UNLOCK_GRACE_STORAGE_KEY)).toBeNull();
  third.unmount();

  // Missing session token clears any persisted grace timestamp immediately.
  sessionStorage.setItem(UNLOCK_GRACE_STORAGE_KEY, JSON.stringify({ wall: Date.now() - 1000 }));
  platformState.hasSession = false;
  const fourth = render(<BiometricGate><div>Public page</div></BiometricGate>);
  expect(sessionStorage.getItem(UNLOCK_GRACE_STORAGE_KEY)).toBeNull();
  fourth.unmount();
});

it('removes an async @capacitor/app listener when unmounted before addListener resolves', async () => {
  const { App } = await import('@capacitor/app');
  let resolveListener;
  const remove = vi.fn();
  App.addListener.mockImplementationOnce(() => new Promise((resolve) => { resolveListener = resolve; }));

  const { unmount } = render(<BiometricGate><div>Account</div></BiometricGate>);
  await vi.waitFor(() => expect(resolveListener).toBeTypeOf('function'));
  unmount();
  resolveListener({ remove });
  await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(1));
});
