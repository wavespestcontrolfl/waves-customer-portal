import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../ui';

const FOLLOWUP_COUNT_CHIPS = [
  { label: 'Auto', value: '' },
  { label: '0', value: '0' },
  { label: '1', value: '1' },
];

function AiOptionsRow({ options, activeIndex, onPick, onCycle, disabled }) {
  if (!options.length) return null;
  return (
    <div className="tech-followup-chips" role="group" aria-label="AI review options" style={{ alignItems: 'center' }}>
      <Button type="button" variant="secondary" className="tech-visit-action" disabled={disabled} onClick={onCycle}>
        {`Another (${activeIndex + 1}/${options.length})`}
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

function AiWriteRow({ canGenerate, disabled, busy, onGenerate }) {
  if (!canGenerate) return null;
  return (
    <div className="tech-followup-chips" style={{ alignItems: 'center' }}>
      <Button type="button" variant="secondary" className="tech-visit-action" disabled={disabled || busy} onClick={onGenerate}>
        {busy ? 'Writing 5 options...' : 'Write with AI'}
      </Button>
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
  const [error, setError] = useState('');
  const skipReason = state?.aiSkipReason || '';
  const latestNoteRef = useRef('');
  const reqIdRef = useRef(0);

  useEffect(() => {
    latestNoteRef.current = String(state?.reviewCustomNote || '').trim();
  }, [state?.reviewCustomNote]);

  useEffect(() => () => { state?.setAiBusy?.(false); }, []);

  if (!meta?.aiRewriteEnabled) return null;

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
    // A failed rewrite leaves the typed note in the text: finishing waits until staff say it can go as written.
    state.setAiSkipReason?.(result.skipReason || (result.error && `${result.error} The text would say your note word for word.`) || '');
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
    if (cue.length < 2) return setError('Type a 2-word note first (e.g. "mud daubers").');
    if (typeof request !== 'function') return setError('AI rewrite is unavailable on this screen.');
    const myReq = reqIdRef.current + 1;
    reqIdRef.current = myReq;
    setBusy(true);
    state.setAiBusy?.(true);
    setError('');
    state.setAiSkipReason?.('');
    try {
      const result = await fetchAiReviewOptions({ request, cue, meta, parsedDays });
      if (reqIdRef.current === myReq && latestNoteRef.current === cue) applyAiResult(result);
    } catch (err) {
      if (reqIdRef.current === myReq) applyAiResult({ skipReason: '', options: [], error: err?.message || 'Could not generate AI options right now.' });
    } finally {
      if (reqIdRef.current === myReq) {
        setBusy(false);
        state.setAiBusy?.(false);
      }
    }
  };

  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 6 }}>
      <AiWriteRow
        canGenerate={typeof request === 'function'}
        disabled={disabled}
        busy={busy}
        onGenerate={handleGenerate}
      />
      <AiOptionsRow options={options} activeIndex={activeIndex} onPick={pickOption} onCycle={handleCycle} disabled={disabled || busy} />
      <SkipNotice skipReason={skipReason} onDismiss={() => state.setAiSkipReason?.('')} />
      {error && <p className="tech-followup-err" role="alert">{error}</p>}
      <FollowupCountRow value={state.reviewFollowupCount} disabled={disabled} onSelect={state.setReviewFollowupCount} />
    </div>
  );
}
