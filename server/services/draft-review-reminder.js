'use strict';

/**
 * Held quote draft 30-minute reminder banner (owners 2026-12-14 & 2026-12-15).
 *
 * Covers two unsent-draft classes after 30 business minutes (Mon-Sat, 8:00 AM to 6:00 PM ET),
 * sending ONE admin-only phone banner via the shared lead-reminder-sweep mechanism:
 *   1. Open `lead` admin bells raised by estimator_engine whose linked draft is still unsent.
 *   2. Open `new_lead` admin bells for open website leads whose linked `lead_webhook` draft is
 *      held/blocked from auto-send (`manual_review_required`, `blocked`, `generation_failed`,
 *      `quoteRequired`, or `autoSend.blockedAt`) and not superseded by another sent quote.
 *
 * Sends nothing to a lead or customer. Never throws into the sweep.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etParts, etDateString, parseETDateTime } = require('../utils/datetime-et');
const { isOpenLeadRow } = require('./lead-statuses');
const sweep = require('./lead-reminder-sweep');

const LABEL = 'draft-review-reminder';
const STAMP = 'draftReviewReminderAt';
const DRAFT_STAMPS = 'draftReviewReminderDrafts';
const REMINDER_PREFIX = '30-min reminder: held quote draft is still unsent.';
const PUSH_AFTER_MINUTES = 30;
const PUSH_LATE_MINUTES = 180;
const WINDOW_MS = 48 * 60 * 60 * 1000;
const OPEN_HOUR = 8;
const CLOSE_HOUR = 18;
const OFFICE = Object.freeze({
  start: '08:00',
  end: '18:00',
  closed: { has: (date) => new Date(`${date}T12:00:00Z`).getUTCDay() === 0 },
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HELD_WEB_DRAFT_STATUSES = new Set(['manual_review_required', 'blocked', 'generation_failed']);

const relevance = () => require('./admin-alert-relevance');

const uuidOrNull = (value) => {
  const text = value == null ? '' : String(value).trim();
  return UUID_RE.test(text) ? text.toLowerCase() : null;
};

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function inBusinessHours(date) {
  const { hour, dayOfWeek } = etParts(date);
  return dayOfWeek !== 0 && hour >= OPEN_HOUR && hour < CLOSE_HOUR;
}

const businessDueAt = (from, minutes) => require('./callback-cards').staffedDeadline(from, OFFICE, minutes);
const businessDayClose = (date) => parseETDateTime(`${etDateString(date)}T${OFFICE.end}`);

function pushWindow(askedAt) {
  const dueAt = businessDueAt(askedAt, PUSH_AFTER_MINUTES);
  return { dueAt, expiresAt: businessDueAt(dueAt, PUSH_LATE_MINUTES) };
}

const KIND = {
  stamp: STAMP,
  match: [
    { categories: ['lead'] },
    { categories: ['new_lead'] },
  ],
};

function parseIsoDate(raw) {
  if (!raw) return null;
  const d = new Date(raw);
  return Number.isFinite(d.getTime()) ? d : null;
}

function resolveCandidate(row, meta, bellEventAt) {
  if (meta.estimator_engine === true) {
    const estimateId = uuidOrNull(meta.estimateId);
    if (!estimateId) return null;
    // Measure from the advertised draft's own queued timestamp so replacement
    // drafts start a fresh 30-business-minute clock instead of inheriting an
    // earlier bell's timestamp.
    const askedAt = parseIsoDate(meta.draftQueuedAt) || bellEventAt(row);
    return { source: 'estimator_engine', estimateId, askedAt };
  }
  if (row.category === 'new_lead' || meta.triggerKey === 'new_lead') {
    const leadId = uuidOrNull(meta.payload?.leadId || meta.leadId);
    if (!leadId) return null;
    const draftEstimateId = uuidOrNull(meta.payload?.draftEstimateId || meta.draftEstimateId);
    return { source: 'lead_webhook', leadId, draftEstimateId, askedAt: bellEventAt(row) };
  }
  return null;
}

function dueItems(rows, now) {
  const { bellEventAt, parseMeta } = relevance();
  const floor = now.getTime() - WINDOW_MS;
  const items = [];
  for (const row of rows) {
    const meta = parseMeta(row.metadata);
    const candidate = resolveCandidate(row, meta, bellEventAt);
    if (!candidate?.askedAt || candidate.askedAt.getTime() <= floor) continue;
    const { dueAt, expiresAt } = pushWindow(candidate.askedAt);
    if (!dueAt || dueAt.getTime() > now.getTime()) continue;
    if (expiresAt && expiresAt.getTime() <= now.getTime()) continue;
    items.push({ row, meta, expiresAt, evaluatedAt: now, ...candidate });
  }
  return items;
}

function isEstimateStillUnsentDraft(est) {
  if (!est) return false;
  return est.status === 'draft'
    && est.sent_at == null
    && est.archived_at == null
    && est.accepted_at == null
    && est.declined_at == null;
}

function isLeadWebhookDraftHeld(est) {
  if (!est || est.source !== 'lead_webhook' || !isEstimateStillUnsentDraft(est)) return false;
  const data = parseJsonObject(est.estimate_data);
  const automation = parseJsonObject(data.automation);
  const draft = parseJsonObject(automation.draftEstimateAutomation);
  const gate = parseJsonObject(automation.leadEstimateAutomation);
  const autoSend = parseJsonObject(automation.autoSend);
  const status = String(draft.status || gate.status || '').toLowerCase();
  if (HELD_WEB_DRAFT_STATUSES.has(status)) return true;
  if (draft.quoteRequired === true || data.quoteRequired === true) return true;
  return Boolean(autoSend.blockedAt || autoSend.blocked_at);
}

function hasCompetingSentEstimate(est, sentRows, minAfter = null) {
  if (!sentRows?.length) return false;
  const estCreated = parseIsoDate(est.created_at);
  if (!estCreated) return false;
  const afterDate = minAfter && Number.isFinite(minAfter.getTime()) && minAfter.getTime() > estCreated.getTime()
    ? minAfter : estCreated;
  const estId = String(est.id).toLowerCase();
  const { witnessAt } = require('./call-commitments');
  const { sameProperty } = require('./estimate-draft-retire');
  return sentRows.some((other) => {
    if (String(other.id).toLowerCase() === estId) return false;
    if (!witnessAt(other, afterDate)) return false;
    return sameProperty({
      draft_property_id: est.property_id || null,
      draft_address: est.address || '',
      sent_property_id: other.property_id || null,
      sent_address: other.address || '',
    });
  });
}

async function waitingEngineItems(items) {
  if (!items.length) return [];
  const ids = [...new Set(items.map((item) => item.estimateId))];
  const rows = await db('estimates')
    .whereIn('id', ids)
    .select('id', 'status', 'sent_at', 'archived_at', 'accepted_at', 'declined_at');
  const byId = new Map(rows.map((r) => [String(r.id).toLowerCase(), r]));
  return items.filter((item) => isEstimateStillUnsentDraft(byId.get(item.estimateId)));
}

async function loadOpenLeads(leadIds) {
  const rows = await db('leads')
    .whereIn('id', leadIds)
    .whereNull('deleted_at')
    .select('id', 'status', 'converted_at', 'estimate_id', 'customer_id');
  const byId = new Map();
  for (const lead of rows) {
    if (isOpenLeadRow(lead)) byId.set(String(lead.id).toLowerCase(), lead);
  }
  return byId;
}

async function loadHeldWebEstimates(estIds) {
  if (!estIds.length) return new Map();
  const rows = await db('estimates')
    .whereIn('id', estIds)
    .select('id', 'source', 'status', 'sent_at', 'archived_at', 'accepted_at', 'declined_at', 'customer_id', 'property_id', 'address', 'created_at', 'estimate_data');
  const byId = new Map();
  for (const est of rows) {
    if (isLeadWebhookDraftHeld(est)) byId.set(String(est.id).toLowerCase(), est);
  }
  return byId;
}

async function loadSentEstimatesByCustomer(customerIds, minAfter, conn = db) {
  const byCustomer = new Map();
  if (!customerIds.length || !minAfter) return byCustomer;
  const {
    handedOffWithin, whereEstimateOwnedByAny, HANDOFF_COLS, ESTIMATE_OWNER_SQL,
  } = require('./call-commitments');
  const rows = await whereEstimateOwnedByAny(
    handedOffWithin(
      conn('estimates').whereNull('estimates.archived_at'),
      minAfter,
    ),
    customerIds,
  ).select(
    ...HANDOFF_COLS(conn),
    'estimates.customer_id',
    'estimates.property_id',
    'estimates.address',
    conn.raw(`${ESTIMATE_OWNER_SQL} as owner_customer_id`),
  );
  for (const row of rows) {
    const key = uuidOrNull(row.owner_customer_id || row.customer_id);
    if (!key) continue;
    if (!byCustomer.has(key)) byCustomer.set(key, []);
    byCustomer.get(key).push(row);
  }
  return byCustomer;
}

function earliestCreatedAt(estimates) {
  let minMs = Infinity;
  for (const est of estimates) {
    const d = parseIsoDate(est.created_at);
    if (d && d.getTime() < minMs) minMs = d.getTime();
  }
  return Number.isFinite(minMs) ? new Date(minMs) : null;
}

// Measure web-draft reminder timing from the draft's own created_at so an older
// attached call-lead bell never triggers early before the draft has waited 30
// business minutes.
function webDraftWindowAt(est, fallbackAt, checkAt) {
  const draftAnchor = parseIsoDate(est.created_at) || fallbackAt;
  if (!draftAnchor) return null;
  const { dueAt, expiresAt } = pushWindow(draftAnchor);
  if (!dueAt || dueAt.getTime() > checkAt.getTime()) return null;
  if (expiresAt && expiresAt.getTime() <= checkAt.getTime()) return null;
  return { askedAt: draftAnchor, expiresAt };
}

async function waitingWebItems(items, at) {
  if (!items.length) return [];
  const openLeadById = await loadOpenLeads([...new Set(items.map((item) => item.leadId))]);
  const resolveEstId = (item) => {
    const lead = openLeadById.get(item.leadId);
    return lead ? (item.draftEstimateId || uuidOrNull(lead.estimate_id)) : null;
  };
  const heldEstById = await loadHeldWebEstimates([...new Set(items.map(resolveEstId).filter(Boolean))]);
  if (!heldEstById.size) return [];

  const customerIds = [...new Set(items.map((item) => {
    const lead = openLeadById.get(item.leadId);
    const est = heldEstById.get(resolveEstId(item));
    return est ? uuidOrNull(est.customer_id || lead?.customer_id) : null;
  }).filter(Boolean))];
  const sentByCustomer = await loadSentEstimatesByCustomer(customerIds, earliestCreatedAt(heldEstById.values()));

  const kept = [];
  for (const item of items) {
    const lead = openLeadById.get(item.leadId);
    const estId = resolveEstId(item);
    const est = estId ? heldEstById.get(estId) : null;
    if (!lead || !est) continue;
    const bellAt = item.bellAt || item.askedAt;
    const win = webDraftWindowAt(est, bellAt, at || item.evaluatedAt || new Date());
    if (!win) continue;
    const custId = uuidOrNull(est.customer_id || lead.customer_id);
    if (hasCompetingSentEstimate(est, custId ? sentByCustomer.get(custId) : null, bellAt)) continue;
    kept.push({ ...item, estimateId: estId, customerId: custId, askedAt: win.askedAt, bellAt, expiresAt: win.expiresAt });
  }
  return kept;
}

async function stillWaiting(items, at) {
  if (!items.length) return [];
  const engineItems = items.filter((item) => item.source !== 'lead_webhook');
  const webItems = items.filter((item) => item.source === 'lead_webhook');
  const [keptEngine, keptWeb] = await Promise.all([
    waitingEngineItems(engineItems),
    waitingWebItems(webItems, at),
  ]);
  const keptByRow = new Map([...keptEngine, ...keptWeb].map((item) => [item.row, item]));
  return items.map((item) => keptByRow.get(item.row)).filter(Boolean);
}

// Prefer the bell that directly created the held draft (matching draftEstimateId),
// then the newest bell event, so draftClaim stamps and pushes the most relevant bell once.
function preferredBellFirst(a, b) {
  const direct = (item) => (item.draftEstimateId && item.draftEstimateId === item.estimateId ? 1 : 0);
  const diff = direct(b) - direct(a);
  if (diff !== 0) return diff;
  return (b.bellAt || b.askedAt).getTime() - (a.bellAt || a.askedAt).getTime();
}

// Cap at one 30-min held-draft reminder per estimate across all open bells in the
// 48-hour scan window (mirrors new-lead-reminder.js leadClaim).
function draftClaim(item) {
  const est = uuidOrNull(item.estimateId);
  if (!est) return null;
  const held = item.meta?.[DRAFT_STAMPS];
  return {
    key: `${LABEL}:est:${est}`,
    taken: async (conn, at) => {
      const from = new Date(at.getTime() - WINDOW_MS);
      const since = new Date(from.getTime() - WINDOW_MS).toISOString();
      const rows = await conn('notifications').where({ recipient_type: 'admin' })
        .whereRaw(`metadata->'${DRAFT_STAMPS}'->>(?::text) > ?`, [est, from.toISOString()])
        .where((q) => q.where('created_at', '>', since).orWhereRaw("metadata->>'rungAt' > ?", [since]))
        .select('id').limit(1);
      return rows.length > 0;
    },
    record: (at) => ({ [DRAFT_STAMPS]: { ...(held && typeof held === 'object' && !Array.isArray(held) ? held : {}), [est]: at.toISOString() } }),
  };
}

async function runDraftReviewReminder({ now = new Date(), pageSize, clock } = {}) {
  if (!inBusinessHours(now)) return { skipped: true, reason: 'quiet_hours' };
  const out = await sweep.runSweep({
    ...KIND,
    label: LABEL,
    windowMs: WINDOW_MS,
    reminderPrefix: REMINDER_PREFIX,
    dueItems,
    waiting: (items) => stillWaiting(items, clock ? clock() : now),
    order: preferredBellFirst,
    claim: draftClaim,
    inHours: inBusinessHours,
    closesAt: businessDayClose,
  }, { now, pageSize, clock });
  if (out.sent) logger.info(`[${LABEL}] queued ${out.sent} reminder banner(s): held quote draft still unsent after 30 business minutes`);
  return { skipped: false, due: out.due, reminded: out.sent, sends: out.sends };
}

const _private = {
  LABEL,
  STAMP,
  DRAFT_STAMPS,
  REMINDER_PREFIX,
  PUSH_AFTER_MINUTES,
  HELD_WEB_DRAFT_STATUSES,
  inBusinessHours,
  pushWindow,
  dueItems,
  stillWaiting,
  preferredBellFirst,
  draftClaim,
  isEstimateStillUnsentDraft,
  isLeadWebhookDraftHeld,
  hasCompetingSentEstimate,
  loadSentEstimatesByCustomer,
  earliestCreatedAt,
};

module.exports = {
  runDraftReviewReminder,
  _private,
  __private: _private,
};
