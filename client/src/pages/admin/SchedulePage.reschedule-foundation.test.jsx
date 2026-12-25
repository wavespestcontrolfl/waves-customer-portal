// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { RescheduleModal } from './SchedulePage';

const slotCheck = vi.hoisted(() => ({ shiftWarning: undefined }));
vi.mock('../../components/schedule/useSlotConflicts', () => ({ useSlotConflicts: () => ({ conflicts: [], shiftWarning: slotCheck.shiftWarning }) }));
const bestTimes = vi.hoisted(() => ({ args: null }));
vi.mock('../../components/schedule/useBestTimes', () => ({
  useBestTimes: (args) => { bestTimes.args = args; return { pickedByTech: [], availability: undefined }; },
}));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); slotCheck.shiftWarning = undefined; });
const service = { id: 'fixture-visit', customerName: 'Fixture customer', serviceType: 'Pest service', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:30' };

it('keeps the duration and notification choice when rescheduling through labeled fields', async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ options: [] }) }));
  vi.stubGlobal('fetch', fetchMock);
  const onClose = vi.fn(), onRescheduled = vi.fn();
  render(<RescheduleModal service={service} onClose={onClose} onRescheduled={onRescheduled} />);
  const dialog = screen.getByRole('dialog', { name: 'Reschedule service' });
  expect(dialog).toHaveAttribute('data-ui-density', 'comfortable');
  fireEvent.change(screen.getByLabelText('Notes (optional)'), { target: { value: 'Fixture note' } });
  expect(screen.getByRole('button', { name: 'Don\u2019t text' })).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: /Pick Custom Date/ }));
  fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2035-01-03' } });
  fireEvent.change(screen.getByLabelText('Start Time'), { target: { value: '10:00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Reschedule', exact: true }));
  await waitFor(() => expect(onRescheduled).toHaveBeenCalledOnce());
  const write = fetchMock.mock.calls.find(([, options]) => options?.method === 'POST');
  expect(write).toBeTruthy();
  expect(JSON.parse(write[1].body)).toMatchObject({ newDate: '2035-01-03', newWindow: { start: '10:00', end: '11:30' }, reasonText: 'Fixture note', notifyCustomer: false, deriveWindowFromCurrentVisit: true });
  expect(onClose).toHaveBeenCalledOnce();
});

it('cancels without requesting a reschedule', () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ options: [] }) }));
  vi.stubGlobal('fetch', fetchMock);
  const onClose = vi.fn();
  render(<RescheduleModal service={service} onClose={onClose} onRescheduled={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(onClose).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
});

it('the custom picker asks for the open-times box on the visit\'s own route', () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ options: [] }) })));
  render(<RescheduleModal service={{ ...service, technicianId: 'fixture-tech' }} onClose={vi.fn()} onRescheduled={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /Pick Custom Date/ }));
  expect(bestTimes.args).toMatchObject({ technicianId: 'fixture-tech' });
  // The reschedule cannot change the technician: no tech pick.
  expect(bestTimes.args.techPick).toBeFalsy();
});

// GATE_TECH_SHIFT_HOURS (D4): the custom picker shows the shift line of the picked slot.
it('the custom date picker shows the shift line of the picked slot, and nothing without one', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ options: [] }) })));
  render(<RescheduleModal service={service} onClose={vi.fn()} onRescheduled={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /Pick Custom Date/ }));
  expect(screen.queryByTestId('slot-shift-warning')).not.toBeInTheDocument();
  cleanup();
  slotCheck.shiftWarning = "Synthetic Tech's shift is 8:00 AM to 5:00 PM. This visit is outside those hours.";
  render(<RescheduleModal service={service} onClose={vi.fn()} onRescheduled={vi.fn()} />);
  // The line belongs to the custom picker: nothing before it opens.
  expect(screen.queryByTestId('slot-shift-warning')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Pick Custom Date/ }));
  expect(screen.getByTestId('slot-shift-warning')).toHaveTextContent("Synthetic Tech's shift is 8:00 AM to 5:00 PM. This visit is outside those hours.");
});

it('the custom picker starts at the visit\'s own date and time, and that slot moves nothing', async () => {
  const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ options: [] }) }));
  vi.stubGlobal('fetch', fetchMock);
  render(<RescheduleModal service={{ ...service, windowStart: '13:00', windowEnd: '14:00' }} onClose={vi.fn()} onRescheduled={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /Pick Custom Date/ }));
  expect(screen.getByLabelText('Date')).toHaveValue('2035-01-02');
  expect(screen.getByLabelText('Start Time')).toHaveValue('13:00');
  fireEvent.click(screen.getByRole('button', { name: 'Reschedule', exact: true }));
  await screen.findByText('The appointment is already scheduled at that date and time.');
  expect(fetchMock.mock.calls.some(([, options]) => options?.method === 'POST')).toBe(false);
});

it('the custom picker starts at today for a past visit, and at 8 AM for an hour the list does not offer', () => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ options: [] }) })));
  render(<RescheduleModal service={{ ...service, scheduledDate: '2020-01-02', windowStart: '19:00', windowEnd: '20:30' }} onClose={vi.fn()} onRescheduled={vi.fn()} />);
  fireEvent.click(screen.getByRole('button', { name: /Pick Custom Date/ }));
  expect(screen.getByLabelText('Date')).toHaveValue(new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' }));
  expect(screen.getByLabelText('Start Time')).toHaveValue('08:00');
});
