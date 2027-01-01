// @vitest-environment jsdom
import React, { StrictMode } from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EquipmentPage from './EquipmentPage';
vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));
vi.mock('./EquipmentMaintenancePage', () => ({ default: () => null }));
vi.mock('./EquipmentCalibrationPanel', () => ({ default: () => null }));
const mix = { id: 'qa-mix', name: 'Synthetic mix', products: [] };
const ok = (rows = [mix], key = 'tank_mixes') => ({ ok: true, json: async () => ({ [key]: rows }) });
let handler;
beforeEach(() => { handler = async () => ok(); vi.stubGlobal('fetch', vi.fn((...args) => handler(...args))); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
// Recalculation is an owner-only write, so the page is mounted in an admin shell.
const AdminShell = () => <Outlet context={{ user: { role: 'admin' } }} />;
const mount = (strict = false) => render(<MemoryRouter initialEntries={['/?tab=tank-mixes']}><Routes><Route element={<AdminShell />}><Route path="/" element={strict ? <StrictMode><EquipmentPage /></StrictMode> : <EquipmentPage />} /></Route></Routes></MemoryRouter>);
it.each(['http', 'network'])('reports %s failure and retries to true empty', async kind => {
 handler = async () => { if (kind === 'network') throw Error('offline'); return { ok: false, status: 503 }; };
 mount(); await screen.findByRole('alert'); expect(screen.queryByText(/No tank mixes configured/)).not.toBeInTheDocument();
 handler = async () => ok([]); fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
 await screen.findByText(/No tank mixes configured/); expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
it.each(['tank_mixes', 'mixes'])('renders %s response', async key => {
 handler = async () => ok([mix], key); mount(); await screen.findByText(mix.name);
});
it.each([true, false])('ignores obsolete StrictMode completion success=%s', async success => {
 let release; let calls = 0; handler = async () => ++calls === 1 ? new Promise(resolve => { release = resolve; }) : ok();
 mount(true); await screen.findByText(mix.name);
 await act(async () => release(success ? ok([{ ...mix, name: 'Obsolete' }]) : { ok: false, status: 503 }));
 expect(screen.getByText(mix.name)).toBeInTheDocument(); expect(screen.queryByText('Obsolete')).not.toBeInTheDocument(); expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
it('ignores load completion after unmount', async () => {
 let release; handler = () => new Promise(resolve => { release = resolve; }); const view = mount(); view.unmount();
 handler = async () => ok(); mount(); await screen.findByText(mix.name);
 await act(async () => release(ok([]))); expect(screen.getByText(mix.name)).toBeInTheDocument();
});
it('retains previous rows on post-recalculation refresh failure and retries', async () => {
 mount(); await screen.findByText(mix.name);
 handler = async (url, options) => options.method === 'POST' ? ok() : { ok: false, status: 503 };
 fireEvent.click(screen.getByRole('button', { name: 'Recalc', exact: true }));
 expect(await screen.findByRole('alert')).toHaveTextContent('costs may be out of date'); expect(screen.getByText(mix.name)).toBeInTheDocument();
 handler = async () => ok([{ ...mix, name: 'Refreshed mix' }]); fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
 await screen.findByText('Refreshed mix'); expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
it('shows every stored figure, with units and plain words', async () => {
 handler = async () => ok([{ ...mix, service_type: 'tree_shrub', tank_size_gal: 100, coverage_sqft: 12500, cost_per_tank: '48.2', cost_per_1000sf: 3.856, cost_incomplete: true,
  products: JSON.stringify([{ product_name: 'Synthetic product', rate_per_1000sf: 0.8, rate_unit: 'fl oz', oz_per_tank: 10, cost: 48.2 }]) }]);
 mount(); await screen.findByText(mix.name);
 for (const text of ['Tree shrub', '100 gal tank', 'covers 12,500 sq ft', '$48.20/tank', '$3.86/1000sf', 'incomplete — unpriced component excluded', 'Synthetic product', '0.8 fl oz', '10', '$48.20']) expect(screen.getByText(text)).toBeInTheDocument();
});
