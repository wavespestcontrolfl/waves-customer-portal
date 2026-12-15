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

  test('Anita K.: custom review middle line shows 1-part GSM-7 preview and wait-day schedule', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-07T15:00:00Z'));
    render(<ComposerHarness meta={ANITA_META} willReview />);
    const noteBox = screen.getByPlaceholderText(/Swept the spider webs/i);
    fireEvent.change(noteBox, { target: { value: 'Swept the spider webs around your lanai' } });
    expect(screen.getByLabelText('Review text preview').textContent)
      .toContain("Hi Anita, it's Adam from Waves. Swept the spider webs around your lanai. Mind dropping a quick review?");
    expect(screen.getByText(/1 part \(\$0 extra\)/i)).toBeTruthy();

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

  test('Charles B. (already reviewed): hides review card, still allows no-link follow-up up to cap of 2', () => {
    render(<ComposerHarness meta={CHARLES_META} willReview={false} />);
    expect(screen.queryByLabelText('Custom review text')).toBeNull();
    expect(screen.getByText(/1\/2 queued/i)).toBeTruthy();
    expect(screen.getByText(/Checking on the patio/i)).toBeTruthy();

    const addBtn = screen.getByRole('button', { name: /\+ Add follow-up text/i });
    expect(addBtn.disabled).toBe(false);
    fireEvent.click(addBtn);
    expect(screen.getByText(/2\/2 queued/i)).toBeTruthy();
    expect(addBtn.disabled).toBe(true);

    const msgBox = screen.getByLabelText('Follow-up 1 message');
    fireEvent.change(msgBox, { target: { value: 'How are the mosquitoes around your patio looking?' } });
    expect(screen.getByLabelText('Follow-up 1 preview').textContent)
      .toBe("Hi Charles, it's Adam from Waves. How are the mosquitoes around your patio looking?");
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
});
