// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import Customer360ProfileV2 from './Customer360ProfileV2';

vi.mock('./AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => null }));
vi.mock('../../pages/admin/SchedulePage', () => ({ ZoneMarkingStep: () => null, StationMarkingStep: () => null }));
vi.mock('../../hooks/useFeatureFlag', () => ({ useFeatureFlagReady: () => ({ enabled: false, ready: true }) }));
const MAIN = { id: 'p1', label: 'Main house', is_primary: true, active: true };
const LAKE = { id: 'p2', label: 'Lake house', is_primary: false, active: true };
vi.mock('./CustomerPropertiesPanelV2', () => ({
  default: ({ onPropertiesLoaded }) => (
    <>
      <button type="button" onClick={() => onPropertiesLoaded([MAIN, LAKE])}>Both homes</button>
      <button type="button" onClick={() => onPropertiesLoaded([MAIN])}>Main home only</button>
    </>
  ),
}));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('drops the open edits of another home when it leaves the list, so they are never saved to the main home', async () => {
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  const customer = { id: 'customer-a', firstName: 'Avery', lastName: 'Customer', address: { line1: '1 Main St' }, active: true };
  const lists = ['invoices', 'cards', 'paymentMethodConsents', 'contracts', 'photos', 'customerDiscounts', 'complianceRecords', 'services',
    'payments', 'scheduled', 'upcomingScheduled', 'accountProperties', 'annualPrepayTerms'];
  const detail = { customer, preferences: {}, notificationPrefs: {}, healthScore: {}, ...Object.fromEntries(lists.map((key) => [key, []])) };
  vi.stubGlobal('fetch', vi.fn(async (url) => new Response(JSON.stringify(
    String(url).includes('propertyId=p2') ? { preferences: {}, isSecondary: true }
      : String(url).endsWith('/admin/customers/customer-a') ? detail : {},
  ), { headers: { 'Content-Type': 'application/json' } })));
  render(<Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} />, { wrapper: MemoryRouter });
  fireEvent.click(await screen.findByRole('tab', { name: 'Property' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Both homes' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Lake house' }));
  const edit = () => screen.getByRole('button', { name: 'Edit Access & Preferences' });
  await waitFor(() => expect(edit()).toBeEnabled());
  fireEvent.click(edit());
  expect(await screen.findByRole('button', { name: 'Save' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Main home only' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
});
