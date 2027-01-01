// @vitest-environment jsdom
// Tax > Assets > Mileage (accounting audit 2026-10-30): + Trip opens
// the form, and its Save posts the route's own field names (tripDate, distanceMiles…), so a normal manual trip saves
// (ACC-03); Sync from Bouncie sends no dates and reports the range the server
// synced (ACC-04).
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MileageTab } from './TaxPage.jsx';
import { etDateString } from '../../lib/timezone';

let posts;
let refuse; // the server's answer to a save, when it says no

beforeEach(() => {
  posts = [];
  refuse = null;
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (input, options = {}) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    const json = (data) => ({ ok: true, json: async () => data });
    if (options.method === 'POST') {
      posts.push({ path, body: options.body === undefined ? undefined : JSON.parse(options.body) });
      if (path.endsWith('/mileage/sync-bouncie')) {
        return json({ success: true, startDate: '2026-10-25', endDate: '2026-10-31', tripsImported: 2, totalMiles: 18.4, deductionAmount: 12.88, skipped: 1 });
      }
      return refuse || json({ success: true, entry: { id: 'mileage-1' } });
    }
    if (path.endsWith('/mileage/stats')) return json({ year: '2026', totalMiles: 0, totalDeduction: 0, tripCount: 0, irsRate: 0.7, byPurpose: [], byMonth: [] });
    return json({ entries: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const openForm = async () => fireEvent.click(await screen.findByRole('button', { name: 'Add trip' }));
const typeTrip = () => {
  fireEvent.change(screen.getByLabelText('From'), { target: { value: 'Shop' } });
  fireEvent.change(screen.getByLabelText('To'), { target: { value: 'Job site' } });
  fireEvent.change(screen.getByLabelText('Miles'), { target: { value: '12.5' } });
};
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

it('the form waits behind + Trip, and its X closes it and sends nothing', async () => {
  render(<MileageTab />);
  expect(await screen.findByRole('button', { name: 'Add trip' })).toHaveTextContent('+ Trip');
  expect(screen.queryByLabelText('Miles')).toBeNull();
  await openForm();
  typeTrip();
  fireEvent.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByLabelText('Miles')).toBeNull();
  expect(posts).toEqual([]);
});

it('a failed save keeps the form open with what was typed, and says why', async () => {
  refuse = { ok: false, status: 422, json: async () => ({ error: 'Synthetic refusal' }) };
  render(<MileageTab />);
  await openForm();
  typeTrip();
  save();
  expect(await screen.findByText('Failed: Synthetic refusal')).toBeInTheDocument();
  expect(screen.getByLabelText('From')).toHaveValue('Shop');
  expect(screen.getByLabelText('To')).toHaveValue('Job site');
  expect(screen.getByLabelText('Miles')).toHaveValue(12.5);
  refuse = null;
  save();
  await waitFor(() => expect(screen.queryByLabelText('Miles')).toBeNull());
  expect(screen.queryByText('Failed: Synthetic refusal')).toBeNull();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
});

it('Save posts the route field names with the typed miles and addresses, then closes the form', async () => {
  render(<MileageTab />);
  await openForm();
  typeTrip();
  save();
  await waitFor(() => expect(posts).toHaveLength(1));
  expect(posts[0].path).toBe('/api/admin/tax/mileage');
  expect(posts[0].body).toEqual({
    tripDate: etDateString(),
    startAddress: 'Shop',
    endAddress: 'Job site',
    distanceMiles: '12.5',
    purpose: 'business',
    notes: '',
  });
  await waitFor(() => expect(screen.queryByLabelText('Miles')).toBeNull());
  await waitFor(() => expect(screen.getByRole('button', { name: 'Add trip' })).toBeEnabled());
  await openForm();
  expect(screen.getByLabelText('From')).toHaveValue('');
});

it('Sync from Bouncie sends no dates and reports the range the server synced', async () => {
  render(<MileageTab />);
  fireEvent.click(await screen.findByRole('button', { name: 'Sync from Bouncie' }));
  await screen.findByRole('dialog', { name: 'Confirmation' });
  expect(posts).toEqual([{ path: '/api/admin/tax/mileage/sync-bouncie', body: undefined }]);
  expect(screen.getByRole('dialog')).toHaveTextContent(/^Bouncie sync \(2026-10-25 to 2026-10-31\): 2 trips imported/);
});
