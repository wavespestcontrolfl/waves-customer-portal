// Full-screen picker shown from MobileCheckoutSheet's "Add Service" button.
// Mirrors the Jobber-style "Add Service" reference: X-close header, search
// bar, scrollable list of services with thumbnail + duration + price.
//
// onSelect(service) is called with the chosen service object. The caller is
// responsible for prompting for a price when pricing_type is variable/quoted.

import { buttonStyles } from '../ui/Button';
import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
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
    <div className={`ui-dialog visit-sheet fixed inset-0 z-[110] bg-white overflow-y-auto ${desktopVisible ? '' : 'md:hidden'}`}>
      <div
        className="sticky top-0 z-[1] bg-white border-b border-hairline border-zinc-200 flex items-center px-3"
        style={{ height: 'calc(56px + env(safe-area-inset-top, 0px))', paddingTop: 'env(safe-area-inset-top, 0px)' }}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="flex items-center justify-center h-11 w-11 u-focus-ring text-zinc-900"
        >
          <X size={22} strokeWidth={1.75} />
        </button>
        <div className="flex-1 text-center font-medium text-zinc-900" style={{ fontSize: 16 }}>
          Add Service
        </div>
        <div className="w-11" />
      </div>

      <div className="px-4 pt-4 pb-[calc(140px+env(safe-area-inset-bottom,0px))] mx-auto" style={{ maxWidth: 640 }}>
        <div className="relative mb-3">
          <span aria-hidden className="absolute left-4 top-1/2 -translate-y-1/2 text-ink-tertiary" style={{ fontSize: 14 }}>⌕</span>
          <input
            type="search"
            inputMode="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="Search"
            className="block w-full bg-white text-16 text-ink-primary border border-hairline border-zinc-200 rounded-[10px] h-12 pl-10 pr-4 focus:outline-none focus:ring-2 focus:ring-zinc-900"
          />
        </div>

        {loading ? (
          <div className="p-10 text-center text-ink-secondary" style={{ fontSize: 14 }}>Loading…</div>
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
          <div className="p-10 text-center text-ink-secondary" style={{ fontSize: 14 }}>No services</div>
        ) : (
          <div className="flex flex-col">
            {list.map((s) => {
              const duration = formatDuration(s.default_duration_minutes);
              const price = formatPrice(s);
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => onSelect?.(s)}
                  className="flex items-center gap-3 py-3 border-b border-hairline border-zinc-200 cursor-pointer hover:bg-zinc-50 text-left u-focus-ring"
                >
                  <div
                    className="flex items-center justify-center rounded-sm shrink-0"
                    style={{ width: 56, height: 56, background: s.color || '#BFDBFE' }}
                    aria-hidden
                  >
                    <img src="/waves-logo.png" alt="" className="w-10 h-10 object-contain" />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-ink-primary truncate" style={{ fontSize: 15 }}>{s.name}</div>
                    <ServicePickerSubtitle service={s} className="text-ink-secondary" style={{ marginTop: 2 }} />
                    {duration && (
                      <div className="text-ink-tertiary truncate" style={{ fontSize: 14, marginTop: 2 }}>{duration}</div>
                    )}
                  </div>
                  <div className="u-nums font-medium text-ink-primary shrink-0" style={{ fontSize: 14 }}>{price}</div>
                </button>
              );
            })}
          </div>
        )}
        <TermiteInspectionHint
          query={cleanedQuery}
          loading={loading}
          error={loadError}
          className="mt-3 rounded-sm text-ink-secondary"
        />
      </div>
    </div>
  );
}
