// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import GrowthSection from './sections/GrowthSection';

beforeEach(() => vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const data = { kpis: { revenueMTD: 123, activeCustomers: 10, googleReviewRating: 4.9, googleReviewCount: 40, newCustomersThisMonth: 1 }, mrr: 456, revenueChart: { daily: [] } };
const props = {
  capAlloc: { channels: [] },
  serviceLines: { lines: [], caveats: [] },
  revenueByCity: { cities: [], total: 0 },
  callsBySource: { sources: [] },
  leadsBySource: { sources: [] },
  leadFunnel: { sources: [] },
  leadReports: { callsThisMonth: { start: '2026-12-01', total: 0, sources: [] }, callPipeline: { processing: 0 } },
  kpis: { sales: { conversion: 50, booked: 1, leads: 2, inboundCalls: 4, callToBooking: 25 }, membershipsSold: 3 },
};
const mount = (extra) => render(<MemoryRouter><GrowthSection {...props} {...extra} /></MemoryRouter>);

it('keeps independent growth panels usable when the main feed fails', () => {
  const retry = vi.fn();
  mount({ data: null, errors: { data: new Error('offline') }, onRetry: retry });
  expect(screen.getByRole('alert')).toHaveTextContent('Growth data could not be loaded');
  for (const label of ['50% of leads booked', 'Marketing attribution']) {
    expect(screen.getByText(label)).toBeInTheDocument();
  }
  expect(screen.queryByText('Active customers')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('labels retained growth and channel data as stale without removing it', () => {
  const retry = vi.fn();
  const error = new Error('offline');
  mount({ data, onRetry: retry, errors: { data: error, leadFunnel: error },
    leadFunnel: { sources: [{ sourceKey: 'paid', source: 'Paid search', leads: 3, completed: 1 }], totals: { leads: 3, completed: 1 } },
  });
  expect(screen.getByText('Active customers')).toBeInTheDocument();
  expect(screen.getByText('Paid search')).toBeInTheDocument();
  const alerts = screen.getAllByRole('alert');
  expect(alerts).toHaveLength(2);
  for (const alert of alerts) expect(alert).toHaveTextContent('Showing last loaded data');
  for (const button of screen.getAllByRole('button', { name: 'Retry' })) fireEvent.click(button);
  expect(retry).toHaveBeenCalledTimes(2);
});

it('leaves speed to lead and estimate results to Quotes', () => {
  mount({ data });
  for (const label of ['Response Speed', 'Sales capture', 'Estimate funnel']) expect(screen.queryByText(label)).not.toBeInTheDocument();
});

it('says a marketing card is unavailable, with a retry, instead of showing an empty one', () => {
  const retry = vi.fn();
  mount({ data, onRetry: retry, attributionError: new Error('offline'), leadFunnel: undefined });
  for (const label of ['marketing attribution', 'lead funnel']) {
    expect(screen.getByText(`Could not load ${label}.`)).toBeInTheDocument();
  }
  expect(screen.queryByText('No attribution data in this window')).not.toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: 'Retry' })[0]);
  expect(retry).toHaveBeenCalledOnce();
});

it('leaves out a report that was read and has nothing in it, and keeps one that could not be read', () => {
  mount({ data });
  for (const label of ['Revenue by city', 'By service line', 'Lead sources', 'Lead funnel', 'Call processing']) expect(screen.queryByText(label)).not.toBeInTheDocument();
  cleanup();
  mount({ data, revenueByCity: null, capAlloc: null, serviceLines: { lines: [], caveats: ['Close rate could not be loaded'] } });
  expect(screen.getByText('Could not load revenue by city.')).toBeInTheDocument();
  expect(screen.getByText('Could not load lead sources.')).toBeInTheDocument();
  expect(screen.getByText('Close rate could not be loaded')).toBeInTheDocument();
});

it('says once that some numbers could not be read, under no tile, and nothing while all are in', () => {
  const retry = vi.fn();
  mount({ data });
  expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
  cleanup();
  mount({ data, onRetry: retry, kpis: { ...props.kpis, sales: { error: 'x', booked: 0, leads: 0, inboundCalls: null }, membershipsSold: null } });
  expect(screen.getByRole('alert')).toHaveTextContent('Some growth numbers could not be loaded.');
  for (const label of ['Leads booked', 'Calls booked', 'Memberships sold']) expect(screen.getByText(label).closest('figure, .money-stat')).toHaveTextContent(new RegExp(`^${label}—$`));
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

it('leaves recurring revenue to the scorecard', () => {
  mount({ data: { ...data, recurringPlans: { customers: 233, monthly: 12482.5 } } });
  expect(screen.queryByText('Recurring revenue a month')).not.toBeInTheDocument();
});

it('shows this month\'s revenue once, on the revenue card, and leaves monthly dues to the Retention tab', () => {
  const compare = { deltas: { revenue: -12.5 }, against: { label: 'Last month to date', series: [] }, period: { series: [] } };
  mount({ data, compare });
  expect(screen.getByText('Revenue is down 12.5% on last month to date')).toBeInTheDocument();
  expect(screen.queryByText('Monthly dues')).not.toBeInTheDocument();
  cleanup();
  mount({ data });
  expect(screen.getByText('Revenue is $123 so far this month').closest('figure')).toHaveTextContent(/so far this month\w+ \d{4}/);
});

it('puts Log cost with the report that counts logged costs', () => {
  mount({ data, capAlloc: null, leadFunnel: null });
  const page = document.body.textContent;
  const at = (text) => page.indexOf(text);
  expect(at('Log cost')).toBeGreaterThan(at('Marketing attribution'));
  expect(at('Log cost')).toBeLessThan(at('Lead funnel'));
  expect(at('Marketing attribution')).toBeGreaterThan(at('Lead sources'));
});

it('splits this month\'s calls into new leads and everyone else, and flags stuck or failed recordings', () => {
  mount({ data, leadReports: { ...props.leadReports,
    callsThisMonth: { start: '2026-12-01', total: 9, sources: [
      { kind: 'unknown', label: 'Source unknown', detail: 'Main line', segment: 'new_lead', count: 2 },
      { kind: 'google_ads', label: 'Google Ads', detail: 'Pest', segment: 'new_lead', count: 3 },
      { kind: 'unknown', caller_type: 'existing_customer', label: 'Existing customer', detail: '', segment: 'other', count: 4 },
    ] },
    callPipeline: { processing: 1, stalledClaims: 0, failed: 2, retrying: 1, reviewOpen: 3, parkedRecordings: 0, oldestUnfinishedMinutes: 12, p50PassMs7d: 41000 },
  } });
  expect(screen.getByRole('heading', { name: /New-lead calls in December ?5/ })).toBeInTheDocument();
  expect(screen.getByRole('heading', { name: /All other calls in December ?4/ })).toBeInTheDocument();
  expect(screen.getByText('2 (1 retrying)')).toHaveClass('text-warn-fg');
  expect(screen.getByText('41 sec')).toBeInTheDocument();
});

it('says the call numbers could not load instead of showing zeros', () => {
  mount({ data, leadReports: {} });
  for (const label of ["this month's calls", 'call recordings']) {
    expect(screen.getByText(`Could not load ${label}.`)).toBeInTheDocument();
  }
});

it('leaves the lead reports to Quotes', () => {
  mount({ data });
  for (const title of ['Why leads were lost', 'Quote request vs quote wizard', 'Consultations']) expect(screen.queryByText(title)).toBeNull();
});
