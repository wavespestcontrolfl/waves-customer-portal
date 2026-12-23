// client/src/components/tech/FastCompleteTermiteTreatmentSheet.jsx
//
// Fast Complete for TERMITE TREATMENTS (trenching, liquid, foam and spot visits),
// laid out like the lawn and tree & shrub sheets (owner 2026-12-23): a note, the
// photos, how the work was done, the products, the posted notice, who was home.
// New-construction pre-treats, WDO and the slab certificate keep the full form.
//
// The visit stays a TYPED termite_treatment completion through the full
// /admin/dispatch/:id/complete, so every server rule still runs. The product
// name, EPA number, strength and ounces are worked out (lib/termite-short-form.js),
// and the termite type, evidence and areas are read from the note on the phone:
// what the tech does not say stays blank. No type in the note shows a reminder
// that never holds Complete. No activity score is asked or sent.
//
// The posted notice is always a tap, never read from the note, and a trench or
// rod job waits for Yes (the server refuses it otherwise).
//
// Context, visit identity and the catalog come from GET
// /admin/dispatch/:id/termite-treatment/fast-context.
import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import useIsMobile from '../../hooks/useIsMobile';
import useModalFocus from '../../hooks/useModalFocus';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { recapVisitIdentity } from '../../hooks/useServiceRecapDraft';
import useFastCompleteSubmit from '../../hooks/useFastCompleteSubmit';
import { completionInvoiceFields } from '../../lib/completion-invoice-fields';
import { amountText, categoryLabel, productUnits } from '../../lib/fast-complete-products';
import {
  PROTOCOL_PRODUCTS, TERMITE_FINDINGS_TYPE, WORK_CHOICES, epaOf, readTermiteNote, rowAmount, strengthOf,
  termiteFindings, termiteProductKind, termiteProducts,
} from '../../lib/termite-short-form';
import VisitPhotoReview from './VisitPhotoReview';
import { customerMessagesFromContext } from './CustomerMessages';
import {
  AmountEntry, CLOSED_VISIT_STATUSES, Chip, ChoiceSection, CompleteFooter, FastCompleteFrame, OtherProductButton, ProductTileButton,
  RecoveredCompletion, SavedView, SheetHeader, TimeOnSite, TipSection, VisitBody, VisitNote, detailsHandler, refusalWithoutContext,
  submissionHolds, techTipsOf, toggleInSet, useDictationSources, useFastCompleteCloseGuard, useProductPicker, useTipLibrary, visitChangedSinceSchedule,
} from './FastCompleteParts';
import { GuidedQueueClearer, PhotoSlot, VisitPhotoIdentityContext, buildVisitPhotoIdentity, usePhotoSlotState } from './FastCompletePhotoSlots';
import { CollectPayment, CustomerHomeSection, DEFAULT_CUSTOMER_HOME } from './FastCompleteReport';
import { WrapUpFooterStrip, useWrapUp } from './FastCompleteWrapUp';
import {
  CollapsibleWrapUp, CustomerRequestStrip, DrivewayProgressStrip, HandoffAndMessages, StagedSheetBody, customerRequestFromContext,
  fastCompletePhase1FromContext, fieldFindingContextFromContext, handoffFromContext, stageWaitingForContext, undoSendFromContext, usePreviewGuardCheck,
} from './FastCompleteSpeedParts';
import { TreatmentAddonsSection, treatmentAddonsContextFrom, useTreatmentAddonsCheck } from './TreatmentAddonsCheck';
import { Button, ActionFeedback, Input } from '../ui';
import '../../styles/tech-workflow.css';

// `photoType` is the record's own before / after; the notice is told apart by its caption.
const PHOTO_SLOTS = [
  { key: 'termite_before', label: 'Before', required: true, caption: 'The area before you treat', photoType: 'before' },
  { key: 'termite_after', label: 'After', required: true, caption: 'The finished work', photoType: 'after' },
  { key: 'termite_notice', label: 'Posted notice', required: false, caption: 'The notice where you placed it', photoType: 'after', reportCaption: 'Posted notice' },
];
const ADD_PHOTOS = 'Add the 2 required photos';
const hasRequiredPhotos = (photos) => PHOTO_SLOTS.every((slot) => !slot.required || photos.some((photo) => photo.slotKey === slot.key));

// The tech's words for the typed form's posted_notice options.
const NOTICE_CHOICES = [{ value: 'Yes', label: 'Yes' }, { value: 'No', label: 'No' }, { value: 'Not applicable', label: 'Not needed' }];
const CUSTOMER_TEXT_FLAGS = { sendCompletionSms: true, requestReview: true, includePayLink: true, reviewTiming: 'auto' };
const TYPE_REMINDER = 'Your note doesn’t say which termites. Add it if you know. You can still finish.';

function productRow(product, { where = '', added = false } = {}) {
  const { dimension, unit } = productUnits(product, { method: '' });
  return {
    product, productId: product.id, name: product.name, where, added, active: added, info: termiteProductKind(product),
    dimension, totalAmount: '', amountUnit: unit, gallons: '', strength: '', epa: '',
  };
}

const protocolRows = (products) => PROTOCOL_PRODUCTS
  .map(({ name, where }) => ({ product: products.find((product) => name.test(product.name)), where }))
  .filter(({ product }) => product)
  .map(({ product, where }) => productRow(product, { where }));

// Why the live context can't be completed here, or '' when it can.
function blockedReasonFor(data, service) {
  const visit = data?.service || {};
  if (visitChangedSinceSchedule(visit, service)) return 'This visit changed since your schedule loaded. Close and reopen it from the schedule.';
  if (CLOSED_VISIT_STATUSES.has(String(visit.status || ''))) return `This visit is already ${visit.status}. Close and reopen it from the schedule.`;
  return data?.eligible === true ? '' : 'This visit needs the full form.';
}

// Reasons that are a failed read, not this visit's eligibility: a retry fixes them.
const RETRYABLE_REASONS = new Set(['catalog_unavailable', 'profile_unavailable']);
const EMPTY_CONTEXT = { loading: true, loadError: '', blockedReason: '', products: [], rows: [], work: 'trench', tracedFeet: null, visit: null, visitIdentity: null, wrapUp: false };

function contextFrom(data, service) {
  if (data?.eligible !== true && RETRYABLE_REASONS.has(data?.reason)) {
    return { ...EMPTY_CONTEXT, loading: false, loadError: 'Couldn’t load this visit’s products. Try again.' };
  }
  const products = (Array.isArray(data?.products) ? data.products : []).filter(Boolean);
  return {
    loading: false,
    loadError: '',
    blockedReason: blockedReasonFor(data, service),
    visit: data?.service || {},
    visitIdentity: recapVisitIdentity(data?.service),
    products,
    rows: protocolRows(products),
    work: WORK_CHOICES.some((choice) => choice.value === data?.bookedWork) ? data.bookedWork : 'trench',
    tracedFeet: Number(data?.tracedFeet) > 0 ? Number(data.tracedFeet) : null,
    wrapUp: data?.wrapUp === true,
    fastCompletePhase1: fastCompletePhase1FromContext(data),
    lastTechHandoff: handoffFromContext(data),
    customerMessages: customerMessagesFromContext(data),
    customerRequest: customerRequestFromContext(data),
    fieldFindingContext: fieldFindingContextFromContext(data),
    undoSend: undoSendFromContext(data),
    ...treatmentAddonsContextFrom(data),
  };
}

function useTermiteContext({ base, request, service }) {
  const [ctx, setCtx] = useState(EMPTY_CONTEXT);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setCtx(EMPTY_CONTEXT);
    request(`${base}/termite-treatment/fast-context`)
      .then((data) => { if (active) setCtx(contextFrom(data, service)); })
      .catch((err) => {
        if (!active) return;
        const moved = err?.status === 404 || err?.status === 409;
        setCtx({ ...EMPTY_CONTEXT, loading: false, ...(moved ? { blockedReason: 'This visit needs the full form.' } : { loadError: err?.message || 'Failed to load this visit' }) });
      });
    return () => { active = false; };
  }, [base, request, attempt, service?.routedCustomerId, service?.routedScheduledDate, service?.routedPropertyId, service?.routedAddress]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...ctx, retry };
}

function useProductRows(ctx) {
  const [rows, setRows] = useState(ctx.rows);
  const updateRow = useCallback((productId, patch) => setRows((prev) => prev.map((row) => (row.productId === productId ? { ...row, ...patch } : row))), []);
  const addProduct = useCallback((product) => setRows((prev) => (prev.some((row) => row.productId === product.id)
    ? prev.map((row) => (row.productId === product.id ? { ...row, active: true } : row))
    : [...prev, productRow(product, { added: true })])), []);
  const removeRow = useCallback((productId) => setRows((prev) => prev.filter((row) => row.productId !== productId)), []);
  return { rows, active: useMemo(() => rows.filter((row) => row.active), [rows]), updateRow, addProduct, removeRow };
}

function noticeHold(work, notice) {
  if (!notice) return 'Was the notice posted?';
  return work === 'trench' && notice !== 'Yes' ? 'Post the notice, then tap Yes.' : '';
}

// The first thing Complete still waits for, or ''.
function missingRequirement({ form, active, photos, skipPhotos, dictationPending }) {
  const noAmount = active.find((row) => !rowAmount(row));
  const noStrength = active.find((row) => !strengthOf(row));
  const noEpa = active.find((row) => !epaOf(row));
  const notice = noticeHold(form.work, form.notice);
  const [, reason = ''] = [
    [dictationPending, 'Finish dictating before you complete.'],
    [photos.busy, 'Wait for the photo to finish loading.'],
    [!active.length, 'Pick the product you applied.'],
    [noAmount, noAmount && `Enter the ${noAmount.info.kind === 'mix' ? 'gallons of mix' : 'amount'} for ${noAmount.name}.`],
    [noStrength, noStrength && `Enter the strength for ${noStrength.name}.`],
    [noEpa, noEpa && `Enter the EPA number for ${noEpa.name}.`],
    [form.work === 'trench' && !(Number(form.feet) > 0), 'Enter the feet treated.'],
    [notice, notice],
    [!skipPhotos && !hasRequiredPhotos(photos.list), ADD_PHOTOS],
  ].find(([missing]) => missing) || [];
  return reason;
}

function completionPhotosOf(list) {
  return list.map((photo, index) => {
    const slot = PHOTO_SLOTS.find((item) => item.key === photo.slotKey);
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

function completionBody({ ctx, form, active, photos, heard, tipsAvailable, customerText }) {
  const visit = { work: form.work, rows: active, feet: form.feet, notice: form.notice, heard };
  return {
    visitOutcome: 'completed',
    ...(ctx.visitIdentity ? { expectedVisit: ctx.visitIdentity } : {}),
    products: termiteProducts(visit),
    structuredFindings: { type: TERMITE_FINDINGS_TYPE, values: termiteFindings(visit) },
    completionPhotos: completionPhotosOf(photos),
    technicianNotes: form.note.trim(),
    customerInteraction: form.customerHome,
    techTips: techTipsOf(form, tipsAvailable),
    ...customerText,
  };
}

export default function FastCompleteTermiteTreatmentSheet({ service, request, operatorId, onClose, onCompleted, onFullForm, onViewDetails, suspended = false, collectOnSheet = false }) {
  const isMobile = useIsMobile();
  const closeRef = useRef(null);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const sheetSuspended = suspended || paymentOpen;
  const dialogRef = useModalFocus(!sheetSuspended, () => closeRef.current?.());
  useLockBodyScroll(true);
  const titleId = useId();
  const base = `/admin/dispatch/${service?.id}`;
  const ctx = useTermiteContext({ base, request, service });
  const submission = useFastCompleteSubmit({
    base, request, serviceId: service?.id, operatorId, invoiceFields: completionInvoiceFields(service), undoSend: ctx.undoSend, serviceLine: 'termite', stageLoading: stageWaitingForContext(ctx, service),
  });
  const { submitting, done } = submission;
  const [dictationPending, setDictationPending] = useState(false);
  const [wrapChecking, setWrapChecking] = useState(false);
  // A dismissal the schedule may be stale for asks the parent to refresh.
  const closeNow = useCallback(() => {
    if (submitting || wrapChecking) return;
    if (done) onCompleted?.(done.response || null);
    else onClose?.(ctx.blockedReason || submission.failure ? { refresh: true } : undefined);
  }, [submitting, wrapChecking, done, ctx.blockedReason, submission.failure, onClose, onCompleted]);
  const { requestClose: close, frameProps } = useFastCompleteCloseGuard({
    blocked: submitting || wrapChecking,
    skipWhen: [done, ctx.blockedReason, submission.failure, submission.unverified, submission.refusal, submission.staged, ctx.loading, ctx.loadError],
    onClose: closeNow,
  });
  closeRef.current = close;
  const locked = submissionHolds(submission) || wrapChecking;
  const shared = { service, request, ctx, submission, locked, dictationPending, onDictationPending: setDictationPending, onFullForm, isMobile, onWrapChecking: setWrapChecking };

  return (
    <FastCompleteFrame isMobile={isMobile} details={{ open: detailsHandler(ctx, onViewDetails, done), disabled: locked || dictationPending }} dialogRef={dialogRef} titleId={titleId} onDismiss={close} suspended={sheetSuspended} dialogClassName="tech-lawn-sheet" {...frameProps}>
      <SheetHeader titleId={titleId} title={done ? 'Termite treatment complete' : 'Complete termite treatment'} service={service} visit={ctx.visit} done={!!done} locked={locked} dictationPending={dictationPending} submitting={submitting || wrapChecking} onFullForm={onFullForm} onClose={close} bodyContact />
      {done ? (
        <SavedView service={service} summary={done.summary} notice={done.notice} response={done.response} onCompleted={() => onCompleted?.(done.response || null)}>
          <GuidedQueueClearer serviceId={service?.id} response={done.response} />
          {collectOnSheet && <CollectPayment result={done.response} service={service} onPaymentOpen={setPaymentOpen} />}
        </SavedView>
      ) : <SheetBody {...shared} operatorId={operatorId} />}
    </FastCompleteFrame>
  );
}

function SheetBody({ operatorId, ...props }) {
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
          <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" onClick={ctx.retry}>Try again</Button>
        </div>
      </div>
    );
  }
  if (ctx.blockedReason) return <ActionFeedback className="tech-visit-feedback tech-visit-loading">{ctx.blockedReason}</ActionFeedback>;
  return (
    <VisitPhotoIdentityContext.Provider value={visitIdentity}>
      <StagedSheetBody submission={submission} driveway={service?.driveway} ctx={ctx}>
        <DrivewayProgressStrip driveway={service?.driveway} />
        <TermiteForm {...props} />
      </StagedSheetBody>
    </VisitPhotoIdentityContext.Provider>
  );
}

function useTermiteForm(ctx, service) {
  const [form, setForm] = useState(() => ({
    note: '', work: ctx.work, feet: ctx.tracedFeet ? String(ctx.tracedFeet) : '', notice: '', tipId: '', customTip: '',
    customerHome: service?.initialCustomerHome || DEFAULT_CUSTOMER_HOME,
  }));
  const setField = useCallback((key, value) => setForm((prev) => ({ ...prev, [key]: value })), []);
  const appendNote = useCallback((text) => {
    setForm((prev) => ({ ...prev, note: prev.note.trim() ? `${prev.note.trimEnd()} ${text}` : text }));
  }, []);
  // What the note plainly says, less anything the tech tapped off.
  const [off, setOff] = useState(() => new Set());
  const said = useMemo(() => readTermiteNote(form.note), [form.note]);
  const heard = useMemo(() => readTermiteNote(form.note, off), [form.note, off]);
  const toggleHeard = useCallback((name) => setOff((prev) => toggleInSet(prev, name)), []);
  return { form, setForm, setField, appendNote, said, heard, off, toggleHeard };
}

function TermiteForm({ service, request, ctx, submission, locked, dictationPending, onDictationPending, onFullForm, isMobile, onWrapChecking }) {
  const base = `/admin/dispatch/${service?.id}`;
  const phase1 = ctx.fastCompletePhase1 === true;
  const products = useProductRows(ctx);
  const { active } = products;
  const { form, setForm, setField, appendNote, said, heard, off, toggleHeard } = useTermiteForm(ctx, service);
  const dictating = useDictationSources(onDictationPending);
  const tips = useTipLibrary({ base, request });
  const photos = usePhotoSlotState({ base, slots: PHOTO_SLOTS });
  const [skipPhotos, setSkipPhotos] = useState(false);
  const picker = useProductPicker({
    products: ctx.products, commonProducts: [], rows: products.rows, locked: locked || dictationPending, isMobile, onFullForm, onPick: products.addProduct,
  });
  const previewGuard = usePreviewGuardCheck(ctx, locked);
  const addonCheck = useTreatmentAddonsCheck(ctx.treatmentAddons, ctx.treatmentAddonsUnavailable);
  const missingReason = addonCheck.holdReason(previewGuard.missingReason(missingRequirement({ form, active, photos, skipPhotos, dictationPending })));
  const wrapUp = useWrapUp({ gate: ctx.wrapUp, submission, service, request, base, applicationsRecorded: active.length > 0, spotFlagEnabled: phase1, fieldFindingContext: ctx.fieldFindingContext, onChecking: onWrapChecking });
  const submit = async () => {
    if (missingReason && !submission.hasPendingBody()) return;
    // A stored attempt replays its body unchanged, so it skips the review checks.
    if (wrapUp.needsCheck() && !(await wrapUp.check())) return;
    submission.submit(
      () => ({
        ...completionBody({ ctx, form: addonCheck.withNote(form), active, photos: photos.list, heard, tipsAvailable: !!tips, customerText: wrapUp.fields(CUSTOMER_TEXT_FLAGS) }),
        ...addonCheck.notDoneField(),
      }),
      active.map((row) => row.name).join(', '),
    );
  };

  return (
    <div className="tech-visit-form-area">
      <VisitBody service={service} ctx={ctx} {...picker.coverProps}>
        {wrapUp.enabled && <TimeOnSite since={service?.onSiteAt} />}
        <fieldset className="tech-visit-form" disabled={locked}>
          <HandoffAndMessages enabled={phase1} ctx={ctx} />
          <CustomerRequestStrip enabled={phase1} request={ctx.customerRequest} />
          <VisitNote note={form.note} onChange={(value) => setField('note', value)} onDictated={appendNote} onDictationPending={dictating.note} serviceId={service?.id} locked={locked} micInside placeholder="What you treated, where, and what you saw" />
          <HeardSection said={said} off={off} locked={locked} onToggle={toggleHeard} />
          <VisitPhotoReview visit={service} locked={locked} />
          <PhotosSection photos={photos} locked={locked || dictationPending} />
          {!skipPhotos && !hasRequiredPhotos(photos.list) && (
            <button type="button" className="tech-visit-header-link tech-ts-skip" disabled={locked} onClick={() => setSkipPhotos(true)}>Can’t take the photos?</button>
          )}
          <ChoiceSection title="How">
            {WORK_CHOICES.map(({ value, label }) => <Chip key={value} label={label} disabled={locked} pressed={form.work === value} onClick={() => setField('work', value)} />)}
          </ChoiceSection>
          <ProductsSection products={products} form={form} traced={ctx.tracedFeet} locked={locked} picker={picker} onFeet={(value) => setField('feet', value)} />
          <ChoiceSection title="Notice posted?" columns={3}>
            {NOTICE_CHOICES.map(({ value, label }) => <Chip key={value} label={label} disabled={locked} pressed={form.notice === value} onClick={() => setField('notice', value)} />)}
          </ChoiceSection>
          <TreatmentAddonsSection check={addonCheck} locked={locked} />
          <CustomerHomeSection value={form.customerHome} locked={locked} onChange={(value) => { setField('customerHome', value); service?.driveway?.onCustomerHomeChange?.(value); }} />
          {!!tips && (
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
        {submission.submitting && <ActionFeedback className="tech-visit-feedback">Saving completion…</ActionFeedback>}
        {previewGuard.control}
      </VisitBody>
      <CompleteFooter
        submission={wrapUp.lock(submission)}
        missingReason={missingReason}
        reasonInButton={missingReason === ADD_PHOTOS}
        // Only once the visit is otherwise ready: a reminder, never a hold.
        warnings={!missingReason && !heard.termite && !submission.retryPending ? [TYPE_REMINDER] : []}
        statusStrip={<WrapUpFooterStrip wrapUp={wrapUp} />}
        label="Complete termite treatment"
        onSubmit={submit}
        coverProps={picker.coverProps}
      />
      {picker.sheet}
    </div>
  );
}

// What the record will say from the note, so a wrong read can be tapped off.
function HeardSection({ said, off, locked, onToggle }) {
  const names = [said.termite, ...said.evidence, ...said.areas].filter(Boolean);
  if (!names.length) return null;
  return (
    <ChoiceSection title="From your note">
      {names.map((name) => <Chip key={name} label={name} disabled={locked} pressed={!off.has(name)} onClick={() => onToggle(name)} />)}
    </ChoiceSection>
  );
}

function PhotosSection({ photos, locked }) {
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Photos</h3>
        <span className="tech-visit-muted">{`${photos.list.length} added`}</span>
      </div>
      <div className="tech-ts-slots">
        {PHOTO_SLOTS.map((slot) => (
          <PhotoSlot
            key={slot.key}
            slot={slot}
            photo={photos.slots[slot.key]}
            busy={photos.busyKeys.has(slot.key)}
            error={photos.errors[slot.key]}
            locked={locked}
            onFile={(file) => photos.addPhoto(slot.key, file)}
            onClear={() => photos.clearPhoto(slot.key)}
          />
        ))}
      </div>
    </section>
  );
}

function tileDetail(row) {
  const amount = row.active ? rowAmount(row) : null;
  if (amount) return row.info.kind === 'mix' ? `${row.gallons} gal of mix` : amountText(row.totalAmount, row.amountUnit);
  if (row.active) return 'How much?';
  return [row.where, 'Tap if applied'].filter(Boolean).join(' · ');
}

function ProductsSection({ products, form, traced, locked, picker, onFeet }) {
  const { rows, active, updateRow, removeRow } = products;
  return (
    <section className="tech-visit-choice-section">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Products used</h3>
        {rows.some((row) => !row.added) && <span className="tech-visit-muted">Termite protocol</span>}
      </div>
      {picker.inlineSearch}
      <div className="tech-visit-tile-grid tech-visit-tile-grid--1 tech-product-lines tech-product-lines--suggested">
        {rows.map((row) => (
          <ProductTileButton key={row.productId} row={row} detail={tileDetail(row)} off={!row.active} added={row.added && row.active} ariaProps={{ 'aria-pressed': row.active }} disabled={locked} onClick={() => updateRow(row.productId, { active: !row.active })} />
        ))}
      </div>
      {active.map((row, index) => (
        <ProductEditor key={row.productId} row={row} locked={locked} onChange={(patch) => updateRow(row.productId, patch)} onRemove={() => removeRow(row.productId)}>
          {/* One length for the visit, asked once. */}
          {form.work === 'trench' && index === 0 && (
            <div>
              <NumberBox label="Feet treated" value={form.feet} locked={locked} onChange={onFeet} />
              {traced && Number(form.feet) === traced && <p className="tech-visit-muted">From your map trace</p>}
            </div>
          )}
        </ProductEditor>
      ))}
      {!picker.inlineSearch && <OtherProductButton {...picker.button} popover={picker.popover} />}
    </section>
  );
}

function NumberBox({ label, value, locked, onChange }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="tech-product-editor-label">{label}</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode="decimal" min="0" step="any" disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

// Asked only when the app does not know it for this product.
function TextBox({ label, placeholder, value, locked, onChange }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="tech-product-editor-label">{label}</label>
      <Input id={id} className="tech-visit-control" type="text" maxLength={60} placeholder={placeholder} disabled={locked} value={value} onChange={(e) => onChange(e.target.value)} />
    </div>
  );
}

// "51.2 fl oz Termidor SC · 0.06% · EPA 7969-210": what goes on the record.
function recordLine(row) {
  const amount = rowAmount(row);
  if (!amount) return '';
  const known = [strengthOf(row), epaOf(row) && `EPA ${epaOf(row)}`].filter(Boolean);
  return [`${amountText(amount.totalAmount, amount.amountUnit)} ${row.name}`, ...known].join(' · ');
}

function ProductEditor({ row, locked, onChange, onRemove, children }) {
  const nameId = useId();
  const amountId = useId();
  const mix = row.info.kind === 'mix';
  const line = recordLine(row);
  return (
    <div role="group" aria-labelledby={nameId} className="tech-product-editor">
      <div className="tech-product-editor-head">
        <h4 id={nameId} className="tech-product-editor-name">{row.name}</h4>
        <span className="tech-visit-muted">{categoryLabel(row.product)}</span>
      </div>
      {mix ? (
        <div className="tech-product-editor-actions">
          <NumberBox label="Gallons of mix" value={row.gallons} locked={locked} onChange={(gallons) => onChange({ gallons })} />
          {children}
        </div>
      ) : (
        <>
          <AmountEntry id={amountId} row={row} locked={locked} onChange={onChange} />
          {children}
        </>
      )}
      {!row.info.strength && <TextBox label="Strength" placeholder="e.g. 0.06%" value={row.strength} locked={locked} onChange={(strength) => onChange({ strength })} />}
      {!row.product?.epa_reg_number && <TextBox label="EPA number" placeholder="On the label" value={row.epa} locked={locked} onChange={(epa) => onChange({ epa })} />}
      {line && <p className="tech-visit-muted" role="status">{line}</p>}
      {row.added && (
        <div className="tech-product-editor-actions">
          <Button type="button" variant="secondary" className="tech-visit-action tech-product-remove" disabled={locked} onClick={onRemove}>Remove</Button>
        </div>
      )}
    </div>
  );
}
