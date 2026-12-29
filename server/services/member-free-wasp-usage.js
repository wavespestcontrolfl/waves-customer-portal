'use strict';

/**
 * Existing recurring pest member free Tier-1 Paper Wasp / Mud Dauber yearly usage tracker
 * (owner 2026-12-02 `all rec`, dark behind GATE_MEMBER_FREE_TIER1_WASP, 2/yr ET cap).
 * Fail-closed: returns { available: false, remaining: 0 } when DB/customerId is missing or query fails.
 */

const { etDateString, parseETDateTime } = require('../utils/datetime-et');
const { savepointScope } = require('../utils/savepoint-read');
const { memberFreeTier1WaspLive } = require('../config/feature-gates');
const { storedEstimateContainer } = require('./estimate-result-container');
const logger = require('./logger');

const MEMBER_FREE_TIER1_WASP_YEARLY_CAP = 2;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INACTIVE_VISIT_STATUSES = Object.freeze(['cancelled', 'skipped', 'no_show', 'rescheduled', 'incomplete']);
const EDITABLE_OPEN_ESTIMATE_STATUSES = Object.freeze(['draft', 'sent', 'viewed']);
const OPEN_HOLD_ESTIMATE_STATUSES = Object.freeze(['draft', 'sending', 'sent', 'viewed', 'send_failed']);
const REVIVABLE_EXTENSION_STATUSES = Object.freeze(['sent', 'viewed', 'expired', 'send_failed', 'sending']);

const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v.trim());
const unavailableUsage = (year) => ({ available: false, year, cap: MEMBER_FREE_TIER1_WASP_YEARLY_CAP, usedCount: null, remaining: 0, reason: 'usage_unavailable' });
const etYearBounds = (now = new Date()) => {
  const year = Number(etDateString(now).slice(0, 4));
  return { year, startAt: parseETDateTime(`${year}-01-01T00:00:00`), nextYearStartAt: parseETDateTime(`${year + 1}-01-01T00:00:00`) };
};
const parseJsonObject = (raw) => {
  if (raw && typeof raw === 'object') return raw;
  try { const p = typeof raw === 'string' ? JSON.parse(raw) : null; return p && typeof p === 'object' ? p : null; } catch { return null; }
};

function stingingRowsFromContainer(c) {
  const n = c.results?.oneTime;
  return [].concat(c.lineItems || [], c.specItems || [], c.oneTime?.items || [], c.oneTime?.specItems || [],
    Array.isArray(n) ? n : [].concat(n?.items || [], n?.specItems || [])).filter((r) => r && typeof r === 'object' && r.service === 'stinging_insect');
}
function estimateHasMemberFreeWaspLine(rawEstimateData) {
  const data = parseJsonObject(rawEstimateData);
  if (!data) return false;
  const container = storedEstimateContainer(data) || data;
  const rows = stingingRowsFromContainer(container);
  if (rows.some((r) => r.memberFreeTier1WaspApplied === true)) return true;
  if (!rows.length && data.sendSnapshot?.memberFreeTier1Wasp === true) return true;
  const metaOn = container.pricingMetadata?.memberFreeTier1Wasp === true || container.routingMetadata?.memberFreeTier1Wasp === true;
  return metaOn && rows.some((r) => Number(r.price ?? r.amount ?? 0) === 0 && r.freeWithRecurringPestApplied === true && r.includedOnProgram !== true && r.onProg !== true);
}

function estimateDataRequestsStinging(estimateData) {
  const data = parseJsonObject(estimateData);
  if (!data) return false;
  const sel = data.engineRequest?.selectedServices;
  if (Array.isArray(sel) && sel.some((k) => ['STING', 'STINGING', 'WASP'].includes(String(k || '').toUpperCase()))) return true;
  return [data.engineInputs, data.inputs, data.engineInput, data.engineRequest?.inputs]
    .some((c) => c && typeof c === 'object' && (c.svcSting === true || c.svcWasp === true || !!c.services?.stinging));
}

// A free visit counts in the year it was accepted, wherever its visit lands (owner 2026-12-29): the same date the accepted
// estimate counts by, so a December yes with a January visit takes one slot in one year. No acceptance = the visit's own day.
const VISIT_YEAR_AT = `COALESCE(se.accepted_at, CASE WHEN se.status = 'accepted' THEN se.created_at END, ss.scheduled_date::timestamp AT TIME ZONE 'America/New_York')`;

async function queryYearFreeWaspRows(conn, { customerId, bounds, excludeVisitId, excludeIds, now }) {
  // Count only visits backed by a standalone member free-wasp estimate (bundled recurring-pest visits and manual $0 comps stay excluded).
  let visitQuery = conn('scheduled_services as ss').leftJoin('estimates as se', 'ss.source_estimate_id', 'se.id')
    .where('ss.customer_id', customerId)
    .whereRaw(`${VISIT_YEAR_AT} >= ? AND ${VISIT_YEAR_AT} < ?`, [bounds.startAt, bounds.nextYearStartAt])
    .whereNotIn('ss.status', INACTIVE_VISIT_STATUSES).where('ss.estimated_price', 0).whereNotNull('ss.source_estimate_id')
    .where(function freeWaspVisit() {
      this.where('ss.service_key_snapshot', 'bee_wasp_removal').orWhere(function legacyServiceType() {
        this.whereNull('ss.service_key_snapshot').whereRaw("LOWER(COALESCE(ss.service_type, '')) ~ '(bee\\s*/\\s*wasp|wasp|stinging)'");
      });
    });
  if (isUuid(excludeVisitId)) visitQuery = visitQuery.whereNot('ss.id', excludeVisitId.trim());
  // Accepted redemptions scope to target ET year; pending delivery ('sending', unaccepted 'scheduled') and open offers stay reserved across New Year until accepted/expired/archived.
  let estQuery = conn('estimates').where({ customer_id: customerId }).whereNull('archived_at').where(function activeOrOpenOffer() {
    this.where(function committedInYear() {
      this.where(function committedStatus() {
        this.where('status', 'accepted').orWhere(function acceptedScheduled() { this.where('status', 'scheduled').whereNotNull('accepted_at'); });
      }).whereRaw('COALESCE(accepted_at, created_at) >= ? AND COALESCE(accepted_at, created_at) < ?', [bounds.startAt, bounds.nextYearStartAt]);
    }).orWhere(function openOffer() {
      this.where(function openOrPendingDelivery() {
        this.whereIn('status', OPEN_HOLD_ESTIMATE_STATUSES).orWhere(function scheduledDelivery() { this.where('status', 'scheduled').whereNull('accepted_at'); });
      }).where(function notExpiredOrSending() {
        this.whereNull('expires_at').orWhere('expires_at', '>', now).orWhere(function inFlightSend() {
          this.where('status', 'sending').where('updated_at', '>', new Date(now.getTime() - 30 * 60 * 1000));
        });
      });
    });
  });
  if (excludeIds.length === 1) estQuery = estQuery.whereNot('id', excludeIds[0]);
  else if (excludeIds.length > 1) estQuery = estQuery.whereNotIn('id', excludeIds);
  const [visitRows, estRows] = await Promise.all([visitQuery.select('ss.id', 'ss.source_estimate_id', 'se.estimate_data as source_estimate_data'), estQuery.select('id', 'estimate_data')]);
  return { visitRows: visitRows || [], estRows: estRows || [] };
}

async function loadMemberFreeTier1WaspUsage(database, { customerId = null, excludeEstimateId = null, excludeEstimateIds = null, excludeVisitId = null, now = new Date() } = {}) {
  const bounds = etYearBounds(now);
  if (!isUuid(customerId) || !database) return unavailableUsage(bounds.year);
  const excludeIds = [...new Set([excludeEstimateId, ...(Array.isArray(excludeEstimateIds) ? excludeEstimateIds : [])].filter(isUuid).map((id) => id.trim()))];
  try {
    const { visitRows, estRows } = await savepointScope(database, (conn) => queryYearFreeWaspRows(conn, { customerId: customerId.trim(), bounds, excludeVisitId, excludeIds, now }));
    const perkVisits = visitRows.filter((r) => r && estimateHasMemberFreeWaspLine(r.source_estimate_data));
    const countedEstIds = new Set(perkVisits.map((r) => (r.source_estimate_id ? String(r.source_estimate_id) : null)).filter(Boolean));
    const usedCount = perkVisits.length + estRows.filter((r) => r && !countedEstIds.has(String(r.id)) && estimateHasMemberFreeWaspLine(r.estimate_data)).length;
    return { available: true, year: bounds.year, cap: MEMBER_FREE_TIER1_WASP_YEARLY_CAP, usedCount, remaining: Math.max(0, MEMBER_FREE_TIER1_WASP_YEARLY_CAP - usedCount) };
  } catch (err) {
    logger.warn(`[member-free-wasp-usage] usage lookup failed for ${customerId}: ${err.message}`);
    return unavailableUsage(bounds.year);
  }
}

async function lockAndAssertSlotsInTrx(trx, { customerId, needed = 1, excludeEstimateIds = [], now = new Date() }) {
  const bounds = etYearBounds(now);
  if (typeof trx?.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['member-free-wasp', `${customerId.trim()}:${bounds.year}`]);
  const usage = await loadMemberFreeTier1WaspUsage(trx, { customerId, excludeEstimateIds, now });
  if (!usage.available || usage.remaining < needed) {
    const err = new Error('This customer has already used or reserved both free Tier-1 wasp visits for the year. Reload and reprice.');
    err.statusCode = 409; err.code = 'MEMBER_FREE_WASP_YEARLY_CAP_REACHED'; throw err;
  }
}
async function assertMemberFreeWaspAllowanceInTrx(trx, opts = {}) {
  const customerId = opts.customerId ?? opts.writeFields?.customer_id ?? opts.lockedPrior?.customer_id ?? null;
  const estimateData = opts.estimateData ?? opts.writeFields?.estimate_data ?? null;
  const excludeId = opts.excludeEstimateId ?? opts.lockedPrior?.id ?? null;
  if (!isUuid(customerId) || !estimateHasMemberFreeWaspLine(estimateData)) return;
  await lockAndAssertSlotsInTrx(trx, { customerId, needed: 1, excludeEstimateIds: excludeId ? [excludeId] : [], now: opts.now || new Date() });
}
function extensionCandidates(estimate, anchor, lockedGroup, updates) {
  const anchorRow = { id: anchor?.id ?? estimate?.id, customer_id: anchor?.customer_id ?? estimate?.customer_id, estimate_data: updates?.estimate_data ?? anchor?.estimate_data ?? estimate?.estimate_data };
  if (!Array.isArray(lockedGroup) || !lockedGroup.length) return [anchorRow];
  return lockedGroup.filter((r) => r && !r.archived_at && !r.price_locked_at && REVIVABLE_EXTENSION_STATUSES.includes(r.status)).map((r) => (r.id === anchorRow.id ? { ...r, ...anchorRow } : r));
}
async function assertMemberFreeWaspRowsInTrx(trx, rows = [], now = new Date()) {
  const byCustomer = new Map();
  for (const row of rows || []) {
    if (!row || !isUuid(row.customer_id) || !estimateHasMemberFreeWaspLine(row.estimate_data)) continue;
    const cid = row.customer_id.trim();
    byCustomer.set(cid, [...(byCustomer.get(cid) || []), row.id]);
  }
  for (const [customerId, ids] of [...byCustomer.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    await lockAndAssertSlotsInTrx(trx, { customerId, needed: ids.length, excludeEstimateIds: ids, now });
  }
}
async function assertMemberFreeWaspAllowanceForExtensionInTrx(trx, { estimate, anchor, lockedGroup, updates, now = new Date() } = {}) {
  await assertMemberFreeWaspRowsInTrx(trx, extensionCandidates(estimate, anchor, lockedGroup, updates), now);
}
function unarchiveRestoresActiveOffer(estimate, now = new Date()) {
  if (!estimate || !estimateHasMemberFreeWaspLine(estimate.estimate_data)) return false;
  const st = String(estimate.status || '').toLowerCase();
  const isOpen = OPEN_HOLD_ESTIMATE_STATUSES.includes(st) || (st === 'scheduled' && !estimate.accepted_at);
  return isOpen && (!estimate.expires_at || new Date(estimate.expires_at) > now);
}
async function runUnarchiveWithMemberWaspGuard(database, estimate, writeUnarchive, now = new Date()) {
  if (!unarchiveRestoresActiveOffer(estimate, now)) return writeUnarchive(database);
  return database.transaction(async (trx) => {
    await assertMemberFreeWaspRowsInTrx(trx, [estimate], now);
    return writeUnarchive(trx, { customer_id: estimate.customer_id });
  });
}
const shouldLookupMemberFreeWasp = ({ priorQualifyingServices, requestsStinging, customerId }) => (
  memberFreeTier1WaspLive() === true && requestsStinging === true && isUuid(customerId)
  && Array.isArray(priorQualifyingServices) && priorQualifyingServices.includes('pest_control')
);
async function verifyOpenReviseEstimateId(database, customerId, candidateId) {
  if (!isUuid(candidateId) || !database) return null;
  const row = await savepointScope(database, (conn) => conn('estimates').where({ id: candidateId.trim(), customer_id: customerId.trim() }).whereIn('status', EDITABLE_OPEN_ESTIMATE_STATUSES).first('id')).catch(() => null);
  return row?.id ? String(row.id) : null;
}
async function attachMemberFreeWaspUsageForQuote(database, v1Input, opts = {}, requesterRole = null, now = new Date()) {
  if (!v1Input || typeof v1Input !== 'object') return v1Input;
  const customerId = opts?.customerId ?? opts?.existingCustomerId ?? null;
  const { memberFreeTier1WaspUsage: _dropped, ...clean } = v1Input;
  if (!shouldLookupMemberFreeWasp({ priorQualifyingServices: clean.priorQualifyingServices, requestsStinging: !!clean.services?.stinging, customerId })) return clean;
  const excludeEstimateId = await verifyOpenReviseEstimateId(database, customerId, opts?.verifiedReviseEstimateId ?? (requesterRole === 'admin' ? opts?.reviseEstimateId : null));
  return { ...clean, memberFreeTier1WaspUsage: await loadMemberFreeTier1WaspUsage(database, { customerId, excludeEstimateId, now }) };
}
async function resolveMemberFreeWaspUsageForSave(database, estimateData, body = {}, { priorQualifyingServices = [], storedEstimateRow = null, now = new Date() } = {}) {
  const customerId = body?.customerId || body?.customer_id || null;
  if (!shouldLookupMemberFreeWasp({ priorQualifyingServices, requestsStinging: estimateDataRequestsStinging(estimateData), customerId })) return undefined;
  return loadMemberFreeTier1WaspUsage(database, { customerId, excludeEstimateId: storedEstimateRow?.id || null, now });
}
function applyMemberFreeWaspUsage(v1Input, usage) {
  if (!v1Input || typeof v1Input !== 'object') return;
  delete v1Input.memberFreeTier1WaspUsage;
  if (usage && typeof usage === 'object') v1Input.memberFreeTier1WaspUsage = usage;
}

function memberFreeWaspGrossPrice(rawEstimateData) {
  const data = parseJsonObject(rawEstimateData);
  if (!data) return null;
  const rows = stingingRowsFromContainer(storedEstimateContainer(data) || data);
  const freeRow = rows.find((r) => r.memberFreeTier1WaspApplied === true);
  if (!freeRow) return null;
  const gross = Number(freeRow.priceBeforeDiscount ?? freeRow.subtotalBeforeRecurringCustomerDiscount ?? 150);
  return Number.isFinite(gross) && gross > 0 ? Math.round(gross * 100) / 100 : 150;
}
function stampCommittedVisitPrice(updates, estimatedPrice, estimate) {
  if (estimatedPrice === null || estimatedPrice === undefined || estimatedPrice === '') return;
  const price = Number(estimatedPrice);
  if (!Number.isFinite(price)) return;
  if (price > 0) { updates.estimated_price = Math.round(price * 100) / 100; return; }
  if (price === 0 && estimate) {
    const gross = memberFreeWaspGrossPrice(estimate.estimate_data);
    if (gross != null) {
      Object.assign(updates, {
        estimated_price: 0, primary_line_price: gross, line_discount_id: null,
        line_discount_name: 'Recurring Pest Member — Free Tier-1 Wasp (2/yr)',
        line_discount_type: 'fixed_amount', line_discount_amount: gross, line_discount_dollars: gross,
      });
    }
  }
}
module.exports = {
  MEMBER_FREE_TIER1_WASP_YEARLY_CAP, etYearBounds, estimateHasMemberFreeWaspLine, memberFreeWaspGrossPrice, stampCommittedVisitPrice,
  loadMemberFreeTier1WaspUsage, assertMemberFreeWaspAllowanceInTrx, assertMemberFreeWaspRowsInTrx,
  assertMemberFreeWaspAllowanceForExtensionInTrx, runUnarchiveWithMemberWaspGuard,
  attachMemberFreeWaspUsageForQuote, resolveMemberFreeWaspUsageForSave, applyMemberFreeWaspUsage,
};
