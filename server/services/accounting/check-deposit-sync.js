'use strict';
const { SYSTEM_CODES, dollarsToCents, dateCellText } = require('./coa-seed');
const rules = require('./posting-rules');
const INVALIDATING_CHECK_BANK_KEYS = ['plaidModified', 'plaidRemoved', 'plaidDismissed', 'personal'];

function parseMeta(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return {}; }
}
function checkDepositBankEvidenceValid(row, depositDate, amountCents, checkDepositId = null) {
  if (!row.bt_id || row.bt_direction !== 'credit' || Math.round(Number(row.bt_amount || 0) * 100) !== amountCents) return false;
  if (dateCellText(row.bt_txn_date) !== depositDate || String(row.bt_status || '').toLowerCase() !== 'ignored') return false;
  const sug = parseMeta(row.bt_suggestion);
  if (INVALIDATING_CHECK_BANK_KEYS.some((k) => Boolean(sug[k]))) return false;
  return Boolean(sug.checkDepositId) && (!checkDepositId || String(sug.checkDepositId) === String(checkDepositId));
}
async function checkDepositUndepositedBacked(conn, checkDepositId, amountCents, previewMap = null) {
  const [links, pays] = await Promise.all([
    conn('check_deposit_invoices').where({ check_deposit_id: checkDepositId }).select('invoice_id', 'amount_cents'),
    conn('payments').whereIn('status', ['paid', 'refunded', 'disputed']).whereRaw("metadata::jsonb ->> 'check_deposit_id' = ?", [String(checkDepositId)]).select('id', 'amount', 'metadata'),
  ]);
  if (!links.length || pays.length !== links.length) return false;
  const byInv = new Map(pays.map((p) => [String(parseMeta(p.metadata).invoice_id || ''), p]));
  if (links.some((l) => { const p = byInv.get(String(l.invoice_id)); return !p || dollarsToCents(p.amount) !== Math.trunc(Number(l.amount_cents) || 0); })) return false;
  const keys = pays.map((p) => `payment:${p.id}`);
  const posted = await conn('gl_journal_lines as l').join('gl_journal_entries as e', 'e.id', 'l.entry_id').join('gl_accounts as a', 'a.id', 'l.account_id')
    .where({ 'e.source_type': 'payment', 'e.status': 'posted', 'a.code': SYSTEM_CODES.UNDEPOSITED_FUNDS }).whereNull('e.reversed_by_entry_id').whereIn('e.idempotency_key', keys)
    .groupBy('e.idempotency_key').select('e.idempotency_key', conn.raw('COALESCE(SUM(l.debit_cents), 0)::bigint as debits'));
  const debitsByKey = new Map(posted.map((r) => [r.idempotency_key, Number(r.debits)]));
  if (previewMap) for (const k of keys) if (!debitsByKey.has(k) && previewMap.has(k)) debitsByKey.set(k, previewMap.get(k));
  return keys.every((k) => (debitsByKey.get(k) || 0) > 0) && [...debitsByKey.values()].reduce((a, b) => a + b, 0) === amountCents;
}
function applyEtDateWindow(w, dateCol, tsCols, from, to) {
  w.whereBetween(dateCol, [from, to]);
  for (const col of tsCols) w.orWhereRaw(`${col} IS NOT NULL AND DATE(${col} AT TIME ZONE 'America/New_York') BETWEEN ?::date AND ?::date`, [from, to]);
}
async function flagInvalidatedCheckDepositEntries(conn, from, to, ctx, bankCaps) {
  const cols = ['e.id as entry_id', 'e.source_id', 'cd.status as cd_status', 'cd.amount_cents', conn.raw('cd.deposit_txn_date::text as deposit_txn_date'), 'bt.id as bt_id', 'bt.direction as bt_direction', 'bt.amount as bt_amount', 'bt.status as bt_status', conn.raw('bt.txn_date::text as bt_txn_date'), ...(bankCaps?.hasSuggestionCol ? ['bt.suggestion as bt_suggestion'] : [])];
  const posted = await conn('gl_journal_entries as e').leftJoin('check_deposits as cd', conn.raw('cd.id::text = e.source_id')).leftJoin('bank_transactions as bt', 'bt.id', 'cd.bank_transaction_id')
    .where({ 'e.source_type': 'check_deposit', 'e.status': 'posted' }).whereNull('e.reversed_by_entry_id').where((w) => applyEtDateWindow(w, 'e.entry_date', ['bt.updated_at', 'cd.updated_at'], from, to)).select(...cols);
  const previewMap = ctx.dryRun ? ctx.caches?.previewUndepositedDebits : null;
  for (const row of posted) {
    const amt = Math.trunc(Number(row.amount_cents) || 0);
    if (row.cd_status === 'deposited' && checkDepositBankEvidenceValid(row, dateCellText(row.deposit_txn_date), amt, row.source_id) && (await checkDepositUndepositedBacked(conn, row.source_id, amt, previewMap))) continue;
    ctx.stats.check_deposits.needs_review.push({ entry_id: row.entry_id, check_deposit_id: row.source_id, reason: 'bank_evidence_invalidated' });
    ctx.stats.check_deposits.errors.push(`Check deposit ${row.source_id} GL transfer ${row.entry_id} lost valid bank or payment evidence`);
    if (!ctx.dryRun) await require('../admin-alert-compose').raiseAdminAlert('payment', { area: 'Billing', action: 'review changed check deposit ledger entry', why: 'A posted bank deposit transfer lost matching Capital One or payment evidence and needs review.', severity: 'needs-you', link: '/admin/invoices', subject: { type: 'check', id: String(row.source_id) }, doneWhen: 'check_deposit_reviewed', who: 'person' }, { dedupeKey: `check-gl-invalidated:${row.source_id}`, bellDefault: true }).catch(() => {});
  }
}
function checkDepositQueryCols(conn, bankCaps) {
  return ['cd.id', 'cd.customer_id', 'cd.check_number', 'cd.amount_cents', 'cd.bank_transaction_id', conn.raw('cd.deposit_txn_date::text as deposit_txn_date'), 'c.first_name', 'c.last_name', 'c.email', 'c.phone', 'c.property_type', 'bt.id as bt_id', 'bt.direction as bt_direction', 'bt.amount as bt_amount', 'bt.status as bt_status', 'bt.account_label', conn.raw('bt.txn_date::text as bt_txn_date'), ...(bankCaps.hasSuggestionCol ? ['bt.suggestion as bt_suggestion'] : []), ...(bankCaps.hasPlaidCol ? ['bt.plaid_account_id'] : [])];
}
async function postLockedCheckTransfer(conn, row, entryInput, ctx, bankCaps, helpers) {
  if (ctx.dryRun) return helpers.postOrPreview(entryInput, ctx, 'check_deposits');
  return conn.transaction(async (trx) => {
    const cd = await trx('check_deposits').where({ id: row.id, status: 'deposited' }).forUpdate().first('id', 'amount_cents', 'bank_transaction_id', trx.raw('deposit_txn_date::text as deposit_txn_date'));
    const bt = cd?.bank_transaction_id ? await trx('bank_transactions').where({ id: cd.bank_transaction_id }).forUpdate().first('id as bt_id', 'direction as bt_direction', 'amount as bt_amount', 'status as bt_status', trx.raw('txn_date::text as bt_txn_date'), ...(bankCaps.hasSuggestionCol ? ['suggestion as bt_suggestion'] : [])) : null;
    const amt = Math.trunc(Number(cd?.amount_cents) || 0);
    if (!bt || !checkDepositBankEvidenceValid(bt, dateCellText(cd?.deposit_txn_date), amt, cd.id) || !(await checkDepositUndepositedBacked(trx, cd.id, amt))) {
      ctx.stats.check_deposits.skipped += 1; ctx.stats.check_deposits.needs_review.push({ check_deposit_id: row.id, reason: 'bank_or_payment_evidence_changed' }); return false;
    }
    return helpers.postOrPreview(entryInput, ctx, 'check_deposits', { connOverride: trx });
  });
}
async function processCheckDepositRow(conn, row, { ctx, plaidGlLookup, bankCaps, helpers, cutovers, previewMap }) {
  const depositDate = dateCellText(row.deposit_txn_date); const amountCents = Math.trunc(Number(row.amount_cents) || 0);
  if (helpers.isTestCustomerRow(row) || !depositDate || amountCents <= 0) return;
  const bankAcct = helpers.resolveBankTxnGlAccount(row, plaidGlLookup, SYSTEM_CODES.CHECKING_PRIMARY);
  const bankGlId = bankAcct.accountId || ctx.caches?.accountsByCode?.get(bankAcct.accountCode)?.id;
  const cutover = bankGlId ? cutovers.get(String(bankGlId).toLowerCase()) : null;
  if (cutover && depositDate <= cutover) { ctx.stats.check_deposits.skipped += 1; ctx.stats.check_deposits.needs_review.push({ check_deposit_id: row.id, reason: 'before_bank_reconciliation_cutover', cutover }); return; }
  if (!checkDepositBankEvidenceValid(row, depositDate, amountCents, row.id) || !(await checkDepositUndepositedBacked(conn, row.id, amountCents, previewMap))) {
    ctx.stats.check_deposits.skipped += 1; ctx.stats.check_deposits.needs_review.push({ check_deposit_id: row.id, reason: 'bank_or_payment_evidence_missing' }); return;
  }
  const entry = rules.buildCheckDepositTransferEntry({ checkDepositId: row.id, depositDate, amountCents, bankAccountId: bankAcct.accountId, bankAccountCode: bankAcct.accountCode, bankTransactionId: row.bank_transaction_id, reference: row.check_number ? `Check #${row.check_number}` : `Check ${String(row.id).slice(0, 8)}` });
  await postLockedCheckTransfer(conn, row, entry, ctx, bankCaps, helpers);
}
async function syncCheckDepositTransfers(conn, from, to, ctx, plaidGlLookup, bankCaps, helpers) {
  if (!(await conn.schema.hasTable('check_deposits')) || !bankCaps?.hasBankTxns) return;
  const [rows, cutovers] = await Promise.all([
    conn('check_deposits as cd').leftJoin('customers as c', 'c.id', 'cd.customer_id').leftJoin('bank_transactions as bt', 'bt.id', 'cd.bank_transaction_id').where({ 'cd.status': 'deposited' }).whereNotNull('cd.deposit_txn_date').where((w) => applyEtDateWindow(w, 'cd.deposit_txn_date', ['cd.deposited_at', 'cd.updated_at'], from, to)).select(...checkDepositQueryCols(conn, bankCaps)),
    typeof helpers.loadBankFlowCutovers === 'function' ? helpers.loadBankFlowCutovers(conn) : Promise.resolve(new Map()),
  ]);
  const previewMap = ctx.dryRun ? ctx.caches?.previewUndepositedDebits : null;
  for (const row of rows) await processCheckDepositRow(conn, row, { ctx, plaidGlLookup, bankCaps, helpers, cutovers, previewMap });
  await flagInvalidatedCheckDepositEntries(conn, from, to, ctx, bankCaps);
}
function recordPreviewUndepositedDebit(ctx, key, entryInput) {
  if (!key || entryInput?.sourceType !== 'payment') return;
  const uf = (entryInput.lines || []).filter((l) => l.accountCode === SYSTEM_CODES.UNDEPOSITED_FUNDS).reduce((s, l) => s + (Number(l.debitCents) || 0), 0);
  if (uf > 0) (ctx.caches.previewUndepositedDebits ||= new Map()).set(key, uf);
}
module.exports = { checkDepositBankEvidenceValid, checkDepositUndepositedBacked, recordPreviewUndepositedDebit, syncCheckDepositTransfers };
