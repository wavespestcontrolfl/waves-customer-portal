// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import AgentShadowDraftsPage from './AgentShadowDraftsPage';
import { adminFetch } from '../../utils/admin-fetch';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn() }));
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.resetAllMocks(); });

const fixtures = {
  profiles: {
    pending: { id: 'pending-profile', version: 2, profile_text: 'Pending voice guidance.' },
    approved: { id: 'live-profile', version: 1, profile_text: 'Live voice guidance.' },
  },
  exam: {
    gateEnabled: true,
    currentVersion: 'draft-v4',
    examRequiredForGraduation: false,
    items: { active: 3, total: 3 },
    runs: [],
    legs: {},
  },
  pathology: {
    gateEnabled: true,
    currentVersion: 'draft-v4',
    cells: [],
    proposals: [{
      id: 'proposal-1',
      status: 'pending',
      surface: 'scheduling',
      failure_mode: 'invented_fact',
      evidence_count: 4,
      proposal: 'Keep scheduling claims tied to verified facts.',
    }],
  },
  modes: {
    gateEnabled: true,
    autoSendGateEnabled: false,
    intents: [{
      intent: 'general_question',
      mode: 'suggest',
      suggest: {},
      graduation: { eligibleFor: 'auto_send', nextRung: 'auto_send', judge: {} },
    }],
  },
};

function mockShadowData(onMutation = async () => ({}), onRead) {
  adminFetch.mockImplementation(async (url, options) => {
    if (options?.method) return onMutation(url, options);
    if (onRead) {
      const override = await onRead(url);
      if (override !== undefined) return override;
    }
    if (url.endsWith('/voice-profiles')) return fixtures.profiles;
    if (url.endsWith('/shadow-drafts')) return { drafts: [] };
    if (url.endsWith('/shadow-scores')) return { intents: [] };
    if (url.endsWith('/intent-modes')) return fixtures.modes;
    if (url.endsWith('/sealed-eval')) return fixtures.exam;
    if (url.endsWith('/pathology')) return fixtures.pathology;
    return {};
  });
}

function mutationCalls() {
  return adminFetch.mock.calls.filter(([, options]) => options?.method);
}

async function openAndConfirm(triggerName, heading, confirmLabel) {
  fireEvent.click(await screen.findByRole('button', { name: triggerName }));
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByRole('heading', { name: heading })).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: confirmLabel }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
}

it('cancels the live voice approval without a write and restores the original trigger', async () => {
  mockShadowData();
  const nativeConfirm = vi.spyOn(window, 'confirm');
  render(<AgentShadowDraftsPage />);

  const approve = await screen.findByRole('button', { name: 'Approve' });
  fireEvent.click(approve);
  const dialog = screen.getByRole('dialog');
  expect(within(dialog).getByText('It becomes the live voice guidance for the phone agent (and any future consumer). The previous approved version is superseded.')).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(mutationCalls()).toHaveLength(0);
  expect(nativeConfirm).not.toHaveBeenCalled();
  expect(approve).toHaveFocus();
});

it('preserves every confirmed endpoint and payload behind the shared dialog', async () => {
  mockShadowData();
  render(<AgentShadowDraftsPage />);

  await openAndConfirm(
    'Approve',
    'Approve voice profile v2?',
    'Approve — make this the live voice',
  );
  await openAndConfirm(
    'Revoke',
    'Revoke voice profile v1?',
    'Revoke — back to base voice',
  );
  await openAndConfirm(
    'Top up sealed items',
    'Top up the sealed exam set?',
    'Top up sealed items',
  );
  await openAndConfirm(
    'Run exam — Claude leg',
    'Run the sealed exam on the Claude leg?',
    'Run exam — Claude leg',
  );
  await openAndConfirm(
    'Accept',
    'Accept this patch proposal (scheduling · invented fact)?',
    'Accept — worth building',
  );
  await openAndConfirm(
    'Enable auto-send',
    'Enable AUTONOMOUS auto-send for "general question"?',
    'Enable auto-send',
  );

  expect(mutationCalls()).toEqual([
    ['/admin/agents/voice-profiles/pending-profile/review', { method: 'POST', body: JSON.stringify({ action: 'approve' }) }],
    ['/admin/agents/voice-profiles/live-profile/review', { method: 'POST', body: JSON.stringify({ action: 'revoke' }) }],
    ['/admin/agents/sealed-eval/seal', { method: 'POST' }],
    ['/admin/agents/sealed-eval/runs', { method: 'POST', body: JSON.stringify({ providerLeg: 'anthropic' }) }],
    ['/admin/agents/pathology/proposals/proposal-1/review', { method: 'POST', body: JSON.stringify({ action: 'accept' }) }],
    ['/admin/agents/intent-modes/general_question', {
      method: 'PUT',
      body: JSON.stringify({ mode: 'auto_send', reason: 'Promoted to auto-send from the readiness chip.' }),
    }],
  ]);
});

it('uses the gratitude gate and promotes qualified fixed-copy gratitude directly from shadow', async () => {
  mockShadowData(undefined, async (url) => (url.endsWith('/intent-modes') ? {
    gateEnabled: true,
    autoSendGateEnabled: false,
    intents: [{
      intent: 'gratitude_reply',
      mode: 'shadow',
      autoSendGateEnabled: true,
      suggest: {},
      graduation: {
        eligibleFor: 'auto_send',
        nextRung: 'auto_send',
        qualification: { basis: 'fixed_copy_exam' },
        judge: {},
      },
    }],
  } : undefined));
  render(<AgentShadowDraftsPage />);

  expect(await screen.findByRole('button', { name: 'Enable auto-send' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Enable suggest' })).not.toBeInTheDocument();
  expect(screen.queryByText(/GATE_SMS_AUTO_SEND is off/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Enable auto-send' }));
  expect(within(screen.getByRole('dialog')).queryByText(/currently OFF/)).not.toBeInTheDocument();
});

it('shows the narrow gratitude gate and shadow-only behavior in the row and confirmation', async () => {
  mockShadowData(undefined, async (url) => (url.endsWith('/intent-modes') ? {
    gateEnabled: true,
    autoSendGateEnabled: true,
    intents: [{
      intent: 'gratitude_reply',
      mode: 'shadow',
      autoSendGateEnabled: false,
      suggest: {},
      graduation: {
        eligibleFor: 'auto_send',
        nextRung: 'auto_send',
        qualification: { basis: 'fixed_copy_exam' },
        judge: {},
      },
    }],
  } : undefined));
  render(<AgentShadowDraftsPage />);

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'GATE_SMS_GRATITUDE_REPLIES is off — the mode saves, but gratitude replies remain shadow-only until the gate is enabled.',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Enable auto-send' }));
  expect(within(screen.getByRole('dialog')).getByText(/GATE_SMS_GRATITUDE_REPLIES is currently OFF/))
    .toHaveTextContent('gratitude replies remain shadow-only');
});

it('demotes fixed-copy gratitude to shadow and describes blocked readiness without review cards', async () => {
  mockShadowData(async (url) => (url.endsWith('/intent-modes/gratitude_reply')
    ? { intent: 'gratitude_reply', mode: 'shadow' }
    : {}), async (url) => (url.endsWith('/intent-modes') ? {
    gateEnabled: true,
    autoSendGateEnabled: true,
    intents: [{
      intent: 'gratitude_reply',
      mode: 'auto_send',
      autoSendGateEnabled: true,
      suggest: {},
      graduation: {
        eligibleFor: null,
        nextRung: null,
        qualification: { basis: 'fixed_copy_exam' },
        autoSendHealth: { sendReady: false, blockers: ['Qualification expired.'] },
        judge: {},
      },
    }],
  } : undefined));
  render(<AgentShadowDraftsPage />);

  expect(await screen.findByText('Gratitude replies remain shadow-only until qualification passes again.')).toBeInTheDocument();
  expect(screen.queryByText(/review cards/)).not.toBeInTheDocument();
  await openAndConfirm('Back to shadow', 'Back to shadow for "gratitude reply"?', 'Back to shadow');
  await waitFor(() => expect(mutationCalls()).toContainEqual([
    '/admin/agents/intent-modes/gratitude_reply',
    { method: 'PUT', body: JSON.stringify({ mode: 'shadow' }) },
  ]));
});

it('guards a pending confirmation from duplicate writes and keeps a failed action retryable', async () => {
  let rejectFirstAttempt;
  let attempts = 0;
  mockShadowData(async (url) => {
    if (!url.endsWith('/voice-profiles/pending-profile/review')) return {};
    attempts += 1;
    if (attempts === 1) {
      return new Promise((resolve, reject) => { rejectFirstAttempt = reject; });
    }
    return {};
  });
  render(<AgentShadowDraftsPage />);

  fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
  const dialog = screen.getByRole('dialog');
  const confirm = within(dialog).getByRole('button', { name: 'Approve — make this the live voice' });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(mutationCalls()).toHaveLength(1);
  expect(confirm).toBeDisabled();
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(dialog).toBeInTheDocument();
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeDisabled();

  await act(async () => rejectFirstAttempt(new Error('Voice review is temporarily unavailable.')));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Voice review is temporarily unavailable.');
  expect(confirm).toBeEnabled();

  fireEvent.click(confirm);
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(mutationCalls()).toHaveLength(2);
});

it.each([
  ['Approve', 'Approve — make this the live voice', '/voice-profiles', 'Voice profile updated'],
  ['Revoke', 'Revoke — back to base voice', '/voice-profiles', 'Voice profile updated'],
  ['Top up sealed items', 'Top up sealed items', '/sealed-eval', 'Sealed items were updated'],
  ['Run exam — Claude leg', 'Run exam — Claude leg', '/sealed-eval', 'The exam run started'],
  ['Accept', 'Accept — worth building', '/pathology', 'Patch proposal updated'],
  ['Enable auto-send', 'Enable auto-send', '/intent-modes', 'Auto-send mode was enabled'],
  ['Reject', 'Reject profile', '/voice-profiles', 'Voice profile updated'],
  ['Dismiss', 'Dismiss proposal', '/pathology', 'Patch proposal updated'],
  ['Back to shadow', 'Back to shadow', '/intent-modes', 'The mode was changed'],
])('retries only the read after %s succeeds but its refresh fails', async (triggerName, confirmName, readPath, message) => {
  let writeCompleted = false;
  let failedRefresh = false;
  mockShadowData(
    async () => {
      writeCompleted = true;
      return {};
    },
    async (url) => {
      if (url.endsWith(readPath) && writeCompleted && !failedRefresh) {
        failedRefresh = true;
        throw new Error('Synthetic refresh failure.');
      }
      return undefined;
    },
  );
  render(<AgentShadowDraftsPage />);

  fireEvent.click(await screen.findByRole('button', { name: triggerName }));
  const confirm = within(screen.getByRole('dialog')).getByRole('button', { name: confirmName });
  fireEvent.click(confirm);

  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  const alert = (await screen.findByText(new RegExp(message))).closest('[role="alert"]');
  expect(alert).toHaveTextContent(message);
  expect(mutationCalls()).toHaveLength(1);

  fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(alert).not.toBeInTheDocument());
  expect(mutationCalls()).toHaveLength(1);
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const draftFor = (intent, name) => ({ id: `draft-${intent}`, intent, customerName: name, inboundMessage: `Synthetic ${intent} text` });
const intentScores = { intents: [{ intent: 'scheduling' }, { intent: 'general_question' }] };

function mockIntentReads(drafts) {
  mockShadowData(async () => ({}), async (url) => {
    if (url.endsWith('/shadow-scores')) return intentScores;
    const match = url.match(/shadow-drafts\?intent=(\w+)/);
    if (match) return drafts[match[1]]();
    return undefined;
  });
}

it('keeps the rows of the last selected intent when an earlier intent read resolves late', async () => {
  const scheduling = deferred();
  const general = deferred();
  mockIntentReads({ scheduling: () => scheduling.promise, general_question: () => general.promise });
  render(<AgentShadowDraftsPage />);

  fireEvent.click(await screen.findByRole('button', { name: 'scheduling' }));
  fireEvent.click(screen.getByRole('button', { name: 'general question' }));
  await act(async () => { general.resolve({ drafts: [draftFor('general_question', 'General Caller')] }); });
  expect(await screen.findByText('General Caller')).toBeInTheDocument();

  await act(async () => { scheduling.resolve({ drafts: [draftFor('scheduling', 'Scheduling Caller')] }); });
  expect(screen.getByRole('button', { name: 'general question' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByText('General Caller')).toBeInTheDocument();
  expect(screen.queryByText('Scheduling Caller')).not.toBeInTheDocument();
});

it('ignores a late error from an earlier intent read and ends loading for the current one', async () => {
  const scheduling = deferred();
  const general = deferred();
  mockIntentReads({ scheduling: () => scheduling.promise, general_question: () => general.promise });
  render(<AgentShadowDraftsPage />);

  fireEvent.click(await screen.findByRole('button', { name: 'scheduling' }));
  fireEvent.click(screen.getByRole('button', { name: 'general question' }));
  await act(async () => { general.resolve({ drafts: [draftFor('general_question', 'General Caller')] }); });
  expect(await screen.findByText('General Caller')).toBeInTheDocument();

  await act(async () => { scheduling.reject(new Error('Synthetic stale failure.')); });
  expect(screen.queryByText(/Synthetic stale failure/)).not.toBeInTheDocument();
  expect(screen.getByText('General Caller')).toBeInTheDocument();
});

it('shows the current intent error even when an earlier read succeeds afterwards', async () => {
  const scheduling = deferred();
  const general = deferred();
  mockIntentReads({ scheduling: () => scheduling.promise, general_question: () => general.promise });
  render(<AgentShadowDraftsPage />);

  fireEvent.click(await screen.findByRole('button', { name: 'scheduling' }));
  fireEvent.click(screen.getByRole('button', { name: 'general question' }));
  await act(async () => { general.reject(new Error('Synthetic current failure.')); });
  expect(await screen.findByText(/Synthetic current failure/)).toBeInTheDocument();

  await act(async () => { scheduling.resolve({ drafts: [draftFor('scheduling', 'Scheduling Caller')] }); });
  expect(screen.getByText(/Synthetic current failure/)).toBeInTheDocument();
  expect(screen.queryByText('Scheduling Caller')).not.toBeInTheDocument();
});

it('offers Resume for failed current-channel Gemini runs and hides it for stale pre-cutover Gemini runs', async () => {
  mockShadowData(undefined, async (url) => (url.endsWith('/sealed-eval') ? {
    ...fixtures.exam,
    currentVersion: 'house_voice_v12',
    currentVersionsByLeg: {
      anthropic: 'house_voice_v12',
      openai: 'house_voice_v12',
      gemini: 'hv_g_v12',
    },
    runs: [
      { id: 'gem-stale', status: 'failed', providerLeg: 'gemini', promptVersion: 'house_voice_v12', itemsJudged: 5, itemsTotal: 10 },
      { id: 'gem-current', status: 'failed', providerLeg: 'gemini', promptVersion: 'hv_g_v12', itemsJudged: 3, itemsTotal: 10 },
    ],
  } : undefined));
  render(<AgentShadowDraftsPage />);

  await openAndConfirm('Resume failed run (Gemini (measure))', 'Resume the Gemini (measure) exam run?', 'Resume run');
  await waitFor(() => expect(mutationCalls()).toContainEqual([
    '/admin/agents/sealed-eval/runs',
    { method: 'POST', body: JSON.stringify({ resumeRunId: 'gem-current' }) },
  ]));

  cleanup();
  adminFetch.mockReset();
  mockShadowData(undefined, async (url) => (url.endsWith('/sealed-eval') ? {
    ...fixtures.exam,
    currentVersion: 'house_voice_v12',
    currentVersionsByLeg: {
      anthropic: 'house_voice_v12',
      openai: 'house_voice_v12',
      gemini: 'hv_g_v12',
    },
    runs: [
      { id: 'gem-stale', status: 'failed', providerLeg: 'gemini', promptVersion: 'house_voice_v12', itemsJudged: 5, itemsTotal: 10 },
    ],
  } : undefined));
  render(<AgentShadowDraftsPage />);

  expect(await screen.findByRole('button', { name: 'Run exam — Gemini (measure)' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /Resume failed run/ })).not.toBeInTheDocument();
});

it('renders Handed to staff for draft_abstained and shows safe-reply accuracy separately from auto-handle share', async () => {
  mockShadowData(undefined, async (url) => {
    if (url.endsWith('/shadow-scores')) {
      return {
        intents: [{
          intent: 'general_customer_sms_needs_review',
          drafts: 12,
          judged: 10,
          verdicts: { equivalent: 7, draft_abstained: 3 },
          safeReply: { sendable: 7, written: 7, unsafe: 0, rate: 1 },
          autoHandle: { written: 7, abstained: 3, share: 0.7 },
          avg: { overall: 8.8 },
        }],
      };
    }
    if (url.includes('/shadow-drafts')) {
      return {
        drafts: [{
          id: 'draft-abstain-ui',
          customerName: 'Sam Rivera',
          intent: 'general_customer_sms_needs_review',
          inboundMessage: 'Can I get a custom discount?',
          draftResponse: '',
          createdAt: '2026-11-29T12:00:00Z',
          judgment: {
            verdict: 'draft_abstained',
            scores: null,
            humanReplied: true,
            humanReplyText: 'Let me check with Adam and follow up.',
            notes: 'AI intentionally abstained and handed off to staff (no reply drafted).',
            judgedAt: '2026-11-29T18:00:00Z',
          },
        }],
      };
    }
    return undefined;
  });

  render(<AgentShadowDraftsPage />);
  expect(await screen.findByText('Handed to staff')).toBeInTheDocument();
  expect(screen.getByText(/safe reply \(7\/7\)/)).toBeInTheDocument();
  expect(screen.getByText(/handled \(3 staff\)/)).toBeInTheDocument();
});

it('searches every draft, not only the loaded ones, and tells a failed search from no matches', async () => {
  let down = false;
  mockShadowData(undefined, async (url) => {
    if (url.includes('/shadow-drafts?search=older')) return { drafts: [draftFor('scheduling', 'Older Caller')] };
    if (url.includes('/shadow-drafts?search=')) {
      if (down) throw new Error('Synthetic outage');
      return { drafts: [] };
    }
    if (url.endsWith('/shadow-drafts')) {
      return { drafts: [draftFor('scheduling', 'Scheduling Caller'), draftFor('general_question', 'General Caller')] };
    }
    return undefined;
  });
  render(<AgentShadowDraftsPage />);
  await screen.findByText('General Caller');

  const search = screen.getByRole('searchbox', { name: 'Search drafts' });
  fireEvent.change(search, { target: { value: 'general text' } });
  expect(screen.getByText('General Caller')).toBeInTheDocument();
  expect(screen.queryByText('Scheduling Caller')).not.toBeInTheDocument();
  fireEvent.change(search, { target: { value: 'older' } });
  expect(await screen.findByText('Older Caller')).toBeInTheDocument();
  fireEvent.change(search, { target: { value: 'nobody' } });
  expect(await screen.findByText('No drafts match your search.')).toBeInTheDocument();
  down = true;
  fireEvent.change(search, { target: { value: 'nobody else' } });
  expect(await screen.findByText(/Older drafts could not be searched: Synthetic outage/)).toBeInTheDocument();
  expect(screen.queryByText('No drafts match your search.')).not.toBeInTheDocument();
});

it('shows a locked intent as a plain fact, not an alert, with no action', async () => {
  mockShadowData(undefined, async (url) => (url.endsWith('/intent-modes')
    ? { gateEnabled: true, autoSendGateEnabled: true, intents: [{ intent: 'complaint', mode: 'shadow', locked: true, suggest: {} }] }
    : undefined));
  render(<AgentShadowDraftsPage />);
  expect(await screen.findByText('Escalation: always shadow')).not.toHaveClass('text-alert-fg');
  expect(screen.queryByRole('group', { name: 'complaint actions' })).not.toBeInTheDocument();
});

it('shows zero counts for accepted, corrected and ignored but hides empty pending and expired', async () => {
  mockShadowData(undefined, async (url) => (url.endsWith('/intent-modes')
    ? { gateEnabled: true, autoSendGateEnabled: true, intents: [{ intent: 'gratitude', mode: 'suggest', suggest: { suggested: 3, accepted: 2, pending: 0 } }] }
    : undefined));
  render(<AgentShadowDraftsPage />);
  const counts = (await screen.findByText('suggested')).parentElement;
  expect(counts).toHaveTextContent('3 suggested2 accepted0 corrected0 ignored');
  expect(counts).not.toHaveTextContent(/pending|expired/);
});

const stalledRun = { id: 'run-1', status: 'running', providerLeg: 'anthropic', promptVersion: 'draft-v4', itemsJudged: 1, itemsTotal: 3 };
const modeRow = (mode) => ({ gateEnabled: true, autoSendGateEnabled: true, intents: [{ intent: 'general_question', mode, suggest: {} }] });

it.each([
  ['Reject', 'Reject voice profile v2?', /cannot be approved later/, 'Reject profile', {},
    ['/admin/agents/voice-profiles/pending-profile/review', 'POST', { action: 'reject' }]],
  ['Dismiss', 'Dismiss this patch proposal (scheduling · invented fact)?', /cannot be accepted later/, 'Dismiss proposal', {},
    ['/admin/agents/pathology/proposals/proposal-1/review', 'POST', { action: 'dismiss' }]],
  ['Resume stalled run', 'Resume the Claude leg exam run?', /not judged yet/, 'Resume run',
    { '/sealed-eval': { ...fixtures.exam, runs: [stalledRun] } },
    ['/admin/agents/sealed-eval/runs', 'POST', { resumeRunId: 'run-1' }]],
  ['Enable suggest', 'Enable suggest for "general question"?', /Nothing is sent until a person sends it/, 'Enable suggest',
    { '/intent-modes': modeRow('shadow') },
    ['/admin/agents/intent-modes/general_question', 'PUT', { mode: 'suggest' }]],
  ['Back to shadow', 'Back to shadow for "general question"?', /recorded for scoring only/, 'Back to shadow',
    { '/intent-modes': modeRow('suggest') },
    ['/admin/agents/intent-modes/general_question', 'PUT', { mode: 'shadow' }]],
  ['Back to suggest', 'Back to suggest for "general question"?', /Automatic sends stop/, 'Back to suggest',
    { '/intent-modes': modeRow('auto_send') },
    ['/admin/agents/intent-modes/general_question', 'PUT', { mode: 'suggest' }]],
])('%s writes nothing until it is confirmed', async (triggerName, heading, effect, confirmLabel, reads, [url, method, body]) => {
  mockShadowData(undefined, async (path) => reads[Object.keys(reads).find((key) => path.endsWith(key))]);
  render(<AgentShadowDraftsPage />);

  const trigger = await screen.findByRole('button', { name: triggerName });
  fireEvent.click(trigger);
  expect(within(screen.getByRole('dialog')).getByText(effect)).toBeInTheDocument();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(mutationCalls()).toHaveLength(0);
  expect(trigger).toHaveFocus();

  await openAndConfirm(triggerName, heading, confirmLabel);
  expect(mutationCalls()).toEqual([[url, { method, body: JSON.stringify(body) }]]);
});
