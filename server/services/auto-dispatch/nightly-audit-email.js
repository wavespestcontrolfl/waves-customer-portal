'use strict';

/**
 * Nightly Auto-Dispatch Audit Email & Non-Silent Failure Alert (owner 2026-12-04).
 *
 * Runs at 4:25 AM ET (with a 5:15 AM ET catch-up tick after the 5:00 AM
 * auto-dispatch catch-up). Reads today's auto-dispatch run, moves, errors,
 * 30-day schedule overlaps, split same-customer visits, and proofreader holds,
 * then emails one plain-English summary directly to the owner (contact@) and
 * raises an in-app admin notification whenever bugs/issues are detected.
 *
 * Idempotent per ET calendar day via ops_email_send_state ('auto-dispatch-audit-email').
 * Kill switch: AUTO_DISPATCH_AUDIT_EMAIL_DISABLED=1. $0 extra API spend.
 */
const db = require('../../models/db');
const logger = require('../logger');
const sendgrid = require('../sendgrid-mail');
const { isInternalEmailRecipient } = require('../../utils/internal-email-recipients');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');

const SEND_MARKER_KEY = 'auto-dispatch-audit-email';
const DRIVE_DOLLARS_PER_MIN = 0.85;

const auditDisabled = () => ['1', 'true', 'on']
  .includes(String(process.env.AUTO_DISPATCH_AUDIT_EMAIL_DISABLED || '').toLowerCase());
const auditEmail = () => process.env.AUTO_DISPATCH_AUDIT_EMAIL || 'contact@wavespestcontrol.com';
const fromEmail = () => process.env.SENDGRID_FROM_EMAIL || 'contact@wavespestcontrol.com';
const FROM_NAME = process.env.SENDGRID_FROM_NAME || 'Waves Pest Control';
const adminPortalUrl = () => (process.env.ADMIN_PORTAL_URL || 'https://portal.wavespestcontrol.com').replace(/\/+$/, '');

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDate(val) {
  if (!val) return '?';
  if (typeof val === 'string') return val.slice(0, 10);
  if (val instanceof Date && !Number.isNaN(val.getTime())) return etDateString(val);
  return String(val).slice(0, 10);
}

function fmtTime(val) {
  if (!val) return '?';
  const m = String(val).match(/^(\d{2}):(\d{2})/);
  if (!m) return String(val);
  const h = Number(m[1]);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 || 12;
  return m[2] === '00' ? `${h12} ${suffix}` : `${h12}:${m[2]} ${suffix}`;
}

function driveSavedMinutes(row) {
  const snap = row.route_metrics_snapshot || {};
  const road = snap.road && Number.isFinite(Number(snap.road.saving_minutes))
    ? Number(snap.road.saving_minutes) : null;
  if (road != null) return { minutes: road, source: 'road' };
  const repack = row.constraints_checked?.full_day_repack;
  if (repack && Number.isFinite(Number(repack.road_saving_minutes))) {
    return { minutes: Number(repack.road_saving_minutes), source: 'road' };
  }
  const model = Number.isFinite(Number(snap.drive_saving_minutes))
    ? Number(snap.drive_saving_minutes) : null;
  return model != null ? { minutes: model, source: 'est' } : { minutes: 0, source: 'est' };
}

function customerLabel(row) {
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || 'Unknown customer';
  return row.city ? `${name} (${row.city})` : name;
}

async function alreadySentToday(conn, todayEt) {
  try {
    const row = await conn('ops_email_send_state').where({ email_key: SEND_MARKER_KEY }).first('last_sent_at');
    if (!row?.last_sent_at) return false;
    return etDateString(new Date(row.last_sent_at)) === todayEt;
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] marker read failed (${err.message})`);
    return false;
  }
}

async function stampSentToday(conn, nowDate) {
  try {
    await conn('ops_email_send_state')
      .insert({ email_key: SEND_MARKER_KEY, last_sent_at: nowDate, updated_at: nowDate })
      .onConflict('email_key')
      .merge({ last_sent_at: nowDate, updated_at: nowDate });
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] marker write failed (${err.message})`);
  }
}

async function loadNightAuditData(conn, nowDate) {
  const todayEt = etDateString(nowDate);
  const tomorrowEt = etDateString(addETDays(nowDate, 1));
  const horizonEnd = etDateString(addETDays(nowDate, 30));
  const dayStart = parseETDateTime(`${todayEt}T00:00`);
  const dayEnd = parseETDateTime(`${tomorrowEt}T00:00`);

  const run = await conn('auto_dispatch_runs')
    .whereIn('triggered_by', ['cron', 'catch_up'])
    .where('started_at', '>=', dayStart)
    .where('started_at', '<', dayEnd)
    .orderBy('started_at', 'desc')
    .first();

  let moves = [];
  let failures = [];
  let proofreaderHolds = [];
  let unexpectedSms = [];

  if (run) {
    const auditRows = await conn('auto_dispatch_audit_logs as l')
      .leftJoin('customers as c', 'c.id', 'l.customer_id')
      .leftJoin('scheduled_services as ss', 'ss.id', 'l.scheduled_service_id')
      .where('l.auto_dispatch_run_id', run.id)
      .where(function () {
        this.whereIn('l.action', ['changed', 'failed'])
          .orWhere('l.reason_code', 'PROOFREADER_UNSURE');
      })
      .select(
        'l.scheduled_service_id', 'l.action', 'l.reason_code', 'l.reason_description',
        'l.old_scheduled_date', 'l.old_window_start', 'l.new_scheduled_date', 'l.new_window_start',
        'l.route_metrics_snapshot', 'l.constraints_checked', 'l.error_message',
        'c.first_name', 'c.last_name', 'c.city', 'ss.service_type',
      )
      .orderBy('l.created_at', 'asc');

    moves = auditRows.filter((r) => r.action === 'changed');
    failures = auditRows.filter((r) => r.action === 'failed');
    proofreaderHolds = auditRows.filter((r) => r.reason_code === 'PROOFREADER_UNSURE');

    unexpectedSms = await conn('reschedule_log as rl')
      .leftJoin('customers as c', 'c.id', 'rl.customer_id')
      .where('rl.created_at', '>=', run.started_at)
      .whereIn('rl.reason_code', ['auto_dispatch', 'auto_dispatch_repack'])
      .whereNotNull('rl.sms_sent_at')
      .select('rl.scheduled_service_id', 'rl.sms_sent_at', 'c.first_name', 'c.last_name');
  }

  const overlapsRes = await conn.raw(`
    SELECT a.scheduled_date, t.name AS tech,
           ca.first_name || ' ' || ca.last_name AS cust_a, a.window_start AS start_a,
           cb.first_name || ' ' || cb.last_name AS cust_b, b.window_start AS start_b
    FROM scheduled_services a
    JOIN scheduled_services b
      ON a.scheduled_date = b.scheduled_date
     AND a.technician_id = b.technician_id
     AND a.id < b.id
     AND a.customer_id <> b.customer_id
     AND a.window_start IS NOT NULL AND b.window_start IS NOT NULL
     AND a.window_start < b.window_end AND b.window_start < a.window_end
    LEFT JOIN customers ca ON ca.id = a.customer_id
    LEFT JOIN customers cb ON cb.id = b.customer_id
    LEFT JOIN technicians t ON t.id = a.technician_id
    WHERE a.scheduled_date BETWEEN ? AND ?
      AND a.status IN ('pending', 'confirmed')
      AND b.status IN ('pending', 'confirmed')
    ORDER BY a.scheduled_date, a.window_start
    LIMIT 20
  `, [todayEt, horizonEnd]);

  const splitVisitsRes = await conn.raw(`
    SELECT a.scheduled_date, t.name AS tech,
           c.first_name || ' ' || c.last_name AS customer, c.city,
           a.window_start AS start_a, b.window_start AS start_b
    FROM scheduled_services a
    JOIN scheduled_services b
      ON a.scheduled_date = b.scheduled_date
     AND a.technician_id = b.technician_id
     AND a.customer_id = b.customer_id
     AND a.id < b.id
     AND a.window_start IS NOT NULL AND b.window_start IS NOT NULL
     AND ABS(EXTRACT(EPOCH FROM (b.window_start - a.window_start))) >= 7200
     AND EXISTS (
       SELECT 1 FROM scheduled_services mid
       WHERE mid.scheduled_date = a.scheduled_date
         AND mid.technician_id = a.technician_id
         AND mid.customer_id <> a.customer_id
         AND mid.status IN ('pending', 'confirmed')
         AND mid.window_start > LEAST(a.window_start, b.window_start)
         AND mid.window_start < GREATEST(a.window_start, b.window_start)
     )
    LEFT JOIN customers c ON c.id = a.customer_id
    LEFT JOIN technicians t ON t.id = a.technician_id
    WHERE a.scheduled_date BETWEEN ? AND ?
      AND a.status IN ('pending', 'confirmed')
      AND b.status IN ('pending', 'confirmed')
    ORDER BY a.scheduled_date
    LIMIT 15
  `, [todayEt, horizonEnd]);

  return {
    todayEt,
    run,
    moves,
    failures,
    proofreaderHolds,
    unexpectedSms,
    overlaps: overlapsRes.rows || [],
    splitVisits: splitVisitsRes.rows || [],
  };
}

function buildIssuesList(data) {
  const issues = [];
  if (!data.run) {
    issues.push({ severity: 'high', text: `No auto-dispatch run recorded for ${data.todayEt}.` });
  } else if (data.run.status !== 'completed') {
    issues.push({ severity: 'high', text: `Run finished with status "${data.run.status}" (${data.run.total_failed || 0} failed).` });
  }
  for (const f of data.failures) {
    issues.push({
      severity: 'high',
      text: `Move failed for ${customerLabel(f)} (${fmtDate(f.old_scheduled_date)} → ${fmtDate(f.new_scheduled_date)}): ${f.error_message || f.reason_description || 'unknown error'}`,
    });
  }
  for (const s of data.unexpectedSms) {
    issues.push({ severity: 'high', text: `Unexpected customer SMS sent during auto-dispatch for ${customerLabel(s)}.` });
  }
  for (const o of data.overlaps) {
    issues.push({
      severity: 'high',
      text: `Same-tech overlap on ${fmtDate(o.scheduled_date)} (${o.tech || 'Tech'}): ${o.cust_a} (${fmtTime(o.start_a)}) vs ${o.cust_b} (${fmtTime(o.start_b)}).`,
    });
  }
  for (const sp of data.splitVisits) {
    issues.push({
      severity: 'medium',
      text: `Split same-house visits on ${fmtDate(sp.scheduled_date)} (${sp.tech || 'Tech'}): ${sp.customer}${sp.city ? ` (${sp.city})` : ''} at ${fmtTime(sp.start_a)} and ${fmtTime(sp.start_b)} with another stop in between.`,
    });
  }
  for (const h of data.proofreaderHolds) {
    issues.push({
      severity: 'low',
      text: `Proofreader held ${customerLabel(h)} (${fmtDate(h.old_scheduled_date)}): ${h.constraints_checked?.proofreader?.why || h.reason_description || 'record incomplete'}.`,
    });
  }
  return issues;
}

function composeNightlyAuditEmail(data) {
  const issues = buildIssuesList(data);
  const highCount = issues.filter((i) => i.severity === 'high').length;
  const netMin = data.moves.reduce((sum, m) => sum + driveSavedMinutes(m).minutes, 0);
  const estDollars = Math.round(netMin * DRIVE_DOLLARS_PER_MIN);
  const moveCount = data.moves.length;

  const subject = highCount > 0
    ? `FIX: Auto-Dispatch Audit (${data.todayEt}) — ${highCount} issue${highCount === 1 ? '' : 's'}, ${moveCount} move${moveCount === 1 ? '' : 's'}`
    : `Auto-Dispatch Audit (${data.todayEt}) — ${moveCount} move${moveCount === 1 ? '' : 's'}, ~${netMin} min (~$${estDollars}) saved`;

  const durationSec = data.run?.started_at && data.run?.completed_at
    ? Math.round((new Date(data.run.completed_at) - new Date(data.run.started_at)) / 1000)
    : null;

  const summaryLine = data.run
    ? `Run status: ${data.run.status}${durationSec != null ? ` (${durationSec}s)` : ''} · Evaluated: ${data.run.total_evaluated || 0} · Skipped: ${data.run.total_skipped || 0} · Moved: ${moveCount} · Failed: ${data.run.total_failed || 0} · Net drive saved: ~${netMin} min (~$${estDollars}).`
    : `No auto-dispatch run found for ${data.todayEt}.`;

  const moveLines = data.moves.map((m) => {
    const saved = driveSavedMinutes(m);
    const saveText = saved.minutes >= 0 ? `saves ${saved.minutes} ${saved.source} min` : `adds ${Math.abs(saved.minutes)} ${saved.source} min`;
    return `${customerLabel(m)} (${m.service_type || 'Visit'}): ${fmtDate(m.old_scheduled_date)} ${fmtTime(m.old_window_start)} → ${fmtDate(m.new_scheduled_date)} ${fmtTime(m.new_window_start)} (${saveText}).`;
  });

  const text = [
    summaryLine,
    '',
    `Bugs & Issues (${issues.length}):`,
    ...(issues.length ? issues.map((i) => `- [${i.severity.toUpperCase()}] ${i.text}`) : ['- None found.']),
    '',
    `Moves Applied (${moveCount}):`,
    ...(moveLines.length ? moveLines.map((l) => `- ${l}`) : ['- No moves applied.']),
    '',
    `Dispatch board: ${adminPortalUrl()}/admin/dispatch`,
  ].join('\n');

  const html = [
    `<p><strong>${esc(summaryLine)}</strong></p>`,
    `<h3>Bugs &amp; Issues (${issues.length})</h3>`,
    issues.length
      ? `<ul>${issues.map((i) => `<li style="${i.severity === 'high' ? 'color:#b91c1c;font-weight:600;' : ''}">[${esc(i.severity.toUpperCase())}] ${esc(i.text)}</li>`).join('')}</ul>`
      : '<p>None found.</p>',
    `<h3>Moves Applied (${moveCount})</h3>`,
    moveLines.length
      ? `<ul>${moveLines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>`
      : '<p>No moves applied.</p>',
    `<p><a href="${esc(adminPortalUrl())}/admin/dispatch">Open Dispatch Board</a></p>`,
  ].join('\n');

  return { subject, text, html, issues, highCount, moveCount, netMin, estDollars };
}

async function notifyOnHighIssues(composed, todayEt, notifyFn) {
  if (composed.highCount <= 0) return;
  const emit = notifyFn || require('../notification-service').notifyAdmin;
  if (typeof emit !== 'function') return;
  try {
    await emit({
      category: 'ops_digest',
      title: composed.subject.slice(0, 60),
      body: composed.issues.filter((i) => i.severity === 'high').map((i) => i.text).join(' '),
      detail: composed.text,
      link: '/admin/dispatch',
      dedupeKey: `auto-dispatch-audit-issues:${todayEt}`,
    });
  } catch (err) {
    logger.warn(`[auto-dispatch-audit] admin alert failed (${err.message})`);
  }
}

async function deliverAuditEmail({ composed, to, mailer }) {
  if (typeof mailer.isConfigured === 'function' && !mailer.isConfigured()) {
    logger.warn('[auto-dispatch-audit] mailer not configured — skipping email send');
    return { skipped: 'unconfigured', ...composed };
  }
  if (!isInternalEmailRecipient(to)) {
    logger.warn('[auto-dispatch-audit] recipient is not an internal address — skipping send');
    return { skipped: 'recipient', ...composed };
  }
  try {
    await mailer.sendOne({
      to,
      fromEmail: fromEmail(),
      fromName: FROM_NAME,
      subject: composed.subject,
      html: composed.html,
      text: composed.text,
      categories: ['ops', 'auto-dispatch-audit'],
      suppressErrorLog: true,
    });
    return { sent: true, ...composed };
  } catch (err) {
    logger.error(`[auto-dispatch-audit] send failed: ${err.message}`);
    return { sent: false, error: true, ...composed };
  }
}

async function runAutoDispatchAuditEmail(opts = {}) {
  const conn = opts.db || db;
  const nowDate = opts.nowDate || new Date();
  const todayEt = etDateString(nowDate);

  if (!opts.force && await (opts.alreadySentToday || alreadySentToday)(conn, todayEt)) {
    return { skipped: 'already_sent', todayEt };
  }

  let data;
  try {
    data = await (opts.loadData || loadNightAuditData)(conn, nowDate);
  } catch (err) {
    logger.error(`[auto-dispatch-audit] query failed: ${err.message}`);
    return { skipped: 'query_failed', error: err.message };
  }

  const composed = composeNightlyAuditEmail(data);

  // If the 4:10 AM run is still running or hasn't finished yet on the 4:25 AM
  // tick, let the 5:15 AM post-catch-up tick send the definitive report.
  if (!opts.isCatchUpTick && (!data.run || data.run.status === 'running')) {
    logger.info(`[auto-dispatch-audit] deferring to catch-up tick (run ${data.run ? data.run.status : 'missing'})`);
    return { skipped: 'waiting_for_catchup', todayEt };
  }

  if (auditDisabled()) {
    logger.info(`[auto-dispatch-audit] disabled — would send "${composed.subject}"`);
    return { skipped: 'disabled', ...composed };
  }

  await notifyOnHighIssues(composed, todayEt, opts.notifyAdmin);

  const delivery = await deliverAuditEmail({
    composed,
    to: opts.to || auditEmail(),
    mailer: opts.sendgrid || sendgrid,
  });
  if (!delivery.sent) return delivery;

  await (opts.stampSentToday || stampSentToday)(conn, nowDate);
  logger.info(`[auto-dispatch-audit] sent: ${composed.subject}`);
  return delivery;
}

module.exports = {
  SEND_MARKER_KEY,
  runAutoDispatchAuditEmail,
  _private: {
    composeNightlyAuditEmail,
    buildIssuesList,
    driveSavedMinutes,
    loadNightAuditData,
  },
};
