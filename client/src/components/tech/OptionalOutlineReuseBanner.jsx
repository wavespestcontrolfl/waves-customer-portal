import React, { useCallback, useState } from 'react';
import { Button } from '../ui';

const BANNER_STYLE = {
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
  gap: 8, padding: '8px 10px', marginBottom: 8, borderRadius: 8,
  border: '1px solid #e5e5e5', background: '#fafafa', fontSize: 14, color: '#111111',
};

export function useOutlineReuseSkip(trace = null, available = true) {
  const [skipped, setSkipped] = useState(false);
  const toggle = useCallback(() => setSkipped((v) => !v), []);
  const reusableOutline = available && trace && !trace.zone ? (trace.reusableOutline || null) : null;
  const field = useCallback(() => {
    if (!reusableOutline?.available) return {};
    return skipped ? { skipOutlineReuse: true } : { allowOutlineReuse: true };
  }, [reusableOutline, skipped]);
  const yardMode = reusableOutline?.family === 'mosquito';
  const lawnMode = yardMode || reusableOutline?.family === 'lawn';
  return { skipped, toggle, field, reusableOutline, lawnMode, yardMode };
}

export function useLawnOutlineReuseSkip(ctx, traced, service) {
  const trace = { zone: traced || ctx?.hasCurrentTreatmentZone, reusableOutline: ctx?.reusableOutline || null };
  return useOutlineReuseSkip(trace, service?.traceEligible !== false);
}

// Quiet 1-line optional reuse strip shown inside Fast Complete sheets ONLY when
// GATE_OUTLINE_REUSE is on, a hand-saved same-service outline exists for this
// property, and today's visit has not been traced yet. Never blocks completion.
export default function OptionalOutlineReuseBanner({ reusableOutline, outlineReuse, skipped = false, disabled = false, onToggleSkip, onEdit }) {
  if (!reusableOutline?.available) return null;
  const isSkipped = outlineReuse ? outlineReuse.skipped : skipped;
  const handleToggle = outlineReuse ? outlineReuse.toggle : onToggleSkip;
  const ftNote = Number.isFinite(Number(reusableOutline.linearFt)) && Number(reusableOutline.linearFt) > 0
    ? ` (${Math.round(Number(reusableOutline.linearFt))} ft)` : '';
  return (
    <div data-testid="optional-outline-reuse-banner" style={BANNER_STYLE}>
      <span>
        <strong>Saved home outline{ftNote}</strong>
        {' · '}
        <span style={{ color: '#525252' }}>{isSkipped ? 'Skipped for this visit (optional)' : 'Optional: included on report'}</span>
      </span>
      <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
        <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={handleToggle}>
          {isSkipped ? 'Use outline' : 'Skip this visit'}
        </Button>
        {onEdit && (
          <Button type="button" size="sm" variant="secondary" disabled={disabled} onClick={onEdit}>Edit</Button>
        )}
      </span>
    </div>
  );
}
