// @vitest-environment jsdom
// "Backdated closeout" on the Complete service sheets: offered to an admin for a visit dated before today, checked from
// 7 days late, and then the body is the quiet one (backfill, no text, no card choice, no follow-up texts). Synthetic data only.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, act } from '@testing-library/react';
import FastCompleteWrapUp, { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import { assessmentCompletionBody } from './FastCompleteAssessmentSheet';
import { splitBothBodies } from '../../lib/finish-with-pest';
import { visitDaysPast } from '../../lib/completion-review-timing';
import { addETDays, etDateString } from '../../lib/timezone';

const daysAgo = (days) => etDateString(addETDays(new Date(), -days));
const signIn = (role) => localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'op-1', role }));
const SERVICE = {
  id: 'svc-1', customerId: 'cust-1', customerPhone: '9415550100', serviceType: 'Quarterly Pest Control',
  estimatedPrice: 95, createInvoiceOnComplete: true, billingLane: { canSkipCardCharge: true },
};
const PREVIEW = { schedulerEnabled: true, at: '2026-10-12T14:00:00.000Z', bucket: 'b1', visitFollowupComposerEnabled: true, composerCustomer: { id: 'cust-1' }, composerServiceId: 'svc-1' };

beforeEach(() => { localStorage.clear(); signIn('admin'); });
afterEach(() => { cleanup(); localStorage.clear(); });

let wrapUp;
function Sheet({ service, request, undoSend }) {
  wrapUp = useWrapUp({ gate: true, submission: { hasPendingBody: () => false }, service, request, base: '/admin/dispatch/svc-1', applicationsRecorded: false });
  return <><FastCompleteWrapUp wrapUp={wrapUp} /><WrapUpFooterStrip wrapUp={wrapUp} undoSend={undoSend} /></>;
}
async function open({ days, preview = PREVIEW, service = {}, undoSend } = {}) {
  const answers = { preview };
  const request = vi.fn(async (path) => (path.startsWith('/admin/reviews/send-time-preview') ? answers.preview : {}));
  render(<Sheet service={{ ...SERVICE, routedScheduledDate: daysAgo(days), ...service }} request={request} undoSend={undoSend} />);
  await act(async () => {});
  return answers;
}
const box = () => screen.queryByRole('checkbox', { name: /^Backdated closeout/ });

describe('who sees the box', () => {
  test.each([[0, 'admin', false], [1, 'admin', true], [10, 'technician', false]])('%i days late as %s: %s', async (days, role, shown) => {
    signIn(role);
    await open({ days });
    expect(Boolean(box())).toBe(shown);
    if (!shown) expect(wrapUp.fields()).not.toHaveProperty('backfill');
  });

  test.each([[1, false], [6, false], [7, true]])('%i days late starts checked: %s', async (days, checked) => {
    await open({ days });
    expect(box().checked).toBe(checked);
  });
});

test('checked: the quiet body, and nothing on the screen that offers a text or a charge', async () => {
  await open({ days: 10, undoSend: { enabled: true } });
  expect(screen.getByText('Backdated closeout – 10 days late')).toHaveTextContent('Saved to the visit day. No messages, no charge.');
  const body = wrapUp.fields();
  expect(body).toMatchObject({ backfill: true, sendCompletionSms: false, requestReview: false });
  // A blank time is unknown: the running clock spans the missed days.
  for (const key of ['timeOnSite', 'skipCardCharge', 'visitFollowups']) expect(body).not.toHaveProperty(key);
  for (const name of [/Don't charge saved card/, 'Include payment link', /review request/i]) expect(screen.queryByRole('checkbox', { name })).toBeNull();
  expect(screen.queryByPlaceholderText('Follow-up text')).toBeNull();
  expect(screen.getByText('+ Follow-up visit')).toBeVisible();
  expect(screen.getByText('Nothing will be sent. Bill stays open. You have 60 seconds to undo.')).toBeVisible();
  fireEvent.change(screen.getByLabelText('Time on site (minutes)'), { target: { value: '35' } });
  expect(wrapUp.fields().timeOnSite).toBe(35);
});

test('a card choice and a follow-up text made before the box is checked are not sent', async () => {
  await open({ days: 2 });
  fireEvent.click(screen.getByRole('checkbox', { name: /Don't charge saved card/ }));
  act(() => { wrapUp.view.composer.setFirstFollowup('Checking in on the ants.'); });
  expect(wrapUp.fields()).toMatchObject({ sendCompletionSms: true, skipCardCharge: 'check', visitFollowups: [{ text: 'Checking in on the ants.' }] });
  fireEvent.click(box());
  expect(wrapUp.fields()).toMatchObject({ backfill: true, sendCompletionSms: false });
  for (const key of ['skipCardCharge', 'visitFollowups']) expect(wrapUp.fields()).not.toHaveProperty(key);
  expect(await act(() => wrapUp.check())).toBe(true);
});

test('unchecked: the closeout it always was', async () => {
  await open({ days: 10 });
  fireEvent.click(box());
  expect(wrapUp.fields()).toMatchObject({ sendCompletionSms: true, requestReview: true, includePayLink: true });
  expect(wrapUp.fields()).not.toHaveProperty('backfill');
});

describe('a review request the server keeps', () => {
  test('goes, and the screen says so; one it no longer keeps stops the submit once', async () => {
    const answers = await open({ days: 7, preview: { ...PREVIEW, lateCloseAskKept: true } });
    expect(wrapUp.fields()).toMatchObject({ backfill: true, sendCompletionSms: false, requestReview: true });
    expect(screen.getByText('Only a review request may go. Bill stays open.')).toBeVisible();
    answers.preview = { ...PREVIEW, lateCloseAskKept: false };
    expect(await act(() => wrapUp.check())).toBe(false);
    expect(wrapUp.fields().requestReview).toBe(false);
    expect(await act(() => wrapUp.check())).toBe(true);
  });

  test('can be turned off and on again', async () => {
    await open({ days: 7, preview: { ...PREVIEW, lateCloseAskKept: true } });
    const ask = () => screen.getByRole('checkbox', { name: /^(?!Backdated).*review request/i });
    fireEvent.click(ask());
    await act(async () => {});
    expect(wrapUp.fields().requestReview).toBe(false);
    expect(screen.getByText(/^Nothing will be sent\./)).toBeVisible();
    fireEvent.click(ask());
    await act(async () => {});
    expect(wrapUp.fields().requestReview).toBe(true);
  });

  test('a check that fails at submit stops once, then sends without it', async () => {
    const answers = await open({ days: 7, preview: { ...PREVIEW, lateCloseAskKept: true } });
    answers.preview = null;
    expect(await act(() => wrapUp.check())).toBe(false);
    expect(await act(() => wrapUp.check())).toBe(true);
    expect(wrapUp.fields().requestReview).toBe(false);
  });
});

test.each([[true, true], [false, false]])('an undone send with backfill %s opens as it was', async (backfill, checked) => {
  await open({ days: 10, service: { restoredFromUndo: { autoGenerateReport: true, requestReview: !backfill, ...(backfill ? { backfill } : {}) } } });
  expect(box().checked).toBe(checked);
  expect(wrapUp.fields().requestReview).toBe(!backfill);
});

test('a late review request turned off, then undone, stays off', async () => {
  await open({ days: 7, preview: { ...PREVIEW, lateCloseAskKept: true }, service: { restoredFromUndo: { backfill: true, requestReview: false, autoGenerateReport: true } } });
  expect(box().checked).toBe(true);
  expect(wrapUp.fields().requestReview).toBe(false);
  fireEvent.click(box());
  await act(async () => {});
  expect(wrapUp.fields().requestReview).toBe(false);
});

test('the bait station visit finished with the pest visit is backdated too', () => {
  const { own, baits } = splitBothBodies({
    backfill: true, sendCompletionSms: false, technicianNotes: 'Checked.', products: [],
    alsoFinish: { hostId: 'svc-1', visits: [{ baitIds: [], fields: {} }] },
  });
  expect([own.backfill, baits[0].backfill, baits[0].sendCompletionSms]).toEqual([true, true, false]);
});

test('an assessment carries it only when backdated', () => {
  expect(assessmentCompletionBody({ note: 'Walked it.', backdated: true }).backfill).toBe(true);
  expect(assessmentCompletionBody({ note: 'Walked it.' })).not.toHaveProperty('backfill');
});

test('days late are ET calendar days; today, later or unreadable is 0', () => {
  expect(['2026-12-21', '2026-12-28T05:00:00.000Z', '2026-12-30', null].map((day) => visitDaysPast(day, '2026-12-28'))).toEqual([7, 0, 0, 0]);
});
