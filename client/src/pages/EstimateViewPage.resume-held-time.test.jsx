// @vitest-environment jsdom
// A customer who left mid-checkout (a bank login, a reload, the estimate link
// tapped again) comes back to a fresh page. Their time is still held, so the
// page returns to the payment step instead of starting over. A customer took
// 12 minutes to find it again on 2026-12-16 and left.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import EstimateViewPage from './EstimateViewPage';
import { setGlassDefault } from '../lib/estimate-glass-copy';

vi.mock('react-router-dom', () => ({ useParams: () => ({ token: 'resume-token' }) }));
vi.mock('../lib/stripeLoader', () => ({
  loadStripeSdk: vi.fn(async () => () => ({
    elements: () => ({
      create: () => ({ mount: vi.fn(), update: vi.fn(), on: (event, cb) => { if (event === 'ready') cb({}); } }),
    }),
    retrieveSetupIntent: vi.fn(async () => ({})),
    confirmSetup: vi.fn(),
  })),
}));

const json = (body) => ({ ok: true, status: 200, json: async () => body });
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const heldTime = { id: 'hold-1', isHold: true, reservationExpiresAt: new Date(Date.now() + 600000).toISOString(), scheduledDate: day(3), windowStart: '09:00', windowEnd: '11:00' };
const bookedVisit = { id: 'visit-1', scheduledDate: day(3), windowStart: '09:00', windowEnd: '11:00', status: 'confirmed' };

function payload(appointment) {
  return {
    glassDefault: true,
    estimate: {
      customerFirstName: 'Rae', address: '19 Retry Road', serviceCategory: 'lawn_care',
      acceptance: { mode: 'existing_appointment', appointment }, membership: null, intelligence: null, askToken: 'ask-token',
      defaultServiceMode: 'recurring', isOneTimeOnly: false, showOneTimeOption: false, billByInvoice: false,
      licenseNumber: 'JB000000', acceptedServiceMode: null, acceptedFrequencyKey: null,
    },
    pricing: {
      services: [{
        key: 'lawn_care', label: 'Lawn Care', isRecurring: true, isPest: false,
        frequencies: [{ key: 'enhanced', label: 'Every 6 weeks', monthly: 50, annual: 600, included: [], addOns: [] }],
        copy: { priceWording: {} },
      }],
      askChips: [], anchorOneTimePrice: 0, defaultServiceMode: 'recurring', renderFlags: {},
    },
    cta: { canAccept: true, terminalState: null, quoteRequired: false, quoteRequiredReason: null, reviewBeforeBooking: false, reviewReason: null },
    recurringCardPolicy: { enforced: true, required: true },
  };
}

function stubPage(appointment) {
  const fetchMock = vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('/recurring-card-intent')) return json({ clientSecret: 'seti_1_secret', setupIntentId: 'seti_1', publishableKey: 'pk_test_x', paymentMethodTypes: ['card'] });
    if (u.includes('/extend')) return json({ scheduledServiceId: 'hold-1', expiresAt: heldTime.reservationExpiresAt });
    if (u.includes('/data')) return json(payload(appointment));
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  return (part) => fetchMock.mock.calls.filter(([u]) => String(u).includes(part)).length;
}

const settle = () => new Promise((resolve) => { setTimeout(resolve, 250); });

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setGlassDefault(false); window.history.replaceState({}, '', '/'); });

describe('coming back to the estimate with a time still held', () => {
  it('returns to the payment step without a tap', async () => {
    const calls = stubPage(heldTime);
    render(<EstimateViewPage />);
    expect(await screen.findByRole('button', { name: 'Confirm booking & save card' }, { timeout: 5000 })).toBeInTheDocument();
    expect(calls('/recurring-card-intent')).toBe(1);
  }, 20000);

  it('leaves a visit that is already booked on the estimate, with the payment choices', async () => {
    const calls = stubPage(bookedVisit);
    render(<EstimateViewPage />);
    await screen.findByText('Existing appointment', {}, { timeout: 5000 });
    await settle();
    expect(screen.queryByRole('button', { name: 'Confirm booking & save card' })).toBeNull();
    expect(calls('/recurring-card-intent')).toBe(0);
  }, 20000);

  it('the PDF capture of the page never touches the held time', async () => {
    window.history.replaceState({}, '', '/estimate/resume-token?mode=pdf');
    const calls = stubPage(heldTime);
    render(<EstimateViewPage />);
    await waitFor(() => expect(calls('/data')).toBeGreaterThan(0));
    await settle();
    expect(calls('/recurring-card-intent')).toBe(0);
    expect(calls('/extend')).toBe(0);
  }, 20000);
});
