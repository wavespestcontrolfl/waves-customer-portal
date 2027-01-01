// @vitest-environment jsdom
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
vi.mock('./ScheduleSaveNotice', () => ({ showScheduleSaveNotice: vi.fn() }));
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import TimeGridDays from './TimeGridDays';

afterEach(_resetAdminReadCacheForTests);

const dnd = vi.hoisted(() => ({ props: null, drops: {} }));
const modal = vi.hoisted(() => ({ props: null }));
vi.mock('./RescheduleConfirmModal', () => ({
  default: (props) => {
    modal.props = props;
    return props.open ? <div>Move confirmation</div> : null;
  },
}));

vi.mock('@dnd-kit/core', () => ({
  DndContext: (props) => { dnd.props = props; return <div>{props.children}</div>; },
  PointerSensor: function PointerSensor() {},
  useSensor: () => ({}),
  useSensors: () => [],
  useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef: vi.fn(), transform: null, isDragging: false }),
  useDroppable: (options) => { dnd.drops[options.id] = options; return { setNodeRef: vi.fn(), isOver: false }; },
  useDndContext: () => ({ active: null }),
  pointerWithin: vi.fn(),
}));

function response(payload) {
  return { ok: true, json: async () => payload };
}

function week(startDate, customerName) {
  return {
    startDate,
    days: [{
      date: startDate,
      dayOfWeek: 'Monday',
      dayNum: '13',
      services: [{
        id: `svc-${startDate}`,
        customerName,
        status: 'confirmed',
        windowStart: '08:00',
        windowEnd: '09:00',
        technicianId: 'tech-1',
        technicianName: 'Alex Tech',
      }],
    }],
  };
}

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  global.fetch = vi.fn();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('TimeGridDays rain chips', () => {
  it('shows red at ≥50, amber at ≥40, and nothing below 40 or when null', async () => {
    const day = (date, dayOfWeek, dayNum, rainChance) => ({
      date, dayOfWeek, dayNum, services: [], rainChance,
    });
    fetch.mockResolvedValueOnce(response({
      startDate: '2026-07-13',
      days: [
        day('2026-07-13', 'Mon', '13', 55),
        day('2026-07-14', 'Tue', '14', 42),
        day('2026-07-15', 'Wed', '15', 20),
        day('2026-07-16', 'Thu', '16', null),
      ],
    }));

    render(<TimeGridDays date="2026-07-13" dayCount={7} />);

    const red = await screen.findByText('55%');
    expect(red).toBeInTheDocument();
    expect(red.className).toContain('text-alert-fg');

    const amber = screen.getByText('42%');
    expect(amber.className).toContain('text-amber-800');
    expect(amber.className).not.toContain('text-alert-fg');

    // 20% and null render no chip at all — exception-based display.
    expect(screen.queryByText('20%')).not.toBeInTheDocument();
    expect(screen.getAllByTitle(/chance of rain/)).toHaveLength(2);
  });
});

describe('TimeGridDays week loading', () => {
  it('clears the prior week on failure and retries the requested week', async () => {
    fetch
      .mockResolvedValueOnce(response(week('2026-07-13', 'Old Week Customer')))
      .mockResolvedValueOnce({ ok: false, status: 503, statusText: 'Unavailable', text: async () => 'temporarily unavailable' })
      .mockResolvedValueOnce(response(week('2026-07-20', 'New Week Customer')));

    const { rerender } = render(<TimeGridDays date="2026-07-15" dayCount={7} />);
    expect(await screen.findByText('Old Week Customer')).toBeInTheDocument();

    rerender(<TimeGridDays date="2026-07-22" dayCount={7} />);

    await waitFor(() => expect(screen.getByText(/Failed to load this week/)).toBeInTheDocument());
    expect(screen.queryByText('Old Week Customer')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('New Week Customer')).toBeInTheDocument();
    expect(fetch).toHaveBeenLastCalledWith(
      '/api/admin/schedule/week?start=2026-07-20',
      expect.any(Object),
    );
  });
});

describe('TimeGridDays bookable rows', () => {
  it('every row from 6 AM is bookable (no 8 AM floor), drops snap to the hour, and late rows respect the visit duration', async () => {
    const { snapSlotIdxToHourMin, isBookableSlotIdx } = await import('./TimeGridDays');
    // 30-min rows from 06:00: idx 0 = 06:00, idx 4 = 08:00.
    expect(isBookableSlotIdx(0)).toBe(true);
    expect(isBookableSlotIdx(3)).toBe(true);
    expect(isBookableSlotIdx(4)).toBe(true);
    expect(snapSlotIdxToHourMin(5)).toBe(8 * 60);
    const IDX_19 = (19 - 6) * 2;
    expect(isBookableSlotIdx(IDX_19, 60)).toBe(true);
    expect(isBookableSlotIdx(IDX_19, 120)).toBe(false);
  });
});

describe('TimeGridDays closeout-owed chip', () => {
  it('flags a completed week row that still owes its closeout and opens it through onEdit', async () => {
    const onEdit = vi.fn();
    const payload = week('2026-07-13', 'Owed Customer');
    payload.days[0].services[0] = { ...payload.days[0].services[0], id: 'svc-owed', status: 'completed', has_service_record: false };
    payload.days[0].services.push({ id: 'svc-done', customerName: 'Done Customer', status: 'completed', has_service_record: true, windowStart: '10:00', windowEnd: '11:00', technicianId: 'tech-1', technicianName: 'Alex Tech' });
    fetch.mockResolvedValueOnce(response(payload));
    render(
      <TimeGridDays
        date="2026-07-13"
        dayCount={7}
        owesCompletion={(svc) => svc.status === 'completed' && svc.has_service_record === false}
        onEdit={onEdit}
      />,
    );
    expect(await screen.findAllByText('Closeout owed')).toHaveLength(1);
    fireEvent.click(screen.getByTitle(/Owed Customer/));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ id: 'svc-owed' }));
  });
});

describe('TimeGridDays committed move followed by a failed week read', () => {
  const service = {
    id: 'svc-1',
    customerName: 'Synthetic Customer',
    status: 'confirmed',
    windowStart: '09:00',
    windowEnd: '10:00',
    technicianId: 'tech-1',
    technicianName: 'Alex Tech',
  };
  const movedService = { ...service, windowStart: '10:00', windowEnd: '11:00' };
  const payload = (services) => ({
    startDate: '2026-11-02',
    days: [
      { date: '2026-11-02', dayOfWeek: 'Mon', dayNum: 2, services: services[0] },
      { date: '2026-11-03', dayOfWeek: 'Tue', dayNum: 3, services: services[1] },
    ],
  });
  const unavailable = { ok: false, status: 503, statusText: 'Unavailable', text: async () => 'refresh temporarily unavailable' };

  it('keeps the moved result, says it moved, and retries only the refresh', async () => {
    showScheduleSaveNotice.mockClear();
    let gets = 0;
    let posts = 0;
    fetch.mockImplementation(async (url, opts = {}) => {
      if (opts.method === 'POST') { posts += 1; return response({ success: true, notificationSent: true }); }
      gets += 1;
      if (gets === 1) return response(payload([[service], []]));
      if (gets === 2) return unavailable;
      return response(payload([[], [movedService]]));
    });
    const onChange = vi.fn();
    render(<TimeGridDays date="2026-11-02" dayCount={7} onChange={onChange} />);
    await screen.findByText('Synthetic Customer');

    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service } } },
      over: { data: { current: { date: '2026-11-03', slotMin: 600 } } },
    }));
    expect(modal.props.open).toBe(true);
    await act(async () => { await modal.props.onConfirm({ notificationType: 'sms', scope: 'this_only' }); });

    // The move committed: no failure alert, confirmation closed, parent told.
    expect(posts).toBe(1);
    expect(showScheduleSaveNotice).not.toHaveBeenCalled();
    expect(modal.props.open).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Moved. Could not refresh the schedule.');
    // The moved state stays: the visit sits on Tuesday, not back on Monday.
    const column = (label) => screen.getByText(new RegExp(`^${label} `)).closest('.flex-1.relative');
    expect(within(column('Tue')).getByText('Synthetic Customer')).toBeInTheDocument();
    expect(within(column('Mon')).queryByText('Synthetic Customer')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    expect(gets).toBe(3);
    expect(posts).toBe(1); // retry re-reads only; the move is never re-sent
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Synthetic Customer')).toBeInTheDocument();
  });

  it('"both" saves the linked jobs together, and a refusal because they changed reads the week again', async () => {
    const posts = [];
    let gets = 0;
    fetch.mockImplementation(async (url, opts = {}) => {
      if (opts.method === 'POST') { posts.push([url, JSON.parse(opts.body)]); return { ok: false, status: 409, json: async () => ({ error: 'These jobs changed.', code: 'jobs_changed' }) }; }
      gets += 1;
      return response(payload([[service], []]));
    });
    render(<TimeGridDays date="2026-11-02" dayCount={7} />);
    await screen.findByText('Synthetic Customer');
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service } } },
      over: { data: { current: { date: '2026-11-03', slotMin: 600 } } },
    }));
    await act(async () => { await modal.props.onConfirm({ notificationType: 'none', scope: 'this_only', stamp: 's' }); });
    expect(posts).toEqual([[expect.stringContaining('/move-together'), expect.objectContaining({ stamp: 's', newDate: '2026-11-03' })]]);
    await waitFor(() => expect(gets).toBe(2));
    expect(modal.props.open).toBe(false);
  });

  it('keeps the notice up when the retry also fails', async () => {
    let gets = 0;
    fetch.mockImplementation(async (url, opts = {}) => {
      if (opts.method === 'POST') return response({ success: true });
      gets += 1;
      return gets === 1 ? response(payload([[service], []])) : unavailable;
    });
    render(<TimeGridDays date="2026-11-02" dayCount={7} />);
    await screen.findByText('Synthetic Customer');
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service } } },
      over: { data: { current: { date: '2026-11-03', slotMin: 600 } } },
    }));
    await act(async () => { await modal.props.onConfirm({ notificationType: 'none', scope: 'this_only' }); });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(gets).toBe(3));
    expect(screen.getByRole('status')).toHaveTextContent('Moved. Could not refresh the schedule.');
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled();
  });

  // Owner 2026-11-02: a time tapped in the confirm's open-times list is the move.
  it('saves a time tapped in the confirm in place of the drop, and keeps the visit there when the refresh fails', async () => {
    const posts = [];
    let gets = 0;
    fetch.mockImplementation(async (url, opts = {}) => {
      if (opts.method === 'POST') { posts.push(JSON.parse(opts.body)); return response({ success: true }); }
      gets += 1;
      if (gets > 1) return unavailable;
      const week = payload([[service], []]);
      return response({ ...week, days: [...week.days, { date: '2026-11-04', dayOfWeek: 'Wed', dayNum: 4, services: [] }] });
    });
    render(<TimeGridDays date="2026-11-02" dayCount={7} />);
    await screen.findByText('Synthetic Customer');
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service } } },
      over: { data: { current: { date: '2026-11-03', slotMin: 600 } } },
    }));
    expect(modal.props).toMatchObject({ pickTimes: true, service: { id: service.id } });
    await act(async () => {
      await modal.props.onConfirm({ notificationType: 'none', lockFields: { customerAskedTime: true }, scope: 'this_only', target: { date: '2026-11-04', window: '13:00-14:00' } });
    });
    expect(posts).toEqual([expect.objectContaining({ newDate: '2026-11-04', newWindow: '13:00-14:00', customerAskedTime: true })]);
    expect(screen.getByRole('status')).toHaveTextContent('Moved. Could not refresh the schedule.');
    // The visit sits at the tapped time on Wednesday: not at the drop, not back on Monday.
    const column = (label) => screen.getByText(new RegExp(`^${label} `)).closest('.flex-1.relative');
    expect(within(column('Wed')).getByText('Synthetic Customer')).toBeInTheDocument();
    expect(within(column('Tue')).queryByText('Synthetic Customer')).not.toBeInTheDocument();
    expect(within(column('Mon')).queryByText('Synthetic Customer')).not.toBeInTheDocument();
  });

  it('still reports a real move failure and reverts when the POST itself fails', async () => {
    showScheduleSaveNotice.mockClear();
    fetch.mockImplementation(async (url, opts = {}) => {
      if (opts.method === 'POST') return { ok: false, status: 500, statusText: 'Boom', text: async () => 'move refused' };
      return response(payload([[service], []]));
    });
    const onChange = vi.fn();
    render(<TimeGridDays date="2026-11-02" dayCount={7} onChange={onChange} />);
    await screen.findByText('Synthetic Customer');
    await act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service } } },
      over: { data: { current: { date: '2026-11-03', slotMin: 600 } } },
    }));
    await act(async () => { await modal.props.onConfirm({ notificationType: 'none', scope: 'this_only' }); });
    expect(showScheduleSaveNotice).toHaveBeenCalledWith(expect.stringContaining('Reschedule failed'));
    expect(modal.props.open).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  describe('a second drag after a committed move whose refresh failed', () => {
    const other = { ...service, id: 'svc-2', customerName: 'Second Customer', windowStart: '13:00', windowEnd: '14:00' };
    const threeDays = (mon, tue, wed) => ({
      startDate: '2026-11-02',
      days: [
        { date: '2026-11-02', dayOfWeek: 'Mon', dayNum: 2, services: mon },
        { date: '2026-11-03', dayOfWeek: 'Tue', dayNum: 3, services: tue },
        { date: '2026-11-04', dayOfWeek: 'Wed', dayNum: 4, services: wed },
      ],
    });
    const column = (label) => screen.getByText(new RegExp(`^${label} `)).closest('.flex-1.relative');
    const drag = (svc, date) => act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service: svc } } },
      over: { data: { current: { date, slotMin: 600 } } },
    }));
    const confirm = () => act(async () => { await modal.props.onConfirm({ notificationType: 'none', scope: 'this_only' }); });

    function stubServer() {
      let gets = 0;
      fetch.mockImplementation(async (url, opts = {}) => {
        if (opts.method === 'POST') return response({ success: true });
        gets += 1;
        return gets === 1 ? response(threeDays([service, other], [], [])) : unavailable;
      });
    }

    it('keeps the first move when the second drag is cancelled', async () => {
      stubServer();
      render(<TimeGridDays date="2026-11-02" dayCount={7} />);
      await screen.findByText('Synthetic Customer');
      await drag(service, '2026-11-03');
      await confirm();
      expect(within(column('Tue')).getByText('Synthetic Customer')).toBeInTheDocument();

      await drag(other, '2026-11-04');
      act(() => { modal.props.onCancel(); });
      expect(within(column('Tue')).getByText('Synthetic Customer')).toBeInTheDocument();
      expect(within(column('Mon')).queryByText('Synthetic Customer')).not.toBeInTheDocument();
      expect(within(column('Mon')).getByText('Second Customer')).toBeInTheDocument();
    });

    it('shows both moves after a second committed move whose refresh also failed', async () => {
      stubServer();
      render(<TimeGridDays date="2026-11-02" dayCount={7} />);
      await screen.findByText('Synthetic Customer');
      await drag(service, '2026-11-03');
      await confirm();
      await drag(other, '2026-11-04');
      await confirm();
      expect(within(column('Tue')).getByText('Synthetic Customer')).toBeInTheDocument();
      expect(within(column('Wed')).getByText('Second Customer')).toBeInTheDocument();
      expect(within(column('Mon')).queryByText('Synthetic Customer')).not.toBeInTheDocument();
      expect(within(column('Mon')).queryByText('Second Customer')).not.toBeInTheDocument();
    });
  });

  describe('navigating to another week while a post-write request is pending', () => {
    const nextWeek = () => week('2026-11-09', 'Next Week Customer');
    const deferred = () => {
      let resolve;
      const promise = new Promise((r) => { resolve = r; });
      return { promise, resolve };
    };
    const drag = () => act(async () => dnd.props.onDragEnd({
      active: { data: { current: { service } } },
      over: { data: { current: { date: '2026-11-03', slotMin: 600 } } },
    }));

    // Serves the first week read at once, then holds every later read of the
    // first week on `readGate`; the next week always answers immediately.
    async function start({ postGate = null, readGate = null, onChange } = {}) {
      let reads = 0;
      fetch.mockImplementation(async (url, opts = {}) => {
        if (opts.method === 'POST') {
          if (postGate) await postGate.promise;
          return response({ success: true });
        }
        if (String(url).includes('start=2026-11-09')) return response(nextWeek());
        reads += 1;
        return reads === 1 || !readGate ? response(payload([[service], []])) : readGate.promise;
      });
      const view = render(<TimeGridDays date="2026-11-02" dayCount={7} onChange={onChange} />);
      await screen.findByText('Synthetic Customer');
      await drag();
      await act(async () => { void modal.props.onConfirm({ notificationType: 'none', scope: 'this_only' }); });
      return view;
    }

    it('a delayed refresh success does not overwrite the new week', async () => {
      const readGate = deferred();
      const view = await start({ readGate });
      expect(screen.getByRole('status')).toHaveTextContent('Refreshing…');

      view.rerender(<TimeGridDays date="2026-11-09" dayCount={7} />);
      await screen.findByText('Next Week Customer');
      await act(async () => { readGate.resolve(response(payload([[], [service]]))); });

      expect(screen.getByText('Next Week Customer')).toBeInTheDocument();
      expect(screen.queryByText('Synthetic Customer')).not.toBeInTheDocument();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('a delayed refresh failure does not attach a retry notice to the new week', async () => {
      const readGate = deferred();
      const onChange = vi.fn();
      const view = await start({ readGate, onChange });

      view.rerender(<TimeGridDays date="2026-11-09" dayCount={7} onChange={onChange} />);
      await screen.findByText('Next Week Customer');
      await act(async () => { readGate.resolve(unavailable); });

      expect(screen.getByText('Next Week Customer')).toBeInTheDocument();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Refresh' })).not.toBeInTheDocument();
      expect(onChange).not.toHaveBeenCalled();
    });

    // Codex #7054: the dialog stays mounted between drags and keeps its busy state until
    // onConfirm resolves, so onConfirm must not wait for the refresh.
    it('the confirmation resolves once the write commits, while a slow refresh is still pending', async () => {
      const readGate = deferred();
      let reads = 0;
      fetch.mockImplementation(async (url, opts = {}) => {
        if (opts.method === 'POST') return response({ success: true });
        reads += 1;
        return reads === 1 ? response(payload([[service], []])) : readGate.promise;
      });
      render(<TimeGridDays date="2026-11-02" dayCount={7} />);
      await screen.findByText('Synthetic Customer');
      await drag();
      let settled = false;
      await act(async () => { modal.props.onConfirm({ notificationType: 'none', scope: 'this_only' }).then(() => { settled = true; }); });
      await waitFor(() => expect(settled).toBe(true));
      expect(modal.props.open).toBe(false);
      expect(screen.getByRole('status')).toHaveTextContent('Refreshing…');
      await act(async () => { readGate.resolve(response(payload([[], [movedService]]))); });
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
    });

    it('a late POST response does not promote the old week into the new one', async () => {
      const postGate = deferred();
      const view = await start({ postGate });

      view.rerender(<TimeGridDays date="2026-11-09" dayCount={7} />);
      await screen.findByText('Next Week Customer');
      await act(async () => { postGate.resolve(); });

      expect(screen.getByText('Next Week Customer')).toBeInTheDocument();
      expect(screen.queryByText('Synthetic Customer')).not.toBeInTheDocument();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(modal.props.open).toBe(false);
    });
  });
});


describe('TimeGridDays drop on the unassigned strip', () => {
  afterEach(() => localStorage.removeItem('waves_admin_user'));

  it.each([
    ['admin', false],
    ['technician', true], // the server refuses a technician's unassign
  ])('for a login with the role %s, disabled is %s', async (role, disabled) => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'staff-1', role }));
    fetch.mockResolvedValue(response(week('2026-07-13', 'Rail Customer')));
    render(<TimeGridDays date="2026-07-13" />);
    await screen.findByText(/Rail Customer/);
    expect(dnd.drops['rail-unassigned'].disabled).toBe(disabled);
  });
});
