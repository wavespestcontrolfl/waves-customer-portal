import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { useTechBasePath } from '../../components/tech/techBasePath';
import { SPRAYERS } from '../../lib/protocol-mix-amounts';
import { formatGenericTag } from '../../lib/approved-product-generics';
import TechMixSafetySection from '../../components/tech/TechMixSafetySection';
import ProtocolGlancePanel from '../../components/protocols/ProtocolGlancePanel';
import AdminSectionNav from '../../components/admin/AdminSectionNav';
import SafeMarkdown from '../../components/SafeMarkdown';
import LawnGuide from '../../components/protocols/LawnGuide';
import PestIdList, { PestIdRow } from '../../components/protocols/PestIdList';

const API = import.meta.env.VITE_API_URL || '';

const SECTIONS = [
  { key: 'all', label: 'All' },
  { key: 'articles', label: 'Guides' },
  { key: 'protocols', label: 'Protocols' },
  { key: 'products', label: 'Products' },
  { key: 'species', label: 'Pest ID' },
  { key: 'mix-safety', label: 'Mix safety' },
];

// ?section=articles is the "Guides" link on a lawn visit: it puts the guides above the protocols.
const LINKED_VIEWS = { articles: { heading: 'Guides', protocolsOrder: 1 } };

// Every word must be in the item, in any order. A plural also finds the singular. Title matches come first.
function searchItems(items, query) {
  const words = query.toLowerCase().replace(/[.,!?]+(?=\s|$)/g, ' ').split(/\s+/).filter(Boolean)
    .map((word) => (word.length > 3 ? word.replace(/s$/, '') : word));
  if (!words.length) return items;
  const hasAll = (text) => words.every((word) => text.includes(word));
  const inTitle = (item) => hasAll(item.title.toLowerCase());
  const found = items.filter((item) => hasAll(item.searchText));
  return [...found.filter(inTitle), ...found.filter((item) => !inTitle(item))];
}

// The programs listed above as SOPs are left out, except for the words a link searched (?q=): their text matches only here.
function flattenReference(data, displayedPrograms, query, linkedQuery) {
  // Guide rows show the name only (owner 2026-12-22).
  const guides = (data.guides || []).map((item) => ({
    uid: `guide:${item.id}`,
    kind: 'guides',
    title: item.title,
    searchText: [item.title, item.category, item.content, ...item.numbers.rows.map((row) => row.label)].join(' ').toLowerCase(),
    data: item,
  }));
  const articles = (data.articles || []).map((item) => ({
    uid: `article:${item.id}`,
    kind: 'articles',
    title: item.title,
    searchText: [item.title, item.category, item.summary, item.content, ...(item.tags || [])].join(' ').toLowerCase(),
    data: item,
  }));
  const protocols = (data.protocols || []).filter((p) => (linkedQuery && query === linkedQuery) || !displayedPrograms.includes(p.id)).map((item) => ({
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
    title: item.title,
    subtitle: item.category,
    searchText: [item.title, item.category, item.whatItMeans, item.techNotes, ...(item.aliases || []), ...(item.fieldChecks || [])].join(' ').toLowerCase(),
    data: item,
  }));
  const allGuides = [...guides, ...articles];
  return { articles: allGuides, protocols, products, species, all: [...allGuides, ...protocols, ...products, ...species] };
}

function ProductSpreaderBlock({ spreader }) {
  if (!spreader) return null;
  const hasUntested = (spreader.rows || []).some((r) => r.basis !== 'tested' && r.basis !== 'field_tested');
  return (
    <div style={{ padding: '8px 10px', border: '1px solid var(--tf-line)', borderRadius: 10, display: 'grid', gap: 6 }}>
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

function ProductUseSitesBlock({ sites }) {
  if (!Array.isArray(sites) || !sites.length) return null;
  return (
    <div style={{ padding: '8px 10px', border: '1px solid var(--tf-line)', borderRadius: 10, display: 'grid', gap: 6 }}>
      <strong>Verified Use-Site Rates</strong>
      {sites.map((row) => (
        <div key={row.site} style={{ display: 'grid', gap: 2 }}>
          <div>
            <strong>{row.siteLabel}:</strong>{' '}
            {row.rateMin === row.rateMax ? row.defaultRate : `${row.rateMin}–${row.rateMax}`} {row.unit}
            {row.basis === 'per_1000' ? ' / 1,000 sq ft' : row.basis === 'per_gallon' ? ' / gal' : row.basis === 'per_100_bed' ? ' / 100 sq ft bed' : ''}
            {row.carrierGalPer1000 ? ` (in ${row.carrierGalPer1000} gal/1k)` : ''}
          </div>
          {row.note && <div className="tf-muted">{row.note}</div>}
        </div>
      ))}
    </div>
  );
}

function ProductWarnings({ product }) {
  const highRiskWarning = /NON-SELECTIVE|Office only|Never/i.test(product.burnOrSiteWarning || '');
  return (
    <>
      {product.techSelectable === false && (
        <div className="tf-alert tf-error" style={{ padding: '8px 10px' }}>
          Office only — hidden from residential technician pickers.
        </div>
      )}
      {product.burnOrSiteWarning && (
        <div className={`tf-alert ${highRiskWarning ? 'tf-error' : ''}`} style={{ padding: '8px 10px' }}>
          {product.burnOrSiteWarning}
        </div>
      )}
      {product.restrictedUse && (
        <div className="tf-alert tf-error" style={{ padding: '8px 10px' }}>
          Restricted Use Pesticide (RUP) — check license and label before applying.
        </div>
      )}
    </>
  );
}

function ProductRateSummary({ product }) {
  if (product.useSiteRates?.length > 0) return <ProductUseSitesBlock sites={product.useSiteRates} />;
  if (product.defaultRate) {
    return <div><strong>Verified Label Rate:</strong> {product.defaultRate} {product.defaultUnit || ''}</div>;
  }
  return (
    <div className="tf-alert" style={{ padding: '8px 10px' }}>
      {product.rateNote || 'Check product label for current application rate.'}
    </div>
  );
}

function ProductBody({ product }) {
  return (
    <div style={{ display: 'grid', gap: 8, marginTop: 10, fontSize: 14, lineHeight: 1.5 }}>
      <ProductWarnings product={product} />
      <ProductRateSummary product={product} />
      {product.netBagWeightLb > 0 && (
        <div><strong>Bag net weight:</strong> {product.netBagWeightLb} lb</div>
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
            <a href={product.labelUrl} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--tf-ocean)', fontWeight: 600, textDecoration: 'underline', minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
              Product Label
            </a>
          )}
          {product.sdsUrl && (
            <a href={product.sdsUrl} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--tf-ocean)', fontWeight: 600, textDecoration: 'underline', minHeight: 44, display: 'inline-flex', alignItems: 'center' }}>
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
          <div key={`${row.product}-${idx}`} style={{ padding: '8px 10px', border: '1px solid var(--tf-line)', borderRadius: 10 }}>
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
    <div style={{ borderTop: '1px solid var(--tf-line)', paddingTop: 8, display: 'grid', gap: 4 }}>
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

const TECH_ARTICLE_THEME = {
  '--safe-md-navy': 'var(--tf-ink)',
  '--safe-md-ink': 'var(--tf-body)',
  '--safe-md-soft': 'var(--tf-subtle)',
  '--safe-md-rule': 'var(--tf-line)',
  '--safe-md-accent': 'var(--tf-ocean)',
  '--safe-md-link-rule': 'var(--tf-ocean)',
};

function ArticleBody({ article }) {
  return (
    <SafeMarkdown
      markdown={article.content}
      className="mt-2.5"
      style={TECH_ARTICLE_THEME}
    />
  );
}

function ReferenceItemCard({ item, expanded, onToggle }) {
  if (item.kind === 'species') return <PestIdRow item={item} expanded={expanded} onToggle={onToggle} />;
  return (
    <div className="tf-card" style={{ padding: '12px 14px' }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        style={{
          display: 'flex',
          alignItems: item.badge ? 'flex-start' : 'center',
          justifyContent: 'space-between',
          gap: 10,
          width: '100%',
          background: 'transparent',
          border: 0,
          padding: 0,
          textAlign: 'left',
          cursor: 'pointer',
          color: 'inherit',
          minHeight: 48,
        }}
      >
        <span style={{ minWidth: 0, flex: 1 }}>
          <strong style={{ display: 'block', fontSize: 16 }}>{item.title}</strong>
          {item.badge && <span className="tf-muted" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4, fontSize: 14 }}>
            <span className="tf-tag">{item.badge}</span>
            {item.subtitle && <span>{item.subtitle}</span>}
          </span>}
        </span>
        <span aria-hidden="true" style={{ fontSize: 14, fontWeight: 700, paddingTop: 2, color: 'var(--tf-ocean)' }}>{expanded ? 'Hide' : 'Show'}</span>
      </button>

      {expanded && item.kind === 'guides' && <LawnGuide guide={item.data} theme={TECH_ARTICLE_THEME} />}
      {expanded && item.kind === 'articles' && <ArticleBody article={item.data} />}
      {expanded && item.kind === 'protocols' && <ProtocolBody protocol={item.data} />}
      {expanded && item.kind === 'products' && <ProductBody product={item.data} />}
    </div>
  );
}

function emptyText(query, section) {
  if (query.trim()) return 'No matching field reference items.';
  return section === 'articles' ? 'No approved field guides yet.' : 'No field reference items available.';
}

function ReferenceResults({ items, emptyText: empty, expandedId, onToggle }) {
  if (items.length === 0) return <div className="tf-card tf-muted" style={{ padding: 20, textAlign: 'center' }}>{empty}</div>;
  return (
    <div style={{ display: 'grid', gap: 10 }}>
      {items.map((item) => (
        <ReferenceItemCard key={item.uid} item={item} expanded={expandedId === item.uid} onToggle={() => onToggle(item.uid)} />
      ))}
    </div>
  );
}

export default function TechFieldReferencePage() {
  const navigate = useNavigate();
  const techBase = useTechBasePath();
  const [searchParams] = useSearchParams();
  const visit = searchParams.get('visit');
  const backPath = `${techBase}/tools${visit ? `?visit=${encodeURIComponent(visit)}` : ''}`;

  const linked = { section: 'all', q: '', ...Object.fromEntries(searchParams) };
  const view = LINKED_VIEWS[linked.section] || { heading: 'More results', protocolsOrder: 0 };
  const [section, setSection] = useState(linked.section);
  const [query, setQuery] = useState(linked.q);
  const [expandedId, setExpandedId] = useState(null);
  const [glanceProgramKeys, setGlanceProgramKeys] = useState([]);
  const [data, setData] = useState({});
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
          setData(json);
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

  const toggle = (uid) => setExpandedId((prev) => (prev === uid ? null : uid));
  const ready = !loading && !error;
  const buckets = useMemo(() => flattenReference(data, glanceProgramKeys, query, linked.q), [data, glanceProgramKeys, query, linked.q]);
  const visibleItems = useMemo(() => searchItems(buckets[section] || buckets.all, query), [buckets, section, query]);

  return (
    <div className="tf-page" style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
        <button type="button" className="tf-button tf-btn-outline" onClick={() => navigate(backPath)}>Tools</button>
        <h1 style={{ flex: 1, minWidth: 0, margin: 0, fontSize: 20, fontWeight: 700 }}>Protocols</h1>
      </div>

      {/* Pest ID has its own search at the top. The panel stays loaded behind it, so its picks are still there on the way back. */}
      <div hidden={section === 'species'} style={{ order: view.protocolsOrder }}>
        <ProtocolGlancePanel searchParams={searchParams} query={query} onQueryChange={setQuery} onCatalogKeys={setGlanceProgramKeys} />
      </div>

      <section aria-label={section === 'species' ? 'Pest ID' : 'More results'} style={{ display: 'grid', gap: 12, paddingTop: 8, minWidth: 0 }}>
        {section !== 'species' && <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>{view.heading}</h2>}
        <AdminSectionNav workspace items={SECTIONS} active={section} label="Reference sections" className="ui-workspace-nav">
          {SECTIONS.map((tab) => (
            <button
              key={tab.key}
              type="button"
              aria-current={section === tab.key ? 'page' : undefined}
              onClick={() => { setSection(tab.key); setExpandedId(null); }}
              className="ui-workspace-nav-action u-focus-ring"
            >
              {tab.label}
            </button>
          ))}
        </AdminSectionNav>

        {section === 'mix-safety' && <TechMixSafetySection query={query} />}
        {section !== 'mix-safety' && loading && <div className="tf-card" style={{ padding: 16 }}>Loading</div>}
        {section !== 'mix-safety' && error && (
          <div role="alert" className="tf-alert tf-error">
            <div>Could not load field reference: {error}</div>
            <button type="button" className="tf-button" style={{ marginTop: 8 }} onClick={() => setRetryKey((k) => k + 1)}>
              Try again
            </button>
          </div>
        )}

        {section === 'species' && ready && (
          <PestIdList items={buckets.species} query={query} onQueryChange={setQuery} expandedId={expandedId} onToggle={toggle} />
        )}
        {!['mix-safety', 'species'].includes(section) && ready && (
          <ReferenceResults items={visibleItems} emptyText={emptyText(query, section)} expandedId={expandedId} onToggle={toggle} />
        )}
      </section>
    </div>
  );
}
