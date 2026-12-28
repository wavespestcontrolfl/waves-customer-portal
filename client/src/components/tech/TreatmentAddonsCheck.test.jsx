// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  TreatmentAddonsSection,
  appendTreatmentAddonsToNote,
  treatmentAddonsFromService,
  treatmentAddonsHoldReason,
  useTreatmentAddonsCheck,
} from './TreatmentAddonsCheck';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Required Treatment Add-On Check (Same-Driveway PR 1C)', () => {
  const addons = [
    { id: 'a1', serviceKey: 'termite_bait_station', serviceName: 'Termite Bait Station' },
    { id: 'a2', serviceKey: 'rodent_bait_station', serviceName: 'Rodent Bait Station' },
  ];

  it('blocks closeout until every treatment add-on is Done (+ note) or Not done — tell office, isolates office notes from customer notes, and holds when unavailable', () => {
    expect(treatmentAddonsHoldReason([], {}, true)).toMatch(/reload before closing/i);
    expect(treatmentAddonsHoldReason(addons, {})).toMatch(/Confirm Termite Bait Station/);
    expect(treatmentAddonsHoldReason(addons, { a1: { status: 'done', doneNote: '', officeReason: 'Internal gate code' } })).toMatch(/short treatment note/);
    expect(treatmentAddonsHoldReason(addons, {
      a1: { status: 'done', doneNote: 'Checked 12 stations', officeReason: 'Internal only' },
      a2: { status: 'not_done', officeReason: 'Locked side gate' },
    })).toBe('');

    expect(appendTreatmentAddonsToNote('Treated perimeter.', addons, {
      a1: { status: 'done', doneNote: 'Checked 12 stations', officeReason: 'Internal only' },
      a2: { status: 'not_done', officeReason: 'Locked side gate' },
    })).toBe('Treated perimeter.\nTermite Bait Station: Checked 12 stations');
  });

  it('renders interactive Done / Not done controls, prevents office-note leakage on toggle, and attaches notDoneTreatmentAddons with id', () => {
    const captured = vi.fn();
    const capturedNote = vi.fn();
    function Harness() {
      const check = useTreatmentAddonsCheck(addons);
      return (
        <>
          <TreatmentAddonsSection check={check} />
          <div data-testid="hold">{check.holdReason('')}</div>
          <button type="button" onClick={() => { captured(check.notDoneField()); capturedNote(check.withNote({ note: 'Base.' }).note); }}>Submit</button>
        </>
      );
    }
    render(<Harness />);
    expect(screen.getByTestId('hold').textContent).toMatch(/Confirm Termite Bait Station/);

    const doneBtns = screen.getAllByRole('button', { name: 'Done' });
    const notDoneBtns = screen.getAllByRole('button', { name: 'Not done — tell office' });
    fireEvent.click(notDoneBtns[0]);
    fireEvent.change(screen.getByLabelText('Office note for Termite Bait Station'), { target: { value: 'Office secret' } });
    fireEvent.click(doneBtns[0]);
    expect(screen.getByLabelText('Treatment note for Termite Bait Station').value).toBe('');
    expect(screen.getByTestId('hold').textContent).toMatch(/short treatment note/);

    fireEvent.change(screen.getByLabelText('Treatment note for Termite Bait Station'), { target: { value: '14 stations OK' } });
    fireEvent.click(notDoneBtns[1]);
    fireEvent.change(screen.getByLabelText('Office note for Rodent Bait Station'), { target: { value: 'Gate locked' } });

    expect(screen.getByTestId('hold').textContent).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Submit' }));
    expect(captured).toHaveBeenCalledWith({
      treatmentAddonCheckEnforced: true,
      treatmentAddonOutcomes: [
        { id: 'a1', serviceName: 'Termite Bait Station', status: 'done', note: '14 stations OK' },
        { id: 'a2', serviceName: 'Rodent Bait Station', status: 'not_done', reason: 'Gate locked' },
      ],
      notDoneTreatmentAddons: [{ id: 'a2', serviceName: 'Rodent Bait Station', reason: 'Gate locked' }],
    });
    expect(capturedNote).toHaveBeenCalledWith('Base.\nTermite Bait Station: 14 stations OK');
    expect(capturedNote.mock.calls[0][0]).not.toContain('Office secret');
  });

  it('renders alert banner and holds closeout when treatment add-ons lookup fails', () => {
    function UnavailableHarness() {
      const check = useTreatmentAddonsCheck([], true);
      return (
        <>
          <TreatmentAddonsSection check={check} />
          <div data-testid="hold">{check.holdReason('')}</div>
        </>
      );
    }
    render(<UnavailableHarness />);
    expect(screen.getByRole('alert')).toHaveTextContent(/reload before closing/i);
    expect(screen.getByTestId('hold').textContent).toMatch(/reload before closing/i);
  });

  it('enforces CompletionPanel hold and preserves structured generated reports when applying outcomes', () => {
    const captured = vi.fn();
    function PanelHarness() {
      const check = useTreatmentAddonsCheck([addons[0]]);
      return (
        <>
          <TreatmentAddonsSection check={check} />
          <div data-testid="panel-hold">{check.completionPanelHold({ quickComplete: false, isIncompleteVisit: false })}</div>
          <div data-testid="skip-hold">{check.completionPanelHold({ quickComplete: true, isIncompleteVisit: false })}</div>
          <button
            type="button"
            onClick={() => {
              const structured = check.applyToCompletionBody({ aiReportUsed: true, technicianNotes: 'WHAT WE FOUND\nClear.\n\nWHAT WE DID\nTreated.' });
              const raw = check.applyToCompletionBody({ aiReportUsed: false, technicianNotes: 'Perimeter done.' });
              const quick = check.applyToCompletionBody({ aiReportUsed: false, technicianNotes: 'Quick.' }, { quickComplete: true });
              captured({ structured, raw, quick, aiInput: check.appendTo('Base notes.') });
            }}
          >
            Apply
          </button>
        </>
      );
    }
    render(<PanelHarness />);
    expect(screen.getByTestId('panel-hold').textContent).toMatch(/Confirm Termite Bait Station/);
    expect(screen.getByTestId('skip-hold').textContent).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.change(screen.getByLabelText('Treatment note for Termite Bait Station'), { target: { value: '12 stations checked' } });
    expect(screen.getByTestId('panel-hold').textContent).toBe('');

    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    const { structured, raw, quick, aiInput } = captured.mock.calls[0][0];
    expect(structured.technicianNotes).toBe('WHAT WE FOUND\nClear.\n\nWHAT WE DID\nTreated.');
    expect(structured.treatmentAddonCheckEnforced).toBe(true);
    expect(structured.treatmentAddonOutcomes).toHaveLength(1);
    expect(raw.technicianNotes).toBe('Perimeter done.\nTermite Bait Station: 12 stations checked');
    expect(quick).toEqual({ aiReportUsed: false, technicianNotes: 'Quick.' });
    expect(aiInput).toBe('Base notes.\nTermite Bait Station: 12 stations checked');
  });

  it('excludes WaveGuard Initial Setup & Membership while keeping Termite and Rodent physical setup installs', () => {
    const filtered = treatmentAddonsFromService({
      serviceAddons: [
        { id: 'w1', serviceKey: 'waveguard_initial_setup', serviceName: 'WaveGuard Initial Setup Service' },
        { id: 'w2', serviceKey: null, serviceName: 'WaveGuard Initial Setup Service' },
        { id: 'w3', serviceKey: 'waveguard_membership', serviceName: 'WaveGuard Membership' },
        { id: 't1', serviceKey: 'termite_installation_setup', serviceName: 'Termite Installation Setup' },
        { id: 'r1', serviceKey: 'rodent_bait_setup', serviceName: 'Rodent Bait Setup' },
      ],
    });
    expect(filtered.map((a) => a.id)).toEqual(['t1', 'r1']);
  });
});

describe('Mud dauber nests at closeout', () => {
  const nests = [{ id: 'n1', serviceKey: 'mud_dauber_removal', serviceName: 'Mud Dauber Nest Removal (3 nests)', nests: { visitId: 'v1', count: 3, unitPrice: 10, max: 20 } }];
  let check;
  function Harness() {
    check = useTreatmentAddonsCheck(nests);
    return <TreatmentAddonsSection check={check} />;
  }
  const answering = (ok) => {
    const fetch = vi.fn(async () => ({ ok, status: ok ? 200 : 503, json: async () => ({}) }));
    vi.stubGlobal('fetch', fetch);
    render(<Harness />);
    return fetch;
  };
  const sent = (fetch) => fetch.mock.calls.map(([url, options]) => [url, JSON.parse(options.body)]);
  afterEach(() => vi.unstubAllGlobals());

  it('two of three removed: the count is saved before the closeout may finish, and no note is asked for', async () => {
    const fetch = answering(true);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(fetch).not.toHaveBeenCalled();
    expect(check.holdReason('')).toBe('');
    fireEvent.click(screen.getByLabelText('One less nest'));
    expect(check.holdReason('')).toBe('Saving the nest count');
    await waitFor(() => expect(check.holdReason('')).toBe(''));
    expect(sent(fetch)).toEqual([['/api/admin/schedule/v1/nests', { count: 2, was: 3 }]]);
    expect(screen.getByText('$20')).toBeInTheDocument();
    expect(check.notDoneField().treatmentAddonOutcomes).toEqual([expect.objectContaining({ id: 'n1', status: 'done', note: '2 nests removed' })]);
  });

  it('more nests than the customer picked asks the technician to check with them first', async () => {
    answering(true);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByLabelText('One more nest'));
    expect(screen.getByRole('alert')).toHaveTextContent('Ask them before removing more');
    await waitFor(() => expect(check.holdReason('')).toBe(''));
  });

  it('a count changed back while the first save is still running holds the closeout until both have landed', async () => {
    const replies = [];
    const fetch = vi.fn(() => new Promise((resolve) => { replies.push(() => resolve({ ok: true, status: 200 })); }));
    vi.stubGlobal('fetch', fetch);
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByLabelText('One less nest'));
    fireEvent.click(screen.getByLabelText('One more nest'));
    expect(check.holdReason('')).toBe('Saving the nest count');
    replies[0]();
    await waitFor(() => expect(replies).toHaveLength(2));
    expect(check.holdReason('')).toBe('Saving the nest count');
    replies[1]();
    await waitFor(() => expect(check.holdReason('')).toBe(''));
    expect(sent(fetch).map(([, body]) => body)).toEqual([{ count: 2, was: 3 }, { count: 3, was: 2 }]);
  });

  it('not done saves zero nests', async () => {
    const fetch = answering(true);
    fireEvent.click(screen.getByRole('button', { name: 'Not done' }));
    await waitFor(() => expect(check.holdReason('')).toBe(''));
    expect(sent(fetch)[0][1]).toEqual({ count: 0, was: 3 });
    expect(check.notDoneField().notDoneTreatmentAddons).toHaveLength(1);
  });

  it('a count that cannot be saved goes back to the one on the visit, says so, and never blocks the closeout', async () => {
    const fetch = answering(false);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    fireEvent.click(screen.getByLabelText('One less nest'));
    expect(await screen.findByText(/Could not save the count/)).toBeInTheDocument();
    expect(screen.getByText('$30')).toBeInTheDocument();
    expect(check.holdReason('')).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Not done' }));
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(check.holdReason('')).toBe(''));
    expect(check.notDoneField().notDoneTreatmentAddons).toHaveLength(1);
  });
});
