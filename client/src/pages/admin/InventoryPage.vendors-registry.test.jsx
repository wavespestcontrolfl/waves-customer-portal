// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: vendor logins and the product registry work from a phone.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import InventoryPage from './InventoryPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });
const VENDOR = {
  id: 'v1', name: 'Synthetic Supply', type: 'distributor', active: true, hasCredentials: true, productCount: 4, bestPriceCount: 2,
  website: 'https://supply.example', loginUsername: 'synthetic-user', accountNumber: '1001',
};
const PRODUCTS = [
  { id: 'p1', name: 'Synthetic public bait', customerVisibility: 'public', contentStatus: 'approved_for_public', publicSummary: 'Bait.' },
  { id: 'p2', name: 'Synthetic portal gel', customerVisibility: 'portal_only', contentStatus: 'draft' },
  { id: 'p3', name: 'Synthetic internal dust', customerVisibility: 'internal_only', contentStatus: 'draft' },
];
let answerSave;
let vendors;
beforeEach(() => {
  answerSave = async () => reply({ success: true });
  vendors = [VENDOR];
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    if (opts.method) return answerSave();
    if (String(url).endsWith('/inventory/vendors')) return reply({ vendors });
    if (/\/inventory\?/.test(String(url))) return reply({ products: PRODUCTS, total: 3 });
    return reply({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = (tab) => render(
  <MemoryRouter initialEntries={[`/admin/inventory?tab=${tab}`]}><Routes>
    <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>,
);
const openVendor = async () => fireEvent.click(await screen.findByRole('button', { name: /Synthetic Supply/ }));
const puts = () => fetch.mock.calls.filter(([, opts]) => opts?.method === 'PUT')
  .map(([url, opts]) => [String(url).split('/admin/inventory/')[1], JSON.parse(opts.body)]);

test('a double tap saves a vendor login once, and a blank password goes out blank so the saved one stays', async () => {
  open('vendors');
  await openVendor();
  fireEvent.click(screen.getByRole('button', { name: 'Edit login' }));
  expect(screen.getByLabelText('Username')).toHaveValue('synthetic-user');
  expect(screen.getByLabelText('New password')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('Account number'), { target: { value: '2002' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save login' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save login' }));
  expect(await screen.findByRole('button', { name: 'Edit login' })).toBeInTheDocument();
  expect(puts()).toEqual([['vendors/v1', {
    loginUsername: 'synthetic-user', loginEmail: '', loginPassword: '', accountNumber: '2002', loginUrl: '',
  }]]);
});

test('a login the server refuses keeps the form and what was typed', async () => {
  answerSave = async () => reply({ error: 'Synthetic refusal' }, 400);
  open('vendors');
  await openVendor();
  fireEvent.click(screen.getByRole('button', { name: 'Edit login' }));
  fireEvent.change(screen.getByLabelText('Account number'), { target: { value: '2002' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save login' }));
  expect(await screen.findByText('Failed: Synthetic refusal')).toBeInTheDocument();
  expect(screen.getByLabelText('Account number')).toHaveValue('2002');
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save login' })).toBeEnabled());
});

test('each registry view shows how many products it holds and lists only those', async () => {
  open('registry');
  const views = within(await screen.findByRole('group', { name: 'Registry view' }));
  expect(views.getAllByRole('button').map((tab) => tab.textContent.replace(/\s+/g, ' ').trim()))
    .toEqual(['All 3', 'Public 1', 'Portal 1', 'Drafts 2', 'Incomplete 1']);
  fireEvent.click(views.getByRole('button', { name: /Drafts/ }));
  expect(screen.queryByText('Synthetic public bait')).not.toBeInTheDocument();
  expect(screen.getByText('Synthetic portal gel')).toBeInTheDocument();
  fireEvent.click(views.getByRole('button', { name: /Incomplete/ }));
  expect(screen.getByText('Synthetic portal gel')).toBeInTheDocument();
  expect(screen.queryByText('Synthetic internal dust')).not.toBeInTheDocument();
});

test('a vendor row shows the logo that matches the vendor website, or a letter', async () => {
  const website = VENDOR.website;
  try {
    VENDOR.website = 'https://www.gemplers.com';
    open('vendors');
    const row = (await screen.findByText('Synthetic Supply')).closest('li');
    expect(row.querySelector('img')).toHaveAttribute('src', '/brands/gemplers.png');
    cleanup();
    VENDOR.website = website;
    open('vendors');
    expect(await screen.findByText('S')).toBeInTheDocument();
  } finally { VENDOR.website = website; }
});

test('a vendor is one line; a tap shows its login, with links only for web addresses', async () => {
  const saved = { ...VENDOR };
  try {
    Object.assign(VENDOR, { type: 'manufacturer_direct', loginUrl: 'javascript:alert(1)' });
    open('vendors');
    const row = await screen.findByRole('button', { name: /Synthetic Supply/ });
    expect(row).toHaveTextContent('Manufacturer direct');
    expect(row).toHaveTextContent('4 products');
    expect(screen.queryByText('synthetic-user')).not.toBeInTheDocument();
    fireEvent.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('synthetic-user')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://supply.example' })).toHaveAttribute('href', 'https://supply.example/');
    expect(screen.getByText('javascript:alert(1)').closest('a')).toBeNull();
    fireEvent.click(row);
    expect(screen.queryByText('synthetic-user')).not.toBeInTheDocument();
  } finally {
    delete VENDOR.loginUrl;
    Object.assign(VENDOR, saved);
  }
});

test('a search narrows the vendors, and a login being typed survives it and a tap on its row', async () => {
  open('vendors');
  await openVendor();
  const search = screen.getByRole('searchbox', { name: 'Search vendors' });
  fireEvent.change(search, { target: { value: 'nothing here' } });
  expect(screen.getByText('No vendors found')).toBeInTheDocument();
  fireEvent.change(search, { target: { value: 'supply distributor' } });
  fireEvent.click(screen.getByRole('button', { name: 'Edit login' }));
  fireEvent.change(screen.getByLabelText('Account number'), { target: { value: '2002' } });
  fireEvent.change(search, { target: { value: 'nothing here' } });
  await openVendor();
  expect(screen.getByLabelText('Account number')).toHaveValue('2002');
});

test('vendors are listed A to Z whatever the case, and one we stopped using shows only in a search', async () => {
  const vendor = (id, name, active = true) => ({ id, name, type: 'online', active });
  vendors = [vendor('1', 'synthetic Beta'), vendor('2', 'Synthetic Gamma'), vendor('3', 'Synthetic Alpha'), vendor('4', 'Synthetic Old Shop', false)];
  open('vendors');
  await screen.findByText('Synthetic Alpha');
  const names = () => screen.getAllByText(/^synthetic (alpha|beta|gamma|old shop)/i).map((el) => el.textContent);
  expect(names()).toEqual(['Synthetic Alpha', 'synthetic Beta', 'Synthetic Gamma']);
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search vendors' }), { target: { value: 'synthetic' } });
  expect(names()).toEqual(['Synthetic Alpha', 'synthetic Beta', 'Synthetic Gamma', 'Synthetic Old Shop · Inactive']);
});
