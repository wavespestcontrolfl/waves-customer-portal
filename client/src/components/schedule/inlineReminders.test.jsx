// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeTechInlineReminders, interleaveWithReminders, selectInlineReminders } from './inlineReminders';
import CalendarRemindersStrip from './CalendarRemindersStrip';
import RouteListDay from './RouteListDay';
import MobileDispatchList from './MobileDispatchList';
import TimeGridDay from './TimeGridDay';
import TechFieldHome from '../../pages/tech/TechFieldHome';

const TECH_1 = { id: 'tech-1', name: 'Alex Field', rostered: true };

const REMINDER_TIMED = {
  id: 'rem-timed',
  kind: 'drive_by',
  title: 'Pick up check - Sample Home',
  notes: 'Envelope by front door',
  reminderDate: '2026-12-09',
  reminderTime: '08:30',
  address: '100 Oak St, Bradenton, FL 34211',
  assignedToId: 'tech-1',
  assignedToName: 'Alex Field',
  createdById: 'tech-1',
  createdByName: 'Alex Field',
  status: 'active',
};

const REMINDER_UNTIMED_DRIVE_BY = {
  ...REMINDER_TIMED,
  id: 'rem-nearby',
  title: 'Drop off trap - Same ZIP',
  reminderTime: null,
  address: '200 Pine Ave, Bradenton, FL 34211',
};

const REMINDER_UNTIMED_NOTE = {
  ...REMINDER_TIMED,
  id: 'rem-note',
  kind: 'reminder',
  title: 'Restock bait stations',
  reminderTime: null,
  address: null,
};

const SERVICES = [
  {
    id: 'svc-1',
    technicianId: 'tech-1',
    customerName: 'Stop One',
    address: '101 Oak St, Bradenton, FL 34211',
    serviceType: 'Quarterly Pest Control Service',
    status: 'confirmed',
    windowStart: '08:00:00',
    windowEnd: '09:00:00',
  },
  {
    id: 'svc-2',
    technicianId: 'tech-1',
    customerName: 'Stop Two',
    address: '405 Maple Rd, Sarasota, FL 34240',
    serviceType: 'Quarterly Pest Control Service',
    status: 'confirmed',
    windowStart: '09:00:00',
    windowEnd: '10:00:00',
  },
];

describe('inlineReminders model', () => {
  afterEach(() => {
    cleanup();
  });

  it('places timed drive-bys between stops and keeps untimed general reminders in the top strip', () => {
    const items = [
      { id: 's1', minutes: 480, address: '101 Oak St, Bradenton, FL 34211' },
      { id: 's2', minutes: 540, address: '405 Maple Rd, Sarasota, FL 34240' },
    ];
    const { inline, inlineIds } = selectInlineReminders(
      [REMINDER_TIMED, REMINDER_UNTIMED_DRIVE_BY, REMINDER_UNTIMED_NOTE],
      {
        date: '2026-12-09',
        items,
        getItemMinutes: (x) => x.minutes,
        getItemAddress: (x) => x.address,
      },
    );
    expect(inlineIds.has('rem-timed')).toBe(true);
    expect(inlineIds.has('rem-nearby')).toBe(true);
    expect(inlineIds.has('rem-note')).toBe(false);

    const interleaved = interleaveWithReminders(items, inline, (x) => x.minutes);
    expect(interleaved.map((e) => (e.type === 'item' ? `${e.item.id}#${e.index + 1}` : e.reminder.id))).toEqual([
      's1#1',
      'rem-nearby',
      'rem-timed',
      's2#2',
    ]);
  });

  it('keeps untimed drive-bys, late >=20:00 items, and hidden-tech items out of TimeGrid inlineIds', () => {
    const late = { ...REMINDER_TIMED, id: 'rem-late', reminderTime: '20:30' };
    const otherTech = { ...REMINDER_TIMED, id: 'rem-other', assignedToId: 'tech-99' };
    const { inlineIds } = selectInlineReminders(
      [REMINDER_TIMED, REMINDER_UNTIMED_DRIVE_BY, late, otherTech],
      {
        date: '2026-12-09',
        requireTime: true,
        visibleTechIds: new Set(['tech-1']),
        maxMinutes: 20 * 60,
      },
    );
    expect([...inlineIds]).toEqual(['rem-timed']);
  });
});

describe('Inline reminder rendering across schedule views', () => {
  afterEach(() => {
    cleanup();
  });

  it('hides inlined active reminders from CalendarRemindersStrip when hideWhenEmpty is set', async () => {
    const request = vi.fn().mockResolvedValue({ reminders: [REMINDER_TIMED] });
    const onRemindersChange = vi.fn();
    const { container } = render(
      <CalendarRemindersStrip
        date="2026-12-09"
        isAdmin
        hideWhenEmpty
        allowCreate={false}
        inlineIds={new Set(['rem-timed'])}
        onRemindersChange={onRemindersChange}
        request={request}
      />,
    );
    await waitFor(() => expect(request).toHaveBeenCalled());
    await waitFor(() => expect(onRemindersChange).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('interleaves timed drive-by inside RouteListDay without shifting stop numbers and fires Done', () => {
    const onStatus = vi.fn();
    render(
      <RouteListDay
        date="2026-12-09"
        services={SERVICES}
        technicians={[TECH_1]}
        reminders={[REMINDER_TIMED]}
        onReminderStatusChange={onStatus}
      />,
    );
    const numbers = screen.getAllByTestId('stop-number').map((el) => el.textContent);
    expect(numbers).toEqual(['1', '2']);
    expect(screen.getByText('Pick up check - Sample Home')).toBeInTheDocument();
    expect(screen.getByText('Drive-by · 30 min')).toBeInTheDocument();
    expect(screen.getByText('100 Oak St, Bradenton, FL 34211')).toBeInTheDocument();
    expect(screen.getByText('Envelope by front door')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open Maps/i })).toBeInTheDocument();
    expect(screen.queryByText('No close-out')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'completed');
    fireEvent.click(screen.getByRole('button', { name: /Dismiss Pick up check - Sample Home/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'dismissed');
  });

  it('renders timed drive-by as an appointment-style card in MobileDispatchList day view and hides occupied open hours', () => {
    const onStatus = vi.fn();
    render(
      <MobileDispatchList
        mode="day"
        date="2099-12-09"
        services={SERVICES}
        technicians={[TECH_1]}
        reminders={[{ ...REMINDER_TIMED, reminderDate: '2099-12-09', reminderTime: '11:00', durationMinutes: 30, plannedArrivalMin: 11 * 60 + 24 }]}
        onReminderStatusChange={onStatus}
        onCreateSlot={() => {}}
      />,
    );
    expect(screen.getByTestId('inline-reminder-row')).toBeInTheDocument();
    expect(screen.getByText('Pick up check - Sample Home')).toBeInTheDocument();
    expect(screen.getByText('Drive-by · 30 min')).toBeInTheDocument();
    expect(screen.getByText('11:00–11:30 AM')).toBeInTheDocument();
    expect(screen.queryByText(/~11:24 AM/)).not.toBeInTheDocument();
    expect(screen.queryByText('11:00 AM–12:00 PM')).not.toBeInTheDocument();
    expect(screen.queryByText('No close-out')).not.toBeInTheDocument();
    expect(screen.queryByText('For Alex Field')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open 100 Oak St/i })).toHaveTextContent('Map');
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'completed');
    fireEvent.click(screen.getByRole('button', { name: /Dismiss Pick up check - Sample Home/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'dismissed');
  });

  it('renders timed drive-by inline in TimeGridDay with duration-scaled height, open-hour blocking, and Dismiss', () => {
    const onStatus = vi.fn();
    render(
      <TimeGridDay
        date="2099-12-09"
        services={SERVICES}
        technicians={[TECH_1]}
        reminders={[{ ...REMINDER_TIMED, reminderDate: '2099-12-09', reminderTime: '11:00', durationMinutes: 60 }]}
        onReminderStatusChange={onStatus}
        onCreateSlot={() => {}}
      />,
    );
    const block = screen.getByTestId('inline-reminder-block');
    expect(block).toBeInTheDocument();
    expect(parseInt(block.style.height, 10)).toBeGreaterThanOrEqual(62);
    expect(screen.queryByText('11 AM–12 PM')).not.toBeInTheDocument();
    expect(screen.getByText('Pick up check - Sample Home')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Mark Pick up check - Sample Home done/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'completed');
    fireEvent.click(screen.getByRole('button', { name: /Dismiss Pick up check - Sample Home/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'dismissed');
  });

  it('renders timed drive-by inline in TechFieldHome Your route list', () => {
    const onStatus = vi.fn();
    const stops = [
      { key: 's1', primary: { id: 'svc-1', customerName: 'Stop One', address: '101 Oak St, Bradenton, FL 34211', windowStart: '08:00', windowEnd: '09:00', status: 'confirmed' }, services: [{ id: 'svc-1', status: 'confirmed' }] },
      { key: 's2', primary: { id: 'svc-2', customerName: 'Stop Two', address: '405 Maple Rd, Sarasota, FL 34240', windowStart: '09:00', windowEnd: '10:00', status: 'confirmed' }, services: [{ id: 'svc-2', status: 'confirmed' }] },
    ];
    render(
      <TechFieldHome
        section="today"
        stops={stops}
        inlineReminders={[{ ...REMINDER_TIMED, sortMinutes: 510, placement: 'time' }]}
        onReminderStatusChange={onStatus}
        nextStop={stops[0]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onOpen={() => {}}
        busy={false}
        tools={[]}
      />,
    );
    expect(screen.getByTestId('tech-inline-reminder')).toBeInTheDocument();
    expect(screen.getByText('Pick up check - Sample Home')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Done/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'completed');
    fireEvent.click(screen.getByRole('button', { name: /Dismiss Pick up check - Sample Home/i }));
    expect(onStatus).toHaveBeenCalledWith('rem-timed', 'dismissed');
  });

  it('orders TechFieldHome inline reminders by plannedArrivalMin and keeps reminders in strip when route cannot render', () => {
    const rem0930 = { ...REMINDER_TIMED, id: 'rem-930', reminderTime: '09:30', title: '930 Drive-by', sortMinutes: 570, placement: 'time' };
    const stops = [
      { key: 's1', primary: { id: 'svc-1', customerName: 'Booked Nine Planned Late', address: '101 Oak St, Bradenton, FL 34211', windowStart: '09:00', windowEnd: '10:00', plannedArrivalMin: 590, status: 'confirmed' }, services: [{ id: 'svc-1', windowStart: '09:00', windowEnd: '10:00', plannedArrivalMin: 590, status: 'confirmed' }] },
    ];
    const { container } = render(
      <TechFieldHome
        section="today"
        stops={stops}
        inlineReminders={[rem0930]}
        nextStop={stops[0]}
        loading={false}
        error={null}
        onRetry={() => {}}
        onOpen={() => {}}
        busy={false}
        tools={[]}
      />,
    );
    const routeText = container.querySelector('.tf-route')?.textContent || '';
    expect(routeText.indexOf('930 Drive-by')).toBeLessThan(routeText.indexOf('Booked Nine Planned Late'));

    const fallback = computeTechInlineReminders({
      active: [REMINDER_TIMED],
      date: '2026-12-09',
      stops: [],
      staff: { id: 'tech-1' },
      error: 'Schedule unavailable',
    });
    expect(fallback.inline).toEqual([]);
    expect(fallback.inlineIds.size).toBe(0);
  });
});

describe('mobile reminder card tech button', () => {
  afterEach(cleanup);

  it('reads just "Tech" when a teammate is assigned and "+ Assign" when not', async () => {
    const { RouteReminderRow } = await import('./InlineReminderCard');
    const props = { mobile: true, canAssign: true, technicians: [TECH_1], onReassign: vi.fn(), onStatusChange: vi.fn() };
    const { rerender } = render(<RouteReminderRow reminder={REMINDER_TIMED} {...props} />);
    expect(screen.getByRole('button', { name: 'Technician: Alex Field' })).toHaveTextContent(/^Tech$/);
    rerender(<RouteReminderRow reminder={{ ...REMINDER_TIMED, assignedToId: null, assignedToName: null }} {...props} />);
    expect(screen.getByRole('button', { name: 'Assign teammate' })).toHaveTextContent(/^\+Assign$/);
  });
});

describe('lead callback schedule blocks rendered inline on calendar views', () => {
  afterEach(cleanup);

  const CALLBACK_BLOCK = {
    id: 'blk-cb-1',
    technicianId: TECH_1.id,
    date: '2099-12-09',
    startTime: '08:00',
    endTime: '08:15',
    blockType: 'reminder',
    source: 'lead_callback',
    sourceId: '55555555-5555-4555-8555-555555555555',
    title: 'Callback: Pat Sample',
    notes: 'Booked lead callback · (941) 555-0100 · Auto-rings at 8:00 AM',
  };
  const MANUAL_BLOCK = {
    id: 'blk-hard-1',
    technicianId: TECH_1.id,
    date: '2099-12-09',
    startTime: '14:00',
    endTime: '14:30',
    blockType: 'blocked',
    source: null,
    title: 'Manual Hard Block',
  };

  it('renders callback reminder block in MobileDispatchList without closing the 8 AM open hour or firing reminder mutations', () => {
    const onStatus = vi.fn();
    const onReassign = vi.fn();
    const onEdit = vi.fn();
    render(
      <MobileDispatchList
        mode="day"
        date="2099-12-09"
        services={[]}
        technicians={[TECH_1]}
        reminders={[]}
        scheduleBlocks={[CALLBACK_BLOCK, MANUAL_BLOCK]}
        onReminderStatusChange={onStatus}
        onReassignReminder={onReassign}
        onEditReminder={onEdit}
        onCreateSlot={() => {}}
      />,
    );
    expect(screen.getByText('Callback: Pat Sample')).toBeInTheDocument();
    expect(screen.getByText('Callback · 15 min · Reminder only')).toBeInTheDocument();
    expect(screen.getByText('8:00–8:15 AM')).toBeInTheDocument();
    expect(screen.queryByText('Manual Hard Block')).not.toBeInTheDocument();
    // 8 AM remains open because the callback block is reminder-only, while 2 PM is closed by the manual hard block.
    expect(screen.getByRole('button', { name: /Book open hour 8:00–9:00 AM/i })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Book open hour 2:00–3:00 PM/i })).not.toBeInTheDocument();
    // Must never render Done, Dismiss, or Tech buttons that hit /api/admin/schedule/reminders/:id.
    expect(screen.queryByRole('button', { name: /Done/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Dismiss/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Technician:/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Callback: Pat Sample'));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({
      id: 'block:blk-cb-1',
      blockId: 'blk-cb-1',
      isScheduleBlockCallback: true,
    }));
    expect(onStatus).not.toHaveBeenCalled();
    expect(onReassign).not.toHaveBeenCalled();
  });

  it('renders callback block side-by-side with an 8 AM visit in TimeGridDay and in RouteListDay without shifting stop numbers', () => {
    const onStatus = vi.fn();
    const onEdit = vi.fn();
    const visit8am = [{
      id: 'svc-8am',
      customerName: 'Morning Customer',
      serviceType: 'Pest Control',
      technicianId: TECH_1.id,
      windowStart: '08:00',
      windowEnd: '09:00',
      estimatedDuration: 60,
      status: 'confirmed',
    }];

    const { unmount } = render(
      <TimeGridDay
        date="2099-12-09"
        services={visit8am}
        technicians={[TECH_1]}
        reminders={[]}
        scheduleBlocks={[CALLBACK_BLOCK]}
        onReminderStatusChange={onStatus}
        onEditReminder={onEdit}
        onCreateSlot={() => {}}
      />,
    );
    const block = screen.getByTestId('inline-reminder-block');
    expect(block).toBeInTheDocument();
    expect(screen.getByText('Callback: Pat Sample')).toBeInTheDocument();
    // Overlapping 8 AM visit splits into 2 lanes (50% width).
    expect(block.style.width).toContain('50%');
    expect(screen.queryByRole('button', { name: /Mark Callback/i })).not.toBeInTheDocument();
    fireEvent.click(block);
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ isScheduleBlockCallback: true }));
    unmount();

    render(
      <RouteListDay
        date="2099-12-09"
        services={visit8am}
        technicians={[TECH_1]}
        reminders={[]}
        scheduleBlocks={[CALLBACK_BLOCK]}
        onReminderStatusChange={onStatus}
        onEditReminder={onEdit}
      />,
    );
    expect(screen.getAllByTestId('stop-number').map((el) => el.textContent)).toEqual(['1']);
    expect(screen.getByText('Callback: Pat Sample')).toBeInTheDocument();
    expect(screen.getByText('Callback · 15 min · Reminder only')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Done/i })).not.toBeInTheDocument();
  });
});
