import { matchesAllCatalogTokens, tokenizeCatalogText } from './catalog-search';
import { etDateString } from './timezone';
import { readSearchRun } from '@search-period';

const OVERDUE_DRAFT_MS = 24 * 60 * 60 * 1000;

// A WDO report is waited on by a closing, so a draft older than a day is called out.
export function wdoDraftOverdueAt(report) {
  if (report.project_type !== 'wdo_inspection' || ['sent', 'closed'].includes(report.status)) return Infinity;
  const created = Date.parse(report.created_at || '');
  return created > 0 ? created + OVERDUE_DRAFT_MS + 1 : Infinity;
}

export function isOverdueWdoDraft(report, now = Date.now()) {
  return now >= wdoDraftOverdueAt(report);
}

// The day a report's row shows: its own date, else the Eastern day it was created.
export function reportDay(report) {
  const own = /^\d{4}-\d{2}-\d{2}/.exec(String(report.project_date || ''))?.[0];
  if (own) return own;
  const created = new Date(report.created_at || NaN);
  return Number.isNaN(created.getTime()) ? '' : etDateString(created);
}

const MONTHS = 'january february march april may june july august september october november december'.split(' ');

// Keep the month and day together. "Dec 20" must not match the year 2026 or house number 20.
function dateWords(day) {
  if (!day) return [];
  const [year, month, date] = day.split('-');
  return [day, MONTHS[Number(month) - 1], Number(date), year, `${month}/${date}/${year}`];
}

function normalizeReportDates(query) {
  return String(query ?? '').toLowerCase()
    .replace(/\b([a-z]+)\.?\s+(\d{1,2})\b/g, (text, word, date) => {
      const i = MONTHS.findIndex((month) => month === word || month.slice(0, 3) === word || (month === 'september' && word === 'sept'));
      return i < 0 ? text : `${i + 1}/${date}`;
    })
    .replace(/\b(\d{1,2})\/(\d{1,2})\b/g, (_, m, d) => `${m.padStart(2, '0')}/${d.padStart(2, '0')}`);
}

// Everything a report can be found by. The status and both type names are here because the
// search took the place of the status and type filters. `overdue` comes with the labels, so the
// search finds exactly the drafts that the warning counts.
export function reportSearchTokens(report, { typeLabel, fullTypeLabel, statusLabel, overdue }) {
  return tokenizeCatalogText([
    report.customer_name, typeLabel, fullTypeLabel, statusLabel, report.title, report.tech_name,
    report.city, report.address_line1, report.findings?.property_address, report.findings?.treatment_address,
    overdue ? 'overdue' : '',
    ...dateWords(reportDay(report)),
  ].filter(Boolean).join(' '));
}

// Every typed word must start a word of the report, in any order, and its day must be in the typed days ("last month").
export function reportMatches(report, tokens, query, today = etDateString()) {
  const { from, to, words } = readSearchRun(query, today);
  const day = reportDay(report);
  if ((from && day < from) || (to && (!day || day > to))) return false;
  return matchesAllCatalogTokens(tokens, tokenizeCatalogText(normalizeReportDates(words)), { wordStart: true });
}
