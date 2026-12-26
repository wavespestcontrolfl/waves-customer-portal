// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EquipmentMaintenancePage from './EquipmentMaintenancePage';
const ok = body => ({ ok: true, json: async () => body });
beforeEach(() => {
 vi.spyOn(console, 'error').mockImplementation(() => {});
 vi.stubGlobal('fetch', vi.fn(async url => {
  const u = String(url);
  if (u.includes('/alerts')) return ok({ alerts: [] });
  if (u.includes('/analytics/overview')) return ok({ total_assets: 1 });
  if (u.includes('/analytics/costs')) return ok({ costs: [] });
  if (u.includes('/charts')) return ok({
   unit: 'month', down: [],
   items: [{ id: 'e1', name: 'Service truck', cost: 200 }, { id: 'e2', name: 'Mower', cost: 13 }],
   buckets: [{ start: '2026-08-01', end: '2026-08-31', repairs: 150 }, { start: '2026-09-01', end: '2026-09-30', repairs: 63 }],
  });
  if (u.includes('/mileage/summary')) return ok({});
  if (u.includes('/schedules/due')) return ok({ schedules: [
   { id: 's1', equipment_name: 'Service truck', category: 'vehicle', task_name: 'Brake check', priority: 'high', next_due_at: '2026-10-01T00:00:00Z', estimated_cost: 120 },
   { id: 's2', equipment_name: 'Mower', category: 'mower', task_name: 'Blade swap', priority: 'normal', next_due_at: '2026-10-08T00:00:00Z', estimated_cost: 40 },
  ] });
  return ok({ equipment: [] });
 }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
async function openAnalytics() {
 render(<MemoryRouter><EquipmentMaintenancePage initialTab="analytics" /></MemoryRouter>);
 await screen.findByText('Brake check');
}
it('keeps urgency tones on due-schedule priorities', async () => {
 await openAnalytics();
 expect(screen.getByText('high').className).toContain('text-alert-fg');
 expect(screen.getByText('normal').className).not.toContain('text-alert-fg');
});
it('puts the charts above the costs table', async () => {
 await openAnalytics();
 expect(await screen.findByText('Repairs cost $63 in September, down from $150')).toBeInTheDocument();
 expect(screen.getByText('Service truck costs the most to keep running')).toBeInTheDocument();
});
