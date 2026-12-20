'use strict';

// Owner-only business card spend alerts (owner ruling 2026-12-01, "build all").
//
// Reads Plaid-staged debit lines from `bank_transactions` for the approved
// business accounts (`INVOICE_OK_ACCOUNT_LABELS`, shared with invoice-not-on-spark.js):
//   1. runCardSpendSpikeAlerts() — hourly right after plaid-bank-sync:
//      - Large charge alert: debit >= $250 (CARD_SPEND_LARGE_THRESHOLD, default 250)
//      - Duplicate alert: two distinct debits on the same account with exact
//        identical cents (>= $10) and matching merchant prefix within 1 calendar day
//      Each fires `card_spend_alert` (ownerOnly: true) with a stable dedupeKey so
//      every charge or duplicate pair alerts at most once.
//   2. runCardSpendDailyDigest() — daily at 6:00 PM ET:
//      - Summarizes approved-account debits staged in the last 24 hours (with
//        txn_date within 7 ET days so older CSV imports never flood the digest).
//      - Silent on zero-charge days; otherwise fires one `card_spend_daily_digest`
//        (ownerOnly: true, dedupeKey per ET day).
//
// Read-only on bank_transactions; zero paid APIs; zero customer comms; strictly
// owner-only visibility (never shown or pushed to office staff or technicians).

const db = require('../models/db');
const logger = require('./logger');
const { _private: { parseOkLabels, accountWords } } = require('./invoice-not-on-spark');
const { transferSuggestion } = require('./bank-import');
const { etDateString, addETDays } = require('../utils/datetime-et');

const DEFAULT_LARGE_THRESHOLD = 250;
const DUPLICATE_MIN_AMOUNT = 10;
const SPIKE_LOOKBACK_DAYS = 3;
const DIGEST_MAX_TXN_AGE_DAYS = 7;
const DETAIL_MAX_LINES = 25;

function moneyWords(amount) {
  const cents = Math.round(Number(amount || 0) * 100);
  const text = (Math.abs(cents) / 100).toLocaleString('en-US', cents % 100 === 0
    ? { maximumFractionDigits: 0 }
    : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${cents < 0 ? '-' : ''}$${text}`;
}

function parseLargeThreshold(raw = process.env.CARD_SPEND_LARGE_THRESHOLD) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_LARGE_THRESHOLD;
}

function amountDollars(row) {
  const n = Number(row?.amount);
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

function amountCents(row) {
  return Math.round(amountDollars(row) * 100);
}

function normalizeMerchantKey(description) {
  const cleaned = String(description || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const tokens = cleaned.split(/\s+/).filter((t) => t.length > 1 && !/^\d{5,}$/.test(t));
  const base = (tokens.slice(0, 2).join(' ') || cleaned).slice(0, 18).trim();
  return base;
}

function merchantDisplay(row) {
  const text = String(row?.description || row?.original_description || 'Unknown merchant')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 48) || 'Unknown merchant';
}

function isoDateOnly(value) {
  if (!value) return '';
  if (typeof value === 'string') return value.slice(0, 10);
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return '';
}

function calendarDayDiff(dateA, dateB) {
  if (!dateA || !dateB) return Infinity;
  const a = Date.parse(`${dateA}T00:00:00Z`);
  const b = Date.parse(`${dateB}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.abs(Math.round((a - b) / 86400000));
}

function parseSuggestion(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

// Excludes ignored rows, internal transfers/card payments, and personal-ruled
// debits while respecting explicit operator/rule overrides (matched/created
// expenses, non-transfer Inbox decisions, or owner ledger rules that cleared
// the matcher's ignore flag — matching bank-import.transferFlagWanted).
function isBusinessSpendRow(row) {
  if (!row || row.status === 'ignored') return false;
  if (row.status === 'matched_expense' || row.status === 'created_expense') return true;
  const sug = parseSuggestion(row.suggestion);
  if (sug) {
    if (sug.ignore === true || sug.personal === true) return false;
    if (sug.decision === 'transfer' || sug.decision === 'personal') return false;
    if (sug.decision || sug.examined) return true;
  }
  return !(transferSuggestion(row.description || '') || transferSuggestion(row.original_description || ''));
}

// Stable source identity that survives plaid-sync.supersedeUnmatchedRow(),
// which replaces the staging UUID `id` when Plaid updates a description while
// preserving `plaid_transaction_id` and `row_hash`.
function stableTransactionKey(row) {
  if (!row) return '';
  const plaidId = String(row.plaid_transaction_id || '').trim();
  if (plaidId) return `plaid:${plaidId}`;
  const rowHash = String(row.row_hash || '').trim();
  if (rowHash) return `hash:${rowHash}`;
  return String(row.id || '').trim();
}

function findLargeCharges(rows, { threshold = DEFAULT_LARGE_THRESHOLD } = {}) {
  const minCents = Math.round(threshold * 100);
  return (Array.isArray(rows) ? rows : []).filter(
    (row) => row && stableTransactionKey(row) && isBusinessSpendRow(row) && amountCents(row) >= minCents,
  );
}

function findDuplicateCharges(rows, { minAmount = DUPLICATE_MIN_AMOUNT } = {}) {
  const minCents = Math.round(minAmount * 100);
  const eligible = (Array.isArray(rows) ? rows : [])
    .filter((row) => row && isBusinessSpendRow(row) && amountCents(row) >= minCents)
    .map((row) => ({
      row,
      key: stableTransactionKey(row),
      cents: amountCents(row),
      account: String(row.account_label || '').trim(),
      merchantKey: normalizeMerchantKey(row.description || row.original_description),
      day: isoDateOnly(row.txn_date),
    }))
    .filter((item) => item.key && item.account && item.merchantKey && item.day);

  const pairs = [];
  const seenPairs = new Set();
  for (let i = 0; i < eligible.length; i += 1) {
    for (let j = i + 1; j < eligible.length; j += 1) {
      const a = eligible[i];
      const b = eligible[j];
      if (a.key === b.key) continue;
      if (a.account !== b.account || a.cents !== b.cents) continue;
      if (a.merchantKey !== b.merchantKey) continue;
      if (calendarDayDiff(a.day, b.day) > 1) continue;
      const [first, second] = a.key < b.key ? [a, b] : [b, a];
      const pairKey = `${first.key}:${second.key}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);
      pairs.push({
        pairKey,
        first: first.row,
        second: second.row,
        amount: amountDollars(first.row),
        account: a.account,
        merchant: merchantDisplay(first.row),
      });
    }
  }
  return pairs;
}

function buildDailyDigestContent(rows, todayET) {
  const list = (Array.isArray(rows) ? rows : []).filter(
    (row) => isBusinessSpendRow(row) && amountCents(row) > 0,
  );
  if (!list.length) return null;
  const sorted = [...list].sort((a, b) => amountCents(b) - amountCents(a));
  const total = sorted.reduce((sum, r) => sum + amountDollars(r), 0);
  const count = sorted.length;
  const topNames = sorted.slice(0, 3).map((r) => `${merchantDisplay(r)} (${moneyWords(amountDollars(r))})`).join(', ');
  const more = count > 3 ? ` +${count - 3} more` : '';
  const detailLines = sorted.slice(0, DETAIL_MAX_LINES).map((r) => (
    `${isoDateOnly(r.txn_date) || todayET} · ${moneyWords(amountDollars(r))} · ${merchantDisplay(r)} (${accountWords(r.account_label)})`
  ));
  if (sorted.length > DETAIL_MAX_LINES) {
    detailLines.push(`…and ${sorted.length - DETAIL_MAX_LINES} more charge(s) in Bank Import.`);
  }
  return {
    count,
    total,
    title: `Billing — ${moneyWords(total)} across ${count} business ${count === 1 ? 'charge' : 'charges'}`,
    body: `${topNames}${more}.`,
    detail: detailLines.join('\n'),
  };
}

function wasAlertDelivered(res) {
  return Boolean(res?.bellWritten && !res.deduped && !res.suppressed && !res.policySilenced);
}

async function alertLargeCharges(large, fire) {
  let alerted = 0;
  for (const txn of large) {
    const dollars = moneyWords(amountDollars(txn));
    const acct = accountWords(txn.account_label);
    const merchant = merchantDisplay(txn);
    const dt = isoDateOnly(txn.txn_date);
    const alertKey = `card-spend-large:${stableTransactionKey(txn)}`;
    const res = await fire('card_spend_alert', {
      alertKey,
      title: `Billing — ${dollars} business charge on ${acct}`,
      body: `${merchant} charged ${dollars} on ${acct}${dt ? ` (${dt})` : ''}.`,
      detail: `${dt || 'Recent'} · ${dollars} · ${merchant} (${acct})`,
      link: '/admin/tax?tab=bankimport',
    }, { dedupeKey: alertKey });
    if (wasAlertDelivered(res)) alerted += 1;
  }
  return alerted;
}

async function alertDuplicateCharges(duplicates, fire) {
  let alerted = 0;
  for (const dup of duplicates) {
    const dollars = moneyWords(dup.amount);
    const acct = accountWords(dup.account);
    const dtA = isoDateOnly(dup.first.txn_date);
    const dtB = isoDateOnly(dup.second.txn_date);
    const when = dtA === dtB ? dtA : `${dtA} & ${dtB}`;
    const alertKey = `card-spend-dup:${dup.pairKey}`;
    const res = await fire('card_spend_alert', {
      alertKey,
      title: `Billing — duplicate ${dollars} charge on ${acct}`,
      body: `Two identical ${dollars} charges at ${dup.merchant} on ${acct} (${when}).`,
      detail: `${when} · 2 × ${dollars} · ${dup.merchant} (${acct})`,
      link: '/admin/tax?tab=bankimport',
    }, { dedupeKey: alertKey });
    if (wasAlertDelivered(res)) alerted += 1;
  }
  return alerted;
}

async function runCardSpendSpikeAlerts({
  database = db,
  now = new Date(),
  okLabels = parseOkLabels(),
  threshold = parseLargeThreshold(),
  trigger = null,
} = {}) {
  if (!okLabels || okLabels.size === 0) {
    logger.info('[card-spend-alerts] INVOICE_OK_ACCOUNT_LABELS unset — skipping spike check');
    return { skipped: 'ok_labels_unset', large: 0, duplicates: 0 };
  }
  const sinceDate = etDateString(addETDays(now, -SPIKE_LOOKBACK_DAYS));
  const labels = [...okLabels];
  const rows = await database('bank_transactions')
    .whereIn('account_label', labels)
    .where({ direction: 'debit' })
    .where('txn_date', '>=', sinceDate)
    .orderBy('txn_date', 'desc')
    .select('id', 'plaid_transaction_id', 'row_hash', 'account_label', 'txn_date', 'description', 'original_description', 'amount', 'status', 'suggestion');

  const fire = trigger || require('./notification-triggers').triggerNotification;
  const large = findLargeCharges(rows, { threshold });
  const duplicates = findDuplicateCharges(rows);
  const alertedLarge = await alertLargeCharges(large, fire);
  const alertedDuplicates = await alertDuplicateCharges(duplicates, fire);

  return {
    scanned: rows.length,
    large: large.length,
    duplicates: duplicates.length,
    alertedLarge,
    alertedDuplicates,
  };
}

async function runCardSpendDailyDigest({
  database = db,
  now = new Date(),
  okLabels = parseOkLabels(),
  trigger = null,
} = {}) {
  if (!okLabels || okLabels.size === 0) {
    logger.info('[card-spend-alerts] INVOICE_OK_ACCOUNT_LABELS unset — skipping daily digest');
    return { skipped: 'ok_labels_unset', count: 0 };
  }
  const todayET = etDateString(now);
  const minTxnDate = etDateString(addETDays(now, -DIGEST_MAX_TXN_AGE_DAYS));
  const sinceCreated = new Date(now.getTime() - 24 * 3600 * 1000);
  const labels = [...okLabels];

  const rows = await database('bank_transactions')
    .whereIn('account_label', labels)
    .where({ direction: 'debit' })
    .where('txn_date', '>=', minTxnDate)
    .where('created_at', '>=', sinceCreated)
    .orderBy('txn_date', 'desc')
    .select('id', 'plaid_transaction_id', 'row_hash', 'account_label', 'txn_date', 'description', 'original_description', 'amount', 'status', 'suggestion');

  const digest = buildDailyDigestContent(rows, todayET);
  if (!digest) {
    return { skipped: 'no_charges', count: 0, total: 0 };
  }

  const fire = trigger || require('./notification-triggers').triggerNotification;
  const res = await fire('card_spend_daily_digest', {
    day: todayET,
    title: digest.title,
    body: digest.body,
    detail: digest.detail,
    link: '/admin/tax?tab=bankimport',
  }, { dedupeKey: `card-spend-digest:${todayET}`, feed: 'activity' });

  return {
    count: digest.count,
    total: digest.total,
    sent: Boolean(res?.bellWritten && !res.deduped && !res.suppressed && !res.policySilenced),
    deduped: Boolean(res?.deduped),
  };
}

module.exports = {
  DEFAULT_LARGE_THRESHOLD,
  DUPLICATE_MIN_AMOUNT,
  parseLargeThreshold,
  normalizeMerchantKey,
  stableTransactionKey,
  isBusinessSpendRow,
  findLargeCharges,
  findDuplicateCharges,
  buildDailyDigestContent,
  runCardSpendSpikeAlerts,
  runCardSpendDailyDigest,
};
