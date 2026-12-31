'use strict';

/**
 * One bell for "Waiting" in Agents (owner 2026-12-28 and 2026-12-30): it rings when Claude asks for a change or answers a
 * check with something the owner must do (agent-checks.js) or suggests a fix (ai-incidents/suggested-fixes.js), and closes itself when nothing is left there. Its words name no request, so deciding one of several never leaves an old name on it.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { raiseAdminAlert } = require('../admin-alert-compose');
const { closeAdminAlertKeys } = require('../admin-alert-episodes');
const VoiceWaiting = require('./voice-waiting');
const AgentChecks = require('../agent-checks');
const SuggestedFixes = require('../ai-incidents/suggested-fixes');

const keyFor = (actorId) => `approvals:${actorId}`;
const failed = (step) => (err) => { logger.error(`[approvals-bell] ${step} failed (code=${err.code || err.name || 'unknown'})`); };

/** After a decision. Under the bell's own lock, so a request saved meanwhile either is counted here or rings after. The
 * decision already happened, so nothing that goes wrong here may reach its answer. */
async function settle(actorId) {
  try {
    await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${keyFor(actorId)}`]);
      if ((await VoiceWaiting.list(actorId, { from: 'claude', limit: Infinity, conn: trx })).some(({ note }) => !note) || await AgentChecks.anyWaitsOnOwner(actorId, trx) || await SuggestedFixes.anyWaits(trx)) return;
      await closeAdminAlertKeys(trx, [keyFor(actorId)], 'decided', { resolution: 'Nothing is left for you' });
    });
  } catch (err) { failed('settle')(err); }
}

/** A new request rings, on the same row while it is open. The card is already saved, so a bell that fails loses nothing.
 * A request decided before its bell rang would leave the bell on with nothing behind it, so what waits is counted again. */
async function ring(actorId, cardId) {
  await raiseAdminAlert('system', {
    area: 'System', action: 'see what Claude needs from you', why: 'It asked for a change, or a check found something for you.', severity: 'needs-you',
    link: '/admin/agents?tab=needs-you', subject: { type: 'check', id: 'approvals' }, doneWhen: 'requests_decided', who: 'person',
  }, { bell: true, dedupeKey: keyFor(actorId), dedupeVersion: String(cardId), refreshOnDedupe: true, bumpOnRefresh: true,
    metadata: { ownerOnly: true, autoCleared: false } }).catch(failed('ring'));
  await settle(actorId);
}

module.exports = { ring, settle };
