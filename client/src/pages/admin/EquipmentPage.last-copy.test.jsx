// @vitest-environment jsdom
// Contract rule 28: an Equipment tab keeps its search and filters while it loads, and opens again on its last rows, locked
// until the server answers, also when that read fails. A save keeps the rows and an open row on screen.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import EquipmentPage from './EquipmentPage';
import { _resetAdminReadCacheForTests } from '../../lib/adminReadCache';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const NAME = 'Synthetic Sprayer';
const ANSWERS = {
  '/equipment/equipment': { equipment: [{ id: 'e1', name: NAME, category: 'tool', status: 'active' }] },
  '/equipment/tank-mixes': { tank_mixes: [{ id: 'm1', name: NAME, products: [] }] },
  '/equipment/job-costs/summary': { totalJobs: 1, byServiceType: { [NAME]: { count: 1 } } },
  '/equipment-maintenance': { equipment: [{ id: 'f1', name: NAME, category: 'tool', status: 'active' }] },
  '/equipment-maintenance/alerts': { alerts: [] },
};
let waiting; // reads held back, or null to answer at once
let failing;
const answerAll = () => act(async () => { const held = waiting; waiting = null; held.forEach((go) => go()); });

beforeEach(() => {
  _resetAdminReadCacheForTests();
  waiting = null;
  failing = false;
  localStorage.setItem('waves_admin_token', 'synthetic-test');
  vi.stubGlobal('fetch', vi.fn((input) => {
    const path = new URL(String(input), 'http://localhost').pathname.replace('/api/admin', '');
    const answer = failing ? { ok: false, status: 503, json: async () => ({}) } : { ok: true, json: async () => ANSWERS[path] || {} };
    return waiting ? new Promise((resolve) => { waiting.push(() => resolve(answer)); }) : Promise.resolve(answer);
  }));
});
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

const Shell = () => <Outlet context={{ user: { role: 'admin' } }} />;
const mount = (tab) => render(<MemoryRouter initialEntries={[`/?tab=${tab}`]}><Routes>
  <Route element={<Shell />}><Route path="/" element={<EquipmentPage />} /></Route>
</Routes></MemoryRouter>);

it.each([
  ['assets', true],
  ['maintenance', true],
  ['tank-mixes', false],
  ['job-costs', false],
])('%s keeps its frame on a first load, and opens again on its last rows, locked until the server answers', async (tab, search) => {
  waiting = [];
  mount(tab);
  expect(await screen.findByText(/^Loading .+…$/)).toBeInTheDocument();
  if (search) expect(screen.getByRole('searchbox')).toBeEnabled();
  await answerAll();
  expect((await screen.findByText(NAME)).closest('[data-held]')).toBeNull();

  cleanup();
  waiting = [];
  mount(tab);
  expect(screen.getByText(NAME).closest('[data-held]')).not.toBeNull();
  await answerAll();
  await waitFor(() => expect(screen.getByText(NAME).closest('[data-held]')).toBeNull());
});

it.each(['assets', 'maintenance', 'tank-mixes'])('%s: last rows the server never confirmed stay locked when the read fails', async (tab) => {
  mount(tab);
  await screen.findByText(NAME);
  cleanup();
  failing = true;
  mount(tab);
  expect(await screen.findByRole('alert')).toBeInTheDocument();
  expect(screen.getByText(NAME).closest('[data-held]')).not.toBeNull();
});
