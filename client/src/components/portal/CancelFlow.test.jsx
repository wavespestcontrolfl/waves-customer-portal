// @vitest-environment jsdom
// Pins the C1 cancel flow: three screens, equal-size cancel/alternative
// buttons on every screen, facts only from the server `impact`, the card
// path, the hard-stop skip, the accept path (no cancel performed), and the
// gate-off fallback to the H0 form.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../utils/api', () => {
  const target = {};
  const proxy = new Proxy(target, {
    get: (obj, prop) => {
      if (typeof prop !== 'string') return obj[prop];
      if (!(prop in obj)) obj[prop] = vi.fn(() => new Promise(() => {}));
      return obj[prop];
    },
    set: (obj, prop, value) => { obj[prop] = value; return true; },
  });
  return { default: proxy };
});
vi.mock('../brand/CustomerDialogHost', () => ({ showCustomerAlert: vi.fn(), showCustomerConfirm: vi.fn() }));

import api from '../../utils/api';
import CancelFlow, { acceptLabel } from './CancelFlow';

const styles = {
  muted: '#475569',
  subtle: '#FAF8F3',
  primaryButton: { background: '#04395E', color: '#fff', minHeight: 40, fontSize: 14 },
  secondaryButton: { background: '#fff', color: '#04395E', minHeight: 40, fontSize: 14 },
  smallLinkButton: { background: 'transparent', fontSize: 12 },
};

const TWO_FAMILIES = [
  { key: 'pest_control', label: 'Pest Control', monthlyRate: 49, perAppRate: 147, upcomingVisits: 1, nextVisitDate: '2026-09-05', prepay: null },
  { key: 'lawn_care', label: 'Lawn Care', monthlyRate: 89, perAppRate: 129, upcomingVisits: 2, nextVisitDate: '2026-09-12', prepay: null },
];

const impact = (over = {}) => ({
  families: TWO_FAMILIES,
  tierBefore: 'Silver', tierAfter: null, tierDiscountBefore: 10, tierDiscountAfter: 0,
  accountMonthlyBefore: 138, accountMonthlyAfter: 0,
  remaining: [],
  visitsCancelled: 3, nextVisitCancelled: '2026-09-05',
  lateCancelFee: 0, openBalance: 0, payUrl: null, prepay: null,
  autopayOn: true, termiteRental: false, effectiveDate: '2026-08-31', billingMode: 'monthly',
  ...over,
});

const renderFlow = (props = {}) => render(<CancelFlow tierName="Silver" styles={styles} compact={false} onOpenRequest={() => {}} {...props} />);

// Both buttons of a pair must share the same box — neither is the "small" one.
const expectEqualPair = (a, b) => {
  expect(a.style.minHeight).toBe('44px');
  expect(b.style.minHeight).toBe(a.style.minHeight);
  expect(b.style.fontSize).toBe(a.style.fontSize);
  expect(b.style.flex).toBe(a.style.flex);
};

const openReview = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Cancel plan' }));
  return screen.findByRole('heading', { name: /review cancelling my plan/i });
};

beforeEach(() => {
  vi.clearAllMocks();
  api.cancelResolutionPreview.mockResolvedValue({ kind: 'none', reasonCode: null, scope: [], impact: impact() });
  api.createRequest.mockResolvedValue({ success: true, cancellation: { processed: true, confirmation: 'sms', confirmationChannels: ['sms', 'email'], effectiveDate: '2026-08-31' } });
});
afterEach(cleanup);

describe('Screen 1 — review', () => {
  it('renders only server-supplied facts and equal-size Keep / Continue buttons', async () => {
    renderFlow();
    await openReview();

    expect(api.cancelResolutionPreview).toHaveBeenCalledWith({});
    expect(screen.getByText('Pest Control and Lawn Care → None')).toBeInTheDocument();
    expect(screen.getByText('WaveGuard Silver (10% off) → No plan')).toBeInTheDocument();
    expect(screen.getByText('$138.00 → $0.00')).toBeInTheDocument();
    expect(screen.getByText('3 (next: Sep 5, 2026)')).toBeInTheDocument();
    expect(screen.getByText('Turns off')).toBeInTheDocument();
    expect(screen.getByText('Aug 31, 2026')).toBeInTheDocument();
    // Fields the server left empty never render a row.
    expect(screen.queryByText(/outstanding balance/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/scheduled-visit fee/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/prepaid/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/termite/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/pause/i)).not.toBeInTheDocument();

    expectEqualPair(screen.getByRole('button', { name: 'Keep my plan' }), screen.getByRole('button', { name: 'Continue' }));
  });

  it('shows per-service checkboxes only with more than one family, and re-previews partial scope', async () => {
    renderFlow();
    await openReview();
    const lawn = screen.getByRole('checkbox', { name: /lawn care/i });
    expect(screen.getByRole('checkbox', { name: /pest control/i })).toBeChecked();

    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'none', reasonCode: null, scope: ['pest_control'],
      impact: impact({ tierAfter: 'Bronze', tierDiscountAfter: 5, accountMonthlyAfter: 93.45, remaining: [{ key: 'lawn_care', label: 'Lawn Care', monthlyBefore: 89, monthlyAfter: 93.45 }], visitsCancelled: 1 }),
    });
    fireEvent.click(lawn);
    await waitFor(() => expect(api.cancelResolutionPreview).toHaveBeenLastCalledWith({ families: ['pest_control'] }));
    expect(await screen.findByRole('heading', { name: 'Review cancelling Pest Control' })).toBeInTheDocument();
    expect(screen.getByText('Lawn Care rate/mo')).toBeInTheDocument();
    expect(screen.getByText('$89.00 → $93.45')).toBeInTheDocument();
    expect(screen.getByText('Remains active for Lawn Care')).toBeInTheDocument();
  });

  it('scopedSupported:false blocks Continue for a partial selection only', async () => {
    renderFlow();
    await openReview();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled();

    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'none', reasonCode: null, scope: ['pest_control'],
      impact: impact({ scopedSupported: false }),
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /lawn care/i }));
    expect(await screen.findByText(/we can't price a partial cancellation for this plan online/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();

    // Back to whole account: the line clears and Continue re-enables.
    api.cancelResolutionPreview.mockResolvedValue({ kind: 'none', reasonCode: null, scope: [], impact: impact({ scopedSupported: false }) });
    fireEvent.click(screen.getByRole('checkbox', { name: /lawn care/i }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Continue' })).toBeEnabled());
    expect(screen.queryByText(/partial cancellation for this plan online/i)).not.toBeInTheDocument();
  });

  it('hides the scope picker for a single-family account', async () => {
    api.cancelResolutionPreview.mockResolvedValue({ kind: 'none', reasonCode: null, scope: [], impact: impact({ families: [TWO_FAMILIES[0]] }) });
    renderFlow();
    await openReview();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('routes the "instead" link to the existing request flow', async () => {
    const onOpenRequest = vi.fn();
    renderFlow({ onOpenRequest });
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: /report a problem instead/i }));
    expect(onOpenRequest).toHaveBeenCalledTimes(1);
  });
});

describe('Screen 2 — reason and resolution', () => {
  it('skips the preview call and the card when no reason is picked', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /why are you cancelling/i });
    expectEqualPair(screen.getByRole('button', { name: 'Keep my plan' }), screen.getByRole('button', { name: 'Continue' }));

    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: 'Confirm cancelling my plan' });
    expect(api.cancelResolutionPreview).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/one option may fit better/i)).not.toBeInTheDocument();
  });

  it('Moving reason: offers "Take WaveGuard with you instead" only when the moving entry is on (GATE_MOVING_PORTAL)', async () => {
    const { unmount } = renderFlow({ movingEntryEnabled: true });
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /why are you cancelling/i });
    expect(screen.queryByTestId('moving-entry-link')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Moving' }));
    expect(screen.getByRole('button', { name: 'Take WaveGuard with you instead' })).toBeInTheDocument();
    expect(screen.getByLabelText('New address')).toBeInTheDocument();
    unmount();

    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /why are you cancelling/i });
    fireEvent.click(screen.getByRole('button', { name: 'Moving' }));
    expect(screen.getByLabelText('New address')).toBeInTheDocument();
    expect(screen.queryByTestId('moving-entry-link')).not.toBeInTheDocument();
  });

  it('asks about results only for a service still being cancelled, with no hidden reasons', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const names = async () => within(await screen.findByRole('group', { name: 'Reason' })).getAllByRole('button').map((b) => b.textContent);
    expect(await names()).toEqual(['Price', 'Pest results', 'Lawn results', 'Service', 'Billing', 'Moving', 'Away', 'Not needed', 'Other']);
    expect(screen.queryByRole('button', { name: 'More reasons' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Lawn results' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /lawn care/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await names()).toEqual(['Price', 'Pest results', 'Service', 'Billing', 'Moving', 'Away', 'Not needed', 'Other']);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /confirm/i });
    for (const [sent] of api.cancelResolutionPreview.mock.calls) expect(sent).not.toHaveProperty('reason');
  });

  it('a safety, health or damage complaint still goes to the office for review', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Service' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'This was about safety, health or damage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(api.cancelResolutionPreview).toHaveBeenLastCalledWith({ reason: 'service_experience', safety_complaint: true }));
  });

  it('hard_stop skips the card and shows one neutral line on the confirm screen', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Billing' }));
    api.cancelResolutionPreview.mockResolvedValue({ kind: 'hard_stop', reasonCode: 'billing_issue', reviewType: 'billing', scope: [], impact: impact() });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    await screen.findByRole('heading', { name: 'Confirm cancelling my plan' });
    expect(api.cancelResolutionPreview).toHaveBeenLastCalledWith({ reason: 'billing_issue' });
    expect(screen.getByText("We'll review this on our side; your cancellation still completes.")).toBeInTheDocument();
    expect(screen.queryByText(/one option may fit better/i)).not.toBeInTheDocument();
    expectEqualPair(screen.getByRole('button', { name: 'Keep my plan' }), screen.getByRole('button', { name: 'Cancel my plan' }));

    fireEvent.click(screen.getByRole('button', { name: 'Cancel my plan' }));
    await screen.findByText(/your plan is cancelled as of Aug 31, 2026/i);
    expect(api.createRequest).toHaveBeenCalledWith(expect.objectContaining({
      category: 'cancellation', subject: 'Cancel WaveGuard Silver plan', reasonCode: 'billing_issue',
    }));
    expect(api.createRequest.mock.calls[0][0]).not.toHaveProperty('resolutionOutcome');
    expect(screen.getByText(/a confirmation text and email are on the way/i)).toBeInTheDocument();
  });

  it('refreshes the auth snapshot when the server reports CHURNED even though the request parked (processed:false) — codex GH r28 P1', async () => {
    const submitWholeAccount = async () => {
      await openReview();
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Billing' }));
      api.cancelResolutionPreview.mockResolvedValue({ kind: 'hard_stop', reasonCode: 'billing_issue', reviewType: 'billing', scope: [], impact: impact() });
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      await screen.findByRole('heading', { name: 'Confirm cancelling my plan' });
      fireEvent.click(screen.getByRole('button', { name: 'Cancel my plan' }));
      await waitFor(() => expect(api.createRequest).toHaveBeenCalled());
    };

    // Churn write succeeded, a later sweep step parked for office review.
    const refreshCustomer = vi.fn().mockResolvedValue(undefined);
    api.createRequest.mockResolvedValue({ success: true, cancellation: { processed: false, churned: true, confirmation: null, confirmationChannels: [], effectiveDate: '2026-08-31', scope: [], remaining: [] } });
    renderFlow({ refreshCustomer });
    await submitWholeAccount();
    await waitFor(() => expect(refreshCustomer).toHaveBeenCalledTimes(1));
    cleanup();

    // Nothing churned (processor never got to the churn write): stay live.
    vi.clearAllMocks();
    api.cancelResolutionPreview.mockResolvedValue({ kind: 'none', reasonCode: null, scope: [], impact: impact() });
    const untouched = vi.fn().mockResolvedValue(undefined);
    api.createRequest.mockResolvedValue({ success: true, cancellation: { processed: false, churned: false, confirmation: null, confirmationChannels: [], effectiveDate: '2026-08-31', scope: [], remaining: [] } });
    renderFlow({ refreshCustomer: untouched });
    await submitWholeAccount();
    expect(untouched).not.toHaveBeenCalled();
  });

  it('card: Show me expands, Accept shows the receipt and never calls createRequest', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Price' }));
    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'card', reasonCode: 'price', scope: [], impact: impact(),
      card: { templateId: 'price_offer', headline: 'One offer, no strings', body: 'Stay and take 15% off your next two charges for Lawn Care.', action: { type: 'retention_offer', percentOff: 15, charges: 2, capAmount: 75, family: 'Lawn Care' } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));

    await screen.findByRole('heading', { name: /one option may fit better/i });
    expectEqualPair(screen.getByRole('button', { name: 'Show me' }), screen.getByRole('button', { name: 'Continue with cancellation' }));
    fireEvent.click(screen.getByRole('button', { name: 'Show me' }));

    expect(await screen.findByRole('heading', { name: 'One offer, no strings' })).toBeInTheDocument();
    const accept = screen.getByRole('button', { name: 'Keep Lawn Care with 15% off my next 2 charges' });
    expectEqualPair(accept, screen.getByRole('button', { name: 'Complete my cancellation' }));

    api.cancelResolutionAccept.mockResolvedValue({ ok: true, receipt: { reference: 'CR-1', actionType: 'retention_offer', summary: '15% off your next two Lawn Care charges is applied.', effects: ['Nothing else changes.'], confirmationChannels: ['email'] } });
    fireEvent.click(accept);

    await screen.findByRole('heading', { name: 'All set' });
    expect(api.cancelResolutionAccept).toHaveBeenCalledWith({ reasonCode: 'price', families: [], templateId: 'price_offer' });
    expect(screen.getByText('15% off your next two Lawn Care charges is applied.')).toBeInTheDocument();
    expect(screen.getByText('Nothing else changes.')).toBeInTheDocument();
    expect(screen.getByText(/reference CR-1\. a confirmation email is on its way/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Back to my plan' })).toBeInTheDocument();
    expect(api.createRequest).not.toHaveBeenCalled();
  });

  it('card: declining records resolutionOutcome=declined on the cancel request', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Price' }));
    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'card', reasonCode: 'price', scope: [], impact: impact(),
      card: { templateId: 'price_offer', headline: 'One offer, no strings', body: 'Offer body.', action: { type: 'retention_offer', percentOff: 15, charges: 2, capAmount: 75 } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue with cancellation' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel my plan' }));
    await screen.findByText(/your plan is cancelled/i);
    expect(api.createRequest).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 'price', resolutionTemplateId: 'price_offer', resolutionOutcome: 'declined' }));
  });

  it('set_preferences card sends preferredDay/preferredTime as params', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Service' }));
    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'card', reasonCode: 'service_experience', scope: [], impact: impact(),
      card: { templateId: 'sched_prefs', headline: 'Pick days that work', body: 'Tell us what works.', action: { type: 'set_preferences' } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show me' }));
    // Selects carry the scheduler's canonical values, never free text.
    const daySelect = await screen.findByLabelText('Preferred day');
    expect(daySelect.tagName).toBe('SELECT');
    expect(Array.from(daySelect.options).map((o) => o.value)).toEqual(['', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']);
    const timeSelect = screen.getByLabelText('Preferred time');
    expect(timeSelect.tagName).toBe('SELECT');
    expect(Array.from(timeSelect.options).map((o) => o.value)).toEqual(['', 'morning', 'afternoon']);
    expect(screen.getByRole('option', { name: 'Afternoon' })).toBeInTheDocument();
    fireEvent.change(daySelect, { target: { value: 'friday' } });
    fireEvent.change(timeSelect, { target: { value: 'afternoon' } });
    api.cancelResolutionAccept.mockResolvedValue({ ok: true, receipt: { reference: 'CR-3', actionType: 'set_preferences', summary: 'Preferences updated.', effects: [], confirmationChannels: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Update my service days' }));
    await screen.findByRole('heading', { name: 'All set' });
    expect(api.cancelResolutionAccept).toHaveBeenCalledWith({
      reasonCode: 'service_experience', families: [], templateId: 'sched_prefs',
      params: { preferredDay: 'friday', preferredTime: 'afternoon' },
    });
  });

  it('renders the re-service link when the receipt carries reserviceUrl', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pest results' }));
    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'card', reasonCode: 'results_pest', scope: [], impact: impact(),
      card: { templateId: 'results_pest_fix_finding', headline: 'Let us fix it at no charge', body: 'Body.', action: { type: 'book_reservice', lane: 'pest' } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show me' }));
    api.cancelResolutionAccept.mockResolvedValue({ ok: true, receipt: { reference: 'CR-4', actionType: 'book_reservice', summary: 'Re-service booked.', effects: [], reserviceUrl: '/reschedule/tok-1', confirmationChannels: [] } });
    fireEvent.click(screen.getByRole('button', { name: 'Book the free re-service' }));
    await screen.findByRole('heading', { name: 'All set' });
    const link = screen.getByRole('link', { name: 'Pick your re-service time' });
    expect(link).toHaveAttribute('href', '/reschedule/tok-1');
    expect(api.createRequest).not.toHaveBeenCalled();
  });

  it('partial cancel outcome uses the server-scoped copy', async () => {
    renderFlow();
    await openReview();
    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'none', reasonCode: null, scope: ['pest_control'],
      impact: impact({ tierAfter: 'Bronze', remaining: [{ key: 'lawn_care', label: 'Lawn Care', monthlyBefore: 89, monthlyAfter: 89 }] }),
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /lawn care/i }));
    await screen.findByRole('heading', { name: 'Review cancelling Pest Control' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /why are you cancelling/i });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    api.createRequest.mockResolvedValue({ success: true, cancellation: { processed: true, confirmation: null, confirmationChannels: [], effectiveDate: '2026-08-31', scope: ['pest_control'], remaining: ['lawn_care'], tierBefore: 'Silver', tierAfter: 'Bronze' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel Pest Control' }));
    await screen.findByText(/pest control cancelled; lawn care continue under waveguard bronze/i);
    expect(api.createRequest).toHaveBeenCalledWith(expect.objectContaining({ families: ['pest_control'], subject: 'Cancel Pest Control (WaveGuard Silver)' }));
  });

  // Walks the flow to the final "Cancel Pest Control" button with Lawn Care kept.
  const submitScopedCancel = async (reply) => {
    await openReview();
    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'none', reasonCode: null, scope: ['pest_control'],
      impact: impact({ remaining: [{ key: 'lawn_care', label: 'Lawn Care', monthlyBefore: 89, monthlyAfter: 89 }] }),
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /lawn care/i }));
    await screen.findByRole('heading', { name: 'Review cancelling Pest Control' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /why are you cancelling/i });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    api.createRequest.mockResolvedValue({ success: true, deduped: true, cancellation: reply });
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel Pest Control' }));
  };

  it('a scoped retry reply with the continuing families unknown names only what stopped, with no account refresh', async () => {
    const refreshCustomer = vi.fn().mockResolvedValue(undefined);
    renderFlow({ refreshCustomer });
    await submitScopedCancel({ processed: true, churned: false, confirmation: null, confirmationChannels: [], effectiveDate: '2026-08-31', scope: ['pest_control'], remaining: [], tierBefore: null, tierAfter: null });
    await screen.findByText(/pest control cancelled\. the cancelled visits are off the calendar/i);
    // The repair-only retry does not prove another service is still active.
    expect(screen.queryByText(/continue/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/your plan is cancelled/i)).not.toBeInTheDocument();
    expect(refreshCustomer).not.toHaveBeenCalled();
  });

  it('a scoped reply on an inactive account says only what the cancelled-plan page says, and refreshes', async () => {
    const refreshCustomer = vi.fn().mockResolvedValue(undefined);
    renderFlow({ refreshCustomer });
    await submitScopedCancel({ processed: true, churned: true, confirmation: null, confirmationChannels: [], effectiveDate: '2026-08-31', scope: ['pest_control'], remaining: [], tierBefore: null, tierAfter: null });
    await screen.findByText(/your waveguard plan is cancelled\. recurring visits and plan billing have stopped/i);
    // The replayed scoped run proves neither the closing date nor the visit/autopay state.
    expect(screen.queryByText(/as of|autopay is off|continue/i)).not.toBeInTheDocument();
    await waitFor(() => expect(refreshCustomer).toHaveBeenCalledTimes(1));
  });

  it('hold card asks for a resume date and sends it as params.resumeDate', async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Away' }));
    api.cancelResolutionPreview.mockResolvedValue({
      kind: 'card', reasonCode: 'away', scope: [], impact: impact(),
      card: { templateId: 'away_hold', headline: 'Hold your plan', body: 'Pick a date.', action: { type: 'hold', holdMaxDays: 180 } },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Show me' }));
    const date = await screen.findByLabelText(/resume service on/i);
    fireEvent.change(date, { target: { value: '2026-11-15' } });
    api.cancelResolutionAccept.mockResolvedValue({ ok: true, receipt: { reference: 'CR-2', actionType: 'hold', summary: 'On hold.', effects: [], confirmationChannels: [] } });
    fireEvent.click(screen.getByRole('button', { name: "Hold my plan until I'm back" }));
    await screen.findByRole('heading', { name: 'All set' });
    expect(api.cancelResolutionAccept).toHaveBeenCalledWith({ reasonCode: 'away', families: [], templateId: 'away_hold', params: { resumeDate: '2026-11-15' } });
  });

  it('ignores an out-of-order toggleFamily preview response so stale numbers never overwrite a newer selection', async () => {
    renderFlow();
    await openReview();
    let resolveFirst;
    let resolveSecond;
    api.cancelResolutionPreview
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    const lawn = screen.getByRole('checkbox', { name: /lawn care/i });
    fireEvent.click(lawn); // request 1 (slow)
    fireEvent.click(lawn); // request 2 (fast)

    resolveSecond({ kind: 'none', impact: impact({ accountMonthlyAfter: 77 }) });
    expect(await screen.findByText(/\$77\.00/)).toBeInTheDocument();

    // Late arrival from request 1 must NOT overwrite $77.00.
    resolveFirst({ kind: 'none', impact: impact({ accountMonthlyAfter: 999 }) });
    await waitFor(() => expect(api.cancelResolutionPreview).toHaveBeenCalledTimes(3));
    expect(screen.queryByText(/\$999\.00/)).not.toBeInTheDocument();
    expect(screen.getByText(/\$77\.00/)).toBeInTheDocument();
  });
});

describe('scheduled-visit fee (a pulled visit already inside its late-cancellation window)', () => {
  const toConfirm = async () => {
    renderFlow();
    await openReview();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('heading', { name: /why are you cancelling/i });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    return screen.findByRole('heading', { name: 'Confirm cancelling my plan' });
  };

  it('shows the server amount on the review facts AND in the confirm sentence, before the cancel button', async () => {
    api.cancelResolutionPreview.mockResolvedValue({ kind: 'none', reasonCode: null, scope: [], impact: impact({ lateCancelFee: 75, lateCancelFeeVisits: 1, lateCancelFeeMayApply: false }) });
    renderFlow();
    await openReview();
    expect(screen.getByText('Scheduled-visit fee')).toBeInTheDocument();
    expect(screen.getByText('$75.00, charged to the card on file (a visit already inside its late-cancellation window)')).toBeInTheDocument();
    cleanup();

    await toConfirm();
    expect(screen.getByText(/There is no cancellation fee, but a visit already inside its late-cancellation window keeps its \$75\.00 scheduled-visit fee, charged to the card on file for that visit\./)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel my plan' })).toBeInTheDocument();
  });

  it('several visits: the total, the visit count, and "each" card — never one visit with one summed fee (Codex r1 P2)', async () => {
    api.cancelResolutionPreview.mockResolvedValue({ kind: 'none', reasonCode: null, scope: [], impact: impact({ lateCancelFee: 125, lateCancelFeeVisits: 2, lateCancelFeeMayApply: false }) });
    await toConfirm();
    expect(screen.getByText("$125.00 in total for 2 visits already inside their late-cancellation window, each charged to that visit's card on file")).toBeInTheDocument();
    expect(screen.getByText(/2 visits already inside their late-cancellation window keep their scheduled-visit fees: \$125\.00 in total, each charged to the card on file for that visit\./)).toBeInTheDocument();
    expect(screen.queryByText(/keeps its \$125\.00/)).not.toBeInTheDocument();
  });

  it('may apply: neutral copy that never claims a visit IS inside the window (Codex r1 P1)', async () => {
    api.cancelResolutionPreview.mockResolvedValue({ kind: 'none', reasonCode: null, scope: [], impact: impact({ lateCancelFee: null, lateCancelFeeVisits: 0, lateCancelFeeMayApply: true }) });
    await toConfirm();
    expect(screen.getByText('May apply. We could not confirm it for an upcoming visit right now.')).toBeInTheDocument();
    expect(screen.getByText(/A scheduled-visit fee may apply to an upcoming visit: we could not confirm it right now\./)).toBeInTheDocument();
    expect(screen.queryByText(/already inside/)).not.toBeInTheDocument();
    expect(screen.queryByText(/\$\d+\.\d\d/, { selector: 'div' })).not.toBeInTheDocument();
  });

  it('no fee: no fee row and the plain no-cancellation-fee sentence', async () => {
    await toConfirm();
    expect(screen.queryByText('Scheduled-visit fee')).not.toBeInTheDocument();
    expect(screen.getByText('This takes effect right away. There is no cancellation fee; charges for visits already completed stay payable.')).toBeInTheDocument();
  });
});

describe('gate off', () => {
  it('falls back to the H0 single-step form when the preview answers 404', async () => {
    api.cancelResolutionPreview.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    renderFlow();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel plan' }));
    await screen.findByRole('heading', { name: 'Cancel My Plan' });
    expect(screen.getByRole('button', { name: 'Switching providers' })).toBeInTheDocument();
    expectEqualPair(screen.getByRole('button', { name: 'Keep My Plan' }), screen.getByRole('button', { name: 'Cancel My Plan' }));

    fireEvent.click(screen.getByRole('button', { name: 'Cost' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel My Plan' }));
    await screen.findByText(/your plan is cancelled/i);
    expect(api.createRequest).toHaveBeenCalledWith({
      category: 'cancellation',
      subject: 'Cancel WaveGuard Silver plan',
      description: 'Customer requested cancellation. Reason: Cost. Details: None',
    });
  });

  it('provides an explicit accept button label for cadence_or_pause cards', () => {
    expect(acceptLabel({ type: 'cadence_or_pause' })).toBe('Ask the office about a pause or schedule change');
  });
});
