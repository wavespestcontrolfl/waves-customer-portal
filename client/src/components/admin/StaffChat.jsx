// admin-ui-standard: v1
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pilcrow, Plus } from "lucide-react";
import { ActionFeedback, Button, Textarea } from "../ui";
import { useTechNavigationLock } from "../tech/TechNavigationLock";
import SmsDictationAssist, { SmsTalkComposer, useSmsComposerDictation } from "./SmsDictationAssist";
import { checkServerDictation } from "../../hooks/serverDictation";
import { readToken } from "../../hooks/useServerDictationMode";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import { formatBytes, shrinkServicePhotoFile } from "../../utils/imageCompression";
import { holdReloadWhileSending } from "../../lib/reloadHolds";
import { uuid } from "../../utils/ibSession";
import { etDateString, formatETDateTime } from "../../lib/timezone";

// Message office (GATE_OFFICE_CHAT): the parts both sides share, the technician's sheet on Today and the owner's thread in
// Messages. It looks like the customer text composer, and sends to our own server only: never a text to a customer.

const MAX_PHOTOS = 4;
const BODY_MAX = 2000;
const NOT_SENT = "Not sent. Check your signal and tap Send again.";

// The time today, and the day as well for anything older.
export function staffChatTime(value) {
  const at = new Date(value);
  const day = etDateString(at) === etDateString() ? {} : { month: "short", day: "numeric" };
  return formatETDateTime(at, { ...day, hour: "numeric", minute: "2-digit" });
}

// Runs `load` now, every `ms` (if any) while the page is on screen, and again when it comes back into view.
export function useVisiblePoll(load, ms, active = true) {
  useEffect(() => {
    if (!active) return undefined;
    const run = () => { if (document.visibilityState === "visible") load(); };
    run();
    const timer = ms ? setInterval(run, ms) : null;
    document.addEventListener("visibilitychange", run);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [load, ms, active]);
}

// Every read signs a new link to the same picture. A picture keeps the link it loaded, or each poll would download it
// again; one that did not load tries the next link.
function StaffChatPhoto({ url, name }) {
  const [kept, setKept] = useState(url);
  const [failed, setFailed] = useState(false);
  const src = failed ? url : kept;
  return (
    <a href={url} target="_blank" rel="noopener noreferrer" className="u-focus-ring">
      <img src={src} alt={name} onLoad={() => { setKept(src); setFailed(false); }} onError={() => setFailed(true)} className="max-h-40 max-w-full rounded-md object-cover" />
    </a>
  );
}

export function StaffChatPhotos({ photos }) {
  if (!photos?.length) return null;
  return (
    <div className="mt-2 flex flex-wrap gap-2">
      {photos.map((photo, i) => <StaffChatPhoto key={i} url={photo.url} name={`Photo ${i + 1}`} />)}
    </div>
  );
}

function PhotoTray({ photos, disabled, onRemove }) {
  if (!photos.length) return null;
  return (
    <div className="mt-2">
      <div className="flex flex-wrap gap-2">
        {photos.map((photo, i) => (
          <div key={photo.previewUrl} className="flex items-center gap-1">
            <img src={photo.previewUrl} alt={photo.file.name} className="h-14 w-14 rounded-md object-cover" />
            <Button variant="ghost" size="sm" className="min-h-11" disabled={disabled} aria-label={`Remove ${photo.file.name}`} onClick={() => onRemove(i)}>Remove</Button>
          </div>
        ))}
      </div>
      <p className="mt-1 text-14 text-ink-secondary u-nums">
        {photos.length} attached · {formatBytes(photos.reduce((sum, photo) => sum + photo.file.size, 0))}
      </p>
    </div>
  );
}

// The + button of the text composer: Take photo or Photo library.
function AddPhotoMenu({ disabled, onFiles }) {
  const [open, setOpen] = useState(false);
  const cameraRef = useRef(null);
  const libraryRef = useRef(null);
  const pick = (ref) => { setOpen(false); ref.current?.click(); };
  const picked = (event) => { onFiles([...event.target.files]); event.target.value = ""; };
  const item = "block w-full min-h-11 px-3 py-2.5 border-0 bg-transparent text-left text-16 text-ink-primary hover:bg-[var(--surface-hover)] u-focus-ring";
  // Escape closes this menu first, never the sheet around it with the words in it (useModalFocus leaves an owned Escape alone).
  return (
    <div className="relative" data-modal-escape-owned={open ? "true" : undefined} onKeyDown={(event) => { if (event.key === "Escape") setOpen(false); }}>
      <Button variant="primary" className="ui-icon-action" aria-label="Add attachment" aria-haspopup="menu" disabled={disabled} onClick={() => setOpen((v) => !v)}>
        <Plus size={18} strokeWidth={2.25} aria-hidden />
      </Button>
      {open && !disabled && (
        <div className="absolute bottom-full left-0 z-10 mb-2 w-[180px] overflow-hidden rounded-md border border-[color:var(--border-default)] bg-[var(--surface-primary)] shadow-lg">
          <button type="button" className={item} onClick={() => pick(cameraRef)}>Take photo</button>
          <button type="button" className={item} onClick={() => pick(libraryRef)}>Photo library</button>
        </div>
      )}
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="hidden" onChange={picked} data-testid="staff-chat-camera" />
      <input ref={libraryRef} type="file" accept="image/*" multiple className="hidden" onChange={picked} data-testid="staff-chat-library" />
    </div>
  );
}

function useDraftPhotos(setError) {
  const [photos, setPhotos] = useState([]);
  const [preparing, setPreparing] = useState(false);
  const latest = useRef(photos);
  latest.current = photos;
  useEffect(() => () => latest.current.forEach((photo) => URL.revokeObjectURL(photo.previewUrl)), []);
  const add = async (files) => {
    const room = MAX_PHOTOS - latest.current.length;
    setError(files.length > room ? `A message holds up to ${MAX_PHOTOS} photos.` : "");
    setPreparing(true);
    for (const file of files.slice(0, room)) {
      const small = await shrinkServicePhotoFile(file).catch(() => file);
      setPhotos((prev) => [...prev, { file: small, previewUrl: URL.createObjectURL(small) }]);
    }
    setPreparing(false);
  };
  const drop = (kept) => {
    latest.current.filter((photo) => !kept.includes(photo)).forEach((photo) => URL.revokeObjectURL(photo.previewUrl));
    setPhotos(kept);
  };
  return { photos, preparing, add, remove: (index) => drop(photos.filter((_, i) => i !== index)), clear: () => drop([]) };
}

// Opens the mic once, after the server has said which transcriber this login uses. A mic the technician already used by then
// is left as they left it.
function useAutoListen(autoListen, dictation) {
  const [ready, setReady] = useState(false);
  const started = useRef(false);
  useEffect(() => {
    let alive = autoListen;
    if (alive) checkServerDictation(readToken()).finally(() => { if (alive) setReady(true); });
    return () => { alive = false; };
  }, [autoListen]);
  useEffect(() => {
    if (dictation.listening || dictation.starting) started.current = true;
    if (!ready || started.current || !dictation.supported) return;
    started.current = true;
    dictation.toggle();
  }, [ready, dictation]);
}

function useDraftNotice(onDraft, parts) {
  const drafting = parts.some(Boolean);
  useEffect(() => { onDraft?.(drafting); }, [onDraft, drafting]);
}

// The composer can stay mounted behind another Messages tab: the mic must not go on listening there.
export function useMicOffWhenHidden(active, { listening, starting, toggle, cancel }) {
  useEffect(() => {
    if (active) return;
    if (listening) toggle();
    else if (starting) cancel();
  }, [active, listening, starting, toggle, cancel]);
}

/**
 * path: where the message posts. fields: extra form fields. onSent(message) runs after the server saved it.
 * A failed send keeps the words and photos. Sent again unchanged they keep their clientId, so nothing arrives twice. An edit
 * goes as a new message: the server answers a clientId it already has with its first copy, and the edit would be lost.
 * onSending(true|false): whoever can close the composer keeps it open meanwhile, or a failed send would lose all that.
 * Leaving the page is held the same way.
 * sendLabel: the words on Send, where a plain "Send" could mean two things.
 * onDraft(true|false): whether an answer is under way, typed, spoken or with a photo.
 */
export function StaffChatComposer({ path, fields, onSent, onSending, onDraft, active = true, autoListen, paragraphBreak, sendLabel = "Send" }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef(null);
  const lock = useTechNavigationLock();
  const attempt = useRef({});
  const inFlight = useRef(false);
  const { photos, preparing, add, remove, clear } = useDraftPhotos(setError);
  const dict = useSmsComposerDictation({ selectedCustomerId: null, toNumber: "", msgBody: text, smsComposerRef: inputRef, setMsgBody: setText, disabled: sending });
  useAutoListen(autoListen, dict.dictation);
  useMicOffWhenHidden(active, dict.dictation);
  useDraftNotice(onDraft, [text.trim(), photos.length, dict.dictation.listening, dict.hearing]);

  const post = async () => {
    const form = new FormData();
    const about = JSON.stringify(fields);
    const same = attempt.current.text === text && attempt.current.photos === photos && attempt.current.about === about;
    if (!same) attempt.current = { id: uuid(), text, photos, about };
    form.append("clientId", attempt.current.id);
    form.append("body", text.trim());
    Object.entries(fields || {}).forEach(([key, value]) => { if (value) form.append(key, value); });
    photos.forEach((photo) => form.append("photos", photo.file));
    return (await adminFetch(path, { method: "POST", body: form })).message;
  };
  const showSending = (busy) => { setSending(busy); onSending(busy); lock?.setMessageSending(busy); };
  const send = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    showSending(true);
    setError("");
    try {
      const message = await holdReloadWhileSending("staff-chat", post);
      attempt.current = {};
      dict.markSubmitted(text);
      setText("");
      clear();
      onSent(message);
    } catch (err) {
      // Under 500 our server refused it in plain words; anything else is a lost or failed request.
      setError(!isRateLimitError(err) && err?.status < 500 ? err.message : NOT_SENT);
    } finally {
      inFlight.current = false;
      showSending(false);
    }
  };

  return (
    <div>
      <SmsTalkComposer dict={dict} hasDraft={Boolean(text.trim())} dictationSupported={dict.dictation.supported} disabled={sending || dict.busy} onToggle={dict.dictation.toggle}>
        <Textarea
          id="sms-composer-message"
          ref={inputRef}
          data-own-mic="true"
          placeholder="Type your message…"
          rows={3}
          maxLength={BODY_MAX}
          value={text}
          readOnly={sending}
          onChange={(e) => { setText(e.target.value); dict.clearTransient(); }}
          className="ui-talk-composer__input w-full text-16 text-ink-primary"
        />
      </SmsTalkComposer>
      <SmsDictationAssist dict={dict} busyFlags={sending} />
      <PhotoTray photos={photos} disabled={sending} onRemove={remove} />
      {error && <ActionFeedback error className="mt-2">{error}</ActionFeedback>}
      <div className="mt-2 flex items-center gap-2">
        {paragraphBreak && (
          <Button variant="primary" className="ui-icon-action" aria-label="Insert paragraph break" disabled={dict.breakDisabled || sending} onClick={dict.insertParagraphBreak}>
            <Pilcrow size={16} strokeWidth={2.2} aria-hidden />
          </Button>
        )}
        <AddPhotoMenu disabled={sending || preparing || photos.length >= MAX_PHOTOS} onFiles={add} />
        <Button variant="primary" className="min-h-11 flex-1" disabled={sending || preparing || dict.hearing || (!text.trim() && !photos.length)} onClick={send}>
          {sending ? "Sending…" : preparing ? "Adding photos…" : sendLabel}
        </Button>
      </div>
    </div>
  );
}

// The messages of a read, and the ones sent from here that it does not have yet.
function withSent(data, sent) {
  if (!data?.messages) return data;
  const known = new Set(data.messages.map((message) => message.id));
  const missing = sent.filter((message) => !known.has(message.id));
  if (!missing.length) return data;
  return { ...data, messages: [...data.messages, ...missing].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt)) };
}

// A GET that keeps the last good answer when a refresh fails. Reads overlap on a slow connection, so any answer newer than
// the one on screen is shown: waiting for the last one asked shows nothing while every read outlasts the poll.
// addSent shows a message the server has saved at once, whether or not the next read gets through.
export function useStaffChatRead(path) {
  const [data, setData] = useState(null);
  const [failed, setFailed] = useState(false);
  const [sent, setSent] = useState([]);
  const asked = useRef(0);
  const shown = useRef(0);
  // An answer for the path before this one is dropped.
  useEffect(() => () => { shown.current = asked.current; setSent([]); }, [path]);
  const load = useCallback(async () => {
    if (!path) return;
    asked.current += 1;
    const request = asked.current;
    try {
      const next = await adminFetch(path);
      if (request > shown.current) { shown.current = request; setData(next); setFailed(false); }
    } catch {
      if (request > shown.current) setFailed(true);
    }
  }, [path]);
  const addSent = useCallback((message) => setSent((prev) => [...prev, message]), []);
  const merged = useMemo(() => withSent(data, sent), [data, sent]);
  return { data: merged, failed, load, addSent };
}
