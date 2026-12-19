// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AreaCapacityLedgerPanel from './AreaCapacityLedgerPanel';

const SAMPLE_PAYLOAD = {
  generatedAt: '2026-12-19T12:00:00Z',
  days: 7,
  promiseLedger: {
    fromDate: '2026-12-12',
    toDate: '2026-12-19',
    totalQualifiedLeads: 11,
    pendingWithin15m: 1,
    promisedWithin15m: 8,
    promisePct: 80,
    bookedWithin15m: 4,
    quoteSentWithin15m: 2,
    offerSmsWithin15m: 2,
    missedPromise: 2,
    medianMinutes: 4.5,
  },
  areaCapacity: {
    windowStartDate: '2026-12-19',
    windowEndDate: '2026-12-25',
    totalPlannedStops: 84,
    totalBookedStops: 30,
    totalPaidStops: 26,
    totalAssessmentStops: 4,
    totalOpenStops: 54,
    technicians: [
      { id: 't-1', name: 'Tech One', rampExtraMinutes: 0, plannedStops: 48, bookedPaidStops: 20, bookedAssessmentStops: 2, openStops: 26 },
      { id: 't-2', name: 'Tech Two', rampExtraMinutes: 20, plannedStops: 36, bookedPaidStops: 6, bookedAssessmentStops: 2, openStops: 28 },
    ],
    areas: [
      { town: 'Bradenton', bookedPaid: 14, bookedAssessments: 2, paidLeads: 5, assessmentLeads: 1, totalUnbookedLeads: 6, priority: 'fill_paid_first' },
      { town: 'Sarasota', bookedPaid: 12, bookedAssessments: 2, paidLeads: 0, assessmentLeads: 2, totalUnbookedLeads: 2, priority: 'open_for_assessments' },
    ],
  },
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AreaCapacityLedgerPanel', () => {
  it('renders 15-min promise ledger, technician capacity, and prioritized served areas and switches 7d/14d range', async () => {
    const fetchMock = vi.fn(async (url) => ({ ok: true, json: async () => ({
      ...SAMPLE_PAYLOAD, days: String(url).includes('days=14') ? 14 : 7,
    }) }));
    vi.stubGlobal('fetch', fetchMock);

    render(<AreaCapacityLedgerPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.getByTestId('promise-ledger-rate')).toHaveTextContent('80% within 15 min (8/10) · 1 pending · median 4.5m');
    expect(screen.getByTestId('ledger-booked-15m')).toHaveTextContent('4');
    expect(screen.getByTestId('capacity-summary-totals')).toHaveTextContent('54 open stops · 26 paid booked · 4 assessments');
    expect(screen.getByTestId('tech-capacity-grid')).toHaveTextContent('+20m ramp');
    expect(screen.getAllByText('Bradenton').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Fill paid first').length).toBeGreaterThan(0);

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '14 days' }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('days=14'))).toBe(true);
  });
});

it('hides seven-day figures after a failed range change and retries the new range', async () => {
  const fourteen = { ...SAMPLE_PAYLOAD, days: 14, areaCapacity: { ...SAMPLE_PAYLOAD.areaCapacity, totalOpenStops: 88 } };
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => SAMPLE_PAYLOAD })
    .mockResolvedValueOnce({ ok: false })
    .mockResolvedValueOnce({ ok: true, json: async () => fourteen }));
  render(<AreaCapacityLedgerPanel />);
  await screen.findByTestId('capacity-summary-totals');
  fireEvent.click(screen.getByRole('button', { name: '14 days' }));
  await screen.findByRole('alert');
  expect(screen.queryByTestId('capacity-summary-totals')).toBeNull();
  expect(screen.queryByTestId('promise-ledger-rate')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh capacity ledger' }));
  expect(await screen.findByTestId('capacity-summary-totals')).toHaveTextContent('88 open');
  expect(fetch.mock.calls.at(-1)[0]).toContain('days=14');
});
