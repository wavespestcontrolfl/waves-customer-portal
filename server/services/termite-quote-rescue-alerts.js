'use strict';

/**
 * Daily internal Termite & WDO Quote Rescue alerts ($0 spend, zero customer comms):
 *   1. Stale unsent termite/WDO drafts >= 24h old (`termite-draft-stale:<id>`),
 *      respecting future scheduled_at and in-progress sending timestamps.
 *   2. Active sent/viewed termite/WDO quotes with >= 2 views and zero follow-up
 *      strictly after the latest view (`termite-quote-hot-unfollowed:<id>`),
 *      including verified email follow-ups for unlinked prospects.
 * Excludes internal/test contacts via exact `isInternalTestContact` identity.
 */

const defaultDb = require('../models/db');
const { isInternalTestContact } = require('./internal-test-customers');
const { isTermiteTreatmentEstimate, isWdoInspectionEstimate } = require('./wdo-positive-finding-alert');
const { loadContactBundles } = require('./admin-alert-contact-witnesses');
const { personSentFilter, extractEmailAddresses } = require('./email/email-customer-link');
const { raiseAdminAlert, cutAtWord, breaksAlertRules, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const { closeAdminAlertKeys, openAdminAlertKeys } = require('./admin-alert-episodes');

const STALE_DRAFT_PREFIX = 'termite-draft-stale:';
const HOT_UNFOLLOWED_PREFIX = 'termite-quote-hot-unfollowed:';
const ALERT_CATEGORY = 'estimate';
const ALERT_AREA = 'Estimates';
const STALE_DRAFT_MIN_HOURS = 24;
const LOOKBACK_DAYS = 14;
const STALE_DRAFT_MAX_AGE_DAYS = LOOKBACK_DAYS;
const MIN_HOT_VIEWS = 2;
const UNSENT_DRAFT_STATUSES = ['draft', 'scheduled', 'sending', 'send_failed'];
const UNSENT_DRAFT_SET = new Set(UNSENT_DRAFT_STATUSES);

const ESTIMATE_COLUMNS = [
  'e.id', 'e.customer_id', 'e.status', 'e.source', 'e.archived_at', 'e.created_at', 'e.updated_at',
  'e.sent_at', 'e.scheduled_at', 'e.viewed_at', 'e.last_viewed_at', 'e.view_count', 'e.accepted_at', 'e.expires_at',
  'e.customer_name', 'e.customer_phone', 'e.customer_email', 'e.estimate_data', 'e.pricing_authority',
  'c.first_name', 'c.last_name', 'c.phone', 'c.email',
];

function rowContact(row = {}) {
  const parts = String(row.customer_name || '').trim().split(/\s+/).filter(Boolean);
  return {
    customerId: row.customer_id ? String(row.customer_id) : null,
    firstName: String(row.first_name || parts[0] || '').trim(),
    lastName: String(row.last_name || parts.slice(1).join(' ') || '').trim(),
    phone: row.phone || row.customer_phone || null,
    email: row.email || row.customer_email || null,
  };
}

const isExcludedTestCustomer = (row = {}) => isInternalTestContact(rowContact(row));
const isTermiteOrWdoEstimate = (row) => isTermiteTreatmentEstimate(row) || isWdoInspectionEstimate(row);

function rescueHeadline(prefixText, row = {}, fallback) {
  const { firstName, lastName } = rowContact(row);
  const name = firstName ? `${firstName}${lastName ? ` ${lastName[0].toUpperCase()}.` : ''}` : '';
  const raw = name && !breaksAlertRules(name) ? `${prefixText} for ${name}` : fallback;
  return cutAtWord(raw, MAX_HEADLINE_CHARS - `${ALERT_AREA} — `.length);
}

function asMs(raw) {
  if (!raw) return NaN;
  const ms = new Date(raw).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function viewBoundaryDate(row) {
  const raw = row.last_viewed_at || row.viewed_at || row.sent_at || row.created_at;
  const ms = asMs(raw);
  return Number.isFinite(ms) ? new Date(ms) : null;
}

const isStrictlyAfter = (stamp, anchor) => {
  const a = asMs(stamp);
  const b = asMs(anchor);
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
};

function hasFollowUpContact(bundle) {
  if (!bundle || !bundle.anchor) return false;
  return [bundle.textAt, bundle.backAt, bundle.inAt, bundle.replyAt].some((ts) => isStrictlyAfter(ts, bundle.anchor));
}

const isExpiredRow = (row, nowMs) => Boolean(row?.expires_at && asMs(row.expires_at) <= nowMs);
const isEligibleRow = (row) => Boolean(row && !isExcludedTestCustomer(row) && isTermiteOrWdoEstimate(row));

function isOpenUnsentDraftRow(row, nowMs) {
  return isEligibleRow(row) && !row.archived_at && !row.accepted_at && !row.sent_at && !isExpiredRow(row, nowMs)
    && UNSENT_DRAFT_SET.has(String(row.status || '').toLowerCase());
}

function isStaleUnsentDraft(row, staleCutoffMs, nowMs, maxAgeCutoffMs = nowMs - STALE_DRAFT_MAX_AGE_DAYS * 24 * 3600 * 1000) {
  if (!isOpenUnsentDraftRow(row, nowMs)) return false;
  const status = String(row.status || '').toLowerCase();
  if (status === 'scheduled') {
    const schedMs = asMs(row.scheduled_at);
    if (Number.isFinite(schedMs)) return schedMs <= nowMs && schedMs <= staleCutoffMs && schedMs >= maxAgeCutoffMs;
  }
  if (status === 'sending' || status === 'send_failed') {
    const attemptMs = asMs(row.updated_at || row.created_at);
    return Number.isFinite(attemptMs) && attemptMs <= staleCutoffMs && attemptMs >= maxAgeCutoffMs;
  }
  const createdMs = asMs(row.created_at);
  return Number.isFinite(createdMs) && createdMs <= staleCutoffMs && createdMs >= maxAgeCutoffMs;
}

function canCheckFollowUp(row) {
  const c = rowContact(row);
  return Boolean(c.customerId || c.phone || extractEmailAddresses(c.email).length > 0);
}

function isOpenHotRow(row, nowMs) {
  if (!isEligibleRow(row) || row.archived_at || row.accepted_at || isExpiredRow(row, nowMs) || !canCheckFollowUp(row)) return false;
  const status = String(row.status || '').toLowerCase();
  return (status === 'sent' || status === 'viewed') && Number(row.view_count) >= MIN_HOT_VIEWS;
}

async function loadTermiteCandidates(conn, since, staleCutoff, now) {
  const rows = await conn('estimates as e')
    .leftJoin('customers as c', 'c.id', 'e.customer_id')
    .whereNull('e.archived_at')
    .whereIn('e.status', [...UNSENT_DRAFT_STATUSES, 'sent', 'viewed'])
    .where((exp) => exp.whereNull('e.expires_at').orWhere('e.expires_at', '>', now))
    .where((qb) => {
      const draftTsExpr = "CASE WHEN e.status = 'scheduled' AND e.scheduled_at IS NOT NULL THEN e.scheduled_at WHEN e.status IN ('sending', 'send_failed') THEN COALESCE(e.updated_at, e.created_at) ELSE e.created_at END";
      qb.where((d) => d.whereIn('e.status', UNSENT_DRAFT_STATUSES).whereNull('e.sent_at')
        .whereRaw(`${draftTsExpr} <= ?`, [staleCutoff])
        .whereRaw(`${draftTsExpr} >= ?`, [since]))
        .orWhere((h) => h.whereIn('e.status', ['sent', 'viewed'])
          .whereRaw('COALESCE(e.last_viewed_at, e.viewed_at, e.sent_at, e.created_at) >= ?', [since]));
    })
    .select(...ESTIMATE_COLUMNS);
  return rows.filter(isEligibleRow);
}

async function loadEstimatesByIds(conn, ids) {
  if (!ids.length) return new Map();
  const rows = await conn('estimates as e')
    .leftJoin('customers as c', 'c.id', 'e.customer_id')
    .whereIn('e.id', ids)
    .select(...ESTIMATE_COLUMNS);
  return new Map(rows.map((r) => [String(r.id), r]));
}

function toContactItem(row) {
  const c = rowContact(row);
  return {
    id: String(row.id),
    kind: 'customer',
    bellAt: viewBoundaryDate(row),
    refs: { customerId: c.customerId, phone: c.phone, email: c.email },
  };
}

async function attachProspectEmailFollowUps(conn, items, bundles) {
  const prospects = items
    .filter((i) => !i.refs.customerId && i.bellAt)
    .map((i) => ({ item: i, addrs: new Set(extractEmailAddresses(i.refs.email)) }))
    .filter((p) => p.addrs.size > 0);
  if (!prospects.length) return;
  const allAddrs = [...new Set(prospects.flatMap((p) => [...p.addrs]))];
  const since = new Date(Math.min(...prospects.map((p) => p.item.bellAt.getTime())));
  const recipientText = "LOWER(CONCAT_WS(',', er.to_address, er.cc_address, er.bcc_address))";
  const sent = await conn('emails as er')
    .whereRaw(personSentFilter('er'))
    .where('er.received_at', '>', since)
    .whereRaw(`EXISTS (SELECT 1 FROM unnest(?::text[]) AS a(addr) WHERE strpos(${recipientText}, a.addr) > 0)`, [allAddrs])
    .select('er.to_address', 'er.cc_address', 'er.bcc_address', 'er.received_at');
  for (const row of sent) {
    const atMs = asMs(row.received_at);
    if (!Number.isFinite(atMs)) continue;
    const recipients = new Set(extractEmailAddresses([row.to_address, row.cc_address, row.bcc_address].filter(Boolean).join(',')));
    for (const { item, addrs } of prospects) {
      if (atMs <= item.bellAt.getTime() || ![...addrs].some((a) => recipients.has(a))) continue;
      const prev = bundles.get(item.id) || { anchor: item.bellAt, textAt: null, backAt: null, inAt: null, replyAt: null };
      if (!prev.replyAt || atMs > asMs(prev.replyAt)) prev.replyAt = new Date(atMs);
      bundles.set(item.id, prev);
    }
  }
}

async function loadHotContactBundles(conn, rows) {
  const items = rows.map(toContactItem).filter((item) => item.bellAt);
  if (!items.length) return new Map();
  const bundles = await loadContactBundles(items, { conn, bookedVisits: async () => new Map() });
  await attachProspectEmailFollowUps(conn, items, bundles);
  return bundles;
}

async function resolveExpiredOpenDraftKeys(conn, openDraftKeys, activeDraftKeys, staleCutoffMs, nowMs) {
  const candidates = openDraftKeys.filter((k) => !activeDraftKeys.has(k));
  if (!candidates.length) return [];
  const byId = await loadEstimatesByIds(conn, candidates.map((k) => k.slice(STALE_DRAFT_PREFIX.length)).filter(Boolean));
  return candidates.filter((k) => !isStaleUnsentDraft(byId.get(k.slice(STALE_DRAFT_PREFIX.length)), staleCutoffMs, nowMs));
}

async function resolveExpiredOpenHotKeys(conn, openHotKeys, activeHotKeys, knownBundles, nowMs) {
  const candidates = openHotKeys.filter((k) => !activeHotKeys.has(k));
  if (!candidates.length) return [];
  const byId = await loadEstimatesByIds(conn, candidates.map((k) => k.slice(HOT_UNFOLLOWED_PREFIX.length)).filter(Boolean));
  const extraRows = candidates
    .map((k) => ({ id: k.slice(HOT_UNFOLLOWED_PREFIX.length), row: byId.get(k.slice(HOT_UNFOLLOWED_PREFIX.length)) }))
    .filter(({ id, row }) => isOpenHotRow(row, nowMs) && !knownBundles.has(id))
    .map(({ row }) => row);
  const extraBundles = await loadHotContactBundles(conn, extraRows);
  return candidates.filter((key) => {
    const id = key.slice(HOT_UNFOLLOWED_PREFIX.length);
    const row = byId.get(id);
    if (!isOpenHotRow(row, nowMs)) return true;
    return hasFollowUpContact(knownBundles.get(id) || extraBundles.get(id));
  });
}

function buildRescueAlertBody(row, kind) {
  const isDraft = kind === 'stale_draft';
  return {
    area: ALERT_AREA,
    action: rescueHeadline(isDraft ? 'Send termite draft' : 'Follow up on viewed termite quote', row, isDraft ? 'Send stale termite draft' : 'Follow up on viewed termite quote'),
    why: isDraft
      ? 'Termite/WDO draft estimate has sat unsent for 24+ hours.'
      : `Customer viewed this termite/WDO quote ${Number(row.view_count) || MIN_HOT_VIEWS}+ times with no follow-up since last view.`,
    severity: 'needs-you',
    who: 'person',
    subject: row.customer_id ? { type: 'customer', id: String(row.customer_id) } : { type: 'estimate', id: String(row.id) },
    doneWhen: isDraft ? 'termite_draft_resolved' : 'termite_hot_quote_followed_up',
    link: `/admin/estimates?editEstimateId=${encodeURIComponent(String(row.id))}`,
  };
}

function partitionCandidates(rows, staleCutoffMs, nowMs) {
  const staleDrafts = [];
  const hotCandidates = [];
  for (const row of rows) {
    if (isStaleUnsentDraft(row, staleCutoffMs, nowMs)) staleDrafts.push(row);
    else if (isOpenHotRow(row, nowMs)) hotCandidates.push(row);
  }
  return { staleDrafts, hotCandidates };
}

async function runTermiteQuoteRescueSweep({ conn = defaultDb, now = new Date(), notifyFn = raiseAdminAlert } = {}) {
  const nowMs = now.getTime();
  const since = new Date(nowMs - LOOKBACK_DAYS * 24 * 3600 * 1000);
  const staleCutoffMs = nowMs - STALE_DRAFT_MIN_HOURS * 3600 * 1000;
  const rows = await loadTermiteCandidates(conn, since, new Date(staleCutoffMs), now);
  const { staleDrafts, hotCandidates } = partitionCandidates(rows, staleCutoffMs, nowMs);

  const contactBundles = await loadHotContactBundles(conn, hotCandidates);
  const unfollowedHot = hotCandidates.filter((row) => !hasFollowUpContact(contactBundles.get(String(row.id))));

  const activeDraftKeys = new Set(staleDrafts.map((r) => `${STALE_DRAFT_PREFIX}${r.id}`));
  const activeHotKeys = new Set(unfollowedHot.map((r) => `${HOT_UNFOLLOWED_PREFIX}${r.id}`));
  const [openDraftKeys, openHotKeys] = await Promise.all([
    openAdminAlertKeys(conn, STALE_DRAFT_PREFIX),
    openAdminAlertKeys(conn, HOT_UNFOLLOWED_PREFIX),
  ]);
  const [draftKeysToClose, hotKeysToClose] = await Promise.all([
    resolveExpiredOpenDraftKeys(conn, openDraftKeys, activeDraftKeys, staleCutoffMs, nowMs),
    resolveExpiredOpenHotKeys(conn, openHotKeys, activeHotKeys, contactBundles, nowMs),
  ]);
  await Promise.all([
    closeAdminAlertKeys(conn, draftKeysToClose, 'termite_draft_resolved', { now, resolution: 'Termite draft was sent or closed' }),
    closeAdminAlertKeys(conn, hotKeysToClose, 'termite_hot_quote_followed_up', { now, resolution: 'Followed up or quote closed' }),
  ]);

  let raised = 0;
  for (const [list, prefix, kind] of [[staleDrafts, STALE_DRAFT_PREFIX, 'stale_draft'], [unfollowedHot, HOT_UNFOLLOWED_PREFIX, 'viewed_no_followup']]) {
    for (const row of list) {
      const c = rowContact(row);
      const dedupeKey = `${prefix}${row.id}`;
      const res = await notifyFn(ALERT_CATEGORY, buildRescueAlertBody(row, kind), {
        bellDefault: true, dedupeOpenOnly: true, dedupeKey,
        metadata: {
          dedupeKey, estimateId: String(row.id), kind,
          ...(c.customerId ? { customerId: c.customerId } : {}),
          ...(c.phone ? { phone: c.phone } : {}),
        },
      });
      if (res && !res.suppressed && res.deduped !== true) raised += 1;
    }
  }
  return { staleDrafts: staleDrafts.length, unfollowedHot: unfollowedHot.length, raised };
}

module.exports = {
  STALE_DRAFT_PREFIX, HOT_UNFOLLOWED_PREFIX,
  isExcludedTestCustomer, isTermiteOrWdoEstimate, hasFollowUpContact, runTermiteQuoteRescueSweep,
};
