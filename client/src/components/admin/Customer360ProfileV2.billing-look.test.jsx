// @vitest-environment jsdom
// The Billing tab: a balance that could not be verified never reads as zero, an invoice says only what is unusual
// about it, and lifetime revenue closes the tab.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import Customer360ProfileV2 from './Customer360ProfileV2';

vi.mock('./AuthenticatedCallAudio', () => ({ default: () => null }));
vi.mock('./CustomerRequestsPanel', () => ({ default: () => null }));
vi.mock('./CallBridgeLink', () => ({ default: ({ children }) => <span>{children}</span>, callViaBridge: vi.fn() }));
vi.mock('../../pages/admin/SchedulePage', () => ({ ZoneMarkingStep: () => null, StationMarkingStep: () => null }));

const json = (body) => Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
const invoice = (id, over) => ({ id, invoice_number: `INV-${id}`, created_at: '2026-06-01T12:00:00Z', total: 100, amount_due: 0, amount_paid: 100, status: 'paid', ...over });

async function openBilling(over) {
  const detail = {
    customer: { id: 'customer-a', firstName: 'Avery', lastName: 'Customer', active: true, billingMode: 'per_visit', tier: 'Silver', referralCode: 'AVERY10', lifetimeRevenue: 300, address: {} },
    notificationPrefs: {}, preferences: {}, healthScore: {}, invoices: [], cards: [], paymentMethodConsents: [], contracts: [], photos: [],
    customerDiscounts: [], complianceRecords: [], nutrientLedger: {}, services: [], payments: [], scheduled: [], upcomingScheduled: [], accountProperties: [], annualPrepayTerms: [],
    ...over,
  };
  vi.stubGlobal('fetch', vi.fn((url) => json(String(url).split('?')[0].endsWith('/customer-a') ? detail : {})));
  render(<MemoryRouter><Customer360ProfileV2 customerId="customer-a" onClose={vi.fn()} initialTab="billing" /></MemoryRouter>);
  return (await screen.findByText('Balance')).parentElement;
}

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  localStorage.setItem('waves_admin_user', JSON.stringify({ role: 'admin' }));
  vi.spyOn(window, 'matchMedia').mockImplementation((media) => ({ matches: false, media, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear(); });

it('calls an unverified balance Unverified, not $0.00', async () => {
  const balance = await openBilling({ billingSummary: { complete: false, openBalance: 0 } });
  expect(balance).toHaveTextContent('Unverified');
  expect(balance).not.toHaveTextContent('$0.00');
});

it('names the overdue part of the balance, and only what is unusual about an invoice', async () => {
  const balance = await openBilling({
    billingSummary: { complete: true, openBalance: 160, overdueBalance: 60, overdueCount: 1 },
    invoices: [invoice('1'), invoice('2', { status: 'overdue', amount_paid: 40, amount_due: 60 }),
      invoice('3', { status: 'sent', amount_paid: 0, credit_applied: 25, amount_due: 75 }), invoice('4', { status: 'sent', amount_paid: 0, amount_due: 100 })],
  });
  expect(balance).toHaveTextContent('$160.00');
  expect(balance).toHaveTextContent('$60.00 overdue');
  expect(screen.getByRole('link', { name: /INV-1/ })).not.toHaveTextContent(/paid/i);
  const partPaid = screen.getByRole('link', { name: /INV-2/ });
  expect(within(partPaid).getByText('Overdue')).toBeInTheDocument();
  expect(partPaid).toHaveTextContent('$100.00');
  expect(partPaid).toHaveTextContent('$60.00 left');
  expect(screen.getByRole('link', { name: /INV-3/ })).toHaveTextContent('$75.00 left'); // account credit, no payment
  expect(screen.getByRole('link', { name: /INV-4/ })).not.toHaveTextContent('left');
});

it('ends with lifetime revenue, and leaves discounts and the referral code to Summary', async () => {
  await openBilling({ customerDiscounts: [{ discount_name: 'Military', discount_type: 'percentage', discount_value: 5 }] });
  expect(screen.queryByText(/Military|AVERY10/)).not.toBeInTheDocument();
  expect(screen.getByText('Lifetime revenue').parentElement).toHaveTextContent('$300.00');
});
