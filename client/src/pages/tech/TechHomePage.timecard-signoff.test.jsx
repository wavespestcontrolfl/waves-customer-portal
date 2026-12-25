// @vitest-environment jsdom
// Weekly sign-off card: what the tech attests is what payroll pays. With an
// unpaid lunch on the week the card shows paid hours (regular + overtime) and
// the lunch taken off; with none it is exactly the shift-hours card.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import TimecardSignoffCard from '../../components/tech/TimecardSignoffCard';

const week = (extra) => ({
  weekly: {
    week_start: '2026-10-19',
    status: 'pending',
    tech_signed_at: null,
    job_count: 12,
    total_shift_minutes: '2520.00',
    regular_minutes: '2400.00',
    overtime_minutes: '0.00',
    ...extra,
  },
  weekStart: '2026-10-19',
  pending: true,
  reviewToken: 'token-1',
});

function mountWith(body) {
  localStorage.setItem('waves_admin_token', 'fixture-only');
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => body })));
  return render(<TimecardSignoffCard />);
}
const rows = () => screen.getAllByRole('listitem').map((li) => li.textContent);
const nameBox = () => screen.getByRole('textbox', { name: 'Type your full name (first and last) to sign' });

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); });

describe('weekly timecard sign-off card', () => {
  it('shows paid hours and the unpaid lunch for a week with lunches taken off', async () => {
    mountWith(week({ unpaid_meal_minutes: '120.00' }));
    expect(await screen.findByText('Sign Last Week\'s Timecard')).toBeInTheDocument();
    expect(screen.getByText('Week of Oct 19. Review and attest these hours.')).toBeInTheDocument();
    expect(rows()).toEqual(['Paid40.0h', 'Unpaid lunch2.0h', 'Overtime0.0h', 'Jobs12']);
  });

  it('is exactly the shift-hours card when the week has no unpaid lunch', async () => {
    mountWith(week({ unpaid_meal_minutes: '0.00', regular_minutes: '2400.00', overtime_minutes: '120.00' }));
    expect(await screen.findByText('42.0h')).toBeInTheDocument();
    expect(rows()).toEqual(['Total42.0h', 'Overtime2.0h', 'Jobs12']);
  });

  it('treats a week row from before the column existed as no unpaid lunch', async () => {
    mountWith(week({}));
    expect(await screen.findByText('42.0h')).toBeInTheDocument();
    expect(screen.queryByText('Unpaid lunch')).not.toBeInTheDocument();
  });

  it('does not auto-prefill the signature and requires a full name (first and last) before signing', async () => {
    mountWith(week({}));
    expect(await screen.findByText('Sign Last Week\'s Timecard')).toBeInTheDocument();
    const input = nameBox();
    const button = screen.getByRole('button', { name: 'Sign' });
    expect(input).toHaveValue('');
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: 'x' } });
    expect(button).toBeDisabled();
    fireEvent.change(input, { target: { value: 'Fixture Technician' } });
    expect(button).toBeEnabled();
  });

  // What the server answers, one call after another.
  const signWith = async (...answers) => {
    mountWith(week({}));
    await screen.findByText('Total');
    for (const { status = 200, ...body } of answers) fetch.mockImplementationOnce(async () => ({ ok: status < 300, status, json: async () => body }));
    fireEvent.change(nameBox(), { target: { value: 'Fixture Technician' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign' }));
  };

  it('signs the hours that were read, then says the week waits for the office', async () => {
    await signWith({ success: true }, { ...week({ tech_signed_at: '2026-10-26T12:00:00Z', tech_signature: 'Fixture Technician' }), pending: false });
    expect(await screen.findByText('Last week signed as "Fixture Technician" — awaiting admin approval.')).toBeInTheDocument();
    const [url, sent] = fetch.mock.calls[1];
    expect(url).toMatch(/\/api\/tech\/timetracking\/sign-week$/);
    expect(sent.method).toBe('POST');
    expect(JSON.parse(sent.body)).toEqual({ weekStart: '2026-10-19', signature: 'Fixture Technician', reviewToken: 'token-1' });
  });

  it('shows hours the office changed in the meantime, and takes a new signature for them', async () => {
    await signWith({ status: 409, error: 'Timecard changed after review; reload the latest totals before signing.' }, { ...week({ total_shift_minutes: '2580.00' }), reviewToken: 'token-2' });
    expect(await screen.findByRole('alert')).toHaveTextContent('Your hours changed. Check them, then sign again.');
    expect(rows()).toEqual(['Total43.0h', 'Overtime0.0h', 'Jobs12']);
    expect(nameBox()).toHaveValue('');
    fireEvent.change(nameBox(), { target: { value: 'Fixture Technician' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign' }));
    await waitFor(() => expect(fetch.mock.calls.filter(([, sent]) => sent.method === 'POST')).toHaveLength(2));
    expect(JSON.parse(fetch.mock.calls.filter(([, sent]) => sent.method === 'POST')[1][1].body).reviewToken).toBe('token-2');
  });

  it.each([
    ['a dispute holds the week up', { status: 409, error: 'Resolve disputed or rejected time before signing the week.' }, { ...week({}), pending: false }],
    ['another week is next', { status: 409, error: 'Week already approved by admin — cannot sign after lock' }, { ...week({}), weekStart: '2026-10-26', reviewToken: 'token-9' }],
    ['the hours cannot be read again', { status: 409, error: 'Timecard changed after review; reload the latest totals before signing.' }, { status: 503 }],
    ['the server is down', { status: 500, error: 'Internal error' }],
  ])('keeps the week and says what the server said when %s', async (_, refusal, ...next) => {
    await signWith(refusal, ...next);
    expect((await screen.findByRole('alert')).textContent).toBe(refusal.error);
    expect(screen.getByText('Week of Oct 19. Review and attest these hours.')).toBeInTheDocument();
    expect(nameBox()).toHaveValue('Fixture Technician');
  });
});
