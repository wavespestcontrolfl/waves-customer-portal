// @vitest-environment jsdom
// Linked jobs in the calendar's drag window (owner 2026-12-30): the same two equal buttons as Reschedule.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../lib/adminFetch';
import RescheduleConfirmModal from './RescheduleConfirmModal';

vi.mock('../../lib/adminFetch', () => ({ adminFetch: vi.fn() }));
vi.mock('./useSlotConflicts', () => ({ useSlotConflicts: () => ({ conflicts: [] }) }));
vi.mock('./useBestTimes', () => ({ useBestTimes: () => ({}) }));

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

const together = {
  stamp: 's', day: '2035-01-02',
  jobs: [{ id: 'lawn', service: 'Lawn Care', start: '08:00' }, { id: 'pest', service: 'Pest Control', start: '09:00', plan: true }],
};
const answer = (body) => adminFetch.mockResolvedValue({ ok: true, json: async () => ({ together: body }) });
const service = { id: 'lawn', customerAskedTime: false, scheduledDate: '2035-01-02', windowStart: '08:00' };
let onCancel;
function drag(props = {}) {
  const onConfirm = vi.fn(async () => {});
  onCancel = vi.fn();
  render(<RescheduleConfirmModal open customerName="Fixture Customer" fromDate="2035-01-02" fromMinutes={480} toDate="2035-01-03" toMinutes={600}
    toWindow="10:00-11:00" service={service} durationMinutes={60} onConfirm={onConfirm} onCancel={onCancel} {...props} />);
  return onConfirm;
}

it('a drag to a new time offers both or only this one, and only "both" carries the linked jobs', async () => {
  answer(together);
  const onConfirm = drag();
  const both = await screen.findByRole('button', { name: 'Move both' });
  expect(screen.queryByRole('button', { name: 'Reschedule' })).toBeNull();
  expect(screen.getByText('Linked with Pest Control, 9 AM')).toBeInTheDocument();
  expect(screen.getByText('Move both leaves later visits where they are.')).toBeInTheDocument();
  await waitFor(() => expect(both).toBeEnabled());
  fireEvent.click(both);
  await waitFor(() => expect(onConfirm).toHaveBeenCalledWith(expect.objectContaining({ stamp: 's', scope: 'this_only' })));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Move lawn only' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: 'Move lawn only' }));
  await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(2));
  expect(onConfirm.mock.calls[1][0]).not.toHaveProperty('stamp');
});

it('the later visits a plan move takes along are said of the button that moves them', async () => {
  const preview = { enabled: true, collective: true, movableCount: 4, deltaDays: 1, occurrenceIds: ['lawn', 'l2', 'l3', 'l4'] };
  answer(together);
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => preview })));
  drag({ isRecurring: true });
  await waitFor(() => expect(screen.getByTestId('series-move-notice')).toHaveTextContent(/^Move lawn only: Moves this visit and 3 later visits/));
  expect(screen.getByText('Move both leaves later visits where they are.')).toBeInTheDocument();
});

it('another technician at the same hour stays one job and asks nothing', async () => {
  answer(together);
  drag({ toDate: '2035-01-02', toMinutes: 480, toWindow: '08:00-09:00', technicianChange: { fromName: 'A', toName: 'B' } });
  expect(screen.getByRole('button', { name: 'Reschedule' })).toBeEnabled();
  expect(adminFetch.mock.calls.some(([url]) => url.includes('move-together'))).toBe(false);
});

it('a job that is no longer where it was dragged from saves nothing, and closing reads the calendar again', async () => {
  answer({ ...together, jobs: [{ ...together.jobs[0], start: '11:00' }, together.jobs[1]] });
  drag();
  expect(await screen.findByText('These jobs changed. Close this and open it again.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Move both' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onCancel).toHaveBeenCalledWith(true);
});
