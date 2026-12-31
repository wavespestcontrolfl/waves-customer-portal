// @vitest-environment jsdom
// Linked jobs in the Reschedule window (owner 2026-12-30): two equal buttons, no default, and what stays when both go.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import RescheduleDialogView from './RescheduleDialogView';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const base = {
  service: { id: 'lawn', customerName: 'Fixture Customer', serviceType: 'Lawn Care', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:00', technicianId: 'tech-1' },
  reason: 'customer_request', setReason: vi.fn(), notes: '', setNotes: vi.fn(), notificationType: 'none', setNotificationType: vi.fn(),
  locked: false, setLocked: vi.fn(), sending: false, seriesConfirm: null, reasons: [{ value: 'customer_request', label: 'Customer request' }],
  manualDate: '2035-01-02', setManualDate: vi.fn(), manualTime: '10:00', setManualTime: vi.fn(), durationMinutes: 60,
  handleManualReschedule: vi.fn(), handleMoveBoth: vi.fn(), manualConflicts: [], manualAvailability: null, onClose: vi.fn(),
};
const together = { stamp: 's', jobs: [{ id: 'lawn', service: 'Lawn Care', start: '08:00' }, { id: 'pest', service: 'Pest Control', start: '09:00', plan: true }] };

it('offers both or only this one, each its own action', () => {
  render(<RescheduleDialogView {...base} linked={{ together }} />);
  expect(screen.getByText('Linked with Pest Control, 9 AM')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Move both' }));
  expect(base.handleMoveBoth).toHaveBeenCalledTimes(1);
  expect(base.handleManualReschedule).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Move lawn only' }));
  expect(base.handleManualReschedule).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(/later visits/)).toBeNull();
});

it('says later visits stay only when the date changes', () => {
  render(<RescheduleDialogView {...base} manualDate="2035-01-03" linked={{ together }} />);
  expect(screen.getByText('Move both leaves later visits where they are.')).toBeInTheDocument();
});

it('keeps the one button without linked jobs, and waits until that is known', () => {
  const { rerender } = render(<RescheduleDialogView {...base} linked={{ checking: true }} />);
  expect(screen.getByRole('button', { name: 'Reschedule' })).toBeDisabled();
  rerender(<RescheduleDialogView {...base} linked={{ together: null }} />);
  expect(screen.getByRole('button', { name: 'Reschedule' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /^Move/ })).toBeNull();
});
