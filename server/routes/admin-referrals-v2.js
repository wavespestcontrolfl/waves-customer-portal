/**
 * Admin Referral Routes v2 — Unified referral program (no Clicki)
 */
const express = require('express');
const router = express.Router();
const db = require('../models/db');
const { adminAuthenticate, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const engine = require('../services/referral-engine');
const { isEnabled } = require('../config/feature-gates');
const inbound = require('../services/referral-inbound');
const thankYouNotes = require('../services/referral-thank-you-notes');
const { form1099ThresholdCents } = require('../services/form-1099-threshold');
const { applyListSearch } = require('../services/list-search-sql');
const { sendCharts } = require('../services/chart-window');
const { isPromoterPhoneCollision, PHONE_COLLISION_CODE } = require('../services/referral-errors');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(adminAuthenticate, requireAdmin);

// The engine's refusals the office can act on, answered with their own status and words instead of a bare 500.
// Two were written for the customer's own screen and are put in staff words here. Each pattern is one whole
// engine message, so a database error never reaches the screen as a "refusal".
const REFERRAL_REFUSALS = [
  [/^(Customer|Promoter) not found$/, 404],
  [/^You have already referred this phone number$/, 400, 'This customer already referred this phone number.'],
  [/^Cannot refer yourself$/, 400, "That phone or email is the referring customer's own."],
  [/^(Name and phone are required|Name is required|Enter a valid phone number|Monthly referral limit reached \(\d+\)|This person is already a Waves customer)$/, 400],
];
function sendReferralRefusal(err, res, next) {
  // Another account's enrollment holds this customer's phone (referral-errors.js). The answer never quotes the number.
  if (isPromoterPhoneCollision(err)) {
    logger.warn('[admin-referrals-v2] promoter enroll blocked, phone already enrolled on another account (23505)');
    return res.status(409).json({
      error: "This customer's phone is already enrolled under another account. Correct the phone on one of the two customers, then try again.",
      code: PHONE_COLLISION_CODE,
    });
  }
  const refusal = REFERRAL_REFUSALS.find(([pattern]) => pattern.test(String(err?.message || '')));
  if (!refusal) return next(err);
  return res.status(refusal[1]).json({ error: refusal[2] || err.message });
}

// =========================================================================
// GET /stats — program KPIs
// =========================================================================
router.get('/stats', async (req, res, next) => {
  try {
    const [promoters, referrals, payouts, creditCost] = await Promise.all([
      db('referral_promoters').select(
        db.raw("COUNT(*) as total"),
        db.raw("COUNT(*) FILTER (WHERE status = 'active') as active"),
      ).first(),
      db('referrals').select(
        db.raw("COUNT(*) as total"),
        db.raw("COUNT(*) FILTER (WHERE status IN ('pending','contacted','estimated','sms_failed')) as pending"),
        db.raw("COUNT(*) FILTER (WHERE (status = 'signed_up' OR status = 'credited') AND referrer_reward_status IS DISTINCT FROM 'superseded') as converted"),
        db.raw("COALESCE(SUM(CASE WHEN referrer_reward_status IN ('earned','paid') THEN COALESCE(referrer_credit_cents / 100.0, referrer_reward_amount) ELSE 0 END), 0) as total_rewards"),
        db.raw("COALESCE(SUM(CASE WHEN status IN ('signed_up','credited') AND referrer_reward_status IS DISTINCT FROM 'superseded' THEN converted_monthly_value ELSE 0 END), 0) as total_monthly_value"),
      ).first(),
      db('referral_payouts').select(
        db.raw("COUNT(*) FILTER (WHERE status = 'pending') as pending"),
        db.raw("COALESCE(SUM(CASE WHEN status = 'applied' THEN amount_cents ELSE 0 END), 0) as total_paid"),
      ).first(),
      engine.convertedReferralCost(db),
    ]);

    const totalRewards = parseFloat(referrals.total_rewards || 0);
    const totalMonthlyValue = parseFloat(referrals.total_monthly_value || 0);
    const roi = creditCost > 0
      ? Math.round(((totalMonthlyValue * 12 - creditCost) / creditCost) * 100)
      : null;

    res.json({
      activePromoters: parseInt(promoters.active),
      totalPromoters: parseInt(promoters.total),
      totalReferrals: parseInt(referrals.total),
      pendingReferrals: parseInt(referrals.pending),
      convertedReferrals: parseInt(referrals.converted),
      totalRewardsDollars: totalRewards,
      totalPaidOutCents: parseInt(payouts.total_paid || 0),
      pendingPayouts: parseInt(payouts.pending),
      programROI: roi,
    });
  } catch (err) { next(err); }
});

// =========================================================================
// GET /promoters — list with search/filter
// =========================================================================
const PROMOTERS_DEFAULT_LIMIT = 50;
const PROMOTERS_MAX_LIMIT = 200;
const PROMOTER_SEARCH = {
  nameExprs: ['referral_promoters.first_name', 'referral_promoters.last_name'],
  textExprs: [
    'referral_promoters.first_name',
    'referral_promoters.last_name',
    "CONCAT_WS(' ', referral_promoters.first_name, referral_promoters.last_name)",
    'referral_promoters.customer_phone',
    'referral_promoters.referral_code',
  ],
  phoneExprs: ['referral_promoters.customer_phone'],
};

// Positive whole number from a query value. Undefined -> fallback. Anything
// else that is not a plain positive integer -> null (the caller answers 400),
// so a NaN offset can never reach SQL.
function positiveIntParam(value, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || !/^[0-9]{1,9}$/.test(value)) return null;
  const n = Number(value);
  return n >= 1 ? n : null;
}

router.get('/promoters', async (req, res, next) => {
  try {
    const { status = 'active' } = req.query;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
    const page = positiveIntParam(req.query.page, 1);
    const requestedLimit = positiveIntParam(req.query.limit, PROMOTERS_DEFAULT_LIMIT);
    if (page === null) return res.status(400).json({ error: 'page must be a positive whole number' });
    if (requestedLimit === null) return res.status(400).json({ error: 'limit must be a positive whole number' });
    const limit = Math.min(requestedLimit, PROMOTERS_MAX_LIMIT);

    let query = db('referral_promoters')
      .leftJoin('customers', 'referral_promoters.customer_id', 'customers.id')
      .select(
        'referral_promoters.*',
        'customers.waveguard_tier',
        'customers.city'
      )
      // Most new customers first, then most referrals sent, then everyone else A to Z (owner 2026-12-27).
      .orderByRaw('COALESCE(referral_promoters.total_referrals_converted, 0) DESC')
      .orderByRaw('COALESCE(referral_promoters.total_referrals_sent, 0) DESC')
      .orderByRaw('LOWER(TRIM(referral_promoters.first_name)), LOWER(TRIM(referral_promoters.last_name))')
      // Tie-break so pages never repeat or skip rows with the same name.
      .orderBy('referral_promoters.id', 'asc');

    if (status !== 'all') query = query.where('referral_promoters.status', status);

    if (search) query = applyListSearch(query, search, PROMOTER_SEARCH);

    // Fetch one extra row to learn whether a next page exists without a
    // second count query that could disagree with the page.
    const offset = (page - 1) * limit;
    const rows = await query.limit(limit + 1).offset(offset);
    const hasMore = rows.length > limit;

    res.json({ promoters: hasMore ? rows.slice(0, limit) : rows, page, limit, hasMore });
  } catch (err) { next(err); }
});

// =========================================================================
// POST /enroll — enroll a customer as promoter
// =========================================================================
router.post('/enroll', async (req, res, next) => {
  try {
    const { customerId } = req.body;
    if (!customerId) return res.status(400).json({ error: 'customerId is required' });

    const result = await engine.resolvePromoter(customerId);
    res.json(result);
  } catch (err) { sendReferralRefusal(err, res, next); }
});

// =========================================================================
// GET /queue — pending referrals
// =========================================================================
router.get('/queue', async (req, res, next) => {
  try {
    const { status } = req.query;
    let query = db('referrals')
      .leftJoin('referral_promoters', 'referrals.promoter_id', 'referral_promoters.id')
      .select(
        'referrals.*',
        'referral_promoters.first_name as promoter_first',
        'referral_promoters.last_name as promoter_last',
        'referral_promoters.customer_phone as promoter_phone',
        'referral_promoters.referral_code as promoter_code'
      )
      .orderBy('referrals.created_at', 'desc');

    if (status) {
      query = query.where('referrals.status', status);
    } else {
      query = query.whereIn('referrals.status', ['pending', 'contacted', 'estimated', 'sms_failed']);
    }

    const referrals = await query;
    res.json({ referrals });
  } catch (err) { next(err); }
});

// =========================================================================
// Inbound referrals: plan customers who
// came in through a referral link or named a referrer, waiting for the office
// to confirm the referrer. services/referral-inbound.js holds the rules.
// =========================================================================
router.get('/inbound', async (req, res, next) => {
  try {
    const items = await inbound.listInboundReferrals();
    // `enabled` stays in the answer only for an installed app shell still running a build that reads it
    // (the service worker keeps old builds); the current page ignores it.
    // `step2`: GATE_REFERRAL_STEP2 is on, so the confirm prompts state the Step 2 rule instead of a flat $25.
    res.json({ enabled: true, items, ...(isEnabled('referralStep2') ? { step2: true } : {}) });
  } catch (err) { next(err); }
});

function sendInboundError(res, err, next) {
  if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
  return next(err);
}

// POST /inbound/:customerId/confirm — the office names the referrer.
router.post('/inbound/:customerId/confirm', async (req, res, next) => {
  try {
    const { customerId } = req.params;
    const referrerCustomerId = String(req.body?.referrerCustomerId || '');
    if (!UUID_RE.test(customerId) || !UUID_RE.test(referrerCustomerId)) {
      return res.status(400).json({ error: 'customerId and referrerCustomerId are required' });
    }
    const result = await inbound.confirmInboundReferral({
      customerId,
      referrerCustomerId,
      reviewedBy: UUID_RE.test(String(req.technicianId || '')) ? req.technicianId : null,
    });
    res.json({ success: true, ...result });
  } catch (err) { sendInboundError(res, err, next); }
});

// POST /inbound/:customerId/dismiss — not a referral; leaves the list for good.
router.post('/inbound/:customerId/dismiss', async (req, res, next) => {
  try {
    const { customerId } = req.params;
    if (!UUID_RE.test(customerId)) return res.status(400).json({ error: 'customerId is required' });
    const result = await inbound.dismissInboundReferral({
      customerId,
      reviewedBy: UUID_RE.test(String(req.technicianId || '')) ? req.technicianId : null,
    });
    res.json({ success: true, ...result });
  } catch (err) { sendInboundError(res, err, next); }
});

// =========================================================================
// Thank-you notes (Step 2): one handwritten note to the member for every friend who books. The rule is in
// services/referral-thank-you-notes.js. The list is the member's name and mailing address; it never carries the
// friend. Nothing is sent from here.
// =========================================================================
router.get('/thank-you-notes', async (req, res, next) => {
  try {
    // One page of 200. ?after= is the nextCursor of the page before ("Show more"); absent or empty: the first
    // page. The service refuses a value that is not one of its cursors (400).
    res.json(await thankYouNotes.listThankYouNotes({ after: req.query.after || null }));
  } catch (err) { sendInboundError(res, err, next); }
});

// POST /thank-you-notes/:referralId/written — the office wrote the note; it leaves the list.
router.post('/thank-you-notes/:referralId/written', async (req, res, next) => {
  try {
    const { referralId } = req.params;
    if (!UUID_RE.test(referralId)) return res.status(400).json({ error: 'referralId is required' });
    const result = await thankYouNotes.markThankYouNoteWritten({
      referralId,
      writtenBy: UUID_RE.test(String(req.technicianId || '')) ? req.technicianId : null,
    });
    res.json({ success: true, ...result });
  } catch (err) { sendInboundError(res, err, next); }
});

// =========================================================================
// PATCH /:id/status — update referral status
// =========================================================================
// Admin-only: the engine whitelists target statuses, locks the row, and
// refuses any transition that would let an already-rewarded referral convert
// again (fail closed; see updateReferralStatus).
router.patch('/:id/status', requireAdmin, async (req, res, next) => {
  try {
    const { status, adminNotes, lostReason } = req.body;
    const result = await engine.updateReferralStatus(req.params.id, { status, adminNotes, lostReason });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
});

// =========================================================================
// POST /:id/convert — convert referral
// =========================================================================
router.post('/:id/convert', async (req, res, next) => {
  try {
    // A box left blank is "not given". Handed on as "", it would clear the customer link, tier and monthly
    // value already stored on the friend's lead.
    const { customerId, tier, monthlyValue } = req.body;
    const result = await engine.convertReferral(req.params.id, {
      customerId: customerId || undefined, tier: tier || undefined, monthlyValue: monthlyValue || undefined,
    });
    res.json(result);
  } catch (err) {
    if (err.message === 'Referral not found') return res.status(404).json({ error: err.message });
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code });
    next(err);
  }
});

// =========================================================================
// POST /submit — admin submits referral on behalf of customer
// =========================================================================
router.post('/submit', async (req, res, next) => {
  try {
    const { promoterId, customerId, name, phone, email, address } = req.body;
    if (!name || !phone) return res.status(400).json({ error: 'Name and phone required' });

    let pid = promoterId;
    let referrerName = null;

    // If customerId provided instead of promoterId, find/create promoter
    // (a household sibling shares the household promoter; the friend still
    // hears from the named customer).
    if (!pid && customerId) {
      const result = await engine.resolvePromoter(customerId);
      pid = result.promoter.id;
      const self = await db('customers').where({ id: customerId }).first('first_name').catch(() => null);
      referrerName = self?.first_name || null;
    }

    if (!pid) return res.status(400).json({ error: 'promoterId or customerId required' });

    const referral = await engine.submitReferral(pid, { name, phone, email, address, source: 'admin', referrerName });
    res.json({ referral });
  } catch (err) { sendReferralRefusal(err, res, next); }
});

// =========================================================================
// PAYOUTS
// =========================================================================

// GET /payouts
router.get('/payouts', async (req, res, next) => {
  try {
    const { status } = req.query;
    let query = db('referral_payouts')
      .leftJoin('referral_promoters', 'referral_payouts.promoter_id', 'referral_promoters.id')
      .select(
        'referral_payouts.*',
        'referral_promoters.first_name',
        'referral_promoters.last_name',
        'referral_promoters.customer_phone'
      )
      .orderBy('referral_payouts.requested_at', 'desc');

    if (status) query = query.where('referral_payouts.status', status);
    const payouts = await query;
    res.json({ payouts });
  } catch (err) { next(err); }
});

// POST /payouts/:id/approve
router.post('/payouts/:id/approve', async (req, res, next) => {
  try {
    const { payoutMethod, adminNotes } = req.body;
    const adminAuditor = req.admin?.email || req.admin?.id || 'admin';

    // Wrap the read+balance-check+update in a transaction with row-level locks
    // so two concurrent approvals can't both succeed and overdraw the balance.
    const result = await db.transaction(async (trx) => {
      const payout = await trx('referral_payouts')
        .where({ id: req.params.id })
        .forUpdate()
        .first();
      if (!payout) {
        const err = new Error('Payout not found');
        err.statusCode = 404;
        throw err;
      }
      if (payout.status === 'applied') {
        const err = new Error('Payout already applied');
        err.statusCode = 409;
        throw err;
      }
      if (!Number.isSafeInteger(payout.amount_cents) || payout.amount_cents <= 0) {
        const err = new Error('Payout amount must be a positive whole number of cents');
        err.statusCode = 400;
        throw err;
      }

      const promoter = await trx('referral_promoters')
        .where({ id: payout.promoter_id })
        .forUpdate()
        .first();
      if (!promoter) {
        const err = new Error('Promoter not found');
        err.statusCode = 404;
        throw err;
      }
      if ((promoter.available_balance_cents || 0) < payout.amount_cents) {
        const err = new Error('Insufficient promoter balance for this payout');
        err.statusCode = 400;
        throw err;
      }

      // Calculate YTD for 1099 tracking inside the txn
      const year = new Date().getFullYear();
      const ytd = await trx('referral_payouts')
        .where({ promoter_id: payout.promoter_id, status: 'applied' })
        .whereRaw('EXTRACT(YEAR FROM processed_at) = ?', [year])
        .sum('amount_cents as total')
        .first();
      const ytdTotal = parseInt(ytd?.total || 0) + payout.amount_cents;

      await trx('referral_payouts').where({ id: req.params.id }).update({
        status: 'applied',
        payout_method: payoutMethod || payout.method || 'service_credit',
        admin_notes: adminNotes,
        processed_at: new Date(),
        processed_by: adminAuditor,
        tax_year: year,
        ytd_total_at_payout: ytdTotal,
        requires_1099: ytdTotal >= form1099ThresholdCents(year), // $600 through 2025, $2,000 from 2026
      });

      // Deduct exact balance — no GREATEST() floor since we already verified it.
      await trx('referral_promoters').where({ id: payout.promoter_id }).update({
        total_paid_out_cents: db.raw('total_paid_out_cents + ?', [payout.amount_cents]),
        available_balance_cents: db.raw('available_balance_cents - ?', [payout.amount_cents]),
        referral_balance_cents: db.raw('referral_balance_cents - ?', [payout.amount_cents]),
        updated_at: new Date(),
      });

      return { ok: true };
    });

    res.json({ success: true, ...result });
  } catch (err) {
    if (err.statusCode) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    next(err);
  }
});

// POST /payouts/:id/request — promoter requests payout (admin can also trigger)
router.post('/payouts/:id/request', async (req, res, next) => {
  try {
    const promoterId = req.params.id;
    const { amount, method } = req.body;

    const promoter = await db('referral_promoters').where({ id: promoterId }).first();
    if (!promoter) return res.status(404).json({ error: 'Promoter not found' });

    const settings = await engine.getSettings();
    const requestAmount = amount === undefined || amount === null || amount === ''
      ? promoter.available_balance_cents
      : (typeof amount === 'string' && amount.trim() !== '' ? Number(amount) : amount);

    // A payout is always a positive whole number of cents, whatever the minimum says.
    if (!Number.isSafeInteger(requestAmount) || requestAmount <= 0) {
      return res.status(400).json({ error: 'Payout amount must be a positive whole number of cents' });
    }
    if (requestAmount < settings.min_payout_cents) {
      return res.status(400).json({ error: `Minimum payout is $${(settings.min_payout_cents / 100).toFixed(2)}` });
    }
    if (requestAmount > (promoter.available_balance_cents || 0)) {
      return res.status(400).json({ error: 'Insufficient balance' });
    }

    const [payout] = await db('referral_payouts').insert({
      promoter_id: promoterId,
      amount_cents: requestAmount,
      method: method || 'service_credit',
      status: 'pending',
    }).returning('*');

    res.json({ payout });
  } catch (err) { next(err); }
});

// =========================================================================
// SETTINGS
// =========================================================================

// GET /settings
router.get('/settings', async (req, res, next) => {
  try {
    const settings = await engine.getSettings();
    // `step2`: GATE_REFERRAL_STEP2 is on, so the Settings tab shows the four Step 2 member numbers.
    res.json({ settings, ...(isEnabled('referralStep2') ? { step2: true } : {}) });
  } catch (err) { next(err); }
});

// PUT /settings
router.put('/settings', async (req, res, next) => {
  try {
    const settings = await engine.updateSettings(req.body);
    res.json({ settings });
  } catch (err) {
    if (err.statusCode === 400) return res.status(400).json({ error: err.message, code: err.code });
    next(err);
  }
});

// =========================================================================
// GET /analytics — program analytics
// =========================================================================
router.get('/analytics', async (req, res, next) => {
  try {
    const { startDate, endDate } = req.query;
    const start = startDate ? new Date(startDate) : undefined;
    const end = endDate ? new Date(endDate) : undefined;
    const analytics = await engine.getProgramAnalytics(start, end);
    res.json(analytics);
  } catch (err) { next(err); }
});

// GET /charts?period= — the charts of the Overview tab
router.get('/charts', sendCharts('6m', (period) => require('../services/referral-charts').referralCharts(period)));

module.exports = router;
