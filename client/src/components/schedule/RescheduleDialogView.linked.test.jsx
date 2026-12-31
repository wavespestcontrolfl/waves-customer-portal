// @vitest-environment jsdom
// Linked jobs in the Reschedule window (owner 2026-12-30): two equal buttons, no default, and what stays when both go.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../lib/adminFetch';
import { shownSlot, useLinkedJobs } from './linkedJobs';
import RescheduleDialogView from './RescheduleDialogView';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));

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
  const { rerender } = render(<RescheduleDialogView {...base} linked={{ hold: true }} />);
  expect(screen.getByRole('button', { name: 'Reschedule' })).toBeDisabled();
  rerender(<RescheduleDialogView {...base} linked={{ together: null }} />);
  expect(screen.getByRole('button', { name: 'Reschedule' })).toBeEnabled();
  expect(screen.queryByRole('button', { name: /^Move/ })).toBeNull();
});

it('stops when the visit itself is no longer where the window shows it, not when only the other job changed', async () => {
  const answer = (lawn, pest) => adminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ together: { ...together, day: '2035-01-02', jobs: [{ ...together.jobs[0], start: lawn }, { ...together.jobs[1], start: pest }] } }) });
  answer('08:00', '09:00');
  const { result } = renderHook(() => useLinkedJobs('lawn', 'move-together'));
  await waitFor(() => expect(result.current.together).toBeTruthy());
  answer('08:00', '11:00');
  act(() => result.current.refused({ code: 'jobs_changed' }));
  await waitFor(() => expect(result.current.together?.jobs[1].start).toBe('11:00'));
  expect(result.current.moved).toBe(false);
  answer('09:00', '11:00');
  act(() => result.current.refused({ code: 'jobs_changed' }));
  await waitFor(() => expect(result.current.moved).toBe(true));
  render(<RescheduleDialogView {...base} linked={result.current} />);
  expect(screen.getByRole('alert')).toHaveTextContent('These jobs changed. Close this and open it again.');
  expect(screen.getByRole('button', { name: 'Move both' })).toBeDisabled();
  adminFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ together: null }) });
  act(() => result.current.refused({ code: 'jobs_changed' }));
  await waitFor(() => expect(result.current.together).toBeNull());
  expect(result.current.hold).toBe(true);
});

it('stops at once when the first answer already differs from the visit on screen', async () => {
  adminFetch.mockResolvedValue({ ok: true, json: async () => ({ together: { ...together, day: '2035-01-02' } }) });
  const same = renderHook(() => useLinkedJobs('lawn', 'move-together', shownSlot({ scheduledDate: '2035-01-02T00:00:00.000Z', windowStart: '08:00:00' })));
  await waitFor(() => expect(same.result.current.together).toBeTruthy());
  expect(same.result.current.hold).toBe(false);
  const old = renderHook(() => useLinkedJobs('lawn', 'move-together', shownSlot({ scheduledDate: '2035-01-02', windowStart: '07:00' })));
  await waitFor(() => expect(old.result.current.moved).toBe(true));
});

it('Retry after a failed check never blocks a visit with no linked jobs; a failed check after a refusal does', async () => {
  const none = { ok: true, json: async () => ({ together: null }) };
  adminFetch.mockReset();
  adminFetch.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(none).mockResolvedValueOnce({ ok: false });
  const { result } = renderHook(() => useLinkedJobs('lawn', 'move-together', '2035-01-02 08:00'));
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.hold).toBe(false);
  act(() => result.current.recheck());
  await waitFor(() => expect(result.current.together).toBeNull());
  expect(result.current.hold).toBe(false);
  act(() => result.current.refused({ code: 'jobs_changed' }));
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.hold).toBe(true);
});
