// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
const stage = (name) => within(screen.getByRole('group', { name: 'Stage' })).getByRole('button', { name, exact: true });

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

describe('Leads search and stage row', () => {
  const type = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value } });

  it('looks for a typed word at every stage, and goes back to open leads when the box is cleared', async () => {
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(screen.getByRole('searchbox', { name: 'Search' })).not.toHaveAttribute('placeholder');
    expect(stage('Open')).toHaveAttribute('aria-pressed', 'true');
    type('lost');
    await waitFor(() => expect(lastRequest().get('search')).toBe('lost'));
    expect(lastRequest().get('status')).toBeNull();
    // One request for the plain list and one for the word: the stage does not ask by itself first.
    expect(queueCalls()).toHaveLength(2);
    expect(stage('All')).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(stage('Open'));
    await waitFor(() => expect(lastRequest().get('status')).toBe('open'));
    expect(lastRequest().get('search')).toBe('lost');
    type('');
    await waitFor(() => expect(lastRequest().get('search')).toBeNull());
    expect(lastRequest().get('status')).toBe('open');
    expect(route().toString()).toBe('');
  });

  it('keeps a chosen stage while a word is typed', async () => {
    mount('?leadPage=2');
    await screen.findByRole('button', { name: 'QA Prospect' });
    fireEvent.click(stage('Estimate sent'));
    await waitFor(() => expect(lastRequest().get('status')).toBe('estimate_sent'));
    expect(lastRequest().get('page')).toBe('1');
    type('mosquito');
    await waitFor(() => expect(lastRequest().get('search')).toBe('mosquito'));
    expect(lastRequest().get('status')).toBe('estimate_sent');
    expect(route().get('leadStatus')).toBe('estimate_sent');
  });

  it('keeps a chosen "All" after a word was typed and cleared', async () => {
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    fireEvent.click(stage('All'));
    await waitFor(() => expect(lastRequest().get('status')).toBeNull());
    type('mosquito');
    await waitFor(() => expect(lastRequest().get('search')).toBe('mosquito'));
    type('');
    await waitFor(() => expect(lastRequest().get('search')).toBeNull());
    expect(lastRequest().get('status')).toBeNull();
    expect(stage('All')).toHaveAttribute('aria-pressed', 'true');
  });

  it('shows the list, never the drag board, on a phone', async () => {
    vi.stubGlobal('innerWidth', 390);
    mount('?leadView=board');
    expect(await screen.findByRole('button', { name: 'QA Prospect' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Lead board' })).toBeNull();
  });
});
