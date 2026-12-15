'use strict';

// Hourly read-only Gmail sync health check ($0 spend): alerts on stuck empty
// cursor (>15m), stale sync (>2h), or newly inserted >14d historical emails
// triggering live automation, and auto-closes once healthy.
const db = require('../../models/db');
const logger = require('../logger');
const { STALE_EMAIL_MAX_AGE_MS } = require('./email-staleness');

const MISSING_CURSOR_GRACE_MS = 15 * 60 * 1000;
const STALE_SYNC_THRESHOLD_MS = 2 * 60 * 60 * 1000;
const BACKFILL_AUDIT_WINDOW_MS = 24 * 60 * 60 * 1000;
const HISTORICAL_AUTO_ACTIONS = ['lead_created', 'spam_quarantined', 'complaint_flagged'];
const CURSOR_ALERT_KEY = 'email-sync-health:cursor';
const BACKFILL_ALERT_KEY = 'email-sync-health:backfill';

const parseMs = (value) => {
  const ms = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(ms) ? ms : NaN;
};

function evaluateCursorHealth(state, nowMs) {
  if (!state?.refresh_token) return { unhealthy: false, connected: false, reason: null, staleMinutes: 0 };
  const lastSyncMs = parseMs(state.last_sync_at);
  const initialStartMs = parseMs(state.initial_scan_started_at);
  const staleMinutes = Number.isFinite(lastSyncMs) ? Math.max(0, Math.round((nowMs - lastSyncMs) / 60000)) : null;

  if (!state.last_history_id) {
    const missingTooLong = state.initial_sync_completed_at
      ? (!Number.isFinite(lastSyncMs) || (nowMs - lastSyncMs) > MISSING_CURSOR_GRACE_MS)
      : (Number.isFinite(initialStartMs) && (nowMs - initialStartMs) > MISSING_CURSOR_GRACE_MS);
    if (missingTooLong) return { unhealthy: true, connected: true, reason: 'missing_cursor', staleMinutes };
  }
  if (Number.isFinite(lastSyncMs) && (nowMs - lastSyncMs) > STALE_SYNC_THRESHOLD_MS) {
    return { unhealthy: true, connected: true, reason: 'stale_sync', staleMinutes };
  }
  return { unhealthy: false, connected: true, reason: null, staleMinutes };
}

async function closeIfOpen(dedupeKey, reason, resolution, now) {
  const episodes = require('../admin-alert-episodes');
  if (!(await episodes.openAdminAlertKeys(db, dedupeKey)).includes(dedupeKey)) return 0;
  return Number(await episodes.closeAdminAlertKeys(db, [dedupeKey], reason, { now, resolution })) || 0;
}

async function raiseHealthAlert(dedupeKey, spec, detail, metadata) {
  const { raiseAdminAlert } = require('../admin-alert-compose');
  return raiseAdminAlert('system', spec, {
    bell: true, dedupeKey, dedupeOpenOnly: true, refreshOnDedupe: true, ringOnRefresh: () => false,
    detail, metadata: { source: 'email-sync-health', ...metadata },
  });
}

async function countRecentHistoricalAutoActions(nowMs) {
  const row = await db('emails')
    .where('received_at', '<', new Date(nowMs - STALE_EMAIL_MAX_AGE_MS))
    .where('created_at', '>=', new Date(nowMs - BACKFILL_AUDIT_WINDOW_MS))
    .whereRaw("COALESCE(extracted_data->>'staff_label', '') != 'true'")
    .where((q) => q.whereIn('auto_action', HISTORICAL_AUTO_ACTIONS).orWhere('auto_action', 'like', 'expense_created:%'))
    .count('id as n')
    .first();
  return Number.parseInt(row?.n, 10) || 0;
}

async function runEmailSyncHealthCheck({ now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const state = await db('email_sync_state').first(
    'id', 'last_history_id', 'last_sync_at', 'initial_sync_completed_at', 'initial_scan_started_at', 'refresh_token', 'errors',
  );
  const cursor = evaluateCursorHealth(state, nowMs);
  if (cursor.unhealthy) {
    const detail = cursor.reason === 'missing_cursor'
      ? `Gmail sync cursor has been empty for more than 15 minutes (last error: ${state?.errors || 'none'}).`
      : `Gmail sync has not completed for ${cursor.staleMinutes} minutes (last error: ${state?.errors || 'none'}).`;
    await raiseHealthAlert(CURSOR_ALERT_KEY, {
      area: 'System', action: 'check stalled Gmail inbox sync',
      why: 'Gmail sync cursor is missing or has not finished a sync in over two hours.',
      severity: 'needs-you', link: '/admin/communications#tab=email',
      subject: { type: 'check', id: CURSOR_ALERT_KEY }, doneWhen: 'email_sync_healthy', who: 'person',
    }, detail, { check: 'cursor', reason: cursor.reason, staleMinutes: cursor.staleMinutes });
    logger.warn(`[email-sync-health] Cursor unhealthy (${cursor.reason}, staleMinutes=${cursor.staleMinutes})`);
  } else {
    await closeIfOpen(CURSOR_ALERT_KEY, 'email_sync_recovered', 'Cleared: Gmail inbox sync cursor is healthy again.', nowDate);
  }

  const historicalCount = await countRecentHistoricalAutoActions(nowMs);
  if (historicalCount > 0) {
    await raiseHealthAlert(BACKFILL_ALERT_KEY, {
      area: 'System', action: 'check old emails triggering auto actions',
      why: 'Older emails from over two weeks ago triggered live inbox automation today.',
      severity: 'needs-you', link: '/admin/communications#tab=email',
      subject: { type: 'check', id: BACKFILL_ALERT_KEY }, doneWhen: 'email_sync_healthy', who: 'person',
    }, `${historicalCount} email(s) older than 14 days triggered live auto-actions in the last 24 hours.`, {
      check: 'backfill', historicalCount,
    });
    logger.warn(`[email-sync-health] Historical auto-actions detected: ${historicalCount}`);
  } else {
    await closeIfOpen(BACKFILL_ALERT_KEY, 'historical_actions_clear', 'Cleared: no historical emails triggered live inbox automation in the last 24 hours.', nowDate);
  }
  return { cursorHealthy: !cursor.unhealthy, cursorReason: cursor.reason, historicalCount };
}

async function runEmailSyncHealthTick(runExclusive) {
  try { await runExclusive('email-sync-health', () => runEmailSyncHealthCheck()); }
  catch (err) { logger.error(`[email-sync-health] hourly check failed: ${err.message}`); }
}

module.exports = {
  runEmailSyncHealthCheck, runEmailSyncHealthTick, evaluateCursorHealth,
  CURSOR_ALERT_KEY, BACKFILL_ALERT_KEY, MISSING_CURSOR_GRACE_MS, STALE_SYNC_THRESHOLD_MS,
};
