// client/src/pages/tech/TechProtocolsPage.jsx
//
// Tech-portal protocol reference (/tech/protocols). Slim mobile viewer
// over existing /api/admin/protocols/* endpoints. Reading-only — same
// data the admin ProtocolReferenceTabV2 surfaces, just packaged for
// a phone in the field.
//
// The protocols middleware uses requireTechOrAdmin (admin-protocols.js
// line 5) so tech JWTs hit these routes directly with the same
// admin token the rest of the tech portal uses.
//
// Three tabs:
//   - Photos: pest/weed/disease ID guide — context-aware via
//     /photos/relevant when serviceType is selected, otherwise the
//     full /photos list.
//   - Scripts: communication scripts for common scenarios.
//   - Equipment: pre-service checklists.
//
// Out of scope (future iterations):
//   - Seasonal pest index (/seasonal-index) — month-aware list of
//     pests in season. Useful but redundant with the photo filter.
//   - Programs (/programs) and product labels — deep drilldowns that
//     deserve their own surface.
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { etParts } from '../../lib/timezone';
import { useTechBasePath } from '../../components/tech/techBasePath';

// Catalog categories are slugs like "Damage_id" / "Pest_id" ("identification
// guide"); show them as "Damage ID" / "Pest ID" instead of the raw key.
function humanizeCategory(category) {
  if (!category) return '';
  return String(category)
    .replace(/_id$/i, ' ID')
    .replace(/_/g, ' ');
}

const API = import.meta.env.VITE_API_URL || '';

const TABS = [
  { key: 'photos', label: 'ID Guide' },
  { key: 'scripts', label: 'Scripts' },
  { key: 'equipment', label: 'Equipment' },
];

const SERVICE_FILTERS = [
  { key: '', label: 'All' },
  { key: 'lawn', label: 'Lawn' },
  { key: 'pest', label: 'Pest' },
  { key: 'rodent', label: 'Rodent' },
  { key: 'tree_shrub', label: 'Tree & Shrub' },
  { key: 'mosquito', label: 'Mosquito' },
  { key: 'termite', label: 'Termite' },
];

export default function TechProtocolsPage() {
  const navigate = useNavigate();
  const techBase = useTechBasePath();
  const [searchParams] = useSearchParams();
  const visit = searchParams.get('visit');
  const [activeTab, setActiveTab] = useState('photos');
  const [serviceFilter, setServiceFilter] = useState('');
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [retryKey, setRetryKey] = useState(0);

  // AbortController-scoped fetch — overlapping tab/filter switches on
  // a slow mobile network can resolve out of order; abort the prior
  // request before issuing a new one so an older response can't
  // overwrite items the user has since switched away from.
  useEffect(() => {
    const ctrl = new AbortController();
    setLoading(true);
    setErr('');
    (async () => {
      try {
        const token = getAdminAuthToken();
        const headers = { Authorization: `Bearer ${token}` };

        let path;
        if (activeTab === 'photos') {
          // /photos/relevant filters by service line + month; /photos
          // returns the full unfiltered list. Use whichever matches the
          // tech's filter chip selection.
          //
          // ET month explicitly: server defaults month to
          // `new Date().getMonth() + 1` which is UTC on Railway. In
          // ET evenings near month boundaries that drifts forward and
          // the ID guide returns the wrong month's seasonal set.
          if (serviceFilter) {
            const month = etParts().month;
            path = `/api/admin/protocols/photos/relevant?serviceType=${encodeURIComponent(serviceFilter)}&month=${month}`;
          } else {
            path = `/api/admin/protocols/photos`;
          }
        } else if (activeTab === 'scripts') {
          path = serviceFilter
            ? `/api/admin/protocols/scripts?service_line=${encodeURIComponent(serviceFilter)}`
            : `/api/admin/protocols/scripts`;
        } else {
          path = serviceFilter
            ? `/api/admin/protocols/equipment?service_line=${encodeURIComponent(serviceFilter)}`
            : `/api/admin/protocols/equipment`;
        }

        const res = await fetch(`${API}${path}`, { headers, signal: ctrl.signal });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        const data = await res.json();
        if (ctrl.signal.aborted) return;
        setItems(data.photos || data.scripts || data.checklists || []);
      } catch (e) {
        // Aborted requests reach this branch; suppress them — the
        // newer request's pending state is what should win.
        if (e.name === 'AbortError') return;
        setErr(e.message || 'Failed to load');
        setItems([]);
      }
      if (!ctrl.signal.aborted) setLoading(false);
    })();
    return () => ctrl.abort();
  }, [activeTab, serviceFilter, retryKey]);

  return (
    <div className="tf-page tf-tool-page">
      {/* Header */}
      <div className="tf-page-heading">
        <h1>ID guide and scripts</h1>
        <button
          type="button"
          className="tf-button"
          onClick={() => navigate(visit ? `${techBase}?visit=${encodeURIComponent(visit)}` : techBase)}
        >
          ← Back
        </button>
      </div>

      {/* Tab strip */}
      <div className="tf-proto-row" role="group" aria-label="Reference type">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            aria-pressed={activeTab === t.key}
            onClick={() => setActiveTab(t.key)}
            className="tf-chip tf-mix-tab"
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* Service-line filter chips */}
      <div className="tf-proto-row" role="group" aria-label="Service line">
        {SERVICE_FILTERS.map((f) => (
          <button
            key={f.key || 'all'}
            type="button"
            aria-pressed={serviceFilter === f.key}
            onClick={() => setServiceFilter(f.key)}
            className="tf-chip tf-mix-tab"
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Body */}
      {loading ? (
        <p className="tf-muted tf-proto-empty">Loading…</p>
      ) : err ? (
        <div role="alert" className="tf-alert tf-error tf-docs-error">
          <span>{err}</span>
          <button
            type="button"
            onClick={() => setRetryKey((k) => k + 1)}
            className="tf-button tf-btn-outline"
          >
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        <p className="tf-muted tf-proto-empty">No {activeTab} for this filter.</p>
      ) : activeTab === 'photos' ? (
        <PhotoGrid photos={items} />
      ) : activeTab === 'scripts' ? (
        <ScriptList scripts={items} />
      ) : (
        <EquipmentList checklists={items} />
      )}
    </div>
  );
}

function PhotoGrid({ photos }) {
  return (
    <div className="tf-proto-grid">
      {photos.map((p) => {
        // /photos/relevant returns photoUrl (camelCase); /photos returns
        // photo_url (snake_case from DB). Handle both shapes.
        const url = p.photoUrl || p.photo_url;
        return (
          <a key={p.id} href={url} target="_blank" rel="noopener noreferrer" className="tf-card tf-proto-photo">
            {url && <img src={url} alt={p.name} className="tf-proto-img" />}
            <div className="tf-proto-caption">
              <div className="tf-proto-name">{p.name}</div>
              <div className="tf-muted tf-proto-cap">{humanizeCategory(p.category)}</div>
            </div>
          </a>
        );
      })}
    </div>
  );
}

function ScriptList({ scripts }) {
  return (
    <div className="tf-stack">
      {scripts.map((s) => (
        <div key={s.id} className="tf-card tf-card-main">
          <div className="tf-proto-card-head">
            <span className="tf-proto-card-title">{s.scenario || s.title || 'Script'}</span>
            {s.service_line && <span className="tf-tag tf-proto-cap">{s.service_line.replace('_', ' ')}</span>}
          </div>
          <p className="tf-proto-script">{s.script_text || s.body || s.content}</p>
        </div>
      ))}
    </div>
  );
}

// Seeded checklist rows are [{ category, items: [{ item, required, note }] }]
// (server/models/migrations/20260401000026_service_protocols.js); older or
// hand-entered rows may hold flat strings or { label | name } entries. Both
// render as groups; this page used to print the seeded shape as raw JSON.
// `required` stays unknown (undefined) when the row does not say: an older
// flat row never told the tech an item was optional, and this page must not
// start saying so.
function normalizeChecklistItem(entry) {
  if (typeof entry === 'string') return { item: entry, required: undefined, note: '' };
  if (!entry || typeof entry !== 'object') return { item: String(entry ?? ''), required: undefined, note: '' };
  const required = typeof entry.required === 'boolean' ? entry.required : undefined;
  return { item: entry.item || entry.label || entry.name || '', required, note: entry.note || '' };
}

export function checklistGroups(items) {
  if (!Array.isArray(items)) return [];
  return items.map((entry) => {
    if (entry && typeof entry === 'object' && Array.isArray(entry.items)) {
      return { category: entry.category || '', items: entry.items.map(normalizeChecklistItem) };
    }
    return { category: '', items: [normalizeChecklistItem(entry)] };
  }).filter((group) => group.items.some((item) => item.item));
}

function EquipmentList({ checklists }) {
  return (
    <div className="tf-stack">
      {checklists.map((c) => (
        <div key={c.id} className="tf-card tf-card-main">
          <div className="tf-proto-card-head">
            <span className="tf-proto-card-title">{c.service_type || c.name}</span>
            {c.service_line && <span className="tf-tag tf-proto-cap">{c.service_line.replace('_', ' ')}</span>}
          </div>
          {checklistGroups(c.checklist_items).map((group, gi) => (
            <div key={gi} className={gi === 0 ? undefined : 'tf-proto-group'}>
              {group.category && <div className="tf-proto-cat">{group.category}</div>}
              <ul className="tf-bullet-list tf-proto-list">
                {group.items.map((item, i) => (
                  <li key={i}>
                    {item.item}
                    {item.required === false && <span className="tf-muted"> (optional)</span>}
                    {item.note && <div className="tf-muted">{item.note}</div>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}
