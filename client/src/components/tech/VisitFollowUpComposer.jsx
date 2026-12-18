import React, { useId, useState } from 'react';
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
  return { reviewCustomNote, setReviewCustomNote, reviewDelayDays, setReviewDelayDays, reviewChannel, setReviewChannel, reviewFollowupCount, setReviewFollowupCount, aiSkipReason, setAiSkipReason, aiBusy, setAiBusy, followups, addFollowup, updateFollowup, removeFollowup, reset, restore };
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

function ReviewComposerCard({ meta, state, reviewHint, disabled, request }) {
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
        {check && <span className="tech-visit-muted">{`${check.septets}/160 · ${check.segmentCount} part ($0 extra)`}</span>}
      </div>
      <div className="tech-followup-days-row">
        <DayQuickChips options={REVIEW_DAY_CHIPS} value={state.reviewDelayDays} onSelect={state.setReviewDelayDays} disabled={disabled} ariaLabel="Review wait days" />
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
            placeholder="Auto"
            disabled={disabled}
            value={state.reviewDelayDays}
            onChange={(e) => state.setReviewDelayDays(e.target.value)}
          />
        </label>
      </div>
      <p className="tech-visit-muted">{scheduleLine}</p>
      {daysInvalid && <p className="tech-followup-err" role="alert">{`Wait days must be 0 to ${MAX_FOLLOWUP_DAYS}.`}</p>}
      {Array.isArray(meta.pestChips) && meta.pestChips.length > 0 && (
        <div className="tech-followup-chips" role="group" aria-label="Quick pest mentions">
          <span className="tech-visit-muted" style={{ alignSelf: 'center', marginRight: 4 }}>Quick mention:</span>
          {meta.pestChips.map((chip) => {
            const active = state.reviewCustomNote.trim() === chip.middle;
            return (
              <button
                key={chip.key || chip.label}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                onClick={() => state.setReviewCustomNote(active ? '' : chip.middle)}
                className={active ? 'ui-choice-chip ui-choice-chip-selected tech-followup-chip' : 'ui-choice-chip tech-followup-chip'}
              >
                {chip.label}
              </button>
            );
          })}
        </div>
      )}
      <label htmlFor={noteId} className="tech-visit-muted">Personal middle line (optional — Waves adds greeting &amp; link)</label>
      <textarea
        id={noteId}
        rows={2}
        disabled={disabled}
        className="ui-control tech-visit-control tech-followup-textarea"
        placeholder="e.g. Swept the spider webs around your lanai"
        value={state.reviewCustomNote}
        onChange={(e) => state.setReviewCustomNote(e.target.value)}
      />
      {check && state.reviewChannel !== 'email' && (
        <div className="tech-followup-preview" aria-label="Review text preview">{check.rendered}</div>
      )}
      <ReviewAiRewriteBar meta={meta} state={state} parsedDays={parsedDays} disabled={disabled} request={request} />
      {check?.errors.map((err) => <p key={err} className="tech-followup-err" role="alert">{err}</p>)}
      {check?.warnings.map((w) => <p key={w} className="tech-followup-warn">{w}</p>)}
    </div>
  );
}

function FollowUpDraftRow({ row, index, meta, disabled, onChange, onRemove }) {
  const daysId = useId();
  const textId = useId();
  const parsedDays = parseDelayDaysInput(row.delayDays);
  const daysInvalid = !Number.isInteger(parsedDays);
  const hasText = Boolean(row.text.trim());
  const check = hasText
    ? checkComposerText(row.text, { kind: 'follow_up', firstName: meta.firstName, techName: meta.techName, delayDays: parsedDays || 0 })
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
      {check && (
        <>
          <div className="tech-followup-preview" aria-label={`Follow-up ${index + 1} preview`}>{check.rendered}</div>
          <p className="tech-visit-muted">{`${check.septets}/306 chars · ${check.segmentCount} text ${check.segmentCount === 1 ? 'part' : 'parts'}`}</p>
          {check.errors.map((err) => <p key={err} className="tech-followup-err" role="alert">{err}</p>)}
          {check.warnings.map((w) => <p key={w} className="tech-followup-warn">{w}</p>)}
        </>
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

export default function VisitFollowUpComposer({
  meta, state, willReview, oneTimeRecapOnly = false, allowFollowups = true, reviewHint = '', disabled = false,
  isAdmin, previewStatus, onRetryPreview, request,
}) {
  if (!meta?.enabled) {
    return <ComposerStatusCard isAdmin={Boolean(isAdmin)} previewStatus={previewStatus || 'idle'} onRetryPreview={onRetryPreview} disabled={disabled} />;
  }
  const showReviewCard = willReview && !oneTimeRecapOnly && meta.reviewComposerEnabled !== false;
  const pending = meta.pendingFollowups || [];
  const usedCount = pending.length + state.followups.length;
  const canAdd = allowFollowups && usedCount < MAX_PENDING_FOLLOWUPS && !disabled;

  return (
    <div className="tech-wrapup tech-followup-composer" aria-label="Follow-up and review composer">
      {showReviewCard && (
        <ReviewComposerCard meta={meta} state={state} reviewHint={reviewHint} disabled={disabled} request={request} />
      )}
      {allowFollowups && (
        <div className="tech-wrapup-block tech-followup-card" aria-label="Follow-up texts without review link">
          <div className="tech-visit-section-head">
            <span className="tech-product-editor-label" style={{ marginBottom: 0 }}>Follow-up texts (no review link)</span>
            <span className="tech-visit-muted">{`${usedCount}/${MAX_PENDING_FOLLOWUPS} queued`}</span>
          </div>
          <p className="tech-visit-muted">Checks in on this visit without changing the review ask. Auto-cancels if the customer replies.</p>
          {pending.map((p) => (
            <div key={p.id} className="tech-followup-queued">
              <span className="tech-followup-queued-date">
                {p.scheduledFor ? `Queued · ${formatETDate(p.scheduledFor, { weekday: 'short', month: 'short', day: 'numeric' })}` : 'Queued'}
              </span>
              <span className="tech-visit-muted">{p.body}</span>
            </div>
          ))}
          {state.followups.map((row, idx) => (
            <FollowUpDraftRow
              key={row.id}
              row={row}
              index={idx}
              meta={meta}
              disabled={disabled}
              onChange={state.updateFollowup}
              onRemove={state.removeFollowup}
            />
          ))}
          <div>
            <Button type="button" variant="secondary" className="tech-visit-action tech-followup-add" disabled={!canAdd} onClick={state.addFollowup}>
              + Add follow-up text
            </Button>
          </div>
        </div>
      )}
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
