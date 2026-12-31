// @vitest-environment jsdom
// Route check on saves: a bulk reschedule's route-check results come back as
// `routeWarnings` ([{ id, warning }]), apart from `overlapWarnings`. The list shows the
// route text on its own line and never counts a route result as an overlap.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ScheduleListView from './ScheduleListView';

const ROWS = [
  { id: 'svc-a', customerName: 'Pat Plan', serviceType: 'Pest Control', scheduledDate: '2026-09-10', status: 'confirmed', isRecurring: false },
  { id: 'svc-b', customerName: 'Sam Once', serviceType: 'Flea Treatment', scheduledDate: '2026-09-11', status: 'confirmed', isRecurring: false },
];
const ROUTE_TEXT = "The route on 2099-01-15 cannot keep every promised arrival window with the planned service and driving times. Review the stop order or choose another window.";
let bulkResponse;
import ScheduleSaveNotice, { clearScheduleSaveNotices } from './ScheduleSaveNotice';

function warnings() {
  const notices = within(screen.getByLabelText('Schedule save notices')).getByRole('status').querySelectorAll('[data-schedule-notice]');
  return [...notices].map((notice) => [...notice.querySelectorAll('p, li')].map((line) => line.textContent).join('\n'));
}

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  global.fetch = vi.fn((url) => {
    if (String(url).includes('/admin/schedule/list')) {
      return Promise.resolve({ ok: true, json: async () => ({ services: ROWS, total: ROWS.length }) });
    }
    return Promise.resolve({ ok: true, json: async () => bulkResponse });
  });
});
afterEach(() => { cleanup(); clearScheduleSaveNotices(); vi.restoreAllMocks(); });

async function reschedule(notify = 'none') {
  render(<ScheduleSaveNotice />);
  const { container } = render(<ScheduleListView technicians={[]} />);
  await screen.findByText('Pat Plan');
  const boxes = screen.getAllByRole('switch');
  fireEvent.click(boxes[1]);
  fireEvent.click(boxes[2]);
  fireEvent.change(screen.getByDisplayValue('Choose action…'), { target: { value: 'reschedule' } });
  // The bulk bar's date box is the last date input (the filters' From/To come first).
  const dates = container.querySelectorAll('input[type="date"]');
  fireEvent.change(dates[dates.length - 1], { target: { value: '2099-01-15' } });
  fireEvent.change(screen.getByDisplayValue('Don’t send notifications'), { target: { value: notify } });
  fireEvent.click(screen.getByRole('button', { name: 'Reschedule' }));
  await screen.findByLabelText('Schedule save notices');
}

describe('ScheduleListView bulk reschedule — route warnings', () => {
  it('shows the route text on its own, never as an overlap', async () => {
    bulkResponse = {
      updatedCount: 2, failed: [], overlapWarnings: [],
      routeWarnings: [{ id: 'svc-a', warning: ROUTE_TEXT }, { id: 'svc-b', warning: ROUTE_TEXT }],
    };
    await reschedule();
    expect(warnings()).toHaveLength(1);
    const message = warnings()[0];
    expect(message).toContain('Moved. 2 visits have route warnings:');
    expect(message).toContain(ROUTE_TEXT);
    expect(message.split(ROUTE_TEXT)).toHaveLength(2); // one line for a shared text
    expect(message).not.toMatch(/overlap/);
  });

  it('counts a visit once however many route notes it carries', async () => {
    bulkResponse = {
      updatedCount: 1, failed: [], overlapWarnings: [],
      routeWarnings: [{ id: 'svc-a', warning: 'First route note.' }, { id: 'svc-a', warning: 'Second route note.' }],
    };
    await reschedule();
    const message = warnings()[0];
    expect(message).toContain('Moved. 1 visit has route warnings:');
    expect(message).toContain('\nFirst route note.');
    expect(message).toContain('\nSecond route note.');
  });

  it('keeps the overlap line with its own count, beside the route line', async () => {
    bulkResponse = {
      updatedCount: 2, failed: [],
      overlapWarnings: [{ id: 'svc-a', warning: 'Heads up: overlap' }],
      routeWarnings: [{ id: 'svc-a', warning: ROUTE_TEXT }, { id: 'svc-b', warning: ROUTE_TEXT }],
    };
    await reschedule();
    expect(warnings()).toHaveLength(2);
    expect(warnings()[0]).toBe('Moved. 1 visit overlaps another appointment.');
    expect(warnings()[1]).toContain('2 visits have route warnings:');
  });

  it('lists refused rows and customers who were not texted as separate lines', async () => {
    bulkResponse = {
      updatedCount: 1, failed: [{ id: 'svc-b', reason: 'Visit is already completed.' }],
      notificationFailures: [{ id: 'svc-a', reason: 'No mobile number on file.' }],
    };
    await reschedule('text');
    expect(warnings()).toEqual([
      'Rescheduled. 1 customer was not texted:\nNo mobile number on file.',
      '1 updated, 1 not updated:\nVisit is already completed.',
    ]);
  });

  it('gate off (no routeWarnings key): only the overlap line, exactly as before', async () => {
    bulkResponse = { updatedCount: 1, failed: [], overlapWarnings: [{ id: 'svc-a', warning: 'Heads up: overlap' }] };
    await reschedule();
    expect(warnings()).toHaveLength(1);
    expect(warnings()[0]).toBe('Moved. 1 visit overlaps another appointment.');
  });
});
