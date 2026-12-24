/**
 * Intelligence Bar — stop a scheduled newsletter from going out
 * server/services/intelligence-bar/newsletter-hold-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to newsletters, owner login only): the bar may hold an issue and never sends one.
 * "Cancel schedule" on the Newsletter page, through the same function (routes/admin-newsletter.js cancelScheduledSend).
 * The page's Resume mails people, so there is no way back from here: a held issue is scheduled again on that page.
 *
 * Its own confirm card, owner login only, never owner-direct, platform path only, dark behind GATE_IB_NEWSLETTER_HOLD.
 *
 *   unconfirmed -> a PREVIEW: nothing is changed. `_version` pins the issue, its subject, its time and what follows.
 *   confirmed   -> re-derives the preview and refuses with preview_changed on any drift, then holds it once.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { formatETDayDate, formatETTime } = require('../../utils/datetime-et');

const NEWSLETTER_HOLD_TOOLS = [
  {
    name: 'hold_newsletter',
    description: `Stop a newsletter that is scheduled, so it does not go out. It goes back to draft. The first call changes nothing; the owner approves on the confirmation card. Owner login only.
It can not send, schedule or resume a newsletter: that is done on the Newsletter page.
If it answers with a list, ask which one, by subject and time, then pass its newsletter_id; never pick.
Use for: "hold this week's newsletter", "don't send the newsletter on Thursday".`,
    input_schema: { type: 'object', properties: {
      subject: { type: 'string', maxLength: 255, description: 'The subject line, or part of it, if the operator named one' },
      newsletter_id: { type: 'string', description: 'From this tool’s own list, for the one the operator chose' },
    } },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const route = () => require('../../routes/admin-newsletter');
const when = (send) => (send.scheduled_for ? `${formatETDayDate(send.scheduled_for)} at ${formatETTime(send.scheduled_for)}` : 'no time set');

async function findScheduled(input) {
  const rows = await db('newsletter_sends').where({ status: 'scheduled' }).orderBy('scheduled_for').orderBy('id');
  if (!rows.length) return refusal('No newsletter is scheduled, so there is nothing to hold.', 'none_scheduled');
  const said = String(input.subject || '').trim().toLowerCase();
  // Two issues can have the same subject, so one from the list is named by its id.
  const found = rows.filter((row) => (input.newsletter_id ? row.id === input.newsletter_id : row.subject.toLowerCase().includes(said)));
  if (found.length === 1) return { send: found[0] };
  const newsletters = (found.length ? found : rows).map((row) => ({ newsletter_id: row.id, subject: row.subject, scheduled: when(row) }));
  return refusal(found.length ? 'More than one newsletter is scheduled. Ask which one.' : 'That newsletter is not scheduled. These are.', 'choose_newsletter', { newsletters });
}

const AFTER = {
  skipped: 'The portal will not put this issue back on the schedule by itself',
  drafted: 'The portal may email a fresh copy for approval. It goes out only if that is approved',
};

async function buildPlan(input) {
  const { send, ...none } = await findScheduled(input);
  if (!send) return none;
  const next = await route().afterCancelSchedule(send);
  return {
    preview: true,
    tool: 'hold_newsletter',
    subject: send.subject,
    scheduled: when(send),
    lines: [
      `Hold the newsletter “${send.subject}”, scheduled for ${when(send)}. It does not go out`,
      'It goes back to draft, and its approval is cleared',
      AFTER[next],
      'To send it after all, schedule it again on the Newsletter page',
    ].filter(Boolean),
    _version: { send: send.id, subject: send.subject, at: send.scheduled_for ? new Date(send.scheduled_for).toISOString() : null, next },
    note: 'PREVIEW ONLY: nothing was changed.',
  };
}

const cardLines = (preview) => (preview?.preview === true ? preview.lines.map((text) => ({ kind: 'operational', text })) : []);

async function hold(version) {
  const { status, body } = await route().cancelScheduledSend(version.send);
  if (status === 200) return { success: true, note: 'Held. It is a draft again and nobody gets it.' };
  if (status === 409) return { failed: true, code: 'already_sending', error: 'Too late: it is already going out, so it was not held.' };
  return { failed: true, code: 'refused', error: `It was not held: ${body.error}` };
}

async function commit(input) {
  const pinned = input._verified_newsletter_hold_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was held: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The newsletter changed after the card was shown, so nothing was held. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  try {
    return await hold(pinned);
  } catch (err) {
    logger.error(`[intelligence-bar:newsletter-hold] outcome unknown (${err.code || err.name || 'error'})`);
    return { outcome_unknown: true, code: 'execution_interrupted', error: 'It may or may not be held. Look at the Newsletter page right away.' };
  }
}

async function executeNewsletterHoldTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'hold_newsletter') return { error: `Unknown tool: ${toolName}` };
  if (actionContext.fullAccess !== true) return refusal('Holding a newsletter in the bar is limited to the owner account.', 'permission_denied');
  if (!require('../../config/feature-gates').ibNewsletterHoldLive()) return refusal('Holding a newsletter in the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:newsletter-hold] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'not_done', error: 'The newsletter could not be checked, so it was not held. Use Cancel schedule on the Newsletter page.' }
      : { error: 'Could not read the scheduled newsletters. Try again.' };
  }
}

module.exports = { NEWSLETTER_HOLD_TOOLS, executeNewsletterHoldTool, cardLines };
