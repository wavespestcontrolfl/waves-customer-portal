// admin-ui-standard: v1
import {
  useCustomerSms,
  openEstimateMessages,
} from "../../components/admin/customer360/CustomerSmsPanel";
import { CompactStatSummary, CompactStatItem } from "../../components/admin/CompactStatSummary";
// client/src/pages/admin/EstimatesPageV2.jsx
// Monochrome V2 of EstimatePage. Strict 1:1 on data, endpoints, behavior:
//   - GET   /admin/estimates
//   - PATCH /admin/estimates/:id            (isPriority, status, declineReason)
//   - POST  /admin/estimates/:id/send
//   - POST  /admin/estimates/:id/follow-up
//   - POST  /admin/estimates/:id/mark-accepted
//   - POST  /admin/estimates/:id/call-outcome  (a Call today row's outcome tap)
// Scope (post PR #5c):
//   PR #5a → tab chrome + Pipeline tab (stats bar + filter pills + list rows)
//   PR #5b → Create Estimate tab now renders EstimateToolViewV2 (monochrome
//            estimator — same endpoints/state/pricing as V1)
//   PR #5c → FollowUpModalV2 + DeclineModalV2 replace V1 modals (Dialog
//            primitive, danger variant on Mark-as-Lost)
// Leads / Pricing Logic tabs still render V1 panels.
import React, {
  Suspense,
  useState,
  useEffect,
  useCallback,
  useMemo,
  useRef,
} from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { useSearchParams, useNavigate } from "react-router-dom";
import { cleanSearchInput, matchesRecordQuery, tokenizeSearch } from "@search-query";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useIntelligenceBarActions } from "../../hooks/useIntelligenceBarPageData";
import {
  STATUS_CONFIG,
  canSendEstimate,
  classifyEstimateForPipeline,
  detectCompetitor,
} from "./EstimatePage";
import { LeadsSection } from "./LeadsTabs";
import { useKeepLastList } from "../../hooks/usePhoneListReturn";
import { readLastList } from "../../lib/adminReadCache";
import RowActionsMenu from "../../components/admin/RowActionsMenu";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import { MobileActionScope } from "../../components/admin/AdminMobileActionSlot";
const EstimateToolViewV2 = lazyPanel(() => import("./EstimateToolViewV2"));
const AcceptedEstimateDialog = lazyPanel(
  () => import("../../components/admin/AcceptedEstimateDialog"),
  { dialog: "Accepted estimate" },
);
import {
  EstimateSendProvider,
  useEstimateSend,
} from "../../components/admin/EstimateSendDialog";
import CustomerEstimatesPanel from "./CustomerEstimatesPanel";
import ServiceOutlineComposerModal from "../../components/admin/ServiceOutlineComposerModal";
import {
  isFollowUpOverdueEstimate,
  isGoingColdEstimate,
  isPickReasonEstimate,
  isSentGroupEstimate,
} from "./PipelineAnalytics";
// The Call today rule's one home, shared with the 9 AM push.
import {
  CALL_OUTCOMES,
  STILL_DECIDING_HELP,
  isCallableEstimate,
  isCallTodayEstimate,
} from "@estimate-call-today";
import { etDateString, formatETDate, formatETTime } from "../../lib/timezone";
import {
  FollowUpModalV2,
  DeclineModalV2,
  ExtendEstimateModalV2,
} from "../../components/admin/EstimateModalsV2";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Dialog,
  DialogBody,
  DialogHeader,
  DialogTitle,
  UiSurface,
  cn,
  useConfirmDialog,
} from "../../components/ui";
import {
  Flag,
  Users,
  Bot,
  Phone,
  MessageSquare,
  Send,
  FilePlus2,
  Check,
  X,
  ArrowLeft,
  Plus,
  Trash2,
  CalendarCheck,
  ExternalLink,
  FileText,
  Link as LinkIcon,
  DollarSign,
  Pencil,
} from "lucide-react";
import { GmailMark, WavesMark } from "../../components/admin/brandMarks";
import EstimateSoldByRow from "../../components/admin/EstimateSoldByRow";
import {
  EDIT_REFUSED_SOURCES,
  ScheduleEstimateDialog,
  acceptedEstimateMenuItem,
  archiveMenuItem,
  canMarkEstimateLost,
  canScheduleEstimate,
  estimateDocumentMenuItems,
  estimateOptionMenuItems,
  isOpenPlanStartQuote,
  markLostMenuItem,
  priorityMenuItem,
  scheduleMenuItem,
  useEstimateToggles,
} from "./estimateRowActions";
import { canFollowUp, estimateStage, isOpenEstimate, isOutWithCustomer } from "./quotes/quote-people";
import QuotesDashboard from "./quotes/QuotesDashboard";
import { estimateListWords, estimateSearchFinds, readEstimateSearch } from "./quotes/estimateSearch";
const API_BASE = import.meta.env.VITE_API_URL || "/api";
function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      let serverMsg = "";
      try {
        const body = await r.clone().json();
        serverMsg = body?.error || "";
      } catch {
        try {
          serverMsg = await r.text();
        } catch {
          /* ignore */
        }
      }
      throw new Error(serverMsg || `HTTP ${r.status}`);
    }
    return r.json();
  });
}
function mergeEstimateRows(...lists) {
  const byId = new Map();
  for (const list of lists) {
    for (const estimate of list || []) {
      if (estimate?.id && !byId.has(estimate.id))
        byId.set(estimate.id, estimate);
    }
  }
  return Array.from(byId.values());
}
function isPipelineVisibleQuote(e) {
  if (!e) return false;
  if (e.status !== "expired") return true;
  return Boolean(e.sentAt || e.viewedAt);
}

function estimatePipelineFetchPaths(filter, selectedQuote) {
  if (selectedQuote) return [`/admin/estimates?selectedQuote=${encodeURIComponent(selectedQuote)}&archived=all&limit=1&pricingRisk=1`];
  // limit=all → server-side ESTIMATE_LIST_LIMIT cap. The Open chart
  // counts every open estimate from this list, so a numeric page-size here would
  // silently undercount once the table outgrows it.
  const base = `limit=all&pricingRisk=1`;
  if (filter === "archived") {
    return [`/admin/estimates?archived=only&${base}`];
  }
  return [
    `/admin/estimates?sentOnly=1&${base}`,
    `/admin/estimates?status=draft&${base}`,
    `/admin/estimates?status=viewed&${base}`,
    `/admin/estimates?status=expired&${base}`,
  ];
}
async function fetchEstimatePipelineRows(filter, selectedQuote) {
  const responses = await Promise.all(
    estimatePipelineFetchPaths(filter, selectedQuote).map((path) => adminFetch(path)),
  );
  const merged = mergeEstimateRows(...responses.map((d) => d.estimates || []));
  const rows = selectedQuote
    ? merged.filter((e) => String(e.id) === selectedQuote)
    : filter === "archived"
      ? merged
      : merged.filter(isPipelineVisibleQuote);
  return {
    rows,
    // Any capped page means the pipeline list (and its KPIs) is incomplete.
    truncated: responses.some((d) => d?.truncated),
  };
}

// The rows Leads and the Open chart on the Dashboard tab count: the open pipeline plus archived wins (won = won forever).
async function fetchEstimateAnalyticsRows() {
  const [pipeline, archivedAccepted = {}] = await Promise.all([
    fetchEstimatePipelineRows("all"),
    adminFetch("/admin/estimates?archived=only&status=accepted&limit=all"),
  ]);
  return {
    rows: mergeEstimateRows(pipeline.rows, archivedAccepted.estimates || []),
    truncated: !!pipeline.truncated || !!archivedAccepted.truncated,
  };
}

const CALL_LIST_MATCHERS = {
  call_today: (e) => isCallTodayEstimate(e),
  awaiting_approval: (e) => isAwaitingApprovalEstimate(e),
  pick_reason: (e) => isPickReasonEstimate(e),
};
// The lists a link may open: the approval and unsent-draft bells, and the rows of Open on the Dashboard tab.
const LINKED_LISTS = ["awaiting_approval", "drafts", "call_today", "follow_up_overdue", "going_cold"];
function readLinkedEstimateFilter(searchParams) {
  if (searchParams.get("view") === "call_today") return "call_today";
  const list = searchParams.get("filter");
  return LINKED_LISTS.includes(list) ? list : null;
}
function estimateDollarTotal(estimate) {
  const candidates = [
    estimate?.annualTotal,
    estimate?.onetimeTotal,
    Number(estimate?.monthlyTotal) > 0 ? Number(estimate.monthlyTotal) * 12 : 0,
  ];
  for (const val of candidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}
function DraftsTriageBanner({ filter, rows }) {
  if (filter !== "drafts") return null;
  const draftRows = (rows || []).filter(
    (e) => !e.archivedAt && (e.status === "draft" || e.status === "send_failed"),
  );
  if (draftRows.length === 0) return null;
  const totalDollars = draftRows.reduce(
    (sum, e) => sum + estimateDollarTotal(e),
    0,
  );
  const count = draftRows.length;
  const moneyText =
    totalDollars > 0
      ? ` · $${Math.round(totalDollars).toLocaleString("en-US")} waiting`
      : "";
  return (
    <div
      role="status"
      data-testid="drafts-triage-banner"
      className="mb-3 px-3 py-2 rounded-sm border-hairline border-zinc-300 bg-zinc-50 text-ui-body text-ink-secondary"
    >
      {count} unsent {count === 1 ? "draft" : "drafts"}
      {moneyText}. Send or delete to clear.
    </div>
  );
}
async function deleteDraftEstimate({ estimate, actionLocks, performDelete, onDeleted, confirm, notify }) {
  if (
    !(await confirm(
      `Delete draft estimate for ${estimate.customerName || "this customer"}?\n\nThis is permanent.`,
      { confirmLabel: "Delete draft" },
    ))
  ) {
    return;
  }
  const lockKey = `delete:${estimate.id}`;
  if (!actionLocks.enter(lockKey)) return;
  try {
    await performDelete();
    onDeleted?.();
  } catch (err) {
    notify({ error: true, text: "Delete failed: " + err.message });
  } finally {
    actionLocks.leave(lockKey);
  }
}
// What a row action came to, in place of the browser's alert: { text, error }. It scrolls into view, as on Leads.
function ActionNotice({ notice }) {
  const ref = useRef(null);
  useEffect(() => {
    if (notice) ref.current?.scrollIntoView?.({ block: "nearest" });
  }, [notice]);
  if (!notice) return null;
  return (
    <div ref={ref} className="mb-3 scroll-mt-20 whitespace-pre-line">
      <ActionFeedback error={notice.error}>{notice.text}</ActionFeedback>
    </div>
  );
}
// The menus offer this on live sent or viewed quotes only: an archived quote's link no longer opens, and a quote
// without a token has no customer link (/estimate/<id> 404s for customers).
async function copyEstimateLink(estimate, notify) {
  if (!estimate.token) return;
  try {
    await navigator.clipboard.writeText(`${window.location.origin}/estimate/${estimate.token}`);
    notify({ text: "Estimate link copied." });
  } catch {
    notify({ error: true, text: "The estimate link could not be copied." });
  }
}
// Naming another list reads its rows again without blanking the page. Archived is its own load.
function useQuietReloadOnList(filter, refresh) {
  const last = useRef(filter);
  useEffect(() => {
    const before = last.current;
    last.current = filter;
    if (before === filter || before === "archived" || filter === "archived") return;
    refresh({ silent: true });
  }, [filter, refresh]);
}
// Call today outcomes (owner 2026-11-20, D1 A). One tap on a row saves what the call came to (Booked, Call back,
// Not interested, No answer) with who and when, and the saved outcome takes the row off the list by the shared rule
// until the customer opens or taps the estimate again. A call placed from the Call today list keeps its row on screen
// until someone taps an outcome, even after the call connects (the answered call alone takes a row off) or the
// customer opens the estimate during the call, so whoever called can log it. A held row still passes the rule's row
// checks (a viewed, unarchived offer with a phone): an estimate accepted during the call leaves. "Not interested" also
// opens the Mark lost box. Only records: the route texts, emails and calls nobody.
// While a row is held, the page re-reads the list quietly once a minute, for up to 15 minutes after the newest call, so
// an estimate accepted during the call, or an outcome someone else logged, takes the row off without a reload.
export const HELD_REFRESH_INTERVAL_MS = 60 * 1000;
export const HELD_REFRESH_MAX_MS = 15 * 60 * 1000;
function withoutKey(collection, key) {
  if (!collection.has(key)) return collection;
  const next = new collection.constructor(collection);
  next.delete(key);
  return next;
}
export function useCallOutcomes({ setEstimates, refresh, onNotInterested, notify }) {
  // estimate id -> { placedAt: when the call was placed (this browser's clock, for the re-read window only),
  // outcomeAt: the newest outcome the row carried then (the server's clock) }, until an outcome is tapped
  const [held, setHeld] = useState(() => new Map());
  const [saving, setSaving] = useState(() => new Set());
  const hold = useCallback((estimate) => {
    if (estimate?.id)
      setHeld((prev) =>
        new Map(prev).set(estimate.id, {
          placedAt: Date.now(),
          outcomeAt: estimate.lastCallOutcome?.at ?? null,
        }),
      );
  }, []);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const newestHold = held.size
    ? Math.max(...[...held.values()].map((h) => h.placedAt))
    : null;
  useEffect(() => {
    if (newestHold === null) return undefined;
    const timer = setInterval(() => {
      if (Date.now() - newestHold > HELD_REFRESH_MAX_MS) {
        clearInterval(timer);
        return;
      }
      refreshRef.current({ silent: true });
    }, HELD_REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [newestHold]);
  const onCallToday = useCallback(
    (e) => {
      if (isCallTodayEstimate(e)) return true;
      const h = held.get(e.id);
      if (!h || !isCallableEstimate(e) || e.callOutcomeUnknown) return false;
      // A held row leaves once anyone logs an outcome newer than the one it carried when the call was placed. Both
      // times are the server's, so a browser clock that runs fast or slow changes nothing.
      const latest = Date.parse(e.lastCallOutcome?.at);
      if (Number.isNaN(latest)) return true;
      return latest <= Date.parse(h.outcomeAt);
    },
    [held],
  );
  const save = useCallback(
    async (estimate, outcome) => {
      setSaving((prev) => new Set(prev).add(estimate.id));
      try {
        const r = await adminFetch(`/admin/estimates/${estimate.id}/call-outcome`, {
          method: "POST",
          body: JSON.stringify({ outcome }),
        });
        setHeld((prev) => withoutKey(prev, estimate.id));
        setEstimates((prev) =>
          prev.map((e) => (e.id === estimate.id ? { ...e, lastCallOutcome: r.callOutcome } : e)),
        );
        refresh({ silent: true });
        if (outcome === "not_interested") onNotInterested(estimate);
      } catch (err) {
        notify({ error: true, text: "Could not save the call outcome: " + err.message });
      } finally {
        setSaving((prev) => withoutKey(prev, estimate.id));
      }
    },
    [setEstimates, refresh, onNotInterested, notify],
  );
  // A follow-up text sent from the row is the contact: the hold ends, as it does on an outcome tap.
  const release = useCallback((id) => setHeld((prev) => withoutKey(prev, id)), []);
  return useMemo(
    () => ({ hold, onCallToday, release, save, saving }),
    [hold, onCallToday, release, save, saving],
  );
}
// The estimates the search box finds. Call today is widened to the rows a call from the list still holds. With nothing
// typed the list holds what is still open.
function findEstimates(rows, search, typed, callOutcomes) {
  if (!search.trim()) return rows.filter(isOpenEstimate);
  const inList = (e, list) => (list === "call_today" ? callOutcomes.onCallToday(e) : estimateMatchesFilter(e, list));
  return rows.map((e) => ({ ...e, _class: classifyEstimateForPipeline(e) }))
    .filter((e) => estimateSearchFinds(e, search, typed, { inList, matchesText: estimateMatchesTableSearch }));
}
// The list route could not read the saved outcomes, so the shared rule withholds every row from Call today. Only a row
// Call today could list counts: the page also merges the draft and archived reads, whose rows it never lists.
export const CALL_OUTCOMES_UNREAD_NOTE =
  "Call today is paused: the saved call outcomes could not be read. Reload the page to try again.";
export function callOutcomesUnreadNote(estimates, filter) {
  return filter === "call_today" &&
    estimates.some((e) => e.callOutcomeUnknown && isCallableEstimate(e))
    ? CALL_OUTCOMES_UNREAD_NOTE
    : "";
}
// When a call-list event happened, as a row says it: the time today (ET), the date and time on any other day.
function callListWhen(stamp, now) {
  const at = new Date(stamp);
  const time = formatETTime(at);
  return etDateString(at) === etDateString(now)
    ? time
    : `${formatETDate(at, { month: "short", day: "numeric" })}, ${time}`;
}
// A row's newest outcome: "No answer, 9:42 AM, Virginia", with the date when it was not today (ET).
export function callOutcomeLine(callOutcome, now = new Date()) {
  const label = CALL_OUTCOMES.find((o) => o.key === callOutcome?.outcome)?.label;
  if (!label || !callOutcome.at) return "";
  return [label, callListWhen(callOutcome.at, now), callOutcome.by].filter(Boolean).join(", ");
}
// What the customer said would help them decide (the estimate page's "Not ready yet?" sheet), as a row says it:
// "Still deciding: wants to talk to a person first, 9:42 AM". "" for a reason this page does not know.
export function stillDecidingLine(stillDeciding, now = new Date()) {
  if (!stillDeciding?.at) return "";
  const help = Object.hasOwn(STILL_DECIDING_HELP, String(stillDeciding.reason)) ? STILL_DECIDING_HELP[stillDeciding.reason] : null;
  return help ? `Still deciding: ${help}, ${callListWhen(stillDeciding.at, now)}` : "";
}
// The four outcome buttons on a Call today row.
export function CallOutcomeButtons({ estimate, onPick, saving = false, className }) {
  return (
    <div
      role="group"
      aria-label={`Call outcome for ${estimate.customerName || "customer"}`}
      className={cn("u-scroll-strip flex items-center gap-1.5 [&>*]:shrink-0 [&>*]:whitespace-nowrap -m-1 p-1", className)}
    >
      {CALL_OUTCOMES.map((o) => (
        <Button
          key={o.key}
          size="sm"
          variant="secondary"
          className="whitespace-nowrap"
          disabled={saving}
          onClick={(evt) => {
            evt.stopPropagation();
            onPick(estimate, o.key);
          }}
        >
          {o.label}
        </Button>
      ))}
    </div>
  );
}
function matchesPricingRiskFilter(e, key) {
  if (e.archivedAt) return false;
  if (key === "pricing_risk") return !!e.pricingRisk?.hasRisk;
  if (key === "missing_cogs") return (e.pricingRisk?.missingCogsCount || 0) > 0;
  if (key === "low_margin") return (e.pricingRisk?.lowMarginCount || 0) > 0;
  if (key === "risk_type_review") return !!e.riskTypeNeedsReview;
  if (key === "pricing_warning") return e.pricingRisk?.status === "warning";
  return false;
}
const RISK_FILTER_KEYS = new Set([
  "pricing_risk",
  "missing_cogs",
  "low_margin",
  "risk_type_review",
  "pricing_warning",
]);
const isBookedWin = (e) => e.status === "accepted" && !!e.visitBooked;
function estimateMatchesFilter(e, filter) {
  // Archived-accepted rows ride along in the pipeline fetch for the Won
  // funnel/MRR stats; the Archived tab (its own fetch) is where archived
  // rows are browsed, so keep them out of All. An accepted quote whose own
  // visit is booked is finished too: it stays under Won.
  if (filter === "all") return !e.archivedAt && !isBookedWin(e);
  if (filter === "won")
    return e._class === "won" || (!!e.archivedAt && e.status === "accepted");
  if (filter === "drafts")
    return e._class === "needs_estimate" || e._class === "ready_to_send";
  // The Sent tile's rows (the tile counts the same predicate).
  if (filter === "sent_group") return isSentGroupEstimate(e);
  if (filter === "follow_up_overdue") return isFollowUpOverdueEstimate(e);
  if (filter === "going_cold") return isGoingColdEstimate(e);
  if (Object.hasOwn(CALL_LIST_MATCHERS, filter)) return CALL_LIST_MATCHERS[filter](e);
  if (RISK_FILTER_KEYS.has(filter)) return matchesPricingRiskFilter(e, filter);
  return e._class === filter;
}
function serviceLineFromAuditLine(line) {
  const value = String(
    line?.protocol?.serviceType || line?.serviceKey || line?.label || "",
  ).toLowerCase();
  if (
    value.includes("termite") ||
    value.includes("bora-care") ||
    value.includes("bora care") ||
    value.includes("termidor")
  )
    return "termite";
  if (value.includes("mosquito")) return "mosquito";
  if (value.includes("rodent")) return "rodent";
  if (value.includes("lawn") || value.includes("turf")) return "lawn";
  if (value.includes("tree") || value.includes("shrub")) return "tree_shrub";
  return "pest";
}
function fmtMoney(value) {
  const n = Number(value || 0);
  return `$${Math.round(n).toLocaleString()}`;
}
function estimateAmountDisplay(estimate) {
  const monthly = Number(estimate?.monthlyTotal || 0);
  const oneTime = Number(estimate?.onetimeTotal || estimate?.oneTimeTotal || 0);
  if (monthly > 0)
    return {
      value: monthly,
      suffix: "/mo",
    };
  if (oneTime > 0)
    return {
      value: oneTime,
      suffix: " one-time",
    };
  return {
    value: 0,
    suffix: "/mo",
  };
}
// Whole dollars when the price is whole, cents otherwise ($94, $56.40), the way
// the estimate PDF prints a per-application price.
function fmtApplicationPrice(value) {
  const n = Number(value || 0);
  return Number.isInteger(n)
    ? `$${n.toLocaleString()}`
    : `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
// What a Pipeline card prints for the price. `perApplication` comes from the
// list endpoint (null when the plan is not described per application); without
// it the card is exactly what it was: "$X/mo" or "$X one-time".
//   single service -> lead "$94 per application" + "4 a year · $31/mo avg"
//   2+ services    -> the existing plan figure + one "Label $X per application" line each
function estimatePriceDisplay(estimate) {
  const base = estimateAmountDisplay(estimate);
  const lines = (
    Array.isArray(estimate?.perApplication) ? estimate.perApplication : []
  ).filter((line) => line && Number(line.amount) > 0);
  if (!lines.length || !(base.value > 0) || base.suffix !== "/mo") {
    return { ...base, lead: `$${base.value.toFixed(0)}`, secondary: [] };
  }
  if (lines.length === 1) {
    const [line] = lines;
    const visits = Number(line.visitsPerYear);
    return {
      value: base.value,
      suffix: " per application",
      lead: fmtApplicationPrice(line.amount),
      secondary: [
        [visits > 0 && `${visits} a year`, `${fmtMoney(base.value)} a month`].filter(Boolean).join(", "),
      ],
    };
  }
  return {
    ...base,
    lead: `$${base.value.toFixed(0)}`,
    secondary: lines.map(
      (line) =>
        `${line.label || "Service"} ${fmtApplicationPrice(line.amount)} per application`,
    ),
  };
}
// What a row says: "$64 a month", "$425 one time", "$94 per application".
function estimatePriceWords(estimate) {
  const display = estimate && estimatePriceDisplay(estimate);
  if (!(display?.value > 0)) return "";
  return `${display.lead}${{ "/mo": " a month", " one-time": " one time" }[display.suffix] || display.suffix}`;
}
// Which "view" action a row gets.
//  - Rows the staff preview renders (`staffPreviewable`, the server's verdict:
//    an unpublished draft, or a row the customer page shows): the staff preview
//    of the customer page (?adminPreview=1, never counts a view).
//  - Accepted rows: none here; acceptedEstimateMenuItem leads their menu.
//  - Everything else (expired, send_failed, archived, held for a re-price,
//    invalidated): the public routes 404, so the staff PDF route is the only
//    way to see it.
// The PDF comes from GET /admin/estimates/:id/proposal.pdf (staff auth,
// browser document renderer where the row is viewable, pdfkit otherwise, the
// acceptance record included, never counts a view).
function estimateViewAction(estimate) {
  if (!estimate?.id || estimate.status === "accepted") return null;
  const href = estimatePreviewHref(estimate);
  if (href && estimate.staffPreviewable) {
    return { kind: "preview", label: "View estimate", href };
  }
  return { kind: "pdf", label: "View estimate (PDF)" };
}
// Opens the staff PDF in a new tab. The tab opens synchronously on the click
// (popup blockers refuse a window.open issued after an await), then the PDF is
// fetched with the staff token (adminFetch parses JSON, so this is a raw fetch)
// and shown from an object URL. onError gets a message for an inline display.
function openStaffEstimatePdf(estimateId, onError) {
  const win = window.open("", "_blank");
  if (win) {
    win.opener = null;
    try {
      win.document.write("Opening estimate…");
    } catch {
      /* about:blank write can throw in some browsers */
    }
  }
  return fetch(
    `${API_BASE}/admin/estimates/${encodeURIComponent(estimateId)}/proposal.pdf`,
    {
      headers: {
        Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      },
    },
  )
    .then((r) => {
      if (!r.ok)
        throw new Error(`Could not open the estimate PDF (${r.status})`);
      return r.blob();
    })
    .then((blob) => {
      const url = URL.createObjectURL(blob);
      if (win) win.location = url;
      else window.open(url, "_blank", "noopener,noreferrer");
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    })
    .catch((err) => {
      if (win) win.close();
      onError?.(err.message || "Could not open the estimate PDF");
    });
}
// The accepted estimate, opened the same way from the desktop table and the
// phone list. Audit opens over it; Customer replaces it.
function AcceptedEstimatePanel({ estimate, onTarget, onAudit, onCustomer }) {
  if (!estimate) return null;
  return (
    <Suspense fallback={null}>
      <AcceptedEstimateDialog
        estimate={estimate}
        onClose={() => onTarget(null)}
        onAudit={() => onAudit({ estimate, focus: "all" })}
        onOpenCustomer={() => {
          onTarget(null);
          onCustomer(estimate.customerId);
        }}
      />
    </Suspense>
  );
}

// The row's view action, shared by the desktop and mobile menus.
function estimateViewMenuItem(estimate, onPdfError) {
  const action = estimateViewAction(estimate);
  return (
    action && {
      key: action.kind === "preview" ? "preview" : "view-pdf",
      label: action.label,
      icon: <ExternalLink size={16} strokeWidth={1.75} />,
      onClick: () =>
        action.kind === "preview"
          ? window.open(action.href, "_blank", "noopener,noreferrer")
          : (onPdfError?.(""), openStaffEstimatePdf(estimate.id, onPdfError)),
    }
  );
}
function fmtPct(value) {
  if (value == null || Number.isNaN(Number(value))) return "—";
  return `${Math.round(Number(value) * 100)}%`;
}
function fmtDateTime(value) {
  if (!value) return "—";
  try {
    return new Date(value).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      timeZone: "America/New_York",
      timeZoneName: "short",
    });
  } catch {
    return "—";
  }
}

// The page's one tab row, one word each (owner 2026-12-25). A person and their estimates are one row of Leads.
const PIPELINE_SECTIONS = [
  { key: "leads", label: "Leads" },
  { key: "dashboard", label: "Dashboard" },
];
function PipelineCommandHeader({
  activeTab,
  onTabChange,
  onNewLead,
}) {
  if (activeTab === "new") return null;
  return (
    <AdminCommandHeader
      variant="workspace"
      title="Quotes"
      icon={Users}
      sections={PIPELINE_SECTIONS}
      activeKey={activeTab}
      onSectionChange={onTabChange}
      ariaLabel="Quotes section"
      actions={[
        { label: "Lead", icon: Plus, onClick: onNewLead },
        { label: "Estimate", icon: Plus, onClick: () => onTabChange("new") },
      ]}
    />
  );
}
function EstimatePricingAuditModal({
  estimate,
  initialFocus = "all",
  onClose,
}) {
  const navigate = useNavigate();
  const [audit, setAudit] = useState(null);
  const [error, setError] = useState("");
  const [focus, setFocus] = useState(initialFocus || "all");
  useEffect(() => {
    let alive = true;
    setAudit(null);
    setError("");
    setFocus(initialFocus || "all");
    adminFetch(`/admin/estimates/${estimate.id}/pricing-audit`)
      .then((data) => {
        if (alive) setAudit(data);
      })
      .catch((err) => {
        if (alive) setError(err.message);
      });
    return () => {
      alive = false;
    };
  }, [estimate.id, initialFocus]);
  const lineMatchesFocus = (line) => {
    if (focus === "missing_cogs")
      return ["missing_cogs", "unmapped"].includes(line.cogs?.status);
    if (focus === "low_margin")
      return line.margin != null && line.margin < 0.35;
    return true;
  };
  const visibleLines = audit?.lines?.filter(lineMatchesFocus) || [];
  const focusLabel =
    focus === "missing_cogs"
      ? "Missing COGS"
      : focus === "low_margin"
        ? "Low Margin"
        : "All Lines";
  const goFixSource = (line) => {
    const serviceLine = serviceLineFromAuditLine(line);
    if (["missing_cogs", "unmapped"].includes(line.cogs?.status)) {
      navigate(
        `/admin/inventory?tab=protocols&serviceLine=${encodeURIComponent(serviceLine)}&add=1`,
      );
      onClose();
      return;
    }
    if (line.cogs?.status === "warning") {
      navigate(
        `/admin/inventory?tab=protocols&serviceLine=${encodeURIComponent(serviceLine)}&highlight=costs`,
      );
      onClose();
      return;
    }
    navigate(
      `/admin/pricing-logic?service=${encodeURIComponent(line.serviceKey || serviceLine)}&focus=margin`,
    );
    onClose();
  };
  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      layer={1000}
      aria-label="Estimate pricing audit"
      className="max-w-5xl"
    >
      <DialogHeader className="flex items-start justify-between gap-4">
        {" "}
        <div>
          {" "}
          <DialogTitle>Estimate pricing audit</DialogTitle>{" "}
          <div className="text-ui-body text-ink-secondary mt-1">
            {estimate.customerName || "Unknown"} ·{" "}
            {estimate.address || "No address"}
          </div>{" "}
        </div>{" "}
        <Button
          type="button"
          variant="ghost"
          onClick={onClose}
          className="h-9 w-9 px-0"
          aria-label="Close pricing audit"
        >
          {" "}
          <X size={16} strokeWidth={1.75} />{" "}
        </Button>{" "}
      </DialogHeader>
      <DialogBody>
        {error && (
          <div className="border-hairline border-alert-fg bg-alert-bg text-alert-fg rounded-xs p-3 text-ui-body">
            {error}
          </div>
        )}
        {!audit && !error && (
          <div className="p-8 text-center text-ui-body text-ink-secondary">
            Loading audit…
          </div>
        )}
        {audit && (
          <div className="space-y-4">
            {" "}
            <CompactStatSummary columns={4}>
              {" "}
              <CompactStatItem
                label="Annual + 1x Revenue"
                value={fmtMoney(audit.totals.revenue)}
                sub="stored estimate"
              />{" "}
              <CompactStatItem
                label="Inventory COGS"
                value={fmtMoney(audit.totals.estimatedCost)}
                sub="current products"
              />{" "}
              <CompactStatItem
                label="Gross Profit"
                value={fmtMoney(audit.totals.grossProfit)}
                sub={fmtPct(audit.totals.margin)}
                alert={
                  audit.totals.margin != null && audit.totals.margin < 0.35
                }
              />{" "}
              <CompactStatItem
                label="WaveGuard"
                value={audit.estimate.waveguardTier || "—"}
                sub={audit.estimate.pricingVersion || "saved result"}
              />{" "}
            </CompactStatSummary>
            {audit.snapshot && (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                {" "}
                <Card className="p-4">
                  {" "}
                  <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
                    Sent Snapshot
                  </div>{" "}
                  <div className="grid grid-cols-3 gap-3">
                    {" "}
                    <div>
                      {" "}
                      <div className="text-ui-body text-ink-tertiary">
                        COGS
                      </div>{" "}
                      <div className="text-16 font-medium u-nums text-zinc-900">
                        {fmtMoney(audit.snapshot.totals?.estimatedCost)}
                      </div>{" "}
                    </div>{" "}
                    <div>
                      {" "}
                      <div className="text-ui-body text-ink-tertiary">
                        Margin
                      </div>{" "}
                      <div className="text-16 font-medium u-nums text-zinc-900">
                        {fmtPct(audit.snapshot.totals?.margin)}
                      </div>{" "}
                    </div>{" "}
                    <div>
                      {" "}
                      <div className="text-ui-body text-ink-tertiary">
                        Captured
                      </div>{" "}
                      <div className="text-ui-body text-zinc-900">
                        {fmtDateTime(audit.snapshot.snapshotAt)}
                      </div>{" "}
                    </div>{" "}
                  </div>{" "}
                </Card>{" "}
                <Card className="p-4">
                  {" "}
                  <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
                    Current Audit
                  </div>{" "}
                  <div className="grid grid-cols-3 gap-3">
                    {" "}
                    <div>
                      {" "}
                      <div className="text-ui-body text-ink-tertiary">
                        COGS
                      </div>{" "}
                      <div className="text-16 font-medium u-nums text-zinc-900">
                        {fmtMoney(audit.totals.estimatedCost)}
                      </div>{" "}
                    </div>{" "}
                    <div>
                      {" "}
                      <div className="text-ui-body text-ink-tertiary">
                        Margin
                      </div>{" "}
                      <div className="text-16 font-medium u-nums text-zinc-900">
                        {fmtPct(audit.totals.margin)}
                      </div>{" "}
                    </div>{" "}
                    <div>
                      {" "}
                      <div className="text-ui-body text-ink-tertiary">
                        Delta
                      </div>{" "}
                      <div className="text-16 font-medium u-nums text-zinc-900">
                        {audit.snapshot.totals?.margin == null ||
                        audit.totals.margin == null
                          ? "—"
                          : `${Math.round((audit.totals.margin - audit.snapshot.totals.margin) * 100)} pts`}
                      </div>{" "}
                    </div>{" "}
                  </div>{" "}
                </Card>{" "}
              </div>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2 border-hairline border-zinc-200 rounded-md px-3 py-2">
              {" "}
              <div className="text-ui-body text-ink-secondary">
                Showing{" "}
                <span className="font-medium text-zinc-900">{focusLabel}</span>
                {focus !== "all"
                  ? ` (${visibleLines.length} of ${audit.lines.length})`
                  : ""}
              </div>{" "}
              <div className="u-scroll-strip flex gap-1.5 [&>*]:shrink-0 [&>*]:whitespace-nowrap -m-1 p-1">
                {[
                  {
                    key: "all",
                    label: "All",
                  },
                  {
                    key: "missing_cogs",
                    label: "Missing COGS",
                  },
                  {
                    key: "low_margin",
                    label: "Low Margin",
                  },
                ].map((item) => (
                  <Button
                    key={item.key}
                    type="button"
                    aria-pressed={focus === item.key}
                    size="sm"
                    onClick={() => setFocus(item.key)}
                  >
                    {item.label}
                  </Button>
                ))}
              </div>{" "}
            </div>{" "}
            <div className="border-hairline border-zinc-200 rounded-md overflow-hidden">
              {" "}
              <div className="hidden md:grid grid-cols-[1.1fr_0.85fr_0.75fr_0.65fr_0.75fr_1fr_0.65fr] gap-3 px-3 py-2 bg-zinc-50 text-ui-body uppercase tracking-label text-ink-tertiary font-medium">
                {" "}
                <div>Line</div> <div>Price Source</div> <div>Protocol</div>{" "}
                <div>Revenue</div> <div>COGS</div> <div>Margin / Warnings</div>{" "}
                <div>Fix</div>{" "}
              </div>
              {visibleLines.length === 0 ? (
                <div className="p-4 text-ui-body text-ink-secondary">
                  {audit.lines.length === 0
                    ? "No saved estimate lines found."
                    : `No ${focusLabel.toLowerCase()} lines found.`}
                </div>
              ) : (
                visibleLines.map((line, idx) => (
                  <div
                    key={`${line.serviceKey}-${idx}`}
                    className="grid grid-cols-1 md:grid-cols-[1.1fr_0.85fr_0.75fr_0.65fr_0.75fr_1fr_0.65fr] gap-3 px-3 py-3 border-t border-zinc-100 text-ui-body"
                  >
                    {" "}
                    <div>
                      {" "}
                      <div className="font-medium text-zinc-900">
                        {line.label}
                      </div>{" "}
                      <div className="text-ink-secondary">
                        {line.cadence === "recurring"
                          ? `${line.monthly ? fmtMoney(line.monthly) : "—"}/mo`
                          : "one-time"}{" "}
                        · {line.cogs?.visitsPerYear || 0} visit
                        {line.cogs?.visitsPerYear === 1 ? "" : "s"}
                      </div>{" "}
                    </div>{" "}
                    <div className="text-ink-secondary break-words">
                      {line.priceSource}
                    </div>{" "}
                    <div>
                      {" "}
                      <div className="text-zinc-900">
                        {line.protocol?.programKey || "—"}
                      </div>{" "}
                      <div className="text-ink-secondary">
                        {line.protocol?.matched
                          ? line.protocol.visitName || "matched"
                          : line.protocol?.reason || "not matched"}
                      </div>{" "}
                    </div>{" "}
                    <div className="u-nums font-medium text-zinc-900">
                      {fmtMoney(line.price)}
                    </div>{" "}
                    <div>
                      {" "}
                      <div className="u-nums font-medium text-zinc-900">
                        {fmtMoney(line.cogs?.estimatedCost)}
                      </div>{" "}
                      <div className="text-ink-secondary">
                        {fmtMoney(line.cogs?.totalPerVisit)}/visit ·{" "}
                        {line.cogs?.status}
                      </div>
                      {line.cogs?.lines?.length > 0 && (
                        <div className="mt-1 text-ui-body text-ink-tertiary">
                          {line.cogs.lines
                            .slice(0, 2)
                            .map((p) => p.productName)
                            .join(", ")}
                          {line.cogs.lines.length > 2
                            ? ` +${line.cogs.lines.length - 2}`
                            : ""}
                        </div>
                      )}
                    </div>{" "}
                    <div>
                      {" "}
                      <Badge tone={line.status === "ok" ? "neutral" : "alert"}>
                        {fmtPct(line.margin)}
                      </Badge>
                      {line.warnings?.length > 0 && (
                        <div className="mt-1 space-y-1">
                          {line.warnings.slice(0, 3).map((w, i) => (
                            <div key={i} className="text-ui-body text-alert-fg">
                              {w}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>{" "}
                    <div>
                      {line.status === "ok" ? (
                        <span className="text-ink-tertiary">—</span>
                      ) : (
                        <Button
                          type="button"
                          onClick={() => goFixSource(line)}
                          className="inline-flex items-center gap-1.5 h-8 u-focus-ring"
                          title="Open the source setup for this pricing issue"
                        >
                          {" "}
                          <ExternalLink
                            size={13}
                            strokeWidth={1.75}
                            aria-hidden
                          />
                          Fix source
                        </Button>
                      )}
                    </div>{" "}
                  </div>
                ))
              )}
            </div>{" "}
            <div className="text-ui-body text-ink-tertiary">
              Pricing is read from the saved estimate result. Current COGS is
              recalculated from today's inventory product costs and service
              protocol mappings; sent snapshots preserve the audit values
              captured when the estimate was delivered.
            </div>{" "}
          </div>
        )}
      </DialogBody>
    </Dialog>
  );
}
function estimatePreviewHref(estimate) {
  if (!estimate?.token) return null;
  const base = `/estimate/${encodeURIComponent(estimate.token)}`;
  // Unpublished rows render the legacy SSR page on the bare URL. The param
  // routes staff to the REAL React customer page instead — the /data endpoint
  // verifies the staff JWT before serving a draft, so the link stays inert
  // for anyone else.
  return `${base}?adminPreview=1`;
}

// Formats an appointment row from /admin/estimates as a short label like
// "Tue 5/12 · 9:00 AM". scheduledDate is YYYY-MM-DD in ET, so we render it
// in ET to keep day-of-week consistent regardless of viewer locale.
function formatApptShort(appt) {
  if (!appt?.scheduledDate) return "";
  // Accept either a date-only string (YYYY-MM-DD) or a full ISO timestamp —
  // production rows sometimes carry the latter, and naive concatenation of
  // `${scheduledDate}T12:00:00-05:00` against a full ISO produces Invalid
  // Date (two T-segments). Strip to the date component first.
  const dateOnly = String(appt.scheduledDate).split("T")[0];
  const dt = new Date(`${dateOnly}T12:00:00-05:00`);
  if (Number.isNaN(dt.getTime())) return "";
  const dow = dt.toLocaleDateString("en-US", {
    weekday: "short",
    timeZone: "America/New_York",
  });
  const md = dt.toLocaleDateString("en-US", {
    month: "numeric",
    day: "numeric",
    timeZone: "America/New_York",
  });
  const t = appt.windowDisplay ? ` · ${appt.windowDisplay}` : "";
  return `${dow} ${md}${t}`;
}
function estimateHasLawnLine(estimate = {}) {
  const serviceLines = Array.isArray(estimate.serviceLines)
    ? estimate.serviceLines
    : [];
  const haystack = [
    estimate.serviceInterest,
    estimate.description,
    estimate.notes,
    ...serviceLines,
  ]
    .join(" ")
    .toLowerCase();
  // 'turf' covers the commercial turf-treatment label ("Commercial Turf
  // Treatment Program") so the Lawn service-outline workflow still gates on.
  return haystack.includes("lawn") || haystack.includes("turf");
}
const SOURCE_ICON = {
  lead_webhook: {
    Icon: WavesMark,
    title: "Website",
  },
  quote_wizard: {
    Icon: WavesMark,
    title: "Website",
  },
  email_inquiry: {
    Icon: GmailMark,
    title: "Email",
  },
  sms_intake: {
    Icon: MessageSquare,
    title: "Text message",
  },
  booking_assessment: {
    Icon: CalendarCheck,
    title: "Booked a visit",
  },
  service_report_cta: {
    Icon: FileText,
    title: "Service report",
  },
  lead_agent: {
    Icon: Bot,
    title: "AI draft",
  },
  referral: {
    Icon: Users,
    title: "Referral",
  },
  ai_agent: {
    Icon: Bot,
    title: "AI draft",
  },
  call_recording: {
    Icon: Phone,
    title: "Phone call",
  },
  estimator_engine: {
    Icon: Bot,
    title: "AI draft",
  },
};

// How an estimate with no lead came in.
function EstimateSource({ source }) {
  const entry = SOURCE_ICON[source];
  if (!entry) return null;
  return (
    <span className="flex min-w-0 items-center gap-1">
      <entry.Icon size={20} strokeWidth={1.75} aria-hidden className="shrink-0" />
      <span>{entry.title}</span>
    </span>
  );
}

// Estimator-engine and ai_agent drafts carry their operator review material
// (lane + reasons, or reasoning/assumptions/uncertainty) in the list payload —
// it lives in estimate_data because the notes COLUMN is customer-visible via
// the public endpoint. Whether staff should read it before sending:
export function draftNeedsReview(engine, agentReview) {
  return Boolean(
    (engine && engine.lane !== "green") ||
    (engine?.marginWarnings || []).length > 0 ||
    (agentReview?.uncertainty || []).length > 0 ||
    (agentReview?.belowTargetServices || []).length > 0 ||
    (agentReview?.unverifiedLineCount || 0) > 0,
  );
}
export function EngineReviewModal({ estimate, onClose }) {
  const engine = estimate.estimatorEngine || {};
  const agentReview = estimate.agentDraftReview || null;
  const flagged = draftNeedsReview(estimate.estimatorEngine, agentReview);
  return (
    <Dialog
      open
      onClose={onClose}
      size="lg"
      layer={1000}
      aria-label="AI draft review"
      className="max-w-2xl"
    >
      <DialogHeader className="flex items-start justify-between gap-4">
        <div>
          <DialogTitle>AI draft review</DialogTitle>
          <div className="text-ui-body text-ink-secondary mt-1">
            {estimate.customerName || "Unknown"} ·{" "}
            {estimate.address || "No address"}
          </div>
        </div>
        <Button
          type="button"
          variant="ghost"
          onClick={onClose}
          className="h-9 w-9 px-0"
          aria-label="Close AI draft review"
        >
          <X size={16} strokeWidth={1.75} />
        </Button>
      </DialogHeader>
      <DialogBody className="space-y-4">
        <Badge tone={flagged ? "alert" : "neutral"}>
          {flagged ? "Flagged for review" : "No gaps flagged"}
        </Badge>
        {(engine.laneReasons || []).length > 0 && (
          <div>
            <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
              Review reasons
            </div>
            <ul className="list-disc pl-5 space-y-1 text-ui-body text-zinc-800">
              {engine.laneReasons.map((reason, i) => (
                <li key={i}>{reason}</li>
              ))}
            </ul>
          </div>
        )}
        {engine.reviewNotes && (
          <div>
            <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
              Engine notes and evidence
            </div>
            <pre className="whitespace-pre-wrap font-sans text-ui-body text-zinc-800 bg-zinc-50 border-hairline border-zinc-200 rounded-xs p-3">
              {engine.reviewNotes}
            </pre>
          </div>
        )}
        {(engine.marginWarnings || []).length > 0 && (
          <div>
            <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
              Margin review (report-only — nothing moved the price)
            </div>
            <ul className="list-disc pl-5 space-y-1 text-ui-body text-zinc-800">
              {engine.marginWarnings.map((warning, i) => (
                <li key={i}>
                  {String(warning?.message || warning?.code || warning).replace(
                    /_/g,
                    " ",
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
        {agentReview?.reasoning && (
          <div>
            <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
              Agent reasoning
            </div>
            <pre className="whitespace-pre-wrap font-sans text-ui-body text-zinc-800 bg-zinc-50 border-hairline border-zinc-200 rounded-xs p-3">
              {agentReview.reasoning}
            </pre>
            {agentReview.sqftSource && (
              <div className="text-ui-body text-ink-secondary mt-1">
                Sqft source:{" "}
                {agentReview.sqftSource === "property_lookup"
                  ? "property lookup"
                  : "operator input"}
              </div>
            )}
          </div>
        )}
        {(agentReview?.assumptions || []).length > 0 && (
          <div>
            <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
              Assumptions made
            </div>
            <ul className="list-disc pl-5 space-y-1 text-ui-body text-zinc-800">
              {agentReview.assumptions.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {(agentReview?.uncertainty || []).length > 0 && (
          <div>
            <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
              Uncertainty flags
            </div>
            <ul className="list-disc pl-5 space-y-1 text-ui-body text-zinc-800">
              {agentReview.uncertainty.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {(agentReview?.belowTargetServices || []).length > 0 && (
          <div>
            <div className="text-ui-body uppercase tracking-label text-ink-tertiary mb-2">
              Below margin target
            </div>
            <ul className="list-disc pl-5 space-y-1 text-ui-body text-zinc-800">
              {agentReview.belowTargetServices.map((item, i) => (
                <li key={i}>{item}</li>
              ))}
            </ul>
          </div>
        )}
        {(agentReview?.unverifiedLineCount || 0) > 0 && (
          <div className="text-ui-body text-zinc-800">
            Margin could not be verified on {agentReview.unverifiedLineCount}{" "}
            priced line{agentReview.unverifiedLineCount === 1 ? "" : "s"} —
            check the pricing audit before sending.
          </div>
        )}
        {!engine.reviewNotes &&
          !(engine.laneReasons || []).length &&
          !(engine.marginWarnings || []).length &&
          !agentReview?.reasoning &&
          !(agentReview?.assumptions || []).length &&
          !(agentReview?.uncertainty || []).length &&
          !(agentReview?.belowTargetServices || []).length &&
          !(agentReview?.unverifiedLineCount || 0) && (
            <div className="text-ui-body text-ink-secondary">
              No review material recorded for this draft.
            </div>
          )}
      </DialogBody>
    </Dialog>
  );
}

// The words the pipeline funnel uses for a closed estimate.
const ESTIMATE_STATUS_SEARCH_WORDS = { accepted: "won", declined: "lost" };

function estimateMatchesTableSearch(estimate, query) {
  const cleaned = cleanSearchInput(query);
  if (!cleaned) return true;
  const fields = [
    estimate.customerName,
    estimate.address,
    estimate.customerEmail,
    shortEstimateRef(estimate.id),
    // Status words, so a typed "sent" or "won" finds what a filter used to.
    STATUS_CONFIG[estimate.status]?.label,
    ESTIMATE_STATUS_SEARCH_WORDS[estimate.status],
  ];
  if (tokenizeSearch(cleaned).length) {
    return matchesRecordQuery(fields, cleaned, { phones: [estimate.customerPhone] });
  }
  const needle = cleaned.toLowerCase();
  return [...fields, estimate.customerPhone].some((value) => String(value || "").toLowerCase().includes(needle));
}

const TABS = ["leads", "dashboard", "new"];
const PREFILL_PARAM_KEYS = [
  "leadId",
  "customerId",
  "address",
  "customerName",
  "customerPhone",
  "customerEmail",
  "serviceInterest",
  "editEstimateId",
  "moveId",
  "first_name",
  "last_name",
  "phone",
  "email",
  "service_interest",
];

// Short 6-char ref derived from UUID. estimates.id is a UUID (no human-readable
// sequence column exists yet); last-6 uppercased is a pragmatic display token.
function shortEstimateRef(id) {
  if (!id) return "—";
  return String(id)
    .replace(/[^a-zA-Z0-9]/g, "")
    .slice(-6)
    .toUpperCase();
}

// Mirrors the server's revise guard (estimateReviseBlock): archived, terminal
// (accepted/declined/expired), mid-send, and commercial-proposal rows can't be
// edited in place — proposals have their own editor (CommercialProposalModal).
// Tokenless rows (quote-wizard mirrors / legacy imports, the same set
// canSendEstimate hides) are excluded too: "edit in place" means updating the
// customer's existing link, and these rows have no link to keep stable.
// Statuses whose row offers Send: an unsent draft, a send the server parked as
// send_failed (POST /:id/send admits it again), and a live offer to resend.
const SEND_ACTION_STATUSES = ["draft", "send_failed", "sent", "viewed"];
function sendActionVerb(status) {
  if (status === "draft") return "Send";
  if (status === "send_failed") return "Retry sending";
  return "Resend";
}
const EDITABLE_ESTIMATE_STATUSES = [
  "draft",
  "scheduled",
  "sent",
  "viewed",
  "send_failed",
];
function canEditEstimateInPlace(estimate) {
  return (
    EDITABLE_ESTIMATE_STATUSES.includes(estimate.status) &&
    !EDIT_REFUSED_SOURCES.includes(estimate.source) &&
    !!String(estimate.token || "").trim() &&
    !estimate.isCommercialProposal &&
    !estimate.archivedAt
  );
}
function canMarkEstimateWon(estimate) {
  if (estimate.archivedAt) return false;
  if (!["sent", "viewed"].includes(estimate.status)) return false;
  if (isOpenPlanStartQuote(estimate)) return false;
  if (estimate.riskTypeNeedsReview) return false;
  if (estimate.expiresAt && new Date(estimate.expiresAt).getTime() <= Date.now()) {
    return false;
  }
  // The server rejects any estimate with a one-time option from manual accept
  // (recurring-vs-one-time must be recorded via the customer link) — proposals
  // included. Don't offer a Mark Won that always 400s.
  if (estimate.showOneTimeOption) return false;
  // Commercial proposals are won manually even with no linked customer or in
  // invoice mode — the win auto-creates/promotes the customer and (in invoice
  // mode) builds the first invoice from the proposal lines (#1917).
  if (estimate.isCommercialProposal) return true;
  return !!estimate.customerId && !estimate.billByInvoice;
}
function canExtendEstimate(estimate) {
  if (estimate.archivedAt || estimate.fixedBidValidity) return false;
  if (typeof estimate.extendEligible === "boolean") return estimate.extendEligible;
  return (
    ["sent", "viewed", "expired"].includes(estimate.status) &&
    Boolean(estimate.sentAt || estimate.viewedAt)
  );
}
function isFollowableEstimate(estimate) {
  return (
    !estimate.archivedAt &&
    ["sent", "viewed"].includes(estimate.status) &&
    !estimate.undeliveredSelfServe
  );
}
function isAwaitingApprovalEstimate(estimate, nowMs = Date.now()) {
  if (!estimate || !isFollowableEstimate(estimate)) return false;
  if (estimate.acceptedAt || estimate.hasAcceptanceRecord || estimate.declinedAt) return false;
  const sent = Date.parse(estimate.sentAt);
  if (!Number.isFinite(sent) || sent > nowMs) return false;
  if (estimate.scheduledAt && !(Date.parse(estimate.scheduledAt) <= nowMs)) return false;
  return !estimate.expiresAt || Date.parse(estimate.expiresAt) > nowMs;
}
function canMarkEstimateAnnualPrepay(estimate) {
  // Commercial proposals are won-eligible (above) but the server rejects
  // annualPrepaySelected for them, so never expose the Annual Prepay action for
  // a proposal — it would be a guaranteed-fail button.
  if (estimate.isCommercialProposal) return false;
  return canMarkEstimateWon(estimate) && Number(estimate.monthlyTotal || 0) > 0;
}

// One-line price on the 64px mobile card: never wraps, full text in the title.
// Inline failure note for the view-estimate PDF action, desktop and mobile.
function ViewErrorNote({ message, className }) {
  if (!message) return null;
  return (
    <p role="alert" className={cn("text-ui-body text-alert-fg", className)}>
      {message}
    </p>
  );
}

function newEstimateHref(estimate) {
  const params = new URLSearchParams({ customerId: estimate.customerId });
  ["address", "customerName", "customerPhone", "customerEmail"].forEach((key) => { if (estimate[key]) params.set(key, estimate[key]); });
  return `/admin/estimates?${params}`;
}

// What needs a look before an estimate goes out or while it is out, in red, each word opening what explains it.
function estimateProblems(e, on) {
  const risk = e.pricingRisk || {};
  const auto = { manual_review_required: "Check price", generation_failed: "No automatic price", blocked: "No automatic price" }[e.automation?.status];
  const audit = (focus) => () => on.audit(e, focus);
  const price = risk.status === "warning" && !(risk.missingCogsCount || risk.lowMarginCount);
  return [
    risk.missingCogsCount > 0 && { label: "Missing cost", onClick: audit("missing_cogs") },
    risk.lowMarginCount > 0 && { label: "Low margin", onClick: audit("low_margin") },
    (price || auto) && { label: auto || "Check price", onClick: audit("all") },
    draftNeedsReview(e.estimatorEngine, e.agentDraftReview) && { label: "Check AI draft", onClick: () => on.review(e) },
    e.riskTypeNeedsReview && { label: "Set business type", onClick: () => on.edit(e) },
  ].filter(Boolean);
}

// Everything that can be done with one estimate. The row of buttons above it holds what is used most.
function estimateMenuItems(estimate, on, toggles, navigate) {
  const canSend = canSendEstimate(estimate);
  return [
    acceptedEstimateMenuItem(estimate, on.price),
    scheduleMenuItem(estimate, on.book),
    priorityMenuItem(estimate, toggles),
    canEditEstimateInPlace(estimate) && {
      key: "edit",
      label: "Edit",
      icon: <Pencil size={16} strokeWidth={1.75} />,
      title:
        "Reopen in the builder — saving updates this estimate and its existing customer link",
      onClick: () => on.edit(estimate),
    },
    ...estimateOptionMenuItems(estimate, toggles),
    SEND_ACTION_STATUSES.includes(estimate.status) &&
      canSend && {
        key: "send",
        label: `${sendActionVerb(estimate.status)} estimate`,
        icon: <Send size={16} strokeWidth={1.75} />,
        onClick: () => on.send(estimate),
      },
    !estimate.archivedAt &&
      ["sent", "viewed", "accepted"].includes(estimate.status) &&
      estimate.bookingLinkEligible === true && {
      key: "send-booking",
      label: "Send booking link",
      icon: <CalendarCheck size={16} strokeWidth={1.75} />,
      disabled: !estimate.customerPhone,
      title: estimate.customerPhone
        ? "Text the customer a link to self-schedule"
        : "No phone on file",
      onClick: () => on.link(estimate),
    },
    canExtendEstimate(estimate) && {
      key: "extend",
      label:
        estimate.status === "expired"
          ? "Reopen + extend"
          : "Extend estimate",
      icon: <CalendarCheck size={16} strokeWidth={1.75} />,
      onClick: () => on.extend(estimate),
    },
    isPickReasonEstimate(estimate) && {
        key: "pick-reason",
        label: "Pick reason",
        icon: <Flag size={16} strokeWidth={1.75} />,
        onClick: () => on.reason(estimate),
      },
    canMarkEstimateWon(estimate) && {
      key: "mark-won",
      label: "Mark won (verbal yes)",
      icon: <Check size={16} strokeWidth={1.75} />,
      onClick: () => on.won(estimate),
    },
    canMarkEstimateAnnualPrepay(estimate) && {
      key: "annual-prepay",
      label: "Mark annual prepay",
      icon: <DollarSign size={16} strokeWidth={1.75} />,
      onClick: () => on.prepay(estimate),
    },
    !estimate.archivedAt && ["sent", "viewed"].includes(estimate.status) &&
      // Same token gate as the desktop menu — no token, no customer link.
      Boolean(estimate.token) && {
        key: "copy-link",
        label: "Copy",
        icon: <LinkIcon size={16} strokeWidth={1.75} />,
        onClick: () => on.copy(estimate),
      },
    estimateViewMenuItem(estimate, on.viewError),
    Boolean(estimate.estimatorEngine || estimate.agentDraftReview) && {
      key: "engine-review",
      label: "AI draft review",
      icon: <Bot size={16} strokeWidth={1.75} />,
      onClick: () => on.review(estimate),
    },
    estimate.customerId && {
      key: "new-estimate",
      label: "New estimate for customer",
      icon: <FilePlus2 size={16} strokeWidth={1.75} />,
      onClick: () => navigate(newEstimateHref(estimate)),
    },
    ...estimateDocumentMenuItems(estimate, {
      hasLawnLine: estimateHasLawnLine(estimate),
      onOutline: on.outline,
      onAudit: on.audit,
      navigate,
    }),
    markLostMenuItem(estimate, on.lost),
    archiveMenuItem(estimate, on.archive),
    estimate.archivedAt && {
      key: "unarchive",
      label: "Unarchive",
      icon: <ArrowLeft size={16} strokeWidth={1.75} />,
      onClick: () => on.unarchive(estimate),
    },
    estimate.status === "draft" && {
      key: "delete",
      label: "Delete draft",
      icon: <Trash2 size={16} strokeWidth={1.75} />,
      onClick: () => on.remove(estimate),
    },
  ];
}

// What there is to say about one estimate, when there is something to say.
function estimateNotes(e) {
  const visit = e.confirmedAppointment;
  const competitor = e.competitorName || detectCompetitor(e.notes || e.description);
  return [
    ...estimatePriceDisplay(e).secondary,
    competitor && `Also asked ${competitor}`,
    visit && `${visit.linked ? "This visit is booked" : "Has a visit booked"}, ${formatApptShort(visit)}`,
    callOutcomeLine(e.lastCallOutcome),
    stillDecidingLine(e.stillDeciding),
  ].filter(Boolean);
}
// One estimate inside its person's open row: where it stands, what needs a look, and everything that can be done with it.
export function EstimateLine({ estimate, on, toggles, onSoldByChanged }) {
  const navigate = useNavigate();
  const [viewError, setViewError] = useState("");
  const looks = estimateProblems(estimate, on);
  return (
    <div data-estimate-id={estimate.id} className="border-t border-hairline border-zinc-200 py-2 text-14 text-ink-secondary first:border-t-0">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <span className="min-w-0 text-ink-primary [overflow-wrap:anywhere]">
          <span className="font-medium">{estimateStage(estimate)}</span>
          {estimatePriceWords(estimate) && <span className="u-nums font-semibold">, {estimatePriceWords(estimate)}</span>}
          <span className="u-nums text-ink-secondary">, #{shortEstimateRef(estimate.id)}</span>
        </span>
        <RowActionsMenu
          text="More"
          label={`Actions for estimate ${shortEstimateRef(estimate.id)}`}
          items={estimateMenuItems(estimate, { ...on, viewError: setViewError }, toggles, navigate)}
        />
      </div>
      {estimate.serviceInterest && <div>{estimate.serviceInterest}</div>}
      {estimateNotes(estimate).map((note) => <div key={note}>{note}</div>)}
      {looks.length > 0 && (
        <div className="flex flex-wrap gap-x-4">
          {looks.map(({ label, onClick }) => (
            <Button key={label} variant="ghost" className="min-h-11 p-0 !text-alert-fg underline md:min-h-8" onClick={onClick}>{label}</Button>
          ))}
        </div>
      )}
      <EstimateSoldByRow estimate={estimate} onChanged={onSoldByChanged} />
      <ViewErrorNote message={viewError} />
    </div>
  );
}
function EstimatesLoadError({ error, onRetry }) {
  if (!error) return null;
  return (
    <ActionFeedback error onRetry={onRetry} className="mb-3">
      Failed to load estimates: {error.message || String(error)}
    </ActionFeedback>
  );
}

const OPEN_ESTIMATES = "estimates:open";

// The open estimates as last seen, held until the server first answers.
function useLastEstimates(selectedQuote, filter, loading) {
  const [last] = useState(() => (selectedQuote ? null : readLastList(OPEN_ESTIMATES)));
  const [estimates, setEstimates] = useState(last || []);
  // What the server last sent: "archived" rows, "open" ones plus archived wins (which only Won
  // shows, as on desktop), or null before its first answer.
  const [loadedKind, setLoadedKind] = useState(null);
  useKeepLastList(OPEN_ESTIMATES, estimates, loadedKind === "open" && !selectedQuote);
  const held = Boolean(last && !loadedKind && filter !== "archived");
  return { estimates, setEstimates, setLoadedKind, held, blank: loading && !held };
}

// The lead's reason for the reason picked on its estimate.
const LEAD_LOST_REASON = {
  declined_price: "price", declined_competitor: "competitor", declined_timing: "not_ready", not_needed: "no_need",
  diy: "diy", no_response: "no_response",
};
const markLeadLost = (lead, reason) => adminFetch(`/admin/leads/${lead.id}/lost`, {
  method: "POST",
  body: JSON.stringify({ reason: LEAD_LOST_REASON[reason] || "other", seen_status: lead.status, seen_updated_at: lead.updated_at }),
});

// The estimate's buttons for its person's row. A missing one does not apply.
function estimateButtons(e, on, locks, list) {
  const phone = Boolean(e.customerPhone);
  const canSend = canSendEstimate(e) && !e.archivedAt;
  const editable = canEditEstimateInPlace(e);
  const open = isOutWithCustomer(e);
  const button = (show, label, act) => show && { label, onClick: () => act(e) };
  return {
    send: button(canSend && ["draft", "send_failed"].includes(e.status), "Send", on.send),
    resend: button(canSend && open, "Resend", on.send),
    edit: button(editable, "Edit", on.edit),
    book: button(canScheduleEstimate(e), "Book", on.book),
    call: phone && { label: "Call", disabled: locks.isBusy(`call:${e.id}`), onClick: () => on.call(e) },
    text: button(phone, "Text", on.text),
    follow: button(phone && canFollowUp(e), "Follow up", on.follow),
    // Clearing the unsent drafts is sending or deleting each one.
    remove: button(list === "drafts" && e.status === "draft", "Delete", on.remove),
    copy: button(open && Boolean(e.token), "Copy", on.copy),
    extend: button(canExtendEstimate(e), e.status === "expired" ? "Reopen" : "Extend", on.extend),
    reason: button(isPickReasonEstimate(e), "Reason", on.reason),
    unarchive: button(Boolean(e.archivedAt), "Unarchive", on.unarchive),
    price: button(e.status === "accepted", "Price", on.price),
    link: button(e.status === "accepted" && !e.archivedAt && e.bookingLinkEligible === true && phone, "Link", on.link),
    estimate: button(Boolean(e.customerId), "Estimate", on.again),
  };
}

// Everything Leads needs to know about estimates: the rows, what the search finds in them, what a button does, and the
// popups those open. `selectedId` is the one estimate a link asks for, archived or not.
function useEstimateDesk({ search, selectedId }) {
  const navigate = useNavigate();
  const sendEstimate = useEstimateSend();
  const openMessages = useCustomerSms();
  const [reasonTarget, setReasonTarget] = useState(null);
  const [declineTarget, setDeclineTarget] = useState(null); // { estimate, lead }: the lead goes with it
  const outcomeLead = useRef(null); // whose lead goes with a "Not interested"
  const [followUpTarget, setFollowUpTarget] = useState(null);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [saves, setSaves] = useState(0);
  const [confirm, confirmDialog] = useConfirmDialog();
  const typed = useMemo(() => readEstimateSearch(search), [search]);
  const filter = typed.list;
  const archivedShown = filter === "archived";
  const [loading, setLoading] = useState(true);
  const { estimates, setEstimates, setLoadedKind, held, blank } = useLastEstimates(selectedId, filter, loading);
  const [customerPanelId, setCustomerPanelId] = useState(null);
  const [auditTarget, setAuditTarget] = useState(null);
  const [acceptedTarget, setAcceptedTarget] = useState(null);
  const [engineReviewTarget, setEngineReviewTarget] = useState(null);
  const [extendTarget, setExtendTarget] = useState(null);
  const [outlineTarget, setOutlineTarget] = useState(null);
  const [scheduleEstimate, setScheduleEstimate] = useState(null);
  const { lastMutation } = useIntelligenceBarActions();
  const estimatesRefresh =
    lastMutation?.domain === "estimate" ? lastMutation.id : null;
  const activeFilterRef = useRef(filter);
  activeFilterRef.current = filter;
  const estimatesRequestRef = useRef(0);
  const foregroundRequestRef = useRef(null);
  const queuedSilentRefreshRef = useRef(false);
  // A quiet read waits for the one someone is watching, and says nothing when it fails. `saved`: a save here can move
  // the lead too, so Leads reads it again.
  const refreshEstimates = useCallback(({ silent = false, saved = !silent } = {}) => {
    if (saved) setSaves((n) => n + 1);
    if (silent && foregroundRequestRef.current !== null) {
      queuedSilentRefreshRef.current = true;
      return;
    }
    const requestId = ++estimatesRequestRef.current;
    const current = () => requestId === estimatesRequestRef.current;
    if (!silent) {
      foregroundRequestRef.current = requestId;
      setError(null);
    }
    const loadFilter = activeFilterRef.current;
    const ownRead = selectedId || loadFilter === "archived";
    (ownRead ? fetchEstimatePipelineRows(loadFilter, selectedId) : fetchEstimateAnalyticsRows())
      .then(({ rows, truncated: capped }) => {
        if (!current()) return;
        setLoadedKind(loadFilter === "archived" ? "archived" : "open");
        setEstimates(rows);
        setTruncated(!!capped);
        setError(null);
      })
      .catch((err) => {
        if (!current() || silent) return;
        if (selectedId) setEstimates([]);
        setError(err);
      })
      .finally(() => {
        if (current()) setLoading(false);
        if (foregroundRequestRef.current === requestId) foregroundRequestRef.current = null;
        if (!current() || !queuedSilentRefreshRef.current) return;
        queuedSilentRefreshRef.current = false;
        refreshEstimates({ silent: true });
      });
  }, [selectedId]);
  const callOutcomes = useCallOutcomes({
    setEstimates,
    refresh: refreshEstimates,
    onNotInterested: (estimate) => setDeclineTarget({ estimate, lead: outcomeLead.current }),
    notify: setNotice,
  });
  useEffect(() => {
    setLoading(true);
    refreshEstimates({ saved: false });
    // A filter change or unmount invalidates every callback of the old load.
    return () => {
      estimatesRequestRef.current += 1;
    };
  }, [archivedShown, refreshEstimates, estimatesRefresh]);
  useQuietReloadOnList(filter, refreshEstimates);
  const toggles = useEstimateToggles({ adminFetch, applyToRows: setEstimates, refreshEstimates, confirm, notify: setNotice });
  const actionLocks = useActionLocks();
  const markEstimateAccepted = useCallback(
    async (e) => {
      // A commercial proposal win auto-creates the customer when none is linked.
      // It makes no invoice: each visit bills when it is completed.
      const proposalInvoiceMode = !!e.isCommercialProposal && !!e.billByInvoice;
      const confirmMsg = proposalInvoiceMode
        ? `Mark ${e.customerName || "this proposal"} as won?\n\nThis stamps the proposal as won and creates the customer if none is linked. No invoice is created now: each visit is billed once when it is completed, including any one-time work booked on it. The customer is NOT texted and NOT auto-scheduled.`
        : e.isCommercialProposal
          ? `Mark ${e.customerName || "this proposal"} as won?\n\nThis stamps the proposal as won and creates the customer if none is linked. The customer is NOT texted, NOT auto-scheduled, and NO invoice is created — bill it from the proposal when ready.`
          : `Mark ${e.customerName || "this customer"} as accepted from a verbal yes?\n\nThis stamps the estimate as won for the funnel and activates the customer. The customer is NOT texted, NOT auto-scheduled, and NO setup or annual prepay invoice is created — use the customer link for annual prepay, or schedule the visit on the calendar and draft any invoice manually.`;
      if (!(await confirm(confirmMsg, { confirmLabel: "Mark won" }))) return;
      if (!actionLocks.enter(`mark-accepted:${e.id}`)) return;
      try {
        const result = await adminFetch(`/admin/estimates/${e.id}/mark-accepted`, {
          method: "POST",
          body: JSON.stringify({ source: "verbal_yes" }),
        });
        refreshEstimates();
        const notes = [];
        if (result?.createdCustomer?.id) {
          notes.push("A new customer record was created from the proposal.");
        }
        if (result?.warnings?.length) notes.push(...result.warnings);
        if (notes.length) setNotice({ text: `Marked won:\n\n${notes.join("\n")}` });
      } catch (err) {
        setNotice({ error: true, text: "Mark accepted failed: " + err.message });
      } finally {
        actionLocks.leave(`mark-accepted:${e.id}`);
      }
    },
    [actionLocks, confirm, refreshEstimates],
  );
  const markEstimateAnnualPrepayAccepted = useCallback(
    async (e) => {
      const annualAmount =
        e.annualTotal > 0 ? e.annualTotal : (e.monthlyTotal || 0) * 12;
      if (
        !(await confirm(
          `Mark ${e.customerName || "this customer"} as accepted for annual prepay?\n\nThis activates the customer, creates a pending annual prepay invoice${annualAmount > 0 ? ` for about $${annualAmount.toFixed(2)}` : ""}, and creates the renewal term. The customer is NOT texted, NOT emailed, and NOT auto-scheduled.`,
          { confirmLabel: "Mark annual prepay" },
        ))
      )
        return;
      if (!actionLocks.enter(`annual-prepay:${e.id}`)) return;
      try {
        const result = await adminFetch(`/admin/estimates/${e.id}/mark-accepted`, {
          method: "POST",
          body: JSON.stringify({
            source: "verbal_annual_prepay",
            billingTerm: "prepay_annual",
          }),
        });
        refreshEstimates();
        if (result?.warnings?.length) {
          setNotice({
            text: `Marked annual prepay accepted, but:\n\n${result.warnings.join("\n")}`,
          });
        }
      } catch (err) {
        setNotice({ error: true, text: `Failed to mark annual prepay accepted: ${err.message}` });
      } finally {
        actionLocks.leave(`annual-prepay:${e.id}`);
      }
    },
    [actionLocks, confirm, refreshEstimates],
  );
  const sendBookingLink = useCallback(
    async (e) => {
      if (!e.customerPhone) {
        setNotice({ error: true, text: "No phone on file for this estimate — can't text a booking link." });
        return;
      }
      const ok = await confirm(`Text ${e.customerName || "the customer"} a booking link so they can self-schedule?`, { confirmLabel: "Text booking link" });
      if (!ok) return;
      if (!actionLocks.enter(`send-booking:${e.id}`)) return;
      try {
        await adminFetch(`/admin/estimates/${e.id}/send-booking-link`, {
          method: "POST",
        });
        refreshEstimates();
      } catch (err) {
        setNotice({ error: true, text: "Send booking link failed: " + err.message });
      } finally {
        actionLocks.leave(`send-booking:${e.id}`);
      }
    },
    [actionLocks, confirm, refreshEstimates],
  );
  const archiveEstimate = useCallback(
    async (e) => {
      const ok = await confirm(`Archive this ${e.status} estimate? Search "archived" to find it again.`, { confirmLabel: "Archive" });
      if (!ok) return;
      if (!actionLocks.enter(`archive:${e.id}`)) return;
      try {
        await adminFetch(`/admin/estimates/${e.id}/archive`, { method: "POST" });
        refreshEstimates();
      } catch (err) {
        setNotice({ error: true, text: "Archive failed: " + err.message });
      } finally {
        actionLocks.leave(`archive:${e.id}`);
      }
    },
    [actionLocks, confirm, refreshEstimates],
  );
  const unarchiveEstimate = useUnarchiveEstimate(actionLocks, refreshEstimates, setNotice);
  const deleteDraft = useDeleteDraftEstimate(actionLocks, refreshEstimates, confirm, setNotice);
  const found = useMemo(
    () => (selectedId ? estimates : findEstimates(estimates, search, typed, callOutcomes)),
    [selectedId, estimates, search, typed, callOutcomes],
  );
  const send = async (e) => {
    try {
      if (await sendEstimate(e.id)) refreshEstimates();
    } catch (err) {
      setNotice({ error: true, text: "Send failed: " + err.message });
    }
  };
  const call = async (e) => {
    if (!(await confirm(
      `Call ${e.customerName || "customer"} at ${e.customerPhone}?\n\nWaves will call your phone first — press 1 to connect.`,
      { confirmLabel: "Call" },
    ))) return;
    if (!actionLocks.enter(`call:${e.id}`)) return;
    try {
      const r = await adminFetch("/admin/communications/call", {
        method: "POST",
        body: JSON.stringify({ to: e.customerPhone, fromNumber: "+19412975749", customerIdHint: e.customerId || undefined }),
      });
      if (!r?.success) setNotice({ error: true, text: "Call failed: " + (r?.error || "unknown error") });
      else if (filter === "call_today" && isCallTodayEstimate(e)) callOutcomes.hold(e);
    } catch (err) {
      setNotice({ error: true, text: "Call failed: " + err.message });
    } finally {
      actionLocks.leave(`call:${e.id}`);
    }
  };
  const on = {
    send,
    call,
    text: (e) => void openEstimateMessages(e, openMessages),
    edit: (e) => navigate(`/admin/estimates?editEstimateId=${e.id}`),
    again: (e) => navigate(newEstimateHref(e)),
    copy: (e) => copyEstimateLink(e, setNotice),
    audit: (estimate, focus = "all") => setAuditTarget({ estimate, focus }),
    lost: (estimate, lead) => setDeclineTarget({ estimate, lead }),
    won: markEstimateAccepted,
    prepay: markEstimateAnnualPrepayAccepted,
    link: sendBookingLink,
    archive: archiveEstimate,
    unarchive: unarchiveEstimate,
    remove: deleteDraft,
    price: setAcceptedTarget,
    book: setScheduleEstimate,
    extend: setExtendTarget,
    outline: setOutlineTarget,
    review: setEngineReviewTarget,
    reason: setReasonTarget,
    follow: setFollowUpTarget,
  };
  const reload = useCallback(() => refreshEstimates({ silent: true }), [refreshEstimates]);
  const dialogs = (
    <>
      {confirmDialog}
      {customerPanelId && (
        <CustomerEstimatesPanel
          customerId={customerPanelId}
          onClose={() => setCustomerPanelId(null)}
          onEstimateChanged={refreshEstimates}
        />
      )}
      {auditTarget && (
        <EstimatePricingAuditModal
          estimate={auditTarget.estimate || auditTarget}
          initialFocus={auditTarget.focus || "all"}
          onClose={() => setAuditTarget(null)}
        />
      )}
      <AcceptedEstimatePanel
        estimate={acceptedTarget}
        onTarget={setAcceptedTarget}
        onAudit={setAuditTarget}
        onCustomer={setCustomerPanelId}
      />
      {engineReviewTarget && (
        <EngineReviewModal
          estimate={engineReviewTarget}
          onClose={() => setEngineReviewTarget(null)}
        />
      )}
      {extendTarget && (
        <ExtendEstimateModalV2
          estimate={extendTarget}
          onClose={() => setExtendTarget(null)}
          onExtended={() => {
            setExtendTarget(null);
            refreshEstimates();
          }}
        />
      )}
      {reasonTarget && (
        <DeclineModalV2
          estimate={reasonTarget}
          reasonOnly
          onClose={() => setReasonTarget(null)}
          onSaved={() => {
            setReasonTarget(null);
            refreshEstimates();
          }}
        />
      )}
      {/* Opened by a Call today row's "Follow up" tap. A sent text stamps the estimate, which takes the row off Call today
          (a row a call from the list was holding too). */}
      {followUpTarget && (
        <FollowUpModalV2
          estimate={followUpTarget}
          onClose={() => setFollowUpTarget(null)}
          onSent={(sentId) => {
            callOutcomes.release(sentId || followUpTarget?.id);
            setFollowUpTarget(null);
            refreshEstimates();
          }}
        />
      )}
      <ScheduleEstimateDialog
        estimate={scheduleEstimate}
        onClose={() => setScheduleEstimate(null)}
        refreshEstimates={refreshEstimates}
      />
      {/* Marks the estimate lost, and its lead with it, so the person leaves the open list once. */}
      {declineTarget && (
        <DeclineModalV2
          estimate={declineTarget.estimate}
          onClose={() => setDeclineTarget(null)}
          onSaved={async (reason) => {
            const { lead } = declineTarget;
            setDeclineTarget(null);
            if (lead) await markLeadLost(lead, reason).catch((err) => setNotice({ error: true, text: `The estimate is lost. The lead is still open: ${err.message}` }));
            refreshEstimates();
          }}
        />
      )}
      {outlineTarget && (
        <ServiceOutlineComposerModal
          estimate={outlineTarget}
          adminFetch={adminFetch}
          onClose={() => setOutlineTarget(null)}
          onChanged={() => refreshEstimates()}
        />
      )}
    </>
  );
  return {
    on, dialogs, found, estimates, typed, failed: Boolean(error), held, blank, error, truncated, saves,
    loaded: !loading,
    reload,
    canWin: (e) => Boolean(e) && canMarkEstimateWon(e),
    canLose: (e) => Boolean(e) && canMarkEstimateLost(e),
    price: estimatePriceWords,
    source: (e) => <EstimateSource source={e?.source} />,
    problem: (e) => (e && isOpenEstimate(e) ? estimateProblems(e, on)[0] : null),
    buttons: (e) => estimateButtons(e, on, actionLocks, filter),
    openHistory: setCustomerPanelId,
    renderEstimate: (e, lead) => <EstimateLine key={e.id} estimate={e} on={{ ...on, lost: (row) => on.lost(row, lead) }} toggles={toggles} onSoldByChanged={refreshEstimates} />,
    outcomes: (e, lead) => filter === "call_today" && e && (
      <CallOutcomeButtons estimate={e} onPick={(row, outcome) => { outcomeLead.current = lead; callOutcomes.save(row, outcome); }} saving={callOutcomes.saving.has(e.id)} className="mt-2" />
    ),
    above: (
      <>
        <ActionNotice notice={notice} />
        <EstimatesLoadError error={error} onRetry={() => { setLoading(true); refreshEstimates(); }} />
        <ViewErrorNote message={callOutcomesUnreadNote(estimates, filter)} className="mb-3" />
        <DraftsTriageBanner filter={filter} rows={found} />
      </>
    ),
  };
}

function useActionLocks() {
  const ref = useRef(new Set());
  const [keys, setKeys] = useState(() => new Set());
  const enter = useCallback((key) => {
    if (ref.current.has(key)) return false;
    ref.current.add(key);
    setKeys(new Set(ref.current));
    return true;
  }, []);
  const leave = useCallback((key) => {
    if (ref.current.delete(key)) setKeys(new Set(ref.current));
  }, []);
  const isBusy = useCallback((key) => keys.has(key), [keys]);
  return useMemo(() => ({ enter, leave, isBusy }), [enter, leave, isBusy]);
}

function useUnarchiveEstimate(actionLocks, refreshEstimates, notify) {
  return useCallback(
    async (e) => {
      if (!actionLocks.enter(`unarchive:${e.id}`)) return;
      try {
        await adminFetch(`/admin/estimates/${e.id}/unarchive`, {
          method: "POST",
        });
        refreshEstimates();
      } catch (err) {
        notify({ error: true, text: "Unarchive failed: " + err.message });
      } finally {
        actionLocks.leave(`unarchive:${e.id}`);
      }
    },
    [actionLocks, notify, refreshEstimates],
  );
}

function useDeleteDraftEstimate(actionLocks, refreshEstimates, confirm, notify) {
  return useCallback(
    (e) =>
      deleteDraftEstimate({
        estimate: e,
        actionLocks,
        performDelete: () => adminFetch(`/admin/estimates/${e.id}`, { method: "DELETE" }),
        onDeleted: refreshEstimates,
        confirm,
        notify,
      }),
    [actionLocks, confirm, notify, refreshEstimates],
  );
}

// Leads, with the estimates each person has. A link to one estimate shows its person alone.
function LeadsTab({ newLeadRequest }) {
  const [params] = useSearchParams();
  const selectedId = params.get("estimateId") || params.get("selectedQuote");
  // A link that names a list reads as its words from the first paint, so the rows load once.
  const linked = estimateListWords(readLinkedEstimateFilter(params));
  const desk = useEstimateDesk({ search: linked || params.get("leadSearch") || params.get("search") || "", selectedId });
  // The same link on an open page asks for fresh rows: someone may have been called since.
  const last = useRef(linked);
  const { reload } = desk;
  useEffect(() => {
    if (linked && linked !== last.current) reload();
    last.current = linked;
  }, [linked, reload]);
  return (
    <>
      <LeadsSection newLeadRequest={newLeadRequest} desk={desk} selectedEstimateId={selectedId} />
      {desk.dialogs}
    </>
  );
}

function EstimatesWorkspace() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [newLeadRequest, setNewLeadRequest] = useState(0);
  const readLeadPrefill = useCallback((params) => {
    // `leadId` predates the consolidated Pipeline and has two meanings:
    // old lead-alert links use it to select a lead, while estimate-builder
    // links pair it with tab=new. Keep the legacy alert on the Leads tab so
    // LeadsSection can normalize it to the canonical `lead` key.
    const estimatePrefillRequested =
      params.get("tab") === "new" ||
      [
        "customerId",
        "address",
        "customerName",
        "customerPhone",
        "customerEmail",
        "serviceInterest",
        "editEstimateId",
        "moveId",
        "first_name",
        "last_name",
        "phone",
        "email",
        "service_interest",
      ].some((key) => params.has(key));
    const legacyName = [params.get("first_name"), params.get("last_name")]
      .filter(Boolean)
      .join(" ")
      .trim();
    return {
      leadId: estimatePrefillRequested ? params.get("leadId") || "" : "",
      customerId: params.get("customerId") || "",
      address: params.get("address") || "",
      customerName: params.get("customerName") || legacyName,
      customerPhone: params.get("customerPhone") || params.get("phone") || "",
      customerEmail: params.get("customerEmail") || params.get("email") || "",
      serviceInterest:
        params.get("serviceInterest") || params.get("service_interest") || "",
      // Reopen this existing estimate in the builder for in-place editing
      // (set by the row menus' "Edit estimate" action).
      editEstimateId: params.get("editEstimateId") || "",
      // Start a new-home estimate for this customer move (Moving card).
      moveId: params.get("moveId") || "",
    };
  }, []);
  const incoming = useMemo(() => readLeadPrefill(searchParams), [readLeadPrefill, searchParams]);
  const hasIncoming = Object.values(incoming).some(Boolean);
  const [prefill, setPrefill] = useState(incoming);
  const hasPrefill = Object.values(prefill).some(Boolean);
  // Estimates has been part of Leads since 2026-12-25: a link to that tab opens Leads.
  const tabParam = searchParams.get("tab");
  const initialTab = TABS.includes(tabParam) ? tabParam : null;
  const linkedList = readLinkedEstimateFilter(searchParams);

  // Prefill (editEstimateId / lead / customer seeding) must win over a tab
  // param: the legacy /admin/estimates redirect injects tab=estimates into
  // prefill links that omit tab=new, and mounting on any tab other than "new"
  // lets the leave-create-tab cleanup effect below wipe the prefill in the
  // very first effects pass — the builder then opens blank. The URL-watcher
  // effect resolves incoming prefill to the "new" tab anyway; starting there
  // keeps the initial state consistent with it.
  const [activeTab, setActiveTab] = useState(hasPrefill ? "new" : initialTab || "leads");

  // Usage beacon for the tab that actually renders. searchParams is a dep so a same-route handoff that does not move
  // the tab (a new prefill while on the builder) says it again.
  useRenderedTabBeacon("/admin/pipeline", activeTab, [searchParams]);

  // A same-route action can supply new builder details without remounting the workspace.
  useEffect(() => {
    // "New estimate" without details means a blank one, also while a saved quote is open.
    if (hasIncoming || initialTab === "new") setPrefill(incoming);
    setActiveTab(hasIncoming ? "new" : initialTab || "leads");
  }, [incoming, hasIncoming, initialTab]);

  // ?view=call_today (the 9 AM push) and ?filter=drafts (the unsent-draft bell) type their list in the search box.
  useEffect(() => {
    if (!linkedList) return;
    setSearchParams({ leadSearch: estimateListWords(linkedList) }, { replace: true });
  }, [linkedList, setSearchParams]);

  // Drop lead/customer prefill once the operator leaves the Create Estimate
  // tab, so the next blank "Create Estimate" doesn't reopen seeded with the
  // previous customer's address/contact (EstimateToolViewV2 seeds its form
  // from the initial* props). Mobile + desktop now share the tab header; this
  // replaces the old mobile-only clearPrefill() the create/back handlers ran.
  useEffect(() => {
    if (activeTab === "new" || !hasPrefill) return;
    setPrefill({
      leadId: "",
      customerId: "",
      address: "",
      customerName: "",
      customerPhone: "",
      customerEmail: "",
      serviceInterest: "",
      editEstimateId: "",
      moveId: "",
    });
  }, [activeTab, hasPrefill]);
  const selectTab = useCallback((key) => {
    setNewLeadRequest(0);
    setActiveTab(key);
    const next = new URLSearchParams(searchParams);
    // leadsTab and followup named parts of Leads that are gone; old links still carry them.
    [...PREFILL_PARAM_KEYS, "leadsTab", "followup", "estimateId", "selectedQuote"].forEach((k) => next.delete(k));
    if (key === "leads") next.delete("tab");
    else next.set("tab", key);
    setSearchParams(next, { replace: false });
  }, [searchParams, setSearchParams]);
  const openList = (list) => setSearchParams(list === "new" ? { leadStatus: "new" } : { filter: list });
  return (
    <UiSurface
      density={activeTab === "new" ? "legacy" : "comfortable"}
      className="mx-auto max-w-[1400px] text-ui-body text-ink-primary"
    >
      <MobileActionScope>
      <PipelineCommandHeader
        activeTab={activeTab}
        onTabChange={selectTab}
        onNewLead={() => setNewLeadRequest((value) => value + 1)}
      />
      {/* Unmount immediately on prefill. Otherwise the queue consumes the builder's
          leadId as a legacy notification before the tab effect can run. */}
      {activeTab === "leads" && !hasIncoming && (
        <LeadsTab newLeadRequest={newLeadRequest} />
      )}
      {activeTab === "dashboard" && <QuotesDashboard readEstimates={fetchEstimateAnalyticsRows} onList={openList} />}
      {activeTab === "new" && (
        <Suspense fallback={<div className="p-6 text-14 text-ink-secondary">Loading estimator…</div>}>
          <EstimateSendProvider onSent={() => selectTab("leads")}><EstimateToolViewV2 sayIt
            initialLeadId={prefill.leadId}
            initialCustomerId={prefill.customerId}
            initialAddress={prefill.address}
            initialCustomerName={prefill.customerName}
            initialCustomerPhone={prefill.customerPhone}
            initialCustomerEmail={prefill.customerEmail}
            initialServiceInterest={prefill.serviceInterest}
            editEstimateId={prefill.editEstimateId}
            moveId={prefill.moveId}
            onBack={() => selectTab("leads")}
            onStartNew={() => {
              setPrefill(readLeadPrefill(new URLSearchParams()));
              selectTab("new");
            }}
            onDraftSaved={(id) => {
              const next = new URLSearchParams(searchParams);
              PREFILL_PARAM_KEYS.forEach((key) => next.delete(key));
              next.set("tab", "new");
              next.set("editEstimateId", id);
              setSearchParams(next, { replace: true });
            }}
          /></EstimateSendProvider>
        </Suspense>
      )}
    </MobileActionScope></UiSurface>
  );
}
export default function EstimatesPageV2() {
  return (
    <EstimateSendProvider>
      <EstimatesWorkspace />
    </EstimateSendProvider>
  );
}
