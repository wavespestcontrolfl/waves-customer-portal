'use strict';

/**
 * What customers told us another company charges. Read-only. Two sources that already exist: calls, where the caller named the
 * company and what they pay it (the strict reader in call-profile-enrichment.js), and estimates the office marked as lost to a
 * competitor with a price. No new AI read, and nothing is written back.
 */
const { extractAttributedCompetitorPrice } = require('./call-profile-enrichment');
const { inferEstimateServiceLines, SERVICE_LINE_LABELS } = require('./estimate-service-lines');
const { INTERNAL_TEST_CUSTOMERS, whereNotInternalTestCustomer } = require('./internal-test-customers');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { etDateString, parseETDateTime } = require('../utils/datetime-et');

const CALL_SERVICES = { pest_general: 'pest', lawn_care: 'lawn', mosquito: 'mosquito', termite: 'termite', rodent: 'rodent', palm_injection: 'palm_injection' };
const MONTHS_IN = { per_month: 1, per_quarter: 3, per_year: 12 };
const isInternal = (name) => INTERNAL_TEST_CUSTOMERS.includes(String(name || '').trim().toLowerCase());

async function fromCalls(db, since, now) {
  const rows = await whereNotSandboxCall(db('call_log'), 'call_log.source')
    .where('call_log.v2_extraction_status', 'valid').where('call_log.created_at', '>=', since).where('call_log.created_at', '<=', now)
    .whereRaw("COALESCE(call_log.processing_status, '') NOT IN ('spam', 'voicemail')")
    .whereRaw("COALESCE(call_log.ai_extraction_enriched #>> '{customer_history,competitor_name}', '') <> ''")
    .modify(whereNotInternalTestCustomer, 'call_log.customer_id')
    .select('call_log.customer_id', 'call_log.created_at', 'call_log.ai_extraction_enriched as extraction');
  return rows.map(({ customer_id, created_at, extraction }) => {
    const price = extractAttributedCompetitorPrice(extraction);
    return price && {
      company: extraction.customer_history.competitor_name.trim(), price: price.amount_usd, unit: price.unit || 'unknown',
      service: CALL_SERVICES[extraction.service_request?.primary_service_category] || null, customerId: customer_id, at: created_at,
    };
  }).filter(Boolean);
}

/** The one service an estimate was for, or null. */
function onlyService(row) {
  const keys = [...new Set(inferEstimateServiceLines({ ...row, serviceInterest: row.service_interest }).map((line) => line.key))];
  return keys.length === 1 && SERVICE_LINE_LABELS[keys[0]] ? keys[0] : null;
}

async function fromEstimates(db, since, now) {
  const rows = await db('estimates').whereNotNull('competitor_price').where('disposition_at', '>=', since).where('disposition_at', '<=', now)
    .modify(whereNotInternalTestCustomer, 'estimates.customer_id');
  return rows.filter((row) => !isInternal(row.customer_name)).map((row) => ({
    company: row.competitor_name || 'Name not given', price: Number(row.competitor_price), unit: 'unknown', service: onlyService(row), customerId: row.customer_id, at: row.disposition_at,
  }));
}

/** Our own newest monthly price for the same customer and the same single service, by `customer:service`. */
async function ourPrices(db, customerIds) {
  const rows = await db('estimates').whereIn('customer_id', customerIds).whereNotNull('sent_at').whereNull('archived_at').where('monthly_total', '>', 0).orderBy('sent_at')
    .select('customer_id', 'monthly_total', 'estimate_data', 'service_interest', 'notes', 'onetime_total');
  return new Map(rows.map((row) => [`${row.customer_id}:${onlyService(row)}`, Number(row.monthly_total)]));
}

async function getCompetitorPrices(db, { from, now }) {
  const since = parseETDateTime(`${from}T00:00`);
  const named = [...await fromCalls(db, since, now), ...await fromEstimates(db, since, now)].sort((a, b) => new Date(b.at) - new Date(a.at));
  const ours = await ourPrices(db, [...new Set(named.map((one) => one.customerId).filter(Boolean))]);
  const told = new Set();
  return named.filter((one) => {
    // The same customer naming the same price again is one answer.
    const same = one.customerId && [one.customerId, one.company.toLowerCase(), one.price].join();
    if (same && told.has(same)) return false;
    told.add(same);
    return true;
  }).map(({ at, ...one }) => ({
    ...one,
    service: SERVICE_LINE_LABELS[one.service] || null,
    day: etDateString(new Date(at)),
    perMonth: MONTHS_IN[one.unit] ? Math.round((one.price / MONTHS_IN[one.unit]) * 100) / 100 : null,
    ours: (one.service && ours.get(`${one.customerId}:${one.service}`)) || null,
  }));
}

module.exports = { getCompetitorPrices };
