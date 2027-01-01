// @vitest-environment jsdom
// UI audit F0441: a failed maintenance save must stay open and say why.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';
import { MaintenanceForm } from './EquipmentMaintenancePage';

function inputAfter(labelText) {
  return screen.getByText(labelText).parentElement.querySelector('input');
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('EquipmentMaintenancePage forms surface a failed save', () => {
  it('maintenance record: a 500 keeps the form open with an alert and does not call onDone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })));
    const onDone = vi.fn();
    render(<MaintenanceForm equipmentId="eq-1" schedules={[]} onDone={onDone} />);
    fireEvent.change(screen.getByLabelText('Task *'), { target: { value: 'Oil change' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Save failed: The server had a problem. This may have gone through, so check first./);
    expect(onDone).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Task *')).toHaveValue('Oil change');
    expect(screen.getByRole('button', { name: 'Save' })).not.toBeDisabled();
  });

  it('maintenance record: a successful save calls onDone', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) })));
    const onDone = vi.fn();
    render(<MaintenanceForm equipmentId="eq-1" schedules={[]} onDone={onDone} />);
    fireEvent.change(screen.getByLabelText('Task *'), { target: { value: 'Oil change' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('maintenance record: past work is sent with the day it was done, today by default', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    render(<MaintenanceForm equipmentId="eq-1" schedules={[]} onDone={onDone} />);
    expect(inputAfter('Date done')).toHaveValue(etDateString());
    fireEvent.change(screen.getByLabelText('Task *'), { target: { value: 'Oil change' } });
    fireEvent.change(inputAfter('Date done'), { target: { value: '2026-07-24' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).performedAt).toBe('2026-07-24');
  });
});

describe('the schedule a service counts for', () => {
  const schedules = ['Tire Rotation', 'Cabin Air Filter', 'Air Filter Replacement', 'Engine Oil & Filter Change'].map((task_name, i) => ({ id: `s${i}`, task_name }));
  const saved = { id: 'rec-1', task_name: 'Engine Oil & Filter Change', schedule_id: null, maintenance_type: 'scheduled', performed_at: '2026-12-30T02:52:15.239Z' };
  const picker = () => screen.getByLabelText('Schedule (optional)');
  const type = (value) => fireEvent.change(screen.getByLabelText('Task *'), { target: { value } });

  it.each([
    ['Oil change', 's3'], ['tire rotation', 's0'], ['Air filter replacement', 's2'],
    ['Air filter', ''], ['Filter change', ''], ['Oil leak fixed', ''], ['Oil', ''], ['', ''],
  ])('%j picks %j', (task, id) => {
    render(<MaintenanceForm equipmentId="eq-1" schedules={schedules} onDone={vi.fn()} />);
    type(task);
    expect(picker()).toHaveValue(id);
  });

  it('stays None on an entry logged since names were matched, and fills one logged before', () => {
    const open = (created_at) => render(<MaintenanceForm equipmentId="eq-1" schedules={schedules} record={{ ...saved, created_at }} onDone={vi.fn()} />);
    const { unmount } = open('2026-12-31T15:00:00.000Z');
    expect(picker()).toHaveValue('');
    unmount();
    open('2026-12-30T02:52:15.239Z');
    expect(picker()).toHaveValue('s3');
  });

  it('is sent with the entry, and None picked by a person stands', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetchMock);
    const sent = async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalled());
      return JSON.parse(fetchMock.mock.calls.pop()[1].body).scheduleId;
    };
    const { unmount } = render(<MaintenanceForm equipmentId="eq-1" schedules={schedules} record={saved} onDone={vi.fn()} />);
    expect(picker()).toHaveValue('s3');
    expect(await sent()).toBe('s3');
    unmount();
    fetchMock.mockClear();
    render(<MaintenanceForm equipmentId="eq-1" schedules={schedules} record={saved} onDone={vi.fn()} />);
    fireEvent.change(picker(), { target: { value: '' } });
    expect(await sent()).toBeNull();
  });
});

describe('a saved service entry', () => {
  const record = {
    id: 'rec-1', task_name: 'Oil change', maintenance_type: 'repair', performed_at: '2026-12-30T02:52:15.239Z', miles_at_service: 33560,
    parts_cost: '40.00', labor_cost: '0.00', vendor_cost: '0.00', total_cost: '40.00', vendor_name: 'Synthetic Lube', follow_up_date: null,
  };
  function open() {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ ok: true }) }));
    vi.stubGlobal('fetch', fetchMock);
    const onDone = vi.fn();
    render(<MaintenanceForm equipmentId="eq-1" schedules={[]} record={record} onDone={onDone} />);
    return { fetchMock, onDone };
  }

  it('opens filled in with its Eastern day and saves to the same entry', async () => {
    const { fetchMock, onDone } = open();
    expect(inputAfter('Date done')).toHaveValue('2026-12-29');
    expect(inputAfter('Miles at service')).toHaveValue(33560);
    fireEvent.change(inputAfter('Miles at service'), { target: { value: '33570' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Entry saved'));
    const [url, request] = fetchMock.mock.calls[0];
    expect([url, request.method]).toEqual(['/api/admin/equipment-maintenance/eq-1/records/rec-1', 'PUT']);
    expect(JSON.parse(request.body)).toMatchObject({ taskName: 'Oil change', maintenanceType: 'repair', milesAtService: 33570, partsCost: 40, vendorName: 'Synthetic Lube', performedAt: '2026-12-29' });
  });

  it('deletes only after the question is answered', async () => {
    const { fetchMock, onDone } = open();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Delete' })).pop());
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Entry deleted'));
    expect([fetchMock.mock.calls.length, fetchMock.mock.calls[0][1].method]).toEqual([1, 'DELETE']);
  });

  it.each([[undefined, false], ['sch-1', true]])('with schedule %s, saying the schedule is counted again is %s', async (scheduleId, said) => {
    vi.stubGlobal('scrollTo', vi.fn());
    render(<MaintenanceForm equipmentId="eq-1" schedules={[]} record={{ ...record, schedule_id: scheduleId }} onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const question = (await screen.findByText(/Delete “Oil change” from/)).textContent;
    expect(question.endsWith("? Its schedule's next due date is worked out again without it.")).toBe(said);
    expect(question.endsWith('2026?')).toBe(!said);
  });
});
