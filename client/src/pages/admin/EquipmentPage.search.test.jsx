// @vitest-environment jsdom
// Admin audit 2026-12-19 (Equipment, Assets tab): the edit dialog shows the
// row's own category and status, search comes before the truck filter, a phone
// keeps the filter behind one Filters control, and a newer toast keeps its
// full time on screen. Synthetic rows only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EquipmentPage from './EquipmentPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const ok = (body) => ({ ok: true, json: async () => body });
const TRUCK = { id: 'v1', name: 'Synthetic truck', asset_tag: 'VEH-001', category: 'vehicle', status: 'active' };
const METER = {
  id: 'e1', name: 'Synthetic moisture meter', make: 'Example', model: 'MM-2', category: 'electronics', status: 'pending',
  asset_tag: 'T-001', serial_number: 'SN-7781', assigned_vehicle_id: 'v1', assigned_vehicle_name: 'Synthetic truck',
};
const DUSTER = { id: 'e2', name: 'Synthetic duster', make: 'Sample', category: 'tool', status: 'active', assigned_vehicle_id: null };
let rows;
let listReads;

beforeEach(() => {
  rows = [TRUCK, METER, DUSTER];
  listReads = 0;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/equipment/equipment/') && options.method === 'PUT') return ok({ equipment: METER });
    if (u.includes('/equipment/equipment')) { listReads += 1; return ok({ equipment: rows }); }
    return ok({});
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.innerWidth = 1024;
});

function Shell({ role }) {
  return <Outlet context={{ user: { role } }} />;
}
function mountAssets(role = 'admin') {
  render(<MemoryRouter initialEntries={['/?tab=assets']}><Routes>
    <Route element={<Shell role={role} />}><Route path="/" element={<EquipmentPage />} /></Route>
  </Routes></MemoryRouter>);
}
const cardOf = (name) => screen.getByText(name).closest('[class*="p-4"]');
const openEdit = async (name) => {
  fireEvent.click(within(cardOf(name)).getByRole('button', { name: 'Edit' }));
  return within(await screen.findByRole('dialog'));
};
const names = () => [TRUCK, METER, DUSTER].filter((row) => screen.queryByText(row.name)).map((row) => row.name);

describe('the edit dialog shows the row as it is stored', () => {
  it('shows a category and a status that the fixed lists do not name', async () => {
    mountAssets();
    await screen.findByText(METER.name);
    const dialog = await openEdit(METER.name);
    expect(dialog.getByLabelText('Category')).toHaveValue('electronics');
    expect(dialog.getByLabelText('Status')).toHaveValue('pending');
  });

  it('offers every category in use to another row', async () => {
    mountAssets();
    await screen.findByText(DUSTER.name);
    const category = (await openEdit(DUSTER.name)).getByLabelText('Category');
    expect(category).toHaveValue('tool');
    expect(within(category).getByRole('option', { name: 'electronics' })).toBeInTheDocument();
    // A status is set by a rule, not by use: another row's status is not offered.
    expect(within(screen.getByRole('dialog')).queryByRole('option', { name: 'pending' })).not.toBeInTheDocument();
  });
});

describe('search', () => {
  it('is a blank, labelled box that narrows the list by any word on the row', async () => {
    mountAssets();
    await screen.findByText(METER.name);
    const search = screen.getByRole('searchbox', { name: 'Search equipment' });
    expect(search).not.toHaveAttribute('placeholder');

    fireEvent.change(search, { target: { value: 'sn-7781' } });
    expect(names()).toEqual([METER.name]);
    fireEvent.change(search, { target: { value: 'example electronics' } });
    expect(names()).toEqual([METER.name]);
    // The truck's own row and the row that rides on it both carry its name.
    fireEvent.change(search, { target: { value: 'synthetic truck' } });
    expect(names()).toEqual([TRUCK.name, METER.name]);
    fireEvent.change(search, { target: { value: 'no such thing' } });
    expect(names()).toEqual([]);
    expect(screen.getByText('Nothing matches.')).toBeInTheDocument();
  });

  it('works together with the truck filter', async () => {
    mountAssets();
    await screen.findByText(METER.name);
    fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 'none' } });
    expect(names()).toEqual([DUSTER.name]);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search equipment' }), { target: { value: 'meter' } });
    expect(names()).toEqual([]);
  });

  it('on a phone keeps the truck filter behind one Filters control', async () => {
    window.innerWidth = 390;
    mountAssets();
    await screen.findByText(METER.name);
    expect(screen.getByRole('searchbox', { name: 'Search equipment' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Truck')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 'v1' } });
    expect(names()).toEqual([METER.name]);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(names()).toEqual([TRUCK.name, METER.name, DUSTER.name]);
  });

  it('drops a truck filter when that truck leaves the list', async () => {
    mountAssets();
    await screen.findByText(METER.name);
    fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 'v1' } });
    expect(names()).toEqual([METER.name]);
    // The truck is retired, then the list loads again after a save.
    rows = [{ ...TRUCK, status: 'retired' }, METER, DUSTER];
    const dialog = await openEdit(METER.name);
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(listReads).toBe(2));
    await waitFor(() => expect(names()).toEqual([TRUCK.name, METER.name, DUSTER.name]));
  });
});

describe('empty list', () => {
  it('points an admin at Add Equipment and a technician at nothing they lack', async () => {
    rows = [];
    mountAssets('technician');
    expect(await screen.findByText('No equipment recorded.')).toBeInTheDocument();
    cleanup();
    mountAssets('admin');
    expect(await screen.findByText('No equipment recorded. Use Add Equipment to record an asset.')).toBeInTheDocument();
  });
});

describe('toast', () => {
  it('a second save inside 3.5 seconds keeps its message for its own full time', async () => {
    mountAssets();
    await screen.findByText(METER.name);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const saveOnce = async () => {
      const dialog = await openEdit(METER.name);
      fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
      await screen.findByText('Equipment updated');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    };
    await saveOnce();
    await act(async () => { vi.advanceTimersByTime(3000); });
    await saveOnce();
    // The first toast's timer ends here. It must not close the second toast.
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText('Equipment updated')).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(screen.queryByText('Equipment updated')).not.toBeInTheDocument();
  });
});
