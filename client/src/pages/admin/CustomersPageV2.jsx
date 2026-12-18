import { usePhoneListReturn, usePhoneListPosition, PhoneListPreview, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { useTabReady } from "../../hooks/useMobileTabTiming";
import { usePublishIntelligenceBarPageData } from '../../hooks/useIntelligenceBarPageData';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
// client/src/pages/admin/CustomersPageV2.jsx
// Monochrome V2 of CustomersPage. Strict 1:1 on data, endpoints, behavior:
//   - GET  /admin/customers?search=&stage=&tier=&city=&page=&limit=
//   - POST /admin/customers
//   - PUT  /admin/customers/:id
//   - DELETE /admin/customers/:id
//   - GET  /admin/customers/pipeline/view
// Scope: Directory view + header chrome + QuickAddModal redesigned.
// Map and AI Advisor lazy-load CustomerMap and CustomerIntelligenceTab from
// client/src/components/admin/ (extracted when V1 CustomersPage.jsx retired).
// Recorded health and retention segments compose with Directory filters.
//
// Daily driver: Virginia (CSR) + the owner. ~700 active customers + ~70
// new leads. The workspace Directory starts at 100 with selectable page sizes;
// ?tableControls=0 restores the legacy 500-row controls. Search + stage + tier + city
// filters compose into the query string. Mobile uses a stage-picker UX
// instead of the desktop Kanban.
//
// Audit focus:
// - Search debounce + abort: on a fast typer, do we cancel inflight
//   /admin/customers requests so results don't render out of order?
// - Filter composability: search + stage + tier + city all hit the
//   same endpoint. Confirm changing one filter clears stale rows
//   instead of mixing old + new pages.
// - Pagination at scale: default limit=100 with ~700 customers = 7 pages.
//   Verify the page state resets when filters change (otherwise
//   a filter that returns 50 results but page=4 will show empty).
// - Customer360 panel open/close: clicking a row opens the V2
//   Customer360ProfileV2 sheet. State management for which customer
//   is selected — does navigating away (back button) close it?
// - Inline edit (PUT /admin/customers/:id): optimistic UI vs API
//   confirmation. If the PUT fails, do we roll back the row?
// - Quick-add (POST /admin/customers) — phone duplicate check returns
//   409. Confirm the modal surfaces the conflict cleanly with a
//   "merge with existing?" path or a clear error.
import { Suspense, useState, useEffect, useRef, useId } from "react";
import { useLocation, useSearchParams, useNavigate, useOutletContext } from "react-router-dom";
import useRenderedTabBeacon from "../../hooks/useRenderedTabBeacon";
import { useAdminTableViews } from "../../hooks/useAdminTableViews";
import { useAdminTableScroll } from "../../hooks/useAdminTableScroll";
import { MissingPanelCode, lazyPanel } from "../../components/LazyPanel";
import { isChunkError, trackStaffImport } from "../../lib/staleChunkReload";
import {
  ChevronDown,
  Filter,
  MapPinned,
  MessageSquare,
  Phone,
  Search,
  Sparkles,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import Customer360Workspace from "../../components/admin/Customer360Workspace";
import CustomerDirectoryTable from "../../components/admin/CustomerDirectoryTable";
import { canMessageCustomer, useCustomerSms } from "../../components/admin/customer360/CustomerSmsPanel";
import CustomerGeocodeReviewPanel, { confirmDiscardDraft } from "../../components/admin/CustomerGeocodeReviewPanel";
import { registerLeaveGuard } from "../../lib/navigation-guard";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import AddressAutocomplete from "../../components/AddressAutocomplete";

const Customer360Profile = lazyPanel(
  () => import("../../components/admin/Customer360ProfileV2"),
  { dialog: "Customer profile" },
);
const MobileNewCustomerSheetLazy = lazyPanel(
  () => import("../../components/admin/MobileNewCustomerSheet"),
  { dialog: "New customer" },
);

function MobileNewCustomerSheet({ open, ...props }) {
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <MobileNewCustomerSheetLazy open {...props} />
    </Suspense>
  );
}
import useIsMobile from "../../hooks/useIsMobile";
import useCustomerEditor from "./useCustomerEditor";
import {
  CUSTOMER_TAG_OPTIONS,
  LEAD_SOURCE_OPTIONS,
  PROPERTY_LABEL_OPTIONS,
  normalizeCustomerTag,
} from "../../lib/customerFormOptions";
import CustomerHealthGrade from "../../components/admin/CustomerHealthGrade";
import CustomerHealthFilters from "../../components/admin/CustomerHealthFilters";
import DidYouMean, { isApproximateRow, splitApproximate } from "../../components/admin/DidYouMean";
import { Select, Textarea,
  Button,
  Badge,
  Card,
  CardBody,
  Field,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
  Input,
  TableColumnPicker,
  TablePagination,
  TableSavedViews,
  TableToolbar,
  inputStyles,
  UiSurface,
  useUiDensity,
  cn,
} from "../../components/ui";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import { formatETDateOnly } from "../../lib/timezone";
import { ARCHIVE_BILLING_NOTE, archiveConfirmMessage } from "../../lib/customerArchiveCopy";
import {
  ALL_CUSTOMER_TABLE_COLUMNS,
  CUSTOMER_HEALTH_RISKS,
  CUSTOMER_TABLE_COLUMNS,
  CUSTOMER_TABLE_VIEW_DEFAULTS,
  normalizeCustomerTableViewState,
} from "./customer-table-view-settings";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

const STAGES = [
  { key: "new_lead", label: "New Lead" },
  { key: "contacted", label: "Contacted" },
  { key: "estimate_sent", label: "Est. Sent" },
  { key: "estimate_viewed", label: "Est. Viewed" },
  { key: "follow_up", label: "Follow Up" },
  { key: "won", label: "Won" },
  { key: "active_customer", label: "Active" },
  { key: "at_risk", label: "At Risk" },
  { key: "churned", label: "Churned" },
  { key: "past_customer", label: "Past Customer" },
  { key: "lost", label: "Lost" },
];

const STAGE_MAP = {};
STAGES.forEach((stage) => {
  STAGE_MAP[stage.key] = stage;
});

const KANBAN_STAGES = [
  "new_lead",
  "contacted",
  "estimate_sent",
  "estimate_viewed",
  "follow_up",
  "won",
  "active_customer",
  "at_risk",
];
const LEAD_SOURCES = LEAD_SOURCE_OPTIONS;

// The Map plots every row matching the directory's current search and
// filters, in 500-row server pages, up to MAP_MAX_PAGES pages. Pages load one
// after another on the caller's AbortController signal; `isCurrent` lets a
// superseded load stop between pages. `fetchPage` runs one list request with
// the caller's signal. If page one fails the whole load fails (Retry card). If
// a later page fails, the pages already read stay on the map with an error
// notice and Retry, never a silently partial map.
const MAP_PAGE_SIZE = 500;
const MAP_MAX_PAGES = 10;

function appendNewRows(rows, seen, incoming) {
  for (const row of incoming) {
    if (row?.id != null && seen.has(row.id)) continue;
    if (row?.id != null) seen.add(row.id);
    rows.push(row);
  }
}

async function fetchMapPages(fetchPage, baseParams, isCurrent) {
  const rows = [];
  const seen = new Set();
  let total = 0;
  let totalPages = 1;
  for (let pageNumber = 1; pageNumber <= Math.min(totalPages, MAP_MAX_PAGES); pageNumber += 1) {
    const params = new URLSearchParams(baseParams);
    params.set("page", String(pageNumber));
    params.set("limit", String(MAP_PAGE_SIZE));
    let data;
    try {
      data = await fetchPage(params);
    } catch (e) {
      // Page one failing, a superseded load or an abort is a whole-load
      // failure (Retry card / silent stop). A later page failing keeps the
      // pages already read and hands the error back for a notice with Retry.
      if (pageNumber === 1 || e?.name === "AbortError" || !isCurrent()) throw e;
      return { customers: rows, total, totalPages, partialError: e };
    }
    if (!isCurrent()) return { customers: [], total: 0, totalPages: 1 };
    appendNewRows(rows, seen, Array.isArray(data) ? data : data?.customers || []);
    total = Number(data?.total) || rows.length;
    totalPages = Math.max(1, Number(data?.totalPages) || 1);
  }
  return { customers: rows, total, totalPages };
}

function loadCustomerPages(isMapLoad, fetchPage, params, isCurrent) {
  return isMapLoad ? fetchMapPages(fetchPage, params, isCurrent) : fetchPage(params);
}

const CUSTOMER_PANEL_LOADERS = {
  CustomerMap: () => import("../../components/admin/CustomerMap"),
  CustomerIntelligenceTab: () => import("../../components/admin/CustomerIntelligenceTab"),
};

function LegacyCustomersPanel({ exportName, props = {} }) {
  const [Component, setComponent] = useState(null);
  const [loadError, setLoadError] = useState(null);

  useEffect(() => {
    let cancelled = false;
    const loadPanel = CUSTOMER_PANEL_LOADERS[exportName];
    if (!loadPanel) {
      setLoadError(new Error(`Unknown customer panel: ${exportName}`));
      return undefined;
    }
    // Counted while on its way: Back can open a customer page meanwhile
    // (lib/staleChunkReload.js).
    trackStaffImport(loadPanel)
      .then((mod) => {
        if (!cancelled) setComponent(() => mod[exportName] || mod.default || null);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err);
      });
    return () => {
      cancelled = true;
    };
  }, [exportName]);

  if (loadError) {
    // A deploy removed the V1 code and the tab did not reload: the Reload
    // prompt of every part of a staff page (components/LazyPanel.jsx).
    if (isChunkError(loadError)) return <MissingPanelCode />;
    return (
      <div className="p-6 text-ui-body text-alert-fg">
        Could not load this panel: {loadError.message}
      </div>
    );
  }
  if (!Component) {
    return <div className="p-6 text-ui-body text-ink-tertiary">Loading...</div>;
  }
  return <Component {...props} />;
}

// Tier badge tone mapping. V2 drops all colored tier palette — all tiers
// render neutral. No-plan ("Bronze" default with no services) renders as
// plain text to de-emphasize.
function TierBadgeV2({ tier }) {
  if (!tier) return <span className="text-ui-caption text-ink-tertiary">—</span>;
  return <Badge tone="neutral">{tier}</Badge>;
}

function formatCustomerAddress(address) {
  if (!address) return "";
  if (typeof address === "string")
    return address.replace(/^,\s*|\s*,\s*$/g, "").trim();
  if (typeof address === "object") {
    const cityStateZip = [address.city, address.state, address.zip]
      .filter(Boolean)
      .join(" ");
    return [address.line1, address.line2, cityStateZip]
      .filter(Boolean)
      .join(", ")
      .trim();
  }
  return "";
}

// A search can match one of a customer's other homes. The server then sends
// that home as matchedHomeAddress; show (and map) it instead of the main address.
function directoryAddress(customer) {
  return formatCustomerAddress(customer.matchedHomeAddress || customer.address);
}

// --- Pipeline card (V2) ---
// Monochrome card. alert-fg is reserved for the delete-confirm state.
function PipelineCardV2({ customer, onDelete, canDelete = false }) {
  const [confirming, setConfirming] = useState(false);
  const daysInStage = customer.stageEnteredAt
    ? Math.floor((Date.now() - new Date(customer.stageEnteredAt)) / 86400000)
    : null;
  const addressLine =
    formatCustomerAddress(customer.address).split(",")[0] || "";
  const tier =
    customer.tier && customer.tier !== "Bronze" ? customer.tier : null;

  return (
    <div className="bg-white border border-hairline border-zinc-200 rounded-md p-3 mb-2 last:mb-0">
      {" "}
      <div className="flex justify-between items-start mb-1">
        {" "}
        <div className="text-ui-body font-medium text-ink-primary tracking-tight">
          {customer.firstName} {customer.lastName}
        </div>
        {canDelete && (
          <button data-ui-text-action
            onClick={(e) => {
              e.stopPropagation();
              setConfirming(!confirming);
            }}
            className="text-ink-tertiary hover:text-ink-primary text-14 leading-none u-focus-ring px-1"
            aria-label="Remove"
          >
            ×
          </button>
        )}
      </div>
      {confirming && (
        <div className="bg-alert-bg border border-hairline border-alert-fg/30 rounded p-2 mb-2">
          {" "}
          <div className="text-ui-label text-alert-fg mb-2">
            Delete {customer.firstName} {customer.lastName}?
          </div>
          <div className="text-ui-caption text-ink-secondary mb-2">{ARCHIVE_BILLING_NOTE}</div>{" "}
          <div className="flex gap-1.5">
            {" "}
            <Button
              variant="danger"
              size="sm"
              onClick={async () => {
                try {
                  const r = await fetch(
                    `${API_BASE}/admin/customers/${customer.id}`,
                    {
                      method: "DELETE",
                      headers: {
                        Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
                      },
                    },
                  );
                  if (!r.ok) {
                    const err = await r.json().catch(() => ({}));
                    throw new Error(err.message || err.error || `HTTP ${r.status}`);
                  }
                  onDelete?.(customer.id);
                } catch (e) {
                  alert("Delete failed: " + e.message);
                }
              }}
            >
              Delete
            </Button>{" "}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setConfirming(false)}
            >
              Cancel
            </Button>{" "}
          </div>{" "}
        </div>
      )}
      {addressLine && (
        <div className="text-ui-label text-ink-tertiary mb-2 truncate">
          {addressLine}
        </div>
      )}
      <div className="flex items-center gap-2 flex-wrap">
        {" "}
        <CustomerHealthGrade score={customer.leadScore} label="Lead score" />
        {tier && <TierBadgeV2 tier={tier} />}
        {customer.monthlyRate > 0 && (
          <span className="font-mono u-nums text-ui-label text-ink-primary">
            ${customer.monthlyRate}/mo
          </span>
        )}
      </div>
      {daysInStage != null && (
        <div className="text-ui-caption text-ink-tertiary ui-label mt-1.5">
          {daysInStage === 0 ? "Today" : `${daysInStage}d in stage`}
        </div>
      )}
    </div>
  );
}

// --- Pipeline column (V2) ---
function PipelineColumnV2({
  stage,
  customers,
  onDeleteCustomer,
  fullWidth = false,
  canDelete = false,
}) {
  const monthlyTotal = customers.reduce(
    (sum, c) => sum + (c.monthlyRate || 0),
    0,
  );
  const isAlertStage = stage.key === "at_risk" || stage.key === "churned";
  return (
    <div
      className={cn(
        "bg-white border border-hairline border-zinc-200 rounded-md flex flex-col",
        fullWidth ? "w-full" : "flex-shrink-0 w-[260px]",
      )}
      style={{ maxHeight: "calc(100vh - 220px)" }}
    >
      {" "}
      <div className="px-3.5 py-3 border-b border-hairline border-zinc-200 flex justify-between items-center">
        {" "}
        <div>
          {" "}
          <div className="flex items-center gap-2">
            {" "}
            <span className="text-ui-body font-medium text-ink-primary">
              {stage.label}
            </span>
            {isAlertStage && (
              <span className="inline-block w-1.5 h-1.5 rounded-full bg-alert-fg" />
            )}
          </div>{" "}
          <div className="text-ui-caption font-mono u-nums text-ink-tertiary mt-0.5">
            {customers.length}{" "}
            {customers.length === 1 ? "customer" : "customers"}
          </div>{" "}
        </div>
        {monthlyTotal > 0 && (
          <span className="font-mono u-nums text-ui-label text-ink-primary font-medium">
            ${monthlyTotal.toLocaleString()}/mo
          </span>
        )}
      </div>{" "}
      <div className="p-2 overflow-y-auto flex-1">
        {customers.length === 0 ? (
          <div className="text-ink-tertiary text-ui-label text-center py-5">
            No customers
          </div>
        ) : (
          customers.map((c) => (
            <PipelineCardV2
              key={c.id}
              customer={c}
              onDelete={onDeleteCustomer}
              canDelete={canDelete}
            />
          ))
        )}
      </div>{" "}
    </div>
  );
}

// --- Quick Add Modal (V2) ---
const EMPTY_QUICK_ADD_FORM = {
  firstName: "",
  lastName: "",
  phone: "",
  email: "",
  address: "",
  addressLine2: "",
  city: "",
  state: "FL",
  zip: "",
  profileLabel: "Primary",
  customProfileLabel: "",
  leadSource: "manual_entry",
  pipelineStage: "new_lead",
  tags: [],
  customTag: "",
  notes: "",
};

function normalizeQuickAddInitialValues(initialValues = {}) {
  const values = initialValues || {};
  return {
    ...EMPTY_QUICK_ADD_FORM,
    ...values,
    state: values.state || EMPTY_QUICK_ADD_FORM.state,
    tags: Array.isArray(values.tags) ? values.tags : EMPTY_QUICK_ADD_FORM.tags,
    customTag: "",
    customProfileLabel: values.customProfileLabel || "",
  };
}

function quickAddPresetFromSearchParams(searchParams) {
  const preset = {};
  for (const key of [
    "firstName",
    "lastName",
    "phone",
    "email",
    "address",
    "city",
    "state",
    "zip",
  ]) {
    const value = searchParams.get(key);
    if (value) preset[key] = value;
  }
  return preset;
}

// Fields whose edit invalidates a pending phone-match confirmation.
const PHONE_MATCH_SENSITIVE_FIELDS = new Set([
  "phone",
  "address",
  "addressLine2",
  "city",
  "state",
  "zip",
]);

function QuickAddModalV2({
  open,
  onClose,
  onCreated,
  initialValues = null,
  title = "Add customer",
}) {
  const density = useUiDensity();
  const formId = useId();
  const [form, setForm] = useState(() =>
    normalizeQuickAddInitialValues(initialValues),
  );
  useEffect(() => {
    if (open) {
      setForm(normalizeQuickAddInitialValues(initialValues));
      setPhoneMatch(null);
    }
  }, [open, initialValues]);
  const [submitting, setSubmitting] = useState(false);
  // 409 phone-match conflict from POST /admin/customers ({ code, match }) —
  // the admin picks attach / duplicate / separate account, and we resubmit
  // with the matching confirm flag.
  const [phoneMatch, setPhoneMatch] = useState(null);

  const set = (k, v) => {
    // A pending phone-match confirmation is only valid for the phone/address
    // the admin saw it for — editing either invalidates it.
    if (PHONE_MATCH_SENSITIVE_FIELDS.has(k)) setPhoneMatch(null);
    setForm((p) => ({ ...p, [k]: v }));
  };
  const selectedTags = Array.isArray(form.tags) ? form.tags : [];
  const resolvedProfileLabel =
    form.profileLabel === "__custom__"
      ? form.customProfileLabel.trim()
      : form.profileLabel;

  const addTag = (value) => {
    const normalized = normalizeCustomerTag(value);
    if (!normalized) return;
    setForm((p) => {
      const tags = Array.isArray(p.tags) ? p.tags : [];
      return tags.includes(normalized)
        ? p
        : { ...p, tags: [...tags, normalized] };
    });
  };

  const removeTag = (value) => {
    setForm((p) => ({
      ...p,
      tags: (Array.isArray(p.tags) ? p.tags : []).filter(
        (tag) => tag !== value,
      ),
    }));
  };

  const addCustomTag = () => {
    const tag = normalizeCustomerTag(form.customTag);
    if (!tag) return;
    addTag(tag);
    set("customTag", "");
  };

  const submitCustomer = async (extraFlags = {}) => {
    setSubmitting(true);
    try {
      const body = {
        ...form,
        addressLine1: form.address,
        profileLabel: resolvedProfileLabel || undefined,
        tags: selectedTags,
        ...extraFlags,
      };
      delete body.customProfileLabel;
      delete body.customTag;
      const r = await fetch(`${API_BASE}/admin/customers`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!r.ok) {
        const errorBody = await r.json().catch(() => ({}));
        // Live phone match (server confirm gate): surface the choice instead
        // of a failure — the admin resubmits with the chosen confirm flag.
        if (
          r.status === 409 &&
          (errorBody.code === "DUPLICATE_PROFILE" ||
            errorBody.code === "PHONE_MATCH_CONFIRM")
        ) {
          setPhoneMatch(errorBody);
          return;
        }
        throw new Error(errorBody.message || errorBody.error || `HTTP ${r.status}`);
      }
      const data = await r.json().catch(() => ({}));
      setPhoneMatch(null);
      onCreated(data);
      onClose();
    } catch (err) {
      window.alert("Failed to create customer: " + err.message);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!form.firstName.trim() || !form.phone.trim()) return;
    await submitCustomer();
  };

  const INPUT_CLS =
    "block w-full bg-white text-ui-body text-zinc-900 border-hairline border-zinc-300 rounded-sm h-9 px-3 " +
    "focus:outline-none focus:border-zinc-900 focus:ring-2 focus:ring-zinc-900";
  const LABEL_CLS = "block ui-label text-zinc-900 mb-1";
  const FORM_FONT = { fontFamily: "Roboto, Arial, sans-serif" };

  return (
    <Dialog open={open} onClose={onClose} size="md">
      {" "}
      <DialogHeader>
        {" "}
        <DialogTitle>{title}</DialogTitle>{" "}
      </DialogHeader>{" "}
      <form onSubmit={handleSubmit} style={FORM_FONT}>
        {" "}
        <DialogBody className="flex flex-col gap-3">
          {" "}
          {phoneMatch && (
            <div
              className="rounded-sm border-hairline border-zinc-300 bg-zinc-50 p-3 flex flex-col gap-2"
              role="status"
            >
              <div className="text-ui-body text-zinc-900">
                This phone belongs to{" "}
                <strong>{phoneMatch.match?.name || "an existing customer"}</strong>
                {phoneMatch.match?.address
                  ? ` at ${phoneMatch.match.address}`
                  : ""}
                .{" "}
                {phoneMatch.code === "DUPLICATE_PROFILE"
                  ? "They already have a profile at this address — submitting again would create a duplicate."
                  : "Attach this address to their account as an additional property, or create a separate account."}
              </div>
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="primary"
                  type="button"
                  disabled={submitting}
                  onClick={() =>
                    submitCustomer(
                      phoneMatch.code === "DUPLICATE_PROFILE"
                        ? {
                            confirmDuplicate: true,
                            confirmMatchedAccountId: phoneMatch.match?.accountId,
                          }
                        : {
                            confirmAttach: true,
                            confirmMatchedAccountId: phoneMatch.match?.accountId,
                          },
                    )
                  }
                >
                  {phoneMatch.code === "DUPLICATE_PROFILE"
                    ? "Create duplicate profile"
                    : "Attach as additional property"}
                </Button>
                <Button
                  variant="ghost"
                  type="button"
                  disabled={submitting}
                  onClick={() =>
                    submitCustomer({ forceNewAccount: true, ignorePhoneMatch: true })
                  }
                >
                  Create separate account
                </Button>
                <Button
                  variant="ghost"
                  type="button"
                  onClick={() => setPhoneMatch(null)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
          <div className="grid grid-cols-2 gap-3">
            {" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-firstName`} className={LABEL_CLS}>First name *</label>{" "}
              <Input
                id={`${formId}-firstName`}
                value={form.firstName}
                onChange={(e) => set("firstName", e.target.value)}
                className={INPUT_CLS}
                required
              />{" "}
            </div>{" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-lastName`} className={LABEL_CLS}>Last name</label>{" "}
              <Input
                id={`${formId}-lastName`}
                value={form.lastName}
                onChange={(e) => set("lastName", e.target.value)}
                className={INPUT_CLS}
              />{" "}
            </div>{" "}
          </div>{" "}
          <div className="grid grid-cols-2 gap-3">
            {" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-phone`} className={LABEL_CLS}>Phone *</label>{" "}
              <Input
                id={`${formId}-phone`}
                value={form.phone}
                onChange={(e) => set("phone", e.target.value)}
                className={INPUT_CLS}
                placeholder="+1…"
                required
              />{" "}
            </div>{" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-email`} className={LABEL_CLS}>Email</label>{" "}
              <Input
                type="email"
                id={`${formId}-email`}
                value={form.email}
                onChange={(e) => set("email", e.target.value)}
                className={INPUT_CLS}
              />{" "}
            </div>{" "}
          </div>{" "}
          <div>
            {" "}
            <label htmlFor={`${formId}-address`} className={LABEL_CLS}>Address</label>{" "}
            <AddressAutocomplete
              id={`${formId}-address`}
              value={form.address}
              onChange={(value) => set("address", value)}
              onSelect={(parts) => {
                setPhoneMatch(null);
                setForm((p) => ({
                  ...p,
                  address: parts.line1 || parts.formatted || p.address,
                  addressLine2: parts.line2 || "",
                  city: parts.city || p.city,
                  state: parts.state || p.state || "FL",
                  zip: parts.zip || p.zip,
                }));
              }}
              className={inputStyles({ density, className: INPUT_CLS })}
              style={{ height: 36 }}
            />{" "}
          </div>{" "}
          <div>
            <label htmlFor={`${formId}-addressLine2`} className={LABEL_CLS}>Address line 2</label>
            <Input
              id={`${formId}-addressLine2`}
              value={form.addressLine2}
              onChange={(e) => set("addressLine2", e.target.value)}
              className={INPUT_CLS}
              autoComplete="address-line2"
              placeholder="Unit, suite, apartment"
            />
          </div>
          <div className="grid grid-cols-[1fr_80px_120px] gap-3">
            {" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-city`} className={LABEL_CLS}>City</label>{" "}
              <Input
                id={`${formId}-city`}
                value={form.city}
                onChange={(e) => set("city", e.target.value)}
                className={INPUT_CLS}
              />{" "}
            </div>{" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-state`} className={LABEL_CLS}>State</label>{" "}
              <Input
                id={`${formId}-state`}
                value={form.state}
                onChange={(e) =>
                  set("state", e.target.value.toUpperCase().slice(0, 2))
                }
                className={INPUT_CLS}
              />{" "}
            </div>{" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-zip`} className={LABEL_CLS}>ZIP</label>{" "}
              <Input
                id={`${formId}-zip`}
                value={form.zip}
                onChange={(e) => set("zip", e.target.value)}
                className={INPUT_CLS}
                inputMode="numeric"
              />{" "}
            </div>{" "}
          </div>{" "}
          <div>
            {" "}
            <label htmlFor={`${formId}-profileLabel`} className={LABEL_CLS}>Property label</label>{" "}
            <Select
              id={`${formId}-profileLabel`}
              value={form.profileLabel}
              onChange={(e) => set("profileLabel", e.target.value)}
              className={cn(INPUT_CLS, "cursor-pointer")}
            >
              {PROPERTY_LABEL_OPTIONS.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </Select>
            {form.profileLabel === "__custom__" && (
              <Input
                aria-label="Custom property label"
                value={form.customProfileLabel}
                onChange={(e) => set("customProfileLabel", e.target.value)}
                className={cn(INPUT_CLS, "mt-2")}
                placeholder="Rental - Cape Coral"
              />
            )}
          </div>{" "}
          <div className="grid grid-cols-2 gap-3">
            {" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-leadSource`} className={LABEL_CLS}>Lead source</label>{" "}
              <Select
                id={`${formId}-leadSource`}
                value={form.leadSource}
                onChange={(e) => set("leadSource", e.target.value)}
                className={cn(INPUT_CLS, "cursor-pointer")}
              >
                {LEAD_SOURCES.map((s) => (
                  <option key={s} value={s}>
                    {s.replace(/_/g, " ")}
                  </option>
                ))}
              </Select>{" "}
            </div>{" "}
            <div>
              {" "}
              <label htmlFor={`${formId}-pipelineStage`} className={LABEL_CLS}>Pipeline stage</label>{" "}
              <Select
                id={`${formId}-pipelineStage`}
                value={form.pipelineStage}
                onChange={(e) => set("pipelineStage", e.target.value)}
                className={cn(INPUT_CLS, "cursor-pointer")}
              >
                {STAGES.map((s) => (
                  <option key={s.key} value={s.key}>
                    {s.label}
                  </option>
                ))}
              </Select>{" "}
            </div>{" "}
          </div>{" "}
          <div>
            {" "}
            <label htmlFor={`${formId}-tags`} className={LABEL_CLS}>Tags</label>{" "}
            <div className="flex gap-2">
              {" "}
              <Select
                id={`${formId}-tags`}
                value=""
                onChange={(e) => addTag(e.target.value)}
                className={cn(INPUT_CLS, "cursor-pointer flex-1")}
              >
                {" "}
                <option value="">Add a tag...</option>
                {CUSTOMER_TAG_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>{" "}
              <Input
                aria-label="Custom tag"
                value={form.customTag}
                onChange={(e) => set("customTag", e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === ",") {
                    e.preventDefault();
                    addCustomTag();
                  }
                }}
                onBlur={addCustomTag}
                className={cn(INPUT_CLS, "flex-1")}
                placeholder="Custom tag"
              />{" "}
            </div>
            {selectedTags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {selectedTags.map((tag) => (
                  <button data-ui-text-action
                    key={tag}
                    type="button"
                    onClick={() => removeTag(tag)}
                    className="inline-flex items-center h-6 px-2 rounded-xs border-hairline border-zinc-200 bg-zinc-50 text-ui-caption text-ink-secondary hover:bg-zinc-100"
                    title="Remove tag"
                  >
                    {tag.replace(/_/g, " ")} ×
                  </button>
                ))}
              </div>
            )}
          </div>{" "}
          <div>
            {" "}
            <label htmlFor={`${formId}-notes`} className={LABEL_CLS}>Notes</label>{" "}
            <Textarea
              rows={3}
              id={`${formId}-notes`}
              value={form.notes}
              onChange={(e) => set("notes", e.target.value)}
              className={cn(INPUT_CLS, "h-auto py-2 resize-y")}
            />{" "}
          </div>{" "}
        </DialogBody>{" "}
        <DialogFooter>
          {" "}
          <Button variant="ghost" onClick={onClose} type="button">
            Cancel
          </Button>{" "}
          <Button
            variant="primary"
            type="submit"
            disabled={submitting}
            className="font-bold"
          >
            {submitting ? "Submitting…" : "Submit"}
          </Button>{" "}
        </DialogFooter>{" "}
      </form>{" "}
    </Dialog>
  );
}

// Sortable header cell
function SortHeaderV2({
  label,
  sortKey,
  currentSort,
  currentDir,
  onSort,
  className,
}) {
  const active = currentSort === sortKey;
  return (
    <button data-ui-text-action
      type="button"
      onClick={() => onSort(sortKey)}
      style={{ fontWeight: 700 }}
      className={cn(
        "inline-flex items-center gap-1 text-ui-caption ui-label text-zinc-900 bg-transparent border-0 p-0 focus:outline-none",
        className,
      )}
    >
      {label}
      {active && (
        <span className="text-ui-caption">{currentDir === "asc" ? "↑" : "↓"}</span>
      )}
    </button>
  );
}

// --- Command header ---
const VIEWS = [
  { key: "directory", label: "Directory", Icon: Users },
  { key: "map", label: "Map", Icon: MapPinned },
  { key: "intelligence", label: "Opportunities", Icon: Sparkles },
];

const ADMIN_ONLY_VIEWS = new Set(["intelligence", "map"]);

// Map and Opportunities stay openable by ?view=map / ?view=intelligence
// bookmarks, but hidden from the visible Customers header (owner 2026-12-01).
const HIDDEN_CUSTOMER_VIEWS = new Set(["map", "intelligence"]);

function CustomersCommandHeader({ view, onViewChange, onAddCustomer, isAdmin, compact }) {
  const density = useUiDensity();
  if (compact) return <h1 className="sr-only">Customers</h1>;
  const views = VIEWS.filter((v) => !HIDDEN_CUSTOMER_VIEWS.has(v.key) && (isAdmin || !ADMIN_ONLY_VIEWS.has(v.key)));
  const activeConfig = VIEWS.find((v) => v.key === view) || views[0];

  return (
    <AdminCommandHeader
      variant={density === 'legacy' ? 'framed' : 'workspace'}
      title="Customers"
      icon={activeConfig.Icon}
      sections={views}
      activeKey={view}
      onSectionChange={onViewChange}
      ariaLabel="Customers section"
      action={
        isAdmin
          ? {
              label: "Add Customer",
              icon: UserPlus,
              onClick: onAddCustomer,
            }
          : null
      }
    />
  );
}

function PhoneListOptions({ children }) {
  return (
    <details className="customer-list-options">
      <summary className="u-focus-ring">List options</summary>
      <div className="flex flex-wrap items-end gap-2 py-2">{children}</div>
    </details>
  );
}

function PhoneDirectoryControls({
  search, onSearchChange, filterButton, onAdd, onReset, count, children,
}) {
  const [expanded, setExpanded] = useState(false);
  const optionsId = useId();
  const results = <span className="u-nums">{count}</span>;
  return (
    <section aria-label="Customers controls" className="directory-phone-controls">
      <div className="flex items-center gap-2">
        <label className="c360-search-field min-w-0 flex-1">
          <Search size={18} aria-hidden />
          <Input type="search" aria-label="Customers search" placeholder="Search"
            value={search} onChange={(event) => onSearchChange(event.target.value)} />
        </label>
        {filterButton}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {!onReset && results}
        <Button variant="ghost" aria-expanded={expanded} aria-controls={optionsId}
          onClick={() => setExpanded(!expanded)}>
          List options <ChevronDown size={16} aria-hidden />
        </Button>
        <Button onClick={onAdd}><UserPlus size={16} aria-hidden /> Add Customer</Button>
      </div>
      <div id={optionsId} hidden={!expanded}>
        <div className="directory-phone-options flex flex-wrap items-end gap-2">{children}</div>
      </div>
      {onReset && <div className="flex items-center justify-between gap-2">
        {results}
        <Button variant="secondary" onClick={onReset}>Reset filters</Button>
      </div>}
    </section>
  );
}

function DirectoryListOptions({
  sortDir, onSortDirChange, visibleColumns, onVisibleColumnsChange,
  savedViewController, onApplySavedView,
}) {
  return (
    <>
      <Field label="Sort" className="w-40">
        <Select
          aria-label="Customers sort"
          value={sortDir}
          onChange={(event) => onSortDirChange(event.target.value)}
        >
          <option value="asc">Name A–Z</option>
          <option value="desc">Name Z–A</option>
        </Select>
      </Field>
      <TableColumnPicker
        label="Customers"
        columns={CUSTOMER_TABLE_COLUMNS}
        visibleColumns={visibleColumns}
        onChange={onVisibleColumnsChange}
      />
      {savedViewController && (
        <TableSavedViews
          label="Customers"
          controller={savedViewController}
          onApply={onApplySavedView}
        />
      )}
    </>
  );
}

function CustomerDirectoryToolbar({
  view, isMobile, enabled, compact, count, onAdd,
  search, onSearchChange, activeFilterCount, onFilter, onReset,
  ...listOptions
}) {
  if (view !== "directory") return null;
  const filterButton = (
    <Button
      variant="secondary"
      onClick={onFilter}
      aria-label="Filter customers"
      className="shrink-0 gap-2"
    >
      <Filter size={16} strokeWidth={1.75} />
      Filter
      {activeFilterCount > 0 && (
        <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1 rounded-full bg-zinc-900 text-white font-mono text-14">
          {activeFilterCount}
        </span>
      )}
    </Button>
  );

  if (!enabled) {
    return (
      <div className="customer-directory-tools flex items-center gap-2 mb-4">
        <label className="c360-search-field min-w-0 flex-1 sm:max-w-md">
          <Search size={17} aria-hidden />
          <Input
            id="customers-search"
            name="customerSearch"
            type="search"
            aria-label="Search customers"
            value={search}
            onChange={(event) => onSearchChange(event.target.value)}
            placeholder="Search customers..."
            className="pl-10"
          />
        </label>
        {filterButton}
      </div>
    );
  }

  const canReset = Boolean(search.trim()) || activeFilterCount > 0;
  const options = <DirectoryListOptions {...listOptions} />;
  if (compact) {
    return (
      <PhoneDirectoryControls search={search} onSearchChange={onSearchChange} filterButton={filterButton}
        onAdd={onAdd} onReset={canReset ? onReset : null} count={count}>
        {options}
      </PhoneDirectoryControls>
    );
  }
  return (
    <div className="mb-4">
      <TableToolbar
        label="Customers"
        search={search}
        onSearchChange={onSearchChange}
        searchPlaceholder="Search customers..."
        onReset={onReset}
        canReset={canReset}
      >
        {filterButton}
        {isMobile ? <PhoneListOptions>{options}</PhoneListOptions> : options}
      </TableToolbar>
    </div>
  );
}

// --- Filter pill ---
function FilterPill({ active, onClick, alert = false, children }) {
  return (
    <button data-ui-text-action
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={cn(
        "text-14 px-3 h-11 rounded-full border-hairline whitespace-nowrap transition-colors",
        active
          ? alert
            ? "bg-alert-bg text-alert-fg border-alert-fg"
            : "bg-zinc-900 text-white border-zinc-900"
          : "bg-white text-ink-secondary border-zinc-200 hover:bg-zinc-50",
      )}
    >
      {children}
    </button>
  );
}

function pipelineCustomersFrom(data) {
  if (Array.isArray(data?.customers)) return data.customers;
  if (!data?.pipeline) return [];
  return Object.entries(data.pipeline).flatMap(([stage, group]) =>
    (group?.customers || []).map((customer) => {
      const nameParts = (customer.name || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      return {
        ...customer,
        firstName:
          customer.firstName || customer.first_name || nameParts[0] || "",
        lastName:
          customer.lastName ||
          customer.last_name ||
          nameParts.slice(1).join(" "),
        pipelineStage:
          customer.pipelineStage || customer.pipeline_stage || stage,
        stageEnteredAt:
          customer.stageEnteredAt ||
          customer.pipelineStageChangedAt ||
          customer.pipeline_stage_changed_at,
      };
    }),
  );
}

// Views with a real render conditional below — the usage beacon reports
// only these; ?view= is otherwise unvalidated (an unknown value renders no
// panel, so there is no leaf to report).
const CUSTOMER_VIEW_KEYS = new Set([
  "directory",
  "pipeline",
  "map",
  "intelligence",
]);

// Same call action as the existing directory. Its confirmation, endpoint,
// and request body remain unchanged when the action moves into the menu.
async function callCustomer(customer) {
  if (!window.confirm(`Call ${customer.firstName || ""} ${customer.lastName || ""} at ${customer.phone}?\n\nWaves will call your phone first — press 1 to connect.`)) return;
  try {
    const result = await adminFetch("/admin/communications/call", {
      method: "POST", body: JSON.stringify({ to: customer.phone, customerIdHint: customer.id }),
    });
    if (!result?.success) window.alert("Call failed: " + (result?.error || "unknown error"));
  } catch (err) {
    window.alert("Call failed: " + err.message);
  }
}

const TABLE_COLS = "1.6fr 2fr 0.3fr 0.6fr 0.9fr";
const NAME_SORT_KEYS = new Set(["name", "lastName", "firstName"]);
const NUMBER_SORT_KEYS = new Set([
  "leadScore",
  "monthlyRate",
  "lifetimeRevenue",
]);
const SERVER_SORT_KEYS = {
  name: "name",
  lastName: "name",
  firstName: "name",
  lifetimeRevenue: "revenue",
  leadScore: "lead_score",
  monthlyRate: "rate",
  lastContactDate: "last_contact",
};
function customerDirectoryPageSize(tableControlsActive, selectedPageSize) {
  return tableControlsActive ? selectedPageSize : 500;
}

function customerTableMode(searchParams, { view, workspaceMode, isAdmin, isMobile }) {
  const tableControlsRequested = searchParams.get("tableControls") !== "0";
  const workspaceTableControls = tableControlsRequested && workspaceMode;
  const healthRisk = searchParams.get("healthRisk");
  const homeNotes = searchParams.get("homeNotes");
  const tableControlsEnabled = workspaceTableControls && view === "directory";
  return {
    tableControlsEnabled,
    compactDirectory: tableControlsEnabled && isMobile && isAdmin,
    savedViewsEnabled: searchParams.get("savedViews") === "1" && workspaceTableControls,
    explicitHealthRisk: CUSTOMER_HEALTH_RISKS.has(healthRisk) ? healthRisk : null,
    explicitHomeNotes: homeNotes === "missing" || homeNotes === "has" ? homeNotes : null,
  };
}

function customerDirectoryPath(customerId, currentParams) {
  const params = new URLSearchParams();
  if (customerId) params.set("customerId", customerId);
  for (const key of ["tableControls", "savedViews"]) {
    const value = currentParams.get(key);
    if (value !== null) params.set(key, value);
  }
  const query = params.toString();
  return `/admin/customers${query ? `?${query}` : ""}`;
}

function customerSortValue(customer, key) {
  // First name only; missing names sort last, matching the server reader.
  if (NAME_SORT_KEYS.has(key))
    return (
      String(customer.firstName || "")
        .toLowerCase()
        .trim() || "￿"
    );
  if (NUMBER_SORT_KEYS.has(key)) return customer[key] || 0;
  if (key === "lastContactDate") return customer[key] || "";
  return (customer[key] || "").toString().toLowerCase();
}

function localDirectoryMatches(customers, term) {
  const digits = /^[+()\d. -]+$/.test(term) ? term.replace(/\D/g, "") : "";
  return customers.filter((c) => c.id && !c.approximate && (
    [c.firstName, c.lastName].join(" ").toLowerCase().includes(term)
    || directoryAddress(c).toLowerCase().includes(term)
    || (digits.length >= 3 && String(c.phone || "").replace(/\D/g, "").includes(digits))
  )).slice(0, 5);
}

function DirectoryPreview({ place, customers, search, onOpen }) {
  const term = search.trim().toLowerCase();
  const status = place ? "Updating customers…" : term ? "Searching customers…" : "Loading customers…";
  const matches = !place && term.length >= 2 ? localDirectoryMatches(customers, term) : [];
  if (!matches.length) return (
    <PhoneListPreview place={place} status={status} fallbackName="Customer">
      <PhoneListLoading>{status}</PhoneListLoading>
    </PhoneListPreview>
  );
  // Only IDs from the mounted directory can navigate. Never give a saved
  // tab preview or a pending search access to contact or edit actions.
  return <section aria-label="From this list" aria-busy="true" className="admin-waves-panel px-3 py-2">
    <div role="status" className="text-14 text-ink-secondary py-1">{status}</div>
    {matches.map((c) => (
      <button key={c.id} type="button" onClick={() => onOpen(c.id)}
        className="flex w-full min-h-11 cursor-pointer appearance-none items-center gap-3 rounded-lg border-0 bg-transparent px-1 py-3 text-left u-focus-ring">
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          <span className="block text-16 font-medium text-ink-primary">{[c.firstName, c.lastName].join(" ").trim() || c.companyName || "Customer"}</span>
          <span className="block text-14 text-ink-secondary">{directoryAddress(c) || c.phone}</span>
        </span>
        <span className="shrink-0 rounded-full bg-[#ffd700] px-3 py-2 text-14 font-medium text-[#04395e]">View profile</span>
      </button>
    ))}
  </section>;
}

// Suppress previous results on filter, account, sort or view changes.
// The first entry of the directory key is the search string.
function sameDirectory(previous, current) {
  return previous && JSON.stringify(JSON.parse(previous).slice(1)) === JSON.stringify(JSON.parse(current).slice(1));
}

function directoryCounts(exact, suggested, compact, preview, error) {
  const count = (n, label) => `${n} ${label}${n === 1 ? "" : "s"}`;
  const text = suggested > 0 ? `${exact} exact · ${count(suggested, "suggestion")}` : count(exact, "result");
  if (compact) return { toolbar: preview || error ? null : text };
  return { list: <div className="u-nums text-ui-caption text-ink-tertiary text-right mb-3 mt-3">{text}</div> };
}

function CustomerDirectoryView({
  preview, view, compact, count,
  totalCustomers,
  workspaceMode,
  isMobile,
  sortBy,
  sortDir,
  handleSort,
  error,
  loadCustomers,
  filteredSorted,
  openCustomerProfile,
  onOpenCustomerProfile,
  startEdit,
  handleDeleteCustomer,
  geocodeReviewRefreshToken,
  onDraftActiveChange,
  isAdmin,
  editingId,
  customerEditor,
  totalPages,
  page,
  setPage,
  pageSize,
  setPageSize,
  tableControlsEnabled,
  visibleColumns,
  loading,
  searchActive,
}) {
  const openMessages = useCustomerSms();
  const openCustomerMessages = (customer) => {
    openMessages?.(
      { id: customer.id, firstName: customer.firstName, lastName: customer.lastName, phone: customer.phone },
      { layout: "sheet" },
    );
  };
  return (
    view === "directory" && (
      <>
        {isAdmin && (
          // The queue's own customer-name links already guard themselves
          // against THIS row's draft (ReviewSummary's draftActive check) —
          // raw openCustomerProfile, not the directory-level guarded one, so
          // a confirmed discard here is never re-prompted by that guard.
          <CustomerGeocodeReviewPanel
            onSelectCustomer={openCustomerProfile}
            refreshToken={geocodeReviewRefreshToken}
            onResolved={loadCustomers}
            onDraftActiveChange={onDraftActiveChange}
          />
        )}
        {preview || <>
        {count}
        {/* Desktop table header */}
        {!workspaceMode && !isMobile && (
          <div
            className="grid gap-1.5 px-4 py-2.5 mb-1 text-ui-caption ui-label text-zinc-900"
            style={{ gridTemplateColumns: TABLE_COLS, fontWeight: 700 }}
          >
            {" "}
            <div className="flex justify-center">
              {" "}
              <SortHeaderV2
                label="Name"
                sortKey="lastName"
                currentSort={sortBy}
                currentDir={sortDir}
                onSort={handleSort}
              />{" "}
            </div>{" "}
            <div className="text-center">Address</div>{" "}
            <div className="text-center">Score</div>{" "}
            <div className="text-center">Next Svc</div> <div />{" "}
          </div>
        )}
        {/* Rows */}
        {error ? (
          <Card>
            <CardBody className="p-12 text-center">
              <div className="text-14 text-alert-fg mb-2">
                {isRateLimitError(error)
                  ? "Too many requests"
                  : "Failed to load customers"}
              </div>
              <div className="text-ui-body text-ink-tertiary mb-4">
                {isRateLimitError(error)
                  ? "Wait a few seconds and try again."
                  : error?.message || String(error)}
              </div>
              <Button variant="primary" onClick={() => loadCustomers()}>
                Retry
              </Button>
            </CardBody>
          </Card>
        ) : filteredSorted.length === 0 ? (
          <Card>
            {" "}
            <CardBody className="p-12 text-center">
              {" "}
              <div className="text-14 text-ink-primary mb-1">
                No customers found
              </div>{" "}
              <div className="text-ui-body text-ink-tertiary">
                {isAdmin
                  ? "Try adjusting your filters or add a new customer"
                  : "Try adjusting your filters"}
              </div>{" "}
            </CardBody>{" "}
          </Card>
        ) : workspaceMode ? (
          <CustomerDirectoryTable
            compact={compact}
            customers={filteredSorted.map((customer) => ({
              ...customer,
              address: directoryAddress(customer),
            }))}
            onOpen={onOpenCustomerProfile}
            onEdit={startEdit}
            onDelete={handleDeleteCustomer}
            // The call bridge is owner-only: no "Call via Waves" menu item for a technician.
            onCall={isAdmin ? callCustomer : undefined}
            onMessage={openCustomerMessages}
            canEdit={isAdmin}
            sortBy={sortBy}
            sortDir={sortDir}
            onSort={handleSort}
            editingId={editingId}
            editor={customerEditor}
            visibleColumns={tableControlsEnabled ? visibleColumns : ALL_CUSTOMER_TABLE_COLUMNS}
          />
        ) : (
          filteredSorted.map((c, at) => {
            return (
              <div key={c.id} className="mb-2">
                {isApproximateRow(c) && !isApproximateRow(filteredSorted[at - 1]) && <DidYouMean className="mb-2" />}
                {isMobile ? (
                  (() => {
                    const addr = directoryAddress(c);
                    return (
                      <div
                        data-customer-id={c.id}
                        data-place-id={c.id} data-place-name={[c.firstName, c.lastName].filter(Boolean).join(" ")}
                        className="bg-white border-hairline border-zinc-200 rounded-sm px-3 flex items-center gap-3"
                        style={{ height: 64 }}
                      >
                        {" "}
                        <CustomerHealthGrade score={c.healthScore} />{" "}
                        <div className="flex-1 min-w-0 flex flex-col gap-0.5">
                          {" "}
                          <button data-ui-text-action
                            type="button"
                            onClick={() => onOpenCustomerProfile(c.id)}
                            aria-label={`Open ${c.firstName || ""} ${c.lastName || ""} customer profile`.trim()}
                            className="text-14 font-medium text-zinc-900 hover:underline truncate text-left bg-transparent border-0 p-0 cursor-pointer u-focus-ring rounded-xs"
                          >
                            {c.firstName} {c.lastName}
                          </button>
                          {addr ? (
                            <a
                              href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(addr)}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              onClick={(e) => e.stopPropagation()}
                              className="text-ui-caption text-ink-tertiary truncate no-underline hover:text-ink-primary"
                            >
                              {addr}
                            </a>
                          ) : (
                            <div className="text-ui-caption text-ink-tertiary">—</div>
                          )}
                        </div>
                        {isAdmin && c.phone && (
                          <button data-ui-text-action
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void callCustomer(c);
                            }}
                            aria-label="Call via Waves"
                            title="Call via Waves — rings your phone first, press 1 to connect"
                            className="inline-flex items-center justify-center h-11 w-11 sm:h-9 sm:w-9 border-hairline border-zinc-900 rounded-xs text-white bg-zinc-900 hover:bg-zinc-800"
                          >
                            {" "}
                            <Phone size={16} strokeWidth={1.75} />{" "}
                          </button>
                        )}
                        {canMessageCustomer(c, isAdmin) && (
                          <button
                            type="button"
                            data-ui-text-action
                            onClick={(e) => {
                              e.stopPropagation();
                              openCustomerMessages(c);
                            }}
                            aria-label="SMS"
                            className="inline-flex items-center justify-center h-11 w-11 sm:h-9 sm:w-9 border-hairline border-zinc-900 rounded-xs text-white bg-zinc-900 hover:bg-zinc-800"
                          >
                            {" "}
                            <MessageSquare size={16} strokeWidth={1.75} />{" "}
                          </button>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <div
                    onClick={() => onOpenCustomerProfile(c.id)}
                    onKeyDown={(event) => {
                      if (event.target !== event.currentTarget) return;
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        onOpenCustomerProfile(c.id);
                      }
                    }}
                    role="button"
                    tabIndex={0}
                    aria-label={`Open ${c.firstName || ""} ${c.lastName || ""} customer profile`.trim()}
                    className="grid gap-1.5 px-4 py-3 items-center bg-white border-hairline border-zinc-200 rounded-sm cursor-pointer hover:bg-zinc-50 transition-colors"
                    style={{ gridTemplateColumns: TABLE_COLS }}
                  >
                    {" "}
                    <div className="text-ui-body font-medium text-ink-primary text-center">
                      {c.firstName} {c.lastName}
                      {c.profileLabel && c.profileLabel !== "Primary" && (
                        <span className="ml-1 text-ui-caption font-normal text-ink-tertiary">
                          · {c.profileLabel}
                        </span>
                      )}
                    </div>{" "}
                    <div className="text-ui-label text-ink-secondary truncate text-center">
                      {(() => {
                        const full = directoryAddress(c);
                        if (!full)
                          return <span className="text-ink-tertiary">—</span>;
                        return (
                          <a
                            href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(full)}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            className="text-zinc-900 hover:underline"
                          >
                            {full}
                          </a>
                        );
                      })()}
                    </div>{" "}
                    <div className="flex items-center justify-center">
                      {" "}
                      <CustomerHealthGrade score={c.healthScore} />{" "}
                    </div>{" "}
                    <div className="u-nums text-ui-caption text-ink-secondary text-center">
                      {c.nextServiceDate ? (
                        formatETDateOnly(c.nextServiceDate, {
                          month: "short",
                          day: "numeric",
                        })
                      ) : (
                        <span className="text-ink-tertiary">—</span>
                      )}
                    </div>{" "}
                    <div className="flex gap-1 justify-end">
                      {isAdmin && c.phone && (
                        <button data-ui-text-action
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void callCustomer(c);
                          }}
                          aria-label="Call via Waves"
                          title="Call via Waves — rings your phone first, press 1 to connect"
                          className="inline-flex items-center justify-center h-6 w-6 border-hairline border-zinc-300 rounded-xs text-ink-secondary bg-white hover:bg-zinc-50"
                        >
                          {" "}
                          <Phone size={12} strokeWidth={1.75} />{" "}
                        </button>
                      )}
                      {canMessageCustomer(c, isAdmin) && (
                        <button
                          type="button"
                          data-ui-text-action
                          onClick={(e) => {
                            e.stopPropagation();
                            openCustomerMessages(c);
                          }}
                          aria-label="SMS"
                          title={`SMS ${c.phone}`}
                          className="inline-flex items-center justify-center h-6 w-6 border-hairline border-zinc-300 rounded-xs text-ink-secondary bg-white hover:bg-zinc-50"
                        >
                          {" "}
                          <MessageSquare size={12} strokeWidth={1.75} />{" "}
                        </button>
                      )}
                      {isAdmin && (
                        <button data-ui-text-action
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            startEdit(c);
                          }}
                          className="h-6 px-2 ui-label border-hairline border-zinc-300 rounded-xs text-ink-secondary bg-white hover:bg-zinc-50"
                        >
                          Edit
                        </button>
                      )}
                      {isAdmin && (
                        <button data-ui-text-action
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleDeleteCustomer(
                              c.id,
                              `${c.firstName} ${c.lastName}`,
                            );
                          }}
                          aria-label="Delete customer"
                          className="inline-flex items-center justify-center h-6 w-6 border-hairline border-alert-fg/30 rounded-xs text-alert-fg bg-white hover:bg-alert-bg"
                        >
                          {" "}
                          <Trash2 size={12} strokeWidth={1.75} />{" "}
                        </button>
                      )}
                    </div>{" "}
                  </div>
                )}

                {editingId === c.id && customerEditor}
              </div>
            );
          })
        )}
        {/* Pagination */}
        {tableControlsEnabled ? (
          <TablePagination
            label="Customers"
            page={page}
            totalPages={totalPages}
            total={totalCustomers}
            pageSize={pageSize}
            disabled={loading}
            itemLabel={searchActive ? "exact matches" : "customers"}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
          />
        ) : totalPages > 1 && (
          <div className="flex items-center justify-center gap-3 mt-5 py-3">
            {" "}
            <Button
              variant="secondary"
              size="sm"
              disabled={page <= 1}
              onClick={() => {
                const p = Math.max(1, page - 1);
                setPage(p);
              }}
            >
              ← Previous
            </Button>{" "}
            <span className="u-nums text-ui-body text-ink-secondary">
              Page {page} of {totalPages} ({totalCustomers} total)
            </span>{" "}
            <Button
              variant="secondary"
              size="sm"
              disabled={page >= totalPages}
              onClick={() => {
                const p = Math.min(totalPages, page + 1);
                setPage(p);
              }}
            >
              Next →
            </Button>{" "}
          </div>
        )}
        </>}
      </>
    )
  );
}

function CustomerMapView({
  view,
  error,
  loadCustomers,
  customers,
  totalCustomers,
  loading,
  partialError,
  openCustomerProfile,
}) {
  return (
    view === "map" && (
      <div className="mt-4">
        {error ? (
          <Card>
            <CardBody className="p-12 text-center">
              <div className="text-14 text-alert-fg mb-2">
                {isRateLimitError(error)
                  ? "Too many requests"
                  : "Failed to load customers"}
              </div>
              <div className="text-ui-body text-ink-tertiary mb-4">
                {isRateLimitError(error)
                  ? "Wait a few seconds and try again."
                  : error?.message || String(error)}
              </div>
              <Button variant="primary" onClick={() => loadCustomers()}>
                Retry
              </Button>
            </CardBody>
          </Card>
        ) : (
          <>
            {partialError && (
              <div
                role="alert"
                className="mb-3 flex flex-wrap items-center gap-3 rounded-sm border-hairline border-zinc-300 bg-white p-3 text-ui-body text-alert-fg"
              >
                <span>
                  {isRateLimitError(partialError)
                    ? "Too many requests, so some customers did not load."
                    : `Some customers did not load: ${partialError?.message || String(partialError)}`}{" "}
                  Showing {customers.length} of {totalCustomers}.
                </span>
                <Button variant="primary" onClick={() => loadCustomers()}>
                  Retry
                </Button>
              </div>
            )}
            <LegacyCustomersPanel
              exportName="CustomerMap"
              props={{
                customers,
                total: totalCustomers,
                loading,
                onSelect: (c) => openCustomerProfile(c.id),
              }}
            />
          </>
        )}
      </div>
    )
  );
}

function CustomerPipelineView({
  view,
  pipelineLoading,
  pipelineError,
  loadPipeline,
  pipelineStageMobile,
  pipelineGroups,
  loadCustomers,
  isAdmin,
}) {
  return (
    view === "pipeline" && (
      <>
        {pipelineLoading && (
          <div className="p-6 text-center text-ui-body text-ink-secondary">
            Loading pipeline…
          </div>
        )}
        {pipelineError && !pipelineLoading && (
          <div className="p-6 text-center">
            {" "}
            <div className="text-14 text-alert-fg mb-3">
              Failed to load pipeline
            </div>{" "}
            <div className="text-ui-body text-ink-tertiary mb-4">
              {pipelineError.message || String(pipelineError)}
            </div>{" "}
            <Button variant="primary" onClick={() => loadPipeline()}>
              Retry
            </Button>{" "}
          </div>
        )}
        {/* Mobile: single selected stage, full-width */}
        {!pipelineError && (
          <div className="sm:hidden mt-4">
            {" "}
            <PipelineColumnV2
              stage={STAGE_MAP[pipelineStageMobile]}
              customers={pipelineGroups[pipelineStageMobile] || []}
              onDeleteCustomer={() => {
                loadPipeline();
                loadCustomers();
              }}
              canDelete={isAdmin}
              fullWidth
            />{" "}
          </div>
        )}
        {/* Desktop: horizontal scrolling board */}
        {!pipelineError && (
          <div
            className="hidden sm:flex gap-3 overflow-x-auto pb-3 mt-4"
            style={{ WebkitOverflowScrolling: "touch" }}
          >
            {KANBAN_STAGES.map((key) => {
              const stage = STAGE_MAP[key];
              return (
                <PipelineColumnV2
                  key={key}
                  stage={stage}
                  customers={pipelineGroups[key] || []}
                  onDeleteCustomer={() => {
                    loadPipeline();
                    loadCustomers();
                  }}
                  canDelete={isAdmin}
                />
              );
            })}
          </div>
        )}
      </>
    )
  );
}

function CustomerFiltersDialog({
  showFilters,
  setShowFilters,
  isAdmin,
  healthFilters,
  setHealthFilters,
  filterLastVisited,
  setFilterLastVisited,
  filterCards,
  setFilterCards,
  filterHomeNotes,
  setFilterHomeNotes,
  filterStage,
  setFilterStage,
  filterHasBalance,
  setFilterHasBalance,
  filterTier,
  setFilterTier,
  setSearchParams,
}) {
  return (
    <Dialog open={showFilters} onClose={() => setShowFilters(false)}>
      {" "}
      <DialogHeader onClose={() => setShowFilters(false)}>
        {" "}
        <DialogTitle>Filter customers</DialogTitle>{" "}
      </DialogHeader>{" "}
      <DialogBody>
        {isAdmin && (
          <CustomerHealthFilters
            value={healthFilters}
            onChange={setHealthFilters}
          />
        )}
        <div className="mb-4">
          {" "}
          <div className="text-14 font-medium text-ink-secondary mb-1.5">
            Last visited
          </div>{" "}
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              { v: "all", l: "Any" },
              { v: "30", l: "≤ 30 days" },
              { v: "90", l: "≤ 90 days" },
              { v: "180", l: "≤ 180 days" },
              { v: "never", l: "Never" },
            ].map((o) => (
              <FilterPill
                key={o.v}
                active={filterLastVisited === o.v}
                onClick={() => setFilterLastVisited(o.v)}
              >
                {o.l}
              </FilterPill>
            ))}
          </div>{" "}
        </div>{" "}
        {/* Cards on file, Status and Has Balance read fields the server withholds from a technician: they would count as active and change nothing. */}
        {isAdmin && (
          <>
        <div className="mb-4">
          {" "}
          <div className="text-14 font-medium text-ink-secondary mb-1.5">
            Cards on file
          </div>{" "}
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              { v: "all", l: "Any" },
              { v: "has", l: "Has card" },
              { v: "none", l: "No card" },
            ].map((o) => (
              <FilterPill
                key={o.v}
                active={filterCards === o.v}
                onClick={() => setFilterCards(o.v)}
              >
                {o.l}
              </FilterPill>
            ))}
          </div>{" "}
        </div>{" "}
        <div className="mb-4">
          {" "}
          <div className="text-14 font-medium text-ink-secondary mb-1.5">
            Status
          </div>{" "}
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              { v: "all", l: "All" },
              { v: "active_customer", l: "Active" },
              { v: "new_lead", l: "New Lead" },
              { v: "at_risk", l: "At Risk", alert: true },
            ].map((s) => (
              <FilterPill
                key={s.v}
                active={filterStage === s.v}
                alert={s.alert}
                onClick={() => setFilterStage(s.v)}
              >
                {s.l}
              </FilterPill>
            ))}
            <FilterPill
              active={filterHasBalance}
              alert
              onClick={() => setFilterHasBalance(!filterHasBalance)}
            >
              Has Balance
            </FilterPill>{" "}
          </div>{" "}
        </div>{" "}
        <div className="mb-4">
          {" "}
          <div className="text-14 font-medium text-ink-secondary mb-1.5">
            House notes
          </div>{" "}
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              { v: "all", l: "Any" },
              { v: "missing", l: "Missing note" },
              { v: "has", l: "Has note" },
            ].map((o) => (
              <FilterPill
                key={o.v}
                active={filterHomeNotes === o.v}
                onClick={() => setFilterHomeNotes(o.v)}
              >
                {o.l}
              </FilterPill>
            ))}
          </div>{" "}
        </div>{" "}
          </>
        )}
        <div>
          {" "}
          <div className="text-14 font-medium text-ink-secondary mb-1.5">
            Tier
          </div>{" "}
          <div className="flex items-center gap-1.5 flex-wrap">
            {[
              { v: "all", l: "All Tiers" },
              { v: "Platinum", l: "Platinum" },
              { v: "Gold", l: "Gold" },
              { v: "Silver", l: "Silver" },
              { v: "Bronze", l: "Bronze" },
              { v: "One-Time", l: "One-Time" },
              { v: "none", l: "No Plan" },
            ].map((t) => (
              <FilterPill
                key={t.v}
                active={filterTier === t.v}
                onClick={() => setFilterTier(t.v)}
              >
                {t.l}
              </FilterPill>
            ))}
          </div>{" "}
        </div>{" "}
      </DialogBody>{" "}
      <DialogFooter>
        {" "}
        <Button
          variant="secondary"
          onClick={() => {
            setHealthFilters({});
            setSearchParams(
              (current) => {
                const next = new URLSearchParams(current);
                next.delete("healthRisk");
                next.delete("homeNotes");
                return next;
              },
              { replace: true },
            );
            setFilterTier("all");
            setFilterStage("all");
            setFilterLastVisited("all");
            setFilterCards("all");
            setFilterHomeNotes("all");
            setFilterHasBalance(false);
          }}
        >
          Clear all
        </Button>{" "}
        <Button variant="primary" onClick={() => setShowFilters(false)}>
          Done
        </Button>{" "}
      </DialogFooter>{" "}
    </Dialog>
  );
}

// Page controllers stay above these presentations so filters, pagination, and
// editor drafts survive opening a workspace or switching the selected record.
function CustomersWorkspacePage({
  selectedId,
  feedbackEnabled,
  onSelect,
  onClose,
  onCustomerMutation,
  onDraftActiveChange,
  initialTab,
  tabKey,
  children,
  overlays,
}) {
  return (
    <UiSurface density="comfortable" className={selectedId ? "c360-workspace-page" : "c360-directory-page"}>
      {selectedId ? (
        <Customer360Workspace
          key={`${selectedId}:${tabKey}`}
          initialTab={initialTab}
          selectedId={selectedId}
          onSelect={onSelect}
          onClose={onClose}
          onCustomerMutation={onCustomerMutation}
          onDraftActiveChange={onDraftActiveChange}
          feedbackEnabled={feedbackEnabled}
        />
      ) : (
        children
      )}
      {overlays}
    </UiSurface>
  );
}

function CustomersOverlayPage({
  selectedId,
  feedbackEnabled,
  onSelect,
  onClose,
  onCustomerMutation,
  onDraftActiveChange,
  initialTab,
  tabKey,
  children,
  overlays,
}) {
  return (
    <UiSurface density="legacy">
      {children}
      {overlays}
      {selectedId && (
        <Suspense fallback={null}>
          <Customer360Profile
            key={`${selectedId}:${tabKey}`}
            initialTab={initialTab}
            customerId={selectedId}
            onSelectCustomer={onSelect}
            onClose={onClose}
            onCustomerMutation={onCustomerMutation}
            onDraftActiveChange={onDraftActiveChange}
            feedbackEnabled={feedbackEnabled}
          />
        </Suspense>
      )}
    </UiSurface>
  );
}

const CUSTOMER_PAGE_PRESENTATIONS = { true: CustomersWorkspacePage, false: CustomersOverlayPage };

// App.jsx gives /admin/customers and /admin/customers/new sibling <Route>
// elements that render the same AdminCustomersPage element, so React keeps
// this page (and its panels) mounted across a move between them; those two
// paths get the query-param analysis below instead of counting as an exit.
const CUSTOMER_ROUTE_PATHS = new Set(["/admin/customers", "/admin/customers/new"]);
const CUSTOMER_OVERVIEW_ROUTE = { initialTab: "overview", tabKey: "overview" };

// The query params that select which draft-bearing panel is mounted here:
// `view` (normalised exactly like the `view` this component derives, a few
// lines down — health/intelligence aliasing needs isAdmin), `customerId`,
// and the customer360 workspace/overlay mode. Every other param (healthRisk,
// tab, search/filter/sort/page, …) only changes what's rendered INSIDE an
// already-mounted panel, so it's deliberately excluded — e.g. the sidebar's
// "Customers" link from ?healthRisk=at_risk to the bare directory keeps the
// same queue panel mounted underneath, filters and all.
function customerRouteSignature(searchParams, isAdmin) {
  const rawView = searchParams.get("view");
  const view = new Map([
    ["health", "directory"],
    ["pipeline", isAdmin ? "pipeline" : "directory"],
    ["intelligence", isAdmin ? "intelligence" : "directory"],
    ["map", isAdmin ? "map" : "directory"],
  ]).get(rawView) || rawView || "directory";
  return {
    view,
    customerId: searchParams.get("customerId") || null,
    workspaceMode: searchParams.get("customer360") !== "overlay",
    // The profile is keyed on tabKey, which is location.key while
    // tab=comms: every navigation to, from, or within Comms remounts it.
    comms: searchParams.get("tab") === "comms",
  };
}

// Mirrors CustomerDirectoryView's own mount condition (the queue only
// renders under view === "directory", and only outside a workspace-mode
// profile — CustomersWorkspacePage swaps it for Customer360Workspace once a
// customerId is set) and CustomersWorkspacePage/CustomersOverlayPage's own
// (a profile is mounted whenever a customerId is set, in either mode).
function customerPanelsMounted(pathname, sig) {
  if (!CUSTOMER_ROUTE_PATHS.has(pathname)) return { queue: false, profile: false };
  return {
    queue: sig.view === "directory" && (!sig.workspaceMode || !sig.customerId),
    profile: Boolean(sig.customerId),
  };
}

// The single predicate every navigation guard below asks: would moving from
// `current` to `target` (each `{ pathname, params }`) unmount a panel that
// presently holds an open draft? `draftActive` is this page's own
// draftActiveRef.current snapshot ({ profile, queue }).
//
// Leaving the two customers routes always remounts this whole page, so no
// query comparison is needed, just "is anything open at all"; a move
// between those two routes keeps it mounted and is compared like any other
// same-page change. On the same pathname, a customer360 mode
// flip swaps CUSTOMER_PAGE_PRESENTATIONS to a different component type
// (CustomersWorkspacePage <-> CustomersOverlayPage), which unmounts both
// panels regardless of view/customerId. Otherwise: the queue is lost only
// when it stops being mounted (customerPanelsMounted above), and the
// profile is lost when it stops being mounted OR its customerId changes —
// Customer360Workspace/Customer360Profile are keyed by selectedId
// (~1665/1698), so switching to a DIFFERENT customer remounts it even
// though "a profile" stays open in the boolean sense.
function navigationDiscardsDraft(current, target, { draftActive, isAdmin }) {
  const hasAnyDraft = Boolean(draftActive.queue || draftActive.profile);
  const bothCustomerRoutes = CUSTOMER_ROUTE_PATHS.has(current.pathname) && CUSTOMER_ROUTE_PATHS.has(target.pathname);
  if (target.pathname !== current.pathname && !bothCustomerRoutes) return hasAnyDraft;
  const sigNow = customerRouteSignature(current.params, isAdmin);
  const sigNext = customerRouteSignature(target.params, isAdmin);
  if (sigNow.workspaceMode !== sigNext.workspaceMode) return hasAnyDraft;
  const mountedNow = customerPanelsMounted(current.pathname, sigNow);
  const mountedNext = customerPanelsMounted(target.pathname, sigNext);
  const queueDiscarded = draftActive.queue && mountedNow.queue && !mountedNext.queue;
  const profileDiscarded = draftActive.profile && mountedNow.profile
    && (!mountedNext.profile || sigNow.customerId !== sigNext.customerId || sigNow.comms || sigNext.comms);
  return queueDiscarded || profileDiscarded;
}

// Any pathname other than the two customers routes is "a different page" as
// far as navigationDiscardsDraft is concerned — a marker guaranteed never to
// match a real pathname (those always start with "/") stands in for one
// without needing to know or guess it (an external origin, a route this
// page has never heard of, …).
const ELSEWHERE_PATHNAME = "elsewhere";

function useDirectoryState(options, {
  outlet, savedList, tableState, query, settledQuery, view, loading, editingId, customers, onOpen,
  isMobile, loadCustomers, loadPipeline, page, setPage, tableControlsEnabled, loadAbortRef, loadSeqRef,
}) {
  const previousCustomerViewRef = useRef(view);

  // Start the first Directory read next tick. StrictMode can cancel the
  // throwaway mount, and search and filter edits still share one debounce.
  useEffect(() => {
    const previousView = previousCustomerViewRef.current;
    previousCustomerViewRef.current = view;
    if (view === "pipeline") {
      loadPipeline();
      return undefined;
    }
    // Legacy and overlay Directory reset to page one after a non-directory
    // view. Do the state transition first so the effect owns the one request.
    if (view === "directory" && previousView !== "directory"
      && !tableControlsEnabled && page !== 1) {
      setPage(1);
      return undefined;
    }
    const t = setTimeout(() => {
      // Restored Directory state owns its first requested page. Non-directory
      // views keep their existing single-batch page-one contract.
      loadCustomers(view === "directory" ? page : 1);
    }, view === "directory" && loadSeqRef.current === 0 ? 0 : isMobile && view === "directory" ? 100 : 300);
    return () => {
      clearTimeout(t);
      // Invalidate the old result as soon as the query changes, including
      // the interval before the replacement request starts.
      if (loadAbortRef.current) {
        loadSeqRef.current += 1;
        loadAbortRef.current.abort();
      }
    };
  }, [query]);

  const pending = isMobile && options.active && settledQuery !== query;
  const ready = !pending && options.ready;
  useTabReady("customers", options.active, ready);
  useAdminTableScroll({ ...options, ready });
  const place = savedList?.options.query === query ? savedList : null;
  usePhoneListPosition(outlet, "customers", place, options.active && ready, { query, tableState });
  return {
    initialLoad: !pending && view !== "pipeline" && loading,
    preview: pending && !editingId && <DirectoryPreview place={place} onOpen={onOpen}
      customers={sameDirectory(settledQuery, query) ? customers : []} search={tableState.search} />,
  };
}

export default function CustomersPageV2() {
  const isMobile = useIsMobile();
  const navigate = useNavigate();
  const location = useLocation();
  const isAdmin = useIsStaffAdmin();
  const [customers, setCustomers] = useState([]);
  const [pipelineData, setPipelineData] = useState(null);
  const [pipelineLoading, setPipelineLoading] = useState(false);
  const [pipelineError, setPipelineError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [settledQuery, setSettledQuery] = useState(null);
  const [error, setError] = useState(null);
  // Map only: a page after the first failed; the rows read so far stay shown.
  const [mapPartialError, setMapPartialError] = useState(null);
  const [searchParams, setSearchParams] = useSearchParams();
  const feedbackEnabled = searchParams.get("feedback") === "1";
  // Default is Directory on both mobile and desktop (list-first).
  // Explicit ?view=… URLs win — deep-links still work.
  const customerRoute = customerRouteSignature(searchParams, isAdmin);
  const { view, customerId: selected360Id, workspaceMode } = customerRoute;

  // Usage beacon for the view that actually RENDERS. `view` is taken from
  // the URL unvalidated, and an unknown value matches none of the render
  // conditionals — real views report their leaf; an unknown view reports
  // the authoritative TAB-LESS beacon ('') so the page view still counts
  // while the raw ?view=garbage beacon is superseded instead of flushing
  // a leaf nobody saw (Codex #2961 r17/r18).
  // searchParams is a dep so a query-only hop between two INVALID views
  // (?view=garbage → ?view=typo) re-asserts the tab-less beacon even
  // though the rendered leaf ('') did not change — without it, the raw
  // 'typo' beacon outlives the suppression marker and flushes
  // (Codex #2961 r21). location.pathname, not a hardcoded string: this
  // component also renders at /admin/customers/new (App.jsx), and
  // suppression requires the authoritative beacon to match the layout
  // beacon's page key AND path (Codex #2961 r22).
  useRenderedTabBeacon(
    location.pathname,
    CUSTOMER_VIEW_KEYS.has(view) ? view : "",
    [searchParams],
  );
  const isNewCustomerRoute = location.pathname === "/admin/customers/new";
  const [showAddModal, setShowAddModal] = useState(isNewCustomerRoute);
  const [quickAddPreset, setQuickAddPreset] = useState(() =>
    isNewCustomerRoute ? quickAddPresetFromSearchParams(searchParams) : null,
  );
  const [pipelineStageMobile, setPipelineStageMobile] = useState("new_lead");
  const [showFilters, setShowFilters] = useState(false);
  const [savedViewApplication, setSavedViewApplication] = useState(0);
  // Customers defaults to the workspace; ?customer360=overlay is the rollback.
  // Profile sheets on other surfaces keep their current presentation.
  const {
    tableControlsEnabled,
    compactDirectory,
    savedViewsEnabled,
    explicitHealthRisk,
    explicitHomeNotes,
  } = customerTableMode(searchParams, { ...customerRoute, isMobile, isAdmin });
  const directoryActive = view === "directory" && !selected360Id && !isNewCustomerRoute;
  const context = useOutletContext();
  const outlet = location.search ? null : context;
  const savedList = usePhoneListReturn(outlet, "customers", directoryActive);
  const customerProfileRoute = customerRoute.comms
    ? { initialTab: "comms", tabKey: location.key }
    : CUSTOMER_OVERVIEW_ROUTE;
  const savedViewController = useAdminTableViews({
    tableId: "customers",
    enabled: savedViewsEnabled,
    defaults: CUSTOMER_TABLE_VIEW_DEFAULTS,
    normalize: normalizeCustomerTableViewState,
    initialState: (loaded) => {
      let next = savedList?.options.tableState ?? loaded;
      if (explicitHealthRisk) {
        const changed = next.healthFilters.healthRisk !== explicitHealthRisk;
        next = {
          ...next,
          healthFilters: { ...next.healthFilters, healthRisk: explicitHealthRisk },
          page: changed ? 1 : next.page,
          scrollTop: changed ? 0 : next.scrollTop,
        };
      }
      if (isAdmin && explicitHomeNotes) {
        const changed = next.filterHomeNotes !== explicitHomeNotes;
        next = {
          ...next,
          filterHomeNotes: explicitHomeNotes,
          page: changed ? 1 : next.page,
          scrollTop: changed ? 0 : next.scrollTop,
        };
      }
      return next;
    },
  });
  const { state: tableState, setState: setTableState } = savedViewController;
  const {
    search,
    filterStage,
    filterTier,
    healthFilters,
    sortBy,
    sortDir,
    filterHasBalance,
    filterLastVisited,
    filterCards,
    filterHomeNotes,
    page,
    pageSize: selectedPageSize,
    visibleColumns,
  } = tableState;
  const setTableField = (field, value, { resetPage = true } = {}) => {
    setTableState((current) => ({
      ...current,
      [field]: typeof value === "function" ? value(current[field]) : value,
      ...(resetPage ? { page: 1, scrollTop: 0 } : {}),
    }));
  };
  const setSearch = (value) => setTableField("search", value);
  const setFilterStage = (value) => setTableField("filterStage", value);
  const setFilterTier = (value) => setTableField("filterTier", value);
  const setHealthFilters = (value) => setTableField("healthFilters", value);
  const setFilterHasBalance = (value) => setTableField("filterHasBalance", value);
  const setFilterLastVisited = (value) => setTableField("filterLastVisited", value);
  const setFilterCards = (value) => setTableField("filterCards", value);
  const setFilterHomeNotes = (value) => setTableField("filterHomeNotes", value);
  const setVisibleColumns = (value) => setTableField("visibleColumns", value, { resetPage: false });
  const setPage = (value) => setTableState((current) => ({
    ...current,
    page: typeof value === "function" ? value(current.page) : value,
    scrollTop: 0,
  }));
  const setSelectedPageSize = (value) => setTableField("pageSize", value);
  const PagePresentation = CUSTOMER_PAGE_PRESENTATIONS[workspaceMode];
  usePublishIntelligenceBarPageData({ customer_id: selected360Id });
  const pageSize = customerDirectoryPageSize(tableControlsEnabled, selectedPageSize);
  const [totalCustomers, setTotalCustomers] = useState(0);
  const [approximateCount, setApproximateCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [geocodeReviewRefreshToken, setGeocodeReviewRefreshToken] = useState(0);
  const refreshCustomersAndGeocodeReview = () => {
    loadCustomers();
    setGeocodeReviewRefreshToken((current) => current + 1);
  };
  const {
    editingId,
    startEdit,
    editor: customerEditor,
  } = useCustomerEditor(refreshCustomersAndGeocodeReview, STAGES, feedbackEnabled);
  const loadSeqRef = useRef(0);
  const loadAbortRef = useRef(null);

  const selectCustomer = (id, { replace = false } = {}) => {
    const nextId = id ? String(id) : null;
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("tab");
        if (nextId) next.set("customerId", nextId);
        else next.delete("customerId");
        return next;
      },
      { replace },
    );
  };

  const changeView = (nextView) => {
    // Switching away from "directory" unmounts the queue panel below
    // (CustomerDirectoryView only renders it there) exactly like a route
    // change would — same guardNavigateAway choke point, asked about the
    // params THIS change actually produces (navigationDiscardsDraft already
    // says no when nextView === view, so no separate check is needed for it).
    const nextParams = new URLSearchParams(searchParams);
    if (nextView === "directory") nextParams.delete("view");
    else nextParams.set("view", nextView);
    if (!guardNavigateAway({ pathname: location.pathname, params: nextParams })) return;
    setSearchParams(nextParams);
  };

  // A refetch must never unmount the search field, even after zero results.
  const hasLoadedRef = useRef(false);

  const openAddCustomer = (preset = null) => {
    setQuickAddPreset(preset);
    setShowAddModal(true);
  };

  // Quick-add success handler (desktop modal + mobile sheet). Both call
  // onCreated then onClose; on the /admin/customers/new deep-link route the
  // close handler must not clobber the just-created profile's URL, so the
  // created ID rides a ref for closeAddCustomer to preserve.
  const createdCustomerIdRef = useRef(null);
  // Transient notice after an admin-confirmed attach: names the account the
  // new profile landed on so the attach is never silent.
  const [attachNotice, setAttachNotice] = useState(null);
  const attachNoticeTimerRef = useRef(null);
  useEffect(() => () => clearTimeout(attachNoticeTimerRef.current), []);
  const handleQuickAddCreated = (customer) => {
    refreshCustomersAndGeocodeReview();
    if (view === "pipeline") loadPipeline();
    if (customer?.attachedToExistingAccount) {
      setAttachNotice(
        customer.existingCustomerName
          ? `Added as an additional property on ${customer.existingCustomerName}'s account`
          : "Added as an additional property on an existing customer's account",
      );
      clearTimeout(attachNoticeTimerRef.current);
      attachNoticeTimerRef.current = setTimeout(
        () => setAttachNotice(null),
        6000,
      );
    }
    if (customer?.id) {
      createdCustomerIdRef.current = String(customer.id);
      // Deep-link into the newly created profile. The queue panel underneath
      // the (now-closing) Add Customer modal can still hold an open draft —
      // route through the same guard as any other directory-level open.
      guardedOpenCustomerProfile(customer.id);
    }
  };

  const closeAddCustomer = () => {
    // Only the /new route actually changes the page's pathname below —
    // an ordinary modal dismiss touches no route param and needs no guard.
    if (isNewCustomerRoute
      && !guardNavigateAway({ pathname: "/admin/customers", params: new URLSearchParams() })) return;
    const createdId = createdCustomerIdRef.current;
    createdCustomerIdRef.current = null;
    setShowAddModal(false);
    setQuickAddPreset(null);
    if (isNewCustomerRoute) {
      // Leave the /new route, but keep the just-created customer's profile
      // open (mobile call-log quick-add lands on Customer 360, not the
      // bare directory). Cancelling without creating still goes to the
      // directory.
      navigate(
        customerDirectoryPath(createdId, searchParams),
        { replace: true },
      );
    }
  };

  const openCustomerProfile = (customerId) => {
    selectCustomer(customerId);
  };

  const closeCustomerProfile = () => {
    selectCustomer(null, { replace: true });
  };

  // "draft active" reported up from EITHER address-review panel this page
  // can have open: the embedded profile's own choke point
  // (Customer360ProfileV2's useCustomerProfileNavigation / Customer360Workspace,
  // customerId set) or the directory-level queue panel (CustomerDirectoryView,
  // no customerId — the two never render at once in workspace mode, and in
  // overlay mode a live draft in either is enough to warn). A ref, not
  // state, so the guards below read it synchronously with no re-render
  // dependency, same reasoning as that hook's own draftActiveRef. Neither
  // browser Back/Forward (changes ?customerId= without ever firing
  // beforeunload — same-document navigation) nor an in-app link push (the
  // sidebar/tab bar in AdminLayoutV2, or any other <a href> — also never
  // fires beforeunload) goes through that hook's own tab/close/switch
  // guards, so this page needs its own.
  // Tracked per panel: in overlay mode both can hold a draft at once, and
  // closing one must not clear the other's warning.
  const draftActiveRef = useRef({ profile: false, queue: false });
  const hasOpenDraft = () => draftActiveRef.current.profile || draftActiveRef.current.queue;
  const handleProfileDraftActiveChange = (active) => { draftActiveRef.current.profile = active; };
  const handleQueueDraftActiveChange = (active) => { draftActiveRef.current.queue = active; };
  // Sign-out (AdminLayoutV2's handleLogout) navigates from a plain button —
  // no popstate, no <a href> click — so it reaches none of this page's own
  // guards below. Register with the shared cross-page registry
  // (client/src/lib/navigation-guard.js) for the life of this page instead.
  useEffect(() => registerLeaveGuard(() => !hasOpenDraft() || confirmDiscardDraft()), []);
  // Single choke point for every OTHER control on this page that can
  // programmatically change pathname/customerId/view and unmount a
  // draft-bearing panel with no popstate and no <a> click of its own to
  // catch (guardHistory/guardLink below cover those) — changeView,
  // closeAddCustomer's /new → /customers navigate, and opening a profile
  // straight from the directory (table row, "Open profile" menu item, the
  // mobile/legacy list, a fresh quick-add). Same shape as this page's own
  // popstate/link guards and Customer360ProfileV2's guardNavigateAway.
  // Takes the target location the caller is about to move to and asks the
  // shared navigationDiscardsDraft predicate (module scope, above) whether
  // that specific move would lose an open draft — not a blanket
  // hasOpenDraft(), so switching between two params that mount the SAME
  // panel (e.g. a filter-only change, or a same-view re-select) never
  // prompts. NOT used for openCustomerProfile/selectCustomer generally —
  // the calls that reach it through an already-guarded control (the queue's
  // own row links, the profile's account-properties customer-switch links,
  // Customer360Workspace's "All customers") have already resolved their own
  // confirm before calling it, and this ref only clears once the panel that
  // owned the draft actually unmounts, not the instant the confirm dialog
  // closes — checking the predicate again here would double-prompt on the
  // same navigation.
  const guardNavigateAway = (target) => {
    const current = { pathname: location.pathname, params: searchParams };
    const discards = navigationDiscardsDraft(current, target, { draftActive: draftActiveRef.current, isAdmin });
    return !discards || confirmDiscardDraft();
  };
  // Opening a profile sets customerId — navigationDiscardsDraft's own
  // per-mode logic (customerPanelsMounted, module scope above) already knows
  // that replaces the directory (and its queue) only in workspace mode; the
  // overlay keeps the directory mounted, so there only an open profile
  // draft would be at stake, and there isn't one yet (no profile is mounted
  // before this call), so nothing prompts.
  const guardedOpenCustomerProfile = (customerId) => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete("tab");
    if (customerId) nextParams.set("customerId", String(customerId));
    else nextParams.delete("customerId");
    if (guardNavigateAway({ pathname: location.pathname, params: nextParams })) openCustomerProfile(customerId);
  };
  // BrowserRouter stamps an index on each history entry. Kept in sync on
  // every settled render so a declined Back/Forward can step back to the
  // draft's own entry instead of overwriting the one it popped to.
  // lastLocationRef is the companion for navigationDiscardsDraft: by the
  // time a popstate's capture-phase listener runs, window.location already
  // reflects the POPPED-TO url (the browser applied it before dispatching
  // the event), so "where we're navigating FROM" has to come from a ref
  // updated on the previous settled render, exactly like entryIndexRef.
  const entryIndexRef = useRef(window.history.state?.idx);
  const lastLocationRef = useRef({ pathname: location.pathname, search: location.search });
  useEffect(() => {
    entryIndexRef.current = window.history.state?.idx;
    lastLocationRef.current = { pathname: location.pathname, search: location.search };
  }, [location.key]);
  useEffect(() => {
    // Same index-restore pattern as EstimateToolViewV2's unsaved-draft guard:
    // a capture-phase listener runs before the router's own popstate
    // handler, so a declined pop is undone before the draft can unmount.
    let restoring = false;
    const guardHistory = (event) => {
      if (restoring) { restoring = false; event.stopImmediatePropagation(); return; }
      const entryIndex = entryIndexRef.current;
      const nextIndex = event.state?.idx;
      if (!Number.isInteger(entryIndex) || !Number.isInteger(nextIndex) || entryIndex === nextIndex) return;
      const current = {
        pathname: lastLocationRef.current.pathname,
        params: new URLSearchParams(lastLocationRef.current.search),
      };
      const target = { pathname: window.location.pathname, params: new URLSearchParams(window.location.search) };
      if (!navigationDiscardsDraft(current, target, { draftActive: draftActiveRef.current, isAdmin })) return;
      if (confirmDiscardDraft()) return;
      event.stopImmediatePropagation();
      restoring = true;
      window.history.go(entryIndex - nextIndex);
    };
    // Same-document navigation via a real <a href> (react-router's <Link>,
    // e.g. AdminLayoutV2's sidebar/tab bar) never fires 'popstate' at all —
    // it's a push, not a pop — so guardHistory alone misses it. Same
    // capture-phase anchor-click pattern as EstimateToolViewV2 (guardLink).
    const guardLink = (event) => {
      if (!hasOpenDraft()) return;
      const link = event.target.closest?.("a[href]");
      // shiftKey/altKey open a new window or trigger a download, same as
      // _blank/meta/ctrl — none of those unmount this page, so none discard
      // the draft (no shared modifier-click helper exists in the repo;
      // AdminLayoutV2/AdminWorkspaceNavigation each inline this same check).
      if (!link || link.target === "_blank" || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      // tel:/sms:/mailto: hand off to another app and a download link stays
      // on this page — only a real http(s) page change can unmount a draft.
      if (link.hasAttribute("download") || !/^https?:$/.test(link.protocol)) return;
      // A link to another origin is definitely "a different page" —
      // ELSEWHERE_PATHNAME forces navigationDiscardsDraft's pathname-changed
      // branch without needing to know that origin's actual route shape.
      // The router's own settled location, same source as guardHistory.
      const current = { pathname: lastLocationRef.current.pathname, params: new URLSearchParams(lastLocationRef.current.search) };
      const target = link.origin === window.location.origin
        ? { pathname: link.pathname, params: new URLSearchParams(link.search) }
        : { pathname: ELSEWHERE_PATHNAME, params: new URLSearchParams() };
      if (!navigationDiscardsDraft(current, target, { draftActive: draftActiveRef.current, isAdmin })) return;
      if (!confirmDiscardDraft()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("popstate", guardHistory, true);
    document.addEventListener("click", guardLink, true);
    return () => {
      window.removeEventListener("popstate", guardHistory, true);
      document.removeEventListener("click", guardLink, true);
    };
  }, [isAdmin]);

  function loadCustomers(requestedPage) {
    const pg = view === "directory" ? (requestedPage ?? page) : 1;
    const seq = loadSeqRef.current + 1;
    loadSeqRef.current = seq;
    if (loadAbortRef.current) loadAbortRef.current.abort();
    const ctrl = new AbortController();
    loadAbortRef.current = ctrl;
    setLoading(true);
    setError(null);
    setMapPartialError(null);
    const params = new URLSearchParams();
    if (search.trim()) params.set("search", search.trim());
    if (filterStage !== "all") params.set("stage", filterStage);
    if (filterTier !== "all") params.set("tier", filterTier);
    if (filterCards !== "all") params.set("cards", filterCards);
    if (filterHasBalance) params.set("hasBalance", "true");
    if (filterLastVisited !== "all")
      params.set("lastVisited", filterLastVisited);
    if (isAdmin && filterHomeNotes !== "all")
      params.set("homeNotes", filterHomeNotes);
    if (isAdmin) {
      for (const [key, value] of Object.entries(healthFilters)) {
        if (value !== "") params.set(key, value);
      }
    }
    params.set("sort", SERVER_SORT_KEYS[sortBy] || "name");
    params.set("order", sortDir);
    params.set("page", String(pg));
    // Legacy, Map and overlay mode keep the single-scroll limit=500 contract.
    // The workspace Directory uses the selected size (server max: 500).
    params.set("limit", String(pageSize));
    const isMapLoad = view === "map";
    // Ask for "Did you mean" rows: this page marks them (server gate decides).
    // The Map plots only rows that match, so it never asks for suggestions.
    if (!isMapLoad) params.set("suggest", "1");
    // One list request on this load's signal; the Map calls it once per page.
    const request = loadCustomerPages(
      isMapLoad,
      (params) =>
        adminFetch(`/admin/customers?${params.toString()}`, { signal: ctrl.signal }),
      params,
      () => seq === loadSeqRef.current,
    );
    request
      .then((data) => {
        if (seq !== loadSeqRef.current) return;
        const responseTotalPages = Math.max(1, Number(data?.totalPages) || 1);
        if (pg > responseTotalPages) {
          setPage(responseTotalPages);
          return;
        }
        setSettledQuery(customerQueryKey);
        hasLoadedRef.current = true;
        setCustomers(Array.isArray(data) ? data : data.customers || []);
        setMapPartialError(data.partialError || null);
        setTotalCustomers(data.total || 0);
        setApproximateCount(Number(data.approximateCount) || 0);
        setTotalPages(responseTotalPages);
        setLoading(false);
      })
      .catch((e) => {
        if (e.name === "AbortError" || seq !== loadSeqRef.current) return;
        // Never leave rows from the previous query visible under the new
        // search/filter state: operators could otherwise open the wrong account.
        setCustomers([]);
        setTotalCustomers(0);
        setApproximateCount(0);
        setTotalPages(1);
        setSettledQuery(customerQueryKey);
        setError(e);
        setLoading(false);
      });
  }

  function loadPipeline() {
    setPipelineLoading(true);
    setPipelineError(null);
    adminFetch("/admin/customers/pipeline/view")
      .then((data) => {
        setPipelineData(data);
        setPipelineLoading(false);
      })
      .catch((e) => {
        setPipelineError(e);
        setPipelineLoading(false);
      });
  }

  useEffect(
    () => () => {
      if (loadAbortRef.current) loadAbortRef.current.abort();
    },
    [],
  );

  // A recognized URL risk is an explicit deep-link instruction. It overlays
  // the remembered risk on entry (initialState above) and on later browser
  // history changes. Initial URL absence leaves the remembered setting alone.
  const explicitHealthRiskRef = useRef(explicitHealthRisk);
  useEffect(() => {
    const previous = explicitHealthRiskRef.current;
    explicitHealthRiskRef.current = explicitHealthRisk;
    // Initial absence leaves remembered state intact. Once a recognized URL
    // risk has been present, navigating to a bare URL explicitly clears it.
    if (explicitHealthRisk === previous) return;
    const nextRisk = explicitHealthRisk || "";
    if (tableState.healthFilters.healthRisk === nextRisk) return;
    setTableState((current) => ({
      ...current,
      healthFilters: { ...current.healthFilters, healthRisk: nextRisk },
      page: 1,
      scrollTop: 0,
    }));
  }, [explicitHealthRisk, setTableState, tableState.healthFilters.healthRisk]);

  const activeUrlHomeNotes = isAdmin ? explicitHomeNotes : null;
  const explicitHomeNotesRef = useRef(activeUrlHomeNotes);
  useEffect(() => {
    const previous = explicitHomeNotesRef.current;
    explicitHomeNotesRef.current = activeUrlHomeNotes;
    if (activeUrlHomeNotes === previous) return;
    const nextHomeNotes = activeUrlHomeNotes || "all";
    if (tableState.filterHomeNotes === nextHomeNotes) return;
    setTableState((current) => ({
      ...current,
      filterHomeNotes: nextHomeNotes,
      page: 1,
      scrollTop: 0,
    }));
  }, [activeUrlHomeNotes, setTableState, tableState.filterHomeNotes]);

  // The shared controller normalizes every write into fresh object/array
  // identities. Only request-bearing values belong in this stable key, so a
  // scroll or column write cannot refetch or reset pagination.
  const customerQueryKey = JSON.stringify([
    search,
    filterStage,
    filterTier,
    filterCards,
    filterHasBalance,
    filterLastVisited,
    filterHomeNotes,
    healthFilters.healthGrade,
    healthFilters.healthRisk,
    healthFilters.minHealthScore,
    healthFilters.maxHealthScore,
    healthFilters.minChurnProbability,
    healthFilters.retention,
    sortBy,
    sortDir,
    pageSize,
    page,
    tableControlsEnabled,
    view,
    savedViewController.storageKey,
    savedViewApplication,
  ]);

  const handleSort = (key, direction) => {
    setTableState((current) => ({
      ...current,
      sortBy: key,
      sortDir: direction ?? (current.sortBy === key && current.sortDir === "asc" ? "desc" : "asc"),
      page: 1,
      scrollTop: 0,
    }));
  };

  const directory = useDirectoryState({
    enabled: savedViewController.available,
    active: directoryActive,
    ready: !loading && !error,
    scope: savedViewController.storageKey,
    scrollTop: tableState.scrollTop,
    onScroll: (value) => setTableState((current) => ({ ...current, scrollTop: value })),
    resetKey: JSON.stringify([customerQueryKey, page]),
  }, {
    outlet, savedList, tableState, query: customerQueryKey, view, editingId, customers, onOpen: guardedOpenCustomerProfile,
    isMobile, settledQuery, loadCustomers, loadPipeline, page, setPage, tableControlsEnabled, loadAbortRef, loadSeqRef,
    loading: loading && !hasLoadedRef.current,
  });

  const counts = directoryCounts(totalCustomers, approximateCount, compactDirectory, directory.preview, error);

  const handleDeleteCustomer = async (customerId, customerName) => {
    if (!window.confirm(archiveConfirmMessage(customerName))) return;
    try {
      const r = await fetch(`${API_BASE}/admin/customers/${customerId}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
        },
      });
      if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        throw new Error(err.message || err.error || `HTTP ${r.status}`);
      }
      refreshCustomersAndGeocodeReview();
    } catch (e) {
      window.alert("Delete failed: " + e.message);
    }
  };

  // Search-name ordering is relevance-ranked before the server applies its
  // limit, so keep that order intact. Local sorting here used to turn an exact
  // match back into ordinary alphabetical order within each returned page.
  // Sound-alike rows ("Did you mean", flagged approximate by the server) keep
  // their relevance order and always stay after the exact rows.
  const { exact: exactCustomers, approximate: approximateCustomers } = splitApproximate(customers);
  const sortedExact = search.trim() && NAME_SORT_KEYS.has(sortBy)
    ? [...exactCustomers]
    : [...exactCustomers].sort((a, b) => {
        const aVal = customerSortValue(a, sortBy);
        const bVal = customerSortValue(b, sortBy);
        const direction = sortDir === "asc" ? 1 : -1;
        if (aVal < bVal) return -direction;
        if (aVal > bVal) return direction;
        return 0;
      });
  const sorted = [...sortedExact, ...approximateCustomers];

  // The server applies every filter (balance, cards, last visited) before it
  // counts and pages, so the sorted page is exactly what the count describes.
  const filteredSorted = sorted;

  // Pipeline groups (for rendering V1 PipelineColumn)
  const pipelineGroups = {};
  KANBAN_STAGES.forEach((k) => {
    pipelineGroups[k] = [];
  });
  if (view === "pipeline") {
    const pipelineCustomers = pipelineCustomersFrom(pipelineData);
    (pipelineData ? pipelineCustomers : customers).forEach((c) => {
      const key = c.pipelineStage || "new_lead";
      if (pipelineGroups[key]) pipelineGroups[key].push(c);
    });
  }

  if (directory.initialLoad) {
    return (
      <div className="p-16 text-center text-ui-body text-ink-secondary">
        Loading customers…
      </div>
    );
  }

  const activeFilterCount =
    [filterTier, filterLastVisited].filter((value) => value !== "all").length +
    (isAdmin
      ? [filterStage, filterCards, filterHomeNotes].filter((value) => value !== "all").length +
        Number(filterHasBalance) +
        Object.values(healthFilters).filter((value) => value !== "").length
      : 0);

  const resetTableFilters = () => {
    setTableState((current) => ({
      ...current,
      search: "",
      healthFilters: {},
      filterTier: "all",
      filterStage: "all",
      filterLastVisited: "all",
      filterCards: "all",
      filterHomeNotes: "all",
      filterHasBalance: false,
      page: 1,
      scrollTop: 0,
    }));
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("healthRisk");
        next.delete("homeNotes");
        return next;
      },
      { replace: true },
    );
  };

  const applySavedView = async (id) => {
    const applied = await savedViewController.applyView(id);
    if (!applied) return null;
    setSavedViewApplication((current) => current + 1);
    const nextRisk = applied.healthFilters.healthRisk || null;
    if (searchParams.get("healthRisk") !== nextRisk) {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (nextRisk) next.set("healthRisk", nextRisk);
          else next.delete("healthRisk");
          return next;
        },
        { replace: true },
      );
    }
    return applied;
  };

  return (
    <PagePresentation
      selectedId={selected360Id}
      feedbackEnabled={feedbackEnabled}
      // Raw, not guardedOpenCustomerProfile: Customer360ProfileV2's own
      // guardedSelectCustomer already confirms its local draft before this
      // ever fires (account-properties/address-neighbor customer switches),
      // and neither presentation unmounts the queue on a customerId change
      // in flight from there — workspace mode already dropped it opening
      // the FIRST profile, overlay mode never unmounts it on customerId at
      // all. A second check here would double-prompt that same click.
      onSelect={openCustomerProfile}
      onClose={closeCustomerProfile}
      onCustomerMutation={refreshCustomersAndGeocodeReview}
      onDraftActiveChange={handleProfileDraftActiveChange}
      initialTab={customerProfileRoute.initialTab}
      tabKey={customerProfileRoute.tabKey}
      overlays={
        <>
          {/* Filters dialog */}
          <CustomerFiltersDialog
            showFilters={showFilters}
            setShowFilters={setShowFilters}
            isAdmin={isAdmin}
            healthFilters={healthFilters}
            setHealthFilters={setHealthFilters}
            filterLastVisited={filterLastVisited}
            setFilterLastVisited={setFilterLastVisited}
            filterCards={filterCards}
            setFilterCards={setFilterCards}
            filterHomeNotes={filterHomeNotes}
            setFilterHomeNotes={setFilterHomeNotes}
            filterStage={filterStage}
            setFilterStage={setFilterStage}
            filterHasBalance={filterHasBalance}
            setFilterHasBalance={setFilterHasBalance}
            filterTier={filterTier}
            setFilterTier={setFilterTier}
            setSearchParams={setSearchParams}
          />

          {/* ======================= QUICK ADD (desktop modal / mobile sheet) ======================= */}
          {isMobile ? (
            <MobileNewCustomerSheet
              open={showAddModal}
              onClose={closeAddCustomer}
              initialValues={quickAddPreset}
              onCreated={handleQuickAddCreated}
            />
          ) : (
            <QuickAddModalV2
              open={showAddModal}
              onClose={closeAddCustomer}
              initialValues={quickAddPreset}
              title="Add customer"
              onCreated={handleQuickAddCreated}
            />
          )}
          {attachNotice && (
            <div
              role="status"
              className="fixed left-1/2 -translate-x-1/2 z-[130] rounded-sm bg-zinc-900 text-white text-ui-body px-4 py-2 shadow-lg" style={{ bottom: "var(--admin-float-bottom, 16px)" }}
            >
              {attachNotice}
            </div>
          )}
        </>
      }
    >
      {/* ======================= HEADER ======================= */}
      <CustomersCommandHeader
        compact={compactDirectory}
        view={view}
        onViewChange={changeView}
        onAddCustomer={() => openAddCustomer()}
        isAdmin={isAdmin}
      />
      <CustomerDirectoryToolbar
        view={view}
        compact={compactDirectory}
        onAdd={() => openAddCustomer()}
        count={counts.toolbar}
        isMobile={isMobile}
        enabled={tableControlsEnabled}
        search={search}
        onSearchChange={setSearch}
        activeFilterCount={activeFilterCount}
        onFilter={() => setShowFilters(true)}
        sortDir={sortDir}
        onSortDirChange={(direction) => handleSort("lastName", direction)}
        visibleColumns={visibleColumns}
        onVisibleColumnsChange={setVisibleColumns}
        savedViewController={savedViewController}
        onApplySavedView={applySavedView}
        onReset={resetTableFilters}
      />

      {/* Context-specific mobile stage picker */}
      <div className="sm:hidden">
        {view === "pipeline" && (
          <>
            {" "}
            <h2 className="text-ui-label font-medium text-ink-primary mb-1.5">
              Stage
            </h2>{" "}
            <div className="grid grid-cols-2 gap-1.5">
              {KANBAN_STAGES.map((key) => {
                const stage = STAGE_MAP[key];
                const count = (pipelineGroups[key] || []).length;
                const active = pipelineStageMobile === key;
                return (
                  <button data-ui-text-action
                    key={key}
                    type="button"
                    onClick={() => setPipelineStageMobile(key)}
                    className={cn(
                      "inline-flex items-center justify-between gap-2 ui-label px-3 h-11 rounded-sm border-hairline transition-colors u-focus-ring",
                      active
                        ? "bg-zinc-900 text-white border-zinc-900"
                        : "bg-white text-ink-secondary border-zinc-300",
                    )}
                  >
                    {" "}
                    <span className="truncate">{stage.label}</span>{" "}
                    <span
                      className={cn(
                        "u-nums text-ui-caption flex-shrink-0",
                        active ? "text-white/80" : "text-ink-tertiary",
                      )}
                    >
                      {count}
                    </span>{" "}
                  </button>
                );
              })}
            </div>{" "}
          </>
        )}
      </div>
      {/* ======================= DIRECTORY ======================= */}
      <CustomerDirectoryView
        compact={compactDirectory}
        count={counts.list}
        preview={directory.preview}
        view={view}
        totalCustomers={totalCustomers}
        workspaceMode={workspaceMode}
        isMobile={isMobile}
        sortBy={sortBy}
        sortDir={sortDir}
        handleSort={handleSort}
        error={error}
        loadCustomers={loadCustomers}
        filteredSorted={filteredSorted}
        openCustomerProfile={openCustomerProfile}
        onOpenCustomerProfile={guardedOpenCustomerProfile}
        startEdit={startEdit}
        handleDeleteCustomer={handleDeleteCustomer}
        geocodeReviewRefreshToken={geocodeReviewRefreshToken}
        onDraftActiveChange={handleQueueDraftActiveChange}
        isAdmin={isAdmin}
        editingId={editingId}
        customerEditor={customerEditor}
        totalPages={totalPages}
        page={page}
        setPage={setPage}
        pageSize={pageSize}
        setPageSize={setSelectedPageSize}
        tableControlsEnabled={tableControlsEnabled}
        visibleColumns={visibleColumns}
        loading={loading}
        searchActive={Boolean(search.trim())}
      />

      {/* ======================= MAP ======================= */}
      <CustomerMapView
        view={view}
        error={error}
        loadCustomers={loadCustomers}
        customers={customers}
        totalCustomers={totalCustomers}
        loading={loading}
        partialError={mapPartialError}
        openCustomerProfile={guardedOpenCustomerProfile}
      />

      {/* ======================= PIPELINE (V2 monochrome) ======================= */}
      <CustomerPipelineView
        view={view}
        pipelineLoading={pipelineLoading}
        pipelineError={pipelineError}
        loadPipeline={loadPipeline}
        pipelineStageMobile={pipelineStageMobile}
        pipelineGroups={pipelineGroups}
        loadCustomers={loadCustomers}
        isAdmin={isAdmin}
      />

      {/* ======================= AI ADVISOR ======================= */}
      {view === "intelligence" && (
        <div className="mt-4">
          {" "}
          <LegacyCustomersPanel exportName="CustomerIntelligenceTab" />{" "}
        </div>
      )}
    </PagePresentation>
  );
}
