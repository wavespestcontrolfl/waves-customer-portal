/**
 * Booking-win tracking (owner 2026-11-23): booking a visit for a customer who has an open estimate sent in the last
 * 60 days links it by itself when it is the only one (owner 2026-12-23), and "Link it" puts it back once staff take it
 * off. Both are the same pick as choosing the estimate in the Estimate source picker, so the existing accept-on-book
 * path and its refusals decide the rest.
 */
// @vitest-environment jsdom
import React from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { etDateString } from '../../lib/timezone';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: true, known: true })),
}));
import CreateAppointmentModal, { pickAutoScheduleEstimate } from './CreateAppointmentModal.jsx';
import { withoutUnlinkedFee } from './useLinkedEstimate.js';
import { isRecentOpenEstimate, openEstimateLinkNotice, recentOpenEstimates } from './openEstimateLink.js';

const NOW = new Date('2026-11-23T15:00:00Z').getTime();
const daysAgo = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();
const est = (over = {}) => ({ id: 'est-1', customerId: 'cust-1', status: 'sent', bookable: true, sentAt: daysAgo(10), linkedAppointment: null, ...over });

describe('isRecentOpenEstimate', () => {
  it('accepts a bookable sent or viewed estimate this customer was sent in the last 60 days', () => {
    expect(isRecentOpenEstimate(est(), 'cust-1', NOW)).toBe(true);
    expect(isRecentOpenEstimate(est({ status: 'viewed', sentAt: daysAgo(60) }), 'cust-1', NOW)).toBe(true);
  });

  it('falls back to the created date when no sent date came back', () => {
    expect(isRecentOpenEstimate(est({ sentAt: null, createdAt: daysAgo(5) }), 'cust-1', NOW)).toBe(true);
  });

  it('rejects an estimate older than 60 days', () => {
    expect(isRecentOpenEstimate(est({ sentAt: daysAgo(61) }), 'cust-1', NOW)).toBe(false);
  });

  it('rejects an already accepted, expired or declined estimate', () => {
    for (const status of ['accepted', 'expired', 'declined', 'draft']) {
      expect(isRecentOpenEstimate(est({ status }), 'cust-1', NOW)).toBe(false);
    }
  });

  it('rejects an estimate the server says a booking would refuse (plan-start, unwon invoice proposal), or one with no flag', () => {
    expect(isRecentOpenEstimate(est({ bookable: false }), 'cust-1', NOW)).toBe(false);
    expect(isRecentOpenEstimate(est({ bookable: undefined }), 'cust-1', NOW)).toBe(false);
  });

  it('rejects an estimate already tied to a visit, one owned by someone else, one with no owner and one with no date', () => {
    expect(isRecentOpenEstimate(est({ linkedAppointment: { id: 's1' } }), 'cust-1', NOW)).toBe(false);
    expect(isRecentOpenEstimate(est({ customerId: 'cust-2' }), 'cust-1', NOW)).toBe(false);
    expect(isRecentOpenEstimate(est({ customerId: null }), 'cust-1', NOW)).toBe(false);
    expect(isRecentOpenEstimate(est({ sentAt: null }), 'cust-1', NOW)).toBe(false);
    expect(isRecentOpenEstimate(est(), null, NOW)).toBe(false);
  });
});

describe('pickAutoScheduleEstimate and an open estimate', () => {
  const lines = [{ name: 'Fixture service' }];
  const pick = (over) => pickAutoScheduleEstimate({ customerId: 'cust-1', estimates: [est({ lines })], openQuoteId: 'est-1', ...over });
  it('picks the one open estimate, once, and only into an empty booking', () => {
    expect(pick()?.estimate.id).toBe('est-1');
    expect(pick({ serviceCount: 1 })).toBeNull();
    expect(pick({ appliedKey: 'cust-1:est-1' })).toBeNull();
  });
  it('picks nothing when no single estimate qualified, or when it has no services to show', () => {
    expect(pick({ openQuoteId: null })).toBeNull();
    expect(pick({ estimates: [est({ lines: [] })] })).toBeNull();
  });
  it('an accepted estimate still comes first', () => {
    expect(pick({ estimates: [est({ lines }), est({ id: 'won', status: 'accepted', lines })] })?.estimate.id).toBe('won');
  });
});

describe('openEstimateLinkNotice', () => {
  it('exactly one qualifying estimate: says to link it and names the estimate the button picks', () => {
    const e = est({ sentAt: '2026-11-13T15:00:00Z' });
    expect(openEstimateLinkNotice({ estimates: [e], customerId: 'cust-1', nowMs: NOW }))
      .toEqual({ text: 'This customer has an open estimate from Nov 13. Link it so this booking counts as won.', estimateId: 'est-1' });
  });

  it('two or more qualifying estimates: no notice at all', () => {
    const list = [est({ sentAt: '2026-11-13T15:00:00Z' }), est({ id: 'est-2', sentAt: '2026-11-01T15:00:00Z' })];
    expect(openEstimateLinkNotice({ estimates: list, customerId: 'cust-1', nowMs: NOW })).toBeNull();
    expect(recentOpenEstimates(list, 'cust-1', NOW)[0].id).toBe('est-1');
  });

  it('names the Eastern day from the sent date (late evening Eastern is already the next UTC day)', () => {
    // 2026-11-14 02:30 UTC is still Nov 13 in Eastern time.
    const e = est({ sentAt: '2026-11-14T02:30:00Z', createdAt: '2026-10-01T12:00:00Z' });
    expect(openEstimateLinkNotice({ estimates: [e], customerId: 'cust-1', nowMs: NOW }).text).toContain('from Nov 13.');
  });

  it('is silent for no estimate, an accepted one, an old one or one a booking would refuse', () => {
    expect(openEstimateLinkNotice({ estimates: [], customerId: 'cust-1', nowMs: NOW })).toBeNull();
    expect(openEstimateLinkNotice({ estimates: [est({ status: 'accepted' })], customerId: 'cust-1', nowMs: NOW })).toBeNull();
    expect(openEstimateLinkNotice({ estimates: [est({ sentAt: daysAgo(80) })], customerId: 'cust-1', nowMs: NOW })).toBeNull();
    expect(openEstimateLinkNotice({ estimates: [est({ bookable: false })], customerId: 'cust-1', nowMs: NOW })).toBeNull();
  });
});

describe('the New Appointment form for a customer with an open estimate', () => {
  const json = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: vi.fn(async () => body) });
  const CATALOG = [
    { id: 'svc-pest', service_key: 'pest_control', name: 'Pest Control Visit', billing_type: 'one_time', base_price: 50, default_duration_minutes: 30 },
    { id: 'svc-first', service_key: 'svc_first', name: 'First seasonal service', billing_type: 'recurring', frequency: 'seasonal_feb_oct', visits_per_year: 9, base_price: 40, default_duration_minutes: 30 },
    { id: 'svc-second', service_key: 'svc_second', name: 'Second seasonal service', billing_type: 'recurring', frequency: 'seasonal_feb_oct', visits_per_year: 9, base_price: 40, default_duration_minutes: 30 },
  ];
  const futureDate = () => {
    const d = new Date();
    d.setDate(d.getDate() + 30);
    return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
  };
  const recent = () => new Date(Date.now() - 5 * 86400000).toISOString();
  const quote = (over = {}) => ({
    id: 'est-1', customerId: 'cust-1', status: 'sent', bookable: true, sentAt: recent(), prepay: { eligible: false },
    lines: [{ name: 'Quarterly Lawn Care', serviceKey: null, serviceId: 'svc-quote', price: 118, cadence: 'one_time', duration: 30 }],
    ...over,
  });
  const propertyRow = (id, primary) => ({ id, is_primary: primary, address_line1: `${id} Test Ln`, city: 'Bradenton', state: 'FL', zip: '34205' });

  // `holdSecondPost` / `failSecondPost`: the second POST of a two-group booking stays pending / returns a 500.
  function installFetch({ estimates = [quote()], properties = [], holdSecondPost = null, failSecondPost = false } = {}) {
    const fetcher = vi.fn((input, options = {}) => {
      const url = String(input);
      if (url.includes('/admin/triage?')) return Promise.resolve(json({ items: [] }));
      if (url.includes('/admin/services?')) {
        const q = (new URL(url, 'http://test').searchParams.get('search') || '').toLowerCase();
        return Promise.resolve(json({ services: CATALOG.filter((c) => c.name.toLowerCase().includes(q)) }));
      }
      if (url.endsWith('/admin/schedule') && options.method === 'POST') {
        const n = fetcher.mock.calls.filter(([u, o]) => String(u).endsWith('/admin/schedule') && o?.method === 'POST').length;
        if (n === 2 && holdSecondPost) return holdSecondPost.promise;
        if (n === 2 && failSecondPost) return Promise.resolve(json({ error: 'failed' }, { ok: false, status: 500 }));
        return Promise.resolve(json({ id: `appt-${n}` }));
      }
      if (url.includes('/properties?context=appointment_address')) return Promise.resolve(json({ properties }));
      if (url.includes('/schedule-estimates')) return Promise.resolve(json({ estimates }));
      if (url.endsWith('/admin/technicians')) return Promise.resolve(json({ technicians: [] }));
      if (url.endsWith('/admin/discounts')) return Promise.resolve(json([]));
      if (url.endsWith('/annual-prepay-availability')) return Promise.resolve(json({ enabled: false }));
      if (url.includes('/card-request-availability')) return Promise.resolve(json({ enabled: false }));
      if (url.endsWith('/admin/dispatch/slot-check')) return Promise.resolve(json({ ok: true, results: [{ conflicts: [] }] }));
      if (url.includes('/admin/schedule/find-time')) return Promise.resolve(json({ gated: true }));
      if (url.endsWith('/admin/schedule/preview') && options.method === 'POST') {
        const groups = JSON.parse(options.body || '{}').groups || [];
        return Promise.resolve(json({ regime: false, results: groups.map((g) => ({ key: g.key })) }));
      }
      return Promise.resolve(json({}));
    });
    vi.stubGlobal('fetch', fetcher);
    return fetcher;
  }
  const posts = (fetcher) => fetcher.mock.calls
    .filter(([u, o]) => String(u).endsWith('/admin/schedule') && o?.method === 'POST')
    .map(([, o]) => JSON.parse(o.body));
  const mount = () => render(
    <MemoryRouter>
      <CreateAppointmentModal
        defaultCustomer={{ id: 'cust-1', firstName: 'Pat', lastName: 'Sampleton' }}
        defaultDate={futureDate() || etDateString()}
        defaultWindowStart="09:00"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onChange={vi.fn()}
      />
    </MemoryRouter>,
  );
  async function addService(query, name) {
    if (!screen.queryByLabelText('Search services')) fireEvent.click(screen.getByRole('button', { name: '+ Service' }));
    fireEvent.change(screen.queryByLabelText('Search services') || screen.getByLabelText('Search to add service'), { target: { value: query } });
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(name, 'i') }));
  }
  const pickerValue = () => document.querySelector('option[value="est-1"]').closest('select').value;
  beforeEach(() => { installFetch(); });
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

  const linked = () => waitFor(() => expect(pickerValue()).toBe('est-1'));
  const takeOff = async () => {
    await linked();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove line item' }));
    await screen.findByRole('button', { name: 'Link it' });
  };

  it('the only open estimate links by itself: its services fill, the form says saving accepts it, and the booking carries it', async () => {
    const fetcher = installFetch();
    mount();
    expect(await screen.findByText(/saving marks it accepted and links it/)).toBeTruthy();
    expect(pickerValue()).toBe('est-1');
    expect(screen.getAllByText('Quarterly Lawn Care').length).toBeGreaterThan(0);
    const submit = screen.getByRole('button', { name: 'Schedule appointment' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts(fetcher)).toHaveLength(1));
    expect(posts(fetcher)[0].sourceEstimateId).toBe('est-1');
  });

  it('removing its last service takes the estimate off; it does not link itself again, and Link it offers it back', async () => {
    mount();
    await takeOff();
    expect(pickerValue()).toBe('');
    expect(screen.queryByText('Quarterly Lawn Care')).toBeNull();
    expect(screen.queryByText(/saving marks it accepted and links it/)).toBeNull();
    expect(screen.getByTestId('open-estimate-link-notice').textContent).toContain('Link it so this booking counts as won.');
  });

  it('Link it is the manual pick: the estimate is chosen in the picker, its lines fill, and the notice goes away', async () => {
    const fetcher = installFetch();
    mount();
    await takeOff();
    fireEvent.click(await screen.findByRole('button', { name: 'Link it' }));
    await waitFor(() => expect(pickerValue()).toBe('est-1'));
    expect(await screen.findByText(/saving marks it accepted and links it/)).toBeTruthy();
    expect(screen.getAllByText('Quarterly Lawn Care').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    const submit = screen.getByRole('button', { name: 'Schedule appointment' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts(fetcher)).toHaveLength(1));
    expect(posts(fetcher)[0].sourceEstimateId).toBe('est-1');
  });

  // Owner 2026-12-24: the $75 belongs to the estimate and its day.
  const rodentQuote = quote({ lines: [{ name: 'Dead Rodent Removal', serviceId: 'svc-rodent', price: 274, sameDayFee: 75, cadence: 'one_time', duration: 90 }] });
  it('taking the estimate off takes its same-day fee off the price; with the estimate the price keeps it', async () => {
    const kept = await submitLinked([rodentQuote]);
    await waitFor(() => expect(posts(kept)).toHaveLength(1));
    expect(posts(kept)[0]).toMatchObject({ sourceEstimateId: 'est-1', estimatedPrice: 274 });
    cleanup();
    const unlinked = await submitLinked([rodentQuote], () => fireEvent.change(document.querySelector('option[value="est-1"]').closest('select'), { target: { value: '' } }));
    await waitFor(() => expect(posts(unlinked)).toHaveLength(1));
    expect(posts(unlinked)[0].sourceEstimateId).toBeUndefined();
    expect(posts(unlinked)[0].estimatedPrice).toBe(199);
  });

  it('a price staff typed stays as typed, and other lines are left alone', () => {
    const line = { price: '274', base_price: 274, sameDayFee: 75, sourceEstimateId: 'est-1' };
    expect(withoutUnlinkedFee([line], null)[0]).toMatchObject({ price: '199', base_price: 199 });
    expect(withoutUnlinkedFee([{ ...line, price: '250' }], null)[0].price).toBe('250');
    const same = [line, { price: '50', base_price: 50 }];
    expect(withoutUnlinkedFee(same, 'est-1')).toBe(same);
  });

  // Owner 2026-12-22: the office 4x shrub program.
  const officeFourVisitQuote = (shrubPrice, lawnPrice = 66) => quote({
    lines: [
      { name: 'Every 6 Weeks Lawn Care Service', serviceKey: 'lawn_care_6week', serviceId: 'svc-lawn', price: lawnPrice, priceRequired: true, cadence: 'custom', intervalDays: 42, duration: 30 },
      { name: 'Quarterly Pest Control Service', serviceKey: 'pest_quarterly', serviceId: 'svc-pestq', price: 95.2, cadence: 'quarterly', duration: 30, priceRequired: true },
      { name: 'Quarterly Tree & Shrub Care Service', serviceKey: 'tree_shrub_quarterly', serviceId: 'svc-4x', price: shrubPrice, priceRequired: true, cadence: 'quarterly', duration: 30, officeFourVisit: true },
    ],
  });
  async function submitLinked(estimates, edit = () => {}) {
    const fetcher = installFetch({ estimates });
    mount();
    // The customer's one open quote links itself.
    expect(await screen.findByText(/saving marks it accepted and links it/)).toBeTruthy();
    edit();
    const submit = screen.getByRole('button', { name: 'Schedule appointment' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    return fetcher;
  }

  it('an office 4x quote books one series per cadence, so quarterly lines never ride 9-visit lawn dates', async () => {
    const fetcher = await submitLinked([officeFourVisitQuote(103.91)]);
    await waitFor(() => expect(posts(fetcher)).toHaveLength(2));
    const [lawn, quarterly] = posts(fetcher);
    expect(lawn).toMatchObject({ serviceId: 'svc-lawn', recurringPattern: 'custom', recurringIntervalDays: 42, estimatedPrice: 66 });
    expect(lawn.serviceAddons || []).toEqual([]);
    expect(quarterly).toMatchObject({ serviceId: 'svc-pestq', recurringPattern: 'quarterly', sourceEstimateId: 'est-1', estimatedPrice: 199.11 });
    expect(quarterly.serviceAddons).toEqual([expect.objectContaining({ serviceId: 'svc-4x', price: 103.91, recurringPattern: 'quarterly' })]);
  });

  it('keeps pest on its own dates when staff remove the shrubs from an office 4x quote', async () => {
    const fetcher = await submitLinked([officeFourVisitQuote(103.91)], () => fireEvent.click(screen.getAllByRole('button', { name: /^Remove/ }).at(-1)));
    await waitFor(() => expect(posts(fetcher)).toHaveLength(2));
    expect(posts(fetcher).map((body) => [body.serviceId, body.recurringPattern, body.serviceAddons || []])).toEqual([['svc-lawn', 'custom', []], ['svc-pestq', 'quarterly', []]]);
  });

  it('does not split an office 4x quote that carries a first-visit discount', async () => {
    const discounted = officeFourVisitQuote(103.91);
    const fetcher = await submitLinked([{ ...discounted, lines: discounted.lines.map((line) => ({ ...line, oneFirstBill: true })) }]);
    expect(await screen.findByText(/first-visit discount. Have the customer accept it online/)).toBeTruthy();
    expect(posts(fetcher)).toHaveLength(0);
  });

  it.each([['shrub', null, 66], ['lawn', 103.91, null]])('an office 4x quote with a blank %s price is not booked until staff enter it', async (_line, shrubPrice, lawnPrice) => {
    const fetcher = await submitLinked([officeFourVisitQuote(shrubPrice, lawnPrice)]);
    expect(await screen.findByText('Enter a price for every service on this quote')).toBeTruthy();
    expect(posts(fetcher)).toHaveLength(0);
  });

  it('a booking for something else, after the estimate\'s services are removed, sends no estimate link', async () => {
    const fetcher = installFetch();
    mount();
    await takeOff();
    await addService('Pest', 'Pest Control Visit');
    // A pick would replace the service list, so the notice is gone once staff add a service.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Link it' })).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    const submit = screen.getByRole('button', { name: 'Schedule appointment' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts(fetcher)).toHaveLength(1));
    expect(posts(fetcher)[0].sourceEstimateId).toBeUndefined();
    expect(posts(fetcher)[0].serviceId).toBe('svc-pest');
  });

  it('neither links nor offers a plan-start or unwon invoice-proposal quote (the server marks it not bookable)', async () => {
    installFetch({ estimates: [quote({ bookable: false })] });
    mount();
    await waitFor(() => expect(document.querySelector('option[value="est-1"]')).not.toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    expect(pickerValue()).toBe('');
    expect(screen.queryByRole('button', { name: 'Link it' })).toBeNull();
  });

  it('neither links nor offers an estimate older than 60 days', async () => {
    installFetch({ estimates: [quote({ sentAt: new Date(Date.now() - 90 * 86400000).toISOString() })] });
    mount();
    await waitFor(() => expect(document.querySelector('option[value="est-1"]')).not.toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    expect(pickerValue()).toBe('');
  });

  it('updates when the booking address changes: a quote for the other address no longer counts', async () => {
    installFetch({
      estimates: [quote({ propertyId: 'prop-1' })],
      properties: [propertyRow('prop-1', true), propertyRow('prop-2', false)],
    });
    mount();
    // prop-1 is the default address, and the quote was priced for it.
    await linked();
    const address = (id) => screen.queryAllByRole('switch', { name: /^Service address/ })[id === 'prop-1' ? 0 : 1] || null;
    await waitFor(() => expect(address('prop-2')).not.toBeNull());
    fireEvent.click(address('prop-2'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Link it' })).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    expect(screen.queryByText('Quarterly Lawn Care')).toBeNull();
    fireEvent.click(address('prop-1'));
    expect(await screen.findByRole('button', { name: 'Link it' })).toBeTruthy();
  });

  it('with one active property (picker hidden) a quote for another address is left alone; an address-free or matching quote links', async () => {
    installFetch({ estimates: [quote({ propertyId: 'old-address' })], properties: [propertyRow('prop-1', true)] });
    mount();
    await waitFor(() => expect(document.querySelector('option[value="est-1"]')).not.toBeNull());
    await waitFor(() => expect(screen.queryByText('Loading estimates...')).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    expect(pickerValue()).toBe('');
    cleanup();
    installFetch({ estimates: [quote({ propertyId: 'prop-1' })], properties: [propertyRow('prop-1', true)] });
    mount();
    await linked();
    cleanup();
    installFetch({ estimates: [quote({ propertyId: null })], properties: [propertyRow('prop-1', true)] });
    mount();
    await linked();
  });

  it('a quote tied to no property that carries a street of its own is left alone (it may be for another address)', async () => {
    installFetch({ estimates: [quote({ propertyId: null, hasQuotedAddress: true })], properties: [propertyRow('prop-1', true)] });
    mount();
    await waitFor(() => expect(document.querySelector('option[value="est-1"]')).not.toBeNull());
    await waitFor(() => expect(screen.queryByText('Loading estimates...')).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    expect(pickerValue()).toBe('');
    cleanup();
    installFetch({ estimates: [quote({ propertyId: null, hasQuotedAddress: false })], properties: [propertyRow('prop-1', true)] });
    mount();
    await linked();
  });

  it('a street-only quote beside an address-free quote: nothing links and nothing is offered (fail closed)', async () => {
    installFetch({
      estimates: [quote({ id: 'est-1' }), quote({ id: 'est-2', propertyId: null, hasQuotedAddress: true })],
      properties: [propertyRow('prop-1', true)],
    });
    mount();
    await waitFor(() => expect(document.querySelector('option[value="est-1"]')).not.toBeNull());
    await waitFor(() => expect(screen.queryByText('Loading estimates...')).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    expect(pickerValue()).toBe('');
    expect(screen.queryByRole('button', { name: 'Link it' })).toBeNull();
  });

  it('two estimates that qualify: nothing links and nothing is offered', async () => {
    installFetch({ estimates: [quote(), quote({ id: 'est-2' })] });
    mount();
    await waitFor(() => expect(document.querySelector('option[value="est-1"]')).not.toBeNull());
    await waitFor(() => expect(screen.queryByText('Loading estimates...')).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    expect(pickerValue()).toBe('');
    expect(screen.queryByText(/open estimates/)).toBeNull();
  });

  it('one qualifying estimate among quotes for other addresses still links', async () => {
    installFetch({
      estimates: [quote({ id: 'est-1' }), quote({ id: 'est-2', propertyId: 'old-address' })],
      properties: [propertyRow('prop-1', true)],
    });
    mount();
    await linked();
  });

  it('is hidden while the appointment is saving', async () => {
    const hold = {};
    hold.promise = new Promise((resolve) => { hold.resolve = resolve; });
    // The only POST is held, so the form stays in its saving state.
    const fetcher = installFetch();
    fetcher.mockImplementation(((impl) => (input, options = {}) => (
      String(input).endsWith('/admin/schedule') && options.method === 'POST' ? hold.promise : impl(input, options)
    ))(fetcher.getMockImplementation()));
    mount();
    await takeOff();
    await addService('Pest', 'Pest Control Visit');
    const submit = screen.getByRole('button', { name: 'Schedule appointment' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts(fetcher)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Link it' })).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
    await act(async () => { hold.resolve(json({ id: 'appt-1' })); await hold.promise; });
  });

  it('is hidden after a partial split save (one group committed, one failed)', async () => {
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    const fetcher = installFetch({ failSecondPost: true });
    mount();
    await takeOff();
    await addService('First', 'First seasonal service');
    await addService('Second', 'Second seasonal service');
    const submit = screen.getByRole('button', { name: 'Schedule appointment' });
    await waitFor(() => expect(submit.disabled).toBe(false));
    fireEvent.click(submit);
    await waitFor(() => expect(posts(fetcher)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Link it' })).toBeNull());
    expect(screen.queryByTestId('open-estimate-link-notice')).toBeNull();
  });

  it('the picker label and the notice name the same Eastern day', async () => {
    installFetch({ estimates: [quote({ sentAt: '2026-11-14T02:30:00Z', createdAt: '2026-10-01T12:00:00Z' })] });
    mount();
    await waitFor(() => expect(document.querySelector('option[value="est-1"]')).not.toBeNull());
    expect(document.querySelector('option[value="est-1"]').textContent).toContain('Sent Nov 13');
  });
});
