// admin-ui-standard: v1
import { useEffect, useMemo, useState } from 'react';
import { SearchInput } from '../ui/SearchInput';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { SPRAYER_PRESETS, computeSiteMix } from '../../lib/product-use-rates';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const CACHE_KEY = 'waves_tech_inventory_mix_products_v1';

function readCachedProducts() {
  try {
    const raw = window.localStorage.getItem(CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCachedProducts(items) {
  try {
    window.localStorage.setItem(CACHE_KEY, JSON.stringify(items));
  } catch {
    // Ignore storage quota errors.
  }
}

function defaultInputForBasis(site) {
  if (!site) return 'gallons';
  if (site.basis === 'per_1000' && /^lbs?$/i.test(site.unit) && !site.carrierGalPer1000) return 'sqft';
  if (site.basis === 'per_100_bed') return 'bedSqft';
  if (site.basis === 'per_dbh_in') return 'dbhIn';
  if (site.basis === 'per_shrub_ft') return 'shrubHeightFt';
  if (site.basis === 'direct') return 'direct';
  return 'gallons';
}

function SiteInputs({ site, inputMode, state, setState }) {
  if (inputMode === 'direct') return null;
  if (inputMode === 'sqft' || inputMode === 'bedSqft') {
    const label = inputMode === 'bedSqft' ? 'Bed area (sq ft)' : 'Lawn area (sq ft)';
    const key = inputMode === 'bedSqft' ? 'bedSqft' : 'sqft';
    return (
      <label>
        {label}
        <input type="number" className="tf-input" value={state[key]} onChange={(e) => setState((s) => ({ ...s, [key]: e.target.value }))} />
      </label>
    );
  }
  if (inputMode === 'dbhIn' || inputMode === 'shrubHeightFt') {
    const isDbh = inputMode === 'dbhIn';
    return (
      <label>
        {isDbh ? 'Tree trunk diameter (in DBH)' : 'Shrub / sago height (ft)'}
        <input type="number" step="0.5" className="tf-input" value={state[inputMode]} onChange={(e) => setState((s) => ({ ...s, [inputMode]: e.target.value }))} />
      </label>
    );
  }
  return (
    <>
      <div className="tf-pill-grid" role="group" aria-label="Sprayer tank size">
        {SPRAYER_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            className={`tf-chip ${Number(state.gallons) === preset.gallons ? 'tf-chip-active' : ''}`}
            onClick={() => setState((s) => ({ ...s, gallons: String(preset.gallons) }))}
          >
            {preset.label}
          </button>
        ))}
      </div>
      <div className="tf-calc-grid">
        <label>
          Tank gallons
          <input type="number" step="0.5" className="tf-input" value={state.gallons} onChange={(e) => setState((s) => ({ ...s, gallons: e.target.value }))} />
        </label>
        {site?.basis === 'per_1000' && (
          <label>
            Carrier (gal / 1,000 sq ft)
            <input type="number" step="0.5" className="tf-input" value={state.carrier} onChange={(e) => setState((s) => ({ ...s, carrier: e.target.value }))} />
          </label>
        )}
      </div>
    </>
  );
}

function rateBoundWarnings(site, rate, carrier) {
  const out = [];
  const numRate = Number(rate);
  if (site?.rateMin > 0 && Number.isFinite(numRate) && numRate < Number(site.rateMin) - 1e-6) {
    out.push(`Rate (${rate} ${site.unit}) is below site minimum (${site.rateMin} ${site.unit}).`);
  }
  if (site?.rateMax > 0 && Number.isFinite(numRate) && numRate > Number(site.rateMax) + 1e-6) {
    out.push(`Rate (${rate} ${site.unit}) exceeds site maximum (${site.rateMax} ${site.unit}).`);
  }
  if (site?.carrierGalPer1000 > 0 && Number(carrier) > 0 && Number(carrier) < Number(site.carrierGalPer1000)) {
    out.push(`Label requires at least ${site.carrierGalPer1000} gal/1,000 sq ft for ${site.siteLabel}.`);
  }
  return out;
}

function collectUiWarnings(product, site, rate, serviceLine, carrier) {
  const warnings = [];
  if (product?.burnOrSiteWarning) warnings.push(product.burnOrSiteWarning);
  if (product?.labelVerified === false) warnings.push('Unverified catalog label — verify rate on the container before mixing.');
  if (serviceLine && site?.serviceLines?.length && !site.serviceLines.includes(serviceLine)) {
    warnings.push(`Use site (${site.siteLabel}) is outside this visit's ${serviceLine.replace('_', ' ')} service line.`);
  }
  return [...warnings, ...rateBoundWarnings(site, rate, carrier)];
}

function MixResultBanner({ result, site, rate, product, serviceLine, carrier }) {
  if (!result) return null;
  if (result.error) return <p className="tf-alert tf-error">{result.error}</p>;
  const warnings = collectUiWarnings(product, site, rate, serviceLine, carrier);
  return (
    <div className="tf-stack">
      <div className="tf-alert">
        <strong>Add {result.formatted}</strong>
        {result.wholeBags > 0 && (
          <div>
            {result.wholeBags} whole {result.bagWeightLb}-lb bag(s)
            {result.leftoverLb > 0 ? ` (${result.leftoverLb} lb leftover)` : ''}
          </div>
        )}
        {result.coverageSqft > 0 && <div>Covers ~{result.coverageSqft.toLocaleString()} sq ft at selected carrier volume.</div>}
        <div className="tf-muted">{result.formula}</div>
      </div>
      {warnings.map((w, idx) => (
        <div key={idx} className={`tf-alert ${/NON-SELECTIVE|Office only|Never/i.test(w) ? 'tf-error' : ''}`}>{w}</div>
      ))}
    </div>
  );
}

function useInventoryProducts(serviceLine) {
  const [products, setProducts] = useState(() => readCachedProducts());
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setFailed(false);
    const qs = serviceLine ? `&serviceLine=${encodeURIComponent(serviceLine)}` : '';
    fetch(`${API_BASE}/tech/knowledge/reference?section=products${qs}`, {
      headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!active) return;
        if (!Array.isArray(data?.products)) { setFailed(true); return; }
        setProducts(data.products);
        saveCachedProducts(data.products);
      })
      .catch(() => { if (active) setFailed(true); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [serviceLine]);

  return { products, loading, failed };
}

// Another service's rate is shown only once the technician picks it: with no use for this kind of visit, nothing opens.
const fitsLine = (site, serviceLine) => !serviceLine || !!site.serviceLines?.includes(serviceLine);

function UseSitePicker({ sites, value, onPick }) {
  return (
    <label>
      Use site
      <select aria-label="Use site" className="tf-input" value={value} onChange={(e) => onPick(e.target.value)}>
        {!value && <option value="">Pick a use</option>}
        {sites.map((row) => <option key={row.site} value={row.site}>{row.siteLabel}</option>)}
      </select>
    </label>
  );
}

function NoRateNote({ product, sites, onPick }) {
  const note = sites.length ? 'No rate on file for this kind of visit. Check the label.' : 'Check product label for current application rate.';
  return (
    <div className="tf-stack" style={{ marginTop: 10 }}>
      <div className="tf-alert">{product.rateNote || note}</div>
      {sites.length > 0 && <UseSitePicker sites={sites} value="" onPick={onPick} />}
      {product.burnOrSiteWarning && <div className="tf-alert tf-error">{product.burnOrSiteWarning}</div>}
    </div>
  );
}

function ProductSiteCalculator({ product, sites, site, setSiteKey, rate, setRate, inputs, setInputs, serviceLine }) {
  const inputMode = defaultInputForBasis(site);
  const result = useMemo(() => computeSiteMix({
    product,
    site,
    rate,
    gallons: inputMode === 'gallons' ? (Number(inputs.gallons) || 0) : 0,
    sqft: inputMode === 'sqft' ? (Number(inputs.sqft) || 0) : 0,
    bedSqft: inputMode === 'bedSqft' ? (Number(inputs.bedSqft) || 0) : 0,
    dbhIn: inputMode === 'dbhIn' ? (Number(inputs.dbhIn) || 0) : 0,
    shrubHeightFt: inputMode === 'shrubHeightFt' ? (Number(inputs.shrubHeightFt) || 0) : 0,
    carrier: site.basis === 'per_1000' ? (Number(inputs.carrier) || null) : null,
  }), [product, site, rate, inputs]);

  return (
    <div className="tf-stack" style={{ marginTop: 10 }}>
      {(sites.length > 1 || !fitsLine(site, serviceLine)) && <UseSitePicker sites={sites} value={site.site} onPick={setSiteKey} />}
      <label>
        Rate ({site.unit} · label {site.rateMin === site.rateMax ? site.rateMin : `${site.rateMin}–${site.rateMax}`})
        <input type="number" step="0.001" className="tf-input" value={rate} onChange={(e) => setRate(e.target.value)} />
      </label>
      <SiteInputs site={site} inputMode={inputMode} state={inputs} setState={setInputs} />
      <MixResultBanner result={result} site={site} rate={rate} product={product} serviceLine={serviceLine} carrier={inputs.carrier} />
      {site.note && <p className="tf-muted">{site.note}</p>}
    </div>
  );
}

function InventoryLoadNote({ failed, saved }) {
  if (!failed) return null;
  return (
    <div role="alert" className="tf-alert">
      {saved ? 'Inventory could not be refreshed. This is the list saved on this device.' : 'Inventory could not be loaded. Reopen this tab to try again.'}
    </div>
  );
}

export default function TechProductMixTab({ serviceLine = null }) {
  const { products, loading, failed } = useInventoryProducts(serviceLine);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [siteKey, setSiteKey] = useState('');
  const [rate, setRate] = useState('');
  const [inputs, setInputs] = useState({ gallons: '4', sqft: '10000', bedSqft: '400', dbhIn: '10', shrubHeightFt: '4', carrier: '2' });

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = products.filter((p) => !q || `${p.name} ${p.activeIngredient || ''} ${p.category || ''}`.toLowerCase().includes(q));
    return [...list].sort((a, b) => Number(Boolean(b.inStock)) - Number(Boolean(a.inStock)) || a.name.localeCompare(b.name));
  }, [products, query]);

  const product = useMemo(() => filtered.find((p) => p.id === selectedId) || filtered[0] || null, [filtered, selectedId]);
  const sites = product?.useSiteRates || [];
  const site = useMemo(() => sites.find((s) => s.site === siteKey) || sites.find((s) => fitsLine(s, serviceLine)) || null, [sites, siteKey, serviceLine]);

  useEffect(() => {
    if (!site) return;
    setRate(String(site.defaultRate ?? ''));
    if (site.carrierGalPer1000) setInputs((prev) => ({ ...prev, carrier: String(site.carrierGalPer1000) }));
  }, [site]);

  return (
    <div className="tf-stack">
      <InventoryLoadNote failed={failed} saved={products.length > 0} />
      <div className="tf-card tf-card-main">
        <h3>All-Inventory Mix Calculator</h3>
        <p className="tf-muted">Pick any active chemical to compute tank, surfactant (% v/v), or bag amounts (no mL for sprays).</p>
        <div className="tf-stack">
          <SearchInput density="touch" aria-label="Search chemical" value={query} onChange={(e) => setQuery(e.target.value)} />
          <label>
            Product ({filtered.length})
            <select aria-label="Inventory product" className="tf-input" value={product?.id || ''} onChange={(e) => { setSelectedId(e.target.value); setSiteKey(''); }}>
              {!filtered.length && <option value="">{loading ? 'Loading inventory…' : 'No matching products'}</option>}
              {filtered.map((item) => <option key={item.id} value={item.id}>{item.name}{item.inStock ? ' (in stock)' : ''}</option>)}
            </select>
          </label>
        </div>
        {product && site && (
          <ProductSiteCalculator
            product={product} sites={sites} site={site} setSiteKey={setSiteKey}
            rate={rate} setRate={setRate} inputs={inputs} setInputs={setInputs} serviceLine={serviceLine}
          />
        )}
        {product && !site && <NoRateNote product={product} sites={sites} onPick={setSiteKey} />}
      </div>
    </div>
  );
}
