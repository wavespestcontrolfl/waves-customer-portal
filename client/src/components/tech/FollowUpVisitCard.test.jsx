// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import VisitFollowUpComposer, { useVisitFollowUpComposerState } from './VisitFollowUpComposer';
import { composerMetaFrom, visitComposerBodyFields, visitComposerProblem } from '../../lib/visit-followup-composer';

// The New Appointment form is the booking; here it reports one booked visit when "saved".
vi.mock('../schedule/CreateAppointmentModal', () => ({
  default: ({ defaultCustomer, onCreated }) => (
    <button type="button" onClick={() => onCreated({ id: 'visit-1', scheduledDate: '2026-12-28' })}>{`Save appointment for ${defaultCustomer.firstName}`}</button>
  ),
}));

afterEach(() => { cleanup(); });

const LINE = 'Your re-service is set for Mon, Dec 28, arriving between 8:00 AM and 10:00 AM.';
const META = composerMetaFrom({
  visitFollowupComposerEnabled: true, reviewComposerEnabled: true, pendingFollowups: [],
  composerFirstName: 'Sarah', composerTechName: 'Adam', composerServiceDate: '2026-12-21',
  composerServiceId: 'svc-1', composerCustomer: { id: 'cust-1', firstName: 'Sarah', lastName: 'Mitchell' },
});

let latest;
function Harness({ meta = META, request }) {
  const state = useVisitFollowUpComposerState();
  latest = state;
  return <VisitFollowUpComposer meta={meta} state={state} willReview={false} request={request} />;
}
const body = () => visitComposerBodyFields({ composerMeta: META, willReview: false, followups: latest.followups });

async function bookVisit() {
  fireEvent.click(screen.getByRole('button', { name: '+ Add a follow-up visit' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Save appointment for Sarah' }));
  await screen.findByText(/Booked · Mon, Dec 28/);
}
function typeFollowUp(text) {
  const box = screen.getByLabelText('Follow-up 1 message');
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: text } });
}

describe('Follow-up visit in the Wrap-up composer', () => {
  test('booking a visit lets a follow-up text name it, and the completion carries that visit', async () => {
    const request = vi.fn().mockResolvedValue({ visitId: 'visit-1', line: LINE, date: '2026-12-28', noun: 're-service' });
    render(<Harness request={request} />);
    await bookVisit();
    expect(request).toHaveBeenCalledWith('/admin/dispatch/svc-1/followup-visit-line?visitId=visit-1');

    typeFollowUp('We will come back and re-treat the ants');
    fireEvent.click(screen.getByRole('checkbox', { name: /Add the visit to this text/ }));
    expect(screen.getByLabelText('Follow-up 1 preview').textContent)
      .toBe(`Hi Sarah, it's Adam from Waves. We will come back and re-treat the ants. ${LINE}`);
    expect(body().visitFollowups).toEqual([{ delayDays: 7, text: 'We will come back and re-treat the ants', attachVisitId: 'visit-1' }]);
  });

  test('the switch is off until a visit is booked, and off the text carries no visit', async () => {
    render(<Harness request={vi.fn()} />);
    typeFollowUp('Thanks for having us out');
    expect(screen.getByRole('checkbox', { name: /Add the visit to this text/ }).disabled).toBe(true);
    expect(body().visitFollowups).toEqual([{ delayDays: 7, text: 'Thanks for having us out' }]);
  });

  test('a text set to send on or after the visit day is stopped before completing', async () => {
    const request = vi.fn().mockResolvedValue({ visitId: 'visit-1', line: LINE, date: '2026-12-28', noun: 're-service' });
    render(<Harness request={request} />);
    await bookVisit();
    typeFollowUp('See you soon');
    fireEvent.click(screen.getByRole('checkbox', { name: /Add the visit to this text/ }));
    expect(visitComposerProblem({ composerMeta: META, willReview: false, followups: latest.followups })).toMatch(/on or after the visit it names/);
  });

  test('a visit that cannot be read back says so and leaves the switch off', async () => {
    render(<Harness request={vi.fn().mockRejectedValue(new Error('Not found'))} />);
    fireEvent.click(screen.getByRole('button', { name: '+ Add a follow-up visit' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Save appointment for Sarah' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/could not be read back/));
    typeFollowUp('Thanks');
    expect(screen.getByRole('checkbox', { name: /Add the visit to this text/ }).disabled).toBe(true);
  });

  test('no customer on the composer, no Follow-up visit card', () => {
    render(<Harness meta={composerMetaFrom({ visitFollowupComposerEnabled: true, pendingFollowups: [] })} request={vi.fn()} />);
    expect(screen.queryByLabelText('Follow-up visit')).toBeNull();
  });
});
