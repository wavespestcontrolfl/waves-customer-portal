// @vitest-environment jsdom
/**
 * Cancel scope on the mobile sheet: a recurring visit offers the same
 * this_only / following / series choice the desktop sidebar and the
 * Edit-appointment modal send, and the chosen scope reaches BOTH the
 * card-hold fee prompt and the dispatch status request. A one-off visit
 * never shows the picker and always sends this_only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('./MobileCustomerDetailSheet', () => ({ default: () => null }));
// Quick Move: a committed move that stays open on a warning, a clean move, and a plain dismiss.
vi.mock('./RainOutSheet', () => ({ default: ({ onClose, onDone }) => (
  <div>
    Quick Move sheet
    <button type="button" onClick={() => onDone({ movedCount: 1, needsAttention: true })}>Move, not texted</button>
    <button type="button" onClick={() => onDone({ movedCount: 1, needsAttention: false })}>Move, clean</button>
    <button type="button" onClick={onClose}>Dismiss Quick Move</button>
  </div>
) }));
vi.mock('./EstimateProvenanceCard', () => ({ default: () => null }));
vi.mock('../../hooks/useCustomerCards', () => ({
  useCustomerCards: () => ({ cards: [], loading: false, error: null }),
}));
vi.mock('../../lib/cardHoldCancel', () => ({
  confirmCardHoldFeeChoice: vi.fn(async () => ({ proceed: true, waiveCardHoldFee: false })),
  fetchCardHoldCancelPreview: vi.fn(async () => null),
}));

import { confirmCardHoldFeeChoice } from '../../lib/cardHoldCancel';
import MobileAppointmentDetailSheet from './MobileAppointmentDetailSheet';
import ScheduleSaveNotice, { clearScheduleSaveNotices } from './ScheduleSaveNotice';

window.scrollTo = vi.fn();

const baseService = {
  id: 55,
  customerId: 9,
  customerName: 'Test Customer 9',
  serviceType: 'Quarterly Pest Control',
  scheduledDate: '2026-09-10',
  scheduledTime: '10:00',
  address: '123 Palm Ave',
  status: 'confirmed',
};

function statusCall() {
  const call = global.fetch.mock.calls.find(([url, opts]) => /\/admin\/dispatch\/55\/status$/.test(url) && opts?.method === 'PUT');
  return call ? JSON.parse(call[1].body) : null;
}

const cancelWindow = () => screen.getByRole('dialog', { name: 'Cancel appointment' });
// Enabled once the window knows whether another job is linked.
const confirmCancel = async (name = 'Cancel appointment') => {
  const button = within(cancelWindow()).getByRole('button', { name });
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.click(button);
};
const scopeButton = (name) => within(cancelWindow()).getByRole('button', { name });

beforeEach(() => {
  global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({}) }));
  confirmCardHoldFeeChoice.mockClear();
});
afterEach(cleanup);

describe('MobileAppointmentDetailSheet cancel scope', () => {
  it('hides the scope picker on a one-off visit and sends this_only', async () => {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: false }} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    expect(screen.queryByRole('button', { name: 'Whole series' })).toBeNull();
    await confirmCancel();
    await waitFor(() => expect(statusCall()).not.toBeNull());
    expect(statusCall().scope).toBe('this_only');
    expect(confirmCardHoldFeeChoice).toHaveBeenCalledWith(55, { scope: 'this_only' });
  });

  // P0-5: cancelling an appointment is office/admin-only across all scopes,
  // so a technician login (adminActions={false}) never sees the Cancel button.
  it('a technician login sees no Cancel appointment action even on a recurring visit', () => {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} adminActions={false} onClose={() => {}} />);
    expect(screen.queryByText('Cancel appointment')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Whole series' })).toBeNull();
  });

  // Owner 2026-12-26: a technician cancels a visit or a plan on their route.
  it('a technician who may cancel has the whole-plan choice, and it is sent', async () => {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} adminActions={false} canCancel onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    fireEvent.click(scopeButton('Whole series'));
    await confirmCancel('Cancel appointments');
    await waitFor(() => expect(statusCall()).toMatchObject({ status: 'cancelled', scope: 'series', notifyCustomer: true }));
  });

  // Opened over a Fast Complete sheet (which drops its own focus trap while
  // suspended) or a schedule row: the shared modal contract focuses the
  // named dialog itself before Tab advances to its first control.
  it('takes focus on open, on its named dialog', () => {
    render(<MobileAppointmentDetailSheet service={baseService} onClose={() => {}} />);
    expect(document.activeElement).toBe(screen.getByRole('dialog', { name: 'Appointment details' }));
  });

  // After a move that committed but kept Quick Move open on a warning, this sheet's row is stale: dismissing the
  // warning closes Details too, so no second move (or text) can start from the old row.
  it('dismissing a committed Quick Move warning closes Details; a dismiss with no move does not', () => {
    const onClose = vi.fn();
    const onRescheduled = vi.fn();
    // Quick Move is offered on today's visits only.
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    render(<MobileAppointmentDetailSheet service={{ ...baseService, scheduledDate: today }} onClose={onClose} onRescheduled={onRescheduled} />);
    fireEvent.click(screen.getByText('Quick Move Appointment'));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Quick Move' }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Quick Move Appointment'));
    fireEvent.click(screen.getByRole('button', { name: 'Move, not texted' }));
    expect(onRescheduled).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Quick Move sheet')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss Quick Move' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('does not let Escape close Details from under Quick Move', () => {
    const onClose = vi.fn();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    render(
      <MobileAppointmentDetailSheet
        service={{ ...baseService, scheduledDate: today }}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByText('Quick Move Appointment'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText('Quick Move sheet')).toBeTruthy();
  });

  it('a technician login gets no Edit or Book next (both save through admin-only routes)', () => {
    const { unmount } = render(<MobileAppointmentDetailSheet service={baseService} onClose={() => {}} />);
    expect(screen.getByLabelText('Edit appointment')).toBeTruthy();
    expect(screen.getByText('Book next appointment')).toBeTruthy();
    unmount();
    render(<MobileAppointmentDetailSheet service={baseService} adminActions={false} onClose={() => {}} />);
    expect(screen.queryByLabelText('Edit appointment')).toBeNull();
    expect(screen.queryByText('Book next appointment')).toBeNull();
  });

  it('offers the three scopes on a recurring visit and defaults to this_only', async () => {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    expect(scopeButton('Whole series')).toBeTruthy();
    expect(scopeButton('This visit').getAttribute('aria-pressed')).toBe('true');
    await confirmCancel();
    await waitFor(() => expect(statusCall()).not.toBeNull());
    expect(statusCall().scope).toBe('this_only');
  });

  it('offers the series scopes on a legacy row that carries only recurringPattern', async () => {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: null, recurringPattern: 'quarterly' }} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    expect(scopeButton('Whole series')).toBeTruthy();
    fireEvent.click(scopeButton('Whole series'));
    await confirmCancel('Cancel appointments');
    await waitFor(() => expect(statusCall()).not.toBeNull());
    expect(statusCall().scope).toBe('series');
  });

  it.each([
    ['This and later visits', 'following'],
    ['Whole series', 'series'],
  ])('sends %s as scope %s to the fee prompt and the request', async (label, scope) => {
    const onCancelled = vi.fn();
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} onClose={() => {}} onCancelled={onCancelled} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    fireEvent.click(scopeButton(label));
    await confirmCancel('Cancel appointments');
    await waitFor(() => expect(onCancelled).toHaveBeenCalledTimes(1));
    expect(confirmCardHoldFeeChoice).toHaveBeenCalledWith(55, { scope });
    expect(statusCall()).toMatchObject({ status: 'cancelled', scope, notifyCustomer: true });
  });

  it('adds the series caveat to the fee notice once a series scope is chosen', async () => {
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    const caveat = /use their own saved cards/;
    await waitFor(() => expect(screen.getByText(/Couldn't check the saved card/)).toBeTruthy());
    expect(screen.queryByText(caveat)).toBeNull();
    fireEvent.click(scopeButton('This and later visits'));
    await waitFor(() => expect(screen.getByText(caveat)).toBeTruthy());
  });

  it('does not send when the fee prompt is declined', async () => {
    confirmCardHoldFeeChoice.mockResolvedValueOnce({ proceed: false, waiveCardHoldFee: false });
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    fireEvent.click(scopeButton('Whole series'));
    await confirmCancel('Cancel appointments');
    await waitFor(() => expect(confirmCardHoldFeeChoice).toHaveBeenCalledTimes(1));
    expect(statusCall()).toBeNull();
  });
});

// Owner decision 2026-11-13: the office can skip one plan visit. A skip marks
// the visit skipped, books no make-up visit and sends no customer text. The
// cancel window shows it with its own button.
it('sends no text when Don\u2019t text is pressed, and a failed text is reported after the cancel', async () => {
  render(<ScheduleSaveNotice />);
  const open = () => {
    render(<MobileAppointmentDetailSheet service={baseService} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
  };
  open();
  fireEvent.click(scopeButton('Don\u2019t text'));
  await confirmCancel();
  await waitFor(() => expect(statusCall()).toMatchObject({ status: 'cancelled', notifyCustomer: false }));
  cleanup();
  global.fetch = vi.fn(async () => ({ ok: true, json: async () => ({ notificationSent: false, notificationError: 'Synthetic failure' }) }));
  render(<ScheduleSaveNotice />);
  open();
  await confirmCancel();
  expect(await screen.findByText('Appointment cancelled, but the text failed: Synthetic failure')).toBeTruthy();
  clearScheduleSaveNotices();
});

describe('MobileAppointmentDetailSheet skip this visit', () => {
  const eligible = { eligible: true, code: 'ok', message: '', nextVisitDate: '2027-02-22', lawnRound: null };
  const previewAsked = () => global.fetch.mock.calls.some(([url]) => /\/admin\/dispatch\/55\/card-hold\?skip=1$/.test(url));
  // The cancel preview answers `skip`; every other request keeps the file's default empty answer.
  function answerPreview(skip, statusReply = { ok: true, json: async () => ({}) }) {
    global.fetch = vi.fn(async (url, opts) => {
      if (/card-hold\?skip=1$/.test(url)) return { ok: true, json: async () => ({ skip }) };
      if (/\/status$/.test(url) && opts?.method === 'PUT') return statusReply;
      return { ok: true, json: async () => ({}) };
    });
  }

  it('the office skips an eligible plan visit: next visit shown, one request, no fee step, the sheet closes', async () => {
    answerPreview(eligible);
    const onCancelled = vi.fn();
    const onClose = vi.fn();
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} onClose={onClose} onCancelled={onCancelled} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    const button = await screen.findByRole('button', { name: 'Skip this visit' });
    expect(screen.getByText('Next visit: Mon, Feb 22, 2027')).toBeTruthy();
    fireEvent.click(button);
    await waitFor(() => expect(onCancelled).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(statusCall()).toEqual({ status: 'skipped', notes: 'Skipped from appointment sheet' });
    expect(confirmCardHoldFeeChoice).not.toHaveBeenCalled();
  });

  it('a refused skip shows the server sentence and keeps the panel open', async () => {
    const refusal = 'This visit has an invoice, a card or a linked visit on it. Cancel it instead.';
    answerPreview(eligible, { ok: false, status: 409, json: async () => ({ error: refusal, code: 'skip_has_money_or_links' }) });
    render(<ScheduleSaveNotice />);
    const onCancelled = vi.fn();
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} onClose={() => {}} onCancelled={onCancelled} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    fireEvent.click(await screen.findByRole('button', { name: 'Skip this visit' }));
    expect(await screen.findByText(`Failed to skip visit: ${refusal}`)).toBeTruthy();
    expect(onCancelled).not.toHaveBeenCalled();
    expect(cancelWindow()).toBeTruthy();
    clearScheduleSaveNotices();
  });

  it('a paid visit shows the sentence to move it and no skip button; a cancel is sent as before', async () => {
    const message = 'This visit is paid for already. Move it to a new date instead of skipping it.';
    answerPreview({ eligible: false, code: 'prepaid', message, nextVisitDate: null, lawnRound: null });
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} onClose={() => {}} />);
    fireEvent.click(screen.getByText('Cancel appointment'));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Skip this visit' })).toBeNull();
    await confirmCancel();
    await waitFor(() => expect(statusCall()).not.toBeNull());
    expect(statusCall()).toMatchObject({ status: 'cancelled', scope: 'this_only' });
    expect(confirmCardHoldFeeChoice).toHaveBeenCalledWith(55, { scope: 'this_only' });
  });

  it('a technician login never asks for the verdict and never shows the choice', () => {
    answerPreview(eligible);
    render(<MobileAppointmentDetailSheet service={{ ...baseService, isRecurring: true }} adminActions={false} onClose={() => {}} />);
    expect(screen.queryByText('Cancel appointment')).toBeNull();
    expect(previewAsked()).toBe(false);
    expect(screen.queryByRole('button', { name: 'Skip this visit' })).toBeNull();
  });
});
