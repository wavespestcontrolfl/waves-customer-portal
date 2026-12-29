// @vitest-environment jsdom
// /secure/:token for a customer whose card is only saved (the card screen, owner 2026-12-29): annual prepay, monthly
// or one-time. The page never says Auto Pay, offers a card only, and agrees to the save-only text.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import SecureAppointmentPage from './SecureAppointmentPage';
import { SAVE_ONLY_CONSENT_TEXT, SAVE_ONLY_CONSENT_VERSION } from '../lib/paymentMethodConsentText';

vi.mock('react-router-dom', () => ({ useParams: () => ({ token: 'a'.repeat(22) }), useSearchParams: () => [new URLSearchParams(), vi.fn()] }));
vi.mock('../lib/stripeLoader', () => ({
  loadStripeSdk: vi.fn(async () => () => ({
    elements: () => ({ create: () => ({ mount: vi.fn(), update: vi.fn(), on: (event, cb) => { if (event === 'ready' || event === 'change') queueMicrotask(() => cb({ complete: true, value: { type: 'card' } })); } }) }),
    retrieveSetupIntent: async () => ({ setupIntent: { status: 'requires_payment_method' } }),
    confirmSetup: async () => ({ setupIntent: { id: 'seti_1', status: 'succeeded' } }),
  })),
}));

const READY = {
  kind: 'customer', saveOnly: true, state: 'ready', firstName: 'Pat', clientSecret: 'cs_1', setupIntentId: 'seti_1',
  paymentMethodTypes: ['card'], capturedMethodType: null, publishableKey: 'pk_test_synthetic',
};
let loads;
function serve(...pages) {
  loads = 0;
  global.fetch = vi.fn(async (url) => {
    const body = String(url).endsWith('/complete') ? { success: true } : pages[Math.min(loads++, pages.length - 1)];
    return { ok: true, status: 200, json: async () => body };
  });
  return global.fetch;
}
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('asks to save a card, shows the save-only terms and saves without a word about Auto Pay', async () => {
  const fetcher = serve(READY, { kind: 'customer', saveOnly: true, state: 'secured', firstName: 'Pat' });
  render(<SecureAppointmentPage />);
  expect(await screen.findByRole('heading', { name: 'Pat, save a card' })).toBeInTheDocument();
  expect(String(fetcher.mock.calls[0][0])).toContain(`saveOnlyConsentTextVersion=${SAVE_ONLY_CONSENT_VERSION}`);
  expect(screen.getByText('Nothing charged today')).toBeInTheDocument();
  expect(screen.getByText('We ask before we charge this card.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'View full terms' }));
  expect(screen.getByText(SAVE_ONLY_CONSENT_TEXT)).toBeInTheDocument();
  expect(screen.queryByText(/turn on Auto Pay$|Auto Pay —|Set up Auto Pay/)).toBeNull();

  const save = screen.getByRole('button', { name: 'Save card' });
  expect(save).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: /I agree to Waves saving this card for future services/ }));
  await waitFor(() => expect(save).toBeEnabled());
  fireEvent.click(save);
  expect(await screen.findByText(/Your card is saved\. Nothing was charged today\./)).toBeInTheDocument();
  expect(fetcher.mock.calls.some(([url]) => String(url).endsWith('/complete'))).toBe(true);
  expect(screen.queryByText(/Auto Pay/)).toBeNull();
});

it.each([['closed', /This link has expired/], ['saving', /Your card is being saved/]])('%s says so without Auto Pay', async (state, words) => {
  serve({ kind: 'customer', saveOnly: true, state, firstName: 'Pat' });
  render(<SecureAppointmentPage />);
  expect(await screen.findByText(words)).toBeInTheDocument();
  expect(screen.queryByText(/Auto Pay/)).toBeNull();
});
