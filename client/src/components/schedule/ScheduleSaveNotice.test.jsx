// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import ScheduleSaveNotice, { clearScheduleSaveNotices, showScheduleSaveNotice } from './ScheduleSaveNotice';
import { reloadHoldName } from '../../lib/reloadHolds';

afterEach(cleanup);

describe('ScheduleSaveNotice', () => {
  it('keeps every save event, including two with identical text, until dismissed (Codex #4091 P2)', () => {
    render(<ScheduleSaveNotice />);
    expect(screen.queryByRole('status')).toBeNull();
    act(() => {
      showScheduleSaveNotice('Moved.\n\nOverlaps another visit at 9:00.');
      showScheduleSaveNotice('Moved.\n\nOverlaps another visit at 9:00.');
      showScheduleSaveNotice('Saved.');
    });
    const notices = screen.getByRole('status').querySelectorAll('[data-schedule-notice]');
    expect(notices).toHaveLength(3);
    expect([...notices].map((notice) => [...notice.querySelectorAll('p, li')].map((line) => line.textContent))).toEqual([
      ['Moved.', 'Overlaps another visit at 9:00.'], ['Moved.', 'Overlaps another visit at 9:00.'], ['Saved.'],
    ]);
    // An open notice holds the automatic reload of an out-of-date tab.
    expect(reloadHoldName()).toBe('schedule-notice');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    expect(reloadHoldName()).toBeNull();
    act(() => showScheduleSaveNotice('Saved.'));
    expect(screen.getByRole('status').querySelectorAll('[data-schedule-notice]')).toHaveLength(1);
  });

  it('clears undismissed notices at the session boundary so the next account does not inherit them (Codex #4091 P2)', () => {
    render(<ScheduleSaveNotice />);
    act(() => showScheduleSaveNotice('Moved.\n\nSMS to the customer failed.'));
    expect(screen.getByRole('status')).toBeTruthy();
    act(() => clearScheduleSaveNotices());
    expect(screen.queryByRole('status')).toBeNull();
    act(() => showScheduleSaveNotice('Saved.'));
    expect(screen.getByRole('status').querySelectorAll('[data-schedule-notice]')).toHaveLength(1);
  });
});
