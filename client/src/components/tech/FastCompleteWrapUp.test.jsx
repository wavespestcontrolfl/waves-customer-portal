// @vitest-environment jsdom
// The Fast Complete Wrap-up section: its defaults, the full form's
// show / hide / disable rules for each row, the body fragment it yields and the submit-time
// guards on the review send-time preview. Synthetic data only; every request is a stub.
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { setDictationPending } from '../../hooks/dictationPending';
import { UiSurface } from '../ui';
import FastCompleteWrapUp, { Visit1TrappingExclusionPrompt, useWrapUp } from './FastCompleteWrapUp';

const FOUR_FLAGS = { sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' };
const SERVICE = { id: 'svc-1', customerId: 'cust-1', serviceType: 'Lawn Care' };
const INVOICING = { ...SERVICE, estimatedPrice: 90, createInvoiceOnComplete: true };
const PREVIEW = { schedulerEnabled: true, at: '2026-10-12T14:00:00.000Z', bucket: 'b1', reviewSequencesEnabled: true, cadenceTickMinutesOfHour: [14, 44], bundlesImmediateAsk: false };

let wrapUp;
function Harness({ service = SERVICE, request, enabled = true, ...options }) {
  wrapUp = useWrapUp({ gate: enabled, service, request, base: '/admin/dispatch/svc-1', ...options });
  return <FastCompleteWrapUp wrapUp={wrapUp} />;
}

// A stub of the three reads the section makes. `previews` answers each preview read in turn (the last repeats).
function makeRequest({ seeds = { exteriorMinutes: 0, interiorMinutes: 0 }, nextVisit = null, previews = [PREVIEW] } = {}) {
  const queue = [...previews];
  const request = vi.fn(async (path) => {
    if (path.includes('/reentry-defaults')) return seeds;
    if (path.startsWith('/admin/schedule/next-visit')) return { nextVisit };
    if (path.startsWith('/admin/reviews/send-time-preview')) {
      const answer = queue.length > 1 ? queue.shift() : queue[0];
      if (answer instanceof Error) throw answer;
      return answer;
    }
    return {};
  });
  return request;
}

const setRole = (role) => localStorage.setItem('waves_admin_user', JSON.stringify({ id: 'op-1', role }));
const show = async (props = {}) => {
  const request = props.request || makeRequest();
  render(<Harness {...props} request={request} />);
  // The review row is drawn once the section is on; the preview answers after.
  await screen.findByRole('checkbox', { name: 'Send review request' });
  await waitFor(() => expect(request.mock.calls.some(([path]) => path.startsWith('/admin/reviews/send-time-preview'))).toBe(true));
  return request;
};
const pickTiming = (value) => fireEvent.change(screen.getByLabelText('Review request timing'), { target: { value } });

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); localStorage.clear(); });

describe('defaults', () => {
  test('text and review on, automatic timing, and untouched it yields exactly the four flags', async () => {
    await show();
    expect(screen.getByRole('heading', { name: 'Wrap-up' })).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: 'Send completion text' })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'Send review request' }).checked).toBe(true);
    expect(screen.getByLabelText('Review request timing').value).toBe('auto');
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('disabled, it draws nothing, reads nothing and still yields the four flags', () => {
    const request = makeRequest();
    render(<Harness enabled={false} request={request} />);
    expect(screen.queryByRole('heading', { name: 'Wrap-up' })).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(wrapUp.fields(FOUR_FLAGS)).toEqual(FOUR_FLAGS);
  });
});

describe('adjust time on site', () => {
  test('is for an admin only: a technician sees no row and posts no timeOnSite', async () => {
    setRole('technician');
    await show();
    expect(screen.queryByLabelText('Adjust time on site (minutes)')).toBeNull();
    expect(wrapUp.fields()).not.toHaveProperty('timeOnSite');
  });

  test('an admin sees it; blank sends nothing and a number posts as the full form does', async () => {
    setRole('admin');
    await show();
    const input = screen.getByLabelText('Adjust time on site (minutes)');
    expect(input.placeholder).toBe('Use timer');
    expect(wrapUp.fields()).not.toHaveProperty('timeOnSite');
    fireEvent.change(input, { target: { value: '45' } });
    expect(wrapUp.fields().timeOnSite).toBe(45);
    fireEvent.change(input, { target: { value: '' } });
    expect(wrapUp.fields()).not.toHaveProperty('timeOnSite');
  });

  test('opened from "Finish Dana P.?", the truck\'s minutes are filled in for an admin and can be cleared', async () => {
    setRole('admin');
    await show({ service: { ...SERVICE, onSiteMinutes: '34' } });
    const input = screen.getByLabelText('Adjust time on site (minutes)');
    expect(input.value).toBe('34');
    expect(wrapUp.fields().timeOnSite).toBe(34);
    fireEvent.change(input, { target: { value: '' } });
    expect(wrapUp.fields()).not.toHaveProperty('timeOnSite');
  });

  test('a technician opened the same way still posts no timeOnSite', async () => {
    setRole('technician');
    await show({ service: { ...SERVICE, onSiteMinutes: '34' } });
    expect(wrapUp.fields()).not.toHaveProperty('timeOnSite');
  });

  test('a value outside 1 to 720 stops the submit and says so; the number never ships', async () => {
    setRole('admin');
    await show();
    fireEvent.change(screen.getByLabelText('Adjust time on site (minutes)'), { target: { value: '800' } });
    expect(wrapUp.fields()).not.toHaveProperty('timeOnSite');
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(false);
    expect((await screen.findByRole('alert')).textContent).toBe('Adjusted time on site must be 1–720 minutes.');
  });
});

test('words still on their way from a mic stop the submit until they land', async () => {
  await show();
  const check = async () => { let ok; await act(async () => { ok = await wrapUp.check(); }); return ok; };
  setDictationPending('bar', true);
  expect(await check()).toBe(false);
  expect(screen.getByRole('alert').textContent).toBe('Finish dictating before you complete.');
  setDictationPending('bar', false);
  expect(await check()).toBe(true);
});

describe('re-entry countdown', () => {
  test('shows only the sides the server seeds, and posts a side only once it moves off its seed', async () => {
    await show({ request: makeRequest({ seeds: { exteriorMinutes: 30, interiorMinutes: 0 } }) });
    await screen.findByText('Re-entry countdown');
    expect(screen.getByText('30 min')).toBeTruthy();
    expect(screen.queryByText('Interior re-entry')).toBeNull();
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
    fireEvent.click(screen.getByRole('button', { name: 'Increase Exterior (dry-down) by 5 minutes' }));
    expect(screen.getByText('35 min')).toBeTruthy();
    expect(wrapUp.fields().reentryExteriorMinutes).toBe(35);
    expect(wrapUp.fields()).not.toHaveProperty('reentryInteriorMinutes');
    fireEvent.click(screen.getByRole('button', { name: 'Decrease Exterior (dry-down) by 5 minutes' }));
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('the interior side steps by 15 and no seeds (or a failed read) hides both', async () => {
    await show({ request: makeRequest({ seeds: { exteriorMinutes: 0, interiorMinutes: 120 } }) });
    await screen.findByText('2 hr');
    fireEvent.click(screen.getByRole('button', { name: 'Decrease Interior re-entry by 15 minutes' }));
    expect(wrapUp.fields().reentryInteriorMinutes).toBe(105);
    cleanup();
    const failing = vi.fn(async (path) => { if (path.includes('/reentry-defaults')) throw new Error('down'); return path.startsWith('/admin/reviews') ? PREVIEW : {}; });
    await show({ request: failing });
    expect(screen.queryByText('Re-entry countdown')).toBeNull();
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });
});

describe('completion text and payment link', () => {
  test('the payment link row needs a visit that invoices', async () => {
    await show();
    expect(screen.queryByRole('checkbox', { name: /Include payment link/ })).toBeNull();
    cleanup();
    await show({ service: INVOICING });
    const link = screen.getByRole('checkbox', { name: 'Include payment link' });
    expect(link.checked).toBe(true);
    fireEvent.click(link);
    expect(wrapUp.fields().includePayLink).toBe(false);
    expect(wrapUp.fields().sendCompletionSms).toBe(true);
  });

  test('a third-party payer shows its banner and no payment link row', async () => {
    await show({ service: { ...INVOICING, billedToPayer: { name: 'Fixture Property Group' } } });
    expect(screen.getByText(/Billed to Fixture Property Group/)).toBeTruthy();
    expect(screen.queryByRole('checkbox', { name: /Include payment link/ })).toBeNull();
    expect(wrapUp.fields().includePayLink).toBe(true);
  });

  test('a visit already paid, or an unpriced re-service, does not invoice, so no payment link row', async () => {
    await show({ service: { ...INVOICING, invoiceStatus: 'paid' } });
    expect(screen.queryByRole('checkbox', { name: /Include payment link/ })).toBeNull();
    cleanup();
    await show({ service: { ...SERVICE, createInvoiceOnComplete: true, serviceType: 'Lawn Re-service' } });
    expect(screen.queryByRole('checkbox', { name: /Include payment link/ })).toBeNull();
  });
});

describe('review request', () => {
  test('unticked it posts requestReview false and hides the timing', async () => {
    await show();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Send review request' }));
    expect(wrapUp.fields().requestReview).toBe(false);
    expect(screen.queryByLabelText('Review request timing')).toBeNull();
  });

  test('suppressed (a customer concern) it reads "Review request suppressed", is disabled and posts false', async () => {
    const request = makeRequest();
    render(<Harness request={request} customerConcern />);
    const box = await screen.findByRole('checkbox', { name: 'Review request suppressed' });
    expect(box.disabled).toBe(true);
    expect(box.checked).toBe(false);
    expect(screen.queryByLabelText('Review request timing')).toBeNull();
    expect(wrapUp.fields().requestReview).toBe(false);
    // No review, so the send-time preview is never read.
    expect(request.mock.calls.some(([path]) => path.startsWith('/admin/reviews'))).toBe(false);
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(true);
  });

  test('the timing choices are the full form\'s', async () => {
    await show();
    expect([...screen.getByLabelText('Review request timing').options].map((o) => o.value)).toEqual(['auto', 'customer_requested', 'tomorrow_8', 'custom']);
  });

  test('"customer asked for the link" and "tomorrow 8 AM" post their timing and an explicit delay', async () => {
    await show();
    pickTiming('customer_requested');
    expect(wrapUp.fields()).toMatchObject({ reviewTiming: 'customer_requested', reviewDelayMinutes: 0, reviewScheduledFor: null });
    pickTiming('tomorrow_8');
    expect(wrapUp.fields()).toMatchObject({ reviewTiming: 'tomorrow_8', reviewDelayMinutes: 0 });
    expect(wrapUp.fields().reviewScheduledFor).toMatch(/^\d{4}-\d{2}-\d{2}T08:00$/);
  });

  test('automatic timing says nothing while it works, and says so when review texts are paused', async () => {
    await show();
    expect(screen.queryByText(/Review text goes out separately/)).toBeNull();
    cleanup();
    await show({ request: makeRequest({ previews: [{ ...PREVIEW, schedulerEnabled: false }] }) });
    await screen.findByText(/Automated review texts are paused/);
  });
});

describe('first review ask', () => {
  const FIRST = { ...PREVIEW, firstReviewAsk: true };
  const showFirst = async (preview = FIRST) => {
    const request = makeRequest({ previews: [preview] });
    render(<Harness request={request} />);
    return request;
  };

  test('a customer never asked sees "First review ask", on, and untouched it posts the same four flags', async () => {
    const request = await showFirst();
    const box = await screen.findByRole('checkbox', { name: 'First review ask' });
    expect(box.checked).toBe(true);
    expect(request.mock.calls.some(([path]) => path.includes('serviceId=svc-1'))).toBe(true);
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('turning it off asks to confirm the one reason; cancelling keeps it on', async () => {
    await showFirst();
    const box = await screen.findByRole('checkbox', { name: 'First review ask' });
    const nativeConfirm = vi.spyOn(window, 'confirm');
    fireEvent.click(box);
    expect(await screen.findByText(/Complaint on site/)).toBeTruthy();
    expect(nativeConfirm).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(screen.getByRole('checkbox', { name: 'First review ask' }).checked).toBe(true);
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('confirming turns it off and posts the reason; turning it back on drops the reason', async () => {
    await showFirst();
    const box = await screen.findByRole('checkbox', { name: 'First review ask' });
    fireEvent.click(box);
    await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'OK' })); });
    expect(screen.getByRole('checkbox', { name: 'First review ask' }).checked).toBe(false);
    expect(wrapUp.fields()).toMatchObject({ requestReview: false, reviewOptOutReason: 'complaint_on_site' });
    expect(screen.queryByLabelText('Review request timing')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: 'First review ask' }));
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('a verdict that lands after the box was turned off turns it back on, with no reason', async () => {
    let answer;
    const pending = new Promise((resolve) => { answer = resolve; });
    const request = vi.fn(async (path) => {
      if (path.startsWith('/admin/reviews/send-time-preview')) return pending;
      if (path.includes('/reentry-defaults')) return { exteriorMinutes: 0, interiorMinutes: 0 };
      return {};
    });
    render(<Harness request={request} />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Send review request' }));
    expect(wrapUp.fields().requestReview).toBe(false);
    await act(async () => { answer(FIRST); await pending; });
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'First review ask' }).checked).toBe(true));
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('a failed first read, then the box turned off: one read while off finds the first ask and turns it back on', async () => {
    const request = makeRequest({ previews: [new Error('offline'), FIRST] });
    render(<Harness request={request} />);
    const box = await screen.findByRole('checkbox', { name: 'Send review request' });
    await waitFor(() => expect(request.mock.calls.filter(([path]) => path.startsWith('/admin/reviews/send-time-preview'))).toHaveLength(1));
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'First review ask' }).checked).toBe(true));
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('a customer asked before (firstReviewAsk false) keeps today\'s box: no confirm, no reason', async () => {
    await showFirst({ ...PREVIEW, firstReviewAsk: false });
    const box = await screen.findByRole('checkbox', { name: 'Send review request' });
    const confirm = vi.spyOn(window, 'confirm');
    fireEvent.click(box);
    expect(confirm).not.toHaveBeenCalled();
    expect(wrapUp.fields().requestReview).toBe(false);
    expect(wrapUp.fields()).not.toHaveProperty('reviewOptOutReason');
  });

  test('a customer concern still suppresses the box (its own reason) and the label stays "suppressed"', async () => {
    await showFirst();
    await screen.findByRole('checkbox', { name: 'First review ask' });
    cleanup();
    render(<Harness request={makeRequest({ previews: [FIRST] })} customerConcern />);
    expect(await screen.findByRole('checkbox', { name: 'Review request suppressed' })).toBeTruthy();
    expect(wrapUp.fields().requestReview).toBe(false);
    expect(wrapUp.fields()).not.toHaveProperty('reviewOptOutReason');
  });
});

describe('a customer already marked as reviewed and the second off reason (GATE_REVIEW_ALREADY_REVIEWED)', () => {
  const BOTH = ['complaint_on_site', 'already_left_review'];

  test('a marked customer sees "Already left a Google review" with the date, off and greyed; it posts no ask and the poll stops', async () => {
    const request = makeRequest({ previews: [{ ...PREVIEW, firstReviewAsk: false, alreadyReviewed: { reviewedOn: '2025-10-28' }, firstAskReasons: BOTH }] });
    render(<Harness request={request} />);
    const box = await screen.findByRole('checkbox', { name: 'Already left a Google review (Oct 28, 2025)' });
    expect(box.disabled).toBe(true);
    expect(box.checked).toBe(false);
    expect(screen.queryByLabelText('Review request timing')).toBeNull();
    expect(wrapUp.fields().requestReview).toBe(false);
    expect(wrapUp.fields()).not.toHaveProperty('reviewOptOutReason');
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(true);
  });

  test('a first ask turned off asks "already reviewed" first; OK posts that reason', async () => {
    render(<Harness request={makeRequest({ previews: [{ ...PREVIEW, firstReviewAsk: true, alreadyReviewed: null, firstAskReasons: BOTH }] })} />);
    const box = await screen.findByRole('checkbox', { name: 'First review ask' });
    fireEvent.click(box);
    expect(await screen.findByText(/already leave a Google review/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'OK' })); });
    expect(wrapUp.fields()).toMatchObject({ requestReview: false, reviewOptOutReason: 'already_left_review' });
  });

  test('Cancel on "already reviewed", then OK on the complaint, posts the complaint', async () => {
    render(<Harness request={makeRequest({ previews: [{ ...PREVIEW, firstReviewAsk: true, alreadyReviewed: null, firstAskReasons: BOTH }] })} />);
    const box = await screen.findByRole('checkbox', { name: 'First review ask' });
    fireEvent.click(box);
    expect(await screen.findByText(/already leave a Google review/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })); });
    expect(await screen.findByText(/complaint on site/i)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'OK' })); });
    expect(wrapUp.fields()).toMatchObject({ requestReview: false, reviewOptOutReason: 'complaint_on_site' });
  });

  test('gate off (no keys): today\'s box and today\'s one question', async () => {
    render(<Harness request={makeRequest({ previews: [{ ...PREVIEW, firstReviewAsk: true }] })} />);
    const box = await screen.findByRole('checkbox', { name: 'First review ask' });
    fireEvent.click(box);
    expect(await screen.findByText(/The only reason to skip it is: Complaint on site/)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'OK' })); });
    expect(wrapUp.fields()).toMatchObject({ requestReview: false, reviewOptOutReason: 'complaint_on_site' });
  });
});

describe('custom review time', () => {
  const future = () => {
    const d = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T10:00`;
  };

  test('shows a date-time box with the full form\'s 30-day ceiling and posts the chosen time', async () => {
    await show();
    pickTiming('custom');
    const box = screen.getByLabelText('Custom review time');
    expect(box.max).toMatch(/^\d{4}-\d{2}-\d{2}T23:59$/);
    fireEvent.change(box, { target: { value: future() } });
    expect(wrapUp.fields()).toMatchObject({ reviewTiming: 'custom', reviewDelayMinutes: 0, reviewScheduledFor: future() });
  });

  test('an empty or past time stops the submit with the full form\'s words', async () => {
    await show();
    pickTiming('custom');
    // It starts at tomorrow 8 AM; a cleared box still stops the submit.
    expect(screen.getByLabelText('Custom review time').value).toMatch(/T08:00$/);
    fireEvent.change(screen.getByLabelText('Custom review time'), { target: { value: '' } });
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(false);
    expect((await screen.findByRole('alert')).textContent).toBe('Choose a review request time.');
    fireEvent.change(screen.getByLabelText('Custom review time'), { target: { value: '2020-01-01T10:00' } });
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(false);
    expect((await screen.findByRole('alert')).textContent).toBe('Choose a future review request time.');
    fireEvent.change(screen.getByLabelText('Custom review time'), { target: { value: future() } });
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(true);
  });
});

describe('the submit-time check of the send-time preview', () => {
  test('Automatic reads the preview again; the same bucket goes on', async () => {
    const request = await show({ request: makeRequest({ previews: [PREVIEW, { ...PREVIEW, at: '2026-10-12T15:00:00.000Z' }] }) });
    const reads = () => request.mock.calls.filter(([path]) => path.startsWith('/admin/reviews/send-time-preview')).length;
    const before = reads();
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(true);
    expect(reads()).toBe(before + 1);
  });

  test('a changed bucket stops once and asks for a second look', async () => {
    await show({ request: makeRequest({ previews: [PREVIEW, { ...PREVIEW, bucket: 'b2' }] }) });
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(false);
    expect((await screen.findByRole('alert')).textContent).toMatch(/The automatic review time changed to .* Submit again to confirm\./);
  });

  test('a failed re-check stops once, then the next submit goes on', async () => {
    await show({ request: makeRequest({ previews: [PREVIEW, new Error('down')] }) });
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(false);
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be re-checked/);
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(true);
  });

  test('an unknown scheduler state is read again for every timing; a known one is not for a fixed timing', async () => {
    const request = await show({ request: makeRequest({ previews: [PREVIEW] }) });
    pickTiming('customer_requested');
    const reads = () => request.mock.calls.filter(([path]) => path.startsWith('/admin/reviews/send-time-preview')).length;
    const before = reads();
    let ok;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(true);
    expect(reads()).toBe(before);
    cleanup();
    const unknown = await show({ request: makeRequest({ previews: [null] }) });
    pickTiming('customer_requested');
    const unknownBefore = unknown.mock.calls.filter(([path]) => path.startsWith('/admin/reviews/send-time-preview')).length;
    await act(async () => { ok = await wrapUp.check(); });
    expect(ok).toBe(false);
    expect(unknown.mock.calls.filter(([path]) => path.startsWith('/admin/reviews/send-time-preview')).length).toBe(unknownBefore + 1);
  });
});

describe('next scheduled visit', () => {
  const NEXT = { id: 'svc-2', date: '2026-11-05', serviceType: 'Lawn Care' };

  test('shows the next visit with a closed "Needs adjustment?" button; untouched it posts nothing for it', async () => {
    await show({ request: makeRequest({ nextVisit: NEXT }) });
    await screen.findByText('Next scheduled visit');
    expect(screen.getByText('Thu, Nov 5')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Needs adjustment?' })).toBeTruthy();
    expect(screen.queryByLabelText('Next visit adjustment note')).toBeNull();
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('the button opens a 300-character note box; a typed note posts beside the id of the visit shown', async () => {
    await show({ request: makeRequest({ nextVisit: NEXT }) });
    fireEvent.click(await screen.findByRole('button', { name: 'Needs adjustment?' }));
    const box = screen.getByLabelText('Next visit adjustment note');
    expect(box.maxLength).toBe(300);
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
    fireEvent.change(box, { target: { value: '  Gate code changed ' } });
    expect(wrapUp.fields()).toEqual({ ...FOUR_FLAGS, nextVisitAdjustmentNote: 'Gate code changed', nextVisitId: 'svc-2' });
    fireEvent.change(box, { target: { value: '   ' } });
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('with no next visit there is no card', async () => {
    await show();
    expect(screen.queryByText('Next scheduled visit')).toBeNull();
  });
});

describe('fieldSpotFlag Undo restore & Wrap-up boundary', () => {
  test('omits buried Spot & flag block inside Wrap-up and omits fieldSpotFlag from fields() when untouched', async () => {
    setRole('admin');
    await show({ spotFlagEnabled: true });
    expect(screen.queryByRole('button', { name: 'Spot & flag for office' })).toBeNull();
    expect(wrapUp.fields()).toEqual(FOUR_FLAGS);
  });

  test('restores fieldSpotFlag (including photoId, observationKey, grassType, note) after 60s Undo', async () => {
    setRole('admin');
    const photoId = '11111111-2222-4333-8444-555555555555';
    await show({
      spotFlagEnabled: true,
      service: {
        ...SERVICE,
        restoredFromUndo: {
          autoGenerateReport: true,
          fieldSpotFlag: {
            serviceKey: 'lawn_care',
            observationKey: 'thin_brown_turf',
            grassType: 'st_augustine',
            photoId,
            note: 'Thin area by mailbox',
          },
        },
      },
    });
    expect(wrapUp.fields()).toEqual({
      ...FOUR_FLAGS,
      fieldSpotFlag: {
        serviceKey: 'lawn_care',
        observationKey: 'thin_brown_turf',
        grassType: 'st_augustine',
        photoId,
        note: 'Thin area by mailbox',
      },
    });
  });
});

describe('Visit-1 rodent trapping same-day exclusion prompt', () => {
  const TRAPPING_SVC = {
    id: 'svc-trap-1',
    customerId: 'cust-9',
    customerName: 'Jane Doe',
    address: '101 Main St',
    serviceKey: 'rodent_trapping',
    serviceType: 'Rodent Trapping Service',
  };

  test('renders non-blocking Quote Exclusion link for admins on Visit-1 trapping without price text', async () => {
    setRole('admin');
    await show({ service: TRAPPING_SVC });
    expect(screen.getByRole('region', { name: 'Same-day exclusion prompt' })).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Quote' });
    expect(link.getAttribute('href')).toBe('/admin/pipeline?tab=new&serviceInterest=rodent_exclusion&customerId=cust-9');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    // It does something, so it is the shared yellow button, not the retired white one.
    expect(link.className).toContain('ui-btn-primary');
    expect(link.className).not.toContain('ui-btn-secondary');
    expect(link.getAttribute('href')).not.toContain('Jane');
    expect(link.getAttribute('href')).not.toContain('Main');
    expect(document.body.textContent).not.toMatch(/\$/);
  });

  test('shows field reminder without admin link for non-admin techs', async () => {
    setRole('technician');
    await show({ service: TRAPPING_SVC });
    expect(screen.getByRole('region', { name: 'Same-day exclusion prompt' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Quote' })).toBeNull();
    expect(document.body.textContent).not.toMatch(/\$/);
  });

  test('hides same-day exclusion prompt for follow-up trap checks or combined trapping+exclusion jobs', async () => {
    setRole('admin');
    await show({ service: { ...TRAPPING_SVC, serviceKey: 'rodent_trap_check_additional', serviceType: 'Rodent Trap Check - Additional' } });
    expect(screen.queryByRole('region', { name: 'Same-day exclusion prompt' })).toBeNull();
  });

  test('Visit1TrappingExclusionPrompt renders standalone on full completion forms for completionProfile rodent_trapping and hides included follow-ups', () => {
    setRole('admin');
    const { rerender } = render(
      <Visit1TrappingExclusionPrompt
        service={{
          id: 'svc-full-1',
          customerId: 'cust-77',
          serviceType: 'Rodent Trapping Service',
          completionProfile: { findingsType: 'rodent_trapping', serviceKey: 'rodent_trapping' },
        }}
      />,
    );
    expect(screen.getByRole('region', { name: 'Same-day exclusion prompt' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Quote' }).getAttribute('href')).toBe(
      '/admin/pipeline?tab=new&serviceInterest=rodent_exclusion&customerId=cust-77',
    );

    rerender(
      <Visit1TrappingExclusionPrompt
        service={{
          id: 'svc-full-2',
          customerId: 'cust-77',
          serviceType: 'Rodent Trapping Service',
          followup_source_service_id: 'svc-full-1',
          completionProfile: { findingsType: 'rodent_trapping', serviceKey: 'rodent_trapping' },
        }}
      />,
    );
    expect(screen.queryByRole('region', { name: 'Same-day exclusion prompt' })).toBeNull();
  });

  test('the Quote link takes the 48px field size on a Complete service sheet', () => {
    setRole('admin');
    render(
      <UiSurface density="touch">
        <Visit1TrappingExclusionPrompt service={{ id: 'svc-full-1', customerId: 'cust-77', serviceType: 'Rodent Trapping Service', completionProfile: { findingsType: 'rodent_trapping', serviceKey: 'rodent_trapping' } }} />
      </UiSurface>,
    );
    const link = screen.getByRole('link', { name: 'Quote' });
    expect(link.className).toContain('ui-action');
    expect(link.className).toContain('ui-control-touch');
  });
});

// jsdom lays nothing out, so these read the stylesheet. Measured in the browser 2026-12-28: the lawn, termite and
// tree and shrub sheets held the wrap-up's Remove at 44px, and the bar's 40px mic had a 40px press area.
describe('48px on every Complete service sheet', () => {
  // vitest runs from client/ (the CI job and the repo's own scripts).
  const css = readFileSync(path.resolve(process.cwd(), 'src/styles/tech-workflow.css'), 'utf8');
  const body = (selector) => css.split('\n').find((line) => line.startsWith(`${selector} {`)) || '';

  test('the lawn sheet class does not pull a wrap-up button under the wrap-up\'s own 48px', () => {
    expect(body('.tech-wrapup .ui-action.tech-visit-action')).toContain('min-height: 48px');
    expect(body('.tech-lawn-sheet .ui-action.tech-visit-action:where(:not(.tech-visit-close))')).toContain('min-height: 48px');
    expect(body('.tech-lawn-sheet .ui-action.tech-visit-action.tech-protocol-addon-add')).toContain('min-height: 48px');
  });

  test('the 40px tools of a bar or note box have a 48px press area, and two of them do not overlap', () => {
    expect(body('.tech-tap-tools button.ui-mic')).toContain('position: relative');
    expect(body('.tech-tap-tools button.ui-mic::after')).toContain('inset: -5px');
    expect(body('.tech-visit-note-row--inside .tech-visit-note-mic')).toContain('gap: 8px');
  });

  test('the add-on note box and the option bar\'s arrows are 48px', () => {
    // The touch floor for a text box is !important and reads --ui-control-height, so the box has to name it.
    expect(body('.tech-addon-input')).toContain('--ui-control-height: 48px; min-height: 48px');
    // The arrows' rule is written over several lines: read them from its selector to its closing brace.
    const lines = css.split('\n');
    const arrow = [];
    for (let i = lines.findIndex((line) => line.startsWith('.tech-estimate-arrow {')); i > -1 && i < lines.length && lines[i] !== '}'; i += 1) arrow.push(lines[i].trim());
    expect(arrow).toContain('width: 48px;');
    expect(arrow).toContain('height: 48px;');
    expect(arrow.join(' ')).not.toContain('44px');
  });
});
