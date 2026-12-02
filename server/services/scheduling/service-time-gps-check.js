'use strict';

/**
 * Monthly read-only GPS vs planned-minutes drift check ($0, zero customer comms).
 *
 * Compares the last 90 days of matched solo Bouncie truck stops against each
 * routine service's planned minutes (`planning-minutes.js`). Ignores low-sample
 * groups (`n < 10`) and minor jitter (<8m or <25% drift); raises one standing
 * admin alert only when real calibration drift appears.
 */

const db = require('../../models/db');
const logger = require('../logger');
const { alertEpisodesLive } = require('../../config/feature-gates');
const { composeAdminAlert, raiseAdminAlert, cutAtWord, MAX_WHY_CHARS } = require('../admin-alert-compose');
const { tableMinutes } = require('./planning-minutes');
const { isSecondStopFollowUp } = require('./service-time-standards');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');

const DEDUPE_KEY = 'service-time-gps-monthly';
const CATEGORY = 'alert';
const DONE_WHEN = 'count_zero';
const AREA = 'Schedule';
const LINK = '/admin/schedule';

const LOOKBACK_DAYS = 90;
const MIN_SAMPLES = 10;
const MIN_DIFF_MINUTES = 8;
const MIN_DIFF_RATIO = 0.25;
const MIN_GPS_MINUTES = 2;
const MAX_GPS_MINUTES = 480;
const MAX_ROUTINE_ESTIMATE_MINUTES = 60;
const MAX_DETAIL_LINES = 8;

const SERVICE_BUCKET_RULES = [
  [/re-?service|callback/i, (r, n) => (/lawn|turf/i.test(n) ? 'lawn_spot:Lawn Re-Service / Spot' : 'pest_reservice:Pest Re-Service')],
  [/rodent.*(?:follow[- ]?up|trap check|bait|retainer)/i, () => 'rodent_check:Rodent Trap / Bait Check'],
  [/rodent.*trapping/i, () => 'rodent_trapping:Rodent Trapping'],
  [/wdo/i, () => 'wdo:WDO Inspection'],
  [/german.*roach/i, (r) => (isSecondStopFollowUp(r) ? 'german_roach_2:German Roach (2nd+)' : 'german_roach:German Roach')],
  [/roach/i, (r) => (isSecondStopFollowUp(r) ? 'cockroach_2:Cockroach (2nd+)' : 'cockroach:Cockroach')],
  [/flea|tick/i, (r) => (isSecondStopFollowUp(r) ? 'flea_2:Flea & Tick (2nd+)' : 'flea:Flea & Tick')],
  [/assessment|inspection/i, () => 'assessment:Waves Assessment'],
  [/termite.*(?:bait|station|monitor)/i, () => 'termite_bait:Termite Bait'],
  [/mosquito.*refill/i, () => 'misting_refill:Misting Refill'],
  [/mosquito.*misting/i, () => 'misting_plan:Misting Plan'],
  [/mosquito/i, () => 'mosquito:Mosquito'],
  [/tree|shrub|\bpalms?\b/i, () => 'tree_shrub:Tree & Shrub'],
  [/bee|wasp|hornet|yellow ?jacket|stinging/i, () => 'stinging:Bee / Wasp'],
  [/lawn|turf/i, (r, n) => (/^(?!.*\bbi[- ]?monthly\b).*\bmonthly\b/i.test(n) ? 'monthly_lawn:Monthly Lawn' : 'recurring_lawn:Lawn Care')],
  [/one[- ]?time/i, () => 'one_time_pest:One-Time Pest'],
  [/semi[- ]?annual/i, () => 'semiannual_pest:Semiannual Pest'],
  [/bi-?monthly|every other month|every 2 months/i, () => 'bimonthly_pest:Bi-Monthly Pest'],
  [/monthly/i, () => 'monthly_pest:Monthly Pest'],
  [/pest/i, () => 'quarterly_pest:Quarterly Pest'],
];

function canonicalServiceBucket(row) {
  if (Number(row.estimated_duration_minutes) > MAX_ROUTINE_ESTIMATE_MINUTES) return null;
  const planMinutes = tableMinutes(row);
  if (!(planMinutes > 0)) return null;
  const name = String(row.service_type || '');
  if (row.is_callback === true && !(/rodent/i.test(name) && /follow[- ]?up|trap check/i.test(name))) {
    const isLawn = /lawn|turf/i.test(name);
    return {
      key: isLawn ? 'lawn_spot' : 'pest_reservice',
      label: isLawn ? 'Lawn Re-Service / Spot' : 'Pest Re-Service',
      planMinutes,
    };
  }
  const hit = SERVICE_BUCKET_RULES.find(([pattern]) => pattern.test(name));
  if (!hit) return null;
  const [key, label] = hit[1](row, name).split(':');
  return { key, label, planMinutes };
}

function medianMinutes(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(raw * 10) / 10;
}

/**
 * Summarize GPS-vs-planned drift across service buckets. Only groups with
 * n >= MIN_SAMPLES whose median differs by >= 8m AND >= 25% are flagged.
 */
function findServiceTimeDrifts(rows = [], opts = {}) {
  const minSamples = opts.minSamples ?? MIN_SAMPLES;
  const buckets = new Map();
  for (const row of rows) {
    if (!row) continue;
    const shared = row.shared_stop_count == null ? 1 : Number(row.shared_stop_count);
    const groupSize = row.visit_group_size == null ? 1 : Number(row.visit_group_size);
    const gps = Number(row.gps_on_site_minutes);
    if (shared !== 1 || groupSize !== 1 || !Number.isFinite(gps) || gps < MIN_GPS_MINUTES || gps > MAX_GPS_MINUTES) continue;
    const bucket = canonicalServiceBucket(row);
    if (!bucket) continue;
    const bucketId = `${bucket.key}:${bucket.planMinutes}`;
    const entry = buckets.get(bucketId) || { ...bucket, values: [] };
    entry.values.push(gps);
    buckets.set(bucketId, entry);
  }

  const summaries = [];
  const drifts = [];
  for (const entry of buckets.values()) {
    const n = entry.values.length;
    const gpsMedian = medianMinutes(entry.values);
    const diffMinutes = Math.round((gpsMedian - entry.planMinutes) * 10) / 10;
    const diffRatio = Math.round((Math.abs(diffMinutes) / entry.planMinutes) * 1000) / 1000;
    const row = {
      key: entry.key,
      bucketId: `${entry.key}:${entry.planMinutes}`,
      label: entry.label,
      n,
      planMinutes: entry.planMinutes,
      gpsMedian,
      diffMinutes,
      diffRatio,
    };
    summaries.push(row);
    if (n >= minSamples && Math.abs(diffMinutes) >= MIN_DIFF_MINUTES && diffRatio >= MIN_DIFF_RATIO) {
      drifts.push(row);
    }
  }
  drifts.sort((a, b) => Math.abs(b.diffMinutes) - Math.abs(a.diffMinutes) || a.bucketId.localeCompare(b.bucketId));
  summaries.sort((a, b) => (b.n - a.n) || a.bucketId.localeCompare(b.bucketId));
  return { drifts, summaries };
}

function driftBucketId(d) {
  if (!d) return null;
  if (d.bucketId) return d.bucketId;
  return d.key && d.planMinutes != null ? `${d.key}:${d.planMinutes}` : d.key || null;
}

function composeGpsDriftAlert(drifts, monthKey, { summaries = [], minSamples = MIN_SAMPLES, rowsCount = 0 } = {}) {
  const sufficientKeys = summaries.filter((s) => s.n >= minSamples).map((s) => driftBucketId(s)).filter(Boolean);
  if (!drifts.length) {
    return {
      items: 0,
      itemKeys: [],
      sufficientKeys,
      rowsCount,
      metadata: { month: monthKey, driftCount: 0 },
    };
  }
  const lead = drifts[0];
  const sign = lead.diffMinutes > 0 ? '+' : '';
  const lines = [
    `Monthly GPS time calibration check (last ${LOOKBACK_DAYS} days, solo stops n>=${MIN_SAMPLES}):`,
    ...drifts.slice(0, MAX_DETAIL_LINES).map((d) => {
      const s = d.diffMinutes > 0 ? '+' : '';
      return `- ${d.label}: GPS ${d.gpsMedian}m vs plan ${d.planMinutes}m (${s}${d.diffMinutes}m, n=${d.n})`;
    }),
  ];
  return {
    items: drifts.length,
    itemKeys: drifts.map((d) => driftBucketId(d)).filter(Boolean).sort(),
    sufficientKeys,
    rowsCount,
    spec: {
      area: AREA,
      action: `review ${drifts.length} service time ${drifts.length === 1 ? 'target' : 'targets'} vs truck GPS`,
      why: cutAtWord(`${lead.label} averaged ${lead.gpsMedian}m on GPS vs ${lead.planMinutes}m planned (${sign}${lead.diffMinutes}m across ${lead.n} stops).`, MAX_WHY_CHARS),
      severity: 'needs-you',
      link: LINK,
      subject: { type: 'check', id: DEDUPE_KEY },
      doneWhen: DONE_WHEN,
      who: 'person',
    },
    detail: lines.join('\n'),
    metadata: { month: monthKey, driftCount: drifts.length, drifts },
  };
}

function canCloseDriftAlert(openMetadataRows = [], composed = {}) {
  if (!(composed.rowsCount > 0)) return false;
  const sufficient = new Set(composed.sufficientKeys || []);
  if (sufficient.size === 0) return false;
  const matching = openMetadataRows.filter((m) => !m?.dedupeKey || m.dedupeKey === DEDUPE_KEY);
  const prevKeys = matching
    .flatMap((m) => (Array.isArray(m.itemKeys) ? m.itemKeys : (m.drifts || []).map((d) => driftBucketId(d))))
    .filter(Boolean);
  if (prevKeys.length === 0) return true;
  return prevKeys.every((key) => sufficient.has(key));
}

async function loadRecentGpsVisits(now = new Date(), conn = db) {
  const fromDate = etDateString(addETDays(now, -LOOKBACK_DAYS));
  return conn('visit_gps_legs as vgl')
    .join('scheduled_services as ss', 'ss.id', 'vgl.scheduled_service_id')
    .where('vgl.status', 'matched')
    .where('vgl.shared_stop_count', 1)
    .where('vgl.service_date', '>=', fromDate)
    .whereBetween('vgl.gps_on_site_minutes', [MIN_GPS_MINUTES, MAX_GPS_MINUTES])
    .where((q) => q.whereNull('ss.estimated_duration_minutes').orWhere('ss.estimated_duration_minutes', '<=', MAX_ROUTINE_ESTIMATE_MINUTES))
    .whereRaw(
      '(ss.visit_id IS NULL OR (SELECT COUNT(*) FROM scheduled_services ss2 WHERE ss2.visit_id = ss.visit_id AND ss2.status NOT IN (\'cancelled\', \'canceled\', \'no_show\', \'skipped\', \'rescheduled\')) <= 1)',
    )
    .select(
      'ss.service_type',
      'ss.notes',
      'ss.followup_included',
      'ss.is_callback',
      'ss.is_recurring',
      'ss.estimated_duration_minutes',
      'vgl.gps_on_site_minutes',
      'vgl.shared_stop_count',
    );
}

async function writeDriftAlert(composed, now = new Date(), conn = db) {
  return conn.transaction(async (trx) => {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`admin:${DEDUPE_KEY}`]);
    if (!composed.items) {
      if (!alertEpisodesLive()) return 'clear';
      const { openAdminAlertMetadata, closeAdminAlertKeys } = require('../admin-alert-episodes');
      const openRows = await openAdminAlertMetadata(trx, DEDUPE_KEY);
      if (!canCloseDriftAlert(openRows, composed)) return openRows.length ? 'insufficient_data' : 'clear';
      const closed = Number(await closeAdminAlertKeys(trx, [DEDUPE_KEY], DONE_WHEN, {
        now, resolution: 'Cleared: all service-time targets match truck GPS within threshold',
      })) || 0;
      return closed ? 'closed' : 'clear';
    }
    const opts = {
      dedupeKey: DEDUPE_KEY,
      trx,
      bell: true,
      refreshOnDedupe: true,
      detail: composed.detail,
      metadata: { ...composed.metadata, itemKeys: composed.itemKeys, count: composed.items },
    };
    const res = alertEpisodesLive()
      ? await (() => {
        const alert = composeAdminAlert(composed.spec);
        return require('../admin-alert-episodes').raiseAdminAlertWithReopen(CATEGORY, alert.headline, alert.why, {
          ...opts, link: alert.link, metadata: { ...opts.metadata, ...alert.metadata },
        });
      })()
      : await raiseAdminAlert(CATEGORY, composed.spec, opts);
    if (!res) throw new Error('service-time GPS drift row was not written');
    if (res.suppressed) return 'suppressed';
    return res.deduped ? 'refreshed' : 'raised';
  });
}

function monthStartMs(now = new Date()) {
  const monthPrefix = etDateString(now).slice(0, 7);
  return parseETDateTime(`${monthPrefix}-01T00:00`).getTime();
}

async function sentThisMonth(now = new Date(), conn = db) {
  try {
    const row = await conn('ops_email_send_state').where({ email_key: DEDUPE_KEY }).first('last_sent_at');
    const at = row?.last_sent_at ? new Date(row.last_sent_at).getTime() : NaN;
    return Number.isFinite(at) && at >= monthStartMs(now);
  } catch (err) {
    logger.warn(`[service-time-gps-monthly] marker read failed (${err.code || err.name || 'error'}): running anyway`);
    return false;
  }
}

async function stampSendMarker(now = new Date(), conn = db) {
  try {
    await conn('ops_email_send_state')
      .insert({ email_key: DEDUPE_KEY, last_sent_at: now, updated_at: now })
      .onConflict('email_key')
      .merge({ last_sent_at: now, updated_at: now });
  } catch (err) {
    logger.warn(`[service-time-gps-monthly] marker write failed (${err.code || err.name || 'error'})`);
  }
}

async function runMonthlyServiceTimeGpsCheck(opts = {}) {
  const now = opts.now || new Date();
  if (await (opts.sentThisMonth || sentThisMonth)(now)) return { skipped: 'recent_send' };
  let rows;
  try {
    rows = await (opts.loadVisits || loadRecentGpsVisits)(now);
  } catch (err) {
    logger.error(`[service-time-gps-monthly] query failed: ${err.message}`);
    return { skipped: 'query_failed' };
  }
  const monthKey = etDateString(now).slice(0, 7);
  const minSamples = opts.minSamples ?? MIN_SAMPLES;
  const { drifts, summaries } = findServiceTimeDrifts(rows, opts);
  let outcome;
  try {
    const composed = composeGpsDriftAlert(drifts, monthKey, { summaries, minSamples, rowsCount: rows.length });
    outcome = await (opts.writeAlert || writeDriftAlert)(composed, now);
  } catch (err) {
    logger.error(`[service-time-gps-monthly] alert write failed: ${err.message}`);
    return { sent: false, error: true, driftCount: drifts.length };
  }
  await (opts.stampSendMarker || stampSendMarker)(now);
  return { sent: outcome === 'raised', outcome, driftCount: drifts.length, checkedGroups: summaries.length };
}

module.exports = {
  runMonthlyServiceTimeGpsCheck,
  DEDUPE_KEY,
  MIN_SAMPLES,
  MIN_DIFF_MINUTES,
  MIN_DIFF_RATIO,
  _private: {
    canonicalServiceBucket,
    medianMinutes,
    findServiceTimeDrifts,
    composeGpsDriftAlert,
    canCloseDriftAlert,
    writeDriftAlert,
    sentThisMonth,
    stampSendMarker,
  },
};
