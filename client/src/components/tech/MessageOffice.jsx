// admin-ui-standard: v1
import { useState } from "react";
import { Mic } from "lucide-react";
import useModalFocus from "../../hooks/useModalFocus";
import { adminFetch } from "../../utils/admin-fetch";
import { StaffChatComposer, StaffChatPhotos, staffChatTime, useStaffChatRead, useVisiblePoll } from "../admin/StaffChat";

// Message office on Scoreboard, Schedule and Today (GATE_OFFICE_CHAT, owner 2026-12-22): one button, which opens already listening. For now the
// question goes to the owner only, and the answer, or a message the office sends first, shows here until the technician taps Got it.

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

// Each answer under the question it is for. Answers in a row to one question name it once.
function withQuestions(answers, messages) {
  const questions = new Map(messages.map((message) => [message.id, message]));
  return answers.map((answer, i) => ({
    answer, asked: answers[i - 1]?.replyToId === answer.replyToId ? null : questions.get(answer.replyToId),
  }));
}

// One card of office words still waiting for Got it. Its Got it covers what this card shows.
function OfficeCard({ title, items, chat }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { load, openFrom } = chat;
  if (!items.length) return null;
  const gotIt = async () => {
    setBusy(true);
    setError("");
    try {
      await Promise.all(items.map(({ answer }) => adminFetch(`/tech/office-chat/${answer.id}/got-it`, { method: "POST" })));
      await load();
    } catch {
      setError("That did not save. Tap Got it again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="tf-card tf-card-main tf-ask-answer" aria-label={title}>
      <h2>{title}</h2>
      {items.map(({ answer, asked }) => (
        <div key={answer.id}>
          {asked && <p className="tf-muted">You asked: {asked.body || "Photo"}</p>}
          {answer.body && <p className="tf-ask-words">{answer.body}</p>}
          <StaffChatPhotos photos={answer.photos} />
        </div>
      ))}
      {error && <p role="alert" className="tf-alert tf-error">{error}</p>}
      <div className="tf-actions tf-actions-pair">
        <button type="button" className="tf-button tf-primary" disabled={busy} onClick={gotIt}>Got it</button>
        <button type="button" className="tf-button tf-btn-outline" onClick={openFrom}><Mic aria-hidden="true" />Talk back</button>
      </div>
    </section>
  );
}

// A message the office started has no question, so it never sits among the answers.
export function MessageOfficeStatus({ chat }) {
  const { messages } = chat;
  if (!chat.enabled) return null;
  const waiting = messages.filter((message) => message.sender === "owner" && !message.gotItAt);
  const started = waiting.filter((message) => !message.replyToId);
  const answers = waiting.filter((message) => message.replyToId);
  return <>
    <OfficeCard title="Message from the office" items={withQuestions(started, messages)} chat={chat} />
    <SentNote messages={messages} />
    <OfficeCard title="Office answered" items={withQuestions(answers, messages)} chat={chat} />
  </>;
}

export function MessageOfficeButton({ chat }) {
  if (!chat.enabled) return null;
  return (
    <div className="tf-ask-bar">
      <button type="button" className="tf-button tf-primary" onClick={chat.openFrom}><Mic aria-hidden="true" />Message office</button>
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
    <div ref={dialogRef} className="tf-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Message office">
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

// All of it for a page outside the field shell, where no stop is open. Draws nothing while the gate is off.
export function MessageOffice() {
  const chat = useMessageOffice({ active: true });
  return <>
    <MessageOfficeButton chat={chat} />
    <MessageOfficeStatus chat={chat} />
    <MessageOfficeSheet chat={chat} stopKey={null} />
  </>;
}
