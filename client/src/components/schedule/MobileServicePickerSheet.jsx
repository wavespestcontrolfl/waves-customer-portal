// Full-screen picker shown from MobileCheckoutSheet's "Add Service" button.
//
// onSelect(service) is called with the chosen service object. The caller is
// responsible for prompting for a price when pricing_type is variable/quoted.

import VisitSheet from './VisitSheet';
import { buttonStyles } from '../ui/Button';
import { SearchInput } from '../ui/SearchInput';
import { useEffect, useState } from 'react';
import { cleanSearchInput } from '@search-query';
import { filterAndRankServices } from '@service-search';
import { ServicePickerSubtitle, TermiteInspectionHint } from './ServiceSearchResults';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path, opts = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...opts.headers,
    },
    ...opts,
  }).then((r) => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); });
}

function formatDuration(m) {
  const n = Number(m || 0);
  if (!n) return '';
  if (n === 60) return '1 hr';
  if (n % 60 === 0) return `${n / 60} hr`;
  if (n < 60) return `${n} min`;
  return `${Math.floor(n / 60)} hr ${n % 60} min`;
}

function formatPrice(s) {
  if (s.pricing_type === 'variable' || s.pricing_type === 'quoted') return 'Variable';
  const p = Number(s.base_price || 0);
  return p ? `$${p.toFixed(0)}` : 'Variable';
}

export default function MobileServicePickerSheet({
  desktopVisible = false, customerId = null, onClose, onSelect }) {
  const [services, setServices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [query, setQuery] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setLoadError(null);
    // Sellable rows only: a retired-for-sale row (quarterly T&S) is offered
    // just to the customer already on that plan, as the desktop pickers do.
    const params = new URLSearchParams({ is_active: 'true', sellable: 'true', limit: '500' });
    if (customerId) params.set('sellable_customer_id', String(customerId));
    adminFetch(`/admin/services?${params}`)
      .then((d) => {
        if (cancelled) return;
        setServices(d.services || []);
        setLoading(false);
      })
      .catch(() => {
        if (cancelled) return;
        setLoadError('Could not load services. Check your connection and try again.');
        setLoading(false);
      });
    return () => { cancelled = true; };
  }, [customerId, reloadNonce]);

  const cleanedQuery = cleanSearchInput(query);
  const list = cleanedQuery
    ? filterAndRankServices(services, cleanedQuery, { includeDescription: false })
    : [...services].sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  return (
    <VisitSheet title="Add Service" onClose={onClose}
      className={`z-[110] overflow-y-auto ${desktopVisible ? '' : 'md:hidden'}`}>
      <div className="px-4 pt-4 pb-[calc(140px+env(safe-area-inset-bottom,0px))] mx-auto" style={{ maxWidth: 640 }}>
        <SearchInput
          className="mb-3"
          inputMode="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          aria-label="Search"
        />

        {loading ? (
          <div className="p-10 text-center visit-sheet-muted" style={{ fontSize: 14 }}>Loading…</div>
        ) : loadError ? (
          <div className="p-8 text-center" role="alert">
            <div className="text-alert-fg" style={{ fontSize: 14, marginBottom: 12 }}>{loadError}</div>
            <button
              type="button"
              onClick={() => setReloadNonce((n) => n + 1)}
              className={buttonStyles({ density: 'comfortable' })}
              style={{ padding: '10px 20px', fontSize: 14 }}
            >
              Retry
            </button>
          </div>
        ) : list.length === 0 ? (
          <div className="p-10 text-center visit-sheet-muted" style={{ fontSize: 14 }}>No services</div>
        ) : (
          <div className="visit-sheet-panel">
            {list.map((s) => {
              const duration = formatDuration(s.default_duration_minutes);
              const price = formatPrice(s);
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => onSelect?.(s)}
                  className="visit-sheet-option u-focus-ring"
                >
                  <div
                    className="visit-sheet-icon"
                    style={{ background: s.color || undefined }}
                    aria-hidden
                  >
                    <img src="/waves-logo.png" alt="" className="w-8 h-8 object-contain" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-inherit break-words" style={{ fontSize: 15 }}>{s.name}</div>
                    <ServicePickerSubtitle service={s} className="visit-sheet-muted" style={{ marginTop: 2 }} />
                    {duration && (
                      <div className="visit-sheet-muted truncate" style={{ fontSize: 14, marginTop: 2 }}>{duration}</div>
                    )}
                  </div>
                  <div className="u-nums font-medium text-inherit shrink-0" style={{ fontSize: 14 }}>{price}</div>
                </button>
              );
            })}
          </div>
        )}
        <TermiteInspectionHint
          query={cleanedQuery}
          loading={loading}
          error={loadError}
          className="mt-3 rounded-sm visit-sheet-muted"
        />
      </div>
    </VisitSheet>
  );
}
