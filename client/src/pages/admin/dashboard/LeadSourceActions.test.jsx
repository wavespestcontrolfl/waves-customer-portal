// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { adminFetch } from '../../../utils/admin-fetch';
import LeadSourceActions from './LeadSourceActions';
import LostReasonsCard from './LostReasonsCard';

vi.mock('../../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
beforeEach(() => adminFetch.mockResolvedValue({ sources: [{ id: 'source-1', name: 'Synthetic mailer' }] }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const posted = () => adminFetch.mock.calls.filter(([, options]) => options?.method === 'POST')
  .map(([path, { body }]) => [path, JSON.parse(body)]);

it('logs a cost against the picked source, filed under the 1st, and refreshes the card', async () => {
  const onSaved = vi.fn();
  render(<LeadSourceActions onSaved={onSaved} />);
  fireEvent.click(screen.getByRole('button', { name: 'Log cost' }));
  const dialog = within(await screen.findByRole('dialog', { name: 'Log cost' }));
  expect(dialog.getByRole('button', { name: 'Log cost' })).toBeDisabled();
  fireEvent.change(dialog.getByLabelText(/^Source/), { target: { value: 'source-1' } });
  fireEvent.change(dialog.getByLabelText(/^Month/), { target: { value: '2026-12-17' } });
  fireEvent.change(dialog.getByLabelText(/^Cost amount/), { target: { value: '120' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Log cost' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(posted()).toEqual([['/admin/leads/sources/source-1/cost', { cost_category: 'monthly_fee', month: '2026-12-01', cost_amount: '120' }]]);
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the popup and what was typed when a new source is refused', async () => {
  render(<LeadSourceActions />);
  fireEvent.click(screen.getByRole('button', { name: 'Add source' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Add source' }));
  adminFetch.mockRejectedValueOnce(new Error('Name is taken'));
  fireEvent.change(dialog.getByLabelText(/^Name/), { target: { value: 'Synthetic flyer' } });
  fireEvent.click(dialog.getByRole('button', { name: 'Add source' }));
  expect(await dialog.findByRole('alert')).toHaveTextContent('Name is taken');
  expect(dialog.getByLabelText(/^Name/)).toHaveValue('Synthetic flyer');
  expect(posted()).toEqual([['/admin/leads/sources', { source_type: 'phone_tracking', cost_type: 'per_month', name: 'Synthetic flyer' }]]);
});

it('names lost reasons in words, a code the popup does not list included', () => {
  render(<LostReasonsCard reasons={[{ reason: 'no_response', count: 3 }, { reason: 'moved_away', count: 1 }]} />);
  expect(screen.getByText('No response')).toBeInTheDocument();
  expect(screen.getByText('moved away')).toBeInTheDocument();
});
