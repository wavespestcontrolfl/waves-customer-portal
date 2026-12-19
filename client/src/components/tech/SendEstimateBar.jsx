// client/src/components/tech/SendEstimateBar.jsx
// Full-width "Send an estimate" bar in Complete Service (owner 2026-12-18).
// Capture-only: zero live prices, zero send button, optional dedicated yard photo.
import React, { useEffect, useRef, useState } from 'react';
import {
  FIELD_FINDING_GRASS_CHOICES,
  FIELD_FINDING_OBSERVATIONS,
  SPOT_FLAG_CHOICES,
  SPOT_FLAG_LABEL_BY_KEY,
  SPOT_FLAG_NOTE_MAX,
} from '../../lib/field-finding-presets';
import { Button, Input } from '../ui';
import { Chip } from './FastCompleteParts';

const UPLOAD_FALLBACK_MSG = 'Photo did not upload — you can still complete the visit and flag this for the office.';

function pickSummary(spotFlag) {
  if (!spotFlag?.serviceKey) return 'Optional photo · office reviews first';
  return [SPOT_FLAG_LABEL_BY_KEY[spotFlag.serviceKey] || spotFlag.serviceKey, spotFlag.photoId ? 'Photo added' : ''].filter(Boolean).join(' · ');
}

function ChipGroup({ label, options, selectedKey, onSelect }) {
  if (!options.length) return null;
  return (
    <div className="tech-wrapup-block">
      <span className="tech-product-editor-label">{label}</span>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {options.map((item) => (
          <Chip key={item.key} label={item.label} pressed={selectedKey === item.key} onClick={() => onSelect(item.key)} />
        ))}
      </div>
    </div>
  );
}

function PhotoAndNoteBlock({ spotFlag, uploading, uploadError, onPhotoFile, onRemovePhoto, onNote, onClear }) {
  const fileRef = useRef(null);
  const onFile = (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onPhotoFile(file);
  };
  return (
    <div className="tech-wrapup-block">
      <input ref={fileRef} type="file" accept="image/*" capture="environment" aria-label="Yard finding photo" style={{ display: 'none' }} onChange={onFile} />
      {spotFlag?.photoId ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          {spotFlag.photoUrl ? <img src={spotFlag.photoUrl} alt="Yard finding preview" style={{ width: 64, height: 64, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--tech-border)' }} /> : <span className="tech-visit-muted">Photo attached</span>}
          <Button type="button" variant="secondary" className="tech-visit-action" onClick={onRemovePhoto}>Remove photo</Button>
        </div>
      ) : (
        <Button type="button" variant="secondary" className="tech-visit-action tech-visit-wide" loading={uploading} onClick={() => fileRef.current?.click()}>
          {uploading ? 'Uploading photo…' : 'Add yard photo (optional)'}
        </Button>
      )}
      {uploadError && <p className="tech-visit-muted tech-visit-status--warn" role="status">{uploadError}</p>}
      <Input className="tech-visit-control" type="text" aria-label="Send an estimate office note" maxLength={SPOT_FLAG_NOTE_MAX} value={spotFlag?.note || ''} placeholder="Office note (optional, never shown to customer)" onChange={(e) => onNote(e.target.value)} />
      <div><Button type="button" variant="secondary" className="tech-visit-action" onClick={onClear}>Clear</Button></div>
    </div>
  );
}

function CollapsedBar({ spotFlag, onOpen }) {
  return (
    <section className="tech-speed-bar" aria-label="Send an estimate">
      <div className="tech-speed-bar-text">
        <strong className="tech-speed-bar-title">Send an estimate</strong>
        <span className="tech-visit-muted">{pickSummary(spotFlag)}</span>
      </div>
      <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded="false" onClick={onOpen}>
        {spotFlag?.serviceKey ? 'Edit' : 'Add'}
      </Button>
    </section>
  );
}

function nextSelectionPatch(spotFlag, key) {
  const same = spotFlag?.serviceKey === key;
  return {
    serviceKey: key,
    observationKey: same ? (spotFlag?.observationKey || '') : '',
    grassType: key === 'lawn_care' ? (spotFlag?.grassType || '') : '',
  };
}

function availableServicesFor(ctx) {
  const owned = new Set(ctx?.ownedServiceKeys || []);
  return SPOT_FLAG_CHOICES.filter((o) => o.key === 'other' || !owned.has(o.key));
}

function ExpandedPanel({ view, onClose }) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const spotFlag = view.choice.spotFlag || {};
  const latestFlagRef = useRef(spotFlag);
  latestFlagRef.current = spotFlag;
  const uploadSeqRef = useRef(0);
  const selectedKey = spotFlag.serviceKey || '';
  const update = (patch) => view.set('spotFlag')({ ...latestFlagRef.current, ...patch });
  const toggle = (field) => (key) => update({ [field]: latestFlagRef.current[field] === key ? '' : key });

  const onPhotoFile = async (file) => {
    if (!view.serviceId || !view.uploadFieldFindingPhoto) return;
    const seq = ++uploadSeqRef.current;
    setUploading(true); setUploadError('');
    try {
      const uploaded = await view.uploadFieldFindingPhoto(file);
      if (uploadSeqRef.current !== seq) return;
      const current = latestFlagRef.current;
      if (!current?.serviceKey) return;
      if (uploaded?.photoId) view.set('spotFlag')({ ...current, photoId: uploaded.photoId, photoUrl: uploaded.photoUrl || '' });
      else setUploadError(UPLOAD_FALLBACK_MSG);
    } catch {
      if (uploadSeqRef.current === seq) setUploadError(UPLOAD_FALLBACK_MSG);
    } finally {
      if (uploadSeqRef.current === seq) setUploading(false);
    }
  };

  const grassOptions = selectedKey === 'lawn_care' && view.fieldFindingContext?.hasGrassType !== true ? FIELD_FINDING_GRASS_CHOICES : [];
  const observations = FIELD_FINDING_OBSERVATIONS[selectedKey] || [];
  return (
    <section className="tech-visit-choice-section tech-speed-wrapup-open" aria-label="Send an estimate">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Send an estimate</h3>
        <Button type="button" variant="ghost" className="tech-visit-action" aria-expanded="true" onClick={onClose}>Done</Button>
      </div>
      <p className="tech-visit-muted">Flags this for the office — eligible services prepare a draft estimate for office review (no price shown or sent now).</p>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {availableServicesFor(view.fieldFindingContext).map((o) => <Chip key={o.key} label={o.label} pressed={selectedKey === o.key} onClick={() => { setUploadError(''); update(nextSelectionPatch(latestFlagRef.current, o.key)); }} />)}
      </div>
      <ChipGroup label="Grass type note (optional)" options={grassOptions} selectedKey={spotFlag.grassType || ''} onSelect={toggle('grassType')} />
      <ChipGroup label="What you spotted (optional)" options={observations} selectedKey={spotFlag.observationKey || ''} onSelect={toggle('observationKey')} />
      {selectedKey && (
        <PhotoAndNoteBlock
          spotFlag={spotFlag} uploading={uploading} uploadError={uploadError} onPhotoFile={onPhotoFile}
          onRemovePhoto={() => { uploadSeqRef.current += 1; setUploading(false); update({ photoId: '', photoUrl: '' }); }}
          onNote={(note) => update({ note })}
          onClear={() => { uploadSeqRef.current += 1; setUploading(false); view.set('spotFlag')(null); setUploadError(''); onClose(); }}
        />
      )}
    </section>
  );
}

export default function SendEstimateBar({ wrapUp }) {
  const activeKey = wrapUp?.view?.choice?.spotFlag?.serviceKey || '';
  const [open, setOpen] = useState(() => Boolean(activeKey));
  const prevKeyRef = useRef(activeKey);
  useEffect(() => {
    if (!prevKeyRef.current && activeKey) setOpen(true);
    prevKeyRef.current = activeKey;
  }, [activeKey]);
  if (!wrapUp?.enabled || !wrapUp.view?.spotFlagEnabled) return null;
  if (!open) return <CollapsedBar spotFlag={wrapUp.view.choice.spotFlag} onOpen={() => setOpen(true)} />;
  return <ExpandedPanel view={wrapUp.view} onClose={() => setOpen(false)} />;
}
