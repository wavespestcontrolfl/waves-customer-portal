// admin-ui-standard: v1
// The last step of completing an official termite document: sign it, then bill, send and finish.
import { ActionFeedback, Button, SheetBody, SheetFooter, UiSurface } from '../ui';
import { wdoSectionTwoIssueClient } from '../../lib/wdoReportFields';
import WdoSignaturePad from './WdoSignaturePad';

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
      ? 'Applicator attestation saved. Send the certificate now; the office bills and finishes the visit.'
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

// What stops the licensee from signing yet.
function SigningWarnings({ signStep, findings }) {
  if (signStep.signature?.signed) return null;
  const issue = wdoSectionTwoIssueClient(findings);
  const { licenseExpired, licenseExpiry } = signStep.applicator || {};
  return (
    <>
      {issue && (
        <p className="m-0 text-alert-fg">{issue} Tap <strong>Edit findings</strong> below to finish Section 2 before signing.</p>
      )}
      {licenseExpired && licenseExpiry && (
        <p className="m-0 text-alert-fg">
          Inspector’s FDACS license expired on {licenseExpiry} — renew and update the license expiration date in Staff settings before signing.
        </p>
      )}
    </>
  );
}

// The licensee's part: what still stops the signature, a look at the filled form, and the box to sign in.
function LicenseeSigning({ signStep, findings, busy, previewBusy, onPreview, onEditFindings, onSigned, onSignBusy }) {
  const { name, idCardNo } = signStep.applicator || {};
  return (
    <>
      <SigningWarnings signStep={signStep} findings={findings} />
      <div className="grid grid-cols-2 gap-2">
        <Button className="!px-2" onClick={onPreview} disabled={previewBusy || busy}>{previewBusy ? 'Opening PDF…' : 'Preview filled PDF'}</Button>
        <Button className="!px-2" onClick={onEditFindings} disabled={busy}>Edit findings</Button>
      </div>
      <WdoSignaturePad
        projectId={signStep.project.id}
        signature={signStep.signature}
        defaultSignerName={name || ''}
        defaultSignerIdCard={idCardNo || ''}
        onChanged={onSigned}
        onBusyChange={onSignBusy}
      />
    </>
  );
}

// `running` names the action under way. Every way out waits for it, and for the pad's own save.
export default function ProjectSignStep({
  signStep, findings, officeCompletes, reportOnly, savedCardLabel, error, signBusy, running, previewBusy,
  actions, onPreview, onEditFindings, onSigned, onSignBusy, onLeave,
}) {
  const busy = signBusy || Boolean(running);
  const ready = isReady(signStep);
  const summary = signStepSummary(signStep, { reportOnly, officeCompletes });
  const offered = signStepActions(signStep, { officeCompletes, reportOnly, savedCardLabel });
  const sentByTechnician = !officeCompletes && signStep.reportOnlyDelivery;
  const leaveLabel = signBusy ? 'Saving…' : sentByTechnician ? 'Done' : ready ? 'Save for later' : 'Sign later';
  const holdReason = officeCompletes && !reportOnly && holdUnavailableReason(signStep);
  return (
    <UiSurface density="touch" className="flex min-h-0 flex-1 flex-col text-14">
      <SheetBody className="grid grid-cols-1 content-start gap-4">
        <h3 className="m-0 text-16 font-semibold">{isCertificate(signStep) ? '✓ Certificate saved' : '✓ Report draft saved'}</h3>
        {summary && <p className="m-0">{summary}</p>}
        {!isCertificate(signStep) && !isSettled(signStep) && (
          <LicenseeSigning {...{ signStep, findings, busy, previewBusy, onPreview, onEditFindings, onSigned, onSignBusy }} />
        )}
      </SheetBody>
      <SheetFooter className="!grid grid-cols-1">
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {!ready && <p className="m-0 text-ink-secondary">Unsigned reports can’t be sent yet.</p>}
        {offered.map(([key, label, runningLabel]) => (
          <Button key={key} onClick={actions[key]} disabled={busy || !runningLabel}>{running === key ? runningLabel : label}</Button>
        ))}
        {holdReason && <p className="m-0 text-ink-secondary">{holdReason}</p>}
        <Button variant="ghost" onClick={onLeave} disabled={busy}>{leaveLabel}</Button>
      </SheetFooter>
    </UiSurface>
  );
}
