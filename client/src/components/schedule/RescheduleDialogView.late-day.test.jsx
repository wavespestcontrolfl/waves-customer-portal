// @vitest-environment jsdom
// Late days: an open day whose booked stops already arrive late says so in the Reschedule window.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RescheduleDialogView from './RescheduleDialogView';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const baseProps = {
  service: { customerName: 'Fixture Customer', serviceType: 'Pest Control', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:00', technicianId: 'tech-1' },
  reason: 'customer_request', setReason: vi.fn(), notes: '', setNotes: vi.fn(), notificationType: 'none', setNotificationType: vi.fn(),
  locked: false, setLocked: vi.fn(), sending: false, seriesConfirm: null, reasons: [{ value: 'customer_request', label: 'Customer request' }],
  manualDate: '2035-01-02', setManualDate: vi.fn(), manualTime: '08:00', setManualTime: vi.fn(), durationMinutes: 60,
  handleManualReschedule: vi.fn(), manualConflicts: [], manualAvailability: null, onClose: vi.fn(),
};

const hour = (date, start, detourMinutes) => ({ date, start, detourMinutes, driveSource: 'google', technicianId: 'tech-1' });
const openTimes = {
  openTimes: { from: '2035-01-01', to: '2035-01-07' },
  days: [
    { date: '2035-01-03', status: 'open', alreadyLate: true, hours: [{ ...hour('2035-01-03', '10:00', 4), dayAlreadyLate: true }] },
    { date: '2035-01-04', status: 'open', hours: [hour('2035-01-04', '13:00', 2)] },
  ],
};

it('marks only the day the server says already runs late', () => {
  render(<RescheduleDialogView {...baseProps} manualAvailability={openTimes} />);
  const [best, late] = screen.getAllByTestId('open-time-row');
  expect(best).toHaveTextContent('Thu Jan 4');
  expect(best).not.toHaveTextContent('already late');
  expect(late).toHaveTextContent('already late');
});
