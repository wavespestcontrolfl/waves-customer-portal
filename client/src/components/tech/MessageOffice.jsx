// admin-ui-standard: v1
import { useState } from "react";
import { Mic } from "lucide-react";
import useModalFocus from "../../hooks/useModalFocus";
import { adminFetch } from "../../utils/admin-fetch";
import "./tech-field.css";
import { StaffChatComposer, StaffChatPhotos, staffChatTime, useStaffChatRead, useVisiblePoll } from "../admin/StaffChat";

// Message office (GATE_OFFICE_CHAT, owner 2026-12-22): one floating Office button (owner 2026-12-23), which opens already listening. For now the
// question goes to the owner only, and the answer shows here until the technician taps Done.

const REFRESH_MS = 20 * 1000;
// A question settled some other way (a call, in person) stops showing as sent after this.
const SENT_NOTE_MS = 12 * 60 * 60 * 1000;

// The state behind the button, the sheet and the answer card. `enabled` stays false for any login the server refuses.
// `known` is false until the first read settles, so nobody takes "not asked yet" for "off".
export function useMessageOffice({ active }) {
  const [open, setOpen] = useState(false);
  const { data, failed, load, addSent } = useStaffChatRead(active ? "/tech/office-chat" : null);
  useVisiblePoll(load, REFRESH_MS, active && data?.enabled !== false);
  // The button takes focus before the sheet opens, so closing returns there: Safari does not focus a tapped button.
  const openFrom = (event) => { event.currentTarget.focus({ preventScroll: true }); setOpen(true); };
  const known = !active || Boolean(data) || failed;
  return { enabled: Boolean(active && data?.enabled), known, messages: data?.messages || [], open, setOpen, openFrom, load, addSent };
}

// The newest question, while nothing has answered it yet. An answer to an earlier one can land after it.
function SentNote({ messages }) {
  const last = messages.filter((message) => message.sender === "technician").at(-1);
  if (!last || messages.some((message) => message.replyToId === last.id) || Date.now() - new Date(last.createdAt) >= SENT_NOTE_MS) return null;
  return <p role="status" className="tf-ask-sent">Sent to the office at {staffChatTime(last.createdAt)}: {last.body || "Photo"}</p>;
}

// The answers still waiting for Done, each under the question it is for. Answers in a row to one question name it once.
function openAnswers(messages) {
  const questions = new Map(messages.map((message) => [message.id, message]));
  const answers = messages.filter((message) => message.sender === "owner" && !message.gotItAt);
  return answers.map((answer, i) => ({
    answer, asked: answers[i - 1]?.replyToId === answer.replyToId ? null : questions.get(answer.replyToId),
  }));
}

export function MessageOfficeStatus({ chat }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { messages, load, openFrom } = chat;
  const answers = openAnswers(messages);
  if (!chat.enabled) return null;
  if (!answers.length) return <SentNote messages={messages} />;
  const gotIt = async () => {
    setBusy(true);
    setError("");
    try {
      await Promise.all(answers.map(({ answer }) => adminFetch(`/tech/office-chat/${answer.id}/got-it`, { method: "POST" })));
      await load();
    } catch {
      setError("That did not save. Tap Done again.");
    } finally {
      setBusy(false);
    }
  };
  return <>
    <SentNote messages={messages} />
    <section className="tf-card tf-card-main tf-ask-answer" aria-label="Office answered">
      <h2>Office answered</h2>
      {answers.map(({ answer, asked }) => (
        <div key={answer.id}>
          {asked && <p className="tf-muted">You asked: {asked.body || "Photo"}</p>}
          {answer.body && <p className="tf-ask-words">{answer.body}</p>}
          <StaffChatPhotos photos={answer.photos} />
        </div>
      ))}
      {error && <p role="alert" className="tf-alert tf-error">{error}</p>}
      <div className="tf-actions tf-actions-pair">
        <button type="button" className="tf-button tf-primary" disabled={busy} onClick={gotIt}>Done</button>
        <button type="button" className="tf-button tf-btn-outline" onClick={openFrom}><Mic aria-hidden="true" />Reply</button>
      </div>
    </section>
  </>;
}

export function MessageOfficeButton({ chat }) {
  if (!chat.enabled) return null;
  return (
    <button type="button" className="tf-button tf-primary tf-office-float" onClick={chat.openFrom}><Mic aria-hidden="true" />Office</button>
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
        <div className="tf-drawer-body">
          <StaffChatComposer path="/tech/office-chat" fields={{ stopKey }} autoListen onSending={setSending} onSent={(message) => { chat.addSent(message); close(); chat.load(); }} />
        </div>
      </div>
    </div>
  );
}

// All of it for the pages outside the field shell, where no stop is open. Draws nothing while the gate is off. An answer
// waits on Schedule, a technician's home. Messages has a Send button of its own where this one floats.
export default function MessageOffice({ pathname }) {
  const chat = useMessageOffice({ active: true });
  return (
    <div className="tech-field tf-page">
      {!pathname.startsWith("/admin/communications") && <MessageOfficeButton chat={chat} />}
      {pathname.startsWith("/admin/dispatch") && <MessageOfficeStatus chat={chat} />}
      <MessageOfficeSheet chat={chat} stopKey={null} />
    </div>
  );
}
