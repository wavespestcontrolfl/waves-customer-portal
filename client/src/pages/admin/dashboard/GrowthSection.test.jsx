// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import GrowthSection from './sections/GrowthSection';

beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const data = { kpis: { revenueMTD: 123, activeCustomers: 10, newCustomersThisMonth: 1 }, mrr: 456, revenueChart: { daily: [] } };
const props = {
  funnel: { funnel: {}, rates: {} },
  capAlloc: { channels: [] },
  organicTraffic: { gsc: {}, ga4: {} },
  serviceLines: { lines: [], caveats: [] },
  revenueByCity: { cities: [], total: 0 },
  callsBySource: { sources: [] },
  leadsBySource: { sources: [] },
  channelRoi: { sources: [] },
  leadFunnel: { sources: [] },
  kpis: { sales: { conversion: 50, booked: 1, leads: 2 }, membershipsSold: 3 },
  salesCapture: { captured: 100, missed: 100, captureRate: 50, wonCount: 1, lostCount: 1 },
};
const mount = (extra) => render(<MemoryRouter><GrowthSection {...props} {...extra} /></MemoryRouter>);

it('keeps independent growth panels usable when the main feed fails', () => {
  const retry = vi.fn();
  mount({ data: null, errors: { data: new Error('offline') }, onRetry: retry });
  expect(screen.getByRole('alert')).toHaveTextContent('Growth data could not be loaded');
  for (const label of ['Sales capture', 'Lead → Booked', 'Marketing attribution', 'Estimate funnel', 'By service line']) {
    expect(screen.getByText(label)).toBeInTheDocument();
  }
  expect(screen.queryByText('Revenue this month')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('labels retained growth and channel data as stale without removing it', () => {
  const retry = vi.fn();
  const error = new Error('offline');
  mount({ data, onRetry: retry, errors: { data: error, channelRoi: error, leadFunnel: error },
    channelRoi: { sources: [{ sourceKey: 'paid', source: 'Paid search', customers: 1, jobs: 1, allInSpend: 20, revenue: 100 }] },
    leadFunnel: { sources: [{ sourceKey: 'paid', source: 'Paid search', leads: 3, completed: 1 }], totals: { leads: 3, completed: 1 } },
  });
  expect(screen.getByText('Revenue this month')).toBeInTheDocument();
  expect(screen.getAllByText('Paid search')).toHaveLength(2);
  const alerts = screen.getAllByRole('alert');
  expect(alerts).toHaveLength(3);
  for (const alert of alerts) expect(alert).toHaveTextContent('Showing last loaded data');
  for (const button of screen.getAllByRole('button', { name: 'Try again' })) fireEvent.click(button);
  expect(retry).toHaveBeenCalledTimes(3);
});

it('counts wins and losses when no quote amount gives a capture rate', () => {
  mount({ data, salesCapture: { captured: 0, missed: 0, captureRate: null, wonCount: 1, lostCount: 0 } });
  expect(screen.getByText('1 won · 0 lost')).toBeInTheDocument();
});

it('says a marketing card is unavailable, with a retry, instead of showing an empty one', () => {
  const retry = vi.fn();
  mount({ data, onRetry: retry, attributionError: new Error('offline'), channelRoi: undefined, leadFunnel: undefined });
  for (const label of ['marketing attribution', 'channel ROI', 'lead funnel']) {
    expect(screen.getByText(`Could not load ${label}.`)).toBeInTheDocument();
  }
  expect(screen.queryByText('No attribution data in this window')).not.toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
  expect(retry).toHaveBeenCalledOnce();
});

it('shows recurring plans beside MRR, and a dash rather than $0 when the feed lacks them', () => {
  mount({ data: { ...data, recurringPlans: { customers: 233, monthly: 12482.5 } } });
  expect(screen.getAllByText('MRR').length).toBeGreaterThan(0);
  expect(screen.getByText('Recurring plans')).toBeInTheDocument();
  expect(screen.getByText('$12,483')).toBeInTheDocument();
  expect(screen.getByText('233 members · every billing type')).toBeInTheDocument();
  cleanup();
  mount({ data });
  expect(screen.getByText('Recurring plans')).toBeInTheDocument();
  expect(screen.getByText('every billing type')).toBeInTheDocument();
  expect(screen.queryByText('0 members · every billing type')).not.toBeInTheDocument();
});
