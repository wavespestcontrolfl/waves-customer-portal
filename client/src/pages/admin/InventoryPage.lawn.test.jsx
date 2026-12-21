// @vitest-environment jsdom
// Owner 2026-12-19 admin audit: lawn facts and lawn copy from a phone. Both editors are popups now, and a
// tap outside a popup closes it, so typed copy must not go with it.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import InventoryPage from './InventoryPage';

vi.mock('../../hooks/useRenderedTabBeacon', () => ({ default: () => {} }));

const reply = (data) => ({ ok: true, status: 200, json: async () => data });
const FACTS = [
  { key: 'k1', needle: 'Synthetic herbicide', readiness: { status: 'ready_to_approve', eligible: true, missing: [] }, product: { id: 'p1', name: 'Synthetic herbicide 4L', publicSummary: 'Old summary', epaRegNumber: '000-111' } },
  { key: 'k2', needle: 'Synthetic fertilizer', readiness: { status: 'needs_facts', missing: ['EPA number'] }, product: { id: 'p2', name: 'Synthetic fertilizer 24-0-11' } },
];
const SUMMARY = { total: 2, needs_facts: 1, ready_to_approve: 1, approved: 0, missing_product: 0 };
const MODULES = [{ id: 'm1', key: 'synthetic_intro', version: 2, title: 'Intro', audience: 'estimate_packet', status: 'draft', plain_text: 'Old copy' }];
let saved;
beforeEach(() => {
  saved = () => reply({});
  vi.stubGlobal('localStorage', { getItem: () => 'synthetic-test' });
  vi.stubGlobal('fetch', vi.fn(async (url, opts = {}) => {
    const path = String(url);
    if (opts.method) return saved();
    if (path.endsWith('/lawn-outline-facts')) return reply({ facts: FACTS, summary: SUMMARY });
    if (path.endsWith('/content-modules')) return reply({ modules: MODULES });
    return reply({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const open = (tab) => render(
  <MemoryRouter initialEntries={[`/admin/inventory?tab=${tab}`]}><Routes>
    <Route element={<Outlet context={{ user: { role: 'admin' } }} />}><Route path="/admin/inventory" element={<InventoryPage />} /></Route>
  </Routes></MemoryRouter>,
);
const tap = (name, within_ = screen) => fireEvent.click(within_.getByRole('button', { name }));
const saves = () => fetch.mock.calls.filter(([, opts]) => opts?.method === 'PATCH').map(([url, opts]) => [String(url).split('/admin/')[1], JSON.parse(opts.body)]);

test('a status tab shows its count and only its products', async () => {
  open('lawnFacts');
  const tabs = within(await screen.findByRole('group', { name: 'Fact status' }));
  tap(/^Needs facts\s*1$/, tabs);
  expect(screen.getByText('Synthetic fertilizer')).toBeInTheDocument();
  expect(screen.queryByText('Synthetic herbicide')).not.toBeInTheDocument();
});

test.each([
  ['lawnFacts', 'Edit product fact', 'Public summary', 'Old summary'],
  ['lawnContent', 'Edit content module', 'Approved copy', 'Old copy'],
])('%s: closing asks only when something was typed, and Cancel keeps it', async (tab, editor, field, before) => {
  open(tab);
  const edit = (await screen.findAllByRole('button', { name: 'Edit' }))[0];
  fireEvent.click(edit);
  tap('Close', within(screen.getByRole('dialog', { name: editor })));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

  fireEvent.click(screen.getAllByRole('button', { name: 'Edit' })[0]);
  expect(screen.getByLabelText(field)).toHaveValue(before);
  fireEvent.change(screen.getByLabelText(field), { target: { value: 'New words' } });
  tap('Close', within(screen.getByRole('dialog', { name: editor })));
  const ask = await screen.findByRole('dialog', { name: 'Confirmation' });
  expect(ask).toHaveTextContent('Close without saving?');
  tap('Cancel', within(ask));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Confirmation' })).not.toBeInTheDocument());
  expect(screen.getByLabelText(field)).toHaveValue('New words');
  expect(saves()).toEqual([]);
});

test('the fact editor opens on the stored facts and sends them back with the change', async () => {
  open('lawnFacts');
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]);
  expect(screen.getByLabelText('EPA registration number')).toHaveValue('000-111');
  expect(screen.getByLabelText('Label version')).toHaveValue('');
  fireEvent.change(screen.getByLabelText('Label version'), { target: { value: 'Rev 3' } });
  const choices = (label) => [...screen.getByLabelText(label).options].map((option) => option.value);
  expect(choices('Visibility')).toEqual(['internal_only', 'portal_only', 'public']);
  expect(choices('Content status')).toEqual(['draft', 'approved_for_portal', 'approved_for_public', 'retired']);
  fireEvent.change(screen.getByLabelText('Visibility'), { target: { value: 'portal_only' } });
  tap('Save');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(saves()).toEqual([['inventory/lawn-outline-facts/p1', {
    approve: false, epaRegNumber: '000-111', labelVersion: 'Rev 3', publicSummary: 'Old summary', portalSummary: '', customerSafetySummary: '',
    customerPrecautionSummary: '', petKidGuidanceText: '', reentrySummary: '', labelSourceUrl: '', labelVerifiedAt: '', productType: '',
    customerVisibility: 'portal_only', contentStatus: 'draft',
  }]]);
});

test('Save + Approve sends the typed copy with the approval', async () => {
  open('lawnContent');
  fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
  fireEvent.change(screen.getByLabelText('Approved copy'), { target: { value: 'New words' } });
  tap('Save + Approve');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(saves()).toEqual([['service-outlines/content-modules/m1', expect.objectContaining({ plainText: 'New words', status: 'approved' })]]);
});

test.each([
  ['lawnFacts', 'Public summary'],
  ['lawnContent', 'Approved copy'],
])('%s: the form is locked while it saves, and a refused save keeps the typed copy', async (tab, field) => {
  let refuse;
  saved = () => new Promise((resolve) => { refuse = () => resolve({ ok: false, status: 400, json: async () => ({ error: 'Synthetic refusal' }) }); });
  open(tab);
  fireEvent.click((await screen.findAllByRole('button', { name: 'Edit' }))[0]);
  fireEvent.change(screen.getByLabelText(field), { target: { value: 'New words' } });
  tap('Save');
  await waitFor(() => expect(screen.getByLabelText(field)).toBeDisabled());
  tap('Save + Approve');
  refuse();
  expect(await screen.findByText('Synthetic refusal')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByLabelText(field)).toBeEnabled());
  expect(screen.getByLabelText(field)).toHaveValue('New words');
  expect(saves()).toHaveLength(1);
});
