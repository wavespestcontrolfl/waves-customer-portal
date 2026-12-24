// admin-ui-standard: v1
// What the customer agreed to, beside what they are billed now
// (GET /admin/estimates/:id/accepted). Read-only: an accepted price is locked.
// The signed terms and the device they were accepted on are in the PDF.
import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import { downloadPdfBlob } from "../staffDocuments/common";
import ActionSlider from "./ActionSlider";
import {
  ActionFeedback,
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const usd = (value) => money.format(Number(value)).replace(/\.00$/, "");
const visitDate = (value) => formatETDateOnly(value, { month: "short", day: "numeric" });
const invoiceDate = (value) =>
  formatETDateOnly(value, { month: "short", day: "numeric", year: "numeric" });

const UNIT_LABEL = {
  per_application: "per application",
  monthly: "a month",
  bimonthly: "every 2 months",
  quarterly: "a quarter",
  annual: "a year",
  one_time: "one time",
};
const LANE_LABEL = {
  monthly_membership: "Monthly plan",
  per_visit: "After each visit",
  per_application: "Per application",
  annual_prepay: "Paid for the year",
  one_time: "One-time job",
};
// A visit with a price of its own reads as that price; a word is added only
// when something other than an invoice after the visit pays it.
const PAID_BY = { auto_charge: "Auto Pay", prepaid: "paid ahead", payer: "payer's bill" };
const NOT_BILLED = {
  invoiced: "Already invoiced",
  covered_membership: "In the monthly plan",
  covered_annual: "In the yearly payment",
  covered_sibling_invoice: "On the first visit's invoice",
  sibling_needs_review: "On hold: its shared invoice was voided",
  no_charge: "No charge",
};
const INVOICE_LABEL = {
  draft: "draft",
  prepaid: "paid ahead",
  processing: "payment processing",
  refunded: "refunded",
};

// Paid is the normal case, so it is the amount alone.
function invoiceText(invoice) {
  const total = usd(invoice.total);
  if (INVOICE_LABEL[invoice.status]) return `${total}, ${INVOICE_LABEL[invoice.status]}`;
  if (invoice.status === "paid" || !(invoice.due > 0)) return total;
  return invoice.due === invoice.total ? `${total} due` : `${total}, ${usd(invoice.due)} due`;
}

function visitBillText({ kind, amount }) {
  if (NOT_BILLED[kind]) return NOT_BILLED[kind];
  if (!(amount > 0)) return "Could not read this visit's bill";
  return PAID_BY[kind] ? `${usd(amount)}, ${PAID_BY[kind]}` : usd(amount);
}

function lineText(line) {
  const visits = line.visitsPerYear ? `, ${line.visitsPerYear} a year` : "";
  return `${usd(line.amount)} ${UNIT_LABEL[line.unit] || ""}${visits}`.replace(" ,", ",").trim();
}

function acceptedText({ via, at }) {
  const how = { staff: "Marked won by staff", customer: "Accepted online" }[via] || "Accepted";
  if (!at) return how;
  return `${how}, ${formatETDateTime(at, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })}`;
}

// `item` is a bill that may differ from the estimate.
function Row({ label, value, item }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <dt className="min-w-0 text-ink-secondary">{label}</dt>
        <dd className="text-right font-medium text-ink-primary u-nums">{value}</dd>
      </div>
      {item?.differs && (
        <dd className="text-right font-medium text-alert-fg u-nums">They agreed to {usd(item.agreedAmount)}</dd>
      )}
    </div>
  );
}

function Section({ title, children }) {
  return (
    <section>
      <h3 className="mb-3 text-18 font-medium text-ink-primary">{title}</h3>
      <dl className="space-y-3">{children}</dl>
    </section>
  );
}

function AgreedSection({ agreed }) {
  return (
    <Section title="They agreed to">
      {agreed.lines.map((line, index) => (
        <Row key={index} label={line.label} value={lineText(line)} />
      ))}
      {agreed.setupFee && <Row label="Setup fee" value={usd(agreed.setupFee)} />}
      {agreed.discount && <Row label={agreed.discount.label} value={`${usd(agreed.discount.amount)} off`} />}
      {agreed.monthlyAverage && <Row label="Monthly average" value={usd(agreed.monthlyAverage)} />}
      {agreed.yearly && <Row label="Yearly total" value={usd(agreed.yearly)} />}
    </Section>
  );
}

function BilledSection({ billed }) {
  const { lane, monthly, visits, invoices } = billed;
  return (
    <Section title="Billed now">
      {LANE_LABEL[lane] && <Row label="How they pay" value={LANE_LABEL[lane]} />}
      {monthly?.amount && <Row label="Monthly rate" value={usd(monthly.amount)} item={monthly} />}
      {visits.map((visit) => (
        <Row
          key={visit.id}
          label={`${visit.serviceType}, ${visitDate(visit.date)}`}
          value={visitBillText(visit)}
          item={visit}
        />
      ))}
      {invoices.map((invoice) => (
        <Row
          key={invoice.id}
          label={`Invoice ${invoice.number || ""}, ${invoiceDate(invoice.date)}`}
          value={invoiceText(invoice)}
        />
      ))}
    </Section>
  );
}

function useAcceptedEstimate(estimateId) {
  const [state, setState] = useState({ view: null, error: "" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ view: null, error: "" });
    readAccepted(estimateId, controller.signal)
      .then((view) => setState({ view, error: "" }))
      .catch((err) => {
        if (!controller.signal.aborted) setState({ view: null, error: err.message });
      });
    return () => controller.abort();
  }, [estimateId, attempt]);
  return { ...state, retry: () => setAttempt((n) => n + 1) };
}

async function readAccepted(estimateId, signal) {
  const response = await adminFetch(`/admin/estimates/${encodeURIComponent(estimateId)}/accepted`, { signal });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || "Could not load the accepted estimate.");
  return body;
}

// Saved as a file, never a new window: the phone apps cannot show one that
// fills in after a wait.
async function savePdf(estimateId) {
  const response = await adminFetch(`/admin/estimates/${encodeURIComponent(estimateId)}/proposal.pdf`);
  if (!response.ok) throw new Error(`Could not open the PDF (${response.status}). Try again.`);
  await downloadPdfBlob(await response.blob(), `Waves-Estimate-${String(estimateId).slice(0, 8)}.pdf`);
}

export default function AcceptedEstimateDialog({ estimate, onClose, onAudit, onOpenCustomer }) {
  const { view, error, retry } = useAcceptedEstimate(estimate.id);
  const [pdf, setPdf] = useState({ busy: false, error: "" });
  const openPdf = async () => {
    if (pdf.busy) return;
    setPdf({ busy: true, error: "" });
    try {
      await savePdf(estimate.id);
      setPdf({ busy: false, error: "" });
    } catch (err) {
      setPdf({ busy: false, error: err.message });
    }
  };
  return (
    <Dialog open onClose={onClose} size="md">
      <DialogHeader className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <DialogTitle>Accepted estimate</DialogTitle>
          {estimate.customerName && <p className="mt-1 text-ui-body text-ink-secondary">{estimate.customerName}</p>}
        </div>
        <Button type="button" variant="ghost" onClick={onClose} aria-label="Close accepted estimate" className="h-11 w-11 shrink-0 px-0">
          <X size={16} strokeWidth={1.75} aria-hidden />
        </Button>
      </DialogHeader>
      <DialogBody className="flex-1 space-y-6 text-ui-body md:h-[50vh] md:flex-initial">
        {!view && !error && <p role="status" className="text-ink-secondary">Loading…</p>}
        {error && <ActionFeedback error onRetry={retry}>{error}</ActionFeedback>}
        {view && (
          <>
            <AgreedSection agreed={view.agreed} />
            {view.billed && <BilledSection billed={view.billed} />}
            <p className="text-ink-secondary">{acceptedText(view.accepted)}</p>
          </>
        )}
      </DialogBody>
      <DialogFooter className="flex-col items-stretch">
        {pdf.error && <p role="alert" className="text-ui-body text-alert-fg">{pdf.error}</p>}
        <ActionSlider
          label="Accepted estimate actions"
          actions={[
            { key: "pdf", label: "PDF", loading: pdf.busy, onClick: openPdf },
            { key: "audit", label: "Audit", onClick: onAudit },
            estimate.customerId && { key: "customer", label: "Customer", onClick: onOpenCustomer },
          ]}
        />
      </DialogFooter>
    </Dialog>
  );
}
