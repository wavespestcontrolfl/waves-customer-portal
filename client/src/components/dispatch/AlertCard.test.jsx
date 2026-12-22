// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AlertCard from './AlertCard';
afterEach(cleanup);
describe('communication-based dispatch warnings', () => {
  it.each(['tech_late', 'unassigned_overdue'])('shows missing evidence for %s without claiming a verified late arrival', (type) => {
    render(<AlertCard alert={{ id: 'alert', type, severity: 'warn', created_at: new Date().toISOString(),
      payload: { source: 'no_show_detector', stage: 1, message: 'No departure or arrival is recorded for this window yet.' } }} />);
    expect(screen.getByText('Warning')).toBeTruthy();
    expect(screen.getByText('Missing tracking')).toBeTruthy();
    expect(screen.getByText('No departure or arrival is recorded for this window yet.')).toBeTruthy();
    expect(screen.queryByText(/behind schedule|past its window/)).toBeNull();
  });

  // codex P1 (af4925f71): the tracking body must identify the affected
  // visit — customer/technician/window — not just the generic sentence,
  // using the same hydrated fields /admin/dispatch/alerts already returns.
  it('identifies the affected visit on a tracking card', () => {
    render(<AlertCard alert={{ id: 'alert', type: 'tech_late', severity: 'critical', created_at: new Date().toISOString(),
      tech_name: 'Tech One', customer_first_name: 'Test', customer_last_name: 'Customer', scheduled_date: '2026-09-11',
      payload: { source: 'no_show_detector', stage: 2, promised_window: { start_at: '2026-09-11T14:00:00.000Z' },
        message: 'The promised window ended over 30 minutes ago; no arrival is recorded.' } }} />);
    expect(screen.getByText('Tech One')).toBeTruthy();
    expect(screen.getByText('Test C.')).toBeTruthy();
    expect(screen.getByText('The promised window ended over 30 minutes ago; no arrival is recorded.')).toBeTruthy();
  });

  it('shows Unassigned when a tracking card has no technician', () => {
    render(<AlertCard alert={{ id: 'alert', type: 'unassigned_overdue', severity: 'warn', created_at: new Date().toISOString(),
      customer_first_name: 'Sample', customer_last_name: 'Customer', scheduled_date: '2026-09-11',
      payload: { source: 'no_show_detector', stage: 1, message: 'No departure or arrival is recorded for this window yet.' } }} />);
    expect(screen.getByText('Unassigned')).toBeTruthy();
    expect(screen.getByText('Sample C.')).toBeTruthy();
  });

  // codex P1: the card's date/time must come from the PROMISED window, not
  // the visit's mutable scheduled_date/window_start/window_end — a service
  // block shorter than the arrival promise (or an uncommunicated internal
  // move) must not repaint the card with a different time than the one the
  // stage-2 message is judging.
  it('renders the promised window, not the mutable scheduled_date/window fields', () => {
    render(<AlertCard alert={{ id: 'alert', type: 'tech_late', severity: 'critical', created_at: new Date().toISOString(),
      tech_name: 'Tech One', customer_first_name: 'Test', customer_last_name: 'Customer',
      // A shorter, moved service block — must not be what renders.
      scheduled_date: '2026-09-12', window_start: '14:00', window_end: '15:00',
      payload: { source: 'no_show_detector', stage: 2,
        promised_window: { start_at: '2026-09-11T13:00:00.000Z', end_at: '2026-09-11T15:00:00.000Z' },
        message: 'The promised window ended over 30 minutes ago; no arrival is recorded.' } }} />);
    expect(screen.getByText(/9\/11\/2026/)).toBeTruthy();
    // Both ends of the promised arrival window render as a compressed
    // range, same style as the tech card (codex P2).
    expect(screen.getByText(/9:00–11:00 AM/)).toBeTruthy();
    expect(screen.queryByText(/9\/12\/2026/)).toBeNull();
    expect(screen.queryByText(/2:00 PM/)).toBeNull();
  });

  // codex P2: TrackingBody used to format only promised_window.start_at —
  // a dispatcher saw a single arrival time with no idea how long the
  // promised window actually runs. Cover both compression cases: a shared
  // meridiem drops the redundant AM/PM off the start time, a crossed one
  // keeps both.
  it('renders both ends of the promised window as a range', () => {
    render(<AlertCard alert={{ id: 'alert', type: 'tech_late', severity: 'critical', created_at: new Date().toISOString(),
      tech_name: 'Tech One', customer_first_name: 'Test', customer_last_name: 'Customer',
      payload: { source: 'no_show_detector', stage: 2,
        promised_window: { start_at: '2026-09-11T13:00:00.000Z', end_at: '2026-09-11T15:00:00.000Z' },
        message: 'The promised window ended over 30 minutes ago; no arrival is recorded.' } }} />);
    expect(screen.getByText(/9:00–11:00 AM/)).toBeTruthy();
  });

  it('keeps both meridiems when the window crosses noon', () => {
    render(<AlertCard alert={{ id: 'alert', type: 'tech_late', severity: 'critical', created_at: new Date().toISOString(),
      tech_name: 'Tech One', customer_first_name: 'Test', customer_last_name: 'Customer',
      payload: { source: 'no_show_detector', stage: 2,
        // 15:00Z-17:00Z = 11 AM-1 PM EDT.
        promised_window: { start_at: '2026-09-11T15:00:00.000Z', end_at: '2026-09-11T17:00:00.000Z' },
        message: 'The promised window ended over 30 minutes ago; no arrival is recorded.' } }} />);
    expect(screen.getByText(/11:00 AM–1:00 PM/)).toBeTruthy();
  });

  // codex P1: createAlertOnce's dispatch:alert broadcast carries the bare
  // inserted row — no joined tech_name/customer — until the next /alerts
  // hydration. An admin with the board already open must still see who and
  // when on an assigned stage-2 card from the identity fields the detector
  // now writes into the payload itself.
  it('falls back to payload identity fields on a bare live-socket row', () => {
    render(<AlertCard alert={{ id: 'alert', type: 'tech_late', severity: 'critical', created_at: new Date().toISOString(),
      tech_id: 'tech-b', job_id: 'visit-1',
      // No row-level tech_name / customer_first_name / customer_last_name —
      // exactly what the bare dispatch:alert broadcast looks like.
      payload: { source: 'no_show_detector', stage: 2, tech_name: 'Jordan Reyes',
        customer_first_name: 'Demo', customer_last_name: 'Customer',
        promised_window: { start_at: '2026-09-11T13:00:00.000Z', end_at: '2026-09-11T15:00:00.000Z' },
        message: 'The promised window ended over 30 minutes ago; no arrival is recorded.' } }} />);
    expect(screen.getByText('Jordan Reyes')).toBeTruthy();
    expect(screen.getByText('Demo C.')).toBeTruthy();
    expect(screen.queryByText('Unassigned')).toBeNull();
  });
});

describe('tech_out_overflow alert', () => {
  it('renders the "Needs a decision" header label, bump order, and bump reason', () => {
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      tech_name: 'Tech One', customer_first_name: 'Test', customer_last_name: 'Customer',
      service_type: 'General pest', window_start: '09:00:00', window_end: '11:00:00',
      payload: {
        date: '2026-09-23', reason: 'sick', absent_tech_name: 'Tech One',
        customer_name: 'Test Customer', service_type: 'General pest',
        window_start: '09:00:00', window_end: '11:00:00',
        bump_order: 2, bump_total: 5, bump_reason: 'Recurring service, unconfirmed window',
      },
    }} />);
    expect(screen.getByText('Needs a decision')).toBeTruthy();
    expect(screen.getByText('Tech One')).toBeTruthy();
    expect(screen.getByText(/bump #2 of 5/)).toBeTruthy();
    expect(screen.getByText('Recurring service, unconfirmed window')).toBeTruthy();
    expect(screen.getByText(/Test C\./)).toBeTruthy();
    expect(screen.getByText(/General pest/)).toBeTruthy();
    expect(screen.getByText(/9:00–11:00/)).toBeTruthy();
    // No "closest fits" line: the park-only foundation never emits near_misses.
    expect(screen.queryByText(/Closest fits/)).toBeNull();
  });

  it('falls back to payload identity fields on a bare live-socket row', () => {
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      tech_id: 'tech-b', job_id: 'visit-1',
      payload: {
        date: '2026-09-23', reason: 'emergency', absent_tech_name: 'Jordan Reyes',
        customer_name: 'Demo Customer', service_type: 'Lawn', bump_order: 1, bump_total: 3,
      },
    }} />);
    expect(screen.getByText('Jordan Reyes')).toBeTruthy();
    expect(screen.getByText(/is out \(emergency\)/)).toBeTruthy();
    expect(screen.getByText(/Demo Customer/)).toBeTruthy();
  });

  it('shows payload.auto_attempt.reason in plain words when present (PR B, GATE_TECH_OUT_AUTO_MOVE)', () => {
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      tech_name: 'Tech One',
      payload: {
        date: '2026-09-24', reason: 'sick', absent_tech_name: 'Tech One',
        auto_attempt: { at: new Date().toISOString(), reason: 'no_eligible_candidate' },
      },
    }} />);
    expect(screen.getByText('No eligible technician was free to take it automatically')).toBeTruthy();
  });

  it('shows a plain-words line for a grouped-visit auto-attempt reason', () => {
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      tech_name: 'Tech One',
      payload: {
        date: '2026-09-24', reason: 'sick', absent_tech_name: 'Tech One',
        auto_attempt: { at: new Date().toISOString(), reason: 'grouped_visit_manual' },
      },
    }} />);
    expect(screen.getByText('Part of a grouped visit — needs a manual decision')).toBeTruthy();
  });

  it('renders no auto_attempt line when the payload carries none', () => {
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      tech_name: 'Tech One',
      payload: { date: '2026-09-24', reason: 'sick', absent_tech_name: 'Tech One' },
    }} />);
    expect(screen.queryByText(/needs a manual decision/)).toBeNull();
    expect(screen.queryByText(/automatically/)).toBeNull();
  });
});

describe('Open job action', () => {
  it('shows "Open job" and calls onOpenJob(job_id) when the alert has a job_id and the prop is passed', () => {
    const onOpenJob = vi.fn();
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      job_id: 'visit-1', tech_name: 'Tech One',
      payload: { reason: 'sick', absent_tech_name: 'Tech One' },
    }} onOpenJob={onOpenJob} />);
    const btn = screen.getByRole('button', { name: 'Open job' });
    fireEvent.click(btn);
    expect(onOpenJob).toHaveBeenCalledWith('visit-1');
  });

  it('shows Open job for any alert type that carries a job_id, not just tech_out_overflow', () => {
    const onOpenJob = vi.fn();
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_late', severity: 'warn', created_at: new Date().toISOString(),
      job_id: 'visit-2', tech_name: 'Tech One',
      payload: { delay_minutes: 10 },
    }} onOpenJob={onOpenJob} />);
    expect(screen.getByRole('button', { name: 'Open job' })).toBeTruthy();
  });

  it('omits the Open job button when the alert has no job_id', () => {
    const onOpenJob = vi.fn();
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      tech_name: 'Tech One', payload: { reason: 'sick', absent_tech_name: 'Tech One' },
    }} onOpenJob={onOpenJob} />);
    expect(screen.queryByRole('button', { name: 'Open job' })).toBeNull();
  });

  it('omits the Open job button when no onOpenJob prop is passed, even with a job_id', () => {
    render(<AlertCard alert={{
      id: 'alert', type: 'tech_out_overflow', severity: 'warn', created_at: new Date().toISOString(),
      job_id: 'visit-1', tech_name: 'Tech One', payload: { reason: 'sick', absent_tech_name: 'Tech One' },
    }} />);
    expect(screen.queryByRole('button', { name: 'Open job' })).toBeNull();
  });
});

describe('unknown alert type', () => {
  it('shows its code in plain words and its plain facts', () => {
    render(<AlertCard alert={{
      id: 'alert', type: 'some_future_type', severity: 'info', created_at: new Date().toISOString(),
      tech_name: 'Tech One', payload: { foo: 'bar' },
    }} />);
    expect(screen.getByText('Some future type')).toBeTruthy();
    expect(screen.getByText('Tech One')).toBeTruthy();
    expect(screen.getByText('bar')).toBeTruthy();
  });

  it('reads the payload as sentences and links the records it names instead of printing ids and JSON', () => {
    const { container } = render(<AlertCard alert={{
      id: 'alert', type: 'visit_closeout_review', severity: 'warn', created_at: new Date().toISOString(),
      payload: {
        reason: 'review_enrollment_unrecorded', source: 'record_payment', customerId: 'cust-1',
        invoiceIds: ['7f0c2f0e-aaaa-4bbb-8ccc-1234567890ab'], detail: 'This invoice owes a review ask.',
      },
    }} />);
    expect(screen.getByText('Closeout needs review')).toBeTruthy();
    expect(screen.getByText('This invoice owes a review ask.')).toBeTruthy();
    expect(screen.getByText('Review enrollment unrecorded')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open invoice' }).getAttribute('href')).toBe('/admin/invoices?invoice=7f0c2f0e-aaaa-4bbb-8ccc-1234567890ab');
    expect(screen.getByRole('link', { name: 'Open customer' }).getAttribute('href')).toBe('/admin/customers?customerId=cust-1');
    expect(container.textContent).not.toMatch(/7f0c2f0e|record_payment|\[/);
  });

  it('keeps the setup-fee amounts the office bills by hand, in dollars, with the invoices that already bill part of it', () => {
    const show = (type, payload) => render(<AlertCard alert={{ id: type, type, severity: 'warn', created_at: new Date().toISOString(), payload }} />);
    const parked = show('visit_closeout_review', { payment: 'office_required', setupFeeParked: [{ amount: 99, seriesId: 's-1', alertId: 'a-1' }, { amount: 49.5, seriesId: 's-2', alertId: 'a-2' }] });
    expect(parked.container.textContent).toContain('Setup fee to bill:$99.00');
    expect(parked.container.textContent).toContain('Setup fee to bill:$49.50');
    parked.unmount();

    const { container } = show('setup_fee_office_billing', { amount: 59, feeAmount: 99, existingSetupCharges: [{ invoiceId: 'inv-9', amount: 40 }] });
    expect(container.textContent).toContain('Amount:$59.00');
    expect(container.textContent).toContain('Setup fee already billed:$40.00');
    expect(screen.getByRole('link', { name: 'Open invoice' }).getAttribute('href')).toBe('/admin/invoices?invoice=inv-9');
  });

  it('shows the readable parts of a nested field it does not know', () => {
    const { container } = render(<AlertCard alert={{
      id: 'a', type: 'some_future_type', severity: 'info', created_at: new Date().toISOString(),
      payload: { limits: [{ name: 'Nitrogen', totalAmount: 4, rowId: 'x-1' }], zones: ['front', 'back'] },
    }} />);
    expect(container.textContent).toContain('Limits:Name Nitrogen, Total amount 4');
    expect(container.textContent).toContain('Zones:front; back');
    expect(container.textContent).not.toMatch(/x-1|\{/);
  });
});

// "Visit not closed out" (services/not-closed-out.js, owner 2026-10-03): the card
// says only what is known, and is settled by a decision — never a bare Resolve.
describe('visit not closed out card', () => {
  const card = (payload = {}) => ({
    id: 'alert-1', type: 'visit_not_closed_out', severity: 'warn', job_id: 'visit-1', created_at: new Date().toISOString(),
    customer_first_name: 'Sample', customer_last_name: 'Customer',
    payload: { source: 'missed_appointment_check', log_id: 'log-1', scheduled_date: '2026-09-29', window_start: '09:00:00', window_end: '10:00:00', service_type: 'Pest Control', ...payload },
  });

  it('keeps the first closeout action reachable when all four buttons overflow a narrow pane', () => {
    render(<AlertCard alert={{ ...card(), unbilled_arrived_amount: 15 }} onOpenJob={vi.fn()} onOpenCloseout={vi.fn()} onDecide={vi.fn()} />);
    const strip = screen.getByRole('button', { name: 'Open closeout' }).parentElement;
    expect(strip.children).toHaveLength(4);
    expect(strip.classList.contains('overflow-x-auto')).toBe(true);
    expect(strip.className).not.toContain('justify-end');
  });

  it('states the visit was still open, never that it was missed, and offers both decisions', () => {
    const { container } = render(<AlertCard alert={card()} onResolve={vi.fn()} onOpenJob={vi.fn()} onDecide={vi.fn()} />);
    expect(screen.getByText('Visit not closed out')).toBeTruthy();
    expect(screen.getByText('Sample C. · Pest Control')).toBeTruthy();
    expect(container.textContent).toContain('Sample C. · Pest Control (Tue, Sep 29, 09:00–10:00) was still open at 6 PM.');
    expect(container.textContent).not.toMatch(/missed|no-show/i);
    expect(screen.getByRole('button', { name: 'This was a miss' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Not a miss' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Open job' })).toBeTruthy();
    // a bare Resolve would close the card and record nothing
    expect(screen.queryByRole('button', { name: 'Resolve' })).toBeNull();
    // Done is for a confirmed miss only
    expect(screen.queryByRole('button', { name: 'Done' })).toBeNull();
  });

  it('posts the dispatcher\'s decision with the card', () => {
    const onDecide = vi.fn(() => new Promise(() => {}));
    const alert = card();
    render(<AlertCard alert={alert} onDecide={onDecide} />);
    fireEvent.click(screen.getByRole('button', { name: 'Not a miss' }));
    expect(onDecide).toHaveBeenCalledWith(alert, 'dismiss');
    expect(screen.getByRole('button', { name: 'Saving…' })).toBeTruthy();
  });

  it('a confirmed miss no longer offers "This was a miss"; it offers Done once the customer is rebooked', () => {
    const onDecide = vi.fn(() => new Promise(() => {}));
    const alert = card({ miss_confirmed: true });
    render(<AlertCard alert={alert} onDecide={onDecide} onOpenJob={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'This was a miss' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Not a miss' })).toBeTruthy();
    expect(screen.getByText('Marked as a miss. Rebook the customer, then press Done.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(onDecide).toHaveBeenCalledWith(alert, 'done');
  });

  it('other card types keep their Resolve button', () => {
    render(<AlertCard alert={{ id: 'a2', type: 'missed_photo', severity: 'info', created_at: new Date().toISOString(), payload: {} }} onResolve={vi.fn()} onDecide={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Resolve' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Not a miss' })).toBeNull();
  });

  it('shows unbilled arrived callout and Open closeout button when enriched, and omits them otherwise', () => {
    const onOpenCloseout = vi.fn();
    const enriched = {
      ...card(),
      unbilled_arrived_amount: 125,
      closeout_url: '/admin/dispatch?tab=schedule&date=2026-09-29&completeService=visit-1',
    };
    const { rerender } = render(
      <AlertCard alert={enriched} onOpenJob={vi.fn()} onOpenCloseout={onOpenCloseout} onDecide={vi.fn()} />,
    );
    expect(screen.getByText('$125.00 unbilled — tech arrived')).toBeTruthy();
    const closeoutBtn = screen.getByRole('button', { name: 'Open closeout' });
    fireEvent.click(closeoutBtn);
    expect(onOpenCloseout).toHaveBeenCalledWith(enriched);

    rerender(<AlertCard alert={card()} onOpenJob={vi.fn()} onOpenCloseout={onOpenCloseout} onDecide={vi.fn()} />);
    expect(screen.queryByText(/unbilled — tech arrived/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Open closeout' })).toBeNull();
  });
});
