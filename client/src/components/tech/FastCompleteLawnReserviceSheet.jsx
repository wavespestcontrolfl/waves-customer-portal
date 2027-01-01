// client/src/components/tech/FastCompleteLawnReserviceSheet.jsx
//
// Fast Complete for LAWN RE-SERVICES (lawn_re_service, the free between-visit
// lawn callback): one phone screen instead of the long typed lawn form. It
// shares its frame, header, saved view, note, product picker, amount entry and
// footer with the pest and Tree & Shrub sheets (FastCompleteParts.jsx) and
// their /complete submit (hooks/useFastCompleteSubmit.js).
//
// The visit stays a TYPED one_time_lawn_treatment completion: the sheet sends
// that type's structuredFindings through the full /admin/dispatch/:id/complete,
// so every server rule still runs, with no findings: the sheet asks only what was
// applied (owner 2026-12-26), never what a product was for, which side of the lawn
// it went on, how heavy the weeds were or the lawn's condition.
//
// Nothing is assumed applied. The products this property's last lawn visit
// recorded are SUGGESTION tiles, off until tapped; an amount fills only from
// what that visit recorded (labeled "last time"), else it is blank and
// required. "+ Other product" adds any catalog product.
//
// Each row carries the method the tech really used, never a guess. A last-visit
// tile starts on the method that visit recorded (when the server offers it); an
// added product, or a tile with no usable recorded method, starts with none and
// Complete waits for a tap. The methods come from the server's context (exactly
// what /complete accepts for a lawn row, with its own verdict on which need a
// measured area). A row whose method needs square feet asks for them, prefilled
// only from a fact and labeled: what that product recorded last time, else the
// property's lawn size. Otherwise blank and required. Spot rows send no area.
//
// Customer text: the sheet sends the full typed form's own default (completion
// text on, pay link on), minus the review ask the owner kept off re-services.
// customerRecapMode is NOT sent: the fixed recap text is pest-only by design.
//
// Context, visit identity and the catalog come from GET
// /admin/dispatch/:id/lawn-reservice/fast-context (404 {enabled:false} when the
// gate is off, 409 when the visit is no longer a lawn re-service: this visit
// then needs the full form).
import { atVisitRate, visitRate, visitRateIn } from '../../lib/visit-rates';
import React, { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CustomerContact } from './FastCompleteLawnSheet';
import useVisitPicks from './useVisitPicks';
import { useQuiet } from '../ProductWarnings';
import { fieldName } from '../../lib/field-names';
import { bahiaStop, mixingOnly, withoutLimit } from '../../lib/quiet-notes';
import { customerMessagesFromContext } from './CustomerMessages';
import VisitCapture from './VisitCapture';
import VisitPhotoReview from './VisitPhotoReview';
import { SheetEditedContext } from './FastCompleteHeaderParts';
import { useStopPart } from './useStopPart';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { grassWarningsForProduct } from '../../lib/lawn-product-grass-warnings';
import { rowsShowSpray } from '../../lib/spray-evidence';
import { reentryProductsOf } from '../../lib/fast-complete-wrap-up';
import { WrapUpClock, WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import CloseoutExtras from './CloseoutExtras';
import FastCompleteReserviceAsks, { useReserviceAsks, withAsksHold } from './FastCompleteReserviceAsks';
import {
  hasAmount, measureUnit, productUnits, stockHolds,
} from '../../lib/fast-complete-products';
import { submittedAmount } from '../../lib/measure-units';
import { prefillRateCeiling, resolveRatePrefill } from '../../lib/product-rate-prefill';
import { recordedDimension } from '../../lib/fast-complete-products';
import { inUsageUnit, lawnAmountText, lawnRateText, spotAmountText } from '../../lib/lawn-sheet-rows';
import { asksSqft, entryRecord, pastLawn, recordedSqft, tankGallons } from '../../lib/lawn-spray-entry';
import { areaOf, isAreaApart, sqftBoxOf, stamped, strengthOf, workedRows } from '../../lib/lawn-reservice-entry';
import { areaRateOf, atSprayedGallons, sprayAsk, tankRateOf } from '../../lib/spray-gallons';
import LawnEntryAsks from './LawnEntryAsks';
import { gallonsText } from '../../lib/pest-tanks';
import { MAX_GALLONS, gallonsDose, gallonsOf, mixKeyOf, perGallonLine, weedSpotAsk } from '../../lib/lawn-weed-gallons';
import {
  CLOSED_VISIT_STATUSES, CompleteFooter, FastCompleteFrame, MethodSection, OtherProductButton, RecoveredCompletion, fittingChoices, refusalWithoutContext, startMethodFor, submissionHolds, SavedView, useFastCompleteCloseGuard,
  VisitBody, SheetHeader, VisitNote, isSendableRateUnit, useProductPicker, visitChangedSinceSchedule, detailsHandler, offersFullForm,
  SEND_LABEL,
} from './FastCompleteParts';
import LawnProductLine from './LawnProductLine';
import { initialCustomerHomeOf } from './SameDrivewayParts';
import { useCustomerFromNote } from './TalkVisitLines';
import { ProductSlides } from './ProductList';
import ProductsHead from './ProductsHead';
import {
  NoteProductsFill, VoiceFillReview, useLawnVoiceFill, useNoteClip,
} from './FastCompleteVoiceFill';
import { useDictationOutcome } from '../../lib/dictationOutcome';
import {
  HandoffAndMessages, StagedSheetBody, handoffFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck,
} from './FastCompleteSpeedParts';
import { Button, ActionFeedback } from '../ui';
import '../../styles/tech-workflow.css';
import { useDraftRows, useDraftState } from '../../hooks/useSheetDraft';

// The completion text the full typed form posts by default for this visit
// (SchedulePage: sendSms starts true; includePayLink is true whenever there is
// no invoice to link). The review ask is the one flag that differs: the owner
// kept it off re-services (the pest sheet's rule), so it is false here. With the
// Wrap-up, a re-service asks for a review by
// default (owner 2026-10-10) and the section's choices stand in for these.
const CUSTOMER_TEXT_FLAGS = { sendCompletionSms: true, requestReview: false, includePayLink: true };

// A product on the sheet. `last` is the amount the server says the last lawn
// visit recorded: the only thing an amount ever starts from, in the unit it
// was recorded in. Anything else leaves it blank for the tech.
function productRow(product, { last = null, added = false, ctx }) {
  const own = productUnits(product, { method: '' });
  const lastAmount = Number(last?.totalAmount);
  const lastDimension = recordedDimension(last?.amountUnit, own.dimension);
  let dimension = own.dimension;
  let seeded = { amount: '', unit: own.unit };
  if (lastDimension && lastAmount > 0) {
    dimension = lastDimension;
    seeded = { amount: lastAmount, unit: measureUnit(last.amountUnit, lastDimension) };
  }
  // The recorded method, only when the server offers it; otherwise none.
  // A granular product last recorded on a spray method starts on Granular broadcast.
  const lastMethod = startMethodFor(product, last?.method);
  const method = ctx.methods.some((choice) => choice.value === lastMethod) ? lastMethod : '';
  // The area that product recorded last time, in square feet only.
  const areaLast = last?.areaUnit === 'sqft' && Number(last.areaValue) > 0 ? Number(last.areaValue) : null;
  return withAreaSeed(inUsageUnit({
    product,
    productId: product.id,
    name: product.name,
    added,
    active: false,
    dimension,
    totalAmount: seeded.amount,
    amountUnit: seeded.unit,
    fromLast: seeded.amount !== '',
    method,
    areaLast,
    area: '',
    areaFrom: '',
    // The rate that visit recorded for this product, good only at that method.
    lastRate: !added && Number(last?.applicationRate) > 0
      ? { rate: Number(last.applicationRate), rateUnit: String(last.rateUnit || '').trim(), method: last.method || '' }
      : null,
    rateInput: null,
  }), ctx);
}

// A weed mix's row (the server's `weedMix`, the month's program): measured in gallons sprayed on its one card (WeedMixCard), starting
// empty, never from the last visit. A typed amount stands. Moved off spot treatment, it is an ordinary row again.
const isMixRow = (row) => !!row.weedGroup && row.method === 'spot_treatment';
function mixRow(planned, mix, ctx) {
  const item = atVisitRate(planned, ctx.visit?.id, planned.productId);
  const product = ctx.products.find((other) => String(other.id) === String(item.productId)) || { id: item.productId, name: item.name };
  return {
    ...productRow(product, { added: true, ctx }),
    active: true, method: 'spot_treatment', weedGroup: mixKeyOf(mix.items), mixNote: mix.note, sprayedGallons: '',
    plannedRatePer1000: item.ratePer1000, plannedRateUnit: item.rateUnit, plannedConcentrationPct: item.concentrationPct, plannedCarrierGalPer1000: item.carrierGalPer1000,
    waterKnown: item.carrierGalPer1000 > 0 && !item.carrierAssumed,
  };
}
// Every other spray whose strength per gallon is on file is entered in gallons too (owner 2026-12-26): the month's program rate and
// water for a spot product, else the strength it was mixed or is kept at per gallon. Neither known: the amount box, never a guess.
const GALLON_METHODS = new Set(['', 'spot_treatment', 'broadcast_spray', 'foliar_spray']);
// The water a rate per 1,000 sq ft was mixed in on this visit links its gallons to square feet.
const inVisitWater = (each, mixed) => (each && mixed?.per === '1000' ? { ...each, carrier: Number(mixed.carrier) } : each);
function gallonRateOf(row, ctx) {
  if (!GALLON_METHODS.has(row.method)) return null;
  const program = row.method !== 'broadcast_spray' && ctx.sprays.find((item) => String(item.productId) === String(row.productId));
  // A program line that names no rate goes down at the catalog's.
  const source = program && (program.ratePer1000 ? { rate: program.ratePer1000, rateUnit: program.rateUnit } : resolveRatePrefill(row.product, { applicationMethod: row.method, serviceLine: 'lawn' }));
  const listed = source && areaRateOf(source);
  const planned = listed?.rate > 0 && atVisitRate({ ratePer1000: listed.rate, rateUnit: listed.base, carrierGalPer1000: program.carrierGalPer1000 }, ctx.visit?.id, row.productId);
  const unit = planned && measureUnit(planned.rateUnit, row.dimension);
  if (!unit || unit === 'lb') return inVisitWater(tankRateOf(row.product, { visitId: ctx.visit?.id, serviceLine: 'lawn', method: row.method, dimension: row.dimension }), visitRate(ctx.visit?.id, row.productId));
  return { amount: planned.ratePer1000 / planned.carrierGalPer1000, unit, carrier: planned.carrierGalPer1000, rate: { rate: planned.ratePer1000, unit: planned.rateUnit } };
}

// A row with what goes in each of its gallons, and the water they go down in when that is on file.
function withStrength(row, ctx) {
  if (isMixRow(row)) return { ...row, byGallons: true };
  const gallonRate = gallonRateOf(row, ctx);
  return { ...row, gallonRate, byGallons: !!gallonRate, plannedCarrierGalPer1000: gallonRate?.carrier || null, waterKnown: gallonRate?.carrier > 0 };
}

function withGallonsDose(row) {
  if (row.tankEntry) return row;
  if (!isMixRow(row)) return atSprayedGallons(row);
  const dose = gallonsDose(row);
  return { ...row, totalAmount: dose ? dose.amount : '', amountUnit: dose ? dose.unit : row.amountUnit };
}

const methodChoice = (ctx, value) => ctx.methods.find((choice) => choice.value === value) || null;
const needsSqft = (ctx, row) => methodChoice(ctx, row.method)?.requiresSqft === true;

// The row's rate, the way the pest sheet resolves it (FastCompleteSheet rowRate)
// but for the lawn line and the row's own method. Order: what that product
// recorded last time (only while the row is on the method it was recorded at,
// labeled "last time"), then the catalog's label rate, else blank. The unit is
// the recorded one when /complete accepts it, else the label's own; a unit
// /complete would refuse (or one in mL) leaves the row without a rate. An
// added product has a rate only in its label's own unit and only what the tech
// types. A rate is never required: it is sent when it is above zero with a unit.
function rowRate(row) {
  const resolved = resolveRatePrefill(row.product, { applicationMethod: row.method, serviceLine: 'lawn' });
  const labelUnit = String(row.product?.default_unit || row.product?.rate_unit || '').trim();
  const labelRate = !(row.added && !labelUnit);
  const last = row.lastRate && row.lastRate.method === row.method && isSendableRateUnit(row.lastRate.rateUnit) ? row.lastRate : null;
  const rateUnit = last ? last.rateUnit : (labelRate && isSendableRateUnit(resolved.rateUnit) ? resolved.rateUnit : '');
  let prefill = '';
  let from = '';
  if (last) { prefill = String(last.rate); from = 'last time'; }
  else if (!row.added && Number(resolved.rate) > 0 && rateUnit) prefill = String(Number(resolved.rate));
  const max = prefillRateCeiling(resolved, row.product);
  return { rate: row.rateInput ?? prefill, rateUnit, max, from: row.rateInput == null ? from : '' };
}

// The rate the product was mixed at on this visit, which comes before last time's and the label's, or null.
function mixedRate(row, visit) {
  const resolved = resolveRatePrefill(row.product, { applicationMethod: row.method, serviceLine: 'lawn' });
  const mixed = visitRateIn(visit?.id, row.productId, resolved.rateUnit);
  return mixed ? { rate: row.rateInput ?? String(mixed), rateUnit: resolved.rateUnit, max: prefillRateCeiling(resolved, row.product), from: '' } : null;
}

const normalRate = (row, visit) => mixedRate(row, visit) || rowRate(row);
// What its amount works out to goes by the catalog's rate for a product just added too, which is not one it records.
const strengthRate = (row, visit) => mixedRate(row, visit) || rowRate({ ...row, added: false });
const NO_RATE = { rate: '', rateUnit: '', max: null, from: '' };

// A weed mix records no rate per 1,000 sq ft, and neither does a mix of its own. Any other spray records the rate its gallons were
// worked out at, and what went on more than the whole lawn records what the lawn got.
function rateOf(row, { visit, lawnSqft }) {
  if (isMixRow(row) || row.tankEntry === 'mix') return NO_RATE;
  const normal = gallonsRate(row, visit) || normalRate(row, visit);
  const over = pastLawn(row, strengthOf(row, strengthRate(row, visit)), lawnSqft);
  return over && !/\/\s*gal/i.test(normal.rateUnit) ? { ...normal, rate: String(Number((normal.rate * over).toFixed(3))), from: '' } : normal;
}

function gallonsRate(row, visit) {
  if (!row.gallonRate || !(gallonsOf(row) || row.tankEntry)) return null;
  const { amount, unit, rate } = row.gallonRate;
  // Mixed at a rate per 1,000 sq ft on this visit: that is the rate on the record.
  const mixed = !rate && mixedRate(row, visit);
  if (mixed) return mixed;
  const recorded = rate || { rate: amount, unit: `${unit}/gal` };
  return { rate: String(recorded.rate), rateUnit: isSendableRateUnit(recorded.unit) ? recorded.unit : '', max: null, from: '' };
}

// A row whose method needs square feet and has none yet starts from a fact:
// what the product recorded last time, else the property's lawn size. Nothing
// else is ever filled in; the tech's own entry is never replaced.
function withAreaSeed(row, ctx) {
  if (!needsSqft(ctx, row) || row.area !== '') return row;
  if (row.areaLast) return { ...row, area: String(row.areaLast), areaFrom: 'last time' };
  if (Number(ctx.lawnSqft) > 0) return { ...row, area: String(Number(ctx.lawnSqft)), areaFrom: ctx.lawnSqftEstimated ? 'lawn size (estimate)' : 'lawn size' };
  return row;
}

// Why the live context can't be completed here, or '' when it can.
function blockedReasonFor(data, service) {
  const visit = data?.service || {};
  if (visitChangedSinceSchedule(visit, service)) return 'This visit changed since your schedule loaded. Close and reopen it from the schedule.';
  if (CLOSED_VISIT_STATUSES.has(String(visit.status || ''))) return `This visit is already ${visit.status}. Close and reopen it from the schedule.`;
  if (data?.eligible !== true) return 'This visit needs the full form.';
  return '';
}

// The suggestion rows: what the last lawn visit recorded, each starting off.
// The server already dropped products the catalog no longer has.
function lastVisitRows(products, lastVisit, ctx) {
  const byId = new Map(products.map((product) => [String(product.id), product]));
  const seen = new Set();
  const rows = [];
  for (const item of Array.isArray(lastVisit?.products) ? lastVisit.products : []) {
    const id = String(item?.productId);
    const product = byId.get(id);
    if (!product || seen.has(id)) continue;
    seen.add(id);
    rows.push(productRow(product, { last: item, ctx }));
  }
  return rows;
}

// Reasons that are a failed read, not this visit's eligibility: a retry fixes them.
const RETRYABLE_REASONS = new Set(['catalog_unavailable', 'profile_unavailable']);

const EMPTY_CONTEXT = {
  loading: true, loadError: '', blockedReason: '', rows: [], products: [], methods: [], weedMixes: [], sprays: [], lawnSqft: null, stockAdvisory: false, oneTap: false, lastVisit: null, customerRequest: null,
  visitIdentity: null, visit: null, wrapUp: false, fastCompletePhase1: false, lastTechHandoff: null, undoSend: null, grassProductWarnings: null,
};

const grassProductWarningsOf = (data) => (data?.grassProductWarnings && Array.isArray(data.grassProductWarnings.rules) ? data.grassProductWarnings : null);

// What decides a row's method and area: the server's offered methods and the
// property's lawn size (a positive number, else none).
function methodContext(data) {
  return {
    methods: (Array.isArray(data?.methods) ? data.methods : []).filter((choice) => choice?.value),
    lawnSqft: Number(data?.lawnSqft) > 0 ? Number(data.lawnSqft) : null,
    lawnSqftEstimated: data?.lawnSqftEstimated === true,
    // WaveGuard lawn callbacks: the server records a 0-stock shortfall as an
    // advisory and completes, so the sheet shows the flag but never holds.
    stockAdvisory: data?.stockAdvisory === true,
    // GATE_ONE_TAP_REPORT: no note read for products (the server says so with `oneTap: true`).
    oneTap: data?.oneTap === true,
  };
}

// The weed products are the Weed spots card's: nothing of theirs is suggested or filled in from the last visit.
function lastVisitOf(data, weedMixes) {
  const last = data?.lastVisit;
  if (!last || typeof last !== 'object') return null;
  const mixIds = new Set(weedMixes.flatMap((mix) => mix.items.map((item) => String(item.productId))));
  return { ...last, products: (Array.isArray(last.products) ? last.products : []).filter((item) => !mixIds.has(String(item?.productId))) };
}

function contextFrom(data, service) {
  if (data?.eligible !== true && RETRYABLE_REASONS.has(data?.reason)) {
    return { ...EMPTY_CONTEXT, loading: false, loadError: 'Couldn’t load this visit’s products. Try again.' };
  }
  const products = (Array.isArray(data?.products) ? data.products : []).filter(Boolean);
  const { mixes: weedMixes, sprays } = { mixes: [], sprays: [], ...data?.weedMix };
  const lastVisit = lastVisitOf(data, weedMixes);
  const base = { ...methodContext(data), weedMixes, sprays };
  return {
    loading: false,
    loadError: '',
    blockedReason: blockedReasonFor(data, service),
    visit: data?.service || {},
    products,
    ...base,
    rows: lastVisitRows(products, lastVisit, base),
    lastVisit,
    customerRequest: data?.customerRequest && typeof data.customerRequest === 'object' ? data.customerRequest : null,
    grassProductWarnings: grassProductWarningsOf(data),
    visitIdentity: recapVisitIdentity(data?.service),
    // The Wrap-up section is on when the server says so.
    wrapUp: data?.wrapUp === true,
    fastCompletePhase1: data?.fastCompletePhase1 === true,
    lastTechHandoff: handoffFromContext(data),
    customerMessages: customerMessagesFromContext(data),
    undoSend: undoSendFromContext(data),
  };
}

export function useLawnReserviceContext({ base, request, service }) {
  const [ctx, setCtx] = useState(EMPTY_CONTEXT);
  // Bumped by Try again: the same read, run once more.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setCtx(EMPTY_CONTEXT);
    request(`${base}/lawn-reservice/fast-context`)
      .then((data) => { if (active) setCtx(contextFrom(data, service)); })
      .catch((err) => {
        if (!active) return;
        // 404 {enabled:false}: the gate is off. 409: no longer a lawn re-service.
        if (err?.status === 404 || err?.status === 409) setCtx((prev) => ({ ...prev, loading: false, blockedReason: 'This visit needs the full form.' }));
        else setCtx((prev) => ({ ...prev, loading: false, loadError: err?.message || 'Failed to load this visit' }));
      });
    return () => { active = false; };
  }, [base, request, attempt, service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  // The stock on hand the server has now, for a product restocked while the
  // sheet is open; nothing else is re-read. Resolves to the fresh rows by id.
  const refreshStock = useCallback(async () => {
    const data = await request(`${base}/lawn-reservice/fast-context`);
    return new Map((Array.isArray(data?.products) ? data.products : []).map((product) => [String(product.id), product]));
  }, [base, request]);
  return { ...ctx, retry, refreshStock };
}

// What was entered on a row. A last-visit product starts off with last time's answers, so those alone are not work.
const enteredOn = (row) => JSON.stringify([row.active, row.totalAmount, row.amountUnit, row.method, row.area, row.treatedSqft, row.sprayedGallons]);
// Nor is a product Diagnose's Use put on by itself (`fromPick`), until someone changes it here.
function isEdited(rows, start) {
  const before = new Map(start.map((row) => [row.productId, enteredOn(row)]));
  return rows.some((row) => !row.fromPick && (before.has(row.productId) ? enteredOn(row) !== before.get(row.productId) : row.active));
}

// The tech's own taps on the sheet's products. One product, one row.
function useProductRows(ctx) {
  const lastAmounts = useMemo(() => {
    const amounts = {};
    for (const p of Array.isArray(ctx.lastVisit?.products) ? ctx.lastVisit.products : []) {
      if (p?.productId != null && Number(p.totalAmount) > 0 && p.amountUnit) amounts[String(p.productId)] = p;
    }
    return amounts;
  }, [ctx.lastVisit]);
  const [rows, setRows] = useDraftRows('rows', ctx.rows, {
    products: ctx.products, build: (product) => productRow(product, { last: lastAmounts[String(product.id)] || null, added: true, ctx }),
  });
  const updateRow = useCallback((productId, patch) => {
    setRows((prev) => stamped(prev, prev.map((row) => {
      if (row.productId !== productId) return row;
      const next = {
        ...row,
        ...patch,
        fromPick: false,
        // What the tech typed is no longer last time's, nor a fact the sheet filled in.
        ...('totalAmount' in patch || 'amountUnit' in patch ? { fromLast: false, amountByHand: true } : {}),
        ...('area' in patch ? { areaFrom: '' } : {}),
        // A size the tech entered makes the amount theirs too: a later note does not take it back.
        ...('entering' in patch ? { amountByHand: true, amountFilled: '' } : {}),
        ...('method' in patch ? { methodPicked: true } : {}),
      };
      if ('totalAmount' in patch) {
        Object.assign(next, { amountFilled: '', tankSize: null, amountCarried: !!patch.amountCarried, amountEntered: patch.totalAmount !== '' && patch.totalAmount != null });
      }
      else if ('amountUnit' in patch) next.unitPicked = true;
      // A rate typed for one method doesn't carry to another.
      if ('method' in patch && patch.method !== row.method) next.rateInput = null;
      return 'method' in patch ? withAreaSeed(next, ctx) : next;
    })));
  }, [ctx]);
  const activate = useCallback((productId) => {
    setRows((prev) => prev.map((row) => (row.productId === productId ? { ...row, active: true } : row)));
  }, []);
  const addProduct = useCallback((product, { fromPick = false } = {}) => {
    setRows((prev) => (prev.some((row) => row.productId === product.id) ? prev.map((row) => (row.productId === product.id ? { ...row, active: true, fromPick } : row)) : [
      ...prev,
      { ...productRow(product, { last: lastAmounts[String(product.id)] || null, added: true, ctx }), active: true, fromPick },
    ]));
  }, [lastAmounts, ctx]);
  const addPick = useCallback((product) => addProduct(product, { fromPick: true }), [addProduct]);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  // A product the note takes back: an added one leaves, a tile turns off and keeps nothing the note filled.
  const takeBack = useCallback((row) => (row.added ? removeRow(row.productId) : updateRow(row.productId, { active: false, totalAmount: '' })), [removeRow, updateRow]);
  useVisitPicks(ctx.visit?.id, 'lawn', ctx.products, rows, addPick, removeRow);
  // `productId`: the one the patch is for; every product of the mix without it.
  const addMix = useCallback((mix, patch, productId = null) => setRows((prev) => {
    const key = mixKeyOf(mix.items);
    // The mix switch reaches here once for each product.
    const started = prev.some((row) => row.weedGroup === key) ? prev : [...prev, ...mix.items.map((item) => mixRow(item, mix, ctx))];
    return stamped(started, started.map((row) => (row.weedGroup !== key || (productId && row.productId !== productId) ? row
      : { ...row, ...patch, ...('totalAmount' in patch && { amountEntered: patch.totalAmount !== '' }) })));
  }), [ctx]);
  // Voice fill: a row built the way "+ Other product" builds it, and the read's
  // rows and patches landed the way the tech's own taps land (a way
  // set seeds the square feet it needs).
  const makeRow = useCallback((product) => ({
    ...productRow(product, { last: lastAmounts[String(product.id)] || null, added: true, ctx }),
    active: true,
  }), [lastAmounts, ctx]);
  const applyVoiceFill = useCallback((added, patches) => {
    setRows((prev) => {
      const known = new Set(prev.map((row) => String(row.productId)));
      const land = (row, patch) => {
        const next = { ...row, ...patch, ...('totalAmount' in patch ? { amountEntered: true, amountPicked: true, amountCarried: false, tankSize: null, fromLast: false, entering: 'amount' } : {}) };
        if ('method' in patch && patch.method !== row.method) next.rateInput = null;
        return withAreaSeed(next, ctx);
      };
      return stamped(prev, [
        ...prev.map((row) => (patches[row.productId] ? land(row, patches[row.productId]) : row)),
        ...added.filter((row) => !known.has(String(row.productId))).map((row) => land(row, row.amountEntered || row.amountFilled ? { totalAmount: row.totalAmount } : {})),
      ]);
    });
  }, [ctx]);
  // A fresh stock read changes each row's stock on hand, nothing the tech set.
  const applyStock = useCallback((fresh) => {
    setRows((prev) => prev.map((row) => {
      const latest = fresh.get(String(row.productId));
      return latest ? { ...row, product: { ...row.product, inventory_on_hand: latest.inventory_on_hand, inventory_unit: latest.inventory_unit } } : row;
    }));
  }, []);
  // A spot with no water on file is asked no square feet, so none are worked out for it.
  const shown = useMemo(() => workedRows(rows.map((row) => readRow(row, ctx)), (row) => (row.byGallons || showsSqft(ctx, row) ? strengthRate(row, ctx.visit) : NO_RATE)).map(withGallonsDose), [rows, ctx]);
  return { rows: shown, edited: isEdited(rows, ctx.rows), updateRow, activate, addProduct, addMix, removeRow, applyStock, makeRow, applyVoiceFill, takeBack };
}

function amountAskOf(row) {
  const ask = `Enter the amount for ${row.name}.`;
  if (row.tankEntry === 'mix') return ask;
  return isMixRow(row) ? weedSpotAsk(row, ask) : sprayAsk(row);
}

function missingRequirement({ rows, ctx, dictationPending, voice = null }) {
  const active = rows.filter((row) => row.active);
  const outOfStock = !ctx.stockAdvisory && active.find((row) => stockHolds(row.product, submittedAmount(row.totalAmount, row.amountUnit).amountUnit));
  const missingAmount = active.find((row) => !hasAmount(row));
  // Every active row needs the method the tech used, and square feet when that
  // method needs them. Nothing is defaulted.
  const missingMethod = active.find((row) => !methodChoice(ctx, row.method));
  const missingArea = active.find((row) => needsSqft(ctx, row) && !areaOf(row));
  const [, reason = ''] = [
    // A recorded clip still being taken or transcribed would miss the save.
    [dictationPending, 'Finish dictating before you complete.'],
    [!active.length, 'Select at least one product.'],
    [outOfStock, outOfStock && `${outOfStock.name} shows 0 in stock. Update inventory, then tap Check stock.`],
    [missingAmount, missingAmount && amountAskOf(missingAmount)],
    [missingMethod, missingMethod && `Pick how ${missingMethod.name} went down.`],
    [missingArea, missingArea && `Enter the square feet treated for ${missingArea.name}.`],
    // Voice fill: the note is still being read, a product it set waits on the
    // tech's ✓, or something it could not settle is still open.
    [voice?.filling, 'Reading your note…'],
    [voice?.checks > 0, 'Check what I couldn\'t fill.'],
  ].find(([missing]) => missing) || [];
  return reason;
}

// Asked where the method needs them, and where water on file links them to the gallons.
const showsSqft = (ctx, row) => needsSqft(ctx, row) || (row.byGallons && row.waterKnown);

// A row as it is worked out. Square feet entered for one method say nothing under another that does not ask them, and come back with it.
// A draft from before the last entry won keeps the amount and the square feet it was given apart.
function readRow(stored, ctx) {
  const row = withStrength(stored, ctx);
  if (!row.entered && row.amountEntered && row.area && !row.areaFrom) return { ...row, treatedSqft: row.area, ownMix: true };
  if (row.entered !== 'sqft' || showsSqft(ctx, row)) return row;
  return { ...row, entered: row.amountEntered ? 'amount' : '', treatedSqft: '' };
}

// The area a method needs, and the square feet typed for a spot. Worked-out feet are never a spot's area.
function sentArea(ctx, row) {
  if (needsSqft(ctx, row)) return { areaValue: recordedSqft(row, areaOf(row), ctx.lawnSqft), areaUnit: 'sqft' };
  return showsSqft(ctx, row) && row.tankEntry && row.treatedSqft && !row.areaWorked ? { areaValue: Number(row.treatedSqft), areaUnit: 'sqft' } : {};
}

function completionBody({ form, rows, ctx, customerText }) {
  return {
    visitOutcome: 'completed',
    ...(ctx.visitIdentity ? { expectedVisit: ctx.visitIdentity } : {}),
    products: rows.filter((row) => row.active).map((row) => {
      const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
      const { rate, rateUnit } = rateOf(row, ctx);
      const entry = entryRecord(row);
      return {
        productId: row.productId,
        applicationMethod: row.method,
        totalAmount,
        amountUnit,
        // Only a rate the tech can see and /complete accepts.
        ...(Number(rate) > 0 && rateUnit ? { rate: Number(rate), rateUnit } : {}),
        targets: [],
        // The gallons entered. Any worked out from an amount or square feet are in sprayEntry.
        ...(row.byGallons && gallonsOf(row) && !['amount', 'sqft'].includes(row.tankEntry) ? { sprayedGallons: gallonsOf(row) } : {}),
        ...sentArea(ctx, row),
        ...(entry ? { sprayEntry: entry } : {}),
      };
    }),
    structuredFindings: {
      type: 'one_time_lawn_treatment',
      values: {},
    },
    technicianNotes: form.note.trim(),
    customerInteraction: form.customerHome,
    ...customerText,
  };
}

export default function FastCompleteLawnReserviceSheet({ service, request, operatorId, onClose, onCompleted, onFullForm, onViewDetails, suspended = false, voiceFillEnabled = false }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const dialogRef = useModalFocus(!suspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  const ctx = useLawnReserviceContext({ base, request, service });
  const submission = useFastCompleteSubmit({
    base, request, serviceId: service?.id, operatorId, invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine: 'lawn', stageLoading: stageWaitingForContext(ctx, service),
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
  const performClose = useCallback(() => {
    // The completion response rides along: admin Dispatch reads its invoice
    // fields to stage the payment handoff.
    if (done) onCompleted?.(done.response || null);
    else onClose?.(ctx.blockedReason || submission.failure ? { refresh: true } : undefined);
  }, [done, ctx.blockedReason, submission.failure, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: submitting || wrapChecking,
    skipWhen: [done, ctx.blockedReason, submission.failure, submission.restored, submission.unverified, submission.refusal, submission.staged, ctx.loading, ctx.loadError],
    onClose: performClose,
  });
  closeRef.current = close;
  // Nothing is editable while a save is in flight, unresolved or refused for
  // good; the full form can't resume a /complete attempt.
  const locked = submissionHolds(submission) || wrapChecking;

  return (
    <FastCompleteFrame isMobile={isMobile} details={{ open: detailsHandler(ctx, onViewDetails, done), disabled: locked || dictationPending }} dialogRef={dialogRef} titleId={titleId} onDismiss={close} suspended={suspended} {...frameProps} draft={{ service, operatorId, submission }}>
      <SheetHeader bodyContact titleId={titleId} service={service} visit={ctx.visit} done={!!done} locked={locked} dictationPending={dictationPending} submitting={submitting || wrapChecking} onFullForm={onFullForm} fullFormOffered={offersFullForm(ctx)} onClose={close} />
      <SheetBody service={service} request={request} ctx={ctx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={setDictationPending} onCompleted={onCompleted} onFullForm={onFullForm} isMobile={isMobile} voiceFillEnabled={voiceFillEnabled === true} onWrapChecking={setWrapChecking} />
    </FastCompleteFrame>
  );
}

function SheetBody({ service, request, ctx, submission, locked, dictationPending, onDictationPending, onCompleted, onFullForm, isMobile, voiceFillEnabled, onWrapChecking }) {
  const noteOutcome = useDictationOutcome('visit_note', { key: service?.id, submitted: submission.done, staged: submission.staged });
  if (submission.done) return <SavedView collects={false} service={service} notice={submission.done.notice} response={submission.done.response} onCompleted={() => onCompleted?.(submission.done.response || null)} />;
  if (submission.recovering) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Checking for an unfinished completion…</ActionFeedback>;
  if (submission.restored) return <RecoveredCompletion submission={submission} />;
  const refusal = refusalWithoutContext(submission, ctx);
  if (refusal) return refusal;
  if (ctx.loading) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Loading…</ActionFeedback>;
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
  if (ctx.blockedReason) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">{ctx.blockedReason}</ActionFeedback>;
  return (
    <StagedSheetBody submission={submission} driveway={service?.driveway} ctx={ctx}>
      <LawnForm service={service} request={request} ctx={ctx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} onFullForm={onFullForm} isMobile={isMobile} voiceFillEnabled={voiceFillEnabled} onWrapChecking={onWrapChecking} noteOutcome={noteOutcome} />
    </StagedSheetBody>
  );
}

const isAnswered = ({ answer, reason, text }) => [answer, reason, text].some(Boolean);

/** `stop`: this visit is one page of a stop's sheet (FastCompleteLawnReserviceStopPage.jsx), which has the note, the closeout and the button. */
// "Update inventory, then tap Check stock": the tech re-reads the stock here
// instead of closing the sheet and losing the note and taps.
function useStockCheck({ ctx, products, locked }) {
  const [checking, setChecking] = useState(false);
  const held = !ctx.stockAdvisory && products.rows.some((row) => row.active && stockHolds(row.product, submittedAmount(row.totalAmount, row.amountUnit).amountUnit));
  const check = async () => {
    setChecking(true);
    try {
      products.applyStock(await ctx.refreshStock());
    } catch {
      // The hold stays; the tech can check again.
    }
    setChecking(false);
  };
  return { held, button: held && !locked && <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={checking} onClick={check}>Check stock</Button> };
}

// What the tech did on the visit's page. What was filmed or photographed there is work too; its pictures are saved on the visit.
function useVisitWork({ products, asks }) {
  const sheetEdited = useContext(SheetEditedContext);
  const [filmed, setFilmed] = useState(false);
  const onFilmed = useCallback(() => { sheetEdited(); setFilmed(true); }, [sheetEdited]);
  return { onFilmed, touched: products.edited || filmed || Object.values(asks.answers).some(isAnswered) };
}

// The visit as a page of its stop's sheet, which has the note, the closeout and the button.
function ReserviceVisit({ picker, locked, told, capture, onFilmed, after, children }) {
  return (
    <div {...picker.coverProps}>
      <fieldset className="tech-visit-form" disabled={locked}>
        {told}
        <SheetEditedContext.Provider value={onFilmed}>{capture}</SheetEditedContext.Provider>
        {children}
      </fieldset>
      {after}
      {picker.sheet}
    </div>
  );
}

export function LawnForm({ stop, ctx, service, request, submission, locked, dictationPending, onDictationPending, onFullForm, isMobile, voiceFillEnabled = false, onWrapChecking, noteOutcome }) {
  const products = useProductRows(ctx);
  const { rows } = products;
  // GATE_RESERVICE_ASKS (the schedule row's reserviceAsksEnabled): "They told us" at the top of the sheet. Off, it reads and sends nothing.
  const asks = useReserviceAsks({ service, request, rows });
  const [form, setForm] = useDraftState('form', { note: '', customerHome: initialCustomerHomeOf(service) });
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  useCustomerFromNote({ note: form.note, service, setForm });
  // Each dictated chunk joins what is already in the box.
  const ownNote = useCallback((text) => setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text })), []);
  const appendNote = stop?.onNote || ownNote;
  // Voice fill (GATE_FAST_COMPLETE_VOICE_FILL, the `voiceFillEnabled` prop): the
  // note's mic goes to our own transcriber, and one tap reads the products out of
  // the note onto the rows, each to confirm. Off, the sheet is as it was.
  const setNoteValue = useCallback((value) => setField('note', value), [setField]);
  const noteClip = useNoteClip({ enabled: voiceFillEnabled, request, serviceId: service?.id, onText: appendNote, note: form.note, setNote: setNoteValue, onPendingChange: onDictationPending, outcome: noteOutcome });
  // The one-tap report (GATE_ONE_TAP_REPORT, owner 2026-10-17): no AI read of the note for products, so no fill tap
  // and nothing to confirm; the note's mic stays.
  const voice = useLawnVoiceFill({ enabled: voiceFillEnabled && !ctx.oneTap, request, serviceId: service?.id, products, ctx });
  const lastVisitCommon = useMemo(() => (Array.isArray(ctx.lastVisit?.products) ? ctx.lastVisit.products : [])
    .map((p) => ({ productId: p.productId, usualUnit: p.amountUnit || null, usualAmount: p.totalAmount ?? null })), [ctx.lastVisit]);
  const picker = useProductPicker({
    // Every product, not lawn ones only: a re-service can put down an ant bait.
    products: ctx.products, line: 'every',
    // The last lawn visit's products lead the picker, with their recorded amount.
    commonProducts: lastVisitCommon,
    rows,
    locked: locked || dictationPending || voice.filling,
    isMobile,
    onFullForm,
    onPick: products.addProduct,
  });

  const reading = locked || voice.filling;
  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const missingReason = previewGuard.missingReason(withAsksHold(missingRequirement({
    rows, ctx, dictationPending,
    voice: voice.enabled ? { filling: voice.filling, checks: voice.checks.length } : null,
  }), asks));
  // The Wrap-up: the full form's bottom section. A re-service asks for a review by default
  // (owner 2026-10-10); this sheet posted no `reviewTiming` before, and its pay link follows the usual
  // will-invoice rule (a free callback does not invoice, so it shows none).
  const wrapUp = useWrapUp({
    gate: ctx.wrapUp, submission, service, request, base: `/admin/dispatch/${service?.id}`, applicationsRecorded: rowsShowSpray(rows.filter((row) => row.active), (row) => row.method), reentryProducts: reentryProductsOf(rows.filter((row) => row.active)), reentryByLabel: true, omitAutoTiming: true, reviewMarker: true, spotFlagEnabled: false, onChecking: onWrapChecking,
  });
  // The tech's answer to each thing the customer told us rides last; absent unless the block loaded items.
  const stock = useStockCheck({ ctx, products, locked });
  const buildBody = () => ({ ...completionBody({ form, rows, ctx, customerText: wrapUp.fields(CUSTOMER_TEXT_FLAGS) }), ...asks.field() });
  const submit = async () => {
    if (missingReason && !submission.hasPendingBody()) return;
    // The Wrap-up's review checks (the full form's); a stored attempt replays its body unchanged, so they skip it.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    const names = rows.filter((row) => row.active).map((row) => row.name).join(', ');
    submission.submit(buildBody, names);
  };

  const told = (
    <>
      <FastCompleteReserviceAsks asks={asks} locked={locked} />
      {/* The "They told us" block, when it shows items, already leads with the booking words. */}
      {!asks.shows && <CustomerRequest request={ctx.customerRequest} />}
    </>
  );
  const productsSection = <ProductsSection ctx={ctx} products={products} locked={reading} fullForm={stop ? null : { open: onFullForm, disabled: dictationPending }} other={picker.button} popover={picker.popover} search={picker.inlineSearch} />;
  const work = useVisitWork({ products, asks });
  useStopPart(stop, { missing: missingReason, touched: work.touched, barAction: null, buildBody, setForm });
  if (stop) {
    const capture = <VisitCapture service={service} request={request} work="lawn" onNote={appendNote} locked={locked} withClip={false} />;
    return <ReserviceVisit picker={picker} locked={locked} told={told} capture={capture} onFilmed={work.onFilmed} after={<>{previewGuard.control}{stock.button}</>}>{productsSection}</ReserviceVisit>;
  }

  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps} contact={<CustomerContact service={service} visit={ctx.visit} request={request} />}>
        <WrapUpClock wrapUp={wrapUp} since={service.onSiteAt} />
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={ctx.fastCompletePhase1 === true} ctx={ctx} hideReported={asks.shows} />
          {told}
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={noteClip.onDictated} onDictationPending={onDictationPending} serviceId={service?.id} locked={reading} onClip={noteClip.onClip} noteClip={noteClip} micInside />
          <VisitCapture service={service} request={request} work="lawn" onNote={appendNote} locked={locked} /><VisitPhotoReview visit={service} locked={locked} />
          <NoteProductsFill voice={voice} note={form.note} locked={locked} busy={dictationPending} />
          <VoiceFillReview voice={voice} locked={locked} />
          {productsSection}
          <CloseoutExtras wrapUp={wrapUp} />
        </fieldset>
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        missingReason={missingReason}
        warn={stock.held} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />}
        label={SEND_LABEL}
        onSubmit={submit}
        coverProps={picker.coverProps}
      >
        {stock.button}
      </CompleteFooter>
      {picker.sheet}
    </div>
  );
}

// Why the customer booked the callback, in their words, when they gave any.
function CustomerRequest({ request }) {
  const text = String(request?.text || '').trim();
  const pests = Array.isArray(request?.pests) ? request.pests.filter(Boolean) : [];
  if (!text && !pests.length) return null;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">They said</h3>
      </div>
      {text && <p>{`“${text}”`}</p>}
      {pests.length > 0 && <p className="tech-visit-muted">{pests.join(', ')}</p>}
    </section>
  );
}

const activeText = (row) => {
  if (!row.active) return 'Tap if applied';
  return row.gallonRate ? spotAmountText(inUsageUnit(row), tankGallons(row, gallonsOf(row))) : lawnAmountText(row);
};

// The last lawn visit's products as suggestions, then anything the tech adds.
function ProductsSection({ ctx, products, locked, fullForm, other, popover, search }) {
  const { rows, updateRow, activate } = products;
  const grassOf = useQuiet(mixingOnly);
  // It names the product: under the weed mix it is about one of three.
  const stopOf = (row) => {
    const stop = bahiaStop(row.name, ctx.grassProductWarnings?.grassType === 'bahia');
    return stop && `${fieldName(row.name)}: ${stop}`;
  };
  const warningsOf = (row) => grassWarningsForProduct(ctx.grassProductWarnings, row.name).map(grassOf).filter(Boolean);
  const plainLine = (row) => (
    <LawnProductLine
      key={row.productId} row={row} state={row.active ? 'on' : 'waiting'} detail={activeText(row)} locked={locked}
      onTap={() => (row.active ? updateRow(row.productId, { active: false }) : activate(row.productId))} stop={row.active ? stopOf(row) : ''} notes={row.active ? warningsOf(row) : []}
      warning={row.active && !row.gallonRate ? overLabelText(rateOf(row, ctx)) : null}
    >
      {row.active && <ProductEditor entry={entryOf(row, ctx)} methods={ctx.methods} lawnSqft={ctx.lawnSqft} locked={locked} onChange={(patch) => updateRow(row.productId, patch)} fullForm={fullForm} />}
    </LawnProductLine>
  );
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={search} />
      {!rows.length && !ctx.weedMixes.length && <p className="tech-visit-muted">No earlier lawn visit products on record. Add what you applied.</p>}
      <ProductSlides rows={[...ctx.weedMixes.map((mix) => ({ productId: mixKeyOf(mix.items), active: false })), ...rows.filter((row) => !isMixRow(row))]}>
        {ctx.weedMixes.map((mix) => <WeedMixLine key={mixKeyOf(mix.items)} mix={mix} ctx={ctx} products={products} locked={locked} warningsOf={warningsOf} stopOf={stopOf} />)}
        {rows.filter((row) => !isMixRow(row)).map(plainLine)}
      </ProductSlides>
      {!search && <OtherProductButton {...other} popover={popover} />}
    </section>
  );
}

// The month's weed mix: the gallons put it on the visit, a tap on its line takes it off.
function WeedMixLine({ mix, ctx, products, locked, warningsOf, stopOf }) {
  const { rows, updateRow, addMix, removeRow } = products;
  const noteOf = useQuiet(withoutLimit);
  const key = mixKeyOf(mix.items);
  const mine = rows.filter((row) => row.weedGroup === key && isMixRow(row));
  // One of its products was added on its own: one product, one row.
  if (!mine.length && rows.some((row) => mix.items.some((item) => String(item.productId) === String(row.productId)))) return null;
  const on = mine.length > 0;
  const shown = on ? mine : workedRows(mix.items.map((item) => withStrength(mixRow(item, mix, ctx), ctx)), () => NO_RATE);
  const notes = [noteOf(mix.note), ...mine.flatMap(warningsOf)].filter(Boolean);
  const entries = shown.map((row) => entryOf(row, ctx));
  // The first entry puts the mix on the visit.
  const enter = (row, patch) => (on ? updateRow(row.productId, patch) : addMix(mix, patch, row.productId));
  const enterAll = (patch) => (on ? mine.forEach((row) => updateRow(row.productId, patch)) : addMix(mix, patch));
  const each = perGallonLine(shown);
  return (
    <LawnProductLine
      row={{ productId: key, name: 'Weed spots', pictures: shown.map((row) => row.productId) }} state={on ? 'on' : 'waiting'} detail={spotGallonsText(entries[0])} locked={locked} stop={shown.map(stopOf).find(Boolean)} notes={[...new Set(notes)]}
      onTap={on ? () => mine.forEach((row) => removeRow(row.productId)) : undefined}
    >
      {each && <p className="tech-visit-muted">{each}</p>}
      <LawnEntryAsks tank={entries} lawnSqft={ctx.lawnSqft} locked={locked} onRow={enter} onTank={enterAll} />
    </LawnProductLine>
  );
}

// `fullForm` ({ open, disabled }), none on a stop's sheet: leaving drops a dictated note still being taken, so the link waits for it.
// An applied product: how much, by any one of its numbers (blank until the tech enters one, or last time's amount, labeled), and its
// rate. How it went down is asked only when the product can go down more than one way.
function ProductEditor({ entry, methods, lawnSqft, locked, onChange, fullForm }) {
  const { row, each } = entry;
  const ways = fittingChoices(methods, row.product, 'lawn', [row.method]);
  const change = (_row, patch) => onChange(patch);
  return (
    <>
      {each && <p className="tech-visit-muted">{each}</p>}
      <LawnEntryAsks tank={[entry]} named={row.name} lawnSqft={lawnSqft} locked={locked} onRow={change} onTank={onChange} />
      {row.fromLast && <p className="tech-visit-muted">last time</p>}
      {(ways.length > 1 || !row.method) && <MethodSection row={row} locked={locked} onChange={onChange} methods={ways} footnote={fullForm && <>Perimeter spray? <button type="button" className="tech-visit-header-link" disabled={locked || fullForm.disabled} onClick={fullForm.open}>Full form</button></>} />}
    </>
  );
}

const spotGallonsText = ({ gallons }) => (gallons ? gallonsText(gallons) : 'How much?');

// A row as its boxes read it (LawnEntryAsks). The square feet are asked where the method needs them, and where water on file links them to the gallons.
function entryOf(row, ctx) {
  const shown = inUsageUnit(row);
  const strong = !!strengthOf(row, strengthRate(row, ctx.visit));
  const needed = needsSqft(ctx, row);
  const box = showsSqft(ctx, row) ? sqftBoxOf(row, ctx.lawnSqft) : null;
  const sqft = box && { ...box, ask: asksSqft(row, box, needed) };
  const rate = rateOf(row, ctx);
  const { amount, unit } = row.gallonRate || {};
  return {
    row, shown, strong, sqft,
    area: needed ? recordedSqft(row, areaOf(row), ctx.lawnSqft) : '',
    byGallons: row.byGallons,
    gallons: tankGallons(row, gallonsOf(row, MAX_GALLONS)),
    detail: spotAmountText(shown, null),
    rate: rateText(rate),
    each: amount ? lawnRateText(shown, { rate: Number(amount.toPrecision(3)), unit: `${unit}/gal` }) : '',
    from: !row.tankEntry && !row.treatedSqft && sqft?.value ? row.areaFrom : '',
    apart: isAreaApart(row),
  };
}

const overLabelText = (rate) => (rate.rateUnit && rate.max != null && parseFloat(rate.rate) > rate.max ? `> label max ${rate.max}` : null);

// The rate that goes on the record, when one is known.
function rateText(rate) {
  if (!rate.rateUnit || !(Number(rate.rate) > 0)) return '';
  return `${rate.rate} ${String(rate.rateUnit).replace(/_/g, ' ')}${rate.from ? `, ${rate.from}` : ''}`;
}
