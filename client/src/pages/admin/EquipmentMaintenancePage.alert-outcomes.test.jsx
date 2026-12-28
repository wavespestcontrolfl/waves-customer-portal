// @vitest-environment jsdom
// Truck-check alerts (tool_missing / tool_damaged, server/services/truck-kit.js)
// resolve with an outcome from the Fleet alert banner; every other alert keeps
// its Dismiss.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EquipmentMaintenancePage from './EquipmentMaintenancePage';

const ok = (body) => ({ ok: true, json: async () => body });
const ALERTS = [
  { id: 'a-missing', severity: 'high', alert_type: 'tool_missing', title: 'Missing: Moisture meter T-002 (truck check by Synthetic Tech)', description: 'Last seen at the Smith stop' },
  { id: 'a-damaged', severity: 'high', alert_type: 'tool_damaged', title: 'Damaged: B&G sprayer T-001 (truck check by Synthetic Tech)' },
  { id: 'a-due', severity: 'medium', alert_type: 'maintenance_due', title: 'Oil change due' },
];
let puts;

beforeEach(() => {
  puts = [];
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    const u = String(url);
    if (u.includes('/equipment-maintenance/alerts/') && options.method === 'PUT') { puts.push([u, JSON.parse(options.body)]); return ok({ alert: {} }); }
    // The server drops a resolved alert from the list (Lost / Retired reload the fleet).
    if (u.includes('/equipment-maintenance/alerts')) return ok({ alerts: ALERTS.filter((a) => !puts.some(([url]) => url.endsWith(`/alerts/${a.id}`))) });
    if (u.includes('/equipment-maintenance/analytics/overview')) return ok({ total_assets: 1 });
    if (u.endsWith('/admin/equipment-maintenance')) return ok({ equipment: [] });
    return ok({});
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// The alert's row: its text on top, its actions under it.
const rowOf = (title) => within(screen.getByText(title.replace(/ \(truck check by .*/, '')).closest('[class*="border-b"]'));

describe('truck-check alert outcomes', () => {
  it('offers Found / Lost on a missing tool, Repaired / Retired on a damaged one, Dismiss elsewhere', async () => {
    render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
    await screen.findByText("3 need work");
    expect(rowOf(ALERTS[0].title).getByRole('button', { name: 'Found' })).toBeInTheDocument();
    expect(rowOf(ALERTS[0].title).getByRole('button', { name: 'Lost' })).toBeInTheDocument();
    expect(rowOf(ALERTS[0].title).getByRole('button', { name: 'Replaced' })).toBeInTheDocument();
    expect(rowOf(ALERTS[1].title).getByRole('button', { name: 'Replaced' })).toBeInTheDocument();
    // The technician's note (the alert description) is readable in the row.
    expect(screen.getByText('Last seen at the Smith stop')).toBeInTheDocument();
    expect(rowOf(ALERTS[1].title).getByRole('button', { name: 'Repaired' })).toBeInTheDocument();
    expect(rowOf(ALERTS[1].title).getByRole('button', { name: 'Retired' })).toBeInTheDocument();
    expect(rowOf(ALERTS[2].title).getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    expect(rowOf(ALERTS[2].title).queryByRole('button', { name: 'Lost' })).not.toBeInTheDocument();
  });

  it('Lost asks first, then resolves the alert with its outcome and drops it from the banner; Dismiss sends no outcome', async () => {
    render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
    await screen.findByText("3 need work");
    // Lost sets the item's status on the server: a way out comes first.
    fireEvent.click(rowOf(ALERTS[0].title).getByRole('button', { name: 'Lost' }));
    const question = within(await screen.findByRole('dialog'));
    expect(question.getByText(/Mark this item as lost\?/)).toBeInTheDocument();
    fireEvent.click(question.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(puts).toHaveLength(0);
    fireEvent.click(rowOf(ALERTS[0].title).getByRole('button', { name: 'Lost' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Lost' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0][0]).toMatch(/\/alerts\/a-missing$/);
    expect(puts[0][1]).toEqual({ status: 'resolved', resolved_by: 'admin', outcome: 'lost' });
    // Lost changed the item's status on the server: the fleet reloads.
    await waitFor(() => expect(fetch.mock.calls.filter(([url]) => String(url).endsWith('/admin/equipment-maintenance')).length).toBeGreaterThanOrEqual(2));
    await waitFor(() => expect(screen.queryByText(ALERTS[0].title)).not.toBeInTheDocument());
    fireEvent.click(rowOf(ALERTS[2].title).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1][1]).toEqual({ status: 'resolved', resolved_by: 'admin' });
  });

  it('a refused outcome shows the server\'s reason, not an HTTP code', async () => {
    const stub = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => {
      if (String(url).includes('/equipment-maintenance/alerts/') && options.method === 'PUT') return { ok: false, status: 409, json: async () => ({ error: 'That alert is already closed (the truck check found the tool). Reload the list.' }) };
      return stub(url, options);
    });
    render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
    await screen.findByText("3 need work");
    fireEvent.click(rowOf(ALERTS[0].title).getByRole('button', { name: 'Found' }));
    expect(await screen.findByText(/already closed \(the truck check found the tool\)/)).toBeInTheDocument();
    expect(screen.queryByText(/HTTP 409/)).not.toBeInTheDocument();
  });

  it('Retired asks first; Found, Repaired and Replaced do not', async () => {
    render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
    await screen.findByText("3 need work");
    fireEvent.click(rowOf(ALERTS[1].title).getByRole('button', { name: 'Retired' }));
    expect(within(await screen.findByRole('dialog')).getByText(/Mark this item as retired\?/)).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(rowOf(ALERTS[1].title).getByRole('button', { name: 'Repaired' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0][1]).toEqual({ status: 'resolved', resolved_by: 'admin', outcome: 'repaired' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('only the pressed button shows busy while the others lock', async () => {
    let release;
    const stub = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options = {}) => {
      if (String(url).includes('/equipment-maintenance/alerts/') && options.method === 'PUT') await new Promise((resolve) => { release = resolve; });
      return stub(url, options);
    });
    render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
    await screen.findByText("3 need work");
    const row = rowOf(ALERTS[0].title);
    fireEvent.click(row.getByRole('button', { name: 'Found' }));
    await waitFor(() => expect(row.getByRole('button', { name: 'Found' })).toHaveAttribute('aria-busy', 'true'));
    expect(row.getByRole('button', { name: 'Replaced' })).not.toHaveAttribute('aria-busy', 'true');
    expect(row.getByRole('button', { name: 'Replaced' })).toBeDisabled();
    release();
    await waitFor(() => expect(puts).toHaveLength(1));
  });

  it('a technician sees the truck-check alerts without any outcome button', async () => {
    render(<MemoryRouter><EquipmentMaintenancePage readOnly /></MemoryRouter>);
    await screen.findByText("3 need work");
    expect(screen.queryByRole('button', { name: /Found|Lost|Repaired|Retired|Dismiss/ })).not.toBeInTheDocument();
  });
});
