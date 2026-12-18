// client/src/components/admin/FieldFindingSendSection.jsx
// Gated yard-finding photo visibility, neutral caption selector, third-party payer privacy warning,
// post-send takedown, and 9:00 AM ET follow-up schedule controls inside EstimateSendDialog.
import React, { useEffect, useRef, useState } from 'react';
import { ActionFeedback, Button, Checkbox } from '../ui';
import { etDatetimeLocalValue, formatETDateTime } from '../../lib/timezone';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const authHeaders = () => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}` });

export function defaultYardFindingScheduleLocal(previewData) {
  if (!previewData || previewData.status !== 'draft') return '';
  const iso = previewData.fieldFinding?.defaultScheduledAt;
  return iso ? etDatetimeLocalValue(iso) : '';
}

function observationEntries(choices) {
  if (!choices || typeof choices !== 'object') return [];
  return Object.entries(choices).map(([key, label]) => ({ key, label }));
}

export async function postFieldFindingPhotoSetting(estimateId, payload) {
  const response = await fetch(`${API_BASE}/admin/estimates/${estimateId}/field-finding-photo`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify(payload),
  });
  let data = {};
  try { data = await response.json(); } catch { data = {}; }
  if (!response.ok) throw new Error(data.error || 'Could not update yard-finding photo setting.');
  return data;
}

export function resolveExpectedEditVersion(syncedEdit, request, preview = null) {
  if (syncedEdit?.id === request.id) return syncedEdit.version;
  return request.expectedEditVersion || preview?.editVersion || null;
}
export function nextSyncedEdit(prev, id, res) {
  return res?.editVersion ? { id, version: res.editVersion } : prev;
}
export function closeDialogFallback(hasAttempt, syncedEdit, requestId) {
  if (hasAttempt) return { uncertain: true };
  return syncedEdit?.id === requestId ? { fieldFindingUpdated: true } : null;
}

function CaptionSelect({ choices, value, disabled, onChange }) {
  if (!choices.length) return null;
  return (
    <div className="flex flex-col gap-1">
      <label htmlFor="yard-finding-observation-select" className="text-14 font-medium">Customer photo caption</label>
      <select id="yard-finding-observation-select" aria-label="Customer photo caption" disabled={disabled} value={value || ''} onChange={(e) => onChange(e.target.value)} className="rounded-xs border border-zinc-300 bg-white px-2.5 py-2 text-14 text-ink-primary disabled:bg-zinc-100">
        <option value="">No caption</option>
        {choices.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
      </select>
    </div>
  );
}

function YardFindingPhotoControls({ ff, status, disabled, onApply }) {
  const [imgState, setImgState] = useState({ url: null, status: 'idle' });
  if (ff.photoRemoved) return <p className="text-14 text-ink-secondary">Yard photo was removed from customer view.</p>;
  if (!ff.hasPhoto) return null;
  const canRemove = status !== 'draft' || ff.showPhotoToCustomer === true;
  const loaded = Boolean(ff.photoUrl && imgState.url === ff.photoUrl && imgState.status === 'loaded');
  const broken = !ff.photoUrl || (imgState.url === ff.photoUrl && imgState.status === 'error');
  const toggleDisabled = disabled || (!ff.showPhotoToCustomer && !loaded);
  return (
    <div className="space-y-2.5 border-t border-zinc-200 pt-2.5">
      {ff.photoUrl && (
        <a href={ff.photoUrl} target="_blank" rel="noopener noreferrer" className="inline-block">
          <img
            src={ff.photoUrl}
            alt="Yard finding photo"
            onLoad={() => setImgState({ url: ff.photoUrl, status: 'loaded' })}
            onError={() => setImgState({ url: ff.photoUrl, status: 'error' })}
            className="h-24 w-36 rounded-xs border-hairline border-zinc-300 object-cover"
          />
        </a>
      )}
      {broken && !ff.showPhotoToCustomer && (
        <p className="text-14 text-ink-secondary">Preview photo could not load — inspect photo before enabling customer view.</p>
      )}
      <label className="ui-choice-label flex items-start gap-3 text-14">
        <Checkbox className="mt-1 shrink-0" disabled={toggleDisabled} checked={ff.showPhotoToCustomer === true} onChange={(e) => { if (!toggleDisabled) onApply({ showPhotoToCustomer: e.target.checked }); }} />
        <span>Show photo to customer (inspect photo for privacy before turning on)</span>
      </label>
      <CaptionSelect choices={observationEntries(ff.observationChoices)} value={ff.observationKey} disabled={disabled} onChange={(observationKey) => onApply({ observationKey })} />
      {canRemove && (
        <div><Button type="button" variant="secondary" disabled={disabled} onClick={() => onApply({ removePhoto: true })}>Remove photo from customer view</Button></div>
      )}
    </div>
  );
}

function YardFindingScheduleBar({ defaultIso, scheduledAt, locked, onSendNow, onResetSchedule }) {
  const defaultLocal = defaultIso ? etDatetimeLocalValue(defaultIso) : '';
  if (!defaultLocal) return null;
  const summary = scheduledAt
    ? `Next-morning default: ${formatETDateTime(defaultIso, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} ET`
    : 'Sending immediately when you confirm.';
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t border-zinc-200 pt-2.5">
      <span className="text-14 text-ink-secondary">{summary}</span>
      {scheduledAt
        ? <Button type="button" variant="secondary" disabled={locked} onClick={onSendNow}>Send now instead</Button>
        : <Button type="button" variant="secondary" disabled={locked} onClick={() => onResetSchedule(defaultLocal)}>Use 9:00 AM ET default</Button>}
    </div>
  );
}

export default function FieldFindingSendSection({ estimateId, preview, expectedEditVersion, locked, scheduledAt, onInitSchedule, onSendNow, onResetSchedule, onMutating, onUpdated }) {
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const initializedFor = useRef(null);
  const ff = preview?.fieldFinding;

  useEffect(() => {
    if (initializedFor.current === estimateId) return;
    const nextDefault = defaultYardFindingScheduleLocal(preview);
    if (nextDefault) {
      initializedFor.current = estimateId;
      onInitSchedule?.(nextDefault);
    }
  }, [estimateId, preview, onInitSchedule]);

  if (!ff?.isYardFinding) return null;
  const live = Boolean(ff.gateMode) && ff.gateMode !== 'off';
  const statusLabel = !live ? 'Customer photo gate is off' : ff.showPhotoToCustomer ? 'Photo shown to customer' : 'Photo hidden from customer';

  const applySetting = async (payload) => {
    setSaving(true); setSaveError(''); onMutating?.(true);
    try {
      const res = await postFieldFindingPhotoSetting(estimateId, { ...payload, ...(expectedEditVersion ? { expectedEditVersion } : {}) });
      onUpdated?.(res);
    } catch (err) {
      setSaveError(err.message); onMutating?.(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div role="region" aria-label="Yard-finding follow-up controls" className="rounded-xs border-hairline border-zinc-300 bg-zinc-50 p-3.5 space-y-3 text-14 text-ink-primary">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-semibold">Yard-finding follow-up</span>
        <span className="text-14 text-ink-secondary">{statusLabel}</span>
      </div>
      {ff.thirdPartyPayerWarning && <ActionFeedback error>{ff.thirdPartyPayerWarning}</ActionFeedback>}
      {ff.marketingSmsBlockReason && !preview?.smsBlockReason && (
        <div role="status" className="rounded-xs border-hairline border-zinc-300 bg-white px-3 py-2 text-14 text-ink-secondary">
          Marketing text unavailable: {ff.marketingSmsBlockReason}
        </div>
      )}
      {saveError && <ActionFeedback error>{saveError}</ActionFeedback>}
      {live && <YardFindingPhotoControls ff={ff} status={preview.status} disabled={locked || saving} onApply={applySetting} />}
      {live && <YardFindingScheduleBar defaultIso={ff.defaultScheduledAt} scheduledAt={scheduledAt} locked={locked} onSendNow={onSendNow} onResetSchedule={onResetSchedule} />}
    </div>
  );
}
