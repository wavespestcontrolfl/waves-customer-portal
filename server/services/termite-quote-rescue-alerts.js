'use strict';

/**
 * Daily internal Termite & WDO Quote Rescue alerts ($0 spend, zero customer comms):
 *   1. Stale unsent termite/WDO drafts >= 24h old (`termite-draft-stale:<id>`),
 *      including scheduled/sending/send_failed rows and unlinked prospect estimates.
 *   2. Active sent/viewed termite/WDO quotes with >= 2 views and zero follow-up
 *      strictly after the latest view (`termite-quote-hot-unfollowed:<id>`).
 * Excludes internal/test contacts via exact `isInternalTestContact` identity.
 */

const defaultDb = require('../models/db');
const { isInternalTestContact } = require('./internal-test-customers');
const { isTermiteTreatmentEstimate, isWdoInspectionEstimate } = require('./wdo-positive-finding-alert');
const { loadContactBundles } = require('./admin-alert-contact-witnesses');
const { raiseAdminAlert, cutAtWord, breaksAlertRules, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const { closeAdminAlertKeys, openAdminAlertKeys } = require('./admin-alert-episodes');

const STALE_DRAFT_PREFIX = 'termite-draft-stale:';
const HOT_UNFOLLOWED_PREFIX = 'termite-quote-hot-unfollowed:';
const ALERT_CATEGORY = 'estimate';
const ALERT_AREA = 'Estimates';
const STALE_DRAFT_MIN_HOURS = 24;
const LOOKBACK_DAYS = 14;
const MIN_HOT_VIEWS = 2;
const UNSENT_DRAFT_STATUSES = ['draft', 'scheduled', 'sending', 'send_failed'];
const UNSENT_DRAFT_SET = new Set(UNSENT_DRAFT_STATUSES);

const ESTIMATE_COLUMNS = [
  'e.id', 'e.customer_id', 'e.status', 'e.source', 'e.archived_at', 'e.created_at',
  'e.sent_at', 'e.viewed_at', 'e.last_viewed_at', 'e.view_count', 'e.accepted_at', 'e.expires_at',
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

function isExcludedTestCustomer(row = {}) {
  return isInternalTestContact(rowContact(row));
}

function isTermiteOrWdoEstimate(row) {
  return isTermiteTreatmentEstimate(row) || isWdoInspectionEstimate(row);
}

function rescueHeadline(prefixText, row = {}, fallback) {
  const { firstName, lastName } = rowContact(row);
  const name = firstName ? `${firstName}${lastName ? ` ${lastName[0].toUpperCase()}.` : ''}` : '';
  const raw = name && !breaksAlertRules(name) ? `${prefixText} for ${name}` : fallback;
  return cutAtWord(raw, MAX_HEADLINE_CHARS - `${ALERT_AREA} — `.length);
}

function viewBoundaryDate(row) {
  const raw = row.last_viewed_at || row.viewed_at || row.sent_at || row.created_at;
  const d = raw ? new Date(raw) : null;
  return d && !Number.isNaN(d.getTime()) ? d : null;
}

function isStrictlyAfter(stamp, anchor) {
  if (!stamp || !anchor) return false;
  const a = new Date(stamp).getTime();
  const b = new Date(anchor).getTime();
  return Number.isFinite(a) && Number.isFinite(b) && a > b;
}

function hasFollowUpContact(bundle) {
  if (!bundle || !bundle.anchor) return false;
  return [bundle.textAt, bundle.backAt, bundle.inAt, bundle.replyAt].some((ts) => isStrictlyAfter(ts, bundle.anchor));
}

function isExpiredRow(row, nowMs) {
  if (!row || !row.expires_at) return false;
  const expMs = new Date(row.expires_at).getTime();
  return Number.isFinite(expMs) && expMs <= nowMs;
}

function isEligibleRow(row) {
  return Boolean(row && !isExcludedTestCustomer(row) && isTermiteOrWdoEstimate(row));
}

function isOpenStaleDraftRow(row) {
  return isEligibleRow(row) && !row.archived_at && !row.accepted_at && !row.sent_at
    && UNSENT_DRAFT_SET.has(String(row.status || '').toLowerCase());
}

function isOpenHotRow(row, nowMs) {
  if (!isEligibleRow(row) || row.archived_at || row.accepted_at || isExpiredRow(row, nowMs)) return false;
  const status = String(row.status || '').toLowerCase();
  return (status === 'sent' || status === 'viewed') && Number(row.view_count) >= MIN_HOT_VIEWS;
}

async function loadTermiteCandidates(conn, since, staleCutoff, now) {
  const rows = await conn('estimates as e')
    .leftJoin('customers as c', 'c.id', 'e.customer_id')
    .whereNull('e.archived_at')
    .whereIn('e.status', [...UNSENT_DRAFT_STATUSES, 'sent', 'viewed'])
    .where((qb) => {
      qb.where((d) => d.whereIn('e.status', UNSENT_DRAFT_STATUSES).whereNull('e.sent_at').where('e.created_at', '<=', staleCutoff))
        .orWhere((h) => h.whereIn('e.status', ['sent', 'viewed'])
          .where((exp) => exp.whereNull('e.expires_at').orWhere('e.expires_at', '>', now))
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

async function resolveExpiredOpenDraftKeys(conn, openDraftKeys, activeDraftKeys) {
  const candidates = openDraftKeys.filter((k) => !activeDraftKeys.has(k));
  if (!candidates.length) return [];
  const byId = await loadEstimatesByIds(conn, candidates.map((k) => k.slice(STALE_DRAFT_PREFIX.length)).filter(Boolean));
  return candidates.filter((k) => !isOpenStaleDraftRow(byId.get(k.slice(STALE_DRAFT_PREFIX.length))));
}

async function resolveExpiredOpenHotKeys(conn, openHotKeys, activeHotKeys, knownBundles, nowMs) {
  const candidates = openHotKeys.filter((k) => !activeHotKeys.has(k));
  if (!candidates.length) return [];
  const byId = await loadEstimatesByIds(conn, candidates.map((k) => k.slice(HOT_UNFOLLOWED_PREFIX.length)).filter(Boolean));
  const extraItems = candidates
    .map((k) => ({ id: k.slice(HOT_UNFOLLOWED_PREFIX.length), row: byId.get(k.slice(HOT_UNFOLLOWED_PREFIX.length)) }))
    .filter(({ id, row }) => isOpenHotRow(row, nowMs) && !knownBundles.has(id))
    .map(({ row }) => toContactItem(row))
    .filter((item) => item.bellAt);
  const extraBundles = extraItems.length
    ? await loadContactBundles(extraItems, { conn, bookedVisits: async () => new Map() })
    : new Map();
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
    const createdMs = new Date(row.created_at).getTime();
    if (isOpenStaleDraftRow(row) && Number.isFinite(createdMs) && createdMs <= staleCutoffMs) staleDrafts.push(row);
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

  const hotItems = hotCandidates.map(toContactItem).filter((item) => item.bellAt);
  const contactBundles = hotItems.length ? await loadContactBundles(hotItems, { conn, bookedVisits: async () => new Map() }) : new Map();
  const unfollowedHot = hotCandidates.filter((row) => !hasFollowUpContact(contactBundles.get(String(row.id))));

  const activeDraftKeys = new Set(staleDrafts.map((r) => `${STALE_DRAFT_PREFIX}${r.id}`));
  const activeHotKeys = new Set(unfollowedHot.map((r) => `${HOT_UNFOLLOWED_PREFIX}${r.id}`));
  const [openDraftKeys, openHotKeys] = await Promise.all([
    openAdminAlertKeys(conn, STALE_DRAFT_PREFIX),
    openAdminAlertKeys(conn, HOT_UNFOLLOWED_PREFIX),
  ]);
  const [draftKeysToClose, hotKeysToClose] = await Promise.all([
    resolveExpiredOpenDraftKeys(conn, openDraftKeys, activeDraftKeys),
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
      if (res && !res.suppressed) raised += 1;
    }
  }
  return { staleDrafts: staleDrafts.length, unfollowedHot: unfollowedHot.length, raised };
}

module.exports = {
  STALE_DRAFT_PREFIX, HOT_UNFOLLOWED_PREFIX,
  isExcludedTestCustomer, isTermiteOrWdoEstimate, hasFollowUpContact, runTermiteQuoteRescueSweep,
};
