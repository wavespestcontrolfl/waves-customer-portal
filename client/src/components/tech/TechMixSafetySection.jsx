// admin-ui-standard: v1
import { useEffect, useMemo, useRef, useState } from 'react';
import { SearchInput } from '../ui/SearchInput';
import { getAdminAuthToken } from '../../lib/adminAuth';

const API = import.meta.env.VITE_API_URL || '';
const TANK_MAX = 5;
const CARD_STYLE = { padding: 14, display: 'grid', gap: 10 };
const ROW_STYLE = { display: 'flex', gap: 8, flexWrap: 'wrap' };
const BTN_STYLE = { minHeight: 44 };

const VERDICT_META = {
  never: { label: 'Never', className: 'tf-alert tf-error' },
  caution: { label: 'Caution', className: 'tf-alert' },
  ok: { label: 'Yes', className: 'tf-card' },
  unknown: { label: 'No rule on file', className: 'tf-alert' },
};

const WALES_STEPS = [
  ['1. Pre-fill', 'Fill tank 25–50% with clean water and start agitation.'],
  ['2. W', 'Wettable powders, WDG, and WSG dry formulations first.'],
  ['3. A', 'Agitate until dry products disperse fully.'],
  ['4. L', 'Liquid flowables and suspension concentrates (SC, FL).'],
  ['5. E', 'Emulsifiable concentrates (EC, EW, oils).'],
  ['6. S', 'Solutions (SL), micronutrients, then surfactants last; top off water.'],
];

function authHeaders() {
  const token = getAdminAuthToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function pairHeadline(pair) {
  const names = `${pair.productAName} + ${pair.productBName}`;
  if (pair.verdict === 'never') return `Do not mix: ${names}. ${pair.reason || 'Do not combine in the same tank.'}`;
  if (pair.verdict === 'caution') return `Caution: ${names}. ${pair.reason || 'Read both labels before mixing.'}`;
  if (pair.verdict === 'ok') return `Approved pair: ${names}. ${pair.reason || 'Follow both labels.'}`;
  return `${names}: No rule on file. Read both labels. Jar test.`;
}

function TankCheckerCard({ products }) {
  const [filter, setFilter] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [tankIds, setTankIds] = useState([]);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [result, setResult] = useState(null);
  const lastRequest = useRef(0);

  const byId = useMemo(() => new Map(products.map((p) => [String(p.id), p])), [products]);
  const selectionKey = useMemo(() => [...new Set(tankIds)].sort().join(','), [tankIds]);
  const shownResult = result && result.key === selectionKey ? result.data : null;
  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return products.filter((p) => !tankIds.includes(String(p.id)) && (!needle || p.name.toLowerCase().includes(needle)));
  }, [products, tankIds, filter]);

  const resetCheck = () => {
    lastRequest.current += 1;
    setChecking(false);
    setResult(null);
    setCheckError('');
  };

  function addSelected() {
    if (!selectedId || tankIds.includes(selectedId) || tankIds.length >= TANK_MAX) return;
    setTankIds((prev) => [...prev, selectedId]);
    setSelectedId('');
    resetCheck();
  }

  async function runCheck() {
    if (tankIds.length < 2) return;
    const request = lastRequest.current + 1;
    lastRequest.current = request;
    const key = selectionKey;
    setChecking(true);
    setResult(null);
    setCheckError('');
    try {
      const qs = encodeURIComponent(tankIds.join(','));
      const res = await fetch(`${API}/api/admin/product-mix-rules/check?productIds=${qs}`, { headers: authHeaders() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      if (!Array.isArray(json?.pairs)) throw new Error('Invalid response');
      if (lastRequest.current === request) setResult({ key, data: json });
    } catch {
      if (lastRequest.current === request) setCheckError('Could not check. Read both labels and jar test before mixing.');
    } finally {
      if (lastRequest.current === request) setChecking(false);
    }
  }

  return (
    <div className="tf-card" style={CARD_STYLE}>
      <div>
        <strong style={{ fontSize: 16 }}>Check a Tank Mix (2 to 5 products)</strong>
        <div className="tf-muted" style={{ fontSize: 13, marginTop: 2 }}>Warnings only — never blocks a visit. Check every product label.</div>
      </div>
      <div style={{ display: 'grid', gap: 8 }}>
        <SearchInput density="touch" aria-label="Filter tank mix products" value={filter} onChange={(e) => { setFilter(e.target.value); setSelectedId(''); }} />
        <div style={ROW_STYLE}>
          <select aria-label="Pick a product to check" className="tf-input" style={{ flex: '1 1 200px', minHeight: 44 }} value={selectedId} onChange={(e) => setSelectedId(e.target.value)} disabled={tankIds.length >= TANK_MAX}>
            <option value="">Pick a product…</option>
            {filtered.map((p) => <option key={p.id} value={String(p.id)}>{p.name}</option>)}
          </select>
          <button type="button" className="tf-button" style={BTN_STYLE} onClick={addSelected} disabled={!selectedId || tankIds.length >= TANK_MAX}>Add</button>
        </div>
      </div>
      {tankIds.length > 0 && (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {tankIds.map((id) => (
            <button key={id} type="button" className="tf-chip" onClick={() => { setTankIds((prev) => prev.filter((item) => item !== id)); resetCheck(); }} aria-label={`Remove ${byId.get(id)?.name || id}`}>
              {byId.get(id)?.name || id} ×
            </button>
          ))}
        </div>
      )}
      <div style={ROW_STYLE}>
        <button type="button" className="tf-button tf-primary" style={BTN_STYLE} onClick={runCheck} disabled={checking || tankIds.length < 2}>
          {checking ? 'Checking…' : 'Check tank mix'}
        </button>
        {tankIds.length > 0 && <button type="button" className="tf-button" style={BTN_STYLE} onClick={() => { setTankIds([]); resetCheck(); }}>Clear</button>}
      </div>
      {checkError && <div role="alert" className="tf-alert tf-error" style={{ padding: '10px 12px' }}>{checkError}</div>}
      {shownResult && (
        <div style={{ display: 'grid', gap: 8 }}>
          {shownResult.pairs.map((pair, idx) => {
            const meta = VERDICT_META[pair.verdict] || VERDICT_META.unknown;
            const extraEntries = Array.isArray(pair.entries) ? pair.entries.slice(1).filter((e) => e?.reason) : [];
            return (
              <div key={`${pair.productAId}-${pair.productBId}-${idx}`} role={pair.verdict === 'never' ? 'alert' : 'status'} className={meta.className} style={{ padding: '10px 12px', display: 'grid', gap: 4 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                  <span className="tf-tag">{meta.label}</span>
                  {pair.jarTestRequired && <span className="tf-tag">Jar test first</span>}
                </div>
                <div style={{ fontSize: 14 }}>{pairHeadline(pair)}</div>
                {extraEntries.length > 0 && (
                  <ul style={{ margin: '4px 0 0', paddingLeft: 18, fontSize: 13, display: 'grid', gap: 2 }}>
                    {extraEntries.map((entry, eIdx) => <li key={eIdx}>{entry.reason}</li>)}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function FieldGuardrailsCard() {
  return (
    <div className="tf-card" style={{ ...CARD_STYLE, fontSize: 14, lineHeight: 1.5 }}>
      <strong style={{ fontSize: 16 }}>Field Mixing Rules</strong>
      <div className="tf-alert" style={{ padding: '8px 10px' }}>
        <strong>Jar test limit:</strong> A jar test proves physical mixing only — not plant safety or label legality.
      </div>
      <div><strong>FlowZone #1 (SPRAY-001):</strong> Turf herbicides only. Plain water rinse will not clear Celsius, Blindside, or Certainty. Use FlowZone #2 or #3 for non-herbicide mixes.</div>
      <div><strong>What pair rules do not catch:</strong> Air temperature heat limits, spray-water pH, and wait days after an oil or sulfur spray. Check every label.</div>
      <div>
        <strong>W-A-L-E-S Mixing Order</strong>
        <div className="tf-muted" style={{ fontSize: 13, marginTop: 2 }}>Product label mixing order always overrides W-A-L-E-S.</div>
        <ol style={{ margin: '6px 0 0', paddingLeft: 18, display: 'grid', gap: 4 }}>
          {WALES_STEPS.map(([code, text]) => <li key={code}><strong>{code}:</strong> {text}</li>)}
        </ol>
      </div>
    </div>
  );
}

export default function TechMixSafetySection({ query = '' }) {
  const [rules, setRules] = useState([]);
  const [products, setProducts] = useState([]);
  const [groups, setGroups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    (async () => {
      try {
        const res = await fetch(`${API}/api/admin/product-mix-rules`, { headers: authHeaders(), signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (!controller.signal.aborted) {
          setRules(Array.isArray(json.rules) ? json.rules : []);
          setProducts(Array.isArray(json.products) ? json.products : []);
          setGroups(Array.isArray(json.groups) ? json.groups : []);
        }
      } catch (err) {
        if (!controller.signal.aborted) setError(err?.message || 'Could not load mix safety rules.');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [retryKey]);

  const groupLabels = useMemo(() => new Map(groups.map((g) => [g.key, g.label])), [groups]);
  const visibleRules = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return rules;
    return rules.filter((r) => [r.productAName, r.productBName, groupLabels.get(r.groupB) || r.groupB, r.verdict, r.reason].join(' ').toLowerCase().includes(needle));
  }, [rules, groupLabels, query]);

  if (loading) return <div className="tf-card" style={{ padding: 16 }}>Loading mix safety rules…</div>;
  if (error) {
    return (
      <div role="alert" className="tf-alert tf-error" style={{ display: 'grid', gap: 8 }}>
        <div>Could not load mix safety rules: {error}</div>
        <div><button type="button" className="tf-button" onClick={() => setRetryKey((k) => k + 1)}>Try again</button></div>
      </div>
    );
  }

  return (
    <div style={{ display: 'grid', gap: 12 }}>
      <TankCheckerCard products={products} />
      <div className="tf-card" style={{ padding: 14, display: 'grid', gap: 8 }}>
        <strong style={{ fontSize: 16 }}>Saved Mix Safety Rules ({visibleRules.length})</strong>
        {visibleRules.length === 0 ? (
          <div className="tf-muted" style={{ fontSize: 14 }}>{query.trim() ? 'No matching mix safety rules.' : 'No mix safety rules on file.'}</div>
        ) : visibleRules.map((rule) => {
          const meta = VERDICT_META[rule.verdict] || VERDICT_META.unknown;
          const target = rule.productBName || groupLabels.get(rule.groupB) || rule.groupB || 'Any product';
          return (
            <div key={rule.id} style={{ borderTop: '1px solid var(--tfx-border, #e7e5e4)', paddingTop: 8, display: 'grid', gap: 4, fontSize: 14 }}>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <span className="tf-tag">{meta.label}</span>
                {rule.jarTestRequired && <span className="tf-tag">Jar test first</span>}
                <strong>{rule.productAName} + {target}</strong>
              </div>
              <div>{rule.reason}</div>
            </div>
          );
        })}
      </div>
      <FieldGuardrailsCard />
    </div>
  );
}
