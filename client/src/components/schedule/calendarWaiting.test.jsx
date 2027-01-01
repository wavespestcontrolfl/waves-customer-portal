// @vitest-environment jsdom
// The week and month grids keep their place while they are read (owner 2026-12-29: the Schedule jumps).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';
import { MonthViewV2 } from './CalendarViewsV2';
import TimeGridDays from './TimeGridDays';
import { blankMonth, blankWeek } from './calendarWaiting';

const dnd = vi.hoisted(() => ({ props: null }));
const modal = vi.hoisted(() => ({ props: null }));
vi.mock('@dnd-kit/core', () => ({
  DndContext: (props) => { dnd.props = props; return <div>{props.children}</div>; },
  PointerSensor: function PointerSensor() {},
  useSensor: () => ({}),
  useSensors: () => [],
  useDndContext: () => ({ active: null }),
  useDraggable: () => ({ attributes: {}, listeners: {}, setNodeRef: vi.fn(), transform: null, isDragging: false }),
  useDroppable: () => ({ setNodeRef: vi.fn(), isOver: false }),
  pointerWithin: vi.fn(),
}));
vi.mock('./RescheduleConfirmModal', () => ({ default: (props) => { modal.props = props; return null; } }));

const visit = (customerName) => ({ id: customerName, customerName, status: 'confirmed', windowStart: '08:00', windowEnd: '09:00', technicianId: 'tech-1', technicianName: 'Alex Tech' });
const withVisit = (days, date, name) => days.map((day) => ({ ...day, waiting: undefined, services: name && day.date === date ? [visit(name)] : [], count: name && day.date === date ? 1 : 0 }));
const week = (monday, name) => ({ startDate: monday, days: withVisit(blankWeek(monday), monday, name) });
const month = (yearMonth, date, name) => {
  const { weeks } = blankMonth(yearMonth);
  return { yearMonth, weeks: weeks.map((days) => withVisit(days, date, name)), summary: { totalServices: 1, completed: 0, pending: 1, uniqueCustomers: 1, byCategory: {} } };
};

// Every read waits in `asked` until the test answers it.
let asked;
const answer = (value) => act(async () => { asked.shift().resolve({ ok: true, status: 200, json: async () => value }); });
const refuse = (status) => act(async () => { asked.shift().resolve({ ok: false, status, statusText: 'No', text: async () => '' }); });
const drop = (name, date) => act(async () => dnd.props.onDragEnd({
  active: { data: { current: { service: visit(name) } } }, over: { data: { current: { date, slotMin: 600 } } },
}));

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  asked = [];
  vi.stubGlobal('fetch', vi.fn((url) => (/\/(week|month)\?|\/reschedule/.test(String(url))
    ? new Promise((resolve) => { asked.push({ url: String(url), resolve }); })
    : Promise.resolve({ ok: true, status: 200, json: async () => ({}) }))));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); _resetAdminReadCacheForTests(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

it('draws the days of a week and a month before they are read', () => {
  expect(blankWeek('2026-12-28').map((day) => `${day.dayOfWeek} ${day.date}`)).toEqual([
    'Mon 2026-12-28', 'Tue 2026-12-29', 'Wed 2026-12-30', 'Thu 2026-12-31', 'Fri 2027-01-01', 'Sat 2027-01-02', 'Sun 2027-01-03']);
  const ends = (yearMonth) => { const { weeks } = blankMonth(yearMonth); return [weeks.length, weeks[0][0].date, weeks.at(-1)[6].date]; };
  expect(ends('2026-02')).toEqual([4, '2026-02-01', '2026-02-28']);
  expect(ends('2026-05')).toEqual([6, '2026-04-26', '2026-06-06']);
  expect(blankMonth('2026-05').weeks[0].filter((day) => day.isCurrentMonth).map((day) => day.dayNum)).toEqual([1, 2]);
});

it('draws the week grid at once, with no counts, and fills it when the server answers', async () => {
  render(<TimeGridDays date="2026-07-15" dayCount={7} />);
  expect(screen.getByText(/^Mon /)).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Loading…');
  expect(screen.queryByText('0')).not.toBeInTheDocument();
  await answer(week('2026-07-13', 'Pat Sample'));
  expect(screen.getByText('Pat Sample')).toBeInTheDocument();
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
});

it('keeps the visits on screen, locked, while the same week is read again', async () => {
  const onEdit = vi.fn();
  const { rerender } = render(<TimeGridDays date="2026-07-15" onEdit={onEdit} />);
  await answer(week('2026-07-13', 'Pat Sample'));
  rerender(<TimeGridDays date="2026-07-15" onEdit={onEdit} refreshKey={1} />);
  expect(screen.getByRole('status')).toHaveTextContent('Updating…');
  fireEvent.click(screen.getByTitle(/Pat Sample/));
  expect(onEdit).not.toHaveBeenCalled();
  await drop('Pat Sample', '2026-07-14');
  expect(modal.props.open).toBe(false);
  await answer(week('2026-07-13', 'Sam Sample'));
  expect(screen.queryByText('Pat Sample')).not.toBeInTheDocument();
  fireEvent.click(screen.getByTitle(/Sam Sample/));
  expect(onEdit).toHaveBeenCalled();
});

it('never shows one week under another, and shows a week seen before at once', async () => {
  const { rerender } = render(<TimeGridDays date="2026-07-15" />);
  await answer(week('2026-07-13', 'Pat Sample'));
  rerender(<TimeGridDays date="2026-07-22" />);
  expect(screen.queryByText('Pat Sample')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Loading…');
  await answer(week('2026-07-20', 'Sam Sample'));
  rerender(<TimeGridDays date="2026-07-15" />);
  expect(screen.getByText('Pat Sample')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Updating…');
});

it('draws the month at once and keeps its visits, locked, while it is read again', async () => {
  const onDateClick = vi.fn();
  const { rerender } = render(<MonthViewV2 date="2026-07-15" onDateClick={onDateClick} />);
  expect(screen.getByText('Wed')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Loading…');
  await answer(month('2026-07', '2026-07-15', 'Pat Sample'));
  expect(screen.getByText('Pat Sample')).toBeInTheDocument();
  rerender(<MonthViewV2 date="2026-07-15" onDateClick={onDateClick} refreshKey={1} />);
  fireEvent.click(screen.getByText('visit', { selector: '.sr-only' }));
  expect(onDateClick).not.toHaveBeenCalled();
  expect(screen.getByRole('status')).toHaveTextContent('Updating…');
  rerender(<MonthViewV2 date="2026-08-15" onDateClick={onDateClick} refreshKey={1} />);
  expect(screen.queryByText('Pat Sample')).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Loading…');
});

it('says a month could not be read, and reads it again', async () => {
  render(<MonthViewV2 date="2026-07-15" />);
  await refuse(503);
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(screen.getByRole('status')).toHaveTextContent('Loading…');
  await answer(month('2026-07', '2026-07-15', 'Pat Sample'));
  expect(screen.getByText('Pat Sample')).toBeInTheDocument();
});

it('leaves a moved visit where it was dropped until the month is read again', async () => {
  render(<MonthViewV2 date="2026-07-15" />);
  await answer(month('2026-07', '2026-07-15', 'Pat Sample'));
  const dayOf = () => screen.getByText('Pat Sample').closest('[role="button"][tabindex="0"].min-h-\\[120px\\]').textContent;
  await drop('Pat Sample', '2026-07-17');
  expect(dayOf()).toMatch(/^17/);
  await act(async () => { void modal.props.onConfirm({ notificationType: 'none', scope: 'this_only' }); });
  await answer({ success: true });
  expect(asked).toHaveLength(1);
  expect(dayOf()).toMatch(/^17/);
  await answer(month('2026-07', '2026-07-17', 'Pat Sample'));
  expect(dayOf()).toMatch(/^17/);
  expect(modal.props.open).toBe(false);
});
