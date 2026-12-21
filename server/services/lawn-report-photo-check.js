'use strict';

// Nightly read-only check (owner 2026-12-20, "make sure this doesn't happen again"):
// watches the last 7 days of confirmed lawn assessments and AI visit runs for:
//   1. Confirmed assessments with usable S3 photos where 0 photos are customer_visible
//      and at least one hidden photo is unexplained (passed quality, unavailable run,
//      or unrated with no recorded issues — skipping intentional 'poor' rejections),
//   2. Confirmed assessments with >= 1 usable visible photo whose best_photo_id is
//      missing, hidden, unflagged, or points to an unusable pending/ key, and
//   3. Unavailable AI runs (lawn_assessment_runs.status = 'unavailable' — provider timeouts,
//      circuit breakers, missing credentials, or invalid responses).
//
// Posts one engineering FIX row via deliverOpsDigest (fallOff: true) and retires
// itself on the first clean evening via retireIfClean. Read-only: writes no
// business record, sends zero customer comms, and calls zero paid APIs ($0/mo).

const db = require('../models/db');
const logger = require('./logger');
const sendgrid = require('./sendgrid-mail');
const { deliverOpsDigest } = require('./ops-digest');
const { retireIfClean } = require('./ops-digest-fall-off');
const { dateOnlyString } = require('../utils/date-only');

const OPS_KEY = 'lawn-report-photo-check';
const WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
// PR #9943 (35s Neon leg + LLM downscaling + dedupe) went live at 2026-12-20T16:11Z.
// Floor unavailable-run alerts here so already-resolved Dec 19 runs do not re-page.
const UNAVAILABLE_RUN_FLOOR_ISO = '2026-12-20T16:12:00.000Z';
const LISTED_MAX = 20;
const LINK = '/admin/lawn-assessments?tab=field';
const OPS_INBOX = 'contact@wavespestcontrol.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || OPS_INBOX;
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// Mirrors lawn-photo-progression.js preferredPhotoS3Key (display_s3_key or s3_key, non-empty and non-pending/).
const usablePhotoKeySql = (alias) => (
  `((${alias}.display_s3_key IS NOT NULL AND ${alias}.display_s3_key <> '' AND ${alias}.display_s3_key NOT LIKE 'pending/%')`
  + ` OR (${alias}.s3_key IS NOT NULL AND ${alias}.s3_key <> '' AND ${alias}.s3_key NOT LIKE 'pending/%'))`
);
const CONFIRMED_WINDOW_SQL = 'COALESCE(la.confirmed_at, la.updated_at, la.created_at) >= ?';

// A hidden photo is unexplained (not an intentional 'poor' quality rejection)
// when it passed quality, belongs to an unavailable/timeout run, or stayed
// unrated (quality_score 0/NULL and empty quality_issues).
const UNEXPLAINED_HIDDEN_SQL = (
  "(p.quality_gate_passed = true OR r.status = 'unavailable'"
  + " OR (COALESCE(p.quality_score, 0) = 0 AND COALESCE(NULLIF(BTRIM(p.quality_issues::text), ''), '[]') IN ('[]', 'null')))"
);

async function readHiddenPhotoAssessments(knex, since) {
  return knex('lawn_assessments as la')
    .leftJoin('lawn_assessment_runs as r', 'r.assessment_id', 'la.id')
    .join('lawn_assessment_photos as p', 'p.assessment_id', 'la.id')
    .where('la.confirmed_by_tech', true)
    .whereRaw(CONFIRMED_WINDOW_SQL, [since])
    .whereRaw(usablePhotoKeySql('p'))
    .groupBy('la.id', 'la.service_id', 'la.service_date', 'r.status')
    .havingRaw('COUNT(p.id) FILTER (WHERE p.customer_visible = true) = 0')
    .havingRaw(`COUNT(p.id) FILTER (WHERE ${UNEXPLAINED_HIDDEN_SQL}) > 0`)
    .orderBy('la.service_date', 'desc')
    .select(
      'la.id',
      'la.service_id',
      'la.service_date',
      knex.raw("COALESCE(r.status, 'legacy') AS run_status"),
      knex.raw('COUNT(p.id)::int AS stored_photos'),
    );
}

async function readMissingHeroAssessments(knex, since) {
  return knex('lawn_assessments as la')
    .join('lawn_assessment_photos as p', 'p.assessment_id', 'la.id')
    .leftJoin('lawn_assessment_photos as hp', function joinValidHero() {
      this.on('hp.id', '=', 'la.best_photo_id')
        .andOn('hp.assessment_id', '=', 'la.id')
        .andOnVal('hp.customer_visible', '=', true)
        .andOnVal('hp.is_best_photo', '=', true);
    })
    .where('la.confirmed_by_tech', true)
    .whereRaw(CONFIRMED_WINDOW_SQL, [since])
    .where('p.customer_visible', true)
    .whereRaw(usablePhotoKeySql('p'))
    .whereRaw(`(hp.id IS NULL OR NOT ${usablePhotoKeySql('hp')})`)
    .groupBy('la.id', 'la.service_id', 'la.service_date')
    .orderBy('la.service_date', 'desc')
    .select(
      'la.id',
      'la.service_id',
      'la.service_date',
      knex.raw('COUNT(DISTINCT p.id)::int AS visible_photos'),
    );
}

async function readUnavailableRuns(knex, since) {
  return knex('lawn_assessment_runs as r')
    .where('r.status', 'unavailable')
    .where('r.created_at', '>=', since)
    .orderBy('r.created_at', 'desc')
    .select('r.id', 'r.assessment_id', 'r.service_id', 'r.unavailable_reason', 'r.latency_ms', 'r.created_at');
}

function formatDay(value) {
  return dateOnlyString(value) || (value ? String(value).slice(0, 10) : 'unknown-date');
}

function buildFindingLines({ hiddenPhotos, missingHero, unavailableRuns }) {
  const lines = [];
  for (const row of hiddenPhotos) {
    lines.push(`Hidden photos (${row.run_status}): assessment ${row.id} on ${formatDay(row.service_date)} has ${row.stored_photos} stored photo(s) with 0 customer-visible`);
  }
  for (const row of missingHero) {
    lines.push(`Missing or unusable hero photo: assessment ${row.id} on ${formatDay(row.service_date)} has ${row.visible_photos} usable visible photo(s) but no valid visible hero`);
  }
  for (const row of unavailableRuns) {
    const secs = row.latency_ms != null ? `${(Number(row.latency_ms) / 1000).toFixed(1)}s` : 'n/a';
    lines.push(`AI unavailable run ${row.id} (assessment ${row.assessment_id || 'none'}): ${row.unavailable_reason || 'unavailable'} in ${secs}`);
  }
  return lines;
}

function composeDigest(findings) {
  const { hiddenPhotos, missingHero, unavailableRuns } = findings;
  const total = hiddenPhotos.length + missingHero.length + unavailableRuns.length;
  const parts = [];
  if (hiddenPhotos.length) parts.push(`${hiddenPhotos.length} hidden-photo`);
  if (missingHero.length) parts.push(`${missingHero.length} missing-hero`);
  if (unavailableRuns.length) parts.push(`${unavailableRuns.length} AI-unavailable`);
  const findingWord = `finding${total === 1 ? '' : 's'}`;
  const summary = `Last 7d lawn check: ${parts.join(', ')} (${total} ${findingWord}).`;
  const lines = buildFindingLines(findings);
  const listed = lines.slice(0, LISTED_MAX);
  const more = lines.length > LISTED_MAX ? [`... and ${lines.length - LISTED_MAX} more.`] : [];
  const guidance = 'Check lawn-visit-runs.js (promoteUnavailablePhotosOnConfirm), lawn-visit-assessment.js provider failures/timeouts, and lawn-photo-progression.js. Confirmed lawn visits with usable photos must keep customer_visible=true and a valid best_photo_id.';
  return {
    subject: `FIX: ${total} lawn report photo/AI reliability ${findingWord}`,
    headline: `Lawn reports — fix ${total} photo/AI ${findingWord}`,
    summary,
    text: [summary, '', ...listed.map((l) => `- ${l}`), ...more, '', guidance].join('\n'),
    html: [
      `<p><strong>${esc(summary)}</strong></p>`,
      `<ul style="margin:0 0 12px 18px;padding:0;">${listed.map((l) => `<li style="margin:0 0 6px 0;">${esc(l)}</li>`).join('')}</ul>`,
      ...more.map((l) => `<p>${esc(l)}</p>`),
      `<p>${esc(guidance)}</p>`,
    ].join('\n'),
  };
}

function itemKeysFor({ hiddenPhotos, missingHero, unavailableRuns }) {
  return [
    ...hiddenPhotos.map((r) => `hidden:${r.id}`),
    ...missingHero.map((r) => `hero:${r.id}`),
    ...unavailableRuns.map((r) => `unavail:${r.id}`),
  ];
}

async function runLawnReportPhotoCheck({
  knex = db, now = new Date(), mailer = sendgrid, deliver = deliverOpsDigest, retire = retireIfClean,
} = {}) {
  const since = new Date(now.getTime() - WINDOW_MS);
  const unavailSince = new Date(Math.max(since.getTime(), Date.parse(UNAVAILABLE_RUN_FLOOR_ISO)));
  const hiddenPhotos = await readHiddenPhotoAssessments(knex, since);
  const missingHero = await readMissingHeroAssessments(knex, since);
  const unavailableRuns = await readUnavailableRuns(knex, unavailSince);
  const found = hiddenPhotos.length + missingHero.length + unavailableRuns.length;
  if (found === 0) {
    await retire(OPS_KEY);
    return { found: 0, hiddenPhotos: 0, missingHero: 0, unavailableRuns: 0 };
  }
  logger.warn(`[${OPS_KEY}] found ${found} issue(s) (hidden=${hiddenPhotos.length}, hero=${missingHero.length}, unavail=${unavailableRuns.length})`);
  const composed = composeDigest({ hiddenPhotos, missingHero, unavailableRuns });
  const delivery = await deliver({
    fallOff: true,
    key: OPS_KEY,
    ...composed,
    link: LINK,
    count: found,
    itemKeys: itemKeysFor({ hiddenPhotos, missingHero, unavailableRuns }),
    dedupeKey: OPS_KEY,
    refreshOnDedupe: true,
    sendEmail: async () => {
      if (!mailer.isConfigured()) {
        throw new Error('mailer not configured');
      }
      try {
        return await mailer.sendOne({
          to: OPS_INBOX,
          fromEmail: fromEmail(),
          fromName: FROM_NAME,
          subject: composed.subject,
          html: composed.html,
          text: composed.text,
          categories: ['ops', OPS_KEY],
          suppressErrorLog: true,
        });
      } catch (err) {
        // Provider errors can echo recipient emails into job_health/cron logs; keep status only.
        throw new Error(`the email to the ops inbox failed (status ${Number(err?.status) || 'unknown'})`);
      }
    },
  });
  return {
    found,
    hiddenPhotos: hiddenPhotos.length,
    missingHero: missingHero.length,
    unavailableRuns: unavailableRuns.length,
    delivery,
  };
}

async function runScheduledTick(runExclusive, runCheck = runLawnReportPhotoCheck) {
  try {
    await runExclusive(OPS_KEY, async () => {
      const result = await runCheck();
      logger.info(`[${OPS_KEY}] cron run: ${JSON.stringify({ found: result.found, hiddenPhotos: result.hiddenPhotos, missingHero: result.missingHero, unavailableRuns: result.unavailableRuns })}`);
      if (result.delivery && result.delivery.ok === false) {
        throw new Error(`${OPS_KEY}: the finding was not delivered (${result.delivery.error || 'send failed'})`);
      }
    });
  } catch (err) {
    logger.error(`Lawn report photo check failed: ${err.message}`);
  }
}

module.exports = {
  runLawnReportPhotoCheck,
  runScheduledTick,
  OPS_KEY,
  _private: {
    readHiddenPhotoAssessments,
    readMissingHeroAssessments,
    readUnavailableRuns,
    composeDigest,
    itemKeysFor,
  },
};
