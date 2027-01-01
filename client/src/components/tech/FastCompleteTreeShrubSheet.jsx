// client/src/components/tech/FastCompleteTreeShrubSheet.jsx
//
// Fast Complete for TREE & SHRUB program visits: the quick completion the
// owner asked for ("quick job, one screen"), sharing its frame, header, saved
// view, note, tip picker, amount entry, product picker and footer with the
// pest re-service sheet (FastCompleteParts.jsx) and its /complete submit
// (hooks/useFastCompleteSubmit.js).
//
// Nothing is assumed applied. This month's protocol products are SUGGESTION
// tiles, off until tapped; an amount fills only from what the server says was
// recorded last time (labeled "last time"), else it is blank and required.
// AI never guesses an amount. The "Search products" box in the Products
// section (one tap adds the row; "+ Other product" hands off to the full form
// when the catalog did not load) adds any other catalog product except an injection (the server redirects injections on a T&S
// visit: they belong to the palm injection flow). A product the server flags
// as an N/P fertilizer in the summer blackout shows a warning and remains
// selectable so the tech is never blocked from recording what was applied.
//
// The screen mirrors the lawn sheet (owner 2026-12-22: "way too many fields"):
//  1. the note, with the mic inside the box;
//  2. photos: Front beds and Palm or feature plant , Problem spot
//     (optional). They go in the body as completionPhotos, never through the
//     staged photo manager. "Analyze photos" is an optional, paid read
//     (assess-preview): it runs only on a tap, and shows what it flagged as
//     tiles the tech may reject. The signed preview rides the completion only while it still
//     describes the exact photos on the sheet; no read, or one that failed,
//     never holds Complete (the server reads the photos itself).
//     "Can’t take the photos?" lets a visit finish without them;
//  3. products: this month's protocol, then anything added from the search;
//  4. customer home, tip and wrap-up, as on lawn.
//
// Landscape condition, plant groups, areas treated, the palm block, the watch list, spray gallons,
// the bee status, the IRAC / FRAC tap and the NutriRoot basis are no longer
// asked. Nothing is sent in their place: irac_frac_logged goes as Yes only when
// the app itself ran the rotation check, NutriRoot always goes as "already
// applied" so the office still reviews it, and the rest stays not answered. The live-insect check shows only with an insect product on.
//
// Only the two photos (or the tech's word that they can't be taken) and
// data-integrity requirements (amounts, 13-0-13 bed area, in-flight dictation/photo loading) hold Complete. The body never
// carries treatments_completed (the server derives it from the products).
//
// Context, visit identity and the catalog come from GET
// /admin/dispatch/:id/tree-shrub/fast-context (404 {enabled:false} when the
// gate is off: this visit then needs the full form).
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import { bedFeedCountyLimitLine } from '../../lib/bed-feed-rate';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { CustomerContact } from './FastCompleteLawnSheet';
import useVisitPicks from './useVisitPicks';
import { ProductWarning, useProductWarnings, useWarned } from '../ProductWarnings';
import { CaptureButtons } from './VisitCapture';
import useVisitCapture from '../../hooks/useVisitCapture';
import VisitPhotoReview from './VisitPhotoReview';
import { GuidedQueueClearer, PhotoSlot, VisitPhotoIdentityContext, buildVisitPhotoIdentity, slotsToShow, usePhotoSlotState } from './FastCompletePhotoSlots';
import { defaultApplicationMethodForLine } from '../../lib/product-rate-prefill';
import {
  UNIT_CHOICES, amountText, hasAmount, measureUnit, productUnits, stockHolds,
} from '../../lib/fast-complete-products';
import { submittedAmount } from '../../lib/measure-units';
import { customerMessagesFromContext } from './CustomerMessages';
import { recordedDimension } from '../../lib/fast-complete-products';
import { WarningIcon } from './FastCompleteProductPicker';
import {
  AmountEntry, CLOSED_VISIT_STATUSES, Chip, FastCompleteFrame, OtherProductButton, RecoveredCompletion, refusalWithoutContext, submissionHolds, SavedView,
  SheetHeader, TimeOnSite, VisitBody, VisitNote, fittingChoices, methodLabel, toggleInSet, useDictationSources, useFastCompleteCloseGuard, useProductPicker,
  visitChangedSinceSchedule, detailsHandler, offersFullForm,
  SEND_LABEL,
} from './FastCompleteParts';
import VisitTipAndPost, { useTipAndPost } from './VisitTipAndPost';
import ProductList, { ProductNote, useOpenProduct } from './ProductList';
import ProductsHead from './ProductsHead';
import { CollectPayment } from './FastCompleteReport';
import { useCustomerFromNote } from './TalkVisitLines';
import { PestCheckSection, usePestCheck } from './FastCompleteTreeShrubPestCheck';
import { useStopPart } from './useStopPart';
import { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import { LAWN, TREE_SHRUB } from '../../lib/finish-with-pest';
import CloseoutExtras from './CloseoutExtras';
import { BaitVisitResults, StaysOpen, baitVisitsWait, useBothSubmissions, useBothVisits, useWrapUpService } from './FastCompleteBothVisits';
import { StopPages, StopSendFooter, firstPageOf, useLawnCatalog, useStopSheet } from './FastCompleteStopSheet';
import { CustomerRequestStrip, DrivewayProgressStrip, HandoffAndMessages, HotspotMemoryStrip, StagedSheetBody, customerRequestFromContext, fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, hotspotMemoryFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck } from './FastCompleteSpeedParts';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { rowsShowSpray } from '../../lib/spray-evidence';
import { withPestCheck } from '../../lib/tree-shrub-pest-check';
import { evaluateNeonicCap } from '../../lib/tree-shrub-neonic-cap';
import { isGranularPalmFertilizer, suggestedTreeShrubDose } from '../../lib/fast-complete-dosage';
import { inUsageUnit, spotAmountText } from '../../lib/lawn-sheet-rows';
import { atSprayedGallons, sprayAsk, tankRateOf } from '../../lib/spray-gallons';
import SprayGallons from './SprayGallons';
import { gallonsRecord, gallonsShown } from '../../lib/amount-gallons';
import { SqftTreated } from './LawnProductTabs';
import { bedRate, bedSqftBox, stampedBed, workedBed } from '../../lib/bed-feed-entry';
import { asksSqft, entryRecord, isTypedOver, mixOn } from '../../lib/lawn-spray-entry';
import FERTILIZER_EVIDENCE from '../../../../shared/tree-shrub-fertilizer-evidence.json';
import { Button, Input, ActionFeedback, cn } from '../ui';
import '../../styles/tech-workflow.css';
import { useDraftRows, useDraftState } from '../../hooks/useSheetDraft';
import { reentryProductsOf } from '../../lib/fast-complete-wrap-up';

const NP_BLACKOUT_TEXT = 'N/P blackout warning (Jun 1–Sep 30), recorded on visit';
// The server's jointMosquitoAccount flag: this account also has mosquito service
// (the T&S protocol asks for a scale / sooty mold / mite check at every visit).
const JOINT_MOSQUITO_NOTICE = 'This account also has mosquito service. Check for scale, sooty mold and mites; photo any find.';

// A server boolean flag: only a literal true counts.
const flagFrom = (data, key) => data?.[key] === true;

// How a product went down. Foliar spray is the T&S default; the other two are
// chips on an added product. None of them asks for a measured area.
const METHOD_CHOICES = [
  { value: 'foliar_spray', label: 'Foliar spray' },
  { value: 'soil_drench', label: 'Soil drench' },
  { value: 'granular_broadcast', label: 'Granular' },
];
const DEFAULT_METHOD = 'foliar_spray';
// The four customer-text flags the sheet posts while the Wrap-up is off.
const CUSTOMER_TEXT_FLAGS = { sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' };

// The shots, as the lawn sheet lays them out, all optional (owner 2026-12-24); `required` marks the two the photo review reads. The
// keys are the server's (config/tree-shrub-photo-slots.js), so last visit's
// photo still shows beside the same shot.
const PHOTO_SLOTS = [
  { key: 'front_beds', label: 'Front beds', required: true, caption: 'Whole front bed line, same spot as last time.' },
  { key: 'whole_palm', label: 'Palm or feature plant', required: true, caption: 'A palm top to bottom, or another tree or shrub.' },
  { key: 'leaf_close_up', label: 'Problem spot', required: false, caption: 'Only when something looks wrong.' },
  // No longer asked for: shown only for a photo already saved on the phone
  // before 2026-12-22, so an unfinished visit never loses it.
  { key: 'back_landscape', label: 'Back or side landscape', retired: true, caption: 'Taken earlier on this visit.' },
  { key: 'oldest_fronds', label: 'Oldest fronds', retired: true, caption: 'Taken earlier on this visit.' },
];
const REQUIRED_SLOTS = PHOTO_SLOTS.filter((slot) => slot.required);
const SLOT_KEYS = new Set(PHOTO_SLOTS.map((slot) => slot.key));

// Last visit's photo per slot, as the server signed it: only a known slot with
// an http(s) URL is kept, so anything odd simply shows nothing.
function lastPhotosFrom(value) {
  const out = {};
  if (!value || typeof value !== 'object') return out;
  for (const [key, photo] of Object.entries(value)) {
    if (SLOT_KEYS.has(key) && typeof photo?.url === 'string' && /^https?:\/\//i.test(photo.url)) {
      out[key] = { url: photo.url, takenAt: typeof photo.takenAt === 'string' ? photo.takenAt : null };
    }
  }
  return out;
}

// The palm count last recorded at this property: a starting point for the palm
// fertilizer dose, never sent by itself.
function lastPalmsFrom(data) {
  const count = Number(data?.lastPalms?.count);
  if (!Number.isInteger(count) || count < 0) return null;
  const large = data.lastPalms.large == null ? null : Number(data.lastPalms.large);
  return { count, large: Number.isInteger(large) && large >= 0 ? large : null };
}

const flagsOf = (product) => product?.tsFlags || {};

// The app can only rotation-check a product that carries a resistance group;
// one with none (a horticultural oil) gets the tech's own IRAC / FRAC tap, as
// does every product when the server could not read the application history.
const RESISTANCE_GROUP_FIELDS = ['irac_group', 'frac_group', 'hrac_group', 'hrac_group_secondary', 'moa_group'];
const appCanRotationCheck = (product) => RESISTANCE_GROUP_FIELDS.some((field) => String(product?.[field] ?? '').trim());
const needsManualIrac = (rows, ctx) => rows.some((row) => row.active && flagsOf(row.product).needsIracFrac
  && (ctx.warningsUnavailable || !appCanRotationCheck(row.product)));

// What the server called its decision, in the words its decisions list takes
// (monitor | confirmed | hidden | edit).
function decisionAction(action) {
  if (action === 'confirm') return 'confirmed';
  if (action === 'hide') return 'hidden';
  return ['monitor', 'confirmed', 'hidden', 'edit'].includes(action) ? action : 'monitor';
}

// A product on the sheet. `last` is the amount the server says was recorded
// last time: the only thing an amount ever starts from, in the unit it was
// recorded in. Anything else leaves it blank for the tech.
// The 13-0-13 bed fertilizer is held to the county cap of 0.75 lb per 100 sq ft (7.5 lb per 1,000), which the server can only
// judge from the treated area. Its row carries the bed square feet, prefilled from the property's recorded bed area and
// editable, and cannot be sent without one.
const needsBedArea = (product) => /\b13-0-13\b/.test(String(product?.name || ''));

function productRow(product, { method, last = null, added = false, bedSqft = null, bedSqftEstimated = false, heldReason = '' }) {
  const flags = flagsOf(product);
  const own = productUnits(product, { method });
  // The 13-0-13 amount starts blank (its dose follows the treated square feet, not last time's bag).
  const seedFrom = needsBedArea(product) ? null : last;
  const lastAmount = Number(seedFrom?.totalAmount);
  const lastDimension = recordedDimension(seedFrom?.amountUnit, own.dimension);
  let dimension = own.dimension;
  let seeded = { amount: '', unit: own.unit };
  if (lastDimension && lastAmount > 0) {
    dimension = lastDimension;
    seeded = { amount: lastAmount, unit: measureUnit(seedFrom.amountUnit, lastDimension) };
  }
  return {
    product,
    productId: product.id,
    name: product.name,
    method,
    added,
    active: false,
    npBlackout: !!flags.npBlackout,
    heldReason,
    dimension,
    totalAmount: seeded.amount,
    amountUnit: seeded.unit,
    fromLast: seeded.amount !== '',
    ...(needsBedArea(product) ? { needsArea: true, areaValue: positiveOrNull(bedSqft) ? String(positiveOrNull(bedSqft)) : '', areaEstimated: bedSqftEstimated } : {}),
  };
}

const hasBedArea = (row) => !row.needsArea || Number(row.areaValue) > 0;

// A product the server held back as this month's suggestion can still be added by hand. The sheet never refuses it; it says why it
// was held. Only a held 13-0-13 is promised an office review (its history check at closeout rings the office). Palm feed timing is a
// note, not a stop, and says so (owner 2026-12-25: "dont block techs"). Any other held product gets the reason alone.
const heldLine = (row, holds) => {
  const hold = holds.find((item) => item.name === row.name);
  const reason = String(row.heldReason || hold?.reason || '').replace(/\.\s*$/, '');
  if (!reason) return null;
  if (hold && /\bpalm\b/i.test(row.name)) return `${reason}. You can still use it.`;
  return row.needsArea ? `Held: ${reason}. It will be recorded and the office will review it.` : `Held: ${reason}.`;
};

// The non-blocking county-limit line for an applied 13-0-13 row: the higher of the entered rate (none on this sheet) and the
// amount over the treated square feet, the same reading the full form and the server use. null when it cannot be read or is fine.
const bedFeedLine = (row) => (row.needsArea && row.active ? bedFeedCountyLimitLine(row.name, bedRate(row, row.bedSqft)) : null);

// A catalog product's method on this line: foliar spray unless it is a
// granule or a drench.
function catalogMethod(product) {
  const resolved = defaultApplicationMethodForLine(product, 'tree_shrub');
  return METHOD_CHOICES.some((choice) => choice.value === resolved) ? resolved : DEFAULT_METHOD;
}

// The method the server names for a month product; one that would need a
// measured area (a perimeter spray) is never taken.
function monthMethod(method, product) {
  const value = String(method || '').trim();
  if (!value) return catalogMethod(product);
  return value === 'perimeter_spray' ? DEFAULT_METHOD : value;
}

// Why the live context can't be completed here, or '' when it can.
function blockedReasonFor(data, service) {
  const visit = data?.service || {};
  if (visitChangedSinceSchedule(visit, service)) return 'This visit changed since your schedule loaded. Close and reopen it from the schedule.';
  if (CLOSED_VISIT_STATUSES.has(String(visit.status || ''))) return `This visit is already ${visit.status}. Close and reopen it from the schedule.`;
  if (data?.eligible !== true) return 'This visit needs the full form.';
  return '';
}

// Last time's actual amount per product, from the last visit's recorded rows.
function lastAmountsOf(lastVisit) {
  const amounts = {};
  for (const p of Array.isArray(lastVisit?.products) ? lastVisit.products : []) {
    if (p?.productId != null && Number(p.totalAmount) > 0 && p.amountUnit) {
      amounts[String(p.productId)] = { totalAmount: p.totalAmount, amountUnit: p.amountUnit };
    }
  }
  return amounts;
}

// The server sends warnings as facts; the sheet says them in one line.
// Never a block: the app ran the check so the tech doesn't have to.
function warningText(warning) {
  const applied = warning.appliedProductName ? ` (${warning.appliedProductName})` : '';
  if (warning.type === 'rotation') {
    return `${warning.group} went down ${warning.daysAgo} days ago${applied}. Rotate to another group if you can.`;
  }
  if (warning.type === 'palm_fertilizer_spacing') {
    return `Palm fertilizer went down ${warning.daysAgo} days ago${applied}. Keep it about 3 months apart.`;
  }
  return '';
}

// The month's rows: this month's products the catalog still has (never an injection). One with last time's amount
// starts on (owner 2026-12-27). One with no amount, a warning, an N/P blackout or no room under the yearly cap starts
// off, for the tech to tap; so does every one when the history behind those warnings could not be read.
function monthRows(data, products, lastVisit) {
  const byId = new Map(products.map((product) => [String(product.id), product]));
  const lastAmounts = lastAmountsOf(lastVisit);
  const warned = new Set(normalizedContextWarnings(data).map((warning) => String(warning.productId)));
  const startsOn = (row) => row.fromLast && !row.npBlackout && !warned.has(String(row.productId)) && data.warningsUnavailable !== true && data.neonicCap?.available !== false
    && evaluateNeonicCap(data.neonicCap, [...rows, { ...row, active: true }]).holds.length === 0;
  const seen = new Set();
  const rows = [];
  for (const month of Array.isArray(data?.monthProducts) ? data.monthProducts : []) {
    const id = String(month?.productId);
    const product = byId.get(id);
    if (!product || seen.has(id)) continue;
    seen.add(id);
    const row = productRow(product, { method: monthMethod(month.method, product), last: month.lastAmount || lastAmounts[id] || null, bedSqft: data?.bedSqft, bedSqftEstimated: data?.bedSqftEstimated });
    rows.push({ ...row, active: startsOn(row) });
  }
  return rows;
}

// Reasons that are a failed read, not this visit's eligibility: a retry fixes them.
const RETRYABLE_REASONS = new Set(['catalog_unavailable', 'profile_unavailable']);

const objectOrNull = (value) => (value && typeof value === 'object' ? value : null);
const positiveOrNull = (value) => (Number(value) > 0 ? Number(value) : null);

const monthHoldsFrom = (data) => (Array.isArray(data?.monthProductHolds) ? data.monthProductHolds : []).filter((hold) => hold?.name && hold?.reason);

function normalizedContextWarnings(data) {
  return (Array.isArray(data?.warnings) ? data.warnings : [])
    .filter(Boolean)
    .map((warning) => ({ ...warning, message: warningText(warning) }))
    .filter((warning) => warning.message);
}

function contextFrom(data, service) {
  if (data?.eligible !== true && RETRYABLE_REASONS.has(data?.reason)) {
    return { ...EMPTY_CONTEXT, loading: false, loadError: 'Couldn’t load this visit’s products. Try again.' };
  }
  // An injection never goes on this sheet (the server blocks it).
  const products = (Array.isArray(data?.products) ? data.products : []).filter((product) => product && !flagsOf(product).injection);
  const lastVisit = objectOrNull(data?.lastVisit) || {};
  return {
    loading: false,
    loadError: '',
    blockedReason: blockedReasonFor(data, service),
    visit: data?.service || {},
    bedSqft: positiveOrNull(data?.bedSqft),
    // Month suggestions the server held back (2 in 12 months, under 5 months apart, ...): { name, reason }.
    monthProductHolds: monthHoldsFrom(data),
    products,
    rows: monthRows(data, products, lastVisit),
    lastVisit,
    fastCompletePhase1: fastCompletePhase1FromContext(data),
    lastTechHandoff: handoffFromContext(data),
    customerMessages: customerMessagesFromContext(data),
    hotspotMemory: hotspotMemoryFromContext(data),
    customerRequest: customerRequestFromContext(data),
    fieldFindingContext: fieldFindingContextFromContext(data),
    undoSend: undoSendFromContext(data),
    ...treatmentAddonsContextFrom(data),
    lastPalms: lastPalmsFrom(data),
    lastVisitPhotos: lastPhotosFrom(data?.lastVisitPhotos),
    warnings: normalizedContextWarnings(data),
    warningsUnavailable: flagFrom(data, 'warningsUnavailable'),
    // The account reminders listed above the note: neutral text, never an alert.
    reminders: [JOINT_MOSQUITO_NOTICE].filter(() => flagFrom(data, 'jointMosquitoAccount')),
    visitIdentity: recapVisitIdentity(data?.service),
    pestCheck: objectOrNull(data?.pestCheck),
    neonicCap: objectOrNull(data?.neonicCap),
    awayWatch: objectOrNull(data?.awayWatch),
    // The Wrap-up section is on when the server says so.
    wrapUp: data?.wrapUp === true,
    // Owner 2026-10-20: /complete takes this visit's stock below zero instead of refusing,
    // so no product at 0 in stock holds the sheet. The server says so with `stockAdvisory: true`.
    stockAdvisory: data?.stockAdvisory === true,
  };
}

const EMPTY_CONTEXT = {
  loading: true, loadError: '', blockedReason: '', rows: [], products: [], warnings: [], warningsUnavailable: false, bedSqft: null, monthProductHolds: [], pestCheck: null, neonicCap: null, awayWatch: null, wrapUp: false, fastCompletePhase1: false, stockAdvisory: false,
  visitIdentity: null, visit: null, lastVisit: {}, lastPalms: null, lastVisitPhotos: {},
};

export function useTreeShrubContext({ base, request, service }) {
  const [ctx, setCtx] = useState(EMPTY_CONTEXT);
  // Bumped by Try again: the same read, run once more.
  const [attempt, setAttempt] = useState(0);
  const reads = !!service;
  useEffect(() => {
    if (!reads) return undefined;
    let active = true;
    setCtx(EMPTY_CONTEXT);
    request(`${base}/tree-shrub/fast-context`)
      .then((data) => { if (active) setCtx({ ...contextFrom(data, service), palmSizes: data?.palmSizes, bedSqftEstimated: data?.bedSqftEstimated }); })
      .catch((err) => {
        if (!active) return;
        // 404 {enabled:false}: the gate is off for this visit.
        if (err?.status === 404) setCtx((prev) => ({ ...prev, loading: false, blockedReason: 'This visit needs the full form.' }));
        else setCtx((prev) => ({ ...prev, loading: false, loadError: err?.message || 'Failed to load this visit' }));
      });
    return () => { active = false; };
  }, [reads, base, request, attempt, service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // The stock on hand the server has now, for a product restocked while the
  // sheet is open; nothing else is re-read. Resolves to the fresh rows by id.
  const refreshStock = useCallback(async () => {
    const data = await request(`${base}/tree-shrub/fast-context`);
    return new Map((Array.isArray(data?.products) ? data.products : []).map((product) => [String(product.id), product]));
  }, [base, request]);
  return { ...ctx, retry, refreshStock };
}

const gallonRateOf = (row, visitId) => (row.method === 'granular_broadcast' || row.needsArea ? null
  : tankRateOf(row.product, { visitId, serviceLine: 'tree_shrub', method: row.method, dimension: row.dimension }));

// Snapshot and palm feed open on this home's amount and follow its palms until the tech types one. 13-0-13's is the county's most, so
// it stays a tap.
function atHomeDose(row, dose) {
  if (!dose || row.needsArea || row.amountTyped || row.dimension !== 'weight') return { ...row, dose };
  return { ...row, dose, totalAmount: dose.amount, amountUnit: dose.unit, fromLast: false, homeSized: true };
}

// The row a product the tech adds starts as.
const addedRow = (product, ctx, lastAmounts) => productRow(product, {
  method: catalogMethod(product), last: lastAmounts[String(product.id)] || null, added: true, bedSqft: ctx.bedSqft, bedSqftEstimated: ctx.bedSqftEstimated,
  heldReason: ctx.monthProductHolds.find((item) => item.name === product.name)?.reason || flagsOf(product).nutriRootHoldReason || '',
});

// What a tap or a keystroke changes on a row. A month product can start on, so a row that is on says nothing by itself.
const enteredOn = (rows) => JSON.stringify(rows.map((row) => [row.productId, row.active, row.totalAmount, row.amountUnit, row.method, row.areaValue]));

// The tech's own taps on the sheet's products. One product, one row.
function useProductRows(ctx, form) {
  const lastAmounts = useMemo(() => lastAmountsOf(ctx.lastVisit), [ctx.lastVisit]);
  const [rows, setRows] = useDraftRows('rows', ctx.rows, { products: ctx.products, build: (product) => addedRow(product, ctx, lastAmounts) });
  const updateRow = useCallback((productId, patch) => {
    setRows((prev) => prev.map((row) => {
      if (row.productId !== productId) return row;
      // An amount the tech changed is no longer last time's, nor this home's.
      const next = { ...row, ...('totalAmount' in patch || 'amountUnit' in patch ? { fromLast: false, amountTyped: true } : {}), ...patch };
      return row.needsArea ? stampedBed(row, { ...next, ...('totalAmount' in patch && { amountEntered: patch.totalAmount !== '', amountCarried: !!patch.amountCarried }) }) : next;
    }));
  }, []);
  const addProduct = useCallback((product) => {
    const flags = flagsOf(product);
    setRows((prev) => (prev.some((row) => row.productId === product.id) ? prev.map((row) => (row.productId === product.id ? { ...row, active: row.active || !flags.nutriRootHoldReason } : row)) : [
      ...prev,
      {
        ...addedRow(product, ctx, lastAmounts),
        // An interval/history or N/P blackout warning is advisory for an
        // application the tech is already recording, so selecting the catalog
        // result opens its editor. NutriRoot's ordinance/evidence notice still
        // starts on the tile so the tech sees its basis guidance before tapping.
        active: !flags.nutriRootHoldReason,
      },
    ]));
  }, [lastAmounts, ctx]);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  useVisitPicks(ctx.visit?.id, 'tree_shrub', ctx.products, rows, addProduct, removeRow);
  // A fresh stock read changes each row's stock on hand, nothing the tech set.
  const applyStock = useCallback((fresh) => {
    setRows((prev) => prev.map((row) => {
      const latest = fresh.get(String(row.productId));
      return latest ? { ...row, product: { ...row.product, inventory_on_hand: latest.inventory_on_hand, inventory_unit: latest.inventory_unit } } : row;
    }));
  }, []);
  // A spray kept by the gallon is entered in gallons (owner 2026-12-26); any other keeps its amount box.
  const visitId = ctx.visit?.id;
  const { palmCount, palmLarge } = form;
  const { bedSqft, bedSqftEstimated, lastPalms, palmSizes } = ctx;
  const shown = useMemo(() => rows.map((row) => (row.needsArea ? { ...workedBed(row, bedSqft), bedSqft } : row)).map((row) => atHomeDose(
    atSprayedGallons({ ...row, gallonRate: gallonRateOf(row, visitId) }),
    suggestedTreeShrubDose(row, { bedSqft, bedSqftEstimated, palmCount, palmLarge, lastPalms, palmSizes }),
  )), [rows, visitId, bedSqft, bedSqftEstimated, palmCount, palmLarge, lastPalms, palmSizes]);
  return { rows: shown, edited: enteredOn(rows) !== enteredOn(ctx.rows), updateRow, addProduct, removeRow, applyStock };
}

const sameSet = (analyzed, photos) => analyzed.length === photos.length && analyzed.every((data, index) => data === photos[index].data);

// The active products whose stock shows 0 for the unit they were measured in, split by what the server does about it:
// `hold` is the first one that holds Complete, `notices` lists each one the sheet only names. With
// the context's `stockAdvisory` (the server sends it on a tree & shrub visit) /complete takes the stock below zero and
// records the shortfall, so nothing holds and every such product is named.
function stockState(rows, ctx) {
  const out = rows.filter((row) => row.active && stockHolds(row.product, submittedAmount(row.totalAmount, row.amountUnit).amountUnit));
  return ctx.stockAdvisory ? { hold: undefined, notices: out } : { hold: out[0], notices: [] };
}

function distinctPhotoCount(photos) {
  const unique = new Set();
  for (const photo of photos || []) {
    if (photo?.data) unique.add(photo.data);
  }
  return unique.size;
}

function awayWatchPhotoMissingReason(awayWatch, photos) {
  const required = Number(awayWatch?.requiredPhotos) || 0;
  if (!(required > 0)) return '';
  const credited = (Number(awayWatch?.stagedPhotoCount) || 0) + distinctPhotoCount(photos);
  if (credited >= required) return '';
  return `Away Watch visit: add at least ${required} distinct photos of the outside of the home (${credited} of ${required} added).`;
}

const hasRequiredPhotos = (photos) => REQUIRED_SLOTS.every((slot) => photos.some((photo) => photo.slotKey === slot.key));

function missingRequirement({ rows, photos, photoBusy, ctx, dictationPending }) {
  const active = rows.filter((row) => row.active);
  const outOfStock = stockState(rows, ctx).hold;
  const missingAmount = active.find((row) => !hasAmount(row));
  const missingArea = active.find((row) => !hasBedArea(row));
  const awayWatchMissing = awayWatchPhotoMissingReason(ctx.awayWatch, photos);
  const [, reason = ''] = [
    // A recorded clip still being taken or transcribed would miss the save.
    [dictationPending, 'Finish dictating before you complete.'],
    [photoBusy, 'Wait for the photo to finish loading.'],
    [awayWatchMissing, awayWatchMissing],
    [outOfStock, outOfStock && `${outOfStock.name} shows 0 in stock. Update inventory, then tap Check stock.`],
    [missingAmount, missingAmount && sprayAsk(missingAmount)],
    [missingArea, missingArea && `Enter the treated square feet for ${missingArea.name}.`],
  ].find(([missing]) => missing) || [];
  return reason;
}

// `warned`: the product warnings to show (ProductWarnings.jsx). The live-insect answer still to give is not one of them.
function closeoutWarnings({ rows, pestCheck, neonicCap, warned }) {
  const warnings = [];
  if (rows.some((row) => row.active && row.npBlackout)) warnings.push(...warned([NP_BLACKOUT_TEXT]));
  if (pestCheck.evaluation.blockMessage) warnings.push(pestCheck.evaluation.blockMessage);
  warnings.push(...warned((neonicCap.holds || []).filter(Boolean)));
  return [...new Set(warnings)];
}

// The palm counts typed for a palm fertilizer's dose (office-only facts), only
// while that product is on the visit. Digits only; empty stays absent.
function palmValues(form, active) {
  if (!active.some(isGranularPalmFertilizer)) return {};
  return {
    ...(form.palmCount ? { palm_count_total: form.palmCount } : {}),
    ...(form.palmLarge ? { palm_count_large: form.palmLarge } : {}),
  };
}

function structuredFindingsValues({ form, active, ctx }) {
  const irac = active.some((row) => flagsOf(row.product).needsIracFrac);
  return {
    // Yes only when the app ran the rotation check itself; a check it could not
    // run is left unanswered, never claimed.
    ...(irac && !needsManualIrac(active, ctx) ? { irac_frac_logged: 'Yes' } : {}),
    // The tech is not asked for a basis: a recorded NutriRoot was applied, and
    // this answer is the one that sends it to the office for review.
    ...(active.some((row) => flagsOf(row.product).nutriRoot) ? { nutriroot_application_basis: FERTILIZER_EVIDENCE.nutriRoot.alreadyAppliedBasis } : {}),
    ...palmValues(form, active),
  };
}

function bedAreaSent(row) {
  if (!row.needsArea) return {};
  const entry = entryRecord(row);
  return { areaValue: Number(row.areaValue), areaUnit: 'sqft', ...(entry ? { sprayEntry: entry } : {}) };
}

function completionBody({ form, rows, photos, preview, previewCurrent, ctx, tipFields, customerText }) {
  const active = rows.filter((row) => row.active);
  const result = previewCurrent ? preview.result : null;
  return {
    visitOutcome: 'completed',
    ...(ctx.visitIdentity ? { expectedVisit: ctx.visitIdentity } : {}),
    products: active.map((row) => {
      const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
      // The treated square feet (numeric, in sq ft) let the server hold a 13-0-13 row to the county cap.
      return { productId: row.productId, applicationMethod: row.method, totalAmount, amountUnit, applicationArea: '', targets: [], ...(row.gallonRate ? gallonsRecord(row, row.gallonRate) : {}), ...bedAreaSent(row) };
    }),
    structuredFindings: {
      type: 'tree_shrub',
      values: structuredFindingsValues({ form, active, ctx }),
    },
    completionPhotos: photos.map((photo, index) => ({
      data: photo.data,
      name: photo.name || `service-photo-${index + 1}.jpg`,
      photoType: 'after',
      sortOrder: index,
      capturedAt: photo.capturedAt || null,
      // The slot the shot was taken for; the server keeps it only if it is one
      // it knows, and shows it beside the same slot on the next visit.
      slot: photo.slotKey,
    })),
    // Only a preview of THIS photo set: its signature pins the exact photos.
    ...(result?.signs && result.signature ? {
      treeShrubReview: {
        signs: result.signs,
        observations: result.observations || '',
        scoredCount: result.scoredCount,
        signature: result.signature,
        // GATE_TS_LIGHTING: the signed light read, echoed back as received (absent while dark).
        ...(result.photoLights && result.lightSignature ? { photoLights: result.photoLights, lightSignature: result.lightSignature } : {}),
        decisions: (result.findings || []).map((finding) => ({
          key: finding.key,
          action: preview.rejected.has(finding.key) ? 'hidden' : decisionAction(finding.defaultAction),
          detail: finding.detail,
        })),
      },
    } : {}),
    technicianNotes: form.note.trim(),
    // Who was home, as the pest and lawn sheets send it (the same field, the same values).
    customerInteraction: form.customerHome,
    ...tipFields,
    // Same as the full form (owner ruling): the completion text, the review
    // ask and the pay link go out the way they do from there. The Wrap-up
    // section's choices stand in for these four.
    ...customerText,
  };
}

// The visit's context, as a stop's sheet reads each of its visits (useBothVisits): none for a visit that is not there.
const useSheetContext = (service, request) => useTreeShrubContext({ base: `/admin/dispatch/${service?.id}`, request, service });

// `collectOnSheet`: the saved view offers Take payment now (CollectPayment), as on
// the lawn sheet: for a page that opens no payment prompt of its own (Today).
export default function FastCompleteTreeShrubSheet({ service, request, operatorId, onClose, onCompleted, onFullForm, onViewDetails, suspended = false, collectOnSheet = false }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const sheetSuspended = suspended || paymentOpen;
  const dialogRef = useModalFocus(!sheetSuspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  // `service.alsoFinish`: the same stop's lawn visit, on its own page of this sheet (owner 2027-01-01).
  const both = useBothVisits({ service, request, operatorId, useContext: useSheetContext });
  const { ctx } = both;
  const lawnCatalog = useLawnCatalog(!!service?.alsoFinish?.some(({ typedType }) => typedType === LAWN), request);
  const submission = useBothSubmissions(both, useFastCompleteSubmit({
    base, request: both.send, serviceId: service?.id, operatorId, invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine: 'tree_shrub', stageLoading: stageWaitingForContext(ctx, service),
  }));
  // The lawn's treatment zone tracer opens over the sheet, which is inert meanwhile.
  const [overlay, setOverlay] = useState(null);
  const { submitting, done } = submission;
  // A recorded dictation clip is still being taken or transcribed. The full
  // form is another page and carries nothing over, so Full form and "+ Other
  // product" wait for it, like Complete.
  const [dictationPending, setDictationPending] = useState(false);
  // The Wrap-up's submit-time check of the review send time is reading: the sheet is locked like a submit.
  const [wrapChecking, setWrapChecking] = useState(false);

  // Any dismissal the schedule may be stale for asks the parent to refresh: a
  // sheet blocked on a stale or changed visit, or an attempt whose outcome is
  // unknown or refused (it may have saved).
  const closeNow = useCallback(() => {
    if (submitting || wrapChecking) return;
    // The completion response rides along: admin Dispatch reads its invoice
    // fields to stage the payment handoff (the technician page ignores it).
    if (done) onCompleted?.(done.response || null);
    else onClose?.(ctx.blockedReason || submission.failure ? { refresh: true } : undefined);
  }, [submitting, wrapChecking, done, ctx.blockedReason, submission.failure, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: submitting || wrapChecking,
    skipWhen: [done, ctx.blockedReason, submission.failure, submission.unverified, submission.refusal, submission.staged, ctx.loading, ctx.loadError],
    onClose: closeNow,
  });
  closeRef.current = close;
  // Nothing is editable while a save is in flight, unresolved or refused for
  // good; the full form can't resume a /complete attempt.
  const locked = submissionHolds(submission) || wrapChecking;

  return (
    <FastCompleteFrame isMobile={isMobile} details={{ open: detailsHandler(ctx, onViewDetails, done), disabled: locked || dictationPending }} dialogRef={dialogRef} titleId={titleId} onDismiss={close} suspended={sheetSuspended} dialogClassName="tech-lawn-sheet" hiddenProps={overlay ? { 'aria-hidden': true, inert: '' } : undefined} overlay={overlay} {...frameProps} draft={{ service, operatorId, submission }}>
      <SheetHeader titleId={titleId} service={service} visit={ctx.visit} done={!!done} locked={locked} dictationPending={dictationPending} submitting={submitting || wrapChecking} onFullForm={onFullForm} fullFormOffered={offersFullForm(ctx)} onClose={close} bodyContact />
      <SheetBody service={service} operatorId={operatorId} request={request} ctx={ctx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={setDictationPending} onCompleted={onCompleted} onFullForm={onFullForm} isMobile={isMobile} lawnCatalog={lawnCatalog} onOverlay={setOverlay} onWrapChecking={setWrapChecking} collectOnSheet={collectOnSheet} onPaymentOpen={setPaymentOpen} />
    </FastCompleteFrame>
  );
}

function SheetBody({ service, operatorId, request, ctx, submission, locked, dictationPending, onDictationPending, onCompleted, onFullForm, isMobile, lawnCatalog, onOverlay, onWrapChecking, collectOnSheet, onPaymentOpen }) {
  const visitIdentity = useMemo(() => buildVisitPhotoIdentity(service, ctx, operatorId), [service, ctx, operatorId]);
  if (submission.done) {
    return (
      <SavedView stay={baitVisitsWait(submission.baits)} collects={collectOnSheet} service={service} notice={submission.done.notice} response={submission.done.response} onCompleted={() => onCompleted?.(submission.done.response || null)}>
        <GuidedQueueClearer serviceId={service?.id} response={submission.done.response} />
        {collectOnSheet && <CollectPayment result={submission.done.response} service={service} onPaymentOpen={onPaymentOpen} />}
        <BaitVisitResults baits={submission.baits} onPaymentOpen={onPaymentOpen} />
      </SavedView>
    );
  }
  if (submission.recovering) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Checking for an unfinished completion…</ActionFeedback>;
  if (submission.restored) return <RecoveredCompletion submission={submission} />;
  const refusal = refusalWithoutContext(submission, ctx);
  if (refusal) return refusal;
  if (ctx.loading) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Loading…</ActionFeedback>;
  const stop = ctx.loadError || ctx.blockedReason;
  if (ctx.loadError) {
    return (
      <div className="tech-visit-body">
        <ActionFeedback error className="tech-visit-feedback tech-visit-loading">{ctx.loadError}</ActionFeedback>
        <div className="tech-visit-actions">
          <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Retry</Button>
        </div>
      </div>
    );
  }
  if (stop) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">{stop}</ActionFeedback>;
  return (
    <VisitPhotoIdentityContext.Provider value={visitIdentity}>
      <StagedSheetBody submission={submission} driveway={service?.driveway} ctx={ctx}>
        <DrivewayProgressStrip driveway={service?.driveway} />
        <TreeShrubForm service={service} operatorId={operatorId} lawnCatalog={lawnCatalog} onOverlay={onOverlay} request={request} tipRequest={request} ctx={ctx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} onFullForm={onFullForm} isMobile={isMobile} onWrapChecking={onWrapChecking} />
      </StagedSheetBody>
    </VisitPhotoIdentityContext.Provider>
  );
}

// "Update inventory, then tap Check stock": the tech re-reads the stock here instead of closing the sheet and losing the photos and note.
function useStockCheck({ rows, ctx, products, locked }) {
  const { hold: short } = stockState(rows, ctx);
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    try {
      products.applyStock(await ctx.refreshStock());
    } catch {
      // The hold stays; the tech can check again.
    }
    setChecking(false);
  };
  const button = short && !locked && (
    <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={checking} onClick={check}>Check stock</Button>
  );
  return { short: !!short, button };
}

const FIRST_PAGE = firstPageOf(TREE_SHRUB);

// The visit's own sheet: the customer, the note, the pages and the button.
function TreeShrubVisit({ service, request, ctx, phase1, locked, dictationPending, submission, form, setField, appendNote, dictating, sheet, work, wrapUp, tipAndPost, warnings, previewGuard, picker, stock, held, submit }) {
  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps} contact={<CustomerContact service={service} visit={ctx.visit} request={request} />}>
        {wrapUp.enabled && <TimeOnSite since={service?.onSiteAt} />}
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={phase1} ctx={ctx} />
          <HotspotMemoryStrip enabled={phase1} hotspots={ctx.hotspotMemory} />
          <CustomerRequestStrip enabled={phase1} request={ctx.customerRequest} />
          {ctx.reminders.map((text) => <p key={text} className="tech-visit-muted" role="status">{text}</p>)}
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={appendNote} onDictationPending={dictating.note} serviceId={service?.id} locked={locked} micInside />
          <VisitPhotoReview visit={service} locked={locked} />
          <StopPages sheet={sheet} own={work} locked={locked} disabled={locked || dictationPending} />
          {!sheet.at.next && (
            <>
              <StaysOpen stop={sheet.stop} locked={locked} />
              <CloseoutExtras wrapUp={wrapUp} optional={tipAndPost.optional}>
                <VisitTipAndPost offer={tipAndPost} serviceId={service?.id} locked={locked} onDictationPending={dictating.tip} />
              </CloseoutExtras>
            </>
          )}
        </fieldset>
        {warnings}
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <StopSendFooter
        sheet={sheet} disabled={locked || dictationPending}
        submission={wrapUp.lock(submission)}
        missingReason={held}
        warn={stock.short} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />}
        label={SEND_LABEL}
        onSubmit={submit}
        coverProps={picker.coverProps}
      >
        {stock.button}
      </StopSendFooter>
      {picker.sheet}
    </div>
  );
}

/** `stop`: this visit is one page of a stop's sheet (FastCompleteTreeShrubStopPage.jsx), which has the note, the closeout and the button. `tipRequest`: reads the tips and the blog posts. */
export function TreeShrubForm({ stop, tipRequest, service, operatorId, lawnCatalog, onOverlay, request, ctx, submission, locked, dictationPending, onDictationPending, onFullForm, isMobile, onWrapChecking }) {
  const base = `/admin/dispatch/${service?.id}`;
  const phase1 = ctx.fastCompletePhase1 === true;
  const [form, setForm] = useDraftState('form', () => ({
    note: '',
    tipId: '', customTip: '', blogPost: null,
    // Typed only for a palm fertilizer's dose.
    palmCount: '', palmLarge: '',
    customerHome: service?.initialCustomerHome || '',
  }));
  const products = useProductRows(ctx, form);
  const { rows } = products;
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  useCustomerFromNote({ note: form.note, service, setForm });
  // Each dictated chunk joins what is already in the box.
  const dictating = useDictationSources(onDictationPending);
  // The same stop's lawn visit has its own page beside this one.
  const sheet = useStopSheet({ first: FIRST_PAGE, ctx, recordState: {}, service, note: form.note, setForm, forms: { products: lawnCatalog, request, operatorId, submissions: submission.forms, isMobile, dictationPending, onDictationPending, onOverlay } });
  const { onNote: appendNote } = stop || sheet;
  const tipAndPost = useTipAndPost({ service, request: tipRequest, form, setForm });
  const photos = usePhotoSlots({ base, request });
  const picker = useProductPicker({
    products: ctx.products, line: 'tree_shrub',
    commonProducts: [],
    rows,
    locked: locked || dictationPending,
    isMobile,
    onFullForm,
    onPick: products.addProduct,
  });

  const photoList = photos.list;
  const previewCurrent = !!photos.preview && sameSet(photos.preview.photos, photoList);
  // GATE_TS_PEST_CHECK: gate off (no ctx.pestCheck) = no block, nothing sent.
  const pestCheck = usePestCheck({ context: ctx.pestCheck, rows });
  const removeBlocked = (blockedRows) => blockedRows.forEach((row) => products.updateRow(row.productId, { active: false }));
  // Yearly neonicotinoid cap: no ctx.neonicCap (not loaded, or the read failed) = no line and no warning. Warning only — /complete does not refuse.
  const neonicCap = useMemo(() => evaluateNeonicCap(ctx.neonicCap, rows), [ctx.neonicCap, rows]);
  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const insect = rows.some((row) => row.active && flagsOf(row.product).insectFamily);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  const missingReason = addonCheck.holdReason(previewGuard.missingReason(missingRequirement({ rows, photos: photoList, photoBusy: photos.busy, ctx, dictationPending })));
  const advisoryWarnings = closeoutWarnings({ rows, pestCheck, neonicCap, warned: useWarned() });
  const stock = useStockCheck({ rows, ctx, products, locked });
  // The Wrap-up: the full form's bottom section (the clock above the note, the options below the tips).
  const wrapUp = useWrapUp({ gate: ctx.wrapUp, submission, service: useWrapUpService(sheet.stop, service), request, base, applicationsRecorded: rowsShowSpray(rows.filter((row) => row.active), (row) => row.method), reentryProducts: reentryProductsOf(rows.filter((row) => row.active)), spotFlagEnabled: phase1, fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking });
  const buildBody = () => ({ ...withPestCheck(completionBody({ form: addonCheck.withNote(form), rows, photos: photoList, preview: photos.preview, previewCurrent, ctx, tipFields: tipAndPost.fields(), customerText: wrapUp.fields(CUSTOMER_TEXT_FLAGS) }), insect ? pestCheck.payload : null), ...addonCheck.notDoneField() });
  const held = sheet.holds(missingReason);
  const submit = async () => {
    if (held && !submission.hasPendingBody()) return;
    // The Wrap-up's review checks (the full form's); a stored attempt replays its body unchanged, so they skip it.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    const names = rows.filter((row) => row.active).map((row) => row.name).join(', ');
    submission.submit(() => sheet.field(buildBody()), names || 'Inspection');
  };

  const work = (
    <>
      <PhotosSection photos={photos} lastPhotos={ctx.lastVisitPhotos} previewCurrent={previewCurrent} locked={locked || dictationPending} service={service} request={request} onNote={appendNote} withClip={!stop} />
      <ProductsSection ctx={ctx} products={products} form={form} setField={setField} neonicLines={neonicCap.lines} locked={locked} other={picker.button} popover={picker.popover} inlineSearch={picker.inlineSearch} />
      {insect && <PestCheckSection state={pestCheck} locked={locked} onRemoveBlocked={removeBlocked} />}
      <TreatmentAddonsSection check={addonCheck} locked={locked} />
    </>
  );
  const warnings = advisoryWarnings.length > 0 && (
    <div className="tech-visit-choice-section" data-testid="tree-shrub-closeout-warnings">
      {advisoryWarnings.map((warning) => (
        <p key={warning} className="tech-visit-muted tech-visit-status--warn" role="status">{warning}</p>
      ))}
    </div>
  );
  const touched = [photoList.length, form.palmCount, form.palmLarge, products.edited, pestCheck.answered, addonCheck.answered].some(Boolean);
  useStopPart(stop, { missing: missingReason, touched, barAction: null, buildBody, setForm });
  if (stop) {
    return (
      <div {...picker.coverProps}>
        <fieldset className="tech-visit-form" disabled={locked}>{work}</fieldset>
        {warnings}
        {previewGuard.control}
        {stock.button}
        {picker.sheet}
      </div>
    );
  }

  return <TreeShrubVisit {...{ service, request, ctx, phase1, locked, dictationPending, submission, form, setField, appendNote, dictating, sheet, work, wrapUp, tipAndPost, warnings, previewGuard, picker, stock, held, submit }} />;
}

// The photo read: a paid call, so it runs only when the tech taps Analyze. Any
// photo change drops the read and its tiles: the signature pins the exact
// photo set.
function usePhotoRead({ base, request, list }) {
  const [preview, setPreview] = useState(null);
  const [analysis, setAnalysis] = useState({ busy: false, error: '' });
  // A read that comes back after the photos changed describes photos that are
  // no longer there; only the latest request may land.
  const readSequence = useRef(0);
  const analyze = useCallback(async () => {
    const analyzed = list.map((photo) => photo.data);
    const sequence = ++readSequence.current;
    setAnalysis({ busy: true, error: '' });
    try {
      const result = await request(`${base}/tree-shrub/assess-preview`, {
        method: 'POST',
        body: JSON.stringify({ photos: analyzed.map((data) => ({ data })) }),
      });
      if (sequence !== readSequence.current) return;
      // Only a read that covers EVERY photo is reviewable: /complete trusts the
      // tech's decisions only when scoredCount covers the submitted set, and
      // otherwise reads them again, which would drop a rejection the tech made here.
      if (result?.signs && Number(result.scoredCount) === analyzed.length) {
        setPreview({ photos: analyzed, result, rejected: new Set() });
        setAnalysis({ busy: false, error: '' });
      } else {
        setAnalysis({ busy: false, error: 'The photo read did not work on these photos. You can still complete; they are read again when the visit is saved.' });
      }
    } catch {
      if (sequence !== readSequence.current) return;
      setAnalysis({ busy: false, error: 'The photo read is unavailable right now. You can still complete; the photos are read when the visit is saved.' });
    }
  }, [base, request, list]);
  useEffect(() => {
    readSequence.current += 1;
    setPreview(null);
    setAnalysis({ busy: false, error: '' });
  }, [list]);
  const toggleRejected = useCallback((key) => {
    setPreview((prev) => (prev ? { ...prev, rejected: toggleInSet(prev.rejected, key) } : prev));
  }, []);
  return { preview, analysis, analyze, toggleRejected };
}

// The photo slots, the photo read, and what it flagged. `slots` is
// slot key -> prepared photo; `list` is the photos in slot order, the order
// the server reads and records them.
function usePhotoSlots({ base, request }) {
  const photos = usePhotoSlotState({ base, slots: PHOTO_SLOTS });
  const read = usePhotoRead({ base, request, list: photos.list });
  // An empty named photo takes a picture found in the video or photos.
  const takeSlot = (key, file) => {
    if (photos.slots[key] || !SLOT_KEYS.has(key)) return false;
    photos.addPhoto(key, file);
    return true;
  };
  return { ...photos, ...read, takeSlot };
}

function PhotosSection({ photos, lastPhotos, previewCurrent, locked, service, request, onNote, withClip }) {
  const capture = useVisitCapture({ serviceId: service?.id, request, work: 'tree_shrub', onNote, onSlot: photos.takeSlot });
  const shown = slotsToShow(PHOTO_SLOTS, photos, capture.enabled);
  const count = photos.list.length;
  const result = previewCurrent ? photos.preview.result : null;
  return (
    <section className="tech-visit-choice-section">
      {shown.length > 0 && (
        <div className="tech-visit-section-head">
          <h3 className="tech-visit-section-title">Photos</h3>
          {count > 0 && <span className="tech-visit-muted">{`${count} added`}</span>}
        </div>
      )}
      <CaptureButtons capture={capture} locked={locked} withClip={withClip} />
      <div className="tech-ts-slots u-scroll-strip" role="group" aria-label="Photos">
        {shown.map((slot) => (
          <PhotoSlot
            key={slot.key}
            slot={slot}
            photo={photos.slots[slot.key]}
            last={lastPhotos?.[slot.key]}
            busy={photos.busyKeys.has(slot.key)}
            error={photos.errors[slot.key]}
            locked={locked}
            onFile={(file) => photos.addPhoto(slot.key, file)}
            onClear={() => photos.clearPhoto(slot.key)}
          />
        ))}
      </div>
      {photos.analysis.error && <p className="tech-visit-muted" role="status">{photos.analysis.error}</p>}
      {!result && hasRequiredPhotos(photos.list) && (
        <Button aria-label="Analyze photos" type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={photos.analysis.busy} disabled={locked || photos.busy} onClick={photos.analyze}>Analyze</Button>
      )}
      {result && (
        <div className="tech-ts-findings">
          <p className="tech-visit-muted" role="status">{result.aiSummary || 'Photo read done.'}</p>
          {(result.findings || []).map((finding) => (
            <FindingTile
              key={finding.key}
              finding={finding}
              rejected={photos.preview.rejected.has(finding.key)}
              locked={locked}
              onToggle={() => photos.toggleRejected(finding.key)}
            />
          ))}
        </div>
      )}
    </section>
  );
}

// One thing the photo read flagged. Kept unless the tech rejects it; a
// rejected finding is hidden from the report.
function FindingTile({ finding, rejected, locked, onToggle }) {
  return (
    <div className={cn('tech-visit-card tech-ts-finding', rejected && 'tech-ts-finding--rejected')}>
      <p className="tech-ts-finding-label">{finding.label}</p>
      {finding.detail && <p className="tech-visit-muted">{finding.detail}</p>}
      <Button
        type="button"
        variant="secondary"
        className="tech-visit-action"
        aria-pressed={rejected}
        aria-label={`Reject ${finding.label}`}
        disabled={locked}
        onClick={onToggle}
      >
        {rejected ? 'Rejected' : 'Reject'}
      </Button>
    </div>
  );
}

// This month's protocol products as suggestions, then anything the tech adds.
function mixRowSummary(row) {
  return hasAmount(row) ? `${row.name} (${amountText(row.totalAmount, row.amountUnit)})` : row.name;
}

function ProductsSection({ ctx, products, form, setField, neonicLines, locked, other, popover, inlineSearch }) {
  const { rows, updateRow, removeRow } = products;
  const [openId, setOpenId] = useOpenProduct(rows);
  const phase1 = ctx.fastCompletePhase1 === true;
  const shown = useProductWarnings();
  const sectionWarnings = shown ? ctx.warnings.filter((warning) => warning.productId == null) : [];
  const eligibleMonthRows = phase1 ? rows.filter((row) => !row.added && !row.active && !row.npBlackout && !row.heldReason) : [];
  const applyMonthMix = () => {
    eligibleMonthRows.forEach((row) => updateRow(row.productId, { active: true }));
  };
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={inlineSearch} />
      {sectionWarnings.map((warning) => (
        <p key={`${warning.type}-${warning.productId}-${warning.message}`} className="tech-visit-warning" role="status"><WarningIcon /> {warning.message}</p>
      ))}
      {eligibleMonthRows.length > 0 && (
        <Button
          type="button"
          variant="primary"
          className="tech-visit-action tech-visit-wide"
          disabled={locked}
          onClick={applyMonthMix}
        >
          {`Apply this month’s mix: ${eligibleMonthRows.map(mixRowSummary).join(', ')}`}
        </Button>
      )}
      <ProductList
        suggested rows={rows} locked={locked} openId={openId} onOpen={setOpenId} detail={tileDetail}
        onActive={(row, active) => updateRow(row.productId, { active })}
        notice={(row) => (
          <ProductNotices
            row={row} neonicLine={neonicLines[row.productId]} heldLine={heldLine(row, ctx.monthProductHolds)}
            warnings={ctx.warnings.filter((warning) => warning.productId != null && String(warning.productId) === String(row.productId))}
          />
        )}
        editor={(row) => (
          <ProductEditor
            row={row}
            form={form} setField={setField} locked={locked} quickAmounts={phase1}
            onChange={(patch) => updateRow(row.productId, patch)} onRemove={() => removeRow(row.productId)}
          />
        )}
      />
      {!inlineSearch && <OtherProductButton {...other} popover={popover} />}
    </section>
  );
}

// A product tile names what goes on the record. A suggestion starts off; a
// product in the N/P summer blackout has its warning under the products
// (ProductNotices) and can still be selected, so the technician is never
// blocked from recording what was applied.
function tileDetail(row) {
  if (row.active && row.gallonRate) return spotAmountText(inUsageUnit(row), gallonsShown(row, row.gallonRate));
  if (row.active) return hasAmount(row) ? amountText(row.totalAmount, row.amountUnit) : 'How much?';
  return 'Tap if applied';
}

// The label, county and held lines for a product, in sight whether or not it is open. They stand under the row of products, so each
// names its own. One not used yet says only what to know before using it.
function ProductNotices({ row, neonicLine, heldLine: held, warnings }) {
  const notes = useWarned()(row.active ? [neonicLine, held] : [held]).filter(Boolean);
  const shown = useProductWarnings();
  return (
    <>
      {notes.map((note) => <ProductNote key={note} name={row.name}>{note}</ProductNote>)}
      {shown && row.npBlackout && <ProductNote name={row.name} warning>N/P blackout, Jun 1 to Sep 30</ProductNote>}
      {shown && row.active && warnings.map((warning) => (
        <ProductNote key={`${warning.type}-${warning.productId}-${warning.message}`} name={row.name} warning>{warning.message}</ProductNote>
      ))}
    </>
  );
}

function PalmDoseHelper({ row, form, setField, locked }) {
  const countId = useId();
  const largeId = useId();
  if (!setField || !isGranularPalmFertilizer(row)) return null;
  const digits = (v) => v.replace(/\D/g, '').slice(0, 4);
  return (
    <div className="tech-product-editor-actions">
      <div>
        <label htmlFor={countId} className="tech-product-editor-label">Palms</label>
        <Input
          id={countId}
          className="tech-visit-control"
          type="text"
          inputMode="numeric"
          placeholder="Total"
          aria-label="Palm dose total count"
          disabled={locked}
          value={form?.palmCount || ''}
          onChange={(e) => setField('palmCount', digits(e.target.value))}
        />
      </div>
      <div>
        <label htmlFor={largeId} className="tech-product-editor-label">Large</label>
        <Input
          id={largeId}
          className="tech-visit-control"
          type="text"
          inputMode="numeric"
          placeholder="Large"
          aria-label="Palm dose large count"
          disabled={locked}
          value={form?.palmLarge || ''}
          onChange={(e) => setField('palmLarge', digits(e.target.value))}
        />
      </div>
    </div>
  );
}

// The bed feed's square feet: the pounds work them out, and they the pounds.
function BedArea({ row, locked, onChange }) {
  const box = bedSqftBox(row, row.bedSqft);
  const sqft = { ...box, ask: asksSqft(row, box, true) };
  const line = bedFeedLine(row);
  return (
    <div>
      <SqftTreated
        label="Treated square feet" place="beds are" sqft={sqft} lawnSqft={row.bedSqft} locked={locked}
        onChange={(treatedSqft) => onChange({ treatedSqft, areaCarried: false, amountPicked: true, entering: 'sqft' })}
      />
      <p className="tech-visit-muted">County limit: 0.75 lb per 100 sq ft of bed.</p>
      {line && <ProductWarning><p className="tech-visit-muted" role="status">{line}</p></ProductWarning>}
    </div>
  );
}

// Another unit for an amount the square feet worked out is not an amount entered: the square feet stand. So do they under pounds typed over it.
const bedAmountPatch = (row, patch) => (row.tankEntry === 'sqft' && !('totalAmount' in patch) ? patch
  : { ...(isTypedOver({ row }, patch) && { ...mixOn({ row, shown: row }), amountCarried: false }), amountUnit: row.amountUnit, totalAmount: row.totalAmount, amountPicked: true, entering: 'amount', ...patch });

// An applied product: how much (blank until the tech enters it, or last
// time's amount, labeled), how it went down, and the server's warnings for it.
function ProductEditor({ row, form = null, setField = null, locked, quickAmounts = false, onChange, onRemove }) {
  const amountId = useId();
  const methodId = useId();
  const choices = fittingChoices(METHOD_CHOICES, row.product, 'tree_shrub', [row.method]);
  return (
    <div className="tech-product-editor">
      <PalmDoseHelper row={row} form={form} setField={setField} locked={locked} />
      {row.gallonRate
        ? <SprayGallons row={row} locked={locked} onChange={onChange} />
        : <AmountEntry id={amountId} row={row} locked={locked} quickAmounts={quickAmounts} suggestedDose={row.homeSized ? null : row.dose} onChange={row.needsArea ? (patch) => onChange(bedAmountPatch(row, patch)) : onChange} />}
      {row.homeSized && <p className="tech-visit-muted">{row.dose.label}</p>}
      {row.needsArea && <BedArea row={row} locked={locked} onChange={onChange} />}
      {row.added ? (
        <div>
          <span id={methodId} className="tech-product-editor-label">How</span>
          <div role="group" aria-labelledby={methodId} className="tech-visit-tile-grid">
            {choices.map((choice) => (
              <Chip disabled={locked} key={choice.value} label={choice.label} pressed={row.method === choice.value} onClick={() => onChange({ method: choice.value })} />
            ))}
          </div>
        </div>
      ) : (
        <p className="tech-visit-muted">{[row.fromLast && 'Same as last time', methodLabel(row.method)].filter(Boolean).join(' · ')}</p>
      )}
      {row.added && (
        <div className="tech-product-editor-actions">
          <Button type="button" variant="ghost" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
        </div>
      )}
    </div>
  );
}
