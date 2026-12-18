'use strict';

/**
 * Weekly Risky-Claim Compliance Bell ($0/mo, admin-only, zero staff emails).
 *
 * Every Monday 7:30 AM ET (scheduler.js, runExclusive) it reads the trailing
 * Monday-to-Sunday Eastern week's `call_log.metadata.sound_check.note` rows
 * and raises ONE concise admin-only bell when any call was flagged with
 * `risky_claim.flag === true` (e.g., illegal EPA/FDACS pesticide-safety claims
 * or unapproved guarantees).
 *
 * Strictly admin-only (never emails or texts staff or customers, honoring
 * `weekly-email-approve-first-ruling.md`). Quiet when zero claims were flagged.
 * Kill switch: CALL_RISKY_CLAIM_WEEKLY=off (read in scheduler.js). No GATE_*.
 */

const defaultDb = require('../models/db');
const logger = require('./logger');
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');
const { isInternalTestContact } = require('./internal-test-customers');
const { soundCheckView } = require('./call-intelligence');
const { stripEmoji } = require('../utils/strip-emoji');
const { raiseAdminAlert, cutAtWord, MAX_WHY_CHARS, MAX_HEADLINE_CHARS } = require('./admin-alert-compose');
const {
  etWeekStart, etDateString, addETDays, parseETDateTime, formatETDayDate, formatETTime,
} = require('../utils/datetime-et');

const KEY_PREFIX = 'call-risky-claim-weekly:';
const CATEGORY = 'comms';
const AREA = 'Comms';
const CALLS_LINK = '/admin/communications#tab=calls';
const DETAIL_LIMIT = 10;
const REPLACED_NOTE = "Replaced by this week's risky-claim review";

function parseJson(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function shortName(firstName, lastName, fallback = 'Caller') {
  const first = String(firstName || '').trim();
  const last = String(lastName || '').trim();
  if (first && last) return `${first} ${last[0].toUpperCase()}.`;
  return first || fallback;
}

function reportWeek(now = new Date()) {
  const start = etWeekStart(addETDays(now, -7));
  const next = etWeekStart(now);
  return {
    start,
    from: parseETDateTime(`${start}T00:00:00`),
    to: parseETDateTime(`${next}T00:00:00`),
    sunday: etDateString(addETDays(parseETDateTime(`${start}T12:00:00`), 6)),
  };
}

const shortDay = (value) => formatETDayDate(new Date(value)).replace(/^\w+, /, '');
const shortDate = (ymd) => shortDay(parseETDateTime(`${ymd}T12:00:00`));

async function loadWeekRiskyClaims(conn, week) {
  const rows = await whereNotSandboxCall(conn('call_log as cl'))
    .leftJoin('customers as c', 'c.id', 'cl.customer_id')
    .where('cl.created_at', '>=', week.from)
    .where('cl.created_at', '<', week.to)
    .whereRaw("cl.metadata->'sound_check'->'note' IS NOT NULL")
    .orderBy('cl.created_at', 'desc')
    .select(
      'cl.id', 'cl.created_at', 'cl.direction', 'cl.customer_id', 'cl.from_phone', 'cl.to_phone',
      'cl.recording_url', 'cl.metadata',
      'c.first_name', 'c.last_name', 'c.email', 'c.phone',
    );

  const claims = [];
  let upsetCount = 0;

  for (const row of rows) {
    const phone = String(row.direction || '').startsWith('outbound') ? row.to_phone : row.from_phone;
    if (isInternalTestContact({
      customerId: row.customer_id, firstName: row.first_name, lastName: row.last_name, email: row.email, phone: row.phone || phone,
    })) continue;

    const meta = parseJson(row.metadata) || {};
    const view = soundCheckView(meta, row);
    if (!view || view.status !== 'done' || view.no_conversation) continue;
    if (view.caller_upset === true) upsetCount += 1;
    if (view.risky_claim?.flag === true) {
      claims.push({
        callLogId: row.id,
        createdAt: row.created_at,
        caller: shortName(row.first_name, row.last_name, 'Caller'),
        what: String(view.risky_claim.what || 'Flagged risky claim').trim().slice(0, 240),
        link: `${CALLS_LINK}&call=${encodeURIComponent(row.id)}`,
      });
    }
  }

  return { claims, upsetCount };
}

function plural(n, one, many) {
  return n === 1 ? one : many;
}

function formatClaimBullet(item) {
  const dt = item.createdAt instanceof Date ? item.createdAt : new Date(item.createdAt);
  const when = Number.isNaN(dt.getTime()) ? '' : `${shortDay(dt)}, ${formatETTime(dt)} `;
  return `- ${when}(${item.caller}): ${item.what} → ${item.link}`;
}

function sanitizeWhyExcerpt(text) {
  return stripEmoji(String(text || ''))
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[!?]+/g, '.')
    .replace(/\.\s+(?=[A-Z])/g, '; ')
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, '')
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function composeWeeklyRiskyClaims(week, { claims, upsetCount }) {
  const n = claims.length;
  const claimWord = plural(n, 'claim', 'claims');
  const action = `review ${n} risky ${claimWord} from calls, week of ${shortDate(week.start)}`;
  if (`${AREA} — ${action}`.length > MAX_HEADLINE_CHARS) {
    throw new Error('weekly risky claim headline too long');
  }

  const extra = upsetCount > 0 ? ` (${upsetCount} upset ${plural(upsetCount, 'caller', 'callers')})` : '';
  const excerpt = sanitizeWhyExcerpt(claims[0]?.what || '');
  const rawWhy = `${n} flagged safety/guarantee ${claimWord}${extra}${excerpt ? `: ${excerpt}` : ''}`;
  const why = rawWhy.length <= MAX_WHY_CHARS ? rawWhy : `${cutAtWord(rawWhy, MAX_WHY_CHARS - 1)}…`;

  const range = `${shortDate(week.start)} to ${shortDate(week.sunday)}`;
  const upsetLine = upsetCount > 0 ? ` Upset callers same week: ${upsetCount}.` : '';
  const lines = [
    `Weekly risky-claim compliance check (${range}, Eastern). Admin-only — no email or text sent to staff or customers.`,
    `Flagged risky claims: ${n}.${upsetLine}`,
    ...claims.slice(0, DETAIL_LIMIT).map(formatClaimBullet),
  ];
  if (n > DETAIL_LIMIT) lines.push(`Plus ${n - DETAIL_LIMIT} more flagged calls in Calls tab.`);

  return {
    spec: {
      area: AREA,
      action,
      why,
      severity: 'needs-you',
      link: claims.length === 1 ? claims[0].link : CALLS_LINK,
      subject: { type: 'check', id: 'call-risky-claim-weekly' },
      doneWhen: 'reviewed',
      who: 'person',
    },
    detail: lines.join('\n'),
  };
}

async function closeOlderRows(conn, now, keepKey) {
  const episodes = require('./admin-alert-episodes');
  const keys = (await episodes.openAdminAlertKeys(conn, KEY_PREFIX)).filter((k) => k < keepKey);
  if (!keys.length) return 0;
  return Number(await episodes.closeAdminAlertKeys(conn, keys, 'replaced', { now, resolution: REPLACED_NOTE })) || 0;
}

/**
 * Monday 8:15 AM ET cron entry point (shares lead-why-weekly cron slot).
 * Quiet when zero risky claims were flagged.
 */
async function runWeeklyRiskyClaimBell({ now = new Date(), conn = defaultDb, alertFn = raiseAdminAlert } = {}) {
  const week = reportWeek(now);
  const { claims, upsetCount } = await loadWeekRiskyClaims(conn, week);
  if (!claims.length) {
    logger.info(`[call-risky-claim-weekly] week of ${week.start}: 0 risky claims; no bell`);
    return { claims: 0, upsetCount, outcome: 'no_claims' };
  }

  const { spec, detail } = composeWeeklyRiskyClaims(week, { claims, upsetCount });
  const dedupeKey = `${KEY_PREFIX}${week.start}`;
  const result = await alertFn(CATEGORY, spec, {
    dedupeKey,
    bell: true,
    detail,
    metadata: {
      callRiskyClaimWeekly: true,
      weekOf: week.start,
      claimCount: claims.length,
      upsetCount,
    },
  });
  if (!result) throw new Error('weekly risky claim bell was not written');

  let outcome = 'raised';
  if (result.suppressed) outcome = 'suppressed';
  else if (result.deduped) outcome = 'unchanged';

  if (outcome !== 'suppressed') await closeOlderRows(conn, now, dedupeKey);
  logger.info(`[call-risky-claim-weekly] week of ${week.start}: ${claims.length} claim(s) (${outcome})`);
  return { claims: claims.length, upsetCount, outcome };
}

module.exports = {
  runWeeklyRiskyClaimBell,
  KEY_PREFIX,
  _private: {
    reportWeek,
    loadWeekRiskyClaims,
    composeWeeklyRiskyClaims,
    shortName,
  },
};
