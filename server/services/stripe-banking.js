/**
 * Stripe Banking & Cash Flow Service
 * server/services/stripe-banking.js
 *
 * Syncs payouts from Stripe, provides cash flow analysis,
 * reconciliation tools, and manual payout support.
 */

const Stripe = require('stripe');
const stripeConfig = require('../config/stripe-config');
const db = require('../models/db');
const { paymentNetSql } = require('./customer-lifetime-revenue');
const logger = require('./logger');
const BankingExport = require('./banking-export');
const { ledgerInvoiceId, parseJson } = require('./payment-failed-allocation');

const INSTANT_PAYOUT_FEE_RATE_US = 0.015;
const PAYOUT_ATTEMPT_RETRY_WINDOW_MS = 23 * 60 * 60 * 1000;

// ═══════════════════════════════════════════════════════════════
// Lazy-init Stripe client — don't crash if key is missing
// ═══════════════════════════════════════════════════════════════
let _stripe;
function getStripe() {
  if (_stripe) return _stripe;
  if (!stripeConfig.secretKey) {
    logger.warn('[stripe-banking] STRIPE_SECRET_KEY not set — banking features disabled');
    return null;
  }
  _stripe = new Stripe(stripeConfig.secretKey, { apiVersion: stripeConfig.apiVersion });
  return _stripe;
}

function nonPiiActorId(value) {
  const actor = String(value || '').trim();
  if (!actor) return null;
  if (actor.includes('@') || /\s/.test(actor)) return 'admin';
  return actor.slice(0, 120);
}

function payoutAmountError() {
  const err = new Error('Payout amount must be a positive dollar amount with at most 2 decimal places');
  err.status = 400;
  return err;
}

function parsePayoutAmountCents(value) {
  const raw = String(value ?? '').trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    throw payoutAmountError();
  }

  const [dollarPart, centPart = ''] = raw.split('.');
  const amountCents = (Number(dollarPart) * 100) + Number(centPart.padEnd(2, '0'));
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw payoutAmountError();
  }
  return amountCents;
}

// ═══════════════════════════════════════════════════════════════
// GET BALANCE
// ═══════════════════════════════════════════════════════════════

/**
 * Retrieve current Stripe balance + next pending payout info.
 * Converts cents to dollars.
 */
async function getBalance() {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe not configured');

  try {
    const balance = await stripe.balance.retrieve();

    // Convert balance amounts from cents to dollars
    const available = balance.available.map(b => ({
      currency: b.currency,
      amount: b.amount / 100,
    }));
    const pending = balance.pending.map(b => ({
      currency: b.currency,
      amount: b.amount / 100,
    }));
    // `instant_available` is only populated for accounts with Instant Payouts
    // enabled and is a separate, typically-smaller bucket than `available`.
    const instantAvailable = (balance.instant_available || []).map(b => ({
      currency: b.currency,
      amount: b.amount / 100,
    }));

    // Get next active payout. Stripe's list filter accepts `pending`, but not
    // `in_transit`, so query pending directly and page through recent payouts
    // for in-transit rows.
    let nextPayout = null;
    try {
      const activePayouts = [];
      const seenPayoutIds = new Set();
      const addActivePayout = (p) => {
        if (!p || seenPayoutIds.has(p.id)) return;
        if (!['pending', 'in_transit'].includes(p.status)) return;
        seenPayoutIds.add(p.id);
        activePayouts.push(p);
      };

      const pendingPayouts = await stripe.payouts.list({ limit: 100, status: 'pending' });
      pendingPayouts.data.forEach(addActivePayout);

      let startingAfter = null;
      for (let page = 0; page < 5; page += 1) {
        const params = { limit: 100 };
        if (startingAfter) params.starting_after = startingAfter;
        const payouts = await stripe.payouts.list(params);
        payouts.data.forEach(addActivePayout);
        if (!payouts.has_more || !payouts.data.length) break;
        startingAfter = payouts.data[payouts.data.length - 1].id;
      }

      const p = activePayouts
        .sort((a, b) => (a.arrival_date || 0) - (b.arrival_date || 0))[0];
      if (p) {
        nextPayout = {
          id: p.id,
          amount: p.amount / 100,
          arrival_date: new Date(p.arrival_date * 1000).toISOString(),
          status: p.status,
          method: p.method,
        };
      }
    } catch (err) {
      logger.warn('[stripe-banking] Could not fetch next payout:', err.message);
    }

    // Payouts are USD only (createPayout sends currency 'usd' and its balance
    // guard sums only the USD buckets), so the totals the page shows in dollars
    // and offers as the payout limit are the USD buckets alone. Adding a CAD
    // bucket to them showed funds no payout could use. Other currencies stay,
    // unconverted, in the per-currency lists above.
    const usdTotal = (entries) => entries
      .filter(b => String(b.currency || '').toLowerCase() === 'usd')
      .reduce((cents, b) => cents + Number(b.amount || 0), 0) / 100;

    return {
      available,
      pending,
      instant_available: instantAvailable,
      total_available: usdTotal(balance.available),
      total_pending: usdTotal(balance.pending),
      total_instant_available: usdTotal(balance.instant_available || []),
      next_payout: nextPayout,
    };
  } catch (err) {
    logger.error('[stripe-banking] getBalance failed:', err.message);
    throw err;
  }
}


// ═══════════════════════════════════════════════════════════════
// SYNC PAYOUTS
// ═══════════════════════════════════════════════════════════════

/**
 * Fetch payouts from Stripe and upsert into stripe_payouts table.
 * Syncs balance transactions for each payout.
 * @param {number} limit — max payouts to fetch (default 50)
 */
async function syncPayouts(limit = 50) {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe not configured');

  try {
    // Watermark: only fetch payouts newer than what we've already seen.
    // (Stripe returns newest-first, so `starting_after` is the wrong tool here —
    // it walks backwards in time and skips new payouts forever.)
    let watermark = 0;
    try {
      const syncState = await db('stripe_sync_state')
        .where('sync_type', 'payouts')
        .first();
      if (syncState?.last_created_at) {
        watermark = Math.floor(new Date(syncState.last_created_at).getTime() / 1000);
      }
    } catch { /* table may not exist yet */ }

    let synced = 0;
    let lastPayoutId = null;
    let newestCreated = watermark;
    let hasMore = true;
    let startingAfter = null;
    const MAX_PAGES = 20; // Safety cap: 20 × limit payouts per sync run

    for (let pageIdx = 0; pageIdx < MAX_PAGES && hasMore; pageIdx++) {
      const listParams = { limit };
      if (watermark > 0) listParams.created = { gt: watermark };
      if (startingAfter) listParams.starting_after = startingAfter;

      const page = await stripe.payouts.list(listParams);
      hasMore = page.has_more;
      startingAfter = page.data.length ? page.data[page.data.length - 1].id : null;
      if (!page.data.length) break;

      for (const p of page.data) {
        lastPayoutId = p.id;
        if (p.created && p.created > newestCreated) newestCreated = p.created;

        const record = {
          stripe_payout_id: p.id,
          amount: p.amount / 100,
          currency: p.currency,
          status: p.status,
          arrival_date: p.arrival_date ? new Date(p.arrival_date * 1000).toISOString() : null,
          created_at_stripe: p.created ? new Date(p.created * 1000).toISOString() : null,
          method: p.method,
          type: p.type,
          description: p.description,
          failure_message: p.failure_message || null,
          bank_name: p.destination ? (typeof p.destination === 'object' ? p.destination.bank_name : null) : null,
          bank_last_four: p.destination ? (typeof p.destination === 'object' ? p.destination.last4 : null) : null,
          metadata: JSON.stringify(p.metadata || {}),
          synced_at: new Date().toISOString(),
        };

        // Atomic upsert — eliminates race between webhook and periodic sync.
        await db('stripe_payouts')
          .insert(record)
          .onConflict('stripe_payout_id')
          .merge();

        // Per-payout transaction listing ONLY works for automatic payouts —
        // Stripe rejects it for manual ones ("can only be filtered on
        // automatic transfers"), and every payout on this account is manual.
        // Manual-payout transactions arrive via syncBalanceTransactions.
        if (p.status === 'paid' && p.automatic === true) {
          try {
            await syncPayoutTransactions(p.id);
          } catch (err) {
            logger.warn(`[stripe-banking] Transaction sync failed for ${p.id}:`, err.message);
          }
        }

        synced++;
      }
    }

    // Persist watermark (highest `created` timestamp seen)
    if (newestCreated > watermark) {
      try {
        const existing = await db('stripe_sync_state')
          .where('sync_type', 'payouts')
          .first();

        const newestISO = new Date(newestCreated * 1000).toISOString();
        const patch = {
          last_sync_at: new Date().toISOString(),
          last_payout_id: lastPayoutId,
          last_created_at: newestISO,
          cursor: newestISO,
        };

        if (existing) {
          await db('stripe_sync_state').where('sync_type', 'payouts').update(patch);
        } else {
          await db('stripe_sync_state').insert({ sync_type: 'payouts', ...patch });
        }
      } catch (err) {
        logger.warn('[stripe-banking] Could not update sync state:', err.message);
      }
    }

    if (synced > 0) logger.info(`[stripe-banking] Synced ${synced} payouts across ${Math.min(MAX_PAGES, Math.ceil(synced / limit) || 1)} page(s)`);

    // Refresh payouts stuck in a non-terminal LOCAL status: the forward-only
    // watermark never revisits a payout first observed as pending/in-transit,
    // so without this its local row would stay non-paid forever.
    try {
      const REFRESH_PER_RUN = 25;
      const nonTerminal = await db('stripe_payouts')
        .whereNotIn('status', ['paid', 'canceled', 'failed'])
        .orderBy('created_at_stripe', 'desc')
        .limit(REFRESH_PER_RUN)
        .select('stripe_payout_id');
      for (const row of nonTerminal) {
        try {
          const p = await stripe.payouts.retrieve(row.stripe_payout_id);
          await db('stripe_payouts')
            .where('stripe_payout_id', row.stripe_payout_id)
            .update({
              status: p.status,
              arrival_date: p.arrival_date ? new Date(p.arrival_date * 1000).toISOString() : null,
              failure_message: p.failure_message || null,
              synced_at: new Date().toISOString(),
            });
          // An automatic payout that just transitioned to paid gets its
          // per-payout transaction detail here — the watermark never
          // revisits it, and the global sync leaves payout_id NULL, so this
          // is the only path that fills transaction_count/fee_total for the
          // common pending→paid flow.
          if (p.status === 'paid' && p.automatic === true) {
            try {
              await syncPayoutTransactions(p.id);
            } catch (err) {
              logger.warn(`[stripe-banking] Post-refresh transaction sync failed for ${p.id}:`, err.message);
            }
          }
        } catch (err) {
          logger.warn(`[stripe-banking] Status refresh failed for ${row.stripe_payout_id}:`, err.message);
        }
      }
    } catch (err) {
      logger.warn('[stripe-banking] Payout status refresh pass failed:', err.message);
    }

    // The refund/dispute/fee ledger itself syncs GLOBALLY (see
    // syncBalanceTransactions) — the old per-payout backfill pass could
    // never work here because Stripe refuses per-payout transaction listing
    // for manual payouts, which is all this account creates.
    const balance = await syncBalanceTransactions();

    return { synced, balance, has_more: hasMore };
  } catch (err) {
    logger.error('[stripe-banking] syncPayouts failed:', err.message);
    throw err;
  }
}


// ═══════════════════════════════════════════════════════════════
// SYNC PAYOUT TRANSACTIONS
// ═══════════════════════════════════════════════════════════════

function isCombinedPaymentRows(rows) {
  return rows.length > 1 || rows.some((p) => parseJson(p.metadata).combined_payment);
}

/**
 * Non-blocking legacy fallback for refund balance transactions (`re_...`) whose
 * refund id is not stamped on any `payments` row yet: resolve the refund's
 * Stripe charge id and link the refund source to that charge's payment rows.
 *
 * Parked combined partial (or cumulative-full multi-partial) refunds are
 * deliberately left unstamped on `payments` until staff assigns shares: keep
 * the charge link for customer/anchor visibility and record the refund id in
 * `unallocatedRefundSources` so `txnRowFromStripe` marks the allocation
 * unresolved instead of listing every invoice's full charge share.
 */
async function resolveLegacyRefundLinks(
  unresolvedRefunds,
  paymentsBySource,
  unallocatedRefundSources,
  stripeClient,
  addLink,
) {
  const retrieveRefund = stripeClient && stripeClient.refunds && stripeClient.refunds.retrieve;
  if (!unresolvedRefunds.length || typeof retrieveRefund !== 'function') return [];
  const refundToCharge = new Map();
  for (const rid of unresolvedRefunds) {
    try {
      const ref = await stripeClient.refunds.retrieve(rid);
      const rawCharge = ref && ref.charge;
      const chargeId = typeof rawCharge === 'string' ? rawCharge : (rawCharge && rawCharge.id);
      if (chargeId) refundToCharge.set(rid, chargeId);
    } catch (err) {
      logger.warn(`[stripe-banking] Legacy refund lookup failed for ${rid}: ${err.message}`);
    }
  }
  const missingCharges = [...new Set(
    [...refundToCharge.values()].filter((ch) => !paymentsBySource.has(ch)),
  )];
  const extraPayments = missingCharges.length
    ? await db('payments').whereIn('stripe_charge_id', missingCharges).whereNot('status', 'canceled')
    : [];
  for (const pay of extraPayments) addLink(pay.stripe_charge_id, pay);
  for (const [rid, ch] of refundToCharge.entries()) {
    const chargeRows = paymentsBySource.get(ch) || [];
    for (const pay of chargeRows) addLink(rid, pay);
    if (isCombinedPaymentRows(chargeRows)) unallocatedRefundSources.set(rid, ch);
  }
  return extraPayments;
}

/**
 * Batch-resolve local payments/customers for a set of Stripe balance
 * transactions (avoids N+1). Shared by the per-payout and global syncs.
 * Returns { paymentsBySource, customersById, unallocatedRefundSources };
 * paymentsBySource maps each source (`ch_...` charge or `re_...` refund) to an
 * ARRAY of payment rows (a combined full-balance charge backs several
 * per-invoice rows).
 */
async function resolveTxnLinkMaps(transactionRows, stripeClient = null) {
  const chargeSources = [...new Set(
    transactionRows
      .map((t) => (typeof t.source === 'string' && t.source.startsWith('ch_') ? t.source : null))
      .filter(Boolean),
  )];
  const refundSources = [...new Set(
    transactionRows
      .map((t) => (typeof t.source === 'string' && t.source.startsWith('re_') ? t.source : null))
      .filter(Boolean),
  )];
  const paymentsBySource = new Map();
  const customersById = new Map();
  const unallocatedRefundSources = new Map();
  if (!chargeSources.length && !refundSources.length) {
    return { paymentsBySource, customersById, unallocatedRefundSources };
  }
  try {
    const payments = await db('payments')
      .where(function bySource() {
        if (chargeSources.length) {
          this.whereIn('stripe_charge_id', chargeSources)
            .orWhereIn('stripe_payment_intent_id', chargeSources);
        }
        if (refundSources.length) {
          const refundMatch = chargeSources.length ? 'orWhereIn' : 'whereIn';
          this[refundMatch]('stripe_refund_id', refundSources)
            .orWhereRaw(
              "jsonb_typeof(metadata->'stamped_refund_ids') = 'array' AND (metadata->'stamped_refund_ids') \\?| ?::text[]",
              [refundSources],
            );
        }
      })
      // Neutralized pre-settlement markers (status canceled, amount 0)
      // must not appear beside the real per-invoice rows (codex r8 P1).
      .whereNot('status', 'canceled');
    // ARRAYS per source (codex #3427 r5 P1): a combined full-balance
    // charge backs one payments row PER allocated invoice — a
    // last-write-wins Map would attribute the whole balance transaction
    // to an arbitrary share and drop the rest from reconciliation.
    // Dedupe by pay.id so a row matching both stripe_refund_id and
    // metadata.stamped_refund_ids is never pushed twice.
    const addLink = (key, pay) => {
      if (!key) return;
      const arr = paymentsBySource.get(key);
      if (!arr) { paymentsBySource.set(key, [pay]); return; }
      if (pay.id == null || !arr.some((existing) => existing.id === pay.id)) arr.push(pay);
    };
    const refundSet = new Set(refundSources);
    for (const pay of payments) {
      if (pay.stripe_charge_id) addLink(pay.stripe_charge_id, pay);
      if (pay.stripe_payment_intent_id) addLink(pay.stripe_payment_intent_id, pay);
      if (pay.stripe_refund_id && refundSet.has(pay.stripe_refund_id)) addLink(pay.stripe_refund_id, pay);
      const stamped = parseJson(pay.metadata).stamped_refund_ids;
      if (Array.isArray(stamped)) {
        stamped.filter((rid) => refundSet.has(rid)).forEach((rid) => addLink(rid, pay));
      }
    }
    const unresolvedRefunds = refundSources.filter((rid) => !paymentsBySource.has(rid));
    const legacyPayments = await resolveLegacyRefundLinks(
      unresolvedRefunds,
      paymentsBySource,
      unallocatedRefundSources,
      stripeClient,
      addLink,
    );
    const allPayments = legacyPayments.length ? [...payments, ...legacyPayments] : payments;
    const customerIds = [...new Set(allPayments.map((p) => p.customer_id).filter(Boolean))];
    if (customerIds.length) {
      const customers = await db('customers')
        .whereIn('id', customerIds)
        .select('id', 'first_name', 'last_name');
      for (const c of customers) customersById.set(c.id, c);
    }
  } catch (err) {
    logger.warn('[stripe-banking] Batch payment/customer lookup failed:', err.message);
  }
  return { paymentsBySource, customersById, unallocatedRefundSources };
}

/** One insertable stripe_payout_transactions row from a Stripe balance txn. */
function txnRowFromStripe(txn, { paymentsBySource, customersById, unallocatedRefundSources }, payoutId = null) {
  let customerId = null;
  let customerName = null;
  let invoiceId = null;
  let paymentId = null;
  let combinedNote = null;
  const sourceKey = typeof txn.source === 'string' ? txn.source : null;
  const linked = (sourceKey && paymentsBySource.get(sourceKey)) || [];
  const metaOf = (pay) => parseJson(pay.metadata);
  let payment = linked[0] || null;
  // Combined detection by METADATA, not row count (codex r13 P2): a share
  // that couldn't settle (terminal invoice → residual) leaves only ONE
  // recorded row for a combined charge — the whole Stripe amount must not
  // be attributed to that one invoice while the residual share vanishes.
  const isCombinedLink = isCombinedPaymentRows(linked);
  const unallocatedChargeRef = sourceKey && unallocatedRefundSources && unallocatedRefundSources.get(sourceKey);
  if (isCombinedLink) {
    // Combined full-balance charge: ONE balance transaction carries the
    // whole amount + fee across N per-invoice payment rows (codex #3427 r5
    // P1). The ledger row stays one-per-txn (unique stripe_txn_id), so:
    // anchor the linkage on the ANCHOR payment row (it carries the
    // surcharge), leave invoice_id null (no single invoice owns the txn),
    // and expose either the recorded per-invoice allocation (charges /
    // stamped full refunds) or an explicit unallocated marker (parked
    // combined partials awaiting staff assignment).
    payment = linked.find((p) => {
      const m = metaOf(p);
      return m.combined_payment && m.invoice_id
        && String(m.combined_anchor_invoice_id || '') === String(m.invoice_id);
    }) || payment;
    combinedNote = unallocatedChargeRef
      ? `combined refund unallocated (charge ${unallocatedChargeRef}) — pending staff allocation in stripe_orphan_charges`
      : `combined: ${linked
        .map((p) => `$${Number(p.amount || 0).toFixed(2)} → invoice ${metaOf(p).invoice_id || `payment ${p.id}`}`)
        .join('; ')}${linked.length === 1 ? ' (allocation may be incomplete — check residual shares in stripe_orphan_charges)' : ''}`;
  }
  if (payment) {
    paymentId = payment.id;
    customerId = payment.customer_id;
    const customer = customersById.get(customerId);
    if (customer) customerName = `${customer.first_name} ${customer.last_name}`;
    if (!isCombinedLink) invoiceId = ledgerInvoiceId(payment);
  }
  return {
    payout_id: payoutId,
    stripe_txn_id: txn.id,
    type: txn.type,
    // Canonical classification — required to tell dispute movements
    // (reporting_category dispute/dispute_reversal, carried under the
    // umbrella type 'adjustment') apart from unrelated adjustments.
    reporting_category: txn.reporting_category || null,
    amount: txn.amount / 100,
    fee: txn.fee / 100,
    net: txn.net / 100,
    description: combinedNote ? `${txn.description || ''} [${combinedNote}]`.trim() : txn.description,
    customer_name: customerName,
    customer_id: customerId,
    invoice_id: invoiceId,
    payment_id: paymentId,
    available_on: txn.available_on ? new Date(txn.available_on * 1000).toISOString() : null,
    created_at_stripe: txn.created ? new Date(txn.created * 1000).toISOString() : null,
  };
}

/**
 * GLOBAL balance-transaction sync — the authoritative feed for the
 * refund/dispute/fee ledger. Stripe refuses per-payout transaction listing
 * for MANUAL payouts (all this account creates), so the ledger syncs from
 * the account's balance-transaction stream instead: watermarked on the
 * transaction `created` timestamp, upserted by stripe_txn_id (unique index
 * from migration 20260721000002), payout_id left NULL (manual payouts carry
 * no linkage). Rows therefore appear as soon as the money moves — not when
 * a payout later settles.
 */
async function syncBalanceTransactions(limit = 100) {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe not configured');

  // Coverage honesty: the P&L treats last_sync_at as "the ledger is current
  // through this moment", so it must be the time the sync STARTED — pages
  // are read from that instant's view of the stream, and a run that
  // straddles ET midnight would otherwise claim a day it never re-read.
  const syncStartedAt = new Date();

  let watermark = 0;
  let resumeCursor = null;
  let pendingHighWatermark = 0;
  try {
    const syncState = await db('stripe_sync_state')
      .where('sync_type', 'balance_transactions')
      .first();
    if (syncState?.last_created_at) {
      watermark = Math.floor(new Date(syncState.last_created_at).getTime() / 1000);
    }
    // A prior run that hit the page cap left a resume cursor
    // ('txn_id@pendingHighWatermark'): continue paging DEEPER from it
    // instead of refetching the same newest pages forever. The pending
    // high-watermark is the newest timestamp the capped run saw — promoted
    // to last_created_at once the tail completes, so a giant initial
    // backfill converges instead of restarting from zero every time.
    if (syncState?.cursor && String(syncState.cursor).startsWith('txn_')) {
      const [cur, pending] = String(syncState.cursor).split('@');
      resumeCursor = cur;
      pendingHighWatermark = parseInt(pending, 10) || 0;
    }
  } catch { /* table may not exist yet */ }

  const rows = [];
  let startingAfter = resumeCursor;
  let hasMore = true;
  const MAX_PAGES = 200;
  for (let pageIdx = 0; pageIdx < MAX_PAGES && hasMore; pageIdx++) {
    const page = await stripe.balanceTransactions.list({
      limit,
      // gte, not gt: Stripe timestamps are second-granular, so a later
      // transaction can share the watermark second — an exclusive filter
      // would skip it forever. The 1-second overlap is deduped by the
      // stripe_txn_id upsert.
      ...(watermark > 0 ? { created: { gte: watermark } } : {}),
      ...(startingAfter ? { starting_after: startingAfter } : {}),
    });
    rows.push(...(page.data || []));
    hasMore = !!page.has_more;
    startingAfter = page.data?.length ? page.data[page.data.length - 1].id : null;
    if (!startingAfter) break;
  }

  let upserted = 0;
  let newestCreated = watermark;
  if (rows.length) {
    const linkMaps = await resolveTxnLinkMaps(rows, stripe);
    // Merge every column EXCEPT payout_id: the global stream carries no
    // payout linkage (null), and blindly merging null would erase linkage
    // previously written by the per-payout sync for automatic payouts.
    const MERGE_COLS = [
      'type', 'reporting_category', 'amount', 'fee', 'net', 'description',
      'customer_name', 'customer_id', 'invoice_id', 'payment_id',
      'available_on', 'created_at_stripe',
    ];
    for (const txn of rows) {
      if (txn.created && txn.created > newestCreated) newestCreated = txn.created;
      await db('stripe_payout_transactions')
        .insert(txnRowFromStripe(txn, linkMaps, null))
        .onConflict('stripe_txn_id')
        .merge(MERGE_COLS);
      upserted++;
    }
  }

  // Persist state. Pages arrive newest-first, so:
  // - FRESH (cursor-free) EXHAUSTED run: the range is fully covered —
  //   advance the watermark, stamp last_sync_at (the START time, see
  //   above), clear any cursor. This is the ONLY transition that certifies
  //   coverage.
  // - CAP-HIT run: the OLDEST part of the range is still unfetched — save
  //   the deep-page cursor so the next run resumes where this one stopped;
  //   never advance the watermark or last_sync_at.
  // - RESUMED run that exhausts: the old tail is done, but transactions
  //   created SINCE the capped run sort before the cursor and were skipped
  //   — clear the cursor WITHOUT certifying; the next (fresh) run re-scans
  //   from the watermark and certifies. Upserted rows are always kept.
  const resumedRun = !!resumeCursor;
  const certifies = !hasMore && !resumedRun;
  try {
    const existing = await db('stripe_sync_state')
      .where('sync_type', 'balance_transactions')
      .first();
    // Highest timestamp seen across this run AND any prior capped segments.
    const highWater = Math.max(newestCreated, pendingHighWatermark);
    const patch = hasMore
      // Capped: save the deep-page cursor plus the pending high-watermark
      // so the eventual tail completion can promote it.
      ? { cursor: `${startingAfter}@${highWater}` }
      : certifies
        ? {
          last_sync_at: syncStartedAt.toISOString(),
          cursor: null,
          ...(newestCreated > watermark
            ? { last_created_at: new Date(newestCreated * 1000).toISOString() }
            : {}),
        }
        // Resumed tail complete: clear the cursor and PROMOTE the pending
        // high-watermark (the capped segments covered everything up to it),
        // so the required fresh certifying pass starts from there instead
        // of re-walking the whole history — without stamping last_sync_at.
        : {
          cursor: null,
          ...(highWater > watermark
            ? { last_created_at: new Date(highWater * 1000).toISOString() }
            : {}),
        };
    if (existing) {
      await db('stripe_sync_state').where('sync_type', 'balance_transactions').update(patch);
    } else {
      await db('stripe_sync_state').insert({ sync_type: 'balance_transactions', ...patch });
    }
  } catch (err) {
    logger.warn('[stripe-banking] Could not update balance-transaction sync state:', err.message);
  }
  if (hasMore) {
    logger.warn(`[stripe-banking] Balance-transaction sync hit the ${MAX_PAGES}-page cap — resume cursor saved; run Sync again to continue`);
  } else if (resumedRun) {
    logger.info('[stripe-banking] Resumed backfill segment complete — run Sync once more for a fresh certifying pass');
  }

  if (upserted > 0) logger.info(`[stripe-banking] Balance-transaction sync upserted ${upserted} row(s)`);
  return { upserted, has_more: hasMore, certified: certifies };
}

/**
 * Fetch balance transactions for a specific payout and store them.
 * AUTOMATIC payouts only — Stripe rejects the payout filter for manual
 * payouts; those flow through syncBalanceTransactions instead.
 * @param {string} stripePayoutId — Stripe payout ID (po_xxx)
 */
async function syncPayoutTransactions(stripePayoutId) {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe not configured');

  // Find local payout record
  const payout = await db('stripe_payouts')
    .where('stripe_payout_id', stripePayoutId)
    .first();
  if (!payout) throw new Error(`Payout not found: ${stripePayoutId}`);

  try {
    // Fetch all balance transactions from Stripe BEFORE touching local DB.
    // If the API call fails, the existing local rows are left intact.
    const transactionRows = [];
    let startingAfter = null;
    let hasMore = true;
    const MAX_PAGES = 100;
    for (let pageIdx = 0; pageIdx < MAX_PAGES && hasMore; pageIdx++) {
      const page = await stripe.balanceTransactions.list({
        payout: stripePayoutId,
        limit: 100,
        ...(startingAfter ? { starting_after: startingAfter } : {}),
      });
      transactionRows.push(...(page.data || []));
      hasMore = !!page.has_more;
      startingAfter = page.data?.length ? page.data[page.data.length - 1].id : null;
      if (!startingAfter) break;
    }
    if (hasMore) {
      logger.warn(`[stripe-banking] Payout ${stripePayoutId} transaction sync hit ${MAX_PAGES} page safety cap`);
    }

    const linkMaps = await resolveTxnLinkMaps(transactionRows, stripe);
    const txnInserts = transactionRows.map(txn => txnRowFromStripe(txn, linkMaps, payout.id));
    const totalFees = txnInserts.reduce((s, r) => s + (Number(r.fee) || 0), 0);
    const txnCount = txnInserts.length;

    // Atomic swap: delete + upsert + update payout inside one DB transaction.
    // The insert is an UPSERT on stripe_txn_id (unique index): the global
    // balance sync may already hold these rows with payout_id NULL — a plain
    // insert would conflict, and the delete-by-payout_id above can't see
    // unlinked rows. The full merge here (payout_id included) RESTORES the
    // payout linkage for automatic payouts.
    await db.transaction(async (trx) => {
      await trx('stripe_payout_transactions').where('payout_id', payout.id).del();
      if (txnInserts.length) {
        for (const row of txnInserts) {
          await trx('stripe_payout_transactions')
            .insert(row)
            .onConflict('stripe_txn_id')
            .merge();
        }
      }
      await trx('stripe_payouts')
        .where('id', payout.id)
        .update({
          fee_total: totalFees,
          transaction_count: txnCount,
        });
    });

    logger.info(`[stripe-banking] Synced ${txnCount} transactions for payout ${stripePayoutId}`);
    return { transaction_count: txnCount, fee_total: totalFees };
  } catch (err) {
    logger.error(`[stripe-banking] syncPayoutTransactions failed for ${stripePayoutId}:`, err.message);
    throw err;
  }
}


// ═══════════════════════════════════════════════════════════════
// GET PAYOUT DETAILS
// ═══════════════════════════════════════════════════════════════

/**
 * Get a payout with all its transactions.
 * @param {string} payoutId — local UUID or stripe payout ID
 */
async function getPayoutDetails(payoutId) {
  try {
    // Try as local UUID first, then as Stripe payout ID
    let payout = await db('stripe_payouts').where('id', payoutId).first();
    if (!payout) {
      payout = await db('stripe_payouts').where('stripe_payout_id', payoutId).first();
    }
    if (!payout) return { error: 'Payout not found' };

    const transactions = await db('stripe_payout_transactions')
      .where('payout_id', payout.id)
      .orderBy('created_at_stripe', 'desc');

    return {
      payout: {
        id: payout.id,
        stripe_payout_id: payout.stripe_payout_id,
        amount: parseFloat(payout.amount || 0),
        currency: payout.currency,
        status: payout.status,
        arrival_date: payout.arrival_date,
        created_at_stripe: payout.created_at_stripe,
        method: payout.method,
        type: payout.type,
        description: payout.description,
        bank_name: payout.bank_name,
        bank_last_four: payout.bank_last_four,
        fee_total: parseFloat(payout.fee_total || 0),
        transaction_count: payout.transaction_count,
        reconciled: payout.reconciled,
        reconciled_at: payout.reconciled_at,
      },
      transactions: transactions.map(t => ({
        id: t.id,
        stripe_txn_id: t.stripe_txn_id,
        type: t.type,
        amount: parseFloat(t.amount || 0),
        fee: parseFloat(t.fee || 0),
        net: parseFloat(t.net || 0),
        description: t.description,
        customer_name: t.customer_name,
        customer_id: t.customer_id,
        invoice_id: t.invoice_id,
        payment_id: t.payment_id,
        created_at_stripe: t.created_at_stripe,
      })),
      summary: {
        gross: transactions.reduce((s, t) => s + parseFloat(t.amount || 0), 0),
        fees: parseFloat(payout.fee_total || 0),
        net: parseFloat(payout.amount || 0),
        charges: transactions.filter(t => t.type === 'charge').length,
        refunds: transactions.filter(t => t.type === 'refund').length,
        adjustments: transactions.filter(t => t.type === 'adjustment').length,
      },
    };
  } catch (err) {
    logger.error('[stripe-banking] getPayoutDetails failed:', err.message);
    throw err;
  }
}


// ═══════════════════════════════════════════════════════════════
// CREATE MANUAL PAYOUTS
// ═══════════════════════════════════════════════════════════════

function validatePayoutAttemptMatches(row, { method, amountCents }) {
  if (!row) return;
  if (String(row.method) !== method || Number(row.amount_cents) !== amountCents) {
    const err = new Error('Idempotency key reused with a different payout request');
    err.status = 409;
    throw err;
  }
}

function stalePayoutAttemptError() {
  const err = new Error('Payout idempotency key has an unresolved prior attempt; verify Stripe before retrying');
  err.status = 409;
  return err;
}

function isPayoutAttemptRetryable(row) {
  if (!row?.created_at) return false;
  const createdAt = new Date(row.created_at).getTime();
  return Number.isFinite(createdAt) && Date.now() - createdAt <= PAYOUT_ATTEMPT_RETRY_WINDOW_MS;
}

async function getPayoutIdempotencyAttempt(idempotencyKey) {
  return db('stripe_payout_idempotency_attempts')
    .where({ idempotency_key: idempotencyKey })
    .first();
}

async function recordPayoutIdempotencyAttempt({ idempotencyKey, method, amountCents, requestedBy }) {
  const now = new Date();
  const [created] = await db('stripe_payout_idempotency_attempts')
    .insert({
      idempotency_key: idempotencyKey,
      method,
      amount_cents: amountCents,
      requested_by: nonPiiActorId(requestedBy),
      status: 'attempted',
      created_at: now,
      updated_at: now,
    })
    .onConflict('idempotency_key')
    .ignore()
    .returning('*');

  if (created) return created;

  const existing = await getPayoutIdempotencyAttempt(idempotencyKey);
  validatePayoutAttemptMatches(existing, { method, amountCents });
  return existing;
}

async function markPayoutIdempotencyAttemptSucceeded(idempotencyKey, payout) {
  await db('stripe_payout_idempotency_attempts')
    .where({ idempotency_key: idempotencyKey })
    .update({
      status: 'succeeded',
      stripe_payout_id: payout.id,
      updated_at: new Date(),
    });
}

// The answers that prove Stripe made no payout (BankingPage.jsx PAYOUT_REFUSED). On a key's first try, its recorded attempt is
// closed as refused; every other failure leaves it 'attempted', because the payout may exist.
const PAYOUT_REFUSED_STATUSES = new Set([400, 401, 402, 403, 404]);
async function createOnStripe(stripe, params, idempotencyKey, { firstTry }) {
  try {
    return await stripe.payouts.create(params, { idempotencyKey });
  } catch (err) {
    if (firstTry && PAYOUT_REFUSED_STATUSES.has(err.statusCode)) {
      await db('stripe_payout_idempotency_attempts')
        .where({ idempotency_key: idempotencyKey, status: 'attempted' })
        .update({ status: 'refused', updated_at: new Date() })
        .catch((dbErr) => logger.warn(`[stripe-banking] Could not close a refused payout attempt: ${dbErr.message}`));
    }
    throw err;
  }
}

async function persistPayoutRecord(payout, method, description) {
  await db('stripe_payouts').insert({
    stripe_payout_id: payout.id,
    amount: payout.amount / 100,
    currency: payout.currency,
    status: payout.status,
    arrival_date: payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString() : null,
    created_at_stripe: payout.created ? new Date(payout.created * 1000).toISOString() : null,
    method: payout.method || method,
    type: payout.type,
    description: payout.description || description,
    metadata: JSON.stringify(payout.metadata || {}),
    synced_at: new Date().toISOString(),
  }).onConflict('stripe_payout_id').merge();
}

function payoutResponse(payout, method) {
  const amountDollars = payout.amount / 100;
  return {
    payout_id: payout.id,
    amount: amountDollars,
    status: payout.status,
    arrival_date: payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString() : null,
    method: payout.method || method,
    fee_estimate: method === 'instant' ? amountDollars * INSTANT_PAYOUT_FEE_RATE_US : 0,
  };
}

/**
 * Request a manual payout from Stripe.
 * @param {number} amountDollars — amount in dollars
 * @param {object} opts
 * @param {'standard'|'instant'} opts.method — payout speed
 */
async function createPayout(amountDollars, opts = {}) {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe not configured');

  try {
    const method = String(opts.method || 'standard').toLowerCase();
    if (!['standard', 'instant'].includes(method)) {
      throw new Error(`Invalid payout method: ${method}`);
    }

    const amountCents = parsePayoutAmountCents(amountDollars);
    const amountDollarsNormalized = amountCents / 100;

    // Idempotency key: collapses retries within the same minute for the same amount.
    // Stripe honors this for 24h; duplicate submissions in that window return the original payout.
    const minuteBucket = Math.floor(Date.now() / 60000);
    const idempotencyPrefix = method === 'instant' ? 'ipo' : 'spo';
    const providedIdempotencyKey = opts.idempotencyKey && /^[a-zA-Z0-9._:-]{8,120}$/.test(String(opts.idempotencyKey))
      ? String(opts.idempotencyKey)
      : null;
    const idempotencyKey = providedIdempotencyKey || `${idempotencyPrefix}_${amountCents}_${minuteBucket}`;
    const existingAttempt = providedIdempotencyKey
      ? await getPayoutIdempotencyAttempt(idempotencyKey)
      : null;
    validatePayoutAttemptMatches(existingAttempt, { method, amountCents });

    const description = method === 'instant' ? 'Instant payout' : 'Standard payout';
    if (existingAttempt?.status === 'succeeded') {
      if (!existingAttempt.stripe_payout_id) {
        throw stalePayoutAttemptError();
      }
      const payout = await stripe.payouts.retrieve(existingAttempt.stripe_payout_id);
      await persistPayoutRecord(payout, method, description);
      return payoutResponse(payout, method);
    }
    if (existingAttempt && !isPayoutAttemptRetryable(existingAttempt)) {
      throw stalePayoutAttemptError();
    }

    const balance = await stripe.balance.retrieve();
    const sumUsdCents = (entries) => (entries || [])
      .filter(b => String(b.currency || '').toLowerCase() === 'usd')
      .reduce((sum, b) => sum + Number(b.amount || 0), 0);
    // Instant payouts draw from `instant_available`, which is a separate bucket
    // from `available` and is typically smaller. Standard payouts draw from `available`.
    // Checking the wrong bucket here lets requests slip through to Stripe and come
    // back as a 400 `balance_insufficient`, surfaced as an opaque HTTP 500 in the UI.
    const guardCents = method === 'instant'
      ? sumUsdCents(balance.instant_available)
      : sumUsdCents(balance.available);
    if (amountCents > guardCents && !existingAttempt) {
      const label = method === 'instant' ? 'Instant payout' : 'Standard payout';
      const bucketLabel = method === 'instant' ? 'instant-available Stripe balance' : 'available Stripe balance';
      const err = new Error(`${label} amount exceeds ${bucketLabel} ($${(guardCents / 100).toFixed(2)})`);
      err.status = 400;
      throw err;
    }

    const actorId = nonPiiActorId(opts.requestedBy);
    const createParams = {
      amount: amountCents,
      currency: 'usd',
      method,
      description,
    };
    if (actorId) {
      createParams.metadata = { waves_requested_by: actorId };
    }

    if (providedIdempotencyKey && !existingAttempt) {
      await recordPayoutIdempotencyAttempt({
        idempotencyKey,
        method,
        amountCents,
        requestedBy: opts.requestedBy,
      });
    }
    const payout = await createOnStripe(stripe, createParams, idempotencyKey, { firstTry: !existingAttempt });
    if (providedIdempotencyKey) {
      await markPayoutIdempotencyAttemptSucceeded(idempotencyKey, payout);
    }

    await persistPayoutRecord(payout, method, description);

    logger.info(`[stripe-banking] ${method} payout created: $${amountDollarsNormalized}, payout ${payout.id}, requestedBy=${actorId || 'unknown'}`);

    return payoutResponse(payout, method);
  } catch (err) {
    logger.error('[stripe-banking] createPayout failed:', err.message);
    // Stripe SDK errors expose `statusCode`; copy onto `.status` so route
    // handlers (which read `err.status`) propagate 4xx instead of falling
    // back to 500.
    if (err && err.status == null && Number.isFinite(err.statusCode)) {
      err.status = err.statusCode;
    }
    throw err;
  }
}

async function createInstantPayout(amountDollars, opts = {}) {
  return createPayout(amountDollars, { ...opts, method: 'instant' });
}

async function createStandardPayout(amountDollars, opts = {}) {
  return createPayout(amountDollars, { ...opts, method: 'standard' });
}


// ═══════════════════════════════════════════════════════════════
// LIST PENDING PAYOUTS / CANCEL A PENDING PAYOUT
// ═══════════════════════════════════════════════════════════════

/**
 * List payouts still `pending` in Stripe — read live, not from the local
 * `stripe_payouts` sync table, because only a payout Stripe still considers
 * pending AT CANCEL TIME can be cancelled and the local row can lag.
 *
 * Instant payouts are left out: `cancelPayout` refuses them unconditionally
 * (they settle within minutes), so listing one here would advertise a
 * candidate the companion action can never act on (Codex r1 P2 on #5184).
 */
async function listPendingPayouts(limit = 20) {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe not configured');

  try {
    const capped = Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100);
    const result = await stripe.payouts.list({ status: 'pending', limit: capped });
    // Automatic payouts (Stripe's own schedule) cannot be cancelled either —
    // Stripe refuses them — so they are not candidates (Codex r2 P2).
    const payouts = (result.data || []).filter((p) => p.method !== 'instant' && p.automatic !== true).map((p) => ({
      id: p.id,
      amount: p.amount / 100,
      currency: p.currency,
      arrival_date: p.arrival_date ? new Date(p.arrival_date * 1000).toISOString() : null,
      method: p.method,
      status: p.status,
    }));
    return {
      payouts,
      total: payouts.length,
      has_more: !!result.has_more,
    };
  } catch (err) {
    logger.error('[stripe-banking] listPendingPayouts failed:', err.message);
    throw err;
  }
}

function payoutCancelError(message, status = 409) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Best-effort local mirror of a payout's Stripe status — never blocks or
// fails the caller; the periodic sync repairs anything this misses.
async function mirrorPayoutStatus(stripePayoutId, status) {
  try {
    await db('stripe_payouts').where('stripe_payout_id', stripePayoutId).update({
      status,
      synced_at: new Date().toISOString(),
    });
  } catch (dbErr) {
    logger.warn(`[stripe-banking] Local status update after cancel failed for ${stripePayoutId}:`, dbErr.message);
  }
}

/**
 * Cancel a Stripe payout — allowed only while Stripe still reports it
 * `pending`. `in_transit` / `paid` / `failed` / `canceled` payouts, and
 * every INSTANT payout (settles in minutes; Stripe never leaves it
 * cancellable long enough to act on), are refused with a clear reason
 * instead of ever reaching `stripe.payouts.cancel`.
 *
 * Idempotent on retry: the live status is read fresh on every call, so a
 * retry that lands after this same cancel already succeeded finds the
 * payout already `canceled` and returns it as an already-completed success
 * (`already_canceled: true`) — never a second call to Stripe, and never a
 * failure reported for a state that was reached (Codex r1 P2 on #5184).
 * The other terminal statuses (`in_transit`, `paid`, `failed`) are refused.
 * A genuinely NEW cancel of a genuinely pending payout is the only path
 * that reaches Stripe.
 * @param {string} payoutId — Stripe payout ID (po_xxx)
 * @param {object} opts
 * @param {string} [opts.idempotencyKey] — forwarded to Stripe's cancel call
 * @param {string} [opts.requestedBy] — actor id for the log line only
 */
async function cancelPayout(payoutId, opts = {}) {
  const stripe = getStripe();
  if (!stripe) throw new Error('Stripe not configured');

  const id = String(payoutId || '').trim();
  if (!id) throw payoutCancelError('A Stripe payout id is required.', 400);

  let payout;
  try {
    payout = await stripe.payouts.retrieve(id);
  } catch (err) {
    logger.error(`[stripe-banking] cancelPayout retrieve failed for ${id}:`, err.message);
    if (err && err.status == null && Number.isFinite(err.statusCode)) err.status = err.statusCode;
    throw err;
  }

  if (payout.method === 'instant') {
    throw payoutCancelError('Instant payouts settle within minutes and cannot be cancelled.');
  }
  if (payout.automatic === true) {
    throw payoutCancelError('This is an automatic payout on Stripe\'s own schedule; Stripe does not allow cancelling automatic payouts.');
  }
  if (payout.status === 'canceled') {
    // The requested state is already reached (a retry after a lost response,
    // or a cancel from another surface). Report success without a second
    // Stripe call rather than a failure the operator would act on. Mirror
    // the status locally the same best-effort way the live cancel does, so
    // banking history does not stay `pending` when the first response was
    // lost before the local update ran (Codex r2 P2).
    await mirrorPayoutStatus(id, payout.status);
    return {
      payout_id: payout.id,
      status: payout.status,
      amount: payout.amount / 100,
      currency: payout.currency,
      arrival_date: payout.arrival_date ? new Date(payout.arrival_date * 1000).toISOString() : null,
      method: payout.method,
      already_canceled: true,
    };
  }
  if (payout.status !== 'pending') {
    throw payoutCancelError(
      `This payout is already ${String(payout.status).replace(/_/g, ' ')} and can no longer be cancelled — only a payout still pending can be cancelled.`,
    );
  }

  const providedIdempotencyKey = opts.idempotencyKey && /^[a-zA-Z0-9._:-]{8,120}$/.test(String(opts.idempotencyKey))
    ? String(opts.idempotencyKey)
    : null;

  try {
    const canceled = providedIdempotencyKey
      ? await stripe.payouts.cancel(id, {}, { idempotencyKey: providedIdempotencyKey })
      : await stripe.payouts.cancel(id);

    // Best-effort local mirror — never block the caller's result on it.
    await mirrorPayoutStatus(id, canceled.status);

    const actorId = nonPiiActorId(opts.requestedBy);
    logger.info(`[stripe-banking] Payout ${id} cancelled, requestedBy=${actorId || 'unknown'}`);

    return {
      payout_id: canceled.id,
      status: canceled.status,
      amount: canceled.amount / 100,
      currency: canceled.currency,
      arrival_date: canceled.arrival_date ? new Date(canceled.arrival_date * 1000).toISOString() : null,
      method: canceled.method,
    };
  } catch (err) {
    logger.error(`[stripe-banking] cancelPayout failed for ${id}:`, err.message);
    if (err && err.status == null && Number.isFinite(err.statusCode)) err.status = err.statusCode;
    throw err;
  }
}


// ═══════════════════════════════════════════════════════════════
// GET CASH FLOW
// ═══════════════════════════════════════════════════════════════

// Stripe's arrival_date is a calendar-day marker stored at midnight UTC (the
// same contract as applyArrivalDayRange in routes/admin-banking.js). Its day is
// the UTC calendar day; reading it through Eastern time moved every payout to
// the day before.
const ARRIVAL_DAY_SQL = "(arrival_date AT TIME ZONE 'UTC')::date";

// Paid payouts whose arrival day is in [startDate, endDate]. One filter for
// the daily rows and the summary, so the two always reconcile.
function paidPayoutsArrivingIn(startDate, endDate) {
  return db('stripe_payouts')
    .where({ status: 'paid' })
    .whereRaw(`${ARRIVAL_DAY_SQL} BETWEEN ?::date AND ?::date`, [startDate, endDate]);
}

/**
 * Aggregate cash flow: payments in, expenses out, fees, payouts.
 * Every query is a source of the report: a failed query fails the whole
 * report (the route answers 500 and the page says the figures are
 * unavailable). A failure never stands in as an empty list or a $0 total.
 * @param {string} startDate — YYYY-MM-DD
 * @param {string} endDate — YYYY-MM-DD
 */
async function getCashFlow(startDate, endDate) {
  try {
    // Money received, less what was refunded of it: the Dashboard's rule
    const revenueRows = await db('payments')
      .where('status', 'paid')
      .whereBetween('payment_date', [startDate, endDate])
      .select(
        db.raw("payment_date as date"),
        db.raw(`SUM(${paymentNetSql()}) as total`),
        db.raw('COUNT(*) as count'),
      )
      .groupBy('payment_date')
      .orderBy('payment_date');

    // Expenses
    const expenseRows = await db('expenses')
      .whereBetween('expense_date', [startDate, endDate])
      .select(
        db.raw("expense_date as date"),
        db.raw('SUM(amount) as total'),
        db.raw('COUNT(*) as count'),
      )
      .groupBy('expense_date')
      .orderBy('expense_date');

    // Stripe fees from payout transactions. created_at_stripe is a real
    // instant: count and bucket it on its business-local (ET) day, the same
    // day for the filter and the buckets, so no fee lands in a bucket outside
    // the range.
    const BUSINESS_TZ = process.env.BUSINESS_TIMEZONE || 'America/New_York';
    const FEE_DAY_SQL = 'DATE(created_at_stripe AT TIME ZONE ?)';
    const feesIn = () => db('stripe_payout_transactions')
      .whereRaw(`${FEE_DAY_SQL} BETWEEN ?::date AND ?::date`, [BUSINESS_TZ, startDate, endDate]);
    const feeRows = await feesIn()
      .select(db.raw('COALESCE(SUM(fee), 0) as total_fees'))
      .first();

    // Payouts, by arrival day. Same status rule as the export: failed or
    // canceled payouts never reached the bank, so counting them under- or
    // over-states daily cash.
    const payoutRows = await paidPayoutsArrivingIn(startDate, endDate)
      .select(
        db.raw(`to_char(${ARRIVAL_DAY_SQL}, 'YYYY-MM-DD') as date`),
        db.raw('SUM(amount) as total'),
        db.raw('COUNT(*) as count'),
      )
      .groupBy(db.raw(ARRIVAL_DAY_SQL))
      .orderBy('date');

    // Build daily aggregates
    const dailyMap = {};
    revenueRows.forEach(r => {
      const d = typeof r.date === 'string' ? r.date : new Date(r.date).toISOString().split('T')[0];
      if (!dailyMap[d]) dailyMap[d] = { date: d, revenue: 0, expenses: 0, fees: 0, payouts: 0 };
      dailyMap[d].revenue += parseFloat(r.total || 0);
    });
    expenseRows.forEach(r => {
      const d = typeof r.date === 'string' ? r.date : new Date(r.date).toISOString().split('T')[0];
      if (!dailyMap[d]) dailyMap[d] = { date: d, revenue: 0, expenses: 0, fees: 0, payouts: 0 };
      dailyMap[d].expenses += parseFloat(r.total || 0);
    });
    const feeDailyRows = await feesIn()
      .select(
        db.raw(`to_char(${FEE_DAY_SQL}, 'YYYY-MM-DD') as date`, [BUSINESS_TZ]),
        db.raw('COALESCE(SUM(fee), 0) as total'),
      )
      // Group by position: Postgres reads a second bound copy of the zone as a
      // different expression and refuses the query ("must appear in the GROUP
      // BY clause"). The old catch turned that refusal into "no fees".
      .groupByRaw('1')
      .orderBy('date');
    feeDailyRows.forEach(r => {
      const d = typeof r.date === 'string' ? r.date : new Date(r.date).toISOString().split('T')[0];
      if (!dailyMap[d]) dailyMap[d] = { date: d, revenue: 0, expenses: 0, fees: 0, payouts: 0 };
      dailyMap[d].fees = (dailyMap[d].fees || 0) + parseFloat(r.total || 0);
    });
    payoutRows.forEach(r => {
      const d = typeof r.date === 'string' ? r.date : new Date(r.date).toISOString().split('T')[0];
      if (!dailyMap[d]) dailyMap[d] = { date: d, revenue: 0, expenses: 0, fees: 0, payouts: 0 };
      dailyMap[d].payouts += parseFloat(r.total || 0);
    });

    const daily = Object.values(dailyMap).sort((a, b) => a.date.localeCompare(b.date));

    // Summary totals — compute in SQL with NUMERIC to avoid float accumulation drift,
    // then parse once at the edge.
    const [revTot, expTot, payTot] = await Promise.all([
      db('payments')
        .where('status', 'paid')
        .whereBetween('payment_date', [startDate, endDate])
        .select(db.raw(`COALESCE(SUM(${paymentNetSql()})::text, '0') as total, COUNT(*)::int as count`))
        .first(),
      db('expenses')
        .whereBetween('expense_date', [startDate, endDate])
        .select(db.raw("COALESCE(SUM(amount)::text, '0') as total"))
        .first(),
      // The daily rows' own filter: summary totals and the daily breakdown
      // must reconcile.
      paidPayoutsArrivingIn(startDate, endDate)
        .select(db.raw("COALESCE(SUM(amount)::text, '0') as total, COUNT(*)::int as count"))
        .first(),
    ]);

    const totalRevenue = parseFloat(revTot?.total ?? '0');
    const totalExpenses = parseFloat(expTot?.total ?? '0');
    const totalFees = parseFloat(feeRows?.total_fees ?? 0);
    const totalPayouts = parseFloat(payTot?.total ?? '0');
    const paymentCount = parseInt(revTot?.count ?? 0);
    const payoutCount = parseInt(payTot?.count ?? 0);

    // Two views of "cash flow":
    //   operating_cash_flow = revenue earned − expenses paid − Stripe fees
    //     (how much the business generated this period, ignoring bank-transfer timing)
    //   bank_balance_delta  = payouts deposited − expenses paid
    //     (how much the bank balance actually changed this period)
    const operatingCashFlow = totalRevenue - totalExpenses - totalFees;
    const bankBalanceDelta = totalPayouts - totalExpenses;

    return {
      period: { start: startDate, end: endDate },
      summary: {
        total_revenue: Math.round(totalRevenue * 100) / 100,
        total_expenses: Math.round(totalExpenses * 100) / 100,
        stripe_fees: Math.round(totalFees * 100) / 100,
        total_payouts: Math.round(totalPayouts * 100) / 100,
        operating_cash_flow: Math.round(operatingCashFlow * 100) / 100,
        bank_balance_delta: Math.round(bankBalanceDelta * 100) / 100,
        // Back-compat alias — prefer the two explicit fields above.
        net_cash_flow: Math.round(operatingCashFlow * 100) / 100,
        payment_count: paymentCount,
        payout_count: payoutCount,
      },
      daily,
    };
  } catch (err) {
    logger.error('[stripe-banking] getCashFlow failed:', err.message);
    throw err;
  }
}


// ═══════════════════════════════════════════════════════════════
// RECONCILE PAYOUT
// ═══════════════════════════════════════════════════════════════

/**
 * Record bank-side reconciliation for a payout.
 * @param {string} payoutId — local UUID
 * @param {number} actualAmount — amount that hit the bank
 * @param {string} notes — reconciliation notes
 * @param {string} reconciledBy — who reconciled
 * @param {string} status — draft | confirmed | rejected
 * @param {object} opts — optional atomic guards, checked under a row lock
 *   inside the transaction; a guard miss returns { skipped: true } instead
 *   of writing, so automation can never clobber a concurrent human
 *   reconciliation in either direction:
 *   - onlyIfUnreconciled: proceed only if the payout is NOT currently
 *     reconciled (automated confirms).
 *   - precondition: async (trx) => boolean — arbitrary caller-owned check
 *     run inside the same transaction (after the payout row lock); returning
 *     false skips the write. Callers use it to lock-and-verify their own
 *     rows so the reconciliation can't outlive the state that justified it.
 *   - trx: run inside this EXISTING transaction instead of opening one —
 *     for callers that must make the reconciliation atomic with their own
 *     writes (their commit/rollback governs everything together).
 */
async function reconcilePayout(payoutId, actualAmount, notes, reconciledBy, status = 'confirmed', opts = {}) {
  try {
    const payout = await (opts.trx || db)('stripe_payouts').where('id', payoutId).first();
    if (!payout) throw new Error('Payout not found');

    const allowedStatuses = ['draft', 'confirmed', 'rejected'];
    if (!allowedStatuses.includes(status)) {
      throw new Error(`Invalid reconciliation status: ${status}`);
    }
    if (!Number.isFinite(Number(actualAmount))) {
      throw new Error('Invalid actual amount');
    }

    let expectedAmount = parseFloat(payout.amount || 0);
    const normalizedActual = Number(actualAmount);
    let discrepancy = Math.round((normalizedActual - expectedAmount) * 100) / 100;
    let matched = Math.abs(discrepancy) < 0.01;
    let now; // assigned AFTER the payout row lock — see below

    let skipped = false;
    // In an externally-owned transaction the caller's commit/rollback
    // governs these writes together with its own.
    const runInTransaction = opts.trx ? (fn) => fn(opts.trx) : (fn) => db.transaction(fn);
    await runInTransaction(async (trx) => {
      // EVERY reconciliation writer — human or automation — serializes on
      // the payout row before touching history. Without this, an unguarded
      // human write could interleave with a guarded automated one and
      // commit later while carrying an earlier reconciled_at, making the
      // latest-row history checks lie.
      const cur = await trx('stripe_payouts').where('id', payoutId).forUpdate().first('reconciled', 'reconciled_by', 'amount');
      // The reconciliation fields are recomputed from the LOCKED amount —
      // a payout.updated webhook can rewrite it between the unlocked read
      // above and this lock, and a history row computed from the stale
      // amount would record a false discrepancy/matched verdict.
      if (cur) {
        expectedAmount = parseFloat(cur.amount || 0);
        discrepancy = Math.round((normalizedActual - expectedAmount) * 100) / 100;
        matched = Math.abs(discrepancy) < 0.01;
      }
      // Timestamp AFTER the lock: writers commit in lock order, so
      // reconciled_at ordering matches commit ordering and the
      // latest-history checks can trust it. (A pre-lock timestamp could
      // make a later-committing writer look older.) This app-clock value
      // stamps only the payout row and the return payload; the HISTORY row
      // the ordering queries read gets the DB clock at insert (below).
      now = new Date().toISOString();
      // (an onlyIfReconciledBy author-guard variant existed here briefly —
      // removed unused: reversal callers do their ownership check under
      // the payout lock and pass trx directly)
      if (opts.onlyIfUnreconciled) {
        if (!cur || cur.reconciled) {
          skipped = 'guard';
          return;
        }
        // onlyIfUnreconciled is an AUTOMATION confirm: "unreconciled" does
        // not distinguish never-reconciled from a HUMAN's explicit rejection
        // ('rejected' clears the payout flag). A human ruling stands —
        // check the latest reconciliation row under the same lock and skip
        // with a DISTINCT reason so callers can un-finalize their link.
        const latest = await trx('bank_reconciliation')
          .where('payout_id', payoutId)
          .orderBy('reconciled_at', 'desc')
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc') // deterministic final tie-breaker
          .first('status', 'reconciled_by');
        if (latest && ['rejected', 'draft'].includes(latest.status) && !String(latest.reconciled_by || '').startsWith('bank-import')) {
          // rejected = the ruling stands (callers un-finalize their link);
          // draft = active human deliberation (callers keep their retry
          // marker and wait — automation never writes over a draft)
          skipped = latest.status === 'rejected' ? 'human_rejected' : 'human_draft';
          return;
        }
      }
      if (opts.precondition && !(await opts.precondition(trx))) {
        skipped = 'precondition';
        return;
      }
      const reconRow = {
        payout_id: payoutId,
        expected_amount: expectedAmount,
        actual_amount: normalizedActual,
        matched,
        discrepancy,
        notes,
        status,
        // DB clock, evaluated at insert time — AFTER the payout lock: one
        // clock for every pod (app clocks can skew across writers) at
        // microsecond precision (toISOString ties at milliseconds), so the
        // latest-history ordering follows lock/commit order. The payout row
        // and the return value keep the app-clock stamp below — nothing
        // orders by them.
        reconciled_at: db.raw('clock_timestamp()'),
        reconciled_by: reconciledBy,
      };
      await trx('bank_reconciliation').insert(reconRow);

      // Only 'confirmed' flips the payout flag; 'rejected' un-reconciles it.
      await trx('stripe_payouts').where('id', payoutId).update({
        reconciled: status === 'confirmed',
        reconciled_at: status === 'confirmed' ? now : null,
        reconciled_by: status === 'confirmed' ? reconciledBy : null,
      });
    });

    if (skipped) {
      logger.info(`[stripe-banking] Payout ${payoutId} reconciliation=${status} SKIPPED (${skipped}) — guard did not match current state`);
      return { payout_id: payoutId, skipped: true, reason: skipped };
    }

    logger.info(`[stripe-banking] Payout ${payoutId} reconciliation=${status}: expected=$${expectedAmount}, actual=$${normalizedActual}, matched=${matched}`);

    return {
      payout_id: payoutId,
      expected_amount: expectedAmount,
      actual_amount: normalizedActual,
      discrepancy,
      matched,
      status,
      reconciled_at: now,
      reconciled_by: reconciledBy,
    };
  } catch (err) {
    logger.error('[stripe-banking] reconcilePayout failed:', err.message);
    throw err;
  }
}


// ═══════════════════════════════════════════════════════════════
// GENERATE EXPORT
// ═══════════════════════════════════════════════════════════════

/**
 * Generate an export file (OFX or CSV) for payouts in a date range.
 * Delegates to banking-export.js
 * @param {string} format — 'ofx' or 'csv'
 * @param {string} startDate — YYYY-MM-DD
 * @param {string} endDate — YYYY-MM-DD
 */
async function generateExport(format, startDate, endDate) {
  try {
    // Only payouts that actually reached the bank: failed/canceled payouts
    // carry arrival dates too, and OFX sums LEDGERBAL with no status field —
    // exporting a failed payout beside its replacement makes the books
    // unreconcilable. Mirrors the /stats status filter.
    const payouts = await db('stripe_payouts')
      .where({ status: 'paid' })
      .whereBetween('arrival_date', [startDate, endDate + 'T23:59:59'])
      .orderBy('arrival_date');

    const transactions = await db('stripe_payout_transactions')
      .whereIn('payout_id', payouts.map(p => p.id))
      .orderBy('created_at_stripe');

    if (format === 'ofx') {
      return BankingExport.generateOFX(payouts, startDate, endDate);
    } else {
      return BankingExport.generateCSV(payouts, transactions);
    }
  } catch (err) {
    logger.error('[stripe-banking] generateExport failed:', err.message);
    throw err;
  }
}


/**
 * Upsert a single payout directly from a Stripe webhook event object.
 * Used by webhook handler to guarantee the specific payout is recorded
 * without depending on page ordering in a generic sync.
 */
async function upsertPayoutFromEvent(p) {
  if (!p || !p.id) throw new Error('upsertPayoutFromEvent: missing payout');

  const record = {
    stripe_payout_id: p.id,
    amount: p.amount / 100,
    currency: p.currency,
    status: p.status,
    arrival_date: p.arrival_date ? new Date(p.arrival_date * 1000).toISOString() : null,
    created_at_stripe: p.created ? new Date(p.created * 1000).toISOString() : null,
    method: p.method,
    type: p.type,
    description: p.description,
    failure_message: p.failure_message || null,
    bank_name: p.destination && typeof p.destination === 'object' ? p.destination.bank_name : null,
    bank_last_four: p.destination && typeof p.destination === 'object' ? p.destination.last4 : null,
    metadata: JSON.stringify(p.metadata || {}),
    synced_at: new Date().toISOString(),
  };

  await db('stripe_payouts').insert(record).onConflict('stripe_payout_id').merge();

  if (p.status === 'paid') {
    try { await syncPayoutTransactions(p.id); }
    catch (err) { logger.warn(`[stripe-banking] Txn sync failed for ${p.id}:`, err.message); }
  }

  return { stripe_payout_id: p.id, status: p.status };
}

module.exports = {
  getBalance,
  syncPayouts,
  syncPayoutTransactions,
  syncBalanceTransactions,
  upsertPayoutFromEvent,
  getPayoutDetails,
  createPayout,
  createInstantPayout,
  createStandardPayout,
  listPendingPayouts,
  cancelPayout,
  getCashFlow,
  reconcilePayout,
  generateExport,
  // exported for unit tests (combined-charge allocation attribution)
  _txnRowFromStripe: txnRowFromStripe,
  _resolveTxnLinkMaps: resolveTxnLinkMaps,
};
