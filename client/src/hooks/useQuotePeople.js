import { useEffect, useRef, useState } from 'react';

// Who a quote is for: customers and open leads matching the words typed. The server pages both lists,
// and `loadMore` adds the next page, so nobody who matches is out of reach.
const PAGE_SIZE = 100;
const NOBODY = { rows: [], total: 0, status: 'idle' };
const LOADING = { ...NOBODY, status: 'loading' };
const FAILED = { ...NOBODY, status: 'error' };

// `suggest=1` adds sound-alike names, marked `approximate`, when few names match exactly.
const customersPath = (q, page) => `/api/admin/customers?search=${encodeURIComponent(q)}&suggest=1&view=compact&limit=${PAGE_SIZE}&page=${page}`;
// Only leads a new estimate can attach to: no customer record (that person is found through the
// customer), no estimate yet, and a phone or an email. The server filters before it pages.
const leadsPath = (q, page) => `/api/admin/leads?status=open&estimate_attachable=1&limit=${PAGE_SIZE}&page=${page}&search=${encodeURIComponent(q)}`;

async function read(path, key, { token, signal }) {
  const response = await fetch(path, { headers: { Authorization: `Bearer ${token}` }, signal });
  if (!response.ok) throw new Error('Search failed');
  const data = await response.json();
  return { rows: data[key] || [], total: Number(data.total) || 0, status: 'done' };
}
const readCustomers = (q, page, options) => read(customersPath(q, page), 'customers', options);
async function readLeads(q, page, options) {
  const found = await read(leadsPath(q, page), 'leads', options);
  return { ...found, rows: found.rows.filter((lead) => lead?.id && !lead.customer_id) };
}

function append(before, next) {
  const seen = new Set(before.rows.map((row) => row.id));
  return { ...next, rows: [...before.rows, ...next.rows.filter((row) => !seen.has(row.id))] };
}

export default function useQuotePeople({ search, token, off, askLeads }) {
  const [customers, setCustomers] = useState(NOBODY);
  const [leads, setLeads] = useState(NOBODY);
  const [page, setPage] = useState(1);
  const [more, setMore] = useState('idle');
  const request = useRef(null);
  // Read through a ref so a change here does not refire a search.
  const askLeadsRef = useRef(askLeads);
  askLeadsRef.current = askLeads;

  useEffect(() => {
    setPage(1);
    setMore('idle');
    const words = search.trim();
    if (off || words.length < 2) {
      setCustomers(NOBODY);
      setLeads(NOBODY);
      return undefined;
    }
    const controller = new AbortController();
    const options = { token, signal: controller.signal };
    request.current = options;
    const withLeads = askLeadsRef.current;
    setCustomers(LOADING);
    setLeads(withLeads ? LOADING : NOBODY);
    // Two independent requests: the customers never wait for the leads, and each reports its own failure.
    const show = (reading, set) => reading.catch(() => FAILED).then((found) => { if (!controller.signal.aborted) set(found); });
    const timer = setTimeout(() => {
      show(readCustomers(words, 1, options), setCustomers);
      if (withLeads) show(readLeads(words, 1, options), setLeads);
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [search, token, off]);

  const left = (list) => page * PAGE_SIZE < list.total;
  const loadMore = async () => {
    const q = search.trim();
    const options = request.current;
    setMore('loading');
    try {
      const [moreCustomers, moreLeads] = await Promise.all([
        left(customers) ? readCustomers(q, page + 1, options) : null,
        left(leads) ? readLeads(q, page + 1, options) : null,
      ]);
      if (options.signal.aborted) return;
      if (moreCustomers) setCustomers((before) => append(before, moreCustomers));
      if (moreLeads) setLeads((before) => append(before, moreLeads));
      setPage(page + 1);
      setMore('idle');
    } catch {
      if (!options.signal.aborted) setMore('failed');
    }
  };

  // Both lists share one page number, so Load waits for both first pages.
  const settling = [customers, leads].some((list) => list.status === 'loading');
  const total = customers.total + leads.total;
  const shown = Math.min(page * PAGE_SIZE, customers.total) + Math.min(page * PAGE_SIZE, leads.total);
  return {
    customers: customers.rows, status: customers.status, leads: leads.rows, leadStatus: leads.status,
    paging: { shown, total, more: settling ? 'loading' : more, onMore: loadMore },
  };
}
