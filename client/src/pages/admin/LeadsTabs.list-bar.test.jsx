// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import EstimatesPageV2 from './EstimatesPageV2';

vi.mock('../../components/admin/customer360/CustomerSmsPanel', () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));

const lead = {
  id: 'lead-qa', first_name: 'QA', last_name: 'Prospect', status: 'new', phone: '+19415550123',
  service_interest: 'Mosquito', source_name: 'Synthetic source', first_contact_at: new Date().toISOString(),
};
let calls;
const queueCalls = () => calls.filter((path) => path.includes('/admin/leads?'));
const lastRequest = () => new URL(queueCalls().at(-1), 'http://localhost').searchParams;
const route = () => new URLSearchParams(screen.getByLabelText('Current route').textContent);

const Location = () => <output aria-label="Current route">{useLocation().search}</output>;
const mount = (query = '') => render(
  <MemoryRouter initialEntries={[`/admin/pipeline${query}`]}><EstimatesPageV2 /><Location /></MemoryRouter>,
);

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    calls.push(path);
    const body = path.includes('/admin/leads?') ? { leads: [lead], total: 63 } : {};
    const answer = { ok: true, status: 200, json: async () => body };
    return { ...answer, clone: () => answer };
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Leads search', () => {
  const type = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value } });

  it('looks for a typed word at every stage, and goes back to open leads when the box is cleared', async () => {
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(screen.getByRole('searchbox', { name: 'Search' })).not.toHaveAttribute('placeholder');
    expect(lastRequest().get('status')).toBe('open');
    type('estimate sent');
    await waitFor(() => expect(lastRequest().get('search')).toBe('estimate sent'));
    expect(lastRequest().get('status')).toBeNull();
    // One request for the plain list and one for the word: the stage does not ask by itself first.
    expect(queueCalls()).toHaveLength(2);
    type('');
    await waitFor(() => expect(lastRequest().get('search')).toBeNull());
    expect(lastRequest().get('status')).toBe('open');
    expect(route().toString()).toBe('');
  });

  it('shows the list with no view or stage buttons, even from an old board link', async () => {
    mount('?leadView=board');
    expect(await screen.findByRole('button', { name: 'QA Prospect' })).toBeInTheDocument();
    for (const name of ['Lead view', 'Stage']) expect(screen.queryByRole('group', { name })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Lead board' })).toBeNull();
  });

  it('names a stage that came from a link, keeps it while a word is typed, and clears it', async () => {
    mount('?leadStatus=estimate_sent');
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(lastRequest().get('status')).toBe('estimate_sent');
    type('mosquito');
    await waitFor(() => expect(lastRequest().get('search')).toBe('mosquito'));
    expect(lastRequest().get('status')).toBe('estimate_sent');
    expect(screen.getByText('Estimate sent', { selector: 'span' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all leads' }));
    await waitFor(() => expect(lastRequest().get('status')).toBe('open'));
    expect(lastRequest().get('search')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Show all leads' })).toBeNull();
  });

  it('summarizes and clears active filters on a phone while preserving search, sort, and unrelated params', async () => {
    vi.stubGlobal('innerWidth', 390);
    mount('?keep=1&leadSort=source&leadPage=2&source_name=Google&from=2026-04-01&to=2026-04-30&status=won&builder_warranty=expiring');
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(screen.getByText(/4 filters active.*Won/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show all leads' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(lastRequest().get('status')).toBe('open'));
    expect(lastRequest().get('page')).toBe('1');
    expect(lastRequest().get('sort')).toBe('source');
    expect(lastRequest().get('source_name')).toBeNull();
    expect(lastRequest().get('start_date')).toBeNull();
    expect(lastRequest().get('end_date')).toBeNull();
    expect(lastRequest().get('builder_warranty')).toBeNull();
    expect(route().get('keep')).toBe('1');
    expect(route().get('leadSort')).toBe('source');
    expect(route().get('status')).toBeNull();
    expect(route().get('leadStatus')).toBeNull();
    expect(route().get('leadPage')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

    type('mosquito');
    await waitFor(() => expect(lastRequest().get('search')).toBe('mosquito'));
    expect(lastRequest().get('status')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();

    type('');
    await waitFor(() => expect(lastRequest().get('search')).toBeNull());
    expect(lastRequest().get('status')).toBe('open');
    expect(screen.queryByRole('button', { name: 'Clear filters' })).toBeNull();
  });
});
