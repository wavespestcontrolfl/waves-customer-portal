'use strict';

/**
 * Daily internal Quote Rescue alerts ($0 spend, zero customer comms):
 *   1. Stale unsent termite/WDO drafts >= 24h old (`termite-draft-stale:<id>`),
 *      respecting future scheduled_at and in-progress sending timestamps.
 *      (Non-termite drafts stay covered by `unsent-draft-quotes-eod`.)
 *   2. Active sent/viewed termite/WDO, high-value (>= $800), or multi-service
 *      quotes with >= 2 views and zero follow-up strictly after the latest
 *      view (`termite-quote-hot-unfollowed:<id>`), including verified email
 *      follow-ups for unlinked prospects.
 * Excludes internal/test contacts via exact `isInternalTestContact` identity.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { isInternalTestContact } = require('./internal-test-customers');
const { isTermiteTreatmentEstimate, isWdoInspectionEstimate } = require('./wdo-positive-finding-alert');
const { parseEstimateData, serviceKeysFromText } = require('./estimate-service-lines');
const { loadContactBundles } = require('./admin-alert-contact-witnesses');
const { personSentFilter, extractEmailAddresses } = require('./email/email-customer-link');
const { raiseAdminAlert, cutAtWord, breaksAlertRules, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('./admin-alert-compose');
const { closeAdminAlertKeys, openAdminAlertKeys, openAdminAlertMetadata } = require('./admin-alert-episodes');
const { stripEmoji } = require('../utils/strip-emoji');

const STALE_DRAFT_PREFIX = 'termite-draft-stale:';
const HOT_UNFOLLOWED_PREFIX = 'termite-quote-hot-unfollowed:';
const ALERT_CATEGORY = 'estimate';
const ALERT_AREA = 'Estimates';
const STALE_DRAFT_MIN_HOURS = 24;
const LOOKBACK_DAYS = 14;
const STALE_DRAFT_MAX_AGE_DAYS = LOOKBACK_DAYS;
const MIN_HOT_VIEWS = 2;
const HIGH_VALUE_HOT_MIN_DOLLARS = 800;
const UNSENT_DRAFT_STATUSES = ['draft', 'scheduled', 'sending', 'send_failed'];
const UNSENT_DRAFT_SET = new Set(UNSENT_DRAFT_STATUSES);

const ESTIMATE_COLUMNS = [
  'e.id', 'e.customer_id', 'e.status', 'e.source', 'e.archived_at', 'e.created_at', 'e.updated_at',
  'e.sent_at', 'e.scheduled_at', 'e.viewed_at', 'e.last_viewed_at', 'e.view_count', 'e.accepted_at', 'e.expires_at',
  'e.customer_name', 'e.customer_phone', 'e.customer_email', 'e.service_interest',
  'e.annual_total', 'e.onetime_total', 'e.monthly_total', 'e.estimate_data', 'e.pricing_authority',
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

const positiveNumber = (raw) => { const n = Number(raw); return Number.isFinite(n) && n > 0 ? n : 0; };

function estimateDataDollarFallback(estimateData) {
  const data = parseEstimateData(estimateData);
  if (!data) return 0;
  const r = data.result || {};
  const s = data.summary || {};
  const direct = Math.max(
    positiveNumber(r.annualTotal), positiveNumber(r.oneTimeTotal), positiveNumber(r.total),
    positiveNumber(s.annualTotal), positiveNumber(s.oneTimeTotal), positiveNumber(s.total),
    positiveNumber(r.monthlyTotal) * 12, positiveNumber(s.monthlyTotal) * 12,
  );
  if (direct > 0) return direct;
  const items = [...(Array.isArray(r.oneTime?.items) ? r.oneTime.items : []), ...(Array.isArray(r.recurring?.items) ? r.recurring.items : [])];
  return items.reduce((sum, item) => (
    !item || item.kind === 'discount' || item.kind === 'included'
      ? sum
      : sum + Math.max(positiveNumber(item.annualTotal ?? item.annual), positiveNumber(item.price ?? item.amount ?? item.total), positiveNumber(item.monthly ?? item.mo) * 12)
  ), 0);
}

function estimateDollarValue(row = {}) {
  const top = Math.max(positiveNumber(row.annual_total), positiveNumber(row.onetime_total), positiveNumber(row.monthly_total) * 12);
  return top > 0 ? top : estimateDataDollarFallback(row.estimate_data);
}

const addServiceKeysFromText = (text, keys) => serviceKeysFromText(text).forEach((k) => keys.add(k));

function addListServiceKeys(list, keys) {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (typeof item === 'string') addServiceKeysFromText(item, keys);
    else if (item && typeof item === 'object' && item.kind !== 'discount' && item.kind !== 'included') {
      addServiceKeysFromText(`${item.serviceKey || item.service_key || item.service || ''} ${item.name || item.label || ''}`, keys);
    }
  }
}

function collectDataServiceKeys(estimateData) {
  const data = parseEstimateData(estimateData);
  if (!data) return new Set();
  const keys = new Set();
  [data.result?.recurring?.items, data.result?.oneTime?.items, data.result?.programs, data.estimatorEngine?.services, data.inputs?.services]
    .forEach((list) => addListServiceKeys(list, keys));
  const inputSvcs = data.inputs?.services;
  if (inputSvcs && typeof inputSvcs === 'object' && !Array.isArray(inputSvcs)) {
    for (const [k, v] of Object.entries(inputSvcs)) {
      if (v && (typeof v !== 'object' || (v.enabled !== false && v.selected !== false))) addServiceKeysFromText(k, keys);
    }
  }
  return keys;
}

const isMultiServiceEstimate = (row = {}) => serviceKeysFromText(row.service_interest).length >= 2 || collectDataServiceKeys(row.estimate_data).size >= 2;
const isHighValueOrMultiServiceEstimate = (row = {}) => Boolean(row && (estimateDollarValue(row) >= HIGH_VALUE_HOT_MIN_DOLLARS || isMultiServiceEstimate(row)));
const isHotRescueEligibleRow = (row) => Boolean(row && !isExcludedTestCustomer(row) && (isTermiteOrWdoEstimate(row) || isHighValueOrMultiServiceEstimate(row)));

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
  return [bundle.textAt, bundle.backAt, bundle.inAt, bundle.replyAt, bundle.portalAt].some((ts) => isStrictlyAfter(ts, bundle.anchor));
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
  if (!isHotRescueEligibleRow(row) || row.archived_at || row.accepted_at || isExpiredRow(row, nowMs) || !canCheckFollowUp(row)) {
    return false;
  }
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
  return rows.filter(isHotRescueEligibleRow);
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

function safeServiceLabel(raw) {
  const cleaned = stripEmoji(String(raw || ''))
    .replace(/[_]+/g, ' ')
    .replace(/[!?[\]]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const short = cutAtWord(cleaned, 30);
  return short && !breaksAlertRules(short) ? short : '';
}

function buildHotQuoteWhy(row) {
  const views = Number(row.view_count) || MIN_HOT_VIEWS;
  if (isTermiteOrWdoEstimate(row)) {
    return `Customer viewed this termite/WDO quote ${views}+ times with no follow-up since last view.`;
  }
  const label = safeServiceLabel(row.service_interest);
  const dollars = estimateDollarValue(row);
  const moneyTag = dollars > 0 ? ` ($${Math.round(dollars).toLocaleString('en-US')})` : '';
  const quoteDesc = label ? `${label} quote${moneyTag}` : `quote${moneyTag}`;
  return cutAtWord(`Customer viewed this ${quoteDesc} ${views}+ times with no follow-up yet.`, MAX_WHY_CHARS);
}

function buildRescueAlertBody(row, kind) {
  const isDraft = kind === 'stale_draft';
  const isTermite = isTermiteOrWdoEstimate(row);
  const hotPrefix = isTermite ? 'Follow up on viewed termite quote' : 'Follow up on viewed quote';
  return {
    area: ALERT_AREA,
    action: rescueHeadline(isDraft ? 'Send termite draft' : hotPrefix, row, isDraft ? 'Send stale termite draft' : hotPrefix),
    why: isDraft
      ? 'Termite/WDO draft estimate has sat unsent for 24+ hours.'
      : buildHotQuoteWhy(row),
    severity: 'needs-you',
    who: 'person',
    subject: row.customer_id ? { type: 'customer', id: String(row.customer_id) } : { type: 'estimate', id: String(row.id) },
    doneWhen: isDraft ? 'termite_draft_resolved' : 'termite_hot_quote_followed_up',
    link: `/admin/estimates?editEstimateId=${encodeURIComponent(String(row.id))}`,
    ...require('./alert-call-button').callButtonField({ customerId: row.customer_id }),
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

// The alerts that said the customer looked: "follow up" takes over from both.
const HOT_VIEW_KEY_PREFIXES = ['estimate_hot_view:', 'estimate-viewed:'];
const ESTIMATE_HOT_ALERT_LOCK_NS = 'estimate-hot-quote-alert';

async function supersedeOpenHotViewAlert(conn, estimateId, now) {
  const q = typeof conn === 'function' ? conn('notifications') : null;
  if (!q || typeof q.where !== 'function' || typeof q.whereRaw !== 'function') return 0;
  const dedupeKeys = HOT_VIEW_KEY_PREFIXES.map((prefix) => `${prefix}${estimateId}`);
  const { doneColumns, openToCloser } = require('./notification-service')._private;
  // Probe through openToCloser (includes open, person-done, and quiet-72h rows
  // so stale Reopen stays disabled) without swallowing SQL errors inside the tx.
  const probe = openToCloser(
    q.where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ANY(?::text[])", [dedupeKeys]),
    'supersede',
  );
  const existing = typeof probe.first === 'function'
    ? await probe.first('id')
    : (typeof probe.select === 'function' ? (await probe.select('id'))?.[0] : null);
  if (!existing) return 0;
  const target = conn('notifications')
    .where({ recipient_type: 'admin' }).whereRaw("metadata->>'dedupeKey' = ANY(?::text[])", [dedupeKeys]);
  if (typeof target.whereNull !== 'function') return 0;
  return openToCloser(target, 'supersede').update(
    doneColumns({ by: 'supersede', resolution: 'Covered by viewed quote follow-up alert', at: now, keepExisting: true, conn }),
  );
}

async function dispatchRescueAlert({ conn, row, prefix, kind, now, notifyFn }) {
  const c = rowContact(row);
  const dedupeKey = `${prefix}${row.id}`;
  const runInConn = async (trx) => {
    const res = await notifyFn(ALERT_CATEGORY, buildRescueAlertBody(row, kind), {
      bellDefault: true, dedupeOpenOnly: true, dedupeKey,
      ...(trx && trx !== conn ? { trx } : {}),
      metadata: {
        dedupeKey, estimateId: String(row.id), kind,
        ...(c.customerId ? { customerId: c.customerId } : {}),
        ...(c.phone ? { phone: c.phone } : {}),
      },
    });
    if (!res) {
      const writeErr = new Error('notification_write_failed');
      writeErr.code = 'notification_write_failed';
      throw writeErr;
    }
    if (res.suppressed) return 0;
    if (kind === 'viewed_no_followup') await supersedeOpenHotViewAlert(trx, row.id, now);
    return res.deduped !== true ? 1 : 0;
  };
  if (kind === 'viewed_no_followup' && conn && typeof conn.transaction === 'function') {
    return conn.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', [ESTIMATE_HOT_ALERT_LOCK_NS, String(row.id)]);
      return runInConn(trx);
    });
  }
  return runInConn(conn);
}

function safeDispatchErrCode(err) {
  const safeSummary = require('./notification-service').safeErrorSummary;
  return typeof safeSummary === 'function' ? safeSummary(err) : (err?.code || err?.name || 'error');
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

  const unsentKeys = new Set(staleDrafts.length ? (await openAdminAlertMetadata(conn, 'estimate-unsent:', { undone: true })).map((meta) => meta.dedupeKey) : []);
  let raised = 0;
  const dispatchErrors = [];
  for (const [list, prefix, kind] of [[staleDrafts, STALE_DRAFT_PREFIX, 'stale_draft'], [unfollowedHot, HOT_UNFOLLOWED_PREFIX, 'viewed_no_followup']]) {
    for (const row of list) {
      // "X's estimate was not sent" is already open for it: the same draft, the same thing to do.
      if (kind === 'stale_draft' && unsentKeys.has(`estimate-unsent:${row.id}`)) continue;
      try {
        raised += await dispatchRescueAlert({ conn, row, prefix, kind, now, notifyFn });
      } catch (err) {
        const errCode = safeDispatchErrCode(err);
        logger.warn(`[termite-quote-rescue] failed to dispatch ${kind} alert for estimate ${row?.id}: ${errCode}`);
        dispatchErrors.push(`${row?.id}:${errCode}`);
      }
    }
  }
  if (dispatchErrors.length) {
    const err = new Error(`Termite quote rescue dispatch failed for ${dispatchErrors.length} estimate(s): ${dispatchErrors.join(', ')}`);
    err.summary = { staleDrafts: staleDrafts.length, unfollowedHot: unfollowedHot.length, raised, failed: dispatchErrors.length };
    throw err;
  }
  return { staleDrafts: staleDrafts.length, unfollowedHot: unfollowedHot.length, raised };
}

module.exports = {
  STALE_DRAFT_PREFIX, HOT_UNFOLLOWED_PREFIX, HIGH_VALUE_HOT_MIN_DOLLARS,
  isExcludedTestCustomer, isTermiteOrWdoEstimate, isHighValueOrMultiServiceEstimate,
  hasFollowUpContact, runTermiteQuoteRescueSweep,
};
