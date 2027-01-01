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
//     The products stand in four tabs (LawnProductTabs.jsx, owner 2026-12-28): Herbicide, Fungicide, Insecticide, Fertilizer. On a
//     recurring lawn the month's own are first (the plan's rows and the context's `plannedProducts.addOns`, or its `monthProductIds`
//     where no program is assigned), then what is in stock, low, out. A tap saves one and its amount is on its card; the plan's are on
//     already. Every card has Order (QuickOrder.jsx), and the surfactant is a box on the products that take it.
//     An add-on is seeded from its plan item and is never recorded as a skipped plan product.
//     Nobody types an amount on a fast complete (owner 2026-10-05): a row with no
//     plan quantity is figured from the catalog's rate per 1,000 sq ft times
//     the area it goes down on (derivedAmount), and says so under the box; a
//     typed amount wins. No area box:
//     every lawn visit treats the whole lawn, so a sprayed or spread product
//     goes down on its own planned area or the visit property's saved
//     whole-lawn area (/complete requires one);
//     With the context's `spotRules` (GATE_LAWN_SPOT_RULES, owner 2026-10-08) a
//     spot spray is entered in the gallons sprayed (owner 2026-12-26: "it needs to be based on the gallons they use"): the sheet
//     shows what goes in each gallon and works out the amount. A row the tech added starts at the gallons the whole lawn takes. A
//     product with no water rate on file goes down in the usual 2 gallons per 1,000 sq ft, and one with no rate takes the amount. The
//     sprays of a tab share one tank. Its amount, gallons or square feet, whichever was entered last, works out the other two for every
//     product in it (lawn-spray-entry.js). A spot spray's worked-out square feet go to /complete beside its area, never as it.
//     No row asks where on the lawn it went (owner 2026-12-26).
//     With the context's `treatmentGuide` (GATE_LAWN_TREATMENT_GUIDE, owner 2026-10-08),
//     once the assessment is confirmed the sheet asks the server for "Suggested from
//     this lawn": one card per photo finding (the finding, the check to do first, the
//     product, one tap), under the product tabs. Nothing else waits for it. The rules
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
//     thing missing: Add Front photo, Confirm photos, Add the products applied.
//     The first two it does itself (the photo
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
import { atVisitRate, visitRate, visitRateIn } from '../../lib/visit-rates';
import { FieldSwitchRow } from './FieldSwitch';
import useVisitPicks from './useVisitPicks';
import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import AdminLink from '../admin/AdminLink';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import { useProductWarnings, useQuiet, useWarned } from '../ProductWarnings';
import { bahiaStop, mixingOnly, withoutLimit } from '../../lib/quiet-notes';
import CloseoutExtras from './CloseoutExtras';
import { CustomerRequestStrip, DrivewayProgressStrip, HandoffAndMessages, HotspotMemoryStrip, StagedSheetBody, customerRequestFromContext, fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, hotspotMemoryFromContext, onSiteSinceOf, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck } from './FastCompleteSpeedParts';
import useTipBlogPairing from './useTipBlogPairing';
import useLawnFastDraft, { applyLawnProductDraft, readLawnFastDraft, serializeLawnProductEdits, useClearLawnDraftOnSave } from './useLawnFastDraft';
import { TreatmentZoneMapSection } from './LawnFastCloseoutParts';
import { initialCustomerHomeOf } from './SameDrivewayParts';
import { CaptureButtons } from './VisitCapture';
import useVisitCapture from '../../hooks/useVisitCapture';
import VisitPhotoReview from './VisitPhotoReview';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { VoiceFillReview, useLawnVoiceFill, useNoteClip } from './FastCompleteVoiceFill';
import { OneBreathCloseoutStrip, useOneBreathCloseout } from './OneBreathCloseoutAssist';
import { rowsShowSpray } from '../../lib/spray-evidence';
import { reentryProductsOf } from '../../lib/fast-complete-wrap-up';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import lawnNamedWeeds from '@lawn-named-weeds';
import LawnAssessmentCompletionBlock from '../lawn/LawnAssessmentCompletionBlock';
import { SheetDraftContext } from '../../hooks/useSheetDraft';
import { useLawnTroubleAnchor } from './LawnTroubleAnchorStrip';
import CustomerInfoCard from '../visit/CustomerInfoCard';
import TechMowingDayCard from './TechMowingDayCard';
import { LAWN_FINDINGS_TYPE } from '../../lib/lawn-fast-complete';
import { detectServiceCategory } from '../../lib/service-colors';
import { LAWN_DEFAULT_AREAS, knownLawnArea, lawnEstimated } from '../../lib/lawn-completion';
import { normalizeApplicationMethod } from '@application-method';
import { defaultApplicationMethodForLine, resolveRatePrefill } from '../../lib/product-rate-prefill';
import {
  UNIT_CHOICES, hasAmount, measureUnit, noAmountNote, productUnits, stockHolds,
} from '../../lib/fast-complete-products';
import { submittedAmount } from '../../lib/measure-units';
import {
  CLOSED_VISIT_STATUSES, Chip, ChoiceSection, CompleteFooter, FastCompleteFrame, OtherProductButton, SheetHeader, useFastCompleteCloseGuard,
  DraftStatusNote, RecoveredCompletion, RecoveryOnlyView, SavedView, VisitBody, TimeOnSite, TipSection, VisitNote, fittingChoices, methodChoicesOf, rateUnitForRecord, refusalWithoutContext, startMethodFor, submissionHolds,
  techTipsOf, unitLabel, useDictationSources, useProductPicker, useTipLibrary, visitChangedSinceSchedule, withFreshStock,
  SEND_LABEL,
} from './FastCompleteParts';
import { LawnSizeField } from './LawnProductLine';
import ProductsHead from './ProductsHead';
import { BlogPostSection, CollectPayment, useBlogPostOffer } from './FastCompleteReport';
import { useCustomerFromNote } from './TalkVisitLines';
import TechTreatmentZoneModal from './TechTreatmentZoneModal';
import { useLawnOutlineReuseSkip } from './OptionalOutlineReuseBanner';
import { HeldLines, SodBanner } from './LawnSodParts';
import { newSodOf, sodLineOf, sodRowNote, sodWords, splitHeldPlanned } from '../../lib/lawn-sod-sheet';
import { grassWarningsForProduct } from '../../lib/lawn-product-grass-warnings';
import { surfactantSpotPlan, tankWarningsForRow } from '../../lib/lawn-tank-warnings';
import { MAX_GALLONS, convertAmount, gallonsDose, gallonsOf, isGallonSpot, withLawnGallons, perGallonOf } from '../../lib/lawn-weed-gallons';
import { inSharedWater, surfactantOf, takesSurfactant, tankKeyOf, withSurfactantMethod } from '../../lib/lawn-product-tabs';
import { asksSqft, entryRecord, fromDraft, gallonsEntry, heirOf, isTypedOver, mixOn, pastLawn, recordedSqft, sizeKept, sqftBox, stampEntries, tankGallons, withEntries, withGallonsArea } from '../../lib/lawn-spray-entry';
import LawnProductTabs from './LawnProductTabs';
import { areaRateOf, tankRateOf } from '../../lib/spray-gallons';
import { MOST_LAWN_GALLONS, atLawnSize, dialText, inUsageUnit, lawnRateText, lawnSizeWarnings, lawnTank, rateWorkedOut, spotAmountText, treatedSqftOf, visitLawnSqft } from '../../lib/lawn-sheet-rows';
import { lawnGallonsPatch } from './SprayGallons';
import { spotTargetsOf, targetBodyFields } from '../../lib/lawn-spot-target';
import { troubleAreasOf } from '../../lib/lawn-trouble-places';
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
function runPlainRefusalCallbacks(err, onAreaChanged) {
  if (err?.code === 'property_service_area_changed') onAreaChanged?.current?.();
}

function handleStagedPollFailure(res, onAreaChanged) {
  const failedStaged = res?.staged?.status === 'failed' ? res.staged : null;
  if (!failedStaged?.result?.code) return res;
  const stagedErr = { ...failedStaged.result, status: failedStaged.resultStatus };
  const message = plainRefusalMessage(stagedErr);
  if (message) failedStaged.lastError = message;
  runPlainRefusalCallbacks(stagedErr, onAreaChanged);
  return res;
}

function plainErrors(request, onAreaChanged) {
  return async (path, options) => {
    try {
      const res = await request(path, options);
      return handleStagedPollFailure(res, onAreaChanged);
    } catch (err) {
      const message = plainRefusalMessage(err);
      if (message && err) err.message = message;
      runPlainRefusalCallbacks(err, onAreaChanged);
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
const chinchShape = (chinch) => {
  const item = chinch?.item?.productId ? chinch.item : null;
  const rungIds = Array.isArray(chinch?.rungIds) ? chinch.rungIds : [];
  const unreadableIds = Array.isArray(chinch?.unreadableIds) ? chinch.unreadableIds : [];
  // The rungs a limit that was READ closed, and of those the ones whose own limit closes them (limitClosedIds).
  const blockedIds = Array.isArray(chinch?.blockedIds) ? chinch.blockedIds : [];
  const limited = Array.isArray(chinch?.limitedIds) ? { limitedIds: chinch.limitedIds } : {};
  // Each limited rung's own words (an interval says how long to wait), for its warning when the guide's answer is not there.
  const messages = chinch?.limitMessages && typeof chinch.limitMessages === 'object' && !Array.isArray(chinch.limitMessages) ? { limitMessages: chinch.limitMessages } : {};
  return item || chinch?.note ? { item, note: chinch.note || null, rungIds, unreadableIds, blockedIds, ...limited, ...messages } : null;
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
const PLAN_CONTEXT_FIELDS = ['planned', 'addOns', 'addOnsMonth', 'monthProductIds', 'plannedUnavailable', 'weedMix', 'chinch', 'tetrinoScout', 'guidedProductIds', 'takeAllProductIds', 'group11HeldProductIds', 'troubleAreas'];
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
    // A recurring lawn with no program to start from: the month's products to put first in the tabs.
    monthProductIds: Array.isArray(planned.monthProductIds) ? planned.monthProductIds : [],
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

export function contextFrom(data, service) {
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

const chinchNymphsQuery = (confirmed) => (confirmed ? '&confirmedChinchNymphs=1' : '');
// The note's dictation outcome tracker. FastCompleteLawnSheet owns it because the form is gone by the time the visit is saved.
const NoteOutcomeContext = createContext(null);
const ChinchNymphsContext = createContext({ confirmed: false, setConfirmed: null, month: null });
function ChinchNymphsProvider({ month, children }) {
  const [confirmed, setConfirmed] = useState(false);
  const value = useMemo(() => ({ confirmed, setConfirmed, month }), [confirmed, month]);
  return <ChinchNymphsContext.Provider value={value}>{children}</ChinchNymphsContext.Provider>;
}

// The products a yearly limit that was READ closes, `{ [lowercase productId]: the limit's own words }`: a warning, never a block
// (owner 2026-10-30). An older server sends none.
const freshLimitWarned = (data) => (data.limitWarned && typeof data.limitWarned === 'object' && !Array.isArray(data.limitWarned)
  ? Object.fromEntries(Object.entries(data.limitWarned).filter(([, message]) => typeof message === 'string').map(([id, message]) => [id.toLowerCase(), message]))
  : {});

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
const guideCardOk = (card) => !!card && GUIDE_KINDS.includes(card.kind) && typeof card.title === 'string' && Array.isArray(card.productIds) && Array.isArray(card.items);
const guideMatches = (state, assessmentId, planKey, nymphs) => state.for === assessmentId && state.plan === planKey && state.nymphs === nymphs;
// `planKey` counts the plan re-reads the sheet rebuilt from (the rooted tick): an answer read for an earlier plan is never kept.
// `weeds` are the weed keys the technician's note names (never its words). A changed set reads the guide again behind the
// answer on screen, so typing never puts the sheet on hold; an answer for other weeds keeps every card but the weed one.
function useTreatmentGuide({ base, request, enabled, assessmentId, planKey = 0, weeds = '' }) {
  const { confirmed: confirmedChinchNymphs } = useContext(ChinchNymphsContext);
  const [state, setState] = useState({ for: null, status: 'idle', guide: null, nymphs: false });
  useEffect(() => {
    // No confirmed assessment (a retake, or the guide is off): an answer held for an earlier one is dropped, so it can never come back.
    if (!enabled || !assessmentId) { setState((prev) => (prev.for === null ? prev : { for: null, status: 'idle', guide: null, nymphs: false })); return undefined; }
    let active = true;
    // A failed read keeps the answer the sheet has ONLY while that answer belongs to this same confirmed assessment, plan, and nymph confirmation;
    // for a new one it is a failed read like any other (the sheet then follows the context's opening values).
    const failed = () => setState((prev) => (prev.status === 'answered' && guideMatches(prev, assessmentId, planKey, confirmedChinchNymphs) ? prev : { for: assessmentId, status: 'failed', guide: null, plan: planKey, nymphs: confirmedChinchNymphs }));
    request(`${base}/lawn-fast/treatment-guide?assessmentId=${encodeURIComponent(assessmentId)}${chinchNymphsQuery(confirmedChinchNymphs)}${weeds ? `&weeds=${weeds}` : ''}`)
      .then((data) => {
        if (!active) return;
        if (data?.v === 1 && Array.isArray(data.cards)) {
          setState({ for: assessmentId, status: 'answered', weeds, plan: planKey, nymphs: confirmedChinchNymphs, guide: { assessmentId, takeAllProductIds: Array.isArray(data.takeAllProductIds) ? data.takeAllProductIds : undefined, cards: data.cards.filter(guideCardOk), weedMix: freshWeedMix(data), chinch: freshChinch(data), blockedProductIds: Array.isArray(data.blockedProductIds) ? data.blockedProductIds : [], limitWarned: freshLimitWarned(data), unreadableProductIds: Array.isArray(data.unreadableProductIds) ? data.unreadableProductIds : [], unreadableNote: typeof data.unreadableNote === 'string' ? data.unreadableNote : '' } });
        } else failed();
      })
      .catch(() => { if (active) failed(); });
    return () => { active = false; };
  }, [base, request, enabled, assessmentId, planKey, confirmedChinchNymphs, weeds]);
  const guide = useMemo(() => (state.guide && state.weeds !== weeds ? { ...state.guide, cards: state.guide.cards.filter((card) => card.kind !== 'weeds') } : state.guide), [state, weeds]);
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
function useTreatmentGuideState({ base, request, enabled, assessmentId, photosSkipped, unusable, planKey, weeds }) {
  const { guide, status: read } = useTreatmentGuide({ base, request, enabled, assessmentId: unusable ? null : assessmentId, planKey, weeds });
  // With no photos there is no guide to wait for: the context's own decisions stand, as when its read fails.
  const status = photosSkipped ? 'failed' : read;
  const [checkedState, setCheckedState] = useState({ for: null, map: {} });
  const forId = guide?.assessmentId ?? null;
  const onGuideCheck = useCallback((kind, value) => setCheckedState((prev) => ({
    for: forId, map: { ...(prev.for === forId ? prev.map : {}), [kind]: value },
  })), [forId]);
  return { guide, status, guideChecks: checkedState.for === forId ? checkedState.map : {}, onGuideCheck };
}

// The note under a take-all fungicide row (it is added from the search only).
const TAKE_ALL_ROW_NOTE = 'Take-all fungicide is for mapped take-all areas only.';
// Under the row: the unreadable-limit warning first (when the limit read failed), then the take-all note.
// A limit that could not be read, then where a take-all product may go.
function whereAndLimitNote(gov, productId) {
  const id = String(productId).toLowerCase();
  return [gov.unreadable.has(id) ? gov.unreadableNote : '', gov.takeAll.has(id) ? TAKE_ALL_ROW_NOTE : ''].filter(Boolean).join(' ');
}

const lowerIds = (ids) => (ids || []).filter(Boolean).map((id) => String(id).toLowerCase());

// What the guide governs for this visit, and what the LATEST decision does with it. A product that belongs
// to a guide-governed kind (the weed group, the chinch rungs, and the month's fungicide, caterpillar and
// dry-spot picks) is SUGGESTED only if the latest decision offers it, but it is never refused: owner
// 2026-11-26, "everything should only be warned, never blocked from using, for now". A held product is
// reachable from the search and its row carries HELD_ROW_NOTE. The entry or card the latest decision offers
// adds the program's own row; the search adds a plain row of any governed product (owner 2026-10-09). A yearly limit is a warning, never a block
// (owner 2026-10-30): a product at a limit is offered, kept on the sheet, and carries `limitWarned` words. The latest
// decision is the fresh guide answer, or, until it answers (or when its read failed), the context's own decisions: adding a product
// never waits for the photos (owner 2026-12-26).
// Every product has its card in the tabs (owner 2026-12-28). A held or take-all one is not put first with the month's own.
// A product whose limit read FAILED is UNREADABLE, not blocked: its entry or card offers nothing (we
// cannot vouch for it), but its own card takes a tap and a row of it
// is neither dropped nor holds Complete, because the sheet has no Full form control: hiding it would
// leave no way to record a real application. Completion records the visit and flags it to the office.
const NO_GOVERNANCE = { enabled: false, held: new Set(), takeAll: new Set(), unreadable: new Set(), unreadableNote: '', limitWarned: new Map(), weedOffered: new Set(), chinchOffered: new Set() };

// Unreadable: what the guide reports (the answer), or what the context's decisions say (a failed read).
function unreadableIds({ guide, weedMix, chinch, weedGroup }) {
  return [
    ...lowerIds(guide?.unreadableProductIds),
    // The mix is withheld as a whole; the members not read as forbidding are released.
    ...(weedMix?.mode === 'unavailable' ? weedGroup.filter((id) => !lowerIds(weedMix.blockedIds).includes(id)) : []),
    ...lowerIds(chinch?.unreadableIds),
  ];
}

// The month's take-all fungicide ids (the fresh guide's, else the context's), every one of them in the search. A held one (the
// Group 11 hold) carries HELD_ROW_NOTE: owner 2026-11-26, "everything should only be warned, never blocked from using, for now".
const takeAllIdsOf = (ctx, guide) => lowerIds(guide?.takeAllProductIds ?? ctx.takeAllProductIds);

// The products of one decision (the weed mix, the chinch ladder) whose OWN limit was READ: `key` names the decision's list of them.
const ownLimitIds = (decision, key) => lowerIds(decision?.[key]);

// A yearly limit is a WARNING, never a block (owner 2026-10-30, and the 09-28 ruling for every product_limits row): the weed-group
// and chinch products whose own limit was read (the weed decision's blockedIds; the chinch decision's limitedIds, or blockedIds from a
// server that sends none) stay in the search and on the sheet, with the limit's words. A product an entry merely does not add (a member
// beside the replacement, the surfactant in the heat, a clean rung behind a held one) is not limit-closed, and neither is one whose
// limit could not be read.
const LIMIT_WARNING_FALLBACK = 'A yearly limit is reached for this product.';
function limitClosedIds({ weedMix, chinch }) {
  const unreadable = lowerIds(chinch?.unreadableIds);
  const chinchKey = Array.isArray(chinch?.limitedIds) ? 'limitedIds' : 'blockedIds';
  return [...ownLimitIds(weedMix, 'blockedIds'), ...ownLimitIds(chinch, chinchKey)].filter((id) => !unreadable.includes(id));
}

// What the sheet says about a product a limit closes, `Map<lowercase id, words>`: the fresh answer's own words first, else the line above.
// The decisions' own words (limitMessages) stand in when there is no answer, so the guide being off still warns. `areas` carries the
// context's words for the month's other spot products.
function limitWarnings({ guide, weedMix, chinch, areas }) {
  const words = new Map(Object.entries({ ...areas?.limitWarned, ...guide?.limitWarned }).map(([id, message]) => [id.toLowerCase(), message]));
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

// Every lawn product is in the search (owner 2026-10-09), whether or not an entry or a card also offers it. A limit never blocks
// (owner 2026-10-30), and neither does a hold (owner 2026-11-26): a blocked pick (a city hold, the Group 11 hold, a label
// prohibition) and a product a check-only card holds are listed, and the row carries HELD_ROW_NOTE. The row it opens is a plain
// row; the entry and the card still add the program's own rows. They are still never suggested.

// The products the latest decision holds (never suggested), lower-case: their rows carry HELD_ROW_NOTE.
const HELD_ROW_NOTE = 'Not suggested for this lawn today. You can still use it and complete; the visit record keeps it.';
// A row also carries it when the latest decision no longer offers it (isStaleGuideRow); the row stays.
const heldRowNote = (gov, row) => (gov.held?.has(String(row.productId).toLowerCase()) || (gov.decided && isStaleGuideRow(row, gov)) ? HELD_ROW_NOTE : '');

export function guideGovernance({ ctx, guide, status }) {
  if (!ctx.treatmentGuide) {
    // The guide is off: no cards, no decision. The Group 11 rows the plan passed over stay off the add-ons list but are in the
    // search with HELD_ROW_NOTE (owner 2026-11-26: a warning, never a block).
    const held = new Set(lowerIds(ctx.group11HeldProductIds));
    // A capped weed or chinch product is in the search with the guide off too; the context's own decisions give its warning.
    const limitWarned = limitWarnings({ guide: null, weedMix: ctx.weedMix, chinch: ctx.chinch, areas: ctx.troubleAreas });
    return { ...NO_GOVERNANCE, limitWarned, held };
  }
  const fresh = status === 'answered' ? guide : null;
  const cards = fresh?.cards || [];
  const weedMix = effectiveWeedMix(guide, ctx);
  const chinch = effectiveChinch(guide, ctx);
  const chinchItem = lowerIds([chinch?.item?.productId]);
  const weedOffered = lowerIds(['lead', 'replacement'].includes(weedMix?.mode) ? weedMix.productIds : []);
  // Before the guide answers, and when its read failed, the context's Group 11 rows stand as blocked; a fresh answer carries its own blocked list.
  const blocked = lowerIds(fresh ? fresh.blockedProductIds : ctx.group11HeldProductIds);
  const chinchCardIds = lowerIds(cards.filter((card) => card.kind === 'chinch').flatMap((card) => card.productIds));
  const weedGroup = lowerIds(weedMix?.groupProductIds);
  // Unreadable: what the guide reports (the answer), or what the context's decisions say (a failed read).
  const unreadable = unreadableIds({ guide: fresh, weedMix, chinch, weedGroup });
  // Take-all fungicide is preventive on mapped areas only, never curative on an unmapped lawn: its row carries TAKE_ALL_ROW_NOTE.
  const takeAll = takeAllIdsOf(ctx, fresh);
  // A check-only card's product.
  const cardHeld = lowerIds(cards.flatMap((card) => card.heldProductIds || []));
  // The answer's blocked list judges the picks only: for the weed group and the chinch rungs it follows one place and the entry's mode.
  const entryIds = [...weedGroup, ...lowerIds(chinch?.rungIds)];
  const blockedPicks = blocked.filter((id) => !entryIds.includes(id));
  return {
    enabled: true,
    // A row is only called stale by a decision that is in: never while the photos wait or the guide reads.
    decided: !!fresh || status === 'failed',
    // Never suggested, but usable from the search with HELD_ROW_NOTE (owner 2026-11-26).
    held: new Set([...blockedPicks, ...cardHeld]),
    takeAll: new Set(takeAll),
    unreadable: new Set(unreadable),
    unreadableNote: (fresh ? fresh.unreadableNote : weedMix?.mode === 'unavailable' && weedMix.note) || '',
    // Closed only by a yearly limit that was read: a warning. Offered, never removed, never a hold on Complete.
    limitWarned: limitWarnings({ guide: fresh, weedMix, chinch, areas: ctx.troubleAreas }),
    weedOffered: new Set(weedOffered),
    chinchOffered: new Set([...chinchItem, ...chinchCardIds]),
  };
}

// A row on the sheet the latest decision does not offer: a row a card (weeds, chinch)
// opened that its entry no longer offers. Owner 2026-11-26, "everything should only be warned, never
// blocked from using, for now": such a row is never dropped and never holds Complete (the visit record keeps what was
// applied); it carries HELD_ROW_NOTE. Whatever the tech chose stays on the sheet.
function isStaleGuideRow(row, gov) {
  const id = String(row.productId).toLowerCase();
  // An unreadable product cannot be called forbidden, and a yearly limit has its own warning: neither is a held row.
  if (gov.unreadable.has(id) || gov.limitWarned.has(id)) return false;
  return (row.guided === 'weeds' && !gov.weedOffered.has(id))
    || (row.guided === 'chinch' && !gov.chinchOffered.has(id));
}

// The governance of the latest decision. It only ever judges: no row is dropped when a new decision replaces an earlier
// one (answered to answered, answered to failed, failed to answered, after a retake); a row the new decision does not
// offer keeps its place and carries the held warning (heldRowNote).
function useGuideGovernance({ ctx, guide, status }) {
  const gov = useMemo(() => guideGovernance({ ctx, guide, status }), [ctx, guide, status]);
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
// The month's own line for a product, or undefined: it carries the rate and the water the gallons are worked out from.
export const programItemOf = (ctx, product) => [...(ctx.addOns || []), ctx.chinch?.item].find((item) => sameId(item?.productId, product.id));
const guideRowFields = (planned, guided) => ({
  guided: guided || null,
  gateNotes: planned?.gateNotes || [],
});

export function productRow(product, { planned: plan = null, added = false, guided, spotRules = false, visitId }) {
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
    ...guideRowFields(planned, guided),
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
    ...plannedSurfactantFields(planned, visitRate(visitId, product.id)),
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
const rateOf = (row) => row.derivedRate || (onPlannedMethod(row) && !row.rateChanged ? row.planRate : null);

// What a row goes down at for each 1,000 sq ft, the plan's or the catalog's, whatever amount was entered; else null.
function areaStrengthOf(row) {
  const figured = figuringRate(row);
  return rateOf(row) || (onPlannedMethod(row) && row.planRate) || (figured && { rate: figured.rate, unit: figured.base });
}

// A whole-lawn spray by the gallon (lawnTank), or null.
function tankOf(row) {
  if (row.spotRule || (row.planned && !onPlannedMethod(row))) return null;
  return lawnTank(inUsageUnit(row), areaStrengthOf(row));
}

// What turns a row's amount into gallons and square feet, in the row's own unit (withEntries); null with no rate on file.
function strengthOf(row) {
  const mixed = row.dimension === 'liquid' && surfactantSpotPlan(row);
  const own = (amount, unit) => convertAmount(amount, unit, row.amountUnit, row.dimension);
  if (!row.spotRule && requirementOf(row)?.unit !== 'sqft') return null;
  if (mixed) return { perGallon: own(mixed.flOzPerGal, 'fl_oz') };
  const rate = row.spotExempt ? null : areaStrengthOf(row);
  const unit = rate && !/gal/i.test(String(rate.unit).split('/')[1] || '') && measureUnit(rate.unit, row.dimension);
  if (unit) return { per1000: own(rate.rate, unit) };
  return row.spotRule && row.gallonRate ? { perGallon: own(row.gallonRate.amount, row.gallonRate.unit) } : null;
}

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
    lawnEstimated: lawnEstimated(data?.areas?.lawn),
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
  // Once something was entered for its tank, the whole lawn is no longer the answer: with no size known, none is recorded.
  return treatedSqftOf(row) || (!row.tankEntry && ((onPlannedMethod(row) && row.plannedSqft) || wholeLawn)) || null;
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
// catalog's. A per-acre rate is read per 1,000 sq ft; any other per-basis rate
// (per gallon, per spot) or one in mL figures nothing.
function figuringRate(row) {
  // A spot row under the spot rules figures from the rate the program approved (the server
  // sends it on the plan item when the plan gave none); only a row whose protocol line has
  // none falls back to the catalog's. A unit the row cannot express still figures nothing.
  const program = (row.spotRule || row.sodSwap || row.treatedSqft) && onPlannedMethod(row) && row.plannedRatePer1000 ? { rate: row.plannedRatePer1000, rateUnit: row.plannedRateUnit } : null;
  const source = program || resolveRatePrefill(row.product, { applicationMethod: row.method, serviceLine: 'lawn' });
  const listed = areaRateOf(source);
  if (!listed) return null;
  const { base } = listed;
  // The rate it was mixed at on this visit (per 1,000 sq ft) comes before the catalog's, for a product the plan does not have too.
  const rate = visitRateIn(row.visitId, row.productId, base) || listed.rate;
  return rate > 0 ? { rate, base } : null;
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
  // The gallons picked for its tank, else what the area takes.
  const gallons = row.sprayedGallons || row.gallonsOther ? gallonsOf(row, MOST_LAWN_GALLONS) || 0 : ((area || 0) / 1000) * plan.carrier;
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
    note: `${plan.flOzPerGal} fl oz/gal (${plan.label}) · ${Math.round(gallons * 100) / 100} gal`,
  };
}

// A figured amount in the unit the technician picked, else the rate's own. Worked out from an entry, it is in the unit the product is used
// in, to three decimals: the same as its gallons give (lawnGallonsPatch).
function figuredIn(row, inBase, unit) {
  const to = (row.unitPicked ? row : row.tankEntry && inUsageUnit(row))?.amountUnit || unit;
  const fine = THREE_DECIMAL_UNITS.has(to) || ((row.spotRule || row.tankEntry) && !SPOON_UNITS.has(to));
  return { amount: convertAmount(inBase, unit, to, row.dimension), unit: to, places: fine ? 1000 : 100 };
}

function derivedAmount(row, lawnSqft) {
  if (row.amountPicked || row.fromPlan) return null;
  const area = figuringArea(row, lawnSqft);
  const surfactant = derivedSurfactantAmount(row, area);
  if (surfactant) return surfactant;
  if (!(area > 0)) return null;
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
  const shown = figuredIn(row, rate * (area / 1000), unit);
  if (shown.amount == null) return null;
  const { places } = shown;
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

const THREE_DECIMAL_UNITS = new Set(['fl_oz', 'gal']);
const SPOON_UNITS = new Set(['tsp', 'tbsp']);
const sameId = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
const positiveNumber = (value) => (Number(value) > 0 ? Number(value) : null);
const plannedSurfactantFields = (planned, mixed) => ({
  plannedConcentrationPct: positiveNumber(planned?.concentrationPct),
  // The water its rate goes down in: this visit's own mix sheet, else the program's.
  plannedCarrierGalPer1000: positiveNumber(mixed?.carrier) || positiveNumber(planned?.carrierGalPer1000),
  carrierAssumed: !positiveNumber(mixed?.carrier) && !!planned?.carrierAssumed,
});

// What goes in each gallon of a spot spray: its rate per 1,000 sq ft over the water it goes down in, else the strength it is kept at
// per gallon (this visit's mix sheet, or the catalog). Null for a granule, or when no water rate is on file: never a guessed one. The
// rate per 1,000 sq ft goes on the record, for the annual-limit checks.
function gallonRateOf(row) {
  const figured = figuringRate(row);
  const unit = figured && measureUnit(figured.base, row.dimension);
  if (unit === 'lb') return null;
  if (!unit || !row.plannedCarrierGalPer1000) return tankRateOf(row.product, { visitId: row.visitId, serviceLine: 'lawn', method: row.method, dimension: row.dimension });
  const recorded = rateUnitForRecord(figured.base);
  return { amount: figured.rate / row.plannedCarrierGalPer1000, unit, rate: recorded ? { rate: figured.rate, unit: recorded } : null };
}

// The spot rules for one row (the context's `spotRules`, owner 2026-10-08): a row whose method is spot treatment is measured in the
// gallons sprayed (`gallonRate`: what goes in each) and has no area. One with no gallon rate takes the amount; until the tech types it,
// a row he added is figured on the whole lawn (owner 2026-12-26), and a plan's estimate of a spot area is never the area treated.
// `spotExempt` marks a weed-mix member whose rate is not per area. Any other row, and every row without the rules, passes through untouched.
function withSpotRules(row, { spotRules, weedMix, lawnSqft }) {
  if (!spotRules || normalizeApplicationMethod(row.method) !== 'spot_treatment') return row;
  const spot = {
    ...row,
    // The plan's own quantity for a spot row is figured from its estimate of the spot area. Only an
    // amount the tech entered stands (amountEntered, kept in the stored row): anything else in the
    // box is the plan's, under whatever unit, and is dropped.
    ...(row.amountEntered ? {} : { totalAmount: '', fromPlan: false }),
    spotRule: true,
    spotExempt: !!weedMix?.noAreaProductIds?.some((id) => sameId(id, row.productId)),
  };
  const measured = { ...spot, gallonRate: gallonRateOf(spot) };
  const wholeLawn = row.added && !row.amountEntered && !row.tankEntry && !isGallonSpot(measured);
  // The square feet typed for it is the area treated, whatever its amount came from. Worked-out feet are never a spot's area.
  return { ...measured, spotArea: (!row.areaWorked && treatedSqftOf(row)) || (wholeLawn ? positiveNumber(lawnSqft) : null) };
}

// A row at this visit's lawn size, then at the square feet typed for what it went down on.
function atTreatedSize(row, lawnSqft, wholeLawn) {
  const sized = atLawnSize(row, lawnSqft, wholeLawn);
  return atLawnSize(sized, treatedSqftOf(sized), sized.plannedSqft || lawnSqft);
}

// The gallons entered for a tank as each whole-lawn spray's amount, at the tank's water. An amount the technician entered stands.
const withTankGallons = (rows) => rows.map((row) => {
  if (row.spotRule || row.tankEntry === 'mix' || row.amountEntered || !(row.sprayedGallons || row.gallonsOther)) return row;
  const { sprayedGallons, gallonsOther } = row;
  // A surfactant is a share of the tank, worked out from its gallons (derivedSurfactantAmount).
  if (surfactantSpotPlan(row)) return { ...row, totalAmount: '', fromPlan: false, rateChanged: true };
  const tank = tankOf(row);
  return tank ? { ...row, ...lawnGallonsPatch(inUsageUnit(row), tank, { sprayedGallons, gallonsOther }), fromPlan: false, rateChanged: true } : row;
});

// The rate a row's entry adds to its record, in the unit it is recorded in (the year's limits add them up). A spot spray's amount says its
// normal rate, as its gallons do. Past the whole lawn it is more than normal by as much.
function atItsRate(row, lawnSqft) {
  const over = row.tankEntry === 'mix' ? 0 : pastLawn(row, strengthOf(row), lawnSqft);
  if (!over) return row.tankEntry === 'amount' && isGallonSpot(row) ? { ...row, derivedRate: perGallonOf(row).rate } : row;
  const normal = row.derivedRate || (!row.spotExempt && areaStrengthOf(row));
  if (!normal || /gal/i.test(String(normal.unit).split('/')[1] || '')) return row;
  return { ...row, derivedRate: { rate: Number((normal.rate * over).toFixed(3)), unit: rateUnitForRecord(normal.unit) || normal.unit }, rateChanged: true };
}

// The rows as the sheet shows, checks and sends them: what was entered for each tank, and the rest worked out from it.
export function workedRows(stored, { lawnSqft, wholeLawn, spotRules, weedMix }) {
  const spotted = (rows) => rows.map((row) => withSpotRules(row, { spotRules, weedMix, lawnSqft }));
  const mixed = inSharedWater(withSurfactantMethod(stored));
  // What a row's amount comes to is read at the tank's own water, before anything is worked out.
  const strengths = new Map(spotted(mixed).map((row) => [row.productId, strengthOf(row)]));
  const entered = withEntries(mixed, (row) => strengths.get(row.productId));
  const sized = withLawnGallons(withTankGallons(spotted(entered.map((row) => atTreatedSize(row, lawnSqft, wholeLawn)))), lawnSqft);
  return withGallonsArea(sized.map((row) => withDerivedAmount(row, lawnSqft))).map((row) => atItsRate(row, lawnSqft));
}

// A row as the sheet reads, checks and sends it: its figured amount in place
// of an empty box. The tech's own entry and the plan's quantity pass through.
function withDerivedAmount(row, lawnSqft) {
  const byGallons = isGallonSpot(row);
  // In a mix of its own nothing is worked out: an amount that is cleared stays empty.
  if (row.amountEntered || row.tankEntry === 'mix') return row;
  const derived = byGallons ? gallonsDose(row) : derivedAmount(row, lawnSqft);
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
  return hasAmt ? { ...row, ...(patch || {}), fromPlan: false, rateChanged: true, amountPicked: true, amountEntered: true, amountCarried: false, tankSize: null } : { ...row, ...(patch || {}), fromPlan: false };
}

// The scouting decision's one product: Arena for chinch bugs, Tetrino after it or for grubs. It takes the place of the last
// decision's; an Arena already on the sheet keeps its amount.
function withScoutPlan(rows, { planned, guided, tetrinoId, catalog, spotRules, visitId }) {
  const id = planned?.productId;
  const kept = rows.filter((row) => !sameId(row.productId, tetrinoId) && (!row.scouted || sameId(row.productId, id)));
  if (!planned) return kept;
  if (kept.some((row) => sameId(row.productId, id))) return kept.map((row) => (sameId(row.productId, id) ? { ...row, guided: guided || row.guided } : row));
  const product = (catalog || []).find((one) => sameId(one.id, id)) || { id, name: planned.name || 'Planned product' };
  return [...kept, { ...productRow(product, { added: true, planned, guided, spotRules, visitId }), scouted: true }];
}

// On a visit already finished nobody sprayed the whole lawn's gallons until somebody says so: a spot spray opens with its gallons asked for.
const asPicked = (row, finished) => (finished && normalizeApplicationMethod(row.method) === 'spot_treatment' ? { ...row, entered: 'gallons', enteredSeq: 0 } : row);

// `ctx.finished`: a visit already finished (LateProductsSheet.jsx), whose rows are `ctx.startRows` when it has products.
export function useProductRows(ctx, catalog, initialDraft = null) {
  const spotRules = !!ctx.spotRules;
  const visitId = ctx.visit?.id;
  // The products the technician added, removed or changed himself this session (a later re-read of the holds leaves his choice alone).
  const touched = useRef(new Set());
  const baselineIds = useRef([]);
  const [rows, saveRows] = useState(() => {
    const base = ctx.startRows || plannedRows(ctx, catalog);
    baselineIds.current = base.map((r) => r.productId);
    return applyLawnProductDraft(base, initialDraft?.productEdits, {
      catalog,
      // A program row needs its plan item again: the program rate and the water it goes down in work out the amount.
      buildAddedRow: (product, saved) => productRow(product, { added: true, planned: ((saved.fromProtocol || saved.weedGroup) && programItemOf(ctx, product)) || null, guided: saved.guided, spotRules, visitId }),
      touchedSet: touched.current,
    }).map(fromDraft);
  });
  const setRows = useCallback((change) => saveRows((prev) => stampEntries(prev, change(prev))), []);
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
      if (toSpot) return { ...row, ...patch, totalAmount: '', fromPlan: false, methodPicked: true };
      return {
        ...row,
        ...patch, ...('method' in patch && { methodPicked: true }),
        // An amount the tech changed is no longer the plan's, and the plan's
        // rate no longer describes the row.
        ...('totalAmount' in patch || 'amountUnit' in patch ? { fromPlan: false, rateChanged: true, amountByHand: true } : {}),
        // The tech typed (or dictated) this row's amount: the one amount a spot-rule row keeps.
        ...('totalAmount' in patch ? { amountFilled: '', tankSize: null, amountCarried: !!patch.amountCarried, amountEntered: patch.totalAmount !== '' && patch.totalAmount != null } : {}),
      };
    }));
  }, [setRows, spotRules]);
  const addProduct = useCallback((product, { planned = null, guided } = {}) => {
    touched.current.add(String(product.id).toLowerCase());
    setRows((prev) => (prev.some((row) => row.productId === product.id)
      // Picked before the photo card's check was answered: the answer is that card's.
      ? prev.map((row) => (guided && row.productId === product.id ? { ...row, guided } : row))
      : [...prev, asPicked(productRow(product, { added: true, planned, guided, spotRules, visitId }), ctx.finished)]));
  }, [setRows, spotRules, visitId, ctx.finished]);
  const removeRow = useCallback((productId) => {
    touched.current.add(String(productId).toLowerCase());
    setRows((prev) => prev.filter((row) => row.productId !== productId));
  }, [setRows]);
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
  }, [setRows, ctx, catalog]);
  // A product taken off, back as it was.
  const putBack = useCallback((row) => setRows((prev) => (prev.some((other) => sameId(other.productId, row.productId)) ? prev : [...prev, row])), [setRows]);
  const removeRows = useCallback((ids) => setRows((prev) => prev.filter((row) => !ids.includes(row.productId))), [setRows]);
  // May Tetrino is recalculated by the server after the technician records the
  // scouting evidence. Replace only that server-owned row; preserve every
  // other product edit on the sheet.
  const applyScoutPlan = useCallback((planned, guided) => {
    setRows((prev) => withScoutPlan(prev, { planned, guided, tetrinoId: ctx.tetrinoScout?.productId, catalog, spotRules, visitId }));
  }, [setRows, ctx, catalog, spotRules, visitId]);
  // A fresh stock read changes each row's stock on hand, nothing the tech set.
  const applyStock = useCallback((fresh) => {
    setRows((prev) => prev.map((row) => ({ ...row, product: withFreshStock(row.product, fresh) })));
  }, [setRows]);
  // Searched for or said aloud: a product with a line this month starts as if that line were tapped (gallons, not grams).
  const lineFor = useCallback((product) => ({ planned: (spotRules && programItemOf(ctx, product)) || null }), [ctx, spotRules]);
  const pickProduct = useCallback((product) => addProduct(product, lineFor(product)), [addProduct, lineFor]);
  useVisitPicks(ctx.finished ? null : visitId, 'lawn', catalog, rows, pickProduct, removeRow);
  const makeRow = useCallback((product) => productRow(product, { added: true, spotRules, visitId, ...lineFor(product) }), [lineFor, spotRules, visitId]);
  const applyVoiceFill = useCallback((added, patches) => {
    setRows((prev) => {
      const patched = prev.map((row) => (patches[String(row.productId)] ? withVoiceAmountFlags(row, patches[String(row.productId)]) : row));
      const existing = new Set(patched.map((row) => String(row.productId)));
      return [...patched, ...added.filter((row) => !existing.has(String(row.productId))).map((row) => withVoiceAmountFlags(row, null))];
    });
  }, [setRows]);
  const productEdits = serializeLawnProductEdits(rows, baselineIds.current, touched.current);
  return { rows, productEdits, updateRow, addProduct, pickProduct, removeRow, putBack, removeRows, applyStock, reconcilePlanned, applyScoutPlan, makeRow, applyVoiceFill, takeBack: (row) => removeRow(row.productId) };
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
  if (missingReason === ADD_PHOTO) return { label: missingReason, disabled: !progress.canAddPhoto, onClick: () => block.current?.openPhotoPicker() };
  if (missingReason !== CONFIRM_ASSESSMENT) return null;
  return { label: missingReason, disabled: !progress.canConfirm, onClick: () => block.current?.confirm() };
}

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
  const area = row.spotRule && row.spotArea > 0 ? row.spotArea : recordedSqft(row, areaOf(row, lawnSqft), lawnSqft);
  return hasAmount(row) && flOz > 0 && area > 0 ? (flOz / area) * 1000 : 0;
}
// The May scout warnings above the Complete button: the record is missing, the recorded decision's product is not on the sheet, or
// the high rate is on the sheet without high chinch pressure recorded. None holds Complete (owner 2026-11-26).
function tetrinoWarningsOf({ scout, decision, recorded, rows, lawnSqft }) {
  if (!scout) return [];
  const lines = [];
  const covered = [scout.productId, decision.productId].some((id) => rows.some((row) => sameId(row.productId, id)));
  if (recorded && decision.target !== 'none' && !covered) lines.push('Update the plan with the recorded scouting decision.');
  const row = rows.find((other) => sameId(other.productId, scout.productId));
  // A scout-only decision does not cover an application: Tetrino on the sheet beside it is flagged, and still recorded.
  if (recorded && decision.target === 'none' && row) lines.push('The recorded scout-only decision does not cover Tetrino. Record what you found, or take Tetrino off.');
  const highRate = tetrinoRateOf(row, lawnSqft) > TETRINO_HIGH_RATE;
  const highPressure = recorded && decision.target === 'chinch' && String(decision.currentObservations || '').trim() && decision.pressure === 'high';
  if (highRate && !highPressure) lines.push('The high Tetrino rate needs high current chinch pressure recorded on this visit.');
  return lines.map((line) => `${line} ${TETRINO_WARNING_TAIL}`);
}
// The answer still missing is not a product warning: it shows with those off too (`warned`).
const tetrinoLinesOf = ({ warned, ...read }) => [...(read.scout && !read.recorded ? [`Record the May insect scouting decision. ${TETRINO_WARNING_TAIL}`] : []), ...warned(tetrinoWarningsOf(read))];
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
  return row.tankEntry !== 'mix' && (isGallonSpot(row) || row.gallonsOther) ? `Pick how many gallons of ${row.name} you sprayed.` : amountAsk;
};

const isMissingSpot = (row) => !hasAmount(row) && (row.spotRule ? !row.spotExempt && (row.gallonsOther || !(row.spotArea > 0)) : row.gallonsOther);

function missingRequirement({ sodWait = '', tetrinoBusy, noProductOk = false, form, rows, guideHold, lawnSqft, areaHold, gaugeHeightIn, photosReady, missingPhotoLabel, photosSkipped, assessed, assessmentId, assessmentReady, ctx, unusable, dictationPending, stockRow }) {
  // A method that needs an area needs a positive one, from the plan.
  // So does a whole-lawn spray whose gallons were opened with Other and left empty.
  const missingSpot = rows.find(isMissingSpot);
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
    // A spot row needs the gallons sprayed, or the amount used (spot rules).
    [missingSpot, missingSpot && spotAsk(missingSpot)],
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
    .map((row) => (row.tankEntry ? `Enter the square feet treated for ${row.name}.` : `The lawn area is not on file for ${row.name}. Tell the office.`));
}

// A product recorded with no amount, unless its missing area is warned above or its spot already holds Complete.
const blankAmountWarnings = (rows, lawnSqft) => [
  noAmountNote(rows.filter((row) => !hasAmount(row) && !isMissingSpot(row) && !missingAreaWarningsOf([row], lawnSqft).length)),
].filter(Boolean);

// The guide's record: one entry per card the guide showed. A chinch card whose product is on the sheet is the technician's find (the
// report ties it to the product in one sentence, GATE_LAWN_REPORT_FACTS). Picking a product alone records no find. Null when the guide
// recorded nothing. Only while the server says the report ties are live: with that gate off the record is exactly what it was.
function guideRecordCards({ guideCards, guideChecks, rows, on, ctx }) {
  const cards = (guideCards || []).map((card) => guideRecordCard(card, { checks: guideChecks, on }));
  // The row the chinch card opened: a product that is merely on the sheet is no find.
  const standing = ctx.treatmentGuide && ctx.lawnReportTies
    ? (rows.find((row) => row.guided === 'chinch') || null)
    : null;
  if (!standing) return guideCards ? cards : null;
  const own = cards.find((card) => card.kind === 'chinch');
  const chinch = { kind: 'chinch', shown: true, checked: 'found', taken: true, productIds: own ? own.productIds : [String(standing.productId).toLowerCase()] };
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

// A product as the record gets it, here and on a visit already finished (LateProductsSheet.jsx).
export function recordedProduct(row, { ctx, lawnSqft }) {
  const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
  const planRate = rateOf(row);
  const requirement = requirementOf(row);
  const entry = entryRecord(row);
  return {
    productId: row.productId,
    applicationMethod: row.method,
    ...(hasAmount(row) ? { totalAmount, amountUnit } : {}),
    ...(planRate ? { rate: planRate.rate, rateUnit: planRate.unit } : {}),
    // A plan product goes on the plan's default areas, as the full form sends it.
    ...(row.planned ? { applicationArea: LAWN_DEFAULT_AREAS.join(', ') } : {}),
    ...(requirement ? { areaValue: recordedSqft(row, areaOf(row, lawnSqft), lawnSqft), areaUnit: requirement.unit } : {}),
    // The square feet typed for a spot row, else the whole lawn one with no gallon rate was figured on.
    ...(row.spotRule && row.spotArea > 0 ? { areaValue: row.spotArea, areaUnit: 'sqft' } : {}),
    // The gallons of a spot spray: the ones entered, or the ones it opened with. Any worked out from an amount or square feet are in sprayEntry.
    ...(isGallonSpot(row) && gallonsOf(row) && !['amount', 'sqft'].includes(row.tankEntry) ? { sprayedGallons: gallonsOf(row) } : {}),
    // What was entered, and the gallons and square feet worked out from it.
    ...(entry ? { sprayEntry: entry } : {}),
    // The chinch-find hint of a spot insecticide row the chinch card opened (the server names the target itself).
    ...targetBodyFields(row, ctx.spotTargets),
  };
}

function completionBody({ newSod = null, form, rows, ctx, assessmentId, gaugeHeightIn, lawnSqft, propertyAreas, typed, tipsAvailable, guideCards = null, guideChecks = {}, tetrinoScout = null, customerText }) {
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
  const recordCards = guideRecordCards({ guideCards, guideChecks, rows, on, ctx });
  return {
    visitOutcome: 'completed',
    // The context's service object, every key, nulls included.
    expectedVisit: ctx.raw,
    // The guide's record (owner choice D4): which cards showed, what the tech checked, and whether
    // the card's product is on the sheet at completion. The server validates it and freezes it.
    lawnFast: {
      visitType: ctx.visitType,
      ...(recordCards ? { treatmentGuide: { v: 1, cards: recordCards } } : {}),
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
    products: rows.map((row) => recordedProduct(row, { ctx, lawnSqft })),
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
  const submitRequest = useMemo(() => plainErrors(request, reloadAreas), [request]);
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
      <SheetHeader bodyContact titleId={titleId} submitting={submitting || wrapChecking} fullFormOffered={false} onClose={close} done={!!done} />
      <ChinchNymphsProvider month={ctx.addOnsMonth}>
        <NoteOutcomeContext.Provider value={noteOutcome}>
          <SheetBody service={service} request={troubleAnchor.request} troubleAnchor={troubleAnchor} catalog={catalog} catalogError={catalogError} ctx={ctx} propertyAreas={propertyAreas} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={setDictationPending} onOverlay={setOverlay} onCompleted={onCompleted} onFullForm={onFullForm} isMobile={isMobile} onWrapChecking={setWrapChecking} collectOnSheet={collectOnSheet} onPaymentOpen={setPaymentOpen} />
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
          <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={() => onFullForm?.()}>Full form</Button>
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
          <Button type="button" variant="ghost" className="tech-visit-action tech-visit-wide" disabled={submission.submitting} onClick={submission.discard}>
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
            <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Retry</Button>
          </div>
        </>
      ),
    };
  }
  if (ctx.blockedReason) return { content: message(ctx.blockedReason) };
  if (!catalog) return { content: message(catalogError || 'Loading the product list…', !!catalogError) };
  return null;
}

function SheetBody({ service, request, troubleAnchor, catalog, catalogError, ctx, propertyAreas, submission, locked, dictationPending, onDictationPending, onOverlay, onCompleted, onFullForm, isMobile, onWrapChecking, collectOnSheet, onPaymentOpen }) {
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
      <LawnFastForm service={service} request={request} troubleAnchor={troubleAnchor} catalog={catalog} ctx={ctx} propertyAreas={propertyAreas} submission={submission} savedRef={savedRef} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} onOverlay={onOverlay} onFullForm={onFullForm} isMobile={isMobile} onWrapChecking={onWrapChecking} />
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

// The nymph confirmation changes the chinch decision: the context is read aside (the sheet is never reset) and its limits, weed mix and
// chinch decision replace the opening ones where it carries them. A read that fails changes nothing.
// `planKey` counts the plan re-reads the sheet rebuilt from (the rooted tick): what was read for an earlier plan is not laid over a newer one.
const freshValuesFor = (fresh, planKey, nymphs) => {
  if (fresh?.planKey !== planKey || !fresh.values) return {};
  return Object.fromEntries(Object.entries(fresh.values).filter(([key, value]) => value && (key !== 'chinch' || fresh.nymphs === nymphs)));
};

function useNymphContext({ base, request, ctx, planKey = 0 }) {
  const [fresh, setFresh] = useState(null);
  const { confirmed: confirmedChinchNymphs } = useContext(ChinchNymphsContext);
  const prevNymphs = useRef(false);
  const readSeq = useRef(0);
  useEffect(() => {
    if (prevNymphs.current === confirmedChinchNymphs) return;
    prevNymphs.current = confirmedChinchNymphs;
    const seq = ++readSeq.current;
    // Sod-aware, as the sheet's own read: the weed mix and the chinch decision come back with the same holds.
    request(`${base}/lawn-fast/context?${SOD_AWARE}${chinchNymphsQuery(confirmedChinchNymphs)}`)
      .then((data) => {
        if (seq === readSeq.current) setFresh({ planKey, nymphs: confirmedChinchNymphs, values: { troubleAreas: troubleAreasOf(data), weedMix: weedMixOf(data), chinch: chinchOf(data) } });
      })
      .catch(() => {});
  }, [base, request, planKey, confirmedChinchNymphs]);
  return useMemo(() => ({ ...ctx, ...freshValuesFor(fresh, planKey, confirmedChinchNymphs) }), [ctx, fresh, planKey, confirmedChinchNymphs]);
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

// The product a saved scouting decision adds: for chinch bugs the one the program gives this lawn (Arena, then Tetrino), else Tetrino.
function scoutItemOf(next, target, tetrinoId) {
  if (target === 'chinch' && next.chinch) return next.chinch.item;
  return [...(next.planned || []), ...(next.addOns || [])].find((entry) => sameId(entry.productId, tetrinoId));
}
const scoutRefusalOf = (next, target) => (target === 'chinch' && next.chinch?.note) || next.tetrinoScout?.warning || 'Tetrino could not be added to this plan. Review the field evidence and product limits.';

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
            placeholder={value.target === 'chinch' ? 'Bugs you saw at the damaged edge and where you checked' : value.target === 'grubs' ? 'Current grub signs and where you checked' : 'What you checked and why no treatment was needed'}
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
      <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={busy} disabled={locked || !eligible} onClick={onSave}>
        {treating ? 'Use this decision in the plan' : 'Record scout-only decision'}
      </Button>
    </section>
  );
}

function useLawnOneBreath({ ctx, serviceId, request, catalog, sheetCtx, products, rows, form, setForm, setField, dictating, newSod, tetrinoScoutOnly, wrapUp, dictationPending, service, locked, initialDraft }) {
  const gate = ctx.oneBreathCloseout === true;
  const noteOutcome = useContext(NoteOutcomeContext);
  const setNoteValue = useCallback((value) => setField('note', value), [setField]);
  const appendNote = useCallback((text) => setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text })), [setForm]);
  const updateFromGap = useCallback((id, patch) => products.updateRow(id, 'totalAmount' in patch ? { ...patch, amountPicked: true, entering: 'amount' } : patch), [products]);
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
    appendNote,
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

// The lawn's photos: Video and Photos, then the photos the lawn read needs.
function LawnPhotos({ block, captureFor: { serviceId, onNote, locked }, withClip, ...props }) {
  const capture = useVisitCapture({ serviceId, request: props.request, work: 'lawn', onNote, onSlot: (zone, file) => block.current?.takePhoto(zone, file) });
  return (
    <>
      <CaptureButtons capture={capture} locked={locked} withClip={withClip} />
      <LawnAssessmentCompletionBlock ref={block} compact hasCapture={capture.enabled} {...props} />
    </>
  );
}

// What the lawn form says to a stop's sheet: what it still needs, whether anything was touched, and its completion on Send.
function useStopPart(stop, { missing, touched, barAction, buildBody, setForm }) {
  const note = stop?.note;
  useEffect(() => { if (note !== undefined) setForm((prev) => (prev.note === note ? prev : { ...prev, note })); }, [note, setForm]);
  const onPart = stop?.onPart;
  // Its own step before Done (Confirm photos), on the same button as on the lawn sheet.
  const latest = useRef(barAction);
  latest.current = barAction;
  const { label, disabled = false } = barAction || {};
  useEffect(() => {
    onPart?.({ missing, touched, action: label ? { label, disabled, onAction: () => latest.current?.onClick?.() } : null });
  }, [onPart, missing, touched, label, disabled]);
  useEffect(() => { if (stop) stop.bodyRef.current = buildBody; });
}

// The stop's sheet has the note, the closeout, the contact block and the one report.
const ofStop = (ctx) => ({ ...ctx, oneBreathCloseout: false, wrapUp: false, fastCompletePhase1: false });

/** The lawn visit as one page of a pest visit's sheet (FastCompleteBothVisits.jsx useLawnPage). */
export function LawnStopPage({ service, request, submission, locked, isMobile, dictationPending, onDictationPending, onOverlay, ...stop }) {
  const ctx = useLawnFastContext({ base: `/admin/dispatch/${service.id}`, request, service });
  const stopCtx = useMemo(() => ofStop(ctx), [ctx]);
  const troubleAnchor = useLawnTroubleAnchor(ctx, request);
  const propertyAreas = usePropertyAreaLifecycle();
  const savedRef = useRef(false);
  const [catalog, setCatalog] = useState({ products: [], error: '' });
  useEffect(() => {
    let live = true;
    request('/admin/dispatch/products/catalog')
      .then(({ products }) => { if (live) setCatalog({ products, error: '' }); })
      .catch(() => { if (live) setCatalog({ products: [], error: 'Could not load the products.' }); });
    return () => { live = false; };
  }, [request]);
  const waiting = waitingView(ctx, catalog.products, catalog.error);
  const cannot = !ctx.loading && [ctx.handoff, ctx.blockedReason, ctx.loadError].some(Boolean);
  const { onPart } = stop;
  useEffect(() => { if (cannot) onPart({ cannot, touched: false, missing: '', action: null }); }, [cannot, onPart]);
  if (ctx.handoff) return <p className="tech-visit-muted tech-visit-status--warn" role="status">Finish this lawn from the schedule.</p>;
  if (waiting) return waiting.content;
  return (
    // The stop's sheet keeps its own draft; the lawn keeps the lawn's.
    <SheetDraftContext.Provider value={null}>
      <ChinchNymphsProvider month={ctx.addOnsMonth}>
        <LawnFastForm stop={stop} service={service} request={troubleAnchor.request} troubleAnchor={troubleAnchor} catalog={catalog.products} ctx={stopCtx} propertyAreas={propertyAreas} submission={submission} savedRef={savedRef} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} onOverlay={onOverlay} isMobile={isMobile} />
      </ChinchNymphsProvider>
    </SheetDraftContext.Provider>
  );
}

function LawnFastForm({ stop = null, service, request, troubleAnchor, catalog, ctx, propertyAreas, submission, savedRef, locked, dictationPending, onDictationPending, onOverlay, onFullForm, isMobile, onWrapChecking }) {
  const serviceId = service?.id;
  const base = `/admin/dispatch/${serviceId}`;
  const typed = ctx.findingsType === LAWN_FINDINGS_TYPE;
  const defaultForm = useMemo(() => ({ note: '', officeNote: '', tipId: '', customTip: '', blogPost: null, lawnSqft: '', customerHome: initialCustomerHomeOf(service) }), [service]);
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
      const item = scoutItemOf(next, tetrinoScout.target, sheetCtx.tetrinoScout?.productId);
      if (!item) throw new Error(scoutRefusalOf(next, tetrinoScout.target));
      products.applyScoutPlan(item, tetrinoScout.target === 'chinch' && next.chinch ? 'chinch' : undefined);
      setTetrinoScout((current) => ({ ...current, applied: true, productId: item.productId }));
      setTetrinoScoutSaved(signature);
    } catch (err) {
      setTetrinoScoutError(err?.message || 'Could not save the scouting decision. Try again.');
    } finally {
      setTetrinoScoutBusy(false);
    }
  }, [base, products, request, service, sheetCtx.tetrinoScout?.productId, tetrinoScout, tetrinoScoutSignature]);
  const liveCtx = useNymphContext({ base, request, ctx: sheetCtx, planKey: sodRereads });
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
  const [form, setForm] = useState(() => ({ ...defaultForm, ...initialDraft?.form }));
  const { guide, status: guideStatus, guideChecks, onGuideCheck } = useTreatmentGuideState({ base, request, enabled: ctx.treatmentGuide, assessmentId, photosSkipped, unusable, planKey: sodRereads, weeds: lawnNamedWeeds.namedWeedKeys(form.note).join(',') });
  // What the latest decision offers and holds (it only warns: owner 2026-11-26).
  const { gov } = useGuideGovernance({ ctx: liveCtx, guide, status: guideStatus });
  // The one Weed spots decision on screen (the guide's fresh read once it has answered).
  const weedMix = effectiveWeedMix(guide, liveCtx);
  // The whole-lawn area: this visit property's known lawn area, never a planned product's own
  // (possibly partial) area and never the customer-wide turf profile (at a
  // secondary property that can be the primary's lawn).
  // The technician can change it for this visit.
  const lawnSqft = visitLawnSqft(form.lawnSqft, propertyAreas.wholeLawn);
  // Every reader of the rows (Complete's checks, the stock hold, the body, the
  // cards) sees the figured amounts; only the tech's entries live in state.
  const areas = liveCtx.troubleAreas;
  const rows = useMemo(
    () => workedRows(products.rows, { lawnSqft, wholeLawn: propertyAreas.wholeLawn, spotRules: ctx.spotRules, weedMix }),
    [products.rows, lawnSqft, propertyAreas.wholeLawn, ctx.spotRules, weedMix],
  );
  // The Wrap-up: the full form's bottom section.
  const phase1 = ctx.fastCompletePhase1 === true;
  const wrapUp = useWrapUp({ gate: ctx.wrapUp, submission, service, request, base, applicationsRecorded: rowsShowSpray(rows, (row) => row.method), reentryProducts: reentryProductsOf(rows), reentryByLabel: true, spotFlagEnabled: phase1, fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking });
  // Why the property areas hold Complete: the first read has not answered, or a
  // refresh after a refused completion has not brought a fresh version yet (or
  // failed: PropertyServiceAreas shows the error with Retry).
  let areaHold = '';
  if (!propertyAreas.settled) areaHold = 'Checking the lawn area\u2026';
  else if (propertyAreas.refreshing) areaHold = propertyAreas.failed ? 'The property areas did not reload. Tap Retry, then Complete.' : 'Reloading the property areas\u2026';
  const [gaugeHeightIn, setGaugeHeightIn] = useState(() => initialDraft?.gaugeHeightIn ?? null);
  const draft = useLawnFastDraft({ service, defaults: defaultForm, form, gaugeHeightIn, productEdits: products.productEdits, submission, savedRef, initialDraft });
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  useCustomerFromNote({ note: form.note, service, setForm });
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

  // Every lawn product is in the search (owner 2026-10-09). A yearly limit and a hold only warn (owner 2026-10-30, 2026-11-26).
  const picker = useProductPicker({
    line: 'lawn',
    products: catalog,
    commonProducts: [],
    rows,
    locked: locked || dictationPending,
    isMobile,
    // With no catalog to pick from (a one-time visit with no planned rows, or the
    // plan unavailable) "+ Other product" hands the visit to the full form.
    onFullForm,
    onPick: products.pickProduct,
  });
  const guideHold = guideHoldReason({ gov, status: guideStatus });
  const tetrinoRecorded = !sheetCtx.tetrinoScout || tetrinoScoutSaved === tetrinoScoutSignature;
  const tetrinoScoutOnly = tetrinoRecorded && tetrinoScout.target === 'none';
  const { oneBreath, noteBlock, appendNote } = useLawnOneBreath({ ctx, serviceId, request, catalog, sheetCtx, products, rows, form, setForm, setField, dictating, newSod, tetrinoScoutOnly, wrapUp, dictationPending, service, locked, initialDraft });
  // The May scout record only warns (owner 2026-11-26, "everything should only be warned, never blocked from using, for now"):
  // the prompt stays, the server accepts Tetrino without it, and Complete is not held.
  const tetrinoWarnings = tetrinoLinesOf({ warned: useWarned(), scout: sheetCtx.tetrinoScout, decision: tetrinoScout, recorded: tetrinoRecorded, rows, lawnSqft });
  // While the rooted tick is saved and the holds are read again, the sheet waits (a released line is not yet back).
  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  const missingReason = oneBreath.holdReason(addonCheck.holdReason(previewGuard.missingReason(missingRequirement({ sodWait, tetrinoBusy: tetrinoScoutBusy, noProductOk: noProductOkOf(newSod) || tetrinoScoutOnly, form, rows, guideHold, lawnSqft, areaHold, gaugeHeightIn, photosReady: progress.photosReady, missingPhotoLabel: progress.missingPhotoLabel || ADD_PHOTO, photosSkipped, assessed: progress.assessed, canConfirm: progress.canConfirm, assessmentId, assessmentReady, ctx, unusable, dictationPending, stockRow }))));
  const barAction = barActionFor({ missingReason, dictationPending, progress, block });
  const footerWarnings = [...lawnSizeWarnings(form.lawnSqft, propertyAreas.wholeLawn), ...tetrinoWarnings, ...missingAreaWarningsOf(rows, lawnSqft), ...blankAmountWarnings(rows, lawnSqft)];
  const buildBody = () => ({ ...completionBody({ newSod, form: addonCheck.withNote(form), rows, ctx: sheetCtx, assessmentId, gaugeHeightIn, lawnSqft, propertyAreas: propertyAreas.data, typed, tipsAvailable, guideCards: guideCardsOf(guide), guideChecks, tetrinoScout: sheetCtx.tetrinoScout && tetrinoRecorded ? tetrinoScout : null, customerText: wrapUp.fields(CUSTOMER_TEXT_FLAGS) }), ...addonCheck.notDoneField(), ...outlineReuse.field(), ...oneBreath.officeNoteField });
  usePrepareRecommendations({ base, request, ctx: sheetCtx, missingReason, locked, assessmentId, rows });
  const submit = async () => {
    if (missingReason && !submission.hasPendingBody()) return;
    // The Wrap-up's review checks (the full form's); a stored attempt replays its body unchanged, so they skip it.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    const names = rows.map((row) => row.name).join(', ');
    submission.submit(buildBody, [names, confirmedLabel].filter(Boolean).join(' · '));
  };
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

  const sodBanner = <SodBanner newSod={newSod} onRooted={confirmSodRooted} locked={locked} dictationPending={dictationPending} />;
  const work = (
    <>
      <section className="tech-visit-choice-section">
        <h3 className="sr-only">Lawn photos</h3>
        <LawnPhotos withClip={!stop}
          block={block}
          captureFor={{ serviceId, onNote: appendNote, locked }}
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
        ctx={sheetCtx} request={request} newSod={newSod} weedMix={weedMix} gov={gov} rows={rows} products={products} catalog={catalog} lawnSqft={lawnSqft} guide={guide} guideChecks={guideChecks} onGuideCheck={onGuideCheck} locked={locked || dictationPending} other={picker.button} popover={picker.popover} inlineSearch={picker.inlineSearch} lawnSize={{ value: form.lawnSqft, wholeLawn: propertyAreas.wholeLawn, estimated: propertyAreas.lawnEstimated, onChange: (value) => setField('lawnSqft', value) }}
        propertyAreasSlot={<PropertyServiceAreas request={request} serviceId={serviceId} serviceLine="lawn" disabled={locked || dictationPending} refreshToken={propertyAreas.refreshToken} onMeasurements={propertyAreas.onMeasurements} onUnavailable={propertyAreas.onUnavailable} />}
      />
      <TreatmentZoneMapSection eligible={service.traceEligible !== false} traced={traced} hasCurrent={ctx.hasCurrentTreatmentZone} hasPrior={ctx.hasPriorTreatmentZone} reusableOutline={ctx.reusableOutline} outlineReuse={outlineReuse} disabled={locked || dictationPending} onOpen={openTracer} />
      <TreatmentAddonsSection check={addonCheck} locked={locked} />
    </>
  );
  // Sprinklers and mowing day are for a lawn we keep coming back to: a one-time service asks neither (owner 2026-12-24).
  const routine = !typed && (<><CustomerInfoCard key={service.id} serviceId={service.id} customerId={visitCustomerId(ctx.visit, service)} request={request} sections={['sprinklers']} boxes locked={locked} style={{ margin: 0 }} /><TechMowingDayCard service={service} request={request} eligible={ctx.mowDayCapture === true} locked={locked} /></>);
  const stockCheck = (stockRow || submission.error === STOCK_LOCKOUT_MESSAGE) && !locked && (
          <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={checkingStock} onClick={checkStock}>Check stock</Button>
        );
  const touched = [assessmentId, progress.photos, progress.assessed, gaugeHeightIn != null, products.productEdits].some(Boolean);
  useStopPart(stop, { missing: missingReason, touched, barAction: missingReason === ADD_PHOTO ? null : barAction, buildBody, setForm });
  if (stop) {
    return (
      <div {...picker.coverProps}>
        {sodBanner}
        <fieldset className="tech-visit-form" disabled={locked}>{work}</fieldset>
        {routine}
        {previewGuard.control}
        {footerWarnings.map((warning) => <p key={warning} className="tech-visit-muted tech-visit-status--warn" role="status">{warning}</p>)}
        {stockCheck}
        {picker.sheet}
      </div>
    );
  }
  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps} showFieldContact
        contact={<CustomerContact service={service} visit={ctx.visit} request={request} />}>
        <TimeOnSite since={onSiteAt} />
        <DraftStatusNote testId="lawn-draft-status" restored={Boolean(initialDraft)} saved={draft.hasDraft} />
        {sodBanner}
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={phase1} ctx={ctx} />
          <HotspotMemoryStrip enabled={phase1 && !(areas?.known?.length > 0)} hotspots={ctx.hotspotMemory} />
          <CustomerRequestStrip enabled={phase1} request={ctx.customerRequest} />
          {noteBlock}
          {work}
          <CloseoutExtras wrapUp={wrapUp} optional={[tipsAvailable, blog.available, form.blogPost]}>
            {tipsAvailable && <TipSection quiet library={tips} tipId={form.tipId} customTip={form.customTip} locked={locked} onPick={tipBlog.pickTip} mic={{ serviceId, onPendingChange: dictating.tip }} />}
            {(blog.available || form.blogPost) && <BlogPostSection quiet serviceId={serviceId} search={blog.search} value={form.blogPost} locked={locked} onChange={tipBlog.changeBlog} />}
          </CloseoutExtras>
        </fieldset>
        {routine}
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        {...footerFor({ barAction, missingReason, submission, submit })} warn={!!stockRow}
        warnings={footerWarnings} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />}
        coverProps={picker.coverProps}
      >
        {stockCheck}
      </CompleteFooter>
      {picker.sheet}
    </div>
  );
}

// ── products ────────────────────────────────────────────────────────────────

// The technician says how a product they added went down: spots or the whole lawn. A program spot spray stays one, and the plan says for the rest.
const asksHow = (row) => (row.added || !row.method) && !(row.fromProtocol && isGallonSpot(row));

// What a row's square feet box shows (sqftBox). A planned spot's size is a guess, so it is not shown. Null: it is not measured in square feet.
function sqftBoxOf(row, lawnSqft) {
  if (!row.spotRule && requirementOf(row)?.unit !== 'sqft') return null;
  const usual = row.spotRule ? row.added && lawnSqft : areaOf(row, lawnSqft);
  const box = sqftBox(row, usual, lawnSqft);
  return { ...box, ask: asksSqft(row, box, !row.spotRule) };
}

// The rate a row goes down at, the spreader's dial for it, and the plan's own area while that is what it goes by.
function rateLine(row, { shown, over, lawnSqft }) {
  const area = requirementOf(row)?.unit === 'sqft' ? recordedSqft(row, areaOf(row, lawnSqft), lawnSqft) : null;
  // Worked-out feet come from the rate, so the rate shown is that one, not the amount divided back.
  const putDown = (row.areaWorked && !pastLawn(row, strengthOf(row), lawnSqft) && areaStrengthOf(row)) || rateOf(row) || rateWorkedOut(shown, area);
  const ownArea = area && area !== lawnSqft && !row.tankEntry ? `Planned area, ${area.toLocaleString('en-US')} sq ft` : '';
  // Past the whole lawn, the rate is what the lawn's own square feet got.
  const onLawn = over && area === lawnSqft ? `${lawnRateText(shown, putDown)} on ${area.toLocaleString('en-US')}` : lawnRateText(shown, putDown);
  return [onLawn, dialText(shown, putDown), ownArea].filter(Boolean).join(' · ');
}

// The rows as the tabs read them. `byGallons`: entered in the gallons of its tank. `how`: the ways it may have gone down, when that is asked.
function entryOf(row, { lawnSqft, methods }) {
  const shown = inUsageUnit(row);
  const tank = tankOf(row);
  const spot = isGallonSpot(row);
  const sqft = sqftBoxOf(row, lawnSqft);
  const asEntered = tank && !row.gallonsOther && !row.tankEntry ? tank.gallons : row.sprayedGallons;
  return {
    row, shown, tank,
    byGallons: spot || !!tank,
    gallons: tankGallons(row, asEntered),
    strong: !!strengthOf(row),
    most: spot ? MAX_GALLONS : MOST_LAWN_GALLONS,
    area: !row.spotRule && sqft ? recordedSqft(row, areaOf(row, lawnSqft), lawnSqft) : '',
    rate: rateLine(row, { shown, over: sqft?.over, lawnSqft }),
    detail: spotAmountText(shown, null),
    sqft,
    how: asksHow(row) ? fittingChoices(methods, row.product, 'lawn', [row.plannedMethod, row.method]) : null,
  };
}

// What a tap does. The plan's product comes back as the plan has it, and the program's starts as the program has it; the surfactant leaves with the last product that takes it.
function useProductTaps({ ctx, catalog, products, surfactant, handOver }) {
  const { rows, pickProduct, addProduct, putBack, removeRow } = products;
  const has = (id) => rows.some((row) => sameId(row.productId, id));
  const add = (product) => {
    const started = plannedRows(ctx, catalog).find((row) => sameId(row.productId, product.id));
    const item = uniquePlanned(ctx.planned).find((planned) => sameId(planned.productId, product.id)) || programItemOf(ctx, product);
    if (started) putBack(started);
    else if (item) addProduct(product, { planned: item });
    else pickProduct(product);
  };
  const remove = (id) => {
    const others = rows.some((row) => !sameId(row.productId, id) && takesSurfactant(row));
    handOver(id);
    removeRow(rows.find((row) => sameId(row.productId, id)).productId);
    if (surfactant && takesSurfactant(rows.find((row) => sameId(row.productId, id))) && !others && has(surfactant.id)) removeRow(surfactant.id);
  };
  const toggle = (product) => (has(product.id) ? remove(product.id) : add(product));
  const toggleSurfactant = () => (has(surfactant.id) ? removeRow(surfactant.id) : add(surfactant));
  return { toggle, toggleSurfactant };
}

// The month's own products, in the program's order. One that is held, or for mapped take-all areas only, is never put first.
const monthIdsOf = (ctx, gov) => [
  ...uniquePlanned(ctx.planned).map((item) => item.productId),
  ...[...[...(ctx.addOns || []), ctx.chinch?.item].filter(Boolean).map((item) => item.productId), ...(ctx.monthProductIds || [])]
    .filter((id) => ![gov.held, gov.takeAll].some((set) => set.has(id.toLowerCase()))),
];

export function ProductsSection({ ctx, request, newSod = null, weedMix, gov, rows, products, catalog, lawnSqft, lawnSize, guide = null, guideChecks = {}, onGuideCheck, locked, other, popover, inlineSearch, propertyAreasSlot }) {
  const { updateRow, addProduct } = products;
  const shown = useProductWarnings();
  const monthIds = monthIdsOf(ctx, gov);
  // Whatever is planned or on the visit has its card, in the catalog or not.
  const listed = [...new Map([...uniquePlanned(ctx.planned).map((item) => catalogProductFor(item, catalog)), ...rows.map((row) => row.product), ...catalog].map((product) => [String(product.id).toLowerCase(), product])).values()];
  const surfactant = surfactantOf(catalog, monthIds);
  const entries = rows.map((row) => entryOf(row, { lawnSqft, methods: ctx.methods }));
  // The product an amount was entered on leaves its tank: the others keep what that amount came to.
  const handOver = (id) => {
    const gone = rows.find((row) => sameId(row.productId, id));
    const heir = heirOf(rows, gone);
    if (heir) updateRow(heir.productId, sizeKept(gone));
  };
  const taps = useProductTaps({ ctx, catalog, products, surfactant, handOver });
  const onRow = ({ row }, patch) => { updateRow(row.productId, patch); if ('method' in patch) handOver(row.productId); };
  // The products of a tank. Amounts said for them that do not agree are a mix of their own from here on, until it is taken off.
  const tankFor = ({ row }) => entries.filter((entry) => entry.row === row || (tankKeyOf(row) && tankKeyOf(entry.row) === tankKeyOf(row)));
  const mixOf = (one) => {
    const { row } = one;
    const tank = tankFor(one);
    if (row.tankEntry === 'mix' && !row.ownMix) tank.forEach((entry) => updateRow(entry.row.productId, { ownMix: true }));
    return tank;
  };
  const enter = (entry, patch) => { mixOf(entry); updateRow(entry.row.productId, patch); };
  // Any one works out the other two for its whole tank; an amount typed stays (lawn-spray-entry.js).
  const onGallons = (entry, patch) => updateRow(entry.row.productId, gallonsEntry(entry, tankFor(entry), patch));
  const onArea = (entry, treatedSqft) => enter(entry, { treatedSqft, areaCarried: false, amountPicked: true, entering: 'sqft' });
  const onAmount = (entry, patch) => {
    const tank = mixOf(entry);
    if (isTypedOver(entry, patch, tank)) tank.forEach((item) => updateRow(item.row.productId, mixOn(item)));
    updateRow(entry.row.productId, { amountUnit: entry.shown.amountUnit, amountPicked: true, entering: 'amount', ...patch });
  };
  // The server left the surfactant out of this visit's mix, for the heat.
  const surfactantNote = (row) => (shown && weedMix?.surfactant?.included === false && sameId(row.productId, weedMix.surfactant.productId) ? weedMix.surfactant.note : '');
  const notesOf = (row) => [...new Set([...rowNotes(row, { ctx, newSod, gov, rows, shown }), ...(row.gateNotes || []), surfactantNote(row)].filter(Boolean))];
  const stopOf = (product) => bahiaStop(product.name, ctx.grassProductWarnings?.grassType === 'bahia');
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={inlineSearch} />
      {ctx.plannedUnavailable && !rows.some((row) => row.planned) && (
        <p className="tech-visit-muted" role="status">The planned products could not be loaded. Add what you applied.</p>
      )}
      {newSod?.noWholeLawn && <p className="tech-visit-muted" role="status">{newSod.noWholeLawn}</p>}
      {propertyAreasSlot}
      <LawnProductTabs request={request} catalog={listed} monthIds={monthIds} heldIds={[...gov.held, ...gov.takeAll]} entries={entries} surfactant={surfactant} locked={locked} onToggle={taps.toggle} onSurfactant={taps.toggleSurfactant} onArea={onArea} onGallons={onGallons} onAmount={onAmount} lawnSqft={lawnSqft} lawnSize={<LawnSizeField {...lawnSize} locked={locked} />} onChange={onRow} notesOf={notesOf} stopOf={stopOf} />
      <TreatmentGuide newSod={newSod} guide={guide} checks={guideChecks} onCheck={onGuideCheck} rows={rows} catalog={catalog} locked={locked} onAdd={addProduct} />
      <HeldLines items={splitHeldPlanned(uniquePlanned(ctx.planned), newSod).held} newSod={newSod} rows={rows} catalog={catalog} locked={locked} onAdd={addProduct} />
      {!inlineSearch && <OtherProductButton {...other} popover={popover} />}
    </section>
  );
}

// A suggestion's note.
export function CardNote({ note }) {
  const said = useQuiet(withoutLimit)(note);
  return said ? <p className="tech-visit-muted" role="status">{said}</p> : null;
}

// What must stay in sight under a product: a label limit, a hold, a tank warning.
// `shown` false (product warnings off): only where it may go, a limit that could not be read, what new sod changed and how to mix it.
function rowNotes(row, { ctx, newSod, gov, rows, shown }) {
  const sod = [row.sodSwap?.reason, sodRowNote(newSod, row.productId)];
  if (!shown) return [whereAndLimitNote(gov, row.productId), ...sod, ...grassWarningsForProduct(ctx.grassProductWarnings, row.name).map(mixingOnly), ...tankWarningsForRow(row, rows, { productWarnings: false })].filter(Boolean);
  return [
    whereAndLimitNote(gov, row.productId),
    ...sod,
    ...grassWarningsForProduct(ctx.grassProductWarnings, row.name),
    ...tankWarningsForRow(row, rows),
    limitRowNote(gov, row.productId),
    heldRowNote(gov, row),
  ].filter(Boolean);
}

// The catalog product a plan-shaped item stands for. A product the sheet's catalog does not list
// still opens as a row, built from the item's name, like a planned row (plannedRows).
const catalogProductFor = (item, catalog) => (catalog || []).find((product) => sameId(product.id, item.productId)) || { id: item.productId, name: item.name || 'Product' };

// The guide's cards, or null while there is no guide.
const guideCardsOf = (guide) => (guide ? guide.cards : null);

// The plan's notes for the products a card offers (a watering hold), each once.
const gateNotesOf = (items) => [...new Set(items.flatMap((item) => item.gateNotes || []))];

// What the completion's guide record says of one card.
const guideRecordCard = (card, { checks, on }) => ({ kind: card.kind, shown: true, checked: checks[card.kind] || null, taken: cardOnSheet(card, on), productIds: card.productIds });

// Every product a card offers is on the sheet (a half-added weed mix is not: its tap finishes it).
const cardOnSheet = (card, on) => card.productIds.length > 0 && card.productIds.every((id) => on.has(String(id).toLowerCase()));

// "Suggested from this lawn" (GATE_LAWN_TREATMENT_GUIDE): one card per photo finding. The server
// decided every word and every product; this renders them and performs the taps. A card with a
// check asks the tech to do it first: "Found at the edge. Add it" opens the product as a spot row (the
// same path as a single add-on tap) and "Nothing found" dismisses the card. The weed card is the
// Weed spots entry's own tap. Nothing is added by itself.
// The new-sod words for a guide card: the hold reason (or the part-of-lawn note) of every product the card can add, each once.
function sodCardWords(card, newSod) {
  return [...new Set((card.items || []).map((item) => sodWords(sodLineOf(newSod, item.productId))).filter(Boolean))];
}

function TreatmentGuide({ newSod = null, guide, checks, onCheck, rows, catalog, locked, onAdd }) {
  const titleId = useId();
  const visible = (guideCardsOf(guide) || []).filter((card) => checks[card.kind] !== 'none');
  // Nothing suggested, or every card dismissed: no box.
  if (!visible.length) return null;
  const on = new Set(rows.map((row) => String(row.productId).toLowerCase()));
  // The tap adds what THIS card names (the fresh read), the weed card's rows as the entry's rows.
  const add = (card) => {
    card.items.forEach((item) => onAdd(catalogProductFor(item, catalog), { planned: item, guided: card.kind }));
    if (card.check) onCheck(card.kind, 'found');
  };
  return (
    <div className="tech-protocol-addons tech-guide" role="group" aria-labelledby={titleId}>
      <div className="tech-protocol-addons-head">
        <h4 id={titleId} className="tech-protocol-addons-title">Suggested from this lawn</h4>
      </div>
      {visible.map((card) => {
        // A product picked in the tabs leaves the card's check to answer: picking it is no find.
        const onSheet = cardOnSheet(card, on) && !(card.check && checks[card.kind] !== 'found');
        return (
          <div key={card.kind} className="tech-guide-card" role="group" aria-label={`${card.title} suggestion`}>
            <p className="tech-protocol-addon-name">{card.title}</p>
            <p className="tech-visit-muted">{card.finding}</p>
            {card.check && <p className="tech-guide-check">{card.check}</p>}
            {card.detail && <p className="tech-visit-muted">{card.detail}</p>}
            {gateNotesOf(card.items).map((gateNote) => <p key={gateNote} className="tech-visit-muted">{gateNote}</p>)}
            <CardNote note={card.note} />
            <ChinchNymphConfirmSwitch kind={card.kind} locked={locked} />
            {/* What the new-sod holds say about a product this card names, before its action. */}
            {!onSheet && sodCardWords(card, newSod).map((words) => <p key={words} className="tech-visit-status--warn" role="status">{words}</p>)}
            {/* A check-only card (take-all, no trouble area on file) has no product to add. */}
            <div className="tech-guide-actions">
              {card.actionLabel && (
                <Button
                  type="button"
                  variant="primary"
                  className="tech-visit-action tech-protocol-addon-add"
                  aria-label={onSheet ? `${card.title}: on the sheet` : undefined}
                  disabled={locked || onSheet}
                  onClick={() => add(card)}
                >
                  {onSheet ? 'On the sheet' : card.actionLabel}
                </Button>
              )}
              {card.dismissLabel && !onSheet && (
                <Button type="button" variant="ghost" className="tech-visit-action tech-protocol-addon-add" disabled={locked} onClick={() => onCheck(card.kind, 'none')}>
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

function ChinchNymphConfirmSwitch({ kind = 'chinch', locked }) {
  const { confirmed, setConfirmed, month } = useContext(ChinchNymphsContext);
  if (kind !== 'chinch' || !(month >= 4 && month <= 10) || typeof setConfirmed !== 'function') return null;
  return (
    <FieldSwitchRow label="Live chinch bug nymphs confirmed" checked={confirmed === true} disabled={locked} onChange={setConfirmed} />
  );
}
