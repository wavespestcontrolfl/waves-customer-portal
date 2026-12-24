// client/src/components/tech/FastCompleteWrapUp.jsx
//
// The "Wrap-up" section of the Fast Complete sheets: the bottom of the
// full Complete Service form (SchedulePage's CompletionPanel, "Options" and "Next scheduled visit")
// on the sheet. Always open: the sheets are made to be fast, not short. Its rows and the rules for
// showing, disabling and posting each one are the full form's, from the same lib functions
// (lib/completion-review-timing.js, lib/completion-invoice-prediction.js).
//
// useWrapUp holds the state and yields the body fragment (`fields()`) and the submit-time guard
// (`check()`); the sheet spreads the fragment into its /complete body in place of the fixed
// customer-text flags, so the shared submit hook (stored attempts, retry under the same key) sees
// one body. Untouched, the fragment is exactly those four flags (a typed next-visit note adds two keys). "Backdated closeout" and "One-time
// recap + review only" change charging and invoicing: they stay on the full form.
import React, { useEffect, useId, useRef, useState } from 'react';
import { getAdminUser } from '../../lib/adminAuth';
import {
  REVIEW_TIMING_DEFAULT,
  REVIEW_TIMING_OPTIONS,
  MAX_REVIEW_DELAY_MS,
  completionReportTextExpected,
  completionReviewHint,
  completionReviewSuppressionReason,
  completionWillReview,
  formatReentryStepperMinutes,
  pickFirstAskOptOutReasonAsync,
  reviewBoxLabel,
} from '../../lib/completion-review-timing';
import {
  ACTIVE_CARD_HOLD_NOTICE,
  REENTRY_MAX,
  customTimeProblem,
  exclusionQuoteHref,
  normalizeSkipCardCharge,
  sameDayExclusionPromptCopy,
  previewRecheckWanted,
  skipCardChargeChoicesForRole,
  skipCardChargeHelperText,
  wrapUpBilling,
  wrapUpEarlyProblem,
  wrapUpFields,
  wrapUpFooterStatus,
  wrapUpShowPayLink,
} from '../../lib/fast-complete-wrap-up';
import { NEXT_VISIT_NOTE_MAX } from '../../lib/completion-next-visit-note';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
import { useNextVisit, useReentrySteppers, useReviewPreview } from '../../hooks/useWrapUpReads';
import { composerReplacesReviewTiming } from '../../lib/visit-followup-composer';
import VisitFollowUpComposer, { useVisitFollowUpComposerState } from './VisitFollowUpComposer';
import { TimeOnSite } from './FastCompleteParts';
import { onSiteMinutesOf } from '../../lib/on-site-time';
import { Button, Checkbox, Input, Select } from '../ui';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import '../../styles/tech-workflow.css';

// The steppers' step, the full form's.
const REENTRY_STEPS = { exterior: 5, interior: 15 };
const NEXT_VISIT_DATE = { weekday: 'short', month: 'short', day: 'numeric' };
const INITIAL_CHOICE = { sendSms: true, includePayLink: true, skipCardCharge: null, requestReview: true, reviewOptOutReason: null, reviewTiming: REVIEW_TIMING_DEFAULT, reviewCustomAt: '', adjusted: '', nextVisitNote: '', spotFlag: null };

function restoredSpotFlagFrom(draft) {
  const raw = draft?.fieldSpotFlag;
  if (!raw || typeof raw !== 'object' || typeof raw.serviceKey !== 'string' || !raw.serviceKey.trim()) return null;
  return {
    serviceKey: raw.serviceKey.trim(),
    observationKey: typeof raw.observationKey === 'string' ? raw.observationKey : '',
    grassType: typeof raw.grassType === 'string' ? raw.grassType : '',
    photoId: typeof raw.photoId === 'string' ? raw.photoId : '',
    photoUrl: '',
    note: typeof raw.note === 'string' ? raw.note : '',
  };
}

function initialSpotFlagFrom(service) {
  const fromUndo = restoredSpotFlagFrom(service?.restoredFromUndo);
  if (fromUndo) return fromUndo;
  const raw = service?.initialSpotFlag;
  if (!raw || typeof raw !== 'object' || typeof raw.serviceKey !== 'string' || !raw.serviceKey.trim()) return null;
  return {
    serviceKey: raw.serviceKey.trim(),
    observationKey: typeof raw.observationKey === 'string' ? raw.observationKey : '',
    grassType: typeof raw.grassType === 'string' ? raw.grassType : '',
    photoId: '',
    photoUrl: '',
    note: typeof raw.note === 'string' ? raw.note : '',
  };
}

function initialWrapUpChoice(service) {
  const draft = service?.restoredFromUndo;
  const base = { ...INITIAL_CHOICE, adjusted: onSiteMinutesOf(service), spotFlag: initialSpotFlagFrom(service) };
  if (!draft || typeof draft !== 'object' || draft.autoGenerateReport !== true) return base;
  const note = typeof draft.nextVisitAdjustmentNote === 'string'
    ? draft.nextVisitAdjustmentNote
    : (typeof draft.nextVisitNote === 'string' ? draft.nextVisitNote : null);
  return {
    ...base,
    ...(typeof draft.sendCompletionSms === 'boolean' ? { sendSms: draft.sendCompletionSms } : {}),
    ...(typeof draft.includePayLink === 'boolean' ? { includePayLink: draft.includePayLink } : {}),
    ...(typeof draft.skipCardCharge === 'string' ? { skipCardCharge: draft.skipCardCharge } : {}),
    ...(typeof draft.requestReview === 'boolean' ? { requestReview: draft.requestReview } : {}),
    ...(draft.reviewOptOutReason ? { reviewOptOutReason: draft.reviewOptOutReason } : {}),
    ...(draft.reviewTiming ? { reviewTiming: draft.reviewTiming } : {}),
    ...(note !== null ? { nextVisitNote: note } : {}),
  };
}

// `gate` is the context's `wrapUp`. Without it, the section is not `enabled`: nothing is
// read, drawn or sent, and `fields(fallback)` is the fallback the sheet always posted. `applicationsRecorded`: the sheet
// records a product (the full form's spray evidence), which brings the re-entry steppers back on
// a no-spray visit. `customerConcern`: the full form's fourth customer choice, which suppresses
// the review ask (the sheets offer three choices, so they pass false). `omitAutoTiming`: the sheet
// posted no `reviewTiming` before (the pest report flow), so the key stays absent while the timing is
// Automatic. `visitOutcome`: how the visit ended (a declined visit asks for no review). `noPayLink`: the sheet's text carries no pay link (a pest re-service), so the row is not
// shown and `includePayLink` posts false. `reviewMarker`: a re-service sheet, whose review ask rides the body with
// `wrapUpReviewAsk: true` (the server refuses it when the fixed text was asked for and not honored). `onChecking(busy)`: the sheet that owns Close and the lock
// hears when the submit-time check starts and ends.
// A lawn sheet names its products (`reentryProductIds`): their labels set the time, so no earlier hand-set one returns.
function initialReentryOverrides(service, productIds) {
  const draft = productIds === undefined ? service?.restoredFromUndo : null;
  if (!draft || draft.autoGenerateReport !== true) return { initialExt: null, initialInt: null };
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return { initialExt: num(draft.reentryExteriorMinutes), initialInt: num(draft.reentryInteriorMinutes) };
}

function useRestoreComposerDraft(composer, service) {
  const restoredRef = useRef(false);
  useEffect(() => {
    const draft = service?.restoredFromUndo;
    if (restoredRef.current || !draft || draft.autoGenerateReport !== true) return;
    restoredRef.current = true;
    composer.restore(draft);
  }, [composer, service?.restoredFromUndo]);
}

function makeFieldFindingPhotoUploader(serviceId, requestRef) {
  return async (file) => {
    if (!serviceId || !requestRef.current) return null;
    const fd = new FormData();
    fd.append('photo', file, file.name || 'yard-finding.jpg');
    return requestRef.current(`/admin/dispatch/${encodeURIComponent(serviceId)}/field-finding-photo`, { method: 'POST', body: fd });
  };
}

function useClearOwnedSpotFlag(choice, fieldFindingContext, setChoice) {
  const spotFlagKey = choice?.spotFlag?.serviceKey;
  const ownedKeyList = fieldFindingContext?.ownedServiceKeys;
  useEffect(() => {
    if (!spotFlagKey || spotFlagKey === 'other' || !Array.isArray(ownedKeyList) || !ownedKeyList.includes(spotFlagKey)) return;
    setChoice((prev) => (prev.spotFlag?.serviceKey === spotFlagKey ? { ...prev, spotFlag: null } : prev));
  }, [spotFlagKey, ownedKeyList, setChoice]);
}

function spotFlagConfig({ spotFlagEnabled, reviewMarker, fieldFindingContext, service, requestRef, isAdmin }) {
  const roleAllowed = typeof fieldFindingContext?.barEnabled === 'boolean' ? fieldFindingContext.barEnabled : isAdmin;
  const spotFlagOn = spotFlagEnabled === true && reviewMarker !== true && roleAllowed;
  const serviceId = service?.id || null;
  return {
    spotFlagOn,
    viewFields: {
      spotFlagEnabled: spotFlagOn,
      fieldFindingContext: fieldFindingContext || null,
      serviceId,
      uploadFieldFindingPhoto: makeFieldFindingPhotoUploader(serviceId, requestRef),
    },
  };
}

export function useWrapUp({ gate, submission, service, request, base, applicationsRecorded, reentryProductIds, customerConcern, omitAutoTiming, noPayLink, notBilled, visitOutcome, reviewMarker, spotFlagEnabled, fieldFindingContext, onChecking }) {
  const enabled = gate === true;
  const requestRef = useRef(request);
  requestRef.current = request;
  const isAdmin = enabled && getAdminUser()?.role === 'admin';
  const { spotFlagOn, viewFields: spotFlagView } = spotFlagConfig({ spotFlagEnabled, reviewMarker, fieldFindingContext, service, requestRef, isAdmin });
  const [choice, setChoice] = useState(() => initialWrapUpChoice(service)); useClearOwnedSpotFlag(choice, fieldFindingContext, setChoice);
  const composer = useVisitFollowUpComposerState(); useRestoreComposerDraft(composer, service);
  const [notice, setNotice] = useState('');
  const [checking, setChecking] = useState(false);
  const aliveRef = useRef(true); const checkingRef = useRef(false);
  const [, confirmDialog, confirm, runLocked] = useLockedConfirm();
  const onCheckingRef = useRef(onChecking); onCheckingRef.current = onChecking;
  useEffect(() => { aliveRef.current = true; return () => { aliveRef.current = false; onCheckingRef.current?.(false); }; }, []);

  const billing = wrapUpBilling(service, notBilled, visitOutcome);
  const concern = completionReviewSuppressionReason({ visitOutcome, customerConcernInteraction: customerConcern });
  const stepper = useReentrySteppers({ enabled, serviceId: service?.id, base, requestRef, applicationsRecorded, productIds: reentryProductIds, ...initialReentryOverrides(service, reentryProductIds) });
  const nextVisit = useNextVisit({ enabled, customerId: service?.customerId || service?.routedCustomerId, requestRef });
  // The preview follows the tech's choice; once it says the customer is marked as already reviewed
  // (GATE_REVIEW_ALREADY_REVIEWED), the box shows that mark and no review goes out.
  const askable = completionWillReview({ requestReview: choice.requestReview, reviewSuppressionReason: concern });
  const review = useReviewPreview({ enabled, isAdmin, willReview: askable, firstAskOpen: !concern, serviceId: service?.id, serviceType: service?.serviceType, requestRef });
  const suppression = completionReviewSuppressionReason({ visitOutcome, customerConcernInteraction: customerConcern, alreadyReviewed: !!review.alreadyReviewed });
  const willReview = completionWillReview({ requestReview: choice.requestReview, reviewSuppressionReason: suppression });
  // A first ask stays on: a late verdict turns the box back on unless the one reason was confirmed.
  const firstAsk = review.firstAsk;
  useEffect(() => {
    if (firstAsk && !choice.requestReview && !choice.reviewOptOutReason) setChoice((prev) => ({ ...prev, requestReview: true }));
  }, [firstAsk, choice.requestReview, choice.reviewOptOutReason]);
  const setReview = (checked) => (checked || !firstAsk
    ? setChoice((prev) => ({ ...prev, requestReview: checked, reviewOptOutReason: null }))
    : void runLocked(async () => {
      const reason = await pickFirstAskOptOutReasonAsync(review.optOutReasons, (text) => confirm(text, { title: 'Turn off first review ask?', confirmLabel: 'OK', cancelLabel: 'Cancel' }));
      if (aliveRef.current) setChoice((prev) => ({ ...prev, requestReview: !reason, reviewOptOutReason: reason || null }));
    }));
  const hint = completionReviewHint({ willReview, effectiveSendSms: choice.sendSms, reviewTiming: choice.reviewTiming, reviewCustomAt: choice.reviewCustomAt, preview: review.preview, previewStatus: review.previewStatus, reviewAwaitsPayment: billing.reviewAwaitsPayment, customerPhone: service?.customerPhone }).text;

  const state = { ...choice, spotFlag: spotFlagOn ? choice.spotFlag : null, firstAsk, omitAutoTiming, noPayLink, reviewMarker, adjusted: isAdmin ? choice.adjusted : '', nextVisitNote: choice.nextVisitNote, nextVisit, isAdmin, willReview, willInvoice: billing.willInvoice, canSkipCardCharge: billing.canSkipCardCharge, ext: stepper.ext, int: stepper.int, seeds: stepper.seeds, composerMeta: review.composerMeta, reviewCustomNote: composer.reviewCustomNote, reviewDelayDays: composer.reviewDelayDays, reviewFollowupCount: composer.reviewFollowupCount, aiSkipReason: composer.aiSkipReason, aiBusy: composer.aiBusy, followups: composer.followups };
  const latest = useRef(state);
  latest.current = state;
  useEffect(() => { setNotice(''); }, [choice.reviewTiming, choice.reviewCustomAt, choice.adjusted, choice.requestReview, composer.reviewCustomNote, composer.reviewDelayDays, composer.aiSkipReason, composer.aiBusy, composer.followups]);

  const runCheck = async () => {
    const early = wrapUpEarlyProblem(latest.current);
    if (early) return early;
    const schedulerStateKnown = typeof review.previewRef.current?.schedulerEnabled === 'boolean';
    if (previewRecheckWanted({ ...latest.current, schedulerStateKnown })) {
      const verdict = await review.recheck(latest.current.reviewTiming, { reportTextExpected: completionReportTextExpected({ effectiveSendSms: latest.current.sendSms, customerPhone: service?.customerPhone }) });
      if (verdict) return verdict.message;
    }
    return customTimeProblem(latest.current);
  };
  // Resolves true to go on; false after saying why in `notice`, or when the sheet is gone by the
  // time the answer lands. While it runs the sheet is locked like a submit (`checking`).
  const check = async () => {
    if (checkingRef.current) return false;
    checkingRef.current = true;
    setNotice('');
    setChecking(true);
    onCheckingRef.current?.(true);
    try {
      const problem = await runCheck();
      if (!aliveRef.current) return false;
      setNotice(problem || '');
      return !problem;
    } finally {
      checkingRef.current = false;
      if (aliveRef.current) setChecking(false);
      onCheckingRef.current?.(false);
    }
  };

  return {
    enabled,
    isAdmin,
    checking,
    // The body's customer-text part: the section's choices, or `fallback` while it is off.
    fields: (fallback) => (enabled ? wrapUpFields(latest.current) : fallback),
    // A stored attempt replays its body unchanged, so only a fresh submit is checked.
    needsCheck: () => enabled && !submission?.hasPendingBody(),
    // While the check reads, the footer shows the submit's busy state and cannot be tapped twice.
    lock: (current) => (checking ? { ...current, submitting: true } : current),
    check,
    // What the section draws.
    view: {
      choice,
      set: (key) => (value) => setChoice((prev) => ({ ...prev, [key]: value })),
      setReview,
      reviewLabel: reviewBoxLabel({ reviewSuppressionReason: suppression, firstAsk, reviewedOn: review.alreadyReviewed?.reviewedOn }),
      stepper,
      nextVisit,
      willReview,
      suppression,
      hint,
      notice,
      // No pay-link row where the text carries no pay link.
      willInvoice: billing.willInvoice && !noPayLink, canSkipCardCharge: billing.canSkipCardCharge, activeCardHold: billing.activeCardHold, showPayLink: wrapUpShowPayLink({ billing, noPayLink, choice, isAdmin }),
      ...spotFlagView,
      composerMeta: review.composerMeta, composer, previewStatus: review.previewStatus, onRetryPreview: review.retryPreview, request: (...a) => requestRef.current(...a),
      payerBanner: billing.payerBanner, confirmDialog,
      visit1TrappingPrompt: sameDayExclusionPromptCopy(service) ? { href: exclusionQuoteHref(service), isAdmin, copy: sameDayExclusionPromptCopy(service) } : null,
    },
  };
}

// Switch-only hit target: tapping the text label while scrolling never flips a toggle off
// (owner 2026-12-19). Checkbox's u-touch-hit gives a 44px touch target on the switch itself.
function Toggle({ checked, disabled, onChange, children, indent = false }) {
  const labelId = useId();
  return (
    <div className={indent ? 'ui-choice-label tech-visit-choice tech-wrapup-toggle-row tech-wrapup-indent' : 'ui-choice-label tech-visit-choice tech-wrapup-toggle-row'}>
      <Checkbox
        className="tech-visit-checkbox"
        checked={checked}
        disabled={disabled}
        aria-labelledby={labelId}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span id={labelId} className="tech-wrapup-toggle-label">{children}</span>
    </div>
  );
}

function ReentryRow({ label, step, value, onStep }) {
  return (
    <div className="tech-wrapup-stepper">
      <div className="tech-wrapup-stepper-text">
        <span>{label}</span>
        <span className="tech-wrapup-stepper-value">{formatReentryStepperMinutes(value)}</span>
      </div>
      <Button type="button" variant="secondary" className="tech-visit-action" aria-label={`Decrease ${label} by ${step} minutes`} disabled={value <= 0} onClick={() => onStep(-step)}>{`−${step}`}</Button>
      <Button type="button" variant="secondary" className="tech-visit-action" aria-label={`Increase ${label} by ${step} minutes`} disabled={value >= REENTRY_MAX} onClick={() => onStep(step)}>{`+${step}`}</Button>
    </div>
  );
}

function AdjustTimeRow({ value, onChange }) {
  const id = useId();
  return (
    <div className="tech-wrapup-block">
      <label htmlFor={id} className="tech-product-editor-label">Adjust time on site (minutes)</label>
      <Input id={id} className="tech-visit-control" type="number" inputMode="numeric" min="1" max="720" step="1" value={value} placeholder="Use timer" onChange={(e) => onChange(e.target.value)} />
      <p className="tech-visit-muted">Overrides the running timer in the recorded duration. Leave blank to record the timer.</p>
    </div>
  );
}

// Lawn: the time comes from the labels of the picked products, with nothing to set.
function LabelReentry({ time }) {
  return (
    <div className="tech-wrapup-block">
      <div className="tech-wrapup-stepper"><span className="tech-wrapup-stepper-text">Re-entry</span><span className="tech-wrapup-stepper-value">{time}</span></div>
    </div>
  );
}

function ReentryBlock({ stepper }) {
  const { seeds } = stepper;
  if (stepper.byLabel) return seeds?.labelTime ? <LabelReentry time={seeds.labelTime} /> : null;
  if (!seeds || (seeds.exteriorMinutes <= 0 && seeds.interiorMinutes <= 0)) return null;
  return (
    <div className="tech-wrapup-block">
      <span className="tech-product-editor-label">Re-entry countdown</span>
      <p className="tech-visit-muted">What the customer&apos;s report counts down before treated areas are ready.</p>
      {seeds.exteriorMinutes > 0 && (
        <ReentryRow label="Exterior (dry-down)" step={REENTRY_STEPS.exterior} value={stepper.ext ?? seeds.exteriorMinutes} onStep={stepper.stepExt} />
      )}
      {seeds.interiorMinutes > 0 && (
        <ReentryRow label="Interior re-entry" step={REENTRY_STEPS.interior} value={stepper.int ?? seeds.interiorMinutes} onStep={stepper.stepInt} />
      )}
    </div>
  );
}

function PayLinkRow({ checked, onChange }) {
  return (
    <Toggle indent checked={checked} onChange={onChange}>
      Include payment link in the text
      <span className="tech-visit-muted tech-wrapup-hint">
        {checked ? 'Texts the service report and the pay link.' : 'Report only — no pay link. Card: tap Take payment now after you complete. Cash or check: the office records it.'}
      </span>
    </Toggle>
  );
}

export function SkipCardChargeBlock({ value, isAdmin, onChange }) {
  const activeReason = normalizeSkipCardCharge(value, { isAdmin });
  const checked = Boolean(activeReason);
  const choices = skipCardChargeChoicesForRole(isAdmin);
  return (
    <div className="tech-wrapup-block" role="region" aria-label="Skip saved card charge">
      <Toggle
        checked={checked}
        onChange={(nextChecked) => onChange(nextChecked ? (activeReason || 'check') : null)}
      >
        Don&apos;t charge saved card
        <span className="tech-visit-muted tech-wrapup-hint">
          {checked
            ? skipCardChargeHelperText(activeReason)
            : (isAdmin
              ? 'Use if the customer is paying by check, cash, or Zelle instead.'
              : 'Use if the customer is paying by check or Zelle instead.')}
        </span>
      </Toggle>
      {checked && (
        <div className="tech-wrapup-indent tech-followup-chips" style={{ marginTop: 8 }}>
          {choices.map((option) => (
            <button
              key={option.key}
              type="button"
              className="tech-followup-chip"
              aria-pressed={activeReason === option.key}
              onClick={() => onChange(option.key)}
            >
              {option.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function ReviewTiming({ choice, set, hint }) {
  return (
    <div className="tech-wrapup-timing tech-wrapup-indent">
      <Select className="tech-visit-control" aria-label="Review request timing" value={choice.reviewTiming} onChange={(e) => set('reviewTiming')(e.target.value)}>
        {REVIEW_TIMING_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
      </Select>
      {choice.reviewTiming === 'custom' && (
        <Input
          className="tech-visit-control"
          type="datetime-local"
          aria-label="Custom review time"
          value={choice.reviewCustomAt}
          max={`${etDateString(new Date(Date.now() + MAX_REVIEW_DELAY_MS))}T23:59`}
          onChange={(e) => set('reviewCustomAt')(e.target.value)}
        />
      )}
      <p className="tech-visit-muted">{hint}</p>
    </div>
  );
}

function NextVisitBlock({ nextVisit, note, onNote }) {
  // A note already typed keeps its box open when the section is drawn again (the pest sheet's two steps).
  const [open, setOpen] = useState(!!note);
  return (
    <div className="tech-wrapup-block">
      <span className="tech-product-editor-label">Next scheduled visit</span>
      <p className="tech-wrapup-next">{formatETDateOnly(nextVisit.date, NEXT_VISIT_DATE) || 'N/A'}</p>
      <p className="tech-visit-muted">{nextVisit.serviceType || 'Standard service'}</p>
      {!open && <Button aria-label="Needs adjustment?" type="button" variant="secondary" className="tech-visit-action" onClick={() => setOpen(true)}>Adjust</Button>}
      {open && (
        <Input className="tech-visit-control" type="text" aria-label="Next visit adjustment note" maxLength={NEXT_VISIT_NOTE_MAX} value={note} placeholder="Note about next visit adjustment…" onChange={(e) => onNote(e.target.value)} />
      )}
    </div>
  );
}

function Visit1TrappingPrompt({ prompt }) {
  if (!prompt) return null;
  return (
    <div className="tech-wrapup-block" role="region" aria-label="Same-day exclusion prompt">
      <span className="tech-product-editor-label">Same-day exclusion follow-up</span>
      <p className="tech-visit-muted">
        {prompt.copy || 'Visit-1 trapping complete — quote or flag same-day rodent exclusion while on site so traps are not reset next month.'}
      </p>
      {prompt.isAdmin && (
        <a
          className="ui-btn ui-btn-secondary tech-visit-action"
          href={prompt.href}
          target="_blank"
          rel="noopener noreferrer"
        >
          Quote
        </a>
      )}
    </div>
  );
}

export function Visit1TrappingExclusionPrompt({ service }) {
  const copy = sameDayExclusionPromptCopy(service);
  if (!copy) return null;
  const isAdmin = getAdminUser()?.role === 'admin';
  return (
    <Visit1TrappingPrompt
      prompt={{ href: exclusionQuoteHref(service), isAdmin, copy }}
    />
  );
}

export function SkipCardChargeSlot({
  activeCardHold, canSkipCardCharge, payerBanner, value, isAdmin, onChange, showHoldNotice = true, noticeClassName = 'tech-visit-muted', noticeStyle, blockStyle,
}) {
  if (payerBanner) return null;
  return (
    <>
      {activeCardHold && showHoldNotice && (
        <p className={noticeClassName} style={noticeStyle} role="status">{ACTIVE_CARD_HOLD_NOTICE}</p>
      )}
      {canSkipCardCharge && (
        <div style={blockStyle}>
          <SkipCardChargeBlock value={value} isAdmin={isAdmin} onChange={onChange} />
        </div>
      )}
    </>
  );
}

export default function FastCompleteWrapUp({ wrapUp, hideComposer = false }) {
  if (!wrapUp?.enabled) return null;
  const { choice, set, setReview, reviewLabel, stepper, nextVisit, willReview, suppression, hint, notice, showPayLink, canSkipCardCharge, activeCardHold, payerBanner, visit1TrappingPrompt, composerMeta, composer, previewStatus, onRetryPreview, request, confirmDialog } = wrapUp.view;
  return (
    <section className="tech-visit-choice-section tech-wrapup" aria-label="Wrap-up">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Wrap-up</h3>
      </div>
      {payerBanner && <p className="tech-visit-status--warn" role="status">{payerBanner}</p>}
      <Visit1TrappingPrompt prompt={visit1TrappingPrompt} />
      {wrapUp.isAdmin && <AdjustTimeRow value={choice.adjusted} onChange={set('adjusted')} />}
      <ReentryBlock stepper={stepper} />
      <SkipCardChargeSlot
        activeCardHold={activeCardHold}
        canSkipCardCharge={canSkipCardCharge}
        payerBanner={payerBanner}
        value={choice.skipCardCharge}
        isAdmin={wrapUp.isAdmin}
        onChange={set('skipCardCharge')}
      />
      <Toggle checked={choice.sendSms} onChange={set('sendSms')}>Send completion text</Toggle>
      {showPayLink && <PayLinkRow checked={choice.includePayLink} onChange={set('includePayLink')} />}
      <Toggle checked={willReview} disabled={!!suppression} onChange={setReview}>
        {reviewLabel}
      </Toggle>
      {willReview && !composerReplacesReviewTiming(composerMeta) && <ReviewTiming choice={choice} set={set} hint={hint} />}
      {!hideComposer && (
        <VisitFollowUpComposer
          meta={composerMeta}
          state={composer}
          willReview={willReview}
          reviewHint={hint}
          isAdmin={wrapUp.isAdmin}
          previewStatus={previewStatus}
          onRetryPreview={onRetryPreview}
          request={request}
          compactReview
        />
      )}
      {nextVisit && <NextVisitBlock nextVisit={nextVisit} note={choice.nextVisitNote} onNote={set('nextVisitNote')} />}
      {notice && <p className="tech-visit-feedback" role="alert">{notice}</p>}
      {confirmDialog}
    </section>
  );
}

// Compact status strip right above the send button: highlights accidental OFF toggles
// in warning color and surfaces any selected estimate or queued follow-up text.
// `undoSend` (the context's): it also says the send is held a minute, unless the button is still `waiting` on something.
export function WrapUpFooterStrip({ wrapUp, undoSend = null, waiting = false }) {
  const { warnings, notes } = wrapUpFooterStatus(wrapUp);
  const held = !waiting && undoSend?.enabled === true && undoSend.acceptNew !== false;
  if (!warnings.length && !notes.length) return held ? <SendHeldNote wrapUp={wrapUp} /> : null;
  return (
    <>
    <div className="tech-wrapup-footer-strip" role="status" aria-label="Wrap-up status">
      {warnings.map((text) => <span key={text} className="tech-wrapup-footer-pill tech-wrapup-footer-pill--warn">{text}</span>)}
      {notes.map((text) => <span key={text} className="tech-wrapup-footer-pill">{text}</span>)}
    </div>
    {held && <SendHeldNote wrapUp={wrapUp} />}
    </>
  );
}

function SendHeldNote({ wrapUp }) {
  const sends = !wrapUp?.enabled || wrapUp.view?.choice?.sendSms !== false;
  return <p className="tech-visit-muted">{sends ? 'Sends the report. You have 60 seconds to undo.' : 'You have 60 seconds to undo.'}</p>;
}

// The Time on-site clock, shown with the Wrap-up (the lawn sheet's own, shared) and nothing while it is off.
export function WrapUpClock({ wrapUp, since }) {
  return wrapUp.enabled ? <TimeOnSite since={since} /> : null;
}
