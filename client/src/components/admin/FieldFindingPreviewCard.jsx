// client/src/components/admin/FieldFindingPreviewCard.jsx
// Internal-only admin preview of a yard finding captured during Complete Service (PR 1).
import React, { useState } from 'react';

export function useFieldFindingPreview() {
  const [est, setEst] = useState(null);
  const [lead, setLead] = useState(null);
  return {
    est,
    lead,
    setFromEdit: (val) => setEst(val || null),
    setFromLead: (val) => setLead(val || null),
    clearEdit: () => setEst(null),
    clearLead: () => setLead(null),
  };
}

function resolveFinding(finding, state, leadId, activeEdit) {
  if (finding?.serviceKey) return finding;
  if (activeEdit && state?.est?.serviceKey) return state.est;
  if (leadId && state?.lead?.leadId === leadId && state.lead.serviceKey) return state.lead;
  return null;
}

function findingHeading(item) {
  const by = item.spottedBy ? ` by ${item.spottedBy}` : '';
  const on = item.serviceDate ? ` (${item.serviceDate})` : '';
  return `Spotted on site${by}${on}`;
}

export default function FieldFindingPreviewCard({ finding, state, leadId, editEstimateId = null, editMode = null }) {
  const active = resolveFinding(finding, state, leadId, editEstimateId || editMode?.id);
  if (!active) return null;
  const meta = [active.serviceLabel, active.observationLabel, active.grassLabel ? `Grass: ${active.grassLabel}` : null].filter(Boolean).join(' · ');
  return (
    <div role="region" aria-label="Spotted on site" className="mb-3 rounded-xs border-hairline border-zinc-300 bg-zinc-50 p-3 text-14 text-zinc-900">
      <div className="flex items-start gap-3">
        {active.photoUrl && (
          <a href={active.photoUrl} target="_blank" rel="noopener noreferrer" className="shrink-0">
            <img src={active.photoUrl} alt="Yard finding photo" className="h-20 w-20 rounded-xs border-hairline border-zinc-300 object-cover" />
          </a>
        )}
        <div className="min-w-0 flex-1">
          <div className="font-semibold text-zinc-900">{findingHeading(active)}</div>
          {meta && <div className="mt-0.5 text-zinc-700">{meta}</div>}
          {active.note && <div className="mt-1 text-zinc-600">Office note: {active.note}</div>}
          {active.hasPhoto && !active.photoUrl && <div className="mt-1 text-zinc-500">Photo attached (preview unavailable)</div>}
          <div className="mt-1 text-14 text-zinc-500">Office preview only — not shown to customer.</div>
        </div>
      </div>
    </div>
  );
}
