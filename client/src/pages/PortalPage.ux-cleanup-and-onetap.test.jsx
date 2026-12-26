// @vitest-environment jsdom
// PR C: Portal UX cleanup, iPhone dead-tap/biometric/refresh fixes, and
// one-tap Add-a-Service lift + post-purchase refresh callbacks.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { BrowserRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const nativeState = vi.hoisted(() => ({ enabled: false, platform: 'web' }));
vi.mock('../native/platform', async (importOriginal) => ({
  ...await importOriginal(),
  isNativeApp: () => nativeState.enabled,
  nativePlatform: () => nativeState.platform,
}));

const biometricState = vi.hoisted(() => ({ locked: false }));
vi.mock('../components/BiometricGate', () => ({
  useBiometricLock: () => biometricState.locked,
}));

const authState = vi.hoisted(() => ({ customer: null, refreshCustomer: vi.fn() }));
vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    sessionEpoch: 0,
    customer: authState.customer,
    refreshCustomer: authState.refreshCustomer,
    logout: vi.fn(),
    properties: [],
    propertiesError: null,
    refreshProperties: vi.fn(),
    switchProperty: vi.fn(),
  }),
  tokenCustomerId: () => 'cust-1',
}));

vi.mock('../utils/api', () => {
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

const stripeMocks = vi.hoisted(() => ({
  getStripe: vi.fn(),
}));
vi.mock('../lib/stripeLoader', () => ({
  getStripe: (...args) => stripeMocks.getStripe(...args),
}));

import api from '../utils/api';
import PortalPage, {
  BillingTab,
  DashboardTab,
  MyPlanTab,
  ReferTab,
  ReportIssueOverlay,
  ServiceTracker,
  ServicesTab,
  VisitsTab,
} from './PortalPage';

const ORIGINAL_INNER_WIDTH = window.innerWidth;
const baseCustomer = {
  id: 'cust-1',
  firstName: 'Pat',
  lastName: 'Customer',
  phone: '9415551234',
  email: 'pat@example.com',
  tier: 'Gold',
  monthlyRate: 89,
  property: {},
};

const PRICED_OFFER = {
  id: 'plan_offer',
  kind: 'offer',
  title: 'Lawn Care',
  body: 'Your plan does not include this yet.',
  serviceKey: 'lawn_care',
  mode: 'priced',
  relationship: 'add',
  option: { id: 'lawn-enhanced', label: 'Lawn care — 9x/yr', cadence: '9 applications/yr', perVisit: 84 },
  fingerprint: 'fp-1',
  ctaLabel: 'Add Lawn Care',
};

const PLAN_OFFER_RAW = {
  serviceKey: 'lawn_care',
  label: 'Lawn Care',
  mode: 'priced',
  relationship: 'add',
  option: { id: 'lawn-enhanced', label: 'Lawn care — 9x/yr', cadence: '9 applications/yr', perVisit: 84 },
  fingerprint: 'fp-plan',
};

const ONE_TAP_INIT = {
  purchaseId: 'p-1',
  estimateId: 'est-1',
  serviceKey: 'lawn_care',
  label: 'Lawn Care',
  perVisit: 84,
  cadenceLabel: '9 applications/yr',
  visitsPerYear: 9,
  terms: { version: 'v1', text: 'Server terms text.' },
  hasCardOnFile: true,
  holdMinutes: 15,
  slots: {
    primary: [{ slotId: 'slot-1', date: '2026-08-20', windowStart: '08:00', windowEnd: '10:00', techFirstName: 'Adam', routeOptimal: true }],
    expander: [],
    nearby: true,
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  nativeState.enabled = false;
  nativeState.platform = 'web';
  biometricState.locked = false;
  authState.customer = baseCustomer;
  authState.refreshCustomer = vi.fn().mockResolvedValue(baseCustomer);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.scrollTo = vi.fn();
  window.history.replaceState({}, '', '/');
  window.innerWidth = 1024;
  api.getSchedule.mockResolvedValue({ upcoming: [] });
  api.getNotificationPrefs.mockResolvedValue({});
  api.getPropertyNotificationPrefs.mockResolvedValue({ properties: [] });
  api.getPropertyPreferences.mockResolvedValue({ preferences: {} });
  api.getWeather.mockResolvedValue(null);
  api.getAutopay.mockResolvedValue({ state: 'disabled', billing_mode: 'monthly' });
  api.getNextService.mockResolvedValue({ next: null });
  api.getServiceStats.mockResolvedValue({});
  api.getBalance.mockResolvedValue({ currentBalance: 0, openInvoices: [] });
  api.getCards.mockResolvedValue({ cards: [] });
  api.getPayments.mockResolvedValue({ payments: [], hasMore: false });
  api.getServices.mockResolvedValue({ services: [], total: 0 });
  api.getRequests.mockResolvedValue({ requests: [] });
  api.getGoogleReviewCard.mockResolvedValue({ card: null });
  api.getReferrals.mockResolvedValue({ stats: null });
  api.getTodayTracker.mockResolvedValue({ tracker: null });
  api.getActiveTracker.mockResolvedValue({ tracker: null });
  api.getDocuments.mockResolvedValue({ documents: [] });
  api.getMistingSystem.mockResolvedValue({ system: null });
  api.getYardWrapped.mockResolvedValue({ enabled: false });
  api.getPetNameAsk.mockResolvedValue({ ask: false });
  api.getPestFrequency.mockResolvedValue({ available: false });
  api.getMovingEntry.mockResolvedValue({ available: false });
  api.getPropertyScore.mockResolvedValue({ available: false });
  api.getPropertyAlerts.mockResolvedValue({ available: false });
  api.getStationMap.mockResolvedValue({ available: false });
  api.getTermiteAnnualPlan.mockResolvedValue({ available: false, terms: [] });
  api.getLawnHealth.mockResolvedValue({ available: false });
  api.getBlogPosts.mockResolvedValue({ posts: [] });
  api.getNewsletterPosts.mockResolvedValue({ posts: [] });
  api.getPropertyRecommendations.mockResolvedValue({ available: false, cards: [] });
  api.oneTapOffers.mockResolvedValue({ offers: [] });
  api.getPortalMessagesUnread.mockResolvedValue({ count: 0 });
  api.getPhotoIds.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.innerWidth = ORIGINAL_INNER_WIDTH;
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
});

describe('Item 1: Learn removal, top Ask Waves AI bar removal, floating pill removal, and Visits cleanup', () => {
  it('removes Learn from desktop nav, avatar menu, and More sheet, and normalizes ?tab=learn to Home', async () => {
    window.history.replaceState({}, '', '/?tab=learn');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(await screen.findByText(/hello pat/i)).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toBe(''));

    const nav = screen.getByRole('navigation', { name: 'Customer portal' });
    expect(within(nav).queryByRole('button', { name: 'Learn' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Learn' })).toBeNull();

    // Avatar account menu omits Learn while keeping Ask Waves AI.
    fireEvent.click(screen.getByRole('button', { name: /account menu/i }));
    const menu = await screen.findByRole('dialog', { name: 'Account menu' });
    expect(within(menu).queryByRole('button', { name: /Learn/ })).toBeNull();
    expect(within(menu).getByRole('button', { name: 'Ask Waves AI' })).toBeInTheDocument();
  });

  it('removes Learn from mobile More sheet, removes top Ask Waves AI bar, keeps Ask Waves AI in More, and omits WavesChatFab', async () => {
    window.innerWidth = 390;
    api.getPortalMessagesUnread.mockResolvedValue({ count: 2 });
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(await screen.findByText(/hello pat/i)).toBeInTheDocument();
    await waitFor(() => expect(api.getPortalMessagesUnread).toHaveBeenCalled());

    // No top Ask Waves AI bar and no floating gold Waves Chat pill.
    expect(document.querySelector('[data-portal-ask]')).toBeNull();
    expect(screen.queryByRole('button', { name: /^Waves Chat/ })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /More/ }));
    const sheet = await screen.findByRole('dialog', { name: 'More navigation' });
    expect(within(sheet).queryByRole('button', { name: /Learn/ })).toBeNull();
    expect(within(sheet).getByRole('button', { name: 'Ask Waves AI' })).toBeInTheDocument();
  });

  it('collapses the duplicate Visits header card while keeping Request a visit in the primary Visits header', async () => {
    const onRequestVisit = vi.fn();
    render(
      <VisitsTab
        customer={baseCustomer}
        properties={[]}
        subTab="upcoming"
        onSubTabChange={() => {}}
        onRequestVisit={onRequestVisit}
      />,
    );
    expect(await screen.findByRole('heading', { name: 'Visits' })).toBeInTheDocument();
    expect(screen.queryByText('Schedule status')).toBeNull();
    expect(screen.queryByText(/Appointment timing, confirmation status/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Request a visit' }));
    expect(onRequestVisit).toHaveBeenCalledTimes(1);
  });

  it('renders no 0.5x iframe thumbnail when expanding a completed visit row while keeping View report and Download', async () => {
    api.getServices.mockResolvedValue({
      services: [{
        id: 'svc-1',
        date: '2026-11-10',
        type: 'Quarterly Pest Control',
        status: 'completed',
        notes: 'Treated perimeter and lanai.',
        hasPhotos: false,
        photoCount: 0,
        products: [],
        reportUrl: '/report/svc-1',
        reportAvailable: true,
      }],
      total: 1,
    });
    render(<ServicesTab />);
    fireEvent.click(await screen.findByText('Quarterly Pest Control'));
    expect(await screen.findByRole('button', { name: 'View report' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Download' })).toBeInTheDocument();
    expect(document.querySelector('iframe')).toBeNull();
  });
});

describe('Item 2: iPhone taps, Face ID privacy, pull-to-refresh, Camera Roll, and copy/timer fixes', () => {
  it('shows a direct Open bank verification link after fetching the bank verification URL (never a silent dead tap)', async () => {
    nativeState.enabled = true;
    nativeState.platform = 'ios';
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    api.getCards.mockResolvedValue({
      cards: [{
        id: 'pm-ach',
        methodType: 'us_bank_account',
        bankName: 'Chase',
        lastFour: '6789',
        achStatus: 'pending_verification',
        isDefault: false,
      }],
    });
    api.getBankVerificationLink.mockResolvedValue({ url: 'https://verify.stripe.test/microdeposit-1' });
    render(<BillingTab customer={baseCustomer} />);
    const verifyBtn = await screen.findByRole('button', { name: /Verify/i });
    fireEvent.click(verifyBtn);
    const link = await screen.findByRole('link', { name: 'Open bank verification' });
    expect(link).toHaveAttribute('href', 'https://verify.stripe.test/microdeposit-1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('hides OneTapPurchaseOverlay behind BiometricGate while biometricLocked is true and restores it on unlock', async () => {
    api.getPropertyRecommendations.mockResolvedValue({ available: true, oneTap: true, cards: [PRICED_OFFER] });
    api.oneTapInit.mockResolvedValue(ONE_TAP_INIT);
    api.oneTapRelease.mockResolvedValue({ released: true });

    const view = render(<DashboardTab customer={baseCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    fireEvent.click(await screen.findByText('Add now — $84.00 per application'));
    expect(await screen.findByRole('dialog', { name: /Add Lawn Care/ })).toBeInTheDocument();

    biometricState.locked = true;
    view.rerender(<DashboardTab customer={baseCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(screen.queryByRole('dialog', { name: /Add Lawn Care/ })).toBeNull();
    expect(api.oneTapRelease).not.toHaveBeenCalled();

    biometricState.locked = false;
    view.rerender(<DashboardTab customer={baseCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByRole('dialog', { name: /Add Lawn Care/ })).toBeInTheDocument();
  });

  it('enables pull-to-refresh on Billing and Plan and re-reads Home balance and autopay on Refresh', async () => {
    api.getBalance
      .mockResolvedValueOnce({ currentBalance: 0, openInvoices: [] })
      .mockResolvedValueOnce({ currentBalance: 125, openInvoices: [] });

    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(await screen.findByText('$0.00')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    expect(await screen.findByText('$125.00')).toBeInTheDocument();
    expect(api.getBalance).toHaveBeenCalledTimes(2);
    expect(api.getAutopay).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getAllByRole('button', { name: 'Billing' })[0]);
    expect(await screen.findByRole('button', { name: 'Refresh', exact: true })).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Plan' })[0]);
    expect(await screen.findByRole('button', { name: 'Refresh', exact: true })).toBeInTheDocument();
  });

  it('routes same-origin SPA links via React Router inside BrowserRouter without stripping href', async () => {
    api.getBalance.mockResolvedValue({
      currentBalance: 95,
      openInvoices: [{ amountDue: 95, payUrl: '/pay/tok-95' }],
    });
    render(<BrowserRouter><BillingTab customer={baseCustomer} /></BrowserRouter>);
    const payLink = await screen.findByRole('link', { name: 'Pay $95.00 now' });
    expect(payLink).toHaveAttribute('href', '/pay/tok-95');
    fireEvent.click(payLink);
    expect(window.location.pathname).toBe('/pay/tok-95');
  });

  it('removes capture="environment" on ReportIssueOverlay file input, resolves Checking... to No visits yet, and cancels close timer on close', async () => {
    const onClose = vi.fn();
    api.getServices.mockResolvedValue({ services: [] });
    api.createRequest.mockResolvedValue({ id: 'req-1' });
    const view = render(<ReportIssueOverlay open onClose={onClose} customer={baseCustomer} />);

    const input = document.getElementById('portal-request-photos');
    expect(input).not.toBeNull();
    expect(input).not.toHaveAttribute('capture');
    expect(await screen.findByText('No visits yet')).toBeInTheDocument();
    expect(screen.queryByText('Checking...')).toBeNull();

    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: /pest issue/i }));
      fireEvent.change(screen.getByLabelText("Describe what's happening"), { target: { value: 'Ants on lanai' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /submit request/i }));
      });
      // Close early before 2.5s auto-close fires; submitted fields are cleared on close.
      view.rerender(<ReportIssueOverlay open={false} onClose={onClose} customer={baseCustomer} />);
      await act(async () => { vi.advanceTimersByTime(3000); });
      expect(onClose).not.toHaveBeenCalled();
      view.rerender(<ReportIssueOverlay open onClose={onClose} customer={baseCustomer} />);
      expect(screen.getByLabelText("Describe what's happening")).toHaveValue('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not falsely claim referral link copied when clipboard write fails', async () => {
    const realLocation = window.location;
    const fakeLocation = { href: '' };
    Object.defineProperty(window, 'location', { configurable: true, writable: true, value: fakeLocation });
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });
    api.getReferrals.mockResolvedValue({
      stats: { totalReferrals: 0, converted: 0 },
      referralCode: 'PAT123',
      rewardPerReferral: 25,
    });
    try {
      render(<ReferTab customer={baseCustomer} onSwitchTab={() => {}} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Text' }));
      expect(await screen.findByText('Text message opened.')).toBeInTheDocument();
      expect(screen.queryByText(/Referral link copied/)).toBeNull();
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, writable: true, value: realLocation });
    }
  });

  it('shows Plan billing / Per application fallback when billing_mode is null and monthlyRate <= 0', async () => {
    const perAppCustomer = { ...baseCustomer, monthlyRate: 0 };
    api.getAutopay.mockResolvedValue({ state: 'disabled', billing_mode: null, non_monthly_billing: false });

    const dash = render(<DashboardTab customer={perAppCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    expect(await screen.findByText('Plan billing')).toBeInTheDocument();
    expect(screen.getByText('Per application')).toBeInTheDocument();
    expect(screen.queryByText('Monthly rate')).toBeNull();
    dash.unmount();

    render(<BillingTab customer={perAppCustomer} />);
    expect(await screen.findByText('Plan billing')).toBeInTheDocument();
    expect(screen.getByText('Per application')).toBeInTheDocument();
    expect(screen.queryByText('Monthly plan')).toBeNull();
  });

  it('skips ServiceTracker weather/prefs when tracker is null and pauses polling when hidden or biometricLocked', async () => {
    vi.useFakeTimers();
    try {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      const view = render(<ServiceTracker />);
      await act(async () => { await Promise.resolve(); });
      expect(api.getWeather).not.toHaveBeenCalled();
      expect(api.getPropertyPreferences).not.toHaveBeenCalled();

      await act(async () => { vi.advanceTimersByTime(65000); });
      expect(api.getActiveTracker).not.toHaveBeenCalled();

      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      biometricState.locked = true;
      view.rerender(<ServiceTracker />);
      await act(async () => { vi.advanceTimersByTime(65000); });
      expect(api.getActiveTracker).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
  it('handles Invalid Date and future document dates safely in DocumentsTab without rendering "Invalid Date" or negative days', async () => {
    const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    api.getDocuments.mockResolvedValue({
      total: 2,
      documents: {
        service_report: [{ id: 'doc-invalid', title: 'Bad date report', documentType: 'service_report', createdAt: 'not-a-date' }],
        service_agreement: [{ id: 'doc-future', title: 'Future contract', documentType: 'service_agreement', createdAt: tomorrow }],
      },
    });
    window.history.replaceState({}, '', '/?tab=documents');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect((await screen.findAllByText('Bad date report')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Future contract').length).toBeGreaterThan(0);
    expect(screen.queryByText(/Invalid Date/i)).toBeNull();
    expect(screen.queryByText(/-\d+\s+days ago/i)).toBeNull();
  });
});

describe('Item 3: One-Tap Add-Service post-purchase refreshes and MyPlanTab lift', () => {
  beforeEach(() => {
    api.oneTapInit.mockResolvedValue(ONE_TAP_INIT);
    api.oneTapReserve.mockResolvedValue({
      scheduledServiceId: 'ss-1',
      expiresAt: new Date(Date.now() + 900000).toISOString(),
      holdMinutes: 15,
    });
    api.oneTapConfirm.mockResolvedValue({
      success: true,
      perVisit: 84,
      label: 'Lawn Care',
      emailQueued: true,
      firstVisit: { date: '2026-08-20', windowStart: '08:00', windowEnd: '10:00' },
    });
  });

  it('DashboardTab refreshes offers, customer, next visit, balance, and autopay after one-tap purchase', async () => {
    api.getPropertyRecommendations
      .mockResolvedValueOnce({ available: true, oneTap: true, cards: [PRICED_OFFER] })
      .mockResolvedValueOnce({ available: true, oneTap: true, cards: [] });
    const refreshCustomer = vi.fn().mockResolvedValue(baseCustomer);

    render(<DashboardTab customer={baseCustomer} refreshCustomer={refreshCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    fireEvent.click(await screen.findByText('Add now — $84.00 per application'));
    fireEvent.click(await screen.findByText('Agree and choose a time'));
    fireEvent.click(await screen.findByText(/Arrival 8:00 AM–10:00 AM/));
    await screen.findByText(/held for 15 minutes/);
    fireEvent.click(screen.getByText('Confirm'));

    expect(await screen.findByText('Lawn Care is confirmed')).toBeInTheDocument();
    await waitFor(() => expect(refreshCustomer).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.getPropertyRecommendations).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getNextService).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getBalance).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getAutopay).toHaveBeenCalledTimes(2));
  });

  it('MyPlanTab lifts Add to your plan above Included Services and refreshes offers, schedule, and customer on purchase without closing confirmation', async () => {
    api.oneTapOffers
      .mockResolvedValueOnce({ offers: [PLAN_OFFER_RAW] })
      .mockResolvedValueOnce({ offers: [] });
    const refreshCustomer = vi.fn().mockResolvedValue(baseCustomer);

    render(<MyPlanTab customer={baseCustomer} refreshCustomer={refreshCustomer} />);
    const addHeading = await screen.findByText('Add to your plan');
    const includedHeading = await screen.findByText('Included Services');
    expect(addHeading.compareDocumentPosition(includedHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    fireEvent.click(screen.getByText('Add now — $84.00 per application'));
    fireEvent.click(await screen.findByText('Agree and choose a time'));
    fireEvent.click(await screen.findByText(/Arrival 8:00 AM–10:00 AM/));
    await screen.findByText(/held for 15 minutes/);
    fireEvent.click(screen.getByText('Confirm'));

    expect(await screen.findByText('Lawn Care is confirmed')).toBeInTheDocument();
    await waitFor(() => expect(refreshCustomer).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(api.oneTapOffers).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getSchedule).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getNextService).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.getAutopay).toHaveBeenCalledTimes(2));
    expect(screen.getByText('Lawn Care is confirmed')).toBeInTheDocument();
  });

  it('tears down and remounts the One-Tap Stripe Payment Element across biometric lock/unlock without releasing the held slot', async () => {
    const peUnmount = vi.fn();
    const peMount = vi.fn();
    const peOn = vi.fn((ev, cb) => { if (ev === 'ready') cb(); });
    const createElement = vi.fn(() => ({ mount: peMount, unmount: peUnmount, on: peOn }));
    const elementsFn = vi.fn(() => ({ create: createElement }));
    stripeMocks.getStripe.mockResolvedValue({ elements: elementsFn });
    api.createSetupIntent.mockResolvedValue({ publishableKey: 'pk_test_123', clientSecret: 'seti_secret_1' });
    api.getPropertyRecommendations.mockResolvedValue({ available: true, oneTap: true, cards: [PRICED_OFFER] });
    api.oneTapInit.mockResolvedValue({ ...ONE_TAP_INIT, hasCardOnFile: false });
    api.oneTapRelease.mockResolvedValue({ released: true });

    vi.useFakeTimers();
    try {
      const view = render(<DashboardTab customer={baseCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      fireEvent.click(screen.getByText('Add now — $84.00 per application'));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); });
      fireEvent.click(screen.getByText('Agree and choose a time'));
      fireEvent.click(screen.getByText(/Arrival 8:00 AM–10:00 AM/));
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { vi.advanceTimersByTime(150); });
      expect(peMount).toHaveBeenCalledTimes(1);

      biometricState.locked = true;
      view.rerender(<DashboardTab customer={baseCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
      expect(peUnmount).toHaveBeenCalledTimes(1);
      expect(api.oneTapRelease).not.toHaveBeenCalled();

      biometricState.locked = false;
      view.rerender(<DashboardTab customer={baseCustomer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
      await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
      await act(async () => { vi.advanceTimersByTime(150); });
      expect(peMount).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/held for 15 minutes/)).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('preserves unsaved billing recipient email edits during silent portal refresh while updating balance', async () => {
    api.getBalance
      .mockResolvedValueOnce({ currentBalance: 50, openInvoices: [] })
      .mockResolvedValueOnce({ currentBalance: 125, openInvoices: [] });
    api.getNotificationPrefs.mockResolvedValue({
      billingEmail: 'old-billing@example.com',
      billingReminderChannel: 'sms',
      invoiceChannel: 'sms',
      paymentIssueChannel: 'sms',
      paymentConfirmationChannel: 'sms',
      billingChannelsAvailable: true,
      smsEnabled: true,
    });

    window.history.replaceState({}, '', '/?tab=billing');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    const emailInput = await screen.findByLabelText('Billing email');
    expect(emailInput).toHaveValue('old-billing@example.com');
    expect(await screen.findByText('$50.00')).toBeInTheDocument();

    fireEvent.change(emailInput, { target: { value: 'new-billing@example.com' } });
    expect(emailInput).toHaveValue('new-billing@example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    expect(await screen.findByText('$125.00')).toBeInTheDocument();
    expect(screen.getByLabelText('Billing email')).toHaveValue('new-billing@example.com');
    expect(api.getNotificationPrefs).toHaveBeenCalledTimes(1);
  });
});
