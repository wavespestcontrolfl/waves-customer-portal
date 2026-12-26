// client/src/components/tech/FastCompleteLawnSheet.jsx
//
// Fast Complete for LAWN visits (GATE_LAWN_FAST_COMPLETE; lawn report rebuild
// Phase 5, plan PR-D). A lawn visit is a quick job: talk, photos, one tap.
// Owner 2026-10-04, working real visits: the technician speaks the note,
// takes the photos, the planned products are already on, and one tap completes.
// The screen, top to bottom:
//  1. "Tell me about the visit": the note with the mic (shared VisitNote);
//  2. Lawn photos: the shot list beside last visit's photos, Confirm photos and
//     Retake (the shared LawnAssessmentCompletionBlock in its compact mode: no
//     score, no lawn evidence review; three named photo slots; the optional Lawn length box
//     under the photos when the server asks for it). Confirm sends the default keep-all
//     review, as the full form's button does;
//  3. Products used: the plan's products, each with its method and amount
//     (change the method or the amount, remove, or add one from the catalog: an
//     inline "Search products" box, one tap adds the row; the box lists lawn
//     products only). The method is one dropdown, the common three first (Spot
//     treatment, Broadcast spray, Granular broadcast), offered by the context
//     (`methods`), the lawn re-service sheet's own control read as a dropdown
//     (owner 2026-10-05); a planned row starts on the protocol's own application
//     mode, an added one on its category's default.
//     Under the rows, "Also in October's protocol" (ProtocolAddOns): the plan's
//     own opt-in products for this window (the context's `plannedProducts.addOns`,
//     built by the same plan as the planned rows: the visit's substitute, the
//     plan's mix, method and gate notes), one tap each. A tapped product opens as
//     a row seeded from its plan item, so it figures like a planned row; it is
//     never recorded as a skipped plan product. Recurring program visits only,
//     under the completion-defaults gates (owner 2026-10-06).
//     Nobody types an amount on a fast complete (owner 2026-10-05): a row with no
//     plan quantity is figured from the catalog's rate per 1,000 sq ft times
//     the area it goes down on (derivedAmount), and says so under the box; a
//     typed amount wins. No area box:
//     every lawn visit treats the whole lawn, so a sprayed or spread product
//     goes down on its own planned area or the visit property's saved
//     whole-lawn area (/complete requires one);
//     With the context's `spotRules` (GATE_LAWN_SPOT_RULES, owner 2026-10-08) a
//     spot-treatment row asks for the amount used (owner 2026-10-30) and takes
//     an optional typed area, which figures the amount the same way when none
//     is typed, goes to /complete as areaValue (sqft), and one of the two is
//     required before Complete. The weed products the
//     protocol ties together are ONE "Weed spots" entry (the context's
//     `plannedProducts.weedMix`, decided on the server: the yearly cap, the
//     surfactant by temperature) whose rows share one area control.
//     With the context's `troubleAreas` (GATE_LAWN_TROUBLE_AREAS, owner 2026-10-09) every
//     spot row also asks WHERE on the lawn (a closed list from the server, one tap, under
//     the area; the Weed spots and Chinch entries take the place in the same tap that adds
//     them, and a lawn's single known trouble area of the row's type is the default place).
//     A place the yearly limits close for the row is off with the limit's words; Complete
//     waits for a place the way it waits for an area, and goes to /complete as areaPlaces (a list: one spray on the Front and the Back is one row).
//     A "Known trouble areas" line above the guide cards shows the lawn's areas, each with
//     Clear and one confirm. Lib: lib/lawn-trouble-places.js; parts: LawnSpotPlace.jsx.
//     With the context's `treatmentGuide` (GATE_LAWN_TREATMENT_GUIDE, owner 2026-10-08),
//     once the assessment is confirmed the sheet asks the server for "Suggested from
//     this lawn": one card per photo finding (the finding, the check to do first, the
//     product, one tap), between the plan's rows and the protocol add-ons. The rules
//     live on the server; the sheet only renders the cards and performs their taps, and
//     the completion carries which cards showed and what the tech did (`lawnFast.
//     treatmentGuide`). Nothing is added by itself.
//     With the context's `newSod` (owner 2026-10-09) the sheet opens with
//     a "New sod, day N" banner (LawnSodParts.jsx) and applies the server's new-sod holds: a line a
//     hold covers is not pre-selected but listed greyed under "Held for new sod" with its reason
//     (the technician can still add it by hand, with a warning on the row), a part-of-lawn record
//     keeps the lines on with a "Skip the new sod" note, the October pre-emergent bag is replaced by
//     the server's LESCO 24-0-11 line, and the banner's "Sod mowed twice and does not lift" tick
//     saves the rooted day and reads the holds again. Every rule and word is the server's
//     (lib/lawn-sod-sheet.js only reads them); what is logged is still whatever rows are selected.
//  4. Customer home (the pest sheet's three choices, preset to not home, full
//     access), then Tips from your tech (optional, one tip);
//  5. Blog post for the customer (optional, GATE_REPORT_BLOG_POST);
//  6. Treatment zone map (optional, a closed row that opens the tracer);
//  7. one Send and finish button. While it is off, its label says the one
//     thing missing: Add a photo, Confirm photos, Add the products applied.
//     The confirm it does itself (the photo
//     step's own handlers, same disabled rules); the rest wait on the tech.
// No Full form button, watering preview, findings picker or
// evidence review: the report prints its own watering instructions, and
// /complete takes a visit with none of them. The submit shares its frame,
// header, saved view, note, tip picker, amount rows, product picker and footer
// with the pest, Tree & Shrub and lawn re-service sheets (FastCompleteParts.jsx)
// and their /complete submit (hooks/useFastCompleteSubmit.js).
//
// Admin Dispatch mounts it. Every lawn visit type may open it. A recurring
// program visit starts with the plan's products on, amounts filled; any other
// visit starts with no products. The sheet sends no customer message of its
// own: completion runs the existing flow with the full form's default text
// flags.
//
// What blocks Complete is only what the server enforces, said in plain words:
//  - a CONFIRMED lawn assessment (photos, then Confirm photos); on a one-time
//    lawn visit only once a photo is added (photos are optional there);
//  - at least one product, a rule of this sheet (Add the products applied);
//  - the lawn area for a sprayed or spread product (the server refuses a
//    broadcast row without square feet; the planned row's own area, else the
//    property's saved lawn area);
//  - a Lawn length the server would refuse (only a typed one, outside 0.5 to 8 in).
// A product with no amount is noted, never blocked.
//
// The submit echoes the context back (GET /admin/dispatch/:id/lawn-fast/
// context): `expectedVisit` is the context's WHOLE `service` object,
// `lawnFast.visitType` its visit type, `lawnAssessmentId` the confirmed
// assessment. A visit the server calls ineligible (or 404/409 on the context)
// is handed to the parent once through `onFullForm`; the sheet shows a Full
// form button only when the server refused a saved attempt's retry there
// (HandoffHeldView).
import { atVisitRate, visitRateIn } from '../../lib/visit-rates';
import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import AdminLink from '../admin/AdminLink';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import CloseoutExtras from './CloseoutExtras';
import { ClockHeader, CustomerRequestStrip, DrivewayProgressStrip, HandoffAndMessages, HotspotMemoryStrip, StagedSheetBody, customerRequestFromContext, fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, hotspotMemoryFromContext, onSiteSinceOf, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck } from './FastCompleteSpeedParts';
import useTipBlogPairing from './useTipBlogPairing';
import useLawnFastDraft, { applyLawnProductDraft, readLawnFastDraft, serializeLawnProductEdits, useClearLawnDraftOnSave } from './useLawnFastDraft';
import { TreatmentZoneMapSection, treatKnownArea, useFlushClearsBeforeSubmit } from './LawnFastCloseoutParts';
import { initialCustomerHomeOf } from './SameDrivewayParts';
import VisitPhotoReview from './VisitPhotoReview';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { VoiceFillReview, useLawnVoiceFill, useNoteClip } from './FastCompleteVoiceFill';
import { OneBreathCloseoutStrip, useOneBreathCloseout } from './OneBreathCloseoutAssist';
import { rowsShowSpray } from '../../lib/spray-evidence';
import { reentryProductsOf } from '../../lib/fast-complete-wrap-up';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import lawnNamedWeeds from '@lawn-named-weeds';
import LawnAssessmentCompletionBlock from '../lawn/LawnAssessmentCompletionBlock';
import { useLawnTroubleAnchor } from './LawnTroubleAnchorStrip';
import CustomerInfoCard from '../visit/CustomerInfoCard';
import TechMowingDayCard from './TechMowingDayCard';
import { LAWN_FINDINGS_TYPE } from '../../lib/lawn-fast-complete';
import { detectServiceCategory } from '../../lib/service-colors';
import { LAWN_DEFAULT_AREAS, knownLawnArea } from '../../lib/lawn-completion';
import { normalizeApplicationMethod } from '@application-method';
import { defaultApplicationMethodForLine, isPerBasisUnit, resolveRatePrefill } from '../../lib/product-rate-prefill';
import {
  UNIT_CHOICES, hasAmount, measureUnit, productUnits, stockHolds,
} from '../../lib/fast-complete-products';
import { isMlUnit, submittedAmount } from '../../lib/measure-units';
import {
  AmountEntry, CLOSED_VISIT_STATUSES, Chip, ChoiceSection, CompleteFooter, FastCompleteFrame, MethodSection, OtherProductButton, useFastCompleteCloseGuard,
  RecoveredCompletion, RecoveryOnlyView, SavedView, VisitBody, TimeOnSite, TipSection, VisitNote, fittingChoices, methodChoicesOf, rateUnitForRecord, refusalWithoutContext, startMethodFor, submissionHolds,
  methodLabel, techTipsOf, unitLabel, useDictationSources, useProductPicker, useTipLibrary, visitChangedSinceSchedule, withFreshStock,
  SEND_LABEL,
} from './FastCompleteParts';
import LawnProductLine, { LawnSizeField } from './LawnProductLine';
import ProductsHead from './ProductsHead';
import { BlogPostSection, CollectPayment, CustomerHomeSection, DEFAULT_CUSTOMER_HOME, useBlogPostOffer } from './FastCompleteReport';
import TechTreatmentZoneModal from './TechTreatmentZoneModal';
import { useLawnOutlineReuseSkip } from './OptionalOutlineReuseBanner';
import { KnownTroubleAreas, PlaceAddButtons, PlaceControl } from './LawnSpotPlace';
import { HeldLines, SodBanner } from './LawnSodParts';
import { newSodOf, sodAddLook, sodLineOf, sodRowNote, sodWords, splitHeldPlanned } from '../../lib/lawn-sod-sheet';
import { grassWarningsForProduct } from '../../lib/lawn-product-grass-warnings';
import { surfactantSpotPlan, tankWarningsForRow } from '../../lib/lawn-tank-warnings';
import { convertAmount, gallonsDose, gallonsOf, joinMix, mixKeyOf, mixesOf, weedSpotAsk } from '../../lib/lawn-weed-gallons';
import WeedMixCard from './WeedMixCard';
import { atLawnSize, inUsageUnit, isWorkedOut, lawnAmountText, lawnRateText, lawnSizeWarnings, rateWorkedOut, visitLawnSqft } from '../../lib/lawn-sheet-rows';
import SpotTargetControl from './LawnSpotTarget';
import { spotTargetsOf, targetBodyFields } from '../../lib/lawn-spot-target';
import { knownPlacesOfType, troubleAreasOf, troubleTypeOfRow, withClearedTakeAll, withPlace } from '../../lib/lawn-trouble-places';
import PropertyServiceAreas from './PropertyServiceAreas';
import CallBridgeLink from '../admin/CallBridgeLink';
import { useCanAccessCalls } from '../../hooks/useStaffCallAccess';
import { directionsHref } from '../../lib/directionsHref';
import { useDictationOutcome } from '../../lib/dictationOutcome';
import { useAdminPortalShellClass } from './fieldPortal';
import { customerMessagesFromContext } from './CustomerMessages';
import { VisitDetailsAction } from './FastCompleteHeaderParts';
import CompleteServiceContactBlock, { visitCustomerId } from './CompleteServiceContactBlock';
import { Button, ActionFeedback, Input } from '../ui';
import '../../styles/tech-workflow.css';

// Mowing height the server accepts (turf_height_invalid outside it).
const MIN_HEIGHT_IN = 0.5;
const MAX_HEIGHT_IN = 8;

// THE table of what /complete requires per application method for a lawn
// product (complete-scheduled-service.js, the service_products loop):
//  - perimeter_spray: linear feet, areaUnit 'linear_ft' — OPTIONAL since 2026-10-22 (owner: "make feet optional");
//  - broadcast_spray, granular_broadcast: positive square feet, areaUnit 'sqft'
//    (requiresSqftForReportApplication on the lawn line, error area_sqft_required);
//  - every other method (spot_treatment, soil_drench, foliar_spray, bait_placement,
//    station_check, fog_ulv, trunk_injection, pin_stream): nothing.
// A row's method is normalized the way the server normalizes it, so a raw
// catalog value ("Broadcast", "perimeter band") lands on the same entry.
export const METHOD_REQUIREMENTS = {
  perimeter_spray: { unit: 'linear_ft', noun: 'linear feet' },
  broadcast_spray: { unit: 'sqft', noun: 'square feet' },
  granular_broadcast: { unit: 'sqft', noun: 'square feet' },
};
export const requirementOf = (row) => METHOD_REQUIREMENTS[normalizeApplicationMethod(row.method)] || null;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// Real WaveGuard member tiers (complete-scheduled-service.js isWaveGuardLawnCompletion).
const WAVEGUARD_TIERS = new Set(['Bronze', 'Silver', 'Gold', 'Platinum']);

// The completion text the full form posts by default (SchedulePage: send the
// text, ask for the review on its automatic timing, include the pay link).
const CUSTOMER_TEXT_FLAGS = { sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' };

// ── plain words for the server's refusals ───────────────────────────────────
// The shared submit hook sorts each failure (saved, correctable, retry,
// terminal) by status and code; these only replace the words the tech reads.
// The sheet has no Full form button, so none of them points to one.
const PROPERTY_CHECK_MESSAGE = 'We could not check this lawn assessment against this visit. Try again, or retake the photos and confirm again.';
const STOCK_LOCKOUT_MESSAGE = 'A product is out of stock. Update inventory, tap Check stock, then complete again.';
const PROPERTY_SCOPE_MESSAGE = 'This lawn check was made for a different property than this visit. Retake the photos, then analyze and confirm again.';
const NOT_ON_THIS_SHEET_MESSAGE = 'This visit cannot be completed on this sheet. Close it and tell the office.';
// A rejected copy this device could not clear (RefusalBlock), on a view with
// no form, and on a visit the sheet hands to the full form (HandoffHeldView).
const KEPT_REJECTED_COPY_NOTICE = 'This device could not clear its saved copy of this completion. Discard it here.';
const HANDOFF_REJECTED_COPY_NOTICE = 'This device could not clear its saved copy of this completion. Discard it here. The full form opens next.';
const REFUSAL_MESSAGES = {
  lawn_fast_disabled: 'The quick lawn sheet is off right now. Close it and tell the office.',
  lawn_fast_not_eligible: NOT_ON_THIS_SHEET_MESSAGE,
  visit_identity_changed: 'This visit changed since you opened it. Close it and open it again from the schedule.',
  lawn_fast_expected_visit_required: 'Close this sheet and open the visit again from the schedule. The sheet must confirm it is the same visit.',
  lawn_fast_assessment_required: 'Add the lawn photos and confirm them first.',
  lawn_assessment_unconfirmed: 'Confirm the lawn assessment, then tap Complete again.',
  completion_profile_lookup_failed: 'We could not check this visit type.',
  lawn_fast_visit_type_unavailable: 'We could not check this visit type.',
  lawn_fast_not_found: 'This visit was not found. Close the sheet and reload the schedule.',
  typed_findings_required: NOT_ON_THIS_SHEET_MESSAGE,
  area_sqft_required: 'The lawn area is missing for a sprayed or spread product. Tell the office.',
  property_service_area_changed: 'This property\u2019s lawn area changed. We reloaded it. Tap Complete again.',
  waveguard_inventory_lockout: STOCK_LOCKOUT_MESSAGE,
  tetrino_scout_evidence_required: 'Record the May target and current observations before using Tetrino.',
  tetrino_high_pressure_required: 'Record high current chinch pressure before using the high Tetrino rate.',
};

export function plainRefusalMessage(err) {
  if (err?.code === 'lawn_fast_assessment_required' && (err?.details?.reason === 'property_scope' || err?.reason === 'property_scope')) {
    return PROPERTY_SCOPE_MESSAGE;
  }
  return REFUSAL_MESSAGES[err?.code] || null;
}

// The request the submit hook uses: same call, but a refusal the server named
// carries the sheet's plain message (status and code stay, so the hook sorts it
// as it always does).
// A completion refused because the property's areas changed under the sheet
// (`property_service_area_changed`) also reads the areas again, once, through
// `onAreaChanged`, so the next tap sends the current version.
function runPlainRefusalCallbacks(err, onAreaChanged, onPlaceRefused) {
  if (err?.code === 'property_service_area_changed') onAreaChanged?.current?.();
  // GATE_LAWN_TROUBLE_AREAS: a place the limits close, or a take-all place that is no longer mapped, refreshes the place maps, so the chip closes without a reload.
  if (err?.code === 'lawn_place_limit' || err?.code === 'lawn_place_not_mapped') onPlaceRefused?.current?.(err);
}

function handleStagedPollFailure(res, onAreaChanged, onPlaceRefused) {
  const failedStaged = res?.staged?.status === 'failed' ? res.staged : null;
  if (!failedStaged?.result?.code) return res;
  const stagedErr = { ...failedStaged.result, status: failedStaged.resultStatus };
  const message = plainRefusalMessage(stagedErr);
  if (message) failedStaged.lastError = message;
  runPlainRefusalCallbacks(stagedErr, onAreaChanged, onPlaceRefused);
  return res;
}

function plainErrors(request, onAreaChanged, onPlaceRefused) {
  return async (path, options) => {
    try {
      const res = await request(path, options);
      return handleStagedPollFailure(res, onAreaChanged, onPlaceRefused);
    } catch (err) {
      const message = plainRefusalMessage(err);
      if (message && err) err.message = message;
      runPlainRefusalCallbacks(err, onAreaChanged, onPlaceRefused);
      throw err;
    }
  };
}

// ── context ─────────────────────────────────────────────────────────────────

// Reasons that are a failed read, not this visit's eligibility: a retry fixes them.
const RETRYABLE_REASONS = new Set(['profile_unavailable']);

const EMPTY_CONTEXT = {
  loading: true, loadError: '', blockedReason: '', handoff: false, visit: null, raw: null,
  visitType: null, turfHeightCapture: false, planned: [], addOns: [], addOnsMonth: null, plannedUnavailable: null, assessment: null, methods: [],
  findingsType: null, stockAdvisory: undefined, wrapUp: false, fastCompletePhase1: false, oneBreathCloseout: false, grassProductWarnings: null, spotRules: false, weedMix: null, treatmentGuide: false, recPrepare: false, lawnReportTies: false, lawnReportFacts: false, chinch: null, tetrinoScout: null, guidedProductIds: [], takeAllProductIds: [], group11HeldProductIds: [], troubleAreas: null, newSod: null,
};

// Why the live context can't be completed here, or '' when it can.
function blockedReasonFor(data, service) {
  const visit = data?.service || {};
  if (visitChangedSinceSchedule(visit, service) || serviceChangedSinceSchedule(visit, service)) return 'This visit changed since your schedule loaded. Close and reopen it from the schedule.';
  if (CLOSED_VISIT_STATUSES.has(String(visit.status || ''))) return `This visit is already ${visit.status}. Close and reopen it from the schedule.`;
  return '';
}

const plannedItemsOf = (data) => (Array.isArray(data?.plannedProducts?.items) ? data.plannedProducts.items.filter((item) => item?.productId) : []);
const addOnsOf = (data) => (Array.isArray(data?.plannedProducts?.addOns) ? data.plannedProducts.addOns.filter((item) => item?.productId) : []);
const grassProductWarningsOf = (data) => (data?.grassProductWarnings && Array.isArray(data.grassProductWarnings.rules) ? data.grassProductWarnings : null);
// The server's weed-spot decision (GATE_LAWN_SPOT_RULES), or null: an older or dark server sends none.
const weedMixOf = (data) => {
  const mix = data?.spotRules === true ? data?.plannedProducts?.weedMix : null;
  return mix && Array.isArray(mix.productIds) && Array.isArray(mix.groupProductIds) ? mix : null;
};
// The standing "Chinch bugs found at the edge of damage" offer (GATE_LAWN_TREATMENT_GUIDE): the add-on its tap opens
// (null when the limits leave nothing to add) and the line that says why, or null.
// GATE_LAWN_TROUBLE_AREAS: the same decision at each place of the lawn, `{ [placeId]: { item, note, unreadableIds } }`, or null.
const chinchByPlace = (chinch) => {
  if (!chinch?.byPlace || typeof chinch.byPlace !== 'object' || Array.isArray(chinch.byPlace)) return null;
  return Object.fromEntries(Object.entries(chinch.byPlace).map(([place, decision]) => [place, {
    item: decision?.item?.productId ? decision.item : null,
    note: decision?.note || null,
    unreadableIds: Array.isArray(decision?.unreadableIds) ? decision.unreadableIds : [],
    ...(Array.isArray(decision?.blockedIds) ? { blockedIds: decision.blockedIds } : {}),
    ...(Array.isArray(decision?.limitedIds) ? { limitedIds: decision.limitedIds } : {}),
    ...(decision?.limitMessages && typeof decision.limitMessages === 'object' && !Array.isArray(decision.limitMessages) ? { limitMessages: decision.limitMessages } : {}),
    ...(decision?.amountBlocked === true ? { amountBlocked: true } : {}),
  }]));
};
const chinchShape = (chinch) => {
  const item = chinch?.item?.productId ? chinch.item : null;
  const rungIds = Array.isArray(chinch?.rungIds) ? chinch.rungIds : [];
  const unreadableIds = Array.isArray(chinch?.unreadableIds) ? chinch.unreadableIds : [];
  // The rungs a limit that was READ closed, and of those the ones whose own limit closes them (limitClosedIds).
  const blockedIds = Array.isArray(chinch?.blockedIds) ? chinch.blockedIds : [];
  const limited = Array.isArray(chinch?.limitedIds) ? { limitedIds: chinch.limitedIds } : {};
  const byPlace = chinchByPlace(chinch);
  const chinchOnlyIds = Array.isArray(chinch?.chinchOnlyIds) ? chinch.chinchOnlyIds : null;
  // Each limited rung's own words (an interval says how long to wait), for its warning when the guide's answer is not there.
  const messages = chinch?.limitMessages && typeof chinch.limitMessages === 'object' && !Array.isArray(chinch.limitMessages) ? { limitMessages: chinch.limitMessages } : {};
  return item || chinch?.note ? { item, note: chinch.note || null, rungIds, unreadableIds, blockedIds, ...limited, ...messages, ...(byPlace ? { byPlace } : {}), ...(chinchOnlyIds ? { chinchOnlyIds } : {}) } : null;
};
const chinchOf = (data) => chinchShape(data?.treatmentGuide === true ? data?.plannedProducts?.chinch : null);
const tetrinoScoutOf = (data) => data?.plannedProducts?.tetrinoScout?.offered === true ? data.plannedProducts.tetrinoScout : null;
const assessmentOf = (data) => (data?.assessment && typeof data.assessment === 'object' ? data.assessment : { exists: false, id: null, confirmed: false });

const LOAD_ERROR = 'Couldn’t load this visit. Try again.';
// The tick saved, but the holds could not be read again.
// New-sod capability signal: this sheet understands the context's `newSod`, so the server may hold products back,
// add the swap bag and offer the rooted tick. Sent on the context reads that feed the holds and on the tick. A context read
// without it is the legacy context, so the sheet then has no holds to show.
const SOD_AWARE = 'sodAware=1';
const SOD_BUSY_MESSAGE = 'Checking the new sod holds. Wait a moment.';
const SOD_RECORD_STALE_CODES = ['sod_record_changed', 'sod_not_this_home'];
const SOD_UNSURE_MESSAGE = 'The sheet could not confirm the save. Tap the box again.';
const SOD_REOPEN_MESSAGE = 'Saved. The sheet could not reload the holds. Close this visit and open it again.';
// The parts of the context that come from the visit's plan: the re-read after the rooted tick replaces them together.
const PLAN_CONTEXT_FIELDS = ['planned', 'addOns', 'addOnsMonth', 'plannedUnavailable', 'weedMix', 'chinch', 'tetrinoScout', 'guidedProductIds', 'takeAllProductIds', 'group11HeldProductIds', 'troubleAreas'];
// A context re-read the sheet can rebuild from: the visit still takes this sheet, the plan was read, the sod record was checked.
const sodRereadUsable = (next) => !!next && !next.loadError && !next.handoff && !next.blockedReason && !next.plannedUnavailable && !next.newSod?.unavailable;
const SOD_REREAD_MESSAGE = 'Saved. The sheet could not reload the holds. Tap the box again.';

// What each entry of the context's `readFailures` means for the sheet:
//  - billing_mode: the visit type could not be read (`visitType: 'unknown'`). No
//    submit can succeed (503 while the read fails, visit_identity_changed once it
//    recovers), so it is a retryable load failure and the form is not shown.
//  - assessment: the latest assessment could not be read. Advisory: the photo step
//    looks the assessment up itself, and the server checks it again at submit.
//  - assessment_property_check: the context marks any confirmed assessment
//    unusable (`unusableReason: 'property_check_failed'`); the sheet will not send
//    it and asks for a retake.
//  - planned_products: the planned list is empty and `plannedProductsUnavailable`
//    says so; the sheet shows a note and the technician adds what was applied.
//  - photo_status and turf_height_flag: advisory only, and the sheet shows neither.
//  - new_sod: the home's sod record could not be read; the context then carries `newSod: { unavailable }` and the
//    banner says so (never silently no holds).
//  - trouble_areas (the known areas could not be read: the line says so) and trouble_area_limits (what a limit closes
//    at a place could not be read: no place is shown closed, and /complete judges the place); neither holds the sheet.
// Every other failure is a thrown read (HTTP 500) and is a load error already.
function visitTypeUnreadable(data) {
  const failures = Array.isArray(data?.readFailures) ? data.readFailures : [];
  return !data?.visitType || data.visitType === 'unknown' || failures.includes('billing_mode');
}

// `findingsType` decides the one-time lawn sheet (photos optional, typed findings sent), from the context ONLY.
// null means "no typed findings" (a recurring visit) and is a real answer; the
// KEY being absent (`'findingsType' in data` is false) means an older server
// during a deploy, and the sheet cannot decide, so the visit is handed over.
// `stockAdvisory`, when the context carries it, wins over the schedule row.
const findingsTypeUndecidable = (data) => !('findingsType' in data)
  || (data.findingsType !== null && data.findingsType !== LAWN_FINDINGS_TYPE);
const optionalContextFields = (raw) => {
  const data = raw || {};
  const planned = data.plannedProducts || {};
  const guideOn = data.treatmentGuide === true;
  return {
    findingsType: data.findingsType ?? null,
    stockAdvisory: typeof data.stockAdvisory === 'boolean' ? data.stockAdvisory : undefined,
    wrapUp: data.wrapUp === true,
    grassProductWarnings: grassProductWarningsOf(data),
    spotRules: data.spotRules === true,
    weedMix: weedMixOf(data),
    treatmentGuide: guideOn,
    recPrepare: data.recPrepare === true,
    lawnReportTies: data.lawnReportTies === true,
    lawnReportFacts: data.lawnReportFacts === true,
    chinch: chinchOf(data),
    tetrinoScout: tetrinoScoutOf(data),
    guidedProductIds: guideOn && Array.isArray(planned.guidedProductIds) ? planned.guidedProductIds : [],
    troubleAreas: troubleAreasOf(data),
    takeAllProductIds: guideOn && Array.isArray(planned.takeAllProductIds) ? planned.takeAllProductIds : [],
    group11HeldProductIds: Array.isArray(planned.group11HeldProductIds) ? planned.group11HeldProductIds : [],
    newSod: newSodOf(data),
    fastCompletePhase1: fastCompletePhase1FromContext(data),
    oneBreathCloseout: data.oneBreathCloseout === true,
    lastTechHandoff: handoffFromContext(data),
    hotspotMemory: hotspotMemoryFromContext(data),
    customerRequest: customerRequestFromContext(data),
    customerMessages: customerMessagesFromContext(data),
    onSiteAt: data.onSiteAt || null,
    fieldFindingContext: fieldFindingContextFromContext(data),
    undoSend: undoSendFromContext(data),
    hasCurrentTreatmentZone: data.hasCurrentTreatmentZone === true,
    hasPriorTreatmentZone: data.hasPriorTreatmentZone === true,
    reusableOutline: data.reusableOutline || null,
    mowDayCapture: data.mowDayCapture === true,
    ...treatmentAddonsContextFrom(data),
  };
};

const sameText = (a, b) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
// The visit's service type or catalog service differs from the row the tech
// tapped (the office changed it since the schedule loaded). A routed value that
// is absent gives no verdict, as the shared property check does.
function serviceChangedSinceSchedule(visit, service) {
  const type = service?.routedServiceType;
  const catalog = service?.routedCatalogServiceId;
  return !!((type != null && visit?.serviceType != null && !sameText(type, visit.serviceType))
    || (catalog != null && visit?.catalogServiceId != null && String(catalog) !== String(visit.catalogServiceId)));
}

function contextFrom(data, service) {
  if (data?.eligible !== true && RETRYABLE_REASONS.has(data?.reason)) {
    return { ...EMPTY_CONTEXT, loading: false, loadError: LOAD_ERROR };
  }
  const blockedReason = blockedReasonFor(data, service);
  // The server says this visit does not use the quick sheet: the parent opens the full form.
  if (data?.eligible !== true && !blockedReason) return { ...EMPTY_CONTEXT, loading: false, handoff: true };
  // An older server that does not say the findings type: hand over, never guess.
  if (!blockedReason && data?.eligible === true && findingsTypeUndecidable(data)) return { ...EMPTY_CONTEXT, loading: false, handoff: true };
  if (!blockedReason && visitTypeUnreadable(data)) return { ...EMPTY_CONTEXT, loading: false, loadError: LOAD_ERROR };
  return {
    loading: false,
    loadError: '',
    blockedReason,
    handoff: false,
    visit: data?.service || {},
    // The context's whole `service` object, echoed back as `expectedVisit`.
    raw: data?.service || null,
    visitType: data?.visitType ?? null,
    turfHeightCapture: data?.turfHeightCapture === true,
    planned: plannedItemsOf(data),
    // The plan's opt-in products for this window, and the visit's month (1-12).
    addOns: addOnsOf(data),
    addOnsMonth: Number(data?.plannedProducts?.month) || null,
    plannedUnavailable: data?.plannedProductsUnavailable || null,
    assessment: assessmentOf(data),
    // The methods a row may take (the server's list; the common three when it has none).
    methods: methodChoicesOf(data),
    ...optionalContextFields(data),
    // The closed lists of a spot fungicide / insecticide row's target (lib/lawn-spot-target.js).
    spotTargets: spotTargetsOf(data),
  };
}

function useLawnFastContext({ base, request, service }) {
  const [ctx, setCtx] = useState(EMPTY_CONTEXT);
  // Bumped by Try again: the same read, run once more.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setCtx(EMPTY_CONTEXT);
    request(`${base}/lawn-fast/context?${SOD_AWARE}`)
      .then((data) => { if (active) setCtx(contextFrom(data, service)); })
      .catch((err) => {
        if (!active) return;
        // 404 (gate off, visit gone) and 409: handed to the parent, as it always was.
        if (err?.status === 404 || err?.status === 409) setCtx({ ...EMPTY_CONTEXT, loading: false, handoff: true });
        else setCtx({ ...EMPTY_CONTEXT, loading: false, loadError: err?.message || 'Failed to load this visit' });
      });
    return () => { active = false; };
  }, [base, request, attempt, service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...ctx, retry };
}

// The Weed spots decision the guide read fresh (the plan and the limits are read again after
// Confirm): the object, null when the month has no weed group, or undefined when the answer carries
// none (then the context's stands).
function freshWeedMix(data) {
  if (data.weedMix === null) return null;
  const mix = data.weedMix;
  return mix && Array.isArray(mix.productIds) && Array.isArray(mix.groupProductIds) ? mix : undefined;
}

// GATE_LAWN_TROUBLE_AREAS: after /complete refused a place (refreshKey > 0) the reads name the spot products on the sheet, so the server reads
// their per-place limits too (a Search-added product outside the month's recipe is not in the opening seed). Nothing is added to any
// other request, so a sheet that was never refused sends exactly what it always did.
const searchedIdsQuery = (refreshKey, idsRef, lead) => (refreshKey && idsRef?.current?.length ? `${lead}productIds=${idsRef.current.join(',')}` : '');
const chinchNymphsQuery = (confirmed) => (confirmed ? '&confirmedChinchNymphs=1' : '');
// The note's dictation outcome tracker. FastCompleteLawnSheet owns it because the form is gone by the time the visit is saved.
const NoteOutcomeContext = createContext(null);
const ChinchNymphsContext = createContext({ confirmed: false, setConfirmed: null, month: null });
function ChinchNymphsProvider({ month, children }) {
  const [confirmed, setConfirmed] = useState(false);
  const value = useMemo(() => ({ confirmed, setConfirmed, month }), [confirmed, month]);
  return <ChinchNymphsContext.Provider value={value}>{children}</ChinchNymphsContext.Provider>;
}

// GATE_LAWN_TROUBLE_AREAS: what the guide's read found closed at each place, `{ [productId]: { [place]: message } }` (an empty entry =
// open everywhere), or undefined when the answer carries none (then the context's map stands).
const freshPlaceTypes = (data) => (data.placeBlockedTypes && typeof data.placeBlockedTypes === 'object' && !Array.isArray(data.placeBlockedTypes) ? data.placeBlockedTypes : undefined);
// The products a yearly limit that was READ closes, `{ [lowercase productId]: the limit's own words }`: a warning, never a block
// (owner 2026-10-30). An older server sends none.
const freshLimitWarned = (data) => (data.limitWarned && typeof data.limitWarned === 'object' && !Array.isArray(data.limitWarned)
  ? Object.fromEntries(Object.entries(data.limitWarned).filter(([, message]) => typeof message === 'string').map(([id, message]) => [id.toLowerCase(), message]))
  : {});
const freshPlaceBlocked = (data) => (data.placeBlocked && typeof data.placeBlocked === 'object' && !Array.isArray(data.placeBlocked) ? data.placeBlocked : undefined);

// The standing chinch tap's decision the guide read fresh (the limits are read again after Confirm):
// the offer, null when there is nothing to offer or say, or undefined when the answer carries none.
function freshChinch(data) {
  return 'chinch' in data ? chinchShape(data.chinch) : undefined;
}

// The ONE chinch decision the standing entry follows (the card is the guide's own): the guide's
// fresh one once it has read, so a cap reached since the sheet opened, or a failed fresh limit read,
// is never overruled by the context's older offer of Arena.
const effectiveChinch = (guide, ctx) => (guide && guide.chinch !== undefined ? guide.chinch : ctx.chinch);

// The ONE Weed spots decision the sheet follows: the guide's fresh one once it has read, else the
// context's from when the sheet opened. The weed entry, the weed card, the search exclusion, the
// surfactant note and the area exemptions all read this, so two offers never show.
const effectiveWeedMix = (guide, ctx) => (guide && guide.weedMix !== undefined ? guide.weedMix : ctx.weedMix);

// The treatment guide's cards (GATE_LAWN_TREATMENT_GUIDE) for the CONFIRMED assessment: read from
// the server each time a confirmed assessment appears, dropped when a retake clears it.
// `status`: 'idle' (no confirmed assessment, or the guide is off), 'pending' (asked, not answered),
// 'answered' (`guide` = { assessmentId, cards, weedMix, chinch }) or 'failed' (the read failed or
// the answer was malformed: the sheet then follows the context's decisions, as without a guide).
const GUIDE_KINDS = ['weeds', 'fungus', 'chinch', 'caterpillars', 'dry_spots'];
// GATE_LAWN_TROUBLE_AREAS: a weeds or chinch card can carry a decision per place (`byPlace`: { [placeId]: { productIds, items, note } }),
// and then owns every product any place takes.
const cardPlaceEntries = (card) => (card.byPlace && typeof card.byPlace === 'object' ? Object.entries(card.byPlace).filter(([, entry]) => Array.isArray(entry?.items) && entry.items.length) : []);
const cardAllIds = (card) => [...card.productIds, ...cardPlaceEntries(card).flatMap(([, entry]) => entry.items.map((item) => item.productId))];
const guideCardOk = (card) => !!card && GUIDE_KINDS.includes(card.kind) && typeof card.title === 'string' && Array.isArray(card.productIds) && Array.isArray(card.items);
const guideMatches = (state, assessmentId, planKey, nymphs) => state.for === assessmentId && state.plan === planKey && state.nymphs === nymphs;
// `planKey` counts the plan re-reads the sheet rebuilt from (the rooted tick): an answer read for an earlier plan is never kept.
// `weeds` are the weed keys the technician's note names (never its words). A changed set reads the guide again behind the
// answer on screen, so typing never puts the sheet on hold; an answer for other weeds keeps every card but the weed one.
function useTreatmentGuide({ base, request, enabled, assessmentId, refreshKey = 0, planKey = 0, idsRef = null, weeds = '' }) {
  const { confirmed: confirmedChinchNymphs } = useContext(ChinchNymphsContext);
  const [state, setState] = useState({ for: null, status: 'idle', guide: null, nymphs: false });
  useEffect(() => {
    // No confirmed assessment (a retake, or the guide is off): an answer held for an earlier one is dropped, so it can never come back.
    if (!enabled || !assessmentId) { setState((prev) => (prev.for === null ? prev : { for: null, status: 'idle', guide: null, nymphs: false })); return undefined; }
    let active = true;
    // A failed read keeps the answer the sheet has ONLY while that answer belongs to this same confirmed assessment, plan, and nymph confirmation;
    // for a new one it is a failed read like any other (the sheet then follows the context's opening values).
    const failed = () => setState((prev) => (prev.status === 'answered' && guideMatches(prev, assessmentId, planKey, confirmedChinchNymphs) ? prev : { for: assessmentId, status: 'failed', guide: null, plan: planKey, nymphs: confirmedChinchNymphs }));
    request(`${base}/lawn-fast/treatment-guide?assessmentId=${encodeURIComponent(assessmentId)}${searchedIdsQuery(refreshKey, idsRef, '&')}${chinchNymphsQuery(confirmedChinchNymphs)}${weeds ? `&weeds=${weeds}` : ''}`)
      .then((data) => {
        if (!active) return;
        if (data?.v === 1 && Array.isArray(data.cards)) {
          setState({ for: assessmentId, status: 'answered', weeds, plan: planKey, nymphs: confirmedChinchNymphs, guide: { assessmentId, takeAllProductIds: Array.isArray(data.takeAllProductIds) ? data.takeAllProductIds : undefined, placeBlocked: freshPlaceBlocked(data), placeBlockedTypes: freshPlaceTypes(data), cards: data.cards.filter(guideCardOk), weedMix: freshWeedMix(data), chinch: freshChinch(data), blockedProductIds: Array.isArray(data.blockedProductIds) ? data.blockedProductIds : [], limitWarned: freshLimitWarned(data), unreadableProductIds: Array.isArray(data.unreadableProductIds) ? data.unreadableProductIds : [], unreadableNote: typeof data.unreadableNote === 'string' ? data.unreadableNote : '' } });
        } else failed();
      })
      .catch(() => { if (active) failed(); });
    return () => { active = false; };
  }, [base, request, enabled, assessmentId, refreshKey, planKey, confirmedChinchNymphs, weeds]);
  const guide = useMemo(() => (state.guide && state.weeds !== weeds ? { ...state.guide, noteUnread: true, cards: state.guide.cards.filter((card) => card.kind !== 'weeds') } : state.guide), [state, weeds]);
  if (!enabled || !assessmentId) return { guide: null, status: 'idle' };
  // An answer for an earlier plan or nymph confirmation is not shown while the new read is on its way: the guide is pending until it settles.
  return guideMatches(state, assessmentId, planKey, confirmedChinchNymphs) ? { guide, status: state.status } : { guide: null, status: 'pending' };
}

// GATE_LAWN_REC_PREPARE (the context's `recPrepare`; report speed plan step 4, owner 2026-11-19): once the sheet can be
// completed, name the products on it to the server, so the completion's lawn recommendation call runs before the Complete
// tap. The server keeps the answer in memory and the completion uses it only when the saved visit has the same notes and
// products; else it makes the call itself, as it always did. Sent again when the product list changes, each time after
// the list has stood still for PREPARE_SETTLE_MS, and never while the sheet is locked (a completion is being sent). A
// failed request shows nothing: only the head start is lost.
const PREPARE_SETTLE_MS = 1500;
function usePrepareRecommendations({ base, request, ctx, missingReason, locked, assessmentId, rows }) {
  const productIds = useMemo(() => [...new Set(rows.map((row) => String(row.productId).toLowerCase()))].sort().join(','), [rows]);
  const on = ctx.recPrepare && !missingReason && !locked && !!assessmentId;
  useEffect(() => {
    if (!on) return undefined;
    const timer = setTimeout(() => {
      request(`${base}/lawn-fast/prepare-recommendations`, { method: 'POST', body: JSON.stringify({ assessmentId, productIds: productIds ? productIds.split(',') : [] }) }).catch(() => {});
    }, PREPARE_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [base, request, on, assessmentId, productIds]);
}

// The guide's cards and the tech's checks on them; a new assessment starts with nothing checked.
function useTreatmentGuideState({ base, request, enabled, assessmentId, photosSkipped, unusable, refreshKey, planKey, idsRef, weeds }) {
  const { guide, status: read } = useTreatmentGuide({ base, request, enabled, assessmentId: unusable ? null : assessmentId, refreshKey, planKey, idsRef, weeds });
  // With no photos there is no guide to wait for: the context's own decisions stand, as when its read fails.
  const status = photosSkipped ? 'failed' : read;
  const [checkedState, setCheckedState] = useState({ for: null, map: {} });
  const forId = guide?.assessmentId ?? null;
  const onGuideCheck = useCallback((kind, value) => setCheckedState((prev) => ({
    for: forId, map: { ...(prev.for === forId ? prev.map : {}), [kind]: value },
  })), [forId]);
  // The guide-governed taps wait for the answer (or for the read to fail, then the context's
  // decisions stand, as without a guide). Off for a visit without a guide.
  const locked = enabled && status !== 'answered' && status !== 'failed';
  return { guide, status, locked, guideChecks: checkedState.for === forId ? checkedState.map : {}, onGuideCheck };
}

// The note under a take-all fungicide row (it is added from the search only).
const TAKE_ALL_ROW_NOTE = 'Take-all fungicide is for mapped take-all areas only.';
// Under the row: the unreadable-limit warning first (when the limit read failed), then the take-all note.
function takeAllRowNote(gov, productId) {
  const id = String(productId).toLowerCase();
  if (!gov.takeAll.has(id)) return null;
  return [gov.unreadable.has(id) ? gov.unreadableNote : '', TAKE_ALL_ROW_NOTE].filter(Boolean).join(' ');
}

const lowerIds = (ids) => (ids || []).filter(Boolean).map((id) => String(id).toLowerCase());

// The products a visible guide card owns or holds: out of the generic add-ons list and the search,
// so the card's check is the only way in. A dismissed card releases its product ("looked and
// decided"); a held product (take-all, no trouble area on file) has no dismiss and stays out of the
// list; the search alone still reaches it (guideGovernance: takeAll).
function cardOwnedIds(guide, checks) {
  return lowerIds((guide?.cards || []).filter((card) => checks[card.kind] !== 'none')
    .flatMap((card) => [...cardAllIds(card), ...(card.heldProductIds || []), ...card.items.map((item) => item.productId)]));
}

// What the guide governs for this visit, and what the LATEST decision does with it. A product that belongs
// to a guide-governed kind (the weed group, the chinch rungs, and the month's fungicide, caterpillar and
// dry-spot picks) is SUGGESTED only if the latest decision offers it, but it is never refused: owner
// 2026-11-26, "everything should only be warned, never blocked from using, for now". A held product is
// reachable from the search and its row carries HELD_ROW_NOTE. The entry or card the latest decision offers
// adds the program's own row; the search adds a plain row of any governed product (owner 2026-10-09). A yearly limit is a warning, never a block
// (owner 2026-10-30): a product at a limit is offered, kept on the sheet, and carries `limitWarned` words. The latest
// decision is the fresh guide answer, or, when the read failed, the context's own decisions.
//   governed  every such product            offered  what the latest decision lets onto the sheet
//   hidden    kept out of the add-ons list (every governed product that is not released to the
//             generic list)                   locked   no decision yet: the taps wait
//   searchable  what the search lists of the governed products (searchReach)
//   waiting   before the decision is in: the governed products less the Group 11 holds; the search lists
//             them held with CONFIRM_FIRST (no tap), so the tech sees the product and waits for the guide
// A pick is RELEASED to the generic list when nothing blocked or holds it and no visible card owns
// it: a clean answer with no finding for it ("the technician can still treat what he sees"), or a
// card he dismissed. A blocked pick (a city hold or the Group 11 hold) never is; a pick at a limit is.
// A product whose limit read FAILED is UNREADABLE, not blocked: its entry or card offers nothing (we
// cannot vouch for it), but it is released to the search (and, for a pick, the list) and a row of it
// is neither dropped nor holds Complete, because the sheet has no Full form control: hiding it would
// leave no way to record a real application. Completion records the visit and flags it to the office.
const NO_GOVERNANCE = { enabled: false, locked: false, governed: new Set(), offered: new Set(), hidden: new Set(), searchable: new Set(), waiting: new Set(), held: new Set(), takeAll: new Set(), unreadable: new Set(), unreadableNote: '', limitWarned: new Map(), weedOffered: new Set(), chinchOffered: new Set() };

// Unreadable: what the guide reports (the answer), or what the context's decisions say (a failed read).
function unreadableIds({ guide, weedMix, chinch, weedGroup }) {
  return [
    ...lowerIds(guide?.unreadableProductIds),
    // The mix is withheld as a whole; the members not read as forbidding are released.
    ...(weedMix?.mode === 'unavailable' ? weedGroup.filter((id) => !lowerIds(weedMix.blockedIds).includes(id)) : []),
    // GATE_LAWN_TROUBLE_AREAS: a member whose limit could not be read at ANY place is released too, whatever the top-level mode.
    ...lowerIds(weedMix?.unreadableIds),
    ...lowerIds(chinch?.unreadableIds),
  ];
}

// The month's take-all fungicide ids (the fresh guide's, else the context's) and the ones the search may
// reach: once the decision is in, every one of them. A held one (the Group 11 hold) carries HELD_ROW_NOTE:
// owner 2026-11-26, "everything should only be warned, never blocked from using, for now".
function takeAllReach({ ctx, guide, settled }) {
  const takeAll = lowerIds(guide?.takeAllProductIds ?? ctx.takeAllProductIds);
  return { takeAll, searchOnly: settled ? takeAll : [] };
}

// The governed ids kept out of the add-ons list: not released to the generic list, or a card owns
// them; a take-all product the search may reach is not.
function hiddenIds({ governed, searchOnly, free, unreadable, owned }) {
  return governed.filter((id) => !searchOnly.includes(id) && ((!free.includes(id) && !unreadable.includes(id)) || owned.includes(id)));
}

// The products of one decision (the weed mix, the chinch ladder) whose OWN limit was READ: `key` names the decision's list of them.
// With places (GATE_LAWN_TROUBLE_AREAS) the limits are judged at each place, so a product is limit-closed only when every place
// closes it: one open place keeps it unwarned, and the row's own place control and /complete judge the place.
function ownLimitIds(decision, key) {
  if (!decision) return [];
  const places = Object.values(decision.byPlace || {});
  if (!places.length) return lowerIds(decision[key]);
  const lists = places.map((place) => lowerIds(place?.[key]));
  return lists[0].filter((id) => lists.every((list) => list.includes(id)));
}

// A yearly limit is a WARNING, never a block (owner 2026-10-30, and the 09-28 ruling for every product_limits row): the weed-group
// and chinch products whose own limit was read (the weed decision's blockedIds; the chinch decision's limitedIds, or blockedIds from a
// server that sends none) stay in the search and on the sheet, with the limit's words. A product an entry merely does not add (a member
// beside the replacement, the surfactant in the heat, a clean rung behind a held one) is not limit-closed, and neither is one whose
// limit could not be read.
const LIMIT_WARNING_FALLBACK = 'A yearly limit is reached for this product.';
function limitClosedIds({ weedMix, chinch }) {
  const unreadable = lowerIds([
    ...(weedMix?.unreadableIds || []), ...(chinch?.unreadableIds || []),
    ...Object.values(chinch?.byPlace || {}).flatMap((place) => place?.unreadableIds || []),
  ]);
  const chinchKey = chinch && (Array.isArray(chinch.limitedIds) || Object.values(chinch.byPlace || {}).some((place) => Array.isArray(place?.limitedIds))) ? 'limitedIds' : 'blockedIds';
  return [...ownLimitIds(weedMix, 'blockedIds'), ...ownLimitIds(chinch, chinchKey)].filter((id) => !unreadable.includes(id));
}

// What the sheet says about a product a limit closes, `Map<lowercase id, words>`: the fresh answer's own words first, else the line above.
// The decisions' own words (limitMessages) stand in when there is no answer, so the guide being off still warns.
function limitWarnings({ guide, weedMix, chinch }) {
  const words = new Map(Object.entries(guide?.limitWarned || {}).map(([id, message]) => [id.toLowerCase(), message]));
  const decided = new Map(Object.entries({ ...(weedMix?.limitMessages || {}), ...(chinch?.limitMessages || {}) }).map(([id, message]) => [id.toLowerCase(), message]));
  for (const id of limitClosedIds({ weedMix, chinch })) if (!words.has(id)) words.set(id, decided.get(id) || LIMIT_WARNING_FALLBACK);
  return words;
}

// The line under a row of a product a yearly limit closes. The sheet still completes; the closeout tells the office.
const LIMIT_WARNING_TAIL = 'You can still complete. The office gets an alert.';
const limitRowNote = (gov, productId) => {
  const words = gov.limitWarned.get(String(productId).toLowerCase());
  return words ? `${words} ${LIMIT_WARNING_TAIL}` : '';
};

// Every lawn product is in the search (owner 2026-10-09): once the decision is in, the search reaches every governed product,
// whether or not an entry or a card also offers it. A limit never blocks (owner 2026-10-30), and neither does a hold (owner
// 2026-11-26, "everything should only be warned, never blocked from using, for now"): a blocked pick (a city hold, the Group 11
// hold, a label prohibition) and a product a check-only card holds are listed, and the row carries HELD_ROW_NOTE. The row it
// opens is a plain row; the entry and the card still add the program's own rows. They are still never suggested.
function searchReach({ governed, settled }) {
  return settled ? governed : [];
}

// The products the latest decision holds (never suggested), lower-case: their rows carry HELD_ROW_NOTE.
const HELD_ROW_NOTE = 'Not suggested for this lawn today. You can still use it and complete; the visit record keeps it.';
// A row also carries it when the latest decision no longer offers it (isStaleGuideRow); the row stays.
const heldRowNote = (gov, row) => (gov.held?.has(String(row.productId).toLowerCase()) || (gov.enabled && !gov.locked && isStaleGuideRow(row, gov)) ? HELD_ROW_NOTE : '');

function guideGovernance({ ctx, guide, status, checks }) {
  if (!ctx.treatmentGuide) {
    // The guide is off: no cards, no decision. The Group 11 rows the plan passed over stay off the add-ons list but are in the
    // search with HELD_ROW_NOTE (owner 2026-11-26: a warning, never a block).
    const held = new Set(lowerIds(ctx.group11HeldProductIds));
    // A capped weed or chinch product is in the search with the guide off too; the context's own decisions give its warning.
    const limitWarned = limitWarnings({ guide: null, weedMix: ctx.weedMix, chinch: ctx.chinch });
    if (!held.size && !limitWarned.size) return NO_GOVERNANCE;
    return { ...NO_GOVERNANCE, limitWarned, ...(held.size ? { governed: held, hidden: held, searchable: held, offered: held, held } : {}) };
  }
  const answered = status === 'answered' && !!guide;
  const settled = answered || status === 'failed';
  const fresh = answered ? guide : null;
  const cards = fresh?.cards || [];
  const weedMix = effectiveWeedMix(guide, ctx);
  const chinch = effectiveChinch(guide, ctx);
  const picks = lowerIds(ctx.guidedProductIds);
  // With places (GATE_LAWN_TROUBLE_AREAS) a decision is made at each place: a product offered at any place is offered.
  const chinchItem = lowerIds([chinch?.item?.productId, ...Object.values(chinch?.byPlace || {}).map((decision) => decision.item?.productId)]);
  const weedOffered = lowerIds([weedMix, ...Object.values(weedMix?.byPlace || {})]
    .filter((decision) => decision && ['lead', 'replacement'].includes(decision.mode)).flatMap((decision) => decision.productIds || []));
  // Before the guide answers, and when its read failed, the context's Group 11 rows stand as blocked; a fresh answer carries its own blocked list.
  const blocked = lowerIds(answered ? guide.blockedProductIds : ctx.group11HeldProductIds);
  const cardIds = lowerIds(cards.flatMap((card) => [...cardAllIds(card), ...card.items.map((item) => item.productId)]));
  const chinchCardIds = lowerIds(cards.filter((card) => card.kind === 'chinch').flatMap((card) => cardAllIds(card)));
  const weedGroup = lowerIds(weedMix?.groupProductIds);
  // Unreadable: what the guide reports (the answer), or what the context's decisions say (a failed read).
  const unreadable = settled ? unreadableIds({ guide: fresh, weedMix, chinch, weedGroup }) : [];
  // Take-all fungicide (preventive on mapped areas only, never curative on an unmapped lawn): never
  // released to the plain list, and no tap offers it. Once the decision is in, it is reachable by the
  // search alone, the deliberate way to record it for a known mapped lawn, unless a limit that was READ
  // forbids it. The row it opens carries TAKE_ALL_ROW_NOTE.
  const { takeAll, searchOnly } = takeAllReach({ ctx, guide: fresh, settled });
  // Held from the generic list: a check-only card's product, and every take-all product.
  const cardHeld = lowerIds(cards.flatMap((card) => card.heldProductIds || []));
  const held = [...cardHeld, ...takeAll];
  const free = settled ? picks.filter((id) => !blocked.includes(id) && !held.includes(id)) : [];
  const owned = cardOwnedIds(fresh, checks);
  const governed = [...picks, ...takeAll, ...weedGroup, ...lowerIds(chinch?.rungIds), ...chinchItem];
  // A take-all product the search may reach stays reachable whatever a check-only card holds.
  // The answer's blocked list judges the picks only: for the weed group and the chinch rungs it follows one place and the entry's mode.
  const entryIds = [...weedGroup, ...lowerIds(chinch?.rungIds)];
  const blockedPicks = blocked.filter((id) => !entryIds.includes(id));
  const searchable = [...searchReach({ governed, settled }), ...searchOnly];
  return {
    enabled: true,
    locked: !settled,
    governed: new Set(governed),
    offered: new Set([...weedOffered, ...chinchItem, ...cardIds, ...free, ...unreadable, ...searchOnly, ...searchable]),
    // Hidden from the add-ons list; a take-all product reachable by the search is not.
    hidden: new Set(hiddenIds({ governed, searchOnly, free, unreadable, owned })),
    // What the search lists of the governed products (searchReach).
    searchable: new Set(searchable),
    // Before the decision: what the search lists held, waiting for the guide.
    waiting: new Set(settled ? [] : governed),
    // Never suggested, but usable from the search with HELD_ROW_NOTE (owner 2026-11-26).
    held: new Set(settled ? [...blockedPicks, ...cardHeld] : []),
    takeAll: new Set(takeAll),
    unreadable: new Set(unreadable),
    unreadableNote: answered ? guide.unreadableNote : '',
    // Closed only by a yearly limit that was read: a warning. Offered, never removed, never a hold on Complete.
    limitWarned: limitWarnings({ guide: fresh, weedMix, chinch }),
    weedOffered: new Set(weedOffered),
    chinchOffered: new Set([...chinchItem, ...chinchCardIds]),
  };
}

// A row on the sheet the latest decision does not offer: a governed product it does not offer, or a row an entry
// (weeds, chinch) opened that its entry no longer offers. Owner 2026-11-26, "everything should only be warned, never
// blocked from using, for now": such a row is never dropped and never holds Complete (the visit record keeps what was
// applied); it carries HELD_ROW_NOTE. Whatever the tech chose stays on the sheet.
function isStaleGuideRow(row, gov) {
  const id = String(row.productId).toLowerCase();
  // An unreadable product cannot be called forbidden, and a yearly limit has its own warning: neither is a held row.
  if (gov.unreadable.has(id) || gov.limitWarned.has(id)) return false;
  return (gov.governed.has(id) && !gov.offered.has(id))
    || (row.guided === 'weeds' && !gov.weedOffered.has(id))
    || (row.guided === 'chinch' && !gov.chinchOffered.has(id));
}

// The governance of the latest decision. It only ever judges: no row is dropped when a new decision replaces an earlier
// one (answered to answered, answered to failed, failed to answered, after a retake); a row the new decision does not
// offer keeps its place and carries the held warning (heldRowNote). The taps were locked until the first decision came.
function useGuideGovernance({ ctx, guide, status, checks }) {
  const gov = useMemo(() => guideGovernance({ ctx, guide, status, checks }), [ctx, guide, status, checks]);
  return { gov };
}

// Complete is held only while the guide is still reading (the rows are judged against its answer). A governed row the
// latest decision does not offer only warns (isStaleGuideRow).
function guideHoldReason({ gov, status }) {
  if (!gov.enabled) return '';
  return status === 'pending' ? 'Wait for the lawn guide to finish.' : '';
}

// ── products ────────────────────────────────────────────────────────────────

// The plan's quantity as the row starts: the plan's own measure and amount
// when the plan gave one in a unit the row's measures know, else the product's own measure with an empty box.
function plannedSeed(planned, own) {
  const amount = Number(planned?.amount);
  const dimension = measureUnit(planned?.amountUnit, own.dimension)
    ? own.dimension
    : Object.keys(UNIT_CHOICES).find((name) => measureUnit(planned?.amountUnit, name));
  if (!dimension || !(amount > 0)) return { dimension: own.dimension, amount: '', unit: own.unit };
  return { dimension, amount, unit: measureUnit(planned.amountUnit, dimension) };
}

// The plan's own rate (ratePer1000 in rateUnit), in the record's spelling of
// a unit /complete accepts ("fl oz" is sent as fl_oz); null when the plan
// carries none, or one the record refuses (mL, percent_solution).
function plannedRate(planned) {
  const unit = planned && Number(planned.ratePer1000) > 0 ? rateUnitForRecord(planned.rateUnit) : null;
  return unit ? { rate: Number(planned.ratePer1000), unit } : null;
}

// A row for a catalog product. `planned` carries the plan's amount, unit and
// method (a planned row's, or a tapped protocol add-on's plan item); an added
// product has none and starts on its own default method.
// The guide card or entry that opened a row (weeds, chinch, fungus, caterpillars, dry_spots), or
// null; and the plan's notes for the product (a watering hold, a distance), which the row shows.
// A tapped add-on's list line is short (method and rate); the plan's longer words for it, the
// substitution and the protocol line, show on the row once it is added (protocolNote).
const protocolNoteOf = (planned) => [planned?.substituteFor ? `In place of ${planned.substituteFor}` : '', planned?.line || ''].filter(Boolean).join(' · ');
const guideRowFields = (planned, guided, added = false) => ({
  guided: guided || null,
  gateNotes: planned?.gateNotes || [],
  ...(added && planned ? { protocolNote: protocolNoteOf(planned) } : {}),
});

function productRow(product, { planned: plan = null, added = false, weedGroup = false, guided, spotRules = false, visitId }) {
  // At the rate this visit's mix sheet was slid to.
  const planned = atVisitRate(plan, visitId, product.id);
  const rawMethod = startMethodFor(product, planned?.applicationMethod || defaultApplicationMethodForLine(product, 'lawn'));
  // Held the way the server reads it, so the requirements table finds it.
  const method = normalizeApplicationMethod(rawMethod) || rawMethod;
  // Under the spot rules a spot row never holds the plan's quantity: it is figured from the plan's
  // estimate of the spot area, and the tech's own area figures the amount instead.
  const spotRow = spotRules && normalizeApplicationMethod(method) === 'spot_treatment';
  const seeded = plannedSeed(spotRow ? { ...planned, amount: null } : planned, productUnits(product, { method }));
  return {
    product,
    productId: product.id,
    visitId,
    name: product.name,
    added,
    planned: !!planned,
    // A protocol add-on the tech tapped: seeded from its plan item like a
    // planned row, labelled for where it came from.
    fromProtocol: added && !!planned,
    // One of a weed mix's rows: the mix's key (mixKeyOf). They share one card, its gallons and its places.
    weedGroup,
    ...guideRowFields(planned, guided, added),
    // GATE_LAWN_TROUBLE_AREAS: how the row was opened (a guide card or a tech tap) and the place the opening tap named.
    method,
    dimension: seeded.dimension,
    totalAmount: seeded.amount,
    amountUnit: seeded.unit,
    fromPlan: seeded.amount !== '',
    // Nobody types a rate on this sheet: an untouched planned row sends the
    // plan's exactly as the plan gave it, and the first change to the row's
    // amount or amount unit (rateChanged) drops it.
    planRate: plannedRate(planned),
    // The plan item's rate as the server sent it, for a spot row's figuring (figuringRate).
    plannedRatePer1000: planned && Number(planned.ratePer1000) > 0 ? Number(planned.ratePer1000) : null,
    plannedRateUnit: planned?.rateUnit || null,
    ...plannedSurfactantFields(planned),
    rateChanged: false,
    // The plan's method and the square feet it gives at that method, if any:
    // the plan's area stands only while the row is on the plan's method.
    plannedMethod: planned ? method : null,
    plannedSqft: planned && Number(planned.treatedSqft) > 0 && (!planned.areaUnit || planned.areaUnit === 'sqft') ? Number(planned.treatedSqft) : null,
  };
}

// The rate a row records: the plan's, for a planned row nobody has changed;
// the rate a figured amount was figured FROM (derivedRate, the catalog's per
// 1,000 sq ft in its base unit), so the application's rate
// is on the record for the annual-limit checks; and nothing else (no typed
// rate, no recomputing: a nutrient rate such as lb N cannot be got back from
// the product amount). Typed amounts, changed planned rows, plans with no rate
// and units /complete does not accept all record none.
// A figured amount's own rate comes first: a planned row the plan gave a rate
// but no quantity for is figured from the catalog, and records THAT rate, never
// the plan's beside an amount the plan did not give.
// The plan's rate rides only a planned row on the plan's own method whose
// amount nobody changed: a method changed and changed back is the plan's
// method again (Codex #5993 r8).
// A weed spot row has no area, so no rate per 1,000 sq ft is known for it: only the surfactant's per-gallon rate is recorded.
const rateOf = (row) => row.derivedRate || (!isWeedSpot(row) && onPlannedMethod(row) && !row.rateChanged ? row.planRate : null);

// Every lawn visit treats the whole lawn (owner 2026-10-04), so nobody types an
// area. /complete still requires square feet for a sprayed or spread row. Two
// figures, kept apart:
//  - the WHOLE-LAWN area: the visit property's known lawn area, measured or
//    estimated (knownLawnArea of the property-areas read, the full form's own
//    rule). The lawn-fast context carries no whole-lawn field (its planned
//    items hold only each product's own area), and a planned product's area is
//    NOT it: the plan engine multiplies the lawn size by a per-product area
//    factor (a spot treatment is a fraction of the lawn);
//  - a planned product's OWN area (`plannedSqft`): that row's area, and only that
//    row's.
// A row submits its own area, else the whole-lawn area, else none (the sheet then
// says so and never invents one). An added product has no area of its own, so it
// takes the whole-lawn area. Linear feet (perimeter) are never known here.
//
// The property areas follow the full form's lifecycle (SchedulePage:
// propertyAreasRefreshing / propertyAreasSettledFor, read by the shared
// PropertyServiceAreas): Complete waits for the first answer, and after a
// completion is refused as `property_service_area_changed` it waits for a FRESH
// version. A failed refresh keeps the hold (PropertyServiceAreas shows the error
// with Retry); it never turns into "no area, go ahead" with the stale fence gone.
function usePropertyAreaLifecycle() {
  const [data, setData] = useState(null);
  const [refreshToken, setRefreshToken] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [failed, setFailed] = useState(false);
  const [settled, setSettled] = useState(false);
  const onMeasurements = useCallback((result) => {
    setData(result);
    if (result) { setRefreshing(false); setFailed(false); setSettled(true); }
  }, []);
  const onUnavailable = useCallback(({ failed: readFailed = false } = {}) => {
    setSettled(true);
    setFailed(readFailed);
    if (!readFailed) setRefreshing(false);
  }, []);
  const refresh = useCallback(() => { setRefreshing(true); setFailed(false); setRefreshToken((n) => n + 1); }, []);
  return {
    data, refreshToken, refreshing, failed, settled, onMeasurements, onUnavailable, refresh,
    wholeLawn: Number(knownLawnArea(data?.areas?.lawn)) || null,
    blocked: refreshing || !settled,
  };
}
// A planned row on the plan's own method. Moved to another method, the plan's
// area no longer describes where it goes down: a spot area is not a broadcast's
// whole lawn, and a broadcast area is not a spot's (Codex #5993 r6, r7).
const onPlannedMethod = (row) => row.planned && row.method === row.plannedMethod;
const areaOf = (row, wholeLawn) => {
  const requirement = requirementOf(row);
  if (requirement?.unit !== 'sqft') return null;
  return (onPlannedMethod(row) && row.plannedSqft) || wholeLawn || null;
};

// The amount a row is figured at when nobody typed one and the plan gave none
// (owner 2026-10-05: a fast complete never asks the tech to work this out):
// the catalog's rate per 1,000 sq ft times the area the row goes down on, in the rate's own
// unit (spoons for a small liquid dose, as every seeded amount).
// The area is the one the row submits (its sqft method's); a planned spot row
// goes down on the plan's own area. No area, a per-basis rate (per gallon, per
// acre, per spot), a rate in mL or a rate in another measure than the row's
// figures nothing, and the box stays empty. Returns { amount, unit, note } or
// null; `note` is the working, read under the box.

// The rate a row is figured at, { rate, base } (base = the rate's own unit
// before any "/"), or null when there is none the sheet can figure from: the
// catalog's. A per-basis rate (per gallon, per acre, per spot) or one in mL
// figures nothing.
function figuringRate(row) {
  // A spot row under the spot rules figures from the rate the program approved (the server
  // sends it on the plan item when the plan gave none); only a row whose protocol line has
  // none falls back to the catalog's. A unit the row cannot express still figures nothing.
  const program = (row.spotRule || row.sodSwap) && onPlannedMethod(row) && row.plannedRatePer1000 ? { rate: row.plannedRatePer1000, rateUnit: row.plannedRateUnit } : null;
  const source = program || resolveRatePrefill(row.product, { applicationMethod: row.method, serviceLine: 'lawn' });
  // The rate it was mixed at on this visit comes before the catalog's, for a product the plan does not have too.
  const rate = visitRateIn(row.visitId, row.productId, source?.rateUnit) || Number(source?.rate);
  const rateUnit = String(source?.rateUnit || '').trim();
  if (!(rate > 0) || !rateUnit || isPerBasisUnit(rateUnit) || isMlUnit(rateUnit)) return null;
  // The base in the record's own spelling ("fl oz" and "fl_oz" are one unit;
  // shared/rate-units.json spells it fl_oz), so the figured rate is sendable.
  const base = rateUnit.split('/')[0].trim().toLowerCase().replace(/\s+/g, '_');
  return { rate, base };
}

// The area a row is figured on: the one it submits for a sqft method; a
// planned spot row's own plan area while it is on the plan's method; else
// none, so a planned row moved to spot treatment figures nothing from the old
// plan area.
// A spot row under the spot rules is figured on the area the tech set for it (spotArea) and on
// no other: the plan's own spot estimate figures nothing there.
const figuringArea = (row, lawnSqft) => {
  if (row.spotRule) return row.spotArea > 0 ? row.spotArea : null;
  return requirementOf(row)?.unit === 'sqft' ? areaOf(row, lawnSqft) : (onPlannedMethod(row) ? row.plannedSqft : null);
};

function derivedSurfactantAmount(row, area) {
  const plan = surfactantSpotPlan(row);
  if (!plan || row.dimension !== 'liquid') return null;
  const gallons = (area / 1000) * plan.carrier;
  const inFlOz = plan.flOzPerGal * gallons;
  const shown = row.unitPicked
    ? { amount: convertAmount(inFlOz, 'fl_oz', row.amountUnit, row.dimension), unit: row.amountUnit }
    : { amount: inFlOz, unit: 'fl_oz' };
  if (shown.amount == null) return null;
  const places = shown.unit === 'fl_oz' || shown.unit === 'gal' ? 1000 : 100;
  const amount = Math.round(shown.amount * places) / places;
  if (!(amount > 0)) return null;
  return {
    amount,
    unit: shown.unit,
    rate: { rate: plan.flOzPerGal, unit: 'fl_oz/gal' },
    note: `${plan.flOzPerGal} fl oz/gal (${plan.label}) · ${Math.round(gallons * 100) / 100} gal for ${area.toLocaleString('en-US')} sq ft`,
  };
}

function derivedAmount(row, lawnSqft) {
  if (row.amountPicked || row.fromPlan) return null;
  const area = figuringArea(row, lawnSqft);
  if (!(area > 0)) return null;
  const surfactant = derivedSurfactantAmount(row, area);
  if (surfactant) return surfactant;
  const figured = row.spotExempt ? null : figuringRate(row);
  if (!figured) return null;
  const { rate, base } = figured;
  const unit = measureUnit(base, row.dimension);
  if (!unit) return null;
  // In the unit the tech picked for the row (unitPicked), else the rate's own.
  // Rounded ONCE, after that conversion, to
  // the precision the record keeps for the unit (three decimals for fl oz and
  // gal, as submittedAmount sends them; two for spoons and dry weights): a
  // two-decimal pre-round in fl oz would zero a tiny dose (0.004 fl oz) and
  // the record would disagree with the box. A spot-rule row's dry dose also
  // keeps three (0.028 oz per 1,000 sq ft on 100 sq ft is 0.003 oz, and
  // service_products.total_amount holds three); every other row is as before.
  const inBase = rate * (area / 1000);
  const shown = row.unitPicked
    ? { amount: convertAmount(inBase, unit, row.amountUnit, row.dimension), unit: row.amountUnit }
    : { amount: inBase, unit };
  if (shown.amount == null) return null;
  const places = THREE_DECIMAL_UNITS.has(shown.unit) || (row.spotRule && !SPOON_UNITS.has(shown.unit)) ? 1000 : 100;
  const amount = Math.round(shown.amount * places) / places;
  if (!(amount > 0)) return null;
  return {
    amount,
    unit: shown.unit,
    // The rate on the record, in its base unit (the plan's own shape).
    rate: rateUnitForRecord(base) ? { rate, unit: rateUnitForRecord(base) } : null,
    note: `${rate} ${unitLabel(base)} per 1,000 sq ft × ${area.toLocaleString('en-US')} sq ft`,
  };
}

const isWeedSpot = (row) => !!row.weedGroup && !!row.spotRule;
const SPOT_AREA_LABEL = 'Area sprayed (sq ft), if you know it';

const THREE_DECIMAL_UNITS = new Set(['fl_oz', 'gal']);
const SPOON_UNITS = new Set(['tsp', 'tbsp']);
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const positiveNumber = (value) => (Number(value) > 0 ? Number(value) : null);
const plannedSurfactantFields = (planned) => ({
  plannedConcentrationPct: positiveNumber(planned?.concentrationPct),
  plannedCarrierGalPer1000: positiveNumber(planned?.carrierGalPer1000),
});

// The spot rules for one row (the context's `spotRules`, owner 2026-10-08): a row whose
// method is spot treatment carries the area the tech set for it (`spotSqft`; a weed-mix row is
// measured in gallons and has none) and nothing else: a plan's estimate of
// a spot area is not the area treated. `spotExempt` marks a weed-mix member whose rate is not per area, which
// needs no area. Any other row, and every row without the rules, passes through untouched.
function withSpotArea(row, { spotRules, weedMix }) {
  if (!spotRules || normalizeApplicationMethod(row.method) !== 'spot_treatment') return row;
  const typed = row.weedGroup ? null : positiveNumber(row.spotSqft);
  return {
    ...row,
    // The plan's own quantity for a spot row is figured from its estimate of the spot area. Only an
    // amount the tech entered stands (amountEntered, kept in the stored row): anything else in the
    // box is the plan's, under whatever unit, and is dropped; the tech's area figures the amount.
    ...(row.amountEntered ? {} : { totalAmount: '', fromPlan: false }),
    spotRule: true,
    spotArea: typed || null,
    spotExempt: !!weedMix?.noAreaProductIds?.some((id) => sameId(id, row.productId)),
  };
}

// GATE_LAWN_TROUBLE_AREAS: every spot row (the ones withSpotArea marked) also carries its place: the tech's tap (a weed
// mix's rows are tapped together, and judged as one set), else the lawn's single known trouble area of its type, with the places the yearly limits
// close for it. See lib/lawn-trouble-places.js.
// The places a take-all row from the guide card may go on: the card's own mapped places, else the lawn's known take-all areas.
const takeAllPlacesOf = (guide, areas) => new Set(((guide?.cards || []).find((card) => Array.isArray(card.allowedPlaces))?.allowedPlaces) || (areas?.known || []).filter((area) => area.type === 'take_all').map((area) => area.place));

function withSpotPlaces(rows, { areas, weedMix, chinch, takeAll, takeAllPlaces }) {
  return rows.map((row) => (row.spotRule
    ? withPlace(row, { areas, chosen: row.pickedPlaces, weedMix, chinch, weedRows: rows.filter((other) => isWeedSpot(other) && other.weedGroup === row.weedGroup), takeAll, takeAllPlaces })
    : row));
}

// A row as the sheet reads, checks and sends it: its figured amount in place
// of an empty box. The tech's own entry and the plan's quantity pass through.
function withDerivedAmount(row, lawnSqft) {
  if (isWeedSpot(row) && row.amountEntered) return row;
  const derived = isWeedSpot(row) ? gallonsDose(row) : derivedAmount(row, lawnSqft);
  return derived ? { ...row, totalAmount: derived.amount, amountUnit: derived.unit, derivedNote: derived.note, derivedRate: derived.rate } : row;
}

// One id, one planned product, however the plan lists it: the FIRST entry wins
// (the full form's lawnPlanSelections keeps the first too). Ids compare
// lower-case, as the server lowercases them. The rendered rows and the skipped
// list both come from this, so they can never disagree.
export function uniquePlanned(items) {
  const seen = new Set();
  return (items || []).filter((item) => {
    const id = String(item?.productId || '').toLowerCase();
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

// The rows of the given planned items, as a fresh sheet builds them (plan quantity, method, area).
// The server's swap bag line (LESCO 24-0-11 in place of the pre-emergent bag) carries its own rate and reason: `sodSwap`.
function rowsForPlanned(items, ctx, catalog) {
  const byId = new Map((catalog || []).map((product) => [String(product.id).toLowerCase(), product]));
  return items.map((item) => ({
    ...productRow(
      byId.get(String(item.productId).toLowerCase()) || { id: item.productId, name: item.name || 'Planned product' },
      { planned: item, spotRules: !!ctx.spotRules, visitId: ctx.visit?.id },
    ),
    sodSwap: item.sodSwap || null,
  }));
}

// A line a new-sod hold covers is not pre-selected (it is listed under "Held for new sod").
const plannedRows = (ctx, catalog) => rowsForPlanned(splitHeldPlanned(uniquePlanned(ctx.planned), ctx.newSod).start, ctx, catalog);

function withVoiceAmountFlags(row, patch) {
  const hasAmt = patch ? ('totalAmount' in patch && patch.totalAmount !== '' && patch.totalAmount != null) : (row.totalAmount !== '' && row.totalAmount != null);
  return hasAmt ? { ...row, ...(patch || {}), fromPlan: false, rateChanged: true, amountPicked: true, amountEntered: true } : { ...row, ...(patch || {}), fromPlan: false };
}

function useProductRows(ctx, catalog, initialDraft = null) {
  const initialProductEdits = initialDraft?.productEdits || null;
  const spotRules = !!ctx.spotRules;
  const visitId = ctx.visit?.id;
  // The products the technician added, removed or changed himself this session (a later re-read of the holds leaves his choice alone).
  const touched = useRef(new Set());
  const baselineIds = useRef([]);
  const [rows, setRows] = useState(() => {
    const base = plannedRows(ctx, catalog);
    baselineIds.current = base.map((r) => r.productId);
    return applyLawnProductDraft(base, initialProductEdits, {
      catalog,
      // A weed mix row needs its plan item again: the program rate and the water it goes down in work out the ounces.
      buildAddedRow: (product, saved) => ({ ...productRow(product, { added: true, planned: (saved.weedGroup && ctx.addOns?.find((item) => sameId(item.productId, product.id))) || null, weedGroup: saved.weedGroup, guided: saved.guided, spotRules, visitId }), troubleSource: saved.troubleSource || null }),
      touchedSet: touched.current,
    });
  });
  const updateRow = useCallback((productId, patch) => {
    touched.current.add(String(productId).toLowerCase());
    setRows((prev) => prev.map((row) => {
      if (row.productId !== productId) return row;
      // A unit change on a row whose amount is figured (nothing typed, no plan
      // quantity) keeps the figure: the row remembers the unit (unitPicked) and
      // derivedAmount figures in it. Only a typed number is the tech's amount.
      const unitOnly = 'amountUnit' in patch && !('totalAmount' in patch) && !row.amountPicked && !row.fromPlan;
      if (unitOnly) return { ...row, amountUnit: patch.amountUnit, unitPicked: true };
      // A row moved ONTO spot treatment under the spot rules drops the plan's quantity it still
      // holds, as a row created on it never had one (productRow).
      const toSpot = spotRules && row.fromPlan && !('totalAmount' in patch) && 'method' in patch && normalizeApplicationMethod(patch.method) === 'spot_treatment';
      if (toSpot) return { ...row, ...patch, totalAmount: '', fromPlan: false };
      return {
        ...row,
        ...patch,
        // An amount the tech changed is no longer the plan's, and the plan's
        // rate no longer describes the row.
        ...('totalAmount' in patch || 'amountUnit' in patch ? { fromPlan: false, rateChanged: true } : {}),
        // The tech typed (or dictated) this row's amount: the one amount a spot-rule row keeps.
        ...('totalAmount' in patch ? { amountEntered: patch.totalAmount !== '' && patch.totalAmount != null } : {}),
      };
    }));
  }, [spotRules]);
  const addProduct = useCallback((product, { planned = null, weedGroup = false, guided, source = null, place = '', sprayed = null } = {}) => {
    touched.current.add(String(product.id).toLowerCase());
    // GATE_LAWN_TROUBLE_AREAS: how the row was opened (a guide card or a tech tap) and the place the opening tap named.
    setRows((prev) => (prev.some((row) => row.productId === product.id) ? prev : joinMix(prev, {
      ...productRow(product, { added: true, planned, weedGroup, guided, spotRules, visitId }), troubleSource: source, ...(place ? { pickedPlaces: [place] } : {}), ...sprayed,
    })));
  }, [spotRules, visitId]);
  const removeRow = useCallback((productId) => {
    touched.current.add(String(productId).toLowerCase());
    setRows((prev) => prev.filter((row) => row.productId !== productId));
  }, []);
  // The rows after the holds were read again (the rooted tick). `start` is what a FRESH sheet would start
  // with now: the refreshed plan's lines the refreshed holds do not keep off. A row the technician has not touched follows it:
  // it leaves when the refreshed plan or holds no longer start with it, it takes the refreshed plan's quantity, and a released
  // line comes back. A product he added, removed or changed himself stays as he left it.
  const reconcilePlanned = useCallback((start) => {
    const lower = (id) => String(id).toLowerCase();
    const fresh = new Map(start.map((item) => [lower(item.productId), item]));
    setRows((prev) => {
      const mine = (row) => touched.current.has(lower(row.productId)) || row.added;
      const kept = prev.filter((row) => mine(row) || fresh.has(lower(row.productId)))
        .map((row) => (mine(row) ? row : rowsForPlanned([fresh.get(lower(row.productId))], ctx, catalog)[0]));
      const here = new Set(kept.map((row) => lower(row.productId)));
      const back = start.filter((item) => !here.has(lower(item.productId)) && !touched.current.has(lower(item.productId)));
      return [...kept, ...rowsForPlanned(back, ctx, catalog)];
    });
  }, [ctx, catalog]);
  // A product taken off, back as it was.
  const putBack = useCallback((row) => setRows((prev) => (prev.some((other) => sameId(other.productId, row.productId)) ? prev : [...prev, row])), []);
  const removeRows = useCallback((ids) => setRows((prev) => prev.filter((row) => !ids.includes(row.productId))), []);
  // May Tetrino is recalculated by the server after the technician records the
  // scouting evidence. Replace only that server-owned row; preserve every
  // other product edit on the sheet.
  const applyScoutPlan = useCallback((planned) => {
    const tetrinoId = String(planned?.productId || ctx.tetrinoScout?.productId || '').toLowerCase();
    if (!tetrinoId) return;
    setRows((prev) => {
      const without = prev.filter((row) => String(row.productId).toLowerCase() !== tetrinoId);
      return planned ? [...without, ...rowsForPlanned([planned], ctx, catalog)] : without;
    });
  }, [ctx, catalog]);
  // A fresh stock read changes each row's stock on hand, nothing the tech set.
  const applyStock = useCallback((fresh) => {
    setRows((prev) => prev.map((row) => ({ ...row, product: withFreshStock(row.product, fresh) })));
  }, []);
  const makeRow = useCallback((product) => productRow(product, { added: true, spotRules }), [spotRules]);
  const applyVoiceFill = useCallback((added, patches) => {
    setRows((prev) => {
      const patched = prev.map((row) => (patches[String(row.productId)] ? withVoiceAmountFlags(row, patches[String(row.productId)]) : row));
      const existing = new Set(patched.map((row) => String(row.productId)));
      return [...patched, ...added.filter((row) => !existing.has(String(row.productId))).map((row) => withVoiceAmountFlags(row, null))];
    });
  }, []);
  const productEdits = serializeLawnProductEdits(rows, baselineIds.current, touched.current);
  return { rows, productEdits, updateRow, addProduct, removeRow, putBack, removeRows, applyStock, reconcilePlanned, applyScoutPlan, makeRow, applyVoiceFill };
}

// ── what is missing, and the body ───────────────────────────────────────────

// The three reasons that read as the button's own label (owner 2026-10-04, updated 2026-12-04).
export const ADD_PHOTO = 'Add Front photo';
export const CONFIRM_ASSESSMENT = 'Confirm photos';
// The full form's own wording for a visit with no product (SchedulePage).
export const ADD_PRODUCTS = 'Products applied required';
const LABEL_REASONS = new Set([ADD_PHOTO, CONFIRM_ASSESSMENT, ADD_PRODUCTS]);

const unusableMessage = (reason) => (reason === 'property_check_failed' ? PROPERTY_CHECK_MESSAGE : PROPERTY_SCOPE_MESSAGE);
// Optional: only a typed length outside the server's range holds Complete.
const heightProblem = (height) => height != null && !(height >= MIN_HEIGHT_IN && height <= MAX_HEIGHT_IN);

// What the bottom button does while its label is a photo-step the block can do:
// the block's handle runs the step, and the block's own report (`progress`)
// says whether the step may run now. While it analyzes or confirms the button
// shows the in-flow button's busy text and is off. Anything else (a dictation
// still running, the products, a typed value out of range) is no action: the
// button keeps its label and stays off, as before.
// What the footer button is right now. While a step the bar can do stands (and no
// submit failed or awaits a retry) the button IS that step: its label and click,
// with no reason held against it; a busy step shows its busy text as the disabled
// button's label. Otherwise it is Complete, held by the reason as before.
function footerFor({ barAction, missingReason, submission, submit }) {
  const complete = { missingReason, reasonInButton: LABEL_REASONS.has(missingReason), label: SEND_LABEL, onSubmit: submit };
  if (!barAction || !missingReason || submission.failure || submission.retryPending) return complete;
  if (barAction.disabled) return { ...complete, missingReason: barAction.label, reasonInButton: true };
  // The bar's own step (Confirm photos), not the completion: never relabelled as a save.
  return { missingReason: null, reasonInButton: false, label: barAction.label, onSubmit: barAction.onClick, isAction: true };
}

function barActionFor({ missingReason, dictationPending, progress, block }) {
  if (dictationPending) return null;
  if (progress.confirming) return { label: 'Confirming...', disabled: true };
  if (missingReason !== CONFIRM_ASSESSMENT) return null;
  return { label: missingReason, disabled: !progress.canConfirm, onClick: () => block.current?.confirm() };
}

// A place of a row (its first by default), in the closed list's own words (the label rides the row's chips; the id is the fallback).
const areaLabelOf = (row, id = row.place) => row.placeLabels?.[id] || id;

// A yearly limit is a warning, never a block (owner 2026-10-30): one line per product, in the limit's own words (which open with the
// product's name), above the Complete button. A spray on several places names each place the limit warns at ("Front, Back"); places
// with different words get a line each. The completion records the application and the office is told.
function limitWarningsOf(rows) {
  const lines = [];
  for (const row of rows.filter((other) => other.placeRule && other.placeWarnings?.length)) {
    const lead = `${row.name}:`;
    const byWords = new Map();
    for (const { place, text } of row.placeWarnings) {
      const message = String(text).trim();
      const words = message.startsWith(lead) ? message.slice(lead.length).trim() : message;
      byWords.set(words, [...(byWords.get(words) || []), row.placeLabels?.[place] || place]);
    }
    for (const [words, labels] of byWords) lines.push(`${row.name}, ${labels.join(', ')}: ${words} ${LIMIT_WARNING_TAIL}`);
  }
  return [...new Set(lines)];
}

// A place the maps do not take for a row (a take-all card row on an unmapped place) is a warning too (owner 2026-11-26): one line
// per row, naming the places picked, above the Complete button. The visit keeps the place the tech recorded.
const HELD_PLACE_TAIL = 'You can still complete. The visit record keeps the place.';
const TETRINO_WARNING_TAIL = 'You can still complete.';
// Tetrino above this rate (fl oz per 1,000 sq ft) is the high rate: it wants high current chinch pressure on the record.
const TETRINO_HIGH_RATE = 0.367;
// The rate the row will be recorded at (fl oz per 1,000 sq ft): the plan's own, else the typed amount (read in fl oz) over the area the
// body submits (a spot row's own area, else the whole-lawn one), else 0.
const FL_OZ_PER_GAL = 128;
function tetrinoRateOf(row, lawnSqft) {
  if (!row) return 0;
  const planned = Number(rateOf(row)?.rate);
  if (planned > 0) return planned;
  const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
  const flOz = { fl_oz: Number(totalAmount), gal: Number(totalAmount) * FL_OZ_PER_GAL }[amountUnit];
  const area = row.spotRule && row.spotArea > 0 ? row.spotArea : areaOf(row, lawnSqft);
  return hasAmount(row) && flOz > 0 && area > 0 ? (flOz / area) * 1000 : 0;
}
// The May scout warnings above the Complete button: the record is missing, the recorded decision's product is not on the sheet, or
// the high rate is on the sheet without high chinch pressure recorded. None holds Complete (owner 2026-11-26).
function tetrinoWarningsOf({ scout, decision, recorded, onSheet, rows, lawnSqft }) {
  if (!scout) return [];
  const lines = [];
  if (!recorded) lines.push('Record the May insect scouting decision.');
  else if (decision.target !== 'none' && !onSheet) lines.push('Update the plan with the recorded Tetrino decision.');
  const row = rows.find((other) => sameId(other.productId, scout.productId));
  // A scout-only decision does not cover an application: Tetrino on the sheet beside it is flagged, and still recorded.
  if (recorded && decision.target === 'none' && row) lines.push('The recorded scout-only decision does not cover Tetrino. Record what you found, or take Tetrino off.');
  const highRate = tetrinoRateOf(row, lawnSqft) > TETRINO_HIGH_RATE;
  const highPressure = recorded && decision.target === 'chinch' && String(decision.currentObservations || '').trim() && decision.pressure === 'high';
  if (highRate && !highPressure) lines.push('The high Tetrino rate needs high current chinch pressure recorded on this visit.');
  return lines.map((line) => `${line} ${TETRINO_WARNING_TAIL}`);
}
function heldPlaceWarningsOf(rows) {
  const lines = [];
  for (const row of rows.filter((other) => other.placeRule && other.placeBlock)) {
    const labels = (row.places || []).filter((id) => row.placeHolds?.[id]).map((id) => areaLabelOf(row, id));
    lines.push(`${row.name}, ${labels.join(', ')}: ${row.placeBlock} ${HELD_PLACE_TAIL}`);
  }
  return [...new Set(lines)];
}

// The server flags a visit whose planned products are ALL held by the new sod; only then may the
// sheet complete with no product (the server re-derives it at completion). Everything else Complete asks for still applies.
const noProductOkOf = (newSod) => newSod?.noProductAllowed === true && typeof newSod.noProductNote === 'string' && !!newSod.noProductNote;
// With no product on the sheet in that state the record says why, in the server's own sentence, after the technician's note.
const noProductNoteJoined = (note, rows, newSod) => {
  const text = String(note ?? '').trim();
  if (rows.length || !noProductOkOf(newSod)) return text;
  return text.includes(newSod.noProductNote) ? text : [text, newSod.noProductNote].filter(Boolean).join(' ');
};

const spotAsk = (row) => {
  const amountAsk = `Enter the amount used for ${row.name}.`;
  return isWeedSpot(row) ? weedSpotAsk(row, amountAsk) : amountAsk;
};

const placeAsk = (row) => `Pick where on the lawn ${isWeedSpot(row) ? 'the weed spray' : row.name} went.`;

function missingRequirement({ sodWait = '', tetrinoBusy, noProductOk = false, form, rows, guideHold, lawnSqft, areaHold, gaugeHeightIn, photosReady, missingPhotoLabel, photosSkipped, assessed, assessmentId, assessmentReady, ctx, unusable, dictationPending, stockRow }) {
  // A method that needs an area needs a positive one, from the plan.
  const missingSpot = rows.find((row) => row.spotRule && !row.spotExempt && !(row.spotArea > 0) && !hasAmount(row));
  // GATE_LAWN_TROUBLE_AREAS: a spot row names its place. A missing place holds Complete; a place the maps do not take (a take-all
  // card row on an unmapped place) and a yearly limit are warnings on the footer (heldPlaceWarningsOf, limitWarningsOf).
  const missingPlace = rows.find((row) => row.placeRule && !row.places?.length);
  const [, reason = ''] = [
    // The rooted tick is being saved, or the holds could not be read again after it.
    [sodWait, sodWait],
    // A recorded clip still being taken or transcribed would miss the save.
    [dictationPending, 'Finish dictating before you complete.'],
    // The scout decision is saving and the plan is being read again: Complete would send the old rows.
    [tetrinoBusy, 'Wait for the scout decision to save.'],
    [assessmentReady === false, 'Wait for the lawn check to finish.'],
    [unusable, unusableMessage(ctx.assessment?.unusableReason)],
    [!photosSkipped && !assessmentId && !assessed && !photosReady, missingPhotoLabel],
    [!photosSkipped && !assessmentId, CONFIRM_ASSESSMENT],
    // The server says the new sod holds every planned product, so an empty list is honest.
    [!rows.length && !noProductOk, ADD_PRODUCTS],
    // The guide is still reading.
    [guideHold, guideHold],
    [areaHold, areaHold],
    // A spot row needs the amount used, or the area sprayed (which figures it) (spot rules).
    [missingSpot, missingSpot && spotAsk(missingSpot)],
    [missingPlace, missingPlace && placeAsk(missingPlace)],
    [ctx.turfHeightCapture && heightProblem(gaugeHeightIn), `Lawn length must be between ${MIN_HEIGHT_IN} and ${MAX_HEIGHT_IN} inches.`],
    [stockRow, stockRow && `${stockRow.name} shows 0 in stock. Update inventory, then tap Check stock.`],
  ].find(([missing]) => missing) || [];
  return reason;
}

// Owner ruling 2026-11-26 ("everything should only be warned, never blocked"):
// missing broadcast square footage warns clearly in the footer and lets the
// server record the advisory warning instead of disabling Complete.
function missingAreaWarningsOf(rows, lawnSqft) {
  return rows
    .filter((row) => requirementOf(row)?.unit === 'sqft' && !(areaOf(row, lawnSqft) > 0))
    .map((row) => `The lawn area is not on file for ${row.name}. Tell the office.`);
}

// The guide's record: one entry per card the guide showed, plus the standing "Chinch bugs found at the edge of
// damage" tap. That entry has no card, but adding its product IS the technician's find, so the record says
// chinch: found, taken (the report ties it to the product in one sentence, GATE_LAWN_REPORT_FACTS). Null when
// the guide recorded nothing. Only while the server says the report ties are live: with that gate off the record is exactly what it was.
function guideRecordCards({ guideCards, guideChecks, rows, on, ctx, chinchTap = null }) {
  const cards = (guideCards || []).map((card) => guideRecordCard(card, { checks: guideChecks, on, rows }));
  // The row the technician's chinch tap is about: the one the entry (or the chinch card) opened, or the product
  // already on the sheet that he tapped "found" for. A product that is merely on the sheet is no find.
  const standing = ctx.treatmentGuide && ctx.lawnReportTies
    ? (rows.find((row) => row.guided === 'chinch') || (chinchTap && rows.find((row) => String(row.productId).toLowerCase() === chinchTap)) || null)
    : null;
  if (!standing) return guideCards ? cards : null;
  const own = cards.find((card) => card.kind === 'chinch');
  // With places the record also names the place the product went to (an extra field; the ids stay a flat list of the ids added).
  const place = own?.place || (standing.placeRule && standing.place) || null;
  const chinch = { kind: 'chinch', shown: true, checked: 'found', taken: true, productIds: own ? own.productIds : [String(standing.productId).toLowerCase()], ...(place ? { place } : {}) };
  return [...cards.filter((card) => card.kind !== 'chinch'), chinch];
}

// The sod record this sheet showed, and the planned classes it held. The server freezes the report's New sod card only while it still matches.
const sodEcho = (newSod) => (newSod?.sodLaidOn
  ? { sod: { laidOn: newSod.sodLaidOn, covers: newSod.covers, held: (newSod.plannedHeld || []).map((entry) => entry.kind) } }
  : {});

// The visit area /complete is sent as propertyServiceArea.treatedSqft (null = none is sent). The gallons preview is held to the same figure.
function submittedVisitArea({ propertyAreas, lawnSqft, ctx }) {
  return propertyAreas?.version && propertyAreas.propertyId && lawnSqft > 0 && detectServiceCategory(ctx.visit?.serviceType) === 'lawn' ? lawnSqft : null;
}

function completionBody({ newSod = null, form, rows, ctx, assessmentId, gaugeHeightIn, lawnSqft, propertyAreas, typed, tipsAvailable, guideCards = null, guideChecks = {}, chinchTap = null, tetrinoScout = null, customerText }) {
  // Plan defaults the tech removed: the lawn actuals ledger records them as
  // skipped (id and name only, no reason asked).
  // The server wants each product once (ids lower-case), a uuid, and a name of
  // at most 180 characters.
  const on = new Set(rows.map((row) => String(row.productId).toLowerCase()));
  const skipped = uniquePlanned(ctx.planned)
    .filter((item) => !on.has(String(item.productId).toLowerCase()))
    .map((item) => ({
      productId: String(item.productId).toLowerCase(),
      productName: String(item.name || '').trim().slice(0, 180),
    }))
    .filter((item) => item.productName && UUID_RE.test(item.productId));
  const recordCards = guideRecordCards({ guideCards, guideChecks, rows, on, ctx, chinchTap });
  // The spot rows whose area the technician recorded as the spot's extent (the same rows that send it as areaValue
  // below); a row sized by a typed amount is not named, and its card says plain "Spot treatment".
  const recordedSpots = ctx.lawnReportFacts ? rows.filter((row) => row.spotRule && row.spotArea > 0).map((row) => String(row.productId).toLowerCase()) : [];
  const spotAreas = recordedSpots.length ? { v: 1, productIds: [...new Set(recordedSpots)] } : null;
  return {
    visitOutcome: 'completed',
    // The context's service object, every key, nulls included.
    expectedVisit: ctx.raw,
    // The guide's record (owner choice D4): which cards showed, what the tech checked, and whether
    // the card's product is on the sheet at completion. The server validates it and freezes it.
    lawnFast: {
      visitType: ctx.visitType,
      ...(recordCards ? { treatmentGuide: { v: 1, cards: recordCards } } : {}),
      ...(spotAreas ? { spotAreas } : {}),
      ...(tetrinoScout ? { tetrinoScout: {
        target: tetrinoScout.target,
        currentObservations: tetrinoScout.currentObservations,
        pressure: tetrinoScout.pressure || '',
        grubTimingEvidence: tetrinoScout.grubTimingEvidence || '',
        // What the visit applied, from the final product list (not the state the decision was saved in): the record never contradicts the ledger.
        tetrinoApplied: !!ctx.tetrinoScout && rows.some((row) => sameId(row.productId, ctx.tetrinoScout.productId)),
      } } : {}),
      ...sodEcho(newSod),
    },
    ...(assessmentId ? { lawnAssessmentId: assessmentId } : {}),
    products: rows.map((row) => {
      const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
      const planRate = rateOf(row);
      const requirement = requirementOf(row);
      return {
        productId: row.productId,
        applicationMethod: row.method,
        ...(hasAmount(row) ? { totalAmount, amountUnit } : {}),
        ...(planRate ? { rate: planRate.rate, rateUnit: planRate.unit } : {}),
        // A plan product goes on the plan's default areas, as the full form sends it.
        ...(row.planned ? { applicationArea: LAWN_DEFAULT_AREAS.join(', ') } : {}),
        ...(requirement ? { areaValue: areaOf(row, lawnSqft), areaUnit: requirement.unit } : {}),
        // A spot row's area, as the full form sends the plan's treatedSqft (spot rules).
        ...(row.spotRule && row.spotArea > 0 ? { areaValue: row.spotArea, areaUnit: 'sqft' } : {}),
        // What the tech measured on a weed spot: gallons, never an area worked out from them.
        ...(isWeedSpot(row) && gallonsOf(row) ? { sprayedGallons: gallonsOf(row) } : {}),
        // GATE_LAWN_TROUBLE_AREAS: where the spot went, and what the row was opened for (the server writes the lawn's trouble area from it).
        ...(row.placeRule && row.places?.length ? { areaPlaces: row.places, troubleType: troubleTypeOfRow(row), troubleSource: row.troubleSource || 'tech_tap' } : {}),
        // A spot fungicide / insecticide row's optional target (the server checks it against the row's type), and the chinch-find hint.
        ...targetBodyFields(row, ctx.spotTargets, { chinchTap }),
      };
    }),
    ...(skipped.length ? { lawnProtocolCompletion: { skippedProducts: skipped } } : {}),
    // The visit's coverage, frozen on the record the way the full form's is: the
    // property this visit is at, the version of its areas the sheet read, and
    // the lawn area the products went down on. Only while the areas were read.
    // The server takes it only for a visit it reads as a lawn service (snapshotVisitArea).
    ...(submittedVisitArea({ propertyAreas, lawnSqft, ctx }) !== null
      ? { propertyServiceArea: { propertyId: propertyAreas.propertyId, version: propertyAreas.version, kind: 'lawn', treatedSqft: lawnSqft } }
      : {}),
    ...(ctx.turfHeightCapture ? { manualHeightIn: gaugeHeightIn } : {}),
    ...(typed ? { structuredFindings: { type: LAWN_FINDINGS_TYPE, values: {} } } : {}),
    technicianNotes: noProductNoteJoined(form.note, rows, newSod),
    // Who was home, as the pest sheet sends it (the same field, the same values).
    customerInteraction: form.customerHome,
    techTips: techTipsOf(form, tipsAvailable),
    // The blog post for the customer: its id; the server checks it is live and
    // freezes its title and link on the report.
    ...(form.blogPost ? { blogPostId: form.blogPost.id } : {}),
    // The Wrap-up section's choices; without it the four flags the sheet always posted.
    ...customerText,
  };
}

// ── the sheet ───────────────────────────────────────────────────────────────

const INERT = { 'aria-hidden': true, inert: '' };

// The top bar of the full form's mobile Complete service page (SchedulePage,
// the sticky bar): a round back arrow, and the centred title.
function LawnSheetHeader({ titleId, title, backDisabled, onBack }) {
  return (
    <header className="tech-lawn-header">
      <button type="button" className="tech-lawn-back" aria-label="Back" disabled={backDisabled} onClick={onBack}>←</button>
      <h2 id={titleId} className="tech-lawn-title">{title}</h2>
      <span className="tech-lawn-header-spacer" aria-hidden="true" />
    </header>
  );
}

// The lawn contexts omit email. Both admin lawn forms use this existing
// customer read. Ignore a previous customer's result during a visit change.
export function CustomerContact({ service, visit, request }) {
  const isAdminV2 = useAdminPortalShellClass();
  const svc = service || {};
  const customerId = visitCustomerId(visit, svc);
  const [profile, setProfile] = useState(null);
  useEffect(() => {
    let live = true;
    setProfile(null);
    if (!customerId) return undefined;
    request(`/admin/customers/${customerId}`)
      .then((data) => { if (live) setProfile({ customerId, contact: data?.customer }); })
      .catch(() => { if (live) setProfile(null); });
    return () => { live = false; };
  }, [request, customerId]);
  const contact = profile?.customerId === customerId ? profile?.contact : null;
  if (isAdminV2) {
    return <CompleteServiceContactBlock service={service} visit={visit} contact={contact} />;
  }
  return <FieldCustomerContact svc={svc} visit={visit} customerId={customerId} email={contact?.email} />;
}

function FieldCustomerContact({ svc, visit, customerId, email }) {
  const canCall = useCanAccessCalls();
  const name = visit?.customerName || svc.customerName || 'Customer';
  const serviceType = visit?.serviceType || svc.serviceType;
  const address = svc.fullAddress || svc.address;
  return (
    <div className="tech-lawn-contact">
      {customerId
        ? <AdminLink className="tech-lawn-name" href={`/admin/customers?customerId=${encodeURIComponent(customerId)}`}>{name}</AdminLink>
        : <div className="tech-lawn-name">{name}</div>}
      {serviceType ? (
        <VisitDetailsAction fallback={<div className="tech-visit-muted">{serviceType}</div>}>{serviceType}</VisitDetailsAction>
      ) : null}
      {address ? <a href={directionsHref(address, svc.gateWaypoint)} target="_blank" rel="noopener noreferrer">{address}</a> : null}
      {svc.customerPhone
        ? (canCall
          ? <CallBridgeLink styledButton className="tech-lawn-call" phone={svc.customerPhone} customerName={name === 'Customer' ? '' : name} customerIdHint={customerId}>{svc.customerPhone}</CallBridgeLink>
          : <a href={`tel:${svc.customerPhone}`}>{svc.customerPhone}</a>)
        : null}
      {email ? <a href={`mailto:${email}`} style={{ wordBreak: 'break-word' }}>{email}</a> : null}
      <VisitDetailsAction />
    </div>
  );
}

// `catalog` null: the parent is still reading it (Schedule reads it at the
// tap); the form waits for it, and `catalogError` says why it never came. Admin
// Dispatch passes the array it read with the route.
// `collectOnSheet`: the saved view offers Take payment now (CollectPayment) for a bill
// the completion says is owed and whose pay link did not go out, as the report
// sheet does. For a page that opens no payment prompt of its own (the Today
// page); admin Dispatch's prompt takes the completion response instead.
export default function FastCompleteLawnSheet({ service, request, operatorId, catalog = [], catalogError = '', onClose, onCompleted, onFullForm, onViewDetails, suspended = false, collectOnSheet = false }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const sheetSuspended = suspended || paymentOpen;
  const dialogRef = useModalFocus(!sheetSuspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  const ctx = useLawnFastContext({ base, request, service });
  const troubleAnchor = useLawnTroubleAnchor(ctx, request);
  // The visit's own property areas (read by PropertyServiceAreas, in the form) and
  // their hold: see usePropertyAreaLifecycle. A refused completion starts a refresh.
  const propertyAreas = usePropertyAreaLifecycle();
  const reloadAreas = useRef(null);
  reloadAreas.current = propertyAreas.refresh;
  const refreshPlaces = useRef(null);
  const submitRequest = useMemo(() => plainErrors(request, reloadAreas, refreshPlaces), [request]);
  // `sheet` tags a saved attempt as this sheet's: its findings type matches the
  // lawn re-service sheet's, and Tech Home reopens this sheet by the tag.
  const serviceId = service?.id;
  const submission = useFastCompleteSubmit({
    base, request: submitRequest, serviceId, operatorId, sheet: 'lawn_visit', invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine: 'lawn', stageLoading: stageWaitingForContext(ctx, service),
  });
  const { submitting, done } = submission;
  const noteOutcome = useDictationOutcome('visit_note', { key: serviceId, submitted: submission.done, staged: submission.staged });
  // A recorded dictation clip is still being taken or transcribed. "+ Other
  // product" and Complete wait for it, so the words are not missed.
  const [dictationPending, setDictationPending] = useState(false);
  // The treatment zone tracer opens over the sheet, which is inert meanwhile.
  const [overlay, setOverlay] = useState(null);
  // The Wrap-up's submit-time check of the review send time is reading: the sheet is locked like a submit.
  const [wrapChecking, setWrapChecking] = useState(false);

  // The server says this visit does not use this sheet: the parent opens the
  // full form, once. Not while a saved attempt is checked for or shown: a
  // fresh full-form completion would race it. Not while the server's refusal
  // of that attempt's retry is shown, or its copy this device could not clear
  // waits to be discarded (HandoffHeldView): the hand-off would hide them.
  // Never for an off-route saved attempt's row (`recoveryOnly`): it holds no
  // day or premise to open the full form on.
  const handedOff = useRef(false);
  const holdsSaved = submission.recovering || submission.restored;
  const holdsRefusal = !!submission.error || submission.rejectedCopy;
  useEffect(() => {
    if (ctx.handoff && !handedOff.current && !holdsSaved && !holdsRefusal && !service?.recoveryOnly) {
      handedOff.current = true;
      onFullForm?.();
    }
  }, [ctx.handoff, holdsSaved, holdsRefusal, service?.recoveryOnly, onFullForm]);

  // Any dismissal the schedule may be stale for asks the parent to refresh: a
  // sheet blocked on a stale or changed visit, or an attempt whose outcome is
  // unknown or refused (it may have saved).
  const performClose = useCallback(() => {
    // The completion response rides along: admin Dispatch reads its invoice
    // fields to stage the payment handoff.
    if (done) onCompleted?.(done.response || null);
    else onClose?.(ctx.blockedReason || submission.failure ? { refresh: true } : undefined);
  }, [done, ctx.blockedReason, submission.failure, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: submitting || wrapChecking,
    skipWhen: [done, ctx.blockedReason, submission.failure, submission.restored, submission.staged],
    onClose: performClose,
  });
  closeRef.current = close;
  // Nothing is editable while a save is in flight, unresolved or refused for good.
  const locked = submissionHolds(submission) || wrapChecking;

  return (
    <FastCompleteFrame isMobile={isMobile} details={{ open: done ? undefined : onViewDetails, disabled: submitting || wrapChecking || dictationPending }} dialogRef={dialogRef} titleId={titleId} dialogClassName="tech-lawn-sheet" onDismiss={close} hiddenProps={overlay ? INERT : undefined} overlay={overlay} suspended={sheetSuspended} {...frameProps}>
      <LawnSheetHeader titleId={titleId} title={done ? 'Service complete' : 'Complete service'} backDisabled={submitting || wrapChecking} onBack={close} />
      <ChinchNymphsProvider month={ctx.addOnsMonth}>
        <NoteOutcomeContext.Provider value={noteOutcome}>
          <SheetBody service={service} request={troubleAnchor.request} troubleAnchor={troubleAnchor} catalog={catalog} catalogError={catalogError} ctx={ctx} propertyAreas={propertyAreas} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={setDictationPending} onOverlay={setOverlay} onCompleted={onCompleted} onFullForm={onFullForm} isMobile={isMobile} refreshPlaces={refreshPlaces} onWrapChecking={setWrapChecking} collectOnSheet={collectOnSheet} onPaymentOpen={setPaymentOpen} />
        </NoteOutcomeContext.Provider>
      </ChinchNymphsProvider>
    </FastCompleteFrame>
  );
}

// A visit the sheet hands to the full form (`ctx.handoff`) whose saved retry
// the server refused: the refusal stays here instead of the hand-off hiding
// it. A rejected copy this device could not clear is discarded first, and the
// hand-off then runs. A correctable rejection with no copy left opens the full
// form on a tap, to fix it there. A request refused for good offers no form.
function HandoffHeldView({ submission, onFullForm }) {
  const fixable = !submission.rejectedCopy && submission.failure !== 'terminal';
  return (
    <div className="tech-visit-body">
      <RefusalBlock submission={submission} keptNotice={HANDOFF_REJECTED_COPY_NOTICE} />
      {fixable && (
        <div className="tech-visit-actions">
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" onClick={() => onFullForm?.()}>Full form</Button>
        </div>
      )}
    </div>
  );
}

// The server's refusal of a saved attempt's retry, kept on a view that has no
// form (whose footer would carry it), with Discard for a rejected copy this
// device could not clear (`rejectedCopy`: never a retry).
function RefusalBlock({ submission, keptNotice }) {
  return (
    <>
      {submission.error && <ActionFeedback error className="tech-visit-feedback">{submission.error}</ActionFeedback>}
      {submission.rejectedCopy && <ActionFeedback className="tech-visit-feedback">{keptNotice}</ActionFeedback>}
      {submission.rejectedCopy && (
        <div className="tech-visit-actions">
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" disabled={submission.submitting} onClick={submission.discard}>
            Discard saved retry
          </Button>
        </div>
      )}
    </>
  );
}

// The view in place of the form while the visit's context loads, cannot be
// read or is blocked, or the product list is missing (the planned rows take
// their units and stock from it); null once the form can show. A saved
// attempt above needs none of it. `framed`: the unreadable view sits in the
// sheet's body frame.
function waitingView(ctx, catalog, catalogError) {
  const message = (text, error = false) => <ActionFeedback error={error} className="tech-visit-feedback tech-visit-loading">{text}</ActionFeedback>;
  if (ctx.loading) return { content: message('Loading…') };
  if (ctx.loadError) {
    return {
      framed: true,
      content: (
        <>
          {message(ctx.loadError, true)}
          <div className="tech-visit-actions">
            <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Retry</Button>
          </div>
        </>
      ),
    };
  }
  if (ctx.blockedReason) return { content: message(ctx.blockedReason) };
  if (!catalog) return { content: message(catalogError || 'Loading the product list…', !!catalogError) };
  return null;
}

function SheetBody({ service, request, troubleAnchor, catalog, catalogError, ctx, propertyAreas, submission, locked, dictationPending, onDictationPending, onOverlay, onCompleted, onFullForm, isMobile, refreshPlaces, onWrapChecking, collectOnSheet, onPaymentOpen }) {
  const savedRef = useClearLawnDraftOnSave(service, submission);
  if (submission.done) {
    return (
      <SavedView collects={collectOnSheet} service={service} notice={submission.done.notice} response={submission.done.response} onCompleted={() => onCompleted?.(submission.done.response || null)}>
        {collectOnSheet && <CollectPayment result={submission.done.response} service={service} onPaymentOpen={onPaymentOpen} />}
      </SavedView>
    );
  }
  if (submission.recovering) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Checking for an unfinished completion…</ActionFeedback>;
  if (submission.restored) return <RecoveredCompletion submission={submission} />;
  if (service.recoveryOnly && submission.staged) return <StagedSheetBody submission={submission} driveway={service?.driveway} />;
  if (service.recoveryOnly) return <RecoveryOnlyView submission={submission} />;
  const refusal = refusalWithoutContext(submission, ctx);
  if (refusal) return refusal;
  const held = !!submission.error || submission.rejectedCopy;
  if (ctx.handoff && held) return <HandoffHeldView submission={submission} onFullForm={onFullForm} />;
  if (ctx.handoff) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Opening the full form…</ActionFeedback>;
  const waiting = waitingView(ctx, catalog, catalogError);
  // With no form to carry it, a refused retry stays above the view (RefusalBlock).
  if (waiting && held) {
    return (
      <div className="tech-visit-body">
        <RefusalBlock submission={submission} keptNotice={KEPT_REJECTED_COPY_NOTICE} />
        {waiting.content}
      </div>
    );
  }
  if (waiting) return waiting.framed ? <div className="tech-visit-body">{waiting.content}</div> : waiting.content;
  return (
    <StagedSheetBody submission={submission} driveway={service?.driveway} ctx={ctx}>
      <DrivewayProgressStrip driveway={service?.driveway} />
      <LawnFastForm service={service} request={request} troubleAnchor={troubleAnchor} catalog={catalog} ctx={ctx} propertyAreas={propertyAreas} submission={submission} savedRef={savedRef} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} onOverlay={onOverlay} onFullForm={onFullForm} isMobile={isMobile} refreshPlaces={refreshPlaces} onWrapChecking={onWrapChecking} />
    </StagedSheetBody>
  );
}

// The photo step's report of the confirmed assessment, plus the context's own
// confirmed id as a fallback. When the step's detail lookup FAILS (it then learned
// nothing), a usable confirmed assessment from the context stands, so the tech is
// not told to retake. It stops standing the moment a retake starts (new photos,
// Analyze, Retake: the step reports no confirmed id after its first lookup) and
// is never used when the context calls it unusable.
function useConfirmedAssessment(ctxAssessment) {
  const [blockId, setBlockId] = useState(null);
  const [ready, setReady] = useState(false);
  const [retaking, setRetaking] = useState(false);
  const settled = useRef(false);
  // Counts the photo step's settles after its first lookup: each analysis or
  // confirm that finishes. The server ranks tips from the visit's newest
  // assessment row, which only changes then (a new unconfirmed row at the end
  // of an analysis, a confirmed one at confirm), so this is the tips' read key.
  const [settles, setSettles] = useState(0);
  const onConfirmed = useCallback((id) => {
    setBlockId(id || null);
    // The step clears the id when it mounts too; only a clear after its first
    // lookup settled is a retake.
    if (!id && settled.current) setRetaking(true);
  }, []);
  const onReady = useCallback((value) => {
    if (value === true && settled.current) setSettles((n) => n + 1);
    if (value !== false) settled.current = true;
    setReady(value);
  }, []);
  const contextId = ctxAssessment?.confirmed === true && ctxAssessment.id && !ctxAssessment.unusableReason ? ctxAssessment.id : null;
  const assessmentId = blockId || (!retaking && ready === 'failed' ? contextId : null);
  return { assessmentId, confirmedLabel: assessmentId ? 'Lawn assessment confirmed' : '', assessmentReady: ready, settles, onConfirmed, onReady };
}

// Zero stock holds Complete unless the server is known to let it through:
// negative inventory is allowed only for a real WaveGuard tier lawn completion
// (isWaveGuardLawnCompletion). The context's answer wins; else the schedule row.
// A product with no amount deducts nothing, so it never holds. Check stock
// reads the catalog again for a product restocked while the sheet is open.
function useStockHold({ ctx, service, rows, products, request }) {
  const stockAdvisory = typeof ctx.stockAdvisory === 'boolean'
    ? ctx.stockAdvisory
    : WAVEGUARD_TIERS.has(service?.waveguardTier) && detectServiceCategory(service?.serviceType) === 'lawn';
  const stockRow = !stockAdvisory
    && rows.find((row) => hasAmount(row) && stockHolds(row.product, submittedAmount(row.totalAmount, row.amountUnit).amountUnit));
  const [checkingStock, setCheckingStock] = useState(false);
  const checkStock = async () => {
    setCheckingStock(true);
    try {
      const data = await request('/admin/dispatch/products/catalog');
      products.applyStock(new Map((Array.isArray(data?.products) ? data.products : []).map((product) => [String(product.id), product])));
    } catch {
      // The hold stays; the tech can check again.
    }
    setCheckingStock(false);
  };
  return { stockRow, checkingStock, checkStock };
}

// Whether a row's dose signature (see dosesRef) holds an amount: [totalAmount, unit, area, rate].
const hadAmount = (signature) => { try { const [amount] = JSON.parse(signature); return amount !== null && amount !== undefined && amount !== ''; } catch { return false; } };

// What /complete refused, less the amount refusals whose row's dose is not the dose it was refused at; a count or interval refusal stays.
function pruneAmountRefusals(refused, doses) {
  const kept = Object.fromEntries(Object.entries(refused).map(([id, byPlace]) => [id, Object.fromEntries(Object.entries(byPlace).filter(([, e]) => e.dose === null || e.dose === doses[id]))]).filter(([, byPlace]) => Object.keys(byPlace).length));
  return JSON.stringify(kept) === JSON.stringify(refused) ? refused : kept;
}

// GATE_LAWN_TROUBLE_AREAS: reads the place maps again after /complete refused a place (400 lawn_place_limit). The context is read aside
// (the sheet is never reset): its troubleAreas, weed mix and chinch decision replace the opening ones where it carries them, and
// `tick` makes the treatment guide read again. A read that fails changes nothing. `slot` is the ref the submit's error handler calls.
// `planKey` counts the plan re-reads the sheet rebuilt from (the rooted tick): what a refresh read for an earlier plan is not laid over a newer one.
const freshValuesFor = (fresh, planKey, nymphs) => {
  if (fresh?.planKey !== planKey || !fresh.values) return {};
  return Object.fromEntries(Object.entries(fresh.values).filter(([key, value]) => value && (key !== 'chinch' || fresh.nymphs === nymphs)));
};

function usePlaceRefresh({ base, request, ctx, planKey = 0, slot, idsRef, dosesRef }) {
  const [tick, setTick] = useState(0);
  const [fresh, setFresh] = useState(null);
  const { confirmed: confirmedChinchNymphs } = useContext(ChinchNymphsContext);
  // What /complete refused, `{ [productId]: { [place]: { message, dose } } }`: authoritative, merged into the blocked map at once and kept.
  // A refusal of the yearly AMOUNT depends on the dose the tech entered (`dose`: that row's amount, unit, area and rate then); a count or an
  // interval refusal does not (`dose` null), so only the amount kind is dropped when the dose changes (pruneRefused).
  const [refused, setRefused] = useState({});
  // The products whose dose changed since /complete last refused them. A yearly-AMOUNT block in ANY map (the opening context, a refresh,
  // the guide's answer) was judged at the program dose, so it stops closing a chip once that row's dose has moved (see problemAt).
  const [moved, setMoved] = useState([]);
  const lastDoses = useRef(null);
  const prevNymphs = useRef(false);
  const readSeq = useRef(0);
  const readContext = useCallback((nymphsFlag) => {
    const seq = ++readSeq.current;
    const ids = searchedIdsQuery(1, idsRef, '?');
    return request(`${base}/lawn-fast/context${ids}${ids ? '&' : '?'}${SOD_AWARE}${chinchNymphsQuery(nymphsFlag)}`)
      .then((data) => {
        if (seq !== readSeq.current) return;
        setFresh({ planKey, nymphs: nymphsFlag, values: { troubleAreas: troubleAreasOf(data), weedMix: weedMixOf(data), chinch: chinchOf(data) } });
      })
      .catch(() => {});
  }, [base, request, planKey, idsRef]);
  useEffect(() => {
    if (prevNymphs.current === confirmedChinchNymphs) return;
    prevNymphs.current = confirmedChinchNymphs;
    readContext(confirmedChinchNymphs);
  }, [confirmedChinchNymphs, readContext]);
  const refresh = useCallback((err) => {
    const { productId, place, error, limitType } = err?.details || {};
    const id = String(productId || '').toLowerCase();
    if (id) setMoved((prev) => (prev.includes(id) ? prev.filter((other) => other !== id) : prev));
    const entry = { message: error || err?.message, dose: limitType === 'annual_max_rate' ? (dosesRef?.current?.[id] ?? '') : null, cardOnly: err?.code === 'lawn_place_not_mapped' };
    if (productId && place) setRefused((prev) => ({ ...prev, [id]: { ...prev[id], [place]: entry } }));
    setTick((n) => n + 1);
    // Sod-aware, as the sheet's own read: the weed mix and the chinch decision come back with the same holds.
    readContext(confirmedChinchNymphs);
  }, [confirmedChinchNymphs, readContext]);
  slot.current = refresh;
  const placeCtx = useMemo(() => ({ ...ctx, ...freshValuesFor(fresh, planKey, confirmedChinchNymphs) }), [ctx, fresh, planKey, confirmedChinchNymphs]);
  // Drops the amount refusals whose row's dose is not the dose it was refused at; never touches a count or interval refusal.
  const pruneRefused = useCallback((doses) => {
    const before = lastDoses.current;
    lastDoses.current = doses;
    // A row that had no amount yet gets its first one: that is the dose the maps judged, not a change of it.
    const changed = before ? Object.keys(doses).filter((id) => id in before && before[id] !== doses[id] && hadAmount(before[id])) : [];
    if (changed.length) setMoved((prev) => [...new Set([...prev, ...changed])]);
    setRefused((prev) => pruneAmountRefusals(prev, doses));
  }, []);
  const messages = useMemo(() => Object.fromEntries(Object.entries(refused).map(([id, byPlace]) => [id, Object.fromEntries(Object.entries(byPlace).map(([place, e]) => [place, e.message]))])), [refused]);
  // The refusals that hold for a guide-card row only (a take-all place that is not mapped), `{ [productId]: { [place]: true } }`.
  const refusedCard = useMemo(() => Object.fromEntries(Object.entries(refused).map(([id, byPlace]) => [id, Object.fromEntries(Object.entries(byPlace).filter(([, e]) => e.cardOnly).map(([place]) => [place, true]))])), [refused]);
  return { tick, placeCtx, refused: messages, refusedCard, moved, pruneRefused };
}

// The sheet's places: the context's closed list and known areas (less the ones cleared here), with what is closed where taken from the
// guide's fresh read once it has answered, else the context's.
function useSheetAreas({ placeCtx, guide, cleared, refused, refusedCard, moved }) {
  const base = placeCtx.troubleAreas;
  const fresh = guide?.placeBlocked;
  const freshTypes = guide?.placeBlockedTypes;
  return useMemo(() => (base ? { ...base, known: base.known.filter((area) => !cleared.includes(area.id)), blocked: { ...base.blocked, ...fresh }, blockedTypes: { ...base.blockedTypes, ...freshTypes }, refused, refusedCard, moved } : null), [base, fresh, freshTypes, cleared, refused, refusedCard, moved]);
}

// The holds as the server last said them, and the rooted tick. The tick reads the holds again
// (`sodFresh`; `undefined` = the context's own).
function useSodHolds({ ctx, service, request, base, reconcilePlanned }) {
  const [sodFresh, setSodFresh] = useState(undefined);
  // True from the tick until the holds are read again: the sheet does not complete on the rows of the old holds.
  const [sodBusy, setSodBusy] = useState(false);
  // The tick is saved but the sheet has not read the plan and the holds again: '' or the sentence that says what to do.
  const [sodStale, setSodStale] = useState('');
  const saved = useRef(false);
  // The plan parts of the context as the server last gave them (null = the context's own): the plan may have changed since the sheet opened.
  const [planFresh, setPlanFresh] = useState(null);
  // Counts the re-reads the sheet rebuilt from: the treatment guide reads again with each (its cards name the plan's products).
  const [rereads, setRereads] = useState(0);
  const saveSodRooted = useCallback(async (sodLaidOn) => {
    try {
      await request(`${base}/lawn-fast/sod-rooted?${SOD_AWARE}`, { method: 'POST', body: JSON.stringify({ sodLaidOn }) });
    } catch (err) {
      // No answer from the server (the connection dropped, or the answer could not be read): the tick may be saved. The sheet
      // waits as it does after a save; the tick is idempotent, so tapping again is safe.
      if (!err?.status) {
        saved.current = true;
        setSodStale(SOD_UNSURE_MESSAGE);
        throw new Error(SOD_UNSURE_MESSAGE);
      }
      // The server says the sod record this sheet shows is not the current one: the rows here are the old record's, and the
      // sheet does not complete on them. The server's own sentence says to reopen the visit.
      if (SOD_RECORD_STALE_CODES.includes(err.code)) setSodStale(err.message || SOD_REOPEN_MESSAGE);
      // The tick was saved on an earlier tap and the server no longer offers it (404): this sheet cannot read the holds again.
      if (!(saved.current && err.status === 404)) throw err;
      setSodStale(SOD_REOPEN_MESSAGE);
      throw new Error(SOD_REOPEN_MESSAGE);
    }
    // The tick is saved from here: until a re-read succeeds the rows on the sheet are the old holds' rows, and the sheet does
    // not complete on them (a line the tick released would be recorded as skipped). Ticking again reads again.
    saved.current = true;
    setSodStale(SOD_REREAD_MESSAGE);
    // The weed lines un-hold on this re-read: the server's own words, not a guess here.
    const next = await request(`${base}/lawn-fast/context?${SOD_AWARE}`).then((data) => contextFrom(data, service)).catch(() => null);
    // A re-read that failed, that could not read the plan, or that could not check the sod record says nothing: the rows and
    // the holds stay as they were (no line is released, none is removed).
    if (!sodRereadUsable(next)) throw new Error(SOD_REREAD_MESSAGE);
    saved.current = false;
    setSodStale('');
    setSodFresh(next.newSod);
    // The whole plan part of the sheet follows the re-read (the add-ons, the weed mix and the chinch decision with the lines),
    // and so do the rows: a released line comes back, a line the plan dropped or the holds now keep off leaves.
    setPlanFresh(Object.fromEntries(PLAN_CONTEXT_FIELDS.map((key) => [key, next[key]])));
    reconcilePlanned(splitHeldPlanned(uniquePlanned(next.planned), next.newSod).start);
    setRereads((n) => n + 1);
  }, [request, base, service, reconcilePlanned]);
  const confirmSodRooted = useCallback(async (sodLaidOn) => {
    setSodBusy(true);
    try { await saveSodRooted(sodLaidOn); } finally { setSodBusy(false); }
  }, [saveSodRooted]);
  const liveCtx = useMemo(() => (planFresh ? { ...ctx, ...planFresh } : ctx), [ctx, planFresh]);
  return { newSod: sodFresh !== undefined ? sodFresh : ctx.newSod, liveCtx, rereads, confirmSodRooted, sodWait: sodBusy ? SOD_BUSY_MESSAGE : sodStale };
}

function TetrinoScoutSection({ value, onChange, onSave, busy, error, saved, locked }) {
  const treating = value.target === 'chinch' || value.target === 'grubs';
  const eligible = !!value.target && !!value.currentObservations.trim()
    && (value.target !== 'grubs' || !!value.grubTimingEvidence.trim());
  return (
    <section className="tech-visit-choice-section" aria-label="May insect scouting">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">May insect scouting</h3>
        {saved && <span className="tech-visit-muted">Recorded</span>}
      </div>
      <p className="tech-visit-muted">Sunlight and an old or resolved map do not select Tetrino. Record what you found today; a scout-only visit is valid.</p>
      <ChoiceSection title="Decision" columns={3}>
        {[['none', 'Scout only'], ['chinch', 'Chinch bugs'], ['grubs', 'Grubs']].map(([key, label]) => (
          <Chip key={key} label={label} pressed={value.target === key} disabled={locked || busy} onClick={() => onChange({ target: key })} />
        ))}
      </ChoiceSection>
      {!!value.target && (
        <label className="tech-product-editor-label">
          Current observations
          <textarea
            className="tech-visit-control mt-2 min-h-20 w-full"
            maxLength={1000}
            disabled={locked || busy}
            value={value.currentObservations}
            onChange={(event) => onChange({ currentObservations: event.target.value })}
            placeholder={value.target === 'chinch' ? 'Counts at the damaged edge and where you checked' : value.target === 'grubs' ? 'Current grub signs and where you checked' : 'What you checked and why no treatment was needed'}
          />
        </label>
      )}
      {value.target === 'chinch' && (
        <ChoiceSection title="Current pressure" columns={2}>
          {[['ordinary', 'Ordinary'], ['high', 'High']].map(([key, label]) => (
            <Chip key={key} label={label} pressed={value.pressure === key} disabled={locked || busy} onClick={() => onChange({ pressure: key })} />
          ))}
        </ChoiceSection>
      )}
      {value.target === 'grubs' && (
        <label className="tech-product-editor-label">
          Local peak-flight or egg-hatch evidence
          <Input className="tech-visit-control mt-2" maxLength={1000} disabled={locked || busy} value={value.grubTimingEvidence} onChange={(event) => onChange({ grubTimingEvidence: event.target.value })} />
        </label>
      )}
      {error && <p className="tech-visit-muted text-red-700" role="alert">{error}</p>}
      <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" loading={busy} disabled={locked || !eligible} onClick={onSave}>
        {treating ? 'Use this decision in the plan' : 'Record scout-only decision'}
      </Button>
    </section>
  );
}

function DraftStatusNote({ restored, saved }) {
  if (!restored && !saved) return null;
  return (
    <div role="status" data-testid="lawn-draft-status" className="tech-visit-muted" style={{ fontSize: 14, marginTop: 4 }}>
      {saved ? 'Draft saved on this device' : 'Draft restored'}
    </div>
  );
}

function useLawnOneBreath({ ctx, serviceId, request, catalog, sheetCtx, products, rows, form, setForm, setField, dictating, newSod, tetrinoScoutOnly, wrapUp, dictationPending, service, locked, initialDraft }) {
  const gate = ctx.oneBreathCloseout === true;
  const noteOutcome = useContext(NoteOutcomeContext);
  const setNoteValue = useCallback((value) => setField('note', value), [setField]);
  const appendNote = useCallback((text) => setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text })), [setForm]);
  const updateFromGap = useCallback((id, patch) => products.updateRow(id, 'totalAmount' in patch ? { ...patch, amountPicked: true } : patch), [products]);
  const noteClip = useNoteClip({ enabled: gate, request, serviceId, onText: appendNote, note: form.note, setNote: setNoteValue, onPendingChange: dictating.note, outcome: noteOutcome });
  const voiceCtx = useMemo(() => ({ products: catalog, methods: sheetCtx.methods }), [catalog, sheetCtx.methods]);
  const lawnVoice = useLawnVoiceFill({ enabled: gate, request, serviceId, products, ctx: voiceCtx });
  const oneBreath = useOneBreathCloseout({
    gate, serviceId, note: form.note, setNote: setNoteValue, noteOutcome, productVoice: lawnVoice, activeRows: rows, needsProduct: !noProductOkOf(newSod) && !tetrinoScoutOnly, hasAmountFn: hasAmount, onUpdateRow: updateFromGap, wrapUp, dictationPending, defaultMethod: 'broadcast_spray', restoredFromUndo: service?.restoredFromUndo, initialOfficeNote: initialDraft?.form?.officeNote,
  });
  useEffect(() => {
    if (oneBreath.officeNote !== (form.officeNote || '')) setField('officeNote', oneBreath.officeNote);
  }, [oneBreath.officeNote, form.officeNote, setField]);
  return {
    oneBreath,
    noteBlock: (
      <>
        <VisitNote note={form.note} onChange={setNoteValue} onDictated={noteClip.onDictated} onDictationPending={dictating.note} serviceId={serviceId} locked={locked || lawnVoice.filling} onClip={noteClip.onClip} noteClip={noteClip} micInside />
        <VisitPhotoReview visit={{ id: serviceId }} locked={locked} />
        <OneBreathCloseoutStrip closeout={oneBreath} locked={locked} />
        <VoiceFillReview voice={lawnVoice} locked={locked} />
      </>
    ),
  };
}

function LawnFastForm({ service, request, troubleAnchor, catalog, ctx, propertyAreas, submission, savedRef, locked, dictationPending, onDictationPending, onOverlay, onFullForm, isMobile, refreshPlaces, onWrapChecking }) {
  const serviceId = service?.id;
  const base = `/admin/dispatch/${serviceId}`;
  const typed = ctx.findingsType === LAWN_FINDINGS_TYPE;
  const defaultForm = useMemo(() => ({ note: '', officeNote: '', tipId: '', customTip: '', blogPost: null, lawnSqft: '', customerHome: initialCustomerHomeOf(service, DEFAULT_CUSTOMER_HOME) }), [service]);
  const [initialDraft] = useState(() => readLawnFastDraft(serviceId, { skip: Boolean(service?.restoredFromUndo) }));
  const products = useProductRows(ctx, catalog, initialDraft);
  const { newSod, liveCtx: sheetCtx, rereads: sodRereads, confirmSodRooted, sodWait } = useSodHolds({ ctx, service, request, base, reconcilePlanned: products.reconcilePlanned });
  const [tetrinoScout, setTetrinoScout] = useState({ target: '', currentObservations: '', pressure: '', grubTimingEvidence: '', applied: false });
  const [tetrinoScoutBusy, setTetrinoScoutBusy] = useState(false);
  const [tetrinoScoutError, setTetrinoScoutError] = useState('');
  const [tetrinoScoutSaved, setTetrinoScoutSaved] = useState('');
  const tetrinoScoutSignature = JSON.stringify({
    target: tetrinoScout.target,
    currentObservations: tetrinoScout.currentObservations.trim(),
    pressure: tetrinoScout.target === 'chinch' ? tetrinoScout.pressure : '',
    grubTimingEvidence: tetrinoScout.target === 'grubs' ? tetrinoScout.grubTimingEvidence.trim() : '',
  });
  const changeTetrinoScout = useCallback((patch) => {
    setTetrinoScout((current) => ({
      ...current,
      ...patch,
      applied: false,
      ...('target' in patch && patch.target !== 'chinch' ? { pressure: '' } : {}),
      ...('target' in patch && patch.target !== 'grubs' ? { grubTimingEvidence: '' } : {}),
    }));
    setTetrinoScoutError('');
  }, []);
  const saveTetrinoScout = useCallback(async () => {
    const signature = tetrinoScoutSignature;
    setTetrinoScoutBusy(true);
    setTetrinoScoutError('');
    try {
      if (tetrinoScout.target === 'none') {
        products.applyScoutPlan(null);
        setTetrinoScout((current) => ({ ...current, applied: false }));
        setTetrinoScoutSaved(signature);
        return;
      }
      const params = new URLSearchParams({
        sodAware: '1',
        tetrinoTarget: tetrinoScout.target,
        tetrinoCurrentObservations: tetrinoScout.currentObservations.trim(),
        ...(tetrinoScout.pressure ? { tetrinoPressure: tetrinoScout.pressure } : {}),
        ...(tetrinoScout.grubTimingEvidence.trim() ? { grubTimingEvidence: tetrinoScout.grubTimingEvidence.trim() } : {}),
      });
      const next = await request(`${base}/lawn-fast/context?${params.toString()}`).then((data) => contextFrom(data, service));
      const item = (next.planned || []).find((entry) => String(entry.productId).toLowerCase() === String(sheetCtx.tetrinoScout?.productId || '').toLowerCase());
      if (!item) throw new Error(next.tetrinoScout?.warning || 'Tetrino could not be added to this plan. Review the field evidence and product limits.');
      products.applyScoutPlan(item);
      setTetrinoScout((current) => ({ ...current, applied: true }));
      setTetrinoScoutSaved(signature);
    } catch (err) {
      setTetrinoScoutError(err?.message || 'Could not update the Tetrino decision. Try again.');
    } finally {
      setTetrinoScoutBusy(false);
    }
  }, [base, products, request, service, sheetCtx.tetrinoScout?.productId, tetrinoScout, tetrinoScoutSignature]);
  // The place maps, read again when /complete refuses a place (the context aside, and the guide below).
  const searchedIds = useRef([]);
  const dosesRef = useRef({});
  const { tick: placeTick, placeCtx, refused, refusedCard, moved, pruneRefused } = usePlaceRefresh({ base, request, ctx: sheetCtx, planKey: sodRereads, slot: refreshPlaces, idsRef: searchedIds, dosesRef });
  // The photo step reports back: the confirmed assessment's id (null until
  // there is one), whether a lookup, analysis or confirm is in flight.
  const { assessmentId, confirmedLabel, assessmentReady, settles, onConfirmed, onReady } = useConfirmedAssessment(ctx.assessment);
  // And how many photos are held (or being read), and whether an analysis result is on screen.
  const [progress, setProgress] = useState({ photos: 0, photosReady: false, missingPhotoLabel: '', assessed: false, canConfirm: false });
  // Photos are optional on a one-time lawn service (owner 2026-12-24); one that is added is still confirmed.
  const photosSkipped = [typed, !assessmentId, !progress.assessed, !progress.photos].every(Boolean);
  // An assessment lookup, analysis or confirm in flight (the photo step reports ready = false meanwhile).
  // A confirmed assessment the report would reject (made for the visit's
  // former property) does not count until the tech analyzes again.
  const unusable = !!assessmentId && !!ctx.assessment?.unusableReason && String(assessmentId) === String(ctx.assessment.id);
  // The treatment guide's cards for the confirmed assessment (not one the report would reject), and
  // what the tech checked on each.
  // The technician's tap on "Chinch bugs found at the edge of damage" (the lowercased product id), so the find is
  // recorded even when the product was already on the sheet (it came from another card) and the tap adds no row.
  const [chinchTap, setChinchTap] = useState(null);
  const onChinchTap = useCallback((productId) => setChinchTap(String(productId).toLowerCase()), []);
  // GATE_LAWN_TROUBLE_AREAS: the known areas the tech cleared on this sheet (and where the take-all ones were): the take-all card follows them at once.
  const [clearedAreas, setClearedAreas] = useState([]);
  const [clearedPlaces, setClearedPlaces] = useState([]);
  const [form, setForm] = useState(() => ({ ...defaultForm, ...initialDraft?.form }));
  const { guide: rawGuide, status: guideStatus, guideChecks, onGuideCheck } = useTreatmentGuideState({ base, request, enabled: ctx.treatmentGuide, assessmentId, photosSkipped, unusable, refreshKey: placeTick + sodRereads, planKey: sodRereads, idsRef: searchedIds, weeds: lawnNamedWeeds.namedWeedKeys(form.note).join(',') });
  const guide = useMemo(() => withClearedTakeAll(rawGuide, { known: placeCtx.troubleAreas?.known, clearedIds: clearedAreas, clearedPlaces }), [rawGuide, placeCtx, clearedAreas, clearedPlaces]);
  // What the latest decision offers and holds (it only warns: owner 2026-11-26).
  const { gov } = useGuideGovernance({ ctx: placeCtx, guide, status: guideStatus, checks: guideChecks });
  // The one Weed spots decision on screen (the guide's fresh read once it has answered).
  const weedMix = effectiveWeedMix(guide, placeCtx);
  // The whole-lawn area: this visit property's known lawn area, never a planned product's own
  // (possibly partial) area and never the customer-wide turf profile (at a
  // secondary property that can be the primary's lawn).
  // The technician can change it for this visit.
  const lawnSqft = visitLawnSqft(form.lawnSqft, propertyAreas.wholeLawn);
  // Every reader of the rows (Complete's checks, the stock hold, the body, the
  // cards) sees the figured amounts; only the tech's entries live in state.
  const areas = useSheetAreas({ placeCtx, guide, cleared: clearedAreas, refused, refusedCard, moved });
  const clearFlushRef = useRef(null);
  const clearArea = useCallback(async (id) => {
    await request(`${base}/lawn-fast/trouble-areas/${encodeURIComponent(id)}/clear`, { method: 'POST', body: JSON.stringify({}) });
    setClearedAreas((prev) => [...prev, id]);
    const gone = placeCtx.troubleAreas?.known?.find((area) => area.id === id);
    if (gone?.type === 'take_all') setClearedPlaces((prev) => [...prev, gone.place]);
  }, [request, base, placeCtx]);
  const chinchDecision = effectiveChinch(guide, placeCtx);
  const rows = useMemo(
    () => {
      const spotted = products.rows.map((row) => withSpotArea(atLawnSize(row, lawnSqft, propertyAreas.wholeLawn), { spotRules: ctx.spotRules, weedMix }));
      const placed = areas ? withSpotPlaces(spotted, { areas, weedMix, chinch: chinchDecision, takeAll: gov.takeAll, takeAllPlaces: takeAllPlacesOf(guide, areas) }) : spotted;
      return placed.map((row) => withDerivedAmount(row, lawnSqft));
    },
    [products.rows, lawnSqft, propertyAreas.wholeLawn, ctx.spotRules, weedMix, areas, chinchDecision, gov.takeAll, guide],
  );
  // The spot products on the sheet, named to the server when a refused place is read again (see searchedIdsQuery).
  searchedIds.current = rows.filter((row) => row.placeRule).map((row) => String(row.productId));
  // Each spot row's dose (what the yearly amount depends on); an amount refusal ends when its row's dose changes.
  dosesRef.current = Object.fromEntries(rows.filter((row) => row.placeRule).map((row) => [String(row.productId).toLowerCase(), JSON.stringify([row.totalAmount, row.amountUnit, row.spotArea ?? null, row.derivedRate?.rate ?? null])]));
  const doseKey = JSON.stringify(dosesRef.current);
  useEffect(() => { pruneRefused(JSON.parse(doseKey)); }, [doseKey, pruneRefused]);
  // The Wrap-up: the full form's bottom section.
  const phase1 = ctx.fastCompletePhase1 === true;
  const wrapUp = useWrapUp({ gate: ctx.wrapUp, submission, service, request, base, applicationsRecorded: rowsShowSpray(rows, (row) => row.method), reentryProducts: reentryProductsOf(rows), spotFlagEnabled: phase1, fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking });
  // Why the property areas hold Complete: the first read has not answered, or a
  // refresh after a refused completion has not brought a fresh version yet (or
  // failed: PropertyServiceAreas shows the error with Retry).
  let areaHold = '';
  if (!propertyAreas.settled) areaHold = 'Checking the lawn area\u2026';
  else if (propertyAreas.refreshing) areaHold = propertyAreas.failed ? 'The property areas did not reload. Tap Retry, then Complete.' : 'Reloading the property areas\u2026';
  const [gaugeHeightIn, setGaugeHeightIn] = useState(() => initialDraft?.gaugeHeightIn ?? null);
  const draft = useLawnFastDraft({ service, defaults: defaultForm, form, gaugeHeightIn, productEdits: products.productEdits, submission, savedRef, initialDraft });
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  const dictating = useDictationSources(onDictationPending);

  const block = useRef(null);
  // The tips are ranked by this visit's assessment, so they are read again each
  // time an analysis or confirm settles.
  const tips = useTipLibrary({ base, request, refreshKey: settles });
  const tipsAvailable = !!tips;
  // The blog post search is offered while the server answers available.
  const blog = useBlogPostOffer({ base, request });
  const tipBlog = useTipBlogPairing({ service, form, tips, blog, setForm });
  const onSiteAt = onSiteSinceOf(service?.onSiteAt, ctx.visit, ctx.onSiteAt);
  const blockService = useMemo(() => ({ id: serviceId, customerId: ctx.raw?.customerId ?? service?.routedCustomerId ?? null }), [serviceId, service?.routedCustomerId, ctx.raw?.customerId]);
  const [traced, setTraced] = useState(false); const outlineReuse = useLawnOutlineReuseSkip(ctx, traced, service);

  const { stockRow, checkingStock, checkStock } = useStockHold({ ctx, service, rows, products, request });

  // Every lawn product is in the search (owner 2026-10-09). Before the guide has answered the governed products
  // wait (listed with CONFIRM_FIRST); after it, all are listed. A yearly limit and a hold only warn (owner 2026-10-30,
  // 2026-11-26).
  const searchCatalog = useMemo(() => {
    const hidden = (product) => {
      const id = String(product.id).toLowerCase();
      return gov.governed.has(id) && !gov.searchable.has(id);
    };
    return gov.governed.size ? catalog.filter((product) => !hidden(product)) : catalog;
  }, [catalog, gov]);
  // Until the guide has answered, the search still lists the products it governs, held with the add-ons' own
  // line (CONFIRM_FIRST, no tap): the tech sees the product and waits, instead of taking a near match (owner
  // 2026-10-24: Arena 50 WDG was out of the search, so the Arena granules went on three visits).
  const waitingCatalog = useMemo(() => (gov.waiting.size
    ? catalog.filter((product) => gov.waiting.has(String(product.id).toLowerCase()))
    : NO_WAITING), [catalog, gov]);
  const picker = useProductPicker({
    line: 'lawn',
    products: searchCatalog,
    waiting: waitingCatalog,
    waitingNote: CONFIRM_FIRST,
    commonProducts: [],
    rows,
    locked: locked || dictationPending,
    isMobile,
    // With no catalog to pick from (a one-time visit with no planned rows, or the
    // plan unavailable) "+ Other product" hands the visit to the full form.
    onFullForm,
    onPick: products.addProduct,
  });
  const treatArea = useCallback(
    (area) => treatKnownArea(area, { weedMix, areas, addOns: sheetCtx.addOns, catalog, chinchDecision, rows, addProduct: products.addProduct, updateRow: products.updateRow, onChinchTap: sheetCtx.lawnReportTies ? onChinchTap : null, openPicker: picker.button.onClick, splitAddOns, weedPlaceChoices, chinchPlaceChoices, catalogProductFor }),
    [weedMix, areas, sheetCtx.addOns, sheetCtx.lawnReportTies, catalog, chinchDecision, rows, products.addProduct, products.updateRow, onChinchTap, picker.button.onClick],
  );

  const guideHold = guideHoldReason({ gov, status: guideStatus });
  const tetrinoRecorded = !sheetCtx.tetrinoScout || tetrinoScoutSaved === tetrinoScoutSignature;
  const tetrinoOnSheet = !sheetCtx.tetrinoScout || rows.some((row) => sameId(row.productId, sheetCtx.tetrinoScout.productId));
  const tetrinoScoutOnly = tetrinoRecorded && tetrinoScout.target === 'none';
  const { oneBreath, noteBlock } = useLawnOneBreath({ ctx, serviceId, request, catalog, sheetCtx, products, rows, form, setForm, setField, dictating, newSod, tetrinoScoutOnly, wrapUp, dictationPending, service, locked, initialDraft });
  // The May scout record only warns (owner 2026-11-26, "everything should only be warned, never blocked from using, for now"):
  // the prompt stays, the server accepts Tetrino without it, and Complete is not held.
  const tetrinoWarnings = tetrinoWarningsOf({ scout: sheetCtx.tetrinoScout, decision: tetrinoScout, recorded: tetrinoRecorded, onSheet: tetrinoOnSheet, rows, lawnSqft });
  // While the rooted tick is saved and the holds are read again, the sheet waits (a released line is not yet back).
  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  const missingReason = oneBreath.holdReason(addonCheck.holdReason(previewGuard.missingReason(missingRequirement({ sodWait, tetrinoBusy: tetrinoScoutBusy, noProductOk: noProductOkOf(newSod) || tetrinoScoutOnly, form, rows, guideHold, lawnSqft, areaHold, gaugeHeightIn, photosReady: progress.photosReady, missingPhotoLabel: progress.missingPhotoLabel || ADD_PHOTO, photosSkipped, assessed: progress.assessed, canConfirm: progress.canConfirm, assessmentId, assessmentReady, ctx, unusable, dictationPending, stockRow }))));
  const barAction = barActionFor({ missingReason, dictationPending, progress, block });
  const footerWarnings = [...lawnSizeWarnings(form.lawnSqft, propertyAreas.wholeLawn), ...limitWarningsOf(rows), ...heldPlaceWarningsOf(rows), ...tetrinoWarnings, ...missingAreaWarningsOf(rows, lawnSqft)];
  const buildBody = () => ({ ...completionBody({ newSod, form: addonCheck.withNote(form), rows, ctx: sheetCtx, assessmentId, gaugeHeightIn, lawnSqft, propertyAreas: propertyAreas.data, typed, tipsAvailable, guideCards: guideCardsOf(guide), guideChecks, chinchTap, tetrinoScout: sheetCtx.tetrinoScout && tetrinoRecorded ? tetrinoScout : null, customerText: wrapUp.fields(CUSTOMER_TEXT_FLAGS) }), ...addonCheck.notDoneField(), ...outlineReuse.field(), ...oneBreath.officeNoteField });
  usePrepareRecommendations({ base, request, ctx: sheetCtx, missingReason, locked, assessmentId, rows });
  const submitAfterClears = async () => {
    if (missingReason && !submission.hasPendingBody()) return;
    // The Wrap-up's review checks (the full form's); a stored attempt replays its body unchanged, so they skip it.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    const names = rows.map((row) => row.name).join(', ');
    submission.submit(buildBody, [names, confirmedLabel].filter(Boolean).join(' · '));
  };
  const submit = useFlushClearsBeforeSubmit({ clearFlushRef, onLock: onWrapChecking, onReady: submitAfterClears });
  // The tracer opens over the sheet, as the pest sheet's does.
  const openTracer = () => onOverlay(
    <TechTreatmentZoneModal
      serviceId={service.id}
      expectedPropertyId={ctx.visit && 'propertyId' in ctx.visit ? ctx.visit.propertyId : undefined}
      customerName={ctx.visit?.customerName || service?.customerName || 'Customer'}
      address={service.routedAddress || service.address || ''}
      lat={service.lat}
      lng={service.lng}
      lawnMode
      // A visit completed elsewhere while the map is open must refuse this
      // save (the row-lock check), as the Fast Complete report flow does.
      openVisitOnly
      onClose={() => onOverlay(null)}
      onSaved={() => setTraced(true)}
    />,
  );

  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps} showFieldContact
        contact={<CustomerContact service={service} visit={ctx.visit} request={request} />}>
        <ClockHeader enabled={phase1} since={onSiteAt} service={service} standardMinutes={20}><TimeOnSite since={onSiteAt} /></ClockHeader>
        <DraftStatusNote restored={Boolean(initialDraft)} saved={draft.hasDraft} />
        <SodBanner newSod={newSod} onRooted={confirmSodRooted} locked={locked} dictationPending={dictationPending} />
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={phase1} ctx={ctx} />
          <HotspotMemoryStrip enabled={phase1 && !(areas?.known?.length > 0)} hotspots={ctx.hotspotMemory} />
          <CustomerRequestStrip enabled={phase1} request={ctx.customerRequest} />
          {noteBlock}
          <section className="tech-visit-choice-section">
            <div className="tech-visit-section-head">
              <h3 className="tech-visit-section-title">Lawn assessment</h3>
            </div>
            <LawnAssessmentCompletionBlock
              ref={block}
              compact
              photosOptional={typed}
              service={blockService}
              request={request}
              disabled={locked || dictationPending}
              onConfirmed={onConfirmed}
              onReady={onReady}
              onProgress={setProgress}
              showGaugeReading={ctx.turfHeightCapture}
              gaugeHeightIn={gaugeHeightIn}
              onGaugeHeight={setGaugeHeightIn}
              technicianNotes={form.note}
              closeUpPrompt={!!ctx.treatmentGuide}
              troubleAnchor={troubleAnchor}
            />
          </section>
          {sheetCtx.tetrinoScout && (
            <TetrinoScoutSection
              value={tetrinoScout}
              onChange={changeTetrinoScout}
              onSave={saveTetrinoScout}
              busy={tetrinoScoutBusy}
              error={tetrinoScoutError}
              saved={tetrinoRecorded}
              locked={locked || dictationPending}
            />
          )}
          <ProductsSection
            ctx={sheetCtx} newSod={newSod} weedMix={weedMix} chinch={chinchDecision} areas={areas} onClearArea={clearArea} onTreatArea={treatArea} clearFlushRef={clearFlushRef} gov={gov} rows={rows} products={products} catalog={catalog} lawnSqft={lawnSqft} guide={guide} guideChecks={guideChecks} onGuideCheck={onGuideCheck} chinchTap={chinchTap} onChinchTap={onChinchTap} locked={locked || dictationPending} other={picker.button} popover={picker.popover} inlineSearch={picker.inlineSearch} lawnSize={{ value: form.lawnSqft, wholeLawn: propertyAreas.wholeLawn, onChange: (value) => setField('lawnSqft', value) }}
            propertyAreasSlot={<PropertyServiceAreas request={request} serviceId={serviceId} serviceLine="lawn" disabled={locked || dictationPending} refreshToken={propertyAreas.refreshToken} onMeasurements={propertyAreas.onMeasurements} onUnavailable={propertyAreas.onUnavailable} />}
          />
          <TreatmentZoneMapSection eligible={service.traceEligible !== false} traced={traced} hasCurrent={ctx.hasCurrentTreatmentZone} hasPrior={ctx.hasPriorTreatmentZone} reusableOutline={ctx.reusableOutline} outlineReuse={outlineReuse} disabled={locked || dictationPending} onOpen={openTracer} />
          <TreatmentAddonsSection check={addonCheck} locked={locked} />
          <CustomerHomeSection value={form.customerHome} locked={locked} onChange={(value) => { setField('customerHome', value); service?.driveway?.onCustomerHomeChange?.(value); }} />
          <CloseoutExtras wrapUp={wrapUp} optional={[tipsAvailable, blog.available, form.blogPost]} clip={{ service, request, locked }}>
            {tipsAvailable && <TipSection quiet library={tips} tipId={form.tipId} customTip={form.customTip} locked={locked} onPick={tipBlog.pickTip} mic={{ serviceId, onPendingChange: dictating.tip }} />}
            {(blog.available || form.blogPost) && <BlogPostSection quiet serviceId={serviceId} search={blog.search} value={form.blogPost} locked={locked} onChange={tipBlog.changeBlog} />}
          </CloseoutExtras>
        </fieldset>
        {/* Sprinklers and mowing day are for a lawn we keep coming back to: a one-time service asks neither (owner 2026-12-24). */}
        {!typed && (<><CustomerInfoCard key={service.id} serviceId={service.id} customerId={visitCustomerId(ctx.visit, service)} request={request} sections={['sprinklers']} locked={locked} style={{ margin: '12px 0 0' }} /><TechMowingDayCard service={service} request={request} eligible={ctx.mowDayCapture === true} locked={locked} /></>)}
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        {...footerFor({ barAction, missingReason, submission, submit })} warn={!!stockRow}
        warnings={footerWarnings} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} undoSend={ctx.undoSend} waiting={missingReason} />}
        coverProps={picker.coverProps}
      >
        {(stockRow || submission.error === STOCK_LOCKOUT_MESSAGE) && !locked && (
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" loading={checkingStock} onClick={checkStock}>Check stock</Button>
        )}
      </CompleteFooter>
      {picker.sheet}
    </div>
  );
}

// ── products ────────────────────────────────────────────────────────────────

// Each product on the sheet: the plan's, or one the tech added. A tap takes it off (a removed plan product is recorded as skipped) or
// puts it back; its rate and amount stand in sight.
function ProductsSection({ ctx, newSod = null, weedMix, chinch, areas = null, onClearArea, onTreatArea, clearFlushRef, gov, rows, products, catalog, lawnSqft, lawnSize, guide = null, guideChecks = {}, onGuideCheck, chinchTap = null, onChinchTap, locked, other, popover, inlineSearch, propertyAreasSlot }) {
  const { updateRow, addProduct } = products;
  const { lines, takeOff } = useProductLines({ ctx, catalog, rows, products });
  const notesOf = (row) => rowNotes(row, { ctx, newSod, weedMix, gov, rows });
  const waitingWeed = waitingWeedEntry({ visitId: ctx.visit?.id, newSod, addOns: ctx.addOns, weedMix, areas, guideCards: guideCardsOf(guide), guideChecks, gov, catalog, rows });
  const line = { ctx, areas, lawnSqft, chinch, chinchTap, gov, locked, notesOf, updateRow };
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={inlineSearch} />
      {ctx.plannedUnavailable && !rows.some((row) => row.planned) && (
        <p className="tech-visit-muted" role="status">The planned products could not be loaded. Add what you applied.</p>
      )}
      {newSod?.noWholeLawn && <p className="tech-visit-muted" role="status">{newSod.noWholeLawn}</p>}
      <LawnSizeField {...lawnSize} locked={locked} />
      {propertyAreasSlot}
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-pest-lines">
        {lines.map(({ row, off }) => <SheetProduct key={row.productId} row={row} off={off} onTap={() => (off ? products.putBack(row) : takeOff(row))} {...line} />)}
        {mixesOf(rows.filter(isWeedSpot)).map((mix) => <SheetWeedMix key={`mix-${mix[0].weedGroup}`} mix={mix} surfactant={weedMix?.surfactant} onRemove={() => mix.forEach(takeOff)} {...line} />)}
        {waitingWeed && <WeedMixCard rows={waitingWeed.rows} on={false} notes={[weedMix.note].filter(Boolean)} locked={locked} onChange={(sprayed) => waitingWeed.items.forEach((item) => addProduct(item.product, { planned: item, weedGroup: mixKeyOf(waitingWeed.items), guided: 'weeds', sprayed, ...(areas ? { source: 'tech_tap' } : {}) }))} />}
      </div>
      {areas && <KnownTroubleAreas known={areas.known} unavailable={areas.knownUnavailable} locked={locked} treatDisabled={gov.locked} clear={onClearArea} onTreat={onTreatArea} flushRef={clearFlushRef} />}
      <TreatmentGuide newSod={newSod} guide={guide} checks={guideChecks} onCheck={onGuideCheck} rows={rows} catalog={catalog} locked={locked} onAdd={addProduct} areas={areas} />
      <HeldLines items={splitHeldPlanned(uniquePlanned(ctx.planned), newSod).held} newSod={newSod} rows={rows} catalog={catalog} locked={locked} onAdd={addProduct} />
      <ProtocolAddOns newSod={newSod} addOns={ctx.addOns} month={ctx.addOnsMonth} weedMix={weedMix} weedShown={!!waitingWeed} chinch={chinch} areas={areas} guideCards={guideCardsOf(guide)} guideChecks={guideChecks} gov={gov} rows={rows} catalog={catalog} locked={locked} onAdd={addProduct} markChinch={ctx.lawnReportTies ? { tapped: chinchTap, onTap: onChinchTap } : null} />
      {!inlineSearch && <OtherProductButton {...other} popover={popover} />}
    </section>
  );
}

// A product's line, with what goes with it.
function SheetProduct({ row, off, onTap, ctx, areas, lawnSqft, chinch, chinchTap, gov, locked, notesOf, updateRow }) {
  const onChange = (patch) => updateRow(row.productId, patch);
  const notes = [notesOf(row).join(' '), ...(row.gateNotes || []), hasAmount(row) ? '' : 'No amount entered. It is recorded without one.'].filter(Boolean);
  return (
    <LawnProductLine row={row} state={off ? 'off' : 'on'} detail={lawnAmountText(inUsageUnit(row))} locked={locked} onTap={onTap}>
      {(editing) => (
        <>
          <ProductDetails row={row} methods={ctx.methods} lawnSqft={lawnSqft} locked={locked} onChange={onChange} editing={editing} />
          {row.placeRule && areas ? <PlaceControl areas={areas} row={row} locked={locked} onChange={(places) => onChange({ pickedPlaces: places })} /> : null}
          <SpotTargetControl row={row} config={ctx.spotTargets} chinch={chinch} chinchTap={chinchTap} takeAll={gov.takeAll} locked={locked} onChange={onChange} />
          {notes.map((text) => <p key={text} className="tech-visit-muted" role="status">{text}</p>)}
        </>
      )}
    </LawnProductLine>
  );
}

// The weed products of one mix, as one line. A surfactant left out for the heat has no row of its own to say so.
function SheetWeedMix({ mix, surfactant, areas, locked, notesOf, updateRow, onRemove }) {
  const onChange = (patch) => mix.forEach((row) => updateRow(row.productId, patch));
  const notes = [...mix.flatMap((row) => [...notesOf(row), ...(row.gateNotes || [])]), surfactant?.included === false && surfactant.note];
  return (
    <WeedMixCard rows={mix} notes={[...new Set(notes.filter(Boolean))]} locked={locked} onChange={onChange} onAmount={(row, patch) => updateRow(row.productId, patch)} onRemove={onRemove}>
      {mix[0].placeRule && areas ? <PlaceControl areas={areas} row={mix[0]} title="Weed spots" locked={locked} onChange={(places) => onChange({ pickedPlaces: places })} /> : null}
    </WeedMixCard>
  );
}

// What must stay in sight under a product: a label limit, a hold, a tank warning.
function rowNotes(row, { ctx, newSod, weedMix, gov, rows }) {
  const surfactantNote = weedMix?.surfactant;
  return [
    surfactantNote && row.weedGroup && sameId(surfactantNote.productId, row.productId) ? surfactantNote.note : takeAllRowNote(gov, row.productId),
    row.sodSwap?.reason,
    sodRowNote(newSod, row.productId),
    ...grassWarningsForProduct(ctx.grassProductWarnings, row.name),
    ...tankWarningsForRow(row, rows),
    row.placeRule && row.place ? '' : limitRowNote(gov, row.productId),
    heldRowNote(gov, row),
  ].filter(Boolean);
}

// The lines in a steady order: the plan's products where the plan lists them, then what the technician added. One taken off keeps its
// place, crossed out, until a tap puts it back.
function useProductLines({ ctx, catalog, rows, products }) {
  const [taken, setTaken] = useState([]);
  const planned = useMemo(() => plannedRows(ctx, catalog), [ctx, catalog]);
  const on = (row) => rows.some((other) => sameId(other.productId, row.productId));
  const takeOff = (row) => {
    const own = products.rows.find((other) => sameId(other.productId, row.productId));
    if (own && !own.weedGroup) setTaken((prev) => [...prev.filter((other) => !sameId(other.productId, own.productId)), own]);
    products.removeRow(row.productId);
  };
  const off = [...taken, ...planned.filter((row) => !taken.some((other) => sameId(other.productId, row.productId)))].filter((row) => !on(row));
  const place = (row) => {
    const at = planned.findIndex((other) => sameId(other.productId, row.productId));
    return at < 0 ? planned.length : at;
  };
  const lines = [...rows.filter((row) => !isWeedSpot(row)).map((row) => ({ row, off: false })), ...off.map((row) => ({ row, off: true }))]
    .sort((a, b) => place(a.row) - place(b.row));
  return { lines, takeOff };
}

// The weed mix before it is on the visit: its gallons stand on the sheet, and the first tap adds it. Null when there is a choice to make
// or a hold to read first (photos not confirmed, new sod, places that take different mixes): the month's list asks that (WeedSpotsEntry).
function waitingWeedEntry({ visitId, newSod, addOns, weedMix, areas, guideCards, guideChecks, gov, catalog, rows }) {
  const on = new Set(rows.map((row) => String(row.productId).toLowerCase()));
  const { showWeed, weedEntry, weedPlaces } = addOnsView({ addOns, weedMix, chinch: null, guideCards, guideChecks, gov, catalog, areas, on });
  const items = weedEntry || [];
  const oneMix = !areas || !weedMix?.byPlace || (weedPlaces?.length === areas.places.length && weedPlaces.every((place) => mixKeyOf(place.items) === mixKeyOf(items)));
  const ready = showWeed && items.length > 0 && oneMix && !gov.locked && !mixOn(items, on) && !items.some((item) => sodLineOf(newSod, item.productId));
  if (!ready) return null;
  return { items, rows: items.map((item) => ({ ...productRow(item.product, { added: true, planned: item, weedGroup: mixKeyOf(items), spotRules: true, visitId }), sprayedGallons: '' })) };
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

// "Also in October's protocol": the plan's opt-in products for this window,
// one tap each. Every word on a line is the plan's: the visit's substitute
// ("in place of" the original), the protocol line, the gate notes, the method
// and the rate. A product the sheet's catalog does not list cannot be built
// into a row and is left out; one already on the sheet reads as such.
// The add-ons the sheet's catalog can build into rows, split into the ones listed on their
// own and the Weed spots entry's (the products the server grouped are listed only as that
// entry; an entry whose products the catalog cannot all build is left out, like any add-on).
function splitAddOns(addOns, weedMix, catalog) {
  const byId = new Map((catalog || []).map((product) => [String(product.id).toLowerCase(), product]));
  const withProduct = (addOns || [])
    .map((item) => ({ ...item, product: byId.get(String(item.productId).toLowerCase()) || null }))
    .filter((item) => item.product);
  const grouped = new Set((weedMix?.groupProductIds || []).map((id) => String(id).toLowerCase()));
  const weedItems = (weedMix?.productIds || []).map((id) => withProduct.find((item) => sameId(item.productId, id)));
  return {
    items: withProduct.filter((item) => !grouped.has(String(item.productId).toLowerCase())),
    weedEntry: weedMix && weedItems.every(Boolean) ? weedItems : null,
    withProduct,
  };
}

// GATE_LAWN_TROUBLE_AREAS: the places the Weed spots entry can add for, each with what that place takes (the server's decision at
// that place), or null (no places: the one tap as before). A known weed area's place leads.
function weedPlaceChoices({ weedMix, areas, withProduct }) {
  if (!areas || !weedMix?.byPlace) return null;
  const known = knownPlacesOfType(areas, 'weeds');
  return areas.places.map((place) => {
    const decision = weedMix.byPlace[place.id];
    if (!decision || !['lead', 'replacement'].includes(decision.mode)) return null;
    const items = (decision.productIds || []).map((id) => withProduct.find((item) => sameId(item.productId, id)));
    return items.length && items.every(Boolean) ? { ...place, items, known: known.has(place.id) } : null;
  }).filter(Boolean).sort((a, b) => Number(b.known) - Number(a.known));
}

// The places the chinch entry can add for (the product each place takes), or null.
function chinchPlaceChoices({ chinch, areas }) {
  if (!areas || !chinch?.byPlace) return null;
  const known = knownPlacesOfType(areas, 'chinch');
  return areas.places.map((place) => {
    const item = chinch.byPlace[place.id]?.item;
    return item ? { ...place, item, known: known.has(place.id) } : null;
  }).filter(Boolean).sort((a, b) => Number(b.known) - Number(a.known));
}

const mixOn = (items, on) => items.some((item) => on.has(String(item.productId).toLowerCase()));

// What the add-ons group lists. A product a visible card owns is on the card, not here; a card the
// guide shows for the weed mix or the chinch bugs IS that entry, so it is not listed twice. Nothing
// to add (the limit is reached) is still said, as a line.
const weedAllOn = (places, items, on) => (places?.length ? places.every((place) => mixOn(place.items, on)) : items.length > 0 && items.every((item) => mixOn([item], on)));
function addOnsView({ addOns, weedMix, weedShown, chinch, guideCards, guideChecks, gov, catalog, areas = null, on }) {
  const split = splitAddOns(addOns, weedMix, catalog);
  const weedPlaces = weedPlaceChoices({ weedMix, areas, withProduct: split.withProduct });
  // A lawn can take two mixes (the first is at its yearly limit on one side): with one on the sheet, the other stays one tap away here.
  const secondMix = !!weedPlaces?.some((place) => mixOn(place.items, on)) && weedPlaces.some((place) => !mixOn(place.items, on));
  const cardShown = (kind) => !!guideCards?.some((card) => card.kind === kind) && guideChecks[kind] !== 'none';
  return {
    // Before the guide has answered a governed product waits in the list; after, the ones the latest
    // decision does not release to the list are not listed.
    items: split.items.filter((item) => {
      const id = String(item.productId).toLowerCase();
      return !gov.takeAll.has(id) && (gov.locked || !gov.hidden.has(id));
    }),
    weedEntry: split.weedEntry,
    // Its own line has it while it waits for its gallons and once it is on the sheet.
    showWeed: !weedShown && !weedAllOn(weedPlaces, split.weedEntry || [], on) && (!cardShown('weeds') || secondMix) && !!weedMix && (split.weedEntry?.length > 0 || (!weedMix.productIds.length && !!weedMix.note)),
    showChinch: !cardShown('chinch') && !!chinch,
    weedPlaces,
    chinchPlaces: chinchPlaceChoices({ chinch, areas }),
  };
}

function ProtocolAddOns({ newSod = null, addOns, month, weedMix = null, weedShown, chinch = null, areas = null, guideCards = null, guideChecks = {}, gov = NO_GOVERNANCE, rows, catalog, locked, onAdd, markChinch = null }) {
  const titleId = useId();
  const on = new Set(rows.map((row) => String(row.productId).toLowerCase()));
  const { items, weedEntry, showWeed, showChinch, weedPlaces, chinchPlaces } = addOnsView({ addOns, weedMix, weedShown, chinch, guideCards, guideChecks, gov, catalog, areas, on });
  const placeLabels = areas ? Object.fromEntries(areas.places.map((place) => [place.id, place.label])) : {};
  if (!items.length && !showWeed && !showChinch) return null;
  const monthName = month ? MONTH_NAMES[month - 1] : null;
  return (
    <div className="tech-protocol-addons" role="group" aria-labelledby={titleId}>
      <div className="tech-protocol-addons-head">
        <h4 id={titleId} className="tech-protocol-addons-title">{monthName ? `Also in ${monthName}’s protocol` : 'Also in this month’s protocol'}</h4>
        <p className="tech-visit-muted">Tap what you applied.</p>
      </div>
      {showWeed && (
        <WeedSpotsEntry newSod={newSod} weedMix={weedMix} items={weedEntry || []} places={weedPlaces} labels={placeLabels} on={on} locked={locked} waiting={gov.locked} onAdd={onAdd} />
      )}
      {showChinch && <ChinchFoundEntry newSod={newSod} chinch={chinch} catalog={catalog} places={chinchPlaces} labels={placeLabels} on={on} locked={locked} waiting={gov.locked} onAdd={onAdd} markChinch={markChinch} />}
      {items.map((item) => (
        <AddOnLine
          key={item.productId}
          item={item}
          sod={sodLineOf(newSod, item.productId)}
          onSheet={on.has(String(item.productId).toLowerCase())}
          // A product a guide card may own waits for the card (the fresh guide), then follows it.
          waiting={gov.locked && gov.governed.has(String(item.productId).toLowerCase())}
          unreadableNote={gov.unreadable.has(String(item.productId).toLowerCase()) ? gov.unreadableNote : ''}
          locked={locked}
          onAdd={onAdd}
        />
      ))}
    </div>
  );
}

// One opt-in product of the month: its name, how and at what rate it goes down, and its tap.
function AddOnLine({ item, sod, onSheet, waiting, unreadableNote = '', locked, onAdd }) {
  const rate = Number(item.ratePer1000) > 0 && item.rateUnit ? `${item.ratePer1000} ${unitLabel(item.rateUnit)} per 1,000 sq ft` : '';
  const look = sodAddLook(sod);
  const why = [
    // The hold's reason (or the part-of-lawn skip note) leads the line.
    sodWords(sod),
    // Short on purpose (owner 2026-10-30): the protocol line, the substitution and the gate notes show on the row once added.
    item.applicationMethod ? methodLabel(item.applicationMethod) : '',
    rate,
    // A product whose limit read failed is never silent: the one wording says what to do.
    unreadableNote,
  ].filter(Boolean).join(' · ');
  return (
    <div className={look.className}>
      <span className="tech-protocol-addon-text">
        <span className="tech-protocol-addon-name">{item.product.name}</span>
        <span className="tech-visit-muted">{waiting ? CONFIRM_FIRST : onSheet ? 'On the sheet' : why}</span>
      </span>
      {!waiting && (
        <Button
          type="button"
          variant="secondary"
          className="tech-visit-action tech-protocol-addon-add"
          aria-label={onSheet ? `${item.product.name} is on the sheet` : `Add ${item.product.name}${look.suffix}`}
          disabled={locked || onSheet}
          onClick={() => onAdd(item.product, { planned: item })}
        >
          {onSheet ? '✓' : look.label}
        </Button>
      )}
    </div>
  );
}

// What a guide-governed tap (and a held search row) says until the fresh guide has answered (the sheet's order is assessment first).
const CONFIRM_FIRST = 'Confirm the photos first.';
const NO_WAITING = [];

// "Weed spots": the server's one entry for the weed mix (lib: lawn-weed-mix.js). One tap
// opens the rows it names (each seeded from its own plan item, as a single add-on is) and
// they share one card. With nothing to add (the yearly limit is reached) it is a line only.
function WeedSpotsEntry({ newSod, weedMix, items, places = null, labels = {}, on, locked, waiting = false, onAdd }) {
  // What a tap adds: with places (GATE_LAWN_TROUBLE_AREAS) one set per place, each tap naming its place; else the one set.
  // A place whose mix is on the sheet is offered no more (its card has the place chips); a place that takes another mix still is.
  const sets = places || [{ id: '', items }].filter((set) => set.items.length);
  const open = sets.filter((set) => (places ? !mixOn(set.items, on) : set.items.some((item) => !mixOn([item], on))));
  const done = sets.length > 0 && !open.length;
  const shown = open.length && open.length < sets.length ? open[0].items : items;
  const names = shown.map((item) => item.product.name).join(', ');
  // What differs by place (a place at its limit, a place that takes the replacement) is said by place.
  const byPlace = places ? Object.entries(weedMix.byPlace || {}).filter(([, d]) => d.note && d.note !== weedMix.note) : [];
  // The entry's products are one weed killer class, so one hold line speaks for them.
  const sod = items.map((item) => sodLineOf(newSod, item.productId)).find(Boolean);
  const look = sodAddLook(sod);
  const line = [done ? 'On the sheet' : names, sodWords(sod), weedMix.note, ...byPlace.map(([id, d]) => `${labels[id] || id}: ${d.note}`)];
  const add = (option) => {
    option.items.forEach((item) => onAdd(item.product, { planned: item, weedGroup: mixKeyOf(option.items), guided: 'weeds', ...(places ? { source: 'tech_tap', place: option.id } : {}) }));
  };
  return (
    <div className={look.className}>
      <span className="tech-protocol-addon-text">
        <span className="tech-protocol-addon-name">Weed spots</span>
        <span className="tech-visit-muted">{waiting ? CONFIRM_FIRST : line.filter(Boolean).join(' · ')}</span>
      </span>
      {sets.length > 0 && !waiting && (places && !done
        ? <PlaceAddButtons choices={open} locked={locked} ariaPrefix="Add weed spots" onPick={(placeId) => add(open.find((choice) => choice.id === placeId))} />
        : (
          <Button type="button" variant="secondary" className="tech-visit-action tech-protocol-addon-add" aria-label={done ? 'Weed spots are on the sheet' : `Add weed spots${look.suffix}`} disabled={locked || done} onClick={() => add(open[0])}>
            {done ? '✓' : look.label}
          </Button>
        ))}
    </div>
  );
}

// The catalog product a plan-shaped item stands for. A product the sheet's catalog does not list
// still opens as a row, built from the item's name, like a planned row (plannedRows).
const catalogProductFor = (item, catalog) => (catalog || []).find((product) => sameId(product.id, item.productId)) || { id: item.productId, name: item.name || 'Product' };

// The guide's cards, or null while there is no guide.
const guideCardsOf = (guide) => (guide ? guide.cards : null);

// The plan's notes for the products a card offers (a watering hold), each once.
const gateNotesOf = (items) => [...new Set(items.flatMap((item) => item.gateNotes || []))];

// Every product a card offers is on the sheet (a half-added weed mix is not: its tap finishes it).
// What each place takes, said by place, only when the places differ from one another ("Front: Blind Herbicide", "Back: Lead WG, ...").
function placeSets(card, areas) {
  const entries = cardPlaceEntries(card);
  const sets = entries.map(([id, entry]) => [id, entry.items.map((item) => item.name).join(', ')]);
  if (!areas || new Set(sets.map(([, names]) => names)).size < 2) return [];
  return sets.map(([id, names]) => `${areas.places.find((place) => place.id === id)?.label || id}: ${names}`);
}

// What the completion's guide record says of one card: the products actually added (a flat list of ids, as for any card) and, for a card
// taken at a place, the place as an extra field. One rule for every card: the record's place is the place of the row the card added. A card
// with a set per place (weeds, chinch) records the set of the place the tech took; any other card (fungus, take-all, caterpillar, dry spot)
// records the place its own row carries. A card not taken, or whose row has no place, records exactly what it always did.
function guideRecordCard(card, { checks, on, rows }) {
  const record = { kind: card.kind, shown: true, checked: checks[card.kind] || null, taken: cardOnSheet(card, on), productIds: card.productIds };
  if (!record.taken) return record;
  const onSheet = (item) => on.has(String(item.productId).toLowerCase());
  const taken = cardPlaceEntries(card).filter(([, entry]) => entry.items.every(onSheet));
  if (!taken.length) {
    const ids = lowerIds(card.productIds);
    const place = rows.find((row) => row.place && ids.includes(String(row.productId).toLowerCase()))?.place;
    return place ? { ...record, place } : record;
  }
  // Several places can share one set; the place is the one the rows of that set carry.
  const placeOf = ([, entry]) => rows.find((row) => sameId(row.productId, entry.items[0].productId))?.place;
  const [place, entry] = taken.find((candidate) => placeOf(candidate) === candidate[0]) || taken[0];
  return { ...record, productIds: entry.items.map((item) => item.productId), place };
}

const cardOnSheet = (card, on) => {
  const everyOn = (ids) => ids.length > 0 && ids.every((id) => on.has(String(id).toLowerCase()));
  const places = cardPlaceEntries(card);
  // With places, a card is taken once ANY place's own set is on the sheet.
  return places.length ? places.some(([, entry]) => everyOn(entry.items.map((item) => item.productId))) : everyOn(card.productIds);
};

// "Suggested from this lawn" (GATE_LAWN_TREATMENT_GUIDE): one card per photo finding. The server
// decided every word and every product; this renders them and performs the taps. A card with a
// check asks the tech to do it first: "Found at the edge. Add it" opens the product as a spot row (the
// same path as a single add-on tap) and "Nothing found" dismisses the card. The weed card is the
// Weed spots entry's own tap. Nothing is added by itself.
// The new-sod words for a guide card: the hold reason (or the part-of-lawn note) of every product the card can add, each once.
function sodCardWords(card, newSod) {
  const items = [...(card.items || []), ...Object.values(card.byPlace || {}).flatMap((decision) => decision?.items || [])];
  return [...new Set(items.map((item) => sodWords(sodLineOf(newSod, item.productId))).filter(Boolean))];
}

function TreatmentGuide({ newSod = null, guide, checks, onCheck, rows, catalog, locked, onAdd, areas = null }) {
  const titleId = useId();
  const cards = guideCardsOf(guide);
  if (!cards) return null;
  const visible = cards.filter((card) => checks[card.kind] !== 'none');
  // Cards that were all dismissed leave nothing to show; a lawn with no findings says so.
  if (cards.length && !visible.length) return null;
  const on = new Set(rows.map((row) => String(row.productId).toLowerCase()));
  // The tap adds what THIS card names (the fresh read), the weed card's rows as the entry's rows.
  const add = (card) => {
    card.items.forEach((item) => onAdd(catalogProductFor(item, catalog), { planned: item, guided: card.kind, source: 'guide_card', ...(card.kind === 'weeds' ? { weedGroup: mixKeyOf(card.items) } : {}) }));
    if (card.check) onCheck(card.kind, 'found');
  };
  // GATE_LAWN_TROUBLE_AREAS: a card with a decision per place adds a place's own set with one tap on the place (the weeds card as
  // the Weed spots entry, the chinch card as the chinch entry), so a place that needs the replacement or the second product is
  // never out of reach.
  const addAt = (card, placeId) => {
    card.byPlace[placeId].items.forEach((item) => onAdd(catalogProductFor(item, catalog), {
      planned: item, guided: card.kind, source: 'guide_card', place: placeId, ...(card.kind === 'weeds' ? { weedGroup: mixKeyOf(card.byPlace[placeId].items) } : {}),
    }));
    if (card.check) onCheck(card.kind, 'found');
  };
  const placeChoices = (card) => {
    if (!areas) return [];
    const known = knownPlacesOfType(areas, card.kind === 'weeds' ? 'weeds' : 'chinch');
    return cardPlaceEntries(card)
      .map(([id]) => ({ id, label: areas.places.find((place) => place.id === id)?.label || id, known: known.has(id) }))
      .sort((a, b) => Number(b.known) - Number(a.known));
  };
  return (
    <div className="tech-protocol-addons tech-guide" role="group" aria-labelledby={titleId}>
      <div className="tech-protocol-addons-head">
        <h4 id={titleId} className="tech-protocol-addons-title">Suggested from this lawn</h4>
        <p className="tech-visit-muted">From the photos you confirmed. Tap what you applied.</p>
      </div>
      {!cards.length && <p className="tech-guide-empty tech-visit-muted" role="status">{guide.noteUnread ? 'Nothing extra suggested from the photos.' : 'Nothing extra suggested from the photos or your note.'}</p>}
      {visible.map((card) => {
        const onSheet = cardOnSheet(card, on);
        return (
          <div key={card.kind} className="tech-guide-card" role="group" aria-label={`${card.title} suggestion`}>
            <p className="tech-protocol-addon-name">{card.title}</p>
            <p className="tech-visit-muted">{card.finding}</p>
            {card.check && <p className="tech-guide-check">{card.check}</p>}
            {card.detail && <p className="tech-visit-muted">{card.detail}</p>}
            {gateNotesOf(card.items).map((gateNote) => <p key={gateNote} className="tech-visit-muted">{gateNote}</p>)}
            {card.note && <p className="tech-visit-muted" role="status">{card.note}</p>}
            <ChinchNymphConfirmCheckbox kind={card.kind} locked={locked} />
            {/* What the new-sod holds say about a product this card names, before its action. */}
            {!onSheet && sodCardWords(card, newSod).map((words) => <p key={words} className="tech-visit-status--warn" role="status">{words}</p>)}
            {placeSets(card, areas).map((line) => <p key={line} className="tech-visit-muted">{line}</p>)}
            {/* A check-only card (take-all, no trouble area on file) has no product to add. */}
            <div className="tech-guide-actions">
              {card.actionLabel && !onSheet && placeChoices(card).length > 0 && (
                <PlaceAddButtons choices={placeChoices(card)} locked={locked} ariaPrefix={card.actionLabel} onPick={(placeId) => addAt(card, placeId)} />
              )}
              {card.actionLabel && (onSheet || placeChoices(card).length === 0) && (
                <Button
                  type="button"
                  variant="secondary"
                  className="tech-visit-action tech-protocol-addon-add"
                  aria-label={onSheet ? `${card.title}: on the sheet` : undefined}
                  disabled={locked || onSheet}
                  onClick={() => add(card)}
                >
                  {onSheet ? 'On the sheet' : card.actionLabel}
                </Button>
              )}
              {card.dismissLabel && !onSheet && (
                <Button type="button" variant="secondary" className="tech-visit-action tech-protocol-addon-add" disabled={locked} onClick={() => onCheck(card.kind, 'none')}>
                  {card.dismissLabel}
                </Button>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

// "Chinch bugs found at the edge of damage": the standing entry of the optional list in every month (owner 2026-10-08).
// Any chinch bugs the tech finds are treated in any month without asking the office; the photo
// card is seasonal, this tap is not. The server picked the product (Arena, else the bifenthrin
// product at the Arena yearly limit) and says why; with nothing to add it is a line only.
// The button's states: not on the sheet (Add), on the sheet and markable while the ties are live (Found), on the sheet (✓). A state is a row
// of this table, so a new state is a new row.
const CHINCH_BUTTON = {
  add: { aria: 'Add chinch bug treatment', text: 'Add', disabled: false },
  mark: { aria: 'Chinch bugs found: mark the treatment on the sheet', text: 'Found', disabled: false },
  done: { aria: 'Chinch bug treatment is on the sheet', text: '✓', disabled: true },
};

function ChinchNymphConfirmCheckbox({ kind = 'chinch', waiting = false, locked }) {
  const { confirmed, setConfirmed, month } = useContext(ChinchNymphsContext);
  if (kind !== 'chinch' || waiting || !(month >= 4 && month <= 10) || typeof setConfirmed !== 'function') return null;
  return (
    <label className="ui-choice-label tech-visit-choice" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minHeight: 44, marginTop: 4 }}>
      <input type="checkbox" checked={confirmed === true} disabled={locked} onChange={(e) => setConfirmed(e.target.checked)} style={{ width: 18, height: 18 }} />
      <span>Live chinch bug nymphs confirmed</span>
    </label>
  );
}

function ChinchFoundEntry({ newSod, chinch, catalog, places, labels, on, locked, waiting, onAdd, markChinch }) {
  const { item, note } = chinch;
  // What a tap can add: with places (GATE_LAWN_TROUBLE_AREAS) one product per place, each tap naming its place; else the one product.
  const options = places || (item ? [{ id: '', item }] : []);
  const offered = [item, ...Object.values(chinch.byPlace || {}).map((decision) => decision.item)];
  const onSheetItem = offered.find((product) => product && on.has(String(product.productId).toLowerCase()));
  const onSheet = !!onSheetItem;
  // While the report ties are live, a product already on the sheet (it came from another card) can still be tapped "found": the tap
  // marks it as the technician's chinch find; it adds no row. Tapped once, it reads ✓.
  const canMark = onSheet && !!markChinch && markChinch.tapped !== String(onSheetItem.productId).toLowerCase();
  const button = CHINCH_BUTTON[canMark ? 'mark' : (onSheet ? 'done' : 'add')];
  const names = [...new Set(options.map((option) => option.item.name))];
  // What differs by place (a place at its limit, a place that takes the second product) is said by place.
  const byPlace = Object.entries(chinch.byPlace || {}).filter(([, d]) => d.note && d.note !== note);
  // A chinch product a hold covers (Dylox at the end of the ladder) says so; the tap still works.
  const sod = options.map((option) => sodLineOf(newSod, option.item.productId)).find(Boolean);
  const line = [names.length ? `${names.join(' or ')}, spot treatment` : null, sodWords(sod), ...(item?.gateNotes || []), note, ...byPlace.map(([id, d]) => `${labels[id] || id}: ${d.note}`)];
  const add = (option) => {
    onAdd(catalogProductFor(option.item, catalog), { planned: option.item, guided: 'chinch', ...(places ? { source: 'tech_tap', place: option.id } : {}) });
    if (markChinch) markChinch.onTap(option.item.productId);
  };
  const press = () => (canMark ? markChinch.onTap(onSheetItem.productId) : add(options[0]));
  return (
    <div className="tech-protocol-addon">
      <span className="tech-protocol-addon-text">
        <span className="tech-protocol-addon-name">Chinch bugs found at the edge of damage</span>
        <span className="tech-visit-muted">{waiting ? CONFIRM_FIRST : onSheet ? 'On the sheet' : line.filter(Boolean).join(' · ')}</span>
        <ChinchNymphConfirmCheckbox waiting={waiting} locked={locked} />
      </span>
      {options.length > 0 && !waiting && (places && !onSheet
        ? <PlaceAddButtons choices={places} locked={locked} ariaPrefix="Add chinch bug treatment" onPick={(placeId) => add(places.find((choice) => choice.id === placeId))} />
        : <Button type="button" variant="secondary" className="tech-visit-action tech-protocol-addon-add" aria-label={button.aria} disabled={locked || button.disabled} onClick={press}>{button.text}</Button>)}
    </div>
  );
}

// The area a spot row went down on: one optional box (owner 2026-10-30). The tech fills in the
// amount he used; an area, when he knows it, figures the amount if he left it empty.
function SpotAreaControl({ value, locked, onChange }) {
  const areaId = useId();
  return (
    <div role="group" aria-label="Area sprayed" className="tech-spot-area">
      <label htmlFor={areaId} className="tech-product-editor-label">{SPOT_AREA_LABEL}</label>
      <Input
        id={areaId}
        className="tech-visit-control tech-product-amount-input"
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
        disabled={locked}
        value={value ?? ''}
        onChange={(e) => onChange(e.target.value)}
      />
    </div>
  );
}

// Under a product: its rate, and only what the sheet cannot know. An amount from the plan or the lawn's size opens with a tap on it.
function ProductDetails({ row, methods, lawnSqft, locked, onChange, editing }) {
  const amountId = useId();
  const shown = inUsageUnit(row);
  // The whole lawn is in the box above; a planned product's own different area is said here.
  const area = requirementOf(row)?.unit === 'sqft' ? areaOf(row, lawnSqft) : null;
  const rate = lawnRateText(shown, rateOf(row) || rateWorkedOut(shown, area));
  return (
    <>
      {rate && <p className="tech-visit-muted">{rate}</p>}
      {(editing || !isWorkedOut(row)) && <AmountEntry id={amountId} row={shown} locked={locked} oneUnit onChange={(patch) => onChange({ amountUnit: shown.amountUnit, amountPicked: true, ...patch })} />}
      {row.spotRule && !row.spotExempt && <SpotAreaControl value={row.spotSqft} locked={locked} onChange={(value) => onChange({ spotSqft: value })} />}
      {(row.added || !row.method) && <MethodSection row={row} methods={fittingChoices(methods, row.product, 'lawn', [row.plannedMethod, row.method])} locked={locked} onChange={onChange} layout="select" />}
      {area && area !== lawnSqft ? <p className="tech-visit-muted">{`Planned area, ${area.toLocaleString('en-US')} sq ft`}</p> : null}
      {row.protocolNote && <p className="tech-visit-muted">{row.protocolNote}</p>}
    </>
  );
}
