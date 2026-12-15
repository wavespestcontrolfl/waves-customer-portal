/**
 * Hourly Capital One Plaid reconciliation for paper check deposits, orphan
 * Mobile Deposit review cards, 5-business-day not-deposited bells, and
 * possible-return bells (owner ruling 2026-12-15).
 *
 * Customer receipts stay DARK behind GATE_CHECK_DEPOSIT_RECEIPTS (off | shadow | true).
 * Possible-return alerts NEVER mutate invoices, payments, check rows, or customers.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, parseETDateTime, addETDays, addETBusinessDays, dateOnlyString } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const { invoiceAmountDue, invoiceDepositCreditCents } = require('./invoice-helpers');
const { openSelfPayInvoicesByAmountDue, rowIsSelfPayDue } = require('./open-balance');
const PayerService = require('./payer');
const { composeAdminAlert, raiseAdminAlert } = require('./admin-alert-compose');
const { closeAdminAlertKeys, raiseAdminAlertWithReopen } = require('./admin-alert-episodes');
const { enqueueReceiptDelivery, scheduleReceiptDeliveryDrain } = require('./receipt-delivery-queue');
const { checkDepositReceiptsMode } = require('../config/feature-gates');

const DEFAULT_WATCH_FROM = '2026-12-15';
const WINDOWS = { depositLookback: 30, beforeDays: 2, afterDays: 14, orphanLookback: 14, unseenBizDays: 5, unseenMaxAge: 30, returnLookback: 14, returnCheckDays: 30, plaidFreshHours: 24 };
const BANK_CHANGE_NONE_SQL = "bt.suggestion->'plaidModified' IS NULL AND bt.suggestion->'plaidRemoved' IS NULL AND bt.suggestion->'plaidDismissed' IS NULL";
const BANK_TXN_COLS = ['bt.id', 'bt.plaid_transaction_id', 'bt.plaid_account_id', 'bt.account_type', 'bt.account_label', 'bt.direction', 'bt.amount', 'bt.txn_date', 'bt.description', 'bt.original_description', 'bt.suggestion', 'bt.matched_expense_id', 'bt.matched_payout_id'];
const MOBILE_DEPOSIT_RE = /\b(mobile deposit|check deposit)\b/i;
const CAPITAL_ONE_LABEL_RE = /\b(capital\s*one|cap\s*one|capone)\b/i;
const OPERATING_CHECKING_RE = /\bchecking\b/i;
const EXCLUDED_BANK_SUBTYPE_RE = /\b(savings|money\s*market|payroll|cd)\b/i;
const RETURN_WORDING_RE = /\b(returned deposited|deposited item|return item|returned check|check return|deposit reversal|check deposit(?:\s*\([^)]*\))?\s*reversal|chargeback|dishonored check)\b/i;
const OUTGOING_NSF_ONLY_RE = /\bnsf charge\b/i;
const NON_RETURN_DEBIT_RE = /\b(transfer|payroll|irs|eftps|florida dept|autopay|card payment|mobile ach|ach debit)\b/i;
const COMPETING_SUGGESTION_KEYS = ['plaidModified', 'plaidRemoved', 'plaidDismissed', 'decision', 'personal', 'checkDepositId', 'releasedRefundOf', 'refundOf', 'refundCredit', 'refundCandidate'];
const COMPETING_SUGGESTION_ARRAYS = ['payoutCandidates', 'refundCandidates'];
const TERMINAL_BANK_CLAIM_KEYS = ['plaidModified', 'plaidRemoved', 'plaidDismissed', 'decision', 'personal', 'checkDepositId', 'releasedRefundOf', 'refundOf'];

function toDay(value) { const s = dateOnlyString(value); return s && validDateOnly(s) ? s : null; }
function watchStartDate(env = process.env) { const raw = String(env.CHECK_DEPOSIT_WATCH_START_DATE || '').trim(); return validDateOnly(raw) ? raw : DEFAULT_WATCH_FROM; }
function shiftEtDay(dateStr, days) { const c = toDay(dateStr); return c ? etDateString(addETDays(parseETDateTime(`${c}T12:00`), days)) : null; }
function hasElapsedBusinessDays(startDateStr, todayStr, businessDays) {
  const start = toDay(startDateStr); const today = toDay(todayStr);
  return Boolean(start && today && today > start && today >= etDateString(addETBusinessDays(parseETDateTime(`${start}T12:00`), businessDays)));
}
function normLabel(...vals) {
  const raw = vals.find((v) => v !== null && v !== undefined && String(v).trim() !== '') || '';
  return String(raw).replace(/[-_]+/g, ' ');
}
function matchesPinnedDepositAccount(row, env) {
  const pinnedId = String(env.CHECK_DEPOSIT_PLAID_ACCOUNT_ID || '').trim();
  if (pinnedId) return String(row.plaid_account_id || row.account_id || '') === pinnedId;
  const labelsRaw = String(env.CHECK_DEPOSIT_ACCOUNT_LABELS || '').trim();
  if (!labelsRaw) return null;
  const allowed = new Set(labelsRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean));
  return allowed.has(String(row.account_label || '').trim().toLowerCase());
}
function isDesignatedDepositAccount(row, env = process.env) {
  if (!row || String(row.account_type || '').toLowerCase() !== 'bank') return false;
  const pinned = matchesPinnedDepositAccount(row, env);
  if (pinned !== null) return pinned;
  const normalized = normLabel(row.account_label);
  return CAPITAL_ONE_LABEL_RE.test(normLabel(row.institution_name, row.account_label)) && OPERATING_CHECKING_RE.test(normLabel(row.plaid_subtype, row.account_label)) && !EXCLUDED_BANK_SUBTYPE_RE.test(normalized);
}
function bankRowHasCompetingClaim(row) {
  if (!row || row.matched_expense_id || row.matched_payout_id) return true;
  const sug = row.suggestion && typeof row.suggestion === 'object' ? row.suggestion : {};
  return COMPETING_SUGGESTION_KEYS.some((k) => Boolean(sug[k])) || COMPETING_SUGGESTION_ARRAYS.some((k) => Array.isArray(sug[k]) && sug[k].length > 0) || sug.rule?.kind === 'personal';
}

function resolveDesignatedDepositAccount(plaidAccounts, env = process.env) {
  const hits = (plaidAccounts || []).filter((r) => isDesignatedDepositAccount(r, env));
  return hits.length === 1 ? hits[0] : null;
}
function matchesDesignatedBank(row, env, designatedAccountId) {
  if (!isDesignatedDepositAccount(row, env)) return false;
  return !designatedAccountId || String(row.plaid_account_id || '') === String(designatedAccountId);
}
function bankRowHasTerminalClaim(row) {
  if (!row || row.matched_expense_id || row.matched_payout_id) return true;
  const sug = row.suggestion && typeof row.suggestion === 'object' ? row.suggestion : {};
  return TERMINAL_BANK_CLAIM_KEYS.some((k) => Boolean(sug[k])) || sug.rule?.kind === 'personal';
}
function isPotentialMobileDeposit(row, env = process.env, designatedAccountId = null) {
  if (!matchesDesignatedBank(row, env, designatedAccountId) || row.direction !== 'credit' || bankRowHasTerminalClaim(row)) return false;
  return MOBILE_DEPOSIT_RE.test(`${row.description || ''} ${row.original_description || ''}`);
}
function isMobileDepositCredit(row, env = process.env, designatedAccountId = null) {
  return isPotentialMobileDeposit(row, env, designatedAccountId) && !bankRowHasCompetingClaim(row);
}
function sameBankAccount(a, b) {
  if (a.plaid_account_id && b.plaid_account_id) return String(a.plaid_account_id) === String(b.plaid_account_id);
  const la = String(a.account_label || '').trim().toLowerCase();
  const lb = String(b.account_label || '').trim().toLowerCase();
  return Boolean(la && lb && la === lb);
}
function isPossibleReturnedCheckDebit(row, recentDeposits, env = process.env, designatedAccountId = null) {
  if (!matchesDesignatedBank(row, env, designatedAccountId) || row.direction !== 'debit') return false;
  const text = `${row.description || ''} ${row.original_description || ''}`;
  if (RETURN_WORDING_RE.test(text)) return true;
  if (OUTGOING_NSF_ONLY_RE.test(text) || NON_RETURN_DEBIT_RE.test(text)) return false;
  const cents = Math.round(Number(row.amount || 0) * 100);
  const debitDay = toDay(row.txn_date);
  return cents > 0 && Boolean(debitDay) && Array.isArray(recentDeposits)
    && recentDeposits.some((dep) => Number(dep.amount_cents) === cents && toDay(dep.deposit_txn_date) <= debitDay && sameBankAccount(dep, row));
}

function inCheckWindow(depDay, recDay) {
  return Boolean(depDay && recDay && depDay >= shiftEtDay(recDay, -WINDOWS.beforeDays) && depDay <= shiftEtDay(recDay, WINDOWS.afterDays));
}
function computeDepositScanFloor(today, watchFrom, receivedChecks) {
  const rolling = [watchFrom, shiftEtDay(today, -WINDOWS.depositLookback)].sort().pop();
  const earliestRec = receivedChecks.map((c) => toDay(c.received_date)).filter(Boolean).sort()[0];
  if (!earliestRec) return rolling;
  const fullFloor = [watchFrom, shiftEtDay(earliestRec, -WINDOWS.beforeDays)].sort().pop();
  return fullFloor < rolling ? fullFloor : rolling;
}

function buildUnambiguousMatches(deposits, checks) {
  const depCandidates = new Map(); const checkToDeps = new Map();
  for (const dep of deposits) {
    const depCents = Math.round(Number(dep.amount) * 100); const depDay = toDay(dep.txn_date);
    const hits = checks.filter((chk) => Number(chk.amount_cents) === depCents && inCheckWindow(depDay, toDay(chk.received_date)));
    depCandidates.set(dep.plaid_transaction_id, hits);
    for (const chk of hits) { if (!checkToDeps.has(chk.id)) checkToDeps.set(chk.id, []); checkToDeps.get(chk.id).push(dep.plaid_transaction_id); }
  }
  const matches = []; const ambiguousDeposits = new Map();
  for (const dep of deposits) {
    const hits = depCandidates.get(dep.plaid_transaction_id) || [];
    if (!hits.length) continue;
    const onlyCheck = hits.length === 1 ? hits[0] : null;
    if (onlyCheck && (checkToDeps.get(onlyCheck.id) || []).length === 1 && !bankRowHasCompetingClaim(dep)) matches.push({ deposit: dep, check: onlyCheck });
    else if (!bankRowHasCompetingClaim(dep)) ambiguousDeposits.set(dep.plaid_transaction_id, { deposit: dep, count: hits.length });
  }
  return { matches, ambiguousDeposits };
}

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}
function invoiceEligibleForSoleCheck(inv) {
  if (Number(inv.amount_paid || 0) > 0 || Number(inv.credit_applied || 0) > 0 || invoiceDepositCreditCents(inv) > 0) return false;
  if (inv.card_brand || inv.card_last_four || (inv.payment_method && inv.payment_method !== 'check')) return false;
  return Number(inv.check_amount_cents) === Math.round(Number(inv.total || 0) * 100);
}
function paymentMatchesSoleCheck(pays, inv, checkId) {
  if (pays.length !== 1) return false;
  const p = pays[0];
  return p.status === 'paid' && String(p.customer_id) === String(inv.customer_id)
    && String(parseMeta(p.metadata).check_deposit_id || '') === String(checkId)
    && Math.round(Number(p.amount) * 100) === Number(inv.check_amount_cents);
}
async function checkIsSoleInvoicePayment(trx, inv, checkId, resolvePayerFn) {
  if (!invoiceEligibleForSoleCheck(inv)) return false;
  try {
    const runResolve = (conn) => resolvePayerFn({ database: conn, customerId: String(inv.customer_id), ...(inv.scheduled_service_id ? { scheduledServiceId: String(inv.scheduled_service_id) } : {}), throwOnError: true });
    const resolved = typeof trx.transaction === 'function' ? await trx.transaction(runResolve) : await runResolve(trx);
    if (resolved?.payerId) return false;
  } catch (err) {
    logger.warn(`[check-deposits] live payer resolve failed for invoice ${inv.id} — skipping receipt: ${err.message}`);
    return false;
  }
  const pays = await trx('payments').whereIn('status', ['paid', 'refunded', 'processing']).whereRaw("metadata::jsonb ->> 'invoice_id' = ?", [String(inv.id)]).select('id', 'status', 'customer_id', 'amount', 'metadata');
  return paymentMatchesSoleCheck(pays, inv, checkId);
}
async function loadAndDeliverCheckReceipts(trx, checkId, amountCents, mode, enqueueFn, resolvePayerFn) {
  if (mode === 'off') return { queuedCount: 0, gateState: 'off' };
  const links = await trx('check_deposit_invoices as cdi').join('invoices as i', 'i.id', 'cdi.invoice_id').where('cdi.check_deposit_id', checkId).select('i.id', 'i.customer_id', 'i.scheduled_service_id', 'i.status', 'i.payer_id', 'i.total', 'i.credit_applied', 'i.amount_paid', 'i.line_items', 'i.card_brand', 'i.card_last_four', 'i.payment_method', 'i.receipt_sent_at', 'i.receipt_sms_sent_at', 'cdi.amount_cents as check_amount_cents');
  const eligible = [];
  for (const inv of links) if (inv.status === 'paid' && !inv.payer_id && !inv.receipt_sent_at && !inv.receipt_sms_sent_at && (await checkIsSoleInvoicePayment(trx, inv, checkId, resolvePayerFn))) eligible.push(inv);
  if (mode === 'shadow') { logger.info(`[check-deposits] shadow: matched check ${checkId} ($${(amountCents / 100).toFixed(2)}) — would enqueue ${eligible.length} receipt(s)`); return { queuedCount: 0, gateState: eligible.length > 0 ? 'shadow' : 'skipped' }; }
  if (!eligible.length) return { queuedCount: 0, gateState: 'skipped' };
  let queuedCount = 0;
  for (const inv of eligible) { const out = await enqueueFn({ invoiceId: inv.id, source: 'check_deposit_matched', customerInitiated: false, database: trx }); if (out?.enqueued) queuedCount += 1; }
  return { queuedCount, gateState: queuedCount > 0 ? 'queued' : 'deduped' };
}
function withAccountMeta(row, metaById) {
  if (!row || !metaById || !row.plaid_account_id) return row;
  const meta = metaById.get(String(row.plaid_account_id));
  return meta ? { ...row, plaid_subtype: row.plaid_subtype || meta.plaid_subtype, institution_name: row.institution_name || meta.institution_name } : row;
}
async function raiseCheckAlert(raiseAlertFn, { action, why, subjectId, doneWhen, dedupeKey, detail, tag, reopen = false }) {
  const spec = { area: 'Billing', action, why, severity: 'needs-you', link: '/admin/invoices', subject: { type: 'check', id: String(subjectId) }, doneWhen, who: 'person' };
  const opts = detail ? { dedupeKey, bellDefault: true, detail } : { dedupeKey, bellDefault: true };
  if (reopen && raiseAlertFn === raiseAdminAlert) {
    const composed = composeAdminAlert(spec);
    return raiseAdminAlertWithReopen('payment', composed.headline, composed.why, { ...opts, link: composed.link, metadata: composed.metadata }).catch((err) => { logger.warn(`[check-deposits] ${tag} alert failed: ${err.message}`); return null; });
  }
  return raiseAlertFn('payment', spec, opts).catch((err) => { logger.warn(`[check-deposits] ${tag} alert failed: ${err.message}`); return null; });
}
async function loadPlaidBankAccounts(conn) {
  return conn('plaid_accounts as pa').join('plaid_items as pi', 'pi.id', 'pa.plaid_item_id').where({ 'pa.enabled': true, 'pa.account_type': 'bank', 'pi.status': 'active' }).select('pa.account_id', 'pa.account_label', 'pa.account_type', 'pa.plaid_subtype', 'pi.institution_name', 'pi.last_synced_at');
}
async function loadClaimedPlaidIds(conn) {
  const [checkRows, noticeRows] = await Promise.all([conn('check_deposits').whereNotNull('plaid_transaction_id').select('plaid_transaction_id'), conn('inbound_payment_notices').whereNotNull('plaid_transaction_id').select('plaid_transaction_id')]);
  return new Set([...checkRows, ...noticeRows].map((r) => r.plaid_transaction_id));
}

async function verifyUniqueMatchUnderLock(trx, lockedBank, lockedCheck, env, metaById, designatedAccountId) {
  const cents = Number(lockedCheck.amount_cents);
  const depDay = toDay(lockedBank.txn_date);
  const recDay = toDay(lockedCheck.received_date);
  const [checks, bankCredits, claimedIds] = await Promise.all([
    trx('check_deposits').where({ status: 'received', amount_cents: cents }).select('id', 'amount_cents', 'received_date'),
    trx('bank_transactions as bt').where({ 'bt.account_type': 'bank', 'bt.direction': 'credit', 'bt.source': 'plaid', 'bt.status': 'unmatched', 'bt.plaid_account_id': designatedAccountId }).whereNotNull('bt.plaid_transaction_id').where('bt.txn_date', '>=', shiftEtDay(recDay, -WINDOWS.beforeDays)).whereRaw(BANK_CHANGE_NONE_SQL).select(BANK_TXN_COLS),
    loadClaimedPlaidIds(trx),
  ]);
  if (claimedIds.has(lockedBank.plaid_transaction_id)) return false;
  const windowChecks = checks.filter((c) => inCheckWindow(depDay, toDay(c.received_date)));
  const windowDeps = bankCredits.filter((b) => !claimedIds.has(b.plaid_transaction_id) && Math.round(Number(b.amount) * 100) === cents && isPotentialMobileDeposit(withAccountMeta(b, metaById), env, designatedAccountId) && inCheckWindow(toDay(b.txn_date), recDay));
  return windowChecks.length === 1 && windowChecks[0].id === lockedCheck.id && windowDeps.length === 1 && windowDeps[0].id === lockedBank.id;
}
async function applyMatchedDeposit({ deposit, check, database, mode, enqueueFn, scheduleDrainFn, resolvePayerFn, nowMs, env = process.env }) {
  let queuedCount = 0;
  const committed = await database.transaction(async (trx) => {
    if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), ?)', ['check-deposit-match', Number(check.amount_cents)]);
    const liveAccounts = await loadPlaidBankAccounts(trx);
    const liveDesignated = resolveDesignatedDepositAccount(liveAccounts, env);
    if (!liveDesignated || !designatedDepositSyncFresh(liveDesignated, nowMs)) return false;
    const liveMetaById = new Map(liveAccounts.map((a) => [String(a.account_id), a]));
    const liveDesignatedId = String(liveDesignated.account_id);
    const lockedBank = await trx('bank_transactions as bt').where({ 'bt.id': deposit.id, 'bt.direction': 'credit', 'bt.status': 'unmatched' }).whereRaw(BANK_CHANGE_NONE_SQL).forUpdate().first(BANK_TXN_COLS);
    if (!lockedBank || !isMobileDepositCredit(withAccountMeta(lockedBank, liveMetaById), env, liveDesignatedId) || Math.round(Number(lockedBank.amount) * 100) !== Number(check.amount_cents)) return false;
    const lockedCheck = await trx('check_deposits').where({ id: check.id, status: 'received' }).forUpdate().first();
    if (!lockedCheck || !(await verifyUniqueMatchUnderLock(trx, lockedBank, lockedCheck, env, liveMetaById, liveDesignatedId))) return false;
    const prevSug = lockedBank.suggestion && typeof lockedBank.suggestion === 'object' ? lockedBank.suggestion : {};
    const claimed = await trx('bank_transactions').where({ id: lockedBank.id, status: 'unmatched' }).update({ status: 'ignored', match_method: 'check_deposit', matched_at: trx.fn.now(), suggestion: JSON.stringify({ ...prevSug, checkDepositId: check.id }), updated_at: trx.fn.now() });
    if (!claimed) return false;
    const delivered = await loadAndDeliverCheckReceipts(trx, check.id, check.amount_cents, mode, enqueueFn, resolvePayerFn);
    queuedCount = delivered.queuedCount;
    await trx('check_deposits').where({ id: check.id }).update({ status: 'deposited', bank_transaction_id: lockedBank.id, plaid_transaction_id: lockedBank.plaid_transaction_id, deposit_txn_date: toDay(lockedBank.txn_date), deposited_at: trx.fn.now(), receipt_gate_state: delivered.gateState, updated_at: trx.fn.now() });
    await trx('check_deposit_orphans').where({ plaid_transaction_id: lockedBank.plaid_transaction_id, status: 'open' }).update({ status: 'resolved', resolved_at: trx.fn.now(), updated_at: trx.fn.now() });
    return true;
  });
  if (committed) {
    const keys = [`check-not-deposited:${check.id}`, `check-deposit-orphan:${deposit.plaid_transaction_id}`, `check-deposit-ambiguous:${deposit.plaid_transaction_id}`];
    await closeAdminAlertKeys(database, keys, 'check deposit matched', { resolution: 'Matched to Capital One mobile deposit' }).catch((err) => logger.warn(`[check-deposits] matched alert close failed: ${err.message}`));
    if (queuedCount > 0) scheduleDrainFn({ delayMs: 3000, limit: 5 });
  }
  return { committed, queuedCount };
}
async function alertAmbiguousDeposits(ambiguousDeposits, raiseAlertFn) {
  let alerted = 0;
  for (const { deposit, count } of ambiguousDeposits.values()) {
    const amtText = `$${Number(deposit.amount).toFixed(2)}`;
    const notif = await raiseCheckAlert(raiseAlertFn, { action: `review ambiguous ${amtText} check deposit`, why: `Multiple pending checks or deposits match ${amtText}, so nothing auto-matched.`, subjectId: deposit.id, doneWhen: 'check_deposit_reviewed', dedupeKey: `check-deposit-ambiguous:${deposit.plaid_transaction_id}`, detail: `${count} recorded check(s) matched this ${amtText} deposit on ${toDay(deposit.txn_date)}. Confirm in Capital One.`, tag: 'ambiguous' });
    if (notif?.id) alerted += 1;
  }
  return alerted;
}
async function buildOrphanCandidates(cents, { database, openInvoicesFn, selfPayFn }) {
  const raw = await openInvoicesFn(cents, { database });
  const candidates = [];
  let resolveFailed = false;
  for (const row of raw) {
    if (row.status === 'draft') continue;
    const ok = await selfPayFn(row.customer_id, row, { database, onResolveFailure: () => { resolveFailed = true; } });
    if (!ok) continue;
    candidates.push({ invoice_id: row.id, invoice_number: row.invoice_number, customer_id: row.customer_id, customer_name: [row.customer_first_name, row.customer_last_name].filter(Boolean).join(' '), amount_due_cents: Math.round(invoiceAmountDue(row) * 100), status: row.status });
  }
  return { candidates, resolveFailed };
}
function alertOrphan(raiseAlertFn, id, plaidId, cents) {
  const amtText = `$${(cents / 100).toFixed(2)}`;
  return raiseCheckAlert(raiseAlertFn, { action: `match ${amtText} bank check deposit`, why: `A ${amtText} mobile check deposit landed with open invoice matches.`, subjectId: id, doneWhen: 'check_deposit_reviewed', dedupeKey: `check-deposit-orphan:${plaidId}`, tag: 'orphan', reopen: true });
}
async function resolveStaleOrphan(database, orphan, reason) {
  await database('check_deposit_orphans').where({ id: orphan.id, status: 'open' }).update({ status: 'resolved', resolved_at: database.fn.now(), updated_at: database.fn.now() });
  await closeAdminAlertKeys(database, [`check-deposit-orphan:${orphan.plaid_transaction_id}`], reason, { resolution: reason }).catch((err) => logger.warn(`[check-deposits] orphan close failed: ${err.message}`));
}

async function refreshOpenOrphans({ database, claimedPlaidIds, openInvoicesFn, selfPayFn, raiseAlertFn, env, metaById, designatedAccountId }) {
  const openOrphans = await database('check_deposit_orphans as o').leftJoin('bank_transactions as bt', 'bt.id', 'o.bank_transaction_id').where({ 'o.status': 'open' }).select('o.id', 'o.plaid_transaction_id', 'o.amount_cents', 'o.txn_date', 'bt.id as bt_id', 'bt.status as bt_status', 'bt.direction', 'bt.account_type', 'bt.account_label', 'bt.plaid_account_id', 'bt.amount', 'bt.txn_date as bt_txn_date', 'bt.description', 'bt.original_description', 'bt.suggestion', 'bt.matched_expense_id', 'bt.matched_payout_id');
  for (const o of openOrphans) {
    const bankOk = o.bt_id && o.bt_status === 'unmatched' && !claimedPlaidIds.has(o.plaid_transaction_id) && isMobileDepositCredit(withAccountMeta(o, metaById), env, designatedAccountId);
    if (!bankOk) { await resolveStaleOrphan(database, o, 'Bank deposit changed or already claimed'); continue; }
    const cents = Math.round(Number(o.amount) * 100);
    const { candidates, resolveFailed } = await buildOrphanCandidates(cents, { database, openInvoicesFn, selfPayFn });
    if (!candidates.length) {
      if (resolveFailed) logger.warn(`[check-deposits] payer resolve failed while refreshing orphan ${o.id} — keeping open for retry`);
      else await resolveStaleOrphan(database, o, 'No open invoice candidates remain');
      continue;
    }
    await database('check_deposit_orphans').where({ id: o.id, status: 'open' }).update({ amount_cents: cents, txn_date: toDay(o.bt_txn_date) || toDay(o.txn_date), candidates: JSON.stringify(candidates), updated_at: database.fn.now() });
    await alertOrphan(raiseAlertFn, o.id, o.plaid_transaction_id, cents);
  }
}

async function upsertOrphanRow(database, dep, depDate, cents, candidates, prev) {
  const payload = { bank_transaction_id: dep.id, txn_date: depDate, amount_cents: cents, account_label: dep.account_label || null, description: dep.description || null, status: 'open', candidates: JSON.stringify(candidates) };
  if (prev?.status === 'resolved') {
    const n = await database('check_deposit_orphans').where({ id: prev.id, status: 'resolved' }).update({ ...payload, resolved_at: null, resolved_by_tech_id: null, updated_at: database.fn.now() });
    return n ? prev.id : null;
  }
  const inserted = await database('check_deposit_orphans').insert({ ...payload, plaid_transaction_id: dep.plaid_transaction_id }).onConflict('plaid_transaction_id').ignore().returning('id');
  return inserted[0]?.id || null;
}
async function createOrphanDeposits(unmatchedDeposits, { database, today, watchFrom, raiseAlertFn, openInvoicesFn, selfPayFn }) {
  if (!unmatchedDeposits.length) return 0;
  const cutoff = [watchFrom, shiftEtDay(today, -WINDOWS.orphanLookback)].sort().pop();
  const existing = await database('check_deposit_orphans').whereIn('plaid_transaction_id', unmatchedDeposits.map((d) => d.plaid_transaction_id)).select('id', 'plaid_transaction_id', 'status');
  const existingByPlaid = new Map(existing.map((r) => [r.plaid_transaction_id, r]));
  let created = 0;
  for (const dep of unmatchedDeposits) {
    const depDate = toDay(dep.txn_date);
    const prev = existingByPlaid.get(dep.plaid_transaction_id);
    if (!depDate || depDate < cutoff || (prev && prev.status !== 'resolved')) continue;
    const cents = Math.round(Number(dep.amount) * 100);
    const { candidates } = await buildOrphanCandidates(cents, { database, openInvoicesFn, selfPayFn });
    if (!candidates.length) continue;
    const orphanId = await upsertOrphanRow(database, dep, depDate, cents, candidates, prev);
    if (!orphanId) continue;
    created += 1;
    await alertOrphan(raiseAlertFn, orphanId, dep.plaid_transaction_id, cents);
  }
  return created;
}

function designatedDepositSyncFresh(designatedAccount, nowMs) {
  if (!designatedAccount?.last_synced_at) return false;
  const ms = new Date(designatedAccount.last_synced_at).getTime();
  return ms > 0 && nowMs - ms <= WINDOWS.plaidFreshHours * 3600 * 1000;
}

async function alertUnseenChecks({ database, designatedAccount, today, nowMs, raiseAlertFn }) {
  if (!designatedDepositSyncFresh(designatedAccount, nowMs)) return 0;
  const pending = await database('check_deposits').where({ status: 'received' }).whereNull('not_deposited_alerted_at').where('received_date', '>=', shiftEtDay(today, -WINDOWS.unseenMaxAge)).select('id', 'amount_cents', 'check_number', 'received_date');
  let alerted = 0;
  for (const chk of pending) {
    if (!hasElapsedBusinessDays(chk.received_date, today, WINDOWS.unseenBizDays)) continue;
    const amtText = `$${(Number(chk.amount_cents) / 100).toFixed(2)}`;
    const notif = await raiseCheckAlert(raiseAlertFn, { action: `check ${amtText} deposit status`, why: `This ${amtText} check has not shown up in Capital One after five business days.`, subjectId: chk.id, doneWhen: 'check_deposited', dedupeKey: `check-not-deposited:${chk.id}`, detail: chk.check_number ? `Check #${chk.check_number} logged on ${toDay(chk.received_date)}.` : `Check logged on ${toDay(chk.received_date)}.`, tag: 'not-deposited' });
    if (!notif?.id) continue;
    await database('check_deposits').where({ id: chk.id }).update({ not_deposited_alerted_at: database.fn.now(), updated_at: database.fn.now() });
    alerted += 1;
  }
  return alerted;
}
async function alertPossibleReturnedChecks({ database, today, watchFrom, raiseAlertFn, env = process.env, metaById = null, designatedAccountId = null }) {
  const debitFloor = [watchFrom, shiftEtDay(today, -WINDOWS.returnLookback)].sort().pop();
  const [recentDeposits, debits] = await Promise.all([
    database('check_deposits as cd').leftJoin('bank_transactions as bt', 'bt.id', 'cd.bank_transaction_id').where({ 'cd.status': 'deposited' }).where('cd.deposit_txn_date', '>=', shiftEtDay(today, -WINDOWS.returnCheckDays)).select('cd.amount_cents', 'cd.deposit_txn_date', 'bt.account_label', 'bt.plaid_account_id'),
    database('bank_transactions as bt').where({ 'bt.account_type': 'bank', 'bt.direction': 'debit', 'bt.source': 'plaid' }).whereNotNull('bt.plaid_transaction_id').where('bt.txn_date', '>=', debitFloor).whereRaw(BANK_CHANGE_NONE_SQL).select(BANK_TXN_COLS),
  ]);
  let alerted = 0;
  for (const row of debits) {
    if (!isPossibleReturnedCheckDebit(withAccountMeta(row, metaById), recentDeposits, env, designatedAccountId)) continue;
    const amtText = `$${Number(row.amount).toFixed(2)}`;
    const notif = await raiseCheckAlert(raiseAlertFn, { action: `review ${amtText} bank return debit`, why: `Capital One posted a ${amtText} debit that may be a returned check.`, subjectId: row.id, doneWhen: 'check_return_reviewed', dedupeKey: `check-possible-return:${row.plaid_transaction_id}`, detail: `Raw Capital One line (${toDay(row.txn_date)}): ${row.original_description || row.description || 'Bank debit'}. No invoice or customer record was changed.`, tag: 'return' });
    if (notif?.id) alerted += 1;
  }
  return alerted;
}
const DEFAULT_DEPS = { database: db, enqueueFn: enqueueReceiptDelivery, scheduleDrainFn: scheduleReceiptDeliveryDrain, raiseAlertFn: raiseAdminAlert, openInvoicesFn: openSelfPayInvoicesByAmountDue, selfPayFn: rowIsSelfPayDue, resolvePayerFn: PayerService.resolveForInvoice };
async function reconcileCheckDeposits(opts = {}) {
  const cfg = { ...DEFAULT_DEPS, ...opts };
  const now = cfg.now ?? Date.now();
  const env = cfg.env || process.env;
  const effectiveWatchFrom = cfg.watchFrom || watchStartDate(env);
  const mode = cfg.receiptMode || checkDepositReceiptsMode(env);
  const today = etDateString(new Date(now));
  const [receivedChecks, claimedPlaidIds, plaidAccounts] = await Promise.all([
    cfg.database('check_deposits').where({ status: 'received' }).select('id', 'amount_cents', 'received_date', 'check_number'),
    loadClaimedPlaidIds(cfg.database),
    loadPlaidBankAccounts(cfg.database),
  ]);
  const designatedAccount = resolveDesignatedDepositAccount(plaidAccounts, env);
  if (!designatedAccount || !designatedDepositSyncFresh(designatedAccount, now)) {
    logger.warn('[check-deposits] skipping reconciliation: designated Capital One checking account missing, ambiguous, inactive, or stale');
    return { matched: 0, receiptsQueued: 0, ambiguousAlerts: 0, orphansCreated: 0, notDepositedAlerts: 0, returnAlerts: 0 };
  }
  const designatedAccountId = String(designatedAccount.account_id);
  const metaById = new Map(plaidAccounts.map((a) => [String(a.account_id), a]));
  const depFloor = computeDepositScanFloor(today, effectiveWatchFrom, receivedChecks);
  const bankRows = await cfg.database('bank_transactions as bt').where({ 'bt.account_type': 'bank', 'bt.direction': 'credit', 'bt.source': 'plaid', 'bt.status': 'unmatched', 'bt.plaid_account_id': designatedAccountId }).whereNotNull('bt.plaid_transaction_id').where('bt.txn_date', '>=', depFloor).whereRaw(BANK_CHANGE_NONE_SQL).select(BANK_TXN_COLS);
  const potentialDeposits = bankRows.filter((r) => isPotentialMobileDeposit(withAccountMeta(r, metaById), env, designatedAccountId) && !claimedPlaidIds.has(r.plaid_transaction_id));
  const { matches, ambiguousDeposits } = buildUnambiguousMatches(potentialDeposits, receivedChecks);
  const matchedPlaidIds = new Set();
  let matched = 0; let receiptsQueued = 0;
  for (const pair of matches) {
    const out = await applyMatchedDeposit({ ...pair, database: cfg.database, mode, enqueueFn: cfg.enqueueFn, scheduleDrainFn: cfg.scheduleDrainFn, resolvePayerFn: cfg.resolvePayerFn, nowMs: now, env });
    if (out.committed) { matched += 1; receiptsQueued += out.queuedCount; matchedPlaidIds.add(pair.deposit.plaid_transaction_id); claimedPlaidIds.add(pair.deposit.plaid_transaction_id); }
  }
  const ambiguousAlerts = await alertAmbiguousDeposits(ambiguousDeposits, cfg.raiseAlertFn);
  await refreshOpenOrphans({ database: cfg.database, claimedPlaidIds, openInvoicesFn: cfg.openInvoicesFn, selfPayFn: cfg.selfPayFn, raiseAlertFn: cfg.raiseAlertFn, env, metaById, designatedAccountId });
  const unmatchedDeposits = potentialDeposits.filter((d) => !bankRowHasCompetingClaim(d) && !matchedPlaidIds.has(d.plaid_transaction_id) && !ambiguousDeposits.has(d.plaid_transaction_id));
  const orphansCreated = await createOrphanDeposits(unmatchedDeposits, { database: cfg.database, today, watchFrom: effectiveWatchFrom, raiseAlertFn: cfg.raiseAlertFn, openInvoicesFn: cfg.openInvoicesFn, selfPayFn: cfg.selfPayFn });
  const notDepositedAlerts = await alertUnseenChecks({ database: cfg.database, designatedAccount, today, nowMs: now, raiseAlertFn: cfg.raiseAlertFn });
  const returnAlerts = await alertPossibleReturnedChecks({ database: cfg.database, today, watchFrom: effectiveWatchFrom, raiseAlertFn: cfg.raiseAlertFn, env, metaById, designatedAccountId });
  return { matched, receiptsQueued, ambiguousAlerts, orphansCreated, notDepositedAlerts, returnAlerts };
}
function btMatchesOrphanBasics(bt, orphan, amountCents) {
  if (!bt || bt.status !== 'unmatched' || bt.direction !== 'credit' || Math.round(Number(bt.amount || 0) * 100) !== amountCents) return false;
  return Boolean(bt.plaid_transaction_id && orphan?.plaid_transaction_id && String(bt.plaid_transaction_id) === String(orphan.plaid_transaction_id));
}
async function validateBankDepositForManualOrphan(conn, orphan, bt, amountCents, { env = process.env, nowMs = Date.now(), allowDuplicateCheck = false } = {}) {
  if (!btMatchesOrphanBasics(bt, orphan, amountCents)) return { ok: false, reason: 'This bank deposit changed or was already claimed — refresh the page' };
  const [accounts, claimedIds, pendingChecks, directChecks] = await Promise.all([
    loadPlaidBankAccounts(conn), loadClaimedPlaidIds(conn),
    conn('check_deposits').where({ status: 'received', amount_cents: amountCents }).select('id', 'received_date'),
    allowDuplicateCheck ? [] : conn('payments').where({ status: 'paid' }).whereNull('processor').whereRaw("(LOWER(description) LIKE ? OR LOWER(COALESCE(metadata::jsonb->>'payment_method', '')) = 'check')", ['% — check%']).select('id', 'amount', 'payment_date', 'metadata'),
  ]);
  const designated = resolveDesignatedDepositAccount(accounts, env);
  if (!designated || !designatedDepositSyncFresh(designated, nowMs)) return { ok: false, reason: 'Capital One checking feed is unavailable, ambiguous, or stale — wait for sync before matching' };
  const metaById = new Map(accounts.map((a) => [String(a.account_id), a]));
  const bankRow = { ...withAccountMeta(bt, metaById), suggestion: parseMeta(bt.suggestion) };
  if (!isMobileDepositCredit(bankRow, env, String(designated.account_id)) || claimedIds.has(bt.plaid_transaction_id)) return { ok: false, reason: 'This bank deposit changed or was already claimed — refresh the page' };
  const depDate = toDay(bt.txn_date) || toDay(orphan.txn_date);
  if (pendingChecks.some((c) => inCheckWindow(depDate, toDay(c.received_date)))) return { ok: false, reason: 'A pending paper check for this amount is already awaiting Capital One match — wait for reconciliation first' };
  const directDup = directChecks.some((p) => Math.round(Number(p.amount || 0) * 100) === amountCents && !parseMeta(p.metadata).check_deposit_id && inCheckWindow(depDate, toDay(p.payment_date)));
  if (directDup) return { ok: false, duplicateWarning: 'A recent check payment for this amount was already recorded directly' };
  return { ok: true, depDate };
}
module.exports = { DEFAULT_WATCH_FROM, isDesignatedDepositAccount, bankRowHasCompetingClaim, loadClaimedPlaidIds, validateBankDepositForManualOrphan, isMobileDepositCredit, isPossibleReturnedCheckDebit, hasElapsedBusinessDays, computeDepositScanFloor, buildUnambiguousMatches, reconcileCheckDeposits };
