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
// Since 2026-10-05 the screen follows the lawn sheet's rulings (#5951): the
// mic sits inside the note box, a Customer row (who was home, the shared
// preset) is sent as customerInteraction, and no hint text ("Optional",
// "Tap what you applied", the tip search label). Each photo slot keeps one
// short line.
//
// The photos are five slots (the approved shot guide), sent as the body's
// completionPhotos, never through the staged photo manager: staged photos
// satisfy neither the server's 2-photo rule nor the scorer. "Analyze" reads
// the current photos through assess-preview and shows what the read flagged
// as tiles the tech may reject; the signed preview rides the completion only
// while it still describes the exact photos on the sheet. A failed read never
// blocks Complete: the server scores the photos itself.
//
// Compliance and safety checks (N/P blackout, pollinator status, manual
// IRAC / FRAC, NutriRoot basis, 2-photo floor, pest check, yearly neonicotinoid
// cap) surface as visible warnings without disabling Complete (owner ruling
// 2026-11-26), matching the non-blocking server closeout. Only data-integrity
// requirements (amounts, 13-0-13 bed area, plant groups, landscape condition,
// in-flight dictation/photo loading) hold Complete. The body never carries
// treatments_completed (the server derives it from the products).
//
// GATE_TS_WATCH_LIST: when the context carries `watchList`, a "This month's
// watch list" block follows the photo read's finding tiles. Items the read
// flagged take Seen / Not seen; "Add from watch list" marks any other item
// seen; a seen item takes an optional extent. All optional: nothing there ever
// blocks Complete, and a refer-only item takes no extent. The choices ride the
// body as treeShrubReview.watchItems (tech-facing storage only).
//
// Context, visit identity and the catalog come from GET
// /admin/dispatch/:id/tree-shrub/fast-context (404 {enabled:false} when the
// gate is off: this visit then needs the full form).
import React, { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import { bedFeedCountyLimitLine, bedFeedRatePer1000 } from '../../lib/bed-feed-rate';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { prepareCompletionPhoto } from '../../lib/completion-photo';
import { clearGuidedPhotoQueue, removeGuidedSlot, saveGuidedPhoto } from '../../lib/photo-local-queue';
import GuidedPhotoCapture from './GuidedPhotoCapture';
import { defaultApplicationMethodForLine } from '../../lib/product-rate-prefill';
import {
  UNIT_CHOICES, amountText, categoryLabel, hasAmount, measureUnit, productUnits, seededAmount, stockHolds,
} from '../../lib/fast-complete-products';
import { submittedAmount } from '../../lib/measure-units';
import CustomerMessages, { customerMessagesFromContext } from './CustomerMessages';
import { WarningIcon } from './FastCompleteProductPicker';
import {
  AmountEntry, CLOSED_VISIT_STATUSES, Chip, ChoiceSection, CompleteFooter, FastCompleteFrame, OtherProductButton, RecoveredCompletion, refusalWithoutContext, submissionHolds, ProductTileButton, SavedView,
  SheetHeader, TimeOnSite, TipSection, VisitNote, methodLabel, techTipsOf, toggleInSet, useDictationSources, useFastCompleteCloseGuard, useProductPicker, useTipLibrary,
  visitChangedSinceSchedule, detailsHandler,
} from './FastCompleteParts';
import { CollectPayment, CustomerHomeSection, DEFAULT_CUSTOMER_HOME } from './FastCompleteReport';
import { PestCheckSection, usePestCheck } from './FastCompleteTreeShrubPestCheck';
import { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import { ClockHeader, CollapsibleWrapUp, CustomerRequestStrip, DrivewayProgressStrip, HotspotMemoryStrip, LastTechHandoffStrip, StagedSheetBody, customerRequestFromContext, fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, hotspotMemoryFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck } from './FastCompleteSpeedParts';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { rowsShowSpray } from '../../lib/spray-evidence';
import { withPestCheck } from '../../lib/tree-shrub-pest-check';
import { evaluateNeonicCap } from '../../lib/tree-shrub-neonic-cap';
import { isGranularPalmFertilizer, suggestedTreeShrubDose } from '../../lib/fast-complete-dosage';
import FERTILIZER_EVIDENCE from '../../../../shared/tree-shrub-fertilizer-evidence.json';
import { Button, Input, ActionFeedback, cn } from '../ui';
import '../../styles/tech-workflow.css';

// The typed form's option lists (server/services/project-types.js tree_shrub
// findingsFields): the server rejects any value outside them.
const PLANT_GROUP_OPTIONS = ['Palms', 'Shrubs', 'Ornamentals', 'Hedges', 'Small trees', 'Flowering plants', 'Groundcover beds', 'Other'];
const AREA_OPTIONS = [
  'Front landscape', 'Back landscape', 'Side landscapes', 'Entry landscape', 'Foundation beds',
  'Pool / lanai landscape', 'Driveway beds', 'Hedges / screening plants', 'Individual tagged plants', 'Other',
];
// Optional "Palms" block (owner 2026-10-23): the same keys and option lists as
// the typed form (project-types.js tree_shrub palm_* fields; the server rejects
// any value outside them, and a test pins the two lists together). Nothing here
// is required, and a blank entry is simply left out of the body.
const PALM_TYPE_OPTIONS = [
  'Sabal / cabbage palm', 'Queen palm', 'Royal palm', 'Foxtail palm', 'Christmas / Adonidia palm', 'Pygmy date palm',
  'Canary Island date palm', 'Edible / Sylvester (wild) date palm', 'Bismarck palm', 'Washingtonia (Mexican fan) palm',
  'Coconut palm', 'Areca palm', 'Pindo palm', 'Chinese fan palm', 'Other / not sure',
];
const NO_PALM_SYMPTOMS = 'None seen';
const PALM_SYMPTOM_OPTIONS = [
  NO_PALM_SYMPTOMS, 'Frizzle-top (new fronds yellow / small / withered)', 'Yellow / orange spotting on older fronds',
  'Browning / bronzing fronds', 'Spear leaf collapse', 'Unsure (something looks wrong)',
];
const CONDITION_OPTIONS = ['Excellent', 'Good', 'Fair', 'Poor', 'Declining', 'Recovering'];
// Never 'No insecticide applied': the server refuses it beside an insect product.
const POLLINATOR_OPTIONS = ['No blooms or no bees', 'Blooming — no bees active', 'Blooming — bees active'];
const BEES_ACTIVE = 'Blooming — bees active';
// The server's own words for this block (tree-shrub-closeout.js).
const BEES_ACTIVE_MESSAGE = 'Do not complete bee-sensitive insect/contact applications on blooming plants while bees are active.';
const NP_BLACKOUT_TEXT = 'N/P blackout warning (Jun 1–Sep 30) — recorded on visit';
const NUTRIROOT_SOIL_TEST_BASIS = FERTILIZER_EVIDENCE.nutriRoot.soilTestBasis;
const NUTRIROOT_ALREADY_APPLIED_BASIS = FERTILIZER_EVIDENCE.nutriRoot.alreadyAppliedBasis;

// The server's jointMosquitoAccount flag: this account also has mosquito service
// (the T&S protocol asks for a scale / sooty mold / mite check at every visit).
const JOINT_MOSQUITO_NOTICE = 'This account also has mosquito service. Check for scale, sooty mold and mites; photo any find.';

// The seasonal watch list (GATE_TS_WATCH_LIST). Extent values are the server's.
const WATCH_TITLE = "This month's watch list";
const WATCH_EXTENTS = [
  { value: 'one_plant', label: 'One plant' },
  { value: 'a_few', label: 'A few' },
  { value: 'many', label: 'Many' },
];
const WATCH_REFER_LINE = 'Take a photo, add a note and call the office.';

// A server boolean flag: only a literal true counts.
const flagFrom = (data, key) => data?.[key] === true;

// The server's list for the visit month, or null when the gate is off (no key).
function watchListFrom(data) {
  if (!Array.isArray(data?.watchList)) return null;
  return data.watchList
    .filter((item) => item && typeof item.key === 'string' && typeof item.label === 'string')
    .map((item) => ({
      key: item.key,
      label: item.label,
      signal: typeof item.signal === 'string' && item.signal ? item.signal : item.label,
      referOnly: item.referOnly === true,
    }));
}

// The body's watchItems: what the tech decided. A read-flagged item may be
// Seen or Not seen; any other item only goes as Seen (the tech added it).
function watchItemsBody(list, choices, flagged) {
  const out = [];
  for (const item of list || []) {
    const choice = choices[item.key];
    if (!choice?.state) continue;
    const fromRead = flagged.has(item.key);
    if (choice.state === 'not_seen' && !fromRead) continue;
    out.push({
      key: item.key,
      state: choice.state,
      extent: choice.state === 'seen' && !item.referOnly ? choice.extent || null : null,
      source: fromRead ? 'read' : 'tech',
    });
  }
  return out;
}

// How a product went down. Foliar spray is the T&S default; the other two are
// chips on an added product. None of them asks for a measured area.
const METHOD_CHOICES = [
  { value: 'foliar_spray', label: 'Foliar spray' },
  { value: 'soil_drench', label: 'Soil drench' },
  { value: 'granular_broadcast', label: 'Granular' },
];
const DEFAULT_METHOD = 'foliar_spray';
// Finished spray mix exists only for a liquid application; a granule
// (Heritage G, palm fertilizer) applies no mix, so the gallons fact is
// offered and sent only while a liquid product is on the visit (Codex #6398).
// Mirrors LIQUID_APPLICATION_METHODS in server/services/tree-shrub-closeout.js
// (the server drops the gallons when no recorded product used one of these).
const LIQUID_METHODS = new Set(['foliar_spray', 'soil_drench', 'broadcast_spray', 'perimeter_spray', 'spot_treatment', 'fog_ulv', 'pin_stream']);
const hasLiquidApplication = (rows) => rows.some((row) => row.active && LIQUID_METHODS.has(row.method));
// The four customer-text flags the sheet posts while the Wrap-up is off.
const CUSTOMER_TEXT_FLAGS = { sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' };

// The approved shot guide: standing on the ground, about a minute for all of
// them. The first two are the floor.
const PHOTO_SLOTS = [
  { key: 'front_beds', label: 'Front beds', when: 'Recommended', required: true, caption: 'Whole front bed line, same spot as last time.' },
  { key: 'back_landscape', label: 'Back or side landscape', when: 'Recommended', required: true, caption: 'Back beds, or a side bed if the back is gated.' },
  { key: 'whole_palm', label: 'Whole palm', when: 'If palms', caption: 'The worst palm, top to bottom, from the ground.' },
  { key: 'oldest_fronds', label: 'Oldest fronds', when: 'If palms', caption: 'Lowest fronds you can reach, at arm’s length.' },
  { key: 'leaf_close_up', label: 'Leaf close-up', when: 'If something’s wrong', caption: 'One leaf or stem with the problem, close up.' },
];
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

// The palm count the tech recorded on the last visit at this property that
// recorded one (owner 2026-10-24, palm follow-up C): shown so the tech can keep
// it with one tap or type a new one. Types outside today's chip list drop out.
function lastPalmsFrom(data) {
  const value = data?.lastPalms;
  const count = Number(value?.count);
  if (!Number.isInteger(count) || count < 0) return null;
  const large = value?.large == null ? null : Number(value.large);
  const types = (Array.isArray(value?.types) ? value.types : []).filter((type) => PALM_TYPE_OPTIONS.includes(type));
  return { serviceDate: typeof value?.serviceDate === 'string' ? value.serviceDate : '', count, large: Number.isInteger(large) && large >= 0 ? large : null, types };
}

// A calendar day ("2026-10-25") as "Oct 25": read as a day, never shifted by a time zone.
const shortDay = (day) => {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  if (!parts) return '';
  return new Date(Date.UTC(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]), 12))
    .toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
};

const shortDate = (iso) => {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/New_York' });
};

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

function productRow(product, { method, last = null, added = false, bedSqft = null, heldReason = '' }) {
  const flags = flagsOf(product);
  const own = productUnits(product, { method });
  // The 13-0-13 amount starts blank (its dose follows the treated square feet, not last time's bag).
  const seedFrom = needsBedArea(product) ? null : last;
  const lastAmount = Number(seedFrom?.totalAmount);
  // Read last time's unit in the product's own measure first: a bare "oz" is a
  // fluid ounce for a liquid and a weight ounce for a dry product. Only a unit
  // that belongs to another measure (a "lb" on a liquid row) moves the row.
  const lastDimension = measureUnit(seedFrom?.amountUnit, own.dimension)
    ? own.dimension
    : Object.keys(UNIT_CHOICES).find((name) => measureUnit(seedFrom?.amountUnit, name));
  let dimension = own.dimension;
  let seeded = { amount: '', unit: own.unit };
  if (lastDimension && lastAmount > 0) {
    dimension = lastDimension;
    seeded = seededAmount(lastAmount, measureUnit(seedFrom.amountUnit, lastDimension));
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
    ...(needsBedArea(product) ? { needsArea: true, areaValue: positiveOrNull(bedSqft) ? String(positiveOrNull(bedSqft)) : '' } : {}),
  };
}

const hasBedArea = (row) => !row.needsArea || Number(row.areaValue) > 0;

// A product the server held back as this month's suggestion can still be added by hand. The sheet never refuses it; it says why it
// was held. Only a held 13-0-13 is promised an office review (its history check at closeout rings the office); any other held
// product, such as the palm feed, gets the reason alone.
const heldLine = (row, holds) => {
  const hold = holds.find((item) => item.name === row.name);
  const reason = String(row.heldReason || hold?.reason || '').replace(/\.\s*$/, '');
  if (!reason) return null;
  return row.needsArea ? `Held: ${reason}. It will be recorded and the office will review it.` : `Held: ${reason}.`;
};

// The non-blocking county-limit line for an applied 13-0-13 row: the higher of the entered rate (none on this sheet) and the
// amount over the treated square feet, the same reading the full form and the server use. null when it cannot be read or is fine.
const bedFeedLine = (row) => (row.needsArea && row.active
  ? bedFeedCountyLimitLine(row.name, bedFeedRatePer1000({ totalAmount: row.totalAmount, amountUnit: row.amountUnit, areaValue: row.areaValue, areaUnit: 'sqft' }))
  : null);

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

// The suggestion rows: this month's products the catalog still has (never an
// injection), each starting off, with last time's amount when the server has one.
function monthRows(data, products, lastVisit) {
  const byId = new Map(products.map((product) => [String(product.id), product]));
  const lastAmounts = lastAmountsOf(lastVisit);
  const seen = new Set();
  const rows = [];
  for (const month of Array.isArray(data?.monthProducts) ? data.monthProducts : []) {
    const id = String(month?.productId);
    const product = byId.get(id);
    if (!product || seen.has(id)) continue;
    seen.add(id);
    rows.push(productRow(product, { method: monthMethod(month.method, product), last: month.lastAmount || lastAmounts[id] || null, bedSqft: data?.bedSqft }));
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
    watchList: watchListFrom(data),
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
  loading: true, loadError: '', blockedReason: '', rows: [], products: [], warnings: [], warningsUnavailable: false, bedSqft: null, monthProductHolds: [], watchList: null, pestCheck: null, neonicCap: null, awayWatch: null, wrapUp: false, fastCompletePhase1: false, stockAdvisory: false,
  visitIdentity: null, visit: null, lastVisit: {}, lastPalms: null, lastVisitPhotos: {},
};

function useTreeShrubContext({ base, request, service }) {
  const [ctx, setCtx] = useState(EMPTY_CONTEXT);
  // Bumped by Try again: the same read, run once more.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setCtx(EMPTY_CONTEXT);
    request(`${base}/tree-shrub/fast-context`)
      .then((data) => { if (active) setCtx(contextFrom(data, service)); })
      .catch((err) => {
        if (!active) return;
        // 404 {enabled:false}: the gate is off for this visit.
        if (err?.status === 404) setCtx((prev) => ({ ...prev, loading: false, blockedReason: 'This visit needs the full form.' }));
        else setCtx((prev) => ({ ...prev, loading: false, loadError: err?.message || 'Failed to load this visit' }));
      });
    return () => { active = false; };
  }, [base, request, attempt, service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // The stock on hand the server has now, for a product restocked while the
  // sheet is open; nothing else is re-read. Resolves to the fresh rows by id.
  const refreshStock = useCallback(async () => {
    const data = await request(`${base}/tree-shrub/fast-context`);
    return new Map((Array.isArray(data?.products) ? data.products : []).map((product) => [String(product.id), product]));
  }, [base, request]);
  return { ...ctx, retry, refreshStock };
}

// The tech's own taps on the sheet's products. One product, one row.
function useProductRows(ctx) {
  const [rows, setRows] = useState(ctx.rows);
  const lastAmounts = useMemo(() => lastAmountsOf(ctx.lastVisit), [ctx.lastVisit]);
  const updateRow = useCallback((productId, patch) => {
    setRows((prev) => prev.map((row) => (row.productId === productId
      // An amount the tech changed is no longer last time's.
      ? { ...row, ...patch, ...('totalAmount' in patch || 'amountUnit' in patch ? { fromLast: false } : {}) }
      : row)));
  }, []);
  const addProduct = useCallback((product) => {
    const flags = flagsOf(product);
    const monthHoldReason = ctx.monthProductHolds.find((item) => item.name === product.name)?.reason || '';
    const heldReason = monthHoldReason || flags.nutriRootHoldReason || '';
    setRows((prev) => (prev.some((row) => row.productId === product.id) ? prev : [
      ...prev,
      {
        ...productRow(product, {
          method: catalogMethod(product), last: lastAmounts[String(product.id)] || null, added: true, bedSqft: ctx.bedSqft, heldReason,
        }),
        // An interval/history or N/P blackout warning is advisory for an
        // application the tech is already recording, so selecting the catalog
        // result opens its editor. NutriRoot's ordinance/evidence notice still
        // starts on the tile so the tech sees its basis guidance before tapping.
        active: !flags.nutriRootHoldReason,
      },
    ]));
  }, [lastAmounts, ctx.bedSqft, ctx.monthProductHolds]);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  // A fresh stock read changes each row's stock on hand, nothing the tech set.
  const applyStock = useCallback((fresh) => {
    setRows((prev) => prev.map((row) => {
      const latest = fresh.get(String(row.productId));
      return latest ? { ...row, product: { ...row.product, inventory_on_hand: latest.inventory_on_hand, inventory_unit: latest.inventory_unit } } : row;
    }));
  }, []);
  return { rows, updateRow, addProduct, removeRow, applyStock };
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

// The lines for the products at 0 in stock while the stock is advisory (none holds the send; the office gets an alert
// for each), one each, and Check stock for a count the office has fixed since.
function StockNotices({ rows, checking, locked, onCheck }) {
  if (!rows.length) return null;
  return (
    <>
      {rows.map((row) => (
        <p key={row.productId} className="tech-visit-muted tech-visit-status--warn" role="status">
          {`${row.name} shows 0 in stock. You can still send. The office will restock it.`}
        </p>
      ))}
      {!locked && <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" loading={checking} onClick={onCheck}>Check stock</Button>}
    </>
  );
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

function missingRequirement({ form, rows, photos, photoBusy, ctx, dictationPending }) {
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
    [missingAmount, missingAmount && `Enter the amount for ${missingAmount.name}.`],
    [missingArea, missingArea && `Enter the treated square feet for ${missingArea.name}.`],
    [!form.plantGroups.size, 'Select the plant groups serviced.'],
    [!form.condition, 'Select the overall landscape condition.'],
  ].find(([missing]) => missing) || [];
  return reason;
}

function complianceWarnings({ form, rows, ctx }) {
  const active = rows.filter((row) => row.active);
  const insect = active.some((row) => flagsOf(row.product).insectFamily);
  const manualIrac = needsManualIrac(rows, ctx);
  const nutriRoot = active.some((row) => flagsOf(row.product).nutriRoot);
  const warnings = [];
  if (active.some((row) => row.npBlackout)) warnings.push(NP_BLACKOUT_TEXT);
  if (insect && !form.pollinator) warnings.push('Select the flowering / bee status (warning only — recorded on visit).');
  if (insect && form.pollinator === BEES_ACTIVE) warnings.push(BEES_ACTIVE_MESSAGE);
  if (manualIrac && form.irac !== 'Yes') warnings.push('Confirm the IRAC / FRAC rotation was checked and logged (warning only — recorded on visit).');
  if (nutriRoot && ![NUTRIROOT_SOIL_TEST_BASIS, NUTRIROOT_ALREADY_APPLIED_BASIS].includes(form.nutriRootBasis)) {
    warnings.push('Record the NutriRoot application basis (warning only — recorded on visit).');
  }
  if (nutriRoot && form.nutriRootBasis === NUTRIROOT_SOIL_TEST_BASIS && !String(form.nutriRootSoilTestReference || '').trim()) {
    warnings.push('Enter the P-deficient soil-test report date or file reference (warning only — recorded on visit).');
  }
  return warnings;
}

function closeoutWarnings({ form, rows, slots, ctx, pestCheck, neonicCap }) {
  const warnings = [];
  const hasAwayWatch = (Number(ctx.awayWatch?.requiredPhotos) || 0) > 0;
  if (!hasAwayWatch) {
    if (!slots.front_beds) warnings.push('Add a front beds photo (at least 2 photos recommended).');
    if (!slots.back_landscape) warnings.push('Add a back or side landscape photo (at least 2 photos recommended).');
  }
  warnings.push(...complianceWarnings({ form, rows, ctx }));
  if (pestCheck.evaluation.blockMessage) warnings.push(pestCheck.evaluation.blockMessage);
  for (const hold of neonicCap.holds || []) {
    if (hold) warnings.push(hold);
  }
  return [...new Set(warnings)];
}

const inOptionOrder = (options, set) => options.filter((option) => set.has(option)).join(', ');

// The palm facts ride only on a visit that has palms (the Palms plant group).
// Counts are digits only (the server takes 0 to 9999); empty stays absent.
function palmValues(form) {
  if (!form.plantGroups.has('Palms')) return {};
  const count = (value) => (/^\d{1,4}$/.test(String(value ?? '').trim()) ? String(value).trim() : '');
  const total = count(form.palmCount);
  const large = count(form.palmLarge);
  const types = inOptionOrder(PALM_TYPE_OPTIONS, form.palmTypes);
  const symptoms = inOptionOrder(PALM_SYMPTOM_OPTIONS, form.palmSymptoms);
  return {
    ...(total ? { palm_count_total: total } : {}),
    ...(large ? { palm_count_large: large } : {}),
    ...(types ? { palm_types_seen: types } : {}),
    ...(symptoms ? { palm_symptoms: symptoms } : {}),
  };
}

function nutriRootFindingValues(form, active) {
  if (!active.some((row) => flagsOf(row.product).nutriRoot) || !form.nutriRootBasis) return {};
  const ref = String(form.nutriRootSoilTestReference || '').trim().slice(0, 240);
  return {
    nutriroot_application_basis: form.nutriRootBasis,
    ...(form.nutriRootBasis === NUTRIROOT_SOIL_TEST_BASIS && ref ? { nutriroot_soil_test_reference: ref } : {}),
  };
}

function structuredFindingsValues({ form, active, rows, ctx, applicationArea }) {
  const insect = active.some((row) => flagsOf(row.product).insectFamily);
  const irac = active.some((row) => flagsOf(row.product).needsIracFrac);
  const manualIrac = needsManualIrac(rows, ctx);
  const iracValue = !irac ? '' : (manualIrac ? form.irac : 'Yes');
  const spray = String(form.sprayGallons ?? '').trim();
  return {
    plant_groups: inOptionOrder(PLANT_GROUP_OPTIONS, form.plantGroups),
    ...(form.areas.size ? { areas_treated: applicationArea } : {}),
    landscape_condition: form.condition,
    ...(insect && form.pollinator ? { pollinator_status: form.pollinator } : {}),
    // Yes when the app ran the rotation check (the context loaded its
    // warnings); when manual confirmation was requested, send only what the
    // tech actually selected so unconfirmed visits stay truthful.
    ...(iracValue ? { irac_frac_logged: iracValue } : {}),
    ...nutriRootFindingValues(form, active),
    // Optional internal costing fact (project-types.js spray_mix_gallons);
    // blank stays absent so the typed-findings validator never sees ''.
    // Sent only while a LIQUID product is still on the visit (Codex #6398).
    ...(hasLiquidApplication(active) && spray !== '' ? { spray_mix_gallons: spray } : {}),
    // Optional internal palm facts (project-types.js palm_*), only with the Palms group on.
    ...palmValues(form),
  };
}

function completionBody({ form, rows, photos, preview, previewCurrent, ctx, tipsAvailable, watchChoices = {}, customerText }) {
  const active = rows.filter((row) => row.active);
  const applicationArea = inOptionOrder(AREA_OPTIONS, form.areas);
  const result = previewCurrent ? preview.result : null;
  const watchItems = watchItemsBody(ctx.watchList, watchChoices, flaggedWatchKeys(ctx.watchList, result));
  return {
    visitOutcome: 'completed',
    ...(ctx.visitIdentity ? { expectedVisit: ctx.visitIdentity } : {}),
    products: active.map((row) => {
      const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
      // The treated square feet (numeric, in sq ft) let the server hold a 13-0-13 row to the county cap.
      return { productId: row.productId, applicationMethod: row.method, totalAmount, amountUnit, applicationArea, targets: [], ...(row.needsArea ? { areaValue: Number(row.areaValue), areaUnit: 'sqft' } : {}) };
    }),
    structuredFindings: {
      type: 'tree_shrub',
      values: structuredFindingsValues({ form, active, rows, ctx, applicationArea }),
    },
    completionPhotos: photos.map((photo, index) => ({
      data: photo.data,
      name: photo.name || `service-photo-${index + 1}.jpg`,
      photoType: 'after',
      sortOrder: index,
      capturedAt: photo.capturedAt || null,
      // The slot the shot was taken for; the server keeps it only if it is one
      // of the five, and shows it beside the same slot on the next visit.
      slot: photo.slotKey,
    })),
    // Only a preview of THIS photo set: its signature pins the exact photos.
    ...(result?.scores && result.signature ? {
      treeShrubReview: {
        scores: result.scores,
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
        ...(watchItems.length ? { watchItems } : {}),
      },
    } : watchItems.length ? { treeShrubReview: { watchItems } } : {}),
    technicianNotes: form.note.trim(),
    // Who was home, as the pest and lawn sheets send it (the same field, the same values).
    customerInteraction: form.customerHome,
    techTips: techTipsOf(form, tipsAvailable),
    // Same as the full form (owner ruling): the completion text, the review
    // ask and the pay link go out the way they do from there. The Wrap-up
    // section's choices stand in for these four.
    ...customerText,
  };
}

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
  const ctx = useTreeShrubContext({ base, request, service });
  const submission = useFastCompleteSubmit({
    base, request, serviceId: service?.id, operatorId, invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine: 'tree_shrub', stageLoading: stageWaitingForContext(ctx, service),
  });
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
    <FastCompleteFrame isMobile={isMobile} dialogRef={dialogRef} titleId={titleId} onDismiss={close} suspended={sheetSuspended} {...frameProps}>
      <SheetHeader titleId={titleId} title={done ? 'Tree & shrub complete' : 'Complete tree & shrub'} service={service} visit={ctx.visit} done={!!done} locked={locked} dictationPending={dictationPending} submitting={submitting || wrapChecking} onFullForm={onFullForm} onViewDetails={detailsHandler(ctx, onViewDetails)} onClose={close} />
      <SheetBody service={service} operatorId={operatorId} request={request} ctx={ctx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={setDictationPending} onCompleted={onCompleted} onFullForm={onFullForm} isMobile={isMobile} onWrapChecking={setWrapChecking} collectOnSheet={collectOnSheet} onPaymentOpen={setPaymentOpen} />
    </FastCompleteFrame>
  );
}

const VisitPhotoIdentityContext = createContext(null);

function buildVisitPhotoIdentity(service, ctx, operatorId) {
  return {
    customerId: String(ctx?.visit?.customerId || service?.customerId || '').trim(),
    propertyId: String(ctx?.visit?.propertyId || service?.propertyId || '').trim(),
    operatorId: String(operatorId || '').trim(),
  };
}

function GuidedQueueClearer({ serviceId, response }) {
  useEffect(() => {
    if (Number(response?.completionPhotoUpload?.failed) > 0) return;
    clearGuidedPhotoQueue(serviceId).catch(() => {});
  }, [serviceId, response]);
  return null;
}

function SheetBody({ service, operatorId, request, ctx, submission, locked, dictationPending, onDictationPending, onCompleted, onFullForm, isMobile, onWrapChecking, collectOnSheet, onPaymentOpen }) {
  const visitIdentity = useMemo(() => buildVisitPhotoIdentity(service, ctx, operatorId), [service, ctx, operatorId]);
  if (submission.done) {
    return (
      <SavedView service={service} summary={submission.done.summary} notice={submission.done.notice} response={submission.done.response} onCompleted={() => onCompleted?.(submission.done.response || null)}>
        <GuidedQueueClearer serviceId={service?.id} response={submission.done.response} />
        {collectOnSheet && <CollectPayment result={submission.done.response} service={service} onPaymentOpen={onPaymentOpen} />}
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
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Try again</Button>
        </div>
      </div>
    );
  }
  if (stop) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">{stop}</ActionFeedback>;
  return (
    <VisitPhotoIdentityContext.Provider value={visitIdentity}>
      <StagedSheetBody submission={submission} driveway={service?.driveway} ctx={ctx}>
        <DrivewayProgressStrip driveway={service?.driveway} />
        <TreeShrubForm service={service} request={request} ctx={ctx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} onFullForm={onFullForm} isMobile={isMobile} onWrapChecking={onWrapChecking} />
      </StagedSheetBody>
    </VisitPhotoIdentityContext.Provider>
  );
}

function LandscapeConditionSlot({ show, condition, suggested, locked, onSelect }) {
  if (!show) return null;
  return (
    <ChoiceSection title="Overall landscape condition" columns={3}>
      {CONDITION_OPTIONS.map((label) => (
        <Chip disabled={locked} key={label} label={label === suggested ? `${label} (photo read)` : label} pressed={condition === label} onClick={() => onSelect(label)} />
      ))}
    </ChoiceSection>
  );
}

function TreeShrubForm({ service, request, ctx, submission, locked, dictationPending, onDictationPending, onFullForm, isMobile, onWrapChecking }) {
  const base = `/admin/dispatch/${service?.id}`;
  const phase1 = ctx.fastCompletePhase1 === true;
  const products = useProductRows(ctx);
  const { rows } = products;
  // Watch-list choices by item key: { state: 'seen' | 'not_seen', extent }.
  const [watchChoices, setWatchChoices] = useState({});
  const [form, setForm] = useState(() => ({
    note: '',
    // What the server says was serviced last time, kept to the form's own options.
    plantGroups: new Set(PLANT_GROUP_OPTIONS.filter((option) => (ctx.lastVisit?.plantGroups || []).includes(option))),
    areas: new Set(AREA_OPTIONS.filter((option) => (ctx.lastVisit?.areasTreated || []).includes(option))),
    condition: '', pollinator: '', irac: '', nutriRootBasis: '', nutriRootSoilTestReference: '', tipId: '', customTip: '',
    // Gallons of finished spray mix used this visit (owner 2026-10-21): an
    // optional costing fact for the spray-volume material model, never on
    // the customer report.
    sprayGallons: '',
    // Optional palm facts: counts as typed digits, chips as sets.
    palmCount: '', palmLarge: '', palmTypes: new Set(), palmSymptoms: new Set(),
    customerHome: service?.initialCustomerHome || DEFAULT_CUSTOMER_HOME,
  }));
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  // Each dictated chunk joins what is already in the box.
  const dictating = useDictationSources(onDictationPending);
  const appendNote = useCallback((text) => {
    setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text }));
  }, []);
  const tips = useTipLibrary({ base, request });
  const tipsAvailable = !!tips;
  const photos = usePhotoSlots({ base, request, watchList: Array.isArray(ctx.watchList) && ctx.watchList.length > 0 });
  const picker = useProductPicker({
    products: ctx.products,
    commonProducts: [],
    rows,
    locked: locked || dictationPending,
    isMobile,
    onFullForm,
    onPick: products.addProduct,
    // With a catalog the search sits in the Products section: no sheet to open.
    inline: true,
  });

  const photoList = photos.list;
  const previewCurrent = !!photos.preview && sameSet(photos.preview.photos, photoList);
  // GATE_TS_PEST_CHECK: gate off (no ctx.pestCheck) = no block, nothing sent.
  const pestCheck = usePestCheck({ context: ctx.pestCheck, rows });
  const removeBlocked = (blockedRows) => blockedRows.forEach((row) => products.updateRow(row.productId, { active: false }));
  // Yearly neonicotinoid cap: no ctx.neonicCap (not loaded, or the read failed) = no line and no warning. Warning only — /complete does not refuse.
  const neonicCap = useMemo(() => evaluateNeonicCap(ctx.neonicCap, rows), [ctx.neonicCap, rows]);
  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  const missingReason = addonCheck.holdReason(previewGuard.missingReason(missingRequirement({ form, rows, photos: photoList, photoBusy: photos.busy, ctx, dictationPending })));
  const advisoryWarnings = closeoutWarnings({ form, rows, slots: photos.slots, ctx, pestCheck, neonicCap });
  // "Update inventory, then tap Check stock": the tech re-reads the stock here
  // instead of closing the sheet and losing the photos and note.
  const { hold: stockRow, notices: stockNotices } = stockState(rows, ctx);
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
  // The Wrap-up: the full form's bottom section (the clock above the note, the options below the tips).
  const wrapUp = useWrapUp({ gate: ctx.wrapUp, submission, service, request, base, applicationsRecorded: rowsShowSpray(rows.filter((row) => row.active), (row) => row.method), spotFlagEnabled: phase1, fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking });
  const submit = async () => {
    if (missingReason && !submission.hasPendingBody()) return;
    // The Wrap-up's review checks (the full form's); a stored attempt replays its body unchanged, so they skip it.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    const names = rows.filter((row) => row.active).map((row) => row.name).join(', ');
    submission.submit(
      () => ({ ...withPestCheck(completionBody({ form: addonCheck.withNote(form), rows, photos: photoList, preview: photos.preview, previewCurrent, ctx, tipsAvailable, watchChoices, customerText: wrapUp.fields(CUSTOMER_TEXT_FLAGS) }), pestCheck.payload), ...addonCheck.notDoneField() }),
      `${names || 'Inspection'} · ${inOptionOrder(PLANT_GROUP_OPTIONS, form.plantGroups)}`,
    );
  };
  const active = rows.filter((row) => row.active);
  const insect = active.some((row) => flagsOf(row.product).insectFamily);
  const iracRows = active.some((row) => flagsOf(row.product).needsIracFrac);
  const nutriRootRows = active.filter((row) => flagsOf(row.product).nutriRoot);
  const nutriRootSoilTestEligible = nutriRootRows.some((row) => flagsOf(row.product).nutriRootSoilTestEligible);
  const suggested = previewCurrent && CONDITION_OPTIONS.includes(photos.preview.result?.suggestedCondition)
    ? photos.preview.result.suggestedCondition
    : '';

  return (
    <div className="tech-visit-form-area">
      <div className="tech-visit-body" {...picker.coverProps}>
        {wrapUp.enabled && (
          <ClockHeader enabled={phase1} service={service} standardMinutes={25}>
            <TimeOnSite since={service?.onSiteAt} />
          </ClockHeader>
        )}
        <fieldset className="tech-visit-form" disabled={locked}>
          <LastTechHandoffStrip enabled={phase1} handoff={ctx.lastTechHandoff} />
          <CustomerMessages enabled={phase1} found={ctx.customerMessages} />
          <HotspotMemoryStrip enabled={phase1} hotspots={ctx.hotspotMemory} />
          <CustomerRequestStrip enabled={phase1} request={ctx.customerRequest} />
          {ctx.reminders.map((text) => <p key={text} className="tech-visit-muted" role="status">{text}</p>)}
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={appendNote} onDictationPending={dictating.note} serviceId={service?.id} locked={locked} micInside />
          <PhotosSection photos={photos} lastPhotos={ctx.lastVisitPhotos} previewCurrent={previewCurrent} locked={locked || dictationPending} />
          <LandscapeConditionSlot show={phase1} condition={form.condition} suggested={suggested} locked={locked} onSelect={(label) => setField('condition', label)} />
          {ctx.watchList && ctx.watchList.length > 0 && (
            <WatchListSection
              list={ctx.watchList}
              flagged={flaggedWatchKeys(ctx.watchList, previewCurrent ? photos.preview.result : null)}
              analyzed={previewCurrent}
              readComplete={previewCurrent && photos.preview.result?.watchSignalsComplete === true}
              choices={watchChoices}
              onChoices={setWatchChoices}
              locked={locked || dictationPending}
            />
          )}
          <PestCheckSection state={pestCheck} locked={locked} onRemoveBlocked={removeBlocked} />
          <ProductsSection ctx={ctx} products={products} form={form} setField={setField} neonicLines={neonicCap.lines} locked={locked} other={picker.button} popover={picker.popover} inlineSearch={picker.inlineSearch} />
          {hasLiquidApplication(rows) && (
            <SprayGallonsSection value={form.sprayGallons} locked={locked} showPresets={phase1} onChange={(value) => setField('sprayGallons', value)} />
          )}
          {(insect || iracRows) && (
            <ComplianceSection form={form} setField={setField} insect={insect} iracRows={iracRows} manualIrac={needsManualIrac(rows, ctx)} locked={locked} />
          )}
          {nutriRootRows.length > 0 && (
            <>
              <ChoiceSection title="NutriRoot application basis" columns={1}>
                {[
                  ...(nutriRootSoilTestEligible ? [NUTRIROOT_SOIL_TEST_BASIS] : []),
                  NUTRIROOT_ALREADY_APPLIED_BASIS,
                ].map((basis) => (
                  <Chip
                    disabled={locked}
                    key={basis}
                    label={basis}
                    pressed={form.nutriRootBasis === basis}
                    onClick={() => setField('nutriRootBasis', form.nutriRootBasis === basis ? '' : basis)}
                  />
                ))}
              </ChoiceSection>
              {form.nutriRootBasis === NUTRIROOT_SOIL_TEST_BASIS && (
                <div className="tech-visit-choice-section">
                  <label className="tech-product-editor-label" htmlFor="tree-shrub-nutriroot-soil-test-reference">Soil-test report date / file reference</label>
                  <Input
                    id="tree-shrub-nutriroot-soil-test-reference"
                    className="tech-visit-control"
                    value={form.nutriRootSoilTestReference}
                    maxLength={240}
                    disabled={locked}
                    placeholder="e.g. UF report 2026-10-14, customer file"
                    onChange={(event) => setField('nutriRootSoilTestReference', event.target.value)}
                  />
                </div>
              )}
            </>
          )}
          <ChoiceSection title={insect ? 'Host / plant groups serviced' : 'Plant groups serviced'} columns={2}>
            {PLANT_GROUP_OPTIONS.map((label) => (
              <Chip disabled={locked} key={label} label={label} pressed={form.plantGroups.has(label)} onClick={() => setField('plantGroups', toggleInSet(form.plantGroups, label))} />
            ))}
          </ChoiceSection>
          <PalmsSection form={form} setField={setField} locked={locked} lastPalms={ctx.lastPalms} />
          <ChoiceSection title="Areas treated" columns={2}>
            {AREA_OPTIONS.map((label) => (
              <Chip disabled={locked} key={label} label={label} pressed={form.areas.has(label)} onClick={() => setField('areas', toggleInSet(form.areas, label))} />
            ))}
          </ChoiceSection>
          <LandscapeConditionSlot show={!phase1} condition={form.condition} suggested={suggested} locked={locked} onSelect={(label) => setField('condition', label)} />
          <TreatmentAddonsSection check={addonCheck} locked={locked} />
          <CustomerHomeSection value={form.customerHome} locked={locked} onChange={(value) => { setField('customerHome', value); service?.driveway?.onCustomerHomeChange?.(value); }} />
          {tipsAvailable && (
            <TipSection
              quiet
              library={tips}
              tipId={form.tipId}
              customTip={form.customTip}
              locked={locked}
              onPick={(id) => setForm((prev) => ({ ...prev, tipId: prev.tipId === id ? '' : id, customTip: '' }))}
              onCustom={(value) => setForm((prev) => ({ ...prev, customTip: value, tipId: value.trim() ? '' : prev.tipId }))}
              mic={{ serviceId: service?.id, onPendingChange: dictating.tip }}
            />
          )}
          <CollapsibleWrapUp enabled={phase1} wrapUp={wrapUp} />
        </fieldset>
        {advisoryWarnings.length > 0 && (
          <div className="tech-visit-choice-section" data-testid="tree-shrub-closeout-warnings">
            {advisoryWarnings.map((warning) => (
              <p key={warning} className="tech-visit-muted tech-visit-status--warn" role="status">{warning}</p>
            ))}
          </div>
        )}
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </div>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        missingReason={missingReason}
        warn={!!stockRow} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />}
        label="Complete tree & shrub"
        onSubmit={submit}
        coverProps={picker.coverProps}
      >
        <StockNotices rows={stockNotices} checking={checkingStock} locked={locked} onCheck={checkStock} />
        {stockRow && !locked && (
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" loading={checkingStock} onClick={checkStock}>Check stock</Button>
        )}
      </CompleteFooter>
      {picker.sheet}
    </div>
  );
}

function parseDispatchServiceId(base) {
  const parts = String(base || '').split('/');
  return parts[1] === 'admin' && parts[2] === 'dispatch' && parts[3] && parts[3] !== 'undefined' ? parts[3] : '';
}

// The five photo slots, the Analyze read, and what it flagged. `slots` is
// slot key -> prepared photo; `list` is the photos in slot order, the order
// the server scores and records them.
function usePhotoSlots({ base, request, watchList = false }) {
  const serviceId = parseDispatchServiceId(base);
  const visitIdentity = useContext(VisitPhotoIdentityContext);
  const [slots, setSlots] = useState({});
  const [busyKeys, setBusyKeys] = useState(() => new Set());
  const [errors, setErrors] = useState({});
  const [preview, setPreview] = useState(null);
  const [analysis, setAnalysis] = useState({ busy: false, error: '' });
  // A read that comes back after the photos changed describes photos that are
  // no longer there; only the latest request may land.
  const readSequence = useRef(0);
  const list = useMemo(
    () => PHOTO_SLOTS.filter((slot) => slots[slot.key]).map((slot) => ({ ...slots[slot.key], slotKey: slot.key })),
    [slots],
  );

  // Any photo change drops the read and its tiles: the signature pins the
  // exact photo set.
  const photosChanged = useCallback(() => {
    readSequence.current += 1;
    setPreview(null);
    setAnalysis({ busy: false, error: '' });
  }, []);
  const setPhoto = useCallback((key, photo) => {
    photosChanged();
    setSlots((prev) => {
      const next = { ...prev };
      if (photo) next[key] = photo;
      else delete next[key];
      return next;
    });
  }, [photosChanged]);
  const setSlotBusy = useCallback((key, isBusy) => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (isBusy) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const addPhoto = useCallback(async (key, file) => {
    setErrors((prev) => ({ ...prev, [key]: '' }));
    setSlotBusy(key, true);
    try {
      const prepared = await prepareCompletionPhoto(file);
      setPhoto(key, prepared);
      if (serviceId) {
        await saveGuidedPhoto(serviceId, { id: `${key}-${Date.now()}`, slot: key, data: prepared.data, name: prepared.name, capturedAt: prepared.capturedAt }, visitIdentity).catch(() => {});
      }
    } catch (err) {
      setErrors((prev) => ({ ...prev, [key]: err?.message || 'Could not prepare that photo.' }));
    }
    setSlotBusy(key, false);
  }, [setPhoto, setSlotBusy, serviceId, visitIdentity]);

  const analyze = useCallback(async () => {
    const analyzed = list.map((photo) => photo.data);
    const sequence = ++readSequence.current;
    setAnalysis({ busy: true, error: '' });
    try {
      const result = await request(`${base}/tree-shrub/assess-preview`, {
        method: 'POST',
        // watchList: ask for the watch read only when this sheet shows the list.
        body: JSON.stringify({ photos: analyzed.map((data) => ({ data })), ...(watchList && { watchList: true }) }),
      });
      if (sequence !== readSequence.current) return;
      // Only a read that scored EVERY photo is reviewable: /complete trusts the
      // tech's decisions only when scoredCount covers the submitted set, and
      // otherwise re-scores, which would drop a rejection the tech made here.
      if (result?.scores && Number(result.scoredCount) === analyzed.length) {
        setPreview({ photos: analyzed, result, rejected: new Set() });
        setAnalysis({ busy: false, error: '' });
      } else {
        setAnalysis({ busy: false, error: 'The photo read could not score these photos. You can still complete; they are scored when the visit is saved.' });
      }
    } catch {
      if (sequence !== readSequence.current) return;
      setAnalysis({ busy: false, error: 'The photo read is unavailable right now. You can still complete; the photos are scored when the visit is saved.' });
    }
  }, [base, request, list]);

  const toggleRejected = useCallback((key) => {
    setPreview((prev) => (prev ? { ...prev, rejected: toggleInSet(prev.rejected, key) } : prev));
  }, []);
  const clearPhoto = useCallback((key) => {
    setPhoto(key, null);
    if (serviceId) removeGuidedSlot(serviceId, key, visitIdentity).catch(() => {});
  }, [setPhoto, serviceId, visitIdentity]);
  return { serviceId, visitIdentity, slots, list, busy: busyKeys.size > 0, busyKeys, errors, preview, analysis, setPhoto, setSlotBusy, addPhoto, clearPhoto, analyze, toggleRejected };
}

function restoreSavedSlotPhotos(saved, photos) {
  for (const p of saved || []) {
    if (!SLOT_KEYS.has(p.slot) || photos.slots[p.slot] || !p.data) continue;
    photos.setPhoto(p.slot, { data: p.data, name: p.name || `${p.slot}.jpg`, capturedAt: p.capturedAt || null });
  }
}

function PhotosSection({ photos, lastPhotos, previewCurrent, locked }) {
  const { serviceId, visitIdentity } = photos;
  const count = photos.list.length;
  const result = previewCurrent ? photos.preview.result : null;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Photos</h3>
        <span className="tech-visit-muted">{`${count} added`}</span>
      </div>
      {serviceId && (
        <GuidedPhotoCapture
          serviceId={serviceId}
          visitIdentity={visitIdentity}
          mode="tree_shrub"
          disabled={locked}
          externalSlots={photos.slots}
          onBusyChange={(slotKey, isBusy) => photos.setSlotBusy(slotKey, isBusy)}
          onCapturePrepared={(slotKey, prepared) => photos.setPhoto(slotKey, prepared)}
          onRemoveSlot={(slotKey) => photos.clearPhoto(slotKey)}
          onRestorePhotos={(saved) => restoreSavedSlotPhotos(saved, photos)}
        />
      )}
      <div className="tech-ts-slots">
        {PHOTO_SLOTS.map((slot) => (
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
      <div className="tech-visit-actions">
        <Button
          type="button"
          variant="secondary"
          className="tech-visit-action tech-visit-wide"
          loading={photos.analysis.busy}
          disabled={locked || count < 2 || photos.busy}
          onClick={photos.analyze}
        >
          {result ? 'Analyze again' : 'Analyze photos'}
        </Button>
      </div>
      {photos.analysis.error && <p className="tech-visit-muted" role="status">{photos.analysis.error}</p>}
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

function PhotoSlot({ slot, photo, last, busy, error, locked, onFile, onClear }) {
  const inputRef = useRef(null);
  // An expired or broken link shows nothing rather than a broken image.
  const [lastBroken, setLastBroken] = useState(false);
  const captionId = useId();
  return (
    <div className="tech-ts-slot">
      <div className="tech-ts-slot-head">
        <span className="tech-ts-slot-label">{slot.label}</span>
        <span className="tech-visit-muted">{slot.when}</span>
      </div>
      {photo ? (
        <img className="tech-ts-slot-image" src={photo.data} alt={`${slot.label} photo`} />
      ) : null}
      <p id={captionId} className="tech-visit-muted">{slot.caption}</p>
      <input
        ref={inputRef}
        type="file"
        accept="image/*"
        className="sr-only"
        tabIndex={-1}
        aria-label={`${slot.label} photo file`}
        disabled={locked}
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) onFile(file);
        }}
      />
      <div className="tech-ts-slot-actions">
        {last && !lastBroken && (
          <figure className="tech-ts-slot-last">
            <img
              className="tech-ts-slot-last-image"
              src={last.url}
              alt={`${slot.label}, last visit`}
              loading="lazy"
              onError={() => setLastBroken(true)}
            />
            <figcaption className="tech-visit-muted">{`Last time${shortDate(last.takenAt) ? ` · ${shortDate(last.takenAt)}` : ''}`}</figcaption>
          </figure>
        )}
        <Button
          type="button"
          variant="secondary"
          className="tech-visit-action"
          aria-describedby={captionId}
          loading={busy}
          disabled={locked || busy}
          onClick={() => inputRef.current?.click()}
        >
          {photo ? `Retake ${slot.label}` : `Add ${slot.label} photo`}
        </Button>
        {photo && (
          <Button type="button" variant="ghost" className="tech-visit-action" disabled={locked || busy} onClick={onClear}>{`Remove ${slot.label} photo`}</Button>
        )}
      </div>
      {error && <p className="tech-visit-warning" role="alert">{error}</p>}
    </div>
  );
}

// The watch-list keys the current photo read flagged, kept to this month's list.
function flaggedWatchKeys(list, result) {
  const onList = new Set((list || []).map((item) => item.key));
  return new Set((Array.isArray(result?.watchSignals) ? result.watchSignals : [])
    .filter((key) => typeof key === 'string' && onList.has(key)));
}

// The seasonal watch list: what the read flagged (Seen / Not seen), anything
// else the tech adds as seen, and an optional extent on a seen item.
function WatchListSection({ list, flagged, analyzed, readComplete, choices, onChoices, locked }) {
  const [adding, setAdding] = useState(false);
  const flaggedItems = list.filter((item) => flagged.has(item.key));
  const added = list.filter((item) => !flagged.has(item.key) && choices[item.key]?.state === 'seen');
  const addable = list.filter((item) => !flagged.has(item.key) && choices[item.key]?.state !== 'seen');
  // Tapping the chosen answer again goes back to undecided.
  const setState = (key, state) => onChoices((prev) => {
    const next = { ...prev };
    if (prev[key]?.state === state) delete next[key];
    else next[key] = { state, extent: state === 'seen' ? prev[key]?.extent || null : null };
    return next;
  });
  const setExtent = (key, extent) => onChoices((prev) => ({
    ...prev, [key]: { ...prev[key], extent: prev[key]?.extent === extent ? null : extent },
  }));
  const remove = (key) => onChoices((prev) => {
    const next = { ...prev };
    delete next[key];
    return next;
  });
  return (
    <section className="tech-visit-choice-section" aria-label={WATCH_TITLE}>
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">{WATCH_TITLE}</h3>
      </div>
      {analyzed && readComplete && flaggedItems.length === 0 && (
        <p className="tech-visit-muted" role="status">The photo read flagged nothing on this list.</p>
      )}
      {analyzed && !readComplete && (
        <p className="tech-visit-muted" role="status">The photo read did not check this list. Add anything you saw.</p>
      )}
      <div className="tech-ts-findings">
        {flaggedItems.map((item) => (
          <WatchTile
            key={item.key}
            item={item}
            title={item.signal}
            choice={choices[item.key]}
            locked={locked}
            onState={(state) => setState(item.key, state)}
            onExtent={(extent) => setExtent(item.key, extent)}
          />
        ))}
        {added.map((item) => (
          <WatchTile
            key={item.key}
            item={item}
            title={item.label}
            choice={choices[item.key]}
            locked={locked}
            onExtent={(extent) => setExtent(item.key, extent)}
            onRemove={() => remove(item.key)}
          />
        ))}
      </div>
      {addable.length > 0 && (
        <Button
          type="button"
          variant="secondary"
          className="tech-visit-action tech-visit-wide"
          aria-expanded={adding}
          disabled={locked}
          onClick={() => setAdding((open) => !open)}
        >
          Add from watch list
        </Button>
      )}
      {adding && addable.length > 0 && (
        <div className="tech-visit-tile-grid tech-visit-tile-grid--2">
          {addable.map((item) => (
            <Chip disabled={locked} key={item.key} label={item.label} onClick={() => setState(item.key, 'seen')} />
          ))}
        </div>
      )}
    </section>
  );
}

// One watch item. A flagged item has Seen / Not seen; an added one has Remove.
// A seen item takes an extent, except a refer-only one, which only says to call.
function WatchTile({ item, title, choice, locked, onState, onExtent, onRemove }) {
  const seen = choice?.state === 'seen';
  return (
    <div className={cn('tech-visit-card tech-ts-finding', choice?.state === 'not_seen' && 'tech-ts-finding--rejected')}>
      <p className="tech-ts-finding-label">{title}</p>
      {onState && (
        <div className="tech-visit-tile-grid tech-visit-tile-grid--2">
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-product" aria-pressed={seen} aria-label={`Seen: ${item.label}`} disabled={locked} onClick={() => onState('seen')}>Seen</Button>
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-product" aria-pressed={choice?.state === 'not_seen'} aria-label={`Not seen: ${item.label}`} disabled={locked} onClick={() => onState('not_seen')}>Not seen</Button>
        </div>
      )}
      {seen && item.referOnly && <p className="tech-ts-finding-label" role="status">{WATCH_REFER_LINE}</p>}
      {seen && !item.referOnly && (
        <div className="tech-visit-tile-grid tech-visit-tile-grid--3">
          {WATCH_EXTENTS.map((extent) => (
            <Button
              key={extent.value}
              type="button"
              variant="secondary"
              className="tech-visit-action tech-visit-product"
              aria-pressed={choice.extent === extent.value}
              aria-label={`${extent.label}: ${item.label}`}
              disabled={locked}
              onClick={() => onExtent(extent.value)}
            >
              {extent.label}
            </Button>
          ))}
        </div>
      )}
      {onRemove && (
        <Button type="button" variant="ghost" className="tech-visit-action" aria-label={`Remove ${item.label}`} disabled={locked} onClick={onRemove}>Remove</Button>
      )}
    </div>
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
  const phase1 = ctx.fastCompletePhase1 === true;
  const sectionWarnings = ctx.warnings.filter((warning) => warning.productId == null);
  const eligibleMonthRows = phase1 ? rows.filter((row) => !row.added && !row.active && !row.npBlackout && !row.heldReason) : [];
  const applyMonthMix = () => {
    eligibleMonthRows.forEach((row) => updateRow(row.productId, { active: true }));
  };
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Products used</h3>
      </div>
      {inlineSearch}
      {sectionWarnings.map((warning) => (
        <p key={`${warning.type}-${warning.productId}-${warning.message}`} className="tech-visit-warning" role="status"><WarningIcon /> {warning.message}</p>
      ))}
      {eligibleMonthRows.length > 0 && (
        <Button
          type="button"
          variant="secondary"
          className="tech-visit-action tech-visit-wide"
          disabled={locked}
          onClick={applyMonthMix}
        >
          {`Apply this month’s mix: ${eligibleMonthRows.map(mixRowSummary).join(', ')}`}
        </Button>
      )}
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-product-lines--suggested">
        {rows.map((row) => (
          <ProductTile key={row.productId} row={row} locked={locked} onClick={() => updateRow(row.productId, { active: !row.active })} />
        ))}
      </div>
      {rows.filter((row) => row.active).map((row) => (
        <ProductEditor
          key={row.productId}
          row={row}
          suggestedDose={suggestedTreeShrubDose(row, {
            bedSqft: ctx.bedSqft,
            palmCount: form?.palmCount,
            palmLarge: form?.palmLarge,
            lastPalms: ctx.lastPalms,
          })}
          form={form}
          setField={setField}
          warnings={ctx.warnings.filter((warning) => warning.productId != null && String(warning.productId) === String(row.productId))}
          neonicLine={neonicLines[row.productId]}
          heldLine={heldLine(row, ctx.monthProductHolds)}
          locked={locked}
          quickAmounts={phase1}
          onChange={(patch) => updateRow(row.productId, patch)}
          onRemove={() => removeRow(row.productId)}
        />
      ))}
      {!inlineSearch && <OtherProductButton {...other} popover={popover} />}
    </section>
  );
}

// A product tile names what goes on the record. A suggestion starts off; a
// product in the N/P summer blackout displays its warning and can still be
// selected so the technician is never blocked from recording what was applied.
function ProductTile({ row, locked, onClick }) {
  let detail = 'Tap if applied';
  if (row.active) detail = hasAmount(row) ? amountText(row.totalAmount, row.amountUnit) : 'How much?';
  else if (row.npBlackout) detail = NP_BLACKOUT_TEXT;
  else if (row.heldReason) detail = `Held: ${String(row.heldReason).replace(/\.\s*$/, '')}`;
  return (
    <ProductTileButton
      row={row}
      detail={detail}
      off={!row.active}
      added={row.added && row.active}
      ariaProps={{ 'aria-pressed': row.active }}
      disabled={locked}
      onClick={onClick}
    />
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

// An applied product: how much (blank until the tech enters it, or last
// time's amount, labeled), how it went down, and the server's warnings for it.
function ProductEditor({ row, suggestedDose = null, form = null, setField = null, warnings, neonicLine, heldLine, locked, quickAmounts = false, onChange, onRemove }) {
  const nameId = useId();
  const amountId = useId();
  const areaId = useId();
  const methodId = useId();
  const choices = METHOD_CHOICES.some((choice) => choice.value === row.method)
    ? METHOD_CHOICES
    : [...METHOD_CHOICES, { value: row.method, label: methodLabel(row.method) }];
  return (
    <div role="group" aria-labelledby={nameId} className="tech-product-editor">
      <div className="tech-product-editor-head">
        <h4 id={nameId} className="tech-product-editor-name">{row.name}</h4>
        <span className="tech-visit-muted">{[categoryLabel(row.product), row.added ? 'added by you' : 'this month'].filter(Boolean).join(' · ')}</span>
      </div>
      <PalmDoseHelper row={row} form={form} setField={setField} locked={locked} />
      <AmountEntry id={amountId} row={row} locked={locked} quickAmounts={quickAmounts} suggestedDose={suggestedDose} onChange={onChange} />
      {row.needsArea && (
        <div>
          <label className="tech-product-editor-label" htmlFor={areaId}>Treated square feet</label>
          <input
            id={areaId}
            className="ui-control tech-visit-control"
            type="number"
            inputMode="decimal"
            min="0"
            step="1"
            value={row.areaValue}
            disabled={locked}
            placeholder="Enter bed square feet"
            onChange={(e) => onChange({ areaValue: e.target.value })}
          />
          <p className="tech-visit-muted">County limit: 0.75 lb per 100 sq ft of bed.</p>
          {bedFeedLine(row) && <p className="tech-visit-muted" role="status">{bedFeedLine(row)}</p>}
        </div>
      )}
      {neonicLine && <p className="tech-visit-muted" role="status">{neonicLine}</p>}
      {heldLine && <p className="tech-visit-muted" role="status">{heldLine}</p>}
      {row.fromLast && <p className="tech-visit-muted">last time</p>}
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
        <p className="tech-visit-muted">{`How: ${methodLabel(row.method)}`}</p>
      )}
      {row.npBlackout && (
        <p className="tech-visit-warning" role="status"><WarningIcon /> {NP_BLACKOUT_TEXT}</p>
      )}
      {warnings.map((warning) => (
        <p key={`${warning.type}-${warning.productId}-${warning.message}`} className="tech-visit-warning" role="status"><WarningIcon /> {warning.message}</p>
      ))}
      {row.added && (
        <div className="tech-product-editor-actions">
          <Button type="button" variant="secondary" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
        </div>
      )}
    </div>
  );
}

// The compliance taps the server's checks need, only when a product on the
// sheet calls for them.
// Gallons of finished mix used on the visit (owner 2026-10-21): the one
// number that lets the office re-derive Tree & Shrub material from label
// carrier volume instead of a per-bed-sqft guess. Optional; office-only.
// Collapsed by default, nothing required: it only records what the tech sees on
// the palms (office-only facts for the estimate check and the palm plan).
// "None seen" clears the other symptoms, and any other symptom clears it.
// Last visit's palm facts with a one-tap "Same as last visit": it fills the
// counts and types (never the symptoms, which belong to one visit), and the tech
// can still change any of them. Nothing is filled until the tech taps it.
function LastPalmCount({ lastPalms, setField, locked }) {
  const day = shortDay(lastPalms.serviceDate);
  const large = lastPalms.large === null ? '' : `, ${lastPalms.large} large`;
  const types = lastPalms.types.length ? ` · ${lastPalms.types.join(', ')}` : '';
  const useLast = () => {
    setField('palmCount', String(lastPalms.count));
    setField('palmLarge', lastPalms.large === null ? '' : String(lastPalms.large));
    setField('palmTypes', new Set(lastPalms.types));
  };
  return (
    <div className="tech-visit-section-head">
      <p className="tech-visit-muted">{`Last count${day ? ` (${day})` : ''}: ${lastPalms.count} palm${lastPalms.count === 1 ? '' : 's'}${large}${types}`}</p>
      <Button type="button" variant="secondary" className="tech-visit-action" disabled={locked} onClick={useLast}>Same as last visit</Button>
    </div>
  );
}

function PalmsSection({ form, setField, locked, lastPalms }) {
  const panelId = useId();
  const totalId = useId();
  const totalHintId = useId();
  const largeId = useId();
  const [open, setOpen] = useState(false);
  const digits = (value) => value.replace(/\D/g, '').slice(0, 4);
  const toggleSymptom = (label) => {
    const next = toggleInSet(form.palmSymptoms, label);
    if (label === NO_PALM_SYMPTOMS) setField('palmSymptoms', next.has(label) ? new Set([label]) : next);
    else { next.delete(NO_PALM_SYMPTOMS); setField('palmSymptoms', next); }
  };
  if (!form.plantGroups.has('Palms')) return null;
  return (
    <section className="tech-visit-choice-section">
      <Button
        type="button"
        variant="secondary"
        className="tech-visit-action tech-visit-wide"
        aria-expanded={open}
        aria-controls={panelId}
        disabled={locked}
        onClick={() => setOpen((prev) => !prev)}
      >
        {`Palms (optional)${lastPalms ? ` · last count ${lastPalms.count}` : ''} ${open ? '−' : '+'}`}
      </Button>
      {open && (
        <div id={panelId}>
          {lastPalms && <LastPalmCount lastPalms={lastPalms} setField={setField} locked={locked} />}
          <div className="tech-visit-section-head">
            <h3 className="tech-visit-section-title"><label htmlFor={totalId}>Palms on property (all sizes)</label></h3>
          </div>
          <input
            id={totalId}
            className="ui-control tech-visit-control"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={form.palmCount}
            disabled={locked}
            aria-describedby={totalHintId}
            onChange={(e) => setField('palmCount', digits(e.target.value))}
          />
          <p id={totalHintId} className="tech-visit-muted">Count a clump or a multi-trunk palm as one palm.</p>
          <div className="tech-visit-section-head">
            <h3 className="tech-visit-section-title"><label htmlFor={largeId}>Large palms (canopy wider than about 15 ft)</label></h3>
          </div>
          <input
            id={largeId}
            className="ui-control tech-visit-control"
            type="text"
            inputMode="numeric"
            autoComplete="off"
            value={form.palmLarge}
            disabled={locked}
            onChange={(e) => setField('palmLarge', digits(e.target.value))}
          />
          <ChoiceSection title="Palm types seen" columns={2}>
            {PALM_TYPE_OPTIONS.map((label) => (
              <Chip disabled={locked} key={label} label={label} pressed={form.palmTypes.has(label)} onClick={() => setField('palmTypes', toggleInSet(form.palmTypes, label))} />
            ))}
          </ChoiceSection>
          <ChoiceSection title="Palm symptoms seen" columns={1}>
            {PALM_SYMPTOM_OPTIONS.map((label) => (
              <Chip disabled={locked} key={label} label={label} pressed={form.palmSymptoms.has(label)} onClick={() => toggleSymptom(label)} />
            ))}
          </ChoiceSection>
        </div>
      )}
    </section>
  );
}

const SPRAY_GALLON_PRESETS = ['5', '10', '15', '20', '25'];

function SprayGallonsSection({ value, locked, showPresets = false, onChange }) {
  const id = useId();
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title"><label htmlFor={id}>Spray mix used (gallons, office only)</label></h3>
      </div>
      {showPresets && (
        <div className="tech-speed-chips" role="group" aria-label="Spray mix gallons presets">
          {SPRAY_GALLON_PRESETS.map((gal) => (
            <Chip
              key={gal}
              disabled={locked}
              label={`${gal} gal`}
              pressed={String(value ?? '').trim() === gal}
              onClick={() => onChange(gal)}
            />
          ))}
        </div>
      )}
      <input
        id={id}
        className="ui-control tech-visit-control"
        type="number"
        inputMode="decimal"
        min="0"
        step="0.5"
        value={value}
        disabled={locked}
        placeholder="e.g. 5"
        onChange={(e) => onChange(e.target.value)}
      />
    </section>
  );
}

function ComplianceSection({ form, setField, insect, iracRows, manualIrac, locked }) {
  return (
    <>
      {insect && (
        <ChoiceSection title="Flowering / bee status" columns={1}>
          {POLLINATOR_OPTIONS.map((label) => (
            <Chip disabled={locked} key={label} label={label} pressed={form.pollinator === label} onClick={() => setField('pollinator', label)} />
          ))}
        </ChoiceSection>
      )}
      {manualIrac && (
        <ChoiceSection title="IRAC / FRAC rotation checked & logged" columns={2}>
          {['Yes', 'No'].map((label) => (
            <Chip disabled={locked} key={label} label={label} pressed={form.irac === label} onClick={() => setField('irac', label)} />
          ))}
        </ChoiceSection>
      )}
      {iracRows && !manualIrac && <p className="tech-visit-muted">IRAC / FRAC rotation checked by the app.</p>}
    </>
  );
}
