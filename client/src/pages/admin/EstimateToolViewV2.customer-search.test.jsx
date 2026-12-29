// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import EstimateToolViewV2 from './EstimateToolViewV2';

const customer = { id: 'synthetic-search', firstName: 'Jamie', lastName: 'Fixture', address: '1 Synthetic Way' };
const response = (customers) => ({ ok: true, json: async () => ({ customers }) });
let search;
let leadSearch;
beforeEach(() => {
  localStorage.setItem('waves_admin_token', 'test-token');
  search = vi.fn(async () => response([customer]));
  leadSearch = vi.fn(async () => ({ ok: true, json: async () => ({ leads: [] }) }));
  vi.stubGlobal('fetch', vi.fn((url, options) => {
    if (String(url).startsWith('/api/admin/customers?')) return search(url, options);
    if (String(url).startsWith('/api/admin/leads?')) return leadSearch(url, options);
    return Promise.resolve({ ok: true, json: async () => ({}) });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); });
function input() {
  return screen.getByRole('searchbox', { name: 'Search customers by first name, last name, or full name' });
}
function mount() { render(<MemoryRouter><EstimateToolViewV2 /></MemoryRouter>); }

it.each(['Jamie', 'Fixture', '  Jamie Fixture  '])('passes %s to the shared name search and displays matches', async (term) => {
  mount();
  fireEvent.change(input(), { target: { value: term } });
  expect(screen.getByText('Searching customers…')).toBeInTheDocument();
  await screen.findByRole('button', { name: /Jamie Fixture/ });
  expect(search.mock.calls[0][0]).toBe(`/api/admin/customers?search=${encodeURIComponent(term.trim())}&suggest=1&view=compact&limit=100&page=1`);
});

it('distinguishes no matches from a failed request and recovers on the next search', async () => {
  search.mockResolvedValueOnce(response([])).mockResolvedValueOnce({ ok: false });
  mount();
  fireEvent.change(input(), { target: { value: 'Missing' } });
  await screen.findByText(/No customers or leads found/);
  fireEvent.change(input(), { target: { value: 'Failure' } });
  await screen.findByRole('alert');
  expect(screen.queryByText(/No customers or leads found/)).not.toBeInTheDocument();
  fireEvent.change(input(), { target: { value: 'Jamie' } });
  await screen.findByRole('button', { name: /Jamie Fixture/ });
  expect(screen.queryByText(/Customer search failed/)).not.toBeInTheDocument();
});

it('ignores an older response after a newer search and clears results when erased', async () => {
  let finishOld;
  search.mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }));
  mount();
  fireEvent.change(input(), { target: { value: 'Older' } });
  await waitFor(() => expect(search).toHaveBeenCalledTimes(1));
  fireEvent.change(input(), { target: { value: 'Jamie' } });
  await screen.findByRole('button', { name: /Jamie Fixture/ });
  expect(search.mock.calls[0][1].signal.aborted).toBe(true);
  await act(async () => finishOld(response([{ ...customer, firstName: 'Obsolete' }])));
  expect(screen.queryByRole('button', { name: /Obsolete/ })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Jamie Fixture/ })).toBeInTheDocument();
  fireEvent.change(input(), { target: { value: '' } });
  expect(screen.queryByRole('button', { name: /Jamie Fixture/ })).not.toBeInTheDocument();
  expect(screen.queryByText(/Searching customers|No customers or leads found/)).not.toBeInTheDocument();
});

const lead = { id: 'synthetic-lead', first_name: 'Dana', last_name: 'Sample', email: 'dana.sample@example.com', phone: null, address: '100 Test Palm Way, Parrish, FL 34219', service_interest: 'Pest Control', customer_id: null };
const leadResponse = (leads) => ({ ok: true, json: async () => ({ leads }) });

it('lists an open lead that has no customer record, and picking it fills the contact fields and links the lead', async () => {
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValue(leadResponse([lead, { ...lead, id: 'has-customer', first_name: 'Linked', customer_id: 'c-1' }]));
  mount();
  fireEvent.change(input(), { target: { value: 'Dana' } });
  fireEvent.click(await screen.findByRole('button', { name: /Dana Sample.*Lead/ }));
  expect(leadSearch.mock.calls[0][0]).toBe('/api/admin/leads?status=open&estimate_attachable=1&limit=100&page=1&search=Dana');
  // A lead that already has a customer record is found through the customer.
  expect(screen.queryByRole('button', { name: /Linked Sample/ })).not.toBeInTheDocument();
  expect(document.getElementById('estimate-customerName')).toHaveValue('Dana Sample');
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('dana.sample@example.com');
  expect(screen.getByRole('textbox', { name: 'Service address' })).toHaveValue('100 Test Palm Way, Parrish, FL 34219');
  expect(screen.getByText(/Linked to lead:/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(screen.queryByText(/Linked to lead:/)).not.toBeInTheDocument();
});

it('picking a lead whose city and ZIP sit in their own columns fills the whole address', async () => {
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValue(leadResponse([{ ...lead, address: '100 Test Palm Way', city: 'Parrish', zip: '34219' }]));
  mount();
  fireEvent.change(input(), { target: { value: 'Dana' } });
  fireEvent.click(await screen.findByRole('button', { name: /Dana Sample.*Lead/ }));
  expect(screen.getByRole('textbox', { name: 'Service address' })).toHaveValue('100 Test Palm Way, Parrish, FL 34219');
});

it('a failed lead search still shows the customer results and says the lead search failed', async () => {
  leadSearch.mockResolvedValue({ ok: false });
  mount();
  fireEvent.change(input(), { target: { value: 'Jamie' } });
  await screen.findByRole('button', { name: /Jamie Fixture/ });
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(await screen.findByText(/Lead search failed/)).toBeInTheDocument();
});

it('a failed lead search is not reported as no matches', async () => {
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValue({ ok: false });
  mount();
  fireEvent.change(input(), { target: { value: 'Dana' } });
  expect(await screen.findByText(/Lead search failed/)).toBeInTheDocument();
  expect(screen.queryByText(/No customers or leads found/)).not.toBeInTheDocument();
});

it('customer results show without waiting for a slow lead request', async () => {
  let finishLeads;
  leadSearch.mockImplementationOnce(() => new Promise((resolve) => { finishLeads = resolve; }));
  mount();
  fireEvent.change(input(), { target: { value: 'Jamie' } });
  await screen.findByRole('button', { name: /Jamie Fixture/ });
  expect(finishLeads).toBeTypeOf('function');
  await act(async () => finishLeads(leadResponse([lead])));
  expect(await screen.findByRole('button', { name: /Dana Sample.*Lead/ })).toBeInTheDocument();
});

it('picking a customer after a lead drops the lead link', async () => {
  search.mockResolvedValueOnce(response([]));
  leadSearch.mockResolvedValueOnce(leadResponse([lead]));
  mount();
  fireEvent.change(input(), { target: { value: 'Dana' } });
  fireEvent.click(await screen.findByRole('button', { name: /Dana Sample.*Lead/ }));
  expect(screen.getByText(/Linked to lead:/)).toBeInTheDocument();
  fireEvent.change(input(), { target: { value: 'Jamie' } });
  fireEvent.click(await screen.findByRole('button', { name: /Jamie Fixture/ }));
  expect(screen.queryByText(/Linked to lead:/)).not.toBeInTheDocument();
  expect(document.getElementById('estimate-customerName')).toHaveValue('Jamie Fixture');
  // The customer fixture has no email: the lead's email must not ride along.
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('');
});

it('a phone typed before picking a phone-less lead is kept', async () => {
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValue(leadResponse([lead]));
  mount();
  fireEvent.change(document.getElementById('estimate-customerPhone'), { target: { value: '9415550142' } });
  fireEvent.change(input(), { target: { value: 'Dana' } });
  fireEvent.click(await screen.findByRole('button', { name: /Dana Sample.*Lead/ }));
  expect(document.getElementById('estimate-customerPhone').value).toMatch(/941.*555.*0142/);
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('dana.sample@example.com');
});

it('lead matches render directly under the customer search, before the service property block', async () => {
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValue(leadResponse([lead]));
  mount();
  fireEvent.change(input(), { target: { value: 'Dana' } });
  const leadButton = await screen.findByRole('button', { name: /Dana Sample.*Lead/ });
  const address = screen.getByRole('textbox', { name: 'Service address' });
  expect(leadButton.compareDocumentPosition(address) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

it('switching from one person to a lead never carries the first person\'s phone or email', async () => {
  const first = { ...lead, id: 'lead-a', first_name: 'Avery', email: 'avery.sample@example.com', phone: '+19415550111' };
  const second = { ...lead, id: 'lead-b', first_name: 'Blake', email: null, phone: '+19415550122' };
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValueOnce(leadResponse([first])).mockResolvedValueOnce(leadResponse([second]));
  mount();
  fireEvent.change(input(), { target: { value: 'Avery' } });
  fireEvent.click(await screen.findByRole('button', { name: /Avery Sample.*Lead/ }));
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('avery.sample@example.com');
  fireEvent.change(input(), { target: { value: 'Blake' } });
  fireEvent.click(await screen.findByRole('button', { name: /Blake Sample.*Lead/ }));
  expect(document.getElementById('estimate-customerName')).toHaveValue('Blake Sample');
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('');
  expect(document.getElementById('estimate-customerPhone').value).toMatch(/0122/);
});

it('select, remove the link, select another lead: the first lead\'s contact does not ride along', async () => {
  const first = { ...lead, id: 'lead-a', first_name: 'Avery', email: 'avery.sample@example.com', phone: '+19415550111' };
  const second = { ...lead, id: 'lead-b', first_name: 'Blake', email: null, phone: '+19415550122' };
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValueOnce(leadResponse([first])).mockResolvedValueOnce(leadResponse([second]));
  mount();
  fireEvent.change(input(), { target: { value: 'Avery' } });
  fireEvent.click(await screen.findByRole('button', { name: /Avery Sample.*Lead/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('avery.sample@example.com');
  fireEvent.change(input(), { target: { value: 'Blake' } });
  fireEvent.click(await screen.findByRole('button', { name: /Blake Sample.*Lead/ }));
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('');
  expect(document.getElementById('estimate-customerPhone').value).toMatch(/0122/);
});

it('lead, remove the link, then a customer with no email: the lead\'s email does not ride along', async () => {
  search.mockResolvedValueOnce(response([])).mockResolvedValue(response([customer]));
  leadSearch.mockResolvedValueOnce(leadResponse([lead])).mockResolvedValue(leadResponse([]));
  mount();
  fireEvent.change(input(), { target: { value: 'Dana' } });
  fireEvent.click(await screen.findByRole('button', { name: /Dana Sample.*Lead/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('dana.sample@example.com');
  fireEvent.change(input(), { target: { value: 'Jamie' } });
  fireEvent.click(await screen.findByRole('button', { name: /Jamie Fixture/ }));
  expect(document.getElementById('estimate-customerName')).toHaveValue('Jamie Fixture');
  expect(document.getElementById('estimate-customerEmail')).toHaveValue('');
});

it('the contact boxes are closed until asked for, and one line says who the estimate goes to', async () => {
  search.mockResolvedValue(response([]));
  leadSearch.mockResolvedValue(leadResponse([lead]));
  mount();
  const fields = document.getElementById('estimate-contact-fields');
  expect(fields).not.toBeVisible();
  expect(screen.getByTestId('estimate-contact-summary')).toHaveTextContent('No one is selected yet.');
  fireEvent.change(input(), { target: { value: 'Dana' } });
  fireEvent.click(await screen.findByRole('button', { name: /Dana Sample.*Lead/ }));
  expect(screen.getByTestId('estimate-contact-summary')).toHaveTextContent('Estimate goes to: Dana Sample · dana.sample@example.com');
  expect(fields).not.toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Edit contact details' }));
  expect(fields).toBeVisible();
  expect(screen.getByLabelText('Customer name')).toHaveValue('Dana Sample');
  fireEvent.click(screen.getByRole('button', { name: 'Hide contact details' }));
  expect(fields).not.toBeVisible();
});

it('a person who is in no list can still be entered by hand', async () => {
  mount();
  fireEvent.click(screen.getByRole('button', { name: 'Add a person by hand' }));
  fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Pat Example' } });
  fireEvent.click(screen.getByRole('button', { name: 'Hide contact details' }));
  expect(screen.getByTestId('estimate-contact-summary')).toHaveTextContent('Estimate goes to: Pat Example');
});

// A common first name used to stop at 8 rows with no sign that there were more.
it('lists every match, and Load brings the rest', async () => {
  const people = Array.from({ length: 130 }, (_, n) => ({ ...customer, id: `c-${n}`, firstName: 'Richard', lastName: `Sample${n}` }));
  const page = (rows) => ({ ok: true, json: async () => ({ customers: rows, total: 130 }) });
  search.mockResolvedValueOnce(page(people.slice(0, 100))).mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce(page(people.slice(100)));
  mount();
  fireEvent.change(input(), { target: { value: 'Richard' } });
  await screen.findByText('Showing 100 of 130');
  expect(screen.getByText('Richard Sample99')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  expect(await screen.findByText('Could not load more. Try again.')).toBeInTheDocument();
  expect(screen.getByText('Richard Sample99')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Load' }));
  expect(await screen.findByText('Richard Sample129')).toBeInTheDocument();
  expect(search.mock.calls[2][0]).toContain('&page=2');
  expect(screen.queryByRole('button', { name: 'Load' })).not.toBeInTheDocument();
});

it('puts a sound-alike name under Did you mean', async () => {
  search.mockResolvedValue(response([{ ...customer, approximate: true }]));
  mount();
  fireEvent.change(input(), { target: { value: 'Jaymee' } });
  expect(await screen.findByRole('button', { name: /Jamie Fixture/ })).toBeInTheDocument();
  expect(screen.getByRole('separator', { name: 'Did you mean' })).toBeInTheDocument();
});
