// @vitest-environment jsdom
// The floating gold Waves Chat pill was retired after #9198 turned Messages
// into a read-only archive. Past Messages stays readable from the More menu,
// while the floating pill never renders for any session.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { BrowserRouter } from 'react-router-dom';
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Many lanes share this machine; a resolved-mock chain can pass 1000 ms.
configure({ asyncUtilTimeout: 5000 });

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

const auth = vi.hoisted(() => ({ customer: null, epoch: 0 }));
vi.mock('../hooks/useAuth', () => ({
  useAuth: () => ({
    sessionEpoch: auth.epoch,
    customer: auth.customer,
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

const ORIGINAL_INNER_WIDTH = window.innerWidth;
const holder = {
  id: 'cust-1', firstName: 'Pat', lastName: 'Customer',
  phone: '9415551234', email: 'pat@example.com', tier: 'Gold',
  monthlyRate: 89, property: {},
};
const notFound = () => Object.assign(new Error('Not found'), { status: 404 });
const messagesOn = (count = 0) => api.getPortalMessagesUnread.mockResolvedValue({ count });
const messagesOff = () => api.getPortalMessagesUnread.mockRejectedValue(notFound());
const photoIdOn = () => api.getPhotoIds.mockResolvedValue({ items: [] });

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  window.history.replaceState({}, '', '/');
  window.innerWidth = 360; // useIsMobile reads innerWidth on mount
  auth.customer = holder;
  auth.epoch = 0;
  api.getSchedule.mockResolvedValue({ upcoming: [] });
  api.getNotificationPrefs.mockResolvedValue({});
  api.getAutopay.mockResolvedValue({ state: 'disabled' });
  api.getNextService.mockResolvedValue({ next: null });
  api.getBalance.mockResolvedValue({ currentBalance: 0 });
  api.getServices.mockResolvedValue({ services: [], total: 0 });
  api.getRequests.mockResolvedValue({ requests: [] });
  api.getReferrals.mockResolvedValue({ stats: null });
  api.getTodayTracker.mockResolvedValue({ tracker: null });
  api.getPortalMessages.mockResolvedValue({
    messages: [{ id: 'w1', from: 'waves', body: 'Your visit is set for Thursday.', createdAt: '2026-11-03T16:05:00.000Z' }],
    hasMore: false,
    unread: 0,
  });
  api.markPortalMessagesRead.mockResolvedValue({ unread: 0 });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.innerWidth = ORIGINAL_INNER_WIDTH;
});

async function renderHome() {
  render(<BrowserRouter><PortalPage /></BrowserRouter>);
  await screen.findByText(/hello pat/i);
}

describe('Retired floating Waves Chat pill', () => {
  beforeEach(() => { messagesOn(2); photoIdOn(); });

  it('does not render a floating Waves Chat pill even when Messages and Photo ID are offered', async () => {
    await renderHome();
    await waitFor(() => expect(api.getPortalMessagesUnread).toHaveBeenCalled());
    await waitFor(() => expect(api.getPhotoIds).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Waves Chat/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Help/ })).toBeNull();
  });

  it('keeps past Messages readable from the More menu without a compose box', async () => {
    await renderHome();
    fireEvent.click(await screen.findByRole('button', { name: /2 unread messages.*More/ }));
    const sheet = await screen.findByRole('dialog', { name: 'More navigation' });
    fireEvent.click(await within(sheet).findByRole('button', { name: /Messages/ }));
    expect(await screen.findByText('Your visit is set for Thursday.')).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByRole('link', { name: 'Text Waves' })).toHaveAttribute('href', 'sms:+19412975749');
    expect(screen.getByRole('link', { name: 'Call (941) 297-5749' })).toHaveAttribute('href', 'tel:+19412975749');
    await waitFor(() => expect(api.markPortalMessagesRead).toHaveBeenCalledWith('w1'));
  });
});

describe('Floating chat pill without Messages or for restricted sessions', () => {
  it('is not on the page when Messages is off, even with Photo ID offered', async () => {
    messagesOff(); photoIdOn();
    await renderHome();
    await waitFor(() => expect(api.getPortalMessagesUnread).toHaveBeenCalled());
    await waitFor(() => expect(api.getPhotoIds).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /^Waves Chat/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Help/ })).toBeNull();
  });

  it('is not on the page for a cancelled account or a contact session', async () => {
    messagesOn(3); photoIdOn();
    auth.customer = { ...holder, cancelled: true, cancelledAt: '2026-08-22' };
    const first = render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByRole('button', { name: /^More$/ });
    expect(screen.queryByRole('button', { name: /^Waves Chat/ })).toBeNull();
    first.unmount();

    auth.customer = { ...holder, actor: { kind: 'contact', slot: 1, name: 'Sam', phone: '+19415550202' } };
    render(<BrowserRouter><PortalPage /></BrowserRouter>);
    await screen.findByRole('button', { name: /^More$/ });
    expect(screen.queryByRole('button', { name: /^Waves Chat/ })).toBeNull();
    expect(api.getPortalMessagesUnread).not.toHaveBeenCalled();
    expect(api.getPhotoIds).not.toHaveBeenCalled();
  });
});
