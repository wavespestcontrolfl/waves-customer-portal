// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EquipmentPage from './EquipmentPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));
vi.mock('./EquipmentMaintenancePage', () => ({ default: () => null }));
vi.mock('./EquipmentCalibrationPanel', () => ({ default: () => null }));

const ITEM = { id: 'item-1', name: 'Synthetic blower', category: 'tool', status: 'active' };
let rows;
let reply;
const deletes = () => fetch.mock.calls.filter(([, o]) => o?.method === 'DELETE').map(([url]) => url);
beforeEach(() => {
  rows = [ITEM];
  reply = () => { rows = []; return { ok: true, json: async () => ({ deleted: true }) }; };
  vi.stubGlobal('fetch', vi.fn(async (url, options) => (options?.method === 'DELETE' ? reply() : { ok: true, json: async () => ({ equipment: rows }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const Shell = () => <Outlet context={{ user: { role: 'admin' } }} />;
async function openForm() {
  render(<MemoryRouter><Routes><Route element={<Shell />}><Route path="/" element={<EquipmentPage />} /></Route></Routes></MemoryRouter>);
  fireEvent.click(await screen.findByText(ITEM.name));
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
  return within(await screen.findByRole('dialog'));
}

it('asks first, then deletes the item', async () => {
  const dialog = await openForm();
  expect(deletes()).toEqual([]);
  fireEvent.click(dialog.getByRole('button', { name: 'Delete' }));
  await screen.findByText('Equipment deleted');
  expect(deletes()).toEqual(['/api/admin/equipment/equipment/item-1']);
  await waitFor(() => expect(screen.queryByText(ITEM.name)).not.toBeInTheDocument());
});

it('Cancel deletes nothing', async () => {
  const dialog = await openForm();
  fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(deletes()).toEqual([]);
});

it('a refusal stays on the open form', async () => {
  reply = () => ({ ok: false, status: 409, json: async () => ({ error: 'Synthetic blower has truck checks.' }) });
  const dialog = await openForm();
  fireEvent.click(dialog.getByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('Synthetic blower has truck checks.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
});
