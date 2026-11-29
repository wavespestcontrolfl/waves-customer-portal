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
  it('shows planned arrival alongside the 2-hour arrival window from planned-arrivals lookup', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/admin/dispatch/planned-arrivals')) {
        return {
          ok: true,
          json: async () => ({
            arrivals: {
              'job-1': { planned_arrival_min: 9 * 60 + 5, planned_minutes: 30 },
              'job-2': { planned_arrival_min: 9 * 60 + 50, planned_minutes: 35 },
            },
          }),
        };
      }
      return {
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
              status: 'confirmed',
            },
            {
              job_id: 'job-2',
              customer_first_name: 'John',
              customer_last_name: 'Smith',
              service_type: 'Quarterly Pest Control Service',
              window_start: '09:00:00',
              window_end: '10:00:00',
              status: 'confirmed',
            },
          ],
        }),
      };
    });

    render(<TechDrawer techId="tech-1" onClose={() => {}} />);

    expect(await screen.findByText('~9:05 AM · 9:00–11:00 AM')).toBeInTheDocument();
    expect(screen.getByText('~9:50 AM · 9:00–11:00 AM')).toBeInTheDocument();
  });

  it('falls back to the 2-hour arrival window if planned-arrivals fails', async () => {
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      const u = String(url);
      if (u.includes('/admin/dispatch/planned-arrivals')) {
        return { ok: false, status: 500, json: async () => ({}) };
      }
      return {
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
              window_start: '09:00:00',
              window_end: '10:00:00',
              status: 'confirmed',
            },
          ],
        }),
      };
    });

    render(<TechDrawer techId="tech-1" onClose={() => {}} />);

    expect(await screen.findByText('9:00–11:00 AM')).toBeInTheDocument();
  });
});
