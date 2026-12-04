// Mobile-first Red-Tag Two-Bin scan & pull page (/admin/today/red-tags and
// /admin/today/red-tag/:code). Strictly POST-only pull: opening a QR link
// never orders or mutates stock until the technician taps Confirm.
import { useCallback, useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, CheckCircle2, RefreshCw, Tag } from 'lucide-react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { useTechBasePath } from '../../components/tech/techBasePath';

const API = import.meta.env.VITE_API_URL || '';

function formatShortDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function stateLabel(state) {
  if (state === 'ordered') return 'Ordered for pickup';
  if (state === 'pulled') return 'Queued to order';
  return 'Armed on bottle';
}

async function redTagRequest(path, options = {}) {
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${getAdminAuthToken()}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

function TagDetailCard({ tag, doneMsg, cooldownPrompt, submitting, onPull, onCancelCooldown }) {
  const isInactive = tag.active === false;
  const isLive = tag.state !== 'on_bottle';
  const mutedPill = isLive || isInactive;
  const packSummary = tag.packLabel || `${tag.packQuantity} ${tag.packUnit}`;
  const locationSuffix = tag.branchLabel ? ` · ${tag.branchLabel}` : (tag.vendorName ? ` · ${tag.vendorName}` : '');

  return (
    <div className="tf-card" style={{ padding: 16, display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 700, padding: '3px 8px', borderRadius: 999, background: mutedPill ? '#f4f4f5' : '#18181b', color: mutedPill ? '#3f3f46' : '#ffffff', border: `1px solid ${mutedPill ? '#d4d4d8' : '#18181b'}` }}>
          <Tag size={13} /> {isInactive ? 'Inactive tag' : stateLabel(tag.state)}
        </span>
        <span className="tf-muted" style={{ fontSize: 13 }}>{tag.technicianName || 'Truck'}</span>
      </div>
      <div>
        <div style={{ fontSize: 19, fontWeight: 700, color: '#09090b' }}>{tag.productName}</div>
        <div className="tf-muted" style={{ marginTop: 4, fontSize: 14 }}>
          Reorder 1 × {packSummary}{locationSuffix}
        </div>
      </div>
      {doneMsg && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderRadius: 8, background: '#f4f4f5', color: '#18181b', fontWeight: 600, fontSize: 14 }}>
          <CheckCircle2 size={18} /> {doneMsg}
        </div>
      )}
      {cooldownPrompt && !isLive && (
        <div style={{ padding: 12, borderRadius: 8, border: '1px solid #fecaca', background: '#fef2f2', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <p style={{ margin: 0, fontSize: 14, color: '#991b1b', fontWeight: 600 }}>
            Last picked up {formatShortDate(cooldownPrompt) || 'recently'}. Order another?
          </p>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="tf-button tf-primary" disabled={submitting} onClick={() => onPull(true)}>
              {submitting ? 'Ordering…' : 'Yes, order another'}
            </button>
            <button type="button" className="tf-button" disabled={submitting} onClick={onCancelCooldown}>Cancel</button>
          </div>
        </div>
      )}
      {isInactive && (
        <div style={{ padding: '10px 12px', borderRadius: 8, background: '#f4f4f5', color: '#52525b', fontSize: 14 }}>
          This red tag is inactive. Ask the office for a replacement sticker.
        </div>
      )}
      {!isInactive && !isLive && !cooldownPrompt && (
        <button type="button" className="tf-button tf-primary" style={{ padding: '14px 16px', fontSize: 16, fontWeight: 700 }} disabled={submitting} onClick={() => onPull(false)}>
          {submitting ? 'Queueing restock…' : 'Confirm Opened Spare (Reorder 1)'}
        </button>
      )}
    </div>
  );
}

function SingleTagCard({ code, base, visitQuery }) {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState(null);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [cooldownPrompt, setCooldownPrompt] = useState(null);
  const [doneMsg, setDoneMsg] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setData(await redTagRequest(`/api/admin/inventory/red-tags/code/${encodeURIComponent(code)}`));
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, [code]);

  useEffect(() => { load(); }, [load]);

  const submitPull = async (confirmCooldown = false) => {
    if (submitting) return;
    setSubmitting(true);
    setError('');
    try {
      const res = await redTagRequest(`/api/admin/inventory/red-tags/code/${encodeURIComponent(code)}/pull`, {
        method: 'POST',
        body: JSON.stringify({ confirmCooldown }),
      });
      if (res.needsCooldownConfirm) {
        setCooldownPrompt(res.lastPickedUpAt || data?.lastPickedUpAt || null);
        return;
      }
      setCooldownPrompt(null);
      setData((prev) => ({ ...(prev || {}), tag: res.tag }));
      setDoneMsg(res.alreadyQueued ? 'Already queued for restock.' : 'Red tag pulled. Reorder queued.');
    } catch (err) {
      setError(err.message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="tf-page" style={{ paddingBottom: 160 }}>
      <div className="tf-page-heading">
        <div>
          <h1>Red Tag</h1>
          <p className="tf-muted">{code}</p>
        </div>
        <Link className="tf-button" to={`${base}/red-tags${visitQuery}`}><ArrowLeft size={16} /> All tags</Link>
      </div>
      {loading && <div className="tf-card" style={{ padding: 16 }}><p className="tf-muted">Loading tag…</p></div>}
      {error && <div className="tf-card" style={{ padding: 16 }} role="alert"><p style={{ color: '#b91c1c', fontWeight: 600 }}>{error}</p></div>}
      {data?.tag && (
        <TagDetailCard
          tag={data.tag}
          doneMsg={doneMsg}
          cooldownPrompt={cooldownPrompt}
          submitting={submitting}
          onPull={submitPull}
          onCancelCooldown={() => setCooldownPrompt(null)}
        />
      )}
    </div>
  );
}

export default function TechRedTagsPage() {
  const { code } = useParams();
  const [searchParams] = useSearchParams();
  const base = useTechBasePath();
  const visitParam = searchParams.get('visit');
  const visitQuery = visitParam ? `?visit=${encodeURIComponent(visitParam)}` : '';
  const [tags, setTags] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadList = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const res = await redTagRequest('/api/admin/inventory/red-tags');
      setTags(res.tags || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { if (!code) loadList(); }, [code, loadList]);
  if (code) return <SingleTagCard code={code} base={base} visitQuery={visitQuery} />;

  return (
    <div className="tf-page" style={{ paddingBottom: 160 }}>
      <div className="tf-page-heading">
        <div>
          <h1>Red Tags</h1>
          <p className="tf-muted">Tap a tag when you open your sealed spare.</p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button type="button" className="tf-button" onClick={loadList}><RefreshCw size={15} /></button>
          <Link className="tf-button" to={`${base}${visitQuery}`}><ArrowLeft size={15} /> Today</Link>
        </div>
      </div>
      {loading && <div className="tf-card" style={{ padding: 16 }}><p className="tf-muted">Loading truck tags…</p></div>}
      {error && <div className="tf-card" style={{ padding: 16 }} role="alert"><p style={{ color: '#b91c1c' }}>{error}</p></div>}
      {!loading && !error && tags.length === 0 && (
        <div className="tf-card" style={{ padding: 16 }}><p className="tf-muted">No red tags assigned to your truck yet.</p></div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {tags.map((t) => (
          <Link key={t.id} to={`${base}/red-tag/${encodeURIComponent(t.tagCode)}${visitQuery}`} className="tf-card" style={{ padding: 14, textDecoration: 'none', color: 'inherit', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15, color: '#09090b' }}>{t.productName}</div>
              <div className="tf-muted" style={{ fontSize: 13 }}>
                {t.packLabel || `${t.packQuantity} ${t.packUnit}`} · {t.tagCode}
              </div>
            </div>
            <span style={{ fontSize: 12, fontWeight: 600, padding: '4px 10px', borderRadius: 999, background: t.state === 'on_bottle' ? '#18181b' : '#f4f4f5', color: t.state === 'on_bottle' ? '#ffffff' : '#3f3f46', border: `1px solid ${t.state === 'on_bottle' ? '#18181b' : '#d4d4d8'}`, whiteSpace: 'nowrap' }}>
              {t.state === 'on_bottle' ? 'Pull tag' : stateLabel(t.state)}
            </span>
          </Link>
        ))}
      </div>
    </div>
  );
}
