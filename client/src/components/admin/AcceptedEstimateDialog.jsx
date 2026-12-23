// admin-ui-standard: v1
// What the customer agreed to, beside what they are billed now
// (GET /admin/estimates/:id/accepted). Read-only: an accepted price is locked.
import React, { useEffect, useState } from "react";
import { X } from "lucide-react";
import { adminFetch } from "../../lib/adminFetch";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import { downloadPdfBlob } from "../staffDocuments/common";
import {
  ActionFeedback,
  Button,
  Card,
  CardBody,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../ui";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const usd = (value) => money.format(Number(value)).replace(/\.00$/, "");
const shortDate = (value) =>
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
  per_visit: "Invoiced after each visit",
  per_application: "Billed for each application",
  annual_prepay: "Paid for the year",
  one_time: "One-time job",
};
const BILL_LABEL = {
  invoice: "invoiced after the visit",
  auto_charge: "charged to Auto Pay",
  prepaid: "already paid",
  payer: "billed to the payer",
  covered_membership: "Covered by the monthly plan",
  covered_annual: "Covered by the yearly payment",
  covered_sibling_invoice: "On the first visit's invoice",
  sibling_needs_review: "On hold: its shared invoice was voided",
  no_charge: "No charge",
  unknown: "Could not read this visit's bill",
};
const INVOICE_LABEL = {
  draft: "draft",
  prepaid: "prepaid",
  processing: "payment processing",
  refunded: "refunded",
};

function invoiceText(invoice) {
  const total = usd(invoice.total);
  if (INVOICE_LABEL[invoice.status]) return `${total}, ${INVOICE_LABEL[invoice.status]}`;
  if (invoice.status === "paid" || !(invoice.due > 0)) return `${total}, paid`;
  return invoice.due === invoice.total ? `${total} due` : `${total}, ${usd(invoice.due)} due`;
}

function visitBillText(visit) {
  const label = BILL_LABEL[visit.kind] || BILL_LABEL.unknown;
  return visit.amount > 0 && /^[a-z]/.test(label) ? `${usd(visit.amount)}, ${label}` : label;
}

function lineText(line) {
  const visits = line.visitsPerYear ? `, ${line.visitsPerYear} a year` : "";
  return `${usd(line.amount)} ${UNIT_LABEL[line.unit] || String(line.unit || "").replace(/_/g, " ")}${visits}`;
}

function acceptedText({ via, at }) {
  const when = at
    ? formatETDateTime(at, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" })
    : "date not recorded";
  if (via === "staff") return `Marked won by staff, ${when}`;
  return via === "customer" ? `Accepted online by the customer, ${when}` : `Accepted, ${when}`;
}

function Row({ label, value, alert, note }) {
  return (
    <div>
      <div className="flex items-baseline justify-between gap-4">
        <dt className="min-w-0 text-ink-secondary">{label}</dt>
        <dd className="text-right font-medium text-ink-primary u-nums">{value}</dd>
      </div>
      {note && <p className={alert ? "text-alert-fg" : "text-ink-secondary"}>{note}</p>}
    </div>
  );
}

function Section({ title, children }) {
  return (
    <Card>
      <CardBody>
        <h3 className="mb-3 text-16 font-semibold text-ink-primary">{title}</h3>
        <dl className="space-y-3">{children}</dl>
      </CardBody>
    </Card>
  );
}

function AgreedSection({ agreed }) {
  return (
    <Section title="They agreed to">
      {agreed.lines.map((line, index) => (
        <Row key={index} label={line.label} value={lineText(line)} />
      ))}
      {agreed.lines.length === 0 && (
        <p className="text-ink-secondary">This quote has no saved price for each service. The PDF has what was sent.</p>
      )}
      {agreed.setupFee && <Row label="Setup fee" value={usd(agreed.setupFee)} />}
      {agreed.discount && <Row label={agreed.discount.label} value={`${usd(agreed.discount.amount)} off`} />}
      {agreed.monthlyAverage && <Row label="Monthly average" value={usd(agreed.monthlyAverage)} />}
      {agreed.yearly && <Row label="Yearly total" value={usd(agreed.yearly)} />}
    </Section>
  );
}

const differenceNote = (item) =>
  item?.differs ? `Different from the quote: they agreed to ${usd(item.agreedAmount)}` : null;

function BilledSection({ billed }) {
  if (!billed)
    return (
      <Section title="Billed now">
        <p className="text-ink-secondary">No customer is linked to this quote, so there is no bill to compare.</p>
      </Section>
    );
  const { lane, monthly, visits, invoices } = billed;
  return (
    <Section title="Billed now">
      <Row label="How they pay" value={LANE_LABEL[lane] || "Not set"} />
      {monthly?.amount && (
        <Row label="Monthly rate" value={usd(monthly.amount)} alert note={differenceNote(monthly)} />
      )}
      {visits.map((visit) => (
        <Row
          key={visit.id}
          label={`${visit.serviceType}, ${shortDate(visit.date)}`}
          value={visitBillText(visit)}
          alert
          note={differenceNote(visit)}
        />
      ))}
      {visits.length === 0 && <p className="text-ink-secondary">No upcoming visit is booked from this quote.</p>}
      {invoices.map((invoice) => (
        <Row
          key={invoice.id}
          label={`Invoice ${invoice.number || ""}, ${shortDate(invoice.date)}`}
          value={invoiceText(invoice)}
        />
      ))}
    </Section>
  );
}

function AcceptedSection({ accepted }) {
  const { record } = accepted;
  return (
    <Section title="How it was accepted">
      <p className="text-ink-primary">{acceptedText(accepted)}</p>
      {!record && <p className="text-ink-secondary">No signed terms are on file for this one.</p>}
      {record && (
        <>
          <Row label="Terms version" value={record.termsVersion || "Not recorded"} />
          <Row label="Device" value={record.device || "Not recorded"} />
          <Row label="Network" value={record.ipMasked || "Not recorded"} />
          <Row label="Record" value={record.recordId} />
          <div>
            <dt className="text-ink-secondary">Terms they accepted</dt>
            <dd className="mt-1 whitespace-pre-wrap text-ink-primary">{record.termsText || "Not recorded"}</dd>
          </div>
        </>
      )}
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
          <p className="mt-1 text-ui-body text-ink-secondary">{estimate.customerName || "Unknown"}</p>
        </div>
        <Button type="button" variant="ghost" onClick={onClose} aria-label="Close accepted estimate" className="h-11 w-11 shrink-0 px-0">
          <X size={16} strokeWidth={1.75} aria-hidden />
        </Button>
      </DialogHeader>
      <DialogBody className="min-h-[50vh] flex-1 space-y-3 text-ui-body">
        {!view && !error && <p role="status" className="text-ink-secondary">Loading…</p>}
        {error && <ActionFeedback error onRetry={retry}>{error}</ActionFeedback>}
        {view && (
          <>
            <AgreedSection agreed={view.agreed} />
            <BilledSection billed={view.billed} />
            <AcceptedSection accepted={view.accepted} />
          </>
        )}
      </DialogBody>
      <DialogFooter className="flex-col items-stretch">
        {pdf.error && <p role="alert" className="text-ui-body text-alert-fg">{pdf.error}</p>}
        <div className="flex gap-2 [&>*]:flex-1">
          <Button type="button" variant="primary" loading={pdf.busy} onClick={openPdf}>PDF</Button>
          <Button type="button" variant="primary" onClick={onAudit}>Audit</Button>
          {estimate.customerId && (
            <Button type="button" variant="primary" onClick={onOpenCustomer}>Customer</Button>
          )}
        </div>
      </DialogFooter>
    </Dialog>
  );
}
