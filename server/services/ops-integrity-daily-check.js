// Nightly check (read-only): catch three operational integrity regressions early:
//   1. Upcoming recurring visits marked prepaid_method='other' with prepaid_amount > 0
//      and no annual_prepay_term_id (would receive the generic prepaid text instead of
//      the annual prepay completion text, and would miss renewal tracking).
//   2. Single-visit project-backed reports sent in the last 14 days (older than 1 hour,
//      not held for payment) whose project is not closed and whose linked scheduled visit
//      is still open (excluding terminal and rescheduled rows).
//
//   3. Recent (14d) consumer AI-caller or toll-free rendering anomalies: active
//      non-Stripe customers or open estimates carrying a NANP toll-free phone,
//      AI-relay calls that still linked/created a customer or left the bot ANI
//      on an open draft, or new customers created from a call where the caller
//      had no on-site authorization and named a distinct secondary contact phone.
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
const { whereNotSandboxCall } = require('./voice-agent/relay-protocol');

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

const TOLL_FREE_10_SQL = "'^(800|833|844|855|866|877|888)[0-9]{7}$'";

async function readTollFreeAnomalies(knex, since) {
  const findings = [];
  const tfCustomers = await knex('customers as cu')
    .whereNull('cu.deleted_at')
    .whereNull('cu.stripe_customer_id')
    .where('cu.created_at', '>=', since)
    .whereRaw(`RIGHT(regexp_replace(COALESCE(cu.phone, ''), '\\D', '', 'g'), 10) ~ ${TOLL_FREE_10_SQL}`)
    .orderBy('cu.created_at', 'desc')
    .limit(LISTED_MAX)
    .select('cu.id', 'cu.first_name', 'cu.last_name', 'cu.phone');
  for (const r of tfCustomers) {
    findings.push({ key: `tf_cust:${r.id}`, label: `Toll-free customer created: ${fullName(r)} (${r.phone}, customer ${r.id})` });
  }
  const tfEstimates = await knex('estimates as e')
    .whereIn('e.status', ['draft', 'sent', 'viewed'])
    .whereNull('e.archived_at')
    .where('e.created_at', '>=', since)
    .whereRaw(`RIGHT(regexp_replace(COALESCE(e.customer_phone, ''), '\\D', '', 'g'), 10) ~ ${TOLL_FREE_10_SQL}`)
    .orderBy('e.created_at', 'desc')
    .limit(LISTED_MAX)
    .select('e.id', 'e.customer_name', 'e.customer_phone', 'e.status');
  for (const r of tfEstimates) {
    findings.push({ key: `tf_est:${r.id}`, label: `Open ${r.status} estimate has toll-free phone: ${r.customer_name || 'Unknown'} (${r.customer_phone}, estimate ${r.id})` });
  }
  return findings;
}

async function readRelayBotAniEstimates(knex, since) {
  const rows = await knex('estimates as e')
    .join('call_log as cl', knex.raw("cl.id::text = COALESCE(e.estimate_data->'estimatorEngine'->>'callLogId', '')"))
    .whereIn('e.status', ['draft', 'sent', 'viewed'])
    .whereNull('e.archived_at')
    .where('e.created_at', '>=', since)
    .modify((q) => whereNotSandboxCall(q, 'cl.source'))
    .whereRaw("cl.metadata->'ai_caller_relay'->>'detected' = 'true'")
    .whereRaw("COALESCE(cl.direction, 'inbound') NOT LIKE 'outbound%'")
    .whereRaw("LENGTH(regexp_replace(COALESCE(cl.from_phone, ''), '\\D', '', 'g')) >= 10")
    .whereRaw("RIGHT(regexp_replace(COALESCE(e.customer_phone, ''), '\\D', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(cl.from_phone, ''), '\\D', '', 'g'), 10)")
    .whereRaw("RIGHT(regexp_replace(COALESCE(e.customer_phone, ''), '\\D', '', 'g'), 10) <> RIGHT(regexp_replace(COALESCE(cl.metadata->'ai_caller_relay'->>'homeowner_phone', ''), '\\D', '', 'g'), 10)")
    .orderBy('e.created_at', 'desc')
    .limit(LISTED_MAX)
    .select('e.id', 'e.customer_name', 'e.customer_phone', 'e.status', 'cl.id as call_id');
  return rows.map((r) => ({
    key: `ai_relay_est:${r.id}`,
    label: `Open ${r.status} estimate carries AI-relay bot ANI: ${r.customer_name || 'Unknown'} (${r.customer_phone}, estimate ${r.id}, call ${r.call_id})`,
  }));
}

async function readRelayLinkedCustomers(knex, since) {
  const relayCustomerRows = await knex('call_log as cl')
    .join('customers as cu', 'cu.id', 'cl.customer_id')
    .whereNull('cu.deleted_at')
    .whereNull('cu.stripe_customer_id')
    .where('cl.created_at', '>=', since)
    .modify((q) => whereNotSandboxCall(q, 'cl.source'))
    .where((q) => q
      .whereRaw("cl.metadata->'ai_caller_relay'->>'detected' = 'true'")
      .orWhere((mismatch) => mismatch
        .whereRaw("COALESCE(cl.direction, 'inbound') NOT LIKE 'outbound%'")
        .where('cl.v2_extraction_status', 'valid')
        .whereRaw("cl.ai_extraction_enriched->'caller'->>'relationship_to_property' = 'other'")
        .whereRaw("cl.ai_extraction_enriched->'caller'->>'on_site_authorization' = 'false'")
        .whereRaw("RIGHT(regexp_replace(COALESCE(cu.phone, ''), '\\D', '', 'g'), 10) = RIGHT(regexp_replace(COALESCE(cl.from_phone, ''), '\\D', '', 'g'), 10)")
        .whereRaw("COALESCE(cl.ai_extraction_enriched->'secondary_contact'->>'phone_e164', '') <> ''")
        .whereRaw("RIGHT(regexp_replace(COALESCE(cl.ai_extraction_enriched->'secondary_contact'->>'phone_e164', ''), '\\D', '', 'g'), 10) <> RIGHT(regexp_replace(COALESCE(cl.from_phone, ''), '\\D', '', 'g'), 10)")))
    .whereRaw("COALESCE(cl.metadata->'customer_link_override'->>'customer_id', '') <> cu.id::text")
    .orderBy('cl.created_at', 'desc')
    .limit(LISTED_MAX)
    .select('cl.id as call_id', 'cu.id as customer_id', 'cu.first_name', 'cu.last_name', 'cu.phone');
  return relayCustomerRows.map((r) => ({
    key: `ai_relay_cust:${r.call_id}`,
    label: `AI-relay/third-party call linked customer: ${fullName(r)} (${r.phone}, call ${r.call_id})`,
  }));
}

async function readAiCallerAnomalies(knex, now) {
  const since = new Date(now.getTime() - SENT_LOOKBACK_DAYS * 24 * 60 * 60 * 1000);
  const [tollFree, relayEstimates, relayCustomers] = await Promise.all([
    readTollFreeAnomalies(knex, since),
    readRelayBotAniEstimates(knex, since),
    readRelayLinkedCustomers(knex, since),
  ]);
  return [...tollFree, ...relayEstimates, ...relayCustomers].slice(0, LISTED_MAX);
}

function prepayLine(row) {
  const amount = Number(row.prepaid_amount || 0).toFixed(2);
  return `Legacy prepay stamp: ${fullName(row)} — ${row.scheduled_date} ${row.service_type || 'service'} ($${amount} marked 'other', no annual prepay term; visit ${row.id})`;
}

function projectLine(row) {
  const sentAt = row.sent_at ? `${formatETDayDate(new Date(row.sent_at))} ${formatETTime(new Date(row.sent_at))} ET` : 'sent';
  return `Sent report with open visit: ${fullName(row)} — ${row.project_type} sent ${sentAt}, visit ${row.scheduled_date} still ${row.visit_status} (project ${row.project_id})`;
}

function composeDigest(prepayFindings, unclosedProjects, aiCallerFindings = []) {
  const total = prepayFindings.length + unclosedProjects.length + aiCallerFindings.length;
  const lines = [
    ...prepayFindings.map(prepayLine),
    ...unclosedProjects.map(projectLine),
    ...aiCallerFindings.map((r) => r.label),
  ];
  const parts = [];
  if (prepayFindings.length) parts.push(`${prepayFindings.length} upcoming recurring visit${prepayFindings.length === 1 ? '' : 's'} with legacy prepaid_method='other'`);
  if (unclosedProjects.length) parts.push(`${unclosedProjects.length} sent report${unclosedProjects.length === 1 ? '' : 's'} with open linked visit`);
  if (aiCallerFindings.length) parts.push(`${aiCallerFindings.length} AI-caller/toll-free record anomal${aiCallerFindings.length === 1 ? 'y' : 'ies'}`);
  const summary = `Found ${parts.join(' and ')}.`;
  return {
    subject: `FIX: ${total} ops integrity item${total === 1 ? '' : 's'} (prepay / reports / AI-caller)`,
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

function postDigest(prepayFindings, unclosedProjects, aiCallerFindings, mailer, deliver) {
  const composed = composeDigest(prepayFindings, unclosedProjects, aiCallerFindings);
  const itemKeys = [
    ...prepayFindings.map((r) => `prepay:${r.id}`),
    ...unclosedProjects.map((r) => `project:${r.project_id}`),
    ...aiCallerFindings.map((r) => r.key),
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
    return { retired: true, prepayFindings: [], unclosedProjects: [], aiCallerFindings: [] };
  }

  const [prepayFindings, unclosedProjects, aiCallerFindings] = await Promise.all([
    readLegacyPrepayUnstamped(knex, todayEt),
    readUnclosedSingleVisitProjects(knex, now, resolveProfile),
    readAiCallerAnomalies(knex, now),
  ]);

  if (!prepayFindings.length && !unclosedProjects.length && !aiCallerFindings.length) {
    await retire(OPS_KEY);
    return { retired: false, prepayFindings: [], unclosedProjects: [], aiCallerFindings: [] };
  }

  logger.warn(
    `[ops-integrity-daily-check] findings: prepay=${prepayFindings.length}, unclosed_projects=${unclosedProjects.length}, ai_caller=${aiCallerFindings.length}`,
  );
  const delivery = await postDigest(prepayFindings, unclosedProjects, aiCallerFindings, mailer, deliver);
  return { retired: false, prepayFindings, unclosedProjects, aiCallerFindings, delivery };
}

async function runScheduledTick(runExclusive) {
  try {
    await runExclusive(OPS_KEY, async () => {
      const result = await runOpsIntegrityDailyCheck();
      logger.info(`[${OPS_KEY}] cron run: ${JSON.stringify({ retired: result.retired, prepay: result.prepayFindings.length, unclosedProjects: result.unclosedProjects.length, aiCaller: (result.aiCallerFindings || []).length })}`);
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
