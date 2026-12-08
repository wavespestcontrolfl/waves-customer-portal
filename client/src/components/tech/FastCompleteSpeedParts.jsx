// client/src/components/tech/FastCompleteSpeedParts.jsx
//
// Shared Phase 1A speed primitives for tech closeout sheets (Fast vs. Modified):
// - StopClockBadge: live elapsed minutes vs. service standard (25m / 20m)
// - NoteStarterChips: truthful 1-tap note starters above VisitNote
// - FastActivitySection: replaces the 1-5 pest rating with No / Yes + Pest/Zone chips
// - CollapsibleWrapUp & CollapsibleExtras: fold optional sections to 1 tidy line
// - quickAmountsForUnit: unit-appropriate 1-tap preset amounts (zero keypad typing)
import React, { useEffect, useRef, useState } from 'react';
import { formatETDateOnly } from '../../lib/timezone';
import { wrapUpComposerSummary } from '../../lib/visit-followup-composer';
import { computeSecondsLeft } from '../../hooks/useUndoSendStage';
import FastCompleteWrapUp from './FastCompleteWrapUp';
import { Chip } from './FastCompleteParts';
import { ActionFeedback, Button, cn } from '../ui';
import '../../styles/tech-workflow.css';

export const PEST_FINDING_CHIPS = ['Ants', 'Roaches', 'Wasps', 'Spiders', 'Silverfish', 'Fire ants'];
export const PEST_ZONE_CHIPS = ['Lanai / patio', 'Foundation', 'Front entry', 'Garage', 'Eaves / soffits', 'Kitchen'];

export const PEST_STARTER_NOTES = [
  'Perimeter barrier completed.',
  'Swept accessible eaves.',
  'Back gate checked and latched.',
];
export const STATION_STARTER_NOTES = [
  'All stations intact — no activity.',
  'Exterior stations inspected and secured.',
];
export const LAWN_STARTER_NOTES = [
  'Planned broadcast applied.',
  'Spot-treated weeds.',
  'Checked front and back turf.',
];

export function pestStarterNotes(service, ctx) {
  if (service?.stationsFlow) return STATION_STARTER_NOTES;
  return ctx?.houseMix ? PEST_STARTER_NOTES : null;
}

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

export function StagedSheetBody({ submission, driveway = null, children }) {
  const staged = submission?.staged || null;
  const hadStagedRef = useRef(false);
  const drivewayRef = useRef(driveway);
  drivewayRef.current = driveway;
  useEffect(() => {
    if (staged) {
      hadStagedRef.current = true;
      if (staged.id && (staged.status === 'pending' || staged.status === 'committing')) drivewayRef.current?.onStaged?.(staged);
    } else if (hadStagedRef.current) {
      hadStagedRef.current = false;
      drivewayRef.current?.onUndoCancelled?.();
    }
  }, [staged?.id, staged?.status]);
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

export function noteHasSentence(note, sentence) {
  const hay = String(note || '');
  const needle = String(sentence || '').trim();
  return Boolean(needle) && hay.includes(needle);
}

export function addNoteSentence(note, sentence) {
  const needle = String(sentence || '').trim();
  const current = String(note || '');
  if (!needle || current.includes(needle)) return current;
  return current.trim() ? `${current.trimEnd()} ${needle}` : needle;
}

export function removeNoteSentence(note, sentence) {
  const needle = String(sentence || '').trim();
  const current = String(note || '');
  if (!needle || !current.includes(needle)) return current;
  return current.split(needle).join('').replace(/\s{2,}/g, ' ').trim();
}

export function toggleNoteSentence(note, sentence) {
  const needle = String(sentence || '').trim();
  if (!needle) return String(note || '');
  const current = String(note || '');
  return current.includes(needle) ? removeNoteSentence(current, needle) : addNoteSentence(current, needle);
}

export function buildFindingSentence(pests, zones) {
  const pestPart = pests?.length ? pests.join(', ') : '';
  const zonePart = zones?.length ? zones.join(', ').toLowerCase() : '';
  if (!pestPart && !zonePart) return '';
  if (pestPart && zonePart) return `Activity noted: ${pestPart} at ${zonePart}.`;
  return pestPart ? `Activity noted: ${pestPart}.` : `Activity noted at ${zonePart}.`;
}

export function activityObservationText({ ratingAllowed, form }) {
  if (!ratingAllowed || !form?.activityFound) return '';
  if (form.activityFound === 'no') return 'No visible pest activity observed (all clear).';
  if (form.activityFound === 'yes') {
    return buildFindingSentence(form.foundPests, form.foundZones) || 'Pest activity observed.';
  }
  return '';
}

export function activityObservationFields({ ratingAllowed, form }) {
  const obs = activityObservationText({ ratingAllowed, form });
  return obs ? { observations: [obs] } : {};
}

export function activityCompletionFields({ ratingAllowed, form }) {
  if (!ratingAllowed || !form?.activityFound) return {};
  if (form.activityFound === 'no') return { clientPestRating: 0 };
  if (form.activityFound === 'yes') {
    return {
      clientPestRatingCleared: true,
      observations: [activityObservationText({ ratingAllowed, form })],
    };
  }
  return {};
}

export function NoteStarterChips({ chips, note, locked, onChange, enabled = true }) {
  if (!enabled || !chips?.length) return null;
  return (
    <div className="tech-speed-chips" role="group" aria-label="Quick visit notes">
      {chips.map((sentence) => (
        <Chip
          key={sentence}
          label={sentence}
          pressed={noteHasSentence(note, sentence)}
          disabled={locked}
          onClick={() => onChange(toggleNoteSentence(note, sentence))}
        />
      ))}
    </div>
  );
}

export function applyActivityChoice(prev, choice) {
  const clearLine = choice === 'no' ? buildFindingSentence(prev.foundPests, prev.foundZones) : '';
  return {
    ...prev,
    activityFound: choice,
    rating: null,
    ratingPrefilled: false,
    ...(choice === 'no' ? { foundPests: [], foundZones: [], note: removeNoteSentence(prev.note, clearLine) } : {}),
  };
}

export function applyFindingChip(prev, field, item) {
  const list = prev[field] || [];
  const nextList = list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
  const nextPests = field === 'foundPests' ? nextList : (prev.foundPests || []);
  const nextZones = field === 'foundZones' ? nextList : (prev.foundZones || []);
  const oldLine = buildFindingSentence(prev.foundPests, prev.foundZones);
  const nextLine = buildFindingSentence(nextPests, nextZones);
  let updated = removeNoteSentence(prev.note, oldLine);
  if (nextLine) updated = addNoteSentence(updated, nextLine);
  return { ...prev, [field]: nextList, note: updated };
}

export function FastActivitySection({ value, pests = [], zones = [], locked, onChange, onTogglePest, onToggleZone }) {
  const expanded = value === 'yes';
  return (
    <section className="tech-visit-choice-section" aria-label="Activity found">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Activity found?</h3>
        <span className="tech-visit-muted">{expanded ? 'Modified' : 'Fast'}</span>
      </div>
      <div className="tech-visit-tile-grid tech-visit-tile-grid--2" role="group" aria-label="Activity found">
        <Chip
          label="No (All clear)"
          pressed={value === 'no'}
          disabled={locked}
          onClick={() => onChange('no')}
        />
        <Chip
          label="Yes (Activity found)"
          pressed={expanded}
          disabled={locked}
          onClick={() => onChange('yes')}
        />
      </div>
      {expanded && (
        <div className="tech-speed-modified-panel">
          <p className="tech-visit-muted">What did you find?</p>
          <div className="tech-speed-chips" role="group" aria-label="Pests found">
            {PEST_FINDING_CHIPS.map((pest) => (
              <Chip
                key={pest}
                label={pest}
                pressed={pests.includes(pest)}
                disabled={locked}
                onClick={() => onTogglePest(pest)}
              />
            ))}
          </div>
          <p className="tech-visit-muted">Where?</p>
          <div className="tech-speed-chips" role="group" aria-label="Zones with activity">
            {PEST_ZONE_CHIPS.map((zone) => (
              <Chip
                key={zone}
                label={zone}
                pressed={zones.includes(zone)}
                disabled={locked}
                onClick={() => onToggleZone(zone)}
              />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

export function initialPestActivityState({ phase1, firstVisit, firstVisitRating }) {
  const prefill = !phase1 && Boolean(firstVisit);
  return {
    rating: prefill ? firstVisitRating : null,
    ratingPrefilled: prefill,
    activityFound: null,
    foundPests: [],
    foundZones: [],
  };
}

export function pestActivityMissingHold({ phase1, ratingAllowed, form }) {
  if (!ratingAllowed) return [false, ''];
  return phase1
    ? [!form?.activityFound, 'Pick whether pest activity was found.']
    : [!Number.isInteger(form?.rating), 'Pick the pest activity, 1 to 5.'];
}

export function pestActivityRated({ phase1, ratingAllowed, form }) {
  if (!ratingAllowed) return false;
  return phase1 ? Boolean(form?.activityFound) : !form?.ratingPrefilled && Number.isInteger(form?.rating);
}

export function pestWriterActivityFields({ phase1, ratingAllowed, form }) {
  if (phase1) {
    return {
      ...activityObservationFields({ ratingAllowed, form }),
      pestActivityRating: null,
    };
  }
  return {
    pestActivityRating: ratingAllowed && !form?.ratingPrefilled && Number.isInteger(form?.rating) ? form.rating : null,
  };
}

export function pestCompletionActivityFields({ phase1, ratingAllowed, form }) {
  if (phase1) return activityCompletionFields({ ratingAllowed, form });
  const ratingSent = ratingAllowed && Number.isInteger(form?.rating);
  return {
    ...(ratingSent ? { clientPestRating: form.rating } : {}),
    ...(ratingSent && form?.ratingPrefilled ? { clientPestRatingPrefilled: true } : {}),
  };
}

export function PestActivitySlot({
  phase1, allowed, form, scaleLabels, locked, onSelectRating, onSelectActivity, onTogglePest, onToggleZone, LegacyActivitySection,
}) {
  if (!allowed) return null;
  if (phase1) {
    return (
      <FastActivitySection
        value={form.activityFound}
        pests={form.foundPests}
        zones={form.foundZones}
        locked={locked}
        onChange={onSelectActivity}
        onTogglePest={onTogglePest}
        onToggleZone={onToggleZone}
      />
    );
  }
  return (
    <LegacyActivitySection
      value={form.rating}
      scaleLabels={scaleLabels}
      locked={locked}
      onChange={onSelectRating}
    />
  );
}

export function CollapsibleWrapUp({ wrapUp, enabled = true }) {
  const [open, setOpen] = useState(() => Boolean(wrapUp?.view?.payerBanner || wrapUp?.view?.notice));
  const alertOpen = Boolean(wrapUp?.view?.payerBanner || wrapUp?.view?.notice);
  useEffect(() => {
    if (alertOpen) setOpen(true);
  }, [alertOpen]);
  if (!wrapUp?.enabled) return null;
  if (!enabled) return <FastCompleteWrapUp wrapUp={wrapUp} />;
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
      <div className="tech-speed-wrapup-open">
        <div className="tech-visit-section-head">
          <span className="tech-visit-muted">Wrap-up options</span>
          <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded="true" onClick={() => setOpen(false)}>
            Hide wrap-up
          </Button>
        </div>
        <FastCompleteWrapUp wrapUp={wrapUp} />
      </div>
    );
  }
  return (
    <section className="tech-speed-bar" aria-label="Wrap-up summary">
      <div className="tech-speed-bar-text">
        <strong className="tech-speed-bar-title">Wrap-up</strong>
        <span className="tech-visit-muted">{summary}</span>
      </div>
      <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded="false" onClick={() => setOpen(true)}>
        {composerMeta?.enabled ? 'Follow-up & wrap-up' : 'Edit wrap-up'}
      </Button>
    </section>
  );
}

function hasActiveValue(activeValues) {
  return activeValues.some((v) => Boolean(typeof v === 'string' ? v.trim() : v));
}

export function CollapsibleExtras({ title, summary, hasActive = false, activeValues = [], locked = false, busy = false, enabled = true, children }) {
  const active = Boolean(hasActive) || hasActiveValue(activeValues);
  const [open, setOpen] = useState(active);
  useEffect(() => {
    if (active) setOpen(true);
  }, [active]);
  const items = React.Children.toArray(children).filter(Boolean);
  if (!items.length) return null;
  if (!enabled) return <>{children}</>;
  if (open) {
    return (
      <div className="tech-speed-extras-open">
        <div className="tech-visit-section-head">
          <span className="tech-visit-muted">{title}</span>
          <Button
            type="button"
            variant="ghost"
            className="tech-visit-action"
            aria-label={`Hide ${title}`}
            aria-expanded="true"
            disabled={locked || busy}
            onClick={() => {
              if (!locked && !busy) setOpen(false);
            }}
          >
            Hide
          </Button>
        </div>
        {children}
      </div>
    );
  }
  return (
    <section className="tech-speed-bar" aria-label={title}>
      <div className="tech-speed-bar-text">
        <strong className="tech-speed-bar-title">{title}</strong>
        {summary ? <span className="tech-visit-muted">{summary}</span> : null}
      </div>
      <Button
        type="button"
        variant="ghost"
        className="tech-visit-action"
        aria-label={`Edit ${title}`}
        aria-expanded="false"
        disabled={locked}
        onClick={() => setOpen(true)}
      >
        Add / Edit
      </Button>
    </section>
  );
}

export function stageWaitingForContext(ctx, service) {
  return Boolean(ctx?.loading && !service?.recoveryOnly);
}
