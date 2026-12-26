// @vitest-environment jsdom
// Pins tab <-> browser-history sync: tab clicks write the URL, Back adopts
// the previous tab, refresh restores via the existing ?tab= deep-link parser.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { BrowserRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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

const authSession = vi.hoisted(() => ({ epoch: 0 }));

vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    sessionEpoch: authSession.epoch,
    customer: {
      id: 'cust-1', firstName: 'Pat', lastName: 'Customer',
      phone: '9415551234', email: 'pat@example.com', tier: 'Gold',
      monthlyRate: 89, property: {},
    },
    logout: vi.fn(),
    properties: [],
    propertiesError: null,
    refreshProperties: vi.fn(),
    switchProperty: vi.fn(),
  }),
  tokenCustomerId: () => 'cust-1',
}));

import api from '../utils/api';
import PortalPage from './PortalPage';

beforeEach(() => {
  authSession.epoch = 0;
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.history.replaceState({}, '', '/');
  api.getSchedule.mockResolvedValue({ upcoming: [] });
  api.getNotificationPrefs.mockResolvedValue({});
  api.getPropertyNotificationPrefs.mockResolvedValue({ properties: [] });
  api.getAutopay.mockResolvedValue({ state: 'disabled' });
  api.getNextService.mockResolvedValue({ next: null });
  api.getBalance.mockResolvedValue({ currentBalance: 0 });
  api.getCards.mockResolvedValue({ cards: [] });
  api.getPayments.mockResolvedValue({ payments: [] });
  api.getServices.mockResolvedValue({ services: [], total: 0 });
  api.getRequests.mockResolvedValue({ requests: [] });
  api.getGoogleReviewCard.mockResolvedValue({ card: null });
  api.getReferrals.mockResolvedValue({ stats: null });
  api.getTodayTracker.mockResolvedValue({ tracker: null });
  api.getDocuments.mockResolvedValue({ documents: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('portal tab history sync', () => {
  it.each(['/', '/?appRefresh=1'])('drops old visit reads when a new session for the same customer is adopted at %s', async (url) => {
    window.history.replaceState({}, '', url);
    api.getNextService.mockResolvedValueOnce({ next: { id: 'old-visit', date: '2027-01-01', serviceType: 'Previous session visit' } });
    const { rerender } = render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText('Previous session visit');
    expect(screen.getByRole('button', { name: 'Refresh', exact: true })).toBeInTheDocument();
    api.getNextService.mockImplementationOnce(() => new Promise(() => {}));
    authSession.epoch += 1;
    rerender(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(screen.queryByText('Previous session visit')).not.toBeInTheDocument();
    await waitFor(() => expect(api.getNextService).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('heading', { name: 'Saved next visit' })).not.toBeInTheDocument();
  });

  it('keeps the refresh rollback through tab navigation and restores the default after reload without it', async () => {
    window.history.replaceState({}, '', '/?appRefresh=0');
    const { unmount } = render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText(/hello pat/i);
    expect(screen.queryByRole('button', { name: 'Refresh', exact: true })).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Visits' })[0]);
    await screen.findByText(/no upcoming services scheduled/i);
    expect(screen.queryByRole('button', { name: 'Refresh', exact: true })).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Documents' })[0]);
    await screen.findByRole('button', { name: 'See past visits' });
    expect(screen.queryByRole('button', { name: 'Refresh', exact: true })).not.toBeInTheDocument();

    unmount();
    window.history.replaceState({}, '', '/?tab=documents');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(await screen.findByRole('button', { name: 'Refresh', exact: true })).toBeInTheDocument();
  });

  it('writes the URL on tab clicks and walks back through tab history', async () => {
    render(<BrowserRouter><PortalPage /></BrowserRouter>);

    expect(await screen.findByText(/hello pat/i)).toBeInTheDocument();
    expect(window.location.search).toBe('');
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});

    fireEvent.click(screen.getAllByRole('button', { name: 'Billing' })[0]);
    await waitFor(() => expect(window.location.search).toBe('?tab=billing'));
    expect(scroll).toHaveBeenCalledWith({ top: 0, left: 0, behavior: 'instant' });

    fireEvent.click(screen.getAllByRole('button', { name: 'Refer' })[0]);
    await waitFor(() => expect(window.location.search).toBe('?tab=refer'));
    scroll.mockClear();

    // Browser Back: returns to Billing (not out of the app), state follows.
    window.history.back();
    await waitFor(() => expect(window.location.search).toBe('?tab=billing'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Billing' })).toBeInTheDocument();
    expect(scroll).not.toHaveBeenCalled();

    // Back again: dashboard.
    window.history.back();
    await waitFor(() => expect(window.location.search).toBe(''));
    expect(await screen.findByText(/hello pat/i)).toBeInTheDocument();
  });

  it('keeps useful shortcuts when document and payment history are empty', async () => {
    window.history.replaceState({}, '', '/?tab=documents');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(await screen.findByText('No documents yet')).toBeInTheDocument();
    expect(screen.queryByRole('searchbox', { name: 'Search documents' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'See past visits' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Billing' })[0]);
    expect(await screen.findByText('No payments yet')).toBeInTheDocument();
    expect(screen.queryByText('No payments match your filters')).not.toBeInTheDocument();
  });

  it('keeps the completed-visits deep link through the Documents shortcut', async () => {
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText(/hello pat/i);

    fireEvent.click(screen.getAllByRole('button', { name: 'Documents' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'See past visits' }));

    // The legacy token survives in the URL, so refresh/share restores the
    // completed sub-tab instead of defaulting to upcoming.
    await waitFor(() => expect(window.location.search).toBe('?tab=services'));
    expect(await screen.findByText(/no completed visits yet/i)).toBeInTheDocument();
  });

  it('restores the focused plan row when Back returns to a plan deep link', async () => {
    window.history.replaceState({}, '', '/?tab=plan&service=lawn_care');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(await screen.findByRole('button', { name: /lawn care/i, expanded: true })).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Billing' })[0]);
    await waitFor(() => expect(window.location.search).toBe('?tab=billing'));

    window.history.back();
    await waitFor(() => expect(window.location.search).toBe('?tab=plan&service=lawn_care'));
    expect(await screen.findByRole('button', { name: /lawn care/i, expanded: true })).toBeInTheDocument();
  });

  it('encodes the showing sub-tab when the plain Visits nav is used', async () => {
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText(/hello pat/i);

    // Land on Completed via the Documents shortcut, leave, come back via
    // the plain Visits nav item — the URL must still say services.
    fireEvent.click(screen.getAllByRole('button', { name: 'Documents' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'See past visits' }));
    await waitFor(() => expect(window.location.search).toBe('?tab=services'));

    fireEvent.click(screen.getAllByRole('button', { name: 'Billing' })[0]);
    await waitFor(() => expect(window.location.search).toBe('?tab=billing'));

    fireEvent.click(screen.getAllByRole('button', { name: 'Visits' })[0]);
    await waitFor(() => expect(window.location.search).toBe('?tab=services'));
    expect(await screen.findByText(/no completed visits yet/i)).toBeInTheDocument();
  });

  it.each(['Visit reminders', 'Who else gets updates'])('keeps %s open on the first tap from the Visits nav', async (title) => {
    api.getPropertyNotificationPrefs.mockResolvedValue({ properties: [{ customerId: 'cust-1', prefs: {}, serviceContacts: [] }] });
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText(/hello pat/i);
    fireEvent.click(screen.getAllByRole('button', { name: 'Visits' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: new RegExp(title) }));
    expect(await screen.findByRole('heading', { level: 1, name: title })).toBeInTheDocument();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(screen.getByRole('heading', { level: 1, name: title })).toBeInTheDocument();
  });

  it('keeps the way back from a settings screen when the connection drops', async () => {
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText(/hello pat/i);
    fireEvent.click(screen.getAllByRole('button', { name: 'Visits' })[0]);
    fireEvent.click(await screen.findByRole('button', { name: /Visit reminders/ }));
    await screen.findByRole('heading', { level: 1, name: 'Visit reminders' });
    online.mockReturnValue(false);
    fireEvent(window, new Event('offline'));
    await screen.findByRole('heading', { name: 'Upcoming visits' });
    const heading = screen.getByRole('heading', { level: 1, name: 'Visit reminders' });
    fireEvent.click(heading.parentElement.querySelector('button'));
    expect(await screen.findByRole('heading', { level: 1, name: 'Visits' })).toBeInTheDocument();
  });

  it('treats legacy visits spellings as the active view on re-click', async () => {
    window.history.replaceState({}, '', '/?tab=schedule');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText(/no upcoming services scheduled/i);
    const depth = window.history.length;

    // ?tab=schedule IS visits:upcoming — the Visits nav re-click must not
    // rewrite it to ?tab=visits or stack an identical entry.
    fireEvent.click(screen.getAllByRole('button', { name: 'Visits' })[0]);
    await new Promise((r) => setTimeout(r, 50));
    expect(window.location.search).toBe('?tab=schedule');
    expect(window.history.length).toBe(depth);
  });

  it('keeps the plan service param when the active Plan tab is re-clicked', async () => {
    window.history.replaceState({}, '', '/?tab=plan&service=lawn_care');
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    expect(await screen.findByRole('button', { name: /lawn care/i, expanded: true })).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Plan' })[0]);
    await new Promise((r) => setTimeout(r, 50));
    // URL still describes what is on screen: the focused row.
    expect(window.location.search).toBe('?tab=plan&service=lawn_care');
  });

  it('re-clicking the active tab does not stack duplicate history entries', async () => {
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByText(/hello pat/i);

    fireEvent.click(screen.getAllByRole('button', { name: 'Billing' })[0]);
    await waitFor(() => expect(window.location.search).toBe('?tab=billing'));
    const depth = window.history.length;

    fireEvent.click(screen.getAllByRole('button', { name: 'Billing' })[0]);
    await new Promise((r) => setTimeout(r, 50));
    expect(window.history.length).toBe(depth);
  });
});
