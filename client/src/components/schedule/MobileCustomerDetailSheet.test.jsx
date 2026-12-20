// @vitest-environment jsdom
import { describe, expect, it, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';

vi.mock('../admin/CallBridgeLink', () => ({ default: ({ phone }) => <span>{phone}</span> }));
vi.mock('../../lib/adminFetch', () => ({
  adminFetch: vi.fn(async () => ({
    ok: true,
    json: async () => ({
      customer: {
        id: 'c1',
        firstName: 'Test',
        lastName: 'Customer',
        phone: '941-555-0100',
        email: 'test@example.com',
        address: { line1: '100 Main St', city: 'Sarasota', state: 'FL', zip: '34236' },
      },
      services: [],
      payments: [{ id: 'p1', amount: 150, status: 'paid', payment_date: '2026-10-01' }],
      cards: [{ id: 'pm1', card_brand: 'visa', last_four: '4242', is_default: true }],
      scheduled: [{ id: 'v-far', scheduled_date: '2099-01-05', status: 'pending', service_type: 'Far visit' }],
      upcomingScheduled: [{ id: 'v-far', scheduled_date: '2099-01-05', status: 'pending', service_type: 'Far visit' }],
    }),
  })),
}));
import { adminFetch } from '../../lib/adminFetch';
import MobileCustomerDetailSheet from './MobileCustomerDetailSheet';

afterEach(cleanup);

describe('MobileCustomerDetailSheet', () => {
  it('pins the open visit via focusServiceId and renders the upcoming list', async () => {
    render(<MobileCustomerDetailSheet customerId="c1" focusServiceId="v-far" onClose={() => {}} />);
    await waitFor(() => expect(screen.getByText('Far visit')).toBeTruthy());
    expect(adminFetch).toHaveBeenCalledWith('/admin/customers/c1?focusServiceId=v-far');
  });

  it('renders contact info and read-only appointments without office controls or links', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    const manyUpcoming = Array.from({ length: 10 }, (_, i) => ({
      id: `v-${i}`,
      scheduled_date: '2099-01-05',
      status: 'pending',
      service_type: `Upcoming visit ${i}`,
    }));
    adminFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        customer: {
          id: 'c1',
          firstName: 'Test',
          lastName: 'Customer',
          phone: '941-555-0100',
          email: 'test@example.com',
          address: { line1: '100 Main St', city: 'Sarasota', state: 'FL', zip: '34236' },
        },
        services: [],
        payments: [{ id: 'p1', amount: 150, status: 'paid', payment_date: '2026-10-01' }],
        cards: [{ id: 'pm1', card_brand: 'visa', last_four: '4242', is_default: true }],
        scheduled: [{ id: 'v-past', scheduled_date: '2020-01-05', status: 'completed', service_type: 'Past visit' }],
        upcomingScheduled: manyUpcoming,
      }),
    });
    try {
      render(<MobileCustomerDetailSheet customerId="c1" onClose={() => {}} />);
      await waitFor(() => expect(screen.getByText('Upcoming visit 0')).toBeTruthy());
      expect(screen.getByText('941-555-0100')).toBeTruthy();
      expect(screen.getByText('test@example.com')).toBeTruthy();
      expect(screen.getByText('100 Main St, Sarasota, FL, 34236')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Upcoming visit 0/ })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Edit customer' })).toBeNull();
      expect(screen.queryByRole('button', { name: /View full profile/i })).toBeNull();
      expect(screen.queryByRole('button', { name: /View all/i })).toBeNull();
      expect(screen.queryByText('Payment on file')).toBeNull();
      expect(screen.queryByText('Transactions')).toBeNull();

      fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
      expect(screen.getByText('Past visit')).toBeTruthy();
    } finally {
      localStorage.removeItem('waves_admin_user');
    }
  });

  it('omits the param when no visit is in scope', async () => {
    render(<MobileCustomerDetailSheet customerId="c1" onClose={() => {}} />);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/customers/c1'));
  });

  it('shows the server visit count, not one per service record row', async () => {
    // One stop today with two appointments (one with a sibling record) plus a
    // record that never completed: four rows, one visit.
    adminFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        customer: { firstName: 'Test', lastName: 'Customer' },
        services: [
          { id: 'r1', service_date: '2026-10-29', status: 'completed' },
          { id: 'r2', service_date: '2026-10-29', status: 'completed' },
          { id: 'r3', service_date: '2026-10-29', status: 'completed' },
          { id: 'r4', service_date: '2026-10-15', status: 'in_progress' },
        ],
        visitStats: { count: 1, firstDate: '2026-10-29', lastDate: '2026-10-29' },
        payments: [], cards: [], scheduled: [], upcomingScheduled: [],
      }),
    });
    render(<MobileCustomerDetailSheet customerId="c1" onClose={() => {}} />);
    const label = await screen.findByText('Visits');
    expect(label.parentElement.textContent).toContain('1');
    expect(label.parentElement.textContent).not.toContain('4');
  });
});
