/**
 * Read-only review helpers for parked Zelle payment notices (zero mutations, zero customer comms):
 * live candidate filtering, advisory recent-paid-Zelle hints, and full-set Morning Ops summary.
 */
const db = require('../models/db');
const logger = require('./logger');
const { invoiceAmountDue } = require('./invoice-helpers');
const { openSelfPayInvoicesByIds, openBalanceSummary, openSelfPayInvoicesByAmountDue, rowIsSelfPayDue, MAX_AMOUNT_CANDIDATES } = require('./open-balance');
const { payerNameCorroborates, payerLastNameMatches } = require('../utils/name-match');
const { etDateString, addETDays } = require('../utils/datetime-et');

const RECENT_PAID_ZELLE_WINDOW_DAYS = 7;
const NEAR_AMOUNT_TOLERANCE_CENTS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
const PARKED_SCAN_PAGE_SIZE = 500;
const MAX_PARKED_SCAN_PAGES = 20;
const MAX_OPEN_AMOUNT_PAGES = 4;
const SILENT_PERSONAL_REASONS = new Set(['no_match', 'parse_failed']);

function parseStoredCandidates(raw) {
  let list = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { return []; } }
  return Array.isArray(list) ? list.filter((e) => e && typeof e === 'object' && e.invoice_id) : [];
}
function toNoticeCents(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}
function parseEtCalendarDay(value) {
  if (!value) return null;
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim())) return value.trim();
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : etDateString(d);
}
function etCalendarDayDiff(dayA, dayB) {
  const parseUtc = (day) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || '')); return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN; };
  const a = parseUtc(dayA); const b = parseUtc(dayB);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round((a - b) / DAY_MS) : Infinity;
}
function shiftCalendarDay(day, deltaDays) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day || ''));
  return m ? etDateString(addETDays(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)), deltaDays)) : null;
}
function formatCustomerName(row) {
  return [row.customer_first_name, row.customer_last_name].filter(Boolean).join(' ') || 'Customer';
}

function buildLiveCandidate(cand, live, notice, dueCents, noticeCents) {
  const cust = { first_name: live.customer_first_name, last_name: live.customer_last_name };
  const hasLiveCustomer = live.customer_id != null || live.customer_first_name || live.customer_last_name;
  return {
    ...cand, invoice_id: live.id || cand.invoice_id, invoice_number: live.invoice_number || cand.invoice_number,
    status: live.status, service_date: live.service_date ?? cand.service_date ?? null,
    customer_id: live.customer_id ?? cand.customer_id,
    customer_name: hasLiveCustomer ? formatCustomerName(live) : (cand.customer_name || '—'),
    amount_due_cents: dueCents, exact_amount: noticeCents != null && dueCents === noticeCents,
    name_match: hasLiveCustomer ? payerNameCorroborates(notice.payer_name, cust) : Boolean(cand.name_match),
    last_name_match: hasLiveCustomer ? payerLastNameMatches(notice.payer_name, cust) : Boolean(cand.last_name_match),
  };
}

function filterNoticeCandidatesFromMap(notice, stored, liveById, toleranceCents) {
  const noticeCents = toNoticeCents(notice.amount_cents);
  const liveCandidates = [];
  for (const cand of stored) {
    const live = liveById.get(String(cand.invoice_id));
    if (!live) continue;
    const dueCents = Math.round(invoiceAmountDue(live) * 100);
    if (dueCents <= 0 || (noticeCents != null && Math.abs(dueCents - noticeCents) > toleranceCents)) continue;
    liveCandidates.push(buildLiveCandidate(cand, live, notice, dueCents, noticeCents));
  }
  return { ...notice, candidates: liveCandidates, stale_candidates_filtered: Math.max(0, stored.length - liveCandidates.length) };
}

async function loadExactOpenByAmountPaginated(cents, database) {
  const rows = [];
  let after = null;
  for (let page = 0; page < MAX_OPEN_AMOUNT_PAGES; page += 1) {
    const batch = await openSelfPayInvoicesByAmountDue(cents, { toleranceCents: 0, limit: MAX_AMOUNT_CANDIDATES, after, database });
    rows.push(...batch);
    if (batch.length < MAX_AMOUNT_CANDIDATES) return { rows, truncated: false };
    const last = batch[batch.length - 1];
    if (!last?.id || !(last.cursor_created_at || last.created_at)) return { rows, truncated: true };
    after = { created_at: last.cursor_created_at || last.created_at, id: last.id };
  }
  return { rows, truncated: true };
}

async function findLivePayerExactCandidates(notice, openByAmount, database, onOpenMatchTruncated) {
  const cents = toNoticeCents(notice.amount_cents);
  const payer = String(notice.payer_name || '').trim();
  if (!cents || !payer) return { matched: [], truncated: false };
  if (!openByAmount.has(cents)) openByAmount.set(cents, await loadExactOpenByAmountPaginated(cents, database));
  const { rows, truncated } = openByAmount.get(cents);
  if (truncated && typeof onOpenMatchTruncated === 'function') onOpenMatchTruncated(cents);
  const matched = [];
  for (const inv of rows) {
    const cust = { first_name: inv.customer_first_name, last_name: inv.customer_last_name };
    if (!payerNameCorroborates(payer, cust) && !payerLastNameMatches(payer, cust)) continue;
    if (!(await rowIsSelfPayDue(inv.customer_id, inv, { database, onResolveFailure: (err) => { throw err; } }))) continue;
    const dueCents = Math.round(invoiceAmountDue(inv) * 100);
    if (dueCents === cents) matched.push(buildLiveCandidate({}, inv, notice, dueCents, cents));
  }
  return { matched, truncated };
}

// Fail-closed: DB or payer-lookup errors propagate so GET never serves unverified candidates.
async function filterLiveNoticeCandidates(notices, { database = db, toleranceCents = NEAR_AMOUNT_TOLERANCE_CENTS, onOpenMatchTruncated = null } = {}) {
  const list = Array.isArray(notices) ? notices : [];
  const parsedByIndex = list.map((n) => parseStoredCandidates(n?.candidates));
  const parkedIds = [];
  list.forEach((n, idx) => { if (n?.status === 'parked') parsedByIndex[idx].forEach((c) => parkedIds.push(String(c.invoice_id))); });
  const liveRows = parkedIds.length ? await openSelfPayInvoicesByIds(parkedIds, { database }) : [];
  const liveById = new Map(liveRows.map((row) => [String(row.id), row]));
  const openByAmount = new Map();
  const out = [];
  for (let idx = 0; idx < list.length; idx += 1) {
    const notice = list[idx];
    if (notice?.status !== 'parked') { out.push({ ...notice, candidates: parsedByIndex[idx] }); continue; }
    const next = filterNoticeCandidatesFromMap(notice, parsedByIndex[idx], liveById, toleranceCents);
    if (next.park_reason === 'no_match' && !next.candidates.some((c) => c.exact_amount)) {
      const { matched, truncated } = await findLivePayerExactCandidates(next, openByAmount, database, onOpenMatchTruncated);
      const seen = new Set(next.candidates.map((c) => String(c.invoice_id)));
      next.candidates = [...next.candidates, ...matched.filter((c) => !seen.has(String(c.invoice_id)))];
      if (truncated) next.live_match_truncated = true;
    }
    out.push(next);
  }
  return out;
}

// Batched read of whole-Zelle paid invoices in [minEtDay, maxEtDay] unlinked to notices or partial/mixed payments.
async function loadUnlinkedPaidZelleInvoices(minEtDay, maxEtDay, { database = db } = {}) {
  const rows = await database('invoices as i')
    .join('customers as c', 'c.id', 'i.customer_id')
    .where('i.status', 'paid').whereRaw("LOWER(COALESCE(i.payment_method, '')) = 'zelle'")
    .whereNull('i.payer_id').whereNull('i.payer_statement_id')
    .whereRaw('COALESCE(i.payment_recorded_at, i.paid_at) IS NOT NULL')
    .whereRaw("(COALESCE(i.payment_recorded_at, i.paid_at) AT TIME ZONE 'America/New_York')::date BETWEEN ?::date AND ?::date", [minEtDay, maxEtDay])
    .whereNotExists(function noClaimedOrAppliedNoticeLink() {
      this.select(database.raw('1')).from('inbound_payment_notices as ipn')
        .whereRaw('ipn.matched_invoice_id = i.id').whereIn('ipn.status', ['applied', 'auto_applied', 'processing']);
    })
    .whereNotExists(function noMixedOrPartialPayment() {
      this.select(database.raw('1')).from('payments as p')
        .whereRaw("p.metadata::jsonb ->> 'invoice_id' = i.id::text").whereIn('p.status', ['paid', 'refunded', 'processing'])
        .whereRaw("(p.metadata::jsonb ->> 'partial_payment' = 'true' OR p.metadata::jsonb ->> 'completes_part_payments' = 'true' OR CASE WHEN p.metadata::jsonb ->> 'method' IS NOT NULL THEN LOWER(p.metadata::jsonb ->> 'method') <> 'zelle' ELSE (p.description IS NOT NULL AND LOWER(p.description) NOT LIKE '%zelle%') END)");
    })
    .orderBy([{ column: 'i.paid_at', order: 'desc' }, { column: 'i.id', order: 'asc' }])
    .select(
      'i.id', 'i.invoice_number', 'i.customer_id', 'i.total', 'i.credit_applied', 'i.amount_paid', 'i.paid_at', 'i.payment_recorded_at',
      database.raw("(COALESCE(i.payment_recorded_at, i.paid_at) AT TIME ZONE 'America/New_York')::date::text as paid_et_day"),
      'c.first_name as customer_first_name', 'c.last_name as customer_last_name',
    );
  return rows.map((row) => ({
    ...row, paid_cents: Math.round(invoiceAmountDue(row) * 100),
    paid_et_day: parseEtCalendarDay(row.paid_et_day || row.payment_recorded_at || row.paid_at),
  })).filter((row) => row.paid_cents > 0 && row.paid_et_day);
}

async function loadCompetingParkedWindow(minEtDay, maxEtDay, { database = db } = {}) {
  return database('inbound_payment_notices as cpn').where('cpn.status', 'parked')
    .whereNotNull('cpn.payer_name').whereNotNull('cpn.amount_cents').whereNotNull('cpn.received_at')
    .whereRaw("(cpn.received_at AT TIME ZONE 'America/New_York')::date BETWEEN ?::date AND ?::date", [minEtDay, maxEtDay])
    .select('cpn.id', 'cpn.status', 'cpn.payer_name', 'cpn.amount_cents', 'cpn.received_at');
}

function groupByCustomer(rows) {
  const map = new Map();
  for (const row of rows) {
    const cid = String(row.customer_id);
    if (!map.has(cid)) map.set(cid, { customerId: cid, customerName: formatCustomerName(row), invoices: [] });
    map.get(cid).invoices.push(row);
  }
  return map;
}
function matchRecentPaidCustomer(notice, paidRows, windowDays) {
  const payerName = String(notice?.payer_name || '').trim();
  const noticeCents = toNoticeCents(notice?.amount_cents);
  const noticeDay = parseEtCalendarDay(notice?.received_at);
  if (!payerName || !noticeCents || !noticeDay) return null;
  const inWindow = paidRows.filter((r) => Math.abs(etCalendarDayDiff(r.paid_et_day, noticeDay)) <= windowDays && r.paid_cents > 0 && r.paid_cents <= noticeCents);
  if (!inWindow.length) return null;
  const fullMatches = inWindow.filter((r) => payerNameCorroborates(payerName, { first_name: r.customer_first_name, last_name: r.customer_last_name }));
  const fullByCust = groupByCustomer(fullMatches);
  if (fullByCust.size === 1) return { matchKind: 'full_name', ambiguous: false, ...[...fullByCust.values()][0] };
  if (fullByCust.size > 1) return { matchKind: 'full_name', ambiguous: true, customerCount: fullByCust.size, invoices: fullMatches };
  const lastMatches = inWindow.filter((r) => payerLastNameMatches(payerName, { first_name: r.customer_first_name, last_name: r.customer_last_name }));
  const lastByCust = groupByCustomer(lastMatches);
  if (lastByCust.size === 1) return { matchKind: 'last_name', ambiguous: false, ...[...lastByCust.values()][0] };
  if (lastByCust.size > 1) return { matchKind: 'last_name', ambiguous: true, customerCount: lastByCust.size, invoices: lastMatches };
  return null;
}
async function fetchOpenBalanceSafe(customerId, database) {
  try {
    const summary = await openBalanceSummary(customerId, { database, displayLimit: 1 });
    if (!summary || summary.complete !== true) return { complete: false, totalCents: null, count: null };
    return { complete: true, totalCents: Math.round((Number(summary.total) || 0) * 100), count: Number(summary.count) || 0 };
  } catch (err) {
    logger.warn(`[zelle-parked-review] open-balance check failed for customer ${customerId}: ${err.message}`);
    return { complete: false, totalCents: null, count: null };
  }
}
function buildHintPayload(notice, matched, competingCount, openBalance) {
  if (!matched) return null;
  if (matched.ambiguous) {
    return { ambiguous: true, match_kind: matched.matchKind, customer_count: matched.customerCount, competing_parked_count: competingCount, multiple_parked_notices: competingCount > 1 };
  }
  const noticeCents = toNoticeCents(notice.amount_cents);
  const totalPaidCents = matched.invoices.reduce((sum, r) => sum + r.paid_cents, 0);
  const overageCents = matched.matchKind === 'full_name' && noticeCents != null && totalPaidCents <= noticeCents ? noticeCents - totalPaidCents : null;
  return {
    ambiguous: false, match_kind: matched.matchKind, customer_id: matched.customerId, customer_name: matched.customerName,
    invoice_count: matched.invoices.length,
    invoices: matched.invoices.map((r) => ({ invoice_id: r.id, invoice_number: r.invoice_number, paid_cents: r.paid_cents, paid_date: r.paid_et_day })),
    total_paid_cents: totalPaidCents, overage_cents: overageCents,
    competing_parked_count: competingCount, multiple_parked_notices: competingCount > 1,
    open_balance_cents: openBalance.complete ? openBalance.totalCents : null,
    open_invoice_count: openBalance.complete ? openBalance.count : null, open_balance_complete: openBalance.complete,
  };
}
function collectNoticeEtDays(list) {
  const days = [];
  for (const n of list) {
    if (n?.status !== 'parked' || !String(n.payer_name || '').trim() || !toNoticeCents(n.amount_cents)) continue;
    const day = parseEtCalendarDay(n.received_at);
    if (day) days.push(day);
  }
  return days.sort();
}
function buildCompetingByInvoice(pageNotices, pageMatches, extraParked, paidRows, windowDays) {
  const seenNotices = new Set();
  const noticesByInvoice = new Map();
  const record = (noticeId, m) => {
    const nid = noticeId != null ? String(noticeId) : null;
    if (nid && seenNotices.has(nid)) return;
    if (nid) seenNotices.add(nid);
    if (!m || !Array.isArray(m.invoices)) return;
    for (const inv of m.invoices) {
      const iid = String(inv.id);
      if (!noticesByInvoice.has(iid)) noticesByInvoice.set(iid, new Set());
      noticesByInvoice.get(iid).add(nid || `idx:${seenNotices.size}`);
    }
  };
  pageNotices.forEach((n, idx) => { if (n?.status === 'parked') record(n.id, pageMatches[idx]); });
  for (const extra of extraParked) {
    if (extra?.id != null && seenNotices.has(String(extra.id))) continue;
    record(extra.id, matchRecentPaidCustomer(extra, paidRows, windowDays));
  }
  return noticesByInvoice;
}
function competingCountForMatch(matched, noticesByInvoice) {
  if (!matched || !Array.isArray(matched.invoices)) return 1;
  const overlapping = new Set();
  for (const inv of matched.invoices) {
    const set = noticesByInvoice.get(String(inv.id));
    if (set) set.forEach((nid) => overlapping.add(nid));
  }
  return Math.max(1, overlapping.size);
}
async function attachRecentPaidZelleHints(notices, { database = db, windowDays = RECENT_PAID_ZELLE_WINDOW_DAYS, allParkedNotices = null } = {}) {
  const list = Array.isArray(notices) ? notices : [];
  const days = collectNoticeEtDays(list);
  if (!days.length) return list.map((n) => (n?.status === 'parked' ? { ...n, recent_paid_zelle: null } : n));
  const extraParked = Array.isArray(allParkedNotices)
    ? allParkedNotices
    : await loadCompetingParkedWindow(shiftCalendarDay(days[0], -2 * windowDays), shiftCalendarDay(days[days.length - 1], 2 * windowDays), { database });
  const allDays = [...days, ...collectNoticeEtDays(extraParked)].sort();
  const paidRows = await loadUnlinkedPaidZelleInvoices(shiftCalendarDay(allDays[0], -windowDays), shiftCalendarDay(allDays[allDays.length - 1], windowDays), { database });
  const matchedPerIndex = list.map((n) => (n?.status === 'parked' ? matchRecentPaidCustomer(n, paidRows, windowDays) : null));
  const noticesByInvoice = buildCompetingByInvoice(list, matchedPerIndex, extraParked, paidRows, windowDays);
  const openBalanceByCustomer = new Map();
  for (const m of matchedPerIndex) {
    if (m && !m.ambiguous && m.customerId && !openBalanceByCustomer.has(m.customerId)) {
      openBalanceByCustomer.set(m.customerId, await fetchOpenBalanceSafe(m.customerId, database));
    }
  }
  return list.map((notice, idx) => {
    if (notice?.status !== 'parked') return notice;
    const matched = matchedPerIndex[idx];
    if (!matched) return { ...notice, recent_paid_zelle: null };
    const competingCount = competingCountForMatch(matched, noticesByInvoice);
    const openBalance = matched.ambiguous ? { complete: false, totalCents: null, count: null } : openBalanceByCustomer.get(matched.customerId);
    return { ...notice, recent_paid_zelle: buildHintPayload(notice, matched, competingCount, openBalance) };
  });
}

// Entry point for GET /admin/invoices/payment-notices: candidate filtering is fail-closed;
// recent paid Zelle hints are advisory and degrade cleanly to null on lookup errors.
async function enrichParkedNotices(notices, { database = db, windowDays = RECENT_PAID_ZELLE_WINDOW_DAYS, allParkedNotices = null } = {}) {
  const filtered = await filterLiveNoticeCandidates(notices, { database });
  try {
    return await attachRecentPaidZelleHints(filtered, { database, windowDays, allParkedNotices });
  } catch (err) {
    logger.warn(`[zelle-parked-review] recent paid Zelle hint lookup failed — returning filtered notices without hints: ${err.message}`);
    return filtered.map((n) => (n?.status === 'parked' ? { ...n, recent_paid_zelle: null } : n));
  }
}

function isSilentPersonalParkedNotice(notice) {
  return notice?.source === 'plaid_zelle' && SILENT_PERSONAL_REASONS.has(notice?.park_reason)
    && (!Array.isArray(notice?.candidates) || notice.candidates.length === 0)
    && Number(notice?.stale_candidates_filtered || 0) === 0
    && !notice?.recent_paid_zelle;
}
function daysParkedSince(createdAt, nowMs) {
  const ts = createdAt ? new Date(createdAt).getTime() : NaN;
  return !Number.isFinite(ts) || ts >= nowMs ? 0 : Math.floor((nowMs - ts) / DAY_MS);
}
function formatActionableReviewRow(row, nowMs) {
  return {
    id: row.id, source: row.source, payerName: row.payer_name || null, amountCents: toNoticeCents(row.amount_cents),
    parkReason: row.park_reason || null, receivedAt: row.received_at || null, createdAt: row.created_at || null,
    daysParked: daysParkedSince(row.created_at, nowMs),
    openCandidateCount: Array.isArray(row.candidates) ? row.candidates.length : 0,
    staleCandidatesFiltered: Number(row.stale_candidates_filtered) || 0, recentPaidZelle: row.recent_paid_zelle || null,
  };
}

async function loadAllParkedNotices(database, { pageSize = PARKED_SCAN_PAGE_SIZE, maxPages = MAX_PARKED_SCAN_PAGES } = {}) {
  const all = [];
  let cursor = null;
  let truncated = false;
  for (let page = 0; page < maxPages; page += 1) {
    const query = database('inbound_payment_notices')
      .where({ status: 'parked' })
      .orderBy([{ column: 'created_at', order: 'asc' }, { column: 'id', order: 'asc' }])
      .limit(pageSize);
    if (cursor) query.whereRaw('(created_at, id) > (?::timestamptz, ?::uuid)', [cursor.createdAt, cursor.id]);
    const batch = await query.select('*', database.raw('created_at::text as cursor_created_at'));
    all.push(...batch);
    if (batch.length < pageSize) return { rows: all, truncated: false };
    const last = batch[batch.length - 1];
    cursor = { createdAt: last.cursor_created_at || last.created_at, id: last.id };
    if (page === maxPages - 1) truncated = true;
  }
  return { rows: all, truncated };
}

// Canonical fail-closed summary for the 5:30 AM Morning Ops & Money Audit email.
async function listParkedZelleReviewSummary({ now = Date.now(), database = db, limit = 100, pageSize = PARKED_SCAN_PAGE_SIZE, maxPages = MAX_PARKED_SCAN_PAGES } = {}) {
  const safeLimit = Math.min(Math.max(1, Number(limit) || 100), 250);
  const { rows: allParked, truncated: parkedTruncated } = await loadAllParkedNotices(database, { pageSize, maxPages });
  let openMatchTruncated = false;
  const filtered = await filterLiveNoticeCandidates(allParked, { database, onOpenMatchTruncated: () => { openMatchTruncated = true; } });
  const enriched = await attachRecentPaidZelleHints(filtered, { database, allParkedNotices: filtered });
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const actionable = [];
  let silentUnlinkedCount = 0;
  for (const row of enriched) {
    if (isSilentPersonalParkedNotice(row)) silentUnlinkedCount += 1;
    else actionable.push(formatActionableReviewRow(row, nowMs));
  }
  const scanTruncated = parkedTruncated || openMatchTruncated;
  return {
    totalParked: enriched.length, actionableTotal: actionable.length, actionableTruncated: actionable.length > safeLimit,
    actionable: actionable.slice(0, safeLimit), silentUnlinkedCount, scanTruncated, complete: !scanTruncated,
  };
}

module.exports = {
  RECENT_PAID_ZELLE_WINDOW_DAYS, NEAR_AMOUNT_TOLERANCE_CENTS, parseStoredCandidates,
  filterLiveNoticeCandidates, attachRecentPaidZelleHints, enrichParkedNotices, listParkedZelleReviewSummary,
  _private: { etCalendarDayDiff, parseEtCalendarDay, shiftCalendarDay, matchRecentPaidCustomer, loadUnlinkedPaidZelleInvoices, isSilentPersonalParkedNotice, daysParkedSince },
};
