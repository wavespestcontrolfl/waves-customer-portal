const crypto = require('crypto');
const db = require('../models/db');
const logger = require('./logger');

// Marker-bound proof that a completion SMS provider attempt was definitely
// rejected, embedded in the attempt error by complete-scheduled-service and
// read back here so a release cannot drop it. One authority for the prefix.
const COMPLETION_SMS_DEFINITE_REJECTION_PREFIX = '[completion_sms_definite_rejection marker=';

// A pending attempt that hasn't transitioned to succeeded/failed within
// this window is treated as orphaned (caller process crashed between
// INSERT and markSucceeded/markFailed). Without a reclaim path, the
// partial unique index would block every retry forever and the service
// would be stuck "completion_pending." 10 min is comfortably longer
// than any normal completion (sub-second) plus webhook retries.
const STALE_PENDING_MS = 10 * 60 * 1000;
const STALE_SIDE_EFFECTS_MS = 10 * 60 * 1000;

function isUniqueViolation(err) {
  return err?.code === '23505';
}

// Timer-vs-operator classification for timeOnSite — the SINGLE rule shared
// by the completion route's intake gate (liveTimeOnSitePlan) and the MODE
// hash below (codex P2 #3152 round 14: the two disagreeing let an admin's
// string-form "45" be adjusted by the route but excluded from the hash, so
// a same-key retry could flip it to "60" past the idempotency check).
// Genuine panel-timer strings are the ONLY shapes that read as timer noise:
// "M:SS" below an hour, "H:MM:SS" above (elapsedSince's exact output).
// Everything else non-empty — numbers, bare "45", "45 min", numbery arrays
// — is a consequential operator statement.
const TIMER_ELAPSED_STRING = /^\d+:\d{2}(?::\d{2})?$/;

function isOperatorTimeOnSite(value) {
  if (value == null || value === '') return false;
  if (typeof value === 'number') return true;
  if (typeof value === 'string') return !TIMER_ELAPSED_STRING.test(value.trim());
  return true;
}

// Two-segment request hash: `<core>:<mode>` (Codex P1, PR #2897 fix round
// 10 — narrowing the fix-round-6 exclusion).
//
// completionTelemetry carries per-attempt timestamps (submitClickedAt) —
// including it anywhere would make every legitimate retry an
// idempotency_key_mismatch for typed completions. idempotencyKey is the
// key itself.
//
// `backfill` and `timeOnSite` are completion-MODE fields with a split
// authority story:
//  - PRE-commit (pending/failed/succeeded same-key retries) the BODY is the
//    only truth there is, and both fields are consequential — `backfill`
//    flips the loud↔quiet contract (customer sends, charges, dating) and
//    `timeOnSite` feeds the persisted duration and costed labor. Round 6
//    stripped `backfill` (and, earlier, `timeOnSite`) from EVERY hash, so a
//    same-key retry after a PRE-commit failure could flip them while
//    passing the idempotency check. They now hash into the MODE segment,
//    and the pre-commit comparison sites match on the FULL composite.
//    `timeOnSite` binds only when it is an operator statement: under
//    backfill (Codex P2, fix round 13), and — since the live admin
//    override — whenever the body carries a NUMBER (typed minutes are
//    stable and consequential in either mode). A NORMAL completion posts
//    the panel's auto-elapsed timer as a STRING, ticking every second, so
//    hashing it turned any transient pre-commit failure into
//    idempotency_key_mismatch on the very next tick instead of a retry.
//    String elapsed keeps the pre-round-10 exclusion; its duration is
//    recomputed server-side from lifecycle stamps anyway.
//  - POST-commit (a committed service record exists) the frozen
//    structured_notes are authoritative for both — admin-dispatch re-derives
//    mode and duration from the record on resume and the body has no vote —
//    so a crash-resumed retry that legally disagrees (flagless fresh panel
//    mount, auto-elapsed timer) must NOT strand the committed completion on
//    completion_resume_payload_mismatch. claimSideEffectsRun (the only
//    committed-record claim) therefore matches on the CORE segment alone.
//
// Legacy rows: attempts stored before this round carry a single-segment
// hash whose projection equals today's CORE exactly (the old exclusion
// set). Both matchers treat a separator-free stored hash as core-only, so
// in-flight attempts across the deploy keep matching.
function completionRequestHashSegments(body) {
  // reportReconcileConfirmed controls only the PRE-claim reconciliation
  // prompt: a same-key retry that first meets the prompt and then confirms
  // must replay/resume the original attempt, not strand it on a payload
  // mismatch — so the bit is excluded from both segments, like
  // idempotencyKey and completionTelemetry (codex P1 on the reconciliation
  // round). promiseMarksConfirmed is the same kind of bit: an office edit
  // between a failed claimed attempt and its retry can raise the promise
  // check's prompt only on the retry, and its confirmation must resume that
  // attempt (Codex #5516).
  const {
    idempotencyKey, timeOnSite, completionTelemetry, backfill,
    reportReconcileConfirmed, promiseMarksConfirmed, ...stableBody
  } = body || {};
  const { skipCardCharge, ...coreStableBody } = stableBody;
  const core = crypto.createHash('sha256')
    .update(JSON.stringify(sortObjectKeys(coreStableBody)))
    .digest('hex');
  // Normalized so an omitted flag and an explicit false (same intent) hash
  // identically, and undefined/null duration unify; a non-backfill body's
  // TIMER-string duration is noise and never enters the hash, while every
  // operator statement — numbers AND non-timer strings, the exact rule the
  // route's intake gate applies — binds in any mode (see above; codex P2
  // #3152 round 14). Operator strings are canonicalized via String() so
  // "45" and a later " 45 " still compare by content.
  // `skipCardCharge` sits in the MODE segment alongside `backfill`: pre-commit
  // same-key retries cannot flip it, while post-commit resumes honor the
  // committed `structured_notes.cardChargeSkippedAtCloseout` even if retried
  // without the flag (owner 2026-12-19, Fable 5.2 advised).
  const normalizedSkipCardCharge = typeof skipCardCharge === 'string' && skipCardCharge.trim()
    ? skipCardCharge.trim().toLowerCase()
    : null;
  const mode = crypto.createHash('sha256')
    .update(JSON.stringify(sortObjectKeys({
      backfill: backfill === true,
      timeOnSite: backfill === true || isOperatorTimeOnSite(timeOnSite)
        ? (timeOnSite == null ? null : (typeof timeOnSite === 'number' ? timeOnSite : String(timeOnSite).trim()))
        : null,
      ...(normalizedSkipCardCharge ? { skipCardCharge: normalizedSkipCardCharge } : {}),
    })))
    .digest('hex');
  return { core, mode };
}

// A packet member hashes the projection its packet snapshot persists: photo
// bytes upload once in the record phase and are deleted from the saved form,
// so the effects resume can only ever present the metadata. Hashing the bytes
// would strand every photo-bearing packet on completion_resume_payload_mismatch.
function withoutPhotoBytes(body) {
  const projected = structuredClone(body || {});
  if (projected.gaugePhoto && typeof projected.gaugePhoto === 'object') delete projected.gaugePhoto.data;
  if (Array.isArray(projected.completionPhotos)) {
    for (const photo of projected.completionPhotos) {
      if (photo && typeof photo === 'object') delete photo.data;
    }
  }
  return projected;
}

function hashCompletionRequest(body) {
  const { core, mode } = completionRequestHashSegments(body);
  return `${core}:${mode}`;
}

function coreHashSegment(hash) {
  return String(hash || '').split(':')[0];
}

// PRE-commit sites (pending / failed / succeeded-replay): the full
// composite must match — a same-key retry may not flip the completion mode
// or the typed duration. Null/absent on either side keeps the existing
// tolerant behavior (legacy rows without a stored hash never 409 on it).
function requestHashMatches(storedHash, incomingHash) {
  if (!storedHash || !incomingHash) return true;
  if (!String(storedHash).includes(':')) {
    return storedHash === coreHashSegment(incomingHash);
  }
  return storedHash === incomingHash;
}

// POST-commit resume (claimSideEffectsRun): the committed record's frozen
// structured_notes own the mode fields — only the CORE payload must agree.
function resumeHashMatches(storedHash, incomingHash) {
  if (!storedHash || !incomingHash) return true;
  return coreHashSegment(storedHash) === coreHashSegment(incomingHash);
}

function sortObjectKeys(value) {
  if (Array.isArray(value)) return value.map(sortObjectKeys);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  return Object.keys(value).sort().reduce((acc, key) => {
    acc[key] = sortObjectKeys(value[key]);
    return acc;
  }, {});
}

function sideEffectsRunningPayload() {
  return {
    action: 'conflict',
    status: 409,
    payload: {
      error: 'Completion side effects are still running for this service.',
      code: 'completion_side_effects_running',
    },
  };
}

async function claimSideEffectsRun(row, requestHash, knex = db) {
  if (!row?.service_record_id) return null;
  // Core-only match: the committed record exists (service_record_id), so
  // the frozen structured_notes are authoritative for backfill/timeOnSite
  // and the retry body legally disagrees on them (see the hash contract
  // above). Everything else in the payload must still match.
  if (!resumeHashMatches(row.request_hash, requestHash)) {
    return {
      action: 'conflict',
      status: 409,
      payload: {
        error: 'Service completion has committed with a different completion payload.',
        code: 'completion_resume_payload_mismatch',
        serviceRecordId: row.service_record_id,
      },
    };
  }

  const staleCutoff = new Date(Date.now() - STALE_SIDE_EFFECTS_MS);
  if (row.status === 'side_effects_running' && new Date(row.updated_at) >= staleCutoff) {
    return sideEffectsRunningPayload();
  }

  let query = knex('service_completion_attempts')
    .where({ id: row.id, status: row.status });
  if (row.status === 'side_effects_running') {
    query = query.andWhere('updated_at', '<', staleCutoff);
  }
  const [claimed] = await query.update({
    status: 'side_effects_running',
    updated_at: new Date(),
  }).returning('*');

  if (!claimed) return sideEffectsRunningPayload();
  return {
    action: 'resume',
    attempt: claimed,
    serviceRecordId: claimed.service_record_id,
    // The earlier run ENDED and handed the attempt back (side_effects_pending)
    // — as opposed to a stale side_effects_running row reclaimed after the
    // window, whose original request may still be mid-flight. Route-side
    // in-flight guards (the completion SMS 'sending' marker) are stale by
    // definition on a released resume.
    releasedForResume: row.status === 'side_effects_pending',
  };
}

// Whether this service already has an attempt under this key. The pre-claim
// prompts answer before any claim, so a recorded attempt's request already got
// past them, and a same-key retry is that same request (Codex #5538: a retry
// that newly met the edit heads-up would have to carry reportRulesConfirmed,
// a different request than the attempt it resumes).
async function hasCompletionAttemptForKey(serviceId, idempotencyKey, knex = db) {
  const key = String(idempotencyKey || '').trim().slice(0, 120);
  if (!key) return false;
  const attempt = await knex('service_completion_attempts')
    .where({ service_id: serviceId, idempotency_key: key })
    .first();
  return Boolean(attempt);
}

// True when committed evidence exists for the service — a succeeded or
// side-effects-phase attempt, or a service record. The reconciliation
// prompt must never intercept a retry of an already-committed completion
// (codex P1 on the reconciliation rounds): the frozen snapshot exists, a
// confirm cannot change it, and the retry needs to reach replay/resume untouched.
async function hasCommittedCompletionAttempt(serviceId, knex = db) {
  const attempt = await knex('service_completion_attempts')
    .where({ service_id: serviceId })
    .whereIn('status', ['succeeded', 'side_effects_pending', 'side_effects_running'])
    .first();
  if (attempt) return true;
  const record = await knex('service_records')
    .where({ scheduled_service_id: serviceId })
    .first();
  return Boolean(record);
}

// Whether a completion for any visit of this customer has COMMITTED its record
// and not yet finished its billing step: the attempt row the completing
// transaction itself moves to side_effects_running (side_effects_pending for a
// grouped closeout) together with the visit's completed status, and that
// markCompletionAttemptSucceeded (or a release for resume) leaves. This is the
// durable "billing is not settled" mark: until it clears, the process that
// committed the record still holds the billing type it read at entry, so a
// billing-type edit landing now would not reach it (the visit is completed, so
// no visit-based check sees it either). It carries NO age window: claimSideEffectsRun
// resumes a pending row at any age and reclaims a stale running row, both with the frozen
// required amount, so an unfinished attempt fences until it is finished or released (an
// abandoned one blocks a billing edit, by design: a money edit fails closed). Writers that
// hold the customer row FOR UPDATE (the Intelligence Bar
// billing-type commit) cannot race the transition into this state: the
// completing transaction holds the customer FOR SHARE from before its first
// write to its commit.
async function customerCompletionInFlightState(customerId, knex = db) {
  // No age window, for either state (fail closed, owner/coordinator ruling): claimSideEffectsRun
  // accepts a `side_effects_pending` row at any age and reclaims a stale `side_effects_running`
  // row, and both resume with the frozen required amount. So an unfinished attempt of either
  // kind can still mint the old invoice after an edit; it fences until it is finished or released.
  const rows = await knex('service_completion_attempts as a')
    .join('scheduled_services as s', 's.id', 'a.service_id')
    .where('s.customer_id', customerId)
    .whereIn('a.status', ['side_effects_running', 'side_effects_pending'])
    .select('a.status');
  if (rows.some((r) => r.status === 'side_effects_pending')) return 'pending';
  return rows.length ? 'running' : null;
}

async function customerHasCompletionInFlight(customerId, knex = db) {
  return Boolean(await customerCompletionInFlightState(customerId, knex));
}

// Read-only status for the panel's lightweight side-effects poll (codex P1
// #3187 r11): reports where the service's completion stands so the client
// re-POSTs the media-bearing completion body only to claim/resume, never as
// a poll. Mirrors claimCompletionAttempt's precedence (a succeeded attempt
// outranks whatever row is latest) and replays the stored response ONLY for
// the same idempotency key — contract parity with the POST replay guard.
// States: running (keep polling) · resumable (one full re-POST) ·
// succeeded (same key, response attached) · succeeded_other_key ·
// completed_no_attempt (record without attempt rows) · failed · none.
async function completionStatusForService({ serviceId, idempotencyKey }, knex = db) {
  const succeeded = await knex('service_completion_attempts')
    .where({ service_id: serviceId, status: 'succeeded' })
    .orderBy('updated_at', 'desc')
    .first();
  if (succeeded) {
    if (idempotencyKey && succeeded.idempotency_key === idempotencyKey && succeeded.response) {
      return {
        state: 'succeeded',
        serviceRecordId: succeeded.service_record_id || null,
        response: { ...succeeded.response, replayed: true },
      };
    }
    return { state: 'succeeded_other_key', serviceRecordId: succeeded.service_record_id || null };
  }
  const attempt = await knex('service_completion_attempts')
    .where({ service_id: serviceId })
    .orderBy('updated_at', 'desc')
    .first();
  if (!attempt) {
    const record = await knex('service_records')
      .where({ scheduled_service_id: serviceId })
      .orderBy('created_at', 'desc')
      .first();
    return record
      ? { state: 'completed_no_attempt', serviceRecordId: record.id }
      : { state: 'none' };
  }
  if (attempt.status === 'side_effects_pending') return { state: 'resumable' };
  if (attempt.status === 'side_effects_running') {
    const stale = new Date(attempt.updated_at) < new Date(Date.now() - STALE_SIDE_EFFECTS_MS);
    return { state: stale ? 'resumable' : 'running' };
  }
  if (attempt.status === 'pending') {
    const stale = new Date(attempt.updated_at) < new Date(Date.now() - STALE_PENDING_MS);
    return { state: stale ? 'resumable' : 'running' };
  }
  if (attempt.status === 'failed') return { state: 'failed', error: attempt.error || null };
  return { state: 'running' };
}

/**
 * INSERT the pending attempt. On a transaction the insert runs inside a
 * SAVEPOINT (codex #3590 r13): the unique-violation recovery below issues
 * follow-up queries, which a failed statement would otherwise poison
 * (25P02). On the root connection (autocommit) it is a plain insert.
 */
const SERVICE_COMPLETION_PENDING_CONFLICT = {
  action: 'conflict',
  status: 409,
  payload: {
    error: 'Completion already pending for this service.',
    code: 'service_completion_pending',
  },
};

async function insertPendingAttemptOrConflict(knex, values) {
  try {
    const [row] = await insertPendingAttempt(knex, values);
    return { action: 'proceed', attempt: row };
  } catch (retryErr) {
    if (!isUniqueViolation(retryErr)) throw retryErr;
    return SERVICE_COMPLETION_PENDING_CONFLICT;
  }
}

async function retryFailedAttemptOrConflict(knex, existingId, requestHash) {
  const doUpdate = (k) => k('service_completion_attempts')
    .where({ id: existingId, status: 'failed' })
    .update({
      status: 'pending',
      request_hash: requestHash,
      response: null,
      error: null,
      updated_at: new Date(),
    })
    .returning('*');
  let row;
  try {
    // Isolate in a SAVEPOINT when inside a caller transaction (mirrors
    // insertPendingAttempt) so a PostgreSQL 23505 on the partial pending unique
    // index never aborts the surrounding transaction (25P02).
    const rows = (knex && knex.isTransaction && typeof knex.transaction === 'function')
      ? await knex.transaction((sp) => doUpdate(sp))
      : await doUpdate(knex);
    [row] = rows;
  } catch (retryErr) {
    if (!isUniqueViolation(retryErr)) throw retryErr;
    return SERVICE_COMPLETION_PENDING_CONFLICT;
  }
  if (!row) {
    return {
      action: 'conflict',
      status: 409,
      payload: {
        error: 'Completion already pending.',
        code: 'completion_pending',
      },
    };
  }
  return { action: 'proceed', attempt: row };
}

async function insertPendingAttempt(knex, values) {
  // Explicitly stamp a JS Date (millisecond precision) instead of relying on
  // PostgreSQL CURRENT_TIMESTAMP (microsecond precision). Otherwise the Date
  // returned by pg truncates sub-millisecond digits and markCompletionAttemptFailed's
  // updated_at CAS predicate would match zero rows on fresh claims.
  const rowValues = { updated_at: new Date(), ...values };
  const doInsert = (k) => k('service_completion_attempts').insert(rowValues).returning('*');
  if (knex && knex.isTransaction && typeof knex.transaction === 'function') {
    return knex.transaction((sp) => doInsert(sp));
  }
  return doInsert(knex);
}

async function claimCompletionAttempt({ serviceId, idempotencyKey, requestHash }, knex = db) {
  // Per-service terminal-state guard. The unique index on
  // (service_id, idempotency_key) plus the partial pending-only
  // index don't prevent a NEW attempt under a fresh key for an
  // already-succeeded service. Panel mounts generate a fresh key
  // each time, so a lost response followed by reload would let
  // /complete re-run and create a duplicate service_record /
  // invoice / SMS — money-correctness bug.
  //
  // Guard: if any prior attempt for this service has succeeded,
  // replay (same key) or 409 (different key) — never insert a new
  // pending row.
  const priorSuccess = await knex('service_completion_attempts')
    .where({ service_id: serviceId, status: 'succeeded' })
    .orderBy('updated_at', 'desc')
    .first();
  if (priorSuccess) {
    if (priorSuccess.idempotency_key === idempotencyKey && priorSuccess.response) {
      // Same client retry after success — replay stored response. Full-hash
      // strict (mode fields included): the mismatch permit lives ONLY in
      // claimSideEffectsRun; a replay never re-runs anything, so strictness
      // costs nothing and keeps one rule for every non-resume site.
      if (!requestHashMatches(priorSuccess.request_hash, requestHash)) {
        return {
          action: 'conflict',
          status: 409,
          payload: {
            error: 'Idempotency key reused with a different completion payload.',
            code: 'idempotency_key_mismatch',
          },
        };
      }
      return { action: 'replay', payload: { ...priorSuccess.response, replayed: true } };
    }
    // Different idempotency key for an already-completed service —
    // refuse to run side effects again.
    return {
      action: 'conflict',
      status: 409,
      payload: {
        error: 'Service has already been completed.',
        code: 'service_already_completed',
        serviceRecordId: priorSuccess.service_record_id || null,
        invoiceId: priorSuccess.invoice_id || null,
      },
    };
  }

  const resumable = await knex('service_completion_attempts')
    .where({ service_id: serviceId })
    .whereIn('status', ['side_effects_pending', 'side_effects_running'])
    .orderBy('updated_at', 'desc')
    .first();
  if (resumable?.service_record_id) {
    return claimSideEffectsRun(resumable, requestHash, knex);
  }

  const completedRecord = await knex('service_records')
    .where({ scheduled_service_id: serviceId })
    .orderBy('created_at', 'desc')
    .first();
  if (completedRecord) {
    return {
      action: 'conflict',
      status: 409,
      payload: {
        error: 'Service has already been completed.',
        code: 'service_already_completed',
        serviceRecordId: completedRecord.id,
      },
    };
  }

  // Global snapshot-bypass guard. Without this check, the per-state
  // (same-key / failed) snapshot guards below only cover the same-
  // idempotency-key retry path. A panel reload generates a FRESH key
  // — falling through every same-key guard and landing here. Without
  // this check the fresh-key INSERT would succeed, the route would
  // re-resolve against a possibly-newer protocol_template, and the
  // original snapshot (written by an earlier failed attempt under a
  // different key) would be orphaned. Audit invariant breaks.
  //
  // Any prior non-succeeded attempt for this service that already
  // persisted a snapshot owns the resume — no fresh attempt may take
  // its place. PR #2's resume handler will key off this row's
  // attemptId and resolved_completion_snapshot.
  const priorSnapshotAttempt = await knex('service_completion_attempts')
    .where({ service_id: serviceId })
    .whereNot('status', 'succeeded')
    .whereNotNull('snapshot_written_at')
    .orderBy('updated_at', 'desc')
    .first();
  if (priorSnapshotAttempt) {
    return {
      action: 'conflict',
      status: 409,
      payload: {
        error: 'Service has a prior non-succeeded completion attempt with a persisted resolved snapshot; snapshot resume will be wired in PR #2.',
        code: 'completion_snapshot_resume_not_yet_supported',
        attemptId: priorSnapshotAttempt.id,
        snapshotHash: priorSnapshotAttempt.resolved_completion_snapshot_hash || null,
      },
    };
  }

  try {
    const [row] = await insertPendingAttempt(knex, {
      service_id: serviceId,
      idempotency_key: idempotencyKey,
      status: 'pending',
      request_hash: requestHash,
    });
    return { action: 'proceed', attempt: row };
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;

    const existing = await knex('service_completion_attempts')
      .where({ service_id: serviceId, idempotency_key: idempotencyKey })
      .first();

    if (!existing) {
      // No row by (service_id, idempotency_key) — the partial unique
      // index on (service_id) WHERE status='pending' must have fired,
      // meaning a different-key attempt is already pending. Before
      // returning 409, check whether that pending row is orphaned
      // (caller crashed mid-completion). If so, mark it failed and
      // retry the original insert so this caller can proceed.
      const stalePending = await knex('service_completion_attempts')
        .where({ service_id: serviceId, status: 'pending' })
        .andWhere('updated_at', '<', new Date(Date.now() - STALE_PENDING_MS))
        .first();

      if (stalePending) {
        // Defense in depth: even with the in-trx markSucceeded in
        // admin-dispatch, an out-of-band path (admin tooling, a future
        // route) could leave a pending attempt while the dispatch
        // service_record is already committed. Reclaiming + re-running
        // /complete in that case would duplicate everything. Check
        // service_records first; if the service is already completed,
        // 409 instead of reclaiming.
        const completedRecord = await knex('service_records')
          .where({ scheduled_service_id: serviceId })
          .orderBy('created_at', 'desc')
          .first();
        if (completedRecord) {
          return {
            action: 'conflict',
            status: 409,
            payload: {
              error: 'Service has already been completed.',
              code: 'service_already_completed',
              serviceRecordId: completedRecord.id,
            },
          };
        }

        // (Snapshot-bearing stale rows are caught earlier by the
        // global priorSnapshotAttempt check before INSERT is even
        // attempted. By the time we reach this catch block,
        // stalePending.snapshot_written_at is guaranteed NULL.)

        const [reclaimed] = await knex('service_completion_attempts')
          .where({ id: stalePending.id, status: 'pending' })
          .update({
            status: 'failed',
            error: 'Reclaimed: pending attempt exceeded stale threshold (caller likely crashed)',
            updated_at: new Date(),
          })
          .returning('*');
        if (reclaimed) {
          logger.warn(
            `[completion-attempts] reclaimed stale pending attempt ${reclaimed.id} for service ${serviceId} (key ${reclaimed.idempotency_key})`
          );
          // Pending row is now failed — partial unique index is clear.
          // Retry the original insert under this caller's key. Another
          // concurrent caller may have claimed the slot between the reclaim
          // update and this insert — turn that 23505 into a clean 409.
          return insertPendingAttemptOrConflict(knex, {
            service_id: serviceId,
            idempotency_key: idempotencyKey,
            status: 'pending',
            request_hash: requestHash,
          });
        }
        // Lost the reclaim race to another retry — fall through.
      }

      return {
        action: 'conflict',
        status: 409,
        payload: {
          error: 'Completion already pending for this service.',
          code: 'service_completion_pending',
        },
      };
    }

    // Strict idempotency: if the prior attempt under this key has a
    // recorded request_hash and the new payload doesn't match it, the
    // client is reusing the key with different data. Reject before
    // replaying a stale response or rerunning under a different body.
    // FULL composite (mode segment included): these are the PRE-commit
    // states — no committed record exists, the body is the only truth, and
    // a retry that flips `backfill`/`timeOnSite` after a pre-commit failure
    // would re-run the completion under a different loud/quiet + duration
    // contract while passing the check (Codex P1, fix round 10). The
    // committed-resume states route through claimSideEffectsRun above,
    // which permits exactly that mode disagreement.
    const hashMismatch = !requestHashMatches(existing.request_hash, requestHash);

    if (existing.status === 'succeeded' && existing.response) {
      if (hashMismatch) {
        return {
          action: 'conflict',
          status: 409,
          payload: {
            error: 'Idempotency key reused with a different completion payload.',
            code: 'idempotency_key_mismatch',
          },
        };
      }
      return { action: 'replay', payload: { ...existing.response, replayed: true } };
    }

    if ((existing.status === 'side_effects_pending' || existing.status === 'side_effects_running') && existing.service_record_id) {
      return claimSideEffectsRun(existing, requestHash, knex);
    }

    if (existing.status === 'pending') {
      if (hashMismatch) {
        return {
          action: 'conflict',
          status: 409,
          payload: {
            error: 'Idempotency key reused with a different completion payload.',
            code: 'idempotency_key_mismatch',
          },
        };
      }

      // (Snapshot-bearing same-key rows are caught by the global
      // priorSnapshotAttempt check before the INSERT is attempted,
      // so existing.snapshot_written_at is guaranteed NULL here.)

      const staleCutoff = new Date(Date.now() - STALE_PENDING_MS);
      if (new Date(existing.updated_at) < staleCutoff) {
        const completedRecord = await knex('service_records')
          .where({ scheduled_service_id: serviceId })
          .orderBy('created_at', 'desc')
          .first();
        if (completedRecord) {
          return {
            action: 'conflict',
            status: 409,
            payload: {
              error: 'Service has already been completed.',
              code: 'service_already_completed',
              serviceRecordId: completedRecord.id,
            },
          };
        }

        const [reclaimed] = await knex('service_completion_attempts')
          .where({ id: existing.id, status: 'pending' })
          .andWhere('updated_at', '<', staleCutoff)
          .update({
            request_hash: requestHash,
            error: null,
            updated_at: new Date(),
          })
          .returning('*');
        if (reclaimed) {
          logger.warn(
            `[completion-attempts] reclaimed stale same-key pending attempt ${reclaimed.id} for service ${serviceId}`
          );
          return { action: 'proceed', attempt: reclaimed };
        }
      }

      return {
        action: 'conflict',
        status: 409,
        payload: {
          error: 'Completion already pending.',
          code: 'completion_pending',
        },
      };
    }

    if (existing.status === 'failed') {
      if (hashMismatch) {
        return {
          action: 'conflict',
          status: 409,
          payload: {
            error: 'Idempotency key reused with a different completion payload.',
            code: 'idempotency_key_mismatch',
          },
        };
      }
      // (Snapshot-bearing failed rows are caught by the global
      // priorSnapshotAttempt check before INSERT is attempted, so
      // existing.snapshot_written_at is guaranteed NULL here.)
      return retryFailedAttemptOrConflict(knex, existing.id, requestHash);
    }

    return {
      action: 'conflict',
      status: 409,
      payload: {
        error: 'Completion attempt is not retryable.',
        code: 'completion_not_retryable',
      },
    };
  }
}

async function markCompletionAttemptFailed(attempt, err, knex = db) {
  if (!attempt?.id) return;
  try {
    // Only fail an attempt that is still pre-commit `pending` AND still on
    // this caller's own claim generation (`updated_at`). A stalled request
    // whose row was reclaimed by a same-key retry (bumping updated_at) or
    // progressed to side_effects_running / succeeded must never overwrite it.
    const query = knex('service_completion_attempts').where({ id: attempt.id, status: 'pending' });
    if (attempt.updated_at != null) query.andWhere('updated_at', attempt.updated_at);
    await query.update({
      status: 'failed',
      error: err?.message || String(err || 'Unknown completion error'),
      updated_at: new Date(),
    });
  } catch (updateErr) {
    logger.error(`[dispatch] mark completion attempt failed failed: ${updateErr.message}`);
  }
}

async function markCompletionAttemptSucceeded(attempt, { record, invoice, response }, knex = db) {
  if (!attempt?.id) return;
  await knex('service_completion_attempts').where({ id: attempt.id }).update({
    status: 'succeeded',
    service_record_id: record?.id || null,
    invoice_id: invoice?.id || null,
    response,
    error: null,
    updated_at: new Date(),
  });
}

async function markCompletionAttemptSideEffectsPending(attempt, { record, response, deferred = false }, knex = db) {
  if (!attempt?.id) return;
  await knex('service_completion_attempts').where({ id: attempt.id }).update({
    status: deferred ? 'side_effects_pending' : 'side_effects_running',
    service_record_id: record?.id || null,
    response,
    error: null,
    updated_at: new Date(),
  });
}

// Release a post-commit side-effects claim so the NEXT retry resumes
// IMMEDIATELY (Codex P0, PR #2897 fix round: a backfill review-invoice mint
// is a REQUIRED side effect — see admin-dispatch's
// backfillExpectedMintAtCommit — and its failure must leave the attempt
// resumable, never finalized succeeded). 'side_effects_pending' is the
// machinery's explicit resumable-at-side-effects state: claimSideEffectsRun
// claims it with NO stale-window gate, unlike a stranded
// 'side_effects_running' row which 409s (completion_side_effects_running)
// for STALE_SIDE_EFFECTS_MS before a retry can take over. Conditional on the
// running status so it can never flip back an attempt another path already
// finalized; failures are swallowed (the caller is already surfacing the
// side-effect error — at worst the row stays 'side_effects_running' and the
// stale-window reclaim recovers it, still never a false success).
async function releaseCompletionAttemptForResume(attempt, err, knex = db) {
  if (!attempt?.id) return false;
  try {
    const newError = err?.message || String(err || 'Completion side effect failed');
    // A released completion may fail again before reaching the SMS lane.
    // Keep marker-bound proof that the prior provider attempt was definitely
    // rejected until a newer definite rejection replaces it or success clears
    // the attempt error. The completion route matches the embedded marker to
    // structured_notes, so stale proof can never authorize a newer handoff.
    const durableError = newError.startsWith(COMPLETION_SMS_DEFINITE_REJECTION_PREFIX)
      ? newError
      : (String(attempt.error || '').startsWith(COMPLETION_SMS_DEFINITE_REJECTION_PREFIX) ? attempt.error : newError);
    const [released] = await knex('service_completion_attempts')
      .where({ id: attempt.id, status: 'side_effects_running' })
      .update({
        status: 'side_effects_pending',
        error: durableError,
        updated_at: new Date(),
      })
      .returning('*');
    if (!released) {
      logger.warn(
        `[completion-attempts] release-for-resume found attempt ${attempt.id} not in side_effects_running — leaving it untouched`
      );
      return false;
    }
    return true;
  } catch (updateErr) {
    logger.error(`[completion-attempts] release-for-resume failed for attempt ${attempt.id}: ${updateErr.message}`);
    return false;
  }
}

// Volatile fields that exist on the snapshot for audit purposes but
// MUST NOT influence the preview→submit handshake hash. Without this
// canonicalization, the resolver-side hash (preview at T=0) and the
// storeResolvedSnapshot-side hash (submit at T=30s) would always
// diverge on resolvedAt and fire completion_preview_stale on every
// legitimate submit.
const HASH_VOLATILE_KEYS = ['resolvedAt'];

function canonicalSnapshotForHash(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  const projection = {};
  for (const key of Object.keys(snapshot)) {
    if (!HASH_VOLATILE_KEYS.includes(key)) projection[key] = snapshot[key];
  }
  return projection;
}

// Stable hash for a resolved completion snapshot. Used by the preview
// → submit handshake: the client receives the hash on the preview
// endpoint and sends it back as expectedSnapshotHash. If the resolver
// produces a different hash at submit time (active protocol template
// changed between preview and submit), the route returns 409
// completion_preview_stale so the tech reopens the modal and reviews
// the updated protocol.
//
// Both the resolver (preview) and storeResolvedSnapshot (submit-side
// persistence) call THIS helper, so the hash inputs are guaranteed
// to be identical: canonicalSnapshotForHash strips volatile keys
// in one place rather than each caller doing it independently.
function hashResolvedSnapshot(snapshot) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(sortObjectKeys(canonicalSnapshotForHash(snapshot))))
    .digest('hex');
}

// Persist the resolver's output on the completion attempt row before
// any service_record is created. Mandatory for one-tap completions
// (CHECK constraint enforces completion_source='one_tap_completion'
// requires protocol_template_id + version). On replay/resume, the
// route reads this snapshot back rather than re-running the resolver
// — that's the whole point of snapshot ownership living here.
async function storeResolvedSnapshot(
  attempt,
  { snapshot, snapshotHash, completionSource, protocolTemplateId, protocolTemplateVersion },
  knex = db
) {
  if (!attempt?.id) throw new Error('storeResolvedSnapshot requires a claimed attempt');
  if (!snapshot) throw new Error('storeResolvedSnapshot requires a snapshot');
  if (!completionSource) throw new Error('storeResolvedSnapshot requires completion_source');

  // Always compute the hash from the snapshot. If a caller supplied a
  // hash, verify it matches and throw on mismatch — never store an
  // unverified hash. A route accidentally forwarding the client's
  // expectedSnapshotHash next to a server-resolved snapshot would
  // weaken the preview-stale guard and the audit trail (the persisted
  // hash would no longer hash to the persisted snapshot).
  const computedHash = hashResolvedSnapshot(snapshot);
  if (snapshotHash && snapshotHash !== computedHash) {
    const err = new Error('storeResolvedSnapshot supplied snapshotHash does not match hash(snapshot)');
    err.code = 'snapshot_hash_mismatch';
    throw err;
  }
  if (completionSource === 'one_tap_completion' && (!protocolTemplateId || !protocolTemplateVersion)) {
    throw new Error('storeResolvedSnapshot one_tap_completion requires protocol_template_id and version');
  }

  // Guard: only write the snapshot once, and only on a pre-record
  // attempt. A resume path or a stale caller hitting an attempt that
  // has already moved to side_effects_running/succeeded — or whose
  // snapshot was already persisted on an earlier attempt — must not
  // overwrite the original. The "first resolved snapshot is the
  // replay/audit source" invariant depends on this WHERE clause.
  // status='pending' AND snapshot_written_at IS NULL AND
  // service_record_id IS NULL together describe the only state where
  // a fresh snapshot write is legal. We assert .returning row count
  // to throw if a concurrent caller beat us.
  const updated = await knex('service_completion_attempts')
    .where({ id: attempt.id, status: 'pending' })
    .whereNull('snapshot_written_at')
    .whereNull('service_record_id')
    .update({
      resolved_completion_snapshot: JSON.stringify(snapshot),
      resolved_completion_snapshot_hash: computedHash,
      completion_source: completionSource,
      protocol_template_id: protocolTemplateId || null,
      protocol_template_version: protocolTemplateVersion || null,
      snapshot_written_at: new Date(),
      updated_at: new Date(),
    })
    .returning(['id', 'updated_at']);
  if (!updated || updated.length === 0) {
    const err = new Error('storeResolvedSnapshot found no eligible pre-record attempt row (already resolved, resumed, or progressed past pending)');
    err.code = 'snapshot_write_not_eligible';
    throw err;
  }
  if (updated[0]?.updated_at) attempt.updated_at = updated[0].updated_at;
  return { snapshotHash: computedHash };
}

module.exports = {
  COMPLETION_SMS_DEFINITE_REJECTION_PREFIX,
  claimCompletionAttempt,
  completionStatusForService,
  hashCompletionRequest,
  hasCompletionAttemptForKey,
  withoutPhotoBytes,
  hasCommittedCompletionAttempt,
  customerHasCompletionInFlight,
  customerCompletionInFlightState,
  // The single timer-vs-operator classification rule, shared with the
  // completion route's intake gate (liveTimeOnSitePlan) so the idempotency
  // hash and the authorization gate can never disagree about what counts
  // as an operator-entered duration.
  TIMER_ELAPSED_STRING,
  isOperatorTimeOnSite,
  // Exported for the contract tests: the pre-commit strict matcher, the
  // committed-resume core matcher, and the segment reader they share.
  requestHashMatches,
  resumeHashMatches,
  coreHashSegment,
  hashResolvedSnapshot,
  markCompletionAttemptFailed,
  markCompletionAttemptSucceeded,
  markCompletionAttemptSideEffectsPending,
  releaseCompletionAttemptForResume,
  storeResolvedSnapshot,
  // Exported so the completion route can ECHO the real retry horizon when a
  // release-for-resume does not apply (the attempt then stays
  // side_effects_running until this window reclaims it) — the client copy
  // must never promise an immediate retry the claim would 409.
  STALE_SIDE_EFFECTS_MS,
};
