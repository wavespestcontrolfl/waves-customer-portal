import React, { useEffect, useId, useState } from 'react';
import {
  MAX_FOLLOWUP_DAYS,
  MAX_PENDING_FOLLOWUPS,
  checkComposerText,
  composerReplacesReviewTiming,
  normalizeRestoredFollowups,
  parseDelayDaysInput,
  previewSendDayET,
} from '../../lib/visit-followup-composer';
import { formatETDate } from '../../lib/timezone';
import { Button, Input } from '../ui';
import ReviewAiRewriteBar from './ReviewAiRewriteBar';
import { FollowUpVisitCard, VisitLineSwitch, useFollowUpVisit } from './FollowUpVisitCard';
import '../../styles/tech-workflow.css';

const REVIEW_DAY_CHIPS = [
  { label: 'Auto', value: '' },
  { label: 'Now', value: '0' },
  { label: '3d', value: '3' },
  { label: '7d', value: '7' },
];
const FOLLOWUP_DAY_CHIPS = [
  { label: 'Now', value: '0' },
  { label: '3d', value: '3' },
  { label: '7d', value: '7' },
  { label: '14d', value: '14' },
];

export function useVisitFollowUpComposerState() {
  const [reviewCustomNote, setReviewCustomNote] = useState('');
  const [reviewDelayDays, setReviewDelayDays] = useState('');
  const [reviewChannel, setReviewChannel] = useState('');
  const [reviewFollowupCount, setReviewFollowupCount] = useState('');
  const [aiSkipReason, setAiSkipReason] = useState('');
  const [aiBusy, setAiBusy] = useState(false);
  const [followups, setFollowups] = useState([]);
  const addFollowup = () => setFollowups((prev) => [...prev, { id: `fu-${Date.now()}-${prev.length}`, delayDays: '7', text: '' }]);
  const setFirstFollowup = (text, delayDays = '7') => setFollowups((prev) => {
    if (!prev.length) return text ? [{ id: 'fu-slot-0', delayDays: String(delayDays ?? '7'), text }] : [];
    return [{ ...prev[0], text }, ...prev.slice(1)];
  });
  const updateFollowup = (id, patch) => setFollowups((prev) => prev.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const removeFollowup = (id) => setFollowups((prev) => prev.filter((r) => r.id !== id));
  const reset = () => { setReviewCustomNote(''); setReviewDelayDays(''); setReviewChannel(''); setReviewFollowupCount(''); setAiSkipReason(''); setAiBusy(false); setFollowups([]); };
  const restore = (draft = {}) => {
    const d = draft || {};
    setReviewCustomNote(typeof d.reviewCustomNote === 'string' ? d.reviewCustomNote : '');
    setReviewDelayDays(d.reviewDelayDays != null ? String(d.reviewDelayDays) : '');
    setReviewChannel(['email', 'sms'].includes(d.reviewChannel) ? d.reviewChannel : '');
    setReviewFollowupCount(d.reviewFollowupCount != null ? String(d.reviewFollowupCount) : '');
    setAiSkipReason('');
    setAiBusy(false);
    setFollowups(normalizeRestoredFollowups(d.visitFollowups));
  };
  return { reviewCustomNote, setReviewCustomNote, reviewDelayDays, setReviewDelayDays, reviewChannel, setReviewChannel, reviewFollowupCount, setReviewFollowupCount, aiSkipReason, setAiSkipReason, aiBusy, setAiBusy, followups, addFollowup, setFirstFollowup, updateFollowup, removeFollowup, reset, restore };
}

function DayQuickChips({ options, value, onSelect, disabled, ariaLabel }) {
  return (
    <div className="tech-followup-chips" role="group" aria-label={ariaLabel}>
      {options.map((opt) => {
        const active = String(value) === opt.value;
        return (
          <button
            key={opt.label}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            onClick={() => onSelect(opt.value)}
            className={active ? 'ui-choice-chip ui-choice-chip-selected tech-followup-chip' : 'ui-choice-chip tech-followup-chip'}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}

function hasReviewComposerEdits(state) {
  return Boolean(
    String(state?.reviewCustomNote || '').trim()
    || String(state?.reviewDelayDays ?? '').trim() !== ''
    || state?.reviewChannel
    || String(state?.reviewFollowupCount ?? '').trim() !== ''
    || state?.aiSkipReason
    || state?.aiBusy,
  );
}

function PestMentionChips({ chips, customNote, disabled, onSelect }) {
  if (!Array.isArray(chips) || !chips.length) return null;
  return (
    <div className="tech-followup-chips" role="group" aria-label="Quick pest mentions">
      <span className="tech-visit-muted" style={{ alignSelf: 'center', marginRight: 4 }}>Quick mention:</span>
      {chips.map((chip) => {
        const active = customNote.trim() === chip.middle;
        return (
          <button
            key={chip.key || chip.label}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            onClick={() => onSelect(active ? '' : chip.middle)}
            className={active ? 'ui-choice-chip ui-choice-chip-selected tech-followup-chip' : 'ui-choice-chip tech-followup-chip'}
          >
            {chip.label}
          </button>
        );
      })}
    </div>
  );
}

function ReviewComposerCard({ meta, state, reviewHint, disabled, request, onHide = null }) {
  const daysId = useId();
  const noteId = useId();
  const parsedDays = parseDelayDaysInput(state.reviewDelayDays);
  const daysInvalid = Number.isNaN(parsedDays);
  const hasNote = Boolean(state.reviewCustomNote.trim());
  const check = hasNote
    ? checkComposerText(state.reviewCustomNote, {
      kind: 'review_ask', firstName: meta.firstName, techName: meta.techName, closing: meta.closing, delayDays: parsedDays || 0,
    })
    : null;
  const scheduleLine = Number.isInteger(parsedDays)
    ? `Sends: ${previewSendDayET({ serviceDate: meta.serviceDate, delayDays: parsedDays }).label}`
    : (reviewHint || 'Automatic review timing');

  return (
    <div className="tech-wrapup-block tech-followup-card" aria-label="Custom review text">
      <div className="tech-visit-section-head">
        <span className="tech-product-editor-label" style={{ marginBottom: 0 }}>Review text &amp; timing</span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {check && <span className="tech-visit-muted">{`${check.septets}/160 · ${check.segmentCount} part ($0 extra)`}</span>}
          {onHide && (
            <Button type="button" variant="ghost" className="tech-visit-action tech-followup-remove" aria-expanded="true" disabled={disabled} onClick={onHide}>
              Hide
            </Button>
          )}
        </div>
      </div>
      <div className="tech-followup-days-row">
        <DayQuickChips options={REVIEW_DAY_CHIPS} value={state.reviewDelayDays} onSelect={state.setReviewDelayDays} disabled={disabled} ariaLabel="Review wait days" />
        <label htmlFor={daysId} className="tech-followup-days-label">
          <span>Days</span>
          <Input id={daysId} className="tech-visit-control tech-followup-days-input" type="number" inputMode="numeric" min="0" max={MAX_FOLLOWUP_DAYS} step="1" placeholder="Auto" disabled={disabled} value={state.reviewDelayDays} onChange={(e) => state.setReviewDelayDays(e.target.value)} />
        </label>
      </div>
      <p className="tech-visit-muted">{scheduleLine}</p>
      {daysInvalid && <p className="tech-followup-err" role="alert">{`Wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`}</p>}
      <PestMentionChips chips={meta.pestChips} customNote={state.reviewCustomNote} disabled={disabled} onSelect={state.setReviewCustomNote} />
      <label htmlFor={noteId} className="tech-visit-muted">Personal middle line (optional — Waves adds greeting &amp; link)</label>
      <textarea id={noteId} rows={2} disabled={disabled} className="ui-control tech-visit-control tech-followup-textarea" placeholder="e.g. Swept the spider webs around your lanai" value={state.reviewCustomNote} onChange={(e) => state.setReviewCustomNote(e.target.value)} />
      {check && state.reviewChannel !== 'email' && (
        <div className="tech-followup-preview" aria-label="Review text preview">{check.rendered}</div>
      )}
      <ReviewAiRewriteBar meta={meta} state={state} parsedDays={parsedDays} disabled={disabled} request={request} />
      {check?.errors.map((err) => <p key={err} className="tech-followup-err" role="alert">{err}</p>)}
      {check?.warnings.map((w) => <p key={w} className="tech-followup-warn">{w}</p>)}
    </div>
  );
}

function ReviewComposerSlot({ compactReview, meta, state, reviewHint, disabled, request }) {
  const edited = hasReviewComposerEdits(state);
  const [open, setOpen] = useState(() => !compactReview || edited);
  useEffect(() => {
    if (edited) setOpen(true);
  }, [edited]);

  if (!compactReview || open) {
    return (
      <ReviewComposerCard
        meta={meta}
        state={state}
        reviewHint={reviewHint}
        disabled={disabled}
        request={request}
        onHide={compactReview && !edited ? () => setOpen(false) : null}
      />
    );
  }
  return (
    <div className="tech-wrapup-compact-row">
      <span className="tech-visit-muted">{reviewHint || 'Automatic review timing'}</span>
      <Button
        type="button"
        variant="secondary"
        className="tech-visit-action tech-wrapup-compact-btn"
        aria-expanded="false"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        Customize review text
      </Button>
    </div>
  );
}

function FollowUpDraftRow({ row, index, meta, visit, disabled, onChange, onRemove }) {
  const daysId = useId();
  const textId = useId();
  const parsedDays = parseDelayDaysInput(row.delayDays);
  const daysInvalid = !Number.isInteger(parsedDays);
  const hasText = Boolean(row.text.trim());
  const check = hasText
    ? checkComposerText(row.text, { kind: 'follow_up', firstName: meta.firstName, techName: meta.techName, delayDays: parsedDays || 0, visitLine: row.visit?.line })
    : null;
  const whenLabel = !daysInvalid ? previewSendDayET({ serviceDate: meta.serviceDate, delayDays: parsedDays }).label : '';

  return (
    <div className="tech-followup-row">
      <div className="tech-visit-section-head">
        <strong className="tech-followup-row-title">{`Follow-up #${index + 1}`}</strong>
        <Button type="button" variant="ghost" className="tech-visit-action tech-followup-remove" disabled={disabled} onClick={() => onRemove(row.id)}>
          Remove
        </Button>
      </div>
      <div className="tech-followup-days-row">
        <DayQuickChips options={FOLLOWUP_DAY_CHIPS} value={row.delayDays} onSelect={(v) => onChange(row.id, { delayDays: v })} disabled={disabled} ariaLabel={`Follow-up ${index + 1} wait days`} />
        <label htmlFor={daysId} className="tech-followup-days-label">
          <span>Days</span>
          <Input
            id={daysId}
            className="tech-visit-control tech-followup-days-input"
            type="number"
            inputMode="numeric"
            min="0"
            max={MAX_FOLLOWUP_DAYS}
            step="1"
            disabled={disabled}
            value={row.delayDays}
            onChange={(e) => onChange(row.id, { delayDays: e.target.value })}
          />
        </label>
      </div>
      {whenLabel && <p className="tech-visit-muted">{`Sends: ${whenLabel}`}</p>}
      {daysInvalid && <p className="tech-followup-err" role="alert">{`Wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`}</p>}
      <textarea
        id={textId}
        rows={2}
        disabled={disabled}
        aria-label={`Follow-up ${index + 1} message`}
        className="ui-control tech-visit-control tech-followup-textarea"
        placeholder="e.g. How are the mosquitoes around your patio looking?"
        value={row.text}
        onChange={(e) => onChange(row.id, { text: e.target.value })}
      />
      <VisitLineSwitch row={row} visit={visit} disabled={disabled} onChange={(next) => onChange(row.id, { visit: next })} />
      {check && (
        <>
          <div className="tech-followup-preview" aria-label={`Follow-up ${index + 1} preview`}>{check.rendered}{check.visitLine && <strong>{` ${check.visitLine}`}</strong>}</div>
          <p className="tech-visit-muted">{`${check.septets}/306 chars · ${check.segmentCount} text ${check.segmentCount === 1 ? 'part' : 'parts'}`}</p>
          {check.errors.map((err) => <p key={err} className="tech-followup-err" role="alert">{err}</p>)}
          {check.warnings.map((w) => <p key={w} className="tech-followup-warn">{w}</p>)}
        </>
      )}
    </div>
  );
}

function FollowUpCheckFeedback({ check }) {
  if (!check) return null;
  return (
    <>
      <div className="tech-followup-preview" aria-label="Follow-up 1 preview">{check.rendered}{check.visitLine && <strong>{` ${check.visitLine}`}</strong>}</div>
      <p className="tech-visit-muted">{`${check.septets}/306 chars · ${check.segmentCount} text ${check.segmentCount === 1 ? 'part' : 'parts'}`}</p>
      {check.errors.map((err) => <p key={err} className="tech-followup-err" role="alert">{err}</p>)}
      {check.warnings.map((w) => <p key={w} className="tech-followup-warn">{w}</p>)}
    </>
  );
}

function FollowUpPrimaryControls({ row, delayDays, text, meta, visit, disabled, onDays, onVisit, onRemove }) {
  const daysId = useId();
  const parsedDays = parseDelayDaysInput(delayDays);
  const daysInvalid = !Number.isInteger(parsedDays);
  const check = text.trim()
    ? checkComposerText(text, { kind: 'follow_up', firstName: meta.firstName, techName: meta.techName, delayDays: parsedDays || 0, visitLine: row?.visit?.line })
    : null;
  const whenLabel = !daysInvalid ? previewSendDayET({ serviceDate: meta.serviceDate, delayDays: parsedDays }).label : '';

  return (
    <div className="tech-followup-primary-controls">
      <div className="tech-followup-days-row">
        <DayQuickChips options={FOLLOWUP_DAY_CHIPS} value={delayDays} onSelect={onDays} disabled={disabled} ariaLabel="Follow-up 1 wait days" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          <label htmlFor={daysId} className="tech-followup-days-label">
            <span>Days</span>
            <Input id={daysId} className="tech-visit-control tech-followup-days-input" type="number" inputMode="numeric" min="0" max={MAX_FOLLOWUP_DAYS} step="1" disabled={disabled} value={delayDays} onChange={(e) => onDays(e.target.value)} />
          </label>
          {row && (
            <Button type="button" variant="ghost" className="tech-visit-action tech-followup-remove" disabled={disabled} onClick={onRemove}>
              Remove
            </Button>
          )}
        </div>
      </div>
      {whenLabel && <p className="tech-visit-muted">{`Sends: ${whenLabel} · auto-cancels if customer replies`}</p>}
      {daysInvalid && <p className="tech-followup-err" role="alert">{`Wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`}</p>}
      <VisitLineSwitch row={row} visit={visit} disabled={disabled} onChange={(next) => onVisit(row.id, next)} />
      <FollowUpCheckFeedback check={check} />
    </div>
  );
}

function FollowUpPrimaryBar({ row, extraCount = 0, meta, visit, disabled, onText, onDays, onVisit, onRemove }) {
  const textId = useId();
  const [active, setActive] = useState(false);
  const [draftDays, setDraftDays] = useState('7');
  const delayDays = row ? row.delayDays : draftDays;
  const text = row ? row.text : '';
  const expanded = Boolean(row || active);
  const handleDays = (val) => { setDraftDays(val); if (row) onDays(row.id, val); };
  const handleBlur = (e) => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    if (!row) { setActive(false); return; }
    if (!row.text.trim() && extraCount === 0) { onRemove(row.id); setActive(false); }
  };

  return (
    <div className="tech-followup-primary" onBlur={handleBlur}>
      <textarea
        id={textId}
        rows={expanded ? 2 : 1}
        disabled={disabled}
        aria-label="Follow-up 1 message"
        className={expanded ? 'ui-control tech-visit-control tech-followup-textarea' : 'ui-control tech-visit-control tech-followup-bar'}
        placeholder="Type a follow-up text (optional, no review link)…"
        value={text}
        onFocus={() => setActive(true)}
        onChange={(e) => onText(e.target.value, delayDays)}
      />
      {expanded && (
        <FollowUpPrimaryControls
          row={row}
          delayDays={delayDays}
          text={text}
          meta={meta}
          visit={visit}
          disabled={disabled}
          onDays={handleDays}
          onVisit={onVisit}
          onRemove={() => { onRemove(row.id); setActive(false); }}
        />
      )}
    </div>
  );
}

function ComposerStatusCard({ isAdmin, previewStatus, onRetryPreview, disabled }) {
  if (!isAdmin || previewStatus === 'idle' || previewStatus === 'ready') return null;
  const isLoading = previewStatus === 'loading';
  return (
    <div className="tech-wrapup tech-followup-composer" aria-label="Follow-up and review composer status">
      <div className="tech-wrapup-block tech-followup-card" role="status">
        <span className="tech-product-editor-label" style={{ marginBottom: 4 }}>Review &amp; follow-up options</span>
        {isLoading ? (
          <p className="tech-visit-muted">Loading custom review text and follow-up options...</p>
        ) : (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
            <p className="tech-visit-muted" style={{ margin: 0 }}>Could not load custom review and follow-up options.</p>
            {typeof onRetryPreview === 'function' && (
              <Button type="button" variant="secondary" className="tech-visit-action" disabled={disabled} onClick={onRetryPreview}>
                Retry
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function FollowUpSectionCard({ meta, state, visit, disabled }) {
  const pending = meta.pendingFollowups || [];
  const usedCount = pending.length + state.followups.length;
  const primaryRow = state.followups[0] || null;
  const extraRows = state.followups.slice(1);
  const showPrimaryBar = Boolean(primaryRow || pending.length < MAX_PENDING_FOLLOWUPS);
  const canAddSecond = Boolean(primaryRow?.text?.trim()) && usedCount < MAX_PENDING_FOLLOWUPS && !disabled;

  return (
    <div className="tech-wrapup-block tech-followup-card" aria-label="Follow-up texts without review link">
      <div className="tech-visit-section-head">
        <span className="tech-product-editor-label" style={{ marginBottom: 0 }}>Follow-up text</span>
        {usedCount > 0 && <span className="tech-visit-muted">{`${usedCount}/${MAX_PENDING_FOLLOWUPS} queued`}</span>}
      </div>
      {pending.map((p) => (
        <div key={p.id} className="tech-followup-queued">
          <span className="tech-followup-queued-date">
            {p.scheduledFor ? `Queued · ${formatETDate(p.scheduledFor, { weekday: 'short', month: 'short', day: 'numeric' })}` : 'Queued'}
          </span>
          <span className="tech-visit-muted">{p.body}</span>
        </div>
      ))}
      {showPrimaryBar ? (
        <FollowUpPrimaryBar
          row={primaryRow}
          extraCount={extraRows.length}
          meta={meta}
          disabled={disabled}
          onText={state.setFirstFollowup}
          visit={visit}
          onDays={(id, val) => state.updateFollowup(id, { delayDays: val })}
          onVisit={(id, next) => state.updateFollowup(id, { visit: next })}
          onRemove={state.removeFollowup}
        />
      ) : (
        <p className="tech-visit-muted">{`Maximum ${MAX_PENDING_FOLLOWUPS} follow-up texts already queued.`}</p>
      )}
      {extraRows.map((row, idx) => (
        <FollowUpDraftRow key={row.id} row={row} index={idx + 1} meta={meta} visit={visit} disabled={disabled} onChange={state.updateFollowup} onRemove={state.removeFollowup} />
      ))}
      {canAddSecond && (
        <div>
          <Button type="button" variant="secondary" className="tech-visit-action tech-followup-add" onClick={state.addFollowup}>
            + Add 2nd follow-up text
          </Button>
        </div>
      )}
    </div>
  );
}

export default function VisitFollowUpComposer({
  meta, state, willReview, oneTimeRecapOnly = false, allowFollowups = true, reviewHint = '', disabled = false,
  isAdmin, previewStatus, onRetryPreview, request, compactReview = false,
}) {
  if (!meta?.enabled) {
    return <ComposerStatusCard isAdmin={Boolean(isAdmin)} previewStatus={previewStatus || 'idle'} onRetryPreview={onRetryPreview} disabled={disabled} />;
  }
  const showReviewCard = willReview && !oneTimeRecapOnly && meta.reviewComposerEnabled !== false;
  return <ComposerCards meta={meta} state={state} showReviewCard={showReviewCard} allowFollowups={allowFollowups} reviewHint={reviewHint} disabled={disabled} request={request} compactReview={compactReview} />;
}

// The composer's cards. The booked follow-up visit lives here, beside the texts that may name it.
function ComposerCards({ meta, state, showReviewCard, allowFollowups, reviewHint, disabled, request, compactReview }) {
  const followUpVisit = useFollowUpVisit({ meta, request });
  return (
    <div className="tech-wrapup tech-followup-composer" aria-label="Follow-up and review composer">
      {showReviewCard && (
        <ReviewComposerSlot compactReview={compactReview} meta={meta} state={state} reviewHint={reviewHint} disabled={disabled} request={request} />
      )}
      {allowFollowups && <FollowUpVisitCard meta={meta} followUpVisit={followUpVisit} disabled={disabled} />}
      {allowFollowups && <FollowUpSectionCard meta={meta} state={state} visit={followUpVisit.visit} disabled={disabled} />}
    </div>
  );
}

export function CompletionReviewTimingSlot({
  willReview, oneTimeRecapOnly, panelIsAdmin, composerMeta, composerState, backfillQuietCloseout,
  reviewTiming, setReviewTiming, reviewCustomAt, setReviewCustomAt, reviewTimingOptions,
  reviewTimingHintText, isMobile, inputStyle, hintStyle, margin, maxCustomAt, request,
}) {
  const showLegacy = willReview && !oneTimeRecapOnly && !composerReplacesReviewTiming(panelIsAdmin ? composerMeta : null);
  return (
    <>
      {showLegacy && (
        <div style={{ display: 'grid', gridTemplateColumns: isMobile ? '1fr' : '1fr 1fr', gap: 8, margin }}>
          <select value={reviewTiming} onChange={(e) => setReviewTiming(e.target.value)} style={inputStyle}>
            {reviewTimingOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
          {reviewTiming === 'custom' ? (
            <input type="datetime-local" value={reviewCustomAt} max={maxCustomAt} onChange={(e) => setReviewCustomAt(e.target.value)} style={inputStyle} />
          ) : <div />}
          <div style={hintStyle}>{reviewTimingHintText}</div>
        </div>
      )}
      {panelIsAdmin && (
        <VisitFollowUpComposer
          meta={composerMeta}
          state={composerState}
          willReview={willReview}
          oneTimeRecapOnly={oneTimeRecapOnly}
          allowFollowups={!backfillQuietCloseout}
          reviewHint={reviewTimingHintText}
          request={request}
        />
      )}
    </>
  );
}
