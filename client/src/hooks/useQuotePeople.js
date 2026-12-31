import usePagedSearch from './usePagedSearch';

// Who a quote is for: customers and open leads matching the words typed. Two independent searches: the customers never wait for the
// leads, and each reports its own failure. One Load moves both on.

async function read(path, key, { token, signal }) {
  const response = await fetch(path, { headers: { Authorization: `Bearer ${token}` }, signal });
  if (!response.ok) throw new Error('Search failed');
  const data = await response.json();
  return { rows: data[key] || [], total: Number(data.total) || 0 };
}

// `suggest=1` adds sound-alike names, marked `approximate`, when few names match exactly.
const askCustomers = (token) => (q, page, { limit, signal }) => read(
  `/api/admin/customers?search=${encodeURIComponent(q)}&suggest=1&view=compact&limit=${limit}&page=${page}`, 'customers', { token, signal },
);
// Only leads a new estimate can attach to: no customer record (that person is found through the
// customer), no estimate yet, and a phone or an email. The server filters before it pages.
const askLeadsOf = (token) => async (q, page, { limit, signal }) => {
  const found = await read(`/api/admin/leads?status=open&estimate_attachable=1&limit=${limit}&page=${page}&search=${encodeURIComponent(q)}`, 'leads', { token, signal });
  return { ...found, rows: found.rows.filter((lead) => lead?.id && !lead.customer_id) };
};

function moreOf(lists) {
  if (lists.some(({ paging }) => paging.more === 'loading')) return 'loading';
  return lists.some(({ paging }) => paging.more === 'failed') ? 'failed' : 'idle';
}
const sum = (lists, key) => lists.reduce((all, { paging }) => all + paging[key], 0);

export default function useQuotePeople({ search, token, off, askLeads }) {
  const customers = usePagedSearch({ search, off, wait: 300, ask: askCustomers(token) });
  const leads = usePagedSearch({ search, off, wait: 300, ask: askLeads ? askLeadsOf(token) : null });
  const lists = [customers, leads];
  const onMore = () => lists.filter(({ paging }) => paging.shown < paging.total).forEach(({ paging }) => paging.onMore());
  return {
    customers: customers.results, status: customers.status, leads: leads.results, leadStatus: leads.status,
    paging: { shown: sum(lists, 'shown'), total: sum(lists, 'total'), more: moreOf(lists), onMore },
  };
}
