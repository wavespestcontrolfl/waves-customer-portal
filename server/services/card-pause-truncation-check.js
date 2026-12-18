'use strict';

// Bounded read-only nightly check: tracks post-deploy card-pause truncations from DEPLOY_FLOOR_ISO, retiring after RETIRES_AFTER_ET.
const db = require('../models/db');
const logger = require('./logger');
const sendgrid = require('./sendgrid-mail');
const { deliverOpsDigest } = require('./ops-digest');
const { retireIfClean } = require('./ops-digest-fall-off');
const { etDateString } = require('../utils/datetime-et');
const { CARD_PAUSE_TRIAGE_FLAG } = require('./card-pause-transcript-recovery');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const OPS_KEY = 'card-pause-truncation-check';
const DEPLOY_FLOOR_ISO = '2026-12-18T00:00:00.000Z';
const RETIRES_AFTER_ET = '2027-01-05';
const LISTED_MAX = 20;
const OPS_INBOX = 'contact@wavespestcontrol.com';
const PAN_BLOCK_REASONS = new Set(['pan_masked_in_live_utterances', 'call_quarantined_or_pan_detected', 'card_detail_speech_in_pause']);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function resolveSinceDate(since) {
  if (since instanceof Date && !Number.isNaN(since.getTime())) return since;
  const parsed = new Date(since || process.env.CARD_PAUSE_CHECK_SINCE || DEPLOY_FLOOR_ISO);
  return Number.isNaN(parsed.getTime()) ? new Date(DEPLOY_FLOOR_ISO) : parsed;
}
async function readPostDeployCardPauses(knex, since) {
  const cp = "c.metadata -> 'live_transcription' -> 'card_pause'";
  return whereNotSandboxCall(knex('call_log as c'), 'c.source').where('c.created_at', '>=', since)
    .whereRaw("(c.status IN ('completed', 'busy', 'failed', 'no-answer', 'canceled') OR (c.metadata ->> 'ended_at') IS NOT NULL)")
    .whereRaw("COALESCE(c.processing_status, '') NOT IN ('', 'pending', 'processing', 'retrying')")
    .whereRaw("COALESCE(c.transcription_provider, '') <> 'twilio_realtime'")
    .whereRaw(`((jsonb_typeof(${cp} -> 'windows') = 'array' AND jsonb_array_length(${cp} -> 'windows') > 0) OR (jsonb_typeof(${cp} -> 'windows') IS DISTINCT FROM 'array' AND ((${cp} ->> 'first_paused_at') IS NOT NULL OR (${cp} ->> 'paused_at') IS NOT NULL)))`)
    .orderBy('c.created_at', 'desc')
    .select(
      'c.id', 'c.created_at',
      knex.raw("COALESCE(c.transcription_metadata ->> 'card_pause_supplemented', '') = 'true' as supplemented"),
      knex.raw("COALESCE(NULLIF(c.transcription_metadata ->> 'card_pause_uncovered_windows', '')::int, 0) as uncovered_windows"),
      knex.raw("(COALESCE(c.transcription_metadata ->> 'pan_detected', '') = 'true' OR COALESCE(c.metadata -> 'live_transcription' ->> 'pan_detected', '') = 'true') as pan_detected"),
      knex.raw("(c.metadata -> 'live_transcription' ->> 'quarantined_at') IS NOT NULL as quarantined"),
      knex.raw('(SELECT ti.status FROM triage_items ti WHERE ti.call_log_id = c.id AND ti.reason_code = ? ORDER BY ti.created_at DESC LIMIT 1) as advisory_card_status', [CARD_PAUSE_TRIAGE_FLAG]),
      knex.raw("(SELECT (ti.payload::jsonb) ->> 'card_pause_reason' FROM triage_items ti WHERE ti.call_log_id = c.id AND ti.reason_code = ? ORDER BY ti.created_at DESC LIMIT 1) as advisory_card_reason", [CARD_PAUSE_TRIAGE_FLAG]),
    );
}

function summarizeRows(rows) {
  let supplemented = 0; let partial = 0; let panBlocked = 0; let advisoryOpen = 0; const unrecoveredIds = [];
  for (const r of rows) {
    const isPanBlocked = Boolean(r.pan_detected || r.quarantined || PAN_BLOCK_REASONS.has(r.advisory_card_reason));
    const isPartial = Boolean(r.supplemented) && Number(r.uncovered_windows || 0) > 0;
    const isComplete = Boolean(r.supplemented) && !isPartial;
    if (isComplete) supplemented += 1;
    if (isPartial) partial += 1;
    if (isPanBlocked) panBlocked += 1;
    if (['open', 'in_progress'].includes(r.advisory_card_status)) advisoryOpen += 1;
    if (!isComplete && !isPanBlocked) unrecoveredIds.push(String(r.id));
  }
  return { total: rows.length, supplemented, partial, panBlocked, advisoryOpen, unrecoveredIds };
}
function composeDigest(stats, sinceIso) {
  const displayed = stats.unrecoveredIds.slice(0, LISTED_MAX);
  const more = stats.unrecoveredIds.length > LISTED_MAX ? ` (+${stats.unrecoveredIds.length - LISTED_MAX} more)` : '';
  const summary = `Since ${sinceIso.slice(0, 10)}: ${stats.total} card pause(s) — ${stats.supplemented} supplemented, ${stats.partial} partial, ${stats.panBlocked} PAN-blocked, ${stats.advisoryOpen} open advisory card(s), ${stats.unrecoveredIds.length} unrecovered.`;
  const lines = [
    `Total: ${stats.total} | Supplemented: ${stats.supplemented} | Partial: ${stats.partial} | PAN-blocked: ${stats.panBlocked} | Open advisory: ${stats.advisoryOpen}`,
    ...(displayed.length ? [`Unrecovered call_log IDs: ${displayed.join(', ')}${more}`] : []),
    `Watch retires automatically after ${RETIRES_AFTER_ET}.`,
  ];
  const needsFix = stats.unrecoveredIds.length > 0;
  return {
    subject: needsFix ? `FIX: ${stats.unrecoveredIds.length} card-pause call(s) truncated without full recovery` : `Card-pause watch: ${stats.total} pause(s) since ${sinceIso.slice(0, 10)} (${stats.supplemented} supplemented)`,
    headline: needsFix ? `Calls — ${stats.unrecoveredIds.length} card-pause truncation(s) unrecovered` : `Calls — ${stats.total} card-pause event(s) logged`,
    summary, text: [summary, '', ...lines.map((l) => `- ${l}`)].join('\n'),
    html: `<p><strong>${esc(summary)}</strong></p><ul>${lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`,
  };
}
async function runCardPauseTruncationCheck({ knex = db, now = new Date(), since = null, mailer = sendgrid, deliver = deliverOpsDigest, retire = retireIfClean } = {}) {
  if (etDateString(now) > RETIRES_AFTER_ET) { await retire(OPS_KEY); return { retired: true, stats: summarizeRows([]) }; }
  const floor = resolveSinceDate(since);
  const stats = summarizeRows(await readPostDeployCardPauses(knex, floor));
  if (stats.total === 0) { await retire(OPS_KEY); return { retired: false, since: floor.toISOString(), stats }; }
  logger.info(`[${OPS_KEY}] post-deploy stats: ${JSON.stringify(stats)}`);
  const composed = composeDigest(stats, floor.toISOString());
  const itemKeys = stats.unrecoveredIds.length ? stats.unrecoveredIds.slice(0, LISTED_MAX).map((id) => `unrecovered:${id}`) : [`count:${stats.total}:${stats.supplemented}:${stats.partial}:${stats.panBlocked}`];
  const delivery = await deliver({
    fallOff: true, key: OPS_KEY, ...composed, link: '/admin/communications', count: stats.total, itemKeys, dedupeKey: OPS_KEY, refreshOnDedupe: true,
    sendEmail: async () => {
      if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) throw new Error('mailer not configured');
      return mailer.sendOne({ to: OPS_INBOX, fromEmail: process.env.SENDGRID_FROM_EMAIL || OPS_INBOX, fromName: process.env.SENDGRID_FROM_NAME || 'Waves Pest Control', subject: composed.subject, html: composed.html, text: composed.text, categories: ['ops', OPS_KEY], suppressErrorLog: true });
    },
  });
  return { retired: false, since: floor.toISOString(), stats, delivery };
}
async function runScheduledTick(runExclusive) {
  try {
    await runExclusive(OPS_KEY, async () => {
      const result = await runCardPauseTruncationCheck();
      logger.info(`[${OPS_KEY}] cron run: ${JSON.stringify({ retired: result.retired, ...result.stats })}`);
      if (result.delivery && result.delivery.ok === false) throw new Error(`${OPS_KEY}: finding not delivered (${result.delivery.error || 'send failed'})`);
    });
  } catch (err) { logger.error(`Card-pause truncation check failed: ${err.message}`); }
}
module.exports = { runCardPauseTruncationCheck, runScheduledTick, OPS_KEY, DEPLOY_FLOOR_ISO, RETIRES_AFTER_ET, _private: { resolveSinceDate, readPostDeployCardPauses, summarizeRows, composeDigest } };
