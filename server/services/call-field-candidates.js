const db = require('../models/db');
const logger = require('./logger');
const { flatView, isV2Extraction } = require('../utils/extraction-compat');

const FIELD_PATHS = {
  first_name: ['/caller/first_name', '/caller/name_full'],
  last_name: ['/caller/last_name', '/caller/name_full'],
  email: ['/caller/email'],
  phone: ['/caller/phone_e164', '/caller/phone_raw_spoken'],
  address_line1: ['/property/service_address', '/property/service_address/street_line_1'],
  // Unit/suite corrections ("it's unit 4B, not 4") surface via flatView as
  // address_line2 — staged so the contact-correction proposal lane can see
  // them (codex #3413 r4).
  address_line2: ['/property/service_address', '/property/service_address/street_line_2', '/property/service_address/unit'],
  city: ['/property/service_address', '/property/service_address/city'],
  state: ['/property/service_address', '/property/service_address/state'],
  zip: ['/property/service_address', '/property/service_address/postal_code'],
  requested_service: ['/service_request/primary_service_category'],
  matched_service: ['/service_request/primary_service_category'],
};

const CANDIDATE_FIELDS = Object.keys(FIELD_PATHS);

let tableCache = new Map();

async function tableExists(name, conn = db) {
  if (conn === db && tableCache.has(name)) return tableCache.get(name);
  try {
    const exists = await conn.schema.hasTable(name);
    if (conn === db && exists) tableCache.set(name, true);
    return Boolean(exists);
  } catch {
    return false;
  }
}

function findEvidence(v2Extraction, field) {
  const paths = FIELD_PATHS[field] || [];
  const evidence = Array.isArray(v2Extraction?.evidence) ? v2Extraction.evidence : [];
  // Most-specific path wins, not evidence order (codex #3413 r18): a
  // generic /property/service_address item listed before a unit-specific
  // one would otherwise pin the street quote to address_line2, and the
  // correction lane then discards a genuine unit correction for lacking
  // intent in its quote (or bells the wrong evidence). Ties keep the
  // first evidence item, preserving the old behavior within a
  // specificity level.
  let best = null;
  let bestLen = -1;
  for (const item of evidence) {
    if (!item?.quote) continue;
    const fieldPath = String(item.field_path || '');
    for (const path of paths) {
      if (fieldPath.startsWith(path) && path.length > bestLen) {
        best = item;
        bestLen = path.length;
      }
    }
  }
  return best;
}

function confidence(v2Extraction, key, fallback = null) {
  const value = v2Extraction?.confidence?.[key];
  return typeof value === 'number' ? value : fallback;
}

function confidenceForField(v2Extraction, field) {
  if (!isV2Extraction(v2Extraction)) return null;
  if (field === 'address_line1' || field === 'address_line2' || field === 'city' || field === 'state' || field === 'zip') {
    return confidence(v2Extraction, 'service_address');
  }
  if (field === 'matched_service' || field === 'requested_service') {
    return confidence(v2Extraction, 'primary_service_category');
  }
  if (field === 'first_name' || field === 'last_name') {
    return confidence(v2Extraction, 'caller_identity');
  }
  return null;
}

function buildCustomerFieldCandidates({ callId, customerId = null, extraction, v2Extraction = null }) {
  if (!callId || !extraction) return [];
  const hasV2 = isV2Extraction(v2Extraction);
  const flat = flatView(hasV2 ? v2Extraction : extraction);
  const source = hasV2 ? 'gemini_v2' : 'legacy_gemini';

  return CANDIDATE_FIELDS
    .map((field) => {
      const value = flat[field];
      if (value === null || value === undefined || value === '') return null;
      const evidence = hasV2 ? findEvidence(v2Extraction, field) : null;

      return {
        call_log_id: callId,
        customer_id: customerId,
        field_name: field,
        extracted_value: String(value),
        enriched_value: String(value),
        final_recommended_value: String(value),
        evidence_quote: evidence?.quote || null,
        source,
        confidence: confidenceForField(v2Extraction, field),
        reason_code: evidence ? 'evidence_pinned' : 'observed_only',
        status: 'pending',
      };
    })
    .filter(Boolean);
}

function sameCandidateEvidence(existing, row) {
  return String(existing.evidence_quote || '') === String(row.evidence_quote || '')
    && String(existing.confidence ?? '') === String(row.confidence ?? '');
}

async function refreshPendingCandidateUnderFence(existing, row, procToken) {
  return db.transaction(async (trx) => {
    if (procToken) {
      const held = await trx('call_log')
        .where({ id: row.call_log_id })
        .where('processing_token', procToken)
        .forUpdate()
        .first('id');
      if (!held) return { outcome: 'fenced' };
    }
    const updated = await trx('customer_field_candidates')
      .where({ id: existing.id, status: 'pending' })
      .update({
        customer_id: row.customer_id || null,
        evidence_quote: row.evidence_quote,
        confidence: row.confidence,
        reason_code: row.reason_code,
        updated_at: trx.fn.now(),
      });
    if (updated > 0) return { outcome: 'refreshed', id: existing.id };
    const current = await trx('customer_field_candidates')
      .where({ id: existing.id })
      .first('status');
    if (current?.status === 'expired') {
      const inserted = await trx('customer_field_candidates').insert(row).returning('id');
      return { outcome: 'inserted', id: inserted?.[0]?.id ?? inserted?.[0] };
    }
    return { outcome: 'skipped' };
  });
}

async function stageSingleCandidateRow(row, procToken) {
  const existing = await db('customer_field_candidates')
    .where({
      call_log_id: row.call_log_id,
      field_name: row.field_name,
      source: row.source,
    })
    .where('final_recommended_value', row.final_recommended_value)
    .whereNot('status', 'expired')
    .first('id', 'customer_id', 'status', 'evidence_quote', 'confidence');

  if (existing) {
    // Linkage can change between passes (an unlinked call later linked
    // and force-reprocessed): a same-value row carrying the old/null
    // customer_id would be returned as this pass's provenance and then
    // filtered out by the runner's customer scope, silently dropping
    // the correction (codex #3413 r17). Evidence must be THIS pass's
    // too (r21): a still-pending row is relinked AND refreshed under the
    // fence; a row already resolved under the OLD linkage is history —
    // stage a fresh row instead.
    const sameLinkage = (existing.customer_id || null) === (row.customer_id || null);
    if (sameLinkage && sameCandidateEvidence(existing, row)) {
      return { id: existing.id, inserted: false };
    }
    if (existing.status === 'pending') {
      // Fenced to the pass that owns the call's processing token (codex
      // #3413 r18). If concurrent expiry won between lookup and update,
      // stage a fresh pending row inside the same token-fenced transaction.
      const refresh = await refreshPendingCandidateUnderFence(existing, row, procToken);
      if (refresh.outcome === 'refreshed') return { id: refresh.id, inserted: false };
      if (refresh.outcome === 'inserted') return { id: refresh.id, inserted: true };
      if (refresh.outcome === 'fenced') {
        logger.warn(`[call-candidates] candidate refresh fenced out for call ${row.call_log_id} (processing token lost)`);
      }
      return { id: null, inserted: false };
    }
  }

  const inserted = await db('customer_field_candidates').insert(row).returning('id');
  return { id: inserted?.[0]?.id ?? inserted?.[0], inserted: true };
}

async function stageCustomerFieldCandidates(args = {}) {
  const { procToken = null } = args;
  const rows = buildCustomerFieldCandidates(args);
  if (!rows.length || !(await tableExists('customer_field_candidates'))) {
    return { staged: 0, skipped: rows.length };
  }

  let staged = 0;
  // Ids of the rows carrying THIS pass's extracted values — newly inserted
  // or already present via the value-keyed dedupe. The correction consumer
  // scopes to these so a stale worker's rows (different values, no
  // provenance) can never ride an owning pass's valid token (round-14).
  const stagedIds = [];
  for (const row of rows) {
    try {
      const result = await stageSingleCandidateRow(row, procToken);
      if (result.id != null) stagedIds.push(result.id);
      if (result.inserted) staged += 1;
    } catch (err) {
      logger.warn(`[call-candidates] candidate skipped for call ${row.call_log_id}: ${err.message}`);
    }
  }

  return { staged, skipped: rows.length - staged, stagedIds };
}

const DEFAULT_CANDIDATE_EXPIRY_DAYS = 14;

// Owner 2026-12-19: expire unapplied spoken call-field candidates after 14 days
// so pending rows never accumulate indefinitely. Never auto-applies spoken fields
// onto customer records (standing Nov 28 ruling).
async function expireStaleCandidates({ conn = db, maxAgeDays = DEFAULT_CANDIDATE_EXPIRY_DAYS, now = new Date() } = {}) {
  if (!(await tableExists('customer_field_candidates', conn))) return { expired: 0 };
  const cutoff = new Date(now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000);
  const expired = await conn('customer_field_candidates')
    .where({ status: 'pending' })
    .where('created_at', '<', cutoff)
    .where(function staleUpdated() {
      this.whereNull('updated_at').orWhere('updated_at', '<', cutoff);
    })
    .update({ status: 'expired', updated_at: now });
  return { expired: Number(expired || 0) };
}

function __resetForTests() {
  tableCache = new Map();
}

module.exports = {
  DEFAULT_CANDIDATE_EXPIRY_DAYS,
  buildCustomerFieldCandidates,
  stageCustomerFieldCandidates,
  expireStaleCandidates,
  __resetForTests,
};
