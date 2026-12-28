/**
 * Intelligence Bar — Banking & Cash Flow Tools
 * server/services/intelligence-bar/banking-tools.js
 *
 * Tools for the Banking page. Stripe balance, payout history,
 * cash flow analysis, fee tracking, reconciliation, and exports.
 */

const db = require('../../models/db');
const logger = require('../logger');
const StripeBanking = require('../stripe-banking');
const { etDateString, etMonthStart, etMonthEnd, etQuarterStart, etYearStart, addETDays, parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyString, diffDateOnlyDays } = require('../../utils/date-only');

const INSTANT_PAYOUT_FEE_RATE_US = 0.015;

// Money a customer paid us: a card is a 'charge', a bank payment a 'payment'. Refunds, payouts and Stripe's own fees are the other types.
const CUSTOMER_PAYMENT_TYPES = ['charge', 'payment'];
const cents = (n) => Math.round(n * 100) / 100;
const pctOf = (part, whole) => (whole > 0 ? cents((part / whole) * 100) : null);

const BANKING_TOOLS = [
  {
    name: 'get_stripe_balance',
    description: `Get current Stripe balance: available funds, pending funds, and next scheduled payout.
Use for: "what's our Stripe balance?", "how much is available?", "when's the next payout?"`,
    input_schema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'get_payout_history',
    description: `Get Stripe payout history by the day each reached the bank, with status, amounts and fees. The totals are every payout that was paid in the window (or the status asked for), also when the list is cut to the limit. Filter by days back, status, or limit.
Use for: "recent payouts", "show me last 10 payouts", "any failed payouts?", "payouts this month"`,
    input_schema: {
      type: 'object',
      properties: {
        days_back: { type: 'number', description: 'How many days back to look (default 30)' },
        status: { type: 'string', enum: ['paid', 'pending', 'in_transit', 'canceled', 'failed'], description: 'Filter by payout status' },
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
    },
  },
  {
    name: 'get_payout_details',
    description: `Get full details for a specific payout including all transactions (charges, refunds, fees). Find by payout ID or arrival date.
Use for: "show me the payout from April 10", "break down payout po_xxx", "what charges were in the last payout?"`,
    input_schema: {
      type: 'object',
      properties: {
        payout_id: { type: 'string', description: 'Local UUID or Stripe payout ID (po_xxx)' },
        date: { type: 'string', description: 'Find payout by arrival date (YYYY-MM-DD) — used if payout_id not provided' },
      },
    },
  },
  {
    name: 'get_cash_flow',
    description: `Get cash flow analysis: revenue in, expenses out, Stripe fees, payouts, and net cash flow. Daily breakdown + period totals.
Use for: "cash flow this month", "show me MTD cash flow", "revenue vs expenses last month", "where's the money going?"`,
    input_schema: {
      type: 'object',
      properties: {
        period: { type: 'string', enum: ['mtd', 'last_month', 'quarterly', 'ytd'], description: 'Reporting period (default mtd)' },
        start_date: { type: 'string', description: 'Custom start date YYYY-MM-DD (overrides period)' },
        end_date: { type: 'string', description: 'Custom end date YYYY-MM-DD (overrides period)' },
      },
    },
  },
  {
    name: 'get_fee_analysis',
    description: `Analyze Stripe processing fees: total fees, effective rate, fee breakdown by transaction type, average fee per charge. total_fees is every fee, as Cash flow shows; volume and rates are customer payments only, never refunds or payouts.
Use for: "how much are we paying in Stripe fees?", "what's our effective processing rate?", "fee breakdown this month"`,
    input_schema: {
      type: 'object',
      properties: {
        days_back: { type: 'number', description: 'How many days back to analyze (default 30)' },
      },
    },
  },
  {
    name: 'request_instant_payout',
    description: `Request an instant payout from Stripe to the linked bank account. US Instant Payouts have a ~1.5% fee. THIS IS A WRITE OPERATION — confirm the amount with the operator before executing.
Use for: "instant payout", "send $500 to bank now", "emergency payout"`,
    input_schema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Amount in dollars to pay out instantly' },
        idempotency_key: { type: 'string', description: 'Stable per-confirmation idempotency key' },
      },
      required: ['amount'],
    },
  },
  {
    name: 'request_standard_payout',
    description: `Request a standard manual payout from Stripe to the linked bank account. This avoids the Instant Payout fee and uses Stripe's standard bank payout timing. THIS IS A WRITE OPERATION — confirm the amount with the operator before executing.
Use for: "standard payout", "send money to the bank without instant fees", "transfer available Stripe balance without the instant fee"`,
    input_schema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Amount in dollars to pay out on Stripe standard timing' },
        idempotency_key: { type: 'string', description: 'Stable per-confirmation idempotency key' },
      },
      required: ['amount'],
    },
  },
  {
    name: 'list_pending_payouts',
    description: `List Stripe payouts still pending (not yet in transit or paid) — the only payouts eligible to be cancelled. Read live from Stripe (id, amount, currency, arrival date, method, status), not the local sync table, so status is current.
Use for: "what payouts can I cancel?", "show pending payouts", "is any payout still pending?"`,
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max results (default 20, max 100)' },
      },
    },
  },
  {
    name: 'cancel_pending_payout',
    description: `Cancel a Stripe payout while it is still pending. Stripe only allows cancelling a payout whose status is 'pending' — one that is already in_transit, paid, failed, or canceled cannot be cancelled, and an INSTANT payout can never be cancelled (it settles within minutes). THIS IS A WRITE OPERATION — confirm the payout id and amount with the operator before executing.
Use for: "cancel that payout", "stop the pending payout before it goes out", "cancel po_xxx"`,
    input_schema: {
      type: 'object',
      properties: {
        payout_id: { type: 'string', description: 'Stripe payout ID (po_xxx) to cancel' },
        idempotency_key: { type: 'string', description: 'Stable per-confirmation idempotency key' },
      },
      required: ['payout_id'],
    },
    _sideEffects: true,
  },
  {
    name: 'get_unreconciled_payouts',
    description: `Get payouts that haven't been reconciled against bank statements. Shows expected amounts, arrival dates, and reconciliation status.
Use for: "unreconciled payouts", "what needs reconciling?", "bank reconciliation status"`,
    input_schema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max results (default 20)' },
      },
    },
  },
  {
    name: 'export_payouts',
    description: `Export payout data as OFX (for Capital One / QuickBooks) or CSV. Returns download content.
Use for: "export payouts for QuickBooks", "download payout CSV", "OFX export for this month"`,
    input_schema: {
      type: 'object',
      properties: {
        format: { type: 'string', enum: ['ofx', 'csv'], description: 'Export format (default csv)' },
        start_date: { type: 'string', description: 'Start date YYYY-MM-DD (default: 30 days ago)' },
        end_date: { type: 'string', description: 'End date YYYY-MM-DD (default: today)' },
      },
    },
  },
];

const BANKING_WRITE_TOOL_NAMES = new Set(['request_instant_payout', 'request_standard_payout', 'cancel_pending_payout']);
const BANKING_QUERY_TOOLS = BANKING_TOOLS.filter(t => !BANKING_WRITE_TOOL_NAMES.has(t.name));

function getValidPayoutAmount(input) {
  const amount = input?.amount;
  return typeof amount === 'number' && Number.isFinite(amount) && amount > 0 ? amount : null;
}

function getValidPayoutId(input) {
  const id = typeof input?.payout_id === 'string' ? input.payout_id.trim() : '';
  return id || null;
}

function getPayoutOptions(input) {
  const options = {};
  if (input?.idempotencyKey || input?.idempotency_key) {
    options.idempotencyKey = input.idempotencyKey || input.idempotency_key;
  }
  if (input?.requestedBy) {
    options.requestedBy = input.requestedBy;
  }
  return options;
}


// ─── EXECUTION ──────────────────────────────────────────────────

async function executeBankingTool(toolName, input, context = {}) {
  try {
    switch (toolName) {
      case 'get_stripe_balance': return await getStripeBalance();
      case 'get_payout_history': return await getPayoutHistory(input);
      case 'get_payout_details': return await getPayoutDetailsHandler(input);
      case 'get_cash_flow': return await getCashFlowHandler(input);
      case 'get_fee_analysis': return await getFeeAnalysis(input);
      case 'request_instant_payout': return await requestInstantPayout(input, context);
      case 'request_standard_payout': return await requestStandardPayout(input, context);
      case 'list_pending_payouts': return await getListPendingPayouts(input);
      case 'cancel_pending_payout': return await cancelPendingPayoutTool(input, context);
      case 'get_unreconciled_payouts': return await getUnreconciledPayouts(input);
      case 'export_payouts': return await exportPayouts(input);
      default: return { error: `Unknown banking tool: ${toolName}` };
    }
  } catch (err) {
    logger.error(`[intelligence-bar:banking] Tool ${toolName} failed:`, err);
    return { error: err.message };
  }
}


// ─── IMPLEMENTATIONS ────────────────────────────────────────────

async function getStripeBalance() {
  try {
    const balance = await StripeBanking.getBalance();
    return balance;
  } catch (err) {
    return { error: `Could not fetch Stripe balance: ${err.message}` };
  }
}


async function getPayoutHistory(input) {
  const { days_back = 30, status, limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 20, 100);
  // A payout belongs to the day it arrives, as on the Banking page. Stripe stores that day as midnight UTC.
  const inWindow = () => db('stripe_payouts')
    .whereRaw('DATE(arrival_date) >= ?::date', [etDateString(addETDays(new Date(), -days_back))]);

  try {
    const [payouts, totals] = await Promise.all([
      inWindow().modify((q) => { if (status) q.where('status', status); }).orderBy('arrival_date', 'desc').limit(limit),
      inWindow().where('status', status || 'paid')
        .select(db.raw('COUNT(*) as count, COALESCE(SUM(amount), 0) as amount, COALESCE(SUM(fee_total), 0) as fees')).first(),
    ]);

    return {
      payouts: payouts.map(p => ({
        id: p.id,
        stripe_payout_id: p.stripe_payout_id,
        amount: parseFloat(p.amount || 0),
        fee_total: parseFloat(p.fee_total || 0),
        status: p.status,
        arrival_date: dateOnlyString(p.arrival_date),
        method: p.method,
        transaction_count: p.transaction_count || 0,
        bank_name: p.bank_name,
        bank_last_four: p.bank_last_four,
        reconciled: p.reconciled,
      })),
      shown: payouts.length,
      totals: { status: status || 'paid', count: parseInt(totals.count), amount: parseFloat(totals.amount), fees: parseFloat(totals.fees) },
    };
  } catch (err) {
    return { error: `Could not fetch payout history: ${err.message}` };
  }
}


async function getPayoutDetailsHandler(input) {
  const { payout_id, date } = input;

  try {
    if (payout_id) {
      return await StripeBanking.getPayoutDetails(payout_id);
    }

    if (date) {
      // Find payout by arrival date
      const payout = await db('stripe_payouts')
        .whereRaw("DATE(arrival_date) = ?", [date])
        .orderBy('amount', 'desc')
        .first();

      if (!payout) return { error: `No payout found for date ${date}` };
      return await StripeBanking.getPayoutDetails(payout.id);
    }

    // Default: get the most recent payout
    const latest = await db('stripe_payouts')
      .orderBy('arrival_date', 'desc')
      .first();

    if (!latest) return { error: 'No payouts found. Run a sync first.' };
    return await StripeBanking.getPayoutDetails(latest.id);
  } catch (err) {
    return { error: `Could not fetch payout details: ${err.message}` };
  }
}


async function getCashFlowHandler(input) {
  const { period = 'mtd', start_date, end_date } = input;

  let startDate, endDate;
  const now = new Date();
  const today = etDateString(now);

  // Custom dates override period
  if (start_date && end_date) {
    startDate = start_date;
    endDate = end_date;
  } else {
    switch (period) {
      case 'mtd':
        startDate = etMonthStart(now); endDate = today; break;
      case 'last_month':
        startDate = etMonthStart(now, -1); endDate = etMonthEnd(now, -1); break;
      case 'quarterly':
        startDate = etQuarterStart(now); endDate = today; break;
      case 'ytd':
        startDate = etYearStart(now); endDate = today; break;
      default:
        startDate = etMonthStart(now); endDate = today;
    }
  }

  try {
    return await StripeBanking.getCashFlow(startDate, endDate);
  } catch (err) {
    return { error: `Cash flow analysis failed: ${err.message}` };
  }
}


async function getFeeAnalysis(input) {
  const { days_back = 30 } = input;
  const cutoff = parseETDateTime(`${etDateString(addETDays(new Date(), -days_back))}T00:00`);

  try {
    const rows = await db('stripe_payout_transactions')
      .where('created_at_stripe', '>=', cutoff)
      .groupByRaw("COALESCE(type, 'other')")
      .select(db.raw(`COALESCE(type, 'other') as type, COUNT(*) as count, COALESCE(SUM(amount), 0) as amount,
        COALESCE(SUM(fee), 0) as fees, COALESCE(SUM(net), 0) as net`));

    if (rows.length === 0) {
      return { note: 'No transaction data found. You may need to sync payouts first.', total_fees: null };
    }

    const types = rows.map((r) => ({ type: r.type, count: parseInt(r.count), amount: parseFloat(r.amount), fees: parseFloat(r.fees), net: parseFloat(r.net) }));
    const add = (list, key) => list.reduce((sum, row) => sum + row[key], 0);
    const paid = types.filter(({ type }) => CUSTOMER_PAYMENT_TYPES.includes(type));
    const charge = types.find(({ type }) => type === 'charge') || { count: 0, amount: 0, fees: 0 };

    return {
      period_days: days_back,
      total_volume: cents(add(paid, 'amount')),
      total_fees: cents(add(types, 'fees')),
      payment_fees: cents(add(paid, 'fees')),
      total_net: cents(add(paid, 'net')),
      effective_rate_pct: pctOf(add(paid, 'fees'), add(paid, 'amount')),
      charge_effective_rate_pct: pctOf(charge.fees, charge.amount),
      avg_fee_per_charge: charge.count ? cents(charge.fees / charge.count) : null,
      transaction_count: add(paid, 'count'),
      charge_count: charge.count,
      fee_breakdown: types.map(({ type, count, amount, fees }) => ({
        type, count, amount: cents(amount), fees: cents(fees),
        effective_rate: CUSTOMER_PAYMENT_TYPES.includes(type) ? pctOf(fees, amount) : null,
      })).sort((a, b) => b.fees - a.fees),
    };
  } catch (err) {
    return { error: `Fee analysis failed: ${err.message}` };
  }
}


// Payouts move real money: refuse unless the caller carries a server-derived
// confirmed context (cf. runSeoPipeline in seo-tools). Only /execute attaches
// it, after its own confirmed + idempotency + admin checks — the model loop
// never does, so these executors are inert even if a future caller wires
// executeBankingTool somewhere new.
function payoutNotConfirmed(context) {
  if (context?.confirmed === true) return null;
  return { error: 'Explicit confirmation is required to request a payout. Use the confirmed action endpoint.' };
}

async function requestInstantPayout(input, context) {
  const refused = payoutNotConfirmed(context);
  if (refused) return refused;

  const amount = getValidPayoutAmount(input);

  if (amount == null) {
    return { error: 'Amount must be a positive number.' };
  }

  // Estimate US Dashboard Instant Payout fee from Stripe's published rate.
  const estimatedFee = Math.round(amount * INSTANT_PAYOUT_FEE_RATE_US * 100) / 100;
  const netAmount = Math.round((amount - estimatedFee) * 100) / 100;

  try {
    const options = getPayoutOptions(input);
    const result = Object.keys(options).length
      ? await StripeBanking.createInstantPayout(amount, options)
      : await StripeBanking.createInstantPayout(amount);
    return {
      ...result,
      estimated_fee: estimatedFee,
      net_after_fee: netAmount,
      note: `Instant payout of $${amount.toFixed(2)} requested. Estimated fee: $${estimatedFee.toFixed(2)} (~1.5%). Funds should arrive within minutes.`,
    };
  } catch (err) {
    return { error: `Instant payout failed: ${err.message}` };
  }
}

async function requestStandardPayout(input, context) {
  const refused = payoutNotConfirmed(context);
  if (refused) return refused;

  const amount = getValidPayoutAmount(input);

  if (amount == null) {
    return { error: 'Amount must be a positive number.' };
  }

  try {
    const options = getPayoutOptions(input);
    const result = Object.keys(options).length
      ? await StripeBanking.createStandardPayout(amount, options)
      : await StripeBanking.createStandardPayout(amount);
    return {
      ...result,
      estimated_fee: 0,
      net_after_fee: Math.round(amount * 100) / 100,
      note: `Standard payout of $${amount.toFixed(2)} requested. No Instant Payout fee was added; arrival follows Stripe's standard payout timing.`,
    };
  } catch (err) {
    return { error: `Standard payout failed: ${err.message}` };
  }
}


async function getListPendingPayouts(input) {
  const { limit } = input || {};
  try {
    return await StripeBanking.listPendingPayouts(limit);
  } catch (err) {
    return { error: `Could not list pending payouts: ${err.message}` };
  }
}

async function cancelPendingPayoutTool(input, context) {
  const refused = payoutNotConfirmed(context);
  if (refused) return refused;

  const payoutId = getValidPayoutId(input);
  if (!payoutId) {
    return { error: 'A Stripe payout id is required.' };
  }

  try {
    const options = getPayoutOptions(input);
    const result = await StripeBanking.cancelPayout(payoutId, options);
    return {
      ...result,
      note: result.already_canceled
        ? `Payout ${result.payout_id} was already cancelled (status: ${result.status}); nothing further was done.`
        : `Payout ${result.payout_id} cancelled (status: ${result.status}).`,
    };
  } catch (err) {
    return { error: err.message };
  }
}

async function getUnreconciledPayouts(input) {
  const { limit: rawLimit } = input;
  const limit = Math.min(rawLimit || 20, 100);
  const waiting = () => db('stripe_payouts').where({ reconciled: false, status: 'paid' });

  try {
    const [payouts, totals, reconciled] = await Promise.all([
      waiting().orderBy('arrival_date', 'desc').limit(limit),
      waiting().select(db.raw('COUNT(*) as count, COALESCE(SUM(amount), 0) as amount')).first(),
      db('stripe_payouts').where('reconciled', true).count('* as count').first(),
    ]);

    return {
      unreconciled: payouts.map(p => ({
        id: p.id,
        stripe_payout_id: p.stripe_payout_id,
        amount: parseFloat(p.amount || 0),
        arrival_date: dateOnlyString(p.arrival_date),
        method: p.method,
        transaction_count: p.transaction_count || 0,
        fee_total: parseFloat(p.fee_total || 0),
        bank_name: p.bank_name,
        days_since_arrival: diffDateOnlyDays(p.arrival_date, etDateString()),
      })),
      shown: payouts.length,
      total: parseInt(totals.count),
      total_unreconciled_amount: parseFloat(totals.amount),
      reconciled_count: parseInt(reconciled.count),
    };
  } catch (err) {
    return { error: `Could not fetch unreconciled payouts: ${err.message}` };
  }
}


async function exportPayouts(input) {
  const { format = 'csv', start_date, end_date } = input;

  const now = new Date();
  const endDate = end_date || etDateString(now);
  const startDate = start_date || etDateString(addETDays(now, -30));

  try {
    const result = await StripeBanking.generateExport(format, startDate, endDate);
    return {
      format: format,
      filename: result.filename,
      content_type: result.content_type,
      payout_count: result.payout_count,
      total_amount: result.total_amount,
      period: { start: startDate, end: endDate },
      content_preview: result.content.substring(0, 500),
      note: `Export generated: ${result.filename} (${result.payout_count} payouts, $${(result.total_amount || 0).toFixed(2)} total)`,
    };
  } catch (err) {
    return { error: `Export failed: ${err.message}` };
  }
}


module.exports = { BANKING_TOOLS, BANKING_QUERY_TOOLS, executeBankingTool };
