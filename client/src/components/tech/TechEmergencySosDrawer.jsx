import { useCallback, useEffect, useMemo, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const SDS_CACHE_KEY = 'waves_tech_sds_cache_v1';

const SOS_TILES = [
  {
    id: 'chemical_exposure',
    title: '1. Chemical Exposure / Eye Splash',
    steps: [
      'Shut valve; flush skin or eyes 15–20 min with truck eyewash bottles and fresh-water supply (never a mix tank).',
      'Look up active tank chemical below for EPA Reg #, Signal Word & SDS.',
      'Call Poison Control (1-800-222-1222) or 911; alert Adam.',
    ],
  },
  {
    id: 'chemical_spill',
    title: '2. Chemical / Tank Spill',
    steps: [
      'Stop valve/pump; block storm drains or ponds with spill absorbent.',
      'Keep homeowner and pets clear; sweep dry granular, never hose to curb.',
      'Call Adam (+ FL State Watch 1-800-320-0519 if near water).',
    ],
  },
  {
    id: 'dog_bite_heat',
    title: '3. Dog Bite / Severe Sting / Heat',
    steps: [
      'Retreat behind fence or truck cab; wash bites/wounds 5+ min or cool heat stress in A/C.',
      'Call 911 right away for breathing trouble, confusion, fainting, or deep bleeding. Use an EpiPen ONLY for a severe allergic reaction (anaphylaxis) from a sting.',
      'Photo gate or hazard; alert Adam & Virginia to flag property and move route.',
    ],
  },
  {
    id: 'property_damage',
    title: '4. Property Damage / Plant Burn',
    steps: [
      'Shut irrigation valve or rinse car/glass/plant right away before drying.',
      'Snap 3 photos; note current tank mix, rig rate, and wind/temp.',
      'Stay polite, promise Adam will call today (never quote cash/fault), alert Adam.',
    ],
  },
  {
    id: 'hostile_customer',
    title: '5. Hostile or Upset Customer',
    steps: [
      'Stop applying, lower voice, step back to public street or truck.',
      'Show FDACS ID # and Waves license JB351547 cleanly if legally asked.',
      'Call 911 if threatened; otherwise alert Adam & Virginia and log exact quotes.',
    ],
  },
  {
    id: 'vehicle_crash',
    title: '6. Vehicle Crash / Rig Breakdown',
    steps: [
      'Turn on hazards, place cone behind truck, check tank valves are shut tight.',
      'Call 911 if injury, tow, or lane block; photo plates and never admit fault.',
      'Alert Adam & Virginia so remaining stops are rescued.',
    ],
  },
];

function outboxKeyFor(reporterId) {
  return `waves_tech_sos_outbox_v2:${reporterId || 'anon'}`;
}

function makeUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
}

function readJsonStorage(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonStorage(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

async function postSosAlert(payload) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/sos/alert`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `HTTP ${res.status}`);
  }
  return res.json();
}

export default function TechEmergencySosDrawer({ open, onClose, serviceId = null, reporterId = null }) {
  const [selectedId, setSelectedId] = useState(SOS_TILES[0].id);
  const [note, setNote] = useState('');
  const [status, setStatus] = useState('');
  const [sending, setSending] = useState(false);
  const [sdsQuery, setSdsQuery] = useState('');
  const [sdsList, setSdsList] = useState(() => readJsonStorage(SDS_CACHE_KEY, []));
  const outboxKey = outboxKeyFor(reporterId);

  const flushOutbox = useCallback(async () => {
    const queued = readJsonStorage(outboxKey, []);
    if (!queued.length) return;
    const ackedIds = new Set();
    await Promise.allSettled(queued.map(async (item) => {
      await postSosAlert(item);
      ackedIds.add(item.incidentId);
    }));
    if (!ackedIds.size) return;
    // Re-read storage so any SOS queued during the flush is preserved.
    const latest = readJsonStorage(outboxKey, []);
    const remaining = latest.filter((item) => !ackedIds.has(item.incidentId));
    writeJsonStorage(outboxKey, remaining);
    if (!remaining.length) {
      setStatus('Queued SOS alert delivered to office.');
    }
  }, [outboxKey]);

  useEffect(() => {
    flushOutbox();
    const onOnline = () => { flushOutbox(); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [flushOutbox]);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    flushOutbox();
    const token = getAdminAuthToken();
    fetch(`${API_BASE}/tech/mix-plan/sds-index`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data || !Array.isArray(data.products)) return;
        setSdsList(data.products);
        writeJsonStorage(SDS_CACHE_KEY, data.products);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [open, flushOutbox]);

  const filteredSds = useMemo(() => {
    const q = sdsQuery.trim().toLowerCase();
    if (!q) return sdsList.slice(0, 8);
    return sdsList.filter((item) => (
      String(item.name || '').toLowerCase().includes(q)
      || String(item.activeIngredient || '').toLowerCase().includes(q)
      || String(item.epaRegNumber || '').toLowerCase().includes(q)
    )).slice(0, 12);
  }, [sdsList, sdsQuery]);

  if (!open) return null;

  const currentTile = SOS_TILES.find((t) => t.id === selectedId) || SOS_TILES[0];

  async function handleAlertOffice() {
    setSending(true);
    setStatus('');
    const payload = {
      incidentId: makeUuid(),
      occurredAt: new Date().toISOString(),
      category: currentTile.id,
      note: note.trim(),
      serviceId,
    };
    // Persist before sending so closing the page during a stalled request cannot lose the alert.
    const queued = readJsonStorage(outboxKey, []);
    const saved = writeJsonStorage(outboxKey, [...queued, payload]);
    try {
      await postSosAlert(payload);
      const latest = readJsonStorage(outboxKey, []);
      writeJsonStorage(outboxKey, latest.filter((item) => item.incidentId !== payload.incidentId));
      setNote('');
      setStatus('Urgent office alert sent to Adam & Virginia.');
    } catch {
      setStatus(saved
        ? 'Alert could not reach office yet — saved on phone and will retry. Use the call buttons above right now.'
        : 'Alert could not be sent or saved on this phone. Use Call 911 or call Adam directly right now.');
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="tf-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Emergency SOS">
      <div className="tf-drawer">
        <div className="tf-drawer-head tf-drawer-head-sos">
          <div>
            <strong>Emergency SOS &amp; Chemical Index</strong>
            <div className="tf-muted">FDACS License JB351547 · Eye flush: truck eyewash + fresh-water supply</div>
          </div>
          <button type="button" className="tf-button" onClick={onClose}>Close</button>
        </div>

        <div className="tf-drawer-body">
          <div className="tf-sos-calls" aria-label="Emergency phone numbers">
            <a className="tf-button tf-sos-call-primary" href="tel:911">Call 911</a>
            <a className="tf-button" href="tel:18002221222">Poison Control (800-222-1222)</a>
            <a className="tf-button" href="tel:18003200519">FL State Watch (800-320-0519)</a>
          </div>

          <div className="tf-pill-grid" role="tablist" aria-label="Emergency playbooks">
            {SOS_TILES.map((tile) => (
              <button
                key={tile.id}
                type="button"
                role="tab"
                aria-selected={tile.id === selectedId}
                className={`tf-chip ${tile.id === selectedId ? 'tf-chip-active' : ''}`}
                onClick={() => setSelectedId(tile.id)}
              >
                {tile.title}
              </button>
            ))}
          </div>

          <section className="tf-card tf-card-main" aria-label={currentTile.title}>
            <h3>{currentTile.title}</h3>
            <ol className="tf-step-list">
              {currentTile.steps.map((step, idx) => <li key={idx}>{step}</li>)}
            </ol>
            <label className="tf-field-label" htmlFor="tf-sos-note">Optional note for office</label>
            <input
              id="tf-sos-note"
              type="text"
              className="tf-input"
              placeholder="Location, chemical, or help needed…"
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
            <div className="tf-actions">
              <button type="button" className="tf-button tf-sos-btn" onClick={handleAlertOffice} disabled={sending}>
                {sending ? 'Sending alert…' : 'Alert Office (Urgent Bell)'}
              </button>
            </div>
            {status && <p role="status" className="tf-alert">{status}</p>}
          </section>

          <section className="tf-card tf-card-main" aria-label="Offline Chemical Index">
            <h3>Chemical Index ({sdsList.length} cached offline · SDS PDFs open online)</h3>
            <input
              type="search"
              className="tf-input"
              placeholder="Search chemical, active ingredient, or EPA #…"
              value={sdsQuery}
              onChange={(e) => setSdsQuery(e.target.value)}
            />
            <div className="tf-sds-list">
              {filteredSds.map((item) => (
                <div key={item.id} className="tf-sds-row">
                  <div>
                    <strong>{item.name}</strong>
                    <div className="tf-muted">
                      {item.signalWord ? `${item.signalWord} · ` : ''}
                      {item.epaRegNumber ? `EPA ${item.epaRegNumber}` : 'No EPA #'}
                      {item.activeIngredient ? ` · ${item.activeIngredient}` : ''}
                    </div>
                  </div>
                  {item.sdsUrl
                    ? <a className="tf-button" href={item.sdsUrl} target="_blank" rel="noopener noreferrer">SDS</a>
                    : <span className="tf-muted">No SDS link — use truck binder</span>}
                </div>
              ))}
              {!filteredSds.length && <p className="tf-muted">No matching products cached yet.</p>}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
