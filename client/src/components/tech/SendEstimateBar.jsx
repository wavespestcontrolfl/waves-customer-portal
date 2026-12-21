// client/src/components/tech/SendEstimateBar.jsx
// Inline "Send an estimate" section in Complete Service (owner 2026-12-18, inline chips 2026-12-19).
// Capture-only: zero live prices, zero send button, optional dedicated yard photo.
import React, { useEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useAdminPortalShellClass } from './fieldPortal';
import {
  FIELD_FINDING_GRASS_CHOICES,
  FIELD_FINDING_OBSERVATIONS,
  SPOT_FLAG_CHOICES,
  SPOT_FLAG_NOTE_MAX,
} from '../../lib/field-finding-presets';
import { Button, Input } from '../ui';
import { Chip } from './FastCompleteParts';

const UPLOAD_FALLBACK_MSG = 'Photo did not upload — you can still complete the visit and flag this for the office.';

function ChipGroup({ label, name, options, selectedKey, onSelect }) {
  const admin = useAdminPortalShellClass();
  const row = useRef(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  function measure() {
    const el = row.current;
    if (!el) return;
    const left = el.scrollLeft > 1;
    const right = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
    setEdges(prev => prev.left === left && prev.right === right ? prev : { left, right });
  }
  useEffect(() => {
    if (!admin || !row.current) return undefined;
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(measure);
    observer.observe(row.current);
    return () => observer.disconnect();
  }, [admin, options]);
  useEffect(() => {
    if (!admin || !selectedKey) return;
    const el = row.current;
    const selected = el?.querySelector('[aria-pressed="true"]');
    if (!selected) return;
    const bounds = el.getBoundingClientRect();
    const chip = selected.getBoundingClientRect();
    if (chip.right > bounds.right) el.scrollLeft += chip.right - bounds.right + 4;
    else if (chip.left < bounds.left) el.scrollLeft -= bounds.left - chip.left + 4;
  }, [admin, selectedKey]);
  if (!options.length) return null;
  function arrow(side, Icon, direction) {
    if (!edges.left && !edges.right) return null;
    return (
      <button type="button" className="tech-estimate-arrow" disabled={!edges[side]}
        aria-label={`Scroll ${name} ${side}`}
        onClick={() => row.current.scrollBy({ left: direction * row.current.clientWidth * 0.8 })}>
        <Icon size={18} aria-hidden />
      </button>
    );
  }
  return (
    <div className={label ? 'tech-wrapup-block' : undefined}>
      {label && <span className="tech-product-editor-label">{label}</span>}
      <div className={admin ? 'tech-estimate-controls' : undefined}>
        {arrow('left', ChevronLeft, -1)}
        <div ref={row} role="group" aria-label={label || name} onScroll={admin ? measure : undefined}
          className="tech-estimate-options">
          {options.map(item => (
            <Chip key={item.key} label={item.label} pressed={selectedKey === item.key} onClick={() => onSelect(item.key)} />
          ))}
        </div>
        {arrow('right', ChevronRight, 1)}
      </div>
    </div>
  );
}

function PhotoAndNoteBlock({ spotFlag, uploading, uploadError, onPhotoFile, onRemovePhoto, onNote, onClear }) {
  const admin = useAdminPortalShellClass();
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
          <Button type="button" variant={admin ? 'ghost' : 'secondary'} className="tech-visit-action" onClick={onRemovePhoto}>Remove photo</Button>
        </div>
      ) : (
        <Button type="button" variant={admin ? 'primary' : 'secondary'} className="tech-visit-action tech-visit-wide" loading={uploading} onClick={() => fileRef.current?.click()}>
          {uploading ? 'Uploading photo…' : 'Add yard photo (optional)'}
        </Button>
      )}
      {uploadError && <p className="tech-visit-muted tech-visit-status--warn" role="status">{uploadError}</p>}
      <Input className="tech-visit-control" type="text" aria-label="Send an estimate office note" maxLength={SPOT_FLAG_NOTE_MAX} value={spotFlag?.note || ''} placeholder="Private office note (optional)" onChange={(e) => onNote(e.target.value)} />
      <div><Button type="button" variant={admin ? 'ghost' : 'secondary'} className="tech-visit-action" onClick={onClear}>Clear</Button></div>
    </div>
  );
}

function nextSelectionPatch(spotFlag, key) {
  return {
    serviceKey: key,
    observationKey: '',
    grassType: key === 'lawn_care' ? (spotFlag?.grassType || '') : '',
  };
}

function availableServicesFor(ctx) {
  const owned = new Set(ctx?.ownedServiceKeys || []);
  return SPOT_FLAG_CHOICES.filter((o) => o.key === 'other' || !owned.has(o.key));
}

function EstimatePanel({ view }) {
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const spotFlag = view.choice.spotFlag || {};
  const latestFlagRef = useRef(spotFlag);
  latestFlagRef.current = spotFlag;
  const uploadSeqRef = useRef(0);
  const selectedKey = spotFlag.serviceKey || '';
  const update = (patch) => view.set('spotFlag')({ ...latestFlagRef.current, ...patch });
  const clearFlag = () => {
    uploadSeqRef.current += 1;
    setUploading(false);
    setUploadError('');
    view.set('spotFlag')(null);
  };
  const selectService = (key) => {
    if (latestFlagRef.current?.serviceKey === key) { clearFlag(); return; }
    setUploadError('');
    update(nextSelectionPatch(latestFlagRef.current, key));
  };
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
  const observations = selectedKey === 'other' ? [] : (FIELD_FINDING_OBSERVATIONS[selectedKey] || []);
  return (
    <section className="tech-visit-choice-section" aria-label="Send an estimate">
      <div className="tech-visit-section-head">
        <h3 className="tech-visit-section-title">Send an estimate</h3>
        <span className="tech-visit-muted">Office reviews first</span>
      </div>
      <ChipGroup name="estimate services" options={availableServicesFor(view.fieldFindingContext)} selectedKey={selectedKey} onSelect={selectService} />
      <ChipGroup name="grass types" label="Grass type note (optional)" options={grassOptions} selectedKey={spotFlag.grassType || ''} onSelect={toggle('grassType')} />
      <ChipGroup name="observations" label="What you spotted (optional)" options={observations} selectedKey={spotFlag.observationKey || ''} onSelect={toggle('observationKey')} />
      {selectedKey === 'other' && (
        <p className="tech-visit-muted">Use this for work outside the list. Add a note or photo if helpful. The office reviews it and sets the price.</p>
      )}
      {selectedKey && (
        <PhotoAndNoteBlock
          spotFlag={spotFlag} uploading={uploading} uploadError={uploadError} onPhotoFile={onPhotoFile}
          onRemovePhoto={() => { uploadSeqRef.current += 1; setUploading(false); update({ photoId: '', photoUrl: '' }); }}
          onNote={(note) => update({ note })}
          onClear={clearFlag}
        />
      )}
    </section>
  );
}

export default function SendEstimateBar({ wrapUp }) {
  if (!wrapUp?.enabled || !wrapUp.view?.spotFlagEnabled) return null;
  return <EstimatePanel view={wrapUp.view} />;
}
