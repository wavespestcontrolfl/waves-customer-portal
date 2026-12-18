// client/src/components/admin/FieldFindingPreviewCard.jsx
// Admin yard-finding preview + gated customer photo visibility and post-send takedown controls.
import React, { useState } from 'react';
import { ActionFeedback, Button, Checkbox } from '../ui';
import { FIELD_FINDING_OBSERVATIONS } from '../../lib/field-finding-presets';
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

function GatedPhotoControls({ active, estimateId, editMode, state, onEditVersionUpdated }) {
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const choices = FIELD_FINDING_OBSERVATIONS[active.serviceKey] || FIELD_FINDING_OBSERVATIONS.other || [];

  const update = async (payload) => {
    setSaving(true);
    setErr('');
    try {
      const res = await postFieldFindingPhotoSetting(estimateId, { ...payload, ...(editMode?.editVersion ? { expectedEditVersion: editMode.editVersion } : {}) });
      if (res?.fieldFinding && state?.setFromEdit) state.setFromEdit({ ...active, ...res.fieldFinding });
      if (res?.editVersion) onEditVersionUpdated?.(res.editVersion);
    } catch (e) {
      setErr(e.message);
    } finally {
      setSaving(false);
    }
  };

  if (active.photoRemoved) return <div className="mt-2 text-14 text-zinc-600">Yard photo removed from customer view.</div>;
  if (!active.hasPhoto) return <div className="mt-1 text-14 text-zinc-500">No yard photo attached.</div>;

  return (
    <div className="mt-2 space-y-2 border-t border-zinc-200 pt-2">
      {active.thirdPartyPayerWarning && (
        <ActionFeedback error>{active.thirdPartyPayerWarning}</ActionFeedback>
      )}
      <label className="ui-choice-label flex items-start gap-2.5 text-14">
        <Checkbox className="mt-1 shrink-0" disabled={saving} checked={active.showPhotoToCustomer === true} onChange={(e) => update({ showPhotoToCustomer: e.target.checked })} />
        <span>Show photo to customer (inspect before turning on)</span>
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <select
          aria-label="Customer photo caption"
          disabled={saving}
          value={active.observationKey || ''}
          onChange={(e) => update({ observationKey: e.target.value })}
          className="rounded-xs border border-zinc-300 bg-white px-2 py-1.5 text-14 text-zinc-900"
        >
          <option value="">No caption</option>
          {choices.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
        </select>
        {(active.showPhotoToCustomer || (editMode?.status && editMode.status !== 'draft')) && (
          <Button type="button" variant="secondary" disabled={saving} onClick={() => update({ removePhoto: true })}>Remove photo</Button>
        )}
      </div>
      {err && <div role="alert" className="text-14 text-red-700">{err}</div>}
    </div>
  );
}

function isGatedEdit(activeEdit, active) {
  return Boolean(activeEdit && active.gateMode && active.gateMode !== 'off');
}

export default function FieldFindingPreviewCard({ finding, state, leadId, editEstimateId = null, editMode = null, onEditVersionUpdated = null }) {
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
          {isGatedEdit(activeEdit, active)
            ? <GatedPhotoControls active={active} estimateId={activeEdit} editMode={editMode} state={state} onEditVersionUpdated={onEditVersionUpdated} />
            : <div className="mt-1 text-14 text-zinc-500">Office preview only — not shown to customer.</div>}
        </div>
      </div>
    </div>
  );
}
