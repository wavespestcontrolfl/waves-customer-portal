// @vitest-environment jsdom
// Pins the tranche-3 silent-failure fixes: a failed request must degrade
// loudly (error + retry) instead of masquerading as valid data or success.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const native = vi.hoisted(() => ({ enabled: false }));
vi.mock('../native/platform', async (importOriginal) => ({
  ...await importOriginal(), isNativeApp: () => native.enabled,
}));

// Any api method not explicitly mocked returns a forever-pending promise, so
// untested widgets sit in their loading states instead of crashing the render.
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

import api from '../utils/api';
import { ScheduleTab, VisitsTab, PropertyTab, ServiceTracker, DashboardTab, ServicesTab } from './PortalPage';
import { openPropertySection } from '../test-property-sections';
import NotificationBell from '../components/NotificationBell';
import InstallPrompt from '../components/InstallPrompt';
import { PortalReadProvider } from '../hooks/usePortalRead';
import { PortalRefreshArea } from '../components/portal/PortalRefresh';

const customer = {
  id: 'cust-1', firstName: 'Pat', lastName: 'Customer',
  phone: '9415551234', email: 'pat@example.com', tier: null,
  monthlyRate: 89, property: {},
};

const futureDate = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

beforeEach(() => {
  native.enabled = false;
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  api.getSchedule.mockResolvedValue({ upcoming: [] });
  api.getNotificationPrefs.mockResolvedValue({});
  api.getPropertyNotificationPrefs.mockResolvedValue({ properties: [] });
  api.getPropertyPreferences.mockResolvedValue({ preferences: {} });
  api.getServicePreferences.mockResolvedValue({ preferences: {} });
  api.getTodayTracker.mockResolvedValue({ tracker: null });
  api.getActiveTracker.mockResolvedValue({ tracker: null });
  api.getWeather.mockResolvedValue(null);
  api.getAutopay.mockResolvedValue({ state: 'disabled' });
  api.getNextService.mockResolvedValue({ next: null });
  api.getServiceStats.mockResolvedValue({});
  api.getBalance.mockResolvedValue({ currentBalance: 0 });
  api.getServices.mockResolvedValue({ services: [] });
  api.getGoogleReviewCard.mockResolvedValue({ card: null });
  api.getReferrals.mockResolvedValue({ stats: null });
  api.getBlogPosts.mockResolvedValue({ posts: [] });
  api.getNewsletterPosts.mockResolvedValue({ posts: [] });
  api.getRequests.mockResolvedValue({ requests: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('open service reports', () => {
  it('retains previously loaded older visits when going offline and revisiting the tab', async () => {
    api.getServices.mockResolvedValueOnce({ services: [{ id: 'recent', type: 'Recent fixture treatment', date: '2024-02-01' }], total: 2 })
      .mockResolvedValueOnce({ services: [{ id: 'older', type: 'Older fixture treatment', date: '2024-01-01' }] });
    const view = (show) => <PortalReadProvider enabled><PortalRefreshArea>{show && <ServicesTab />}</PortalRefreshArea></PortalReadProvider>;
    const { rerender } = render(view(true));
    fireEvent.click(await screen.findByRole('button', { name: 'Load More Visits', exact: true }));
    await screen.findByRole('button', { name: /Older fixture treatment/ });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    fireEvent(window, new Event('offline'));
    expect(screen.getByText('Older fixture treatment', { exact: true })).toBeInTheDocument();
    rerender(view(false));
    rerender(view(true));
    expect(await screen.findByText('Older fixture treatment', { exact: true })).toBeInTheDocument();
    expect(api.getServices).toHaveBeenCalledTimes(2);
  });

  it.each(['refresh', 'offline'])('keeps the existing report iframe mounted during %s', async (transition) => {
    native.enabled = true;
    vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    const visits = { services: [{ id: 'visit-report', date: futureDate, type: 'Fixture treatment', reportUrl: '/report/fixture' }] };
    let finishRead;
    api.getServices.mockResolvedValueOnce(visits).mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    render(<PortalReadProvider enabled><PortalRefreshArea><ServicesTab /></PortalRefreshArea></PortalReadProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /Fixture treatment/ }));
    fireEvent.click(screen.getByRole('button', { name: 'View report', exact: true }));
    const frame = screen.getByRole('dialog').querySelector('iframe');
    expect(frame).not.toBeNull();
    if (transition === 'offline') {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
      fireEvent(window, new Event('offline'));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    }
    expect(screen.getByRole('heading', { name: transition === 'offline' ? 'Completed visits' : 'Saved completed visits' })).toBeInTheDocument();
    expect(screen.getByRole('dialog').querySelector('iframe')).toBe(frame);
    if (transition === 'offline') {
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
      fireEvent(window, new Event('online'));
    }
    await act(async () => finishRead(visits));
    expect(screen.getByRole('dialog').querySelector('iframe')).toBe(frame);
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }));
    expect(document.body.style.position).not.toBe('fixed');
  });
});

describe('Home with no signal', () => {
  const home = <PortalReadProvider enabled><PortalRefreshArea><DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} /></PortalRefreshArea></PortalReadProvider>;
  const signal = (on) => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: on });
    fireEvent(window, new Event(on ? 'online' : 'offline'));
  };

  it('says it once with the oldest saved time, keeps both visits, and updates by itself when the signal is back', async () => {
    const clock = vi.spyOn(Date, 'now');
    clock.mockReturnValue(Date.parse('2026-12-25T23:54:00Z'));
    api.getNextService.mockResolvedValue({ next: { id: 'visit-next', date: futureDate, serviceType: 'Next fixture treatment' } });
    let finishLast;
    api.getServices.mockImplementationOnce(() => new Promise((resolve) => { finishLast = resolve; }));
    render(home);
    await screen.findByText('Next fixture treatment');
    clock.mockReturnValue(Date.parse('2026-12-26T00:30:00Z'));
    await act(async () => finishLast({ services: [{ id: 'visit-last', date: '2024-01-01', type: 'Completed fixture treatment' }] }));
    clock.mockRestore();
    signal(false);

    expect(screen.getByText('No signal. Showing what we saved Dec 25, 6:54 PM. You can change things once you’re back online.')).toBeVisible();
    expect(screen.getByRole('heading', { level: 1, name: 'Next visit' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 2, name: 'Last visit' })).toBeInTheDocument();
    expect(screen.getByText('Next fixture treatment')).toBeInTheDocument();
    expect(screen.getByText('Completed fixture treatment')).toBeInTheDocument();
    expect(screen.queryByText(/may have changed|Reconnect to update/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh', exact: true })).toHaveClass('sr-only');

    api.getNextService.mockResolvedValue({ next: { id: 'visit-new', date: futureDate, serviceType: 'Rebooked fixture treatment' } });
    signal(true);
    expect(await screen.findByText('Rebooked fixture treatment')).toBeInTheDocument();
    expect(screen.queryByText(/^No signal\./)).not.toBeInTheDocument();
  });

  it.each([
    ['Upcoming visits', () => <ScheduleTab customer={customer} onRequestVisit={() => {}} />, () => api.getSchedule.mockResolvedValue({ upcoming: [{ id: 'v1', date: futureDate, serviceType: 'Fixture treatment' }] })],
    ['Completed visits', () => <ServicesTab />, () => api.getServices.mockResolvedValue({ services: [{ id: 'v1', date: futureDate, type: 'Fixture treatment' }] })],
  ])('%s: the notice gives the saved time and the card repeats nothing', async (title, tab, load) => {
    load();
    render(<PortalReadProvider enabled><PortalRefreshArea>{tab()}</PortalRefreshArea></PortalReadProvider>);
    await screen.findAllByText(/Fixture treatment/);
    signal(false);
    expect(screen.getByText(/^No signal\. Showing what we saved .+ You can change things once you’re back online\.$/)).toBeVisible();
    expect(screen.getByRole('heading', { name: title })).toBeInTheDocument();
    expect(screen.getByText('Fixture treatment')).toBeInTheDocument();
    expect(screen.queryByText(/may have changed|Reconnect to update/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });

  it('claims no saved time when nothing was saved', async () => {
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    render(home);
    expect(await screen.findByText('No signal. You can change things once you’re back online.')).toBeVisible();
    expect(screen.getByText('Open Home while connected to load your next visit.')).toBeInTheDocument();
  });
});

describe('dashboard appointment confirmation', () => {
  it('keeps billing available and the next visit read-only when its refresh fails', async () => {
    api.getBalance.mockResolvedValue({ currentBalance: 123 });
    api.getNextService.mockResolvedValueOnce({ next: { id: 'visit-next', date: futureDate, serviceType: 'Next fixture treatment', customerConfirmed: false } })
      .mockRejectedValueOnce(new Error('Next visit unavailable'));
    render(<PortalReadProvider enabled><PortalRefreshArea><DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} /></PortalRefreshArea></PortalReadProvider>);
    await screen.findByRole('button', { name: 'Confirm', exact: true });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    await screen.findByText('Couldn’t refresh these details. Showing the last loaded information.', { exact: true });
    expect(screen.getByRole('heading', { name: 'Saved next visit' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm', exact: true })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Balance due/ })).toBeEnabled();
  });

  it('keeps the rest of Home available when refreshing the latest completed visit fails', async () => {
    api.getBalance.mockResolvedValue({ currentBalance: 123 });
    api.getNextService.mockResolvedValue({ next: { id: 'visit-next', date: futureDate, serviceType: 'Next fixture treatment', customerConfirmed: false } });
    api.getServices.mockResolvedValueOnce({ services: [{ id: 'visit-last', date: '2024-01-01', type: 'Completed fixture treatment' }] })
      .mockRejectedValueOnce(new Error('Latest visit unavailable'));
    render(<PortalReadProvider enabled><PortalRefreshArea><DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} /></PortalRefreshArea></PortalReadProvider>);
    await screen.findByText(/Completed fixture treatment/);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Confirm', exact: true })).toBeEnabled());
    expect(screen.getByRole('heading', { name: 'Saved completed visit' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Balance due/ })).toBeEnabled();
    expect(screen.getByText('Completed fixture treatment', { exact: true })).toBeInTheDocument();
  });

  it('does not confirm a replacement appointment when an earlier confirmation finishes', async () => {
    let finishConfirmation;
    api.confirmAppointment.mockImplementationOnce(() => new Promise(resolve => { finishConfirmation = resolve; }));
    api.getNextService.mockResolvedValueOnce({ next: {
      id: 'visit-a', date: futureDate, serviceType: 'First appointment', customerConfirmed: false,
    } }).mockResolvedValue({ next: {
      id: 'visit-b', date: futureDate, serviceType: 'Replacement appointment', customerConfirmed: false,
    } });
    render(<PortalReadProvider enabled><PortalRefreshArea><DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} /></PortalRefreshArea></PortalReadProvider>);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm', exact: true }));
    // The slot the card showed rides along: the server confirms only that one.
    expect(api.confirmAppointment).toHaveBeenCalledWith('visit-a', { date: futureDate, windowStart: undefined });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    expect(await screen.findByText('Replacement appointment')).toBeInTheDocument();
    await act(async () => { finishConfirmation({ success: true }); });
    await waitFor(() => expect(api.getNextService).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('button', { name: 'Confirm', exact: true })).toBeEnabled();
    expect(screen.queryByText('Confirmed', { exact: true })).not.toBeInTheDocument();
  });
});

describe('schedule survives notification-preference failures', () => {
  it('revalidates the full schedule when confirmation overlaps a refresh', async () => {
    let confirm;
    let staleRefresh;
    let canonicalRefresh;
    const oldSchedule = { upcoming: [{ id: 'visit-a', date: futureDate, serviceType: 'Original fixture appointment', status: 'pending', customerConfirmed: false, windowStart: '09:00' }] };
    api.confirmAppointment.mockImplementationOnce(() => new Promise(resolve => { confirm = resolve; }));
    api.getSchedule.mockResolvedValueOnce(oldSchedule)
      .mockImplementationOnce(() => new Promise(resolve => { staleRefresh = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { canonicalRefresh = resolve; }));
    render(<PortalReadProvider enabled><PortalRefreshArea><ScheduleTab customer={customer} properties={[]} /></PortalRefreshArea></PortalReadProvider>);
    fireEvent.click(await screen.findByRole('button', { name: /Confirm/i }));
    expect(api.confirmAppointment).toHaveBeenCalledWith('visit-a', { date: futureDate, windowStart: '09:00' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    await act(async () => confirm({ success: true }));
    expect(api.getSchedule).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('heading', { name: 'Saved upcoming visits' })).toBeInTheDocument();
    await act(async () => canonicalRefresh({ upcoming: [{ id: 'visit-b', date: futureDate, serviceType: 'Replacement fixture appointment', status: 'pending', customerConfirmed: false, windowStart: '10:00' }] }));
    await act(async () => staleRefresh(oldSchedule));
    expect(screen.getByText('Replacement fixture appointment')).toBeInTheDocument();
    expect(screen.queryByText('Original fixture appointment')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Confirm/i })).toBeEnabled();
  });

  it('refreshes the next-visit summaries for the other properties on the account', async () => {
    const properties = [{ id: customer.id, profileLabel: 'Home' }, { id: 'cust-2', profileLabel: 'Second property' }];
    api.getAccountUpcoming.mockResolvedValueOnce({ properties: [{ id: 'cust-2', next: {
      date: futureDate, serviceType: 'Original other-property service',
    } }] }).mockResolvedValue({ properties: [{ id: 'cust-2', next: {
      date: futureDate, serviceType: 'Updated other-property service',
    } }] });
    render(<PortalReadProvider enabled><PortalRefreshArea><ScheduleTab customer={customer} properties={properties} /></PortalRefreshArea></PortalReadProvider>);
    expect(await screen.findByText('Original other-property service')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    expect(await screen.findByText('Updated other-property service')).toBeInTheDocument();
    expect(screen.queryByText('Original other-property service')).not.toBeInTheDocument();
    expect(api.getAccountUpcoming).toHaveBeenCalledTimes(2);
  });

  it('refreshes visits without replacing an unsaved service-contact edit', async () => {
    api.getPropertyNotificationPrefs.mockResolvedValue({ properties: [{
      id: customer.id, label: 'Home', preferences: {},
      serviceContacts: [{ firstName: 'Fixture', lastName: '', phone: '', email: '' }],
    }] });
    render(<PortalReadProvider enabled><PortalRefreshArea><ScheduleTab settingsView="contacts" customer={customer} properties={[]} /></PortalRefreshArea></PortalReadProvider>);
    const input = await screen.findByLabelText('First name');
    fireEvent.change(input, { target: { value: 'Unsaved edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh', exact: true }));
    await waitFor(() => expect(api.getSchedule).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText('First name')).toHaveValue('Unsaved edit');
    expect(api.getPropertyNotificationPrefs).toHaveBeenCalledTimes(1);
  });

  it('keeps valid appointments visible and offers a prefs retry', async () => {
    api.getSchedule.mockResolvedValue({
      upcoming: [{ id: 'svc-1', date: futureDate, serviceType: 'Pest Control', status: 'confirmed', windowStart: '09:00' }],
    });
    api.getNotificationPrefs.mockRejectedValue(new Error('prefs unavailable'));

    render(<ScheduleTab customer={customer} properties={[]} onRequestVisit={() => {}} />);

    expect(await screen.findByText('Pest Control')).toBeInTheDocument();
    expect(screen.queryByText(/could not load your schedule/i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Visit reminders.*could not be loaded.*Try again/ })).toBeInTheDocument();
  });

  it.each([
    ['reminders', 'Visit reminders', 'getNotificationPrefs'],
    ['contacts', 'Who else gets updates', 'getPropertyNotificationPrefs'],
  ])('the %s screen says its settings failed, tries again, and goes back', async (view, title, read) => {
    api[read].mockRejectedValue(new Error('unavailable'));
    const onSettingsView = vi.fn();
    render(<VisitsTab subTab={view} onSubTabChange={onSettingsView} customer={customer} properties={[]} onRequestVisit={() => {}} />);

    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /could not be loaded.*Try again/ }));
    await waitFor(() => expect(api[read]).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: 'Visits' }));
    expect(onSettingsView).toHaveBeenCalledWith('upcoming');
  });
});

describe('service preferences fail closed', () => {
  it('never renders default toggles when the read fails', async () => {
    api.getServicePreferences.mockRejectedValue(new Error('unavailable'));

    render(<PropertyTab customer={customer} />);
    await openPropertySection('Pest visit choices');

    expect(await screen.findByText(/visit preferences couldn.t be loaded/i)).toBeInTheDocument();
    expect(screen.queryByText('Inside spraying')).not.toBeInTheDocument();
    expect(screen.queryByText('Eave sweep')).not.toBeInTheDocument();
  });
});

describe('notification bell failures', () => {
  it('distinguishes a failed inbox from an empty one', async () => {
    api.request.mockImplementation((path) => {
      if (path.includes('unread-count')) return Promise.resolve({ count: 0 });
      return Promise.reject(new Error('list unavailable'));
    });

    render(<NotificationBell type="customer" />);
    fireEvent.click(screen.getByRole('button', { name: /notifications/i }));

    expect(await screen.findByText(/notifications couldn.t be loaded/i)).toBeInTheDocument();
    expect(screen.queryByText('No notifications yet')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /try again/i })).toBeInTheDocument();
  });
});

describe('tracker polls from step 1', () => {
  it('keeps refreshing a Scheduled tracker so state changes arrive', async () => {
    vi.useFakeTimers();
    api.getTodayTracker.mockResolvedValue({
      tracker: {
        currentStep: 1, state: 'scheduled', service: { type: 'Pest Control' },
        steps: Array.from({ length: 7 }, () => ({ completedAt: null })),
      },
    });

    render(<ServiceTracker />);
    await vi.advanceTimersByTimeAsync(50); // initial load settles

    expect(api.getActiveTracker).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);
    expect(api.getActiveTracker).toHaveBeenCalled();
  });
});

describe('Google review card (the 1-10 rating is retired)', () => {
  const card = { serviceRecordId: 'svc-9', serviceType: 'Pest Control', technicianName: 'Alex', reviewLink: 'https://portal.test/api/rate/tok/go', officeName: 'Bradenton' };

  beforeEach(() => { localStorage.clear(); });

  it('shows the neutral line and one Open Google button — no rating, no feedback form', async () => {
    api.getGoogleReviewCard.mockResolvedValue({ card });
    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);

    expect(await screen.findByText(/a quick google review helps neighbors find the bradenton team/i)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Google' })).toHaveAttribute('href', card.reviewLink);
    expect(screen.queryByRole('button', { name: '3' })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/anything we could do better/i)).not.toBeInTheDocument();
  });

  it('tapping Open Google ends the card for that visit (remembered across loads)', async () => {
    api.getGoogleReviewCard.mockResolvedValue({ card });
    const first = render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    const link = await screen.findByRole('link', { name: 'Open Google' });
    link.addEventListener('click', (e) => e.preventDefault());
    fireEvent.click(link);
    first.unmount();

    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    await waitFor(() => expect(api.getGoogleReviewCard).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('How was your visit?')).not.toBeInTheDocument();
  });

  it('tapping Open Google hides the card IMMEDIATELY (same handler), while the link still points at Google', async () => {
    api.getGoogleReviewCard.mockResolvedValue({ card });
    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    const link = await screen.findByRole('link', { name: 'Open Google' });
    expect(link).toHaveAttribute('href', card.reviewLink);
    link.addEventListener('click', (e) => e.preventDefault()); // jsdom cannot navigate
    fireEvent.click(link);
    expect(screen.queryByText('How was your visit?')).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open Google' })).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('waves.googleReviewCardDone'))).toEqual(['svc-9']);
  });

  it('a record-less visit card (no serviceRecordId) is dismissed and remembered under its scheduled visit id', async () => {
    const recordless = { ...card, serviceRecordId: null, scheduledServiceId: 'ss-9' };
    api.getGoogleReviewCard.mockResolvedValue({ card: recordless });
    const first = render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /dismiss feedback prompt/i }));
    expect(screen.queryByText('How was your visit?')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('waves.googleReviewCardDone'))).toEqual(['ss-9']);
    first.unmount();
    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    await waitFor(() => expect(api.getGoogleReviewCard).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('How was your visit?')).not.toBeInTheDocument();
  });

  it('dismissing the card hides it and remembers it', async () => {
    api.getGoogleReviewCard.mockResolvedValue({ card });
    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: /dismiss feedback prompt/i }));
    expect(screen.queryByText('How was your visit?')).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem('waves.googleReviewCardDone'))).toEqual(['svc-9']);
  });

  it('renders nothing when the server offers no card', async () => {
    api.getGoogleReviewCard.mockResolvedValue({ card: null });
    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);
    await waitFor(() => expect(api.getGoogleReviewCard).toHaveBeenCalled());
    expect(screen.queryByText('How was your visit?')).not.toBeInTheDocument();
  });
});

describe('install banner', () => {
  it('hides after the browser prompt is consumed, even on decline', async () => {
    vi.useFakeTimers();
    window.matchMedia = vi.fn().mockReturnValue({
      matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    sessionStorage.removeItem('pwaPromptDismissed');
    window.history.pushState({}, '', '/login');

    render(<MemoryRouter initialEntries={['/login']}><InstallPrompt /></MemoryRouter>);

    const evt = new Event('beforeinstallprompt');
    evt.prompt = vi.fn();
    evt.userChoice = Promise.resolve({ outcome: 'dismissed' });
    window.dispatchEvent(evt);
    await vi.advanceTimersByTimeAsync(31000);

    const install = screen.getByRole('button', { name: 'Install' });
    fireEvent.click(install);
    await vi.advanceTimersByTimeAsync(50);

    expect(screen.queryByRole('button', { name: 'Install' })).not.toBeInTheDocument();
  });
});
