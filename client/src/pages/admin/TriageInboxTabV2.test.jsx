// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render as renderPlain, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { adminFetch } from '../../utils/admin-fetch';
import TriageInboxTabV2, { CallPrepayEvidence, ConfirmEvidence, FamilyEvidence, LongDriveEvidence, NameSpellingEvidence, HeardLastNameEvidence, NewNumberEvidence, PhoneYesEvidence, visitWhenText } from './TriageInboxTabV2';

vi.mock('../../utils/admin-fetch', () => ({ adminFetch: vi.fn(), isRateLimitError: () => false }));

const render = (ui) => renderPlain(ui, { wrapper: MemoryRouter });

afterEach(() => { cleanup(); vi.clearAllMocks(); });

const ordinary = { id: 'ordinary', call_log_id: 'call-1', first_name: 'Ordinary', last_name: 'Card',
  reason_code: 'ambiguous_scheduling', status: 'open', updated_at: '2026-09-13T04:00:00.000Z',
  feedback_verdict: 'accept', payload: {}, created_at: '2026-09-13T03:00:00.000Z' };
const proposal = { ...ordinary, id: 'proposal', first_name: 'Proposal', last_name: 'Card',
  payload: JSON.stringify({ reschedule_proposal: { proposed_start_at: '2026-09-20T14:00:00.000Z' } }) };

beforeEach(() => {
  let verdictRecorded = false;
  adminFetch.mockImplementation(async (url) => {
    if (url.includes('/verdict')) verdictRecorded = true;
    return url.startsWith('/admin/triage?')
      ? { items: verdictRecorded ? [proposal] : [ordinary, proposal], counts: { open: verdictRecorded ? 1 : 2, resolved: verdictRecorded ? 1 : 0, dismissed: 0 } }
      : { success: true };
  });
});

describe('reschedule proposal controls', () => {
  it('hides inherited verdict controls and uses the versioned proposal dismissal', async () => {
    render(<TriageInboxTabV2 />);
    const proposalCard = (await screen.findByText('Proposal Card')).closest('.py-4');
    expect(within(proposalCard).queryByText('Accepted')).not.toBeInTheDocument();
    expect(within(proposalCard).queryByRole('button', { name: /accept/i })).not.toBeInTheDocument();
    expect(within(proposalCard).queryByRole('button', { name: /deny/i })).not.toBeInTheDocument();

    fireEvent.click(within(proposalCard).getByRole('button', { name: /dismiss/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
      '/admin/call-recordings/proposals/proposal/dismiss',
      { method: 'POST', body: JSON.stringify({ expected_at: proposal.updated_at }) },
    ));
    expect(screen.queryByText('Proposal Card')).not.toBeInTheDocument();
    expect(screen.queryByText(/add a note/i)).not.toBeInTheDocument();
  });

  it('treats a cancellation request like a reschedule: no verdict, a way to Promises, and its own dismissal', async () => {
    const cancel = { ...proposal, id: 'cancel', first_name: 'Cancel', payload: { cancel_proposal: { quote: 'Please cancel it.' } } };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [cancel], counts: { open: 1, resolved: 0, dismissed: 0 } } : { success: true }));
    render(<TriageInboxTabV2 />);
    const card = (await screen.findByText('Cancel Card')).closest('.py-4');
    expect(within(card).queryByRole('button', { name: /accept|deny/i })).not.toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Review in Promises' })).toHaveAttribute('href', '/admin/communications#tab=owed');
    fireEvent.click(within(card).getByRole('button', { name: /dismiss/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/call-recordings/proposals/cancel/dismiss',
      { method: 'POST', body: JSON.stringify({ expected_at: cancel.updated_at }) }));
  });

  it('preserves proposal siblings after accepting another card on the call', async () => {
    render(<TriageInboxTabV2 />);
    const ordinaryCard = (await screen.findByText('Ordinary Card')).closest('.py-4');
    fireEvent.click(within(ordinaryCard).getByRole('button', { name: /accept/i }));
    await waitFor(() => expect(screen.queryByText('Ordinary Card')).not.toBeInTheDocument());
    expect(adminFetch.mock.calls.filter(([url]) => url.startsWith('/admin/triage?'))).toHaveLength(2);
    expect(screen.getByText('Proposal Card')).toBeInTheDocument();
  });
});

describe('a renter booked without waiting for approval', () => {
  it('shows why ahead of the call summary; every other card keeps its summary', async () => {
    const why = "The renter agreed this time with staff, so the property manager's approval does not hold the booking. Dead animal smell.";
    const renter = { ...ordinary, id: 'renter', first_name: 'Renter', reason_code: 'caller_not_authorized', summary: why, lead_synopsis: 'Renter synopsis.' };
    const other = { ...ordinary, summary: 'Card text.', lead_synopsis: 'Ordinary synopsis.' };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [renter, other], counts: { open: 2, resolved: 0, dismissed: 0 } } : { success: true }));
    render(<TriageInboxTabV2 />);
    expect(await screen.findByText(why)).toBeInTheDocument();
    expect(screen.getByText('Ordinary synopsis.')).toBeInTheDocument();
    expect(screen.queryByText('Renter synopsis.')).not.toBeInTheDocument();
  });
});

describe('Deny question', () => {
  it('shows every "What was wrong?" choice in a grid, not a sliding row (answer sets stay fully visible)', async () => {
    render(<TriageInboxTabV2 />);
    const ordinaryCard = (await screen.findByText('Ordinary Card')).closest('.py-4');
    fireEvent.click(within(ordinaryCard).getByRole('button', { name: /deny/i }));
    const group = await screen.findByRole('group', { name: 'Wrong parts' });
    expect(within(group).getAllByRole('button').map((b) => b.textContent))
      .toEqual(['Name', 'Address', 'Service', 'Date / time', 'SMS consent', 'Spam vs legit', 'Routing (wrong call)']);
    expect(group).toHaveClass('grid');
    expect(group).not.toHaveClass('u-scroll-strip');
  });
});

describe('cards a call verdict cannot settle', () => {
  const list = (item) => ({ items: [item], counts: { open: 1, resolved: 0, dismissed: 0 } });

  it('offers Resolve, not Accept or Deny, on a billing hold for an unlinked payer', async () => {
    const hold = { ...ordinary, id: 'hold', first_name: 'Payer', feedback_verdict: null, reason_code: 'unresolved_billing_party' };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?') ? list(hold) : { ok: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Payer Card')).closest('.py-4');
    expect(within(card).queryByRole('button', { name: /accept|deny/i })).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'Resolve' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/hold/resolve',
      { method: 'PUT', body: JSON.stringify({ expected_updated_at: hold.updated_at }) }));
  });

  it('shows the instruction when Resolve is refused, instead of saying the card changed', async () => {
    const unnamed = { ...ordinary, id: 'unnamed', first_name: 'Unnamed', feedback_verdict: null, reason_code: 'missing_first_name' };
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) return list(unnamed);
      throw Object.assign(new Error('Enter the first name on the customer record first'), { status: 409, code: 'FIRST_NAME_STILL_MISSING' });
    });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Unnamed Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: 'Resolve' }));
    expect(await screen.findByText('Enter the first name on the customer record first')).toBeInTheDocument();
    expect(screen.queryByText(/This card changed since it loaded/)).not.toBeInTheDocument();
  });
});

describe('promised reschedule link review', () => {
  it('reloads a changed card after a stale Done action and retries with the refreshed version', async () => {
    const stale = { ...ordinary, id: 'promise', first_name: 'Promise', last_name: 'Card',
      reason_code: 'reschedule_link_promise', feedback_verdict: null };
    const refreshed = { ...stale, first_name: 'Updated', updated_at: '2026-09-13T04:01:00.000Z' };
    let listLoads = 0;
    let resolveAttempts = 0;
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) {
        listLoads += 1;
        return { items: [listLoads === 1 ? stale : refreshed], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      if (url === '/admin/triage/promise/resolve') {
        resolveAttempts += 1;
        if (resolveAttempts === 1) throw Object.assign(new Error('Stale version'), { status: 409 });
        return { ok: true };
      }
      return { ok: true };
    });

    render(<TriageInboxTabV2 />);
    const staleCard = (await screen.findByText('Promise Card')).closest('.py-4');
    fireEvent.click(within(staleCard).getByRole('button', { name: /^done$/i }));
    await waitFor(() => expect(listLoads).toBe(2));
    expect(screen.getByText('Updated Card')).toBeInTheDocument();
    expect(screen.getByText(/review the refreshed card before marking it handled/i)).toBeInTheDocument();
    expect(screen.queryByText('Promise Card')).not.toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledWith('/admin/triage/promise/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: stale.updated_at }),
    });

    const updatedCard = screen.getByText('Updated Card').closest('.py-4');
    fireEvent.click(within(updatedCard).getByRole('button', { name: /^done$/i }));
    await waitFor(() => expect(resolveAttempts).toBe(2));
    expect(adminFetch).toHaveBeenCalledWith('/admin/triage/promise/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: refreshed.updated_at }),
    });
  });
});

describe('verdict version binding', () => {
  it('reloads a card whose evidence changed since it rendered when Accept answers 409 (codex #4666 r25 P2)', async () => {
    const stale = { ...ordinary, id: 'conflict', first_name: 'Conflict', last_name: 'Card', feedback_verdict: null,
      reason_code: 'address_mismatch', payload: JSON.stringify({ flag: 'on_file_house_number_conflict' }) };
    const refreshed = { ...stale, first_name: 'Refreshed', updated_at: '2026-09-13T04:01:00.000Z' };
    let listLoads = 0;
    let verdictAttempts = 0;
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) {
        listLoads += 1;
        return { items: [listLoads === 1 ? stale : refreshed], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      if (url === '/admin/triage/conflict/verdict') {
        verdictAttempts += 1;
        if (verdictAttempts === 1) throw Object.assign(new Error('Stale version'), { status: 409, code: 'STALE_CARD_VERSION' });
        return { ok: true };
      }
      return { ok: true };
    });

    render(<TriageInboxTabV2 />);
    const staleCard = (await screen.findByText('Conflict Card')).closest('.py-4');
    fireEvent.click(within(staleCard).getByRole('button', { name: /accept/i }));
    await waitFor(() => expect(listLoads).toBe(2));
    expect(screen.getByText('Refreshed Card')).toBeInTheDocument();
    expect(screen.queryByText('Conflict Card')).not.toBeInTheDocument();
    expect(screen.getByText(/review the refreshed card before answering/i)).toBeInTheDocument();
    expect(adminFetch).toHaveBeenCalledWith('/admin/triage/conflict/verdict', expect.objectContaining({
      body: JSON.stringify({ verdict: 'accept', wrong_fields: [], note: null, expected_updated_at: stale.updated_at }),
    }));

    const refreshedCard = screen.getByText('Refreshed Card').closest('.py-4');
    fireEvent.click(within(refreshedCard).getByRole('button', { name: /accept/i }));
    await waitFor(() => expect(verdictAttempts).toBe(2));
    expect(adminFetch).toHaveBeenCalledWith('/admin/triage/conflict/verdict', expect.objectContaining({
      body: JSON.stringify({ verdict: 'accept', wrong_fields: [], note: null, expected_updated_at: refreshed.updated_at }),
    }));
  });
});

describe('email-disagreement confirm form', () => {
  const disagreementCard = { ...ordinary, id: 'email-1', first_name: 'Email', last_name: 'Disagree',
    feedback_verdict: null, reason_code: 'email_unverified',
    payload: JSON.stringify({
      flag: 'email_unverified',
      email_candidates: [{ value: 'janedoee@example.com' }, { value: 'janedoe@example.com' }],
      email_disagreement: { v1: 'janedoee@example.com', v2: 'janedoe@example.com' },
    }) };

  it('renders candidates as switches and no Accept/Deny controls are needed to confirm', async () => {
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [disagreementCard], counts: { open: 1, resolved: 0, dismissed: 0 } }
      : { ok: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Email Disagree')).closest('.py-4');
    expect(within(card).getByText('janedoee@example.com')).toBeInTheDocument();
    expect(within(card).getByText('janedoe@example.com')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /confirm email/i })).toBeDisabled();
  });

  it('selecting a candidate and confirming posts confirm-email and reloads on success', async () => {
    let listLoads = 0;
    adminFetch.mockImplementation(async (url, opts) => {
      if (url.startsWith('/admin/triage?')) {
        listLoads += 1;
        return { items: listLoads === 1 ? [disagreementCard] : [], counts: { open: listLoads === 1 ? 1 : 0, resolved: listLoads === 1 ? 0 : 1, dismissed: 0 } };
      }
      if (url === '/admin/triage/email-1/confirm-email') {
        expect(JSON.parse(opts.body)).toEqual({ email: 'janedoe@example.com', expected_updated_at: disagreementCard.updated_at });
        return { ok: true, id: 'email-1', status: 'resolved', confirmed_email: 'janedoe@example.com' };
      }
      return { ok: true };
    });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Email Disagree')).closest('.py-4');
    fireEvent.click(within(card).getByLabelText('janedoe@example.com'));
    fireEvent.click(within(card).getByRole('button', { name: /confirm email/i }));
    await waitFor(() => expect(listLoads).toBe(2));
    expect(screen.queryByText('Email Disagree')).not.toBeInTheDocument();
  });

  it('typing an "other" address enables Confirm and sends the typed value', async () => {
    adminFetch.mockImplementation(async (url, opts) => {
      if (url.startsWith('/admin/triage?')) {
        return { items: [disagreementCard], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      if (url === '/admin/triage/email-1/confirm-email') {
        expect(JSON.parse(opts.body).email).toBe('correct@example.com');
        return { ok: true };
      }
      return { ok: true };
    });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Email Disagree')).closest('.py-4');
    const confirmButton = within(card).getByRole('button', { name: /confirm email/i });
    expect(confirmButton).toBeDisabled();
    fireEvent.click(within(card).getByRole('switch', { name: 'Other' }));
    fireEvent.change(within(card).getByPlaceholderText(/type the correct address/i), { target: { value: 'correct@example.com' } });
    expect(confirmButton).not.toBeDisabled();
    fireEvent.click(confirmButton);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/email-1/confirm-email', expect.anything()));
  });

  it('reloads and shows an error on a stale version', async () => {
    let listLoads = 0;
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) {
        listLoads += 1;
        return { items: [disagreementCard], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      if (url === '/admin/triage/email-1/confirm-email') {
        throw Object.assign(new Error('Card changed'), { status: 409, code: 'STALE_CARD_VERSION' });
      }
      return { ok: true };
    });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Email Disagree')).closest('.py-4');
    fireEvent.click(within(card).getByLabelText('janedoe@example.com'));
    fireEvent.click(within(card).getByRole('button', { name: /confirm email/i }));
    await waitFor(() => expect(listLoads).toBe(2));
    expect(screen.getByText(/review the refreshed evidence before confirming/i)).toBeInTheDocument();
  });
  it('any other 409 shows the server message and does NOT reload (LEAD_NOT_RESOLVED is not a stale card)', async () => {
    let listLoads = 0;
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) {
        listLoads += 1;
        return { items: [disagreementCard], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      if (url === '/admin/triage/email-1/confirm-email') {
        throw Object.assign(new Error('Could not identify a single lead for this call — reprocess the call or link it to a customer, then confirm again.'), { status: 409, code: 'LEAD_NOT_RESOLVED' });
      }
      return { ok: true };
    });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Email Disagree')).closest('.py-4');
    fireEvent.click(within(card).getByLabelText('janedoe@example.com'));
    fireEvent.click(within(card).getByRole('button', { name: /confirm email/i }));
    expect(await screen.findByText(/could not identify a single lead for this call/i)).toBeInTheDocument();
    expect(listLoads).toBe(1);
    expect(screen.queryByText(/review the refreshed evidence before confirming/i)).not.toBeInTheDocument();
  });

  it('non-admin staff see an "admin required" note instead of the confirm control (the endpoint 403s them)', async () => {
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [disagreementCard], counts: { open: 1, resolved: 0, dismissed: 0 } }
      : { ok: true }));
    render(<TriageInboxTabV2 />);
    const card = (await screen.findByText('Email Disagree')).closest('.py-4');
    expect(within(card).queryByRole('button', { name: /confirm email/i })).not.toBeInTheDocument();
    expect(within(card).getByText(/needs an admin/i)).toBeInTheDocument();
  });
});

// Owner 2026-10-29: the server flags every email
// read-back card for an admin (item.email_typed_confirm), and a plain card gets
// the same form: the held address, or a typed correction.
describe('typed email confirm on a plain email card', () => {
  const plainCard = { ...ordinary, id: 'email-2', first_name: 'Email', last_name: 'Plain',
    feedback_verdict: null, reason_code: 'email_unverified',
    payload: JSON.stringify({ flag: 'email_unverified', email_release_target: 'heard@example.com' }) };

  it('a flagged plain card shows the held address and a typed correction, and sends the typed value', async () => {
    adminFetch.mockImplementation(async (url, opts) => {
      if (url.startsWith('/admin/triage?')) {
        return { items: [{ ...plainCard, email_typed_confirm: true }], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      if (url === '/admin/triage/email-2/confirm-email') {
        expect(JSON.parse(opts.body)).toEqual({ email: 'right@example.com', expected_updated_at: plainCard.updated_at });
        return { ok: true };
      }
      return { ok: true };
    });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Email Plain')).closest('.py-4');
    expect(within(card).getByLabelText('heard@example.com')).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('switch', { name: 'Other' }));
    fireEvent.change(within(card).getByPlaceholderText(/type the correct address/i), { target: { value: 'right@example.com' } });
    fireEvent.click(within(card).getByRole('button', { name: /confirm email/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/email-2/confirm-email', expect.anything()));
  });

  it('without the flag (not an admin) a plain card shows no confirm form', async () => {
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [plainCard], counts: { open: 1, resolved: 0, dismissed: 0 } }
      : { ok: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Email Plain')).closest('.py-4');
    expect(within(card).queryByRole('button', { name: /confirm email/i })).not.toBeInTheDocument();
  });
});

describe('follow-up card Resolve path', () => {
  it('"Follow-up booked" sends the card version and reloads on STALE_CARD_VERSION', async () => {
    const stale = { ...ordinary, id: 'fu', first_name: 'Follow', last_name: 'Up', feedback_verdict: null,
      reason_code: 'attached_booking_followup_unbooked', payload: JSON.stringify({ follow_up_plan: { scheduled_date: '2026-10-09', window_start: '10:00:00' } }) };
    const refreshed = { ...stale, first_name: 'Fresh', updated_at: '2026-09-13T04:01:00.000Z' };
    let listLoads = 0;
    let resolveAttempts = 0;
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) {
        listLoads += 1;
        return { items: [listLoads === 1 ? stale : refreshed], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      if (url === '/admin/triage/fu/resolve') {
        resolveAttempts += 1;
        if (resolveAttempts === 1) throw Object.assign(new Error('Card changed since it was displayed — reload and review the latest'), { status: 409, code: 'STALE_CARD_VERSION' });
        return { ok: true };
      }
      return { ok: true };
    });
    render(<TriageInboxTabV2 />);
    const card = (await screen.findByText('Follow Up')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /follow-up booked/i }));
    await waitFor(() => expect(listLoads).toBe(2));
    expect(adminFetch).toHaveBeenCalledWith('/admin/triage/fu/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: stale.updated_at }),
    });
    const fresh = (await screen.findByText('Fresh Up')).closest('.py-4');
    fireEvent.click(within(fresh).getByRole('button', { name: /follow-up booked/i }));
    await waitFor(() => expect(resolveAttempts).toBe(2));
    expect(adminFetch).toHaveBeenCalledWith('/admin/triage/fu/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: refreshed.updated_at }),
    });
  });
});

describe('no-text line card (text_number_differs)', () => {
  const card = { ...ordinary, id: 'tn', first_name: 'Relay', last_name: 'Caller', feedback_verdict: null,
    reason_code: 'text_number_differs',
    payload: JSON.stringify({ flag: 'text_number_differs', ani_phone: '+19415550100', text_phone: '+19415559876', customer_phone: '+19415550100' }) };

  it('has Resolve (single-card, which lifts the SMS hold) and Dismiss, never Accept/Deny (/verdict would leave the line blocked)', async () => {
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } } : { ok: true }));
    render(<TriageInboxTabV2 />);
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    expect(within(el).queryByRole('button', { name: /accept/i })).toBeNull();
    expect(within(el).queryByRole('button', { name: /deny/i })).toBeNull();
    expect(within(el).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    fireEvent.click(within(el).getByRole('button', { name: /phones are updated/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/tn/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: card.updated_at }),
    }));
    expect(adminFetch).not.toHaveBeenCalledWith('/admin/triage/tn/verdict', expect.anything());
  });

  it('"Line can get texts" is its own button with its own confirm; confirming resolves with line_can_get_texts', async () => {
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } } : { ok: true }));
    render(<TriageInboxTabV2 />);
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /line can get texts/i }));
    // nothing is sent until the confirm; the copy names the line
    expect(adminFetch).not.toHaveBeenCalledWith('/admin/triage/tn/resolve', expect.anything());
    expect(await screen.findByText(/Texts to \+19415550100 will resume/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /texts will resume/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/tn/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: card.updated_at, line_can_get_texts: true }),
    }));
  });

  it('a CLOSED card keeps "Line can get texts" (the hold outlives the card); confirming releases and reloads, the card is not re-closed', async () => {
    const closed = { ...card, status: 'resolved' };
    let loads = 0;
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) { loads += 1; return { items: [closed], counts: { open: 0, resolved: 1, dismissed: 0 } }; }
      return { ok: true };
    });
    render(<TriageInboxTabV2 />);
    fireEvent.click(await screen.findByRole('button', { name: /resolved/i }));
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    expect(within(el).queryByRole('button', { name: /phones are updated/i })).toBeNull();
    fireEvent.click(within(el).getByRole('button', { name: /line can get texts/i }));
    fireEvent.click(await screen.findByRole('button', { name: /texts will resume/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/tn/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: card.updated_at, line_can_get_texts: true }),
    }));
    await waitFor(() => expect(loads).toBeGreaterThanOrEqual(3));
  });

  it('when the server keeps the hold (open "not my number" card), the inbox says so instead of claiming texts resume (codex r10 P2)', async () => {
    const kept = { ok: true, status: 'resolved', callback_number: { verdict: 'replacement_number', disclaimed_number_hold: 'kept', number_holds_cleared: 0, release: 'deferred',
      message: 'Card closed, but the line stays blocked for texts: this call also has an open "not my number" card. Resolve that card first, then use Line can get texts on this card again.' } };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } } : kept));
    render(<TriageInboxTabV2 />);
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /line can get texts/i }));
    fireEvent.click(await screen.findByRole('button', { name: /texts will resume/i }));
    expect(await screen.findByText(/the line stays blocked for texts/)).toBeInTheDocument();
  });

  it('a deferred release on a CLOSED card still shows its message after the reload (reload first, then the message)', async () => {
    const closed = { ...card, status: 'resolved' };
    const message = 'Card closed, but the line stays blocked for texts: this call also has an open "not my number" card. Resolve that card first, then use Line can get texts on this card again.';
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [closed], counts: { open: 0, resolved: 1, dismissed: 0 } }
      : { ok: true, callback_number: { verdict: 'replacement_number', disclaimed_number_hold: 'kept', number_holds_cleared: 0, release: 'deferred', message } }));
    render(<TriageInboxTabV2 />);
    fireEvent.click(await screen.findByRole('button', { name: /^resolved/i }));
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /line can get texts/i }));
    fireEvent.click(await screen.findByRole('button', { name: /texts will resume/i }));
    expect(await screen.findByText(/the line stays blocked for texts/)).toBeInTheDocument();
    // the reload ran, and the message is still on screen after it settles
    await waitFor(() => expect(adminFetch.mock.calls.filter(([u]) => u.startsWith('/admin/triage?')).length).toBeGreaterThanOrEqual(3));
    expect(screen.getByText(/the line stays blocked for texts/)).toBeInTheDocument();
  });

  it('a cleared release shows no warning', async () => {
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } }
      : { ok: true, callback_number: { verdict: 'verified_same_number', disclaimed_number_hold: 'cleared', number_holds_cleared: 1 } }));
    render(<TriageInboxTabV2 />);
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /line can get texts/i }));
    fireEvent.click(await screen.findByRole('button', { name: /texts will resume/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/tn/resolve', expect.anything()));
    expect(screen.queryByText(/stays blocked for texts/)).toBeNull();
  });

  it('Resolve ("Phones are updated") sends no line_can_get_texts, so the hold stays', async () => {
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } } : { ok: true }));
    render(<TriageInboxTabV2 />);
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /phones are updated/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/tn/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: card.updated_at }),
    }));
  });

  it('shows the customer\'s LIVE phone from the list query, not the snapshot taken at the call', async () => {
    const live = { ...card, customer_phone: '+19415559876' };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [{ ...live, payload: JSON.stringify({ flag: 'text_number_differs', ani_phone: '+19415550100', text_phone: '+19415559876', customer_phone_at_call: '+19415550100', note: 'n' }) }], counts: { open: 1, resolved: 0, dismissed: 0 } }
      : { ok: true }));
    render(<TriageInboxTabV2 />);
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    expect(within(el).getByText('Account phone now:').parentElement.textContent).toContain('+19415559876');
    expect(within(el).getByText('Account phone at the call:').parentElement.textContent).toContain('+19415550100');
  });
});

describe('missing first-name card', () => {
  const card = { ...ordinary, id: 'fn', first_name: '', last_name: 'Murphy', feedback_verdict: null,
    reason_code: 'missing_first_name', payload: JSON.stringify({ flag: 'missing_first_name', heard_name_v1: { first_name: null, last_name: 'Murphy' } }) };
  const load = () => adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
    ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } } : { ok: true }));

  it('is an operational card: Resolve and Dismiss, no Accept/Deny', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Murphy')).closest('.py-4');
    expect(within(el).queryByRole('button', { name: /accept/i })).toBeNull();
    expect(within(el).queryByRole('button', { name: /deny/i })).toBeNull();
    expect(within(el).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    expect(within(el).getByRole('button', { name: /^resolve$/i })).toBeInTheDocument();
  });

  it('Resolve is admin-only: a non-admin sees Dismiss but no Resolve', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin={false} />);
    const el = (await screen.findByText('Murphy')).closest('.py-4');
    expect(within(el).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    expect(within(el).queryByRole('button', { name: /^resolve$/i })).toBeNull();
  });

  it('Resolve closes the card only: PUT /resolve with its version, never a /verdict', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Murphy')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /^resolve$/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/fn/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: card.updated_at }),
    }));
    expect(adminFetch.mock.calls.some(([url]) => String(url).includes('/verdict'))).toBe(false);
  });
});

describe('NewNumberEvidence', () => {
  const customer = '10000000-0000-4000-8000-000000000001';
  const payload = { card_text: 'This visit was booked from a number we did not have.', caller_phone: '+19415550188', customer_ids: [customer] };
  const item = { id: '20000000-0000-4000-8000-000000000002', updated_at: '2026-12-22T14:00:00.000Z' };
  it.each([['Confirm number', 'confirm'], ['Remove number', 'unlink']])('%s acts on the card and version shown', async (name, action) => {
    const onChanged = vi.fn();
    render(<NewNumberEvidence payload={JSON.stringify(payload)} tapFor={item} openCustomerIds={[customer]} isOpenView isAdmin onChanged={onChanged} />);
    expect(screen.getByText('(941) 555-0188')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open customer' })).toHaveAttribute('href', `/admin/customers?customerId=${customer}`);
    fireEvent.click(screen.getByRole('button', { name }));
    if (action === 'unlink') fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(adminFetch).toHaveBeenCalledWith(`/admin/triage/${item.id}/settle-number`, { method: 'POST', body: JSON.stringify({ action, expected_updated_at: item.updated_at }) });
  });
  it('shows why a confirm was refused', async () => {
    adminFetch.mockRejectedValueOnce(new Error('All 3 service-contact slots are full on this account'));
    render(<NewNumberEvidence payload={payload} tapFor={item} isOpenView isAdmin onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm number' }));
    expect(await screen.findByText(/slots are full/)).toBeInTheDocument();
  });
  it('Remove asks first: Cancel changes nothing', async () => {
    render(<NewNumberEvidence payload={payload} tapFor={item} isOpenView isAdmin onChanged={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Remove number' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Remove (941) 555-0188 from this account?');
    expect(dialog).toHaveTextContent('The visit stays booked.');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(adminFetch).not.toHaveBeenCalled();
  });
  it('offers only Remove when no live customer is left to confirm it on', () => {
    render(<NewNumberEvidence payload={{ ...payload, customer_ids: [] }} tapFor={item} openCustomerIds={[]} isOpenView isAdmin />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Remove number']);
  });
  it('offers neither once the number is removed, nor to a technician', () => {
    const { rerender } = render(<NewNumberEvidence payload={{ ...payload, unlinked: true }} isOpenView isAdmin />);
    expect(screen.queryByRole('button')).toBeNull();
    rerender(<NewNumberEvidence payload={payload} isOpenView isAdmin={false} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});

describe('HeardLastNameEvidence', () => {
  it('shows both last names, and nothing without one', () => {
    const { rerender } = render(<HeardLastNameEvidence payload={JSON.stringify({ heard_last_name: 'Tell', lead_last_name: 'Dell' })} />);
    expect(screen.getByText('Heard on this call:').parentElement).toHaveTextContent('Heard on this call: Tell');
    expect(screen.getByText('On the lead:').parentElement).toHaveTextContent('On the lead: Dell');
    rerender(<HeardLastNameEvidence payload={{}} />);
    expect(screen.queryByText('On the lead:')).toBeNull();
  });
});

describe('NameSpellingEvidence', () => {
  it('shows the card text and EVERY differing spelling with its caller turn', () => {
    render(<NameSpellingEvidence payload={JSON.stringify({
      flag: 'name_spelling_differs',
      field: 'last_name',
      spelled_value: 'Serov',
      saved_value: 'Sirov',
      quote: 'Caller: my last name is Serov, S-E-R-O-V',
      card_text: 'Caller spelled their name S-E-R-O-V; the record says Sirov. Fix the name if the spelling is theirs.',
      also: [{ field: 'first_name', spelled_value: 'Kwentrell', saved_value: 'Quentrell', quote: 'Caller: first name K-W-E-N-T-R-E-L-L' }],
    })} />);
    expect(screen.getByText(/the record says Sirov\. Fix the name/)).toBeInTheDocument();
    expect(screen.getByText(/last name:/)).toBeInTheDocument();
    expect(screen.getByText(/caller spelled Serov; record says Sirov/)).toHaveTextContent('my last name is Serov, S-E-R-O-V');
    expect(screen.getByText(/caller spelled Kwentrell; record says Quentrell/)).toHaveTextContent('first name K-W-E-N-T-R-E-L-L');
  });

  it('shows who it was compared against and opens THAT customer (the server-resolved survivor), not the call link', () => {
    const A = '11111111-2222-4333-8444-555555555555';
    const B = '66666666-7777-4888-8999-000000000000';
    const payload = JSON.stringify({
      spelled_value: 'Serov', saved_value: 'Sirov', field: 'last_name', customer_ids: [A],
      compared_against: { source: 'customer', name: 'Quentrell Sirov' },
    });
    const { rerender } = render(<NameSpellingEvidence payload={payload} />);
    expect(screen.getByText(/Compared against:/).parentElement).toHaveTextContent('Quentrell Sirov (customer record)');
    expect(screen.getByRole('link', { name: 'Open customer' })).toHaveAttribute('href', `/admin/customers?customerId=${A}`);
    // A merged-away customer opens its survivor (the server's open ids win).
    rerender(<NameSpellingEvidence payload={payload} openCustomerIds={[B]} />);
    expect(screen.getByRole('link', { name: 'Open customer' })).toHaveAttribute('href', `/admin/customers?customerId=${B}`);
    // An unlinked call compares against the heard name and links nothing.
    rerender(<NameSpellingEvidence payload={JSON.stringify({ spelled_value: 'Serov', saved_value: 'Sirov', customer_ids: [], compared_against: { source: 'extracted', name: 'Quentrell Sirov' } })} />);
    expect(screen.getByText(/Compared against:/).parentElement).toHaveTextContent('name heard on this call');
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('renders nothing without a spelling', () => {
    const { container } = render(<NameSpellingEvidence payload={{ flag: 'name_spelling_differs' }} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('name-spelling card', () => {
  const card = { ...ordinary, id: 'ns', first_name: 'Quentrell', last_name: 'Sirov', feedback_verdict: null,
    reason_code: 'name_spelling_differs',
    payload: JSON.stringify({ flag: 'name_spelling_differs', spelled_value: 'Serov', saved_value: 'Sirov', quote: 'Caller: my last name is Serov, S-E-R-O-V' }) };
  const load = () => adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
    ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } } : { ok: true }));

  it('Resolve is admin-only: a non-admin sees Dismiss but no Resolve', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin={false} />);
    const el = (await screen.findByText('Quentrell Sirov')).closest('.py-4');
    expect(within(el).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    expect(within(el).queryByRole('button', { name: /^resolve$/i })).toBeNull();
  });

  it('has its own Resolve and Dismiss for an admin, no Accept/Deny', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Quentrell Sirov')).closest('.py-4');
    expect(within(el).queryByRole('button', { name: /accept/i })).toBeNull();
    expect(within(el).queryByRole('button', { name: /deny/i })).toBeNull();
    expect(within(el).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    expect(within(el).getByRole('button', { name: /^resolve$/i })).toBeInTheDocument();
  });

  it('Resolve is PUT /resolve with its version, never a /verdict', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Quentrell Sirov')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /^resolve$/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/ns/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: card.updated_at }),
    }));
    expect(adminFetch.mock.calls.some(([url]) => String(url).includes('/verdict'))).toBe(false);
  });
});

describe('last-name-heard-differently card', () => {
  it('shows both names with its own Resolve and Dismiss, and resolves with its version, never a verdict', async () => {
    const card = { ...ordinary, id: 'ln', first_name: 'Nora', last_name: 'Dell', feedback_verdict: null, reason_code: 'last_name_heard_differently',
      payload: JSON.stringify({ flag: 'last_name_heard_differently', heard_last_name: 'Tell', lead_last_name: 'Dell' }) };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } } : { ok: true }));
    render(<TriageInboxTabV2 isAdmin={false} />);
    const el = (await screen.findByText('Nora Dell')).closest('.py-4');
    expect(within(el).getByText('Last name heard two ways: confirm it')).toBeInTheDocument();
    expect(within(el).getByText('Heard on this call:').parentElement).toHaveTextContent('Tell');
    expect(within(el).queryByRole('button', { name: /accept|deny/i })).toBeNull();
    expect(within(el).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    fireEvent.click(within(el).getByRole('button', { name: 'Last name is confirmed' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/ln/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: card.updated_at }),
    }));
    expect(adminFetch.mock.calls.some(([url]) => String(url).includes('/verdict'))).toBe(false);
  });
});

describe('verdict 409 with its own instruction', () => {
  it('shows the server message for a relinked call instead of reloading and looping', async () => {
    const card = { ...ordinary, id: 'relinked', first_name: 'Relinked', last_name: 'Card', feedback_verdict: null };
    let listLoads = 0;
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) { listLoads += 1; return { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } }; }
      if (url === '/admin/triage/relinked/verdict') {
        throw Object.assign(new Error('This call was relinked to another customer since the card was filed — reprocess the call to refresh the card, then review it.'), { status: 409, code: 'CONFLICT_CUSTOMER_RELINKED' });
      }
      return { ok: true };
    });
    render(<TriageInboxTabV2 />);
    const el = (await screen.findByText('Relinked Card')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /accept/i }));
    expect(await screen.findByText(/reprocess the call to refresh the card/i)).toBeInTheDocument();
    expect(listLoads).toBe(1);
  });
});

// secondary_contact_captured review items carry the second person named on
// the call (a realtor's buyer, a landlord's tenant) — the card must show the
// operator WHO to confirm, in both payload shapes the server produces.
describe('LongDriveEvidence', () => {
  it('names the drive and the closer times of a call-booked visit', () => {
    render(<LongDriveEvidence payload={{ drive_warning: 'Adds about 55 min of driving.', closer_times: ['Thu, Jan 7, 10 AM adds about 8 min.'] }} />);
    expect(screen.getByText('Adds about 55 min of driving.')).toBeInTheDocument();
    expect(screen.getByText(/Thu, Jan 7, 10 AM/)).toBeInTheDocument();
  });
});

describe('ConfirmEvidence — missing first name', () => {
  const A = '11111111-2222-4333-8444-555555555555';
  const B = '66666666-7777-4888-8999-000000000000';
  it('links the customer listed on the task with neutral wording', () => {
    render(<ConfirmEvidence reasonCode="missing_first_name" payload={{ flag: 'missing_first_name', customer_ids: [A] }} />);
    expect(screen.getByRole('link', { name: 'Open customer' })).toHaveAttribute('href', `/admin/customers?customerId=${A}`);
    expect(screen.getByText(/the customer linked to this task/)).toBeInTheDocument();
  });

  it('links the record the server resolved (a merged-away customer opens its survivor) — codex #5559 r18', () => {
    render(<ConfirmEvidence reasonCode="missing_first_name" payload={{ flag: 'missing_first_name', customer_ids: [A] }} openCustomerIds={[B]} />);
    expect(screen.getByRole('link', { name: 'Open customer' })).toHaveAttribute('href', `/admin/customers?customerId=${B}`);
  });

  it('a pre-list card (scalar customer_id) reads as one listed customer', () => {
    render(<ConfirmEvidence reasonCode="missing_first_name" payload={{ flag: 'missing_first_name', customer_id: A }} />);
    expect(screen.getByRole('link', { name: 'Open customer' })).toHaveAttribute('href', `/admin/customers?customerId=${A}`);
  });

  it('several listed customers: plural wording and ONE link each, invalid ids dropped', () => {
    render(<ConfirmEvidence reasonCode="missing_first_name" payload={{ flag: 'missing_first_name', customer_ids: [A, B, A, 'not-a-uuid'] }} />);
    expect(screen.getByText(/the customers linked to this task/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open customer 1' })).toHaveAttribute('href', `/admin/customers?customerId=${A}`);
    expect(screen.getByRole('link', { name: 'Open customer 2' })).toHaveAttribute('href', `/admin/customers?customerId=${B}`);
    expect(screen.getAllByRole('link')).toHaveLength(2);
  });

  it('shows no customer link without a valid listed id, or on another reason', () => {
    const { unmount } = render(<ConfirmEvidence reasonCode="missing_first_name" payload={{ flag: 'missing_first_name', customer_ids: ['not-a-uuid'] }} />);
    expect(screen.queryByRole('link')).toBeNull();
    unmount();
    render(<ConfirmEvidence reasonCode="email_unverified" payload={{ flag: 'email_unverified', customer_ids: [A], customer_id: A }} />);
    expect(screen.queryByRole('link')).toBeNull();
  });
});

describe('FamilyEvidence — family account suggestions', () => {
  const A = '11111111-2222-4333-8444-555555555555';
  const B = '66666666-7777-4888-8999-000000000000';
  const payload = {
    flag: 'family_account_candidates',
    caller_name: 'Dana Lee',
    caller_phone: '+19415550101',
    account_holder_name: 'Angelina Testerson',
    holder_candidates: [
      { id: A, name: 'Angelina Testerson', city: 'Sarasota', address_matches: true },
      { id: B, name: 'Angelina Testerson', city: 'Bradenton', address_matches: false },
    ],
    customer_ids: [A, B],
    reason: 'Confirm, then link the call to this account.',
  };
  it('shows the caller, the named holder, each account with the address mark, and an Open customer link per account', () => {
    render(<FamilyEvidence payload={payload} />);
    expect(screen.getByText(/Dana Lee · calling from \+19415550101/)).toBeInTheDocument();
    expect(screen.getByText('Angelina Testerson')).toBeInTheDocument();
    expect(screen.getByText('Angelina Testerson · Sarasota · address matches')).toBeInTheDocument();
    expect(screen.getByText('Angelina Testerson · Bradenton')).toBeInTheDocument();
    expect(screen.getByText(/Confirm, then link the call to this account/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open customer 1' })).toHaveAttribute('href', `/admin/customers?customerId=${A}`);
    expect(screen.getByRole('link', { name: 'Open customer 2' })).toHaveAttribute('href', `/admin/customers?customerId=${B}`);
    expect(screen.queryByText(/Add first name on/)).not.toBeInTheDocument();
    expect(screen.queryByText(/more accounts share this name/)).not.toBeInTheDocument();
  });
  it('shows BOTH numbers when the calling number and the dictated callback differ', () => {
    render(<FamilyEvidence payload={{ ...payload, caller_callback_phone: '+19415550102' }} />);
    expect(screen.getByText(/Dana Lee · calling from \+19415550101 · callback \+19415550102/)).toBeInTheDocument();
  });
  it('says so when more accounts share the name than the card lists', () => {
    render(<FamilyEvidence payload={{ ...payload, more_accounts: true }} />);
    expect(screen.getByText(/more accounts share this name, search by name/)).toBeInTheDocument();
  });
  it('opens the server-resolved survivor for a merged candidate', () => {
    render(<FamilyEvidence payload={payload} openCustomerIds={[B, A]} />);
    expect(screen.getByRole('link', { name: 'Open customer 1' })).toHaveAttribute('href', `/admin/customers?customerId=${B}`);
  });
});

// 2026-10-10 call audit: the same card also suggests the caller's OWN account (no named holder).
describe('FamilyEvidence — the caller\'s own account', () => {
  const A = '11111111-2222-4333-8444-555555555555';
  it('shows the spoken number that matched the account (contact_phone_on_account)', () => {
    render(<FamilyEvidence payload={{
      flag: 'family_account_candidates', caller_name: null, caller_phone: '+19415550101',
      account_holder_name: null, match_basis: 'contact_phone_on_account', matched_contact_phones: ['+19415550177'],
      holder_candidates: [{ id: A, name: 'Angelina Testerson', city: 'Sampleton', address_matches: true, matched_phone: '+19415550177' }],
      customer_ids: [A], reason: 'The caller gave a phone number for another person, and an account carries that number.',
    }} />);
    expect(screen.getByText('Angelina Testerson · Sampleton · has the number +19415550177 · address matches')).toBeInTheDocument();
  });

  it('shows the caller, the suggested account and the reason, with no Named row', () => {
    render(<FamilyEvidence payload={{
      flag: 'family_account_candidates', caller_name: 'Robin Example', caller_phone: '+19415550101',
      account_holder_name: null, match_basis: 'caller_full_name',
      holder_candidates: [{ id: A, name: 'Robin Example', city: 'Sampleton', address_matches: false }],
      customer_ids: [A], reason: 'An account carries this caller\'s exact name under another phone number.',
    }} />);
    expect(screen.getByText(/Robin Example · calling from \+19415550101/)).toBeInTheDocument();
    expect(screen.getByText('Robin Example · Sampleton')).toBeInTheDocument();
    expect(screen.queryByText('Named')).not.toBeInTheDocument();
    expect(screen.getByText(/exact name under another phone number/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open customer' })).toHaveAttribute('href', `/admin/customers?customerId=${A}`);
  });
});

// The address-basis card asks the question and offers the two actions.
describe('FamilyEvidence — stated address on an account (Attach as contact / New customer)', () => {
  const A = '11111111-2222-4333-8444-555555555555';
  const payload = {
    flag: 'family_account_candidates', match_basis: 'stated_address_on_account',
    caller_name: 'Dana Bronner', caller_phone: '+19415550101', caller_role: 'family_member',
    question: "Dana Bronner called about Angelina Testerson's home. Add as a contact?",
    holder_candidates: [{ id: A, name: 'Angelina Testerson', city: 'Parrish', address_matches: true }],
    customer_ids: [A], reason: 'The caller gave the address of an existing account.',
  };
  const open = { canAttach: true, canNewCustomer: true };

  it('asks "<caller> called about <customer>\'s home. Add as a contact?" and files the role the call gave', () => {
    const onAttach = vi.fn();
    render(<FamilyEvidence payload={payload} {...open} onAttach={onAttach} />);
    expect(screen.getByText("Dana Bronner called about Angelina Testerson's home. Add as a contact?")).toBeInTheDocument();
    expect(screen.getByRole('combobox')).toHaveValue('family_member');
    fireEvent.click(screen.getByRole('button', { name: 'Attach as contact' }));
    expect(onAttach).toHaveBeenCalledWith(A, 'family_member');
  });
  it('sends the role the office picked', () => {
    const onAttach = vi.fn();
    render(<FamilyEvidence payload={payload} {...open} onAttach={onAttach} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'tenant' } });
    fireEvent.click(screen.getByRole('button', { name: 'Attach as contact' }));
    expect(onAttach).toHaveBeenCalledWith(A, 'tenant');
  });
  it('New customer is its own button', () => {
    const onNewCustomer = vi.fn();
    render(<FamilyEvidence payload={payload} {...open} onNewCustomer={onNewCustomer} />);
    fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
    expect(onNewCustomer).toHaveBeenCalledTimes(1);
  });
  it('shows no action when the server offers none (closed card, non-admin or gate off)', () => {
    render(<FamilyEvidence payload={payload} />);
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('an older-basis card keeps its text and gains only New customer when the server offers it', () => {
    render(<FamilyEvidence payload={{ ...payload, match_basis: 'caller_full_name', question: undefined }} {...open} canAttach={false} />);
    expect(screen.queryByText(/Add as a contact\?/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Attach/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'New customer' })).toBeInTheDocument();
  });
});

describe('family card actions on the page', () => {
  const A = '11111111-2222-4333-8444-555555555555';
  const familyCard = { ...ordinary, id: 'fam', first_name: 'Family', last_name: 'Card', reason_code: 'family_account_candidates',
    feedback_verdict: null, can_attach_contact: true, can_new_customer: true,
    payload: { match_basis: 'stated_address_on_account', caller_name: 'Dana Bronner', caller_role: 'family_member',
      holder_candidates: [{ id: A, name: 'Angelina Testerson', city: 'Parrish', address_matches: true }], customer_ids: [A] } };
  const listWith = (actionResult) => adminFetch.mockImplementation(async (url) => (
    url.startsWith('/admin/triage?') ? { items: [familyCard], counts: { open: 1, resolved: 0, dismissed: 0 } } : actionResult));

  it('Attach posts the chosen account, the role and the card version', async () => {
    listWith({ ok: true });
    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('Family Card');
    fireEvent.click(screen.getByRole('button', { name: 'Attach as contact' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/fam/attach-contact', {
      method: 'POST', body: JSON.stringify({ customer_id: A, role: 'family_member', expected_updated_at: familyCard.updated_at }),
    }));
  });
  it('says so when New customer closed the card but the call was not reprocessed', async () => {
    listWith({ ok: true, reprocess: { started: false, customer_created: false, reason: 'already_processing' } });
    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('Family Card');
    fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
    expect(await screen.findByText(/no customer was created: the call was not reprocessed, or the pass found nothing/)).toBeInTheDocument();
  });
  it('says so too when the pass ran but created no customer', async () => {
    listWith({ ok: true, reprocess: { started: true, customer_created: false } });
    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('Family Card');
    fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
    expect(await screen.findByText(/no customer was created: the call was not reprocessed, or the pass found nothing/)).toBeInTheDocument();
  });
});

describe('ConfirmEvidence — dispute recovery task', () => {
  it('names the promised follow-up the hold kept from booking', () => {
    render(<ConfirmEvidence payload={{
      flag: 'auto_booking_skipped_after_approval',
      follow_up_plan: { scheduled_date: '2026-10-09', window_start: '10:00:00' },
    }} />);
    expect(screen.getByText('Promised follow-up:')).toBeInTheDocument();
    expect(screen.getByText(/Visit 2 was promised for Fri, Oct 9, 10:00 AM/)).toBeInTheDocument();
  });
});

describe('ConfirmEvidence — retained visit', () => {
  it('names the retained appointment as address-correction work, not a second booking', () => {
    render(<ConfirmEvidence payload={{ flag: 'auto_booking_skipped_after_approval', retained_service_id: 'svc-9', retained_scheduled_date: '2026-10-02' }} />);
    expect(screen.getByText('Retained visit:')).toBeInTheDocument();
    expect(screen.getByText(/Visit svc-9 on 2026-10-02 was kept on the caller-stated number/)).toBeInTheDocument();
  });
});

describe('ConfirmEvidence — house-number conflict', () => {
  it('shows both whole doors: the stated unit and the on-file unit', () => {
    render(<ConfirmEvidence payload={{
      flag: 'on_file_house_number_conflict',
      stated_street: '1250 Example Street', stated_unit: 'Apt 2',
      on_file_address: { address_line1: '1260 Example Street', address_line2: 'Apt 3' },
    }} />);
    expect(screen.getByText('1250 Example Street, Apt 2')).toBeInTheDocument();
    expect(screen.getByText('1260 Example Street, Apt 3')).toBeInTheDocument();
  });
  it('shows the caller\'s own words when Address Validation corrected the number', () => {
    render(<ConfirmEvidence payload={{
      flag: 'on_file_house_number_conflict',
      stated_street: '1250 Example Street', spoken_street: '1240 Example Street',
      on_file_address: { address_line1: '1260 Example Street' },
    }} />);
    expect(screen.getByText('Caller said:')).toBeInTheDocument();
    expect(screen.getByText('1240 Example Street, validated as 1250 Example Street')).toBeInTheDocument();
  });
});

describe('ConfirmEvidence — secondary contact', () => {
  it('renders the V2 nested shape (name_full / phone_e164) from the deterministic-flags insert', () => {
    render(<ConfirmEvidence payload={{
      flag: 'secondary_contact_captured',
      secondary_contact: {
        name_full: 'Joseph Haught', first_name: null, last_name: null,
        phone_e164: '+19542901693', email: 'joseph.haught89431@gmail.com',
        role: 'home_buyer', wants_notifications: true,
      },
    }} />);
    expect(screen.getByText('Second contact:')).toBeInTheDocument();
    const row = screen.getByText('Second contact:').parentElement;
    expect(row).toHaveTextContent('Joseph Haught');
    expect(row).toHaveTextContent('(home buyer)');
    expect(row).toHaveTextContent('+19542901693');
    expect(row).toHaveTextContent('joseph.haught89431@gmail.com');
    expect(row).toHaveTextContent('caller asked they get notifications');
  });

  it('renders the flat shape (first/last + phone) from the processor insert', () => {
    render(<ConfirmEvidence payload={JSON.stringify({
      flag: 'secondary_contact_captured',
      secondary_contact: {
        first_name: 'Joseph', last_name: 'Haught', phone: '+19542901693',
        email: null, role: 'home_buyer', wants_notifications: false,
      },
    })} />);
    const row = screen.getByText('Second contact:').parentElement;
    expect(row).toHaveTextContent('Joseph Haught');
    expect(row).toHaveTextContent('+19542901693');
    expect(row).not.toHaveTextContent('caller asked they get notifications');
  });

  it('renders nothing for payloads with no evidence (unchanged behavior)', () => {
    const { container } = render(<ConfirmEvidence payload={{ flag: 'missing_last_name' }} />);
    expect(container.firstChild).toBeNull();
  });
});

// missing_unit_number asks the office to collect a condo/townhome unit
// number. Without the building it is about, the card is unactionable — the
// server stamps it at filing time (buildTriageItem), so the card must show it.
describe('ConfirmEvidence — unit-number ask', () => {
  it('names the building the unit is needed for', () => {
    render(<ConfirmEvidence payload={{
      flag: 'missing_unit_number',
      unit_ask_building: { street_line_1: '100 Example Condo Ct', city: 'Bradenton', postal_code: '34212' },
    }} />);
    const row = screen.getByText('Unit needed for:').parentElement;
    expect(row).toHaveTextContent('100 Example Condo Ct, Bradenton, 34212');
  });

  it('omits absent place parts rather than rendering empty separators', () => {
    render(<ConfirmEvidence payload={JSON.stringify({
      flag: 'missing_unit_number',
      unit_ask_building: { street_line_1: '100 Example Condo Ct', city: null, postal_code: null },
    })} />);
    const row = screen.getByText('Unit needed for:').parentElement;
    expect(row).toHaveTextContent('100 Example Condo Ct');
    expect(row).not.toHaveTextContent(',');
  });

  it('shows the unit the customer texted back, beside the ask', () => {
    render(<ConfirmEvidence payload={{
      flag: 'missing_unit_number',
      unit_ask_building: { street_line_1: '100 Example Condo Ct', city: 'Bradenton', postal_code: '34212' },
      customer_reply_unit: 'Apt 204',
      customer_reply_at: '2026-09-03T14:05:00.000Z',
    }} />);
    const row = screen.getByText('Customer replied:').parentElement;
    expect(row).toHaveTextContent('Apt 204');
    expect(row).toHaveTextContent('by text');
    expect(row).toHaveTextContent('ET');
    expect(screen.getByText('Unit needed for:').parentElement).toHaveTextContent('100 Example Condo Ct');
  });

  it('renders nothing when the stamp carries no street', () => {
    const { container } = render(<ConfirmEvidence payload={{
      flag: 'missing_unit_number',
      unit_ask_building: { street_line_1: null, city: 'Bradenton', postal_code: '34212' },
    }} />);
    expect(container.firstChild).toBeNull();
  });
});

describe('street-level address hold card', () => {
  const holdPayload = {
    origin: 'voice_agent', street_level_address: true, scheduled_service_id: 'visit-1',
    address_on_file: '1234 Sample Newbuild Trl, Parrish, FL, 34219', visit_when: '2026-10-05 13:00',
    visit_link: '/admin/dispatch?tab=schedule&date=2026-10-05&appointment=visit-1',
  };

  it('ConfirmEvidence shows the form address, the visit and an Open visit link', () => {
    render(<ConfirmEvidence payload={holdPayload} />);
    expect(screen.getByText('Form address:').parentElement).toHaveTextContent('1234 Sample Newbuild Trl, Parrish, FL, 34219');
    expect(screen.getByText('Visit:').parentElement).toHaveTextContent('Visit: Mon, Oct 5, 1:00 PM');
    expect(screen.queryByText('To resolve:')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open visit' })).toHaveAttribute('href', holdPayload.visit_link);
  });

  it.each([['2027-01-13 13:00', 'Wed, Jan 13, 1:00 PM'], ['2026-07-04 00:30', 'Sat, Jul 4, 12:30 AM'], ['2027-01-13', 'Wed, Jan 13'], ['Mon Oct 5, 1 PM', 'Mon Oct 5, 1 PM'], [null, '']])('writes the visit slot %s as "%s"', (when, text) => {
    expect(visitWhenText(when)).toBe(text);
  });

  it('names a held address apart from an ordinary AI booking, and leaves out a missing call summary', async () => {
    const card = (id, payload) => ({ ...ordinary, id, first_name: id, last_name: 'Card', reason_code: 'outbound_booking_review', summary: null, payload: JSON.stringify(payload) });
    adminFetch.mockImplementation(async () => ({ items: [card('Hold', holdPayload), card('Plain', { scheduled_service_id: 'visit-2' })], counts: { open: 2, resolved: 0, dismissed: 0 } }));
    render(<TriageInboxTabV2 />);
    const of = async (name) => within((await screen.findByText(name)).closest('.py-4'));
    expect((await of('Hold Card')).getByText('Address not confirmed')).toBeInTheDocument();
    expect((await of('Plain Card')).getByText('Booking not confirmed')).toBeInTheDocument();
    expect(screen.queryByText(/No summary/)).not.toBeInTheDocument();
  });

  it('does not render a link that leaves the admin app', () => {
    render(<ConfirmEvidence payload={{ ...holdPayload, visit_link: 'https://example.com/x' }} />);
    expect(screen.queryByRole('link', { name: 'Open visit' })).not.toBeInTheDocument();
  });

  it('hides Accept and Deny; Dismiss stays so the card can close once the visit is cancelled (the server refuses it while the visit is unconfirmed)', async () => {
    const hold = { ...ordinary, id: 'hold', first_name: 'Hold', last_name: 'Card', reason_code: 'outbound_booking_review',
      feedback_verdict: null, payload: JSON.stringify(holdPayload) };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [hold], counts: { open: 1, resolved: 0, dismissed: 0 } }
      : { success: true }));
    render(<TriageInboxTabV2 />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    expect(within(card).queryByRole('button', { name: /accept/i })).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /deny/i })).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    expect(within(card).getByRole('link', { name: 'Open visit' })).toBeInTheDocument();
  });

  it('a Dismiss refused while the visit is unconfirmed shows the server instruction, not the stale-card message', async () => {
    const hold = { ...ordinary, id: 'hold', first_name: 'Hold', last_name: 'Card', reason_code: 'outbound_booking_review',
      feedback_verdict: null, payload: JSON.stringify(holdPayload) };
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) return { items: [hold], counts: { open: 1, resolved: 0, dismissed: 0 } };
      throw Object.assign(new Error('Confirm, correct, or cancel the visit itself.'), { status: 409, code: 'STREET_LEVEL_HOLD_PENDING' });
    });
    render(<TriageInboxTabV2 />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /dismiss/i }));
    const dialogButtons = await screen.findAllByRole('button', { name: /dismiss/i });
    fireEvent.click(dialogButtons[dialogButtons.length - 1]);
    await waitFor(() => expect(screen.getByText('Confirm, correct, or cancel the visit itself.')).toBeInTheDocument());
  });
});

describe('street-level address hold: office confirm', () => {
  const holdPayload = {
    origin: 'voice_agent', street_level_address: true, scheduled_service_id: 'visit-1',
    address_on_file: '1234 Sample Newbuild Trl, Parrish, FL, 34219', visit_when: 'Mon Oct 5, 1 PM',
    visit_link: '/admin/dispatch?tab=schedule&date=2026-10-05&appointment=visit-1',
  };
  const hold = { ...ordinary, id: 'hold', first_name: 'Hold', last_name: 'Card', reason_code: 'outbound_booking_review',
    feedback_verdict: null, payload: JSON.stringify(holdPayload), visit_address: '1234 Sample Newbuild Trl, Parrish, FL, 34219' };
  const mockList = (confirmImpl) => adminFetch.mockImplementation(async (url, opts) => {
    if (url.startsWith('/admin/triage?')) return { items: [hold], counts: { open: 1, resolved: 0, dismissed: 0 } };
    if (confirmImpl && url.includes('/status')) return confirmImpl(url, opts);
    return { success: true };
  });

  it('an admin sees "Confirm address & book"; the dialog shows the form address and keeps the button off until the read-back box is ticked', async () => {
    mockList();
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    expect(await screen.findByText('1234 Sample Newbuild Trl, Parrish, FL, 34219', { selector: 'div' })).toBeInTheDocument();
    const go = screen.getByRole('button', { name: /^confirm & book$/i });
    expect(go).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/read this address back to the customer/i));
    expect(go).not.toBeDisabled();
  });

  it('confirming calls the EXISTING admin status route with status confirmed for the linked visit, then reloads the inbox', async () => {
    mockList(async () => ({ success: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    fireEvent.click(await screen.findByLabelText(/read this address back to the customer/i));
    fireEvent.click(screen.getByRole('button', { name: /^confirm & book$/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/dispatch/visit-1/status', { method: 'PUT', body: JSON.stringify({ status: 'confirmed', expected_service_address: '1234 Sample Newbuild Trl, Parrish, FL, 34219' }) }));
    await waitFor(() => expect(adminFetch.mock.calls.filter(([u]) => u.startsWith('/admin/triage?')).length).toBeGreaterThanOrEqual(2));
  });

  it('a refused confirm shows the server message and does not reload', async () => {
    mockList(async () => { throw Object.assign(new Error('Office must confirm the address first.'), { status: 409 }); });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    fireEvent.click(await screen.findByLabelText(/read this address back to the customer/i));
    fireEvent.click(screen.getByRole('button', { name: /^confirm & book$/i }));
    await waitFor(() => expect(screen.getByText('Office must confirm the address first.')).toBeInTheDocument());
  });

  it('a non-admin sees no confirm button, only the note', async () => {
    mockList();
    render(<TriageInboxTabV2 isAdmin={false} />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    expect(within(card).queryByRole('button', { name: /confirm address/i })).not.toBeInTheDocument();
    expect(within(card).getByText(/needs an admin/i)).toBeInTheDocument();
  });

  it('the dialog shows the visit\'s LIVE address, labelled "Current visit address", when a correction made it differ', async () => {
    const corrected = { ...hold, visit_address: '1240 Sample Newbuild Trl, Parrish, FL, 34219' };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [corrected], counts: { open: 1, resolved: 0, dismissed: 0 } } : { success: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    expect(await screen.findByText('Current visit address')).toBeInTheDocument();
    expect(screen.getByText('1240 Sample Newbuild Trl, Parrish, FL, 34219')).toBeInTheDocument();
    expect(screen.queryByText('1234 Sample Newbuild Trl, Parrish, FL, 34219')).not.toBeInTheDocument();
  });

  it('an unchanged live address (formatting aside) shows once, with no "Current visit address" label', async () => {
    const same = { ...hold, visit_address: '1234 sample newbuild trl, parrish, fl 34219' };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [same], counts: { open: 1, resolved: 0, dismissed: 0 } } : { success: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    expect(await screen.findByText('1234 sample newbuild trl, parrish, fl 34219', { selector: 'div' })).toBeInTheDocument();
    expect(screen.queryByText('Current visit address')).not.toBeInTheDocument();
  });

  it('sends the address the dialog SHOWED (the live one), and a server address_changed refusal is shown, not swallowed', async () => {
    const corrected = { ...hold, visit_address: '1240 Sample Newbuild Trl, Parrish, FL, 34219' };
    adminFetch.mockImplementation(async (url, opts) => {
      if (url.startsWith('/admin/triage?')) return { items: [corrected], counts: { open: 1, resolved: 0, dismissed: 0 } };
      throw Object.assign(new Error('The visit address changed since you opened this.'), { status: 409, code: 'address_changed', body: opts });
    });
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    fireEvent.click(await screen.findByLabelText(/read this address back to the customer/i));
    fireEvent.click(screen.getByRole('button', { name: /^confirm & book$/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/dispatch/visit-1/status', { method: 'PUT', body: JSON.stringify({ status: 'confirmed', expected_service_address: '1240 Sample Newbuild Trl, Parrish, FL, 34219' }) }));
    await waitFor(() => expect(screen.getByText('The visit address changed since you opened this.')).toBeInTheDocument());
  });

  it('the dialog shows the visit\'s LIVE slot (a moved hold), not the booking-time one the card captured', async () => {
    // The list endpoint refreshes payload.visit_when from the visit when SmartRebooker / an admin moved it.
    const moved = { ...hold, payload: JSON.stringify({ ...holdPayload, visit_when: '2026-10-12 14:00' }) };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [moved], counts: { open: 1, resolved: 0, dismissed: 0 } } : { success: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    expect(await screen.findByText('Visit: Mon, Oct 12, 2:00 PM')).toBeInTheDocument();
    expect(screen.queryByText(/Mon Oct 5, 1 PM/)).not.toBeInTheDocument();
  });

  it('with no live slot on the row, the dialog falls back to the slot the card captured', async () => {
    mockList();
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    expect(await screen.findByText('Visit: Mon Oct 5, 1 PM')).toBeInTheDocument();
  });

  it('keeps Confirm disabled when the live visit address did not load', async () => {
    const noLive = { ...hold, visit_address: undefined };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [noLive], counts: { open: 1, resolved: 0, dismissed: 0 } } : { success: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    fireEvent.click(await screen.findByLabelText(/read this address back to the customer/i));
    expect(screen.getByText(/current address did not load/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^confirm & book$/i })).toBeDisabled();
  });

  it('addresses that differ only by where the spaces fall are different (1 23rd Ave is not 12 3rd Ave) and the LIVE one is shown', async () => {
    const tricky = { ...hold, payload: JSON.stringify({ ...holdPayload, address_on_file: '1 23rd Ave, Parrish, FL, 34219' }), visit_address: '12 3rd Ave, Parrish, FL, 34219' };
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: [tricky], counts: { open: 1, resolved: 0, dismissed: 0 } } : { success: true }));
    render(<TriageInboxTabV2 isAdmin />);
    const card = (await screen.findByText('Hold Card')).closest('.py-4');
    fireEvent.click(within(card).getByRole('button', { name: /confirm address/i }));
    expect(await screen.findByText('Current visit address')).toBeInTheDocument();
    expect(screen.getByText('12 3rd Ave, Parrish, FL, 34219')).toBeInTheDocument();
    expect(screen.queryByText('1 23rd Ave, Parrish, FL, 34219')).not.toBeInTheDocument();
  });
});

describe('Save to notes on second-contact cards', () => {
  const contact = { name_full: 'Pat Sample', phone_e164: '+19415550123', email: 'pat.sample@example.com', role: 'property_owner' };
  const card = (id, name, payload) => ({ ...ordinary, id, first_name: name, last_name: 'Contact', reason_code: 'secondary_contact_captured',
    feedback_verdict: null, payload: { flag: 'secondary_contact_captured', ...payload } });
  // The server marks the cards the action applies to; the screen only reads the flag.
  const secondCard = { ...card('second', 'Second', { secondary_contact: contact }), can_save_contact_note: true };
  const refused = [
    card('unmarked', 'Unmarked', { secondary_contact: contact }),
    { ...card('refused', 'Refused', { secondary_contact: { ...contact, wants_notifications: true } }), can_save_contact_note: false },
  ];
  const mirrorOnly = { ...card('mirror', 'Mirror', { secondary_contact: contact, secondary_contacts: [contact] }), can_save_contact_note: true };
  let listItems;

  beforeEach(() => {
    listItems = [secondCard, mirrorOnly, ...refused, ordinary];
    adminFetch.mockImplementation(async (url) => (url.startsWith('/admin/triage?')
      ? { items: listItems, counts: { open: listItems.length, resolved: 0, dismissed: 0 } }
      : { ok: true }));
  });

  it('shows the button only on a card the server marked as saveable', async () => {
    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('Second Contact');
    const buttons = (name) => within(screen.getByText(name).closest('.py-4')).queryAllByRole('button', { name: 'Save to notes' });
    expect(buttons('Second Contact')).toHaveLength(1);
    expect(buttons('Mirror Contact')).toHaveLength(1);
    for (const c of refused) expect(buttons(`${c.first_name} Contact`)).toHaveLength(0);
    expect(buttons('Ordinary Card')).toHaveLength(0);
  });

  it('hides the button from a non-admin', async () => {
    render(<TriageInboxTabV2 isAdmin={false} />);
    await screen.findByText('Second Contact');
    expect(screen.queryByRole('button', { name: 'Save to notes' })).not.toBeInTheDocument();
  });

  it('posts the displayed card version to the save-contact-note route and reloads the list', async () => {
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Second Contact')).closest('.py-4');
    listItems = listItems.filter((i) => i.id !== 'second');
    fireEvent.click(within(el).getByRole('button', { name: 'Save to notes' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
      '/admin/triage/second/save-contact-note',
      { method: 'POST', body: JSON.stringify({ expected_updated_at: secondCard.updated_at }) },
    ));
    await waitFor(() => expect(screen.queryByText('Second Contact')).not.toBeInTheDocument());
  });

  it('reloads and shows the server message on a stale card or a call with no linked customer', async () => {
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Second Contact')).closest('.py-4');
    const err = Object.assign(new Error('Card changed since it was displayed — reload and review the latest'), { status: 409 });
    adminFetch.mockImplementation(async (url) => {
      if (url.includes('/save-contact-note')) throw err;
      return { items: listItems, counts: { open: listItems.length, resolved: 0, dismissed: 0 } };
    });
    const listCalls = () => adminFetch.mock.calls.filter(([url]) => url.startsWith('/admin/triage?')).length;
    const before = listCalls();
    fireEvent.click(within(el).getByRole('button', { name: 'Save to notes' }));
    expect(await screen.findByText(/Card changed since it was displayed/)).toBeInTheDocument();
    expect(listCalls()).toBe(before + 1);
    expect(screen.getByText('Second Contact')).toBeInTheDocument();
  });
});

describe('held lines panel on the page', () => {
  const line = { hold_id: 'h1', phone_e164: '+19415550100', held_at: '2026-10-01T15:00:00.000Z', source_call_log_id: 'call-9',
    call_created_at: '2026-10-01T14:50:00.000Z', first_name: 'Relay', last_name: 'Caller', card_id: 'tn-old', card_status: 'resolved',
    card_updated_at: '2026-10-02T10:00:00.000Z', blocked_by_ownership_card: false };

  function wire({ lines, release }) {
    let held = lines;
    adminFetch.mockImplementation(async (url, opts) => {
      if (url.startsWith('/admin/triage?')) return { items: [], counts: { open: 0, resolved: 0, dismissed: 0 } };
      if (url === '/admin/triage/held-lines') return { lines: held };
      if (url === `/admin/triage/${line.card_id}/resolve` && opts?.method === 'PUT') {
        const out = release || { ok: true, callback_number: { disclaimed_number_hold: 'cleared', number_holds_cleared: 1 } };
        if (!release) held = [];
        return out;
      }
      return { ok: true };
    });
  }

  it('a technician is not offered the chip or the panel (the route is admin-only), and nothing is fetched; an admin sees the chip', async () => {
    wire({ lines: [line] });
    const { unmount } = render(<TriageInboxTabV2 isAdmin={false} />);
    await screen.findByText('No calls awaiting review.');
    expect(screen.queryByRole('button', { name: /held lines/i })).not.toBeInTheDocument();
    expect(adminFetch).not.toHaveBeenCalledWith('/admin/triage/held-lines');
    unmount();
    render(<TriageInboxTabV2 isAdmin />);
    expect(await screen.findByRole('button', { name: /held lines/i })).toBeInTheDocument();
  });

  it('loads only when opened, then lists one row per line with its number, since-date, call and card state', async () => {
    wire({ lines: [line, { ...line, hold_id: 'h2', source_call_log_id: 'call-10', card_id: 'tn-2', held_at: '2026-10-05T15:00:00.000Z' }] });
    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('No calls awaiting review.');
    expect(adminFetch).not.toHaveBeenCalledWith('/admin/triage/held-lines');
    fireEvent.click(screen.getByRole('button', { name: /held lines/i }));
    const row = await screen.findByTestId('held-line');
    expect(screen.getAllByTestId('held-line')).toHaveLength(1); // the same line from two calls is one row
    expect(row.textContent).toContain('+19415550100');
    expect(row.textContent).toContain('Held since Oct 1, 2026');
    expect(row.textContent).toContain('Relay Caller');
    expect(row.textContent).toContain('Card resolved');
    expect(row.textContent).toContain('1 more call hold this line');
  });

  it('"Line can get texts" asks the same confirm, resolves the card with line_can_get_texts, then reloads the panel', async () => {
    wire({ lines: [line] });
    render(<TriageInboxTabV2 isAdmin />);
    fireEvent.click(await screen.findByRole('button', { name: /held lines/i }));
    const row = await screen.findByTestId('held-line');
    fireEvent.click(within(row).getByRole('button', { name: /line can get texts/i }));
    expect(adminFetch).not.toHaveBeenCalledWith(`/admin/triage/tn-old/resolve`, expect.anything());
    expect(await screen.findByText(/Texts to \+19415550100 will resume/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /texts will resume/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/tn-old/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: line.card_updated_at, line_can_get_texts: true, line_e164: line.phone_e164 }),
    }));
    expect(await screen.findByText('No held lines.')).toBeInTheDocument();
  });

  it('shows the server\'s deferred message and keeps the line listed', async () => {
    const message = 'Card closed, but the line stays blocked for texts: this call also has an open "not my number" card. Resolve that card first.';
    wire({ lines: [{ ...line, blocked_by_ownership_card: true }], release: { ok: true, callback_number: { disclaimed_number_hold: 'kept', release: 'deferred', message } } });
    render(<TriageInboxTabV2 isAdmin />);
    fireEvent.click(await screen.findByRole('button', { name: /held lines/i }));
    const row = await screen.findByTestId('held-line');
    expect(row.textContent).toContain('open "not my number" card');
    fireEvent.click(within(row).getByRole('button', { name: /line can get texts/i }));
    fireEvent.click(await screen.findByRole('button', { name: /texts will resume/i }));
    expect(await screen.findAllByText(/the line stays blocked for texts/)).not.toHaveLength(0);
    await waitFor(() => expect(adminFetch.mock.calls.filter(([u]) => u === '/admin/triage/held-lines').length).toBe(2));
    expect(screen.getByText(/the line stays blocked for texts/)).toBeInTheDocument();
    expect(screen.getAllByTestId('held-line')).toHaveLength(1);
  });

  it('with two lines on one call, each row releases ITS line (line_e164), not the call\'s newest', async () => {
    const other = { ...line, hold_id: 'h9', phone_e164: '+19415557777', held_at: '2026-10-03T15:00:00.000Z' };
    wire({ lines: [other, line] });
    render(<TriageInboxTabV2 isAdmin />);
    fireEvent.click(await screen.findByRole('button', { name: /held lines/i }));
    const rows = await screen.findAllByTestId('held-line');
    expect(rows).toHaveLength(2);
    const older = rows.find((r) => r.textContent.includes('+19415550100'));
    fireEvent.click(within(older).getByRole('button', { name: /line can get texts/i }));
    expect(await screen.findByText(/Texts to \+19415550100 will resume/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /texts will resume/i }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/tn-old/resolve', {
      method: 'PUT', body: JSON.stringify({ expected_updated_at: line.card_updated_at, line_can_get_texts: true, line_e164: '+19415550100' }),
    }));
  });

  it('a line someone else already released shows the server\'s message and reloads the panel', async () => {
    wire({ lines: [line] });
    const base = adminFetch.getMockImplementation();
    adminFetch.mockImplementation(async (url, opts) => {
      if (url === '/admin/triage/tn-old/resolve') throw Object.assign(new Error('That line is no longer held by this call. Reload the held lines and review the latest.'), { status: 409, code: 'NO_TEXT_LINE_NOT_HELD' });
      return base(url, opts);
    });
    render(<TriageInboxTabV2 isAdmin />);
    fireEvent.click(await screen.findByRole('button', { name: /held lines/i }));
    fireEvent.click(within(await screen.findByTestId('held-line')).getByRole('button', { name: /line can get texts/i }));
    fireEvent.click(await screen.findByRole('button', { name: /texts will resume/i }));
    expect(await screen.findByText(/That line is no longer held by this call/)).toBeInTheDocument();
    await waitFor(() => expect(adminFetch.mock.calls.filter(([u]) => u === '/admin/triage/held-lines').length).toBe(2));
  });

  it('releasing from the normal inbox card (Line can get texts, or Phones are updated) refreshes an open panel', async () => {
    const card = { ...ordinary, id: 'tn', first_name: 'Relay', last_name: 'Caller', feedback_verdict: null, reason_code: 'text_number_differs',
      payload: JSON.stringify({ flag: 'text_number_differs', ani_phone: '+19415550100' }) };
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) return { items: [card], counts: { open: 1, resolved: 0, dismissed: 0 } };
      if (url === '/admin/triage/held-lines') return { lines: [line] };
      return { ok: true, callback_number: { disclaimed_number_hold: 'cleared', number_holds_cleared: 1 } };
    });
    render(<TriageInboxTabV2 isAdmin />);
    fireEvent.click(await screen.findByRole('button', { name: /held lines/i }));
    await screen.findByTestId('held-line');
    const heldLoads = () => adminFetch.mock.calls.filter(([u]) => u === '/admin/triage/held-lines').length;
    expect(heldLoads()).toBe(1);
    const el = (await screen.findByText('Relay Caller')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /line can get texts/i }));
    fireEvent.click(await screen.findByRole('button', { name: /texts will resume/i }));
    await waitFor(() => expect(heldLoads()).toBe(2));
  });




});

// GATE_CALL_PREPAY_CHOICE: the caller chose annual prepay on a call the pipeline booked. The server decides what the tap can
// do right now (item.call_prepay), so the screen holds no copy of the eligibility rule.
describe('call_prepay_choice card', () => {
  const prepayCard = {
    id: 'pp', call_log_id: 'call-9', first_name: 'Pat', last_name: 'Sampleton', reason_code: 'call_prepay_choice', status: 'open',
    updated_at: '2026-10-29T15:00:00.000Z', created_at: '2026-10-29T14:00:00.000Z', severity: 'advisory',
    payload: JSON.stringify({
      flag: 'call_prepay_choice', billing_choice: 'annual_prepay', service_type: 'Quarterly Pest Control Service', cadence: 'quarterly',
      covered_visits: 4, first_visit_date: '2026-11-10', invoice_total: 472,
    }),
    call_prepay: { can_accept: true, amount: 472, message: null, preview_token: 'tok-terms-1' },
  };
  const load = (item = prepayCard) => adminFetch.mockImplementation(async (url) => (
    String(url).startsWith('/admin/triage?')
      ? { items: [item], counts: { open: 1, resolved: 0, dismissed: 0 } }
      : { ok: true }));

  it('shows the plan and the amount, and the one tap runs the version-bound accept route, never a call verdict', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByText('Caller chose annual prepay: accept the estimate')).toBeInTheDocument();
    expect(within(el).getByText(/Quarterly Pest Control Service · quarterly · 4 visits a year/)).toBeInTheDocument();
    expect(within(el).getByText(/\$472 \(a draft; it is not sent\)/)).toBeInTheDocument();
    expect(within(el).queryByRole('button', { name: /^accept$/i })).toBeNull();
    expect(within(el).queryByRole('button', { name: /deny/i })).toBeNull();
    fireEvent.click(within(el).getByRole('button', { name: 'Accept as annual prepay ($472)' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/pp/accept-call-prepay', {
      method: 'POST', body: JSON.stringify({ expected_updated_at: prepayCard.updated_at, preview_token: 'tok-terms-1' }),
    }));
    expect(adminFetch.mock.calls.some(([url]) => String(url).includes('/verdict'))).toBe(false);
  });

  it('shows the live plan the terms token covers, not the facts the card was filed with', async () => {
    load({ ...prepayCard, call_prepay: { ...prepayCard.call_prepay, plan: { service_type: 'Quarterly Pest Control Service', cadence: 'quarterly', covered_visits: 4, first_visit_date: '2026-11-12' } } });
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByText(/2026-11-12/)).toBeInTheDocument();
  });

  it('the button promises no text or email: the server files no card for a termite estimate', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).queryByText(/termite notice/)).toBeNull();
    expect(within(el).getByRole('button', { name: 'Accept as annual prepay ($472)' }).getAttribute('title')).toMatch(/The customer gets no text or email\./);
  });

  it('shows the server\'s plain reason and no accept button when the tap would be refused', async () => {
    load({ ...prepayCard, call_prepay: { can_accept: false, amount: 472, message: 'That estimate is no longer open (it was accepted, declined or expired). Nothing was accepted.' } });
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByText(/That estimate is no longer open/)).toBeInTheDocument();
    expect(within(el).queryByRole('button', { name: /Accept as annual prepay/ })).toBeNull();
  });

  it('a 409 refusal reloads the list and shows the server\'s message', async () => {
    adminFetch.mockImplementation(async (url) => {
      if (String(url).includes('/accept-call-prepay')) throw Object.assign(new Error('Someone already accepted this estimate. Nothing was accepted.'), { status: 409 });
      return { items: [prepayCard], counts: { open: 1, resolved: 0, dismissed: 0 } };
    });
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    fireEvent.click(within(el).getByRole('button', { name: /Accept as annual prepay/ }));
    expect(await screen.findByText('Someone already accepted this estimate. Nothing was accepted.')).toBeInTheDocument();
  });

  it('Resolve is the only other action, admin-only; the evidence offers no accept to a non-admin', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByRole('button', { name: /^resolve$/i })).toBeInTheDocument();
    cleanup();
    render(<CallPrepayEvidence payload={prepayCard.payload} callPrepay={prepayCard.call_prepay} isOpenView isAdmin={false} onAcceptPrepay={() => {}} />);
    expect(screen.queryByRole('button', { name: /Accept as annual prepay/ })).toBeNull();
    expect(screen.getByText('Accepting needs an admin.')).toBeInTheDocument();
  });

  it('a scheduling card whose call chose annual prepay says so in its evidence', () => {
    render(<ConfirmEvidence reasonCode="not_confirmed" payload={JSON.stringify({ scheduling_window: { billing_choice: 'annual_prepay' } })} />);
    expect(screen.getByText(/Billing:/).parentElement).toHaveTextContent('Caller chose annual prepay');
  });
});

// GATE_CALL_PHONE_YES_ACCEPT: a call booked a pest visit while the customer had an open estimate. The card says what the
// call reader heard (the caller's yes in their words, or "No yes heard"), the shadow line, and links the estimate.
describe('call_phone_yes card', () => {
  const card = (payload) => ({
    ...ordinary, id: 'py', call_log_id: 'call-11', first_name: 'Pat', last_name: 'Sampleton', reason_code: 'call_phone_yes',
    feedback_verdict: null, severity: 'advisory', payload: JSON.stringify({ flag: 'call_phone_yes', ...payload }),
  });
  const load = (item) => adminFetch.mockImplementation(async (url) => (String(url).startsWith('/admin/triage?')
    ? { items: [item], counts: { open: 1, resolved: 0, dismissed: 0 } } : { ok: true }));

  it("a yes: the caller's words, the shadow line and the estimate; Resolve and Dismiss, never a call verdict", async () => {
    load(card({
      yes_heard: true, billing_choice: 'per_application', estimate_id: 'est-7', yes_call_log_id: 'call-10',
      yes_at: '2026-11-12T21:09:00.000Z', caller_words: "Let's do the quarterly, bill me each time.",
      auto_would_accept: false, auto_reason: 'more_than_one_estimate', auto_message: 'The customer has more than one open estimate.',
    }));
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByText('Call booked a visit on an open estimate')).toBeInTheDocument();
    expect(within(el).getByText(/Caller said yes to pay per application · Nov 12, 4:09\sPM ET/)).toBeInTheDocument();
    expect(within(el).getByText(/\u201cLet's do the quarterly, bill me each time\.\u201d/)).toBeInTheDocument();
    expect(within(el).getByText(/No\. The customer has more than one open estimate\./)).toBeInTheDocument();
    expect(within(el).getByRole('link', { name: 'Open the estimate' })).toHaveAttribute('href', '/admin/estimates?estimateId=est-7');
    expect(within(el).queryByRole('button', { name: /accept/i })).toBeNull();
    expect(within(el).queryByRole('button', { name: /deny/i })).toBeNull();
    expect(within(el).getByRole('button', { name: /dismiss/i })).toBeInTheDocument();
    expect(within(el).getByRole('button', { name: /^resolve$/i })).toBeInTheDocument();
  });

  it('no yes heard: says so and never claims a yes or quotes words', async () => {
    load(card({
      yes_heard: false, billing_choice: null, estimate_id: 'est-7', caller_words: 'stale words',
      auto_would_accept: false, auto_reason: 'no_yes_heard', auto_message: 'No yes was heard on the call.',
    }));
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByText('No yes heard')).toBeInTheDocument();
    expect(within(el).queryByText(/Caller said yes/)).toBeNull();
    expect(within(el).queryByText(/stale words/)).toBeNull();
    expect(within(el).getByText(/No\. No yes was heard on the call\./)).toBeInTheDocument();
  });

  it('more than one open estimate: a link for each estimate sent before the call', async () => {
    load(card({
      yes_heard: false, estimate_id: null, estimate_ids: ['est-7', 'est-8'],
      auto_would_accept: false, auto_reason: 'more_than_one_estimate', auto_message: 'The customer has more than one open estimate.',
    }));
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByRole('link', { name: 'Open estimate 1' })).toHaveAttribute('href', '/admin/estimates?estimateId=est-7');
    expect(within(el).getByRole('link', { name: 'Open estimate 2' })).toHaveAttribute('href', '/admin/estimates?estimateId=est-8');
    expect(within(el).queryByRole('link', { name: 'Open the estimate' })).toBeNull();
  });

  it('a closed card shows its evidence as history, never as work still to do', () => {
    const payload = JSON.stringify({ flag: 'call_phone_yes', yes_heard: false, estimate_id: 'est-7', auto_would_accept: false, auto_message: 'No yes was heard on the call.' });
    render(<PhoneYesEvidence payload={payload} isOpenView={false} />);
    expect(screen.getByText('Card closed. What it showed while open')).toBeInTheDocument();
    expect(screen.queryByText('The estimate is not accepted yet')).toBeNull();
    cleanup();
    render(<PhoneYesEvidence payload={payload} isOpenView />);
    expect(screen.getByText('The estimate is not accepted yet')).toBeInTheDocument();
  });

  it('no yes, with the reason when it is more than none heard', () => {
    render(<PhoneYesEvidence isOpenView payload={JSON.stringify({
      flag: 'call_phone_yes', yes_heard: false, estimate_id: 'est-7', no_yes_reason: 'caller_took_back',
      no_yes_message: "The customer's latest word asks to cancel or for a one-time visit, not a plan.",
    })} />);
    expect(screen.getByText(/No yes heard\. The customer's latest word asks to cancel/)).toBeInTheDocument();
    cleanup();
    render(<PhoneYesEvidence isOpenView payload={JSON.stringify({
      flag: 'call_phone_yes', yes_heard: false, estimate_id: 'est-7', no_yes_reason: 'no_yes_heard', no_yes_message: 'No yes was heard on the call.',
    })} />);
    expect(screen.getByText('No yes heard')).toBeInTheDocument();
  });

  it('an accepted estimate whose visit is still unlinked: the heading says so', () => {
    render(<PhoneYesEvidence isOpenView payload={JSON.stringify({ flag: 'call_phone_yes', yes_heard: false, estimate_id: 'est-7', estimate_accepted: true })} />);
    expect(screen.getByText('An estimate on this card is accepted. The visit this call booked is not linked to it yet')).toBeInTheDocument();
    expect(screen.queryByText('The estimate is not accepted yet')).toBeNull();
  });

  it('a yes call being read again: says so, with no words', async () => {
    load(card({
      yes_heard: false, yes_rechecking: true, yes_call_log_id: 'call-10', caller_words: null, estimate_id: 'est-7',
      auto_would_accept: true, auto_reason: null, auto_message: null,
    }));
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(within(el).getByText('The call with the yes is being read again')).toBeInTheDocument();
    expect(within(el).queryByText(/Caller said yes/)).toBeNull();
    expect(within(el).queryByText('No yes heard')).toBeNull();
  });
});

// The card's tap, "Accept as pay per application": the server decides what it can do right now (item.call_phone_yes),
// so the screen holds no copy of the rule.
describe('call_phone_yes card tap', () => {
  const tapCard = {
    ...ordinary, id: 'py', call_log_id: 'call-11', first_name: 'Pat', last_name: 'Sampleton', reason_code: 'call_phone_yes',
    feedback_verdict: null, severity: 'advisory', updated_at: '2026-11-19T15:00:00.000Z',
    payload: JSON.stringify({ flag: 'call_phone_yes', yes_heard: false, estimate_id: 'est-7', auto_would_accept: false, auto_message: 'No yes was heard on the call.' }),
    call_phone_yes_tap: true,
  };
  const canAccept = { can_accept: true, preview_token: 'tok-py-1', estimate_id: 'est-7', visit_id: 'svc-1', visit_date: '2026-12-01', message: null };
  // The list carries no tap state; the card reads it from its own route.
  const load = (state = canAccept, item = tapCard) => adminFetch.mockImplementation(async (url) => {
    if (String(url).startsWith('/admin/triage?')) return { items: [item], counts: { open: 1, resolved: 0, dismissed: 0 } };
    if (url === `/admin/triage/${item.id}/call-phone-yes`) return state;
    return { ok: true };
  });

  it('says what the accept does, and the one tap runs the version-bound accept route, never a call verdict', async () => {
    load();
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(await within(el).findByText(/The visit on 2026-12-01 becomes the plan's first visit/)).toBeInTheDocument();
    expect(within(el).getByText(/The customer gets what Mark accepted sends: the membership email, if the customer can get email\. No text goes out\./)).toBeInTheDocument();
    fireEvent.click(within(el).getByRole('button', { name: 'Accept as pay per application' }));
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith('/admin/triage/py/accept-call-phone-yes', {
      method: 'POST', body: JSON.stringify({ expected_updated_at: tapCard.updated_at, preview_token: 'tok-py-1' }),
    }));
    expect(adminFetch.mock.calls.some(([url]) => String(url).includes('/verdict'))).toBe(false);
  });

  it("shows the server's plain reason and no accept button when the tap would be refused", async () => {
    load({ can_accept: false, preview_token: null, message: 'The tap cannot accept this one. The customer already has a live plan or a WaveGuard membership. Accept it from the estimate.' });
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(await within(el).findByText(/The customer already has a live plan/)).toBeInTheDocument();
    expect(within(el).queryByRole('button', { name: /Accept as pay per application/ })).toBeNull();
  });

  it("a 409 refusal reloads the list and shows the server's message", async () => {
    adminFetch.mockImplementation(async (url) => {
      if (String(url).includes('/accept-call-phone-yes')) {
        throw Object.assign(new Error('Nothing was accepted. The estimate, the visit or the call changed since the card loaded. Reload and look again.'), { status: 409 });
      }
      if (url === '/admin/triage/py/call-phone-yes') return canAccept;
      return { items: [tapCard], counts: { open: 1, resolved: 0, dismissed: 0 } };
    });
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    fireEvent.click(await within(el).findByRole('button', { name: 'Accept as pay per application' }));
    expect(await screen.findByText(/Nothing was accepted\. The estimate, the visit or the call changed since the card loaded\./)).toBeInTheDocument();
  });

  it('a card that names more than one estimate says which one the tap accepts; a card with one says nothing extra', () => {
    const two = JSON.stringify({ ...JSON.parse(tapCard.payload), estimate_id: null, estimate_ids: ['est-6', 'est-7'] });
    render(<PhoneYesEvidence payload={two} phoneYes={canAccept} isOpenView isAdmin onAcceptPhoneYes={() => {}} />);
    expect(screen.getByText(/^It accepts estimate 2\. The visit on 2026-12-01 becomes the plan's first visit/)).toBeInTheDocument();
    cleanup();
    render(<PhoneYesEvidence payload={tapCard.payload} phoneYes={canAccept} isOpenView isAdmin onAcceptPhoneYes={() => {}} />);
    expect(screen.getByText(/^The visit on 2026-12-01 becomes the plan's first visit/)).toBeInTheDocument();
  });

  it('the list carries no tap state: the card reads it when it shows, says it is checking, and a failed read offers no tap', async () => {
    let answer;
    adminFetch.mockImplementation((url) => {
      if (String(url).startsWith('/admin/triage?')) return Promise.resolve({ items: [tapCard], counts: { open: 1, resolved: 0, dismissed: 0 } });
      if (url === '/admin/triage/py/call-phone-yes') return new Promise((resolve, reject) => { answer = { resolve, reject }; });
      return Promise.resolve({ ok: true });
    });
    render(<TriageInboxTabV2 isAdmin />);
    const el = (await screen.findByText('Pat Sampleton')).closest('.py-4');
    expect(await within(el).findByText('Checking what the tap can do…')).toBeInTheDocument();
    expect(within(el).queryByRole('button', { name: /Accept as pay per application/ })).toBeNull();
    answer.reject(Object.assign(new Error('boom'), { status: 500 }));
    expect(await within(el).findByText('The estimate could not be read just now. Reload and try again.')).toBeInTheDocument();
    expect(within(el).queryByRole('button', { name: /Accept as pay per application/ })).toBeNull();
    expect(adminFetch.mock.calls.filter(([url]) => url === '/admin/triage/py/call-phone-yes')).toHaveLength(1);
  });

  it('a card the list does not mark (gate off, or not an admin) reads nothing', async () => {
    load(canAccept, { ...tapCard, call_phone_yes_tap: undefined });
    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('Pat Sampleton');
    expect(adminFetch.mock.calls.some(([url]) => String(url).endsWith('/call-phone-yes'))).toBe(false);
    expect(screen.queryByRole('button', { name: /Accept as pay per application/ })).toBeNull();
  });

  it('the plan and its per-visit price, the live terms warning and the fee note are shown before the tap', () => {
    const terms = 'The estimate may not show the terms the caller heard: its prices changed after it was last sent, or it was sent again after the yes.';
    const fee = 'This accept does not bill the WaveGuard membership fee. If the fee is still owed when the first visit is completed, that visit is held for the office to bill it.';
    render(<PhoneYesEvidence payload={tapCard.payload} phoneYes={{ ...canAccept, plan: 'Quarterly plan', per_visit: 45, terms_note: terms, fee_note: fee }} isOpenView isAdmin onAcceptPhoneYes={() => {}} />);
    expect(screen.getByText('Quarterly plan at $45.00 a visit.')).toBeInTheDocument();
    expect(screen.getByText(terms)).toBeInTheDocument();
    expect(screen.getByText(fee)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Accept as pay per application' })).toBeInTheDocument();
  });

  it('a non-admin gets no button, only the note; a closed card offers nothing', () => {
    render(<PhoneYesEvidence payload={tapCard.payload} phoneYes={canAccept} isOpenView isAdmin={false} onAcceptPhoneYes={() => {}} />);
    expect(screen.queryByRole('button', { name: /Accept as pay per application/ })).toBeNull();
    expect(screen.getByText('Accepting needs an admin.')).toBeInTheDocument();
    cleanup();
    render(<PhoneYesEvidence payload={tapCard.payload} phoneYes={canAccept} isOpenView={false} isAdmin onAcceptPhoneYes={() => {}} />);
    expect(screen.queryByRole('button', { name: /Accept as pay per application/ })).toBeNull();
    expect(screen.queryByText('Accepting needs an admin.')).toBeNull();
  });
});

describe('SMS property_role_confirm cards and load race guard', () => {
  it('allows an admin to review, confirm common responsibility, and apply SMS additional properties', async () => {
    const smsPropertyCard = {
      ...ordinary,
      id: 'sms-prop-1',
      call_log_id: null,
      sms_log_id: 'sms-log-1',
      first_name: 'Taylor',
      last_name: 'Owner',
      reason_code: 'property_role_confirm',
      updated_at: '2026-11-27T12:00:00.000Z',
      payload: {
        customer_id: 'cust-1',
        sms_text: 'Please also treat my rental at 456 Oak Ave, Sarasota FL 34236',
        sender_requires_review: false,
        additional_property_proposals: [
          {
            quote: 'my rental at 456 Oak Ave, Sarasota FL 34236',
            address_line1: '456 Oak Ave',
            address_line2: '',
            city: 'Sarasota',
            state: 'FL',
            zip: '34236',
            occupancy_type: 'rental_investment',
          },
        ],
      },
    };
    let applied = false;
    adminFetch.mockImplementation(async (url, opts) => {
      if (url === '/admin/triage/sms-prop-1/apply-property-roles' && opts?.method === 'POST') {
        applied = true;
        return { resolved: true, created: 1 };
      }
      if (url.startsWith('/admin/triage?')) {
        return { items: applied ? [] : [smsPropertyCard], counts: { open: applied ? 0 : 1, resolved: applied ? 1 : 0, dismissed: 0 } };
      }
      return { success: true };
    });

    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('Taylor Owner');
    // Call-only 1-click Apply roles button must not render for SMS cards.
    expect(screen.queryByRole('button', { name: /Apply roles/i })).toBeNull();

    const applyBtn = screen.getByRole('button', { name: /Apply properties/i });
    expect(applyBtn).toBeDisabled();

    fireEvent.click(screen.getByLabelText('Confirm common responsibility for sms-prop-1'));
    expect(applyBtn).toBeEnabled();

    fireEvent.click(applyBtn);
    await waitFor(() => expect(adminFetch).toHaveBeenCalledWith(
      '/admin/triage/sms-prop-1/apply-property-roles',
      {
        method: 'POST',
        body: JSON.stringify({
          expected_updated_at: smsPropertyCard.updated_at,
          same_responsibility: true,
          addresses: [
            {
              quote: 'my rental at 456 Oak Ave, Sarasota FL 34236',
              address_line1: '456 Oak Ave',
              address_line2: '',
              city: 'Sarasota',
              state: 'FL',
              zip: '34236',
              occupancy_type: 'rental_investment',
            },
          ],
        }),
      },
    ));
  });

  it('discards stale earlier tab load responses when switching tabs quickly', async () => {
    let resolveOpen;
    adminFetch.mockImplementation((url) => {
      if (url === '/admin/triage?status=open') {
        return new Promise((resolve) => { resolveOpen = resolve; });
      }
      if (url === '/admin/triage?status=resolved') {
        return Promise.resolve({
          items: [{ ...ordinary, id: 'res-1', first_name: 'Resolved', last_name: 'Row', status: 'resolved' }],
          counts: { open: 1, resolved: 1, dismissed: 0 },
        });
      }
      return Promise.resolve({ items: [], counts: { open: 0, resolved: 0, dismissed: 0 } });
    });

    render(<TriageInboxTabV2 isAdmin />);
    fireEvent.click(screen.getByRole('button', { name: /Resolved/i }));
    expect(await screen.findByText('Resolved Row')).toBeInTheDocument();

    resolveOpen({
      items: [{ ...ordinary, id: 'open-stale', first_name: 'Stale', last_name: 'Open', status: 'open' }],
      counts: { open: 9, resolved: 1, dismissed: 0 },
    });
    await waitFor(() => expect(screen.getByText('Resolved Row')).toBeInTheDocument());
    expect(screen.queryByText('Stale Open')).not.toBeInTheDocument();
  });

  it('leaves a missing SMS proposal state blank so staff must enter a state before applying', async () => {
    const missingStateCard = {
      ...ordinary,
      id: 'sms-prop-nostate',
      call_log_id: null,
      sms_log_id: 'sms-log-2',
      first_name: 'Jordan',
      last_name: 'NoState',
      reason_code: 'property_role_confirm',
      updated_at: '2026-11-27T13:00:00.000Z',
      payload: {
        customer_id: 'cust-2',
        sms_text: 'Also add 789 Pine Rd, Sarasota 34236',
        sender_requires_review: false,
        additional_property_proposals: [
          {
            quote: '789 Pine Rd, Sarasota 34236',
            address_line1: '789 Pine Rd',
            address_line2: '',
            city: 'Sarasota',
            state: null,
            zip: '34236',
            occupancy_type: 'primary',
          },
        ],
      },
    };
    adminFetch.mockImplementation(async (url) => {
      if (url.startsWith('/admin/triage?')) {
        return { items: [missingStateCard], counts: { open: 1, resolved: 0, dismissed: 0 } };
      }
      return { resolved: true, created: 1 };
    });

    render(<TriageInboxTabV2 isAdmin />);
    await screen.findByText('Jordan NoState');

    const stateInput = screen.getByLabelText('Address 1 state');
    expect(stateInput).toHaveValue('');

    const applyBtn = screen.getByRole('button', { name: /Apply properties/i });
    fireEvent.click(screen.getByLabelText('Confirm common responsibility for sms-prop-nostate'));
    expect(applyBtn).toBeDisabled();

    fireEvent.change(stateInput, { target: { value: 'fl' } });
    expect(stateInput).toHaveValue('FL');
    expect(applyBtn).toBeEnabled();
  });
});

describe('a press that fails', () => {
  const failWith = (err) => adminFetch.mockImplementation(async (url) => {
    if (url.startsWith('/admin/triage?')) return { items: [ordinary], counts: { open: 1, resolved: 0, dismissed: 0 } };
    throw err;
  });
  const accept = async () => {
    render(<TriageInboxTabV2 />);
    fireEvent.click(within((await screen.findByText('Ordinary Card')).closest('.py-4')).getByRole('button', { name: /accept/i }));
  };
  const reads = () => adminFetch.mock.calls.filter(([url]) => url.startsWith('/admin/triage?')).length;

  it.each([['a server fault', Object.assign(new Error('Failed to record verdict'), { status: 500 })], ['no answer', new TypeError('No answer from Waves.')]])(
    'after %s names the press, reads the list again and does not ask for a second try', async (_name, err) => {
      failWith(err);
      await accept();
      expect(await screen.findByText('Accept may not have gone through. Check the card first.')).toBeInTheDocument();
      expect(reads()).toBe(2);
      expect(screen.queryByText(/try again/i)).toBeNull();
    });

  it('shows what the server refused, in its words', async () => {
    failWith(Object.assign(new Error('Triage item not found'), { status: 404 }));
    await accept();
    expect(await screen.findByText('Triage item not found')).toBeInTheDocument();
  });

  it('says once that the list did not load', async () => {
    adminFetch.mockRejectedValue(new Error('down'));
    render(<TriageInboxTabV2 />);
    expect(await screen.findAllByText('Could not load this list.')).toHaveLength(1);
  });
});
