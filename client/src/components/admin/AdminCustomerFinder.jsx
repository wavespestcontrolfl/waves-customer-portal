// admin-ui-standard: v1
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Calendar, ChevronRight, FileText, User } from 'lucide-react';
import { Button } from '../ui';
import MoreMatches from './MoreMatches';
import { renderWithDidYouMean } from './DidYouMean';
import { adminFetch } from '../../utils/admin-fetch';
import { formatPhone } from '../../lib/formatPhone';
import { formatETDate, formatETDateOnly } from '../../lib/timezone';
import { formatTimeWindow } from '../schedule/timeWindow';
import { appointmentUrl } from '../schedule/visitActions';

const DEBOUNCE_MS = 110;
const REUSE_MS = 15_000;
const FIRST = 5;
const PAGE_SIZE = 50;
const IDLE = { status: 'idle', items: [], total: 0, page: 0 };

function customerTitle(customer) {
  const name = [customer.firstName, customer.lastName].filter(Boolean).join(' ').trim();
  const company = String(customer.companyName || '').trim();
  if (name && company && company.toLowerCase() !== name.toLowerCase()) return `${name} · ${company}`;
  return name || company || 'Customer';
}

function customerDetails(customer) {
  const matched = customer.matchedContact;
  const isAlternate = Boolean(matched?.kind && matched.kind !== 'primary');
  const contact = isAlternate
    ? [matched.label, formatPhone(matched.phone)].filter(Boolean).join(' ')
    : formatPhone(customer.phone);
  const address = customer.matchedHomeAddress
    ? `Matched home: ${customer.matchedHomeAddress}`
    : (customer.address || customer.city || '');
  const parts = [contact, address].filter(Boolean);
  if (!parts.length && customer.email) parts.push(customer.email);
  return parts.join(' · ');
}

function visitResult(row) {
  const date = formatETDateOnly(row.scheduledDate, { weekday: 'short', month: 'short', day: 'numeric' });
  const time = formatTimeWindow(row.windowStart, row.windowEnd);
  return {
    title: row.customerName || 'Visit',
    summary: [date, time].filter(Boolean).join(' · '),
    details: [row.serviceType, row.address || row.city, row.status?.replaceAll('_', ' ')].filter(Boolean).join(' · '),
    to: appointmentUrl(row.id, row.scheduledDate),
  };
}

function quoteResult(row) {
  const date = row.createdAt && formatETDate(row.createdAt, { month: 'short', day: 'numeric', year: 'numeric' });
  return {
    title: row.customerName || 'Quote',
    summary: [row.serviceInterest, date].filter(Boolean).join(' · '),
    details: [row.address, row.status?.replaceAll('_', ' ')].filter(Boolean).join(' · '),
    to: `/admin/pipeline?tab=estimates&selectedQuote=${encodeURIComponent(row.id)}`,
  };
}

const records = {
  customers: { title: 'Customers', icon: User, result: (row) => ({
    title: customerTitle(row), details: customerDetails(row), to: `/admin/customers?customerId=${encodeURIComponent(row.id)}`,
  }) },
  services: { title: 'Upcoming visits', icon: Calendar, result: visitResult },
  estimates: { title: 'Quotes', icon: FileText, result: quoteResult },
};

function recentResult(recent, scope, query) {
  const hit = recent?.get(scope);
  return hit?.query === query && Date.now() < hit.until ? hit.result : null;
}

// One page of a section. Quotes send no total, so one row past the page says there are more: their total is null while there are.
async function readPage(scope, words, { page = 1, size }, signal) {
  const options = { signal, redirectOn401: false };
  const search = encodeURIComponent(words);
  const data = scope === 'services'
    ? await adminFetch(`/admin/schedule/list?search=${search}&limit=${size}&page=${page}`, options)
    : scope === 'estimates'
    ? await adminFetch(`/admin/estimates?search=${search}&limit=${size}&page=${page}`, options)
    : await adminFetch(`/admin/customers?search=${search}&limit=${size}&page=${page}&view=compact&suggest=1`, options);
  const rows = Array.isArray(data?.[scope]) ? data[scope] : [];
  return { rows: rows.map((row) => ({ id: row.id, approximate: row.approximate, ...records[scope].result(row) })), total: data?.total == null ? null : Number(data.total) };
}

// The first five come by themselves. Load then reads whole pages: the first of them holds the five again, so each row is kept once.
function useCustomerSearch(trimmed, retryNonce, scope, recent) {
  const [state, setState] = useState(() => recentResult(recent, scope, trimmed) || IDLE);
  const [more, setMore] = useState('idle');
  const request = useRef(null);
  useEffect(() => {
    if (trimmed.length < 2) return undefined;
    const controller = new AbortController();
    request.current = controller;
    const stop = () => controller.abort();
    const hit = recentResult(recent, scope, trimmed);
    if (!retryNonce && hit) {
      setState(hit);
      return stop;
    }
    setState({ ...IDLE, status: 'loading' });
    const timer = setTimeout(async () => {
      try {
        const { rows, total } = await readPage(scope, trimmed, { size: scope === 'estimates' ? FIRST + 1 : FIRST }, controller.signal);
        if (controller.signal.aborted) return;
        // Sound-alikes come after every match, so all of them stay: Load counts matches only.
        const items = rows.filter((row, index) => row.approximate || index < FIRST);
        const result = { status: 'ready', items, total: total ?? (rows.length > FIRST ? null : items.length), page: 0 };
        if (items.length) recent?.set(scope, { query: trimmed, until: Date.now() + REUSE_MS, result });
        setState(result);
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setState({ ...IDLE, status: 'error' });
      }
    }, retryNonce ? 0 : DEBOUNCE_MS);
    return () => { clearTimeout(timer); stop(); };
  }, [trimmed, retryNonce, scope, recent]);

  const onMore = async () => {
    const { signal } = request.current;
    const page = state.page + 1;
    setMore('loading');
    try {
      const { rows, total } = await readPage(scope, trimmed, { page, size: PAGE_SIZE }, signal);
      if (signal.aborted) return;
      const seen = new Set(state.items.map((item) => item.id));
      const items = [...state.items, ...rows.filter((row) => !seen.has(row.id))];
      // A short page is the last one, whatever was counted.
      const last = rows.length < PAGE_SIZE;
      setState({ status: 'ready', items, total: last ? items.length : total, page });
      setMore('idle');
    } catch {
      if (!signal.aborted) setMore('failed');
    }
  };

  return { ...state, more, onMore };
}

export default function AdminCustomerFinder({ query, onSelect, recent, scope = 'customers' }) {
  const trimmed = String(query || '').trim();
  const [retryNonce, setRetryNonce] = useState(0);
  const { status, items, total, more, onMore } = useCustomerSearch(trimmed, retryNonce, scope, recent);
  const { title, icon: Icon } = records[scope];
  const noun = title.toLowerCase();
  if (trimmed.length < 2) return null;

  return <section aria-label={title} className="peer pt-2">
    <h2 className="admin-nav-section-label m-0 px-2 pb-1 text-14 font-medium">{title}</h2>
    {status === 'loading' && <p role="status" className="px-2 py-1 text-14 text-zinc-500">Searching {noun}…</p>}
    {status === 'error' && <div role="alert" className="flex items-center justify-between gap-2 px-2 py-1 text-14 text-zinc-600">
      <span>Couldn’t search {noun}.</span>
      <Button variant="primary" className="min-h-11 shrink-0 !px-3" onClick={() => setRetryNonce((n) => n + 1)}>Retry</Button>
    </div>}
    {status === 'ready' && items.length === 0 && <p role="status" className="px-2 py-1 text-14 text-zinc-500">No matching {noun}.{scope === 'estimates' && ' Archived quotes are not searched.'}</p>}
    {status === 'ready' && items.length > 0 && <>
      <ul aria-label={title} className="m-0 list-none p-0">
        {renderWithDidYouMean(items, (item) => {
          const { title: label, summary, details, to } = item;
          return <li key={item.id}>
            <Link to={to}
              className="admin-nav-item ui-control ui-action flex min-h-11 w-full min-w-0 items-center gap-2.5 rounded-[10px] px-3 py-2 text-left text-14 font-medium text-ink-primary no-underline hover:bg-zinc-50"
              onClick={(event) => {
                if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
                onSelect();
              }}>
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-sky-50 text-sky-700"><Icon size={18} aria-hidden /></span>
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <span className="block text-16 font-medium">{label}</span>
                {summary && <span className="block text-14 font-medium text-sky-700">{summary}</span>}
                {details && <span className="block break-words text-14 font-normal leading-snug text-ink-secondary">{details}</span>}
              </span>
              <ChevronRight size={16} className="shrink-0 text-zinc-500" aria-hidden />
            </Link>
          </li>;
        })}
      </ul>
      <MoreMatches shown={items.length} total={total} more={more} onMore={onMore} />
    </>}
  </section>;
}
