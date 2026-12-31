// @vitest-environment jsdom
// A photo of the check on the Check payment screen (GATE_CHECK_PHOTO, owner 2026-12-30).
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import MobileCheckTenderSheet from './MobileCheckTenderSheet';

vi.mock('../../lib/completion-photo', () => ({ prepareCompletionPhoto: vi.fn(async () => ({ data: 'data:image/jpeg;base64,AAAA' })) }));

const PAID = { ok: true, invoice: { id: 'inv-1', status: 'paid' } };
let answers;
let sent;
const onRecorded = vi.fn();
const onClose = vi.fn();
const onUnconfirmed = vi.fn();

beforeEach(() => {
  sent = [];
  answers = {
    'GET check-photo': { enabled: true }, 'POST check-photo': { number: '2187', amountCents: 9500 },
    'POST record-payment': { ...PAID, paymentId: 'pay-1' }, 'POST undo-payment': { ok: true },
  };
  vi.stubGlobal('localStorage', { getItem: () => 'test-token', setItem: () => {}, removeItem: () => {} });
  vi.stubGlobal('fetch', vi.fn(async (url, { method = 'GET', body } = {}) => {
    const key = `${method} ${url.split('/').at(-1)}`;
    sent.push([key, body && JSON.parse(body)]);
    const answer = answers[key];
    return new Response(JSON.stringify(answer), { status: Number(answer.status) || 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.clearAllMocks(); });

const bodyOf = (key) => sent.find(([name]) => name === key)?.[1];
async function snap() {
  render(<MobileCheckTenderSheet desktopVisible invoiceId="inv-1" amount={95} onRecorded={onRecorded} onClose={onClose} onUnconfirmed={onUnconfirmed} />);
  await screen.findByText('Take photo of check');
  fireEvent.change(screen.getByLabelText('Photo of check'), { target: { files: [new File(['x'], 'check.jpg', { type: 'image/jpeg' })] } });
}

describe('a photo of the check', () => {
  it('records the payment by itself when the number is clear and the amount is the invoice’s', async () => {
    await snap();
    expect(await screen.findByText('2187')).toBeInTheDocument();
    expect(screen.getByText('Payment recorded')).toBeInTheDocument();
    expect(bodyOf('POST record-payment')).toMatchObject({ method: 'check', reference: '2187', totalSeen: 95, checkoutTender: true, holdReceipt: true });
    expect(onRecorded).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Done'));
    expect(onRecorded).toHaveBeenCalledWith(expect.objectContaining({ amount: 95, method: 'check', invoice: PAID.invoice }));
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    ['another amount', { number: '2187', amountCents: 5900 }, 'The check says $59.00. The invoice is $95.00.', '2187'],
    ['an amount it could not read', { number: '2187', amountCents: null }, 'Couldn’t read the amount.', '2187'],
    ['a number it could not read and another amount', { number: null, amountCents: 5900 }, 'Couldn’t read the check number. The check says $59.00. The invoice is $95.00.', ''],
    ['a number it could not read', { number: null, amountCents: 9500 }, 'Couldn’t read the check number.', ''],
  ])('records nothing for %s, and leaves the number to the person', async (_name, read, said, number) => {
    answers['POST check-photo'] = read;
    await snap();
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(screen.getByText('Retake photo')).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Check number' })).toHaveValue(number);
    expect(bodyOf('POST record-payment')).toBeUndefined();
    expect(screen.getByText('Record payment').closest('button').disabled).toBe(!number);
  });

  it('says why when the month’s limit is used up, and the number can still be typed', async () => {
    answers['POST check-photo'] = { error: 'This month’s limit for reading checks is used up. Type the check number.', status: 409 };
    await snap();
    expect(await screen.findByText(/limit for reading checks is used up/)).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Check number' }), { target: { value: '77' } });
    fireEvent.click(screen.getByText('Record payment'));
    await waitFor(() => expect(onRecorded).toHaveBeenCalled());
    expect(bodyOf('POST record-payment')).not.toHaveProperty('holdReceipt');
  });

  it('Undo takes the payment back and starts over', async () => {
    await snap();
    fireEvent.click(await screen.findByText('Undo'));
    expect(await screen.findByText('Take photo of check')).toBeInTheDocument();
    expect(bodyOf('POST undo-payment')).toMatchObject({ paymentId: 'pay-1', reason: expect.any(String) });
    expect(sent.map(([name]) => name)).not.toContain('GET undo-payment');
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it('offers no Undo for a payment that cannot be undone, and none after a minute', async () => {
    answers['POST record-payment'] = PAID;
    await snap();
    await screen.findByText('Payment recorded');
    expect(screen.queryByText('Undo')).toBeNull();
    cleanup();
    answers['POST record-payment'] = { ...PAID, paymentId: 'pay-1' };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await snap();
    await screen.findByText('Undo');
    await act(async () => { vi.advanceTimersByTime(60000); });
    expect(screen.queryByText('Undo')).toBeNull();
    expect(screen.getByText('Payment recorded')).toBeInTheDocument();
  });

  it('a payment whose answer never came is never called recorded', async () => {
    answers['POST record-payment'] = { error: 'Bad gateway', status: 502 };
    const paid = (status) => { fetch.mockImplementation(((usual) => async (url, options) => (url.endsWith('/inv-1')
      ? new Response(JSON.stringify({ id: 'inv-1', status }), { status: 200, headers: { 'Content-Type': 'application/json' } }) : usual(url, options)))(fetch.getMockImplementation())); };
    paid('viewed');
    await snap();
    await screen.findByRole('alert');
    expect(screen.queryByText('Payment recorded')).toBeNull();
    cleanup();
    paid('paid');
    await snap();
    expect(await screen.findByText(/this invoice is no longer open/)).toBeInTheDocument();
    expect(screen.getByText('Record payment').closest('button')).toBeDisabled();
    expect(screen.queryByText('Payment recorded')).toBeNull();
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it('a retake that fails leaves no number from the last photo', async () => {
    answers['POST check-photo'] = { number: '2187', amountCents: 5900 };
    await snap();
    await screen.findByText(/The check says/);
    answers['POST check-photo'] = { error: 'Not now', status: 409 };
    fireEvent.change(screen.getByLabelText('Photo of check'), { target: { files: [new File(['x'], 'b.jpg', { type: 'image/jpeg' })] } });
    await screen.findByText('Not now');
    expect(screen.getByRole('textbox', { name: 'Check number' })).toHaveValue('');
    expect(screen.getByText('Record payment').closest('button')).toBeDisabled();
  });

  it('an Undo nobody can confirm is not tried again after the minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      await snap();
      const undo = await screen.findByText('Undo');
      fetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
      fireEvent.click(undo);
      expect(await screen.findByText('Try Undo again')).toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(60000); });
      expect(screen.queryByText('Try Undo again')).toBeNull();
      expect(screen.getByText('Undo not confirmed')).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it('an Undo nobody can confirm can be left, and reports no payment', async () => {
    await snap();
    const undo = await screen.findByText('Undo');
    fetch.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
    fireEvent.click(undo);
    expect(await screen.findByText('Undo not confirmed')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement, { key: 'Escape' });
    await waitFor(() => expect(onUnconfirmed).toHaveBeenCalled()); // the whole checkout closes, not just this form
    expect(onClose).not.toHaveBeenCalled();
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it.each([502, 409])('an Undo answered with %s is checked before the visit reads as paid', async (failure) => {
    await snap();
    const paid = (status) => { fetch.mockImplementation(async (url, { method = 'GET' } = {}) => (method === 'POST'
      ? new Response('{}', { status: failure }) : new Response(JSON.stringify({ id: 'inv-1', status }), { status: 200, headers: { 'Content-Type': 'application/json' } }))); };
    const undo = await screen.findByText('Undo');
    paid('paid');
    fireEvent.click(undo);
    await screen.findByRole('alert');
    expect(onRecorded).not.toHaveBeenCalled();
    paid('viewed');
    fireEvent.click(screen.getByText('Try Undo again'));
    expect(await screen.findByText('Take photo of check')).toBeInTheDocument();
    expect(onRecorded).not.toHaveBeenCalled();
  });

  it.each(['the sheet closed', 'someone else signed in'])('records nothing when %s while the photo was read', async (change) => {
    let answer;
    const usual = fetch.getMockImplementation();
    fetch.mockImplementation((url, options) => (options?.method === 'POST' && url.endsWith('check-photo')
      ? new Promise((done) => { answer = () => done(new Response(JSON.stringify(answers['POST check-photo']), { status: 200, headers: { 'Content-Type': 'application/json' } })); })
      : usual(url, options)));
    await snap();
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    if (change === 'the sheet closed') cleanup();
    else vi.stubGlobal('localStorage', { getItem: () => 'another-token', setItem: () => {}, removeItem: () => {} });
    await act(async () => { answer(); await new Promise((next) => { setTimeout(next, 20); }); });
    expect(bodyOf('POST record-payment')).toBeUndefined();
  });

  it('switched off, the sheet has no photo button', async () => {
    answers['GET check-photo'] = { error: 'Not found', status: 404 };
    render(<MobileCheckTenderSheet desktopVisible invoiceId="inv-1" amount={95} onRecorded={onRecorded} onClose={onClose} onUnconfirmed={onUnconfirmed} />);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(screen.queryByText('Take photo of check')).toBeNull();
    expect(screen.getByText('Record payment').closest('button')).toBeEnabled();
  });
});
