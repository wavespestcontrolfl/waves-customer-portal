// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Mic } from "lucide-react";
import useModalFocus from "../../hooks/useModalFocus";
import { adminFetch } from "../../utils/admin-fetch";
import "./tech-field.css";
import { StaffChatComposer, StaffChatPhotos, staffChatTime, useStaffChatRead, useVisiblePoll } from "../admin/StaffChat";

// Message office (GATE_OFFICE_CHAT, owner 2026-12-22): one floating Office button (owner 2026-12-23), which opens already listening. For now the
// question goes to the owner only. A number on the button counts what the office said, and the sheet shows it until the technician taps Done.

const REFRESH_MS = 20 * 1000;
// A question settled some other way (a call, in person) stops showing as sent after this.
const SENT_NOTE_MS = 12 * 60 * 60 * 1000;
// The button says Sent this long after a send.
const SENT_FLASH_MS = 4000;

// The state behind the button and the sheet. `enabled` stays false for any login the server refuses.
// `known` is false until the first read settles, so nobody takes "not asked yet" for "off".
export function useMessageOffice({ active }) {
  const [open, setOpen] = useState(false);
  const [justSent, setJustSent] = useState(false);
  useEffect(() => {
    if (!justSent) return undefined;
    const timer = setTimeout(() => setJustSent(false), SENT_FLASH_MS);
    return () => clearTimeout(timer);
  }, [justSent]);
  // An open sheet keeps reading wherever the page goes, so Done and a reply still land.
  const reading = active || open;
  const { data, failed, load, addSent } = useStaffChatRead(reading ? "/tech/office-chat" : null);
  useVisiblePoll(load, REFRESH_MS, reading && data?.enabled !== false);
  // The button takes focus before the sheet opens, so closing returns there: Safari does not focus a tapped button.
  const openFrom = (event) => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); };
  const known = !active || Boolean(data) || failed;
  const messages = data?.messages || [];
  const waiting = messages.filter((message) => message.sender === "owner" && !message.gotItAt);
  return { enabled: Boolean(active && data?.enabled), known, messages, waiting, open, setOpen, openFrom, load, addSent, justSent, setJustSent };
}

// The newest question, while nothing has answered it yet. An answer to an earlier one can land after it.
function SentNote({ messages }) {
  const last = messages.filter((message) => message.sender === "technician").at(-1);
  if (!last || messages.some((message) => message.replyToId === last.id) || Date.now() - new Date(last.createdAt) >= SENT_NOTE_MS) return null;
  return <p role="status" className="tf-ask-sent">Sent to the office at {staffChatTime(last.createdAt)}: {last.body || "Photo"}</p>;
}

// Got it covers only the answers named here, so one that lands meanwhile still waits.
const markDone = (answers) => Promise.all(answers.map((answer) => adminFetch(`/tech/office-chat/${answer.id}/got-it`, { method: "POST" })));

// What each thing the office said is about: the question an answer is for, or a message the office started (no question).
// Several in a row about the same thing name it once.
function headingFor(waiting, i, messages) {
  const { replyToId } = waiting[i];
  if (i > 0 && waiting[i - 1].replyToId === replyToId) return null;
  if (!replyToId) return "Message from the office";
  const asked = messages.find((message) => message.id === replyToId);
  return asked ? `You asked: ${asked.body || "Photo"}` : null;
}

// What the office said and the technician has not marked Done.
function OfficeAnswers({ chat, sending, onDone }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { messages, waiting, load } = chat;
  if (!waiting.length) return null;
  const done = async () => {
    setBusy(true);
    setError("");
    try {
      await markDone(waiting);
      await load();
      onDone();
    } catch {
      setError("That did not save. Tap Done again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section aria-label="From the office">
      {waiting.map((answer, i) => {
        const heading = headingFor(waiting, i, messages);
        return (
          <div key={answer.id}>
            {heading && <p className="tf-muted">{heading}</p>}
            {answer.body && <p className="tf-ask-words">{answer.body}</p>}
            <StaffChatPhotos photos={answer.photos} />
          </div>
        );
      })}
      {error && <p role="alert" className="tf-alert tf-error">{error}</p>}
      <button type="button" className="tf-button tf-primary" disabled={busy || sending} onClick={done}>Done</button>
    </section>
  );
}

export function MessageOfficeButton({ chat }) {
  if (!chat.enabled) return null;
  const count = chat.justSent ? 0 : chat.waiting.length;
  return <>
    <button type="button" className="tf-button tf-primary tf-office-float" aria-label={count ? `Office, ${count} new` : undefined} onClick={chat.openFrom}>
      {chat.justSent ? <><Check aria-hidden="true" />Sent</> : <><Mic aria-hidden="true" />Office</>}
      {count > 0 && <span className="tf-office-count" aria-hidden="true">{count}</span>}
    </button>
    <span role="status" className="sr-only">{chat.justSent ? "Sent to the office" : ""}</span>
  </>;
}

function SheetBody({ chat, stopKey, sending, onSending }) {
  // With an answer to read first, the mic waits for a tap.
  const [autoListen] = useState(chat.waiting.length === 0);
  // Done closes the sheet only when no reply is under way: closing would lose its words and photos.
  const drafting = useRef(false);
  const onDraft = useCallback((draft) => { drafting.current = draft; }, []);
  const sent = (message) => {
    const answered = chat.waiting;
    chat.addSent(message);
    chat.setJustSent(true);
    chat.setOpen(false);
    // A reply means the answers above it were read. One that does not save keeps its number on the button.
    markDone(answered).catch(() => {}).finally(chat.load);
  };
  return (
    <div className="tf-drawer-body">
      <OfficeAnswers chat={chat} sending={sending} onDone={() => { if (!drafting.current) chat.setOpen(false); }} />
      <SentNote messages={chat.messages} />
      <StaffChatComposer path="/tech/office-chat" fields={{ stopKey }} autoListen={autoListen} onDraft={onDraft} onSending={onSending} onSent={sent} />
    </div>
  );
}

// stopKey: the open stop's key ("visit:<id>" or "row:<id>"). The server attaches it only when it is this technician's.
export function MessageOfficeSheet({ chat, stopKey }) {
  const [sending, setSending] = useState(false);
  const close = () => chat.setOpen(false);
  const dialogRef = useModalFocus(chat.open, () => { if (!sending) close(); });
  if (!chat.open) return null;
  return (
    <div ref={dialogRef} className="tf-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Office">
      <div className="tf-drawer tf-ask-drawer">
        <div className="tf-drawer-head">
          <strong>Office</strong>
          <button type="button" className="tf-button" disabled={sending} onClick={close}>Cancel</button>
        </div>
        <SheetBody chat={chat} stopKey={stopKey} sending={sending} onSending={setSending} />
      </div>
    </div>
  );
}

// All of it for the pages outside the field shell, where no stop is open. Draws nothing while the gate is off. Messages has
// a Send button of its own where this one floats, so nothing is read there either.
export default function MessageOffice({ pathname }) {
  const chat = useMessageOffice({ active: !pathname.startsWith("/admin/communications") });
  return (
    <div className="tech-field tf-page">
      <MessageOfficeButton chat={chat} />
      <MessageOfficeSheet chat={chat} stopKey={null} />
    </div>
  );
}
