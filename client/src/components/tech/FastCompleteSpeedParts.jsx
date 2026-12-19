// client/src/components/tech/FastCompleteSpeedParts.jsx
//
// Shared Phase 1A speed primitives for tech closeout sheets:
// - StopClockBadge: live elapsed minutes vs. service standard (25m / 20m)
// - CollapsibleWrapUp: fold wrap-up options to 1 tidy line
// - UndoSendCountdownBar & StagedSheetBody: 60s server-held Undo Send + Tech #2 preview guard
import React, { useEffect, useRef, useState } from 'react';
import { formatETDateOnly } from '../../lib/timezone';
import { getAdminUser } from '../../lib/adminAuth';
import { wrapUpComposerSummary, wrapUpExpandLabel } from '../../lib/visit-followup-composer';
import { computeSecondsLeft } from '../../hooks/useUndoSendStage';
import FastCompleteWrapUp from './FastCompleteWrapUp';
import SendEstimateBar from './SendEstimateBar';
import { ActionFeedback, Button, cn } from '../ui';
import { Chip } from './FastCompleteParts';
import '../../styles/tech-workflow.css';

function elapsedMinutesSince(since) {
  if (!since) return null;
  const startedAt = Date.parse(since);
  if (Number.isNaN(startedAt)) return null;
  return Math.max(0, Math.floor((Date.now() - startedAt) / 60000));
}

export function StopClockBadge({ since, service, standardMinutes, enabled = true }) {
  const startedSource = enabled ? (since ?? service?.onSiteAt) : null;
  const [minutes, setMinutes] = useState(() => elapsedMinutesSince(startedSource));
  useEffect(() => {
    setMinutes(elapsedMinutesSince(startedSource));
    if (!startedSource) return undefined;
    const iv = setInterval(() => setMinutes(elapsedMinutesSince(startedSource)), 30000);
    return () => clearInterval(iv);
  }, [startedSource]);
  if (!enabled || minutes == null || !standardMinutes) return null;
  const over = minutes > standardMinutes;
  return (
    <span
      className={cn('tech-clock-badge', over && 'tech-clock-badge--over')}
      aria-label={`Stop clock ${minutes} of ${standardMinutes} minute standard`}
    >
      {`${minutes}m / ${standardMinutes}m`}
    </span>
  );
}

export const OVERNIGHT_TIMER_THRESHOLD_MINUTES = 120;
export const OVERNIGHT_DURATION_CHOICES = [25, 35, 45, 60];

export function canAdjustTimeOnSite() {
  return getAdminUser()?.role === 'admin';
}

export function onSiteSinceOf(since, service, fallback = null) {
  return [
    since,
    fallback,
    service?.onSiteAt,
    service?.arrivedAt,
    service?.arrived_at,
    service?.actualStartTime,
    service?.actual_start_time,
    service?.checkInTime,
    service?.check_in_time,
  ].find(Boolean) || null;
}

export function OvernightTimerChips({ since, service, value = null, locked = false, onChange }) {
  const allowed = canAdjustTimeOnSite();
  const startedSource = onSiteSinceOf(since, service);
  const [minutes, setMinutes] = useState(() => elapsedMinutesSince(startedSource));
  useEffect(() => {
    setMinutes(elapsedMinutesSince(startedSource));
    if (!startedSource || !allowed) return undefined;
    const iv = setInterval(() => setMinutes(elapsedMinutesSince(startedSource)), 30000);
    return () => clearInterval(iv);
  }, [startedSource, allowed]);
  if (!allowed || minutes == null || minutes <= OVERNIGHT_TIMER_THRESHOLD_MINUTES) return null;
  const spanLabel = `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return (
    <div className="tech-visit-card" role="group" aria-label="Adjust overnight timer">
      <p className="tech-visit-muted tech-visit-status--warn">
        {`Timer ran ${spanLabel} — tap actual time on site:`}
      </p>
      <div className="tech-speed-chips">
        {OVERNIGHT_DURATION_CHOICES.map((mins) => (
          <Chip
            key={mins}
            label={`${mins} min`}
            disabled={locked}
            pressed={value === mins}
            onClick={() => onChange?.(value === mins ? null : mins)}
          />
        ))}
      </div>
    </div>
  );
}

export function ClockHeader({ enabled = true, since, service, standardMinutes, children }) {
  if (!enabled) return children;
  return (
    <div className="tech-visit-section-head">
      {children}
      <StopClockBadge since={since} service={service} standardMinutes={standardMinutes} />
    </div>
  );
}

export function fastCompletePhase1FromContext(data) {
  return data?.fastCompletePhase1 === true;
}

export function handoffFromContext(data) {
  return data?.lastTechHandoff && typeof data.lastTechHandoff === 'object' ? data.lastTechHandoff : null;
}

export const hotspotMemoryFromContext = (data) => (Array.isArray(data?.hotspotMemory) ? data.hotspotMemory.filter((h) => h && typeof h.label === 'string' && h.count >= 2) : []);
export const recentCustomerCommsFromContext = (data) => (Array.isArray(data?.recentCustomerComms)
  ? data.recentCustomerComms.map((line) => String(line || '').trim()).filter(Boolean)
  : []);
export const fieldFindingContextFromContext = (data) => (data?.fieldFindingContext && typeof data.fieldFindingContext === 'object'
  ? {
    ownedServiceKeys: Array.isArray(data.fieldFindingContext.ownedServiceKeys) ? data.fieldFindingContext.ownedServiceKeys : [],
    hasGrassType: data.fieldFindingContext.hasGrassType === true,
    ...(typeof data.fieldFindingContext.barEnabled === 'boolean' ? { barEnabled: data.fieldFindingContext.barEnabled } : {}),
  }
  : null);
export function customerRequestFromContext(data) {
  const r = data?.customerRequest;
  if (!r || typeof r !== 'object') return null;
  const text = typeof r.text === 'string' ? r.text.trim() : '';
  const pests = Array.isArray(r.pests) ? r.pests.filter(Boolean) : [];
  return text || pests.length ? { text: text || null, pests, quoted: r.quoted !== false } : null;
}

export function undoSendFromContext(data) {
  return data?.undoSend && typeof data.undoSend === 'object' ? data.undoSend : null;
}

function undoBarState({ staged, secondsLeft, error }) {
  const committing = staged.status === 'committing' || (staged.status === 'pending' && secondsLeft === 0);
  const failed = staged.status === 'failed';
  if (failed) {
    return {
      committing: false,
      failed: true,
      heading: 'Could not send held closeout',
      detail: error || staged.lastError || 'Edit the closeout and try sending again.',
    };
  }
  return {
    committing,
    failed: false,
    heading: committing ? 'Sending report and finishing closeout…' : `Report and auto-billing held (${secondsLeft}s)`,
    detail: 'You can go back to edit before the customer gets a text or charge.',
  };
}

export function DrivewayProgressStrip({ driveway }) {
  if (!driveway || !(driveway.total > 1)) return null;
  const tail = driveway.nextLabel ? `Next: ${driveway.nextLabel}` : 'Last service at this home';
  return (
    <div className="tech-handoff-strip tech-driveway-strip" role="note" aria-label="Same-driveway progress">
      <span className="tech-handoff-strip-meta">{`Service ${driveway.position} of ${driveway.total}`}</span>
      {` · ${tail}`}
    </div>
  );
}

function UndoBarActions({ failed, locked, canOpenNext, driveway, staged, onCancel, onFlush }) {
  return (
    <div className="tech-undo-bar-actions">
      {canOpenNext && (
        <Button type="button" variant="primary" className="tech-visit-action" disabled={locked} onClick={() => driveway.onOpenNext(staged)}>
          {`Next: ${driveway.nextLabel} →`}
        </Button>
      )}
      <Button type="button" variant="secondary" className="tech-visit-action" disabled={locked} onClick={onCancel}>
        {failed ? 'Back to edit' : 'Undo / Edit'}
      </Button>
      {!failed && (
        <Button type="button" variant={canOpenNext ? 'secondary' : 'primary'} className="tech-visit-action" loading={locked} disabled={locked} onClick={onFlush}>
          Send now
        </Button>
      )}
    </div>
  );
}

export function UndoSendCountdownBar({ staged, onCancel, onFlush, driveway = null, busy = false, error = '' }) {
  const [secondsLeft, setSecondsLeft] = useState(() => computeSecondsLeft(staged?.sendAfter));
  useEffect(() => {
    setSecondsLeft(computeSecondsLeft(staged?.sendAfter));
    if (!staged?.sendAfter || staged.status !== 'pending') return undefined;
    const iv = setInterval(() => setSecondsLeft(computeSecondsLeft(staged.sendAfter)), 250);
    return () => clearInterval(iv);
  }, [staged?.sendAfter, staged?.status]);

  if (!staged) return null;
  const { committing, failed, heading, detail } = undoBarState({ staged, secondsLeft, error });
  const locked = busy || committing;
  const canOpenNext = !failed && !committing && Boolean(driveway?.nextLabel && driveway?.onOpenNext);
  const copy = canOpenNext ? `This report sends automatically in ${secondsLeft}s. You can start ${driveway.nextLabel} now.` : detail;

  return (
    <section className={cn('tech-undo-bar', failed && 'tech-undo-bar--failed')} role="status" aria-label="Undo send countdown">
      <div className="tech-undo-bar-head">
        <strong className="tech-undo-bar-title">{heading}</strong>
        {!failed && !committing && <span className="tech-undo-bar-timer" aria-live="polite">{`${secondsLeft}s`}</span>}
      </div>
      <p className="tech-visit-muted tech-undo-bar-detail">{copy}</p>
      {error && !failed && <ActionFeedback error className="tech-visit-feedback">{error}</ActionFeedback>}
      <UndoBarActions failed={failed} locked={locked} canOpenNext={canOpenNext} driveway={driveway} staged={staged} onCancel={onCancel} onFlush={onFlush} />
    </section>
  );
}

function shouldAutoCloseStage({ oneTapClose, stagedInSession, staged, closedId, driveway }) {
  return Boolean(
    oneTapClose
    && stagedInSession
    && staged
    && staged.status === 'pending'
    && staged.id
    && closedId !== staged.id
    && typeof driveway?.onOneTapStaged === 'function',
  );
}

const isAutoCloseEnabled = (ctx, oneTapClose) => Boolean(oneTapClose || (ctx && ctx.undoSend && ctx.undoSend.oneTapSend === true));

export function StagedSheetBody({ submission, driveway = null, oneTapClose = false, ctx = null, children }) {
  const staged = submission && submission.staged ? submission.staged : null;
  const stagedInSession = Boolean(submission && submission.stagedInSession);
  const autoCloseEnabled = isAutoCloseEnabled(ctx, oneTapClose);
  const hadStagedRef = useRef(false);
  const autoClosedIdRef = useRef(null);
  const drivewayRef = useRef(driveway);
  drivewayRef.current = driveway;
  useEffect(() => {
    if (staged) {
      hadStagedRef.current = true;
      const active = staged.id && (staged.status === 'pending' || staged.status === 'committing');
      if (active) drivewayRef.current?.onStaged?.(staged);
      if (shouldAutoCloseStage({ oneTapClose: autoCloseEnabled, stagedInSession, staged, closedId: autoClosedIdRef.current, driveway: drivewayRef.current })) {
        autoClosedIdRef.current = staged.id;
        drivewayRef.current.onOneTapStaged(staged);
      }
      return;
    }
    if (hadStagedRef.current) {
      hadStagedRef.current = false;
      autoClosedIdRef.current = null;
      drivewayRef.current?.onUndoCancelled?.();
    }
  }, [staged?.id, staged?.status, autoCloseEnabled, stagedInSession]);
  const handleCancel = async () => { if (await submission.cancelStaged()) drivewayRef.current?.onUndoCancelled?.(); };
  return (
    <>
      {staged ? (
        <div className="tech-visit-body">
          <UndoSendCountdownBar
            staged={staged}
            onCancel={handleCancel}
            onFlush={submission.flushStaged}
            driveway={driveway}
            busy={submission.submitting || submission.stageBusy}
            error={submission.stageError || submission.error}
          />
        </div>
      ) : null}
      <div className={staged ? 'tech-visit-staged-hidden' : 'tech-visit-staged-body'} aria-hidden={staged ? 'true' : undefined}>
        {children}
      </div>
    </>
  );
}

export function PreviewGuardNotice({ ctx }) {
  if (!(ctx?.undoSend?.enabled === true && ctx?.undoSend?.directAllowed === false)) return null;
  return (
    <div className="tech-preview-guard" role="note" aria-label="New technician preview guard">
      New technician preview guard (first 30 days): full report preview stays required before sending.
    </div>
  );
}

export function usePreviewGuardCheck(ctx, locked = false) {
  const required = ctx?.undoSend?.enabled === true && ctx?.undoSend?.directAllowed === false;
  const [checked, setChecked] = useState(false);
  const holdReason = required && !checked ? 'Confirm report details reviewed above before sending.' : '';
  const missingReason = (baseReason) => baseReason || holdReason;
  const control = required ? (
    <label className="tech-preview-guard tech-preview-guard--check">
      <input
        type="checkbox"
        checked={checked}
        disabled={locked}
        onChange={(e) => setChecked(e.target.checked)}
      />
      <span>First 30 days: I reviewed notes, products, and amounts for the customer report.</span>
    </label>
  ) : null;
  return { required, checked, holdReason, missingReason, control };
}

export function LastTechHandoffStrip({ handoff, enabled = true }) {
  if (!enabled || !handoff?.summary) return null;
  const meta = [handoff.date, handoff.techName].filter(Boolean).join(' · ');
  const label = meta ? `Last visit (${meta}): ` : 'Last visit: ';
  return (
    <div className="tech-handoff-strip" role="note" aria-label="Last technician note">
      <span className="tech-handoff-strip-meta">{label}</span>
      <span>{handoff.summary}</span>
    </div>
  );
}

export function HotspotMemoryStrip({ hotspots, enabled = true }) {
  if (!enabled || !hotspots?.length) return null;
  return <div className="tech-handoff-strip tech-hotspot-strip" role="note" aria-label="Repeat property hotspots"><span className="tech-handoff-strip-meta">Repeat hotspots: </span><span>{hotspots.map((h) => `${h.label} (${h.count}/${h.scannedVisits} visits)`).join(', ')}</span></div>;
}
export function CustomerRequestStrip({ request, enabled = true, suppressed = false }) {
  const text = enabled && !suppressed ? String(request?.text || '').trim() : '';
  const pests = enabled && !suppressed && Array.isArray(request?.pests) ? request.pests.filter(Boolean) : [];
  if (!text && !pests.length) return null;
  const body = text ? (request.quoted !== false ? `“${text}”` : text) : '';
  return <div className="tech-handoff-strip tech-customer-request-strip" role="note" aria-label="Customer request"><span className="tech-handoff-strip-meta">Customer asked: </span><span>{`${body}${pests.length ? `${body ? ' · ' : ''}${pests.join(', ')}` : ''}`}</span></div>;
}

export function RecentCustomerCommsStrip({ items, enabled = true }) {
  const list = enabled && Array.isArray(items) ? items.filter((line) => typeof line === 'string' && line.trim()) : [];
  if (!list.length) return null;
  return (
    <div className="tech-handoff-strip tech-customer-comms-strip" role="note" aria-label="Recent customer messages">
      <span className="tech-handoff-strip-meta">Recent texts, calls &amp; emails: </span>
      <span>{list.join(' · ')}</span>
    </div>
  );
}

export function VisitContextStrips({ enabled, ctx, suppressCustomerRequest = false }) {
  return (
    <>
      <LastTechHandoffStrip enabled={enabled} handoff={ctx?.lastTechHandoff} />
      <HotspotMemoryStrip enabled={enabled} hotspots={ctx?.hotspotMemory} />
      <CustomerRequestStrip enabled={enabled} suppressed={suppressCustomerRequest} request={ctx?.customerRequest} />
      <RecentCustomerCommsStrip enabled={enabled} items={ctx?.recentCustomerComms} />
    </>
  );
}

const wrapUpToggleText = (composerMeta, hideComposer) => (hideComposer ? 'Edit wrap-up' : wrapUpExpandLabel(composerMeta));

export function CollapsibleWrapUp({ wrapUp, enabled = true, hideComposer }) {
  const [open, setOpen] = useState(() => Boolean(wrapUp?.view?.payerBanner || wrapUp?.view?.notice));
  const alertOpen = Boolean(wrapUp?.view?.payerBanner || wrapUp?.view?.notice);
  useEffect(() => {
    if (alertOpen) setOpen(true);
  }, [alertOpen]);
  if (!wrapUp?.enabled) return null;
  if (!enabled) return <FastCompleteWrapUp wrapUp={wrapUp} hideComposer={hideComposer} />;
  const { choice, nextVisit, willReview, composerMeta } = wrapUp.view;
  const nextDate = nextVisit?.date ? formatETDateOnly(nextVisit.date, { month: 'short', day: 'numeric' }) : '';
  const summary = [
    choice.sendSms ? 'SMS ON' : 'SMS OFF',
    willReview ? 'Review ON' : 'Review OFF',
    ...wrapUpComposerSummary(wrapUp.view),
    nextDate ? `Next: ${nextDate}` : '',
  ].filter(Boolean).join(' · ');

  if (open) {
    return (
      <>
        <SendEstimateBar wrapUp={wrapUp} />
        <div className="tech-speed-wrapup-open">
          <div className="tech-visit-section-head">
            <span className="tech-visit-muted">Wrap-up options</span>
            <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded="true" onClick={() => setOpen(false)}>
              Hide wrap-up
            </Button>
          </div>
          <FastCompleteWrapUp wrapUp={wrapUp} hideComposer={hideComposer} />
        </div>
      </>
    );
  }
  return (
    <>
      <SendEstimateBar wrapUp={wrapUp} />
      <section className="tech-speed-bar" aria-label="Wrap-up summary">
        <div className="tech-speed-bar-text">
          <strong className="tech-speed-bar-title">Wrap-up</strong>
          <span className="tech-visit-muted">{summary}</span>
        </div>
        <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded="false" onClick={() => setOpen(true)}>
          {wrapUpToggleText(composerMeta, hideComposer)}
        </Button>
      </section>
    </>
  );
}

export function stageWaitingForContext(ctx, service) {
  return Boolean(ctx?.loading && !service?.recoveryOnly);
}
