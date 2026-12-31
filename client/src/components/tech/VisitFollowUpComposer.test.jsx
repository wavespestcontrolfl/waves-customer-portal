// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import VisitFollowUpComposer, { useVisitFollowUpComposerState } from './VisitFollowUpComposer';
import FastCompleteWrapUp, { useWrapUp } from './FastCompleteWrapUp';
import {
  checkComposerText,
  composerMetaFrom,
  previewSendDayET,
  visitComposerBodyFields,
  visitComposerDraftPayload,
  visitComposerHasDraft,
  visitComposerProblem,
} from '../../lib/visit-followup-composer';

afterEach(() => {
  vi.useRealTimers();
  cleanup();
  localStorage.clear();
});

const ANITA_META = composerMetaFrom({
  visitFollowupComposerEnabled: true,
  reviewComposerEnabled: true,
  pendingFollowups: [],
  composerFirstName: 'Anita',
  composerTechName: 'Adam',
  composerClosing: 'Mind dropping a quick review?',
  composerServiceDate: '2026-12-07',
});

const CHARLES_META = composerMetaFrom({
  visitFollowupComposerEnabled: true,
  reviewComposerEnabled: true,
  pendingFollowups: [
    { id: 'fu-existing', body: "Hi Charles, it's Adam from Waves. Checking on the patio.", scheduledFor: '2026-12-10T15:00:00.000Z' },
  ],
  composerFirstName: 'Charles',
  composerTechName: 'Adam',
  composerClosing: 'Mind dropping a quick review?',
  composerServiceDate: '2026-12-07',
});

function ComposerHarness({ meta, willReview = true, allowFollowups = true }) {
  const state = useVisitFollowUpComposerState();
  return (
    <VisitFollowUpComposer
      meta={meta}
      state={state}
      willReview={willReview}
      allowFollowups={allowFollowups}
      reviewHint="Automatic: about 10 minutes after report text"
    />
  );
}

describe('VisitFollowUpComposer and visit-followup-composer logic', () => {
  test('renders nothing when gate is off (meta null)', () => {
    expect(composerMetaFrom({ schedulerEnabled: true })).toBeNull();
    const { container } = render(<ComposerHarness meta={null} />);
    expect(container.innerHTML).toBe('');
  });

  test('Anita K.: custom review middle line shows its preview, no part count, and wait-day schedule', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T15:00:00Z'));
    render(<ComposerHarness meta={ANITA_META} willReview />);
    const noteBox = screen.getByPlaceholderText(/Swept the spider webs/i);
    fireEvent.change(noteBox, { target: { value: 'Swept the spider webs around your lanai' } });
    expect(screen.getByLabelText('Review text preview').textContent)
      .toContain("Hi Anita, it's Adam from Waves. Swept the spider webs around your lanai. Mind dropping a quick review?");
    expect(screen.queryByText(/parts? \(/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '3d' }));
    expect(screen.getByText(/Sends: Thu, Dec 10 · 10:00 AM ET/i)).toBeTruthy();
  });

  test('draft persistence helpers detect, serialize, and restore composer state', () => {
    expect(visitComposerHasDraft({ reviewCustomNote: '', reviewDelayDays: '', followups: [] })).toBe(false);
    const active = {
      reviewCustomNote: 'Swept the spider webs around your lanai',
      reviewDelayDays: '3',
      followups: [{ id: 'fu-1', delayDays: '7', text: 'Checking on the mosquitoes.' }],
    };
    expect(visitComposerHasDraft(active)).toBe(true);
    expect(visitComposerDraftPayload(active)).toEqual({
      reviewCustomNote: 'Swept the spider webs around your lanai',
      reviewDelayDays: '3',
      visitFollowups: [{ id: 'fu-1', delayDays: '7', text: 'Checking on the mosquitoes.' }],
    });
  });

  test('Charles B. (already reviewed): hides review card, shows visible 1-line follow-up bar without Add click, and caps at 2', () => {
    render(<ComposerHarness meta={CHARLES_META} willReview={false} />);
    expect(screen.queryByLabelText('Custom review text')).toBeNull();
    expect(screen.getByText(/1\/2 queued/i)).toBeTruthy();
    expect(screen.getByText(/Checking on the patio/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /\+ Add follow-up text/i })).toBeNull();

    // Visible 1-line bar shows day choices on focus and stays empty until typed
    const msgBox = screen.getByLabelText('Follow-up 1 message');
    expect(screen.queryByRole('group', { name: 'Follow-up 1 wait days' })).toBeNull();
    fireEvent.focus(msgBox);
    expect(screen.getByRole('group', { name: 'Follow-up 1 wait days' })).toBeTruthy();
    fireEvent.change(msgBox, { target: { value: 'How are the mosquitoes around your patio looking?' } });
    expect(screen.getByText(/2\/2 queued/i)).toBeTruthy();
    expect(screen.getByLabelText('Follow-up 1 preview').textContent)
      .toBe("Hi Charles, it's Adam from Waves. How are the mosquitoes around your patio looking?");
    expect(screen.queryByRole('button', { name: /\+ Add 2nd follow-up text/i })).toBeNull();
  });

  test('focusing and blurring the visible follow-up bar without typing posts zero follow-ups and passes validation', () => {
    let state;
    function FocusHarness() {
      state = useVisitFollowUpComposerState();
      return <VisitFollowUpComposer meta={ANITA_META} state={state} willReview={false} />;
    }
    render(<FocusHarness />);
    const msgBox = screen.getByLabelText('Follow-up 1 message');
    fireEvent.focus(msgBox);
    fireEvent.click(screen.getByRole('button', { name: '3d' }));
    fireEvent.blur(msgBox);
    expect(state.followups).toEqual([]);
    expect(visitComposerBodyFields({ composerMeta: ANITA_META, willReview: false, ...state })).toEqual({});
    expect(visitComposerProblem({ composerMeta: ANITA_META, willReview: false, ...state })).toBeNull();
  });

  test('clearing Follow-up #1 while Follow-up #2 exists preserves both rows and timing during rewrite (Codex r1 P2)', () => {
    let state;
    function TwoFollowupHarness() {
      state = useVisitFollowUpComposerState();
      return <VisitFollowUpComposer meta={ANITA_META} state={state} willReview={false} />;
    }
    render(<TwoFollowupHarness />);
    const firstBox = screen.getByLabelText('Follow-up 1 message');
    fireEvent.focus(firstBox);
    fireEvent.click(screen.getByRole('button', { name: '3d' }));
    fireEvent.change(firstBox, { target: { value: 'Checking on the eaves.' } });
    fireEvent.click(screen.getByRole('button', { name: /\+ Add 2nd follow-up text/i }));
    const secondBox = screen.getByLabelText('Follow-up 2 message');
    fireEvent.change(secondBox, { target: { value: 'Checking on the patio.' } });

    // Clear Follow-up #1 to rewrite it: must NOT delete row #1 or promote row #2 into #1's box.
    fireEvent.change(firstBox, { target: { value: '' } });
    expect(state.followups).toHaveLength(2);
    expect(screen.getByLabelText('Follow-up 1 message').value).toBe('');
    expect(screen.getByLabelText('Follow-up 2 message').value).toBe('Checking on the patio.');
    fireEvent.change(firstBox, { target: { value: 'Checking on the garage.' } });
    expect(state.followups.map((f) => ({ delayDays: f.delayDays, text: f.text }))).toEqual([
      { delayDays: '3', text: 'Checking on the garage.' },
      { delayDays: '7', text: 'Checking on the patio.' },
    ]);

    // Removing Follow-up #2 leaves only #1; clearing #1 and blurring drops the abandoned empty single row.
    const removeBtns = screen.getAllByRole('button', { name: 'Remove' });
    fireEvent.click(removeBtns[1]);
    expect(state.followups).toHaveLength(1);
    fireEvent.change(screen.getByLabelText('Follow-up 1 message'), { target: { value: '' } });
    fireEvent.blur(screen.getByLabelText('Follow-up 1 message'));
    expect(state.followups).toEqual([]);
  });

  test('blocks banned compliance wording inline and in visitComposerProblem', () => {
    render(<ComposerHarness meta={ANITA_META} willReview />);
    const noteBox = screen.getByPlaceholderText(/Swept the spider webs/i);
    fireEvent.change(noteBox, { target: { value: 'Please leave a Google review, yard is pet-safe' } });
    expect(screen.getByText(/Do not say "Google review"/i)).toBeTruthy();
    expect(screen.getByText(/Remove safety or EPA claims/i)).toBeTruthy();

    const err = visitComposerProblem({
      composerMeta: ANITA_META,
      willReview: true,
      reviewCustomNote: 'Got those spider webs cleared around your lanai',
      reviewDelayDays: '',
      followups: [],
      now: new Date('2026-12-07T15:00:00Z'),
    });
    expect(err).toMatch(/eradication or guarantee/i);
  });

  test('blocks same-day collision between delayed review ask and follow-up and skips Sundays/Christmas', () => {
    expect(previewSendDayET({ serviceDate: '2026-12-07', delayDays: 6, now: new Date('2026-12-07T15:00:00Z') }).ymd).toBe('2026-12-14');
    expect(previewSendDayET({ serviceDate: '2026-12-20', delayDays: 5, now: new Date('2026-12-20T15:00:00Z') }).ymd).toBe('2026-12-26');

    const collision = visitComposerProblem({
      composerMeta: ANITA_META,
      willReview: true,
      reviewCustomNote: 'Swept the spider webs around your lanai',
      reviewDelayDays: '7',
      followups: [{ delayDays: '7', text: 'Checking in on the lanai.' }],
      now: new Date('2026-12-07T15:00:00Z'),
    });
    expect(collision).toMatch(/same day/i);

    const payload = visitComposerBodyFields({
      composerMeta: ANITA_META,
      willReview: true,
      reviewCustomNote: 'Swept the spider webs around your lanai',
      reviewDelayDays: '0',
      followups: [{ delayDays: '7', text: 'Checking in on the lanai.' }],
    });
    expect(payload).toEqual({
      reviewCustomNote: 'Swept the spider webs around your lanai',
      reviewDelayDays: 0,
      visitFollowups: [{ delayDays: 7, text: 'Checking in on the lanai.' }],
    });
  });

  test('FastCompleteWrapUp keeps composer admin-only and available on already-reviewed customers', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
    let latestWrapUp;
    function WrapHarness() {
      const request = vi.fn(async (path) => {
        if (path.includes('/send-time-preview')) {
          return {
            schedulerEnabled: true,
            alreadyReviewed: { reviewedOn: '2026-11-01' },
            visitFollowupComposerEnabled: true,
            reviewComposerEnabled: true,
            pendingFollowups: [],
            composerFirstName: 'Charles',
            composerTechName: 'Adam',
            composerClosing: 'Mind dropping a quick review?',
            composerServiceDate: '2026-12-07',
          };
        }
        return {};
      });
      latestWrapUp = useWrapUp({ gate: true, service: { id: 'svc-c', customerId: 'cust-c', serviceType: 'Mosquito' }, request, base: '/admin/dispatch/svc-c' });
      return <FastCompleteWrapUp wrapUp={latestWrapUp} />;
    }
    render(<WrapHarness />);
    await waitFor(() => expect(screen.getByLabelText('Follow-up texts without review link')).toBeTruthy());
    expect(screen.queryByLabelText('Custom review text')).toBeNull();
    expect(checkComposerText('Swept the spider webs around your lanai today', { kind: 'follow_up', firstName: 'Anita', delayDays: 3 }).warnings).toHaveLength(1);
    expect(latestWrapUp.fields({})).toMatchObject({ requestReview: false });
  });

  test('FastCompleteWrapUp shows explicit Retry card on preview failure and opens the review text after retry', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
    let shouldFail = true;
    const request = vi.fn(async (path) => {
      if (path.includes('/send-time-preview')) {
        if (shouldFail) throw new Error('network error');
        return {
          schedulerEnabled: true,
          reviewSequencesEnabled: true,
          visitFollowupComposerEnabled: true,
          reviewComposerEnabled: true,
          pendingFollowups: [],
          composerFirstName: 'Pat',
          composerEmailFirstName: 'Jordan',
          composerTechName: 'Adam',
          composerClosing: 'Share how it went:',
          composerServiceDate: '2026-12-18',
        };
      }
      return {};
    });
    function RetryHarness() {
      const wrapUp = useWrapUp({ gate: true, service: { id: 'svc-r', customerId: 'cust-r', serviceType: 'Quarterly Pest Control Service' }, request, base: '/admin/dispatch/svc-r' });
      return <FastCompleteWrapUp wrapUp={wrapUp} />;
    }
    render(<RetryHarness />);
    await waitFor(() => expect(screen.getByText(/Could not load custom review and follow-up options/i)).toBeTruthy());
    expect(screen.queryByText(/send-time preview has not loaded/i)).toBeNull();
    shouldFail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const noteBar = await screen.findByLabelText('Customize review text');
    fireEvent.focus(noteBar);
    fireEvent.change(noteBar, { target: { value: 'Glad we handled those mud daubers for you.' } });
    await waitFor(() => expect(screen.getByLabelText('Review text preview').textContent).toContain('mud daubers'));
  });

  test('AI 5-option rewrite fetches once, cycles options locally, hides Send by Email and Follow-ups 2, and posts SMS follow-up count', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
    let aiCalls = 0;
    const request = vi.fn(async (path) => {
      if (path.includes('/send-time-preview')) {
        return {
          schedulerEnabled: true,
          reviewSequencesEnabled: true,
          visitFollowupComposerEnabled: true,
          reviewComposerEnabled: true,
          aiRewriteEnabled: true,
          composerHasEmail: false,
          composerServiceName: 'Quarterly Pest Control Service',
          pendingFollowups: [],
          composerFirstName: 'Pat',
          composerTechName: 'Adam',
          composerClosing: 'Share how it went:',
          composerServiceDate: '2026-12-18',
        };
      }
      if (path === '/admin/reviews/compose-ai-options') {
        aiCalls += 1;
        return {
          enabled: true,
          skipReason: null,
          options: [
            'Glad we handled those mud daubers around your home.',
            'Appreciate you having us out for those mud daubers.',
            'Good getting those mud dauber spots taken care of.',
          ],
        };
      }
      return {};
    });
    let latestWrapUp;
    function AiHarness() {
      latestWrapUp = useWrapUp({ gate: true, service: { id: 'svc-ai', customerId: 'cust-ai', serviceType: 'Quarterly Pest Control Service' }, request, base: '/admin/dispatch/svc-ai' });
      return <FastCompleteWrapUp wrapUp={latestWrapUp} />;
    }
    render(<AiHarness />);
    // Review AI card waits for a line in the Customize bar (zero AI calls on mount)
    expect(screen.queryByRole('button', { name: 'Write with AI' })).toBeNull();
    expect(aiCalls).toBe(0);
    const noteBar = await screen.findByLabelText('Customize review text');
    fireEvent.focus(noteBar);
    fireEvent.change(noteBar, { target: { value: 'Glad we handled those mud daubers for you.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Write with AI' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Another (1/3)' })).toBeTruthy());
    expect(aiCalls).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Another (1/3)' }));
    expect(screen.getByRole('button', { name: 'Another (2/3)' })).toBeTruthy();
    expect(aiCalls).toBe(1);
    // Email channel toggle and 2-follow-up (old email slot) option are removed (owner 2026-12-21).
    expect(screen.queryByRole('button', { name: 'Email' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Review ask channel' })).toBeNull();
    const followupGroup = screen.getByRole('group', { name: 'Review follow-up count' });
    expect(followupGroup.textContent).not.toContain('2');
    expect(visitComposerProblem({ composerMeta: { enabled: true }, willReview: true, aiSkipReason: 'Customer sounded upset' })).toContain('AI flagged an issue');
    expect(visitComposerProblem({ composerMeta: { enabled: true }, willReview: true, aiBusy: true })).toContain('finish generating');
    fireEvent.click(screen.getByRole('button', { name: '1' }));
    const posted = latestWrapUp.fields({});
    expect(posted).toMatchObject({ reviewFollowupCount: 1 });
    expect(posted).not.toHaveProperty('reviewChannel');
  });

  test('FastCompleteWrapUp.check blocks completion when AI flags a complaint cue', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
    const request = vi.fn(async (path) => {
      if (path.includes('/send-time-preview')) {
        return {
          schedulerEnabled: true,
          reviewSequencesEnabled: true,
          visitFollowupComposerEnabled: true,
          reviewComposerEnabled: true,
          aiRewriteEnabled: true,
          composerHasEmail: true,
          pendingFollowups: [],
          composerFirstName: 'Pat',
          composerTechName: 'Adam',
          composerClosing: 'Share how it went:',
          composerServiceDate: '2026-12-18',
        };
      }
      if (path === '/admin/reviews/compose-ai-options') {
        return { enabled: true, options: [], skipReason: 'Customer sounded upset — skip the review ask.' };
      }
      return {};
    });
    let latestWrapUp;
    function SkipHarness() {
      latestWrapUp = useWrapUp({ gate: true, service: { id: 'svc-skip', customerId: 'cust-skip', serviceType: 'Quarterly Pest Control Service' }, request, base: '/admin/dispatch/svc-skip' });
      return <FastCompleteWrapUp wrapUp={latestWrapUp} />;
    }
    render(<SkipHarness />);
    const textarea = await screen.findByLabelText('Customize review text');
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: 'Customer was angry about billing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Write with AI' }));
    await waitFor(() => expect(screen.getByText(/Customer sounded upset/i)).toBeTruthy());
    const ok = await latestWrapUp.check();
    expect(ok).toBe(false);
    await waitFor(() => expect(screen.getByText(/AI flagged an issue/i)).toBeTruthy());
    const reviewCheckbox = screen.getByLabelText(/Send review request/i);
    fireEvent.click(reviewCheckbox);
    fireEvent.click(reviewCheckbox);
    await waitFor(() => expect(screen.getByRole('button', { name: /Keep review ask anyway/i })).toBeTruthy());
  });

  test('a failed AI rewrite holds the finish until staff accept their own note as the text', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
    const request = vi.fn(async (path) => {
      if (path === '/admin/reviews/compose-ai-options') throw new Error('Could not generate AI options right now.');
      if (path.includes('/send-time-preview')) {
        return {
          schedulerEnabled: true, reviewSequencesEnabled: true, visitFollowupComposerEnabled: true, reviewComposerEnabled: true, aiRewriteEnabled: true,
          composerHasEmail: true, pendingFollowups: [], composerFirstName: 'Pat', composerTechName: 'Adam', composerClosing: 'Share how it went:', composerServiceDate: '2026-12-18',
        };
      }
      return {};
    });
    let latest;
    function FailHarness() {
      latest = useWrapUp({ gate: true, service: { id: 'svc-fail', customerId: 'cust-fail', serviceType: 'Quarterly Pest Control Service' }, request, base: '/admin/dispatch/svc-fail' });
      return <FastCompleteWrapUp wrapUp={latest} />;
    }
    render(<FailHarness />);
    const textarea = await screen.findByLabelText('Customize review text');
    fireEvent.focus(textarea);
    fireEvent.change(textarea, { target: { value: 'mud daubers' } });
    fireEvent.click(screen.getByRole('button', { name: 'Write with AI' }));
    expect(await screen.findByText(/would say your note word for word/)).toBeTruthy();
    expect(await latest.check()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: /Keep review ask anyway/i }));
    await waitFor(async () => expect(await latest.check()).toBe(true));
  });

  test('FastCompleteWrapUp switch-only toggles ignore text label taps to prevent scroll mis-taps', async () => {
    localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'admin-1', role: 'admin' }));
    const request = vi.fn(async () => ({}));
    function ToggleHarness() {
      const wrapUp = useWrapUp({ gate: true, service: { id: 'svc-t', customerId: 'cust-t', serviceType: 'Quarterly Pest Control Service' }, request, base: '/admin/dispatch/svc-t' });
      return <FastCompleteWrapUp wrapUp={wrapUp} />;
    }
    render(<ToggleHarness />);
    const box = screen.getByRole('switch', { name: 'Send review request' });
    expect(box.getAttribute('aria-checked')).toBe('true');
    // Tapping the text label alone must NOT flip the switch
    fireEvent.click(screen.getByText('Send review request'));
    expect(box.getAttribute('aria-checked')).toBe('true');
    // Tapping the switch itself DOES toggle it off
    fireEvent.click(box);
    expect(box.getAttribute('aria-checked')).toBe('false');
  });
});
