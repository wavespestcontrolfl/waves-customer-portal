// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import TechFieldHome from './TechFieldHome';

afterEach(() => { cleanup(); });

describe('TechFieldHome — Unfinished prior-day visits strip', () => {
  test('renders On site and En route prior visits separately with 1-tap Finish sheet links', () => {
    render(
      <TechFieldHome
        section="today"
        stops={[]}
        loading={false}
        error=""
        unfinishedPriorVisits={[
          {
            id: 'svc-enroute',
            customerName: 'Customer #201',
            serviceType: 'Quarterly Pest',
            status: 'en_route',
            scheduledDate: '2026-12-15',
            windowStart: '11:00',
            addressLine1: 'Property #201',
          },
          {
            id: 'svc-onsite',
            customerName: 'Customer #101',
            serviceType: 'Rodent Inspection Service',
            status: 'on_site',
            scheduledDate: '2026-12-15',
            windowStart: '15:00',
            addressLine1: 'Property #101',
          },
        ]}
      />,
    );

    expect(screen.getByText('Unfinished visits (2)')).toBeTruthy();
    expect(screen.getByText('1 on site · 1 en route')).toBeTruthy();
    const links = screen.getAllByRole('link', { name: 'Finish' });
    expect(links).toHaveLength(2);
    // On site visits sort ahead of en route visits.
    expect(links[0].getAttribute('href')).toBe(
      '/admin/dispatch?tab=schedule&date=2026-12-15&completeService=svc-onsite&completeSheet=1',
    );
    expect(links[1].getAttribute('href')).toBe(
      '/admin/dispatch?tab=schedule&date=2026-12-15&completeService=svc-enroute&completeSheet=1',
    );
  });
});
