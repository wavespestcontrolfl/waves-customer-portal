// @vitest-environment jsdom
/**
 * 14-day same-property nearby-visit heads-up in CreateAppointmentModal
 * (owner ruling 2026-12-01).
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../hooks/useDiscountStacking', () => ({
  useDiscountStackingState: vi.fn(() => ({ enabled: false, known: true, retry: vi.fn() })),
  ensureStackingFresh: vi.fn(async () => ({ enabled: false, known: true })),
}));
import CreateAppointmentModal from './CreateAppointmentModal.jsx';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const json = (body, { ok = true, status = 200 } = {}) => ({ ok, status, json: vi.fn(async () => body) });
const CUSTOMER = { id: 'cust-1', firstName: 'Jane', lastName: 'Homeowner' };
const TECHS = [
  { id: 'tech-adam', name: 'Adam', role: 'admin', employment_status: 'active', field_dispatchable: true },
  { id: 'tech-2', name: 'Tech Two', role: 'technician', employment_status: 'active', field_dispatchable: true },
];
const NEARBY_VISIT = {
  id: 'visit-excl-1',
  date: '2026-12-14',
  daysApart: 4,
  windowStart: '13:00',
  wholeHourStart: '13:00',
  serviceType: 'Rodent Exclusion',
  status: 'confirmed',
  technicianId: 'tech-adam',
  technicianName: 'Adam',
  estimatedDurationMinutes: 120,
};

function installFetch({ nearby = () => json({ windowDays: 14, count: 1, visits: [NEARBY_VISIT] }) } = {}) {
  const fetcher = vi.fn((input) => {
    const url = String(input);
    if (url.includes('/admin/schedule/nearby-property-visits?')) {
      return Promise.resolve(nearby(new URL(url, 'http://test').searchParams));
    }
    if (url.includes('/admin/schedule/cancel-call-notice?')) return Promise.resolve(json({ call: null }));
    if (url.includes('/admin/triage?')) return Promise.resolve(json({ items: [] }));
    if (url.includes('/properties?context=appointment_address')) return Promise.resolve(json({ properties: [] }));
    if (url.includes('/schedule-estimates')) return Promise.resolve(json({ estimates: [] }));
    if (url.endsWith('/admin/technicians')) return Promise.resolve(json({ technicians: TECHS }));
    if (url.endsWith('/admin/discounts')) return Promise.resolve(json([]));
    if (url.endsWith('/annual-prepay-availability')) return Promise.resolve(json({ enabled: false }));
    if (url.endsWith('/card-request-availability')) return Promise.resolve(json({ enabled: false }));
    if (url.endsWith('/admin/dispatch/slot-check')) return Promise.resolve(json({ ok: true, results: [{ conflicts: [] }] }));
    if (url.includes('/admin/schedule/find-time')) return Promise.resolve(json({ gated: true }));
    throw new Error(`Unhandled fetch in test: ${url}`);
  });
  vi.stubGlobal('fetch', fetcher);
  return fetcher;
}

describe('CreateAppointmentModal 14-day nearby-visit heads-up', () => {
  it('shows nearby visit at the same property and lets staff pair at the exact arrival start hour in one tap', async () => {
    installFetch();
    render(
      <CreateAppointmentModal
        defaultCustomer={CUSTOMER}
        defaultDate="2026-12-10"
        defaultWindowStart="09:00"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onChange={vi.fn()}
      />,
    );

    const notice = await screen.findByTestId('nearby-property-visits-notice');
    expect(notice.textContent).toContain('Already visiting this property within 14 days');
    expect(notice.textContent).toContain('Rodent Exclusion');
    expect(notice.textContent).toContain('Adam');

    const pairBtn = screen.getByRole('button', { name: /Pair at same arrival hour/i });
    fireEvent.click(pairBtn);

    await waitFor(() => {
      expect(screen.getByLabelText(/^Date$/i).value).toBe('2026-12-14');
      expect(screen.getByLabelText(/^Time$/i).value).toBe('13:00');
    });

    await waitFor(() => {
      expect(screen.getByTestId('nearby-property-visits-notice').textContent).toContain('Paired at same arrival hour');
    });
  });

  it('stays hidden when there are no nearby visits at the property', async () => {
    const fetcher = installFetch({ nearby: () => json({ windowDays: 14, count: 0, visits: [] }) });
    render(
      <CreateAppointmentModal
        defaultCustomer={CUSTOMER}
        defaultDate="2026-12-10"
        defaultWindowStart="09:00"
        onClose={vi.fn()}
        onCreated={vi.fn()}
        onChange={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(fetcher.mock.calls.some(([u]) => String(u).includes('/admin/schedule/nearby-property-visits?'))).toBe(true);
    });
    expect(screen.queryByTestId('nearby-property-visits-notice')).toBeNull();
  });
});
