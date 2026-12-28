// client/src/components/tech/FastCompleteTermiteParts.jsx
//
// What the termite treatment, termite inspection, rodent trapping and mosquito short forms
// share (owner 2026-12-23): the sheet around the form, the visit's context, the note and what
// is read from it, the photos, and the steps every one-screen form ends with.
// Each sheet brings its own questions, holds and /complete record.
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { CustomerContact } from './FastCompleteLawnSheet';
import { CaptureButtons } from './VisitCapture';
import useVisitCapture from '../../hooks/useVisitCapture';
import VisitPhotoReview from './VisitPhotoReview';
import { customerMessagesFromContext } from './CustomerMessages';
import {
  CLOSED_VISIT_STATUSES, Chip, ChoiceSection, CompleteFooter, FastCompleteFrame, RecoveredCompletion, SavedView, SheetHeader, TimeOnSite,
  VisitBody, VisitNote, detailsHandler, refusalWithoutContext, offersFullForm, submissionHolds, toggleInSet, useDictationSources,
  useFastCompleteCloseGuard, visitChangedSinceSchedule,
  SEND_LABEL,
} from './FastCompleteParts';
import VisitTipAndPost, { useTipAndPost } from './VisitTipAndPost';
import { GuidedQueueClearer, PhotoSlot, VisitPhotoIdentityContext, buildVisitPhotoIdentity, slotsToShow, usePhotoSlotState } from './FastCompletePhotoSlots';
import { CollectPayment, DEFAULT_CUSTOMER_HOME } from './FastCompleteReport';
import { VisitCustomer } from './TalkVisitLines';
import { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import CloseoutExtras from './CloseoutExtras';
import {
  CustomerRequestStrip, DrivewayProgressStrip, HandoffAndMessages, StagedSheetBody, customerRequestFromContext,
  fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck,
} from './FastCompleteSpeedParts';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { Button, ActionFeedback } from '../ui';
import '../../styles/tech-workflow.css';

const CUSTOMER_TEXT_FLAGS = { sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' };

// Why the live context can't be completed here, or '' when it can.
function blockedReasonFor(data, service) {
  const visit = data?.service || {};
  if (visitChangedSinceSchedule(visit, service)) return 'This visit changed since your schedule loaded. Close and reopen it from the schedule.';
  if (CLOSED_VISIT_STATUSES.has(String(visit.status || ''))) return `This visit is already ${visit.status}. Close and reopen it from the schedule.`;
  return data?.eligible === true ? '' : 'This visit needs the full form.';
}

// Reasons that are a failed read, not this visit's eligibility: a retry fixes them.
const RETRYABLE_ERRORS = { catalog_unavailable: 'Couldn’t load this visit’s products. Try again.', profile_unavailable: 'Couldn’t load this visit. Try again.' };
const EMPTY_CONTEXT = { loading: true, loadError: '', blockedReason: '', visit: null, visitIdentity: null, wrapUp: false };

// `extra` is what one sheet reads beyond the shared context.
function contextFrom(data, service, extra) {
  const retryable = data?.eligible !== true && RETRYABLE_ERRORS[data?.reason];
  if (retryable) return { ...EMPTY_CONTEXT, loading: false, loadError: retryable };
  return {
    loading: false,
    loadError: '',
    blockedReason: blockedReasonFor(data, service),
    visit: data?.service || {},
    visitIdentity: recapVisitIdentity(data?.service),
    wrapUp: data?.wrapUp === true,
    fastCompletePhase1: fastCompletePhase1FromContext(data),
    lastTechHandoff: handoffFromContext(data),
    customerMessages: customerMessagesFromContext(data),
    customerRequest: customerRequestFromContext(data),
    fieldFindingContext: fieldFindingContextFromContext(data),
    undoSend: undoSendFromContext(data),
    ...treatmentAddonsContextFrom(data),
    ...extra?.(data),
  };
}

function useTermiteContext({ path, request, service, extra }) {
  const [ctx, setCtx] = useState(EMPTY_CONTEXT);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setCtx(EMPTY_CONTEXT);
    request(path)
      .then((data) => { if (active) setCtx(contextFrom(data, service, extra)); })
      .catch((err) => {
        if (!active) return;
        const moved = err?.status === 404 || err?.status === 409;
        setCtx({ ...EMPTY_CONTEXT, loading: false, ...(moved ? { blockedReason: 'This visit needs the full form.' } : { loadError: err?.message || 'Failed to load this visit' }) });
      });
    return () => { active = false; };
  }, [path, request, attempt, service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...ctx, retry };
}

/**
 * The sheet around one form. `contextPath` is its fast-context route segment, `contextExtra` (a module-level function) reads
 * its own context fields, `serviceLine` files a staged completion, `savedAs` tags a saved attempt whose body does not name its sheet,
 * and `form` is the form component.
 */
export function TermiteSheet({ contextPath, contextExtra, serviceLine = 'termite', savedAs, form, service, request, operatorId, onClose, onCompleted, onFullForm, onViewDetails, suspended = false, collectOnSheet = false }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const sheetSuspended = suspended || paymentOpen;
  const dialogRef = useModalFocus(!sheetSuspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  const ctx = useTermiteContext({ path: `${base}/${contextPath}/fast-context`, request, service, extra: contextExtra });
  const submission = useFastCompleteSubmit({
    base, request, serviceId: service?.id, operatorId, invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine, sheet: savedAs, stageLoading: stageWaitingForContext(ctx, service),
  });
  const { submitting, done } = submission;
  const [dictationPending, setDictationPending] = useState(false);
  const [wrapChecking, setWrapChecking] = useState(false);
  // An open trap map has unsaved edits: Details and Close wait for it.
  const [mapOpen, setMapOpen] = useState(false);
  // A dismissal the schedule may be stale for asks the parent to refresh.
  const closeNow = useCallback(() => {
    if (submitting || wrapChecking) return;
    if (done) onCompleted?.(done.response || null);
    else onClose?.(ctx.blockedReason || submission.failure ? { refresh: true } : undefined);
  }, [submitting, wrapChecking, done, ctx.blockedReason, submission.failure, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: [submitting, wrapChecking, mapOpen].some(Boolean),
    skipWhen: [done, ctx.blockedReason, submission.failure, submission.unverified, submission.refusal, submission.staged, ctx.loading, ctx.loadError],
    onClose: closeNow,
  });
  closeRef.current = close;
  const locked = submissionHolds(submission) || wrapChecking;
  const shared = { service, request, ctx, submission, locked, dictationPending, onDictationPending: setDictationPending, onFullForm, isMobile, onWrapChecking: setWrapChecking, onMapOpen: setMapOpen };

  return (
    <FastCompleteFrame isMobile={isMobile} details={{ open: detailsHandler(ctx, onViewDetails, done), disabled: [locked, dictationPending, mapOpen].some(Boolean) }} dialogRef={dialogRef} titleId={titleId} onDismiss={close} suspended={sheetSuspended} dialogClassName="tech-lawn-sheet" {...frameProps}>
      <SheetHeader titleId={titleId} service={service} visit={ctx.visit} done={!!done} locked={locked} dictationPending={dictationPending} submitting={[submitting, wrapChecking, mapOpen].some(Boolean)} onFullForm={onFullForm} fullFormOffered={offersFullForm(ctx)} onClose={close} bodyContact />
      {done ? (
        <SavedView collects={collectOnSheet} service={service} notice={done.notice} response={done.response} onCompleted={() => onCompleted?.(done.response || null)}>
          <GuidedQueueClearer serviceId={service?.id} response={done.response} />
          {collectOnSheet && <CollectPayment result={done.response} service={service} onPaymentOpen={setPaymentOpen} />}
        </SavedView>
      ) : <SheetBody {...shared} form={form} operatorId={operatorId} />}
    </FastCompleteFrame>
  );
}

function SheetBody({ form: Form, operatorId, ...props }) {
  const { service, ctx, submission } = props;
  const visitIdentity = useMemo(() => buildVisitPhotoIdentity(service, ctx, operatorId), [service, ctx, operatorId]);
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
    <VisitPhotoIdentityContext.Provider value={visitIdentity}>
      <StagedSheetBody submission={submission} driveway={service?.driveway} ctx={ctx}>
        <DrivewayProgressStrip driveway={service?.driveway} />
        <Form {...props} />
      </StagedSheetBody>
    </VisitPhotoIdentityContext.Provider>
  );
}

/** The form's answers (`initial` are the sheet's own) and what `readNote(note, off)` finds in the note. */
export function useTermiteForm({ service, initial, readNote }) {
  const [form, setForm] = useState(() => ({ note: '', tipId: '', customTip: '', blogPost: null, customerHome: service?.initialCustomerHome || DEFAULT_CUSTOMER_HOME, ...initial }));
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  const appendNote = useCallback((text) => {
    setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text }));
  }, []);
  // What the note plainly says, less anything the tech tapped off.
  const [off, setOff] = useState(() => new Set());
  const said = useMemo(() => readNote(form.note), [readNote, form.note]);
  const heard = useMemo(() => readNote(form.note, off), [readNote, form.note, off]);
  const toggleHeard = useCallback((name) => setOff((prev) => toggleInSet(prev, name)), []);
  return { form, setForm, setField, appendNote, said, heard, off, toggleHeard };
}

function completionPhotosOf(slots, list) {
  return list.map((photo, index) => {
    const slot = slots.find((item) => item.key === photo.slotKey);
    return {
      data: photo.data,
      name: photo.name || `service-photo-${index + 1}.jpg`,
      photoType: slot.photoType,
      sortOrder: index,
      capturedAt: photo.capturedAt || null,
      ...(slot.reportCaption ? { caption: slot.reportCaption } : {}),
    };
  });
}

// The sheet's own save that has to land before the visit is sent (`saveFirst`: the trap map): saves, waits for the sheet to
// read what was saved, then runs `next`. `save()` answers whether it saved; `version` changes with each new read; a read that
// failed (`ready` false) stops there, with the sheet's own Retry.
function useSaveFirst(saveFirst, next) {
  const [saved, setSaved] = useState(null); // the read the save was made from, while waiting for a newer one
  const nextRef = useRef(next);
  nextRef.current = next;
  const { version, loading, ready } = saveFirst || {};
  useEffect(() => {
    if (!saved || loading || version === saved) return;
    setSaved(null);
    if (ready) nextRef.current({ afterSave: true });
  }, [saved, version, loading, ready]);
  return { waiting: !!saved, save: async () => { if (await saveFirst.save()) setSaved(version); } };
}

// What Complete waits for, and what it sends: the sheet's own `missing` hold and
// `record()` fields, joined to the photos, wrap-up, add-ons and preview check.
function useTermiteCompletion({ service, request, ctx, submission, locked, dictationPending, onWrapChecking, slots, form, missing, record, summary, visitOutcome = 'completed', applicationsRecorded = false, tipAndPost, saveFirst, slotRef }) {
  const base = `/admin/dispatch/${service?.id}`;
  const photos = usePhotoSlotState({ base, slots });
  // An empty named photo takes a picture found in the video or photos.
  const takeSlot = (key, file) => {
    if (photos.slots[key] || !slots.some((slot) => slot.key === key)) return false;
    photos.addPhoto(key, file);
    return true;
  };
  if (slotRef) slotRef.current = takeSlot;
  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  // The first thing Complete still waits for, or ''.
  const hold = [
    dictationPending && 'Finish dictating before you complete.', photos.busy && 'Wait for the photo to finish loading.', missing,
  ].find(Boolean) || '';
  const missingReason = addonCheck.holdReason(previewGuard.missingReason(hold));
  const wrapUp = useWrapUp({
    gate: ctx.wrapUp, submission, service, request, base, visitOutcome, applicationsRecorded, spotFlagEnabled: ctx.fastCompletePhase1 === true,
    fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking,
  });
  const submit = async ({ afterSave = false } = {}) => {
    if (first.waiting && !afterSave) return;
    if (missingReason && !submission.hasPendingBody()) return;
    if (saveFirst?.needed && !submission.hasPendingBody()) { await first.save(); return; }
    // A stored attempt replays its body unchanged, so it skips the review checks.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    submission.submit(
      () => ({
        visitOutcome,
        ...(ctx.visitIdentity ? { expectedVisit: ctx.visitIdentity } : {}),
        ...record(),
        completionPhotos: completionPhotosOf(slots, photos.list),
        technicianNotes: addonCheck.withNote(form).note.trim(),
        customerInteraction: form.customerHome,
        ...tipAndPost.fields(),
        ...wrapUp.fields(CUSTOMER_TEXT_FLAGS),
        ...addonCheck.notDoneField(),
      }),
      summary,
    );
  };
  const first = useSaveFirst(saveFirst, submit);
  return { photos, takeSlot, previewGuard, addonCheck, wrapUp, missingReason, submit };
}

/**
 * The form every one of these sheets shows, with the sheet's own questions as `children` between
 * the photos and the customer. `state` is useTermiteForm's, `heardNames` the chips
 * read from the note, `reportLines` the sentences the report quotes from it, `missing` the sheet's own hold ('' when none), `reminder` a
 * line that never holds, `visitOutcome` how it ended (completed unless the sheet asks), `record()` its /complete fields and `picker` its product
 * search, if any. `capture` names what its Video and Photos read (visit-capture/work.js); a sheet with those buttons on a card of its own
 * leaves it out and says when they show (`captureElsewhere`).
 */
export function TermiteVisitForm({ placeholder, state, heardNames, reportLines, reminder, picker = null, capture, captureElsewhere, children, ...props }) {
  const { service, request, ctx, submission, locked, dictationPending, slots } = props;
  const phase1 = ctx.fastCompletePhase1 === true;
  const { form, setField, off, toggleHeard } = state;
  const dictating = useDictationSources(props.onDictationPending);
  const tipAndPost = useTipAndPost({ service, request, form, setForm: state.setForm });
  const { photos, takeSlot, previewGuard, addonCheck, wrapUp, missingReason, submit } = useTermiteCompletion({ ...props, form, tipAndPost });

  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker?.coverProps} contact={<CustomerContact service={service} visit={ctx.visit} request={request} />}>
        {wrapUp.enabled && <TimeOnSite since={service?.onSiteAt} />}
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={phase1} ctx={ctx} />
          <CustomerRequestStrip enabled={phase1} request={ctx.customerRequest} />
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={state.appendNote} onDictationPending={dictating.note} serviceId={service?.id} locked={locked} micInside placeholder={placeholder} />
          <HeardSection title="From your note" names={heardNames} off={off} locked={locked} onToggle={toggleHeard} />
          <HeardSection title="The report will say" columns={1} names={reportLines} off={off} locked={locked} onToggle={toggleHeard} />
          <VisitPhotoReview visit={service} locked={locked} />
          <PhotosSection slots={slots} photos={photos} captureFor={{ service, request, work: capture, onNote: state.appendNote, onSlot: takeSlot }} captureElsewhere={captureElsewhere} locked={locked} busy={dictationPending} />
          {children}
          <TreatmentAddonsSection check={addonCheck} locked={locked} />
          <VisitCustomer value={form.customerHome} locked={locked} onChange={(value) => { setField('customerHome', value); service?.driveway?.onCustomerHomeChange?.(value); }} />
          <CloseoutExtras wrapUp={wrapUp} optional={tipAndPost.optional} clip={{ service, request, locked }}>
            <VisitTipAndPost offer={tipAndPost} serviceId={service?.id} locked={locked} onDictationPending={dictating.tip} />
          </CloseoutExtras>
        </fieldset>
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        missingReason={missingReason}
        // Only once the visit is otherwise ready: a reminder, never a hold.
        warnings={[!missingReason && !submission.retryPending && reminder].filter(Boolean)}
        statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} undoSend={ctx.undoSend} waiting={missingReason} />}
        label={SEND_LABEL}
        onSubmit={submit}
        coverProps={picker?.coverProps}
      />
      {picker?.sheet}
    </div>
  );
}

/** One question answered with a tap. */
export function ChoiceChips({ title, columns, choices, value, locked, onPick }) {
  return (
    <ChoiceSection title={title} columns={columns}>
      {choices.map((choice) => <Chip key={choice.value} label={choice.label} disabled={locked} pressed={value === choice.value} onClick={() => onPick(choice.value)} />)}
    </ChoiceSection>
  );
}

// What the record will say from the note, so a wrong read can be tapped off.
function HeardSection({ title, columns, names = [], off, locked, onToggle }) {
  if (!names.length) return null;
  return (
    <ChoiceSection title={title} columns={columns}>
      {names.map((name) => <Chip key={name} label={name} disabled={locked} pressed={!off.has(name)} onClick={() => onToggle(name)} />)}
    </ChoiceSection>
  );
}

function PhotosSection({ slots, photos, captureFor: { service, ...work }, captureElsewhere, locked, busy }) {
  const capture = useVisitCapture({ serviceId: service?.id, ...work });
  const buttons = capture.enabled && <CaptureButtons capture={capture} locked={locked} />;
  const shown = slotsToShow(slots, photos, capture.enabled || captureElsewhere);
  if (!shown.length) return buttons && <section className="tech-visit-choice-section">{buttons}</section>;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Photos</h3>
        {photos.list.length > 0 && <span className="tech-visit-muted">{`${photos.list.length} added`}</span>}
      </div>
      {buttons}
      <div className="tech-ts-slots u-scroll-strip" role="group" aria-label="Photos">
        {shown.map((slot) => (
          <PhotoSlot
            key={slot.key}
            slot={slot}
            photo={photos.slots[slot.key]}
            busy={photos.busyKeys.has(slot.key)}
            error={photos.errors[slot.key]}
            locked={locked || busy}
            onFile={(file) => photos.addPhoto(slot.key, file)}
            onClear={() => photos.clearPhoto(slot.key)}
          />
        ))}
      </div>
    </section>
  );
}
