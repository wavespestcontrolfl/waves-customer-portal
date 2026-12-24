// Local editor recovery only. Gmail drafts and the server's SMS approval queue
// have different owners and send semantics; neither stores unsent portal edits.
import { getAdminAuthToken, isStillSignedInWith } from "./adminAuth";
import { registerReloadHold } from "./reloadHolds";

const STORAGE_KEY = "waves_admin_email_drafts_v1";
const savedForward = (value) => (typeof value?.id === "string" ? { forward: value } : null);
export const EMPTY_COMPOSE = { to: "", subject: "", body: "" };
// `copies` holds a reply's Cc, Bcc and files by email id; a new email keeps its own on `compose`.
const emptyDrafts = () => ({ compose: EMPTY_COMPOSE, replies: {}, copies: {} });
// What a draft carries beside its text; null when nothing.
const savedCopies = (value) => {
  const lines = typeof value?.cc === "string" && typeof value?.bcc === "string" ? { cc: value.cc, bcc: value.bcc } : null;
  const files = Array.isArray(value?.files) ? value.files.filter((file) => typeof file?.id === "string" && typeof file.name === "string") : [];
  return files.length ? { ...lines, files } : lines;
};
let activeSession = null;
const warnBeforeDraftUnload = (event) => { event.preventDefault(); event.returnValue = ""; };
// While the warning is on, an automatic reload of an out-of-date tab waits too.
let unloadWarningOn = false;
registerReloadHold("email-draft", () => unloadWarningOn);
function setUnloadWarning(on) {
  unloadWarningOn = on;
  if (on) window.addEventListener("beforeunload", warnBeforeDraftUnload);
  else window.removeEventListener("beforeunload", warnBeforeDraftUnload);
}

const UNRESOLVED_SEND_STATUSES = new Set(["running", "outcome_unknown", "provider_accepted"]);

function syncUnloadWarning(session) {
  const unsavedText = !session.saved && (Object.values(session.drafts.compose).some(Boolean)
    || Object.values(session.drafts.replies).some(Boolean));
  // An unresolved send attempt lives only in this tab's session storage: it is
  // the sole record preventing a duplicate send, so leaving must warn until
  // the attempt is reconciled, not just while the request is in flight.
  const unresolvedSend = Boolean(session.held) || Object.values(session.sending).some(Boolean)
    || Object.values(session.attempts).some((attempt) => UNRESOLVED_SEND_STATUSES.has(attempt?.status));
  // A file still uploading is lost with the page.
  const uploading = Object.values(session.uploads).flat().some((entry) => !entry.error);
  setUnloadWarning(unsavedText || unresolvedSend || uploading);
}

// Uploads belong to the person who picked the files: the next login must not finish them.
function stopUploads() {
  if (!activeSession) return;
  for (const entry of Object.values(activeSession.uploads).flat()) entry.controller?.abort();
  activeSession.uploads = {};
}

export function loadEmailDrafts(userId) {
  if (activeSession?.userId === userId) return activeSession;
  stopUploads();
  // Someone else's held email must not go out under this login.
  releaseHeldEmail(activeSession);
  setUnloadWarning(false);
  let drafts = emptyDrafts();
  let attempts = {};
  try {
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEY) || "null");
    if (userId && stored?.userId === userId) {
      const { compose, replies, copies } = { ...stored.drafts };
      if ([compose?.to, compose?.subject, compose?.body].every((value) => typeof value === "string")) {
        drafts.compose = { to: compose.to, subject: compose.subject, body: compose.body, ...savedCopies(compose), ...savedForward(compose.forward) };
      }
      drafts.replies = Object.fromEntries(Object.entries({ ...replies })
        .filter(([id, value]) => id && typeof value === "string" && value));
      drafts.copies = Object.fromEntries(Object.entries({ ...copies })
        .map(([id, value]) => [id, savedCopies(value)]).filter(([, value]) => value));
      attempts = Object.fromEntries(Object.entries(stored.attempts || {})
        .filter(([key, value]) => (key === "compose" || key.startsWith("reply:")) && value?.id && value?.snapshot
          && ["running", "outcome_unknown", "provider_accepted"].includes(value.status))
        .map(([key, value]) => [key, { ...value, status: value.status === "running" ? "outcome_unknown" : value.status }]));
    }
  } catch { /* An unavailable/corrupt store must not prevent opening the inbox. */ }
  activeSession = { userId, drafts, attempts, replyRevisions: {}, saved: true, sending: {}, held: null, settling: null, uploads: {}, listeners: new Set() };
  syncUnloadWarning(activeSession);
  return activeSession;
}

export function updateEmailDrafts(session, update, preserveSendGuard = false) {
  // A late send/AI response from an unmounted or signed-out account must not
  // resurrect that account's edits after another account has opened the inbox.
  if (session !== activeSession || !session.userId) return null;
  const previousReplies = session.drafts.replies;
  session.drafts = update(session.drafts);
  // Text can change and then return to its original value while a request is
  // pending. Track edits per message so late AI/send results respect that edit.
  for (const id of new Set([...Object.keys(previousReplies), ...Object.keys(session.drafts.replies)])) {
    if (previousReplies[id] !== session.drafts.replies[id]) session.replyRevisions[id] = (session.replyRevisions[id] || 0) + 1;
  }
  let saved = true;
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ userId: session.userId, drafts: session.drafts, attempts: session.attempts }));
  } catch {
    // Keep SPA navigation recoverable even when browser storage is unavailable.
    // The editor reports this failure and warns before a destructive reload.
    saved = false;
    // A quota failure must not leave a previously saved, now-sent/discarded
    // draft available to recover. Removal needs no additional storage space.
    // Retain a persisted send guard even when its newer state cannot be saved.
    if (!preserveSendGuard && !Object.keys(session.attempts).length) {
      try { sessionStorage.removeItem(STORAGE_KEY); } catch { /* storage unavailable */ }
    }
  }
  session.saved = saved;
  syncUnloadWarning(session);
  for (const notify of session.listeners) notify();
  return { drafts: session.drafts, saved };
}

export function subscribeEmailDrafts(session, listener) {
  session.listeners.add(listener);
  return () => session.listeners.delete(listener);
}

// `slot` is "compose" or "reply:<email id>", as for uploads and send attempts.
export function setEmailSending(session, slot, sending) {
  if (session !== activeSession || !session.userId || Boolean(session.sending[slot]) === sending) return false;
  session.sending[slot] = sending;
  // Both pending sends and memory-only drafts outlive the editor's route.
  syncUnloadWarning(session);
  for (const notify of session.listeners) notify();
  return true;
}

// Undo send: a tapped email waits here, still a draft, before it is sent. Leaving the page
// sends it at once, since a phone may never run the timer again. One email waits at a time.
export const UNDO_SEND_SECONDS = 10;
const sendOnLeave = (event) => { if (event.type === "pagehide" || document.visibilityState === "hidden") sendHeldEmail(activeSession); };

function releaseHeldEmail(session) {
  const held = session?.held;
  if (!held) return null;
  clearTimeout(held.timer);
  session.held = null;
  window.removeEventListener("pagehide", sendOnLeave);
  document.removeEventListener("visibilitychange", sendOnLeave);
  return held;
}

export function sendHeldEmail(session) {
  const held = releaseHeldEmail(session);
  if (!held) return;
  const settling = Promise.all([session.settling ?? true, held.send()]).then((all) => all.every(Boolean), () => false)
    .finally(() => { if (session.settling === settling) session.settling = null; });
  session.settling = settling;
}

// Sign-out ends the login a held email is sent with, and clears its draft, so it waits for this:
// null when no email is on its way, else whether it is safe to go (false: not sent, unclear, or someone
// else signed in meanwhile, whom sign-out must leave alone).
// No answer in SETTLE_MS is unclear too. The next sign-out no longer waits for that email, so a
// send that hangs cannot keep anyone signed in.
const SETTLE_MS = 15000;
export function settleHeldEmail() {
  sendHeldEmail(activeSession);
  const session = activeSession, settling = session?.settling;
  if (!settling) return null;
  const login = getAdminAuthToken();
  const giveUp = new Promise((resolve) => { setTimeout(() => { if (session.settling === settling) session.settling = null; resolve(false); }, SETTLE_MS); });
  return Promise.race([settling, giveUp])
    // Another email may have been sent during the wait: that one is settled the same way.
    .then((sent) => sent && isStillSignedInWith(login) && (settleHeldEmail() ?? true));
}

export function undoHeldEmail(session) {
  const held = releaseHeldEmail(session);
  if (held) { syncUnloadWarning(session); session.listeners.forEach((notify) => notify()); }
  return held;
}

export function holdEmail(session, slot, send, to) {
  if (session !== activeSession || !session.userId) return;
  sendHeldEmail(session);
  session.held = { slot, to, send, until: Date.now() + UNDO_SEND_SECONDS * 1000, timer: setTimeout(() => sendHeldEmail(session), UNDO_SEND_SECONDS * 1000) };
  window.addEventListener("pagehide", sendOnLeave);
  document.addEventListener("visibilitychange", sendOnLeave);
  syncUnloadWarning(session);
  session.listeners.forEach((notify) => notify());
}

// The files a draft is still waiting for: see pages/admin/email/fileUploads.js.
export function setEmailUploads(session, slot, uploads) {
  if (session !== activeSession) return;
  session.uploads = { ...session.uploads, [slot]: uploads };
  syncUnloadWarning(session);
  for (const notify of session.listeners) notify();
}

export function updateEmailSendAttempt(session, key, attempt, expectedId = null) {
  if (session !== activeSession || !session.userId || (session.attempts[key]?.id || null) !== expectedId) return false;
  const previous = session.attempts[key];
  if (attempt) session.attempts[key] = attempt;
  else delete session.attempts[key];
  const result = updateEmailDrafts(session, drafts => drafts, Boolean(previous));
  if (result?.saved) return true;
  // A failed guard write must prevent submission; a failed release must retain
  // the guard in memory and in storage. Never delete an uncertain send stamp.
  if (previous) session.attempts[key] = attempt || previous;
  else delete session.attempts[key];
  for (const notify of session.listeners) notify();
  return false;
}

// Schedule-send state that belongs to the signed-in user's drafts (the keys
// of schedule requests with no definite answer): it goes with them at
// sign-out.
const SCHEDULE_STATE_PREFIXES = ["waves_email_schedule_uncertain:"];

export function clearEmailDrafts() {
  releaseHeldEmail(activeSession);
  stopUploads();
  activeSession = null;
  setUnloadWarning(false);
  try {
    sessionStorage.removeItem(STORAGE_KEY);
    for (const key of Object.keys(sessionStorage)) {
      if (SCHEDULE_STATE_PREFIXES.some((prefix) => key.startsWith(prefix))) sessionStorage.removeItem(key);
    }
  } catch { /* storage unavailable */ }
}
