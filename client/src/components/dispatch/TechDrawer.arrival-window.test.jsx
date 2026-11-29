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

describe('TechDrawer arrival window display', () => {
  it('shows planned arrival alongside the 2-hour arrival window for each route stop', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue({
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
            customer_first_name: 'Jane',
            customer_last_name: 'Doe',
            service_type: 'Quarterly Pest Control Service',
            window_start: '09:00:00',
            window_end: '10:00:00',
            planned_arrival_min: 9 * 60 + 5,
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
    });

    render(<TechDrawer techId="tech-1" onClose={() => {}} />);

    expect(await screen.findByText('~9:05 AM · 9:00–11:00 AM')).toBeInTheDocument();
    expect(screen.getByText('~9:50 AM · 9:00–11:00 AM')).toBeInTheDocument();
  });
});
