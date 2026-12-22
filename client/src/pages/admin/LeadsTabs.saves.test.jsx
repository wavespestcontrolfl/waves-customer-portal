// @vitest-environment jsdom
// What a save on the Leads page does to the lead that is open, what each popup needs before it can save, and
// where its error shows. Synthetic data only.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LeadsSection } from './LeadsTabs';
import { addETDays, etDateString } from '../../lib/timezone';
vi.mock('../../components/admin/customer360/CustomerSmsPanel', () => ({
  useCustomerSms: () => vi.fn(),
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));

const baseLead = {
  id: 'lead-qa', first_name: 'QA', last_name: 'Prospect', status: 'contacted', phone: '+19415550123',
  service_interest: 'Pest Control', source_name: 'Synthetic source', first_contact_at: new Date().toISOString(),
};
const technicians = [{ id: 'tech-qa', name: 'Sam Field', role: 'technician' }];
const services = [{ id: 'svc-pest', name: 'General Pest Control', service_key: 'pest_general' }];
const tomorrow = etDateString(addETDays(new Date(), 1));
let calls;
let lead;
let answers;

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const refused = (error, status = 400) => {
  const answer = { ok: false, status, clone: () => answer, json: async () => ({ error }) };
  return answer;
};
// First match wins; a test puts its own answers in front.
const served = (path) => [
  ['/admin/leads?', () => ok({ leads: [lead], total: 1 })],
  ['/admin/leads/lead-qa', () => ok({ activities: lead.activities || [], calls: [] })],
  ['/admin/services?', () => ok({ services })],
  ['/admin/dispatch/technicians', () => ok({ technicians })],
  ['/sources', () => ok({ sources: [] })],
].find(([part]) => path.includes(part));

beforeEach(() => {
  calls = [];
  lead = { ...baseLead };
  answers = [];
  vi.stubGlobal('alert', vi.fn());
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    const path = String(url);
    calls.push({ path, method: options?.method || 'GET', body: options?.body && JSON.parse(options.body) });
    const hit = answers.find(([part]) => path.includes(part)) || served(path);
    return hit ? hit[1]() : ok({});
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const mount = (url = '/admin/pipeline') =>
  render(<MemoryRouter initialEntries={[url]}><LeadsSection /></MemoryRouter>);
const historyReads = () => calls.filter(({ path, method }) => method === 'GET' && path.endsWith('/admin/leads/lead-qa')).length;
const posts = (part) => calls.filter(({ path, method }) => method === 'POST' && path.includes(part));
async function openLead(url) {
  mount(url);
  const name = await screen.findByRole('button', { name: 'QA Prospect' });
  fireEvent.click(name);
  return name;
}
async function openPopup(action, title) {
  const name = await openLead();
  fireEvent.click(await screen.findByRole('button', { name: action }));
  return { name, popup: screen.getByRole('dialog', { name: title }) };
}

describe('saving from an open lead', () => {
  it('keeps the lead open and reads its history again after a callback is saved, once per tap', async () => {
    const { name, popup } = await openPopup('Schedule callback', 'Schedule callback');
    const save = within(popup).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(popup.querySelector('input[type="date"]'), { target: { value: tomorrow } });
    fireEvent.change(popup.querySelector('input[type="time"]'), { target: { value: '09:30' } });
    const reads = historyReads();
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts('/schedule-callback')).toHaveLength(1);
    expect(posts('/schedule-callback')[0].body).toEqual({ date: tomorrow, time: '09:30', notes: '' });
    expect(name).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(historyReads()).toBe(reads + 1));
  });

  it('saves how they found us as soon as it is picked, and puts the old answer back when the save is refused', async () => {
    lead = { ...lead, heard_about: 'yelp' };
    let answer = () => refused('Lead not found', 404);
    await openLead();
    const box = await screen.findByRole('combobox', { name: 'How did you find us?' });
    expect(box).toHaveValue('yelp');
    answers = [['/admin/leads/lead-qa', () => answer()]];
    fireEvent.change(box, { target: { value: 'nextdoor' } });
    expect(await screen.findByText('Not saved. Lead not found')).toBeVisible();
    expect(box).toHaveValue('yelp');
    answer = () => { lead = { ...lead, heard_about: null }; return ok({ lead, activities: [], calls: [] }); };
    fireEvent.change(box, { target: { value: '' } });
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).toHaveValue('');
    expect(screen.queryByText(/Not saved/)).toBeNull();
    expect(screen.getByText('Saved.')).toBeVisible();
    expect(calls.filter(({ method }) => method === 'PUT').map(({ body }) => body)).toEqual([{ heard_about: 'nextdoor' }, { heard_about: '' }]);
  });

  it('a save that finishes after the search changed reloads the list on screen', async () => {
    await openLead();
    const box = await screen.findByRole('combobox', { name: 'How did you find us?' });
    let finish;
    answers = [['/admin/leads/lead-qa', () => new Promise((resolve) => { finish = () => resolve(ok({ lead, activities: [], calls: [] })); })]];
    fireEvent.change(box, { target: { value: 'nextdoor' } });
    const save = finish;
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'won' } });
    const lists = () => calls.filter(({ path }) => path.includes('/admin/leads?'));
    await waitFor(() => expect(lists().at(-1).path).toContain('search=won'));
    const before = lists().length;
    save();
    await waitFor(() => expect(lists().length).toBeGreaterThan(before));
    expect(lists().at(-1).path).toContain('search=won');
  });

  it('does not take a callback time that has passed', async () => {
    const { popup } = await openPopup('Schedule callback', 'Schedule callback');
    const date = popup.querySelector('input[type="date"]');
    expect(date).toHaveAttribute('min', etDateString());
    fireEvent.change(date, { target: { value: etDateString(addETDays(new Date(), -1)) } });
    fireEvent.change(popup.querySelector('input[type="time"]'), { target: { value: '23:59' } });
    expect(within(popup).getByRole('alert')).toHaveTextContent('That time has passed.');
    expect(within(popup).getByRole('button', { name: 'Save' })).toBeDisabled();
    fireEvent.change(date, { target: { value: tomorrow } });
    expect(within(popup).queryByRole('alert')).toBeNull();
    expect(within(popup).getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  const fillAppointment = (popup) => {
    fireEvent.change(popup.querySelector('input[type="date"]'), { target: { value: tomorrow } });
    fireEvent.change(within(popup).getByRole('option', { name: '9:00 AM' }).closest('select'), { target: { value: '09:00' } });
    fireEvent.click(within(popup).getByRole('button', { name: 'Save' }));
  };

  it('keeps the lead open after an appointment is saved and says it is booked, with any schedule warning', async () => {
    answers = [['/schedule-appointment', () => ok({ warnings: ['Heads up: this booking overlaps another appointment.'] })]];
    const { name, popup } = await openPopup('Add appointment', 'Add appointment');
    const reads = historyReads();
    fillAppointment(popup);
    expect(await screen.findByText(/Appointment booked for QA Prospect\.\s+Heads up: this booking overlaps/)).toBeVisible();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.alert).not.toHaveBeenCalled();
    expect(name).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(historyReads()).toBe(reads + 1));
  });

  it('never turns a first booking into a repeat visit when someone else books the lead behind the popup', async () => {
    const timers = vi.spyOn(window, 'setInterval');
    const { popup } = await openPopup('Add appointment', 'Add appointment');
    const opened = { ...lead };
    lead = { ...lead, status: 'won', converted_at: '2026-12-19T15:00:00.000Z', updated_at: '2026-12-19T15:00:00.000Z' };
    const lists = () => calls.filter(({ path }) => path.includes('/admin/leads?')).length;
    const before = lists();
    await act(async () => { timers.mock.calls.filter(([, ms]) => ms === 10_000).at(-1)[0](); });
    await waitFor(() => expect(lists()).toBe(before + 1));
    fillAppointment(popup);
    await waitFor(() => expect(posts('/schedule-appointment')).toHaveLength(1));
    expect(posts('/schedule-appointment')[0].body).toMatchObject({ rebook: false, seen_status: opened.status });
  });

  it('says a stage change was refused on the page, and reads the history again when it is saved', async () => {
    let answer = () => refused('This lead changed since the page loaded.', 409);
    const name = await openLead();
    answers = [['/admin/leads/lead-qa', () => answer()]];
    const stage = screen.getByRole('combobox', { name: 'Stage for QA Prospect' });
    fireEvent.change(stage, { target: { value: 'new' } });
    expect(await screen.findByRole('alert')).toHaveTextContent('Stage not changed: This lead changed since the page loaded.');
    answer = () => ok({ activities: [], calls: [] });
    const reads = historyReads();
    fireEvent.change(stage, { target: { value: 'new' } });
    await waitFor(() => expect(historyReads()).toBe(reads + 1));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(name).toHaveAttribute('aria-expanded', 'true');
  });

  it('reads the history again after the lead is assigned', async () => {
    const { popup } = await openPopup('Assign', 'Assign lead');
    fireEvent.change(await within(popup).findByRole('combobox'), { target: { value: 'tech-qa' } });
    const reads = historyReads();
    fireEvent.click(within(popup).getByRole('button', { name: 'Assign' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts('/assign')[0].body).toEqual({ technician_id: 'tech-qa' });
    await waitFor(() => expect(historyReads()).toBe(reads + 1));
  });

  it('shows the server reason inside the popup and keeps what was typed', async () => {
    answers = [['/schedule-callback', () => refused('A valid date and time are required')]];
    const { popup } = await openPopup('Schedule callback', 'Schedule callback');
    fireEvent.change(popup.querySelector('input[type="date"]'), { target: { value: tomorrow } });
    fireEvent.change(popup.querySelector('input[type="time"]'), { target: { value: '09:30' } });
    fireEvent.click(within(popup).getByRole('button', { name: 'Save' }));
    expect(await within(popup).findByRole('alert')).toHaveTextContent('A valid date and time are required');
    expect(popup.querySelector('input[type="time"]')).toHaveValue('09:30');
    expect(window.alert).not.toHaveBeenCalled();
    fireEvent.click(within(popup).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add appointment' }));
    expect(within(screen.getByRole('dialog')).queryByRole('alert')).toBeNull();
  });
});

describe('what the popups offer', () => {
  it('offers only visit times the server takes: 6 AM to 7 PM', async () => {
    const { popup } = await openPopup('Add appointment', 'Add appointment');
    const times = [...within(popup).getByRole('option', { name: '9:00 AM' }).closest('select').options].map((o) => o.value);
    expect(times.filter(Boolean)).toHaveLength(14);
    expect([times[1], times.at(-1)]).toEqual(['06:00', '19:00']);
  });

  it('lists technicians even when the customer list is down', async () => {
    answers = [['/admin/customers', () => refused('Customers are down', 500)]];
    const { popup } = await openPopup('Assign', 'Assign lead');
    expect(await within(popup).findByRole('option', { name: 'Sam Field' })).toBeInTheDocument();
  });

  it.each([
    ['a phone number', '+19415550123', true],
    ['no phone number', null, false],
  ])('offers the suggested reply as a text only with %s', async (_label, phone, offered) => {
    lead = { ...baseLead, phone, email: 'qa@example.com',
      activities: [{ id: 'a1', activity_type: 'ai_triage', metadata: { suggestedReply: 'Hi, when is a good time?' } }] };
    await openLead();
    expect(await screen.findByText('Hi, when is a good time?')).toBeVisible();
    expect(Boolean(screen.queryByRole('button', { name: 'Review reply' }))).toBe(offered);
  });
});

describe('Convert to customer', () => {
  const customers = [
    { id: 'cust-1', firstName: 'Quinn', lastName: 'Sample', phone: '(941) 555-0123', address: '1 Test Way, Bradenton' },
    { id: 'cust-2', firstName: 'Riley', lastName: 'Sample', phone: '(941) 555-0199', address: '2 Test Way, Venice' },
  ];
  const serve = (rows) => { answers = [['/admin/customers?search=', () => ok({ customers: rows })]]; };

  it('finds the customer by the lead phone; one tap picks and sends its id', async () => {
    serve(customers);
    const { popup } = await openPopup('Convert to customer', 'Convert to customer');
    const save = within(popup).getByRole('button', { name: 'Convert' });
    const match = await within(popup).findByRole('button', { name: /Quinn Sample/ });
    expect(calls.find(({ path }) => path.includes('/admin/customers?search=')).path).toContain(encodeURIComponent('+19415550123'));
    expect(save).toBeDisabled();
    fireEvent.click(match);
    expect(match).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(save);
    await waitFor(() => expect(posts('/convert')).toHaveLength(1));
    expect(posts('/convert')[0].body).toMatchObject({ customer_id: 'cust-1', seen_status: 'contacted' });
  });

  it('starts on the customer the lead is already linked to, and keeps a different pick', async () => {
    lead = { ...baseLead, customer_id: 'cust-2' };
    serve(customers);
    const { popup } = await openPopup('Convert to customer', 'Convert to customer');
    await waitFor(() => expect(within(popup).getByRole('button', { name: /Riley Sample/ })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(within(popup).getByRole('button', { name: /Quinn Sample/ }));
    expect(within(popup).getByRole('button', { name: /Riley Sample/ })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(within(popup).getByRole('button', { name: 'Convert' }));
    await waitFor(() => expect(posts('/convert')[0]?.body.customer_id).toBe('cust-1'));
  });

  it('drops the pick when the search changes, so Convert never sends a customer that is off screen', async () => {
    serve(customers);
    const { popup } = await openPopup('Convert to customer', 'Convert to customer');
    fireEvent.click(await within(popup).findByRole('button', { name: /Quinn Sample/ }));
    expect(within(popup).getByRole('button', { name: 'Convert' })).toBeEnabled();
    fireEvent.change(within(popup).getByRole('searchbox'), { target: { value: 'Riley' } });
    expect(within(popup).getByRole('button', { name: 'Convert' })).toBeDisabled();
    // The old row goes at once: a click on it before the new results arrive would pick a customer who is then off screen.
    expect(within(popup).queryByRole('button', { name: /Quinn Sample/ })).toBeNull();
  });

  it('puts customers who only sound alike under "Did you mean", after the real matches', async () => {
    serve([...customers, { ...customers[0], id: 'customer-guess', firstName: 'Kwin', approximate: true }]);
    const { popup } = await openPopup('Convert to customer', 'Convert to customer');
    const guess = await within(popup).findByRole('button', { name: /Kwin Sample/ });
    const divider = within(popup).getByRole('separator', { name: 'Did you mean' });
    const match = within(popup).getByRole('button', { name: /Quinn Sample/ });
    expect(match.compareDocumentPosition(divider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(divider.compareDocumentPosition(guess) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says what to do when no customer matches', async () => {
    serve([]);
    const { popup } = await openPopup('Convert to customer', 'Convert to customer');
    expect(await within(popup).findByText('No customer found. Use Add appointment to create one.')).toBeVisible();
    expect(within(popup).getByRole('button', { name: 'Convert' })).toBeDisabled();
  });
});

describe('links and load errors', () => {
  const firstList = () => calls.find(({ path }) => path.includes('/admin/leads?')).path;

  it('a link with a search word fills the box and looks at every stage', async () => {
    mount('/admin/leads?search=9415550123');
    expect(await screen.findByRole('searchbox', { name: 'Search' })).toHaveValue('9415550123');
    expect(firstList()).toContain('search=9415550123');
    expect(firstList()).not.toContain('status=');
  });

  it('the plain list still opens on open leads', async () => {
    mount();
    await screen.findByRole('button', { name: 'QA Prospect' });
    expect(firstList()).toContain('status=open');
  });

  it('Follow-Up does not report another tab failing to load', async () => {
    answers = [['/sources', () => refused('Sources are down', 500)]];
    const followup = mount('/admin/pipeline?leadsTab=followup');
    await waitFor(() => expect(calls.some(({ path }) => path.endsWith('/sources'))).toBe(true));
    expect(screen.queryByText(/Pipeline data failed to load/)).toBeNull();
    followup.unmount();
    mount('/admin/pipeline?leadsTab=sources');
    expect(await screen.findByText(/Sources are down/)).toBeVisible();
  });
});
