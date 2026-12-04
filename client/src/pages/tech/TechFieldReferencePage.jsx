import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft, BookMarked, ChevronDown, ChevronRight, Search } from 'lucide-react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { useTechBasePath } from '../../components/tech/techBasePath';
import { SPRAYERS } from '../../lib/protocol-mix-amounts';
import { formatGenericTag } from '../../lib/approved-product-generics';
import TechMixSafetySection from '../../components/tech/TechMixSafetySection';

const API = import.meta.env.VITE_API_URL || '';

const SECTIONS = [
  { key: 'all', label: 'All' },
  { key: 'articles', label: 'SOPs' },
  { key: 'protocols', label: 'Protocols' },
  { key: 'products', label: 'Products' },
  { key: 'species', label: 'Pest ID' },
];

function flattenReference(data) {
  const articles = (data.articles || []).map((item) => ({
    uid: `article:${item.id}`,
    kind: 'articles',
    badge: 'SOP',
    title: item.title,
    subtitle: item.category,
    searchText: [item.title, item.category, item.summary, item.content, ...(item.tags || [])].join(' ').toLowerCase(),
    data: item,
  }));
  const protocols = (data.protocols || []).map((item) => ({
    uid: `protocol:${item.id}`,
    kind: 'protocols',
    badge: 'Protocol',
    title: item.title,
    subtitle: `${(item.visits || []).length} visit${(item.visits || []).length === 1 ? '' : 's'}`,
    searchText: [
      item.title,
      item.category,
      ...(item.notes || []),
      ...(item.safetyRules || []),
      ...(item.visits || []).map((v) => [
        v.visitType,
        v.mainGoal,
        ...(v.productHints || []),
        v.primary,
        v.secondary,
        v.notes,
        ...(v.mixRates || []).map((r) => [r.product, r.generic, r.where, r.dose, r.sprayVolume, r.limit, r.epa].filter(Boolean).join(' ')),
        v.labelFacts?.rate,
        v.labelFacts?.limit,
        v.labelFacts?.safety,
      ].filter(Boolean).join(' ')),
    ].join(' ').toLowerCase(),
    data: item,
  }));
  const products = (data.products || []).map((item) => ({
    uid: `product:${item.id}`,
    kind: 'products',
    badge: item.restrictedUse ? 'RUP' : (item.signalWord || 'Product'),
    title: item.name,
    subtitle: [item.activeIngredient, item.moaGroup ? `MOA ${item.moaGroup}` : null].filter(Boolean).join(' · '),
    searchText: [
      item.name,
      item.category,
      item.activeIngredient,
      item.moaGroup,
      item.signalWord,
      item.spreader ? 'spreader dial' : null,
      ...(item.spreader?.rows || []).map((r) => `${r.settingLabel} ${r.lbPer1000} lb ${r.basisLabel}`),
      item.spreader?.weighTestOnly?.reason,
      item.spreader?.noNumber?.reason,
    ].filter(Boolean).join(' ').toLowerCase(),
    data: item,
  }));
  const species = (data.species || []).map((item) => ({
    uid: `species:${item.id}`,
    kind: 'species',
    badge: item.verdict || 'Species',
    title: item.title,
    subtitle: item.category,
    searchText: [item.title, item.category, item.verdict, item.whatItMeans, item.techNotes, ...(item.aliases || [])].join(' ').toLowerCase(),
    data: item,
  }));
  return { articles, protocols, products, species, all: [...articles, ...protocols, ...products, ...species] };
}

function ProductSpreaderBlock({ spreader }) {
  if (!spreader) return null;
  const hasUntested = (spreader.rows || []).some((r) => r.basis !== 'tested' && r.basis !== 'field_tested');
  return (
    <div style={{ padding: '8px 10px', border: '1px solid var(--tfx-border, #e7e5e4)', borderRadius: 4, display: 'grid', gap: 6 }}>
      <strong>Spreader Dial Settings ({spreader.spreader})</strong>
      {(spreader.rows || []).map((row, idx) => (
        <div key={`${row.lbPer1000}-${idx}`} style={{ display: 'grid', gap: 2 }}>
          <div>
            <strong>{row.settingLabel}</strong> at {row.lbPer1000} lb / 1,000 sq ft{' '}
            <span className="tf-tag">{row.basisLabel}</span>
            {row.testedBy ? <span className="tf-muted"> · Tested by {row.testedBy}</span> : null}
          </div>
          {row.note && <div className="tf-muted">{row.note}</div>}
        </div>
      ))}
      {spreader.weighTestOnly && <div>{spreader.weighTestOnly.reason}</div>}
      {spreader.noNumber && <div>{spreader.noNumber.reason}</div>}
      {hasUntested && spreader.firstUseRule && <div className="tf-muted">{spreader.firstUseRule}</div>}
      {spreader.handheldRule && <div className="tf-muted">{spreader.handheldRule}</div>}
    </div>
  );
}

function ProductBody({ product }) {
  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 10, fontSize: 14, lineHeight: 1.5 }}>
      {product.restrictedUse && (
        <div className="tf-alert tf-error" style={{ padding: '8px 10px' }}>
          Restricted Use Pesticide (RUP) — check license and label before applying.
        </div>
      )}
      {product.defaultRate ? (
        <div>
          <strong>Verified Label Rate:</strong> {product.defaultRate} {product.defaultUnit || ''}
        </div>
      ) : (
        <div className="tf-alert" style={{ padding: '8px 10px' }}>
          {product.rateNote || 'Check product label for current application rate.'}
        </div>
      )}
      <ProductSpreaderBlock spreader={product.spreader} />
      {product.formulation && <div><strong>Formulation:</strong> {product.formulation}</div>}
      {product.reentry && <div><strong>Re-entry:</strong> {product.reentry}</div>}
      {product.reiHours && <div><strong>REI:</strong> {product.reiHours} hrs</div>}
      {product.rainFreeHours != null && <div><strong>Rain-free:</strong> {product.rainFreeHours} hrs</div>}
      {product.maxWindMph != null && <div><strong>Max wind:</strong> {product.maxWindMph} mph</div>}
      {product.pollinatorPrecautions && <div><strong>Pollinators:</strong> {product.pollinatorPrecautions}</div>}
      {product.compatibilityNotes && <div><strong>Tank notes:</strong> {product.compatibilityNotes}</div>}
      {(product.labelUrl || product.sdsUrl) && (
        <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 4 }}>
          {product.labelUrl && (
            <a href={product.labelUrl} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'underline' }}>
              Product Label
            </a>
          )}
          {product.sdsUrl && (
            <a href={product.sdsUrl} target="_blank" rel="noopener noreferrer" style={{ textDecoration: 'underline' }}>
              SDS Sheet
            </a>
          )}
        </div>
      )}
    </div>
  );
}

function formatRefMixAmount(amount, unit, amountMax) {
  const trim = (n) => String(Number(n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : n >= 1 ? 2 : 3)));
  const hi = amountMax > amount ? amountMax : amount;
  const div = (unit === 'g' && hi >= 1000) ? 1000 : (unit === 'fl oz' && hi >= 128) ? 128 : 1;
  const outUnit = (unit === 'g' && div === 1000) ? 'kg' : (unit === 'fl oz' && div === 128) ? 'gal' : unit;
  return amountMax > amount ? `${trim(amount / div)} to ${trim(amountMax / div)} ${outUnit}` : `${trim(amount / div)} ${outUnit}`;
}

function ReferenceMixList({ mixRates }) {
  if (!Array.isArray(mixRates) || !mixRates.length) return null;
  return (
    <div style={{ display: 'grid', gap: 6, marginTop: 4 }}>
      <strong>Mix &amp; Dosing</strong>
      {mixRates.map((row, idx) => {
        const tankAmounts = row.perGallon?.amount > 0 && row.perGallon?.unit && Array.isArray(row.sprayers)
          ? SPRAYERS.filter((s) => row.sprayers.includes(s.key)).map((s) => `${s.label}: ${formatRefMixAmount(row.perGallon.amount * s.gallons, row.perGallon.unit, row.perGallon.amountMax ? row.perGallon.amountMax * s.gallons : 0)}`)
          : [];
        return (
          <div key={`${row.product}-${idx}`} style={{ padding: '6px 8px', border: '1px solid var(--tfx-border, #e7e5e4)', borderRadius: 4 }}>
            <div>
              <strong>{row.product}</strong>
              {row.generic ? <span className="tf-muted">{formatGenericTag(row.generic)}</span> : null}
            </div>
            {row.where && <div className="tf-muted">{row.where}</div>}
            {tankAmounts.length > 0 && <div>{tankAmounts.join(' · ')}</div>}
            {row.dose && <div>Dose: {row.dose}</div>}
            {row.spreader?.text && <div style={{ fontWeight: 500 }}>{row.spreader.text}</div>}
            {row.sprayVolume && <div className="tf-muted">{row.sprayVolume}</div>}
            {row.limit && <div className="tf-muted">{row.limit}</div>}
          </div>
        );
      })}
    </div>
  );
}

function ProtocolVisitBlock({ visit }) {
  const facts = visit.labelFacts;
  return (
    <div style={{ borderTop: '1px solid var(--tfx-border, #e7e5e4)', paddingTop: 8, display: 'grid', gap: 4 }}>
      <strong>
        Visit {visit.visit}
        {visit.month ? ` (${visit.month})` : ''}
        {visit.visitType ? ` — ${visit.visitType}` : ''}
      </strong>
      {visit.productHints?.length > 0 && (
        <div><strong>Product:</strong> {visit.productHints.join(', ')}</div>
      )}
      {visit.mainGoal && <div className="tf-muted">{visit.mainGoal}</div>}
      {visit.primary && <div style={{ whiteSpace: 'pre-wrap' }}>{visit.primary}</div>}
      {visit.secondary && <div className="tf-muted" style={{ whiteSpace: 'pre-wrap' }}>{visit.secondary}</div>}
      <ReferenceMixList mixRates={visit.mixRates} />
      {facts?.rate && <div><strong>Label rate:</strong> {facts.rate}</div>}
      {facts?.limit && <div><strong>Limit:</strong> {facts.limit}</div>}
      {facts?.safety && (
        <div className="tf-alert" style={{ padding: '6px 8px' }}>
          <strong>Safety:</strong> {facts.safety}
        </div>
      )}
      {visit.notes && <div className="tf-muted">{visit.notes}</div>}
    </div>
  );
}

function ProtocolBody({ protocol }) {
  return (
    <div style={{ display: 'grid', gap: 10, marginTop: 10, fontSize: 14, lineHeight: 1.5 }}>
      {protocol.safetyRules?.length > 0 && (
        <div className="tf-alert" style={{ padding: '8px 10px' }}>
          <strong>Safety:</strong> {protocol.safetyRules.join(' ')}
        </div>
      )}
      {protocol.notes?.length > 0 && (
        <ul style={{ margin: 0, paddingLeft: 18 }}>
          {protocol.notes.map((note, idx) => <li key={idx}>{note}</li>)}
        </ul>
      )}
      {(protocol.visits || []).map((visit, idx) => (
        <ProtocolVisitBlock key={idx} visit={visit} />
      ))}
    </div>
  );
}

function SpeciesBody({ item }) {
  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 10, fontSize: 14, lineHeight: 1.5 }}>
      {item.safetyLine && (
        <div className="tf-alert" style={{ padding: '8px 10px' }}>{item.safetyLine}</div>
      )}
      {item.whatItMeans && <div>{item.whatItMeans}</div>}
      {item.traits?.length > 0 && (
        <div><strong>How to recognize:</strong> {item.traits.join('; ')}</div>
      )}
      {item.techNotes && (
        <div style={{ whiteSpace: 'pre-wrap' }}><strong>Field notes:</strong> {item.techNotes}</div>
      )}
    </div>
  );
}

function ArticleBody({ article }) {
  return (
    <div style={{ marginTop: 10, fontSize: 14, lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>
      {article.content}
    </div>
  );
}

function ReferenceItemCard({ item, expanded, onToggle }) {
  return (
    <div className="tf-card" style={{ padding: '12px 14px' }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        style={{
          display: 'flex',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
          gap: 10,
          width: '100%',
          background: 'transparent',
          border: 0,
          padding: 0,
          textAlign: 'left',
          cursor: 'pointer',
          color: 'inherit',
          minHeight: 44,
        }}
      >
        <span style={{ minWidth: 0, flex: 1 }}>
          <strong style={{ display: 'block', fontSize: 15 }}>{item.title}</strong>
          <span className="tf-muted" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4, fontSize: 13 }}>
            <span className="tf-tag">{item.badge}</span>
            {item.subtitle && <span>{item.subtitle}</span>}
          </span>
        </span>
        {expanded ? <ChevronDown size={18} aria-hidden="true" /> : <ChevronRight size={18} aria-hidden="true" />}
      </button>

      {expanded && item.kind === 'articles' && <ArticleBody article={item.data} />}
      {expanded && item.kind === 'protocols' && <ProtocolBody protocol={item.data} />}
      {expanded && item.kind === 'products' && <ProductBody product={item.data} />}
      {expanded && item.kind === 'species' && <SpeciesBody item={item.data} />}
    </div>
  );
}

export default function TechFieldReferencePage() {
  const navigate = useNavigate();
  const techBase = useTechBasePath();
  const [searchParams] = useSearchParams();
  const visit = searchParams.get('visit');
  const backPath = `${techBase}/tools${visit ? `?visit=${encodeURIComponent(visit)}` : ''}`;

  const [section, setSection] = useState('all');
  const [query, setQuery] = useState('');
  const [expandedId, setExpandedId] = useState(null);
  const [data, setData] = useState({ articles: [], protocols: [], products: [], species: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    (async () => {
      try {
        const token = getAdminAuthToken();
        const res = await fetch(`${API}/api/tech/knowledge/reference`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (!controller.signal.aborted) {
          setData({
            articles: json.articles || [],
            protocols: json.protocols || [],
            products: json.products || [],
            species: json.species || [],
          });
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setError(err?.message || 'Could not load Field Reference.');
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [retryKey]);

  const buckets = useMemo(() => flattenReference(data), [data]);
  const visibleItems = useMemo(() => {
    const pool = buckets[section] || buckets.all;
    const needle = query.trim().toLowerCase();
    if (!needle) return pool;
    return pool.filter((item) => item.searchText.includes(needle));
  }, [buckets, section, query]);

  return (
    <div className="tf-page">
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
        <button
          type="button"
          className="tf-button"
          onClick={() => navigate(backPath)}
          style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minHeight: 44 }}
        >
          <ArrowLeft size={16} aria-hidden="true" /> Tools
        </button>
        <div style={{ minWidth: 0, flex: 1 }}>
          <h1 style={{ margin: 0, fontSize: 20 }}>Field Reference</h1>
          <p className="tf-muted" style={{ margin: 0, fontSize: 13 }}>
            Approved SOPs, product labels, protocols, and pest ID
          </p>
        </div>
        <BookMarked size={22} aria-hidden="true" />
      </div>

      <div style={{ position: 'relative', marginBottom: 12 }}>
        <Search
          size={16}
          aria-hidden="true"
          style={{ position: 'absolute', left: 12, top: '50%', transform: 'translateY(-50%)', opacity: 0.6 }}
        />
        <input
          type="search"
          aria-label="Search field reference"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search SOPs, products, protocols, pests..."
          style={{
            width: '100%',
            minHeight: 44,
            padding: '10px 12px 10px 36px',
            borderRadius: 8,
            border: '1px solid var(--tfx-border, #d6d3d1)',
            fontSize: 16,
            boxSizing: 'border-box',
          }}
        />
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 14 }} role="group" aria-label="Reference sections">
        {SECTIONS.map((tab) => {
          const active = section === tab.key;
          const count = (buckets[tab.key] || []).length;
          return (
            <button
              key={tab.key}
              type="button"
              aria-pressed={active}
              onClick={() => { setSection(tab.key); setExpandedId(null); }}
              className="tf-button"
              style={{
                minHeight: 40,
                padding: '6px 12px',
                fontWeight: active ? 600 : 400,
                background: active ? 'var(--tfx-accent, #1c1917)' : undefined,
                color: active ? 'var(--tfx-on-accent, #ffffff)' : undefined,
              }}
            >
              {tab.label} ({count})
            </button>
          );
        })}
        <button
          type="button"
          aria-pressed={section === 'mix-safety'}
          onClick={() => { setSection('mix-safety'); setExpandedId(null); }}
          className="tf-button"
          style={{
            minHeight: 40,
            padding: '6px 12px',
            fontWeight: section === 'mix-safety' ? 600 : 400,
            background: section === 'mix-safety' ? 'var(--tfx-accent, #1c1917)' : undefined,
            color: section === 'mix-safety' ? 'var(--tfx-on-accent, #ffffff)' : undefined,
          }}
        >
          Mix safety
        </button>
      </div>

      {section === 'mix-safety' && <TechMixSafetySection query={query} />}
      {section !== 'mix-safety' && loading && <div className="tf-card" style={{ padding: 16 }}>Loading field reference…</div>}
      {section !== 'mix-safety' && error && (
        <div role="alert" className="tf-alert tf-error">
          <div>Could not load field reference: {error}</div>
          <button type="button" className="tf-button" onClick={() => setRetryKey((k) => k + 1)}>
            Try again
          </button>
        </div>
      )}

      {section !== 'mix-safety' && !loading && !error && visibleItems.length === 0 && (
        <div className="tf-card tf-muted" style={{ padding: 20, textAlign: 'center' }}>
          {query.trim()
            ? 'No matching field reference items.'
            : (section === 'articles' ? 'No approved field SOPs yet.' : 'No field reference items available.')}
        </div>
      )}

      {section !== 'mix-safety' && !loading && !error && visibleItems.length > 0 && (
        <div style={{ display: 'grid', gap: 10 }}>
          {visibleItems.map((item) => (
            <ReferenceItemCard
              key={item.uid}
              item={item}
              expanded={expandedId === item.uid}
              onToggle={() => setExpandedId((prev) => (prev === item.uid ? null : item.uid))}
            />
          ))}
        </div>
      )}
    </div>
  );
}
