// @vitest-environment jsdom
// Pins the mobile-shell remediation: the Reminder Settings rows keep real
// switch semantics + labelled channel selects (the overflow fix restructured
// that row), and the home quick actions all render at compact phone widths
// (where the grid drops from 4-up to 2-up).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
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

import api from '../utils/api';
import { ScheduleTab, DashboardTab, BillingTab } from './PortalPage';

const customer = {
  id: 'cust-1', firstName: 'Pat', lastName: 'Customer',
  phone: '9415551234', email: 'pat@example.com', tier: null,
  monthlyRate: 89, property: {},
};

const ORIGINAL_INNER_WIDTH = window.innerWidth;

beforeEach(() => {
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
  api.getPayments.mockResolvedValue({ payments: [], hasMore: false });
  api.getCards.mockResolvedValue({ cards: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  // innerWidth is [Replaceable] in jsdom — plain assignment shadows it.
  window.innerWidth = ORIGINAL_INNER_WIDTH;
});

describe('reminder settings rows', () => {
  it('keeps accessible switches for legacy appointment alerts after the overflow restructure', async () => {
    render(<ScheduleTab settingsView="reminders" customer={customer} properties={[]} onRequestVisit={() => {}} />);

    const switchNames = [
      'Appointment updates',
      '3-day reminder',
      'Day-before reminder',
      'On the way',
      'Technician arrival',
    ];
    for (const name of switchNames) {
      expect(await screen.findByRole('switch', { name })).toBeInTheDocument();
    }

    const row = document.querySelector('[data-reminder-row]');
    expect(row).toBeTruthy();
    expect(row.style.flexWrap).toBe('wrap');
  });

  it('keeps labelled channel selects on the alerts that offer delivery choice', async () => {
    render(<ScheduleTab settingsView="reminders" customer={customer} properties={[]} onRequestVisit={() => {}} />);
    await screen.findByRole('switch', { name: 'Appointment updates' });

    const channelNames = [
      'Appointment updates',
      '3-day reminder',
      'Day-before reminder',
      'On the way',
      'Technician arrival',
    ];
    for (const name of channelNames) {
      expect(screen.getByRole('combobox', { name: `Delivery method for ${name}` })).toBeInTheDocument();
    }
    expect(screen.getByRole('combobox', { name: 'Delivery method for Weather & property alerts' })).toBeInTheDocument();
  });

  it('uses a single accessible Service reports select at compact widths', async () => {
    window.innerWidth = 360;
    api.getNotificationPrefs.mockResolvedValue({ appPreferencesAvailable: true });
    render(<ScheduleTab settingsView="reminders" customer={customer} properties={[]} onRequestVisit={() => {}} />);

    const channel = await screen.findByRole('combobox', { name: 'Delivery method for Service reports' });
    expect(screen.queryByRole('switch', { name: 'Service reports' })).not.toBeInTheDocument();
    expect(channel.style.fontSize).toBe('16px');
    expect(channel.style.minHeight).toBe('44px');
  });
});

describe('home quick actions on compact widths', () => {
  it('renders all four actions at a 360px viewport', async () => {
    window.innerWidth = 360; // useIsMobile reads innerWidth on mount
    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);

    // Compact chips drop the sub-line, so the accessible name is the bare label.
    const request = await screen.findByRole('button', { name: 'Request' });
    for (const name of ['Text us', 'Billing', 'Refer']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }

    expect(request.parentElement?.style?.gridTemplateColumns).toContain('repeat(2');
  });

  // Owner pick 1A (UI audit 2026-11-02): on phones the shortcuts sat above the
  // next visit and pushed Reschedule under the bottom bar.
  it('puts the next visit before the shortcuts, and the texting shortcut says Text us', async () => {
    window.innerWidth = 360;
    render(<DashboardTab customer={customer} onSwitchTab={() => {}} onOpenPlanService={() => {}} />);

    const request = await screen.findByRole('button', { name: 'Request' });
    const nextVisit = screen.getByText('Next Visit');
    expect(nextVisit.compareDocumentPosition(request) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Message' })).toBeNull();
  });
});

describe('billing reminder channel selects', () => {
  it('keeps 16px type and a 44px hit target so iOS does not zoom', async () => {
    render(<BillingTab customer={customer} />);

    const billing = await screen.findByRole('combobox', { name: 'Delivery method for billing reminders' });
    const payment = screen.getByRole('combobox', { name: 'Delivery method for payment confirmations' });
    for (const el of [billing, payment]) {
      expect(el.style.fontSize).toBe('16px');
      expect(el.style.minHeight).toBe('44px');
    }
  });

  it('stacks payment-confirmation controls when SMS is opted out on a compact width', async () => {
    window.innerWidth = 360;
    api.getNotificationPrefs.mockResolvedValue({ paymentConfirmationSms: false });

    render(<BillingTab customer={customer} />);

    const turnOn = await screen.findByRole('button', { name: 'Turn on' });
    // The opt-out note and its button take their own full-width line under the select.
    expect(turnOn.parentElement).toHaveTextContent('Text receipts are off.');
    expect(turnOn.parentElement.style.flex).toContain('1 0 100%');
  });
});
