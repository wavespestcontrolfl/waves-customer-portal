// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../../utils/admin-fetch';
import LeadSourceActions from './LeadSourceActions';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
const SOURCES = [
  { id: 'mine', name: 'Synthetic mailer', source_type: 'other', channel: null, cost_type: 'per_month', monthly_cost: '10.00', built_in: false },
  { id: 'seeded', name: 'Yard sign', source_type: 'yard_sign', cost_type: 'free', monthly_cost: '0.00', built_in: true },
];
const COST = { id: 7, month: '2026-11-01', cost_amount: '40.00', cost_category: 'ad_spend', notes: null };
let costs;
beforeEach(() => {
  costs = [COST];
  adminFetch.mockImplementation(async (path, options) => {
    if (options?.method === 'DELETE' && path.includes('/costs/')) costs = [];
    if (path === '/admin/leads/sources') return { sources: SOURCES };
    return path.endsWith('/costs') ? { costs } : {};
  });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const writes = () => adminFetch.mock.calls.filter(([, options]) => options?.method).map(([path, { method, body }]) => [method, path, body && JSON.parse(body)]);
const openEdit = async (id) => {
  const onSaved = vi.fn();
  render(<LeadSourceActions onSaved={onSaved} />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit source' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Edit source' }));
  expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled();
  fireEvent.change(dialog.getByLabelText(/^Source/), { target: { value: id } });
  await screen.findByText('$40.00');
  return onSaved;
};
const button = (name) => screen.getByRole('button', { name });

it('fills in the picked source and saves it', async () => {
  const onSaved = await openEdit('mine');
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Spring mailer' } });
  fireEvent.click(button('Save'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(writes()).toEqual([['PUT', '/admin/leads/sources/mine', expect.objectContaining({ name: 'Spring mailer', source_type: 'other', monthly_cost: '10.00' })]]);
});

it('a built-in source offers its cost only, and no Delete', async () => {
  await openEdit('seeded');
  expect(screen.queryByLabelText(/^Name/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  fireEvent.change(screen.getByLabelText(/^Monthly cost/), { target: { value: '30' } });
  fireEvent.click(button('Save'));
  await waitFor(() => expect(writes()).toEqual([['PUT', '/admin/leads/sources/seeded', { cost_type: 'free', monthly_cost: '30' }]]));
});

it('Delete asks first; Cancel keeps the source and the form', async () => {
  await openEdit('mine');
  fireEvent.click(button('Delete'));
  const question = async () => within((await screen.findByText('Delete “Synthetic mailer”?')).closest('[role="dialog"]'));
  fireEvent.click((await question()).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(button('Delete')).toBeEnabled());
  expect(writes()).toEqual([]);
  adminFetch.mockImplementationOnce(async () => { throw new Error('Synthetic mailer has 1 lead, so it was not deleted.'); });
  fireEvent.click(button('Delete'));
  fireEvent.click((await question()).getByRole('button', { name: 'Delete' }));
  expect(await screen.findByText('Synthetic mailer has 1 lead, so it was not deleted.')).toBeInTheDocument();
});

it("another source's costs leave the screen, even when the new source's costs do not load", async () => {
  await openEdit('mine');
  adminFetch.mockImplementationOnce(async () => { throw new Error('no answer'); });
  fireEvent.change(screen.getByLabelText(/^Source \*|^Source$/), { target: { value: 'seeded' } });
  expect(screen.queryByText('$40.00')).toBeNull();
  expect(await screen.findByText('Logged costs did not load: no answer')).toBeInTheDocument();
  expect(screen.queryByText('$40.00')).toBeNull();
});

it('fixes a logged cost, then goes back to the source', async () => {
  await openEdit('mine');
  fireEvent.click(button('Edit Nov 2026 ad spend'));
  expect(screen.getByLabelText(/^Month/)).toHaveValue('2026-11-01');
  fireEvent.change(screen.getByLabelText(/^Cost amount/), { target: { value: '45' } });
  fireEvent.click(button('Save'));
  await waitFor(() => expect(writes()).toEqual([['PUT', '/admin/leads/sources/mine/costs/7', { month: '2026-11-01', cost_amount: '45', cost_category: 'ad_spend', notes: '' }]]));
  expect(await screen.findByRole('dialog', { name: 'Edit source' })).toBeInTheDocument();
});

it('opening a logged cost keeps what was typed on the source; picking another source drops it', async () => {
  await openEdit('mine');
  fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'Spring mailer' } });
  fireEvent.click(button('Edit Nov 2026 ad spend'));
  fireEvent.click(button('Cancel'));
  expect(await screen.findByLabelText(/^Name/)).toHaveValue('Spring mailer');
  const pickAgain = (id) => fireEvent.change(screen.getByLabelText(/^Source \*|^Source$/), { target: { value: id } });
  pickAgain('seeded');
  pickAgain('mine');
  expect(screen.getByLabelText(/^Name/)).toHaveValue('Synthetic mailer');
  await screen.findByText('$40.00');
});

it('the bin on a cost asks first, then the cost leaves the list', async () => {
  await openEdit('mine');
  fireEvent.click(button('Delete Nov 2026 ad spend'));
  const question = within((await screen.findByText('Delete $40.00 for Nov 2026 ad spend?')).closest('[role="dialog"]'));
  expect(writes()).toEqual([]);
  fireEvent.click(question.getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(screen.queryByText('$40.00')).toBeNull());
  expect(writes()).toEqual([['DELETE', '/admin/leads/sources/mine/costs/7', undefined]]);
});
