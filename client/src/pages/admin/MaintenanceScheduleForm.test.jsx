// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import MaintenanceScheduleForm from './MaintenanceScheduleForm';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function open(props, reply = { ok: true, json: async () => ({}) }) {
  const fetchMock = vi.fn(async () => reply);
  vi.stubGlobal('fetch', fetchMock);
  const onDone = vi.fn();
  render(<MaintenanceScheduleForm equipmentId="eq-1" vehicle onDone={onDone} {...props} />);
  return { fetchMock, onDone };
}
const record = { id: 'sch-1', task_name: 'Oil change', interval_miles: 7500, next_due_miles: 41060, next_due_at: '2027-06-29T00:00:00.000Z', priority: 'high' };
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

describe('MaintenanceScheduleForm', () => {
  it('adds a schedule to the item; a vehicle is asked for miles, a tool for hours', async () => {
    const { fetchMock, onDone } = open();
    expect(screen.queryByLabelText('Every (hours)')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Task *'), { target: { value: 'Tire rotation' } });
    fireEvent.change(screen.getByLabelText('Every (miles)'), { target: { value: '7500' } });
    save();
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Schedule added'));
    const [url, request] = fetchMock.mock.calls[0];
    expect([url, request.method]).toEqual(['/api/admin/equipment-maintenance/eq-1/schedules', 'POST']);
    expect(JSON.parse(request.body)).toMatchObject({ task_name: 'Tire rotation', interval_miles: '7500', next_due_at: '', priority: 'normal' });
    cleanup();
    open({ vehicle: false });
    expect(screen.getByLabelText('Every (hours)')).toBeInTheDocument();
    expect(screen.queryByLabelText('Every (miles)')).not.toBeInTheDocument();
  });

  it('opens a saved one filled in and says why a save was refused', async () => {
    const { fetchMock, onDone } = open({ record }, { ok: false, status: 400, json: async () => ({ error: 'Task is required' }) });
    expect(screen.getByLabelText('Next due (date)')).toHaveValue('2027-06-29');
    save();
    expect(await screen.findByRole('alert')).toHaveTextContent('Save failed: Task is required');
    expect([onDone.mock.calls.length, fetchMock.mock.calls[0][0], fetchMock.mock.calls[0][1].method]).toEqual([0, '/api/admin/equipment-maintenance/schedules/sch-1', 'PUT']);
  });

  it('deletes only after the question is answered', async () => {
    const { fetchMock, onDone } = open({ record });
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Delete' })).pop());
    await waitFor(() => expect(onDone).toHaveBeenCalledWith('Schedule deleted'));
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');
  });
});
