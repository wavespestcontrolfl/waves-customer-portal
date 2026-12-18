// Nightly check (read-only): catch two operational integrity regressions early:
//   1. Upcoming recurring visits marked prepaid_method='other' with prepaid_amount > 0
//      and no annual_prepay_term_id (would receive the generic prepaid text instead of
//      the annual prepay completion text, and would miss renewal tracking).
//   2. Single-visit project-backed reports sent in the last 14 days (older than 1 hour,
//      not held for payment) whose project is not closed and whose linked scheduled visit
//      is still open (excluding terminal and rescheduled rows).
//
// Bounded watch: retires automatically after RETIRES_AFTER_ET (owner 2026-11-26 rule).
// Read-only: writes no business records, texts or emails no customers, calls no paid API.
// Its only write is one ops digest row (or internal ops email fallback), retired on the
// first clean run via ops-digest-fall-off.js.

const db = require('../models/db');
const logger = require('./logger');
const sendgrid = require('./sendgrid-mail');
const { deliverOpsDigest } = require('./ops-digest');
const { retireIfClean } = require('./ops-digest-fall-off');
const { resolveCompletionProfileForScheduledService } = require('./service-completion-profiles');
const { etDateString, formatETDayDate, formatETTime } = require('../utils/datetime-et');

const OPS_KEY = 'ops-integrity-daily-check';
// Explicit end date (owner 2026-11-26 rule): covers Q1 2027 annual-prepay completions
// and post-fix WDO/project closeouts before self-retiring cleanly.
const RETIRES_AFTER_ET = '2027-03-31';
const SENT_LOOKBACK_DAYS = 14;
const SENT_GRACE_MINUTES = 60;
const LISTED_MAX = 25;
const CANDIDATE_PAGE_SIZE = 50;
const MAX_CANDIDATE_PAGES = 10;
const LINK = '/admin/projects';
const OPS_INBOX = 'contact@wavespestcontrol.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || OPS_INBOX;
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function fullName(row) {
  return [row?.first_name, row?.last_name].filter(Boolean).join(' ').trim() || 'Unknown customer';
}

async function readLegacyPrepayUnstamped(knex, todayEt) {
  return knex('scheduled_services as ss')
    .join('customers as cu', 'cu.id', 'ss.customer_id')
    .where('ss.is_recurring', true)
    .where('ss.prepaid_method', 'other')
    .where('ss.prepaid_amount', '>', 0)
    .whereNull('ss.annual_prepay_term_id')
    .whereIn('ss.status', ['pending', 'confirmed', 'en_route', 'on_site'])
    .where('ss.scheduled_date', '>=', todayEt)
    .orderBy('ss.scheduled_date', 'asc')
    .limit(LISTED_MAX)
    .select(
      'ss.id',
      knex.raw('ss.scheduled_date::text as scheduled_date'),
      'ss.service_type',
      'ss.prepaid_amount',
      'ss.status',
      'cu.first_name',
      'cu.last_name',
    );
}

async function readUnclosedSentProjectPage(knex, now, { limit = CANDIDATE_PAGE_SIZE, offset = 0 } = {}) {
  const since = new Date(now.getTime() - SENT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const cutoff = new Date(now.getTime() - SENT_GRACE_MINUTES * 60 * 1000);
  return knex('projects as p')
    .join('scheduled_services as ss', 'ss.id', 'p.scheduled_service_id')
    .join('customers as cu', 'cu.id', 'p.customer_id')
    .whereNotNull('p.sent_at')
    .where('p.sent_at', '>=', since)
    .where('p.sent_at', '<=', cutoff)
    .where('p.status', '<>', 'closed')
    .whereRaw("COALESCE(p.report_hold_status, '') NOT IN ('held', 'releasing')")
    .whereNotIn('ss.status', ['completed', 'cancelled', 'skipped', 'no_show', 'rescheduled'])
    .orderBy('p.sent_at', 'desc')
    .orderBy('p.id', 'desc')
    .limit(limit)
    .offset(offset)
    .select(
      'p.id as project_id',
      'p.project_type',
      'p.status as project_status',
      'p.sent_at',
      'ss.id as scheduled_service_id',
      'ss.service_id',
      'ss.service_type',
      'ss.status as visit_status',
      knex.raw('ss.scheduled_date::text as scheduled_date'),
      'cu.first_name',
      'cu.last_name',
    );
}

async function filterSingleVisitProjectBacked(candidates, knex, resolveProfile, maxFindings = LISTED_MAX) {
  const findings = [];
  for (const row of candidates) {
    if (findings.length >= maxFindings) break;
    const profile = await resolveProfile({
      id: row.scheduled_service_id,
      service_id: row.service_id,
      service_type: row.service_type,
    }, knex, { strict: true });
    if (!profile?.projectBacked) continue;
    // Skip multi-visit / auto-schedule follow-up projects that intentionally stay open.
    if (profile.followupPolicy === 'auto_schedule') continue;
    findings.push(row);
  }
  return findings;
}

async function readUnclosedSingleVisitProjects(knex, now, resolveProfile) {
  const findings = [];
  for (let page = 0; page < MAX_CANDIDATE_PAGES && findings.length < LISTED_MAX; page += 1) {
    const candidates = await readUnclosedSentProjectPage(knex, now, {
      limit: CANDIDATE_PAGE_SIZE,
      offset: page * CANDIDATE_PAGE_SIZE,
    });
    if (!candidates.length) break;
    const eligible = await filterSingleVisitProjectBacked(
      candidates,
      knex,
      resolveProfile,
      LISTED_MAX - findings.length,
    );
    findings.push(...eligible);
    if (candidates.length < CANDIDATE_PAGE_SIZE) break;
  }
  return findings;
}

function prepayLine(row) {
  const amount = Number(row.prepaid_amount || 0).toFixed(2);
  return `Legacy prepay stamp: ${fullName(row)} — ${row.scheduled_date} ${row.service_type || 'service'} ($${amount} marked 'other', no annual prepay term; visit ${row.id})`;
}

function projectLine(row) {
  const sentAt = row.sent_at ? `${formatETDayDate(new Date(row.sent_at))} ${formatETTime(new Date(row.sent_at))} ET` : 'sent';
  return `Sent report with open visit: ${fullName(row)} — ${row.project_type} sent ${sentAt}, visit ${row.scheduled_date} still ${row.visit_status} (project ${row.project_id})`;
}

function composeDigest(prepayFindings, unclosedProjects) {
  const total = prepayFindings.length + unclosedProjects.length;
  const lines = [
    ...prepayFindings.map(prepayLine),
    ...unclosedProjects.map(projectLine),
  ];
  const parts = [];
  if (prepayFindings.length) parts.push(`${prepayFindings.length} upcoming recurring visit${prepayFindings.length === 1 ? '' : 's'} with legacy prepaid_method='other'`);
  if (unclosedProjects.length) parts.push(`${unclosedProjects.length} sent report${unclosedProjects.length === 1 ? '' : 's'} with open linked visit`);
  const summary = `Found ${parts.join(' and ')}.`;
  return {
    subject: `FIX: ${total} ops integrity item${total === 1 ? '' : 's'} (prepay stamps / unclosed sent reports)`,
    headline: `Ops integrity — ${total} item${total === 1 ? '' : 's'} need cleanup`,
    summary,
    text: [
      summary,
      '',
      ...lines.map((line) => `- ${line}`),
      '',
      `Watch retires automatically after ${RETIRES_AFTER_ET}.`,
    ].join('\n'),
    html: [
      `<p><strong>${esc(summary)}</strong></p>`,
      `<ul style="margin:0 0 12px 18px;padding:0;">${lines.map((line) => `<li style="margin:0 0 6px 0;">${esc(line)}</li>`).join('')}</ul>`,
      `<p>Watch retires automatically after ${esc(RETIRES_AFTER_ET)}.</p>`,
    ].join('\n'),
  };
}

function postDigest(prepayFindings, unclosedProjects, mailer, deliver) {
  const composed = composeDigest(prepayFindings, unclosedProjects);
  const itemKeys = [
    ...prepayFindings.map((r) => `prepay:${r.id}`),
    ...unclosedProjects.map((r) => `project:${r.project_id}`),
  ];
  return deliver({
    fallOff: true, // retired by retireIfClean on the first clean run
    key: OPS_KEY,
    subject: composed.subject,
    headline: composed.headline,
    summary: composed.summary,
    html: composed.html,
    text: composed.text,
    link: LINK,
    count: itemKeys.length,
    itemKeys,
    dedupeKey: OPS_KEY,
    refreshOnDedupe: true,
    sendEmail: async () => {
      if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
        throw new Error('mailer not configured');
      }
      return mailer.sendOne({
        to: OPS_INBOX,
        fromEmail: fromEmail(),
        fromName: FROM_NAME,
        subject: composed.subject,
        html: composed.html,
        text: composed.text,
        categories: ['ops', OPS_KEY],
        suppressErrorLog: true,
      });
    },
  });
}

async function runOpsIntegrityDailyCheck({
  knex = db,
  now = new Date(),
  mailer = sendgrid,
  deliver = deliverOpsDigest,
  retire = retireIfClean,
  resolveProfile = resolveCompletionProfileForScheduledService,
} = {}) {
  const todayEt = etDateString(now);
  if (todayEt > RETIRES_AFTER_ET) {
    await retire(OPS_KEY);
    return { retired: true, prepayFindings: [], unclosedProjects: [] };
  }

  const [prepayFindings, unclosedProjects] = await Promise.all([
    readLegacyPrepayUnstamped(knex, todayEt),
    readUnclosedSingleVisitProjects(knex, now, resolveProfile),
  ]);

  if (!prepayFindings.length && !unclosedProjects.length) {
    await retire(OPS_KEY);
    return { retired: false, prepayFindings: [], unclosedProjects: [] };
  }

  logger.warn(
    `[ops-integrity-daily-check] findings: prepay=${prepayFindings.length}, unclosed_projects=${unclosedProjects.length}`,
  );
  const delivery = await postDigest(prepayFindings, unclosedProjects, mailer, deliver);
  return { retired: false, prepayFindings, unclosedProjects, delivery };
}

async function runScheduledTick(runExclusive) {
  try {
    await runExclusive(OPS_KEY, async () => {
      const result = await runOpsIntegrityDailyCheck();
      logger.info(`[${OPS_KEY}] cron run: ${JSON.stringify({ retired: result.retired, prepay: result.prepayFindings.length, unclosedProjects: result.unclosedProjects.length })}`);
      if (result.delivery && result.delivery.ok === false) {
        throw new Error(`${OPS_KEY}: the finding was not delivered (${result.delivery.error || 'send failed'})`);
      }
    });
  } catch (err) {
    logger.error(`Ops integrity daily check failed: ${err.message}`);
  }
}

module.exports = {
  runOpsIntegrityDailyCheck,
  runScheduledTick,
  OPS_KEY,
  RETIRES_AFTER_ET,
  CANDIDATE_PAGE_SIZE,
  _private: {
    readLegacyPrepayUnstamped,
    readUnclosedSentProjectPage,
    readUnclosedSingleVisitProjects,
    filterSingleVisitProjectBacked,
    composeDigest,
  },
};
