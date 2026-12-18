// Shared vector SVG Exclusion Work Diagram + Numbered Photo Proof Strip rendered identically
// on BOTH /estimate/:token (Glass UI) AND EstimateProposalDocument.jsx (Field PDF).
import { useEffect, useMemo, useState } from 'react';
import { FONTS } from '../../theme-brand';
import { CUSTOMER_SURFACE } from '../../theme-customer';
import { estimateInnerBox } from './cardStyles';
import { resolveApiAssetUrl } from '../../utils/apiAssetUrl';
import { spreadPins } from './roofPinSpread';
import { RUN_KINDS } from '../../lib/exclusionStudioModel';

export function hasExclusionStudio(studio) {
  return Boolean(studio && typeof studio === 'object' && ((Array.isArray(studio.runs) && studio.runs.length) || (Array.isArray(studio.pins) && studio.pins.length)));
}
const fmtFt = (ft) => `${Number.isInteger(ft) ? ft : Number(ft).toFixed(1)} ft`;
const runMidpoint = (pts) => {
  if (!pts.length) return { x: 0.5, y: 0.5 };
  const mid = Math.floor((pts.length - 1) / 2);
  const a = pts[mid]; const b = pts[Math.min(mid + 1, pts.length - 1)];
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
};
const pillStyle = (color = CUSTOMER_SURFACE.text) => ({ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '3px 10px', borderRadius: 999, fontSize: 14, fontWeight: 600, background: '#F8FAFC', border: '1px solid #E2E8F0', color, fontFamily: FONTS.body });

// 400x400 coordinate space keeps every SVG <text> >= 14px (Waves customer typography rule).
function DiagramSvg({ runs, pins, spread, blueprint = false }) {
  const strokeW = blueprint ? 8 : 10;
  return (
    <svg viewBox="0 0 400 400" role="img" aria-label={blueprint ? 'Measured exclusion work drawing' : 'Aerial exclusion work overlay'} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', display: 'block' }}>
      {blueprint ? (<><defs><pattern id="excl-grid-400" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M 40 0 L 0 0 0 40" fill="none" stroke="#E5E7EB" strokeWidth="1.2" /></pattern></defs><rect x="0" y="0" width="400" height="400" fill="url(#excl-grid-400)" /><g transform="translate(356, 38)" aria-hidden="true"><circle cx="0" cy="0" r="22" fill="#FFFFFF" stroke="#CBD5E1" strokeWidth="2.5" /><path d="M 0 -13 L 7 8 L 0 4 L -7 8 Z" fill="#1E293B" /><text x="0" y="36" textAnchor="middle" fontSize="14" fontWeight="700" fill="#475569" fontFamily={FONTS.body}>N</text></g></>) : null}
      {runs.map((run) => {
        const meta = RUN_KINDS[run.kind] || RUN_KINDS.mesh_soft;
        const ptsAttr = run.points.map((p) => `${(p.x * 400).toFixed(1)},${(p.y * 400).toFixed(1)}`).join(' ');
        const mid = runMidpoint(run.points);
        const label = fmtFt(run.feet);
        const boxW = Math.max(54, label.length * 9 + 14);
        return (
          <g key={run.id} data-testid={`exclusion-run-${run.kind}`}>
            <polyline points={ptsAttr} fill="none" stroke="#FFFFFF" strokeWidth={strokeW + 6} strokeLinecap="round" strokeLinejoin="round" opacity={blueprint ? 0.92 : 0.85} />
            <polyline points={ptsAttr} fill="none" stroke={meta.color} strokeWidth={strokeW} strokeLinecap="round" strokeLinejoin="round" />
            <rect x={mid.x * 400 - boxW / 2} y={mid.y * 400 - 13} width={boxW} height="25" rx="7" fill="#FFFFFF" stroke={meta.color} strokeWidth="2.4" />
            <text x={mid.x * 400} y={mid.y * 400 + 5} textAnchor="middle" fontSize="14" fontWeight="700" fill="#0F172A" fontFamily={FONTS.body}>{label}</text>
          </g>
        );
      })}
      {pins.map((pin, idx) => {
        const s = spread[idx] || { x: pin.x, y: pin.y, fromX: pin.x, fromY: pin.y, callout: false };
        return (
          <g key={pin.n} data-testid="exclusion-diagram-pin">
            {s.callout ? (<><line x1={s.fromX * 400} y1={s.fromY * 400} x2={s.x * 400} y2={s.y * 400} stroke="#0F172A" strokeWidth="4.5" strokeLinecap="round" /><circle cx={s.fromX * 400} cy={s.fromY * 400} r="5.5" fill="#FFFFFF" stroke="#0F172A" strokeWidth="2.5" /></>) : null}
            <circle cx={s.x * 400} cy={s.y * 400} r="15" fill="#0F172A" stroke="#FFFFFF" strokeWidth="3.5" />
            <text x={s.x * 400} y={s.y * 400 + 5} textAnchor="middle" fontSize="14" fontWeight="700" fill="#FFFFFF" fontFamily={FONTS.body}>{pin.n}</text>
          </g>
        );
      })}
    </svg>
  );
}

function ScopeSummaryPills({ runs, entryCount, noteCount }) {
  const totals = [...new Set(runs.map((r) => r.kind))].map((k) => RUN_KINDS[k]).filter(Boolean).map((k) => ({
    ...k, feet: Math.round(runs.filter((r) => r.kind === k.key).reduce((s, r) => s + Number(r.feet || 0), 0) * 10) / 10,
  }));
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
      {totals.map((k) => (<span key={k.key} style={pillStyle()}><i aria-hidden="true" style={{ width: 9, height: 9, borderRadius: 999, background: k.color, display: 'inline-block' }} />{k.shortLabel}: {fmtFt(k.feet)}</span>))}
      {entryCount > 0 ? <span style={pillStyle()}>{entryCount} confirmed entry {entryCount === 1 ? 'point' : 'points'}</span> : null}
      {noteCount > 0 ? <span style={pillStyle(CUSTOMER_SURFACE.muted)}>{noteCount} site {noteCount === 1 ? 'note' : 'notes'}</span> : null}
    </div>
  );
}

function PhotoProofStrip({ pins, isDoc, onImageError }) {
  const [failedNums, setFailedNums] = useState([]);
  const photos = pins.filter((p) => Boolean(p.photoUrl) && !failedNums.includes(p.n));
  if (!photos.length) return null;
  return (
    <div data-testid="exclusion-photo-proof-strip" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(140px, 1fr))', gap: 8, marginTop: 10 }}>
      {photos.map((p) => (
        <figure key={p.n} style={{ margin: 0, borderRadius: 8, overflow: 'hidden', border: '1px solid #E2E8F0', background: '#FFFFFF' }}>
          <img src={resolveApiAssetUrl(p.photoUrl)} alt={`${p.category === 'advisory' ? 'Site note' : 'Entry point'} #${p.n}: ${p.label}`} onError={() => { setFailedNums((prev) => (prev.includes(p.n) ? prev : [...prev, p.n])); onImageError?.(); }} style={{ width: '100%', height: isDoc ? 80 : 96, objectFit: 'cover', display: 'block' }} />
          <figcaption style={{ padding: '6px 8px', fontSize: 14, lineHeight: 1.35, color: CUSTOMER_SURFACE.body }}><strong>#{p.n}</strong> {p.label}</figcaption>
        </figure>
      ))}
    </div>
  );
}

export function pdfVisualFailureCount({ mistingLayout, mistingFailed, exclusionStudio, exclusionFailed, fieldFindingPhoto, data, fieldFindingFailed, satelliteFailed }) {
  const base = mistingLayout ? (mistingFailed ? 1 : 0) : exclusionStudio ? (exclusionFailed ? 1 : 0) : (satelliteFailed ? 1 : 0);
  const findingPhoto = fieldFindingPhoto || data?.fieldFindingPhoto;
  return base + (findingPhoto?.photoUrl && fieldFindingFailed ? 1 : 0);
}

function DiagramPanels({ showAerial, studio, address, runs, pins, spread, onAerialError }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: showAerial ? 'repeat(auto-fit, minmax(220px, 1fr))' : 'minmax(0, 420px)', gap: 10 }}>
      {showAerial ? (
        <div style={estimateInnerBox({ padding: 6 })}>
          <div style={{ fontSize: 14, fontWeight: 600, color: CUSTOMER_SURFACE.muted, marginBottom: 4 }}>Aerial view</div>
          <div style={{ position: 'relative', width: '100%', aspectRatio: '1 / 1', borderRadius: 8, overflow: 'hidden', background: '#F7F5EE' }}>
            <img src={resolveApiAssetUrl(studio.imageUrl)} alt={`Aerial exclusion plan for ${address || studio.address || 'your home'}`} onError={onAerialError} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', display: 'block' }} />
            <DiagramSvg runs={runs} pins={pins} spread={spread} />
          </div>
        </div>
      ) : null}
      <div style={estimateInnerBox({ padding: 6 })}>
        <div style={{ fontSize: 14, fontWeight: 600, color: CUSTOMER_SURFACE.muted, marginBottom: 4 }}>Measured work drawing</div>
        <div style={{ position: 'relative', width: '100%', aspectRatio: '1 / 1', borderRadius: 8, overflow: 'hidden', background: '#FCFBF8', border: '1px solid #E2E8F0' }}>
          <DiagramSvg runs={runs} pins={pins} spread={spread} blueprint />
        </div>
      </div>
    </div>
  );
}

export default function ExclusionWorkDiagram({ studio, address = '', variant = 'card', onImageError }) {
  const [aerialFailed, setAerialFailed] = useState(false);
  const shown = hasExclusionStudio(studio);
  const runs = useMemo(() => (shown && Array.isArray(studio.runs) ? studio.runs : []), [shown, studio]);
  const pins = useMemo(() => (shown && Array.isArray(studio.pins) ? studio.pins.slice().sort((a, b) => a.n - b.n) : []), [shown, studio]);
  const spread = useMemo(() => spreadPins(pins, 360), [pins]);
  useEffect(() => { if (shown && Number(studio?.photoSignFailures) > 0) onImageError?.(); }, [shown, studio?.photoSignFailures, onImageError]);
  if (!shown) return null;
  const isDoc = variant === 'document';
  const showAerial = Boolean(studio.imageUrl) && !aerialFailed;
  const entryCount = pins.filter((p) => p.category !== 'advisory').length;
  const attribution = showAerial ? (studio.imageLabel || (studio.imageYear ? `public county aerial (${studio.imageYear})` : null)) : null;
  return (
    <div data-testid={isDoc ? 'doc-exclusion-diagram' : 'exclusion-work-diagram'} className={isDoc ? 'doc-keep' : undefined}>
      <ScopeSummaryPills runs={runs} entryCount={entryCount} noteCount={pins.length - entryCount} />
      <DiagramPanels showAerial={showAerial} studio={studio} address={address} runs={runs} pins={pins} spread={spread} onAerialError={() => { setAerialFailed(true); onImageError?.(); }} />
      {pins.length > 0 ? (<ol data-testid="exclusion-diagram-pin-list" style={{ margin: '10px 0 0', paddingLeft: 20, fontSize: 14, lineHeight: 1.5, color: CUSTOMER_SURFACE.body }}>{pins.map((p) => (<li key={p.n} value={p.n}>{p.category === 'advisory' ? `Site note: ${p.label}` : p.label}</li>))}</ol>) : null}
      <PhotoProofStrip pins={pins} isDoc={isDoc} onImageError={onImageError} />
      {attribution ? <p style={{ margin: '8px 0 0', fontSize: 14, color: CUSTOMER_SURFACE.muted }}>Aerial photo: {attribution}.</p> : null}
      {studio.preview === true ? <p data-testid="exclusion-diagram-preview-note" style={{ margin: '6px 0 0', fontSize: 14, color: CUSTOMER_SURFACE.muted }}>Staff preview: the customer sees this exclusion plan after the next send.</p> : null}
    </div>
  );
}
