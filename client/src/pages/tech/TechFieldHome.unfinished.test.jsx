// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import TechFieldHome from './TechFieldHome';

const Where = () => { const l = useLocation(); return <output data-testid="where">{l.pathname + l.search}</output>; };

afterEach(() => { cleanup(); });

describe('TechFieldHome — Unfinished prior-day visits strip', () => {
  test('renders one card per prior visit, on site first, each with its own Finish', () => {
    render(
      <MemoryRouter><Where /><TechFieldHome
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
      /></MemoryRouter>,
    );

    expect(screen.getAllByText('Unfinished visit')).toHaveLength(2);
    expect(screen.getByText('Marked on site · 3:00 PM')).toBeTruthy();
    // On site visits sort ahead of en route visits.
    ['svc-onsite', 'svc-enroute'].forEach((id, i) => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Finish' })[i]);
      expect(screen.getByTestId('where').textContent).toBe(
        `/admin/dispatch?tab=schedule&date=2026-12-15&completeService=${id}&completeSheet=1`,
      );
    });
  });
});
