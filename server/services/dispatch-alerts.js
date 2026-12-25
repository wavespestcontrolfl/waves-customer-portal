/**
 * Sole writer for dispatch_alerts. Inserts a new alert row and emits
 * dispatch:alert to the dispatch:admins room *after* the transaction
 * commits — never before, never inside.
 *
 * Same atomicity + trx-optional + post-commit-emit pattern as
 * services/tech-status.js#upsertTechStatus and
 * services/job-status.js#transitionJobStatus. If the caller passes
 * their own trx, this function uses it for the insert and chains
 * the emit on trx.executionPromise. If no trx is passed, this
 * function creates one, commits, and emits inline.
 *
 * Why not just db.insert + emit? Because future generators will
 * trigger alerts inline with status transitions — e.g.,
 * "transitionJobStatus to 'completed' AND if no photo uploaded,
 * createAlert(missed_photo)". Both writes need to land atomically
 * or neither lands. Taking trx as an optional parameter today
 * means the call site stays clean tomorrow.
 *
 * dispatch:admins is the office room (admin sockets; technician
 * sockets too while GATE_TECH_LOGIN_PRIVACY is off). Customers
 * never join it and never receive alerts — these are dispatcher
 * coordination signals, not customer-facing notifications.
 *
 * No PII boundary equivalent to customer:job_update because the
 * channel is admin-only end-to-end. Generators are still expected
 * to keep payload reasonable (no pricing internals, no chemical
 * lots — those belong on detail-view fetches), but no enforcement
 * lives in this module. The dispatcher UI consuming the channel
 * is the client; payload shape is type-specific.
 *
 * Resolution also lives here. Single-card and bulk clears use
 * dispatch:alert_resolved so the right-pane can clean up cards in
 * real time across multiple connected dispatchers.
 */
const db = require('../models/db');
const { getIo } = require('../sockets');
const logger = require('./logger');

const EVENT = 'dispatch:alert';
const EVENT_RESOLVED = 'dispatch:alert_resolved';
const ROOM = 'dispatch:admins';

const VALID_SEVERITIES = ['info', 'warn', 'critical'];

function enclosingCommitPromise(trx) {
  const rootCommit = require('../utils/trx-commit-promise').commitPromiseOf(trx);
  if (!rootCommit) return null;
  if (trx && trx.parentTransaction && trx.executionPromise) {
    return Promise.all([trx.executionPromise, rootCommit]);
  }
  return rootCommit;
}

/**
 * Create a dispatch alert and broadcast it to dispatch:admins.
 *
 * @param {object} args
 * @param {string} args.type           required, free-form string. No
 *                                      DB-side CHECK — generators add
 *                                      new types as needed; the
 *                                      frontend renders by type with
 *                                      a generic fallback.
 * @param {string} [args.severity]     'info' | 'warn' | 'critical'.
 *                                      Defaults to 'info'. CHECK on
 *                                      the column rejects anything
 *                                      else.
 * @param {string} [args.techId]       optional, technicians.id the
 *                                      alert is scoped to
 * @param {string} [args.jobId]        optional, scheduled_services.id
 *                                      the alert is scoped to
 * @param {object} [args.payload]      optional, type-specific JSONB.
 *                                      Stored as-is; frontend reads
 *                                      per type.
 * @param {object} [args.trx]          optional Knex transaction; same
 *                                      semantics as transitionJobStatus
 *                                      — caller's trx + deferred emit,
 *                                      or owned trx + inline emit.
 * @returns {Promise<object>} the inserted row (id, type, severity,
 *                             tech_id, job_id, payload, created_at,
 *                             resolved_at, resolved_by)
 */
async function createAlert({ type, severity, techId, jobId, payload, trx } = {}) {
  if (!type) {
    throw new Error('createAlert: type is required');
  }
  const sev = severity || 'info';
  if (!VALID_SEVERITIES.includes(sev)) {
    // Pre-flight check matches the CHECK constraint so the caller
    // gets a clean JS error rather than a Postgres error string.
    throw new Error(`createAlert: invalid severity '${sev}' (expected one of ${VALID_SEVERITIES.join(', ')})`);
  }

  async function doWrite(t) {
    const [row] = await t('dispatch_alerts')
      .insert({
        type,
        severity: sev,
        tech_id: techId || null,
        job_id: jobId || null,
        payload: payload ? JSON.stringify(payload) : null,
      })
      .returning(['id', 'type', 'severity', 'tech_id', 'job_id', 'payload', 'created_at', 'resolved_at', 'resolved_by']);
    return row;
  }

  if (trx) {
    const row = await doWrite(trx);
    const commitPromise = enclosingCommitPromise(trx);
    if (commitPromise) {
      commitPromise.then(() => emitAlert(row)).catch(() => {
        // Outer rollback. Caller sees the rejection; we suppress
        // the emit so a phantom alert never reaches dispatch:admins.
      });
    } else {
      logger.warn('[dispatch-alerts] trx.executionPromise missing — emitting inline (test harness?)');
      emitAlert(row);
    }
    return row;
  }

  let captured;
  await db.transaction(async (innerTrx) => {
    captured = await doWrite(innerTrx);
  });
  // trx committed by here.
  emitAlert(captured);
  return captured;
}

async function createAlertOnce({
  type,
  severity,
  techId,
  jobId,
  payload,
  trx,
  existingPayloadSource,
  existingPayloadServiceRecordId,
} = {}) {
  if (!type) {
    throw new Error('createAlertOnce: type is required');
  }
  const sev = severity || 'info';
  if (!VALID_SEVERITIES.includes(sev)) {
    throw new Error(`createAlertOnce: invalid severity '${sev}' (expected one of ${VALID_SEVERITIES.join(', ')})`);
  }

  async function doWrite(t) {
    const rows = await t('dispatch_alerts')
      .insert({
        type,
        severity: sev,
        tech_id: techId || null,
        job_id: jobId || null,
        payload: payload ? JSON.stringify(payload) : null,
      })
      .onConflict()
      .ignore()
      .returning(['id', 'type', 'severity', 'tech_id', 'job_id', 'payload', 'created_at', 'resolved_at', 'resolved_by']);

    if (rows[0]) return { row: rows[0], created: true };

    const existingQuery = t('dispatch_alerts')
      .where({ type, job_id: jobId || null })
      .whereNull('resolved_at');
    if (existingPayloadSource) {
      existingQuery.whereRaw("payload->>'source' = ?", [existingPayloadSource]);
    }
    if (existingPayloadServiceRecordId) {
      existingQuery.whereRaw("payload->>'serviceRecordId' = ?", [String(existingPayloadServiceRecordId)]);
    }
    const existing = await existingQuery
      .orderBy('created_at', 'desc')
      .first('id', 'type', 'severity', 'tech_id', 'job_id', 'payload', 'created_at', 'resolved_at', 'resolved_by');
    return { row: existing || null, created: false };
  }

  if (trx) {
    const result = await doWrite(trx);
    if (result.created && result.row) {
      // Outermost commit, not a savepoint release (same rule resolveAlert follows,
      // codex #3590 r14): a caller may run this insert in a savepoint.
      const commitPromise = enclosingCommitPromise(trx);
      if (commitPromise) {
        commitPromise.then(() => emitAlert(result.row)).catch(() => {
          // Outer rollback. Suppress the emit so no phantom alert reaches dispatch.
        });
      } else {
        logger.warn('[dispatch-alerts] trx.executionPromise missing — emitting inline (test harness?)');
        emitAlert(result.row);
      }
    }
    return result;
  }

  let result;
  await db.transaction(async (innerTrx) => {
    result = await doWrite(innerTrx);
  });
  if (result.created && result.row) emitAlert(result.row);
  return result;
}

function emitAlert(row) {
  const io = getIo();
  if (!io) {
    logger.warn('[dispatch-alerts] io not initialized; skipping broadcast');
    return;
  }
  io.to(ROOM).emit(EVENT, row);
}

async function clearTrackingBells(t, rows) {
  const ids = rows.filter((row) => row?.payload?.source === 'no_show_detector').map((row) => String(row.id));
  if (ids.length) await require('./notification-service')._private.openToCloser(t('notifications').whereIn(t.raw("metadata->>'dispatch_alert_id'"), ids), 'dispatch')
    .update(require('./notification-service')._private.doneColumns({ by: 'dispatch', resolution: 'The dispatch alert was resolved', keepExisting: true, conn: t }));
}

/**
 * Mark an alert resolved and broadcast dispatch:alert_resolved.
 *
 * Idempotent at the DB layer: the UPDATE has `WHERE resolved_at IS NULL`,
 * so a second concurrent resolve from a different dispatcher is a no-op
 * — the second caller gets `null` back and no second broadcast fires.
 * Caller's route layer treats null as "not found OR already resolved"
 * and disambiguates with a follow-up SELECT (see admin-dispatch.js).
 *
 * Same trx-or-not + post-commit emit pattern as createAlert. Future
 * auto-resolve paths (e.g., transitionJobStatus to on_site clearing
 * tech_late alerts for that job) can pass their own trx; this module
 * doesn't emit until the outer trx commits.
 *
 * @param {object} args
 * @param {string} args.id           required, dispatch_alerts.id
 * @param {string} [args.resolvedBy] optional, technicians.id of the
 *                                   actor who resolved. Stored on the
 *                                   row for audit; not in the broadcast
 *                                   payload (other dispatchers don't
 *                                   need it for the cache eviction).
 * @param {object} [args.trx]        optional Knex transaction.
 * @param {boolean} [args.auto]      true when this resolve is a SYSTEM
 *                                   side effect (a status change, a
 *                                   reassignment clearing staleness, a
 *                                   tracking-key supersession) rather
 *                                   than a person explicitly clicking
 *                                   Resolve. Stamps payload.superseded_at
 *                                   on the same write — no-show-
 *                                   detector.js's alreadyHasOpenAlert /
 *                                   recordTrackingNotice dedupe checks
 *                                   read this stamp to tell "the system
 *                                   cleared this, a fresh alert under
 *                                   the same tracking_key may still be
 *                                   warranted" apart from a human's
 *                                   considered dismissal, which must
 *                                   keep blocking recreation (codex P1,
 *                                   pre-push audit on 925e9e977). A
 *                                   non-tracking alert type picks up an
 *                                   inert, unread extra payload key.
 * @returns {Promise<object|null>}   the resolved row, or null if no
 *                                   row matched (already resolved or
 *                                   id doesn't exist).
 */
async function resolveAlert({ id, resolvedBy, trx, auto = false } = {}) {
  if (!id) {
    throw new Error('resolveAlert: id is required');
  }

  async function doWrite(t) {
    const patch = { resolved_at: t.fn.now(), resolved_by: resolvedBy || null };
    if (auto) {
      patch.payload = t.raw("COALESCE(payload, '{}'::jsonb) || jsonb_build_object('superseded_at', ?::text)", [new Date().toISOString()]);
    }
    const rows = await t('dispatch_alerts')
      .where({ id })
      .whereNull('resolved_at')
      .update(patch)
      .returning(['id', 'type', 'severity', 'tech_id', 'job_id', 'payload', 'created_at', 'resolved_at', 'resolved_by']);
    // A MANUAL resolve that lost the race still has the last word on
    // provenance: an automatic write landing just before it stamps
    // superseded_at, the manual update then matches no unresolved row, and
    // the stamp would make no-show-detector's alreadyHasOpenAlert recreate a
    // card the dispatcher explicitly resolved. Clearing it here is the same
    // rule the tech-notification /dismiss route applies (codex P2, PR #4403
    // round 25).
    if (!auto && !rows.length) {
      await t('dispatch_alerts').where({ id }).whereNotNull('resolved_at')
        .whereRaw("payload->>'superseded_at' IS NOT NULL")
        .update({ resolved_by: resolvedBy || null,
          payload: t.raw("COALESCE(payload, '{}'::jsonb) - 'superseded_at'") });
    }
    const row = rows[0] || null;
    await clearTrackingBells(t, row ? [row] : []);
    return row;
  }

  if (trx) {
    const row = await doWrite(trx);
    if (!row) return null;
    // Outermost commit, not a savepoint release (codex #3590 r14).
    const commitPromise = enclosingCommitPromise(trx);
    if (commitPromise) {
      commitPromise.then(() => emitResolved(row)).catch(() => {
        // Outer rollback. Suppress emit so cards don't disappear from
        // dispatcher screens on a write that didn't actually commit.
      });
    } else {
      logger.warn('[dispatch-alerts] trx.executionPromise missing — emitting inline (test harness?)');
      emitResolved(row);
    }
    return row;
  }

  let captured;
  await db.transaction(async (innerTrx) => {
    captured = await doWrite(innerTrx);
  });
  if (!captured) return null;
  emitResolved(captured);
  return captured;
}

// Resolved broadcast payload is intentionally narrow: just the id and
// the audit fields. Cards have already been hydrated with full data
// on the open broadcast — receivers only need to know "drop this id."
function emitResolved(row) {
  const io = getIo();
  if (!io) {
    logger.warn('[dispatch-alerts] io not initialized; skipping resolve broadcast');
    return;
  }
  io.to(ROOM).emit(EVENT_RESOLVED, {
    id: row.id,
    resolved_at: row.resolved_at,
    resolved_by: row.resolved_by,
  });
}

function summarizeResolvedAlerts(rows) {
  const byKey = new Map();
  for (const row of rows || []) {
    const type = row.type || 'unknown';
    const severity = row.severity || 'unknown';
    const key = `${type}\u0000${severity}`;
    const current = byKey.get(key) || { type, severity, count: 0 };
    current.count += 1;
    byKey.set(key, current);
  }
  return Array.from(byKey.values()).sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    if (a.type !== b.type) return a.type.localeCompare(b.type);
    return a.severity.localeCompare(b.severity);
  });
}

/**
 * Mark every currently open action-queue alert resolved.
 *
 * This is the operational "clear current Action Queue" path. Rows are
 * never deleted; resolved_at/resolved_by preserve the audit trail while
 * dispatch:alert_resolved broadcasts remove cards from connected boards.
 *
 * @param {object} args
 * @param {string} [args.resolvedBy] optional technicians.id of actor
 * @param {object} [args.trx] optional Knex transaction
 * @returns {Promise<{resolved: number, counts: Array, alerts: Array}>}
 */
async function resolveAllOpenAlerts({ resolvedBy, trx } = {}) {
  async function doWrite(t) {
    const rows = await t('dispatch_alerts')
      .whereNull('resolved_at')
      // Protected decision cards are never swept away by bulk Clear (P0-8).
      .whereNotIn('type', BULK_CLEAR_PROTECTED_ALERT_TYPES)
      .update({
        resolved_at: t.fn.now(),
        resolved_by: resolvedBy || null,
      })
      .returning(['id', 'type', 'severity', 'tech_id', 'job_id', 'payload', 'created_at', 'resolved_at', 'resolved_by']);
    await clearTrackingBells(t, rows);
    return rows;
  }

  let rows;
  if (trx) {
    rows = await doWrite(trx);
    const commitPromise = enclosingCommitPromise(trx);
    if (commitPromise) {
      commitPromise.then(() => rows.forEach(emitResolved)).catch(() => {
        // Outer rollback. Suppress emits for rows that did not commit.
      });
    } else {
      logger.warn('[dispatch-alerts] trx.executionPromise missing — emitting bulk resolves inline (test harness?)');
      rows.forEach(emitResolved);
    }
  } else {
    await db.transaction(async (innerTrx) => {
      rows = await doWrite(innerTrx);
    });
    rows.forEach(emitResolved);
  }

  return {
    resolved: rows.length,
    counts: summarizeResolvedAlerts(rows),
    alerts: rows,
  };
}

// Statuses where any open OVERDUE-FAMILY alert (tech_late OR
// unassigned_overdue) for the job becomes meaningless and should
// be auto-cleared:
//   - on_site:   tech actually arrived; "running behind" is moot
//   - completed: job finished (with or without a prior on_site step)
//   - cancelled: job is off the route entirely
//   - skipped:   tech intentionally bypassed; not "late" anymore
//
// Excluded:
//   - rescheduled: ambiguous — the row may pick up a new window
//     where a fresh overdue-family alert would fire; auto-clearing
//     the old one risks hiding a still-valid signal. Dispatchers
//     can resolve manually.
//   - en_route:   tech started driving but hasn't arrived; still
//     "late" until on_site. (Doesn't apply to unassigned_overdue
//     since en_route requires a tech, but keeping the semantic
//     consistent across the family.)
const OVERDUE_ALERT_AUTO_RESOLVE_STATUSES = new Set([
  'on_site',
  'completed',
  'cancelled',
  'skipped',
  'no_show',
]);

// Cards that are settled ONLY by dedicated decision buttons on the card itself
// (visit_not_closed_out: "This was a miss" / "Not a miss" / "Done"), never by
// single-card generic Resolve.
const DECISION_ONLY_ALERT_TYPES = Object.freeze([
  'visit_not_closed_out',
]);

// Cards protected from bulk "Clear alerts" (resolveAllOpenAlerts) so clearing
// informational backlog never wipes actionable office work (P0-8). Cards not in
// DECISION_ONLY_ALERT_TYPES (follow_up_needed, tech_out_overflow) still allow
// deliberate single-card dismissal via resolveAlertAsDispatcher.
const BULK_CLEAR_PROTECTED_ALERT_TYPES = Object.freeze([
  'visit_not_closed_out',
  'follow_up_needed',
  'tech_out_overflow',
]);

/**
 * The Action Queue's single-card Resolve, shared by the board's route
 * (PATCH /admin/dispatch/alerts/:id/resolve) and the Intelligence Bar's
 * resolve_dispatch_alert card, so the two can never drift.
 *
 * A decision-only card (a visit not closed out) is settled by its own decision
 * routes; a bare resolve would close it and record nothing, so it is refused.
 * Otherwise resolveAlert runs (resolved_at + resolved_by, the linked tracking
 * bells closed, dispatch:alert_resolved broadcast after commit). Idempotent: a
 * card another dispatcher already resolved comes back as already_resolved with
 * its row, and writes and broadcasts nothing.
 *
 * With a trx the caller owns the transaction (the bar holds the alert row
 * FOR UPDATE in it); the reads here use it too.
 *
 * @returns {Promise<{outcome: 'decision_required'|'resolved'|'already_resolved'|'not_found', alert?: object}>}
 */
async function resolveAlertAsDispatcher({ id, resolvedBy, trx } = {}) {
  const conn = trx || db;
  const target = await conn('dispatch_alerts').where({ id }).first('type', 'resolved_at');
  if (target && !target.resolved_at && DECISION_ONLY_ALERT_TYPES.includes(target.type)) {
    return { outcome: 'decision_required' };
  }
  const row = await resolveAlert({ id, resolvedBy, trx });
  if (row) {
    await require('./dispatch-alert-bell-kinds').closeBellOfAlert(conn, id);
    return { outcome: 'resolved', alert: row };
  }

  const existing = await conn('dispatch_alerts').where({ id }).first();
  if (!existing) return { outcome: 'not_found' };
  return { outcome: 'already_resolved', alert: existing };
}

// Alert types in the "overdue family" — both fire on a slipping
// window, just from different scopes (assigned vs unassigned).
// Same terminal-status set clears both.
const OVERDUE_ALERT_TYPES = ['tech_late', 'unassigned_overdue'];

/**
 * Resolve every open overdue-family alert (tech_late +
 * unassigned_overdue) for a job when the job's new status makes
 * the "running late" signal obsolete. Used by:
 *   1. services/job-status.js#transitionJobStatus — the new
 *      sole-writer pattern (uses caller's trx for atomic resolve).
 *   2. routes/admin-dispatch.js PUT /:serviceId/status — the legacy
 *      direct-UPDATE route still in production. Invokes this helper
 *      with no trx since the legacy route doesn't transact its
 *      writes; resolveAlert owns its own trx scope per alert.
 *
 * Either path: each unresolved row goes through resolveAlert, which
 * handles the dispatch:alert_resolved broadcast (deferred on commit
 * if a trx is passed, inline otherwise) and the partial-unique-index
 * 23505 race protection.
 *
 * No-op for any toStatus not in OVERDUE_ALERT_AUTO_RESOLVE_STATUSES,
 * which makes it safe to call unconditionally on every status write.
 *
 * auto: true on every resolveAlert call here — a status transition
 * (including the arrival/on_site case) is a system side effect, never a
 * person acknowledging the alert card itself, so a wrong status reversed
 * later under the same promise + technician must still be able to raise
 * a fresh alert (codex P1, pre-push audit on 925e9e977).
 *
 * @returns {Promise<{resolved: number}>}
 */
async function autoResolveOverdueAlertsForJob({ jobId, resolvedBy, trx, toStatus } = {}) {
  if (!jobId || !OVERDUE_ALERT_AUTO_RESOLVE_STATUSES.has(toStatus)) {
    return { resolved: 0 };
  }
  const t = trx || db;
  const openAlerts = await t('dispatch_alerts')
    .whereIn('type', OVERDUE_ALERT_TYPES)
    .where({ job_id: jobId })
    .whereNull('resolved_at')
    .select('id');
  let resolved = 0;
  for (const { id } of openAlerts) {
    const row = await resolveAlert({ id, resolvedBy, trx, auto: true });
    if (row) resolved += 1;
  }
  return { resolved };
}

/**
 * Resolve a job's open unassigned_overdue alerts once it gains a technician:
 * "unassigned" is stale. Called inside the assignment's own transaction by
 * every writer that gives an unassigned visit a technician
 * (dispatch-assignment.js assignDispatchJob, the rebooker's single-row move).
 *
 * auto: true — assigning a tech is not the dispatcher acknowledging THIS
 * alert, it's a side effect that makes "unassigned" stale. If the visit is
 * later unassigned again under the same promise, a fresh unassigned_overdue
 * alert must still be raisable under the same tracking_key (codex P1,
 * pre-push audit on 925e9e977).
 */
async function autoResolveUnassignedAlertsForJob({ jobId, resolvedBy, trx } = {}) {
  const openAlerts = await (trx || db)('dispatch_alerts')
    .where({ type: 'unassigned_overdue', job_id: jobId })
    .whereNull('resolved_at')
    .select('id');
  for (const { id } of openAlerts) {
    await resolveAlert({ id, resolvedBy, trx, auto: true });
  }
}

const CUSTOMER_ARRIVAL_WINDOW_MS = 120 * 60 * 1000;

function parseEtClockMs(targetDay, value, parseETDateTime) {
  const hm = String(value || '').trim().slice(0, 5);
  if (!/^\d{2}:\d{2}$/.test(hm)) return null;
  const d = parseETDateTime(`${targetDay}T${hm}`);
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d.getTime() : null;
}

function isRescheduledToFuture({ newDate, newWindowStart, newWindowEnd, now = new Date() } = {}) {
  const { dateOnlyString } = require('../utils/date-only');
  const { etDateString, parseETDateTime } = require('../utils/datetime-et');
  const targetDay = dateOnlyString(newDate);
  if (!targetDay) return false;
  const todayET = etDateString(now);
  if (targetDay > todayET) return true;
  if (targetDay < todayET) return false;
  const startMs = parseEtClockMs(targetDay, newWindowStart, parseETDateTime);
  const endMs = parseEtClockMs(targetDay, newWindowEnd, parseETDateTime);
  const dueMs = Math.max(startMs != null ? startMs + CUSTOMER_ARRIVAL_WINDOW_MS : -Infinity, endMs ?? -Infinity);
  return Number.isFinite(dueMs) && dueMs > now.getTime();
}

const shouldIncludeNoShow = ({ includeNoShow, resolvedBy, initiatedBy }) => (
  includeNoShow !== undefined ? Boolean(includeNoShow) : (Boolean(resolvedBy) || initiatedBy === 'admin')
);

// Resolve open overdue alerts (tech_late + unassigned_overdue) when a visit moves to a future
// date or future window today (owner ruling 2026-12-06; admin no_show_detector parity 2026-12-15).
// Automated/system moves keep excluding promise-based no_show_detector rows so uncommunicated
// internal moves never hide a missed customer promise. Explicit human admin reschedules
// (resolvedBy set, initiatedBy === 'admin', or includeNoShow: true) also resolve no_show_detector
// rows with auto: false (human action), clearing both dispatch_alerts and the linked admin bell
// without letting the detector recreate the old window's alert. Runs inside a savepoint so a
// missing table or DB error never aborts the caller's move.
async function autoResolveOverdueAlertsForReschedule({
  jobId, newDate, newWindowStart, newWindowEnd, resolvedBy, initiatedBy, includeNoShow, arrivedAt, completedAt, trx, now = new Date(),
} = {}) {
  if (!jobId || arrivedAt || completedAt || !isRescheduledToFuture({ newDate, newWindowStart, newWindowEnd, now })) return { resolved: 0 };
  const includeNoShowAlerts = shouldIncludeNoShow({ includeNoShow, resolvedBy, initiatedBy });
  try {
    let resolved = 0;
    await (trx || db).transaction(async (sp) => {
      const query = sp('dispatch_alerts')
        .whereIn('type', OVERDUE_ALERT_TYPES).where({ job_id: jobId }).whereNull('resolved_at');
      if (!includeNoShowAlerts) query.whereRaw("COALESCE(payload->>'source', '') <> 'no_show_detector'");
      const openAlerts = await query.select('id', 'payload');
      for (const alert of openAlerts) {
        const isNoShow = alert.payload?.source === 'no_show_detector';
        if (await resolveAlert({ id: alert.id, resolvedBy, trx: sp, auto: !isNoShow })) resolved += 1;
      }
    });
    return { resolved };
  } catch (err) {
    logger.warn(`[dispatch-alerts] reschedule overdue auto-resolve skipped for ${jobId}: ${err.message}`);
    return { resolved: 0 };
  }
}

async function autoResolveOverdueAlertsForReschedules({ moves = [], resolvedBy, initiatedBy, includeNoShow, skipJobIds = null, trx, now = new Date() } = {}) {
  const { slotChanged } = require('./not-closed-out');
  const slotOf = (r) => ({ date: r?.scheduled_date, start: r?.window_start, end: r?.window_end });
  let resolved = 0;
  for (const move of moves) {
    if (!move || (skipJobIds && skipJobIds.has(String(move.id)))) continue;
    if (move.before && !slotChanged(slotOf(move.before), slotOf(move.after))) continue;
    const after = move.after || {};
    const out = await autoResolveOverdueAlertsForReschedule({
      jobId: move.id, newDate: after.scheduled_date, newWindowStart: after.window_start, newWindowEnd: after.window_end,
      resolvedBy, initiatedBy, includeNoShow, arrivedAt: move.before?.arrived_at, completedAt: move.before?.completed_at, trx, now,
    });
    resolved += out.resolved;
  }
  return { resolved };
}

module.exports = {
  emitAlert,
  createAlert,
  createAlertOnce,
  resolveAlert,
  resolveAlertAsDispatcher,
  resolveAllOpenAlerts,
  autoResolveOverdueAlertsForJob,
  autoResolveOverdueAlertsForReschedule,
  autoResolveOverdueAlertsForReschedules,
  autoResolveUnassignedAlertsForJob,
  isRescheduledToFuture,
  OVERDUE_ALERT_AUTO_RESOLVE_STATUSES,
  OVERDUE_ALERT_TYPES,
  DECISION_ONLY_ALERT_TYPES,
  BULK_CLEAR_PROTECTED_ALERT_TYPES,
  EVENT,
  EVENT_RESOLVED,
  ROOM,
  VALID_SEVERITIES,
};
