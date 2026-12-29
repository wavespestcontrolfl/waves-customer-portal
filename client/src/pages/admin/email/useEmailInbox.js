import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { savePdfBlob as downloadBlob } from "../../../lib/savePdfBlob";
import { readLastList, startLastList } from "../../../lib/adminReadCache";
import { adminFetch } from "./emailApi";
import useEmailResource from "./useEmailResource";
import { formatSendAt } from "./scheduleSend";

const EMPTY_INBOX = { emails: [], total: 0 };
const EMPTY_BLOCKED = { blocked: [] };
const KEEP = { keep: true }; // the last answer shows when Email opens again
const lastThreadKey = (email) => `email:thread:${email.gmail_thread_id}`;
const SEARCH_DEBOUNCE_MS = 300;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN_RE = /^(?!-)(?:[a-z0-9-]{1,63}\.)+[a-z]{2,63}$/i;

function extractSenderEmail(raw) {
  const text = String(raw || "").trim();
  const angle = text.match(/<([^<>]+)>/);
  const candidate = (angle ? angle[1] : text).trim().toLowerCase();
  return EMAIL_RE.test(candidate) ? candidate : "";
}

function parseBlockTarget(override, blockInput) {
  if (override && typeof override === "object" && typeof override.value === "string") {
    return {
      value: override.value,
      isOverride: true,
      actionKey: override.actionKey,
      successMessage: override.successMessage,
      fallbackError: override.fallbackError,
    };
  }
  const value = blockInput.trim().toLowerCase().replace(/^@/, "");
  return {
    value,
    isOverride: false,
    actionKey: "block",
    successMessage: "Sender blocked.",
    fallbackError: "Could not block the sender. Try again.",
  };
}

// The phone shows one share sheet at a time, and two files of one name would take one place there.
// Files go in the order they arrive: a download that hangs must not hold up the next one or a retry.
let lastSave = Promise.resolve();
function saveInTurn(blob, filename) {
  const saved = lastSave.then(() => downloadBlob(blob, filename));
  lastSave = saved.catch(() => {});
  return saved;
}

// Which rows the list asks for: Inbox or Spam Hold, the typed search and the page.
function useListQuery() {
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  // The inbox request follows the search box after a pause, the way the
  // SMS and call searches do, instead of one request per keystroke. The
  // page resets in the same commit as the query, so the list never asks
  // for page 1 of the old query while the pause runs.
  const [searchQuery, setSearchQuery] = useState("");
  useEffect(() => {
    if (search === searchQuery) return undefined;
    const timer = setTimeout(() => {
      setSearchQuery(search);
      setPage(1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [search, searchQuery]);
  const [tab, setTab] = useState("inbox");
  // Inbox and Spam Hold are one list view: this is the one it holds, also while another tab shows.
  const [list, setList] = useState("inbox");
  const showList = (next) => {
    if (next !== list) { setList(next); setPage(1); }
    setTab(next);
  };
  const params = new URLSearchParams({
    page,
    limit: 50,
  });
  if (list === "spam") params.set("category", "quarantine");
  if (searchQuery) params.set("search", searchQuery);
  return { search, setSearch, searchQuery, page, setPage, tab, setTab, list, showList, inboxPath: `/api/admin/email/inbox?${params}` };
}

// What takes an email off the list, and what staff read then.
const REMOVED = {
  archive: { done: "Email archived.", failed: "Could not archive the email. Try again." },
  trash: { done: "Email removed from the portal inbox.", failed: "Could not move the email to trash. Try again." },
  "no-reply-done": { done: "Reminder dismissed.", failed: "Could not dismiss the reminder. Try again." },
};

// The marks on an email: our star, Gmail's Important, and our snooze.
function emailMarks({ beginAction, finishAction, setActionFeedback, patchEmail, isSelected, closeEmail, loadEmails, loadStats }) {
  const handleStar = async (event, email) => {
    event.stopPropagation();
    if (!beginAction(`star:${email.id}`)) return;
    try {
      const response = await adminFetch(
        `/api/admin/email/message/${email.id}/star`,
        { method: "POST" },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      patchEmail(email.id, { is_starred: data.is_starred });
      setActionFeedback({ message: data.is_starred ? "Email starred." : "Star removed." });
    } catch {
      setActionFeedback({ error: true, message: "Could not update the star. Try again." });
    } finally { finishAction(); }
  };

  const handleImportant = async (email, important) => {
    if (!beginAction(`important:${email.id}`)) return;
    try {
      const response = await adminFetch(`/api/admin/email/message/${email.id}/important`, { method: "POST", body: JSON.stringify({ important }) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      patchEmail(email.id, { label_ids: (await response.json()).label_ids });
      setActionFeedback({ message: important ? "Marked important." : "No longer important." });
    } catch {
      setActionFeedback({ error: true, message: "Could not change Important. Try again." });
    } finally { finishAction(); }
  };
  // `until` is Eastern wall clock; null takes the snooze back.
  const handleSnooze = async (email, until) => {
    if (!beginAction(`snooze:${email.id}`)) return;
    try {
      const response = await adminFetch(`/api/admin/email/message/${email.id}/snooze`, { method: "POST", body: JSON.stringify({ until }) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      patchEmail(email.id, await response.json());
      if (until && isSelected(email.id)) closeEmail(email.id);
      loadEmails();
      loadStats();
      setActionFeedback({ message: until ? `Snoozed until ${formatSendAt(until)}.` : "Back in the inbox." });
    } catch {
      setActionFeedback({ error: true, message: "Could not snooze the email. Try again." });
    } finally { finishAction(); }
  };
  return { handleStar, handleImportant, handleSnooze };
}

// An inbox left open gets a snoozed email back at its time. The new counts name the next one.
const LONGEST_TIMER_MS = 2 ** 31 - 1;
function useSnoozeReturn(active, stats, loadEmails, loadStats) {
  // Set once per answer: a new search changes loadEmails, and must not start the wait again.
  const due = useMemo(() => (typeof stats?.snooze_back_in_ms === "number" ? Date.now() + stats.snooze_back_in_ms : null), [stats]);
  const reload = useRef(null);
  reload.current = () => { loadEmails(); loadStats(); };
  useEffect(() => {
    if (!active || due === null) return undefined;
    const timer = setTimeout(() => reload.current(), Math.min(Math.max(due - Date.now(), 0) + 1000, LONGEST_TIMER_MS));
    return () => clearTimeout(timer);
  }, [active, due]);
}

// The last email of the last page can leave it: then the list goes back to the last page that has any.
function useFilledPage(inbox, held, page, setPage) {
  const emptied = !held && page > 1 && inbox.total > 0 && inbox.emails?.length === 0;
  useEffect(() => {
    if (emptied) setPage(Math.ceil(inbox.total / 50));
  }, [emptied, inbox.total, setPage]);
}

export default function useEmailInbox(active, clearDraftResult) {
  const { search, setSearch, searchQuery, page, setPage, tab, setTab, list, showList, inboxPath } = useListQuery();
  const [blockInput, setBlockInput] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [selectedEmail, setSelectedEmail] = useState(null);
  const [syncedThread, setThread] = useState([]);
  // Gmail has an accepted reply at once; the thread gets it with the next mail sync.
  const [sentReplies, setSentReplies] = useState([]);
  const thread = useMemo(() => [...syncedThread, ...sentReplies.filter((reply) =>
    syncedThread.some((message) => message.gmail_thread_id === reply.gmail_thread_id)
    && !syncedThread.some((message) => message.gmail_id === reply.gmail_id))], [syncedThread, sentReplies]);
  const selectedIdRef = useRef(null);
  const messageSequenceRef = useRef(0);
  const threadSequenceRef = useRef(0);
  // `held`: the messages are a last copy, and the server has not answered for this conversation yet.
  const [threadState, setThreadState] = useState({ loading: false, error: false });
  const [messageState, setMessageState] = useState({ loading: false, error: false });
  const [selectionRetry, setSelectionRetry] = useState(0);
  const selectionRetryRef = useRef(0);
  const [searchParams] = useSearchParams();
  // Google sends staff back here with the result of Connect Gmail in the address.
  const [actionFeedback, setActionFeedback] = useState(searchParams.get("gmailOAuth") === "error"
    ? { error: true, message: "Gmail was not connected. Try again." } : null);
  const [pendingAction, setPendingAction] = useState(null);
  const pendingActionRef = useRef(null);
  const beginAction = (key) => {
    if (pendingActionRef.current) return false;
    pendingActionRef.current = key;
    setPendingAction(key);
    setActionFeedback(null);
    return true;
  };
  const finishAction = () => {
    pendingActionRef.current = null;
    setPendingAction(null);
  };
  // Read and attachment feedback is published outside the pendingAction
  // guard, so it is tagged by source and cleared when that source runs again.
  const clearFeedback = (source) =>
    setActionFeedback((current) => (current?.source === source ? null : current));
  const wasActiveRef = useRef(false);
  selectedIdRef.current = selectedEmail?.id;
  useEffect(
    () => () => {
      selectedIdRef.current = null;
    },
    [],
  );
  const isSelected = useCallback((id) => selectedIdRef.current === id, []);
  const navigate = useNavigate();
  const selectMessageId = (id, replace = false) => {
    const location = window.location;
    if (location.pathname.replace(/\/+$/, "") !== "/admin/communications")
      return;
    const next = new URLSearchParams(location.search);
    const entry = window.history.state;
    // Keep the original inbox entry across message selection and reloads.
    const inboxIndex = next.get("id") ? entry?.usr?.emailInboxIndex : entry?.idx;
    if (id) next.set("id", id);
    else next.delete("id");
    navigate(
      { pathname: location.pathname, search: `?${next}`, hash: location.hash },
      { replace, state: { emailInboxIndex: id ? inboxIndex : null } },
    );
  };

  const [status, loadStatus, setStatus, statusState] = useEmailResource("/api/admin/email/oauth/status", null, KEEP);
  const [stats, loadStats, , statsState] = useEmailResource("/api/admin/email/stats", null, KEEP);
  const [digest, loadDigest, , digestState] = useEmailResource("/api/admin/email/daily-digest", null, KEEP);
  const [inbox, loadEmails, setInbox, inboxState] = useEmailResource(inboxPath, EMPTY_INBOX, KEEP);
  useSnoozeReturn(active, stats, loadEmails, loadStats);
  useFilledPage(inbox, inboxState.held, page, setPage);
  const [blockedData, loadBlocked, setBlockedData, blockedState] = useEmailResource("/api/admin/email/blocked", EMPTY_BLOCKED, KEEP);
  const emails = inbox.emails || [];
  const total = inbox.total || 0;
  const blocked = blockedData.blocked || [];
  const setEmails = (update) =>
    setInbox((current) => ({
      ...current,
      emails: update(current.emails || []),
    }));
  const patchEmail = (id, patch) => {
    setEmails((current) =>
      current.map((email) =>
        email.id === id ? { ...email, ...patch } : email,
      ),
    );
    setSelectedEmail((current) =>
      current?.id === id ? { ...current, ...patch } : current,
    );
  };

  const handleConnectGmail = async () => {
    if (!beginAction("connect")) return;
    setConnecting(true);
    try {
      const r = await adminFetch("/api/admin/email/oauth/auth-url");
      const d = await r.json();
      if (!r.ok || !d.url) throw new Error(d.error || `HTTP ${r.status}`);
      window.location.assign(d.url);
    } catch {
      setActionFeedback({ error: true, message: "Could not start the Gmail connection. Try Connect Gmail again." });
    } finally {
      setConnecting(false);
      finishAction();
    }
  };

  useEffect(() => {
    if (active) loadStatus();
  }, [active, loadStatus]);
  useEffect(() => {
    if (active && status?.connected) loadEmails();
  }, [active, status?.connected, loadEmails]);
  // Stats and the digest do not follow the list's filters; a search or
  // page change reloads the list alone.
  useEffect(() => {
    if (active && status?.connected) {
      loadStats();
      loadDigest();
    }
  }, [active, status?.connected, loadStats, loadDigest]);
  useEffect(() => {
    if (active && tab === "blocked") loadBlocked();
  }, [active, tab, loadBlocked]);

  // Old bells/OAuth returns keep working through /admin/email's alias.
  // Observe query changes as well as mount so Back/Forward can select mail.
  useEffect(() => {
    const retrying = selectionRetry !== selectionRetryRef.current;
    selectionRetryRef.current = selectionRetry;
    const activated = active && !wasActiveRef.current;
    wasActiveRef.current = active;
    if (!active || !status?.connected) return;
    const id = searchParams.get("id");
    if (id && id === selectedIdRef.current && !activated && !retrying) return;
    if (id !== selectedIdRef.current) {
      if (id) showList("inbox");
      selectedIdRef.current = null;
      setSelectedEmail(null);
      setThread([]);
      setThreadState({ loading: false, error: false });
      clearDraftResult();
    }
    if (!id) { setMessageState({ loading: false, error: false }); return; }
    let cancelled = false;
    const request = ++messageSequenceRef.current;
    setMessageState({ loading: true, error: false });
    (async () => {
      try {
        const r = await adminFetch(
          `/api/admin/email/message/${encodeURIComponent(id)}`,
        );
        // GET /message/:id marks it read (Gmail first) and answers the read
        // state it reached, so openEmail does not toggle it back (codex P2).
        // An email Gmail would not mark comes back unread, and openEmail's
        // own read request retries it with visible feedback.
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const email = await r.json();
        if (!cancelled && request === messageSequenceRef.current) {
          if (email.is_read) {
            patchEmail(email.id, { is_read: true });
            loadStats();
          }
          await openEmail(email);
        }
      } catch {
        if (!cancelled && request === messageSequenceRef.current) setMessageState({ loading: false, error: true });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [active, status?.connected, searchParams, selectionRetry]);

  const loadThread = async (email, sentReply = null) => {
    if (sentReply) { setSentReplies((sent) => [...sent, sentReply]); patchEmail(email.id, { draft_ready: false }); }
    // A completed send/read for an earlier email must not supersede the
    // current conversation's request or leave its loading state unresolved.
    if (!isSelected(email.id)) return;
    const request = ++threadSequenceRef.current;
    setThreadState(({ held }) => ({ loading: true, error: false, held }));
    const keepThread = startLastList(lastThreadKey(email), { anyWidth: true });
    try {
      const response = await adminFetch(
        `/api/admin/email/thread/${email.gmail_thread_id}`,
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      keepThread(data.thread || []);
      if (isSelected(email.id) && request === threadSequenceRef.current) {
        setThread(data.thread || []);
        setThreadState({ loading: false, error: false });
      }
    } catch {
      if (isSelected(email.id) && request === threadSequenceRef.current)
        setThreadState(({ held }) => ({ loading: false, error: true, held }));
    }
  };

  const openEmail = async (email) => {
    messageSequenceRef.current += 1;
    setMessageState({ loading: false, error: false });
    clearFeedback("read");
    selectedIdRef.current = email.id;
    setSelectedEmail(email);
    const last = readLastList(lastThreadKey(email), { anyWidth: true });
    setThread(last || []);
    setThreadState({ loading: true, error: false, held: Boolean(last) });
    clearDraftResult();
    if (searchParams.get("id") !== email.id) selectMessageId(email.id);
    if (!email.is_read) {
      try {
        const response = await adminFetch(`/api/admin/email/message/${email.id}/read`, {
          method: "POST",
          body: JSON.stringify({ is_read: true }),
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        patchEmail(email.id, { is_read: true });
        loadStats();
      } catch {
        if (isSelected(email.id)) setActionFeedback({ error: true, message: "The email could not be marked as read.", source: "read" });
      }
    }
    await loadThread(email);
  };

  const closeEmail = (emailId, returnToInbox = false) => {
    messageSequenceRef.current += 1;
    setMessageState({ loading: false, error: false });
    const selectedInUrl = new URLSearchParams(window.location.search).get("id") === emailId;
    const entry = window.history.state, inboxIndex = entry?.usr?.emailInboxIndex;
    if (returnToInbox && selectedInUrl && Number.isInteger(inboxIndex) && Number.isInteger(entry?.idx) && inboxIndex < entry.idx) {
      navigate(inboxIndex - entry.idx);
      return;
    }
    selectedIdRef.current = null;
    setSelectedEmail(null);
    setThread([]);
    if (selectedInUrl) selectMessageId(null, true);
  };

  // An open email belongs to the list it was opened from, so the other list opens on its rows.
  const changeTab = (next) => {
    if (next !== "inbox" && next !== "spam") { setTab(next); return; }
    const openId = selectedEmail?.id || searchParams.get("id");
    if (next !== list && openId) closeEmail(openId);
    showList(next);
  };

  const marks = emailMarks({ beginAction, finishAction, setActionFeedback, patchEmail, isSelected, closeEmail, loadEmails, loadStats });

  const removeEmail = async (emailId, action) => {
    if (!beginAction(`${action}:${emailId}`)) return;
    try {
      const response = await adminFetch(`/api/admin/email/message/${emailId}/${action}`, {
        method: "POST",
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setEmails((current) => current.filter((email) => email.id !== emailId));
      if (isSelected(emailId)) closeEmail(emailId);
      loadStats();
      setActionFeedback({ message: REMOVED[action].done });
    } catch {
      setActionFeedback({ error: true, message: REMOVED[action].failed });
    } finally { finishAction(); }
  };

  // Re-read one row after a partial-success response; a failed refresh keeps
  // the current row rather than replacing the server's error message. GET
  // /message/:id marks an unread row read server-side, so only a row the
  // client already knows is read is refreshed — that read is side-effect
  // free and cannot race the open conversation's own mark-as-read request.
  const refreshEmail = async (emailId) => {
    const row = emails.find((email) => email.id === emailId) || (selectedEmail?.id === emailId ? selectedEmail : null);
    if (!row?.is_read) return;
    try {
      const r = await adminFetch(`/api/admin/email/message/${encodeURIComponent(emailId)}`);
      if (!r.ok) return;
      const email = await r.json();
      if (email?.id === emailId) patchEmail(emailId, email);
    } catch { /* keep the stale row; the error feedback still explains the outcome */ }
  };

  // The labels staff may pick on Reclassify. Fails closed: when the list is
  // unreadable, Reclassify only re-runs the AI.
  const [reclassifyLabels, setReclassifyLabels] = useState([]);
  useEffect(() => {
    if (!active) return undefined;
    let current = true;
    (async () => {
      try {
        const response = await adminFetch("/api/admin/email/reclassify-options");
        const data = response.ok ? await response.json() : null;
        if (current) setReclassifyLabels(Array.isArray(data?.categories) ? data.categories : []);
      } catch { if (current) setReclassifyLabels([]); }
    })();
    return () => { current = false; };
  }, [active]);

  // `label` set = the label staff picked; omitted = run the AI again.
  const handleReclassify = async (emailId, label) => {
    if (!beginAction(`reclassify:${emailId}`)) return;
    try {
      const response = await adminFetch(
        `/api/admin/email/message/${emailId}/reclassify`,
        { method: "POST", ...(label ? { body: JSON.stringify({ classification: label }) } : {}) },
      );
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        // The endpoint's non-2xx payloads carry operator instructions (restore
        // from Gmail Trash, retry a failed follow-up), and some 502s fire after
        // the new category was already persisted — surface the server's own
        // message and re-read the row so the list shows the real category.
        await refreshEmail(emailId);
        setActionFeedback({ error: true, message: typeof data?.error === "string" && data.error.trim() ? data.error : "Could not reclassify the email. Try again." });
        return;
      }
      if (data?.email?.id === emailId) {
        patchEmail(emailId, {
          ...data.email,
          classification: data.classification?.category ?? data.email.classification,
          extracted_data: data.classification ?? data.email.extracted_data,
        });
      } else {
        patchEmail(emailId, { classification: data?.classification?.category, extracted_data: data?.classification });
        await refreshEmail(emailId);
      }
      loadStats();
      loadDigest();
      if (list === "spam") loadEmails();
      setActionFeedback({ message: "Email reclassified." });
    } catch {
      setActionFeedback({ error: true, message: "Could not reclassify the email. Try again." });
    } finally { finishAction(); }
  };


  const handleBlock = async (override = null) => {
    const target = parseBlockTarget(override, blockInput);
    const { value, isOverride, actionKey, successMessage, fallbackError } = target;
    if (!value) return;
    const isEmail = value.includes("@");
    if (!(isEmail ? EMAIL_RE : DOMAIN_RE).test(value)) {
      setActionFeedback({ error: true, message: "Enter a valid email address or domain, like bad@example.com or example.com." });
      return;
    }
    if (!beginAction(actionKey)) return;
    try {
      const response = await adminFetch("/api/admin/email/block", {
        method: "POST",
        body: JSON.stringify({
          email_address: isEmail ? value : null,
          domain: isEmail ? null : value,
          reason: "Manual block from admin portal",
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        const validationMessage = response.status === 400 && typeof data?.error === "string" && data.error.trim();
        setActionFeedback({
          error: true,
          message: validationMessage ? data.error : fallbackError,
        });
        return;
      }
      if (!isOverride) setBlockInput("");
      loadBlocked();
      loadStats();
      setActionFeedback({ error: Boolean(data?.warning), message: data?.warning || successMessage });
    } catch {
      setActionFeedback({ error: true, message: fallbackError });
    } finally { finishAction(); }
  };

  const handleBlockSender = async (email) => {
    const addr = extractSenderEmail(email?.from_address);
    if (!addr) {
      setActionFeedback({ error: true, message: "Could not read a valid sender email address to block." });
      return;
    }
    await handleBlock({
      value: addr,
      actionKey: `block:${email.id}`,
      successMessage: `Blocked ${addr}. Future emails from this sender will go to Trash.`,
      fallbackError: "Could not block this sender. Try again.",
    });
  };

  const handleUnblock = async (id) => {
    if (!beginAction(`unblock:${id}`)) return;
    try {
      const response = await adminFetch(`/api/admin/email/blocked/${id}`, { method: "DELETE" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      setBlockedData((current) => ({ ...current, blocked: (current.blocked || []).filter((entry) => entry.id !== id) }));
      setActionFeedback({ message: "Sender unblocked." });
    } catch {
      setActionFeedback({ error: true, message: "Could not unblock the sender. Try again." });
    } finally { finishAction(); }
  };

  // Only the latest download may publish an error: a retry or a second
  // attachment supersedes an older pending request, whose late rejection
  // would otherwise overwrite a successful newer download's blank feedback.
  const attachmentSequenceRef = useRef(0);
  const handleDownloadAttachment = async (msg, att) => {
    clearFeedback("attachment");
    const request = ++attachmentSequenceRef.current;
    try {
      const r = await adminFetch(
        `/api/admin/email/message/${msg.id}/attachment/${encodeURIComponent(att.gmail_attachment_id)}`,
        {
          skipContentType: true,
        },
      );
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      await saveInTurn(await r.blob(), att.filename || "attachment");
    } catch {
      if (request !== attachmentSequenceRef.current) return;
      setActionFeedback({ error: true, message: "Could not download the attachment. Try again.", source: "attachment" });
    }
  };

  // A linked message remains visible even when it is outside the list filter.
  const visibleEmails =
    selectedEmail && !emails.some((email) => email.id === selectedEmail.id)
      ? [selectedEmail, ...emails]
      : emails;

  return {
    statusState, inboxState, statsState, digestState, blockedState, threadState, messageState,
    actionFeedback, pendingAction,
    loadStatus, loadEmails, loadBlocked, loadDigest, refreshEmail,
    retrySelection: () => setSelectionRetry((current) => current + 1),
    // A retry after a failed check drops the stale status first, so the
    // workspace does not reappear on old data while the new check is pending.
    retryStatus: () => { setStatus(null); loadStatus(); },
    status,
    stats,
    digest,
    total,
    visibleEmails,
    list,
    search,
    setSearch,
    searching: Boolean(searchQuery.trim()),
    page,
    setPage,
    tab,
    setTab: changeTab,
    blocked,
    blockInput,
    setBlockInput,
    connecting,
    handleConnectGmail,
    selectedEmail,
    thread,
    openEmail,
    // Opens a message by id through the URL, the way a linked email opens.
    // Inbox is set explicitly: the id may already be selected, and then the
    // selection effect returns before it would switch the tab.
    showEmailById: (id) => { showList("inbox"); selectMessageId(id); },
    closeEmail,
    ...marks,
    removeEmail,
    handleReclassify,
    reclassifyLabels,
    handleBlock,
    handleBlockSender,
    handleUnblock,
    handleDownloadAttachment,
    loadStats,
    loadThread,
    isSelected,
  };
}
