// admin-ui-standard: v1
import AdminLink from "../../components/admin/AdminLink";
import { useRowDialogs } from "../../hooks/useRowDialogs";
import { OpenRecordForAsk } from "../../hooks/useIntelligenceBarPageData";
import { useTabReady } from "../../hooks/useMobileTabTiming";
import { HoldUntilFresh } from "../../hooks/usePhoneListReturn";
import { keepLastList, readLastList, warmLastList } from "../../lib/adminReadCache";
import { useCustomerSms } from "../../components/admin/customer360/CustomerSmsPanel";
import React, {
  useState,
  useEffect,
  useCallback,
  useLayoutEffect,
  useRef,
  useMemo,
} from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { callViaBridge } from "../../components/admin/CallBridgeLink";
import AuthenticatedCallAudio from "../../components/admin/AuthenticatedCallAudio";
import { renderWithDidYouMean } from "../../components/admin/DidYouMean";
import LeadDetails, { formatLeadAddress } from "../../components/admin/LeadDetails";
import { HeardAboutSelect } from "../../components/admin/LeadHeardAbout";
import useIsMobile from "../../hooks/useIsMobile";
import { isAdminLogin } from "../../lib/adminAuth";
import PersonRow from "./quotes/PersonRow";
import { draftHold, groupPeople, isOutWithCustomer, orderPeople, stageWord } from "./quotes/quote-people";
import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Field,
  Input,
  SearchInput,
  Select,
  TablePagination,
  Textarea,
  UiSurface,
  cn,
  useConfirmDialog,
} from "../../components/ui";
import { LOST_REASONS } from "../../lib/leadLostReasons";
import { etDateString } from "../../lib/timezone";
import { isConsultationVisit } from "../../lib/consultationVisit";
import { appointmentStartTimes, bookLeadAppointment, leadAppointmentDraft, withAppointmentService } from "../../lib/leadAppointmentDraft";
import { leadServiceAddress } from "../../utils/format-address";
const API_BASE = import.meta.env.VITE_API_URL || "/api";

const leadName = (lead) => [lead.first_name, lead.last_name].filter(Boolean).join(" ");

const CONTACT_EVIDENCE_LABELS = new Map([
  ["live_conversation", "Contacted after a live conversation"],
  ["assessment_booked", "Contacted after an assessment was booked"],
  ["assessment_completed", "Contacted after an assessment was completed"],
]);

function contactEvidenceDetails(activity) {
  if (activity?.activity_type !== "status_change" || !activity.metadata)
    return null;

  let metadata;
  try {
    metadata =
      typeof activity.metadata === "string"
        ? JSON.parse(activity.metadata)
        : activity.metadata;
  } catch {
    return null;
  }

  const label = CONTACT_EVIDENCE_LABELS.get(metadata?.evidenceType);
  if (!label) return null;

  const evidenceId = String(metadata?.evidenceId || "").trim();
  const safeId = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(evidenceId)
    ? evidenceId
    : "";
  const reference =
    safeId.length > 16
      ? `${safeId.slice(0, 8)}…${safeId.slice(-4)}`
      : safeId;

  return { label, reference };
}

// New Lead form notes live only in the "created" activity's metadata.
function createdActivityNotes(activity) {
  if (activity?.activity_type !== "created" || !activity.metadata) return "";
  try {
    const metadata =
      typeof activity.metadata === "string"
        ? JSON.parse(activity.metadata)
        : activity.metadata;
    return typeof metadata?.notes === "string" ? metadata.notes.trim() : "";
  } catch {
    return "";
  }
}

function ContactEvidenceExplanation({ activity }) {
  const details = contactEvidenceDetails(activity);
  if (!details) return null;

  return (
    <div className="mt-[2px] text-zinc-900">
      {details.label}
      {details.reference && (
        <span className="text-ink-secondary">
          {" "}· Evidence reference {details.reference}
        </span>
      )}
    </div>
  );
}

// The catalog-style service name when the server sends one
// (GATE_LEAD_SERVICE_DISPLAY), else the text the lead was saved with.
function leadServiceName(lead) {
  return lead.service_display || lead.service_interest || "";
}

// Open promises on this lead's calls (call_commitments) — same data the
// Communications → Owed tab works from, rendered in this file's own inline
// style system. Renders nothing when nothing is owed.
// A failed load keeps the last rows it had and says so (an empty rollup
// must mean nothing is owed, never that the request failed); a failed
// action is shown beside the controls. The rollup shows up to
// LEAD_OWED_LIMIT rows and says when more are owed (the Owed tab is the
// full queue) instead of silently truncating.
const LEAD_OWED_LIMIT = 10;
function LeadOwedPromises({ leadId }) {
  const et = (v) =>
    v
      ? new Date(v).toLocaleString("en-US", {
          timeZone: "America/New_York",
          month: "short",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        })
      : "";
  const [rows, setRows] = useState([]);
  const [enabled, setEnabled] = useState(true);
  const [busyId, setBusyId] = useState(null);
  const [error, setError] = useState(null);
  const load = useCallback(async () => {
    if (!leadId) return;
    try {
      const data = await adminFetch(`/admin/call-recordings/commitments/open?lead_id=${encodeURIComponent(leadId)}&limit=${LEAD_OWED_LIMIT + 1}`);
      setRows(data.commitments || []);
      setEnabled(data.enabled !== false);
      setError(null);
    } catch (err) {
      setError(err.message || "Could not load what is owed on this lead.");
    }
  }, [leadId]);
  useEffect(() => {
    setRows([]);
    setError(null);
    load();
  }, [load]);
  const act = async (row, action) => {
    if (busyId) return;
    setBusyId(row.id);
    try {
      await adminFetch(`/admin/call-recordings/commitments/${encodeURIComponent(row.id)}`, { method: "PATCH", body: JSON.stringify({ action, expected_at: row.updated_at }) });
      await load();
    } catch (err) {
      setError(err.message || "That change did not save.");
    } finally {
      setBusyId(null);
    }
  };
  if (!rows.length && !error) return null;
  return (
    <div data-testid="lead-owed" className="mt-[12px]">
      <h4 className="m-0 mb-[8px] text-zinc-900 text-ui-body">Owed on this lead</h4>
      {error && (
        <ActionFeedback error onRetry={load} className="mb-2">{error}</ActionFeedback>
      )}
      {rows.slice(0, LEAD_OWED_LIMIT).map((row) => (
        <Card
          key={row.id}
          className={`mb-[8px] p-[10px] text-ui-body text-zinc-900 ${row.overdue ? "border-alert-fg" : ""}`}
        >
          <div className="mb-[4px]">
            <strong>
              {row.party === "waves" ? "Waves promised" : "Customer agreed"}:
            </strong>{" "}
            {row.description}
          </div>
          <div
            className={`mb-[6px] ${row.overdue ? "text-alert-fg" : "text-ink-secondary"}`}
          >
            {row.overdue
              ? "Overdue"
              : row.effective_due_at || row.due_at
                ? `Due ${et(row.effective_due_at || row.due_at)} ET`
                : "No due time"}
            {" · call "}
            {et(row.call_started_at)} ET
          </div>
          {enabled && (
            <div className="grid grid-cols-2 gap-2 md:flex">
              <Button disabled={busyId === row.id} onClick={() => act(row, "fulfill")}>Done</Button>
              <Button variant="ghost" disabled={busyId === row.id} onClick={() => act(row, "dismiss")}>Dismiss</Button>
            </div>
          )}
        </Card>
      ))}
      {rows.length > LEAD_OWED_LIMIT && (
        <div className="text-ink-secondary text-ui-body">
          More promises are owed on this lead —{" "}
          <AdminLink href="/admin/communications#tab=owed" className="text-zinc-900">
            open the Owed tab
          </AdminLink>{" "}
          for the full queue.
        </div>
      )}
    </div>
  );
}
function adminFetch(path, opts = {}) {
  return fetch(`${API_BASE}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...opts.headers,
    },
    body: opts.body
      ? typeof opts.body === "string"
        ? opts.body
        : JSON.stringify(opts.body)
      : undefined,
  }).then(async (r) => {
    if (!r.ok) {
      // Surface the server's error/code/match so callers can branch on
      // structured 409s (e.g. EMAIL_MATCH_CONFIRM) instead of status alone.
      let body = null;
      try {
        body = await r.clone().json();
      } catch {
        body = null;
      }
      const err = new Error(body?.error || `HTTP ${r.status}`);
      err.status = r.status;
      err.code = body?.code || null;
      err.match = body?.match || null;
      err.candidates = body?.candidates || null;
      throw err;
    }
    return r.json();
  });
}
const STATUSES = [
  "new",
  "contacted",
  "estimate_sent",
  "estimate_viewed",
  "won",
  "lost",
  "unresponsive",
  "disqualified",
  "duplicate",
  "handled",
];
// Timeline badges show plain words, not the stored code ("ai_triage" reads "AI triage").
const activityLabel = (type) => stageWord(String(type || "activity")).replace(/\b(ai|sms|qa)\b/gi, (word) => word.toUpperCase());
// Mirrors the server's expansion of the virtual `open` filter (admin-leads
// OPEN_LEAD_STATUSES).
const OPEN_FILTER_STATUSES = [
  "new",
  "contacted",
  "estimate_sent",
  "estimate_viewed",
];
const LEAD_TYPES = [
  "inbound_call",
  "inbound_sms",
  "form_submission",
  "chat_widget",
  "walk_in",
  "referral",
  "ai_agent",
  "voicemail",
  "email_inquiry",
];
const LEADS_REFRESH_MS = 10_000;
const EXPANDED_LEAD_REFRESH_MS = 15_000;
function isPageVisible() {
  return (
    typeof document === "undefined" || document.visibilityState !== "hidden"
  );
}
function leadEstimateParams(lead) {
  const params = new URLSearchParams({
    tab: "new",
  });
  const customerName = [lead.first_name, lead.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  if (lead.id) params.set("leadId", lead.id);
  if (customerName) params.set("customerName", customerName);
  if (lead.phone) params.set("customerPhone", lead.phone);
  if (lead.email) params.set("customerEmail", lead.email);
  const address = leadServiceAddress(lead);
  if (address) params.set("address", address);
  if (lead.service_interest)
    params.set("serviceInterest", lead.service_interest);
  return params;
}

function fmtCallDuration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function LeadBadge({ label, tone = "neutral", className }) {
  // The old inline-styled badge had whiteSpace: "nowrap"; the shared Badge
  // primitive doesn't supply it, so a multiword label (or one squeezed
  // into a narrow table column) can wrap into a malformed two-line chip.
  return (
    <Badge tone={tone} className={`whitespace-nowrap ${className || ""}`}>
      {label}
    </Badge>
  );
}
const RECONCILIATION_EVIDENCE_LABELS = {
  live_conversation: "Live conversation",
  assessment_booked: "Assessment booked",
  assessment_completed: "Assessment completed",
};
function LeadStatusReviewPanel({ reconciliation }) {
  if (!reconciliation) return null;
  const isReview = reconciliation.status === "review";
  const isUnavailable = reconciliation.status === "unavailable";
  const label = isReview
    ? "Review needed"
    : isUnavailable
      ? "Unavailable"
      : reconciliation.status === "not_evaluated"
        ? "Not evaluated"
        : "No conflict";
  return (
    <Card
      className={`mb-[14px] p-[14px] ${isReview ? "border-alert-fg" : "border-zinc-200"}`}
      aria-label="Status review"
    >
      <div className="flex flex-wrap items-center gap-[8px] mb-[8px]">
        <h4 className="m-0 text-zinc-900 text-ui-body font-medium">
          Status review
        </h4>
        <LeadBadge label={label} tone={isReview ? "alert" : "neutral"} />
      </div>
      <p className="m-0 text-ui-body text-zinc-900">
        {reconciliation.summary}
      </p>
      {reconciliation.findings?.map((finding, index) => (
        <div
          key={`${finding.code}-${finding.evidence?.id || index}`}
          className="mt-[10px] border-l-2 border-solid border-zinc-300 pl-[10px] text-ui-body text-zinc-900"
        >
          {finding.message}
          {finding.evidence && (
            <div className="mt-[3px] text-ink-secondary">
              {RECONCILIATION_EVIDENCE_LABELS[finding.evidence.type] ||
                finding.evidence.type}
              {finding.evidence.id ? ` · ${finding.evidence.id}` : ""}
              {finding.evidence.occurred_at
                ? ` · ${new Date(finding.evidence.occurred_at).toLocaleString("en-US", { timeZone: "America/New_York" })} ET`
                : ""}
            </div>
          )}
        </div>
      ))}
      <p className="m-[10px_0_0] text-ui-body text-ink-secondary">
        Read-only preview for this lead and recent assessment evidence. No
        status changes or customer messages were made.
        {reconciliation.scope?.assessment_limit
          ? ` Shows up to ${reconciliation.scope.assessment_limit} recent assessments.`
          : ""}
        {reconciliation.scope?.assessment_truncated
          ? " Older assessments were not checked."
          : ""}
      </p>
    </Card>
  );
}
function LeadField({
  label,
  value,
  onChange,
  type,
  placeholder,
  className,
  options,
  required = false,
}) {
  const control = options ? (
    <Select
      value={value || ""}
      onChange={(event) => onChange(event.target.value)}
      className={className}
      required={required}
    >
      <option value="">{required ? "Choose" : "None"}</option>
      {options.map((option) => (
        <option key={option.value || option} value={option.value || option}>
          {option.label || option}
        </option>
      ))}
    </Select>
  ) : (
    <Input
      type={type || "text"}
      value={value || ""}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
      className={className}
      required={required}
    />
  );
  return label ? (
    <Field label={label} required={required} className="mb-3">
      {control}
    </Field>
  ) : (
    control
  );
}
function LeadDialog({ title, onClose, size, error, action, children }) {
  return (
    <Dialog open onClose={onClose} size={size}>
      <DialogHeader className="flex items-center justify-between gap-3">
        <DialogTitle className="m-0">{title}</DialogTitle>
        <Button variant="ghost" onClick={onClose} aria-label="Close" className="min-w-11">
          ×
        </Button>
      </DialogHeader>
      <DialogBody>
        {children}
        {error && <p role="alert" className="m-0 mt-3 text-ui-body text-alert-fg">{error}</p>}
      </DialogBody>
      {action && (
        <DialogFooter>
          <Button variant="ghost" onClick={onClose}>Cancel</Button>
          <Button loading={action.loading} disabled={action.disabled} onClick={action.onClick}>{action.label}</Button>
        </DialogFooter>
      )}
    </Dialog>
  );
}
const CUSTOMER_MATCH_NOTE = {
  error: "Customer search failed. Type again to retry.",
  none: "No customer found. Add appointment creates one.",
};
// Convert links a lead to a customer that already exists. It opens on the lead's own phone or name, so the match is
// usually one tap away.
function LeadCustomerPicker({ lead, selectedId, onPick }) {
  const [query, setQuery] = useState(lead?.phone || (lead && leadName(lead)) || "");
  const [customers, setCustomers] = useState([]);
  const [note, setNote] = useState(null);
  const linkedId = lead?.customer_id;
  useEffect(() => {
    const term = query.trim();
    let cancelled = false;
    const timer = setTimeout(async () => {
      const data = term.length < 2
        ? { customers: [], short: true }
        : await adminFetch(`/admin/customers?search=${encodeURIComponent(term)}&limit=8&suggest=1&view=compact`)
          .catch(() => null);
      if (cancelled) return;
      const rows = data?.customers || [];
      setCustomers(rows);
      setNote(data?.short || rows.length ? null : data ? "none" : "error");
      const linked = rows.find((row) => row.id === linkedId);
      if (linked) onPick((current) => current || linked.id);
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [query, linkedId, onPick]);
  return (
    <div className="mb-3 grid gap-2">
      <Field label="Customer" required>
        <SearchInput
          aria-label="Customer"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            // Never convert to a customer that is not on screen: the pick goes, and so do the rows of the old search.
            setCustomers([]);
            onPick(null);
          }}
        />
      </Field>
      <div role="group" aria-label="Matching customers" className="grid gap-2">
        {renderWithDidYouMean(customers, (customer) => {
          const picked = customer.id === selectedId;
          return (
            <button
              type="button"
              aria-pressed={picked}
              onClick={() => onPick(customer.id)}
              className={cn(
                "min-h-11 w-full cursor-pointer rounded-md border border-solid px-3 py-2 text-left font-sans text-ui-body u-focus-ring",
                picked
                  ? "border-[var(--waves-ice-border)] bg-[var(--waves-ice)] font-medium text-[var(--waves-ocean)]"
                  : "border-zinc-200 bg-white text-zinc-900",
              )}
            >
              {[customer.firstName, customer.lastName].filter(Boolean).join(" ") || customer.companyName || "Customer"}
              <span className="block text-ink-secondary">
                {[customer.phone, customer.address].filter(Boolean).join(" · ")}
              </span>
            </button>
          );
        }, { style: { padding: 0, border: 0, background: "none", color: "var(--text-secondary)" } })}
      </div>
      {note && <p role="status" className="m-0 text-ui-body text-ink-secondary">{CUSTOMER_MATCH_NOTE[note]}</p>}
    </div>
  );
}
// What each popup needs before it can save. The server files a blank new lead.
const LEAD_FORM_READY = {
  newLead: (form) => ["first_name", "last_name", "phone", "email", "address"].some((key) => form[key]?.trim()),
  convert: (form) => Boolean(form.customer_id),
  lost: (form) => Boolean(form.reason),
};
const leadFormBlocked = (kind, form, saving) => saving || !(LEAD_FORM_READY[kind]?.(form) ?? true);

// ═══════════════════════════════════════════════════════════════════════════
// MAIN COMPONENT
// ═══════════════════════════════════════════════════════════════════════════
// Read the dashboard "drill into source" params off the URL once, so the leads
// filters can be initialized from them on the very first render — the initial
// pipeline load is then already scoped, avoiding an unfiltered first fetch that
// (with no stale-response guard) could resolve last and overwrite the results.
function readSourceDrillParams(
  sp = new URLSearchParams(window.location.search),
) {
  const sourceName = sp.get("source_name");
  if (!sourceName) return null;
  return {
    source_name: sourceName,
    start_date: sp.get("from") || "",
    end_date: sp.get("to") || "",
    period_label: sp.get("period_label") || "",
    // An explicitly passed status wins over the table's "open" default; a
    // drill without one shows ALL statuses so the rows match the panel count
    // the operator clicked (dashboard panels count won/lost leads too).
    status: sp.get("status") || "",
  };
}
const LEAD_FILTER_KEYS = {
  status: "leadStatus",
  search: "leadSearch",
  page: "leadPage",
  source_name: "source_name",
  start_date: "start_date",
  end_date: "end_date",
  builder_warranty: "builder_warranty",
};
const PEOPLE_PER_PAGE = 50;
const BUILDER_WARRANTY_FILTER_LABELS = {
  expiring: "Builder warranty expiring",
};
// A link to one lead, a search or a source report looks at every stage unless it names one; the plain list shows open leads.
function leadStatusFromParams(params, drill) {
  const status = params.get("leadStatus");
  if (["open", ...STATUSES].includes(status)) return status;
  if (["lead", "leadId", "search", "leadSearch", "estimateId", "selectedQuote"].some((key) => params.get(key))) return "";
  return drill?.status ?? "open";
}

function leadFiltersFromParams(params) {
  const drill = readSourceDrillParams(params);
  return {
    status: leadStatusFromParams(params, drill),
    // `search` is what links send (Agent Ops: "follow up with this number").
    search: params.get("leadSearch") || params.get("search") || "",
    page: Math.max(1, Number.parseInt(params.get("leadPage"), 10) || 1),
    source_name: params.get("source_name") || "",
    start_date: params.get("start_date") || drill?.start_date || "",
    end_date: params.get("end_date") || drill?.end_date || "",
    builder_warranty:
      params.get("builder_warranty") === "expiring" ? "expiring" : "",
  };
}

function leadListPath(filters, id, search) {
  const params = new URLSearchParams();
  const narrow = { ...filters, id, search: search.trim() };
  ["id", "status", "search", "source_name", "builder_warranty", "start_date", "end_date"].forEach((key) => {
    if (narrow[key]) params.set(key, narrow[key]);
  });
  return `/admin/leads?${params}`;
}

// Every page of the leads asked for, newest first, so a person is on the list wherever their estimate puts them.
const LEADS_PER_READ = 200;
const MOST_READS = 5;
async function readLeads(path) {
  const read = (page) => adminFetch(`${path}${path.endsWith("?") ? "" : "&"}limit=${LEADS_PER_READ}&page=${page}`);
  const first = await read(1);
  const pages = Math.min(MOST_READS, Math.ceil((first.total || 0) / LEADS_PER_READ));
  const rest = await Promise.all(Array.from({ length: Math.max(0, pages - 1) }, (_, i) => read(i + 2)));
  return { ...first, leads: [first, ...rest].flatMap((list) => list.leads || []) };
}

// The open leads load before the Quotes tab is tapped. Quotes is an owner tab.
export function warmTab() {
  if (!isAdminLogin()) return undefined;
  const path = leadListPath(leadFiltersFromParams(new URLSearchParams()), "", "");
  return warmLastList(path, () => readLeads(path));
}

function LeadFilterSummary({ filters, sourcePeriodLabel, phone, onShowAllLeads, onClearFilters }) {
  const details = [
    filters.source_name,
    sourcePeriodLabel || [filters.start_date, filters.end_date].filter(Boolean).join(" to "),
    BUILDER_WARRANTY_FILTER_LABELS[filters.builder_warranty],
    // Only a link sets a stage; say so, because the list has no stage buttons.
    (filters.status !== "open" || filters.search) && filters.status && stageWord(filters.status),
  ].filter(Boolean);
  const count = details.length;
  if (!count) return null;
  if (phone) details.unshift(count === 1 ? "1 filter active" : `${count} filters active`);
  return (
    <div className="flex items-center justify-between gap-2 text-ui-body text-zinc-900">
      <span className="min-w-0 break-words u-nums">{details.join(" · ")}</span>
      <Button type="button" variant="ghost" className="shrink-0" onClick={phone ? onClearFilters : onShowAllLeads}>
        {phone ? "Clear" : "Show all leads"}
      </Button>
    </div>
  );
}

function useLeadCalls(leads, isCurrent) {
  const { ask, dialog } = useRowDialogs(leads,
    (lead) => JSON.stringify([lead.id, lead.phone, leadName(lead), lead.customer_id]), isCurrent);
  const callLead = (lead) => callViaBridge(lead.phone, leadName(lead), undefined, lead.customer_id, undefined,
    (message, options) => ask(lead, message, options));
  return { callLead, callDialog: dialog };
}

const NONE = [];
const emptyWords = (selected, search) => {
  if (selected) return "This estimate is gone.";
  return search.trim() ? "Nobody found" : "Nobody is waiting";
};
const contactOf = ({ lead, estimate }) => ({
  phone: lead?.phone || estimate?.customerPhone,
  email: lead?.email || estimate?.customerEmail,
  address: (lead && formatLeadAddress(lead)) || estimate?.address,
});

export function LeadsSection({ newLeadRequest = 0, desk, selectedEstimateId = null }) {
  const navigate = useNavigate();
  // Only this lead can seed the builder. Back restores the previous queue filters.
  const startEstimate = (lead) => navigate(`/admin/pipeline?${leadEstimateParams(lead)}`);
  const [searchParams, setSearchParams] = useSearchParams();
  const phone = useIsMobile();
  const openMessages = useCustomerSms();
  // appendDraft: unlike initialDraft (only seeds an EMPTY draft — an
  // existing per-lead draft silently wins and the text never lands), this
  // is joined onto whatever draft already exists, matching how the
  // Communications composer's own Insert Link actions add a clause to the
  // current body instead of losing it. "Consultation link" uses this
  // (pre-push Codex P2); a plain click-to-message keeps seeding as before.
  const messageLead = (lead, initialDraft = "", { append = false } = {}) =>
    openMessages?.(
      {
        id: lead.customer_id,
        firstName: lead.first_name,
        lastName: lead.last_name,
        phone: lead.phone,
      },
      {
        leadId: lead.id,
        ...(append ? { appendDraft: initialDraft } : { initialDraft }),
        onSent: () => {
          loadLeads();
          loadLeadActivities(lead.id, { silent: true });
        },
      },
    );

  const [apptForm, setApptForm] = useState(null); // { leadId, date, time, serviceId, serviceType, technicianId, notes }
  const [apptSaving, setApptSaving] = useState(false);
  const [services, setServices] = useState([]);
  const [leads, setLeads] = useState([]);
  // Every open lead read so far: an estimate that a search finds still knows whose it is.
  const [openLeads, setOpenLeads] = useState([]);
  const [openEstimates, setOpenEstimates] = useState(null); // the open row of someone with no lead
  const [sources, setSources] = useState([]);
  const [expandedLead, setExpandedLead] = useState(null);
  const expandedLeadRef = useRef(null);
  // Monotonic id of the newest loadLeads request — stale responses bail.
  const leadsRequestRef = useRef(0);
  const [leadActivities, setLeadActivities] = useState([]);
  const [linkedHistory, setLinkedHistory] = useState(null);
  const leadReviewEnabled = searchParams.get("leadReview") === "1";
  const [leadActivitiesLoading, setLeadActivitiesLoading] = useState(false);
  const [leadActivitiesError, setLeadActivitiesError] = useState(null);
  const [leadCalls, setLeadCalls] = useState([]);
  const [leadStatusReview, setLeadStatusReview] = useState(null);
  const openedLinkedLeadRef = useRef(null);
  const [showModal, setShowModal] = useState(null);
  const [formData, setFormData] = useState({});
  const [wonLead, setWonLead] = useState(null); // the lead as the page showed it when Won was picked
  const [formError, setFormError] = useState("");
  // What happened to a lead that may no longer be on screen: { text, error }.
  const [notice, setNotice] = useState(null);
  const noticeRef = useRef(null);
  useEffect(() => { if (notice) noticeRef.current?.scrollIntoView?.({ block: "nearest" }); }, [notice]);
  // A popup opens clean: the last one's error is not this one's, and the last result has been read.
  useEffect(() => {
    setFormError("");
    if (showModal || apptForm?.leadId) setNotice(null);
  }, [showModal, apptForm?.leadId]);
  const pickConvertCustomer = useCallback((pick) => setFormData((f) => ({
    ...f, customer_id: typeof pick === "function" ? pick(f.customer_id) : pick,
  })), []);
  const [contactMatches, setContactMatches] = useState(null);
  useEffect(() => {
    setContactMatches(null);
    if (showModal !== "newLead" || (!formData.phone && !formData.email))
      return undefined;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const query = new URLSearchParams({
          phone: formData.phone || "",
          email: formData.email || "",
        });
        const data = await adminFetch(`/admin/leads/contact-matches?${query}`);
        if (!cancelled) setContactMatches(data);
      } catch {
        if (!cancelled)
          setContactMatches({
            error: true,
          });
      }
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [showModal, formData.phone, formData.email]);
  const filters = useMemo(
    () => leadFiltersFromParams(searchParams),
    [searchParams],
  );
  const legacyLinkedLeadId = searchParams.get("leadId");
  const linkedLeadId = searchParams.get("lead") || legacyLinkedLeadId;
  const selectedLeadId = selectedEstimateId ? desk.estimates[0]?.leadId : null;
  const setFilters = useCallback(
    (updater, { clearStage = false } = {}) => {
      setSearchParams(
        (params) => {
          const current = leadFiltersFromParams(params);
          const next =
            typeof updater === "function" ? updater(current) : updater;
          const updated = new URLSearchParams(params);
          ["from", "to", "status", "lead", "leadId", "search", "estimateId", "selectedQuote"].forEach((key) =>
            updated.delete(key),
          );
          if (!next.source_name) updated.delete("period_label");
          // Only what differs from the plain list stays in the address.
          const plain = { status: next.status, page: 1, };
          for (const [key, param] of Object.entries(LEAD_FILTER_KEYS)) {
            if (next[key] && next[key] !== plain[key]) updated.set(param, String(next[key]));
            else updated.delete(param);
          }
          // A stage from a link is kept. Without one, a typed word looks at every stage and an empty box shows open leads again.
          const stage = next.status === current.status && (params.get("leadStatus") || params.get("status"));
          if (!clearStage && stage && (stage !== "open" || next.search || next.source_name)) updated.set("leadStatus", stage);
          return updated;
        },
        {
          replace: true,
        },
      );
    },
    [setSearchParams],
  );
  const [debouncedSearch, setDebouncedSearch] = useState(filters.search);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(filters.search), 250);
    return () => clearTimeout(timer);
  }, [filters.search]);
  // Human label for the active source-drill chip (e.g. "This month").
  const [sourcePeriodLabel, setSourcePeriodLabel] = useState(
    () => readSourceDrillParams()?.period_label || "",
  );
  const [confirm, confirmDialog] = useConfirmDialog();
  const [loading, setLoading] = useState(false);
  const [pipelineLoadState, setPipelineLoadState] = useState("loading");
  useTabReady("pipeline", true, pipelineLoadState === "success");
  const [pipelineLoadError, setPipelineLoadError] = useState(null);
  const hasLoadedLeadsRef = useRef(false);
  const [techs, setTechs] = useState([]);
  // Consultation link (lead-inspection-link-scope.md §4), dark behind
  // GATE_LEAD_INSPECTION_LINK — { [leadId]: { loading, available, reason,
  // minting } }, fetched once per expanded lead so the button can show its
  // disabled reason as a tooltip rather than only failing on click. This is
  // an AVAILABILITY probe only (pre-push Codex P2): the GET route never
  // mints a short code, so it carries no url/line — those only exist once
  // sendConsultationLink below actually mints one, on the Send click.
  const [consultationLinks, setConsultationLinks] = useState({});
  // The consultation gate, read once from the lead list response (Codex
  // #4709 r6 P1) — null until the first list load, then true/false. Rows
  // never probe availability while it is off.
  const [consultationGate, setConsultationGate] = useState(null);
  const loadConsultationLink = useCallback(async (leadId) => {
    // A re-check keeps the last reason on screen until the new answer lands.
    setConsultationLinks((m) => ({ ...m, [leadId]: { ...m[leadId], loading: true, recheck: false } }));
    try {
      const data = await adminFetch(`/admin/leads/${leadId}/consultation-link`);
      setConsultationLinks((m) => ({ ...m, [leadId]: { loading: false, ...data } }));
    } catch (e) {
      setConsultationLinks((m) => ({
        ...m,
        [leadId]: { loading: false, available: false, reason: e.message || "Could not load the consultation link" },
      }));
    }
  }, []);
  // The actual mint (POST — a real DB insert handing out a live 14-day
  // bearer token) fires only here, on the Send click, never on row expand
  // (pre-push Codex P2). A failure (a race since the availability probe —
  // the gate flipped off, the lead closed) updates the SAME per-lead entry
  // so the button's tooltip picks up the fresh reason.
  const sendConsultationLink = useCallback(async (lead) => {
    setConsultationLinks((m) => ({ ...m, [lead.id]: { ...m[lead.id], minting: true } }));
    try {
      const data = await adminFetch(`/admin/leads/${lead.id}/consultation-link`, { method: "POST" });
      setConsultationLinks((m) => ({ ...m, [lead.id]: { ...m[lead.id], minting: false } }));
      if (!data.url) {
        setConsultationLinks((m) => ({
          ...m,
          [lead.id]: { ...m[lead.id], available: false, reason: data.reason || "Consultation link unavailable" },
        }));
        return;
      }
      messageLead(lead, data.line || "", { append: true });
    } catch (e) {
      setConsultationLinks((m) => ({
        ...m,
        [lead.id]: { ...m[lead.id], minting: false, available: false, reason: e.message || "Could not build the consultation link" },
      }));
    }
  }, [messageLead]);
  useEffect(() => {
    if (!newLeadRequest) return;
    setFormData({});
    setShowModal("newLead");
  }, [newLeadRequest]);
  const setActiveLead = useCallback((leadId) => {
    expandedLeadRef.current = leadId;
    setExpandedLead(leadId);
  }, []);
  const loadLeads = useCallback(
    async ({ silent = false } = {}) => {
      // A word that is still being typed has already changed the stage: wait, and ask once for both.
      if (filters.search !== debouncedSearch) return;
      // A link to one estimate shows its person: their lead, once the estimate says which it is.
      if (selectedEstimateId && !selectedLeadId) {
        if (desk.loaded) { setLeads([]); setPipelineLoadState("success"); }
        return;
      }
      // The requested scope depends on the filters, so a slow response
      // from a superseded request (a quick filter change)
      // must never overwrite the current view's rows — only the newest
      // request commits.
      const requestId = ++leadsRequestRef.current;
      const path = leadListPath(filters, linkedLeadId || selectedLeadId, debouncedSearch);
      const showList = (list) => {
        setLeads(list.leads || []);
        if (filters.status === "open" && !filters.search) setOpenLeads(list.leads || []);
        setConsultationGate(list.consultationLinksEnabled === true);
      };
      try {
        if (!silent) {
          const last = readLastList(path);
          if (last) showList(last);
          setPipelineLoadError(null);
          setPipelineLoadState(last ? "held" : "loading");
        }
        const data = await readLeads(path);
        if (requestId !== leadsRequestRef.current) return; // superseded
        showList(data);
        keepLastList(path, data);
        // A list reload follows every lead edit on this page — drop cached
        // availability so the expanded row re-probes against the edited lead
        // (Codex #4709 r7 P2). An in-flight mint keeps its entry. The 10-second
        // refresh keeps a ready link, so the button does not grey out under a
        // finger, and asks a "no" or a failed check again (see the probe below).
        setConsultationLinks((m) => Object.fromEntries(Object.entries(m)
          .filter(([, v]) => silent || v?.minting)
          .map(([id, v]) => [id, v.available || v.loading || v.minting ? v : { ...v, recheck: true }])));
        hasLoadedLeadsRef.current = true;
        setPipelineLoadState("success");
      } catch (e) {
        if (requestId !== leadsRequestRef.current) return; // superseded
        console.error("loadLeads", e);
        if (!silent || !hasLoadedLeadsRef.current) {
          setPipelineLoadError(e);
          setPipelineLoadState("error");
        }
      }
    },
    [
      linkedLeadId,
      selectedEstimateId,
      selectedLeadId,
      desk.loaded,
      filters.status,
      filters.source_name,
      filters.start_date,
      filters.end_date,
      filters.builder_warranty,
      filters.search,
      debouncedSearch,
    ],
  );
  // For a save that can finish after the filters or page have changed.
  const loadLeadsRef = useRef(loadLeads);
  loadLeadsRef.current = loadLeads;
  const loadSources = useCallback(async () => {
    try {
      const data = await adminFetch("/admin/leads/sources");
      setSources(data.sources || []);
    } catch (e) {
      console.error("loadSources", e);
    }
  }, []);
  const loadTechs = useCallback(async () => {
    const data = await adminFetch("/admin/dispatch/technicians").catch(() => ({}));
    setTechs(data.technicians || []);
  }, []);
  const loadServices = useCallback(async () => {
    try {
      // A lead booking is always a new sale, so retired-for-sale rows
      // (quarterly T&S) are not offered; the write gate refuses them anyway.
      const data = await adminFetch(
        "/admin/services?is_active=true&sellable=true&limit=200",
      ).catch(() => ({
        services: [],
      }));
      setServices(data.services || []);
    } catch (e) {
      setServices([]);
    }
  }, []);
  useEffect(() => {
    loadTechs();
    loadServices();
  }, [loadTechs, loadServices]);
  // Before the first paint, so the last list never flashes a loading card. The refresh timer below
  // ends with the same kind of effect: its cleanup must run before this read starts, not after.
  useLayoutEffect(() => {
    void loadLeads();
  }, [loadLeads]);
  // Sending, winning or losing an estimate moves its lead.
  useEffect(() => {
    if (desk.saves) void loadLeadsRef.current({ silent: true });
  }, [desk.saves]);
  useEffect(() => {
    void loadSources();
  }, [loadSources]);
  useLayoutEffect(() => {
    const id = window.setInterval(() => {
      if (isPageVisible())
        void loadLeads({
          silent: true,
        });
    }, LEADS_REFRESH_MS);
    return () => {
      window.clearInterval(id);
      leadsRequestRef.current += 1;
    };
  }, [loadLeads]);
  const loadLeadActivities = useCallback(
    async (leadId, { silent = false } = {}) => {
      if (!leadId) return;
      const requestedLeadId = String(leadId);
      if (!silent) {
        setLeadActivities([]);
        setLinkedHistory(null);
        setLeadCalls([]);
        setLeadStatusReview(null);
        setLeadActivitiesError(null);
        setLeadActivitiesLoading(true);
      }
      try {
        const data = await adminFetch(`/admin/leads/${leadId}${leadReviewEnabled ? "?leadReview=1" : ""}`);
        if (String(expandedLeadRef.current || "") !== requestedLeadId) return;
        setLeadActivities(data.activities || []);
        setLinkedHistory(data.linkedHistory || null);
        setLeadCalls(data.calls || []);
        setLeadStatusReview(data.reconciliation || null);
        if (!silent) setLeadActivitiesError(null);
      } catch (e) {
        console.error("loadLeadActivities", e);
        if (String(expandedLeadRef.current || "") !== requestedLeadId) return;
        if (!silent) {
          setLeadActivities([]);
          setLinkedHistory(null);
          setLeadCalls([]);
          setLeadStatusReview(null);
          setLeadActivitiesError(e);
        }
      } finally {
        if (
          !silent &&
          String(expandedLeadRef.current || "") === requestedLeadId
        ) {
          setLeadActivitiesLoading(false);
        }
      }
    },
    [leadReviewEnabled],
  );
  useEffect(() => {
    if (!expandedLead) return undefined;
    const id = window.setInterval(() => {
      if (!isPageVisible()) return;
      loadLeadActivities(expandedLead, {
        silent: true,
      });
    }, EXPANDED_LEAD_REFRESH_MS);
    return () => window.clearInterval(id);
  }, [expandedLead, loadLeadActivities]);

  // Notifications and duplicate matches use the same exact-record filter,
  // including records outside the first page. Ordinary filters clear it.
  useEffect(() => {
    if (!legacyLinkedLeadId) return;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        if (!next.get("lead")) next.set("lead", legacyLinkedLeadId);
        next.delete("leadId");
        next.delete("leadView");
        return next;
      },
      { replace: true },
    );
  }, [legacyLinkedLeadId, setSearchParams]);
  useEffect(() => {
    if (!linkedLeadId) {
      openedLinkedLeadRef.current = null;
      return;
    }
    // URL writes (for example a sort change) can replace the
    // searchParams setter. Do not treat those writes as a fresh deep link and
    // refetch the same activity timeline.
    if (openedLinkedLeadRef.current === linkedLeadId) return;
    openedLinkedLeadRef.current = linkedLeadId;
    setActiveLead(linkedLeadId);
    loadLeadActivities(linkedLeadId);
    // The consultation probe for this deep-linked row runs from the
    // gate-aware effect below once the list response says the gate is on.
  }, [
    linkedLeadId,
    setActiveLead,
    loadLeadActivities,
  ]);

  // Probe the expanded lead once the page-level gate is known to be on —
  // covers the ?lead= deep link (which expands before the list loads) and
  // any row expanded before the first list response.
  useEffect(() => {
    const link = consultationLinks[expandedLead];
    if (consultationGate !== true || !expandedLead || (link && !link.recheck)) return;
    loadConsultationLink(expandedLead);
  }, [consultationGate, expandedLead, consultationLinks, loadConsultationLink]);

  const expandLead = (lead) => {
    setOpenEstimates(null);
    if (expandedLead === lead.id) {
      setActiveLead(null);
      return;
    }
    setActiveLead(lead.id);
    loadLeadActivities(lead.id);
    if (consultationGate === true && !consultationLinks[lead.id]) loadConsultationLink(lead.id);
  };
  // `seenStatus`: the status this page SHOWED when staff acted, so the server never
  // lets a stale view reopen a request the customer's booking closed meanwhile.
  const openLostModal = useCallback((leadId, seenStatus, seenUpdatedAt) => {
    setFormData({ leadId, seen_status: seenStatus, seen_updated_at: seenUpdatedAt });
    setShowModal("lost");
  }, []);
  // `seenUpdatedAt`: the lead's updated_at as shown, so a close that landed again
  // after a reopen is told apart from the one this page showed.
  const updateLeadStatus = async (lead, status) => {
    const { id: leadId, status: seenStatus, updated_at: seenUpdatedAt } = lead;
    if (status === "lost") {
      openLostModal(leadId, seenStatus, seenUpdatedAt);
      return;
    }
    if (status === "won") {
      // The list refreshes behind the popup. Booking from the newer row would hide that someone else just booked it.
      setWonLead(lead);
      setFormData({ leadId, seen_status: seenStatus, seen_updated_at: seenUpdatedAt });
      setShowModal("convert");
      return;
    }
    try {
      await adminFetch(`/admin/leads/${leadId}`, {
        method: "PUT",
        body: { status, seen_status: seenStatus, seen_updated_at: seenUpdatedAt },
      });
      setNotice(null);
      refreshOpenLead(leadId);
    } catch (e) {
      setNotice({ error: true, text: `Stage not changed: ${e.message}` });
    }
  };
  const saveAppointment = async () => {
    // The lead as it was when this popup opened, not as the list shows it now.
    const { lead } = apptForm;
    setApptSaving(true);
    setFormError("");
    try {
      const booked = await bookLeadAppointment((extra) => adminFetch(`/admin/leads/${lead.id}/schedule-appointment`, {
        method: "POST",
        body: {
          ...extra,
          // A request that the customer's own booking closed since is refused.
          seen_status: lead.status,
          seen_updated_at: lead.updated_at,
          date: apptForm.date,
          time: apptForm.time,
          serviceType: apptForm.serviceType,
          serviceId: apptForm.serviceId || null,
          technicianId: apptForm.technicianId || null,
          notes: apptForm.notes,
          // The card already shows a CONVERTED lead, so this is a repeat booking. converted_at ALONE: the public quote
          // flow links customer_id without converting, and that lead's first submit must not send this.
          rebook: Boolean(lead.converted_at),
        },
      }), confirm);
      if (booked) {
        // A won lead leaves the open list, so say it is booked, with the schedule overlap notes (conflicts never block staff saves).
        setNotice({ text: [`Appointment booked for ${leadName(lead) || "this lead"}.`, ...(booked.warnings || [])].join("\n") });
        setApptForm(null);
        refreshOpenLead(lead.id);
      } else {
        setFormError("Nothing was booked. The lead is unchanged.");
      }
    } catch (e) {
      setFormError(e.message);
    }
    setApptSaving(false);
  };
  const deleteLead = async (lead) => {
    const who = leadName(lead) || lead.phone || lead.email || "this lead";
    if (!(await confirm(
      `This removes ${who} from Leads (an admin can recover it). Their history and estimates are kept.`,
      { title: "Delete lead", confirmLabel: "Delete lead" },
    ))) return;
    try {
      await adminFetch(`/admin/leads/${lead.id}`, { method: "DELETE" });
      setLeads((rows) => rows.filter((row) => row.id !== lead.id));
      if (expandedLead === lead.id) {
        setActiveLead(null);
        setLeadActivities([]);
      }
      loadSources();
    } catch (e) {
      setNotice({ error: true, text: `Lead not deleted: ${e.message}` });
    }
  };
  const retryLoad = () => {
    setPipelineLoadError(null);
    loadLeads();
    loadSources();
  };
  // Refreshes the open lead's history in place; expandLead would close the lead that is already open.
  const refreshOpenLead = (leadId) => {
    loadLeads();
    desk.reload();
    if (String(expandedLeadRef.current) === String(leadId)) loadLeadActivities(leadId, { silent: true });
  };
  const submitForm = async () => {
    setLoading(true);
    setFormError("");
    try {
      if (showModal === "newLead") {
        await adminFetch("/admin/leads", { method: "POST", body: formData });
        loadLeads();
      } else if (showModal === "convert") {
        await adminFetch(`/admin/leads/${formData.leadId}/convert`, {
          method: "POST",
          body: formData,
        });
        refreshOpenLead(formData.leadId);
      } else if (showModal === "lost") {
        await adminFetch(`/admin/leads/${formData.leadId}/lost`, {
          method: "POST",
          body: formData,
        });
        refreshOpenLead(formData.leadId);
      } else if (showModal === "builderWarranty") {
        await adminFetch(`/admin/leads/${formData.leadId}`, {
          method: "PUT",
          body: {
            builder_warranty_provider: formData.builder_warranty_provider || "",
            builder_warranty_expires_on:
              formData.builder_warranty_expires_on || "",
          },
        });
        refreshOpenLead(formData.leadId);
      }
      setShowModal(null);
      setFormData({});
    } catch (e) {
      setFormError(e.message);
    }
    setLoading(false);
  };
  const saveHeardAbout = async (leadId, answer) => {
    await adminFetch(`/admin/leads/${leadId}`, { method: "PUT", body: { heard_about: answer } });
    setLeads((rows) => rows.map((row) => (row.id === leadId ? { ...row, heard_about: answer, heard_about_prompt: null } : row)));
    loadLeadsRef.current({ silent: true });
    if (String(expandedLeadRef.current) === String(leadId)) loadLeadActivities(leadId, { silent: true });
  };
  // ═════════════════════════════════════════════════════════════════════════
  // PIPELINE TAB
  // ═════════════════════════════════════════════════════════════════════════
  const leadsOnly = Boolean(linkedLeadId || filters.source_name || filters.start_date || filters.end_date || filters.builder_warranty)
    || !["", "open"].includes(filters.status);
  const people = useMemo(
    () => orderPeople(groupPeople({ leads, openLeads, found: leadsOnly ? NONE : desk.found, estimates: desk.estimates }), desk.typed),
    [leads, openLeads, leadsOnly, desk.found, desk.estimates, desk.typed],
  );
  const shownLeads = useMemo(() => people.map((person) => person.lead).filter(Boolean), [people]);
  const { callLead, callDialog } = useLeadCalls(shownLeads, () => pipelineLoadState === "success");
  const lastPage = Math.max(1, Math.ceil(people.length / PEOPLE_PER_PAGE));
  const page = Math.min(filters.page, lastPage);

  // The estimate and its lead close together, unless the person has another estimate out.
  const leadToClose = ({ lead, estimates }, estimate) => (
    estimates.some((e) => e !== estimate && isOutWithCustomer(e)) ? null : lead
  );
  const changeStage = (person, stage) => {
    const { lead, estimate } = person;
    if (stage === "won" && desk.canWin(estimate)) desk.on.won(estimate);
    else if (stage === "lost" && desk.canLose(estimate)) desk.on.lost(estimate, leadToClose(person, estimate));
    else if (lead) updateLeadStatus(lead, stage);
  };
  const isOpenRow = ({ key, lead }) => (lead ? expandedLead === lead.id : openEstimates === key);
  const toggle = (person) => {
    if (person.lead) { expandLead(person.lead); return; }
    setActiveLead(null);
    setOpenEstimates((open) => (open === person.key ? null : person.key));
  };
  // A link to one estimate opens its person.
  const openedEstimate = useRef(null);
  useEffect(() => {
    const [person] = people;
    if (!selectedEstimateId || !person || openedEstimate.current === selectedEstimateId) return;
    if (selectedLeadId && !person.lead) return;
    openedEstimate.current = selectedEstimateId;
    if (!isOpenRow(person)) toggle(person);
  });

  const leadButtons = (lead) => ({
    call: lead.phone && { label: "Call", onClick: () => callLead(lead) },
    text: lead.phone && { label: "Text", onClick: () => messageLead(lead) },
    estimate: { label: "Estimate", onClick: () => startEstimate(lead) },
    book: { label: "Book", onClick: () => setApptForm(leadAppointmentDraft(lead, services)) },
  });
  // What applies to the estimate comes before what applies to its lead. The lead's own call and text keep its history.
  const buttonsFor = ({ lead, estimate }) => {
    const theirs = estimate ? desk.buttons(estimate) : {};
    if (!lead) return theirs;
    const own = leadButtons(lead);
    const held = draftHold(lead, estimate) && { send: null, edit: null, review: { label: "Review", onClick: () => desk.on.edit(estimate) } };
    const call = desk.typed.list === "call_today" ? theirs.call : null;
    return { ...theirs, ...own, book: theirs.book || own.book, call: call || own.call, ...held };
  };

  const consultationFor = (lead) => {
    // Only while the gate is live (Codex #4709 r3 P1). A closed lead can take no link. Shown from the start, greyed out,
    // so nothing moves when the check comes back.
    if (!OPEN_FILTER_STATUSES.includes(lead.status) || consultationGate !== true || consultationLinks[lead.id]?.enabled === false) return null;
    return consultationLinks[lead.id] || { loading: true };
  };
  const renderConsultation = (lead) => {
    const link = consultationFor(lead);
    if (!link) return null;
    return (
      <div className="mb-3">
        <Button variant="secondary" disabled={link.loading || link.minting || !link.available} onClick={() => sendConsultationLink(lead)}>
          Consultation link
        </Button>
        {/* Why the link is off: a phone has no hover text. */}
        {link.reason && !link.available && <p className="mb-0 mt-1 text-ui-body text-ink-secondary">{link.reason}</p>}
      </div>
    );
  };

  const renderOpenLead = (lead) => (
    <div>
      <OpenRecordForAsk lead_id={lead.id} />
      {renderConsultation(lead)}
        {leadReviewEnabled &&
          linkedHistory &&
          !leadActivitiesLoading && (
            <section
              aria-label="Linked lead history"
              className="mb-4 text-ui-body text-ink-secondary"
            >
              <h4 className="m-0 mb-2 text-ui-body text-zinc-900">
                Linked lead history
              </h4>
              <p className="my-2">
                Review each record’s own calls,
                estimates and activities. Links do not
                merge records or move history.
              </p>
              {linkedHistory.unresolved && (
                <p className="my-2">
                  The original record could not be
                  resolved. Review this link before
                  changing status.
                </p>
              )}
              {[
                ...(linkedHistory.canonical
                  ? [
                      {
                        ...linkedHistory.canonical,
                        relationship: "Primary record",
                      },
                    ]
                  : []),
                ...(linkedHistory.original &&
                linkedHistory.original.id !==
                  linkedHistory.canonical?.id
                  ? [
                      {
                        ...linkedHistory.original,
                        relationship: "Linked original",
                      },
                    ]
                  : []),
                ...(linkedHistory.linked || []).map(
                  (record) => ({
                    ...record,
                    relationship: "Linked record",
                  }),
                ),
              ].map((record, index) => (
                <div
                  key={`${record.id}-${index}`}
                  className="mb-2 flex flex-wrap items-center gap-2"
                >
                  <span>
                    {record.relationship}:{" "}
                    {record.first_name}{" "}
                    {record.last_name} ·{" "}
                    {record.status
                      ? record.status.replace(/_/g, " ")
                      : "Unknown status"}
                    {record.service_interest
                      ? ` · ${record.service_interest}`
                      : ""}
                  </span>
                  <Button
                    onClick={() => {
                      // Ordinary row expansion is local state. Keep
                      // its exact record in history before leaving.
                      setSearchParams({
                        tab: "leads",
                        leadReview: "1",
                        lead: lead.id,
                      }, { replace: true });
                      setSearchParams({
                        tab: "leads",
                        leadReview: "1",
                        lead: record.id,
                      });
                    }}
                  >
                    Review record
                  </Button>
                </div>
              ))}
              {!linkedHistory.original &&
                !linkedHistory.canonical &&
                !linkedHistory.linked?.length &&
                !linkedHistory.unresolved && (
                  <p className="my-2">
                    No explicitly linked records.
                  </p>
                )}
              {linkedHistory.hasMore && (
                <p className="my-2">
                  Showing the 50 most recent linked
                  records.
                </p>
              )}
            </section>
          )}{" "}
        <div className="flex gap-[16px] flex-wrap mb-[16px]">
          {" "}
          <div className="flex-[1_1_300px]">
            {" "}
            <LeadDetails lead={lead} read={adminFetch}
              saveHeardAbout={(answer) => saveHeardAbout(lead.id, answer)}
              onWarranty={() => {
                setFormData({
                  leadId: lead.id,
                  builder_warranty_provider: lead.builder_warranty_provider || "",
                  builder_warranty_expires_on: String(lead.builder_warranty_expires_on || "").slice(0, 10),
                });
                setShowModal("builderWarranty");
              }} />
            <LeadOwedPromises leadId={lead.id} />
            {leadCalls.length > 0 && (
              <div className="mt-[12px]">
                <h4 className="m-0 mb-[8px] text-zinc-900 text-ui-body">
                  Calls
                </h4>
                {leadCalls.map((call) => (
                  <div
                    key={call.id}
                    className="border-hairline border-zinc-200 rounded-md p-[10px] mb-[8px] text-ui-body text-ink-secondary"
                  >
                    <div className="mb-[6px]">
                      {new Date(
                        call.created_at,
                      ).toLocaleString()}
                      {call.duration_seconds
                        ? ` — ${fmtCallDuration(call.duration_seconds)}`
                        : ""}
                      {call.direction === "outbound"
                        ? " (outbound)"
                        : ""}
                    </div>
                    {call.has_recording && (
                      <AuthenticatedCallAudio
                        recordingId={
                          call.recording_sid || call.id
                        }
                        className="mb-[6px] text-zinc-900"
                      />
                    )}
                    {call.transcription && (
                      <details>
                        <summary className="cursor-pointer text-zinc-900 text-ui-body">
                          View transcript
                        </summary>
                        <div className="mt-[6px] max-h-[180px] overflow-y-auto whitespace-pre-wrap text-zinc-900 text-ui-body">
                          {call.transcription}
                        </div>
                      </details>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>{" "}
          <div className="flex-[1_1_300px]">
            {" "}
            <h4 className="m-0 mb-[8px] text-zinc-900 text-ui-body">
              History
            </h4>{" "}
            <div className="max-h-[200px] overflow-y-auto">
              {leadActivitiesLoading && (
                <div className="text-ink-secondary text-ui-body">
                  Loading…
                </div>
              )}
              {!leadActivitiesLoading &&
                leadActivitiesError && (
                  <div className="text-alert-fg text-ui-body">
                    Activity failed to load:{" "}
                    {leadActivitiesError.message ||
                      String(leadActivitiesError)}
                  </div>
                )}
              {!leadActivitiesLoading &&
                !leadActivitiesError &&
                leadActivities.length === 0 && (
                  <div className="text-ink-secondary text-ui-body">
                    No activities logged
                  </div>
                )}
              {leadActivities.map((a) => (
                <div
                  key={a.id}
                  // border-left is not a Tailwind
                  // utility, and border-hairline
                  // sets width+style on all four
                  // sides — main's 2px left-side
                  // timeline connector needs the
                  // side-specific utilities below.
                  className="text-ui-body text-ink-secondary border-l-2 border-solid border-zinc-200 pl-[12px] ml-[4px] mb-[4px]"
                >
                  {" "}
                  <LeadBadge
                    label={activityLabel(a.activity_type)}
                    tone={"strong"}
                    className="mr-[8px]"
                  />{" "}
                  <span className="text-zinc-900">
                    {a.description}
                  </span>{" "}
                  {leadReviewEnabled && (
                    <ContactEvidenceExplanation
                      activity={a}
                    />
                  )}
                  {createdActivityNotes(a) && (
                    <div className="mt-[2px] text-zinc-900 whitespace-pre-wrap break-words">
                      Notes: {createdActivityNotes(a)}
                    </div>
                  )}
                  {(() => {
                    if (
                      a.activity_type !== "ai_triage" ||
                      !a.metadata
                    )
                      return null;
                    let meta = {};
                    try {
                      meta =
                        typeof a.metadata === "string"
                          ? JSON.parse(a.metadata)
                          : a.metadata;
                    } catch (e) {}
                    const lines = [
                      meta.call_summary,
                      meta.pain_points &&
                        `Concerns: ${meta.pain_points}`,
                    ].filter(Boolean);
                    if (!lines.length) return null;
                    return (
                      <div className="mt-[2px] text-zinc-900">
                        {lines.join(" — ")}
                      </div>
                    );
                  })()}
                  <div className="text-ui-body mt-[2px]">
                    {a.performed_by} -{" "}
                    {new Date(
                      a.created_at,
                    ).toLocaleString()}
                  </div>{" "}
                </div>
              ))}
            </div>{" "}
          </div>{" "}
        </div>
        {leadReviewEnabled && (
          <LeadStatusReviewPanel
            reconciliation={leadStatusReview}
          />
        )}
        {/* AI Suggested Reply */}
        {(() => {
          const triageActivity = leadActivities.find(
            (a) =>
              a.activity_type === "ai_triage" &&
              a.metadata,
          );
          if (!triageActivity) return null;
          let meta = {};
          try {
            meta =
              typeof triageActivity.metadata ===
              "string"
                ? JSON.parse(triageActivity.metadata)
                : triageActivity.metadata;
          } catch (e) {}
          if (!meta.suggestedReply) return null;
          return (
            <div className="border-hairline border-zinc-200 rounded-md p-[14px] mb-[14px]">
              {" "}
              <div className="text-ui-body text-zinc-900 font-medium mb-[6px]">
                Suggested reply
              </div>{" "}
              <div className="text-ui-body text-zinc-900 mb-[8px]">
                {meta.suggestedReply}
              </div>
              {meta.serviceInterest && (
                <LeadBadge
                  label={meta.serviceInterest}
                  tone={"strong"}
                  className="mr-[6px]"
                />
              )}
              {meta.urgency &&
                meta.urgency !== "normal" && (
                  <LeadBadge
                    label={meta.urgency}
                    tone={
                      meta.urgency === "urgent"
                        ? "alert"
                        : "neutral"
                    }
                    className={
                      meta.urgency === "urgent"
                        ? "mr-[6px]"
                        : "mr-[6px] !bg-zinc-600/15 !text-zinc-600"
                    }
                  />
                )}
              {lead.phone && (
                <Button
                  className="mt-[10px]"
                  onClick={() => messageLead(lead, meta.suggestedReply)}
                >
                  Review reply
                </Button>
              )}
            </div>
          );
        })()}
        {/* Last and quiet: no other screen removes a lead. It opens its own confirm step. */}
        <Button variant="ghost" className="-ml-4" onClick={() => deleteLead(lead)}>Delete lead</Button>
    </div>
  );

  const renderPerson = (person) => {
    const { key, lead, estimate, estimates } = person;
    const customerId = lead?.customer_id || estimate?.customerId;
    return (
      <PersonRow
        key={key} person={person} desk={desk} buttons={buttonsFor(person)}
        service={(lead && leadServiceName(lead)) || estimate?.serviceInterest}
        contact={contactOf(person)}
        open={isOpenRow(person)} onToggle={() => toggle(person)} onStage={changeStage}
        outcomes={desk.outcomes(estimate, leadToClose(person, estimate))}
      >
        {estimates.length > 0 && <div className="mb-3">{estimates.map((e) => desk.renderEstimate(e, leadToClose(person, e)))}</div>}
        {customerId && <Button variant="ghost" className="-ml-4" onClick={() => desk.openHistory(customerId)}>Customer</Button>}
        {lead && renderOpenLead(lead)}
      </PersonRow>
    );
  };

  const showAllLeads = () => {
    setFilters({ status: "open", search: "", page: 1 });
    setSourcePeriodLabel("");
  };
  const clearFilters = () => {
    setFilters((current) => ({ search: current.search, page: 1 }), { clearStage: true });
    setSourcePeriodLabel("");
  };
  const waiting = pipelineLoadState === "loading" || desk.blank;
  const held = pipelineLoadState === "held" || desk.held;
  const renderPipeline = () => (
    <>
      <div className="mb-3 grid gap-3">
        <SearchInput
          value={filters.search}
          onChange={(event) => setFilters((current) => ({ ...current, search: event.target.value, page: 1 }))}
        />
        <LeadFilterSummary
          filters={filters}
          sourcePeriodLabel={sourcePeriodLabel}
          phone={phone}
          onShowAllLeads={showAllLeads}
          onClearFilters={clearFilters}
        />
        {selectedEstimateId && <Button variant="ghost" className="-ml-4 justify-self-start" onClick={showAllLeads}>All leads</Button>}
      </div>
      {desk.above}
      {waiting && pipelineLoadState !== "error" && (
        <Card role="status" className="p-10 text-center text-ink-secondary">Loading…</Card>
      )}
      {!waiting && pipelineLoadState !== "error" && (
        <HoldUntilFresh held={held}>
          <Card className="min-w-0 p-0">
            {people.slice((page - 1) * PEOPLE_PER_PAGE, page * PEOPLE_PER_PAGE).map(renderPerson)}
            {people.length === 0 && <div className="p-10 text-center text-14 text-ink-secondary">{emptyWords(selectedEstimateId, filters.search)}</div>}
          </Card>
        </HoldUntilFresh>
      )}
      {!waiting && people.length > PEOPLE_PER_PAGE && (
        <TablePagination
          label="Leads"
          page={page}
          totalPages={lastPage}
          total={people.length}
          pageSize={PEOPLE_PER_PAGE}
          itemLabel="leads"
          onPageChange={(next) => setFilters((current) => ({ ...current, page: next }))}
        />
      )}
      {desk.truncated && <p className="mt-3 text-14 text-ink-secondary">Older estimates are not in this list.</p>}
    </>
  );

  // ═════════════════════════════════════════════════════════════════════════
  // MODALS
  // ═════════════════════════════════════════════════════════════════════════
  const saveOff = leadFormBlocked(showModal, formData, loading);
  const save = (label, disabled = saveOff) => ({ label, disabled, loading, onClick: submitForm });
  // Outside the rows: Won opens this from a lead that may be closed.
  const renderAppointment = () => {
    if (!apptForm) return null;
    const { lead } = apptForm;
    return (
      <LeadDialog title="Add appointment" error={formError} onClose={() => setApptForm(null)}
        action={{
          label: "Save",
          loading: apptSaving,
          disabled: !apptForm.date || !apptForm.time || !(apptForm.serviceType || "").trim(),
          onClick: saveAppointment,
        }}>
        <div className="grid grid-cols-2 gap-x-2 gap-y-3">
          <Field label="Date">
            {/* The server refuses a day that has passed (ET). */}
            <Input type="date" min={etDateString()} value={apptForm.date}
              onChange={(e) => setApptForm((prev) => ({ ...prev, date: e.target.value }))} />
          </Field>
          {/* Windows start on the hour (owner rule); the server rejects non-HH:00 anyway. */}
          <Field label="Time">
            <Select value={apptForm.time}
              onChange={(e) => setApptForm((prev) => ({ ...prev, time: e.target.value }))}>
              <option value="">Choose</option>
              {appointmentStartTimes(apptForm.serviceId, services).map((time) => (
                <option key={time.value} value={time.value}>{time.label}</option>
              ))}
            </Select>
          </Field>
          <Field label="Service" className="col-span-2">
            <Select value={apptForm.serviceId}
              onChange={(e) => setApptForm((prev) => withAppointmentService(prev, e.target.value, services, lead))}>
              <option value="">{lead.service_interest ? `${lead.service_interest} (from lead)` : "Choose"}</option>
              {services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </Select>
          </Field>
          <Field label="Technician" className="col-span-2">
            <Select value={apptForm.technicianId}
              onChange={(e) => setApptForm((prev) => ({ ...prev, technicianId: e.target.value }))}>
              <option value="">Unassigned</option>
              {techs.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </Select>
          </Field>
          <Field label="Notes" className="col-span-2">
            <Textarea value={apptForm.notes || ""} className="w-full resize-y"
              onChange={(e) => setApptForm((prev) => ({ ...prev, notes: e.target.value }))} />
          </Field>
        </div>
        {/* The server books a Waves Assessment without winning the lead (owner ruling 2026-09-08). */}
        <p className="m-0 mt-3 text-ui-body text-ink-secondary">
          {isConsultationVisit({ serviceType: apptForm.serviceType })
            ? "Saving creates a customer from this lead (if not already linked) and books the assessment. It does not mark the lead won; the lead converts when a quote is accepted or a paid service books."
            : "Saving creates a customer from this lead (if not already linked) and marks the lead won."}
        </p>
      </LeadDialog>
    );
  };
  const renderModal = () => {
    if (!showModal) return null;
    if (showModal === "newLead")
      return (
        <LeadDialog title="New lead" error={formError} onClose={() => setShowModal(null)} action={save("Create lead")}>
          <div className="flex gap-[12px] flex-wrap">
            {" "}
            <div className="flex-[1_1_45%]">
              <LeadField
                label="First Name"
                value={formData.first_name}
                onChange={(v) =>
                  setFormData((f) => ({
                    ...f,
                    first_name: v,
                  }))
                }
              />
            </div>{" "}
            <div className="flex-[1_1_45%]">
              <LeadField
                label="Last Name"
                value={formData.last_name}
                onChange={(v) =>
                  setFormData((f) => ({
                    ...f,
                    last_name: v,
                  }))
                }
              />
            </div>{" "}
          </div>{" "}
          <LeadField
            label="Phone"
            value={formData.phone}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                phone: v,
              }))
            }
          />{" "}
          <LeadField
            label="Email"
            value={formData.email}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                email: v,
              }))
            }
          />{" "}
          {contactMatches?.total > 0 && (
            <Card className="mb-[12px] p-[12px]">
              <p className="m-0 mb-[8px] text-ui-body">
                Possible existing leads with this contact (
                {contactMatches.total}). Review before creating another record.
              </p>
              {contactMatches.matches.map((match) => (
                <Button
                  key={match.id}
                  onClick={() => {
                    setShowModal(null);
                    const next = new URLSearchParams();
                    if (leadReviewEnabled)
                      next.set("leadReview", "1");
                    next.set("lead", match.id);
                    navigate(`/admin/pipeline?${next}`);
                  }}
                >
                  {[match.first_name, match.last_name]
                    .filter(Boolean)
                    .join(" ") || "Open lead"}{" "}
                  · {match.status}
                </Button>
              ))}
            </Card>
          )}
          {contactMatches?.error && (
            <p role="status" className="text-ui-body">
              Existing-contact check unavailable. Search the queue before
              creating another record.
            </p>
          )}
          <LeadField
            label="Service Interest"
            value={formData.service_interest}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                service_interest: v,
              }))
            }
          />{" "}
          <LeadField
            label="Lead Source"
            value={formData.lead_source_id}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                lead_source_id: v,
              }))
            }
            options={sources.map((s) => ({
              value: s.id,
              label: s.name,
            }))}
          />{" "}
          <HeardAboutSelect className="mb-3" value={formData.heard_about} onChange={(heard_about) => setFormData((f) => ({ ...f, heard_about }))} />
          <LeadField
            label="Notes"
            value={formData.notes}
            onChange={(notes) =>
              setFormData((f) => ({
                ...f,
                notes,
              }))
            }
          />
          <details className="mb-[16px]">
            <summary className="min-h-[44px] cursor-pointer text-ui-body">
              Property and intake details (optional)
            </summary>
            <LeadField
              label="Address"
              value={formData.address}
              onChange={(v) =>
                setFormData((f) => ({
                  ...f,
                  address: v,
                }))
              }
            />{" "}
            <div className="flex gap-[12px] flex-wrap">
              {" "}
              <div className="flex-[1_1_60%]">
                <LeadField
                  label="City"
                  value={formData.city}
                  onChange={(v) =>
                    setFormData((f) => ({
                      ...f,
                      city: v,
                    }))
                  }
                />
              </div>{" "}
              <div className="flex-[1_1_30%]">
                <LeadField
                  label="ZIP"
                  value={formData.zip}
                  onChange={(v) =>
                    setFormData((f) => ({
                      ...f,
                      zip: v,
                    }))
                  }
                />
              </div>{" "}
            </div>{" "}
            <LeadField
              label="Lead Type"
              value={formData.lead_type}
              onChange={(v) =>
                setFormData((f) => ({
                  ...f,
                  lead_type: v,
                }))
              }
              options={LEAD_TYPES.map((t) => ({
                value: t,
                label: t.replace(/_/g, " "),
              }))}
            />{" "}
            <div className="flex gap-[12px] flex-wrap">
              {" "}
              <div className="flex-[1_1_55%]">
                <LeadField
                  label="Builder Termite Warranty (provider)"
                  value={formData.builder_warranty_provider}
                  onChange={(v) =>
                    setFormData((f) => ({
                      ...f,
                      builder_warranty_provider: v,
                    }))
                  }
                />
              </div>{" "}
              <div className="flex-[1_1_35%]">
                <LeadField
                  label="Warranty Expires"
                  type="date"
                  value={formData.builder_warranty_expires_on}
                  onChange={(v) =>
                    setFormData((f) => ({
                      ...f,
                      builder_warranty_expires_on: v,
                    }))
                  }
                />
              </div>{" "}
            </div>{" "}
          </details>
        </LeadDialog>
      );
    if (showModal === "builderWarranty")
      return (
        <LeadDialog
          title="Builder termite warranty"
          error={formError}
          onClose={() => setShowModal(null)} action={save("Save")}
        >
          {" "}
          <LeadField
            label="Provider"
            value={formData.builder_warranty_provider}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                builder_warranty_provider: v,
              }))
            }
          />{" "}
          <LeadField
            label="Expires"
            type="date"
            value={formData.builder_warranty_expires_on}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                builder_warranty_expires_on: v,
              }))
            }
          />{" "}
          <div className="text-ui-body text-ink-secondary mb-[12px]">
            Clearing both fields removes the warranty from this lead.
          </div>{" "}
        </LeadDialog>
      );
    if (showModal === "convert")
      return (
        <LeadDialog
          title="Convert to customer"
          error={formError}
          onClose={() => setShowModal(null)} action={save("Convert")}
        >
          {" "}
          <LeadCustomerPicker
            lead={wonLead}
            selectedId={formData.customer_id}
            onPick={pickConvertCustomer}
          />
          <Button className="mb-3" onClick={() => {
            setShowModal(null);
            setApptForm(leadAppointmentDraft(wonLead, services));
          }}>
            Add appointment
          </Button>
          <LeadField
            label="Monthly Value ($)"
            value={formData.monthly_value}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                monthly_value: v,
              }))
            }
            type="number"
          />{" "}
          <LeadField
            label="Initial Service Value ($)"
            value={formData.initial_service_value}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                initial_service_value: v,
              }))
            }
            type="number"
          />{" "}
          <LeadField
            label="WaveGuard Tier"
            value={formData.waveguard_tier}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                waveguard_tier: v,
              }))
            }
            options={["Platinum", "Gold", "Silver", "Bronze", "One-Time"]}
          />{" "}
        </LeadDialog>
      );
    if (showModal === "lost")
      return (
        <LeadDialog title="Mark lead lost" error={formError} onClose={() => setShowModal(null)} action={save("Mark lost")}>
          {" "}
          <LeadField
            label="Reason"
            value={formData.reason}
            onChange={(v) =>
              setFormData((f) => ({
                ...f,
                reason: v,
              }))
            }
            options={LOST_REASONS}
            required
          />
          {formData.reason === "competitor" && (
            <LeadField
              label="Competitor Name"
              value={formData.competitor}
              onChange={(v) =>
                setFormData((f) => ({
                  ...f,
                  competitor: v,
                }))
              }
            />
          )}
          <Field label="Notes" className="mb-[12px]">
            <Textarea
              value={formData.notes || ""}
              onChange={(e) =>
                setFormData((f) => ({
                  ...f,
                  notes: e.target.value,
                }))
              }
              className="w-full min-h-[80px] resize-y box-border"
            />
          </Field>{" "}
        </LeadDialog>
      );
    return null;
  };

  // ═════════════════════════════════════════════════════════════════════════
  // MAIN RENDER
  // ═════════════════════════════════════════════════════════════════════════
  return (
    <UiSurface className="min-w-0 max-w-[1400px] mx-auto text-zinc-900">
      {callDialog}
      {pipelineLoadError && (
        <ActionFeedback error onRetry={retryLoad} className="mb-4">
          Quotes data failed to load:{" "}
          {pipelineLoadError.message || String(pipelineLoadError)}
        </ActionFeedback>
      )}
      {notice && (
        <div ref={noticeRef} className="mb-4 scroll-mt-20 whitespace-pre-line">
          <ActionFeedback error={notice.error}>{notice.text}</ActionFeedback>
        </div>
      )}
      {renderPipeline()}
      {renderModal()}
      {renderAppointment()}
      {confirmDialog}
    </UiSurface>
  );
}
