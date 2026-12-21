// @vitest-environment jsdom
// Admin audit 2026-12-19 (Equipment, Maintenance tab): search comes before the
// filters, the Status filter offers only what the list holds, an asset nobody
// rated says so, and the two forms say why they will not save. Synthetic rows only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EquipmentMaintenancePage, { MaintenanceForm, MileageForm } from './EquipmentMaintenancePage';

const ok = (body) => ({ ok: true, json: async () => body });
const TRUCK = { id: 'v1', name: 'Service truck', make: 'Example', model: 'T-250', asset_tag: 'VEH-001', category: 'vehicle', status: 'active', condition_rating: 6 };
const SPRAYER = { id: 's1', name: 'Skid sprayer', make: 'Sample', asset_tag: 'SPR-002', serial_number: 'SN-4410', category: 'sprayer', status: 'maintenance', condition_rating: 3 };
const REEL = { id: 'r1', name: 'Hose reel', category: 'reel', status: 'in_service', condition_rating: null };
let posts;

beforeEach(() => {
  posts = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const u = String(url);
    if (options.method === 'POST') { posts.push([u, JSON.parse(options.body)]); return ok({ ok: true }); }
    if (u.includes('/equipment-maintenance/alerts')) return ok({ alerts: [] });
    if (u.includes('/equipment-maintenance/analytics/overview')) return ok({ total_assets: 3, overdue_maintenance: 0 });
    if (u.endsWith('/admin/equipment-maintenance')) return ok({ equipment: [TRUCK, SPRAYER, REEL] });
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

const mount = () => render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
const cards = () => screen.getAllByRole('button', { expanded: false }).map((button) => [TRUCK, SPRAYER, REEL].find((row) => button.textContent.includes(row.name))?.name).filter(Boolean);
const inputAfter = (label) => screen.getByText(label).parentElement.querySelector('input');

describe('search and filters', () => {
  it('search is a blank, labelled box that narrows the cards by any word on the row', async () => {
    mount();
    await screen.findByText(TRUCK.name);
    const search = screen.getByRole('searchbox', { name: 'Search equipment' });
    expect(search).not.toHaveAttribute('placeholder');
    fireEvent.change(search, { target: { value: 'sn-4410' } });
    expect(cards()).toEqual([SPRAYER.name]);
    fireEvent.change(search, { target: { value: 'example vehicle' } });
    expect(cards()).toEqual([TRUCK.name]);
    fireEvent.change(search, { target: { value: 'no such thing' } });
    expect(screen.getByText('No equipment found')).toBeInTheDocument();
  });

  it('the Status filter offers the statuses on the list and none it can never match', async () => {
    mount();
    await screen.findByText(TRUCK.name);
    const status = screen.getByRole('combobox', { name: 'Status' });
    expect(within(status).getAllByRole('option').map((option) => option.textContent)).toEqual(['All Statuses', 'Active', 'In service', 'Maintenance']);
    fireEvent.change(status, { target: { value: 'in_service' } });
    expect(cards()).toEqual([REEL.name]);
  });

  it('on a phone keeps the three selects behind one Filters control and counts the filters in use', async () => {
    window.innerWidth = 390;
    mount();
    await screen.findByText(TRUCK.name);
    expect(screen.getByRole('searchbox', { name: 'Search equipment' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Category' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'sprayer' } });
    expect(cards()).toEqual([SPRAYER.name]);
    expect(screen.getByRole('button', { name: /Filters\s*1/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(cards()).toEqual([TRUCK.name, REEL.name, SPRAYER.name].sort());
  });

  it('drops a status filter when its last row leaves the list', async () => {
    // Marking a tool lost takes it off this list. Its status may then be on no row at all.
    let lost = false;
    fetch.mockImplementation(async (url, options = {}) => {
      const u = String(url);
      if (options.method === 'PUT') { lost = true; return ok({ alert: {} }); }
      if (u.includes('/equipment-maintenance/alerts')) return ok({ alerts: lost ? [] : [{ id: 'a1', severity: 'high', alert_type: 'tool_missing', title: 'Missing: Skid sprayer' }] });
      if (u.includes('/equipment-maintenance/analytics/overview')) return ok({ total_assets: 3 });
      if (u.endsWith('/admin/equipment-maintenance')) return ok({ equipment: lost ? [TRUCK, REEL] : [TRUCK, SPRAYER, REEL] });
      return ok({});
    });
    mount();
    await screen.findByText(TRUCK.name);
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), { target: { value: 'maintenance' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Category' }), { target: { value: 'sprayer' } });
    expect(cards()).toEqual([SPRAYER.name]);
    fireEvent.click(screen.getByRole('button', { name: 'Lost' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lost' }));
    await waitFor(() => expect(cards()).toEqual([REEL.name, TRUCK.name]));
    expect(screen.getByRole('combobox', { name: 'Status' })).toHaveValue('');
    expect(screen.getByRole('combobox', { name: 'Category' })).toHaveValue('');
  });

  it('lays the cards out in columns of at least 340 px on a wide screen', async () => {
    mount();
    const card = (await screen.findByText(TRUCK.name)).closest('[class*="p-4"]');
    expect(card.parentElement.className).toContain('minmax(340px,1fr)');
  });
});

describe('condition', () => {
  it('an asset nobody rated says Not rated, and sorts after the rated ones', async () => {
    mount();
    await screen.findByText(REEL.name);
    const reelCard = screen.getByText(REEL.name).closest('[class*="p-4"]');
    expect(within(reelCard).getByText('Not rated')).toBeInTheDocument();
    expect(within(reelCard).queryByText('5/10')).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort by' }), { target: { value: 'condition' } });
    expect(cards()).toEqual([SPRAYER.name, TRUCK.name, REEL.name]);
  });
});

describe('toast', () => {
  it('never takes a tap away from the page under it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    fetch.mockImplementation(async (url, options = {}) => {
      const u = String(url);
      if (options.method === 'PUT') return ok({ alert: {} });
      if (u.includes('/equipment-maintenance/alerts')) return ok({ alerts: [{ id: 'a1', severity: 'low', title: 'Wash reminder' }, { id: 'a2', severity: 'low', title: 'Filter due' }] });
      if (u.includes('/analytics/overview')) return ok({ total_assets: 0 });
      return ok({ equipment: [] });
    });
    mount();
    const dismiss = async (title) => {
      fireEvent.click(within((await screen.findByText(title)).closest('[class*="border-b"]')).getByRole('button', { name: 'Dismiss' }));
      return screen.findByText('Alert resolved');
    };
    expect((await dismiss('Wash reminder')).className).toContain('pointer-events-none');
    await act(async () => { vi.advanceTimersByTime(3000); });
    await dismiss('Filter due');
    // The first toast's timer ends here. It must not close the second toast.
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(screen.getByText('Alert resolved')).toBeInTheDocument();
    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(screen.queryByText('Alert resolved')).not.toBeInTheDocument();
  });
});

describe('record maintenance form', () => {
  it('does not save a task name of only spaces', () => {
    render(<MaintenanceForm equipmentId="eq-1" schedules={[]} onDone={() => {}} />);
    fireEvent.change(inputAfter('Task Name *'), { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Save Record' })).toBeDisabled();
    fireEvent.change(inputAfter('Task Name *'), { target: { value: 'Oil change' } });
    expect(screen.getByRole('button', { name: 'Save Record' })).not.toBeDisabled();
  });

  it('a follow-up needs its date: without one the nightly reminder never fires', () => {
    render(<MaintenanceForm equipmentId="eq-1" schedules={[]} onDone={() => {}} />);
    fireEvent.change(inputAfter('Task Name *'), { target: { value: 'Oil change' } });
    fireEvent.click(screen.getByLabelText('Follow-up needed'));
    expect(screen.getByRole('button', { name: 'Save Record' })).toBeDisabled();
    expect(screen.getByText('Needed for the reminder')).toBeInTheDocument();
    fireEvent.change(inputAfter('Follow-up Date'), { target: { value: '2027-01-15' } });
    expect(screen.getByRole('button', { name: 'Save Record' })).not.toBeDisabled();
    expect(screen.queryByText('Needed for the reminder')).not.toBeInTheDocument();
  });
});

describe('log mileage form', () => {
  it('says why it will not save when the end reading is not above the start', () => {
    render(<MileageForm vehicleId="v-1" currentMiles={1000} onDone={() => {}} />);
    expect(screen.getByRole('button', { name: 'Save Mileage' })).toBeDisabled();
    expect(screen.queryByText('Must be above the start reading')).not.toBeInTheDocument();
    fireEvent.change(inputAfter('Odometer End'), { target: { value: '990' } });
    expect(screen.getByText('Must be above the start reading')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Mileage' })).toBeDisabled();
  });

  it('does not save with a blank start reading: the trip would be the whole end reading', () => {
    render(<MileageForm vehicleId="v-1" currentMiles={null} onDone={() => {}} />);
    expect(inputAfter('Odometer Start')).toHaveValue(null);
    fireEvent.change(inputAfter('Odometer End'), { target: { value: '28500' } });
    expect(screen.getByText('Enter the start reading')).toBeInTheDocument();
    expect(screen.queryByText(/Business:/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Mileage' })).toBeDisabled();
    fireEvent.change(inputAfter('Odometer Start'), { target: { value: '28450' } });
    expect(screen.queryByText('Enter the start reading')).not.toBeInTheDocument();
    expect(screen.getByText(/Business:\s*50 miles/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Mileage' })).not.toBeDisabled();
  });

  it('refuses personal miles outside the trip and shows no negative business miles', () => {
    render(<MileageForm vehicleId="v-1" currentMiles={1000} onDone={() => {}} />);
    fireEvent.change(inputAfter('Odometer End'), { target: { value: '1050' } });
    expect(screen.getByText(/Business:\s*50 miles/)).toBeInTheDocument();
    fireEvent.change(inputAfter('Personal Miles'), { target: { value: '80' } });
    expect(screen.getByText("Must be between 0 and the trip's miles")).toBeInTheDocument();
    expect(screen.queryByText(/Business:/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Mileage' })).toBeDisabled();
    fireEvent.change(inputAfter('Personal Miles'), { target: { value: '-5' } });
    expect(screen.getByRole('button', { name: 'Save Mileage' })).toBeDisabled();
    fireEvent.change(inputAfter('Personal Miles'), { target: { value: '10' } });
    expect(screen.getByText(/Business:\s*40 miles/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save Mileage' })).not.toBeDisabled();
  });

  it('keeps a start reading of zero and saves the trip', async () => {
    render(<MileageForm vehicleId="v-1" currentMiles={0} onDone={() => {}} />);
    expect(inputAfter('Odometer Start')).toHaveValue(0);
    fireEvent.change(inputAfter('Odometer End'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Mileage' }));
    await vi.waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0][1]).toMatchObject({ odometerStart: 0, odometerEnd: 12, personalMiles: 0 });
  });
});
