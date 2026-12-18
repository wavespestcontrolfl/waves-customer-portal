import React, { useEffect, useRef, useState } from 'react';
import { formatReviewEmailPreview } from '../../lib/visit-followup-composer';
import { Button } from '../ui';

const CHANNEL_CHIPS = [
  { label: 'SMS', value: 'sms' },
  { label: 'Email', value: 'email' },
];

const FOLLOWUP_COUNT_CHIPS = [
  { label: 'Auto', value: '' },
  { label: '0', value: '0' },
  { label: '1', value: '1' },
  { label: '2', value: '2' },
];

function AiOptionsRow({ options, activeIndex, onPick, onCycle, disabled }) {
  if (!options.length) return null;
  return (
    <div className="tech-followup-chips" role="group" aria-label="AI review options" style={{ alignItems: 'center' }}>
      <Button type="button" variant="secondary" className="tech-visit-action" disabled={disabled} onClick={onCycle}>
        {`Try another (${activeIndex + 1}/${options.length})`}
      </Button>
      {options.map((opt, idx) => (
        <button
          key={`${idx}-${opt.slice(0, 12)}`}
          type="button"
          disabled={disabled}
          aria-label={`AI option ${idx + 1}`}
          aria-pressed={idx === activeIndex}
          onClick={() => onPick(idx)}
          className={idx === activeIndex ? 'ui-choice-chip ui-choice-chip-selected tech-followup-chip' : 'ui-choice-chip tech-followup-chip'}
        >
          {String(idx + 1)}
        </button>
      ))}
    </div>
  );
}

function ChannelAndAiRow({ channel, hasEmail, canGenerate, disabled, busy, onSelectChannel, onGenerate }) {
  return (
    <div className="tech-followup-chips" role="group" aria-label="Review ask channel" style={{ alignItems: 'center' }}>
      <span className="tech-visit-muted" style={{ marginRight: 4 }}>Send by:</span>
      {CHANNEL_CHIPS.map((c) => {
        const isDisabled = disabled || (c.value === 'email' && !hasEmail);
        const active = channel === c.value;
        return (
          <button
            key={c.value}
            type="button"
            disabled={isDisabled}
            aria-pressed={active}
            title={c.value === 'email' && !hasEmail ? 'No email address on file' : undefined}
            onClick={() => onSelectChannel(c.value)}
            className={active ? 'ui-choice-chip ui-choice-chip-selected tech-followup-chip' : 'ui-choice-chip tech-followup-chip'}
          >
            {c.label}
          </button>
        );
      })}
      {canGenerate && (
        <Button type="button" variant="secondary" className="tech-visit-action" disabled={disabled || busy} onClick={onGenerate}>
          {busy ? 'Writing 5 options...' : 'Write with AI'}
        </Button>
      )}
    </div>
  );
}

function FollowupCountRow({ value, disabled, onSelect }) {
  return (
    <div className="tech-followup-chips" role="group" aria-label="Review follow-up count" style={{ alignItems: 'center' }}>
      <span className="tech-visit-muted" style={{ marginRight: 4 }}>Follow-ups:</span>
      {FOLLOWUP_COUNT_CHIPS.map((opt) => {
        const active = String(value ?? '') === opt.value;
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

function SkipNotice({ skipReason, onDismiss }) {
  if (!skipReason) return null;
  return (
    <div className="tech-followup-err" role="alert" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
      <span>{skipReason}</span>
      <button type="button" className="ui-choice-chip tech-followup-chip" onClick={onDismiss}>
        Keep review ask anyway
      </button>
    </div>
  );
}

function EmailPreviewBox({ preview }) {
  if (!preview) return null;
  return (
    <div className="tech-followup-preview" aria-label="Review email preview">
      <div><strong>{`Subject: ${preview.subject}`}</strong></div>
      <div style={{ marginTop: 4 }}>{preview.body}</div>
    </div>
  );
}

async function fetchAiReviewOptions({ request, cue, meta, parsedDays }) {
  const res = await request('/admin/reviews/compose-ai-options', {
    method: 'POST',
    body: JSON.stringify({
      cue,
      firstName: meta.firstName,
      techName: meta.techName,
      serviceName: meta.serviceName || '',
      closing: meta.closing,
      delayDays: Number.isInteger(parsedDays) ? parsedDays : 0,
    }),
  });
  if (res?.skipReason) return { skipReason: res.skipReason, options: [], error: '' };
  if (Array.isArray(res?.options) && res.options.length) return { skipReason: '', options: res.options, error: '' };
  return { skipReason: '', options: [], error: res?.error || 'Could not generate AI options right now.' };
}

export default function ReviewAiRewriteBar({ meta, state, parsedDays, disabled, request }) {
  const [busy, setBusy] = useState(false);
  const [options, setOptions] = useState([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [skipReason, setSkipReason] = useState('');
  const [error, setError] = useState('');
  const latestNoteRef = useRef('');
  const reqIdRef = useRef(0);

  useEffect(() => {
    latestNoteRef.current = String(state?.reviewCustomNote || '').trim();
  }, [state?.reviewCustomNote]);

  useEffect(() => () => { state?.setAiBusy?.(false); }, []);

  if (!meta?.aiRewriteEnabled) return null;

  const channel = state.reviewChannel || 'sms';
  const emailPreview = channel === 'email'
    ? formatReviewEmailPreview({ firstName: meta.emailFirstName || meta.firstName, techName: meta.techName, middle: state.reviewCustomNote })
    : null;

  const pickOption = (idx) => {
    const chosen = options[idx];
    if (!chosen) return;
    setActiveIndex(idx);
    state.setReviewCustomNote(chosen);
  };

  const handleCycle = () => {
    if (options.length) pickOption((activeIndex + 1) % options.length);
  };

  const applyAiResult = (result) => {
    setSkipReason(result.skipReason);
    state.setAiSkipReason?.(result.skipReason || '');
    setError(result.error);
    setOptions(result.options);
    if (result.skipReason) {
      state.setReviewCustomNote('');
    } else if (result.options.length) {
      setActiveIndex(0);
      state.setReviewCustomNote(result.options[0]);
    }
  };

  const handleGenerate = async () => {
    const cue = String(state.reviewCustomNote || '').trim();
    if (cue.length < 2) return setError('Type a 2-word note first (e.g. "mud daubers") or tap a Quick mention chip.');
    if (typeof request !== 'function') return setError('AI rewrite is unavailable on this screen.');
    const myReq = reqIdRef.current + 1;
    reqIdRef.current = myReq;
    setBusy(true);
    state.setAiBusy?.(true);
    setError('');
    setSkipReason('');
    try {
      const result = await fetchAiReviewOptions({ request, cue, meta, parsedDays });
      if (reqIdRef.current === myReq && latestNoteRef.current === cue) applyAiResult(result);
    } catch (err) {
      if (reqIdRef.current === myReq) setError(err?.message || 'Could not generate AI options right now.');
    } finally {
      if (reqIdRef.current === myReq) {
        setBusy(false);
        state.setAiBusy?.(false);
      }
    }
  };

  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 6 }}>
      <ChannelAndAiRow
        channel={channel}
        hasEmail={Boolean(meta.hasEmail)}
        canGenerate={typeof request === 'function'}
        disabled={disabled}
        busy={busy}
        onSelectChannel={state.setReviewChannel}
        onGenerate={handleGenerate}
      />
      <AiOptionsRow options={options} activeIndex={activeIndex} onPick={pickOption} onCycle={handleCycle} disabled={disabled || busy} />
      <SkipNotice skipReason={skipReason} onDismiss={() => { setSkipReason(''); state.setAiSkipReason?.(''); }} />
      {error && <p className="tech-followup-err" role="alert">{error}</p>}
      <EmailPreviewBox preview={emailPreview} />
      <FollowupCountRow value={state.reviewFollowupCount} disabled={disabled} onSelect={state.setReviewFollowupCount} />
    </div>
  );
}
