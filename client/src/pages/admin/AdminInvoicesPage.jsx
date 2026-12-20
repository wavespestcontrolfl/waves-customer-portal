import {
  ActionFeedback,
  Badge,
  Button,
  Card,
  Checkbox,
  Dialog,
  DialogBody,
  DialogTitle,
  Field,
  Input,
  Select,
  TablePagination,
  TableToolbar,
  Textarea,
  UiSurface,
  buttonStyles,
  cn,
} from "../../components/ui";
import ChemicalReviewHoldBanner, {
  chemicalReviewTimelineEvent,
  isBatchSendSelectableInvoice,
  isInvoiceChemicalReviewHold,
} from "../../components/admin/ChemicalReviewHoldBanner";
// client/src/pages/admin/AdminInvoicesPage.jsx
//
// Admin Invoices page — list, search, create, edit, void, refund.
// Stats bar (draft / sent / viewed / paid / overdue), tap-to-pay launch
// for in-person collection, manual payment recording, follow-up
// sequence kickoff. Mobile + desktop.
//
// Endpoints:
//   GET   /admin/invoices?search=&status=&customerId=&from=&to=
//   GET   /admin/invoices/stats
//   POST  /admin/invoices/create
//   GET   /admin/invoices/:id
//   PUT   /admin/invoices/:id           (edit unpaid invoices — draft/
//                                         scheduled/sent/viewed/overdue)
//   POST  /admin/invoices/:id/send      (SMS + email pay link)
//   POST  /admin/invoices/:id/refund    (manual refund)
//   GET   /admin/customers/search       (autocomplete in create modal)
//   GET   /admin/service-records        (line-item picker)
//   POST  /api/stripe/terminal/start-payment-link  (Tap to Pay launch)
//
// Server orchestrators Codex should follow:
//   server/services/invoice.js              (create, list, update,
//                                             void, refund — pulls
//                                             discount-engine + tax-calc)
//   server/services/invoice-followups.js    (Day 3/5/7 SMS sequence,
//                                             stopOnPayment guard)
//   server/services/invoice-email.js        (template + send)
//   server/services/pdf/invoice-pdf.js      (PDF generation)
//   server/routes/admin-payments-reconcile.js  (Tap to Pay reconcile)
//   server/routes/admin-billing-health.js   (charge-now + manual refund)
//   server/services/discount-engine.js      (discount catalog + audit rows)
//   server/services/tax-calculator.js       (per-county sales tax)
//
// Audit focus:
// - Refund amount math: invoice.js → refund() pulls from
//   DiscountEngine. Confirm a refund REVERSES the credit-card
//   surcharge if the original payment was card (otherwise we eat the
//   surcharge). Verify it does NOT re-apply tax on a refund.
// - Void vs refund: void = unpaid invoice cancellation (no money
//   movement). Refund = paid invoice money-back. The UI wiring must
//   never swap them — voiding a paid invoice loses revenue silently;
//   refunding an unpaid one is a Stripe error.
// - Tap to Pay launch: deep-links into the WavesPay iOS app via
//   /api/stripe/terminal/start-payment-link. Confirm fallback when the
//   deep link doesn't resolve (Android, desktop, app not installed).
// - Send pay link single-flight: POST /:id/send fires SMS + email.
//   Double-click must not double-send (= duplicate SMS to customer
//   = TCPA risk + irritation).
// - Stats race: /stats counts and /list rows must agree at a moment
//   in time. If a paid status change happens between the two
//   requests, the stats bar can lie. Cache /stats with a short TTL
//   or compute client-side from /list.
// - Status filter composability: search + status + customerId +
//   date-range all hit the same endpoint. Pagination must reset on
//   filter change.
// - Follow-up sequence stopOnPayment: when an invoice gets marked
//   paid, the Day 3/5/7 SMS schedule must cancel. Verify the cron
//   checks payment status at FIRE time, not just at enqueue time —
//   a customer who pays manually shouldn't get a "you owe us" SMS
//   the next morning.
// - alert-fg discipline: spec reserves red for overdue / failed /
//   refund-error. Watch for decorative misuse.
import { useState, useEffect, useCallback, useRef } from "react";
import { cleanSearchInput } from "@search-query";
import {
  ServicePickerSubtitle,
  TermiteInspectionHint,
} from "../../components/schedule/ServiceSearchResults";
import InvoiceAddressDialog from "../../components/admin/InvoiceAddressDialog";
import CheckDepositsSection from "../../components/admin/CheckDepositsSection";
import MobileListFilters from "../../components/admin/MobileListFilters";
import { Link, useSearchParams } from "react-router-dom";
import { registerLeaveGuard } from "../../lib/navigation-guard";
import {
  Banknote,
  ExternalLink,
  FileText,
  ListChecks,
  Loader2,
  Paperclip,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { launchTapToPay } from "../../lib/tapToPay";
import { useFeatureFlag } from "../../hooks/useFeatureFlag";
import { computeCardTotal } from "../../lib/cardSurcharge";
import {
  invoiceDateOnly,
  formatInvoiceDate,
  isInvoiceDueDateOverdue,
} from "../../lib/invoiceDates";
import {
  addETDays,
  etDateString,
  formatETDate,
  formatETDateTime,
  formatETTime,
} from "../../lib/timezone";
import AdminCommandHeader from "../../components/admin/AdminCommandHeader";
import DictationButton from "../../components/tech/DictationButton";
import MobileCardOnFileSheet from "../../components/schedule/MobileCardOnFileSheet";
import { getAdminUser } from "../../lib/adminAuth";
import {
  useDiscountStackingState,
  ensureStackingFresh,
} from "../../hooks/useDiscountStacking";
import {
  stackDocumentDiscounts,
  stackablePresets,
} from "../../lib/discountStack";
import { sendWithNoticedAmountConfirm } from "../../lib/noticedRenewalAmount";
import useDictationPending from "../../hooks/dictationPending";
const API_BASE = import.meta.env.VITE_API_URL || "/api";
const DEFAULT_INVOICE_PAGE_SIZE = 100;
const INVOICE_PAGE_SIZE_OPTIONS = [25, 50, 100];
const INVOICE_STATUS_FILTERS = [
  { key: "all", label: "All" },
  { key: "overdue", label: "Overdue" },
  { key: "unpaid", label: "Unpaid" },
  { key: "paid", label: "Paid" },
  { key: "prepaid", label: "Prepaid" },
  { key: "needs_receipt", label: "Needs receipt" },
  { key: "draft", label: "Draft" },
  { key: "archived", label: "Archived" },
];
const INVOICE_DATE_FILTERS = [
  { key: "all", label: "All" },
  { key: "today", label: "Today" },
  { key: "7d", label: "Last 7 days" },
  { key: "30d", label: "Last 30 days" },
  { key: "month", label: "This month" },
];
const INVOICE_SORT_OPTIONS = [
  { key: "newest", label: "Newest" },
  { key: "oldest", label: "Oldest" },
  { key: "amount_high", label: "Amount ↓" },
  { key: "amount_low", label: "Amount ↑" },
];
// V2 token pass: teal/blue/purple fold to zinc-900. Semantic green/amber/red preserved.
// STATUS_COLORS folds cleanly — sent/viewed were both #0A7EC2 in V1, stay identical post-fold.

async function adminFetch(path, options = {}) {
  const r = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  });
  if (!r.ok) {
    let message = `HTTP ${r.status}`;
    let code = null;
    let body = null;
    let serverError = null;
    try {
      const data = await r.clone().json();
      message = data.error || data.message || message;
      code = data.code || null;
      body = data;
      if (typeof data.error === "string" && data.error) serverError = data.error;
    } catch {
      const text = await r.text().catch(() => "");
      if (text) message = text;
    }
    const err = new Error(message);
    err.status = r.status;
    if (code) err.code = code;
    // Structured refusals (the noticed renewal amount 409) ride along.
    if (body && typeof body === "object") err.body = body;
    if (serverError) err.serverError = serverError;
    throw err;
  }
  return r.json();
}
async function adminUpload(path, formData) {
  const r = await fetch(`${API_BASE}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
    },
    body: formData,
  });
  if (!r.ok) {
    let message = `HTTP ${r.status}`;
    try {
      const data = await r.clone().json();
      message = data.error || data.message || message;
    } catch {
      const text = await r.text().catch(() => "");
      if (text) message = text;
    }
    const err = new Error(message);
    err.status = r.status;
    throw err;
  }
  return r.json();
}
// Mirrors the server's payer rules so the row only offers what the server
// accepts: payer invoices refuse card, credit, plan and Tap to Pay; an
// invoice on a payer statement refuses manual payment (it is paid on the
// statement); a "withdrawn to payer" invoice refuses every collection path.
const INITIAL_SEND_STATUSES = new Set(["draft", "scheduled"]);
const RESEND_STATUSES = new Set(["sent", "viewed", "overdue"]);
// The server's alreadyDeliveredForFirstSend (services/invoice.js): nothing has gone out on any channel yet.
// An unvoided draft keeps its delivery stamps, so the status alone does not say it.
const isFirstDeliveryRow = (row) =>
  INITIAL_SEND_STATUSES.has(row.status) &&
  !row.sent_at &&
  !row.sms_sent_at &&
  !row.email_sent_at;

function isPayerBilledInvoice(row) {
  return Boolean(row.payer_id) || /^payer_billed:/.test(String(row.scheduled_send_error || ""));
}

function invoicePayerActions(inv, canCollect, isAdminUser, cardOnFile) {
  const row = inv || {};
  const withdrawnToPayer = /^payer_billed:/.test(String(row.scheduled_send_error || ""));
  const chemicalReviewHold = isInvoiceChemicalReviewHold(row);
  const payerBilled = isPayerBilledInvoice(row);
  const collectAllowed = Boolean(canCollect) && !chemicalReviewHold;
  const directCollect = collectAllowed && !payerBilled;
  const sendAllowed = !chemicalReviewHold;
  return {
    payerBilled,
    chemicalReviewHold,
    sendAllowed,
    canSendInitial: sendAllowed && INITIAL_SEND_STATUSES.has(row.status),
    canResend: sendAllowed && RESEND_STATUSES.has(row.status),
    copyPayLink: collectAllowed,
    chargeCard: directCollect,
    chargeSavedCard: Boolean(isAdminUser && cardOnFile && directCollect),
    tapToPay: directCollect,
    applyCredit: directCollect,
    paymentPlan: directCollect,
    addPayment: collectAllowed && !row.payer_statement_id && !withdrawnToPayer,
    statementLink: collectAllowed && Boolean(row.payer_statement_id && row.payer_id),
  };
}

function annualPrepayInvoiceLabel(inv = {}) {
  const status = String(inv.annual_prepay_status || "").toLowerCase();
  if (!status) return null;
  if (status === "payment_pending") return "Annual prepay pending";
  if (status === "active") return "Annual prepay active";
  if (status === "renewal_pending") return "Annual prepay renewal";
  if (status === "cancelled" || status === "canceled")
    return "Annual prepay cancelled";
  if (status === "refunded") return "Annual prepay refunded";
  return `Annual prepay ${status.replace(/_/g, " ")}`;
}
// Icon and accessible name retain their space while the caller is pending.
function AiWriteButton({ loading, disabled, onClick, title }) {
  return (
    <Button
      type="button"
      onClick={onClick}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      title={title}
      aria-label={title}
      variant={"secondary"}
      onClickCapture={(event) =>
        event.currentTarget.focus({
          preventScroll: true,
        })
      }
      className="ui-icon-action"
    >
      {loading ? (
        <Loader2
          size={20}
          strokeWidth={2.2}
          className="animate-spin motion-reduce:animate-none"
          aria-hidden
        />
      ) : (
        <Sparkles size={20} strokeWidth={2.2} aria-hidden />
      )}
    </Button>
  );
}

// Merge a dictated transcript chunk onto the current field value, inserting a
// space at the seam and clamping to maxLen when the field is length-capped.
function appendDictation(prev, chunk, maxLen) {
  const base = prev || "";
  const sep = base && !/\s$/.test(base) ? " " : "";
  const next = base + sep + chunk;
  return typeof maxLen === "number" ? next.slice(0, maxLen) : next;
}

// Shared palette for in-box DictationButton instances on this page.

const ATTACHMENT_MAX_COUNT = 10;
const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
const ATTACHMENT_MAX_MB = ATTACHMENT_MAX_BYTES / 1024 / 1024;
const ATTACHMENT_ACCEPT = ".jpg,.jpeg,.png,.gif,.tif,.tiff,.bmp,.pdf";
const ATTACHMENT_ALLOWED_TYPE_LABEL = "JPG, PNG, GIF, TIFF, BMP, and PDF";
export const ATTACHMENT_HELP_TEXT = `Attach up to ${ATTACHMENT_MAX_COUNT} files totaling ${ATTACHMENT_MAX_MB} MB. Supported file types: ${ATTACHMENT_ALLOWED_TYPE_LABEL}.`;
export const ATTACHMENT_VISIBILITY_TEXT =
  "Customers can view these files from the invoice/payment link. They are not sent as separate email attachments.";
const ATTACHMENT_ALLOWED_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/tiff",
  "image/bmp",
  "image/x-ms-bmp",
  "application/pdf",
]);
const ATTACHMENT_ALLOWED_EXTENSIONS = new Set([
  "jpg",
  "jpeg",
  "png",
  "gif",
  "tif",
  "tiff",
  "bmp",
  "pdf",
]);
function fileExtension(name = "") {
  const match = String(name)
    .toLowerCase()
    .match(/\.([a-z0-9]+)$/);
  return match ? match[1] : "";
}
export function isAllowedAttachmentFile(file) {
  return (
    ATTACHMENT_ALLOWED_TYPES.has(String(file.type || "").toLowerCase()) ||
    ATTACHMENT_ALLOWED_EXTENSIONS.has(fileExtension(file.name))
  );
}
function formatFileSize(bytes = 0) {
  const value = Number(bytes) || 0;
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
  if (value >= 1024) return `${Math.round(value / 1024)} KB`;
  return `${value} B`;
}
export function attachmentTotalBytes(files = []) {
  return files.reduce(
    (sum, file) =>
      sum +
      Number(file.size || file.file_size_bytes || file.fileSizeBytes || 0),
    0,
  );
}
export function canAddInvoiceAttachments(files = []) {
  return (
    files.length < ATTACHMENT_MAX_COUNT &&
    attachmentTotalBytes(files) < ATTACHMENT_MAX_BYTES
  );
}
export function invoiceAttachmentLimitLabel(files = []) {
  return `${files.length}/${ATTACHMENT_MAX_COUNT} files · ${formatFileSize(attachmentTotalBytes(files))}/${ATTACHMENT_MAX_MB} MB`;
}
export function validateAttachmentFiles(existingFiles, incomingFiles) {
  const next = [...existingFiles, ...incomingFiles];
  if (next.length > ATTACHMENT_MAX_COUNT) {
    return `Attach up to ${ATTACHMENT_MAX_COUNT} files`;
  }
  if (attachmentTotalBytes(next) > ATTACHMENT_MAX_BYTES) {
    return "Attachments can total up to 25 MB";
  }
  const unsupported = incomingFiles.find(
    (file) => !isAllowedAttachmentFile(file),
  );
  if (unsupported) {
    return `Supported file types: ${ATTACHMENT_ALLOWED_TYPE_LABEL}`;
  }
  return null;
}
async function uploadInvoiceAttachments(invoiceId, files) {
  if (!files.length) return [];
  const fd = new FormData();
  files.forEach((file) => fd.append("attachments", file));
  const result = await adminUpload(
    `/admin/invoices/${invoiceId}/attachments`,
    fd,
  );
  return result.attachments || [];
}
// Date presets are Eastern-calendar ranges: [from, to] are inclusive
// YYYY-MM-DD strings (the server compares `from <= date <= to`), and `to` is
// today in ET so an invoice dated in the future never lands in a past period.
function datePeriodRange(period, now = new Date()) {
  if (!["today", "7d", "30d", "month"].includes(period)) return null;
  const to = etDateString(now);
  if (period === "today") return { from: to, to };
  if (period === "month") return { from: `${to.slice(0, 8)}01`, to };
  return { from: etDateString(addETDays(now, period === "7d" ? -7 : -30)), to };
}
function dateOnlyAtNoon(dateOnly) {
  return new Date(`${dateOnly}T12:00:00Z`);
}
function parseInvoiceCreatedAt(value) {
  if (!value) return null;
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return dateOnlyAtNoon(value);
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}
export function invoiceListRowDate(inv = {}) {
  const serviceDate = invoiceDateOnly(inv.service_date);
  if (serviceDate) return dateOnlyAtNoon(serviceDate);
  return parseInvoiceCreatedAt(inv.created_at);
}

// Ledger-backed estimate-deposit credit rides as a negative deposit_credit
// line item (the server rejects hand-supplied ones, so category is reliable).
// Returned as a positive dollar total for the row chip — the only list-view
// trace of deposit money, since deposits are never payments/invoices rows.
export function invoiceDepositCreditTotal(lineItems) {
  if (!Array.isArray(lineItems)) return 0;
  return lineItems
    .filter((li) => li && li.category === "deposit_credit")
    .reduce((sum, li) => sum + Math.abs(Number(li.amount) || 0), 0);
}

// GATE_DISCOUNT_STACKING (slice 5 of #4405): the CreateInvoice form's own
// discount-total math, extracted as pure functions so a parity test can
// drive them directly with the SAME fixture matrix
// invoice-create-discount-stacking-parity.test.js (server) uses — proving
// the form's preview equals what InvoiceService.create actually saves.
// Mirrors server/services/invoice.js's per-line stacking; this form has no
// document-level discount picker, so there is no document term to add.
export function invoiceLineAmount(item) {
  return (
    Math.round(
      (Number(item?.quantity) || 1) * (Number(item?.unit_price) || 0) * 100,
    ) / 100
  );
}

// GATE_DISCOUNT_STACKING (Codex pre-push audit P1, round 1 on PR #4655):
// which stored sources this form trusts as FROZEN — mirrors invoice.js's
// EDIT_TRUSTED_DISCOUNT_SOURCES (calculateUpdateFinancials), since this
// form's edit mode is the one place a client-loaded line item can carry
// one of these stamps. A trusted item's dollars are never recomputed from
// the live catalog, on this form or the server.
const TRUSTED_STORED_DISCOUNT_SOURCES = new Set(["scheduled_service", "validated_checkout"]);

// GATE_DISCOUNT_STACKING (Codex pre-push audit P1, round 1 on PR #4655):
// the ONE rule for whether a submit-time ensureStackingFresh() probe still
// backs the preview a money POST is about to submit. `fresh.known` false
// (the hook's own fail-closed shape on an unreachable probe) always
// refuses — a preview computed under the fail-closed assumption can never
// be trusted to match an UNCONFIRMED live answer, even one that happens to
// read enabled:false. Exported so this exact contract is tested directly,
// without rendering the form.
export function stackingProbeMatchesPreview(fresh, stackingEnabledAtPreview) {
  return !!fresh?.known && fresh.enabled === stackingEnabledAtPreview;
}

// GATE_DISCOUNT_STACKING (coordinator ruling after Codex round 2 on PR
// #4655): the freshness probe above is a real network dependency — a
// discount-FREE invoice save must never depend on it. This is the ONE
// place that decides whether a submit needs the probe at all: any
// discount line item present (a per-line pick OR a document-wide/
// unparented credit — both are `_kind: "discount"` items, so one check
// covers both), OR the preview already reads the gate as confirmed ON
// (a discount-free save under a known-on gate still checks, cheaply,
// rather than assume a state that could flip the moment the operator
// adds a pick mid-save). A discount-free save under gate off/unknown
// skips the probe entirely — its total can never differ by gate state
// with zero discounts on it, so there is nothing for the probe to
// protect and no reason to couple it to an unrelated endpoint's uptime.
export function invoiceSubmitNeedsStackingCheck(lineItems, stackingEnabledAtPreview) {
  if (stackingEnabledAtPreview) return true;
  return (Array.isArray(lineItems) ? lineItems : []).some((i) => i?._kind === "discount");
}

// Mirrors invoice.js's isStoredDiscountLineItem: a trusted source PLUS a
// real discount_dollars figure — never inferred from the source alone.
// persistedClientIds (Codex pre-push audit P1, round 4 on PR #4655):
// mirrors invoice.js's isFrozenByPosition — an ORDINARY discount row this
// form itself created (no trusted stored_discount_source at all) is also
// frozen once it's SAVED: the server freezes every discount whose
// client_id already existed on the original invoice, regardless of
// source, so re-previewing a $100 line carrying a saved $10 percentage
// discount after changing it to $200 must still show $10 off, matching
// what Save will actually bill ($190), not a live-recomputed $20.
// Optional (undefined ⇒ only the source check applies) so every existing
// caller that doesn't pass it keeps its exact prior behavior.
export function isStoredInvoiceDiscountItem(item, persistedClientIds) {
  if (
    TRUSTED_STORED_DISCOUNT_SOURCES.has(item?.stored_discount_source) &&
    item?.discount_dollars != null &&
    Number.isFinite(Number(item.discount_dollars))
  ) {
    return true;
  }
  return !!(persistedClientIds && item?.client_id && persistedClientIds.has(item.client_id));
}

// The (type, amount, cap) term one discount LINE ITEM contributes to its
// stack — client mirror of invoice.js's lineItemDiscountTerm /
// resolveStoredDiscountLineItem. A TRUSTED STORED stamp (scheduled_service
// / validated_checkout) is checked FIRST and always contributes its own
// FROZEN dollars as a fixed_amount term — never recomputed from the live
// catalog row, even when that row is still active and even when the
// line's own gross has since changed (Codex pre-push audit P1: editing a
// $100 line carrying a frozen $10 10%-stamp to $200 must still preview
// $10 off, never a live-recomputed $20 — the server always saves the
// frozen $10). A FRESH (non-stored) pick still resolves against the
// current catalog row, falling back to its own already-resolved dollars
// when that row can't be found (deactivated since it was added), so a
// stale pick never breaks the preview.
export function invoiceDiscountItemTerm(item, discountRowById, persistedClientIds) {
  if (isStoredInvoiceDiscountItem(item, persistedClientIds)) {
    // Codex pre-push audit P1 (round 4 on PR #4655): a PERSISTED plain
    // discount row (frozen by client_id, not by a trusted
    // stored_discount_source) carries no discount_dollars at all — its
    // frozen face value is its own line amount, same fallback
    // storedDiscountDollars uses server-side.
    const dollars = item?.discount_dollars != null && Number.isFinite(Number(item.discount_dollars))
      ? Number(item.discount_dollars)
      : Math.abs(invoiceLineAmount(item));
    return {
      discountType: "fixed_amount",
      amount: Math.max(0, Math.abs(dollars)),
      // REPLAY STABILITY (coordinator scope extension, round 3): mirrors
      // server/services/invoice.js's frozenSortKeyFields exactly — a
      // STORED item this invoice already carries (loaded from a saved
      // invoice's line_items) may have stack_sort_kind/_value/_cap
      // persisted on it from the resolve that first saved it. Without
      // this, the EDIT-mode preview of an existing document-wide
      // percentage term would still use the pre-fix unstable canonical-
      // order position even though the server now saves it correctly —
      // a preview/save mismatch of exactly the class this whole slice
      // exists to close. Undefined (every item saved before this fix
      // existed) falls straight through to discount-stack.js's own
      // fallback — unchanged from before these fields existed.
      ...(item?.stack_sort_kind != null
        ? { sortKind: item.stack_sort_kind, sortValue: item.stack_sort_value, sortCap: item.stack_sort_cap }
        : {}),
    };
  }
  const row = item?.discount_id
    ? discountRowById.get(String(item.discount_id))
    : null;
  if (!row) {
    return { discountType: "fixed_amount", amount: Math.abs(invoiceLineAmount(item)) };
  }
  if (item.custom_discount_percentage != null) {
    return {
      discountType: "percentage",
      amount: Number(item.custom_discount_percentage) || 0,
      maxDiscountDollars: row.max_discount_dollars,
    };
  }
  if (item.custom_discount_amount != null) {
    return { discountType: "fixed_amount", amount: Number(item.custom_discount_amount) || 0 };
  }
  return {
    discountType: row.discount_type,
    amount: Number(row.amount) || 0,
    maxDiscountDollars: row.max_discount_dollars,
  };
}

// GATE_DISCOUNT_STACKING (Codex pre-push audit P1, round 2 on PR #4655):
// a document-wide credit's OWN scope — set only on a stored stamp via
// document_scope_service_key / document_scope_service_category — must
// narrow which lines its term reaches, mirroring
// server/services/invoice.js's scopeEligibleLines exactly: no service-key
// snapshot anywhere on this invoice's lines ⇒ unscoped (a pre-lane /
// hand-built invoice never scopes anything); a snapshot present but this
// stamp names a key/category no line satisfies ⇒ an empty eligibleLines
// (orphaned — stackDocumentDiscounts' own empty-pool handling resolves it
// to $0, never the frozen face value); otherwise the term reaches only
// the matching line(s), and EVERY configured filter must match (AND), not
// just one. Dropping this scope let a stamp narrowed to a $10 line preview
// its full $30 across every line on the invoice instead of the $10 the
// server's own scope resolution would actually save.
function invoiceServiceScopeEligibleLines(serviceLineItems, scopeKey, scopeCategory) {
  if (!scopeKey && !scopeCategory) return null;
  const invoiceCarriesScope = serviceLineItems.some(
    (line) => line?.service_key != null && String(line.service_key) !== "",
  );
  if (!invoiceCarriesScope) return null;
  return serviceLineItems
    .map((line, i) => (
      (!scopeKey || String(line.service_key || "") === String(scopeKey))
      && (!scopeCategory || String(line.service_category || "") === String(scopeCategory))
        ? i
        : -1
    ))
    .filter((i) => i >= 0);
}

// GitHub review round 1 P0, second finding (PR #4659, round 2) — client
// mirror of server/services/invoice.js's freshPickEligibleLines. Unlike
// invoiceServiceScopeEligibleLines above (which falls back to UNSCOPED
// when this invoice carries no service_key data anywhere, preserving a
// pre-lane invoice's own historical "never scopes" contract), a FRESH
// catalog pick the operator just chose must never silently preview as
// unscoped just because this invoice's lines carry no service_key
// snapshot — that would disagree with the server's own fail-closed save
// (a preview/save mismatch). Fails closed: no service_key data to
// verify against means no line can be confirmed eligible, so this
// always returns the (possibly empty) matched-line array, never null.
function freshPickEligibleLines(serviceLineItems, scopeKey, scopeCategory) {
  return serviceLineItems
    .map((line, i) => (
      (!scopeKey || String(line?.service_key || "") === String(scopeKey))
      && (!scopeCategory || String(line?.service_category || "") === String(scopeCategory))
        ? i
        : -1
    ))
    .filter((i) => i >= 0);
}

// Coordinator design call (round 3 on PR #4659, GitHub review P0 on
// invoice.js:807) — client mirror of server/services/invoice.js's
// strictScopeEligibleLines, and the ONE place both invoiceDocumentTerms
// (pricing) and discountRowScopeLabel (caption) resolve a document-wide
// item's eligibleLines, so preview text and the actual computed discount
// can never disagree. Splits the same way the server does:
//   - a FRESH (unsaved) pick resolves from its OWN catalog row's
//     service_key_filter/_category_filter via freshPickEligibleLines
//     (fail-closed) — it has no document_scope_* of its own yet.
//   - a STORED item marked item.document_scope_strict === true (a
//     PERSISTED fresh pick, replayed — the SAME dedicated provenance
//     flag server/services/invoice.js's documentEntryTerms stamps ONLY
//     when it actually, strictly resolved a scope, NEVER
//     item.stacking_regime — see the server's own correction comment)
//     resolves its PERSISTED document_scope_* strictly, same as a fresh
//     pick — both being null/absent means unscoped BY CHOICE.
//   - an UNMARKED stored item (every genuine scheduled_service/
//     validated_checkout stamp, and any legacy pre-gate history) keeps
//     the legacy invoiceServiceScopeEligibleLines "no service_key
//     anywhere on this invoice ⇒ unscoped" fallback, unchanged.
function resolveDocumentEligibleLines(item, serviceLineItems, discountRowById, persistedClientIds) {
  const lines = serviceLineItems || [];
  if (isStoredInvoiceDiscountItem(item, persistedClientIds)) {
    if (item?.document_scope_strict === true) {
      const scopeKey = item?.document_scope_service_key;
      const scopeCategory = item?.document_scope_service_category;
      return scopeKey || scopeCategory ? freshPickEligibleLines(lines, scopeKey, scopeCategory) : null;
    }
    return invoiceServiceScopeEligibleLines(lines, item?.document_scope_service_key, item?.document_scope_service_category);
  }
  const row = item?.discount_id ? discountRowById?.get(String(item.discount_id)) : null;
  if (!row || (!row.service_key_filter && !row.service_category_filter)) return null;
  return freshPickEligibleLines(lines, row.service_key_filter, row.service_category_filter);
}

// A document-wide/scoped discount item's own "Applies to" fragment — a
// per-line pick's row already sits nested under its own line, so this is
// only ever called for one with discount_for: null (see discountRowCaption
// below). Split out of that function so each stays under the file's
// complexity ceiling and reads as one job apiece.
function discountRowScopeLabel(item, serviceLineItems, discountRowById, persistedClientIds) {
  const eligibleLines = resolveDocumentEligibleLines(item, serviceLineItems, discountRowById, persistedClientIds);
  if (eligibleLines == null) return "Applies to: entire invoice";
  if (eligibleLines.length === 0) return "Applies to: no matching line (resolves to $0)";
  const names = eligibleLines
    .map((i) => (serviceLineItems || [])[i]?.description)
    .filter(Boolean);
  return names.length ? `Applies to: ${names.join(", ")}` : "Applies to: entire invoice";
}

// A discount item's own origin fragment: a trusted stored stamp names its
// source; an ordinary row grandfathered frozen by persistedClientIds reads
// generically; a fresh (unsaved) pick has no origin to report.
function discountRowOriginLabel(item, persistedClientIds) {
  if (item?.stored_discount_source === "scheduled_service") return "Frozen — from visit";
  if (item?.stored_discount_source === "validated_checkout") return "Frozen — from checkout";
  if (isStoredInvoiceDiscountItem(item, persistedClientIds)) return "Frozen — saved";
  return null;
}

// GATE_DISCOUNT_STACKING (slice 8 of #4405 — the preview-display gaps
// slice 5 left open): a short caption under a read-only discount row —
// whether it's a FROZEN stored stamp or a fresh catalog pick, the cap on
// its catalog row (never shown for a custom/operator-typed amount, which
// has no catalog cap to report), and, for a document-wide or scoped
// credit only, which line(s) it actually reaches. Display only; never
// changes what is charged. Returns null when there is nothing worth
// saying (an ordinary fresh per-line pick with no cap).
export function discountRowCaption({ item, serviceLineItems, discountRowById, persistedClientIds }) {
  const row = item?.discount_id ? discountRowById?.get(String(item.discount_id)) : null;
  const cap = row?.max_discount_dollars;
  const parts = [
    discountRowOriginLabel(item, persistedClientIds),
    !item?.discount_for ? discountRowScopeLabel(item, serviceLineItems, discountRowById, persistedClientIds) : null,
    item?.custom_discount_amount == null && cap != null && Number(cap) > 0
      ? `capped at $${Number(cap).toFixed(2)}`
      : null,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

// The document-wide terms every stacked computation below feeds to
// stackDocumentDiscounts — ONE builder, shared by
// computeInvoiceLineDiscountTotal and repriceLineWithNewDiscountPick, so
// they can't independently drift on this rule the way the aggregate and
// the per-pick sizing already once did (round 1).
//
// Pre-push audit P1 (coordinator scope extension, round 3): every term
// now carries `id: i.discount_id` (undefined for a plain literal credit,
// same as every other identity-less term) — server/services/invoice.js's
// own documentEntryTerms already tags both its fresh and stored branches
// this way, so two document-wide terms tied on rank/value/cap/scope
// broke the tie by ARRAY POSITION here but by catalog id there: two
// stackable $80 document discounts added in id order b-then-a could
// preview b=$80/a=$20 while the save recorded b=$20/a=$80 — the TOTAL
// agreed either way, but the displayed per-row split (and which catalog
// row's usage stats the save rolled up) disagreed with what the
// operator saw. discount-stack.js's compareDiscountIdentity is the tie-
// break this now reaches on both sides identically.
export function invoiceDocumentTerms(items, serviceLineItems, discountRowById, persistedClientIds) {
  return items
    .filter((i) => i._kind === "discount" && !i.discount_for)
    .map((i) => {
      const term = { ...invoiceDiscountItemTerm(i, discountRowById, persistedClientIds), id: i.discount_id };
      // Round 3/4: both a fresh pick's own catalog scope AND a stored
      // item's persisted scope now resolve through the ONE shared
      // resolveDocumentEligibleLines (see its own comment) — a STORED
      // item marked document_scope_strict === true resolves strictly
      // (fail-closed), matching invoice.js's own fix, so the preview
      // never disagrees with what a marked stamp actually saves once
      // its scoped line is gone.
      const eligibleLines = resolveDocumentEligibleLines(i, serviceLineItems, discountRowById, persistedClientIds);
      return eligibleLines ? { ...term, eligibleLines } : term;
    });
}

// The form's discount total: additive (pre-lane, byte-identical) when the
// gate is off; compounded (client/src/lib/discountStack.js — the parity-
// tested mirror of the server engine) when it is on. GATE_DISCOUNT_STACKING
// (Codex pre-push audit P1, round 1 on PR #4655): a document-wide
// (unparented, discount_for: null — only ever loaded from an existing
// invoice in edit mode; this form has no document-level picker of its
// own) credit is now interleaved with every line's OWN terms through
// stackDocumentDiscounts — the SAME per-line/document engine
// server/services/invoice.js's stackInvoiceDocumentDiscounts saves
// through — instead of being summed independently at face value outside
// the stack. Summing it separately let a fresh line percentage compound
// against the line's untouched gross instead of what the document credit
// already took: a $30 unparented credit plus a 10% line pick on $100 used
// to preview a $40 discount ($60 total) here while the save (correctly
// interleaving them) recomputed $37 ($63 total).
export function computeInvoiceLineDiscountTotal({
  lineItems,
  availableDiscounts,
  stackingEnabled,
  persistedClientIds,
}) {
  const items = Array.isArray(lineItems) ? lineItems : [];
  const additive = Math.abs(
    items
      .filter((i) => i._kind === "discount")
      .reduce((sum, i) => sum + Math.min(0, invoiceLineAmount(i)), 0),
  );
  if (!stackingEnabled) return additive;
  const discountRowById = new Map(
    (availableDiscounts || []).map((d) => [String(d.id), d]),
  );
  const serviceLineItems = items.filter((i) => i._kind !== "discount");
  const lines = serviceLineItems.map((line) => ({
    gross: Math.max(0, invoiceLineAmount(line)),
    terms: items
      .filter((i) => i._kind === "discount" && i.discount_for === line.client_id)
      .map((i) => invoiceDiscountItemTerm(i, discountRowById, persistedClientIds)),
  }));
  const documentTerms = invoiceDocumentTerms(items, serviceLineItems, discountRowById, persistedClientIds);
  const stacked = stackDocumentDiscounts({ lines, documentTerms });
  // Each line's `net` already folds in its pro-rata share of the document
  // terms above (stackDocumentDiscounts interleaves both in one canonical
  // pass) — so the total taken off a line is simply gross - net; summing
  // documentTerms[].dollars again on top would double-count. Rounded per
  // line (not just the final sum) so IEEE754 subtraction noise (111 - 94.9
  // === 16.099999999999994) can never surface even on a single-line
  // invoice, matching the engine's own cents() discipline throughout.
  return Math.round(
    lines.reduce((sum, line, idx) => sum + (line.gross - stacked.lines[idx].net), 0) * 100,
  ) / 100;
}

// GATE_DISCOUNT_STACKING (Codex pre-push audit P2, round 1 on PR #4655;
// widened per round-2 P1): adding a discount pick to a line can change
// canonical order — a NEW fixed credit can sort AHEAD of an existing
// percentage pick (fixed credits, any slot, first), shrinking what that
// existing pick actually takes; a document-wide credit ALREADY on the
// invoice can do the same, since it competes for the same lines' remaining
// balance in the SAME canonical pass (stackInvoiceDocumentDiscounts on the
// server; stackDocumentDiscounts here). The aggregate total
// (computeInvoiceLineDiscountTotal) always recomputes every term fresh
// from scratch, so it was already correct either way — but each EXISTING
// sibling row's own stored dollars (its displayed line-item amount) stayed
// whatever they were the moment THEY were added, stale until the next
// save. This now runs the SAME stackDocumentDiscounts call
// computeInvoiceLineDiscountTotal runs — every line, every document-wide
// credit, the new term appended to its own line's terms — instead of a
// narrower single-line stackDiscounts call that ignored any document-wide
// credit already on the invoice (round-2 P1: an existing $30 unparented
// credit used to be invisible here, so adding a fresh line pick could
// display a wrong per-row split even though computeInvoiceLineDiscountTotal
// itself already accounted for the credit correctly). Rewrites every FRESH
// (non-stored) sibling on the SAME line as the new pick from that one
// allocation, so the read-only rows the operator sees match the total
// before Save, not only after it. A stored/frozen sibling
// (isStoredInvoiceDiscountItem) is NEVER rewritten — its displayed dollars
// stay its own frozen face value, exactly like create()'s save.
// Returns { lineItems: <copy with siblings repriced>, dollars: <the new
// pick's own resolved dollars> }.
export function repriceLineWithNewDiscountPick({
  lineItems,
  parentClientId,
  newTerm,
  discountRowById,
  persistedClientIds,
}) {
  const items = Array.isArray(lineItems) ? lineItems : [];
  const serviceLineItems = items.filter((i) => i._kind !== "discount");
  const parentIdx = serviceLineItems.findIndex((i) => i.client_id === parentClientId);
  const lines = serviceLineItems.map((line) => {
    const terms = items
      .filter((i) => i._kind === "discount" && i.discount_for === line.client_id)
      .map((i) => invoiceDiscountItemTerm(i, discountRowById, persistedClientIds));
    return {
      gross: Math.max(0, invoiceLineAmount(line)),
      terms: line.client_id === parentClientId ? [...terms, newTerm] : terms,
    };
  });
  const documentTerms = invoiceDocumentTerms(items, serviceLineItems, discountRowById, persistedClientIds);
  const stacked = stackDocumentDiscounts({ lines, documentTerms });
  const parentTermDollars = parentIdx >= 0 ? stacked.lines[parentIdx].termDollars : [];
  const dollars = parentTermDollars.length
    ? parentTermDollars[parentTermDollars.length - 1]
    : 0;
  const siblingItems = items.filter(
    (i) => i._kind === "discount" && i.discount_for === parentClientId,
  );
  const repriced = items.map((item) => {
    const siblingIdx = siblingItems.indexOf(item);
    if (siblingIdx === -1 || isStoredInvoiceDiscountItem(item, persistedClientIds)) return item;
    const newDollars = parentTermDollars[siblingIdx];
    if (Math.abs(newDollars - Math.abs(invoiceLineAmount(item))) < 0.005) return item;
    return { ...item, unit_price: -newDollars, amount: -newDollars };
  });
  return { lineItems: repriced, dollars };
}

// Codex pre-push audit P0 (round 6 on PR #4655, post-push — Codex itself,
// not the Claude fallback): REMOVING a discount, or editing a LINE's
// price, can change canonical order/remaining-balance the same way ADDING
// a pick does (repriceLineWithNewDiscountPick's own reason for existing)
// — but neither action ran ANY reprice at all, so a surviving fresh
// sibling's displayed unit_price stayed whatever it was computed against
// the OLD set of competitors. Concretely: 10% + a $100 fixed credit on a
// $100 line, then removing the credit — the 10% row was clamped to $0
// while the credit was present and NEVER got repriced back up to $10 once
// it left; the aggregate preview (computeInvoiceLineDiscountTotal, which
// always recomputes fresh) correctly showed $90, but the zeroed row's own
// unit_price stayed 0, so BOTH submit handlers' `Number(i.unit_price) !==
// 0` filter dropped it from the POST body entirely — a $100 invoice saved
// with NO discount at all, silently disagreeing with the $90 preview.
// Re-runs the SAME full-document stackDocumentDiscounts pass
// computeInvoiceLineDiscountTotal itself runs — every line, every
// document-wide credit — and syncs every FRESH (non-stored) discount
// item's unit_price/amount to its freshly resolved dollars; a
// stored/frozen item (isStoredInvoiceDiscountItem) is never rewritten,
// same invariant every other reprice function here honors. Call this
// after ANY edit that could change what a fresh discount resolves to —
// removing a line item, changing a price — not just after adding a pick.
export function repriceAllFreshDiscounts({
  lineItems,
  availableDiscounts,
  stackingEnabled,
  persistedClientIds,
}) {
  const items = Array.isArray(lineItems) ? lineItems : [];
  if (!stackingEnabled) return items;
  const discountRowById = new Map(
    (availableDiscounts || []).map((d) => [String(d.id), d]),
  );
  const serviceLineItems = items.filter((i) => i._kind !== "discount");
  const lineDiscountItemsByLine = serviceLineItems.map((line) => (
    items.filter((i) => i._kind === "discount" && i.discount_for === line.client_id)
  ));
  const lines = serviceLineItems.map((line, lineIdx) => ({
    gross: Math.max(0, invoiceLineAmount(line)),
    terms: lineDiscountItemsByLine[lineIdx].map((i) => invoiceDiscountItemTerm(i, discountRowById, persistedClientIds)),
  }));
  const documentItems = items.filter((i) => i._kind === "discount" && !i.discount_for);
  const documentTerms = invoiceDocumentTerms(items, serviceLineItems, discountRowById, persistedClientIds);
  const stacked = stackDocumentDiscounts({ lines, documentTerms });
  const resolvedDollarsByItem = new Map();
  lineDiscountItemsByLine.forEach((siblings, lineIdx) => {
    const termDollars = stacked.lines[lineIdx].termDollars;
    siblings.forEach((item, i) => resolvedDollarsByItem.set(item, termDollars[i]));
  });
  documentItems.forEach((item, i) => {
    resolvedDollarsByItem.set(item, stacked.documentTerms[i]?.dollars);
  });
  return items.map((item) => {
    if (item._kind !== "discount" || isStoredInvoiceDiscountItem(item, persistedClientIds)) return item;
    const newDollars = resolvedDollarsByItem.get(item);
    if (newDollars == null) return item;
    if (Math.abs(newDollars - Math.abs(invoiceLineAmount(item))) < 0.005) return item;
    return { ...item, unit_price: -newDollars, amount: -newDollars };
  });
}

// A first-delivery request (firstDelivery: true) whose claim finds the
// invoice already owned by another live delivery — the completion, or a
// concurrent send — is a no-op SUCCESS, not a failure: sms.ok/email.ok are
// both false by construction (nothing was sent on THIS request), so a
// caller reading only those flags would wrongly report "send failed" on a
// pay link the customer is already getting or about to get. Same shape as
// the existing covered-by-credit success. Exported for tests.
// Batch /batch/send toast copy. sent_count + failed_count alone reads as
// an unexplained shortfall when a row was held for review or settled
// zero-due instead of sent (fourth audit gap #4131, round-3 P2) — those
// two counts only exist on /batch/send. Exported for tests.
export function batchSendToast(result, noun) {
  const voided = (result.settled || []).filter(
    (row) => row.code === "INVOICE_VISIT_TERMINAL",
  ).length;
  const rest = [
    [(result.settled_count || 0) - voided, "settled — nothing due"],
    [voided, "voided — the visit never happened"],
    [result.held_count, "held for review"],
    [
      result.skipped_count,
      noun === "receipt"
        ? "skipped — already sent, sending now or not paid"
        : "skipped — already sent or on its way",
    ],
    [result.failed_count, "failed"],
  ].filter(([count]) => count > 0);
  return (
    `Sent ${result.sent_count} of ${result.total} ${noun}${result.total === 1 ? "" : "s"}` +
    rest.map(([count, what]) => ` (${count} ${what})`).join("")
  );
}

export function sendOutcomeMessage(res) {
  if (res?.covered_by_credit) return "fully covered by account credit, nothing to send";
  // Nothing was due (a credit or prepaid coverage zeroed the balance) — the
  // invoice settled as prepaid instead of texting a $0 pay link (#4131
  // slice 4). Same no-op-success shape as covered_by_credit above.
  if (res?.settled_zero_due) return "nothing due — invoice marked prepaid, nothing to send";
  if (res?.already_delivered) return "already delivered";
  if (res?.queued_delivery) return "queued for the send window";
  // A concurrent first-delivery request already won this exact race (pre-
  // push audit P1 #4633) — the pay link IS on its way, just not from this
  // request. A no-op success, never a failure.
  if (res?.in_progress) return "already being delivered";
  // Codex round-9 audit P2 (#4131 slice 4): the linked visit is terminal
  // and the void sweep completed — a genuine no-op success (nothing was
  // ever due to send), never a failed send. Distinct from
  // INVOICE_VISIT_TERMINAL_UNVOIDED, which the server still reports as a
  // 409 conflict and never reaches this classifier at all.
  if (res?.voided) return "voided instead of sent — the visit never happened, so nothing is due";
  return null;
}

// A thrown send error's code, when present, describes the outcome more
// precisely than its raw message (queued_pay_link's message is written for
// an operator re-reading it later, not a toast). Reached only by an
// explicit Resend — a first delivery gets these as a 200 (sendOutcomeMessage
// above), never a thrown error. Exported for tests.
export function sendErrorMessage(err) {
  if (err?.code === "queued_pay_link") return "queued for the send window";
  if (err?.code === "already_delivered") return "already delivered";
  if (err?.code === "delivery_in_progress") return "already being delivered";
  return null;
}

// A deliberate Resend that hits one of these codes was REFUSED: a queued
// text (or the prior delivery) still owns the pay link and any review hold
// stays in place. Worded as a block, never with the benign phrasing a
// first-delivery no-op success uses — an operator clearing a hold must not
// read a refusal as "fine, already queued". Exported for tests.
export function resendConflictMessage(err) {
  if (err?.code === "queued_pay_link") {
    return "Invoice send blocked: a text carrying this pay link is already queued for the send window — check its delivery status before resending";
  }
  if (err?.code === "already_delivered") return "Invoice send blocked: this invoice was already delivered";
  if (err?.code === "delivery_in_progress") return "Invoice send blocked: a delivery is already in progress";
  if (err?.code === "INVOICE_DELIVERY_OUTCOME_UNCERTAIN") {
    return "No confirmation came back, so the invoice may have gone out. Check before you send it again.";
  }
  return null;
}

// Create-path send toast. /admin/invoices/:id/send returns per-channel
// results ({ sms: { ok }, email: { ok, recipient } }) and 200 when EITHER
// channel succeeded — a flat "created & sent" toast hides a half-failed
// send (SendInvoiceModal already reads the channels; the create path must
// too). Exported for tests.
export function invoiceCreatedSendToast(invoiceNumber, res) {
  // A no-op success (covered by credit, already delivered, or queued for
  // the send window) is reported as such, not read as a failed send.
  const outcome = sendOutcomeMessage(res);
  if (outcome) {
    return `Invoice created: ${invoiceNumber} — ${outcome}`;
  }
  const sent = [
    res?.sms?.ok && "SMS",
    res?.email?.ok &&
      (res.email.recipient?.email
        ? `email to ${res.email.recipient.email}`
        : "email"),
  ].filter(Boolean);
  const failed = [
    res?.sms && !res.sms.ok && "SMS",
    res?.email && !res.email.ok && "email",
  ].filter(Boolean);
  if (!sent.length) {
    return `Invoice created but not sent: ${invoiceNumber} — use Resend on the invoice`;
  }
  return failed.length
    ? `Invoice created: ${invoiceNumber} — sent via ${sent.join(" + ")}; ${failed.join(" + ")} failed`
    : `Invoice created & sent: ${invoiceNumber} (${sent.join(" + ")})`;
}

// After an AMBIGUOUS send/schedule failure (the request threw, but the
// server may have committed and delivered before the response was lost),
// classify the re-fetched persisted row: only a still-draft row is provably
// unsent — anything else must NOT be offered an automatic resend (duplicate
// customer comms). null/unfetchable → "unknown" (fail closed). Exported for
// tests.
export function persistedSendDisposition(persisted) {
  const status = String(persisted?.status || "").toLowerCase();
  if (!status) return "unknown";
  // Draft alone is NOT proof of non-delivery: a provider-success /
  // bookkeeping-failure send (SMS or email leg) can leave the row draft
  // after the message was accepted. Delivery stamps (sent_at, sms_sent_at,
  // email_sent_at) are only ever written after provider success, so a draft
  // row carrying any of them must not be offered Resend.
  if (
    status === "draft" &&
    (persisted?.sent_at || persisted?.sms_sent_at || persisted?.email_sent_at)
  ) {
    return "unknown";
  }
  if (status === "draft") return "unsent";
  // Only states that MEAN delivered count as committed. Everything else —
  // 'sending' (live claim that can still fail back to draft), 'scheduled'
  // (a failed Send-now can restore the prior schedule), 'void',
  // 'processing' — is not delivery evidence: block the automatic resend
  // without claiming the send went through.
  const DELIVERED_STATUSES = ["sent", "viewed", "overdue", "paid", "prepaid"];
  return DELIVERED_STATUSES.includes(status) ? "committed" : "unknown";
}

// Toast for a send/schedule request that failed AFTER the invoice row was
// persisted. The builder must still close (onCreated) — leaving the form
// intact invites a second Create click that duplicates the invoice.
// Exported for tests.
export function invoiceCreatedSendFailedToast(
  invoiceNumber,
  action,
  err,
  recovery = "Use Resend on the invoice.",
) {
  const label = invoiceNumber ? `Invoice ${invoiceNumber}` : "Invoice";
  return `${label} created but not ${action} — ${err?.message || "send failed"}. ${recovery}`;
}
export function buildInvoiceListParams({
  limit = 100,
  pageNo = 1,
  sort = "newest",
  filter = "all",
  query = "",
  datePeriod = "all",
  customerFilterId = "",
} = {}) {
  const params = new URLSearchParams({
    limit: String(limit),
    page: String(pageNo),
    sort,
  });
  if (filter === "archived") params.set("archived", "only");
  else if (filter !== "all") params.set("status", filter);
  const term = query.trim();
  if (term) params.set("search", term);
  if (customerFilterId) params.set("customerId", customerFilterId);
  const range = datePeriodRange(datePeriod);
  if (range) {
    params.set("from", range.from);
    params.set("to", range.to);
  }
  return params;
}
// One wording for every way out of a create/edit form with unsaved work.
const confirmDiscardBuilder = () =>
  window.confirm("Discard your unsaved invoice changes?");

function invoiceHeaderActions({ tab, builderPending, builderDirty, setEditInvoice, setTab, openCheckModal }) {
  if (tab === "create") {
    return [{
      label: "Invoice list",
      icon: ListChecks,
      variant: "secondary",
      disabled: builderPending,
      onClick: () => {
        if (builderPending || (builderDirty && !confirmDiscardBuilder())) return;
        setEditInvoice(null);
        setTab("list");
      },
    }];
  }
  const actions = getAdminUser()?.role === "admin"
    ? [{ label: "Record check", icon: Banknote, variant: "secondary", onClick: openCheckModal }]
    : [];
  actions.push({ label: "Create invoice", icon: Plus, variant: "primary", disabled: builderPending, onClick: () => { if (!builderPending) setTab("create"); } });
  return actions;
}

export default function AdminInvoicesPage() {
  const [tab, setTab] = useState("list");
  const [stats, setStats] = useState(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [statsError, setStatsError] = useState(false);
  const [builderPending, setBuilderPending] = useState(false);
  // True while the open create/edit form holds work that is not saved yet.
  const [builderDirty, setBuilderDirty] = useState(false);
  const statsRequestRef = useRef(0);
  const [toast, setToast] = useState("");
  const [toastTone, setToastTone] = useState("ok");
  const [editInvoice, setEditInvoice] = useState(null);
  // Set when an already-delivered invoice was just edited: the list view
  // opens the resend modal for this id so the customer gets the new version.
  const [promptResendId, setPromptResendId] = useState(null);
  const [isMobile, setIsMobile] = useState(window.innerWidth < 768);
  useEffect(() => {
    const handler = () => setIsMobile(window.innerWidth < 768);
    window.addEventListener("resize", handler);
    return () => window.removeEventListener("resize", handler);
  }, []);

  // Bumped when something outside InvoiceList settles an invoice (the Zelle
  // notice card or paper check modal) so the list refetches instead of showing it still open.
  const [listRefreshKey, setListRefreshKey] = useState(0);
  const [noticesRefreshKey, setNoticesRefreshKey] = useState(0);
  const [checkModalOpen, setCheckModalOpen] = useState(false);
  const loadStats = useCallback(async () => {
    const request = ++statsRequestRef.current;
    setStatsLoading(true);
    setStatsError(false);
    setStats(null);
    const s = await adminFetch("/admin/invoices/stats").catch(() => null);
    if (request !== statsRequestRef.current) return;
    setStats(s);
    setStatsError(!s);
    setStatsLoading(false);
  }, []);
  const handleInvoiceRefresh = useCallback(() => { loadStats(); setNoticesRefreshKey((k) => k + 1); }, [loadStats]);
  const handleZelleRefresh = useCallback(() => { loadStats(); setListRefreshKey((k) => k + 1); }, [loadStats]);
  const handleDepositRefresh = useCallback(() => { loadStats(); setListRefreshKey((k) => k + 1); setNoticesRefreshKey((k) => k + 1); }, [loadStats]);
  useEffect(() => {
    loadStats();
  }, [loadStats]);
  // tone "ok" | "error": a failure is announced as one (prefix, colour, a
  // longer dwell) instead of behind a green "OK".
  const toastTimerRef = useRef(null);
  const showToast = (msg, tone = "ok") => {
    setToast(msg);
    setToastTone(tone);
    // One timer at a time — an older toast's timer never clears a newer one.
    clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(
      () => setToast(""),
      tone === "error" ? 8000 : 3500,
    );
  };
  useEffect(() => () => clearTimeout(toastTimerRef.current), []);
  // While the form holds unsaved work, every way off this page asks first,
  // like the header's "Invoice list" button: a same-tab link (sidebar, tab
  // bar, page finder), browser Back/Forward, sign-out and app alert taps (the
  // shared registry in lib/navigation-guard.js), and a reload or tab close.
  // Same capture-phase link and history pattern as EstimateToolViewV2. Another
  // URL of this page keeps the form mounted, so it never asks; a link to
  // another site gets only the browser's own leave prompt.
  useEffect(() => {
    if (!builderDirty) return undefined;
    const pagePath = window.location.pathname;
    const beforeUnload = (event) => {
      event.preventDefault();
      event.returnValue = "";
    };
    const guardLink = (event) => {
      const link = event.target.closest?.("a[href]");
      if (!link || link.target === "_blank" || link.hasAttribute("download")) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (link.origin !== window.location.origin || link.pathname === pagePath) return;
      if (confirmDiscardBuilder()) return;
      event.preventDefault();
      event.stopPropagation();
    };
    // BrowserRouter stamps an index on each history entry, so a declined
    // Back/Forward steps back to this entry before the router's own popstate
    // listener can unmount the form.
    let entryIndex = window.history.state?.idx;
    let restoring = false;
    const guardHistory = (event) => {
      if (restoring) {
        restoring = false;
        event.stopImmediatePropagation();
        return;
      }
      const nextIndex = event.state?.idx;
      if (!Number.isInteger(entryIndex) || !Number.isInteger(nextIndex) || entryIndex === nextIndex) return;
      // The browser has already moved to the popped-to URL here.
      if (window.location.pathname === pagePath || confirmDiscardBuilder()) {
        entryIndex = nextIndex;
        return;
      }
      event.stopImmediatePropagation();
      restoring = true;
      window.history.go(entryIndex - nextIndex);
    };
    window.addEventListener("beforeunload", beforeUnload);
    window.addEventListener("popstate", guardHistory, true);
    document.addEventListener("click", guardLink, true);
    const unregister = registerLeaveGuard(confirmDiscardBuilder);
    return () => {
      window.removeEventListener("beforeunload", beforeUnload);
      window.removeEventListener("popstate", guardHistory, true);
      document.removeEventListener("click", guardLink, true);
      unregister();
    };
  }, [builderDirty]);
  return (
    <UiSurface
      density="comfortable"
      className="mx-auto max-w-[1300px] text-ui-body text-zinc-900 u-nums"
    >
      {" "}
      <AdminCommandHeader
        title="Invoices"
        icon={FileText}
        actions={invoiceHeaderActions({ tab, builderPending, builderDirty, setEditInvoice, setTab, openCheckModal: () => setCheckModalOpen(true) })}
        variant="workspace"
      />
      {tab === "list" && (statsLoading || statsError) && (
        <ActionFeedback
          error={statsError}
          onRetry={statsError ? loadStats : undefined}
          className="mb-5 min-h-11"
        >
          {statsError
            ? "Invoice totals could not be loaded."
            : "Loading invoice totals…"}
        </ActionFeedback>
      )}
      {tab === "list" && (
        <ZelleNoticesCard showToast={showToast} refreshKey={noticesRefreshKey} onRefresh={handleZelleRefresh} isMobile={isMobile} />
      )}
      {tab === "list" && (
        <CheckDepositsSection
          adminFetch={adminFetch}
          adminUpload={adminUpload}
          showToast={showToast}
          refreshKey={listRefreshKey}
          modalOpen={checkModalOpen}
          onCloseModal={() => setCheckModalOpen(false)}
          onRefresh={handleDepositRefresh}
          isMobile={isMobile}
        />
      )}
      {tab === "list" && (
        <InvoiceList
          showToast={showToast}
          onRefresh={handleInvoiceRefresh}
          refreshKey={listRefreshKey}
          onEdit={(inv) => {
            setEditInvoice(inv);
            setTab("create");
          }}
          isMobile={isMobile}
          stats={stats}
          promptResendId={promptResendId}
          onPromptResendHandled={() => setPromptResendId(null)}
        />
      )}
      {tab === "create" && (
        <CreateInvoice
          showToast={showToast}
          editInvoice={editInvoice}
          onPendingChange={setBuilderPending}
          onDirtyChange={setBuilderDirty}
          onCreated={(opts) => {
            loadStats();
            setEditInvoice(null);
            setTab("list");
            setPromptResendId(opts?.promptResendId || null);
          }}
          isMobile={isMobile}
          key={editInvoice?.id || "new-invoice"}
        />
      )}
      <div
        className="fixed right-4 left-4 sm:left-auto sm:max-w-xl z-[500]"
        style={{
          top: isMobile
            ? "calc(64px + env(safe-area-inset-top, 0px))"
            : undefined,
          bottom: isMobile ? undefined : 20,
        }}
      >
        {toast && (
          <ActionFeedback
            error={toastTone === "error"}
            className="bg-white border-hairline border-zinc-300 rounded-md p-4"
          >
            {toast}
          </ActionFeedback>
        )}
      </div>{" "}
    </UiSurface>
  );
}

// ── Zelle payments to review (parked by the bank-feed reconciler) ──
// The park queue for Capital One Zelle notices the reconciler could not
// settle on its own: one row per notice — payer · amount · memo · reason —
// with the invoice candidates it found. Apply settles the chosen invoice
// through the same Zelle + receipt path the reconciler uses (server
// re-validates the choice); Ignore closes the notice. Hidden when nothing is
// parked, so the list is untouched on an ordinary day.
const NOTICE_REASON_LABELS = {
  no_match: "No open invoice for this amount",
  multiple_matches: "Several invoices match",
  name_mismatch: "Amount matches, name does not",
  possible_duplicate: "Possibly already recorded",
  sender_unverified: "Sender could not be verified",
  parse_failed: "Notice could not be read",
  apply_failed: "Recording failed",
  stale_notice: "Too old to record on its own",
};
// Red only for the two reasons that are genuine alerts (a spoof or a failed
// settlement) — everything else is an ordinary review item.
const NOTICE_ALERT_REASONS = new Set(["apply_failed", "sender_unverified"]);

// Dropdown order: exact-amount + full-name match, exact-amount + last-name
// match, exact amount, near + full-name, near + last-name, then the rest;
// stable within each band. Exported for the vitest.
export function orderNoticeCandidates(candidates = []) {
  const rank = (c) => {
    if (c.exact_amount && c.name_match) return 0;
    if (c.exact_amount && c.last_name_match) return 1;
    if (c.exact_amount) return 2;
    if (c.name_match) return 3;
    if (c.last_name_match) return 4;
    return 5;
  };
  return (Array.isArray(candidates) ? candidates : [])
    .map((c, i) => ({
      c,
      i,
    }))
    .sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i)
    .map(({ c }) => c);
}
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function shortCandidateDate(serviceDate) {
  if (!serviceDate) return "";
  const m = String(serviceDate).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) {
    const month = SHORT_MONTHS[Number(m[2]) - 1];
    const day = Number(m[3]);
    if (month && day >= 1 && day <= 31) return `${month} ${day}`;
  }
  const d = new Date(serviceDate);
  if (Number.isNaN(d.getTime())) return "";
  return formatETDate(serviceDate, { month: "short", day: "numeric" });
}
export function noticeCandidateLabel(c = {}) {
  const due = Number.isFinite(Number(c.amount_due_cents))
    ? `$${(Number(c.amount_due_cents) / 100).toFixed(2)}`
    : "";
  const when = shortCandidateDate(c.service_date);
  const flags = [
    c.exact_amount && "exact amount",
    c.name_match ? "name match" : c.last_name_match && "last name match",
  ]
    .filter(Boolean)
    .join(", ");
  const parts = [
    c.invoice_number || c.invoice_id,
    c.customer_name || "—",
    when,
    due,
  ].filter(Boolean);
  return `${parts.join(" · ")}${flags ? ` (${flags})` : ""}`;
}
// Parked Zelle notices always start blank so a hasty click can never credit
// an unintended customer (2026-12-18 guard). Exported for the vitest.
export function selectedNoticeInvoiceId(choiceMap, noticeId) {
  return (choiceMap && noticeId && choiceMap[noticeId]) || "";
}
export function noticeSelectionHint(hasCandidates, selected, selectedExact) {
  if (!hasCandidates) return "";
  if (!selected) return "Choose the matching customer invoice before applying.";
  return selectedExact ? "" : "Near-amount lead — record the payment from that invoice, then ignore this notice.";
}
// Customer-name-first confirm copy so an operator can never accidentally credit
// an unrelated customer behind a bare invoice number. Exported for the vitest.
export function noticeApplyConfirmMessage(notice = {}, picked = {}) {
  const customer = picked.customer_name || "this customer";
  const invNum = picked.invoice_number || picked.invoice_id || "this invoice";
  const when = shortCandidateDate(picked.service_date);
  const target = when ? `${customer} (${invNum}, ${when})` : `${customer} (${invNum})`;
  const payer = notice.payer_name || "unknown payer";
  const amount = noticeAmount(notice);
  const base = `Apply ${amount} Zelle from ${payer} to ${target} and send ${customer} the receipt (email + SMS)?`;
  if (!picked.name_match && !picked.last_name_match) {
    return `WARNING: Payer name (${payer}) does not match ${customer}.\n\n${base}`;
  }
  return base;
}
// A bank-feed notice (GATE_ZELLE_BANK_RECONCILE) has no memo: the line names
// its source instead. Exported for the vitest.
export function noticeMemoLine(n = {}) {
  if (n.memo) return `Memo: ${n.memo}`;
  if (n.source === "plaid_zelle") return "From the bank feed";
  // A notice from an email: name the email, so two notices from one day can be told apart.
  return n.email_subject ? `Email: ${n.email_subject}` : "No memo";
}
// A notice from an email names its source email by the last six characters of its id (with the
// subject above), so two notices received the same day can be told apart. Exported for the vitest.
export function noticeEmailTag(n = {}) {
  if (n.source === "plaid_zelle" || !n.email_id) return "";
  return ` · email …${String(n.email_id).slice(-6)}`;
}
const STALE_EMPTY_REASON_OVERRIDES = new Set(["name_mismatch", "multiple_matches"]);
const formatUsdCents = (cents) => `$${(Number(cents) / 100).toFixed(2)}`;

export function noticeEffectiveReasonLabel(n = {}, liveCandidates = []) {
  const reason = n.park_reason;
  const fallback = NOTICE_REASON_LABELS[reason] || reason || "Needs review";
  const exact = Array.isArray(liveCandidates) ? liveCandidates.filter((c) => c && c.exact_amount) : [];
  if (!exact.length) return STALE_EMPTY_REASON_OVERRIDES.has(reason) ? "Saved matches no longer qualify" : fallback;
  if (reason === "no_match") return "Review matching invoice";
  if (reason === "multiple_matches" && exact.length === 1) return "Review matching invoice";
  if (reason === "name_mismatch" && exact.some((c) => c.name_match || c.last_name_match)) return "Review matching invoice";
  return fallback;
}

export function pruneNoticeChoices(prevChoice = {}, nextNotices = []) {
  const next = {};
  for (const n of Array.isArray(nextNotices) ? nextNotices : []) {
    const picked = prevChoice?.[n.id];
    if (picked && Array.isArray(n.candidates) && n.candidates.some((c) => c.invoice_id === picked)) next[n.id] = picked;
  }
  return next;
}
export function noticeEmptyCandidatesText(n = {}) {
  if (n?.live_match_truncated) return "Too many open invoices at this amount to finish live matching — check invoices before ignoring.";
  return Number(n?.stale_candidates_filtered) > 0
    ? "Saved candidate invoices no longer qualify for Apply — check outstanding balances before ignoring."
    : "No candidate invoices — record it from the invoice if it exists, or ignore.";
}
function noticeOpenBalanceClause(hint) {
  if (hint.open_balance_complete !== true || hint.open_balance_cents == null) return { text: "Open balance: unavailable — check account before ignoring.", alert: true };
  if (hint.open_balance_cents > 0) return { text: `Open balance: ${formatUsdCents(hint.open_balance_cents)} — check open invoices before ignoring.`, alert: true };
  return { text: "Open balance: $0.00.", alert: false };
}
function formatRecentPaidSummary(hint) {
  const list = Array.isArray(hint.invoices) ? hint.invoices : [];
  const total = formatUsdCents(hint.total_paid_cents || 0);
  if (list.length === 1) {
    const [inv] = list;
    const when = shortCandidateDate(inv.paid_date);
    return `${inv.invoice_number || "an invoice"} (${formatUsdCents(inv.paid_cents)} via Zelle${when ? `, ${when}` : ""}) with no transfer linked.`;
  }
  const nums = list.map((i) => i.invoice_number).filter(Boolean).slice(0, 3).join(", ");
  return `${list.length} unlinked Zelle invoices (${total} total${nums ? `: ${nums}${list.length > 3 ? ` +${list.length - 3} more` : ""}` : ""}).`;
}
function formatRecentPaidDiffClause(hint) {
  if (hint.overage_cents == null) return { text: "Paid total exceeds this transfer — review before ignoring.", alert: true };
  return hint.overage_cents === 0 ? { text: "Same amount.", alert: false } : { text: `Transfer is ${formatUsdCents(hint.overage_cents)} more.`, alert: false };
}

export function noticeRecentPaidHint(n = {}) {
  const hint = n?.recent_paid_zelle;
  if (!hint || typeof hint !== "object") return null;
  if (hint.ambiguous) {
    const label = hint.match_kind === "last_name" ? "matching this last name" : `named ${n.payer_name || "this payer"}`;
    return { tone: "alert", text: `Multiple customers ${label} have recent unlinked Zelle invoices — check accounts before ignoring.` };
  }
  const customer = hint.customer_name || "This customer";
  if (hint.multiple_parked_notices) {
    return { tone: "alert", text: `Warning: ${hint.competing_parked_count || 2} parked Zelle transfers match ${customer} — check all of them before ignoring.` };
  }
  const paidSummary = formatRecentPaidSummary(hint);
  const balance = noticeOpenBalanceClause(hint);
  if (hint.match_kind === "last_name") {
    return { tone: balance.alert ? "alert" : "neutral", text: `Different first name, same last name (${customer}): marked paid ${paidSummary} ${balance.text}` };
  }
  const diff = formatRecentPaidDiffClause(hint);
  return { tone: balance.alert || diff.alert ? "alert" : "neutral", text: `${customer} marked paid ${paidSummary} ${diff.text} ${balance.text}` };
}

function ZelleNoticePaidHint({ notice }) {
  const hint = noticeRecentPaidHint(notice);
  if (!hint) return null;
  const cls = hint.tone === "alert" ? "text-alert-fg font-medium" : "text-ink-secondary";
  return (
    <div data-testid={`zelle-notice-paid-hint-${notice.id}`} style={{ marginTop: 6, overflowWrap: "anywhere" }} className={`text-ui-body ${cls}`}>
      {hint.text}
    </div>
  );
}
function noticeMetaLine(n) {
  const when = n.received_at
    ? ` · ${formatETDate(n.received_at, { month: "short", day: "numeric" })}${n.email_id ? ` ${formatETTime(n.received_at)}` : ""}`
    : "";
  return `${noticeMemoLine(n)}${when}${noticeEmailTag(n)}`;
}
function noticeApplyReceiptNote(receipt) {
  if (receipt == null) return " — receipt unknown, check the invoice";
  const legs = [receipt.email?.ok && "email", receipt.sms?.ok && "SMS"].filter(Boolean).join(" + ");
  return legs ? ` — receipt sent (${legs})` : " — receipt not delivered";
}
function noticeAmount(n) {
  return n?.amount_cents == null
    ? "—"
    : `$${(n.amount_cents / 100).toFixed(2)}`;
}
function ZelleNoticesCard({ showToast, onRefresh, isMobile, refreshKey = 0 }) {
  const busyRef = useRef(false);
  const loadRequestRef = useRef(0);
  const [notices, setNotices] = useState([]);
  const [choice, setChoice] = useState({});
  // id of the notice whose Apply/Ignore is in flight; every row's controls
  // lock while one is pending so a second action cannot re-enable the first
  // row mid-flight or race its reload.
  const [busy, setBusy] = useState(null);
  const pending = busy !== null;
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    const request = ++loadRequestRef.current;
    try {
      const data = await adminFetch(
        "/admin/invoices/payment-notices?status=parked&limit=100",
      );
      if (request !== loadRequestRef.current) return;
      const next = Array.isArray(data?.notices) ? data.notices : [];
      setNotices(next);
      setChoice((prev) => pruneNoticeChoices(prev, next));
      setError("");
    } catch (err) {
      if (request !== loadRequestRef.current) return;
      // 404 = the lane's routes are not deployed yet; stay hidden quietly.
      if (err?.status !== 404) setError(err.message || "Could not load Zelle notices");
      setNotices([]);
    }
  }, []);
  useEffect(() => {
    load();
  }, [load, refreshKey]);
  if (!notices.length && !error) return null;
  const apply = async (n) => {
    if (busyRef.current) return;
    const ordered = orderNoticeCandidates(n.candidates);
    const invoiceId = selectedNoticeInvoiceId(choice, n.id);
    if (!invoiceId) return;
    const picked = ordered.find((c) => c.invoice_id === invoiceId);
    // The apply route only settles an exact-cent match; near-amount leads are
    // dropdown context, recorded from the invoice itself.
    if (!picked?.exact_amount || pending) return;
    const label = picked.invoice_number;
    if (!window.confirm(noticeApplyConfirmMessage(n, picked))) return;
    busyRef.current = true;
    setBusy({ id: n.id, action: "apply" });
    try {
      const res = await adminFetch(
        `/admin/invoices/payment-notices/${encodeURIComponent(n.id)}/apply`,
        {
          method: "POST",
          body: JSON.stringify({
            invoiceId,
          }),
        },
      );
      // receipt: { email, sms } from the send, or null when the invoice
      // settled but a later step threw (server closes the notice as applied
      // and cannot say whether the receipt went out).
      const receiptNote = noticeApplyReceiptNote(res?.receipt);
      showToast(`${label} marked paid via Zelle${receiptNote}`);
      await load();
      onRefresh?.();
    } catch (err) {
      showToast(err.message || "Could not apply the Zelle payment", "error");
      // The server may have re-parked the notice as apply_failed, another
      // operator may have resolved it, or the settlement may have committed
      // before the response was lost — show the authoritative state of the
      // queue AND the invoice list/stats (harmless on an ordinary refusal).
      await load();
      onRefresh?.();
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };
  const ignore = async (n) => {
    if (busyRef.current) return;
    if (pending) return;
    if (
      !window.confirm(
        `Ignore this Zelle notice (${noticeAmount(n)} from ${n.payer_name || "unknown payer"})? It will not be recorded.`,
      )
    )
      return;
    busyRef.current = true;
    setBusy({ id: n.id, action: "ignore" });
    try {
      await adminFetch(
        `/admin/invoices/payment-notices/${encodeURIComponent(n.id)}/ignore`,
        {
          method: "POST",
        },
      );
      showToast("Zelle notice ignored");
      await load();
    } catch (err) {
      showToast(err.message || "Could not ignore the notice", "error");
      // Same as Apply: the server may have closed it before the response was
      // lost, or another operator may have resolved it — show its state.
      await load();
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };
  return (
    <Card
      style={{
        borderColor: "#52525B",
      }}
      data-testid="zelle-notices-card"
      className="p-4 mb-5"
    >
      <div
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 12,
          marginBottom: 12,
          flexWrap: "wrap",
        }}
      >
        <div className="text-ui-field font-medium text-zinc-900">
          Zelle payments to review{notices.length ? ` (${notices.length})` : ""}
        </div>
        <div className="text-ui-body text-ink-secondary">
          Zelle payments the portal could not match to one invoice on its own.
        </div>
      </div>
      {error && (
        <div
          style={{
            marginBottom: 10,
          }}
          className="text-ui-body text-alert-fg"
        >
          {error}
        </div>
      )}
      {notices.map((n) => {
        const ordered = orderNoticeCandidates(n.candidates);
        // Parked notices always start blank so a hasty click cannot credit another customer.
        const selected = selectedNoticeInvoiceId(choice, n.id);
        const selectedExact = Boolean(selected && ordered.find((c) => c.invoice_id === selected)?.exact_amount);
        const selectionHint = noticeSelectionHint(ordered.length > 0, selected, selectedExact);
        const pickerLabel = `Invoice for ${n.payer_name || "payer"} ${noticeAmount(n)}`;
        const alert = NOTICE_ALERT_REASONS.has(n.park_reason);
        return (
          <div
            key={n.id}
            style={{
              display: "grid",
              gridTemplateColumns: isMobile
                ? "1fr"
                : "minmax(0, 1.4fr) minmax(0, 1.6fr) auto",
              gap: 12,
              alignItems: "center",
              padding: "12px 0",
              borderTop: "1px solid #E4E4E7",
            }}
          >
            <div
              style={{
                minWidth: 0,
              }}
            >
              <div className="text-ui-body font-medium text-zinc-900">
                {n.payer_name || "Unknown payer"} · {noticeAmount(n)}
              </div>
              <div
                style={{
                  marginTop: 2,
                  overflowWrap: "anywhere",
                }}
                className="text-ui-body text-ink-secondary"
              >
                {noticeMetaLine(n)}
              </div>
              <div
                style={{
                  marginTop: 6,
                }}
              >
                <Badge className="max-w-full whitespace-normal" tone={alert ? "alert" : "neutral"}>
                  {noticeEffectiveReasonLabel(n, ordered)}
                </Badge>
                {n.apply_error && <span style={{ marginLeft: 8 }} className="text-ui-body text-alert-fg">{n.apply_error}</span>}
              </div>
              <ZelleNoticePaidHint notice={n} />
            </div>
            <div
              style={{
                minWidth: 0,
              }}
            >
              {ordered.length ? (
                <Field
                  className="min-w-0"
                  label={pickerLabel}
                >
                  <Select
                    aria-label={pickerLabel}
                    value={selected}
                    onChange={(e) =>
                      setChoice((prev) => ({
                        ...prev,
                        [n.id]: e.target.value,
                      }))
                    }
                    disabled={pending}
                  >
                    <option value="">Choose an invoice…</option>
                    {ordered.map((c) => (
                      <option key={c.invoice_id} value={c.invoice_id}>
                        {noticeCandidateLabel(c)}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : (
                <div className="text-ui-body text-ink-secondary">{noticeEmptyCandidatesText(n)}</div>
              )}
              {selectionHint && <div style={{ marginTop: 4 }} className="text-ui-body text-ink-secondary">{selectionHint}</div>}
            </div>
            <div
              style={{
                display: "flex",
                gap: 8,
                justifyContent: isMobile ? "stretch" : "flex-end",
              }}
            >
              <Button
                type="button"
                style={{
                  flex: isMobile ? 1 : undefined,
                }}
                disabled={!selectedExact || pending}
                onClick={() => apply(n)}
                variant="secondary"
                loading={busy?.id === n.id && busy.action === "apply"}
                onClickCapture={(event) =>
                  event.currentTarget.focus({
                    preventScroll: true,
                  })
                }
                className="min-w-11"
              >
                Apply &amp; send receipt
              </Button>
              <Button
                type="button"
                style={{
                  flex: isMobile ? 1 : undefined,
                }}
                disabled={pending}
                onClick={() => ignore(n)}
                loading={busy?.id === n.id && busy.action === "ignore"}
                variant={"secondary"}
                onClickCapture={(event) =>
                  event.currentTarget.focus({
                    preventScroll: true,
                  })
                }
                className="min-w-11"
              >
                Ignore
              </Button>
            </div>
          </div>
        );
      })}
    </Card>
  );
}

// ── Filter pill with dropdown ──
function InvoiceFilter({ label, value, options, onChange, disabled }) {
  return (
    <Field label={label} className="min-w-[140px] flex-1">
      <Select
        value={value}
        onChange={(event) => onChange(event.target.value)}
        disabled={disabled}
      >
        {options.map((option) => (
          <option key={option.key} value={option.key}>
            {option.label}
          </option>
        ))}
      </Select>
    </Field>
  );
}

// The server refuses a bigger batch, of invoices or of receipts.
const BATCH_SEND_MAX = 25;

function SelectSendableButton({ count, receiptMode, disabled, onClick }) {
  if (count === 0) return null;
  return (
    <Button
      onClick={onClick}
      disabled={disabled}
      variant="secondary"
      onClickCapture={(event) =>
        event.currentTarget.focus({ preventScroll: true })
      }
      className="min-w-11"
    >
      {receiptMode
        ? `Select ${Math.min(count, BATCH_SEND_MAX)} to receipt`
        : `Select sendable (${Math.min(count, BATCH_SEND_MAX)})`}
    </Button>
  );
}

function InvoiceEmptyResults({ isMobile, query, filter, datePeriod, disabled, onClearSearch, onClearFilters }) {
  const narrowed = filter !== "all" || datePeriod !== "all";
  if (!query && !narrowed) return <div>No invoices yet. Create an invoice to get started.</div>;
  // The phone toolbar already offers Clear filters, even with no results.
  return (
    <>
      <div>No invoices match</div>
      {(!isMobile || !narrowed) && (
        <Button variant="ghost" className="mt-3" disabled={disabled}
          onClick={isMobile ? onClearSearch : () => { onClearSearch(); onClearFilters(); }}>
          {isMobile ? "Clear search" : "Clear filters"}
        </Button>
      )}
    </>
  );
}

function InvoiceSummaryStats({ stats, isMobile }) {
  if (!stats || isMobile) return null;
  return (
    <span style={{ marginLeft: "auto" }} className="text-ui-body text-ink-secondary">
      {stats.paid} paid · {stats.outstanding} outstanding · {stats.overdue} overdue
      {Number(stats.deposits?.onHand) > 0 && (
        <>
          {" · "}
          <span className="text-ink-secondary">
            ${Number(stats.deposits.onHand).toFixed(2)} deposits on hand
            {stats.deposits.onHandCount > 1 ? ` (${stats.deposits.onHandCount})` : ""}
          </span>
        </>
      )}
    </span>
  );
}

function InvoiceList({
  showToast,
  onRefresh,
  refreshKey = 0,
  onEdit,
  isMobile,
  stats,
  promptResendId,
  onPromptResendHandled,
}) {
  const rowActionBusyRef = useRef(false);
  const reversingIdRef = useRef(false);
  const cancellingPlanInvoiceIdRef = useRef(false);
  const batchSendingRef = useRef(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const customerFilterId =
    searchParams.get("customer") || searchParams.get("customerId") || "";
  const tableControlsEnabled = searchParams.get("tableControls") === "1";
  // POST /admin/invoices/:id/charge-card is requireAdmin on the server
  // (off-session saved-card charges are admin-only); the charge action only
  // renders for admin-role users, failing closed on missing/unknown role.
  // The "card on file" info badge stays visible to all staff.
  const isAdminUser = getAdminUser()?.role === "admin";
  const [invoices, setInvoices] = useState([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_INVOICE_PAGE_SIZE);
  const [loadingMore, setLoadingMore] = useState(false);
  const [filter, setFilter] = useState("all");
  const [datePeriod, setDatePeriod] = useState("all");
  const [sort, setSort] = useState("newest");
  const [query, setQuery] = useState("");
  // The list fetch follows the search box by 300 ms (the customer search in
  // CreateInvoice already does) and only the newest response paints, so fast
  // typing no longer flickers to an earlier query's rows. A failed load says
  // so instead of reading as "No invoices match".
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const [listReloadKey, setListReloadKey] = useState(0);
  const [deepLinkError, setDeepLinkError] = useState("");
  const [deepLinkAttempt, setDeepLinkAttempt] = useState(0);
  const listReqIdRef = useRef(0);
  const replacementLoadingRef = useRef(false);
  const [expanded, setExpanded] = useState(null);
  // A deep-linked invoice fetched ahead of its page lives OUTSIDE the
  // paginated collection (Codex PR r9 P2): merging it into `invoices`
  // inflated the length and hid Load More before the real pages were
  // exhausted. Rendered rows merge it; pagination math never sees it.
  const [deepLinkedInvoice, setDeepLinkedInvoice] = useState(null);
  const [selected, setSelected] = useState(new Set());
  useEffect(() => {
    if (query === debouncedQuery) return undefined;
    const t = setTimeout(() => {
      listReqIdRef.current += 1;
      replacementLoadingRef.current = true;
      setListLoading(true);
      setPage(1);
      setSelected(new Set());
      setDebouncedQuery(query);
    }, 300);
    return () => clearTimeout(t);
  }, [debouncedQuery, query]);
  const [batchSending, setBatchSending] = useState(false);
  const [sendModalInvoice, setSendModalInvoice] = useState(null);
  const [receiptModalInvoice, setReceiptModalInvoice] = useState(null);
  const [addressModalInvoice, setAddressModalInvoice] = useState(null);
  const [paymentModalInvoice, setPaymentModalInvoice] = useState(null);
  // Undo payment: the list answer says whether GATE_UNDO_MANUAL_PAYMENT is on; the confirm asks the server whether THIS payment can still be undone.
  const [undoPaymentEnabled, setUndoPaymentEnabled] = useState(false);
  // GATE_PARTIAL_PAYMENTS: the Add payment amount can be typed (a smaller amount records a part payment).
  const [partialPaymentsEnabled, setPartialPaymentsEnabled] = useState(false);
  const [undoPaymentInvoice, setUndoPaymentInvoice] = useState(null);
  const [paymentPlanModalInvoice, setPaymentPlanModalInvoice] = useState(null);
  const [cancellingPlanInvoiceId, setCancellingPlanInvoiceId] = useState(null);
  // Reverse prepaid moves money, so it carries its own latch: the shared
  // rowActionBusy scalar can be overwritten and cleared by a sibling
  // action mid-flight, which would re-enable the button early.
  const [reversingId, setReversingId] = useState(null);
  const tapToPayInFlightRef = useRef(false);
  const [tapToPayInvoiceId, setTapToPayInvoiceId] = useState(null);
  const [annualPrepayModalInvoice, setAnnualPrepayModalInvoice] =
    useState(null);
  const [applyCreditInvoice, setApplyCreditInvoice] = useState(null);
  const [cardOnFileInvoice, setCardOnFileInvoice] = useState(null);
  const sendReceiptEnabled = useFeatureFlag("ff_invoice_send_receipt", true);
  const requestPageSize = tableControlsEnabled
    ? pageSize
    : DEFAULT_INVOICE_PAGE_SIZE;
  // While a typed search has not loaded yet, the rows on screen are the old
  // ones: nothing may be picked or sent from them.
  const listControlsDisabled =
    batchSending || listLoading || query !== debouncedQuery;
  const resetListPage = () => {
    listReqIdRef.current += 1;
    setPage(1);
    setSelected(new Set());
  };
  const handleQueryChange = (value) => {
    setQuery(value);
    setSelected(new Set());
  };
  const load = useCallback(
    async ({ append = false, pageNo = 1 } = {}) => {
      const params = buildInvoiceListParams({
        limit: requestPageSize,
        pageNo,
        sort,
        filter,
        query: debouncedQuery,
        datePeriod,
        customerFilterId,
      });

      // Only a replacement load takes a new id; an append rides on the
      // current one, so it can never invalidate a filter/sort/date reload
      // and is itself discarded if such a reload started meanwhile.
      const reqId = append ? listReqIdRef.current : ++listReqIdRef.current;
      setMoreError(false);
      if (!append) {
        replacementLoadingRef.current = true;
        setListLoading(true);
        setListError(false);
        // Replacement rows cannot retain a now-hidden selection.
        setSelected(new Set());
      }
      let data = await adminFetch(`/admin/invoices?${params}`).catch(
        () => null,
      );
      // A newer request has been issued since — let it paint instead.
      if (reqId !== listReqIdRef.current) return;
      if (data && tableControlsEnabled) {
        const responseTotal = Number(data.total);
        const lastPage = Math.max(
          1,
          Math.ceil(responseTotal / requestPageSize),
        );
        if (pageNo > lastPage) {
          params.set("page", String(lastPage));
          data = await adminFetch(`/admin/invoices?${params}`).catch(
            () => null,
          );
          if (reqId !== listReqIdRef.current) return;
          pageNo = lastPage;
        }
      }
      if (!append) {
        replacementLoadingRef.current = false;
        setListLoading(false);
      }
      if (!data) {
        if (!append) {
          setListError(true);
          setInvoices([]);
          setTotal(0);
          setSelected(new Set());
        } else {
          setMoreError(true);
        }
        return;
      }
      const rows = data.invoices || [];
      // Dedupe by id: a deep-linked invoice fetched ahead of its page
      // (?invoice=) must not appear twice once pagination reaches it
      // (Codex PR r6 P2 — duplicate keys, doubled expanded rows).
      setInvoices((prev) =>
        append
          ? [
              ...prev,
              ...rows.filter(
                (r) => !prev.some((p) => String(p.id) === String(r.id)),
              ),
            ]
          : rows,
      );
      setTotal(Number(data.total ?? rows.length) || 0);
      setPage(Number(data.page || pageNo));
      setUndoPaymentEnabled(data.undoPaymentEnabled === true);
      setPartialPaymentsEnabled(data.partialPaymentsEnabled === true);
      if (!append) setSelected(new Set());
    },
    [
      customerFilterId,
      datePeriod,
      debouncedQuery,
      filter,
      requestPageSize,
      sort,
      tableControlsEnabled,
    ],
  );
  useEffect(() => {
    load();
  }, [load, refreshKey, listReloadKey]);

  // Keep expanded invoice detail in the URL so notification links, mobile
  // back navigation, and refresh all restore the same row. A deep-linked
  // invoice outside the loaded page (an old stale draft the dashboard
  // alert targets) is fetched by id and prepended, so the link always
  // lands ON the row instead of a generic list (Codex PR r5 P2).
  useEffect(() => {
    const invoiceId = searchParams.get("invoice");
    setDeepLinkError("");
    if (!invoiceId) {
      setExpanded(null);
      setDeepLinkedInvoice(null);
      return;
    }
    const match = invoices.find((inv) => String(inv.id) === String(invoiceId));
    if (match) {
      setExpanded(match.id);
      // The separately fetched row is only for OUT-OF-PAGE targets —
      // clear a stale one so it stops rendering outside the active
      // filters (Codex PR r10 P2).
      setDeepLinkedInvoice((prev) =>
        prev && String(prev.id) !== String(invoiceId) ? null : prev,
      );
      return;
    }
    setDeepLinkedInvoice((prev) =>
      prev && String(prev.id) !== String(invoiceId) ? null : prev,
    );
    let cancelled = false;
    adminFetch(`/admin/invoices/${encodeURIComponent(invoiceId)}`)
      .then((row) => {
        if (cancelled || !row?.id) return;
        // getById nests customer fields — flatten to the list-row shape
        // so the deep-linked row renders name/contact like every other
        // row (Codex PR r11 P2).
        const flat = {
          ...row,
          first_name: row.first_name ?? row.customer?.first_name ?? null,
          last_name: row.last_name ?? row.customer?.last_name ?? null,
          phone: row.phone ?? row.customer?.phone ?? null,
          email: row.email ?? row.customer?.email ?? null,
          card_on_file: row.card_on_file ?? row.customer?.card_on_file ?? null,
        };
        setDeepLinkedInvoice(flat);
        setExpanded(row.id);
      })
      .catch((error) => {
        if (cancelled) return;
        setExpanded(null);
        setDeepLinkError(`Could not load the linked invoice: ${error.message}`);
      });
    return () => {
      cancelled = true;
    };
  }, [invoices, searchParams, deepLinkAttempt]);
  const toggleExpanded = (invoiceId) => {
    const isOpen = String(expanded) === String(invoiceId);
    const next = new URLSearchParams(searchParams);
    if (isOpen) next.delete("invoice");
    else next.set("invoice", String(invoiceId));
    setSearchParams(next, {
      replace: isOpen,
    });
    // The URL effect owns expansion, including deferred route updates and Back.
  };
  const clearCustomerFilter = () => {
    resetListPage();
    const next = new URLSearchParams(searchParams);
    next.delete("customer");
    next.delete("customerId");
    setSearchParams(next, {
      replace: true,
    });
  };
  const handleSend = (invoice) => {
    setSendModalInvoice(invoice);
  };

  // After an already-delivered invoice was edited, open the resend modal for
  // it so the customer gets the updated version. Fetched by id (not from the
  // list rows) so the modal shows the fresh totals even when the invoice is
  // outside the current page/filter. If that refresh fails, fall back to the
  // freshly reloaded list row so the promised modal still opens; only when
  // neither is available does the prompt surface as a toast pointing at the
  // row's own Resend button — never silently dropped.
  useEffect(() => {
    if (!promptResendId) return;
    let alive = true;
    (async () => {
      const inv = await adminFetch(`/admin/invoices/${promptResendId}`).catch(
        () => null,
      );
      if (!alive) return;
      if (inv) {
        onPromptResendHandled?.();
        setSendModalInvoice(inv);
        return;
      }
      const fromList = invoices.find(
        (i) => String(i.id) === String(promptResendId),
      );
      if (fromList) {
        onPromptResendHandled?.();
        setSendModalInvoice(fromList);
        return;
      }
      onPromptResendHandled?.();
      showToast(
        "Couldn't open the resend dialog — use Resend on the invoice so the customer gets the updated version",
        "error",
      );
    })();
    return () => {
      alive = false;
    };
  }, [promptResendId, onPromptResendHandled, invoices, showToast]);

  // Per-row busy id for void/archive/unarchive: without it a failed request
  // was an unhandled rejection (no toast, no refresh) and the button stayed
  // clickable mid-flight (double-fire).
  const [rowActionBusy, setRowActionBusy] = useState(null);
  const handleVoid = async (id) => {
    if (rowActionBusyRef.current) return;
    if (!confirm("Void this invoice?")) return;
    rowActionBusyRef.current = true;
    setRowActionBusy(id);
    try {
      await adminFetch(`/admin/invoices/${id}/void`, {
        method: "POST",
      });
      showToast("Invoice voided");
      load();
      onRefresh();
    } catch (err) {
      showToast(`Void failed: ${err.message}`, "error");
    } finally {
      rowActionBusyRef.current = false;
      setRowActionBusy(null);
    }
  };
  const handleUnvoid = async (id) => {
    if (rowActionBusyRef.current) return;
    if (
      !confirm(
        "Restore this voided invoice to a draft? It becomes editable and collectible again.",
      )
    )
      return;
    rowActionBusyRef.current = true;
    setRowActionBusy(id);
    try {
      await adminFetch(`/admin/invoices/${id}/unvoid`, {
        method: "POST",
      });
      showToast("Invoice restored to draft");
      load();
      onRefresh();
    } catch (err) {
      showToast(`Unvoid failed: ${err.message}`, "error");
    } finally {
      rowActionBusyRef.current = false;
      setRowActionBusy(null);
    }
  };
  const handleReversePrepaid = async (id) => {
    if (reversingIdRef.current) return;
    if (reversingId) return;
    if (
      !confirm(
        "Reverse this prepaid invoice? The applied account credit is returned to the customer and the invoice reopens for collection.",
      )
    )
      return;
    reversingIdRef.current = true;
    setReversingId(id);
    try {
      const res = await adminFetch(`/admin/invoices/${id}/reverse-prepaid`, {
        method: "POST",
      });
      showToast(
        `Prepaid reversed · $${Number(res.restored).toFixed(2)} credit restored`,
      );
      load();
      onRefresh();
    } catch (err) {
      showToast(`Reverse failed: ${err.message}`, "error");
    } finally {
      reversingIdRef.current = false;
      setReversingId(null);
    }
  };
  const handleCancelPaymentPlan = async (id, planId) => {
    if (cancellingPlanInvoiceIdRef.current) return;
    if (
      !confirm(
        "Cancel this payment plan? The invoice reopens for normal collection and editing.",
      )
    )
      return;
    cancellingPlanInvoiceIdRef.current = true;
    setCancellingPlanInvoiceId(id);
    try {
      const res = await adminFetch(
        `/admin/invoices/${id}/payment-plan/cancel`,
        {
          method: "POST",
          body: JSON.stringify({
            paymentPlanId: planId,
          }),
        },
      );
      // Settlement can win the cancel race — the server then COMPLETES the
      // plan instead. Surface what actually happened; a "cancelled" toast
      // would misrepresent the collection state.
      showToast(
        res?.completedInsteadOfCancelled
          ? res.message ||
              "Invoice settled while cancelling — the plan was completed, not cancelled"
          : "Payment plan cancelled",
      );
      load();
      onRefresh();
    } catch (err) {
      showToast(`Cancel plan failed: ${err.message}`, "error");
    } finally {
      cancellingPlanInvoiceIdRef.current = false;
      setCancellingPlanInvoiceId(null);
    }
  };
  const handleArchive = async (id) => {
    if (rowActionBusyRef.current) return;
    if (
      !confirm(
        "Archive this voided invoice? It stays accessible under the Archived filter.",
      )
    )
      return;
    rowActionBusyRef.current = true;
    setRowActionBusy(id);
    try {
      await adminFetch(`/admin/invoices/${id}/archive`, {
        method: "POST",
      });
      showToast("Invoice archived");
      load();
      onRefresh();
    } catch (err) {
      showToast(`Archive failed: ${err.message}`, "error");
    } finally {
      rowActionBusyRef.current = false;
      setRowActionBusy(null);
    }
  };
  const handleUnarchive = async (id) => {
    if (rowActionBusyRef.current) return;
    rowActionBusyRef.current = true;
    setRowActionBusy(id);
    try {
      await adminFetch(`/admin/invoices/${id}/unarchive`, {
        method: "POST",
      });
      showToast("Invoice restored");
      load();
      onRefresh();
    } catch (err) {
      showToast(`Restore failed: ${err.message}`, "error");
    } finally {
      rowActionBusyRef.current = false;
      setRowActionBusy(null);
    }
  };
  const toggleSelect = (id) => {
    if (replacementLoadingRef.current) return;
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setSelected(next);
  };
  // Under the Needs-receipt filter the selection target flips from
  // "invoices we can send" to "paid invoices that still owe a receipt".
  const receiptMode = filter === "needs_receipt";
  const invoiceSendableStatuses = new Set([
    "draft",
    "scheduled",
    "sent",
    "viewed",
    "overdue",
  ]);
  const invoiceNonCollectibleStatuses = new Set([
    "paid",
    "prepaid",
    "void",
    "processing",
    "refunded",
    "canceled",
    "cancelled",
  ]);
  const sendableInvoices = receiptMode
    ? invoices.filter((i) => i.status === "paid" && !i.receipt_sent_at)
    : invoices.filter((i) => isBatchSendSelectableInvoice(i, invoiceSendableStatuses));
  const selectAllSendable = () => {
    if (replacementLoadingRef.current) return;
    setSelected(
      new Set(sendableInvoices.slice(0, BATCH_SEND_MAX).map((i) => i.id)),
    );
  };
  const clearSelection = () => setSelected(new Set());
  const handleBatchSend = async () => {
    if (batchSendingRef.current || replacementLoadingRef.current) return;
    const ids = Array.from(selected);
    if (ids.length === 0) return;
    const noun = receiptMode ? "receipt" : "invoice";
    if (ids.length > BATCH_SEND_MAX) {
      showToast(`Pick at most ${BATCH_SEND_MAX} ${noun}s per batch`, "error");
      return;
    }
    // Rows on screen, so one opened from a link counts too. A paid row is picked for its receipt.
    const resendIds = rows
      .filter((i) => selected.has(i.id) && i.status !== "paid" && !isFirstDeliveryRow(i))
      .map((i) => i.id);
    if (
      !confirm(
        `Send ${ids.length} ${noun}${ids.length === 1 ? "" : "s"} via SMS + email?` +
          (resendIds.length ? `\n\n${resendIds.length} already went out and will be sent again.` : ""),
      )
    )
      return;
    batchSendingRef.current = true;
    setBatchSending(true);
    try {
      const endpoint = receiptMode
        ? "/admin/invoices/batch/send-receipts"
        : "/admin/invoices/batch/send";
      const result = await adminFetch(endpoint, {
        method: "POST",
        // Only the rows named above may go out again: this list can be hours old.
        body: JSON.stringify({ invoiceIds: ids, resendIds }),
      });
      showToast(
        batchSendToast(result, noun),
        result.failed_count || result.held_count ? "error" : "ok",
      );
      clearSelection();
      load();
      onRefresh();
    } catch (err) {
      showToast(`Batch send failed: ${err.message}`, "error");
    } finally {
      batchSendingRef.current = false;
      setBatchSending(false);
    }
  };
  const handleCopyPayLink = async (inv) => {
    try {
      await navigator.clipboard.writeText(
        `${window.location.origin}/pay/${inv.token}`,
      );
      showToast("Pay link copied");
    } catch {
      showToast("Could not copy the pay link", "error");
    }
  };
  const handleTapToPay = async (inv) => {
    if (tapToPayInFlightRef.current) return;
    tapToPayInFlightRef.current = true;
    setTapToPayInvoiceId(inv.id);
    try {
      const outcome = await launchTapToPay(inv.id);
      if (outcome?.status === "succeeded") {
        showToast("Payment collected");
        // Stripe's webhook marks the invoice paid a
        // moment after the tap: read the list now
        // and once more after it lands.
        load();
        onRefresh();
        setTimeout(() => {
          load();
          onRefresh();
        }, 4000);
      } else if (outcome?.status === "failed") {
        showToast(
          `Tap to Pay failed: ${outcome.message || "try again"}`,
          "error",
        );
      }
    } catch (e) {
      showToast(`Tap to Pay failed: ${e.message}`, "error");
    } finally {
      tapToPayInFlightRef.current = false;
      setTapToPayInvoiceId(null);
    }
  };

  // Derive display status: overdue when unpaid + past due
  const getDisplayStatus = (inv) => {
    const terminalLabels = {
      paid: "Paid",
      prepaid: "Prepaid",
      void: "Void",
      processing: "Processing",
      refunded: "Refunded",
      canceled: "Canceled",
      cancelled: "Canceled",
    };
    const terminalLabel = terminalLabels[inv.status];
    if (terminalLabel) {
      return {
        key: inv.status === "cancelled" ? "canceled" : inv.status,
        label: terminalLabel,
        color: "#52525B",
      };
    }
    if (isInvoiceChemicalReviewHold(inv)) {
      return {
        key: "chemical_review_hold",
        label: "Review hold",
        color: "#C8312F",
      };
    }
    if (inv.status === "scheduled") {
      // A recovered crashed-send claim is parked here with NO send date
      // (delivery unverified — the cron must not retry it). Without its own
      // signal it would read as an ordinary "Scheduled" invoice forever.
      if (inv.scheduled_send_error && !inv.scheduled_send_at)
        return {
          key: "send_review",
          label: "Needs review",
          color: "#C8312F",
        };
      // The send cron stops retrying after 5 attempts — without this the
      // invoice would sit as "Scheduled" forever with no visible signal.
      if (inv.scheduled_send_error && Number(inv.scheduled_send_attempts) >= 5)
        return {
          key: "send_failed",
          label: "Send failed",
          color: "#C8312F",
        };
      return {
        key: "scheduled",
        label: "Scheduled",
        color: "#52525B",
      };
    }
    if (inv.status === "sending")
      return {
        key: "sending",
        label: "Sending",
        color: "#52525B",
      };
    if (inv.status === "draft")
      return {
        key: "draft",
        label: "Draft",
        color: "#52525B",
      };
    // ET wall-clock, like the server's list filter — the old browser-local
    // check flipped rows a day early/late for anyone outside ET.
    if (isInvoiceDueDateOverdue(inv.due_date))
      return {
        key: "overdue",
        label: "Overdue",
        color: "#C8312F",
      };
    if (inv.status === "overdue")
      return {
        key: "overdue",
        label: "Overdue",
        color: "#C8312F",
      };
    if (inv.status === "viewed")
      return {
        key: "viewed",
        label: "Viewed",
        color: "#18181B",
      };
    return {
      key: "sent",
      label: "Sent",
      color: "#18181B",
    };
  };
  const rows =
    deepLinkedInvoice &&
    !invoices.some((inv) => String(inv.id) === String(deepLinkedInvoice.id))
      ? [deepLinkedInvoice, ...invoices]
      : invoices;

  // Group by day — date header matches "Saturday, April 18, 2026"
  const groups = [];
  const groupMap = new Map();
  for (const inv of rows) {
    const d = invoiceListRowDate(inv);
    const key = d ? etDateString(d) : "unknown";
    if (!groupMap.has(key)) {
      const label = d
        ? formatETDate(d, {
            weekday: "long",
            month: "long",
            day: "numeric",
            year: "numeric",
          })
        : "Unknown date";
      const g = {
        key,
        label,
        items: [],
      };
      groupMap.set(key, g);
      groups.push(g);
    }
    groupMap.get(key).items.push(inv);
  }
  const handleStatusFilterChange = (value) => { setFilter(value); resetListPage(); };
  const handleDatePeriodChange = (value) => { setDatePeriod(value); resetListPage(); };
  const handleSortChange = (value) => { setSort(value); resetListPage(); };
  const clearInvoiceFilters = () => { setFilter("all"); setDatePeriod("all"); resetListPage(); };
  const canResetTableControls = [
    Boolean(query),
    filter !== "all",
    datePeriod !== "all",
    sort !== "newest",
    Boolean(customerFilterId),
  ].includes(true);
  return (
    <div>
      {isMobile ? (
        <div className="space-y-3 pb-3">
          <MobileListFilters searchLabel="Search invoices" searchId="admin-invoice-search" searchName="admin_invoice_search"
            search={query} onSearchChange={handleQueryChange} disabled={batchSending}
            activeFilterCount={Number(filter !== "all") + Number(datePeriod !== "all")} onClearFilters={clearInvoiceFilters}>
            <InvoiceFilter label="Status" value={filter} onChange={handleStatusFilterChange} options={INVOICE_STATUS_FILTERS} />
            <InvoiceFilter label="Date" value={datePeriod} onChange={handleDatePeriodChange} options={INVOICE_DATE_FILTERS} />
            <InvoiceFilter label="Sort" value={sort} onChange={handleSortChange} options={INVOICE_SORT_OPTIONS} />
          </MobileListFilters>
          <SelectSendableButton count={sendableInvoices.length} receiptMode={receiptMode}
            disabled={listControlsDisabled} onClick={selectAllSendable} />
        </div>
      ) : (
        <>
      <div hidden={!tableControlsEnabled}>
        <fieldset
          disabled={batchSending}
          className="m-0 min-w-0 border-0 p-0 pb-4"
        >
          <TableToolbar
            label="Invoices"
            search={query}
            onSearchChange={handleQueryChange}
            searchPlaceholder="Search invoices"
            onReset={() => {
              setQuery("");
              // Clear committed search immediately, not after its debounce.
              setDebouncedQuery("");
              setFilter("all");
              setDatePeriod("all");
              setSort("newest");
              resetListPage();
              setListReloadKey((key) => key + 1);
              if (customerFilterId) clearCustomerFilter();
            }}
            canReset={canResetTableControls}
          >
            <InvoiceFilter label="Status" value={filter} onChange={handleStatusFilterChange} options={INVOICE_STATUS_FILTERS} />
            <InvoiceFilter label="Date" value={datePeriod} onChange={handleDatePeriodChange} options={INVOICE_DATE_FILTERS} />
            <InvoiceFilter label="Sort" value={sort} onChange={handleSortChange} options={INVOICE_SORT_OPTIONS} />
            <SelectSendableButton
              count={sendableInvoices.length}
              receiptMode={receiptMode}
              disabled={listControlsDisabled}
              onClick={selectAllSendable}
            />
          </TableToolbar>
        </fieldset>
        <div className="mt-3 flex">
          <InvoiceSummaryStats stats={stats} isMobile={isMobile} />
        </div>
      </div>
      {/* Search */}
      <div
        hidden={tableControlsEnabled}
        style={{
          padding: "4px 0 12px",
        }}
      >
        {" "}
        <div
          style={{
            position: "relative",
          }}
        >
          {" "}
          <Field className="min-w-0" label="Search invoices">
            <Input
              id="admin-invoice-search"
              name="admin_invoice_search"
              value={query}
              disabled={batchSending}
              onChange={(event) => handleQueryChange(event.target.value)}
              placeholder="Search"
              style={{
                width: "100%",
                boxSizing: "border-box",
              }}
            />
          </Field>{" "}
        </div>{" "}
      </div>
        </>
      )}
      {customerFilterId && (
        <div
          style={{
            margin: isMobile ? "0 16px 12px" : "0 0 12px",
            padding: "10px 12px",
            border: "1px solid #E4E4E7",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
          }}
          className="rounded-md bg-white text-ui-body"
        >
          <span>Customer invoices only</span>
          <Button
            type="button"
            onClick={clearCustomerFilter}
            disabled={batchSending}
            aria-label="Clear customer invoice filter"
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
          >
            Show all
          </Button>
        </div>
      )}
      {/* The visibility wrapper must not carry display:flex, which overrides hidden. */}
      {!isMobile && (
      <div hidden={tableControlsEnabled}>
      <div
        style={{
          display: "flex",
          gap: 10,
          padding: "4px 0 16px",
          alignItems: "flex-end",
          flexWrap: "wrap",
        }}
      >
        {" "}
        <InvoiceFilter label="Filter" disabled={batchSending} value={filter} onChange={handleStatusFilterChange} options={INVOICE_STATUS_FILTERS} />{" "}
        <InvoiceFilter label="Date" disabled={batchSending} value={datePeriod} onChange={handleDatePeriodChange} options={INVOICE_DATE_FILTERS} />{" "}
        <InvoiceFilter label="Sort" disabled={batchSending} value={sort} onChange={handleSortChange} options={INVOICE_SORT_OPTIONS} />
        <SelectSendableButton
          count={sendableInvoices.length}
          receiptMode={receiptMode}
          disabled={listControlsDisabled}
          onClick={selectAllSendable}
        />
        <InvoiceSummaryStats stats={stats} isMobile={isMobile} />
      </div>
      </div>
      )}
      {/* List */}
      {deepLinkError && (
        <ActionFeedback
          error
          onRetry={() => setDeepLinkAttempt((attempt) => attempt + 1)}
          className="mb-4"
        >
          {deepLinkError}
        </ActionFeedback>
      )}
      {listLoading && rows.length > 0 && (
        <ActionFeedback className="mb-4">Refreshing invoices…</ActionFeedback>
      )}
      {listError && rows.length > 0 && (
        <ActionFeedback error onRetry={() => load()} className="mb-4">
          Could not load the invoice list.
        </ActionFeedback>
      )}
      {rows.length === 0 ? (
        <div
          style={{
            padding: 48,
            textAlign: "center",
          }}
          className={cn(
            listError ? "text-alert-fg" : "text-ink-secondary",
            "text-ui-field min-h-[240px] box-border",
          )}
        >
          {listError ? (
            <>
              <div role="alert">Could not load invoices</div>
              <Button
                type="button"
                onClick={() => load()}
                style={{
                  marginTop: 12,
                }}
                variant={"secondary"}
                onClickCapture={(event) =>
                  event.currentTarget.focus({
                    preventScroll: true,
                  })
                }
                className="min-w-11"
              >
                Retry
              </Button>
            </>
          ) : listLoading ? (
            "Loading invoices…"
          ) : (
            <InvoiceEmptyResults isMobile={isMobile} query={query} filter={filter} datePeriod={datePeriod}
              disabled={batchSending} onClearSearch={() => handleQueryChange("")} onClearFilters={clearInvoiceFilters} />
          )}
        </div>
      ) : (
        <div
          style={{
            borderTop: "1px solid #E4E4E7",
            borderBottom: "1px solid #E4E4E7",
          }}
          className="bg-white"
        >
          {groups.map((g) => (
            <div key={g.key}>
              {" "}
              <div
                style={{
                  padding: isMobile ? "16px 16px 10px" : "16px 18px 10px",
                  borderBottom: "1px solid #E4E4E7",
                }}
                className="text-ui-field font-medium text-zinc-900"
              >
                {g.label}
              </div>
              {g.items.map((inv) => {
                // Every row reserves the checkbox column once any sibling can
                // select, so names line up regardless of status.
                const anyRowSelectable = g.items.some((row) =>
                  receiptMode
                    ? row.status === "paid" && !row.receipt_sent_at
                    : isBatchSendSelectableInvoice(row, invoiceSendableStatuses),
                );
                const lineItems =
                  typeof inv.line_items === "string"
                    ? JSON.parse(inv.line_items)
                    : inv.line_items || [];
                const canSelect = receiptMode
                  ? inv.status === "paid" && !inv.receipt_sent_at
                  : isBatchSendSelectableInvoice(inv, invoiceSendableStatuses);
                const isSelected = selected.has(inv.id);
                const display = getDisplayStatus(inv);
                const isOpen = expanded === inv.id;
                const cardOnFile =
                  inv.card_on_file && inv.card_on_file.last_four
                    ? inv.card_on_file
                    : null;
                const canCollect = !invoiceNonCollectibleStatuses.has(
                  inv.status,
                );
                const depositApplied = invoiceDepositCreditTotal(lineItems);
                const payerActions = invoicePayerActions(inv, canCollect, isAdminUser, cardOnFile);
                return (
                  <div
                    key={inv.id}
                    style={{
                      borderBottom: "1px solid #E4E4E7",
                    }}
                  >
                    {" "}
                    <div className="flex items-center gap-3 px-4 py-3">
                      {canSelect ? (
                        <Checkbox
                          id={`invoice-row-select-${inv.id}`}
                          disabled={listControlsDisabled}
                          name="invoice_row_select"
                          checked={isSelected}
                          onChange={() => toggleSelect(inv.id)}
                          onClick={(e) => e.stopPropagation()}
                          aria-label={`Select invoice ${inv.invoice_number}`}
                          label={
                            <span className="sr-only">
                              Select invoice {inv.invoice_number}
                            </span>
                          }
                        />
                      ) : anyRowSelectable ? (
                        <span
                          aria-hidden
                          style={{
                            width: 18,
                            height: 18,
                            flexShrink: 0,
                          }}
                        />
                      ) : null}
                      <Button
                        onClick={() => toggleExpanded(inv.id)}
                        onClickCapture={(event) =>
                          event.currentTarget.focus({
                            preventScroll: true,
                          })
                        }
                        variant="ghost"
                        className="min-w-0 flex-1 justify-start text-left whitespace-normal"
                        aria-expanded={isOpen}
                        aria-controls={`invoice-detail-${inv.id}`}
                      >
                        <div
                          style={{
                            flex: 1,
                            minWidth: 0,
                          }}
                        >
                          {" "}
                          <div
                            style={{
                              lineHeight: 1.25,
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                            }}
                            className="text-ui-field font-medium text-zinc-900"
                          >
                            {inv.first_name} {inv.last_name}
                          </div>{" "}
                          <div
                            style={{
                              marginTop: 4,
                            }}
                            className="text-ui-body text-ink-secondary"
                          >
                            #{inv.invoice_number}
                          </div>{" "}
                          {isMobile &&
                            isAdminUser &&
                            invoicePaidSoFar(inv) > 0 && (
                              <div
                                data-testid="invoice-row-part-payment"
                                style={{
                                  marginTop: 4,
                                }}
                                className="text-ui-body text-ink-secondary"
                              >
                                Paid so far ${invoicePaidSoFar(inv).toFixed(2)}{" "}
                                · ${invoiceStillOwed(inv).toFixed(2)} owed
                              </div>
                            )}
                        </div>{" "}
                        <div
                          style={{
                            textAlign: "right",
                          }}
                        >
                          {" "}
                          <div className="text-ui-field font-medium text-zinc-900">
                            ${parseFloat(inv.total).toFixed(2)}
                          </div>{" "}
                          {!isMobile &&
                            isAdminUser &&
                            invoicePaidSoFar(inv) > 0 && (
                            <div
                              data-testid="invoice-row-part-payment"
                              style={{
                                marginTop: 4,
                              }}
                              className="text-ui-body text-ink-secondary"
                            >
                              Paid so far ${invoicePaidSoFar(inv).toFixed(2)} · $
                              {invoiceStillOwed(inv).toFixed(2)} owed
                            </div>
                          )}{" "}
                          <div
                            style={{
                              color: display.color,
                              marginTop: 4,
                            }}
                            className="text-ui-body font-medium"
                          >
                            {display.label}
                          </div>{" "}
                        </div>{" "}
                        <span
                          aria-hidden
                          style={{
                            marginLeft: 4,
                            transform: isOpen ? "rotate(90deg)" : "none",
                            transition: "transform .15s",
                          }}
                          className="text-ink-secondary text-18"
                        >
                          ›
                        </span>{" "}
                      </Button>
                    </div>
                    {isOpen && (
                      <div
                        id={`invoice-detail-${inv.id}`}
                        style={{
                          padding: isMobile ? "0 16px 18px" : "0 18px 18px",
                          borderTop: "1px solid #E4E4E7",
                        }}
                        className="bg-zinc-50"
                      >
                        {" "}
                        <div
                          style={{
                            display: "flex",
                            flexWrap: "wrap",
                            gap: 12,
                            padding: "14px 0",
                          }}
                          className="text-ui-body text-ink-secondary"
                        >
                          {" "}
                          <span>
                            {inv.title ||
                              lineItems[0]?.description ||
                              "Service"}
                          </span>
                          {inv.waveguard_tier && (
                            <Badge className="max-w-full whitespace-normal">
                              {inv.waveguard_tier}
                            </Badge>
                          )}
                          {annualPrepayInvoiceLabel(inv) && (
                            <Badge className="max-w-full whitespace-normal">
                              {annualPrepayInvoiceLabel(inv)}
                              {inv.annual_prepay_term_end
                                ? ` · through ${formatInvoiceDate(inv.annual_prepay_term_end)}`
                                : ""}
                            </Badge>
                          )}
                          {depositApplied > 0 && (
                            <Badge className="max-w-full whitespace-normal">
                              ${depositApplied.toFixed(2)} deposit applied
                            </Badge>
                          )}
                          {cardOnFile && canCollect && (
                            <span>
                              Card {cardOnFile.brand || "Card"} •
                              {cardOnFile.last_four} on file
                            </span>
                          )}
                          {inv.active_payment_plan && (
                            <Badge className="max-w-full whitespace-normal">
                              Plan $
                              {Number(
                                inv.active_payment_plan.payment_amount || 0,
                              ).toFixed(2)}{" "}
                              {inv.active_payment_plan.payment_frequency}
                            </Badge>
                          )}
                        </div>{" "}
                        <InvoiceTimeline invoice={inv} canCollect={canCollect} isAdmin={isAdminUser} onReleased={load} showToast={showToast} />{" "}
                        {/* Mounted only for the expanded row so attachment fetches stay lazy. */}
                        <InvoiceAttachmentsPanel
                          invoiceId={inv.id}
                          showToast={showToast}
                          isMobile={isMobile}
                        />
                        <div
                          style={{
                            display: "flex",
                            gap: 8,
                            flexWrap: "wrap",
                          }}
                        >
                          {payerActions.canSendInitial && (
                            <Button
                              onClick={() => handleSend(inv)}
                              title="Send invoice via SMS + email"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Send
                            </Button>
                          )}
                          {(inv.status === "draft" ||
                            inv.status === "scheduled" ||
                            inv.status === "sent" ||
                            inv.status === "viewed" ||
                            inv.status === "overdue") &&
                            !inv.stripe_payment_intent_id &&
                            !inv.active_payment_plan &&
                            !inv.annual_prepay_term_id && (
                              <Button
                                onClick={() => onEdit?.(inv)}
                                title={
                                  inv.status === "draft" ||
                                  inv.status === "scheduled"
                                    ? "Edit line items, notes, and due date before sending"
                                    : "Edit line items, notes, and due date — resend after saving so the customer sees the new version"
                                }
                                variant={"secondary"}
                                onClickCapture={(event) =>
                                  event.currentTarget.focus({
                                    preventScroll: true,
                                  })
                                }
                                className="min-w-11"
                              >
                                Edit
                              </Button>
                            )}
                          {payerActions.canResend && (
                            <Button
                              onClick={() => handleSend(inv)}
                              title="Resend invoice via SMS + email"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Resend
                            </Button>
                          )}
                          {payerActions.copyPayLink && (
                            <Button
                              onClick={() => handleCopyPayLink(inv)}
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Copy link
                            </Button>
                          )}
                          {payerActions.tapToPay && (
                            <Button
                              onClick={() => handleTapToPay(inv)}
                              disabled={tapToPayInvoiceId !== null}
                              loading={tapToPayInvoiceId === inv.id}
                              title="Open Waves Tech app to tap customer's card/phone"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Charge in person
                            </Button>
                          )}
                          {/* Payer-billed invoices collect from the payer's AP
                              inbox — the saved card belongs to the homeowner,
                              so the charge endpoint rejects them. */}
                          {payerActions.chargeSavedCard && (
                              <Button
                                onClick={() => setCardOnFileInvoice(inv)}
                                title="Charge the customer's saved card or bank on file — collects now, no send needed"
                                variant={"secondary"}
                                onClickCapture={(event) =>
                                  event.currentTarget.focus({
                                    preventScroll: true,
                                  })
                                }
                                className="min-w-11"
                              >
                                Charge card on file
                              </Button>
                            )}
                          {payerActions.statementLink && (
                            <Link
                              to={`/admin/payers?payer=${encodeURIComponent(inv.payer_id)}`}
                              title="Billed on the payer's monthly statement — record the payment there"
                              style={{
                                textDecoration: "none",
                                display: "inline-flex",
                                alignItems: "center",
                              }}
                              className={cn(
                                buttonStyles({
                                  variant: "secondary",
                                  density: "comfortable",
                                }),
                              )}
                            >
                              Record payment on the payer statement
                            </Link>
                          )}
                          {payerActions.addPayment && (
                            <Button
                              onClick={() => setPaymentModalInvoice(inv)}
                              title="Record cash, check, Zelle, Venmo, or PayPal payment and close the invoice"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Add payment
                            </Button>
                          )}
                          {payerActions.applyCredit && (
                            <Button
                              onClick={() => setApplyCreditInvoice(inv)}
                              title="Apply the customer's account credit — covers the invoice and marks it prepaid"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Apply credit
                            </Button>
                          )}
                          {payerActions.paymentPlan &&
                            !inv.active_payment_plan && (
                            <Button
                              onClick={() => setPaymentPlanModalInvoice(inv)}
                              title="Create a payment plan and send the confirmation email"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Payment plan
                            </Button>
                          )}
                          {isAdminUser && inv.active_payment_plan && (
                            <Button
                              onClick={() =>
                                handleCancelPaymentPlan(
                                  inv.id,
                                  inv.active_payment_plan.id,
                                )
                              }
                              disabled={cancellingPlanInvoiceId === inv.id}
                              title="Cancel the active payment plan — the invoice reopens for normal collection and editing"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              {cancellingPlanInvoiceId === inv.id
                                ? "Cancelling…"
                                : "Cancel plan"}
                            </Button>
                          )}
                          {inv.status !== "void" && (
                            <Button
                              onClick={() => setAnnualPrepayModalInvoice(inv)}
                              title="Flag this invoice as a full-year prepayment — adds the coverage banner to the customer's invoice"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              {inv.annual_prepay_term_id
                                ? "Annual prepay ✓"
                                : "Annual prepay"}
                            </Button>
                          )}
                          {inv.status !== "void" && inv.token && (
                            <a
                              href={
                                inv.status === "paid"
                                  ? `${API_BASE}/receipt/${inv.token}/pdf`
                                  : `${API_BASE}/pay/${inv.token}/invoice.pdf`
                              }
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{
                                textDecoration: "none",
                                display: "inline-flex",
                                alignItems: "center",
                              }}
                              title={
                                inv.status === "paid"
                                  ? "Download the receipt PDF"
                                  : "Download the invoice PDF"
                              }
                              className={cn(
                                buttonStyles({
                                  variant: "secondary",
                                  density: "comfortable",
                                }),
                              )}
                            >
                              Download PDF
                            </a>
                          )}
                          {canCollect && (
                            <Button
                              onClick={() => handleVoid(inv.id)}
                              disabled={rowActionBusy === inv.id}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                              variant="danger"
                            >
                              Void
                            </Button>
                          )}
                          {inv.status === "prepaid" && (
                            <Button
                              onClick={() => handleReversePrepaid(inv.id)}
                              disabled={reversingId !== null}
                              title="Return the applied account credit to the customer and reopen this invoice"
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                              variant="danger"
                            >
                              Reverse prepaid
                            </Button>
                          )}
                          {isAdminUser && undoPaymentEnabled && offersUndoPayment(inv) && (
                            <Button
                              onClick={() => setUndoPaymentInvoice(inv)}
                              title="Reverse this payment if it was recorded today and no receipt or reminder has gone out"
                              variant="secondary"
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Undo payment
                            </Button>
                          )}
                          {isAdminUser && inv.status === "void" && (
                            <Button
                              onClick={() => handleUnvoid(inv.id)}
                              disabled={rowActionBusy === inv.id}
                              title="Restore this voided invoice to an editable draft"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Unvoid
                            </Button>
                          )}
                          {inv.status === "void" && !inv.archived_at && (
                            <Button
                              onClick={() => handleArchive(inv.id)}
                              disabled={rowActionBusy === inv.id}
                              title="Tuck this voided invoice out of the default list"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Archive
                            </Button>
                          )}
                          {inv.archived_at && (
                            <Button
                              onClick={() => handleUnarchive(inv.id)}
                              disabled={rowActionBusy === inv.id}
                              title="Restore to the default list"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Unarchive
                            </Button>
                          )}
                          {sendReceiptEnabled && inv.status === "paid" && (
                            <Button
                              onClick={() => setReceiptModalInvoice(inv)}
                              title={
                                inv.receipt_sent_at
                                  ? "Resend receipt + log another touch"
                                  : "Email + SMS the receipt and close the service"
                              }
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              {inv.receipt_sent_at
                                ? "Resend receipt"
                                : "Send receipt"}
                            </Button>
                          )}
                          {isAdminUser && inv.status !== "void" && (
                            <Button
                              onClick={() => setAddressModalInvoice(inv)}
                              title="Correct the address printed on this invoice and its receipt"
                              variant={"secondary"}
                              onClickCapture={(event) =>
                                event.currentTarget.focus({
                                  preventScroll: true,
                                })
                              }
                              className="min-w-11"
                            >
                              Edit address
                            </Button>
                          )}
                        </div>
                        {canCollect && inv.status !== "draft" && (
                          <FollowupPanel
                            invoiceId={inv.id}
                            showToast={showToast}
                            isMobile={isMobile}
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}

      <div hidden={!tableControlsEnabled}>
        <TablePagination
          label="Invoices"
          page={page}
          totalPages={Math.ceil(total / pageSize)}
          total={total}
          pageSize={pageSize}
          pageSizeOptions={INVOICE_PAGE_SIZE_OPTIONS}
          disabled={listControlsDisabled}
          itemLabel="invoices"
          onPageChange={(nextPage) => {
            setSelected(new Set());
            setPage(nextPage);
            load({ pageNo: nextPage });
          }}
          onPageSizeChange={(nextPageSize) => {
            setPageSize(nextPageSize);
            resetListPage();
          }}
        />
      </div>
      {moreError && (
        <ActionFeedback
          error
          className="mt-4"
          hidden={tableControlsEnabled}
        >
          Could not load more invoices. Use Load more to retry.
        </ActionFeedback>
      )}
      {invoices.length < total && (
        <div
          hidden={tableControlsEnabled}
          style={{
            padding: isMobile ? "18px 16px" : "18px 0",
            textAlign: "center",
          }}
        >
          {" "}
          <Button
            onClick={async () => {
              setLoadingMore(true);
              try {
                await load({
                  append: true,
                  pageNo: page + 1,
                });
              } finally {
                setLoadingMore(false);
              }
            }}
            disabled={loadingMore || listLoading || batchSending}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={loadingMore}
          >
            {`Load more (${invoices.length} of ${total})`}
          </Button>{" "}
        </div>
      )}

      {selected.size > 0 && (
        <div
          style={{
            position: "fixed",
            width: "max-content",
            bottom: isMobile
              ? "calc(72px + env(safe-area-inset-bottom, 0px))"
              : 20,
            left: "50%",
            transform: "translateX(-50%)",
            padding: "12px 20px",
            display: "flex",
            alignItems: "center",
            gap: 14,
            zIndex: 50,
          }}
          className="bg-zinc-900 text-white rounded-md max-w-[calc(100%-2rem)] flex-wrap justify-center"
        >
          {" "}
          <span className="font-medium text-ui-body">
            {selected.size} selected
          </span>{" "}
          <Button
            onClick={handleBatchSend}
            disabled={listControlsDisabled}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={batchSending}
          >
            {receiptMode
              ? `Send ${selected.size} receipt${selected.size === 1 ? "" : "s"}`
              : `Send ${selected.size}`}
          </Button>{" "}
          <Button
            onClick={clearSelection}
            disabled={batchSending}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
          >
            Clear
          </Button>{" "}
        </div>
      )}

      {sendModalInvoice && (
        <SendInvoiceModal
          invoice={sendModalInvoice}
          isMobile={isMobile}
          onClose={() => setSendModalInvoice(null)}
          onSent={(res, requested) => {
            setSendModalInvoice(null);
            const outcome = sendOutcomeMessage(res);
            if (outcome) showToast(`Invoice ${outcome}`);
            else showToast(...invoiceSentToast(res, requested));
            load();
            onRefresh();
          }}
          onError={(msg) => showToast(msg, "error")}
        />
      )}

      {addressModalInvoice && (
        <InvoiceAddressDialog
          invoice={addressModalInvoice}
          onClose={() => setAddressModalInvoice(null)}
          onSaved={() => {
            setAddressModalInvoice(null);
            showToast("Invoice address updated");
            load();
          }}
        />
      )}

      {receiptModalInvoice && (
        <SendReceiptModal
          invoice={receiptModalInvoice}
          isMobile={isMobile}
          onClose={() => setReceiptModalInvoice(null)}
          onSent={() => {
            setReceiptModalInvoice(null);
            showToast("Receipt sent");
            load();
            onRefresh();
          }}
          onPartial={() => {
            load();
            onRefresh();
          }}
          onError={(msg) => showToast(msg, "error")}
        />
      )}

      {paymentModalInvoice && (
        <RecordPaymentModal
          invoice={paymentModalInvoice}
          partialPaymentsEnabled={partialPaymentsEnabled}
          isMobile={isMobile}
          onClose={() => setPaymentModalInvoice(null)}
          onRecorded={(msg, tone) => {
            setPaymentModalInvoice(null);
            showToast(msg, tone);
            load();
            onRefresh();
          }}
          onError={(msg) => showToast(msg, "error")}
        />
      )}

      {undoPaymentInvoice && (
        <UndoPaymentModal
          invoice={undoPaymentInvoice}
          onClose={() => setUndoPaymentInvoice(null)}
          onUndone={(msg) => {
            setUndoPaymentInvoice(null);
            showToast(msg);
            load();
            onRefresh();
          }}
        />
      )}

      {paymentPlanModalInvoice && (
        <PaymentPlanModal
          invoice={paymentPlanModalInvoice}
          isMobile={isMobile}
          onClose={() => setPaymentPlanModalInvoice(null)}
          onCreated={(email) => {
            setPaymentPlanModalInvoice(null);
            showToast(...paymentPlanCreatedToast(email));
            load();
            onRefresh();
          }}
          onError={(msg) => showToast(msg, "error")}
        />
      )}

      {annualPrepayModalInvoice && (
        <AnnualPrepayModal
          invoice={annualPrepayModalInvoice}
          isMobile={isMobile}
          onClose={() => setAnnualPrepayModalInvoice(null)}
          onSaved={(msg) => {
            setAnnualPrepayModalInvoice(null);
            showToast(msg);
            load();
            onRefresh();
          }}
          onError={(msg) => showToast(msg, "error")}
        />
      )}

      {applyCreditInvoice && (
        <ApplyCreditModal
          invoice={applyCreditInvoice}
          isMobile={isMobile}
          onClose={() => setApplyCreditInvoice(null)}
          onApplied={(msg) => {
            setApplyCreditInvoice(null);
            showToast(msg);
            load();
            onRefresh();
          }}
          onError={(msg) => showToast(msg, "error")}
        />
      )}

      {cardOnFileInvoice && (
        <MobileCardOnFileSheet
          presentation="admin"
          desktopVisible
          invoiceId={cardOnFileInvoice.id}
          customerId={cardOnFileInvoice.customer_id}
          customerName={
            `${cardOnFileInvoice.first_name || ""} ${cardOnFileInvoice.last_name || ""}`.trim() ||
            "Customer"
          }
          onClose={() => setCardOnFileInvoice(null)}
          onChargeSuccess={(r) => {
            setCardOnFileInvoice(null);
            if (r?.covered_by_credit) {
              showToast(
                "Account credit covered it — invoice marked prepaid, card not charged",
              );
            } else if (r?.status === "processing") {
              showToast(
                "Bank payment started — invoice will mark paid when it settles",
              );
            } else {
              const brand = r?.brand
                ? r.brand.charAt(0).toUpperCase() +
                  r.brand.slice(1).toLowerCase()
                : "Card";
              showToast(
                `Charged $${Number(r?.amount || 0).toFixed(2)} to ${brand}${r?.last4 ? ` •${r.last4}` : ""} on file`,
              );
            }
            load();
            onRefresh();
          }}
        />
      )}
    </div>
  );
}

// ── Invoice activity timeline ──
// Reconstructed entirely from invoice row columns — no dedicated events table.
// Newest event on top so the current state is the first thing you read.
function buildInvoiceTimeline(inv) {
  const events = [];
  const chemHoldEvent = chemicalReviewTimelineEvent(inv);
  if (chemHoldEvent) {
    events.push(chemHoldEvent);
  } else if (
    inv.status === "scheduled" &&
    !inv.scheduled_send_at &&
    inv.scheduled_send_error
  ) {
    // Parked recovery state: a crashed send claim was released with its
    // send date cleared (delivery unverified, no automatic retry) — the
    // operator has to verify and resend/re-schedule by hand.
    events.push({
      kind: "send_review",
      at: inv.updated_at || inv.created_at,
      label: "Send interrupted — needs review",
      detail: inv.scheduled_send_error,
      color: "#C8312F",
      emphasis: true,
    });
  } else if (inv.status === "scheduled" && inv.scheduled_send_at) {
    const attempts = Number(inv.scheduled_send_attempts) || 0;
    const exhausted = attempts >= 5 && inv.scheduled_send_error;
    events.push({
      kind: "scheduled",
      at: inv.scheduled_send_at,
      label: exhausted
        ? "Scheduled send failed — out of retries"
        : attempts > 0
          ? `Scheduled to send (${attempts} failed attempt${attempts === 1 ? "" : "s"})`
          : "Scheduled to send",
      detail: inv.scheduled_send_error || null,
      color: exhausted ? "#C8312F" : "#52525B",
      emphasis: Boolean(exhausted),
    });
  }
  if (inv.sent_at || inv.sms_sent_at) {
    events.push({
      kind: "sent",
      at: inv.sent_at || inv.sms_sent_at,
      label: "Invoice sent",
      detail: "SMS + email",
      color: "#18181B",
    });
  }
  if (inv.viewed_at) {
    const count = Number(inv.view_count) || 0;
    events.push({
      kind: "viewed",
      at: inv.viewed_at,
      label: "Customer opened the invoice",
      detail: count > 1 ? `${count} total views` : null,
      color: "#18181B",
    });
  }
  const reminderCount = Number(inv.sms_reminder_count) || 0;
  if (inv.last_reminder_at && reminderCount > 0) {
    events.push({
      kind: "reminder",
      at: inv.last_reminder_at,
      label:
        reminderCount === 1
          ? "Reminder sent"
          : `Reminder sent (${reminderCount} total)`,
      color: "#52525B",
    });
  }
  if (inv.paid_at) {
    // Stripe payments carry card_brand / card_last_four; manual payments
    // (cash/check/zelle/venmo/paypal/other) carry payment_method + payment_reference.
    const MANUAL_LABELS = {
      cash: "Cash",
      check: "Check",
      zelle: "Zelle",
      venmo: "Venmo",
      paypal: "PayPal",
      other: "Other",
    };
    let method = null;
    if (inv.card_brand) {
      method = [inv.card_brand, inv.card_last_four ? `•${inv.card_last_four}` : null].filter(Boolean).join(" ");
    } else if (inv.payment_method) {
      const label = MANUAL_LABELS[inv.payment_method];
      method = label
        ? [label, inv.payment_reference ? `· ${inv.payment_reference}` : null, inv.payment_recorded_by ? `· logged by ${inv.payment_recorded_by}` : null].filter(Boolean).join(" ")
        : inv.payment_method;
    }
    events.push({
      kind: "paid",
      at: inv.paid_at,
      label: `Paid $${parseFloat(inv.total).toFixed(2)}`,
      detail: method || null,
      color: "#52525B",
      emphasis: true,
    });
  }
  if (inv.receipt_sent_at) {
    events.push({
      kind: "receipt",
      at: inv.receipt_sent_at,
      label: "Receipt sent",
      detail: inv.receipt_memo ? `“${inv.receipt_memo}”` : null,
      color: "#52525B",
    });
  }
  if (inv.status === "void") {
    events.push({
      kind: "void",
      at: inv.updated_at,
      label: "Voided",
      color: "#52525B",
    });
  }
  if (inv.archived_at) {
    events.push({
      kind: "archived",
      at: inv.archived_at,
      label: "Archived",
      color: "#52525B",
    });
  }
  return events.sort((a, b) => new Date(b.at) - new Date(a.at));
}
export function formatTimelineWhen(iso, now = new Date()) {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const dayKey = etDateString(d);
  const todayKey = etDateString(now);
  const timeStr = formatETTime(d);
  if (dayKey === todayKey) return `Today at ${timeStr}`;
  if (dayKey === etDateString(addETDays(now, -1)))
    return `Yesterday at ${timeStr}`;
  const sameYear = dayKey.slice(0, 4) === todayKey.slice(0, 4);
  return sameYear
    ? formatETDateTime(d, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : formatETDate(d, {
        month: "short",
        day: "numeric",
        year: "numeric",
      });
}
function InvoiceTimeline({ invoice, canCollect, isAdmin, onReleased, showToast }) {
  const events = buildInvoiceTimeline(invoice);
  return (
    <>
      <ChemicalReviewHoldBanner invoice={invoice} canCollect={canCollect} isAdmin={isAdmin} onReleased={onReleased} showToast={showToast} />
      {events.length > 0 && (
        <div style={{ margin: "4px 0 16px", paddingTop: 12 }} className="border-0 border-t border-solid border-zinc-200">
      <div style={{ marginBottom: 12 }} className="text-ui-body font-medium text-ink-secondary">
        Activity
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        {events.map((e, i) => (
          <div key={`${e.kind}-${i}`} style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
            <div style={{ width: 8, height: 8, marginTop: 6, flexShrink: 0 }} className={cn("rounded-full", e.color === "#C8312F" ? "bg-alert-fg" : e.color === "#18181B" ? "bg-zinc-900" : "bg-zinc-500")} />
            <div
              style={{
                flex: 1,
                minWidth: 0,
              }}
            >
              {" "}
              <div
                style={{
                  lineHeight: 1.3,
                }}
                className={cn("text-ui-body", "text-zinc-900", "font-medium")}
              >
                {e.label}
              </div>
              {e.detail && (
                <div
                  style={{
                    marginTop: 2,
                    lineHeight: 1.35,
                    wordBreak: "break-word",
                  }}
                  className="text-ui-body text-ink-secondary"
                >
                  {e.detail}
                </div>
              )}
              <div
                style={{
                  marginTop: 2,
                }}
                className="text-ui-body text-ink-secondary"
              >
                {formatTimelineWhen(e.at)}
              </div>{" "}
            </div>{" "}
          </div>
        ))}
      </div>{" "}
    </div>
      )}
    </>
  );
}
function InvoiceAttachmentsPanel({ invoiceId, showToast, isMobile }) {
  const uploadingRef = useRef(false);
  const deletingIdRef = useRef(false);
  const [attachments, setAttachments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState("");
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const fileRef = useRef(null);
  const helpId = `invoice-attachments-${invoiceId}-help`;
  const statusId = `invoice-attachments-${invoiceId}-status`;
  const load = useCallback(async () => {
    setLoading(true);
    setReadError("");
    try {
      const data = await adminFetch(`/admin/invoices/${invoiceId}/attachments`);
      setAttachments(data.attachments || []);
    } catch (err) {
      setReadError(`Attachments failed to load: ${err.message}`);
    } finally {
      setLoading(false);
    }
  }, [invoiceId]);
  useEffect(() => {
    load();
  }, [load]);
  const handleFiles = async (event) => {
    if (uploadingRef.current) return;
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (!files.length || uploading) return;
    const validation = validateAttachmentFiles(attachments, files);
    if (validation) {
      showToast(validation, "error");
      return;
    }
    uploadingRef.current = true;
    setUploading(true);
    try {
      await uploadInvoiceAttachments(invoiceId, files);
      showToast(
        `${files.length} attachment${files.length === 1 ? "" : "s"} uploaded`,
      );
      await load();
    } catch (err) {
      showToast(`Attachment upload failed: ${err.message}`, "error");
    } finally {
      uploadingRef.current = false;
      setUploading(false);
    }
  };
  const openAttachment = async (attachment) => {
    // Safari blocks a tab opened after a wait, so it opens during the tap.
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    try {
      const { url } = await adminFetch(
        `/admin/invoices/${invoiceId}/attachments/${attachment.id}/url`,
      );
      if (tab) tab.location.assign(url);
      else window.open(url, "_blank", "noopener,noreferrer");
    } catch (err) {
      tab?.close();
      showToast(`Attachment open failed: ${err.message}`, "error");
    }
  };
  const deleteAttachment = async (attachment) => {
    if (deletingIdRef.current) return;
    if (!confirm(`Remove ${attachment.file_name}?`)) return;
    deletingIdRef.current = true;
    setDeletingId(attachment.id);
    try {
      await adminFetch(
        `/admin/invoices/${invoiceId}/attachments/${attachment.id}`,
        {
          method: "DELETE",
        },
      );
      showToast("Attachment removed");
      await load();
    } catch (err) {
      showToast(`Attachment delete failed: ${err.message}`, "error");
    } finally {
      deletingIdRef.current = false;
      setDeletingId(null);
    }
  };
  const canAdd = canAddInvoiceAttachments(attachments);
  if (readError)
    return (
      <ActionFeedback error onRetry={load} className="my-4">
        {readError}
      </ActionFeedback>
    );
  return (
    <div
      style={{
        margin: "4px 0 16px",
        paddingTop: 12,
      }}
      className="border-0 border-t border-solid border-zinc-200"
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          gap: 10,
          marginBottom: 10,
          flexWrap: "wrap",
        }}
      >
        <div
          style={{
            minWidth: 0,
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              marginBottom: 4,
            }}
            className="text-ui-body font-medium text-ink-secondary"
          >
            <Paperclip size={13} strokeWidth={2.2} />
            Attachments
          </div>
          <div
            id={helpId}
            style={{
              lineHeight: 1.4,
            }}
            className="text-ui-body text-ink-secondary"
          >
            {ATTACHMENT_HELP_TEXT}
            <br />
            {ATTACHMENT_VISIBILITY_TEXT}
          </div>
        </div>
        <input
          id={`invoice-attachments-${invoiceId}`}
          name="invoice_attachments"
          ref={fileRef}
          type="file"
          multiple
          accept={ATTACHMENT_ACCEPT}
          onChange={handleFiles}
          aria-describedby={`${helpId} ${statusId}`}
          style={{
            display: "none",
          }}
        />
        <Button
          type="button"
          onClick={() => fileRef.current?.click()}
          disabled={!canAdd || uploading}
          aria-describedby={`${helpId} ${statusId}`}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
          variant={"secondary"}
          onClickCapture={(event) =>
            event.currentTarget.focus({
              preventScroll: true,
            })
          }
          className="min-w-11"
          loading={uploading}
        >
          <Upload size={14} strokeWidth={2.2} />
          {"Add files"}
        </Button>
      </div>

      {loading ? (
        <div
          id={statusId}
          role="status"
          aria-live="polite"
          className="text-ui-body text-ink-secondary"
        >
          Loading attachments...
        </div>
      ) : attachments.length === 0 ? (
        <div
          id={statusId}
          role="status"
          aria-live="polite"
          className="text-ui-body text-ink-secondary"
        >
          No files attached.
        </div>
      ) : (
        <div
          style={{
            display: "grid",
            gap: 8,
          }}
        >
          {attachments.map((attachment) => (
            <div
              key={attachment.id}
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(0, 1fr) auto auto",
                alignItems: "center",
                gap: 8,
                padding: "9px 10px",
                border: "1px solid #E4E4E7",
              }}
              className="rounded-md bg-white"
            >
              <Button
                type="button"
                onClick={() => openAttachment(attachment)}
                variant={"secondary"}
                onClickCapture={(event) =>
                  event.currentTarget.focus({
                    preventScroll: true,
                  })
                }
                className="flex min-w-11 items-center gap-2 text-left"
              >
                <FileText size={15} strokeWidth={2.1} />
                <span
                  style={{
                    minWidth: 0,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                  className="text-ui-body font-medium"
                >
                  {attachment.file_name}
                </span>
              </Button>
              <span
                style={{
                  whiteSpace: "nowrap",
                }}
                className="text-ui-body text-ink-secondary"
              >
                {formatFileSize(attachment.file_size_bytes)}
              </span>
              <div
                style={{
                  display: "flex",
                  gap: 4,
                }}
              >
                <Button
                  type="button"
                  onClick={() => openAttachment(attachment)}
                  aria-label={`Open ${attachment.file_name}`}
                  style={{
                    width: 32,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  variant={"secondary"}
                  onClickCapture={(event) =>
                    event.currentTarget.focus({
                      preventScroll: true,
                    })
                  }
                  className="min-w-11"
                >
                  <ExternalLink size={15} strokeWidth={2.2} />
                </Button>
                <Button
                  type="button"
                  onClick={() => deleteAttachment(attachment)}
                  disabled={deletingId === attachment.id}
                  aria-label={`Remove ${attachment.file_name}`}
                  style={{
                    width: 32,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                  onClickCapture={(event) =>
                    event.currentTarget.focus({
                      preventScroll: true,
                    })
                  }
                  className="min-w-11"
                  variant="danger"
                >
                  <Trash2 size={15} strokeWidth={2.2} />
                </Button>
              </div>
            </div>
          ))}
          <div
            id={statusId}
            role="status"
            aria-live="polite"
            className="text-ui-body text-ink-secondary"
          >
            {invoiceAttachmentLimitLabel(attachments)}
          </div>
        </div>
      )}
    </div>
  );
}
function contactRoleLabel(role) {
  if (role === "billing_contact") return "Billing recipient";
  if (role === "invoice_override") return "One-time invoice recipient";
  if (role === "service_contact") return "Service contact";
  if (role === "payer") return "Bill-to payer";
  return "Primary customer";
}
function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || "").trim());
}
function DeliveryRow({ label, value, detail, missing }) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "130px 1fr",
        gap: 12,
        alignItems: "start",
        padding: "12px 0",
        borderBottom: "1px solid #E4E4E7",
      }}
    >
      <div className="text-ui-body font-medium text-ink-secondary">{label}</div>
      <div
        style={{
          minWidth: 0,
        }}
      >
        <div
          style={{
            overflowWrap: "anywhere",
          }}
          className={cn(
            "text-ui-body",
            "font-medium",
            missing ? "text-alert-fg" : "text-zinc-900",
          )}
        >
          {value}
        </div>
        {detail && (
          <div
            style={{
              marginTop: 3,
            }}
            className="text-ui-body text-ink-secondary"
          >
            {detail}
          </div>
        )}
      </div>
    </div>
  );
}

// ── Send Invoice Modal ──
// Shows the resolved payment-link recipients before delivery. SMS stays on
// the primary account phone; email can be routed once or saved as billing.
function SendInvoiceModal({
  invoice,
  isMobile,
  onClose,
  onSent,
  onError: reportError,
}) {
  const sendingRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const onError = (message) => {
    setActionError(message);
    reportError(message);
  };
  const [loading, setLoading] = useState(true);
  const [recipients, setRecipients] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [useOverride, setUseOverride] = useState(false);
  const [recipientName, setRecipientName] = useState("");
  const [recipientEmail, setRecipientEmail] = useState("");
  const [saveAsDefault, setSaveAsDefault] = useState(false);
  const [ccInput, setCcInput] = useState("");
  const [sending, setSending] = useState(false);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError("");
    adminFetch(`/admin/invoices/${invoice.id}/recipients`)
      .then((data) => {
        if (!alive) return;
        setRecipients(data);
        setUseOverride(false);
        setRecipientName("");
        setRecipientEmail("");
        setSaveAsDefault(false);
        setCcInput("");
      })
      .catch((err) => {
        if (!alive) return;
        setLoadError(err.message || "Recipient lookup failed");
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [invoice.id]);
  const defaultEmail = recipients?.emailRecipient?.email || "";
  const defaultEmailRole = recipients?.emailRecipient?.role || "primary";
  const smsPhone = recipients?.smsRecipient?.phone || "";
  // The payer's text follows its own email, so a one-time recipient gets none.
  const payerSmsPhone = !useOverride && recipients?.payerSmsPhone;
  const overrideEmail = recipientEmail.trim();
  const overrideValid = !useOverride || isEmailLike(overrideEmail);
  const emailChannel = useOverride ? overrideValid : !!defaultEmail;
  const sendWithServerRecipients = !!loadError && !useOverride;
  // One CC address for the invoice email; only offered when an email goes out.
  const ccOffered = emailChannel && !loadError;
  const ccEmail = ccOffered ? ccInput.trim() : "";
  const ccValid = !ccEmail || isEmailLike(ccEmail);
  const canSend =
    !loading &&
    !sending &&
    (sendWithServerRecipients || emailChannel || !!smsPhone) &&
    overrideValid &&
    ccValid;
  // Three states, derived from the row alone (third audit P1 #4131: the
  // hold's override must be a caller's EXPLICIT statement, never inferred
  // from status/stamps) — parked wins first since a parked row can also
  // look draft/scheduled-undelivered:
  //   - parked: the SERVER's own stale-claim-review-hold predicate
  //     (isStaleClaimReviewHold, computed into review_hold by the list/
  //     detail serializers — fourth audit gap #4131: the client must never
  //     re-guess this from scheduled_send_error's text; a scheduled row can
  //     carry an unrelated error, e.g. a bad-phone provider rejection, with
  //     scheduled_send_at still null and no park in effect). Only a
  //     deliberate Resend clears it.
  //   - firstDelivery: draft/scheduled, not parked, never delivered on any
  //     channel — { firstDelivery: true } must never carry override intent.
  //   - otherwise: an ordinary Resend.
  const isParked = invoice.review_hold === true;
  const isFirstDelivery = !isParked && isFirstDeliveryRow(invoice);
  const send = async () => {
    if (sendingRef.current) return;
    if (!canSend) return;
    sendingRef.current = true;
    setActionError("");
    setSending(true);
    try {
      const body = isFirstDelivery ? { firstDelivery: true } : { resend: true };
      if (useOverride) {
        body.invoiceRecipientEmail = overrideEmail;
        body.invoiceRecipientName = recipientName.trim() || undefined;
        body.saveBillingRecipient = saveAsDefault;
      }
      if (ccEmail) body.invoiceCcEmail = ccEmail;
      const res = await adminFetch(`/admin/invoices/${invoice.id}/send`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      // Who would get it is unknown after a failed lookup: report both legs.
      onSent(res, {
        email: emailChannel || !!loadError,
        sms: !!smsPhone || !!loadError,
        payerText: !!payerSmsPhone,
      });
    } catch (err) {
      onError(resendConflictMessage(err) || `Invoice send failed: ${err.message}`);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };
  const customerName =
    recipients?.customerName ||
    [invoice.first_name, invoice.last_name].filter(Boolean).join(" ").trim() ||
    "Customer";
  return (
    <Dialog open={true} onClose={sending ? undefined : onClose} layer={400}>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>
          {isFirstDelivery
            ? "Send invoice"
            : isParked
              ? "Resend invoice — delivery unverified"
              : "Resend invoice"}
        </DialogTitle>
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        <div
          style={{
            marginBottom: 18,
          }}
          className="text-ui-body text-ink-secondary"
        >
          Invoice #{invoice.invoice_number} · $
          {parseFloat(invoice.total).toFixed(2)} · {customerName}
        </div>
        {loading ? (
          <div
            style={{
              padding: "18px 0",
            }}
            className="text-ui-body text-ink-secondary"
          >
            Loading recipients...
          </div>
        ) : loadError ? (
          <div
            style={{
              padding: "12px 14px",
              border: "1px solid #C8312F",
              lineHeight: 1.45,
            }}
            className="rounded-md text-alert-fg text-ui-body"
          >
            {loadError}. You can still send using the saved invoice delivery
            settings.
          </div>
        ) : (
          <>
            <div
              style={{
                borderTop: "1px solid #E4E4E7",
              }}
            >
              {!recipients?.payerBilled && (
                <DeliveryRow
                  label="SMS pay link"
                  value={smsPhone || "No phone on file, so no text goes out"}
                  missing={!smsPhone}
                />
              )}
              {payerSmsPhone && (
                <DeliveryRow label="SMS pay link" value={payerSmsPhone} detail="Goes to the payer once the email is accepted" />
              )}
              <DeliveryRow
                label="Invoice email"
                value={
                  useOverride
                    ? overrideEmail || "Enter one-time recipient email"
                    : defaultEmail || "No invoice email configured"
                }
                detail={
                  useOverride
                    ? "One-time recipient for this send"
                    : defaultEmail
                      ? contactRoleLabel(defaultEmailRole)
                      : "Email will be skipped unless you add a recipient"
                }
                missing={
                  useOverride
                    ? !!overrideEmail && !isEmailLike(overrideEmail)
                    : !defaultEmail
                }
              />
            </div>

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 10,
                marginTop: 18,
                cursor: "pointer",
              }}
              className="ui-choice-label flex items-center gap-2 text-ui-body text-zinc-900"
            >
              <Checkbox
                id={`invoice-recipient-override-${invoice.id}`}
                name="invoice_recipient_override"
                checked={useOverride}
                onChange={(e) => {
                  setUseOverride(e.target.checked);
                  if (!e.target.checked) setSaveAsDefault(false);
                }}
                style={{
                  width: 16,
                  accentColor: "#18181B",
                }}
                disabled={sending}
              />
              Send invoice email to someone else
            </label>

            {useOverride && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: isMobile ? "1fr" : "1fr 1.4fr",
                  gap: 10,
                  marginTop: 12,
                }}
              >
                <div>
                  <Field label={<>Name</>} className="min-w-0">
                    <Input
                      id={`invoice-recipient-name-${invoice.id}`}
                      name="invoice_recipient_name"
                      autoComplete="name"
                      value={recipientName}
                      onChange={(e) => setRecipientName(e.target.value)}
                      placeholder="Accounts payable"
                      disabled={sending}
                    />
                  </Field>
                </div>
                <div>
                  <Field label={<>Email</>} className="min-w-0">
                    <Input
                      id={`invoice-recipient-email-${invoice.id}`}
                      name="invoice_recipient_email"
                      type="email"
                      autoComplete="email"
                      value={recipientEmail}
                      onChange={(e) => setRecipientEmail(e.target.value)}
                      placeholder="billing@example.com"
                      style={{
                        borderColor:
                          overrideEmail && !isEmailLike(overrideEmail)
                            ? "#C8312F"
                            : "#E4E4E7",
                      }}
                      disabled={sending}
                    />
                  </Field>
                </div>
              </div>
            )}

            {useOverride && (
              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 10,
                  marginTop: 12,
                  lineHeight: 1.45,
                  cursor: "pointer",
                }}
                className="ui-choice-label flex items-center gap-2 text-ui-body text-zinc-900"
              >
                <Checkbox
                  id={`invoice-recipient-save-${invoice.id}`}
                  name="invoice_recipient_save_default"
                  checked={saveAsDefault}
                  onChange={(e) => setSaveAsDefault(e.target.checked)}
                  style={{
                    width: 16,
                    accentColor: "#18181B",
                    marginTop: 2,
                  }}
                  disabled={sending}
                />
                <span>
                  Save as this customer's billing recipient for future invoices
                </span>
              </label>
            )}

            {ccOffered && (
              <div style={{ marginTop: 12 }}>
                <Field label={<>CC (optional)</>} className="min-w-0">
                  <Input
                    id={`invoice-cc-email-${invoice.id}`}
                    name="invoice_cc_email"
                    type="email"
                    autoComplete="email"
                    value={ccInput}
                    onChange={(e) => setCcInput(e.target.value)}
                    placeholder="manager@example.com"
                    style={{
                      borderColor: ccValid ? "#E4E4E7" : "#C8312F",
                    }}
                    disabled={sending}
                  />
                </Field>
                <div
                  style={{ marginTop: 4 }}
                  className="text-ui-caption text-ink-secondary"
                >
                  Gets a copy of the same email and PDF for this send only.
                </div>
              </div>
            )}
          </>
        )}
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "flex-end",
            marginTop: 22,
          }}
        >
          <Button
            onClick={onClose}
            disabled={sending}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
          >
            Cancel
          </Button>
          <Button
            onClick={send}
            disabled={!canSend}
            variant={"primary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={sending}
          >
            {"Send invoice"}
          </Button>
        </div>
      </DialogBody>
    </Dialog>
  );
}

// What happened on each receipt channel the operator asked for. The server
// answers ok when ANY leg went out, with a result per leg: { ok, error?,
// skipped?, deliveryOutcome? }, plus `delivery`, its per-leg certainty
// ('sent' | 'not_sent' | 'unknown'). A leg the server reads 'unknown' (or an
// email tagged deliveryOutcome "uncertain") may still have reached the
// customer. A requested leg is "sent", "uncertain" (never offer a resend) or
// "failed" (with its reason).
const RECEIPT_CHANNEL_LABELS = { email: "Email", sms: "SMS", payerText: "Payer text" };
export function receiptDeliveryOutcome(res, requested) {
  const body = res || {};
  const byKind = { sent: [], uncertain: [], failed: [] };
  const said = { sent: [], uncertain: [], failed: [] };
  const keys = Object.keys(RECEIPT_CHANNEL_LABELS).filter((key) => requested && requested[key]);
  for (const key of keys) {
    // A response with no per-leg results falls back to its overall flag.
    const leg = body[key] || { ok: !!body.ok };
    const label = RECEIPT_CHANNEL_LABELS[key];
    const unknown =
      leg.deliveryOutcome === "uncertain" ||
      (body.delivery || {})[key] === "unknown";
    const kind = leg.ok ? "sent" : unknown ? "uncertain" : "failed";
    byKind[kind].push(key);
    said[kind].push(
      {
        sent: `${label} sent.`,
        uncertain: `${label} may have been delivered (${leg.error || "outcome unknown"}). Check before sending it again.`,
        failed: `${label} failed: ${leg.error || (leg.skipped ? "not attempted" : "not sent")}.`,
      }[kind],
    );
  }
  const problems = [...said.uncertain, ...said.failed].join(" ");
  const settled = [...byKind.sent, ...byKind.uncertain];
  const complete = keys.length > 0 && byKind.sent.length === keys.length;
  const retry = byKind.failed.length
    ? ` Only ${byKind.failed.map((key) => RECEIPT_CHANNEL_LABELS[key]).join(" and ")} is selected to retry.`
    : "";
  const errors = [body.email, body.sms]
    .map((leg) => leg && leg.error)
    .filter(Boolean)
    .join(" · ");
  let message = "";
  if (!complete && settled.length) {
    message = `Receipt not fully sent. ${[...said.sent, problems].join(" ")}${retry}`;
  } else if (!complete) {
    message = `Receipt send failed: ${errors || "Send failed"}`;
  }
  return { ...byKind, settled, complete, message, problems };
}

// The two results below share that per-leg reading: a leg that was asked for
// and did not go out is always named, never hidden behind the leg that did.
// Both return [message, tone] for showToast. Exported for tests.
export function invoiceSentToast(res, requested) {
  const sms = res.sms || {}, email = res.email || {};
  const { recipient, cc, payerText } = email;
  const to = recipient?.email ? ` to ${recipient.email}` : "";
  const copies = cc?.length ? `, CC ${cc.join(", ")}` : "";
  const went = [
    sms.ok && "SMS",
    email.ok && `email${to}${copies}`,
    payerText?.ok && "payer text",
    // Held for the morning: on its way, not failed.
    sms.scheduled && "SMS queued for the send window",
  ].filter(Boolean).join(" + ");
  const { problems } = receiptDeliveryOutcome({ ...res, payerText }, { ...requested, sms: requested.sms && !sms.scheduled });
  return [[`Invoice sent (${went})`, problems].filter(Boolean).join(". "), problems ? "error" : "ok"];
}

export function paymentRecordedToast(receipt, requested) {
  if (!receipt) return ["Payment recorded", "ok"];
  if (receipt.queued) return ["Payment recorded · receipt on its way", "ok"];
  const { sent, problems } = receiptDeliveryOutcome(receipt, requested);
  const headline = sent.length
    ? `Payment recorded · receipt sent (${sent.join(" + ")})`
    : "Payment recorded";
  return problems
    ? [`${headline}. Receipt: ${problems}`, "error"]
    : [headline, "ok"];
}
// ── Send Receipt Modal ──
// Per-invoice action for paid invoices. Memo is ephemeral (stored on the
// invoice row as receipt_memo for audit) — not a customer preference.
function SendReceiptModal({
  invoice,
  isMobile,
  onClose,
  onSent,
  onPartial,
  onError: reportError,
}) {
  const sendingRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const onError = (message) => {
    setActionError(message);
    reportError(message);
  };
  const [memo, setMemo] = useState("");
  const [sendEmail, setSendEmail] = useState(!!invoice.email);
  const [sendSms, setSendSms] = useState(!!invoice.phone);
  const [recipientLookup, setRecipientLookup] = useState(null);
  const [recipientsLoading, setRecipientsLoading] = useState(true);
  const [recipientLookupError, setRecipientLookupError] = useState("");
  const [sending, setSending] = useState(false);
  useEffect(() => {
    let alive = true;
    setRecipientsLoading(true);
    setRecipientLookupError("");
    adminFetch(`/admin/invoices/${invoice.id}/recipients`)
      .then((data) => {
        if (!alive) return;
        setRecipientLookup(data);
        const nextEmail = data?.emailRecipient?.email || "";
        const nextPhone = data?.smsRecipient?.phone || "";
        setSendEmail(!!nextEmail);
        setSendSms(!!nextPhone);
      })
      .catch((err) => {
        if (!alive) return;
        setRecipientLookup(null);
        setSendEmail(!!invoice.email);
        setSendSms(!!invoice.phone);
        setRecipientLookupError(err.message || "Recipient lookup failed");
      })
      .finally(() => {
        if (alive) setRecipientsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [invoice.id, invoice.email, invoice.phone]);
  const receiptEmail = recipientLookup
    ? recipientLookup.emailRecipient?.email || ""
    : invoice.email || "";
  const receiptEmailRole = recipientLookup?.emailRecipient?.role || "primary";
  const receiptPhone = recipientLookup
    ? recipientLookup.smsRecipient?.phone || ""
    : invoice.phone || "";
  const hasEmail = !!receiptEmail;
  const hasPhone = !!receiptPhone;
  const anyChannel = sendEmail || sendSms;
  const handleSend = async () => {
    if (sendingRef.current) return;
    if (!anyChannel || sending || recipientsLoading) return;
    const via = sendEmail && sendSms ? "both" : sendEmail ? "email" : "sms";
    sendingRef.current = true;
    setActionError("");
    setSending(true);
    try {
      const res = await adminFetch(
        `/admin/invoices/${invoice.id}/send-receipt`,
        {
          method: "POST",
          body: JSON.stringify({
            memo: memo.trim() || undefined,
            via,
          }),
        },
      );
      const outcome = receiptDeliveryOutcome(res, {
        email: sendEmail,
        sms: sendSms,
      });
      if (outcome.complete) {
        onSent();
      } else {
        // Keep the dialog open. A channel that went out (or may have) is
        // unselected so a retry sends only what failed.
        if (outcome.settled.includes("email")) setSendEmail(false);
        if (outcome.settled.includes("sms")) setSendSms(false);
        if (outcome.settled.length) onPartial?.();
        onError(outcome.message);
      }
    } catch (err) {
      onError(`Receipt send failed: ${err.message}`);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };
  return (
    <Dialog open={true} onClose={sending ? undefined : onClose} layer={400}>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>Send receipt & close</DialogTitle>
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        <div
          style={{
            marginBottom: 20,
          }}
          className="text-ui-body text-ink-secondary"
        >
          Invoice #{invoice.invoice_number} · $
          {parseFloat(invoice.total).toFixed(2)} · {invoice.first_name}{" "}
          {invoice.last_name}
        </div>
        <Field label={<>Optional memo</>} className="min-w-0">
          <Textarea
            value={memo}
            onChange={(e) => setMemo(e.target.value.slice(0, 400))}
            placeholder="e.g. Left a spare trap in the garage — rebait in 2 weeks."
            rows={3}
            style={{
              resize: "vertical",
            }}
            disabled={sending}
          />
        </Field>
        <div
          style={{
            textAlign: "right",
            marginTop: 4,
            marginBottom: 18,
          }}
          className="text-ui-body text-ink-secondary"
        >
          {memo.length}/400
        </div>
        {recipientLookupError && (
          <div
            style={{
              marginBottom: 12,
              padding: "10px 12px",
              border: "1px solid #52525B",
              lineHeight: 1.45,
            }}
            className="bg-zinc-100 rounded-md text-ui-body text-zinc-900"
          >
            Could not check who gets the receipt. It goes to the saved billing
            contact, which may not be the one shown below.
          </div>
        )}
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: 10,
            marginBottom: 8,
          }}
        >
          {" "}
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              cursor:
                hasEmail && !recipientsLoading ? "pointer" : "not-allowed",
              opacity: hasEmail && !recipientsLoading ? 1 : 0.5,
            }}
            className="ui-choice-label flex items-center gap-2 text-ui-body text-zinc-900"
          >
            {" "}
            <Checkbox
              checked={sendEmail && hasEmail}
              onChange={(e) => setSendEmail(e.target.checked)}
              style={{
                width: 16,
                accentColor: "#18181B",
              }}
              disabled={sending || !hasEmail || recipientsLoading}
            />{" "}
            <span className="text-ui-body text-zinc-900">
              Email{" "}
              {recipientsLoading ? (
                <span className="text-ink-secondary">· loading recipient</span>
              ) : receiptEmail ? (
                <span className="text-ink-secondary">
                  · {receiptEmail} · {contactRoleLabel(receiptEmailRole)}
                </span>
              ) : (
                <span
                  style={{
                    fontStyle: "italic",
                  }}
                  className="text-ink-secondary"
                >
                  · no email on file
                </span>
              )}
            </span>{" "}
          </label>{" "}
          <label
            style={{
              display: "flex",
              alignItems: "center",
              gap: 10,
              cursor:
                hasPhone && !recipientsLoading ? "pointer" : "not-allowed",
              opacity: hasPhone && !recipientsLoading ? 1 : 0.5,
            }}
            className="ui-choice-label flex items-center gap-2 text-ui-body text-zinc-900"
          >
            {" "}
            <Checkbox
              checked={sendSms && hasPhone}
              onChange={(e) => setSendSms(e.target.checked)}
              style={{
                width: 16,
                accentColor: "#18181B",
              }}
              disabled={sending || !hasPhone || recipientsLoading}
            />{" "}
            <span className="text-ui-body text-zinc-900">
              SMS{" "}
              {recipientsLoading ? (
                <span className="text-ink-secondary">· loading recipient</span>
              ) : receiptPhone ? (
                <span className="text-ink-secondary">· {receiptPhone}</span>
              ) : (
                <span
                  style={{
                    fontStyle: "italic",
                  }}
                  className="text-ink-secondary"
                >
                  · no phone on file
                </span>
              )}
            </span>{" "}
          </label>{" "}
        </div>
        {invoice.receipt_sent_at && (
          <div
            style={{
              marginTop: 14,
              padding: "10px 12px",
              border: "1px solid #52525B",
              lineHeight: 1.45,
            }}
            className="bg-zinc-100 rounded-md text-ui-body text-zinc-900"
          >
            A receipt was already sent on{" "}
            {formatETDateTime(invoice.receipt_sent_at)} ET. Sending again
            logs a second touch.
          </div>
        )}
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "flex-end",
            marginTop: 20,
          }}
        >
          {" "}
          <Button
            onClick={onClose}
            disabled={sending}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
          >
            Cancel
          </Button>{" "}
          <Button
            onClick={handleSend}
            disabled={!anyChannel || sending || recipientsLoading}
            variant={"primary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={sending}
          >
            {"Send receipt"}
          </Button>{" "}
        </div>
      </DialogBody>
    </Dialog>
  );
}

// ── Apply Credit Modal ──
// Draws down the customer's account credit to cover this invoice. Fully
// covering the full amount due marks the invoice prepaid. Account credit is
// the holding bucket for money paid ahead (quarterly prepay) or goodwill,
// issued from Customer 360. Partial application is deliberately not offered —
// a remaining balance would still be charged in full by the Stripe/Terminal
// pay paths, so credit must cover the whole invoice.
function ApplyCreditModal({
  invoice,
  isMobile,
  onClose,
  onApplied,
  onError: reportError,
}) {
  const savingRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const onError = (message) => {
    setActionError(message);
    reportError(message);
  };
  const [loading, setLoading] = useState(true);
  const [ctx, setCtx] = useState(null);
  const [readError, setReadError] = useState("");
  const [readAttempt, setReadAttempt] = useState(0);
  const [waiveSetupFee, setWaiveSetupFee] = useState(false);
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    setReadError("");
    (async () => {
      try {
        const data = await adminFetch(
          `/admin/invoices/${invoice.id}/credit-context`,
        );
        if (!alive) return;
        setCtx(data);
      } catch (err) {
        if (alive) setReadError(`Couldn't load account credit: ${err.message}`);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [invoice.id, readAttempt]);
  const balance = Number(ctx?.balance || 0);
  const amountDue = Number(ctx?.amount_due || 0);
  const canCover = amountDue > 0 && balance + 0.005 >= amountDue;
  const shortfall = Math.max(0, amountDue - balance);
  const canApply = !loading && !readError && !saving && canCover;
  const handleApply = async () => {
    if (savingRef.current) return;
    if (!canApply) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      const res = await adminFetch(
        `/admin/invoices/${invoice.id}/apply-credit`,
        {
          method: "POST",
          body: JSON.stringify({
            waiveSetupFee,
            note: note.trim() || undefined,
          }),
        },
      );
      onApplied(
        `Invoice marked prepaid · $${Number(res.applied).toFixed(2)} credit applied`,
      );
    } catch (err) {
      onError(`Apply credit failed: ${err.message}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  return (
    <Dialog open={true} onClose={saving ? undefined : onClose} layer={400}>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>Apply account credit</DialogTitle>
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        <div
          style={{
            marginBottom: 20,
          }}
          className="text-ui-body text-ink-secondary"
        >
          Invoice #{invoice.invoice_number} · {invoice.first_name}{" "}
          {invoice.last_name}
        </div>
        {loading ? (
          <div
            style={{
              padding: "20px 0",
            }}
            className="text-ui-body text-ink-secondary"
          >
            Loading account credit…
          </div>
        ) : readError ? (
          <ActionFeedback
            error
            onRetry={() => setReadAttempt((attempt) => attempt + 1)}
          >
            {readError}
          </ActionFeedback>
        ) : (
          <>
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 12,
                marginBottom: 16,
                padding: "12px 14px",
                border: "1px solid #E4E4E7",
              }}
              className="bg-zinc-100 rounded-md"
            >
              <div>
                <div className="text-ui-body text-ink-secondary">
                  Available credit
                </div>
                <div
                  className={cn(
                    "text-18",
                    "font-medium",
                    balance > 0 ? "text-zinc-900" : "text-ink-secondary",
                  )}
                >
                  ${balance.toFixed(2)}
                </div>
              </div>
              <div
                style={{
                  textAlign: "right",
                }}
              >
                <div className="text-ui-body text-ink-secondary">
                  Amount due
                </div>
                <div className="text-18 font-medium text-zinc-900">
                  ${amountDue.toFixed(2)}
                </div>
              </div>
            </div>

            {!canCover ? (
              <div
                style={{
                  marginBottom: 8,
                  lineHeight: 1.5,
                }}
                className="text-ui-body text-ink-secondary"
              >
                {balance <= 0
                  ? "This customer has no account credit. "
                  : `Available credit ($${balance.toFixed(2)}) doesn't cover the $${amountDue.toFixed(2)} due — $${shortfall.toFixed(2)} short. `}
                Credit must cover the invoice in full. Issue more credit from
                the customer's profile (Customer 360 → Account credit), or lower
                the invoice, then try again.
              </div>
            ) : (
              <>
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    marginBottom: 16,
                    cursor: "pointer",
                  }}
                  className="ui-choice-label flex items-center gap-2 text-ui-body text-zinc-900"
                >
                  <Checkbox
                    checked={waiveSetupFee}
                    onChange={(e) => setWaiveSetupFee(e.target.checked)}
                    style={{
                      width: 16,
                      accentColor: "#18181B",
                    }}
                    disabled={saving}
                  />
                  <span className="text-ui-body text-zinc-900">
                    Waive initial / setup fee
                    <span
                      style={{
                        marginLeft: 6,
                        fontStyle: "italic",
                      }}
                      className="text-ink-secondary"
                    >
                      · records the waiver on this invoice
                    </span>
                  </span>
                </label>

                <Field className="min-w-0" label={<>Note (optional)</>}>
                  <Textarea
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    rows={2}
                    placeholder="e.g. Q3 prepay collected by phone"
                    style={{
                      width: "100%",
                      boxSizing: "border-box",
                      resize: "vertical",
                    }}
                    disabled={saving}
                  />
                </Field>

                <div
                  style={{
                    marginTop: 14,
                    padding: "10px 12px",
                    border: "1px solid #E4E4E7",
                    lineHeight: 1.45,
                  }}
                  className="bg-zinc-100 rounded-md text-ui-body text-ink-secondary"
                >
                  Applies ${amountDue.toFixed(2)} from account credit, marks the
                  invoice prepaid, and stops automated reminders.
                </div>
              </>
            )}
          </>
        )}
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "flex-end",
            marginTop: 20,
          }}
        >
          <Button
            onClick={onClose}
            disabled={saving}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
          >
            Cancel
          </Button>
          <Button
            onClick={handleApply}
            disabled={!canApply}
            variant={"primary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={saving}
          >
            {"Apply & mark prepaid"}
          </Button>
        </div>
      </DialogBody>
    </Dialog>
  );
}

// ── Record Payment Modal ──
// Square-parity flow: log cash / check / Zelle / other against an open
// invoice, mark it paid, and (by default) fire the receipt in the same
// call. Reference field captures check #, Zelle confirmation, etc.
// What is still owed on an invoice, in cents (the server's invoiceAmountDue: total, less account credit, less money already received).
function invoiceStillOwed(inv) {
  const cents = (value) => Math.round((Number(value) || 0) * 100);
  return Math.max(0, cents(inv.total) - cents(inv.credit_applied) - cents(inv.amount_paid)) / 100;
}
// Money already received on an invoice that is still open (a part payment). Paid and closed invoices read 0 here.
function invoicePaidSoFar(inv) {
  if (["paid", "prepaid", "void", "refunded", "canceled", "cancelled"].includes(inv.status)) return 0;
  return Math.max(0, Number(inv.amount_paid) || 0);
}

function RecordPaymentModal({
  invoice,
  partialPaymentsEnabled = false,
  isMobile,
  onClose,
  onRecorded,
  onError: reportError,
}) {
  const savingRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const onError = (message) => {
    setActionError(message);
    reportError(message);
  };
  const [method, setMethod] = useState("cash");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [sendReceipt, setSendReceipt] = useState(true);
  // The amount received, in dollars as typed. It starts at what is still owed; a smaller amount is a part payment.
  const owed = invoiceStillOwed(invoice);
  const paidSoFar = invoicePaidSoFar(invoice);
  const [amountText, setAmountText] = useState(owed.toFixed(2));
  const [recipientLookup, setRecipientLookup] = useState(null);
  const [recipientsLoading, setRecipientsLoading] = useState(true);
  const [recipientLookupError, setRecipientLookupError] = useState("");
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    setRecipientsLoading(true);
    setRecipientLookupError("");
    adminFetch(`/admin/invoices/${invoice.id}/recipients`)
      .then((data) => {
        if (!alive) return;
        setRecipientLookup(data);
      })
      .catch((err) => {
        if (!alive) return;
        setRecipientLookup(null);
        setRecipientLookupError(err.message || "Recipient lookup failed");
      })
      .finally(() => {
        if (alive) setRecipientsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [invoice.id]);
  const referenceLabel =
    method === "check"
      ? "Check number"
      : method === "zelle"
        ? "Zelle confirmation #"
        : method === "venmo"
          ? "Venmo transaction ID"
          : method === "paypal"
            ? "PayPal transaction ID"
            : method === "other"
              ? "Reference"
              : "Reference (optional)";
  const referencePlaceholder =
    method === "check"
      ? "e.g. 1042"
      : method === "zelle"
        ? "e.g. RP1ABCXYZ"
        : method === "venmo"
          ? "e.g. 4123456789012345678 or @handle"
          : method === "paypal"
            ? "e.g. 1AB23456CD789012E"
            : method === "other"
              ? "e.g. money order #"
              : "";
  const receiptEmail = recipientLookup
    ? recipientLookup.emailRecipient?.email || ""
    : invoice.email || "";
  const receiptPhone = recipientLookup
    ? recipientLookup.smsRecipient?.phone || ""
    : invoice.phone || "";
  const hasEmail = !!receiptEmail;
  const hasPhone = !!receiptPhone;
  const hasContact = hasEmail || hasPhone;
  const receiptVia = hasEmail && hasPhone ? "both" : hasEmail ? "email" : "sms";
  const receiptChannels = [
    hasEmail && `email to ${receiptEmail}`,
    hasPhone && "SMS",
  ].filter(Boolean);
  // The typed amount in cents (NaN when it is not a dollar amount). Only read while the part-payment gate is on.
  const typedAmount = amountText.trim();
  const typedCents = /^\d+(\.\d{1,2})?$/.test(typedAmount)
    ? Math.round(Number(typedAmount) * 100)
    : NaN;
  const owedCents = Math.round(owed * 100);
  const amountInvalid =
    partialPaymentsEnabled && !(typedCents > 0 && typedCents <= owedCents);
  const isPart = partialPaymentsEnabled && !amountInvalid && typedCents < owedCents;
  const recordDisabled =
    saving || amountInvalid || (!isPart && sendReceipt && recipientsLoading);
  const handleRecord = async () => {
    if (savingRef.current) return;
    if (recordDisabled) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      const res = await adminFetch(
        `/admin/invoices/${invoice.id}/record-payment`,
        {
          method: "POST",
          body: JSON.stringify({
            method,
            reference: reference.trim() || undefined,
            note: note.trim() || undefined,
            // A part payment sends no receipt: the invoice stays open.
            sendReceipt: !isPart && sendReceipt && hasContact,
            via: !isPart && sendReceipt && hasContact ? receiptVia : undefined,
            // The server compares this with what is owed right now: equal records the whole balance, smaller a part payment.
            amount: partialPaymentsEnabled ? typedCents / 100 : undefined,
            // The amount owed this page showed: a repeat of the same submit meets a smaller amount owed and is refused, not booked twice.
            owedSeen: partialPaymentsEnabled ? owedCents / 100 : undefined,
          }),
        },
      );
      if (res.partial) {
        onRecorded(
          `Part payment recorded · $${Number(res.partial.remaining).toFixed(2)} still owed`,
        );
        return;
      }
      onRecorded(
        ...paymentRecordedToast(res.receipt, { email: hasEmail, sms: hasPhone }),
      );
    } catch (err) {
      onError(`Record payment failed: ${err.message}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const methodChoice = (key, label) => (
    <Button
      key={key}
      type="button"
      onClick={() => setMethod(key)}
      style={{
        flex: 1,
      }}
      variant={method === key ? "primary" : "secondary"}
      onClickCapture={(event) =>
        event.currentTarget.focus({
          preventScroll: true,
        })
      }
      className="min-w-11"
      aria-pressed={method === key}
      disabled={saving}
    >
      {label}
    </Button>
  );
  return (
    <Dialog open={true} onClose={saving ? undefined : onClose} layer={400}>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>Add payment</DialogTitle>
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        <div
          style={{
            marginBottom: 20,
          }}
          className="text-ui-body text-ink-secondary"
        >
          Invoice #{invoice.invoice_number} · ${owed.toFixed(2)} owed ·{" "}
          {invoice.first_name} {invoice.last_name}
          {paidSoFar > 0 && (
            <div>
              Paid so far ${paidSoFar.toFixed(2)} of $
              {parseFloat(invoice.total).toFixed(2)}
            </div>
          )}
        </div>
        {partialPaymentsEnabled && (
          <Field
            label={<>Amount received</>}
            className="min-w-0"
            error={
              amountInvalid
                ? `Enter an amount above $0.00, up to $${owed.toFixed(2)}`
                : undefined
            }
          >
            <Input
              value={amountText}
              onChange={(e) => setAmountText(e.target.value.slice(0, 12))}
              inputMode="decimal"
              disabled={saving}
            />
          </Field>
        )}
        <label
          style={{
            display: "block",
            marginBottom: 8,
          }}
          className="text-ui-body font-medium text-zinc-900"
        >
          Payment method
        </label>
        <div
          style={{
            display: "flex",
            gap: 6,
            marginBottom: 18,
            flexWrap: "wrap",
          }}
        >
          {methodChoice("cash", "Cash")}
          {methodChoice("check", "Check")}
          {methodChoice("zelle", "Zelle")}
          {methodChoice("venmo", "Venmo")}
          {methodChoice("paypal", "PayPal")}
          {methodChoice("other", "Other")}
        </div>
        <Field label={<>{referenceLabel}</>} className="min-w-0">
          <Input
            value={reference}
            onChange={(e) => setReference(e.target.value.slice(0, 200))}
            placeholder={referencePlaceholder}
            disabled={saving}
          />
        </Field>
        <Field label={<>Note (optional)</>} className="min-w-0">
          <Textarea
            value={note}
            onChange={(e) => setNote(e.target.value.slice(0, 400))}
            placeholder="e.g. Customer dropped check off at the office"
            rows={2}
            style={{
              resize: "vertical",
            }}
            disabled={saving}
          />
        </Field>
        <div
          style={{
            textAlign: "right",
            marginTop: 4,
            marginBottom: 14,
          }}
          className="text-ui-body text-ink-secondary"
        >
          {note.length}/400
        </div>
        {recipientLookupError && (
          <div
            style={{
              marginBottom: 12,
              padding: "10px 12px",
              border: "1px solid #52525B",
              lineHeight: 1.45,
            }}
            className="bg-zinc-100 rounded-md text-ui-body text-zinc-900"
          >
            Could not check who gets the receipt. It goes to the saved billing
            contact, which may not be the one shown below.
          </div>
        )}
        {!isPart && (
        <label
          style={{
            display: "flex",
            alignItems: "center",
            gap: 10,
            cursor:
              hasContact && !recipientsLoading ? "pointer" : "not-allowed",
            opacity: hasContact && !recipientsLoading ? 1 : 0.5,
          }}
          className="ui-choice-label flex items-center gap-2 text-ui-body text-zinc-900"
        >
          {" "}
          <Checkbox
            checked={sendReceipt && hasContact}
            onChange={(e) => setSendReceipt(e.target.checked)}
            style={{
              width: 16,
              accentColor: "#18181B",
            }}
            disabled={saving || !hasContact || recipientsLoading}
          />{" "}
          <span className="text-ui-body text-zinc-900">
            Send receipt now
            {recipientsLoading ? (
              <span
                style={{
                  marginLeft: 6,
                }}
                className="text-ink-secondary"
              >
                · loading recipients
              </span>
            ) : hasContact ? (
              <span
                style={{
                  marginLeft: 6,
                }}
                className="text-ink-secondary"
              >
                · {receiptChannels.join(" + ")}
              </span>
            ) : (
              <span
                style={{
                  marginLeft: 6,
                  fontStyle: "italic",
                }}
                className="text-ink-secondary"
              >
                · no email or phone on file
              </span>
            )}
          </span>{" "}
        </label>
        )}
        <div
          style={{
            marginTop: 14,
            padding: "10px 12px",
            border: "1px solid #E4E4E7",
            lineHeight: 1.45,
          }}
          className="bg-zinc-100 rounded-md text-ui-body text-ink-secondary"
        >
          {isPart
            ? "Records part of the bill. The invoice stays open, reminders continue for what is still owed, and no receipt is sent. Use only after the money has actually arrived."
            : "Marks this invoice paid and stops automated reminders. Use only after the money has actually arrived."}
        </div>
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "flex-end",
            marginTop: 20,
          }}
        >
          {" "}
          <Button
            onClick={onClose}
            disabled={saving}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
          >
            Cancel
          </Button>{" "}
          <Button
            onClick={handleRecord}
            disabled={recordDisabled}
            variant={"primary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={saving}
          >
            {isPart
              ? "Record part payment"
              : sendReceipt && recipientsLoading
                ? "Loading recipients…"
                : sendReceipt && hasContact
                  ? "Record & send receipt"
                  : "Record payment"}
          </Button>{" "}
        </div>
      </DialogBody>
    </Dialog>
  );
}

// Undo payment is offered on a paid invoice whose tender was typed in by the office (not a card), on the day it was recorded and before
// a receipt goes out: after either, the server always refuses. That is only a display filter; whether the payment CAN be undone is the
// server's answer, asked when the confirm opens (GET /admin/invoices/:id/undo-payment) and again when it is submitted.
const UNDO_PAYMENT_TENDERS = ["cash", "check", "zelle", "venmo", "paypal", "other"];
function offersUndoPayment(inv) {
  if (
    !inv.payment_recorded_at ||
    inv.receipt_sent_at ||
    inv.receipt_sms_sent_at ||
    etDateString(new Date(inv.payment_recorded_at)) !== etDateString()
  )
    return false;
  // A part payment leaves the invoice open with money received on it; the tender is the server's to check.
  if (invoicePaidSoFar(inv) > 0) return true;
  return (
    inv.status === "paid" && UNDO_PAYMENT_TENDERS.includes(inv.payment_method)
  );
}

function UndoPaymentModal({ invoice, onClose, onUndone }) {
  const savingRef = useRef(false);
  const [check, setCheck] = useState(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState("");
  useEffect(() => {
    let alive = true;
    adminFetch(`/admin/invoices/${invoice.id}/undo-payment`)
      .then((data) => alive && setCheck(data))
      .catch((err) =>
        alive &&
        setCheck({
          eligible: false,
          message: err.message || "Could not check this payment",
        }),
      );
    return () => {
      alive = false;
    };
  }, [invoice.id]);
  const handleUndo = async () => {
    if (savingRef.current || !reason.trim()) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      const res = await adminFetch(`/admin/invoices/${invoice.id}/undo-payment`, {
        method: "POST",
        // The payment the server described when this opened: if another one sits on the invoice now, the server refuses.
        body: JSON.stringify({ reason: reason.trim(), paymentId: check.payment.id }),
      });
      onUndone(
        check.payment.part
          ? "Part payment undone"
          : res.remindersRearmed === false
            ? "Payment undone · reminders were not re-armed, check the reminder panel"
            : "Payment undone · invoice is open again",
      );
    } catch (err) {
      setActionError(err.message);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  return (
    <Dialog open={true} onClose={saving ? undefined : onClose} layer={400}>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>Undo payment</DialogTitle>
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        <div className="text-ui-body text-ink-secondary">
          Invoice #{invoice.invoice_number} · {invoice.first_name}{" "}
          {invoice.last_name}
        </div>
        {!check && <div className="text-ui-body text-ink-secondary">Checking this payment…</div>}
        {check && !check.eligible && (
          <ActionFeedback error>{check.message}</ActionFeedback>
        )}
        {check?.eligible && (
          <>
            <div className="text-ui-body">
              {check.payment.part
                ? `This reverses the $${Number(check.payment.amount).toFixed(2)} ${check.payment.method} part payment. The invoice stays open and reminders are not changed.`
                : `This reverses the $${Number(check.payment.amount).toFixed(2)} ${check.payment.method} payment. The invoice opens again and reminders resume on their normal schedule.`}
            </div>
            <Field label={<>Reason (required)</>} className="min-w-0">
              <Textarea
                value={reason}
                onChange={(e) => setReason(e.target.value.slice(0, 400))}
                placeholder="e.g. Recorded on the wrong invoice"
                rows={2}
                style={{ resize: "vertical" }}
                disabled={saving}
              />
            </Field>
          </>
        )}
        <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 20 }}>
          <Button
            onClick={onClose}
            disabled={saving}
            variant="secondary"
            className="min-w-11"
          >
            {check?.eligible ? "Cancel" : "Close"}
          </Button>
          {check?.eligible && (
            <Button
              onClick={handleUndo}
              disabled={saving || !reason.trim()}
              variant="danger"
              className="min-w-11"
              loading={saving}
            >
              Undo payment
            </Button>
          )}
        </div>
      </DialogBody>
    </Dialog>
  );
}

// Cadence → default visit count, mirroring the Customer 360 annual-prepay form
// (and the server's coverageCadence normalization). Picking a cadence presets
// the visit count; the operator can still override it.
const ANNUAL_PREPAY_CADENCE_OPTIONS = [
  {
    value: "monthly",
    label: "Monthly",
    visits: 12,
  },
  {
    value: "bimonthly",
    label: "Every 2 months",
    visits: 6,
  },
  {
    value: "quarterly",
    label: "Quarterly",
    visits: 4,
  },
  {
    value: "triannual",
    label: "Every 4 months",
    visits: 3,
  },
  {
    value: "semiannual",
    label: "Semiannual",
    visits: 2,
  },
  {
    value: "every_6_weeks",
    label: "Every 6 weeks",
    visits: 9,
  },
  {
    value: "annual",
    label: "Annual",
    visits: 1,
  },
];
// Lawn 9x rounds (lawn_rounds_9): staff-only cadence of a lawn series on the
// nine fixed rounds a year. Offered only when the term or the suggestion
// already carries it, never as a choice for other plans.
const ANNUAL_PREPAY_LAWN_ROUNDS_OPTION = {
  value: "lawn_rounds_9",
  label: "Lawn rounds (9 a year)",
  visits: 9,
};
const ANNUAL_PREPAY_CADENCE_VISITS = Object.fromEntries(
  [...ANNUAL_PREPAY_CADENCE_OPTIONS, ANNUAL_PREPAY_LAWN_ROUNDS_OPTION].map(
    (option) => [option.value, String(option.visits)],
  ),
);
// `cadences`: the current pick and the cadence the term or suggestion loaded
// with, so the rounds option stays selectable after the operator tries another.
export function annualPrepayCadenceOptionsFor(...cadences) {
  if (!cadences.includes(ANNUAL_PREPAY_LAWN_ROUNDS_OPTION.value))
    return ANNUAL_PREPAY_CADENCE_OPTIONS;
  const at =
    ANNUAL_PREPAY_CADENCE_OPTIONS.findIndex(
      (option) => option.value === "every_6_weeks",
    ) + 1;
  return [
    ...ANNUAL_PREPAY_CADENCE_OPTIONS.slice(0, at),
    ANNUAL_PREPAY_LAWN_ROUNDS_OPTION,
    ...ANNUAL_PREPAY_CADENCE_OPTIONS.slice(at),
  ];
}

// Flags an existing invoice as an annual prepayment so the customer-facing
// coverage banner renders on the pay page + PDF. When a service type + visit
// count are set, paying the invoice also auto-marks that many scheduled visits
// prepaid (so completing them doesn't re-invoice the prepaid customer).
// Prefills from the linked term when one already exists (edit mode), otherwise
// from the invoice itself.
function AnnualPrepayModal({
  invoice,
  isMobile,
  onClose,
  onSaved,
  onError: reportError,
}) {
  const [readError, setReadError] = useState("");
  const [readAttempt, setReadAttempt] = useState(0);
  const savingRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const onError = (message) => {
    setActionError(message);
    reportError(message);
  };
  const [loading, setLoading] = useState(true);
  const [existing, setExisting] = useState(null);
  const [start, setStart] = useState(
    invoiceDateOnly(invoice.service_date) || todayDateInput(),
  );
  const [months, setMonths] = useState(12);
  const [planLabel, setPlanLabel] = useState(invoice.title || "");
  const [amount, setAmount] = useState(
    invoice.total != null ? String(parseFloat(invoice.total).toFixed(2)) : "",
  );
  const [serviceType, setServiceType] = useState("");
  const [cadence, setCadence] = useState("quarterly");
  // Whether `cadence` reflects a real choice (stored on the term, or picked by
  // the operator) vs. the untouched default. We only send cadence when it's
  // explicit; otherwise we omit it so the server's authoritative inference
  // (label-first, then visit count) decides — the client must not overwrite a
  // legacy term's schedule with the default "quarterly".
  const [cadenceExplicit, setCadenceExplicit] = useState(false);
  // The cadence the stored term or the server suggestion loaded with (keeps
  // an applicable rounds option in the select after a different pick).
  const [loadedCadence, setLoadedCadence] = useState(null);
  const [visitCount, setVisitCount] = useState("4");
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState(false);
  useEffect(() => {
    let alive = true;
    setReadError("");
    setLoading(true);
    adminFetch(`/admin/invoices/${invoice.id}`)
      .then((data) => {
        if (!alive) return;
        const term = data?.annual_prepay;
        // The customer's real recurring coverage (server-derived: service label
        // + the cadence the server would infer; never the invoice title). Used
        // only to seed a brand-new term's covered service/cadence/visit count.
        const suggested = data?.suggested_coverage || null;
        if (term) {
          setExisting(term);
          if (term.termStart)
            setStart(invoiceDateOnly(term.termStart) || start);
          if (term.coverageMonths) setMonths(term.coverageMonths);
          if (term.planLabel) setPlanLabel(term.planLabel);
          if (term.prepayAmount != null) {
            setAmount(String(Number(term.prepayAmount).toFixed(2)));
          }
          // Reflect the stored coverage exactly. A display-only term has no
          // coverage service type — keep it blank so an unrelated edit doesn't
          // silently convert it into visit coverage.
          setServiceType(term.coverageServiceType || "");
          if (term.coverageVisitCount != null) {
            setVisitCount(String(term.coverageVisitCount));
          }
          // Only adopt a stored cadence as explicit. If the term predates the
          // cadence column (null), leave it non-explicit so we omit it on save
          // and the server re-infers from the service label / visit count
          // instead of us overwriting the schedule with the default.
          if (term.coverageCadence) {
            setCadence(term.coverageCadence);
            setCadenceExplicit(true);
            setLoadedCadence(term.coverageCadence);
          }
        } else if (suggested?.serviceType) {
          // Brand-new term: default the covered service to the customer's real
          // recurring service so the standard Mark-prepaid flow auto-covers the
          // visits. Also adopt the server-inferred cadence (and its visit count)
          // so a non-quarterly plan isn't stamped as quarterly. Marked explicit
          // since it's a real suggestion. Operator can clear/override any of it.
          setServiceType(suggested.serviceType);
          if (suggested.cadence) {
            setCadence(suggested.cadence);
            setCadenceExplicit(true);
            setLoadedCadence(suggested.cadence);
            const preset = ANNUAL_PREPAY_CADENCE_VISITS[suggested.cadence];
            if (preset) setVisitCount(preset);
          }
        }
      })
      .catch((error) => {
        if (alive)
          setReadError(`Could not load annual prepay: ${error.message}`);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [invoice.id, readAttempt]);

  // Picking a cadence presets its standard visit count (operator can override).
  const handleCadenceChange = (value) => {
    setCadence(value);
    setCadenceExplicit(true);
    const preset = ANNUAL_PREPAY_CADENCE_VISITS[value];
    if (preset) setVisitCount(preset);
  };
  const trimmedService = serviceType.trim();
  const parsedVisits = parseInt(visitCount, 10);
  const coverageVisitsValid =
    Number.isInteger(parsedVisits) && parsedVisits >= 1 && parsedVisits <= 24;
  // A service type with no valid visit count is incomplete coverage: the server
  // would store the service type but skip stamping (which needs both), leaving
  // an invoice that still re-bills its visits. Block the save in that state.
  const coverageInvalid = trimmedService !== "" && !coverageVisitsValid;
  const handleSave = async () => {
    if (loading || readError) return;
    if (savingRef.current) return;
    if (saving || coverageInvalid) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      await sendWithNoticedAmountConfirm((ack) => adminFetch(`/admin/invoices/${invoice.id}/annual-prepay`, {
        method: "POST",
        body: JSON.stringify({
          ...ack,
          termStart: start || undefined,
          months: Number(months) || undefined,
          planLabel: planLabel.trim() || undefined,
          prepayAmount: amount !== "" ? Number(amount) : undefined,
          // Coverage: send the service type + visits so payment auto-marks the
          // scheduled visits prepaid. Empty service type → display-only flag.
          coverageServiceType: trimmedService,
          coverageVisitCount:
            trimmedService && coverageVisitsValid ? parsedVisits : undefined,
          // For a NEW term, send the visible cadence so what the form shows is
          // what gets seeded (the server's label-first inference would otherwise
          // override the displayed default). For an EXISTING term, omit it
          // unless explicit, so an unrelated edit never overwrites a legacy
          // null-cadence term's inferred schedule with the default.
          coverageCadence:
            trimmedService && (!existing || cadenceExplicit)
              ? cadence
              : undefined,
        }),
      }));
      onSaved(existing ? "Annual prepay updated" : "Marked as annual prepay");
    } catch (err) {
      onError(`Annual prepay failed: ${err.message}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const handleRemove = async () => {
    if (loading || readError) return;
    if (savingRef.current) return;
    if (removing) return;
    if (
      !confirm(
        "Remove the annual prepay flag from this invoice?\n\nUse this only for an invoice marked by mistake. It cancels the prepay coverage, not just the banner: visit invoices it covered are owed again and their payment reminders restart, and the customer goes back to regular billing. To end a paid prepay, refund it instead.",
      )
    )
      return;
    savingRef.current = true;
    setActionError("");
    setRemoving(true);
    try {
      await adminFetch(`/admin/invoices/${invoice.id}/annual-prepay`, {
        method: "DELETE",
      });
      onSaved("Annual prepay removed");
    } catch (err) {
      onError(`Remove failed: ${err.message}`);
    } finally {
      savingRef.current = false;
      setRemoving(false);
    }
  };
  return (
    <Dialog
      open={true}
      layer={400}
      onClose={saving || removing ? undefined : onClose}
    >
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>
          {existing ? "Annual prepay" : "Mark as annual prepay"}
        </DialogTitle>
        {loading ? (
          <ActionFeedback>Loading annual prepay…</ActionFeedback>
        ) : readError ? (
          <ActionFeedback
            error
            onRetry={() => setReadAttempt((attempt) => attempt + 1)}
          >
            {readError}
          </ActionFeedback>
        ) : null}
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        <div
          style={{
            marginBottom: 16,
          }}
          className="text-ui-body text-ink-secondary"
        >
          Invoice #{invoice.invoice_number} · {invoice.first_name}{" "}
          {invoice.last_name}
        </div>
        <div
          style={{
            padding: "10px 12px",
            border: "1px solid #E4E4E7",
            lineHeight: 1.45,
          }}
          className="bg-zinc-100 rounded-md text-ui-body text-ink-secondary"
        >
          Adds the "Annual prepayment" coverage banner to the customer's invoice
          (pay page + PDF), showing the dates this payment covers. Use it for a
          customer paying a full year up front. With a service type + visit
          count set below, paying this invoice also auto-marks that many
          scheduled visits prepaid, so completing them won't re-bill the
          customer.
        </div>
        <Field label={<>Coverage start</>} className="min-w-0">
          <Input
            type="date"
            value={start}
            onChange={(e) => setStart(e.target.value)}
            disabled={loading || !!readError || saving || removing}
          />
        </Field>
        <Field label={<>Term length (months)</>} className="min-w-0">
          <Input
            type="number"
            min={1}
            max={60}
            value={months}
            onChange={(e) => setMonths(e.target.value)}
            disabled={loading || !!readError || saving || removing}
          />
        </Field>
        <Field label={<>Service type covered</>} className="min-w-0">
          <Input
            value={serviceType}
            onChange={(e) => setServiceType(e.target.value.slice(0, 100))}
            placeholder="e.g. Quarterly Pest Control"
            disabled={loading || !!readError || saving || removing}
          />
        </Field>
        <div
          style={{
            marginTop: 4,
          }}
          className="text-ui-body text-ink-secondary"
        >
          Match the scheduled visits this covers. Leave blank for a display-only
          flag (no auto-prepaid visits).
        </div>
        <div
          style={{
            display: "flex",
            gap: 12,
          }}
        >
          <div
            style={{
              flex: 1,
            }}
          >
            <Field label={<>Cadence</>} className="min-w-0">
              <Select
                value={cadence}
                onChange={(e) => handleCadenceChange(e.target.value)}
                disabled={
                  loading ||
                  !!readError ||
                  saving ||
                  removing ||
                  saving ||
                  removing
                }
              >
                {annualPrepayCadenceOptionsFor(cadence, loadedCadence).map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <div
            style={{
              flex: 1,
            }}
          >
            <Field label={<>Visits covered</>} className="min-w-0">
              <Input
                type="number"
                min={1}
                max={24}
                value={visitCount}
                onChange={(e) => setVisitCount(e.target.value)}
                disabled={
                  loading ||
                  !!readError ||
                  saving ||
                  removing ||
                  saving ||
                  removing
                }
              />
            </Field>
          </div>
        </div>
        {coverageInvalid && (
          <div
            style={{
              marginTop: 4,
            }}
            className="text-ui-body text-alert-fg"
          >
            Enter a visit count (1–24) for this service type, or clear the
            service type for a display-only flag.
          </div>
        )}
        <Field label={<>Plan label</>} className="min-w-0">
          <Input
            value={planLabel}
            onChange={(e) => setPlanLabel(e.target.value.slice(0, 120))}
            placeholder="e.g. WaveGuard Bronze Annual Prepay"
            disabled={loading || !!readError || saving || removing}
          />
        </Field>
        <Field label={<>Prepay amount</>} className="min-w-0">
          <Input
            type="number"
            min={0}
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            disabled={loading || !!readError || saving || removing}
          />
        </Field>
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "space-between",
            alignItems: "center",
            marginTop: 22,
          }}
        >
          <div>
            {existing && (
              <Button
                onClick={handleRemove}
                onClickCapture={(event) =>
                  event.currentTarget.focus({
                    preventScroll: true,
                  })
                }
                className="min-w-11"
                disabled={
                  loading ||
                  !!readError ||
                  saving ||
                  removing ||
                  removing ||
                  saving
                }
                variant="danger"
              >
                {removing ? "Removing…" : "Remove"}
              </Button>
            )}
          </div>
          <div
            style={{
              display: "flex",
              gap: 8,
            }}
          >
            <Button
              onClick={onClose}
              disabled={saving || removing}
              variant={"secondary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
            >
              Cancel
            </Button>
            <Button
              onClick={handleSave}
              variant={"primary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
              loading={saving}
              disabled={
                loading ||
                !!readError ||
                saving ||
                removing ||
                saving ||
                removing ||
                loading ||
                coverageInvalid
              }
            >
              {existing ? "Update" : "Mark prepaid"}
            </Button>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  );
}
function todayDateInput() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}
function addDaysDateInput(dateString, days) {
  const date = new Date(`${dateString}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
// One message when the plan dates cannot be used, else "". Dates are YYYY-MM-DD, so they compare as text; `today` is Eastern.
// The server enforces the same rules.
function planDateProblem({ today, planStartDate, nextPaymentDate }) {
  if (planStartDate && planStartDate < today) return "Start date cannot be in the past.";
  if (nextPaymentDate && nextPaymentDate < today) return "Next payment cannot be in the past.";
  if (planStartDate && nextPaymentDate && nextPaymentDate < planStartDate) {
    return "Next payment cannot be before the start date.";
  }
  return "";
}

function laterDate(a, b) {
  return b && b > a ? b : a;
}

const PLAN_EMAIL_REASONS = {
  missing_email: "no email on file",
  billing_email_not_selected: "billing emails are off for this customer",
};
// Creating a plan emails it to the customer. Exported for tests.
export function paymentPlanCreatedToast(email) {
  if (email?.ok) return ["Payment plan created and emailed", "ok"];
  // A send that broke off can still have reached the customer.
  if (email?.error && !email.skipped) {
    return [`Payment plan created, but the customer's email is not confirmed: ${email.error}`, "error"];
  }
  const why =
    PLAN_EMAIL_REASONS[email?.reason] || email?.error || "the email did not send";
  return [`Payment plan created, but not emailed to the customer: ${why}`, "error"];
}

function PaymentPlanModal({
  invoice,
  isMobile,
  onClose,
  onCreated,
  onError: reportError,
}) {
  const savingRef = useRef(false);
  const [actionError, setActionError] = useState("");
  const onError = (message) => {
    setActionError(message);
    reportError(message);
  };
  // The plan covers what is still owed (total less account credit less money
  // already received), never the original invoice total. The server clamps to
  // the same figure and stays the authority.
  const owed = invoiceStillOwed(invoice);
  const startDate = todayDateInput();
  const [paymentAmount, setPaymentAmount] = useState(
    Number.isFinite(owed) && owed > 0
      ? (Math.ceil((owed / 3) * 100) / 100).toFixed(2)
      : "",
  );
  const [paymentFrequency, setPaymentFrequency] = useState("monthly");
  const [planStartDate, setPlanStartDate] = useState(startDate);
  const [nextPaymentDate, setNextPaymentDate] = useState(
    addDaysDateInput(startDate, 30),
  );
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const amount = Number(paymentAmount);
  const validAmount =
    Number.isFinite(amount) &&
    amount > 0 &&
    Math.round(amount * 100) <= Math.round(owed * 100);
  const dateProblem = planDateProblem({ today: startDate, planStartDate, nextPaymentDate });
  const createDisabled =
    saving || !validAmount || !nextPaymentDate || !planStartDate || Boolean(dateProblem);
  const createPlan = async () => {
    if (savingRef.current) return;
    if (createDisabled) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      const res = await adminFetch(`/admin/invoices/${invoice.id}/payment-plan`, {
        method: "POST",
        body: JSON.stringify({
          totalBalance: owed,
          paymentAmount: amount,
          paymentFrequency,
          planStartDate,
          nextPaymentDate,
          notes: notes.trim() || undefined,
        }),
      });
      onCreated(res.email);
    } catch (err) {
      onError(`Payment plan failed: ${err.message}`);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  const frequencyChoice = (key, label) => (
    <Button
      key={key}
      type="button"
      onClick={() => setPaymentFrequency(key)}
      style={{
        flex: 1,
      }}
      variant={paymentFrequency === key ? "primary" : "secondary"}
      onClickCapture={(event) =>
        event.currentTarget.focus({
          preventScroll: true,
        })
      }
      className="min-w-11"
      disabled={saving}
      aria-pressed={paymentFrequency === key}
    >
      {label}
    </Button>
  );
  return (
    <Dialog open={true} onClose={saving ? undefined : onClose} layer={400}>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>Create payment plan</DialogTitle>
        {actionError && <ActionFeedback error>{actionError}</ActionFeedback>}
        <div
          style={{
            marginBottom: 20,
          }}
          className="text-ui-body text-ink-secondary"
        >
          Invoice #{invoice.invoice_number} · ${owed.toFixed(2)} owed ·{" "}
          {invoice.first_name} {invoice.last_name}
        </div>
        <Field label={<>Payment amount</>} className="min-w-0">
          <Input
            type="number"
            min="0.01"
            step="0.01"
            value={paymentAmount}
            onChange={(e) => setPaymentAmount(e.target.value)}
            disabled={saving}
          />
        </Field>
        {!validAmount && (
          <div
            style={{
              marginTop: 6,
            }}
            className="text-alert-fg text-ui-body"
          >
            {owed > 0
              ? `Enter an amount greater than $0 and no more than $${owed.toFixed(2)}.`
              : "Nothing is owed on this invoice."}
          </div>
        )}
        <label
          style={{
            display: "block",
            margin: "16px 0 8px",
          }}
          className="text-ui-body font-medium text-zinc-900"
        >
          Frequency
        </label>
        <div
          style={{
            display: "flex",
            gap: 6,
            marginBottom: 16,
          }}
        >
          {frequencyChoice("weekly", "Weekly")}
          {frequencyChoice("biweekly", "Biweekly")}
          {frequencyChoice("monthly", "Monthly")}
        </div>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
            gap: 12,
          }}
        >
          <div>
            <Field label={<>Start date</>} className="min-w-0">
              <Input
                type="date"
                value={planStartDate}
                min={startDate}
                onChange={(e) => setPlanStartDate(e.target.value)}
                disabled={saving}
              />
            </Field>
          </div>
          <div>
            <Field label={<>Next payment</>} className="min-w-0">
              <Input
                type="date"
                value={nextPaymentDate}
                min={laterDate(startDate, planStartDate)}
                onChange={(e) => setNextPaymentDate(e.target.value)}
                disabled={saving}
              />
            </Field>
          </div>
        </div>
        {dateProblem && (
          <div className="text-alert-fg text-ui-body" role="alert">
            {dateProblem}
          </div>
        )}
        <Field label={<>Note (optional)</>} className="min-w-0">
          <Textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value.slice(0, 500))}
            placeholder="e.g. Customer requested three monthly payments"
            rows={3}
            style={{
              resize: "vertical",
            }}
            disabled={saving}
          />
        </Field>
        <div
          style={{
            marginTop: 14,
            padding: "10px 12px",
            border: "1px solid #E4E4E7",
            lineHeight: 1.45,
          }}
          className="bg-zinc-100 rounded-md text-ui-body text-ink-secondary"
        >
          Creates the plan, adds an invoice timeline entry, and sends the
          customer the payment plan confirmation email.
        </div>
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "flex-end",
            marginTop: 20,
          }}
        >
          <Button
            onClick={onClose}
            disabled={saving}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
          >
            Cancel
          </Button>
          <Button
            onClick={createPlan}
            disabled={createDisabled}
            variant={"primary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={saving}
          >
            {"Create plan"}
          </Button>
        </div>
      </DialogBody>
    </Dialog>
  );
}

// ── Create Invoice ──
function CreateInvoice({
  showToast: reportToast,
  onCreated,
  editInvoice,
  isMobile,
  onPendingChange,
  onDirtyChange,
}) {
  const [discountsLoading, setDiscountsLoading] = useState(true);
  const [discountsError, setDiscountsError] = useState("");
  const [discountsAttempt, setDiscountsAttempt] = useState(0);
  const [customerSearchLoading, setCustomerSearchLoading] = useState(false);
  const [customerSearchError, setCustomerSearchError] = useState("");
  const [customerSearchAttempt, setCustomerSearchAttempt] = useState(0);
  const [serviceRecordsError, setServiceRecordsError] = useState("");
  const [serviceRecordsAttempt, setServiceRecordsAttempt] = useState(0);
  const [serviceSearchLoading, setServiceSearchLoading] = useState(false);
  const [serviceSearchError, setServiceSearchError] = useState("");
  const [serviceSearchAttempt, setServiceSearchAttempt] = useState(0);
  const [actionError, setActionError] = useState("");
  const showToast = (message, tone = "ok") => {
    if (tone === "error" || message.startsWith("Error:"))
      setActionError(message);
    reportToast(message, tone);
  };
  const savingRef = useRef(false);
  const aiNotesLoadingRef = useRef(false);
  const aiMessageLoadingRef = useRef(false);
  // Set ({ invoice, reason }) when POST /admin/invoices succeeded but
  // /schedule-send failed: the invoice row EXISTS, so the editable builder
  // must not render for it again — every editable-retry variant leaked
  // (duplicate create on customer reselect, un-synced fields/attachments).
  // A recovery panel replaces the form and operates only on the persisted
  // row: adjust time + retry schedule, send now, or keep as draft.
  const [pendingScheduleInvoice, setPendingScheduleInvoice] = useState(null);
  const [retryScheduleAt, setRetryScheduleAt] = useState("");
  const editMode = !!editInvoice;
  // Editing an invoice the customer already received: the copy in their inbox
  // is stale until Adam resends, so the form shows a reminder and the save
  // path prompts the resend modal.
  const editingDelivered =
    editMode && ["sent", "viewed", "overdue"].includes(editInvoice.status);
  // One-tap AI summary (pulls context from the linked visit + source toggles).
  // Off by default; the base "Write with AI" still works from typed input + lines.
  // GATE_DISCOUNT_STACKING (slice 5 of #4405): the same gate
  // InvoiceService.create/calculateUpdateFinancials read server-side. The
  // form's own two discount previews (addDiscountToLine's per-pick sizing,
  // and the aggregate discount total below) compound through
  // client/src/lib/discountStack.js — the parity-tested mirror of the
  // server engine — ONLY when this reads true; otherwise they keep the
  // exact pre-lane additive math, byte-identical. `known` is deliberately
  // unused here: the hook's own fail-closed default (enabled:false while
  // unconfirmed) is exactly the right preview behavior — never show a
  // compounded (lower) discount the server might not actually honor yet.
  const { enabled: stackingEnabled } = useDiscountStackingState();
  // GATE_DISCOUNT_STACKING: revalidate the gate immediately before any
  // money POST (useDiscountStacking.js's own documented contract) — the
  // polling behind stackingEnabled above narrows the window but cannot
  // close it. If the live answer has moved since the preview above ran,
  // the totals on screen are not what the server will save, so the
  // submission must stop rather than silently bill the other regime.
  // Codex pre-push audit P1 (round 1 on PR #4655): a submit-time probe
  // FAILURE also has to refuse — ensureStackingFresh() fails closed to
  // {enabled:false, known:false} on an unreachable API (exactly right for
  // the PREVIEW above, which must never show a compounded discount the
  // server hasn't confirmed), but a bare enabled-equality check here would
  // let that same false-while-unknown answer match an already-additive
  // preview and let the submit through — even though the LIVE gate could
  // genuinely be on, in which case the server compounds while this just
  // posted additive totals. known:false must always refuse, independent
  // of whether enabled happens to equal stackingEnabled.
  // Codex round 2 / coordinator ruling: gated by invoiceSubmitNeedsStackingCheck
  // — a discount-free save (no discount line items, gate not confirmed on)
  // never even calls the probe, so a transient failure or outage on
  // /admin/discounts/stacking can never block an ordinary, discount-free
  // invoice save.
  // Codex pre-push audit P1 (round 4 on PR #4655): this probe only confirms
  // the gate value for THIS request — the write that follows carried no
  // expected value of its own, so a gate flip (or a rolling deploy routing
  // the probe and the write to pods with different values) between the two
  // requests let this check pass while the server saved under the OPPOSITE
  // arithmetic regime. Returns the CONFIRMED gate value this preview ran
  // under ({ ok: true, expectedStacking }) so the caller can bind it to the
  // write body — undefined when the check didn't run at all (an ordinary
  // discount-free save, same invoiceSubmitNeedsStackingCheck gating as
  // before), so the server's own check stays backward-compatible (no field
  // ⇒ no check) for that submission.
  const stackingStillFresh = async () => {
    if (!invoiceSubmitNeedsStackingCheck(lineItems, stackingEnabled)) {
      return { ok: true, expectedStacking: undefined };
    }
    const fresh = await ensureStackingFresh();
    if (!stackingProbeMatchesPreview(fresh, stackingEnabled)) {
      showToast(
        "Discount rules just changed — refresh this form and re-apply any discounts before saving",
        "error",
      );
      return { ok: false, expectedStacking: undefined };
    }
    return { ok: true, expectedStacking: fresh.enabled };
  };
  const aiSummaryEnabled = useFeatureFlag("ff_invoice_ai_summary");
  // Optional AI-assisted personal thank-you message in the invoice email body
  // (separate from the service summary). Off by default.
  const emailMessageEnabled = useFeatureFlag("ff_invoice_email_message");
  function defaultServiceDate() {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date());
    const get = (type) => parts.find((part) => part.type === type)?.value;
    return `${get("year")}-${get("month")}-${get("day")}`;
  }
  const newLineItem = () => ({
    client_id: `li_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    description: "",
    quantity: 1,
    unit_price: 0,
  });
  const [customerQuery, setCustomerQuery] = useState("");
  const [customers, setCustomers] = useState([]);
  const [selectedCustomer, setSelectedCustomer] = useState(null);
  const [serviceRecords, setServiceRecords] = useState([]);
  const [selectedService, setSelectedService] = useState(null);
  const [serviceDate, setServiceDate] = useState(defaultServiceDate);
  const [lineItems, setLineItems] = useState(() => [newLineItem()]);
  // Multi-property invoices: the customer's saved properties a service line
  // may name. The picker renders only with 2+ properties; one property needs
  // no choice.
  const [customerProperties, setCustomerProperties] = useState([]);
  const primaryPropertyId =
    customerProperties.find((p) => p.is_primary)?.id ||
    customerProperties[0]?.id ||
    null;
  const [notes, setNotes] = useState("");
  const [emailMessage, setEmailMessage] = useState("");
  const [aiMessageLoading, setAiMessageLoading] = useState(false);
  const [title, setTitle] = useState("");
  const [saving, setSaving] = useState(false);
  const [sendTiming, setSendTiming] = useState("now");
  const [sendCustomAt, setSendCustomAt] = useState("");
  const [dueTiming, setDueTiming] = useState("today");
  const [dueCustomDate, setDueCustomDate] = useState("");
  const [requestReview, setRequestReview] = useState(false);
  const [reviewTiming, setReviewTiming] = useState("120");
  const [reviewCustomAt, setReviewCustomAt] = useState("");
  const [serviceSearchIdx, setServiceSearchIdx] = useState(null);
  const [serviceResults, setServiceResults] = useState([]);
  const [availableDiscounts, setAvailableDiscounts] = useState([]);
  // Codex pre-push audit P2 (round 6 on PR #4655): EVERY discounts row
  // (active or retired/hidden) from the SAME fetch — GET /api/admin/discounts
  // itself returns the full catalog unfiltered; only availableDiscounts
  // narrows it to active+visible for the PICKER's selectable list.
  // chosenDiscountRowsForGroupCheck below reads THIS map instead, so a
  // persisted discount retired since it was applied still surfaces its
  // stack_group for the conflict filter — mirrors
  // server/services/invoice.js's loadTrustedGroupConflictMeta exactly (a
  // retired row still blocks a same-group pick; it is never re-added as a
  // SELECTABLE option, only consulted for the conflict check).
  const [allDiscountRowById, setAllDiscountRowById] = useState(new Map());
  const [discountSearchIdx, setDiscountSearchIdx] = useState(null);
  const [discountQueries, setDiscountQueries] = useState({});
  // Slice 8 of #4405: the invoice-wide (document-scope) discount/credit
  // picker — its own open/closed flag, since it isn't tied to a line
  // index like discountSearchIdx. discountQueries.__document__ holds its
  // search text, reusing the same query-state map as every per-line field.
  const [documentDiscountSearchOpen, setDocumentDiscountSearchOpen] = useState(false);
  const [aiNotesLoading, setAiNotesLoading] = useState(false);
  const [aiSources, setAiSources] = useState({
    jobSummary: true,
    forms: true,
    lineItems: true,
  });
  const [queuedAttachments, setQueuedAttachments] = useState([]);
  const attachmentInputRef = useRef(null);
  // Snapshot of the line items as loaded in edit mode, so a save that didn't
  // touch them can omit line_items entirely and skip the server retotal —
  // which would otherwise revalidate (and reject) discounts that have since
  // been disabled/hidden on an otherwise-valid open draft.
  const editLineItemsBaselineRef = useRef(null);
  // Codex pre-push audit P1 (round 4 on PR #4655): client_ids that existed
  // on the invoice AS LOADED (edit mode only — stays empty on create, same
  // as the server's own persistedClientIds default) — mirrors
  // server/services/invoice.js's calculateUpdateFinancials exactly, so a
  // discount row this form itself created previews frozen at its SAVED
  // dollars once it's persisted, not live-recomputed from the catalog.
  const persistedClientIdsRef = useRef(new Set());

  // Load active, invoice-visible discounts once. Tier discounts are included here
  // for explicit line-level selection; customer tier never applies a hidden discount.
  const builderBusy = saving || aiNotesLoading || aiMessageLoading;
  // A mic (Notes or thank-you) is recording or transcribing: its words are still on the way, so
  // Create / Save and the AI writers wait for them. Kept apart from builderBusy, which also
  // disables the mics: a mic that went busy while recording could not be tapped to stop.
  const dictationPending = useDictationPending();
  useEffect(() => {
    onPendingChange(saving || aiNotesLoading || aiMessageLoading);
    return () => onPendingChange(false);
  }, [saving, aiNotesLoading, aiMessageLoading, onPendingChange]);
  // Unsaved work = the editable fields differ from how the form looked right
  // after mount. Only mount effects fill those fields without the operator
  // (the edit prefill, the create-mode line cleanup), and their updates land in
  // the same re-render as `draftReady`, so the baseline is taken there — before
  // anyone can type, and never waiting on a slow fetch. Later loads (discounts,
  // properties in edit mode, searches) do not write these fields.
  const draftSnapshot = JSON.stringify([
    selectedCustomer,
    selectedService,
    serviceDate,
    lineItems,
    notes,
    emailMessage,
    title,
    sendTiming,
    sendCustomAt,
    dueTiming,
    dueCustomDate,
    requestReview,
    reviewTiming,
    reviewCustomAt,
    queuedAttachments.map((f) => [f.name, f.size, f.lastModified]),
  ]);
  const draftBaselineRef = useRef(null);
  const [draftReady, setDraftReady] = useState(false);
  useEffect(() => { setDraftReady(true); }, []);
  // The schedule-retry panel shows only after the invoice row exists, so the
  // form holds nothing left to lose there.
  const draftSaved = !!pendingScheduleInvoice;
  useEffect(() => {
    if (!draftReady) return;
    if (draftBaselineRef.current === null)
      draftBaselineRef.current = draftSnapshot;
    onDirtyChange(!draftSaved && draftBaselineRef.current !== draftSnapshot);
  }, [draftReady, draftSaved, draftSnapshot, onDirtyChange]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    let alive = true;
    setDiscountsLoading(true);
    setDiscountsError("");
    adminFetch("/admin/discounts")
      .then((data) => {
        if (!alive) return;
        const rows = Array.isArray(data) ? data : data.discounts || [];
        setAvailableDiscounts(
          rows.filter((discount) => discount.is_active && discount.show_in_invoices),
        );
        setAllDiscountRowById(new Map(rows.map((d) => [String(d.id), d])));
      })
      .catch((error) => {
        if (alive) setDiscountsError(error.message || "Discounts unavailable");
      })
      .finally(() => {
        if (alive) setDiscountsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [discountsAttempt]);

  // Edit mode: prefill the builder from the existing draft. Only the fields
  // the PUT /admin/invoices/:id route actually persists are loaded into editable
  // state (line items, notes, due date); the customer and service date are shown
  // read-only because the update route never rewrites them. We use the customer's
  // CURRENT property_type (from the list row) for taxability — the server
  // retotal forces residential tax to zero regardless of the stored rate, so
  // deriving taxability from the stored rate would mismatch the saved total when
  // a customer's type changed after the invoice was created.
  useEffect(() => {
    if (!editMode) return;
    setSelectedCustomer({
      id: editInvoice.customer_id,
      first_name: editInvoice.first_name,
      last_name: editInvoice.last_name,
      phone: editInvoice.phone,
      email: editInvoice.email,
      waveguard_tier: editInvoice.waveguard_tier,
      property_type:
        editInvoice.property_type ||
        (Number(editInvoice.tax_rate) > 0 ? "commercial" : "residential"),
    });
    const stored =
      typeof editInvoice.line_items === "string"
        ? (() => {
            try {
              return JSON.parse(editInvoice.line_items);
            } catch {
              return [];
            }
          })()
        : editInvoice.line_items || [];
    // Codex pre-push audit P1 (round 6 on PR #4655): freeze only client_ids
    // that were ACTUALLY persisted — read from `stored` (the raw parsed
    // JSON) BEFORE the fallback-id synthesis below, mirroring
    // server/services/invoice.js's own persistedClientIds exactly
    // (parseInvoiceLineItems(invoice?.line_items).map(i => i?.client_id)
    // .filter(Boolean)). A legacy catalog-backed row saved with no
    // client_id at all gets one synthesized here purely for React keys/
    // reprice bookkeeping — that synthetic id must never count as
    // persisted, or a $100→$200 edit on its parent line would keep
    // previewing its saved $10 discount frozen while the server (which
    // never sees this synthetic id) correctly recomputes $20.
    const persistedIdsFromStored = new Set(
      (Array.isArray(stored) ? stored : [])
        .map((item) => item?.client_id)
        .filter(Boolean),
    );
    const prefilled = (Array.isArray(stored) ? stored : []).map((item) => ({
      ...item,
      client_id: item.client_id || newLineItem().client_id,
    }));
    const initialLineItems = prefilled.length ? prefilled : [newLineItem()];
    setLineItems(initialLineItems);
    editLineItemsBaselineRef.current = JSON.stringify(initialLineItems);
    persistedClientIdsRef.current = persistedIdsFromStored;
    setNotes(editInvoice.notes || "");
    setEmailMessage(editInvoice.email_message || "");
    setTitle(editInvoice.title || "");
    const due = invoiceDateOnly(editInvoice.due_date);
    if (due) {
      setDueTiming("custom");
      setDueCustomDate(due);
    }
    const svc = invoiceDateOnly(editInvoice.service_date);
    if (svc) setServiceDate(svc);
    // Deliberately keyed on the edited invoice only (react-hooks/
    // exhaustive-deps isn't configured in the errors-only lint config — a
    // disable directive for it is itself an unknown-rule error).
  }, [editMode, editInvoice]);

  // Customer search
  useEffect(() => {
    if (editMode) return;
    let alive = true;
    setCustomerSearchError("");
    setCustomers([]);
    const cleanedQuery = cleanSearchInput(customerQuery);
    if (cleanedQuery.length < 2) {
      setCustomerSearchLoading(false);
      return;
    }
    setCustomerSearchLoading(true);
    const timer = setTimeout(() => {
      adminFetch(
        "/admin/invoices/customers/search?q=" +
          encodeURIComponent(cleanedQuery),
      )
        .then((data) => {
          if (alive) setCustomers(data.customers || []);
        })
        .catch((error) => {
          if (alive)
            setCustomerSearchError(
              error.message || "Customer search unavailable",
            );
        })
        .finally(() => {
          if (alive) setCustomerSearchLoading(false);
        });
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [customerQuery, customerSearchAttempt, editMode]);

  // Load service records when customer selected (skip in edit mode — the
  // service-history linker is hidden and the update route can't relink it).
  useEffect(() => {
    let alive = true;
    setServiceRecords([]);
    setServiceRecordsError("");
    if (editMode || !selectedCustomer) return;
    adminFetch("/admin/invoices/service-records/" + selectedCustomer.id)
      .then((data) => {
        if (alive) setServiceRecords(data.records || []);
      })
      .catch((error) => {
        if (alive)
          setServiceRecordsError(
            error.message || "Service history unavailable",
          );
      });
    return () => {
      alive = false;
    };
  }, [selectedCustomer, serviceRecordsAttempt, editMode]);

  // Load the customer's saved properties (create and edit) for the per-line
  // property picker. Service lines with no property default to the primary
  // once the list is known, so every line names a property when 2+ exist.
  const customerIdForProperties =
    selectedCustomer?.id || editInvoice?.customer_id || null;
  useEffect(() => {
    let alive = true;
    setCustomerProperties([]);
    // A property belongs to ONE customer: on create, changing (or clearing)
    // the customer drops every line's property so a stale id from the previous
    // customer can never reach the server's ownership check.
    const stripLineProperties = (items) =>
      items.map(({ property_id: _pid, property_address: _addr, ...rest }) => rest);
    if (!editMode) setLineItems((current) => stripLineProperties(current));
    if (!customerIdForProperties) return;
    adminFetch(
      "/admin/invoices/customers/" + customerIdForProperties + "/properties",
    )
      .then((data) => {
        if (!alive) return;
        const properties = Array.isArray(data?.properties)
          ? data.properties
          : [];
        setCustomerProperties(properties);
        // Edit mode never rewrites the loaded lines (the save's dirty check
        // compares them to the stored baseline) and defaults nothing.
        if (properties.length < 2 || editMode) return;
        const primaryId =
          properties.find((p) => p.is_primary)?.id || properties[0]?.id;
        if (!primaryId) return;
        setLineItems((current) =>
          current.map((item) =>
            item._kind !== "discount" && !item.property_id
              ? { ...item, property_id: primaryId }
              : item,
          ),
        );
      })
      .catch(() => {
        // Properties are optional: a failed read leaves the editor flat.
        if (alive) setCustomerProperties([]);
      });
    return () => {
      alive = false;
    };
  }, [customerIdForProperties, editMode]);
  // On CREATE, a service line sent without a property when the customer has
  // 2+ saved properties names the primary, so a new multi-property invoice
  // never has a line that would keep the documents flat. On an EDIT nothing is
  // defaulted: a stored line's property is whatever the operator set, and a
  // legacy invoice's untagged lines are never relabeled to the primary (the
  // service may not have been performed there) — the renderer keeps such an
  // invoice flat.
  const withDefaultLineProperties = (items) => {
    const eligible =
      !editMode && customerProperties.length >= 2 && primaryPropertyId;
    if (!eligible) return items;
    return items.map((item) =>
      item._kind !== "discount" && !item.property_id
        ? { ...item, property_id: primaryPropertyId }
        : item,
    );
  };

  // Service library search for active line item
  useEffect(() => {
    let alive = true;
    setServiceResults([]);
    setServiceSearchError("");
    const query =
      serviceSearchIdx === null
        ? ""
        : cleanSearchInput(lineItems[serviceSearchIdx]?.description || "");
    if (query.length < 2) {
      setServiceSearchLoading(false);
      return;
    }
    setServiceSearchLoading(true);
    const timer = setTimeout(() => {
      adminFetch(
        "/admin/services?search=" +
          encodeURIComponent(query) +
          "&is_active=true&picker=1&limit=10",
      )
        .then((data) => {
          if (alive) setServiceResults(data.services || []);
        })
        .catch((error) => {
          if (alive)
            setServiceSearchError(
              error.message || "Service catalog unavailable",
            );
        })
        .finally(() => {
          if (alive) setServiceSearchLoading(false);
        });
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [serviceSearchIdx, lineItems, serviceSearchAttempt]);
  // GitHub review round 1 P1 (PR #4659): stamps service_key/service_category
  // onto the picked line — the SAME two fields a scheduled-service
  // invoice line already snapshots (buildScheduledServiceInvoiceLines,
  // server-side) — so a document-wide catalog pick's OWN
  // service_key_filter/_category_filter (e.g. the waveguard_member_wdo
  // seed, restricted to wdo_inspection) has real per-line data to scope
  // against on a hand-built admin invoice too, not just an
  // auto-generated one. GET /admin/services already returns both
  // (service-library.js's SERVICE_COLS) — this just carries them onto
  // the line the operator actually picked.
  const pickService = (i, svc) => {
    const updated = [...lineItems];
    updated[i] = {
      ...updated[i],
      _kind: "service",
      description: svc.name,
      unit_price: Number(svc.base_price) || updated[i].unit_price || 0,
      service_key: svc.service_key || null,
      service_category: svc.category || null,
    };
    // Codex pre-push audit P1 (round 2 on PR #4659, follow-up to the
    // updateLineItem fix): picking a service changes the line's OWN
    // scope, which can change what a SIBLING document-wide discount
    // resolves to (e.g. re-selecting the WDO service after a prior
    // scope-clearing rename had zeroed a WDO-scoped credit) — but
    // setLineItems(updated) alone never recomputes any other row's
    // displayed dollars, only this line's own fields. Reproduced: apply
    // a WDO-scoped $200 discount, edit the service text so the credit
    // zeroes, then re-pick WDO — the credit field stayed blank/$0 while
    // the aggregate preview and the submitted discount were already
    // $200 again, a preview/row mismatch. repriceAllFreshDiscounts is
    // the SAME call updateLineItem's own scope-clearing branch already
    // makes for exactly this reason.
    setLineItems(repriceAllFreshDiscounts({
      lineItems: updated,
      availableDiscounts,
      stackingEnabled,
      persistedClientIds: persistedClientIdsRef.current,
    }));
    setServiceSearchIdx(null);
    setServiceResults([]);
  };
  const isCustomAmountDiscount = (d) =>
    d.discount_type === "variable_amount" ||
    (d.discount_type === "fixed_amount" &&
      (d.discount_key === "custom_dollar" || !(Number(d.amount) > 0)));
  const isCustomPercentageDiscount = (d) =>
    d.discount_type === "variable_percentage" ||
    (d.discount_type === "percentage" &&
      (d.discount_key === "custom_percent" || !(Number(d.amount) > 0)));
  const formatDiscountLabel = (d) =>
    d.discount_type === "percentage" ||
    d.discount_type === "variable_percentage"
      ? isCustomPercentageDiscount(d)
        ? "custom %"
        : `${Number(d.amount)}%`
      : d.discount_type === "fixed_amount" ||
          d.discount_type === "variable_amount"
        ? isCustomAmountDiscount(d)
          ? "custom $"
          : `$${Number(d.amount).toFixed(2)}`
        : d.discount_type === "free_service"
          ? "free"
          : "";
  const roundMoney = (value) => Math.round((Number(value) || 0) * 100) / 100;
  const getCustomDiscountValue = (discount, parent, baseAmount) => {
    if (isCustomAmountDiscount(discount)) {
      const raw = window.prompt(
        `Discount amount for ${parent.description || "this line"} ($)`,
        Number(discount.amount) > 0 ? Number(discount.amount).toFixed(2) : "",
      );
      if (raw === null) return null;
      const customAmount = roundMoney(raw);
      if (!(customAmount > 0)) {
        showToast("Enter a discount amount greater than $0");
        return null;
      }
      return {
        dollars: Math.min(baseAmount, customAmount),
        custom_discount_amount: customAmount,
      };
    }
    if (isCustomPercentageDiscount(discount)) {
      const raw = window.prompt(
        `Discount percentage for ${parent.description || "this line"} (%)`,
        Number(discount.amount) > 0 ? String(Number(discount.amount)) : "",
      );
      if (raw === null) return null;
      const customPercentage = Number(raw);
      if (
        !Number.isFinite(customPercentage) ||
        customPercentage <= 0 ||
        customPercentage > 100
      ) {
        showToast("Enter a discount percentage between 0 and 100");
        return null;
      }
      return {
        dollars: Math.min(
          baseAmount,
          roundMoney(
            previewDiscount(
              {
                ...discount,
                amount: customPercentage,
              },
              baseAmount,
            ),
          ),
        ),
        custom_discount_percentage: customPercentage,
      };
    }
    return null;
  };
  // GATE_DISCOUNT_STACKING (Codex pre-push audit P2, round 3 on PR #4655):
  // every discount item already on this invoice (any line, or a
  // document-wide credit), reduced to the {stack_group, is_stackable,
  // scope|spansAll} shape client/src/lib/discountStack.js's
  // stackablePresets reads — the SAME shape server/services/invoice.js's
  // assertNewStackGroupConflicts builds from classifiedNegativeItems, so
  // the picker's own idea of "already chosen" matches the server's.
  const chosenDiscountRowsForGroupCheck = () =>
    lineItems
      .filter((i) => i._kind === "discount" && i.discount_id)
      .map((i) => {
        // Codex pre-push audit P2 (round 6): allDiscountRowById (every row,
        // active or retired) — not discountRowById (active-only) — so a
        // retired persisted discount's stack_group still counts here.
        const row = allDiscountRowById.get(String(i.discount_id));
        if (!row) return null;
        return i.discount_for
          ? { ...row, scope: String(i.discount_for) }
          : { ...row, spansAll: true };
      })
      .filter(Boolean);
  const matchingDiscounts = (lineIdx) => {
    const lineKey = lineItems[lineIdx]?.client_id || lineIdx;
    const q = (discountQueries[lineKey] || "").trim().toLowerCase();
    const nameFiltered = q
      ? availableDiscounts.filter((d) =>
          `${d.name || ""} ${d.description || ""} ${formatDiscountLabel(d)}`
            .toLowerCase()
            .includes(q),
        )
      : availableDiscounts;
    // Hide a preset that would conflict with a non-stackable group already
    // on the invoice — an operator could otherwise select Silver then
    // Gold, see a valid-looking (but wrong) compounded total, pass the
    // freshness probe, and only learn of the conflict from the server's
    // 400 on Save. Gate off never enforces groups server-side either (the
    // pre-lane behavior), so this stays a no-op there.
    const groupFiltered = stackingEnabled
      ? stackablePresets(nameFiltered, chosenDiscountRowsForGroupCheck(), {
          scope: lineItems[lineIdx]?.client_id ? String(lineItems[lineIdx].client_id) : undefined,
          spansAll: false,
        })
      : nameFiltered;
    return groupFiltered.slice(0, 10);
  };
  // GATE_DISCOUNT_STACKING: the (type, amount, cap) term a discount LINE
  // ITEM contributes to its line's stack — client mirror of invoice.js's
  // lineItemDiscountTerm. Falls back to a fixed_amount term at the item's
  // OWN already-resolved dollars when its catalog row is no longer
  // available (deactivated since it was added), so a stale pick never
  // breaks the preview.
  const discountRowById = new Map(availableDiscounts.map((d) => [String(d.id), d]));
  const addDiscountToLine = (lineIdx, discount) => {
    const parent = lineItems[lineIdx];
    if (!parent || parent._kind === "discount") return;
    const baseAmount = Math.max(0, lineAmount(parent));
    if (!parent.description || baseAmount <= 0) {
      showToast(
        "Choose a service and enter a price before applying a discount",
      );
      return;
    }
    const custom = getCustomDiscountValue(discount, parent, baseAmount);
    if (
      (isCustomAmountDiscount(discount) ||
        isCustomPercentageDiscount(discount)) &&
      !custom
    )
      return;
    // GATE_DISCOUNT_STACKING: a fresh pick compounds on what this line's
    // OTHER picks already left (owner ruling 2026-09-11, "the lesser of the
    // two") instead of resolving against the line's full gross — the exact
    // canonical order server/services/invoice.js's stackInvoiceDocumentDiscounts
    // will apply once this saves. Gate off keeps the pre-lane per-item
    // sizing (including the old custom.dollars shortcut, unchanged).
    // Codex pre-push audit P2, round 1 on PR #4655: canonical reordering
    // can also change an EXISTING sibling's own share (a new fixed credit
    // sorting ahead of an existing percentage) — repriceLineWithNewDiscountPick
    // recomputes the WHOLE line's picks together and rewrites every
    // FRESH sibling row, not just this new one, so the visible per-row
    // breakdown agrees with the total immediately, not only after Save.
    // Codex pre-push audit P2, round 2: a CUSTOM pick (operator-typed
    // percentage/amount) used to always short-circuit through
    // custom.dollars — computed by getCustomDiscountValue against the
    // line's full gross — even under the gate, so a custom 10% added
    // after an existing $30 fixed credit inserted a read-only $10 row
    // while the aggregate/save both compounded it to $7. A custom pick's
    // OWN entered term now goes through the SAME repriceLineWithNewDiscountPick
    // call as a catalog pick.
    let repricedLineItems = lineItems;
    let dollars;
    if (stackingEnabled) {
      const newTerm = custom
        ? (custom.custom_discount_amount != null
            ? { discountType: "fixed_amount", amount: Number(custom.custom_discount_amount) || 0 }
            : {
                discountType: "percentage",
                amount: Number(custom.custom_discount_percentage) || 0,
                maxDiscountDollars: discount.max_discount_dollars,
              })
        : {
            discountType: discount.discount_type,
            amount: Number(discount.amount) || 0,
            maxDiscountDollars: discount.max_discount_dollars,
          };
      const result = repriceLineWithNewDiscountPick({
        lineItems,
        parentClientId: parent.client_id,
        newTerm,
        discountRowById,
        persistedClientIds: persistedClientIdsRef.current,
      });
      repricedLineItems = result.lineItems;
      dollars = result.dollars;
    } else {
      dollars = custom?.dollars ?? Math.min(baseAmount, roundMoney(previewDiscount(discount, baseAmount)));
    }
    if (dollars <= 0) {
      showToast("Discount has no amount for this line");
      return;
    }
    const discountItem = {
      client_id: `li_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      _kind: "discount",
      discount_id: discount.id,
      discount_key: discount.discount_key || null,
      discount_for: parent.client_id,
      description: `${discount.name} (${parent.description || "line item"})`,
      quantity: 1,
      unit_price: -dollars,
      amount: -dollars,
      is_waveguard_tier_discount: !!discount.is_waveguard_tier_discount,
      ...(custom?.custom_discount_amount
        ? {
            custom_discount_amount: custom.custom_discount_amount,
          }
        : {}),
      ...(custom?.custom_discount_percentage
        ? {
            custom_discount_percentage: custom.custom_discount_percentage,
          }
        : {}),
    };
    const updated = [...repricedLineItems];
    let insertAt = lineIdx + 1;
    while (
      updated[insertAt]?._kind === "discount" &&
      updated[insertAt]?.discount_for === parent.client_id
    )
      insertAt += 1;
    updated.splice(insertAt, 0, discountItem);
    // Pre-push audit P1 (coordinator scope extension, round 2): repriceLineWithNewDiscountPick
    // above only rewrites siblings ON THE SAME LINE — a fresh document-wide
    // (invoice-wide) row's OWN displayed dollars can go stale the same way
    // a same-line sibling's used to (round-1 fix on #4655): its own share
    // of a document-wide fixed credit can shift once this new pick changes
    // canonical order. repriceAllFreshDiscounts already recomputes EVERY
    // fresh discount item, document-wide included, from the SAME engine —
    // a no-op for what repriceLineWithNewDiscountPick just set correctly,
    // and the fix for what it doesn't reach.
    setLineItems(
      stackingEnabled
        ? repriceAllFreshDiscounts({
            lineItems: updated,
            availableDiscounts,
            stackingEnabled,
            persistedClientIds: persistedClientIdsRef.current,
          })
        : updated,
    );
    setDiscountSearchIdx(null);
    setDiscountQueries((prev) => ({
      ...prev,
      [parent.client_id || lineIdx]: "",
    }));
  };
  // Slice 8 of #4405 ("Invoice UI"): the invoice-wide picker's own
  // candidate list — same name search + one-tier stack-group filter as
  // matchingDiscounts above, but scoped as a document-wide (spansAll)
  // pick, so a tier already chosen on ANY line — or already document-wide
  // — hides the rest of its group here too, matching
  // assertNewStackGroupConflicts server-side (invoice.js).
  //
  // Coordinator scope extension (2026-09, after server/services/invoice.js
  // came free of its prior lane): a fresh document-wide catalog pick's
  // discount_id now survives to save — invoice_discounts.discount_id and
  // discounts.times_applied / total_discount_given are recorded
  // correctly, and a saved pick's stack_group membership survives reload
  // (assertNewStackGroupConflicts, server-side) — so a stack-grouped row
  // is safe to offer here again, mirrored by stackablePresets below, same
  // as the per-line picker.
  //
  // Round 2 of this extension additionally restricted this picker to
  // FIXED-type rows only — once a document-wide PERCENTAGE pick was
  // saved, it replayed on the next edit as a flat fixed credit
  // (resolveStoredDiscountLineItem, by design) that ALSO used to decide
  // its canonical-order position, jumping it into the wrong pass and
  // silently changing the invoice's total (reproduced: $50 → $66.67).
  // Round 3 fixes the ROOT cause in discount-stack.js instead (a
  // persisted sortKind/sortValue/sortCap ride along with a frozen term's
  // dollars, so its canonical-order position never moves across a
  // replay — see that file's own module header), so every type this
  // form's math already models correctly is safe to offer here again.
  // free_service stays excluded: a document-wide free_service term would
  // zero out every eligible line's remaining balance at once —
  // untested and unrequested here, unrelated to replay stability.
  //
  // GitHub review round 1 P1 (PR #4659): a catalog row carrying its own
  // service_key_filter / service_category_filter (e.g. the active
  // waveguard_member_wdo seed — 100% off, restricted to wdo_inspection)
  // used to be offered here the SAME as an unscoped row, discarding that
  // restriction and applying it to the WHOLE invoice. Fixed below
  // (invoiceDocumentTerms) by scoping such a pick's own eligibleLines
  // from the row's filter — pickService now stamps service_key/
  // service_category onto a picked line (matching what a scheduled-
  // service invoice line already snapshots), so the SAME
  // invoiceServiceScopeEligibleLines a stored stamp's document scope
  // already uses can resolve a fresh pick's scope too. A scoped row is
  // therefore safe to offer here — worst case (no line matches its
  // filter) resolves to $0, never a silent full-invoice replay.
  const matchingDocumentDiscounts = () => {
    const q = (discountQueries.__document__ || "").trim().toLowerCase();
    const nameFiltered = availableDiscounts.filter((d) => (
      d.discount_type !== "free_service" &&
      (!q || `${d.name || ""} ${d.description || ""} ${formatDiscountLabel(d)}`
        .toLowerCase()
        .includes(q))
    ));
    const groupFiltered = stackingEnabled
      ? stackablePresets(nameFiltered, chosenDiscountRowsForGroupCheck(), {
          spansAll: true,
        })
      : nameFiltered;
    return groupFiltered.slice(0, 10);
  };
  // Slice 8: adds a NEW document-wide (unparented, discount_for: null)
  // discount/credit. #4655 already interleaves an EXISTING one into every
  // stacked computation (computeInvoiceLineDiscountTotal,
  // repriceAllFreshDiscounts, ...) but this form had no picker of its own
  // to add one — "no document-level picker of its own" in its own words.
  // Sizes the new pick by running the SAME repriceAllFreshDiscounts pass
  // every other edit (remove, price change) already runs, over lineItems
  // plus this one placeholder item, instead of a second sizing path that
  // could independently drift from the engine every other picker here
  // already defers to. Rendered only while stackingEnabled (see the JSX
  // below), so there is no gate-off counterpart to this function.
  const addDocumentDiscount = (discount) => {
    if (!(subtotal > 0)) {
      showToast(
        "Enter at least one service line with a price before applying an invoice-wide discount",
      );
      return;
    }
    const custom = getCustomDiscountValue(
      discount,
      { description: "the whole invoice" },
      subtotal,
    );
    if (
      (isCustomAmountDiscount(discount) || isCustomPercentageDiscount(discount)) &&
      !custom
    )
      return;
    const discountItem = {
      client_id: `li_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      _kind: "discount",
      discount_id: discount.id,
      discount_key: discount.discount_key || null,
      discount_for: null,
      description: discount.name,
      quantity: 1,
      unit_price: 0,
      amount: 0,
      is_waveguard_tier_discount: !!discount.is_waveguard_tier_discount,
      ...(custom?.custom_discount_amount
        ? { custom_discount_amount: custom.custom_discount_amount }
        : {}),
      ...(custom?.custom_discount_percentage
        ? { custom_discount_percentage: custom.custom_discount_percentage }
        : {}),
    };
    const repriced = repriceAllFreshDiscounts({
      lineItems: [...lineItems, discountItem],
      availableDiscounts,
      stackingEnabled,
      persistedClientIds: persistedClientIdsRef.current,
    });
    const added = repriced.find((i) => i.client_id === discountItem.client_id);
    if (!(Math.abs(added ? invoiceLineAmount(added) : 0) > 0)) {
      showToast("Discount has no amount for this invoice");
      return;
    }
    setLineItems(repriced);
    setDocumentDiscountSearchOpen(false);
    setDiscountQueries((prev) => ({ ...prev, __document__: "" }));
  };
  // A new line defaults to the primary property only on CREATE; on an edit a
  // line names a property only when the operator picks one (see
  // withDefaultLineProperties).
  const addLineItem = () =>
    setLineItems([
      ...lineItems,
      !editMode && customerProperties.length >= 2 && primaryPropertyId
        ? { ...newLineItem(), property_id: primaryPropertyId }
        : newLineItem(),
    ]);
  // Multi-property invoices: which saved property a service line is for. The
  // server re-checks ownership and freezes the address on save.
  const setLinePropertyId = (i, propertyId) => {
    const updated = [...lineItems];
    updated[i] = { ...updated[i], property_id: propertyId || null };
    setLineItems(updated);
  };
  // Codex pre-push audit P0 (round 6 on PR #4655, post-push): removing a
  // discount (or, below, editing a line's price) can leave a SURVIVING
  // fresh sibling's own unit_price stale — repriceAllFreshDiscounts
  // re-syncs every fresh discount to what the full document stack
  // resolves it to NOW, the same engine the aggregate preview already
  // uses, so the read-only rows and the number about to be submitted
  // never disagree with what's on screen.
  const removeLineItem = (i) => {
    const id = lineItems[i]?.client_id;
    const remaining = lineItems.filter((item, idx) => idx !== i && item.discount_for !== id);
    setLineItems(repriceAllFreshDiscounts({
      lineItems: remaining,
      availableDiscounts,
      stackingEnabled,
      persistedClientIds: persistedClientIdsRef.current,
    }));
    setDiscountSearchIdx((prev) => (prev === i ? null : prev));
  };
  const updateLineItem = (i, field, value) => {
    const updated = [...lineItems];
    const prev = updated[i];
    const next = {
      ...prev,
      [field]: field === "description" ? value : parseFloat(value) || 0,
    };
    // GitHub review round 2 P1 (PR #4659): a free-text edit of the
    // description on a line that was picked from the catalog (carries
    // service_key/service_category, stamped by pickService) must clear
    // those catalog-derived fields — otherwise a line the operator has
    // since RENAMED away from the picked service still reads as
    // eligible for a service-scoped document-wide discount, both in
    // this form's own preview (resolveDocumentEligibleLines reads
    // line.service_key directly) and on save (the server trusts the
    // submitted service_key verbatim, never re-deriving it from
    // description — see normalizeInvoiceLineItems). Picking another
    // service via pickService sets them fresh; a plain price/quantity
    // edit never touches them at all.
    let scopeCleared = false;
    if (field === "description" && (prev.service_key != null || prev.service_category != null)) {
      next.service_key = null;
      next.service_category = null;
      scopeCleared = true;
    }
    updated[i] = next;
    // A scope-clearing rename must reprice any EXISTING fresh discount
    // row too — its own displayed Credit ($) is the item's stored
    // unit_price, refreshed only by repriceAllFreshDiscounts (never by
    // a plain description edit otherwise), so without this the row kept
    // showing its stale pre-rename dollars even though the aggregate
    // total (recomputed fresh every render from live line data) had
    // already dropped to the new, correct figure — a display mismatch
    // right on the row the operator just changed.
    setLineItems(
      field === "unit_price" || field === "quantity" || scopeCleared
        ? repriceAllFreshDiscounts({
          lineItems: updated,
          availableDiscounts,
          stackingEnabled,
          persistedClientIds: persistedClientIdsRef.current,
        })
        : updated,
    );
  };
  const lineAmount = invoiceLineAmount;
  const serviceLineItems = lineItems.filter((i) => i._kind !== "discount");
  const subtotal = serviceLineItems.reduce(
    (sum, i) => sum + Math.max(0, lineAmount(i)),
    0,
  );
  // GATE_DISCOUNT_STACKING: computeInvoiceLineDiscountTotal (module scope,
  // above) is the ONE place this form's discount total is computed — used
  // here AND directly by AdminInvoicesPage.discount-stacking-parity.test.jsx
  // so the render and the parity test can never independently drift.
  const lineDiscountAmt = computeInvoiceLineDiscountTotal({
    lineItems,
    availableDiscounts,
    stackingEnabled,
    persistedClientIds: persistedClientIdsRef.current,
  });

  // Mirror server discount-engine math so the preview matches stored totals.
  const previewDiscount = (disc, baseAmount) => {
    const amt = Number(disc.amount) || 0;
    if (
      disc.discount_type === "percentage" ||
      disc.discount_type === "variable_percentage"
    ) {
      let dollars = baseAmount * (amt / 100);
      if (disc.max_discount_dollars)
        dollars = Math.min(dollars, Number(disc.max_discount_dollars));
      return dollars;
    }
    if (
      disc.discount_type === "fixed_amount" ||
      disc.discount_type === "variable_amount"
    )
      return amt;
    if (disc.discount_type === "free_service") return baseAmount;
    return 0;
  };
  const totalDiscountAmt = Math.min(subtotal, lineDiscountAmt);
  const afterDiscount = subtotal - totalDiscountAmt;
  const isCommercial =
    selectedCustomer?.property_type === "commercial" ||
    selectedCustomer?.property_type === "business";
  // In edit mode mirror the server retotal exactly: tax applies only when the
  // CURRENT customer is commercial (residential is forced to zero server-side),
  // and at the invoice's stored rate (which may not be exactly 7%). Gating on
  // the live property_type keeps the preview honest if the customer's type
  // changed after the invoice was created.
  const taxRate = editMode
    ? isCommercial
      ? Number(editInvoice.tax_rate) || 0
      : 0
    : isCommercial
      ? 0.07
      : 0;
  const tax = afterDiscount * taxRate;
  const total = afterDiscount + tax;
  const cardCharge = computeCardTotal(total);
  const dateOnly = (date) => {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(date);
    const get = (type) => parts.find((part) => part.type === type)?.value;
    const y = get("year");
    const m = get("month");
    const d = get("day");
    return `${y}-${m}-${d}`;
  };
  const addDays = (days) => {
    const [y, m, d] = dateOnly(new Date()).split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + days, 12, 0, 0));
  };
  const invoiceDueDate = () => {
    if (dueTiming === "today") return dateOnly(new Date());
    if (dueTiming === "tomorrow") return dateOnly(addDays(1));
    if (dueTiming === "7") return dateOnly(addDays(7));
    if (dueTiming === "30") return dateOnly(addDays(30));
    return dueCustomDate || null;
  };
  const invoiceScheduledFor = () => {
    if (sendTiming === "now" || sendTiming === "draft") return null;
    if (sendTiming === "tomorrow_8") {
      return `${dateOnly(addDays(1))}T08:00`;
    }
    return sendCustomAt || null;
  };
  const reviewDelayMinutes = () => {
    if (!requestReview) return null;
    if (reviewTiming === "now") return 0;
    if (reviewTiming === "custom") {
      const target = new Date(reviewCustomAt);
      return reviewCustomAt && !Number.isNaN(target.getTime()) ? 0 : null;
    }
    return Number(reviewTiming) || 120;
  };

  // The completed visit this invoice is tied to — set when picking a service
  // in create mode, or carried on the invoice row in edit mode.
  const linkedServiceRecordId =
    selectedService?.id || editInvoice?.service_record_id || null;
  const handleWriteNotesWithAI = async () => {
    if (aiNotesLoadingRef.current || dictationPending) return;
    const usableLines = lineItems.filter(
      (i) => i._kind !== "discount" && i.description,
    );
    const canPullVisit = aiSummaryEnabled && !!linkedServiceRecordId;
    if (!notes.trim() && usableLines.length === 0 && !canPullVisit) {
      showToast("Add notes or services first");
      return;
    }
    aiNotesLoadingRef.current = true;
    setAiNotesLoading(true);
    try {
      const result = await adminFetch("/admin/invoices/notes/ai", {
        method: "POST",
        body: JSON.stringify({
          input: notes,
          customerName: selectedCustomer
            ? `${selectedCustomer.first_name || ""} ${selectedCustomer.last_name || ""}`.trim()
            : "",
          // Required server-side to scope the visit lookup to THIS customer.
          customerId: selectedCustomer?.id || editInvoice?.customer_id || null,
          services: usableLines.map((item) => ({
            description: item.description,
            quantity: Number(item.quantity) || 1,
          })),
          ...(canPullVisit
            ? {
                serviceRecordId: linkedServiceRecordId,
                sources: aiSources,
              }
            : {}),
        }),
      });
      if (result.notes) {
        setNotes(result.notes);
        showToast("Summary written with AI");
      } else {
        showToast("AI did not return a summary");
      }
    } catch (e) {
      showToast(`AI summary failed: ${e.message}`, "error");
    }
    aiNotesLoadingRef.current = false;
    setAiNotesLoading(false);
  };
  const handleWriteThankYouWithAI = async () => {
    if (aiMessageLoadingRef.current || dictationPending) return;
    const customerName = selectedCustomer
      ? `${selectedCustomer.first_name || ""} ${selectedCustomer.last_name || ""}`.trim()
      : "";
    const serviceType =
      selectedService?.service_type || editInvoice?.service_type || title || "";
    if (!customerName && !serviceType && !emailMessage.trim()) {
      showToast("Select a customer first", "error");
      return;
    }
    aiMessageLoadingRef.current = true;
    setAiMessageLoading(true);
    try {
      const result = await adminFetch("/admin/invoices/email-message/ai", {
        method: "POST",
        body: JSON.stringify({
          customerName,
          serviceType,
          input: emailMessage,
        }),
      });
      if (result.message) {
        setEmailMessage(result.message);
        showToast("Thank-you message written with AI");
      } else {
        showToast("AI did not return a message");
      }
    } catch (e) {
      showToast(`AI message failed: ${e.message}`, "error");
    }
    aiMessageLoadingRef.current = false;
    setAiMessageLoading(false);
  };
  const handleQueuedAttachments = (event) => {
    const files = Array.from(event.target.files || []);
    event.target.value = "";
    if (!files.length) return;
    const validation = validateAttachmentFiles(queuedAttachments, files);
    if (validation) {
      showToast(validation, "error");
      return;
    }
    setQueuedAttachments((prev) => [...prev, ...files]);
  };
  const removeQueuedAttachment = (idx) => {
    setQueuedAttachments((prev) => prev.filter((_, i) => i !== idx));
  };
  const handleCreate = async () => {
    if (savingRef.current) return;
    if (dictationPending) {
      showToast("Finish dictating first. The words are still being typed in.");
      return;
    }
    if (!selectedCustomer) {
      showToast("Select a customer", "error");
      return;
    }
    if (
      !lineItems.some(
        (i) => i._kind !== "discount" && i.description && i.unit_price > 0,
      )
    ) {
      showToast("Add at least one line item");
      return;
    }
    if (!serviceDate) {
      showToast("Choose a service date", "error");
      return;
    }
    const dueDate = invoiceDueDate();
    if (!dueDate) {
      showToast("Choose a due date", "error");
      return;
    }
    const scheduledFor = invoiceScheduledFor();
    if (sendTiming === "custom" && !scheduledFor) {
      showToast("Choose an invoice send time", "error");
      return;
    }
    const reviewDelay = reviewDelayMinutes();
    if (sendTiming !== "draft" && requestReview && reviewDelay === null) {
      showToast("Choose a review request time", "error");
      return;
    }
    // Disable the form SYNCHRONOUSLY on click (the existing double-submit
    // guard's own contract — see the two-click test in
    // AdminInvoicesFoundation.test.jsx) before the freshness check's own
    // await point; a stale gate resets this same state and returns instead
    // of proceeding to the POST.
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    const stackingCheck = await stackingStillFresh();
    if (!stackingCheck.ok) {
      savingRef.current = false;
      setSaving(false);
      return;
    }
    try {
      // Codex pre-push audit P0 (round 6 on PR #4655, post-push): submit
      // MUST post the same resolved rows the preview shows — reprice once
      // more, right here, rather than trust that every prior state update
      // already did (repriceAllFreshDiscounts is a no-op when nothing
      // actually changed, so this costs nothing on the common path).
      const repricedLineItems = repriceAllFreshDiscounts({
        lineItems,
        availableDiscounts,
        stackingEnabled,
        persistedClientIds: persistedClientIdsRef.current,
      });
      const body = {
        customerId: selectedCustomer.id,
        serviceRecordId: selectedService?.id || null,
        serviceDate,
        lineItems: withDefaultLineProperties(repricedLineItems)
          .filter((i) => i.description && Number(i.unit_price) !== 0)
          .map((i) => ({
            ...i,
            amount: lineAmount(i),
          })),
        notes: notes || null,
        emailMessage: emailMessage || null,
        dueDate,
        // Codex pre-push audit P1 (round 4 on PR #4655): bind the
        // CONFIRMED gate state this preview ran under to the write itself
        // — the server rejects with a retryable 409 if it differs from
        // its own live read at save time. Omitted entirely when the
        // freshness check never ran (a discount-free save), so the server
        // check stays backward-compatible for it.
        ...(stackingCheck.expectedStacking !== undefined
          ? { expected_discount_stacking: stackingCheck.expectedStacking }
          : {}),
      };
      const invoice = await adminFetch("/admin/invoices", {
        method: "POST",
        body: JSON.stringify(body),
      });
      if (queuedAttachments.length > 0 && invoice.id) {
        try {
          await uploadInvoiceAttachments(invoice.id, queuedAttachments);
        } catch (attachmentErr) {
          showToast(
            `Invoice created, but attachments failed: ${attachmentErr.message}`,
          );
          onCreated();
          savingRef.current = false;
          setSaving(false);
          return;
        }
      }
      if (sendTiming === "now" && invoice.id) {
        let sendRes;
        try {
          sendRes = await adminFetch(`/admin/invoices/${invoice.id}/send`, {
            method: "POST",
            body: JSON.stringify({
              // A brand-new invoice's immediate send is always a FIRST
              // delivery, never an intentional resend — the claim refuses
              // atomically (already_delivered / queued_pay_link) instead of
              // re-texting a pay link the completion may already own.
              firstDelivery: true,
              requestReview,
              reviewDelayMinutes: reviewDelay,
              reviewTiming,
              reviewScheduledFor:
                reviewTiming === "custom" ? reviewCustomAt : null,
            }),
          });
        } catch (sendErr) {
          const outcome = sendErrorMessage(sendErr);
          if (outcome) {
            showToast(`Invoice created: ${invoice.invoice_number} — ${outcome}`);
            onCreated();
            savingRef.current = false;
            setSaving(false);
            return;
          }
          // The POST /admin/invoices above already persisted the row — a
          // failed send is a POST-create problem. Never leave the builder
          // open with the same form (the outer catch used to, and the next
          // Create click duplicated the invoice + the send).
          // A rejected request also does not prove the send FAILED: the
          // server may have delivered and committed 'sent' before the
          // response was lost. Re-read the persisted row and offer Resend
          // only when it is provably still unsent — anything else (or an
          // unverifiable state) gets no automatic resend prompt, because a
          // resend on a delivered row duplicates customer comms.
          let persisted = null;
          try {
            persisted = await adminFetch(`/admin/invoices/${invoice.id}`);
          } catch {
            persisted = null;
          }
          const disposition = persistedSendDisposition(persisted);
          if (disposition === "unsent") {
            showToast(
              invoiceCreatedSendFailedToast(
                invoice.invoice_number,
                "sent",
                sendErr,
              ),
            );
            onCreated({
              promptResendId: invoice.id,
            });
          } else if (disposition === "committed") {
            showToast(
              `Invoice created: ${invoice.invoice_number} — the send went through (status: ${persisted.status}) despite a network error`,
            );
            onCreated();
          } else {
            showToast(
              `Invoice created: ${invoice.invoice_number} — send state unknown (${sendErr.message}). Check it in the list before resending.`,
            );
            onCreated();
          }
          savingRef.current = false;
          setSaving(false);
          return;
        }
        showToast(invoiceCreatedSendToast(invoice.invoice_number, sendRes));
      } else if (sendTiming !== "draft" && invoice.id) {
        try {
          await adminFetch(`/admin/invoices/${invoice.id}/schedule-send`, {
            method: "POST",
            body: JSON.stringify({
              scheduledFor,
              requestReview,
              reviewDelayMinutes: reviewDelay,
              reviewTiming,
              reviewScheduledFor:
                reviewTiming === "custom" ? reviewCustomAt : null,
            }),
          });
        } catch (schedErr) {
          // Post-create failure: the row exists, so the editable builder
          // must never render for it again (a second Create would duplicate
          // it, and stale form edits would drift from the persisted row).
          // Swap to the recovery panel below.
          setRetryScheduleAt(invoiceScheduledFor() || "");
          setPendingScheduleInvoice({
            invoice,
            reason: schedErr.message || "Scheduling failed",
          });
          showToast(
            invoiceCreatedSendFailedToast(
              invoice.invoice_number,
              "scheduled",
              schedErr,
              "Pick a new time to retry, send now, or keep it as a draft.",
            ),
          );
          savingRef.current = false;
          setSaving(false);
          return;
        }
        showToast(`Invoice scheduled: ${invoice.invoice_number}`);
      } else {
        showToast(`Invoice created: ${invoice.invoice_number} (draft)`);
      }
      onCreated();
    } catch (e) {
      showToast(`Error: ${e.message}`);
    }
    savingRef.current = false;
    setSaving(false);
  };

  // Edit mode save — persists only the fields the PUT route allows
  // (title, notes, email_message, due_date, line_items). The server recalculates
  // subtotal, discounts, tax, and total from the line items, so we never send
  // money totals.
  const handleSave = async () => {
    if (savingRef.current) return;
    if (dictationPending) {
      showToast("Finish dictating first. The words are still being typed in.");
      return;
    }
    if (
      !lineItems.some(
        (i) => i._kind !== "discount" && i.description && i.unit_price > 0,
      )
    ) {
      showToast("Add at least one line item");
      return;
    }
    const dueDate = invoiceDueDate();
    if (!dueDate) {
      showToast("Choose a due date", "error");
      return;
    }
    // Disable the form SYNCHRONOUSLY on click (same contract as
    // handleCreate above) before the freshness check's own await point.
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    // Codex pre-push audit P1 (round 5 on PR #4655, addendum): the
    // freshness probe must run ONLY when this save actually changes
    // line_items — the field the probe exists to protect. Checking
    // editLineItemsBaselineRef FIRST (not stackingStillFresh
    // unconditionally, as before) means a due-date/notes-only edit on an
    // invoice that merely HAPPENS to already carry a discount line never
    // touches /api/admin/discounts/stacking at all, matching this same
    // save's own line_items gate a few lines below and the file's
    // documented goal (editLineItemsBaselineRef comment above: "a draft
    // ... stays editable for those fields").
    const lineItemsChanged =
      JSON.stringify(lineItems) !== editLineItemsBaselineRef.current;
    let stackingCheck = { ok: true, expectedStacking: undefined };
    if (lineItemsChanged) {
      stackingCheck = await stackingStillFresh();
      if (!stackingCheck.ok) {
        savingRef.current = false;
        setSaving(false);
        return;
      }
    }
    try {
      const body = {
        title: title || null,
        notes: notes || null,
        email_message: emailMessage || null,
        due_date: dueDate,
      };
      // Only send line_items when they actually changed. An unchanged save
      // (e.g. due-date only) skips the server retotal, so a draft that carries
      // a since-retired discount stays editable for those fields.
      if (lineItemsChanged) {
        // Codex pre-push audit P1 (round 4 on PR #4655): bind the
        // CONFIRMED gate state this preview ran under to the write — only
        // meaningful when line_items is actually sent (the only case the
        // server retotals under either regime); the server rejects with a
        // retryable 409 on a mismatch.
        if (stackingCheck.expectedStacking !== undefined) {
          body.expected_discount_stacking = stackingCheck.expectedStacking;
        }
        // Codex pre-push audit P0 (round 6 on PR #4655, post-push):
        // submit MUST post the same resolved rows the preview shows —
        // reprice once more, right here, same as handleCreate.
        const repricedLineItems = repriceAllFreshDiscounts({
          lineItems,
          availableDiscounts,
          stackingEnabled,
          persistedClientIds: persistedClientIdsRef.current,
        });
        body.line_items = withDefaultLineProperties(repricedLineItems)
          .filter((i) => i.description && Number(i.unit_price) !== 0)
          .map((i) => ({
            ...i,
            amount: lineAmount(i),
          }));
      }
      const saved = await adminFetch(`/admin/invoices/${editInvoice.id}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      // Delivered-ness comes from the SAVED row, not the list snapshot: a
      // scheduled send can complete while the form is open (the server
      // allows that edit now), and the resend prompt must still fire for it.
      const savedStatus = String(
        saved?.status || editInvoice.status || "",
      ).toLowerCase();
      const deliveredAfterSave = ["sent", "viewed", "overdue"].includes(
        savedStatus,
      );
      // The emailed copy is now stale — hand the parent the id so the list
      // view opens the resend modal for it.
      showToast(
        deliveredAfterSave
          ? `Invoice updated: ${editInvoice.invoice_number} — resend it so the customer sees the new version`
          : `Invoice updated: ${editInvoice.invoice_number || "draft"}`,
      );
      onCreated(
        deliveredAfterSave
          ? {
              promptResendId: editInvoice.id,
            }
          : undefined,
      );
    } catch (e) {
      showToast(`Error: ${e.message}`);
    }
    savingRef.current = false;
    setSaving(false);
  };
  const sectionHeader = (title, action = null) => (
    <div
      style={{
        display: "flex",
        justifyContent: "space-between",
        alignItems: "flex-start",
        gap: 12,
        marginBottom: 14,
        flexWrap: "wrap",
      }}
    >
      {" "}
      <div
        style={{
          display: "flex",
          gap: 10,
          alignItems: "flex-start",
          minWidth: 0,
        }}
      >
        {" "}
        <div
          style={{
            minWidth: 0,
          }}
        >
          {" "}
          <h2 className="m-0 text-18 font-medium text-zinc-900">
            {title}
          </h2>{" "}
        </div>{" "}
      </div>
      {action}
    </div>
  );
  const lineRowGrid = (item) => ({
    display: "grid",
    gridTemplateColumns: isMobile
      ? "minmax(0, 1fr) 76px"
      : "minmax(0, 1fr) 84px 132px 44px",
    gap: 8,
    alignItems: "start",
    padding: item._kind === "discount" ? "8px 0 8px 18px" : "12px 0",
    borderTop: "1px solid #E4E4E7",
    background: item._kind === "discount" ? "#F0FDF4" : "transparent",
    borderRadius: item._kind === "discount" ? 8 : 0,
  });
  // Recovery-panel actions: each one targets ONLY the already-persisted row.
  const retryReviewBody = () => ({
    requestReview,
    reviewDelayMinutes: reviewDelayMinutes(),
    reviewTiming,
    reviewScheduledFor: reviewTiming === "custom" ? reviewCustomAt : null,
  });
  const retrySchedule = async () => {
    if (savingRef.current) return;
    const pInv = pendingScheduleInvoice?.invoice;
    if (!pInv || !retryScheduleAt || saving) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      await adminFetch(`/admin/invoices/${pInv.id}/schedule-send`, {
        method: "POST",
        body: JSON.stringify({
          scheduledFor: retryScheduleAt,
          ...retryReviewBody(),
        }),
      });
      showToast(`Invoice scheduled: ${pInv.invoice_number}`);
      onCreated();
    } catch (err) {
      setPendingScheduleInvoice({
        invoice: pInv,
        reason: err.message,
      });
      showToast(`Still not scheduled: ${err.message}`);
    }
    savingRef.current = false;
    setSaving(false);
  };
  const retrySendNow = async () => {
    if (savingRef.current) return;
    const pInv = pendingScheduleInvoice?.invoice;
    if (!pInv || saving) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    try {
      const res = await adminFetch(`/admin/invoices/${pInv.id}/send`, {
        method: "POST",
        body: JSON.stringify({
          // The schedule request never delivered this invoice — recovering
          // with Send now is still a FIRST delivery, not a resend.
          firstDelivery: true,
          ...retryReviewBody(),
        }),
      });
      showToast(invoiceCreatedSendToast(pInv.invoice_number, res));
      onCreated();
    } catch (err) {
      const outcome = sendErrorMessage(err);
      if (outcome) {
        showToast(`Invoice ${pInv.invoice_number} — ${outcome}`);
        onCreated();
        savingRef.current = false;
        setSaving(false);
        return;
      }
      // A rejected request does not prove the send FAILED: the server may
      // have delivered and committed 'sent' before the response was lost.
      // Same ambiguous-send check as the initial create path — keep the
      // panel (and its Send now button) only when the row is provably
      // still unsent; anything else re-offers a resend on a delivered row.
      let persisted = null;
      try {
        persisted = await adminFetch(`/admin/invoices/${pInv.id}`);
      } catch {
        persisted = null;
      }
      const disposition = persistedSendDisposition(persisted);
      if (disposition === "unsent") {
        setPendingScheduleInvoice({
          invoice: pInv,
          reason: err.message,
        });
        showToast(`Send failed: ${err.message}`, "error");
      } else if (disposition === "committed") {
        showToast(
          `The send went through for ${pInv.invoice_number} (status: ${persisted.status}) despite a network error`,
        );
        onCreated();
      } else {
        showToast(
          `Send state unknown for ${pInv.invoice_number} (${err.message}). Check it in the list before resending.`,
        );
        onCreated();
      }
    }
    savingRef.current = false;
    setSaving(false);
  };
  const keepAsDraft = async () => {
    if (savingRef.current) return;
    const pInv = pendingScheduleInvoice?.invoice;
    if (!pInv || saving) return;
    savingRef.current = true;
    setActionError("");
    setSaving(true);
    // The schedule request may have COMMITTED even though its response was
    // lost (that's how this panel can appear over an actually-scheduled
    // row). Verify before promising a draft — a false "draft" toast would
    // hide a live scheduled send that will text the customer.
    let persisted = null;
    try {
      persisted = await adminFetch(`/admin/invoices/${pInv.id}`);
    } catch {
      persisted = null;
    }
    savingRef.current = false;
    setSaving(false);
    const status = String(persisted?.status || "").toLowerCase();
    if (status === "scheduled") {
      showToast(
        `Scheduling actually went through — ${pInv.invoice_number} will send as scheduled. Use Send (now) or Void from the list if you don't want that.`,
      );
    } else if (status && status !== "draft") {
      showToast(
        `Invoice ${pInv.invoice_number} is ${persisted.status} — review it in the list`,
      );
    } else if (status === "draft") {
      showToast(
        `Invoice created: ${pInv.invoice_number} (draft) — edit or send it from the list`,
      );
    } else {
      showToast(
        `Invoice created: ${pInv.invoice_number} — state could not be verified, review it in the list before sending`,
      );
    }
    onCreated();
  };
  const primaryActionLabel = editMode
    ? "Save changes"
    : sendTiming === "now"
      ? "Send invoice"
      : sendTiming === "draft"
        ? "Create draft"
        : "Schedule invoice";
  const canAddQueuedAttachments = canAddInvoiceAttachments(queuedAttachments);
  const queuedAttachmentHelpId = "invoice-create-attachments-help";
  const queuedAttachmentStatusId = "invoice-create-attachments-status";
  const summaryRowStyle = (size = 12, weight = 400) => ({
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) max-content",
    gap: 12,
    alignItems: "baseline",
    fontSize: Math.max(14, size),
    fontWeight: Math.min(500, weight),
    color: "#18181B",
    marginBottom: 4,
  });
  const summaryLabelStyle = {
    minWidth: 0,
    overflowWrap: "anywhere",
  };
  const summaryAmountStyle = {
    textAlign: "right",
    whiteSpace: "nowrap",
  };
  if (pendingScheduleInvoice && !editMode) {
    const pInv = pendingScheduleInvoice.invoice;
    return (
      <Card
        style={{
          padding: isMobile ? 14 : 16,
          maxWidth: 560,
        }}
        className="p-4"
      >
        {actionError && (
          <ActionFeedback error className="col-span-full">
            {actionError}
          </ActionFeedback>
        )}
        <div className="text-18 font-medium text-zinc-900">
          Invoice {pInv.invoice_number} created — scheduling failed
        </div>
        <div
          style={{
            marginTop: 6,
            marginBottom: 12,
          }}
          className="text-ink-secondary"
        >
          {pendingScheduleInvoice.reason}
        </div>
        <label
          style={{
            display: "block",
            marginBottom: 12,
          }}
        >
          <span
            style={{
              display: "block",
              marginBottom: 4,
            }}
          >
            New send time
          </span>
          <Input
            type="datetime-local"
            value={retryScheduleAt}
            onChange={(e) => setRetryScheduleAt(e.target.value)}
            disabled={builderBusy}
          />
        </label>
        <div
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <Button
            onClick={retrySchedule}
            variant={"primary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            loading={saving}
            disabled={builderBusy || !retryScheduleAt}
          >
            {"Retry schedule"}
          </Button>
          <Button
            onClick={retrySendNow}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            disabled={builderBusy}
          >
            Send now
          </Button>
          <Button
            onClick={keepAsDraft}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            disabled={builderBusy}
          >
            Keep as draft
          </Button>
        </div>
        <div
          style={{
            marginTop: 10,
          }}
          className="text-ink-secondary text-ui-body"
        >
          Need to change the invoice itself? Keep it as a draft, then edit it
          from the list.
        </div>
      </Card>
    );
  }
  return (
    <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_340px] gap-4 items-start text-zinc-900">
      {actionError && (
        <ActionFeedback error className="col-span-full">
          {actionError}
        </ActionFeedback>
      )}{" "}
      <div
        style={{
          display: "grid",
          gap: 12,
          minWidth: 0,
        }}
      >
        {discountsError && (
          <ActionFeedback
            error
            onRetry={() => setDiscountsAttempt((attempt) => attempt + 1)}
          >
            Discounts could not be loaded: {discountsError}
          </ActionFeedback>
        )}
        {serviceRecordsError && (
          <ActionFeedback
            error
            onRetry={() => setServiceRecordsAttempt((attempt) => attempt + 1)}
          >
            Service history could not be loaded: {serviceRecordsError}
          </ActionFeedback>
        )}{" "}
        <Card
          style={{
            padding: isMobile ? 14 : 16,
          }}
          className="p-4"
        >
          {" "}
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 12,
              flexWrap: "wrap",
            }}
          >
            {" "}
            <div>
              {" "}
              <div className="text-18 font-medium text-zinc-900">
                {editMode
                  ? `Edit Invoice ${editInvoice.invoice_number || ""}`.trim()
                  : "Invoice builder"}
              </div>{" "}
              {editingDelivered && (
                <div
                  style={{
                    marginTop: 2,
                  }}
                  className="text-ui-body text-ink-secondary"
                >
                  Already sent to the customer — resend after saving so they see
                  the updated version
                </div>
              )}{" "}
            </div>{" "}
          </div>{" "}
        </Card>{" "}
        <Card className="p-4">
          {sectionHeader("Customer")}
          {selectedCustomer ? (
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "10px 12px",
                border: "1px solid #18181B",
                flexWrap: "wrap",
                gap: 8,
              }}
              className="bg-white rounded-md"
            >
              {" "}
              <div>
                {" "}
                <span className="text-zinc-900 font-medium">
                  {selectedCustomer.first_name} {selectedCustomer.last_name}
                </span>{" "}
                <span
                  style={{
                    marginLeft: 8,
                  }}
                  className="text-ink-secondary text-ui-body"
                >
                  {selectedCustomer.phone}
                </span>
                {selectedCustomer.waveguard_tier && (
                  <Badge
                    style={{
                      marginLeft: 8,
                    }}
                    className="max-w-full whitespace-normal"
                  >
                    {selectedCustomer.waveguard_tier}
                  </Badge>
                )}
              </div>{" "}
              {!editMode && (
                <Button
                  onClick={() => {
                    setSelectedCustomer(null);
                    setSelectedService(null);
                    setCustomerQuery("");
                  }}
                  variant={"secondary"}
                  onClickCapture={(event) =>
                    event.currentTarget.focus({
                      preventScroll: true,
                    })
                  }
                  className="min-w-11"
                  aria-label="Clear selected customer"
                  disabled={builderBusy}
                >
                  x
                </Button>
              )}{" "}
            </div>
          ) : (
            <div
              style={{
                position: "relative",
              }}
            >
              {" "}
              <Field className="min-w-0" label="Find customer">
                <Input
                  value={customerQuery}
                  onChange={(e) => setCustomerQuery(e.target.value)}
                  placeholder="Search by name, phone, or email..."
                  disabled={builderBusy}
                />
              </Field>
              {customers.length > 0 && (
                <div
                  style={{
                    position: "absolute",
                    top: "100%",
                    left: 0,
                    right: 0,
                    border: "1px solid #E4E4E7",
                    zIndex: 10,
                    maxHeight: 200,
                    overflow: "auto",
                    marginTop: 4,
                  }}
                  className="bg-white rounded-md"
                >
                  {customers.map((c) => (
                    <Button
                      key={c.id}
                      onClick={() => {
                        setSelectedCustomer(c);
                        // Drop any visit picked for the previous customer so a
                        // stale service record can't be linked across customers.
                        setSelectedService(null);
                        setServiceRecords([]);
                        setCustomers([]);
                        setCustomerQuery("");
                      }}
                      style={{
                        padding: "10px 12px",
                        cursor: "pointer",
                        borderBottom: "1px solid #E4E4E7",
                      }}
                      variant="ghost"
                      className="w-full justify-start text-left whitespace-normal"
                      disabled={builderBusy}
                    >
                      {" "}
                      <span className="text-zinc-900">
                        {c.first_name} {c.last_name}
                      </span>{" "}
                      <span
                        style={{
                          marginLeft: 8,
                        }}
                        className="text-ink-secondary"
                      >
                        {c.phone}
                      </span>
                      {c.waveguard_tier && (
                        <Badge
                          style={{
                            marginLeft: 8,
                          }}
                          className="max-w-full whitespace-normal"
                        >
                          {c.waveguard_tier}
                        </Badge>
                      )}
                    </Button>
                  ))}
                </div>
              )}
              {customerQuery.length >= 2 &&
                (customerSearchLoading ? (
                  <ActionFeedback className="mt-2">
                    Searching customers…
                  </ActionFeedback>
                ) : customerSearchError ? (
                  <ActionFeedback
                    error
                    onRetry={() =>
                      setCustomerSearchAttempt((attempt) => attempt + 1)
                    }
                    className="mt-2"
                  >
                    {customerSearchError}
                  </ActionFeedback>
                ) : customers.length === 0 ? (
                  <ActionFeedback className="mt-2">
                    No customers match this search.
                  </ActionFeedback>
                ) : null)}
            </div>
          )}
        </Card>
        {!editMode && serviceRecords.length > 0 && (
          <Card className="p-4">
            {sectionHeader("Service History")}
            <Field className="min-w-0" label="Link a completed service">
              <Select
                value={selectedService?.id || ""}
                onChange={(e) => {
                  const sr = serviceRecords.find(
                    (r) => r.id === e.target.value,
                  );
                  setSelectedService(sr || null);
                  const normalizedDate = invoiceDateOnly(sr?.service_date);
                  if (normalizedDate) setServiceDate(normalizedDate);
                  if (
                    sr &&
                    lineItems.length === 1 &&
                    !lineItems[0].description
                  ) {
                    setLineItems([
                      {
                        ...lineItems[0],
                        _kind: "service",
                        description: sr.service_type,
                        quantity: 1,
                        unit_price: 0,
                      },
                    ]);
                  }
                }}
                disabled={builderBusy}
              >
                {" "}
                <option value="">No service linked</option>
                {serviceRecords.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.service_type} --{" "}
                    {formatInvoiceDate(r.service_date)}{" "}
                    -- {r.tech_name || "Unknown tech"}
                  </option>
                ))}
              </Select>
            </Field>{" "}
          </Card>
        )}
        {!editMode && (
          <Card className="p-4">
            <Field className="min-w-0" label="Service date">
              <Input
                type="date"
                value={serviceDate}
                onChange={(e) => setServiceDate(e.target.value)}
                disabled={builderBusy}
              />
            </Field>{" "}
          </Card>
        )}{" "}
        <Card className="p-4">
          {sectionHeader("Services")}
          {lineItems.map((item, i) => (
            <div key={item.client_id || i} style={lineRowGrid(item)}>
              {" "}
              <div
                style={{
                  position: "relative",
                  minWidth: 0,
                }}
              >
                <Field
                  className="min-w-0"
                  label={item._kind === "discount" ? "Discount" : "Service"}
                >
                  <Input
                    value={item.description}
                    onChange={(e) =>
                      updateLineItem(i, "description", e.target.value)
                    }
                    onFocus={() => {
                      if (item._kind !== "discount") setServiceSearchIdx(i);
                    }}
                    onBlur={(event) => {
                      if (
                        event.relatedTarget &&
                        event.currentTarget.parentElement.parentElement.contains(
                          event.relatedTarget,
                        )
                      )
                        return;
                      setTimeout(() => {
                        setServiceSearchIdx((prev) =>
                          prev === i ? null : prev,
                        );
                      }, 150);
                    }}
                    placeholder={
                      item._kind === "discount" ? "Discount" : "Search services"
                    }
                    readOnly={item._kind === "discount"}
                    disabled={builderBusy}
                  />
                </Field>
                {serviceSearchIdx === i &&
                  cleanSearchInput(item.description).length >= 2 && (
                    <div
                      style={{
                        position: "absolute",
                        top: "100%",
                        left: 0,
                        right: 0,
                        border: "1px solid #E4E4E7",
                        zIndex: 20,
                        maxHeight: 240,
                        overflow: "auto",
                        marginTop: 4,
                      }}
                      className="bg-white rounded-md"
                    >
                      {serviceSearchLoading ? (
                        <ActionFeedback className="p-3">
                          Searching services…
                        </ActionFeedback>
                      ) : serviceSearchError ? (
                        <ActionFeedback
                          error
                          onRetry={() =>
                            setServiceSearchAttempt((attempt) => attempt + 1)
                          }
                          className="p-3"
                        >
                          {serviceSearchError}
                        </ActionFeedback>
                      ) : serviceResults.length === 0 ? (
                        <div
                          style={{
                            padding: "10px 12px",
                          }}
                          className="text-ink-secondary text-ui-body"
                        >
                          No services match. Check Services catalog.
                        </div>
                      ) : (
                        serviceResults.map((svc) => (
                          <Button
                            key={svc.id}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              pickService(i, svc);
                            }}
                            style={{
                              padding: "10px 12px",
                              cursor: "pointer",
                              borderBottom: "1px solid #E4E4E7",
                              display: "flex",
                              justifyContent: "space-between",
                              gap: 8,
                              alignItems: "center",
                            }}
                            variant="ghost"
                            className="w-full justify-start text-left whitespace-normal"
                            onClick={(event) => {
                              if (event.detail === 0)
                                ((e) => {
                                  e.preventDefault();
                                  pickService(i, svc);
                                })(event);
                            }}
                            disabled={builderBusy}
                          >
                            {" "}
                            <div
                              style={{
                                minWidth: 0,
                                flex: 1,
                              }}
                            >
                              {" "}
                              <div
                                style={{
                                  whiteSpace: "nowrap",
                                  overflow: "hidden",
                                  textOverflow: "ellipsis",
                                }}
                                className="text-zinc-900 font-medium"
                              >
                                {svc.name}
                              </div>
                              <ServicePickerSubtitle
                                service={svc}
                                className="text-ink-secondary"
                                style={{ marginTop: 2 }}
                              />
                              {svc.short_name &&
                                svc.short_name !== svc.name && (
                                  <div
                                    style={{
                                      marginTop: 2,
                                    }}
                                    className="text-ink-secondary text-ui-body"
                                  >
                                    {svc.short_name}
                                  </div>
                                )}
                            </div>
                            {svc.base_price != null &&
                              Number(svc.base_price) > 0 && (
                                <span
                                  style={{
                                    whiteSpace: "nowrap",
                                  }}
                                  className="text-zinc-900 text-ui-body"
                                >
                                  ${Number(svc.base_price).toFixed(2)}
                                </span>
                              )}
                          </Button>
                        ))
                      )}
                      <TermiteInspectionHint
                        query={item.description}
                        loading={serviceSearchLoading}
                        error={serviceSearchError}
                        style={{
                          marginTop: 0,
                          border: "none",
                          borderTop: "1px solid #E4E4E7",
                          borderRadius: 0,
                        }}
                      />
                    </div>
                  )}
                {customerProperties.length >= 2 &&
                  item._kind !== "discount" && (
                    <Field
                      className="min-w-0 mt-2"
                      label="Property"
                      id={`line-property-${item.client_id || i}`}
                    >
                      <Select
                        aria-label="Property for this service"
                        value={
                          item.property_id ||
                          (editMode ? "" : primaryPropertyId || "")
                        }
                        onChange={(e) => setLinePropertyId(i, e.target.value)}
                        disabled={builderBusy}
                      >
                        {editMode && !item.property_id && (
                          <option value="">Not set</option>
                        )}
                        {customerProperties.map((p) => (
                          <option key={p.id} value={p.id}>
                            {[
                              [p.address_line1, p.address_line2]
                                .filter(Boolean)
                                .join(" "),
                              p.city,
                            ]
                              .filter(Boolean)
                              .join(", ") ||
                              p.label ||
                              "Saved property"}
                            {p.is_primary ? " (primary)" : ""}
                          </option>
                        ))}
                      </Select>
                    </Field>
                  )}
              </div>{" "}
              <div>
                <Field className="min-w-0" label="Quantity">
                  <Input
                    type="number"
                    value={item.quantity}
                    onChange={(e) =>
                      updateLineItem(i, "quantity", e.target.value)
                    }
                    min="1"
                    readOnly={item._kind === "discount"}
                    style={{
                      textAlign: "center",
                    }}
                    disabled={builderBusy}
                  />
                </Field>{" "}
              </div>{" "}
              <div
                style={{
                  position: "relative",
                }}
              >
                {" "}
                <Field
                  className="min-w-0"
                  label={item._kind === "discount" ? "Credit ($)" : "Price ($)"}
                >
                  <Input
                    type="number"
                    value={item.unit_price || ""}
                    onChange={(e) =>
                      updateLineItem(i, "unit_price", e.target.value)
                    }
                    placeholder="0.00"
                    step="0.01"
                    readOnly={item._kind === "discount"}
                    style={{
                      paddingLeft: 22,
                    }}
                    disabled={builderBusy}
                  />
                </Field>{" "}
              </div>
              {lineItems.length > 1 && (
                <Button
                  onClick={() => removeLineItem(i)}
                  aria-label={
                    item._kind === "discount" ? "Remove discount" : "Remove line item"
                  }
                  variant={"secondary"}
                  onClickCapture={(event) =>
                    event.currentTarget.focus({
                      preventScroll: true,
                    })
                  }
                  className="min-w-11"
                  disabled={builderBusy}
                >
                  x
                </Button>
              )}
              {/* Slice 8: the frozen-origin / applies-to / cap caption below
                  a read-only discount row — gated to stackingEnabled so
                  gate-off rendering of a legacy discount row stays exactly
                  what it was before this slice. */}
              {stackingEnabled && item._kind === "discount" && (() => {
                const caption = discountRowCaption({
                  item,
                  serviceLineItems,
                  discountRowById,
                  persistedClientIds: persistedClientIdsRef.current,
                });
                return caption ? (
                  <div
                    style={{ gridColumn: "1 / -1", padding: "0 0 4px 18px" }}
                    className="text-ink-secondary text-ui-body"
                  >
                    {caption}
                  </div>
                ) : null;
              })()}
              {item._kind !== "discount" && (
                <div
                  style={{
                    gridColumn: "1 / -1",
                    position: "relative",
                    padding: "0 0 2px",
                  }}
                >
                  <Field className="min-w-0" label="Add a discount">
                    <Input
                      value={discountQueries[item.client_id || i] || ""}
                      onChange={(e) => {
                        setDiscountQueries((prev) => ({
                          ...prev,
                          [item.client_id || i]: e.target.value,
                        }));
                        if (availableDiscounts.length > 0)
                          setDiscountSearchIdx(i);
                      }}
                      onFocus={() => {
                        if (availableDiscounts.length > 0)
                          setDiscountSearchIdx(i);
                      }}
                      onBlur={() =>
                        setTimeout(() => {
                          setDiscountSearchIdx((prev) =>
                            prev === i ? null : prev,
                          );
                        }, 150)
                      }
                      placeholder={
                        discountsLoading
                          ? "Loading discounts…"
                          : discountsError
                            ? "Discounts unavailable"
                            : availableDiscounts.length === 0
                              ? "No invoice discounts are available"
                              : `Search discounts${item.description ? ` for ${item.description}` : ""}...`
                      }
                      disabled={
                        builderBusy ||
                        discountsLoading ||
                        !!discountsError ||
                        availableDiscounts.length === 0
                      }
                    />
                  </Field>
                  {discountSearchIdx === i && (
                    <div
                      style={{
                        position: "absolute",
                        top: "100%",
                        left: 0,
                        right: 0,
                        border: "1px solid #E4E4E7",
                        zIndex: 18,
                        maxHeight: 220,
                        overflow: "auto",
                        marginTop: 4,
                      }}
                      className="bg-white rounded-md"
                    >
                      {matchingDiscounts(i).length === 0 ? (
                        <div
                          style={{
                            padding: "10px 12px",
                          }}
                          className="text-ink-secondary text-ui-body"
                        >
                          No discounts match.
                        </div>
                      ) : (
                        matchingDiscounts(i).map((d) => (
                          <Button
                            key={d.id}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              addDiscountToLine(i, d);
                            }}
                            style={{
                              padding: "10px 12px",
                              cursor: "pointer",
                              borderBottom: "1px solid #E4E4E7",
                              display: "flex",
                              justifyContent: "space-between",
                              gap: 8,
                              alignItems: "center",
                            }}
                            variant="ghost"
                            className="w-full justify-start text-left whitespace-normal"
                            onClick={(event) => {
                              if (event.detail === 0)
                                ((e) => {
                                  e.preventDefault();
                                  addDiscountToLine(i, d);
                                })(event);
                            }}
                            disabled={builderBusy}
                          >
                            {" "}
                            <span
                              style={{
                                minWidth: 0,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              className="text-zinc-900 font-medium"
                            >
                              {d.name}
                            </span>{" "}
                            <span
                              style={{
                                whiteSpace: "nowrap",
                              }}
                              className="text-zinc-900 text-ui-body"
                            >
                              {formatDiscountLabel(d)}
                            </span>{" "}
                          </Button>
                        ))
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          ))}
          <Button
            onClick={addLineItem}
            style={{
              marginTop: 10,
            }}
            variant={"secondary"}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            disabled={builderBusy}
          >
            + Add service
          </Button>{" "}
          {/* Slice 8 of #4405: the invoice-wide (document-scope) discount/
              credit picker — every discount before this slice was a
              per-line pick. Gated to stackingEnabled: gate off keeps this
              form's rendering byte-identical to before this slice. */}
          {stackingEnabled && (
            <div
              style={{
                position: "relative",
                marginTop: 14,
              }}
            >
              <Field className="min-w-0" label="Add an invoice-wide discount">
                <Input
                  value={discountQueries.__document__ || ""}
                  onChange={(e) => {
                    setDiscountQueries((prev) => ({
                      ...prev,
                      __document__: e.target.value,
                    }));
                    if (availableDiscounts.length > 0)
                      setDocumentDiscountSearchOpen(true);
                  }}
                  onFocus={() => {
                    if (availableDiscounts.length > 0)
                      setDocumentDiscountSearchOpen(true);
                  }}
                  onBlur={() =>
                    setTimeout(() => setDocumentDiscountSearchOpen(false), 150)
                  }
                  placeholder={
                    discountsLoading
                      ? "Loading discounts…"
                      : discountsError
                        ? "Discounts unavailable"
                        : availableDiscounts.length === 0
                          ? "No invoice discounts are available"
                          : "Search discounts for the whole invoice..."
                  }
                  disabled={
                    builderBusy ||
                    discountsLoading ||
                    !!discountsError ||
                    availableDiscounts.length === 0
                  }
                />
              </Field>
              {documentDiscountSearchOpen && (
                <div
                  style={{
                    position: "absolute",
                    top: "100%",
                    left: 0,
                    right: 0,
                    border: "1px solid #E4E4E7",
                    zIndex: 18,
                    maxHeight: 220,
                    overflow: "auto",
                    marginTop: 4,
                  }}
                  className="bg-white rounded-md"
                >
                  {matchingDocumentDiscounts().length === 0 ? (
                    <div
                      style={{ padding: "10px 12px" }}
                      className="text-ink-secondary text-ui-body"
                    >
                      No discounts match.
                    </div>
                  ) : (
                    matchingDocumentDiscounts().map((d) => (
                      <Button
                        key={d.id}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          addDocumentDiscount(d);
                        }}
                        style={{
                          padding: "10px 12px",
                          cursor: "pointer",
                          borderBottom: "1px solid #E4E4E7",
                          display: "flex",
                          justifyContent: "space-between",
                          gap: 8,
                          alignItems: "center",
                        }}
                        variant="ghost"
                        className="w-full justify-start text-left whitespace-normal"
                        onClick={(event) => {
                          if (event.detail === 0)
                            ((e) => {
                              e.preventDefault();
                              addDocumentDiscount(d);
                            })(event);
                        }}
                        disabled={builderBusy}
                      >
                        {" "}
                        <span
                          style={{
                            minWidth: 0,
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                          className="text-zinc-900 font-medium"
                        >
                          {d.name}
                        </span>{" "}
                        <span
                          style={{ whiteSpace: "nowrap" }}
                          className="text-zinc-900 text-ui-body"
                        >
                          {formatDiscountLabel(d)}
                        </span>{" "}
                      </Button>
                    ))
                  )}
                </div>
              )}
            </div>
          )}
        </Card>{" "}
        {!editMode && (
          <Card className="p-4">
            {sectionHeader("Attachments")}
            <input
              ref={attachmentInputRef}
              type="file"
              multiple
              accept={ATTACHMENT_ACCEPT}
              onChange={handleQueuedAttachments}
              aria-describedby={`${queuedAttachmentHelpId} ${queuedAttachmentStatusId}`}
              style={{
                display: "none",
              }}
            />
            <div
              id={queuedAttachmentHelpId}
              style={{
                lineHeight: 1.45,
                marginBottom: 12,
              }}
              className="text-ui-body text-ink-secondary"
            >
              {ATTACHMENT_HELP_TEXT}
              <br />
              {ATTACHMENT_VISIBILITY_TEXT}
            </div>
            <Button
              type="button"
              onClick={() => attachmentInputRef.current?.click()}
              aria-describedby={`${queuedAttachmentHelpId} ${queuedAttachmentStatusId}`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
              }}
              variant={"secondary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
              disabled={builderBusy || !canAddQueuedAttachments}
            >
              <Upload size={14} strokeWidth={2.2} />
              Add files
            </Button>
            {queuedAttachments.length > 0 ? (
              <div
                style={{
                  display: "grid",
                  gap: 8,
                  marginTop: 12,
                }}
              >
                {queuedAttachments.map((file, idx) => (
                  <div
                    key={`${file.name}-${file.size}-${idx}`}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "minmax(0, 1fr) auto auto",
                      alignItems: "center",
                      gap: 8,
                      padding: "9px 10px",
                      border: "1px solid #E4E4E7",
                    }}
                    className="rounded-md bg-zinc-50"
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        minWidth: 0,
                      }}
                    >
                      <Paperclip size={15} strokeWidth={2.1} />
                      <span
                        style={{
                          minWidth: 0,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                        className="text-ui-body font-medium text-zinc-900"
                      >
                        {file.name}
                      </span>
                    </div>
                    <span
                      style={{
                        whiteSpace: "nowrap",
                      }}
                      className="text-ui-body text-ink-secondary"
                    >
                      {formatFileSize(file.size)}
                    </span>
                    <Button
                      type="button"
                      onClick={() => removeQueuedAttachment(idx)}
                      aria-label={`Remove ${file.name}`}
                      style={{
                        width: 32,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                      variant={"secondary"}
                      onClickCapture={(event) =>
                        event.currentTarget.focus({
                          preventScroll: true,
                        })
                      }
                      className="min-w-11"
                      disabled={builderBusy}
                    >
                      <Trash2 size={15} strokeWidth={2.2} />
                    </Button>
                  </div>
                ))}
                <div
                  id={queuedAttachmentStatusId}
                  role="status"
                  aria-live="polite"
                  className="text-ui-body text-ink-secondary"
                >
                  {invoiceAttachmentLimitLabel(queuedAttachments)}
                </div>
              </div>
            ) : (
              <div
                id={queuedAttachmentStatusId}
                role="status"
                aria-live="polite"
                style={{
                  marginTop: 10,
                }}
                className="text-ui-body text-ink-secondary"
              >
                No files selected.
              </div>
            )}
          </Card>
        )}{" "}
        <Card className="p-4">
          {sectionHeader("Delivery")}
          <div
            style={{
              marginBottom: 14,
            }}
          >
            {" "}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
                marginBottom: 4,
              }}
            >
              {" "}
            </div>{" "}
            {aiSummaryEnabled && linkedServiceRecordId && (
              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  alignItems: "center",
                  gap: 14,
                  marginBottom: 8,
                }}
              >
                <span className="text-ui-body text-ink-secondary">
                  Pull from visit:
                </span>
                {[
                  {
                    key: "jobSummary",
                    label: "Job summary",
                  },
                  {
                    key: "forms",
                    label: "Field observations",
                  },
                  {
                    key: "lineItems",
                    label: "Line items",
                  },
                ].map(({ key, label }) => (
                  <label
                    key={key}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      cursor: "pointer",
                    }}
                    className="ui-choice-label flex items-center gap-2 text-ui-body text-zinc-900"
                  >
                    <Checkbox
                      checked={aiSources[key]}
                      onChange={(e) =>
                        setAiSources((prev) => ({
                          ...prev,
                          [key]: e.target.checked,
                        }))
                      }
                      disabled={builderBusy}
                    />
                    {label}
                  </label>
                ))}
              </div>
            )}
            <div
              style={{
                position: "relative",
              }}
            >
              <Field className="min-w-0" label="Notes (optional)">
                <Textarea
                  data-own-mic="true"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={2}
                  placeholder=""
                  style={{
                    resize: "vertical",
                  }}
                  disabled={builderBusy}
                />
              </Field>
              <div className="mt-2 flex items-center justify-end gap-2">
                <AiWriteButton
                  disabled={builderBusy || dictationPending}
                  loading={aiNotesLoading}
                  onClick={handleWriteNotesWithAI}
                  title={notes.trim() ? "Rewrite with AI" : "Write with AI"}
                />
                <DictationButton
                  presentation="admin"
                  dictationContext={{ customerId: selectedCustomer?.id || editInvoice?.customer_id }}
                  disabled={builderBusy}
                  onAppend={(t) => {
                    if (!builderBusy)
                      setNotes((prev) => appendDictation(prev, t));
                  }}
                  title="Dictate notes"
                  size={44}
                />
              </div>
            </div>{" "}
          </div>{" "}
          {emailMessageEnabled && (
            <div
              style={{
                marginBottom: 14,
              }}
            >
              {" "}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  marginBottom: 4,
                }}
              >
                {" "}
                <label
                  style={{
                    display: "block",
                  }}
                  className="text-ui-body text-ink-secondary"
                >
                  Email thank-you (optional)
                </label>{" "}
              </div>{" "}
              <div
                style={{
                  position: "relative",
                }}
              >
                <Field className="min-w-0" label="Email message (optional)">
                  <Textarea
                    data-own-mic="true"
                    value={emailMessage}
                    onChange={(e) =>
                      setEmailMessage(e.target.value.slice(0, 800))
                    }
                    rows={2}
                    placeholder="A short, warm thank-you note for the invoice email."
                    style={{
                      resize: "vertical",
                    }}
                    disabled={builderBusy}
                  />
                </Field>
                <div className="mt-2 flex items-center justify-end gap-2">
                  <AiWriteButton
                    disabled={builderBusy || dictationPending}
                    loading={aiMessageLoading}
                    onClick={handleWriteThankYouWithAI}
                    title={
                      emailMessage.trim() ? "Rewrite with AI" : "Write with AI"
                    }
                  />
                  <DictationButton
                    presentation="admin"
                    dictationContext={{ customerId: selectedCustomer?.id || editInvoice?.customer_id }}
                    disabled={builderBusy}
                    onAppend={(t) =>
                      !builderBusy &&
                      setEmailMessage((prev) => appendDictation(prev, t, 800))
                    }
                    title="Dictate thank-you"
                    size={44}
                  />
                </div>
              </div>{" "}
              <div
                style={{
                  marginTop: 4,
                }}
                className="text-ui-body text-ink-secondary"
              >
                Appears in the invoice email, below the service summary — not on
                the PDF.
              </div>{" "}
            </div>
          )}{" "}
          <div
            style={{
              marginBottom: 14,
            }}
          >
            {" "}
            <div
              style={{
                marginBottom: 6,
              }}
              className="text-ui-body text-ink-secondary"
            >
              {editMode ? "Due date" : "Schedule"}
            </div>{" "}
            <div
              style={{
                display: "grid",
                gridTemplateColumns: isMobile || editMode ? "1fr" : "1fr 1fr",
                gap: 8,
              }}
            >
              {" "}
              {!editMode && (
                <div>
                  {" "}
                  <Field label={<>Send</>} className="min-w-0">
                    <Select
                      value={sendTiming}
                      onChange={(e) => setSendTiming(e.target.value)}
                      disabled={builderBusy}
                    >
                      {" "}
                      <option value="now">Immediately</option>{" "}
                      <option value="tomorrow_8">Tomorrow at 8 AM</option>{" "}
                      <option value="custom">Custom time</option>{" "}
                      <option value="draft">Save draft</option>{" "}
                    </Select>
                  </Field>{" "}
                </div>
              )}{" "}
              <div>
                {" "}
                <Field label={<>Due</>} className="min-w-0">
                  <Select
                    value={dueTiming}
                    onChange={(e) => setDueTiming(e.target.value)}
                    disabled={builderBusy}
                  >
                    {" "}
                    <option value="today">Today</option>{" "}
                    <option value="tomorrow">Tomorrow</option>{" "}
                    <option value="7">In 7 days</option>{" "}
                    <option value="30">In 30 days</option>{" "}
                    <option value="custom">Custom date</option>{" "}
                  </Select>
                </Field>{" "}
              </div>{" "}
            </div>
            {(sendTiming === "custom" || dueTiming === "custom") && (
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: isMobile || editMode ? "1fr" : "1fr 1fr",
                  gap: 8,
                  marginTop: 8,
                }}
              >
                {!editMode &&
                  (sendTiming === "custom" ? (
                    <Field className="min-w-0" label="Send date and time">
                      <Input
                        type="datetime-local"
                        value={sendCustomAt}
                        onChange={(e) => setSendCustomAt(e.target.value)}
                        disabled={builderBusy}
                      />
                    </Field>
                  ) : (
                    <div />
                  ))}
                {dueTiming === "custom" ? (
                  <Field className="min-w-0" label="Due date">
                    <Input
                      type="date"
                      value={dueCustomDate}
                      onChange={(e) => setDueCustomDate(e.target.value)}
                      disabled={builderBusy}
                    />
                  </Field>
                ) : (
                  <div />
                )}
              </div>
            )}
          </div>{" "}
          {!editMode && (
            <div
              style={{
                marginBottom: 16,
                opacity: sendTiming !== "draft" ? 1 : 0.5,
              }}
            >
              {" "}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  marginBottom: requestReview ? 8 : 0,
                }}
              >
                {" "}
                <Checkbox
                  checked={requestReview}
                  onChange={(e) => setRequestReview(e.target.checked)}
                  id="review-toggle"
                  label="Send review request"
                  disabled={builderBusy || sendTiming === "draft"}
                />{" "}
              </div>
              {requestReview && (
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr",
                    gap: 8,
                    paddingLeft: 22,
                  }}
                >
                  {" "}
                  <Field className="min-w-0" label="Review timing">
                    <Select
                      value={reviewTiming}
                      onChange={(e) => setReviewTiming(e.target.value)}
                      disabled={builderBusy || sendTiming === "draft"}
                    >
                      {" "}
                      <option value="now">Now</option>{" "}
                      <option value="120">In 2 hours</option>{" "}
                      <option value="tomorrow_8">Tomorrow at 8 AM</option>{" "}
                      <option value="custom">Custom time</option>{" "}
                    </Select>
                  </Field>
                  {reviewTiming === "custom" && (
                    <Field className="min-w-0" label="Review date and time">
                      <Input
                        type="datetime-local"
                        value={reviewCustomAt}
                        onChange={(e) => setReviewCustomAt(e.target.value)}
                        disabled={builderBusy || sendTiming === "draft"}
                      />
                    </Field>
                  )}
                </div>
              )}
            </div>
          )}{" "}
        </Card>{" "}
      </div>{" "}
      <div
        style={{
          position: isMobile ? "relative" : "sticky",
          top: 20,
          alignSelf: "start",
        }}
      >
        {" "}
        <Card className="p-4">
          {" "}
          <div
            style={{
              marginBottom: 4,
            }}
            className="text-ui-body font-medium text-zinc-900"
          >
            Invoice summary
          </div>{" "}
          <div
            style={{
              marginBottom: 12,
            }}
            className="text-ui-body text-ink-secondary"
          >
            {selectedCustomer
              ? `${selectedCustomer.first_name} ${selectedCustomer.last_name}`
              : "No customer selected"}
          </div>{" "}
          <div
            style={{
              display: "grid",
              gap: 6,
              marginBottom: 14,
            }}
            className="text-ui-body text-zinc-900"
          >
            {" "}
            {!editMode && (
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                {" "}
                <span className="text-ink-secondary">Send</span>{" "}
                <span>
                  {sendTiming === "now"
                    ? "Immediately"
                    : sendTiming === "draft"
                      ? "Draft"
                      : sendTiming === "tomorrow_8"
                        ? "Tomorrow 8 AM"
                        : "Custom"}
                </span>{" "}
              </div>
            )}{" "}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              {" "}
              <span className="text-ink-secondary">Due</span>{" "}
              <span>
                {dueTiming === "today"
                  ? "Today"
                  : dueTiming === "tomorrow"
                    ? "Tomorrow"
                    : dueTiming === "7"
                      ? "7 days"
                      : dueTiming === "30"
                        ? "30 days"
                        : dueCustomDate || "Custom"}
              </span>{" "}
            </div>{" "}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              {" "}
              <span className="text-ink-secondary">Sales tax</span>{" "}
              <span>
                {editMode
                  ? taxRate > 0
                    ? `${(taxRate * 100).toFixed(2).replace(/\.?0+$/, "")}%`
                    : "None"
                  : isCommercial
                    ? "Commercial only"
                    : "None"}
              </span>{" "}
            </div>{" "}
          </div>{" "}
          <Button
            onClick={editMode ? handleSave : handleCreate}
            style={{
              width: "100%",
              marginBottom: 14,
            }}
            onClickCapture={(event) =>
              event.currentTarget.focus({
                preventScroll: true,
              })
            }
            className="min-w-11"
            disabled={builderBusy || dictationPending}
            loading={saving}
            variant="primary"
          >
            {primaryActionLabel}
          </Button>
          {lineItems
            .filter((i) => i.description)
            .map((item, i) => {
              const amount = lineAmount(item);
              return (
                <div
                  key={item.client_id || i}
                  style={{
                    ...summaryRowStyle(13),
                    paddingLeft: item._kind === "discount" ? 12 : 0,
                  }}
                >
                  {" "}
                  <span style={summaryLabelStyle}>
                    {item.description}
                    {item.quantity > 1 ? ` x${item.quantity}` : ""}
                  </span>{" "}
                  <span style={summaryAmountStyle}>
                    {amount < 0 ? "-" : ""}${Math.abs(amount).toFixed(2)}
                  </span>{" "}
                </div>
              );
            })}
          <div
            style={{
              borderTop: "1px solid #E4E4E7",
              marginTop: 12,
              paddingTop: 12,
            }}
          >
            {" "}
            <div style={summaryRowStyle()}>
              {" "}
              <span style={summaryLabelStyle}>Subtotal</span>
              <span style={summaryAmountStyle}>
                ${subtotal.toFixed(2)}
              </span>{" "}
            </div>
            {lineDiscountAmt > 0 && (
              <div style={summaryRowStyle()}>
                {" "}
                <span style={summaryLabelStyle}>Line-item discounts</span>
                <span style={summaryAmountStyle}>
                  -${lineDiscountAmt.toFixed(2)}
                </span>{" "}
              </div>
            )}
            {tax > 0 && (
              <div style={summaryRowStyle()}>
                {" "}
                <span style={summaryLabelStyle}>
                  Tax ({Math.round(taxRate * 100)}%)
                </span>
                <span style={summaryAmountStyle}>${tax.toFixed(2)}</span>{" "}
              </div>
            )}
            <div
              style={{
                ...summaryRowStyle(18, 700),
                marginTop: 8,
                paddingTop: 8,
                borderTop: "2px solid #18181B",
              }}
            >
              {" "}
              <span style={summaryLabelStyle}>Total</span>
              <span style={summaryAmountStyle}>${total.toFixed(2)}</span>{" "}
            </div>
            {cardCharge.surcharge > 0 && (
              <div
                style={{
                  ...summaryRowStyle(),
                  marginTop: 6,
                }}
              >
                {" "}
                <span style={summaryLabelStyle}>Credit card surcharge</span>
                <span style={summaryAmountStyle}>
                  ${cardCharge.surcharge.toFixed(2)}
                </span>{" "}
              </div>
            )}
          </div>{" "}
        </Card>{" "}
      </div>{" "}
    </div>
  );
}

// ── Follow-up Sequence Panel (per-invoice) ──

const pluralInvoices = (n) => `${n} invoice${n === 1 ? "" : "s"}`;

// Who a combined send reaches, as the confirm names it. No number when the server sent none (it could not
// read the balance in time): "all invoices", never a count that may be wrong.
const combinedAudience = (invoiceCount) => {
  if (!Number.isInteger(invoiceCount) || invoiceCount < 1) return "all invoices";
  return invoiceCount === 1 ? "the 1 invoice" : `all ${invoiceCount} invoices`;
};

// Why combined reminders are paused, as the server reported it: what the
// office typed, or the system's own reason. null when it gave none.
const combinedPausedReasonText = (customerSchedule) => {
  const reason = String(customerSchedule?.pausedReason || "").trim();
  if (!reason) return null;
  return customerSchedule.pausedBy === "staff"
    ? `by the office: "${reason}"`
    : `automatically: ${reason}`;
};

// The panel's line for a customer on combined reminders (GET /:id/followup
// `customerSchedule`): this invoice is reminded together with the customer's
// other overdue invoices, at the combined step. Exported for tests.
export function combinedReminderSummary(customerSchedule) {
  if (!customerSchedule) return null;
  const { stepLabel, invoiceCount, status, nextTouchAt } = customerSchedule;
  // invoiceCount is null when the server could not read the balance in time: no number then.
  const lead = Number.isInteger(invoiceCount) && invoiceCount > 0
    ? `On combined reminders with ${pluralInvoices(invoiceCount)} for this customer.`
    : "On combined reminders for this customer.";
  if (status === "paused") {
    const why = combinedPausedReasonText(customerSchedule);
    return why
      ? `${lead} Combined reminders are paused (${why}).`
      : `${lead} Combined reminders are paused.`;
  }
  if (!stepLabel) return lead;
  // Eastern wall clock (the portal is Eastern-only), whatever zone the browser is in.
  const when = nextTouchAt ? ` on ${formatETDateTime(nextTouchAt)} ET` : "";
  return `${lead} Next: the ${stepLabel}${when}.`;
}

// What "Send now" asks and posts. For a customer on combined reminders the
// server sends the COMBINED step to all of the customer's overdue invoices,
// and only with this explicit confirmation of the step shown (a stale panel
// gets a 409 instead). Exported for tests.
export function followupSendNowPlan(data) {
  const customerSchedule = data?.customerSchedule;
  if (!customerSchedule) {
    return { confirmText: "Send the next follow-up SMS right now?", body: undefined };
  }
  const { id, stepIndex, stepLabel, invoiceCount } = customerSchedule;
  const step = stepLabel ? `the ${stepLabel}` : "the current combined reminder";
  return {
    confirmText: `This customer is on combined reminders. Send ${step} now to ${combinedAudience(invoiceCount)} on their balance, not just this one?`,
    body: { combined: true, scheduleId: id, stepIndex },
  };
}

// A follow-up action the server refused: its own message (in flight, not
// sent, paused, confirm required) when it sent one. Exported for tests.
export function followupActionErrorMessage(err) {
  return err?.serverError || "Action failed";
}

// The staff controls for a customer on combined reminders (POST
// /admin/customers/:id/dunning-schedule/{pause,resume}): which button the
// panel offers for the schedule's status and what it asks first. These act on
// the CUSTOMER's combined reminders, not on this one invoice. No button
// without the customer id (an older server), and none unless the server says
// the schedule is controllable (combined reminders are switched on for this
// customer; a schedule waiting to be handed back offers nothing). Resume
// always confirms, naming why the reminders were paused. Release is
// deliberately not offered here: the next run combines a released customer's
// invoices again, so a button could not keep what it promised.
// Exported for tests.
export function combinedReminderControls(customerSchedule) {
  if (!customerSchedule?.customerId || customerSchedule.controllable !== true) return [];
  if (customerSchedule.status === "paused") {
    const why = combinedPausedReasonText(customerSchedule);
    return [
      {
        control: "resume",
        label: "Resume combined",
        confirmText: why
          ? `Resume combined reminders for this customer? They were paused ${why}.`
          : "Resume combined reminders for this customer?",
      },
    ];
  }
  return [
    {
      control: "pause",
      label: "Pause combined",
      promptText:
        'Why pause combined reminders for this customer? (e.g. "customer said they\'ll pay Friday")',
    },
  ];
}

function FollowupPanel({ invoiceId, showToast, isMobile }) {
  const busyRef = useRef(false);
  const loadSeqRef = useRef(0);
  const [data, setData] = useState(null);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState(false);
  const load = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    setReadError(false);
    const d = await adminFetch(`/admin/invoices/${invoiceId}/followup`).catch(
      () => null,
    );
    if (seq !== loadSeqRef.current) return;
    setData(d);
    setReadError(!d);
  }, [invoiceId]);
  useEffect(() => {
    setData(null);
    load();
    return () => {
      loadSeqRef.current += 1;
    };
  }, [load]);
  const act = async (path, body) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await adminFetch(`/admin/invoices/${invoiceId}/followup/${path}`, {
        method: "POST",
        body: body ? JSON.stringify(body) : undefined,
      });
      showToast("Done");
      await load();
    } catch (err) {
      showToast(followupActionErrorMessage(err), "error");
      // A refusal means what the panel shows is out of date: show the current state.
      if (err?.status === 409) await load();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  // Pause / resume for the CUSTOMER's combined reminders (the customer's own
  // schedule routes; every press is on their activity log).
  const actCombined = async (customerId, control, body) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await adminFetch(
        `/admin/customers/${customerId}/dunning-schedule/${control}`,
        {
          method: "POST",
          body: body ? JSON.stringify(body) : undefined,
        },
      );
      showToast(
        control === "pause"
          ? "Combined reminders paused"
          : "Combined reminders resumed",
      );
      await load();
    } catch (err) {
      showToast(followupActionErrorMessage(err), "error");
      // A refusal (409), or a combined schedule that closed since the panel
      // loaded (404), means the panel is out of date: show the current state.
      if (err?.status === 409 || err?.status === 404) await load();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  if (readError)
    return (
      <ActionFeedback error onRetry={load} className="my-4">
        Could not load invoice follow-up.
      </ActionFeedback>
    );
  if (!data)
    return (
      <div
        style={{
          marginTop: 10,
        }}
        className="text-ui-body text-ink-secondary"
      >
        Loading follow-up…
      </div>
    );
  const seq = data.sequence;
  const steps = data.steps || [];
  const nextStep = seq ? steps[seq.step_index] : null;
  const combinedSummary = combinedReminderSummary(data.customerSchedule);
  const combinedControls = combinedReminderControls(data.customerSchedule);
  const sendNowPlan = followupSendNowPlan(data);
  return (
    <div className="mt-3 p-3 rounded-md bg-zinc-50 border border-solid border-zinc-200">
      {" "}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 10,
          flexWrap: "wrap",
          gap: 8,
        }}
      >
        {" "}
        <div className="text-ui-body font-medium text-zinc-900">
          Automated follow-ups
        </div>
        {seq ? (
          <Badge className="max-w-full whitespace-normal">
            {seq.status.replace("_", " ")}
          </Badge>
        ) : (
          <Badge className="max-w-full whitespace-normal">not scheduled</Badge>
        )}
      </div>
      {!seq && combinedSummary && (
        <div
          style={{
            marginBottom: 10,
            lineHeight: 1.6,
          }}
          className="text-ui-body text-ink-secondary"
        >
          {combinedSummary}
        </div>
      )}
      {seq && (
        <div
          style={{
            marginBottom: 10,
            lineHeight: 1.6,
          }}
          className="text-ui-body text-ink-secondary"
        >
          {" "}
          <div>
            Touches sent:{" "}
            <span className="font-medium">{seq.touches_sent}</span> of{" "}
            {steps.length}
          </div>
          {combinedSummary && <div>{combinedSummary}</div>}
          {!combinedSummary && nextStep && seq.next_touch_at && seq.status === "active" && (
            <div>
              Next: <span className="font-medium">{nextStep.label}</span> on{" "}
              {formatETDateTime(seq.next_touch_at)} ET
            </div>
          )}
          {seq.status === "autopay_hold" && (
            <div>
              On autopay hold — will release after{" "}
              {data.autopayFailureThreshold} failed attempts (
              {seq.autopay_failures_observed} so far)
            </div>
          )}
          {seq.status === "paused" && seq.paused_reason && (
            <div>Paused: {seq.paused_reason}</div>
          )}
          {seq.status === "stopped" && seq.stopped_reason && (
            <div>Stopped: {seq.stopped_reason}</div>
          )}
          {seq.last_touch_at && (
            <div>
              Last touch: {formatETDateTime(seq.last_touch_at)} ET
            </div>
          )}
        </div>
      )}
      <div
        style={{
          display: "flex",
          gap: 6,
          flexWrap: "wrap",
        }}
      >
        {seq && seq.status === "active" && (
          <>
            {" "}
            <Button
              disabled={busy}
              onClick={() => {
                const reason = prompt(
                  'Why pause? (e.g. "customer said they\'ll pay Friday")',
                );
                if (reason !== null)
                  act("pause", {
                    reason,
                  });
              }}
              variant={"secondary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
            >
              Pause
            </Button>{" "}
            <Button
              disabled={busy}
              onClick={() => {
                if (confirm(sendNowPlan.confirmText))
                  act("send-now", sendNowPlan.body);
              }}
              variant={"primary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
            >
              Send next now
            </Button>{" "}
            <Button
              disabled={busy}
              onClick={() => {
                const reason = prompt(
                  'Why stop? (e.g. "waived", "customer disputed")',
                );
                if (reason !== null)
                  act("stop", {
                    reason,
                  });
              }}
              variant={"secondary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
            >
              Stop
            </Button>{" "}
          </>
        )}
        {seq && (seq.status === "paused" || seq.status === "autopay_hold") && (
          <>
            {" "}
            <Button
              disabled={busy}
              onClick={() => act("resume")}
              variant={"secondary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
            >
              Resume
            </Button>{" "}
            <Button
              disabled={busy}
              onClick={() => {
                if (confirm(sendNowPlan.confirmText))
                  act("send-now", sendNowPlan.body);
              }}
              variant={"primary"}
              onClickCapture={(event) =>
                event.currentTarget.focus({
                  preventScroll: true,
                })
              }
              className="min-w-11"
            >
              Send now
            </Button>{" "}
          </>
        )}
      </div>{" "}
      {combinedControls.length > 0 && (
        <div
          style={{
            marginTop: 10,
            paddingTop: 10,
            borderTop: "1px solid #E4E4E7",
          }}
        >
          <div
            style={{
              marginBottom: 6,
            }}
            className="text-ui-body text-ink-secondary"
          >
            Combined reminders (all of this customer's overdue invoices)
          </div>
          <div
            style={{
              display: "flex",
              gap: 6,
              flexWrap: "wrap",
            }}
          >
            {combinedControls.map((c) => (
              <Button
                key={c.control}
                disabled={busy}
                onClick={() => {
                  const customerId = data.customerSchedule.customerId;
                  if (c.promptText) {
                    const reason = prompt(c.promptText);
                    if (reason !== null)
                      actCombined(customerId, c.control, {
                        reason,
                      });
                    return;
                  }
                  if (c.confirmText && !confirm(c.confirmText)) return;
                  actCombined(customerId, c.control);
                }}
                variant={"secondary"}
                onClickCapture={(event) =>
                  event.currentTarget.focus({
                    preventScroll: true,
                  })
                }
                className="min-w-11"
              >
                {c.label}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
