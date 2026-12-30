/**
 * Which completion closeouts skip the service's forms and mint no invoice.
 *
 * "No treatment needed" (owner 2026-12-20): the tech arrived, the problem was
 * gone and nothing was applied. The visit details sheet closes it with
 * `noTreatmentNeeded: true` and `visitOutcome: 'inspection_only'`. That
 * closeout owes no findings form (typed, companion, tree and shrub, lawn
 * assessment) and mints no invoice, whatever the visit's price or
 * invoice-on-completion flag. The flag with any other outcome changes nothing,
 * so a performed visit cannot use it to skip its form.
 *
 * "Inspection only" on a termite or rodent bait station visit (owner
 * 2026-12-23), from the Complete service sheet or the full form: both tell the
 * tech "This visit won't be billed", so that closeout mints no invoice either,
 * whatever the price, tier or invoice-on-completion flag. It still owes its
 * findings form and sends its report. Judged by the visit's primary form; every
 * other service (rodent trapping included) keeps its own billing.
 *
 * "Details not recorded" (owner 2026-12-30): an admin's backdated quiet
 * closeout of an old visit whose findings and products nobody wrote down
 * sends `detailsNotRecorded: true`. It owes no findings form, the customer
 * gets no report (delivery 'disabled': no link is ever made), and the record
 * keeps the marker. The visit still counts as done and bills as it would with
 * its form. With any other outcome, or without the backdated closeout, the
 * flag changes nothing, so a live visit cannot use it to skip its form.
 *
 *   customerWords, unsentReport — see reportWords.
 *   deliveryMode     — the profile's report delivery, 'disabled' when the
 *                      details were not recorded.
 *   bannedReportWords — the wording screen for free text: the full one when the
 *                      words print as typed (no-treatment closeout).
 *   findingsWaived   — no findings form is owed: an incomplete visit, a
 *                      no-treatment closeout, or details not recorded.
 *   formOwed         — the findings form this closeout must bring, or null.
 *                      With none, the words it sent are screened by themselves.
 *   formlessCloseout — a closeout with no form behind it: the invoice-issued
 *                      closeout (its invoice IS the visit's), a no-treatment
 *                      closeout, or one whose details were not recorded.
 *   neverMints       — neither invoice decider may mint: an invoice-issued or
 *                      no-treatment closeout, a bait station inspection only,
 *                      or a system quiet closeout (nobody's bill).
 */
const { detectServiceLine } = require('./service-report/service-line-configs');
const { findBannedCustomerCopy } = require('./service-report/activity-indicators');
const { customerCopyViolations } = require('./service-report/technician-report-copy');

const BAIT_STATION_FORMS = Object.freeze(['termite_bait_station', 'rodent_bait_station']);
const stationInspectionOnly = (visitOutcome, completionProfile) => visitOutcome === 'inspection_only'
  && BAIT_STATION_FORMS.includes(completionProfile?.findingsType);

const isNoTreatment = (body, visitOutcome) => body?.noTreatmentNeeded === true && visitOutcome === 'inspection_only';

const isDetailsNotRecorded = (body, visitOutcome, isBackfill) => isBackfill === true && body?.detailsNotRecorded === true && visitOutcome === 'completed';

// Its access-code check catches more than the closeout's own (a password with no digits), so that refusal stays, named in words.
const fullScreen = (text) => customerCopyViolations(text).map((word) => (word === 'access_code' ? 'an access code' : word));

function closeoutWaivers({ body, visitOutcome, issuedInvoiceCloseout, systemQuietCloseout, completionProfile = null, serviceType = '', isBackfill = false }) {
  const noTreatmentCloseout = isNoTreatment(body, visitOutcome);
  const detailsNotRecorded = isDetailsNotRecorded(body, visitOutcome, isBackfill);
  const unbilledCloseout = !!issuedInvoiceCloseout || noTreatmentCloseout;
  const findingsWaived = visitOutcome === 'incomplete' || noTreatmentCloseout || detailsNotRecorded;
  const words = reportWords({ body, visitOutcome, serviceType });
  return {
    ...words,
    unsentReport: detailsNotRecorded ? { detailsNotRecorded: true } : words.unsentReport,
    deliveryMode: detailsNotRecorded ? 'disabled' : completionProfile?.deliveryMode,
    bannedReportWords: noTreatmentCloseout ? fullScreen : findBannedCustomerCopy,
    findingsWaived,
    formOwed: findingsWaived || issuedInvoiceCloseout ? null : completionProfile?.findingsType || null,
    formlessCloseout: unbilledCloseout || detailsNotRecorded,
    neverMints: unbilledCloseout || systemQuietCloseout === true || stationInspectionOnly(visitOutcome, completionProfile),
  };
}

// The report summary when the tech wrote nothing (owner 2026-12-26): true whether the problem was gone or the lawn was past treating.
const NO_TREATMENT_SUMMARY = Object.freeze({
  lawn: 'We inspected your lawn today and did not apply a treatment.',
  other: 'We inspected your property today and did not apply a treatment.',
});
// Saved on the record, these keep the report email from being queued now or by a later repair. closeout-status.js
// reads "Suppressed" as a decision, not a missed send.
const UNSENT_REPORT = Object.freeze({
  serviceReportV1EmailStatus: 'skipped',
  serviceReportV1EmailError: 'Suppressed: no treatment needed, and nothing was written for the customer',
});

/**
 * What the visit's report says to the customer, for any closeout.
 *   customerWords — the summary: the words the closeout sent, or on a
 *                   no-treatment closeout with none, one fixed sentence.
 *   unsentReport  — record notes that hold the report email back: set only on
 *                   a no-treatment closeout with no words (an empty box means
 *                   the customer is sent nothing). The report itself stays in
 *                   their portal.
 */
function reportWords({ body, visitOutcome, serviceType }) {
  if (!isNoTreatment(body, visitOutcome) || String(body.customerRecap || '').trim()) return { customerWords: body?.customerRecap, unsentReport: {} };
  const line = detectServiceLine(serviceType || '');
  return { customerWords: NO_TREATMENT_SUMMARY[line] || NO_TREATMENT_SUMMARY.other, unsentReport: UNSENT_REPORT };
}

module.exports = { closeoutWaivers, reportWords };
