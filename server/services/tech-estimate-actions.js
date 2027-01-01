/**
 * What a technician does with an estimate already out, from their Estimates list (owner 2026-12-30: "the same screens we do, but
 * for their clients"): follow up, extend, mark won or lost, give a reason, delete a draft. Only for a customer on their route,
 * and marking won only with "Can handle billing", because it turns the plan on. An estimate for several homes, or a commercial
 * proposal, stays with the office: either can reach a home or a payer that is not on the technician's route.
 */
const db = require('../models/db');
const logger = require('./logger');
const scope = require('./technician-visit-scope');
const { estimateRow, namedToTechnicians, routeCustomers, withOffice } = require('./tech-own-estimates');
const { techHandlesBilling, alertTechBilling } = require('./tech-billing');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const OPEN = [['GET', '/follow-up-draft'], ['POST', '/follow-up'], ['POST', '/extend'], ['POST', '/mark-accepted'], ['PATCH', ''], ['DELETE', '']]
  .map(([method, action]) => ({ method, pattern: new RegExp(`^/(${UUID})${action}/?$`, 'i'), won: action === '/mark-accepted' }));
const REASON_FIELDS = ['disposition', 'dispositionNote', 'declineReason', 'competitorName', 'competitorPrice'];

const SENT_TO = ['customer_id', 'customer_phone', 'customer_email', 'token'];
const NOT_BILLING = 'Only someone who handles billing can mark an estimate won. Ask the office.';
const WITH_OFFICE = 'The office handles this estimate. Ask them.';
const JUST_WENT = 'A follow-up just went out for this estimate. Wait a minute.';
const refusal = (statusCode, message) => Object.assign(new Error(message), { statusCode, isOperational: true });
const pick = (from, fields) => Object.fromEntries(fields.filter((field) => from?.[field] !== undefined).map((field) => [field, from[field]]));

// Their own switches, read now: "Can create estimates", and for a win "Can handle billing" too.
async function mayUseEstimates(req, conn = db) {
  const tech = require('../config/feature-gates').walkupTechEstimateLive()
    && await conn('technicians').where({ id: req.technicianId, active: true }).first('can_create_estimates', 'can_manage_billing');
  return { estimates: tech?.can_create_estimates === true, wins: techHandlesBilling(req) && tech?.can_manage_billing === true };
}

const ownEstimate = (req, id) => namedToTechnicians(db('estimates as e'), 'e').where('e.id', id)
  .whereIn('e.customer_id', routeCustomers(req.technicianId)).first('e.estimate_group_id', 'e.estimate_data', 'e.last_send_error');

// What a technician may ask for: a loss and its reason, or a plain win. Nothing else about the estimate.
function limitBody(req, { won }) {
  if (won) { req.shownPrice = req.body; req.body = { source: 'verbal_yes' }; }
  if (req.method === 'PATCH') req.body = { ...pick(req.body, REASON_FIELDS), ...(req.body?.status === 'declined' ? { status: 'declined' } : {}) };
}

async function technicianRefusal(req, route) {
  const may = await mayUseEstimates(req);
  const estimate = may.estimates && await ownEstimate(req, req.path.match(route.pattern)[1]);
  if (!estimate) return refusal(404, 'Estimate not found');
  if (withOffice(estimate)) return refusal(409, WITH_OFFICE);
  return route.won && !may.wins ? refusal(403, NOT_BILLING) : null;
}

// In place of requireAdmin on the estimates router: the routes above for a technician, everything else for an admin.
async function estimateAccess(req, res, next) {
  const route = scope.isTechnicianRequest(req) && OPEN.find(({ method, pattern }) => method === req.method && pattern.test(req.path));
  if (!route) return require('../middleware/admin-auth').requireAdmin(req, res, next);
  try {
    const refused = await technicianRefusal(req, route);
    if (refused) return res.status(refused.statusCode).json({ error: refused.message });
    limitBody(req, route);
    return next();
  } catch (err) { return next(err); }
}

// A walk-up quote goes out so many times and no more (tech-walkup-estimates.js). A follow-up and an extension's text are sends too.
// `by` is -1 to give one back.
async function countWalkupSend(trx, id, by = 1) {
  const { WALKUP_MAX_SENDS } = require('./tech-walkup-estimates');
  const intake = await trx('tech_walkup_intakes').where({ estimate_id: id }).orderBy('created_at', 'desc').first('id');
  if (intake && !await trx('tech_walkup_intakes').where({ id: intake.id }).whereRaw('send_count + ? BETWEEN 0 AND ?', [by, WALKUP_MAX_SENDS]).increment('send_count', by) && by > 0) {
    throw refusal(409, 'This quote has gone out as many times as it may. Ask the office.');
  }
}

// In a write's own transaction, on the locked estimate (the estimate before the customer, as an accept locks them): every rule
// above is asked again, and holds until the write commits.
async function fenceOwnEstimate(trx, req, seen, { won = false } = {}) {
  if (!scope.isTechnicianRequest(req)) return;
  const estimate = await namedToTechnicians(trx('estimates as e'), 'e').where('e.id', seen.id).forUpdate().first('e.*');
  const may = await mayUseEstimates(req, trx);
  if (!estimate || !may.estimates || !await scope.lockOwnCustomer(trx, req, estimate.customer_id)) throw refusal(404, 'Estimate not found');
  if (withOffice(estimate)) throw refusal(409, WITH_OFFICE);
  if (won && !may.wins) throw refusal(403, NOT_BILLING);
  // What goes out next is addressed from the row read before the lock, so that row must still be this one.
  if (SENT_TO.some((field) => estimate[field] !== seen[field])) throw refusal(409, 'This estimate just changed. Refresh and try again.');
}

// The same for an extension, asked at its write and again (`sending`) as its text and email are claimed.
async function fenceExtension(trx, req, seen, { sending = false } = {}) {
  if (!scope.isTechnicianRequest(req)) return;
  await module.exports.fenceOwnEstimate(trx, req, seen);
  const estimate = await trx('estimates').where({ id: seen.id }).first();
  if (!require('./estimate-extension').isExtendEligibleRow(estimate)) throw refusal(409, 'This estimate is not out with the customer.');
  if (sending) await countWalkupSend(trx, seen.id);
}

// The send counted there is given back when neither the text nor the email could have gone.
const NO_TEXT = ['no_phone', 'template_missing', 'typed_phone_pre_accept', 'sms_gate_off'];
const NEVER_CLAIMED = ['silent', 'off_surface_before_notification'];
async function settleExtension(req, estimate, { smsResult: text, emailResult: email }) {
  if (!scope.isTechnicianRequest(req) || NEVER_CLAIMED.includes(text.reason)) return;
  const textStayed = !text.sent && (NO_TEXT.includes(text.reason) || certaintyOf(text) === 'not_sent');
  if (!textStayed || email.sent || email.reason === 'email_error') return;
  // The extension is saved: a count that stays one too high never reports it as failed.
  await countWalkupSend(db, estimate.id, -1).catch((err) => logger.warn(`[tech-estimates] send count kept for ${estimate.id} (${err.code || err.message})`));
}

// A save of the office's that a technician may make too: theirs inside a transaction that asks every rule first, the office's as before.
async function saveOwn(req, estimate, save, database = null) {
  if (!scope.isTechnicianRequest(req)) return save(null);
  const fenced = async (trx) => { await fenceOwnEstimate(trx, req, estimate); return save(trx); };
  return database ? fenced(database) : db.transaction(fenced);
}

// Sent or opened, and not a quote the customer started that nobody sent them: those never get a follow-up.
async function assertOut(trx, id) {
  const now = await trx('estimates').where({ id }).first('status', 'source', 'estimate_data');
  const out = ['sent', 'viewed'].includes(now.status) && !require('./self-serve-estimates').isUndeliveredSelfServe(now.source, now.estimate_data)
    && !require('../utils/estimate-claim-sql').estimateOffCustomerSurface(now);
  if (!out) throw refusal(409, 'This estimate is not out with the customer.');
}

// One follow-up text a minute, whoever taps, so two taps never send two.
const claimFollowUp = (req, estimate) => db.transaction(async (trx) => {
  await fenceOwnEstimate(trx, req, estimate);
  if (scope.isTechnicianRequest(req)) await assertOut(trx, estimate.id).then(() => countWalkupSend(trx, estimate.id));
  const claim = new Date();
  const claimed = await trx('estimates').where({ id: estimate.id })
    .whereRaw("(last_follow_up_at IS NULL OR last_follow_up_at < now() - interval '1 minute')").update({ last_follow_up_at: claim });
  if (!claimed) throw refusal(409, JUST_WENT);
  return claim;
});
const certaintyOf = (result) => require('./messaging/send-customer-message').classifyDeliveryCertainty(result);
// Given back only for a text that surely did not go, and only while the turn is still this one's.
async function releaseFollowUp(estimate, claim, result) {
  if (certaintyOf(result) !== 'not_sent') return 0;
  return db('estimates').where({ id: estimate.id, last_follow_up_at: claim }).update({ last_follow_up_at: estimate.last_follow_up_at || null });
}

// Sends with the turn taken as the last check before the provider, and every rule and the address
// asked once more at the provider itself. The checks can run again for the same text (the app first, then a text): one turn covers both.
async function sendInTurn(req, estimate, send) {
  let claim = null;
  let result = {};
  const verdict = (check) => async (at) => {
    try {
      await check(at);
      return { ok: true };
    } catch (err) {
      if (!err.isOperational) throw err;
      return { ok: false, code: 'FOLLOW_UP_REFUSED', reason: err.message };
    }
  };
  try {
    result = await send({
      preDispatchCheck: verdict(async () => { claim = claim || await claimFollowUp(req, estimate); }),
      preSendCheck: verdict(async ({ database } = {}) => {
        await saveOwn(req, estimate, (trx) => trx && assertOut(trx, estimate.id), database);
        // Prepared for over a minute, and someone else has the turn now.
        if (claim && !await (database || db)('estimates').where({ id: estimate.id, last_follow_up_at: claim }).first('id')) throw refusal(409, JUST_WENT);
      }),
    });
    // A text the sender held back can still answer "sent".
    if (certaintyOf(result) === 'not_sent') result = { ...result, sent: false };
    return result;
  } catch (err) {
    result = err.providerOutcome;
    throw err;
  } finally {
    if (claim && !result?.sent && await releaseFollowUp(estimate, claim, result) && scope.isTechnicianRequest(req)) await countWalkupSend(db, estimate.id, -1);
  }
}

// The office's page closes a lost estimate's lead with it. For a technician, who has no leads, the server does. The loss stands
// when this fails: the lead is still open for the office.
async function closeLeadOfLoss(req, estimate) {
  if (!scope.isTechnicianRequest(req) || req.body.status !== 'declined') return;
  const { LEAD_LOST_REASON } = require('../../shared/estimate-call-today.cjs');
  const { applyOpenLeadPredicate } = require('./lead-statuses');
  const { leadMatchesEstimateContact } = require('./lead-estimate-link');
  const open = (q) => applyOpenLeadPredicate(q.where({ estimate_id: estimate.id }));
  try {
    const saved = await db('estimates').where({ id: estimate.id }).first('disposition', 'competitor_name');
    const leads = await db('leads').whereNull('deleted_at').modify(open).select('id', 'customer_id', 'phone', 'email');
    for (const lead of leads.filter((row) => leadMatchesEstimateContact(row, estimate))) {
      await require('./lead-attribution').markLost(lead.id, {
        reason: LEAD_LOST_REASON[saved.disposition] || 'other', competitor: saved.competitor_name,
        onlyIf: (q) => open(q).whereRaw('(customer_id, phone, email) IS NOT DISTINCT FROM (?, ?, ?)', [lead.customer_id, lead.phone, lead.email]),
      });
    }
  } catch (err) { logger.warn(`[tech-estimates] lead of lost estimate ${estimate.id} left open (${err.code || err.message})`); }
}

// PATCH's save, and what follows a technician's loss once it is in.
async function saveEdit(req, estimate, save) {
  const saved = await saveOwn(req, estimate, save);
  if (saved) await closeLeadOfLoss(req, estimate);
  return saved;
}

// The customer said yes to the price on the technician's screen, so an estimate repriced since then is not won.
function assertShownPrice({ shownPrice = {} }, estimate) {
  const now = estimateRow(estimate);
  if (['monthlyTotal', 'oneTimeTotal'].some((total) => (shownPrice[total] ?? null) !== now[total])) {
    throw refusal(409, 'The price on this estimate just changed. Refresh and look again.');
  }
}

// A technician's win: every rule is asked again as the last step before it commits, and the admins hear about it.
const winOnRoute = (req) => (scope.isTechnicianRequest(req) ? {
  beforeConvert: async (_trx, { estimate }) => assertShownPrice(req, estimate),
  beforeCommit: (trx, { estimate }) => fenceOwnEstimate(trx, req, estimate, { won: true }),
} : {});
const bellForWin = (req, result) => (result.alreadyAccepted ? null
  : alertTechBilling(req, { customerId: result.estimate?.customer_id, estimateId: result.estimate?.id, what: 'won estimate', did: 'marked it won' }));

// A technician's answer is that it worked, and what to know: never the converted customer, plan or invoice rows.
const winForCaller = (req, result) => ({ success: true, ...(scope.isTechnicianRequest(req) ? pick(result, ['alreadyAccepted', 'warnings']) : result) });

module.exports = { estimateAccess, fenceOwnEstimate, fenceExtension, settleExtension, saveEdit, sendInTurn, releaseFollowUp, winOnRoute, bellForWin, winForCaller };
