// @vitest-environment jsdom
import React, { useState } from 'react';
import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import DaySwipe, { dayBeside } from './DaySwipe';
import PageSwipe from '../admin/PageSwipe';
import { HoldUntilFresh } from '../../hooks/usePhoneListReturn';
import { forgetLastLists, keepLastList } from '../../lib/adminReadCache';

const day = (date, name) => ({ date, services: [{ id: date, customerName: name, technicianId: 't1' }], technicians: [], weather: { temp: 70 } });
const List = ({ date, services, held, dayWeather, reminders = [], onEdit }) => (
  <HoldUntilFresh held={held}>
    <button onClick={() => onEdit(date)}>{services[0].customerName}</button>
    <span data-testid={`weather-${date}`}>{dayWeather?.weatherTemp}</span>
    <div style={{ overflowX: 'auto' }} data-testid={`row-${date}`}>Buttons</div>
    <ul>{reminders.map((r) => <li key={r.id}>{r.title}</li>)}</ul>
    <input aria-label={`Note ${date}`} />
  </HoldUntilFresh>
);
const picked = vi.fn();
const warmDay = vi.fn();
const onEdit = vi.fn();

function Page({ held = false }) {
  const [date, setDate] = useState('2026-12-24');
  return (
    <DaySwipe date={date} fresh={!held} onSelect={(next) => { picked(next); setDate(next); }} warmDay={warmDay}
      stopScope="mine" verifiedRole="admin" staffId="t1">
      <List date={date} services={day(date, `Visit on ${date}`).services} held={held} onEdit={onEdit}
        reminders={[{ id: 'r1', title: 'Reminder of the open day', status: 'active' }]} />
    </DaySwipe>
  );
}

const at = (x, y) => ({ touches: [{ clientX: x, clientY: y }] });
function send(type, target, touches, timeStamp) {
  const event = createEvent[type](target, { ...touches, cancelable: true });
  Object.defineProperty(event, 'timeStamp', { value: timeStamp });
  fireEvent(target, event);
  return event;
}
function drag(target, from, to) {
  send('touchStart', target, at(...from), 1000);
  return send('touchMove', target, at(...to), 1050);
}
// `after`: how long the finger was down. A slow one counts by distance only.
function release(target, after = 5000) {
  send('touchEnd', target, { touches: [] }, 1000 + after);
  act(() => vi.advanceTimersByTime(200));
}
const visit = () => screen.getByRole('button', { name: /Visit on/ });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('innerWidth', 390);
  localStorage.setItem('waves_admin_token', 'fixture');
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(358);
  vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function width() { return this.dataset.testid?.startsWith('row-') ? 600 : 358; });
});
afterEach(() => { cleanup(); forgetLastLists(); localStorage.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.clearAllMocks(); });

it('steps a day over month, year and clock-change ends', () => {
  expect(dayBeside('2026-12-31', 1)).toBe('2027-01-01');
  expect(dayBeside('2027-01-01', -1)).toBe('2026-12-31');
  expect(dayBeside('2026-11-01', 1)).toBe('2026-11-02');
  expect(dayBeside('2026-11-01', -1)).toBe('2026-10-31');
  expect(dayBeside('2027-03-14', 1)).toBe('2027-03-15');
  expect(dayBeside('2027-03-14', -1)).toBe('2027-03-13');
});

it('shows the next day beside a left swipe and opens it on release', () => {
  keepLastList('day:2026-12-25', day('2026-12-25', 'Casey Sample'));
  render(<Page />);
  expect(drag(visit(), [300, 300], [120, 305]).defaultPrevented).toBe(true);
  const beside = screen.getByTestId('day-beside');
  expect(beside.textContent).toContain('Casey Sample');
  expect(screen.getByTestId('weather-2026-12-25').textContent).toBe('70');
  expect(beside.getAttribute('aria-hidden')).toBe('true');
  expect(beside.hasAttribute('inert')).toBe(true);
  expect(picked).not.toHaveBeenCalled();
  release(visit());
  expect(picked.mock.calls).toEqual([['2026-12-25']]);
  expect(screen.queryByTestId('day-beside')).toBeNull();
  expect(visit().closest('.relative').style.transform).toBe('');
});

it("shows that day's own active reminders, never the open day's", () => {
  keepLastList('day:2026-12-25', { ...day('2026-12-25', 'Casey Sample'), calendarReminders: [
    { id: 'r2', title: 'Call the supplier', status: 'active' }, { id: 'r3', title: 'Finished one', status: 'completed' },
  ] });
  render(<Page />);
  drag(visit(), [300, 300], [120, 300]);
  const { textContent } = screen.getByTestId('day-beside');
  expect(textContent).toContain('Call the supplier');
  expect(textContent).not.toContain('Finished one');
  expect(textContent).not.toContain('Reminder of the open day');
});

it('opens the day before on a right swipe, and says when that day is not here yet', () => {
  render(<Page />);
  drag(visit(), [80, 300], [280, 300]);
  expect(screen.getByTestId('day-beside').textContent).toContain('Loading schedule…');
  release(visit());
  expect(picked.mock.calls).toEqual([['2026-12-23']]);
});

it('slides back after a short swipe or a cancelled one', () => {
  render(<Page />);
  drag(visit(), [300, 300], [240, 300]);
  release(visit());
  drag(visit(), [300, 300], [100, 300]);
  fireEvent.touchCancel(visit());
  act(() => vi.advanceTimersByTime(200));
  expect(picked).not.toHaveBeenCalled();
  expect(screen.queryByTestId('day-beside')).toBeNull();
});

it('takes a quick flick as a swipe', () => {
  render(<Page />);
  drag(visit(), [300, 300], [240, 300]);
  release(visit(), 100);
  expect(picked.mock.calls).toEqual([['2026-12-25']]);
});

it.each([
  ['an up or down scroll', () => visit(), [300, 300], [270, 200]],
  ['a button row that slides itself', () => screen.getByTestId('row-2026-12-24'), [300, 300], [100, 300]],
  ['a field', () => screen.getByLabelText('Note 2026-12-24'), [300, 300], [100, 300]],
  ['the edge of the screen, where an iPhone swipes back', () => visit(), [6, 300], [250, 300]],
])('leaves %s alone', (_, target, from, to) => {
  render(<Page />);
  expect(drag(target(), from, to).defaultPrevented).toBe(false);
  release(target());
  expect(picked).not.toHaveBeenCalled();
});

it('swipes on from a day that is still updating, while its buttons stay locked', () => {
  render(<Page held />);
  fireEvent.click(visit());
  expect(onEdit).not.toHaveBeenCalled();
  drag(visit(), [300, 300], [100, 300]);
  release(visit());
  expect(picked.mock.calls).toEqual([['2026-12-25']]);
});

it('changes only the day on a page that swipes too', () => {
  const openSection = vi.fn();
  render(<PageSwipe sections={['schedule', 'truck']} active="schedule" onSelect={openSection}><Page /></PageSwipe>);
  drag(visit(), [300, 300], [100, 300]);
  release(visit());
  expect(picked.mock.calls).toEqual([['2026-12-25']]);
  expect(openSection).not.toHaveBeenCalled();
});

it('loads the days on both sides once this one is fresh', () => {
  const { unmount } = render(<Page held />);
  act(() => vi.advanceTimersByTime(1000));
  expect(warmDay).not.toHaveBeenCalled();
  unmount();
  render(<Page />);
  act(() => vi.advanceTimersByTime(1000));
  expect(warmDay.mock.calls).toEqual([['2026-12-25'], ['2026-12-23']]);
});
