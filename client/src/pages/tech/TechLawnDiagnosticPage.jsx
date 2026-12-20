// client/src/pages/tech/TechLawnDiagnosticPage.jsx
//
// Lawn Diagnostic capture and review in the Field Ops workspace.
//
// Flow: capture photos -> AI diagnosis (analyze) -> review ->
//       save internally / send prospect report / save as lead.
//
// Endpoints (all staff-auth via techRequest):
//   POST /api/tech/lawn-diagnostic/analyze   (no persistence; tech's eyes)
//   POST /api/tech/lawn-diagnostic           (persist a draft)
//   POST /api/tech/lawn-diagnostic/:id/send  (contact-gated token + link)
//   POST /api/tech/lawn-diagnostic/:id/lead  (optional save as lead)

import { useState, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { getAdminAuthToken } from '../../lib/adminAuth';
import {
  SERVICE_PHOTO_PRESET,
  encodeJpegDataUrl,
  isAnimatedImage,
  isCompressibleImage,
} from '../../utils/imageCompression';
import { useTechBasePath } from '../../components/tech/techBasePath';

const API = import.meta.env.VITE_API_URL || '';
const MAX_PHOTOS = 5;

const MODE_LABEL = {
  standard: 'Standard', conservative: 'Conservative', label_limited: 'Label-limited', minimal: 'Minimal',
};

async function techRequest(path, options = {}) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API}/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(options.headers || {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('Could not read photo'));
    reader.readAsDataURL(file);
  });
}

// Downscale phone photos sequentially via Waves' shared EXIF-aware canvas
// pipeline (imageCompression.js) so multi-photo camera captures stay light on
// mobile RAM and LTE uploads. Falls back to the raw data URL on decode error.
async function encodeDiagnosticPhotoDataUrl(file) {
  if (isCompressibleImage(file) && !(await isAnimatedImage(file))) {
    const encoded = await encodeJpegDataUrl(file, {
      maxEdge: SERVICE_PHOTO_PRESET.maxEdge,
      quality: SERVICE_PHOTO_PRESET.quality,
    });
    if (encoded) return encoded;
  }
  return fileToDataUrl(file);
}

function mimeFromDataUrl(dataUrl, fallback = 'image/jpeg') {
  const m = /^data:([^;,]+)[;,]/.exec(String(dataUrl || ''));
  return m ? m[1] : fallback;
}

function DiagnosticPhotos({ photos, fileRef, onAdd, onRemove }) {
  return (
    <section className="tf-card tf-card-main">
      <h2 className="tf-lawn-section-title">Photos ({photos.length}/{MAX_PHOTOS})</h2>
      {photos.length ? (
        <div className="tf-lawn-photos">
          {photos.map((p) => (
            <div key={p.id} className="tf-lawn-photo">
              <img src={p.dataUrl} alt="lawn" className="tf-lawn-photo-img" />
              <button type="button" onClick={() => onRemove(p.id)} aria-label="Remove photo" className="tf-lawn-photo-remove">
                <span aria-hidden="true">×</span>
              </button>
            </div>
          ))}
        </div>
      ) : null}
      <input ref={fileRef} type="file" accept="image/*" capture="environment" multiple onChange={(e) => onAdd(e.target.files)} style={{ display: 'none' }} />
      {photos.length < MAX_PHOTOS ? (
        <button type="button" onClick={() => fileRef.current?.click()} className="tf-button tf-btn-outline tf-lawn-add">+ Add photo</button>
      ) : null}
    </section>
  );
}

function DiagnosisCard({ analysis, releaseMode, findings }) {
  return (
    <section className="tf-card tf-card-main">
      <div className="tf-lawn-diag-head">
        <h2>Diagnosis</h2>
        {releaseMode ? (
          <span className="tf-tag">{MODE_LABEL[releaseMode] || releaseMode}</span>
        ) : null}
      </div>
      {analysis.customer_summary ? <p className="tf-lawn-summary">{analysis.customer_summary}</p> : null}
      {findings.length ? (
        <div className="tf-lawn-findings">
          {findings.map((f, i) => (
            <div key={`${f.name}-${i}`} className="tf-lawn-finding" data-severity={f.severity}>
              <div className="tf-lawn-finding-head">
                <strong className="tf-lawn-finding-name">{f.name}</strong>
                <span className="tf-muted">{f.confidence}</span>
              </div>
              {f.customer_wording ? <p className="tf-muted">{f.customer_wording}</p> : null}
              {f.confirmation_step ? <p className="tf-lawn-confirm">Confirm: {f.confirmation_step}</p> : null}
            </div>
          ))}
        </div>
      ) : (
        <p className="tf-muted">No defensible finding from these photos — capture clearer or closer shots for a diagnosis you can send.</p>
      )}
      {analysis.watering?.customer_sequence ? (
        <div className="tf-lawn-watering">
          <div className="tf-lawn-eyebrow">Watering</div>
          <p>{analysis.watering.customer_sequence}</p>
        </div>
      ) : null}
    </section>
  );
}

export default function TechLawnDiagnosticPage() {
  const navigate = useNavigate();
  const techBase = useTechBasePath();
  const [searchParams] = useSearchParams();
  const visit = searchParams.get('visit');
  const [photos, setPhotos] = useState([]); // { id, dataUrl, base64, mimeType }
  const [contact, setContact] = useState({ name: '', email: '', phone: '' });
  const [address, setAddress] = useState({ line1: '', city: '', state: '', zip: '' });
  const [showProspect, setShowProspect] = useState(false);
  const [analysis, setAnalysis] = useState(null); // reportContract
  const [meta, setMeta] = useState({ releaseMode: null, findingsSource: null, provenance: null, diagnosisRunId: null });
  const [diagnosticId, setDiagnosticId] = useState(null);
  const [sendResult, setSendResult] = useState(null);
  const [leadId, setLeadId] = useState(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileRef = useRef(null);

  const findings = analysis?.diagnosis?.findings || [];
  // Gate on having an analyzed report, NOT on findings — a minimal (no-diagnosis)
  // report is still a valid, sendable service summary (the no-block path).
  const reportDisabled = !!busy || !analysis;

  const addPhotos = async (fileList) => {
    setError('');
    const files = Array.from(fileList || []).slice(0, MAX_PHOTOS - photos.length);
    try {
      // Sequential decode/encode so 5 full-size phone photos never spike mobile RAM concurrently.
      const added = [];
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const dataUrl = await encodeDiagnosticPhotoDataUrl(file);
        added.push({
          id: `${Date.now()}-${i}`,
          dataUrl,
          base64: dataUrl.split(',')[1] || '',
          mimeType: mimeFromDataUrl(dataUrl, file.type || 'image/jpeg'),
        });
      }
      setPhotos((p) => [...p, ...added].slice(0, MAX_PHOTOS));
    } catch (err) {
      setError(err.message);
    }
    if (fileRef.current) fileRef.current.value = '';
  };

  const cleanContact = () => {
    const out = {};
    if (contact.name.trim()) out.name = contact.name.trim();
    if (contact.email.trim()) out.email = contact.email.trim();
    if (contact.phone.trim()) out.phone = contact.phone.trim();
    return Object.keys(out).length ? out : null;
  };
  const cleanAddress = () => {
    const out = {};
    ['line1', 'city', 'state', 'zip'].forEach((k) => { if (address[k].trim()) out[k] = address[k].trim(); });
    return Object.keys(out).length ? out : null;
  };

  const analyze = async () => {
    if (!photos.length) { setError('Add at least one photo first.'); return; }
    setBusy('analyze'); setError(''); setNotice('');
    try {
      const data = await techRequest('/tech/lawn-diagnostic/analyze', {
        method: 'POST',
        body: JSON.stringify({ photos: photos.map((p) => ({ data: p.base64, mimeType: p.mimeType })) }),
      });
      setAnalysis(data.reportContract || null);
      setMeta({ releaseMode: data.releaseMode || null, findingsSource: data.findingsSource || null, provenance: data.provenance || null, diagnosisRunId: data.diagnosisRunId || null });
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const ensurePersisted = async (mode) => {
    if (diagnosticId) return diagnosticId;
    // Send the same inputs the analyze step used so the server rebuilds the SAME
    // contract. Without photo metadata the persist route sees zero photos and
    // classifies the report 'minimal', wiping the diagnosis the tech just saw.
    // Carry the analyzed photo quality so the server rebuild doesn't default photos to
    // 'poor' → minimal → wipe the diagnosis the tech just reviewed.
    const reviewedQuality = analysis?.input_assessment?.photo_quality || 'limited';
    const reviewedLimitations = analysis?.input_assessment?.photo_limitations || [];
    const data = await techRequest('/tech/lawn-diagnostic', {
      method: 'POST',
      body: JSON.stringify({
        mode,
        findings,
        photos: photos.map((p) => ({ photo_id: p.id, quality: reviewedQuality, limitations: reviewedLimitations })),
        appliedProducts: [],
        compliance: {},
        // Carries server-issued run id → persist can restore the challenge-reviewed GPT-5.5 summary.
        diagnosisRunId: meta?.diagnosisRunId || null,
        contact: cleanContact(),
        address: cleanAddress(),
      }),
    });
    setDiagnosticId(data.id);
    return data.id;
  };

  const saveInternal = async () => {
    setBusy('save'); setError(''); setNotice('');
    try { await ensurePersisted('internal'); setNotice('Saved to your diagnostics.'); }
    catch (err) { setError(err.message); }
    finally { setBusy(''); }
  };

  const sendReport = async () => {
    setBusy('send'); setError(''); setNotice('');
    try {
      const id = await ensurePersisted('prospect');
      const data = await techRequest(`/tech/lawn-diagnostic/${id}/send`, {
        method: 'POST',
        body: JSON.stringify({ contact: cleanContact(), address: cleanAddress() }),
      });
      const url = `${window.location.origin}${data.url || `/lawn-report/${data.token}`}`;
      setSendResult({ url, expiresAt: data.expiresAt });
    } catch (err) {
      setError(err.message);
    } finally { setBusy(''); }
  };

  const saveAsLead = async () => {
    setBusy('lead'); setError(''); setNotice('');
    try {
      const id = await ensurePersisted(cleanContact() || cleanAddress() ? 'prospect' : 'internal');
      const data = await techRequest(`/tech/lawn-diagnostic/${id}/lead`, {
        method: 'POST',
        body: JSON.stringify({ contact: cleanContact(), address: cleanAddress() }),
      });
      setLeadId(data.leadId || null);
      setNotice('Saved as a lead in the pipeline.');
    } catch (err) {
      setError(err.message);
    } finally { setBusy(''); }
  };

  const reset = () => {
    setPhotos([]); setContact({ name: '', email: '', phone: '' }); setAddress({ line1: '', city: '', state: '', zip: '' });
    setShowProspect(false); setAnalysis(null); setMeta({ releaseMode: null, findingsSource: null, provenance: null, diagnosisRunId: null });
    setDiagnosticId(null); setSendResult(null); setLeadId(null); setError(''); setNotice('');
  };

  const copyLink = async () => {
    try { await navigator.clipboard.writeText(sendResult.url); setNotice('Link copied.'); }
    catch { setNotice('Copy failed — long-press the link to copy.'); }
  };

  // Shared prospect contact/address inputs. Rendered in capture (collapsible) AND on
  // the review step, so a tech who analyzed before filling contact details can still
  // enter them inline before sending instead of dead-ending on the send 422.
  const prospectInputs = (
    <div className="tf-lawn-fields">
      <input className="tf-input" aria-label="Name" placeholder="Name" value={contact.name} onChange={(e) => setContact({ ...contact, name: e.target.value })} />
      <input className="tf-input" aria-label="Email" placeholder="Email" type="email" value={contact.email} onChange={(e) => setContact({ ...contact, email: e.target.value })} />
      <input className="tf-input" aria-label="Phone" placeholder="Phone" type="tel" inputMode="tel" value={contact.phone} onChange={(e) => setContact({ ...contact, phone: e.target.value })} />
      <input className="tf-input" aria-label="Street address" placeholder="Street address" value={address.line1} onChange={(e) => setAddress({ ...address, line1: e.target.value })} />
      <div className="tf-lawn-city-row">
        <input className="tf-input" aria-label="City" placeholder="City" value={address.city} onChange={(e) => setAddress({ ...address, city: e.target.value })} />
        <input className="tf-input" aria-label="State" placeholder="State" value={address.state} onChange={(e) => setAddress({ ...address, state: e.target.value })} />
        <input className="tf-input" aria-label="ZIP" placeholder="ZIP" inputMode="numeric" maxLength={10} value={address.zip} onChange={(e) => setAddress({ ...address, zip: e.target.value })} />
      </div>
    </div>
  );

  return (
    <div className="tf-page tf-lawn-page">
      <div className="tf-page-heading">
        <h1>Lawn Diagnostic</h1>
        <button type="button" className="tf-button"
          onClick={() => navigate(visit ? `${techBase}?visit=${encodeURIComponent(visit)}` : techBase)}>
          ← Back
        </button>
      </div>

      {error ? <div role="alert" className="tf-alert tf-error">{error}</div> : null}
      {notice ? <div role="status" className="tf-alert tf-signoff-ok">{notice}</div> : null}

      {!analysis ? (
        <div className="tf-stack">
          <DiagnosticPhotos photos={photos} fileRef={fileRef} onAdd={addPhotos}
            onRemove={id => setPhotos(arr => arr.filter(photo => photo.id !== id))} />

          <section className="tf-card tf-card-main">
            <button type="button" className="tf-button tf-ghost tf-lawn-toggle"
              onClick={() => setShowProspect((s) => !s)} aria-expanded={showProspect}>
              {showProspect ? '▾' : '▸'} Prospect details (for sending a report)
            </button>
            {showProspect ? prospectInputs : null}
          </section>

          <button type="button" onClick={analyze} disabled={busy === 'analyze' || !photos.length}
            className="tf-button tf-primary tf-lawn-submit">
            {busy === 'analyze' ? 'Analyzing…' : 'Analyze lawn'}
          </button>
        </div>
      ) : (
        <div className="tf-stack">
          <DiagnosisCard analysis={analysis} releaseMode={meta.releaseMode} findings={findings} />

          {sendResult ? (
            <section className="tf-card tf-card-main tf-lawn-ready">
              <h2>Report link ready</h2>
              <p className="tf-lawn-link">{sendResult.url}</p>
              <div className="tf-actions">
                <button type="button" onClick={copyLink} className="tf-button tf-primary">Copy link</button>
              </div>
            </section>
          ) : null}

          <section className="tf-card tf-card-main">
            <h2>Prospect details</h2>
            <p className="tf-muted">A name plus an email or address is required to send a report.</p>
            {prospectInputs}
          </section>

          <div className="tf-lawn-actions">
            <button type="button" onClick={saveInternal} disabled={reportDisabled} className="tf-button tf-btn-outline">
              {busy === 'save' ? 'Saving…' : 'Save internally'}
            </button>
            <button type="button" onClick={sendReport} disabled={reportDisabled} className="tf-button tf-primary tf-lawn-submit">
              {busy === 'send' ? 'Sending…' : sendResult ? 'Re-send report' : 'Send prospect report'}
            </button>
            <button type="button" onClick={saveAsLead} disabled={!!busy || !!leadId} className="tf-button tf-btn-outline">
              {busy === 'lead' ? 'Saving…' : leadId ? 'Saved as lead ✓' : 'Save as lead'}
            </button>
            <button type="button" onClick={reset} disabled={!!busy} className="tf-button tf-ghost">Start over</button>
          </div>
          {!findings.length ? <p className="tf-muted">No specific diagnosis from these photos — you can still send a calm service-summary report.</p> : null}
        </div>
      )}
    </div>
  );
}
