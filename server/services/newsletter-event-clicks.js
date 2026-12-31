/**
 * Event-level click attribution
 * (owner spec 2026-07-28, PR 5).
 *
 * Tracking flow:
 *   1. The compact assembler renders every details link as a
 *      {{evclick:<eventId>}} token instead of the raw event URL.
 *   2. At send time the sender substitutes each token PER RECIPIENT with
 *      /api/public/newsletter/e/<engagement_token>/<eventId> (SendGrid
 *      substitutions — same mechanics as the quiz/feedback tokens).
 *   3. The public route records the click (deduped per recipient+event)
 *      and 302s to the DB-locked event URL. Like all industry email
 *      click tracking, scanner prefetch can record a click — the unique
 *      constraint caps that inflation at one per recipient/event, and it
 *      applies uniformly across events.
 *   4. Proof / preview / archive render the tokens as the DIRECT event
 *      URLs (resolveEvclickDirect) — tracking applies to real sends only.
 */

const db = require('../models/db');
const logger = require('./logger');

const EVCLICK_TOKEN = (eventId) => `{{evclick:${eventId}}}`;
const EVCLICK_RE = /\{\{evclick:([0-9a-f-]{36})\}\}/gi;

function trackingUrl(engagementToken, eventId) {
  // Canonical portal-url helper — normalization (trailing slashes) and
  // legacy-fallback handling live there, never re-derived here.
  const { portalUrl } = require('../utils/portal-url');
  return portalUrl(`/api/public/newsletter/e/${encodeURIComponent(engagementToken)}/${eventId}`);
}

/** All evclick event ids present in a body. */
function evclickIdsInBody(body) {
  const ids = new Set();
  let m;
  const re = new RegExp(EVCLICK_RE.source, 'gi');
  while ((m = re.exec(String(body || ''))) !== null) ids.add(m[1].toLowerCase());
  return [...ids];
}

/**
 * Per-recipient SendGrid substitution map for every evclick token in the
 * body. A recipient without an engagement token falls back to the DIRECT
 * event URL (never a broken link), which is also the fallback when the
 * event id has no known URL.
 */
function buildEvclickSubstitutions(body, { token, urlById = new Map() } = {}) {
  const subs = {};
  for (const id of evclickIdsInBody(body)) {
    const direct = urlById.get(id) || 'https://www.wavespestcontrol.com/';
    subs[EVCLICK_TOKEN(id)] = token ? trackingUrl(token, id) : direct;
  }
  return subs;
}

/** Resolve evclick tokens to DIRECT urls (proof/preview/archive render). */
function resolveEvclickDirect(body, urlById = new Map()) {
  return String(body || '').replace(new RegExp(EVCLICK_RE.source, 'gi'), (_, id) => (
    urlById.get(String(id).toLowerCase()) || 'https://www.wavespestcontrol.com/'
  ));
}

/** Load { eventIdLower → event_url } for a send's locked + alternate ids. */
async function eventUrlMapForSend(send, knex = db) {
  const { parseLockedEventIds } = require('./newsletter-event-selection');
  const ids = [...new Set([
    ...parseLockedEventIds(send?.event_ids),
    ...parseLockedEventIds(send?.alternate_event_ids),
  ].map(String))];
  if (!ids.length) return new Map();
  const rows = await knex('events_raw').whereIn('id', ids).select('id', 'event_url');
  return new Map(rows.map((r) => [String(r.id).toLowerCase(), r.event_url || null]));
}

// Mail-security scanners and generic bots prefetch every link at
// delivery time. With per-recipient dedupe, a scanner row would become
// the SOLE allowed row and the later human click would be discarded —
// so bot-classified hits record as kind='prefetch' (kept for
// observability, EXCLUDED from rollups and learning) while the human
// 'details' slot stays open. UA sniffing is imperfect; it removes the
// dominant known-scanner signal rather than claiming perfection.
const BOT_UA_RE = /(bot|crawler|spider|preview|prefetch|scan|proofpoint|barracuda|mimecast|symantec|trendmicro|forcepoint|fireeye|googleimageproxy|urldefense|safelinks|python-requests|python-urllib|curl\/|wget\/|libwww|okhttp|go-http-client|headless)/i;

function classifyClickAgent(userAgent) {
  const ua = String(userAgent || '').trim();
  if (!ua) return 'prefetch';
  return BOT_UA_RE.test(ua) ? 'prefetch' : 'details';
}

/**
 * Record one click (deduped). Returns the redirect URL — always a URL,
 * even when nothing was recorded (unknown token = untracked redirect).
 */
const CLICK_FALLBACK_URL = 'https://www.wavespestcontrol.com/';
const UUID_SHAPE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function newsletterClickBound() {
  const { newsletterClickBoundLive } = require('../config/feature-gates');
  return newsletterClickBoundLive();
}

/**
 * GATE_NEWSLETTER_CLICK_BOUND: the redirect target is honoured only when the
 * engagement token names a real delivery AND the event is in that send's
 * lineup (locked or alternate ids — the ids the sender substitutes links
 * for). Any other (token, event) pair goes to the homepage, so the portal
 * host cannot be used to bounce a visitor to an arbitrary events_raw URL.
 * Returns { delivery, send, lockedIds, member } (delivery null = unknown token).
 */
async function sendMembershipFor(engagementToken, eventId, knex = db) {
  const { parseLockedEventIds } = require('./newsletter-event-selection');
  // Engagement tokens are uuids; any other shape is answered without a query.
  if (!UUID_SHAPE_RE.test(String(engagementToken || ''))) return { delivery: null, lockedIds: [], member: false };
  const delivery = await knex('newsletter_send_deliveries')
    .where({ engagement_token: engagementToken })
    .first('id', 'send_id');
  if (!delivery) return { delivery: null, lockedIds: [], member: false };
  const send = await knex('newsletter_sends').where({ id: delivery.send_id })
    .first('event_ids', 'alternate_event_ids', 'event_url_snapshot');
  const lockedIds = parseLockedEventIds(send?.event_ids).map((id) => String(id).toLowerCase());
  const alternateIds = parseLockedEventIds(send?.alternate_event_ids).map((id) => String(id).toLowerCase());
  const target = String(eventId).toLowerCase();
  return {
    delivery,
    lockedIds,
    member: lockedIds.includes(target) || alternateIds.includes(target),
    snapshotUrl: snapshotUrlFor(send?.event_url_snapshot, target),
  };
}

/**
 * The URL a send carried for an event, from newsletter_sends.event_url_snapshot
 * (written at send time with the gate on). undefined = no snapshot for this
 * send (sent before the gate), so the caller falls back to the live URL;
 * null = the send has a snapshot but no usable URL for the event (homepage).
 */
function snapshotUrlFor(snapshot, eventIdLower) {
  let map = snapshot;
  if (typeof map === 'string') {
    try { map = JSON.parse(map); } catch { return undefined; }
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) return undefined;
  // A send WITH a snapshot that lacks this event never falls back to the
  // live URL: that would let a feed re-point the link after all.
  if (!Object.prototype.hasOwnProperty.call(map, eventIdLower)) return null;
  const url = map[eventIdLower];
  return typeof url === 'string' && /^https?:\/\//i.test(url) ? url : null;
}

/**
 * Snapshot { eventIdLower: url } for a send, written once at send time with
 * GATE_NEWSLETTER_CLICK_BOUND on. A resumed send reuses the stored snapshot
 * so every batch links the same URLs. Returns the Map the sender substitutes
 * with. Fail-open to the live map (logged): a snapshot write must never stop
 * a send; the redirect then falls back to the live URL for that send.
 */
async function snapshotEventUrlsForSend(send, liveUrlById, knex = db) {
  if (!newsletterClickBound() || !send?.id) return liveUrlById;
  try {
    const stored = await knex('newsletter_sends').where({ id: send.id }).first('event_url_snapshot');
    let map = stored?.event_url_snapshot;
    if (typeof map === 'string') { try { map = JSON.parse(map); } catch { map = null; } }
    if (map && typeof map === 'object' && !Array.isArray(map)) {
      // Resumed send: keep every stored URL; an event added to the lineup
      // since the first batch is added once with its URL as of now.
      const merged = new Map(Object.entries(map).map(([k, v]) => [String(k).toLowerCase(), v || null]));
      const added = [...liveUrlById].filter(([k]) => !merged.has(String(k).toLowerCase()));
      if (!added.length) return merged;
      // One atomic jsonb merge where the STORED entries win (`new || stored`),
      // so concurrent batches can only add keys, never replace one; then
      // link exactly what is stored.
      const addObj = Object.fromEntries(added.map(([k, v]) => [String(k).toLowerCase(), v || null]));
      await knex('newsletter_sends').where({ id: send.id })
        .update({ event_url_snapshot: knex.raw('CAST(? AS jsonb) || event_url_snapshot', [JSON.stringify(addObj)]) });
      const after = await knex('newsletter_sends').where({ id: send.id }).first('event_url_snapshot');
      let amap = after?.event_url_snapshot;
      if (typeof amap === 'string') { try { amap = JSON.parse(amap); } catch { amap = null; } }
      return amap && typeof amap === 'object' && !Array.isArray(amap)
        ? new Map(Object.entries(amap).map(([k, v]) => [String(k).toLowerCase(), v || null]))
        : merged;
    }
    const obj = Object.fromEntries([...liveUrlById].map(([k, v]) => [String(k).toLowerCase(), v || null]));
    const written = await knex('newsletter_sends').where({ id: send.id }).whereNull('event_url_snapshot')
      .update({ event_url_snapshot: JSON.stringify(obj) });
    if (written) return liveUrlById;
    // Another batch stored the snapshot first: link exactly what it stored.
    const winner = await knex('newsletter_sends').where({ id: send.id }).first('event_url_snapshot');
    let wmap = winner?.event_url_snapshot;
    if (typeof wmap === 'string') { try { wmap = JSON.parse(wmap); } catch { wmap = null; } }
    return wmap && typeof wmap === 'object' && !Array.isArray(wmap)
      ? new Map(Object.entries(wmap).map(([k, v]) => [String(k).toLowerCase(), v || null]))
      : liveUrlById;
  } catch (err) {
    logger.warn(`[newsletter-event-clicks] event URL snapshot failed (live URLs used): ${err.message}`);
    return liveUrlById;
  }
}

/**
 * Redirect target for a click that is NOT being recorded (the per-IP click
 * budget is spent). Gate off = the event's URL, as before; gate on = only for
 * a real delivery whose send carries the event.
 */
async function eventRedirectWithoutRecording({ engagementToken, eventId }, knex = db) {
  // Over-budget path: with the gate on, a token that cannot be a delivery
  // goes home before any lookup, so replayed junk costs no database work.
  if (newsletterClickBound() && !UUID_SHAPE_RE.test(String(engagementToken || ''))) return CLICK_FALLBACK_URL;
  const event = await knex('events_raw').where({ id: eventId }).first('id', 'event_url');
  if (!event) return CLICK_FALLBACK_URL;
  if (!newsletterClickBound()) return event.event_url || CLICK_FALLBACK_URL;
  try {
    const { member, snapshotUrl } = await sendMembershipFor(engagementToken, eventId, knex);
    if (!member) return CLICK_FALLBACK_URL;
    if (snapshotUrl !== undefined) return snapshotUrl || CLICK_FALLBACK_URL;
    return event.event_url || CLICK_FALLBACK_URL;
  } catch (err) {
    logger.warn(`[newsletter-event-clicks] membership check failed (homepage): ${err.message}`);
    return CLICK_FALLBACK_URL;
  }
}

/**
 * Record one click (deduped). Returns the redirect URL — always a URL,
 * even when nothing was recorded (unknown token = untracked redirect;
 * with GATE_NEWSLETTER_CLICK_BOUND on, an unknown token or an event outside
 * the send's lineup redirects to the homepage instead).
 */
async function recordEventClick({ engagementToken, eventId, userAgent }, knex = db) {
  // Gate on: a token that cannot be a delivery goes home before any read.
  if (newsletterClickBound() && !UUID_SHAPE_RE.test(String(engagementToken || ''))) {
    return { redirectUrl: CLICK_FALLBACK_URL, recorded: false };
  }
  const event = await knex('events_raw').where({ id: eventId }).first('id', 'event_url');
  const fallback = CLICK_FALLBACK_URL;
  const destination = event?.event_url || fallback;
  if (!event) return { redirectUrl: fallback, recorded: false };
  const bound = newsletterClickBound();
  // Gate on: the event URL is released only after membership is verified;
  // a failed membership lookup goes home, a failed click-row write after
  // verification still sends the reader to the event.
  let verifiedTarget = bound ? fallback : destination;
  try {
    const { delivery, lockedIds, member, snapshotUrl } = await sendMembershipFor(engagementToken, eventId, knex);
    if (!delivery) return { redirectUrl: bound ? fallback : destination, recorded: false };
    // Gate on: a member event goes to the URL the send carried (snapshot),
    // or the live URL for a send made before snapshots existed.
    const memberTarget = snapshotUrl !== undefined ? (snapshotUrl || fallback) : destination;
    const unboundTarget = bound ? (member ? memberTarget : fallback) : destination;
    verifiedTarget = unboundTarget;
    const position = lockedIds.indexOf(String(eventId).toLowerCase());
    if (position < 0) {
      // The event is not in this send's lineup — anyone holding a delivery
      // URL could otherwise swap in an arbitrary events_raw UUID and
      // poison the rollup and future scoring. Redirect, never record.
      return { redirectUrl: unboundTarget, recorded: false };
    }
    await knex('newsletter_event_clicks')
      .insert({
        send_id: delivery.send_id,
        event_id: eventId,
        engagement_token: engagementToken,
        position,
        kind: classifyClickAgent(userAgent),
      })
      .onConflict(['send_id', 'event_id', 'engagement_token', 'kind'])
      .ignore();
    return { redirectUrl: unboundTarget, recorded: true };
  } catch (err) {
    logger.warn(`[newsletter-event-clicks] record failed (redirecting anyway): ${err.message}`);
    return { redirectUrl: verifiedTarget, recorded: false };
  }
}

// ── Learning ─────────────────────────────────────────────────────────

module.exports = {
  EVCLICK_TOKEN,
  evclickIdsInBody,
  buildEvclickSubstitutions,
  resolveEvclickDirect,
  eventUrlMapForSend,
  eventRedirectWithoutRecording,
  snapshotEventUrlsForSend,
  recordEventClick,
  classifyClickAgent,
  trackingUrl,
};
