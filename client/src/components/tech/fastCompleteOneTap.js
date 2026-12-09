// Screen 1 one-tap closeout helpers for FastCompleteSheet (PR 2A, GATE_FAST_COMPLETE_ONE_TAP_SEND).
// Extracted out of FastCompleteSheet.jsx to keep the main sheet within the god-file growth cap.

import { useEffect, useRef } from 'react';
import { submittedAmount } from '../../lib/measure-units';
import { heldByAsks } from './FastCompleteReserviceAsks';
import { customerHomeWriterLabel, photoCaptionsOf } from './FastCompleteReport';
import { techTipsOf } from './FastCompleteParts';

export const EXTERIOR_ONLY_LANES = new Set(['mosquito', 'fire_ant']);

const readAnswered = (read) => read.loaded === true && read.failed !== true && read.read !== false;

function ratePayloadOf(resolved) {
  const n = Number(resolved?.rate);
  return n > 0 && resolved?.rateUnit ? { rate: n, rateUnit: resolved.rateUnit } : null;
}

export function initialReportFormFromUndo(service, defaultCustomerHome) {
  const base = {
    note: '',
    customerHome: (service && service.initialCustomerHome) || defaultCustomerHome,
    tipId: '',
    customTip: '',
    promiseMarks: {},
    blogPost: null,
  };
  const draft = service && service.restoredFromUndo;
  if (!draft) return base;
  const ctx = draft.autoReportContext || {};
  const tips = draft.techTips || {};
  return {
    ...base,
    note: String(ctx.rawNote != null ? ctx.rawNote : (draft.technicianNotes || '')),
    customerHome: draft.customerInteraction || base.customerHome,
    tipId: Array.isArray(tips.tipIds) && tips.tipIds[0] ? String(tips.tipIds[0]) : '',
    customTip: typeof tips.customTip === 'string' ? tips.customTip : '',
  };
}

export function hydrateProductRowsFromUndo(rows, draft) {
  if (!draft || !Array.isArray(draft.products) || !Array.isArray(rows) || !rows.length) return rows;
  const byId = new Map(draft.products.map((p) => [String(p.productId), p]));
  return rows.map((row) => {
    const saved = byId.get(String(row.productId));
    if (!saved) return { ...row, active: false };
    return {
      ...row,
      active: true,
      ...(saved.totalAmount != null ? { totalAmount: String(saved.totalAmount) } : {}),
      ...(saved.amountUnit ? { amountUnit: saved.amountUnit } : {}),
      ...(saved.rate != null ? { rateInput: String(saved.rate) } : {}),
    };
  });
}

export const shouldShowRecoveredCompletion = (submission, service) => (
  Boolean(submission?.restored) && !(service?.reportFlow === true && service?.restoredFromUndo)
);

// Once a background Undo opens the editable form populated from `restoredFromUndo`,
// release the cancelled IndexedDB retry copy so the tech lands directly in the editable
// form (fresh idempotency key) instead of the retry-only RecoveredCompletion screen.
export function useReleaseRestoredUndoDraft(service, submission) {
  const releasedRef = useRef(false);
  useEffect(() => {
    if (releasedRef.current || !service?.restoredFromUndo || !submission?.restored) return;
    releasedRef.current = true;
    submission.discard?.();
  }, [service?.restoredFromUndo, submission?.restored, submission?.discard]);
}

export function oneTapVisitCompletionBody({
  form, rows, mode, lane, houseMix, perimeterFeet, trace, visitIdentity, tipsAvailable,
  customerText, promiseMarks, traceOnReport = true, visitPhotos,
  recordedApplication, followsVisitMethod, rowRate,
}) {
  const active = rows.filter((row) => row.active);
  const rawNote = form.note.trim();
  const captions = photoCaptionsOf(visitPhotos.photos);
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
        ...(application.applicationMethod === 'perimeter_spray' ? { areaValue: perimeterFeet, areaUnit: 'linear_ft' } : {}),
      };
    }),
    areasServiced: [],
    customerInteraction: form.customerHome,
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
        productId: row.productId,
        name: row.name,
        followsVisitMethod: followsVisitMethod(row),
        catalogMethod: row.catalogMethod,
        methodInput: row.methodInput || null,
        ...(typeof rowRate === 'function' ? {
          spotRate: ratePayloadOf(rowRate(row, 'spot_treatment')),
          perimeterRate: ratePayloadOf(rowRate(row, 'perimeter_spray')),
        } : {}),
      })),
    },
    ...(promiseMarks.length ? { promiseMarks } : {}),
    ...(readAnswered(visitPhotos) ? { photoCaptionsSeen: captions } : {}),
    techTips: techTipsOf(form, tipsAvailable),
    ...(form.blogPost ? { blogPostId: form.blogPost.id } : {}),
    ...customerText,
  };
}

export function isOneTapVisitEligible({ ctx, mode, lane, draft, submission, trace }) {
  const undo = ctx.undoSend;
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
  if (voiceHolds && voiceHolds.confirms > 0) return 'Confirm the products I filled.';
  if (voiceHolds && voiceHolds.checks > 0) return 'Check what I couldn\'t fill.';
  return '';
}

export function buildVisitFooterConfig({
  ctx, mode, lane, draft, submission, holdInputs, voiceHolds, generateMissing, asks, addonCheck,
  formWithAddons, rows, oneTap, trace, typedFeetValue, perimeterFeet, tipsAvailable, wrapUp, isReservice,
  promiseMarks, visitPhotos, summary, action, write, writing, preReading, photoHold, traceHold, setStep,
  reportFlowMissing, reportCustomerText, recordedApplication, followsVisitMethod, rowRate,
}) {
  const draftBusy = writing || preReading;
  if (!isOneTapVisitEligible({ ctx, mode, lane, draft, submission, trace })) {
    return {
      warn: !!generateMissing.stockRow,
      footer: action
        ? { reason: generateMissing.reason, label: action.label, onAction: () => write(action.fresh), busy: draftBusy }
        : { reason: photoHold || traceHold, label: 'Back to the report', onAction: () => setStep('report'), busy: draftBusy },
    };
  }
  const baseHeld = heldByAsks(reportFlowMissing({ ...holdInputs, stage: 'generate', productsFromNote: false }), asks);
  const oneTapReason = addonCheck.holdReason(baseHeld.reason) || extraOneTapHold(trace, voiceHolds || holdInputs?.voiceHolds);
  const resolvedFeet = oneTap && !trace.zone ? typedFeetValue : perimeterFeet;
  const buildBody = () => ({
    ...oneTapVisitCompletionBody({
      form: formWithAddons, rows, mode, lane, houseMix: ctx.houseMix === true,
      perimeterFeet: resolvedFeet, trace, visitIdentity: ctx.visitIdentity, tipsAvailable,
      customerText: wrapUp.fields(reportCustomerText(isReservice)),
      promiseMarks, traceOnReport: ctx.traceOnReport, visitPhotos,
      recordedApplication, followsVisitMethod, rowRate,
    }),
    ...asks.field(),
    ...addonCheck.notDoneField(),
  });
  const submitBusy = submission.submitting || submission.stageBusy || draftBusy;
  const onAction = async () => {
    if (submitBusy) return;
    if (oneTapReason && !submission.hasPendingBody()) return;
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    submission.submit(buildBody, summary());
  };
  return {
    warn: !!baseHeld.stockRow,
    footer: {
      reason: oneTapReason,
      error: submission.error,
      label: 'Complete & send',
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
