// @vitest-environment jsdom
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import AvailabilityStrip, { stripCoversRouteWarning, fmtHour } from './AvailabilityStrip';

afterEach(cleanup);

const hour = (date, start, detourMinutes, over = {}) => ({
  date, start, end: `${String(Number(start.slice(0, 2)) + 1).padStart(2, '0')}:00`, detourMinutes,
  technicianId: 't1', technicianName: 'Fixture Tech', rainTier: null, ...over,
});
const DAYS = [
  { date: '2035-01-02', status: 'open', hours: [hour('2035-01-02', '09:00', 11)] },
];
const openTimesAnswer = (over = {}) => ({
  pickedDate: '2035-01-02',
  openTimes: { from: '2035-01-02', to: '2035-01-29' },
  days: DAYS,
  best: null,
  picked: null,
  ...over,
});

describe('labels', () => {
  it('drops :00 from on-the-hour times', () => {
    expect(fmtHour('14:00')).toBe('2 PM');
    expect(fmtHour('09:15:00')).toBe('9:15 AM');
  });
});

describe('stripCoversRouteWarning', () => {
  it('covers the route warning when openTimes or stale is set', () => {
    expect(stripCoversRouteWarning(null)).toBe(false);
    expect(stripCoversRouteWarning({})).toBe(false);
    expect(stripCoversRouteWarning({ stale: true })).toBe(true);
    expect(stripCoversRouteWarning(openTimesAnswer())).toBe(true);
  });
});

describe('AvailabilityStrip', () => {
  it('renders nothing without an open-times answer', () => {
    const { container } = render(<AvailabilityStrip availability={null} currentDate="2035-01-02" currentStart="14:00" />);
    expect(container.firstChild).toBeNull();
  });

  it('delegates to OpenTimesBox when openTimes is present', () => {
    render(<AvailabilityStrip availability={openTimesAnswer()} currentDate="2035-01-02" currentStart="09:00" onPick={() => {}} />);
    expect(screen.getByTestId('open-times-box')).toBeTruthy();
  });
});
