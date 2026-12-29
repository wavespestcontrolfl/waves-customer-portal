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
import { atVisitRate, visitRateIn } from '../../lib/visit-rates';
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CustomerContact } from './FastCompleteLawnSheet';
import useVisitPicks from './useVisitPicks';
import { useQuiet } from '../ProductWarnings';
import { mixingOnly, withoutLimit } from '../../lib/quiet-notes';
import { customerMessagesFromContext } from './CustomerMessages';
import VisitCapture from './VisitCapture';
import VisitPhotoReview from './VisitPhotoReview';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { grassWarningsForProduct } from '../../lib/lawn-product-grass-warnings';
import FertilizerBanNote from './FertilizerBanNote';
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
import { inUsageUnit, lawnAmountText, spotAmountText } from '../../lib/lawn-sheet-rows';
import { areaRateOf, atSprayedGallons, sprayAsk, tankRateOf } from '../../lib/spray-gallons';
import SprayGallons from './SprayGallons';
import { gallonsDose, gallonsOf, mixKeyOf, weedSpotAsk } from '../../lib/lawn-weed-gallons';
import WeedMixCard from './WeedMixCard';
import {
  AmountEntry, CLOSED_VISIT_STATUSES, CompleteFooter, FastCompleteFrame, MethodSection, OtherProductButton, RecoveredCompletion, fittingChoices, refusalWithoutContext, startMethodFor, submissionHolds, SavedView, useFastCompleteCloseGuard,
  VisitBody, SheetHeader, VisitNote, isSendableRateUnit, useProductPicker, visitChangedSinceSchedule, detailsHandler, offersFullForm,
  SEND_LABEL,
} from './FastCompleteParts';
import LawnProductLine from './LawnProductLine';
import { DEFAULT_CUSTOMER_HOME } from './FastCompleteReport';
import { initialCustomerHomeOf } from './SameDrivewayParts';
import { VisitCustomer } from './TalkVisitLines';
import { ProductSlides } from './ProductList';
import ProductsHead from './ProductsHead';
import {
  NoteProductsFill, VoiceFillReview, useLawnVoiceFill, useNoteClip,
} from './FastCompleteVoiceFill';
import { useDictationOutcome } from '../../lib/dictationOutcome';
import {
  HandoffAndMessages, StagedSheetBody, handoffFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck,
} from './FastCompleteSpeedParts';
import { Button, ActionFeedback, Input } from '../ui';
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
// empty, never from the last visit. A typed amount (Different mix) stands. Moved off spot treatment, it is an ordinary row again.
const isMixRow = (row) => !!row.weedGroup && row.method === 'spot_treatment';
function mixRow(planned, mix, ctx) {
  const item = atVisitRate(planned, ctx.visit?.id, planned.productId);
  const product = ctx.products.find((other) => String(other.id) === String(item.productId)) || { id: item.productId, name: item.name };
  return {
    ...productRow(product, { added: true, ctx }),
    active: true, method: 'spot_treatment', weedGroup: mixKeyOf(mix.items), mixNote: mix.note, sprayedGallons: '',
    plannedRatePer1000: item.ratePer1000, plannedRateUnit: item.rateUnit, plannedConcentrationPct: item.concentrationPct, plannedCarrierGalPer1000: item.carrierGalPer1000,
  };
}
// Every other spray whose strength per gallon is on file is entered in gallons too (owner 2026-12-26): the month's program rate and
// water for a spot product, else the strength it was mixed or is kept at per gallon. Neither known: the amount box, never a guess.
const GALLON_METHODS = new Set(['', 'spot_treatment', 'broadcast_spray', 'foliar_spray']);
function gallonRateOf(row, ctx) {
  if (!GALLON_METHODS.has(row.method)) return null;
  const program = row.method !== 'broadcast_spray' && ctx.sprays.find((item) => String(item.productId) === String(row.productId));
  // A program line that names no rate goes down at the catalog's.
  const source = program && (program.ratePer1000 ? { rate: program.ratePer1000, rateUnit: program.rateUnit } : resolveRatePrefill(row.product, { applicationMethod: row.method, serviceLine: 'lawn' }));
  const listed = source && areaRateOf(source);
  const planned = listed?.rate > 0 && atVisitRate({ ratePer1000: listed.rate, rateUnit: listed.base, carrierGalPer1000: program.carrierGalPer1000 }, ctx.visit?.id, row.productId);
  const unit = planned && measureUnit(planned.rateUnit, row.dimension);
  if (!unit || unit === 'lb') return tankRateOf(row.product, { visitId: ctx.visit?.id, serviceLine: 'lawn', method: row.method, dimension: row.dimension });
  return { amount: planned.ratePer1000 / planned.carrierGalPer1000, unit, rate: { rate: planned.ratePer1000, unit: planned.rateUnit } };
}

function withGallonsDose(row, ctx) {
  if (!isMixRow(row)) return atSprayedGallons({ ...row, gallonRate: gallonRateOf(row, ctx) });
  if (row.amountEntered) return row;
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

// Gallons say nothing about the area covered, so a weed mix records no rate per 1,000 sq ft. Any other spray records the rate its
// gallons were worked out at.
function rateOf(row, visit) {
  if (isMixRow(row)) return { rate: '', rateUnit: '', max: null, from: '' };
  if (!row.gallonRate || !gallonsOf(row)) return mixedRate(row, visit) || rowRate(row);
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
  visitIdentity: null, visit: null, wrapUp: false, fastCompletePhase1: false, lastTechHandoff: null, undoSend: null, grassProductWarnings: null, nitrogenBan: null,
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
    // The summer fertilizer ban on this lawn today, when there is one.
    nitrogenBan: data?.nitrogenBan,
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

function useLawnContext({ base, request, service }) {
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
    setRows((prev) => prev.map((row) => {
      if (row.productId !== productId) return row;
      const next = {
        ...row,
        ...patch,
        // An amount the tech changed is no longer last time's; an area the
        // tech typed is no longer a fact the sheet filled in.
        ...('totalAmount' in patch || 'amountUnit' in patch ? { fromLast: false, amountByHand: true } : {}),
        ...('area' in patch ? { areaFrom: '' } : {}),
        ...('method' in patch ? { methodPicked: true } : {}),
      };
      if ('totalAmount' in patch) {
        next.amountFilled = '';
        next.amountEntered = patch.totalAmount !== '' && patch.totalAmount != null;
        if (next.amountEntered && !isMixRow(row)) next.sprayedGallons = '';
      }
      else if ('amountUnit' in patch) next.unitPicked = true;
      // A rate typed for one method doesn't carry to another.
      if ('method' in patch && patch.method !== row.method) next.rateInput = null;
      return 'method' in patch ? withAreaSeed(next, ctx) : next;
    }));
  }, [ctx]);
  const activate = useCallback((productId) => {
    setRows((prev) => prev.map((row) => (row.productId === productId ? { ...row, active: true } : row)));
  }, []);
  const addProduct = useCallback((product) => {
    setRows((prev) => (prev.some((row) => row.productId === product.id) ? prev.map((row) => (row.productId === product.id ? { ...row, active: true } : row)) : [
      ...prev,
      {
        ...productRow(product, { last: lastAmounts[String(product.id)] || null, added: true, ctx }),
        active: true,
      },
    ]));
  }, [lastAmounts, ctx]);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  // A product the note takes back: an added one leaves, a tile turns off and keeps nothing the note filled.
  const takeBack = useCallback((row) => (row.added ? removeRow(row.productId) : updateRow(row.productId, { active: false, totalAmount: '' })), [removeRow, updateRow]);
  useVisitPicks(ctx.visit?.id, 'lawn', ctx.products, rows, addProduct, removeRow);
  const addMix = useCallback((mix, patch) => setRows((prev) => [...prev, ...mix.items.map((item) => ({ ...mixRow(item, mix, ctx), ...patch }))]), [ctx]);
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
        const next = { ...row, ...patch, ...('totalAmount' in patch ? { amountEntered: true, sprayedGallons: isMixRow(row) ? row.sprayedGallons : '' } : {}) };
        if ('method' in patch && patch.method !== row.method) next.rateInput = null;
        return withAreaSeed(next, ctx);
      };
      return [
        ...prev.map((row) => (patches[row.productId] ? land(row, patches[row.productId]) : row)),
        ...added.filter((row) => !known.has(String(row.productId))).map((row) => land(row, {})),
      ];
    });
  }, [ctx]);
  // A fresh stock read changes each row's stock on hand, nothing the tech set.
  const applyStock = useCallback((fresh) => {
    setRows((prev) => prev.map((row) => {
      const latest = fresh.get(String(row.productId));
      return latest ? { ...row, product: { ...row.product, inventory_on_hand: latest.inventory_on_hand, inventory_unit: latest.inventory_unit } } : row;
    }));
  }, []);
  const shown = useMemo(() => rows.map((row) => withGallonsDose(row, ctx)), [rows, ctx]);
  return { rows: shown, updateRow, activate, addProduct, addMix, removeRow, applyStock, makeRow, applyVoiceFill, takeBack };
}

const amountAskOf = (row) => (isMixRow(row) ? weedSpotAsk(row, `Enter the amount for ${row.name}.`) : sprayAsk(row));

function missingRequirement({ rows, ctx, dictationPending, voice = null }) {
  const active = rows.filter((row) => row.active);
  const outOfStock = !ctx.stockAdvisory && active.find((row) => stockHolds(row.product, submittedAmount(row.totalAmount, row.amountUnit).amountUnit));
  const missingAmount = active.find((row) => !hasAmount(row));
  // Every active row needs the method the tech used, and square feet when that
  // method needs them. Nothing is defaulted.
  const missingMethod = active.find((row) => !methodChoice(ctx, row.method));
  const missingArea = active.find((row) => needsSqft(ctx, row) && !(Number(row.area) > 0));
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

function completionBody({ form, rows, ctx, customerText }) {
  return {
    visitOutcome: 'completed',
    ...(ctx.visitIdentity ? { expectedVisit: ctx.visitIdentity } : {}),
    products: rows.filter((row) => row.active).map((row) => {
      const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
      const { rate, rateUnit } = rateOf(row, ctx.visit);
      return {
        productId: row.productId,
        applicationMethod: row.method,
        totalAmount,
        amountUnit,
        // Only a rate the tech can see and /complete accepts.
        ...(Number(rate) > 0 && rateUnit ? { rate: Number(rate), rateUnit } : {}),
        targets: [],
        // What the tech measured.
        ...((isMixRow(row) || row.gallonRate) && gallonsOf(row) ? { sprayedGallons: gallonsOf(row) } : {}),
        // Only a method /complete needs an area for sends one.
        ...(needsSqft(ctx, row) ? { areaValue: Number(row.area), areaUnit: 'sqft' } : {}),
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
  const ctx = useLawnContext({ base, request, service });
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

function LawnForm({ ctx, service, request, submission, locked, dictationPending, onDictationPending, onFullForm, isMobile, voiceFillEnabled = false, onWrapChecking, noteOutcome }) {
  const products = useProductRows(ctx);
  const { rows } = products;
  // GATE_RESERVICE_ASKS (the schedule row's reserviceAsksEnabled): "They told us" at the top of the sheet. Off, it reads and sends nothing.
  const asks = useReserviceAsks({ service, request, rows });
  const [form, setForm] = useDraftState('form', { note: '', customerHome: initialCustomerHomeOf(service, DEFAULT_CUSTOMER_HOME) });
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  // Each dictated chunk joins what is already in the box.
  const appendNote = useCallback((text) => setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text })), []);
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
    products: ctx.products,
    // The last lawn visit's products lead the picker, with their recorded amount.
    commonProducts: lastVisitCommon,
    rows,
    locked: locked || dictationPending || voice.filling,
    isMobile,
    onFullForm,
    onPick: products.addProduct,
  });

  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const missingReason = previewGuard.missingReason(withAsksHold(missingRequirement({
    rows, ctx, dictationPending,
    voice: voice.enabled ? { filling: voice.filling, checks: voice.checks.length } : null,
  }), asks));
  // "Update inventory, then tap Check stock": the tech re-reads the stock here
  // instead of closing the sheet and losing the note and taps.
  const stockRow = !ctx.stockAdvisory && rows.find((row) => row.active && stockHolds(row.product, submittedAmount(row.totalAmount, row.amountUnit).amountUnit));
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
  // The Wrap-up: the full form's bottom section. A re-service asks for a review by default
  // (owner 2026-10-10); this sheet posted no `reviewTiming` before, and its pay link follows the usual
  // will-invoice rule (a free callback does not invoice, so it shows none).
  const wrapUp = useWrapUp({
    gate: ctx.wrapUp, submission, service, request, base: `/admin/dispatch/${service?.id}`, applicationsRecorded: rowsShowSpray(rows.filter((row) => row.active), (row) => row.method), reentryProducts: reentryProductsOf(rows.filter((row) => row.active)), omitAutoTiming: true, reviewMarker: true, spotFlagEnabled: false, onChecking: onWrapChecking,
  });
  const submit = async () => {
    if (missingReason && !submission.hasPendingBody()) return;
    // The Wrap-up's review checks (the full form's); a stored attempt replays its body unchanged, so they skip it.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    const names = rows.filter((row) => row.active).map((row) => row.name).join(', ');
    submission.submit(
      // The tech's answer to each thing the customer told us rides last; absent unless the block loaded items.
      () => ({ ...completionBody({ form, rows, ctx, customerText: wrapUp.fields(CUSTOMER_TEXT_FLAGS) }), ...asks.field() }),
      names,
    );
  };

  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps} contact={<CustomerContact service={service} visit={ctx.visit} request={request} />}>
        <WrapUpClock wrapUp={wrapUp} since={service.onSiteAt} />
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={ctx.fastCompletePhase1 === true} ctx={ctx} hideReported={asks.shows} />
          <FastCompleteReserviceAsks asks={asks} locked={locked} />
          {/* The "They told us" block, when it shows items, already leads with the booking words. */}
          {!asks.shows && <CustomerRequest request={ctx.customerRequest} />}
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={noteClip.onDictated} onDictationPending={onDictationPending} serviceId={service?.id} locked={locked || voice.filling} onClip={noteClip.onClip} noteClip={noteClip} micInside />
          <VisitCapture service={service} request={request} work="lawn" onNote={appendNote} locked={locked} /><VisitPhotoReview visit={service} locked={locked} />
          <NoteProductsFill voice={voice} note={form.note} locked={locked} busy={dictationPending} />
          <VoiceFillReview voice={voice} locked={locked} />
          <ProductsSection ctx={ctx} products={products} locked={locked || voice.filling} fullForm={{ open: onFullForm, disabled: dictationPending }} other={picker.button} popover={picker.popover} search={picker.inlineSearch} />
          <VisitCustomer value={form.customerHome} locked={locked} onChange={(value) => { setField('customerHome', value); service?.driveway?.onCustomerHomeChange?.(value); }} />
          <CloseoutExtras wrapUp={wrapUp} clip={{ service, request, locked }} />
        </fieldset>
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        missingReason={missingReason}
        warn={!!stockRow} statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} undoSend={ctx.undoSend} waiting={missingReason} />}
        label={SEND_LABEL}
        onSubmit={submit}
        coverProps={picker.coverProps}
      >
        {stockRow && !locked && (
          <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" loading={checkingStock} onClick={checkStock}>Check stock</Button>
        )}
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
  return row.gallonRate ? spotAmountText(inUsageUnit(row)) : lawnAmountText(row);
};

// The last lawn visit's products as suggestions, then anything the tech adds.
function ProductsSection({ ctx, products, locked, fullForm, other, popover, search }) {
  const { rows, updateRow, activate } = products;
  const grassOf = useQuiet(mixingOnly);
  const warningsOf = (row) => grassWarningsForProduct(ctx.grassProductWarnings, row.name).map(grassOf).filter(Boolean);
  const plainLine = (row) => (
    <LawnProductLine
      key={row.productId} row={row} state={row.active ? 'on' : 'waiting'} detail={activeText(row)} locked={locked}
      onTap={() => (row.active ? updateRow(row.productId, { active: false }) : activate(row.productId))} notes={row.active ? warningsOf(row) : []}
      warning={row.active && !row.gallonRate ? overLabelText(rateOf(row, ctx.visit)) : null}
    >
      {row.active && <ProductEditor row={row} methods={ctx.methods} sqft={needsSqft(ctx, row)} rate={rateOf(row, ctx.visit)} locked={locked} onChange={(patch) => updateRow(row.productId, patch)} fullForm={fullForm} />}
    </LawnProductLine>
  );
  return (
    <section className="tech-visit-choice-section">
      <ProductsHead search={search} />
      {!rows.length && !ctx.weedMixes.length && <p className="tech-visit-muted">No earlier lawn visit products on record. Add what you applied.</p>}
      <ProductSlides rows={[...ctx.weedMixes.map((mix) => ({ productId: mixKeyOf(mix.items), active: false })), ...rows.filter((row) => !isMixRow(row))]}>
        {ctx.weedMixes.map((mix) => <WeedMixLine key={mixKeyOf(mix.items)} mix={mix} ctx={ctx} products={products} locked={locked} warningsOf={warningsOf} />)}
        {rows.filter((row) => !isMixRow(row)).map(plainLine)}
      </ProductSlides>
      <FertilizerBanNote ban={ctx.nitrogenBan} rows={rows.filter((row) => row.active)} />
      {!search && <OtherProductButton {...other} popover={popover} />}
    </section>
  );
}

// The month's weed mix: the gallons put it on the visit, a tap on its line takes it off.
function WeedMixLine({ mix, ctx, products, locked, warningsOf }) {
  const { rows, updateRow, addMix, removeRow } = products;
  const noteOf = useQuiet(withoutLimit);
  const key = mixKeyOf(mix.items);
  const mine = rows.filter((row) => row.weedGroup === key && isMixRow(row));
  // One of its products was added on its own: one product, one row.
  if (!mine.length && rows.some((row) => mix.items.some((item) => String(item.productId) === String(row.productId)))) return null;
  const on = mine.length > 0;
  const shown = on ? mine : mix.items.map((item) => mixRow(item, mix, ctx));
  const notes = [noteOf(mix.note), ...mine.flatMap(warningsOf)].filter(Boolean);
  return (
    <WeedMixCard
      rows={shown} on={on} notes={[...new Set(notes)]} locked={locked}
      onChange={(patch) => (on ? mine.forEach((row) => updateRow(row.productId, patch)) : addMix(mix, patch))}
      onAmount={(row, patch) => updateRow(row.productId, patch)}
      onRemove={() => mine.forEach((row) => removeRow(row.productId))}
    />
  );
}

// `fullForm` ({ open, disabled }): leaving drops a dictated note still being taken, so the link waits for it.
// An applied product: how much (blank until the tech enters it, or last time's amount, labeled) and its rate. How it went down is
// asked only when the product can go down more than one way.
function ProductEditor({ row, methods, sqft, rate, locked, onChange, fullForm }) {
  const amountId = useId();
  const ways = fittingChoices(methods, row.product, 'lawn', [row.method]);
  const part = { row, locked, onChange };
  return (
    <>
      {row.gallonRate ? <SprayGallons {...part} /> : <AmountEntry id={amountId} row={row} locked={locked} oneUnit onChange={onChange} />}
      {row.fromLast && <p className="tech-visit-muted">last time</p>}
      {!row.gallonRate && <RateLine rate={rate} />}
      {(ways.length > 1 || !row.method) && <MethodSection {...part} methods={ways} footnote={<>Perimeter spray? <button type="button" className="tech-visit-header-link" disabled={locked || fullForm.disabled} onClick={fullForm.open}>Full form</button></>} />}
      {sqft && <SqftSection {...part} />}
    </>
  );
}

const overLabelText = (rate) => (rate.rateUnit && rate.max != null && parseFloat(rate.rate) > rate.max ? `> label max ${rate.max}` : null);

// The rate that goes on the record, when one is known.
function RateLine({ rate }) {
  if (!rate.rateUnit || !(Number(rate.rate) > 0)) return null;
  return <p className="tech-visit-muted">{`${rate.rate} ${String(rate.rateUnit).replace(/_/g, ' ')}${rate.from ? `, ${rate.from}` : ''}`}</p>;
}

function SqftSection({ row, locked, onChange }) {
  const areaId = useId();
  return (
    <div>
      <label htmlFor={areaId} className="tech-product-editor-label">Area treated (sq ft)</label>
      <Input
        id={areaId}
        className="tech-visit-control tech-product-amount-input"
        type="number"
        inputMode="decimal"
        min="0"
        step="any"
        disabled={locked}
        value={row.area}
        onChange={(e) => onChange({ area: e.target.value })}
      />
      {row.areaFrom && <p className="tech-visit-muted">{row.areaFrom}</p>}
    </div>
  );
}
