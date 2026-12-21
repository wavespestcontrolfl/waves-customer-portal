// client/src/components/tech/OneBreathCloseoutAssist.jsx
//
// Phase 2 One-Breath Stop Closeout (GATE_ONE_BREATH_CLOSEOUT):
// - Smart trigger: runs once when a dictation session settles on a new note hash
//   (never double-calls /voice-fill/products on "Write report").
// - Deterministic explicit "office note" split into an editable staff-only box
//   (leftover explicit marker holds Generate until moved).
// - Unconfirmed "Stage Send an estimate" prompt that opens SendEstimateBar
//   preselected (falling back to officeNote when the bar is unavailable or extra
//   services are named).
// - Missing-field gap prompts with 1-tap follow-up voice answers parsed
//   deterministically at $0 into the missing slot.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import useSpeechDictation from '../../hooks/useSpeechDictation';
import { Button } from '../ui';
import { isEditableOneTapUndoDraft } from './fastCompleteOneTap';
import { OfficeNote, OFFICE_NOTE_MAX_CHARS } from './FastCompleteVoiceFill';
import {
  buildCloseoutGapPrompts,
  hasLeftoverOfficeMarker,
  hashCloseoutNote,
  parseDeterministicGapAnswer,
} from '../../lib/closeout-gap-prompts';

function appendOfficeLine(prev, nextLine) {
  const existingLines = String(prev || '').split('\n').map((l) => l.trim()).filter(Boolean);
  const incomingLines = String(nextLine || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!incomingLines.length) return existingLines.join('\n');
  const seen = new Set(existingLines.map((l) => l.toLowerCase()));
  for (const line of incomingLines) {
    const key = line.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      existingLines.push(line);
    }
  }
  return existingLines.join('\n');
}

function restoredOfficeNoteOf(draft) {
  if (!isEditableOneTapUndoDraft(draft) || typeof draft?.officeNote !== 'string') return '';
  return draft.officeNote.trim();
}

function computeCloseoutHold({ enabled, extracting, note, officeNote, internalChecks, pendingEstimate, productVoice }) {
  if (!enabled) return '';
  if (extracting) return 'Reading closeout details from your note…';
  if (hasLeftoverOfficeMarker(note)) return 'Move the office note out of the customer note first.';
  if (officeNote.length > OFFICE_NOTE_MAX_CHARS) return 'Shorten the office note.';
  if (internalChecks.length > 0) return 'Check the flagged internal note item first.';
  if (pendingEstimate) return 'Confirm or dismiss the staged estimate request.';
  if (productVoice?.confirms?.length > 0 || productVoice?.checks?.length > 0) {
    return 'Confirm the products I filled before writing the report.';
  }
  return '';
}

function canStageInBar(intent, wrapUp) {
  const view = wrapUp?.view;
  return Boolean(intent?.barAvailable && wrapUp?.enabled && view?.spotFlagEnabled && !view?.choice?.spotFlag?.serviceKey);
}

function resolveEstimateIntent(intent, wrapUp) {
  const extras = Array.isArray(intent?.extras) ? intent.extras.map((e) => e.label).filter(Boolean) : [];
  const lines = extras.length ? [`Heard estimate request: ${extras.join(', ')}`] : [];
  const primary = intent?.primary || null;
  if (!primary) return { pending: null, officeLines: lines };
  if (canStageInBar(intent, wrapUp)) return { pending: primary, officeLines: lines };
  lines.push(`Heard estimate request: ${primary.label}`);
  return { pending: null, officeLines: lines };
}

function applySplitResponse(res, rawNote, { setNote, wrapUp, setOfficeNote, setInternalChecks, setPendingEstimate }) {
  let nextNote = rawNote;
  if (res?.officeNote) {
    setOfficeNote((prev) => appendOfficeLine(prev, res.officeNote));
    if (typeof res.customerNote === 'string' && res.customerNote !== rawNote && typeof setNote === 'function') {
      setNote(res.customerNote);
      nextNote = res.customerNote;
    }
  }
  setInternalChecks(Array.isArray(res?.internalChecks) ? res.internalChecks : []);
  const { pending, officeLines } = resolveEstimateIntent(res?.estimateIntent, wrapUp);
  if (officeLines.length) setOfficeNote((prev) => officeLines.reduce(appendOfficeLine, prev));
  if (pending) setPendingEstimate(pending);
  return nextNote;
}

function GapPromptMicButton({ prompt, serviceId, disabled, onAnswer }) {
  const { listening, supported, toggle, starting, uploading } = useSpeechDictation(
    (heard) => { if (heard) onAnswer(prompt, heard); },
    { dictationContext: { serviceId, channel: 'tech_note' } },
  );
  if (!supported) return null;
  const busy = starting || uploading;
  return (
    <Button type="button" size="sm" variant="secondary" disabled={disabled || busy} onClick={toggle}>
      {listening ? 'Stop' : busy ? 'Hearing…' : 'Speak answer'}
    </Button>
  );
}

function buildReadGuards(enabled, extractedHash, productVoice) {
  const isCached = (text) => Boolean(enabled && extractedHash && hashCloseoutNote(text) === extractedHash);
  return {
    hasCachedHash: isCached,
    needsProductRead: (readNote, noteText, text) => Boolean(productVoice?.read && readNote !== noteText && !isCached(text)),
    extraProductRead: (preFilled, text) => (productVoice?.read && !preFilled && !isCached(text) ? () => productVoice.read(text) : null),
    skipSettle: (text) => Boolean(!productVoice?.read || isCached(text)),
  };
}

function resolveEnabled({ enabled, gate, oneTap, mode, productVoice }) {
  if (enabled !== undefined) return Boolean(enabled);
  return Boolean(gate && productVoice?.read && !oneTap && !mode);
}

function applyGapAnswerToSheet(prompt, heard, { onUpdateRow, latestRef, setGapNote, runExtract }) {
  const parsed = parseDeterministicGapAnswer(prompt, heard);
  if (parsed.matched && typeof onUpdateRow === 'function') {
    onUpdateRow(parsed.productId, parsed.patch);
    setGapNote(`Filled ${prompt.productName || 'row'} from "${parsed.heard}" — review before sending.`);
    return;
  }
  if (typeof latestRef.current.setNote !== 'function') return;
  const base = String(latestRef.current.note || '').trim();
  const joined = base ? `${base}\n${heard.trim()}` : heard.trim();
  const prev = latestRef.current.note;
  latestRef.current.note = joined;
  latestRef.current.setNote(joined, prev);
  void runExtract(joined);
}

export function useOneBreathCloseout(opts) {
  const { serviceId, note = '', setNote, setForm, noteOutcome, productVoice, activeRows = [], needsProduct = false, hasAmountFn, onUpdateRow, wrapUp, dictationPending = false, defaultMethod = 'perimeter_spray', restoredFromUndo } = opts;
  const enabled = resolveEnabled(opts);
  const initialOffice = String(opts.initialOfficeNote || '').trim() || restoredOfficeNoteOf(restoredFromUndo);
  const latestRef = useRef({ note, setNote: null, productVoice, wrapUp, defaultMethod });
  const updateNote = useCallback((v, prevNote) => {
    const before = prevNote !== undefined ? prevNote : latestRef.current.note;
    noteOutcome?.onMachineWrite(before, v, 'machine');
    if (typeof setNote === 'function') setNote(v);
    else if (typeof setForm === 'function') setForm((prev) => ({ ...prev, note: v }));
  }, [noteOutcome, setNote, setForm]);
  const [extracting, setExtracting] = useState(false);
  const [extractedHash, setExtractedHash] = useState('');
  const [officeNote, setOfficeNote] = useState(() => initialOffice);
  const [internalChecks, setInternalChecks] = useState([]);
  const [pendingEstimate, setPendingEstimate] = useState(null);
  const [gapNote, setGapNote] = useState('');
  const prevDictatingRef = useRef(dictationPending);
  const reqSeqRef = useRef(0);
  latestRef.current = { note, setNote: updateNote, productVoice, wrapUp, defaultMethod };

  useEffect(() => {
    setExtractedHash(''); setOfficeNote(initialOffice); setInternalChecks([]); setPendingEstimate(null); setGapNote('');
  }, [serviceId, initialOffice]);

  const runExtract = useCallback(async (explicitNote) => {
    const { note: curNote, setNote: setCurNote, productVoice: pv, wrapUp: w, defaultMethod: method } = latestRef.current;
    const source = String(explicitNote ?? curNote ?? '').trim();
    if (!enabled || !source || !pv?.read) return null;
    const seq = ++reqSeqRef.current;
    setExtracting(true); setGapNote('');
    const res = await pv.read(source);
    if (seq !== reqSeqRef.current) return null;
    setExtracting(false);
    if (!res || res.status === 'unavailable') return res;
    if (String(latestRef.current.note || '').trim() !== source) return null;
    const settledNote = applySplitResponse(res, source, { setNote: setCurNote, wrapUp: w, setOfficeNote, setInternalChecks, setPendingEstimate });
    pv.settle(res, method, settledNote);
    if (res.status === 'read') setExtractedHash(hashCloseoutNote(settledNote) || hashCloseoutNote(source));
    return res;
  }, [enabled]);

  useEffect(() => {
    const wasDictating = prevDictatingRef.current;
    prevDictatingRef.current = dictationPending;
    if (!enabled || !wasDictating || dictationPending) return;
    const curHash = hashCloseoutNote(note);
    if (curHash && curHash !== extractedHash) void runExtract(note);
  }, [enabled, dictationPending, note, extractedHash, runExtract]);

  const confirmEstimate = useCallback(() => {
    if (!pendingEstimate) return;
    const w = latestRef.current.wrapUp;
    if (w?.view?.set && !w.view?.choice?.spotFlag?.serviceKey) {
      w.view.set('spotFlag')({ serviceKey: pendingEstimate.serviceKey, observationKey: pendingEstimate.observationKey || '', note: pendingEstimate.safeNote || '' });
    } else setOfficeNote((prev) => appendOfficeLine(prev, `Heard estimate request: ${pendingEstimate.label}`));
    setPendingEstimate(null);
  }, [pendingEstimate]);

  const answerGap = useCallback((prompt, heard) => applyGapAnswerToSheet(prompt, heard, { onUpdateRow, latestRef, setGapNote, runExtract }), [onUpdateRow, runExtract]);
  const gapPrompts = useMemo(() => (enabled && extractedHash ? buildCloseoutGapPrompts({ activeRows, needsProduct, hasAmountFn }) : []), [enabled, extractedHash, activeRows, needsProduct, hasAmountFn]);
  const ownHold = computeCloseoutHold({ enabled, extracting, note, officeNote, internalChecks, pendingEstimate, productVoice });
  const curHash = hashCloseoutNote(note);
  return {
    enabled, serviceId, extracting, officeNote, setOfficeNote, officeNoteTooLong: officeNote.length > OFFICE_NOTE_MAX_CHARS,
    leftoverMarker: hasLeftoverOfficeMarker(note), stale: Boolean(enabled && curHash && curHash !== extractedHash),
    officeNoteField: officeNote.trim() ? { officeNote: officeNote.trim() } : {},
    completionOfficeField: (draft) => ({
      ...(officeNote.trim() ? { officeNote: officeNote.trim() } : {}),
      ...(draft?.extractedOfficeNote ? { extractedOfficeNote: draft.extractedOfficeNote } : {}),
    }),
    ...buildReadGuards(enabled, extractedHash, productVoice),
    holdReason: (baseReason) => ownHold || baseReason, runExtract: () => void runExtract(),
    internalChecks, dismissInternalCheck: (idx) => setInternalChecks((p) => p.filter((_, i) => i !== idx)),
    pendingEstimate, confirmEstimate, dismissEstimate: () => setPendingEstimate(null), gapPrompts, gapNote, answerGap,
  };
}

function CloseoutTriggerBar({ closeout, locked }) {
  if (!closeout.enabled || (!closeout.stale && !closeout.extracting && !closeout.leftoverMarker)) return null;
  const copy = closeout.extracting
    ? 'Reading closeout details from your note…'
    : closeout.leftoverMarker
      ? 'Office note marker found in customer note — split before writing report.'
      : 'Fill products, office note, and estimate prompts from your note.';
  const btn = closeout.leftoverMarker ? 'Move to office note' : closeout.extracting ? 'Reading…' : 'Fill closeout';
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-sm text-ui-label text-zinc-800">
      <span>{copy}</span>
      <Button type="button" size="sm" variant="secondary" disabled={locked || closeout.extracting} onClick={closeout.runExtract}>{btn}</Button>
    </div>
  );
}

function EstimateStageCard({ pending, locked, onDismiss, onConfirm }) {
  if (!pending) return null;
  return (
    <div className="px-3 py-2 bg-zinc-50 border border-zinc-300 rounded-sm text-ui-label text-zinc-900 flex flex-wrap items-center justify-between gap-2" data-testid="one-breath-estimate-prompt">
      <div>
        <strong>Stage Send an estimate: {pending.label}</strong>
        {pending.heard && <p className="text-12 text-ink-secondary m-0">Heard: &ldquo;{pending.heard}&rdquo;</p>}
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" size="sm" variant="secondary" disabled={locked} onClick={onDismiss}>Dismiss</Button>
        <Button type="button" size="sm" variant="primary" disabled={locked} onClick={onConfirm}>✓ Open bar</Button>
      </div>
    </div>
  );
}

function GapPromptsCard({ prompts, serviceId, locked, onAnswer }) {
  if (!prompts.length) return null;
  return (
    <div className="px-3 py-2 bg-zinc-50 border border-zinc-200 rounded-sm space-y-1.5" data-testid="one-breath-gap-prompts">
      {prompts.map((gp) => (
        <div key={gp.id} className="flex flex-wrap items-center justify-between gap-2 text-ui-label text-zinc-900">
          <span>{gp.prompt}</span>
          <GapPromptMicButton prompt={gp} serviceId={serviceId} disabled={locked} onAnswer={onAnswer} />
        </div>
      ))}
    </div>
  );
}

export function OneBreathCloseoutStrip({ closeout, locked = false }) {
  if (!closeout || (!closeout.enabled && !closeout.officeNote)) return null;
  const officeVoice = {
    enabled: Boolean(closeout.officeNote),
    officeNote: closeout.officeNote,
    setOfficeNote: closeout.setOfficeNote,
    officeNoteTooLong: closeout.officeNoteTooLong,
  };
  return (
    <div className="space-y-2 mt-2" data-testid="one-breath-closeout-strip">
      <CloseoutTriggerBar closeout={closeout} locked={locked} />
      <EstimateStageCard pending={closeout.pendingEstimate} locked={locked} onDismiss={closeout.dismissEstimate} onConfirm={closeout.confirmEstimate} />
      {closeout.internalChecks.length > 0 && (
        <section className="tech-visit-choice-section" aria-label="Office note checks">
          <div className="tech-visit-section-head">
            <h3 className="tech-visit-section-title">Check customer note</h3>
            <span className="tech-visit-muted">{closeout.internalChecks.length === 1 ? '1 to look at' : `${closeout.internalChecks.length} to look at`}</span>
          </div>
          <ul className="tech-visit-check-list">
            {closeout.internalChecks.map((chk, idx) => (
              <li key={`${chk.reason}-${idx}`} className="tech-visit-check" data-testid="one-breath-internal-check">
                <span className="tech-visit-check-text">
                  {chk.text}
                  {chk.heard && <span className="tech-visit-heard block mt-0.5">{`Heard: \u201C${chk.heard}\u201D`}</span>}
                </span>
                <Button type="button" variant="secondary" className="tech-visit-action" disabled={locked} onClick={() => closeout.dismissInternalCheck(idx)}>✓ Got it</Button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <GapPromptsCard prompts={closeout.gapPrompts} serviceId={closeout.serviceId} locked={locked} onAnswer={closeout.answerGap} />
      {closeout.gapNote && <p className="tech-visit-muted" role="status">{closeout.gapNote}</p>}
      <OfficeNote voice={officeVoice} locked={locked} />
    </div>
  );
}
