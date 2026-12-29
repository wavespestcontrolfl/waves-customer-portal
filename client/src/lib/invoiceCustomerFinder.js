import { cleanSearchInput } from "@search-query";

// Customers an invoice or a check can go to, for usePagedSearch. These rows carry the billing fields a new invoice reads.
export const invoiceCustomerFinder = (adminFetch) => async (words, page, { limit }) => {
  const data = await adminFetch(`/admin/invoices/customers/search?q=${encodeURIComponent(cleanSearchInput(words))}&limit=${limit}&page=${page}`);
  const rows = data?.customers || [];
  return { rows, total: Number(data?.total) || rows.length };
};
