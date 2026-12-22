// admin-ui-standard: v1
import { useState } from "react";
import { Mic } from "lucide-react";
import { adminFetch } from "../../utils/admin-fetch";
import { StaffChatComposer, StaffChatPhotos, staffChatTime, useStaffChatRead, useVisiblePoll } from "../admin/StaffChat";

// Message office on Today (GATE_OFFICE_CHAT, owner 2026-12-22): one button, which opens already listening. For now the
// question goes to the owner only, and the answer shows here until the technician taps Got it.

const REFRESH_MS = 20 * 1000;
// A question settled some other way (a call, in person) stops showing as sent after this.
const SENT_NOTE_MS = 12 * 60 * 60 * 1000;

// The state behind the button, the sheet and the answer card. `enabled` stays false for any login the server refuses.
export function useMessageOffice({ active }) {
  const [open, setOpen] = useState(false);
  const { data, load } = useStaffChatRead(active ? "/tech/office-chat" : null);
  useVisiblePoll(load, REFRESH_MS, active && data?.enabled !== false);
  return { enabled: Boolean(active && data?.enabled), messages: data?.messages || [], open, setOpen, load };
}

export function MessageOfficeStatus({ chat }) {
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const { messages, load, setOpen } = chat;
  const answers = messages.filter((message) => message.sender === "owner" && !message.gotItAt);
  const question = messages.filter((message) => message.sender === "technician").at(-1);
  if (!chat.enabled) return null;
  if (!answers.length) {
    const waiting = question && messages.at(-1) === question && Date.now() - new Date(question.createdAt) < SENT_NOTE_MS;
    return waiting
      ? <p role="status" className="tf-ask-sent">Sent to the office at {staffChatTime(question.createdAt)}: {question.body || "Photo"}</p>
      : null;
  }
  const gotIt = async () => {
    setBusy(true);
    setError("");
    try {
      await adminFetch(`/tech/office-chat/${answers.at(-1).id}/got-it`, { method: "POST" });
      await load();
    } catch {
      setError("That did not save. Tap Got it again.");
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="tf-card tf-card-main tf-ask-answer" aria-label="Office answered">
      <h2>Office answered</h2>
      {question?.body && <p className="tf-muted">You asked: {question.body}</p>}
      {answers.map((answer) => (
        <div key={answer.id}>
          {answer.body && <p className="tf-ask-words">{answer.body}</p>}
          <StaffChatPhotos photos={answer.photos} />
        </div>
      ))}
      {error && <p role="alert" className="tf-alert tf-error">{error}</p>}
      <div className="tf-actions tf-actions-pair">
        <button type="button" className="tf-button tf-primary" disabled={busy} onClick={gotIt}>Got it</button>
        <button type="button" className="tf-button tf-btn-outline" onClick={() => setOpen(true)}><Mic aria-hidden="true" />Talk back</button>
      </div>
    </section>
  );
}

export function MessageOfficeButton({ chat }) {
  if (!chat.enabled) return null;
  return (
    <div className="tf-ask-bar">
      <button type="button" className="tf-button tf-primary" onClick={() => chat.setOpen(true)}><Mic aria-hidden="true" />Message office</button>
    </div>
  );
}

// stopKey: the open stop's key ("visit:<id>" or "row:<id>"). The server attaches it only when it is this technician's.
export function MessageOfficeSheet({ chat, stopKey }) {
  if (!chat.open) return null;
  const close = () => chat.setOpen(false);
  return (
    <div className="tf-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Message office">
      <div className="tf-drawer tf-ask-drawer">
        <div className="tf-drawer-head">
          <strong>Office</strong>
          <button type="button" className="tf-button" onClick={close}>Cancel</button>
        </div>
        <div className="tf-drawer-body">
          <StaffChatComposer path="/tech/office-chat" fields={{ stopKey }} autoListen onSent={() => { close(); chat.load(); }} />
        </div>
      </div>
    </div>
  );
}
