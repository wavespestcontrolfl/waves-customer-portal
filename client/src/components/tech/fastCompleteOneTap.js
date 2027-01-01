// Screen 1 one-tap closeout helpers for FastCompleteSheet (PR 2A, GATE_FAST_COMPLETE_ONE_TAP_SEND).
// Extracted out of FastCompleteSheet.jsx to keep the main sheet within the god-file growth cap.

import { submittedAmount } from '../../lib/measure-units';
import { GALLON_CHOICES, gallonsOf } from '../../lib/lawn-weed-gallons';
import { eachGallon, isEnteredAmount } from '../../lib/pest-sheet-rows';
import { gallonsRecord } from '../../lib/amount-gallons';
import { typedPatch } from '../../lib/fast-complete-voice-plan';
import { heldByAsks } from './FastCompleteReserviceAsks';
import { photoCaptionsOf } from './FastCompleteReport';
import { customerHomeWriterLabel } from '../../lib/customer-home-choices';
import { SEND_LABEL, techTipsOf, submissionHolds } from './FastCompleteParts';

export const EXTERIOR_ONLY_LANES = new Set(['mosquito', 'fire_ant']);

const readAnswered = (read) => read.loaded === true && read.failed !== true && read.read !== false;

function ratePayloadOf(resolved) {
  const n = Number(resolved?.rate);
  return n > 0 && resolved?.rateUnit ? { rate: n, rateUnit: resolved.rateUnit } : null;
}

// Only a cancelled Screen 1 one-tap closeout (autoGenerateReport === true) reopens
// into the editable Screen 1 form. A cancelled Screen 2 previewed completion keeps
// RecoveredCompletion so its reviewed report and edits are never flattened into the note box.
export const isEditableOneTapUndoDraft = (draft) => (
  Boolean(draft && typeof draft === 'object' && draft.autoGenerateReport === true)
);

export const shouldShowRecoveredCompletion = (submission, service) => (
  Boolean(submission?.restored) && !(service?.reportFlow === true && isEditableOneTapUndoDraft(service?.restoredFromUndo))
);

export function isSheetLocked(submission, service, wrapChecking) {
  const editingUndoDraft = Boolean(
    submission?.restored && submission?.failure === 'retry'
    && service?.reportFlow === true && isEditableOneTapUndoDraft(service?.restoredFromUndo),
  );
  const held = editingUndoDraft
    ? (submission.recovering || submission.submitting || submission.stageBusy || Boolean(submission.staged))
    : submissionHolds(submission);
  return Boolean(held || submission?.prompt || wrapChecking);
}

const firstString = (...values) => values.find((v) => typeof v === 'string') || '';
const restoredBlogStub = (draft) => {
  const id = firstString(draft?.blogPostId).trim();
  return id ? { id, title: 'Saved blog post', url: '' } : null;
};

export function initialReportFormFromUndo(service, defaultCustomerHome) {
  const base = {
    note: '',
    customerHome: service?.initialCustomerHome || defaultCustomerHome,
    tipId: '',
    customTip: '',
    blogPost: null,
  };
  const draft = service?.restoredFromUndo;
  if (!isEditableOneTapUndoDraft(draft)) return base;
  const ctx = draft.autoReportContext || {};
  const tips = draft.techTips || {};
  const ids = Array.isArray(tips.ids) ? tips.ids : (Array.isArray(tips.tipIds) ? tips.tipIds : []);
  return {
    ...base,
    note: String(ctx.rawNote ?? draft.technicianNotes ?? ''),
    // Saved with no answer, it comes back with none.
    customerHome: draft.customerInteraction ?? base.customerHome,
    tipId: ids[0] ? String(ids[0]) : '',
    customTip: firstString(tips.custom, tips.customTip),
    blogPost: restoredBlogStub(draft),
  };
}

// A rate left empty on purpose and no gallons: the amount was typed, so nothing worked out for the home comes back beside it.
const restoredTyping = (row, saved, rate) => (rate === '' && !gallonsOf(saved) ? typedPatch(row, String(saved.totalAmount ?? '')) : { amountTyped: false });

// Gallons worked out from another product's amount, and a mix of its own.
const isOwnMix = (saved) => saved.sprayEntry?.entered === 'mix';
const restoredEntry = (entry) => (entry?.entered === 'mix' ? { ownMix: true, workedGallons: null, amountTyped: !!entry.typed?.includes('amount') }
  : { ownMix: false, workedGallons: (entry?.typed?.length === 0 && entry.gallons) || null });

function patchRestoredProductRow(row, saved, meta = null) {
  // mixRate: the strength picked on the line, which an amount typed after it leaves with no rate box of its own.
  const { methodInput, rateInput, mixRate = row.mixRate, typedLast } = meta || { methodInput: saved.applicationMethod };
  const gallons = gallonsOf(saved);
  const amountUnit = saved.amountUnit || row.amountUnit;
  return {
    ...row,
    active: true,
    ...(saved.totalAmount != null ? { totalAmount: String(saved.totalAmount) } : {}),
    amountUnit,
    // Bait saved by weight, before it was counted in blocks, stays a weight.
    dimension: row.dimension === 'block' && amountUnit !== 'each' ? 'weight' : row.dimension,
    sprayedGallons: gallons ?? '',
    gallonsOther: gallons != null && !GALLON_CHOICES.some(([value]) => value === gallons),
    // With gallons, the rate sent is also the strength for any picked next.
    mixRate: gallons && !isOwnMix(saved) ? rateInput ?? mixRate : mixRate,
    ...(rateInput != null ? { rateInput: String(rateInput) } : {}),
    ...(methodInput ? { methodInput } : {}),
    ...restoredTyping(row, saved, rateInput),
    ...restoredEntry(saved.sprayEntry),
    typedLast,
  };
}

export function hydrateProductRowsFromUndo(rows, draft, catalogProducts = [], buildRow = null) {
  if (!isEditableOneTapUndoDraft(draft) || !Array.isArray(draft.products)) return rows;
  const baseRows = Array.isArray(rows) ? rows : [];
  const byId = new Map(draft.products.map((p) => [String(p.productId), p]));
  const metaList = Array.isArray(draft.autoReportContext?.productMeta) ? draft.autoReportContext.productMeta : [];
  const metaById = new Map(metaList.map((m) => [String(m.productId), m]));
  const seen = new Set();
  const updated = baseRows.map((row) => {
    const id = String(row.productId);
    seen.add(id);
    const saved = byId.get(id);
    return saved ? patchRestoredProductRow(row, saved, metaById.get(id) || null) : { ...row, active: false };
  });
  if (typeof buildRow !== 'function' || !Array.isArray(catalogProducts)) return updated;
  const catalogById = new Map(catalogProducts.map((p) => [String(p.id), p]));
  const extras = draft.products
    .filter((saved) => saved?.productId != null && !seen.has(String(saved.productId)))
    .map((saved) => {
      const product = catalogById.get(String(saved.productId));
      return product ? patchRestoredProductRow(buildRow(product, saved), saved, metaById.get(String(saved.productId)) || null) : null;
    })
    .filter(Boolean);
  return [...updated, ...extras];
}

// An amount typed, or given by a note on a pest line, comes back from Undo as a typed one: no rate box, the strength its line shows.
const sentRateInput = (row) => row.rateInput ?? (row.ownMix || (isEnteredAmount(row) && !gallonsOf(row)) ? '' : null);

// The strength for each place the note may say it was sprayed. An entered amount keeps what its line showed, even none: the tank was already mixed.
function ratesByMethod(row, application, rowRate) {
  const rateFor = (method) => ratePayloadOf(isEnteredAmount(row) ? application : rowRate(row, method));
  return { spotRate: rateFor('spot_treatment'), perimeterRate: rateFor('perimeter_spray') };
}

export function oneTapVisitCompletionBody({
  form, rows, mode, lane, houseMix, perimeterFeet, trace, visitIdentity, tipsAvailable,
  customerText, traceOnReport = true, visitPhotos, timeOnSiteField,
  recordedApplication, followsVisitMethod, rowRate,
}) {
  const active = rows.filter((row) => row.active);
  const rawNote = form.note.trim();
  const photosConfirmed = readAnswered(visitPhotos);
  const captions = photosConfirmed ? photoCaptionsOf(visitPhotos.photos) : [];
  return {
    visitOutcome: 'completed',
    ...(visitIdentity ? { expectedVisit: visitIdentity } : {}),
    ...(readAnswered(trace) ? { traceSeen: trace.zone?.updated_at ?? null } : {}),
    ...(trace.zone && traceOnReport === false ? { traceShown: false } : {}),
    products: active.map((row) => {
      const application = recordedApplication(row, null);
      const { totalAmount, amountUnit } = submittedAmount(row.totalAmount, row.amountUnit);
      return {
        productId: row.productId,
        ...application,
        totalAmount,
        amountUnit,
        ...gallonsRecord(row, eachGallon(row, application.applicationMethod)),
        ...(application.applicationMethod === 'perimeter_spray' ? { areaValue: perimeterFeet, areaUnit: 'linear_ft' } : {}),
      };
    }),
    areasServiced: [],
    customerInteraction: form.customerHome,
    ...timeOnSiteField,
    technicianNotes: rawNote,
    autoGenerateReport: true,
    autoReportContext: {
      rawNote,
      mode: mode || null,
      lane: lane || null,
      houseMix: houseMix === true,
      perimeterFeet,
      customerHomeLabel: customerHomeWriterLabel(form.customerHome),
      photoCount: visitPhotos.photos.length,
      ...(captions.length ? { photoCaptions: captions } : {}),
      productMeta: active.map((row) => ({
        ...(row.ownMix && row.typedLast && { typedLast: true }),
        productId: row.productId,
        name: row.name,
        followsVisitMethod: followsVisitMethod(row),
        catalogMethod: row.catalogMethod,
        methodInput: row.methodInput || null,
        rateInput: sentRateInput(row),
        mixRate: row.mixRate,
        ...(typeof rowRate === 'function' ? ratesByMethod(row, recordedApplication(row, null), rowRate) : {}),
      })),
    },
    ...(photosConfirmed ? { photoCaptionsSeen: captions } : {}),
    techTips: techTipsOf(form, tipsAvailable),
    ...(form.blogPost ? { blogPostId: form.blogPost.id } : {}),
    ...customerText,
  };
}

export function isOneTapVisitEligible({ ctx, mode, lane, draft, submission, trace, wrapUp = null }) {
  const undo = ctx.undoSend;
  // The server takes a one-tap report only through the 60-second hold, which a visit paid for on the spot does not wait for.
  if (wrapUp?.view?.paysNow) return false;
  if (!undo || undo.oneTapSend !== true || undo.directAllowed === false) return false;
  if (draft || submission.prompt) return false;
  // Any visit with a saved treatment map shown on the report keeps Screen 2 preview
  // so every outline / perimeter / interior trace check runs against extracted facts.
  if (ctx.traceOnReport !== false && trace?.zone) return false;
  if (mode === 'lane') return EXTERIOR_ONLY_LANES.has(lane);
  return !mode;
}

function extraOneTapHold(trace, voiceHolds) {
  if (trace && trace.loaded === false) return 'Checking for a saved trace…';
  if (trace && trace.failed === true) return 'Couldn’t check for a saved trace. Check the trace again.';
  if (voiceHolds && voiceHolds.checks > 0) return 'Check what I couldn\'t fill.';
  return '';
}

const outlineReusePayload = (field) => (field && typeof field === 'object' ? field : {});
const closeoutHoldReason = (oneBreath, reason) => (oneBreath?.holdReason ? oneBreath.holdReason(reason) : reason);
const closeoutOfficePayload = (oneBreath) => outlineReusePayload(oneBreath?.officeNoteField);

const oneTapSubmitFeedback = (submission) => ({
  error: submission.error || submission.storageWarning || '',
  label: submission.storageBypassPending ? 'Send anyway' : SEND_LABEL,
});

export function buildVisitFooterConfig({
  ctx, mode, lane, draft, submission, restoredFromUndo = null, holdInputs, voiceHolds, generateMissing, asks, addonCheck,
  formWithAddons, rows, oneTap, trace, typedFeetValue, perimeterFeet, tipsAvailable, wrapUp, isReservice,
  visitPhotos, summary, action, write, writing, preReading, photoHold, traceHold, setStep,
  reportFlowMissing, reportCustomerText, recordedApplication, followsVisitMethod, rowRate, outlineReuseField, timeOnSiteField,
  oneBreath,
}) {
  const draftBusy = writing || preReading;
  if (!isOneTapVisitEligible({ ctx, mode, lane, draft, submission, trace, wrapUp })) {
    return {
      warn: !!generateMissing.stockRow,
      footer: action
        ? { reason: generateMissing.reason, label: action.label, onAction: () => write(action.fresh), busy: draftBusy }
        : { reason: photoHold || traceHold, label: 'Back to the report', onAction: () => setStep('report'), busy: draftBusy },
    };
  }
  const baseHeld = heldByAsks(reportFlowMissing({ ...holdInputs, stage: 'generate', productsFromNote: false }), asks);
  const oneTapReason = closeoutHoldReason(oneBreath, addonCheck.holdReason(baseHeld.reason)) || extraOneTapHold(trace, voiceHolds || holdInputs?.voiceHolds);
  const resolvedFeet = oneTap && !trace.zone ? typedFeetValue : perimeterFeet;
  const buildBody = () => ({
    ...oneTapVisitCompletionBody({
      form: formWithAddons, rows, mode, lane, houseMix: ctx.houseMix === true,
      perimeterFeet: resolvedFeet, trace, visitIdentity: ctx.visitIdentity, tipsAvailable,
      customerText: wrapUp.fields(reportCustomerText(isReservice)),
      traceOnReport: ctx.traceOnReport, visitPhotos, timeOnSiteField,
      recordedApplication, followsVisitMethod, rowRate,
    }),
    ...asks.field(),
    ...addonCheck.notDoneField(),
    ...outlineReusePayload(outlineReuseField),
    ...closeoutOfficePayload(oneBreath),
  });
  const submitBusy = submission.submitting || submission.stageBusy || draftBusy;
  const replaceRestored = Boolean(submission.restored && isEditableOneTapUndoDraft(restoredFromUndo));
  const onAction = async () => {
    if (submitBusy) return;
    if (oneTapReason && (replaceRestored || !submission.hasPendingBody())) return;
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    submission.submit(buildBody, summary(), replaceRestored ? { replaceRestored: true } : undefined);
  };
  return {
    warn: !!baseHeld.stockRow,
    footer: {
      reason: oneTapReason,
      sends: !oneTapReason,
      ...oneTapSubmitFeedback(submission),
      busy: submitBusy,
      onAction,
      secondaryAction: {
        label: 'Preview report',
        disabled: submitBusy || !!generateMissing.reason,
        loading: draftBusy,
        onAction: () => write(false),
      },
    },
  };
}
