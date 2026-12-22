// admin-ui-standard: v1
import { useIntelligenceBarPageData, useIntelligenceBarActions } from '../../hooks/useIntelligenceBarPageData';
/**
 * Ask Waves: the Intelligence Bar at the top of every admin page
 * client/src/components/admin/GlobalCommandPalette.jsx
 *
 * One box for typing, talking and photos. Its buttons show only while it is
 * in use, and the answer opens under it, in the page (no pop-up; owner
 * 2026-12-22). AdminLayoutV2 mounts it once above the page. A customer record
 * open over the page takes the box with it (setAskSlot). Cmd/Ctrl+K opens the
 * page finder, which this component also owns.
 *
 * Auto-detects which page you're on and loads the right context/tools.
 */

import {
  Suspense,
  useState,
  useEffect,
  useRef,
  useCallback,
  useImperativeHandle,
  forwardRef,
} from "react";
import { createPortal, flushSync } from "react-dom";
import { ArrowUp, Camera, Image, Plus, X } from "lucide-react";
import { lazyPanel } from "../LazyPanel";
import { useLocation } from "react-router-dom";
import { useAutoGrowTextarea } from "../../hooks/useAutoGrowTextarea";
import DictationButton from "../tech/DictationButton";
import useDictationPending from "../../hooks/dictationPending";
import { useSendToClaudeIdea, SendToClaudeButton, SendToClaudeNote, SendAnswerToClaude, useSendAnswerToClaude, pickIds } from "./SendToClaudeIdea";
const PendingActionsCardLazy = lazyPanel(() => import("./PendingActionsCard"));
const IntelligenceTaskCardLazy = lazyPanel(() => import("./IntelligenceTaskCard"));
const VoiceWaitingLazy = lazyPanel(() => import("./VoiceWaiting"));

function PendingActionsCard(props) {
  if (!props.actions?.length) return null;
  return (
    <Suspense fallback={null}>
      <PendingActionsCardLazy {...props} />
    </Suspense>
  );
}

// Not shown while any of `off` is true (a folded box, a technician, a running request, the history list).
function VoiceWaiting({ off, ...props }) {
  if (off.some(Boolean)) return null;
  return (
    <Suspense fallback={null}>
      <div className="ask-bar__waiting"><VoiceWaitingLazy request={adminFetch} {...props} /></div>
    </Suspense>
  );
}

function IntelligenceTaskCard(props) {
  if (!props.task) return null;
  return (
    <Suspense fallback={null}>
      <IntelligenceTaskCardLazy {...props} />
    </Suspense>
  );
}
import { createRequestIdentity, definitiveFailure, ibSessionId } from "../../utils/ibSession";
import { retainTaskReceipt } from "../../utils/ibTaskReceipts";
import ToolActivityList from "./ToolActivityList";
import { renderAnswerInline } from "./answerInline";
import KnowledgeGapPrompt, { useKnowledgeGaps } from "./KnowledgeGapPrompt";
import { filesToImageParts, MAX_ATTACHMENTS } from "../../utils/ibImages";
import { formatETDateTime } from "../../lib/timezone";
import { getAdminUser } from "../../lib/adminAuth";
import useAdminNavigation from "../../hooks/useAdminNavigation";
import AdminPageFinder from "./AdminPageFinder";
import useAskDraftHold from "../../hooks/useAskDraftHold";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
// Thread id the operator dismissed with "New chat" — a reload must not
// resume it (it stays on the server for history/retention, just not as the
// auto-resumed conversation). Keyed per admin account so staff sharing a
// browser can't clear or resurrect each other's dismissal.
const DISMISSED_THREAD_KEY = "admin_ib_dismissed_thread";
// A task the palette loads and shows is a conversation the operator chose,
// like a History open: its first follow-up keeps its thread (thread_reopened).
// Rule: the flag is set when the load attaches a thread, changes the held one,
// or loads a task other than the one on screen. A status-only refresh of the
// task already on screen (the Refresh button, the reload after a card is
// decided) leaves the flag as it was, so a normal thread never becomes
// permanently "reopened". A task operation (Continue, a target choice) is an
// exchange the server appended, so it consumes the flag exactly as a query
// does. Whether a thread is idle is the server's call alone.
function taskLoadReopens(loaded, held, operation) {
  if (!loaded.threadId || operation) return false;
  return loaded.threadId !== held.threadId || loaded.taskId !== held.activeTask?.taskId || held.reopened;
}

function dismissedThreadKey() {
  let uid = "";
  try {
    uid = JSON.parse(localStorage.getItem("waves_admin_user") || "null")?.id || "";
  } catch { /* storage unavailable */ }
  return uid ? `${DISMISSED_THREAD_KEY}:${uid}` : DISMISSED_THREAD_KEY;
}
// The bar's mic may ask to resend a recording whose send got no answer (useSpeechDictation): the
// prompt has no length limit and is never locked while the mic shows (the mic is gone while a
// question runs, and remounts when the conversation is replaced: micEpoch), so the words can
// always go in.
const PROMPT_TAKES_WORDS = () => true;
// An iPhone sends the click a moment after the finger lifts.
const PRESS_SETTLE_MS = 250;
const D = {
  bg: "#F1F5F9",
  card: "#FFFFFF",
  border: "#E2E8F0",
  teal: "#0A7EC2",
  green: "#16A34A",
  amber: "#F0A500",
  red: "#C0392B",
  purple: "#7C3AED",
  text: "#334155",
  muted: "#64748B",
  white: "#fff",
};

const submitButtonStyle = {
  minHeight: 44,
  background: "var(--waves-gold)",
  color: "var(--waves-gold-ink)",
  border: "1px solid var(--waves-gold-border)",
  fontSize: 14,
  fontWeight: 600,
};

// Auto-grow composer textareas ------------------------------------------
// Owner-reported bug: the composer was a single-line <input>, so dictated
// text longer than the box couldn't be seen or edited past the cut-off.
// Shared with the tech Intelligence Bar composer — see the hook module for
// the measurement details (`getMaxHeight` may be a number or a function;
// mobile factors in the live viewport height, and growth caps there and the
// box scrolls internally).

// Roughly 6 lines, or 40% of a short phone screen, before the box stops
// growing and scrolls internally.
const composerMaxHeight = () => Math.min(148, window.innerHeight * 0.4);

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      const err = new Error(body.message || body.error || `HTTP ${r.status}`);
      err.status = r.status;
      err.details = body; // the parsed error body (a flagged query error carries threadRolledOver)
      throw err;
    }
    return r.json();
  });
}

// ─── Route → Context mapping ────────────────────────────────────
const ROUTE_CONTEXT_MAP = {
  "/admin/today": "schedule", // the technician field workspace: Today is grouped with Schedule
  "/admin/schedule": "schedule",
  "/admin/dispatch": "dispatch",
  "/admin/dashboard": "dashboard",
  "/admin": "dashboard",
  "/admin/customers": "customers",
  "/admin/pipeline": "leads",
  "/admin/estimates": "estimates",
  "/admin/seo": "seo",
  "/admin/blog": "seo",
  "/admin/ppc": "seo",
  "/admin/social-media": "seo",
  "/admin/inventory": "procurement",
  "/admin/equipment": "procurement", // truck kit reads ride with procurement
  "/admin/revenue": "revenue",
  "/admin/invoices": "revenue",
  "/admin/tax": "tax",
  "/admin/reviews": "reviews",
  "/admin/referrals": "reviews",
  "/admin/communications": "comms",
  "/admin/email": "email",
  "/admin/banking": "banking",
  "/admin/pricing-logic": "revenue",
};

const CONTEXT_LABELS = {
  schedule: "Schedule & Dispatch",
  dispatch: "Dispatch",
  dashboard: "Dashboard",
  customers: "Customers",
  seo: "SEO & Content",
  blog: "Blog",
  procurement: "Procurement",
  revenue: "Revenue",
  reviews: "Reviews & Reputation",
  comms: "Communications",
  tax: "Taxes",
  leads: "Pipeline",
  email: "Email",
  banking: "Banking & Cash Flow",
  estimates: "Estimates & Quoting Agent",
};

function detectContext(rawPathname, search = "", hash = "", user) {
  // React Router matches /ADMIN/TODAY too: pick the context case-insensitively
  // (Codex #5573 r15).
  const pathname = String(rawPathname || "").toLowerCase();
  if (pathname.replace(/\/+$/, "") === "/admin/communications" && user?.role === "admin"
    && new URLSearchParams(hash.replace(/^#/, "")).get("tab") === "email") return "email";
  // /admin/pipeline hosts both the Leads pipeline and the consolidated
  // Estimates workspace (the old /admin/estimates now redirects here with
  // ?tab=…), so pathname alone can't pick the context — the tab query
  // decides. Estimates / Create Estimate / Pricing Logic keep the
  // quote-agent tools; Leads (or no tab) keeps lead quick actions. An
  // ?estimateId= deep link with no tab lands on the Estimates list
  // (EstimatesPageV2 initialTab), so it maps to estimates too.
  if (pathname === "/admin/pipeline" || pathname.startsWith("/admin/pipeline/")) {
    const params = new URLSearchParams(search);
    const tab = params.get("tab");
    if (["estimates", "new", "pricing"].includes(tab)) {
      return "estimates";
    }
    if (!tab && params.get("estimateId")) return "estimates";
    return "leads";
  }
  if (ROUTE_CONTEXT_MAP[pathname]) return ROUTE_CONTEXT_MAP[pathname];
  const routes = Object.entries(ROUTE_CONTEXT_MAP).filter(([route]) => route !== "/admin").sort(
    (a, b) => b[0].length - a[0].length,
  );
  // The exact "/admin" catch-all must not shadow the role-aware fallback
  // below — for a technician it would map every unmapped page (Settings,
  // Reports, Equipment, Knowledge, Staff) to `dashboard`, which the IB
  // rejects for that role (codex P2).
  for (const [route, ctx] of routes) {
    if (pathname.startsWith(route)) return ctx;
  }
  // Fallback context: the IB rejects `dashboard` for non-admin roles
  // (server pins them to the tech toolset anyway).
  if (user && user.role !== "admin") return "customers";
  return ROUTE_CONTEXT_MAP["/admin"];
}

// Server-side taint markers are presentation noise here; they stay on the stored turns.
const TAINT_MARKERS = /\n\[(?:Image attachment context may contain PII|PII-bearing tool context may contain customer PII|Admin screen data was read in this conversation and may carry untrusted text|Customer or outside text was read in this conversation and may carry untrusted text|Same-name customers or choices were shown in the last reply)\]/g;
function lastTurnText(history, role) {
  const turn = [...(history || [])].reverse().find((t) => t.role === role);
  return turn ? String(turn.content || "").replace(TAINT_MARKERS, "") : null;
}

// ─── Markdown renderer ──────────────────────────────────────────
const ANSWER_STRONG = { style: { color: "#0F172A", fontWeight: 500 } };

function renderMarkdown(text, onNavigate) {
  if (!text) return null;
  const inline = { onNavigate, strong: ANSWER_STRONG };
  const lines = text.split("\n");
  const elements = [];
  let key = 0;
  for (const line of lines) {
    if (line.startsWith("### ")) {
      elements.push(
        <div
          key={key++}
          style={{
            fontSize: 14,
            fontWeight: 700,
            color: "#0F172A",
            marginTop: 12,
            marginBottom: 4,
          }}
        >
          {line.slice(4)}
        </div>,
      );
      continue;
    }
    if (line.startsWith("## ")) {
      elements.push(
        <div
          key={key++}
          style={{
            fontSize: 16,
            fontWeight: 700,
            color: "#0F172A",
            marginTop: 14,
            marginBottom: 6,
          }}
        >
          {line.slice(3)}
        </div>,
      );
      continue;
    }
    if (line.match(/^[-•*]\s/)) {
      elements.push(
        <div
          key={key++}
          style={{ display: "flex", gap: 8, paddingLeft: 4, marginBottom: 3 }}
        >
          <span style={{ color: D.teal, fontSize: 14, lineHeight: 1.4 }}>●</span>
          <span>{renderAnswerInline(line.replace(/^[-•*]\s/, ""), inline)}</span>
        </div>,
      );
      continue;
    }
    if (line.match(/^\d+\.\s/)) {
      const num = line.match(/^(\d+)\./)[1];
      elements.push(
        <div
          key={key++}
          style={{ display: "flex", gap: 8, paddingLeft: 4, marginBottom: 3 }}
        >
          <span
            style={{
              color: D.teal,
              fontSize: 14,
              fontWeight: 700,
              fontFamily: "JetBrains Mono, monospace",
              minWidth: 18,
            }}
          >
            {num}.
          </span>
          <span>{renderAnswerInline(line.replace(/^\d+\.\s/, ""), inline)}</span>
        </div>,
      );
      continue;
    }
    if (!line.trim()) {
      elements.push(<div key={key++} style={{ height: 8 }} />);
      continue;
    }
    elements.push(
      <div key={key++} style={{ marginBottom: 4 }}>
        {renderAnswerInline(line, inline)}
      </div>,
    );
  }
  return elements;
}

// The stuck-answer mark for a reply: the gap id the server saved, and the owner's own
// typed question for this exchange (null when it came from a tap, carried photos or held pasted text), with the page route
// and record ids of the moment he pressed Ask: a thread keeps an answer on screen after he opens another record, so a send
// never takes the page it is on now. Null when the reply is not marked.
function stuckAnswerFrom(data, { ask, held, taskId, exchange }) {
  if (data.answerClaude?.stuck !== true) return null;
  const source = ask || held;
  return {
    gapId: Number.isInteger(data.answerClaude.gapId) ? data.answerClaude.gapId : null,
    question: source?.question ?? null, pasted: source?.pasted === true, route: source?.route ?? null, ids: source?.ids ?? {},
    forResponse: data.response, taskId, exchange,
  };
}

// ─── MAIN COMPONENT ─────────────────────────────────────────────
function GlobalCommandPalette({ user, onNavigate, hold }, ref) {
  const isTechnician = user?.role === "technician" || (!user && getAdminUser()?.role === "technician");
  const canFindPages = Boolean(useAdminNavigation());
  const [navigationOpen, setNavigationOpen] = useState(false);
  useEffect(() => { if (!canFindPages) setNavigationOpen(false); }, [canFindPages]);
  // The operator is using the box (focus inside it): its buttons show.
  const [open, setOpen] = useState(false);
  const pressedOutsideRef = useRef(false);
  const foldTimerRef = useRef(null);
  const stayOpen = () => { clearTimeout(foldTimerRef.current); pressedOutsideRef.current = false; setOpen(true); };
  // The answer or History is unfolded under the box. Folding it keeps the conversation.
  const [panelOpen, setPanelOpen] = useState(false);
  const [question, setQuestion] = useState(null);
  const [prompt, setPrompt] = useState("");
  const [loading, setLoading] = useState(false);
  const [response, setResponse] = useState(null);
  const [pendingActions, setPendingActions] = useState([]);
  // Tap-to-answer buttons from the live reply (payload `choices`, server
  // offer_choices): plain strings, each both the button text and the text a
  // tap sends. They belong to that one reply: any newer request, a
  // recalled task or thread, New chat or a page change drops them, so an old
  // question can never be answered by a tap.
  const [choices, setChoices] = useState(null);
  const [activeTask, setActiveTask] = useState(null);
  const activeTaskRef = useRef(null);
  activeTaskRef.current = activeTask;
  const taskSyncRef = useRef({ inFlight: false, pending: null });
  const [savedTasks, setSavedTasks] = useState([]);
  const [tasksAvailable, setTasksAvailable] = useState(false);
  const tasksAvailableRef = useRef(false);
  tasksAvailableRef.current = tasksAvailable;
  const sessionIdRef = useRef(null);
  if (!sessionIdRef.current) sessionIdRef.current = ibSessionId();
  const identityRef = useRef(null);
  if (!identityRef.current) identityRef.current = createRequestIdentity(sessionIdRef.current);
  const submittingRef = useRef(false);
  // A mic still recording or transcribing (server dictation): its words are on
  // the way, so Ask waits for them instead of sending what was typed so far.
  const dictationPending = useDictationPending();
  const dictationPendingRef = useRef(false);
  // Set from a reply's `answerClaude` ({ gapId, question, pasted, route, ids, forResponse,
  // exchange }). `question` is the owner's own typed composer text for that exchange, captured when he pressed Ask; null
  // for a choice, quick action or recent (text a model or the app wrote), for an ask with photos, and for pasted text
  // (it may be a customer's words). The answer's text never goes in. Cleared whenever another conversation is shown.
  const [answerClaude, setAnswerClaude] = useState(null);
  const answerSeqRef = useRef(0);
  const answerClaudeRef = useRef(null);
  answerClaudeRef.current = answerClaude;
  const dictationUsedRef = useRef(false); // a dictated chunk is in the message being composed
  const pastedRef = useRef(false); // text pasted or dropped into the message being composed
  dictationPendingRef.current = dictationPending;
  // Operator-facing lines for what this exchange ran.
  const [toolActivity, setToolActivity] = useState([]);
  // Knowledge searches that came back empty (payload knowledgeMisses):
  // offered as "add to knowledge gaps", saved only on the operator's tap.
  // Held here, not in the prompt, so closing the palette keeps each box's
  // request key and locked text.
  const knowledgeGaps = useKnowledgeGaps();
  const [conversationHistory, setConversationHistory] = useState([]);
  // Server-persisted thread id (GATE_IB_THREADS). Null = ephemeral/new chat;
  // the id is set from query responses and from resume-on-open.
  const [threadId, setThreadId] = useState(null);
  const threadIdRef = useRef(null);
  threadIdRef.current = threadId;
  // The bar's mics remount whenever the operator replaces the conversation (New chat, a thread
  // picked from History: at the pick, before it loads; a context change that clears it): a
  // recording or resend question from the old conversation never puts its words into the new
  // one's prompt. Words already in the prompt stay, typed or dictated (a pick keeps the prompt).
  // The automatic resume on open does not remount: it only fills in the conversation the bar
  // opened on, so a recording started meanwhile is for it (on a slow phone connection the resume
  // can land mid-recording).
  const [micEpoch, setMicEpoch] = useState(0);
  const renewMics = useCallback(() => setMicEpoch((n) => n + 1), []);
  // The thread tail seq this client last saw — sent with each query so the
  // server rejects an append that would interleave with another tab's.
  const threadSeqRef = useRef(null);
  const resumeAttemptedRef = useRef(false);
  // True from a deliberate History open (or a restored saved task) until the
  // first exchange lands: the first question tells the server the operator
  // chose this conversation, so the server's idle rule does not start a new one.
  // The server is the only authority on starting a new conversation: this palette
  // sends the thread it holds and obeys threadRolledOver on the reply.
  const threadReopenedRef = useRef(false);
  // Bumped by submit/"New chat" so a still-inflight resume or query response
  // can't clobber newer state (it only applies if the epoch is unchanged).
  const threadEpochRef = useRef(0);
  // True once /threads/latest answered 200 — the server gate is on. While
  // false the palette keeps the exact pre-thread ephemeral behavior
  // (conversation cleared on route/context change). The ref drives effects;
  // the state mirror drives rendering (the History affordance).
  const threadsAvailableRef = useRef(false);
  const [threadsAvailable, setThreadsAvailable] = useState(false);
  const markThreadsAvailable = useCallback((v) => {
    threadsAvailableRef.current = v;
    setThreadsAvailable(v);
  }, []);
  // Previous-conversations picker (lazy: the list is fetched on open).
  const [showThreads, setShowThreads] = useState(false);
  const [threads, setThreads] = useState([]);
  const [threadsLoading, setThreadsLoading] = useState(false);
  // A History read that failed is not an empty history: the last lists loaded
  // stay on screen with a retry, and a conversation that did not open says so.
  // historyFailed names the list that failed: { threads, tasks }.
  const [historyFailed, setHistoryFailed] = useState({});
  const [threadOpenError, setThreadOpenError] = useState(null);
  const historyLoadRef = useRef(0);
  const [attachments, setAttachments] = useState([]);
  const [attachmentsLoading, setAttachmentsLoading] = useState(false);
  useAskDraftHold(prompt, attachments.length, attachmentsLoading);
  // Why picked files did not attach (unreadable, or past the photo limit).
  const [attachmentNotice, setAttachmentNotice] = useState(null);
  const inputRef = useRef(null);
  const barRef = useRef(null);
  const attachmentConversionRef = useRef(0);
  const attachmentsLoadingRef = useRef(false);
  const location = useLocation();
  useAutoGrowTextarea(inputRef, prompt, composerMaxHeight);

  const ibPageData = useIntelligenceBarPageData();
  // The customer on screen, id only (never words): the server spells their name right when it hears
  // the mic. The mic's existing "Customer on this screen" section already uses this id; the wider
  // name list is added on the server.
  const dictationContext = ibPageData?.customer_id ? { customerId: String(ibPageData.customer_id) } : undefined;
  // The mic itself drops words spoken for another customer; an open invoice or lead it does not know, so it remounts.
  const micKey = [micEpoch, ibPageData?.invoice_id, ibPageData?.lead_id].join(":");
  const { notifyMutation, askSlot, closeRecordRef } = useIntelligenceBarActions();
  const context = detectContext(location.pathname, location.search, location.hash, user);

  const openPageSearch = () => { if (canFindPages) setNavigationOpen(true); };
  // The finder unmounts first (it hands focus back), and the box takes focus in
  // the same tap: an iPhone opens its keyboard only then.
  const focusBar = () => {
    flushSync(() => { setNavigationOpen(false); stayOpen(); });
    inputRef.current?.focus();
  };
  useImperativeHandle(ref, () => ({ open: focusBar, openNavigation: openPageSearch }), [canFindPages]);

  // Cmd/Ctrl+K is the page finder for every login. Before the staff session is
  // verified there is no destination list, so it does nothing.
  useEffect(() => {
    const handler = (e) => {
      if (e.defaultPrevented || !(e.metaKey || e.ctrlKey) || e.key !== "k") return;
      e.preventDefault();
      if (canFindPages) setNavigationOpen((prev) => !prev);
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [canFindPages]);

  // The box goes quiet when the operator presses outside it, once that press is
  // over: its lower rows fold then, and folding on the way down slid the page up
  // under the pointer, so the press missed its button. A scroll leaves it open.
  // Not on blur: an iPhone blurs the box on the way to its own buttons. The
  // dictation strip can sit outside the bar (DictationButton portals it) and
  // still belongs to it.
  useEffect(() => {
    if (!open) return undefined;
    const onPress = (e) => {
      clearTimeout(foldTimerRef.current);
      pressedOutsideRef.current = !barRef.current?.contains(e.target) && !e.target.closest?.('[data-focused-box-mic="true"]');
    };
    const onRelease = () => {
      if (pressedOutsideRef.current) foldTimerRef.current = setTimeout(() => setOpen(false), PRESS_SETTLE_MS);
    };
    const onScroll = () => { pressedOutsideRef.current = false; };
    const listeners = [["pointerdown", onPress], ["pointerup", onRelease], ["pointercancel", onScroll]];
    listeners.forEach(([name, run]) => document.addEventListener(name, run, true));
    return () => {
      clearTimeout(foldTimerRef.current);
      pressedOutsideRef.current = false;
      listeners.forEach(([name, run]) => document.removeEventListener(name, run, true));
    };
  }, [open]);

  const setAttachmentBusy = useCallback((busy) => {
    attachmentsLoadingRef.current = busy;
    setAttachmentsLoading(busy);
  }, []);

  const resetAttachments = useCallback(() => {
    attachmentConversionRef.current += 1;
    setAttachments([]);
    setAttachmentNotice(null);
    setAttachmentBusy(false);
  }, [setAttachmentBusy]);

  // The free "Send to Claude" beside Ask: no model call, nothing on the Ask path.
  // Admin-only endpoint: skip probing /admin/claude-ideas/status for technicians.
  const claudeIdea = useSendToClaudeIdea({
    open, disabled: isTechnician, prompt, attachments, attachmentsLoading, dictationPending, pastedRef, dictationUsedRef, pageData: ibPageData, route: location.pathname,
    onSent: () => {
      dictationUsedRef.current = false;
      pastedRef.current = false;
      setPrompt("");
      resetAttachments();
    },
    onRestore: setPrompt,
  });

  // With threads enabled, a context change no longer wipes the conversation
  // (operating-terminal scope, owner-ratified 2026-08-31): the thread
  // survives route changes — the server trims what reaches the model, and
  // tool availability is recalculated per request from the new context.
  // Gate off (or not yet probed): the exact pre-thread ephemeral behavior —
  // clear everything. Attachments stay per-message either way.
  useEffect(() => {
    threadEpochRef.current += 1;
    submittingRef.current = false;
    setLoading(false);
    setActiveTask(null);
    setChoices(null);
    // With threads on, the visible reply stays with the thread it belongs to:
    // clearing it would look like a new conversation while the next prompt
    // silently carried the previous exchange. It is cleared below only when
    // the thread itself is discarded.
    if (!threadsAvailableRef.current) setResponse(null);
    // Legacy threaded approvals have no task recovery. Keep their bound cards
    // until resolved. A task-backed card belongs to the task it came from
    // (activeTask is cleared just above) and is dropped here regardless of
    // whether the task-list probe has answered yet; the saved task keeps it.
    if (!threadsAvailableRef.current) setPendingActions([]);
    else setPendingActions(previous => previous.filter(action => !action.taskId));
    setToolActivity([]);
    // The gap prompts belong to the response: kept while a thread keeps it,
    // cleared below with it otherwise.
    if (!threadsAvailableRef.current) {
      // Unlike New chat/submit (deliberate detach — no re-resume), a
      // context-driven invalidation should let the next palette open retry
      // the resume probe; otherwise a route change during the inflight
      // probe disables resume for the component's lifetime.
      resumeAttemptedRef.current = false;
      setConversationHistory([]);
      setResponse(null);
      setAnswerClaude(null);
      setPendingActions([]);
      setToolActivity([]);
      knowledgeGaps.reset();
      // Detach any persisted thread too — /query evaluates the gate at call
      // time, so a threadId can exist even after the availability probe
      // failed; appending a fresh conversation to it would corrupt the
      // thread.
      setThreadId(null);
      threadSeqRef.current = null;
      renewMics();
    }
    resetAttachments();
  }, [location.pathname, location.search, context, ibPageData?.customer_id, ibPageData?.property_id, ibPageData?.estimate_id, ibPageData?.appointment_id, ibPageData?.product_id, ibPageData?.invoice_id, ibPageData?.lead_id, ibPageData?.viewed_date, resetAttachments, renewMics]);

  // Load a server thread into the palette (resume-on-open and the picker
  // share this). The automatic resume keeps the reply folded; the box offers
  // "Show last answer" and "New chat" so it never looks like a new chat while
  // sending the old history with the next prompt.
  // Holds a thread (or none, id null): its id, tail seq and reopened flag.
  // History open, the automatic resume, a loaded saved task and every query
  // reply set the held thread through here.
  const holdThread = useCallback((id, seq, reopened = false) => {
    setThreadId(id);
    threadSeqRef.current = Number.isInteger(seq) ? seq : null;
    threadReopenedRef.current = reopened;
  }, []);

  // deliberate: the operator picked this conversation (History); otherwise it
  // is the automatic resume.
  const hydrateThread = useCallback((thread, { deliberate = false } = {}) => {
    const hist = thread?.conversationHistory;
    if (!hist?.length) return false;
    setConversationHistory(hist);
    holdThread(thread.id, thread.lastSeq, deliberate);
    setPendingActions([]);
    setChoices(null);
    setToolActivity([]);
    knowledgeGaps.reset();
    // A thread from History is not the open task: its card (and Confirm
    // controls) must not stay attached above another conversation.
    setActiveTask(null);
    // The stuck-answer line or button belongs to the exchange that made it, never to a conversation opened here: two
    // answers can have the same text (the too-many-steps fallback is fixed), and the earlier question would go.
    setAnswerClaude(null);
    try { localStorage.removeItem(dismissedThreadKey()); } catch { /* storage unavailable */ }
    setQuestion(lastTurnText(hist, "user"));
    setResponse(lastTurnText(hist, "assistant"));
    return true;
  }, [holdThread]);

  // Picker: fetch the actor's recent threads (server-side actor-bound) and
  // this session's saved requests. 404/403 means the list is off for this
  // login (an empty list); any other failure keeps the last list and is shown.
  const loadThreads = useCallback(() => {
    if (isTechnician) {
      setThreads([]);
      setSavedTasks([]);
      setThreadsLoading(false);
      return;
    }
    const load = ++historyLoadRef.current;
    const current = () => historyLoadRef.current === load;
    const failed = (list, clear) => (err) => {
      if (!current()) return;
      if (err?.status === 404 || err?.status === 403) clear();
      else setHistoryFailed((was) => ({ ...was, [list]: true }));
    };
    setThreadsLoading(true);
    setHistoryFailed({});
    adminFetch("/admin/intelligence-bar/threads?limit=20")
      .then((data) => { if (current()) setThreads(Array.isArray(data?.threads) ? data.threads : []); })
      .catch(failed("threads", () => setThreads([])))
      .finally(() => { if (current()) setThreadsLoading(false); });
    adminFetch(`/admin/intelligence-bar/tasks?session_id=${encodeURIComponent(sessionIdRef.current)}`)
      .then(data => { if (current()) setSavedTasks(data.tasks || []); })
      .catch(failed("tasks", () => setSavedTasks([])));
  }, [isTechnician]);

  const toggleThreads = () => {
    const next = !showThreads;
    setShowThreads(next);
    setPanelOpen(true);
    setThreadOpenError(null);
    if (next) loadThreads();
  };

  // Picker: reopen a previous conversation. Deliberate like New chat —
  // invalidates any inflight resume/query so their late responses can't
  // clobber the chosen thread.
  const openThread = (id) => {
    threadEpochRef.current += 1;
    const epoch = threadEpochRef.current;
    // At the pick, not when the thread lands: a transcript that returns meanwhile must not reach
    // the prompt the picked thread keeps.
    renewMics();
    let reloading = false;
    setThreadsLoading(true);
    setThreadOpenError(null);
    adminFetch(`/admin/intelligence-bar/threads/${encodeURIComponent(id)}`)
      .then((data) => {
        if (threadEpochRef.current !== epoch) return;
        if (hydrateThread(data?.thread, { deliberate: true })) setShowThreads(false);
        else setThreadOpenError("That conversation has no saved messages.");
      })
      .catch((err) => {
        // Stay on the list either way. 404: gone (retention) or not this
        // login's, so the list is reloaded without it.
        if (threadEpochRef.current !== epoch) return;
        if (err?.status === 404) {
          setThreadOpenError("That conversation is no longer available.");
          reloading = true;
          loadThreads();
        } else setThreadOpenError("That conversation did not open. Try again.");
      })
      .finally(() => { if (!reloading) setThreadsLoading(false); });
  };

  // THE one place that starts a new conversation locally: New chat and a reply
  // the server flagged threadRolledOver both call it, so they cannot drift. It
  // is two named parts. clearConversationView: what is ON SCREEN from the old
  // conversation (cards, the open task, answer buttons, tool activity,
  // knowledge-gap prompts). releaseThread: what a request SERIALIZES (held
  // thread id and tail seq, the reopened flag, the history). Neither touches the
  // typed prompt or the answer on screen (callers decide), and neither cancels
  // anything on the server: a still-valid card stays in History.
  const clearConversationView = useCallback(() => {
    setPendingActions([]);
    setActiveTask(null);
    setChoices(null);
    setToolActivity([]);
    knowledgeGaps.reset();
  }, []);
  const releaseThread = useCallback(() => {
    setThreadId(null);
    threadSeqRef.current = null;
    threadReopenedRef.current = false;
    setConversationHistory([]);
  }, []);
  const startNewConversation = useCallback(() => {
    releaseThread();
    clearConversationView();
    renewMics();
  }, [releaseThread, clearConversationView, renewMics]);

  // A failed query shows its error. When the server rolled the request over (the
  // error body carries threadRolledOver, which this file's adminFetch keeps on err.details)
  // the old conversation's cards and task go too, but NOTHING a retry serializes
  // changes (thread, seq, history, reopened flag, prompt, request key), so the
  // retry is byte for byte the failed request. A successful retry then replays
  // the flag and the full reset runs.
  const showQueryError = useCallback((err) => {
    if (err.details?.threadRolledOver) clearConversationView();
    setResponse(`Error: ${err.message}`);
  }, [clearConversationView]);

  // Resume the latest server-persisted thread when the palette first opens
  // with no local history. 404 = threads not enabled — quietly stay
  // ephemeral (the pre-threads behavior).
  useEffect(() => {
    if (!open || isTechnician || resumeAttemptedRef.current || conversationHistory.length > 0) return;
    resumeAttemptedRef.current = true;
    const epoch = threadEpochRef.current;
    adminFetch("/admin/intelligence-bar/threads/latest")
      .then((data) => {
        markThreadsAvailable(true); // 200 = gate on (thread may be null)
        if (threadEpochRef.current !== epoch) return; // user submitted/cleared meanwhile
        let dismissedId = null;
        try { dismissedId = localStorage.getItem(dismissedThreadKey()); } catch { /* storage unavailable */ }
        if (data?.thread?.id && data.thread.id === dismissedId) return; // operator dismissed it with New chat
        hydrateThread(data?.thread);
      })
      .catch((err) => {
        // 404 = gate off, 403 = not an admin — definitive, stay ephemeral.
        // Anything else is transient (network/5xx): allow the next palette
        // open to retry the probe instead of losing resume for the
        // component's lifetime.
        if (err?.status !== 404 && err?.status !== 403) {
          resumeAttemptedRef.current = false;
        }
      });
  }, [open, isTechnician, conversationHistory.length]);

  // The query request for the thread this palette holds. thread_reopened marks a
  // History open or a restored saved task, so the server's idle rule keeps it.
  const queryPayloadFor = useCallback((q, selectedTarget, fromComposer = true) => ({
    prompt: q,
    conversationHistory,
    context,
    ...(selectedTarget ? { selected_target: selectedTarget } : {}),
    ...(threadId ? {
      thread_id: threadId,
      ...(Number.isInteger(threadSeqRef.current) ? { thread_seq: threadSeqRef.current } : {}),
      ...(threadReopenedRef.current ? { thread_reopened: true } : {}),
    } : {}),
    pageData: { ...ibPageData, route: location.pathname, search: location.search },
    ...(attachments.length
      ? { images: attachments.map(({ mediaType, data: d }) => ({ mediaType, data: d })) }
      : {}),
    ...(fromComposer && dictationUsedRef.current ? { dictation_used: true } : {}),
    ...(fromComposer && pastedRef.current ? { pasted_text: true } : {}),
  }), [conversationHistory, context, threadId, ibPageData, location.pathname, location.search, attachments]);

  // Applies a server reply to the conversation: the answer, its cards (added to
  // any card already on screen, deduplicated), the open task, tool activity,
  // knowledge-gap prompts and history. Shared by a query reply and a loaded
  // saved task. A reply the server flagged threadRolledOver started a new
  // conversation (its idle rule), with or without a new thread id, so the old
  // conversation's state goes first.
  const applyServerReply = useCallback((data, { fallbackTaskId = null, ask = null, reload = false } = {}) => {
    if (data.threadRolledOver) startNewConversation();
    const taskId = data.taskId || fallbackTaskId;
    setResponse(data.response);
    // A reloaded task (Refresh status) keeps the question and the send note of the exchange it already shows.
    const held = reload && taskId && answerClaudeRef.current?.taskId === taskId ? answerClaudeRef.current : null;
    setAnswerClaude(stuckAnswerFrom(data, { ask, held, taskId, exchange: held ? held.exchange : ++answerSeqRef.current }));
    // Each card's time left counts from here, however often the box folds and shows it again.
    const cards = (data.pendingActions || []).map(action => ({ ...action, taskId, receivedAt: Date.now() }));
    setPendingActions(previous => [...previous, ...cards.filter(action => !previous.some(old => old.id === action.id))]);
    setActiveTask(data.taskId ? { ...data, pendingActions: cards } : null);
    setToolActivity(Array.isArray(data.toolActivity) ? data.toolActivity : []);
    knowledgeGaps.load(data.knowledgeMisses, taskId);
    setConversationHistory(data.conversationHistory || []);
  }, [startNewConversation]);

  const submit = useCallback(
    async (text, selectedTarget) => {
      const q = (text || prompt).trim();
      const busy = [loading, submittingRef.current, attachmentsLoadingRef.current, dictationPendingRef.current].some(Boolean);
      if (!q || busy) return;
      submittingRef.current = true;
      // Always the thread this palette holds: the server alone decides whether
      // an idle thread starts a new conversation (threadRolledOver on the reply),
      // so a retry goes out byte for byte as first sent.
      const request = queryPayloadFor(q, selectedTarget, !text);
      // The owner's own typed (or dictated) words, page route and record ids for this exchange, read before the composer
      // clears. Only the composer's text counts: a tapped choice, quick action or recent is not what he wrote for this
      // answer, and photos can't go. Pasted text gets no answer button: it may be a customer's words, and those never
      // reach a Claude tab that can act (owner 2026-11-05).
      const ask = !text && !attachments.length && pastedRef.current !== true
        ? { question: q, pasted: false, route: location.pathname, ids: pickIds(ibPageData) }
        : null;
      threadEpochRef.current += 1; // invalidate any inflight thread resume
      const epoch = threadEpochRef.current;
      setShowThreads(false); // a query from the History view shows its answer
      setLoading(true);
      setResponse(null);
      setAnswerClaude(null);
      setChoices(null);
      setToolActivity([]);
      knowledgeGaps.reset();
      const earlier = { onScreen: Boolean(activeTask || pendingActions.length), question };
      setQuestion(q);
      setPanelOpen(true);

      // The request key outlives a dropped response: the same request
      // resubmitted replays the saved task instead of running it again.
      let answered = false;
      const identity = identityRef.current.begin(JSON.stringify(request));
      try {
        const data = await adminFetch("/admin/intelligence-bar/query", {
          method: "POST",
          body: JSON.stringify({ ...request, ...identity }),
        });
        identityRef.current.settle(identity);
        answered = true;
        // "New chat" (or a context reset) while the query was inflight —
        // drop the stale response instead of restoring the cleared thread.
        if (threadEpochRef.current === epoch) {
          applyServerReply(data, { ask });
          setChoices(Array.isArray(data.choices) ? data.choices.filter(choice => typeof choice === "string" && choice.trim()) : null);
          // The server states thread availability on every query, so a
          // RUNTIME gate change is reflected: off → detach and return to
          // ephemeral mode (the kill switch's promise); on → thread mode
          // even if the availability probe failed earlier. A reply with a
          // thread id attaches it; a reply that states availability but has
          // none means this exchange wasn't appended (another tab appended
          // first, the thread is gone, the best-effort write failed): detach
          // so the next exchange starts a fresh thread, not an interleaved one.
          if (data.threadId && data.threadsEnabled !== false) holdThread(data.threadId, data.threadSeq);
          else if (data.threadsEnabled !== undefined) holdThread(null);
          if (typeof data.threadsEnabled === "boolean") markThreadsAvailable(data.threadsEnabled);
        }
      } catch (err) {
        // Only a definitive 4xx answer settles the identity; a server failure
        // keeps the key so the retry replays the saved task (see ibSession).
        if (definitiveFailure(err)) {
          identityRef.current.settle(identity);
          answered = true;
        }
        if (threadEpochRef.current === epoch) {
          // The earlier request's cards are back on screen, so its question is too: a Confirm never sits under the words
          // of a request that failed. Those are still in the box.
          if (earlier.onScreen && !err.details?.threadRolledOver) setQuestion(earlier.question);
          showQueryError(err);
        }
      }
      if (threadEpochRef.current === epoch) {
        submittingRef.current = false;
        setLoading(false);
        // A failed request keeps its prompt and attachments so a retry is the
        // same request; only an answered one clears the composer.
        if (answered) {
          dictationUsedRef.current = false;
          pastedRef.current = false;
          setPrompt("");
          resetAttachments();
        }
      }
    },
    [prompt, loading, attachments, queryPayloadFor, applyServerReply, showQueryError, holdThread, resetAttachments, location.pathname, ibPageData, activeTask, pendingActions.length, question],
  );

  const refreshTask = async (id = activeTask?.taskId, operation, candidate, options) => {
    const silent = Boolean(options?.silent);
    if (!id || submittingRef.current) return;
    const epoch = silent ? options.epoch : ++threadEpochRef.current;
    if (epoch !== threadEpochRef.current) return;
    const isStale = () => threadEpochRef.current !== epoch
      || (silent && (submittingRef.current || Boolean(taskSyncRef.current.pending)));
    if (!silent) {
      submittingRef.current = true;
      setLoading(true);
      // Cleared when the refresh starts, like submit: a failed refresh must not
      // bring the old buttons back under its error.
      setChoices(null);
    }
    const held = { threadId: threadIdRef.current, activeTask: activeTaskRef.current, reopened: threadReopenedRef.current };
    try {
      const data = await adminFetch(operation ? `/admin/intelligence-bar/tasks/${encodeURIComponent(id)}/${operation}`
        : `/admin/intelligence-bar/tasks/${encodeURIComponent(id)}?session_id=${encodeURIComponent(sessionIdRef.current)}`,
      operation ? { method: 'POST', body: JSON.stringify({ session_id: sessionIdRef.current,
        ...(candidate ? { customer_id: candidate.customer_id } : {}) }) } : {});
      if (isStale()) return;
      if (silent) setChoices(null);
      // A loaded task replaces what is on screen, so its cards replace too.
      setPendingActions([]);
      applyServerReply(data, { fallbackTaskId: id, reload: true });
      // A request still waiting on its customer comes back without its question: keep the one shown only when it is this request's.
      setQuestion((shown) => lastTurnText(data.conversationHistory, "user") || (held.activeTask?.taskId === id ? shown : null));
      holdThread(data.threadId || null, data.threadSeq, taskLoadReopens(data, held, operation));
      if (!silent) setShowThreads(false);
    } catch (err) {
      if (!isStale()) setResponse(`Status unavailable: ${err.message}`);
    } finally {
      if (!silent && threadEpochRef.current === epoch) { submittingRef.current = false; setLoading(false); }
    }
  };

  // Silent post-resolution task sync: keeps PendingActionsCard mounted (no
  // loading=true) and leaves threadEpochRef intact so sibling cards in flight
  // preserve their state, receipts and follow-ups. Overlapping calls coalesce.
  const reconcileTask = async (id, epoch) => {
    if (!id || epoch !== threadEpochRef.current) return;
    if (taskSyncRef.current.inFlight) {
      taskSyncRef.current.pending = { id, epoch };
      return;
    }
    taskSyncRef.current.inFlight = true;
    let current = { id, epoch };
    try {
      while (current) {
        taskSyncRef.current.pending = null;
        if (current.epoch !== threadEpochRef.current || submittingRef.current) break;
        await refreshTask(current.id, null, null, { silent: true, epoch: current.epoch });
        current = taskSyncRef.current.pending;
      }
    } finally {
      taskSyncRef.current.inFlight = false;
      taskSyncRef.current.pending = null;
    }
  };

  const saveKnowledgeGap = (question, requestKey) => adminFetch("/admin/intelligence-bar/knowledge-gap", {
    method: "POST",
    body: JSON.stringify({ question, request_key: requestKey }),
  });

  const actionEpoch = threadEpochRef.current;
  const activeTaskId = activeTask?.taskId;
  const onActionResolved = (action, decision, body) => {
    if (body?.outcome === 'awaiting_approval') return;
    if (body?.success && body?.result?.verification?.persisted) {
      notifyMutation?.({ id: action.id, customer_id: body.result.customer_id,
        product_id: body.result.verification.product_id, estimate_id: body.result.estimate_id,
        domain: body.result.verification.product_id ? 'inventory' : body.result.estimate_id ? 'estimate' : undefined });
    }
    // A retained legacy card still needs its receipt after navigation. Mapping
    // by ID cannot restore a card removed by Clear or task-context isolation.
    setPendingActions(previous => previous.map(item => item.id === action.id
      ? { ...item, receipt: body, resolvedStatus: decision === 'cancel' && (body.cancelled || body.outcome === 'canceled') ? 'cancelled' : undefined } : item));
    if (threadEpochRef.current !== actionEpoch) return;
    setActiveTask(task => retainTaskReceipt(task, action, decision, body));
    if (activeTaskId) void reconcileTask(activeTaskId, actionEpoch);
  };
  // A tap is the operator's next message: the same submit a typed prompt
  // takes (same thread, task and request key). The text also goes into the
  // composer, so a failed request keeps it for a retry like typed text.
  const chooseAnswer = (label) => { setPrompt(label); submit(label); };
  const choicesDisabled = loading || attachmentsLoading || dictationPending;
  const hasAnswer = Boolean(response || pendingActions.length > 0);
  // Never beside a confirmation card or a receipt, whichever request made it:
  // a legacy card retained across requests (pendingActions) or the open
  // task's cards and receipts. The server only knows this turn's cards.
  // The stuck-answer line or button: only beside the answer it was made for, and only while the status allows it.
  // Never beside a card or a receipt, for the same reason as the choices.
  const cardsShown = Boolean(pendingActions.length || activeTask?.pendingActions?.length || activeTask?.receipts?.length);
  const shownAnswerClaude = claudeIdea.enabled && answerClaude && answerClaude.forResponse === response && !loading && !cardsShown ? answerClaude : null;
  const shownChoices = cardsShown ? null : choices;
  const answerSend = useSendAnswerToClaude({ exchange: answerClaude?.exchange });
  const taskCard = <IntelligenceTaskCard task={activeTask}
    onSelectTarget={candidate => refreshTask(activeTask?.taskId, 'select-target', candidate)}
    onRefresh={() => refreshTask()} onContinue={() => refreshTask(activeTask?.taskId, 'resume')} onResolved={onActionResolved} variant="light" />;
  const taskHistory = savedTasks.length > 0 && <div style={{ marginBottom: 12 }}>
    <div style={{ fontSize: 14, marginBottom: 8 }}>Saved requests — clearing a chat does not cancel actions</div>
    {savedTasks.map(task => <button key={task.id} type="button" onClick={() => refreshTask(task.id)}
      style={{ display: 'block', width: '100%', minHeight: 44, padding: 8, textAlign: 'left', fontSize: 14 }}>
      {task.target?.target?.label || 'Platform request'} · {task.state.replaceAll('_', ' ')}
    </button>)}
  </div>;

  useEffect(() => {
    if (!open || isTechnician) return;
    adminFetch(`/admin/intelligence-bar/tasks?session_id=${encodeURIComponent(sessionIdRef.current)}`)
      .then(data => { setTasksAvailable(true); setSavedTasks(data.tasks || []); })
      .catch(() => setTasksAvailable(false));
  }, [open, isTechnician]);

  const addAttachments = useCallback(
    async (files) => {
      const conversionId = attachmentConversionRef.current + 1;
      attachmentConversionRef.current = conversionId;
      setAttachmentBusy(true);
      setAttachmentNotice(null);
      try {
        const { parts, failed, skipped } = await filesToImageParts(files, attachments.length);
        if (attachmentConversionRef.current === conversionId) {
          if (parts.length) setAttachments((prev) => [...prev, ...parts].slice(0, MAX_ATTACHMENTS));
          setAttachmentNotice(attachmentProblem(failed, skipped));
        }
      } finally {
        if (attachmentConversionRef.current === conversionId) {
          setAttachmentBusy(false);
        }
      }
    },
    [attachments.length, setAttachmentBusy],
  );

  const removeAttachment = useCallback((index) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const handleKeyDown = (e) => {
    // isComposing / keyCode 229 is the Enter that confirms an IME
    // (Japanese/Chinese/Korean, etc.) candidate — it must never submit.
    const composing = e.nativeEvent?.isComposing || e.keyCode === 229;
    if (e.key === "Enter" && !e.shiftKey && !composing) {
      e.preventDefault();
      submit();
    }
    // Shift+Enter falls through unhandled — the textarea's own default
    // behavior inserts a newline.
  };

  const clear = () => {
    // "New chat": drops the local view AND detaches from the persisted
    // thread — the next query starts a fresh thread (old ones remain until
    // retention). The dismissed id is remembered so a reload doesn't
    // resurrect the conversation the operator just cleared.
    if (threadId) {
      try { localStorage.setItem(dismissedThreadKey(), threadId); } catch { /* storage unavailable */ }
    }
    threadEpochRef.current += 1; // invalidate any inflight thread resume
    submittingRef.current = false;
    setLoading(false);
    startNewConversation();
    setResponse(null);
    setAnswerClaude(null);
    dictationUsedRef.current = false;
    pastedRef.current = false;
    setPrompt("");
    setPanelOpen(false);
    setShowThreads(false);
    resetAttachments();
  };

  // Clearing the composer removes any dictated or pasted content so the next
  // freshly typed message does not carry stale provenance flags.
  const onPromptChange = useCallback((value) => {
    if (!value.trim()) {
      dictationUsedRef.current = false;
      pastedRef.current = false;
    }
    setPrompt(value);
  }, []);

  // Merge each dictation transcript chunk into the input, space-separated.
  // The server reads the whole question for dictated amounts when
  // any dictation went into it; the flag is all it needs.
  const appendTranscript = useCallback((text) => {
    if (!text) return;
    dictationUsedRef.current = true;
    setPrompt((prev) => (prev ? `${prev.trimEnd()} ${text}` : text));
  }, []);

  // Text pasted or dropped into the message (a customer's email or text, say) is not all the
  // operator's own words; the server then shows a card for every write.
  const notePastedText = useCallback((e) => {
    if ((e.clipboardData || e.dataTransfer)?.getData("text/plain")) pastedRef.current = true;
  }, []);

  const fold = () => { setPanelOpen(false); setShowThreads(false); };
  // A followed answer link also closes the customer record open over the page: it would cover the page the link opened.
  const followLink = () => { fold(); closeRecordRef?.current?.(); };
  // Escape folds the answer and leaves the box. An open customer record under
  // it stays open (data-modal-escape-owned, see useModalFocus).
  const onBarKeyDown = (e) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    fold();
    setOpen(false);
    document.activeElement?.blur?.();
  };
  // Keyboard users leave with Tab; a press outside is handled above.
  const onBarBlur = (e) => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && !pressedOutsideRef.current) setOpen(false);
  };

  const inUse = open || Boolean(prompt.trim()) || attachments.length > 0 || attachmentsLoading;
  const panelShown = panelOpen && (loading || showThreads || hasAnswer);
  const bar = (
    <section ref={barRef} aria-label="Ask Waves" data-modal-escape-owned="true" {...hold}
      className={`ask-bar${inUse ? " ask-bar--active" : ""}`}
      onFocus={stayOpen} onBlur={onBarBlur} onKeyDown={onBarKeyDown}>
      {attachments.length > 0 && <AttachmentStrip attachments={attachments} onRemove={removeAttachment} />}
      <div className="ask-bar__line">
        <textarea
          data-own-mic="true"
          ref={inputRef}
          rows={1}
          className="ask-bar__input"
          aria-label="Ask Waves AI"
          value={prompt}
          onChange={(e) => onPromptChange(e.target.value)}
          onKeyDown={handleKeyDown}
          onPaste={notePastedText}
          onDrop={notePastedText}
          placeholder={panelShown ? "Ask a follow-up" : "Ask Waves"}
          enterKeyHint="send"
        />
        {!loading && (
          <AskBarTools open={open} shown={inUse} hasText={Boolean(prompt.trim())} busy={choicesDisabled} attaching={attachmentsLoading}
            addAttachments={addAttachments} onSend={() => submit()}>
            <DictationButton
              key={micKey}
              onAppend={appendTranscript}
              title="Tap to talk"
              size={38}
              dictationContext={dictationContext}
              resendWanted={PROMPT_TAKES_WORDS}
            />
          </AskBarTools>
        )}
      </div>
      {attachmentsLoading && <div role="status" className="ask-bar__note">Attaching…</div>}
      {attachmentNotice && <div role="status" className="ask-bar__note">{attachmentNotice}</div>}
      {claudeIdea.enabled && (Boolean(prompt.trim()) || claudeIdea.note) && (
        <div className="ask-bar__note">
          {prompt.trim() && <SendToClaudeButton claude={claudeIdea} hidden={loading} />}
          <SendToClaudeNote claude={claudeIdea} showHelp={Boolean(prompt.trim())} />
        </div>
      )}
      <VoiceWaiting off={[!open, isTechnician, loading, showThreads]} currentTask={activeTask} onResolved={onActionResolved} />
      {panelShown && (
        <AskBarPanel title={showThreads ? "Previous conversations" : question} loading={loading} onFold={fold}>
          {showThreads ? <>
            {taskHistory}
            <ThreadList threads={threads} loading={threadsLoading} failed={historyFailed} openError={threadOpenError}
              onRetry={loadThreads} onOpen={openThread} />
          </> : <>
            {taskCard}
            <IntelligenceResponse response={response} activity={toolActivity} task={activeTask} onNavigate={followLink} />
            <ChoiceButtons choices={shownChoices} onChoose={chooseAnswer} disabled={choicesDisabled} />
            {!activeTask && <PendingActionsCard actions={pendingActions} variant="light" onResolved={onActionResolved} />}
            <KnowledgeGapPrompt gaps={knowledgeGaps.gaps} update={knowledgeGaps.update} save={saveKnowledgeGap} variant="light" />
            {shownAnswerClaude && <SendAnswerToClaude answer={shownAnswerClaude} claude={answerSend} />}
          </>}
        </AskBarPanel>
      )}
      {(open || panelShown) && (
        <AskBarLinks loading={loading} hasAnswer={hasAnswer} attached={Boolean(threadId || conversationHistory.length)} panelShown={panelShown} showThreads={showThreads}
          canHistory={threadsAvailable || tasksAvailable} onShow={() => setPanelOpen(true)} onHistory={toggleThreads} onNew={clear} />
      )}
    </section>
  );
  return <>
    {navigationOpen && canFindPages && (
      <AdminPageFinder onClose={() => setNavigationOpen(false)} onNavigate={onNavigate} onAsk={focusBar} />
    )}
    {askSlot ? createPortal(bar, askSlot) : bar}
  </>;
}

// The yellow buttons inside the box: a plus for photos, and Talk until there is
// something to send. The mic is hidden, not removed: words can land while it
// still records. On a phone or tablet the plus offers the camera or the photo
// library, in a row inside the box; a computer goes straight to its files.
function AskBarTools({ open, shown, hasText, busy, attaching, addAttachments, onSend, children }) {
  const fileInputRef = useRef(null);
  const cameraInputRef = useRef(null);
  const [choosing, setChoosing] = useState(false);
  useEffect(() => { if (!open) setChoosing(false); }, [open]);
  const pick = (inputRef) => { setChoosing(false); inputRef.current?.click(); };
  const onPlus = () => (window.matchMedia?.("(pointer: fine)").matches ? pick(fileInputRef) : setChoosing(!choosing));
  const onFiles = (e) => { addAttachments(e.target.files); e.target.value = ""; };
  // Keeps the phone keyboard up while a button is pressed.
  const keepFocus = (e) => e.preventDefault();
  return <>
    <div className="ask-bar__tools" hidden={!shown} onMouseDown={keepFocus}>
      <button type="button" className="ui-mic u-focus-ring" style={{ "--mic-size": "38px" }} disabled={attaching}
        title="Add a photo" aria-label="Add a photo" aria-expanded={choosing} onClick={onPlus}>
        <Plus size={22} aria-hidden />
      </button>
      <input ref={fileInputRef} type="file" accept="image/*" multiple hidden onChange={onFiles} />
      <input ref={cameraInputRef} type="file" accept="image/*" capture="environment" hidden onChange={onFiles} />
      <span className="ask-bar__mic" hidden={hasText}>{children}</span>
      {hasText && (
        <button type="button" className="ui-mic u-focus-ring" style={{ "--mic-size": "38px" }} disabled={busy}
          title="Ask" aria-label="Ask" onClick={onSend}>
          <ArrowUp size={20} aria-hidden />
        </button>
      )}
    </div>
    {choosing && (
      <div className="ask-bar__pick" role="group" aria-label="Add a photo" onMouseDown={keepFocus}>
        <button type="button" className="ask-bar__quiet u-focus-ring" onClick={() => pick(cameraInputRef)}><Camera size={20} aria-hidden />Take photo</button>
        <button type="button" className="ask-bar__quiet u-focus-ring" onClick={() => pick(fileInputRef)}><Image size={20} aria-hidden />Photo library</button>
      </div>
    )}
  </>;
}

// What unfolds under the box. `admin-palette-dialog` gives the legacy inline
// colors inside it their dark theme (admin-dark.css).
function AskBarPanel({ title, loading, onFold, children }) {
  return (
    <div className="ask-bar__panel admin-palette-dialog" aria-live="polite">
      <div className="ask-bar__title">
        <span>{title}</span>
        {!loading && (
          <button type="button" className="ask-bar__quiet u-focus-ring" aria-label="Close answer" onClick={onFold}><X size={20} aria-hidden /></button>
        )}
      </div>
      {loading ? <div role="status" aria-label="Thinking" className="ask-bar__wait"><i /><i /><i /></div> : children}
    </div>
  );
}

// While a question runs, New chat is how to leave it. It also stays while an old
// conversation is attached with no answer on screen: the next question continues it.
function AskBarLinks({ loading, hasAnswer, attached, panelShown, showThreads, canHistory, onShow, onHistory, onNew }) {
  const canLeave = loading || hasAnswer || attached;
  if (!canLeave && !canHistory) return null;
  return (
    <div className="ask-bar__links">
      {hasAnswer && !panelShown && !loading && <button type="button" className="ask-bar__quiet u-focus-ring" onClick={onShow}>Show last answer</button>}
      {canHistory && !loading && <button type="button" className="ask-bar__quiet u-focus-ring" onClick={onHistory}>{showThreads ? "Back" : "History"}</button>}
      {canLeave && <button type="button" className="ask-bar__quiet u-focus-ring" onClick={onNew}>New chat</button>}
    </div>
  );
}

function IntelligenceResponse({ response, activity, task, onNavigate }) {
  const hasActions = task && (task.pendingActions?.length || task.receipts?.length);
  const prose = <div style={{ fontSize: 14, lineHeight: 1.65, color: '#27272A' }}>{renderMarkdown(response, onNavigate)}</div>;
  // A failure is never folded away under an earlier request's card.
  const plain = !hasActions || /^(Error|Status unavailable): /.test(response || "");
  return <>
    {plain && prose}
    {(hasActions || activity.length > 0) && <details style={{ marginTop: 12, fontSize: 14, color: '#52525B' }}>
      <summary style={{ minHeight: 44, cursor: 'pointer', paddingTop: 8 }}>Execution details</summary>
      <ToolActivityList items={activity} variant="light" />
      {!plain && prose}
    </details>}
  </>;
}

// Tap-to-answer buttons under the reply that asked "which value?". A tap
// sends exactly the text on the button as the operator's next message (there
// is no other text behind a button); it confirms
// nothing (a write is confirmed on its card). One tap answers: submit takes
// one request at a time, and starting it removes this set.
function ChoiceButtons({ choices, onChoose, disabled: locked }) {
  if (!choices?.length) return null;
  return (
    <div role="group" aria-label="Answer choices" style={{ display: "grid", gridTemplateColumns: choices.length > 1 ? "repeat(2, minmax(0, 1fr))" : "1fr", gap: 8, margin: "12px 0" }}>
      {choices.map((label) => (
        <button
          key={label}
          type="button"
          disabled={locked}
          onClick={() => onChoose(label)}
          style={{
            ...submitButtonStyle,
            padding: "8px 12px",
            borderRadius: 8,
            overflowWrap: "anywhere",
            fontFamily: "'Roboto', system-ui, sans-serif",
            cursor: locked ? "default" : "pointer",
            opacity: locked ? 0.6 : 1,
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

// What to tell the operator about picked files that did not attach; null
// when every file attached.
function attachmentProblem(failed, skipped) {
  const notes = [];
  if (failed.length === 1) {
    notes.push(`${failed[0]} could not be attached because it is not a readable image. Attach a JPG or PNG, or a screenshot of it.`);
  } else if (failed.length) {
    notes.push(`${failed.length} files could not be attached because they are not readable images. Attach JPGs or PNGs, or screenshots of them.`);
  }
  if (skipped) {
    notes.push(`A question can carry ${MAX_ATTACHMENTS} photos; ${skipped} ${skipped === 1 ? "was" : "were"} not added.`);
  }
  return notes.length ? notes.join(" ") : null;
}

// Thumbnail strip for attached photos, with per-item remove.
function AttachmentStrip({ attachments, onRemove }) {
  return (
    <div
      style={{
        display: "flex",
        flexWrap: "wrap",
        gap: 8,
        padding: "12px 12px 0",
      }}
    >
      {attachments.map((a, i) => (
        <div
          key={i}
          style={{
            position: "relative",
            width: 52,
            height: 52,
            borderRadius: 8,
            overflow: "hidden",
            border: "1px solid var(--border-default)",
          }}
        >
          <img
            src={a.previewUrl}
            alt={a.name}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
          <button
            type="button"
            className="admin-palette-attachment-remove"
            onClick={() => onRemove(i)}
            title="Remove"
            aria-label={`Remove ${a.name}`}
            style={{
              position: "absolute",
              top: 2,
              right: 2,
              width: 44,
              height: 44,
              borderRadius: "50%",
              border: "none",
              background: "rgba(255,255,255,0.92)",
              color: "#18181B",
              fontSize: 14,
              lineHeight: 1,
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: 0,
            }}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

// Previous-conversations picker rows.
// A failed list read (failed: { threads, tasks }) or open (openError) is said
// above the rows and never shown as an empty history.
function ThreadList({ threads, loading, failed, openError, onRetry, onOpen }) {
  const textColor = "#18181B";
  const mutedColor = "#71717A";
  const padding = "14px 0";
  const failedText = failed.threads && failed.tasks ? "History is temporarily unavailable."
    : failed.threads ? "Previous conversations are temporarily unavailable."
      : failed.tasks ? "Saved requests are temporarily unavailable." : null;
  const notice = (failedText || openError) && (
    <div role="status" style={{ padding, fontSize: 14, color: textColor }}>
      {openError && <div>{openError}</div>}
      {failedText && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <span>{failedText}{failed.threads && threads.length ? " This list may be out of date." : ""}</span>
          <button
            type="button"
            onClick={onRetry}
            style={{
              minHeight: 44,
              padding: "8px 12px",
              background: "transparent",
              border: `1px solid ${D.border}`,
              borderRadius: 8,
              color: textColor,
              fontSize: 14,
              cursor: "pointer",
            }}
          >
            Retry
          </button>
        </div>
      )}
    </div>
  );
  if (loading && threads.length === 0) {
    return (
      <>
        {notice}
        <div style={{ padding, fontSize: 14, color: mutedColor }}>
          Loading…
        </div>
      </>
    );
  }
  if (threads.length === 0) {
    return (
      <>
        {notice}
        {!failed.threads && (
          <div style={{ padding, fontSize: 14, color: mutedColor }}>
            No previous conversations yet.
          </div>
        )}
      </>
    );
  }
  return <>{notice}{threads.map((t) => {
    const when = t.last_active_at
      ? formatETDateTime(t.last_active_at, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
      : "";
    const where = CONTEXT_LABELS[t.context] || t.context || "";
    return (
      <button
        key={t.id}
        onClick={() => onOpen(t.id)}
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "stretch",
          justifyContent: "space-between",
          gap: 3,
          width: "100%",
          padding: "12px 0",
          minHeight: 52,
          background: "transparent",
          border: "none",
          borderBottom: "0.5px solid #E4E4E7",
          cursor: "pointer",
          textAlign: "left",
          fontFamily: "Roboto, Arial, sans-serif",
        }}
      >
        <span
          style={{
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 14,
            color: textColor,
          }}
        >
          {t.title || "Conversation"}
        </span>
        <span style={{ fontSize: 14, color: mutedColor, whiteSpace: "nowrap" }}>
          {where}{where && when ? " · " : ""}{when}
        </span>
      </button>
    );
  })}</>;
}

export default forwardRef(GlobalCommandPalette);
