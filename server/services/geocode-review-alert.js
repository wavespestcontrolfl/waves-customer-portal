'use strict';

// Rolling admin bell: booked upcoming visits (next 72 hours) that still lack
// usable map coordinates across the visit, its linked property, and the
// customer record (owner 2026-12-19 "ok do your pickds": retire the cold-lead
// address review queue bell and alert ONLY when a real booked visit inside 72h
// has no map pin; keep GATE_GEOCODE_REVIEW=true so automatic Google + county
// parcel pinning stays live).
//
// Reuses the ops-digest rolling-count mechanism: one standing bell row,
// refreshed in place. `itemKeys` carries `visitId:scheduledDate`, so the bell
// rings only when a NEW unpinned booked stop enters the 72h window, and retires
// cleanly via retireIfClean once every upcoming stop has a map pin.
//
// Internal only: no customer communication of any kind. Runs every 15 minutes
// (scheduler.js) and reads GATE_GEOCODE_REVIEW at call time. Kill switch:
// GEOCODE_REVIEW_ALERT_DISABLED=1.

const sendgrid = require('./sendgrid-mail');
const logger = require('./logger');
const db = require('../models/db');
const { deliverOpsDigest } = require('./ops-digest');
const { retireIfClean } = require('./ops-digest-fall-off');
const { isInternalEmailRecipient } = require('../utils/internal-email-recipients');
const { etDateString, addETDays, parseETDateTime } = require('../utils/datetime-et');
const { dateOnlyString, validDateOnly } = require('../utils/date-only');
const { isInternalTestCustomerId } = require('./internal-test-customers');
const { stampedAddressDiverges } = require('./stamped-address');

const watcherDisabled = () => ['1', 'true', 'on']
  .includes(String(process.env.GEOCODE_REVIEW_ALERT_DISABLED || '').toLowerCase());
const watcherEmail = () => process.env.GEOCODE_REVIEW_ALERT_EMAIL || 'contact@wavespestcontrol.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || 'contact@wavespestcontrol.com';
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';
const adminPortalUrl = () => (process.env.ADMIN_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');

const KEY = 'geocode-review';
const DEDUPE_KEY = 'ops-digest:geocode-review';
const BOOKED_LOOKAHEAD_DAYS = 3; // 72 hours
const BLOCKING_STATUSES = ['needs_pin', 'needs_details', 'outside_area'];

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function shortName(first, last) {
  const f = String(first || '').trim();
  const l = String(last || '').trim();
  if (!f && !l) return 'Unknown customer';
  return l ? `${f} ${l[0].toUpperCase()}.` : f;
}

function hasValidCoordPair(lat, lng) {
  if (lat == null || lng == null) return false;
  const nLat = Number(lat);
  const nLng = Number(lng);
  return Number.isFinite(nLat) && Number.isFinite(nLng) && nLat !== 0 && nLng !== 0;
}

function visitHasUsablePin(r) {
  if (hasValidCoordPair(r.visit_lat, r.visit_lng)) return true;
  if (r.property_id) {
    if (hasValidCoordPair(r.prop_lat, r.prop_lng)) return true;
    return r.prop_is_primary === true
      && !stampedAddressDiverges(r)
      && hasValidCoordPair(r.customer_lat, r.customer_lng);
  }
  if (stampedAddressDiverges(r)) return false;
  return hasValidCoordPair(r.primary_prop_lat, r.primary_prop_lng)
    || hasValidCoordPair(r.customer_lat, r.customer_lng);
}

function visitWindowEntryIso(r) {
  const dateStr = dateOnlyString(r.scheduled_date);
  if (!validDateOnly(dateStr)) return null;
  const hm = typeof r.window_start === 'string' && /^\d{2}:\d{2}/.test(r.window_start) ? r.window_start.slice(0, 5) : '00:00';
  const startMs = parseETDateTime(`${dateStr}T${hm}`).getTime();
  return Number.isFinite(startMs) ? new Date(startMs - BOOKED_LOOKAHEAD_DAYS * 86400000).toISOString() : null;
}

function isWithinNext72Hours(r, nowDate) {
  const dateStr = dateOnlyString(r.scheduled_date);
  if (!validDateOnly(dateStr)) return false;
  const nowMs = nowDate.getTime();
  const cutoffMs = nowMs + BOOKED_LOOKAHEAD_DAYS * 86400000;
  const hm = typeof r.window_start === 'string' && /^\d{2}:\d{2}/.test(r.window_start) ? r.window_start.slice(0, 5) : null;
  if (hm) {
    const startMs = parseETDateTime(`${dateStr}T${hm}`).getTime();
    return Number.isFinite(startMs) && startMs >= nowMs && startMs <= cutoffMs;
  }
  return parseETDateTime(`${dateStr}T23:59:59`).getTime() >= nowMs && parseETDateTime(`${dateStr}T00:00`).getTime() <= cutoffMs;
}

// Booked visits (pending/confirmed) inside the next 72 hours whose service
// location has no valid coordinates on the visit, its linked property, or a
// non-divergent primary property / customer row. Cold leads with 0 booked
// visits never appear here.
async function loadUnpinnedUpcomingBookedVisits(conn = db, nowDate = new Date()) {
  const reviewStore = require('./customer-geocode-review');
  if (!reviewStore.reviewEnabled()) return [];
  const todayEt = etDateString(nowDate);
  const endEt = etDateString(addETDays(nowDate, BOOKED_LOOKAHEAD_DAYS));

  const res = await conn.raw(`
    SELECT ss.id AS visit_id,
           ss.customer_id,
           ss.scheduled_date,
           ss.window_start,
           ss.service_type,
           ss.property_id,
           ss.lat AS visit_lat,
           ss.lng AS visit_lng,
           ss.service_address_line1,
           ss.service_address_city,
           ss.service_address_zip,
           ss.created_at,
           c.first_name,
           c.last_name,
           c.address_line1 AS customer_address_line1,
           c.city AS customer_city,
           c.zip AS customer_zip,
           c.latitude AS customer_lat,
           c.longitude AS customer_lng,
           cp.latitude AS prop_lat,
           cp.longitude AS prop_lng,
           cp.is_primary AS prop_is_primary,
           pcp.latitude AS primary_prop_lat,
           pcp.longitude AS primary_prop_lng
    FROM scheduled_services ss
    JOIN customers c ON c.id = ss.customer_id
    LEFT JOIN customer_properties cp
      ON cp.id = ss.property_id AND cp.active = true
    LEFT JOIN LATERAL (
      SELECT latitude, longitude
      FROM customer_properties
      WHERE customer_id = c.id AND active = true AND is_primary = true
      ORDER BY updated_at DESC NULLS LAST, id DESC
      LIMIT 1
    ) pcp ON true
    WHERE c.deleted_at IS NULL
      AND ss.status IN ('pending', 'confirmed')
      AND ss.scheduled_date >= ?::date
      AND ss.scheduled_date <= ?::date
      AND (ss.lat IS NULL OR ss.lng IS NULL OR ss.lat = 0 OR ss.lng = 0)
    ORDER BY ss.scheduled_date ASC, ss.window_start ASC NULLS LAST, ss.created_at ASC
  `, [todayEt, endEt]);

  const unpinned = [];
  for (const r of res?.rows || []) {
    if (isInternalTestCustomerId(r.customer_id) || !isWithinNext72Hours(r, nowDate) || visitHasUsablePin(r)) continue;
    unpinned.push({
      visitId: String(r.visit_id),
      customerId: String(r.customer_id),
      name: shortName(r.first_name, r.last_name),
      scheduledDate: dateOnlyString(r.scheduled_date) || '',
      serviceType: r.service_type || 'Scheduled service',
      createdAt: r.created_at || null,
      windowEntryAt: visitWindowEntryIso(r),
    });
    if (unpinned.length >= 200) break;
  }
  return unpinned;
}

// Pure composition: null = every booked visit in the next 72 hours has a pin.
function composeGeocodeReviewAlert(unpinnedVisits) {
  const rows = (unpinnedVisits || []).filter(Boolean);
  if (!rows.length) return null;
  const total = rows.length;

  const subject = `ACT: ${total} booked visit${total === 1 ? '' : 's'} in next 72h missing a map pin`;
  const headline = `Booked visits missing a map pin: ${total} stop${total === 1 ? '' : 's'} in next 72h`;
  const first = rows[0];
  const summary = total === 1
    ? `${first.scheduledDate || 'Upcoming'} · ${first.name || 'Unknown customer'}`
    : `${rows.slice(0, 2).map((r) => `${r.scheduledDate || 'Upcoming'} ${r.name || 'Unknown'}`).join(' · ')}${total > 2 ? ` +${total - 2} more` : ''}`;

  const lines = rows.map((r) => `- ${r.scheduledDate || 'Upcoming'} — ${r.name || 'Unknown customer'} (${r.serviceType || 'Service'})`);
  const scheduleUrl = `${adminPortalUrl()}/admin/dispatch?tab=schedule`;
  const text = [
    `${total} booked visit${total === 1 ? '' : 's'} in the next 72 hours ${total === 1 ? 'has' : 'have'} no map pin for routing.`,
    '',
    ...lines,
    '',
    `Open Schedule: ${scheduleUrl}`,
  ].join('\n');
  const html = [
    `<p>${total} booked visit${total === 1 ? '' : 's'} in the next 72 hours ${total === 1 ? 'has' : 'have'} no map pin for routing.</p>`,
    `<ul style="margin:0 0 12px 18px;padding:0;">${rows.map((r) =>
      `<li style="margin:0 0 6px 0;">${esc(r.scheduledDate || 'Upcoming')} — ${esc(r.name || 'Unknown customer')} (${esc(r.serviceType || 'Service')})</li>`,
    ).join('')}</ul>`,
    `<p><a href="${esc(scheduleUrl)}">Open Schedule</a></p>`,
  ].join('\n');

  const itemKeys = rows.map((r) => `${r.visitId || r.customerId}:${r.scheduledDate || r.status || 'unpinned'}`);
  return { subject, text, html, count: total, headline, summary, itemKeys };
}

const EMAIL_FALLBACK_KEY = 'geocode-review-alert-email-fallback';
const EMAIL_FALLBACK_WINDOW_MS = 20 * 60 * 60 * 1000;

async function emailFallbackRecently() {
  try {
    const row = await db('ops_email_send_state').where({ email_key: EMAIL_FALLBACK_KEY }).first('last_sent_at');
    return Boolean(row?.last_sent_at && (Date.now() - new Date(row.last_sent_at).getTime()) < EMAIL_FALLBACK_WINDOW_MS);
  } catch (err) {
    logger.warn(`[geocode-review-alert] email-fallback marker read failed (${err.message}) — proceeding without the guard`);
    return false;
  }
}

async function stampEmailFallback() {
  try {
    const now = new Date();
    await db('ops_email_send_state')
      .insert({ email_key: EMAIL_FALLBACK_KEY, last_sent_at: now, updated_at: now })
      .onConflict('email_key')
      .merge({ last_sent_at: now, updated_at: now });
  } catch (err) {
    logger.warn(`[geocode-review-alert] email-fallback marker write failed (${err.message})`);
  }
}

async function sendEmailFallback(composed, opts, emailState) {
  if (await (opts.emailFallbackRecently || emailFallbackRecently)()) {
    emailState.outcome = 'recent_send';
    return { ok: true, skipped: 'recent_send' };
  }
  const mailer = opts.sendgrid || sendgrid;
  const to = watcherEmail();
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
    logger.warn('[geocode-review-alert] mailer not configured — email not sent');
    emailState.outcome = 'unconfigured';
    return { ok: false, error: 'unconfigured' };
  }
  if (!isInternalEmailRecipient(to)) {
    logger.warn('[geocode-review-alert] recipient is not an internal address — email not sent; set a valid GEOCODE_REVIEW_ALERT_EMAIL');
    emailState.outcome = 'recipient';
    return { ok: false, error: 'recipient' };
  }
  const sent = await mailer.sendOne({
    to,
    fromEmail: fromEmail(),
    fromName: FROM_NAME,
    subject: composed.subject,
    html: composed.html,
    text: composed.text,
    categories: ['ops', 'geocode-review'],
    suppressErrorLog: true,
  });
  await (opts.stampEmailFallback || stampEmailFallback)();
  emailState.outcome = 'sent';
  return sent;
}

async function runGeocodeReviewAlert(opts = {}) {
  if (!require('./customer-geocode-review').reviewEnabled()) return { skipped: 'gated_off' };

  const loader = opts.loadUnpinnedBookedVisits || loadUnpinnedUpcomingBookedVisits;
  let unpinned;
  try {
    unpinned = await loader();
  } catch (err) {
    logger.error(`[geocode-review-alert] query failed: ${err.message}`);
    return { skipped: 'query_failed' };
  }

  const composed = composeGeocodeReviewAlert(unpinned);
  if (!composed) {
    await retireIfClean(KEY, { lockKey: DEDUPE_KEY });
    return { skipped: 'nothing_found' };
  }
  if (watcherDisabled()) {
    logger.info(`[geocode-review-alert] disabled — would post ${composed.count} unpinned booked visit(s)`);
    return { skipped: 'disabled', ...composed };
  }

  const email = { outcome: null };
  let result;
  try {
    result = await deliverOpsDigest({
      fallOff: true,
      key: KEY,
      subject: composed.subject,
      html: composed.html,
      text: composed.text,
      headline: composed.headline,
      summary: composed.summary,
      count: composed.count,
      itemKeys: composed.itemKeys,
      link: '/admin/dispatch?tab=schedule',
      dedupeKey: DEDUPE_KEY,
      refreshOnDedupe: true,
      sendEmail: () => sendEmailFallback(composed, opts, email),
    });
  } catch (err) {
    logger.error(`[geocode-review-alert] send failed (status ${Number.isInteger(err?.status) ? err.status : 'network'})`);
    return { sent: false, error: true, ...composed };
  }
  if (email.outcome && email.outcome !== 'sent') return { skipped: email.outcome, ...composed };
  logger.info(`[geocode-review-alert] posted: ${composed.count} booked visit(s) in next 72h missing a map pin`);
  return { sent: true, channel: result?.channel || null, ...composed };
}

module.exports = {
  runGeocodeReviewAlert,
  loadUnpinnedUpcomingBookedVisits,
  BOOKED_LOOKAHEAD_DAYS,
  BLOCKING_STATUSES,
  _private: { composeGeocodeReviewAlert, loadUnpinnedUpcomingBookedVisits, hasValidCoordPair },
};
