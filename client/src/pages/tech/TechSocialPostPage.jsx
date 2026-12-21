// client/src/pages/tech/TechSocialPostPage.jsx
//
// Tech portal Field Social Post flow (/tech/social-post).
// Mobile-first, dark palette + Montserrat headings (CLAUDE.md tech rule).
//
// Flow: snap ONE photo + type a couple words + confirm location ->
//       AI generates four platform-tailored captions -> review/edit ->
//       publish natively (Instagram / Facebook / Google Business) +
//       copy the TikTok caption (no TikTok posting API).
//
// Endpoints (staff-auth via techRequest):
//   GET  /api/tech/social/locations
//   POST /api/tech/social/generate   { photo, techNote, locationId, lat, lng }
//   POST /api/tech/social/publish    { photo, captions, platforms, locationId, techNote }

import { useState, useRef, useEffect } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { useTechBasePath } from '../../components/tech/techBasePath';

const API = import.meta.env.VITE_API_URL || '';

// Mirrors the server's PUBLISHABLE + PLATFORM_LIMITS. TikTok = copy-only (no API).
const PLATFORMS = [
  { key: 'instagram', label: 'Instagram', limit: 2200, publish: true },
  { key: 'facebook', label: 'Facebook', limit: 500, publish: true },
  { key: 'tiktok', label: 'TikTok', limit: 2200, publish: false, note: 'copy & paste — no posting API' },
  { key: 'gbp', label: 'Google Business', limit: 1500, publish: true, geo: true },
];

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

// Downscale phone photos before upload (same as the lawn diagnostic flow) — raw
// camera shots are several MB and stall on field LTE. Falls through on decode error.
function resizeImage(dataUrl, maxEdge = 1600, quality = 0.85) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const longEdge = Math.max(img.width, img.height);
      if (longEdge <= maxEdge) { resolve(dataUrl); return; }
      const scale = maxEdge / longEdge;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

function mimeFromDataUrl(dataUrl, fallback = 'image/jpeg') {
  const m = /^data:([^;,]+)[;,]/.exec(String(dataUrl || ''));
  return m ? m[1] : fallback;
}

export default function TechSocialPostPage() {
  const navigate = useNavigate();
  const techBase = useTechBasePath();
  const [searchParams] = useSearchParams();
  const visit = searchParams.get('visit');
  const [photo, setPhoto] = useState(null); // { dataUrl, base64, mimeType }
  const [techNote, setTechNote] = useState('');
  const [locations, setLocations] = useState([]);
  const [locationId, setLocationId] = useState(''); // '' = auto-detect nearest
  const [coords, setCoords] = useState(null);

  const [captions, setCaptions] = useState(null); // { instagram, facebook, tiktok, gbp }
  const [validation, setValidation] = useState({});
  const [resolvedLocation, setResolvedLocation] = useState(null);
  const [genModel, setGenModel] = useState(null); // actual caption model, for the audit row
  const [publishId, setPublishId] = useState(null); // idempotency key per generated caption set
  const [selected, setSelected] = useState(() => new Set(PLATFORMS.filter((p) => p.publish).map((p) => p.key)));
  const [posted, setPosted] = useState(() => new Set()); // platforms already published — never re-send
  const [publishResults, setPublishResults] = useState(null);
  const [enabled, setEnabled] = useState(null); // backend readiness (TECH_SOCIAL_ENABLED); null = loading

  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const fileRef = useRef(null);

  const step = captions ? 'review' : 'capture';

  // Locations for the picker + best-effort device location for nearest auto-detect.
  useEffect(() => {
    techRequest('/tech/social/locations')
      .then((d) => { setLocations(d.locations || []); setEnabled(d.enabled !== false); })
      .catch(() => {});
    if (navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(
        (pos) => setCoords({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
        () => {}, { timeout: 6000, maximumAge: 600000 },
      );
    }
  }, []);

  const addPhoto = async (fileList) => {
    setError('');
    const file = (fileList || [])[0];
    if (!file) return;
    try {
      const original = await fileToDataUrl(file);
      const dataUrl = await resizeImage(original, 1600, 0.85);
      setPhoto({ dataUrl, base64: dataUrl.split(',')[1] || '', mimeType: mimeFromDataUrl(dataUrl, file.type || 'image/jpeg') });
    } catch (err) {
      setError(err.message);
    }
    if (fileRef.current) fileRef.current.value = '';
  };

  const generate = async () => {
    if (!photo) { setError('Add a photo first.'); return; }
    setBusy('generate'); setError(''); setNotice('');
    try {
      const data = await techRequest('/tech/social/generate', {
        method: 'POST',
        body: JSON.stringify({
          photo: { data: photo.base64, mimeType: photo.mimeType },
          techNote,
          locationId: locationId || undefined,
          lat: coords?.lat, lng: coords?.lng,
        }),
      });
      setCaptions(data.captions || null);
      setValidation(data.validation || {});
      setResolvedLocation(data.location || null);
      setGenModel(data.model || null);
      // Fresh idempotency key for this caption set — reused across publish retries.
      setPublishId((typeof crypto !== 'undefined' && crypto.randomUUID)
        ? crypto.randomUUID()
        : `pub-${Date.now()}-${Math.round(Math.random() * 1e9)}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const publish = async () => {
    if (busy) return;
    const platforms = PLATFORMS.filter((p) => selected.has(p.key)).map((p) => p.key);
    if (!platforms.length) { setError('Pick at least one platform.'); return; }
    setBusy('publish'); setError(''); setNotice('');
    try {
      const data = await techRequest('/tech/social/publish', {
        method: 'POST',
        body: JSON.stringify({
          photo: { data: photo.base64, mimeType: photo.mimeType },
          captions, platforms, locationId: resolvedLocation?.id, techNote, model: genModel, publishId,
        }),
      });
      setPublishResults(data);
      // No backend idempotency key — never let a second tap re-post a platform
      // that already succeeded. Mark succeeded as posted and drop them from the
      // selection so a follow-up Publish only retries the ones that failed.
      const succeeded = new Set((data.results || []).filter((r) => r.success).map((r) => r.platform));
      if (succeeded.size) {
        setPosted((prev) => new Set([...prev, ...succeeded]));
        setSelected((prev) => new Set([...prev].filter((k) => !succeeded.has(k))));
      }
      const ok = (data.results || []).filter((r) => r.success).length;
      setNotice(ok ? `Published to ${ok} platform${ok > 1 ? 's' : ''}.` : 'Nothing published — see results below.');
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const copyCaption = async (key) => {
    if (busy) return;
    setBusy(`copy-${key}`);
    setError(''); setNotice('');
    try {
      // Validate before copying — for TikTok the copy IS the delivery path, so the
      // brand rules (pricing/safety/phone/length) must gate it like a native publish.
      const v = await techRequest('/tech/social/validate', {
        method: 'POST',
        body: JSON.stringify({ caption: captions[key] || '', platform: key }),
      });
      if (!v.valid) { setError(`${key}: ${(v.issues || []).join('; ') || 'caption needs a fix before copying'}`); return; }
      await navigator.clipboard.writeText(captions[key] || '');
      setNotice(`${key} caption copied.`);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy('');
    }
  };

  const reset = () => {
    setPhoto(null); setTechNote(''); setLocationId(''); setCaptions(null); setValidation({});
    setResolvedLocation(null); setGenModel(null); setPublishId(null);
    setSelected(new Set(PLATFORMS.filter((p) => p.publish).map((p) => p.key)));
    setPosted(new Set()); setPublishResults(null); setError(''); setNotice('');
  };

  const toggle = (key) => setSelected((s) => {
    const next = new Set(s);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const resultFor = (key) => (publishResults?.results || []).find((r) => r.platform === key);
  // Publishable platforms still selected (not yet posted) — drives the Publish button.
  const nativeRemaining = PLATFORMS.filter((p) => p.publish && selected.has(p.key)).length;

  return (
    <div className="tf-page tf-tool-page">
      <div className="tf-page-heading">
        <h1>Field Social Post</h1>
        <button type="button" className="tf-button" onClick={() => navigate(visit ? `${techBase}?visit=${encodeURIComponent(visit)}` : techBase)}>
          ← Back
        </button>
      </div>

      {error ? <div role="alert" className="tf-alert tf-error">{error}</div> : null}
      {notice ? <div role="status" className="tf-alert tf-signoff-ok">{notice}</div> : null}

      {enabled === false ? (
        <div className="tf-alert">
          Field social posting isn’t turned on yet. Ask an admin to enable it.
        </div>
      ) : step === 'capture' ? (
        <div className="tf-stack">
          <section className="tf-card tf-card-main">
            <h2 className="tf-lawn-section-title">Photo</h2>
            {photo ? (
              <div className="tf-social-photo-wrap">
                <img src={photo.dataUrl} alt="field" className="tf-social-photo-img" />
                <button type="button" onClick={() => setPhoto(null)} aria-label="Remove photo" className="tf-lawn-photo-remove">
                  <span aria-hidden="true">×</span>
                </button>
              </div>
            ) : null}
            <input ref={fileRef} type="file" accept="image/*" capture="environment" onChange={(e) => addPhoto(e.target.files)} style={{ display: 'none' }} />
            <button type="button" onClick={() => fileRef.current?.click()} className="tf-button tf-btn-outline tf-lawn-add">{photo ? 'Retake photo' : '+ Take photo'}</button>
          </section>

          <section className="tf-card tf-card-main">
            <h2 className="tf-lawn-section-title">A couple words</h2>
            <textarea
              aria-label="A couple words" className="tf-input tf-social-textarea"
              placeholder="e.g. german roach behind the dishwasher — sealed it up"
              value={techNote}
              onChange={(e) => setTechNote(e.target.value)}
              maxLength={500}
            />
            <p className="tf-muted">Optional — the AI reads the photo, your words steer the angle.</p>
          </section>

          <section className="tf-card tf-card-main">
            <h2 className="tf-lawn-section-title">Location (for Google Business)</h2>
            <select aria-label="Location (for Google Business)" className="tf-input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
              <option value="">Auto — nearest to me</option>
              {locations.map((l) => <option key={l.id} value={l.id}>{l.name} ({l.area})</option>)}
            </select>
          </section>

          <button type="button" onClick={generate} disabled={busy === 'generate' || !photo} className="tf-button tf-primary tf-lawn-submit">
            {busy === 'generate' ? 'Generating…' : 'Generate captions'}
          </button>
        </div>
      ) : (
        <div className="tf-stack">
          <section className="tf-card tf-card-main">
            <div className="tf-social-summary">
              {photo ? <img src={photo.dataUrl} alt="field" className="tf-social-thumb" /> : null}
              <div className="tf-muted tf-social-summary-copy">
                Google Business posts to <strong className="tf-social-loc">{resolvedLocation?.name || '—'}</strong>.
                <button type="button" onClick={reset} disabled={!!busy} className="tf-button tf-ghost tf-social-change">Change</button>
              </div>
            </div>
          </section>

          {PLATFORMS.map((p) => {
            const text = captions?.[p.key] || '';
            const issues = validation?.[p.key] || [];
            const over = text.length > p.limit;
            const res = resultFor(p.key);
            return (
              <section key={p.key} className="tf-card tf-card-main">
                <div className="tf-social-plat-head">
                  <label className="tf-social-plat-label">
                    {p.publish ? (
                      <input type="checkbox" checked={selected.has(p.key)} disabled={posted.has(p.key)} onChange={() => toggle(p.key)} className="tf-social-check" />
                    ) : null}
                    <span>{p.label}</span>
                    {!p.publish ? <span className="tf-social-note">{p.note}</span> : null}
                  </label>
                  <span className={over ? 'tf-social-over' : 'tf-muted'}>{text.length}/{p.limit}</span>
                </div>
                <textarea
                  aria-label={`${p.label} caption`} className="tf-input tf-social-textarea tf-social-caption"
                  value={text}
                  onChange={(e) => setCaptions({ ...captions, [p.key]: e.target.value })}
                />
                {issues.length ? <div className="tf-alert tf-social-issues">⚠ {issues.join('; ')}</div> : null}
                <div className="tf-social-plat-actions">
                  <button type="button" onClick={() => copyCaption(p.key)} disabled={!!busy} aria-label={`Copy ${p.label} caption`} className="tf-button tf-btn-outline">
                    {busy === `copy-${p.key}` ? 'Copying…' : 'Copy'}
                  </button>
                  {posted.has(p.key) ? (
                    <span className="tf-social-status tf-social-status--ok">✓ posted</span>
                  ) : res ? (
                    <span className={`tf-social-status ${res.success ? 'tf-social-status--ok' : res.skipped ? 'tf-muted' : res.dryRun ? 'tf-social-status--warn' : 'tf-social-status--err'}`}>
                      {res.success ? '✓ posted' : res.dryRun ? 'dry run' : res.skipped ? `skipped: ${res.skipped}` : `✗ ${res.error || 'failed'}`}
                    </span>
                  ) : null}
                </div>
              </section>
            );
          })}

          <div className="tf-lawn-actions">
            <button type="button" onClick={publish} disabled={!!busy || nativeRemaining === 0} className="tf-button tf-primary tf-lawn-submit">
              {busy === 'publish' ? 'Publishing…' : posted.size > 0 ? 'Publish remaining' : 'Publish selected'}
            </button>
            <button type="button" onClick={reset} disabled={!!busy} className="tf-button tf-ghost tf-lawn-submit">Start over</button>
          </div>
        </div>
      )}
    </div>
  );
}
