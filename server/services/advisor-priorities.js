/**
 * Deterministic, read-only Advisor Priorities aggregator for admin Today.
 * Reads weekly PPC/SEO/Tax reports, 30d canonical adResults, and tax_filing_calendar.
 * No external calls, models, writes, or customer PII. Each source fails independently.
 */
const db = require('../models/db');
const { etDateString } = require('../utils/datetime-et');
const { addDateOnlyDays, dateOnlyString, diffDateOnlyDays } = require('../utils/date-only');
const { adResults } = require('./ads/ad-results');
const { paidCallbacks } = require('./ads/paid-callbacks');

const LINKS = { ppc: '/admin/ppc?tab=advisor', seo: '/admin/seo?workspace=command&view=advisor', tax: '/admin/tax?tab=filings' };
const TAX_HISTORY = '/admin/tax?tab=advisor';
const CLOSED = ['filed', 'paid', 'skipped'];
const VALID_GRADE = /^[ABCDF][+-]?$/i;

function parseJson(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

const cleanText = (v, max = 140) => { const s = String(v || '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1).trimEnd()}…` : s; };
const num = (v) => (v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const cents = (n) => Math.round(n * 100) / 100;
const fmtUsd = (n) => `$${n.toLocaleString('en-US', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const health = (source, label, status, date, note, link) => ({ source, label, status, date, note, link });
const safeRead = (fn) => Promise.resolve().then(fn).then((value) => ({ ok: true, value }), (error) => ({ ok: false, error }));

function checkFreshDate(date, todayEt, label) {
  const age = diffDateOnlyDays(date, todayEt);
  if (!date || age == null || age < 0) return { status: 'failed', note: `${label} date is missing or in the future.` };
  return age > 7 ? { status: 'stale', note: `${label} is ${age}d old (weekly).` } : null;
}

function evaluateTaxReport(row, todayEt) {
  if (!row) return { trusted: false, health: health('tax', 'Tax advisor', 'unavailable', null, 'No weekly tax report saved.', TAX_HISTORY) };
  const date = dateOnlyString(row.report_date);
  const summary = String(row.executive_summary || '');
  const snapshot = parseJson(row.financial_snapshot);
  const grade = String(row.grade || '').trim();
  if (/partial data/i.test(summary) || snapshot?.partial === true) return { trusted: false, health: health('tax', 'Tax advisor', 'partial', date, 'Latest tax report has partial data.', TAX_HISTORY) };
  const verifiedRecords = /^n\/a$/i.test(grade) && snapshot?.reportSource === 'verified_records';
  if (/data-only report\s*\(ai unavailable\)/i.test(summary) || (snapshot?.daysTracked != null || (!verifiedRecords && !VALID_GRADE.test(grade)))) return { trusted: false, health: health('tax', 'Tax advisor', 'failed', date, 'Use the filing calendar. This report could not verify the totals.', TAX_HISTORY) };
  const issue = checkFreshDate(date, todayEt, 'Tax report');
  return issue ? { trusted: false, health: health('tax', 'Tax advisor', issue.status, date, issue.note, TAX_HISTORY) } : { trusted: true, health: health('tax', 'Tax advisor', 'ok', date, null, TAX_HISTORY) };
}

function evaluateSavedReport(row, todayEt, { source, label, link, failRe, partialRe }) {
  const date = dateOnlyString(row?.date);
  const status = (state, note, report = null) => ({
    trusted: state === 'ok', report, health: health(source, label, state, date, note, link),
  });
  const name = label.toLowerCase();
  if (!row) return status('unavailable', `No weekly ${name} report saved.`);
  const data = parseJson(row.report_data) || {};
  const grade = String(row.grade || data.grade).trim();
  const assessment = String(data.overall_assessment || '').trim();
  if (data.partial === true) return status('partial', `Latest ${name} report has incomplete coverage.`);
  if (!assessment || !VALID_GRADE.test(grade) || failRe.test(assessment)) {
    return status('failed', `Latest ${name} report failed.`);
  }
  if (data.fallback === true || partialRe?.test(assessment)) {
    return status('partial', `Latest ${name} report used fallback mode.`);
  }
  const issue = checkFreshDate(date, todayEt, label);
  return issue ? status(issue.status, issue.note) : status('ok', null, { date, data });
}

const evaluatePpcReport = (row, todayEt) => evaluateSavedReport(row, todayEt, { source: 'ppc', label: 'PPC advisor', link: LINKS.ppc, failRe: /ai advisor unavailable/i });
const evaluateSeoReport = (row, todayEt) => evaluateSavedReport(row, todayEt, { source: 'seo', label: 'SEO advisor', link: LINKS.seo, failRe: /no gsc or gbp data/i, partialRe: /auto-generated seo report/i });

function foldCampaignRow(byCampaign, row) {
  const campaign = cleanText(row?.campaign || '(no campaign)', 80);
  const key = row?.campaign_id ? String(row.campaign_id) : campaign.toLowerCase();
  const entry = byCampaign.get(key) || { key, campaign, spend: 0, leads: 0, booked: 0, paidCustomers: 0, incomplete: false };
  const vals = [row?.spend, row?.leads, row?.booked, row?.paid_customers].map(num);
  byCampaign.set(key, entry);
  if (vals.some((v) => v == null)) { entry.incomplete = true; return false; }
  entry.spend = cents(entry.spend + vals[0]); entry.leads += vals[1]; entry.booked += vals[2]; entry.paidCustomers += vals[3];
  return true;
}

function aggregatePpcEvidence(raw) {
  if (!raw || !Array.isArray(raw.rows) || raw.rows.length === 0 || !raw.totals) return null;
  const t = raw.totals;
  const [spend, leads, booked, paidCustomers, paid90] = [t.spend, t.leads, t.booked, t.paid_customers, t.paid90].map(num);
  if ([spend, leads, booked, paidCustomers, paid90].some((v) => v == null)) return null;
  const byCampaign = new Map();
  if (raw.rows.reduce((n, row) => n + (foldCampaignRow(byCampaign, row) ? 1 : 0), 0) === 0) return null;
  const top = [...byCampaign.values()].filter((c) => !c.incomplete && c.spend > 0 && c.booked === 0 && c.paidCustomers === 0)
    .sort((a, b) => b.spend - a.spend || a.campaign.localeCompare(b.campaign))[0] || null;
  return { summary: { since: dateOnlyString(raw.since), until: dateOnlyString(raw.until), spend: cents(spend), clicks: num(t.clicks), leads, calls: num(t.calls), booked, paidCustomers, paid90: cents(paid90) }, top };
}

function pickPpcPriority(evidence) {
  if (!evidence?.top) return null;
  const { summary, top } = evidence;
  const leadText = `${top.leads} ${top.leads === 1 ? 'lead' : 'leads'}`;
  const win = summary.since && summary.until ? ` (${summary.since} to ${summary.until})` : '';
  return {
    id: `ppc:campaign:${top.key}`, source: 'ppc', date: summary.until,
    title: `Check ${top.campaign} lead tracking`,
    why: `${fmtUsd(top.spend)} spent, ${leadText}, 0 booked, 0 paid${win}.`,
    outcome: top.leads === 0 ? 'Confirm ad tracking and lead attribution in PPC.' : 'Check lead follow-up and booking tracking in PPC.',
    link: LINKS.ppc,
  };
}

function pickSeoPriority(seoEval) {
  if (!seoEval.trusted || !seoEval.report) return null;
  const { date, data } = seoEval.report;
  for (const r of (Array.isArray(data.recommendations) ? data.recommendations : [])) {
    const priority = String(r?.priority || '').toLowerCase();
    const match = /^(?:https?:\/\/(?:www\.)?wavespestcontrol\.com)?(\/[a-z0-9_/-]+)$/i.exec(String(r?.page_or_query || '').trim());
    if (match && (match[1].length > 120 || match[1].includes('//'))) continue;
    if (!['high', 'medium'].includes(priority) || !match) continue;
    return { id: `seo:${date}:${match[1].toLowerCase()}`, source: 'seo', date, title: `Review ${match[1]}`, why: `Flagged ${priority} priority in the ${date} SEO report.`, outcome: 'Verify that visitors can request a quote on mobile.', link: LINKS.seo };
  }
  return null;
}

function normalizeDeadlines(rows, todayEt) {
  return (rows || []).reduce((acc, row) => {
    if (CLOSED.includes(String(row?.status || '').toLowerCase())) return acc;
    const original = dateOnlyString(row?.due_date);
    const possibleExtension = dateOnlyString(row?.extended_due_date);
    const dueDate = original || possibleExtension;
    const daysUntil = diffDateOnlyDays(todayEt, dueDate);
    if (!dueDate || daysUntil == null || daysUntil > 30) return acc;
    acc.push({ id: String(row.id), title: cleanText(row.title || row.filing_type || 'Tax filing', 120), periodLabel: cleanText(row.period_label, 40) || null, dueDate, possibleExtension: original ? possibleExtension : null, status: String(row.status || 'upcoming'), overdue: dueDate < todayEt, daysUntil, amountDue: num(row.amount_due), link: LINKS.tax });
    return acc;
  }, []).sort((a, b) => a.dueDate.localeCompare(b.dueDate)).slice(0, 6);
}

function pickTaxPriority(deadlines) {
  const d = deadlines.find((x) => x.overdue || x.daysUntil <= 7);
  if (!d) return { priority: null, remaining: deadlines };
  if (d.possibleExtension) {
    const priority = {
      id: `tax:deadline:${d.id}`, source: 'tax', date: d.dueDate, title: `Review ${d.title}`,
      why: `Original deadline ${d.dueDate}. Possible extension to ${d.possibleExtension}.`,
      outcome: 'Confirm the extension and check filing and payment status.', link: LINKS.tax,
    };
    return { priority, remaining: deadlines.filter((x) => x.id !== d.id) };
  }
  const timing = d.overdue ? `Overdue since ${d.dueDate}` : d.daysUntil === 0 ? `Due today (${d.dueDate})` : `Due ${d.dueDate} (${d.daysUntil}d)`;
  return { priority: { id: `tax:deadline:${d.id}`, source: 'tax', date: d.dueDate, title: `Review ${d.title}`, why: `${timing}${d.amountDue != null ? ` · ${fmtUsd(d.amountDue)} due` : ''}.`, outcome: 'Confirm filing and payment status.', link: LINKS.tax }, remaining: deadlines.filter((x) => x.id !== d.id) };
}

const evalOr = (res, fn, fb) => (res.ok ? fn(res.value) : fb);

async function buildAdvisorPriorities({ conn = db, now = new Date(), loadAdResults = adResults } = {}) {
  const todayEt = etDateString(now);
  const [since, until, horizon] = [addDateOnlyDays(todayEt, -30), addDateOnlyDays(todayEt, -1), addDateOnlyDays(todayEt, 30)];
  const [ppcRes, seoRes, taxRes, adRes, calRes, callbacks] = await Promise.all([
    safeRead(() => conn('ad_advisor_reports').orderBy('date', 'desc').orderBy('created_at', 'desc').first('date', 'grade', 'report_data')),
    safeRead(() => conn('seo_advisor_reports').orderBy('date', 'desc').orderBy('created_at', 'desc').first('date', 'grade', 'report_data')),
    safeRead(() => conn('tax_advisor_reports').orderBy('report_date', 'desc').orderBy('created_at', 'desc').first('report_date', 'grade', 'executive_summary', 'financial_snapshot')),
    safeRead(() => loadAdResults({ since, until, conn })),
    safeRead(() => conn('tax_filing_calendar').whereRaw("COALESCE(status, '') NOT IN (?, ?, ?)", CLOSED).whereRaw('COALESCE(due_date, extended_due_date) <= ?', [horizon]).orderByRaw('COALESCE(due_date, extended_due_date) ASC').limit(12).select('id', 'filing_type', 'title', 'period_label', 'due_date', 'extended_due_date', 'status', 'amount_due')),
    safeRead(() => paidCallbacks(conn, now)),
  ]);
  const ppcEval = evalOr(ppcRes, (v) => evaluatePpcReport(v, todayEt), { trusted: false, report: null, health: health('ppc', 'PPC advisor', 'unavailable', null, 'Could not read PPC reports.', LINKS.ppc) });
  const seoEval = evalOr(seoRes, (v) => evaluateSeoReport(v, todayEt), { trusted: false, report: null, health: health('seo', 'SEO advisor', 'unavailable', null, 'Could not read SEO reports.', LINKS.seo) });
  const taxEval = evalOr(taxRes, (v) => evaluateTaxReport(v, todayEt), { trusted: false, health: health('tax', 'Tax advisor', 'unavailable', null, 'Could not read tax reports.', LINKS.tax) });
  const ppcEvidence = adRes.ok ? aggregatePpcEvidence(adRes.value) : null;
  const ppcSummary = ppcEvidence?.summary || null;
  const adHealth = ppcSummary ? health('ad_results', 'Paid ad results', 'ok', ppcSummary.until, null, LINKS.ppc) : health('ad_results', 'Paid ad results', 'unavailable', null, '30-day paid ad outcomes unavailable.', LINKS.ppc);
  const calHealth = calRes.ok ? health('tax_calendar', 'Tax calendar', 'ok', todayEt, null, LINKS.tax) : health('tax_calendar', 'Tax calendar', 'unavailable', null, 'Could not read tax deadlines.', LINKS.tax);
  const { priority: taxPriority, remaining: deadlines } = pickTaxPriority(calRes.ok ? normalizeDeadlines(calRes.value, todayEt) : []);
  return { paidCallbacks: callbacks.ok ? callbacks.value : null, generatedAt: now.toISOString(), asOfDate: todayEt, priorities: [taxPriority, pickPpcPriority(ppcEvidence), pickSeoPriority(seoEval)].filter(Boolean).slice(0, 3), deadlines, health: [ppcEval.health, seoEval.health, taxEval.health, adHealth, calHealth], ppcSummary };
}

module.exports = { buildAdvisorPriorities, evaluatePpcReport, evaluateSeoReport, evaluateTaxReport, normalizeDeadlines, LINKS };
