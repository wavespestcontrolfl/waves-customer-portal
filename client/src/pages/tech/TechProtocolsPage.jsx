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
//   - Photos: the Pest ID pictures the owner approved, for one service
//     line or all of them. An entry without a picture never shows.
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
import { useTechBasePath } from '../../components/tech/techBasePath';
import { ChevronRight } from 'lucide-react';
import { PestPhotoSheet } from '../../components/protocols/PestPhotos';
import { Card } from '../../components/ui';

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
  // The rows belong to the tab that asked for them: another tab's list never draws them.
  const [loaded, setLoaded] = useState({ rows: [] });
  const items = loaded.rows;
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

        const line = encodeURIComponent(serviceFilter);
        const path = {
          photos: `/api/admin/protocols/photos?line=${line}`,
          scripts: `/api/admin/protocols/scripts?service_line=${line}`,
          equipment: `/api/admin/protocols/equipment?service_line=${line}`,
        }[activeTab];

        const res = await fetch(`${API}${path}`, { headers, signal: ctrl.signal });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        const data = await res.json();
        if (ctrl.signal.aborted) return;
        setLoaded({ tab: activeTab, rows: data.photos || data.scripts || data.checklists || [] });
      } catch (e) {
        // Aborted requests reach this branch; suppress them — the
        // newer request's pending state is what should win.
        if (e.name === 'AbortError') return;
        setErr(e.message || 'Failed to load');
        setLoaded({ tab: activeTab, rows: [] });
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
      {loading || loaded.tab !== activeTab ? (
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
        <p className="tf-muted tf-proto-empty">{activeTab === 'photos' ? 'No photos yet.' : `No ${activeTab} for this filter.`}</p>
      ) : activeTab === 'photos' ? (
        <PhotoList photos={items} referencePath={`${techBase}/reference`} />
      ) : activeTab === 'scripts' ? (
        <ScriptList scripts={items} />
      ) : (
        <EquipmentList checklists={items} />
      )}
    </div>
  );
}

function PhotoList({ photos, referencePath }) {
  const [open, setOpen] = useState(null);
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 list-none p-0" aria-label="Photos">
        {photos.map((card) => (
          <li key={card.id} className="border-t border-hairline border-zinc-200 first:border-t-0">
            <button type="button" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); setOpen(card); }}
              className="flex min-h-[72px] w-full items-center gap-3 border-0 bg-transparent p-2 pr-4 text-left text-16 font-medium text-zinc-900 u-focus-ring">
              <img src={card.photoUrl} alt="" loading="lazy" className="size-14 shrink-0 rounded-[10px] object-cover" />
              <span className="min-w-0 flex-1">{card.name}</span>
              <ChevronRight size={18} aria-hidden className="shrink-0 text-ink-secondary" />
            </button>
          </li>
        ))}
      </ul>
      {open && <PestPhotoSheet card={open} referencePath={referencePath} onClose={() => setOpen(null)} />}
    </Card>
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
