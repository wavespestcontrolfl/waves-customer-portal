// client/src/lib/finish-with-pest.js
//
// A pest visit and the same stop's rodent and termite bait station visits finished on one Complete service sheet
// (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24; GATE_FINISH_PEST_AND_TERMITE, owner 2026-12-26). They stay separate
// visits: each has its own completion, record, price and invoice. The pest visit is sent first; each bait station visit
// then names it (`finishedWith`), and the server puts its results on the pest report (services/finished-together.js).
import { fastCompleteSheetFor } from './dispatchCompletionRouting';
import { wrapUpSheetFields } from './completion-billing-facts';
import { isFastCompleteReportEligible, reportFlowFields } from './pest-fast-complete';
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

// Each kind of station visit a pest visit's sheet also finishes: its word, and the products that are its own. Every other
// product is the pest visit's.
const categoryOf = (product) => String(product?.category || '').trim().toLowerCase();
const STATION_VISITS = {
  rodent_bait_station: { word: 'Rodent', takes: (product) => categoryOf(product) === 'rodenticide' },
  // A termiticide is also sprayed on a pest visit, so of those only bait counts.
  termite_bait_station: {
    word: 'Termite',
    takes: (product) => /^termite /.test(categoryOf(product)) || (categoryOf(product) === 'termiticide' && /\bbait\b/i.test(product.name || '')),
  },
};
export const STATION_VISIT_TYPES = Object.keys(STATION_VISITS);
/** A station visit's name on its page of the sheet. */
export const stationWord = (type) => STATION_VISITS[type].word;

// What a technician says of each kind, and of a visit that was not done.
const NAMED = {
  rodent_bait_station: /\b(?:rodents?|rats?|mice|mouse|contrac|bait (?:box(?:es)?|blocks?))\b/i,
  termite_bait_station: /\b(?:termites?|trelona)\b/i,
};
const STATIONS = /\bstations?\b/i;
const NOT_DONE = /\b(?:did ?n[o'’]?t|could ?n[o'’]?t|could not)\s+(?:do|get to|finish|service)\b|\bskip(?:ped|ping)?\b|\bnot done\b/i;

/** Whether the note says this station visit was done. "Station 3" with no kind named is about every station visit there. */
export function noteNamesVisit(type, note) {
  const others = STATION_VISIT_TYPES.filter((other) => other !== type);
  return String(note || '').split(/[.!?\n]+/).some((sentence) => !NOT_DONE.test(sentence)
    && (NAMED[type].test(sentence) || (STATIONS.test(sentence) && !others.some((other) => NAMED[other].test(sentence)))));
}

/** Rodent bait goes on the rodent bait station visit, termite bait on the termite one. */
export const isStationProduct = (type, product) => STATION_VISITS[type].takes(product);

/** The open bait station visits a pest visit's sheet also finishes: one of each kind (two of a kind: neither). */
export function baitVisitsFor(row, rows, options) {
  if (!isFastCompleteReportEligible(row)) return [];
  const found = (rows || []).filter((other) => other.id !== row.id && other.finishWithPestEnabled === true
    && sameStop(row, other) && !other.activeStagedHold
    && fastCompleteSheetFor(other, options) === 'pest');
  return STATION_VISIT_TYPES.map((type) => found.filter((other) => other.completionProfile.findingsType === type))
    .filter((ofKind) => ofKind.length === 1).map(([bait]) => bait);
}

// What the sheet's cards call this visit's own: by its kind only when both kinds are on the sheet.
function titlesOf(type, several) {
  if (!several) return {};
  const { word } = STATION_VISITS[type];
  return { stationsTitle: `${word} bait stations`, baitTitle: `${word} bait used` };
}

/** `alsoFinish` for the pest visit's sheet: each bait station visit as its own sheet is given it, or nothing. */
export function alsoFinishFields(row, rows, options) {
  const visits = baitVisitsFor(row, rows, options);
  if (!visits.length) return {};
  return {
    alsoFinish: visits.map((bait) => ({
      ...wrapUpSheetFields(bait),
      ...reportFlowFields(bait, options),
      id: bait.id,
      serviceType: pick(bait, 'service_type', 'serviceType'),
      // Its map is open on its own page.
      mapInPage: true,
      ...titlesOf(bait.completionProfile.findingsType, visits.length > 1),
      // Checked against the live visit, as the pest visit is: a row that moved must not be finished here.
      routedCustomerId: pick(bait, 'customerId', 'customer_id'),
      routedScheduledDate: pick(bait, 'scheduledDate', 'scheduled_date'),
      routedPropertyId: bait.propertyId,
      routedAddress: typeof bait.address === 'string' ? bait.address : null,
      routedServiceType: bait.serviceTypeRaw ?? null,
      routedServiceKey: bait.completionProfile.serviceKey || null,
      completionInvoiceAlreadySent: !!bait.completionInvoiceAlreadySent,
    })),
  };
}

/** What the technician marked on the stations, for the report writer. */
export function stationObservations(checks, total, installed = false, program = 'rodent') {
  if (!checks) return [];
  // Put in on this visit from the plan (server/services/station-plan.js): the bait visit's own section says so once it is saved.
  if (installed) return [];
  const flagged = checks.filter((check) => check.status !== 'ok')
    .map((check) => `${program === 'termite' ? 'Termite' : 'Rodent'} bait station ${check.number}: ${stationStatusLabel(check.status, program).toLowerCase()}`);
  const rest = total - flagged.length;
  return [...flagged, ...(rest > 0 ? [`${rest} ${flagged.length ? 'other ' : ''}${program} bait station${rest === 1 ? '' : 's'} checked and OK`] : [])];
}

// The customer's text and pay link choices are made once, for every visit.
const SHARED_FIELDS = ['backfill', 'sendCompletionSms', 'includePayLink', 'customerInteraction', 'visitOutcome'];

/**
 * The one body the sheet builds, as those the server takes: `own` the pest visit's, `baits` one for each bait station
 * visit. `alsoFinish` is what the sheet recorded for them; a sheet with none sends its body unchanged.
 */
export function splitBothBodies({ alsoFinish, ...own }) {
  if (!alsoFinish) return { own, baits: [] };
  const { hostId, canSkipCard, hostPayLinkOff, visits } = alsoFinish;
  const isOf = (ids) => (product) => ids.includes(String(product.productId));
  const isBait = isOf(visits.flatMap(({ baitIds }) => baitIds));
  const text = own.reportNote?.text || own.technicianNotes;
  // The one saved-card choice goes to each visit that would charge a card; the server refuses it on one that would not.
  const { skipCardCharge, ...rest } = own;
  const skip = (can) => (can && skipCardCharge ? { skipCardCharge } : {});
  return {
    own: { ...rest, ...(hostPayLinkOff ? { includePayLink: false } : {}), ...skip(canSkipCard), products: own.products.filter((product) => !isBait(product)) },
    baits: visits.map(({ canSkipCard: baitCanSkip, visitIdentity, baitIds, noPesticide, fields }) => ({
      ...Object.fromEntries(SHARED_FIELDS.filter((key) => key in own).map((key) => [key, own[key]])),
      ...skip(baitCanSkip),
      ...(visitIdentity ? { expectedVisit: visitIdentity } : {}),
      products: own.products.filter(isOf(baitIds)),
      areasServiced: [],
      technicianNotes: text,
      reportDraftBase: text,
      requestReview: false,
      ...noPesticide,
      ...fields,
      finishedWith: hostId,
    })),
  };
}
