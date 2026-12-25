// @vitest-environment jsdom
// Day-only promise part E: the Edit appointment and Reschedule windows. A moving save sends the lock switch
// (pre-filled from the stored choice) as customerAskedTime true or false; the "Told: ..." badge reads the feed's `told`.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditServiceModal, RescheduleModal } from './SchedulePage';

vi.mock('../../components/schedule/useSlotConflicts', () => ({ useSlotConflicts: () => ({ conflicts: [] }) }));
vi.mock('../../components/schedule/useBestTimes', () => ({
  useBestTimes: () => ({ pickedByTech: [], availability: undefined }),
}));

const BASE = { reminder24hOn: true, id: 'fixture-visit', customerId: 'fixture-account', customerName: 'Fixture account', serviceType: 'Pest Control', scheduledDate: '2035-01-02', windowStart: '08:00', windowEnd: '09:00', status: 'confirmed', notes: 'Existing note' };

beforeEach(() => {
  vi.stubGlobal('scrollTo', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => (String(url).endsWith('/reschedule-options') ? { options: [] } : url.endsWith('/admin/discounts') ? [] : {}) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const saves = () => fetch.mock.calls.filter(([url, options]) => options?.method === 'PUT' && String(url).endsWith('/update-details'));

async function saveEdit({ moveTo } = {}) {
  if (moveTo) fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: moveTo } });
  const save = screen.getByRole('button', { name: 'Save', exact: true });
  await waitFor(() => expect(save).toBeEnabled(), { timeout: 3000 });
  fireEvent.click(save);
  await waitFor(() => expect(saves()).toHaveLength(1));
  return JSON.parse(saves()[0][1].body);
}

describe('Edit appointment', () => {

  it('a move keeps the one lock switch, adds the text buttons, and sends the lock as the agreed time', async () => {
    render(<EditServiceModal service={BASE} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Lock from auto-dispatch' })).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Text customer' })).not.toBeInTheDocument();
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: '2035-01-09' } });
    expect(screen.getAllByRole('switch', { name: 'Lock from auto-dispatch' })).toHaveLength(1);
    expect(screen.queryByText(/preview/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Lock from auto-dispatch' }));
    const body = await saveEdit();
    expect(body.customerAskedTime).toBe(true);
    expect(body.notifyCustomer).toBeUndefined();
  });

  it('with the save guard on, a moving save waits for a text choice, and Text customer sends it', async () => {
    render(<EditServiceModal service={{ ...BASE, saveTimePromiseGuard: true }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: '2035-01-09' } });
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(screen.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Text customer' }));
    const body = await saveEdit();
    expect(body).toMatchObject({ notifyCustomer: true, customerAskedTime: false });
  });

  it('Off on a visit held by the asked time releases it without moving the visit', async () => {
    render(<EditServiceModal service={{ ...BASE, customerAskedTime: true }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Lock from auto-dispatch' })).toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: 'Lock from auto-dispatch' }));
    const body = await saveEdit();
    expect(body.releaseAskedTime).toBe(true);
    expect(body).not.toHaveProperty('customerAskedTime');
  });

  it('pre-filled from the visit (true = On), and the save sends true', async () => {
    render(<EditServiceModal service={{ ...BASE, customerAskedTime: true }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.change(document.querySelector('input[type="date"]'), { target: { value: '2035-01-09' } });
    expect(screen.getByRole('switch', { name: 'Lock from auto-dispatch' })).toBeChecked();
    const body = await saveEdit();
    expect(body.customerAskedTime).toBe(true);
  });

  it('a save that does not move the visit sends no field', async () => {
    render(<EditServiceModal service={{ ...BASE, customerAskedTime: true }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    const body = await saveEdit();
    expect(body).not.toHaveProperty('customerAskedTime');
  });

  it('the badge reads "Told: day only" for level day, the promised window for level hour, nothing for none', () => {
    const day = render(<EditServiceModal service={{ ...BASE, told: { level: 'day', dayOnly: true } }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('told-badge')).toHaveTextContent('Told: day only');
    day.unmount();
    const hour = render(<EditServiceModal service={{ ...BASE, told: { level: 'hour', dayOnly: false, date: '2035-01-02', window: '8:00 AM - 10:00 AM' } }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.getByTestId('told-badge')).toHaveTextContent('Told: 8:00 AM - 10:00 AM');
    hour.unmount();
    render(<EditServiceModal service={{ ...BASE, told: { level: 'none', dayOnly: false } }} technicians={[]} onClose={vi.fn()} onSaved={vi.fn()} />);
    expect(screen.queryByTestId('told-badge')).not.toBeInTheDocument();
  });
});

describe('Reschedule', () => {
  const moveCustom = async () => {
    fireEvent.click(screen.getByRole('button', { name: /Pick Custom Date/ }));
    fireEvent.change(screen.getByLabelText('Date'), { target: { value: '2035-01-09' } });
    fireEvent.change(screen.getByLabelText('Start Time'), { target: { value: '10:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reschedule', exact: true }));
    await waitFor(() => expect(fetch.mock.calls.some(([, o]) => o?.method === 'POST')).toBe(true));
    return fetch.mock.calls.find(([, o]) => o?.method === 'POST')[1].body;
  };

  it('the box starts unchecked, sends false, and a checked box sends true', async () => {
    const first = render(<RescheduleModal service={BASE} onClose={vi.fn()} onRescheduled={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Lock from auto-dispatch' })).not.toBeChecked();
    expect(JSON.parse(await moveCustom()).customerAskedTime).toBe(false);
    first.unmount();
    fetch.mockClear();
    render(<RescheduleModal service={BASE} onClose={vi.fn()} onRescheduled={vi.fn()} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Lock from auto-dispatch' }));
    const raw = await moveCustom();
    expect(JSON.parse(raw).customerAskedTime).toBe(true);
  });

  it('Off releases a staff lock already on the visit', async () => {
    render(<RescheduleModal service={{ ...BASE, autoDispatchLocked: true }} onClose={vi.fn()} onRescheduled={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Lock from auto-dispatch' })).toBeChecked();
    fireEvent.click(screen.getByRole('switch', { name: 'Lock from auto-dispatch' }));
    expect(JSON.parse(await moveCustom())).toMatchObject({ customerAskedTime: false, releaseStaffLock: true });
  });

  it('pre-filled from the visit and shows the Told badge', () => {
    render(<RescheduleModal service={{ ...BASE, customerAskedTime: true, told: { level: 'day', dayOnly: true } }} onClose={vi.fn()} onRescheduled={vi.fn()} />);
    expect(screen.getByRole('switch', { name: 'Lock from auto-dispatch' })).toBeChecked();
    expect(within(screen.getByRole('dialog', { name: 'Reschedule service' })).getByTestId('told-badge')).toHaveTextContent('Told: day only');
  });
});
