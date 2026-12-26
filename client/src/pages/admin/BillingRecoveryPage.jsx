// admin-ui-standard: v1
/**
 * <BillingRecoveryPage> — /admin/billing-recovery.
 *
 * One tab per job (`?tab=drafts|unpaid|at-risk`; the plain link opens Visits):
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
import { Banknote, ChevronRight } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { MoneyHeader, MoneySectionCard, MoneySectionNav } from "../../components/admin/MoneyLayout";
import { etDateString } from "../../lib/timezone";
import {
  ActionFeedback, Badge, Button, SearchInput, UiSurface, buttonStyles, cn, useConfirmDialog,
} from "../../components/ui";
import AgingBars from "../../components/admin/AgingBars";
import { AGING_LABELS } from "../../lib/aging-buckets";
import { adminFetch } from "../../utils/admin-fetch";
import { draftQuestion, reviewTags } from "./billing-recovery/reviewReasons";
import { BilledElsewhereDialog, MarkFreeDialog } from "./billing-recovery/VisitDialogs";
import { useRecoveryRead } from "./billing-recovery/useRecoveryRead";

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

// Calendar days in Eastern Time, like the server's days late: a visit from
// yesterday afternoon reads "1d ago" all of today.
export function daysSince(dateStr) {
  if (!dateStr) return null;
  const then = new Date(dateStr);
  if (Number.isNaN(then.getTime())) return null;
  const days = (Date.parse(etDateString()) - Date.parse(etDateString(then))) / 86400000;
  return Math.max(0, Math.round(days));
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
function ActionLink({ busy, to, children }) {
  if (busy) return <Button variant="primary" disabled>{children}</Button>;
  return <Link to={to} className={buttonStyles({ variant: "primary", density: "comfortable" })}>{children}</Link>;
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

const canBillOrFree = (visit) => nextStep(visit) === "draft" && !visit.prepay_invoice_number;

// What staff must know before they act. A note gives an instruction only when the row
// offers that step.
const visitNotes = (visit) => [
  isStatusOnly(visit) && { text: "Completed by status only — no service record yet", alert: true },
  visit.voided_invoice_number && { text: `Invoice ${visit.voided_invoice_number} was voided — check for a replacement invoice before billing` },
  visit.billed_elsewhere_invoice_number && {
    text: `Marked as billed on ${visit.billed_elsewhere_invoice_number}, which is now ${visit.billed_elsewhere_invoice_status || "no longer live"}${canBillOrFree(visit) ? " — bill this visit or mark it free" : ""}`,
    alert: true,
  },
  visit.prepay_invoice_number && { text: `Prepay bill ${visit.prepay_invoice_number} covers this visit — ${isStatusOnly(visit) ? "" : "mark it billed elsewhere on that bill, "}do not bill it again` },
  // Neither a hand-made invoice nor a backdated closeout takes the payment off by itself.
  isPartPaid(visit) && { text: `${formatMoney(visit.prepaid)} of this visit is already paid — check that its invoice takes it off`, alert: true },
].filter(Boolean);

function ReviewTags({ visit }) {
  const tags = reviewTags(visit);
  return tags.length > 0 && (
    <div className="flex flex-wrap gap-1 mt-1">{tags.map((tag) => <Badge key={tag} tone="neutral">{tag}</Badge>)}</div>
  );
}

// The right next step comes first. The other choices stay in view beside it, never
// in a slider: a choice staff cannot see here ends as a wrong bill.
function VisitActions({ visit, busy, billing, onBill, onCheckAgain, onFree, onElsewhere }) {
  const button = (label, open, props) => (
    <Button variant="primary" disabled={busy} onClick={(event) => openVisitDialog(event, open, visit)} {...props}>{label}</Button>
  );
  const customer = encodeURIComponent(visit.customer_id);
  const draft = (props) => button("Create draft", onBill, { loading: billing, disabled: busy || !visit.billable, ...props });
  // A status-only visit finishes its closeout first: the server refuses a covering invoice on it.
  const elsewhere = !isStatusOnly(visit) && button("Billed elsewhere", onElsewhere);
  const free = !isPartPaid(visit) && button("Mark free", onFree, { variant: "ghost" });
  const step = nextStep(visit);
  if (step === "check") return <>{button("Check again", onCheckAgain)}{elsewhere}{free}</>;
  if (step === "complete") return <><ActionLink busy={busy} to={completionDeepLink(visit)}>Open completion</ActionLink>{free}</>;
  if (step === "customer") return <><ActionLink busy={busy} to={`/admin/customers?customerId=${customer}`}>Open customer</ActionLink>{elsewhere}{free}</>;
  if (step === "by-hand") return <><ActionLink busy={busy} to={`/admin/invoices?customerId=${customer}`}>Open invoices</ActionLink>{elsewhere}</>;
  if (step === "elsewhere") return elsewhere;
  if (visit.prepay_invoice_number) return <>{elsewhere}{draft({ variant: "ghost" })}{free}</>;
  return <>{draft()}{elsewhere}{free}</>;
}

function VisitRow({ visit, busy, billing, onBill, onCheckAgain, onFree, onElsewhere }) {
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
        {visitNotes(visit).map((note) => (
          <div key={note.text} className={cn("text-ui-caption mt-1", note.alert ? "text-alert-fg" : "text-ink-secondary")}>{note.text}</div>
        ))}
        <ReviewTags visit={visit} />
      </td>
      <td className="money-visit-price">{visit.price == null ? "—" : formatMoney(visit.price)}</td>
      <td className="money-visit-actions">
        <VisitActions visit={visit} busy={busy} billing={billing} onBill={onBill} onCheckAgain={onCheckAgain} onFree={onFree} onElsewhere={onElsewhere} />
      </td>
    </tr>
  );
}

// `stale`: the rows may already be handled. Billing waits for a finished, good read.
function VisitTable({ label, visits, stale, busyId, onBill, onCheckAgain, onFree, onElsewhere }) {
  return (
    <table className="money-visit-table" aria-label={label}>
      <thead className="sr-only"><tr><th>Customer &amp; visit</th><th>Price</th><th>Action</th></tr></thead>
      <tbody>{visits.map((visit) => (
        <VisitRow key={visit.scheduled_service_id} visit={visit} busy={!!busyId || stale}
          billing={busyId === visit.scheduled_service_id}
          onBill={onBill} onCheckAgain={onCheckAgain} onFree={onFree} onElsewhere={onElsewhere} />
      ))}</tbody>
    </table>
  );
}

const countLabel = (count, noun) => `${count} ${noun}${count === 1 ? "" : "s"}`;
const sumOf = (rows, key) => rows.reduce((sum, row) => sum + Number(row[key] || 0), 0);
const personName = (first, last) => `${first || ""} ${last || ""}`.trim();

// One search for the whole page: every word typed must be among the words, dates
// and amounts the row shows.
const found = (query, rows, textOf) => {
  const words = query.toLowerCase().split(/\s+/);
  return (rows || []).filter((row) => {
    const text = textOf(row).filter(Boolean).join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
};
const visitText = (visit) => [
  visit.customer, visit.service_type, formatETDate(visit.completed_at), formatMoney(visit.price),
  ...reviewTags(visit), ...visitNotes(visit).map((note) => note.text),
];
const MARKED_FREE_NOTE = "Visit marked free — resolve the conflict before sending";
const draftText = (draft) => [
  personName(draft.first_name, draft.last_name), draft.service_type, draft.invoice_number, draftDay(draft), formatMoney(draft.total),
  draft.visit_marked_free && MARKED_FREE_NOTE,
];
// A late bill also answers to "overdue": its tag says how many days instead.
const balanceText = (balance) => [
  balance.customer, balance.invoice_number, ...balanceTags(balance), balance.days_past_due > 0 && "overdue", formatDateOnly(balance.due_date), formatMoney(balance.amount),
];
const accountText = (account) => [
  personName(account.firstName, account.lastName), formatMoney(account.monthlyRate), ...account.causes.map((cause) => AT_RISK_CAUSE_LABELS[cause] || cause),
];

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

const RECENT_DAYS = 90;
const OLDER_DAYS = 365;

// Visits and drafts open on the recent window; older ones are one tap away.
function WindowButton({ what, days, onDays }) {
  const recent = days === RECENT_DAYS;
  return (
    <Button variant="ghost" className="w-full md:w-auto" onClick={() => onDays(recent ? OLDER_DAYS : RECENT_DAYS)}>
      {recent ? `Show older ${what}` : `Show the last ${RECENT_DAYS} days only`}
    </Button>
  );
}

const visitsMeta = (visits) => visits.length > 0 && [
  countLabel(visits.length, "visit"),
  countLabel(new Set(visits.map((visit) => visit.customer_id)).size, "customer"),
  formatMoney(sumOf(visits, "price")),
].join(" · ");

function VisitsTab({ read, visits, review, query, days, onDays, onBill, onReview, ...rowProps }) {
  return (
    <>
      <MoneySectionCard title="Uninvoiced visits" right={read.current && visitsMeta(visits)}>
        <SectionRead read={read} name="Visits">
          {visits.length
            ? <VisitTable label="Uninvoiced visits" visits={visits} stale={!read.current} onBill={onBill} {...rowProps} />
            : <EmptyRow read={read}>{`${query ? "No match" : "No uninvoiced visits"} in the last ${days} days.`}</EmptyRow>}
        </SectionRead>
      </MoneySectionCard>
      {review.length > 0 && (
        <MoneySectionCard title="Needs review" right={read.current && visitsMeta(review)}>
          <VisitTable label="Needs review visits" visits={review} stale={!read.current} onBill={onReview} onCheckAgain={read.load} {...rowProps} />
        </MoneySectionCard>
      )}
      <WindowButton what="visits" days={days} onDays={onDays} />
    </>
  );
}

// A row that opens its record: the whole row is the target.
function RowLink({ to, title, lines, tags = [], amount }) {
  return (
    <Link to={to} className="money-row money-row-link u-focus-ring">
      <div className="money-row-main">
        <div className="money-row-label">{title}</div>
        {lines}
        {tags.length > 0 && <div className="flex flex-wrap gap-1 mt-1">{tags}</div>}
      </div>
      <strong className="money-row-value">{amount}</strong>
      <ChevronRight size={18} aria-hidden="true" />
    </Link>
  );
}

const draftDay = (draft) => (draft.scheduled_date ? formatDateOnly(draft.scheduled_date) : formatETDate(draft.completed_at));

function DraftsTab({ read, drafts, query, days, onDays }) {
  return (
    <>
      <MoneySectionCard title="Unsent drafts" right={read.current && `${countLabel(drafts.length, "draft")} · ${formatMoney(sumOf(drafts, "total"))}`}>
        <SectionRead read={read} name="Unsent drafts">
          {drafts.map((draft) => (
            <RowLink
              key={draft.invoice_id}
              to={`/admin/invoices?invoice=${encodeURIComponent(draft.invoice_id)}`}
              title={personName(draft.first_name, draft.last_name) || "—"}
              lines={(
                <>
                  <div className="money-subline u-nums">{draft.invoice_number} · {draftDay(draft)} · {draft.service_type || "—"}</div>
                  {draft.visit_marked_free && <div className="text-ui-caption text-alert-fg mt-1">{MARKED_FREE_NOTE}</div>}
                </>
              )}
              amount={formatMoney(draft.total)}
            />
          ))}
          {!drafts.length && <EmptyRow read={read}>{query ? `No match in the last ${days} days.` : "No unsent drafts older than 24 hours."}</EmptyRow>}
        </SectionRead>
      </MoneySectionCard>
      <WindowButton what="drafts" days={days} onDays={onDays} />
    </>
  );
}

// Stored invoice status in words. It stays "sent" or "viewed" after the due date
// passes, so a late bill also says how late it is, by the server's count.
const BALANCE_STATUS_LABELS = { sent: "Sent", viewed: "Viewed", overdue: "Overdue" };
function balanceTags(balance) {
  const late = balance.days_past_due > 0;
  return [
    late && `${countLabel(balance.days_past_due, "day")} late`,
    !(late && balance.status === "overdue") && (BALANCE_STATUS_LABELS[balance.status] || balance.status),
  ].filter(Boolean);
}

const totalText = (amount) => (amount == null ? "—" : formatMoney(amount));

function UnpaidTab({ read, balances, query }) {
  const totals = read.current ? { ...read.data.aging, overdue: read.data.total_overdue } : {};
  return (
    <MoneySectionCard title="Unpaid invoices" right={read.current && `${countLabel(balances.length, "invoice")} · ${formatMoney(sumOf(balances, "amount"))}`}>
      <SectionRead read={read} name="Unpaid invoices">
        {/* Totals of every unpaid invoice, so a search (which narrows the rows) hides them. */}
        {!query && (
          <>
            <div className="money-card-section-pad">
              <AgingBars amounts={totals} texts={Object.fromEntries(AGING_LABELS.map(([key]) => [key, totalText(totals[key])]))} />
            </div>
            <div className="money-row">
              <span className="money-subline">Overdue total</span>
              <strong className={cn("money-row-value", totals.overdue > 0 && "text-alert-fg")}>{totalText(totals.overdue)}</strong>
            </div>
          </>
        )}
        {balances.map((balance) => (
          <RowLink
            key={balance.invoice_id}
            to={`/admin/invoices?invoice=${encodeURIComponent(balance.invoice_id)}`}
            title={balance.customer}
            lines={<div className="money-subline u-nums">{balance.invoice_number} · Due {formatDateOnly(balance.due_date)}</div>}
            tags={balanceTags(balance).map((tag) => <Badge key={tag} tone={/late$|^Overdue$/.test(tag) ? "alert" : "neutral"}>{tag}</Badge>)}
            amount={balance.amount == null ? "—" : formatMoney(balance.amount)}
          />
        ))}
        {!balances.length && <EmptyRow read={read}>{query ? "No match." : "No outstanding balances."}</EmptyRow>}
      </SectionRead>
    </MoneySectionCard>
  );
}

function AtRiskTab({ read, accounts, query }) {
  return (
    <MoneySectionCard title="Revenue at risk" right={read.current && `${countLabel(accounts.length, "account")} · ${formatMoney(sumOf(accounts, "monthlyRate"))}/mo`}>
      <SectionRead read={read} name="Accounts at risk">
        {accounts.map((account) => (
          <RowLink
            key={account.id}
            to={`/admin/customers?customerId=${account.id}`}
            title={personName(account.firstName, account.lastName) || "Unnamed account"}
            tags={account.causes.map((cause) => <Badge key={cause} tone="neutral">{AT_RISK_CAUSE_LABELS[cause] || cause}</Badge>)}
            amount={account.monthlyRate == null ? "—" : `${formatMoney(account.monthlyRate)}/mo`}
          />
        ))}
        {!accounts.length && <EmptyRow read={read}>{query ? "No match." : "No accounts at risk."}</EmptyRow>}
      </SectionRead>
    </MoneySectionCard>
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
          <Link
            to={`/admin/invoices?invoice=${encodeURIComponent(notice.invoiceId)}`}
            className={cn(buttonStyles({ variant: "primary", density: "comfortable" }), "w-full")}
          >
            Open draft
          </Link>
        )}
      </div>
    </div>
  );
}

const TABS = { visits: "Visits", drafts: "Drafts", unpaid: "Unpaid", "at-risk": "Risk" };

// One search narrows every list at once, so a tab's count shows where the match is.
const searchLists = (query, { leaks, drafts, aging, atRisk }) => ({
  visits: found(query, leaks.data?.leaks, visitText),
  review: found(query, leaks.data?.needs_review, visitText),
  drafts: found(query, drafts.data?.drafts, draftText),
  balances: found(query, aging.data?.top_balances, balanceText),
  accounts: found(query, atRisk.data?.accounts, accountText),
});

// A tab has no count until its read has finished well.
function tabSections({ leaks, drafts, aging, atRisk }, lists) {
  const counts = {
    visits: leaks.current && lists.visits.length + lists.review.length,
    drafts: drafts.current && lists.drafts.length,
    unpaid: aging.current && lists.balances.length,
    "at-risk": atRisk.current && lists.accounts.length,
  };
  return Object.entries(TABS).map(([key, label]) => ({ key, label: counts[key] === false ? label : `${label} ${counts[key]}` }));
}

export default function BillingRecoveryPage() {
  const [params, setParams] = useSearchParams();
  const tab = Object.hasOwn(TABS, params.get("tab")) ? params.get("tab") : "visits";
  const [search, setSearch] = useState("");
  const query = search.trim();
  const [scope, setScope] = useState({ days: RECENT_DAYS });
  const leaks = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/leaks?days=${scope.days}`), scope);
  const drafts = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/unsent-drafts?days=${scope.days}`), scope);
  const aging = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/aging`));
  const atRisk = useRecoveryRead(() => adminFetch(`/admin/billing-recovery/at-risk-mrr`));
  const [busyId, setBusyId] = useState(null);
  const busyRef = useRef(false);
  const [actionNotice, setActionNotice] = useState(null); // { text, invoiceId?, error? }
  const [confirm, confirmDialog] = useConfirmDialog();
  const [freeFor, setFreeFor] = useState(null); // visit in the "mark free" popup
  const [elsewhereFor, setElsewhereFor] = useState(null); // visit in the "billed elsewhere" popup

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

  // A popup awaits its save: a refused one throws, and the popup shows why.
  const submitFree = useCallback(async (reason) => {
    await adminFetch(`/admin/billing-recovery/${freeFor.scheduled_service_id}/dismiss`, {
      method: "POST", body: JSON.stringify({ reason }),
    });
    setFreeFor(null);
    setActionNotice({ text: "Visit marked intentionally free. No invoice was created." });
    await refreshAll();
  }, [freeFor, refreshAll]);

  const submitElsewhere = useCallback(async (invoiceNumber, elsewhereNote) => {
    await adminFetch(`/admin/billing-recovery/${elsewhereFor.scheduled_service_id}/billed-elsewhere`, {
      method: "POST", body: JSON.stringify({ invoiceNumber, note: elsewhereNote.trim() || null }),
    });
    setElsewhereFor(null);
    setActionNotice({ text: "Covering invoice recorded. The visit was removed from recovery." });
    await refreshAll();
  }, [elsewhereFor, refreshAll]);

  const showFree = (visit) => { setActionNotice(null); setFreeFor(visit); };
  const showElsewhere = (visit) => { setActionNotice(null); setElsewhereFor(visit); };
  const reviewThenBill = async (visit) => {
    if (await confirm(draftQuestion(visit), { title: "Create a draft invoice?", confirmLabel: "Create draft" })) await bill(visit);
  };

  const showDays = (days) => { setActionNotice((notice) => (notice?.error ? null : notice)); setScope({ days }); };
  const reads = { leaks, drafts, aging, atRisk };
  const lists = searchLists(query, reads);

  return (
    <UiSurface density="comfortable" className="money-page max-w-[1300px] mx-auto pb-20 md:pb-0">
      <MoneyHeader title="Recovery" icon={Banknote} />
      <MoneySectionNav label="Recovery section" activeKey={tab}
        sections={tabSections(reads, lists)}
        onChange={(key) => setParams(key === "visits" ? {} : { tab: key }, { replace: true })} />
      <SearchInput className="money-search" value={search} onChange={(event) => setSearch(event.target.value)} />

      {actionNotice && <ActionNotice notice={actionNotice} onClose={() => setActionNotice(null)} />}

      {tab === "visits" && (
        <VisitsTab read={leaks} visits={lists.visits} review={lists.review} query={query} days={scope.days} onDays={showDays}
          busyId={busyId} onBill={bill} onReview={reviewThenBill} onFree={showFree} onElsewhere={showElsewhere} />
      )}
      {tab === "drafts" && <DraftsTab read={drafts} drafts={lists.drafts} query={query} days={scope.days} onDays={showDays} />}
      {tab === "unpaid" && <UnpaidTab read={aging} balances={lists.balances} query={query} />}
      {tab === "at-risk" && <AtRiskTab read={atRisk} accounts={lists.accounts} query={query} />}

      {confirmDialog}
      {freeFor && <MarkFreeDialog visit={freeFor} onSave={submitFree} onClose={() => setFreeFor(null)} />}
      {elsewhereFor && <BilledElsewhereDialog visit={elsewhereFor} onSave={submitElsewhere} onClose={() => setElsewhereFor(null)} />}
    </UiSurface>
  );
}
