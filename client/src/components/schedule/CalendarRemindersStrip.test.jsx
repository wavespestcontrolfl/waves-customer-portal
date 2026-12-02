// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CalendarRemindersStrip from './CalendarRemindersStrip';

afterEach(cleanup);

describe('CalendarRemindersStrip', () => {
  it('renders pending approval actions for admins and opens Maps link on drive-bys', async () => {
    const request = vi.fn(async (path) => {
      if (path.startsWith('/admin/schedule/reminders?')) {
        return {
          reminders: [
            {
              id: 'r1',
              kind: 'drive_by',
              title: 'Check oak tree perimeter',
              reminderDate: '2026-12-03',
              reminderTime: '14:30',
              address: '123 Palm Ave, Sarasota, FL',
              assignedToId: 't2',
              assignedToName: 'Sam Field',
              createdById: 't1',
              createdByName: 'Dylan Tech',
              status: 'pending_approval',
            },
          ],
        };
      }
      return { reminder: { id: 'r1', status: 'active' } };
    });

    render(
      <CalendarRemindersStrip
        date="2026-12-03"
        isAdmin
        currentUserId="admin-1"
        request={request}
      />
    );

    expect(await screen.findByText('Check oak tree perimeter')).toBeTruthy();
    expect(screen.getByText('2:30 PM')).toBeTruthy();
    const mapLink = screen.getByRole('link', { name: /Open Maps/i });
    expect(mapLink.getAttribute('href')).toContain('123%20Palm%20Ave');

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        '/admin/schedule/reminders/r1/approve',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ decision: 'approve' }) })
      );
    });
  });

  it('warns technicians before submitting a reminder assigned to a teammate', async () => {
    const request = vi.fn(async (path, opts) => {
      if (path.startsWith('/admin/schedule/reminders?')) return { reminders: [] };
      if (path === '/admin/schedule/reminders/teammates') {
        return {
          teammates: [
            { id: 't1', name: 'Dylan', role: 'technician' },
            { id: 't2', name: 'Sam', role: 'technician' },
          ],
        };
      }
      if (path === '/admin/schedule/reminders' && opts?.method === 'POST') {
        return { reminder: { id: 'r2', status: 'pending_approval' } };
      }
      return {};
    });

    render(
      <CalendarRemindersStrip
        date="2026-12-03"
        isAdmin={false}
        currentUserId="t1"
        request={request}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /Add Reminder/i }));
    const select = await screen.findByLabelText(/For teammate/i);

    fireEvent.change(select, { target: { value: 't2' } });
    expect(screen.getByRole('note').textContent).toContain('office bell for approval first');

    fireEvent.change(screen.getByLabelText(/What is the reminder/i), {
      target: { value: 'Drop off ant bait' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Send for Approval/i }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        '/admin/schedule/reminders',
        expect.objectContaining({ method: 'POST' })
      );
    });
  });

  it('lets a tech mark an active reminder Done', async () => {
    const request = vi.fn(async (path) => {
      if (path.startsWith('/admin/schedule/reminders?')) {
        return {
          reminders: [
            {
              id: 'r3',
              kind: 'reminder',
              title: 'Pick up granule bags',
              reminderDate: '2026-12-03',
              assignedToId: 't1',
              assignedToName: 'Dylan',
              createdById: 't1',
              createdByName: 'Dylan',
              status: 'active',
            },
          ],
        };
      }
      return { reminder: { id: 'r3', status: 'completed' } };
    });

    render(
      <CalendarRemindersStrip
        date="2026-12-03"
        isAdmin={false}
        currentUserId="t1"
        request={request}
      />
    );

    expect(await screen.findByText('Pick up granule bags')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        '/admin/schedule/reminders/r3',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ status: 'completed' }) })
      );
    });
  });
});
