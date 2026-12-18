'use strict';

/**
 * Overlap window & co-visit deduplication helpers for nightly-audit-email.js ($0/mo, read-only).
 */
const { toDateStr } = require('./dates');
const { samePlace } = require('./current-conflict');
const { SHARED_WINDOW_MAX_WIDTH_MIN } = require('../scheduling/shared-arrival-windows');

const fmtDate = (val) => toDateStr(val) || '?';

const effectiveEndMinutesSql = (a) => `GREATEST(
  COALESCE(
    CASE WHEN ${a}.window_end > ${a}.window_start THEN EXTRACT(EPOCH FROM ${a}.window_end) / 60.0 END,
    EXTRACT(EPOCH FROM ${a}.window_start) / 60.0 + COALESCE(NULLIF(GREATEST(${a}.estimated_duration_minutes, 0), 0), 60)
  ),
  EXTRACT(EPOCH FROM ${a}.window_start) / 60.0 + COALESCE(NULLIF(GREATEST(${a}.estimated_duration_minutes, 0), 0), 0)
)`;

function exceedsSharedDuration(row) {
  const maxSharedMin = SHARED_WINDOW_MAX_WIDTH_MIN || 60;
  return Number(row.dur_a) > maxSharedMin || Number(row.dur_b) > maxSharedMin;
}

function toSharedOverlapStop(row, suffix) {
  return {
    id: row[`id_${suffix}`], technician_id: row.technician_id,
    visit_id: row[`visit_id_${suffix}`], status: row[`status_${suffix}`],
    window_start: row[`start_${suffix}`], window_end: row[`end_${suffix}`],
    estimated_duration_minutes: row[`dur_${suffix}`], service_type: row[`svc_${suffix}`],
    reservation_policy_version: row[`rpv_${suffix}`], held_at: row[`held_${suffix}`],
  };
}

function overlapStopPremise(r, suffix) {
  return {
    id: r[`id_${suffix}`],
    visit_id: r[`visit_id_${suffix}`],
    property_id: r[`property_id_${suffix}`],
    customer_id: r[`customer_id_${suffix}`],
    cust_name: String(r[`cust_${suffix}`] || '').trim().toLowerCase(),
    start: r[`start_${suffix}`] ? String(r[`start_${suffix}`]).slice(0, 5) : '',
    service_address_line1: r[`addr1_${suffix}`],
    service_address_line2: r[`addr2_${suffix}`],
    service_address_city: r[`addr_city_${suffix}`],
    service_address_zip: r[`addr_zip_${suffix}`],
    customer_address_line1: r[`cust_addr1_${suffix}`],
    customer_address_line2: r[`cust_addr2_${suffix}`],
    customer_city: r[`cust_city_${suffix}`],
    customer_state: r[`cust_state_${suffix}`],
    customer_zip: r[`cust_zip_${suffix}`],
  };
}

function sameOverlapCustomer(s1, s2) {
  if (s1.customer_id != null && s2.customer_id != null) return String(s1.customer_id) === String(s2.customer_id);
  return Boolean(s1.cust_name && s1.cust_name === s2.cust_name);
}

function sameOverlapStop(s1, s2) {
  if (s1.start !== s2.start || !sameOverlapCustomer(s1, s2)) return false;
  if (s1.id != null && s2.id != null && String(s1.id) === String(s2.id)) return true;
  if (s1.visit_id != null && s2.visit_id != null && String(s1.visit_id) === String(s2.visit_id)) return true;
  return samePlace(s1, s2);
}

function sameOverlapPair(a, b) {
  if (fmtDate(a.scheduled_date) !== fmtDate(b.scheduled_date)) return false;
  if (String(a.technician_id ?? '') !== String(b.technician_id ?? '')) return false;
  const a1 = overlapStopPremise(a, 'a');
  const a2 = overlapStopPremise(a, 'b');
  const b1 = overlapStopPremise(b, 'a');
  const b2 = overlapStopPremise(b, 'b');
  return (sameOverlapStop(a1, b1) && sameOverlapStop(a2, b2))
    || (sameOverlapStop(a1, b2) && sameOverlapStop(a2, b1));
}

function dedupeOverlaps(rows = []) {
  const out = [];
  for (const r of rows) {
    const idx = out.findIndex((prev) => sameOverlapPair(prev, r));
    if (idx === -1) {
      out.push({ ...r });
      continue;
    }
    const prev = out[idx];
    if ((prev.locked_a === true && prev.locked_b === true) && !(r.locked_a === true && r.locked_b === true)) {
      out[idx] = { ...r };
    }
  }
  return out;
}

module.exports = {
  effectiveEndMinutesSql,
  exceedsSharedDuration,
  toSharedOverlapStop,
  dedupeOverlaps,
};
