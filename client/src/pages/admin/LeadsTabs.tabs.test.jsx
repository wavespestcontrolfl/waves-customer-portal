// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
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
const hotClick = {
  bucket: 'hot_click', leadId: 'lead-qa', hotClickId: 'click-qa', name: 'QA Prospect', firstName: 'QA', lastName: 'Prospect', phone: '+19415550123',
  serviceLabel: 'Mosquito', city: 'Bradenton', ctaKind: 'quote', clickedAt: new Date().toISOString(), suggestedSms: 'Hi QA, this is Waves.',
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
      : path.includes('/followup-queue')
        ? { hotClicks: [hotClick], staleDrafts: [], quietCallers: [], winback: [], counts: { winbackTotalPool: 0 }, winbackGateLive: false }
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
    expect(tabs().getAllByRole('button').map((tab) => tab.textContent)).toEqual(['Leads', 'Follow-Up', 'Estimates', 'Sources', 'Analytics']);
    expect(tabs().getByRole('button', { name: 'Leads' })).toHaveAttribute('aria-current', 'page');
    expect(screen.queryByRole('button', { name: /Work queue|Tools|Filters/ })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Lead tools' })).toBeNull();
  });

  it('offers one action in each section: New lead on Leads, Create estimate on Estimates', async () => {
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(screen.getByRole('button', { name: 'New lead' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create estimate' })).toBeNull();
    fireEvent.click(tabs().getByRole('button', { name: 'Estimates' }));
    expect(screen.getByRole('button', { name: 'Create estimate' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New lead' })).toBeNull();
    fireEvent.click(tabs().getByRole('button', { name: 'Follow-Up' }));
    await screen.findByTestId('hot-click-row-lead-qa');
    expect(screen.queryByRole('button', { name: /^(New lead|Create estimate)$/ })).toBeNull();
  });

  it('keeps the chosen part in the address, so Back returns to the list', async () => {
    mount('?leadSearch=mosquito');
    await screen.findByRole('button', { name: 'QA Prospect' });
    fireEvent.click(tabs().getByRole('button', { name: 'Follow-Up' }));
    expect(await screen.findByTestId('hot-click-row-lead-qa')).toBeInTheDocument();
    expect(Object.fromEntries(route())).toEqual({ tab: 'leads', leadsTab: 'followup', leadSearch: 'mosquito' });
    expect(tabs().getByRole('button', { name: 'Follow-Up' })).toHaveAttribute('aria-current', 'page');
    expect(tabs().getByRole('button', { name: 'Leads' })).not.toHaveAttribute('aria-current');
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(await screen.findByRole('searchbox', { name: 'Search' })).toHaveValue('mosquito');
  });

  it.each(['?tab=leads&leadsTab=followup&lead=lead-qa', '?followup=1'])('opens a Follow-Up link on Follow-Up, and Leads then shows the whole list: %s', async (link) => {
    mount(link);
    expect(await screen.findByTestId('hot-click-row-lead-qa')).toBeInTheDocument();
    expect(tabs().getByRole('button', { name: 'Follow-Up' })).toHaveAttribute('aria-current', 'page');
    expect(queueCalls()).toHaveLength(0);
    fireEvent.click(tabs().getByRole('button', { name: 'Leads' }));
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(lastRequest().get('id')).toBeNull();
    expect(lastRequest().get('status')).toBe('open');
    expect(route().toString()).toBe('');
  });

  it('opens the lead behind a Follow-Up row, and Back returns to Follow-Up', async () => {
    mount('?tab=leads&leadsTab=followup');
    fireEvent.click(await screen.findByRole('button', { name: 'Open lead' }));
    expect(await screen.findByRole('button', { name: 'QA Prospect' })).toHaveAttribute('aria-expanded', 'true');
    expect(lastRequest().get('id')).toBe('lead-qa');
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(await screen.findByTestId('hot-click-row-lead-qa')).toBeInTheDocument();
  });

  it('leaves the lead part out of the address on Estimates', async () => {
    mount('?tab=leads&leadsTab=sources');
    await waitFor(() => expect(tabs().getByRole('button', { name: 'Sources' })).toHaveAttribute('aria-current', 'page'));
    fireEvent.click(tabs().getByRole('button', { name: 'Estimates' }));
    expect(Object.fromEntries(route())).toEqual({ tab: 'estimates' });
    expect(tabs().getByRole('button', { name: 'Estimates' })).toHaveAttribute('aria-current', 'page');
  });
});
