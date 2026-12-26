// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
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
const tabs = () => within(screen.getByRole('navigation', { name: 'Quotes section' }));

function Location() {
  const navigate = useNavigate();
  return <><output aria-label="Current route">{useLocation().search}</output><button onClick={() => navigate(-1)}>Browser back</button></>;
}
const mount = (query = '') => render(
  <MemoryRouter initialEntries={[`/admin/pipeline${query}`]}><EstimatesPageV2 /><Location /></MemoryRouter>,
);

beforeEach(() => {
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url) => {
    const path = String(url);
    calls.push(path);
    const body = path.includes('/admin/leads?') ? { leads: [lead], total: 63 }
      : path.includes('/admin/estimates') ? { estimates: [] } : {};
    const answer = { ok: true, status: 200, json: async () => body };
    return { ...answer, clone: () => answer };
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Quotes tab row', () => {
  it.each([390, 1440])('shows every part of the page in one row at %i wide', async (width) => {
    vi.stubGlobal('innerWidth', width);
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(tabs().getAllByRole('button').map((tab) => tab.textContent)).toEqual(['Leads', 'Dashboard']);
    expect(tabs().getByRole('button', { name: 'Leads' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: /Work queue|Tools|Filters/ })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Lead tools' })).toBeNull();
  });

  it('makes a lead or an estimate from one place, in one order', async () => {
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    const makes = screen.getAllByRole('button', { name: /^(Lead|Estimate)$/ }).filter((button) => button.closest('.ui-command-actions'));
    expect(makes.map((button) => button.textContent)).toEqual(['Lead', 'Estimate']);
    fireEvent.click(makes[0]);
    expect(screen.getByRole('dialog', { name: 'New lead' })).toBeVisible();
  });

  it('keeps the chosen section in the address, so Back returns to the list as it was', async () => {
    mount('?leadSearch=mosquito');
    await screen.findByRole('button', { name: 'QA Prospect' });
    fireEvent.click(tabs().getByRole('button', { name: 'Dashboard' }));
    expect(Object.fromEntries(route())).toEqual({ tab: 'dashboard', leadSearch: 'mosquito' });
    expect(tabs().getByRole('button', { name: 'Dashboard' })).toHaveAttribute('aria-current', 'page');
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(await screen.findByRole('searchbox', { name: 'Search' })).toHaveValue('mosquito');
  });

  it('opens a new lead from the Dashboard tab', async () => {
    mount('?tab=dashboard');
    fireEvent.click(await screen.findByRole('button', { name: 'Lead', exact: true }));
    expect(await screen.findByRole('dialog')).toBeVisible();
    expect(route().has('tab')).toBe(false);
  });

  // Bells sent before the Follow-Up tab went away still carry its link.
  it('opens the lead an old Follow-Up link names', async () => {
    mount('?tab=leads&leadsTab=followup&lead=lead-qa');
    expect(await screen.findByRole('button', { name: 'QA Prospect' })).toHaveAttribute('aria-expanded', 'true');
    expect(lastRequest().get('id')).toBe('lead-qa');
  });

  it.each(['?followup=1', '?tab=estimates', '?tab=leads&leadsTab=sources', '?leadsTab=analytics'])('opens the leads list for an old link to a tab that is gone: %s', async (link) => {
    mount(link);
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(tabs().getByRole('button', { name: 'Leads' })).toHaveAttribute('aria-current', 'page');
  });
});
