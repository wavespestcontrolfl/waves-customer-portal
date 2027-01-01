// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import CalendarRemindersStrip, { EditReminderModal, ReminderModal, ReminderModalPanel, useReminders } from './CalendarRemindersStrip';

// The page reads the reminders and hands them to the strip.
const Strip = ({ refreshKey, ...props }) => <CalendarRemindersStrip {...props} read={useReminders({ date: props.date, request: props.request, refreshKey })} />;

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
      <Strip
        date="2026-12-03"
        isAdmin
        currentUserId="admin-1"
        request={request}
      />
    );

    expect(await screen.findByText('Check oak tree perimeter')).toBeTruthy();
    expect(screen.getByText('2:30 PM')).toBeTruthy();
    expect(screen.getByText('Needs approval')).toBeTruthy();
    expect(screen.queryByText(/30 minutes each|1 pending|1 active/)).toBeNull();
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
      <Strip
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
      <Strip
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

  it('refreshes mounted reminders on refreshKey bump or resume without dropping items on background error', async () => {
    let calls = 0;
    const request = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return {
          reminders: [
            {
              id: 'r1',
              kind: 'reminder',
              title: 'Morning check',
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
      if (calls === 2) {
        throw new Error('temporary network blip');
      }
      return {
        reminders: [
          {
            id: 'r1',
            kind: 'reminder',
            title: 'Morning check',
            reminderDate: '2026-12-03',
            assignedToId: 't1',
            assignedToName: 'Dylan',
            createdById: 't1',
            createdByName: 'Dylan',
            status: 'active',
          },
          {
            id: 'r4',
            kind: 'drive_by',
            title: 'Approved afternoon drive-by',
            reminderDate: '2026-12-03',
            assignedToId: 't1',
            assignedToName: 'Dylan',
            createdById: 'admin-1',
            createdByName: 'Chris',
            status: 'active',
          },
        ],
      };
    });

    const { rerender } = render(
      <Strip
        date="2026-12-03"
        role="technician"
        staff={{ id: 't1' }}
        refreshKey={0}
        request={request}
      />
    );

    expect(await screen.findByText('Morning check')).toBeTruthy();

    rerender(
      <Strip
        date="2026-12-03"
        role="technician"
        staff={{ id: 't1' }}
        refreshKey={1}
        request={request}
      />
    );

    await waitFor(() => expect(calls).toBe(2));
    expect(screen.getByText('Morning check')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Could not load reminders.');

    fireEvent(window, new Event('focus'));
    expect(await screen.findByText('Approved afternoon drive-by')).toBeTruthy();
  });

  it('refreshes the newly selected date if date changes while a save is in flight', async () => {
    let resolveCreate;
    const request = vi.fn((path, opts) => {
      if (path === '/admin/schedule/reminders' && opts?.method === 'POST') {
        return new Promise((resolve) => {
          resolveCreate = resolve;
        });
      }
      if (path === '/admin/schedule/reminders/teammates') {
        return Promise.resolve({ teammates: [{ id: 't1', name: 'Dylan', role: 'technician' }] });
      }
      if (path.includes('date=2026-12-03')) {
        return Promise.resolve({
          reminders: [
            {
              id: 'day1',
              kind: 'reminder',
              title: 'Day 1 reminder',
              reminderDate: '2026-12-03',
              assignedToId: 't1',
              assignedToName: 'Dylan',
              createdById: 't1',
              createdByName: 'Dylan',
              status: 'active',
            },
          ],
        });
      }
      return Promise.resolve({
        reminders: [
          {
            id: 'day2',
            kind: 'reminder',
            title: 'Day 2 reminder',
            reminderDate: '2026-12-04',
            assignedToId: 't1',
            assignedToName: 'Dylan',
            createdById: 't1',
            createdByName: 'Dylan',
            status: 'active',
          },
        ],
      });
    });

    const { rerender } = render(
      <Strip date="2026-12-03" role="technician" staff={{ id: 't1' }} request={request} />
    );

    expect(await screen.findByText('Day 1 reminder')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add Reminder/i }));
    fireEvent.change(await screen.findByLabelText(/What is the reminder/i), { target: { value: 'New item' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Reminder/i }));

    rerender(
      <Strip date="2026-12-04" role="technician" staff={{ id: 't1' }} request={request} />
    );
    expect(await screen.findByText('Day 2 reminder')).toBeTruthy();

    resolveCreate({ reminder: { id: 'new-1', status: 'active' } });
    await waitFor(() => {
      const dec4Reads = request.mock.calls.filter(([p]) => p === '/admin/schedule/reminders?date=2026-12-04');
      expect(dec4Reads.length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.queryByText('Day 1 reminder')).toBeNull();
    expect(screen.getByText('Day 2 reminder')).toBeTruthy();
  });

  it('keeps Retry working over last reminders that are locked', () => {
    const reread = vi.fn();
    const reminders = [{ id: 'r1', title: 'Drop off key', status: 'active', reminderDate: '2026-12-28' }];
    render(<CalendarRemindersStrip date="2026-12-28" isAdmin request={vi.fn()} allowCreate={false} hideWhenEmpty
      read={{ reminders, known: false, held: true, loadError: 'Could not load reminders.', reread }} />);
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(retry.closest('[data-held]')).toBeNull();
    expect(screen.getByText('Drop off key').closest('fieldset').disabled).toBe(true);
    fireEvent.click(retry);
    expect(reread).toHaveBeenCalledOnce();
  });

  it('hides the strip when hideWhenEmpty is true and there are no reminders', async () => {
    const request = vi.fn(async () => ({ reminders: [] }));

    const { container } = render(
      <Strip
        date="2026-12-04"
        isAdmin
        currentUserId="admin-1"
        allowCreate={false}
        hideWhenEmpty
        request={request}
      />
    );

    await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    expect(container.firstChild).toBeNull();
  });

  it('shows active reminders without Add Reminder button when allowCreate is false', async () => {
    const request = vi.fn(async () => ({
      reminders: [
        {
          id: 'r4',
          kind: 'reminder',
          title: 'Pick up ant gel',
          reminderDate: '2026-12-04',
          assignedToId: 'admin-1',
          assignedToName: 'Adam',
          createdById: 'admin-1',
          createdByName: 'Adam',
          status: 'active',
        },
      ],
    }));

    const onEdit = vi.fn();
    render(
      <Strip
        date="2026-12-04"
        isAdmin
        currentUserId="admin-1"
        allowCreate={false}
        hideWhenEmpty
        onEdit={onEdit}
        request={request}
      />
    );

    expect(await screen.findByText('Pick up ant gel')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add Reminder/i })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Edit Pick up ant gel/i }));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'r4', title: 'Pick up ant gel' }));
  });

  it('ReminderModalPanel pre-fills time and teammate and posts a reminder', async () => {
    const onCreated = vi.fn();
    const request = vi.fn(async (path, opts) => {
      if (path === '/admin/schedule/reminders/teammates') {
        return {
          teammates: [
            { id: 't1', name: 'Adam', role: 'admin' },
            { id: 't2', name: 'Sam', role: 'technician' },
          ],
        };
      }
      if (path === '/admin/schedule/reminders' && opts?.method === 'POST') {
        return { reminder: { id: 'r5', status: 'active' } };
      }
      return {};
    });

    render(
      <ReminderModalPanel
        date="2026-12-04"
        defaultTime="08:00:00"
        defaultAssignedToId="t2"
        isAdmin
        currentUserId="t1"
        request={request}
        onCreated={onCreated}
        onCancel={vi.fn()}
      />
    );

    const teammateSelect = await screen.findByLabelText(/For teammate/i);
    expect(teammateSelect.value).toBe('t2');
    expect(screen.getByLabelText("Time").value).toBe('08:00');

    const reminder = screen.getByRole('button', { name: 'Reminder', pressed: true });
    const driveBy = screen.getByRole('button', { name: 'Drive-by', pressed: false });
    fireEvent.click(driveBy);
    expect(driveBy.getAttribute('aria-pressed')).toBe('true');
    expect(reminder.getAttribute('aria-pressed')).toBe('false');
    fireEvent.change(screen.getByLabelText(/What is the reminder/i), {
      target: { value: 'Check Lakewood Ranch lawn' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save Reminder/i }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        '/admin/schedule/reminders',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            kind: 'drive_by',
            title: 'Check Lakewood Ranch lawn',
            reminderDate: '2026-12-04',
            reminderTime: '08:00',
            durationMinutes: 30,
            address: null,
            notes: null,
            assignedToId: 't2',
          }),
        })
      );
    });
    expect(onCreated).toHaveBeenCalledWith({ id: 'r5', status: 'active' });
  });

  it('Add reminder closes with its X, and its boxes carry a label and no gray hint', () => {
    window.scrollTo = vi.fn();
    const onClose = vi.fn();
    const request = vi.fn(async () => ({ teammates: [] }));
    render(<ReminderModal reminder="new" date="2026-12-15" currentUserId="t1" request={request} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Drive-by' }));
    for (const label of ['What is the reminder?', 'Time', 'Address', 'Notes']) {
      expect(screen.getByLabelText(label).getAttribute('placeholder')).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.every(([, options]) => options?.method !== 'POST')).toBe(true);
  });

  it('EditReminderModal updates duration/title via PATCH, supports Dismiss, and hides teammate reassign for techs', async () => {
    window.scrollTo = vi.fn();
    const onSaved = vi.fn();
    const onClose = vi.fn();
    const request = vi.fn(async () => ({ reminder: { id: 'r9', durationMinutes: 45 } }));
    const reminder = {
      id: 'r9',
      kind: 'drive_by',
      title: 'Manatee Tax Collector',
      reminderDate: '2026-12-15',
      reminderTime: '11:00',
      durationMinutes: 30,
      address: '904 301 Blvd W, Bradenton, FL 34205',
      notes: 'Bring registration',
      assignedToId: 't1',
      status: 'active',
    };

    const { rerender } = render(
      <EditReminderModal
        reminder={reminder}
        isAdmin={false}
        currentUserId="t1"
        technicians={[{ id: 't1', name: 'Adam' }, { id: 't2', name: 'Sam' }]}
        request={request}
        onSaved={onSaved}
        onClose={onClose}
      />,
    );

    expect(screen.queryByLabelText(/For teammate/i)).toBeNull();
    fireEvent.change(screen.getByLabelText(/Duration/i), { target: { value: '45' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        '/admin/schedule/reminders/r9',
        expect.objectContaining({
          method: 'PATCH',
          body: JSON.stringify({
            kind: 'drive_by',
            title: 'Manatee Tax Collector',
            reminderDate: '2026-12-15',
            reminderTime: '11:00',
            durationMinutes: 45,
            address: '904 301 Blvd W, Bradenton, FL 34205',
            notes: 'Bring registration',
          }),
        }),
      );
    });
    expect(onSaved).toHaveBeenCalled();

    rerender(
      <EditReminderModal
        reminder={reminder}
        isAdmin
        currentUserId="t1"
        technicians={[{ id: 't1', name: 'Adam' }, { id: 't2', name: 'Sam' }]}
        request={request}
        onSaved={onSaved}
        onClose={onClose}
      />,
    );
    expect(screen.getByLabelText(/For teammate/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Dismiss/i }));
    await waitFor(() => {
      expect(request).toHaveBeenCalledWith(
        '/admin/schedule/reminders/r9',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ status: 'dismissed' }) }),
      );
    });
  });

  it('EditReminderModal sits on the page body above the phone bars and closes on Escape', () => {
    window.scrollTo = vi.fn();
    const onClose = vi.fn();
    const reminder = { id: 'r9', kind: 'drive_by', title: 'Manatee Tax Collector', reminderDate: '2026-12-15', reminderTime: '11:00', durationMinutes: 30, assignedToId: 't1', status: 'active' };
    const { container } = render(
      <EditReminderModal reminder={reminder} isAdmin={false} currentUserId="t1" technicians={[{ id: 't1', name: 'Adam' }]} request={vi.fn()} onSaved={vi.fn()} onClose={onClose} />,
    );

    const dialog = screen.getByRole('dialog', { name: 'Edit reminder' });
    expect(dialog.parentElement).toBe(document.body);
    expect(container.contains(dialog)).toBe(false);
    expect(dialog.style.zIndex).toBe('120');

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
