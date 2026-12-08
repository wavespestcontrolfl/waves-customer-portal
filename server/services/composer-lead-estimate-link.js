'use strict';

// Explicit-ownership estimate lookup for unconverted leads (customer_id IS NULL).
// Separated from composer-customer-links.js to keep that file lean and isolate
// shared-phone conflict rules in one small module.

const db = require('../models/db');
const { phoneIdentityKey } = require('../utils/phone');

const OPEN_ESTIMATE_STATUSES = ['sending', 'sent', 'viewed'];
const ESTIMATE_PATH_RE = /^\/estimate\/([A-Za-z0-9_-]{8,128})\/?$/;

function parseEstimateJsonObject(raw) {
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return null; }
  }
  return raw && typeof raw === 'object' ? raw : null;
}

// Reads every lead identifier shape recorded on estimates.estimate_data
// (lead_id, leadId, and estimatorEngine.leadId) so conflicting IDs fail closed.
function extractEstimateLeadIds(row) {
  const data = parseEstimateJsonObject(row && row.estimate_data);
  if (!data) return [];
  const raw = [data.lead_id, data.leadId, data.estimatorEngine && data.estimatorEngine.leadId];
  return [...new Set(raw.map((v) => String(v || '').trim()).filter(Boolean))];
}

function verifiedLeadPhoneKey(lead, last10, rawPhone) {
  const expectedKey = phoneIdentityKey(String(rawPhone || last10 || ''));
  const leadKey = phoneIdentityKey(String((lead && lead.phone) || ''));
  return expectedKey && leadKey === expectedKey ? expectedKey : null;
}

function isExplicitLeadEstimateOwner(row, lead, expectedPhoneKey) {
  if (!row || !lead?.id || !expectedPhoneKey || row.customer_id != null) return false;
  if (phoneIdentityKey(String(lead.phone || '')) !== expectedPhoneKey) return false;
  const leadIdStr = String(lead.id);
  const recordedIds = extractEstimateLeadIds(row);
  if (recordedIds.some((id) => id !== leadIdStr)) return false;
  const matchesDirect = Boolean(lead.estimate_id && String(row.id) === String(lead.estimate_id));
  if (!matchesDirect && !recordedIds.includes(leadIdStr)) return false;
  return !row.customer_phone || phoneIdentityKey(String(row.customer_phone)) === expectedPhoneKey;
}

async function verifyEstimateDeliverable(estimate, unverifiedReason) {
  const { estimateDeliverableUnderGate } = require('./pricing-authority-gate');
  if (!(await estimateDeliverableUnderGate(db, estimate))) {
    return { estimate: null, reason: unverifiedReason };
  }
  return { estimate };
}

function buildLeadOwnedEstimateQuery(lead, estimateId = null) {
  const leadIdStr = String(lead.id);
  const q = db('estimates')
    .whereNull('customer_id')
    .whereIn('status', OPEN_ESTIMATE_STATUSES)
    .whereNull('archived_at')
    .where(function byExplicitLeadOwner() {
      if (lead.estimate_id) this.orWhere('id', lead.estimate_id);
      this.orWhereRaw("estimate_data ->> 'lead_id' = ?", [leadIdStr])
        .orWhereRaw("estimate_data ->> 'leadId' = ?", [leadIdStr])
        .orWhereRaw("estimate_data -> 'estimatorEngine' ->> 'leadId' = ?", [leadIdStr]);
    })
    .whereRaw("(NULLIF(estimate_data ->> 'lead_id', '') IS NULL OR estimate_data ->> 'lead_id' = ?)", [leadIdStr])
    .whereRaw("(NULLIF(estimate_data ->> 'leadId', '') IS NULL OR estimate_data ->> 'leadId' = ?)", [leadIdStr])
    .whereRaw("(NULLIF(estimate_data -> 'estimatorEngine' ->> 'leadId', '') IS NULL OR estimate_data -> 'estimatorEngine' ->> 'leadId' = ?)", [leadIdStr])
    .whereRaw(
      'NOT EXISTS (SELECT 1 FROM leads other_lead WHERE other_lead.deleted_at IS NULL AND other_lead.estimate_id = estimates.id AND other_lead.id <> ?)',
      [lead.id],
    );
  if (estimateId) q.where('id', estimateId);
  return q;
}

async function findPinnedLeadEstimate(lead, expectedPhoneKey, estimateId, isViewable) {
  const row = await buildLeadOwnedEstimateQuery(lead, estimateId).first();
  if (!row || !row.token || !isExplicitLeadEstimateOwner(row, lead, expectedPhoneKey) || !isViewable(row)) {
    return { estimate: null, reason: 'That estimate is no longer open or owned by this lead' };
  }
  return verifyEstimateDeliverable(row, 'That estimate has no engine-verified price — re-save it from the estimate tool before linking it');
}

async function scanNewestLeadEstimate(lead, expectedPhoneKey, isViewable) {
  const PAGE = 15;
  for (let offset = 0; ; offset += PAGE) {
    const rows = await buildLeadOwnedEstimateQuery(lead).orderBy('created_at', 'desc').offset(offset).limit(PAGE);
    const match = rows.find((row) => isExplicitLeadEstimateOwner(row, lead, expectedPhoneKey) && isViewable(row));
    if (match) return match;
    if (rows.length < PAGE) return null;
  }
}

async function findLatestOpenEstimateForLead(lead, last10, { estimateId = null, rawPhone = null } = {}) {
  if (!lead || !lead.id) return { estimate: null, reason: 'No open estimate for this lead' };
  const expectedPhoneKey = verifiedLeadPhoneKey(lead, last10, rawPhone);
  if (!expectedPhoneKey) {
    return { estimate: null, reason: 'That lead does not match the destination phone number' };
  }
  const { isEstimateCustomerViewable } = require('../routes/estimate-public');
  if (estimateId) return findPinnedLeadEstimate(lead, expectedPhoneKey, estimateId, isEstimateCustomerViewable);
  const estimate = await scanNewestLeadEstimate(lead, expectedPhoneKey, isEstimateCustomerViewable);
  if (!estimate || !estimate.token) return { estimate: null, reason: 'No open estimate for this lead' };
  return verifyEstimateDeliverable(estimate, 'The latest open estimate has no engine-verified price — re-save it from the estimate tool before linking it');
}

async function resolveSingleOwningLeadForEstimate(est) {
  const recordedIds = extractEstimateLeadIds(est);
  if (recordedIds.length > 1) return { conflict: true };
  const rows = await db('leads')
    .whereNull('deleted_at')
    .where(function matchOwner() {
      this.where('estimate_id', est.id);
      if (recordedIds.length) this.orWhereIn('id', recordedIds);
    })
    .select('id', 'phone', 'status', 'converted_at', 'estimate_id');
  if (rows.length !== 1) return { conflict: true };
  const lead = rows[0];
  if (recordedIds.length === 1 && String(lead.id) !== recordedIds[0]) return { conflict: true };
  return { lead };
}

async function verifySingleLeadEstimateAtSend(est, ctx, refuseSend) {
  const { isEstimateCustomerViewable } = require('../routes/estimate-public');
  const { isOpenLeadRow } = require('./lead-statuses');
  if (!OPEN_ESTIMATE_STATUSES.includes(est.status) || est.archived_at || !isEstimateCustomerViewable(est)) {
    return refuseSend('This estimate link is no longer open — remove it before sending.');
  }
  const { estimateDeliverableUnderGate } = require('./pricing-authority-gate');
  if (!(await estimateDeliverableUnderGate(db, est))) {
    return refuseSend('This estimate has no engine-verified price — remove the link before sending.');
  }
  const resolved = await resolveSingleOwningLeadForEstimate(est);
  if (resolved.conflict || !resolved.lead) {
    return refuseSend('This estimate link could not be verified for a single lead — remove it before sending.');
  }
  const { lead } = resolved;
  if (!isOpenLeadRow(lead)) {
    return refuseSend('This lead has already converted or closed — remove the estimate link before sending.');
  }
  if (!isExplicitLeadEstimateOwner(est, lead, ctx.toLast10)) {
    return refuseSend('This estimate link belongs to a different recipient — remove it before sending.');
  }
  if (ctx.expectedLeadId && String(lead.id) !== String(ctx.expectedLeadId)) {
    return refuseSend('This estimate link was made for a different lead — remove it and insert a fresh one.');
  }
  ctx.leadEstimateLeadIds = [...new Set([...(ctx.leadEstimateLeadIds || []), String(lead.id)])];
  ctx.bearers += 1;
  return null;
}

async function checkLeadEstimateLinks(ctx, { canonicalPortalToken, linkRuns, refuseSend }) {
  const seen = new Set();
  for (const run of linkRuns(ctx.runs, /\/estimate\//i)) {
    const token = canonicalPortalToken(run, ctx.hosts, ESTIMATE_PATH_RE, { anyScheme: true });
    if (!token || seen.has(token)) continue;
    seen.add(token);
    // Load the full estimate row so estimateDeliverableUnderGate receives
    // pricing_authority, price_locked_at, estimate_group_id, and estimate_data.
    const est = await db('estimates').where({ token }).first('*');
    if (!est || est.customer_id != null) continue;
    const refusal = await verifySingleLeadEstimateAtSend(est, ctx, refuseSend);
    if (refusal) return refusal;
  }
  return null;
}

module.exports = {
  extractEstimateLeadIds,
  findLatestOpenEstimateForLead,
  isExplicitLeadEstimateOwner,
  verifyEstimateDeliverable,
  checkLeadEstimateLinks,
};
