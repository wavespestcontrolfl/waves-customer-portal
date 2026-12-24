// @vitest-environment jsdom
// GATE_ESTIMATE_APPROVE_PREFERRED_TIME on the estimate page: under the time picker a customer can send a first-visit REQUEST.
// It never accepts: nothing is reserved, the accept route is not called, and the page says the office will call or text.
// A reopened link shows the picker and the request link again (nothing is stored). With /data not offering it (gate off) the page is unchanged.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import EstimateViewPage, { resolveEffectiveRecurringCardPolicy } from './EstimateViewPage';
import { resolvePaymentTiming } from '../lib/paymentTiming';

vi.mock('react-router-dom', () => ({ useParams: () => ({ token: 'pref-days-token' }) }));
vi.mock('../lib/stripeLoader', () => ({ loadStripeSdk: vi.fn(async () => null) }));

const jsonResponse = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: async () => body });

function payload({ preferredTime = { offered: true } } = {}) {
  return {
    estimate: {
      customerFirstName: 'Rae', address: '19 Retry Road', serviceCategory: 'pest_control',
      acceptance: { mode: 'standard_slot_pick', ...(preferredTime ? { preferredTime } : {}) },
      membership: null, intelligence: null, askToken: 'ask-token',
      defaultServiceMode: 'recurring', isOneTimeOnly: false, showOneTimeOption: false, billByInvoice: false,
      licenseNumber: 'JB000000', acceptedServiceMode: null, acceptedFrequencyKey: null,
    },
    pricing: {
      services: [{
        key: 'pest_control', label: 'Pest Control', isRecurring: true, isPest: true,
        frequencies: [{ key: 'quarterly', label: 'Quarterly', monthly: 50, annual: 600, included: [{ key: 'service', label: 'Recurring service' }], addOns: [] }],
        copy: { priceWording: {} },
      }],
      askChips: [], anchorOneTimePrice: 0, defaultServiceMode: 'recurring', renderFlags: {},
    },
    cta: { canAccept: true, terminalState: null, quoteRequired: false, quoteRequiredReason: null, reviewBeforeBooking: false, reviewReason: null },
  };
}

function makeFetch(data) {
  const calls = [];
  const fn = vi.fn(async (url, options = {}) => {
    const u = String(url);
    calls.push({ url: u, options });
    if (u.includes('/available-slots')) {
      return jsonResponse({ primary: [{ slotId: 'slot-1', date: '2026-07-15', windowStart: '09:00', windowEnd: '11:00' }], expander: [] });
    }
    if (u.includes('/first-visit-request')) return jsonResponse({ success: true, requestPending: true, days: ['mon', 'thu'], window: 'morning' }, { status: 201 });
    if (u.includes('/data')) return jsonResponse(data);
    return jsonResponse({});
  });
  fn.calls = calls;
  return fn;
}

function stubLocalStorage() {
  const store = {};
  vi.stubGlobal('localStorage', {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
  });
}

beforeAll(() => {
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  window.scrollTo = vi.fn();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('first-visit request on the estimate page', () => {
  it('sends the request, never accepts or reserves, and shows the pending words', async () => {
    stubLocalStorage();
    const fetchMock = makeFetch(payload());
    vi.stubGlobal('fetch', fetchMock);
    render(<EstimateViewPage />);
    fireEvent.click(await screen.findByRole('button', { name: /None of these times work/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Mon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Thu' }));
    fireEvent.click(screen.getByRole('button', { name: 'Morning' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send my request' }));
    const card = await screen.findByTestId('first-visit-request-pending');
    expect(card).toHaveTextContent('Our office will call or text you to set your first visit and finish your approval.');
    const request = fetchMock.calls.find((c) => c.url.includes('/first-visit-request'));
    expect(JSON.parse(request.options.body)).toEqual({ days: ['mon', 'thu'], window: 'morning' });
    expect(fetchMock.calls.some((c) => c.url.includes('/accept'))).toBe(false);
    expect(fetchMock.calls.some((c) => c.url.includes('/reserve'))).toBe(false);
    expect(screen.queryByText(/You're booked|You're approved/)).toBeNull();
  });

  it('a reopened link shows the normal picker and the request link again (nothing is stored)', async () => {
    stubLocalStorage();
    vi.stubGlobal('fetch', makeFetch(payload()));
    render(<EstimateViewPage />);
    expect(await screen.findByRole('button', { name: /None of these times work/ })).toBeInTheDocument();
    expect(screen.queryByTestId('first-visit-request-pending')).toBeNull();
    expect((await screen.findAllByRole('button', { name: /^Choose / })).length).toBeGreaterThan(0);
  });

  it('a picked time hides the request option (the normal booking flow takes over)', async () => {
    stubLocalStorage();
    vi.stubGlobal('fetch', makeFetch(payload()));
    render(<EstimateViewPage />);
    await screen.findByRole('button', { name: /None of these times work/ });
    fireEvent.click((await screen.findAllByRole('button', { name: /^Choose / }))[0]);
    await waitFor(() => expect(screen.queryByRole('button', { name: /None of these times work/ })).toBeNull());
  });

  it('is not offered when /data does not offer it (gate off): no link, nothing else changes', async () => {
    stubLocalStorage();
    vi.stubGlobal('fetch', makeFetch(payload({ preferredTime: null })));
    render(<EstimateViewPage />);
    await screen.findAllByRole('button', { name: /^Choose / });
    expect(screen.queryByRole('button', { name: /None of these times work/ })).toBeNull();
    expect(screen.queryByTestId('first-visit-request-pending')).toBeNull();
  });

  it('offers preferred days under multi_hour_office_schedule and shows dedicated-block wording without accepting', async () => {
    stubLocalStorage();
    const multiHourPayload = {
      ...payload(),
      estimate: {
        ...payload().estimate,
        defaultServiceMode: 'one_time',
        isOneTimeOnly: true,
        acceptance: { mode: 'multi_hour_office_schedule', ctaLabel: 'Approve estimate', estimatedMinutes: 210, preferredTime: { offered: true } },
      },
      pricing: {
        ...payload().pricing,
        defaultServiceMode: 'one_time',
        services: [],
        oneTimeServices: [{ key: 'bora_care', label: 'Bora-Care Wood Treatment Service', price: 1727 }],
      },
    };
    const fetchMock = makeFetch(multiHourPayload);
    vi.stubGlobal('fetch', fetchMock);
    render(<EstimateViewPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Pick your preferred days/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Mon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Thu' }));
    fireEvent.click(screen.getByRole('button', { name: 'Morning' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send my request' }));
    const card = await screen.findByTestId('first-visit-request-pending');
    expect(card).toHaveTextContent('Our office will call or text you to lock in your dedicated time block.');
    expect(card).not.toHaveTextContent('pick a time above');
    expect(fetchMock.calls.some((c) => c.url.includes('/first-visit-request'))).toBe(true);
    expect(fetchMock.calls.some((c) => c.url.includes('/accept'))).toBe(false);
    expect(fetchMock.calls.some((c) => c.url.includes('/reserve'))).toBe(false);
  });

  it('shows termite bait installation office-schedule copy (not over-2-hours copy) when reason is termite_bait_install_office_schedule', async () => {
    stubLocalStorage();
    const baitPayload = {
      ...payload(),
      estimate: {
        ...payload().estimate,
        serviceCategory: 'termite_bait',
        acceptance: {
          mode: 'multi_hour_office_schedule',
          ctaLabel: 'Approve estimate',
          reason: 'termite_bait_install_office_schedule',
          estimatedMinutes: 120,
          preferredTime: { offered: true },
        },
      },
    };
    vi.stubGlobal('fetch', makeFetch(baitPayload));
    render(<EstimateViewPage />);
    expect(await screen.findByText('Approve online — our office will schedule your installation.')).toBeInTheDocument();
    expect(screen.getByText(/We confirm station inventory and your yard layout/)).toBeInTheDocument();
    expect(screen.queryByText(/takes over 2 hours/i)).toBeNull();
  });

  it('an existing customer is promised no charge after the first visit while the office has to book that visit', () => {
    const policy = { required: false, exemptReason: 'saved_method', afterVisitExisting: true };
    const timing = (officeBooks) => resolvePaymentTiming({
      policy: resolveEffectiveRecurringCardPolicy(policy, officeBooks), serviceMode: 'recurring', invoiceShape: { hasFirstVisitInvoice: true },
    });
    expect(timing(false)).toMatchObject({ firstInvoice: 'after_visit' });
    expect(timing(true)).toBeNull();
  });

  it('on a Pest + Termite Bait bundle, keeps the first-visit chooser visible while rendering bait install office copy instead of empty-calendar text', async () => {
    stubLocalStorage();
    const bundlePayload = {
      ...payload(),
      estimate: {
        ...payload().estimate,
        serviceCategory: 'pest_control',
        acceptance: {
          mode: 'multi_hour_office_schedule',
          ctaLabel: 'Approve estimate',
          reason: 'termite_bait_install_office_schedule',
          estimatedMinutes: 120,
          preferredTime: { offered: true },
        },
      },
      pricing: {
        ...payload().pricing,
        services: [
          ...payload().pricing.services,
          {
            key: 'termite_bait',
            label: 'Termite Bait',
            isRecurring: true,
            frequencies: [{ key: 'quarterly', label: 'Quarterly', monthly: 45, annual: 540, included: [{ key: 'service', label: 'Station monitoring' }], addOns: [] }],
            copy: { priceWording: {} },
          },
        ],
      },
    };
    const choices = [
      { service: 'termite_bait', label: 'Termite Bait' },
      { service: 'pest_control', label: 'Pest Control' },
    ];
    const fetchMock = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/available-slots')) {
        if (u.includes('firstVisitService=pest_control')) {
          return jsonResponse({
            primary: [{ slotId: 'slot-pest-1', date: '2026-07-15', windowStart: '09:00', windowEnd: '11:00' }],
            expander: [],
            metadata: { serviceProfile: { firstVisitChoices: choices, selectedFirstService: 'pest_control' } },
          });
        }
        return jsonResponse({
          primary: [],
          expander: [],
          availableSlots: [],
          summary: null,
          multiHourManualScheduling: true,
          estimatedMinutes: 120,
          reason: 'termite_bait_install_office_schedule',
          message: 'Approve online and our office will confirm station inventory and call to schedule your termite bait installation.',
          metadata: { serviceProfile: { firstVisitChoices: choices, selectedFirstService: 'termite_bait' } },
        });
      }
      if (u.includes('/data')) return jsonResponse(bundlePayload);
      return jsonResponse({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<EstimateViewPage />);

    // Chooser + bait install office copy + multi-hour preferred days render; empty calendar copy does NOT.
    expect(await screen.findByText('Which service would you like first?')).toBeInTheDocument();
    expect(screen.getByText('Approve online — our office will schedule your installation.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Pick your preferred days/ })).toBeInTheDocument();
    expect(screen.queryByText(/No open slots in the next 14 days/i)).toBeNull();

    // Switching to Pest Control unlocks self-booking slots.
    fireEvent.click(screen.getByRole('button', { name: 'Pest Control' }));
    expect((await screen.findAllByRole('button', { name: /^Choose / })).length).toBeGreaterThan(0);
    expect(screen.queryByText('Approve online — our office will schedule your installation.')).toBeNull();
  });
});
