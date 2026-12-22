/**
 * Tech Vision "Snap-to-ID" Button (Pest / Weed / Label / Gate Code).
 * client/src/components/tech/TechSnapId.jsx
 *
 * Mounts inside TechIntelligenceBar. Fetches GET /tech/snap-id on mount and
 * renders nothing while dark (`enabled: false`). When enabled, renders a 1-tap
 * "Identify" button that opens a mobile-first inline panel (never a modal)
 * grounded in Waves' live protocols.json.
 */

import { useState, useEffect, useRef } from 'react';
import { Camera } from 'lucide-react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { fileToImagePart } from '../../utils/ibImages';
import PestPhotoForm from '../protocols/PestPhotoForm';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

const D = {
  bg: '#fafaf9',
  card: '#ffffff',
  border: '#d6d3d1',
  teal: '#1c1917',
  amber: '#854d0e',
  amberBg: '#fef9c3',
  amberBorder: '#eab308',
  text: '#1c1917',
  muted: '#57534e',
  white: '#fff',
  danger: '#991b1b',
  dangerBg: '#fef2f2',
  dangerBorder: '#fecaca',
};
const FONT = "'Roboto', system-ui, sans-serif";

const DEFAULT_MODES = [
  { id: 'auto', label: 'Auto' },
  { id: 'pest', label: 'Pest' },
  { id: 'weed_lawn', label: 'Weed / Lawn' },
  { id: 'label', label: 'Label' },
  { id: 'epa_jug', label: 'Check Jug' },
  { id: 'gate_code', label: 'Gate Code' },
];

const JUG_SERVICES = [
  ['', 'Select service site...'],
  ['lawn', 'Lawn Care'],
  ['pest', 'General Pest'],
  ['tree_shrub', 'Tree & Shrub'],
  ['rodent', 'Rodent'],
  ['termite', 'Termite'],
  ['mosquito', 'Mosquito'],
];

const JUG_GRASSES = [
  ['', 'Select grass type...'],
  ['st_augustine', 'St. Augustine'],
  ['bermuda', 'Bermuda'],
  ['zoysia', 'Zoysia'],
  ['bahia', 'Bahia'],
];

function buildAnalyzeBody({ mode, note, serviceType, grassType, part }) {
  const payload = { mode, image: { data: part.data, mediaType: part.mediaType } };
  const cleanNote = note.trim();
  if (cleanNote) payload.note = cleanNote;
  if (mode === 'epa_jug' && serviceType) {
    payload.serviceType = serviceType;
    if (serviceType === 'lawn' && grassType) payload.grassType = grassType;
  }
  return JSON.stringify(payload);
}

function JugContextSelectors({ serviceType, grassType, busy, onServiceChange, onGrassChange }) {
  const selectStyle = {
    flex: 1,
    minWidth: 130,
    padding: '8px 10px',
    background: D.card,
    border: `1px solid ${D.border}`,
    borderRadius: 4,
    color: D.text,
    fontSize: 14,
    fontFamily: FONT,
  };
  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
      <select aria-label="Service type for jug check" value={serviceType} disabled={busy} onChange={(e) => onServiceChange(e.target.value)} style={selectStyle}>
        {JUG_SERVICES.map(([val, label]) => <option key={val || 'none'} value={val}>{label}</option>)}
      </select>
      {serviceType === 'lawn' && (
        <select aria-label="Grass type for jug check" value={grassType} disabled={busy} onChange={(e) => onGrassChange(e.target.value)} style={selectStyle}>
          {JUG_GRASSES.map(([val, label]) => <option key={val || 'none'} value={val}>{label}</option>)}
        </select>
      )}
    </div>
  );
}

const CONFIDENCE_STYLE = {
  high: { label: 'High', bg: '#1c1917', color: '#ffffff', border: '#1c1917' },
  medium: { label: 'Medium', bg: '#f5f5f4', color: '#1c1917', border: '#a8a29e' },
  low: { label: 'Low', bg: '#fef9c3', color: '#854d0e', border: '#eab308' },
};

function ConfidenceBadge({ confidence }) {
  const tone = CONFIDENCE_STYLE[confidence] || CONFIDENCE_STYLE.low;
  return (
    <span style={{
      display: 'inline-block',
      padding: '2px 8px',
      borderRadius: 4,
      fontSize: 14,
      fontWeight: 500,
      background: tone.bg,
      color: tone.color,
      border: `1px solid ${tone.border}`,
      fontFamily: FONT,
    }}>
      {tone.label}
    </span>
  );
}

function ExtractedTextBox({ text, copied, onCopy }) {
  if (!text) return null;
  return (
    <div style={{
      marginTop: 10,
      padding: '8px 10px',
      background: D.card,
      border: `1px solid ${D.border}`,
      borderRadius: 4,
      fontFamily: FONT,
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, marginBottom: 4 }}>
        <span style={{ fontSize: 14, fontWeight: 500, color: D.muted }}>Extracted text</span>
        <button
          type="button"
          onClick={onCopy}
          style={{
            padding: '4px 10px',
            background: copied ? D.teal : D.bg,
            color: copied ? D.white : D.text,
            border: `1px solid ${D.border}`,
            borderRadius: 4,
            fontSize: 14,
            fontWeight: 500,
            cursor: 'pointer',
            fontFamily: FONT,
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      <div style={{
        fontSize: 15,
        fontWeight: 500,
        color: D.text,
        whiteSpace: 'pre-wrap',
        wordBreak: 'break-word',
      }}>
        {text}
      </div>
    </div>
  );
}

function formatProductRate(prod) {
  if (prod.rate && prod.sprayVolume) return `${prod.rate} (${prod.sprayVolume})`;
  return prod.rate || prod.sprayVolume || null;
}

function ProtocolCard({ protocol }) {
  if (!protocol) return null;
  const products = Array.isArray(protocol.approvedProducts) ? protocol.approvedProducts : [];
  const safetyRules = Array.isArray(protocol.safetyRules) ? protocol.safetyRules : [];
  const notes = Array.isArray(protocol.notes) ? protocol.notes : [];

  return (
    <div style={{
      marginTop: 10,
      padding: '10px 12px',
      background: D.card,
      border: `1px solid ${D.border}`,
      borderRadius: 4,
      fontFamily: FONT,
    }}>
      <div style={{ fontSize: 14, fontWeight: 600, color: D.text, marginBottom: 4 }}>
        Waves Approved Protocol: {protocol.title}
      </div>
      {products.length > 0 && (
        <div style={{ marginTop: 6 }}>
          <div style={{ fontSize: 14, fontWeight: 500, color: D.muted, marginBottom: 4 }}>Approved products</div>
          {products.map((prod, idx) => {
            const rateText = formatProductRate(prod);
            return (
              <div key={idx} style={{ fontSize: 14, lineHeight: 1.5, color: D.text, marginBottom: 4 }}>
                <span style={{ fontWeight: 500 }}>{prod.name}</span>
                {rateText ? <span> — {rateText}</span> : null}
                {prod.where ? <span style={{ color: D.muted }}> ({prod.where})</span> : null}
                {prod.limit ? (
                  <div style={{ fontSize: 14, color: D.amber, paddingLeft: 10 }}>
                    Restriction: {prod.limit}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
      {notes.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 14, fontWeight: 500, color: D.muted, marginBottom: 4 }}>Protocol notes</div>
          {notes.map((noteItem, idx) => (
            <div key={idx} style={{ fontSize: 14, lineHeight: 1.5, color: D.text, marginBottom: 2 }}>
              • {noteItem}
            </div>
          ))}
        </div>
      )}
      {safetyRules.length > 0 && (
        <div style={{ marginTop: 8 }}>
          <div style={{ fontSize: 14, fontWeight: 500, color: D.muted, marginBottom: 4 }}>Protocol safety rules</div>
          {safetyRules.map((rule, idx) => (
            <div key={idx} style={{ fontSize: 14, lineHeight: 1.5, color: D.text, marginBottom: 2 }}>
              • {rule}
            </div>
          ))}
        </div>
      )}
      <div style={{ marginTop: 8, fontSize: 14, fontWeight: 500, color: D.amber }}>
        Check physical product label before mixing
      </div>
    </div>
  );
}

function BulletList({ title, items }) {
  if (!Array.isArray(items) || !items.length) return null;
  return (
    <div style={{ marginTop: 10, fontFamily: FONT }}>
      <div style={{ fontSize: 14, fontWeight: 500, color: D.muted, marginBottom: 4 }}>{title}</div>
      {items.map((item, idx) => (
        <div key={idx} style={{ fontSize: 14, lineHeight: 1.55, color: D.text, marginBottom: 2 }}>
          • {item}
        </div>
      ))}
    </div>
  );
}

// Photo ID never stores a photo. The owner may save this one as an example in the Pest ID list, on purpose, for a pest or a lawn finding only.
function SaveExample({ result }) {
  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState(false);
  if (!['pest', 'weed_lawn'].includes(result.category)) return null;
  if (saved) return <p role="status" style={{ fontSize: 14 }}>Saved. Approve it in Schedule, Protocols, Pest ID photos.</p>;
  return (
    <>
      <button type="button" className="tf-button tf-btn-outline" style={{ marginTop: 12, width: '100%' }} onClick={() => setOpen(true)}>Save as example</button>
      {open && <PestPhotoForm file={result.photo} name={result.name} onClose={() => setOpen(false)} onSaved={() => { setOpen(false); setSaved(true); }} />}
    </>
  );
}

function SnapResultCard({ result, previewUrl, copied, onCopy, onSnapAnother, onClose, saveExample }) {
  return (
    <div aria-live="polite" style={{ fontFamily: FONT }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
        {previewUrl && (
          <img
            src={previewUrl}
            alt={result.name || 'Snapped photo'}
            style={{
              width: 64,
              height: 64,
              objectFit: 'cover',
              borderRadius: 4,
              border: `1px solid ${D.border}`,
              flexShrink: 0,
            }}
          />
        )}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
            <span style={{ fontSize: 15, fontWeight: 600, color: D.text }}>{result.name}</span>
            <ConfidenceBadge confidence={result.confidence} />
          </div>
          {result.scientificName && <div style={{ fontSize: 14, fontStyle: 'italic', color: D.muted, marginTop: 2 }}>{result.scientificName}</div>}
        </div>
      </div>

      {result.needsConfirmation && (
        <div role="status" style={{
          marginTop: 10,
          padding: '8px 10px',
          background: D.amberBg,
          border: `1px solid ${D.amberBorder}`,
          borderRadius: 4,
          fontSize: 14,
          fontWeight: 500,
          color: D.amber,
        }}>
          Needs Adam&apos;s look — confirm before treating or quoting.
        </div>
      )}

      {result.summary && (
        <div style={{ marginTop: 8, fontSize: 14, lineHeight: 1.55, color: D.text }}>
          {result.summary}
        </div>
      )}

      <ExtractedTextBox text={result.extractedText} copied={copied} onCopy={onCopy} />
      <ProtocolCard protocol={result.protocol} />
      <BulletList title="Field guidance" items={result.fieldGuidance} />
      <BulletList title="Safety notes" items={result.safetyNotes} />
      {saveExample}

      <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
        <button
          type="button"
          onClick={onSnapAnother}
          style={{
            flex: 1,
            padding: '8px 12px',
            background: D.teal,
            color: D.white,
            border: 'none',
            borderRadius: 4,
            fontSize: 14,
            fontWeight: 500,
            cursor: 'pointer',
            fontFamily: FONT,
          }}
        >
          Snap another
        </button>
        <button
          type="button"
          onClick={onClose}
          style={{
            padding: '8px 12px',
            background: 'transparent',
            color: D.muted,
            border: `1px solid ${D.border}`,
            borderRadius: 4,
            fontSize: 14,
            fontWeight: 500,
            cursor: 'pointer',
            fontFamily: FONT,
          }}
        >
          Close
        </button>
      </div>
    </div>
  );
}

export function snapFetch(path, options = {}) {
  const token = getAdminAuthToken();
  return fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...options,
  }).then(async r => {
    if (!r.ok) {
      const body = await r.json().catch(() => ({}));
      throw new Error(body.message || body.error || `HTTP ${r.status}`);
    }
    return r.json();
  });
}

export default function TechSnapId({ techFetch = snapFetch }) {
  const [enabled, setEnabled] = useState(false);
  const [modes, setModes] = useState(DEFAULT_MODES);
  const [open, setOpen] = useState(false);
  const [mode, setMode] = useState('auto');
  const [jugCtx, setJugCtx] = useState({ serviceType: '', grassType: '' });
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [previewUrl, setPreviewUrl] = useState(null);
  const [result, setResult] = useState(null);
  const [canSaveExample, setCanSaveExample] = useState(false);
  const [copied, setCopied] = useState(false);

  const fileInputRef = useRef(null);
  const copyTimerRef = useRef(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    let alive = true;
    techFetch('/tech/snap-id')
      .then((d) => {
        if (!alive) return;
        setEnabled(Boolean(d?.enabled));
        setCanSaveExample(Boolean(d?.canSaveExample));
        if (Array.isArray(d?.modes) && d.modes.length) {
          setModes(d.modes);
        }
      })
      .catch(() => { if (alive) setEnabled(false); });
    return () => {
      alive = false;
      requestSeqRef.current += 1;
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    };
  }, [techFetch]);

  const clearResultState = () => {
    setResult(null);
    setPreviewUrl(null);
    setError(null);
    setCopied(false);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  };

  const handleClose = () => {
    requestSeqRef.current += 1;
    setBusy(false);
    clearResultState();
    setNote('');
    setJugCtx({ serviceType: '', grassType: '' });
    setOpen(false);
  };

  const handleCopy = async () => {
    if (!result?.extractedText) return;
    try {
      await navigator.clipboard.writeText(result.extractedText);
      setCopied(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setError('Could not copy automatically. Select and copy the text above.');
    }
  };

  const handleFileSelected = async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || busy) return;

    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    clearResultState();
    setBusy(true);
    try {
      const part = await fileToImagePart(file);
      if (requestSeqRef.current !== seq) return;
      setPreviewUrl(part.previewUrl);
      const data = await techFetch('/tech/snap-id/analyze', {
        method: 'POST',
        body: buildAnalyzeBody({ mode, note, serviceType: jugCtx.serviceType, grassType: jugCtx.grassType, part }),
      });
      if (requestSeqRef.current !== seq) return;
      setResult(data.result ? { ...data.result, photo: file } : null);
    } catch (err) {
      if (requestSeqRef.current !== seq) return;
      setError(err?.message || 'Could not analyze that photo. Try again.');
    } finally {
      if (requestSeqRef.current === seq) setBusy(false);
    }
  };

  if (!enabled) return null;

  return (
    <div style={{ padding: '0 12px 10px', fontFamily: FONT }}>
      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="tf-button"
        >
          <Camera aria-hidden="true" />
          <span>Identify</span>
        </button>
      ) : (
        <div style={{
          border: `1px solid ${D.border}`,
          borderRadius: 4,
          background: D.bg,
          padding: '10px 12px',
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 600, color: D.text }}>📷 Identify photo</span>
            <button
              type="button"
              onClick={handleClose}
              aria-label="Close photo identifier"
              style={{
                padding: '4px 8px',
                background: 'transparent',
                border: `1px solid ${D.border}`,
                borderRadius: 4,
                color: D.muted,
                fontSize: 14,
                fontWeight: 500,
                cursor: 'pointer',
                fontFamily: FONT,
              }}
            >
              ✕
            </button>
          </div>

          {!result ? (
            <>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }} role="group" aria-label="Identification mode">
                {modes.map((m) => {
                  const active = m.id === mode;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setMode(m.id)}
                      disabled={busy}
                      style={{
                        padding: '6px 10px',
                        borderRadius: 4,
                        border: `1px solid ${active ? D.teal : D.border}`,
                        background: active ? D.teal : D.card,
                        color: active ? D.white : D.text,
                        fontSize: 14,
                        fontWeight: 500,
                        cursor: busy ? 'not-allowed' : 'pointer',
                        fontFamily: FONT,
                      }}
                    >
                      {m.label}
                    </button>
                  );
                })}
              </div>

              {mode === 'epa_jug' && <JugContextSelectors serviceType={jugCtx.serviceType} grassType={jugCtx.grassType} busy={busy} onServiceChange={(s) => setJugCtx({ serviceType: s, grassType: s === 'lawn' ? jugCtx.grassType : '' })} onGrassChange={(g) => setJugCtx((p) => ({ ...p, grassType: g }))} />}
              <input type="text" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} disabled={busy} aria-label="Optional photo note" placeholder="e.g. found under kitchen sink" style={{ width: '100%', padding: '8px 10px', background: D.card, border: `1px solid ${D.border}`, borderRadius: 4, color: D.text, fontSize: 14, fontFamily: FONT, boxSizing: 'border-box', marginBottom: 8 }} />

              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                aria-label="Choose photo to identify"
                style={{ display: 'none' }}
                onChange={handleFileSelected}
              />

              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                disabled={busy}
                style={{
                  width: '100%',
                  padding: '10px 12px',
                  background: D.teal,
                  color: D.white,
                  border: 'none',
                  borderRadius: 4,
                  fontSize: 14,
                  fontWeight: 500,
                  cursor: busy ? 'not-allowed' : 'pointer',
                  opacity: busy ? 0.65 : 1,
                  fontFamily: FONT,
                }}
              >
                {busy ? 'Analyzing photo...' : '📷 Take or Choose Photo'}
              </button>
            </>
          ) : (
            <SnapResultCard
              result={result}
              previewUrl={previewUrl}
              copied={copied}
              onCopy={handleCopy}
              onSnapAnother={clearResultState}
              onClose={handleClose}
              saveExample={canSaveExample && <SaveExample result={result} />}
            />
          )}

          {error && (
            <div
              role="alert"
              style={{
                marginTop: 8,
                padding: '8px 10px',
                background: D.dangerBg,
                border: `1px solid ${D.dangerBorder}`,
                borderRadius: 4,
                color: D.danger,
                fontSize: 14,
              }}
            >
              {error}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
