// Arrival-first pre-spray lawn photo AI check inside VisitBriefPanel.
// Tech portal style rule: inline styles with --tfx-* tokens, no Tailwind,
// no components/ui, and all visible text >= 14px.
import { useEffect, useRef, useState } from 'react';
import { Camera } from 'lucide-react';
import {
  readLawnAssessmentPhoto,
  uploadOriginalPhotosInBackground,
} from '../lawn/LawnAssessmentCompletionBlock';

const PHOTO_CAP = 3;
const SLOTS = [
  { key: 'front', label: 'Front', max: 1 },
  { key: 'close_up', label: 'Close-up', max: 1 },
  { key: 'trouble', label: 'Problem spot', max: 2 },
];
const DARK = {
  card: 'var(--tfx-card, #ffffff)',
  border: 'var(--tfx-border, #d6d3d1)',
  amber: 'var(--tfx-amber, #854d0e)',
  red: 'var(--tfx-red, #a32d2d)',
  text: 'var(--tfx-text, #1c1917)',
  muted: 'var(--tfx-muted, #57534e)',
  accent: 'var(--tfx-accent, #1c1917)',
  onAccent: 'var(--tfx-on-accent, #ffffff)',
};
const S = {
  card: { marginTop: 8, padding: 10, borderRadius: 10, border: `1px solid ${DARK.border}`, background: DARK.card, color: DARK.text, fontSize: 14, lineHeight: 1.4 },
  row: { margin: '6px 0 0', fontSize: 14, lineHeight: 1.4, color: DARK.text },
  muted: { margin: '4px 0 0', fontSize: 14, lineHeight: 1.4, color: DARK.muted },
  hdr: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
  wrap: { display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  thumb: { width: 76, height: 56, objectFit: 'cover', borderRadius: 8, border: `1px solid ${DARK.border}`, display: 'block' },
  rm: { position: 'absolute', top: -6, right: -6, width: 24, height: 24, borderRadius: 999, border: 'none', background: DARK.accent, color: DARK.onAccent, fontSize: 14, lineHeight: 1, cursor: 'pointer' },
};

const slotLabel = (zone) => SLOTS.find((s) => s.key === zone)?.label || 'Photo';
const modelLabel = (brief) => (!brief?.model ? '' : (brief.fallbackUsed ? `${brief.model} fallback` : brief.model));

function slotAtCap(photos, slotKey) {
  const meta = SLOTS.find((s) => s.key === slotKey);
  if (!meta) return false;
  return photos.filter((p) => p.zone === slotKey).length >= meta.max;
}

function appendPhotoBatch(prev, readList, slot) {
  const next = [...prev];
  for (const item of readList) {
    if (next.length >= PHOTO_CAP) break;
    next.push({ ...item, zone: slot && !slotAtCap(next, slot) ? slot : null });
  }
  return next;
}

function buildFallbackBrief(response, photoCount) {
  const va = response?.visitAssessment || {};
  const available = response?.aiAvailable !== false && va.status === 'complete';
  const rawSummary = va.observations ?? response?.assessment?.observations ?? '';
  return {
    assessmentId: response?.assessment?.id ?? null,
    status: available ? 'complete' : 'unavailable',
    model: va.model ?? null,
    fallbackUsed: Boolean(va.fallbackUsed),
    photoCount,
    needsCloseup: false,
    summary: String(rawSummary).trim(),
    findings: [],
    signals: [],
    handChecks: [],
  };
}

async function submitPreSprayAssessment({ request, customerId, serviceId, captured }) {
  const response = await request('/admin/lawn-assessment/assess', {
    method: 'POST',
    body: JSON.stringify({
      customerId,
      serviceId,
      preSpray: true,
      photos: captured.map((p) => ({
        data: String(p.data || '').split(',')[1] || '',
        mimeType: p.mimeType || 'image/jpeg',
        ...(p.zone ? { zone: p.zone } : {}),
        ...(p.captureExif ? { captureExif: p.captureExif } : {}),
      })),
    }),
  });
  if (response?.success === false || !response?.assessment?.id) {
    throw new Error(response?.message || 'Photo check failed. Retake photos and try again.');
  }
  void uploadOriginalPhotosInBackground(response.photoIds, captured);
  return response.preSprayPhotoBrief || buildFallbackBrief(response, captured.length);
}

async function readPickedPhotos(files, currentCount) {
  const picked = files.slice(0, Math.max(0, PHOTO_CAP - currentCount));
  if (!picked.length) return { error: `Up to ${PHOTO_CAP} photos per check.`, items: [] };
  const items = [];
  for (const file of picked) items.push(await readLawnAssessmentPhoto(file));
  return { error: '', items };
}

function UnavailableBriefDisplay({ brief, canRetake, onRetake }) {
  const note = brief.summary || 'Photo AI could not analyze these photos — inspect the turf by hand before mixing.';
  return (
    <div data-testid="lawn-prespray-photo-unavailable" style={S.card}>
      <div style={S.hdr}>
        <strong style={{ fontSize: 14, color: DARK.amber }}>Photo AI unavailable</strong>
        <span style={{ fontSize: 14, color: DARK.muted }}>Photos saved for closeout</span>
      </div>
      <p style={{ ...S.row, paddingLeft: 10, borderLeft: `3px solid ${DARK.amber}` }}>{note}</p>
      {canRetake && (
        <div style={{ marginTop: 8 }}>
          <button type="button" className="tf-button" onClick={onRetake} style={{ fontSize: 14, padding: '6px 10px' }}>
            Retry photo check
          </button>
        </div>
      )}
    </div>
  );
}

function PhotoBriefDisplay({ brief, canRetake, onRetake }) {
  if (brief.status === 'unavailable') return <UnavailableBriefDisplay brief={brief} canRetake={canRetake} onRetake={onRetake} />;
  const model = modelLabel(brief);
  const signals = Array.isArray(brief.signals) ? brief.signals : [];
  const findings = Array.isArray(brief.findings) ? brief.findings : [];
  const handChecks = Array.isArray(brief.handChecks) ? brief.handChecks : [];
  return (
    <div data-testid="lawn-prespray-photo-brief" style={S.card}>
      <div style={S.hdr}>
        <strong style={{ fontSize: 14 }}>Photo AI brief</strong>
        <span style={{ fontSize: 14, color: DARK.muted }}>Saved for closeout{model ? ` · ${model}` : ''}</span>
      </div>
      {brief.needsCloseup && (
        <p data-testid="lawn-prespray-photo-closeup-hint" style={{ ...S.row, paddingLeft: 10, borderLeft: `3px solid ${DARK.amber}` }}>
          Wide shots only — take a 1–2 ft blade close-up before mixing curative spray.
        </p>
      )}
      {signals.map((sig) => (
        <p key={sig.code || sig.label} data-testid={sig.code ? `lawn-prespray-signal-${sig.code}` : 'lawn-prespray-signal'} style={{ ...S.row, paddingLeft: 10, borderLeft: `3px solid ${sig.severity === 'warn' ? DARK.amber : DARK.border}` }}>
          <strong>{sig.label}</strong>{sig.evidence ? ` — ${sig.evidence}` : ''}
        </p>
      ))}
      {findings.length > 0 && findings.map((f, idx) => (
        <p key={`${f.label || f.name}-${idx}`} style={S.row}>
          • {f.label || f.name}{f.confidence && f.confidence !== 'unknown' ? ` (${f.confidence})` : ''}
        </p>
      ))}
      {handChecks.length > 0 && (
        <div data-testid="lawn-prespray-hand-checks" style={{ marginTop: 8 }}>
          <p style={{ ...S.row, fontWeight: 600 }}>Check before spraying</p>
          {handChecks.map((check, idx) => <p key={idx} style={S.row}>• {check}</p>)}
        </div>
      )}
      {brief.summary && <p style={S.muted}>{brief.summary}</p>}
      {canRetake && (
        <div style={{ marginTop: 8 }}>
          <button type="button" className="tf-button" onClick={onRetake} style={{ fontSize: 14, padding: '6px 10px' }}>
            Retake photos
          </button>
        </div>
      )}
    </div>
  );
}

function PhotoUploaderPanel({ photos, reading, analyzing, error, fileRef, onCancel, onSlot, onFiles, onRemove, onSubmit }) {
  const submitDisabled = analyzing || reading || !photos.length;
  return (
    <div data-testid="lawn-prespray-photo-uploader" style={S.card}>
      <div style={S.hdr}>
        <strong style={{ fontSize: 14 }}>Pre-spray photo check</strong>
        <button type="button" disabled={analyzing} onClick={onCancel} style={{ background: 'transparent', border: 'none', color: DARK.muted, fontSize: 14, cursor: 'pointer', padding: '2px 4px' }}>
          Cancel
        </button>
      </div>
      <p style={S.muted}>Add 1–3 arrival photos (include a 1–2 ft close-up on any bad spot). Saved for closeout.</p>
      <input ref={fileRef} type="file" aria-label="Add arrival lawn photos" accept="image/*" multiple onChange={onFiles} style={{ display: 'none' }} />
      <div style={S.wrap}>
        {SLOTS.map((slot) => {
          const hasSlot = photos.some((p) => p.zone === slot.key);
          const disabled = analyzing || reading || photos.length >= PHOTO_CAP || slotAtCap(photos, slot.key);
          return (
            <button key={slot.key} type="button" className="tf-button" disabled={disabled} onClick={() => onSlot(slot.key)} style={{ flex: '1 1 auto', fontSize: 14 }}>
              {slot.label}{hasSlot ? ' ✓' : ''}
            </button>
          );
        })}
      </div>
      {photos.length > 0 && (
        <div style={{ ...S.wrap, marginTop: 10 }}>
          {photos.map((photo, idx) => (
            <div key={`${photo.name}-${idx}`} style={{ position: 'relative', width: 76 }}>
              <img src={photo.preview} alt="" style={S.thumb} />
              <button type="button" disabled={analyzing} aria-label={`Remove arrival photo ${idx + 1}`} onClick={() => onRemove(idx)} style={S.rm}>×</button>
              <div style={{ fontSize: 14, color: DARK.muted, marginTop: 2, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{slotLabel(photo.zone)}</div>
            </div>
          ))}
        </div>
      )}
      <button
        type="button"
        disabled={submitDisabled}
        data-testid="lawn-prespray-photo-submit"
        onClick={onSubmit}
        style={{ width: '100%', marginTop: 10, padding: '10px 14px', borderRadius: 999, border: 'none', background: DARK.accent, color: DARK.onAccent, fontSize: 14, fontWeight: 600, cursor: submitDisabled ? 'not-allowed' : 'pointer', opacity: submitDisabled ? 0.55 : 1 }}
      >
        {analyzing ? 'Checking photos with AI…' : `Analyze before spraying (${photos.length}/${PHOTO_CAP})`}
      </button>
      {error && <p role="alert" style={{ ...S.row, color: DARK.red }}>{error}</p>}
    </div>
  );
}

function renderCollapsedButton(onOpen) {
  return (
    <div style={{ marginTop: 8 }}>
      <button type="button" className="tf-button" data-testid="lawn-prespray-photo-open" onClick={onOpen} style={{ width: '100%', justifyContent: 'center', fontSize: 14 }}>
        <Camera aria-hidden="true" />
        Pre-spray photo check (AI)
      </button>
    </div>
  );
}

function resolveIds(service) {
  return {
    serviceId: service?.id ?? null,
    customerId: service?.customerId ?? service?.customer_id ?? null,
  };
}

export default function LawnPreSprayPhotoCard({ service, request = null, initialBrief = null, onBusyChange = null, onAssessed = null }) {
  const { serviceId, customerId } = resolveIds(service);
  const [brief, setBrief] = useState(initialBrief);
  const [open, setOpen] = useState(false);
  const [photos, setPhotos] = useState([]);
  const [reading, setReading] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef(null);
  const pendingSlotRef = useRef(null);
  const onBusyRef = useRef(onBusyChange);
  onBusyRef.current = onBusyChange;

  const initialBriefId = initialBrief?.assessmentId;
  useEffect(() => { setBrief(initialBrief); setOpen(false); setPhotos([]); setError(''); }, [serviceId, initialBriefId]);
  useEffect(() => { onBusyRef.current?.(analyzing); }, [analyzing]);
  useEffect(() => () => { onBusyRef.current?.(false); }, []);

  const canUpload = Boolean(request && serviceId && customerId);
  if (!brief && !canUpload) return null;

  async function handleFiles(event) {
    const files = Array.from(event.target.files ?? []);
    const slot = pendingSlotRef.current;
    pendingSlotRef.current = null;
    if (!files.length) return;
    setReading(true);
    setError('');
    try {
      const { error: msg, items } = await readPickedPhotos(files, photos.length);
      setError(msg);
      if (items.length) setPhotos((prev) => appendPhotoBatch(prev, items, slot));
    } catch (err) {
      setError(err?.message ?? 'Could not read photo.');
    } finally {
      setReading(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  }

  async function analyzePhotos() {
    if ([!canUpload, !photos.length, analyzing, reading].some(Boolean)) return;
    setAnalyzing(true);
    setError('');
    try {
      const nextBrief = await submitPreSprayAssessment({ request, customerId, serviceId, captured: photos });
      setBrief(nextBrief);
      setPhotos([]);
      setOpen(false);
      onAssessed?.(nextBrief);
    } catch (err) {
      setError(err?.message ?? 'Photo check failed. Try again.');
    } finally {
      setAnalyzing(false);
    }
  }

  const openPicker = () => { setOpen(true); setError(''); };
  if (brief && !open) return <PhotoBriefDisplay brief={brief} canRetake={canUpload} onRetake={openPicker} />;
  if (!open) return renderCollapsedButton(openPicker);
  return (
    <PhotoUploaderPanel
      photos={photos} reading={reading} analyzing={analyzing} error={error} fileRef={fileRef}
      onCancel={() => { setOpen(false); setError(''); }}
      onSlot={(slotKey) => { pendingSlotRef.current = slotKey; fileRef.current?.click(); }}
      onFiles={handleFiles}
      onRemove={(idx) => setPhotos((prev) => prev.filter((_, i) => i !== idx))}
      onSubmit={analyzePhotos}
    />
  );
}
