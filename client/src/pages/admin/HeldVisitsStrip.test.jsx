// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { etDateString } from '../../lib/timezone';
import HeldVisitsStrip, { heldVisitFormDefaults, billingChoiceText, dismissQuestion } from './HeldVisitsStrip';
import { callViaBridge } from '../../components/admin/CallBridgeLink';

vi.mock('../../components/admin/CallBridgeLink', () => ({ callViaBridge: vi.fn() }));

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const timed = {
  call_log_id: 'call-1', kind: 'confirmed', date_et: '2026-10-14', minutes: 660, time_label: '11:00 AM',
  caller_name: 'Pat Sample', phone: '+19415550100', address: { line1: '12 Test Lane', city: 'Bradenton', zip: '34205' },
  service: 'General Pest Control', call_at: '2026-10-12T14:30:00.000Z', customer_id: 'cust-1', notes: null,
};
const dayOnly = {
  ...timed, call_log_id: 'call-2', kind: 'day_only', minutes: null, time_label: null,
  caller_name: 'Lee Sample', customer_id: null, phone: '+15005550006',
};

describe('HeldVisitsStrip', () => {
  it('renders each caller with the promised time and service', () => {
    render(<HeldVisitsStrip heldVisits={[timed]} onBook={() => {}} />);
    expect(screen.getByText('Unbooked')).toBeInTheDocument();
    expect(screen.getByText('Promised 11 AM')).toBeInTheDocument();
    expect(screen.getByText('Pat Sample')).toBeInTheDocument();
    expect(screen.getByText('General Pest Control')).toBeInTheDocument();
  });

  // Owner 2026-12-23: the card said "not booked" three ways and led with the raw number.
  it('says each fact once: no status tag, no raw phone number, no second "not booked"', () => {
    const { container } = render(<HeldVisitsStrip heldVisits={[timed, dayOnly]} onBook={() => {}} />);
    expect(container).not.toHaveTextContent(/not booked|not confirmed|\+1941|\+1500/i);
  });

  it('shows the part of the day the caller asked for; the long note stays with the call (owner 2026-12-26)', () => {
    render(<HeldVisitsStrip heldVisits={[{ ...dayOnly, daypart: 'morning', notes: 'Caller can meet after 10:30.' }]} onBook={() => {}} />);
    expect(screen.getByText('No time set, asked for the morning')).toBeInTheDocument();
    expect(screen.queryByText(/Caller can meet/)).not.toBeInTheDocument();
  });

  it('says what the caller did since the call, and nothing when they did nothing (owner 2026-12-28)', () => {
    const at = '2026-10-13T14:30:00.000Z';
    render(<HeldVisitsStrip onBook={() => {}} heldVisits={[
      { ...timed, since_call: { kind: 'canceled', at } }, { ...dayOnly, since_call: { kind: 'texted', at } }, { ...dayOnly, call_log_id: 'call-3', since_call: null },
    ]} />);
    expect(screen.getByText('Canceled on a call, Tue, Oct 13, 10:30 AM')).toBeInTheDocument();
    expect(screen.getAllByText(/since/)).toHaveLength(1);
  });

  it('shows a cancel in red, and any other contact in plain text (owner 2026-12-28)', () => {
    const at = '2026-10-13T14:30:00.000Z';
    render(<HeldVisitsStrip onBook={() => {}} heldVisits={['canceled', 'asked_to_cancel', 'texted'].map((kind) => ({ ...timed, call_log_id: kind, since_call: { kind, at } }))} />);
    expect(screen.getByText(/^Canceled on a call/)).toHaveClass('text-alert-fg');
    expect(screen.getByText(/^Asked to cancel/)).toHaveClass('text-alert-fg');
    expect(screen.getByText(/^Texted since/)).not.toHaveClass('text-alert-fg');
  });

  it('never calls a day-only row a promise', () => {
    render(<HeldVisitsStrip heldVisits={[dayOnly]} onBook={() => {}} />);
    expect(screen.getByText('No time set')).toBeInTheDocument();
    expect(screen.queryByText(/Promised/)).not.toBeInTheDocument();
  });

  it('says a promised visit time still needs one, and that the caller expects it', () => {
    const row = { ...dayOnly, kind: 'needs_time' };
    render(<HeldVisitsStrip heldVisits={[row, { ...row, call_log_id: 'call-9', daypart: 'morning' }]} onBook={() => {}} />);
    expect(screen.getByText('Needs a time')).toBeInTheDocument();
    expect(screen.getByText('Needs a time, asked for the morning')).toBeInTheDocument();
    expect(dismissQuestion(row)).toBe('Not booking it? The caller expects a visit time.');
  });

  it('marks a day that passed unbooked as overdue, and Book opens on today with no time picked', () => {
    const late = { ...timed, overdue: true };
    render(<HeldVisitsStrip heldVisits={[late, { ...dayOnly, overdue: true, daypart: 'morning' }]} onBook={() => {}} />);
    expect(screen.getByText('Overdue, promised Wed, Oct 14, 11 AM')).toBeInTheDocument();
    expect(screen.getByText('Overdue, asked for Wed, Oct 14, morning')).toBeInTheDocument();
    const form = heldVisitFormDefaults(late);
    expect(form).toMatchObject({ date: etDateString(), windowStart: undefined, requireTimeChoice: true });
    expect(form.internalNotes).toContain('The caller expected Wed, Oct 14, 11:00 AM, and it was not booked.');
  });

  // Owner 2026-12-26: nothing sits behind a menu or a second tap.
  it('shows Book, Call, Text and Dismiss for every caller at once', () => {
    render(<HeldVisitsStrip heldVisits={[timed, dayOnly]} onBook={() => {}} onDismiss={() => {}} />);
    [timed, dayOnly].forEach((row) => {
      const actions = within(screen.getByRole('group', { name: `Actions for ${row.caller_name}` }));
      ['Book', 'Call', 'Dismiss'].forEach((name) => expect(actions.getByRole('button', { name })).toBeEnabled());
      expect(actions.getByRole('link', { name: 'Text' })).toBeInTheDocument();
    });
  });

  it('the caller\'s name opens the call, with its recording and transcript, in Communications', () => {
    render(<HeldVisitsStrip heldVisits={[timed]} onBook={() => {}} />);
    expect(screen.getByRole('link', { name: 'Pat Sample' })).toHaveAttribute('href', '/admin/communications#tab=calls&call=call-1');
  });

  it('renders nothing for an empty or missing list', () => {
    const { container, rerender } = render(<HeldVisitsStrip heldVisits={[]} onBook={() => {}} />);
    expect(container).toBeEmptyDOMElement();
    rerender(<HeldVisitsStrip heldVisits={undefined} onBook={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('calls its handler with the row when Book it is pressed', () => {
    const onBook = vi.fn();
    render(<HeldVisitsStrip heldVisits={[timed, dayOnly]} onBook={onBook} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Book' })[1]);
    expect(onBook).toHaveBeenCalledWith(dayOnly);
  });

  // Owner 2026-11-01: a tap waited 4.5 s with no sign of life before the form opened.
  it('Book it reads "Opening…" until the page has opened the form, and only on the pressed row', async () => {
    let finish;
    const onBook = vi.fn(() => new Promise((resolve) => { finish = resolve; }));
    render(<HeldVisitsStrip heldVisits={[timed, dayOnly]} onBook={onBook} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Book' })[0]);
    expect(screen.getByRole('button', { name: 'Opening…' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Book' })).toBeEnabled();
    await act(async () => { finish(); });
    expect(screen.getAllByRole('button', { name: 'Book' })).toHaveLength(2);
  });

  it('a newer Book it press takes over: the older press finishing does not clear it', async () => {
    const finishes = [];
    const onBook = vi.fn(() => new Promise((resolve) => { finishes.push(resolve); }));
    render(<HeldVisitsStrip heldVisits={[timed, dayOnly]} onBook={onBook} />);
    fireEvent.click(screen.getAllByRole('button', { name: 'Book' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Book' })[0]);
    expect(onBook.mock.calls.map(([row]) => row.call_log_id)).toEqual(['call-1', 'call-2']);
    await act(async () => { finishes[0](); });
    expect(screen.getByRole('button', { name: 'Opening…' })).toBeInTheDocument();
    await act(async () => { finishes[1](); });
    expect(screen.queryByRole('button', { name: 'Opening…' })).not.toBeInTheDocument();
  });
});

describe('Call, Text and Dismiss (owner 2026-11-01)', () => {
  it('Call rings the staff phone through the bridge with the caller\'s number, name and customer', () => {
    render(<HeldVisitsStrip heldVisits={[timed]} onBook={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Call' }));
    expect(callViaBridge).toHaveBeenCalledWith('+19415550100', 'Pat Sample', undefined, 'cust-1');
  });

  it('Text opens the text box with the caller\'s number; it sends nothing itself', () => {
    render(<HeldVisitsStrip heldVisits={[timed]} onBook={() => {}} />);
    expect(screen.getByRole('link', { name: 'Text' })).toHaveAttribute('href', '/admin/communications?phone=%2B19415550100&action=sms#tab=sms');
  });

  it('a row with no phone offers neither Call nor Text', () => {
    render(<HeldVisitsStrip heldVisits={[{ ...timed, phone: null }]} onBook={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Call' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Text' })).not.toBeInTheDocument();
  });

  it('Dismiss asks once, naming the promise on a confirmed row; Keep backs out without a call', () => {
    const onDismiss = vi.fn();
    render(<HeldVisitsStrip heldVisits={[timed]} onBook={() => {}} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByText('Not booking it? The caller expects this visit.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(onDismiss).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('a second Dismiss hands the row to the page', async () => {
    const onDismiss = vi.fn(async () => {});
    render(<HeldVisitsStrip heldVisits={[dayOnly]} onBook={() => {}} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.getByText('Not booking it?')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })); });
    expect(onDismiss).toHaveBeenCalledWith(dayOnly);
  });

  it('a failed dismiss says why on the row and keeps the question open', async () => {
    const onDismiss = vi.fn(async () => { throw new Error('Could not dismiss. Try again.'); });
    render(<HeldVisitsStrip heldVisits={[timed]} onBook={() => {}} onDismiss={onDismiss} />);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })); });
    expect(screen.getByRole('alert')).toHaveTextContent('Could not dismiss. Try again.');
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
  });

  it('no Dismiss when the page offers none', () => {
    render(<HeldVisitsStrip heldVisits={[timed]} onBook={() => {}} />);
    expect(screen.queryByRole('button', { name: 'Dismiss' })).not.toBeInTheDocument();
  });
});

// Owner 2026-10-19: a move agreed for this day with no time. It books nothing; the button
// opens the visit that would move.
describe('a day-only move row', () => {
  const move = {
    ...timed, call_log_id: 'call-mv', kind: 'move_day_only', minutes: null, time_label: null, daypart: null,
    from_date_et: '2026-11-06', from_visit_id: 'visit-old',
  };

  it('says the day it moves from and that no time is set, never a promise', () => {
    render(<HeldVisitsStrip heldVisits={[move]} onBook={() => {}} />);
    expect(screen.getByText('Move from Fri, Nov 6, no time set')).toBeInTheDocument();
    expect(screen.queryByText(/Promised/)).not.toBeInTheDocument();
  });

  it('opens the visit to move instead of booking, with no Book it button', () => {
    const onBook = vi.fn();
    render(<HeldVisitsStrip heldVisits={[move]} onBook={onBook} />);
    expect(screen.queryByRole('button', { name: 'Book' })).not.toBeInTheDocument();
    const link = screen.getByRole('link', { name: 'Open the Fri, Nov 6 visit' });
    expect(link).toHaveAttribute('href', '/admin/dispatch?tab=schedule&date=2026-11-06&appointment=visit-old');
    expect(onBook).not.toHaveBeenCalled();
  });

  it('falls back to the old day\'s schedule when the visit id is missing', () => {
    render(<HeldVisitsStrip heldVisits={[{ ...move, from_visit_id: null }]} onBook={() => {}} />);
    // No single visit named: the words say "schedule", never "the visit" (Codex #6345 r3).
    expect(screen.getByRole('link', { name: 'Open Fri, Nov 6 on the schedule' })).toHaveAttribute('href', '/admin/dispatch?tab=schedule&date=2026-11-06');
  });
});

describe('heldVisitFormDefaults (what Book it opens the form on)', () => {
  it('carries the payer the caller named, and nothing when nobody was', () => {
    const payer = { name: 'Morgan Homes', email: null, phone: '9415550188' };
    expect(heldVisitFormDefaults({ ...timed, payer }).payer).toEqual(payer);
    expect(heldVisitFormDefaults({ ...timed, payer: null })).not.toHaveProperty('payer');
  });

  it('a whole-hour confirmed slot: the time, the call marker and the stated address', () => {
    expect(heldVisitFormDefaults(timed)).toEqual({
      date: '2026-10-14', windowStart: '11:00', requireTimeChoice: false,
      internalNotes: 'Booked from a phone call. Call ID: call-1. Address stated on the call: 12 Test Lane, Bradenton, 34205.',
    });
  });

  it('names the service only when the call named one', () => {
    expect(heldVisitFormDefaults({ ...timed, service_name: 'Cockroach Treatment Service' }).service).toEqual({ name: 'Cockroach Treatment Service' });
    expect(heldVisitFormDefaults({ ...timed, service_name: null })).not.toHaveProperty('service');
  });

  it('an off-hour slot or a day-only row: no time, a required choice, and what the call said in the notes', () => {
    const offHour = heldVisitFormDefaults({ ...timed, minutes: 870, time_label: '2:30 PM' });
    expect(offHour).toMatchObject({ windowStart: undefined, requireTimeChoice: true });
    expect(offHour.internalNotes).toContain('Time agreed on the call: 2:30 PM.');
    const day = heldVisitFormDefaults({ ...dayOnly, daypart: 'morning', address: { line1: '40 Sample Rd', line2: 'Unit 4', city: 'Bradenton', zip: '34205' } });
    expect(day).toMatchObject({ windowStart: undefined, requireTimeChoice: true });
    expect(day).not.toHaveProperty('addressLine1');
    expect(day.internalNotes).toBe('Booked from a phone call. Call ID: call-2. The caller asked for the morning. Address stated on the call: 40 Sample Rd, Unit 4, Bradenton, 34205.');
  });
});

// GATE_CALL_PREPAY_CHOICE: the server adds billing_choice to a held row only with the gate on.
describe('the plan the caller chose on the call', () => {
  it('says the choice beside the service', () => {
    render(<HeldVisitsStrip heldVisits={[{ ...timed, billing_choice: 'annual_prepay' }, { ...dayOnly, billing_choice: 'per_application' }]} onBook={() => {}} />);
    expect(screen.getByText('General Pest Control, annual prepay')).toBeInTheDocument();
    expect(screen.getByText('General Pest Control, pays per application')).toBeInTheDocument();
  });

  it('shows nothing for a row with no choice (gate off, or the call named no plan)', () => {
    render(<HeldVisitsStrip heldVisits={[timed, { ...dayOnly, billing_choice: 'weekly' }]} onBook={() => {}} />);
    expect(screen.getAllByText('General Pest Control')).toHaveLength(2);
    expect(billingChoiceText(timed)).toBeNull();
  });

  it('Book it asks the form to preselect annual prepay only for an annual prepay choice; every other row keeps the same defaults', () => {
    expect(heldVisitFormDefaults({ ...timed, billing_choice: 'annual_prepay' })).toEqual({ ...heldVisitFormDefaults(timed), annualPrepay: true });
    expect(heldVisitFormDefaults({ ...timed, billing_choice: 'per_application' })).toEqual(heldVisitFormDefaults(timed));
    expect(heldVisitFormDefaults(timed)).not.toHaveProperty('annualPrepay');
  });
});
