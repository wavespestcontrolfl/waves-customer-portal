// admin-ui-standard: v1
import { useCallback, useEffect, useState } from "react";
import {
  EMPTY_COMPOSE,
  holdEmail,
  loadEmailDrafts,
  sendHeldEmail,
  setEmailSending,
  subscribeEmailDrafts,
  undoHeldEmail,
  updateEmailDrafts,
  updateEmailSendAttempt,
} from "../../../lib/emailDrafts";
import { getAdminAuthToken, isStillSignedInWith } from "../../../lib/adminAuth";
import { composePayload, composeReady, copiesPrint, filledCopies, forwardDraft, restoredCopies, sameCopies, withReply } from "./copies";
import { adminFetch } from "./emailApi";
import emailFiles, { dropUploads, uploadsIn } from "./fileUploads";
import { replyAddress } from "./replyAddress";
import { formatSendAt } from "./scheduleSend";

const SEND_ERRORS = {
  reply: "Failed to send reply: ",
  compose: "Failed to send: ",
};

const UNCONFIRMED_SEND = {
  reply: "Reply send was not confirmed. Your draft is still here.",
  compose: "Email send was not confirmed. Your draft is still here.",
};

// A later action in a different conversation cannot clear this reply's result.
function feedbackFor(messageId, message, error = false) {
  return (current) => {
    const notice = message ? { messageId, message, error } : null;
    if (!messageId) return { ...current, compose: notice };
    const replies = { ...current.replies };
    if (notice) replies[messageId] = notice;
    else delete replies[messageId];
    return { ...current, replies };
  };
}

function rejectedEmail(replyId, reason, fallback, prefix = "") {
  return feedbackFor(replyId, prefix + (reason || fallback), true);
}

function replySubject(subject) {
  const raw = String(subject || "").trim();
  return /^re:/i.test(raw) ? raw : `Re: ${raw}`;
}

// What a reply sends, now or later. The server adds the source Message-ID
// (In-Reply-To / References) from the replyEmailId row.
const replyPayload = (email, copies, text) => ({
  to: replyAddress(email), ...copies, subject: replySubject(email.subject), body: text,
  threadId: email.gmail_thread_id, replyEmailId: email.id,
});

// The composer and reply boxes are plain textareas, but the server sends the
// body as text/html. Escape the four HTML-significant characters before
// turning newlines into <br>, so "price <100 and >50" arrives intact and
// pasted markup is shown, not rendered.
export function encodeEmailBody(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\n/g, "<br>");
}

const uncertainKey = (userId) => `waves_email_schedule_uncertain:${userId}`;
// Whether a refusal came from the schedule route after it looked the key up
// (it says keyChecked). Any other refusal (sign-in, rate limit, a
// proxy) never reached that lookup: the key stays, so a retry finds the first
// row instead of queuing a second email.
function keyLookedUp(result) {
  return result.keyChecked === true;
}

// What the server's settled answer for an unconfirmed schedule request means
// for the draft: `next` is the guard that stays (null: none), `withdraw`
// removes the draft because the server holds that email.
const KEY_SETTLED = { request: "key_settled", clientKey: null };
function reconcileOutcome(row) {
  if (!row) return { next: null, message: "That request never queued an email. You can send or schedule this draft." };
  if (row.status === "sent") return { next: null, withdraw: true, message: "That email already went out. It is in the Gmail Sent folder." };
  if (["scheduled", "sending"].includes(row.status)) {
    return { next: null, withdraw: true, message: `That email is scheduled after all (${formatSendAt(row.sendAt)}). Find it under Scheduled.` };
  }
  if (row.status === "failed") return { next: null, message: "Gmail refused that email. Your draft is still here." };
  // outcome_unknown, or cancelled (its text may be a draft in another tab):
  // the operator's own check decides, so the guard stays without a key. One
  // Gmail may have sent carries its row, for the Sent check's answer.
  const mayHaveSent = row.status === "outcome_unknown" || row.mayHaveSent === true;
  return { next: mayHaveSent ? { ...MAY_HAVE_SENT, rowId: row.id, textPrint: emailPrint(row) } : KEY_SETTLED, message: row.status === "cancelled"
    ? "That email was cancelled and may be open as a draft in another tab. Look there, then tap I checked."
    : "That email may have gone out. Look in the Gmail Sent folder, then tap I checked." };
}

// Records the office's Sent-check answer on the email (the alert stays open
// until it is). A draft its own tab took back says so (takenBack): its row is
// already cancelled. One from a reconciled request does not, and the server
// refuses it if another tab took the email back meanwhile. Resolves "sent",
// "not_sent", "elsewhere" or "failed"; a 409 because another tab already
// recorded It is in Sent counts as "sent".
async function postSentCheck(entry, inSent) {
  let response;
  try {
    response = await adminFetch(`/api/admin/email/scheduled/${encodeURIComponent(entry.rowId)}/sent-check`, {
      method: "POST", body: JSON.stringify({ inSent, ...(entry.own ? { takenBack: true } : {}) }),
    });
  } catch { return "failed"; }
  if (response.ok) return inSent ? "sent" : "not_sent";
  if (response.status !== 409) return "failed";
  const conflict = await response.json().catch(() => null);
  return conflict?.status === "sent" ? "sent" : "elsewhere";
}

// The guard a restored email that Gmail may have sent carries: no request
// fingerprint matches it, so scheduling it again also waits for the check.
const MAY_HAVE_SENT = { request: "may_have_sent", clientKey: null };

// A retried key can return a row the sender already settled: nothing is
// queued, so the draft stays and the outcome shows.
const SETTLED_MESSAGES = {
  failed: "Gmail refused this email. Your draft is still here.",
  outcome_unknown: "This email may have gone out. Look in the Gmail Sent folder before you send it again.",
  // Never queued again by itself: its text may already be back in a draft
  // in another tab, and a second copy could go out.
  cancelled: "This email was cancelled after an earlier request, and its text may be open as a draft in another tab. Look there, under Scheduled and in the Gmail Sent folder, then tap I checked to use this draft.",
};

// The answer to a schedule request that queued (or had already sent) the
// email. `cleared` is false when edits made while the request ran are still
// in the draft: those were not scheduled.
function queuedMessage(status, sendAt, cleared) {
  // The first request's email already went out: say so, never "Scheduled".
  const done = status === "sent"
    ? "This email already went out. It is in the Gmail Sent folder."
    : `Scheduled for ${formatSendAt(sendAt)}. Find it under Scheduled.`;
  return cleared ? done : `${done} Your newer edits were not scheduled and are still in the draft.`;
}

// The sent reply as the conversation shows it until the mail sync brings Gmail's own copy.
function sentReplyRow(email, messageId, text, copies, files) {
  return {
    id: `sent:${messageId}`,
    gmail_id: messageId,
    gmail_thread_id: email.gmail_thread_id,
    from_name: "You",
    to_address: replyAddress(email),
    cc_address: copies.cc,
    bcc_address: copies.bcc,
    attachments: files.map((file) => ({ id: file.id, filename: file.name, size_bytes: file.size })),
    body_text: text,
    received_at: new Date().toISOString(),
  };
}

// The fingerprint a may-have-sent guard keeps of its email: recipient,
// subject and text for a new email, the text alone for a reply (its
// recipient and subject come from the conversation), and any Cc, Bcc and
// forwarded email.
function emailPrint(email, reply = Boolean(email.replyEmailId)) {
  const subject = String(email.subject || "").trim();
  return fingerprint(JSON.stringify([...(reply ? [email.draftText || ""] : [String(email.to || "").trim(), subject === "(no subject)" ? "" : subject, email.draftText || ""]), ...copiesPrint(email)]));
}

// FNV-1a, enough to tell "the same email at the same time" from another one.
function fingerprint(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return `${text.length}:${hash.toString(16)}`;
}
function readUncertainSchedules(userId) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(uncertainKey(userId)) || "{}");
    return saved && typeof saved === "object" ? saved : {};
  } catch {
    return {};
  }
}

// Sending, scheduling or requesting a new suggestion supersedes any
// older suggestion for the same reply, including across editor remounts.
function nextReplyRevision(session, id) {
  const revision = (session.replyRevisions[id] || 0) + 1;
  session.replyRevisions[id] = revision;
  return revision;
}

const slotOf = (replyId) => (replyId ? `reply:${replyId}` : "compose");
// From the tap on Send until Gmail answers, the draft must not change or be sent again.
const beingSent = (session, slot) => Boolean(session.sending[slot]) || session.held?.slot === slot;

function draftSnapshot(draftSession) {
  return {
    drafts: draftSession.drafts,
    saved: draftSession.saved,
    held: draftSession.held,
    attempts: { ...draftSession.attempts },
    sendFeedback: draftSession.sendFeedback || {},
  };
}

// Whether a draft holds something that another email must not replace. A file still uploading
// counts: it would land on whichever email is there when it finishes.
const composeStarted = (session) => Object.values(session.drafts.compose).some(Boolean) || uploadsIn(session, "compose").length > 0;
const replyStarted = (session, id) => Boolean((session.drafts.replies[id] || "").trim() || session.drafts.copies[id]?.files || uploadsIn(session, `reply:${id}`).length);
// A file picked after an email was submitted is a newer edit, even while it uploads: the
// draft stays, or the file would land on whatever is written there next.
const newerFile = (session, replyId) => uploadsIn(session, replyId ? `reply:${replyId}` : "compose").some((entry) => !entry.error);

// Send with its wait for Undo. A send outlives the screen it started on.
function emailSender(draftSession, setSendFeedback) {
  // Resolves true once Gmail has accepted the email.
  const sendEmail = async (kind, payload, snapshot, replyId, onSuccess) => {
    const key = slotOf(replyId);
    if (!setEmailSending(draftSession, key, true)) return;
    setSendFeedback(feedbackFor(replyId));
    const attempt = { id: crypto.randomUUID(), status: "running", startedAt: new Date().toISOString(), snapshot, copies: filledCopies(payload), replyId };
    if (!updateEmailSendAttempt(draftSession, key, attempt)) {
      setEmailSending(draftSession, key, false);
      setSendFeedback(feedbackFor(replyId, "Send was not started because its recovery record could not be saved.", true));
      return;
    }
    let accepted = false;
    try {
      const body = JSON.stringify({ ...payload, body: encodeEmailBody(payload.body), idempotencyKey: attempt.id });
      const response = await adminFetch("/api/admin/email/send", {
        method: "POST",
        headers: { "X-Idempotency-Key": attempt.id },
        body,
        // Finishes even if the page closes. Browsers refuse it above 64 KB.
        keepalive: body.length < 20000,
      });
      // Router-level authentication/authorization answers before the send
      // handler runs: the email definitively never reached Gmail, so release
      // the guard instead of locking the composer behind reconciliation.
      if (response.status === 401 || response.status === 403) {
        updateEmailSendAttempt(draftSession, key, null, attempt.id);
        setSendFeedback(feedbackFor(replyId, SEND_ERRORS[kind] + "Your session is not authorized to send email. Sign in again and retry.", true));
        return;
      }
      const result = await response.json();
      if (result.status === "failed") {
        updateEmailSendAttempt(draftSession, key, null, attempt.id);
        setSendFeedback(rejectedEmail(replyId, result.error, "The email was not accepted.", SEND_ERRORS[kind]));
        return;
      }
      if (!response.ok || !result.success || !result.messageId) throw new Error("Email outcome unknown");
      accepted = true;
      updateEmailSendAttempt(draftSession, key, { ...attempt, status: "provider_accepted", messageId: result.messageId }, attempt.id);
      // onSuccess reports whether the submitted snapshot was still the draft;
      // edits made while the send was pending stay behind, unsent, and the
      // banner must say so instead of labelling that newer text as sent.
      const submittedCurrent = await onSuccess(result.messageId);
      const sent = kind === "reply" ? "Reply sent." : "Email sent.";
      setSendFeedback(feedbackFor(replyId, submittedCurrent ? sent : `${sent} Your newer edits are still here.`));
      if (draftSession.saved) updateEmailSendAttempt(draftSession, key, null, attempt.id);
    } catch {
      if (accepted) {
        setSendFeedback(feedbackFor(replyId, "Gmail accepted the email. The inbox could not refresh; do not resend it.", true));
      } else {
        updateEmailSendAttempt(draftSession, key, { ...attempt, status: "outcome_unknown" }, attempt.id);
        setSendFeedback(feedbackFor(replyId, UNCONFIRMED_SEND[kind], true));
      }
    } finally {
      setEmailSending(draftSession, key, false);
    }
    return accepted;
  };

  // Send waits for Undo first; sendEmail then sends what was in the draft at the tap.
  const holdSend = (...args) => {
    const slot = slotOf(args[3]);
    if (draftSession.attempts[slot] || beingSent(draftSession, slot)) return;
    setSendFeedback(feedbackFor(args[3]));
    const login = getAdminAuthToken();
    holdEmail(draftSession, slot, () => {
      // Another window can change who is signed in during the wait.
      if (isStillSignedInWith(login)) return sendEmail(...args);
      setSendFeedback(feedbackFor(args[3], "Not sent, because the sign-in changed. Your draft is still here.", true));
      return false;
    });
  };
  const undoSend = () => {
    const held = undoHeldEmail(draftSession);
    if (held) setSendFeedback(feedbackFor(held.slot.split(":")[1], "Not sent. Your draft is still here."));
  };
  return { holdSend, undoSend };
}

export default function useEmailEditor(userId) {
  const [draftSession] = useState(() => loadEmailDrafts(userId));
  const [editor, setEditor] = useState(() => draftSnapshot(draftSession));
  useEffect(
    () => subscribeEmailDrafts(draftSession, () => setEditor(draftSnapshot(draftSession))),
    [draftSession],
  );
  // Leaving this screen takes Undo with it, so the email goes now.
  useEffect(() => () => sendHeldEmail(draftSession), [draftSession]);
  const { drafts, saved, attempts, sendFeedback } = editor;
  const composeForm = drafts.compose;
  const [showCompose, setComposeOpen] = useState(false);
  const [drafting, setDrafting] = useState(null);
  const [draftResult, setDraftResult] = useState(null);
  // Pending requests outlive this editor. Publish their result to the current
  // editor for this staff member without persisting error text to storage.
  const setSendFeedback = useCallback((update) => {
    draftSession.sendFeedback = update(draftSession.sendFeedback || {});
    draftSession.listeners.forEach((notify) => notify());
  }, [draftSession]);
  // Schedule state lives on the shared draft session, not in this hook, so
  // leaving Communications and coming back keeps it. `uncertain` holds, per
  // draft slot, the key of a schedule request with no definite answer yet
  // (saved before the request, so in flight counts too): the same email at
  // the same time reuses it, and plain Send waits until the operator checked
  // the Scheduled list. It is in this tab's sessionStorage, so a reload keeps it.
  if (!draftSession.schedule) draftSession.schedule = { scheduling: null, uncertain: readUncertainSchedules(userId) };
  const shared = draftSession.schedule;
  const notifyDrafts = () => draftSession.listeners.forEach((notify) => notify());
  const { scheduling } = shared;
  const setScheduling = (kind) => { shared.scheduling = kind; notifyDrafts(); };
  const uncertainSchedule = { current: shared.uncertain };
  // Returns false when the tab could not save it. A key that cannot survive
  // a reload cannot stop a second row, so the caller must not send.
  const rememberUncertain = (slot, entry) => {
    const before = uncertainSchedule.current[slot];
    if (entry) uncertainSchedule.current[slot] = entry;
    else delete uncertainSchedule.current[slot];
    let saved = true;
    try {
      sessionStorage.setItem(uncertainKey(userId), JSON.stringify(uncertainSchedule.current));
    } catch {
      if (entry) uncertainSchedule.current[slot] = before;
      saved = false;
    }
    notifyDrafts();
    return saved;
  };
  // A schedule request for this draft slot has no definite answer: plain Send
  // could deliver a copy now while the queued one still sends later.
  const scheduleUnconfirmed = (replyId = null) => Boolean(uncertainSchedule.current[slotOf(replyId)]);
  // Why plain Send waits ("may_have_sent", ...), and whether the guard names
  // a row the Sent check can answer for.
  const guardKind = (replyId = null) => uncertainSchedule.current[slotOf(replyId)]?.request;
  const guardHasRow = (replyId = null) => uncertainSchedule.current[slotOf(replyId)]?.request === MAY_HAVE_SENT.request;
  // The operator looked under Scheduled and in Gmail Sent: the email is in
  // neither. A schedule request with a key is first settled on the server
  // (its row, or a void row that stops a late copy), and the guard follows
  // what that answer says; only a guard with no key is the operator's call.
  const confirmScheduleChecked = async (replyId = null) => {
    const slot = slotOf(replyId);
    const entry = uncertainSchedule.current[slot];
    if (scheduling || !entry) return;
    // A guard with no key is the operator's call.
    if (!entry.clientKey) {
      rememberUncertain(slot, null);
      setSendFeedback(feedbackFor(replyId));
      return;
    }
    const say = (message, error = false) => setSendFeedback(feedbackFor(replyId, message, error));
    let row;
    try {
      const response = await adminFetch("/api/admin/email/schedule/reconcile", { method: "POST", body: JSON.stringify({ clientKey: entry.clientKey }) });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.success) throw new Error("reconcile");
      row = data.scheduled;
    } catch {
      say("Could not check that request. Try again in a moment.", true);
      return;
    }
    // The answer is for this key only: if the slot's guard changed while it
    // ran (a second tap, a new request), it says nothing about the new one.
    if (uncertainSchedule.current[slot]?.clientKey !== entry.clientKey) return;
    const outcome = reconcileOutcome(row);
    rememberUncertain(slot, outcome.next);
    const kept = outcome.withdraw && !withdrawIfQueued(replyId, row);
    say(kept ? `${outcome.message} Your newer edits were not scheduled and are still in the draft.` : outcome.message, Boolean(outcome.next));
  };
  // The office's answer after checking Gmail Sent for an email that may have
  // gone out. The server records it on the row first (sent, or never sent:
  // its recovery copy is used up); only then does the guard clear. Found in
  // Sent, the draft goes too, so it cannot be sent a second time.
  const resolveSentCheck = async (replyId, answer) => {
    const slot = slotOf(replyId);
    const entry = uncertainSchedule.current[slot];
    if (scheduling || entry?.request !== MAY_HAVE_SENT.request) return;
    const say = (message, error = false) => setSendFeedback(feedbackFor(replyId, message, error));
    const result = await postSentCheck(entry, answer);
    if (uncertainSchedule.current[slot]?.rowId !== entry.rowId) return;
    // Settled elsewhere (taken back in another tab): that tab may hold the
    // same text, so the guard stays, now as the operator's own check of it.
    if (result === "elsewhere") {
      rememberUncertain(slot, KEY_SETTLED);
      say("This email was already taken back elsewhere, maybe as a draft in another tab. Look there, then tap I checked.", true);
      return;
    }
    if (result === "failed") { say("Could not record the check. Try again in a moment.", true); return; }
    rememberUncertain(slot, null);
    if (result === "not_sent") return say();
    // Removed only while it is still that email's text (compared by a
    // fingerprint: storage never holds the email); newer edits stay.
    const current = replyId
      ? { draftText: draftSession.drafts.replies[replyId] || "", ...draftSession.drafts.copies[replyId] }
      : { to: draftSession.drafts.compose.to, subject: draftSession.drafts.compose.subject, draftText: draftSession.drafts.compose.body, ...filledCopies(draftSession.drafts.compose), forward: draftSession.drafts.compose.forward };
    if (newerFile(draftSession, replyId) || emailPrint(current, Boolean(replyId)) !== entry.textPrint) { say("Marked as sent. Your newer edits stay in the draft."); return; }
    if (replyId) setReplyDraft(replyId, "", null);
    else { setComposeForm(() => EMPTY_COMPOSE); setShowCompose(false); }
    say("Marked as sent. The draft was removed so it is not sent twice.");
  };

  // Removes a draft whose email the server already holds (queued or sent),
  // but only while it is still that email's text: newer edits stay. Returns
  // whether it removed the draft.
  const withdrawIfQueued = (replyId, row) => {
    if (replyId) {
      if (newerFile(draftSession, replyId) || !sameCopies(draftSession.drafts.copies[replyId], row) || (draftSession.drafts.replies[replyId] || "") !== row.draftText) return false;
      setReplyDraft(replyId, "", null);
      return true;
    }
    const current = draftSession.drafts.compose;
    const subject = current.subject.trim() || "(no subject)";
    if (newerFile(draftSession) || !sameCopies(current, row) || current.body !== row.draftText || current.to.trim() !== row.to || subject !== row.subject) return false;
    setComposeForm(() => EMPTY_COMPOSE);
    setShowCompose(false);
    return true;
  };
  const setShowCompose = (visible) => {
    if (visible) setSendFeedback((current) => ({ ...current, compose: null }));
    setComposeOpen(visible);
  };
  const clearDraftResult = useCallback(() => setDraftResult(null), []);
  const changeDrafts = (update) => updateEmailDrafts(draftSession, update);
  const setReplyDraft = (id, text, copies) => {
    // A new or discarded draft in this conversation must not sit under an
    // older "Reply sent." banner that reads as if the new text went out.
    setSendFeedback(feedbackFor(id));
    if (copies === null) dropUploads(draftSession, slotOf(id));
    // The store's answer: { saved } for this write, or null if it was refused.
    // An emptied reply keeps its Cc, Bcc and files; discarding passes null.
    return changeDrafts((current) => withReply(current, id, text, copies === undefined ? current.copies[id] : copies));
  };
  const setReplyCopies = (id, lines) => setReplyDraft(id, draftSession.drafts.replies[id] || "", { ...lines, files: draftSession.drafts.copies[id]?.files });
  const setComposeForm = (update) => {
    setSendFeedback((current) => ({ ...current, compose: null }));
    const written = changeDrafts((current) => ({ ...current, compose: update(current.compose) }));
    if (draftSession.drafts.compose === EMPTY_COMPOSE) dropUploads(draftSession, "compose");
    return written;
  };
  const setComposeCopies = (copies) => setComposeForm(({ cc, bcc, ...rest }) => ({ ...rest, ...copies }));
  // Never over a new email in progress: that one opens instead, and says why.
  const openForward = (message) => {
    const blocked = composeStarted(draftSession);
    if (!blocked) setComposeForm(() => forwardDraft(message));
    setShowCompose(true);
    if (blocked) setSendFeedback(feedbackFor(null, "This email is still in progress. Send or discard it, then tap Forward again.", true));
  };
  const hasComposeDraft = composeStarted(draftSession);
  const hasDrafts = hasComposeDraft || Object.values(drafts.replies).some(Boolean);
  const storageError = !saved;
  const recoveryNotice = storageError
    ? "Draft recovery is unavailable. Your text stays while navigating here; copy it before reloading or closing this tab."
    : "Drafts are saved in this browser tab until you send, discard, or sign out.";

  const { holdSend, undoSend } = emailSender(draftSession, setSendFeedback);
  const replyBusy = (id) => beingSent(draftSession, slotOf(id)) || shared.scheduling === "reply";
  const handleReply = (email, onSent) => {
    const text = drafts.replies[email?.id] || "";
    if (!email || !text.trim() || replyBusy(email.id) || scheduleUnconfirmed(email.id)) return;
    const revision = nextReplyRevision(draftSession, email.id);
    const copies = filledCopies(drafts.copies[email.id]);
    holdSend(
      "reply",
      replyPayload(email, copies, text),
      text,
      email.id,
      async (messageId) => {
        const submittedCurrent = (draftSession.replyRevisions[email.id] || 0) === revision && !newerFile(draftSession, email.id);
        if (submittedCurrent) setReplyDraft(email.id, "", null);
        const clearedRevision = draftSession.replyRevisions[email.id] || 0;
        await onSent(email, sentReplyRow(email, messageId, text, copies, drafts.copies[email.id]?.files || []));
        // The thread refresh can be slow; a reply typed during it is newer too.
        return submittedCurrent && (draftSession.replyRevisions[email.id] || 0) === clearedRevision;
      },
    );
  };

  const handleComposeSend = (onSent) => {
    if (!composeReady(composeForm) || scheduleUnconfirmed()) return;
    holdSend(
      "compose",
      { ...composePayload(composeForm), subject: composeForm.subject.trim() || "(no subject)" },
      composeForm,
      null,
      async () => {
        // Only clear the submitted snapshot; edits can outlive this component.
        const submittedCurrent = draftSession.drafts.compose === composeForm && !newerFile(draftSession);
        if (submittedCurrent) {
          setComposeForm(() => EMPTY_COMPOSE);
          setShowCompose(false);
        }
        const cleared = draftSession.drafts.compose;
        await onSent();
        return submittedCurrent && draftSession.drafts.compose === cleared;
      },
    );
  };

  // Schedule send. The server queues the email; the
  // draft clears only if it still holds the text that was queued. A request
  // whose answer was lost keeps its clientKey (uncertainSchedule), and the
  // Scheduled list reloads after every attempt.
  const scheduleEmail = async (kind, payload, replyId, sendAt, clearQueued, onScheduled) => {
    if (scheduling || beingSent(draftSession, slotOf(replyId))) return;
    const slot = slotOf(replyId);
    // Only a fingerprint is kept (sessionStorage must never hold the email).
    const request = fingerprint(JSON.stringify({ ...payload, sendAt }));
    const prior = uncertainSchedule.current[slot];
    // While an earlier request has no definite answer, only the same email at
    // the same time may go (it reuses that key). A changed one would get a new
    // key and could queue a second copy beside the first.
    if (prior && prior.request !== request) {
      setSendFeedback(feedbackFor(replyId, "An earlier schedule request for this email was not confirmed. Look under Scheduled and in the Gmail Sent folder, then tap I checked before you change it.", true));
      return;
    }
    setScheduling(kind);
    setSendFeedback(feedbackFor(replyId));
    const submit = async (clientKey) => {
      // Saved before the request: a reload while it is in flight still finds
      // the key. Cleared only on a definite answer.
      if (!rememberUncertain(slot, { request, clientKey })) throw Object.assign(new Error("Key not saved"), { notStarted: true });
      const response = await adminFetch("/api/admin/email/schedule", {
        method: "POST",
        body: JSON.stringify({ ...payload, body: encodeEmailBody(payload.body), draftText: payload.body, sendAt, clientKey }),
      });
      const result = await response.json().catch(() => null);
      // A 2xx or 5xx without a readable answer may hide a committed insert.
      if (!result || (response.ok && !result.success)) throw new Error("Schedule outcome unknown");
      return { response, result };
    };
    try {
      const { response, result } = await submit(prior?.clientKey || crypto.randomUUID());
      if (!response.ok) {
        if (keyLookedUp(result)) rememberUncertain(slot, null);
        setSendFeedback(rejectedEmail(replyId, result.error, "The email was not scheduled. Your draft is still here."));
        return;
      }
      const status = result.scheduled?.status;
      // A row Gmail may have sent (outcome_unknown) or one cancelled since
      // (its text may be a draft in another tab) keeps the key, so plain
      // Send waits for the operator's check; every other answer is definite.
      if (!["outcome_unknown", "cancelled"].includes(status) && !result.scheduled?.mayHaveSent) rememberUncertain(slot, null);
      const settled = SETTLED_MESSAGES[status];
      if (settled) {
        setSendFeedback(feedbackFor(replyId, settled, true));
        return;
      }
      const message = queuedMessage(status, sendAt, clearQueued());
      setSendFeedback(feedbackFor(replyId, message));
    } catch (err) {
      if (err?.notStarted) {
        setSendFeedback(feedbackFor(replyId, "Scheduling did not start: this browser could not save its safety key. Your draft is still here.", true));
        return;
      }
      setSendFeedback(feedbackFor(replyId, "Scheduling was not confirmed. Look under Scheduled before you schedule or send it again.", true));
    } finally {
      setScheduling(null);
      await onScheduled?.();
    }
  };

  const handleComposeSchedule = (sendAt, onScheduled) => {
    if (!composeReady(composeForm)) return undefined;
    const payload = composePayload(composeForm);
    return scheduleEmail("compose", payload, null, sendAt, () => {
      // Compared by value: an edit changed back to the queued text is still
      // the queued email and must not stay behind as a sendable copy.
      const current = draftSession.drafts.compose;
      if (newerFile(draftSession) || !sameCopies(current, payload) || current.to.trim() !== payload.to || current.subject.trim() !== payload.subject || current.body !== payload.body) return false;
      setComposeForm(() => EMPTY_COMPOSE);
      setShowCompose(false);
      return true;
    }, onScheduled);
  };

  const handleReplySchedule = (email, sendAt, onScheduled) => {
    const text = drafts.replies[email?.id] || "";
    if (!email || !text.trim() || beingSent(draftSession, slotOf(email.id)) || shared.scheduling) return undefined;
    nextReplyRevision(draftSession, email.id);
    return scheduleEmail("reply", replyPayload(email, filledCopies(drafts.copies[email.id]), text), email.id, sendAt, () => {
      if (newerFile(draftSession, email.id) || draftSession.drafts.replies[email.id] !== text) return false;
      setReplyDraft(email.id, "", null);
      return true;
    }, onScheduled);
  };

  // Gmail's "Cancel send": the cancelled email comes back as a draft. It never
  // overwrites a draft in progress; the caller says so instead.
  // Checked BEFORE the server cancel, so a cancelled email always has a
  // place to land.
  const scheduledDraftBlocked = (draft) => (draft.replyEmailId
    ? replyStarted(draftSession, draft.replyEmailId)
    : composeStarted(draftSession));
  // Returns false when blocked, { opened: false } when the tab could not
  // save the Sent-check guard (the draft does not open), else
  // { opened: true, saved }: `saved` is the draft write's own result.
  const restoreScheduledDraft = (draft) => {
    if (scheduledDraftBlocked(draft)) return false;
    // Gmail may already have this email: plain Send waits for the same
    // Sent-folder check as an unconfirmed schedule request. A guard that
    // cannot survive a reload is no guard, so the draft does not open.
    if (draft.mayHaveSent && !rememberUncertain(slotOf(draft.replyEmailId), { ...MAY_HAVE_SENT, rowId: draft.id, own: true, textPrint: emailPrint(draft) })) return { opened: false };
    if (draft.replyEmailId) return { opened: true, saved: setReplyDraft(draft.replyEmailId, draft.draftText, restoredCopies(draft))?.saved === true };
    const written = setComposeForm(() => ({ to: draft.to, subject: draft.subject === "(no subject)" ? "" : draft.subject, body: draft.draftText, ...restoredCopies(draft), ...(draft.forwardEmailId && { forward: { id: draft.forwardEmailId } }) }));
    setShowCompose(true);
    return { opened: true, saved: written?.saved === true };
  };

  const reconcileSend = (key, outcome) => {
    const attempt = draftSession.attempts[key];
    if (!attempt || draftSession.sending[key]) return;
    // Like outreach reconciliation, these are explicit operator verdicts after
    // checking Sent. An empty search result never releases a send automatically.
    if (outcome === "sent") {
      changeDrafts(current => newerFile(draftSession, attempt.replyId) ? current : key === "compose" ? { ...current, compose:
        ["to", "subject", "body"].every(field => current.compose[field] === attempt.snapshot[field]) && sameCopies(current.compose, attempt.snapshot)
          ? EMPTY_COMPOSE : current.compose,
      } : current.replies[attempt.replyId] === attempt.snapshot && sameCopies(current.copies[attempt.replyId], attempt.copies)
        ? withReply(current, attempt.replyId, "") : current);
      if (!newerFile(draftSession, attempt.replyId)) dropUploads(draftSession, key);
      if (!draftSession.saved) return;
    }
    if (updateEmailSendAttempt(draftSession, key, null, attempt.id)) setSendFeedback(feedbackFor(attempt.replyId));
  };

  const handleAiDraft = async (email, isSelected) => {
    if (!email || drafting || replyBusy(email.id)) return;
    const typed = draftSession.drafts.replies[email.id], replyRevision = nextReplyRevision(draftSession, email.id);
    const current = () => draftSession.replyRevisions[email.id] === replyRevision;
    setDrafting(email.id);
    setDraftResult(null);
    try {
      const r = await adminFetch(
        `/api/admin/email/message/${email.id}/ai-draft`,
        { method: "POST", body: JSON.stringify({ useReady: Boolean(email.draft_ready) && !typed?.trim() }) },
      );
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (d?.error || typeof d?.reply_draft !== "string" || !d.reply_draft.trim()) throw new Error("Draft unavailable");
      if (current()) {
        setReplyDraft(email.id, d.reply_draft);
        if (isSelected(email.id)) setDraftResult({ ...d, replyId: email.id, typed });
      }
    } catch {
      if (current() && isSelected(email.id)) setDraftResult({ error: true, messageId: email.id, revision: replyRevision });
    }
    setDrafting(null);
  };

  return {
    drafts,
    sendFeedback,
    composeForm,
    setComposeForm,
    setReplyDraft,
    setReplyCopies,
    setComposeCopies,
    openForward,
    ...emailFiles(draftSession, { setReplyDraft, setComposeForm }),
    // Out of the way while it is being sent; Undo or a refusal brings it back.
    showCompose: showCompose && !beingSent(draftSession, "compose"),
    setShowCompose,
    replySending: (id) => beingSent(draftSession, slotOf(id)),
    composeSending: beingSent(draftSession, "compose"),
    held: editor.held,
    sendingNow: Object.values(draftSession.sending).some(Boolean),
    undoSend,
    sendHeldNow: () => sendHeldEmail(draftSession),
    drafting,
    draftResult: draftResult?.error ? null : draftResult,
    draftError: draftResult?.error && draftSession.replyRevisions[draftResult.messageId] === draftResult.revision ? draftResult : null,
    clearDraftResult,
    hasDrafts,
    hasComposeDraft,
    storageError,
    recoveryNotice,
    sendAttempts: attempts,
    reconcileSend,
    handleReply,
    handleComposeSend,
    handleAiDraft,
    scheduling,
    scheduleUnconfirmed,
    guardKind,
    guardHasRow,
    resolveSentCheck,
    confirmScheduleChecked,
    handleComposeSchedule,
    handleReplySchedule,
    restoreScheduledDraft,
    scheduledDraftBlocked,
  };
}
