// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import JobDrawer from './JobDrawer';

vi.mock('./VisualNotesReviewSection', () => ({ default: () => null }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlag: () => false }));

const JOB = {
  id: 'svc-1',
  customer_id: 'c1',
  customer_first_name: 'Pat',
  customer_last_name: 'Sample',
  customer_phone: '9415550100',
  address: '123 Palm Ave, Bradenton, FL 34205',
  status: 'pending',
  service_type: 'Quarterly Pest Control',
  window_start: '09:00:00',
  window_end: '10:00:00',
  notes: null,
  internal_notes: null,
  tech_id: null,
  tech_full_name: null,
};

function mockFetch({ estimate, brief }) {
  global.fetch = vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('/admin/dispatch/jobs/')) return { ok: true, json: async () => JOB };
    if (u.includes('/admin/dispatch/technicians')) return { ok: true, json: async () => ({ technicians: [] }) };
    if (u.includes('/estimate-source')) return { ok: true, json: async () => estimate };
    if (u.includes('/visit-brief')) return { ok: true, json: async () => brief };
    return { ok: true, json: async () => ({}) };
  });
}

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('JobDrawer visit extras', () => {
  it('renders quoted lines, deposit state, access codes, and last-visit products', async () => {
    mockFetch({
      estimate: {
        linked: true,
        estimateSlug: 'EST-2026-0254',
        quotedTotal: 450,
        lines: [{ name: 'Quarterly Pest Control', cadence: 'quarterly', perApplicationPrice: 115 }],
        deposit: { required: false, paid: 100, creditRemaining: 40, payerBilled: false },
        payment: null,
      },
      brief: {
        brief: null,
        facts: {
          access: {
            codes: { neighborhoodGate: null, propertyGate: '4482', garage: null, lockbox: null },
            pets: 'Two dogs in the back yard',
            alerts: [],
          },
          last_visit: { date: '2026-07-14', type: 'Quarterly Pest Control', products: [{ name: 'Talstar P' }, { name: 'Taurus SC' }] },
        },
      },
    });
    render(<JobDrawer jobId="svc-1" onClose={() => {}} />);
    expect(await screen.findByText('Quoted · EST-2026-0254')).toBeInTheDocument();
    expect(screen.getByText(/\$115 \/application/)).toBeInTheDocument();
    // Unit-aware terms, never the blended total as a headline.
    expect(screen.getByText('$115/application')).toBeInTheDocument();
    expect(screen.queryByText(/Total \$450/)).not.toBeInTheDocument();
    expect(screen.getByText(/Deposit paid \$100 · \$40 credit remaining/)).toBeInTheDocument();
    expect(screen.getByText('Property gate:')).toBeInTheDocument();
    expect(screen.getByText('4482')).toBeInTheDocument();
    expect(screen.getByText('Two dogs in the back yard')).toBeInTheDocument();
    expect(screen.getByText(/2026-07-14 · Quarterly Pest Control/)).toBeInTheDocument();
    expect(screen.getByText('Products: Talstar P, Taurus SC')).toBeInTheDocument();
  });

  it('hides every section when the estimate is unlinked and the brief is empty', async () => {
    mockFetch({ estimate: { linked: false }, brief: { brief: null } });
    render(<JobDrawer jobId="svc-1" onClose={() => {}} />);
    // Wait for hydration, then assert absence.
    expect(await screen.findByText('Quarterly Pest Control')).toBeInTheDocument();
    expect(screen.queryByText(/Quoted/)).not.toBeInTheDocument();
    expect(screen.queryByText('Access')).not.toBeInTheDocument();
    expect(screen.queryByText('Last Visit')).not.toBeInTheDocument();
    expect(screen.getByText('9:00–10:00 AM')).toBeInTheDocument();
    const urls = global.fetch.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes('/admin/dispatch/planned-arrivals'))).toBe(false);
  });

  it('names the window the customer was told when the visit now starts at another time', async () => {
    const day = '2026-12-19';
    const told = { level: 'hour', dayOnly: false, date: day, window: '8:00 AM - 10:00 AM' };
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/admin/dispatch/jobs/')) return { ok: true, json: async () => ({ ...JOB, scheduled_date: day }) };
      if (u.includes('/admin/schedule/list?ids=svc-1')) return { ok: true, json: async () => ({ services: [{ id: 'svc-1', told }] }) };
      return { ok: true, json: async () => ({}) };
    });
    render(<JobDrawer jobId="svc-1" onClose={() => {}} />);
    expect(await screen.findByText('9:00–10:00 AM · Told: 8:00 AM - 10:00 AM')).toBeInTheDocument();
  });

  it('shows only the booked window even when planned_arrival_min is present on the job', async () => {
    global.fetch = vi.fn(async (url) => {
      const u = String(url);
      if (u.includes('/admin/dispatch/jobs/')) {
        return {
          ok: true,
          json: async () => ({
            ...JOB,
            window_start: '07:00:00',
            window_end: '10:00:00',
            planned_arrival_min: 7 * 60 + 54,
            tech_id: 'tech-1',
            scheduled_date: '2026-12-19',
          }),
        };
      }
      if (u.includes('/admin/dispatch/technicians')) return { ok: true, json: async () => ({ technicians: [] }) };
      return { ok: true, json: async () => ({}) };
    });
    render(<JobDrawer jobId="svc-1" onClose={() => {}} />);
    expect(await screen.findByText('7:00–10:00 AM')).toBeInTheDocument();
    expect(screen.queryByText(/~7:54 AM/)).not.toBeInTheDocument();
    const urls = global.fetch.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes('/admin/dispatch/planned-arrivals'))).toBe(false);
  });
});
