// @vitest-environment jsdom
// The full form says a bait station visit closed as an inspection only is not billed
// (owner 2026-12-23), in the same words as the Complete service sheet. Synthetic data.
import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CompletionPanel } from './SchedulePage';

const service = {
  id: 'station-visit', customerId: 'station-property', serviceType: 'Termite Bait Station Service', scheduledDate: '2026-12-23',
  status: 'on_site', estimatedPrice: 95, createInvoiceOnComplete: true, completionProfile: { findingsType: 'termite_bait_station' },
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'technician' }));
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ flags: {}, actions: [], groups: [], stations: [] }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const outcome = () => screen.getByRole('option', { name: 'Inspection only' }).closest('select');
const open = (over = {}) => render(<CompletionPanel service={{ ...service, ...over }} products={[]} onClose={() => {}} onSubmit={vi.fn()} />);

it('says so only while Inspection only is picked', () => {
  open();
  expect(screen.queryByText(/won’t be billed/)).toBeNull();
  fireEvent.change(outcome(), { target: { value: 'inspection_only' } });
  expect(screen.getByText('This visit won’t be billed.')).toBeTruthy();
  fireEvent.change(outcome(), { target: { value: 'completed' } });
  expect(screen.queryByText(/won’t be billed/)).toBeNull();
});

it('promises nothing on a rodent trap check, which keeps its billing', () => {
  open({ completionProfile: { findingsType: 'rodent_trapping' } });
  fireEvent.change(outcome(), { target: { value: 'inspection_only' } });
  expect(screen.queryByText(/won’t be billed/)).toBeNull();
});
