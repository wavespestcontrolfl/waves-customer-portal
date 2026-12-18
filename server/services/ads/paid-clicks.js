'use strict';

/**
 * First-party paid-click IP log helpers (ad_paid_clicks):
 *  - Ungated 60-day retention purge (runs daily even when GATE_AD_PAID_CLICKS is off)
 *  - Daily Google click_view verification for unverified clicks (last 3 ET days)
 *  - 7-day repeat paid-click IP / IPv6 /64 review table for AdsHealthCard
 *
 * Dashboard-only evidence: never auto-blocks IPs in Google Ads and never raises
 * automated admin alerts from public beacons.
 */
const { enums } = require('google-ads-api');
const db = require('../../models/db');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');

const REPEAT_IP_WINDOW_DAYS = 7;
const VERIFY_LOOKBACK_DAYS = 3;
const VERIFY_PAGE_SIZE = 1000;
const MAX_VERIFY_ROWS = 10000;
const VERIFY_CHUNK_SIZE = 200;
const DEFAULT_RETENTION_DAYS = 60;
const MAX_REPEAT_IPS = 20;

function enumName(enumObj, val) {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string') return val;
  return enumObj?.[val] ?? String(val);
}

async function purgeExpiredPaidClicks(days = DEFAULT_RETENTION_DAYS) {
  const safeDays = Math.max(1, Math.min(365, Math.floor(Number(days) || DEFAULT_RETENTION_DAYS)));
  const res = await db.raw(
    "DELETE FROM ad_paid_clicks WHERE clicked_at < now() - (? * interval '1 day')",
    [safeDays],
  );
  return Number(res?.rowCount || 0);
}

async function verifyDayChunk(customer, day, chunk, idsByGclid) {
  const inList = chunk.map((g) => `'${g}'`).join(', ');
  const rows = await customer.query(
    `SELECT click_view.gclid, campaign.id, segments.device
     FROM click_view
     WHERE segments.date = '${day}' AND click_view.gclid IN (${inList})`,
  );
  let verified = 0;
  for (const r of rows) {
    const gclid = r?.click_view?.gclid;
    const ids = gclid ? idsByGclid.get(gclid) : null;
    if (!ids?.length) continue;
    const campId = r?.campaign?.id != null ? String(r.campaign.id) : null;
    const device = enumName(enums.Device, r?.segments?.device);
    const updated = await db('ad_paid_clicks')
      .whereIn('id', ids)
      .andWhere({ google_verified: false })
      .update({ google_verified: true, google_campaign_id: campId, google_device: device });
    verified += Number(updated || 0);
  }
  return verified;
}

async function collectUnverifiedByDay(sinceInstant) {
  const byDay = new Map();
  let checked = 0;
  let lastId = 0;

  while (checked < MAX_VERIFY_ROWS) {
    const pageLimit = Math.min(VERIFY_PAGE_SIZE, MAX_VERIFY_ROWS - checked);
    const page = await db('ad_paid_clicks')
      .where('google_verified', false)
      .where('clicked_at', '>=', sinceInstant)
      .where('id', '>', lastId)
      .orderBy('id', 'asc')
      .select('id', 'gclid', 'clicked_at')
      .limit(pageLimit);
    if (!page.length) break;
    checked += page.length;
    lastId = page[page.length - 1].id;
    for (const row of page) {
      const day = etDateString(new Date(row.clicked_at));
      if (!byDay.has(day)) byDay.set(day, new Map());
      const idsByGclid = byDay.get(day);
      if (!idsByGclid.has(row.gclid)) idsByGclid.set(row.gclid, []);
      idsByGclid.get(row.gclid).push(row.id);
    }
    if (page.length < pageLimit) break;
  }
  return { checked, byDay };
}

async function verifyPaidClicksWithGoogle(customer, now = new Date()) {
  if (!customer || typeof customer.query !== 'function') return { checked: 0, verified: 0 };

  const sinceDay = etDateString(addETDays(now, 1 - VERIFY_LOOKBACK_DAYS));
  const sinceInstant = parseETDateTime(`${sinceDay}T00:00`);
  const { checked, byDay } = await collectUnverifiedByDay(sinceInstant);
  if (!checked) return { checked: 0, verified: 0 };

  let verified = 0;
  for (const [day, idsByGclid] of byDay.entries()) {
    const gclids = [...idsByGclid.keys()].filter((g) => /^[A-Za-z0-9_-]{10,200}$/.test(g));
    for (let i = 0; i < gclids.length; i += VERIFY_CHUNK_SIZE) {
      verified += await verifyDayChunk(customer, day, gclids.slice(i, i + VERIFY_CHUNK_SIZE), idsByGclid);
    }
  }
  return { checked, verified };
}

async function readRepeatPaidClickIps(now = new Date()) {
  const ipSinceDay = etDateString(addETDays(now, 1 - REPEAT_IP_WINDOW_DAYS));
  const ipSinceInstant = parseETDateTime(`${ipSinceDay}T00:00`);
  const ipRes = await db.raw(
    `SELECT
       CASE WHEN family(a.ip) = 6 THEN text(network(set_masklen(a.ip, 64))) ELSE host(a.ip) END AS ip_bucket,
       COUNT(DISTINCT a.gclid)::int AS distinct_clicks,
       COUNT(DISTINCT a.gclid) FILTER (WHERE a.google_verified)::int AS verified_clicks,
       BOOL_OR(a.is_webdriver) AS has_webdriver,
       BOOL_OR(a.google_device = 'MOBILE' OR COALESCE(a.user_agent, '') ~* 'mobile|iphone|android|ipod') AS is_mobile_hint,
       BOOL_OR(EXISTS (SELECT 1 FROM leads l WHERE l.gclid = a.gclid)) AS became_lead,
       MAX(a.clicked_at) AS last_seen_at
     FROM ad_paid_clicks a
     WHERE a.clicked_at >= ?
     GROUP BY 1
     HAVING COUNT(DISTINCT a.gclid) >= 2
     ORDER BY COUNT(DISTINCT a.gclid) DESC, MAX(a.clicked_at) DESC
     LIMIT ?`,
    [ipSinceInstant, MAX_REPEAT_IPS],
  );

  const repeatIps = (ipRes?.rows || []).map((r) => {
    const distinctClicks = Number(r.distinct_clicks || 0);
    const verifiedClicks = Number(r.verified_clicks || 0);
    return {
      ipBucket: r.ip_bucket,
      distinctClicks,
      verifiedClicks,
      unverifiedClicks: Math.max(0, distinctClicks - verifiedClicks),
      hasWebdriver: Boolean(r.has_webdriver),
      isMobileHint: Boolean(r.is_mobile_hint),
      becameLead: Boolean(r.became_lead),
      lastSeenAt: r.last_seen_at ? new Date(r.last_seen_at).toISOString() : null,
    };
  });

  return { windowDays: REPEAT_IP_WINDOW_DAYS, repeatIps };
}

module.exports = {
  DEFAULT_RETENTION_DAYS,
  REPEAT_IP_WINDOW_DAYS,
  purgeExpiredPaidClicks,
  verifyPaidClicksWithGoogle,
  readRepeatPaidClickIps,
};
