'use strict';

// Autonomous Tue/Fri weekly runner for Expired-Quote Second-Look & 90-Day Lead Win-Back
// (owner 2026-12-18 "ok do your picks", $0/mo existing SendGrid, zero SMS, dark behind GATE_FOLLOWUP_EMAILS_AUTO).
const db = require('../models/db');
const logger = require('./logger');
const { runExclusive } = require('../utils/cron-lock');
const { followupEmailsAutoLive, estimateSecondLookLive, leadFollowupWinbackLive } = require('../config/feature-gates');
const { normalizeEmail } = require('../utils/internal-email-recipients');

const MAX_WEEKLY_AUTO_SECOND_LOOK = 20;
const WEEKLY_WINDOW_DAYS = 7;
const CROSS_QUEUE_COOLDOWN_DAYS = 14;
const AUTO_SECOND_LOOK_ACTOR = 'auto:weekly_second_look';
const AUTO_WINBACK_ACTOR = 'auto:weekly_winback';
const SCHEDULED_ET_WEEKDAYS = Object.freeze(new Set(['Tue', 'Fri']));
const CROSS_QUEUE_EMAIL_TEMPLATES = Object.freeze([
  'estimate.second_look', 'lead.followup_winback', 'nurture.plan_offer', 'nurture.plan_offer_reminder',
]);
const ACTIVE_EMAIL_STATUSES = Object.freeze(['queued', 'sent', 'delivered', 'opened', 'clicked']);
const SIBLING_TABLE_COL = Object.freeze({
  lead_followup_winback_sends: 'recipient_email',
  estimate_second_look_sends: 'customer_email',
});

function positiveNumber(val) {
  const num = Number(val);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

function resolveClock(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now;
  const parsed = now ? new Date(now) : new Date();
  return Number.isNaN(parsed.getTime()) ? new Date() : parsed;
}

function isAutoFollowupWeekday(now = new Date()) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short' }).format(resolveClock(now));
  return SCHEDULED_ET_WEEKDAYS.has(weekday);
}

async function countWeeklySecondLookUsed(conn, now = new Date()) {
  const weekCutoff = new Date(resolveClock(now).getTime() - WEEKLY_WINDOW_DAYS * 86400000);
  const row = await conn('estimate_second_look_sends')
    .whereIn('status', ['claimed', 'sent'])
    .where((q) => { q.where('status', 'claimed').orWhere('created_at', '>=', weekCutoff).orWhere('sent_at', '>=', weekCutoff); })
    .count('* as cnt')
    .first();
  return Number(row?.cnt || 0);
}

async function hasSiblingSendTableHit(conn, otherSendTable, email, cutoff) {
  const col = SIBLING_TABLE_COL[otherSendTable];
  if (!col) return false;
  const hit = await conn(otherSendTable)
    .whereIn('status', ['claimed', 'sent'])
    .whereRaw(`LOWER(${col}) = ?`, [email])
    .where((q) => { q.where('status', 'claimed').orWhere('created_at', '>=', cutoff).orWhere('sent_at', '>=', cutoff); })
    .first('id');
  return Boolean(hit);
}

// Fail-closed 14-day cross-queue marketing cooldown across sibling send tables and email_messages.
async function hasRecentCrossQueueMarketingEmail(conn, rawEmail, now = new Date(), {
  ownTemplates = [], otherSendTable = null, cooldownDays = CROSS_QUEUE_COOLDOWN_DAYS,
} = {}) {
  const days = positiveNumber(cooldownDays);
  const email = normalizeEmail(rawEmail);
  if (!days || !email) return false;

  const cutoff = new Date(resolveClock(now).getTime() - days * 86400000);
  if (await hasSiblingSendTableHit(conn, otherSendTable, email, cutoff)) return true;

  const ownSet = new Set(Array.isArray(ownTemplates) ? ownTemplates : []);
  const otherTemplates = CROSS_QUEUE_EMAIL_TEMPLATES.filter((key) => !ownSet.has(key));
  if (!otherTemplates.length) return false;

  const msgHit = await conn('email_messages')
    .whereIn('template_key', otherTemplates)
    .whereIn('status', ACTIVE_EMAIL_STATUSES)
    .whereRaw('LOWER(TRIM(recipient_email_snapshot)) = ?', [email])
    .where((q) => { q.where('created_at', '>=', cutoff).orWhere('sent_at', '>=', cutoff); })
    .first('id');
  return Boolean(msgHit);
}

async function lockWeeklySecondLookCap(trx, weeklyCap) {
  if (weeklyCap > 0 && typeof trx.raw === 'function') {
    await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', ['estimate-second-look-weekly-cap']);
  }
}

async function checkSecondLookCrossQueue(conn, email, ctx, throwOnError) {
  if (!(ctx.crossQueueCooldownDays > 0)) return { ok: true };
  try {
    const recent = await hasRecentCrossQueueMarketingEmail(conn, email, ctx.clock || new Date(), {
      ownTemplates: ['estimate.second_look'],
      otherSendTable: 'lead_followup_winback_sends',
      cooldownDays: ctx.crossQueueCooldownDays,
    });
    return recent ? { ok: false, reason: 'cross_queue_cooldown' } : { ok: true };
  } catch (err) {
    if (throwOnError) throw err;
    logger.warn(`[estimate-second-look] cross-queue cooldown lookup failed (fail-closed): ${err?.code || err?.name || 'error'}`);
    return { ok: false, reason: 'cross_queue_check_failed' };
  }
}

async function checkAutoSecondLookClaimGuards(trx, ctx, isCurrentPrice) {
  if (ctx.requireAutoGate && followupEmailsAutoLive() !== true) return { ok: false, reason: 'auto_followup_gate_disabled' };
  if (ctx.weeklyCap > 0 && await countWeeklySecondLookUsed(trx, ctx.clock) >= ctx.weeklyCap) return { ok: false, reason: 'weekly_cap_reached' };
  if (ctx.requireCurrentPrice && !isCurrentPrice()) return { ok: false, reason: 'price_review_required' };
  return { ok: true };
}

async function runAutoSecondLook(conn, clock, deps) {
  if (estimateSecondLookLive() !== true) return { skipped: 'queue_gate_off', sent: 0, skippedCount: 0, failed: 0 };
  const used = await countWeeklySecondLookUsed(conn, clock);
  const remaining = Math.max(0, MAX_WEEKLY_AUTO_SECOND_LOOK - used);
  if (remaining <= 0) return { skipped: 'weekly_cap_reached', weeklyUsed: used, sent: 0, skippedCount: 0, failed: 0 };

  const secondLook = deps.secondLook || require('./estimate-second-look');
  const listed = await secondLook.listSecondLookCandidates({
    limit: remaining, now: clock, onlyCurrentPrice: true, crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
  });
  const ids = (listed?.candidates || []).map((c) => c.estimateId).filter(Boolean).slice(0, remaining);
  if (!ids.length) return { skipped: 'no_candidates', weeklyUsed: used, sent: 0, skippedCount: 0, failed: 0 };

  const res = await secondLook.approveAndSendSecondLook({
    estimateIds: ids, performedBy: AUTO_SECOND_LOOK_ACTOR, now: clock,
    requireCurrentPrice: true, weeklyCap: MAX_WEEKLY_AUTO_SECOND_LOOK,
    crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS, requireAutoGate: true,
  });
  return {
    batchKey: res?.batchKey || null, weeklyUsedBefore: used, attempted: ids.length,
    sent: Number(res?.sent || 0), skippedCount: Number(res?.skipped || 0), failed: Number(res?.failed || 0),
  };
}

async function runAutoWinback(conn, clock, deps) {
  if (leadFollowupWinbackLive() !== true) return { skipped: 'queue_gate_off', sent: 0, skippedCount: 0, failed: 0 };
  const winback = deps.winback || require('./lead-followup-queue');
  const queue = await winback.getFollowUpQueue({
    now: clock, winbackLimit: winback.MAX_WINBACK_BATCH, conn, crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS,
  });
  const leadIds = (queue?.winback || []).map((item) => item.leadId).filter(Boolean);
  if (!leadIds.length) {
    const skipped = queue?.counts?.winbackWeeklyRemaining === 0 ? 'weekly_cap_reached' : 'no_candidates';
    return { skipped, sent: 0, skippedCount: 0, failed: 0 };
  }

  const res = await winback.approveAndSendWinback({
    leadIds, actor: AUTO_WINBACK_ACTOR, now: clock, conn,
    crossQueueCooldownDays: CROSS_QUEUE_COOLDOWN_DAYS, requireAutoGate: true,
  });
  return {
    attempted: leadIds.length,
    sent: Number(res?.sent || 0), skippedCount: Number(res?.skipped || 0), failed: Number(res?.failed || 0),
  };
}

async function runGuardedPass(label, fn, errors) {
  try {
    return await fn();
  } catch (err) {
    const code = err?.code || err?.name || 'error';
    logger.error(`[followup-emails-auto] ${label} pass failed: ${code}`);
    errors.push(`${label}:${code}`);
    return null;
  }
}

async function runWeeklyAutoFollowupEmails({ now = new Date(), conn = db, deps = {} } = {}) {
  if (followupEmailsAutoLive() !== true) return { ok: true, skipped: 'gate_off', secondLook: null, winback: null };
  const clock = resolveClock(now);
  const errors = [];
  const secondLookResult = await runGuardedPass('second_look', () => runAutoSecondLook(conn, clock, deps), errors);
  const winbackResult = followupEmailsAutoLive() === true
    ? await runGuardedPass('winback', () => runAutoWinback(conn, clock, deps), errors)
    : { skipped: 'gate_off', sent: 0, skippedCount: 0, failed: 0 };
  if (errors.length) {
    const err = new Error(`followup-emails-auto partial failure (${errors.join(', ')})`);
    err.secondLook = secondLookResult;
    err.winback = winbackResult;
    throw err;
  }
  return { ok: true, secondLook: secondLookResult, winback: winbackResult };
}

async function runAutoFollowupEmailsTick({ now = new Date(), runExclusiveFn = runExclusive, runWeeklyFn = runWeeklyAutoFollowupEmails } = {}) {
  if (followupEmailsAutoLive() !== true) return { ok: true, skipped: 'gate_off' };
  if (!isAutoFollowupWeekday(now)) return { ok: true, skipped: 'not_scheduled_day' };
  return runExclusiveFn('followup-emails-auto-weekly', async () => {
    const res = await runWeeklyFn({ now });
    logger.info(`[followup-emails-auto] weekly run: secondLook=${res?.secondLook?.sent || 0}, winback=${res?.winback?.sent || 0}`);
    return res;
  });
}

module.exports = {
  MAX_WEEKLY_AUTO_SECOND_LOOK, WEEKLY_WINDOW_DAYS, CROSS_QUEUE_COOLDOWN_DAYS,
  CROSS_QUEUE_EMAIL_TEMPLATES, ACTIVE_EMAIL_STATUSES, AUTO_SECOND_LOOK_ACTOR, AUTO_WINBACK_ACTOR,
  positiveNumber, isAutoFollowupWeekday, countWeeklySecondLookUsed, hasRecentCrossQueueMarketingEmail,
  lockWeeklySecondLookCap, checkSecondLookCrossQueue, checkAutoSecondLookClaimGuards,
  runWeeklyAutoFollowupEmails, runAutoFollowupEmailsTick,
};
