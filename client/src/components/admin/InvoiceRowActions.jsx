// admin-ui-standard: v1
import { Link } from "react-router-dom";
import { Button, buttonStyles } from "../ui";
import RowActionsMenu from "./RowActionsMenu";

const API_BASE = import.meta.env.VITE_API_URL || "/api";
const EDITABLE_STATUSES = new Set(["draft", "scheduled", "sent", "viewed", "overdue"]);

// Every way to take or apply money, in one list. `can` is the page's
// invoicePayerActions, which mirrors what the server accepts.
function paymentItems({ inv, can, busy, on }) {
  return [
    can.chargeSavedCard && { key: "card", label: "Charge card on file", onClick: () => on.chargeCard(inv) },
    can.tapToPay && { key: "tap", label: "Charge in person", disabled: busy.tapToPay, onClick: () => on.tapToPay(inv) },
    can.addPayment && { key: "add", label: "Add payment", onClick: () => on.addPayment(inv) },
    can.applyCredit && { key: "credit", label: "Apply credit", onClick: () => on.applyCredit(inv) },
    can.paymentPlan && !inv.active_payment_plan && { key: "plan", label: "Payment plan", onClick: () => on.paymentPlan(inv) },
  ].filter(Boolean);
}

// A technician's copy says it itself (server/services/tech-invoices.js): some bills hold lines only the office may change.
function isEditable(inv, isAdmin) {
  if (!isAdmin) return inv.can_edit;
  return (
    EDITABLE_STATUSES.has(inv.status) &&
    !inv.stripe_payment_intent_id &&
    !inv.active_payment_plan &&
    !inv.annual_prepay_term_id
  );
}

function pdfHref(inv) {
  if (!inv.token) return null;
  return inv.status === "paid"
    ? `${API_BASE}/receipt/${inv.token}/pdf`
    : `${API_BASE}/pay/${inv.token}/invoice.pdf`;
}

// What takes something back comes last, and asks first.
function takeBackItems({ inv, can, canCollect, canUndoPayment, isAdmin, busy, on }) {
  return [
    (isAdmin || can.paymentPlan) && inv.active_payment_plan && {
      key: "cancel-plan", label: "Cancel plan", disabled: busy.cancelPlan,
      onClick: () => on.cancelPlan(inv.id, inv.active_payment_plan.id),
    },
    canUndoPayment && { key: "undo", label: "Undo payment", onClick: () => on.undoPayment(inv) },
    isAdmin && inv.status === "prepaid" && { key: "reverse", label: "Reverse prepaid", disabled: busy.reverse, onClick: () => on.reversePrepaid(inv.id) },
    canCollect && { key: "void", label: "Void", disabled: busy.row, onClick: () => on.void(inv.id) },
  ];
}

// A technician's bill becomes a prepaid year only while nothing is paid on it. One that is a year already still opens.
function opensPrepay(inv, can, isAdmin) {
  if (isAdmin) return true;
  return !can.readOnly && !inv.active_payment_plan && (Boolean(inv.annual_prepay_status || inv.annual_prepay) || (EDITABLE_STATUSES.has(inv.status) && ![inv.credit_applied, inv.amount_paid].some(Number)));
}

function moreItems(props) {
  const { inv, can, isAdmin, on, pdf } = props;
  return [
    isEditable(inv, isAdmin) && { key: "edit", label: "Edit", onClick: () => on.edit(inv) },
    can.copyPayLink && { key: "link", label: "Copy link", onClick: () => on.copyLink(inv) },
    pdf && { key: "pdf", label: "Download PDF", onClick: () => window.open(pdf, "_blank", "noopener,noreferrer") },
    isAdmin && { key: "address", label: "Edit address", onClick: () => on.editAddress(inv) },
    opensPrepay(inv, can, isAdmin) && { key: "prepay", label: inv.annual_prepay_term_id || inv.annual_prepay_status ? "Annual prepay ✓" : "Annual prepay", onClick: () => on.annualPrepay(inv) },
    ...takeBackItems(props),
  ];
}

function SendButton({ inv, can, canSendReceipt, on }) {
  if (can.canSendInitial) return <Button onClick={() => on.send(inv)}>Send</Button>;
  if (can.canResend) return <Button onClick={() => on.send(inv)}>Resend</Button>;
  if (!canSendReceipt) return null;
  return (
    <Button aria-label={inv.receipt_sent_at ? "Resend receipt" : "Send receipt"} onClick={() => on.receipt(inv)}>
      Receipt
    </Button>
  );
}

// A payer's statement invoice is paid on the statement, so that is where its payment button goes.
function StatementLink({ payerId }) {
  return (
    <Link
      to={`/admin/payers?payer=${encodeURIComponent(payerId)}`}
      aria-label="Record payment on the payer statement"
      className={buttonStyles({ density: "comfortable" })}
    >
      Statement
    </Link>
  );
}

function VoidedActions(props) {
  const { inv, isAdmin, busy, on } = props;
  return (
    <>
      {isAdmin && <Button disabled={busy.row} onClick={() => on.unvoid(inv.id)}>Unvoid</Button>}
      {isAdmin && !inv.archived_at && (
        <Button variant="ghost" disabled={busy.row} onClick={() => on.archive(inv.id)}>Archive</Button>
      )}
      <RowActionsMenu items={takeBackItems(props)} text="More" title="More" />
    </>
  );
}

function OpenActions(props) {
  const { inv, can } = props;
  const pdf = pdfHref(inv);
  const payments = paymentItems(props);
  // With nothing to collect, the PDF takes the place of Payment.
  const pdfFirst = pdf && !payments.length && !can.statementLink;
  return (
    <>
      <SendButton {...props} />
      <RowActionsMenu items={payments} text="Payment" title="Payment" label="Payment" />
      {can.statementLink && <StatementLink payerId={inv.payer_id} />}
      {pdfFirst && (
        <a href={pdf} target="_blank" rel="noopener noreferrer" aria-label="Download PDF" className={buttonStyles({ density: "comfortable" })}>
          PDF
        </a>
      )}
      <RowActionsMenu items={moreItems({ ...props, pdf: pdfFirst ? null : pdf })} text="More" title="More" />
    </>
  );
}

// The open invoice's buttons: the main step, Payment, More for the rest, and Add files. A technician who handles billing has no
// archiving or prepaid reversal.
export default function InvoiceRowActions(props) {
  const { inv, isAdmin, busy, on, addFiles } = props;
  return (
    <div role="group" aria-label="Invoice actions" className="u-mobile-slider u-action-row mb-3 flex gap-2 px-4 md:flex-wrap">
      {inv.status === "void" ? <VoidedActions {...props} /> : <OpenActions {...props} />}
      {isAdmin && inv.archived_at && <Button disabled={busy.row} onClick={() => on.unarchive(inv.id)}>Unarchive</Button>}
      {addFiles && <Button variant="row" {...addFiles}>Add files</Button>}
    </div>
  );
}
