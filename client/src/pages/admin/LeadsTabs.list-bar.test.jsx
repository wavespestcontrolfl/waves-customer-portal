// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, Router, useLocation } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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

// A router whose address shows only when the test says so, as on a busy phone.
function slowAddress(start) {
  const steps = [start];
  let show;
  const add = (to) => steps.push(typeof to === 'string' ? to : to.search);
  const Slow = ({ children }) => {
    const [search, setSearch] = React.useState(start);
    show = setSearch;
    const navigator = { createHref: (to) => String(to), push: add, replace: add, go: () => {} };
    return <Router location={{ pathname: '/admin/pipeline', search }} navigator={navigator}>{children}</Router>;
  };
  return { Slow, showStep: (n) => show(steps[n]), go: (search) => show(search) };
}

describe('Leads search', () => {
  const type = (value) => fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value } });

  it('looks for a typed word at every stage, and goes back to open leads when the box is cleared', async () => {
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(screen.getByRole('searchbox', { name: 'Search' })).toHaveAttribute('placeholder', 'Search');
    expect(lastRequest().get('status')).toBe('open');
    type('estimate sent');
    await waitFor(() => expect(lastRequest().get('search')).toBe('estimate sent'));
    expect(lastRequest().get('status')).toBeNull();
    // The plain list, then the word with the open leads beside it: the stage does not ask by itself first.
    expect(queueCalls()).toHaveLength(3);
    type('');
    await waitFor(() => expect(lastRequest().get('search')).toBeNull());
    expect(lastRequest().get('status')).toBe('open');
    expect(route().toString()).toBe('');
  });

  it('keeps every letter while the address is still catching up', async () => {
    const address = slowAddress('?tab=leads');
    render(<address.Slow><EstimatesPageV2 /></address.Slow>);
    await screen.findByRole('button', { name: 'QA Prospect' });
    const box = screen.getByRole('searchbox', { name: 'Search' });
    for (const letter of 'mosquito') type(box.value + letter);
    expect(box).toHaveValue('mosquito');
    act(() => address.showStep(3)); // an older address arrives while the box is ahead of it
    expect(box).toHaveValue('mosquito');
    act(() => address.showStep(8));
    expect(box).toHaveValue('mosquito');
    await waitFor(() => expect(lastRequest().get('search')).toBe('mosquito'));
  });

  it('follows a link that changes the search, also after typing', async () => {
    const address = slowAddress('?tab=leads&leadSearch=ants');
    render(<address.Slow><EstimatesPageV2 /></address.Slow>);
    const box = await screen.findByRole('searchbox', { name: 'Search' });
    expect(box).toHaveValue('ants');
    type('bees');
    act(() => address.showStep(1));
    act(() => address.go('?tab=leads&leadSearch=ants'));
    expect(box).toHaveValue('ants');
    act(() => address.go('?tab=leads&leadSearch=bees')); // the same word again, now from a link
    expect(box).toHaveValue('bees');
    act(() => address.go('?tab=leads'));
    expect(box).toHaveValue('');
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

  it('summarizes and clears active filters on a phone while preserving search and unrelated params', async () => {
    vi.stubGlobal('innerWidth', 390);
    mount('?keep=1&leadPage=2&source_name=Google&from=2026-04-01&to=2026-04-30&status=won&builder_warranty=expiring');
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(screen.getByText(/4 filters active.*Won/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show all leads' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(lastRequest().get('status')).toBe('open'));
    expect(lastRequest().get('page')).toBe('1');
    expect(lastRequest().get('source_name')).toBeNull();
    expect(lastRequest().get('start_date')).toBeNull();
    expect(lastRequest().get('end_date')).toBeNull();
    expect(lastRequest().get('builder_warranty')).toBeNull();
    expect(route().get('keep')).toBe('1');
    expect(route().get('status')).toBeNull();
    expect(route().get('leadStatus')).toBeNull();
    expect(route().get('leadPage')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();

    type('mosquito');
    await waitFor(() => expect(lastRequest().get('search')).toBe('mosquito'));
    expect(lastRequest().get('status')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();

    type('');
    await waitFor(() => expect(lastRequest().get('search')).toBeNull());
    expect(lastRequest().get('status')).toBe('open');
    expect(screen.queryByRole('button', { name: 'Clear' })).toBeNull();
  });
});
