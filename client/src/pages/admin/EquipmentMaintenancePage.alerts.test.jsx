// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EquipmentMaintenancePage from './EquipmentMaintenancePage';
const ok = body => ({ ok: true, json: async () => body });
const alerts = [
 { id: 'a1', severity: 'critical', alert_type: 'maintenance_overdue', title: 'OVERDUE: Oil Change — Service truck', description: 'Last completed: never. Due date: 1/2/2020' },
 { id: 'a2', severity: 'high', title: 'Brake wear' },
 { id: 'a3', severity: 'medium', title: 'Filter due' },
 { id: 'a4', severity: 'low', title: 'Wash reminder' },
];
beforeEach(() => {
 vi.spyOn(console, 'error').mockImplementation(() => {});
 vi.stubGlobal('fetch', vi.fn(async url => {
  const u = String(url);
  if (u.includes('/alerts')) return ok({ alerts });
  if (u.includes('/analytics/overview')) return ok({});
  if (u.includes('/analytics/')) return ok({});
  return ok({ equipment: [] });
 }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
it('lists each open alert by its job, in red with the days when overdue, and no severity tag', async () => {
 render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
 await screen.findByText('4 need work');
 expect(screen.getByText('Oil Change, Service truck')).toBeInTheDocument();
 expect(screen.getByText(/^\d+ days overdue$/)).toHaveClass('text-alert-fg');
 expect(screen.getByText('Brake wear')).toBeInTheDocument();
 expect(screen.queryByText('critical')).not.toBeInTheDocument();
});
it.each([
 ['a passed date', 'maintenance_overdue', 'Due date: 1/2/2020. Est. cost: $40.', /^\d+ days overdue$/],
 ['a mileage limit reached before its date', 'maintenance_overdue', 'Due date: 1/2/2099. Due at 45,000 miles.', 'Due at 45,000 miles'],
 ['an hours limit with no date', 'maintenance_overdue', 'Due at 250 hours.', 'Due at 250 hours'],
 ['a passed date and a mileage limit', 'maintenance_overdue', 'Due date: 1/2/2020. Due at 45,000 miles.', /^\d+ days overdue\. Due at 45,000 miles$/],
 ['follow-up notes', 'follow_up_due', 'Check the pump seal for leaks', 'Follow-up due: Check the pump seal for leaks'],
 ['a follow-up without notes', 'follow_up_due', 'Follow-up inspection due for Pump seal', 'Follow-up due'],
])('says why an alert is open: %s', async (_name, alert_type, description, note) => {
 vi.stubGlobal('fetch', vi.fn(async url => ok(String(url).includes('/alerts')
  ? { alerts: [{ id: 'a1', alert_type, title: 'OVERDUE: Oil Change — Service truck', description }] } : { equipment: [] })));
 render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
 expect(await screen.findByText(note)).toBeInTheDocument();
});
it('keeps filter selects accessible without adding visible label copy', async () => {
 render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
 await screen.findByText('4 need work');
 expect(screen.getByRole('combobox', { name: 'Category' })).toBeInTheDocument();
 expect(screen.getByRole('combobox', { name: 'Status' })).toBeInTheDocument();
 expect(screen.getByRole('combobox', { name: 'Sort by' })).toBeInTheDocument();
 expect(screen.queryByText('Sort by')).not.toBeInTheDocument();
 expect(screen.queryByText('Category', { selector: 'label' })).not.toBeInTheDocument();
 expect(screen.getByText('All Categories')).toBeInTheDocument();
});
it('keeps loaded fleet data visible when a post-save refresh fails', async () => {
 const eq = { id: 'e1', name: 'Zero-turn mower', category: 'mower', status: 'active' };
 let failReads = false;
 vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
  const u = String(url);
  if (opts.method === 'POST') return ok({ id: 'r1' });
  if (failReads && u.includes('/admin/equipment-maintenance')) return { ok: false, status: 503, json: async () => ({}) };
  if (u.includes('/alerts')) return ok({ alerts });
  if (u.includes('/analytics/overview')) return ok({ total_assets: 1 });
  if (u.includes('/analytics/')) return ok({});
  if (/\/admin\/equipment-maintenance\/e1$/.test(u)) return ok({ equipment: eq, schedules: [], recentRecords: [], costOfOwnership: {} });
  return ok({ equipment: [eq] });
 }));
 render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
 fireEvent.click(await screen.findByText(eq.name));
 fireEvent.click(await screen.findByRole('button', { name: 'Record Maintenance' }));
 const input = screen.getByText('Task Name *').parentElement.querySelector('input');
 fireEvent.change(input, { target: { value: 'Blade sharpening' } });
 failReads = true;
 fireEvent.click(screen.getByRole('button', { name: 'Save' }));
 const fleetNotice = (await screen.findByText(/Could not refresh fleet/)).closest('[role="alert"]');
 expect(screen.getByText(eq.name)).toBeInTheDocument();
 expect(screen.getByText('4 need work')).toBeInTheDocument();
 failReads = false;
 // The expanded card's own detail retry also renders 'Retry'; scope to the fleet notice.
 fireEvent.click(within(fleetNotice).getByRole('button', { name: 'Retry' }));
 await waitFor(() => expect(screen.queryByText(/Could not refresh fleet/)).not.toBeInTheDocument());
 expect(screen.getByText(eq.name)).toBeInTheDocument();
});
