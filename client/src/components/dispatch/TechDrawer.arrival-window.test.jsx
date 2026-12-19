// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TechDrawer from './TechDrawer';

vi.mock('./TechOutSection', () => ({ default: () => null }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TechDrawer booked window display', () => {
  it('shows only the booked window for route stops and never fetches planned-arrivals', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        id: 'tech-1',
        name: 'Adam',
        role: 'admin',
        active: true,
        status: 'en_route',
        today: { scheduled_date: '2026-12-05', completed: 0, total: 2, late_count: 0 },
        route: [
          {
            job_id: 'job-1',
            customer_first_name: 'Sherry',
            customer_last_name: 'Anderson',
            service_type: 'Bora-Care Wood Treatment Service',
            window_start: '07:00:00',
            window_end: '10:00:00',
            planned_arrival_min: 7 * 60 + 54,
            status: 'confirmed',
          },
          {
            job_id: 'job-2',
            customer_first_name: 'John',
            customer_last_name: 'Smith',
            service_type: 'Quarterly Pest Control Service',
            window_start: '09:00:00',
            window_end: '10:00:00',
            planned_arrival_min: 9 * 60 + 50,
            status: 'confirmed',
          },
        ],
      }),
    }));

    render(<TechDrawer techId="tech-1" onClose={() => {}} />);

    expect(await screen.findByText('7:00–10:00 AM')).toBeInTheDocument();
    expect(screen.getByText('9:00–10:00 AM')).toBeInTheDocument();
    expect(screen.queryByText(/~7:54 AM/)).not.toBeInTheDocument();
    expect(screen.queryByText(/~9:50 AM/)).not.toBeInTheDocument();
    const urls = fetchSpy.mock.calls.map(([u]) => String(u));
    expect(urls.some((u) => u.includes('/admin/dispatch/planned-arrivals'))).toBe(false);
  });

  it('shows Anytime when a route stop has no booked window', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async () => ({
      ok: true,
      json: async () => ({
        id: 'tech-1',
        name: 'Adam',
        role: 'admin',
        active: true,
        status: 'en_route',
        today: { scheduled_date: '2026-12-05', completed: 0, total: 1, late_count: 0 },
        route: [
          {
            job_id: 'job-1',
            customer_first_name: 'Jane',
            customer_last_name: 'Doe',
            service_type: 'Quarterly Pest Control Service',
            window_start: null,
            window_end: null,
            status: 'confirmed',
          },
        ],
      }),
    }));

    render(<TechDrawer techId="tech-1" onClose={() => {}} />);

    expect(await screen.findByText('Anytime')).toBeInTheDocument();
  });
});
