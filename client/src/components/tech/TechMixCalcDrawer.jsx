import { useEffect, useRef, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { bagWeightForProductName, calcBagBreakdown } from '../../lib/product-use-rates';
import TechProductMixTab from './TechProductMixTab';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function todayEtDate() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
}

function mixCacheKeyFor(reporterId) {
  return `waves_tech_mix_plan_cache_v2:${reporterId || 'anon'}:${todayEtDate()}`;
}

function readCachedPlan(reporterId) {
  try {
    const raw = window.localStorage.getItem(mixCacheKeyFor(reporterId));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function saveCachedPlan(reporterId, plan) {
  try {
    window.localStorage.setItem(mixCacheKeyFor(reporterId), JSON.stringify(plan));
  } catch {
    // Ignore storage quota errors.
  }
}

function floorTenth(n) {
  return Math.floor(Number(n) * 10 + 1e-9) / 10;
}

function strictNonNeg(raw) {
  if (raw === '' || raw === null || raw === undefined) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function computeTopOffLocal(currentGal, targetGal, ratePer1000, carrierGalPer1000, oldFactor) {
  const cur = strictNonNeg(currentGal);
  const tgt = strictNonNeg(targetGal);
  const rate = strictNonNeg(ratePer1000);
  const carrier = strictNonNeg(carrierGalPer1000);
  const factor = strictNonNeg(oldFactor);
  if (cur === null || tgt === null || rate === null || !(rate > 0) || !(carrier > 0) || factor === null) {
    return { error: 'Enter valid non-negative numbers (rate and carrier must be > 0).' };
  }
  if (tgt <= cur) return { error: 'Target gallons must be greater than current gallons.' };
  if (tgt > 110) return { error: 'Target gallons cannot exceed the 110-gal tank capacity.' };
  const effectiveExisting = factor * cur;
  const deficitGal = Math.max(0, tgt - effectiveExisting);
  const targetUnreachable = effectiveExisting > tgt + 1e-6;
  return {
    waterToAdd: Math.round((tgt - cur) * 100) / 100,
    productToAdd: Math.round(((rate / carrier) * deficitGal) * 100) / 100,
    targetUnreachable,
    belowFloor: cur > 0 && cur < 10,
  };
}

function SprayerWarnings({ compatibility }) {
  const warnings = compatibility?.warnings || [];
  if (!warnings.length) return null;
  return warnings.map((w, i) => <div key={`sprayer-${i}`} className="tf-alert">{w.message}</div>);
}

const MIX_CODE_LABELS = {
  PREFILL: 'Pre-fill',
  S: 'S (Solubles)',
  E: 'E (EC/Oils)',
  ADJ: 'Surfactant',
};

function mixOrderMeta(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const sIdx = list.findIndex((s) => s.code === 'S');
  const eIdx = list.findIndex((s) => s.code === 'E');
  const eBeforeS = eIdx >= 0 && sIdx >= 0 && eIdx < sIdx;
  const title = eBeforeS ? 'Tank Mixing Order (W-A-L-E-S)' : 'Tank Mixing Order (Solubles Before Oils)';
  const summary = list.length >= 2
    ? `${list.map((s) => MIX_CODE_LABELS[s.code] || s.code).join(' → ')} (label overrides)`
    : 'Pre-fill → W → A → L → S (Solubles) → E (EC/Oils) → Surfactant (label overrides)';
  return { title, summary };
}

function CollapsibleRuleCard({ title, summary, showLabel, hideLabel, hasDetails, children }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="tf-card tf-card-main">
      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10 }}>
        <h3 style={{ margin: 0, flex: '1 1 auto', minWidth: 0 }}>{title}</h3>
        {hasDetails && (
          <button
            type="button"
            className="tf-button"
            style={{ minHeight: 44, padding: '6px 12px', flexShrink: 0 }}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
          >
            {open ? hideLabel : showLabel}
          </button>
        )}
      </div>
      <p className="tf-muted" style={{ marginTop: 6 }}>{summary}</p>
      {open && hasDetails && children}
    </div>
  );
}

function CollapsibleInlineNote({ summaryLines, showLabel, hideLabel, children }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ marginTop: 10, display: 'grid', gap: 6 }}>
      {open ? children : summaryLines.map((line, idx) => (
        <p key={idx} className="tf-muted" style={{ margin: 0 }}>{line}</p>
      ))}
      <div>
        <button
          type="button"
          className="tf-button"
          style={{ minHeight: 44, padding: '6px 12px' }}
          aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? hideLabel : showLabel}
        </button>
      </div>
    </div>
  );
}

function RouteLoadsCard({ plan }) {
  const loads = plan.estimatedRigLoads || {};
  const tank1 = loads.tank_110_1 || {};
  const tank2 = loads.tank_110_2 || {};
  const flowzone = loads.flowzone_4_gal || {};
  const bg = loads.bg_1_gal || {};
  const lawnSqft = Number(plan.totalLawnSqft || 0).toLocaleString();
  const warnings = plan.routeWarnings || [];
  return (
    <div className="tf-card tf-card-main">
      <h3>Today&apos;s Route Loads ({plan.date})</h3>
      <p className="tf-muted">{plan.stopCount} stops · {lawnSqft} measured lawn sq ft</p>
      <ul className="tf-bullet-list">
        <li><strong>110-gal Tank #1 (Lawn, 2 gal/1k):</strong> {tank1.gallons ?? 0} gal</li>
        <li><strong>110-gal Tank #2 (T&amp;S, 4 gal/1k):</strong> {tank2.treeShrubStops || 0} T&amp;S stop(s) (size from job cards)</li>
        <li><strong>4-gal FlowZone (Pest):</strong> {flowzone.gallons ?? 0} gal ({flowzone.fills ?? 0} fills)</li>
        <li><strong>1-gal B&amp;G (Interior):</strong> {bg.gallons ?? 0} gal</li>
      </ul>
      {warnings.map((w, i) => <div key={i} className="tf-alert">{w}</div>)}
      <SprayerWarnings compatibility={plan.sprayerCompatibility} />
    </div>
  );
}

function RouteTab({ plan, loading }) {
  if (loading && !plan) return <p role="status">Loading morning route mix…</p>;
  if (!plan) return <p className="tf-muted">Connect once to cache today&apos;s morning route mix.</p>;
  const wales = plan.walesOrder || [];
  const rinsate = plan.rinsateRules || [];
  const mixOrder = mixOrderMeta(wales);
  return (
    <div className="tf-stack">
      <RouteLoadsCard plan={plan} />

      <CollapsibleRuleCard
        title={mixOrder.title}
        summary={mixOrder.summary}
        showLabel="Show steps"
        hideLabel="Hide steps"
        hasDetails={wales.length > 0}
      >
        <ol className="tf-step-list">
          {wales.map((s) => <li key={s.step}><strong>{s.code}:</strong> {s.label}</li>)}
        </ol>
      </CollapsibleRuleCard>

      <CollapsibleRuleCard
        title="Leftover & Rinsate Rules"
        summary="Reuse rinsate in next compatible batch; never dump on driveways, curbs, or storm drains."
        showLabel="Show rules"
        hideLabel="Hide rules"
        hasDetails={rinsate.length > 0}
      >
        <ul className="tf-bullet-list">
          {rinsate.map((r, i) => <li key={i}>{r}</li>)}
        </ul>
      </CollapsibleRuleCard>
    </div>
  );
}

function TopOffTab() {
  const [cur, setCur] = useState('20');
  const [tgt, setTgt] = useState('80');
  const [rate, setRate] = useState('1.5');
  const [carrier, setCarrier] = useState('2');
  const [factor, setFactor] = useState('1');
  const result = computeTopOffLocal(cur, tgt, rate, carrier, factor);

  return (
    <div className="tf-card tf-card-main">
      <h3>Partial-Tank Top-Off Guard</h3>
      <p className="tf-muted">Doses only fresh water added (never double-doses).</p>
      <div className="tf-calc-grid">
        <label>Current gal<input type="number" className="tf-input" value={cur} onChange={(e) => setCur(e.target.value)} /></label>
        <label>Target gal<input type="number" className="tf-input" value={tgt} onChange={(e) => setTgt(e.target.value)} /></label>
        <label>Rate / 1,000 sq ft<input type="number" step="0.1" className="tf-input" value={rate} onChange={(e) => setRate(e.target.value)} /></label>
        <label>Carrier gal / 1,000<input type="number" step="0.5" className="tf-input" value={carrier} onChange={(e) => setCarrier(e.target.value)} /></label>
        <label>Old mix strength (1=normal, 0=water)<input type="number" step="0.1" className="tf-input" value={factor} onChange={(e) => setFactor(e.target.value)} /></label>
      </div>
      {result.error
        ? <p className="tf-alert tf-error">{result.error}</p>
        : (
          <div className="tf-alert">
            <strong>Add {result.waterToAdd} gal water + {result.productToAdd} units product.</strong>
            {result.targetUnreachable && <div>Existing mix is hotter than target — add clean water to a higher volume or spray out first.</div>}
            {result.belowFloor && <div>Below 10-gal floor on 110-gal rig — spray out on labeled border first.</div>}
          </div>
        )}
    </div>
  );
}

const FALLBACK_SPREADER_CATALOG = {
  spreader: 'LESCO rotary',
  firstUseRule: 'First-use weigh test: weigh product in and out over a known area (4,000+ sq ft) at normal pace; adjust by (target - measured) / 0.6 notches, rounded down. Never re-treat a lean Atrazine lawn.',
  handheldRule: 'LESCO 5 lb handheld (model 1235445) uses a 1-5 dial that never maps to the 0-24 push-spreader scale. Weigh the exact dose and spread in two crossing passes.',
  rows: [{ productMatch: 'LESCO 10-0-22', lbPer1000: 4.5, setting: 12, settingLabel: '#12', basis: 'tested', basisLabel: 'Field tested' }],
  weighTestOnly: [],
  noNumber: [],
};

function buildSpreaderOptions(catalog) {
  const map = new Map();
  for (const row of catalog.rows || []) {
    const entry = map.get(row.productMatch) || { key: row.productMatch, rows: [], weighTestOnly: null, noNumber: null };
    entry.rows.push(row);
    map.set(row.productMatch, entry);
  }
  for (const item of catalog.weighTestOnly || []) {
    const entry = map.get(item.productMatch) || { key: item.productMatch, rows: [], weighTestOnly: null, noNumber: null };
    entry.weighTestOnly = item;
    map.set(item.productMatch, entry);
  }
  for (const item of catalog.noNumber || []) {
    const entry = map.get(item.productMatch) || { key: item.productMatch, rows: [], weighTestOnly: null, noNumber: null };
    entry.noNumber = item;
    map.set(item.productMatch, entry);
  }
  return [...map.values()];
}

function matchSpreaderRowForRate(rows, rate) {
  const num = Number(rate);
  if (!(num > 0) || !rows.length) return null;
  return rows
    .map((row) => ({ row, off: Math.abs(row.lbPer1000 - num) / row.lbPer1000 }))
    .filter(({ off }) => off <= 0.03 + 1e-9)
    .sort((a, b) => a.off - b.off)[0]?.row || null;
}

function formatSpreaderSummary({ matchedRow, picked, rateLb }) {
  if (matchedRow) {
    const weighSuffix = matchedRow.basis !== 'tested' && matchedRow.basis !== 'field_tested'
      ? ' — weigh test at first use.'
      : '.';
    const noteSuffix = matchedRow.note ? ` ${matchedRow.note}` : '';
    return `LESCO ${matchedRow.settingLabel} (${matchedRow.basisLabel.toLowerCase()}) for ${matchedRow.productMatch} at ${matchedRow.lbPer1000} lb/1,000${weighSuffix}${noteSuffix}`;
  }
  if (picked?.noNumber) return picked.noNumber.reason;
  if (picked?.weighTestOnly && !picked.rows.length) return picked.weighTestOnly.reason;
  if (picked?.rows?.length) {
    const listed = picked.rows.map((r) => `${r.settingLabel} at ${r.lbPer1000} lb (${r.basisLabel})`).join(', ');
    return `No dial number at ${rateLb || 'this'} lb/1,000 — weigh test. Listed rates for ${picked.key}: ${listed}.`;
  }
  return 'LESCO #12 is field-tested for 10-0-22 at 4.5 lb/1,000; weigh-test other settings.';
}

function optionBagWeight(picked, selectedProduct) {
  const fromCatalog = picked?.rows?.[0]?.bagWeightLb ?? picked?.weighTestOnly?.bagWeightLb ?? picked?.noNumber?.bagWeightLb ?? null;
  return bagWeightForProductName(selectedProduct, fromCatalog);
}

function SpreaderCalibrationRules({ firstUseRule, handheldRule }) {
  if (!firstUseRule && !handheldRule) return null;
  const summaryLines = [];
  if (firstUseRule) summaryLines.push('First use: weigh-test over 4,000+ sq ft. Never re-treat a lean Atrazine lawn.');
  if (handheldRule) summaryLines.push('LESCO 5 lb handheld (1–5 dial) never maps to 0–24 push scale — weigh dose.');
  return (
    <CollapsibleInlineNote
      summaryLines={summaryLines}
      showLabel="Calibration steps"
      hideLabel="Hide steps"
    >
      {firstUseRule && <p className="tf-muted">{firstUseRule}</p>}
      {handheldRule && <p className="tf-muted">{handheldRule}</p>}
    </CollapsibleInlineNote>
  );
}

function TreeShrubPanel() {
  const [canopyFt, setCanopyFt] = useState('12');
  const [bedSqft, setBedSqft] = useState('400');
  const palmLb = Number(canopyFt) > 0 ? floorTenth((Number(canopyFt) * Number(canopyFt)) / 105) : 0;
  const bed13013 = Math.round(((Number(bedSqft) || 0) / 100) * 0.75 * 100) / 100;
  const bed8012 = Math.round(((Number(bedSqft) || 0) / 100) * 1.25 * 100) / 100;

  return (
    <div className="tf-card tf-card-main">
      <h3>Tree &amp; Shrub: Palm Canopy &amp; Beds</h3>
      <div className="tf-calc-grid">
        <label>Palm canopy width (ft)<input type="number" className="tf-input" value={canopyFt} onChange={(e) => setCanopyFt(e.target.value)} /></label>
        <label>Bed area (sq ft)<input type="number" className="tf-input" value={bedSqft} onChange={(e) => setBedSqft(e.target.value)} /></label>
      </div>
      <ul className="tf-bullet-list">
        <li><strong>Palm dose (width² ÷ 105, floor 0.1):</strong> {palmLb} lb (8-0-12 non-blackout; 0-0-16 summer)</li>
        <li><strong>Bed 13-0-13 (0.75 lb/100):</strong> {bed13013} lb · <strong>Bed 8-0-12 cap (1.25 lb/100):</strong> {bed8012} lb</li>
      </ul>
      <CollapsibleInlineNote
        summaryLines={['Soil drench: verify DBH vs height label rules before dosing.']}
        showLabel="Soil drench rates"
        hideLabel="Hide rates"
      >
        <p className="tf-muted">
          <strong>Soil drench bands:</strong> Merit 2F 0.1–0.2 fl oz/in DBH or ft height (trees &ge;15 in DBH have separate borer label directions); Zylam single shrubs/sagos ONLY 0.18–0.4 fl oz/ft height (never DBH); Sequestar up to 2 oz/100 sq ft or 2 oz/in DBH.
        </p>
      </CollapsibleInlineNote>
    </div>
  );
}

function SpreaderAndTsTab({ plan }) {
  const catalog = plan?.calculators?.spreaderCatalog || FALLBACK_SPREADER_CATALOG;
  const options = buildSpreaderOptions(catalog);
  const [selectedProduct, setSelectedProduct] = useState('LESCO 10-0-22');
  const [lawnSqft, setLawnSqft] = useState('30000');
  const [rateLb, setRateLb] = useState('4.5');

  const picked = options.find((o) => o.key === selectedProduct) || null;
  const matchedRow = picked ? matchSpreaderRowForRate(picked.rows, rateLb) : null;
  const bagWeightLb = optionBagWeight(picked, selectedProduct);
  const { totalLb, wholeBags: bags, leftoverLb } = calcBagBreakdown(((Number(lawnSqft) || 0) / 1000) * (Number(rateLb) || 0), bagWeightLb);
  const dialSummary = formatSpreaderSummary({ matchedRow, picked, rateLb });
  const leftoverText = leftoverLb > 0 ? ` (${leftoverLb} lb leftover)` : '';

  function handleProductChange(nextKey) {
    setSelectedProduct(nextKey);
    const entry = options.find((o) => o.key === nextKey);
    if (entry?.rows?.length === 1) {
      setRateLb(String(entry.rows[0].lbPer1000));
    }
  }

  return (
    <div className="tf-stack">
      <div className="tf-card tf-card-main">
        <h3>Lawn Spreader ({bagWeightLb}-lb Bags)</h3>
        <div className="tf-calc-grid">
          <label>
            Granular product
            <select
              aria-label="Granular product"
              className="tf-input"
              value={selectedProduct}
              onChange={(e) => handleProductChange(e.target.value)}
            >
              <option value="">Custom rate only</option>
              {options.map((opt) => (
                <option key={opt.key} value={opt.key}>{opt.key}</option>
              ))}
            </select>
          </label>
          <label>Total sq ft<input type="number" className="tf-input" value={lawnSqft} onChange={(e) => setLawnSqft(e.target.value)} /></label>
          <label>Rate (lb / 1,000)<input type="number" step="0.1" className="tf-input" value={rateLb} onChange={(e) => setRateLb(e.target.value)} /></label>
        </div>
        <p className="tf-alert">
          <strong>
            {totalLb} lb total → {bags} whole {bagWeightLb}-lb bag(s){leftoverText}.
          </strong>{' '}
          {dialSummary}
        </p>
        <SpreaderCalibrationRules
          firstUseRule={catalog.firstUseRule}
          handheldRule={catalog.handheldRule}
        />
      </div>

      <TreeShrubPanel />
    </div>
  );
}

function FlagTipTab({ serviceId }) {
  const [kind, setKind] = useState('missing_rate');
  const [note, setNote] = useState('');
  const [status, setStatus] = useState('');
  const [sending, setSending] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    if (!note.trim()) return;
    setSending(true);
    setStatus('');
    try {
      const token = getAdminAuthToken();
      const res = await fetch(`${API_BASE}/tech/sos/field-flag`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, note: note.trim(), serviceId }),
      });
      if (!res.ok) throw new Error('Failed to save');
      setNote('');
      setStatus('Sent to Adam so every future tech gets the fix.');
    } catch {
      setStatus('Could not send right now — try again when signal returns.');
    } finally {
      setSending(false);
    }
  }

  return (
    <form className="tf-card tf-card-main" onSubmit={handleSubmit}>
      <h3>Flag Missing Rate or Field Tip</h3>
      <div className="tf-pill-grid">
        {[
          ['missing_rate', 'Missing label rate'],
          ['wrong_match', 'Wrong match'],
          ['gate_tip', 'Gate tip'],
          ['low_stock', 'Low stock'],
        ].map(([id, label]) => (
          <button key={id} type="button" className={`tf-chip ${kind === id ? 'tf-chip-active' : ''}`} onClick={() => setKind(id)}>{label}</button>
        ))}
      </div>
      <input
        type="text"
        className="tf-input"
        placeholder="What is missing or needs updating?"
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <div className="tf-actions">
        <button type="submit" className="tf-button tf-primary" disabled={sending || !note.trim()}>
          {sending ? 'Sending…' : 'Send Tip to Adam'}
        </button>
      </div>
      {status && <p role="status" className="tf-alert">{status}</p>}
    </form>
  );
}

const MIX_TABS = [
  ['route', 'Morning Mix'],
  ['product', 'Product Mix'],
  ['topoff', 'Top-Off'],
  ['spreader', 'Spreader & T&S'],
  ['flag', 'Flag Rate / Tip'],
];

function MixToolTabs({ tab, setTab }) {
  const tabRefs = useRef({});
  useEffect(() => {
    tabRefs.current[tab]?.scrollIntoView?.({ block: 'nearest', inline: 'center' });
  }, [tab]);

  function handleTabKeyDown(event, idx) {
    let nextIdx = null;
    if (event.key === 'ArrowRight') nextIdx = (idx + 1) % MIX_TABS.length;
    else if (event.key === 'ArrowLeft') nextIdx = (idx - 1 + MIX_TABS.length) % MIX_TABS.length;
    else if (event.key === 'Home') nextIdx = 0;
    else if (event.key === 'End') nextIdx = MIX_TABS.length - 1;
    if (nextIdx === null) return;
    event.preventDefault();
    const [nextId] = MIX_TABS[nextIdx];
    setTab(nextId);
    tabRefs.current[nextId]?.focus();
  }

  return (
    <div className="tf-mix-tabs-wrap">
      <div className="tf-mix-tabs" role="tablist" aria-label="Mix tools">
        {MIX_TABS.map(([id, label], idx) => (
          <button
            key={id}
            ref={(el) => { tabRefs.current[id] = el; }}
            type="button"
            role="tab"
            tabIndex={tab === id ? 0 : -1}
            aria-selected={tab === id}
            className={`tf-chip tf-mix-tab ${tab === id ? 'tf-chip-active' : ''}`}
            onClick={() => setTab(id)}
            onKeyDown={(e) => handleTabKeyDown(e, idx)}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

export default function TechMixCalcDrawer({ open, onClose, serviceId = null, reporterId = null, serviceLine = null }) {
  const [tab, setTab] = useState('route');
  const [plan, setPlan] = useState(() => readCachedPlan(reporterId));
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    setPlan(readCachedPlan(reporterId));
  }, [reporterId]);

  useEffect(() => {
    if (!open) return undefined;
    const today = todayEtDate();
    setPlan((prev) => (prev && prev.date === today ? prev : readCachedPlan(reporterId)));
    let active = true;
    setLoading(true);
    const token = getAdminAuthToken();
    fetch(`${API_BASE}/tech/mix-plan`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active || !data) return;
        setPlan(data);
        saveCachedPlan(reporterId, data);
      })
      .catch(() => {})
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [open, reporterId]);

  if (!open) return null;
  const activeServiceLine = serviceLine || (serviceId && plan?.stopServiceLines?.[serviceId]) || null;

  return (
    <div className="tf-drawer-backdrop" role="dialog" aria-modal="true" aria-label="Mix and Calculators">
      <div className="tf-drawer tf-mix-drawer">
        <div className="tf-drawer-head">
          <strong>Mix, Top-Off &amp; Spreader</strong>
          <button type="button" className="tf-button" onClick={onClose}>Close</button>
        </div>
        <div className="tf-drawer-body">
          <MixToolTabs tab={tab} setTab={setTab} />
          {tab === 'route' && <RouteTab plan={plan} loading={loading} />}
          {tab === 'product' && <TechProductMixTab serviceLine={activeServiceLine} />}
          {tab === 'topoff' && <TopOffTab />}
          {tab === 'spreader' && <SpreaderAndTsTab plan={plan} />}
          {tab === 'flag' && <FlagTipTab serviceId={serviceId} />}
        </div>
      </div>
    </div>
  );
}
