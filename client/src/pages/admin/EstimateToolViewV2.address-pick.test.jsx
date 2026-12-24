// @vitest-environment jsdom
// The address box on the estimate: changing the address is replacing the property, so the price worked out
// for the old one cannot be saved or sent under the new one.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';

vi.mock('../../components/admin/EstimateSendDialog', () => ({ useEstimateSend: () => vi.fn() }));

const HOME = { line1: '418 Oak St', line2: '', city: 'Bradenton', zip: '34205' };
const notice = {
  kind: 'differs', heading: 'Two different addresses', message: 'On this estimate: 418 Oak St.\nHeard on the Dec 23 call: 412 Oak St.', cardId: 'card-1', callId: 'call-1',
  selected: HOME, edit: 'estimate', actions: ['keep', 'change'], choices: { keep: '418 Oak St', change: '412 Oak St', address: { ...HOME, line1: '412 Oak St' }, ready: true, homeId: null },
};
const result = { recurring: { tier: 'Bronze', grandTotal: 50, annualAfterDiscount: 600, services: [{ service: 'pest_control', name: 'Pest Control', mo: 50, annual: 600 }] }, oneTime: { total: 0, items: [] }, results: {}, totals: { year2mo: 50, year1: 600 } };
const source = { id: 'est-pick', status: 'draft', editable: true, editVersion: 'v1', customerId: 'cust-1', customerName: 'Sample Customer', customerPhone: '+19415550100', customerEmail: 'sample@example.invalid', address: '418 Oak St, Bradenton, FL 34205', propertyId: 'home-1', inputs: { svcPest: true, homeSqFt: '2000', lotSqFt: '6000' }, engineRequest: { profile: { homeSqFt: 2000, lotSqFt: 6000 }, selectedServices: ['PEST'], options: {} }, result, token: 'tok' };
const response = (data) => Promise.resolve({ ok: true, status: 200, json: async () => data, clone() { return this; }, text: async () => JSON.stringify(data) });

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'fixture');
  vi.stubGlobal('fetch', vi.fn((url) => {
    const path = String(url);
    if (path.endsWith('/edit-source')) return response(structuredClone(source));
    if (path.includes('/admin/triage?')) return response({ items: [], address_notice: path.includes('418+Oak') ? notice : null });
    if (path.includes('/discounts')) return response([]);
    return response({});
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

it('changing the address drops the finished price and its measurements, as typing a new address does', async () => {
  render(<MemoryRouter><EstimateToolViewV2 editEstimateId="est-pick" /></MemoryRouter>);
  expect(await screen.findByRole('button', { name: 'Regenerate' })).toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: 'Change to 412 Oak St' }, { timeout: 4000 }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save address' }));
  await screen.findByDisplayValue('412 Oak St, Bradenton, FL 34205');
  expect(screen.getByLabelText('Home Sq Ft')).toHaveValue(null);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Regenerate' })).toBeNull());
  expect(screen.getByRole('button', { name: 'Generate Estimate' })).toBeInTheDocument();
});
