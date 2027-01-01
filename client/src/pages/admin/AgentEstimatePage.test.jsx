// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';

vi.mock('../../utils/admin-fetch', () => ({
  adminFetch: vi.fn(),
  adminLoginUrl: vi.fn(() => '/admin/login'),
}));
vi.mock('../../hooks/useFeatureFlag', () => ({
  useFeatureFlagReady: () => ({ enabled: true, ready: true }),
}));

import { adminFetch } from '../../utils/admin-fetch';
import AgentEstimatePage, { CustomerAccountPanel, LearningPanel } from './AgentEstimatePage';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Agent Estimate recognized customer account', () => {
  it('shows the current tier and paid price for each existing service', () => {
    render(<CustomerAccountPanel account={{
      recognized: true,
      active_plan: true,
      current_tier: 'Silver',
      current_discount_pct: 10,
      current_services: [
        {
          key: 'pest_control',
          label: 'Pest Control',
          currentPerVisit: 99,
          spendSource: 'last_paid_invoice',
          lastPaidAt: '2026-07-15',
          qualifiesForWaveGuard: true,
        },
        {
          key: 'lawn_care',
          label: 'Lawn Care',
          currentPerVisit: 67,
          spendSource: 'last_paid_invoice',
          lastPaidAt: '2026-07-10',
          qualifiesForWaveGuard: true,
        },
      ],
    }} />);

    expect(screen.getByText('10% current discount')).toBeInTheDocument();
    expect(screen.getByText('Pest Control')).toBeInTheDocument();
    expect(screen.getByText('$99')).toBeInTheDocument();
    expect(screen.getByText('Lawn Care')).toBeInTheDocument();
    expect(screen.getByText('$67')).toBeInTheDocument();
    expect(screen.getAllByText(/last paid invoice/)).toHaveLength(2);
    expect(screen.queryByText(/stay unchanged/)).not.toBeInTheDocument();
  });

  it('labels a scheduled price as fallback instead of actual paid spend', () => {
    render(<CustomerAccountPanel account={{
      recognized: true,
      active_plan: true,
      current_tier: 'Bronze',
      current_discount_pct: 0,
      current_services: [{
        key: 'pest_control',
        label: 'Pest Control',
        currentPerVisit: 117,
        spendSource: 'scheduled_estimate',
        qualifiesForWaveGuard: true,
      }],
    }} />);

    expect(screen.getByRole('img', { name: 'WaveGuard Bronze' })).toBeInTheDocument();
    expect(screen.getByText('$117')).toBeInTheDocument();
    expect(screen.getByText('scheduled price fallback')).toBeInTheDocument();
  });
});

describe('LearningPanel memory review', () => {
  const pendingMemory = {
    id: 'mem-1',
    rule_text: 'For this HOA, verify irrigated turf area separately.',
    status: 'pending',
  };

  it('saves the rule and its reason under the same names', async () => {
    adminFetch.mockResolvedValueOnce({});
    render(<LearningPanel leadId="lead-1" user={{ role: 'admin' }} memories={[]} onReload={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Rule'), { target: { value: 'Check turf apart from the lot' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Shared parcel' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save learning candidate' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/agent-estimate/memory', {
      method: 'POST',
      body: JSON.stringify({ rule_text: 'Check turf apart from the lot', rationale: 'Shared parcel', source_lead_id: 'lead-1' }),
    }));
  });

  it('surfaces an approve failure and leaves the rule pending', async () => {
    adminFetch.mockRejectedValueOnce(new Error('Rate limited — please slow down for a moment.'));
    const onReload = vi.fn();

    render(<LearningPanel leadId="" user={{ role: 'admin' }} memories={[pendingMemory]} onReload={onReload} />);

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Rate limited — please slow down for a moment.');
    expect(screen.getByText('pending')).toBeInTheDocument();
    expect(onReload).not.toHaveBeenCalled();
    // The reviewer can retry: both buttons are re-enabled after the failure.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeEnabled();
  });

  it('reloads memories on a successful review without showing an error', async () => {
    adminFetch.mockResolvedValueOnce({});
    const onReload = vi.fn(() => Promise.resolve());

    render(<LearningPanel leadId="" user={{ role: 'admin' }} memories={[pendingMemory]} onReload={onReload} />);

    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));

    await waitFor(() => expect(onReload).toHaveBeenCalledTimes(1));
    expect(adminFetch).toHaveBeenCalledWith('/admin/agent-estimate/memory/mem-1', {
      method: 'PATCH',
      body: JSON.stringify({ status: 'rejected' }),
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('AgentEstimatePage canonical send flow and blocked Add photo', () => {
  afterEach(() => vi.unstubAllGlobals());

  const mountPage = (leadId = 'lead-1') => render(
    <MemoryRouter initialEntries={[`/admin/agent-estimate?leadId=${leadId}`]}>
      <Routes>
        <Route element={<Outlet context={{ user: { id: 'admin-1', role: 'admin' } }} />}>
          <Route path="/admin/agent-estimate" element={<AgentEstimatePage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  it('routes draft sending through EstimateSendDialog review instead of direct POST /send', async () => {
    const draft = {
      id: 'est-1',
      status: 'draft',
      editable_here: true,
      customer_phone: '+19415550100',
      customer_email: 'qa@example.invalid',
      address: '100 Main St',
      monthly_total: 99,
      annual_total: 1188,
      onetime_total: 0,
    };
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith('/admin/agent-estimate/lead/')) {
        return {
          context: {
            lead: { id: 'lead-1', name: 'QA Lead', status: 'new', phone: '+19415550100', email: 'qa@example.invalid', address: '100 Main St' },
            current_estimate: draft,
          },
        };
      }
      if (path === '/admin/agent-estimate/memory') return { memories: [] };
      if (path.startsWith('/admin/leads')) return { leads: [] };
      return {};
    });
    const fetchMock = vi.fn(async (url) => ({
      ok: true,
      status: 200,
      json: async () => (String(url).includes('/send-preview')
        ? {
          id: 'est-1',
          status: 'draft',
          editVersion: 'v1',
          updatedAt: '2026-01-01T12:00:00Z',
          customerName: 'QA Lead',
          customerPhone: '+19415550100',
          customerEmail: 'qa@example.invalid',
          address: '100 Main St',
          previewPath: '/estimate/tok?adminPreview=1',
          messageVersion: 'msg-v1',
          messages: { sms: 'Preview SMS text', email: { subject: 'Estimate', text: 'Preview email text' } },
        }
        : { sent: true, channels: { sms: { ok: true, real: true } } }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    mountPage();
    const reviewBtn = await screen.findByRole('button', { name: /Review & send/i });
    fireEvent.click(reviewBtn);

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/send-preview'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url, opts]) => String(url).endsWith('/send') && opts?.method === 'POST')).toBe(false);
    expect(adminFetch.mock.calls.some(([path]) => String(path).endsWith('/send'))).toBe(false);
  });

  const showDraft = (draft, context = {}) => {
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith('/admin/agent-estimate/lead/')) {
        return { context: { lead: { id: 'lead-1', name: 'QA Lead', status: 'new', phone: '+19415550100' }, current_estimate: draft, ...context } };
      }
      return { memories: [], leads: [] };
    });
    mountPage();
  };

  it.each([
    [{ status: 'draft', lane: 'yellow', editable_here: true }, 'AI draft · Review'],
    [{ status: 'draft', lane: 'green', editable_here: true }, 'AI draft'],
    [{ status: 'send_failed', lane: 'yellow' }, 'AI draft · Review · send failed'],
  ])('says in one line whether the draft needs review and where it stands: %j', async (draft, text) => {
    showDraft({ id: 'est-1', customer_phone: '+19415550100', ...draft });
    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it('keeps who a send reaches and the reasons to review', async () => {
    showDraft({ id: 'est-1', status: 'draft', lane: 'yellow', lane_reasons: ['Home size is a guess.'], editable_here: true, customer_phone: '+19415550100' });
    expect(await screen.findByText('Delivers to the contact saved on this draft')).toBeInTheDocument();
    expect(screen.getByText('Home size is a guess.')).toBeInTheDocument();
  });

  it('counts the evidence in one line, and says when texts are hidden', async () => {
    const context = { quote_form: { message_fields: [{ field: 'Message', text: 'Hi' }] }, calls: [{ id: 'c1', transcript: 'Words' }, { id: 'c2' }], sms_thread: [] };
    showDraft(null, { ...context, shared_phone_history_suppressed: true });
    expect(await screen.findByText('Quote fields: 1 · Calls: 2 · Transcripts: 1 · Texts: hidden')).toBeInTheDocument();
    expect(screen.getByText(/This phone appears on more than one lead/)).toBeInTheDocument();
  });

  it('puts pasted customer text in the question and sends nothing', async () => {
    showDraft(null);
    fireEvent.click(await screen.findByRole('button', { name: 'Paste customer text' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Customer text' }), { target: { value: 'Please treat the lawn' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use in prompt' }));
    const ask = screen.getByRole('textbox', { name: 'Ask AI' }).value;
    expect(ask).toContain('verify any contact or address it mentions against the lead record');
    expect(ask).toContain('---\nPlease treat the lawn\n---');
    expect(screen.queryByRole('textbox', { name: 'Customer text' })).not.toBeInTheDocument();
  });

  it('says the lead search failed instead of showing no matches', async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith('/admin/leads')) throw new Error('Synthetic outage');
      return { memories: [] };
    });
    mountPage();
    expect(await screen.findByText(/Leads could not be loaded/)).toBeInTheDocument();
    expect(screen.queryByText('No open leads match this search.')).not.toBeInTheDocument();
  });

  it('disables Add photo when the selected lead is closed', async () => {
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith('/admin/agent-estimate/lead/')) {
        return {
          context: {
            lead: { id: 'lead-closed', name: 'Closed Lead', status: 'won', phone: '+19415550100' },
            current_estimate: null,
          },
        };
      }
      if (path === '/admin/agent-estimate/memory') return { memories: [] };
      if (path.startsWith('/admin/leads')) return { leads: [] };
      return {};
    });

    mountPage('lead-closed');
    expect(await screen.findByText(/Agent Estimate drafting works on open leads only/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add a photo' })).toBeDisabled();
  });

  it('distinguishes all-failed, partial-retry, and uncertain send outcomes without falsely reporting sent', async () => {
    let currentDraft = {
      id: 'est-2',
      status: 'draft',
      editable_here: true,
      customer_phone: '+19415550100',
      customer_email: 'qa@example.invalid',
      address: '100 Main St',
      monthly_total: 99,
      annual_total: 1188,
      onetime_total: 0,
    };
    const previewBody = {
      id: 'est-2',
      status: 'draft',
      editVersion: 'v1',
      updatedAt: '2026-01-01T12:00:00Z',
      customerName: 'QA Lead',
      customerPhone: '+19415550100',
      customerEmail: 'qa@example.invalid',
      address: '100 Main St',
      previewPath: '/estimate/tok?adminPreview=1',
      messageVersion: 'msg-v1',
      messages: { sms: 'Preview SMS', email: { subject: 'Estimate', text: 'Preview email' } },
    };
    adminFetch.mockImplementation(async (path) => {
      if (path.startsWith('/admin/agent-estimate/lead/')) {
        return {
          context: {
            lead: { id: 'lead-2', name: 'QA Lead', status: 'new', phone: '+19415550100', email: 'qa@example.invalid', address: '100 Main St' },
            current_estimate: currentDraft,
          },
        };
      }
      if (path === '/admin/agent-estimate/memory') return { memories: [] };
      if (path.startsWith('/admin/leads')) return { leads: [] };
      return {};
    });

    let sendResponder = async () => ({
      ok: false,
      status: 422,
      json: async () => ({ sent: false, channels: { sms: { ok: false, real: false, error: 'SMS suppressed' } } }),
    });
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (String(url).includes('/send-preview')) return { ok: true, status: 200, json: async () => previewBody };
      if (opts?.method === 'POST') return sendResponder();
      return { ok: true, status: 200, json: async () => ({}) };
    }));

    mountPage('lead-2');
    // 1. All-failed 422 keeps status draft and reports failure, not "Estimate sent."
    fireEvent.click(await screen.findByRole('button', { name: /Review & send/i }));
    fireEvent.click(await screen.findByRole('switch', { name: 'Email', exact: true })); // Text alone
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));
    await screen.findByText(/SMS suppressed/);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText(/Estimate send failed: sms: SMS suppressed/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Estimate sent\.$/i)).not.toBeInTheDocument();

    // 2. Partial failure marks sent and restricts retry dialog to only the failed channel (email).
    sendResponder = async () => {
      currentDraft = { ...currentDraft, status: 'sent', editable_here: false };
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sent: true,
          channels: {
            sms: { ok: true, real: true },
            email: { ok: false, real: false, error: 'Email bounced' },
          },
        }),
      };
    };
    fireEvent.click(screen.getByRole('button', { name: /Review & send/i }));
    expect(await screen.findByRole('switch', { name: 'Text', exact: true })).toBeChecked();
    expect(screen.getByRole('switch', { name: 'Email', exact: true })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));
    await screen.findByText(/Email bounced/);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByText(/Estimate sent with an issue: email: Email bounced/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Review & retry send/i }));
    expect(await screen.findByRole('switch', { name: 'Text', exact: true })).toBeDisabled();
    expect(screen.getByRole('switch', { name: 'Email', exact: true })).not.toBeDisabled();

    // 3. Closing after an uncertain transport failure surfaces an uncertain message.
    sendResponder = async () => Promise.reject(new Error('Network down'));
    expect(screen.getByRole('switch', { name: 'Email', exact: true })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Send', exact: true }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText(/Send outcome is uncertain/i)).toBeInTheDocument();
  });
});
