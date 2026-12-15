import React, { useCallback, useEffect, useState } from 'react';
import { Button } from '../ui';

const BANNER_STYLE = {
  display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
  gap: 8, padding: '8px 10px', marginBottom: 8, borderRadius: 8,
  border: '1px solid #e5e5e5', background: '#fafafa', fontSize: 14, color: '#111111',
};

function buildAllowPayload(reusableOutline) {
  return {
    allowOutlineReuse: true,
    ...(reusableOutline.sourceId != null ? { reusableOutlineSourceId: reusableOutline.sourceId } : {}),
    ...(reusableOutline.sourceUpdatedAt != null ? { reusableOutlineUpdatedAt: reusableOutline.sourceUpdatedAt } : {}),
  };
}

export function useOutlineReuseSkip(trace, available, service) {
  const serviceId = service ? service.id : null;
  const restoredSkipped = Boolean(service?.restoredFromUndo?.skipOutlineReuse);
  const [skipped, setSkipped] = useState(() => restoredSkipped);
  const [stickyFamily, setStickyFamily] = useState(null);
  const hasZone = Boolean(trace && trace.zone);
  const offer = trace ? (trace.reusableOutline || null) : null;
  const offeredFamily = offer ? offer.family : null;

  useEffect(() => {
    setSkipped(restoredSkipped);
  }, [serviceId, restoredSkipped]);

  useEffect(() => {
    setStickyFamily(offeredFamily);
  }, [serviceId]);

  useEffect(() => {
    if (offeredFamily) setStickyFamily(offeredFamily);
    else if (!hasZone) setStickyFamily(null);
  }, [offeredFamily, hasZone]);

  const toggle = useCallback(() => setSkipped((v) => !v), []);
  const reusableOutline = available !== false && !hasZone ? offer : null;
  const field = useCallback(() => {
    if (!reusableOutline?.available) return {};
    return skipped ? { skipOutlineReuse: true } : buildAllowPayload(reusableOutline);
  }, [reusableOutline, skipped]);

  const activeFamily = offeredFamily || (hasZone ? stickyFamily : null);
  return {
    skipped,
    toggle,
    field,
    reusableOutline,
    lawnMode: activeFamily === 'mosquito' || activeFamily === 'lawn',
    yardMode: activeFamily === 'mosquito',
  };
}

export function useLawnOutlineReuseSkip(ctx, traced, service) {
  const trace = { zone: traced || ctx?.hasCurrentTreatmentZone, reusableOutline: ctx?.reusableOutline || null };
  return useOutlineReuseSkip(trace, service?.traceEligible !== false, service);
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
