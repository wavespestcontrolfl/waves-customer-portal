// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import WebsiteEstimateFlow, { WebsiteEstimateFrame } from './WebsiteEstimateFlow';
import WebsiteCallbackButton from './WebsiteCallbackButton';

beforeEach(() => vi.stubGlobal('scrollTo', vi.fn()));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const base = {
  services: [], selected: {}, onFrequencyChange: vi.fn(), lockedSection: () => false,
  oneTime: true, fees: [], bookingContent: <div>Available times</div>,
  phone: '(941) 297-5749', phoneHref: 'tel:+19412975749', canBook: true,
};

it('shows recurring prices and additional one-time work without repeating a setup fee', () => {
  render(<WebsiteEstimateFlow {...base} oneTime={false}
    services={[{ key: 'pest_control', label: 'Pest Control', isRecurring: true,
      frequencies: [{ key: 'quarterly', visitsPerYear: 4, perTreatment: 99 }] }]}
    fees={[{ service: 'waveguard_setup', label: 'Membership fee', amount: 99, waivedWithPrepay: true }]}
    oneTimeBreakdown={{ items: [
      { service: 'wasp', label: 'Wasp Nest Removal', amount: 150 },
      { service: 'waveguard_setup', label: 'Membership fee', amount: 99 },
    ] }} />);
  expect(screen.getByText('Quarterly Pest Control Service')).toBeInTheDocument();
  expect(screen.getByText('One-Time Wasp Nest Removal')).toBeInTheDocument();
  expect(screen.getAllByText('$99.00')).toHaveLength(1);
  expect(screen.getByText('$99.00 one-time initial setup fee')).toBeInTheDocument();
  expect(screen.queryByText(/WaveGuard membership fee/i)).not.toBeInTheDocument();
  expect(screen.getByText('$150.00')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /book my service/i }));
  expect(screen.getByText('Available times')).toBeInTheDocument();
});

it('a locked section (a fixed quote) shows only its fixed plan while an unlocked section shows all frequencies with prices on Your Quote', () => {
  const onFrequencyChange = vi.fn();
  const pest = { key: 'pest_control', label: 'Pest Control', isRecurring: true, isPest: true, frequencies: [
    { key: 'quarterly', visitsPerYear: 4, perTreatment: 99 },
    { key: 'bimonthly', visitsPerYear: 6, perTreatment: 79 },
    { key: 'monthly', visitsPerYear: 12, perTreatment: 45 },
  ] };
  const flow = (lockedSection) => (
    <WebsiteEstimateFlow
      {...base}
      onFrequencyChange={onFrequencyChange}
      oneTime={false}
      services={[pest]}
      selected={{ pest_control: 'quarterly' }}
      lockedSection={lockedSection}
    />
  );
  const { unmount } = render(flow(() => true));
  expect(screen.getByRole('heading', { name: 'Your Quote' })).toBeInTheDocument();
  expect(screen.getByText('Quarterly Pest Control Service')).toBeInTheDocument();
  expect(screen.queryByText('Monthly Pest Control Service')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /monthly pest control service/i })).not.toBeInTheDocument();
  unmount();

  // Unlocked opens straight on Your Quote (no blind "How often?" step) with all 3 prices visible.
  render(flow(() => false));
  expect(screen.getByRole('heading', { name: 'Your Quote' })).toBeInTheDocument();
  expect(screen.queryByRole('heading', { name: /how often/i })).not.toBeInTheDocument();
  const quarterlyBtn = screen.getByRole('button', { name: /^quarterly pest control service/i });
  const biMonthlyBtn = screen.getByRole('button', { name: /^bi-monthly pest control service/i });
  const monthlyBtn = screen.getByRole('button', { name: /^monthly pest control service/i });
  expect(quarterlyBtn).toHaveAttribute('aria-pressed', 'true');
  expect(quarterlyBtn).toHaveTextContent('Most Popular');
  expect(quarterlyBtn).toHaveTextContent('$99.00');
  expect(biMonthlyBtn).toHaveTextContent('$79.00');
  expect(monthlyBtn).toHaveTextContent('$45.00');
  fireEvent.click(monthlyBtn);
  expect(onFrequencyChange).toHaveBeenCalledWith('pest_control', 'monthly');
});

it('uses serviceCadenceCombos net prices for unselected bundle options when present', () => {
  const pest = { key: 'pest_control', label: 'Pest Control', isRecurring: true, isPest: true, frequencies: [
    { key: 'quarterly', visitsPerYear: 4, perTreatment: 100 },
    { key: 'bimonthly', visitsPerYear: 6, perTreatment: 80 },
  ] };
  const lawn = { key: 'lawn_care', label: 'Lawn Care', isRecurring: true, frequencies: [
    { key: 'seasonal9', visitsPerYear: 9, perTreatment: 70 },
  ] };
  render(
    <WebsiteEstimateFlow
      {...base}
      oneTime={false}
      services={[pest, lawn]}
      selected={{ pest_control: 'quarterly', lawn_care: 'seasonal9' }}
      serviceCadenceCombos={[
        {
          selection: { pest_control: 'quarterly', lawn_care: 'seasonal9' },
          perServiceTreatments: [
            { service: 'pest_control', visitsPerYear: 4, displayPrice: 90 },
            { service: 'lawn_care', visitsPerYear: 9, displayPrice: 63 },
          ],
        },
        {
          selection: { pest_control: 'bimonthly', lawn_care: 'seasonal9' },
          perServiceTreatments: [
            { service: 'pest_control', visitsPerYear: 6, displayPrice: 72 },
            { service: 'lawn_care', visitsPerYear: 9, displayPrice: 63 },
          ],
        },
      ]}
    />,
  );
  expect(screen.getByRole('button', { name: /quarterly pest control service/i })).toHaveTextContent('$90.00');
  expect(screen.getByRole('button', { name: /bi-monthly pest control service/i })).toHaveTextContent('$72.00');
  expect(screen.getByText('$63.00')).toBeInTheDocument();
});

it('keeps booking unavailable when a line has no quoted amount', () => {
  render(<WebsiteEstimateFlow {...base} oneTimeBreakdown={{ items: [{ label: 'Inspection', amount: null }] }} />);
  expect(screen.getByText('We’ll confirm your price')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /book my service/i })).not.toBeInTheDocument();
});

it('a notice from the page (a refused plan quote) takes the place of booking and the contact line on the quote step (codex pre-push P1)', () => {
  const priced = { items: [{ service: 'wasp', label: 'Wasp Nest Removal', amount: 150 }] };
  const { rerender } = render(<WebsiteEstimateFlow {...base} canBook={false} oneTimeBreakdown={priced}
    quoteNotice={<div role="status">This quote changed. Get a current quote from your portal.</div>} />);
  expect(screen.getByRole('status')).toHaveTextContent('This quote changed. Get a current quote from your portal.');
  expect(screen.queryByText('Our team will contact you to arrange your service.')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /book my service/i })).not.toBeInTheDocument();
  rerender(<WebsiteEstimateFlow {...base} canBook={false} oneTimeBreakdown={priced} />);
  expect(screen.getByText('Our team will contact you to arrange your service.')).toBeInTheDocument();
});

it('preserves a server-supplied one-time label without doubling its prefix', () => {
  render(<WebsiteEstimateFlow {...base} oneTimeBreakdown={{ items: [{ service: 'one_time_pest', label: 'One-Time Pest Treatment', amount: 199 }] }} />);
  expect(screen.getByText('One-Time Pest Control Service')).toBeInTheDocument();
  expect(screen.queryByText(/One-Time One-Time/)).not.toBeInTheDocument();
});

it('preserves an included line and a discount rather than hiding them as unknown prices', () => {
  render(<WebsiteEstimateFlow {...base} oneTimeBreakdown={{ items: [
    { label: 'Pest Control', amount: 199 }, { label: 'Follow-up', amount: 0, kind: 'included' },
    { label: 'Service credit', amount: -25, kind: 'discount' },
  ] }} />);
  expect(screen.getByText('$0.00')).toBeInTheDocument();
  expect(screen.getByText('-$25.00')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /book my service/i })).toBeEnabled();
});

it('does not submit a callback twice while its request is pending or after success', async () => {
  let finish;
  const fetchMock = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal('fetch', fetchMock);
  render(<WebsiteCallbackButton token="synthetic-quote-token" />);
  const button = screen.getByRole('button', { name: 'Call Me' });
  fireEvent.click(button); fireEvent.click(button);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ kind: 'callback' });
  finish({ ok: true, json: async () => ({ success: true }) });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Call Requested' })).toBeDisabled());
});

it('lets the customer retry a failed callback without claiming success', async () => {
  const fetchMock = vi.fn().mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });
  vi.stubGlobal('fetch', fetchMock);
  render(<WebsiteCallbackButton token="synthetic-quote-token" />);
  fireEvent.click(screen.getByRole('button', { name: 'Call Me' }));
  await screen.findByText(/request didn’t go through/i);
  fireEvent.click(screen.getByRole('button', { name: 'Call Me' }));
  await screen.findByText('We received your callback request.');
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('tells the host page which stage the frame is at — booked on the success card, null otherwise', () => {
  const postMessage = vi.fn();
  vi.stubGlobal('parent', { postMessage });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  Object.defineProperty(document, 'referrer', { value: 'https://www.wavespestcontrol.com/estimate/pest-control/', configurable: true });
  render(<WebsiteEstimateFrame title="Your Quote"><div>quote</div></WebsiteEstimateFrame>);
  expect(postMessage).toHaveBeenCalledWith({ type: 'waves:estimate-step', stage: null }, 'https://www.wavespestcontrol.com');
  cleanup();
  postMessage.mockClear();
  render(<WebsiteEstimateFrame stage="booked"><div>booked</div></WebsiteEstimateFrame>);
  expect(postMessage).toHaveBeenCalledWith({ type: 'waves:estimate-step', stage: 'booked' }, 'https://www.wavespestcontrol.com');
});

it('exposes slotless approval in website mode when multi-hour office scheduling applies', () => {
  render(
    <WebsiteEstimateFlow
      {...base}
      canBook
      bookLabel="Approve Estimate →"
      bookingTitle="Approve Your Estimate"
      oneTimeBreakdown={{ items: [{ service: 'bora_care', label: 'Bora-Care Treatment', amount: 2450 }] }}
      bookingContent={<div>Approve now and our office will call to schedule</div>}
    />,
  );
  const approveButton = screen.getByRole('button', { name: 'Approve Estimate →' });
  expect(approveButton).toBeEnabled();
  fireEvent.click(approveButton);
  expect(screen.getByRole('heading', { name: 'Approve Your Estimate' })).toBeInTheDocument();
  expect(screen.getByText('Approve now and our office will call to schedule')).toBeInTheDocument();
});

it('free termite station setup reads "No charge", with no $0.00 beside it', () => {
  render(<WebsiteEstimateFlow {...base} oneTimeBreakdown={{ items: [
    { service: 'termite_bait_installation', label: 'Station Setup', kind: 'included', waived: true, amount: 0 },
    { service: 'wasp', label: 'Wasp Nest Removal', kind: 'included', amount: 0 },
  ] }} />);
  expect(screen.getAllByText('No charge')).toHaveLength(1);
  expect(screen.getAllByText('$0.00')).toHaveLength(1);
  expect(screen.getByText('Included')).toBeInTheDocument();
});
