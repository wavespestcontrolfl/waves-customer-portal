/**
 * Hourly Capital One Plaid reconciliation for paper check deposits (which deposit is which check: check-deposit-plan.js), "which check
 * is this?" questions and orphan Mobile Deposit review cards (both check_deposit_orphans rows on the Invoices page), 5-business-day not-deposited bells, and
 * possible-return bells (owner ruling 2026-12-15).
 *
 * Customer receipts stay DARK behind GATE_CHECK_DEPOSIT_RECEIPTS (off | shadow | true).
 * Possible-return alerts NEVER mutate invoices, payments, check rows, or customers.
 */
const db = require('../models/db');
const logger = require('./logger');
const { etDateString, parseETDateTime, addETBusinessDays } = require('../utils/datetime-et');
const { validDateOnly } = require('../utils/date-only');
const { invoiceAmountDue, invoiceDepositCreditCents } = require('./invoice-helpers');
const { openSelfPayInvoicesByAmountDue, rowIsSelfPayDue } = require('./open-balance');
const PayerService = require('./payer');
const { composeAdminAlert, raiseAdminAlert } = require('./admin-alert-compose');
const { closeAdminAlertKeys, raiseAdminAlertWithReopen } = require('./admin-alert-episodes');
const { enqueueReceiptDelivery, scheduleReceiptDeliveryDrain } = require('./receipt-delivery-queue');
const { checkDepositReceiptsMode } = require('../config/feature-gates');
const { AUTOMATIC_CHECK_SOURCE } = require('./check-deposit-auto');
const { isInternalTestContact } = require('./internal-test-customers');
const { toDay, shiftEtDay, windowOf, withWindows, depositId, depositCents, readingKey, readingsFor, planDeposits, MARKED_PAID_WINDOW } = require('./check-deposit-plan');

const DEFAULT_WATCH_FROM = '2026-12-15';
const WINDOWS = { depositLookback: 30, orphanLookback: 14, unseenBizDays: 5, unseenMaxAge: 30, returnLookback: 14, returnCheckDays: 30, plaidFreshHours: 24 };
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

function watchStartDate(env = process.env) { const raw = String(env.CHECK_DEPOSIT_WATCH_START_DATE || '').trim(); return validDateOnly(raw) ? raw : DEFAULT_WATCH_FROM; }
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

function computeDepositScanFloor(today, watchFrom, receivedChecks) {
  const rolling = [watchFrom, shiftEtDay(today, -WINDOWS.depositLookback)].sort().pop();
  const earliest = receivedChecks.map((c) => shiftEtDay(c.received_date, -windowOf(c).before)).filter(Boolean).sort()[0];
  if (!earliest) return rolling;
  const fullFloor = [watchFrom, earliest].sort().pop();
  return fullFloor < rolling ? fullFloor : rolling;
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
async function loadAndDeliverCheckReceipts(trx, check, amountCents, mode, enqueueFn, resolvePayerFn) {
  const checkId = check.id;
  // Marked paid on the bill: the office chose there whether a receipt goes out, so a bank match never sends one, whatever the gate says.
  if (check.source === AUTOMATIC_CHECK_SOURCE) return { queuedCount: 0, gateState: 'marked_paid_on_bill' };
  if (mode === 'off') return { queuedCount: 0, gateState: 'off' };
  const links = await trx('check_deposit_invoices as cdi').join('invoices as i', 'i.id', 'cdi.invoice_id').where('cdi.check_deposit_id', checkId).select('i.id', 'i.customer_id', 'i.scheduled_service_id', 'i.status', 'i.payer_id', 'i.total', 'i.credit_applied', 'i.amount_paid', 'i.line_items', 'i.card_brand', 'i.card_last_four', 'i.payment_method', 'i.receipt_sent_at', 'i.receipt_sms_sent_at', 'cdi.amount_cents as check_amount_cents');
  const eligible = [];
  for (const inv of links) if (inv.status === 'paid' && !inv.payer_id && !inv.receipt_sent_at && !inv.receipt_sms_sent_at && (await checkIsSoleInvoicePayment(trx, inv, checkId, resolvePayerFn))) eligible.push(inv);
  if (!eligible.length) return { queuedCount: 0, gateState: 'skipped' };
  if (mode === 'shadow') { logger.info(`[check-deposits] shadow: matched check ${checkId} ($${(amountCents / 100).toFixed(2)}) — would enqueue ${eligible.length} receipt(s)`); return { queuedCount: 0, gateState: 'shadow' }; }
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
  // A standing alert whose words changed (another customer's check) is rewritten without ringing again.
  const opts = { dedupeKey, bellDefault: true, ...(detail && { detail }), ...(reopen && { refreshOnDedupe: true, ringOnRefresh: () => false }) };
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

async function loadWaitingChecks(conn) {
  const checks = await conn('check_deposits as cd').leftJoin('customers as c', 'c.id', 'cd.customer_id').where({ 'cd.status': 'received' })
    .select('cd.id', 'cd.customer_id', 'cd.amount_cents', 'cd.received_date', 'cd.source', 'cd.check_number', 'c.first_name', 'c.last_name');
  if (!checks.length) return [];
  const links = await conn('check_deposit_invoices as cdi').join('invoices as i', 'i.id', 'cdi.invoice_id').whereIn('cdi.check_deposit_id', checks.map((c) => c.id)).select('cdi.check_deposit_id', 'cdi.invoice_id', 'i.invoice_number', 'i.payer_id');
  return checks.map((check) => {
    const bills = links.filter((l) => l.check_deposit_id === check.id);
    return { ...check, invoice_id: bills[0]?.invoice_id || null, payer_id: bills[0]?.payer_id || null, invoice_number: bills.map((l) => l.invoice_number).join(', '), customer_name: [check.first_name, check.last_name].filter(Boolean).join(' ') };
  });
}
// Check payments with no check record: recorded before the bill wrote one by itself, a payer statement, or an account credit. The owner's own
// test customers are left out: their checks never reach the bank.
async function loadUnrecordedCheckPayments(conn, sinceDay) {
  const rows = await conn('payments').where({ status: 'paid' }).whereNull('processor').where('payment_date', '>=', sinceDay).whereRaw("(LOWER(description) LIKE ? OR LOWER(COALESCE(metadata::jsonb->>'payment_method', metadata::jsonb->>'method', '')) = 'check')", ['% — check%']).select('id', 'customer_id', 'amount', 'payment_date', 'metadata');
  const customers = await conn('customers').whereIn('id', rows.map((p) => p.customer_id).filter(Boolean)).select('id', 'first_name', 'last_name', 'email', 'phone');
  const testIds = new Set(customers.filter((c) => isInternalTestContact({ customerId: c.id, firstName: c.first_name, lastName: c.last_name, email: c.email, phone: c.phone })).map((c) => c.id));
  const bills = await conn('invoices').whereIn('id', rows.map((p) => parseMeta(p.metadata).invoice_id).filter(Boolean)).select('id', 'payer_id');
  return rows.filter((p) => !parseMeta(p.metadata).check_deposit_id && !testIds.has(p.customer_id)).map((p) => ({ id: p.id, customer_id: p.customer_id, invoice_id: parseMeta(p.metadata).invoice_id || p.id, payer_id: bills.find((b) => b.id === parseMeta(p.metadata).invoice_id)?.payer_id || null, amount_cents: Math.round(Number(p.amount || 0) * 100), received_date: p.payment_date }));
}
// Whether a review card is still open and offers exactly these checks as one answer.
const cardOffers = (card, key) => card?.status === 'open' && (Array.isArray(card.candidates) ? card.candidates : []).some((c) => c.check_deposit_ids?.length && [...c.check_deposit_ids].sort().join('+') === key);
const checkIdsOf = (candidates) => (Array.isArray(candidates) ? candidates : []).flatMap((c) => c.check_deposit_ids || []).map(String);
// A dismissed "which check is this?" means none of the checks it listed, also after the card opens again for newer checks.
async function loadNotThese(conn, deposits) {
  if (!deposits.length) return new Map();
  const rows = await conn('check_deposit_orphans').whereIn('plaid_transaction_id', deposits.map(depositId)).select('plaid_transaction_id', 'not_these_check_ids');
  return new Map(rows.map((r) => [r.plaid_transaction_id, new Set(r.not_these_check_ids)]));
}
async function loadDepositPlan(conn, { env, watchFrom, today, metaById, designatedAccountId }) {
  const checks = await loadWaitingChecks(conn);
  const floor = computeDepositScanFloor(today, watchFrom, checks);
  const [claimedPlaidIds, bankRows, unrecorded] = await Promise.all([
    loadClaimedPlaidIds(conn),
    conn('bank_transactions as bt').where({ 'bt.account_type': 'bank', 'bt.direction': 'credit', 'bt.source': 'plaid', 'bt.status': 'unmatched', 'bt.plaid_account_id': designatedAccountId }).whereNotNull('bt.plaid_transaction_id').where('bt.txn_date', '>=', floor).whereRaw(BANK_CHANGE_NONE_SQL).select(BANK_TXN_COLS),
    loadUnrecordedCheckPayments(conn, shiftEtDay(floor, -MARKED_PAID_WINDOW.after)),
  ]);
  const deposits = bankRows.filter((r) => isPotentialMobileDeposit(withAccountMeta(r, metaById), env, designatedAccountId) && !claimedPlaidIds.has(r.plaid_transaction_id));
  const notThese = await loadNotThese(conn, deposits);
  return { claimedPlaidIds, deposits, ...planDeposits({ deposits, checks, unrecorded, notThese, claimable: (d) => !bankRowHasCompetingClaim(d) }) };
}
// The pass matches only what the rules are certain of; a person may also pick any answer the open question offers.
function planAllows(plan, bankTxnId, key, byPerson) {
  if (plan.matches.some((m) => m.deposit.id === bankTxnId && readingKey(m.checks) === key)) return true;
  return byPerson && plan.questions.some((q) => q.deposit.id === bankTxnId && q.readings.some((reading) => readingKey(reading) === key));
}
// One check that paid several bills marked one by one becomes one check record: the books hold one bank line per check, and its
// payments must equal its bills (accounting/check-deposit-sync.js). Links and payments move to the oldest record; the rest are voided.
async function foldIntoOneCheck(trx, checks, amountCents) {
  const [kept, ...rest] = [...checks].sort((a, b) => String(toDay(a.received_date)).localeCompare(String(toDay(b.received_date))) || String(a.id).localeCompare(String(b.id)));
  if (!rest.length) return kept;
  const ids = rest.map((c) => String(c.id));
  await trx('check_deposit_invoices').whereIn('check_deposit_id', ids).update({ check_deposit_id: kept.id });
  await trx('payments').whereRaw("metadata::jsonb ->> 'check_deposit_id' = ANY(?::text[])", [ids]).update({ metadata: trx.raw("metadata::jsonb || jsonb_build_object('check_deposit_id', ?::text)", [String(kept.id)]), updated_at: trx.fn.now() });
  await trx('check_deposits').whereIn('id', ids).update({ status: 'voided', notes: `Part of one check with record ${kept.id}.`, updated_at: trx.fn.now() });
  await trx('check_deposits').where({ id: kept.id }).update({ amount_cents: amountCents, check_number: checks.find((c) => c.check_number)?.check_number || null });
  return kept;
}
async function liveDepositAccount(conn, env, nowMs) {
  const accounts = await loadPlaidBankAccounts(conn);
  const designated = resolveDesignatedDepositAccount(accounts, env);
  if (!designated || !designatedDepositSyncFresh(designated, nowMs)) return null;
  return { designatedAccountId: String(designated.account_id), metaById: new Map(accounts.map((a) => [String(a.account_id), a])) };
}
// Card first, the order the Record check window uses, so a Dismiss waits for this match or is seen by it.
async function lockDepositAndChecks(trx, { deposit, checkIds, account, env, byPerson }) {
  const card = await trx('check_deposit_orphans').where({ plaid_transaction_id: deposit.plaid_transaction_id }).forUpdate().first();
  if (byPerson && !cardOffers(card, [...checkIds].sort().join('+'))) return null;
  const bank = await trx('bank_transactions as bt').where({ 'bt.id': deposit.id, 'bt.direction': 'credit', 'bt.status': 'unmatched' }).whereRaw(BANK_CHANGE_NONE_SQL).forUpdate().first(BANK_TXN_COLS);
  if (!bank || !isMobileDepositCredit(withAccountMeta(bank, account.metaById), env, account.designatedAccountId) || depositCents(bank) !== depositCents(deposit)) return null;
  const checks = await trx('check_deposits').whereIn('id', checkIds).where({ status: 'received' }).orderBy('id').forUpdate().select('*');
  return checks.length === checkIds.length ? { bank, checks } : null;
}
async function applyMatchedDeposit({ deposit, checkIds, byPerson = false, techId = null, database, mode, enqueueFn, scheduleDrainFn, resolvePayerFn, nowMs, watchFrom, env = process.env }) {
  const cents = depositCents(deposit);
  let queuedCount = 0;
  const committed = await database.transaction(async (trx) => {
    if (typeof trx.raw === 'function') await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), ?)', ['check-deposit-match', cents]);
    const account = await liveDepositAccount(trx, env, nowMs);
    const locked = account && await lockDepositAndChecks(trx, { deposit, checkIds, account, env, byPerson });
    if (!locked) return false;
    const plan = await loadDepositPlan(trx, { env, watchFrom, today: etDateString(new Date(nowMs)), ...account });
    if (!planAllows(plan, deposit.id, readingKey(locked.checks), byPerson)) return false;
    const { bank } = locked;
    const check = await foldIntoOneCheck(trx, locked.checks, cents);
    const claimed = await trx('bank_transactions').where({ id: bank.id, status: 'unmatched' }).update({ status: 'ignored', match_method: 'check_deposit', matched_at: trx.fn.now(), suggestion: JSON.stringify({ ...parseMeta(bank.suggestion), checkDepositId: check.id }), updated_at: trx.fn.now() });
    if (!claimed) throw new Error('bank deposit was claimed while it was locked');
    const delivered = await loadAndDeliverCheckReceipts(trx, check, cents, mode, enqueueFn, resolvePayerFn);
    queuedCount = delivered.queuedCount;
    await trx('check_deposits').where({ id: check.id }).update({ status: 'deposited', bank_transaction_id: bank.id, plaid_transaction_id: bank.plaid_transaction_id, deposit_txn_date: toDay(bank.txn_date), deposited_at: trx.fn.now(), receipt_gate_state: delivered.gateState, updated_at: trx.fn.now() });
    await trx('check_deposit_orphans').where({ plaid_transaction_id: bank.plaid_transaction_id, status: 'open' }).update({ status: 'resolved', resolved_by_tech_id: techId, resolved_at: trx.fn.now(), updated_at: trx.fn.now() });
    return true;
  });
  if (committed) {
    await closeAdminAlertKeys(database, [...checkIds.map((id) => `check-not-deposited:${id}`), ...depositAlertKeys(deposit.plaid_transaction_id)], 'check deposit matched', { resolution: 'Matched to Capital One mobile deposit' }).catch((err) => logger.warn(`[check-deposits] matched alert close failed: ${err.message}`));
    if (queuedCount > 0) scheduleDrainFn({ delayMs: 3000, limit: 5 });
  }
  return { committed, queuedCount };
}
const depositAlertKeys = (plaidId) => [`check-deposit-orphan:${plaidId}`, `check-deposit-ambiguous:${plaidId}`];
async function closeDepositAlerts(database, keys, reason) {
  await closeAdminAlertKeys(database, keys, reason, { resolution: reason }).catch((err) => logger.warn(`[check-deposits] deposit alert close failed: ${err.message}`));
}
// A name goes into an alert only when it is plain letters: the alert rules refuse a second sentence, and "Jr." reads as one.
const plainName = (name) => (/^[\p{L}' -]{1,30}$/u.test(name || '') ? name : null);
function questionWhy(readings) {
  const names = [...new Set(readings.map(([check]) => plainName(check.customer_name)))];
  const why = `This bank deposit fits the bills marked paid by check for ${names.join(' and ')}.`;
  return names.includes(null) || why.length > 110 ? 'This bank deposit fits more than one bill marked paid by check, or one bill fits two deposits.' : why;
}
// "Which check is this?": the deposit goes on the Invoices page with every check it could be, nothing preselected.
async function askWhichCheck(questions, { database, raiseAlertFn }) {
  const existing = questions.length ? await database('check_deposit_orphans').whereIn('plaid_transaction_id', questions.map((q) => depositId(q.deposit))).select('id', 'plaid_transaction_id', 'status') : [];
  const askedCheckIds = new Set();
  let alerted = 0;
  for (const { deposit, readings } of questions) {
    const plaidId = depositId(deposit);
    const cents = depositCents(deposit);
    const candidates = readings.map((checks) => ({ check_deposit_ids: checks.map((c) => c.id), invoice_number: checks.map((c) => c.invoice_number).join(', '), customer_id: checks[0].customer_id, customer_name: checks[0].customer_name, check_number: checks.find((c) => c.check_number)?.check_number || null, received_date: toDay(checks[0].received_date), amount_due_cents: cents }));
    const rowId = await upsertOrphanRow(database, deposit, toDay(deposit.txn_date), cents, candidates, existing.find((r) => r.plaid_transaction_id === plaidId));
    if (!rowId) continue;
    checkIdsOf(candidates).forEach((id) => askedCheckIds.add(id));
    await closeDepositAlerts(database, [`check-deposit-orphan:${plaidId}`], 'The deposit fits a bill already marked paid by check');
    const notif = await raiseCheckAlert(raiseAlertFn, { action: `pick the check for a $${(cents / 100).toFixed(2)} deposit`, why: questionWhy(readings), subjectId: rowId, doneWhen: 'check_deposit_reviewed', dedupeKey: `check-deposit-ambiguous:${plaidId}`, tag: 'question', reopen: true });
    if (notif?.id) alerted += 1;
  }
  return { alerted, askedCheckIds };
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
  await closeDepositAlerts(database, depositAlertKeys(orphan.plaid_transaction_id), reason);
}

async function refreshOpenOrphans({ database, plan, openInvoicesFn, selfPayFn, raiseAlertFn, env, metaById, designatedAccountId }) {
  const openOrphans = await database('check_deposit_orphans as o').leftJoin('bank_transactions as bt', 'bt.id', 'o.bank_transaction_id').where({ 'o.status': 'open' }).select('o.id', 'o.plaid_transaction_id', 'o.amount_cents', 'o.txn_date', 'bt.id as bt_id', 'bt.status as bt_status', 'bt.direction', 'bt.account_type', 'bt.account_label', 'bt.plaid_account_id', 'bt.amount', 'bt.txn_date as bt_txn_date', 'bt.description', 'bt.original_description', 'bt.suggestion', 'bt.matched_expense_id', 'bt.matched_payout_id');
  const settledElsewhere = new Set([...plan.questions, ...plan.matches].map((entry) => depositId(entry.deposit)));
  for (const o of openOrphans) {
    if (settledElsewhere.has(o.plaid_transaction_id)) continue;
    if (plan.explained.has(o.plaid_transaction_id)) { await resolveStaleOrphan(database, o, 'A bill already marked paid by check covers this deposit'); continue; }
    const bankOk = o.bt_id && o.bt_status === 'unmatched' && !plan.claimedPlaidIds.has(o.plaid_transaction_id) && isMobileDepositCredit(withAccountMeta(o, metaById), env, designatedAccountId);
    if (!bankOk) { await resolveStaleOrphan(database, o, 'Bank deposit changed or already claimed'); continue; }
    const cents = Math.round(Number(o.amount) * 100);
    const { candidates, resolveFailed } = await buildOrphanCandidates(cents, { database, openInvoicesFn, selfPayFn });
    if (!candidates.length) {
      if (resolveFailed) logger.warn(`[check-deposits] payer resolve failed while refreshing orphan ${o.id} — keeping open for retry`);
      else await resolveStaleOrphan(database, o, 'No open invoice candidates remain');
      continue;
    }
    await database('check_deposit_orphans').where({ id: o.id, status: 'open' }).update({ amount_cents: cents, txn_date: toDay(o.bt_txn_date) || toDay(o.txn_date), candidates: JSON.stringify(candidates), updated_at: database.fn.now() });
    await closeDepositAlerts(database, [`check-deposit-ambiguous:${o.plaid_transaction_id}`], 'No waiting check fits this deposit now');
    await alertOrphan(raiseAlertFn, o.id, o.plaid_transaction_id, cents);
  }
}

async function upsertOrphanRow(database, dep, depDate, cents, candidates, prev) {
  const payload = { bank_transaction_id: dep.id, txn_date: depDate, amount_cents: cents, account_label: dep.account_label || null, description: dep.description || null, status: 'open', candidates: JSON.stringify(candidates) };
  if (prev) {
    const n = await database('check_deposit_orphans').where({ id: prev.id, status: prev.status }).update({ ...payload, resolved_at: null, resolved_by_tech_id: null, updated_at: database.fn.now() });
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

async function alertUnseenChecks({ database, today, raiseAlertFn, askedCheckIds }) {
  const pending = await database('check_deposits as cd').leftJoin('customers as c', 'c.id', 'cd.customer_id').where({ 'cd.status': 'received' }).whereNull('cd.not_deposited_alerted_at').where('cd.received_date', '>=', shiftEtDay(today, -WINDOWS.unseenMaxAge)).select('cd.id', 'cd.amount_cents', 'cd.check_number', 'cd.received_date', 'c.first_name', 'c.last_name');
  let alerted = 0;
  for (const chk of pending) {
    // The open "which check is this?" question already covers it.
    if (askedCheckIds.has(String(chk.id)) || !hasElapsedBusinessDays(chk.received_date, today, WINDOWS.unseenBizDays)) continue;
    const amtText = `$${(Number(chk.amount_cents) / 100).toFixed(2)}`;
    const name = plainName([chk.first_name, chk.last_name].filter(Boolean).join(' '));
    const notif = await raiseCheckAlert(raiseAlertFn, { action: `check ${amtText} deposit status`, why: `${name ? `${name}'s` : 'This'} ${amtText} check has not shown up in Capital One after five business days.`, subjectId: chk.id, doneWhen: 'check_deposited', dedupeKey: `check-not-deposited:${chk.id}`, detail: chk.check_number ? `Check #${chk.check_number} logged on ${toDay(chk.received_date)}.` : `Check logged on ${toDay(chk.received_date)}.`, tag: 'not-deposited' });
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
  const account = await liveDepositAccount(cfg.database, env, now);
  if (!account) {
    logger.warn('[check-deposits] skipping reconciliation: designated Capital One checking account missing, ambiguous, inactive, or stale');
    return { matched: 0, receiptsQueued: 0, ambiguousAlerts: 0, orphansCreated: 0, notDepositedAlerts: 0, returnAlerts: 0 };
  }
  const { metaById, designatedAccountId } = account;
  const { database, raiseAlertFn, openInvoicesFn, selfPayFn } = cfg;
  const plan = await loadDepositPlan(database, { env, watchFrom: effectiveWatchFrom, today, ...account });
  let matched = 0; let receiptsQueued = 0;
  for (const { deposit, checks } of plan.matches) {
    const out = await applyMatchedDeposit({ deposit, checkIds: checks.map((c) => c.id), database, mode, enqueueFn: cfg.enqueueFn, scheduleDrainFn: cfg.scheduleDrainFn, resolvePayerFn: cfg.resolvePayerFn, nowMs: now, watchFrom: effectiveWatchFrom, env });
    if (out.committed) { matched += 1; receiptsQueued += out.queuedCount; }
  }
  const { alerted: ambiguousAlerts, askedCheckIds } = await askWhichCheck(plan.questions, { database, raiseAlertFn });
  await refreshOpenOrphans({ database, plan, openInvoicesFn, selfPayFn, raiseAlertFn, env, metaById, designatedAccountId });
  const spokenFor = new Set([...plan.explained, ...[...plan.matches, ...plan.questions].map((entry) => depositId(entry.deposit))]);
  const unmatchedDeposits = plan.deposits.filter((d) => !bankRowHasCompetingClaim(d) && !spokenFor.has(depositId(d)));
  const orphansCreated = await createOrphanDeposits(unmatchedDeposits, { database, today, watchFrom: effectiveWatchFrom, raiseAlertFn, openInvoicesFn, selfPayFn });
  const notDepositedAlerts = await alertUnseenChecks({ database, today, raiseAlertFn, askedCheckIds });
  const returnAlerts = await alertPossibleReturnedChecks({ database, today, watchFrom: effectiveWatchFrom, raiseAlertFn, env, metaById, designatedAccountId });
  return { matched, receiptsQueued, ambiguousAlerts, orphansCreated, notDepositedAlerts, returnAlerts };
}
// A person answered "which check is this?" on the Invoices page. False = the card, deposit or a check changed since the page loaded.
// Never a receipt, like the other hand-settled deposit cards.
async function matchDepositByPerson({ deposit, checkIds, techId, now = Date.now(), env = process.env, ...opts }) {
  const cfg = { ...DEFAULT_DEPS, ...opts };
  const out = await applyMatchedDeposit({ deposit, checkIds, byPerson: true, techId, database: cfg.database, mode: 'off', nowMs: now, watchFrom: cfg.watchFrom || watchStartDate(env), env });
  return out.committed;
}
function btMatchesOrphanBasics(bt, orphan, amountCents) {
  if (!bt || bt.status !== 'unmatched' || bt.direction !== 'credit' || Math.round(Number(bt.amount || 0) * 100) !== amountCents) return false;
  return Boolean(bt.plaid_transaction_id && orphan?.plaid_transaction_id && String(bt.plaid_transaction_id) === String(orphan.plaid_transaction_id));
}
async function validateBankDepositForManualOrphan(conn, orphan, bt, amountCents, { env = process.env, nowMs = Date.now(), allowDuplicateCheck = false } = {}) {
  if (!btMatchesOrphanBasics(bt, orphan, amountCents)) return { ok: false, reason: 'This bank deposit changed or was already claimed — refresh the page' };
  const depDate = toDay(bt.txn_date) || toDay(orphan.txn_date);
  const [accounts, claimedIds, waiting, unrecorded] = await Promise.all([
    loadPlaidBankAccounts(conn), loadClaimedPlaidIds(conn), loadWaitingChecks(conn),
    allowDuplicateCheck ? [] : loadUnrecordedCheckPayments(conn, shiftEtDay(depDate, -MARKED_PAID_WINDOW.after)),
  ]);
  const designated = resolveDesignatedDepositAccount(accounts, env);
  if (!designated || !designatedDepositSyncFresh(designated, nowMs)) return { ok: false, reason: 'Capital One checking feed is unavailable, ambiguous, or stale — wait for sync before matching' };
  const metaById = new Map(accounts.map((a) => [String(a.account_id), a]));
  const bankRow = { ...withAccountMeta(bt, metaById), suggestion: parseMeta(bt.suggestion) };
  if (!isMobileDepositCredit(bankRow, env, String(designated.account_id)) || claimedIds.has(bt.plaid_transaction_id)) return { ok: false, reason: 'This bank deposit changed or was already claimed — refresh the page' };
  // The matcher's own readings: one check of this amount, or several of one customer that add up to it.
  const deposit = { amount: bt.amount, txn_date: depDate };
  if (readingsFor(deposit, withWindows(waiting)).length) return { ok: false, reason: 'A pending paper check for this amount is already awaiting Capital One match — wait for reconciliation first' };
  if (unrecorded.length && readingsFor(deposit, withWindows([...waiting, ...unrecorded])).length) return { ok: false, duplicateWarning: 'A recent check payment for this amount was already recorded directly' };
  return { ok: true, depDate };
}
module.exports = { DEFAULT_WATCH_FROM, isDesignatedDepositAccount, bankRowHasCompetingClaim, loadClaimedPlaidIds, validateBankDepositForManualOrphan, isMobileDepositCredit, isPossibleReturnedCheckDebit, hasElapsedBusinessDays, computeDepositScanFloor, reconcileCheckDeposits, matchDepositByPerson, cardOffers, depositAlertKeys };
