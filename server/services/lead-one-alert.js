/**
 * One open alert per new lead (owner 2026-12-24: "one alert that gets louder if nobody responds").
 *
 * A web lead used to leave a "New lead" row, an AI-held draft row, a repeat-form row and a line on the 15-minute list,
 * all open at once. Now, after the relevance sweep's closes (every 2 minutes), foldLeadAlerts keeps the lead's newest
 * alert and marks the older ones done. The louder step is new-lead-reminder.js: one more push at 15 business minutes, on
 * the alert that is left. lead-quote-sla-alarms.js lists only the leads that have no open alert of their own.
 *
 * - Only an alert that a person's contact with the lead settles is folded away. A call-back at a set time, a quote
 *   promised on a call, and an alert that carries a draft quote to review stay: the newer alert does not say those.
 * - An alert somebody turned off is never the one that is kept, or that person would lose the lead.
 * - A row a person reopens stays open: one folded here (metadata.foldedInto), or one marked done (quietHoldFrom).
 */
const db = require('../models/db');
const logger = require('./logger');
const { hiddenFromSomeoneColumn } = require('./alert-choice-scope');

const DONE_BY = 'lead-one-alert';
const RESOLUTION = 'Replaced by a newer alert about this lead';
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
// The writers' dedupe keys of the "reach this lead" alerts, beside the `new_lead` category.
const REACH_KEYS = Object.freeze(['lead-repeat-form:', 'sms-lead:', 'lead-agent-hold:', 'lead-unverified-hold:', 'new-lead-drip-hot-click:']);

const relevance = () => require('./admin-alert-relevance');

function openLeadAlerts(conn, now) {
  const { excludeActivityOnlyFromBell } = require('./notification-service')._private;
  const since = new Date(now.getTime() - WINDOW_MS);
  return excludeActivityOnlyFromBell(conn('notifications').where({ recipient_type: 'admin' }))
    .whereIn('category', ['new_lead', 'lead'])
    .whereNull('done_at')
    .whereRaw("metadata->'retired' IS NULL")
    .where((q) => q.where('created_at', '>', since).orWhereRaw("metadata->>'rungAt' > ?", [since.toISOString()]))
    .select('id', 'category', 'link', 'metadata', 'created_at', hiddenFromSomeoneColumn(conn));
}

/** What the plan needs from a row, or null for an alert that is not about reaching one lead. Pure. */
function leadAlertOf(row) {
  const { refsFromRow, bellEventAt } = relevance();
  const { meta, leadId, estimateId } = refsFromRow(row);
  const at = bellEventAt(row);
  if (!leadId || !at) return null;
  const key = String(meta.dedupeKey || '');
  const reach = row.category === 'new_lead' || REACH_KEYS.some((prefix) => key.startsWith(prefix));
  if (!reach && meta.doneWhen !== 'lead_contacted') return null;
  const draft = Boolean(estimateId || meta.payload?.draftEstimateId || meta.draftEstimateId);
  return { id: row.id, meta, leadId, at: at.getTime(), reach, folds: reach && !draft && !meta.foldedInto && !meta.quietHoldFrom, keeps: !row.hidden_from_someone };
}

/** [{ id, meta, into }]: the alerts a newer one about the same lead replaces. Pure. */
function planFolds(rows) {
  const byLead = new Map();
  for (const item of rows.map(leadAlertOf).filter(Boolean)) byLead.set(item.leadId, [...(byLead.get(item.leadId) || []), item]);
  return [...byLead.values()].flatMap((items) => {
    const kept = items.filter((i) => i.keeps).sort((a, b) => b.at - a.at)[0];
    return kept ? items.filter((i) => i.folds && i.id !== kept.id && i.at <= kept.at).map((i) => ({ id: i.id, meta: i.meta, into: kept.id })) : [];
  });
}

// Fenced: the older row is as it was read, and the one that stays is still open.
function fold(conn, { id, meta, into }, now) {
  const { doneColumns } = require('./notification-service')._private;
  return conn('notifications').where({ id }).whereNull('done_at')
    .whereRaw('metadata IS NOT DISTINCT FROM ?::jsonb', [JSON.stringify(meta)])
    .whereExists(conn('notifications as kept').where('kept.id', into).whereNull('kept.done_at').select(conn.raw('1')))
    .update({
      ...doneColumns({ by: DONE_BY, resolution: RESOLUTION, at: now, keepExisting: true, conn }),
      metadata: conn.raw("COALESCE(metadata, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ foldedInto: into })]),
    });
}

async function foldLeadAlerts({ now = new Date(), conn = db } = {}) {
  let folded = 0;
  for (const item of planFolds(await openLeadAlerts(conn, now))) folded += Number(await fold(conn, item, now)) || 0;
  if (folded) logger.info(`[lead-one-alert] ${folded} older lead alert(s) replaced by a newer one`);
  return folded;
}

/** The leads (Set of ids) with an open alert of their own that new-lead-reminder.js pushes again. */
async function leadsWithOwnAlert(conn, now) {
  const rows = await openLeadAlerts(conn, now);
  return new Set(rows.map(leadAlertOf).filter((i) => i?.reach && i.keeps).map((i) => i.leadId));
}

module.exports = { foldLeadAlerts, leadsWithOwnAlert, planFolds, REACH_KEYS, DONE_BY };
