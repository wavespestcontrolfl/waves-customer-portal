// @vitest-environment jsdom
// The Reschedule window: the date, the start time and the open times show as soon as it opens.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

it('opens on the fields and the best times, with nothing to unfold', () => {
  render(<RescheduleDialogView {...baseProps} manualAvailability={openTimes} />);
  expect(screen.getByLabelText('Date')).toHaveValue('2035-01-02');
  expect(screen.getByLabelText('Start time')).toHaveValue('08:00');
  expect(screen.getByText('Best and closest')).toBeInTheDocument();
  expect(screen.queryByText(/Suggested dates|Pick Custom Date/)).not.toBeInTheDocument();
});

it('a tapped time fills the date and start time and moves nothing', () => {
  render(<RescheduleDialogView {...baseProps} manualAvailability={openTimes} />);
  fireEvent.click(screen.getAllByTestId('open-time-row')[0]);
  expect(baseProps.setManualDate).toHaveBeenCalledWith('2035-01-04');
  expect(baseProps.setManualTime).toHaveBeenCalledWith('13:00');
  expect(baseProps.handleManualReschedule).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Reschedule', exact: true }));
  expect(baseProps.handleManualReschedule).toHaveBeenCalledOnce();
});

it('without open times (no technician yet, or the search failed) the fields still move the visit', () => {
  render(<RescheduleDialogView {...baseProps} />);
  expect(screen.queryByTestId('open-times-box')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Reschedule', exact: true })).toBeEnabled();
});

it('waits for the answer when later visits would move too', () => {
  const confirmSeriesMove = vi.fn();
  render(<RescheduleDialogView {...baseProps} confirmSeriesMove={confirmSeriesMove} clearSeriesConfirm={vi.fn()}
    seriesConfirmDate="Thu, Jan 4" seriesConfirm={{ body: { newDate: '2035-01-04' }, preview: { count: 2, moves: [] }, stale: '' }} />);
  expect(screen.getByText('Move to Thu, Jan 4?')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Reschedule', exact: true })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Move visit + later visits' }));
  expect(confirmSeriesMove).toHaveBeenCalledOnce();
});
