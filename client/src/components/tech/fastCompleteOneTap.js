// Screen 1 one-tap closeout helpers for FastCompleteSheet (PR 2A, GATE_FAST_COMPLETE_ONE_TAP_SEND).
// Extracted out of FastCompleteSheet.jsx to keep the main sheet within the god-file growth cap.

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
  if (mode === 'lane') {
    if (!EXTERIOR_ONLY_LANES.has(lane)) return false;
    // Exterior lane visits with a saved treatment map keep Screen 2 preview so
    // all laneSendHolds trace/interior/outline checks run identically.
    if (ctx.traceOnReport !== false && trace?.zone) return false;
    return true;
  }
  return !mode;
}

export function buildVisitFooterConfig({
  ctx, mode, lane, draft, submission, holdInputs, generateMissing, asks, addonCheck,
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
  const oneTapHeld = { ...baseHeld, reason: addonCheck.holdReason(baseHeld.reason) };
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
  const onAction = async () => {
    if (oneTapHeld.reason && !submission.hasPendingBody()) return;
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    submission.submit(buildBody, summary());
  };
  const submitBusy = submission.submitting || submission.stageBusy;
  return {
    warn: !!oneTapHeld.stockRow,
    footer: {
      reason: oneTapHeld.reason,
      error: submission.error,
      label: 'Complete & send',
      busy: submitBusy,
      onAction,
      secondaryAction: {
        label: 'Preview report',
        disabled: draftBusy || submitBusy || !!generateMissing.reason,
        loading: draftBusy,
        onAction: () => write(false),
      },
    },
  };
}
