// @vitest-environment jsdom
// Regression tests for TaxPage ?tab=advisor deep-link (keeping ?tab=filings)
// and AdvisorTab presentation of unverified legacy vs verified data-only reports.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import TaxPage, { AdvisorTab } from './TaxPage.jsx';

let fetchUrls;
let mockResponses;

beforeEach(() => {
  fetchUrls = [];
  mockResponses = {
    '/admin/tax/bank-import/status': { enabled: false },
    '/admin/tax/dashboard': {
      ytdTaxCollected: 250,
      expenses: { total: 1000, count: 4 },
      equipment: { bookValue: 5000, count: 1 },
      nextDeadlines: [],
      pendingAlerts: {},
      latestReport: null,
    },
    '/admin/tax/pnl?period=mtd': { revenue: { total: 0 }, cogs: { total: 0 }, grossProfit: 0, operatingExpenses: { total: 0 }, netIncome: 0 },
    '/admin/billing-recovery/aging': { total_outstanding: 0, invoice_count: 0, aging: { over_90: 0 } },
    '/admin/tax/filings': { filings: [{ id: 'f1', title: 'FL DR-15 Q1', filingType: 'dr15_sales_tax', periodLabel: 'Q1 2099', dueDate: '2099-04-20', status: 'upcoming' }] },
    '/admin/tax/advisor/reports': { reports: [] },
    '/admin/tax/advisor/alerts?status=new': { alerts: [], counts: {} },
  };
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url).replace(/^\/api/, '');
    fetchUrls.push(path);
    return {
      ok: true,
      json: async () => mockResponses[path] || {},
    };
  }));
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('deep-links directly to ?tab=advisor while keeping ?tab=filings working', async () => {
  window.history.pushState(null, '', '/admin/tax?tab=advisor');
  const first = render(<MemoryRouter><TaxPage /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: 'Run AI review' })).toBeInTheDocument();
  expect(fetchUrls).toContain('/admin/tax/advisor/reports');
  expect(fetchUrls).toContain('/admin/tax/advisor/alerts?status=new');
  first.unmount();

  window.history.pushState(null, '', '/admin/tax?tab=filings');
  render(<MemoryRouter><TaxPage /></MemoryRouter>);
  expect(await screen.findByText('FL DR-15 Q1')).toBeInTheDocument();
});

it('flags legacy unverified reports and withholds stale snapshot and shifted alert dates', async () => {
  mockResponses['/admin/tax/advisor/reports'] = {
    reports: [
      {
        id: 'rep-legacy',
        date: '2026-12-13',
        period: 'Week of Dec 13, 2026',
        grade: 'N/A',
        modelUsed: 'claude-old',
        unverified: true,
        unverifiedReason: 'Legacy data-only report generated before verified revenue and ET calendar date fixes.',
        summary: 'Revenue: $0 YTD',
        financialSnapshot: { reportSource: 'verified_records', ytdRevenue: 0 },
        complianceAlerts: [{ alert: 'Shifted alert 4/19/2026', severity: 'high', deadline: '2026-04-20' }],
      },
    ],
  };

  render(<AdvisorTab />);
  await waitFor(() => expect(screen.getAllByText('Unverified')).toHaveLength(1));
  expect(screen.getByText(/unreliable totals and filing dates/i)).toBeInTheDocument();
  expect(screen.queryByText('Year to date')).not.toBeInTheDocument();
  expect(screen.queryByText('Shifted alert 4/19/2026')).not.toBeInTheDocument();
  expect(screen.getByText('12/13/2026')).toBeInTheDocument();
});

it('renders verified data-only snapshot keeping legitimate $0 distinct from unavailable and preserving ET dates', async () => {
  mockResponses['/admin/tax/advisor/reports'] = {
    reports: [
      {
        id: 'rep-verified',
        date: '2026-12-20',
        period: 'Week of Dec 20, 2026',
        grade: 'N/A',
        modelUsed: null,
        unverified: false,
        unverifiedReason: null,
        summary: 'Verified data-only tax report.',
        financialSnapshot: {
          reportSource: 'verified_records',
          windowStart: '2026-01-01',
          windowEnd: '2026-12-20',
          ytdRevenue: 0,
          ytdTaxCollected: null,
          ytdExpenses: 450,
          ytdDeductibleExpenses: 400,
          expenseCount: 3,
        },
        complianceAlerts: [
          { alert: 'Confirm timing', severity: 'medium', deadline: 'before Q4' },
          { alert: 'FL DR-15 due Apr 20, 2026', severity: 'high', deadline: '2026-04-20' },
        ],
        regulationChanges: [],
        savingsOpportunities: [],
        deductionGaps: [],
      },
    ],
  };

  render(<AdvisorTab />);
  await waitFor(() => expect(screen.getAllByText('Portal records')).toHaveLength(1));
  expect(screen.getByText('Year to date')).toBeInTheDocument();
  expect(screen.getByText('$0.00')).toBeInTheDocument();
  expect(screen.getByText('Missing from this report: Sales tax collected')).toBeInTheDocument();
  expect(screen.getByText('$450.00')).toBeInTheDocument();
  expect(screen.getByText('By: before Q4')).toBeInTheDocument();
  expect(screen.getByText('By: 4/20/2026')).toBeInTheDocument();
  expect(screen.getByText('12/20/2026')).toBeInTheDocument();
});

it('calls out provisional revenue when the payment ledger is incomplete', async () => {
  mockResponses['/admin/tax/advisor/reports'] = { reports: [{
    id: 'partial', date: '2026-12-20', period: 'December', grade: 'N/A', summary: 'Waiting on payment records.',
    financialSnapshot: { reportSource: 'verified_records', partial: true, provisional: true, ytdRevenue: 93, ytdTaxCollected: 7 },
  }] };
  render(<AdvisorTab />);
  expect(await screen.findByText('Provisional revenue excluding sales tax')).toBeInTheDocument();
  expect(screen.getByText('Provisional sales tax collected')).toBeInTheDocument();
  expect(screen.getAllByText('Partial report')).toHaveLength(1);
});

it('offers a choice of reports only when there are two or more', async () => {
  const report = (id, period) => ({ id, date: '2026-12-20', period, grade: 'B', summary: `About ${period}.` });
  mockResponses['/admin/tax/advisor/reports'] = { reports: [report('r1', 'Sample week 1')] };
  const one = render(<AdvisorTab />);
  expect(await screen.findByText('About Sample week 1.')).toBeInTheDocument();
  expect(screen.queryByRole('group', { name: 'Report' })).not.toBeInTheDocument();
  one.unmount();

  mockResponses['/admin/tax/advisor/reports'] = { reports: [report('r1', 'Sample week 1'), report('r2', 'Sample week 2')] };
  render(<AdvisorTab />);
  const choice = await screen.findByRole('group', { name: 'Report' });
  fireEvent.click(within(choice).getByRole('button', { name: /Sample week 2/ }));
  expect(screen.getByText('About Sample week 2.')).toBeInTheDocument();
});

it('a new action item has one yellow button, and each button saves the same status as before', async () => {
  mockResponses['/admin/tax/advisor/alerts?status=new'] = {
    alerts: [{ id: 'a1', status: 'new', priority: 'high', type: 'deadline', title: 'Sample action item' }], counts: { new: 1 },
  };
  render(<AdvisorTab />);
  const row = (await screen.findByText('Sample action item')).closest('.money-row');
  const buttons = within(row).getAllByRole('button');
  expect(buttons.filter((b) => b.classList.contains('ui-btn-primary')).map((b) => b.textContent)).toEqual(['Done']);
  for (const [name, status] of [['Mark reviewed', 'reviewed'], ['Done', 'acted_on'], ['Dismiss', 'dismissed']]) {
    fireEvent.click(within(row).getByRole('button', { name }));
    await waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/admin/tax/advisor/alerts/a1',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ status }) })));
    await waitFor(() => expect(within(row).getByRole('button', { name })).toBeEnabled());
  }
});
