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
  CLOSED_VISIT_STATUSES, Chip, ChoiceSection, FastCompleteFrame, RecoveredCompletion, SavedView, SheetHeader, TimeOnSite,
  VisitBody, VisitNote, detailsHandler, refusalWithoutContext, offersFullForm, submissionHolds, useDictationSources,
  useFastCompleteCloseGuard, visitChangedSinceSchedule,
  SEND_LABEL,
} from './FastCompleteParts';
import VisitTipAndPost, { useTipAndPost } from './VisitTipAndPost';
import { GuidedQueueClearer, PhotoSlot, VisitPhotoIdentityContext, buildVisitPhotoIdentity, slotsToShow, usePhotoSlotState } from './FastCompletePhotoSlots';
import { CollectPayment } from './FastCompleteReport';
import { useCustomerFromNote } from './TalkVisitLines';
import { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import CloseoutExtras from './CloseoutExtras';
import { LAWN } from '../../lib/finish-with-pest';
import { BaitVisitResults, StaysOpen, baitVisitsWait, useBothSubmissions, useBothVisits, useWrapUpService } from './FastCompleteBothVisits';
import { StopPages, StopSendFooter, firstPageOf, useLawnCatalog, useStopSheet } from './FastCompleteStopSheet';
import { useStopPart } from './useStopPart';
import {
  CustomerRequestStrip, DrivewayProgressStrip, HandoffAndMessages, StagedSheetBody, customerRequestFromContext,
  fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck,
} from './FastCompleteSpeedParts';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { Button, ActionFeedback } from '../ui';
import '../../styles/tech-workflow.css';
import { SheetDraftContext, useDraftState, useSheetDraft } from '../../hooks/useSheetDraft';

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

const fastContextOf = (visit, contextPath) => `/admin/dispatch/${visit?.id}/${contextPath}/fast-context`;

function useTermiteContext({ path, request, service, extra }) {
  const [ctx, setCtx] = useState(EMPTY_CONTEXT);
  const [attempt, setAttempt] = useState(0);
  const reads = !!service;
  useEffect(() => {
    if (!reads) return undefined;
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
  }, [reads, path, request, attempt, service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...ctx, retry };
}

/**
 * The sheet around one form. `contextPath` is its fast-context route segment, `contextExtra` (a module-level function) reads
 * its own context fields, `kind` is its visit's (FORM_VISITS in lib/finish-with-pest.js), `serviceLine` files a staged completion, `savedAs` tags a saved attempt whose body does not name its sheet,
 * and `form` is the form component.
 */
export function TermiteSheet({ kind, contextPath, contextExtra, serviceLine = 'termite', savedAs, form, service, request, operatorId, onClose, onCompleted, onFullForm, onViewDetails, suspended = false, collectOnSheet = false }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const sheetSuspended = suspended || paymentOpen;
  const dialogRef = useModalFocus(!sheetSuspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  const useVisitContext = (visit, read) => useTermiteContext({ path: fastContextOf(visit, contextPath), request: read, service: visit, extra: contextExtra });
  // `service.alsoFinish`: the same stop's other visits, each on its own page of this sheet (owner 2027-01-01).
  const both = useBothVisits({ service, request, operatorId, useContext: useVisitContext });
  const { ctx } = both;
  const lawnCatalog = useLawnCatalog(!!service?.alsoFinish?.some(({ typedType }) => typedType === LAWN), request);
  const submission = useBothSubmissions(both, useFastCompleteSubmit({
    base, request: both.send, serviceId: service?.id, operatorId, invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine, sheet: savedAs, stageLoading: stageWaitingForContext(ctx, service),
  }));
  const { submitting, done } = submission;
  const [dictationPending, setDictationPending] = useState(false);
  const [wrapChecking, setWrapChecking] = useState(false);
  // An open trap map has unsaved edits: Details and Close wait for it.
  const [mapOpen, setMapOpen] = useState(false);
  // A lawn page's treatment zone tracer opens over the sheet, which is inert meanwhile.
  const [overlay, setOverlay] = useState(null);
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
  const shared = { kind, lawnCatalog, onOverlay: setOverlay, service, request, ctx, submission, locked, dictationPending, onDictationPending: setDictationPending, onFullForm, isMobile, onWrapChecking: setWrapChecking, onMapOpen: setMapOpen };

  return (
    <FastCompleteFrame isMobile={isMobile} details={{ open: detailsHandler(ctx, onViewDetails, done), disabled: [locked, dictationPending, mapOpen].some(Boolean) }} dialogRef={dialogRef} titleId={titleId} onDismiss={close} suspended={sheetSuspended} dialogClassName="tech-lawn-sheet" {...frameProps} draft={{ service, operatorId, submission }} hiddenProps={overlay ? { 'aria-hidden': true, inert: '' } : undefined} overlay={overlay}>
      <SheetHeader titleId={titleId} service={service} visit={ctx.visit} done={!!done} locked={locked} dictationPending={dictationPending} submitting={[submitting, wrapChecking, mapOpen].some(Boolean)} onFullForm={onFullForm} fullFormOffered={offersFullForm(ctx)} onClose={close} bodyContact />
      {done ? (
        <SavedView stay={baitVisitsWait(submission.baits)} collects={collectOnSheet} service={service} notice={done.notice} response={done.response} onCompleted={() => onCompleted?.(done.response || null)}>
          <GuidedQueueClearer serviceId={service?.id} response={done.response} />
          {collectOnSheet && <CollectPayment result={done.response} service={service} onPaymentOpen={setPaymentOpen} />}
          <BaitVisitResults baits={submission.baits} onPaymentOpen={setPaymentOpen} />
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
        <Form {...props} operatorId={operatorId} tipRequest={props.request} />
      </StagedSheetBody>
    </VisitPhotoIdentityContext.Provider>
  );
}

// On a stop's sheet the tip and the blog post are the lead visit's, so they are not read for this one.
const NO_READ = async () => null;
const noop = () => {};
// The stop's sheet has the note, the closeout and the contact block.
const ofStop = (ctx) => ({ ...ctx, wrapUp: false, fastCompletePhase1: false });

/** One of these forms as a page of a stop's sheet (owner 2027-01-01). `contextPath`, `contextExtra` and `form` are as its own sheet has them. */
export function TermiteStopPage({ contextPath, contextExtra, form: Form, service, request, operatorId, submission, locked, isMobile, dictationPending, onDictationPending, products: _own, onOverlay: _none, ...stop }) {
  const ctx = useTermiteContext({ path: fastContextOf(service, contextPath), request, service, extra: contextExtra });
  const stopCtx = useMemo(() => ofStop(ctx), [ctx]);
  const visitIdentity = useMemo(() => buildVisitPhotoIdentity(service, ctx, operatorId), [service, ctx, operatorId]);
  // The visit's own draft, the one its own sheet keeps.
  const draft = useSheetDraft({ service, operatorId, submission });
  const why = ctx.loadError || ctx.blockedReason;
  const cannot = !ctx.loading && !!why;
  const { onPart } = stop;
  useEffect(() => { if (cannot) onPart({ cannot, touched: false, missing: '', action: null }); }, [cannot, onPart]);
  if (ctx.loading) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">Loading…</ActionFeedback>;
  if (why) {
    return (
      <>
        <ActionFeedback error={!!ctx.loadError} className="tech-visit-feedback tech-visit-loading">{why}</ActionFeedback>
        {ctx.loadError && <Button type="button" variant="primary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Retry</Button>}
      </>
    );
  }
  const touch = () => draft?.touch();
  return (
    <div onPointerDownCapture={touch} onInputCapture={touch} onChangeCapture={touch} onClickCapture={touch}>
      <SheetDraftContext.Provider value={draft}>
        <VisitPhotoIdentityContext.Provider value={visitIdentity}>
          <Form stop={stop} service={service} request={request} tipRequest={NO_READ} ctx={stopCtx} submission={submission} locked={locked} dictationPending={dictationPending} onDictationPending={onDictationPending} isMobile={isMobile} onWrapChecking={noop} onMapOpen={noop} />
        </VisitPhotoIdentityContext.Provider>
      </SheetDraftContext.Provider>
    </div>
  );
}

/** `stop`: the form is a page of a stop's sheet, whose note it shares. The form's answers (`initial` are the sheet's own) and what `readNote(note)` finds in the note. */
export function useTermiteForm({ stop, service, initial, readNote }) {
  const [form, setForm] = useDraftState('form', () => ({ note: '', tipId: '', customTip: '', blogPost: null, customerHome: service?.initialCustomerHome || '', ...initial }));
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  useCustomerFromNote({ note: form.note, service, setForm });
  const ownNote = useCallback((text) => {
    setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text }));
  }, []);
  // What the note plainly says goes on the record as said, with nothing to confirm (owner 2026-12-28).
  const heard = useMemo(() => readNote(form.note), [readNote, form.note]);
  return { form, setForm, setField, appendNote: stop?.onNote || ownNote, heard };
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
// failed (`ready` false) stops there, with the sheet's own Retry. `onFailed` opens the page that says what went wrong.
function useSaveFirst(saveFirst, next, onFailed) {
  const [saved, setSaved] = useState(null); // the read the save was made from, while waiting for a newer one
  const savingRef = useRef(false);
  const nextRef = useRef(next);
  nextRef.current = next;
  const { version, loading, ready } = saveFirst || {};
  useEffect(() => {
    if (!saved || loading || version === saved) return;
    setSaved(null);
    if (ready) nextRef.current({ afterSave: true });
    else onFailed();
  }, [saved, version, loading, ready]);
  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaved(version);
    const landed = await saveFirst.save();
    savingRef.current = false;
    if (landed) return;
    setSaved(null);
    onFailed();
  };
  return { waiting: !!saved, save };
}

// The same save on a page of a stop's sheet, whose completion is taken when the lead's is sent: a step of its own on the stop's
// button, and until it is saved and read again the page is not ready.
const SAVE_STEP = 'Save the trap map first.';
function saveStepOf(saveFirst, first, missing) {
  if (first.waiting) return { missing: SAVE_STEP, barAction: { label: 'Saving…', disabled: true } };
  if (missing || !saveFirst?.needed) return { missing, barAction: null };
  return { missing: SAVE_STEP, barAction: { label: 'Save map', onClick: first.save } };
}

// What Complete waits for, and what it sends: the sheet's own `missing` hold and
// `record()` fields, joined to the photos, wrap-up, add-ons and preview check.
function useTermiteCompletion({ sheet, service, request, ctx, submission, locked, dictationPending, onWrapChecking, slots, form, missing, record, summary, applicationsRecorded = false, reentryProducts, tipAndPost, saveFirst, slotRef, stop }) {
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
    gate: ctx.wrapUp, submission, service: useWrapUpService(sheet.stop, service), request, base, applicationsRecorded, reentryProducts, spotFlagEnabled: ctx.fastCompletePhase1 === true,
    fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking,
  });
  const buildBody = () => ({
    visitOutcome: 'completed',
    ...(ctx.visitIdentity ? { expectedVisit: ctx.visitIdentity } : {}),
    ...record(),
    completionPhotos: completionPhotosOf(slots, photos.list),
    technicianNotes: addonCheck.withNote(form).note.trim(),
    customerInteraction: form.customerHome,
    ...tipAndPost.fields(),
    ...wrapUp.fields(CUSTOMER_TEXT_FLAGS),
    ...addonCheck.notDoneField(),
  });
  const held = sheet.holds(missingReason);
  const submit = async ({ afterSave = false } = {}) => {
    if (first.waiting && !afterSave) return;
    if (held && !submission.hasPendingBody()) return;
    if (saveFirst?.needed && !submission.hasPendingBody()) { await first.save(); return; }
    // A stored attempt replays its body unchanged, so it skips the review checks.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    submission.submit(() => sheet.field(buildBody()), summary);
  };
  const first = useSaveFirst(saveFirst, stop ? noop : submit, () => (stop ? stop.onOpen() : sheet.setPage(sheet.list[0].key)));
  return { ...saveStepOf(saveFirst, first, missingReason), photos, takeSlot, previewGuard, addonCheck, wrapUp, held, buildBody, submit };
}

/**
 * The form every one of these sheets shows, with the sheet's own questions as `children` between
 * the photos and the customer. `state` is useTermiteForm's, `missing` the sheet's own hold ('' when none), `reminder` a
 * line that never holds, `record()` its /complete fields and `picker` its product
 * search, if any. `capture` names what its Video and Photos read (visit-capture/work.js); a sheet with those buttons on a card of its own
 * leaves it out and says when they show (`captureElsewhere`). `touched`: whether anything of the sheet's own was tapped or typed, which
 * is what finishes the visit on a stop's sheet (`stop`, TermiteStopPage).
 */
export function TermiteVisitForm({ kind, stop, touched = false, lawnCatalog, operatorId, onOverlay, tipRequest, placeholder, state, reminder, picker = null, capture, captureElsewhere, children, ...props }) {
  const { service, request, ctx, submission, locked, dictationPending, onDictationPending, slots } = props;
  const { form, setForm } = state;
  const sheet = useStopSheet({ first: stop ? undefined : firstPageOf(kind), ctx, recordState: {}, service, note: form.note, setForm, forms: { products: lawnCatalog, request, operatorId, submissions: submission.forms, isMobile: props.isMobile, dictationPending, onDictationPending, onOverlay } });
  const tipAndPost = useTipAndPost({ service, request: tipRequest, form, setForm });
  const completion = useTermiteCompletion({ ...props, stop, sheet, form, tipAndPost });
  const { photos, takeSlot, previewGuard, addonCheck, missing, barAction, buildBody } = completion;
  useStopPart(stop, { missing, touched: touched || photos.list.length > 0, barAction, buildBody, setForm });
  const work = (
    <>
      <PhotosSection slots={slots} photos={photos} captureFor={{ service, request, work: capture, onNote: state.appendNote, onSlot: takeSlot }} captureElsewhere={captureElsewhere} locked={locked} busy={dictationPending} />
      {children}
      <TreatmentAddonsSection check={addonCheck} locked={locked} />
    </>
  );
  if (stop) {
    return (
      <div {...picker?.coverProps}>
        <fieldset className="tech-visit-form" disabled={locked}>{work}</fieldset>
        {previewGuard.control}
        {picker?.sheet}
      </div>
    );
  }
  return <TermiteVisit {...{ ...props, sheet, work, completion, tipAndPost, placeholder, state, reminder, picker }} />;
}

// The visit's own sheet: the customer, the note, the pages and the button.
function TermiteVisit({ service, request, ctx, submission, locked, dictationPending, onDictationPending, sheet, work, completion, tipAndPost, placeholder, state, reminder, picker }) {
  const phase1 = ctx.fastCompletePhase1 === true;
  const dictating = useDictationSources(onDictationPending);
  const { previewGuard, wrapUp, held, submit } = completion;
  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker?.coverProps} contact={<CustomerContact service={service} visit={ctx.visit} request={request} />}>
        {wrapUp.enabled && <TimeOnSite since={service?.onSiteAt} />}
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={phase1} ctx={ctx} />
          <CustomerRequestStrip enabled={phase1} request={ctx.customerRequest} />
          <VisitNote note={state.form.note} onChange={(value) => state.setField('note', value)} onDictated={state.appendNote} onDictationPending={dictating.note} serviceId={service?.id} locked={locked} micInside placeholder={placeholder} />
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
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <StopSendFooter
        sheet={sheet} disabled={locked || dictationPending}
        submission={wrapUp.lock(submission)}
        missingReason={held}
        // Only once the visit is otherwise ready: a reminder, never a hold.
        warnings={[!held && !submission.retryPending && reminder].filter(Boolean)}
        statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />}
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

function PhotosSection({ slots, photos, captureFor: { service, ...work }, captureElsewhere, locked, busy }) {
  const capture = useVisitCapture({ serviceId: service?.id, ...work });
  const buttons = !captureElsewhere && <CaptureButtons capture={capture} locked={locked} />;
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
