// @vitest-environment jsdom
// Technician allow-list (owner 2026-10-02): equipment is READ-ONLY for a
// technician login, calibration included (owner 2026-10-03: calibration is not
// set up yet, skipped for now). Every write control is hidden for a technician (the
// routes 403 at the staff default-deny flip) and still shown to an admin.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EquipmentPage from './EquipmentPage';
import EquipmentMaintenancePage from './EquipmentMaintenancePage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const ok = (body) => ({ ok: true, json: async () => body });
const ASSET = { id: 'e1', name: 'Synthetic sprayer', category: 'sprayer', status: 'active' };
const MIX = { id: 'mix-1', name: 'Synthetic mix', products: [] };
const ALERTS = [{ id: 'a1', severity: 'high', title: 'Synthetic alert' }];
const VEHICLE = { id: 'v1', name: 'Synthetic truck', category: 'vehicle', status: 'active' };
const SYSTEM = { id: 'sys-1', name: 'Synthetic system' };

function installFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const u = String(url);
    if (u.includes('/equipment-maintenance/alerts')) return ok({ alerts: ALERTS });
    if (u.includes('/equipment-maintenance/analytics/overview')) return ok({ total_assets: 1 });
    if (/\/equipment-maintenance\/v1$/.test(u)) {
      return ok({ equipment: VEHICLE, schedules: [], recentRecords: [], costOfOwnership: {} });
    }
    if (u.includes('/equipment-maintenance/v1/mileage')) return ok({ logs: [] });
    if (u.endsWith('/admin/equipment-maintenance')) return ok({ equipment: [VEHICLE] });
    if (u.includes('/equipment-systems/reconciliation')) return ok({ systems: [] });
    if (/\/equipment-systems\/sys-1/.test(u)) return ok({ system: SYSTEM, active_calibration: null });
    if (u.endsWith('/admin/equipment-systems')) return ok({ systems: [SYSTEM] });
    if (u.includes('/tank-mixes')) return ok({ tank_mixes: [MIX] });
    if (u.includes('/equipment/equipment')) return ok({ equipment: [ASSET] });
    return ok({});
  }));
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  installFetch();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Shell({ role }) {
  return <Outlet context={{ user: { role } }} />;
}
function mountPage(query, role) {
  render(<MemoryRouter initialEntries={[`/?${query}`]}><Routes>
    <Route element={<Shell role={role} />}><Route path="/" element={<EquipmentPage />} /></Route>
  </Routes></MemoryRouter>);
}

describe('equipment assets', () => {
  it('shows a technician the asset list without Add or Edit', async () => {
    mountPage('tab=assets', 'technician');
    fireEvent.click(await screen.findByText(ASSET.name));
    expect(screen.getByRole('button', { name: new RegExp(`^${ASSET.name}`), expanded: true })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add equipment' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
  });

  it('shows an admin Add and Edit', async () => {
    mountPage('tab=assets', 'admin');
    fireEvent.click(await screen.findByText(ASSET.name));
    expect(screen.getByRole('button', { name: new RegExp(`^${ASSET.name}`), expanded: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add equipment' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });
});

describe('equipment tank mixes', () => {
  it('hides Recalc from a technician and offers it to an admin', async () => {
    mountPage('tab=tank-mixes', 'technician');
    await screen.findByText(MIX.name);
    expect(screen.queryByRole('button', { name: 'Recalc' })).not.toBeInTheDocument();
    cleanup();
    mountPage('tab=tank-mixes', 'admin');
    await screen.findByText(MIX.name);
    expect(screen.getByRole('button', { name: 'Recalc' })).toBeInTheDocument();
  });
});

describe('equipment maintenance', () => {
  it('shows a read-only fleet: no Dismiss, Record Maintenance or Log Mileage', async () => {
    render(<MemoryRouter><EquipmentMaintenancePage readOnly /></MemoryRouter>);
    await screen.findByText('1 needs work');
    expect(screen.getByText('Synthetic alert')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByText(VEHICLE.name));
    // Wait for the expanded card's detail read so its action row would be on screen.
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => /\/equipment-maintenance\/v1$/.test(String(url)))).toBe(true));
    await act(async () => {});
    expect(screen.queryByRole('button', { name: 'Record Maintenance' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Log Mileage' })).not.toBeInTheDocument();
  });

  it('keeps Dismiss, Record Maintenance and Log Mileage for an admin', async () => {
    render(<MemoryRouter><EquipmentMaintenancePage /></MemoryRouter>);
    await screen.findByText('1 needs work');
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
    fireEvent.click(await screen.findByText(VEHICLE.name));
    expect(await screen.findByRole('button', { name: 'Record Maintenance' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Log Mileage' })).toBeInTheDocument();
  });

  it('passes readOnly down from the page for a technician', async () => {
    mountPage('tab=maintenance', 'technician');
    await screen.findByText('1 needs work');
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
    cleanup();
    mountPage('tab=maintenance', 'admin');
    await screen.findByText('1 needs work');
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });
});

describe('equipment calibrations', () => {
  // Owner 2026-10-03: calibration is not set up yet, so recording and
  // verifying stay admin-only for now; a technician only reads.
  it('hides the new-calibration form from a technician', async () => {
    mountPage('tab=calibrations', 'technician');
    fireEvent.click(await screen.findByRole('button', { name: /Synthetic system/ }));
    await screen.findByText(/until it is calibrated/);
    expect(screen.queryByText('New calibration test')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save calibration' })).toBeNull();
  });

  it('keeps the new-calibration form for an admin', async () => {
    mountPage('tab=calibrations', 'admin');
    fireEvent.click(await screen.findByRole('button', { name: /Synthetic system/ }));
    expect(await screen.findByText('New calibration test')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save calibration' })).toBeInTheDocument();
  });
});

describe('equipment direct sections and hidden views', () => {
  it('shows Assets, Maintenance, and Calibrations directly with no secondary group row and preserves aliases', async () => {
    mountPage('tab=fleet', 'admin');
    await screen.findByText('1 needs work');
    const nav = screen.getByRole('navigation', { name: 'Equipment section' });
    const buttons = Array.from(nav.querySelectorAll('button')).map((b) => b.textContent.trim());
    expect(buttons).toEqual(['Assets', 'Maintenance', 'Calibrations', 'Dashboard']);
    expect(screen.getByRole('button', { name: 'Maintenance' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('tablist', { name: /Maintenance views/ })).not.toBeInTheDocument();
  });

  it('shows actual headings on hidden views without highlighting Assets and blocks owner-only tabs for technicians', async () => {
    mountPage('tab=tank-mixes', 'admin');
    await screen.findByText(MIX.name);
    expect(screen.getByRole('heading', { name: 'Tank Mixes', level: 2 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Assets' })).not.toHaveAttribute('aria-current', 'page');
    cleanup();

    mountPage('tab=job-costs', 'admin');
    expect(await screen.findByRole('heading', { name: 'Job Costs', level: 2 })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Assets' })).not.toHaveAttribute('aria-current', 'page');
    cleanup();

    mountPage('tab=job-costs', 'technician');
    await screen.findByText(ASSET.name);
    expect(screen.getByRole('button', { name: 'Assets' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('heading', { name: 'Job Costs', level: 2 })).not.toBeInTheDocument();
  });
});
