/**
 * Intelligence Bar — send Stripe money to the bank, or cancel a payout still pending
 * server/services/intelligence-bar/payout-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to money actions, owner login only). send_payout runs the Banking page's own
 * handlers (POST /admin/banking/payouts/standard and /instant, admin-banking.js requestPayoutFromBar); cancel_payout runs
 * StripeBanking.cancelPayout, which has no page button. While the gate is on these replace the request_* and
 * cancel_pending_payout tools the bar could list but never run (action-registry.js GATED_ACTIONS).
 *
 * Always a confirm card, owner login only (FULL_ACCESS_TWO_STEP_TOOL_NAMES), never owner-direct, platform path only,
 * dark behind GATE_IB_PAYOUTS.
 *
 *   unconfirmed -> a PREVIEW: Stripe is only read. `_version` pins the amount, speed, balance and next payout shown.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then sends once.
 * One payout per card: the Stripe idempotency key is made from the payout asked for and the newest recorded try, so the same
 * card, or two alike, can only finish the same payout. A payout whose outcome is unknown is reported as unknown, never as failed.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const StripeBanking = require('../stripe-banking');
const { dateOnlyString } = require('../../utils/date-only');

const INSTANT_FEE_RATE = 0.015;
const UNRESOLVED_MS = 24 * 60 * 60 * 1000;
// As the Banking page: only these answers prove Stripe made no payout.
const REFUSED = new Set([400, 401, 402, 403, 404]);

const PAYOUT_TOOLS = [
  {
    name: 'send_payout',
    description: `Send money from the Stripe balance to the linked bank account: the Banking page's payout. The first call returns a PREVIEW and moves nothing; the owner approves on the confirmation card. Owner login only.
Give speed, and either amount (dollars) or full_balance true. standard has no instant fee and follows Stripe's usual bank timing; instant costs about 1.5% and usually arrives in minutes. Use standard unless the owner asked for instant. Never guess the amount: ask.
Refused: more than the balance available at that speed, and an amount whose earlier try was never confirmed.
Use for: "send $500 to the bank", "pay out everything", "instant payout of $1,200".`,
    input_schema: {
      type: 'object',
      properties: {
        speed: { type: 'string', enum: ['standard', 'instant'], description: 'standard unless the owner asked for instant' },
        amount: { type: 'number', exclusiveMinimum: 0, description: 'Dollars to send. Not with full_balance.' },
        full_balance: { type: 'boolean', description: 'true = everything available at that speed. Not with amount.' },
      },
      required: ['speed'],
    },
    _sideEffects: true,
  },
  {
    name: 'cancel_payout',
    description: `Cancel ONE payout that Stripe still shows as pending; the money stays in the Stripe balance. The first call returns a PREVIEW and changes nothing; the owner approves on the confirmation card. Owner login only.
Leave payout_id out unless you know it: with one cancellable payout it is used, with several the call returns the list to choose from.
Refused: an instant payout, one on Stripe's own schedule, and one already on its way, paid, failed or cancelled.
Use for: "cancel that payout", "stop the payout before it goes out".`,
    input_schema: {
      type: 'object',
      properties: { payout_id: { type: 'string', description: 'The Stripe payout id (po_…), when known' } },
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const toCents = (value) => Math.round((Number(value) || 0) * 100);
const dollars = (cents) => `$${(cents / 100).toFixed(2)}`;
// Stripe's arrival date is a calendar day stored at midnight UTC; stripe-banking hands it over as ISO text.
const arrivalDay = (iso) => (iso ? dateOnlyString(iso) : null);

// ── send_payout ─────────────────────────────────────────────────

function sendCents(input, available) {
  if ((input.full_balance === true) === (input.amount != null)) return refusal('Say either a dollar amount or the full balance, not both.', 'amount_required');
  const cents = input.full_balance === true ? available : toCents(input.amount);
  if (input.amount != null && Math.abs(input.amount * 100 - cents) > 1e-6) return refusal('The amount must be in dollars and cents.', 'invalid_amount');
  if (cents <= 0) return refusal(`Nothing is available for ${input.speed === 'instant' ? 'an instant' : 'a standard'} payout.`, 'nothing_available');
  if (cents > available) return refusal(`Only ${dollars(available)} is available for ${input.speed === 'instant' ? 'an instant' : 'a standard'} payout.`, 'over_balance');
  return { cents };
}

const attempts = () => db('stripe_payout_idempotency_attempts');

// A try at this same payout that never got an answer may still have paid out.
async function unresolvedTry(method, cents) {
  const row = await attempts().where({ method, amount_cents: cents, status: 'attempted' }).orderBy('created_at', 'desc').first('created_at');
  return Boolean(row) && Date.now() - new Date(row.created_at).getTime() < UNRESOLVED_MS;
}

async function payoutKey(method, cents) {
  const newest = await attempts().orderBy('created_at', 'desc').first('id');
  return `ibp_${crypto.createHash('sha256').update(`${method}:${cents}:${newest?.id || 'first'}`).digest('hex').slice(0, 40)}`;
}

async function buildSendPlan(input) {
  const { speed } = input;
  if (!['standard', 'instant'].includes(speed)) return refusal('Say standard or instant.', 'invalid_speed');
  const balance = await StripeBanking.getBalance();
  const available = toCents(speed === 'instant' ? balance.total_instant_available : balance.total_available);
  const amount = sendCents(input, available);
  if (amount.error) return amount;
  if (await unresolvedTry(speed, amount.cents)) {
    return refusal(`An earlier ${speed} payout of ${dollars(amount.cents)} was never confirmed, so it may have gone through. Check Stripe payouts first.`, 'payout_unresolved');
  }
  const next = balance.next_payout && { id: balance.next_payout.id, cents: toCents(balance.next_payout.amount), day: arrivalDay(balance.next_payout.arrival_date) };
  return {
    preview: true,
    tool: 'send_payout',
    speed,
    amount: dollars(amount.cents),
    fee_estimate: speed === 'instant' ? dollars(Math.round(amount.cents * INSTANT_FEE_RATE)) : null,
    available: dollars(available),
    left_after: dollars(available - amount.cents),
    already_on_the_way: next ? `${dollars(next.cents)}${next.day ? `, due ${next.day}` : ''}` : null,
    _version: { speed, cents: amount.cents, available, next: next || null, key: await payoutKey(speed, amount.cents) },
    note: 'PREVIEW ONLY: no money has moved. Confirm sends exactly this amount once.',
  };
}

const sent = (plan, payoutId, day) => ({
  success: true, payout_id: payoutId, amount: plan.amount,
  note: `${plan.amount} is on its way to the bank${day ? `, due ${day}` : ''}.`,
});

// Any answer but success. The recorded try says whether Stripe was asked at all, and whether it made the payout.
async function afterFailedSend(plan, status, reason) {
  const row = await attempts().where({ idempotency_key: plan._version.key }).first('status', 'stripe_payout_id').catch(() => ({ status: 'unreadable' }));
  if (row?.status === 'succeeded') return sent(plan, row.stripe_payout_id, null);
  if (!row || (row.status === 'attempted' && REFUSED.has(status))) {
    return { failed: true, code: 'payout_refused', error: `No money was sent: ${reason || 'the payout could not be started'}` };
  }
  return { outcome_unknown: true, code: 'execution_interrupted', error: 'The payout may or may not have gone through. Check Stripe payouts before trying again.' };
}

async function commitSend(plan, actor) {
  let result;
  try {
    result = await require('../../routes/admin-banking').requestPayoutFromBar({
      method: plan.speed, amount: (plan._version.cents / 100).toFixed(2), idempotencyKey: plan._version.key, actor,
    });
  } catch (err) {
    logger.error(`[intelligence-bar:payout] payout threw (${err.code || err.name || 'error'})`);
    return afterFailedSend(plan, null, null);
  }
  if (result.status !== 200) return afterFailedSend(plan, result.status, result.json?.error);
  logger.info(`[intelligence-bar:payout] sent payout ${result.json.payout_id}`);
  return sent(plan, result.json.payout_id, arrivalDay(result.json.arrival_date));
}

// ── cancel_payout ───────────────────────────────────────────────

const listed = (p) => ({ payout_id: p.id, amount: dollars(toCents(p.amount)), arrives: arrivalDay(p.arrival_date) });

async function buildCancelPlan(input) {
  const { payouts } = await StripeBanking.listPendingPayouts(100);
  const open = input.payout_id ? payouts.filter((p) => p.id === input.payout_id) : payouts;
  if (!open.length) return refusal('No payout like that can still be cancelled. Instant payouts, scheduled payouts and ones already on their way can’t be.', 'nothing_to_cancel');
  if (open.length > 1) return refusal('More than one payout can be cancelled. Ask which one, then call again with its payout_id.', 'payout_choice_required', { payouts: open.slice(0, 10).map(listed) });
  const payout = listed(open[0]);
  return { preview: true, tool: 'cancel_payout', ...payout, _version: payout, note: 'PREVIEW ONLY: nothing was cancelled.' };
}

async function commitCancel(plan, actor) {
  try {
    await StripeBanking.cancelPayout(plan.payout_id, { idempotencyKey: `ibc_${plan.payout_id}`, requestedBy: actor });
  } catch (err) {
    // cancelPayout's own refusals (409) and Stripe's 4xx answers cancelled nothing.
    if (err.status === 409 || REFUSED.has(err.status)) return { failed: true, code: 'cancel_refused', error: `The payout was not cancelled: ${err.message}` };
    return { outcome_unknown: true, code: 'execution_interrupted', error: 'The payout may or may not have been cancelled. Check Stripe payouts.' };
  }
  return { success: true, payout_id: plan.payout_id, note: `The ${plan.amount} payout is cancelled. The money stays in the Stripe balance.` };
}

// ── shared ──────────────────────────────────────────────────────

const HANDLERS = {
  send_payout: { build: buildSendPlan, commit: commitSend },
  cancel_payout: { build: buildCancelPlan, commit: commitCancel },
};

async function commit(handler, input, actionContext) {
  const pinned = input._verified_payout_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await handler.build(input);
  if (plan.error) return refusal(`Nothing was done: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The balance or payouts changed after the card was shown, so nothing was done. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  return handler.commit(plan, actionContext.technicianId || null);
}

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const lines = preview.tool === 'cancel_payout' ? [
    `Cancel the ${preview.amount} payout${preview.arrives ? ` due ${preview.arrives}` : ''}`,
    'The money stays in the Stripe balance.',
  ] : [
    `Send ${preview.amount} from Stripe to the linked bank account`,
    preview.speed === 'instant'
      ? `Instant: Stripe’s fee is about ${preview.fee_estimate} (1.5%). It usually arrives in minutes and can’t be cancelled.`
      : 'Standard: no instant fee. It arrives on Stripe’s usual bank timing.',
    `${preview.available} is available at this speed. ${preview.left_after} stays.`,
    preview.already_on_the_way && `Another payout is already on its way: ${preview.already_on_the_way}.`,
  ];
  return lines.filter(Boolean).map((text) => ({ kind: 'billing', text }));
}

async function executePayoutTool(toolName, input = {}, actionContext = {}) {
  const handler = HANDLERS[toolName];
  if (!handler) return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Payouts from the bar are limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibPayoutsLive()) return refusal('Payouts from the bar are switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(handler, input, actionContext) : await handler.build(input);
  } catch (err) {
    logger.error(`[intelligence-bar:payout] ${toolName} failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'payout_failed', error: 'This could not be checked with Stripe, so nothing was done.' }
      : { error: 'Could not prepare this: Stripe did not answer.' };
  }
}

module.exports = { PAYOUT_TOOLS, executePayoutTool, cardLines };
