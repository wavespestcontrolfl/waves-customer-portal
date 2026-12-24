// client/src/lib/finish-with-pest.js
//
// A pest visit and the same stop's rodent bait station visit finished on one Complete service sheet
// (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24). They stay two visits: two completions, two records, each with its own
// price and invoice. The pest visit is sent first; the bait station visit then names it (`finishedWith`), and the
// server puts its results on the pest report (services/finished-together.js).
import { fastCompleteSheetFor } from './dispatchCompletionRouting';
import { wrapUpSheetFields } from './completion-billing-facts';
import { isFastCompleteReportEligible, reportFlowFields } from './pest-fast-complete';
import { isChargeableSkipOutcome } from './fast-complete-wrap-up';
import { stationStatusLabel } from './station-checks';

const pick = (row, ...keys) => keys.map((key) => row?.[key]).find((value) => value != null) ?? null;
const stopOf = (row) => [
  pick(row, 'customerId', 'customer_id'), pick(row, 'technicianId', 'technician_id'),
  pick(row, 'scheduledDate', 'scheduled_date')?.slice(0, 10), pick(row, 'propertyId'),
];
// The same customer, technician, day and address, each of the first three known.
function sameStop(a, b) {
  const [left, right] = [stopOf(a), stopOf(b)];
  return left.slice(0, 3).every(Boolean) && left.every((value, i) => value === right[i]);
}

/** The open bait station visit a pest visit's sheet also finishes, or null (two of them: neither). */
export function baitVisitFor(row, rows, options) {
  if (!isFastCompleteReportEligible(row)) return null;
  const found = (rows || []).filter((other) => other.id !== row.id && other.finishWithPestEnabled === true
    && sameStop(row, other) && !other.activeStagedHold
    && fastCompleteSheetFor(other, options) === 'pest');
  return found.length === 1 ? found[0] : null;
}

/** `alsoFinish` for the pest visit's sheet: the bait station visit as its own sheet is given it, or nothing. */
export function alsoFinishFields(row, rows, options) {
  const bait = baitVisitFor(row, rows, options);
  if (!bait) return {};
  return {
    alsoFinish: {
      ...wrapUpSheetFields(bait),
      ...reportFlowFields(bait, options),
      id: bait.id,
      serviceType: pick(bait, 'service_type', 'serviceType'),
      // How this visit ended, beside a pest visit that ends its own way.
      outcomeTitle: 'Bait station visit',
      // Checked against the live visit, as the pest visit is: a row that moved must not be finished here.
      routedCustomerId: pick(bait, 'customerId', 'customer_id'),
      routedScheduledDate: pick(bait, 'scheduledDate', 'scheduled_date'),
      routedPropertyId: bait.propertyId,
      routedAddress: typeof bait.address === 'string' ? bait.address : null,
      routedServiceType: bait.serviceTypeRaw ?? null,
      routedServiceKey: bait.completionProfile.serviceKey || null,
      completionInvoiceAlreadySent: !!bait.completionInvoiceAlreadySent,
    },
  };
}

/** Rodent bait goes on the bait station visit; every other product on the pest visit. */
export const isRodentBait = (product) => String(product?.category || '').trim().toLowerCase() === 'rodenticide';

/** What the technician marked on the stations, for the report writer. */
export function stationObservations(checks, total, installed = false) {
  if (!checks) return [];
  // Put in on this visit from the plan (server/services/station-plan.js): new, so nothing was checked.
  if (installed) return [`${total} rodent bait station${total === 1 ? '' : 's'} installed on this visit (new, not checked)`];
  const flagged = checks.filter((check) => check.status !== 'ok')
    .map((check) => `Rodent bait station ${check.number}: ${stationStatusLabel(check.status, 'rodent').toLowerCase()}`);
  const rest = total - flagged.length;
  return [...flagged, ...(rest > 0 ? [`${rest} ${flagged.length ? 'other ' : ''}rodent bait station${rest === 1 ? '' : 's'} checked and OK`] : [])];
}

// The customer's text and pay link choices are made once, for both.
const SHARED_FIELDS = ['sendCompletionSms', 'includePayLink', 'customerInteraction', 'visitOutcome'];

/**
 * The one body the sheet builds, as the two the server takes: `own` the pest visit's, `bait` the bait station visit's.
 * `alsoFinish` is what the sheet recorded for the bait station visit; a sheet with none sends its body unchanged.
 */
export function splitBothBodies({ alsoFinish, ...own }) {
  if (!alsoFinish) return { own, bait: null };
  const { hostId, canSkipCard, hostPayLinkOff, visitIdentity, baitIds, noPesticide, fields, outcomeTextFields } = alsoFinish;
  const isBait = (product) => baitIds.includes(String(product.productId));
  const text = own.reportNote?.text || own.technicianNotes;
  // The one saved-card choice goes to each visit that would charge a card; the server refuses it on one that would not.
  const { skipCardCharge, ...rest } = own;
  const skip = (can) => (can && skipCardCharge ? { skipCardCharge } : {});
  return {
    own: { ...rest, ...(hostPayLinkOff ? { includePayLink: false } : {}), ...skip(canSkipCard.own), products: own.products.filter((product) => !isBait(product)) },
    bait: {
      ...Object.fromEntries(SHARED_FIELDS.filter((key) => key in own).map((key) => [key, own[key]])),
      ...skip(canSkipCard.bait && isChargeableSkipOutcome(fields.visitOutcome || 'completed')),
      ...(visitIdentity ? { expectedVisit: visitIdentity } : {}),
      products: own.products.filter(isBait),
      areasServiced: [],
      technicianNotes: text,
      reportDraftBase: text,
      requestReview: false,
      ...noPesticide,
      ...fields,
      ...outcomeTextFields,
      // A declined check has no results to put on the pest report.
      ...(fields.visitOutcome === 'customer_declined' ? {} : { finishedWith: hostId }),
    },
  };
}
