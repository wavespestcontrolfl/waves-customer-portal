// @vitest-environment jsdom
// Taxes page wording (admin audit 2026-12-19): a stored code is shown in plain
// words, and a service's tax state reads from its own row.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import TaxPage, { EquipmentTab, FilingCalendarTab } from './TaxPage.jsx';

const ANSWERS = {
  '/admin/tax/bank-import/status': { enabled: false },
  '/admin/tax/filings': { filings: [
    { id: 'f1', title: 'Example return Q1', dueDate: '2099-04-20', status: 'upcoming' },
    { id: 'f3', title: 'Example return Q2', dueDate: '2026-07-20', status: 'late' },
    { id: 'f2', title: 'Example return Q4', dueDate: '2026-01-20', status: 'filed', filedDate: '2026-01-10' },
  ] },
  '/admin/tax/equipment': { equipment: [
    { id: 'e1', name: 'Example sprayer 200', makeModel: 'Example sprayer', assetCategory: 'equipment', depreciationMethod: 'section_179', purchaseCost: 1200, currentBookValue: 0, accumulatedDepreciation: 1200, purchaseDate: '2026-01-05', active: true },
    { id: 'e2', name: 'Example trailer', makeModel: 'Sample 6x10', assetCategory: 'vehicle', depreciationMethod: 'SL', purchaseCost: 3000, currentBookValue: 3000, accumulatedDepreciation: 0, purchaseDate: '2026-02-01', active: true },
  ] },
  '/admin/tax/exemptions': { exemptions: [{ id: 'x1', customerName: 'Example Property Group LLC', exemptionType: 'nonprofit', certificateNumber: '85-0000000000C-1', expiryDate: '2099-02-01', verified: false }] },
  '/admin/tax/service-taxability': { services: [
    { id: 's1', serviceKey: 'pest_recurring', serviceLabel: 'Example pest control', isTaxable: true, taxCategory: 'pest_control', flStatuteRef: 'FL §212.05(1)(i)1' },
    { id: 's2', serviceKey: 'insp_std', serviceLabel: 'Example inspection', isTaxable: false, taxCategory: 'inspection' },
  ] },
};

beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  vi.stubGlobal('fetch', vi.fn(async (url) => ({ ok: true, json: async () => ANSWERS[String(url).replace(/^\/api/, '')] || {} })));
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

const open = (address) => {
  window.history.pushState(null, '', address);
  return render(<TaxPage />);
};
const cardOf = (text) => screen.getByText(text).closest('.ui-card');

it('an open filing shows its status once, in words, and only a late one carries a red mark', async () => {
  render(<FilingCalendarTab />);
  const upcomingRow = (await screen.findByText('Example return Q1')).closest('.ui-card');
  // the picked option of the status box, and no badge repeating it
  expect(within(upcomingRow).getAllByText('Upcoming')).toHaveLength(1);
  expect(within(upcomingRow).getAllByText('Late')).toHaveLength(1);
  expect(within(upcomingRow).getByText(/^In \d+ days$/)).toBeInTheDocument();
  // a late filing: the option, plus the mark
  expect(within(cardOf('Example return Q2')).getAllByText('Late')).toHaveLength(2);
  expect(within(cardOf('Example return Q2')).getByText(/^\d+ days overdue$/)).toBeInTheDocument();
  expect(within(cardOf('Example return Q4')).getByText('Filed')).toBeInTheDocument();
  expect(screen.queryByText('upcoming')).not.toBeInTheDocument();
  expect(screen.queryByText('filed')).not.toBeInTheDocument();
});

it('equipment names its category and its depreciation method in words', async () => {
  render(<EquipmentTab />);
  const sprayer = (await screen.findByText('Example sprayer 200')).closest('.ui-card');
  expect(within(sprayer).getByText('Equipment')).toBeInTheDocument();
  expect(within(sprayer).getByText('Section 179')).toBeInTheDocument();
  const trailer = cardOf('Example trailer');
  expect(within(trailer).getByText('Vehicle')).toBeInTheDocument();
  expect(within(trailer).getByText('Straight line')).toBeInTheDocument();
  expect(screen.queryByText('section_179')).not.toBeInTheDocument();
  // a make and model the name already carries is not printed again; another one is
  expect(within(sprayer).queryByText('Example sprayer')).not.toBeInTheDocument();
  expect(within(trailer).getByText('Sample 6x10')).toBeInTheDocument();
});

it('an exemption shows its type in words', async () => {
  open('/admin/tax?tab=exemptions');
  const row = (await screen.findByText('Example Property Group LLC')).closest('.ui-card');
  expect(within(row).getByText('Nonprofit')).toBeInTheDocument();
  expect(screen.queryByText('nonprofit')).not.toBeInTheDocument();
});

it('a taxable service row is a pressed button, an exempt one is not, and the internal key stays off the screen', async () => {
  open('/admin/tax?tab=services');
  const taxable = await screen.findByRole('button', { name: /Example pest control/ });
  expect(taxable).toHaveAttribute('aria-pressed', 'true');
  expect(within(taxable).getByText('Taxable')).toBeInTheDocument();
  expect(within(taxable).getByText('Pest control')).toBeInTheDocument();
  expect(within(taxable).getByText('FL §212.05(1)(i)1')).toBeInTheDocument();
  const exempt = screen.getByRole('button', { name: /Example inspection/ });
  expect(exempt).toHaveAttribute('aria-pressed', 'false');
  expect(within(exempt).getByText('Exempt')).toBeInTheDocument();
  expect(screen.queryByText('pest_recurring')).not.toBeInTheDocument();
  expect(screen.queryByText('insp_std')).not.toBeInTheDocument();
});
