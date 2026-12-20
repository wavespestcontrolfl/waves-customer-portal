import { matchesAllCatalogTokens, tokenizeCatalogText } from './catalog-search';

const OVERDUE_DRAFT_MS = 24 * 60 * 60 * 1000;

// A WDO report is waited on by a closing, so a draft older than a day is called out.
export function isOverdueWdoDraft(report, now = Date.now()) {
  if (report.project_type !== 'wdo_inspection' || ['sent', 'closed'].includes(report.status)) return false;
  const created = Date.parse(report.created_at || '');
  return created > 0 && now - created > OVERDUE_DRAFT_MS;
}

// The date on the row, in the ways staff type it: December 17, 2026 and 12/17/2026 and 2026-12-17.
function dateWords(value) {
  const day = /^\d{4}-\d{2}-\d{2}/.exec(String(value || ''))?.[0];
  if (!day) return [];
  const date = new Date(`${day}T12:00:00Z`);
  const write = (options) => date.toLocaleDateString('en-US', { timeZone: 'UTC', ...options });
  return [day, write({ month: 'long', day: 'numeric', year: 'numeric' }), write({ month: 'numeric', day: 'numeric', year: 'numeric' })];
}

// Everything a report can be found by. The status and both type names are here because the
// search took the place of the status and type filters.
export function reportSearchTokens(report, { typeLabel, fullTypeLabel, statusLabel }) {
  return tokenizeCatalogText([
    report.customer_name, typeLabel, fullTypeLabel, statusLabel, report.title, report.tech_name,
    report.city, report.address_line1, report.findings?.property_address, report.findings?.treatment_address,
    isOverdueWdoDraft(report) ? 'overdue' : '',
    ...dateWords(report.project_date || report.created_at),
  ].filter(Boolean).join(' '));
}

// Every typed word must start a word of the report, in any order.
export function reportMatches(tokens, query) {
  return matchesAllCatalogTokens(tokens, tokenizeCatalogText(query), { wordStart: true });
}
