// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, configure, fireEvent, render as renderView, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import Customer360ProfileV2, { CancelSignupModal, RefundPaymentModal } from './Customer360ProfileV2';
import Customer360Workspace from './Customer360Workspace';
import { IntelligenceBarPageDataProvider, useIntelligenceBarActions } from '../../hooks/useIntelligenceBarPageData';
import { etDateString } from '../../lib/timezone';

// The record loads its panels on demand: on a busy machine the first one can take longer than the usual second.
configure({ asyncUtilTimeout: 5000 });

vi.mock('./AuthenticatedCallAudio', () => ({
  default: ({ recordingId }) => <div data-testid="call-recording" data-recording-id={recordingId} />,
}));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => null }));
vi.mock('./CallBridgeLink', () => ({
  default: ({ children }) => <span>{children}</span>,
  callViaBridge: vi.fn(),
}));
vi.mock('../../pages/admin/SchedulePage', () => ({
  ZoneMarkingStep: () => null,
  StationMarkingStep: () => null,
}));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: () => ({ enabled: false, ready: true }),
}));

// Profile links need the router on both the initial render and customer switches.
function render(ui, options) {
  return renderView(ui, { wrapper: MemoryRouter, ...options });
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Answers the shared confirm step: the yellow button names the action, Cancel sends nothing.
const answer = async (title, button) => fireEvent.click(
  within(await screen.findByRole('dialog', { name: title })).getByRole('button', { name: button }),
);

function response(body, status = 200) {
  if (Array.isArray(body?.comms) && !Object.hasOwn(body, 'composerComms')) {
    body = { ...body, composerComms: body.comms.filter(message => message.channel === 'sms').slice(0, 1) };
  }
  return Promise.resolve(new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  }));
}

function customerDetail(id, firstName) {
  return {
    customer: {
      id,
      firstName,
      lastName: 'Customer',
      address: { line1: `${id} Main St`, line2: 'Unit 4', city: 'Naples', state: 'FL', zip: '34102' },
      active: true,
    },
    notificationPrefs: {},
    preferences: {},
    healthScore: {},
    invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
    customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [],
    payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
  };
}

function MutationTrigger({ customerId }) {
  const { notifyMutation } = useIntelligenceBarActions();
  return <button onClick={() => notifyMutation({ id: 'saved-operation', customer_id: customerId })}>Saved fixture</button>;
}

describe('Customer360ProfileV2 profile state', () => {
  // Keep Vite's cold lazy-module transform outside individual behavior-test deadlines.
  beforeAll(async () => {
    await import('../../pages/admin/CommunicationsPageV2');
  }, 30000);

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('waves_admin_token', 'test-token');
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
  });

  it('queries full activity history when filters or search change and loads older matching pages', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const requests = [];
    vi.stubGlobal('fetch', vi.fn((url) => {
      const parsed = new URL(String(url), 'https://fixture.invalid');
      if (parsed.pathname.endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      if (parsed.pathname.endsWith('/timeline')) {
        requests.push(parsed.searchParams);
        if (parsed.searchParams.get('search') === 'gate') return response({ timeline: [{ id: 'search-result', type: 'interaction', title: 'Older gate note' }], hasMore: false });
        if (parsed.searchParams.get('type') === 'interaction') return response({ timeline: [{ id: 'older-note', type: 'interaction', title: 'Note beyond initial page' }], hasMore: false });
        if (parsed.searchParams.has('cursor')) return response({ timeline: [{ id: 'oldest', type: 'sms', title: 'Oldest activity page' }], hasMore: false });
        return response({ timeline: [{ id: 'recent', type: 'sms', title: 'Recent activity page' }], hasMore: true, nextCursor: 'older-activity' });
      }
      return response({ comms: [], commitments: [], enabled: true, has_more: false });
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded initialTab="comms" />);
    await screen.findByText('Recent activity page');
    fireEvent.click(screen.getByRole('button', { name: 'Load older activity' }));
    await screen.findByText('Oldest activity page');
    fireEvent.click(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name: 'Notes & interactions' }));
    await screen.findByText('Note beyond initial page');
    expect(requests.at(-1).has('cursor')).toBe(false);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search activity' }), { target: { value: 'gate' } });
    await screen.findByText('Older gate note');
    expect(requests.at(-1).get('type')).toBe('interaction');
    expect(requests.at(-1).get('search')).toBe('gate');
  });

  it('waits for the selected profile before requesting its timeline after an earlier load failed', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const nextProfile = deferred();
    let nextTimelineReads = 0;
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/customer-b/timeline')) {
        nextTimelineReads += 1;
        return response({ timeline: [{ id: 'beta-history', type: 'interaction', title: 'Beta history' }] });
      }
      if (path.endsWith('/customer-a')) return response({ error: 'Profile unavailable' }, 503);
      if (path.endsWith('/customer-b')) return nextProfile.promise;
      return response({});
    }));
    const view = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="comms" />);
    await screen.findByText('Failed to load customer');
    view.rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} initialTab="comms" />);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/customer-b'))).toBe(true));
    expect(nextTimelineReads).toBe(0);
    await act(async () => nextProfile.resolve(await response(customerDetail('customer-b', 'Blair'))));
    expect(await screen.findByText('Beta history')).toBeInTheDocument();
    expect(nextTimelineReads).toBe(1);
  });

  it.each([[false, 1], [true, 0]])('lets the Ask Waves box close a record popup, never the Customers page (embedded=%s)', async (embedded, closes) => {
    vi.stubGlobal('fetch', vi.fn(url => (String(url).endsWith('/customer-a')
      ? response(customerDetail('customer-a', 'Avery')) : response({ timeline: [], payers: [] }))));
    const onClose = vi.fn();
    const Follow = () => { const { closeRecordRef } = useIntelligenceBarActions(); return <button type="button" onClick={() => closeRecordRef.current?.()}>Follow link</button>; };
    render(<IntelligenceBarPageDataProvider><Follow /><Customer360ProfileV2 customerId="customer-a" onClose={onClose} embedded={embedded} /></IntelligenceBarPageDataProvider>);
    await screen.findAllByText('Avery Customer');
    fireEvent.click(screen.getByRole('button', { name: 'Follow link' }));
    await act(async () => {});
    expect(onClose).toHaveBeenCalledTimes(closes);
  });

  it('hosts the Ask Waves box and refreshes only a matching customer after its verified property change', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    let name = 'Before';
    const fetchMock = vi.fn(url => String(url).endsWith('/customer-a')
      ? response(customerDetail('customer-a', name)) : response({ timeline: [], payers: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const tree = id => <IntelligenceBarPageDataProvider>
      <MutationTrigger customerId={id} /><Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />
    </IntelligenceBarPageDataProvider>;
    const view = render(tree('customer-b'));
    await screen.findAllByText('Before Customer');
    expect(document.querySelector('.c360-ask-slot')).toBeInTheDocument();
    const reads = () => fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/customers/customer-a')).length;
    const before = reads(); name = 'After';
    fireEvent.click(screen.getByRole('button', { name: 'Saved fixture' }));
    expect(reads()).toBe(before);
    view.rerender(tree('customer-a'));
    fireEvent.click(screen.getByRole('button', { name: 'Saved fixture' }));
    await screen.findAllByText('After Customer');
    expect(reads()).toBe(before + 1);
  });

  it.each([
    [{ status: 'processing', amount: '102.90' }, 'Payment $102.90 is processing. Settlement is pending.'],
    [{ status: 'paid', amount: '102.90' }, 'Payment $102.90 completed'],
    [{ status: 'unknown' }, 'Payment status is not confirmed. Check payment history before trying again.'],
    [undefined, 'Payment status is not confirmed. Check payment history before trying again.'],
  ])('announces the returned charge outcome without assuming settlement: %j', async (payment, expected) => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    Object.assign(detail.customer, { billingMode: 'monthly_membership', monthlyRate: 100 });
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/customer-a')) return response(detail);
      if (path.endsWith('/charge-now')) return response({ success: true, payment });
      if (path.endsWith('/autopay-state')) return response({ state: 'active' });
      return response({});
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('tab', { name: 'Billing', exact: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Charge $100.00' }));
    await answer('Charge now?', 'Charge $100.00');
    expect(await screen.findByText(expected)).toHaveAttribute('role', 'status');
    expect(screen.queryByText('Charged $100.00 successfully')).not.toBeInTheDocument();
    const charges = fetch.mock.calls.filter(([url]) => String(url).endsWith('/charge-now'));
    expect(charges).toHaveLength(1);
    // the default is this month, posted as the month shown
    expect(charges[0][1]).toMatchObject({ method: 'POST', body: JSON.stringify({ billedMonth: etDateString().slice(0, 7), expectedAmount: 100 }) });
  });

  it('an earlier dues month picked beside Charge now is named in the confirm and posted, and resets for the next customer', async () => {
    vi.useFakeTimers({ now: new Date('2026-10-30T15:00:00Z'), toFake: ['Date'] });
    try {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      const details = { 'customer-a': customerDetail('customer-a', 'Avery'), 'customer-b': customerDetail('customer-b', 'Blair') };
      Object.values(details).forEach((d) => Object.assign(d.customer, { billingMode: 'monthly_membership', monthlyRate: 100 }));
      vi.stubGlobal('fetch', vi.fn((url) => {
        const path = String(url);
        const id = Object.keys(details).find((key) => path.endsWith(`/${key}`));
        if (id) return response(details[id]);
        if (path.endsWith('/charge-now')) return response({ success: true, payment: { status: 'processing', amount: '100.00' } });
        return response({});
      }));
      const view = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
      await screen.findByRole('heading', { name: 'Avery Customer' });
      view.container.querySelector('.c360-panel').scrollTo = vi.fn();
      fireEvent.click(screen.getByRole('tab', { name: 'Billing', exact: true }));
      const month = screen.getByRole('combobox', { name: 'Dues month' });
      expect([...month.options].map((o) => o.textContent)).toEqual(['October 2026', 'September 2026', 'August 2026']);
      expect(month).toHaveValue('2026-10');
      fireEvent.change(month, { target: { value: '2026-09' } });
      fireEvent.click(screen.getByRole('button', { name: 'Charge $100.00' }));
      expect(await screen.findByText('Charge Avery Customer $100.00 for September 2026 dues now?')).toBeInTheDocument();
      await answer('Charge now?', 'Charge $100.00');
      expect(await screen.findByText('Payment $100.00 is processing. Settlement is pending.')).toHaveAttribute('role', 'status');
      const charges = fetch.mock.calls.filter(([url]) => String(url).endsWith('/charge-now'));
      expect(charges).toHaveLength(1);
      expect(charges[0][1]).toMatchObject({ method: 'POST', body: '{"billedMonth":"2026-09","expectedAmount":100}' });

      // a month picked for one customer never carries to the next
      view.rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} embedded />);
      await screen.findByRole('heading', { name: 'Blair Customer' });
      expect(await screen.findByRole('combobox', { name: 'Dues month' })).toHaveValue('2026-10');
    } finally {
      vi.useRealTimers();
    }
  });

  it('announces a failed charge and clears the error after a processing retry', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    Object.assign(detail.customer, { billingMode: 'monthly_membership', monthlyRate: 100 });
    let failed = true;
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/customer-a')) return response(detail);
      if (path.endsWith('/charge-now')) return failed
        ? response({ error: 'Synthetic decline' }, 502)
        : response({ success: true, payment: { status: 'processing', amount: '100.00' } });
      return response({});
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('tab', { name: 'Billing', exact: true }));
    const charge = screen.getByRole('button', { name: 'Charge $100.00' });
    fireEvent.click(charge);
    await answer('Charge now?', 'Charge $100.00');
    expect(await screen.findByText('Synthetic decline')).toHaveAttribute('role', 'alert');
    failed = false;
    fireEvent.click(charge);
    await answer('Charge now?', 'Charge $100.00');
    expect(await screen.findByText('Payment $100.00 is processing. Settlement is pending.')).toHaveAttribute('role', 'status');
    expect(screen.queryByText('Synthetic decline')).not.toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/charge-now'))).toHaveLength(2);
  });

  it('a rate changed since the profile loaded charges nothing: the refusal shows, the profile is re-read, and the button shows the new rate', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    Object.assign(detail.customer, { billingMode: 'monthly_membership', monthlyRate: 100 });
    const refusal = 'The monthly rate changed to $120.00 after you confirmed $100.00. Nothing was charged. Check the rate and confirm again.';
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/customer-a')) return response(detail);
      if (path.endsWith('/charge-now')) {
        // the stored rate moved after the page loaded; the next profile read carries it
        detail.customer.monthlyRate = 120;
        return response({ error: refusal, rate_changed: true, current_amount: 120 }, 409);
      }
      return response({});
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('tab', { name: 'Billing', exact: true }));
    const profileReads = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/customers/customer-a')).length;
    const before = profileReads();
    fireEvent.click(screen.getByRole('button', { name: 'Charge $100.00' }));
    await answer('Charge now?', 'Charge $100.00');
    expect(await screen.findByText(refusal)).toHaveAttribute('role', 'alert');
    const charges = fetch.mock.calls.filter(([url]) => String(url).endsWith('/charge-now'));
    expect(charges).toHaveLength(1);
    expect(JSON.parse(charges[0][1].body)).toMatchObject({ expectedAmount: 100 });
    // the refusal re-reads the profile, so the button and the next confirm show the stored rate
    expect(await screen.findByRole('button', { name: 'Charge $120.00' })).toBeInTheDocument();
    expect(profileReads()).toBe(before + 1);
    expect(screen.getByText(refusal)).toBeInTheDocument();
  });

  it('a plain charge failure does not re-read the profile', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    Object.assign(detail.customer, { billingMode: 'monthly_membership', monthlyRate: 100 });
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/customer-a')) return response(detail);
      if (path.endsWith('/charge-now')) return response({ error: 'Synthetic decline' }, 502);
      return response({});
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('tab', { name: 'Billing', exact: true }));
    const profileReads = () => fetch.mock.calls.filter(([url]) => String(url).endsWith('/customers/customer-a')).length;
    const before = profileReads();
    fireEvent.click(screen.getByRole('button', { name: 'Charge $100.00' }));
    await answer('Charge now?', 'Charge $100.00');
    expect(await screen.findByText('Synthetic decline')).toHaveAttribute('role', 'alert');
    expect(profileReads()).toBe(before);
  });

  it('preserves technician texting when the admin-only conversation route is closed to it', async () => {
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/customer-a')) {
        const detail = customerDetail('customer-a', 'Avery');
        detail.customer.phone = '+19415550100';
        return response(detail);
      }
      if (path.split('?')[0].endsWith('/comms')) return response({ error: 'Admin access required' }, 403);
      if (path.endsWith('/communications/sms')) return response({ sent: true, providerMessageId: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
      return response({});
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: 'Text', exact: true }));
    const field = await screen.findByRole('textbox', { name: 'Text message' }, { timeout: 5000 });
    fireEvent.change(field, { target: { value: 'Service update' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send', exact: true })).toBeEnabled(), { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));
    expect(await screen.findByText('Choose a sending number before sending this message.', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/communications/sms'))).toHaveLength(0);
    const sender = screen.getByRole('combobox', { name: 'Send from' });
    const chosenLine = [...sender.options].find(option => option.value).value;
    fireEvent.change(sender, { target: { value: chosenLine } });
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));
    await waitFor(() => expect(field).toHaveValue(''));
    const sends = fetch.mock.calls.filter(([url]) => String(url).endsWith('/communications/sms'));
    expect(sends).toHaveLength(1);
    expect(JSON.parse(sends[0][1].body)).toMatchObject({ customerId: 'customer-a', to: '+19415550100', fromNumber: chosenLine, body: 'Service update' });
    // The technician's thread comes from the SMS log, not the admin-only /comms route; its own unread count is scoped
    // to this customer.
    expect(fetch.mock.calls.some(([url]) => String(url).split('?')[0].endsWith('/comms'))).toBe(false);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/communications/log?customerId=customer-a'))).toBe(true);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/unread-count?customerId=customer-a'))).toBe(true);
  }, 10000);

  it('refreshes the profile and timeline once after an admin message is sent', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    let sent = false;
    const fetchMock = vi.fn(url => {
      const path = String(url);
      if (path.endsWith('/customer-a')) {
        const detail = customerDetail('customer-a', sent ? 'Updated' : 'Avery');
        detail.customer.phone = '+19415550100';
        return response(detail);
      }
      if (path.split('?')[0].endsWith('/timeline')) return response({ timeline: [{ type: 'interaction', title: sent ? 'Saved message activity' : 'Existing activity', date: '2024-08-01T16:00:00Z' }] });
      if (path.endsWith('/communications/sms')) {
        sent = true;
        return response({ sent: true, providerMessageId: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
      }
      return response({ comms: [] });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: 'Text', exact: true }));
    const field = await screen.findByRole('textbox', { name: 'Text message' }, { timeout: 5000 });
    const sender = screen.getByRole('combobox', { name: 'Send from' });
    fireEvent.change(sender, { target: { value: [...sender.options].find(option => option.value).value } });
    fireEvent.change(field, { target: { value: 'Fixture service update' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));
    await waitFor(() => expect(field).toHaveValue(''), { timeout: 15000 });
    await waitFor(() => {
      expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/communications/sms'))).toHaveLength(1);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/customers/customer-a'))).toHaveLength(2);
      expect(fetchMock.mock.calls.filter(([url]) => String(url).split('?')[0].endsWith('/timeline'))).toHaveLength(2);
    }, { timeout: 15000 });
    await screen.findByRole('heading', { name: 'Updated Customer' }, { timeout: 15000 });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Activity', exact: true }));
    expect(await screen.findByText('Saved message activity')).toBeInTheDocument();
    expect(fetchMock.mock.calls.filter(([url]) => String(url).split('?')[0].endsWith('/timeline'))).toHaveLength(2);
    expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/customers/customer-a'))).toHaveLength(2);
  }, 25000);

  it('closes the message window and forgets its draft when the popup moves to another customer', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const people = { 'customer-a': ['Avery', '+19415550100'], 'customer-b': ['Blair', '+19415550101'] };
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url).split('?')[0];
      const person = people[path.split('/').pop()];
      if (person) {
        const detail = customerDetail(path.split('/').pop(), person[0]);
        detail.customer.phone = person[1];
        return response(detail);
      }
      if (path.endsWith('/communications/sms')) return response({ sent: true, providerMessageId: 'SMaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
      return response({ comms: [], timeline: [], commitments: [], enabled: true, has_more: false });
    }));
    const view = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Text' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Text message' }), { target: { value: 'Draft for Avery' } });

    view.rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} />);
    await screen.findByRole('heading', { name: 'Blair Customer' });
    expect(screen.queryByRole('dialog', { name: /^Conversation with/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Text' }));
    const field = await screen.findByRole('textbox', { name: 'Text message' });
    expect(field).toHaveValue('');
    const sender = screen.getByRole('combobox', { name: 'Send from' });
    fireEvent.change(sender, { target: { value: [...sender.options].find((option) => option.value).value } });
    fireEvent.change(field, { target: { value: 'For Blair' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));
    await waitFor(() => expect(field).toHaveValue(''));
    const sends = fetch.mock.calls.filter(([url]) => String(url).endsWith('/communications/sms'));
    expect(sends).toHaveLength(1);
    expect(JSON.parse(sends[0][1].body)).toMatchObject({ customerId: 'customer-b', to: '+19415550101', body: 'For Blair' });
  }, 15000);

  it('shows this customer\'s unread count beside Message and clears it after reading', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    let read = false;
    const readScope = { conversationIds: ['conversation-a', 'older-conversation-a'], readBefore: '2024-08-01T17:00:00Z' };
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.includes('/unread-count?customerId=customer-a')) return response({ conversations: read ? 0 : 2, messages: 5 });
      if (path.endsWith('/customer-a')) {
        const detail = customerDetail('customer-a', 'Avery');
        detail.customer.phone = '+19415550100';
        return response(detail);
      }
      if (path.split('?')[0].endsWith('/comms')) return response({ readScope, comms: [{ id: 'message-a', conversationId: 'conversation-a', channel: 'sms', direction: 'inbound', body: 'Service update', contactPhone: '+19415550100', createdAt: '2024-08-01T16:00:00Z', isRead: read }] });
      if (path.endsWith('/messages/read')) { read = true; return response({ success: true }); }
      return response({});
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByLabelText('2 conversations needing a reply');
    const historySizes = () => fetch.mock.calls.filter(([url]) => String(url).includes('/customer-a/comms?'))
      .map(([url]) => new URL(String(url), 'https://example.test').searchParams.get('limit'));
    await waitFor(() => expect(historySizes()).toEqual(['10']));
    expect(read).toBe(false);
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: /Text.*2 conversations needing a reply/ }));
    await screen.findByRole('textbox', { name: 'Text message' }, { timeout: 5000 });
    await waitFor(() => expect(screen.queryByLabelText('2 conversations needing a reply')).not.toBeInTheDocument());
    expect(read).toBe(true);
    expect(historySizes()).toEqual(['10', '50']);
    const readCall = fetch.mock.calls.find(([url]) => String(url).endsWith('/messages/read'));
    expect(JSON.parse(readCall[1].body)).toEqual({ messageIds: ['message-a'], ...readScope });
    const draft = screen.getByRole('textbox', { name: 'Text message' });
    fireEvent.change(draft, { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.queryByRole('dialog', { name: 'Conversation with Avery Customer' })).not.toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: 'Summary' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Text', exact: true }));
    expect(screen.getByRole('textbox', { name: 'Text message' })).toHaveValue('Keep this draft');
    expect(screen.getByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
  });

  it('shows a technician the history of their customer (owner 2026-12-30)', async () => {
    vi.stubGlobal('fetch', vi.fn((url) => {
      if (String(url).endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return String(url).split('?')[0].endsWith('/timeline') ? response({ timeline: [{ id: 'sms:1', type: 'sms', title: 'SMS received', description: 'Ants again' }] }) : response({});
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="comms" />);
    const history = await screen.findByRole('region', { name: 'Customer activity history' });
    expect((await within(history).findAllByText('Ants again')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Account activity' })).not.toBeInTheDocument();
  });

  it('does not request the admin-only payer list for a technician', async () => {
    vi.stubGlobal('fetch', vi.fn((url) => String(url).endsWith('/customer-a')
      ? response(customerDetail('customer-a', 'Avery'))
      : response({ error: 'Forbidden' }, 403)));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    expect(fetch.mock.calls.some(([url]) => String(url).split('?')[0].endsWith('/admin/payers'))).toBe(false);
  });

  it('still loads the payer list for an admin', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    vi.stubGlobal('fetch', vi.fn((url) => String(url).endsWith('/customer-a')
      ? response(customerDetail('customer-a', 'Avery'))
      : response({})));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).split('?')[0].endsWith('/admin/payers'))).toBe(true));
  });

  it.each(['initial load', 'earlier refresh'])(
    'keeps the newest saved profile when the %s finishes late', async (pendingKind) => {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      const older = deferred();
      const newer = deferred();
      let reads = 0;
      vi.stubGlobal('fetch', vi.fn(url => {
        if (!String(url).endsWith('/customers/customer-a')) return response({ timeline: [], payers: [] });
        reads += 1;
        if (pendingKind === 'earlier refresh' && reads === 1) return response(customerDetail('customer-a', 'Before'));
        return reads === (pendingKind === 'initial load' ? 1 : 2) ? older.promise : newer.promise;
      }));
      render(<IntelligenceBarPageDataProvider>
        <MutationTrigger customerId="customer-a" /><Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />
      </IntelligenceBarPageDataProvider>);
      if (pendingKind === 'earlier refresh') {
        await screen.findAllByText('Before Customer');
        fireEvent.click(screen.getByRole('button', { name: 'Saved fixture' }));
      }
      fireEvent.click(screen.getByRole('button', { name: 'Saved fixture' }));
      await act(async () => {
        newer.resolve(await response(customerDetail('customer-a', 'Newest')));
      });
      await screen.findAllByText('Newest Customer');
      await act(async () => {
        older.resolve(await response(customerDetail('customer-a', 'Stale')));
      });
      expect(screen.queryByText('Stale Customer')).not.toBeInTheDocument();
      expect(screen.getByText('Newest Customer')).toBeInTheDocument();
    },
  );

  it('an approved contact request stays approved and says so when the record cannot refresh after it', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const ask = { id: 'ask-1', name: 'Robin Sample', relationship: 'tenant', phone: '+19415550142', email: null };
    let approved = false;
    vi.stubGlobal('fetch', vi.fn((url, options) => {
      const path = String(url);
      if (path.includes('/contact-requests?customerId=customer-a')) return response({ request: approved ? null : ask });
      if (path.endsWith('/contact-requests/ask-1/preview')) return response({ request: ask, version: 'v1', effects: ['Nothing is sent now.'] });
      if (path.endsWith('/contact-requests/ask-1/approve') && options?.method === 'POST') { approved = true; return response({ approved: true }); }
      if (path.endsWith('/customer-a')) return approved ? Promise.reject(new Error('Refresh unavailable')) : response(customerDetail('customer-a', 'Avery'));
      return response({ timeline: [], payers: [] });
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check and approve' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('Robin Sample is now a contact.')).toBeInTheDocument();
    expect(await screen.findByText('The change was saved. Refresh this record to see it.')).toBeInTheDocument();
  });

  it('uses complete server balances instead of summing recent invoices, and tracks recipient changes', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    detail.customer.billingMode = 'per_application';
    detail.customer.monthlyRate = 0;
    detail.customer.annualValue = 1130;
    detail.customer.email = 'account@example.invalid';
    detail.invoices = [{ id: 'recent-invoice', status: 'sent', amount_due: 125 }];
    detail.billingSummary = { complete: true, openBalance: 1125, overdueBalance: 0, overdueCount: 0, asOf: '2024-07-01' };
    detail.notificationPrefs = { billing_contact_name: 'Accounts', billing_email: 'billing@example.invalid' };
    vi.stubGlobal('fetch', vi.fn((url) => String(url).endsWith('/customer-a') ? response(detail) : response({})));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    expect(screen.queryByRole('meter')).not.toBeInTheDocument();
    expect(screen.queryByText(/overdue invoice/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Billing', exact: true }));
    expect(screen.getByText('$1,125.00')).toBeInTheDocument();
    expect(screen.getByText('Per application', { exact: true })).toBeInTheDocument();
    expect(screen.queryByText('Monthly Rate', { exact: true })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Contacts', exact: true }));
    expect(screen.getByRole('button', { name: 'Saved' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Billing recipient email'), { target: { value: 'new-billing@example.invalid' } });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('renders the workspace in its parent and keeps older activity available', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const timeline = Array.from({ length: 46 }, (_, index) => ({ type: 'interaction', title: `History entry ${index + 1}`, date: '2024-07-02T16:00:00Z' }));
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.split('?')[0].endsWith('/timeline')) return response({ timeline });
      if (path.endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    }));
    const onClose = vi.fn();
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={onClose} embedded />);
    const name = await screen.findByRole('heading', { name: 'Avery Customer' });
    expect(container).toContainElement(name);
    expect(screen.queryByText('History entry 46')).not.toBeInTheDocument();
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('tab', { name: 'Activity', exact: true }));
    expect(screen.getByText('History entry 46')).toBeInTheDocument();
    expect(screen.getAllByRole('region', { name: 'Customer activity history' })).toHaveLength(1);
    const estimateLink = screen.getByRole('link', { name: 'Quote', exact: true });
    const estimateParams = new URL(estimateLink.href).searchParams;
    expect(estimateParams.get('customerId')).toBe('customer-a');
    expect(estimateParams.get('customerName')).toBe('Avery Customer');
    expect(estimateParams.get('address')).toContain('Unit 4');
    expect(screen.getByRole('link', { name: 'Book appointment', exact: true })).toHaveAttribute('href', '/admin/dispatch?tab=schedule&customer=customer-a&chooseTime=1');
    expect(screen.getByRole('link', { name: 'Invoices', exact: true })).toHaveAttribute('href', '/admin/invoices?customer=customer-a');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('dialog', { name: 'Edit customer' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit customer' })).not.toBeInTheDocument());
    expect(name).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('opens Billing for a technician, without the office actions', async () => {
    const detail = customerDetail('customer-a', 'Avery');
    detail.customer.phone = '+19415550100';
    vi.stubGlobal('fetch', vi.fn((url) => String(url).endsWith('/customer-a') ? response(detail) : response({})));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="billing" embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    expect(screen.queryByRole('link', { name: 'Quote', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Book appointment', exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('tabpanel', { name: 'Billing', exact: true })).toHaveTextContent('Balance');
    expect(screen.queryByRole('link', { name: /^(Manage invoices|All invoices)$/ })).not.toBeInTheDocument();
    expect(within(screen.getByRole('group', { name: 'Customer actions' })).getAllByRole('button').map((button) => button.textContent)).toEqual(['Text', 'Edit']);
    expect(screen.queryByRole('tab', { name: 'Documents', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Invoices', exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Prepay invoice' })).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Customer activity history' })).not.toBeInTheDocument();
  });

  it('shows a technician the saved cards, Auto Pay, credit, estimates and who pays, with nothing to press', async () => {
    const detail = { ...customerDetail('customer-a', 'Avery'), canOpenEstimates: true,
      cards: [{ method_type: 'card', card_brand: 'visa', last_four: '4242', exp_month: '4', exp_year: '2039', is_default: true }],
      estimates: [{ id: 'est-9', estimate_slug: 'QA-9', status: 'sent', service_interest: 'Mosquito', onetime_total: '180.00' }] };
    Object.assign(detail.customer, { billingLane: 'per_visit', payerName: 'Sample Property Management' });
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/customer-a')) return response(detail);
      if (path.endsWith('/autopay-state')) return response({ state: 'paused', paused_until: '2027-02-01T00:00:00.000Z' });
      if (path.endsWith('/credits')) return response({ balance: 25, ledger: [{ id: 'l1', delta: '25.00', balance_after: '25.00', source: 'manual', created_at: '2026-12-01T12:00:00Z' }] });
      return response({});
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="billing" embedded />);
    const billing = await screen.findByRole('tabpanel', { name: 'Billing', exact: true });
    await waitFor(() => expect(billing).toHaveTextContent('Paused until Feb 1, 2027'));
    for (const text of ['4242', 'Expires 4/2039', 'Account credit', 'Manual credit', 'Mosquito', '$180.00', 'Per visit']) expect(billing).toHaveTextContent(text);
    expect(within(billing).queryByRole('button')).not.toBeInTheDocument();
    expect(within(billing).queryByRole('combobox')).not.toBeInTheDocument();
    expect(within(billing).getByRole('link', { name: '#QA-9' })).toHaveAttribute('href', '/admin/walkup-estimate/estimate-est-9');
    fireEvent.click(screen.getByRole('tab', { name: 'Contacts', exact: true }));
    const contacts = await screen.findByRole('tabpanel', { name: 'Contacts', exact: true });
    expect(contacts).toHaveTextContent('Sample Property Management');
    expect(within(contacts).queryByRole('combobox')).not.toBeInTheDocument(); // the office picks the payer
    fireEvent.click(within(contacts).getByRole('switch', { name: 'Also email service reports to the billing recipient' }));
    const saved = () => fetch.mock.calls.find(([url, options]) => String(url).endsWith('/customer-a/notification-prefs') && options?.method === 'PUT');
    await waitFor(() => expect(JSON.parse(saved()[1].body)).toMatchObject({ serviceReportNotifyBilling: true }));
  });

  it('shows SMS follow-up to technicians in the workspace Activity section', async () => {
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      if (path.includes('/commitments/sms?customer_id=customer-a')) {
        return response({ commitments: [{ id: 'sms-1', party: 'waves', description: 'Send the estimate', overdue: true }], enabled: true, has_more: false });
      }
      return response({});
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="comms" embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    expect(await screen.findByTestId('sms-followup-summary')).toHaveTextContent('Send the estimate');
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it.each([{ events: [] }, { events: [{ type: 'interaction', title: 'Recovered fixture note' }] }])(
    'distinguishes unavailable history from successful empty/nonempty history after retry (%j)',
    async ({ events }) => {
      localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
      let failTimeline = true;
      vi.stubGlobal('fetch', vi.fn((url) => {
        const path = String(url);
        if (path.split('?')[0].endsWith('/timeline')) return failTimeline
          ? response({ error: 'Unavailable' }, 503)
          : response({ timeline: events });
        if (path.endsWith('/customer-a')) return failTimeline ? response(customerDetail('customer-a', 'Avery')) : response({ error: 'Profile unavailable' }, 503);
        return response({});
      }));
      render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="comms" />);
      expect(await screen.findByRole('alert')).toHaveTextContent('Could not load customer history.');
      expect(screen.getByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
      expect(screen.queryByText('No activity in this category.')).not.toBeInTheDocument();
      expect(screen.queryByText('0 events loaded')).not.toBeInTheDocument();
      failTimeline = false;
      fireEvent.click(screen.getByRole('button', { name: 'Retry customer history' }));
      expect(await screen.findByText(events.length ? 'Recovered fixture note' : 'No activity in this category.')).toBeInTheDocument();
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.getByText(events.length ? '1 event loaded' : '0 events loaded')).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
      expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/customers/customer-a'))).toHaveLength(1);
    },
  );

  it('ignores history from an old customer when switching records during retry', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const oldHistory = deferred();
    let attempts = 0;
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.split('?')[0].endsWith('/customer-a/timeline')) {
        attempts += 1;
        return attempts === 1 ? response({ error: 'Unavailable' }, 503) : oldHistory.promise;
      }
      if (path.split('?')[0].endsWith('/customer-b/timeline')) return response({ timeline: [{ title: 'Beta fixture note' }] });
      if (path.endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      if (path.endsWith('/customer-b')) return response(customerDetail('customer-b', 'Blake'));
      return response({});
    }));
    const { rerender } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="comms" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry customer history' }));
    await waitFor(() => expect(attempts).toBe(2));
    rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} initialTab="comms" />);
    expect(await screen.findByText('Beta fixture note')).toBeInTheDocument();
    await act(async () => {
      oldHistory.resolve(new Response(JSON.stringify({ timeline: [{ title: 'Stale Alpha note' }] })));
      await oldHistory.promise;
    });
    expect(screen.queryByText('Stale Alpha note')).not.toBeInTheDocument();
    expect(screen.getByText('Beta fixture note')).toBeInTheDocument();
    expect(screen.getByText('Blake Customer')).toBeInTheDocument();
  });

  it('shows the account-owner appointment-SMS box CHECKED when no preference is stored', async () => {
    // These pages (billing, booking) are office views: a technician's copy omits them.
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    // Opt-OUT semantics (20260725000001): an absent preference means the
    // account holder IS included, so a strict `=== true` here would render the
    // box unchecked while the send path actually texts them.
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/admin/customers/customer-a/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    }));

    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'Contacts' }));

    const box = await screen.findByRole('switch', {
      name: /Also send appointment texts to the account owner/i,
    });
    expect(box).toBeChecked();

    // Same for the service-report sibling (20260725000003) — 3 real accounts
    // were receiving none of their own reports under the old opt-in default.
    const reportBox = screen.getByRole('switch', {
      name: /Also email service reports to the account owner/i,
    });
    expect(reportBox).toBeChecked();
  });

  it.each([
    ['appointmentNotifyPrimary', 'appointment_notify_primary', /Also send appointment texts to the account owner/, true],
    ['serviceReportNotifyPrimary', 'service_report_notify_primary', /Also email service reports to the account owner/, true],
    ['serviceReportNotifyBilling', 'service_report_notify_billing', /Also email service reports to the billing recipient/, false],
  ])('preserves the default, patch keys, and failed-save rollback for %s', async (apiKey, storedKey, label, defaultValue) => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const save = deferred();
    vi.stubGlobal('fetch', vi.fn((url, options) => {
      const path = String(url);
      if (path.endsWith('/notification-prefs') && options.method === 'PUT') return save.promise;
      if (path.endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="contacts" />);
    const checkbox = await screen.findByRole('switch', { name: label });
    expect(checkbox.getAttribute("aria-checked")).toBe(String(defaultValue));
    fireEvent.click(checkbox);
    expect(checkbox.getAttribute("aria-checked")).toBe(String(!defaultValue));
    const call = fetch.mock.calls.find(([url]) => String(url).endsWith('/notification-prefs'));
    expect(JSON.parse(call[1].body)).toEqual({ [apiKey]: !defaultValue, [storedKey]: !defaultValue });
    await act(async () => { save.resolve(await response({ error: 'Preference update unavailable' }, 503)); });
    expect(await screen.findByText('Preference update unavailable')).toBeInTheDocument();
    expect(checkbox.getAttribute("aria-checked")).toBe(String(defaultValue));
  });

  it.each(['admin', 'technician'])('offers reports to the billing recipient only once the typed email is saved (%s)', async (role) => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role }));
    vi.stubGlobal('fetch', vi.fn((url) => (String(url).endsWith('/customer-a') ? response(customerDetail('customer-a', 'Avery')) : response({}))));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="contacts" />);
    const reports = await screen.findByRole('switch', { name: 'Also email service reports to the billing recipient' });
    expect(reports).toBeEnabled();
    fireEvent.change(screen.getByLabelText('Billing recipient email'), { target: { value: 'new@example.invalid' } });
    expect(reports).toBeDisabled();
    fireEvent.click(screen.getByText('Also send appointment texts to the account owner'));
    // For a technician only the switch itself answers a tap; in the office the whole row does.
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/notification-prefs'))).toBe(role === 'admin');
  });

  it('deduplicates a new payer and assigns the returned payer to this customer', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    vi.stubGlobal('fetch', vi.fn((url, options) => {
      const path = String(url);
      if (path.endsWith('/payers') && options.method === 'POST') {
        return response({ payer: { id: 'payer-fixture', display_name: 'Fixture accounts' }, deduped: true });
      }
      if (path.endsWith('/customer-a') && options.method === 'PUT') {
        detail.customer.payerId = JSON.parse(options.body).payerId;
        return response({ success: true });
      }
      if (path.endsWith('/customer-a')) return response(detail);
      return response({});
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="contacts" />);
    fireEvent.change(await screen.findByRole('combobox', { name: 'Default bill-to' }), { target: { value: '__new__' } });
    fireEvent.change(screen.getByLabelText('Payer name *'), { target: { value: ' Fixture accounts ' } });
    fireEvent.change(screen.getByLabelText('Invoice email (AP)'), { target: { value: ' ACCOUNTS@EXAMPLE.INVALID ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create & select' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Default bill-to' })).toHaveValue('payer-fixture'));
    expect(screen.getByText(/Matched existing payer/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Payer name *')).not.toBeInTheDocument();
    const create = fetch.mock.calls.find(([url, options]) => String(url).endsWith('/payers') && options.method === 'POST');
    expect(JSON.parse(create[1].body)).toEqual({ displayName: 'Fixture accounts', apEmail: 'accounts@example.invalid', dedupeByEmail: true });
    const assign = fetch.mock.calls.find(([url, options]) => String(url).endsWith('/customer-a') && options.method === 'PUT');
    expect(JSON.parse(assign[1].body)).toEqual({ payerId: 'payer-fixture' });
  });

  it('renders SMS and call summaries with only available or legacy recording ids', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    detail.customer.phone = '+19415550100';
    const comms = [
      { id: 'sms-fixture', channel: 'sms', direction: 'inbound', body: 'SMS fixture body' },
      { id: 'call-fixture', channel: 'voice', direction: 'inbound', aiSummary: 'Available call summary', durationSeconds: 65, media: [{ type: 'recording', available: true, sid: 'recording-fixture' }] },
      { id: 'unavailable-fixture', channel: 'voice', direction: 'outbound', body: 'Unavailable call summary', media: [{ type: 'recording', available: false, sid: 'recording-hidden' }] },
      { id: 'legacy-fixture', channel: 'voice', direction: 'outbound', body: 'Legacy call summary', recordingSid: 'recording-legacy' },
    ];
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.split('?')[0].endsWith('/comms')) return response({ comms });
      if (path.endsWith('/customer-a')) return response(detail);
      return response({});
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Text' }));
    expect(await within(await screen.findByRole('dialog', { name: 'Conversation with Avery Customer' })).findByText('SMS fixture body')).toBeInTheDocument();
    expect(screen.getByText('Available call summary')).toBeInTheDocument();
    expect(screen.getByText('Unavailable call summary')).toBeInTheDocument();
    expect(screen.getByText('Legacy call summary')).toBeInTheDocument();
    expect(screen.getByText('1m 5s')).toBeInTheDocument();
    expect(screen.getAllByTestId('call-recording').map(node => node.dataset.recordingId)).toEqual(['recording-legacy', 'recording-fixture']);
  });

  it('discards an old conversation response after switching customers', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const oldComms = deferred();
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.includes('/unread-count?customerId=')) return response({ conversations: 1, messages: 1 });
      if (path.split('?')[0].endsWith('/customer-a/comms')) return oldComms.promise;
      if (path.split('?')[0].endsWith('/customer-b/comms')) return response({ comms: [{ id: 'new-message', channel: 'sms', direction: 'inbound', body: 'Current customer message' }] });
      if (path.endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      if (path.endsWith('/customer-b')) return response(customerDetail('customer-b', 'Blair'));
      return response({});
    }));
    const { rerender } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).split('?')[0].endsWith('/customer-a/comms'))).toBe(true));
    rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} />);
    expect(await screen.findByText('Current customer message')).toBeInTheDocument();
    await act(async () => {
      oldComms.resolve(await response({ comms: [{ id: 'old-message', channel: 'sms', direction: 'inbound', body: 'Old customer message' }] }));
    });
    expect(screen.queryByText('Old customer message')).not.toBeInTheDocument();
    expect(screen.getByText('Current customer message')).toBeInTheDocument();
  });

  it('shows the service addresses to both roles, and only an admin may add one', async () => {
    const fetchFor = () => vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/admin/customers/customer-a/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a/properties')) return response({ properties: [] });
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    });

    // Technician (beforeEach role).
    vi.stubGlobal('fetch', fetchFor());
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Property' }));
    expect(await screen.findByTestId('customer-properties-panel')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add service address' })).not.toBeInTheDocument();
    cleanup();

    // Admin: panel renders and loads the list.
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const adminFetch = fetchFor();
    vi.stubGlobal('fetch', adminFetch);
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Property' }));
    expect(await screen.findByTestId('customer-properties-panel')).toBeInTheDocument();
    await waitFor(() => expect(adminFetch.mock.calls.some(([u]) => String(u).endsWith('/properties'))).toBe(true));
  });

  it('refetches the service-addresses panel after ANY profile save, even with an unchanged address', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const fetchMock = vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/admin/customers/customer-a/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a/properties')) return response({ properties: [] });
      if (path.endsWith('/admin/customers/customer-a') && options.method === 'PUT') return response({ success: true });
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Property' }));
    await screen.findByTestId('customer-properties-panel');
    const propertyFetches = () => fetchMock.mock.calls.filter(([u]) => String(u).endsWith('/admin/customers/customer-a/properties')).length;
    await waitFor(() => expect(propertyFetches()).toBe(1));

    // Edit → Save with nothing changed (address tuple identical).
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    await screen.findByRole('dialog', { name: 'Edit customer' });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(([, o]) => o?.method === 'PUT')).toBe(true));
    await waitFor(() => expect(propertyFetches()).toBe(2));
  });

  it('refreshes the primary address review after a profile save for the same customer', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    let geocodeReads = 0;
    const geocodeRecord = (address, status) => ({
      enabled: true,
      customer: {
        id: 'customer-a', first_name: 'Avery', last_name: 'Customer', address_line1: address,
        address_line2: '', city: 'Naples', state: 'FL', zip: '34102', latitude: 27.49, longitude: -82.57,
      },
      review: status === 'verified'
        ? { status, source: 'site_visit', reviewed_at: '2026-09-24T15:30:00.000Z' }
        : { status, reason: 'address_changed', source: 'automatic' },
      revision: `revision-${geocodeReads}`,
    });
    const fetchMock = vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.includes('/admin/customer-geocodes/customer-a')) {
        geocodeReads += 1;
        return response(geocodeReads === 1
          ? geocodeRecord('100 Old Address', 'verified')
          : geocodeRecord('200 Current Address', 'needs_pin'));
      }
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/admin/customers/customer-a/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a') && options.method === 'PUT') return response({ success: true });
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Primary service location review/ }));
    expect(await screen.findByText('100 Old Address, Naples, FL, 34102')).toBeInTheDocument();
    expect(screen.getByText('Verified')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save' }));

    expect(await screen.findByText('200 Current Address, Naples, FL, 34102')).toBeInTheDocument();
    expect(geocodeReads).toBe(2);
    expect(screen.getByText('Pin needs review')).toBeInTheDocument();
    expect(screen.queryByText('100 Old Address, Naples, FL, 34102')).not.toBeInTheDocument();
    expect(screen.queryByText('Verified')).not.toBeInTheDocument();
  });

  it('reports a resolved address review once as a customer mutation', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const onCustomerMutation = vi.fn();
    const review = {
      enabled: true,
      customer: {
        id: 'customer-a', first_name: 'Avery', last_name: 'Customer', address_line1: '100 Retry Ave',
        address_line2: '', city: 'Naples', state: 'FL', zip: '34102', latitude: null, longitude: null,
      },
      review: { status: 'provider_unavailable', reason: 'provider_unavailable', source: 'automatic' },
      revision: 'revision-1',
    };
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/admin/customer-geocodes/customer-a/resolve')) return response(review);
      if (path.endsWith('/admin/customer-geocodes/customer-a')) return response(review);
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    }));

    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} onCustomerMutation={onCustomerMutation} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Primary service location review/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(onCustomerMutation).toHaveBeenCalledWith({ customerId: 'customer-a', action: 'update' }));
    expect(onCustomerMutation).toHaveBeenCalledOnce();
  });

  it('reports a resolved address review when the profile reload fails', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const onCustomerMutation = vi.fn();
    const review = {
      enabled: true,
      customer: {
        id: 'customer-a', first_name: 'Avery', last_name: 'Customer', address_line1: '100 Retry Ave',
        address_line2: '', city: 'Naples', state: 'FL', zip: '34102', latitude: null, longitude: null,
      },
      review: { status: 'provider_unavailable', reason: 'provider_unavailable', source: 'automatic' },
      revision: 'revision-1',
    };
    let customerReads = 0;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/admin/customer-geocodes/customer-a/resolve') && options.method === 'POST') return response(review);
      if (path.endsWith('/admin/customer-geocodes/customer-a')) return response(review);
      if (path.endsWith('/admin/customers/customer-a')) {
        customerReads += 1;
        return customerReads === 1
          ? response(customerDetail('customer-a', 'Avery'))
          : response({ error: 'Synthetic profile reload failure' }, 503);
      }
      return response({});
    }));

    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} onCustomerMutation={onCustomerMutation} />);
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Primary service location review/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));

    await waitFor(() => expect(onCustomerMutation).toHaveBeenCalledWith({ customerId: 'customer-a', action: 'update' }));
    expect(onCustomerMutation).toHaveBeenCalledOnce();
    expect(await screen.findByText(/customer profile could not refresh/i)).toBeInTheDocument();
  });

  function unresolvedGeocodeFetchMock() {
    const review = {
      enabled: true,
      customer: {
        id: 'customer-a', first_name: 'Avery', last_name: 'Customer', address_line1: '100 Retry Ave',
        address_line2: '', city: 'Naples', state: 'FL', zip: '34102', latitude: null, longitude: null,
      },
      review: { status: 'provider_unavailable', reason: 'provider_unavailable', source: 'automatic' },
      revision: 'revision-1',
    };
    return vi.fn((url) => {
      const path = String(url).split('?')[0];
      if (path.endsWith('/admin/customer-geocodes/customer-a')) return response(review);
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      return response({});
    });
  }

  // One of 3+ consecutive Codex rounds finding a new unguarded path that
  // unmounts an open address-review draft. Rather than patch this one
  // control, the panel now reports "draft active" upward and a single
  // guard (requestTabChange, via useCustomerProfileNavigation's
  // guardNavigateAway) sits in front of every control that would unmount
  // it — this test pins the tab-switch path.
  it('keeps arrow-key tab navigation behind the address-review draft guard', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    vi.stubGlobal('fetch', unresolvedGeocodeFetchMock());

    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /Primary service location review/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review location' }));
    await screen.findByLabelText('Evidence');

    const summary = screen.getByRole('tab', { name: 'Summary' });
    const activity = screen.getByRole('tab', { name: 'Activity' });
    summary.focus();
    fireEvent.keyDown(summary, { key: 'ArrowRight' });
    const dialog = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(dialog).toHaveTextContent('Discard the unsaved address review draft?');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    // Declined: the switch never happened, the draft form is still there.
    expect(summary).toHaveAttribute('aria-selected', 'true');
    expect(activity).toHaveAttribute('aria-selected', 'false');
    expect(activity).toHaveFocus();
    expect(screen.getByLabelText('Evidence')).toBeInTheDocument();

    summary.focus();
    fireEvent.keyDown(summary, { key: 'ArrowRight' });
    fireEvent.click(await screen.findByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(activity).toHaveAttribute('aria-selected', 'true'));
    expect(activity).toHaveFocus();
    expect(screen.getByRole('tabpanel', { name: 'Activity' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Evidence')).not.toBeInTheDocument();
  });

  // Same choke point, but the control lives OUTSIDE this component's own
  // subtree: Customer360Workspace's "All customers" button is a sibling of
  // the embedded profile, not a descendant, so it can only see the draft
  // through the lifted onDraftActiveChange callback.
  it('guards the Workspace "All customers" button while an address-review draft is open', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    vi.stubGlobal('fetch', unresolvedGeocodeFetchMock());
    const onClose = vi.fn();

    render(
      <Customer360Workspace selectedId="customer-a" initialTab="overview" onSelect={vi.fn()} onClose={onClose} onCustomerMutation={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Primary service location review/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review location' }));
    await screen.findByLabelText('Evidence');

    fireEvent.click(screen.getByRole('button', { name: 'All customers' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(dialog).toHaveTextContent('Discard the unsaved address review draft?');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'All customers' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard draft' }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });

  it('saves a city correction without resubmitting unchanged shared contacts or billing settings', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    detail.customer.address.city = 'Duette';
    detail.customer.email = 'shared@example.test';
    detail.customer.phone = '+12025550123';
    detail.customer.monthlyRate = 0;
    let savedPayload;
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.endsWith('/admin/customers/customer-a') && options.method === 'PUT') {
        savedPayload = JSON.parse(options.body);
        if ('email' in savedPayload || 'phone' in savedPayload) {
          return response({ error: 'contact_exists_on_another_account' }, 409);
        }
        detail.customer.address.city = savedPayload.city;
        return response({ success: true });
      }
      if (path.endsWith('/admin/customers/customer-a')) return response(detail);
      return response({});
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    await screen.findAllByText('Avery Customer');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByDisplayValue('Duette'), { target: { value: 'Parrish' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit customer' })).not.toBeInTheDocument());
    expect(savedPayload).toEqual({
      addressLine1: 'customer-a Main St', addressLine2: 'Unit 4', city: 'Parrish', state: 'FL', zip: '34102',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByDisplayValue('Parrish')).toBeInTheDocument();
  });

  it('flags partially refunded payments in the payment history', async () => {
    // These pages (billing, booking) are office views: a technician's copy omits them.
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    // A partial refund must not render like an untouched paid row — the
    // gross amount would read as fully collected while Lifetime Rev drops.
    const detail = customerDetail('customer-a', 'Avery');
    detail.payments = [{
      id: 'pay-1', amount: '100.00', refund_amount: '40.00', refund_status: 'partial',
      status: 'paid', processor: 'stripe', card_brand: 'VISA', last_four: '4242',
      payment_date: '2026-08-01',
    }];
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/admin/customers/customer-a/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a')) return response(detail);
      return response({});
    }));

    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="billing" />);
    expect(await screen.findByText('$40.00 refunded')).toBeInTheDocument();
  });

  it('never renders stale customer actions when a customer switch fails', async () => {
    // These pages (billing, booking) are office views: a technician's copy omits them.
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    let failSecond = false;
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/admin/customers/customer-a/timeline')) return response({ timeline: [] });
      if (path.split('?')[0].endsWith('/admin/customers/customer-b/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      if (path.endsWith('/admin/customers/customer-b')) {
        return failSecond
          ? response({ error: 'Profile unavailable' }, 503)
          : response(customerDetail('customer-b', 'Blair'));
      }
      return response({});
    }));

    const { rerender } = render(
      <Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />,
    );
    expect(await screen.findByRole('heading', { name: 'Avery Customer' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Book appointment' })).toBeInTheDocument();

    failSecond = true;
    rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} />);

    expect(await screen.findByText('Failed to load customer')).toBeInTheDocument();
    expect(screen.queryAllByText('Avery Customer')).toHaveLength(0);
    expect(screen.queryByRole('link', { name: 'Book appointment' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back' })).toBeInTheDocument();

    failSecond = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Blair Customer' })).toBeInTheDocument();
  });

  it('ignores a late response from the previously selected customer', async () => {
    // These pages (billing, booking) are office views: a technician's copy omits them.
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const first = deferred();
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a')) return first.promise;
      if (path.endsWith('/admin/customers/customer-b')) return response(customerDetail('customer-b', 'Blair'));
      return response({});
    }));

    const { rerender } = render(
      <Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />,
    );
    rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} />);
    expect(await screen.findByRole('heading', { name: 'Blair Customer' })).toBeInTheDocument();

    await act(async () => {
      first.resolve(new Response(JSON.stringify(customerDetail('customer-a', 'Avery')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }));
      await first.promise;
    });

    expect(screen.getByRole('heading', { name: 'Blair Customer' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Book appointment' })).toHaveAttribute(
      'href',
      '/admin/dispatch?tab=schedule&customer=customer-b&chooseTime=1',
    );
    expect(screen.queryAllByText('Avery Customer')).toHaveLength(0);
  });

  it('closes customer-scoped edit state when navigation selects another customer', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    vi.stubGlobal('fetch', vi.fn((url) => {
      const path = String(url);
      if (path.endsWith('/admin/payers')) return response({ payers: [] });
      if (path.split('?')[0].endsWith('/timeline')) return response({ timeline: [] });
      if (path.endsWith('/admin/customers/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      if (path.endsWith('/admin/customers/customer-b')) return response(customerDetail('customer-b', 'Blair'));
      return response({});
    }));

    const { rerender } = render(
      <Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />,
    );
    await screen.findAllByText('Avery Customer');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('dialog', { name: 'Edit customer' })).toBeInTheDocument();

    rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} />);
    expect(screen.queryAllByText('Avery Customer')).toHaveLength(0);
    expect(screen.queryByRole('dialog', { name: 'Edit customer' })).not.toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Blair Customer' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Edit customer' })).not.toBeInTheDocument();
  });

  it('does not let a completed A save start a profile refresh after switching to B', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const savedA = deferred();
    const loadedB = deferred();
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      const path = String(url);
      if (path.endsWith('/customer-a') && options.method === 'PUT') return savedA.promise;
      if (path.endsWith('/customer-a')) return response(customerDetail('customer-a', 'Avery'));
      if (path.endsWith('/customer-b')) return loadedB.promise;
      return response({ timeline: [], payers: [] });
    }));
    const view = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    await screen.findAllByText('Avery Customer');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByDisplayValue('Naples'), { target: { value: 'Parrish' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    view.rerender(<Customer360ProfileV2 customerId="customer-b" onClose={vi.fn()} />);
    await act(async () => { savedA.resolve(await response({ success: true })); });
    await act(async () => { loadedB.resolve(await response(customerDetail('customer-b', 'Blair'))); });
    await screen.findAllByText('Blair Customer');
    expect(screen.queryByText('Avery Customer')).not.toBeInTheDocument();
    expect(fetch.mock.calls.filter(([url, options]) => String(url).endsWith('/customers/customer-a') && !options.method)).toHaveLength(1);
  });

  it('surfaces a failed refresh after a successful signup cancellation', async () => {
    const onDone = vi.fn().mockRejectedValue(new Error('Refresh unavailable'));
    vi.stubGlobal('fetch', vi.fn((url, options = {}) => {
      if (options.method === 'POST') {
        return response({
          invoicesVoided: [], visitsCancelled: 0, refunded: 25, email: { ok: true },
        });
      }
      return response({
        eligible: true,
        blockers: [],
        invoices: [],
        terms: [],
        visits: [],
        refundTotal: 25,
      });
    }));

    render(
      <CancelSignupModal
        customer={{ id: 'customer-a' }}
        onClose={vi.fn()}
        onDone={onDone}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Cancel & refund $25.00 now' }));
    expect(await screen.findByText(/Cancellation succeeded, but the customer profile could not refresh: Refresh unavailable/))
      .toBeInTheDocument();
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  describe('RefundPaymentModal', () => {
    const stripePayment = (overrides = {}) => ({
      id: 'pay-1',
      amount: '202.00',
      refund_amount: null,
      refund_status: null,
      status: 'paid',
      processor: 'stripe',
      card_brand: 'MASTERCARD',
      last_four: '9564',
      payment_date: '2026-08-21',
      ...overrides,
    });

    it('posts the entered partial amount and reports success', async () => {
      const fetchMock = vi.fn(() => response({ id: 'pay-1', refund_amount: 50 }));
      vi.stubGlobal('fetch', fetchMock);
      const onDone = vi.fn().mockResolvedValue();

      render(
        <RefundPaymentModal
          customer={{ id: 'customer-a', firstName: 'Avery', lastName: 'Customer' }}
          payment={stripePayment()}
          onClose={vi.fn()}
          onDone={onDone}
        />,
      );

      // Defaults to the full remaining balance.
      const input = screen.getByLabelText('Refund amount');
      expect(input).toHaveValue(202);

      fireEvent.change(input, { target: { value: '50.00' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refund $50.00' }));

      expect(await screen.findByText(/Refund issued:/)).toBeInTheDocument();
      expect(screen.getByText('$50.00')).toBeInTheDocument();
      expect(onDone).toHaveBeenCalledTimes(1);

      const post = fetchMock.mock.calls.find(([, opts]) => opts?.method === 'POST');
      expect(post[0]).toContain('/admin/customers/customer-a/refund');
      expect(JSON.parse(post[1].body)).toEqual({
        paymentId: 'pay-1',
        amount: 50,
        reason: 'requested_by_customer',
      });
    });

    it('reports the attempt-specific gross even when a concurrent refund inflated the cumulative total', async () => {
      // Entering $50 on a surcharged payment issues $50 + the prorated
      // surcharge share; the success state must report what THIS attempt
      // issued (refund_issued_amount). The cumulative refund_amount here
      // includes a concurrent $20 refund that landed mid-request — a
      // snapshot diff would wrongly report $71.50.
      vi.stubGlobal('fetch', vi.fn(() => response({
        id: 'pay-1', refund_amount: '71.50', refund_issued_amount: '51.50',
      })));

      render(
        <RefundPaymentModal
          customer={{ id: 'customer-a', firstName: 'Avery', lastName: 'Customer' }}
          payment={stripePayment({ surcharge_amount_cents: 600 })}
          onClose={vi.fn()}
          onDone={vi.fn().mockResolvedValue()}
        />,
      );

      fireEvent.change(screen.getByLabelText('Refund amount'), { target: { value: '50.00' } });
      fireEvent.click(screen.getByRole('button', { name: 'Refund $50.00' }));

      expect(await screen.findByText(/Refund issued:/)).toBeInTheDocument();
      expect(screen.getByText('$51.50')).toBeInTheDocument();
      expect(screen.getByText(/includes the returned card-surcharge share/)).toBeInTheDocument();
    });

    it('caps the entry at the remaining BASE balance on a surcharged payment', async () => {
      // The entered amount is base dollars and the server grosses it up by
      // the surcharge share, capped at the gross remaining — so on a
      // $102.90 charge ($100 base + $2.90 surcharge) an entry of $102 would
      // say "Refund $102.00" while actually fully refunding $102.90. The
      // cap and default must be the remaining base.
      const fetchMock = vi.fn(() => response({}));
      vi.stubGlobal('fetch', fetchMock);

      render(
        <RefundPaymentModal
          customer={{ id: 'customer-a', firstName: 'Avery', lastName: 'Customer' }}
          payment={stripePayment({ amount: '102.90', surcharge_amount_cents: 290 })}
          onClose={vi.fn()}
          onDone={vi.fn()}
        />,
      );

      const input = screen.getByLabelText('Refund amount');
      expect(input).toHaveValue(100);
      expect(screen.getByText(/The \$2\.90 card-surcharge share is returned automatically/)).toBeInTheDocument();

      fireEvent.change(input, { target: { value: '102.00' } });
      expect(screen.getByText(/Enter an amount between \$0\.01 and \$100\.00/)).toBeInTheDocument();
      const confirmButton = screen.getByRole('button', { name: 'Refund' });
      expect(confirmButton).toBeDisabled();
      fireEvent.click(confirmButton);
      expect(fetchMock.mock.calls.some(([, opts]) => opts?.method === 'POST')).toBe(false);
    });

    it('caps the entry at the remaining balance of a partially refunded payment', async () => {
      const fetchMock = vi.fn(() => response({}));
      vi.stubGlobal('fetch', fetchMock);

      render(
        <RefundPaymentModal
          customer={{ id: 'customer-a', firstName: 'Avery', lastName: 'Customer' }}
          // App path stamps Stripe's own status on partials — 'succeeded',
          // not 'partial' — so the remaining math can't key off refund_status.
          payment={stripePayment({ refund_amount: '50.00', refund_status: 'succeeded' })}
          onClose={vi.fn()}
          onDone={vi.fn()}
        />,
      );

      const input = screen.getByLabelText('Refund amount');
      expect(input).toHaveValue(152);

      fireEvent.change(input, { target: { value: '200.00' } });
      expect(screen.getByText(/Enter an amount between \$0\.01 and \$152\.00/)).toBeInTheDocument();
      const confirmButton = screen.getByRole('button', { name: 'Refund' });
      expect(confirmButton).toBeDisabled();
      fireEvent.click(confirmButton);
      expect(fetchMock.mock.calls.some(([, opts]) => opts?.method === 'POST')).toBe(false);
    });

    it('keeps the server rejection visible without closing the modal', async () => {
      vi.stubGlobal('fetch', vi.fn(() => response({ error: 'Payment is already fully refunded' }, 400)));
      const onClose = vi.fn();

      render(
        <RefundPaymentModal
          customer={{ id: 'customer-a', firstName: 'Avery', lastName: 'Customer' }}
          payment={stripePayment()}
          onClose={onClose}
          onDone={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Refund $202.00' }));
      expect(await screen.findByText(/already fully refunded/)).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
      // Still re-attemptable after the error.
      expect(screen.getByRole('button', { name: 'Refund $202.00' })).toBeEnabled();
    });

    it('swallows Escape while a refund is in flight, then owns Escape itself so the profile never hears it', async () => {
      const pending = deferred();
      vi.stubGlobal('fetch', vi.fn(() => pending.promise));
      // Stand-in for the profile-level window keydown handler. The modal owns
      // Escape while open (useModalFocus stops it at the document), so the
      // profile's handler must never fire from inside a sub-modal — neither
      // mid-request (swallowed) nor afterwards (closes the modal only).
      const profileEsc = vi.fn();
      const profileHandler = (e) => { if (e.key === 'Escape') profileEsc(); };
      const onClose = vi.fn();
      window.addEventListener('keydown', profileHandler);
      try {
        render(
          <RefundPaymentModal
            customer={{ id: 'customer-a', firstName: 'Avery', lastName: 'Customer' }}
            payment={stripePayment()}
            onClose={onClose}
            onDone={vi.fn().mockResolvedValue()}
          />,
        );

        fireEvent.click(screen.getByRole('button', { name: 'Refund $202.00' }));
        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(profileEsc).not.toHaveBeenCalled();
        expect(onClose).not.toHaveBeenCalled();

        await act(async () => {
          pending.resolve(new Response(JSON.stringify({ id: 'pay-1', refund_issued_amount: '202.00' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }));
          await pending.promise;
        });
        expect(await screen.findByText(/Refund issued:/)).toBeInTheDocument();

        fireEvent.keyDown(document.body, { key: 'Escape' });
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(profileEsc).not.toHaveBeenCalled();
      } finally {
        window.removeEventListener('keydown', profileHandler);
      }
    });

    it('surfaces a failed refresh after a successful refund', async () => {
      vi.stubGlobal('fetch', vi.fn(() => response({ id: 'pay-1' })));
      const onDone = vi.fn().mockRejectedValue(new Error('Refresh unavailable'));

      render(
        <RefundPaymentModal
          customer={{ id: 'customer-a', firstName: 'Avery', lastName: 'Customer' }}
          payment={stripePayment()}
          onClose={vi.fn()}
          onDone={onDone}
        />,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Refund $202.00' }));
      expect(await screen.findByText(/The refund went through, but the customer profile could not refresh: Refresh unavailable/))
        .toBeInTheDocument();
      expect(onDone).toHaveBeenCalledTimes(1);
    });
  });
  it('waits for a successful history retry before choosing the composer sending line', async () => {
    await import('../../pages/admin/CommunicationsPageV2');
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    let failHistory = true;
    let reads = 0;
    vi.stubGlobal('fetch', vi.fn((url) => {
      const parsed = new URL(String(url), 'https://fixture.invalid');
      if (parsed.pathname.endsWith('/customer-a')) {
        const detail = customerDetail('customer-a', 'Avery');
        detail.customer.phone = '+12025550100';
        return response(detail);
      }
      if (parsed.pathname.endsWith('/comms')) {
        reads += 1;
        return failHistory ? response({ error: 'Messages unavailable' }, 503) : response({ comms: [
          { id: 'recovered-line', channel: 'sms', direction: 'inbound', body: 'Recovered context',
            contactPhone: '+12025550100', ourEndpointId: '+12025550199', ourEndpointLabel: 'Fixture service line' },
        ] });
      }
      return response({ timeline: [], commitments: [], enabled: true, has_more: false });
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    await waitFor(() => expect(reads).toBe(1));
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: 'Text', exact: true }));
    await waitFor(() => expect(reads).toBe(2));
    await screen.findByText('Messages unavailable');
    await act(async () => {});
    expect(screen.queryByRole('combobox', { name: 'Send from' })).not.toBeInTheDocument();
    failHistory = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Send from' })).toHaveValue('+12025550199'));
  });

  it('uses prefetched SMS context beyond a call-only page when the opening refresh fails', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const prefetched = deferred();
    const refreshed = deferred();
    let reads = 0;
    const thread = {
      readScope: { conversationIds: ['other-line'], readBefore: '2024-08-01T17:00:00Z' },
      comms: Array.from({ length: 50 }, (_, i) => ({ id: `call-${i}`, channel: 'voice', direction: 'inbound', body: `Newer call ${i}` })),
      composerComms: [{ id: 'line-message', channel: 'sms', direction: 'inbound', body: 'Use this sending line', contactPhone: '+12025550100', ourEndpointId: '+12025550199', ourEndpointLabel: 'Fixture service line' }],
    };
    vi.stubGlobal('fetch', vi.fn((url) => {
      const parsed = new URL(String(url), 'https://fixture.invalid');
      if (parsed.pathname.endsWith('/customer-a')) {
        const detail = customerDetail('customer-a', 'Avery');
        detail.customer.phone = '+12025550100';
        return response(detail);
      }
      if (parsed.pathname.endsWith('/comms')) {
        if (parsed.searchParams.get('channel') === 'voice') return response({ comms: [] });
        reads += 1;
        if (reads === 1) return prefetched.promise;
        return reads === 2 ? refreshed.promise : response(thread);
      }
      return response({ timeline: [], commitments: [], enabled: true, has_more: false });
    }));
    const { container } = render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} embedded />);
    await screen.findByRole('heading', { name: 'Avery Customer' });
    await waitFor(() => expect(reads).toBe(1));
    await act(async () => prefetched.resolve(await response(thread)));
    container.querySelector('.c360-panel').scrollTo = vi.fn();
    fireEvent.click(screen.getByRole('button', { name: 'Text', exact: true }));
    await waitFor(() => expect(reads).toBe(2));
    expect(await screen.findByRole('combobox', { name: 'Send from' })).toHaveValue('+12025550199');
    fireEvent.change(screen.getByRole('textbox', { name: 'Text message' }), { target: { value: 'Keep this draft and sender' } });
    expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/messages/read'))).toBe(false);
    await act(async () => refreshed.resolve(await response({ error: 'Refresh unavailable' }, 503)));
    expect(await screen.findByText('Refresh unavailable')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Send from' })).toHaveValue('+12025550199');
    expect(screen.getByRole('textbox', { name: 'Text message' })).toHaveValue('Keep this draft and sender');
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter communication history' }), { target: { value: 'voice' } });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Send from' })).toHaveValue('+12025550199'));
    expect(screen.getByRole('textbox', { name: 'Text message' })).toHaveValue('Keep this draft and sender');
    // Closing drops the filter, so the Summary behind the window reads the full thread again.
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    await waitFor(() => expect(reads).toBe(3));
    fireEvent.click(screen.getByRole('button', { name: 'Text', exact: true }));
    await waitFor(() => expect(reads).toBe(4));
    expect(screen.getByRole('combobox', { name: 'Filter communication history' })).toHaveValue('all');
    expect(screen.getByRole('textbox', { name: 'Text message' })).toHaveValue('Keep this draft and sender');
  });

  it('loads messages beyond 100, retries an older page, and resets the cursor for channel filters', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const detail = customerDetail('customer-a', 'Avery');
    detail.customer.phone = '+19415550100';
    let failOlder = true;
    const requests = [];
    vi.stubGlobal('fetch', vi.fn((url) => {
      const parsed = new URL(String(url), 'https://fixture.invalid');
      if (parsed.pathname.endsWith('/customer-a')) return response(detail);
      if (parsed.pathname.endsWith('/unread-count')) return response({ conversations: 1, messages: 1 });
      if (parsed.pathname.endsWith('/comms')) {
        requests.push(parsed.searchParams);
        const cursor = parsed.searchParams.get('cursor');
        if (cursor === '50' && failOlder) { failOlder = false; return response({ error: 'Older messages unavailable' }, 503); }
        if (parsed.searchParams.get('channel') === 'voice') return response({ comms: [{ id: 'call-older', channel: 'voice', body: 'Older call context' }], hasMore: false });
        const offset = Number(cursor || 0);
        const count = Math.min(50, 105 - offset);
        return response({ comms: Array.from({ length: count }, (_, i) => ({ id: `message-${offset + i}`, channel: 'sms', direction: 'inbound', body: `Historical text ${offset + i + 1}` })), hasMore: offset + count < 105, nextCursor: offset + count < 105 ? String(offset + count) : null });
      }
      return response({ timeline: [], commitments: [], enabled: true, has_more: false });
    }));
    render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: /^Text/ }));
    await screen.findByText('Historical text 50');
    fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
    await screen.findByText('Older messages unavailable');
    expect(screen.getByText('Historical text 50')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('Historical text 100');
    fireEvent.click(screen.getByRole('button', { name: 'Load older messages' }));
    await screen.findByText('Historical text 105');
    expect(screen.queryByRole('button', { name: 'Load older messages' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Filter communication history' }), { target: { value: 'voice' } });
    const messages = screen.getByRole('dialog', { name: 'Conversation with Avery Customer' });
    await within(messages).findByText('Older call context');
    expect(screen.queryByText('Historical text 105')).not.toBeInTheDocument();
    expect(requests.at(-1).has('cursor')).toBe(false);
    // The Summary behind the window reads the same list: it must not keep the window's filter.
    fireEvent.click(within(messages).getByRole('button', { name: 'Back' }));
    const latest = screen.getByRole('heading', { name: 'Needs attention' }).closest('section');
    expect(await within(latest).findByText('Historical text 1')).toBeInTheDocument();
  });


});
