// @vitest-environment jsdom
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
