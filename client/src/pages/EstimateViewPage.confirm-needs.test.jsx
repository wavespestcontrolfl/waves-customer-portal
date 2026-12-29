// @vitest-environment jsdom
// The last booking step: a tap on "Confirm booking" with something missing must
// say what is missing and that nothing is booked. The button used to be greyed
// out with no reason, and a customer with a held time read it as broken.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimateViewPage from './EstimateViewPage';
import { setGlassDefault } from '../lib/estimate-glass-copy';

const confirmSetup = vi.fn(async () => ({ setupIntent: { id: 'seti_1', status: 'succeeded' } }));
vi.mock('react-router-dom', () => ({ useParams: () => ({ token: 'confirm-needs-token' }) }));
vi.mock('../lib/stripeLoader', () => ({
  loadStripeSdk: vi.fn(async () => () => ({
    elements: () => ({
      create: () => ({ mount: vi.fn(), update: vi.fn(), on: (event, cb) => { if (event === 'ready') cb({}); } }),
    }),
    retrieveSetupIntent: vi.fn(async () => ({})),
    confirmSetup: (...args) => confirmSetup(...args),
  })),
}));

const json = (body) => ({ ok: true, status: 200, json: async () => body });
const day = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);

function payload(extra = {}) {
  return {
    glassDefault: true,
    estimate: {
      customerFirstName: 'Rae', address: '19 Retry Road', serviceCategory: 'lawn_care',
      acceptance: { mode: 'standard_slot_pick' }, membership: null, intelligence: null, askToken: 'ask-token',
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
    ...extra,
  };
}

function stubPage(extra) {
  const fetchMock = vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('/recurring-card-intent')) return json({ clientSecret: 'seti_1_secret', setupIntentId: 'seti_1', publishableKey: 'pk_test_x', paymentMethodTypes: ['card'] });
    if (u.includes('/reserve')) return json({ scheduledServiceId: 'ss-1', expiresAt: new Date(Date.now() + 900000).toISOString() });
    if (u.endsWith('/accept')) return json({ nextStep: 'confirmed' });
    if (u.includes('/available-slots')) return json({ primary: [{ slotId: 'slot-1', date: day(3), windowStart: '09:00', windowEnd: '11:00' }], expander: [] });
    if (u.includes('/data')) return json(payload(extra));
    return json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  return { accepts: () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/accept')).length };
}

async function reachConfirm() {
  render(<EstimateViewPage />);
  fireEvent.click((await screen.findAllByRole('button', { name: /^Choose / }, { timeout: 5000 }))[0]);
  const confirm = await screen.findByRole('button', { name: 'Confirm booking & save card' }, { timeout: 5000 });
  await waitFor(() => expect(confirm).toBeEnabled());
  return confirm;
}

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn();
});
beforeEach(() => confirmSetup.mockClear());
afterEach(() => { cleanup(); vi.unstubAllGlobals(); setGlassDefault(false); });

describe('confirm booking with something missing', () => {
  it('names the card and the box, books nothing, and books once they are done', async () => {
    const page = stubPage();
    const confirm = await reachConfirm();
    expect(screen.queryByText('Not booked yet.')).toBeNull();

    fireEvent.click(confirm);
    expect((await screen.findByText('Not booked yet.')).closest('[role="alert"]'))
      .toHaveTextContent('Not booked yet. Add your card and check the box above to finish.');
    expect(confirmSetup).not.toHaveBeenCalled();
    expect(page.accepts()).toBe(0);

    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => expect(screen.queryByText('Not booked yet.')).toBeNull());
    fireEvent.click(confirm);
    await waitFor(() => expect(page.accepts()).toBe(1));
    expect(confirmSetup).toHaveBeenCalledTimes(1);
  }, 20000);

  it('names a missing last name before the card is saved', async () => {
    const page = stubPage({ contactGaps: { firstName: false, lastName: true, email: false, phone: false } });
    const confirm = await reachConfirm();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(confirm);
    expect((await screen.findByText('Not booked yet.')).closest('[role="alert"]')).toHaveTextContent('Enter your last name above to finish.');
    expect(confirmSetup).not.toHaveBeenCalled();
    expect(page.accepts()).toBe(0);
  }, 20000);
});

describe('the sticky approve bar with no time picked', () => {
  it('names the next step after the first tap', async () => {
    stubPage();
    render(<EstimateViewPage />);
    await screen.findAllByRole('button', { name: /^Choose / }, { timeout: 5000 });
    expect(screen.queryByRole('button', { name: 'Pick a visit time first' })).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: /^Approve my plan/ })[0]);
    expect(await screen.findByRole('button', { name: 'Pick a visit time first' })).toBeInTheDocument();
  }, 20000);
});
