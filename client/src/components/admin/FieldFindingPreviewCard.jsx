// client/src/components/admin/FieldFindingPreviewCard.jsx
// Read-only office yard-finding preview card shown inside EstimateToolViewV2 and Leads.
// Visual photo inspection, privacy warnings, and customer visibility controls live in EstimateSendDialog.
import React, { useState } from 'react';
import { Button } from '../ui';
import { postFieldFindingPhotoSetting } from './FieldFindingSendSection';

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

function visibilityStatusText(active, activeEdit) {
  if (!activeEdit || !active.gateMode || active.gateMode === 'off') return 'Office preview only — not shown to customer.';
  if (active.photoRemoved) return 'Yard photo removed from customer view.';
  if (!active.hasPhoto) return 'No yard photo attached.';
  return active.showPhotoToCustomer ? 'Yard photo approved for customer view (manage in Send).' : 'Photo hidden from customer — inspect and enable in Send.';
}

function PhotoTakedownButton({ active, estimateId, status, state }) {
  const [removing, setRemoving] = useState(false);
  const [err, setErr] = useState('');
  if (status !== 'accepted' || !estimateId || !active.hasPhoto || active.photoRemoved || !active.showPhotoToCustomer || !active.gateMode || active.gateMode === 'off') return null;
  const onRemove = async () => {
    setRemoving(true); setErr('');
    try {
      const res = await postFieldFindingPhotoSetting(estimateId, { removePhoto: true });
      if (res?.fieldFinding && state?.setFromEdit) state.setFromEdit({ ...active, ...res.fieldFinding });
    } catch (e) { setErr(e.message); } finally { setRemoving(false); }
  };
  return (
    <div className="mt-2">
      <Button type="button" variant="secondary" disabled={removing} onClick={onRemove}>Remove photo from customer view</Button>
      {err && <div role="alert" className="mt-1 text-14 text-red-700">{err}</div>}
    </div>
  );
}

export default function FieldFindingPreviewCard({ finding, state, leadId, editEstimateId = null, editMode = null }) {
  const activeEdit = editEstimateId || editMode?.id || null;
  const active = resolveFinding(finding, state, leadId, activeEdit);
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
          <div className="mt-1 text-14 text-zinc-500">{visibilityStatusText(active, activeEdit)}</div>
          <PhotoTakedownButton active={active} estimateId={activeEdit} status={editMode?.status} state={state} />
        </div>
      </div>
    </div>
  );
}
