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

// Inside the field workspace (.tech-field, tech-field.css) these resolve to the
// Waves Admin look; the fallbacks are the same light values, for a render
// outside it.
const DARK = {
  bg: 'var(--tfx-bg, #fafaf9)',
  card: 'var(--tfx-card, #ffffff)',
  border: 'var(--tfx-border, #d6d3d1)',
  teal: 'var(--tfx-accent, #1c1917)',
  text: 'var(--tfx-text, #1c1917)',
  muted: 'var(--tfx-muted, #57534e)',
  amber: 'var(--tfx-amber, #854d0e)',
  red: 'var(--tfx-red, #a32d2d)',
  tealTint: 'var(--tfx-accent-tint, rgba(28, 25, 23, .06))',
  amberTint: 'var(--tfx-amber-tint, rgba(133, 77, 14, .1))',
  redTint: 'var(--tfx-red-tint, rgba(163, 45, 45, .1))',
};

const API = import.meta.env.VITE_API_URL || '';

const TABS = [
  { key: 'photos', label: 'ID Guide', icon: '📸' },
  { key: 'scripts', label: 'Scripts', icon: '💬' },
  { key: 'equipment', label: 'Equipment', icon: '🧰' },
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
    <div style={{ maxWidth: 480, margin: '0 auto' }}>
      {/* Header */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14 }}>
        <button onClick={() => navigate(visit ? `${techBase}?visit=${encodeURIComponent(visit)}` : techBase)} style={{
          background: 'transparent', border: `1px solid ${DARK.border}`,
          color: DARK.text, padding: '8px 12px', minHeight: 44, borderRadius: 8,
          fontSize: 13, cursor: 'pointer',
        }}>
          ← Back
        </button>
        <h1 style={{
          margin: 0, fontSize: 20, fontWeight: 700, color: DARK.text,
          fontFamily: "var(--tfx-font, 'Roboto', system-ui, sans-serif)",
        }}>
          ID guide and scripts
        </h1>
      </div>

      {/* Tab strip */}
      <div style={{
        display: 'flex', gap: 6, marginBottom: 12, overflowX: 'auto',
        paddingBottom: 4,
      }}>
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => setActiveTab(t.key)}
            style={{
              padding: '8px 14px', minHeight: 44, borderRadius: 8, fontSize: 13, fontWeight: 600,
              background: activeTab === t.key ? DARK.tealTint : DARK.card,
              border: `1px solid ${activeTab === t.key ? DARK.teal : DARK.border}`,
              color: activeTab === t.key ? DARK.teal : DARK.text,
              cursor: 'pointer', whiteSpace: 'nowrap',
            }}
          >
            {t.icon} {t.label}
          </button>
        ))}
      </div>

      {/* Service-line filter chips */}
      <div style={{
        display: 'flex', gap: 6, marginBottom: 14, overflowX: 'auto',
        paddingBottom: 4,
      }}>
        {SERVICE_FILTERS.map((f) => (
          <button
            key={f.key || 'all'}
            onClick={() => setServiceFilter(f.key)}
            style={{
              padding: '8px 12px', minHeight: 44, borderRadius: 6, fontSize: 13, fontWeight: 600,
              background: serviceFilter === f.key ? DARK.amberTint : 'transparent',
              border: `1px solid ${serviceFilter === f.key ? DARK.amber : DARK.border}`,
              color: serviceFilter === f.key ? DARK.amber : DARK.muted,
              cursor: 'pointer', whiteSpace: 'nowrap',
            }}
          >
            {f.label}
          </button>
        ))}
      </div>

      {/* Body */}
      {loading ? (
        <p style={{ color: DARK.muted, fontSize: 13, textAlign: 'center', padding: 30 }}>
          Loading…
        </p>
      ) : err ? (
        <div role="alert" style={{
          background: DARK.redTint, border: `1px solid ${DARK.red}`,
          color: DARK.red, padding: 12, borderRadius: 8, fontSize: 13,
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap',
        }}>
          <span>{err}</span>
          <button
            type="button"
            onClick={() => setRetryKey((k) => k + 1)}
            style={{
              background: 'transparent', border: `1px solid ${DARK.red}`, color: DARK.red,
              borderRadius: 6, padding: '8px 14px', minHeight: 44, fontSize: 13, fontWeight: 600, cursor: 'pointer',
            }}
          >
            Retry
          </button>
        </div>
      ) : items.length === 0 ? (
        <p style={{ color: DARK.muted, fontSize: 13, textAlign: 'center', padding: 30 }}>
          No {activeTab} for this filter.
        </p>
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
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
      {photos.map((p) => {
        // /photos/relevant returns photoUrl (camelCase); /photos returns
        // photo_url (snake_case from DB). Handle both shapes.
        const url = p.photoUrl || p.photo_url;
        return (
          <a key={p.id} href={url} target="_blank" rel="noopener noreferrer"
            style={{
              display: 'block', background: DARK.card,
              border: `1px solid ${DARK.border}`, borderRadius: 8,
              overflow: 'hidden', textDecoration: 'none',
            }}>
            {url && (
              <img src={url} alt={p.name}
                style={{ width: '100%', aspectRatio: '1', objectFit: 'cover', display: 'block' }} />
            )}
            <div style={{ padding: '6px 8px' }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: DARK.text,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {p.name}
              </div>
              <div style={{ fontSize: 10, color: DARK.muted, textTransform: 'capitalize' }}>
                {humanizeCategory(p.category)}
              </div>
            </div>
          </a>
        );
      })}
    </div>
  );
}

function ScriptList({ scripts }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {scripts.map((s) => (
        <div key={s.id} style={{
          background: DARK.card, border: `1px solid ${DARK.border}`,
          borderRadius: 10, padding: 12,
        }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: DARK.text, textTransform: 'capitalize' }}>
              {s.scenario || s.title || 'Script'}
            </span>
            {s.service_line && (
              <span style={{
                fontSize: 10, color: DARK.muted, padding: '2px 6px',
                border: `1px solid ${DARK.border}`, borderRadius: 4,
                textTransform: 'capitalize',
              }}>
                {s.service_line.replace('_', ' ')}
              </span>
            )}
          </div>
          <p style={{ margin: 0, fontSize: 13, color: DARK.text, lineHeight: 1.5, whiteSpace: 'pre-wrap' }}>
            {s.script_text || s.body || s.content}
          </p>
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
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {checklists.map((c) => (
        <div key={c.id} style={{
          background: DARK.card, border: `1px solid ${DARK.border}`,
          borderRadius: 10, padding: 12,
        }}>
          <div style={{ marginBottom: 8 }}>
            <span style={{ fontSize: 13, fontWeight: 700, color: DARK.text, textTransform: 'capitalize' }}>
              {c.service_type || c.name}
            </span>
            {c.service_line && (
              <span style={{
                marginLeft: 6, fontSize: 10, color: DARK.muted,
                padding: '2px 6px', border: `1px solid ${DARK.border}`,
                borderRadius: 4, textTransform: 'capitalize',
              }}>
                {c.service_line.replace('_', ' ')}
              </span>
            )}
          </div>
          {checklistGroups(c.checklist_items).map((group, gi) => (
            <div key={gi} style={{ marginTop: gi === 0 ? 0 : 10 }}>
              {group.category && (
                <div style={{ fontSize: 14, fontWeight: 600, color: DARK.muted, marginBottom: 4 }}>
                  {group.category}
                </div>
              )}
              <ul style={{ margin: 0, paddingLeft: 18, color: DARK.text, fontSize: 14, lineHeight: 1.6 }}>
                {group.items.map((item, i) => (
                  <li key={i}>
                    {item.item}
                    {item.required === false && <span style={{ color: DARK.muted }}> (optional)</span>}
                    {item.note && <div style={{ fontSize: 14, color: DARK.muted }}>{item.note}</div>}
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
