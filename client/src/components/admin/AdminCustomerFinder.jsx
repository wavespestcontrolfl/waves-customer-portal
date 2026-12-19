import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Calendar, ChevronRight, FileText, User } from 'lucide-react';
import { Button } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { formatETDate, formatETDateOnly } from '../../lib/timezone';
import { formatTimeWindow } from '../schedule/timeWindow';
import { appointmentUrl } from '../schedule/visitActions';

const DEBOUNCE_MS = 110;
const REUSE_MS = 15_000;
const IDLE = { status: 'idle', items: [], total: 0 };

function formatPhone(raw) {
  const text = String(raw || '').trim();
  const digits = text.replace(/\D/g, '');
  const ten = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  return ten.length === 10 ? `(${ten.slice(0, 3)}) ${ten.slice(3, 6)}-${ten.slice(6)}` : text;
}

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
  services: { title: 'Visits', icon: Calendar, result: visitResult },
  estimates: { title: 'Quotes', icon: FileText, result: quoteResult },
};

function recentResult(recent, scope, query) {
  const hit = recent?.get(scope);
  return hit?.query === query && Date.now() < hit.until ? hit.result : null;
}

function useCustomerSearch(trimmed, retryNonce, scope, recent) {
  const [state, setState] = useState(() => recentResult(recent, scope, trimmed) || IDLE);
  useEffect(() => {
    if (trimmed.length < 2) return undefined;
    const hit = recentResult(recent, scope, trimmed);
    if (!retryNonce && hit) {
      setState(hit);
      return undefined;
    }
    setState({ status: 'loading', items: [], total: 0 });
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const options = { signal: controller.signal, redirectOn401: false };
        const data = scope === 'services'
          ? await adminFetch(`/admin/schedule/list?search=${encodeURIComponent(trimmed)}&limit=5`, options)
          : scope === 'estimates'
          ? await adminFetch(`/admin/estimates?search=${encodeURIComponent(trimmed)}&limit=6`, options)
          : await adminFetch(`/admin/customers?search=${encodeURIComponent(trimmed)}&limit=5&view=compact`, options);
        if (controller.signal.aborted) return;
        const rows = Array.isArray(data?.[scope]) ? data[scope] : [];
        const total = Number.isFinite(Number(data?.total)) ? Number(data.total) : rows.length;
        const items = rows.slice(0, 5).map((row) => ({ id: row.id, ...records[scope].result(row) }));
        const result = { status: 'ready', items, total };
        if (items.length) recent?.set(scope, { query: trimmed, until: Date.now() + REUSE_MS, result });
        setState(result);
      } catch (err) {
        if (controller.signal.aborted || err?.name === 'AbortError') return;
        setState({ status: 'error', items: [], total: 0 });
      }
    }, retryNonce ? 0 : DEBOUNCE_MS);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [trimmed, retryNonce, scope, recent]);

  return state;
}

export default function AdminCustomerFinder({ query, onSelect, recent, scope = 'customers' }) {
  const trimmed = String(query || '').trim();
  const [retryNonce, setRetryNonce] = useState(0);
  const { status, items, total } = useCustomerSearch(trimmed, retryNonce, scope, recent);
  const { title, icon: Icon } = records[scope];
  const noun = title.toLowerCase();
  if (trimmed.length < 2) return scope === 'customers' ? null :
    <p role="status" className="px-2 py-2 text-14 text-ink-secondary">Enter at least two characters to find {noun}.</p>;

  return <section aria-label={title} className="peer pt-2">
    <h2 className="admin-nav-section-label m-0 px-2 pb-1 text-14 font-medium">{title}</h2>
    {status === 'loading' && <p role="status" className="px-2 py-1 text-14 text-zinc-500">Searching {noun}…</p>}
    {status === 'error' && <div role="alert" className="flex items-center justify-between gap-2 px-2 py-1 text-14 text-zinc-600">
      <span>Couldn’t search {noun}.</span>
      <Button variant="ghost" className="shrink-0 !px-3" onClick={() => setRetryNonce((n) => n + 1)}>Retry</Button>
    </div>}
    {status === 'ready' && items.length === 0 && <p role="status" className="px-2 py-1 text-14 text-zinc-500">No matching {noun}.</p>}
    {status === 'ready' && items.length > 0 && <>
      <ul aria-label={title} className="m-0 list-none p-0">
        {items.map((item) => {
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
      {total > items.length && <p role="status" className="px-2 pt-1 text-14 text-zinc-500">{scope === 'estimates' ? 'Showing the first 5.' : `Showing ${items.length} of ${total}.`} Keep typing to narrow results.</p>}
    </>}
  </section>;
}
