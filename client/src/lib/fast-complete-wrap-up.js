// client/src/lib/fast-complete-wrap-up.js
//
// The pure rules of the Fast Complete Wrap-up section (components/tech/FastCompleteWrapUp.jsx):
// the body fragment it posts, the submit-time guards, the re-entry seeds, and the billing facts
// that decide which rows show. Each rule is the full Complete Service form's, from the same lib
// functions (lib/completion-review-timing.js, lib/completion-invoice-prediction.js).
import {
  REVIEW_TIMING_DEFAULT,
  completionTimeOnSiteBody,
  customReviewTimeProblem,
  reviewOptOutFields,
  reviewDelayMinutesOf,
  reviewScheduledForOf,
} from './completion-review-timing';
import { completionInvoicePrediction } from './completion-invoice-prediction';
import { composerHasCustomReviewDays, visitComposerBodyFields, visitComposerProblem } from './visit-followup-composer';
import {
  GRASS_KEY_SET,
  SPOT_FLAG_CHOICES,
  SPOT_FLAG_KEY_SET,
  SPOT_FLAG_LABEL_BY_KEY,
  SPOT_FLAG_NOTE_MAX,
  observationKeyValid,
} from './field-finding-presets';

export { SPOT_FLAG_CHOICES, SPOT_FLAG_NOTE_MAX };
export const REENTRY_MAX = 1440;
export const NON_CHARGEABLE_SKIP_OUTCOMES = Object.freeze(['incomplete', 'inspection_only', 'customer_declined']);
export const ACTIVE_CARD_HOLD_NOTICE = 'Card hold on this visit — office must release before skipping the saved card.';

export function isChargeableSkipOutcome(visitOutcome) {
  return !NON_CHARGEABLE_SKIP_OUTCOMES.includes(visitOutcome);
}

// The customer pays another way: the server charges no saved card and texts no pay link.
export const skipCardChargeFields = ({ canSkipCardCharge, skipCardCharge }) => (canSkipCardCharge && skipCardCharge ? { skipCardCharge: 'other' } : {});

export function derivePanelSkipCardState({
  service, skipCardCharge, setSkipCardCharge, payerBanner, backfillQuietCloseout, oneTimeRecapOnly, visitOutcome,
}) {
  const activeCardHold = service?.billingLane?.activeCardHold === true;
  const canSkipCardCharge = service?.billingLane?.canSkipCardCharge === true
    && !activeCardHold && !payerBanner && !backfillQuietCloseout && !oneTimeRecapOnly
    && isChargeableSkipOutcome(visitOutcome);
  const includePayLink = !(canSkipCardCharge && skipCardCharge);
  return {
    includePayLink,
    slotProps: {
      activeCardHold,
      canSkipCardCharge,
      payerBanner,
      showHoldNotice: !oneTimeRecapOnly && visitOutcome === 'completed',
      checked: skipCardCharge,
      onChange: setSkipCardCharge,
      noticeClassName: '',
    },
    submitFields: { includePayLink, ...skipCardChargeFields({ canSkipCardCharge, skipCardCharge }) },
  };
}
const PHOTO_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ADJUSTED_RANGE_MESSAGE = 'Adjusted time on site must be 1–720 minutes.';
export const REVIEW_TIME_MISSING_MESSAGE = 'Choose a review request time.';

// Will the completion invoice, and who pays: the schedule row's own facts. A confirmed third-party
// payer gets the banner.
// `notBilled`: a bait station inspection only, for which the server mints no invoice and charges no card.
// `backdated`: a backdated closeout charges no card, so there is no card choice to make.
export function wrapUpBilling(service, notBilled, visitOutcome = 'completed', backdated = false) {
  if (notBilled) return { willInvoice: false, reviewAwaitsPayment: false, payerBanner: null };
  const visit = service || {};
  const lane = (!backdated && visit.billingLane) || {};
  const { willInvoice, reviewAwaitsPayment } = completionInvoicePrediction({ service: visit, visitPrice: visit.estimatedPrice, visitOutcome });
  const payer = visit.billedToPayer;
  const payerBanner = payer
    ? `Billed to ${payer.name || 'a third-party payer'} — don't collect payment on site. The invoice goes to the payer, and the customer's completion text gets no pay link.`
    : null;
  const activeCardHold = lane.activeCardHold === true;
  const canSkipCardCharge = lane.canSkipCardCharge === true && !activeCardHold && !payer && isChargeableSkipOutcome(visitOutcome);
  return {
    // `alsoInvoices`: the visit finished on the same sheet sends the customer a bill (FastCompleteBothVisits.jsx).
    willInvoice: willInvoice || visit.alsoInvoices === true,
    reviewAwaitsPayment,
    payerBanner,
    ...(activeCardHold ? { activeCardHold: true } : {}),
    ...(canSkipCardCharge ? { canSkipCardCharge: true } : {}),
  };
}

// The re-entry seeds the server names: a side with no countdown is 0.
const seedSide = (value) => {
  const minutes = Number(value);
  return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) : 0;
};
// `labelTime` is what the picked products' labels say.
export const reentrySeedsFrom = (data) => ({
  exteriorMinutes: seedSide(data?.exteriorMinutes),
  interiorMinutes: seedSide(data?.interiorMinutes),
  ...(data?.labelTime ? { labelTime: String(data.labelTime) } : {}),
});

// A side whose seed drops to 0 hides its stepper, so its value follows to 0; a side the tech never
// moved adopts the new seed; a moved side is never clobbered.
export const adoptSeed = (current, previousSeed, seed) => (seed === 0 || current == null || current === previousSeed ? seed : current);

// A stepper value is posted only once it is off its seed.
export const reentryMoved = (value, seed) => value != null && value !== (seed ?? null);

export const stepReentry = (delta) => (current) => Math.min(REENTRY_MAX, Math.max(0, (current ?? 0) + delta));

// The review timing keys. `reviewTiming` always posts, unless `omitAutoTiming` (a sheet that posted
// no `reviewTiming` before keeps the key absent while the timing is Automatic). The explicit delay
// and time post only off Automatic, as the full form's reviewDelayMinutes / reviewScheduledFor do.
function timingFields(timing, omitAutoTiming) {
  if (timing.reviewTiming === REVIEW_TIMING_DEFAULT) return omitAutoTiming ? {} : { reviewTiming: timing.reviewTiming };
  return { reviewTiming: timing.reviewTiming, reviewDelayMinutes: reviewDelayMinutesOf(timing), reviewScheduledFor: reviewScheduledForOf(timing) };
}

// "Once dry" by the labels (reentry-label-seed.js), unless a person set the minutes: those stay on the screen and post.
export const onceDrySide = (seeds, value, seed) => seeds?.labelTime === 'Once dry' && !reentryMoved(value, seed);

// Whether the Re-entry box has anything to say or set: never when every side is once dry (owner 2026-12-30).
export const reentryShown = (seeds, ext, int) => [[ext, seeds?.exteriorMinutes], [int, seeds?.interiorMinutes]]
  .some(([value, seed]) => seed > 0 && !onceDrySide(seeds, value, seed));

function reentryFields({ ext, int, seeds }) {
  return {
    ...(reentryMoved(ext, seeds?.exteriorMinutes) ? { reentryExteriorMinutes: ext } : {}),
    ...(reentryMoved(int, seeds?.interiorMinutes) ? { reentryInteriorMinutes: int } : {}),
  };
}

// The mark a re-service sheet's Wrap-up puts on a review ask (owner 2026-10-10, "show on"). Only beside
// requestReview:true, and only where the sheet asks `reviewMarker`.
const reviewMarkerFields = ({ reviewMarker, willReview }) => (reviewMarker && willReview ? { wrapUpReviewAsk: true } : {});

export function spotFlagFields(spotFlag) {
  if (!spotFlag || typeof spotFlag !== 'object') return {};
  const serviceKey = typeof spotFlag.serviceKey === 'string' ? spotFlag.serviceKey.trim() : '';
  if (!SPOT_FLAG_KEY_SET.has(serviceKey)) return {};
  const note = typeof spotFlag.note === 'string'
    ? spotFlag.note.replace(/\s+/g, ' ').trim().slice(0, SPOT_FLAG_NOTE_MAX)
    : '';
  const obsKey = typeof spotFlag.observationKey === 'string' ? spotFlag.observationKey.trim() : '';
  const grass = serviceKey === 'lawn_care' && typeof spotFlag.grassType === 'string' ? spotFlag.grassType.trim().toLowerCase() : '';
  const pid = typeof spotFlag.photoId === 'string' ? spotFlag.photoId.trim().toLowerCase() : '';
  return {
    fieldSpotFlag: {
      serviceKey,
      ...(observationKeyValid(serviceKey, obsKey) ? { observationKey: obsKey } : {}),
      ...(GRASS_KEY_SET.has(grass) ? { grassType: grass } : {}),
      ...(PHOTO_UUID_RE.test(pid) ? { photoId: pid } : {}),
      ...(note ? { note } : {}),
    },
  };
}

// The body fragment. Untouched it is the four customer-text flags the sheets always posted; every
// other key appears only when the tech changed it. `adjusted` is the admin's typed minutes ('' for
// anyone else): blank sends nothing (the server measures check-in to Complete), a number overrides.
// `backdated` (hooks/useBackdate.js): the caller has the text off already; a blank time is then unknown, and no follow-up text rides.
export function wrapUpFields({ backdated, sendSms, willReview, firstAsk, reviewOptOutReason, reviewTiming, reviewCustomAt, adjusted, ext, int, seeds, omitAutoTiming, noPayLink, reviewMarker, spotFlag, composerMeta, reviewCustomNote, reviewDelayDays, reviewFollowupCount, followups, canSkipCardCharge = false, skipCardCharge = false }) {
  const timing = { willReview, reviewTiming, reviewCustomAt };
  const skipFields = skipCardChargeFields({ canSkipCardCharge, skipCardCharge });
  return {
    ...(backdated ? { backfill: true } : {}),
    sendCompletionSms: sendSms,
    // The link goes with every bill, except where the sheet's text carries none or the customer pays another way.
    includePayLink: !noPayLink && !skipFields.skipCardCharge,
    requestReview: willReview,
    ...skipFields,
    ...reviewOptOutFields({ firstAsk, willReview, reviewOptOutReason }),
    ...reviewMarkerFields({ reviewMarker, willReview }),
    ...timingFields(timing, omitAutoTiming),
    ...completionTimeOnSiteBody({ backfill: backdated === true, typedMinutes: adjusted, adjustedMinutes: adjusted, elapsed: '', preparing: true }),
    ...reentryFields({ ext, int, seeds }),
    ...spotFlagFields(spotFlag),
    ...visitComposerBodyFields({ composerMeta, willReview, oneTimeRecapOnly: false, allowFollowups: !backdated, reviewCustomNote, reviewDelayDays, reviewFollowupCount, followups }),
  };
}

// Submit-time guards, in the full form's order. Each returns the problem in words, or null.
// A typo in the override must never silently fall back to the inflated timer.
export function adjustedTimeProblem({ isAdmin, adjusted }) {
  if (!isAdmin || String(adjusted || '').trim() === '') return null;
  const minutes = Math.round(Number(adjusted));
  return Number.isFinite(minutes) && minutes >= 1 && minutes <= 720 ? null : ADJUSTED_RANGE_MESSAGE;
}

export function reviewTimeMissingProblem(timing) {
  return timing.willReview && reviewDelayMinutesOf(timing) === null ? REVIEW_TIME_MISSING_MESSAGE : null;
}

export function customTimeProblem({ willReview, reviewTiming, reviewCustomAt }) {
  return willReview && reviewTiming === 'custom' ? customReviewTimeProblem(reviewCustomAt) : null;
}

export function wrapUpEarlyProblem(state) {
  return adjustedTimeProblem(state) || visitComposerProblem(state) || reviewTimeMissingProblem(state);
}

// "Automatic" is a server decision bucketed by time of day, so it is read again at submit. Every
// other timing is read again only while the scheduler's state is unknown, so a submit never
// silently accepts an ask that may never send.
// A backdated closeout reads it again whenever the server said whether it keeps the review ask (`lateCloseShown` is a boolean)
// and the ask is wanted.
export const previewRecheckWanted = ({ lateCloseShown = null, requestReview, willReview, reviewTiming, schedulerStateKnown, composerMeta, reviewDelayDays }) => (
  (lateCloseShown !== null && requestReview)
  || (willReview && !composerHasCustomReviewDays(composerMeta, reviewDelayDays) && (reviewTiming === REVIEW_TIMING_DEFAULT || !schedulerStateKnown))
);

const visitTrappingLabel = (s) => [
  s.serviceKey, s.service_key, s.completionProfile?.serviceKey, s.completionProfile?.findingsType,
  s.serviceType, s.service_type,
].filter(Boolean).join(' ').trim();

export function isVisit1RodentTrapping(service) {
  if (!service || typeof service !== 'object') return false;
  const label = visitTrappingLabel(service);
  if (!/rodent[_ ]*trapping/i.test(label) || /exclusion|follow[-_ ]?up|additional|trap\s*check/i.test(label)) {
    return false;
  }
  const isFollowup = service.followupIncluded === true || service.followup_included === true
    || Boolean(service.followupSourceServiceId || service.followup_source_service_id);
  return !isFollowup && Number(service.visitNumber ?? service.visit_number ?? 1) <= 1;
}

export function isRodentInspectionVisit(service) {
  if (!service || typeof service !== 'object') return false;
  const label = visitTrappingLabel(service);
  return /rodent[_ ]*inspection/i.test(label) && !/exclusion|trapping/i.test(label);
}

/** Whether the visit asks for an exclusion quote before the technician leaves. */
export const promptsSameDayExclusion = (service) => isVisit1RodentTrapping(service) || isRodentInspectionVisit(service);

export function exclusionQuoteHref(service) {
  const params = new URLSearchParams({
    tab: 'new',
    serviceInterest: 'rodent_exclusion',
  });
  const customerId = service?.customerId || service?.customer_id;
  if (customerId) params.set('customerId', String(customerId));
  return `/admin/pipeline?${params.toString()}`;
}

function footerWarningsOf({ choice = {}, willReview, suppression }) {
  const warnings = [];
  if (choice.sendSms === false) warnings.push('Completion text is OFF');
  if (!willReview && !suppression) warnings.push('Review ask is OFF');
  return warnings;
}

function hasCustomReviewFooterNote(willReview, composer = {}) {
  if (!willReview) return false;
  if (String(composer.reviewCustomNote || '').trim()) return true;
  if (String(composer.reviewDelayDays ?? '').trim() !== '') return true;
  return String(composer.reviewFollowupCount ?? '').trim() !== '';
}

function footerNotesOf({ choice = {}, willReview, composer = {}, spotFlagEnabled }) {
  const notes = [];
  const flagKey = spotFlagEnabled ? choice.spotFlag?.serviceKey : '';
  if (flagKey) notes.push(`Estimate: ${SPOT_FLAG_LABEL_BY_KEY[flagKey] || flagKey}`);
  const fuCount = Array.isArray(composer.followups) ? composer.followups.length : 0;
  if (fuCount > 0) notes.push(`${fuCount} follow-up ${fuCount === 1 ? 'text' : 'texts'} queued`);
  if (hasCustomReviewFooterNote(willReview, composer)) notes.push('Custom review text');
  return notes;
}

export function wrapUpFooterStatus(wrapUp) {
  if (!wrapUp?.enabled || !wrapUp.view) return { warnings: [], notes: [] };
  return {
    warnings: footerWarningsOf(wrapUp.view),
    notes: footerNotesOf(wrapUp.view),
  };
}

// A sheet's picked products with the method each row records (`<id>:<method>`), as the re-entry read takes them.
export const reentryProductsOf = (rows) => rows.filter((row) => row.productId).map((row) => `${row.productId}${row.method ? `:${row.method}` : ''}`).sort().join(',');
