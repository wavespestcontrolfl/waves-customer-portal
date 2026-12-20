// "About this home": the one short lasting staff note for a home (server/services/home-note.js). Shown at the top of every
// visit on the tech Visit Brief, and on the admin customer profile for a home with no visit open. Staff only: the
// customer never sees it. `request(path, options)` is the caller's own staff fetch (it throws an Error with .status and the
// refusal body as .details or .body). In the Visit Brief the panel gives `services` + `byService`: the note rides the
// visit-brief answer (first stop member that carried it), so the panel adds no request; the office page gives `path` and the
// section reads it itself. The time a save is checked against is pinned when editing STARTS, so a brief that refreshes
// under an open editor can never make a save overwrite a newer note. Tech portal style rule: inline styles, no Tailwind; the
// yellow and quiet buttons below are the shared look (STANDARD R2) drawn with its tokens, because this panel also sits in the
// field workspace, which has its own button sizes.
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatETDate } from '../../lib/timezone';
import { DEAD_ASSIGNMENT_STATUSES } from './routeStops';
import useSpeechDictation from '../../hooks/useSpeechDictation';
import { setDictationPending } from '../../hooks/dictationPending';
import { formatElapsed } from '../../hooks/useMicMeter';
import { LiveWordsBubble } from '../../components/tech/DictationButton';

const MAX = 1000;
const PLACEHOLDER = 'Gate quirks, dogs, picky spots, personal details for the next tech…';
const C = {
  bg: 'var(--tfx-bg, #fafaf9)',
  card: 'var(--tfx-card, #ffffff)',
  border: 'var(--tfx-border, #d6d3d1)',
  accent: 'var(--tfx-accent, #1c1917)',
  amber: 'var(--tfx-amber, #854d0e)',
  red: 'var(--tfx-red, #a32d2d)',
  text: 'var(--tfx-text, #1c1917)',
  muted: 'var(--tfx-muted, #57534e)',
  onAccent: 'var(--tfx-on-accent, #ffffff)',
};
const MIC_PALETTE = { accent: C.accent, muted: C.muted, red: C.red, card: C.card };
const labelStyle = { fontSize: 14, fontWeight: 500, lineHeight: 1.4, color: C.text, margin: '16px 0 6px' };
const framedBoxStyle = { border: `1px solid ${C.border}`, borderRadius: 2, padding: '10px 12px', margin: '0 0 14px', background: C.bg };
const lineStyle = { fontSize: 14, color: C.muted, margin: '3px 0 0' };
const btnStyle = { minHeight: 48, padding: '8px 16px', borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 };
const primaryBtn = { ...btnStyle, border: '1px solid var(--waves-gold-border, #e0bd00)', background: 'var(--waves-gold, #ffd700)', color: 'var(--waves-gold-ink, #04395e)' };
const quietBtn = { ...btnStyle, border: 'none', background: 'transparent', color: C.text };
const recordingBtn = { ...btnStyle, border: `1px solid ${C.red}`, background: C.red, color: C.onAccent };

export function appendHomeNoteText(current, spoken) {
  const chunk = String(spoken || '').trim();
  if (!chunk) return current || '';
  const base = String(current || '');
  if (!base.trim()) return chunk;
  const sep = /\s$/.test(base) ? '' : ' ';
  return `${base}${sep}${chunk}`;
}

function MicGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10v1a7 7 0 0 0 14 0v-1" />
      <line x1="12" y1="19" x2="12" y2="22" />
    </svg>
  );
}

function useEscapeCancelRecording(active, abandon) {
  useEffect(() => {
    if (!active) return undefined;
    const onKeyDown = (event) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      abandon();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [active, abandon]);
}

function InlineRecordingStatus({ elapsedSeconds, onCancel }) {
  return (
    <span
      data-testid="home-note-recording-status"
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 10px',
        borderRadius: 999, border: `1px solid ${C.border}`, background: C.card, color: C.text,
        fontSize: 14, fontVariantNumeric: 'tabular-nums',
      }}
    >
      <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', background: C.red, display: 'inline-block' }} />
      <span>{formatElapsed(elapsedSeconds)}</span>
      {typeof onCancel === 'function' && (
        <button
          type="button"
          onClick={onCancel}
          aria-label="Cancel dictation"
          style={{ border: 'none', background: 'transparent', color: C.muted, cursor: 'pointer', fontSize: 16, lineHeight: 1, padding: '0 2px', minWidth: 24, minHeight: 24 }}
        >
          ×
        </button>
      )}
    </span>
  );
}

const refusalNote = (err) => (err?.details || err?.body || {}).note;

// The note the Visit Brief answer carries (visit-brief's `homeNote` = { note, customerId }, one per customer): the first stop
// member that answered with it. { id, note, customerId } or null (no answer carried one: nothing to show).
export function homeNoteFor(services, byService) {
  const member = services.find((s) => byService?.[s.id]?.brief?.homeNote !== undefined);
  if (!member) return null;
  const carried = byService[member.id].brief.homeNote;
  return {
    id: member.id, note: carried?.note || null, customerId: carried?.customerId || null, answer: carried,
  };
}
// The customer a stop member is for NOW (the schedule's own row). A brief kept from before a merge or undo can still carry the
// old customer's note under the same visit id; when the two differ the note is not shown and any draft is dropped.
// undefined = the row has no customer field at all (unknown, cannot compare); null = the row says the visit has NO customer
// (it lost it); otherwise the customer id.
const memberCustomerId = (services, id) => {
  const member = services.find((m) => m.id === id);
  const fields = ['customer_id', 'customerId'].filter((key) => member && key in member);
  if (!fields.length) return undefined;
  return fields.map((key) => member[key]).find((value) => value) || null;
};
const customerDiffers = (now, carriedId) => now !== undefined && now !== (carriedId || null);
const carriedForOtherCustomer = (services, picked) => Boolean(picked) && customerDiffers(memberCustomerId(services, picked.id), picked.customerId);
// What the Visit Brief answer offers for this stop: the carried note, unless it is for another customer than the row's now.
const briefView = (services, byService) => {
  const carried = services ? homeNoteFor(services, byService) : null;
  const wrongCustomer = Boolean(services && carriedForOtherCustomer(services, carried));
  return { picked: wrongCustomer ? null : carried, wrongCustomer };
};
// The member row the edit started on now belongs to another customer (a merge or undo moved the visit): this holds even when
// the refreshed brief carries no note at all, so the check reads the schedule row, not the brief.
const pinnedMemberMoved = (services, pin) => Boolean(services && pin && pin.memberId) && customerDiffers(memberCustomerId(services, pin.memberId), pin.customerId);
// Where a save goes: the member the edit started on while it is still the technician's; once it is not (gone from the stop or in a
// dead status), a current sibling member that confirms the SAME customer, keeping the pinned note id and revision. None: the pinned
// route stands and the server refuses it.
const saveRouteFor = (services, pin) => {
  const alive = (member) => !DEAD_ASSIGNMENT_STATUSES.has(member.status);
  const original = services && services.find((m) => m.id === pin.memberId);
  if (!services || !pin.memberId || (original && alive(original))) return pin.route;
  const sibling = services.find((m) => alive(m) && pin.customerId && memberCustomerId(services, m.id) === pin.customerId);
  return sibling ? visitNotePath(sibling.id) : pin.route;
};
const livePinOf = (pin, stopKey, blocked) => (pin && pin.stopKey === stopKey && !blocked ? pin : null);
const visitNotePath = (id) => `/admin/schedule/${id}/home-note`;

function byline(note) {
  const when = note.updatedAt ? formatETDate(note.updatedAt, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  return `Updated ${when}${note.updatedByFirstName ? ` by ${note.updatedByFirstName}` : ''}`;
}

function NoteEditor({ draft, setDraft, state, onSave, onCancel, dictation, onToggleMic, micButtonRef, dictationPending }) {
  const over = draft.length > MAX;
  const saveBlocked = state.busy || over || dictationPending;
  const micBusy = dictation.uploading;
  const micLabel = micBusy ? 'Transcribing…' : dictation.listening ? 'Stop dictation' : 'Speak note';
  const canCancelRecording = Boolean(dictation.recording && typeof dictation.abandon === 'function');
  return (
    <div data-testid="home-note-editor" style={{ marginTop: 8 }}>
      <textarea
        data-own-mic="true"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        disabled={state.busy}
        rows={5}
        placeholder={PLACEHOLDER}
        aria-label="About this home"
        style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 6, border: `1px solid ${C.border}`, background: C.card, color: C.text, fontSize: 16, resize: 'vertical' }}
      />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginTop: 6 }}>
        <button type="button" onClick={onSave} disabled={saveBlocked} style={{ ...primaryBtn, opacity: saveBlocked ? 0.6 : 1 }}>
          {state.busy ? 'Saving…' : dictationPending ? 'Waiting for words…' : 'Save'}
        </button>
        {dictation.supported && (
          <button
            ref={micButtonRef}
            type="button"
            onClick={onToggleMic}
            disabled={state.busy || micBusy}
            aria-pressed={dictation.listening}
            aria-busy={micBusy || undefined}
            style={dictation.listening ? recordingBtn : primaryBtn}
          >
            <MicGlyph />
            <span>{micLabel}</span>
          </button>
        )}
        <button type="button" onClick={onCancel} disabled={state.busy} style={quietBtn}>Cancel</button>
        {canCancelRecording && <InlineRecordingStatus elapsedSeconds={dictation.elapsedSeconds} onCancel={dictation.abandon} />}
        {dictation.liveText && <LiveWordsBubble text={dictation.liveText} migrated={false} palette={MIC_PALETTE} />}
        <span style={{ ...lineStyle, margin: 0, marginLeft: 'auto', color: over ? C.red : C.muted }}>{draft.length}/{MAX}</span>
      </div>
      {over && <p role="status" style={{ ...lineStyle, color: C.red }}>Shorten the note to {MAX} characters to save it.</p>}
    </div>
  );
}

function Conflict({ note, onKeep, onCancel }) {
  return (
    <div role="alert" data-testid="home-note-conflict" style={{ marginTop: 8, padding: 10, borderRadius: 4, border: `1px solid ${C.border}`, background: C.bg }}>
      <p style={{ ...lineStyle, color: C.amber, margin: 0 }}>Someone else changed this note.</p>
      <p style={{ fontSize: 14, color: C.text, margin: '6px 0 0', whiteSpace: 'pre-wrap' }}>{note ? note.body : 'The note was removed.'}</p>
      <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <button type="button" onClick={onKeep} style={primaryBtn}>Keep editing</button>
        <button type="button" onClick={onCancel} style={quietBtn}>Cancel</button>
      </div>
    </div>
  );
}

function NoteReadView({ note, onEdit, onSpeak, canSpeak, speakDisabled }) {
  return (
    <>
      {note ? (
        <>
          <p style={{ fontSize: 14, color: C.text, margin: '3px 0 0', whiteSpace: 'pre-wrap' }}>{note.body}</p>
          <p style={lineStyle}>{byline(note)}</p>
        </>
      ) : <p style={lineStyle}>No note yet.</p>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 }}>
        {canSpeak && (
          <button type="button" onClick={onSpeak} disabled={speakDisabled} style={{ ...primaryBtn, opacity: speakDisabled ? 0.6 : 1 }}>
            <MicGlyph />
            <span>{speakDisabled ? 'Transcribing…' : 'Speak note'}</span>
          </button>
        )}
        <button type="button" onClick={onEdit} style={primaryBtn}>{note ? 'Edit' : 'Add note'}</button>
      </div>
    </>
  );
}

const IDLE = { busy: false, error: '', saved: false, conflict: null };

const loadedFrom = (data) => ({ status: data?.editable === false ? 'none' : 'ready', note: data?.note || null, customerId: data?.customerId || null });
const failedLoad = (err) => ({
  status: [403, 404, 422].includes(err?.status) ? 'none' : 'error', note: null, customerId: null, message: err?.status === 422 ? err.message : '',
});
// A stale save shows the newer note; a visit that moved to another customer is only an error line.
const saveFailure = (err) => {
  const code = (err?.details || err?.body || {}).code;
  if (err?.status === 409 && code !== 'customer_changed') return { ...IDLE, conflict: { note: refusalNote(err) || null } };
  return { ...IDLE, error: String(err?.message || err).slice(0, 160) };
};
const initialLoad = (picked) => (picked
  ? { status: 'ready', note: picked.note, customerId: picked.customerId }
  : { status: 'loading', note: null, customerId: null });
// What editing is checked against: the stop, the member row, the customer, and the exact note (id + revision) it started from.
const pinFor = (route, stopKey, load, memberId) => ({
  route, stopKey, memberId, noteId: load.note?.id || null, revision: load.note?.revision || 0, customerId: load.customerId,
});
const repinned = (pin, note) => ({ ...pin, noteId: note?.id || null, revision: note?.revision || 0 });
// An answer with no `note` field (an unreadable 2xx) is an unknown outcome: the draft stays.
const confirmedNote = (out) => {
  if (!out || !('note' in out)) throw new Error('Could not confirm the save. Your text is still here; check the note and try again.');
  return out.note || null;
};
const movedToOtherCustomer = (pin, customerId) => Boolean(pin && customerId && pin.customerId && customerId !== pin.customerId);
// An open draft keeps its own route when a refreshed brief carries no note (a failed lookup) or another stop member supplies it.
const noteRoute = (picked, pin, fed, path, serviceId) => {
  if (!fed && path) return path;
  if (picked) return visitNotePath(picked.id);
  if (pin && pin.route) return pin.route;
  return !fed && serviceId ? visitNotePath(serviceId) : null;
};

function useHomeNoteDictation({ livePin, loadCustomerId, pickedId, serviceId, pinRef, editSessionRef, onSpoken }) {
  const activeCustomerId = livePin?.customerId || loadCustomerId || null;
  const activeServiceId = serviceId || livePin?.memberId || pickedId || null;
  const micButtonRef = useRef(null);
  // Each started recording binds to the exact edit session that launched it, so a cancelled upload's
  // late transcript can never append into a freshly reopened editor for the same customer.
  const recordingSessionRef = useRef(0);
  const sameEditSession = useCallback(
    () => Boolean(pinRef.current && editSessionRef.current > 0 && editSessionRef.current === recordingSessionRef.current),
    [pinRef, editSessionRef],
  );
  const dictationContext = useMemo(() => {
    if (!activeCustomerId && !activeServiceId) return undefined;
    return { ...(activeCustomerId ? { customerId: activeCustomerId } : {}), ...(activeServiceId ? { serviceId: activeServiceId } : {}) };
  }, [activeCustomerId, activeServiceId]);
  const appendDictated = useCallback((spoken) => {
    if (!sameEditSession()) return;
    onSpoken(spoken);
  }, [sameEditSession, onSpoken]);
  const dictation = useSpeechDictation(appendDictated, {
    uploadServiceId: activeServiceId || undefined,
    dictationContext,
    micRef: micButtonRef,
    resendWanted: sameEditSession,
  });
  const pending = Boolean(dictation.starting || dictation.uploading || (dictation.mode === 'upload' && dictation.listening));
  const pendingId = useId();
  useEffect(() => {
    setDictationPending(pendingId, pending);
    return () => setDictationPending(pendingId, false);
  }, [pending, pendingId]);
  useEscapeCancelRecording(Boolean(dictation.recording && typeof dictation.abandon === 'function'), dictation.abandon);
  const toggleMic = useCallback((event) => {
    if (dictation.uploading) return;
    if (!dictation.listening && !dictation.starting) {
      recordingSessionRef.current = editSessionRef.current;
    }
    dictation.toggle(event);
  }, [dictation, editSessionRef]);
  const stopRef = useRef(() => {});
  stopRef.current = () => {
    recordingSessionRef.current = 0;
    if (dictation.recording && typeof dictation.abandon === 'function') dictation.abandon();
    else if (dictation.listening || dictation.starting) dictation.cancel();
  };
  return { dictation, pending, stopRef, toggleMic, micButtonRef };
}

function HomeNoteBody({ load, shownDraft, setDraft, state, read, startEdit, startSpeak, save, cancelEdit, keepMine, dictation, onToggleMic, micButtonRef, dictationPending }) {
  return (
    <>
      {load.status === 'loading' && <p style={lineStyle}>Loading…</p>}
      {load.status === 'error' && (
        <p role="alert" style={{ ...lineStyle, color: C.amber }}>
          Couldn&apos;t load the note. <button type="button" onClick={read} style={{ ...primaryBtn, marginLeft: 8 }}>Retry</button>
        </p>
      )}
      {load.status === 'ready' && shownDraft === null && (
        <NoteReadView note={load.note} onEdit={startEdit} onSpeak={startSpeak} canSpeak={Boolean(dictation.supported)} speakDisabled={Boolean(dictation.uploading)} />
      )}
      {shownDraft !== null && (
        <NoteEditor
          draft={shownDraft}
          setDraft={setDraft}
          state={state}
          onSave={save}
          onCancel={cancelEdit}
          dictation={dictation}
          onToggleMic={onToggleMic}
          micButtonRef={micButtonRef}
          dictationPending={dictationPending}
        />
      )}
      {state.conflict && <Conflict note={state.conflict.note} onKeep={keepMine} onCancel={cancelEdit} />}
      {state.saved && <p role="status" style={lineStyle}>Saved.</p>}
      {state.error && <p role="alert" style={{ ...lineStyle, color: C.red }}>{state.error}</p>}
    </>
  );
}

export default function HomeNoteSection({ request, path, stopKey, services, byService, onSaved, serviceId = null, framed = false }) {
  const { picked, wrongCustomer } = briefView(services, byService);
  const fed = Boolean(services);
  const [load, setLoad] = useState(initialLoad(picked));
  const [draft, setDraft] = useState(null);
  const [pin, setPin] = useState(null);
  const [state, setState] = useState(IDLE);
  const pinMoved = pinnedMemberMoved(services, pin);
  const livePin = livePinOf(pin, stopKey, wrongCustomer || pinMoved);
  const shownDraft = livePin ? draft : null;
  const route = noteRoute(picked, livePin, fed, path, serviceId);
  const pinRef = useRef(null);
  pinRef.current = livePin;
  const editSessionCounterRef = useRef(0);
  const editSessionRef = useRef(0);
  const prevSourceRef = useRef({ fed, path, serviceId });
  const onSpoken = useCallback((spoken) => setDraft((prev) => appendHomeNoteText(prev, spoken)), []);
  const { dictation, pending: dictationPending, stopRef: stopDictationRef, toggleMic, micButtonRef } = useHomeNoteDictation({
    livePin,
    loadCustomerId: load.customerId,
    pickedId: picked?.id,
    serviceId,
    pinRef,
    editSessionRef,
    onSpoken,
  });
  const read = useCallback(() => {
    setLoad({ status: 'loading', note: null, customerId: null });
    request(route).then((data) => setLoad(loadedFrom(data))).catch((err) => setLoad(failedLoad(err)));
  }, [request, route]);
  useEffect(() => { if (!fed && request && route) read(); }, [fed, request, route, read]);
  const { note: pickedNote, customerId: pickedCustomer = null, answer } = picked || {};
  useEffect(() => { if (answer !== undefined) setLoad({ status: 'ready', note: pickedNote, customerId: pickedCustomer }); }, [answer]);
  // Stop dictation unconditionally when dropping the draft: `livePin` (and `pinRef`) may already have
  // gone null during render when the Visit Brief changes stop or customer mid-recording.
  const dropDraft = useCallback(() => {
    editSessionRef.current = 0;
    stopDictationRef.current();
    setDraft(null);
    setPin(null);
    setState(IDLE);
  }, [stopDictationRef]);
  useEffect(() => { if (movedToOtherCustomer(livePin, pickedCustomer)) dropDraft(); }, [pickedCustomer, livePin, dropDraft]);
  useEffect(() => { if (pin && !livePin) dropDraft(); }, [pin, livePin, stopKey, wrongCustomer, pinMoved, dropDraft]);
  useEffect(() => {
    const prev = prevSourceRef.current;
    prevSourceRef.current = { fed, path, serviceId };
    if (!fed && (prev.fed !== fed || prev.path !== path || prev.serviceId !== serviceId)) dropDraft();
  }, [fed, path, serviceId, dropDraft]);

  async function save() {
    if (state.busy || !livePin || dictationPending) return;
    stopDictationRef.current();
    const currentPin = livePin;
    setState({ ...IDLE, busy: true });
    try {
      const out = await request(saveRouteFor(services, currentPin), { method: 'PUT', body: JSON.stringify({ body: draft, expectedNoteId: currentPin.noteId, expectedRevision: currentPin.revision, expectedCustomerId: currentPin.customerId }) });
      if (pinRef.current !== currentPin) return;
      editSessionRef.current = 0;
      setLoad({ status: 'ready', note: confirmedNote(out), customerId: currentPin.customerId });
      setDraft(null);
      setPin(null);
      setState({ ...IDLE, saved: true });
      onSaved?.();
    } catch (err) {
      if (pinRef.current !== currentPin) return;
      setState(saveFailure(err));
    }
  }
  const startEdit = () => {
    editSessionCounterRef.current += 1;
    editSessionRef.current = editSessionCounterRef.current;
    const nextPin = pinFor(route, stopKey, load, picked && picked.id);
    pinRef.current = nextPin;
    setPin(nextPin);
    setDraft(load.note?.body || '');
    setState(IDLE);
  };
  const startSpeak = (event) => { startEdit(); toggleMic(event); };
  const keepMine = () => { setPin(repinned(livePin, state.conflict.note)); setLoad({ ...load, note: state.conflict.note }); setState(IDLE); };
  const cancelEdit = () => { editSessionRef.current = 0; stopDictationRef.current(); if (state.conflict) setLoad({ ...load, note: state.conflict.note }); setDraft(null); setPin(null); setState(IDLE); };

  if (!request || !route || load.status === 'none') return load.message ? <p style={lineStyle}>{load.message}</p> : null;
  const headingStyle = framed ? { ...labelStyle, margin: '0 0 6px' } : labelStyle;
  return (
    <div data-testid="home-note-section" style={framed ? framedBoxStyle : undefined}>
      <div style={headingStyle}>About this home</div>
      <HomeNoteBody
        load={load}
        shownDraft={shownDraft}
        setDraft={setDraft}
        state={state}
        read={read}
        startEdit={startEdit}
        startSpeak={startSpeak}
        save={save}
        cancelEdit={cancelEdit}
        keepMine={keepMine}
        dictation={dictation}
        onToggleMic={toggleMic}
        micButtonRef={micButtonRef}
        dictationPending={dictationPending}
      />
    </div>
  );
}
