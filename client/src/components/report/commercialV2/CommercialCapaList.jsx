import { useState } from 'react';
import { AlertTriangle, Check, CheckCircle2, Clock, RotateCcw } from 'lucide-react';
import { COLORS, FONTS } from '../../../theme-brand';
import { API_BASE } from '../panels/reportPanelUtils';

const CATEGORY_LABEL = {
  sanitation: 'Sanitation',
  structural: 'Structural',
  conducive: 'Conducive Condition',
};

const STATUS_UI = {
  verified_cleared: { pill: 'cp-status-pill cp-status-pill--ready', card: 'cp-capa-item cp-capa-item--clear', Icon: CheckCircle2, label: 'Verified Clear' },
  manager_marked_fixed: { pill: 'cp-status-pill cp-status-pill--pending', card: 'cp-capa-item cp-capa-item--marked', Icon: Clock, label: 'Marked Fixed — Pending Waves Verification' },
  open: { pill: 'cp-status-pill cp-status-pill--attention', card: 'cp-capa-item', Icon: AlertTriangle, label: 'Open — Waves Verifies Next Visit' },
};

function readStorage(key) { try { return localStorage.getItem(key); } catch { return null; } }
function formatManagerAttribution(item) {
  if (!item?.managerName) return null;
  const parsed = item.managerMarkedAt ? new Date(item.managerMarkedAt) : null;
  const datePart = parsed && !Number.isNaN(parsed.getTime()) ? ` · ${parsed.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'America/New_York' })}` : '';
  return `Marked fixed by ${item.managerName}${item.managerRole ? ` (${item.managerRole})` : ''}${datePart}`;
}
function capaErrorMessage(status, data) {
  if (status === 401) return 'Please sign in to your Waves portal to update action items.';
  if (status === 429) return 'Too many updates right now. Please wait a minute and try again.';
  return data?.error || 'Unable to save this update right now. Please try again.';
}
async function postCapaUpdate(token, body) {
  const send = async (bearer) => {
    const res = await fetch(`${API_BASE}/reports/${encodeURIComponent(token)}/capa`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify(body) });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  };
  const initialToken = readStorage('waves_token');
  const result = await send(initialToken);
  if (result.status !== 401 || result.data?.code !== 'TOKEN_EXPIRED') return result;
  const latest = readStorage('waves_token'); const refreshToken = readStorage('waves_refresh_token');
  if (latest && latest !== initialToken) return send(latest);
  try { if (refreshToken) { const { default: api } = await import('../../../utils/api'); if (!api.refreshPromise && (api.token !== initialToken || api.refreshToken !== refreshToken)) api.adoptTokens(initialToken, refreshToken); if (await api.attemptRefresh() === 'refreshed' && api.token) return send(api.token); } } catch { /* fall through */ }
  return result;
}
function CapaSignoffForm({ itemId, defaults, busy, error, onSubmit, onCancel }) {
  const [managerName, setManagerName] = useState(defaults?.managerName || '');
  const [managerRole, setManagerRole] = useState(defaults?.managerRole || '');
  const valid = Boolean(managerName.trim() && managerRole.trim());
  const onFormSubmit = (e) => { e.preventDefault(); if (valid && !busy) onSubmit(itemId, { managerName: managerName.trim(), managerRole: managerRole.trim() }); };
  return (
    <form className="cp-capa-form" onSubmit={onFormSubmit}>
      <div className="cp-capa-form-grid">
        <div className="cp-capa-field"><label className="cp-capa-label" htmlFor={`capa-name-${itemId}`}>Your name</label><input id={`capa-name-${itemId}`} type="text" className="cp-capa-input" value={managerName} onChange={(e) => setManagerName(e.target.value)} maxLength={120} placeholder="e.g. Maria Lopez" required disabled={busy} /></div>
        <div className="cp-capa-field"><label className="cp-capa-label" htmlFor={`capa-role-${itemId}`}>Your role</label><input id={`capa-role-${itemId}`} type="text" className="cp-capa-input" value={managerRole} onChange={(e) => setManagerRole(e.target.value)} maxLength={80} placeholder="e.g. General Manager" required disabled={busy} /></div>
      </div>
      <p className="cp-capa-hint">Logs your name, role, and timestamp. Waves verifies and clears this item on the next visit.</p>
      {error && <div className="cp-capa-error" role="alert">{error}</div>}
      <div className="cp-capa-actions"><button type="submit" className="cp-btn-primary" disabled={busy || !valid}><Check size={16} aria-hidden="true" /><span>{busy ? 'Saving...' : 'Confirm Fixed'}</span></button><button type="button" className="cp-btn-outline" onClick={onCancel} disabled={busy}>Cancel</button></div>
    </form>
  );
}
function CapaActionBar({ item, busyId, onMarkFixed, onUndo }) {
  const isMarked = item.status === 'manager_marked_fixed';
  return <div className="cp-capa-actions"><button type="button" className="cp-btn-outline" onClick={() => (isMarked ? onUndo(item.id) : onMarkFixed(item.id))} disabled={Boolean(busyId)}>{isMarked ? <RotateCcw size={15} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}<span>{isMarked ? (busyId === item.id ? 'Undoing...' : 'Undo') : 'Mark Fixed'}</span></button></div>;
}
export default function CommercialCapaList({ capa, token = null, live = true, inspectorMode = false, onCapaChange = null }) {
  const [openFormId, setOpenFormId] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [errorState, setErrorState] = useState({ itemId: null, message: null });
  const items = Array.isArray(capa?.items) ? capa.items : [];
  const canInteract = Boolean(live && !inspectorMode && token && capa?.canManage && !capa?.readOnly);
  const runMutation = async (itemId, payload) => {
    if (!token || busyId) return;
    setBusyId(itemId); setErrorState({ itemId: null, message: null });
    try {
      const result = await postCapaUpdate(token, { itemId, ...payload });
      if (!result.ok || !result.data?.capa) { setErrorState({ itemId, message: capaErrorMessage(result.status, result.data) }); return; }
      setOpenFormId(null); if (typeof onCapaChange === 'function') onCapaChange(result.data.capa);
    } catch { setErrorState({ itemId, message: 'Unable to save this update right now. Please try again.' }); } finally { setBusyId(null); }
  };

  return (
    <section
      data-glass="card"
      className="cp-card"
      data-section="commercial-capa-tracker"
      id="capa-tracker"
      style={{ fontFamily: FONTS.body }}
    >
      <div className="cp-eyebrow">Corrective &amp; Preventive Actions (CAPA)</div>
      <h3 style={{ fontSize: 20, fontWeight: 700, color: COLORS.glassNavy, margin: '0 0 6px', fontFamily: FONTS.heading }}>
        Sanitation &amp; Structural Action Tracker
      </h3>
      <p className="cp-sub">
        {canInteract
          ? 'Signed-in managers can mark completed repairs fixed below — Waves technicians verify and clear items on the next scheduled visit.'
          : 'Read-only audit log — Waves technicians verify and clear completed items on the next scheduled visit.'}
      </p>

      {!items.length ? (
        <div className="cp-detail-box">
          No open sanitation or structural corrective actions were flagged on this visit.
        </div>
      ) : (
        <div className="cp-capa-list">
          {items.map((item) => {
            const ui = STATUS_UI[item.status] || STATUS_UI.open;
            const canMutate = canInteract && item.status !== 'verified_cleared' && !item.readOnly;
            const isFormOpen = canMutate && item.status === 'open' && openFormId === item.id;
            const itemError = errorState.itemId === item.id ? errorState.message : null;
            const attribution = formatManagerAttribution(item);
            return (
              <div key={item.id} className={ui.card} data-capa-status={item.status}>
                <div className="cp-capa-top">
                  <div style={{ minWidth: 0, flex: '1 1 220px' }}>
                    <div style={{ fontSize: 14, fontWeight: 700, color: COLORS.blueDark, marginBottom: 2 }}>
                      {CATEGORY_LABEL[item.category] || 'Facility Item'}
                    </div>
                    <div style={{ fontSize: 16, fontWeight: 700, color: COLORS.glassNavy }}>
                      {item.title}
                    </div>
                    {item.detail && (
                      <div style={{ fontSize: 14, color: COLORS.slate600, marginTop: 4, lineHeight: 1.45 }}>
                        {item.detail}
                      </div>
                    )}
                    {attribution && <div className="cp-capa-meta">{attribution}</div>}
                  </div>
                  <span className={ui.pill}>
                    <ui.Icon size={15} aria-hidden="true" />
                    <span>{item.statusLabel || ui.label}</span>
                  </span>
                </div>
                {canMutate && !isFormOpen && <CapaActionBar item={item} busyId={busyId} onMarkFixed={(id) => { setErrorState({ itemId: null, message: null }); setOpenFormId(id); }} onUndo={(id) => runMutation(id, { action: 'undo', expectedMarkedAt: item.managerMarkedAt || undefined })} />}
                {isFormOpen && <CapaSignoffForm itemId={item.id} defaults={capa?.viewerDefaults} busy={busyId === item.id} error={itemError} onSubmit={(id, fields) => runMutation(id, { action: 'mark_fixed', ...fields })} onCancel={() => { setErrorState({ itemId: null, message: null }); setOpenFormId(null); }} />}
                {itemError && !isFormOpen && <div className="cp-capa-error" role="alert">{itemError}</div>}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
