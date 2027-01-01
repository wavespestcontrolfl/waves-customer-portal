// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
vi.mock('./ScheduleSaveNotice', () => ({ showScheduleSaveNotice: vi.fn() }));
import TimeGridDay from './TimeGridDay';

let mockActive = null;
const dnd = vi.hoisted(() => ({ props: null, drops: [] }));
const modal = vi.hoisted(() => ({ props: null }));
vi.mock('./RescheduleConfirmModal', () => ({
  default: (props) => {
    modal.props = props;
    return props.open ? <div>Move confirmation</div> : null;
  },
}));
vi.mock('@dnd-kit/core', () => ({
  DndContext: (props) => { dnd.props = props; return <div>{props.children}</div>; },
  useDndContext: () => ({ active: mockActive }),
  PointerSensor: function PointerSensor() {},
  useSensor: () => ({}),
  useSensors: () => [],
  useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef: vi.fn(), transform: null, isDragging: false }),
  useDroppable: (props) => { dnd.drops.push(props); return { setNodeRef: vi.fn(), isOver: false }; },
  pointerWithin: vi.fn(),
}));

const SERVICES = [
  {
    id: 'svc-1', customerName: 'First Customer', status: 'confirmed',
    windowStart: '08:00', windowEnd: '09:00', windowDisplay: '8–9 AM',
    technicianId: 'tech-1', technicianName: 'Alex Tech',
  },
  {
    id: 'svc-2', customerName: 'Second Customer', status: 'confirmed',
    windowStart: '10:00', windowEnd: '11:00', windowDisplay: '10–11 AM',
    technicianId: 'tech-1', technicianName: 'Alex Tech',
  },
];

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  global.fetch = vi.fn()
    .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
    .mockResolvedValueOnce({ ok: false, status: 409, statusText: 'Conflict', text: async () => 'conflict' });
  showScheduleSaveNotice.mockClear();
});

afterEach(() => {
  mockActive = null;
  dnd.drops = [];
  cleanup();
  vi.restoreAllMocks();
});

describe('TimeGridDay bulk reconciliation', () => {
  it('reports a partial unassign and refreshes the schedule from server truth', async () => {
    const onChange = vi.fn();
    render(
      <TimeGridDay
        date="2026-07-15"
        services={SERVICES}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={onChange}
      />,
    );

    fireEvent.click(screen.getByTitle(/First Customer/), { shiftKey: true });
    fireEvent.click(screen.getByTitle(/Second Customer/), { shiftKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Unassign all' }));

    await waitFor(() => expect(showScheduleSaveNotice).toHaveBeenCalledWith(
      '1 unassigned, 1 failed.',
    ));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

describe('TimeGridDay hour-aligned grid', () => {
  it('displays from 6 AM and EVERY row accepts drops / drag-create (no 8 AM floor), snapped to the hour', async () => {
    const { snapSlotIdxToHourMin, isBookableSlotIdx } = await import('./TimeGridDay');
    const { container } = render(
      <TimeGridDay
        date="2026-07-15"
        services={[...SERVICES, {
          id: 'svc-early', customerName: 'Early Customer', status: 'confirmed',
          windowStart: '07:00', windowEnd: '08:00', windowDisplay: '7–8 AM',
          technicianId: 'tech-1', technicianName: 'Alex Tech',
        }, {
          id: 'svc-predawn', customerName: 'Predawn Customer', status: 'confirmed',
          windowStart: '05:00', windowEnd: '06:00', windowDisplay: '5–6 AM',
          technicianId: 'tech-1', technicianName: 'Alex Tech',
        }, {
          id: 'svc-predawn-2', customerName: 'Night Customer', status: 'confirmed',
          windowStart: '01:00', windowEnd: '02:00', windowDisplay: '1–2 AM',
          technicianId: 'tech-1', technicianName: 'Alex Tech',
        }, {
          id: 'svc-crossing', customerName: 'Crossing Customer', status: 'confirmed',
          windowStart: '05:00', windowEnd: '07:00', windowDisplay: '5–7 AM',
          technicianId: 'tech-1', technicianName: 'Alex Tech',
        }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={vi.fn()}
      />,
    );
    expect(screen.getByText('6 AM')).toBeInTheDocument();
    expect(screen.getByText('8 AM')).toBeInTheDocument();
    // A 7 AM visit is not hidden from dispatch, and neither is one timed
    // BEFORE the grid's first row — it is pinned to the 6 AM row instead.
    expect(screen.getByTitle(/Early Customer/)).toBeInTheDocument();
    expect(screen.getByTitle(/Predawn Customer/)).toBeInTheDocument();
    // Two pre-grid visits that don't overlap in real time DO overlap once
    // pinned — they get separate lanes, never one block hiding the other.
    const predawn = screen.getByTitle(/Predawn Customer/).closest('[style]');
    const night = screen.getByTitle(/Night Customer/).closest('[style]');
    expect(night).toBeInTheDocument();
    expect(predawn.style.left).not.toBe(night.style.left);
    // A visit that CROSSES the first row is clipped to its visible portion
    // (05:00–07:00 draws as one 60-min block from 06:00), not shifted — so
    // it never fakes an overlap with the real 07:00 visit, which keeps a
    // full-width lane of its own.
    const crossing = screen.getByTitle(/Crossing Customer/).closest('[style]');
    const early = screen.getByTitle(/Early Customer/).closest('[style]');
    const first = screen.getByTitle(/First Customer/).closest('[style]');
    expect(crossing.style.top).toBe(night.style.top); // pinned on the first row
    expect(early.style.left).toBe(first.style.left); // 07:00 visit: its own full-width lane, no fake overlap
    // No row is muted for being early — the former 8 AM floor is gone.
    const rows = container.querySelectorAll('[data-slot-min]');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.getAttribute('aria-disabled')).toBe(null);
    }
    // 30-min visual rows from 06:00: idx 0 (06:00) and idx 3 (07:30 → 07:00)
    // are bookable; idx 4 = 08:00 and idx 5 = 08:30 both snap to 08:00.
    // Nothing lands on :30.
    expect(isBookableSlotIdx(0)).toBe(true);
    expect(isBookableSlotIdx(3)).toBe(true);
    expect(isBookableSlotIdx(4)).toBe(true);
    expect(snapSlotIdxToHourMin(4)).toBe(8 * 60);
    expect(snapSlotIdxToHourMin(5)).toBe(8 * 60);
    expect(snapSlotIdxToHourMin(9)).toBe(10 * 60);
    for (let idx = 0; idx < 28; idx += 1) expect(snapSlotIdxToHourMin(idx) % 60).toBe(0);
  });
});

describe('TimeGridDay day-end fit', () => {
  it('a row is bookable only if the dragged visit would end by 8 PM; drag-create pre-fill never runs past it', async () => {
    const { isBookableSlotIdx } = await import('./TimeGridDay');
    const IDX_19 = (19 - 6) * 2; // 30-min rows from 06:00 → 19:00
    expect(isBookableSlotIdx(IDX_19, 60)).toBe(true);
    expect(isBookableSlotIdx(IDX_19, 120)).toBe(false);
    expect(isBookableSlotIdx(IDX_19 - 2, 120)).toBe(true); // 18:00 + 2h = 20:00 fits
    expect(isBookableSlotIdx(IDX_19 + 1, 60)).toBe(true); // 19:30 row snaps to 19:00

    // A 2-hour visit in flight disables the 19:00 row while 18:00 stays open.
    mockActive = { data: { current: { service: { id: 'svc-long', windowStart: '09:00', windowEnd: '11:00' } } } };
    const { container } = render(
      <TimeGridDay
        date="2026-07-15"
        services={SERVICES}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={vi.fn()}
      />,
    );
    const row = (min) => container.querySelector(`[data-slot-min="${min}"]`);
    expect(row(19 * 60).getAttribute('aria-disabled')).toBe('true');
    expect(row(18 * 60).getAttribute('aria-disabled')).toBeNull();
  });
});

describe('TimeGridDay bulk move (date-only)', () => {
  it('sends newWindow: null for a windowless visit (stays windowless) and the own window for a timed one', async () => {
    const calls = [];
    global.fetch = vi.fn(async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body) }); return { ok: true, json: async () => ({}) }; });
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[
          SERVICES[0],
          {
            id: 'svc-anytime', customerName: 'Anytime Customer', status: 'confirmed',
            // Unassigned + windowless: renders in the unassigned rail, where
            // shift-click adds it to the bulk selection.
            windowStart: null, windowEnd: null, windowDisplay: 'Anytime',
            technicianId: null, technicianName: null,
          },
        ]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTitle(/First Customer/), { shiftKey: true });
    fireEvent.click(screen.getByTitle(/Anytime Customer/), { shiftKey: true });
    const dateInput = screen.getByLabelText(/Move to/);
    fireEvent.change(dateInput, { target: { value: '2026-07-20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));

    await waitFor(() => expect(calls).toHaveLength(2));
    const byId = Object.fromEntries(calls.map((c) => [c.url.split('/').slice(-2)[0], c.body]));
    expect(byId['svc-anytime']).toMatchObject({ newDate: '2026-07-20', newWindow: null });
    expect(byId['svc-1']).toMatchObject({ newDate: '2026-07-20', newWindow: '08:00-09:00' });
    expect(showScheduleSaveNotice).not.toHaveBeenCalled();
  });

  it("shows the server's own warnings, each once, and never calls a route or day-off warning an overlap", async () => {
    const ROUTE = 'Route on Jul 20, 2026: Stop 2 (10 AM–12 PM) would arrive 12:20 PM, 20 min late.';
    const replies = [{ warnings: [ROUTE] }, { warnings: [ROUTE, 'Alex Tech is off that day.'] }];
    global.fetch = vi.fn(async () => ({ ok: true, json: async () => replies.shift() }));
    render(<TimeGridDay date="2026-07-15" services={SERVICES} technicians={[{ id: 'tech-1', name: 'Alex Tech' }]} onChange={vi.fn()} />);
    fireEvent.click(screen.getByTitle(/First Customer/), { shiftKey: true });
    fireEvent.click(screen.getByTitle(/Second Customer/), { shiftKey: true });
    fireEvent.change(screen.getByLabelText(/Move to/), { target: { value: '2026-07-20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));

    await waitFor(() => expect(showScheduleSaveNotice).toHaveBeenCalledTimes(1));
    expect(showScheduleSaveNotice).toHaveBeenCalledWith(`Moved. 2 visits have warnings:\n\n${ROUTE}\n\nAlex Tech is off that day.`);
  });
});

// Owner 2026-11-02: a time tapped in the confirm's open-times list is the move.
describe('TimeGridDay drag-drop confirm: a tapped time', () => {
  const TECHS = [{ id: 'tech-1', name: 'Alex Tech' }, { id: 'tech-2', name: 'Blair Tech' }];
  const writes = [];
  beforeEach(() => {
    writes.length = 0;
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    global.fetch = vi.fn(async (url, opts = {}) => {
      if (opts.method === 'POST' || opts.method === 'PUT') writes.push({ url, method: opts.method, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => ({}) };
    });
  });
  // First Customer (8 AM, Alex) dropped at 9 AM in Blair's column.
  const dropOnBlair = async () => {
    render(<TimeGridDay date="2026-07-15" services={SERVICES} technicians={TECHS} onChange={vi.fn()} />);
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service: SERVICES[0] } } },
      over: { data: { current: { techId: 'tech-2', slotMin: 9 * 60 } } },
    }));
    expect(modal.props.pickTimes).toBe(true);
  };
  const confirm = (target) => act(async () => {
    await modal.props.onConfirm({ notificationType: 'none', lockFields: { customerAskedTime: true }, scope: 'this_only', target });
  });

  it('"both" sends the new technician with the one save for all linked jobs', async () => {
    await dropOnBlair();
    await act(async () => { await modal.props.onConfirm({ notificationType: 'none', scope: 'this_only', stamp: 's' }); });
    expect(writes).toHaveLength(1);
    expect(writes[0].url).toContain('/admin/dispatch/svc-1/move-together');
    expect(writes[0].body).toMatchObject({ stamp: 's', newDate: '2026-07-15', newWindow: expect.stringMatching(/^09:00-/), technicianId: 'tech-2' });
  });

  it('moves the visit to the tapped day and hour, on the dropped technician', async () => {
    await dropOnBlair();
    await confirm({ date: '2026-07-17', window: '13:00-14:00' });
    expect(writes).toHaveLength(1);
    expect(writes[0].url).toContain('/admin/dispatch/svc-1/reschedule');
    expect(writes[0].body).toMatchObject({ newDate: '2026-07-17', newWindow: '13:00-14:00', technicianId: 'tech-2', customerAskedTime: true });
  });

  it("a tapped time at the visit's own hour only changes the technician", async () => {
    await dropOnBlair();
    await confirm({ date: '2026-07-15', window: '08:00-09:00' });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ method: 'PUT', body: { technicianId: 'tech-2' } });
    expect(writes[0].url).toContain('/admin/schedule/svc-1/assign');
  });
});

// Audit C13: PUT /admin/schedule/:id/assign is office-only. A technician can move a visit in
// time inside its own lane and cannot drop it in another lane.
describe('TimeGridDay drag across lanes by role', () => {
  const TECHS = [{ id: 'tech-1', name: 'Alex Tech' }, { id: 'tech-2', name: 'Blair Tech' }];
  afterEach(() => localStorage.removeItem('waves_admin_user'));
  const drop = async (techId) => {
    render(<TimeGridDay date="2026-07-15" services={SERVICES} technicians={TECHS} onChange={vi.fn()} />);
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service: SERVICES[0] } } },
      over: { data: { current: { techId, slotMin: 9 * 60 } } },
    }));
  };

  it('a technician dropping a visit in another lane opens no confirm and writes nothing', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
    await drop('tech-2');
    expect(modal.props.open).toBeFalsy();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('a technician dropping a visit later in its own lane still opens the confirm', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
    await drop('tech-1');
    expect(modal.props.open).toBeTruthy();
  });

  it('an admin dropping a visit in another lane opens the confirm', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
    await drop('tech-2');
    expect(modal.props.open).toBeTruthy();
  });
});

// The server refuses work for a technician marked out that day (422
// TECH_NOT_ASSIGNABLE), so the lane must not offer it.
describe('TimeGridDay lane of a technician marked out today', () => {
  const TECHS = [{ id: 'tech-1', name: 'Alex Tech' }, { id: 'tech-2', name: 'Blair Tech', outToday: true }];
  const LEFT_ON_LANE = {
    id: 'svc-left', customerName: 'Left Customer', status: 'confirmed',
    windowStart: '12:00', windowEnd: '13:00', windowDisplay: '12–1 PM',
    technicianId: 'tech-2', technicianName: 'Blair Tech',
  };
  const slot = (techId, min) => dnd.drops.filter((d) => d.data?.techId === techId && d.data?.slotMin === min).at(-1);
  const renderGrid = (props = {}) => render(
    <TimeGridDay date="2026-07-15" services={[...SERVICES, LEFT_ON_LANE]} technicians={TECHS} onChange={vi.fn()} {...props} />,
  );
  beforeEach(() => localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' })));
  afterEach(() => localStorage.removeItem('waves_admin_user'));

  it('says Out today and takes no visit from another lane, even from a stale drop', async () => {
    mockActive = { data: { current: { service: SERVICES[0] } } };
    renderGrid();
    expect(within(screen.getByText('Blair Tech').parentElement).getByText('Out today')).toBeInTheDocument();
    expect(screen.getAllByText('Out today')).toHaveLength(1);
    expect(slot('tech-2', 9 * 60).disabled).toBe(true);
    expect(slot('tech-1', 9 * 60).disabled).toBe(false);
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service: SERVICES[0] } } },
      over: { data: { current: { techId: 'tech-2', slotMin: 9 * 60 } } },
    }));
    expect(modal.props.open).toBeFalsy();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("still lets the lane's own visit move to another hour", async () => {
    mockActive = { data: { current: { service: LEFT_ON_LANE } } };
    renderGrid();
    expect(slot('tech-2', 14 * 60).disabled).toBe(false);
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service: LEFT_ON_LANE } } },
      over: { data: { current: { techId: 'tech-2', slotMin: 14 * 60 } } },
    }));
    expect(modal.props.open).toBeTruthy();
    expect(modal.props.technicianChange).toBeNull();
  });

  it('offers no drag-create on the lane', () => {
    const onCreateSlot = vi.fn();
    renderGrid({ onCreateSlot });
    const rowAt9 = (name) => screen.getByText(name).closest('.flex-1').querySelector(`[data-slot-min="${9 * 60}"]`);
    // jsdom has no PointerEvent: a MouseEvent carries the left button.
    const press = (el) => fireEvent(el, new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    expect(rowAt9('Blair Tech').getAttribute('aria-disabled')).toBe('true');
    press(rowAt9('Blair Tech'));
    fireEvent.pointerUp(window);
    expect(onCreateSlot).not.toHaveBeenCalled();
    press(rowAt9('Alex Tech'));
    fireEvent.pointerUp(window);
    expect(onCreateSlot).toHaveBeenCalledWith(expect.objectContaining({ techId: 'tech-1', windowStart: '09:00' }));
  });
});

describe('TimeGridDay closeout-owed chip', () => {
  it('marks a completed block, an all-day stop, and a rail item that still owe their closeout', () => {
    const owedBlock = { ...SERVICES[0], id: 'svc-owed', status: 'completed' };
    const owedAllDay = { id: 'svc-allday', customerName: 'All Day Customer', status: 'completed', technicianId: 'tech-1', technicianName: 'Alex Tech' };
    const owedRail = { id: 'svc-rail', customerName: 'Rail Customer', status: 'completed', windowStart: '13:00', windowEnd: '14:00' };
    const finished = { ...SERVICES[1], id: 'svc-done', status: 'completed' };
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[owedBlock, owedAllDay, owedRail, finished]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        owesCompletion={(svc) => ['svc-owed', 'svc-allday', 'svc-rail'].includes(svc.id)}
      />,
    );
    expect(screen.getAllByText('Closeout owed')).toHaveLength(3);
  });
});

describe('TimeGridDay protocol opener', () => {
  it('focuses the trigger before opening the protocol panel', () => {
    let focusedAtOpen = null;
    const onProtocol = vi.fn(() => { focusedAtOpen = document.activeElement; });
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[SERVICES[0]]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onProtocol={onProtocol}
      />,
    );

    const trigger = screen.getByRole('button', { name: 'Open protocol' });
    fireEvent.click(trigger);

    expect(onProtocol).toHaveBeenCalledWith(SERVICES[0]);
    expect(focusedAtOpen).toBe(trigger);
  });
});

describe('TimeGridDay all-day closeout-owed chip', () => {
  it('routes the all-day chip through onEdit even though the stop button opens the customer profile', () => {
    const onEdit = vi.fn();
    const onViewCustomer = vi.fn();
    const owedAllDay = { id: 'svc-allday', customerId: 'cust-1', customerName: 'All Day Customer', status: 'completed', technicianId: 'tech-1', technicianName: 'Alex Tech' };
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[owedAllDay]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        owesCompletion={(svc) => svc.id === 'svc-allday'}
        onEdit={onEdit}
        onViewCustomer={onViewCustomer}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Closeout owed' }));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'svc-allday' }));
    expect(onViewCustomer).not.toHaveBeenCalled();
  });
});

describe('TimeGridDay visit-group office actions', () => {
  const SAME_CUSTOMER = [
    {
      id: 'svc-lawn', customerId: 'cust-h', customerName: 'Houser Customer', status: 'confirmed',
      windowStart: '11:00', windowEnd: '12:00', windowDisplay: '11–12', technicianId: 'tech-1', technicianName: 'Alex Tech',
    },
    {
      id: 'svc-pest', customerId: 'cust-h', customerName: 'Houser Pest', status: 'confirmed',
      windowStart: '14:00', windowEnd: '15:00', windowDisplay: '2–3 PM', technicianId: 'tech-1', technicianName: 'Alex Tech',
    },
  ];

  it('never offers Combine; Separate stays on a grouped row', () => {
    const grouped = SAME_CUSTOMER.map((s) => ({ ...s, visit: { id: 'v1', serviceCount: 2, serviceTypes: ['Lawn', 'Pest'] } }));
    render(
      <TimeGridDay date="2026-09-04" services={grouped} technicians={[{ id: 'tech-1', name: 'Alex Tech' }]} onChange={vi.fn()} />,
    );
    fireEvent.click(screen.getByTitle(/Houser Customer/), { shiftKey: true });
    fireEvent.click(screen.getByTitle(/Houser Pest/), { shiftKey: true });
    expect(screen.queryByRole('button', { name: 'Combine' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Deselect' }));
    fireEvent.click(screen.getByTitle(/Houser Pest/), { shiftKey: true });
    expect(screen.getByRole('button', { name: 'Separate' })).toBeTruthy();
  });

  it('offers Separate for exactly one grouped row and posts to the split route', async () => {
    global.fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ visit: { id: 'v1' } }) });
    const onChange = vi.fn();
    const grouped = SAME_CUSTOMER.map((s) => ({ ...s, visit: { id: 'v1', serviceCount: 2, serviceTypes: ['Lawn', 'Pest'] } }));
    render(
      <TimeGridDay date="2026-09-04" services={grouped} technicians={[{ id: 'tech-1', name: 'Alex Tech' }]} onChange={onChange} />,
    );
    fireEvent.click(screen.getByTitle(/Houser Pest/), { shiftKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Separate' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
    const [url, init] = fetch.mock.calls[0];
    expect(url).toMatch(/\/admin\/visits\/v1\/split$/);
    expect(JSON.parse(init.body)).toEqual({ serviceId: 'svc-pest' });
    // Two grouped rows selected: no Separate.
    fireEvent.click(screen.getByTitle(/Houser Customer/), { shiftKey: true });
    fireEvent.click(screen.getByTitle(/Houser Pest/), { shiftKey: true });
    expect(screen.queryByRole('button', { name: 'Separate' })).toBeNull();
  });
});

describe('TimeGridDay open hours', () => {
  it('draws an Open block on each empty hour, only when slots are bookable', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z')); // 6:00 AM ET
    const props = { date: '2026-07-15', services: SERVICES, technicians: [{ id: 'tech-1', name: 'Alex Tech' }], onChange: vi.fn() };
    const { rerender } = render(<TimeGridDay {...props} />);
    expect(screen.queryByText(/^Open · /)).toBeNull();
    rerender(<TimeGridDay {...props} onCreateSlot={vi.fn()} />);
    vi.useRealTimers();
    // SERVICES book 8–9 and 10–11 AM: 10 of the 12 hours from 7 AM to 7 PM stay open.
    expect(screen.queryByText('Open · 8–9 AM')).toBeNull();
    expect(screen.getByText('Open · 9–10 AM')).toBeInTheDocument();
    expect(screen.getAllByText(/^Open · /)).toHaveLength(10);
  });

  it('counts an unassigned booking as filling its hour', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z')); // 6:00 AM ET
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[...SERVICES, {
          id: 'svc-unassigned', customerName: 'Unassigned Customer', status: 'confirmed',
          windowStart: '09:00', windowEnd: '10:00', windowDisplay: '9–10 AM', technicianId: null,
        }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={vi.fn()}
        onCreateSlot={vi.fn()}
      />,
    );
    vi.useRealTimers();
    expect(screen.queryByText('Open · 9–10 AM')).toBeNull();
    expect(screen.getAllByText(/^Open · /)).toHaveLength(9);
  });

  it('offers a keyboard-reachable Open button, and none for a tech marked out', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z')); // 6:00 AM ET
    const onCreateSlot = vi.fn();
    const { rerender } = render(
      <TimeGridDay date="2026-07-15" services={SERVICES} technicians={[{ id: 'tech-1', name: 'Alex Tech' }]} onChange={vi.fn()} onCreateSlot={onCreateSlot} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Book open hour 9–10 AM for Alex Tech' }));
    expect(onCreateSlot).toHaveBeenCalledWith(expect.objectContaining({ date: '2026-07-15', techId: 'tech-1', windowStart: '09:00', windowEnd: '10:00' }));
    rerender(
      <TimeGridDay date="2026-07-15" services={SERVICES} technicians={[{ id: 'tech-1', name: 'Alex Tech', outToday: true }]} onChange={vi.fn()} onCreateSlot={onCreateSlot} />,
    );
    vi.useRealTimers();
    expect(screen.queryByText(/^Open · /)).toBeNull();
  });

  it('lets the Open marker take the click over a skipped visit, not the visit', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z')); // 6:00 AM ET
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[...SERVICES, {
          id: 'svc-skipped', customerName: 'Skipped Customer', status: 'skipped',
          windowStart: '09:00', windowEnd: '10:00', windowDisplay: '9–10 AM', technicianId: 'tech-1', technicianName: 'Alex Tech',
        }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={vi.fn()}
        onCreateSlot={vi.fn()}
      />,
    );
    vi.useRealTimers();
    expect(screen.getByRole('button', { name: 'Book open hour 9–10 AM for Alex Tech' })).not.toHaveClass('pointer-events-none');
    expect(screen.getByRole('button', { name: 'Book open hour 11 AM–12 PM for Alex Tech' })).toHaveClass('pointer-events-none');
  });

  it("gives no open hours to a column kept only for a non-rostered tech's visits", () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z'));
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[...SERVICES, { id: 'svc-gone', customerName: 'Leftover', status: 'confirmed', windowStart: '12:00', windowEnd: '13:00', technicianId: 'tech-gone', technicianName: 'Former Tech' }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={vi.fn()}
        onCreateSlot={vi.fn()}
      />,
    );
    vi.useRealTimers();
    expect(screen.queryByRole('button', { name: /for Former Tech$/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Book open hour 9–10 AM for Alex Tech' })).toBeInTheDocument();
  });

  it('leaves a completed block clickable: no Open marker drawn over it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-07-15T10:00:00Z'));
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[...SERVICES, { id: 'svc-done', customerName: 'Done Early', status: 'completed', windowStart: '12:00', windowEnd: '13:00', technicianId: 'tech-1', technicianName: 'Alex Tech' }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onChange={vi.fn()}
        onCreateSlot={vi.fn()}
      />,
    );
    vi.useRealTimers();
    expect(screen.queryByRole('button', { name: 'Book open hour 12–1 PM for Alex Tech' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Book open hour 11 AM–12 PM for Alex Tech' })).toBeInTheDocument();
  });
});

describe('TimeGridDay one-hour block rows at 14px (schedule audit S9)', () => {
  // A 64px block holds three 14px rows. The readiness strip sits at the foot
  // of a one-hour block, so the time moves onto the name's row and the
  // service keeps a row of its own above the strip.
  const withReadiness = {
    ...SERVICES[0],
    serviceType: 'General Pest Control',
    readiness: { issues: [{ status: 'hold', label: 'Gate code needed' }] },
  };

  it('puts the time on the name row when the readiness strip takes the foot', () => {
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[withReadiness]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onProtocol={vi.fn()}
      />,
    );
    const row = screen.getByText('8–9 AM').parentElement;
    expect(row).toHaveClass('flex');
    expect(row).toContainElement(screen.getByRole('button', { name: 'First Customer' }));
    expect(row).not.toContainElement(screen.getByText('General Pest Control'));
    expect(screen.getByRole('button', { name: /Gate code needed/ })).toBeInTheDocument();
  });

  it('keeps the time on its own row without a readiness strip', () => {
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[{ ...withReadiness, readiness: null }]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
        onProtocol={vi.fn()}
      />,
    );
    // Stacked: the time and the name row sit one above the other.
    expect(screen.getByText('8–9 AM').parentElement).not.toHaveClass('flex');
    expect(screen.getByText('General Pest Control')).toBeInTheDocument();
  });
});

describe('TimeGridDay drive labels', () => {
  it('shows the drive into a one-hour block once, and nothing on the block it leaves', () => {
    const first = { ...SERVICES[0], driveToNextMin: 59 };
    const next = { ...SERVICES[1], driveInShown: true, driveFromPrevMin: 59, lastStop: true };
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[first, next]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    const label = screen.getByText('~59 min drive in');
    expect(label).toHaveStyle({ fontSize: '14px' });
    expect(screen.getAllByText(/min drive in|min out/)).toHaveLength(1);
  });

  it('shows nothing for a leg it could not measure', () => {
    const next = { ...SERVICES[1], driveInShown: false, driveFromPrevMin: null, driveLegUnknown: true };
    render(
      <TimeGridDay
        date="2026-07-15"
        services={[SERVICES[0], next]}
        technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      />,
    );
    expect(screen.queryByText(/min drive in/)).toBeNull();
  });
});

it('keeps the selected date readable and selects a neighboring day from the week strip', () => {
  const onDateChange = vi.fn();
  render(
    <TimeGridDay date="2026-07-15" services={SERVICES} technicians={[{ id: 'tech-1', name: 'Alex Tech' }]}
      onDateChange={onDateChange} />,
  );

  const current = screen.getByRole('button', { pressed: true, name: /W\s*15/ });
  expect(current).toHaveClass('waves-pill-selected');
  expect(current).not.toHaveClass('text-zinc-900');
  expect(within(current).getByText('W')).not.toHaveClass('text-zinc-300');
  const next = screen.getByRole('button', { pressed: false, name: /T\s*16/ });
  expect(next).not.toHaveClass('waves-pill-selected');
  fireEvent.click(next);
  expect(onDateChange).toHaveBeenCalledWith('2026-07-16');
});
