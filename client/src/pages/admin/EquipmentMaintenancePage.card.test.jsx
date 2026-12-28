// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EquipmentMaintenancePage from './EquipmentMaintenancePage';
const ok = body => ({ ok: true, json: async () => body });
const eq = { id: 'v1', name: 'Service truck', category: 'vehicle', status: 'active', condition: 'good', assigned_tech_name: 'Sam', current_miles: 1000, license_plate: 'TEST01' };
const lostEq = { id: 'm1', name: 'Missing blower', category: 'tool', status: 'lost', condition: 'unknown', assigned_tech_name: 'Unassigned' };
const detail = {
 equipment: eq,
 schedules: [{ id: 's1', task_name: 'Oil change', interval_miles: 5000, next_due_at: '2026-10-01T00:00:00Z', priority: 'high', estimated_cost: 89.5 }],
 recentRecords: [{ id: 'r1', performed_at: '2026-09-01T12:00:00Z', task_name: 'Tire rotation', maintenance_type: 'scheduled', total_cost: 60 }],
 costOfOwnership: {}
};
const mileage = { summary: { total_miles: 1000, business_miles: 900, total_fuel_cost: 10, total_irs_deduction: 5 }, logs: [{ id: 'l1', log_date: '2026-09-02', total_miles: 40, business_pct: 100, fuel_gallons: 3.24, irs_deduction_amount: 26.8 }] };
let posts;
beforeEach(() => {
 posts = [];
 vi.spyOn(console, 'error').mockImplementation(() => {});
 vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
  const u = String(url);
  if (opts.method === 'POST') return new Promise(resolve => posts.push(() => resolve(ok({ id: 'new' }))));
  if (u.includes('/alerts')) return ok({ alerts: [] });
  if (u.includes('/analytics/overview')) return ok({ total_assets: 1 });
  if (u.includes('/analytics/')) return ok({});
  if (/\/mileage\?/.test(u)) return ok(mileage);
  if (/\/admin\/equipment-maintenance\/v1$/.test(u)) return ok(detail);
  return ok({ equipment: [eq, lostEq] });
 }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const inputAfter = label => screen.getByText(label).parentElement.querySelector('input');
async function expandCard() {
 render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
 const opener = await screen.findByRole('button', { name: /Service truck/ });
 fireEvent.click(opener);
 await screen.findByText('Oil change');
 return opener;
}
it('names the card opener from its visible details and the expanded state', async () => {
 const opener = await expandCard();
 expect(opener).toHaveAccessibleName(/Service truck/);
 expect(opener).toHaveAccessibleName(/Sam/);
 expect(opener).toHaveAccessibleName(/1,000 miles/);
 expect(opener).toHaveAttribute('aria-expanded', 'true');
 fireEvent.click(opener);
 expect(opener).toHaveAttribute('aria-expanded', 'false');
});
it('shows the plate on an opened truck', async () => {
 await expandCard();
 expect(screen.getByText('TEST01')).toBeInTheDocument();
});
it('shows a status only when equipment is not active, in the alert tone when lost', async () => {
 render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
 await screen.findByText('Missing blower');
 expect(screen.getByText('Lost', { selector: '.ui-tag' }).className).toContain('text-alert-fg');
 expect(screen.queryByText('Active', { selector: '.ui-tag' })).not.toBeInTheDocument();
});
it('gives each job, visit and trip one line, with the urgent ones marked', async () => {
 await expandCard();
 const line = text => screen.getByText(text, { exact: false, selector: 'li *' }).closest('li');
 expect(line('Oil change')).toHaveTextContent('Every 5,000 mi');
 expect(line('Oil change')).toHaveTextContent('about $89.50');
 expect(screen.getByText('High', { selector: '.ui-tag' }).className).toContain('text-alert-fg'); // priority keeps its urgency tone
 expect(line('Tire rotation')).toHaveTextContent('$60.00');
 expect(line('IRS $26.80')).toHaveTextContent('40 miles');
 expect(line('IRS $26.80')).toHaveTextContent('3.2 gallons');
});
it('leaves out what is blank or zero instead of a dash or $0.00', async () => {
 await expandCard();
 expect(document.body.textContent).not.toMatch(/--|\$0\.00|undefined|NaN/);
});
it('keeps the card locked while a save is pending', async () => {
 const opener = await expandCard();
 fireEvent.click(screen.getByRole('button', { name: 'Record maintenance' }));
 expect(screen.getByLabelText('Task *')).toBeInTheDocument();
 fireEvent.change(screen.getByLabelText('Task *'), { target: { value: 'Oil change' } });
 fireEvent.click(screen.getByRole('button', { name: 'Save' }));
 await waitFor(() => expect(posts).toHaveLength(1));
 expect(opener).toBeDisabled();
 expect(screen.getAllByRole('button', { name: 'Cancel' })[0]).toBeDisabled();
 await act(async () => { posts[0](); });
 await waitFor(() => expect(screen.getByRole('button', { name: /Service truck/ })).not.toBeDisabled());
 expect(screen.queryByLabelText('Task *')).not.toBeInTheDocument();
});
