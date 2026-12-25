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
import { useIntelligenceBarActions } from '../../hooks/useIntelligenceBarPageData';
import { Button, cn, SearchInput } from '../ui';
import AskBarTools from '../admin/AskBarTools';
import DictationButton from '../tech/DictationButton';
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
        {more === 'loading' ? 'Loading…' : 'Load'}
      </Button>
    </div>
  );
}

// The same box as Waves AI above the page, but it says "Search" and shows its mic
// before it is tapped (owner 2026-12-24). The plus joins once it is in use.
const SEARCH_WORDS = { channel: 'search' };

function VisitSearchBox({ inputRef, query, setQuery, onType, inUse, onClear }) {
  const { askPhotoRef } = useIntelligenceBarActions();
  const [note, setNote] = useState(null);
  useEffect(() => { if (!inUse) setNote(null); }, [inUse]);
  // This search reads names, not pictures: Waves AI takes the photo and the words.
  const sendPhoto = (files) => {
    if (!askPhotoRef?.current?.(files, query.trim())) {
      setNote('Waves AI is busy. Add the photo again when it finishes.');
      return;
    }
    setNote(null);
    setQuery('');
  };
  return (
    <section aria-label="Appointment search" className={cn('ask-bar !mb-0', inUse && 'ask-bar--active')}>
      <div className="ask-bar__line">
        <SearchInput
          className="ask-bar__search"
          data-own-mic="true"
          ref={inputRef}
          restHint="Search"
          value={query}
          onChange={(e) => onType(e.target.value)}
          aria-label="Search"
        />
        {query && (
          <button type="button" onClick={onClear} aria-label="Clear search" className="ask-bar__quiet ask-bar__clear u-focus-ring">
            <X size={18} aria-hidden />
          </button>
        )}
        <AskBarTools shown addAttachments={inUse ? sendPhoto : undefined}>
          <DictationButton
            title="Tap to talk"
            size={38}
            dictationContext={SEARCH_WORDS}
            onAppend={(words) => onType((prev) => (prev ? `${prev.trimEnd()} ${words}` : words))}
          />
        </AskBarTools>
      </div>
      {note && <div role="status" className="ask-bar__note">{note}</div>}
    </section>
  );
}

export default function ScheduleClientSearch({ onSelect, className }) {
  const [query, setQuery] = useState('');
  const { results, total, page, loading, error, more, loadMore } = useUpcomingVisits(query);
  const [open, setOpen] = useState(false);
  const containerRef = useRef(null);
  const inputRef = useRef(null);

  // Dismiss the results panel on an outside click/tap.
  useEffect(() => {
    const handle = (e) => {
      // The recording strip is drawn outside this box and still belongs to it.
      if (!containerRef.current?.contains(e.target) && !e.target.closest?.('[data-focused-box-mic="true"]')) {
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

  // Typed or spoken words bring the results back after a press outside put them away.
  const type = (text) => { setQuery(text); setOpen(true); };

  function handleSelect(svc) {
    setQuery('');
    setOpen(false);
    inputRef.current?.blur();
    onSelect?.(svc);
  }

  const trimmed = query.trim();
  const showPanel = open && trimmed.length >= 2;
  const groups = groupByCustomer(results);

  // Keyboard users leave with Tab.
  const onBlur = (e) => {
    if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false);
  };

  // Leave space below the keyboard for the date, address and first result.
  useEffect(() => {
    if (showPanel && window.innerWidth < 768) containerRef.current?.scrollIntoView?.({ block: 'start' });
  }, [showPanel]);

  return (
    <div ref={containerRef} className={cn('relative scroll-mt-4', className)} onFocus={() => setOpen(true)} onBlur={onBlur}>
      <VisitSearchBox inputRef={inputRef} query={query} setQuery={setQuery} onType={type}
        inUse={open || Boolean(query)} onClear={clear} />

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
