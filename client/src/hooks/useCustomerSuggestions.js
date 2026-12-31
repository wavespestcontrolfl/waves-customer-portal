import { adminFetch } from '../utils/admin-fetch';
import usePagedSearch from './usePagedSearch';

// `suggest=1` adds sound-alike names, marked `approximate`, when few names match exactly: a list of these rows goes through
// renderWithDidYouMean.
const finder = (extra) => async (words, page, { limit, signal }) => {
  const data = await adminFetch(`/admin/customers?search=${encodeURIComponent(words)}&suggest=1&view=compact&limit=${limit}&page=${page}${extra}`, { signal });
  return { rows: data?.customers || [], total: Number(data?.total) || 0 };
};
export const findCustomers = finder('');
const findCustomersWithEmail = finder('&hasEmail=1');

// Customers matching a typed name, phone or email, for every picker.
export default function useCustomerSuggestions(query, enabled = true, { withEmail = false, keepRows = false } = {}) {
  return usePagedSearch({ search: query, off: !enabled, ask: withEmail ? findCustomersWithEmail : findCustomers, keepRows });
}
