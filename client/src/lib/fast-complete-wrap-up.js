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
import { nextVisitNoteFields } from './completion-next-visit-note';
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
export const SKIP_CARD_CHARGE_CHOICES = [
  { key: 'check', label: 'Check' },
  { key: 'cash', label: 'Cash', adminOnly: true },
  { key: 'zelle', label: 'Zelle later' },
];
export const NON_CHARGEABLE_SKIP_OUTCOMES = Object.freeze(['incomplete', 'inspection_only', 'customer_declined']);
export const ACTIVE_CARD_HOLD_NOTICE = 'Card hold on this visit — office must release before skipping the saved card.';

export function isChargeableSkipOutcome(visitOutcome) {
  return !NON_CHARGEABLE_SKIP_OUTCOMES.includes(visitOutcome);
}

export function skipCardChargeChoicesForRole(isAdmin) {
  return SKIP_CARD_CHARGE_CHOICES.filter((option) => isAdmin || !option.adminOnly);
}

export function normalizeSkipCardCharge(value, { isAdmin = false } = {}) {
  const key = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!key) return null;
  return skipCardChargeChoicesForRole(isAdmin).some((option) => option.key === key) ? key : null;
}

export function skipCardChargeHelperText(reason) {
  if (reason === 'zelle') {
    return 'Sends report + invoice pay link (with Zelle). Skips today\'s saved-card charge only; future visits stay on AutoPay.';
  }
  if (reason === 'check' || reason === 'cash') {
    return `Report only (no pay link) — skips today's saved-card charge and alerts the office to record ${reason}. Future visits stay on AutoPay.`;
  }
  return 'Skips today\'s saved-card charge only; future visits stay on AutoPay.';
}

export function wrapUpShowPayLink({ billing, noPayLink, choice, isAdmin }) {
  if (!billing.willInvoice || noPayLink || !choice.sendSms || billing.payerBanner) return false;
  return !(billing.canSkipCardCharge && normalizeSkipCardCharge(choice.skipCardCharge, { isAdmin }));
}

export function skipCardChargeFields({ canSkipCardCharge, skipCardCharge, isAdmin }) {
  if (!canSkipCardCharge) return {};
  const reason = normalizeSkipCardCharge(skipCardCharge, { isAdmin });
  return reason ? { skipCardCharge: reason } : {};
}

export function derivePanelSkipCardState({
  service, skipCardCharge, setSkipCardCharge, isAdmin, payerBanner, backfillQuietCloseout, oneTimeRecapOnly, visitOutcome, includePayLink,
}) {
  const activeCardHold = service?.billingLane?.activeCardHold === true;
  const canSkipCardCharge = service?.billingLane?.canSkipCardCharge === true
    && !activeCardHold && !payerBanner && !backfillQuietCloseout && !oneTimeRecapOnly
    && isChargeableSkipOutcome(visitOutcome);
  const activeSkipCardCharge = canSkipCardCharge ? normalizeSkipCardCharge(skipCardCharge, { isAdmin }) : null;
  let effectiveIncludePayLink = includePayLink;
  if (activeSkipCardCharge === 'check' || activeSkipCardCharge === 'cash') effectiveIncludePayLink = false;
  else if (activeSkipCardCharge === 'zelle') effectiveIncludePayLink = true;
  return {
    activeCardHold,
    canSkipCardCharge,
    activeSkipCardCharge,
    effectiveIncludePayLink,
    showPayLinkToggle: (willInvoice, effectiveSendSms) => (
      Boolean(willInvoice && effectiveSendSms && !oneTimeRecapOnly && !payerBanner && !activeSkipCardCharge)
    ),
    slotProps: {
      activeCardHold,
      canSkipCardCharge,
      payerBanner,
      showHoldNotice: !oneTimeRecapOnly && visitOutcome === 'completed',
      value: skipCardCharge,
      isAdmin,
      onChange: setSkipCardCharge,
      noticeClassName: '',
    },
    submitFields: (willInvoice, effectiveSendSms) => ({
      includePayLink: activeSkipCardCharge ? effectiveIncludePayLink : (willInvoice && effectiveSendSms ? includePayLink : true),
      ...skipCardChargeFields({ canSkipCardCharge, skipCardCharge, isAdmin }),
    }),
  };
}
const PHOTO_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ADJUSTED_RANGE_MESSAGE = 'Adjusted time on site must be 1–720 minutes.';
export const REVIEW_TIME_MISSING_MESSAGE = 'Choose a review request time.';

// Will the completion invoice, and who pays: the schedule row's own facts. A confirmed third-party
// payer gets the banner and no pay-link row.
// `notBilled`: an inspection only, for which the server mints no invoice and charges no card.
export function wrapUpBilling(service, notBilled) {
  if (notBilled) return { willInvoice: false, reviewAwaitsPayment: false, payerBanner: null };
  const { willInvoice, reviewAwaitsPayment } = completionInvoicePrediction({ service: service || {}, visitPrice: service?.estimatedPrice });
  const payer = service?.billedToPayer;
  const payerBanner = payer
    ? `Billed to ${payer.name || 'a third-party payer'} — don't collect payment on site. The invoice goes to the payer, and the customer's completion text gets no pay link.`
    : null;
  const activeCardHold = service?.billingLane?.activeCardHold === true;
  const canSkipCardCharge = service?.billingLane?.canSkipCardCharge === true && !activeCardHold && !payer;
  return {
    willInvoice,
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
export const reentrySeedsFrom = (data) => ({ exteriorMinutes: seedSide(data?.exteriorMinutes), interiorMinutes: seedSide(data?.interiorMinutes) });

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

function reentryFields({ ext, int, seeds }) {
  return {
    ...(reentryMoved(ext, seeds?.exteriorMinutes) ? { reentryExteriorMinutes: ext } : {}),
    ...(reentryMoved(int, seeds?.interiorMinutes) ? { reentryInteriorMinutes: int } : {}),
  };
}

// The pay link a sheet posts. A sheet whose text carries no pay link (`noPayLink`: the pest re-service's
// fixed text and its report-flow text) posts false whatever the tech does; any other posts the tech's
// choice only while the visit invoices and the text is on, else true.
const payLinkPosted = ({ noPayLink, willInvoice, sendSms, includePayLink, skipCardChargeReason }) => {
  if (noPayLink) return false;
  if (skipCardChargeReason === 'check' || skipCardChargeReason === 'cash') return false;
  if (skipCardChargeReason === 'zelle') return true;
  return willInvoice && sendSms ? includePayLink : true;
};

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
// other key appears only when the tech changed it (the next-visit note: lib/completion-next-visit-note.js). `adjusted` is the admin's typed minutes ('' for
// anyone else): blank sends nothing (the server measures check-in to Complete), a number overrides.
export function wrapUpFields({ sendSms, includePayLink, willInvoice, willReview, firstAsk, reviewOptOutReason, reviewTiming, reviewCustomAt, adjusted, ext, int, seeds, omitAutoTiming, noPayLink, reviewMarker, nextVisitNote, nextVisit, spotFlag, composerMeta, reviewCustomNote, reviewDelayDays, reviewFollowupCount, followups, canSkipCardCharge = false, skipCardCharge = null, isAdmin = false }) {
  const timing = { willReview, reviewTiming, reviewCustomAt };
  const skipFields = skipCardChargeFields({ canSkipCardCharge, skipCardCharge, isAdmin });
  const skipCardChargeReason = skipFields.skipCardCharge || null;
  return {
    sendCompletionSms: sendSms,
    includePayLink: payLinkPosted({ noPayLink, willInvoice, sendSms, includePayLink, skipCardChargeReason }),
    requestReview: willReview,
    ...skipFields,
    ...reviewOptOutFields({ firstAsk, willReview, reviewOptOutReason }),
    ...reviewMarkerFields({ reviewMarker, willReview }),
    ...timingFields(timing, omitAutoTiming),
    ...completionTimeOnSiteBody({ backfill: false, adjustedMinutes: adjusted, elapsed: '', preparing: true }),
    ...reentryFields({ ext, int, seeds }),
    ...nextVisitNoteFields({ nextVisitNote, nextVisit }),
    ...spotFlagFields(spotFlag),
    ...visitComposerBodyFields({ composerMeta, willReview, oneTimeRecapOnly: false, reviewCustomNote, reviewDelayDays, reviewFollowupCount, followups }),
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
export const previewRecheckWanted = ({ willReview, reviewTiming, schedulerStateKnown, composerMeta, reviewDelayDays }) => (
  willReview && !composerHasCustomReviewDays(composerMeta, reviewDelayDays) && (reviewTiming === REVIEW_TIMING_DEFAULT || !schedulerStateKnown)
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

export function sameDayExclusionPromptCopy(service) {
  if (isVisit1RodentTrapping(service)) {
    return 'Visit-1 trapping complete — quote or flag same-day rodent exclusion while on site so traps are not reset next month.';
  }
  if (isRodentInspectionVisit(service)) {
    return 'Rodent inspection complete — quote whole-home exclusion while on site before leaving the driveway.';
  }
  return null;
}

export function exclusionQuoteHref(service) {
  const params = new URLSearchParams({
    tab: 'new',
    serviceInterest: 'rodent_exclusion',
  });
  const customerId = service?.customerId || service?.customer_id;
  if (customerId) params.set('customerId', String(customerId));
  return `/admin/pipeline?${params.toString()}`;
}

function footerWarningsOf({ choice = {}, willReview, suppression, willInvoice, payerBanner }) {
  const warnings = [];
  if (choice.sendSms === false) warnings.push('Completion text is OFF');
  if (!willReview && !suppression) warnings.push('Review ask is OFF');
  if (willInvoice && choice.sendSms && !payerBanner && choice.includePayLink === false) warnings.push('Pay link is OFF');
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

// What the closed Extras row must not hide: who pays, the card, and a time on site already filled in.
function extrasFactsOf({ choice = {}, payerBanner, activeCardHold, canSkipCardCharge }, isAdmin) {
  const facts = [];
  if (payerBanner) facts.push('Billed to someone else');
  else if (activeCardHold) facts.push('Card hold');
  else if (canSkipCardCharge) facts.push(normalizeSkipCardCharge(choice.skipCardCharge, { isAdmin }) ? 'Saved card not charged' : 'Charges the saved card');
  if (isAdmin && String(choice.adjusted || '').trim()) facts.push(`${choice.adjusted} min on site`);
  return facts;
}

// The Extras row: how many things need an answer, and its one line of words. `openPromises` are the promises not marked yet.
export function closeoutExtrasStatus(wrapUp, openPromises = 0) {
  const view = (wrapUp?.enabled && wrapUp.view) || {};
  const needs = openPromises + (view.notice ? 1 : 0) + (view.visit1TrappingPrompt ? 1 : 0);
  if (needs) return { needs, line: needs === 1 ? '1 needs an answer' : `${needs} need an answer` };
  return { needs, line: extrasFactsOf(view, wrapUp?.isAdmin === true).join(' · ') || 'Nothing needs an answer' };
}
