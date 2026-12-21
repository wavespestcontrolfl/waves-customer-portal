// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React, { useState } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { OneBreathCloseoutStrip, useOneBreathCloseout } from './OneBreathCloseoutAssist';
import { useLawnVoiceFill } from './FastCompleteVoiceFill';

let capturedMicCallback = null;
vi.mock('../../hooks/useSpeechDictation', () => ({
  default: (onTranscript) => {
    capturedMicCallback = onTranscript;
    return { listening: false, supported: true, toggle: vi.fn(), starting: false, uploading: false };
  },
}));

afterEach(() => {
  cleanup();
  capturedMicCallback = null;
});

function Harness({ enabled = true, initialNote = '', readImpl, wrapUp, activeRows = [], needsProduct = true, onUpdateRow = vi.fn(), dictationPending = false, restoredFromUndo = null, noteOutcome = null }) {
  const [note, setNote] = useState(initialNote);
  const productVoice = { read: readImpl, settle: vi.fn(), confirms: [], checks: [] };
  const closeout = useOneBreathCloseout({
    enabled, serviceId: 'svc-1', note, setNote, noteOutcome, productVoice,
    activeRows, needsProduct, hasAmountFn: (r) => Number(r.totalAmount) > 0,
    onUpdateRow, wrapUp, dictationPending, restoredFromUndo,
  });
  return (
    <div>
      <textarea aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} />
      <div data-testid="hold-reason">{closeout.holdReason('')}</div>
      <div data-testid="office-field">{closeout.officeNoteField.officeNote || ''}</div>
      <OneBreathCloseoutStrip closeout={closeout} />
    </div>
  );
}

describe('OneBreathCloseoutAssist (Phase 2 Regular Pest)', () => {
  test('auto-runs once when dictation settles, splits office note, stages Send an estimate into bar, and caches hash', async () => {
    const setSpotFlag = vi.fn();
    const wrapUp = { enabled: true, view: { spotFlagEnabled: true, choice: { spotFlag: null }, set: () => setSpotFlag } };
    const readImpl = vi.fn().mockResolvedValue({
      status: 'read',
      products: [],
      unclear: [],
      customerNote: 'Treated exterior perimeter with Taurus SC.',
      officeNote: 'two dogs loose in backyard',
      internalChecks: [],
      estimateIntent: {
        barAvailable: true,
        primary: { serviceKey: 'mosquito', label: 'Mosquito Control', observationKey: 'shaded_harborage', heard: 'wants mosquito quote', safeNote: '' },
        extras: [],
      },
    });

    const { rerender } = render(
      <Harness
        initialNote="Treated exterior perimeter with Taurus SC. Office note: two dogs loose in backyard. Customer wants mosquito quote."
        readImpl={readImpl}
        wrapUp={wrapUp}
        dictationPending
      />,
    );
    expect(readImpl).not.toHaveBeenCalled();

    // Dictation settles -> smart trigger runs ONCE.
    await act(async () => {
      rerender(
        <Harness
          initialNote="Treated exterior perimeter with Taurus SC. Office note: two dogs loose in backyard. Customer wants mosquito quote."
          readImpl={readImpl}
          wrapUp={wrapUp}
          dictationPending={false}
        />,
      );
    });
    expect(readImpl).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText('Note')).toHaveValue('Treated exterior perimeter with Taurus SC.');
    expect(screen.getByTestId('office-field')).toHaveTextContent('two dogs loose in backyard');
    expect(screen.getByTestId('one-breath-estimate-prompt')).toHaveTextContent('Mosquito Control');
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('Confirm or dismiss the staged estimate request.');

    // Confirming opens/pre-fills SendEstimateBar via wrapUp.view.set('spotFlag')
    fireEvent.click(screen.getByRole('button', { name: '✓ Open bar' }));
    expect(setSpotFlag).toHaveBeenCalledWith({ serviceKey: 'mosquito', observationKey: 'shaded_harborage', note: '' });
    expect(screen.queryByTestId('one-breath-estimate-prompt')).toBeNull();
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('');
  });

  test('falls back to officeNote when SendEstimateBar is unavailable (pilot non-admin) and answers gap prompts at $0', async () => {
    const onUpdateRow = vi.fn();
    const wrapUp = { enabled: true, view: { spotFlagEnabled: false, choice: { spotFlag: null }, set: vi.fn() } };
    const readImpl = vi.fn().mockResolvedValue({
      status: 'read',
      products: [],
      unclear: [],
      customerNote: 'Treated foundation with Taurus SC.',
      officeNote: '',
      internalChecks: [],
      estimateIntent: {
        barAvailable: false,
        primary: { serviceKey: 'rodent', label: 'Rodent Control', observationKey: 'rodent_activity', heard: 'wants rodent quote', safeNote: '' },
        extras: [],
      },
    });

    render(
      <Harness
        initialNote="Treated foundation with Taurus SC."
        readImpl={readImpl}
        wrapUp={wrapUp}
        activeRows={[{ productId: 'p-taurus', name: 'Taurus SC', measure: 'liquid', units: ['fl_oz', 'gal'], totalAmount: '' }]}
        onUpdateRow={onUpdateRow}
      />,
    );

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Fill closeout' })); });
    expect(screen.queryByTestId('one-breath-estimate-prompt')).toBeNull();
    expect(screen.getByTestId('office-field')).toHaveTextContent('Heard estimate request: Rodent Control');
    expect(screen.getByTestId('one-breath-gap-prompts')).toHaveTextContent('How much Taurus SC did you apply?');

    // Speak gap answer -> deterministic $0 patch without calling readImpl again.
    act(() => { capturedMicCallback('2/3 gallon'); });
    expect(onUpdateRow).toHaveBeenCalledWith('p-taurus', { totalAmount: '0.67', amountUnit: 'gal' });
    expect(readImpl).toHaveBeenCalledTimes(1);
  });

  test('holds Generate when a leftover explicit office marker remains in the customer note (only when enabled)', () => {
    render(<Harness initialNote="Treated perimeter. Office note: gate code 4829" readImpl={vi.fn()} />);
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('Move the office note out of the customer note first.');

    cleanup();
    render(<Harness enabled={false} initialNote="Treated perimeter. Office note: gate code 4829" readImpl={vi.fn()} />);
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('');
    expect(screen.queryByTestId('one-breath-closeout-strip')).toBeNull();
  });

  test('keeps retry available when product read fails while still moving explicit officeNote out of customer note', async () => {
    const readImpl = vi.fn().mockResolvedValue({
      status: 'failed',
      products: [],
      unclear: [],
      customerNote: 'Treated foundation.',
      officeNote: 'call customer first',
      internalChecks: [],
      estimateIntent: { barAvailable: false, primary: null, extras: [] },
    });
    render(<Harness initialNote="Treated foundation. Office note: call customer first" readImpl={readImpl} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move to office note' })); });
    expect(screen.getByTestId('office-field')).toHaveTextContent('call customer first');
    expect(screen.getByLabelText('Note')).toHaveValue('Treated foundation.');
    // Fill closeout button stays available to retry products since status was failed (hash not cached).
    expect(screen.getByRole('button', { name: 'Fill closeout' })).toBeInTheDocument();
  });

  test('discards stale in-flight extraction responses when the tech edits the note before the request resolves', async () => {
    let resolveRead;
    const readImpl = vi.fn(() => new Promise((r) => { resolveRead = r; }));
    render(<Harness initialNote="Treated exterior. Office note: loose dog." readImpl={readImpl} />);

    fireEvent.click(screen.getByRole('button', { name: 'Move to office note' }));
    // Tech edits the note while extraction is still pending
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'Treated exterior and garage. Office note: loose dog.' } });

    await act(async () => {
      resolveRead({
        status: 'read',
        products: [],
        unclear: [],
        customerNote: 'Treated exterior.',
        officeNote: 'loose dog.',
        internalChecks: [],
        estimateIntent: { barAvailable: false, primary: null, extras: [] },
      });
    });

    // Intervening tech edit must NOT be overwritten by the stale response.
    expect(screen.getByLabelText('Note')).toHaveValue('Treated exterior and garage. Office note: loose dog.');
    expect(screen.getByTestId('office-field')).toHaveTextContent('');
  });

  test('passes oneBreath holds and officeNoteField through Screen 1 one-tap completion config', async () => {
    const { buildVisitFooterConfig } = await import('./fastCompleteOneTap');
    const submitted = [];
    const baseArgs = {
      ctx: { undoSend: { oneTapSend: true }, visitIdentity: {}, houseMix: false, traceOnReport: false },
      mode: null,
      lane: null,
      draft: null,
      submission: { submitting: false, stageBusy: false, hasPendingBody: () => false, submit: (fn) => submitted.push(fn()) },
      holdInputs: {},
      voiceHolds: null,
      generateMissing: { reason: '', stockRow: null },
      asks: { field: () => ({}), holds: () => '' },
      addonCheck: { holdReason: (r) => r, notDoneField: () => ({}) },
      formWithAddons: { note: 'Treated exterior.', method: 'perimeter_spray', customerHome: 'no' },
      rows: [],
      oneTap: false,
      trace: { zone: null },
      typedFeetValue: null,
      perimeterFeet: null,
      tipsAvailable: false,
      wrapUp: { fields: () => ({}), needsCheck: () => false },
      isReservice: false,
      promiseMarks: [],
      visitPhotos: { photos: [] },
      summary: () => 'Taurus SC',
      action: null,
      write: vi.fn(),
      writing: false,
      preReading: false,
      photoHold: '',
      traceHold: '',
      setStep: vi.fn(),
      reportFlowMissing: () => ({ reason: '', stockRow: null }),
      reportCustomerText: () => ({}),
      recordedApplication: () => ({}),
      followsVisitMethod: () => false,
      rowRate: () => null,
      outlineReuseField: {},
      timeOnSiteField: {},
    };

    const held = buildVisitFooterConfig({
      ...baseArgs,
      oneBreath: { holdReason: () => 'Confirm or dismiss the staged estimate request.', officeNoteField: { officeNote: 'dogs loose' } },
    });
    expect(held.footer.reason).toBe('Confirm or dismiss the staged estimate request.');

    const clear = buildVisitFooterConfig({
      ...baseArgs,
      oneBreath: { holdReason: (r) => r, officeNoteField: { officeNote: 'dogs loose' } },
    });
    expect(clear.footer.reason).toBe('');
    await clear.footer.onAction();
    expect(submitted[0]).toEqual(expect.objectContaining({ officeNote: 'dogs loose' }));
  });

  test('holds completion while extraction is in flight, restores officeNote from undo draft, and preserves >800 char overflow until shortened', async () => {
    let resolveRead;
    const readImpl = vi.fn(() => new Promise((r) => { resolveRead = r; }));
    const undoDraft = {
      autoGenerateReport: true,
      technicianNotes: 'Treated exterior.',
      officeNote: 'A'.repeat(790),
      autoReportContext: { rawNote: 'Treated exterior.' },
    };
    render(<Harness initialNote="Treated exterior." readImpl={readImpl} restoredFromUndo={undoDraft} />);
    expect(screen.getByTestId('office-field').textContent).toHaveLength(790);

    fireEvent.click(screen.getByRole('button', { name: 'Fill closeout' }));
    // Held while extraction is pending.
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('Reading closeout details from your note');

    await act(async () => {
      resolveRead({
        status: 'read',
        products: [],
        unclear: [],
        customerNote: 'Treated exterior.',
        officeNote: 'New dog warning beyond 800 chars',
        internalChecks: [],
        estimateIntent: { barAvailable: false, primary: null, extras: [] },
      });
    });

    // Overflowing office text is preserved intact (never silently truncated) and activates the shorten hold.
    expect(screen.getByTestId('office-field').textContent).toContain('New dog warning beyond 800 chars');
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('Shorten the office note.');
  });

  test('records automated office-note split as a machine write so noteOutcome editDistance stays 0', async () => {
    const { createDictationOutcomeTracker } = await import('../../lib/dictationOutcome');
    const send = vi.fn();
    const tracker = createDictationOutcomeTracker({ surface: 'visit_note', send, now: () => 5000 });
    const raw = 'Treated foundation. Office note: loose dog in back yard.';
    tracker.onDictationInsert('', raw, raw.length);

    const readImpl = vi.fn().mockResolvedValue({
      status: 'read',
      products: [],
      unclear: [],
      customerNote: 'Treated foundation.',
      officeNote: 'loose dog in back yard.',
      internalChecks: [],
      estimateIntent: { barAvailable: false, primary: null, extras: [] },
    });
    render(<Harness initialNote={raw} readImpl={readImpl} noteOutcome={tracker} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move to office note' })); });
    expect(screen.getByLabelText('Note')).toHaveValue('Treated foundation.');

    tracker.close('submitted', 'Treated foundation.');
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      surface: 'visit_note',
      action: 'submitted',
      clips: 1,
      editDistance: 0,
    }));
  });

  test('useLawnVoiceFill preserves office-note split and clears completion hold when product extraction fails', async () => {
    const applyVoiceFill = vi.fn();
    const request = vi.fn().mockResolvedValue({
      status: 'failed',
      reason: 'model_unavailable',
      products: [],
      unclear: [],
      customerNote: 'Spot treated sedge in front lawn.',
      officeNote: 'gate code 4422',
      internalChecks: [],
      estimateIntent: { barAvailable: false, primary: null, extras: [] },
    });
    function LawnHarness() {
      const [note, setNote] = useState('Spot treated sedge in front lawn. Office note: gate code 4422');
      const lawnVoice = useLawnVoiceFill({
        enabled: true,
        request,
        serviceId: 'svc-lawn-1',
        products: { rows: [], makeRow: vi.fn(), applyVoiceFill },
        ctx: { products: [], methods: [] },
      });
      const closeout = useOneBreathCloseout({
        gate: true,
        serviceId: 'svc-lawn-1',
        note,
        setNote,
        productVoice: lawnVoice,
        activeRows: [],
        needsProduct: false,
        hasAmountFn: () => true,
        onUpdateRow: vi.fn(),
        wrapUp: { enabled: false },
        dictationPending: false,
      });
      return (
        <div>
          <textarea aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} />
          <div data-testid="hold-reason">{closeout.holdReason('')}</div>
          <div data-testid="office-field">{closeout.officeNoteField.officeNote || ''}</div>
          <div data-testid="voice-error">{lawnVoice.error || ''}</div>
          <OneBreathCloseoutStrip closeout={closeout} />
        </div>
      );
    }

    render(<LawnHarness />);
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('Move the office note out of the customer note first.');

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Move to office note' })); });
    expect(screen.getByLabelText('Note')).toHaveValue('Spot treated sedge in front lawn.');
    expect(screen.getByTestId('office-field')).toHaveTextContent('gate code 4422');
    expect(screen.getByTestId('hold-reason')).toHaveTextContent('');
    expect(screen.getByTestId('voice-error').textContent).not.toBe('');
    expect(applyVoiceFill).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Fill closeout' })).toBeInTheDocument();
  });
});
