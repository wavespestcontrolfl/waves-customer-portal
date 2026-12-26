'use strict';

/**
 * Cancel-flow C1/C2 — executors for an ACCEPTED resolution card.
 *
 * The engine (resolve.js + templates.js) only ever DESCRIBES an action
 * ({ type, ...params }); nothing here runs until the customer accepts the
 * card and the accept route has minted a committed + accepted
 * cancellation_cases row. Every executor:
 *  - is deterministic and idempotent per case (dedupe keys carry the case id),
 *  - never creates a contract, term, or fee (ground rule §1.4),
 *  - returns { effects: [customer-facing sentences], ...data } and throws a
 *    coded error when the action cannot be honored — the accept route then
 *    reports a truthful failure instead of a false receipt.
 *
 * Money (retention_offer) is the last resort and goes through the ledger's
 * own fail-closed grant; fixes (re-service, preferences, owner contact,
 * transfer, Away Mode, hold) are cheap office/task writes or existing
 * mechanisms — never a parallel booking path.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { familyLabel } = require('./templates');

function codedError(code, message, extra = {}) {
  const err = new Error(message || code);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

const labelOf = (key) => familyLabel(key) || String(key || '').replace(/_/g, ' ');

async function timelineNote(customerId, subject, body) {
  try {
    await db('customer_interactions').insert({ customer_id: customerId, interaction_type: 'note', subject, body });
  } catch (err) {
    logger.warn(`[cancel-actions] timeline note failed for ${customerId}: ${err.message}`);
  }
}

const CANCEL_ASK_TITLES = Object.freeze({
  owner_call: 'Call a customer from cancel flow',
  owner_text: 'Text a customer from cancel flow',
  transfer_request: 'Review a plan transfer request',
  configure_services: 'Reprice a customer plan',
  book_reservice: 'Book a free re-service',
  program_change: 'Review a program change',
});

function pushCancelFlowAsk({ customerId, caseId, kind, link }) {
  try {
    const { pushPortalAsk, customerShortName } = require('../portal-ask-push');
    void customerShortName(customerId).then((short) => pushPortalAsk({
      itemKey: `cancel-resolution:${kind}:${caseId}`,
      title: CANCEL_ASK_TITLES[kind] || 'Review a portal cancel-flow request',
      body: `${short} submitted a request in the portal`,
      link: link || `/admin/customers?customerId=${encodeURIComponent(customerId)}`,
      customerId,
    })).catch((err) => {
      logger.warn(`[cancel-actions] portal push failed for ${kind}:${caseId}: ${err?.message || 'error'}`);
    });
  } catch (err) {
    logger.warn(`[cancel-actions] portal push failed for ${kind}:${caseId}: ${err?.message || 'error'}`);
  }
}

// Owner-facing task with a per-case dedupe key: accepting the same card
// twice (double tap, retry) never raises two bells.
async function ownerTask({ customerId, caseId, kind, title, body, link = null, metadata = {} }) {
  const { notifyAdmin } = require('../notification-service');
  const row = await notifyAdmin('customer_retention', title, body, {
    icon: 'user-check',
    bell: true,
    link: link || `/admin/customers?customerId=${customerId}`,
    dedupeKey: `cancel_resolution:${kind}:${caseId}`,
    metadata: { kind, customerId, cancellationCaseId: caseId, ...metadata },
  });
  if (!row || !row.id) throw codedError('owner_task_failed', 'Could not open the office task');
  if (!row.deduped && !row.suppressed) {
    pushCancelFlowAsk({ customerId, caseId, kind, link });
  }
  return row;
}

/* ------------------------------------------------------------------ */
/* retention_offer                                                      */
/* ------------------------------------------------------------------ */
async function executeRetentionOffer({ customerId, caseRow, action }) {
  const { grantRetentionOffer } = require('./retention-offer');
  const familyKey = action.familyKey;
  if (!familyKey) throw codedError('retention_offer_family_missing', 'The offer is missing its service');
  const offer = await grantRetentionOffer({
    customerId, cancellationCaseId: caseRow.id, familyKey, reasonCode: caseRow.reason_code,
  });
  const pct = Number(offer.percent_off);
  return {
    offerId: offer.id,
    effects: [
      `${pct}% off your next ${offer.max_charges} ${labelOf(familyKey)} charges, up to $${Number(offer.cap_amount).toFixed(0)} total, taken off each invoice as its own line.`,
      'Nothing else changes: same visits, same WaveGuard level, no term, and you can still cancel any time.',
    ],
  };
}

/* ------------------------------------------------------------------ */
/* book_reservice — hand the customer the existing re-service picker    */
/* ------------------------------------------------------------------ */
async function executeBookReservice({ customerId, caseRow, action }) {
  const { reserviceStreamlineAccess } = require('../reservice-link');
  const lane = action.lane || null;
  const access = await reserviceStreamlineAccess(customerId);
  const laneOk = access && (!lane || access.lanes.some((l) => (typeof l === 'string' ? l : l?.lane) === lane));
  if (access && laneOk) {
    const url = `/reservice/${access.token}`;
    await timelineNote(customerId, `Re-service accepted from the cancel flow (${lane || 'plan'})`,
      `Case ${caseRow.id}. Customer sent to the re-service picker${action.programChange ? ' with a program change flagged for our owner' : ''}.`);
    if (action.programChange) {
      await ownerTask({
        customerId, caseId: caseRow.id, kind: 'program_change',
        title: 'Cancel flow: customer accepted a re-service with a program change',
        body: `Review the ${lane || 'pest'} program before the next visit — repeat callbacks drove this. Case ${caseRow.id}.`,
      });
    }
    return { reserviceUrl: url, effects: ['Pick your re-service time on the next screen — there is no charge for it.', 'Our owner reviews your visit history before coming out.'] };
  }
  // No self-serve lane available: file the request so the office books it.
  const category = lane === 'lawn' ? 'lawn_concern' : 'pest_issue';
  const [row] = await db('service_requests').insert({
    customer_id: customerId,
    category,
    subject: 'Re-service requested from the cancel flow',
    description: `Customer accepted the free re-service card (case ${caseRow.id}). Book the callback${action.programChange ? ' and review the program' : ''}.`,
    urgency: 'routine',
    status: 'new',
  }).returning('id');
  await ownerTask({
    customerId, caseId: caseRow.id, kind: 'book_reservice',
    title: 'Cancel flow: book a free re-service',
    body: `Customer accepted the re-service card. Service request ${row?.id || ''}.`,
  });
  return { serviceRequestId: row?.id || null, effects: ['We will text you within 1 business day to book the free re-service.'] };
}

/* ------------------------------------------------------------------ */
/* owner_call / owner_text / transfer_request / configure_services      */
/* ------------------------------------------------------------------ */
async function executeOwnerContact({ customerId, caseRow, action, params }) {
  const wantsText = action.type === 'owner_text';
  await ownerTask({
    customerId, caseId: caseRow.id, kind: action.type,
    title: wantsText ? 'Cancel flow: customer asked for a text from you' : 'Cancel flow: customer asked for a call from you',
    body: `Reason: ${caseRow.reason_code || 'not given'}. ${params?.note ? `Customer note: ${String(params.note).slice(0, 300)}` : ''}`.trim(),
    metadata: { configure: action.configure === true },
  });
  return { effects: [wantsText ? 'Our owner will text you personally — usually the same day.' : 'Our owner will call you before your next visit.'] };
}

async function executeTransferRequest({ customerId, caseRow, params }) {
  const address = String(params?.newAddress || '').trim().slice(0, 400);
  if (!address) throw codedError('transfer_address_required', 'We need the new address to transfer the plan');
  await ownerTask({
    customerId, caseId: caseRow.id, kind: 'transfer_request',
    title: 'Cancel flow: WaveGuard transfer request',
    body: `Customer is moving and wants to take WaveGuard along. New address: ${address}. Reprice before approving; tenure and setup-fee waiver carry.`,
    metadata: { newAddress: address },
  });
  await timelineNote(customerId, 'Transfer request from the cancel flow', `Case ${caseRow.id}. New address on the office task.`);
  return { effects: ['Transfer request received. We price the new home first, then confirm with you — nothing changes until you approve it.'] };
}

async function executeConfigureServices({ customerId, caseRow, action, params }) {
  const keep = Array.isArray(params?.keepFamilies) ? params.keepFamilies.filter(Boolean) : [];
  await ownerTask({
    customerId, caseId: caseRow.id, kind: 'configure_services',
    title: 'Cancel flow: customer wants to keep some services',
    body: `Keep: ${keep.length ? keep.map(labelOf).join(', ') : 'not specified'}${action.suggest ? ` (suggested: ${action.suggest})` : ''}. Reprice the remaining plan and confirm.`,
    metadata: { keepFamilies: keep },
  });
  return { effects: ['We will reprice the services you keep and text you the new total to approve before anything changes.'] };
}

/* ------------------------------------------------------------------ */
/* set_preferences — writes the same allowlisted fields the portal does  */
/* ------------------------------------------------------------------ */
// EXACTLY the property_preferences enums (migrations 20260401000005, 20261226150000): the
// column rejects anything else, so the card must never offer it (codex r2 P1).
const PREFERRED_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const PREFERRED_TIMES = ['early_morning', 'morning', 'midday', 'afternoon'];

async function executeSetPreferences({ customerId, caseRow, params }) {
  // Canonical scheduler vocabulary ONLY (codex r1 P1): auto-dispatch's
  // normalizePreferences hard-filters on these exact keys — free text like
  // "Friday" or "after 3 PM" would persist verbatim and constrain nothing
  // while the receipt claims it does.
  const preferredDay = String(params?.preferredDay || '').trim().toLowerCase();
  const preferredTime = String(params?.preferredTime || '').trim().toLowerCase();
  if (!preferredDay && !preferredTime) throw codedError('preferences_required', 'Pick a service day or time');
  if (preferredDay && !PREFERRED_DAYS.includes(preferredDay)) throw codedError('preferences_invalid', 'Pick a day from the list');
  if (preferredTime && !PREFERRED_TIMES.includes(preferredTime)) throw codedError('preferences_invalid', 'Pick a time from the list');
  const updates = { updated_at: new Date() };
  if (preferredDay) updates.preferred_day = preferredDay;
  if (preferredTime) updates.preferred_time = preferredTime;
  const existing = await db('property_preferences').where({ customer_id: customerId }).first('id');
  if (existing) await db('property_preferences').where({ id: existing.id }).update(updates);
  else await db('property_preferences').insert({ customer_id: customerId, ...updates, created_at: new Date() });
  await timelineNote(customerId, 'Service preferences updated from the cancel flow',
    `Case ${caseRow.id}. Preferred day: ${preferredDay || '—'}; time: ${preferredTime || '—'}.`);
  const dayLabel = preferredDay ? preferredDay.charAt(0).toUpperCase() + preferredDay.slice(1) : '';
  const timeLabels = { early_morning: 'in the morning', morning: 'in the morning', midday: 'between 11 AM and 5 PM', afternoon: 'in the afternoon' };
  return { effects: [`Your visits will be scheduled ${[dayLabel ? `on ${dayLabel}s` : '', preferredTime ? timeLabels[preferredTime] : ''].filter(Boolean).join(' ')} from now on. Reply to any reminder if a date does not work.`] };
}

/* ------------------------------------------------------------------ */
/* away_mode / hold / away_pairing — C2 primitives live in ./holds      */
/* ------------------------------------------------------------------ */
// A paired accept passes its holds (their recovery record is written under the
// preference's row lock) and defers the staff note until the accept stands.
async function executeAwayMode({ customerId, caseRow, params }, { holdIds = [], deferNote = false } = {}) {
  const { startAwayMode, noteAwayMode } = require('./holds');
  const result = await startAwayMode({ customerId, caseId: caseRow.id, until: params?.resumeDate || null, holdIds });
  if (!deferNote) await noteAwayMode({ customerId, caseId: caseRow.id, until: result.until });
  return { ...result, effects: [
    `Exterior-only visits continue while you are away${result.until ? ` (through ${result.untilDisplay})` : ''} — nobody needs to be home, and every report still lands in your inbox.`,
    'Your price and WaveGuard level do not change.',
  ] };
}

// Only holds THIS execution created are ever compensated by it: a hold a
// same-case retry picked up (holds.js resumeSameCaseHold) may belong to a
// concurrent run that is finishing it — undoing it here could restore
// billing under visits that run already skipped. An unfinished picked-up
// hold is left to the daily recovery.
const ownHoldIds = (results) => results.filter((r) => !r.picked).map((r) => r.holdId);

async function undoOwnHolds(holdIds) {
  const { cancelHold } = require('./holds');
  for (const holdId of holdIds || []) {
    try { await cancelHold(holdId, { compensateVisits: true }); } catch (undoErr) {
      logger.error(`[cancel-actions] hold compensation failed for ${holdId}: ${undoErr.message}`);
    }
  }
}

// The accept stands only once its holds are marked (holds.js
// markHoldsAccepted): a marking failure undoes this execution's own holds
// and fails the accept, as any other write failure does, before a skip
// can run.
async function markAcceptedOrUndo(holdIds, ownIds) {
  const { markHoldsAccepted } = require('./holds');
  try {
    await markHoldsAccepted(holdIds);
  } catch (err) {
    await undoOwnHolds(ownIds);
    throw err;
  }
}

async function executeHold({ customerId, caseRow, action, params, families, deferTechNotices = false, allowNoHold = false }) {
  const { startHold, applyHoldSkips, sendDueRestartTexts, emitHoldTechNotices } = require('./holds');
  const holdable = families.filter((f) => ['lawn_care', 'mosquito', 'tree_shrub'].includes(f));
  if (!holdable.length) throw codedError('hold_family_required', 'Nothing on this plan can be held');
  // Multi-family holds commit ALL or NOTHING (codex P0): a later family's
  // failure compensates every hold this accept just created — component
  // restored, tier protection released, prepaid visits moved back.
  const results = [];
  const notNeeded = [];
  try {
    for (const familyKey of holdable) {
      const result = await startHold({
        customerId, caseId: caseRow.id, familyKey, resumeOn: params?.resumeDate, maxDays: action.holdMaxDays || 180,
      });
      if (result.notNeeded) notNeeded.push(result); else results.push(result);
    }
  } catch (err) {
    await undoOwnHolds(ownHoldIds(results).reverse());
    throw err;
  }
  // Rule 2 (owner 2026-09-29): no visit inside the away dates means there
  // is nothing to pause — the next visit already comes after they are back.
  const notNeededEffects = notNeeded.map((n) => (n.nextVisitDisplay
    ? `Your next ${labelOf(n.familyKey)} visit is ${n.nextVisitDisplay}, after you are back, so nothing changes for it.`
    : `No ${labelOf(n.familyKey)} visits are booked before you are back, so nothing changes for it.`));
  // An away pairing still sets Away Mode on pest when no family needs a hold.
  if (!results.length && !allowNoHold) throw codedError('hold_not_needed', notNeededEffects.join(' '));
  if (!results.length) return { holds: [], effects: notNeededEffects, ...(deferTechNotices ? { techNotices: [], holdResults: [], ownHolds: [] } : {}) };
  // The techs hear about the moves, and the visits inside the pause are
  // skipped, only now — every family stands and no compensation can revert
  // them (a skip is one-way). An away pairing defers both further, until
  // its Away Mode write also stands.
  const techNotices = results.flatMap((r) => r.techNotices || []);
  if (!deferTechNotices) {
    await markAcceptedOrUndo(results.map((r) => r.holdId), ownHoldIds(results));
    emitHoldTechNotices(techNotices);
    await applyHoldSkips(results);
    await sendDueRestartTexts(results.map((r) => r.holdId));
  }
  const first = results[0];
  const heldLabels = results.map((r) => labelOf(r.familyKey));
  return { holds: results.map((r) => r.holdId), effects: [
    // effects[0] is the confirmation text's {summary}: keep it short.
    `${heldLabels.join(' and ')} paused until ${first.resumeDisplay}: no visits and no charges for ${heldLabels.length > 1 ? 'them' : 'it'} until then.`,
    'Visits that fall while you are away are skipped, and your regular schedule picks up after you are back.',
    ...(results.some((r) => r.moved) ? ['Visits inside the pause that are already arranged on your account are not lost: we moved them to after you are back.'] : []),
    ...notNeededEffects,
    'Your WaveGuard level and prices stay locked. We text you a week before your first visit back so you can move the date or cancel.',
  ], ...(deferTechNotices ? { techNotices, holdResults: results, ownHolds: ownHoldIds(results) } : {}) };
}

async function executeAwayPairing(ctx) {
  // Holds first (they can fail and fully compensate); Away Mode is a
  // single idempotent preference write, so nothing partial can linger.
  const { techNotices, holdResults, ownHolds, ...hold } = await executeHold({ ...ctx, deferTechNotices: true, allowNoHold: true });
  let away;
  try {
    // One locked write: the prior value, the new preference and the durable
    // record recovery undoes it from (if this accept dies before its holds
    // are marked) commit together.
    away = await executeAwayMode(ctx, { holdIds: hold.holds, deferNote: true });
  } catch (err) {
    // Nothing partial survives (codex r2 P1): undo every hold this accept
    // created before reporting the failure.
    await undoOwnHolds(ownHolds);
    throw err;
  }
  // Holds and Away Mode both stand: the moved visits' techs hear now, and
  // the visits inside the pause are skipped.
  const holds = require('./holds');
  try {
    await markAcceptedOrUndo(hold.holds, ownHolds);
  } catch (err) {
    // The holds are undone; Away Mode goes back too, so a failed accept
    // really changed nothing.
    try { await holds.restoreAwayMode(ctx.customerId, away.previousUntil, away.until); } catch (undoErr) {
      logger.error(`[cancel-actions] away-mode restore failed for ${ctx.customerId}: ${undoErr.message}`);
    }
    throw err;
  }
  await holds.noteAwayMode({ customerId: ctx.customerId, caseId: ctx.caseRow.id, until: away.until });
  holds.emitHoldTechNotices(techNotices);
  await holds.applyHoldSkips(holdResults);
  await holds.sendDueRestartTexts(hold.holds);
  const { previousUntil: _previousUntil, ...awayOut } = away;
  return { ...awayOut, ...hold, effects: [...away.effects, ...hold.effects] };
}

/* ------------------------------------------------------------------ */

async function executeCadenceOrPause({ customerId, caseRow, params }) {
  const note = params?.note ? String(params.note).slice(0, 300) : '';
  await ownerTask({
    customerId,
    caseId: caseRow.id,
    kind: 'cadence_or_pause',
    title: 'Cancel flow: customer asked to pause or adjust schedule',
    body: `Reason: ${caseRow.reason_code || 'not given'}. ${note ? `Customer note: ${note}. ` : ''}Offer a 60-day pause or cadence adjustment before canceling.`.trim(),
  });
  return {
    effects: [
      'We received your request to pause or adjust your schedule — our office will text you options to approve before anything changes.',
    ],
  };
}

const EXECUTORS = {
  retention_offer: executeRetentionOffer,
  book_reservice: executeBookReservice,
  owner_call: executeOwnerContact,
  owner_text: executeOwnerContact,
  transfer_request: executeTransferRequest,
  configure_services: executeConfigureServices,
  cadence_or_pause: executeCadenceOrPause,
  set_preferences: executeSetPreferences,
  away_mode: executeAwayMode,
  hold: executeHold,
  away_pairing: executeAwayPairing,
};

// Actions a card can carry but that are informational only — nothing to
// run, so nothing to accept.
const INFORMATIONAL_ACTIONS = new Set(['restart_note', 'none']);

function isAcceptableAction(action) {
  return !!action && typeof action.type === 'string' && !!EXECUTORS[action.type];
}

async function executeAcceptedAction({ customerId, caseRow, action, params = {}, families = [] }) {
  if (!isAcceptableAction(action)) throw codedError('action_not_acceptable', 'This option cannot be accepted');
  const run = EXECUTORS[action.type];
  const result = await run({ customerId, caseRow, action, params, families });
  return { actionType: action.type, ...result };
}

module.exports = {
  executeAcceptedAction,
  isAcceptableAction,
  INFORMATIONAL_ACTIONS,
  _internals: { EXECUTORS, ownerTask, labelOf },
};
