// admin-ui-standard: v1
// The bottom of an official termite form once it is signed and saved: bill, send and finish.
import { ActionFeedback, Button, SheetFooter } from '../ui';

// A certificate carries its applicator's typed attestation; a WDO report needs the drawn signature.
const isCertificate = (signStep) => signStep.requiresSignature === false;
const nounOf = (signStep) => (isCertificate(signStep) ? 'certificate' : 'report');
const isReady = (signStep) => isCertificate(signStep) || signStep.signature?.signed === true;
// Something was already charged, delivered, or stopped on this sign step.
const isSettled = ({ heldSendStopped, invoiceDelivery, reportOnlyDelivery, cardCompletion }) => Boolean(
  heldSendStopped || invoiceDelivery || reportOnlyDelivery || cardCompletion?.charged,
);

// The hold is offered only when the server offers it (report_payment_hold_available), the report is
// signed, and nothing is settled yet.
export function heldInvoiceOffered(signStep) {
  return signStep.projectDetail?.report_payment_hold_available === true
    && signStep.signature?.signed === true
    && !isSettled(signStep)
    && !signStep.cardCompletion?.blocked;
}

function holdUnavailableReason(signStep) {
  const { projectDetail, signature } = signStep;
  const hidden = projectDetail?.report_payment_hold_available !== false || signature?.signed !== true || isSettled(signStep);
  return hidden ? null : projectDetail.report_payment_hold_unavailable_reason;
}

// Each action: its key, its label, and the label while it runs.
function reportAction(signStep) {
  const noun = nounOf(signStep);
  if (signStep.reportOnlyDelivery) return ['report', 'Finish service', 'Finishing service…'];
  return isReady(signStep) ? ['report', `Send ${noun} & finish service`, `Sending ${noun}…`] : null;
}

function cardAction(signStep, savedCardLabel) {
  const card = signStep.cardCompletion;
  if (signStep.invoiceDelivery) return null;
  if (card?.blocked) return ['card', 'Payment needs verification — do not retry'];
  if (card?.reportSent) return ['card', 'Finish service', 'Finishing service…'];
  if (card) return ['card', 'Deliver & finish', 'Delivering report…'];
  return savedCardLabel && isReady(signStep) ? ['card', `Charge ${savedCardLabel} & finish service`, 'Charging card…'] : null;
}

function invoiceAction(signStep) {
  const card = signStep.cardCompletion;
  if (card?.charged || card?.blocked) return null;
  if (signStep.invoiceDelivery) return ['invoice', 'Finish service', 'Finishing service…'];
  return isReady(signStep) ? ['invoice', `Send invoice & ${nounOf(signStep)}`, 'Sending invoice…'] : null;
}

// A technician sends the document alone: billing and closing the visit stay with the office.
function technicianActions(signStep) {
  const canSend = isReady(signStep) && !signStep.reportOnlyDelivery && !signStep.heldSendStopped;
  return canSend ? [['report', `Send ${nounOf(signStep)}`, `Sending ${nounOf(signStep)}…`]] : [];
}

// What this person can do now. The office, in order: a card on file is charged first, without one the hold comes first.
export function signStepActions(signStep, { officeCompletes = true, reportOnly, savedCardLabel }) {
  if (!officeCompletes) return technicianActions(signStep);
  if (signStep.heldSendStopped) return [];
  if (reportOnly) return [reportAction(signStep)].filter(Boolean);
  const card = cardAction(signStep, savedCardLabel);
  const invoice = invoiceAction(signStep);
  const hold = heldInvoiceOffered(signStep) && ['hold', 'Invoice now, report after payment', 'Sending invoice…'];
  return (savedCardLabel ? [card, invoice, hold] : [card, hold, invoice]).filter(Boolean);
}

// What already happened and what is left: the first line that applies. Nothing when the buttons say it.
function signStepSummary(signStep, { reportOnly, officeCompletes }) {
  const noun = nounOf(signStep);
  const { heldSendStopped, invoiceDelivery, cardCompletion: card } = signStep;
  const lines = [
    [heldSendStopped && card?.charged, `Card payment received. Check on the Forms page whether the customer got the ${noun} before it is sent again.`],
    [heldSendStopped, `Check on the Forms page whether the customer got the ${noun} before it is sent again.`],
    [invoiceDelivery, invoiceSentLine(invoiceDelivery, noun)],
    [!officeCompletes && signStep.reportOnlyDelivery, `The customer’s ${noun} was delivered. The office bills and finishes the visit.`],
    [signStep.reportOnlyDelivery, `The customer’s ${noun} was delivered; finish the service without sending anything again.`],
    [card?.reportSent, `Card payment received and the customer’s ${noun} delivered. Finish the service without charging or sending again.`],
    [card?.charged, `Card payment received. Deliver the customer’s ${noun} and finish—this retry will not charge the card again.`],
    [reportOnly, `This visit is already paid or has no invoice balance. Send the ${noun} and finish the service.`],
    [!officeCompletes && isReady(signStep), isCertificate(signStep)
      ? 'Saved. Send the certificate now; the office bills and finishes the visit.'
      : 'Signed. Send the report now; the office bills and finishes the visit.'],
  ];
  return lines.find(([applies]) => applies)?.[1];
}

function invoiceSentLine(delivery, noun) {
  const number = delivery?.invoice?.invoice_number || '';
  return delivery?.report_held === true
    ? `Invoice ${number} was sent. The report is held until the invoice is paid. Finish the service without sending anything again.`
    : `Invoice ${number} and the customer’s ${noun} were delivered; finish the service without sending anything again.`;
}

// Nothing went out yet, so the form can still change.
export const canEditSignStep = (signStep) => !isSettled(signStep) && !signStep.cardCompletion;

// Under the locked form: what happened, what is left, and the ways to send. `running` names the action under way.
export default function ProjectSignStep({ signStep, officeCompletes, reportOnly, savedCardLabel, error, running, actions, onEdit, onLeave }) {
  const busy = Boolean(running);
  const summary = signStepSummary(signStep, { reportOnly, officeCompletes });
  const offered = signStepActions(signStep, { officeCompletes, reportOnly, savedCardLabel });
  const sentByTechnician = !officeCompletes && signStep.reportOnlyDelivery;
  const holdReason = officeCompletes && !reportOnly && holdUnavailableReason(signStep);
  return (
    <SheetFooter className="!grid grid-cols-1">
      {error && <ActionFeedback error>{error}</ActionFeedback>}
      {summary && <p className="m-0">{summary}</p>}
      {offered.map(([key, label, runningLabel]) => (
        <Button key={key} onClick={actions[key]} disabled={busy || !runningLabel}>{running === key ? runningLabel : label}</Button>
      ))}
      {holdReason && <p className="m-0 text-ink-secondary">{holdReason}</p>}
      <div className="grid grid-cols-2 gap-2 [&>:only-child]:col-span-2">
        {canEditSignStep(signStep) && <Button variant="ghost" onClick={onEdit} disabled={busy}>Edit</Button>}
        <Button variant="ghost" onClick={onLeave} disabled={busy}>{sentByTechnician ? 'Done' : 'Save for later'}</Button>
      </div>
    </SheetFooter>
  );
}
