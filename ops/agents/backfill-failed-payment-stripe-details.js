#!/usr/bin/env node
// MUTATES (dry-run default: only `--execute` writes `payments.metadata.stripe_decline`)
'use strict';

/**
 * Backfill `payments.metadata.stripe_decline` on recent failed Stripe payment
 * rows (dry-run by default; pass `--execute` to write).
 *
 * Security & DB connection contract (same pinned TLS + SCRAM-SHA-256-PLUS
 * rules as ops/agents/second-tech-handover.js):
 *   PG_CA_FILE=~/ops-oneshots/certs/railway-pg-root.pem \
 *     railway run --service Postgres -- \
 *     railway run --service waves-customer-portal \
 *     node ops/agents/backfill-failed-payment-stripe-details.js [--days 90] [--execute]
 *
 * Strictly merges ONLY `metadata.stripe_decline` into `payments.metadata` JSONB.
 * Never mutates `status`, `amount`, `stripe_payment_intent_id`, or `failure_reason`.
 * Never prints customer names, emails, phones, or raw card numbers.
 */

const { tlsFor, connectionFields, scramPlusOnly } = require('./second-tech-handover');
const { extractStripeDeclineDetails, parsePaymentMetadata } = require('../../server/services/stripe-decline-metadata');

const STRIPE_API_BASE = process.env.STRIPE_API_BASE || 'https://api.stripe.com';
const DEFAULT_DAYS = 90;
const MAX_DAYS = 365;
const MATCH_WINDOW_SECONDS = 300; // ±5 min window for matching an unlinked PI to a failed attempt row

function parseDaysValue(raw) {
  if (raw === undefined || !/^\d+$/.test(String(raw))) {
    throw new Error(`--days must be an integer between 1 and ${MAX_DAYS}`);
  }
  const n = Number(raw);
  if (n < 1 || n > MAX_DAYS) {
    throw new Error(`--days must be an integer between 1 and ${MAX_DAYS}`);
  }
  return n;
}

function parseArgs(argv) {
  let days = DEFAULT_DAYS;
  let execute = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--execute') {
      execute = true;
    } else if (arg === '--days') {
      days = parseDaysValue(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--days=')) {
      days = parseDaysValue(arg.slice('--days='.length));
    } else {
      throw new Error(`Unknown or unsupported argument: ${arg}`);
    }
  }
  return { days, execute };
}

function buildDb(connectionString, { readOnly }) {
  const ssl = tlsFor(connectionString);
  if (ssl) scramPlusOnly(require('pg'));
  return require('knex')({
    client: 'pg',
    connection: { ...connectionFields(connectionString), ssl, ...(ssl ? { enableChannelBinding: true } : {}) },
    pool: {
      min: 1,
      max: 1,
      afterCreate: (pgConn, done) => {
        if (!readOnly) return done(null, pgConn);
        pgConn.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY', (err) => done(err, pgConn));
      },
    },
  });
}

async function stripeGet(path, params = {}, fetchImpl = global.fetch) {
  const url = new URL(`${STRIPE_API_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    const list = Array.isArray(v) ? v : [v];
    for (const item of list) url.searchParams.append(k, String(item));
  }
  const res = await fetchImpl(url, {
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
  });
  if (!res.ok) throw new Error(`Stripe GET ${path} returned HTTP ${res.status}`);
  return res.json();
}

function piPaymentMethodId(pi) {
  const errPm = pi && pi.last_payment_error && pi.last_payment_error.payment_method;
  if (errPm && typeof errPm === 'object' && errPm.id) return String(errPm.id);
  if (typeof errPm === 'string') return errPm;
  if (typeof pi?.payment_method === 'string') return pi.payment_method;
  return pi?.payment_method?.id ? String(pi.payment_method.id) : null;
}

function piMetaMatches(piMeta, invoiceId, attemptId) {
  if (attemptId && piMeta.saved_card_attempt_id !== attemptId) return false;
  if (invoiceId && piMeta.waves_invoice_id !== invoiceId) return false;
  return true;
}

function isFailedPi(pi) {
  return Boolean(pi && pi.last_payment_error && pi.status !== 'processing' && pi.status !== 'succeeded');
}

function piChargeId(pi) {
  if (pi?.latest_charge && typeof pi.latest_charge === 'object' && pi.latest_charge.id) return String(pi.latest_charge.id);
  if (typeof pi?.latest_charge === 'string') return pi.latest_charge;
  return typeof pi?.last_payment_error?.charge === 'string' ? pi.last_payment_error.charge : null;
}

function piMatchesFailedRow(pi, { targetCents, invoiceId, attemptId, expectedPmId, expectedChargeId }) {
  if (!isFailedPi(pi) || pi.amount !== targetCents) return false;
  if (!attemptId && !invoiceId) return false;
  if (!piMetaMatches(pi.metadata || {}, invoiceId, attemptId)) return false;
  if (expectedPmId && piPaymentMethodId(pi) !== expectedPmId) return false;
  if (expectedChargeId && piChargeId(pi) !== expectedChargeId) return false;
  return true;
}

function directPiMatchesRow(pi, { expectedPmId, expectedChargeId }) {
  if (!isFailedPi(pi)) return false;
  if (expectedChargeId && piChargeId(pi) !== expectedChargeId) return false;
  if (expectedPmId && piPaymentMethodId(pi) !== expectedPmId) return false;
  return true;
}

async function resolveStripePiForRow(row, meta, cardRow, attemptRow, fetchImpl) {
  const expectedPmId = cardRow && cardRow.stripe_payment_method_id;
  const expectedChargeId = row.stripe_charge_id || null;
  const directPiId = row.stripe_payment_intent_id || (attemptRow && attemptRow.stripe_payment_intent_id);
  if (directPiId) {
    const pi = await stripeGet(`/v1/payment_intents/${encodeURIComponent(directPiId)}`, { 'expand[]': ['latest_charge'] }, fetchImpl);
    return directPiMatchesRow(pi, { expectedPmId, expectedChargeId }) ? pi : null;
  }
  const stripeCustomerId = (cardRow && cardRow.stripe_customer_id) || row.customer_stripe_id;
  const createdSec = Math.floor(new Date(row.created_at).getTime() / 1000);
  if (!stripeCustomerId || !Number.isFinite(createdSec)) return null;
  const list = await stripeGet('/v1/payment_intents', {
    customer: stripeCustomerId,
    'created[gte]': createdSec - MATCH_WINDOW_SECONDS,
    'created[lte]': createdSec + MATCH_WINDOW_SECONDS,
    limit: 25,
    'expand[]': ['data.latest_charge'],
  }, fetchImpl);
  if (list.has_more || !Array.isArray(list.data)) return null;
  const criteria = {
    targetCents: Math.round(Number(row.amount) * 100),
    invoiceId: meta.invoice_id,
    attemptId: meta.saved_card_attempt_id,
    expectedPmId,
    expectedChargeId,
  };
  const candidates = list.data.filter((pi) => piMatchesFailedRow(pi, criteria));
  return candidates.length === 1 ? candidates[0] : null;
}

function pmCreatedIso(pm) {
  const sec = Number(pm && pm.created);
  return Number.isFinite(sec) && sec > 0 ? new Date(sec * 1000).toISOString() : null;
}

function mergePmIntoDecline(decline, pm) {
  const pmCreated = decline.pm_created_at || pmCreatedIso(pm);
  if (!pm || pm.type !== 'card') {
    return { ...decline, payment_method_type: decline.payment_method_type || (pm && pm.type) || null, pm_created_at: pmCreated };
  }
  const card = pm.card || {};
  const wallet = card.wallet && typeof card.wallet.type === 'string' ? card.wallet.type.trim().toLowerCase() : null;
  // Preserve attempt-time card/wallet details; fill ONLY missing fields from the verified PM.
  return {
    ...decline,
    payment_method_type: decline.payment_method_type || 'card',
    wallet_type: decline.wallet_type || wallet,
    card_brand: decline.card_brand || card.brand || null,
    card_last4: decline.card_last4 || card.last4 || null,
    card_funding: decline.card_funding || card.funding || null,
    pm_created_at: pmCreated,
  };
}

async function enrichFromPaymentMethod(decline, cardRow, pi, fetchImpl) {
  const pmId = cardRow && cardRow.stripe_payment_method_id;
  if (!decline || decline.wallet_type || !pmId) return decline;
  const piPmId = pi ? piPaymentMethodId(pi) : null;
  if (piPmId && piPmId !== pmId) return decline;
  try {
    const pm = await stripeGet(`/v1/payment_methods/${encodeURIComponent(pmId)}`, {}, fetchImpl);
    return pm && pm.id === pmId ? mergePmIntoDecline(decline, pm) : decline;
  } catch {
    return decline;
  }
}

async function loadRelatedRows(db, rows) {
  const pmIds = [...new Set(rows.map((r) => r.payment_method_id).filter(Boolean))];
  const pmRows = pmIds.length
    ? await db('payment_methods').whereIn('id', pmIds).select('id', 'stripe_payment_method_id', 'stripe_customer_id', 'method_type', 'card_brand', 'last_four', 'card_funding', 'created_at')
    : [];
  const attemptIds = [...new Set(rows.map((r) => parsePaymentMetadata(r.metadata).saved_card_attempt_id).filter(Boolean))];
  const attemptRows = attemptIds.length
    ? await db('stripe_invoice_charge_attempts').whereIn('id', attemptIds).select('id', 'stripe_payment_intent_id', 'decline_code')
    : [];
  return {
    pmById: new Map(pmRows.map((pm) => [String(pm.id), pm])),
    attemptById: new Map(attemptRows.map((a) => [String(a.id), a])),
  };
}

function fallbackSourceForRow(meta, attemptRow) {
  const declineCode = meta.decline_code || (attemptRow && attemptRow.decline_code) || null;
  return declineCode ? { decline_code: declineCode, code: meta.code || null } : null;
}

async function processBackfillRow(db, row, { pmById, attemptById, execute, fetchImpl }) {
  const meta = parsePaymentMetadata(row.metadata);
  const cardRow = row.payment_method_id ? pmById.get(String(row.payment_method_id)) || null : null;
  const attemptRow = meta.saved_card_attempt_id ? attemptById.get(String(meta.saved_card_attempt_id)) || null : null;
  const pi = await resolveStripePiForRow(row, meta, cardRow, attemptRow, fetchImpl);
  const baseSource = pi || fallbackSourceForRow(meta, attemptRow);
  const rawDecline = baseSource ? extractStripeDeclineDetails(baseSource, cardRow) : null;
  const decline = rawDecline ? await enrichFromPaymentMethod(rawDecline, cardRow, pi, fetchImpl) : null;
  if (!decline) return { payment_id: row.id, matched: false, applied: false };

  let applied = false;
  if (execute) {
    const affected = await db('payments')
      .where({ id: row.id, status: 'failed', processor: 'stripe' })
      .whereRaw("(metadata IS NULL OR metadata->'stripe_decline' IS NULL)")
      .update({
        metadata: db.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ stripe_decline: decline })]),
      });
    applied = Number(affected) > 0;
  }
  return {
    payment_id: row.id,
    matched: Boolean(pi),
    applied,
    decline_code: decline.decline_code,
    network_decline_code: decline.network_decline_code,
    wallet_type: decline.wallet_type,
    card_funding: decline.card_funding,
  };
}

async function planAndBackfill(db, { days = DEFAULT_DAYS, execute = false, fetchImpl = global.fetch } = {}) {
  const rows = await db('payments as p')
    .leftJoin('customers as c', 'p.customer_id', 'c.id')
    .where({ 'p.status': 'failed', 'p.processor': 'stripe' })
    .where('p.created_at', '>=', db.raw("NOW() - (? || ' days')::interval", [String(days)]))
    .whereRaw("(p.metadata IS NULL OR p.metadata->'stripe_decline' IS NULL)")
    .select(
      'p.id', 'p.amount', 'p.created_at', 'p.payment_method_id',
      'p.stripe_payment_intent_id', 'p.stripe_charge_id', 'p.failure_reason', 'p.metadata',
      'c.stripe_customer_id as customer_stripe_id',
    )
    .orderBy('p.created_at', 'desc');

  const { pmById, attemptById } = await loadRelatedRows(db, rows);
  const results = [];
  let updated = 0;
  for (const row of rows) {
    const item = await processBackfillRow(db, row, { pmById, attemptById, execute, fetchImpl });
    if (item.applied) updated += 1;
    results.push(item);
  }
  return { mode: execute ? 'execute' : 'dry-run', days, scanned: rows.length, updated, results };
}

async function main() {
  const { days, execute } = parseArgs(process.argv.slice(2));
  const conn = process.env.DATABASE_PUBLIC_URL;
  if (!conn) throw new Error('DATABASE_PUBLIC_URL is required');
  if (!process.env.STRIPE_SECRET_KEY) throw new Error('STRIPE_SECRET_KEY is required');
  const db = buildDb(conn, { readOnly: !execute });
  try {
    const summary = await planAndBackfill(db, { days, execute });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await db.destroy();
  }
}

module.exports = { parseArgs, planAndBackfill, resolveStripePiForRow, enrichFromPaymentMethod, piMatchesFailedRow };

if (require.main === module) {
  main().catch((err) => { console.error(err.message || err); process.exit(1); });
}
