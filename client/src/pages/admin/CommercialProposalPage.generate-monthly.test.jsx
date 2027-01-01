// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import CommercialProposalPage from './CommercialProposalPage';

const line = { description: 'Commercial Lawn: 8 applications per year.', taxable: false, needsPrice: false };
const NOTE = 'Type the monthly price for Commercial Lawn. The rough number is $4,419.29 a month. Check it first.';
let puts; let draft; let loaded; let fromBid;
beforeEach(() => {
  puts = [];
  fromBid = false;
  loaded = { enabled: false, synthesized: true, title: 'Synthetic proposal', taxRate: 0, buildingUse: 'residential', buildings: [] };
  localStorage.setItem('waves_admin_token', 'synthetic-token');
  vi.stubGlobal('fetch', vi.fn(async (url, options = {}) => {
    if (options.method === 'PUT') puts.push(JSON.parse(options.body));
    const data = String(url).endsWith('/proposal/generated') ? { draft } : {
      bidToolsEnabled: true, prospectBrief: fromBid ? { bidId: 'b1' } : null, proposal: loaded, familyRegistry: { lawn: { taxable: false }, other: { taxable: true } },
      estimate: { id: 'synthetic-proposal', status: 'draft', editVersion: 'v1', customerName: 'Synthetic HOA' },
    };
    return { ok: true, status: 200, json: async () => structuredClone(data), clone() { return this; } };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
const generate = async (monthlyLines, warnings = [], more = {}) => {
  draft = { monthlyLines, programs: null, correctiveWork: null, warnings, ...more };
  open();
  await screen.findByDisplayValue('Synthetic proposal');
  fireEvent.click(screen.getByRole('button', { name: 'Generate from estimate' }));
};
const open = () => render(<MemoryRouter initialEntries={['/estimates/synthetic-proposal/proposal']}><Routes><Route path="/estimates/:estimateId/proposal" element={<CommercialProposalPage />} /></Routes></MemoryRouter>);
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Save' }));

it('a commercial plan fills in as a monthly line and saves at that price', async () => {
  await generate([{ ...line, unitPrice: 141.11 }]);
  await screen.findByDisplayValue(line.description);
  save();
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].proposal.buildings[0].lineItems).toEqual([expect.objectContaining({ description: line.description, quantity: 1, unitPrice: 141.11, frequency: 'monthly', taxable: false })]);
});

it('a rough price comes in blank and nothing saves until a price is typed', async () => {
  await generate([{ ...line, unitPrice: null, needsPrice: true }], [NOTE]);
  await screen.findByText(NOTE);
  save();
  await screen.findByText('Type the monthly price for “Commercial Lawn”.');
  expect(puts).toHaveLength(0);
  fireEvent.change(screen.getByLabelText(/unit price/i), { target: { value: '4500' } });
  save();
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(Number(puts[0].proposal.buildings[0].lineItems[0].unitPrice)).toBe(4500);
});

it('lines someone already wrote are never replaced', async () => {
  loaded = { ...loaded, enabled: true, synthesized: false, buildings: [{ name: 'Office', lineItems: [{ description: 'My own line', quantity: 1, unitPrice: 100, frequency: 'monthly' }] }] };
  await generate([{ ...line, unitPrice: 141.11 }]);
  await screen.findByText('Nothing was generated: this proposal already has line items. Clear them first.');
  expect(screen.getByDisplayValue('My own line')).toBeInTheDocument();
});

it('removing a service also removes the customer duties that came with it', async () => {
  await generate([{ ...line, family: 'lawn', unitPrice: 100 }, { ...line, family: 'pest', description: 'Commercial Pest: 12 applications per year.', unitPrice: 200 }], [], {
    customerResponsibilities: ['Keep irrigation running', 'Provide access'], responsibilitiesByFamily: { lawn: ['Keep irrigation running', 'Provide access'], pest: ['Provide access'] },
  });
  await screen.findByDisplayValue(line.description);
  expect(screen.getByLabelText('Customer responsibilities')).toHaveValue('Keep irrigation running\nProvide access');
  fireEvent.click(screen.getAllByRole('button', { name: /remove line/i })[0]);
  expect(screen.getByLabelText('Customer responsibilities')).toHaveValue('Provide access');
  save();
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].proposal.buildings[0].lineItems).toEqual([expect.objectContaining({ family: 'pest', unitPrice: 200 })]);
});

it('adding and removing a blank program keeps the duties of the monthly line', async () => {
  await generate([{ ...line, family: 'pest', unitPrice: 200 }], [], {
    customerResponsibilities: ['Provide access'], responsibilitiesByFamily: { pest: ['Provide access'] },
  });
  await screen.findByDisplayValue(line.description);
  fireEvent.click(screen.getByRole('button', { name: 'Add program' }));
  fireEvent.click(screen.getByRole('button', { name: 'Blank program' }));
  fireEvent.change(screen.getByLabelText('Service family'), { target: { value: 'lawn' } });
  expect(screen.getByLabelText('Customer responsibilities')).toHaveValue('Provide access');
  fireEvent.click(screen.getByRole('button', { name: 'Remove program' }));
  expect(screen.getByLabelText('Customer responsibilities')).toHaveValue('Provide access');
});

it('each site of a bid is its own building, and a blank price names its site', async () => {
  const pest = { ...line, family: 'pest', description: 'Commercial Pest Control: 12 applications per year.', needsPrice: true, unitPrice: null };
  await generate([{ ...pest, site: { name: 'North office', address: '1 Sample Way' } }, { ...pest, site: { name: 'South office', address: null } }]);
  await screen.findByDisplayValue('North office');
  fireEvent.change(screen.getAllByLabelText(/unit price/i)[0], { target: { value: '100' } });
  save();
  await screen.findByText('Type the monthly price for “Commercial Pest Control” at South office.');
  fireEvent.change(screen.getAllByLabelText(/unit price/i)[1], { target: { value: '300' } });
  save();
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].proposal.buildings.map((b) => [b.name, b.note, b.lineItems.length, Number(b.lineItems[0].unitPrice)])).toEqual([['North office', '1 Sample Way', 1, 100], ['South office', null, 1, 300]]);
});

it('one-time work from a bid comes in blank and saves only once it has a price', async () => {
  await generate([], [], { correctiveWork: [{ family: 'termite', label: 'Termite pre-treatment, Building 3', amount: null, needsPrice: true, includes: [], taxable: true }] });
  await screen.findByDisplayValue('Termite pre-treatment, Building 3');
  save();
  await screen.findByText('Type the price for “Termite pre-treatment, Building 3”.');
  expect(puts).toHaveLength(0);
  fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '850' } });
  save();
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].proposal.correctiveWork).toEqual([expect.objectContaining({ label: 'Termite pre-treatment, Building 3', amount: 850, family: 'termite' })]);
  expect(puts[0].proposal.buildings).toEqual([]);
});

it('saved one-time lawn work stays untaxed when the building use changes to business', async () => {
  loaded = { ...loaded, enabled: true, synthesized: false, correctiveWork: [{ id: 'w1', family: 'lawn', label: 'Mole cricket treatment', amount: 500, taxable: false, includes: [] }] };
  open();
  await screen.findByDisplayValue('Mole cricket treatment');
  fireEvent.change(screen.getByLabelText('Building use'), { target: { value: 'nonresidential' } });
  save();
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].proposal.correctiveWork).toEqual([expect.objectContaining({ family: 'lawn', taxable: false })]);
});

const formLine = { family: 'lawn', description: 'Product cost: granular', taxable: false, needsPrice: true, unitPrice: null, frequency: 'one_time', unit: 'lb', quantity: null };
it('a quote a bid started opens with its lines filled in, and nothing saves by itself', async () => {
  fromBid = true;
  draft = { monthlyLines: [formLine], programs: null, correctiveWork: null, warnings: [] };
  open();
  await screen.findByDisplayValue(formLine.description);
  expect(puts).toHaveLength(0);
  save();
  await screen.findByText('Type the price for “Product cost: granular”.');
  fireEvent.change(screen.getByLabelText(/unit price/i), { target: { value: '1.25' } });
  save();
  await screen.findByText('Type the quantity for “Product cost: granular”.');
  expect(puts).toHaveLength(0);
  fireEvent.change(screen.getByLabelText('Quantity'), { target: { value: '4200' } });
  save();
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].proposal.buildings[0].lineItems).toEqual([expect.objectContaining({ description: formLine.description, unit: 'lb', frequency: 'one_time', family: 'lawn' })]);
  expect(Number(puts[0].proposal.buildings[0].lineItems[0].quantity)).toBe(4200);
});

it.each([['a saved quote', { enabled: true, synthesized: false, buildings: [{ name: 'Office', lineItems: [{ description: 'My own line', quantity: 1, unitPrice: 100, frequency: 'monthly' }] }] }, true], ['a quote no bid started', {}, false]])('%s opens as it is', async (_name, over, bid) => {
  fromBid = bid;
  loaded = { ...loaded, ...over };
  open();
  await screen.findByDisplayValue('Synthetic proposal');
  expect(fetch.mock.calls.some(([url]) => String(url).endsWith('/proposal/generated'))).toBe(false);
});
