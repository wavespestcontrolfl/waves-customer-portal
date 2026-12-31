import { adminFetch } from '../utils/admin-fetch';

// For usePagedSearch: every active neighborhood by its name, also one that has no home and no entrance yet, in one `county` when it
// is given.
export const neighborhoodFinder = (county) => async (words, page, { limit, signal }) => {
  const inCounty = county ? `&county=${encodeURIComponent(county)}` : '';
  const data = await adminFetch(`/admin/neighborhood-access?q=${encodeURIComponent(words)}&limit=${limit}&offset=${(page - 1) * limit}&picker=1${inCounty}`, { signal });
  return { rows: data?.neighborhoods || [], total: Number(data?.total) || 0 };
};
