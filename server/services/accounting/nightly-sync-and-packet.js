/**
 * Nightly GL subledger sync (45-day rolling window) + monthly close packet
 * builder & exception bell (all $0.00/mo pure SQL, zero new gates, zero auto
 * classification of unreviewed bank transactions).
 */
const db = require('../../models/db');
const { accountingGlLive } = require('../../config/feature-gates');
const { etDateString, addETDays } = require('../../utils/datetime-et');
const { SYSTEM_CODES } = require('./coa-seed');
const syncBridge = require('./sync-bridge');
const statements = require('./statements');
const plaidReconcile = require('./plaid-reconcile');
const { getLedgerGaps, collectLedgerGapExceptions } = require('./ledger-gaps');
const { raiseAdminAlert } = require('../admin-alert-compose');

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function monthRange(month) {
  if (!MONTH_RE.test(String(month || ''))) {
    throw new Error('month must be YYYY-MM');
  }
  const [y, m] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, '0');
  return {
    month: `${y}-${mm}`,
    from: `${y}-${mm}-01`,
    to: `${y}-${mm}-${String(lastDay).padStart(2, '0')}`,
  };
}

function previousMonthRange(now = new Date()) {
  const today = etDateString(now);
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const prevYear = m === 1 ? y - 1 : y;
  const prevMonth = m === 1 ? 12 : m - 1;
  return monthRange(`${prevYear}-${String(prevMonth).padStart(2, '0')}`);
}

function monthLabel(month) {
  const [y, m] = month.split('-');
  return `${MONTH_NAMES[Number(m) - 1]} ${y}`;
}

async function countUnreviewedBankTxns(conn, { from, to }) {
  const hasTable = await conn.schema.hasTable('bank_transactions');
  if (!hasTable) return 0;
  const row = await conn('bank_transactions')
    .where('status', 'unmatched')
    .whereRaw("coalesce(suggestion->>'later','') <> 'true'")
    .whereRaw("coalesce(suggestion->>'income','') <> 'true'")
    .whereRaw("coalesce(suggestion->>'decision','') NOT IN ('later', 'income')")
    .where('txn_date', '>=', from)
    .where('txn_date', '<=', to)
    .count('* as n')
    .first();
  return Number(row?.n || 0);
}

function extractStripeClearing(trialBalance) {
  const rows = Array.isArray(trialBalance?.rows) ? trialBalance.rows : [];
  const row = rows.find((r) => String(r.code) === SYSTEM_CODES.STRIPE_CLEARING);
  if (!row) return { code: SYSTEM_CODES.STRIPE_CLEARING, balanceCents: 0, cleared: true };
  const balanceCents = Number(row.debit_balance_cents || 0) - Number(row.credit_balance_cents || 0);
  return { code: SYSTEM_CODES.STRIPE_CLEARING, balanceCents, cleared: balanceCents === 0 };
}

function collectArIntegrityExceptions(arIntegrity) {
  const out = [];
  if (arIntegrity?.unavailable) {
    out.push('Accounts Receivable integrity check failed — verify negative customer A/R and overpaid invoices manually before close');
    return out;
  }
  const negAr = Array.isArray(arIntegrity?.negative_customer_ar) ? arIntegrity.negative_customer_ar : [];
  if (negAr.length > 0) {
    const totalNegCents = negAr.reduce((s, r) => s + Math.abs(Number(r.balance_cents || 0)), 0);
    const noun = negAr.length === 1 ? 'customer shows' : 'customers show';
    out.push(`${negAr.length} ${noun} negative Accounts Receivable totaling -$${(totalNegCents / 100).toFixed(2)}`);
  }
  const overpaid = Array.isArray(arIntegrity?.overpaid_invoices) ? arIntegrity.overpaid_invoices : [];
  if (overpaid.length > 0) {
    const totalOverCents = overpaid.reduce((s, r) => s + Number(r.overpayment_cents || 0), 0);
    const noun = overpaid.length === 1 ? 'invoice has' : 'invoices have';
    out.push(`${overpaid.length} ${noun} receipts exceeding billed total by $${(totalOverCents / 100).toFixed(2)}`);
  }
  return out;
}

// The month's own bank check covers every linked account. Today's balance would also count money still on its way.
function collectLiveBalanceExceptions(plaidReconciliation, ledgerGaps) {
  const monthChecked = new Set((ledgerGaps?.accounts || []).map((a) => a.code));
  return (plaidReconciliation?.accounts || [])
    .filter((a) => a.plaid_balance_cents != null && a.drift_cents !== 0 && !monthChecked.has(a.code))
    .map((a) => (a.partial_feed
      ? `${a.name} (${a.code}) cannot be compared with the bank: its bank account is not linked`
      : `${a.name} (${a.code}) differs from live Plaid balance by $${(Math.abs(a.drift_cents) / 100).toFixed(2)}`));
}

function collectCloseExceptions({ ledgerGaps, unreviewedBankCount, salesTax, plaidReconciliation = null, arIntegrity = null }) {
  const exceptions = collectLedgerGapExceptions(ledgerGaps);
  if (unreviewedBankCount > 0) {
    exceptions.push(`${unreviewedBankCount} bank transaction${unreviewedBankCount === 1 ? '' : 's'} still unreviewed in Tax Inbox`);
  }
  if (Number(salesTax?.ending_payable_cents ?? 0) < 0) {
    exceptions.push('Florida sales tax payable shows a negative ending balance');
  }
  exceptions.push(...collectLiveBalanceExceptions(plaidReconciliation, ledgerGaps));
  exceptions.push(...collectArIntegrityExceptions(arIntegrity));
  return exceptions;
}

/**
 * Sync the rolling 45-day subledger window (invoices, payments, Stripe payouts,
 * refunds, matched expenses, payroll) into the General Ledger. Respects
 * accountingGlLive() and never touches unreviewed bank_transactions.
 */
function collectSyncErrors(sync) {
  if (!sync || typeof sync !== 'object') return [];
  const errors = [];
  for (const [bucket, val] of Object.entries(sync)) {
    if (!val || !Array.isArray(val.errors)) continue;
    for (const item of val.errors) {
      errors.push(`${bucket}: ${item?.message || item?.idempotencyKey || 'posting error'}`);
    }
  }
  return errors;
}

async function runNightlyGlSync({ now = new Date(), days = 45, conn = db } = {}) {
  if (!accountingGlLive()) return { skipped: true, reason: 'gate_off' };
  const safeDays = Math.max(1, Math.min(365, Math.floor(Number(days) || 45)));
  const toDate = etDateString(now);
  const fromDate = etDateString(addETDays(now, -safeDays));
  const sync = await syncBridge.syncSubledgersToGl({
    fromDate,
    toDate,
    dryRun: false,
    actorId: null,
    conn,
  });
  const syncErrors = collectSyncErrors(sync);
  const shifted = Array.isArray(sync?.shifted_entries) ? sync.shifted_entries : [];
  if (shifted.length > 0) {
    const dedupeKey = `gl-sync-shifted:${toDate}`;
    try {
      await raiseAdminAlert('tax', {
        area: 'Billing',
        action: `review ${shifted.length} shifted GL entr${shifted.length === 1 ? 'y' : 'ies'}`,
        why: 'Late items hit a closed period and shifted into open books.',
        severity: 'fyi',
        link: '/admin/accounting?tab=journal',
        subject: { type: 'check', id: dedupeKey },
        doneWhen: 'shifted_gl_entries_reviewed',
        who: 'person',
      }, {
        dedupeKey,
        dedupeOpenOnly: false,
        bellDefault: true,
        fyiRow: true,
        conn,
        metadata: {
          ownerOnly: true,
          toDate,
          shiftedCount: shifted.length,
          shiftedEntries: shifted.slice(0, 20),
        },
      });
    } catch (alertErr) {
      if (!syncErrors.length) throw alertErr;
    }
  }
  if (syncErrors.length) {
    throw new Error(`Nightly GL sync failed with ${syncErrors.length} posting error(s): ${syncErrors.slice(0, 3).join('; ')}`);
  }
  return { skipped: false, fromDate, toDate, sync };
}

/**
 * Pure-SQL read: assemble accrual P&L, cash P&L, FL DR-15 sales tax summary,
 * Stripe Clearing check (1050), and unreviewed bank transaction count for one month.
 */
async function buildMonthlyClosePacket({ month = null, now = new Date(), conn = db } = {}) {
  const range = month ? monthRange(month) : previousMonthRange(now);
  const [pnlAccrual, pnlCash, salesTax, trialBalance, unreviewedBankCount, ledgerGaps, plaidReconciliation, arIntegrity] = await Promise.all([
    statements.getProfitAndLoss({ from: range.from, to: range.to, basis: 'accrual', conn }),
    statements.getProfitAndLoss({ from: range.from, to: range.to, basis: 'cash', conn }),
    statements.getSalesTaxLiabilitySummary({ from: range.from, to: range.to, conn }),
    statements.getTrialBalance({ asOf: range.to, conn }),
    countUnreviewedBankTxns(conn, range),
    getLedgerGaps({ from: range.from, to: range.to, now, conn }).catch(() => null),
    Promise.resolve(plaidReconcile.getPlaidReconciliationSnapshots({ conn })).catch(() => ({ as_of: null, accounts: [], unavailable: [] })),
    Promise.resolve(statements.getArIntegritySummary({ asOf: range.to, conn })).catch((err) => ({
      unavailable: true,
      error: err?.message || 'A/R integrity check failed',
      negative_customer_ar: [],
      overpaid_invoices: [],
    })),
  ]);
  const stripeClearing = extractStripeClearing(trialBalance);
  const currentMonth = etDateString(now).slice(0, 7);
  const includePlaidExceptions = range.month === previousMonthRange(now).month || range.month === currentMonth;
  const exceptions = collectCloseExceptions({
    ledgerGaps,
    unreviewedBankCount,
    salesTax,
    plaidReconciliation: includePlaidExceptions ? plaidReconciliation : null,
    arIntegrity,
  });
  return {
    month: range.month,
    from: range.from,
    to: range.to,
    generatedAt: now.toISOString(),
    pnlAccrual,
    pnlCash,
    salesTax,
    stripeClearing,
    unreviewedBankCount,
    ledgerGaps,
    plaidReconciliation,
    arIntegrity,
    exceptions,
  };
}

/**
 * Monthly 1st close packet sweep: build last month's packet and raise ONE
 * idempotent admin bell pointing to Reports.
 */
async function runMonthlyClosePacket({ month = null, now = new Date(), conn = db } = {}) {
  if (!accountingGlLive()) return { skipped: true, reason: 'gate_off' };
  const packet = await buildMonthlyClosePacket({ month, now, conn });
  const dedupeKey = `monthly-close-packet:${packet.month}`;
  const label = monthLabel(packet.month);
  const why = packet.exceptions.length
    ? `${packet.exceptions.length} close exception${packet.exceptions.length === 1 ? '' : 's'} to check before filing DR-15.`
    : 'Profit and loss, DR-15 sales tax, and Stripe clearing are ready on the Close page.';
  // Category 'tax' keeps the monthly close packet in KEEP_UNTIL_SETTLED_CATEGORIES so it never
  // silently expires via quiet-72h before DR-15 filing; area 'Billing' matches admin-alert-compose AREAS.
  const alert = await raiseAdminAlert('tax', {
    area: 'Billing',
    action: `review ${label} close packet`,
    why,
    severity: 'needs-you',
    link: `/admin/accounting?tab=close&month=${encodeURIComponent(packet.month)}`,
    subject: { type: 'check', id: dedupeKey },
    doneWhen: 'monthly_packet_reviewed',
    who: 'person',
  }, {
    dedupeKey,
    dedupeOpenOnly: false,
    bellDefault: true,
    conn,
    metadata: {
      ownerOnly: true,
      month: packet.month,
      unreviewedBankCount: packet.unreviewedBankCount,
      stripeClearingCents: packet.stripeClearing.balanceCents,
      exceptionCount: packet.exceptions.length,
    },
  });
  return { skipped: false, packet, alert };
}

module.exports = {
  runNightlyGlSync,
  buildMonthlyClosePacket,
  runMonthlyClosePacket,
  _private: { monthRange, previousMonthRange, monthLabel, extractStripeClearing, collectCloseExceptions },
};
