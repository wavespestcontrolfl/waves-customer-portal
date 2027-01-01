// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { RepeatFields } from './RepeatFields';

afterEach(cleanup);
const base = {
  on: true, locked: false, setOn: vi.fn(), frequencies: [{ value: 'quarterly', label: 'Quarterly' }, { value: 'custom', label: 'Custom' }, { value: 'monthly_nth_weekday', label: 'Nth' }],
  frequency: 'quarterly', setFrequency: vi.fn(), lengthShown: true, ongoing: true, setOngoing: vi.fn(), count: 4, setCount: vi.fn(),
  existing: false, countLoading: false, countHint: null, nth: 3, setNth: vi.fn(), weekday: 3, setWeekday: vi.fn(),
  intervalDays: 30, setIntervalDays: vi.fn(), weekendRule: 'allow', setWeekendRule: vi.fn(), dates: ['Jan 1', 'Apr 2'],
};
const show = (props) => { cleanup(); render(<RepeatFields {...base} {...props} />); };
const dates = () => screen.getByTestId('repeat-dates').textContent;

it('the dates are one line that says how the plan ends, unless End repeating already does', () => {
  show();
  expect(dates()).toBe('Jan 1, Apr 2');
  show({ lengthShown: false });
  expect(dates()).toBe('Jan 1, Apr 2, then keeps repeating');
  show({ ongoing: false });
  expect(dates()).toBe('Jan 1, Apr 2, then the plan ends');
  show({ ongoing: false, count: 9 });
  expect(dates()).toBe('Jan 1, Apr 2, +3 more');
});

it('shows only the fields the choice needs, and hands back numbers', () => {
  const setOngoing = vi.fn(), setCount = vi.fn(), setWeekday = vi.fn(), setIntervalDays = vi.fn();
  show({ setOngoing });
  expect(screen.queryByLabelText('Count')).toBeNull();
  fireEvent.change(screen.getByLabelText('End repeating'), { target: { value: 'count' } });
  expect(setOngoing).toHaveBeenCalledWith(false);
  show({ ongoing: false, existing: true, setCount, countHint: 'Cancels the 2 furthest-out visits.' });
  const left = screen.getByLabelText('Visits left (this one included)');
  expect(left).toHaveAccessibleDescription('Cancels the 2 furthest-out visits.');
  fireEvent.change(left, { target: { value: '2' } });
  expect(setCount).toHaveBeenCalledWith(2);
  show({ frequency: 'monthly_nth_weekday', setWeekday });
  fireEvent.change(screen.getByLabelText('Weekday'), { target: { value: '5' } });
  expect(setWeekday).toHaveBeenCalledWith(5);
  show({ frequency: 'custom', setIntervalDays });
  fireEvent.change(screen.getByLabelText('Days between visits'), { target: { value: '45' } });
  expect(setIntervalDays).toHaveBeenCalledWith(45);
  show({ on: false });
  expect(screen.queryByLabelText('How often')).toBeNull();
});
