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
  serviceLines: { lines: [], caveats: [] },
  revenueByCity: { cities: [], total: 0 },
  callsBySource: { sources: [] },
  leadsBySource: { sources: [] },
  leadFunnel: { sources: [] },
  leadReports: { lostReasons: { reasons: [] }, quotePaths: { rows: [] }, consultations: { booked: 0 } },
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
  expect(screen.queryByText('Active Customers')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('labels retained growth and channel data as stale without removing it', () => {
  const retry = vi.fn();
  const error = new Error('offline');
  mount({ data, onRetry: retry, errors: { data: error, leadFunnel: error },
    leadFunnel: { sources: [{ sourceKey: 'paid', source: 'Paid search', leads: 3, completed: 1 }], totals: { leads: 3, completed: 1 } },
  });
  expect(screen.getByText('Active Customers')).toBeInTheDocument();
  expect(screen.getByText('Paid search')).toBeInTheDocument();
  const alerts = screen.getAllByRole('alert');
  expect(alerts).toHaveLength(2);
  for (const alert of alerts) expect(alert).toHaveTextContent('Showing last loaded data');
  for (const button of screen.getAllByRole('button', { name: 'Try again' })) fireEvent.click(button);
  expect(retry).toHaveBeenCalledTimes(2);
});

it('counts wins and losses when no quote amount gives a capture rate', () => {
  mount({ data, salesCapture: { captured: 0, missed: 0, captureRate: null, wonCount: 1, lostCount: 0 } });
  expect(screen.getByText('1 won · 0 lost')).toBeInTheDocument();
});

it('says a marketing card is unavailable, with a retry, instead of showing an empty one', () => {
  const retry = vi.fn();
  mount({ data, onRetry: retry, attributionError: new Error('offline'), leadFunnel: undefined });
  for (const label of ['marketing attribution', 'lead funnel']) {
    expect(screen.getByText(`Could not load ${label}.`)).toBeInTheDocument();
  }
  expect(screen.queryByText('No attribution data in this window')).not.toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0]);
  expect(retry).toHaveBeenCalledOnce();
});

it('shows recurring revenue from every plan customer, and a dash rather than $0 without plans', () => {
  mount({ data: { ...data, recurringPlans: { customers: 233, monthly: 12482.5 } } });
  expect(screen.getByText('$12,483')).toBeInTheDocument();
  expect(screen.getByText('233 plan customers')).toBeInTheDocument();
  cleanup();
  mount({ data });
  expect(screen.getByText('Recurring revenue a month')).toBeInTheDocument();
  expect(screen.queryByText(/^0 plan customers$/)).not.toBeInTheDocument();
  expect(screen.queryByText('$0')).not.toBeInTheDocument();
});

it('shows this month\'s revenue once, on the revenue card, and leaves monthly dues to the Retention tab', () => {
  const compare = { deltas: { revenue: -12.5 }, against: { label: 'Last month to date', series: [] }, period: { series: [] } };
  mount({ data, compare });
  expect(screen.getByText('$123 · ↓ 12.5% vs last month to date')).toBeInTheDocument();
  expect(screen.queryByText('Monthly dues')).not.toBeInTheDocument();
  cleanup();
  mount({ data });
  expect(screen.getByText('$123 · vs same days last month')).toBeInTheDocument();
});

it('puts Log cost with the report that counts logged costs', () => {
  mount({ data });
  const page = document.body.textContent;
  const at = (text) => page.indexOf(text);
  expect(at('Log cost')).toBeGreaterThan(at('Marketing attribution'));
  expect(at('Log cost')).toBeLessThan(at('Lead funnel'));
  expect(at('Marketing attribution')).toBeGreaterThan(at('Lead sources'));
});
