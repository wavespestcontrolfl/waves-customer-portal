/**
 * <BillingRecoveryPage> — /admin/billing-recovery (Tier 1 V2 styling).
 *
 * Three jobs:
 *   1. Surface completed visits that were never invoiced (the silent leak:
 *      priced, non-autopay, per-visit-billed customers whose completion missed
 *      the invoice gate). "Create draft" creates a DRAFT invoice; "Mark free"
 *      records an intentionally-$0 visit (callback, in-window rodent trap check,
 *      waived inspection, follow-up, appointment service) so it leaves the queue
 *      and starts labeling the data.
 *   2. Show AR aging (30/60/90+) for invoiced-but-unpaid invoices so receivables
 *      get chased.
 *   3. List draft invoices for finished visits that nobody ever sent ("Bill made,
 *      never sent"). The leak queue counts any non-void invoice as billed, so a
 *      forgotten draft is on no other list. Read-only: Send and Charge live on
 *      the invoice page.
 *   4. List the recurring accounts behind the dashboard's "MRR at risk" action
 *      item (service paused / autopay paused / overdue / prepay invoice unpaid)
 *      — the item deep-links here, so the number has to be actionable here.
 *
 * Autopay customers are intentionally absent from the LEAK queue — they hold no
 * per-visit price and are billed separately by billing-cron off monthly_rate.
 * The server enforces that guard too; this page never auto-bills. (Paused
 * autopay accounts DO appear in the at-risk MRR list — that's the point.)
 */
import React, { useCallback, useRef, useState } from "react";
import { Banknote } from "lucide-react";
import {
  MoneyHeader,
  MoneyHelpNote,
  MoneySectionCard,
  MoneySummaryGrid,
} from "../../components/admin/MoneyLayout";
import {
  Button, Badge, Select, Textarea,
  Dialog, DialogHeader, DialogTitle, DialogBody, DialogFooter,
  ActionFeedback, Field, Input, UiSurface, buttonStyles, cn,
} from "../../components/ui";
import { etDateString } from "../../lib/timezone";
import { adminFetch } from "../../utils/admin-fetch";
import { draftQuestion, reviewTags } from "./billing-recovery/reviewReasons";
import { useRecoveryRead } from "./billing-recovery/useRecoveryRead";

// Preset reasons for an intentionally-$0 visit (Adam-locked no-cost taxonomy).
export const FREE_REASONS = [
  "Warranty callback / re-treat",
  "In-window rodent trap check",
  "Inspection (waived/credited)",
  "Follow-up re-visit",
  "Appointment service (no-cost)",
  "Other (see note)",
];

export function formatMoney(n) {
  const v = Number(n) || 0;
  return v.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

// Cause codes from /billing-recovery/at-risk-mrr (services/mrr-breakdown.js).
export const AT_RISK_CAUSE_LABELS = {
  service_paused: "Service paused",
  autopay_paused: "Autopay paused",
  overdue: "Overdue invoice",
  prepay_payment_pending: "Prepay invoice unpaid",
};

export function daysSince(dateStr) {
  if (!dateStr) return null;
  const then = new Date(dateStr);
  if (Number.isNaN(then.getTime())) return null;
  return Math.max(0, Math.floor((Date.now() - then.getTime()) / 86400000));
}

// Date-only billing fields (e.g. invoice due_date 'YYYY-MM-DD') must NOT go
// through new Date(), which parses as midnight UTC and renders the prior day
// in ET. Format the calendar components directly.
export function formatDateOnly(d) {
  if (!d) return "—";
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(d));
  if (!m) return String(d);
  return `${Number(m[2])}/${Number(m[3])}/${m[1]}`; // M/D/YYYY
}

// Whole days a date-only due date is past today in ET; 0 when it is not due yet.
export function daysLate(dueDate, today = etDateString()) {
  const due = Date.parse(`${String(dueDate || "").slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(due)) return 0;
  return Math.max(0, Math.round((Date.parse(`${today}T00:00:00Z`) - due) / 86400000));
}

// Timestamptz fields (e.g. completed_at) — the portal is Eastern Time, so render
// the ET calendar date rather than the operator's browser timezone.
export function formatETDate(dateStr) {
  if (!dateStr) return "—";
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleDateString("en-US", { timeZone: "America/New_York" });
}

// Status-only completions (no service_records row) can't be billed here —
// the completion flow must mint the record first. Same deep link the tech
// home uses: DispatchPageV2 consumes ?completeService= once and opens
// CompletionPanel on that visit (its predicate admits completed visits whose
// day payload says has_service_record === false).
export function completionDeepLink(visit) {
  if (!visit?.scheduled_service_id) return null;
  const params = new URLSearchParams({ tab: "schedule" });
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(visit.scheduled_date || ""))) params.set("date", visit.scheduled_date);
  params.set("completeService", String(visit.scheduled_service_id));
  return `/admin/dispatch?${params.toString()}`;
}

function openVisitDialog(event, open, visit) {
  event.currentTarget.focus({ preventScroll: true });
  open(visit);
}

// A link that leads to this visit's invoice waits like the buttons do.
function ActionLink({ busy, children, ...link }) {
  if (busy) return <Button variant="secondary" className="money-visit-primary-action" disabled>{children}</Button>;
  return (
    <a className={cn(buttonStyles({ variant: "secondary", density: "comfortable" }), "money-visit-primary-action")} {...link}>
      {children}
    </a>
  );
}

const isStatusOnly = (visit) => visit.leak_kind === "completed_no_service_record";
// The server refuses Create draft and Mark free on a part-paid visit.
const isPartPaid = (visit) => !!visit.review_reasons?.includes("partial_prepay");

// The step that moves a visit on. The order matters: nothing that makes an invoice
// until the check for another bill works, then the visit's own completion. A
// finished part-paid visit needs an invoice made by hand, unless a prepay bill
// covers it.
function nextStep(visit) {
  if (visit.review_reasons?.includes("coverage_unchecked")) return "check";
  if (isStatusOnly(visit)) return "complete";
  if (visit.review_reasons?.includes("combined_invoice")) return "customer";
  if (isPartPaid(visit)) return visit.prepay_invoice_number ? "elsewhere" : "by-hand";
  return "draft";
}

function ReviewTags({ visit }) {
  const tags = reviewTags(visit);
  return tags.length > 0 && (
    <div className="flex flex-wrap gap-1 mt-1">{tags.map((tag) => <Badge key={tag} tone="neutral">{tag}</Badge>)}</div>
  );
}

function BillAction({ visit, busy, billing, onBill, onCheckAgain }) {
  const customer = encodeURIComponent(visit.customer_id);
  const step = nextStep(visit);
  if (step === "check") return (
    <Button variant="secondary" className="money-visit-primary-action" disabled={busy} onClick={onCheckAgain}>Check again</Button>
  );
  if (step === "complete") return (
    <ActionLink busy={busy} href={completionDeepLink(visit)} title="Opens this visit's completion on the dispatch day — completing it mints the service record and invoice">
      Open completion
    </ActionLink>
  );
  if (step === "customer") return <ActionLink busy={busy} href={`/admin/customers?customerId=${customer}`}>Open customer</ActionLink>;
  if (step === "by-hand") return <ActionLink busy={busy} href={`/admin/invoices?customerId=${customer}`}>Open invoices</ActionLink>;
  if (step === "elsewhere") return null;
  return (
            <Button
              variant="secondary"
              className="money-visit-primary-action"
              loading={billing}
              disabled={busy || !visit.billable}
              onClick={(event) => openVisitDialog(event, onBill, visit)}
              title={!visit.billable ? "No completion record — cannot invoice" : undefined}
            >
              Create draft
            </Button>
  );
}

function VisitRow({ visit, busy, billing, onBill, onCheckAgain, onFree, onElsewhere }) {
  const statusOnly = isStatusOnly(visit);
  const ago = daysSince(visit.completed_at);
  return (
    <tr className="money-visit-row">
      <td className="money-visit-identity">
        <div className="money-visit-customer">{visit.customer || "—"}</div>
        <div className="money-subline u-nums">
          {formatETDate(visit.completed_at)}
          {ago != null && <> · {ago}d ago</>}
          {" · "}
          {visit.service_type || "—"}
        </div>
        {statusOnly && (
          <div className="text-ui-caption text-alert-fg mt-1">Completed by status only — no service record yet</div>
        )}
        {visit.voided_invoice_number && (
          <div className="text-ui-caption text-ink-secondary mt-1">
            Invoice {visit.voided_invoice_number} was voided — check for a replacement invoice before billing
          </div>
        )}
        {visit.billed_elsewhere_invoice_number && (
          <div className="text-ui-caption text-alert-fg mt-1">
            Marked as billed on {visit.billed_elsewhere_invoice_number}, which is now {visit.billed_elsewhere_invoice_status || "no longer live"} — bill this visit or mark it free
          </div>
        )}
        {visit.prepay_invoice_number && (
          <div className="text-ui-caption text-ink-secondary mt-1">
            Prepay bill {visit.prepay_invoice_number} covers this visit — mark it billed elsewhere on that bill, do not bill it again
          </div>
        )}
        {/* Neither a hand-made invoice nor a backdated closeout takes the payment off by itself. */}
        {isPartPaid(visit) && (
          <div className="text-ui-caption text-alert-fg mt-1">
            {formatMoney(visit.prepaid)} of this visit is already paid — check that its invoice takes it off
          </div>
        )}
        <ReviewTags visit={visit} />
      </td>
      <td className="money-visit-price">{visit.price == null ? "—" : formatMoney(visit.price)}</td>
      <td className="money-visit-actions-cell">
        <div className="money-visit-actions">
          <BillAction visit={visit} busy={busy} billing={billing} onBill={onBill} onCheckAgain={onCheckAgain} />
          {/* A status-only visit must finish its closeout first (the server refuses). */}
          {!statusOnly && (
            <button
              type="button"
              className="money-link-btn u-focus-ring"
              disabled={busy}
              onClick={(event) => openVisitDialog(event, onElsewhere, visit)}
            >
              Billed elsewhere
            </button>
          )}
          {!isPartPaid(visit) && (
          <button
            type="button"
            className="money-link-btn u-focus-ring"
            disabled={busy}
            onClick={(event) => openVisitDialog(event, onFree, visit)}
          >
            Mark free
          </button>
          )}
        </div>
        {!statusOnly && !visit.billable && <p className="text-ui-caption text-ink-secondary mt-1">No completion record — cannot invoice</p>}
      </td>
    </tr>
  );
}

// `stale`: the rows may already be handled. Billing waits for a finished, good read.
function VisitTable({ label, visits, stale, busyId, freeFor, elsewhereFor, onBill, onCheckAgain, onFree, onElsewhere }) {
  return (
    <table className="money-visit-table" aria-label={label}>
      <thead className="sr-only"><tr><th>Customer &amp; visit</th><th>Price</th><th>Action</th></tr></thead>
      <tbody>{visits.map((visit) => (
        <VisitRow key={visit.scheduled_service_id} visit={visit} busy={!!busyId || stale}
          billing={busyId === visit.scheduled_service_id && !freeFor && !elsewhereFor}
          onBill={onBill} onCheckAgain={onCheckAgain} onFree={onFree} onElsewhere={onElsewhere} />
      ))}</tbody>
    </table>
  );
}

function countLabel(count, noun) {
  if (count == null) return "—";
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

// Loading and failed look the same in every section. Rows stay on screen through
// a refresh, so a failed refresh says they may be old.
function SectionRead({ read, name, children }) {
  return (
    <>
      {read.error && (
        <div className="money-card-section-pad">
          <ActionFeedback error onRetry={read.load}>
            {read.data ? `${name} couldn't be refreshed. This list may be out of date.` : `${name} couldn't be loaded.`}
          </ActionFeedback>
        </div>
      )}
      {read.loading && !read.data && (
        <div className="money-card-section-pad"><ActionFeedback>Loading…</ActionFeedback></div>
      )}
      {read.data && children}
    </>
  );
}

function EmptyRow({ read, children }) {
  return read.current && <div className="money-row"><ActionFeedback className="w-full">{children}</ActionFeedback></div>;
}

function VisitQueues({ read, onBill, onReview, ...rowProps }) {
  const leaks = read.data?.leaks || [];
  const review = read.data?.needs_review || [];
  return (
    <>
      <MoneySectionCard
        title="Uninvoiced visits"
        right={read.current ? countLabel(leaks.length, "visit") : undefined}
      >
        <SectionRead read={read} name="Visits">
          {leaks.length
            ? <VisitTable label="Uninvoiced visits" visits={leaks} stale={!read.current} onBill={onBill} {...rowProps} />
            : <EmptyRow read={read}>No uninvoiced visits in this window.</EmptyRow>}
        </SectionRead>
      </MoneySectionCard>
      {review.length > 0 && (
        <MoneySectionCard
          title="Needs review"
          right={read.current ? countLabel(review.length, "visit") : undefined}
        >
          <VisitTable label="Needs review visits" onCheckAgain={read.load} visits={review} stale={!read.current} onBill={onReview} {...rowProps} />
        </MoneySectionCard>
      )}
    </>
  );
}

function UnsentDraftsSection({ read }) {
  const drafts = read.data?.drafts || [];
  let body;
  if (drafts.length) body = (
    <>
      <div className="money-card-section-pad text-ink-secondary">
        Review drafts in Invoices. If a visit is marked free, resolve the conflict before sending.
      </div>
      {drafts.map((draft) => (
        <div key={draft.invoice_id} className="money-row">
          <div className="money-row-main">
            <div className="money-row-label">{`${draft.first_name || ""} ${draft.last_name || ""}`.trim() || "—"}</div>
            <div className="money-subline u-nums">
              {draft.scheduled_date ? formatDateOnly(draft.scheduled_date) : formatETDate(draft.completed_at)}
              {" · "}
              {draft.service_type || "—"}
            </div>
            {draft.visit_marked_free && <div className="mt-1"><Badge tone="neutral">visit marked free</Badge></div>}
          </div>
          <div className="money-row-actions">
            <span className="money-row-value">{formatMoney(draft.total)}</span>
            <a
              href={`/admin/invoices?invoice=${encodeURIComponent(draft.invoice_id)}`}
              className="money-link-action u-focus-ring"
              data-ui-text-action
            >
              {draft.invoice_number}
            </a>
          </div>
        </div>
      ))}
    </>
  );
  else body = <EmptyRow read={read}>No unsent drafts older than 24 hours.</EmptyRow>;

  return (
    <MoneySectionCard
      title="Unsent drafts"
      right={read.current && drafts.length ? `${countLabel(drafts.length, "draft")} · ${formatMoney(read.data.summary?.total)}` : undefined}
    >
      <SectionRead read={read} name="Unsent drafts">{body}</SectionRead>
    </MoneySectionCard>
  );
}

// Stored invoice status in words. It stays "sent" or "viewed" after the due date
// passes, so a late bill also shows how late it is.
const BALANCE_STATUS_LABELS = { sent: "Sent", viewed: "Viewed", overdue: "Overdue", processing: "Payment processing" };

function BalanceRow({ balance }) {
  const late = balance.status === "processing" ? 0 : daysLate(balance.due_date); // a payment on its way is not late
  const overdue = balance.status === "overdue"; // a card dispute sets this before the due date passes
  return (
    <div className="money-row">
      <div className="money-row-main">
        <div className="money-payer-head">
          <a
            href={`/admin/invoices?invoice=${encodeURIComponent(balance.invoice_id)}`}
            className="money-link-action u-focus-ring px-0"
            data-ui-text-action
          >
            {balance.customer}
          </a>
          {late > 0 && <Badge tone="alert">{late} {late === 1 ? "day" : "days"} late</Badge>}
          {!(late > 0 && overdue) && <Badge tone={overdue ? "alert" : "neutral"}>{BALANCE_STATUS_LABELS[balance.status] || balance.status}</Badge>}
        </div>
        <div className="money-subline u-nums">Due {formatDateOnly(balance.due_date)}</div>
      </div>
      <strong className="money-row-value">{balance.amount == null ? "—" : formatMoney(balance.amount)}</strong>
    </div>
  );
}

function AgingSection({ read }) {
  const aging = read.data;
  const buckets = (read.current && aging.aging) || {};
  const body = (
    <>
      {[
        ["Current", buckets.current, false],
        ["1–30 days", buckets.days_30, false],
        ["31–60 days", buckets.days_60, false],
        ["61 days or more", buckets.days_90_plus, buckets.days_90_plus > 0],
      ].map(([label, amount, alert]) => (
        <div key={label} className="money-row">
          <span className="money-subline">{label}</span>
          <strong className={cn("money-row-value", alert && "text-alert-fg")}>
            {amount == null ? "—" : formatMoney(amount)}
          </strong>
        </div>
      ))}
      {aging?.top_balances?.length ? (
        aging.top_balances.map((balance) => <BalanceRow key={balance.invoice_id} balance={balance} />)
      ) : (
        <EmptyRow read={read}>No outstanding balances.</EmptyRow>
      )}
    </>
  );
  return (
    <MoneySectionCard title="Invoice aging">
      <SectionRead read={read} name="Invoice aging">{body}</SectionRead>
    </MoneySectionCard>
  );
}

function AtRiskSection({ read }) {
  const atRiskMrr = read.data;
  let body;
  if (atRiskMrr?.accounts?.length) body = atRiskMrr.accounts.map((account) => (
    <div key={account.id} className="money-row">
      <div className="money-row-main">
        <a
          href={`/admin/customers?customerId=${account.id}`}
          className="money-link-action u-focus-ring px-0"
          data-ui-text-action
        >
          {`${account.firstName || ""} ${account.lastName || ""}`.trim() || "Unnamed account"}
        </a>
        <div className="flex flex-wrap gap-1 mt-1">
          {account.causes.map((cause) => <Badge key={cause} tone="neutral">{AT_RISK_CAUSE_LABELS[cause] || cause}</Badge>)}
        </div>
      </div>
      <strong className="money-row-value">{account.monthlyRate == null ? "—" : `${formatMoney(account.monthlyRate)}/mo`}</strong>
    </div>
  ));
  else body = <EmptyRow read={read}>No accounts at risk.</EmptyRow>;

  return (
    <MoneySectionCard
      title="Monthly revenue at risk"
      right={read.current ? `${formatMoney(atRiskMrr.atRisk)}/mo · ${countLabel(atRiskMrr.count, "account")}` : undefined}
    >
      <SectionRead read={read} name="Accounts at risk">{body}</SectionRead>
    </MoneySectionCard>
  );
}

function RecoverySummary({ summary, aging }) {
  const money = (amount) => amount == null ? "—" : formatMoney(amount);
  const visits = countLabel(summary?.leak_visits, "visit");
  const customers = countLabel(summary?.leak_customers, "customer");
  return (
    <MoneySummaryGrid items={[
      {
        label: "Uninvoiced",
        value: money(summary?.leak_dollars),
        sub: summary ? `${visits} · ${customers}` : "—",
      },
      {
        label: "Needs review",
        value: money(summary?.review_dollars),
        sub: countLabel(summary?.review_visits, "visit"),
      },
      {
        label: "Outstanding",
        value: money(aging?.total_outstanding),
        sub: countLabel(aging?.invoice_count, "invoice"),
      },
      {
        label: "Overdue",
        value: money(aging?.total_overdue),
        sub: "Included in total",
        alert: aging?.total_overdue > 0,
      },
    ]} />
  );
}

// What the last action did. It stays in view, because the row that was tapped
// can be several screens down the list.
function ActionNotice({ notice, onClose }) {
  return (
    <div className="money-notice">
      <ActionFeedback error={notice.error}>{notice.text}</ActionFeedback>
      <div className={cn("mt-2", notice.invoiceId && "grid grid-cols-2 gap-2")}>
        <Button variant="ghost" className="w-full" onClick={onClose}>Close</Button>
        {notice.invoiceId && (
          <a
            href={`/admin/invoices?invoice=${encodeURIComponent(notice.invoiceId)}`}
            className={cn(buttonStyles({ variant: "primary", density: "comfortable" }), "w-full")}
          >
            Open draft
          </a>
        )}
      </div>
    </div>
  );
}

export default function BillingRecoveryPage() {
  const [scope, setScope] = useState({ days: 90 });
  const leaks = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/leaks?days=${scope.days}`), scope);
  const drafts = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/unsent-drafts?days=${scope.days}`), scope);
  const aging = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/aging`));
  const atRisk = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/at-risk-mrr`));
  const [busyId, setBusyId] = useState(null);
  const busyRef = useRef(false);
  const [actionNotice, setActionNotice] = useState(null); // { text, invoiceId?, error? }
  const [freeError, setFreeError] = useState(null);
  const [freeFor, setFreeFor] = useState(null); // visit pending "mark free"
  const [freeReason, setFreeReason] = useState(FREE_REASONS[0]);
  const [freeNote, setFreeNote] = useState("");
  const [elsewhereFor, setElsewhereFor] = useState(null); // visit pending "billed elsewhere"
  const [elsewhereInvoice, setElsewhereInvoice] = useState("");
  const [elsewhereNote, setElsewhereNote] = useState("");
  const [elsewhereError, setElsewhereError] = useState(null);

  const refreshAll = useCallback(
    () => Promise.all([leaks.load(), drafts.load(), aging.load(), atRisk.load()]),
    [leaks.load, drafts.load, aging.load, atRisk.load],
  );

  // A write the server turned away for an expired session or a rate limit never
  // reached the route, so the shared helper may send it again.
  const bill = useCallback(async (visit) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(visit.scheduled_service_id);
    setActionNotice(null);
    try {
      const result = await adminFetch(`/admin/billing-recovery/${visit.scheduled_service_id}/bill`, { method: "POST", body: "{}" });
      setActionNotice({ text: "Draft invoice created. Review and send it from Invoices.", invoiceId: result?.invoice?.id });
      await refreshAll();
    } catch (e) {
      setActionNotice({ text: `${visit.customer}: ${e.message || "Could not create invoice"}`, error: true });
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }, [refreshAll]);

  const submitFree = useCallback(async () => {
    if (!freeFor || busyRef.current) return;
    busyRef.current = true;
    setFreeError(null);
    setActionNotice(null);
    const reason = freeReason === "Other (see note)" ? (freeNote.trim() || "Other") : `${freeReason}${freeNote.trim() ? ` — ${freeNote.trim()}` : ""}`;
    setBusyId(freeFor.scheduled_service_id);
    try {
      await adminFetch(`/admin/billing-recovery/${freeFor.scheduled_service_id}/dismiss`, {
        method: "POST", body: JSON.stringify({ reason }),
      });
      setFreeFor(null);
      setFreeNote("");
      setFreeReason(FREE_REASONS[0]);
      setActionNotice({ text: "Visit marked intentionally free. No invoice was created." });
      await refreshAll();
    } catch (e) {
      setFreeError(e.message || "Could not record disposition");
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }, [freeFor, freeReason, freeNote, refreshAll]);

  const submitElsewhere = useCallback(async () => {
    if (!elsewhereFor || busyRef.current) return;
    const invoiceNumber = elsewhereInvoice.trim();
    if (!invoiceNumber) { setElsewhereError("Enter the invoice number that bills this visit."); return; }
    busyRef.current = true;
    setElsewhereError(null);
    setActionNotice(null);
    setBusyId(elsewhereFor.scheduled_service_id);
    try {
      await adminFetch(`/admin/billing-recovery/${elsewhereFor.scheduled_service_id}/billed-elsewhere`, {
        method: "POST", body: JSON.stringify({ invoiceNumber, note: elsewhereNote.trim() || null }),
      });
      setElsewhereFor(null);
      setElsewhereInvoice("");
      setElsewhereNote("");
      setActionNotice({ text: "Covering invoice recorded. The visit was removed from recovery." });
      await refreshAll();
    } catch (e) {
      setElsewhereError(e.message || "Could not record the covering invoice");
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  }, [elsewhereFor, elsewhereInvoice, elsewhereNote, refreshAll]);

  const showFree = (visit) => {
    setActionNotice(null);
    setFreeFor(visit);
    setFreeReason(FREE_REASONS[0]);
    setFreeNote("");
    setFreeError(null);
  };
  const closeFree = () => { if (!busyRef.current) setFreeFor(null); };
  const showElsewhere = (visit) => {
    setActionNotice(null);
    setElsewhereFor(visit);
    // A visit an unpaid prepay bill covers opens with that bill's number filled in.
    setElsewhereInvoice(visit.prepay_invoice_number || "");
    setElsewhereNote("");
    setElsewhereError(null);
  };
  const closeElsewhere = () => { if (!busyRef.current) setElsewhereFor(null); };
  const reviewThenBill = (visit) => {
    if (window.confirm(draftQuestion(visit))) bill(visit);
  };

  return (
    <UiSurface density="comfortable" className="money-page max-w-[1300px] mx-auto">
      <MoneyHeader
        title="Recovery"
        icon={Banknote}
        right={
          <label>
            <span className="sr-only">Visit window</span>
            <Select className="money-window-select" value={scope.days} onChange={(e) => setScope({ days: Number(e.target.value) })}>
              <option value={30}>Visits · 30 days</option>
              <option value={60}>Visits · 60 days</option>
              <option value={90}>Visits · 90 days</option>
              <option value={365}>Visits · 365 days</option>
            </Select>
          </label>
        }
      />

      {actionNotice && <ActionNotice notice={actionNotice} onClose={() => setActionNotice(null)} />}

      <RecoverySummary summary={leaks.current ? leaks.data.summary : null} aging={aging.current ? aging.data : null} />

      <MoneyHelpNote>
        The date filter covers visits and drafts. Open invoices include all dates. Monthly autopay bills separately.
      </MoneyHelpNote>

      <VisitQueues read={leaks} busyId={busyId} freeFor={freeFor} elsewhereFor={elsewhereFor}
        onBill={bill} onReview={reviewThenBill} onFree={showFree} onElsewhere={showElsewhere} />
      <UnsentDraftsSection read={drafts} />
      <AgingSection read={aging} />
      <AtRiskSection read={atRisk} />

      <Dialog open={!!freeFor} onClose={closeFree} size="sm">
        <DialogHeader><DialogTitle>Mark visit as intentionally free</DialogTitle></DialogHeader>
        <DialogBody>
          <p className="text-ui-body text-zinc-600 mb-3">
            {freeFor?.customer} · {freeFor?.service_type} · {formatMoney(freeFor?.price)}. This records the visit as no-cost — no invoice is created.
          </p>
          <fieldset disabled={!!busyId} className="min-w-0 m-0 p-0 border-0 space-y-3">
          <Field label="Reason">
          <Select value={freeReason} onChange={(e) => setFreeReason(e.target.value)}>
            {FREE_REASONS.map((r) => <option key={r} value={r}>{r}</option>)}
          </Select>
          </Field>
          <Field label="Optional note">
            <Textarea value={freeNote} onChange={(e) => setFreeNote(e.target.value)} placeholder="Optional note" rows={2} />
          </Field>
          </fieldset>
          {freeError && <ActionFeedback error className="mt-3">{freeError}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={!!busyId} onClick={closeFree}>Cancel</Button>
          <Button variant="primary" loading={!!busyId} onClick={submitFree}>Mark free</Button>
        </DialogFooter>
      </Dialog>
      <Dialog open={!!elsewhereFor} onClose={closeElsewhere} size="sm">
        <DialogHeader><DialogTitle>Billed on another invoice</DialogTitle></DialogHeader>
        <DialogBody>
          <p className="text-ui-body text-zinc-600 mb-3">
            {elsewhereFor?.customer} · {elsewhereFor?.service_type} · {formatMoney(elsewhereFor?.price)}. Name the invoice that already bills this visit. The visit leaves this list and keeps its revenue. If that invoice is voided later, the visit comes back here. For a duplicate row or a visit that never happened, use Mark free instead.
          </p>
          <fieldset disabled={!!busyId} className="min-w-0 m-0 p-0 border-0 space-y-3">
          <Field label="Invoice number">
            <Input value={elsewhereInvoice} onChange={(e) => setElsewhereInvoice(e.target.value)} placeholder="WPC-2026-0000" autoComplete="off" />
          </Field>
          <Field label="Optional note">
            <Textarea value={elsewhereNote} onChange={(e) => setElsewhereNote(e.target.value)} placeholder="Optional note" rows={2} />
          </Field>
          </fieldset>
          {elsewhereError && <ActionFeedback error className="mt-3">{elsewhereError}</ActionFeedback>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" disabled={!!busyId} onClick={closeElsewhere}>Cancel</Button>
          <Button variant="primary" loading={!!busyId} onClick={submitElsewhere}>Save</Button>
        </DialogFooter>
      </Dialog>
    </UiSurface>
  );
}
