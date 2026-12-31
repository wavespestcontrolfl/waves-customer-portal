// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { MemoryRouter, useLocation, useNavigate } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { warmTab } from './LeadsTabs';
import { LeadsSection } from './quotes/leads-test-kit';
import EstimatesPageV2 from './EstimatesPageV2';
import { forgetLastLists } from '../../lib/adminReadCache';
import { IntelligenceBarPageDataProvider, useIntelligenceBarPageData } from '../../hooks/useIntelligenceBarPageData';
const { openMessages } = vi.hoisted(() => ({ openMessages: vi.fn() }));
vi.mock('../../components/admin/customer360/CustomerSmsPanel', () => ({
  useCustomerSms: () => openMessages,
  CustomerSmsProvider: ({ children }) => children,
  openEstimateMessages: vi.fn(),
}));
const lead = {
  id: 'lead-qa', first_name: 'QA', last_name: 'Prospect', status: 'estimate_viewed', phone: '+19415550123',
  service_interest: 'Mosquito', source_name: 'Synthetic source', urgency: 'high',
  response_time_minutes: 12, first_contact_at: new Date().toISOString(),
};
let calls;
function Location() {
  const navigate = useNavigate();
  return <><output aria-label="Current route">{useLocation().search}</output><button onClick={() => navigate(-1)}>Browser back</button></>;
}
function mount(url = '/admin/pipeline', props = {}) {
  return render(<MemoryRouter initialEntries={[url]}><LeadsSection {...props} /><Location /></MemoryRouter>);
}
function mountWorkspace(url) {
  return render(<MemoryRouter initialEntries={[url]}><EstimatesPageV2 /><Location /></MemoryRouter>);
}
beforeEach(() => {
  openMessages.mockClear();
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url, options) => {
    const path = String(url); calls.push({ path, options });
    const body = path.includes('/admin/leads?') ? { leads: [lead], total: 63, consultationLinksEnabled: true } : path.endsWith('/sources') ? { sources: [] } : {};
    return { ok: true, json: async () => body };
  }));
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const queueCalls = () => calls.filter(({path}) => path.includes('/admin/leads?'));
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
describe('Pipeline queue navigation', () => {
  it('keeps phone stages independent of expansion and shows the source explanation in details', async () => {
    vi.stubGlobal('innerWidth', 320);
    const sample = { ...lead, phone: '+19415550123', source_evidence: { kind: 'website', label: 'Website', detail: 'Contact form' } };
    fetch.mockImplementation(async (url) => {
      const body = String(url).includes('/admin/leads?') ? { leads: [sample], total: 1 } : {};
      return { ok: true, json: async () => body };
    });
    mount();
    const name = await screen.findByRole('button', { name: 'QA Prospect' });
    expect(screen.queryByText(/555-?0123/)).toBeNull();
    expect(screen.queryByText('today')).toBeNull();
    expect(screen.queryByText('Received')).toBeNull();
    expect(screen.getByText('Website')).toBeVisible();
    expect(screen.queryByText('Contact form')).toBeNull();
    fireEvent.click(screen.getByRole('combobox', { name: 'Stage for QA Prospect' }));
    expect(name).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(name);
    expect(await screen.findByText('Contact form')).toBeVisible();
    expect(screen.getByText('(941) 555-0123')).toBeVisible();
    expect(name).toHaveAttribute('aria-expanded', 'true');
  });

  it('starts a quote from an open lead and retains the search when returning from the builder', async () => {
    vi.stubGlobal('innerWidth', 390);
    const leads = [
      { ...lead, status: 'contacted', phone: '+19415550123' },
      { ...lead, id: 'preview', status: 'new', estimate_preview: { status: 'draft' } },
      { ...lead, id: 'existing', status: 'contacted', estimate_id: 'linked' },
      { ...lead, id: 'closed', status: 'won' },
    ];
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => {
      const response = await base(url, options);
      if (String(url).includes('/admin/leads?')) response.json = async () => ({ leads, total: leads.length });
      if (String(url).endsWith('/admin/leads/lead-qa')) response.json = async () => ({ lead: leads[0] });
      return response;
    });
    mountWorkspace('/admin/pipeline?tab=leads&leadSearch=Prospect');
    fireEvent.click((await screen.findAllByRole('button', { name: 'QA Prospect' }))[0]);
    expect(screen.queryByRole('button', { name: 'Start quote' })).toBeNull();
    const start = within((await screen.findAllByRole('group', { name: 'Actions for QA Prospect' }))[0]).getByRole('button', { name: 'Estimate' });
    const reads = queueCalls().length;
    fireEvent.click(start);
    // The real workspace lazy-loads its estimator on the first quote.
    expect(await screen.findByDisplayValue('QA Prospect', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByDisplayValue('+19415550123')).toBeInTheDocument();
    const route = new URLSearchParams(screen.getByLabelText('Current route').textContent);
    expect(route.get('leadId')).toBe(lead.id);
    expect(route.get('customerPhone')).toBe('+19415550123');
    expect(route.has('lead')).toBe(false);
    expect(queueCalls()).toHaveLength(reads);
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(await screen.findByRole('searchbox', { name: 'Search' })).toHaveValue('Prospect');
    expect((await screen.findAllByRole('button', { name: 'QA Prospect' }))[0]).toBeVisible();
  });

  it('starts from the selected lead without reusing stale estimate identifiers', async () => {
    const prospects = [
      { ...lead, status: 'new', address: '100 Test Lane' },
      { ...lead, id: 'linked', status: 'contacted', estimate_id: 'other' },
      { ...lead, id: 'won', status: 'won' },
    ];
    fetch.mockResolvedValue({ ok: true, json: async () => ({ leads: prospects, total: 3 }) });
    // Like the pipeline, unmount LeadsSection before it can interpret a builder leadId as a legacy queue link.
    function Pipeline() {
      return new URLSearchParams(useLocation().search).get('tab') === 'leads' ? <LeadsSection /> : null;
    }
    render(<MemoryRouter initialEntries={['/admin/pipeline?tab=leads&editEstimateId=old&customerId=stale']}><Pipeline /><Location /></MemoryRouter>);
    fireEvent.click((await screen.findAllByRole('button', { name: 'QA Prospect' }))[0]);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Estimate' }))[0]);
    const params = new URLSearchParams(screen.getByLabelText('Current route').textContent);
    expect(params.get('tab')).toBe('new');
    expect(params.get('leadId')).toBe(lead.id);
    expect(params.get('editEstimateId')).toBeNull();
    expect(params.get('customerId')).toBeNull();
    expect(params.get('address')).toContain('100 Test Lane');
  });
  it('shows observed evidence separately from the caller’s answer', async () => {
    const source = { kind: 'copilot', label: 'Microsoft Copilot', detail: 'AI assistant referral', basis: 'The saved referral identifies Microsoft Copilot.' };
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      const response = await base(url, opts);
      if (String(url).includes('/lead-qa?include_outcomes=1')) {
        return { ok: true, json: async () => ({ related_visits: [{ id: 'visit-5', scheduled_date: '2022-05-01', status: 'pending', invoices: [] }] }) };
      }
      if (!String(url).includes('/admin/leads?')) return response;
      return { ok: true, json: async () => ({ leads: [{ ...lead, heard_about: 'friend_neighbor', source_evidence: source }], total: 88 }) };
    });
    vi.stubGlobal('innerWidth', 1440);
    mount();
    expect(await screen.findByText('Microsoft Copilot')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect', exact: true }));
    expect(await screen.findByText(source.basis)).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'How did you find us?' })).toHaveValue('friend_neighbor');
    expect(calls.some(({path}) => path.includes('include_outcomes=1'))).toBe(false);
    fireEvent.click(screen.getByText('Linked visits and invoices'));
    expect(await screen.findByRole('link', { name: 'May 1 visit · pending' })).toHaveAttribute('href', '/admin/dispatch?tab=schedule&date=2022-05-01&appointment=visit-5');
  });
  it('tells Ask Waves which lead is open only while its details are on screen', async () => {
    let leads = [lead];
    fetch.mockImplementation(async (url) => ({ ok: true, json: async () => (String(url).includes('/admin/leads?') ? { leads, total: leads.length } : {}) }));
    const OpenId = () => <output aria-label="Open lead">{useIntelligenceBarPageData()?.lead_id || 'none'}</output>;
    render(<MemoryRouter initialEntries={['/admin/pipeline']}><IntelligenceBarPageDataProvider><LeadsSection /><OpenId /></IntelligenceBarPageDataProvider></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    await waitFor(() => expect(screen.getByLabelText('Open lead')).toHaveTextContent('lead-qa'));
    leads = [{ ...lead, id: 'lead-other', first_name: 'Other' }];
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'Other' } });
    await screen.findByRole('button', { name: 'Other Prospect' });
    expect(screen.getByLabelText('Open lead')).toHaveTextContent('none');
  });
  it('keeps legacy leadId alerts on the Leads tab instead of opening the estimate builder', async () => {
    mountWorkspace('/admin/pipeline?tab=leads&leadId=lead-qa&source=notification');
    expect(await screen.findByRole('button', { name: 'QA Prospect', exact: true })).toHaveAttribute('aria-expanded', 'true');
    await waitFor(() => expect(screen.getByLabelText('Current route')).toHaveTextContent('lead=lead-qa'));
    expect(queueCalls().some(({ path }) => new URL(path, 'http://localhost').searchParams.get('id') === 'lead-qa')).toBe(true);
  });
  it('normalizes legacy leadId links and fetches the exact closed lead without the open filter', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      if (!String(url).includes('/admin/leads?')) return base(url, opts);
      await base(url, opts);
      return { ok: true, json: async () => ({ leads: [{ ...lead, status: 'lost' }], total: 1 }) };
    });
    mount('/admin/pipeline?leadId=lead-qa&source=notification');
    const leadButton = await screen.findByRole('button', { name: 'QA Prospect', exact: true });
    await waitFor(() => expect(screen.getByLabelText('Current route')).toHaveTextContent('lead=lead-qa'));
    const route = screen.getByLabelText('Current route').textContent;
    expect(route).not.toContain('leadId=');
    expect(route).toContain('source=notification');
    const params = new URL(queueCalls().at(-1).path, 'http://localhost').searchParams;
    expect(params.get('id')).toBe('lead-qa');
    expect(params.get('status')).toBeNull();
    expect(leadButton).toHaveAttribute('aria-expanded', 'true');
  });
  it('shows loading before the first request and the empty state only after a successful response', async () => {
    const pending = deferred();
    const base = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => String(url).includes('/admin/leads?')
      ? pending.promise
      : base(url, opts));
    mount();
    expect(screen.getByText('Loading…')).toBeVisible();
    expect(screen.queryByText('Nobody is waiting')).not.toBeInTheDocument();
    await act(async () => pending.resolve({ ok: true, json: async () => ({ leads: [], total: 0 }) }));
    expect(await screen.findByText('Nobody is waiting')).toBeInTheDocument();
  });
  it('does not let a stale initial response replace newer filtered results', async () => {
    const pending = [];
    const base = fetch.getMockImplementation();
    fetch.mockImplementation((url, opts) => {
      if (!String(url).includes('/admin/leads?')) return base(url, opts);
      calls.push({ path: String(url), options: opts });
      const request = deferred();
      pending.push(request);
      return request.promise;
    });
    mount();
    await waitFor(() => expect(pending).toHaveLength(1));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'newest' } });
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => pending[1].resolve({ ok: true, json: async () => ({ leads: [{ ...lead, first_name: 'Newest' }], total: 1 }) }));
    expect(await screen.findByRole('button', { name: 'Newest Prospect' })).toBeInTheDocument();
    await act(async () => pending[0].resolve({ ok: true, json: async () => ({ leads: [{ ...lead, first_name: 'Stale' }], total: 1 }) }));
    expect(screen.getByRole('button', { name: 'Newest Prospect' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stale Prospect' })).not.toBeInTheDocument();
  });
  it('shows a failed load separately from an empty pipeline', async () => {
    const base = fetch.getMockImplementation();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    fetch.mockImplementation((url, opts) => String(url).includes('/admin/leads?')
      ? Promise.reject(new Error('Synthetic pipeline failure'))
      : base(url, opts));
    mount();
    expect(await screen.findByText(/Synthetic pipeline failure/)).toBeInTheDocument();
    expect(screen.queryByText('Nobody is waiting')).not.toBeInTheDocument();
  });
  it('collects a loss reason before the stage selector posts to the lost endpoint', async () => {
    mount();
    const stage = await screen.findByRole('combobox', { name: 'Stage for QA Prospect' });
    fireEvent.change(stage, { target: { value: 'lost' } });
    const dialog = screen.getByRole('dialog', { name: 'Mark lead lost' });
    const submit = screen.getByRole('button', { name: 'Mark lost' });
    expect(calls.some(({ path, options }) => path.endsWith('/lead-qa') && options?.method === 'PUT')).toBe(false);
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/^Reason/), { target: { value: 'no_response' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    await waitFor(() => expect(calls.some(({ path, options }) => path.endsWith('/lead-qa/lost') && options?.method === 'POST')).toBe(true));
    const request = calls.find(({ path, options }) => path.endsWith('/lead-qa/lost') && options?.method === 'POST');
    expect(JSON.parse(request.options.body)).toMatchObject({ seen_status: 'estimate_viewed', reason: 'no_response' });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });
  it('keeps both requests of one person in one row, and gives a stage to both', async () => {
    const base = fetch.getMockImplementation();
    const second = { ...lead, id: 'lead-two', status: 'contacted', service_interest: 'Lawn Care', first_contact_at: '2026-12-01T15:00:00Z' };
    fetch.mockImplementation(async (url, opts) => {
      const answer = await base(url, opts);
      if (String(url).includes('/admin/leads?')) return { ok: true, json: async () => ({ leads: [lead, second], total: 2 }) };
      if (/\/lead-(qa|two)$/.test(url) && !opts?.method) return { ok: true, json: async () => ({ activities: [{ id: url, activity_type: 'note', description: `Asked in ${url.split('/').pop()}`, created_at: second.first_contact_at }] }) };
      return answer;
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    expect(screen.getAllByRole('combobox', { name: 'Stage for QA Prospect' })).toHaveLength(1);
    expect(await screen.findByText('Asked in lead-qa')).toBeVisible();
    expect(await screen.findByText('Asked in lead-two')).toBeVisible();
    fireEvent.change(screen.getByRole('combobox', { name: 'Stage for QA Prospect' }), { target: { value: 'contacted' } });
    await waitFor(() => expect(calls.filter(({ options }) => options?.method === 'PUT').map(({ path, options }) => [path.split('/').pop(), JSON.parse(options.body).seen_status]))
      .toEqual([['lead-qa', 'estimate_viewed'], ['lead-two', 'contacted']]));
  });
  it('refreshes activity after messaging without collapsing the active lead', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Text', exact: true }));
    expect(openMessages.mock.calls[0][1].leadId).toBe("lead-qa");
    const before = calls.filter(({ path }) => path === '/api/admin/leads/lead-qa').length;
    await act(async () => openMessages.mock.calls[0][1].onSent());
    await waitFor(() => expect(calls.filter(({ path }) => path === '/api/admin/leads/lead-qa').length).toBeGreaterThan(before));
    expect(screen.getByRole('button', { name: 'QA Prospect', exact: true })).toHaveAttribute('aria-expanded', 'true');
  });
  it('Estimate hands the builder the whole address when the city and ZIP sit in their own columns', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      if (!String(url).includes('/admin/leads?')) return base(url, opts);
      await base(url, opts);
      return { ok: true, json: async () => ({ leads: [{ ...lead, address: '100 Test Palm Way', city: 'Parrish', zip: '34219' }], total: 1 }) };
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Estimate' }));
    await waitFor(() => expect(new URLSearchParams(screen.getByLabelText('Current route').textContent).get('address'))
      .toBe('100 Test Palm Way, Parrish, FL 34219'));
  });
  it('keeps status reconciliation off by default', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    await waitFor(() => expect(calls.some(({ path }) => path === '/api/admin/leads/lead-qa')).toBe(true));
    expect(calls.some(({ path }) => path.includes('leadReview=1'))).toBe(false);
    expect(screen.queryByLabelText('Status review')).not.toBeInTheDocument();
  });
  it('shows the read-only status review inside an expanded lead when opted in', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => String(url).endsWith('/admin/leads/lead-qa?leadReview=1')
      ? {
        ok: true,
        json: async () => ({
          activities: [], calls: [],
          reconciliation: {
            mode: 'read_only', status: 'review',
            summary: 'Evidence needs review before anyone changes this lead status.',
            findings: [{
              code: 'historical_contact_transition',
              message: 'Verified evidence previously moved this lead from New to Contacted.',
              evidence: { type: 'live_conversation', id: 'call-1', occurred_at: '2026-09-01T13:00:00.000Z' },
            }],
            scope: { assessment_limit: 6, assessment_truncated: true },
          },
        }),
      }
      : base(url, opts));
    mount('/admin/pipeline?leadReview=1');
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const panel = await screen.findByLabelText('Status review');
    expect(panel).toHaveTextContent('Review needed');
    expect(panel).toHaveTextContent('Verified evidence previously moved this lead');
    expect(panel).toHaveTextContent('No status changes or customer messages were made');
    expect(panel).toHaveTextContent('Shows up to 6 recent assessments');
    expect(panel).toHaveTextContent('Older assessments were not checked');
    expect(fetch).toHaveBeenCalledWith(
      '/api/admin/leads/lead-qa?leadReview=1',
      expect.anything(),
    );
    expect(calls.some(({ options }) => options?.method && options.method !== 'GET')).toBe(false);
  });
  it('says once that the status review failed, and Retry reads it again', async () => {
    const base = fetch.getMockImplementation();
    let status = 'unavailable';
    fetch.mockImplementation(async (url, opts) => String(url).endsWith('/admin/leads/lead-qa?leadReview=1')
      ? { ok: true, json: async () => ({ activities: [], calls: [], reconciliation: { mode: 'read_only', status, summary: 'Synthetic summary', findings: [] } }) }
      : base(url, opts));
    mount('/admin/pipeline?leadReview=1');
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const failure = (await screen.findByText('The status review could not be loaded.')).closest('[role="alert"]');
    expect(screen.queryByText('Unavailable')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Status review')).not.toBeInTheDocument();
    status = 'clear';
    fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByLabelText('Status review')).toHaveTextContent('No conflict');
    expect(screen.queryByText('The status review could not be loaded.')).not.toBeInTheDocument();
  });
  it('shows the effective callback deadline on the lead', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => String(url).includes('/commitments/open')
      ? { ok: true, json: async () => ({ commitments: [{ id: 'callback-1', party: 'waves',
        description: 'Synthetic callback', due_at: null, effective_due_at: '2040-09-05T17:00:00Z',
        call_started_at: '2040-09-05T13:00:00Z' }], enabled: true }) }
      : base(url, opts));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    expect(await screen.findByText(/Due Sep 5.*1:00/)).toBeInTheDocument();
  });
  it('retains source and date scope on its first request', async () => {
    mount('/admin/pipeline?source_name=Synthetic&from=2020-01-01&to=2020-02-01&period_label=Test');
    await screen.findByRole('button', { name: 'QA Prospect' });
    const params = new URL(queueCalls()[0].path, 'http://localhost').searchParams;
    expect(params.get('source_name')).toBe('Synthetic');
    expect(params.get('start_date')).toBe('2020-01-01');
    expect(params.get('end_date')).toBe('2020-02-01');
    expect(params.get('status')).toBeNull();
    expect(screen.getByLabelText('Current route')).toHaveTextContent('source_name=Synthetic');
  });
  it('reads every page of leads, so nobody is left off the list, and shows 50 people at a time', async () => {
    const all = Array.from({ length: 230 }, (_, i) => ({ ...lead, id: `lead-${i}`, first_name: `N${i}`, phone: null, first_contact_at: new Date(Date.UTC(2026, 0, 1) - i * 60000).toISOString() }));
    fetch.mockImplementation(async (url, options) => {
      const path = String(url); calls.push({ path, options });
      if (!path.includes('/admin/leads?')) return { ok: true, json: async () => ({}) };
      const page = Number(new URL(path, 'http://localhost').searchParams.get('page'));
      return { ok: true, json: async () => ({ leads: all.slice((page - 1) * 200, page * 200), total: 230 }) };
    });
    mount('/admin/pipeline?leadStatus=estimate_viewed');
    await screen.findByRole('button', { name: 'N0 Prospect' });
    expect(queueCalls().map(({ path }) => new URL(path, 'http://localhost').searchParams.get('page'))).toEqual(['1', '2']);
    expect(queueCalls().every(({ path }) => path.includes('status=estimate_viewed'))).toBe(true);
    expect(screen.queryByRole('button', { name: 'N50 Prospect' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByRole('button', { name: 'N50 Prospect' })).toBeVisible();
    expect(screen.getByLabelText('Current route')).toHaveTextContent('leadPage=2');
  });
  it('debounces search and reads no charts', async () => {
    mount(); await screen.findByRole('button', { name: 'QA Prospect' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'QA mosquito' } });
    await waitFor(() => expect(queueCalls().at(-1).path).toContain('search=QA+mosquito'));
    expect(calls.filter(({path}) => path.includes('/analytics/'))).toHaveLength(0);
    expect(screen.getByLabelText('Current route')).toHaveTextContent('leadSearch=QA+mosquito');
  });
  it('creates a lead without estimator or property requirements', () => {
    mount('/admin/pipeline', { newLeadRequest: 1 });
    expect(screen.getByRole('dialog', { name: 'New lead' })).toBeInTheDocument();
    expect(screen.getByLabelText('Phone')).toBeInTheDocument(); expect(screen.getByLabelText('Notes')).toBeInTheDocument();
    expect(screen.getByText('Property and intake details (optional)').closest('details')).not.toHaveAttribute('open');
  });
  it('shows contact-match candidates without creating or merging a lead', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => String(url).includes('/contact-matches?')
      ? { ok: true, json: async () => ({ matches: [lead], total: 1 }) }
      : base(url, opts));
    mount('/admin/pipeline?leadReview=1&leadStatus=lost&leadPage=2&leadSearch=old', { newLeadRequest: 1 });
    fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '9415550100' } });
    expect(await screen.findByText(/Possible existing leads with this contact/)).toBeInTheDocument();
    expect(calls.some(({ options }) => options?.method === 'POST')).toBe(false);
    const match = [...screen.getByRole('dialog').querySelectorAll('button')].find((button) => button.textContent.includes('QA Prospect'));
    expect(match).toBeTruthy();
    fireEvent.click(match);
    await waitFor(() => expect(queueCalls().at(-1).path).toContain('id=lead-qa'));
    expect(screen.getByLabelText('Current route')).toHaveTextContent('lead=lead-qa');
    expect(screen.getByLabelText('Current route')).toHaveTextContent('leadReview=1');
    expect(screen.getByLabelText('Current route')).not.toHaveTextContent('leadStatus=');
    expect(screen.getByLabelText('Current route')).not.toHaveTextContent('leadPage=');
    expect(screen.getByLabelText('Current route')).not.toHaveTextContent('leadSearch=');
    expect(screen.getByRole('button', { name: 'QA Prospect', exact: true })).toHaveAttribute('aria-expanded', 'true');
  });

  // Pre-push Codex P2: CustomerSmsPanel's initialDraft only seeds an EMPTY
  // draft — an existing per-lead draft in sessionStorage silently wins and
  // the consultation text never lands. "Consultation link" must pass
  // appendDraft (joined onto whatever draft already exists) instead of
  // initialDraft, and still carry leadId so the send gets the leads-page
  // audit trail (lead_activities row, new→contacted transition).
  // Pre-push Codex P2: row expand fetches AVAILABILITY only (GET) — never
  // mints a short code; the actual mint (POST, a real DB insert handing
  // out a live 14-day bearer token) fires only on the Send click.
  it('row expand only checks availability (GET); Consultation link mints (POST) on click, appends via appendDraft, and carries leadId', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      if (String(url).includes('/consultation-link')) {
        calls.push({ path: String(url), options: opts });
        if (opts?.method === 'POST') {
          return { ok: true, json: async () => ({ url: 'https://waves.link/l/abc123', line: "Hi QA, it's Waves. Pick a time...\n\n", standalone: true }) };
        }
        return { ok: true, json: async () => ({ enabled: true, available: true }) };
      }
      return base(url, opts);
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const sendLinkBtn = await screen.findByRole('button', { name: 'Consultation link' });
    await waitFor(() => expect(sendLinkBtn).not.toBeDisabled());
    const consultationCalls = () => calls.filter(({ path }) => path.includes('/admin/leads/lead-qa/consultation-link'));
    expect(consultationCalls()).toHaveLength(1);
    expect(consultationCalls()[0].options?.method).not.toBe('POST');
    fireEvent.click(sendLinkBtn);
    await waitFor(() => expect(openMessages).toHaveBeenCalled());
    const [, options] = openMessages.mock.calls.at(-1);
    expect(options.leadId).toBe('lead-qa');
    expect(options.appendDraft).toBe("Hi QA, it's Waves. Pick a time...\n\n");
    expect(options.initialDraft).toBeUndefined();
    // The mint (POST) fired exactly once, only after the click.
    expect(consultationCalls().filter((c) => c.options?.method === 'POST')).toHaveLength(1);
  });

  // Codex #4709 r3 P1: with GATE_LEAD_INSPECTION_LINK dark the probe says
  // enabled:false and the Leads page renders no consultation button at all.
  // Codex #4709 r6 P1: the gate is read once from the lead list response;
  // while it is off no row ever probes availability and no button renders.
  it('omits Consultation link and never probes per row while the gate is dark', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      const path = String(url);
      if (path.includes('/admin/leads?')) {
        calls.push({ path, options: opts });
        return { ok: true, json: async () => ({ leads: [lead], total: 63, consultationLinksEnabled: false }) };
      }
      return base(url, opts);
    });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    await screen.findByRole('button', { name: 'Text' });
    expect(screen.queryByRole('button', { name: 'Consultation link' })).toBeNull();
    expect(calls.some(({ path }) => path.includes('/consultation-link'))).toBe(false);
  });

  it('says why the consultation link is off, where a phone can read it', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => String(url).includes('/consultation-link')
      ? { ok: true, json: async () => ({ enabled: true, available: false, reason: 'Consultation links go to US numbers only' }) }
      : base(url, opts));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    expect(await screen.findByText('Consultation links go to US numbers only')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Consultation link' })).toBeDisabled();
  });

  // Pre-push Codex P2: the ?lead= deep-link expansion path skipped the
  // consultation loader that row-click expansion (expandLead) already runs
  // — the Consultation link button showed no link at all until the
  // operator manually collapsed and re-expanded the row.
  it('the ?lead= deep link runs the consultation loader too', async () => {
    mount('/admin/pipeline?lead=lead-qa');
    await screen.findByRole('button', { name: 'QA Prospect' });
    await waitFor(() => expect(calls.some(({ path }) => path.includes('/admin/leads/lead-qa/consultation-link'))).toBe(true));
  });

});

describe('Actions on an open lead', () => {
  const actionRow = () => screen.findByRole('group', { name: 'Actions for QA Prospect' });
  function serveLead(changes, extra = {}) {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      if (!String(url).includes('/admin/leads?')) return base(url, opts);
      await base(url, opts);
      return { ok: true, json: async () => ({ leads: [{ ...lead, ...changes }], total: 1, ...extra }) };
    });
  }

  it('puts the next step first and yellow, the rest white, above the details', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const row = await actionRow();
    const buttons = within(row).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual(['Call', 'Text', 'Estimate', 'Book', 'History']);
    expect(buttons.map((button) => button.classList.contains('ui-btn-primary'))).toEqual([true, false, false, false, false]);
    expect(row.compareDocumentPosition(screen.getByRole('heading', { name: 'Details' }))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it('deletes a lead only from the popup that names the action, with the button last and quiet', async () => {
    const deletes = () => calls.filter(({ options }) => options?.method === 'DELETE');
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const row = await actionRow();
    const button = screen.getByRole('button', { name: 'Delete lead' });
    expect(row).not.toContainElement(button);
    expect(button).not.toHaveClass('ui-btn-primary');
    expect(screen.getByRole('heading', { name: 'Details' }).compareDocumentPosition(button)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(button);
    let popup = within(screen.getByRole('dialog', { name: 'Delete lead' }));
    expect(popup.getByText(/This removes QA Prospect from Leads/)).toBeVisible();
    fireEvent.click(popup.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(deletes()).toHaveLength(0);
    fireEvent.click(button);
    popup = within(screen.getByRole('dialog', { name: 'Delete lead' }));
    fireEvent.click(popup.getByRole('button', { name: 'Delete lead' }));
    await waitFor(() => expect(deletes().map(({ path }) => path)).toEqual(['/api/admin/leads/lead-qa']));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'QA Prospect' })).toBeNull());
  });

  it('sets a builder warranty from Details, on a lead that has none and on one that has it', async () => {
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Warranty' }));
    expect(await screen.findByRole('dialog', { name: 'Builder termite warranty' })).toBeVisible();
    cleanup();
    serveLead({ builder_warranty_provider: 'Example Homes', builder_warranty_expires_on: '2027-03-03T00:00:00.000Z' });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Warranty' }));
    const popup = within(await screen.findByRole('dialog', { name: 'Builder termite warranty' }));
    expect(popup.getByDisplayValue('Example Homes')).toBeVisible();
    expect(popup.getByDisplayValue('2027-03-03')).toBeVisible();
  });

  it('offers five stages, plus the one a lead already has', async () => {
    serveLead({ status: 'duplicate' });
    mount();
    const stage = await screen.findByRole('combobox', { name: 'Stage for QA Prospect' });
    expect([...stage.options].map((o) => o.textContent)).toEqual(['New', 'Contacted', 'Sent', 'Won', 'Lost', 'Duplicate']);
  });

  it('offers no Text or Call on a lead with no phone number', async () => {
    serveLead({ phone: null, email: 'qa@example.com' });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const row = within(await actionRow());
    expect(row.getByRole('button', { name: 'Estimate' })).toBeVisible();
    expect(row.queryByRole('button', { name: 'Text' })).toBeNull();
    expect(row.queryByRole('button', { name: 'Call' })).toBeNull();
  });

  it('shows the consultation link greyed out while its check runs, so the row does not move', async () => {
    serveLead({}, { consultationLinksEnabled: true });
    const served = fetch.getMockImplementation();
    const probe = deferred();
    fetch.mockImplementation((url, opts) => String(url).includes('/consultation-link') ? probe.promise : served(url, opts));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const link = await screen.findByRole('button', { name: 'Consultation link' });
    expect(link).toBeDisabled();
    await act(async () => probe.resolve({ ok: true, json: async () => ({ enabled: true, available: true }) }));
    expect(link).toBeEnabled();
  });

  it('cancels an open call when the lead refresh replaces its phone', async () => {
    const timers = vi.spyOn(window, 'setInterval');
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    fireEvent.click(within(await actionRow()).getByRole('button', { name: 'Call' }));
    const dialog = await screen.findByRole('dialog', { name: 'Confirmation' });
    expect(dialog).toHaveTextContent(lead.phone);
    const refresh = () => timers.mock.calls.filter(([, ms]) => ms === 10_000).at(-1)[0]();
    await act(async () => { refresh(); });
    expect(dialog).toBeVisible();
    serveLead({ phone: '+15555550122' });
    await act(async () => { refresh(); });
    expect(dialog).not.toBeInTheDocument();
    expect(calls.some(({ path }) => path.endsWith('/communications/call'))).toBe(false);
  });

  it('keeps the consultation link ready through the 10-second refresh', async () => {
    const timers = vi.spyOn(window, 'setInterval');
    serveLead({}, { consultationLinksEnabled: true });
    const served = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => String(url).includes('/consultation-link')
      ? { ok: true, json: async () => ({ enabled: true, available: true }) }
      : served(url, opts));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const link = await screen.findByRole('button', { name: 'Consultation link' });
    await waitFor(() => expect(link).toBeEnabled());
    const seen = (part) => fetch.mock.calls.filter(([url]) => String(url).includes(part)).length;
    const [checks, lists] = [seen('/consultation-link'), seen('/admin/leads?')];
    await act(async () => { await timers.mock.calls.filter(([, ms]) => ms === 10_000).at(-1)[0](); });
    await waitFor(() => expect(seen('/admin/leads?')).toBe(lists + 1));
    expect(link).toBeEnabled();
    expect(seen('/consultation-link')).toBe(checks);
  });

  it('asks a failed consultation check again on the next refresh, with the reason on screen meanwhile', async () => {
    const timers = vi.spyOn(window, 'setInterval');
    serveLead({}, { consultationLinksEnabled: true });
    const served = fetch.getMockImplementation();
    const retry = deferred();
    const failed = { ok: false, status: 503, clone: () => failed, json: async () => ({ error: 'Check failed' }) };
    const answers = [Promise.resolve(failed), retry.promise];
    fetch.mockImplementation((url, opts) => String(url).includes('/consultation-link') ? answers.shift() : served(url, opts));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    const link = await screen.findByRole('button', { name: 'Consultation link' });
    expect(await screen.findByText('Check failed')).toBeVisible();
    await act(async () => { await timers.mock.calls.filter(([, ms]) => ms === 10_000).at(-1)[0](); });
    await waitFor(() => expect(answers).toHaveLength(0));
    expect(screen.getByText('Check failed')).toBeVisible();
    await act(async () => retry.resolve({ ok: true, json: async () => ({ enabled: true, available: true }) }));
    expect(link).toBeEnabled();
    expect(screen.queryByText('Check failed')).toBeNull();
  });

  it('offers no consultation link on a closed lead', async () => {
    serveLead({ status: 'won' }, { consultationLinksEnabled: true });
    const served = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => String(url).includes('/consultation-link')
      ? { ok: true, json: async () => ({ enabled: true, available: false, reason: 'That lead has already converted or closed' }) }
      : served(url, opts));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    await actionRow();
    await waitFor(() => expect(fetch.mock.calls.some(([url]) => String(url).includes('/consultation-link'))).toBe(true));
    expect(screen.queryByRole('button', { name: 'Consultation link' })).toBeNull();
    expect(screen.queryByText('That lead has already converted or closed')).toBeNull();
  });
});

describe('Linked lists and pages', () => {
  function pagedLeadResponse(total = 240) {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => {
      if (!String(url).includes('/admin/leads?')) return base(url, opts);
      calls.push({ path: String(url), options: opts });
      return { ok: true, json: async () => ({ leads: [lead], total, consultationLinksEnabled: false }) };
    });
  }

  it('keeps a linked cohort through a search, and starts it at page 1', async () => {
    pagedLeadResponse();
    mount('/admin/pipeline?leadStatus=estimate_viewed&leadPage=2&source_name=Synthetic&start_date=2020-01-01&end_date=2020-02-01&builder_warranty=expiring');
    const lastRequest = () => new URL(queueCalls().at(-1).path, 'http://localhost').searchParams;
    const route = screen.getByLabelText('Current route');
    await waitFor(() => expect(Object.fromEntries(lastRequest())).toMatchObject({
      status: 'estimate_viewed', source_name: 'Synthetic', start_date: '2020-01-01', end_date: '2020-02-01', builder_warranty: 'expiring',
    }));
    expect(await screen.findByText(/Builder warranty expiring · Estimate viewed/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value: 'QA mosquito' } });
    await waitFor(() => expect(lastRequest().get('search')).toBe('QA mosquito'));
    expect(lastRequest().get('status')).toBe('estimate_viewed');
    expect(route).not.toHaveTextContent('leadPage');
    expect(route).toHaveTextContent('source_name=Synthetic');
    fireEvent.click(screen.getByRole('button', { name: 'Show all leads' }));
    await waitFor(() => expect(lastRequest().get('source_name')).toBeNull());
    expect(lastRequest().get('status')).toBe('open');
    expect(route.textContent).toBe('');
    expect(screen.queryByRole('button', { name: 'Show all leads' })).toBeNull();
  });

  it('shows the last page when the page in the address has nobody on it', async () => {
    pagedLeadResponse(1);
    mount('/admin/pipeline?leadPage=99');
    expect(await screen.findByRole('button', { name: 'QA Prospect' })).toBeInTheDocument();
  });

  it('says how big the home on a draft is', async () => {
    const measurements = { homeSqFt: 1850, lotSqFt: 9200, features: { poolCage: true, poolCageSqft: 500 } };
    fetch.mockResolvedValue({ ok: true, json: async () => ({ leads: [{ ...lead, estimate_preview: { sendReady: true, measurements } }], total: 1 }) });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    expect(screen.getByText('1,850 sq ft, 9,200 sq ft lot, 500 sq ft pool cage')).toBeVisible();
  });
});

describe('Linked lead history preview', () => {
  function linkedFixture(status = 'won') {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, options) => {
      if (String(url).includes('/admin/leads/lead-qa?leadReview=1')) {
        calls.push({ path: String(url), options });
        return { ok: true, json: async () => ({ activities: [], calls: [], linkedHistory: {
          canonical: { id: 'primary-qa', first_name: 'Original', last_name: 'Example', status, service_interest: 'Lawn' },
          original: null, linked: [], unresolved: false, hasMore: false,
        } }) };
      }
      return base(url, options);
    });
  }
  it('requires explicit preview opt-in', async () => {
    linkedFixture();
    mount('/admin/pipeline?lead=lead-qa');
    await screen.findByRole('heading', { name: 'History' });
    expect(screen.queryByRole('region', { name: 'Linked lead history' })).not.toBeInTheDocument();
    expect(calls.some(c => c.path.includes('leadReview=1'))).toBe(false);
  });
  it('keeps historical links with a missing status readable', async () => {
    linkedFixture(null);
    mount('/admin/pipeline?lead=lead-qa&leadReview=1');
    expect(await screen.findByRole('region', { name: 'Linked lead history' })).toHaveTextContent('Unknown status');
    expect(screen.getByRole('button', { name: 'Review record' })).toBeEnabled();
  });
  it('opens the exact linked record and preserves review mode', async () => {
    linkedFixture();
    mount('/admin/pipeline?leadReview=1&leadStatus=estimate_viewed&leadSearch=QA&leadPage=2&source_name=Paid');
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect', exact: true }));
    expect(await screen.findByRole('region', { name: 'Linked lead history' })).toHaveTextContent('Primary record: Original Example');
    fireEvent.click(screen.getByRole('button', { name: 'Review record' }));
    await waitFor(() => expect(screen.getByLabelText('Current route')).toHaveTextContent('lead=primary-qa'));
    expect(screen.getByLabelText('Current route')).toHaveTextContent('leadReview=1');
    await waitFor(() => expect(queueCalls().some(c => {
      const params = new URL(c.path, 'http://localhost').searchParams;
      return params.get('id') === 'primary-qa' && params.get('page') === '1'
        && !params.has('status') && !params.has('search') && !params.has('source_name');
    })).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    await waitFor(() => expect(screen.getByLabelText('Current route')).toHaveTextContent('lead=lead-qa'));
    expect(await screen.findByRole('region', { name: 'Linked lead history' })).toHaveTextContent('Primary record: Original Example');
  });
  it('explains automated contact evidence only when lead review is enabled', async () => {
    const base = fetch.getMockImplementation();
    const activities = [
      { id: 'activity-live', activity_type: 'status_change', description: 'Status: new → contacted', performed_by: 'AI Call Processor', created_at: '2040-09-05T17:00:00Z', metadata: JSON.stringify({ evidenceType: 'live_conversation', evidenceId: 'call-evidence-1234567890' }) },
      { id: 'activity-booked', activity_type: 'status_change', description: 'Status: new → contacted', performed_by: 'Fixture operator', created_at: '2040-09-05T18:00:00Z', metadata: { evidenceType: 'assessment_booked', evidenceId: 'booking_fixture_2' } },
      { id: 'activity-completed', activity_type: 'status_change', description: 'Status: new → contacted', performed_by: 'system', created_at: '2040-09-05T19:00:00Z', metadata: JSON.stringify({ evidenceType: 'assessment_completed', evidenceId: '<unsafe>' }) },
      { id: 'activity-unsupported', activity_type: 'status_change', description: 'Unsupported automation remains visible', performed_by: 'system', created_at: '2040-09-05T20:00:00Z', metadata: JSON.stringify({ evidenceType: '__proto__', evidenceId: 'unsupported-fixture' }) },
    ];
    fetch.mockImplementation(async (url, opts) => new URL(String(url), 'http://localhost').pathname === '/api/admin/leads/lead-qa'
      ? { ok: true, json: async () => ({ lead, activities, calls: [] }) }
      : base(url, opts));
    mount('/admin/pipeline?leadReview=1');
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    expect(await screen.findByText('Contacted after a live conversation')).toBeInTheDocument();
    expect(screen.getByText('Contacted after an assessment was booked')).toBeInTheDocument();
    expect(screen.getByText('Contacted after an assessment was completed')).toBeInTheDocument();
    expect(screen.getByText(/Evidence reference call-evi.*7890/)).toBeInTheDocument();
    expect(screen.queryByText(/unsafe/)).not.toBeInTheDocument();
    expect(screen.getByText(/AI Call Processor/)).toBeInTheDocument();
    expect(screen.getByText('Unsupported automation remains visible')).toBeInTheDocument();
  });
  it('keeps automated contact evidence hidden by default', async () => {
    const base = fetch.getMockImplementation();
    fetch.mockImplementation(async (url, opts) => new URL(String(url), 'http://localhost').pathname === '/api/admin/leads/lead-qa'
      ? { ok: true, json: async () => ({ lead, activities: [{ id: 'activity-live', activity_type: 'status_change', description: 'Status: new → contacted', performed_by: 'AI Call Processor', created_at: '2040-09-05T17:00:00Z', metadata: { evidenceType: 'live_conversation', evidenceId: 'call-fixture' } }], calls: [] }) }
      : base(url, opts));
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'QA Prospect' }));
    expect(await screen.findByText('Status: new → contacted')).toBeInTheDocument();
    expect(screen.queryByText('Contacted after a live conversation')).not.toBeInTheDocument();
    expect(screen.queryByText(/Evidence reference/)).not.toBeInTheDocument();
  });
});

it('opens on the leads loaded ahead, locked until the fresh ones arrive, for the owner only', async () => {
  vi.stubGlobal('innerWidth', 390);
  localStorage.setItem('waves_admin_token', 'sample');
  let answer;
  const page = (last_name) => ({ ok: true, status: 200, json: async () => ({ leads: [{ ...lead, last_name }], total: 1 }) });
  vi.stubGlobal('fetch', vi.fn(async (url) => String(url).includes('/admin/leads?') ? page('Ahead') : { ok: true, status: 200, json: async () => ({ sources: [] }) }));
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'technician' }));
  await warmTab();
  expect(fetch).not.toHaveBeenCalled();
  localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'sample', role: 'admin' }));
  await warmTab();
  const ahead = String(fetch.mock.calls[0][0]);
  fetch.mockImplementation((url) => String(url).includes('/admin/leads?')
    ? new Promise((resolve) => { answer = resolve; }) : Promise.resolve({ ok: true, status: 200, json: async () => ({ sources: [] }) }));
  render(<MemoryRouter initialEntries={['/admin/pipeline']}><LeadsSection /></MemoryRouter>);
  const name = screen.getByRole('button', { name: 'QA Ahead' });
  expect(name).toBeDisabled();
  expect(String(fetch.mock.calls.filter(([url]) => String(url).includes('/admin/leads?')).at(-1)[0])).toBe(ahead);
  await act(async () => answer(page('Fresh')));
  expect(screen.getByRole('button', { name: 'QA Fresh' })).toBeEnabled();
  expect(screen.queryByText('QA Ahead')).toBeNull();
  forgetLastLists();
  localStorage.clear();
});
