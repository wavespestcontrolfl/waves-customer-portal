// "About this home": the one short lasting staff note for a home (server/services/home-note.js). Shown at the top of every
// visit on the tech Visit Brief, and on the admin customer profile for a home with no visit open. Staff only: the
// customer never sees it. `request(path, options)` is the caller's own staff fetch (it throws an Error with .status and the
// refusal body as .details or .body). In the Visit Brief the panel gives `services` + `byService`: the note rides the
// visit-brief answer (first stop member that carried it), so the panel adds no request; the office page gives `path` and the
// section reads it itself. The time a save is checked against is pinned when editing STARTS, so a brief that refreshes
// under an open editor can never make a save overwrite a newer note. It is the Waves AI box (owner 2026-12-22): one bar to
// type or talk in, a plus for photos, and the note under it. New words are added to the note on their own line; Edit puts the
// whole note in the bar.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { formatETDate } from '../../lib/timezone';
import { DEAD_ASSIGNMENT_STATUSES } from './routeStops';
import { useAutoGrowTextarea } from '../../hooks/useAutoGrowTextarea';
import useSendWhenSpoken from '../../hooks/useSendWhenSpoken';
import AskBarTools from '../../components/admin/AskBarTools';
import { WavesFace } from '../../components/WavesIcons';
import DictationButton from '../../components/tech/DictationButton';
import { swipeHold } from '../../components/admin/PageSwipe';
import HomeNotePhotos, { useHomePhotos } from './HomeNotePhotos';
import { HOME_NOTE_MAX as MAX, underNote, visitNotePath } from '../../lib/home-note';

const MAX_BAR_HEIGHT = 320;
const TAKES_WORDS = () => true;
const dictationContextFor = (customerId, serviceId) => ({ ...(customerId && { customerId }), ...(serviceId && { serviceId }) });
const C = {
  bg: 'var(--tfx-bg, #fafaf9)',
  border: 'var(--tfx-border, #d6d3d1)',
  amber: 'var(--tfx-amber, #854d0e)',
  red: 'var(--tfx-red, #a32d2d)',
  text: 'var(--tfx-text, #1c1917)',
  muted: 'var(--tfx-muted, #57534e)',
};
const labelStyle = { fontSize: 14, fontWeight: 500, lineHeight: 1.4, color: C.text, margin: '16px 0 6px' };
const lineStyle = { fontSize: 14, color: C.muted, margin: '3px 0 0' };
const btnStyle = { minHeight: 48, padding: '8px 16px', borderRadius: 10, fontSize: 14, fontWeight: 600, cursor: 'pointer', display: 'inline-flex', alignItems: 'center', gap: 6 };
// The yellow main button on technician cards.
const GOLD_FILL = { border: '1px solid var(--waves-gold-border, #e0bd00)', background: 'var(--waves-gold, #ffd700)', color: 'var(--waves-gold-ink, #04395e)' };
const primaryBtn = { ...btnStyle, ...GOLD_FILL };
const quietBtn = { ...btnStyle, border: 'none', background: 'transparent', color: C.text };

const joinWords = (text, spoken) => (text ? `${text.trimEnd()} ${spoken}` : spoken);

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

function byline(note) {
  const when = note.updatedAt ? formatETDate(note.updatedAt, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
  return `Updated ${when}${note.updatedByFirstName ? ` by ${note.updatedByFirstName}` : ''}`;
}

function BarMessages({ tooLong, saving, saved, error }) {
  const problem = tooLong ? `${tooLong}/${MAX}. Shorten the note to ${MAX} characters to save it.` : error;
  const progress = saving || (saved && 'Saved.');
  return (
    <>
      {problem && <p role={tooLong ? 'status' : 'alert'} className="ask-bar__note" style={{ margin: 0, color: C.red }}>{problem}</p>}
      {progress && <p role="status" className="ask-bar__note" style={{ margin: 0 }}>{progress}</p>}
    </>
  );
}

function NoteBar({ draft, editing, state, edit, photos, mic, children }) {
  const { busy } = state;
  const { over, length } = edit;
  const inputRef = useRef(null);
  const [focused, setFocused] = useState(false);
  useAutoGrowTextarea(inputRef, draft, MAX_BAR_HEIGHT);
  useEffect(() => { if (editing) inputRef.current?.focus(); }, [editing]);
  const onKeyDown = (e) => {
    if (editing || e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    edit.save();
  };
  return (
    <div className={`ask-bar${focused || draft ? ' ask-bar--active' : ''}`} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}>
      <div className="ask-bar__line">
        <WavesFace className="ask-bar__face" />
        <textarea
          ref={inputRef}
          data-own-mic="true"
          className="ask-bar__input"
          rows={1}
          value={draft}
          onChange={(e) => edit.type(e.target.value)}
          onKeyDown={onKeyDown}
          disabled={busy}
          placeholder={photos.list ? 'Add a note or photo' : 'Add a note'}
          aria-label="About this home"
        />
        <AskBarTools shown hasText={editing || Boolean(draft.trim())} busy={busy || over} sendLabel="Save" onSend={edit.save} attaching={photos.busy} addAttachments={photos.list ? photos.add : null}>
          <DictationButton key={mic.key} onAppend={edit.onAppend} onDone={edit.onSpoken} onPendingChange={edit.setMicPending} onActiveChange={edit.setMicOn} title="Tap to talk" size={38} uploadServiceId={mic.serviceId} dictationContext={mic.context} resendWanted={TAKES_WORDS} />
        </AskBarTools>
      </div>
      {editing && (
        <div className="ask-bar__links">
          <button type="button" className="ask-bar__quiet u-focus-ring" onClick={edit.cancel} disabled={busy}>Cancel</button>
        </div>
      )}
      <BarMessages tooLong={over && length} saving={busy ? 'Saving…' : photos.busy && 'Saving photos…'} saved={state.saved} error={state.error || photos.error} />
      {children}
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

function SavedNote({ note, busy, onEdit }) {
  return (
    <div className="ask-bar__panel" style={onEdit ? undefined : { borderTop: 0 }}>
      <div className="ask-bar__title">
        <span>{byline(note)}</span>
        {onEdit && <button type="button" className="ask-bar__quiet u-focus-ring" onClick={onEdit} disabled={busy}>Edit</button>}
      </div>
      <p style={{ fontSize: 16, lineHeight: 1.5, margin: 0, whiteSpace: 'pre-wrap' }}>{note.body}</p>
    </div>
  );
}

// What stands where the bar would be: the note is on its way, it could not be read, or it may only be read.
function NotInBar({ load, onRetry }) {
  if (load.status === 'loading') return <p style={lineStyle}>Loading…</p>;
  if (load.status === 'read') return <div className="ask-bar"><SavedNote note={load.note} /></div>;
  if (load.status !== 'error') return null;
  return (
    <p role="alert" style={{ ...lineStyle, color: C.amber }}>
      Couldn&apos;t load the note. <button type="button" onClick={onRetry} style={{ ...primaryBtn, marginLeft: 8 }}>Retry</button>
    </p>
  );
}

const IDLE = { busy: false, error: '', saved: false, conflict: null };

// A note that may only be read (a technician outside their visit) shows without the bar.
const statusOf = (data) => {
  if (data?.editable !== false) return 'ready';
  return data.note ? 'read' : 'none';
};
const loadedFrom = (data) => ({ status: statusOf(data), note: data?.note || null, customerId: data?.customerId || null, photos: data?.photos });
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
  ? { status: 'ready', note: picked.note, customerId: picked.customerId, photos: picked.answer?.photos }
  : { status: 'loading', note: null, customerId: null });
// What a draft is checked against: the stop, the member row, the customer, and the exact note (id + revision) it started from.
// `editing`: the bar holds the whole note. Otherwise it holds new words, added under the note (`base`) on their own line.
const pinFor = (route, stopKey, load, memberId, editing) => ({
  route, stopKey, memberId, editing, base: load.note?.body || '', noteId: load.note?.id || null, revision: load.note?.revision || 0, customerId: load.customerId,
});
const repinned = (pin, note) => ({ ...pin, base: note?.body || '', noteId: note?.id || null, revision: note?.revision || 0 });
// An answer with no `note` field (an unreadable 2xx) is an unknown outcome: the draft stays.
const confirmedNote = (out) => {
  if (!out || !('note' in out)) throw new Error('Could not confirm the save. Your text is still here; check the note and try again.');
  return out.note || null;
};
const bodyToSave = (pin, draft) => (pin && !pin.editing ? underNote(pin.base, draft) : draft);
const movedToOtherCustomer = (pin, customerId) => Boolean(pin && customerId && pin.customerId && customerId !== pin.customerId);
// An open draft keeps its own route when a refreshed brief carries no note (a failed lookup) or another stop member supplies it.
const noteRoute = (picked, pin, fed, path, serviceId) => {
  if (!fed && path) return path;
  if (picked) return visitNotePath(picked.id);
  if (pin && pin.route) return pin.route;
  return !fed && serviceId ? visitNotePath(serviceId) : null;
};

// The home the bar is for now: an open draft's own, else the one shown. `homeKey` changes when the panel moves to another home.
function homeFor({ pin, picked, load, stopKey, path, serviceId }) {
  const customerId = pin?.customerId || load.customerId;
  const memberId = pin?.memberId || picked?.id;
  return { memberId, visitId: serviceId || memberId || undefined, customerId, homeKey: `${stopKey || path || serviceId}:${customerId}` };
}

// The draft in the bar and the home it is pinned to. `pin` is null once the stop or customer it was typed for is gone.
function usePinnedDraft(services, stopKey, wrongCustomer) {
  const [text, setText] = useState('');
  const [ownPin, setPin] = useState(null);
  const [state, setState] = useState(IDLE);
  // Counts the drafts that ended: the mic is remounted for each, so words still on their way can never land in the next one.
  const [ended, setEnded] = useState(0);
  const pin = livePinOf(ownPin, stopKey, wrongCustomer || pinnedMemberMoved(services, ownPin));
  const pinRef = useRef(null);
  pinRef.current = pin;
  const drop = useCallback(() => {
    setText('');
    setPin(null);
    setState(IDLE);
    setEnded((n) => n + 1);
  }, []);
  useEffect(() => { if (ownPin && !pin) drop(); }, [ownPin, pin, drop]);
  return { text: pin ? text : '', setText, pin, pinRef, setPin, state, setState, ended, drop };
}

// The note itself: carried by the Visit Brief (`picked`), or read from its own route.
function useLoadedNote(request, route, fed, picked) {
  const [load, setLoad] = useState(initialLoad(picked));
  const read = useCallback(() => {
    setLoad({ status: 'loading', note: null, customerId: null });
    request(route).then((data) => setLoad(loadedFrom(data))).catch((err) => setLoad(failedLoad(err)));
  }, [request, route]);
  useEffect(() => { if (!fed && request && route) read(); }, [fed, request, route, read]);
  const answer = picked?.answer;
  useEffect(() => { if (answer !== undefined) setLoad(initialLoad(picked)); }, [answer]);
  return { load, setLoad, read };
}

// What the bar does with the draft: start, add spoken words, save, and settle a conflict with a newer note.
function useNoteEditing({ request, services, route, stopKey, memberId, note: { load, setLoad }, draft, onSaved }) {
  const { text, setText, pin, pinRef, setPin, state, setState, drop } = draft;
  const [micPending, setMicPending] = useState(false);
  const [micOn, setMicOn] = useState(false);
  const body = bodyToSave(pin, text);
  const over = Boolean(pin) && body.length > MAX;
  const nothingToSave = !pin || (!pin.editing && !text.trim());
  const start = (editing) => {
    setPin(pinFor(route, stopKey, load, memberId, editing));
    setState(IDLE);
  };
  const type = (next) => { if (!pin) start(false); setText(next); };
  const showNewer = () => { if (state.conflict) setLoad({ ...load, note: state.conflict.note }); };
  // The home is pinned while the mic runs. New words that came to nothing let the pin go, so the next ones start from the note as it is then.
  useEffect(() => { if (micOn && !pinRef.current) start(false); }, [micOn]);
  const abandoned = Boolean(pin) && !pin.editing && !text && !micOn;
  useEffect(() => { if (abandoned) { showNewer(); setPin(null); setState(IDLE); } }, [abandoned]);
  async function save() {
    if (state.busy || micPending || over || nothingToSave) return;
    setState({ ...IDLE, busy: true });
    try {
      const out = await request(saveRouteFor(services, pin), { method: 'PUT', body: JSON.stringify({ body, expectedNoteId: pin.noteId, expectedRevision: pin.revision, expectedCustomerId: pin.customerId }) });
      if (pinRef.current !== pin) return;
      const note = confirmedNote(out);
      setLoad((prev) => ({ ...prev, status: 'ready', note, customerId: pin.customerId }));
      drop();
      setState({ ...IDLE, saved: true });
      onSaved?.();
    } catch (err) {
      if (pinRef.current === pin) setState(saveFailure(err));
    }
  }
  return {
    over,
    length: body.length,
    type,
    onAppend: (spoken) => { if (!pin) start(false); setText((prev) => joinWords(prev, spoken)); },
    setMicPending,
    setMicOn,
    save,
    onSpoken: useSendWhenSpoken(save, state.busy),
    edit: () => { drop(); start(true); setText(underNote(load.note?.body, text)); },
    keepMine: () => { setPin(repinned(pin, state.conflict.note)); showNewer(); setState(IDLE); },
    cancel: () => { showNewer(); drop(); },
  };
}

export default function HomeNoteSection({ request, path, stopKey, services, byService, onSaved, onDraft, serviceId = null }) {
  const { picked, wrongCustomer } = briefView(services, byService);
  const fed = Boolean(services);
  const draft = usePinnedDraft(services, stopKey, wrongCustomer);
  const { pin, state, drop } = draft;
  const route = noteRoute(picked, pin, fed, path, serviceId);
  const note = useLoadedNote(request, route, fed, picked);
  const { load, setLoad, read } = note;
  const { memberId, visitId, customerId, homeKey } = homeFor({ pin, picked, load, stopKey, path, serviceId });
  const editing = Boolean(pin?.editing);
  const edit = useNoteEditing({ request, services, route, stopKey, memberId, note, draft, onSaved });
  const moved = movedToOtherCustomer(pin, picked?.customerId);
  useEffect(() => { if (moved) drop(); }, [moved, drop]);
  useEffect(() => drop, [fed, path, serviceId, drop]);
  const drafting = Boolean(draft.text);
  useEffect(() => { onDraft?.(drafting); return () => onDraft?.(false); }, [drafting, onDraft]);

  const onPhotos = useCallback((photos) => { setLoad((prev) => ({ ...prev, photos })); onSaved?.(); }, [setLoad, onSaved]);
  const photos = useHomePhotos({ request, route: saveRouteFor(services, { route, memberId, customerId }), customerId, homeKey, onPhotos });
  const micContext = useMemo(() => dictationContextFor(customerId, visitId), [customerId, visitId]);

  if (!request || !route || load.status === 'none') return load.message ? <p style={lineStyle}>{load.message}</p> : null;
  return (
    <div data-testid="home-note-section" {...swipeHold(pin)}>
      <div style={labelStyle}>About this home</div>
      <NotInBar load={load} onRetry={read} />
      {load.status === 'ready' && (
        <NoteBar
          draft={draft.text}
          editing={editing}
          state={state}
          edit={edit}
          photos={{ ...photos, list: load.photos }}
          mic={{ key: `${homeKey}:${draft.ended}`, serviceId: visitId, context: micContext }}
        >
          {load.note && !editing && <SavedNote note={load.note} busy={state.busy} onEdit={edit.edit} />}
          {load.photos && <HomeNotePhotos key={homeKey} photos={load.photos} busy={photos.busy} error={photos.error} onRemove={photos.remove} />}
        </NoteBar>
      )}
      {state.conflict && <Conflict note={state.conflict.note} onKeep={edit.keepMine} onCancel={edit.cancel} />}
    </div>
  );
}
