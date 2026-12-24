// @vitest-environment jsdom
// Admin audit 2026-12-19 (Equipment, Assets tab): the edit form shows the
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
const TRUCK_2 = { ...TRUCK, id: 'v2', name: 'Synthetic pickup', asset_tag: 'VEH-002' };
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
// The row, opened: its details and Edit show after a tap.
const cardOf = (name) => {
  const row = screen.getByText(name).closest('li');
  const closed = within(row).queryByRole('button', { expanded: false });
  if (closed) fireEvent.click(closed);
  return row;
};
const openEdit = async (name) => {
  fireEvent.click(within(cardOf(name)).getByRole('button', { name: 'Edit' }));
  return within(await screen.findByRole('group', { name }));
};
const names = () => [TRUCK, METER, DUSTER].filter((row) => screen.queryByRole('button', { name: new RegExp(`^${row.name}`) })).map((row) => row.name);

describe('the edit form shows the row as it is stored', () => {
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
    expect(within(screen.getByRole('group', { name: DUSTER.name })).queryByRole('option', { name: 'pending' })).not.toBeInTheDocument();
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
    rows = [TRUCK, TRUCK_2, METER, DUSTER];
    mountAssets();
    await screen.findByText(METER.name);
    fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 'none' } });
    expect(names()).toEqual([DUSTER.name]);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search equipment' }), { target: { value: 'meter' } });
    expect(names()).toEqual([]);
  });

  it('on a phone keeps the truck filter behind one Filters control', async () => {
    window.innerWidth = 390;
    rows = [TRUCK, TRUCK_2, METER, DUSTER];
    mountAssets();
    await screen.findByText(METER.name);
    expect(screen.getByRole('searchbox', { name: 'Search equipment' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Truck')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 'v1' } });
    expect(names()).toEqual([METER.name]);
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(names()).toEqual([TRUCK.name, METER.name, DUSTER.name]);
  });

  it('drops a truck filter when that truck leaves the list', async () => {
    rows = [TRUCK, TRUCK_2, METER, DUSTER];
    mountAssets();
    await screen.findByText(METER.name);
    fireEvent.change(screen.getByLabelText('Truck'), { target: { value: 'v1' } });
    expect(names()).toEqual([METER.name]);
    // The truck is retired, then the list loads again after a save.
    rows = [{ ...TRUCK, status: 'retired' }, TRUCK_2, METER, DUSTER];
    const dialog = await openEdit(METER.name);
    fireEvent.click(dialog.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(listReads).toBe(2));
    await waitFor(() => expect(names()).toEqual([METER.name, DUSTER.name]));
  });

  it('one truck needs no truck filter, so a phone shows the search box alone', async () => {
    window.innerWidth = 390;
    mountAssets();
    await screen.findByText(METER.name);
    expect(screen.getByRole('searchbox', { name: 'Search equipment' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Filters' })).not.toBeInTheDocument();
  });
});

describe('empty list', () => {
  it('points an admin at Add and a technician at nothing they lack', async () => {
    rows = [];
    mountAssets('technician');
    expect(await screen.findByText('No equipment recorded.')).toBeInTheDocument();
    cleanup();
    mountAssets('admin');
    expect(await screen.findByText('No equipment recorded. Use Add to record one.')).toBeInTheDocument();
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
      await waitFor(() => expect(screen.queryByRole('group', { name: METER.name })).not.toBeInTheDocument());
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

describe('the list reads like Inventory', () => {
  const tool = (id, name, more) => ({ ...METER, id, name, make: '', model: '', status: 'active', location: 'van', assigned_vehicle_id: null, current_hours: 0, next_service_hours: null, ...more });
  const listed = () => within(screen.getByRole('list')).getAllByRole('button').map((row) => {
    const shown = row.cloneNode(true);
    shown.querySelectorAll('[aria-hidden]').forEach((mark) => mark.remove());
    return shown.textContent;
  });
  const show = (name) => fireEvent.click(within(screen.getByRole('group', { name: 'Show' })).getByRole('button', { name }));

  it('puts what needs attention first, then trucks with their miles, then the rest', async () => {
    rows = [
      tool('a', 'Synthetic reel'), tool('b', 'Synthetic spreader', { location: 'storage' }), tool('c', 'Synthetic pump', { current_hours: 95, next_service_hours: 100 }),
      tool('d', 'Synthetic mister', { status: 'maintenance' }), tool('e', 'Synthetic probe', { status: 'lost', location: 'storage' }), tool('f', 'Synthetic old pump', { status: 'retired', current_hours: 95, next_service_hours: 100 }),
      tool('h', 'Synthetic late pump', { current_hours: 1120, next_service_hours: 100 }), { ...TRUCK, current_miles: 61234 },
    ];
    mountAssets();
    await screen.findByText('Synthetic reel');
    const attention = ['Synthetic pump95 hoursService due in 5 hours', 'Synthetic misterIn repair', 'Synthetic probeLost', 'Synthetic late pump1,120 hoursService overdue'];
    expect(listed()).toEqual([...attention, `${TRUCK.name}61,234 miles`, 'Synthetic reel', 'Synthetic spreader']);
    show('Attention 4');
    expect(listed()).toEqual(attention);
    show('Trucks');
    expect(listed()).toEqual([`${TRUCK.name}61,234 miles`]);
    show('Storage');
    expect(listed()).toEqual(['Synthetic probeLost', 'Synthetic spreader']);
    // Nothing is kept in the field, so there is no Field tab.
    expect(screen.queryByRole('button', { name: 'Field' })).not.toBeInTheDocument();
  });

  it('keeps retired rows off the list until a search asks for them', async () => {
    rows = [tool('a', 'Synthetic reel'), { ...TRUCK, name: 'Synthetic undecided truck', status: 'retired' }];
    mountAssets();
    await screen.findByText('Synthetic reel');
    expect(listed()).toEqual(['Synthetic reel']);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search equipment' }), { target: { value: 'undecided' } });
    expect(listed()).toEqual(['Synthetic undecided truckRetired']);
  });

  it('shows the make and model in the details, unless the name already says them', async () => {
    rows = [tool('a', 'Sample Transit 250', { make: 'Sample', model: 'Transit 250' }), tool('b', 'Tank #1', { make: 'Sample', model: '42349' })];
    mountAssets();
    fireEvent.click(await screen.findByText('Sample Transit 250'));
    expect(screen.queryByText('Model')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Tank #1'));
    expect(screen.getByText('Model')).toBeInTheDocument();
    expect(screen.getByText('Sample 42349')).toBeInTheDocument();
  });

  it("shows an item's picture, and its maker's letter when it has none", async () => {
    rows = [tool('a', 'Synthetic reel', { photoUrl: 'https://signed.example/a' }), tool('b', 'Tank #1', { make: 'Sample' })];
    mountAssets();
    const row = (await screen.findByText('Synthetic reel')).closest('button');
    expect(row.querySelector('img')).toHaveAttribute('src', 'https://signed.example/a');
    expect(screen.getByText('Tank #1').closest('button')).toHaveTextContent(/^S/);
  });

  it('edits a truck in its place on the list, saves its miles, and keeps the form through a search', async () => {
    rows = [{ ...TRUCK, current_miles: 61234 }, METER];
    mountAssets();
    await screen.findByText(TRUCK.name);
    const form = await openEdit(TRUCK.name);
    fireEvent.change(form.getByLabelText('Miles'), { target: { value: '62000' } });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search equipment' }), { target: { value: 'meter' } });
    expect(form.getByLabelText('Miles')).toHaveValue(62000);
    fireEvent.click(form.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(listReads).toBe(2));
    const put = fetch.mock.calls.find(([, options]) => options?.method === 'PUT');
    expect(JSON.parse(put[1].body).current_miles).toBe(62000);
  });

  it.each(['admin', 'technician'])("a tap on an opened item's picture shows it large, and closing leaves the item open (%s)", async (role) => {
    rows = [{ ...METER, photoUrl: 'https://signed.example/a' }];
    mountAssets(role);
    const row = (await screen.findByText(METER.name)).closest('button');
    fireEvent.click(row);
    fireEvent.click(screen.getByRole('button', { name: `Enlarge picture of ${METER.name}` }));
    const large = screen.getByRole('dialog', { name: METER.name });
    expect(within(large).getByRole('img')).toHaveAttribute('src', 'https://signed.example/a');
    fireEvent.click(within(large).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(row).toHaveAttribute('aria-expanded', 'true');
  });

  it('adds a photo to an opened item, and the row shows it', async () => {
    rows = [METER, DUSTER];
    mountAssets();
    const name = await screen.findByText(METER.name);
    const row = name.closest('button');
    expect(row.querySelector('img')).toBeNull();
    fireEvent.click(row);
    expect(screen.getByRole('button', { name: 'Add photo' })).toBeInTheDocument();
    rows = [{ ...METER, photoUrl: 'https://signed.example/a' }, DUSTER];
    fireEvent.change(screen.getByLabelText(`Photo of ${METER.name}`), { target: { files: [new File(['synthetic'], 'meter.jpg', { type: 'image/jpeg' })] } });
    await screen.findByRole('button', { name: 'Replace photo' });
    const [url, init] = fetch.mock.calls.find(([path]) => String(path).endsWith('/photo'));
    expect(String(url)).toContain(`/admin/equipment/equipment/${METER.id}/photo`);
    expect(init.body.get('photo').name).toBe('meter.jpg');
    expect(screen.getByText(METER.name).closest('button').querySelector('img')).toHaveAttribute('src', 'https://signed.example/a');
  });
});
