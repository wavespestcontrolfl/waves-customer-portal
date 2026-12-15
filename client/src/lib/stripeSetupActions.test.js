// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  native: false,
  openExternalUrl: vi.fn(() => true),
}));

vi.mock('../native/platform', () => ({ isNativeApp: () => mocks.native }));
vi.mock('../native/nativeLinks', () => ({ openExternalUrl: mocks.openExternalUrl }));

import { redirectToSetupIntentAction } from './stripeSetupActions';

describe('redirectToSetupIntentAction', () => {
  let assign;
  let originalLocation;

  beforeEach(() => {
    mocks.native = false;
    mocks.openExternalUrl.mockClear();
    assign = vi.fn();
    originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign },
    });
  });

  afterEach(() => {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  });

  it('uses window.location.assign on web for Stripe hosted verification URLs', () => {
    const url = 'https://payments.stripe.com/microdeposit/pacs_test';
    expect(redirectToSetupIntentAction({ next_action: { verify_with_microdeposits: { hosted_verification_url: url } } })).toBe(true);
    expect(assign).toHaveBeenCalledWith(url);
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });

  it('hands cross-origin Stripe URLs to openExternalUrl inside the native app and returns false so the still-mounted form clears busy state', () => {
    mocks.native = true;
    const url = 'https://payments.stripe.com/microdeposit/pacs_test';
    expect(redirectToSetupIntentAction({ next_action: { redirect_to_url: { url } } })).toBe(false);
    expect(mocks.openExternalUrl).toHaveBeenCalledWith(url);
    expect(assign).not.toHaveBeenCalled();
  });

  it('keeps window.location.assign for same-origin URLs even in the native app', () => {
    mocks.native = true;
    const url = `${originalLocation.origin}/pay/tok-1`;
    expect(redirectToSetupIntentAction({ next_action: { redirect_to_url: { url } } })).toBe(true);
    expect(assign).toHaveBeenCalledWith(url);
    expect(mocks.openExternalUrl).not.toHaveBeenCalled();
  });
});
