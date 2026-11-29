// Dashboard alerts cron — fires admin notifications when an operational
// alert NEWLY appears or escalates (count grows past what was last
// pushed).
//
// Reads current alerts via dashboard-alerts.computeDashboardAlerts(),
// diffs against the dashboard_alert_state table, and:
//   - new alert (state row absent)        → INSERT state, notify admins
//   - escalated alert (count > last_push) → UPDATE state, notify admins
//   - same alert, same/lower count        → UPDATE last_seen_at only (no notify)
//   - cleared alert (in state, not now)   → DELETE state row (alert resolved silently)
//   - alert whose read FAILED this tick   → keep its state row untouched. A
//     timed-out read is "unknown", not "cleared"; deleting the row made the
//     alert look new on the next tick and fire its push again.
//
// Restart-safe: state lives in Postgres, so a server restart doesn't
// cause re-pushes for already-known alerts.
//
// Cross-replica safe: a Postgres advisory lock serializes ticks across
// the entire fleet so only one replica can run a tick at a time. The
// previous in-process flag was sufficient for single-replica deploys
// but two replicas firing in lockstep would each classify the same
// alert as "new" before either one upserted state, causing duplicate
// push notifications.
//
// Notification dispatch happens AFTER the state-write transaction
// commits — never inside it. If notifications were inside the same
// transaction, a later DB error would roll back state upserts that
// already triggered notifications, and the next cron tick would see the
// same alerts as new and re-fan-out duplicate notifications. Codex
// P1 on PR #532; redone in PR-against-main with the post-commit
// pattern below.

const db = require('../models/db');
const logger = require('./logger');
const { computeDashboardAlerts, DAILY_STANDING_ALERT_IDS } = require('./dashboard-alerts');
const { etDateString } = require('../utils/datetime-et');
const { triggerNotification } = require('./notification-triggers');
const { isBellPolicyEnabled, bellAllowed } = require('./notification-bell-policy');
const { auditBellPolicyMuted } = require('./audit-log');

// Stable advisory-lock key. hashtext() produces an int4 from a string
// so the value is reproducible across replicas without coordination.
// Keep this string fixed; changing it would break cross-replica
// serialization until every replica redeploys.
const ADVISORY_LOCK_KEY = 'dashboard-alerts-cron';

// In-process mutex — fast short-circuit so we don't open a Postgres
// transaction we'd immediately roll back when a slow previous tick is
// still running. The advisory lock below is the cross-replica
// authority; this flag just avoids burning a lock acquisition on a
// known overlap.
let isRunning = false;

// Slow-creep advisory alerts whose count grows by ones all day (every new
// manual-billing customer, every churn-score tick). The generic
// count-grew=escalated rule re-notified on EACH +1 — "Autopay covers X%"
// fired 6× on 2026-07-07 alone. For these ids a count increase only
// re-notifies after the cooldown; the state row still heartbeats every tick,
// and count DROPS/resolution behavior is unchanged. Genuinely urgent alerts
// (payments failed, AR overdue) are deliberately NOT listed.
const COUNT_ESCALATION_COOLDOWN_MS = {
  autopay_coverage_low: 7 * 24 * 60 * 60 * 1000,
  churn_at_risk: 24 * 60 * 60 * 1000,
  at_risk_mrr: 24 * 60 * 60 * 1000,
  customer_duplicates_review: 24 * 60 * 60 * 1000,
};

// Single tick: acquire advisory lock, read+write state inside a
// transaction, COMMIT, then fire notifications. Returns counts.
async function runDashboardAlertsCheck() {
  if (isRunning) {
    logger.info('[dashboard-alerts-cron] previous tick still running on this replica, skipping');
    return { fired: 0, cleared: 0, skipped: true };
  }
  isRunning = true;
  try {
    return await runDashboardAlertsCheckInner();
  } finally {
    isRunning = false;
  }
}

function formatAlertTitle(alert) {
  return alert.label + (alert.amount ? ` ($${Math.round(alert.amount).toLocaleString()})` : '');
}

async function isDashboardAlertPushAllowed() {
  try {
    if (!isBellPolicyEnabled()) return true;
    return await bellAllowed({ category: 'alert', triggerKey: 'dashboard_alert' });
  } catch (err) {
    logger.warn(`[dashboard-alerts-cron] bell policy check failed: ${err.message}; keeping push behavior`);
    return true;
  }
}

function dailyFirstSeenRolledOver(alertId, prev, now) {
  if (!DAILY_STANDING_ALERT_IDS?.has(String(alertId)) || !prev?.first_seen_at) return false;
  return etDateString(new Date(prev.first_seen_at)) !== etDateString(now);
}

async function syncAlertStateRow(trx, { alert, prev, shouldPush, now }) {
  const rolledDaily = dailyFirstSeenRolledOver(alert.id, prev, now);
  if (shouldPush) {
    // Upsert state FIRST. ON CONFLICT ensures a concurrent tick across
    // replicas doesn't duplicate the row. State is committed before any
    // notification fires so a notification failure cannot roll back state.
    const mergePatch = {
      severity: alert.severity,
      current_count: alert.count,
      last_pushed_count: alert.count,
      last_seen_at: now,
      last_pushed_at: now,
      last_label: alert.label,
      ...(rolledDaily ? { first_seen_at: now } : {}),
    };
    await trx('dashboard_alert_state')
      .insert({
        alert_id: alert.id,
        severity: alert.severity,
        current_count: alert.count,
        last_pushed_count: alert.count,
        first_seen_at: prev && !rolledDaily ? prev.first_seen_at : now,
        last_seen_at: now,
        last_pushed_at: now,
        last_label: alert.label,
      })
      .onConflict('alert_id')
      .merge(mergePatch);
    return;
  }
  if (!prev) {
    // Policy-silenced new alert: record state for live overlay incarnation /
    // outage-floor tracking without stamping fake push fields.
    await trx('dashboard_alert_state')
      .insert({
        alert_id: alert.id,
        severity: alert.severity,
        current_count: alert.count,
        last_pushed_count: null,
        first_seen_at: now,
        last_seen_at: now,
        last_pushed_at: null,
        last_label: alert.label,
      })
      .onConflict('alert_id')
      .merge({
        severity: alert.severity,
        current_count: alert.count,
        last_seen_at: now,
        last_label: alert.label,
      });
    return;
  }
  // Existing alert (unchanged, cooled down, or policy-silenced): heartbeat
  // state for dismissal / outage-floor logic without touching last_pushed_*.
  // Daily queues that remained non-empty across midnight reset first_seen_at
  // to today's first observation so their SLA anchor persists across restarts.
  await trx('dashboard_alert_state')
    .where({ alert_id: alert.id })
    .update({
      severity: alert.severity,
      current_count: alert.count,
      last_seen_at: now,
      last_label: alert.label,
      ...(rolledDaily ? { first_seen_at: now } : {}),
    });
}

async function runDashboardAlertsCheckInner() {
  // Compute current alerts OUTSIDE the transaction — read-only and
  // potentially slow (other-DB queries, external lookups). Inside-
  // transaction time should be the minimum needed to hold the lock.
  let current;
  let failedIds = new Set();
  try {
    // fresh: this tick persists new/escalated alert rows keyed on count, so it
    // must see the current state, not the read-path's 30s memo.
    const result = await computeDashboardAlerts({ fresh: true });
    current = result.alerts || [];
    // A generator that emits several alert ids lists them in alertIds.
    failedIds = new Set((result.failures || []).flatMap((f) => f.alertIds || [f.id]));
  } catch (err) {
    logger.error(`[dashboard-alerts-cron] computeDashboardAlerts failed: ${err.message}`);
    return { fired: 0, cleared: 0, error: err.message };
  }

  // Check bell policy before Phase 1 so a policy-silenced dashboard_alert
  // lane still maintains dashboard_alert_state without stamping fake
  // last_pushed_at / last_pushed_count values or firing silenced triggers.
  const pushAllowed = await isDashboardAlertPushAllowed();

  // Phase 1 — atomic state diff + write inside an advisory-locked
  // transaction. Build the list of notifications to fire after commit.
  // Phase 2 below — fire those notifications strictly after commit.
  let fired = 0;
  let cleared = 0;
  const pendingNotifications = [];
  const mutedNotifications = [];
  const now = new Date();

  try {
    await db.transaction(async (trx) => {
      // pg_advisory_xact_lock blocks until the lock is acquired and
      // releases automatically on commit/rollback — no leak risk.
      // Cross-replica: only one tick can hold this lock at a time.
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [ADVISORY_LOCK_KEY]);

      const stateRows = await trx('dashboard_alert_state').select('*');
      const stateById = new Map(stateRows.map((r) => [r.alert_id, r]));
      const currentIds = new Set(current.map((a) => a.id));

      for (const alert of current) {
        const prev = stateById.get(alert.id);
        const isNew = !prev;
        const cooldownMs = COUNT_ESCALATION_COOLDOWN_MS[alert.id] || 0;
        const cooledDown = !prev || !prev.last_pushed_at
          || (now - new Date(prev.last_pushed_at).getTime()) >= cooldownMs;
        const escalated = prev && alert.count > (prev.last_pushed_count || 0) && cooledDown;
        const shouldPush = pushAllowed && (isNew || escalated);

        await syncAlertStateRow(trx, { alert, prev, shouldPush, now });
        if (shouldPush) {
          pendingNotifications.push({ alert });
          fired += 1;
        } else if (!pushAllowed && (isNew || alert.count > (prev.current_count || 0))) {
          // Preserve GATE_ALERT_CATALOG=watch muted-alert telemetry for new
          // or growing alerts without stamping fake last_pushed_* fields or
          // repeating on steady ticks.
          mutedNotifications.push({ alert });
        }
      }

      // Garbage-collect cleared alerts. Dismissals for a resolved
      // alert are harmless to keep around (they'll never match
      // again unless the same alert id re-fires). An id whose read failed
      // this tick was not evaluated, so it is not cleared: keep its row.
      for (const stateRow of stateRows) {
        if (!currentIds.has(stateRow.alert_id) && !failedIds.has(stateRow.alert_id)) {
          await trx('dashboard_alert_state').where({ alert_id: stateRow.alert_id }).del();
          cleared += 1;
        }
      }
    });
  } catch (err) {
    // Transaction (lock + state writes) failed and rolled back. No
    // notifications fired because pendingNotifications dispatch is
    // post-commit. Return the error so the caller can decide whether
    // to retry.
    logger.error(`[dashboard-alerts-cron] state-write transaction failed (no notifications fired): ${err.message}`);
    return { fired: 0, cleared: 0, error: err.message };
  }

  // Phase 2 — POST-COMMIT notifications. State is durable; sending
  // these fire-and-forget. Failures are logged but do not roll back
  // state (which is exactly the bug codex P1 flagged on the original
  // #532). On a transient push failure, the alert's `last_pushed_*`
  // is already updated so the next tick won't re-fire it; the missed
  // notification is logged but not retried (same end-state as the
  // pre-#532 code's swallowed-error pattern).
  for (const { alert } of pendingNotifications) {
    try {
      // alertId + alertCount land in the persisted row's metadata so
      // the bell endpoint can dedupe this row against the live overlay
      // (same alert at same count). Earlier counts stay as escalation
      // history.
      await triggerNotification('dashboard_alert', {
        alertId: alert.id,
        alertCount: alert.count,
        title: formatAlertTitle(alert),
        body: alert.severity === 'critical' ? 'Critical — needs attention now.' : 'Worth a look soon.',
        link: alert.href,
      });
    } catch (err) {
      logger.error(`[dashboard-alerts-cron] post-commit triggerNotification failed for ${alert.id}: ${err.message}`);
    }
  }

  for (const { alert } of mutedNotifications) {
    try {
      await auditBellPolicyMuted({
        category: 'alert',
        triggerKey: 'dashboard_alert',
        title: formatAlertTitle(alert),
      });
    } catch (err) {
      logger.warn(`[dashboard-alerts-cron] muted-alert audit failed for ${alert.id}: ${err?.code || 'error'}`);
    }
  }

  return { fired, cleared, current: current.length, ...(failedIds.size ? { failedIds: [...failedIds] } : {}) };
}

// COUNT_ESCALATION_COOLDOWN_MS is shared with the live bell overlay
// (routes/admin-notifications.js) so a dismissed slow-creep alert doesn't
// re-show on every +1 either — same policy on both surfaces.
module.exports = { runDashboardAlertsCheck, COUNT_ESCALATION_COOLDOWN_MS };
