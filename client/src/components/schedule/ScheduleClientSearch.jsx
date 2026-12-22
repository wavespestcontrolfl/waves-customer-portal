// admin-ui-standard: v1
// Schedule client search — type a customer name to find their upcoming
// appointments from any schedule view, then open the visit on its scheduled day.
//
// Reuses the existing GET /admin/schedule/list endpoint, which filters by
// customer name and defaults to today-forward. A name that finds fewer than 3 appointments also returns the upcoming
// appointments of sound-alike customers (`approximate: true`) after the exact
// ones; they show under a "Did you mean" divider.
// Results are grouped by customer (a name like "Smith" can match several) and
// each row shows the service, date, and time window.
//
// ET-anchored: "from today" uses America/New_York (the business is in SW
// Florida) so a late-night search doesn't drop the current ET day.

import { useState, useEffect, useRef, useCallback } from 'react';
import { X } from 'lucide-react';
import { adminFetch } from '../../utils/admin-fetch';
import { etDateString, TIMEZONE } from '../../lib/timezone';
import { Button, cn, SearchInput } from '../ui';
import DidYouMean, { isApproximateRow } from '../admin/DidYouMean';
import { formatTimeWindow } from './timeWindow';

// The day list's style: "8:00–9:00 AM" (timeWindow.js); '' with no start.
function formatWindow(svc) {
  return formatTimeWindow(svc.windowStart, svc.windowEnd);
}

function formatDateLabel(dateStr) {
  if (!dateStr) return '';
  if (dateStr === etDateString()) return 'Today';
  const d = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-US', {
    timeZone: TIMEZONE,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
}

// Group upcoming appointments by customer so a multi-match search ("Smith")
// reads as one block per person rather than a flat interleaved list. Results
// arrive already ordered by date from the endpoint; the grouping preserves
// that order within each customer and orders customers by their soonest appt.
function groupByCustomer(services) {
  const groups = new Map();
  services.forEach((svc) => {
    const key = svc.customerId || svc.customerName || svc.id;
    if (!groups.has(key)) {
      groups.set(key, { key, name: svc.customerName || 'Unknown customer', approximate: isApproximateRow(svc), appts: [] });
    }
    groups.get(key).appts.push(svc);
  });
  return Array.from(groups.values());
}

// Debounced search. Omitting `status` lets the endpoint apply its default
// (exclude cancelled/rescheduled) so only live upcoming appointments show.
// `loadMore` adds the next page; `more` is its state: idle, loading or failed.
const PAGE_SIZE = 50;
const NO_VISITS = { results: [], total: 0, page: 0, loading: false, error: null, more: 'idle' };

function fetchVisits(q, page, signal) {
  return adminFetch(
    `/admin/schedule/list?search=${encodeURIComponent(q)}&from=${etDateString()}&limit=${PAGE_SIZE}&page=${page}&suggest=1`,
    { signal },
  );
}

function useUpcomingVisits(query) {
  const q = query.trim();
  const [state, setState] = useState(NO_VISITS);
  const requestRef = useRef(null);

  useEffect(() => {
    if (q.length < 2) {
      setState(NO_VISITS);
      return undefined;
    }
    const request = new AbortController();
    requestRef.current = request;
    setState({ ...NO_VISITS, loading: true });
    const t = setTimeout(() => {
      fetchVisits(q, 1, request.signal)
        .then((d) => {
          if (!request.signal.aborted) setState({ ...NO_VISITS, results: d.services || [], total: d.total || 0, page: 1 });
        })
        .catch((e) => {
          if (!request.signal.aborted) setState({ ...NO_VISITS, error: e.message || 'Search failed' });
        });
    }, 250);
    return () => {
      request.abort();
      clearTimeout(t);
    };
  }, [q]);

  const loadMore = () => {
    const { signal } = requestRef.current;
    const page = state.page + 1;
    setState((prev) => ({ ...prev, more: 'loading' }));
    fetchVisits(q, page, signal)
      .then((d) => {
        if (signal.aborted) return;
        setState((prev) => {
          const seen = new Set(prev.results.map((svc) => svc.id));
          const added = (d.services || []).filter((svc) => !seen.has(svc.id));
          return { ...prev, results: [...prev.results, ...added], total: d.total || 0, page, more: 'idle' };
        });
      })
      .catch(() => {
        if (!signal.aborted) setState((prev) => ({ ...prev, more: 'failed' }));
      });
  };
  return { ...state, loadMore };
}

// The server pages the results; this says how many are showing and gets the rest.
function MoreVisits({ page, total, more, onMore }) {
  if (page * PAGE_SIZE >= total) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
      <span role={more === 'failed' ? 'alert' : 'status'} className={cn('text-14', more === 'failed' ? 'text-alert-fg' : 'text-ink-secondary')}>
        {more === 'failed' ? 'Could not load more. Try again.' : `Showing ${page * PAGE_SIZE} of ${total}`}
      </span>
      <Button type="button" density="comfortable" disabled={more === 'loading'} onClick={onMore}>
        {more === 'loading' ? 'Loading…' : 'Show more'}
      </Button>
    </div>
  );
}

export default function ScheduleClientSearch({ onSelect, className, autoFocus = false }) {
  const [query, setQuery] = useState('');
  const { results, total, page, loading, error, more, loadMore } = useUpcomingVisits(query);
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);
  const inputRef = useRef(null);

  // Dismiss the results panel on an outside click/tap.
  useEffect(() => {
    const handle = (e) => {
      if (containerRef.current && !containerRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', handle, true);
    return () => document.removeEventListener('pointerdown', handle, true);
  }, []);

  const clear = useCallback(() => {
    setQuery('');
    inputRef.current?.focus();
  }, []);

  function handleSelect(svc) {
    setQuery('');
    setOpen(false);
    inputRef.current?.blur();
    onSelect?.(svc);
  }

  const trimmed = query.trim();
  const showPanel = open && trimmed.length >= 2;
  const groups = groupByCustomer(results);

  // Leave space below the keyboard for the date, address and first result.
  useEffect(() => {
    if (showPanel && window.innerWidth < 768) containerRef.current?.scrollIntoView?.({ block: 'start' });
  }, [showPanel]);

  return (
    <div ref={containerRef} className={cn('relative scroll-mt-4', className)}>
      <div className="relative">
        <SearchInput
          className="[&_input]:!pr-11 [&_input::-webkit-search-cancel-button]:hidden"
          ref={inputRef}
          autoFocus={autoFocus}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          aria-label="Search"
        />
        {query && (
          <button
            type="button"
            onClick={clear}
            aria-label="Clear search"
            className="absolute right-0 top-1/2 -translate-y-1/2 inline-flex items-center justify-center h-11 w-11 bg-transparent border-0 text-ink-secondary hover:text-zinc-900 u-focus-ring rounded-xs"
          >
            <X size={16} strokeWidth={1.75} />
          </button>
        )}
      </div>

      {showPanel && (
        <div className="relative mt-1 z-40 max-h-[50dvh] overflow-y-auto rounded-[12px] border border-solid border-[var(--waves-ice-border)] bg-white shadow-sm md:absolute md:left-0 md:right-0 md:top-full md:max-h-[60vh]">
          {loading && <div role="status" className="p-3 text-14 text-ink-secondary">Searching…</div>}
          {!loading && error && <div role="alert" className="p-3 text-14 text-alert-fg">{error}</div>}
          {!loading && !error && results.length === 0 && (
            <div className="px-3 py-3 text-14 text-ink-secondary">
              No upcoming appointments for “{trimmed}”.
            </div>
          )}
          {!loading &&
            !error &&
            groups.map((group, at) => (
              <div
                key={group.key}
                className="border-b border-hairline border-zinc-100 last:border-b-0"
              >
                {group.approximate && !groups[at - 1]?.approximate && <DidYouMean />}
                <div className="px-3 pt-2 pb-1 flex items-baseline justify-between gap-2">
                  <span className="text-14 font-medium text-ink-primary break-words min-w-0">
                    {group.name}
                  </span>
                  <span className="u-nums text-14 text-ink-secondary whitespace-nowrap">
                    {group.appts.length} upcoming
                  </span>
                </div>
                {group.appts.map((svc) => (
                  <button
                    key={svc.id}
                    type="button"
                    onClick={() => handleSelect(svc)}
                    className="flex min-h-11 w-full cursor-pointer flex-col items-start gap-0.5 border-0 bg-white px-3 py-2 text-left hover:bg-[var(--waves-ice)] u-focus-ring"
                  >
                    <span className="text-14 font-medium text-ink-primary [overflow-wrap:anywhere]">
                      {svc.serviceType || 'Service'}
                    </span>
                    <span className="u-nums text-14 text-ink-secondary">
                      {formatDateLabel(svc.scheduledDate)}
                      {formatWindow(svc) ? ` · ${formatWindow(svc)}` : ''}
                    </span>
                    {svc.address && <span className="text-14 text-ink-secondary [overflow-wrap:anywhere]">{svc.address}</span>}
                  </button>
                ))}
              </div>
            ))}
          <MoreVisits {...{ page, total, more }} onMore={loadMore} />
        </div>
      )}
    </div>
  );
}
