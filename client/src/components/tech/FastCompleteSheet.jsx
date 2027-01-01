// client/src/components/tech/FastCompleteSheet.jsx
//
// Fast Complete — a one-screen completion for PEST RE-SERVICE visits
// (server/services/re-service.js: pest_re_service, a free between-visit
// callback). Owner ask: today's forms are "too long and laborious for techs"
// for what is, in practice, a quick targeted treatment.
//
// The visit note leads the sheet: the tech talks (or types), adds photos, and
// may pick ONE tip for the customer (owner ruling 2026-09-28: one per service
// visit, chosen from that visit's options). Photos are staged against the
// visit through the existing photo manager and promoted at completion.
//
// Records what the application record needs. The HOUSE PEST MIX (Taurus SC,
// LESCO Crosscheck Plus, LESCO 90/10 surfactant — lib/pest-default-mix.js)
// starts on the sheet; "+ Other product" adds any other catalog product
// (FastCompleteProductPicker.jsx) with the amount the tech types, in units a
// truck can measure (lib/fast-complete-products.js: never mL; tsp goes to
// the server as fl oz). Per product: amount, rate, how it went down (the How
// row for sprays unless the tech picks another way for an added product),
// pests targeted and where; plus the activity seen when the server keeps a
// tech rating. It submits the FULL completion endpoint (POST
// /admin/dispatch/:id/complete → completeScheduledService), NOT
// /pest-recap: the full path records per-product method, targets, amounts,
// rates and areas. "Full form" opens the full completion screen — the
// Dispatch CompletionPanel — before any attempt may have reached the
// server; so does "+ Other product" when the product list did not load.
// The sheet is the one form a tech sees (owner 2026-10-08, as the lawn sheet):
// the Full form button shows only while the sheet says the visit needs the
// full form (a hold that names it, a visit the sheet can't open) or a read
// the sheet depends on failed (the report, the photos, the trace).
//
// Customer text (dark, GATE_FAST_COMPLETE_RECAP, `service.recapEnabled`): off,
// the sheet pins sendCompletionSms / requestReview / includePayLink to false
// and the customer gets nothing. On, it asks for the ONE fixed re-service text
// (customerRecapMode 'reservice_fixed'); the SERVER builds it from the saved
// facts (address, where, pests, products) and sends it through its normal send
// path, so consent, STOP and opt-out checks still apply. No customer wording
// lives here, no review ask and no pay link go with it, and after Complete the
// tech sees the exact text that went (or why none did) from the response.
//
// The layout is compact (three/four-across choice rows, the note behind a
// tap) so the choices fit a typical phone screen; the Complete button is
// pinned in the footer either way.
//
// Product catalog and visit identity come from GET /admin/dispatch/:id/pest-recap/context.
//
// Report flow (GATE_FAST_COMPLETE_REPORT, owner "ok go" 2026-10-01): with
// `service.reportFlow`, the sheet opens for any open untyped pest visit (a
// re-service or a regular visit) and runs talk, generate the AI report,
// read it, trace the spray, send. The tech talks into the note, adds photos,
// taps whether the customer was home (home, spoke with them, picked every
// time; owner 2026-10-04), the pest activity 1 to 5, one tip and the promise check, then
// generates the report (POST /admin/schedule/generate-report, the full
// form's own request) and reads it before anything goes. Where product went
// down and the pests named are read from the note (POST
// /admin/dispatch/:id/voice-facts, owner 2026-09-30: those facts are voice
// only) and shown under the report. A saved perimeter trace makes the
// sprays perimeter sprays at the trace's length; without one they are spot
// treatments. Send and finish posts /complete as the full form does: the
// visit bills at finish, the customer gets the report text, a regular visit
// also gets the pay link and the review ask (never a re-service). The pieces
// live in FastCompleteReport.jsx.
//
// The frame, header, saved view, note, tip picker and tiles are shared with
// every Fast Complete sheet (FastCompleteParts.jsx), as is the /complete
// submit (hooks/useFastCompleteSubmit.js); products, photos, pests and the
// completion body are this sheet's own.
import { ProductPhotoById } from '../ProductPhoto';
import { thenTryAgain } from '../../lib/requestReason';
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState, useId } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import usePriorTrapsSet, { needsTrapCountOutRoster } from '../../hooks/usePriorTrapsSet';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { shownFeetByStop } from '../../lib/pest-tanks';
import { atMixedRate, mixFor, perGallonOf, pestBandNote, sprayersFor } from '../../lib/spray-gallons';
import { isPestDefaultMixVisit, pestDefaultMixSelections } from '../../lib/pest-default-mix';
import { HOUSE_FL_OZ_PER_GAL, applyTaurusYearlyLimit, isFlOzPerGal, isHouseTaurusAmount, isTaurusProduct, productEpaRegNumber, taurusYearlyNote, taurusYearlyOf } from '../../lib/taurus-yearly-limit';
import { methodsForProduct } from '@application-method';
import { listChanged } from '../../lib/talk-products';
import { useNoteProductRead, useTalkSheet } from './useTalkProducts';
import { useProductWarnings } from '../ProductWarnings';
import { unreadOnly } from '../../lib/quiet-notes';
import { TipAndBlogLines, useCustomerFromNote } from './TalkVisitLines';
import { defaultApplicationMethodForLine, prefillRateCeiling, resolveRatePrefill } from '../../lib/product-rate-prefill';
import {
  cardRateRow, protocolCompletionDefaultSelections, shouldApplyProtocolCompletionDefaults, withLabelUseRates,
  isReservicePestCard,
} from '../../lib/protocol-completion-defaults';
import {
  applyPropertySizedPestRows, applyPropertySizedSpecialtyRows,
  servicedOrActiveStationCount, stationBaitDoseFor, suggestedSpecialtyDose, suggestedStationBaitDose,
  sizedForMethod, withOutsideSpray,
} from '../../lib/fast-complete-dosage';
import {
  ProductSizingBadge, ProductSizingControls, OverLabelMix, SprayGallons, TankGallons, plannedAmountText, rowAmountText, TopchoiceLimitNotice, autoSizedRateUnit, autofillContextFrom, dosageCtxFor, mergeRowPatch, normalizeRowAmountPatch, sizingUiFor,
} from './FastCompleteProductSizing';
import { listsProducts, onPestLines, protocolRows } from '../../lib/protocol-sheet-rows';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import useVisitPicks from './useVisitPicks';
import { pickLineFor } from '../../lib/visit-rates';
import {
  categoryLabel, hasAmount, productUnits, rowAmount, stockHolds,
} from '../../lib/fast-complete-products';
import { hasRoachGel } from '../../lib/roach-sheet-rows';
import { submittedAmount } from '../../lib/measure-units';
import { pestSweepActions, pestSweepCompletionFields } from '../../lib/pest-sweep-action';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { isReserviceVisit } from '../../lib/pest-fast-complete';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import CloseoutExtras from './CloseoutExtras';
import { WrapUpClock, WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import { fastCompleteServiceLineFor, isBoraCareSheetService, normalizeBoraCareRows, useBoraCareSheetState } from './BoraCareFastCompleteSection';
import {
  DrivewayProgressStrip, OvernightTimerChips, PreviewGuardNotice, StagedSheetBody, VisitContextStrips,
  canAdjustTimeOnSite, customerRequestFromContext, fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, hotspotMemoryFromContext, onSiteSinceOf,
  recentCustomerCommsFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck,
} from './FastCompleteSpeedParts';
import { resolveVisitPhotoPresets } from '../../lib/service-photo-presets';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { customerMessagesFromContext } from './CustomerMessages';
import ProductsHead from './ProductsHead';
import ProductList from './ProductList';
import { useVisitMaterials } from './VisitMaterials';
import PestProductLines from './PestProductLines';
import { afterSaid, gallonsRecord, typedOver } from '../../lib/amount-gallons';
import { blankRows, eachGallon, inOneUnit, insideSprayRows, pestTankOf, shownStrength, tapPatches } from '../../lib/pest-sheet-rows';
import AreaAddOnAmounts from './AreaAddOnAmounts';
import ValueRow from './ValueRow';
import { addOnRowsHold, seedAddOnRows } from '../../lib/area-addon-report-rows';
import { isChemicalAreaAddOnKey } from '../../lib/areaAddOns';
import { keepsClassicCompleteSheet } from '../../lib/classic-complete-sheet';
import FastCompleteReserviceAsks, { heldByAsks, useReserviceAsks, withAsksHold } from './FastCompleteReserviceAsks';
import { rowsShowSpray } from '../../lib/spray-evidence';
import TechServicePhotosModal from './TechServicePhotosModal';
import TechTreatmentZoneModal from './TechTreatmentZoneModal';
import InspectionPdfPreviewButton from './InspectionPdfPreviewButton';
import { useOutlineReuseSkip } from './OptionalOutlineReuseBanner';
import useTipBlogPairing, { useSuggestedTip } from './useTipBlogPairing';
import VisitCapture, { VisitClipButton } from './VisitCapture';
import { useDraftRef, useDraftRows, useDraftState } from '../../hooks/useSheetDraft';
import {
  CollectPayment, CustomerTextResult, ConfirmPrompt, CustomerHomeSection, PhotoStripSection,
  BlogPostSection, EMPTY_LANE_RECORD, EMPTY_TYPED_RECORD, InspectionCreditToggle, LaneRecordCard, ReportCard, SentSummary, StepFooter, SweepChip,
  TechNoteBoxPhotos, TraceSection, TypedRecordCard, changeTypedRecord, laneWorkHold, mergeTypedRecord, scoreTypedRecord, typedCardFields,
  typedScoreIsTechs,
  WritingView, changeLaneRecord, customerHomeWriterLabel, mergeLaneRecord, perimeterFeetOf, photoCaptionsOf, useBlogPostOffer,
  useVisitPhotos, useVisitTrace,
} from './FastCompleteReport';
import { NO_STATION_GATE, NO_STATION_READ, NO_STATION_MAP, StationCard, stationMapOf, useStationChecks } from './FastCompleteStations';
import { SERVICE_COMPLETION_PRESETS } from '../../lib/service-completion-presets';
import AREA_SCOPES from '../../../../shared/treatment-area-scopes.json';
import {
  completionAreasForTypedFindings, isNoPesticideCloseoutAllowed, parseApplicationAreas, priorTrapCountFromStationState, rodentBaitMonitoringHold, rodentBaitNoPesticideExtra, trapSetupConflicts, typedActivityScoreConflict, typedFieldRequiredNow,
  typedFormTakesPlaces, typedTreatmentAreaField, typedZeroStateRefusesBody,
} from '../../lib/typed-findings-rules';
import {
  AmountEntry, AmountRow, CLOSED_VISIT_STATUSES, Chip, ChoiceSection, CompleteFooter, FastCompleteFrame, OtherProductButton, RecoveredCompletion, refusalWithoutContext, ProductTileButton,
  SavedView, VisitBody, SheetHeader, TipSection, fittingChoices, VisitNote, customerNameOf, isSendableRateUnit, methodLabel, techTipsOf, toggleInSet, useFastCompleteCloseGuard, usePhotoManager,
  useDictationSources, useProductPicker, useTipLibrary, visitChangedSinceSchedule, withFreshStock, detailsHandler, offersFullForm,
  SEND_LABEL,
} from './FastCompleteParts';

// Kept importable from here (FastCompleteLawnReserviceSheet and the products suite read it from this path).
export { isSendableRateUnit };
import {
  OfficeNote, VoiceFillMicBar, VoiceFillReview, useNoteClip, useProductVoiceFill, useVoiceFillSheet,
} from './FastCompleteVoiceFill';
import {
  BaitVisitResults, LeaveOpen, StaysOpen, useLawnPage, baitVisitsOn, baitVisitsWait, noPayLinkOn, sheetRowsOf, useBothSubmissions, useBothVisits, useSheetRows, useWrapUpService, withBaitVisits,
} from './FastCompleteBothVisits';
import ServicePages, { pageAt } from './FastCompleteServicePages';
import { lazyPanel } from '../LazyPanel';
import { STATION_VISIT_TYPES } from '../../lib/finish-with-pest';
import { useDictationOutcome } from '../../lib/dictationOutcome';
import { OneBreathCloseoutStrip, useOneBreathCloseout } from './OneBreathCloseoutAssist';
import { Button, Field, Input, ActionFeedback } from '../ui';
import {
  EXTERIOR_ONLY_LANES, buildVisitFooterConfig, hydrateProductRowsFromUndo, initialReportFormFromUndo,
  isEditableOneTapUndoDraft, isSheetLocked, shouldShowRecoveredCompletion,
} from './fastCompleteOneTap';
import '../../styles/tech-workflow.css';
import { reentryProductsOf } from '../../lib/fast-complete-wrap-up';

// How the SPRAY products went down. Spot treatment needs no measured area;
// a perimeter spray records its linear feet (the application record's area
// and the server's perimeter-footage check).
const METHOD_CHOICES = [
  { value: 'spot_treatment', label: 'Spot treatment' },
  { value: 'perimeter_spray', label: 'Perimeter spray' },
];
const SPRAY_METHODS = new Set(METHOD_CHOICES.map((choice) => choice.value));
// Every way a product goes down as a spray, a catalog's own method included
// (product-rate-prefill.js): a note that says "didn't spray" contradicts any
// of them, not only the How row's two (codex local r17).
// The How row's starting pick.
const DEFAULT_METHOD = 'spot_treatment';
// The ways an added product can go down, beside its own catalog method.
const ROW_METHOD_CHOICES = [
  ...METHOD_CHOICES,
  { value: 'bait_placement', label: 'Bait placement' },
  { value: 'granular_broadcast', label: 'Granular' },
];
// A lane visit's products (GATE_LANE_VOICE_FILL) also go down the ways the
// full form records specialty work: a yard broadcast, a mosquito barrier
// mist, a mound drench.
const LANE_METHOD_CHOICES = [
  ...ROW_METHOD_CHOICES,
  { value: 'broadcast_spray', label: 'Broadcast spray' },
  { value: 'fog_ulv', label: 'Fog/ULV' },
  { value: 'soil_drench', label: 'Soil drench' },
];
// The ways a palm visit's products go down: in the trunk, on the fronds or around the root zone.
const PALM_METHOD_CHOICES = [
  { value: 'trunk_injection', label: 'Trunk injection' },
  { value: 'soil_drench', label: 'Soil drench' },
  { value: 'foliar_spray', label: 'Foliar spray' },
  { value: 'granular_broadcast', label: 'Granular' },
  { value: 'spot_treatment', label: 'Spot treatment' },
  { value: 'broadcast_spray', label: 'Broadcast spray' },
];
const TYPED_PRODUCT_LANES = { mosquito_event: 'mosquito', palm_injection: 'palm' };
// The lane a typed form's products resolve on; any other form keeps the pest line.
const typedProductLane = (type) => TYPED_PRODUCT_LANES[type] || 'typed';
// The lanes with a product line of their own.
const OWN_LINE_LANES = ['mosquito', 'palm'];

// The line a lane visit's products resolve on, as the full form resolves
// them: the mosquito lane's own (a methodless liquid is a barrier mist),
// palm care its own, an area add-on's the lawn line (lib/areaAddOns.js), every
// other lane the pest line, bed bug's indoors.
function laneLine(lane, other) {
  if (isChemicalAreaAddOnKey(lane)) return 'lawn';
  return OWN_LINE_LANES.includes(lane) ? lane : other;
}
const laneProductLine = (lane) => ({ serviceLine: laneLine(lane, 'pest'), interiorLane: lane === 'bed_bug_treatment' });
// With no method of its own in the catalog, the shared pest resolver calls
// anything outside a bait category a spray, which then follows the How row.
// A product's form — its name, category or catalog formulation — says
// otherwise: a sprayable dry form (WSG, WDG, WG, WP, DF, SG, soluble
// granules) still follows the How row, but a bait, block, station or gel
// is placed and a granule is broadcast.
const SPRAYED_DRY_FORM = /\b(wsg|wdg|wg|wp|df|sg|soluble)\b/i;
const PLACED_FORM = /\b(baits?|blox|stations?|gels?)\b/i;
const BROADCAST_FORM = /\bgranul\w*/i;

const PEST_CHIPS = ['Ants', 'Roaches', 'Spiders', 'Silverfish', 'Wasps', 'Earwigs'];
const PEST_CHIPS_MORE = ['Fleas', 'Crickets', 'Centipedes', 'Other'];
const AREA_CHIPS = ['Inside', 'Outside', 'Garage'];
// Four taps on the server's 0–5 activity scale. Labels come from the
// server's active scale (tech-rating-allowed) so the tap means what the
// report will say; these are only the fallback.
const ACTIVITY_LEVELS = [
  { value: 'none', label: 'None', rating: 0 },
  { value: 'light', label: 'Light', rating: 2 },
  { value: 'moderate', label: 'Moderate', rating: 3 },
  { value: 'heavy', label: 'Heavy', rating: 5 },
];

// Why the live context can't be completed here, or '' when it can: the
// schedule row the tech tapped may be stale, so the loaded visit must still
// be that visit (same customer, day and property), still an open pest
// re-service (any open pest visit in the report flow), and still eligible
// for the short form (not typed or project-backed).
// The report flow opens on any open pest visit, so the live visit must still
// be the service the tech tapped (the header shows the schedule's): an office
// edit that changed the service since the schedule loaded is a changed visit.
function serviceChangedSinceSchedule(visit, service) {
  // The row's stored label, as the context reports it (the schedule shows a
  // cleaned-up one).
  const changedType = service?.routedServiceType && visit?.serviceType
    && String(service.routedServiceType).trim() !== String(visit.serviceType).trim();
  const changedKey = service?.routedServiceKey && visit?.serviceKey && service.routedServiceKey !== visit.serviceKey;
  return !!(changedType || changedKey);
}

// The lane a report-flow visit was routed as (GATE_LANE_VOICE_FILL): the
// lane the live visit must still read as, and whose record the sheet reads.
const routedLaneOf = (service) => (service?.reportFlow === true && service.laneFlow === true ? service.laneKey || null : null);
// The typed form a report-flow visit was routed as (GATE_TYPED_VOICE_FILL):
// the form the live visit must still read as, and whose record the sheet
// reads.
const routedTypedOf = (service) => (service?.reportFlow === true && service.typedFlow === true ? service.typedType || null : null);
// Whether the visit was routed with the station checks on the sheet (GATE_STATION_FAST_COMPLETE).
const routedStationsOf = (service) => !!routedTypedOf(service) && service.stationsFlow === true;

// Whether the live visit is still one this sheet takes as it was routed: a
// lane visit its lane, a typed visit its form, any other one the short form.
// A plain pest visit routed into the report flow also needs the live context
// to say that flow is on (context.reportFlow); an answer without the field is
// not a yes.
function routeStillHolds(context, service) {
  if (service?.boraCareFlow) return context?.boraCare === true;
  if (service?.typedFlow) return context?.typedType === service.typedType;
  if (service?.laneFlow) return context?.lane === service.laneKey;
  if (service?.reportFlow === true && context?.reportFlow !== true) return false;
  return context?.eligible === true;
}

function blockedReasonFor(context, service) {
  const visit = context?.service || {};
  if (visitChangedSinceSchedule(visit, service) || (service?.reportFlow && serviceChangedSinceSchedule(visit, service))) {
    return 'This visit changed since your schedule loaded. Close and reopen it from the schedule.';
  }
  if (!service?.reportFlow && visit.serviceKey !== 'pest_re_service') return 'This visit is no longer a pest re-service. Use the full form.';
  if (CLOSED_VISIT_STATUSES.has(String(visit.status || ''))) return `This visit is already ${visit.status}. Close and reopen it from the schedule.`;
  // A lane visit (GATE_LANE_VOICE_FILL) must still read as the lane the
  // schedule routed it for, a typed visit (GATE_TYPED_VOICE_FILL) as its
  // form; any other visit must still be one the short form takes.
  if (!routeStillHolds(context, service)) return 'This visit needs the full form.';
  return '';
}

// A row keeps its catalog product: its method comes from the catalog (the
// shared pest resolver, then the product's form) unless it is a spray, which
// follows the How row, or the tech picked another way for an added product;
// its rate is resolved at the method actually submitted — the same resolver
// the full form seeds the mix with — so the record's method and rate agree.
// Its measure and starting unit are fixed when it lands on the sheet
// (lib/fast-complete-products.js), so a later How change never re-labels an
// amount already typed. What the tech typed wins.
export function productRow(product, { serviceType, totalAmount = '', common = null, visitMethod = DEFAULT_METHOD, added = false, lane = null }) {
  const row = {
    product,
    productId: product.id,
    name: product.name,
    catalogMethod: catalogMethodOf(product, serviceType, lane),
    // A lane visit's row resolves on its lane's line and offers its ways.
    lane,
    // The unit the catalog states the label rate in; '' when it names none
    // (the rate resolver then falls back to a bare "oz" of its own).
    labelUnit: String(product.default_unit || product.rate_unit || '').trim(),
    methodInput: null,
    rateInput: null,
    active: true,
    added,
  };
  const { dimension, unit } = productUnits(product, { common, method: rowMethod(row, visitMethod) });
  return { ...row, dimension, totalAmount, amountUnit: unit };
}

function catalogMethodOf(product, serviceType, lane = null) {
  const { serviceLine, interiorLane } = laneProductLine(lane);
  const resolved = defaultApplicationMethodForLine(product, serviceLine, { serviceType, interiorLane });
  if (product.application_method || product.method || !SPRAY_METHODS.has(resolved)) return resolved;
  const form = `${product.name || ''} ${product.category || ''} ${product.formulation || ''}`;
  if (!SPRAYED_DRY_FORM.test(form)) {
    if (PLACED_FORM.test(form)) return 'bait_placement';
    if (BROADCAST_FORM.test(form)) return 'granular_broadcast';
  }
  // The product's usual way, when the resolver's is not one of its ways (Celsius is no perimeter spray).
  const fit = methodsForProduct(product, methodLineOf(lane));
  return fit && !fit.includes(resolved) ? fit[0] : resolved;
}

// The work a row's ways are read for: a lane visit's own, else general pest.
function methodLineOf(lane) {
  return lane ? laneLine(lane, 'specialty') : 'pest';
}

// The way the visit's How puts a spray down, or the product's usual way when the How is not one of its ways.
function followedMethod(row, sprayMethod) {
  const fit = methodsForProduct(row.product, methodLineOf(row.lane));
  return !fit || fit.includes(sprayMethod) ? sprayMethod : row.catalogMethod;
}

// A spray with no way picked for it goes down the way the How row says.
const followsVisitMethod = (row) => !row.methodInput && SPRAY_METHODS.has(row.catalogMethod);

function rowMethod(row, sprayMethod) {
  if (row.methodInput) return row.methodInput;
  return SPRAY_METHODS.has(row.catalogMethod) ? followedMethod(row, sprayMethod) : row.catalogMethod;
}

// The row's rate at its submitted method, plus the label ceiling the recap
// editor warns against: per-basis bands carry their upper bound; per-1,000
// rates use the verified catalog max; the house mix's own amount has none. A
// rate unit /complete would refuse, or one in mL, leaves the row without a
// rate. An added product's rate is only what the tech types in Edit amounts:
// its editor shows none, so a label band or the house default would go on
// the record unseen (owner ruling: the application record holds only what
// the tech confirmed). The house mix starts at the rate the full form seeds.
function rowRate(row, sprayMethod) {
  const resolved = resolveRatePrefill(row.product, { applicationMethod: rowMethod(row, sprayMethod), serviceLine: laneProductLine(row.lane).serviceLine, band: row.sprayBand });
  // An added product has a rate only in its label's own unit: never the pest
  // house default (the house mix's amount), nor the resolver's bare "oz"
  // for a catalog row that names no unit at all.
  const labelRate = !(row.added && (resolved.usePestSprayDefault || !row.labelUnit));
  const rateUnit = labelRate && isSendableRateUnit(resolved.rateUnit) ? resolved.rateUnit : '';
  // The house mix's Taurus row is mixed at the house concentration (1.6 fl oz in 4 gal = 0.4 fl oz/gal, 0.03%,
  // owner ruling 2026-11-19): a per-gallon catalog rate (0.8, the 0.06% rate) would record a stronger mix than
  // went out, and the yearly label count reads the recorded concentration. The 0.4 is inferred from the house
  // amount, so it holds only while the amount is still the house amount: an edited amount sends no inferred rate, and
  // the count (and the warning) read the amount.
  const houseTaurus = !row.added && isTaurusProduct(row.product) && isFlOzPerGal(rateUnit);
  const seedRate = houseTaurus
    ? (isHouseTaurusAmount(row.totalAmount, row.amountUnit) ? HOUSE_FL_OZ_PER_GAL : 0)
    : Number(resolved.rate);
  const prefill = !row.added && seedRate > 0 && rateUnit ? String(seedRate) : '';
  const max = prefillRateCeiling(resolved, row.product);
  // A rate typed for one way of spraying doesn't carry to another (its unit
  // is that way's): the report flow's way can change with the note's read.
  const typed = row.rateInput != null && (row.rateMethod == null || row.rateMethod === rowMethod(row, sprayMethod));
  // An entered amount goes with the strength its line shows.
  return { rate: typed ? row.rateInput : prefill, rateUnit: autoSizedRateUnit(row, typed, rateUnit), max, ...shownStrength(row, rowMethod(row, sprayMethod)) };
}

// A product whose stock shows 0 for the unit it was measured in.
const isOutOfStockRow = (row) => stockHolds(row.product, submittedAmount(row.totalAmount, row.amountUnit).amountUnit);

// The first requirement the application record still needs, in screen order
// (reason '' when none), and the product whose stock holds Complete when
// that is what is missing. `stockAdvisory` (the
// context's key): no product at 0 in stock holds, and `stockNotices` names each.
// A visit with no protocol card (owner pick D18) and no product is inspection only: the sheet records applications, so it
// sends the tech to the Full form, which records the stop with no product ("Full form" in the hold opens it).
export const NO_CARD_HOLD = 'This visit has no protocol card: inspection only, no product. Record it on the Full form.';
export function missingRequirement(form, rows, ratingAllowed, dictationPending, openChecks = 0, voiceHolds = {}, stockAdvisory, noCard = false) {
  const active = rows.filter((row) => row.active);
  // The server refuses the whole visit when a tracked stock would go below
  // zero (unless the stock is advisory); a stock already at zero is named here instead.
  const outOfStock = !stockAdvisory && active.find(isOutOfStockRow);
  const missingAmount = active.find((row) => !hasAmount(row));
  // Linear feet are optional (owner 2026-10-22): an empty box holds nothing, but a typed length must be above 0.
  const badLinearFt = String(form.linearFt).trim() !== '' && !(Number(form.linearFt) > 0)
    && active.some((row) => rowMethod(row, form.method) === 'perimeter_spray');
  const [, reason = '', stockRow = null] = [
    // A recorded clip still being taken or transcribed would miss the save.
    [dictationPending, 'Finish dictating before you complete.'],
    [!active.length, noCard ? NO_CARD_HOLD : 'Select at least one product.'],
    [outOfStock, outOfStock && `${outOfStock.name} shows 0 in stock. Update inventory or remove it.`, outOfStock],
    [missingAmount, missingAmount && `Enter the amount for ${missingAmount.name}.`],
    [!form.pests.size, 'Select at least one pest.'],
    [form.pests.has('Other') && !form.otherPest.trim(), 'Name the other pest.'],
    [!form.areas.size, 'Select where you treated.'],
    [badLinearFt, 'Enter the linear feet above 0, or leave the box empty.'],
    [ratingAllowed && !form.activity, 'Select activity seen.'],
    // Voice fill: something it could not settle is still open.
    [openChecks > 0, 'Check what I couldn\'t fill.'],
    // Voice fill: what it set waits on the tech's ✓, and the office note fits.
    [voiceHolds.officeNoteTooLong, 'Shorten the office note.'],
  ].find(([missing]) => missing) || [];
  return { reason, stockRow, stockNotices: stockAdvisory ? active.filter(isOutOfStockRow) : [] };
}

function targetsOf(form) {
  return [...form.pests].map((pest) => (pest === 'Other' ? form.otherPest.trim() : pest));
}

// Gate on: the completion text is asked for in the server's fixed re-service
// mode (services/reservice-fixed-recap.js). The review ask and the pay link
// stay off, as on a re-service they always were (fast-complete scope: "leave it
// off on re-services").
const CUSTOMER_RECAP_FLAGS = {
  sendCompletionSms: true,
  requestReview: false,
  includePayLink: false,
  customerRecapMode: 'reservice_fixed',
};
// Today's body: no customer text, no review ask, no pay link.
const NO_CUSTOMER_RECAP_FLAGS = {
  sendCompletionSms: false,
  requestReview: false,
  includePayLink: false,
};

function completionBody(form, rows, { visitIdentity, ratingAllowed, tipsAvailable, customerText, officeNote = '' }) {
  const targets = targetsOf(form);
  // Where rides each product row too: service_products.application_area
  // comes only from the row (the full form sends the same comma-joined string).
  const applicationArea = [...form.areas].join(', ');
  return {
    visitOutcome: 'completed',
    ...(visitIdentity ? { expectedVisit: visitIdentity } : {}),
    products: rows.filter((row) => row.active).map((row) => {
      const applicationMethod = rowMethod(row, form.method);
      const { rate, rateUnit } = rowRate(row, form.method);
      // fl_oz, gal, g, oz (a dry weight), lb or each; a tsp amount goes as fl oz.
      const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
      return {
        productId: row.productId,
        applicationMethod,
        targets,
        totalAmount,
        amountUnit,
        applicationArea,
        ...gallonsRecord(row, eachGallon(row, applicationMethod)),
        ...(Number(rate) > 0 && rateUnit ? { rate: Number(rate), rateUnit } : {}),
        // Linear feet are optional (owner 2026-10-22): an empty box sends no length, never 0.
        ...(applicationMethod === 'perimeter_spray' ? { areaValue: Number(form.linearFt) > 0 ? Number(form.linearFt) : null, areaUnit: 'linear_ft' } : {}),
      };
    }),
    areasServiced: [...form.areas],
    ...(ratingAllowed ? { clientPestRating: ACTIVITY_LEVELS.find((a) => a.value === form.activity)?.rating ?? null } : {}),
    technicianNotes: form.note.trim(),
    // Voice fill's office note: staff-only (the visit's internal notes),
    // sent only when there is one.
    ...(officeNote.trim() ? { officeNote: officeNote.trim() } : {}),
    techTips: techTipsOf(form, tipsAvailable),
    // The sweep chip (owner 2026-10-08), as the report flow sends it. This
    // form has no note reader, so the chip is the tech's own tap.
    ...pestSweepCompletionFields(form.sweptEaves === true),
    // Gate off (GATE_FAST_COMPLETE_RECAP): no customer text, review ask or pay
    // link. Gate on: the fixed re-service text; the server composes it.
    ...customerText,
  };
}

// The short re-service form's Wrap-up, as one seam: the gate, the spray
// evidence, the section's state and the submit-time check. `customerText()` is the body's customer-text
// flags: without the section they are today's (the fixed text's flags, or all false while
// GATE_FAST_COMPLETE_RECAP is off); with it the tech's choices stand in and the fixed-text mode stays,
// so untouched the one change is requestReview true (owner 2026-10-10). The section shows only where the
// fixed customer text is on: without that text the customer is sent nothing today, and the Wrap-up must
// not turn one on. The fixed text carries no pay link and the form posted no `reviewTiming`.
// `passesCheck()` runs the full form's review checks before a submit; false = do not post (a stored
// attempt replays its body unchanged, so it skips them; the check answers false after unmount).
function useShortFormWrapUp({ ctx, service, submission, request, rows, form, onChecking }) {
  const recapEnabled = recapOn(service);
  const wrapUp = useWrapUp({
    gate: ctx.wrapUp === true && recapEnabled,
    submission,
    service,
    request,
    base: `/admin/dispatch/${service?.id}`,
    applicationsRecorded: rowsShowSpray(rows.filter((row) => row.active), (row) => rowMethod(row, form.method)),
    reentryProducts: sheetReentryProducts(rows.filter((row) => row.active), form.method),
    omitAutoTiming: true,
    noPayLink: true,
    reviewMarker: true,
    spotFlagEnabled: false,
    onChecking,
  });
  const customerText = () => {
    const today = recapEnabled ? CUSTOMER_RECAP_FLAGS : NO_CUSTOMER_RECAP_FLAGS;
    return wrapUp.enabled ? { ...wrapUp.fields(today), customerRecapMode: today.customerRecapMode } : { ...today, ...wrapUp.backdate.field() };
  };
  const passesCheck = async () => !wrapUp.needsCheck() || wrapUp.check();
  return { wrapUp, backdateAlone: wrapUp.enabled ? null : wrapUp.backdate, customerText, passesCheck };
}

// The report flow takes visits the house mix is not for (an initial
// cleanout), so it seeds only where the recap modal and the full form would;
// a re-service sheet starts with it unless the server says the visit has no card.
export function seedsHouseMix(visit, { serviceType, reportFlow, laneKey, typedType, cardDefaults }) {
  // A lane visit (bed bug, fire ant, tick, …) is never the pest house mix,
  // a callback included.
  if (laneKey || typedType) return false;
  // A visit with no protocol card (owner pick D18, the defaults read's no_protocol) is inspection only on either flow: a
  // callback named "Courtesy Visit" with no key. A failed read (null) keeps the mix as before.
  if (cardDefaults?.matchedVisit?.reason === 'no_protocol') return false;
  return !reportFlow || isPestDefaultMixVisit({ ...visit, serviceType: visit.serviceType || serviceType });
}

// The identity the server re-checks under its lock. The report flow's pay
// link and review ask follow whether the visit is a free callback, so that
// flow echoes it too.
// The one-tap report (`oneTap`) runs on a visit of a recurring series or a re-service, so that flow echoes the series
// too (a re-service's callback flag and service already ride in the identity): a visit the office took out of its
// series since the sheet opened is refused and reopened as the sheet it now gets.
function sheetVisitIdentity(visit, reportFlow, oneTap) {
  return reportFlow && typeof visit.isCallback === 'boolean'
    ? { ...recapVisitIdentity(visit), isCallback: visit.isCallback, ...(oneTap ? { isRecurring: visit.isRecurring === true } : {}) }
    : recapVisitIdentity(visit);
}

// Whether the products on the sheet show spray evidence, which keeps the re-entry steppers (a bait-station
// visit with only bait or station rows does not): each row at the method it will be recorded with.
const sheetReentryProducts = (active, method) => reentryProductsOf(active.map((row) => ({ productId: row.productId, method: rowMethod(row, method) })));
const pestWrapRows = (active, draft) => {
  const method = reportSprayMethod(draft?.facts);
  return { applicationsRecorded: rowsShowSpray(active, (row) => rowMethod(row, method)), reentryProducts: sheetReentryProducts(active, method) };
};

// The Wrap-up section is on when the server says so: the report flow
// (a re-service or callback too: owner 2026-10-10) and the short re-service form (see shortFormWrapUpGate).
const wrapUpGateOf = (data) => data?.wrapUp === true;

// The one-tap report (GATE_ONE_TAP_REPORT, owner 2026-10-17): the recurring pest report sheet writes on the rating tap, reads no note for
// products and takes typed feet where no trace is saved. The server says so with `oneTap: true`.
const oneTapGateOf = (data) => data?.oneTap === true;
// Owner 2026-10-20, "dont block": /complete takes a pest visit's stock below zero instead of
// refusing, so no product at 0 in stock holds the sheet. The server says so with `stockAdvisory: true`.
const stockAdvisoryOf = (data) => data?.stockAdvisory === true;
const oneBreathCloseoutOf = (data) => data?.oneBreathCloseout === true;
// It runs on the plain pest report (a visit of a recurring series or a re-service: the server sends `oneTap` for no
// other) that opens with the house mix on the sheet. A visit that starts with no products (an initial cleanout) keeps
// the note's products read, and a lane or typed record keeps the sheet as it was.
const isPreviewGuarded = (ctx) => Boolean(ctx?.undoSend?.enabled === true && ctx?.undoSend?.directAllowed === false);
const oneTapOf = ({ ctx, mode }) => ctx.oneTap === true && ctx.houseMix === true && !mode && !isPreviewGuarded(ctx);
// Typed feet count only as a whole number above 0.
const wholeFeetOf = (text) => (/^\d+$/.test(String(text).trim()) && Number(text) > 0 ? Number(text) : null);

// Rodent trapping visits are mechanical trap work (owner 2026-12-04) and rodent
// inspections are diagnostic-only (owner 2026-12-16): never auto-seed chemical
// products, protocol picker pills, or property-sized spray/bait defaults.
// What Video and Photos read on this sheet (server/services/visit-capture/work.js).
const PICKER_LINE = { termite_bait_station: 'stations', rodent_bait_station: 'rodent', mosquito_event: 'mosquito', palm_injection: 'palm' };
const captureFor = (service, stations = null) => stations || ({ work: routedTypedOf(service) === 'rodent_exclusion' ? 'exclusion' : 'general' });
const isMechanicalTrappingVisit = (typedType) => typedType === 'rodent_trapping';
const isDiagnosticInspectionVisit = (typedType) => typedType === 'rodent_inspection';
const isNoChemicalTypedVisit = (typedType) => isMechanicalTrappingVisit(typedType) || isDiagnosticInspectionVisit(typedType);

// The house mix of a general pest visit, for this home; a re-service's waits for its gallons.
function houseMixRows({ blankStart, products, taurusYearly, serviceType, home, serviceId }) {
  const baseRows = atMixedRate(applyTaurusYearlyLimit(pestDefaultMixSelections(products), taurusYearly)
    .map(({ product, totalAmount }) => inOneUnit(productRow(product, { serviceType, totalAmount }))), serviceId);
  const inside = atMixedRate(insideSprayRows(products, (product) => productRow(product, { serviceType }), blankStart), serviceId);
  if (blankStart) return [...inside, ...blankRows(baseRows, home.dosageHints?.pestBand)];
  return [...applyPropertySizedPestRows(baseRows, home), ...inside];
}

function initialSheetRows({
  houseMix, blankStart, cardDefaults, products, taurusYearly, serviceType, laneKey, typedType,
  propertySizedAutofill, dosageHints, topchoiceYearly, serviceId,
}) {
  if (isNoChemicalTypedVisit(typedType)) return [];
  const home = { shownFeet: shownFeetByStop.get(serviceId), propertySizedAutofill, dosageHints, topchoiceYearly };
  if (houseMix && !isReservicePestCard(cardDefaults)) return houseMixRows({ blankStart, products, taurusYearly, serviceType, home, serviceId });
  const seeds = shouldApplyProtocolCompletionDefaults(cardDefaults);
  // A follow-up's card plans no product, but the sheet still offers what it may use.
  if (!seeds && !listsProducts(cardDefaults)) return [];
  const rowLane = typedType ? typedProductLane(typedType) : laneKey;
  const seededRows = normalizeBoraCareRows(protocolCompletionDefaultSelections(cardDefaults, products, (product, opts) => {
    const rated = cardRateRow(cardDefaults, product, opts?.applicationMethodOverride);
    const baseRow = productRow(rated.product, {
      serviceType,
      totalAmount: '',
      visitMethod: rated.applicationMethodOverride || DEFAULT_METHOD,
      added: false,
      lane: rowLane,
    });
    return {
      ...baseRow,
      ...(rated.applicationMethodOverride && { methodInput: rated.applicationMethodOverride }),
      ...(rated.startRate != null && { rateInput: String(rated.startRate), mixRate: String(rated.startRate), rateMethod: null }),
    };
  }));
  if (onPestLines(cardDefaults)) {
    return protocolRows({
      rows: seededRows, card: cardDefaults, products, blankStart, home, visitId: serviceId,
      makeRow: (product) => productRow(product, { serviceType, totalAmount: '', visitMethod: DEFAULT_METHOD, added: false, lane: rowLane }),
    });
  }
  if (blankStart) return blankRows(atMixedRate(seededRows, serviceId));
  return atMixedRate(propertySizedAutofill
    ? applyPropertySizedSpecialtyRows(seededRows, {
      programKey: cardDefaults?.programKey || null,
      visitReason: cardDefaults?.matchedVisit?.reason || null,
      dosageHints,
      topchoiceYearly,
    })
    : seededRows, serviceId);
}

function protocolContextFields({ houseMix, initialRows, cardDefaults, data, typedType = null, propertySizedAutofill = false }) {
  if (isNoChemicalTypedVisit(typedType)) {
    return {
      protocolSeeded: false,
      programKey: null,
      visitReason: null,
      pickerProducts: [],
      dosageHints: null,
      propertySizedAutofill: false,
    };
  }
  return {
    protocolSeeded: (!houseMix || isReservicePestCard(cardDefaults)) && initialRows.length > 0,
    programKey: cardDefaults?.programKey || null,
    visitReason: cardDefaults?.matchedVisit?.reason || null,
    pickerProducts: Array.isArray(cardDefaults?.pickerProducts) ? cardDefaults.pickerProducts : [],
    dosageHints: data?.dosageHints || null,
    propertySizedAutofill,
  };
}

// On a one-pest visit, only the ones whose label names that pest.
function commonProductsFrom(data, card) {
  const rated = card?.ratedProductIds;
  return Array.isArray(data?.commonProducts)
    ? data.commonProducts.filter((common) => common && common.productId != null && (!rated || rated.includes(common.productId)))
    : [];
}

function ratingFromContract(ratingContract, typedType) {
  const allowed = ratingContract?.allowed === true && !typedType;
  return {
    allowed,
    scaleLabels: ratingContract?.scaleLabels || null,
    // The report flow opens a first visit's tracker at 5 (owner ruling 2026-09-24).
    firstVisit: allowed && ratingContract?.firstVisit === true,
  };
}

export function buildFastCompleteContext(data, ratingContract, cardDefaults, {
  serviceType, reportFlow, laneKey, typedType, boraCareFlow, routedCustomerId, routedScheduledDate, routedPropertyId, routedAddress, routedServiceType, routedServiceKey,
}) {
  const visit = data?.service || {};
  const products = withLabelUseRates(Array.isArray(data?.products) ? data.products : [], cardDefaults);
  const houseMix = seedsHouseMix(visit, { serviceType, reportFlow, laneKey, typedType, cardDefaults });
  // A re-service is spot work: its products wait for the gallons, whatever the home's size (owner 2026-12-26).
  const blankStart = houseMix && isReserviceVisit(visit);
  const taurusYearly = taurusYearlyOf(data?.taurusYearly);
  const autofill = autofillContextFrom(data);
  const initialRows = initialSheetRows({ houseMix, blankStart, cardDefaults, products, taurusYearly, serviceType, laneKey, typedType, serviceId: visit.id, ...autofill });
  return {
    loading: false,
    loadError: '',
    blockedReason: blockedReasonFor(data, {
      routedCustomerId, routedScheduledDate, routedPropertyId, routedAddress, reportFlow, routedServiceType, routedServiceKey,
      laneFlow: !!laneKey, laneKey, typedFlow: !!typedType, typedType, boraCareFlow,
    }),
    visit,
    contact: data?.contact || null,
    onSiteAt: data?.onSiteAt || null,
    products,
    commonProducts: commonProductsFrom(data, cardDefaults),
    rows: initialRows,
    ...protocolContextFields({
      houseMix, initialRows, cardDefaults, data, typedType, propertySizedAutofill: autofill.propertySizedAutofill,
    }),
    taurusYearly,
    topchoiceYearly: autofill.topchoiceYearly,
    houseMix,
    blankStart,
    cardDefaults,
    noCard: cardDefaults?.matchedVisit?.reason === 'no_protocol',
    visitIdentity: sheetVisitIdentity(visit, reportFlow, oneTapGateOf(data)),
    traceOnReport: data?.traceOnReport !== false,
    followupBooking: data?.followupBooking === true,
    wrapUp: wrapUpGateOf(data),
    oneTap: oneTapGateOf(data),
    fastCompletePhase1: fastCompletePhase1FromContext(data),
    stockAdvisory: stockAdvisoryOf(data),
    oneBreathCloseout: oneBreathCloseoutOf(data),
    lastTechHandoff: handoffFromContext(data),
    hotspotMemory: hotspotMemoryFromContext(data),
    customerRequest: customerRequestFromContext(data),
    recentCustomerComms: recentCustomerCommsFromContext(data),
    customerMessages: customerMessagesFromContext(data),
    fieldFindingContext: fieldFindingContextFromContext(data),
    undoSend: undoSendFromContext(data),
    ...treatmentAddonsContextFrom(data),
    rating: ratingFromContract(ratingContract, typedType),
  };
}

// The context + rating contract for this visit. The routed schedule row can
// be stale: the context is re-checked to still be an open pest re-service
// before anything can be completed here.
function useFastCompleteContext({
  base, request, serviceType, routedCustomerId, routedScheduledDate, routedPropertyId, routedAddress, routedServiceType, routedServiceKey, reportFlow,
  laneKey = null,
  typedType = null,
  boraCareFlow = false,
}) {
  const [ctx, setCtx] = useState({
    loading: true, loadError: '', blockedReason: '', rows: [], products: [], materials: [], commonProducts: [], visitIdentity: null, visit: null, oneTap: false, fastCompletePhase1: false, oneBreathCloseout: false, taurusYearly: null,
    rating: { allowed: false, scaleLabels: null },
  });
  useEffect(() => {
    if (!base) return undefined;
    let active = true;
    (async () => {
      try {
        const [data, ratingContract, cardDefaults] = await Promise.all([
          // The picker's most-used list is asked for here only; the recap
          // modal and the stock re-read below never run that aggregate.
          request(`${base}/pest-recap/context?include=common_products`),
          // A failed read keeps the rating off: never send a rating the
          // server may drop, or show a scale it may not use.
          request(`${base}/tech-rating-allowed`).catch(() => null),
          // The visit card's own label rates (Tekko Pro at 2 fl oz per gallon on a cockroach job): a failed read keeps the catalog's.
          request(`${base}/default-products`).catch(() => null),
        ]);
        if (!active) return;
        setCtx({ materials: data?.materials, ...buildFastCompleteContext(data, ratingContract, cardDefaults, {
          serviceType, reportFlow, laneKey, typedType, boraCareFlow, routedCustomerId, routedScheduledDate, routedPropertyId, routedAddress, routedServiceType, routedServiceKey,
        }) });
      } catch (err) {
        if (active) setCtx((prev) => ({ ...prev, loading: false, loadError: err?.message || 'Failed to load products' }));
      }
    })();
    return () => { active = false; };
  }, [base, request, serviceType, routedCustomerId, routedScheduledDate, routedPropertyId, routedAddress, routedServiceType, routedServiceKey, reportFlow, laneKey, typedType, boraCareFlow]);
  // The stock on hand the server has now, for a product restocked while the
  // sheet is open; nothing else is re-read. Resolves to the fresh catalog
  // rows by id.
  const refreshStock = useCallback(async () => {
    const data = await request(`${base}/pest-recap/context`);
    const fresh = new Map((Array.isArray(data?.products) ? data.products : []).map((product) => [String(product.id), product]));
    setCtx((prev) => ({ ...prev, products: prev.products.map((product) => withFreshStock(product, fresh)) }));
    return fresh;
  }, [base, request]);
  return { ...ctx, refreshStock };
}

const INERT = { 'aria-hidden': true, inert: '' };
// A re-service: the pest re-service itself, or a free callback booked under
// a regular service key. Neither gets a pay link or a review ask.

// Whether the header shows Full form: always on the older short form (a
// re-service outside the report flow); in the report flow only while the form
// says the visit needs it or the sheet could not open the visit. A rodent trapping
// visit on this sheet (`typedType === 'rodent_trapping'`, owner 2026-12-04; one booked with
// sealing or cleanup) always offers it: its trap map and how the visit ended are there.
// A plain trapping visit has both on its own form, a bait station visit on this sheet
// (owner 2026-12-24).
function fullFormOfferedFor({ reportFlow, fullFormNeeded, ctx, typedType = null }) {
  if (!reportFlow || fullFormNeeded || typedType === 'rodent_trapping') return true;
  return offersFullForm(ctx);
}

const photoTypeFor = (service) => (isDiagnosticInspectionVisit(routedTypedOf(service)) ? 'issue' : 'after');

// The context a sheet opens on, for the visit the schedule routed it with (nothing is read for no visit).
const LawnStopPage = lazyPanel(() => import('./FastCompleteLawnSheet').then((m) => ({ default: m.LawnStopPage })));

function useSheetContext(service, request) {
  return useFastCompleteContext({
    base: service?.id ? `/admin/dispatch/${service.id}` : null,
    request,
    serviceType: service?.serviceType,
    routedCustomerId: service?.routedCustomerId,
    routedScheduledDate: service?.routedScheduledDate,
    routedPropertyId: service?.routedPropertyId,
    routedAddress: service?.routedAddress,
    routedServiceType: service?.routedServiceType,
    routedServiceKey: service?.routedServiceKey,
    reportFlow: service?.reportFlow === true,
    laneKey: routedLaneOf(service),
    typedType: routedTypedOf(service),
    boraCareFlow: isBoraCareSheetService(service),
  });
}

export default function FastCompleteSheet({ service, request, operatorId, onClose, onCompleted, onFullForm, onViewDetails, suspended, voiceFillEnabled }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const sheetSuspended = suspended || paymentOpen;
  const dialogRef = useModalFocus(!sheetSuspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  const reportFlow = service?.reportFlow === true;
  // With the same stop's bait station visits (service.alsoFinish), one sheet finishes them all (FastCompleteBothVisits.jsx).
  const both = useBothVisits({ service, request, operatorId, useContext: useSheetContext });
  const { ctx } = both;
  // Only the report flow renders the confirmable prompts (the edited-report
  // heads-up, a promise changed since the report was written).
  const submission = useBothSubmissions(both, useFastCompleteSubmit({
    base, request: both.send, serviceId: service?.id, operatorId, confirmable: reportFlow, invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine: fastCompleteServiceLineFor(service), stageLoading: stageWaitingForContext(ctx, service),
  }));
  const { submitting, done } = submission;
  const photoManager = usePhotoManager(service);
  // Another dialog a sheet opens over itself (the report flow's spray
  // tracer), the way the photo manager opens: the sheet goes inert under it.
  const [sheetOverlay, setSheetOverlay] = useState(null);
  // A recorded dictation clip is still being taken or transcribed (the
  // upload path). The full form is another page and carries nothing over,
  // so Full form and "+ Other product" wait for the clip, like Complete and
  // photos. Close still works: it discards the sheet, typed note included.
  const [dictationPending, setDictationPending] = useState(false);
  // A photo change in hand in the note's box (a description open, whose own
  // mic may be recording, a change saving, a removal to answer): Full form
  // waits for it the same way (codex local r3 on #5624).
  const [photoBusy, setPhotoBusy] = useState(false);
  // Voice fill recording, transcribing or filling (the form's own hold, lifted
  // so Full form and Close wait on it too).
  const [voiceBusy, setVoiceBusy] = useState(false);
  // The Wrap-up's submit-time check of the review send time is reading: the sheet is locked like a submit.
  const [wrapChecking, setWrapChecking] = useState(false);
  // The inline tracer is open (owner 2026-10-22: it sits in the page, with no cover over the sheet): Full form,
  // Details and Close wait for it, so its points and a save in flight are never dropped.
  const [tracing, setTracing] = useState(false);
  // The form's own word that this visit needs the full form (see the header).
  const [fullFormNeeded, setFullFormNeeded] = useState(false);
  const fullFormOffered = fullFormOfferedFor({ reportFlow, fullFormNeeded, ctx, typedType: routedTypedOf(service) });

  // Dismissing a saved sheet refreshes the schedule like "Next stop" does,
  // so a missed socket update can't leave the visit showing as open.
  // Any dismissal the schedule may be stale for asks the parent to refresh:
  // a sheet blocked on a stale or changed visit, or an attempt whose outcome
  // is unknown or refused (it may have saved), so reopening routes from the
  // live schedule rather than the same old row.
  const performClose = useCallback(() => {
    // The completion response rides along: admin Dispatch reads its invoice
    // fields to stage the payment handoff.
    if (done) onCompleted?.(done.response || null);
    else onClose?.(ctx.blockedReason || submission.failure ? { refresh: true } : undefined);
  }, [done, ctx.blockedReason, submission.failure, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: [submitting, voiceBusy, wrapChecking, tracing].some(Boolean),
    skipWhen: [done, ctx.blockedReason, submission.failure, submission.restored, submission.staged],
    onClose: performClose,
  });
  closeRef.current = close;
  // Nothing is editable while a save is in flight, unresolved, or refused
  // for good; the recap modal (Full form) can't resume a /complete attempt,
  // so it is offered only before one may have reached the server.
  // A confirmable prompt (report flow) holds the sheet until it is answered.
  const locked = isSheetLocked(submission, service, wrapChecking);

  return (
    <FastCompleteFrame
      suspended={sheetSuspended}
      details={{ open: detailsHandler(ctx, onViewDetails, done), disabled: [locked, dictationPending, photoBusy, voiceBusy, tracing].some(Boolean) }}
      isMobile={isMobile}
      dialogRef={dialogRef}
      titleId={titleId}
      onDismiss={close}
      hiddenProps={sheetOverlay ? INERT : photoManager.hiddenProps}
      {...frameProps}
      draft={{ service, operatorId, submission }}
      overlay={(photoManager.isOpen && (
        <TechServicePhotosModal serviceId={service?.id} customerName={customerNameOf(ctx.visit, service)} defaultPhotoType={photoTypeFor(service)} onClose={photoManager.close} />
      )) || sheetOverlay}
    >
      <SheetHeader bodyContact titleId={titleId} service={service} visit={ctx.visit} contact={ctx.contact} done={!!done} locked={locked} dictationPending={dictationPending || photoBusy || voiceBusy || tracing} submitting={[submitting, voiceBusy, wrapChecking, tracing].some(Boolean)} onFullForm={onFullForm} onClose={close} fullFormOffered={fullFormOffered} />
      <SheetBody service={service} request={request} ctx={ctx} submission={submission} locked={locked} photos={photoManager} onOverlay={setSheetOverlay} dictationPending={dictationPending} onDictationPending={setDictationPending} onPhotoBusy={setPhotoBusy} onCompleted={onCompleted} onFullForm={onFullForm} onFullFormNeeded={setFullFormNeeded} isMobile={isMobile} voiceFillEnabled={voiceFillEnabled === true} onVoiceBusy={setVoiceBusy} onWrapChecking={setWrapChecking} onTracing={setTracing} onPaymentOpen={setPaymentOpen} />
    </FastCompleteFrame>
  );
}

function SheetBody({ service, request, ctx, submission, locked, photos, onOverlay, dictationPending, onDictationPending, onPhotoBusy, onCompleted, onFullForm, onFullFormNeeded, isMobile, voiceFillEnabled, onVoiceBusy, onWrapChecking, onTracing, onPaymentOpen }) {
  const reportFlow = service?.reportFlow === true;
  // The report flow keeps its form mounted through the saved view: what the
  // tech marked shows there.
  if (submission.done && (!reportFlow || submission.restored)) {
    return (
      <SavedView stay={baitVisitsWait(submission.baits)} followupBooking={reportFlow && ctx.followupBooking} service={service} notice={submission.done.notice} response={submission.done.response} onCompleted={() => onCompleted?.(submission.done.response || null)}>
        {reportFlow ? <>
          <SentSummary result={submission.done.response} base={`/admin/dispatch/${service.id}`} request={request} followupBooking={ctx.followupBooking} />
          <CollectPayment result={submission.done.response} service={service} onPaymentOpen={onPaymentOpen} /><BaitVisitResults baits={submission.baits} onPaymentOpen={onPaymentOpen} />
        </> : <CustomerTextResult outcome={submission.done.customerText} />}
      </SavedView>
    );
  }
  if (submission.recovering) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Checking for an unfinished completion…</ActionFeedback>;
  if (shouldShowRecoveredCompletion(submission, service)) return <RecoveredCompletion submission={submission} />;
  const refusal = refusalWithoutContext(submission, ctx);
  if (refusal) return refusal;
  if (ctx.loading) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Loading…</ActionFeedback>;
  const stop = ctx.loadError || ctx.blockedReason;
  if (stop) return <ActionFeedback error={!!ctx.loadError} className="tech-visit-feedback tech-visit-loading">{stop}</ActionFeedback>;
  if (reportFlow) {
    return (
      <StagedSheetBody submission={submission} driveway={service.driveway} ctx={ctx}>
        <DrivewayProgressStrip driveway={service?.driveway} />
        <PreviewGuardNotice ctx={ctx} />
        <ReportFlowSheet service={service} request={request} ctx={ctx} submission={submission} locked={locked} photos={photos} onOverlay={onOverlay} dictationPending={dictationPending} onDictationPending={onDictationPending} onPhotoBusy={onPhotoBusy} onCompleted={onCompleted} onFullForm={onFullForm} onFullFormNeeded={onFullFormNeeded} isMobile={isMobile} voiceFillEnabled={voiceFillEnabled} onWrapChecking={onWrapChecking} onTracing={onTracing} onPaymentOpen={onPaymentOpen} />
      </StagedSheetBody>
    );
  }
  return (
    <StagedSheetBody submission={submission} driveway={service?.driveway} ctx={ctx}>
      <DrivewayProgressStrip driveway={service?.driveway} />
      <PreviewGuardNotice ctx={ctx} />
      <FastCompleteForm service={service} request={request} ctx={ctx} submission={submission} locked={locked} photos={photos} dictationPending={dictationPending} onDictationPending={onDictationPending} onFullForm={onFullForm} isMobile={isMobile} voiceFillEnabled={voiceFillEnabled} onVoiceBusy={onVoiceBusy} onWrapChecking={onWrapChecking} />
    </StagedSheetBody>
  );
}

// A row with a change made to it. A new way of putting it down also sizes it for the home, or takes that amount back.
function patchedRow(row, patch, ctx, visitMethod = DEFAULT_METHOD) {
  if (!('methodInput' in patch)) return mergeRowPatch(row, patch);
  const method = rowMethod({ ...row, ...patch }, visitMethod);
  // The amount for the feet is taken back first, while the row still says it was worked out and not entered.
  const before = row.takesFeet ? sizedForMethod(row, ctx, method) : row;
  return sizedForMethod(mergeRowPatch(before, patch), ctx, method);
}

const withPatches = (rows, patches) => rows.map((row) => (patches[row.productId] ? { ...row, ...patches[row.productId] } : row));

// The bait a station visit puts down: its row, put on the sheet by a station or by the amount typed on its own line.
function useBaitRows({ ctx, serviceType, lane, setRows, removedIdsRef }) {
  const baitRowOf = useCallback((stationBait, forStations = true) => {
    const product = ctx.products.find((row) => String(row.id) === String(stationBait?.productId));
    return product ? { ...productRow(product, { serviceType, totalAmount: '', visitMethod: 'bait_placement', added: true, lane }), methodInput: 'bait_placement', forStations } : null;
  }, [ctx.products, serviceType, lane]);
  const autoAddBaitRow = useCallback((stationBait, forStations) => {
    const bait = removedIdsRef.current.has(String(stationBait?.productId)) ? null : baitRowOf(stationBait, forStations);
    if (!bait) return false;
    let inserted = false;
    setRows((prev) => {
      if (prev.some((row) => String(row.productId) === String(bait.productId))) return prev;
      inserted = true;
      return [...prev, bait];
    });
    return inserted;
  }, [baitRowOf, setRows, removedIdsRef]);
  // Bait typed on the visit's own line: an amount puts it on the record, an emptied one takes it off.
  const setBait = useCallback((bait, patch) => {
    setRows((prev) => {
      const others = prev.filter((row) => String(row.productId) !== String(bait.productId));
      if (patch.totalAmount === '') return others;
      const here = prev.find((row) => !others.includes(row)) || bait;
      return [...others, patchedRow({ ...here, active: true }, { ...patch, amountFilled: '', amountByHand: true }, ctx, 'bait_placement')];
    });
  }, [ctx, setRows]);
  return { baitRowOf, autoAddBaitRow, setBait };
}

// The products on the sheet: the house mix it opened with, plus what the tech
// added from the picker. One product, one row (/complete keeps only the
// first row per product); an added product's editor is open while the tech
// sets how much and how.
export function useProductRows(ctx, serviceType, lane = null, { restoredFromUndo = null, areaAddOnOwn = null } = {}) {
  const startRow = (product) => ({ ...productRow(product, { serviceType, added: true, lane }), ...mixFor(product, ctx) });
  const [rows, setRows] = useDraftRows('rows', () => hydrateProductRowsFromUndo(
    [...ctx.rows, ...seedAddOnRows(areaAddOnOwn, ctx.products, (product) => productRow(product, { serviceType, lane }))],
    restoredFromUndo,
    ctx.products,
    startRow,
  ), { products: ctx.products, build: startRow });
  const [editingId, setEditingId] = useState(null);
  const removedIdsRef = useDraftRef('removedRows', () => new Set());
  const commonById = useMemo(() => new Map(ctx.commonProducts.map((common) => [String(common.productId), common])), [ctx.commonProducts]);
  // `visitMethod` is the How row's pick, which a row follows until it has its own.
  // An amount set by hand is the tech's, even the same one a note had filled.
  const updateRow = useCallback((productId, patch, visitMethod) => {
    const own = ['totalAmount', 'amountUnit', 'sprayedGallons', 'rateInput'].some((key) => key in patch) ? { ...patch, amountFilled: '', amountByHand: true } : patch;
    setRows((prev) => prev.map((row) => (row.productId === productId ? patchedRow(row, own, ctx, visitMethod) : row)));
  }, [ctx]);
  // A product the technician adds: its row, this visit's strength and sprayers for it, and its amount when it is an outside spray.
  const addedRow = useCallback((product, visitMethod, { method = null, ...set } = {}) => {
    const row = productRow(product, { serviceType, common: commonById.get(String(product.id)), visitMethod: method || visitMethod, added: true, lane });
    const own = { ...row, ...(method && { methodInput: method }), ...set, ...mixFor(product, ctx), sprayers: sprayersFor(product, ctx) };
    return withOutsideSpray(ctx.houseMix || onPestLines(ctx) ? inOneUnit(own) : own, ctx, rowMethod(own, visitMethod));
  }, [ctx, serviceType, commonById, lane]);
  const addProduct = useCallback((product, visitMethod) => {
    setRows((prev) => {
      const here = prev.find((row) => row.productId === product.id);
      if (!here) return [...prev, addedRow(product, visitMethod)];
      return here.active ? prev : withPatches(prev, tapPatches(prev, here)); // on the sheet and off: on again, as a tap would
    });
    setEditingId(product.id);
  }, [addedRow]);
  const addProtocolPickerProduct = useCallback((pickerItem, visitMethod) => {
    const product = ctx.products.find((row) => String(row.id) === String(pickerItem?.id));
    if (!product) return;
    const rate = pickerItem?.cardStartRate != null ? String(pickerItem.cardStartRate) : null;
    const set = { method: pickerItem.completionApplicationMethod, ...(rate != null && { rateInput: rate, rateMethod: null }) };
    setRows((prev) => (prev.some((row) => String(row.productId) === String(product.id)) ? prev : [...prev, ...atMixedRate([addedRow(product, visitMethod, set)], ctx.visit?.id)]));
    setEditingId(product.id);
  }, [ctx, addedRow]);
  const { baitRowOf, autoAddBaitRow, setBait } = useBaitRows({ ctx, serviceType, lane, setRows, removedIdsRef });
  const scaleRows = useCallback((patches) => {
    setRows((prev) => withPatches(prev, patches));
  }, []);
  const removeRow = useCallback((productId) => {
    removedIdsRef.current.add(String(productId));
    setRows((prev) => prev.filter((row) => row.productId !== productId));
    setEditingId(null);
  }, []);
  useVisitPicks(ctx.finished ? null : ctx.visit?.id, pickLineFor(serviceType), ctx.products, rows, addProduct, removeRow);
  // A rate typed for one spray method doesn't carry to another; keep auto-sized tank concentration (0.4 fl oz/gal Taurus).
  const followVisitMethod = useCallback((visitMethod) => {
    setRows((prev) => prev.map((row) => {
      if (!followsVisitMethod(row)) return row;
      const kept = row.rateAutoSized || row.amountTyped ? row : { ...row, rateInput: null, rateUnitOverride: null };
      return sizedForMethod(kept, ctx, rowMethod(kept, visitMethod));
    }));
  }, [ctx]);
  // A voice fill: rows it adds (without opening their editors) and the patches
  // it makes to rows already there; a product already on the sheet is not added twice.
  const applyFill = useCallback((added, patches, dropped = []) => {
    setRows((prev) => {
      const known = new Set(prev.map((row) => row.productId));
      const kept = prev.filter((row) => !dropped.includes(String(row.productId))).map((row) => (patches[row.productId] ? patchedRow(row, patches[row.productId], ctx) : row));
      const filled = [...kept, ...added.filter((row) => !known.has(row.productId)).map((row) => ({ ...row, ...mixFor(row.product, ctx) }))];
      // These lines show each spray's strength, so an amount the note gave goes on the record with it.
      return slidesProducts(ctx) ? afterSaid(prev, filled.map((row) => ({ ...row, saidOnLine: true }))) : filled;
    });
  }, [ctx]);
  // A fresh stock read changes each row's stock on hand, nothing the tech set.
  const applyStock = useCallback((fresh) => {
    setRows((prev) => prev.map((row) => ({ ...row, product: withFreshStock(row.product, fresh) })));
  }, []);
  return {
    rows, catalog: ctx.products, editingId, setEditingId, updateRow, addProduct, addProtocolPickerProduct,
    autoAddBaitRow, baitRowOf, setBait, scaleRows, removeRow, followVisitMethod, applyFill, applyStock,
  };
}

// The pest sheet's own row rules, handed to the voice-fill plan
// (lib/fast-complete-voice-plan.js) so it reads rows and choices the way the
// sheet does. `makeRow` is added per sheet (it needs the visit's service type).
const VOICE_SHEET_OPS = {
  rowMethod,
  followsVisitMethod,
  sprayMethods: SPRAY_METHODS,
  defaultMethod: DEFAULT_METHOD,
  pests: [...PEST_CHIPS, ...PEST_CHIPS_MORE],
  areas: AREA_CHIPS,
  activityValues: ACTIVITY_LEVELS.map((level) => level.value),
};

function FastCompleteForm({ service, request, ctx, submission, locked, photos, dictationPending, onDictationPending, onFullForm, isMobile, voiceFillEnabled, onVoiceBusy, onWrapChecking }) {
  const productWarnings = useProductWarnings();
  const products = useProductRows(ctx, service?.serviceType);
  const { rows, addProduct, followVisitMethod } = products;
  // GATE_RESERVICE_ASKS (the schedule row's reserviceAsksEnabled): "They told us" at the top of the sheet. Off, it reads and sends nothing.
  const asks = useReserviceAsks({ service, request, rows });
  const [editAmounts, setEditAmounts] = useState(() => Boolean(ctx.protocolSeeded));
  const [form, setForm] = useDraftState('form', () => ({
    pests: new Set(), otherPest: '', areas: new Set(), method: DEFAULT_METHOD, methodPicked: false, linearFt: '', activity: '', note: '',
    tipId: '', customTip: '', sweptEaves: false, byHand: {},
  }));
  // Set by the tech: voice fill leaves it alone until the tech empties it.
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value, byHand: { ...prev.byHand, [key]: value !== '' } })), []);
  // Each dictated chunk joins what is already in the box.
  const appendNote = useCallback((text) => {
    setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text }));
  }, []);
  const tips = useTipLibrary({ base: `/admin/dispatch/${service?.id}`, request });
  useSuggestedTip({ library: tips, gelBait: hasRoachGel(rows), setForm });
  const tipsAvailable = !!tips;
  const dictating = useDictationSources(onDictationPending);
  const serviceId = service?.id;
  const setCustomTip = useCallback((value) => setForm((prev) => ({ ...prev, customTip: value, tipId: value.trim() ? '' : prev.tipId })), []);

  const chooseMethod = useCallback((next) => {
    setField('method', next);
    followVisitMethod(next);
  }, [setField, followVisitMethod]);
  // The tech's own How tap: voice fill never replaces it, even the default way.
  const pickMethod = useCallback((next) => {
    chooseMethod(next);
    setField('methodPicked', true);
  }, [chooseMethod, setField]);
  // Voice fill (GATE_FAST_COMPLETE_VOICE_FILL, delivered as the `voiceFillEnabled`
  // prop): off, nothing below renders and the sheet is as it always was.
  const voiceOps = useMemo(() => ({
    ...VOICE_SHEET_OPS,
    makeRow: (product, extras) => ({ ...productRow(product, { serviceType: service?.serviceType, added: true, ...extras }), ...mixFor(product, ctx) }),
  }), [service?.serviceType, ctx]);
  const voice = useVoiceFillSheet({
    enabled: voiceFillEnabled,
    request,
    serviceId: service?.id,
    sheet: { ops: voiceOps, ctx, products, form, setForm, chooseMethod, appendNote },
  });
  // Words being recorded, transcribed or filled in would miss the save. The
  // voice mic keeps its own flag: the note's mic finishing first must not clear it.
  const [voiceMicPending, setVoiceMicPending] = useState(false);
  const busy = dictationPending || voiceMicPending || voice.filling;
  const voiceBusy = voiceMicPending || voice.filling;
  useEffect(() => {
    onVoiceBusy?.(voiceBusy);
  }, [voiceBusy, onVoiceBusy]);
  useEffect(() => () => onVoiceBusy?.(false), [onVoiceBusy]);
  // While the voice mic is live every other control waits: the browser's speech
  // session drops the words still in flight on any other tap or keystroke.
  const formLocked = locked || voiceMicPending;
  // The house mix is always on the sheet, so "Used most" lists the rest.
  const pickerCommonProducts = useMemo(() => {
    const mixIds = new Set(ctx.rows.map((row) => String(row.productId)));
    return ctx.commonProducts.filter((common) => !mixIds.has(String(common.productId)));
  }, [ctx.rows, ctx.commonProducts]);
  const picker = useProductPicker({
    products: ctx.products,
    commonProducts: pickerCommonProducts,
    rows,
    locked: locked || busy,
    isMobile,
    onFullForm,
    onPick: (product) => addProduct(product, form.method),
  });

  const { reason: sheetReason, stockRow } = missingRequirement(form, rows, ctx.rating.allowed, busy, voice.checks.length, { officeNoteTooLong: voice.officeNoteTooLong }, ctx.stockAdvisory, ctx.noCard === true);
  const previewGuard = usePreviewGuardCheck(ctx, formLocked);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  const missingReason = addonCheck.holdReason(previewGuard.missingReason(withAsksHold(sheetReason, asks)));
  // "Update inventory or remove it": once the stock is updated, the tech
  // re-reads it here rather than close the sheet and lose the visit.
  const [checkingStock, setCheckingStock] = useState(false);
  const checkStock = async () => {
    setCheckingStock(true);
    try {
      products.applyStock(await ctx.refreshStock());
    } catch {
      // The hold stays; the tech can check again.
    }
    setCheckingStock(false);
  };
  const { wrapUp, backdateAlone, customerText, passesCheck } = useShortFormWrapUp({ ctx, service, submission, request, rows, form, onChecking: onWrapChecking });
  const submit = async () => {
    if (missingReason && !submission.hasPendingBody()) return;
    if (!(await passesCheck())) return;
    const names = rows.filter((row) => row.active).map((row) => row.name).join(', ');
    submission.submit(
      // The tech's answer to each thing the customer told us rides last; absent unless the block loaded items.
      () => ({
        ...completionBody(addonCheck.withNote(form), rows, {
          visitIdentity: ctx.visitIdentity, ratingAllowed: ctx.rating.allowed, tipsAvailable, customerText: customerText(),
          officeNote: voice.enabled ? voice.officeNote : '',
        }),
        ...asks.field(),
        ...addonCheck.notDoneField(),
      }),
      `${names} · ${targetsOf(form).join(', ')}`,
    );
  };

  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps}>
        <WrapUpClock wrapUp={wrapUp} since={onSiteSinceOf(service.onSiteAt, ctx.visit, ctx.onSiteAt)} />
        {/* One mic at a time: the note's mic recording (the upload path is not stopped
            by another tap) holds this one. */}
        <VoiceFillMicBar voice={voice} locked={locked || dictationPending} onPendingChange={setVoiceMicPending} />
        {/* Disabled as one block while the voice mic is live, so no control inside
            (now or added later) can end the speech session early. */}
        <fieldset className="tech-visit-form" disabled={formLocked}>
          <VisitContextStrips enabled={ctx.fastCompletePhase1} ctx={ctx} suppressCustomerRequest={asks.shows} />
          <FastCompleteReserviceAsks asks={asks} locked={formLocked} />
          <TreatmentAddonsSection check={addonCheck} locked={formLocked} />
          <VoiceFillReview voice={voice} locked={formLocked} />
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={appendNote} onDictationPending={dictating.note} serviceId={serviceId} locked={formLocked} micInside />
          <OfficeNote voice={voice} locked={formLocked} />
          {/* A clip being recorded keeps recording behind the photo manager, so photos wait until it is finished. */}
          <VisitCapture {...captureFor(service)} service={service} request={request} onNote={appendNote} locked={formLocked} /><PhotosSection serviceId={service?.id} request={request} photos={photos} locked={formLocked || busy} />
          <ProductsSection
            products={products} request={request}
            // With voice fill on, a way the tech picks for a product is stored as
            // picked (never "follows How"), so a dictated How cannot move it. 'how':
            // an unpicked spray still follows the How row here (not the note).
            stickyPicks={voiceFillEnabled === true ? 'how' : false}
            method={form.method} editAmounts={editAmounts}
            locked={formLocked}
            onToggleEdit={() => setEditAmounts((on) => !on)}
            other={picker.button}
            popover={picker.popover} search={picker.inlineSearch}
            taurusNote={productNoteFor(ctx, rows.filter((row) => row.active), form.method, productWarnings)}
            quickAmounts={ctx.fastCompletePhase1 === true}
            dosageCtx={dosageCtxFor(ctx)}
          />
          <PestsSection form={form} setField={setField} locked={formLocked} />
          <ChoiceSection title="Where" columns={3}>
            {AREA_CHIPS.map((label) => (
              <Chip disabled={formLocked} key={label} label={label} pressed={form.areas.has(label)} onClick={() => setField('areas', toggleInSet(form.areas, label))} />
            ))}
          </ChoiceSection>
          <MethodSection form={form} rows={rows} setField={setField} chooseMethod={pickMethod} locked={formLocked} />
          {ctx.rating.allowed && (
            <ChoiceSection title="Activity seen" columns={4}>
              {ACTIVITY_LEVELS.map((level) => (
                <Chip disabled={formLocked} key={level.value} label={ctx.rating.scaleLabels?.[level.rating] || level.label} pressed={form.activity === level.value} onClick={() => setField('activity', level.value)} />
              ))}
            </ChoiceSection>
          )}
          {/* This form only opens for a pest re-service, always a house-mix visit. */}
          <div className="tech-visit-tile-grid">
            <SweepChip on={form.sweptEaves} locked={formLocked} onToggle={() => setField('sweptEaves', !form.sweptEaves)} />
          </div>
          <CloseoutExtras wrapUp={wrapUp} optional={[tipsAvailable]} backdateAlone={backdateAlone}>
            {tipsAvailable && (
              <TipSection
                library={tips} tipId={form.tipId} customTip={form.customTip} locked={formLocked} quiet
                onPick={(id) => setForm((prev) => ({ ...prev, tipId: prev.tipId === id ? '' : id, customTip: '' }))}
                onCustom={setCustomTip} mic={{ serviceId, onPendingChange: dictating.tip }}
              />
            )}
          </CloseoutExtras>
        </fieldset>
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        missingReason={missingReason}
        warn={!!stockRow} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />}
        label={SEND_LABEL} onSubmit={submit}
        coverProps={picker.coverProps}
      >
        {stockRow && !locked && (
          <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={checkingStock} disabled={voiceMicPending} onClick={checkStock}>Check stock</Button>
        )}
      </CompleteFooter>
      {picker.sheet}
    </div>
  );
}

// ── Report flow (GATE_FAST_COMPLETE_REPORT) ─────────────────────────────────

// How a spray went down when the tech picked no other way for it, as the
// note says it (owner ruling 2026-09-30: How is voice only): around the
// outside of the home is a perimeter spray, anything else a spot treatment.
// It is read before the report is written, so the report and the record
// agree; the trace only gives a perimeter spray its length. (The server
// reads a spray sent with no method as a perimeter spray and refuses it
// without linear feet.)
export const reportSprayMethod = (facts) => (facts?.spray === 'perimeter' ? 'perimeter_spray' : 'spot_treatment');

// What the record says about one product, heard from the note: how it went
// down and the pests it was for; where only when the visit was in one place,
// as the full form fills it (the note does not say which product went where,
// so two places stay on the visit's areas serviced, never on every product).
// The report is written from exactly this, and the completion records
// exactly this.
function recordedApplication(row, facts) {
  const sprayMethod = reportSprayMethod(facts);
  const { rate, rateUnit } = rowRate(row, sprayMethod);
  // What the pest read heard is not what the bait station visit's bait was for, nor where it went.
  const { areas = [], pests = [] } = (row.forBaitVisit ? null : facts) || {};
  return {
    applicationMethod: rowMethod(row, sprayMethod),
    targets: pests || [],
    ...(areas?.length === 1 ? { applicationArea: areas[0] } : {}),
    ...(Number(rate) > 0 && rateUnit ? { rate: Number(rate), rateUnit } : {}),
    // An area add-on's treated square feet (AreaAddOnAmounts).
    ...(Number(row.areaSqFt) > 0 ? { areaValue: Number(row.areaSqFt), areaUnit: 'sqft' } : {}),
  };
}

// "October 1, 2026" from the visit's ET calendar day, as the full form
// sends it; never browser-local date math.
function reportServiceDate(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(day || ''));
  if (!match) return undefined;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12))
    .toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
}

// What the report is written from. A change after it was written marks it
// stale: the note (and so what is heard from it), a product or a way or rate
// the tech picked for one, the customer choice, the rating, the promise
// marks and the photos the writer reads. The tip prints as its own card on
// the report (the writer never repeats it), so it is not part of it. Nor is
// the trace: it only gives a perimeter spray its length. Nor a rate the sheet
// worked out itself, which an amount heard in the note takes away again.
// Whether the visit swept the eaves and webs: only what the note's read
// heard (owner 2026-10-09: the tech says it in the note or it is not on the
// record; no separate control).
function sweptOf(facts) {
  return facts?.sweptEaves === true;
}

function writerSignature(form, rows, photos, recordPart = null) {
  return JSON.stringify({
    // A lane or typed visit's record is what the report says.
    ...(recordPart || {}),
    note: form.note.trim(),
    // Bait the flagged stations put on a pest sheet lands after the report is written, and changes nothing in it: the
    // stations are in the record above.
    products: rows.filter((row) => row.active && !(row.forStations && row.forBaitVisit))
      .map((row) => [String(row.productId), row.methodInput || null, (row.rateAutoSized ? null : row.rateInput) ?? null, row.rateMethod ?? null, row.areaSqFt || null])
      .sort(([a], [b]) => a.localeCompare(b)),
    customerHome: form.customerHome,
    photos: [photos.length, photoCaptionsOf(photos)],
  });
}

// The report request: the same POST /admin/schedule/generate-report the
// full form's "Generate AI report" sends, with each product as the record
// will hold it. The visit id grounds it (the route re-reads the visit, the
// customer's texts and calls, past visits and the weather).
// What a report and its completion say of where and what: a lane visit's
// own record (GATE_LANE_VOICE_FILL), its places standing where the note's
// heard places stand and its findings as the observations the full form
// sends; else what the note was heard to say.
// A typed visit's record (GATE_TYPED_VOICE_FILL) is its typed form's own
// values, sent as the full form sends them (structuredFindings), with the
// activity score when it is the tech's to set; its places are its form's own
// area field, as the full form sends them (the sheet has no other places).
function recordInputs(mode, record, facts, typedSchema = null) {
  if (mode === 'lane' && record) {
    const observations = Object.values(record.values);
    return {
      heard: { areas: record.areas },
      writerExtras: { observations, ...(record.actions.length ? { actionsCompleted: record.actions } : {}) },
      completionExtras: { structuredObservations: observations, ...(record.actions.length ? { protocolActionsCompleted: record.actions } : {}) },
    };
  }
  if (mode === 'typed' && record) {
    const structuredFindings = { type: typedSchema.type, values: record.values };
    const score = typedScoreIsTechs(typedSchema) && Number.isInteger(record.score) ? record.score : null;
    const areaKey = typedTreatmentAreaField(typedSchema)?.key || null;
    return {
      heard: { areas: completionAreasForTypedFindings({ typedAreaKey: areaKey, findingsValues: record.values, genericAreas: [] }) },
      writerExtras: { structuredFindings, typedActivityScore: score },
      completionExtras: { structuredFindings, ...(score != null ? { activityScore: score, activityScoreSource: 'technician' } : {}) },
    };
  }
  return { heard: facts, writerExtras: {}, completionExtras: {} };
}

function writerPayload({ service, visit, form, rows, facts, sweptEaves, photos }) {
  const active = rows.filter((row) => row.active);
  const captions = photoCaptionsOf(photos);
  return {
    scheduledServiceId: service?.id || null,
    customerName: visit?.customerName || service?.customerName || undefined,
    serviceType: visit?.serviceType || service?.serviceType,
    ...(service?.technicianName ? { technicianName: service.technicianName } : {}),
    serviceDate: reportServiceDate(visit?.scheduledDate),
    serviceNotes: form.note.trim(),
    productsApplied: active.map((row) => row.name).join(', '),
    products: active.map((row) => ({ productId: row.productId || null, name: row.name, ...recordedApplication(row, facts) })),
    areasServiced: facts?.areas || [],
    customerInteraction: customerHomeWriterLabel(form.customerHome),
    // The full form's own writer field, sent as it sends it: the sweep heard in
    // the note (owner 2026-10-08), or an empty list.
    actionsCompleted: pestSweepActions(sweptEaves),
    pestActivityRating: null,
    photoCount: photos.length,
    ...(captions.length ? { photoCaptions: captions } : {}),
    // The full form's default: the customer's texts and calls ground the report.
    includeCustomerComms: true,
  };
}

// The report flow's customer text while the Wrap-up is off: a regular visit gets the full form's
// text, pay link and review ask (no `reviewTiming`: the server picks the smart window); a
// re-service never gets a pay link or a review ask.
const reportCustomerText = (isReservice, ctx) => ({
  sendCompletionSms: true,
  includePayLink: !noPayLinkOn(ctx, isReservice),
  requestReview: !isReservice,
});

// The completion: the full /complete body for the report the tech read,
// each product as the report was written from it (a perimeter spray with the
// trace's length). The report is the notes, and reportDraftBase tells the
// server what was written so an edit gets its heads-up. A regular visit gets
// the full form's customer text, pay link and review ask; a re-service never
// gets a pay link or a review ask.
// A read the sheet got an answer to: not still loading, not failed, and (the photo read) not a failure it swallowed
// (`read` false; the trace read has no such field).
// A lane visit finished on its work alone (heat, steam, a nest taken down) says no pesticide went down, as the full
// form's box does, for the services the server takes it on: the closeout then waits for no application log.
function laneNoPesticideField(lane, rows, visit) {
  if (!lane || rows.some((row) => row.active) || !isNoPesticideCloseoutAllowed(visit)) return {};
  return { noPesticideApplied: true };
}

const readAnswered = (read) => read.loaded === true && read.failed !== true && read.read !== false;

const adjustedTimeOnSiteField = (mins) => (
  canAdjustTimeOnSite() && Number.isInteger(mins) && mins >= 1 && mins <= 720 ? { timeOnSite: mins } : {}
);

// A product as the record gets it, here and on a visit already finished (LateProductsSheet.jsx).
export function recordedProduct(row, heard, perimeterFeet = null) {
  const application = recordedApplication(row, heard);
  const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
  return {
    productId: row.productId,
    ...application,
    totalAmount,
    amountUnit,
    ...gallonsRecord(row, eachGallon(row, application.applicationMethod)),
    ...(application.applicationMethod === 'perimeter_spray' ? { areaValue: perimeterFeet, areaUnit: 'linear_ft' } : {}),
  };
}

function reportCompletionBody({
  form, rows, draft, perimeterFeet, trace, visitIdentity, tipsAvailable, customerText, recordFields = null,
  traceOnReport = true, visitPhotos, adjustedMinutes,
}) {
  // A lane or typed visit records its own record, as the report was written
  // from it.
  const { heard, completionExtras } = recordFields || recordInputs(null, null, draft.facts);
  return {
    visitOutcome: 'completed',
    ...(visitIdentity ? { expectedVisit: visitIdentity } : {}),
    // The saved trace this report was judged against (null: none, or a map
    // gate that hides traces), for the server to re-check under the visit
    // lock and freeze: the report shows only this trace. Sent only when the
    // trace read answered: the one-tap report (GATE_ONE_TAP_REPORT) sends with
    // a read still loading or failed, and the server then skips the check
    // (every other flow holds until the read answers, so it always sends it).
    ...(readAnswered(trace) ? { traceSeen: trace.zone?.updated_at ?? null } : {}),
    // A saved trace this visit's report never shows (the live context's
    // traceOnReport): the server still checks it did not change, but freezes
    // the record as judged against no trace, so it sets no outdoor wait.
    ...(trace.zone && traceOnReport === false ? { traceShown: false } : {}),
    products: rows.filter((row) => row.active).map((row) => recordedProduct(row, heard, perimeterFeet)),
    areasServiced: heard?.areas || [],
    ...completionExtras,
    ...rodentBaitNoPesticideExtra(completionExtras?.structuredFindings, rows),
    customerInteraction: form.customerHome,
    ...adjustedTimeOnSiteField(adjustedMinutes),
    // The sweep heard in the note (owner 2026-10-08): the full form's protocol
    // action and its exterior / no-treatment scope, which the report's spider
    // section reads.
    ...pestSweepCompletionFields(sweptOf(heard)),
    // A note visit (GATE_REPORT_OWN_NOTE): the report shows the tech's own note as the note step tidied it, so the
    // record keeps the note as said and the server screens the tidied text against it again. No writer draft went
    // out, so there is no draft base for the edit heads-up.
    ...(draft.reportNote
      ? { technicianNotes: form.note.trim(), reportNote: draft.reportNote }
      : { technicianNotes: draft.text.trim(), reportDraftBase: draft.base }),
    // The photo descriptions the report was written from (a changed one
    // makes the report stale here): the server re-reads them under the visit
    // lock, so one changed on another device refuses the send. Sent only when
    // the photo read answered, as traceSeen above.
    ...(readAnswered(visitPhotos) ? { photoCaptionsSeen: photoCaptionsOf(visitPhotos.photos) } : {}),
    techTips: techTipsOf(form, tipsAvailable),
    // The picked Waves blog post; /complete checks it is still live and
    // freezes it onto the report.
    ...(form.blogPost ? { blogPostId: form.blogPost.id } : {}),
    ...customerText,
  };
}

// What an empty product list says, per record mode. A lane visit's work
// without a product (heat, steam, nest removal, plugging) is recorded by
// its Work done picks, which the send holds check (laneWorkHold), so the list
// itself holds nothing. A typed form records its work in its own fields (treatments,
// inspections), so it needs no product (null: no hold).
// The send holds per record mode: a lane visit's, a typed visit's, else the
// pest visit's.
// A hold the tech can't clear on the sheet: its own words send the tech to the
// full form, or it reports a read that failed (every such hold starts
// "Couldn’t": the note's read of where product went down, the saved trace).
const needsFullFormHold = (reason) => /\bfull form\b|^couldn[’']t\b/i.test(String(reason || ''));

// The one-tap report (`oneTap`): a failed photo or trace read holds nothing there, so it sends nobody to the full form
// (the read's own retry stays offered); a writer that failed still does, as it has no other way out.
function reportFlowNeedsFullForm({ generateMissing, completeMissing, report, visitPhotos, trace, oneTap }) {
  if (needsFullFormHold(generateMissing.reason) || needsFullFormHold(completeMissing.reason)) return true;
  return !!report.writeError || (!oneTap && (visitPhotos.failed === true || trace.failed === true));
}

const sendHoldsFor = (mode) => ({ lane: laneSendHolds, typed: typedSendHolds })[mode] || sendHolds;

const NO_PRODUCT_HOLDS = {
  lane: null,
  typed: null,
};

// What still holds the report (generate) or the completion (complete), in
// screen order, the product whose stock holds it, and the fix the hold
// offers on the sheet ('remove_trace').
// What an empty product list says for this record mode (null: no hold).
export const noProductHold = (mode, noCard = false, lane = null) => {
  // A lane whose record the sheet does not show, and an add-on sold as an application, finish only with a product.
  if (EXTERIOR_ONLY_LANES.has(lane) || isChemicalAreaAddOnKey(lane)) return 'Add the product you applied. Work done without one goes on the Full form.';
  if (mode in NO_PRODUCT_HOLDS) return NO_PRODUCT_HOLDS[mode];
  return noCard ? NO_CARD_HOLD : 'Select at least one product.';
};

// `productsFromNote` (voice fill, a note not yet read for products): Generate
// reads the products out of the note first, so neither an empty list nor a row
// still missing its amount holds it; both are judged again once the note is read.
// `stockAdvisory` (the context's key): a 0-in-stock product holds nothing, because /complete
// takes this pest visit's stock below zero and records the shortfall (owner 2026-10-20, "dont block"); `stockNotices`
// lists every such product for the sheet to name.
// `oneTap` (GATE_ONE_TAP_REPORT, owner 2026-10-17): the photo read holds nothing (photos are optional, shown when
// saved; the body then omits photoCaptionsSeen until the read answers). A photo change still being saved still holds.
function reportFlowMissing({ active, dictationPending, photoHold, traceHold, photosLoaded, photosFailed, stage, mode, voiceHolds, productsFromNote, stationHold, stockAdvisory, oneTap, noCard = false, lane, addOnHold, ...sendInputs }) {
  const outOfStock = active.find(isOutOfStockRow);
  const unread = stage === 'generate' && productsFromNote;
  const missingAmount = unread ? null : active.find((row) => !hasAmount(row));
  const noProduct = unread ? null : noProductHold(mode, noCard, lane);
  // Rodent bait is the bait station visit's product, never the pest visit's own.
  const own = active.filter((row) => !row.forBaitVisit);
  const [, reason = '', stockRow = null, fix = null] = [
    [dictationPending, 'Finish dictating first.'],
    [photoHold, photoHold],
    [traceHold, traceHold],
    [!oneTap && !photosLoaded, 'Loading photos…'],
    [!oneTap && photosFailed, 'Read the photos again first.'],
    // A station visit's stations (GATE_STATION_FAST_COMPLETE): the first report
    // is never written without them, and one that cannot be judged goes to the
    // Full form.
    [stationHold, stationHold],
    [!own.length && noProduct, noProduct],
    [!stockAdvisory && outOfStock, outOfStock && `${outOfStock.name} shows 0 in stock. Update inventory or remove it.`, outOfStock],
    [addOnHold, addOnHold],
    [missingAmount, missingAmount && `Enter the amount for ${missingAmount.name}.`],
    ...(stage === 'complete' ? sendHoldsFor(mode)({ active, oneTap, lane, ...sendInputs }) : []),
    // Voice fill: a product row it set waits on the tech's ✓, and what it could
    // not settle is still open (the list sits under the report).
    ...(stage === 'complete' && voiceHolds ? [
      [voiceHolds.checks > 0, 'Check what I couldn\'t fill.'],
    ] : []),
  ].find(([missing]) => missing) || [];
  return { reason, stockRow, fix, stockNotices: stockAdvisory ? active.filter(isOutOfStockRow) : [] };
}

// One-tap: the "Feet sprayed" box, where a perimeter spray has no saved trace the sheet knows of: none saved, or a
// trace read still loading or failed (the report step comes after the read in practice; the trace stays offered).
// Null: no box.
function feetFieldFor({ oneTap, trace, active, draft, value, onChange }) {
  if (!oneTap || trace.zone || !perimeterSprayRow(active, draft)) return null;
  return { value, onChange };
}

// The feet the tech types for that spray (the trace stays offered beside it).
function FeetSprayedField({ field, locked }) {
  if (!field) return null;
  return <ValueRow label="Feet sprayed" min="1" step="1" value={field.value} disabled={locked} onChange={(e) => field.onChange(e.target.value)} />;
}

// What else holds Send and finish: the report itself; the note's read of
// where product went down, which decides the customer's re-entry wait (an
// indoor treatment keeps its indoor wait; a failed read is written again,
// and the Full form stays open for an outage); and, for a perimeter spray,
// the trace that gives it its length.
// The first active product the record sprays around the house: the note's
// perimeter, or a product the tech set to Perimeter spray by hand.
function perimeterSprayRow(active, draft) {
  return draft ? active.find((row) => rowMethod(row, reportSprayMethod(draft.facts)) === 'perimeter_spray') || null : null;
}

// What holds any report's send: the report itself, and the read of a saved
// trace (whether one is saved decides what the report shows, and the
// completion re-checks it).
function reportReadyHolds({ draft, writing, traceRead }) {
  return {
    report: [
      [writing, 'Writing the report…'],
      [!draft, 'Generate the report first.'],
      [draft && !draft.text.trim(), 'The report is empty. Write it again.'],
    ],
    trace: [
      [!traceRead.loaded, 'Checking for a saved trace…'],
      [traceRead.failed, 'Couldn’t check for a saved trace. Check the trace again.'],
    ],
  };
}

// The saved outlines that claim an area treated (the lawn and yard
// workflows; trace-eligibility.js reads them as outline captures), and the
// ways a product goes down across an area.
const AREA_CAPTURES = new Set(['lawn', 'lawn_highlight', 'yard']);
const AREA_METHODS = new Set(['broadcast_spray', 'granular_broadcast', 'fog_ulv']);

// What a record the tech sees still needs: a place, and the work done as the
// completion checks it beside the findings and products.
function shownRecordHolds(lane, record, productCount) {
  const work = laneWorkHold(SERVICE_COMPLETION_PRESETS[lane], record, productCount);
  return [
    [!record.areas.length, 'Pick where you treated: tap Change beside Where.'],
    [work, work],
  ];
}

// A lane visit (GATE_LANE_VOICE_FILL) has no pest facts and no trace step
// (its outline stays on the full form): its record is the tech's to
// confirm. A product picked as a perimeter spray needs a traced length, and
// a saved trace shows on the customer's report only with such a spray to
// back it (as on a pest visit).
function laneSendHolds({ active, draft, writing, perimeterFeet, traceRead, lane, record: laneRecord, traceOnReport = true }) {
  const ready = reportReadyHolds({ draft, writing, traceRead });
  const laneAreas = laneRecord.areas;
  const exteriorOnlyLane = EXTERIOR_ONLY_LANES.has(lane);
  const perimeterRow = perimeterSprayRow(active, draft);
  // A saved trace claims what it shows: a perimeter a spray around the
  // house, an outline (the lawn and yard workflows) an area treated, so each
  // stands only with a product that went down that way (codex local r2 on
  // #5629).
  const traceMode = traceRead.zone?.capture_mode ?? traceRead.zone?.captureMode;
  const areaTrace = AREA_CAPTURES.has(traceMode);
  const areaRow = active.find((row) => Number(row.areaSqFt) > 0 || AREA_METHODS.has(rowMethod(row, reportSprayMethod(draft?.facts))));
  // A trace the report never shows (bed bug's indoor work, nest work)
  // claims nothing, so only one it shows can hold the send (codex local r5
  // on #5629).
  const checkedTrace = Boolean(draft && traceOnReport && traceRead.zone);
  const unusedTrace = checkedTrace && (areaTrace ? !areaRow : !perimeterRow);
  // An "Interior spray too" trace claims indoor treatment on the customer's
  // map, so the record must list a place inside (the pest sheet asks the
  // note for Inside; codex local r4 on #5629).
  const interiorUnbacked = checkedTrace && traceMode === 'interior' && !laneAreas.some((area) => AREA_SCOPES.interior.includes(area));
  // Every shown trace (an outline, a perimeter, and "Interior spray too",
  // which still carries the perimeter) draws the outside of the house and
  // sets the outdoor re-entry wait, so the record must list a place outside;
  // a broadcast spray picked beside an inside-only record is not enough.
  const exteriorUnbacked = checkedTrace && !exteriorOnlyLane && !laneAreas.some((area) => AREA_SCOPES.exterior.includes(area));
  return [
    ...ready.report,
    // Mixed indoor/outdoor lanes need an explicit place so re-entry dry-down
    // knows which side was treated; exterior-only lanes (mosquito, fire_ant)
    // always carry exterior treatment scope on the server without nagging.
    ...(exteriorOnlyLane ? [] : shownRecordHolds(lane, laneRecord, active.length)),
    ...ready.trace,
    // No trace is required on any visit (owner 2026-10-22): an untraced perimeter spray holds nothing.
    [unusedTrace, areaTrace
      ? 'Your saved outline would show on the customer’s report as the area treated, but nothing on this visit was broadcast, spread or misted across an area. Remove the trace, or use the Full form.'
      : 'Your saved trace would show on the customer’s report, but nothing on this visit was sprayed around the house. Remove the trace, or use the Full form.', null, 'remove_trace'],
    [interiorUnbacked, 'Your trace says you sprayed inside too, but no place on the record is inside. Add the place inside (Change beside Where), or remove the trace.', null, 'remove_trace'],
    [exteriorUnbacked, 'Your trace would show the outside of the house on the customer’s report, but no place on the record is outside. Add the place outside (Change beside Where), or remove the trace.', null, 'remove_trace'],
  ];
}

// A typed visit (GATE_TYPED_VOICE_FILL): its record must answer every field
// the completion requires now (typed_findings_required/invalid), the
// activity score when it is the tech's, and a score that agrees with the
// findings (activity_score_inconsistent). A record whose nothing-found state
// keeps the report's standard wording (the full form holds Generate there)
// goes on the full form. No trace step here: a perimeter spray needs its
// traced length, and a saved trace the report would show goes on the full
// form too.
// The ways a product goes down that are not a spray (the office form's spray
// evidence leaves them out).
const PLACED_METHODS = new Set(['bait_placement', 'station_check', 'trunk_injection']);

// The activity score a typed record carries: the tech's own where they set
// it, else the one its findings derive (deriveScores), or none.
function typedScoreOf(schema, record) {
  const activity = schema?.activity;
  if (!activity) return null;
  if (!activity.deriveField) return Number.isInteger(record.score) ? record.score : null;
  const derived = activity.deriveScores?.[String(record.values[activity.deriveField] ?? '')];
  return Number.isInteger(derived) ? derived : null;
}

function typedRecordHolds({ active, draft, record, typedSchema, stationSendHold = '' }) {
  const values = record.values;
  const missing = typedCardFields(typedSchema).find((field) => typedFieldRequiredNow(field, values) && !String(values[field.key] ?? '').trim());
  const typedIn = missing && (missing.type === 'text' || missing.type === 'count');
  // An initial setup's own rules (its trap count; no work on traps already
  // out), as the office form holds them before submit.
  const [setupConflict] = trapSetupConflicts(typedSchema.type, values);
  const baitMonitoringHold = rodentBaitMonitoringHold(typedSchema, values, active);
  const scoreMissing = typedScoreIsTechs(typedSchema) && !Number.isInteger(record.score);
  // The score the completion keeps: the tech's own, or the one its findings
  // derive (a bait visit's consumption), as the office form judges it.
  const score = typedScoreOf(typedSchema, record);
  const scoreConflict = typedActivityScoreConflict(typedSchema.type, values, score);
  const standardWording = typedZeroStateRefusesBody(typedSchema.type, values, score);
  // A product's place is the visit's treated side on the report (as on a
  // lane visit): the form's own area field, or, for a form whose places the
  // full form picks (pest inspection, wildlife, a bait station visit where
  // something went down other than bait), the full form.
  const areaField = typedTreatmentAreaField(typedSchema);
  const sprayed = active.some((row) => !PLACED_METHODS.has(rowMethod(row, reportSprayMethod(draft?.facts))));
  const placesMissing = active.length > 0 && (areaField
    ? !parseApplicationAreas(values[areaField.key]).length
    : typedFormTakesPlaces(typedSchema.type, { sprayed }));
  return [
    // The stations not known yet (never "all OK" before the note was read), or a
    // consumption mark beside "None" (the completion refuses it); it holds
    // before the count fields read as missing.
    [stationSendHold, stationSendHold],
    [missing, missing && (typedIn ? `Fill in ${missing.label}.` : `Pick ${missing.label}: tap Change beside it.`)],
    [setupConflict, setupConflict],
    [placesMissing, areaField
      ? `Pick where you treated: tap Change beside ${areaField.label}.`
      : 'Where you applied the product is picked on the Full form. Use the Full form.'],
    [scoreMissing, `Pick the ${String(typedSchema.activity?.label || 'activity').toLowerCase()} score, 0 to 5.`],
    [scoreConflict, scoreConflict],
    // Only a report written for this record: a bait station visit on a pest sheet has none of its own.
    // An install's report is its own: its stations are new, so there is nothing to find (station-plan.js installCopy).
    [draft && standardWording && !record.installs, 'Nothing was found on this record, so the customer’s report uses its standard wording, not this one. Use the Full form.'],
    [baitMonitoringHold, baitMonitoringHold],
  ];
}

function typedSendHolds({ writing, traceRead, traceOnReport = true, ...visit }) {
  const ready = reportReadyHolds({ draft: visit.draft, writing, traceRead });
  const shownTrace = visit.draft && traceOnReport && traceRead.zone;
  return [
    ...ready.report,
    ...typedRecordHolds(visit),
    ...ready.trace,
    // No trace is required on any visit (owner 2026-10-22): an untraced perimeter spray holds nothing.
    [shownTrace, 'This visit has a saved trace the customer’s report would show, and this sheet doesn’t check it. Remove the trace, or use the Full form.', null, 'remove_trace'],
  ];
}

// Send and finish on a pest visit waits only on the report and the trace check. What the note's read heard
// (places, pests, how the sprays went down) shows in "Heard from you" but never holds the send: rewriting the note
// for it took too long in the field (owner 2026-10-10), so the record goes as it was heard.
// No visit needs a trace or typed feet (owner 2026-10-22). The one-tap report (`oneTap`, owner 2026-10-17) offers a
// "Feet sprayed" box for a perimeter spray with no saved trace, and its trace read holds nothing: still loading or
// failed, the body omits traceSeen (a saved trace the sheet could not read still shows on the report). A saved trace
// that gives no feet (an outline, an old trace) keeps the rules below.
function sendHolds({ active, draft, writing, perimeterFeet, traceRead, oneTap = false, typedFeet = null, typedFeetText = '', stationSendHold = '' }) {
  const ready = reportReadyHolds({ draft, writing, traceRead });
  // No trace and no typed feet are required on any visit (owner 2026-10-22, "trace should not be required for any
  // service"). Feet typed in the box (shown beside a perimeter spray, feetFieldFor) must be a whole number above 0: a
  // mistake is corrected, never dropped. A box the visit no longer shows holds nothing.
  if (oneTap && !traceRead.zone) {
    const badFeet = String(typedFeetText).trim() !== '' && typedFeet == null && perimeterSprayRow(active, draft);
    return [...ready.report, [badFeet, 'Type the feet as a whole number above 0, or leave the box empty.']];
  }
  return [
    ...ready.report,
    // What the bait station visit finished with this one still needs.
    [stationSendHold, stationSendHold],
    // A saved trace is still read first, so the send carries the stamp of the trace the tech saw.
    ...ready.trace,
    // A saved outline (a lawn or yard capture, no perimeter length) beside a perimeter spray would show on the report
    // as the place sprayed: the tech removes it, or traces the perimeter (the check the required trace used to make).
    // With no perimeter spray, a saved trace holds nothing (owner 2026-10-10).
    [traceRead.zone && !perimeterFeet && perimeterSprayRow(active, draft), 'Your saved trace is an outline, not the perimeter you sprayed. Remove the trace, or trace the perimeter.', null, 'remove_trace'],
  ];
}

const WRITE_LABEL = 'Generate AI report';

// The report action both steps offer: write it the first time, or write it
// again once the visit changed (a fresh draft); null while it is current.
function writeAction(draft, stale, writeError) {
  if (!draft) return { label: writeError ? 'Retry' : WRITE_LABEL, fresh: false };
  return stale ? { label: 'Rewrite', fresh: true } : null;
}

function writerSources({ productCount, photoCount, rated }) {
  return [
    'What you said',
    `Products used (${productCount})`,
    ...(photoCount ? [`Photos (${photoCount})`] : []),
    'The customer’s texts and calls since the last visit',
    'Past visits',
    'Whether the customer was home',
    ...(rated ? ['The pest activity you rated'] : []),
    'Rain this week',
  ];
}

// Taurus SC's yearly label limit at this home: the line saying it was left off the house mix, or the warning when it
// is on the sheet over the limit; then why Crosscheck is mixed weaker (pestBandNote). Warns only; null with nothing to say.
// With product warnings off (`warnings` false) only why Crosscheck is mixed weaker, and past sprays or a count that did not load.
function productNoteFor(ctx, active, sprayMethod, warnings = true) {
  // A Taurus row mixed above the house mix (rate or amount, same rule as the ledger) is a 0.06% application:
  // judged on its own label scenario.
  const rows = active.map((row) => ({
    name: row.name,
    epaRegNumber: productEpaRegNumber(row),
    applicationMethod: rowMethod(row, sprayMethod),
    totalAmount: row.totalAmount,
    amountUnit: row.amountUnit,
    ...rowRate(row, sprayMethod),
  }));
  const taurus = taurusYearlyNote(ctx?.taurusYearly, rows, { mixVisit: ctx?.houseMix === true, countChecked: Boolean(ctx), service: ctx?.visit });
  return [(warnings || ctx?.dosageHints?.mixUnread) && ctx?.dosageHints?.mixNote, warnings ? taurus : taurus && unreadOnly(taurus), pestBandNote(active, ctx)].filter(Boolean).join(' ') || null;
}

// The products as one line ("Taurus SC 4 fl oz · …"), opened to the full product tiles on Edit: a termite
// pretreatment only (lib/classic-complete-sheet.js). Every other visit gets ProductList.
function ProductsLine({ active, locked, onOpen, taurusNote = null, sizing = null }) {
  const listed = active.map((row) => (hasAmount(row) ? `${row.name} ${rowAmount(row)}` : row.name));
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Products</h3>
        <Button type="button" variant="primary" className="tech-visit-action" aria-expanded={false} disabled={locked} onClick={onOpen}>Edit</Button>
      </div>
      <ProductSizingBadge badge={sizing?.badge} />
      <p className="tech-visit-muted">{listed.length ? listed.join(' · ') : 'None selected'}</p>
      <TopchoiceLimitNotice note={sizing?.topchoiceNote} />
      {taurusNote && <p className="tech-visit-muted" role="status">{taurusNote}</p>}
    </section>
  );
}

// A lane visit's reader answer (GATE_LANE_VOICE_FILL) as the record merges
// it; anything else is a read that failed: nothing fills, and the tech picks
// each field.
function laneFactsOf(heard) {
  const listOf = (value) => (Array.isArray(value) ? value.filter((item) => item && typeof item === 'object') : []);
  return heard?.available === true && heard.status === 'read'
    ? {
      status: 'read',
      areas: listOf(heard.areas),
      findings: listOf(heard.findings),
      actions: listOf(heard.actions),
      unclearGroups: Array.isArray(heard.unclearGroups) ? heard.unclearGroups.filter((key) => typeof key === 'string') : [],
    }
    : { status: 'failed', areas: [], findings: [], actions: [], unclearGroups: [] };
}

// Reads the note (where product went down, the pests named, how the sprays
// went down; a lane visit's own record), then writes the report from exactly
// those facts, so the report and the record agree. Only the latest request
// may land.
// The note's pest facts (where product went down, the pests named, how the
// sprays went down, the eaves swept); anything else is a read that failed.
// The sweep counts on a plain pest visit only (`houseMix`), where the full
// form has its box; an initial cleanout records no general-pest protocol action.
function pestFactsOf(heard, { houseMix = false } = {}) {
  const listOf = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item.trim()) : []);
  return heard?.available === true
    ? {
      status: heard.status,
      areas: listOf(heard.areas),
      unclearAreas: listOf(heard.unclearAreas),
      pests: listOf(heard.pests),
      unclearPests: listOf(heard.unclearPests),
      spray: heard.spray === 'perimeter' || heard.spray === 'spot' ? heard.spray : null,
      unclearSpray: heard.unclearSpray === true,
      noSpray: heard.noSpray === true,
      sweptEaves: houseMix === true && heard.status === 'read' && heard.sweptEaves === true,
    }
    : { status: 'failed', areas: [], unclearAreas: [], pests: [], unclearPests: [], spray: null, unclearSpray: false, noSpray: false, sweptEaves: false };
}

// A typed visit's reader answer (GATE_TYPED_VOICE_FILL) as the record merges
// it: the form's own values, the words each stood on, the fields left
// unclear. A record that already holds every field the note could fill is
// answered without a read (nothing new, nothing failed). Anything else is a
// read that failed: nothing fills.
// The answer carries TWO reads that run side by side on the server, the form's
// fields and (GATE_STATION_FAST_COMPLETE) the stations, each with its own
// verdict. They are independent in both directions: the typed part is decided
// by `status` alone, the station part by `stationRead` alone, and no branch of
// the typed part may drop the station part (Codex P2 on #6205).
function typedFactsOf(heard) {
  return { ...typedPartOf(heard), ...stationPartOf(heard) };
}

function typedPartOf(heard) {
  if (heard?.available === true && heard.status === 'nothing_to_fill') {
    return { status: 'read', type: heard.type, values: {}, heard: {}, unclearFields: [], score: null, scoreUnclear: false };
  }
  if (heard?.available !== true || heard.status !== 'read') {
    return { status: 'failed', values: {}, heard: {}, unclearFields: [], score: null, scoreUnclear: false };
  }
  return {
    status: 'read',
    type: heard.type,
    values: Object.fromEntries(Object.entries(heard.values || {}).filter(([, value]) => typeof value === 'string' && value)),
    unclearFields: Array.isArray(heard.unclearFields) ? heard.unclearFields.filter((key) => typeof key === 'string') : [],
    // The technician's own rating (step 4), on a form whose score they set.
    score: Number.isInteger(heard.score?.value) && typeof heard.score.quote === 'string' ? { value: heard.score.value, quote: heard.score.quote } : null,
    scoreUnclear: heard.scoreUnclear === true,
  };
}

function stationPartOf(heard) {
  return { stationExceptions: stationExceptionsOf(heard), stationRead: stationReadOf(heard), stationReadDetail: heard?.stationReadDetail };
}

// The station exceptions the note named (GATE_STATION_FAST_COMPLETE): the
// server verified each (an active station of the visit's program, a status the
// sheet reads, words in the note); undefined when the request carried no
// stations or the station read did not answer, which leaves the marks as they
// are. The sheet's own marks judge them again by the stations it shows.
function stationExceptionsOf(heard) {
  // A clean read, or an unresolved one (part of what was said could not be pinned
  // down): the exceptions that verified come either way.
  const brought = heard?.stationRead === 'read' || heard?.stationReadDetail === 'unresolved';
  if (!brought || !Array.isArray(heard.stationExceptions)) return undefined;
  return heard.stationExceptions.filter((item) => item && typeof item.id === 'string' && typeof item.status === 'string' && typeof item.quote === 'string');
}

// Whether the note's station read is KNOWN to have succeeded: only the server's
// explicit 'read'. A missing key (a read that never ran, an answer that never
// came) is never an empty list: it is 'failed'. A typed read that failed says
// nothing about it: the stations have their own verdict.
const stationReadOf = (heard) => (heard?.available === true && heard.stationRead === 'read' ? 'read' : 'failed');

// Each record mode's reader and the facts it answers.
const READS = {
  lane: { endpoint: 'lane-facts', factsOf: laneFactsOf },
  typed: { endpoint: 'typed-facts', factsOf: typedFactsOf },
};
const PEST_READ = { endpoint: 'voice-facts', factsOf: pestFactsOf };

// The note step (GATE_REPORT_OWN_NOTE, report speed plan step 2): on a plain pest visit the customer's report shows the
// tech's own note, tidied by one model call and screened by the server ({ ok, text, source: 'cleaned' | 'fixed' }), in
// place of the writer's report (the completion drops the writer's text on such a visit). The gate off (404), a visit
// the step does not take (409) or a failed call writes the report the old way, so the note step never holds Complete.
// The gate's own 404 ({ enabled: false }) is kept for the sheet, so a gate that is off costs one call. A visit the
// route no longer gives this tech (403), no longer finds (404 not_found) or finds with no customer (409
// visit_has_no_customer: /complete refuses it too) writes nothing: the sheet says so.
const isNoteAnswer = (answer) => answer?.ok === true && ['cleaned', 'fixed'].includes(answer.source)
  && typeof answer.text === 'string' && answer.text.trim() !== '';
const NOTE_VISIT_GONE = {
  403: 'This visit is no longer yours to complete. Close the sheet and open your schedule again.',
  404: 'This visit was not found. Close the sheet and open your schedule again.',
};
// Only a plain pest visit asks (a lane or typed visit, `mode`, keeps its own record and report).
const NOTE_VISIT_NO_CUSTOMER = 'This visit has no customer on it now. Close the sheet and ask the office.';
// { text, reportNote, noteReason } | { stop: message } | null (write the writer's report).
async function readOwnNote({ request, base, note, mode, offRef }) {
  if (mode || offRef.current) return null;
  try {
    const answer = await request(`${base}/pest-recap/report-note`, { method: 'POST', body: JSON.stringify({ note }) });
    if (!isNoteAnswer(answer)) return null;
    return {
      text: answer.text.trim(),
      reportNote: { source: answer.source, text: answer.text },
      noteReason: typeof answer.reason === 'string' ? answer.reason : null,
    };
  } catch (err) {
    if (err?.status === 404 && err.details?.enabled === false) {
      offRef.current = true;
      return null;
    }
    const gone = err?.code === 'visit_has_no_customer' ? NOTE_VISIT_NO_CUSTOMER : NOTE_VISIT_GONE[err?.status];
    return gone ? { stop: gone } : null;
  }
}

function useReportDraft({ request, base, mode = null, houseMix = false, skipAiRead = false }) {
  const [draft, setDraft] = useDraftState('report', null);
  const [writing, setWriting] = useState(false);
  const [writeError, setWriteError] = useState('');
  const sequenceRef = useRef(0);
  const noteOffRef = useRef(false);
  const write = useCallback(async ({ buildPayload, note, current, scoreSet, stationRead = NO_STATION_READ, signature, fresh, extraRead = null }) => {
    const sequence = ++sequenceRef.current;
    setWriting(true);
    setWriteError('');
    const read = READS[mode] || PEST_READ;
    // A typed read is judged beside the record's present values (never
    // stored on the server).
    // A station visit's read also carries the stations the sheet shows
    // (GATE_STATION_FAST_COMPLETE), for the server to read their exceptions.
    const body = mode === 'typed' ? { note, current: current || {}, scoreSet: scoreSet === true, ...stationRead.body() } : { note };
    stationRead.begin(note);
    // `extraRead` (voice fill): the note's products, read beside its facts; the
    // answer goes to `signature` and `buildPayload`, which land it on the rows.
    const [heard, extra, baitFacts] = await Promise.all([
      skipAiRead ? null : request(`${base}/${read.endpoint}`, { method: 'POST', body: JSON.stringify(body) }).catch(() => null),
      extraRead ? extraRead() : null,
      // A bait station visit finished with this one: the same note, read for its own record.
      stationRead.readBait?.(note),
    ]);
    const facts = { ...read.factsOf(heard, { houseMix }), ...baitFacts };
    if (sequence !== sequenceRef.current) return;
    // A station visit's report is never written without the station read: a
    // read that did not succeed leaves the stations unknown, and unknown is
    // never "all OK" (the station module settles the read and says why not).
    const stationError = stationRead.check(facts, note);
    if (stationError) {
      setWriting(false);
      setWriteError(stationError);
      return;
    }
    // The signature of what the report is written from, read included (a
    // lane visit's record fills from the read).
    const draftSignature = signature(facts, extra);
    const payload = buildPayload(facts, extra);
    const noted = await readOwnNote({ request, base, note, mode, offRef: noteOffRef });
    if (sequence !== sequenceRef.current) return;
    if (noted) {
      setWriting(false);
      // A visit the tech no longer has keeps no earlier draft: Send and finish goes with it.
      if (noted.stop) {
        setDraft(null);
        setWriteError(noted.stop);
      } else setDraft({ ...noted, base: noted.text, signature: draftSignature, deterministic: false, facts });
      return;
    }
    let written = null;
    let failure = null;
    try {
      written = await request('/admin/schedule/generate-report', { method: 'POST', body: JSON.stringify(fresh ? { ...payload, fresh: true } : payload) });
    } catch (err) {
      failure = err;
    }
    if (sequence !== sequenceRef.current) return;
    setWriting(false);
    const text = typeof written?.report === 'string' ? written.report.trim() : '';
    if (!text) {
      setWriteError(failure ? thenTryAgain(failure.message || 'The report could not be written.') : 'The writer sent back no report. Try again.');
      return;
    }
    setDraft({ text, base: text, signature: draftSignature, deterministic: written.deterministic === true, facts, extractedOfficeNote: written.extractedOfficeNote });
  }, [request, base, mode, houseMix]);
  const editText = useCallback((text) => setDraft((prev) => ({ ...prev, text })), []);
  // The server refused a note because the note step went off after the preview (409 REPORT_NOTE_OFF): the note draft
  // goes, and the next write is the writer's report from the same form.
  const noteTurnedOff = useCallback(() => {
    noteOffRef.current = true;
    sequenceRef.current += 1;
    setWriting(false);
    setWriteError('The report note is turned off. Write the report again, then send.');
    setDraft((prev) => (prev?.reportNote ? null : prev));
  }, []);
  return { draft, writing, writeError, write, editText, noteTurnedOff };
}

// Lane voice fill (GATE_LANE_VOICE_FILL, Fast Complete step 2): a specialty
// visit's own record (its places and findings) in place of the pest facts
// (where treated, the pests, the sprays). With no lane every part answers as
// absent: no record, no card.
function useLaneRecord(service) {
  const lane = routedLaneOf(service);
  const preset = lane ? SERVICE_COMPLETION_PRESETS[lane] : null;
  const [laneRecord, setLaneRecord] = useDraftState('lane', EMPTY_LANE_RECORD);
  const ref = useRef(laneRecord);
  ref.current = laneRecord;
  const hiddenCard = Boolean(lane && EXTERIOR_ONLY_LANES.has(lane));
  // When LaneRecordCard is hidden (exterior-only lanes), the tech cannot edit
  // extracted fields via Change; rebuild from EMPTY_LANE_RECORD on each reread
  // so correcting the note replaces stale areas/findings (and clears stale
  // extracted facts if a reread fails after a note edit).
  const recordFor = (facts) => (lane ? mergeLaneRecord(hiddenCard ? EMPTY_LANE_RECORD : ref.current, facts, preset) : null);
  return {
    lane,
    // A lane visit has no stations.
    stationRead: NO_STATION_READ,
    stationGate: NO_STATION_GATE,
    stationsChanged: () => {},
    ...NO_STATION_MAP,
    mode: lane ? 'lane' : null,
    record: lane ? laneRecord : null,
    // What the report is written from, for its stale check.
    signaturePart: (record) => (record ? { lane: [record.areas, record.values, record.actions] } : null),
    inputs: (record, facts) => recordInputs(lane ? 'lane' : null, record, facts),
    recordFor,
    // Lands a read on the record and answers the filled record.
    settle: (facts) => {
      const filled = recordFor(facts);
      if (filled) {
        ref.current = filled;
        setLaneRecord(filled);
      }
      return filled;
    },
    // Exterior-only lanes (mosquito, fire_ant) keep silent lane-facts
    // extraction without showing the nagging "record heard from you" card.
    card: ({ draft, locked, writing }) => (lane && !EXTERIOR_ONLY_LANES.has(lane) && draft && !writing ? (
      <LaneRecordCard
        lane={lane}
        preset={preset}
        record={laneRecord}
        unclear={draft?.facts?.unclearGroups || []}
        readFailed={draft?.facts?.status === 'failed'}
        locked={locked || writing}
        onChange={(key, value) => setLaneRecord((prev) => changeLaneRecord(prev, key, value, preset))}
      />
    ) : null),
  };
}

// An install's stations are new: what the form asks about their condition starts at none, under every value the note or the
// tech gave (`installs`). Any other record as it is.
function asInstall(record, { plan }) {
  if (!record || !plan?.values) return record;
  const given = Object.entries(record.values).filter(([, value]) => String(value ?? '').trim());
  return { ...record, installs: true, values: { ...plan.values, ...Object.fromEntries(given) } };
}

// Typed voice fill (GATE_TYPED_VOICE_FILL, Fast Complete step 3): a typed
// visit's own record (its typed form's values and, when the tech sets it,
// the activity score) in place of the pest facts. With no typed form every
// part answers as absent.
function useTypedRecord(service, request, note = '') {
  const typed = routedTypedOf(service);
  const schema = typed && service.typedSchema?.type === typed ? service.typedSchema : null;
  const [typedRecord, setTypedRecord] = useDraftState(`typed:${typed}`, EMPTY_TYPED_RECORD);
  const ref = useRef(typedRecord);
  ref.current = typedRecord;
  // A typed inspection's credit toward booked service (the office form's
  // toggle), on unless the tech turns it off; sent only where it is offered.
  const creditOffered = !!schema && service.inspectionCredit === true;
  const [offerCredit, setOfferCredit] = useDraftState(`credit:${typed}`, true);
  // A bait station visit routed with the station map on (GATE_STATION_FAST_COMPLETE):
  // the stations load, the note names exceptions and the station counts come
  // from the stations, as the full form's map fills them. Inert otherwise.
  const stations = useStationChecks({ service, request, enabled: !!schema && service.stationsFlow === true, note });
  // The record with the station counts the stations give (they replace anything
  // typed for those fields, which the card hides).
  // Their per-station statuses ride on it for the draft's signature, sorted so
  // the same marks always read the same.
  const withCounts = (record, counts, statuses = {}) => (record && counts
    ? {
      ...record,
      values: { ...record.values, ...counts },
      stationStatuses: Object.entries(statuses).sort(([a], [b]) => a.localeCompare(b)),
      // What the stations stand on: the note's read, or the tech's hand check.
      stationBasis: stations.byHand ? 'hand' : 'note',
      // The roster changed under the sheet since: the report is written again.
      stationEpoch: stations.rosterEpoch,
    }
    : record);
  // The record a read lands on: only fields still empty that nobody picked,
  // and only from an answer for this form.
  const recordFor = (facts) => {
    if (!schema) return null;
    const merged = facts?.type === schema.type ? mergeTypedRecord(ref.current, facts) : ref.current;
    if (!stations.active) return merged;
    const heardMarks = stations.heardMarks(facts?.stationExceptions);
    return asInstall(withCounts(merged, stations.countsFor(heardMarks), heardMarks.statuses), stations);
  };
  const shown = withCounts(schema ? typedRecord : null, stations.counts, stations.marks.statuses);
  const priorTrapsSet = usePriorTrapsSet({
    serviceId: service?.id,
    request,
    active: needsTrapCountOutRoster([schema?.type]),
    loadedCount: priorTrapCountFromStationState(stations),
  });
  // The card hides the count fields the stations fill.
  const cardSchema = schema && stations.active && stations.counts
    ? { ...schema, fields: schema.fields.filter((field) => !Object.hasOwn(stations.counts, field.key)) }
    : schema;
  return {
    lane: null,
    mode: schema ? 'typed' : null,
    schema,
    record: asInstall(shown, stations),
    // What the read is judged beside (the server never fills over it), and
    // whether the tech's rating is already set.
    current: shown ? shown.values : typedRecord.values,
    scoreSet: typedRecord.score != null,
    // A station visit's per-station statuses are part of what the report says
    // (a chip tap makes the draft stale even when the counts do not move).
    signaturePart: (record) => (record
      ? { typed: record.stationStatuses ? [record.values, record.score, record.stationStatuses, record.stationBasis, record.stationEpoch] : [record.values, record.score] }
      : null),
    // How the report write reads the stations from the note (a no-op when not to).
    stationRead: stations.stationRead,
    // The server refused the completion: the stations changed since they were read.
    stationTotal: stations.pinned.length, stationsNew: stations.planned, stationsChanged: stations.rosterChanged, ...stationMapOf(stations),
    // What the stations allow now: Generate waits on the registry (a registry the
    // sheet cannot judge goes to the full form); Complete on the stations being
    // known (the note's read, or the tech's hand check), then on a consumption
    // mark beside "None".
    stationGate: { generate: stations.gate.generate, complete: stations.gate.complete || stations.gate.conflict(shown?.values) },
    inputs: (record, facts) => {
      const fields = recordInputs(schema ? 'typed' : null, record, facts, schema);
      const entries = stations.entries();
      // The tech's station statuses go to the report writer as theirs, over
      // what the note says (the writer's correction, as the sweep chip's).
      const stationChecks = stations.currentChecks();
      return creditOffered || stations.active
        ? {
          ...fields,
          ...(stationChecks ? { writerExtras: { ...fields.writerExtras, stationChecks } } : {}),
          completionExtras: {
            ...fields.completionExtras,
            ...(creditOffered ? { offerInspectionCredit: offerCredit } : {}),
            // The full form's own body field: a check for every pinned station.
            ...(entries.length ? { termiteStations: entries, stationRosterSeen: entries.map((entry) => entry.id).filter(Boolean) } : {}),
          },
        }
        : fields;
    },
    recordFor,
    settle: (facts) => {
      // The exceptions the note named land first, so the filled record carries
      // their counts.
      if (stations.active && facts?.stationExceptions !== undefined) stations.applyHeard(facts.stationExceptions);
      const filled = recordFor(facts);
      if (filled) {
        // The raw record is kept; the counts are derived from the marks.
        const raw = facts?.type === schema?.type ? mergeTypedRecord(ref.current, facts) : ref.current;
        ref.current = raw;
        setTypedRecord(raw);
      }
      return filled;
    },
    // The report step renders this unconditionally. The record shows with the
    // report; the stations card also shows before one when its read failed.
    card: ({ draft, locked, writing, forceShow }) => {
      if (!schema) return null;
      const reportOn = Boolean(forceShow || (draft && !writing));
      const busy = locked || writing;
      return (
        <>
          {!forceShow && <StationCard checks={stations} locked={busy} shown={reportOn} />}
          {reportOn && (
            <TypedRecordCard
              schema={cardSchema} record={asInstall(typedRecord, stations)} unclear={draft?.facts?.unclearFields || []}
              scoreUnclear={draft?.facts?.scoreUnclear === true} readFailed={draft?.facts?.status === 'failed'}
              preDraft={!draft} locked={busy} priorTrapsSet={priorTrapsSet}
              onChange={(key, value) => setTypedRecord((prev) => changeTypedRecord(prev, key, value))}
              onScore={(score) => setTypedRecord((prev) => scoreTypedRecord(prev, score))}
            />
          )}
          {reportOn && creditOffered && <InspectionCreditToggle checked={offerCredit} locked={busy} onChange={setOfferCredit} />}
        </>
      );
    },
  };
}

// The record a report-flow visit keeps: a lane visit's, a typed visit's, or
// none (a pest visit, whose facts the note gives).
// A pest visit finished with the stop's bait station visits keeps each one's record beside its own facts.
function useVisitRecord(service, request, note, { ctx, active }) {
  const [rodent, termite] = STATION_VISIT_TYPES.map((type) => baitVisitsOn(ctx).find((visit) => visit.type === type));
  const laneState = useLaneRecord(service);
  const typedState = useTypedRecord(rodent?.bait || service, request, note);
  const termiteState = useTypedRecord(termite?.bait || null, request, note);
  const parts = [{ visit: rodent, state: typedState }, { visit: termite, state: termiteState }].filter(({ visit }) => visit);
  if (parts.length) return withBaitVisits(parts, { ctx, active, note, service, request, factsOf: typedFactsOf, holdsOf: typedRecordHolds });
  return laneState.lane ? laneState : typedState;
}

// The line a lane or typed visit's products resolve on: the lane's own, or
// a typed form's (a mosquito event's mist, palm care; otherwise the pest line).
function productLaneOf(service) {
  const typed = routedTypedOf(service);
  if (typed) return typedProductLane(typed);
  return routedLaneOf(service);
}

function stationServicedCountOf(record) {
  if (!record) return 0;
  if (Array.isArray(record.stationStatuses)) return servicedOrActiveStationCount(record.stationStatuses);
  const activity = Number(record.values?.stations_with_activity);
  if (activity > 0) return activity;
  const consumption = String(record.values?.bait_consumption || '').trim();
  return consumption && !/^none/i.test(consumption) ? 1 : 0;
}

// The bait each station visit on the sheet uses, and how many of its stations took some.
function useStationBaitAutoAdd({ recordState, ctx, autoAddBaitRow }) {
  const stationBaits = (recordState.stationBaits || [{ record: recordState.record, stationBait: ctx.dosageHints?.stationBait }])
    .filter(({ stationBait }) => stationBait).map((one) => ({ ...one, count: stationServicedCountOf(one.record) }));
  const [autoAdded, setAutoAdded] = useState(false);
  const usedRef = useRef([]);
  usedRef.current = stationBaits.filter(({ count }) => count > 0);
  const used = usedRef.current.map(({ stationBait }) => stationBait.productId).join();
  useEffect(() => {
    if (usedRef.current.map(({ stationBait, type }) => autoAddBaitRow(stationBait, type)).some(Boolean)) setAutoAdded(true);
  }, [used, autoAddBaitRow]);
  return { stationBaits, baitAutoAdded: autoAdded };
}

// Bait is counted, so it has no rate to ask for.
const NO_RATE = {};

// `blank`: the row shown before anything is typed. It is on no record until it has an amount.
function ReportStationBaitCard({ rows, title = 'Bait used', stationBait, count, locked, quickAmounts, onUpdate, onRemove, blank = null }) {
  const titleId = useId();
  const used = rows.find((r) => r.active && String(r.productId) === String(stationBait.productId));
  const baitRow = used || blank;
  if (!baitRow) return null;
  return (
    <section className="tech-visit-card" aria-labelledby={titleId}>
      <div className="tech-visit-section-head">
        <h3 id={titleId} className="tech-visit-section-title">{title}</h3>
        {used && !blank && (
          <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked} onClick={() => onRemove(baitRow.productId)}>
            Remove
          </Button>
        )}
      </div>
      <fieldset className="tech-visit-form" disabled={locked}>
        <AmountRow
          row={baitRow}
          rate={NO_RATE}
          quickAmounts={quickAmounts}
          disabled={locked}
          suggestedDose={suggestedStationBaitDose(baitRow, stationBait, count)}
          onChange={(patch) => onUpdate(baitRow.productId, patch)}
        />
      </fieldset>
    </section>
  );
}

/** The bait of a station visit, always in sight. Blank, it is on no record. */
function VisitBait({ bait, products, locked, quickAmounts }) {
  const [unit, setUnit] = useState(null);
  const row = products.baitRowOf(bait.stationBait, bait.type);
  if (!row) return null;
  const blank = { ...row, ...unit };
  const used = products.rows.some((one) => one.active && String(one.productId) === String(row.productId));
  const update = (_, patch) => (used || patch.totalAmount ? products.setBait(blank, patch) : setUnit({ amountUnit: patch.amountUnit || blank.amountUnit }));
  return <ReportStationBaitCard {...bait} rows={products.rows} blank={blank} locked={locked} quickAmounts={quickAmounts} onUpdate={update} />;
}

const withoutBait = (products, stationBaits) => {
  const ids = stationBaits.map(({ stationBait }) => String(stationBait.productId));
  return { ...products, rows: products.rows.filter((row) => !ids.includes(String(row.productId))) };
};

const DIAGNOSTIC_NOTE_PLACEHOLDER = 'What you inspected, saw, and any entry points or damage';

const initialAdjustedMinutes = (service) => {
  const saved = service?.restoredFromUndo?.timeOnSite;
  return Number.isInteger(saved) && saved >= 1 && saved <= 720 ? saved : null;
};

const inspectionAwareRows = (service, rows) => (isDiagnosticInspectionVisit(routedTypedOf(service)) ? [] : rows);

function diagnosticInspectionUi(service, form, tips) {
  const active = isDiagnosticInspectionVisit(routedTypedOf(service));
  const whoOnSiteHold = active && !String(form?.customerHome || '').trim() ? 'Select who was on site.' : '';
  return {
    active,
    tips: active ? null : tips,
    notePlaceholder: active ? DIAGNOSTIC_NOTE_PLACEHOLDER : undefined,
    productVoiceEnabled: (voiceFill, oneTap, talk) => voiceFill && (!oneTap || talk.on) && !active,
    submittedRows: (rows) => (active ? [] : rows),
    holdReason: (baseReason) => baseReason || whoOnSiteHold,
    findingsCard: (recordState, draft, locked, preReading) => (
      active ? recordState.card({ draft, locked: locked || preReading, writing: false, forceShow: true }) : null
    ),
    pdfPreviewRequest: (ctx, record, draft, photos, request) => (
      active && draft ? { request, serviceId: service?.id, service, visit: ctx.visit, contact: ctx.contact, form, values: record?.values, draftText: draft.text, photos } : null
    ),
  };
}

// The report flow's form, opened talk-first on a general pest visit where voice fill is on (useTalkProducts.js).
function ReportFlowSheet({ ctx, ...props }) {
  const { serviceType } = props.service;
  const makeRow = useCallback((product, totalAmount) => productRow(product, { serviceType, totalAmount }), [serviceType]);
  // Recurring visits on the one-tap report, and one-time visits (which that report leaves out); a re-service opens as it did.
  const oneTime = ctx.visit?.serviceKey === 'one_time_pest_control' || /\bone[-\s]?time\b/i.test(ctx.visit?.serviceType || '');
  const plain = oneTapOf({ ctx: { ...ctx, oneTap: ctx.oneTap || oneTime }, mode: null }) && !isReserviceVisit(ctx.visit);
  const sheet = useTalkSheet({ ctx, service: props.service, enabled: plain && props.voiceFillEnabled === true, makeRow });
  return <ReportFlowForm {...props} ctx={sheet.ctx} talk={sheet.talk} />;
}

// Stays true once `now` was: a card that came up to be filled in does not leave at the first tap.
function useOnceTrue(now) {
  const [was, setWas] = useState(false);
  useEffect(() => { if (now) setWas(true); }, [now]);
  return was || now;
}

function ReportFlowForm({
  service, request, ctx, talk, submission, locked, photos, onOverlay, dictationPending, onDictationPending,
  onPhotoBusy, onCompleted, onFullForm, onFullFormNeeded, isMobile, voiceFillEnabled, onWrapChecking, onTracing, onPaymentOpen,
}) {
  // Only opened for a visit in the report flow (service.reportFlow), so the
  // service is always there.
  const base = `/admin/dispatch/${service.id}`;
  const products = useProductRows(ctx, service.serviceType, productLaneOf(service), service);
  const { addProduct } = products;
  const rows = useSheetRows(ctx, inspectionAwareRows(service, products.rows));
  const active = rows.filter((row) => row.active);
  const isReservice = isReserviceVisit(ctx.visit);
  const phase1 = ctx.fastCompletePhase1 === true;
  // GATE_RESERVICE_ASKS (the schedule row's reserviceAsksEnabled): "They told us" on the visit step. Off, it reads and sends nothing.
  const asks = useReserviceAsks({ service, request, rows });
  const [form, setForm] = useDraftState('form', () => initialReportFormFromUndo(service));
  const pickCustomer = useCustomerFromNote({ byHand: isDiagnosticInspectionVisit(routedTypedOf(service)), note: form.note, value: form.customerHome, service, setForm });
  const noteOutcome = useDictationOutcome('visit_note', { key: service.id, text: form.note, submitted: submission.done, staged: submission.staged });
  const [adjustedMinutes, setAdjustedMinutes] = useDraftState('minutes', () => initialAdjustedMinutes(service)); const materials = useVisitMaterials({ items: ctx.materials, restored: service.restoredFromUndo });
  const tips = useTipLibrary({ base, request });
  const diagUi = diagnosticInspectionUi(service, form, tips); const { materialTiles, materialsCard } = placedMaterials(materials, { ctx, service, diagUi });
  const tipsAvailable = !!diagUi.tips;
  const blog = useBlogPostOffer({ base, request });
  const tipBlog = useTipBlogPairing({ service, form, tips: diagUi.tips, blog, gelBait: hasRoachGel(rows), setForm });
  // A description saved or a photo removed in the note's box reads the
  // photos again, as closing the photo manager does.
  const [photoReloads, setPhotoReloads] = useState(0);
  const reloadPhotos = useCallback(() => setPhotoReloads((n) => n + 1), []);
  const [photoHold, setPhotoHold] = useState('');
  // The sheet's header (Full form) waits on the same photo change in hand.
  useEffect(() => { onPhotoBusy?.(!!photoHold); }, [photoHold, onPhotoBusy]);
  useEffect(() => () => onPhotoBusy?.(false), [onPhotoBusy]);
  const noteBoxPhotos = service.noteBoxPhotosEnabled === true;
  const visitPhotos = useVisitPhotos({ serviceId: service.id, request, version: photos.version + photoReloads, keepOnFailure: noteBoxPhotos });
  const trace = useVisitTrace({ serviceId: service.id, request });
  // A lane or typed visit's own record (or none: a pest visit).
  const recordState = useVisitRecord(service, request, form.note, { ctx, active });
  const { lane, mode, record } = recordState;
  // The visits Send finishes: at a stop of several services, those noted or tapped.
  const { stop, pages, hold: lawnHold, action: lawnAction, field: withLawn } = useLawnPage({
    ctx, stop: recordState.stop || ctx, pages: recordState.pages, service, note: form.note,
    render: ({ visit, locked: still, bodyRef, onPart }) => (
      <Suspense fallback={<p className="tech-visit-muted">Loading…</p>}>
        <LawnStopPage service={visit} request={request} submission={submission.lawn} note={form.note} bodyRef={bodyRef} onPart={onPart} locked={still} isMobile={isMobile} dictationPending={dictationPending} onDictationPending={onDictationPending} onOverlay={onOverlay} />
      </Suspense>
    ),
  });
  const [page, setPage] = useState('pest');
  const { stationBaits, baitAutoAdded } = useStationBaitAutoAdd({
    recordState, ctx, autoAddBaitRow: products.autoAddBaitRow,
  });
  // The one-tap report (GATE_ONE_TAP_REPORT, owner 2026-10-17).
  const oneTap = oneTapOf({ ctx, mode });
  // The server refused the completion because the property's stations changed
  // since they were read: the sheet loads them again and reads the note again.
  const { errorCode: submitCode } = submission;
  useEffect(() => { if (submitCode === 'station_roster_changed') recordState.stationsChanged(); }, [submitCode]);
  const productLane = productLaneOf(service); const makeBoraCareRow = useCallback((product, extras) => productRow(product, { serviceType: service.serviceType, added: false, lane: productLane, ...extras }), [service.serviceType, productLane]); const boraCare = useBoraCareSheetState(service, ctx, products, makeBoraCareRow); const report = useReportDraft({ request, base, mode, houseMix: ctx.houseMix === true, skipAiRead: boraCare.enabled });
  const { draft, writing } = report;
  const written = !!draft && !writing;
  const recordAsked = useOnceTrue(written && !!recordState.stationGate.complete);
  const baitAsked = useOnceTrue(written && active.some((row) => row.forBaitVisit && !hasAmount(row)));
  useEffect(() => { if (submitCode === 'REPORT_NOTE_OFF') report.noteTurnedOff(); }, [submitCode]);
  // The Wrap-up: the full form's bottom section, on the visit step and the report step (one state). The report flow posted no
  // `reviewTiming` before, so the key stays absent while the timing is Automatic. A re-service
  // (not in ctx.wrapUp) keeps its fixed text.
  const wrapUp = useWrapUp({ gate: ctx.wrapUp, submission, service: useWrapUpService(stop, service), request, base, ...pestWrapRows(active, draft), omitAutoTiming: true, noPayLink: noPayLinkOn(stop, isReservice), reviewMarker: isReservice, spotFlagEnabled: phase1, fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking });
  const [step, setStep] = useDraftState('step', 'visit', (kept) => (draft ? kept : 'visit'));
  // Voice fill (GATE_FAST_COMPLETE_VOICE_FILL): the products the note names are
  // read when the report is written and land as rows the tech confirms. On a
  // plain pest visit a spray's way is the note's own read; on a lane or typed
  // visit (whose own read fills its record, not its products) no row follows a
  // How, so each row takes the way said for it.
  const voiceFill = boraCare.effectiveVoiceFill(voiceFillEnabled);
  const voiceOps = useMemo(() => ({
    ...VOICE_SHEET_OPS,
    ...(mode ? { followsVisitMethod: () => false } : {}),
    makeRow: (product, extras) => talk.rowFor(product) || ({ ...productRow(product, { serviceType: service.serviceType, added: true, lane: productLane, ...extras }), ...mixFor(product, ctx) }),
  }), [service.serviceType, mode, productLane, ctx, talk]);
  // One-tap that opens on the house mix: no AI read of the note for products (the tech picks them). Talk-first reads it.
  const productVoice = useProductVoiceFill({ enabled: diagUi.productVoiceEnabled(voiceFill, oneTap, talk), request, serviceId: service.id, products, ctx, ops: voiceOps, sprayFromNote: !mode, talk });
  const oneBreath = useOneBreathCloseout({ gate: ctx.oneBreathCloseout, oneTap, mode, serviceId: service.id, note: form.note, setForm, noteOutcome, productVoice, activeRows: active, needsProduct: !!noProductHold(mode, false, lane), hasAmountFn: hasAmount, onUpdateRow: products.updateRow, wrapUp, dictationPending, defaultMethod: DEFAULT_METHOD, restoredFromUndo: service?.restoredFromUndo });
  // A sheet with no product on it yet (a lane visit, a first cleanout), or a row
  // still missing its amount, reads the note for products BEFORE the report.
  const { preReading, readNote, setReadNote, readProducts, noteVoice, onNoteBlur } = useNoteProductRead({
    talk, ctx, products, productVoice, note: form.note, writing, oneBreath, dictationPending, method: DEFAULT_METHOD, hasAmount,
  });

  const perimeterFeet = perimeterFeetOf(trace.zone);
  // One-tap: the feet the tech typed where no saved trace gives them. Typed here only, never copied from an earlier trace or
  // visit (owner: no trace reuse), and not part of what the writer reads, so it stays out of the signature.
  const [typedFeet, setTypedFeet] = useDraftState('feet', '');
  const typedFeetValue = wholeFeetOf(typedFeet);
  const traceAvailable = trace.enabled && service.traceEligible !== false;
  // The property this sheet loaded: a trace saved or removed here is refused
  // if the office has moved the visit to another one since.
  const loadedPropertyId = ctx.visit?.propertyId;
  const [traceError, setTraceError] = useState('');
  // A trace message (a failed remove) is stale once the visit has a trace by any path.
  const hasZone = !!trace.zone;
  useEffect(() => { if (hasZone) setTraceError(''); }, [hasZone]);
  // The inline tracer sits inside each step, so while it is open the report, the send and every way to another step
  // wait (a step change would remount it and drop its points, or a save in flight), and so do the header's Full form
  // and Close.
  const [tracerOpen, setTracerOpen] = useState(false); const outlineReuse = useOutlineReuseSkip(trace, traceAvailable, service);
  const traceHold = tracerOpen ? 'Finish the trace first.' : ''; const mapOpen = [tracerOpen, recordState.stationMapOpen].some(Boolean);
  useEffect(() => { onTracing?.(mapOpen); }, [mapOpen, onTracing]);
  useEffect(() => () => onTracing?.(false), [onTracing]);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  const formWithAddons = addonCheck.withNote(form);
  const signature = writerSignature(formWithAddons, rows, visitPhotos.photos, boraCare.signaturePart(recordState.signaturePart(record), rows));
  const stale = !!draft && draft.signature !== signature;
  const action = writeAction(draft, stale, report.writeError);
  const holdInputs = {
    active, dictationPending, photoHold, traceHold, photosLoaded: visitPhotos.loaded, photosFailed: visitPhotos.failed, mode, lane,
    stationHold: recordState.stationGate.generate,
    stockAdvisory: ctx.stockAdvisory,
    oneTap, addOnHold: addOnRowsHold(lane, active, (row) => rowRate(row, reportSprayMethod(draft?.facts))),
    noCard: ctx.noCard === true,
  };
  const noteText = form.note.trim();
  const baseGenerateMissing = reportFlowMissing({
    ...holdInputs, stage: 'generate', productsFromNote: oneBreath.needsProductRead(readNote, noteText, form.note) && noteText !== '',
  });
  const generateMissing = { ...baseGenerateMissing, reason: lawnHold || oneBreath.holdReason(diagUi.holdReason(addonCheck.holdReason(baseGenerateMissing.reason))) };
  const voiceHolds = productVoice.enabled ? { checks: productVoice.checks.length } : null;
  const completeMissing = reportFlowMissing({
    ...holdInputs, stage: 'complete', draft, writing, perimeterFeet, traceAvailable, traceRead: trace, record, typedSchema: recordState.schema, traceOnReport: ctx.traceOnReport,
    stationSendHold: recordState.stationGate.complete, typedFeet: typedFeetValue, typedFeetText: typedFeet,
    voiceHolds,
  });
  // The header's Full form button: a hold that sends the tech to the full
  // form, or a read this sheet can't finish without (the report, the photos,
  // the trace), so an outage never leaves the visit with no way to complete.
  const fullFormNeeded = reportFlowNeedsFullForm({ generateMissing: baseGenerateMissing, completeMissing, report, visitPhotos, trace, oneTap });
  useEffect(() => { onFullFormNeeded?.(fullFormNeeded); }, [fullFormNeeded, onFullFormNeeded]);
  useEffect(() => () => onFullFormNeeded?.(false), [onFullFormNeeded]);

  // "Update inventory or remove it": once the stock is updated, the tech
  // re-reads it here rather than close the sheet and lose the visit.
  const [checkingStock, setCheckingStock] = useState(false);
  const checkStock = async () => {
    setCheckingStock(true);
    try {
      products.applyStock(await ctx.refreshStock());
    } catch {
      // The hold stays; the tech can check again.
    }
    setCheckingStock(false);
  };
  const stockButton = generateMissing.stockRow && !locked ? (
    <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={checkingStock} onClick={checkStock}>Check stock</Button>
  ) : null;

  const write = async (fresh) => {
    if (writing || preReading || generateMissing.reason) return;
    // What Generate would hold on, were this note not about to be read: no
    // product where the visit needs one, or a row with no amount. The note is
    // then read for products first, and the rows it leaves are judged: a note
    // that settles neither stays on the visit, held as it always was, and no
    // report is written. A lane visit with no product is read for one first
    // too, then written without one: its work done is judged at Complete.
    const unsettled = (list) => {
      const on = list.filter((row) => row.active);
      return (!on.length && !!noProductHold(mode, false, lane)) || on.some((row) => !hasAmount(row));
    };
    let preFilled = null;
    if (oneBreath.needsProductRead(readNote, noteText, form.note) && (talk.on || (mode === 'lane' && !active.length) || unsettled(rows))) {
      preFilled = await readProducts();
      // Talk-first: the technician sees a list the words changed before it is written up.
      if (unsettled(preFilled) || (talk.on && listChanged(rows, preFilled))) return;
    }
    setStep('report');
    // The rows the report is written from: with voice fill, the rows as the
    // note's products leave them (landed once, when the read answers).
    let filledRows = preFilled;
    const rowsFor = (facts, productFill) => {
      if (filledRows) return filledRows;
      if (oneBreath.skipSettle(form.note) || (talk.on && readNote === noteText)) return rows;
      filledRows = sheetRowsOf(ctx, productVoice.settle(productFill, reportSprayMethod(facts), form.note));
      setReadNote(noteText);
      return filledRows;
    };
    // A lane or typed read first fills the record (only what is empty and
    // unpicked), and the report is written from the filled record.
    report.write({
      buildPayload: (facts, productFill) => {
        const { heard, writerExtras } = recordState.inputs(recordState.settle(facts), facts);
        const effRows = boraCare.effectiveRows(rowsFor(facts, productFill));
        return { ...writerPayload({ service, visit: ctx.visit, form: formWithAddons, rows: effRows, facts: heard, sweptEaves: sweptOf(heard), photos: visitPhotos.photos }), ...writerExtras, ...boraCare.writerExtras(effRows) };
      },
      note: formWithAddons.note,
      // A typed read is judged beside the record's present values.
      current: recordState.current,
      scoreSet: recordState.scoreSet,
      // A station visit's read also names the stations the sheet shows.
      stationRead: recordState.stationRead,
      signature: (facts, productFill) => writerSignature(formWithAddons, rowsFor(facts, productFill), visitPhotos.photos, boraCare.signaturePart(recordState.signaturePart(recordState.recordFor(facts)), rowsFor(facts, productFill))),
      extraRead: talk.on && readNote === noteText ? null : oneBreath.extraProductRead(preFilled, form.note),
      fresh,
    });
  };
  const summary = () => {
    // A typed visit's places live in its form, so its record names the form.
    const where = { lane: () => record.areas, typed: () => [recordState.schema.label] }[mode];
    const areas = where ? where() : (draft?.facts?.areas || []);
    return [active.map((row) => row.name).join(', '), areas.join(', ')].filter(Boolean).join(' · ');
  };
  // The tech's answer to each thing the customer told us rides last; absent unless the block loaded items.
  const buildBody = () => ({ ...reportCompletionBody({
    form: formWithAddons, rows: boraCare.effectiveRows(diagUi.submittedRows(rows)), draft, perimeterFeet: oneTap && !trace.zone ? typedFeetValue : perimeterFeet, trace, visitIdentity: ctx.visitIdentity, tipsAvailable, customerText: wrapUp.fields(reportCustomerText(isReservice, stop)),
    recordFields: recordState.inputs(record, draft?.facts),
    traceOnReport: ctx.traceOnReport, visitPhotos, adjustedMinutes,
  }), ...laneNoPesticideField(lane, rows, ctx.visit), ...withLawn(recordState.textFields), ...boraCare.completionField(rows), ...materials.field(), ...asks.field(), ...addonCheck.notDoneField(), ...outlineReuse.field(), ...oneBreath.completionOfficeField(draft) });
  const visitFooter = buildVisitFooterConfig({ ctx, mode, lane, draft, submission, restoredFromUndo: service?.restoredFromUndo, holdInputs, voiceHolds, generateMissing, asks, addonCheck, formWithAddons, rows, oneTap, trace, typedFeetValue, perimeterFeet, tipsAvailable, wrapUp, isReservice, visitPhotos, summary, action, write, writing, preReading, photoHold, traceHold, setStep, reportFlowMissing, reportCustomerText, recordedApplication, followsVisitMethod, rowRate, outlineReuseField: outlineReuse.field(), timeOnSiteField: adjustedTimeOnSiteField(adjustedMinutes), oneBreath });
  // Complete also waits for every "They told us" item and treatment add-on to be answered (the full-form hold above stays on the original).
  const baseCompleteHeld = heldByAsks(completeMissing, asks);
  const completeHeld = { ...baseCompleteHeld, reason: lawnHold || oneBreath.holdReason(diagUi.holdReason(addonCheck.holdReason(baseCompleteHeld.reason))) };
  const submit = async () => {
    const replaceRestored = Boolean(submission.restored && isEditableOneTapUndoDraft(service?.restoredFromUndo));
    if (completeHeld.reason && (replaceRestored || !submission.hasPendingBody())) return;
    // The Wrap-up's review checks (the full form's); a stored attempt replays its body unchanged, so they skip it.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    submission.submit(buildBody, summary(), replaceRestored ? { replaceRestored: true } : undefined);
  };
  // The tracer opens in the page, under the trace section (owner 2026-10-22, "should be on the same page"): no
  // cover over the sheet, and Done or × folds it away.
  const openTracer = () => setTracerOpen(true);
  const renderTracer = () => (
    <TechTreatmentZoneModal
      inline
      serviceId={service.id}
      expectedPropertyId={loadedPropertyId}
      openVisitOnly lawnMode={outlineReuse.lawnMode} yardMode={outlineReuse.yardMode}
      customerName={customerNameOf(ctx.visit, service) || 'Customer'}
      address={service.routedAddress || service.address || ''}
      lat={service.lat}
      lng={service.lng}
      onClose={() => setTracerOpen(false)}
      onSaved={trace.saved}
    />
  );
  const tracer = tracerOpen ? renderTracer() : null;
  // The trace is offered (never required), on both steps, beside a perimeter spray the sheet can trace. The spray's
  // method is known once the report is written: on the visit step, that is after the one-tap rating's write.
  const stepTrace = traceAvailable && perimeterSprayRow(active, draft) ? trace : null;

  // "Remove the trace": a saved trace the note no longer backs comes off,
  // then the trace is read again. A refusal (the visit moved, or was
  // completed elsewhere) is shown and the hold stays.
  const [removingTrace, setRemovingTrace] = useState(false);
  const removeTrace = async () => {
    setRemovingTrace(true);
    setTraceError('');
    const bound = loadedPropertyId === undefined ? '' : `?expectedPropertyId=${encodeURIComponent(loadedPropertyId ?? '')}`;
    try {
      await request(`/tech/services/${service.id}/treatment-zone${bound}`, { method: 'DELETE' });
    } catch (err) {
      setTraceError(err?.message || 'Couldn’t remove the trace. Try again.');
    }
    setRemovingTrace(false);
    trace.reload();
  };

  if (submission.done) {
    return (
      <SavedView stay={baitVisitsWait(submission.baits)} followupBooking={ctx.followupBooking} service={service} notice={submission.done.notice} response={submission.done.response} onCompleted={() => onCompleted?.(submission.done.response || null)}>
        <SentSummary result={submission.done.response} base={base} request={request} followupBooking={ctx.followupBooking} />
        <CollectPayment result={submission.done.response} service={service} onPaymentOpen={onPaymentOpen} /><BaitVisitResults baits={submission.baits} onPaymentOpen={onPaymentOpen} />
      </SavedView>
    );
  }
  const extras = { lines: talk.on, wrapUp, tips: diagUi.tips, blog, form, setForm, tipBlog, request, service, clipEnabled: voiceFill };
  // At a stop of several services the report stands alone: what each record still needs shows only when something is missing,
  // and then stays while it is filled in.
  const reportAlone = !!pages && !!draft;
  if (step === 'report') {
    return (
      <ReportStep
        extras={pages && <ReportExtras {...extras} locked={locked} onDictationPending={onDictationPending} />}
        wrapUp={wrapUp} service={service} ctx={ctx} stop={stop} onSiteSince={onSiteSinceOf(service.onSiteAt, ctx.visit, ctx.onSiteAt)} phase1={phase1}
        report={report} stale={stale} action={action} locked={locked} submission={submission}
        generateMissing={generateMissing}
        completeMissing={completeHeld}
        stockButton={stockButton}
        // Only a perimeter spray is traced: a spot visit has no trace step
        // (nor has a lane or typed visit: the schedule routes it untraced,
        // and a trace saved on the full form goes on its report as it is).
        trace={stepTrace}
        traced={!!(mode ? ctx.traceOnReport && trace.zone : stepTrace?.zone)}
        addonCheck={addonCheck}
        productVoice={productVoice}
        laneCard={reportAlone && !recordAsked ? null : recordState.card({ draft, locked, writing })}
        stationBaitCard={(!reportAlone || baitAsked) && stationBaits.map((bait) => (
          <ReportStationBaitCard
            key={bait.stationBait.productId}
            {...bait}
            rows={rows}
            locked={locked}
            quickAmounts={ctx.quickAmounts === true}
            onUpdate={products.updateRow}
            onRemove={products.removeRow}
          />
        ))}
        onRetryTrace={trace.failed ? trace.reload : null}
        onRemoveTrace={completeMissing.fix === 'remove_trace' ? removeTrace : null}
        removingTrace={removingTrace}
        traceError={traceError}
        feetField={feetFieldFor({ oneTap, trace, active, draft, value: typedFeet, onChange: setTypedFeet })}
        pdfPreviewRequest={diagUi.pdfPreviewRequest(ctx, record, draft, visitPhotos.photos, request)}
        sources={writerSources({
          productCount: active.length,
          photoCount: visitPhotos.photos.length,
          rated: false,
        })}
        photoCount={visitPhotos.photos.length}
        blogPost={form.blogPost}
        onWrite={write}
        onSubmit={submit}
        onTrace={() => openTracer()}
        tracer={tracer} outlineReuse={outlineReuse} mapOpen={mapOpen}
        onBack={() => setStep('visit')}
        onConfirm={() => submission.confirm(summary())}
        onBackFromPrompt={submission.dismissPrompt}
      />
    );
  }
  return (
    <VisitStep
      asks={asks}
      addonCheck={addonCheck}
      wrapUp={wrapUp}
      service={service}
      ctx={ctx}
      form={form}
      setForm={setForm}
      products={products}
      active={active}
      sprayMethod={reportSprayMethod(draft?.facts)}
      tips={diagUi.tips} blog={blog} tipBlog={tipBlog}
      photos={visitPhotos.photos}
      onPhotos={photos.open}
      noteBoxPhotos={noteBoxPhotos}
      photosReadFailed={visitPhotos.failed}
      request={request}
      photoHold={photoHold}
      onPhotoHold={setPhotoHold}
      onPhotosUpdate={visitPhotos.update}
      onPhotosChanged={reloadPhotos}
      locked={locked || preReading}
      dictationPending={dictationPending}
      onDictationPending={onDictationPending}
      onFullForm={onFullForm}
      isMobile={isMobile}
      onAddProduct={(product, method) => { const picked = talk.pick(product); if (picked) products.applyFill(picked, {}); else addProduct(product, method); }}
      productVoice={noteVoice} talk={talk} pickCustomer={pickCustomer} onNoteBlur={onNoteBlur} noteClipEnabled={voiceFill} noteOutcome={noteOutcome}
      trace={stepTrace}
      tracer={tracer}
      onTrace={() => openTracer()} outlineReuse={outlineReuse}
      footer={visitFooter.footer}
      writing={writing || preReading} warn={visitFooter.warn} stockButton={stockButton}
      stationBaits={stationBaits} baitAutoAdded={baitAutoAdded} diagUi={diagUi} boraCare={boraCare} materials={materialTiles} adjustedMinutes={adjustedMinutes} onAdjustedMinutes={setAdjustedMinutes}
      capture={recordState.capture} stationPlanCard={recordState.planCard([locked, preReading].some(Boolean))} extras={extras} stop={stop} pages={pages} pageAction={lawnAction} page={page} onPage={setPage} inspectionFindingsCard={<>{recordState.mapCard([locked, preReading].some(Boolean))}{boraCare.renderSection(locked)}{materialsCard(locked)}{diagUi.findingsCard(recordState, draft, locked, preReading)}<OneBreathCloseoutStrip closeout={oneBreath} locked={locked} /></>} />
  );
}

// The report footer's trace buttons: read the trace again, or remove it.
function TraceFooterButtons({ locked, onRetryTrace, onRemoveTrace, removingTrace }) {
  return (
    <>
      {onRetryTrace && (
        <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" disabled={locked} onClick={onRetryTrace}>Check the trace again</Button>
      )}
      {onRemoveTrace && (
        <Button type="button" variant="ghost" className="tech-visit-action tech-visit-wide" loading={removingTrace} disabled={locked} onClick={onRemoveTrace}>Remove the trace</Button>
      )}
    </>
  );
}

// The report step: the report being written, or the report to read (edit,
// write again), the trace, and the footer that fits: answer a completion
// prompt, write the report, or complete & send.
function ReportStep({
  ctx, wrapUp, service, onSiteSince, phase1 = false, report, stale, action, locked, submission, generateMissing, completeMissing, stockButton, trace, traced, sources, photoCount,
  blogPost, addonCheck, productVoice, laneCard, stationBaitCard = null, onWrite, onSubmit, onTrace, tracer, mapOpen, onRetryTrace, onRemoveTrace, removingTrace, traceError, onBack, onConfirm,
  onBackFromPrompt, feetField, outlineReuse, pdfPreviewRequest, extras = null, stop,
}) {
  const { draft, writing, writeError } = report;
  const [editing, setEditing] = useState(false);
  const showDraft = draft && !writing;
  let footer = (
    <CompleteFooter submission={wrapUp.lock(submission)} missingReason={completeMissing.reason} warn={!!completeMissing.stockRow} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />} label={SEND_LABEL} onSubmit={onSubmit}>
      {stockButton}
      <TraceFooterButtons
        locked={locked}
        onRetryTrace={onRetryTrace}
        onRemoveTrace={onRemoveTrace}
        removingTrace={removingTrace}
      />
    </CompleteFooter>
  );
  if (submission.prompt) {
    footer = (
      <footer className="tech-visit-footer tech-visit-footer--stacked">
        <ConfirmPrompt prompt={submission.prompt} error={submission.error} busy={submission.submitting} onBack={onBackFromPrompt} onConfirm={onConfirm} />
      </footer>
    );
  } else if (action) {
    footer = <StepFooter reason={generateMissing.reason} label={action.label} busy={writing} disabled={writing} onAction={() => onWrite(action.fresh)} />;
  }
  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx}>
        <WrapUpClock wrapUp={wrapUp} since={onSiteSince} />
        <Button type="button" variant="ghost" className="tech-visit-action tech-report-back" disabled={locked || writing || mapOpen} onClick={() => { setEditing(false); onBack(); }}>
          Back
        </Button>
        {writing && <WritingView sources={sources} />}
        {writeError && !writing && <ActionFeedback error className="tech-visit-feedback">{writeError}</ActionFeedback>}
        {traceError && <ActionFeedback error className="tech-visit-feedback">{traceError}</ActionFeedback>}
        {showDraft && (
          <ReportCard
            draft={draft}
            editing={editing}
            stale={stale}
            locked={locked}
            photoCount={photoCount}
            traced={traced}
            blogPost={blogPost}
            onEdit={() => setEditing(true)}
            onDoneEditing={() => setEditing(false)}
            onChangeText={report.editText}
            onWriteAgain={() => { setEditing(false); onWrite(true); }}
          />
        )}
        <InspectionPdfPreviewButton show={showDraft} previewRequest={pdfPreviewRequest} locked={locked} />
        {/* Surface any still-held physical treatment add-on right here so a tech is never stranded behind a hidden blocker. */}
        <TreatmentAddonsSection check={addonCheck} locked={locked} onlyWhenHeld />
        {/* Voice fill: the product rows the note filled, each waiting on the tech's
            ✓; a wrong one is changed back on the visit (Products, Edit). */}
        {showDraft && <VoiceFillReview voice={productVoice} locked={locked} />}
        {laneCard}
        {stationBaitCard}
        {showDraft && <TraceSection trace={trace} locked={locked} onTrace={onTrace} tracer={tracer} outlineReuse={outlineReuse} />}
        <FeetSprayedField field={feetField} locked={locked} />
        {/* The visit screen has the Wrap-up. It shows here only when the send check found something in it to change. */}
        {showDraft && extras}
        {showDraft && <StaysOpen stop={stop} locked={locked} />}
        {!extras && wrapUp.view.notice && <fieldset className="tech-visit-form" disabled={locked}><CloseoutExtras wrapUp={wrapUp} /></fieldset>}
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
      </VisitBody>
      {footer}
    </div>
  );
}

function VisitStepProducts({
  hidden, talk, productVoice, products, active, sprayMethod, ctx, productsOpen, setProductsOpen,
  editAmounts, setEditAmounts, locked, picker, phase1, stationBaits, baitOnItsPage = false, classic, areaAddOnOwn, boraCare, materials, request,
}) {
  const productWarnings = useProductWarnings();
  if (hidden) return null;
  return (
    <>
      <VoiceFillReview voice={productVoice} locked={locked} />
      {!baitOnItsPage && stationBaits.map((bait) => (
        <VisitBait key={bait.stationBait.productId} bait={bait} products={products} locked={locked} quickAmounts={ctx.quickAmounts === true} />
      ))}
      {productsOpen || !classic ? (
        <ProductsSection
          materials={materials} products={withoutBait(boraCare.otherProducts, stationBaits)} request={request}
          method={sprayMethod} stickyPicks editAmounts={editAmounts} locked={locked}
          onToggleEdit={() => setEditAmounts((on) => !on)}
          other={picker.button} popover={picker.popover} search={classic ? null : picker.inlineSearch} classic={classic} onCollapse={() => setProductsOpen(false)}
          taurusNote={productNoteFor(ctx, active, sprayMethod, productWarnings)} quickAmounts={phase1 || talk.on}
          dosageCtx={boraCare.otherPicks(dosageCtxFor(ctx, stationBaits))}
        />
      ) : (
        <ProductsLine active={active} locked={locked} onOpen={() => setProductsOpen(true)} search={picker.inlineSearch} taurusNote={productNoteFor(ctx, active, sprayMethod, productWarnings)} sizing={sizingUiFor(ctx, products.rows)} />
      )}
      <AreaAddOnAmounts own={areaAddOnOwn} active={active} rateOf={(row) => rowRate(row, sprayMethod)} locked={locked} onChange={products.updateRow} />
    </>
  );
}

function VisitTipAndBlogSection({ lines = false, tips, blog, form, setCustomTip, tipBlog, locked, mic }) {
  // `onPicked` closes the line once something is picked; taking the pick off leaves the list open.
  const tip = tips && ((onPicked) => (
    <TipSection
      library={tips}
      tipId={form.tipId}
      customTip={form.customTip}
      locked={locked}
      quiet
      onPick={(id) => { tipBlog.pickTip(id); if (id !== form.tipId) onPicked?.(); }}
      onCustom={setCustomTip}
      mic={mic}
    />
  ));
  const post = (blog.available || form.blogPost) && ((onPicked) => (
    <BlogPostSection
      quiet
      serviceId={mic?.serviceId}
      search={blog.search}
      value={form.blogPost}
      locked={locked}
      onChange={(next) => { tipBlog.changeBlog(next); if (next) onPicked?.(); }}
    />
  ));
  if (lines) return <TipAndBlogLines library={tips} form={form} locked={locked} tip={tip} blog={post} />;
  return <>{tip && tip()}{post && post()}</>;
}

// The tip, the blog post and the wrap-up. `after`: under a finished report, where the review request comes first.
function VisitExtras({ lines, wrapUp, tips, blog, form, setForm, tipBlog, request, service, clipEnabled, locked, onTipPending, after = false }) {
  const setCustomTip = useCallback((value) => setForm((prev) => ({ ...prev, customTip: value, tipId: value.trim() ? '' : prev.tipId })), [setForm]);
  // The tip's own line is heard by the same transcriber as the note.
  const ownTipRef = useRef(form.customTip);
  ownTipRef.current = form.customTip;
  const appendOwnTip = useCallback((text) => setCustomTip(ownTipRef.current.trim() ? `${ownTipRef.current.trimEnd()} ${text}` : text), [setCustomTip]);
  const tipClip = useNoteClip({ enabled: clipEnabled, request, serviceId: service?.id, onText: appendOwnTip });
  const tipAndBlog = (
    <VisitTipAndBlogSection lines={lines}
      tips={tips} blog={blog} form={form} setCustomTip={setCustomTip} tipBlog={tipBlog} locked={locked}
      mic={{ serviceId: service?.id, onPendingChange: onTipPending, onClip: tipClip.onClip, error: tipClip.error }}
    />
  );
  if (after) return <><CloseoutExtras wrapUp={wrapUp} />{tipAndBlog}</>;
  return <CloseoutExtras wrapUp={wrapUp} optional={[tips, blog.available, form.blogPost]}>{tipAndBlog}</CloseoutExtras>;
}

// What a stop of several services asks once its report is written (owner 2027-01-01).
function ReportExtras({ onDictationPending, locked, ...extras }) {
  const dictating = useDictationSources(onDictationPending);
  return (
    <fieldset className="tech-visit-form" disabled={locked}>
      <VisitExtras {...extras} locked={locked} onTipPending={dictating.tip} after />
      <VisitClipButton service={extras.service} request={extras.request} locked={locked} />
    </fieldset>
  );
}

// The visit step: talk, products, photos, activity, optional extras,
// and wrap-up (reordered and collapsed when GATE_FAST_COMPLETE_PHASE1 is on).
function VisitStep({
  asks, addonCheck, wrapUp, service, ctx, form, setForm, products, active, sprayMethod, tips, blog, tipBlog, photos, onPhotos, locked, dictationPending,
  onDictationPending, onFullForm, isMobile, onAddProduct, footer, writing, warn, stockButton,
  noteBoxPhotos, photosReadFailed, request, photoHold, onPhotoHold, onPhotosUpdate, onPhotosChanged,
  productVoice, talk, pickCustomer, onNoteBlur, noteClipEnabled = false, noteOutcome, trace, tracer, onTrace,
  stationBaits, baitAutoAdded, outlineReuse, extras, stop, pages = null, pageAction = null, page, onPage,
  diagUi, boraCare, materials, capture, stationPlanCard, inspectionFindingsCard, adjustedMinutes, onAdjustedMinutes,
}) {
  const phase1 = ctx.fastCompletePhase1 === true;
  const onSiteSince = onSiteSinceOf(service.onSiteAt, ctx.visit, ctx.onSiteAt);
  const photoPresets = useMemo(() => resolveVisitPhotoPresets(service, ctx, form), [service, ctx, form]);
  const [editAmounts, setEditAmounts] = useState(() => Boolean(ctx.protocolSeeded));
  const [productsOpen, setProductsOpen] = useState(() => Boolean(ctx.protocolSeeded || ctx.pickerProducts?.length));
  useEffect(() => {
    if (baitAutoAdded) {
      setProductsOpen(true);
      setEditAmounts(true);
    }
  }, [baitAutoAdded]);
  const setField = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));
  const dictating = useDictationSources(onDictationPending);
  // Each dictated chunk joins what is already in the box (stable for the mic).
  const appendNote = useCallback(
    (text) => setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text })),
    [setForm],
  );
  // Voice fill: the note's mic records and our own transcriber answers the words
  // (heard with the sheet's product names). Off, the mic is as it was.
  const setNoteValue = useCallback((value) => setForm((prev) => ({ ...prev, note: value })), [setForm]);
  const noteClip = useNoteClip({ enabled: noteClipEnabled, request, serviceId: service?.id, onText: appendNote, note: form.note, setNote: setNoteValue, onPendingChange: dictating.note, outcome: noteOutcome });
  const busy = locked || dictationPending || !!photoHold;
  // The house mix is always on the sheet, so "Used most" lists the rest.
  const pickerCommonProducts = useMemo(() => {
    const mixIds = new Set(ctx.rows.map((row) => String(row.productId)));
    return ctx.commonProducts.filter((common) => !mixIds.has(String(common.productId)));
  }, [ctx.rows, ctx.commonProducts]);
  const picker = useProductPicker({
    products: ctx.products,
    commonProducts: pickerCommonProducts,
    rows: products.rows, line: PICKER_LINE[routedTypedOf(service)],
    // A photo description's own mic may be recording: the picker never covers it (codex local r3 on #5624).
    locked: busy,
    isMobile,
    onFullForm,
    // The tiles open on the added product, so its amount is the next thing to enter.
    onPick: (product) => { onAddProduct(product, sprayMethod); setProductsOpen(true); },
  });
  const ownPage = (
    <>
      {inspectionFindingsCard}
      <VisitStepProducts
        request={request} hidden={diagUi.active} talk={talk} productVoice={productVoice} products={products} active={active}
        sprayMethod={sprayMethod} ctx={ctx} productsOpen={productsOpen} setProductsOpen={setProductsOpen}
        editAmounts={editAmounts} setEditAmounts={setEditAmounts} locked={locked} picker={picker}
        phase1={phase1} stationBaits={stationBaits} baitOnItsPage={!!pages} classic={keepsClassicCompleteSheet(service)} areaAddOnOwn={service.areaAddOnOwn} boraCare={boraCare} materials={materials}
      />
      <TraceSection trace={trace} locked={locked} busy={writing} onTrace={onTrace} tracer={tracer} optional outlineReuse={outlineReuse} />
      <TreatmentAddonsSection check={addonCheck} locked={locked} />
    </>
  );
  const pageList = [{ key: 'pest', label: 'Pest', body: ownPage }, ...(pages || []).map(({ key, label, cards }) => ({
    key,
    label,
    body: (
      <>
        {cards(locked)}
        {stationBaits.filter((bait) => bait.type === key).map((bait) => (
          <VisitBait key={bait.stationBait.productId} bait={bait} products={products} locked={locked} quickAmounts={ctx.quickAmounts === true} />
        ))}
        <LeaveOpen stop={stop} type={key} locked={locked} />
      </>
    ),
  }))];
  const at = pageAt(pageList, page);
  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps}>
        <WrapUpClock wrapUp={wrapUp} since={onSiteSince} />
        <OvernightTimerChips since={onSiteSince} service={service} value={adjustedMinutes} locked={locked} onChange={onAdjustedMinutes} />
        <fieldset className="tech-visit-form" disabled={locked}>
          <VisitContextStrips enabled={phase1} ctx={ctx} suppressCustomerRequest={asks.shows} classic={keepsClassicCompleteSheet(service)} />
          <FastCompleteReserviceAsks asks={asks} locked={locked} />{stationPlanCard}
          {/* Photos in the note's box (GATE_NOTE_BOX_PHOTOS): the note's mic
              waits while a photo's description is open or a change is
              saving, so one microphone records at a time. */}
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={noteClip.onDictated} onDictationPending={dictating.note} serviceId={service?.id} locked={locked || !!photoHold} onClip={noteClip.onClip} noteClip={noteClip} micInside addPhoto={noteBoxPhotos ? { onAdd: onPhotos, disabled: busy } : null} placeholder={diagUi.notePlaceholder} onBlur={onNoteBlur}>
            {noteBoxPhotos ? (
              <TechNoteBoxPhotos
                serviceId={service.id}
                request={request}
                photos={photos}
                disabled={locked || dictationPending}
                readFailed={photosReadFailed}
                onUpdate={onPhotosUpdate}
                onChanged={onPhotosChanged}
                onRetry={onPhotosChanged}
                onHold={onPhotoHold}
                captionPresets={photoPresets} inlineCaptions={diagUi.active}
              />
            ) : null}
          </VisitNote>
          <VisitCapture {...captureFor(service, capture)} service={service} request={request} onNote={appendNote} locked={busy} withClip={!pages} />
          <ServicePages pages={pageList} open={at.open} onOpen={onPage} disabled={busy} />
          <StaysOpen stop={stop} locked={locked} decided />
          {/* A clip being recorded keeps recording behind the photo manager, so
              photos wait until the dictation is finished. */}
          {!noteBoxPhotos && <PhotoStripSection photos={photos} locked={locked || dictationPending} onOpen={onPhotos} quiet />}
          {diagUi.active && <CustomerHomeSection title="Who was on site (required)" includeAgentChoice value={form.customerHome} locked={locked} onChange={pickCustomer} />}
          {/* At a stop of several services these wait for the report (ReportExtras). */}
          {!pages && <VisitExtras {...extras} locked={locked} onTipPending={dictating.tip} />}
        </fieldset>
      </VisitBody>
      {at.next || pageAction ? (
        <StepFooter {...(at.next ? { label: 'Next', onAction: () => onPage(at.next) } : pageAction)} disabled={busy || (!at.next && pageAction.disabled)} coverProps={picker.coverProps} />
      ) : (
        <StepFooter reason={footer.reason} error={footer.error} warn={warn} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />} label={pages && footer.label === WRITE_LABEL ? 'Done' : footer.label} busy={footer.busy} disabled={footer.busy} secondaryAction={footer.secondaryAction} onAction={footer.onAction} coverProps={picker.coverProps}>
          {stockButton}
        </StepFooter>
      )}
      {picker.sheet}
    </div>
  );
}

// Only an exact true turns the customer recap on (GATE_FAST_COMPLETE_RECAP,
// delivered as the schedule row's fastCompleteRecapEnabled).
const recapOn = (service) => service?.recapEnabled === true;

// Every product on the sheet. A house-mix tile taps off and on (struck
// through, never removed); an added product's tile opens its editor.
// stickyPicks (the report flow): a way the tech picks for a product stays that
// way. The visit's way there is the note's read, which can change when the
// report is written, so a pick never quietly follows it.
// On a phone the same products are the first of the sliding cards (`onCards`), so each shows once.
function PickerProductPills({ pickerProducts = [], rows, locked, onPick, onCards }) {
  const phone = useIsMobile();
  const available = pickerProducts.filter((item) => !rows.some((row) => String(row.productId) === String(item.id)));
  if (!available.length || (phone && onCards)) return null;
  return (
    <div className="tech-speed-chips" role="group" aria-label="Protocol product options">
      {available.map((item) => (
        <Chip key={item.id} productId={item.id} disabled={locked} label={`+ ${item.name}`} onClick={() => onPick(item)} />
      ))}
    </div>
  );
}

function suggestedDoseForRow(row, dosageCtx) {
  if (!row || !dosageCtx) return null;
  return suggestedSpecialtyDose(row, dosageCtx)
    || stationBaitDoseFor(row, dosageCtx.stationBaits);
}

// Whether the visit's products are on the pest lines, one row with what it counts (PestProductLines).
const slidesProducts = (ctx) => Boolean(ctx?.houseMix || onPestLines(ctx));
// The counted materials stand in that row where there is one, in their own card everywhere else.
const placedMaterials = (materials, { ctx, service, diagUi }) => (slidesProducts(ctx) && !keepsClassicCompleteSheet(service) && !diagUi.active
  ? { materialTiles: materials.tiles, materialsCard: () => null } : { materialTiles: null, materialsCard: materials.card });

// The products of a general pest visit or re-service, each with its gallons or its amount in sight.
export function HouseMixLines({ products, method, dosageCtx, stickyPicks, locked, quickAmounts, materials, request }) {
  const { rows, catalog, editingId, updateRow, addProduct, addProtocolPickerProduct, scaleRows } = products;
  const picks = dosageCtx?.pickerProducts || [];
  const onAdd = (product) => {
    const pick = picks.find((item) => String(item.id) === String(product.id));
    if (pick) addProtocolPickerProduct(pick, method);
    else addProduct(product, method);
  };
  return (
    <PestProductLines
      browse={{ catalog, picks, rated: dosageCtx?.ratedProductIds, request, onAdd }}
      materials={materials} rows={rows} dosageCtx={dosageCtx} editingId={editingId} locked={locked} quickAmounts={quickAmounts} methodOf={(row) => rowMethod(row, method)}
      doseOf={(row) => suggestedDoseForRow(row, dosageCtx)} onRow={(id, patch) => updateRow(id, patch, method)} onScale={scaleRows}
      how={(row) => <RowMethodPicker row={row} method={method} sticky={stickyPicks} locked={locked} onChange={(patch) => updateRow(row.productId, patch, method)} />}
    />
  );
}

function ProductsSection({
  products, method, editAmounts, locked, onToggleEdit, other, popover, onCollapse,
  stickyPicks, taurusNote, quickAmounts, dosageCtx, search, classic, materials = null, request,
}) {
  const { rows, editingId, setEditingId, updateRow, removeRow, addProtocolPickerProduct, scaleRows } = products;
  const editorId = useId();
  const sectionRef = useRef(null);
  const tileRefs = useRef(new Map());
  const editing = rows.find((row) => row.added && row.productId === editingId) || null;
  const onTile = (row) => {
    if (row.added) setEditingId((id) => (id === row.productId ? null : row.productId));
    else updateRow(row.productId, { active: !row.active });
  };
  // Focus goes where the tech is next: back to the product's tile, or, with
  // the product removed, to "+ Other product".
  const closeEditor = () => {
    tileRefs.current.get(editing.productId)?.focus();
    setEditingId(null);
  };
  const removeEditing = () => {
    (search ? sectionRef : other.buttonRef).current?.focus();
    removeRow(editing.productId);
  };
  const addedEditorFor = (row, id) => (
    <AddedProductEditor
      key={row.productId} id={id} row={row} method={method} stickyPicks={stickyPicks} locked={locked} quickAmounts={quickAmounts}
      suggestedDose={suggestedDoseForRow(row, dosageCtx)} onChange={(patch) => updateRow(row.productId, patch, method)} onRemove={removeEditing} onDone={classic ? closeEditor : null}
    />
  );
  const amountRowFor = (row) => (
    <AmountRow
      key={row.productId} inLine={!classic} row={row} rate={rowRate(row, method)} quickAmounts={quickAmounts} suggestedDose={suggestedDoseForRow(row, dosageCtx)}
      onChange={(patch) => updateRow(row.productId, normalizeRowAmountPatch(row, patch, rowMethod(row, method)), method)}
    />
  );
  return (
    <section ref={sectionRef} tabIndex={-1} className="tech-visit-choice-section tech-focus-target">
      {/* The report flow folds the products back into one line. */}
      <ProductsHead search={search}>
        {classic && (
          <>
            <Button type="button" variant="primary" className="tech-visit-action" aria-pressed={editAmounts} onClick={onToggleEdit}>{editAmounts ? 'Done' : 'Edit'}</Button>
            {onCollapse && <Button type="button" variant="ghost" className="tech-visit-action" onClick={onCollapse}>Hide</Button>}
          </>
        )}
      </ProductsHead>
      <PickerProductPills pickerProducts={dosageCtx?.pickerProducts} rows={rows} locked={locked} onPick={(item) => addProtocolPickerProduct(item, method)} onCards={!classic && slidesProducts(dosageCtx)} />
      <ProductSizingControls rows={rows} dosageCtx={dosageCtx} />
      {classic ? <div className="tech-visit-tile-grid">
        {rows.map((row) => (
          <ProductTile
            key={row.productId} row={row} editorId={row === editing ? editorId : null} locked={locked} onClick={() => onTile(row)}
            tileRef={(node) => {
              if (node) tileRefs.current.set(row.productId, node);
              else tileRefs.current.delete(row.productId);
            }}
          />
        ))}
      </div> : slidesProducts(dosageCtx) ? <HouseMixLines request={request} materials={materials} products={products} method={method} dosageCtx={dosageCtx} stickyPicks={stickyPicks} locked={locked} quickAmounts={quickAmounts} /> : (
        <ProductList
          rows={rows} locked={locked} openId={editingId} onOpen={setEditingId} detail={plannedAmountText}
          onActive={(row, active) => updateRow(row.productId, { active })}
          editor={(row) => {
            if (row.added) return addedEditorFor(row);
            // An add-on's total follows its area and rate (AreaAddOnAmounts), so its line has no amount of its own.
            if (isChemicalAreaAddOnKey(row.lane)) return null;
            const tank = pestTankOf(rows, row);
            return tank ? <TankGallons tank={tank} rows={rows} locked={locked} onScale={scaleRows} /> : amountRowFor(row);
          }}
          // A tank line shows only its gallons, and an added product only its amount: the exact amount and rate are here. An added spray has its own switch.
          more={(row) => (pestTankOf(rows, row) || (row.added && !perGallonOf(row, rowMethod(row, method)) && rowRate(row, method).rateUnit) ? amountRowFor(row) : null)}
        />
      )}
      {taurusNote && <p className="tech-brief-warning" role="status">{taurusNote}</p>}
      {classic && (
        <>
          {editing && addedEditorFor(editing, editorId)}
          {editAmounts && rows.filter((row) => row.active).map(amountRowFor)}
        </>
      )}
      {!search && <OtherProductButton {...other} popover={popover} />}
    </section>
  );
}

// A product tile names what goes on the record: "Taurus SC — 4 fl oz". A
// tracked stock at zero shows on the tile; Complete holds for it when the
// server would refuse the amount against that stock (stockHolds).
function ProductTile({ tileRef, row, editorId, locked, onClick }) {
  const state = row.added
    ? { 'aria-expanded': !!editorId, 'aria-controls': editorId || undefined }
    : { 'aria-pressed': row.active };
  return (
    <ProductTileButton
      tileRef={tileRef}
      row={row}
      detail={rowAmountText(row)}
      off={!row.active}
      added={row.added}
      editing={!!editorId}
      ariaProps={state}
      disabled={locked}
      onClick={onClick}
    />
  );
}

// An added product: how much, in the units its measure allows, and how it
// went down. Fresh from the picker, the amount is the next thing to enter.
// `onDone`: only where the editor stands apart from the product's tile (a pretreatment): it names the product and closes itself.
function AddedProductEditor({ id, row, method, stickyPicks, locked, quickAmounts = false, suggestedDose = null, onChange, onRemove, onDone }) {
  const nameId = useId();
  const amountId = useId();
  const amountRef = useRef(null);
  // Only as the editor opens: typing must not move focus.
  useEffect(() => {
    if (!hasAmount(row)) amountRef.current?.focus();
  }, []);
  return (
    <div id={id} {...(onDone ? { role: 'group', 'aria-labelledby': nameId } : {})} className="tech-product-editor">
      {onDone && (
        <div className="tech-product-editor-head">
          <ProductPhotoById productId={row.productId} size={44} />
          <h4 id={nameId} className="tech-product-editor-name">{row.name}</h4>
          <span className="tech-visit-muted">{[categoryLabel(row.product), 'added by you'].filter(Boolean).join(' · ')}</span>
        </div>
      )}
      <SprayGallons row={row} method={rowMethod(row, method)} locked={locked} onChange={onChange} />
      <AmountEntry id={amountId} inputRef={amountRef} row={row} locked={locked} quickAmounts={quickAmounts} suggestedDose={suggestedDose} onChange={(patch) => onChange(typedOver(row, patch))} />
      <OverLabelMix row={row} method={rowMethod(row, method)} />
      <RowMethodPicker row={row} method={method} sticky={stickyPicks} locked={locked} onChange={onChange} />
      <div className="tech-product-editor-actions">
        <Button type="button" variant="ghost" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
        {onDone && <Button type="button" variant="primary" className="tech-visit-action tech-visit-primary" disabled={locked} onClick={onDone}>Done</Button>}
      </div>
    </div>
  );
}


// How an added product went down. A spray follows the visit's How until the
// tech picks another way; a product with its own catalog method (a bait, a
// granule) starts there. Picking the row's standard way puts it back on it.
// What a spray with no way picked goes down as: the visit's How, the way the
// note says (the report flow), or a spot treatment on a lane visit (its note
// is read for its record, not its sprays).
function followHint(row, sticky) {
  if (!sticky) return 'Same as the visit\'s How';
  // voice fill's sticky picks: the row still follows How until a way is picked
  if (sticky === 'how') return 'Same as the visit\'s How until you pick one';
  return row.lane ? 'Spot treatment until you pick another way' : 'Goes the way your note says until you pick one';
}

function RowMethodPicker({ row, method, sticky = false, locked, onChange }) {
  const labelId = useId();
  const current = rowMethod(row, method);
  const standard = rowMethod({ ...row, methodInput: null }, method);
  const laneWays = row.lane === 'palm' ? PALM_METHOD_CHOICES : LANE_METHOD_CHOICES;
  const ways = row.lane ? laneWays : ROW_METHOD_CHOICES;
  const choices = fittingChoices(laneWays, row.product, methodLineOf(row.lane), [row.catalogMethod, current], ways);
  const pick = (value) => onChange({
    // the tech's own pick, even when it is the row's standard way (voice fill never replaces it)
    methodPicked: true,
    methodInput: !sticky && value === standard ? null : value,
    // A rate typed for one method doesn't carry to another.
    ...(value !== current ? { rateInput: null } : {}),
  });
  return (
    <div>
      <span id={labelId} className="tech-product-editor-label">How</span>
      <div role="group" aria-labelledby={labelId} className="tech-visit-tile-grid">
        {choices.map((choice) => (
          <Chip disabled={locked} key={choice.value} label={choice.label} pressed={current === choice.value} onClick={() => pick(choice.value)} />
        ))}
      </div>
      {followsVisitMethod(row) && <p className="tech-visit-muted">{followHint(row, sticky)}</p>}
    </div>
  );
}

function PestsSection({ form, setField, locked }) {
  const [moreTapped, setShowMore] = useState(false);
  // A pest from the second row (a voice fill can pick one) keeps it open.
  const showMore = moreTapped || PEST_CHIPS_MORE.some((label) => form.pests.has(label));
  const toggle = (label) => setField('pests', toggleInSet(form.pests, label));
  return (
    <>
      <ChoiceSection
        title="Pests targeted"
        columns={3}
        action={!showMore && <Button type="button" variant="primary" className="tech-visit-action" onClick={() => setShowMore(true)}>More</Button>}
      >
        {(showMore ? [...PEST_CHIPS, ...PEST_CHIPS_MORE] : PEST_CHIPS).map((label) => (
          <Chip disabled={locked} key={label} label={label} pressed={form.pests.has(label)} onClick={() => toggle(label)} />
        ))}
      </ChoiceSection>
      {form.pests.has('Other') && (
        <Field label="Which pest?" className="tech-visit-field">
          <Input className="tech-visit-control" value={form.otherPest} onChange={(e) => setField('otherPest', e.target.value)} placeholder="e.g. palmetto bugs" />
        </Field>
      )}
    </>
  );
}

function MethodSection({ form, rows, setField, chooseMethod, locked }) {
  const needsLinearFt = rows.some((row) => row.active && rowMethod(row, form.method) === 'perimeter_spray');
  return (
    <>
      <ChoiceSection title="How">
        {METHOD_CHOICES.map((choice) => (
          <Chip disabled={locked} key={choice.value} label={choice.label} pressed={form.method === choice.value} onClick={() => chooseMethod(choice.value)} />
        ))}
      </ChoiceSection>
      {needsLinearFt && <ValueRow label="Linear ft sprayed" inputMode="decimal" min="0" step="any" value={form.linearFt} onChange={(e) => setField('linearFt', e.target.value)} />}
    </>
  );
}

// Photos are staged against the visit by the existing photo manager (opened
// over the sheet by the parent) and promoted into the service record at
// completion. Optional here.
function PhotosSection({ serviceId, request, photos, locked }) {
  const [count, setCount] = useState(null);
  // Only the latest read may set the count: a first read still in flight
  // when the manager closes must not land after the refreshed one.
  const readSequence = useRef(0);
  useEffect(() => {
    const sequence = ++readSequence.current;
    request(`/tech/services/${serviceId}/photos`)
      .then((data) => {
        if (sequence === readSequence.current) setCount(Array.isArray(data?.photos) ? data.photos.length : null);
      })
      // The count is a convenience; the photo manager reports its own errors.
      .catch(() => { if (sequence === readSequence.current) setCount(null); });
    return () => { readSequence.current += 1; };
  }, [request, serviceId, photos.version]);
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Photos</h3>
        <span className="tech-visit-muted">{count ? `${count} added` : 'Optional'}</span>
      </div>
      <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={photos.open} disabled={locked}>
        Photos
      </Button>
    </section>
  );
}

