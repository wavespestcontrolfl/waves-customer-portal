/**
 * Sole writer for scheduled_services.status transitions going forward.
 * Wraps the status update + audit log insert in a single Knex
 * transaction and emits TWO Socket.io events *after* commit:
 *
 *   - customer:job_update    → customer:<customer_id> room (one customer)
 *   - dispatch:job_update    → dispatch:admins        room (office; all staff
 *                              while GATE_TECH_LOGIN_PRIVACY is off), plus an
 *                              ids-and-status ping to the visit's own
 *                              technician room (tech:<id>) when it is on
 *
 * Both fire from the same trx commit. Either both fire (commit) or
 * neither fires (rollback) — see "Post-commit emit" below. They go
 * to different rooms with different payloads (see PII BOUNDARY and
 * ADMIN PAYLOAD SCOPE blocks).
 *
 * Atomicity contract:
 *   The scheduled_services.status update AND the job_status_history
 *   insert MUST happen on the same trx handle. If they're split — even
 *   inside a try/catch — there is a window where the audit table says
 *   "transitioned to on_site" but the source-of-truth column still
 *   says "en_route" (or vice versa). Per-table separate transactions
 *   are not equivalent. The atomic guard below uses the shared trx
 *   for both writes. If either fails, both roll back and the emits
 *   never fire.
 *
 * Post-commit emit:
 *   Same pattern as services/tech-status.js#upsertTechStatus. If
 *   the caller passes their own `trx`, this function uses it for the
 *   writes and chains both emits on `trx.executionPromise` so the
 *   broadcasts fire after the caller's commit, and are suppressed if
 *   the caller rolls back. If no trx is passed, this function creates
 *   one, commits it, and emits inline. Either way, the trx scope
 *   wraps both writes and the emits happen after commit.
 *
 *   Both emits chain on the same promise — they fire in sequence
 *   after commit. There's no scenario where one fires and the other
 *   doesn't (short of the io instance disappearing between calls,
 *   which would be a runtime crash, not a leak).
 *
 * Atomic guard:
 *   The status update is gated on the row currently holding
 *   `fromStatus` — if a racing transition already advanced past it,
 *   the UPDATE affects 0 rows and the function throws. Same shape as
 *   track-transitions.markEnRoute. fromStatus is required (Codex P1
 *   on #290) — omitting it (undefined) was a footgun that used to drop
 *   the status predicate and match the row on `{ id: jobId }` alone,
 *   letting racing writers clobber each other. An explicit `null` does
 *   NOT reopen that footgun (Codex P2 r16 #4131): scheduled_services.status
 *   is nullable (job_status_history.from_status even carries its own
 *   `IS NULL OR ...` check for exactly this), a legacy visit can
 *   genuinely have no prior status, and Knex compiles `{ status: null }`
 *   to `status IS NULL` — the guard still matches only the row(s)
 *   actually holding that state, same as any other value. Only
 *   `undefined` (the argument never supplied) is rejected.
 *
 * Auto-resolve overdue-family alerts on terminal-ish transitions:
 *   When toStatus is in OVERDUE_ALERT_AUTO_RESOLVE_STATUSES (on_site,
 *   completed, cancelled, skipped), any open tech_late OR
 *   unassigned_overdue alert for the job is resolved inside the SAME
 *   trx via resolveAlert(trx). The dispatch:alert_resolved broadcast
 *   chains on the same commit, so the Action Queue cards disappear
 *   for every connected dispatcher the instant the job moves to
 *   on_site (etc.). If the outer transition rolls back, the alert
 *   resolution rolls back too.
 *
 * ============================================================
 * PII BOUNDARY — READ THIS BEFORE MODIFYING THE CUSTOMER PAYLOAD
 * ============================================================
 *   The `customer:job_update` payload is sent to a customer's own
 *   room, where it is consumed by the customer's portal / live
 *   tracker UI. The customer can inspect this object via browser
 *   devtools — assume every field reaches them.
 *
 *   The current allowlist:
 *     job_id, status, eta, tech_id, tech_first_name, updated_at
 *
 *   NEVER include in this payload:
 *     - tech last name
 *     - tech license number, certifications, contact info
 *     - internal job notes (notes, internal_notes, technician_notes)
 *     - profit / cost / pricing data
 *     - product names, EPA reg numbers, application rates,
 *       chemical lot numbers, dilution rates
 *     - other customers' data (cross-customer contamination)
 *     - admin-only fields from scheduled_services (anything that
 *       an admin route filters on but a customer route doesn't)
 *
 *   Customer-facing payload — additions to this object require
 *   security review. Internal/admin data flows via dispatch:job_update
 *   only — that event broadcasts to staff (dispatch:admins room),
 *   not to customers, so admin-only fields belong on the admin
 *   payload below.
 * ============================================================
 *
 * ============================================================
 * ADMIN PAYLOAD SCOPE — what dispatch:job_update can carry
 * ============================================================
 *   The `dispatch:job_update` payload is sent only to dispatch:admins
 *   (office; technicians too while GATE_TECH_LOGIN_PRIVACY is off), so it MAY include data that the
 *   customer payload above redacts:
 *
 *     - tech full name
 *     - customer first name (display in roster) — full
 *       customer record stays in the admin detail-view fetch,
 *       not on this real-time event
 *     - service_type (what's being done)
 *     - scheduled_date / window_start / window_end (timing)
 *     - notes (gate codes, dog warnings — coordinator context)
 *     - internal_notes (dispatcher-to-tech context)
 *     - from_status (so the board can animate the transition)
 *     - transitioned_by (audit attribution on-screen)
 *
 *   It does NOT carry, even on the admin path:
 *     - pricing / profit / cost (admin-only detail-view fetch)
 *     - product names / EPA reg numbers / dilution / lot numbers
 *       (compliance audit, not real-time roster context)
 *     - other customers' rows (one event = one job)
 *     - any field added to scheduled_services after this PR without
 *       a maintainer reviewing whether it belongs on a real-time
 *       event vs. an on-click fetch
 *
 *   Rule of thumb: this payload is what the dispatch board's
 *   left-pane roster and Gantt timeline need to RE-RENDER without
 *   an extra fetch. Anything richer (full chemical history, profit
 *   margin, customer's saved payment methods) is detail-view work
 *   and should be fetched on click, not pushed.
 * ============================================================
 */
const db = require('../models/db');
const { getIo } = require('../sockets');
const { pingTechnicianRooms } = require('../sockets/tech-rooms');
const logger = require('./logger');
const { autoResolveOverdueAlertsForJob } = require('./dispatch-alerts');
const visitLiveActivity = require('./visit-live-activity');

const CUSTOMER_EVENT = 'customer:job_update';
const ADMIN_EVENT = 'dispatch:job_update';
const ADMIN_ROOM = 'dispatch:admins';
const STALE_TECH_STATUS_MS = 5 * 60 * 1000;
const CUSTOMER_ETA_TIMEOUT_MS = 750;

function enclosingCommitPromise(trx) {
  const promises = [];
  let cur = trx;
  while (cur) {
    if (cur.executionPromise) promises.push(cur.executionPromise);
    cur = cur.parentTransaction;
  }
  if (!promises.length) return null;
  return promises.length === 1 ? promises[0] : Promise.all(promises);
}

// Strictly-increasing claim timestamps within this process — the sweep
// groups series claims by (customer, exact token), and two independent
// same-millisecond cancels must not read as one series (codex #3233 r12;
// cross-process same-ms collision remains theoretical and its consequence
// is only a combined-copy notice).
let lastClaimMs = 0;
function nextClaimTs() {
  const now = Date.now();
  lastClaimMs = now > lastClaimMs ? now : lastClaimMs + 1;
  return new Date(lastClaimMs);
}

const ROUTE_OCCUPYING_CANCEL_FROM_STATUSES = new Set(['pending', 'confirmed', 'en_route', 'on_site']);

async function readCancelAutofillGeneration(t, jobId, fromStatus, toStatus) {
  if (require('../config/feature-gates').cancelAutofillSmsEnabled?.() !== true) return null;
  const entering = String(toStatus) === 'cancelled' && ROUTE_OCCUPYING_CANCEL_FROM_STATUSES.has(String(fromStatus || ''));
  const leaving = String(fromStatus) === 'cancelled' && String(toStatus) !== 'cancelled';
  return entering || leaving ? require('./cancel-generation-fence').countRestorations(t, jobId) : null;
}

function runCancelAutofillHook(jobId, fromStatus, toStatus, { suppressCancelAutofill = false, generation = null } = {}) {
  if (require('../config/feature-gates').cancelAutofillSmsEnabled?.() !== true) return;
  if (String(toStatus) === 'cancelled' && ROUTE_OCCUPYING_CANCEL_FROM_STATUSES.has(String(fromStatus || ''))) {
    void require('./cancel-autofill').onVisitCancelledForAutofill(jobId, {
      suppressNewCampaign: Boolean(suppressCancelAutofill), expectedGeneration: generation,
    }).catch((e) => {
      logger.warn(`[job-status] cancel-autofill hook failed for ${jobId}: ${e.code || e.name || 'error'}`);
    });
  } else if (String(fromStatus) === 'cancelled' && String(toStatus) !== 'cancelled') {
    void require('./cancel-autofill').invalidateRestoredVisitCampaign(jobId, { beforeGeneration: generation }).catch((e) => {
      logger.warn(`[job-status] cancel-autofill restore invalidate failed for ${jobId}: ${e.code || e.name || 'error'}`);
    });
  }
}

function customerRoom(customerId) {
  return `customer:${customerId}`;
}

function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

async function buildCustomerEta(row, toStatus, bouncieService) {
  if (toStatus !== 'en_route') return null;
  const techLat = finiteNumber(row.tech_lat);
  const techLng = finiteNumber(row.tech_lng);
  const customerLat = finiteNumber(row.customer_latitude);
  const customerLng = finiteNumber(row.customer_longitude);
  if (techLat == null || techLng == null || customerLat == null || customerLng == null) {
    return null;
  }

  const updatedAt = row.tech_location_updated_at || null;
  const updatedMs = updatedAt ? new Date(updatedAt).getTime() : NaN;
  if (!Number.isFinite(updatedMs) || Date.now() - updatedMs > STALE_TECH_STATUS_MS) {
    return null;
  }

  try {
    const svc = bouncieService || require('./bouncie');
    const etaPromise = Promise.resolve(
      svc.calculateETAFromCoords(techLat, techLng, customerLat, customerLng)
    ).catch((err) => {
      logger.warn(`[job-status] customer ETA calculation failed for ${row.job_id}: ${err.message}`);
      return null;
    });
    const timeoutPromise = new Promise((resolve) => {
      setTimeout(() => resolve(null), CUSTOMER_ETA_TIMEOUT_MS);
    });
    const eta = await Promise.race([etaPromise, timeoutPromise]);
    if (!eta) return null;
    return {
      minutes: eta.etaMinutes ?? null,
      distanceMiles: eta.distanceMiles ?? null,
      source: eta.source || null,
      techUpdatedAt: updatedAt,
    };
  } catch (err) {
    logger.warn(`[job-status] customer ETA lookup failed for ${row.job_id}: ${err.message}`);
    return null;
  }
}

/**
 * Build BOTH the customer-facing and admin-facing payloads from a
 * freshly-committed row. Reads via the trx so we see post-update
 * values without an extra round-trip after commit. Single LEFT JOIN
 * pulls every column either payload needs in one query.
 *
 * @returns {Promise<{
 *   customerId: string,
 *   customerPayload: object,
 *   adminPayload: object,
 * }>}
 */
async function buildPayloads(trx, jobId, fromStatus, toStatus, transitionedBy) {
  const row = await trx('scheduled_services as s')
    .leftJoin('technicians as t', 's.technician_id', 't.id')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('tech_status as ts', 's.technician_id', 'ts.tech_id')
    .where('s.id', jobId)
    .first(
      's.id as job_id',
      's.customer_id',
      's.technician_id as tech_id',
      's.service_type',
      's.scheduled_date',
      's.window_start',
      's.window_end',
      's.notes',
      's.internal_notes',
      's.updated_at',
      't.name as tech_full_name',
      'c.first_name as cust_first_name',
      'c.latitude as customer_latitude',
      'c.longitude as customer_longitude',
      'ts.lat as tech_lat',
      'ts.lng as tech_lng',
      'ts.location_updated_at as tech_location_updated_at'
    );
  if (!row) throw new Error(`transitionJobStatus: job ${jobId} not found`);

  const techFirstName = row.tech_full_name
    ? row.tech_full_name.split(' ')[0]
    : null;

  const customerPayload = {
    // ── PII BOUNDARY: see file header. Strict allowlist. ─────────────
    job_id: row.job_id,
    status: toStatus,
    eta: await buildCustomerEta(row, toStatus),
    tech_id: row.tech_id,
    tech_first_name: techFirstName,
    updated_at: row.updated_at,
  };

  const adminPayload = {
    // ── ADMIN PAYLOAD SCOPE: see file header. Broader than customer
    //    but still excludes pricing / products / EPA / etc. ──────────
    job_id: row.job_id,
    customer_id: row.customer_id,
    cust_first_name: row.cust_first_name, // customer-first-name only;
                                          // last name stays in detail
                                          // fetch (less PII surface
                                          // even on admin channel)
    status: toStatus,
    from_status: fromStatus,
    tech_id: row.tech_id,
    tech_full_name: row.tech_full_name,   // admin sees full name
    service_type: row.service_type,
    scheduled_date: row.scheduled_date,
    window_start: row.window_start,
    window_end: row.window_end,
    notes: row.notes,
    internal_notes: row.internal_notes,
    transitioned_by: transitionedBy,
    updated_at: row.updated_at,
  };

  const cancelAutofillGeneration = await readCancelAutofillGeneration(trx, jobId, fromStatus, toStatus);
  return {
    customerId: row.customer_id,
    customerPayload,
    adminPayload,
    cancelAutofillGeneration,
  };
}

/**
 * Transition a scheduled_services row from fromStatus to toStatus.
 * Writes the status column and appends to job_status_history in the
 * same transaction; emits customer:job_update AND dispatch:job_update
 * after commit (both fire, or neither fires).
 *
 * @param {object} args
 * @param {string} args.jobId           required, scheduled_services.id
 * @param {string|null} args.fromStatus required for the atomic guard.
 *                                       Must match the row's current
 *                                       status — `null` is accepted and
 *                                       matches a row whose status is
 *                                       actually NULL (a legacy visit,
 *                                       Codex P2 r16 #4131); only
 *                                       `undefined` (omitted) is rejected.
 * @param {string} args.toStatus        required, must be in the
 *                                       scheduled_services_status_check
 *                                       value set
 * @param {string} args.transitionedBy  required, technicians.id of the
 *                                       admin/tech who triggered it
 * @param {number|string} [args.lat]    optional audit GPS latitude
 * @param {number|string} [args.lng]    optional audit GPS longitude
 * @param {string} [args.notes]         optional audit note for the transition
 * @param {object} [args.trx]           optional Knex transaction; if
 *                                       passed, both writes use it and
 *                                       BOTH emits chain on commit. If
 *                                       not passed, this function owns
 *                                       the trx end-to-end.
 * @param {string} [args.legacyOutboundActivation] pass 'caller' when the
 *                                       CALLER owns the office-review
 *                                       activation for this row (the two
 *                                       admin confirm routes do — they run
 *                                       the office variant of the hook and
 *                                       stamp customer_confirmed on its
 *                                       success). This writer then skips its
 *                                       own lazy activation instead of
 *                                       running a second, concurrent one.
 * @param {string} [args.holdCompletionOutcome] the closeout outcome of a 'completed' transition:
 *                                       'performed' (the default — every engine that completes a visit
 *                                       through this writer) or 'incomplete' / 'customer_declined'.
 *                                       A performed completion of a street-level address hold counts as
 *                                       confirming its address (owner ruling 2026-10-01): the field stamp
 *                                       commits WITH the transition and the post-commit lazy activation
 *                                       then releases the hold. An unsuccessful outcome stamps nothing.
 * @returns {Promise<{customerPayload: object, adminPayload: object}>}
 *           the two payloads broadcast (or, with an outer trx, the
 *           payloads that will broadcast on commit)
 */
async function hasDeliveredVisitNotice(jobId) {
  const direct = Boolean(await db('messaging_audit_log')
    .where({ appointment_id: String(jobId) })
    .whereIn('purpose', ['appointment_reminder_72h', 'appointment_reminder_24h', 'appointment_confirmation'])
    .whereNotNull('sent_at')
    .whereRaw("(provider_message_id ~ '^(SM|MM)' OR channel = 'email')")
    .first('id'));
  return direct || require('./same-day-reminder-digest').hasDeliveredDigestReminder(db, { serviceIds: [jobId] });
}

async function transitionJobStatus({
  jobId, fromStatus, toStatus, transitionedBy, lat, lng, notes, trx, notifyCustomer,
  cancelNoticeToken, legacyOutboundActivation, suppressTechNotice = false, suppressCancelAutofill = false, holdCompletionOutcome = 'performed',
  // 'caller': the caller runs the invoice void and inspection-credit reversal itself, on the effects it was shown
  // (the Intelligence Bar cancel card's pinned follow-through), so this writer's unpinned seam stands down.
  moneySeam,
  // The Intelligence Bar cancel card approved the customer text (opt-in, with notifyCustomer 'caller'): the durable
  // claim is minted 'pending_approved', a state NO sweep adopts, so a crash before the approved send finalizes it
  // can never let the sweep text the live template to the current recipients (the receipt says it was not confirmed).
  // Also set when the card explicitly chose NO text (notifyCustomer 'caller_suppress'): the terminal 'suppressed' marker
  // is then written whatever GATE_CANCEL_NOTICE_HOOK says, so no pod can late-claim the row and text it.
  cancelNoticeApproved = false,
  // A caller transitioning a BATCH of rows passes one Set and refreshes the
  // affected routes once after its loop (dispatch-assignment.js
  // flushDispatchQualityDates). Without it a 100-row bulk cancel would
  // launch 100 concurrent route repair/measurement passes (codex #4295 r1 P2).
  qualityDates = null,
}) {
  if (!jobId || !toStatus || fromStatus === undefined) {
    throw new Error(
      'transitionJobStatus: jobId, fromStatus, and toStatus are required'
    );
  }

  const auditLat = finiteNumber(lat);
  const auditLng = finiteNumber(lng);
  const auditNotes = notes == null || notes === '' ? null : String(notes);

  // Set inside doWrites when this transition durably claimed a pending
  // cancellation-notice obligation; read by the post-commit worker.
  let cancelNoticeClaimTs = null;
  let cancelNoticeLateClaim = false;
  let cancelNoticeCallerClaim = false;
  let cancelNoticeOutboxTs = null;
  // Set inside doWrites when this transition touches a legacy
  // outbound-review row; read by the post-commit activation runner.
  let legacyOutboundActivationNeeded = false;
  // The completion instant frozen when the in-trx evidence write ran —
  // threaded through the post-commit retry so a marker retry cannot shift
  // the ordering evidence (Codex #3361 r16 P1).
  let legacyCompletionEvidenceMoment = null;

  async function doWrites(t) {
    // Legacy outbound-review rows (created PENDING before the 2026-08-11
    // review-hold removal, PR #3361) activate lazily on their first live
    // transition: the hold used to force an office confirm that armed
    // reminders, converted the originating lead, and resolved the review
    // card — with the guard gone, a straight pending → en_route/completed
    // flip would silently skip all of it and strand the row half-armed
    // (Codex #3361 P0). Detection keys on the ROW being an unconfirmed
    // marker row, NOT on fromStatus === 'pending' (Codex #3361 r24 P1): a
    // reschedule path commits the row 'confirmed' first and activates
    // fail-soft afterwards, so a failed/crashed activation leaves a
    // confirmed-but-unstamped row whose later confirmed → completed
    // transition must still detect it here — otherwise completion billing
    // runs with no in-trx credit evidence and no post-commit activation
    // until the hourly sweep. The activation itself runs POST-COMMIT via
    // the shared hook-first helper, which stamps customer_confirmed only
    // after the core legs succeed — so a transient leg failure (or a
    // crash after commit) leaves the row unstamped and the next touch
    // retries (Codex #3361 r4 P1). The dispatch/schedule confirm routes
    // own the activation for the row they are confirming — they run the
    // OFFICE version of the hook (clearance stamp + messaging-mode card
    // ask, both of which the lazy path deliberately suppresses) and stamp
    // on its success — so they pass `legacyOutboundActivation: 'caller'`
    // and this writer stands down rather than running a second, concurrent
    // activation. (They used to be excluded implicitly, by stamping
    // customer_confirmed inside this same trx; that stamp is what made a
    // failed hook unretryable, so it moved to the hook's success path and
    // the stand-down had to become explicit.) Cancel/skip stay pure
    // rejections, and a row read in
    // a rejected state (cancelled/skipped) is left to the hourly sweep,
    // whose post-commit read sees the transition's outcome.
    if (!['cancelled', 'skipped'].includes(String(toStatus || ''))) {
      // The SHARED office-review set, not the single outbound-review marker:
      // a voice-agent booking (source_action 'voice_agent') is created with
      // exactly the same pending/unconfirmed shape and owes exactly the same
      // activation legs, so matching only the outbound marker here let a
      // voice row go operational half-armed — the very P0 this branch of the
      // writer exists to prevent. Membership decisions live in
      // call-booking-source-actions.OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.
      const { OFFICE_REVIEW_PENDING_SOURCE_ACTIONS } = require('./call-booking-source-actions');
      const legacyRow = await t('scheduled_services')
        .where({ id: jobId })
        .first('source_action', 'status', 'customer_confirmed', 'customer_id', 'field_confirmed_at');
      legacyOutboundActivationNeeded = legacyOutboundActivation !== 'caller'
        && !!legacyRow
        && OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(legacyRow.source_action)
        && !['cancelled', 'skipped'].includes(String(legacyRow.status || ''))
        && !legacyRow.customer_confirmed;
      // COMPLETION is the billing moment: the inspection-credit booking
      // evidence commits WITH this transition (same #3178 r33 rule as the
      // office-confirm branch below) — in-trx, on `t`, atomic with the
      // completion, so a rollback can never leak an event for a completion
      // that didn't happen (Codex #3361 r15 P1) and no second connection
      // ever waits on this trx's row locks (the r14 pre-commit global
      // redemption deadlocked exactly that way and was reverted; the
      // redeemer's FOR UPDATE on this booking must only ever run after
      // commit). The REDEMPTION stays post-commit in the activation hook —
      // its fast-redeem fires from this committed event (marked === 0) —
      // under the platform's documented fast-path + hourly-sweep contract;
      // the residual ordering against the route's invoice auto-apply is the
      // same posture every at-booking redemption surface carries.
      // Best-effort: an evidence hiccup never blocks the completion; the
      // hook's own idempotent marker call is the belt.
      // THE shared seam for a performed completion of a street-level hold (completeScheduledService,
      // pest-recap, project-completion all pass through here): the field-confirmation stamp commits in
      // this transaction, so the lazy activation below approves the address and releases the hold.
      // Atomic with the status flip (a lost CAS rolls it back). Unsuccessful outcomes stamp nothing.
      if (String(toStatus || '') === 'completed' && legacyOutboundActivationNeeded && legacyRow.source_action === 'voice_agent'
        && !legacyRow.field_confirmed_at && !['incomplete', 'customer_declined'].includes(String(holdCompletionOutcome))
        && await require('./street-level-hold').isStreetLevelHoldVisit(jobId, t)) {
        const stampedAt = new Date();
        await t('scheduled_services').where({ id: jobId }).whereNull('field_confirmed_at').update({ field_confirmed_at: stampedAt });
        legacyRow.field_confirmed_at = stampedAt;
      }
      // A street-level address hold completed WITHOUT the field-confirmation stamp (an incomplete or declined
      // closeout, which still sets status completed) earns no credit evidence: its address was never approved
      // and no work was performed. The completion engine commits the stamp in this same transaction before
      // this transition, for performed closeouts only.
      const unapprovedHold = legacyOutboundActivationNeeded && legacyRow.source_action === 'voice_agent' && !legacyRow.field_confirmed_at
        && await require('./street-level-hold').isStreetLevelHoldVisit(jobId, t);
      if (legacyOutboundActivationNeeded && !unapprovedHold && String(toStatus || '') === 'completed' && legacyRow.customer_id) {
        // Frozen ONCE and threaded through the post-commit retry (Codex
        // #3361 r16 P1): a failed marker queues its outbox with this same
        // instant, and the hook's belt retry passes it too, so whichever
        // write wins carries the true completion moment.
        legacyCompletionEvidenceMoment = new Date();
        try {
          await require('./inspection-credit').markBookingForInspectionCredit(t, {
            customerId: legacyRow.customer_id,
            scheduledServiceId: jobId,
            source: 'phone_call',
            bookedAt: legacyCompletionEvidenceMoment,
            // The service row PRE-EXISTS this transaction, so the marker's
            // fast recovery leg cannot take visibility as commit proof — a
            // rollback (lost status CAS, failed history insert) leaves the
            // row visible as 'pending' and would leak completion evidence
            // (Codex #3361 r22 P1). Require the committed transition's
            // status; the in-trx outbox covers a committed one regardless.
            recoveryStatusIn: ['completed'],
          });
        } catch (evidenceErr) {
          logger.warn(`[job-status] legacy completion credit evidence failed for ${jobId}: ${evidenceErr.message}`);
        }
      }
    }

    // Atomic guard: only update if the row is currently in fromStatus.
    // 0-row update means a racing transition already advanced past it
    // (or fromStatus is wrong). Either way, we abort — the audit log
    // would otherwise record a transition that didn't happen on the
    // source table.
    // GATE_VISIT_HOLD (owner 2026-11-27): a visit on hold is not worked and
    // cannot be marked no_show (P1-2), so the update itself fences held_at:
    // a hold that commits between any earlier read and this write still stops
    // the transition. Cancel and skip stay open.
    const holdFence = ['en_route', 'on_site', 'completed', 'no_show'].includes(String(toStatus || '')) && require('./visit-hold').visitHoldLive();
    const statusUpdate = t('scheduled_services').where({ id: jobId, status: fromStatus });
    if (holdFence) statusUpdate.whereNull('held_at');
    const updated = await statusUpdate.update({ status: toStatus, updated_at: t.fn.now() });
    if (updated === 0 && holdFence && await t('scheduled_services').where({ id: jobId }).whereNotNull('held_at').first('id')) {
      throw Object.assign(new Error('That visit is on hold: the customer will call. Release the hold first.'), {
        statusCode: 409, status: 409, code: 'VISIT_ON_HOLD', isOperational: true,
      });
    }
    if (updated === 0) {
      throw new Error(
        `transitionJobStatus: ${jobId} not in state ${fromStatus} (racing transition or stale fromStatus)`
      );
    }

    // Audit log on the SAME trx. If the insert fails, the status
    // update above rolls back too — that's the atomicity guarantee.
    await t('job_status_history').insert({
      job_id: jobId,
      from_status: fromStatus,
      to_status: toStatus,
      transitioned_by: transitionedBy || null,
      lat: auditLat,
      lng: auditLng,
      notes: auditNotes,
    });

    // Outbound-review CONFIRMATION is the booking moment for the
    // inspection credit, and redemption is evidence-required — so the
    // event commits WITH the confirmation, not in the post-commit hook a
    // deploy can lose (Codex #3178 r33 P2). Savepoint-confined: an
    // evidence hiccup never blocks the confirm (and the r31 outbox then
    // covers even that residue). The hook's own marker call remains as an
    // idempotent belt (onConflict ignore).
    if (String(toStatus || '') === 'confirmed') {
      try {
        // Voice-agent bookings share the lifecycle: office confirmation is
        // their booking moment too (OFFICE_REVIEW_PENDING_SOURCE_ACTIONS).
        const { OFFICE_REVIEW_PENDING_SOURCE_ACTIONS } = require('./call-booking-source-actions');
        const confirmedRow = await t('scheduled_services')
          .where({ id: jobId })
          .first('source_action', 'customer_id');
        if (confirmedRow
          && OFFICE_REVIEW_PENDING_SOURCE_ACTIONS.includes(confirmedRow.source_action)
          && confirmedRow.customer_id) {
          await require('./inspection-credit').markBookingForInspectionCredit(t, {
            customerId: confirmedRow.customer_id,
            scheduledServiceId: jobId,
            source: 'phone_call',
            // Pre-existing row — same commit-proof rule as the completion
            // site above (Codex #3361 r22 P1). The later statuses admit a
            // confirm that legitimately advanced before the fast retry ran.
            recoveryStatusIn: ['confirmed', 'en_route', 'on_site', 'completed'],
          });
        }
      } catch (evidenceErr) {
        logger.warn(`[job-status] outbound-confirm credit evidence failed for ${jobId}: ${evidenceErr.message}`);
      }
    }

    // A package visit 1 that was skipped or missed never delivered
    // treatment 1: its auto-booked visit 2 ($0, included, confirmed, arming
    // reminders) must not stay on the schedule as if it were treatment 2.
    // Same cascade a cancel runs, package children only; a rebooked visit 1
    // books its own visit 2. Savepoint per child inside the helper; a
    // failure never blocks the transition.
    // Runs AFTER the outermost commit, on its own connection, so a parent
    // transition that rolls back retires nothing and emits nothing; the
    // no-show replay branches re-run it if it fails.
    if (['skipped', 'no_show'].includes(String(toStatus || ''))) {
      const runRetire = () => require('./call-booking-catalog').cancelCallFollowUpsForParentCancel({
        conn: db, parentServiceId: jobId, actorId: transitionedBy || null, packageOnly: true,
      }).catch((cascadeErr) => logger.warn(`[job-status] package visit 2 retire failed for ${jobId}: ${cascadeErr.code || cascadeErr.name || 'error'}`));
      const committed = require('../utils/trx-commit-promise').commitPromiseOf(t);
      if (committed) committed.then(runRetire, () => {}); else void runRetire();
    }

    // Consultation-outcomes: a no-showed Waves Assessment visit closes its
    // outcome as lost/no_show (no-op for every other visit and for one
    // already recorded lost/won). Savepoint-isolated (waves-db §5b) — an
    // outcome-write hiccup must never block the no-show transition itself.
    // A failed write here is retried by the hourly consultation-outcome
    // sweep (repairMissedNoShowOutcomes), so logging and moving on is safe.
    if (String(toStatus || '') === 'no_show') {
      try {
        // NOWAIT on the customer lock: this transaction already holds the
        // visit lock (the UPDATE above), so waiting would invert the
        // customer → visit order (Codex #4710 pre-push P1).
        await t.transaction((sp) => require('./consultation-outcomes').markNoShow(jobId, { trx: sp, customerLockNowait: true }));
      } catch (outcomeErr) {
        logger.warn(`[job-status] consultation no-show outcome failed for ${jobId}: ${outcomeErr.message}`);
      }
    }

    // Auto-resolve any open overdue-family alerts (tech_late +
    // unassigned_overdue) when the transition makes the "running
    // late" signal obsolete. Same trx — if the outer transition
    // rolls back, the alert resolution rolls back with it. The
    // helper internally calls resolveAlert(trx), which defers the
    // dispatch:alert_resolved broadcast to commit and suppresses on
    // rollback (PR #311). No-op for non-terminal toStatus, so safe
    // to call unconditionally.
    await autoResolveOverdueAlertsForJob({
      jobId, resolvedBy: transitionedBy, trx: t, toStatus,
    });

    // A flagged ("not closed out") visit that is now completed, cancelled or
    // skipped is settled: stamp its reschedule_log rows and close its card.
    // Savepoint-confined and best-effort inside the helper — never blocks the
    // transition. No-op for every other status.
    await require('./not-closed-out').resolveOnTransition({
      jobId, toStatus, resolvedBy: transitionedBy, trx: t,
    });

    // Durable cancellation-notice obligation (codex #3233 r4): for
    // hook-owned cancel paths the claim commits WITH the transition — a
    // crash after commit can no longer lose the notice (the 15-minute
    // reminder cron sweeps stale 'pending' claims). Caller-owned paths
    // ('caller') manage their own claims via handleCancellation.
    // Savepoint-confined best-effort: a claim hiccup must never block the
    // cancellation itself (an error inside a Postgres trx aborts every
    // later statement, so the try/catch needs its own savepoint).
    if (['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'].includes(String(toStatus || ''))) {
      // A visit transitioned BACK to a live status (compensated cancel,
      // re-arm) sheds any cancellation-notice marker — a stale terminal
      // 'suppressed'/'sent' would otherwise block the notice for a later
      // real cancellation (codex r8; closes the r3 compensation window).
      try {
        await t.transaction(async (sp) => {
          await sp('appointment_reminders')
            .where({ scheduled_service_id: jobId })
            .whereNotNull('cancellation_notice_state')
            .update({ cancellation_notice_at: null, cancellation_notice_state: null, updated_at: new Date() });
          // It is no longer one of the jobs cancelled together (linked-visits-cancel.js).
          await sp('scheduled_services').where({ id: jobId }).whereNotNull('cancel_fee_visit_id').update({ cancel_fee_visit_id: null });
          // The restoration also voids any caller-intent outbox row IN
          // THIS TRANSACTION (codex #3238 r12): waiting for the sweep's
          // live-visit void leaves a window where a re-cancel inherits
          // the previous cycle's notify intent.
          await sp('ops_email_send_state')
            .where({ email_key: `cn-ci-${jobId}` })
            .del();
          // Likewise the approved-cancel suppress tombstone: a later real cancellation must notice normally.
          await sp('ops_email_send_state')
            .where({ email_key: `cn-sup-${jobId}` })
            .del();
        });
      } catch (clearErr) {
        logger.warn(`[job-status] cancellation-marker clear failed for ${jobId}: ${clearErr.message}`);
      }
    }
    if (String(toStatus || '') === 'cancelled') {
      try {
        const { isEnabled } = require('../config/feature-gates');
        // The card's notice disposition is persisted whatever GATE_CANCEL_NOTICE_HOOK says: the approved text's
        // 'pending_approved' marker, or the terminal 'suppressed' of a card that chose no text. The approved
        // send (handleCancellation with approvedNotice) does not depend on the hook, and in a rolling deploy a pod with the
        // hook off could otherwise commit a markerless approved cancel that a newer pod's late claim would text from the
        // live template. Everything else this gate controls (hook-owned claims, the outbox) stays gated.
        if (isEnabled('cancelNoticeHook') || cancelNoticeApproved) {
          await t.transaction(async (sp) => {
            // Series routes pass ONE shared token for every target so the
            // sweep sees a single group even if the process dies before
            // the post-commit series handler coalesces them (codex r10).
            const claimTs = cancelNoticeToken instanceof Date ? cancelNoticeToken : nextClaimTs();
            // 'caller_suppress' = the route will suppress (operator chose
            // no-text / consolidated comms): finalize terminally NOW so a
            // crash before the route's own call cannot let the sweep text
            // against that intent (codex r8).
            // 'caller' paths get a durable 'pending' claim too (codex r7):
            // their awaited handleCancellation ADOPTS it (tokenless claims
            // accept pending rows) and settles send/suppress; if the route
            // crashes in its post-commit window, the sweep settles instead
            // — the obligation can no longer vanish. Only an explicit
            // suppress intent finalizes terminally here.
            let targetState = (notifyCustomer === false || notifyCustomer === 'caller_suppress')
              ? 'suppressed'
              : (notifyCustomer === 'caller' ? (cancelNoticeApproved ? 'pending_approved' : 'pending_notify') : 'pending');
            // Merged-slot survivor (codex r12): when the status-sync
            // trigger promoted a sibling for the SAME customer/slot, the
            // customer still has a live visit at that time — a
            // cancellation text would be wrong. Suppress terminally.
            if (targetState !== 'suppressed') {
              const own = await sp('appointment_reminders')
                .where({ scheduled_service_id: jobId })
                .first('customer_id', 'appointment_time');
              if (own) {
                const survivor = await sp('appointment_reminders')
                  .where({ customer_id: own.customer_id, appointment_time: own.appointment_time, cancelled: false })
                  .whereNot('scheduled_service_id', jobId)
                  .first('id');
                if (survivor) targetState = 'suppressed';
              }
            }
            const claimedRows = await sp('appointment_reminders')
              .where({ scheduled_service_id: jobId })
              .where(function claimable() {
                this.whereNull('cancellation_notice_at').orWhere(function priorCycleMarker() {
                  // A card-approved cancel replaces a terminal / approved marker left by an EARLIER cancellation cycle
                  // (a restoration whose marker clear was swallowed). This cancel just moved the visit out of a live status
                  // under its row lock, so no such marker can belong to this cycle; reusing one would leave the new
                  // approved text with nothing it can claim, and it would be silently skipped.
                  if (cancelNoticeApproved) this.whereIn('cancellation_notice_state', ['suppressed', 'sent', 'pending_approved']);
                  else this.whereRaw('false');
                }).orWhere(function staleLease() {
                  // Singleton leases only (codex r39): a stale SHARED
                  // (series) token stays owned as a group — the sweep
                  // recovers it with the combined copy; stealing one row
                  // here would double-text that visit.
                  this.whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
                    .where('cancellation_notice_at', '<', sp.raw("now() - interval '15 minutes'"))
                    .whereRaw("NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.cancellation_notice_at = appointment_reminders.cancellation_notice_at AND sib.id <> appointment_reminders.id AND sib.cancellation_notice_state IN ('pending', 'pending_notify'))");
                });
              })
              .update({ cancellation_notice_at: claimTs, cancellation_notice_state: targetState, updated_at: claimTs });
            // The approved text needs its marker (or a terminal state) on the row: when the claim touched nothing because
            // an older pending / pending_notify claim already sits there (a restoration whose marker clear failed), that
            // claim stays eligible for the sweep and would send the live template after a crash. Abort the cancellation.
            // No reminder row at all is fine: nothing can send. (Terminal / approved markers are replaced above, so a row
            // still unclaimed here holds a live older claim.)
            if (cancelNoticeApproved && !claimedRows) {
              const existing = await sp('appointment_reminders').where({ scheduled_service_id: jobId }).first('cancellation_notice_state');
              if (existing) {
                throw new Error('approved cancellation text: an older notice claim holds this reminder, so the approved marker could not be written');
              }
              // No reminder row yet: nothing can be marked, but one can still be inserted right after this check (a
              // booking registration, the reminder self-heal), and the cancel-notice sweep would then late-claim that
              // markerless row and send the live template. Leave a durable suppress tombstone in THIS transaction (the
              // sweep's late claim reads it and finalizes the new row 'suppressed'). Written for the approved text and
              // the no-text choice alike, and for approved linked visits (they take this same path). The reminder
              // table has no verified unique key on scheduled_service_id, so the tombstone lives on the outbox table
              // (unique email_key), next to the caller-intent outbox row 'cn-ci-<id>'. A failure here aborts the cancel.
              await sp('ops_email_send_state')
                .insert({ email_key: `cn-sup-${jobId}`, last_sent_at: claimTs, updated_at: sp.fn.now() })
                .onConflict('email_key')
                .merge(['last_sent_at', 'updated_at']);
            }
            // The immediate post-commit worker runs only for hook-owned
            // paths; 'caller' claims are settled by the route (or sweep).
            if (claimedRows && targetState === 'pending' && notifyCustomer !== 'caller') cancelNoticeClaimTs = claimTs;
          });
        }
      } catch (claimErr) {
        // The card-approved text needs its pending_approved marker: without it a crash would leave an unmarked row the
        // late-claim sweep could text with the live template. Abort the cancellation instead of committing without it.
        if (cancelNoticeApproved) throw claimErr;
        // The transition still commits; the post-commit worker attempts a
        // LATE claim so the obligation isn't lost (codex r20).
        cancelNoticeLateClaim = notifyCustomer === undefined || notifyCustomer === true;
        // Durable caller-intent OUTBOX in the committing transaction
        // (codex #3238 r7): the fire-and-forget repair below can die with
        // the process — this row survives the commit, and the sweep's
        // late-claim mints pending_notify instead of evidence-gated
        // plain pending when it finds it. Own savepoint: its failure
        // must never roll back the transition.
        // An approved text never gets the outbox: its late claim would mint a live-template 'pending_notify'.
        if (notifyCustomer === 'caller' && !cancelNoticeApproved) {
          try {
            // Key stays under email_key's varchar(60): 'cn-ci-' + UUID =
            // 42 chars (codex r8). The VALUE is the shared claim token so
            // partial series failures regroup with their successfully
            // claimed siblings instead of splitting into two notices.
            const outboxTs = cancelNoticeToken instanceof Date ? cancelNoticeToken : nextClaimTs();
            cancelNoticeOutboxTs = outboxTs;
            await t.transaction(async (osp) => {
              await osp('ops_email_send_state')
                .insert({ email_key: `cn-ci-${jobId}`, last_sent_at: outboxTs, updated_at: osp.fn.now() })
                .onConflict('email_key')
                .merge(['last_sent_at', 'updated_at']);
            });
          } catch (obErr) {
            logger.warn(`[job-status] caller-intent outbox write failed for ${jobId}: ${obErr.message}`);
          }
        }
        // Caller-owned transitions repair their claim too (codex r45+):
        // the route may die before handleCancellation, and the sweep's
        // late-claim would recreate the row as evidence-gated plain
        // 'pending', silently dropping the operator's notify intent.
        cancelNoticeCallerClaim = notifyCustomer === 'caller';
        logger.warn(`[job-status] cancellation-notice claim failed for ${jobId}: ${claimErr.message}`);
      }
    }

    return require('./scheduling/same-hour-tie-order').reconcileSameHourTiesOnStatusTransition(t, { toStatus, payloads: await buildPayloads(t, jobId, fromStatus, toStatus, transitionedBy) });
  }

  function emitBoth(customerId, customerPayload, adminPayload) {
    // Customer event first, then admin event. Order doesn't matter
    // semantically (different rooms, different payloads, different
    // consumers) but keeping a deterministic sequence makes log
    // ordering easier to follow.
    emitToCustomer(customerId, customerPayload);
    emitToAdmins(adminPayload);
    if (qualityDates) {
      // The row's own day is what changed; the batch caller refreshes it once.
      if (adminPayload?.scheduled_date) qualityDates.add(adminPayload.scheduled_date);
      return;
    }
    void require('./scheduling/quality-after-change').refreshScheduleQualityAfterChange({ jobId, trx })
      .catch(() => logger.error(`[job-status] route measurement failed for ${jobId}`));
  }

  function processCancelNoticeClaim() {
    // Post-commit best-effort attempt on the durably-claimed notice (codex
    // #3233 r4): the 'pending' claim committed WITH the transition inside
    // doWrites, so a crash here just leaves it for the 15-minute
    // reminder-cron sweep (sweepStaleCancellationClaims). This immediate
    // path sends only when delivery evidence ALREADY exists; a no-evidence
    // result stays pending rather than terminally suppressing — an
    // in-flight reminder is dispatched to the provider BEFORE its audit
    // row persists, and the sweep re-checks after the lease expires.
    // Evidence = THIS visit's messaging_audit_log rows (sms_log never
    // stores the visit id) with provider acceptance and a genuine Twilio
    // SID; sends predating the linkage close silently via the sweep.
    if (!cancelNoticeClaimTs && !cancelNoticeLateClaim && !cancelNoticeCallerClaim) return;
    void (async () => {
      try {
        if (!cancelNoticeClaimTs && cancelNoticeCallerClaim) {
          // Cycle fence (codex r15): a delayed worker from a PREVIOUS
          // cancellation cycle must not stamp (or consume the outbox of)
          // a restore-and-recancel's new cycle — proceed only while the
          // outbox row still carries THIS worker's token.
          const ownRow = await db('ops_email_send_state')
            .where({ email_key: `cn-ci-${jobId}` })
            .first('last_sent_at')
            .catch(() => null);
          if (!ownRow || !cancelNoticeOutboxTs
            || new Date(ownRow.last_sent_at).getTime() !== cancelNoticeOutboxTs.getTime()) return;
          // CLAIM-ONLY repair preserving the caller's notify intent as
          // durable 'pending_notify' — the route adopts it immediately
          // (ownable singleton) and the sweep settles it without
          // re-deriving delivery evidence if the route died. Never
          // worker-sends: caller-owned notices are the route's to send.
          // Reuse the route's SHARED series token when supplied (codex
          // #3238 r1): an independent timestamp would read as a foreign
          // owner to handleSeriesCancellation's adoption fence and block
          // the combined notice.
          const callerTs = cancelNoticeToken instanceof Date ? cancelNoticeToken : nextClaimTs();
          // Era fence applies to the caller repair too (codex #3238 r7).
          const eraOpen = await db('ops_email_send_state')
            .whereRaw("COALESCE((SELECT es.last_sent_at FROM ops_email_send_state es WHERE es.email_key = 'cancel-notice-hook-enabled-at'), '-infinity'::timestamptz) > COALESCE((SELECT ds.last_sent_at FROM ops_email_send_state ds WHERE ds.email_key = 'cancel-notice-hook-disabled-at'), '-infinity'::timestamptz)")
            .first(db.raw('1'))
            .catch(() => null);
          if (!eraOpen) return;
          // Merged-slot survivor check, same as the in-trx claim (codex
          // #3238 r2): if the customer still has a live visit at this
          // slot, the repaired claim must be terminal 'suppressed' — a
          // pending_notify would read as unconditional operator intent
          // and the sweep would text against a live visit.
          let repairState = 'pending_notify';
          try {
            const own = await db('appointment_reminders')
              .where({ scheduled_service_id: jobId })
              .first('customer_id', 'appointment_time');
            if (own) {
              const survivor = await db('appointment_reminders')
                .where({ customer_id: own.customer_id, appointment_time: own.appointment_time, cancelled: false })
                .whereNot('scheduled_service_id', jobId)
                .first('id');
              if (survivor) repairState = 'suppressed';
            }
          } catch (classifyErr) {
            // Classification failed — do NOT stamp (codex #3238 r3): a
            // defaulted pending_notify would read as unconditional
            // operator intent and could text against a live merged-slot
            // sibling. The marker stays unclaimed; the sweep's late-claim
            // recovers it evidence-gated, and silence beats a wrong text.
            logger.warn(`[job-status] caller claim repair classification failed for ${jobId}: ${classifyErr.message}`);
            return;
          }
          const repaired = await db('appointment_reminders')
            .where({ scheduled_service_id: jobId })
            .where(function claimable() {
              this.whereNull('cancellation_notice_at')
                .orWhere(function stale() {
                  this.whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
                    .where('cancellation_notice_at', '<', db.raw("now() - interval '15 minutes'"))
                    .whereRaw('NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.cancellation_notice_at = appointment_reminders.cancellation_notice_at AND sib.id <> appointment_reminders.id AND sib.cancellation_notice_state IN (\'pending\', \'pending_notify\'))');
                });
            })
            .whereRaw("EXISTS (SELECT 1 FROM scheduled_services ss WHERE ss.id = appointment_reminders.scheduled_service_id AND ss.status = 'cancelled')")
            // Current-interval fence (codex r16): a worker delayed across
            // an on-off-on cycle must not stamp a cancellation that
            // predates the CURRENT enable boundary; fail-closed when the
            // boundary is absent.
            .whereRaw("COALESCE((SELECT MAX(h.transitioned_at) FROM job_status_history h WHERE h.job_id = appointment_reminders.scheduled_service_id AND h.to_status = 'cancelled' AND h.from_status <> 'cancelled'), '-infinity'::timestamptz) >= COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-hook-enabled-at'), 'infinity'::timestamptz)")
            // Token fence IN the stamp (codex #3238 r17): the ownRow read
            // above is not atomic with this update — a restore-and-recancel
            // between them replaces the outbox token, and stamping the old
            // cycle's callerTs would read as a foreign owner to series
            // adoption. The claim lands only while the outbox still carries
            // THIS worker's exact token.
            .whereRaw('EXISTS (SELECT 1 FROM ops_email_send_state ob WHERE ob.email_key = ? AND ob.last_sent_at = ?)', [`cn-ci-${jobId}`, cancelNoticeOutboxTs])
            // Survivor guard IN the stamp (codex #3238 r4): a live
            // same-customer/same-slot sibling appearing between the
            // classification read and this update must void the
            // pending_notify — zero rows stamped leaves the marker
            // unclaimed for the evidence-gated late-claim.
            .modify((q) => {
              if (repairState === 'pending_notify') {
                q.whereRaw("NOT EXISTS (SELECT 1 FROM appointment_reminders sib2 WHERE sib2.customer_id = appointment_reminders.customer_id AND sib2.appointment_time = appointment_reminders.appointment_time AND sib2.cancelled = false AND sib2.scheduled_service_id IS DISTINCT FROM appointment_reminders.scheduled_service_id)");
              }
            })
            .update({ cancellation_notice_at: callerTs, cancellation_notice_state: repairState, updated_at: callerTs });
          // Consume the outbox ONLY when this repair actually recorded
          // the intent (codex r10): zero rows means the route's own
          // plain-pending claim won the race — the outbox must survive
          // so the sweep's upgrade pass can apply it if the route dies.
          if (repaired) {
            await db('ops_email_send_state')
              .where({ email_key: `cn-ci-${jobId}` })
              // Token-fenced (codex r15): never consume a newer cycle's row.
              .where('last_sent_at', cancelNoticeOutboxTs)
              .del()
              .catch(() => {});
          }
          return;
        }
        if (!cancelNoticeClaimTs && cancelNoticeLateClaim) {
          // In-trx claim failed (r20): take it now, outside the trx.
          const lateTs = nextClaimTs();
          const won = await db('appointment_reminders')
            .where({ scheduled_service_id: jobId })
            // Era fence (codex #3238 r7): a draining gate-on pod must not
            // late-claim after a newer disable was stamped — same guard
            // as the sweep's late-claim.
            .whereRaw("COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-hook-enabled-at'), '-infinity'::timestamptz) > COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-hook-disabled-at'), '-infinity'::timestamptz)")
            // Current-interval fence (codex r16): the cancellation itself
            // must fall within the current enable interval.
            .whereRaw("COALESCE((SELECT MAX(h.transitioned_at) FROM job_status_history h WHERE h.job_id = appointment_reminders.scheduled_service_id AND h.to_status = 'cancelled' AND h.from_status <> 'cancelled'), '-infinity'::timestamptz) >= COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-hook-enabled-at'), 'infinity'::timestamptz)")
            .where(function claimable() {
              this.whereNull('cancellation_notice_at')
                .orWhere(function stale() {
                  // Singleton-only (codex r21): stale shared groups are
                  // the sweep's — it recovers with the combined copy.
                  this.whereIn('cancellation_notice_state', ['pending', 'pending_notify'])
                    .where('cancellation_notice_at', '<', db.raw("now() - interval '15 minutes'"))
                    .whereRaw('NOT EXISTS (SELECT 1 FROM appointment_reminders sib WHERE sib.cancellation_notice_at = appointment_reminders.cancellation_notice_at AND sib.id <> appointment_reminders.id AND sib.cancellation_notice_state IN (\'pending\', \'pending_notify\'))');
                });
            })
            .update({ cancellation_notice_at: lateTs, cancellation_notice_state: 'pending', updated_at: lateTs });
          if (!won) return;
          cancelNoticeClaimTs = lateTs;
        }
        let delivered = await hasDeliveredVisitNotice(jobId);
        if (!delivered) {
          // Appointment EMAILS audit into customer_interactions, not
          // messaging_audit_log (codex r23).
          delivered = Boolean(await db('customer_interactions')
            .where({ interaction_type: 'email_outbound' })
            .whereRaw("metadata->>'scheduled_service_id' = ?", [String(jobId)])
            .whereRaw("metadata->>'status' = 'sent'")
            .first('id'));
        }
        if (!delivered) {
          // Legacy-grace (codex r15): rows created before the linkage
          // epoch have unlinked audits — judge announcement by the
          // reminder flags for that bounded window only.
          delivered = Boolean(await db('appointment_reminders')
            .where({ scheduled_service_id: jobId })
            // Self-calibrating epoch (codex r27) — see the sweep's leg.
            .whereRaw("created_at < (SELECT COALESCE((SELECT last_sent_at FROM ops_email_send_state WHERE email_key = 'cancel-notice-linkage-epoch'), 'infinity'))")
            .where(function announced() {
              this.where('reminder_72h_sent', true)
                .orWhere('reminder_24h_sent', true)
                .orWhere('confirmation_sent', true);
            })
            // Flags are bookkeeping — also require a REAL customer-level
            // reminder/confirmation SMS (codex r29).
            .whereRaw(`EXISTS (
              SELECT 1 FROM sms_log lsl
              WHERE lsl.customer_id = appointment_reminders.customer_id
                AND lsl.direction = 'outbound'
                AND lsl.twilio_sid ~ '^(SM|MM)'
                -- Per-FLAG correlation (codex r35): a confirmation flag is
                -- only announced by a confirmation SMS near registration
                -- (real bookings text within minutes; seeded rows never
                -- do), a reminder flag only by a reminder SMS inside the
                -- visit's own reminder window — an overlapping visit's
                -- SMS months apart can no longer be borrowed.
                AND (
                  (appointment_reminders.confirmation_sent = true
                    AND lsl.message_type = 'confirmation'
                    AND lsl.created_at BETWEEN appointment_reminders.created_at - interval '5 minutes'
                                           AND appointment_reminders.created_at + interval '1 hour')
                  OR ((appointment_reminders.reminder_72h_sent = true OR appointment_reminders.reminder_24h_sent = true)
                    AND lsl.message_type IN ('reminder_72h', 'appointment_reminder')
                    AND lsl.created_at BETWEEN appointment_reminders.appointment_time - interval '80 hours'
                                           AND appointment_reminders.appointment_time)
                )
            )`)
            .first('id'));
        }
        if (!delivered) return;
        const AppointmentReminders = require('./appointment-reminders');
        await AppointmentReminders.handleCancellation(jobId, { claimToken: cancelNoticeClaimTs });
      } catch (e) {
        logger.warn(`[job-status] cancellation-notice worker failed for ${jobId}: ${e.message}`);
      }
    })();
  }

  function processLegacyOutboundActivation() {
    // Post-commit, fire-and-forget: the transition already committed, and a
    // failed side effect must never unwind the status flip. The shared
    // helper is hook-first / stamp-on-success (Codex #3361 r4 P1): a crash
    // or transient core-leg failure here leaves customer_confirmed unset,
    // so ANY later touch of the row — another transition, a reschedule, a
    // pipeline reuse — retries the idempotent legs until they complete.
    if (!legacyOutboundActivationNeeded) return;
    void (async () => {
      try {
        const { activateLegacyOutboundReviewRowIfNeeded } = require('./outbound-review-confirm');
        await activateLegacyOutboundReviewRowIfNeeded(db, jobId, 'job-status-legacy-activation', {
          evidenceBookedAt: legacyCompletionEvidenceMoment,
        });
      } catch (e) {
        logger.warn(`[job-status] legacy outbound activation failed for ${jobId}: ${e.message}`);
      }
    })();
  }

  // Tech-facing cancel notice (tech-visit-notifications.js): the assigned
  // tech hears a cancel from any path — dispatch status, series, bulk,
  // customer, track-transitions. Both call sites below run after commit;
  // best-effort, silent for the actor's own cancel and while the gate is off.
  // Only a real transition notifies: a cancelled → cancelled retry re-runs
  // the idempotent side effects, not the card. `suppressTechNotice` is for
  // a caller whose cancel may still be compensated (the cancellation
  // processor reverts when the tech went live mid-request) — it sends the
  // notice itself once the cancel is known to stand.
  function notifyTechOfCancel(adminPayload) {
    if (suppressTechNotice) return;
    if (String(toStatus) !== 'cancelled' || String(fromStatus) === 'cancelled' || !adminPayload?.tech_id) return;
    // `trx` rides along: a savepoint's executionPromise resolves at savepoint
    // release, and the notice must wait for the OUTERMOST commit
    // (commitPromiseOf inside the service) — same rule as the dispatch
    // broadcast. With no trx it runs now (the write is already committed).
    void require('./tech-visit-notifications').notifyVisitCancelled({
      visitId: jobId, technicianId: adminPayload.tech_id, actorId: transitionedBy || null,
      snapshot: { date: adminPayload.scheduled_date, windowStart: adminPayload.window_start, windowEnd: adminPayload.window_end },
      previousStatus: fromStatus,
      trx: trx || null,
    });
  }

  function maybeReparkFollowupObligation() {
    // Cancelling/skipping/no-showing a completion-linked follow-up child
    // resurfaces the source visit's owed follow-up as a fresh dispatch
    // alert — the booking resolved it, and without this an ordinary
    // cancellation left the obligation with neither an appointment nor an
    // open alert (a no_show child likewise no longer covers it; Codex r3).
    // Runs POST-COMMIT, fire-and-forget: it must never block or poison the
    // cancellation transaction (an error inside a Postgres trx aborts every
    // later statement), and the park is dedup-guarded so a same-status
    // cancel re-send safely re-attempts it. Guarded here (the shared
    // status writer) so every transitionJobStatus caller is covered; the
    // one direct-update cancellation writer (Intelligence Bar
    // cancel_appointment) now routes through this writer too. Lazy
    // require: the module's dependency chain reaches back into job-status.
    const { handleFollowupChildCancellation, handleFollowupChildRevival } = require('./typed-followup-obligation');
    if (['cancelled', 'skipped', 'no_show'].includes(String(toStatus || ''))) {
      void handleFollowupChildCancellation({ jobId, toStatus }).catch((e) => {
        logger.warn(`[job-status] follow-up re-park hook failed for ${jobId}: ${e.message}`);
      });
      // A street-level address hold's review card closes with its visit
      // (cancelled / skipped): the office no longer has an address to confirm.
      // Gated on the card signal inside the helper; a no-op for every other visit.
      if (['cancelled', 'skipped'].includes(String(toStatus))) {
        void require('./street-level-hold').closeHoldCardForEndedVisit(jobId, toStatus).catch((e) => {
          logger.warn(`[job-status] street-level hold close failed for ${jobId}: ${e.code || e.name || 'error'}`);
        });
      }
      // Invoice void + inspection-credit reversal seam for every non-live
      // transition (Codex #3178 r25 P1): 'skipped' reached no route branch
      // that ran it, leaving a skipped visit's redeemed credit spendable
      // until the hourly sweep. Guarded HERE — the one shared status
      // writer — so no transition surface can forget it; the helper is
      // idempotent, so routes that also run it (cancel/no-show branches)
      // double-run safely. Post-commit by placement, best-effort by
      // contract.
      if (moneySeam !== 'caller') {
        void require('./invoice').voidOpenInvoicesForCancelledService(jobId).catch((e) => {
          logger.warn(`[job-status] non-live money seam failed for ${jobId}: ${e.message}`);
        });
      }
      // Visit-group seam (visit-group-scope.md §2): a cancelled/skipped
      // child leaves its group; the last remaining row dissolves it.
      // Guarded HERE — the one shared status writer — so no transition
      // surface can forget it. Gate-independent by design: existing visits
      // keep their lifecycle even if the creation gate is later unset.
      // Idempotent + best-effort inside the helper.
      if (['cancelled', 'skipped', 'no_show'].includes(String(toStatus || ''))) {
        void require('./visit-groups').handleChildTerminal(jobId).catch((e) => {
          logger.warn(`[job-status] visit-group terminal seam failed for ${jobId}: ${e.message}`);
        });
      }
    } else {
      // Reverse direction: a compensated cancellation (offboarding /
      // cancellation-processor revert a cancel when tracker state raced) or
      // any other transition back to a covering status re-covers the source
      // obligation — resolve the typed cards the re-park minted, or they
      // linger as false exceptions the reverse transition never cleans
      // (local Codex audit P1).
      void handleFollowupChildRevival({ jobId, toStatus }).catch((e) => {
        logger.warn(`[job-status] follow-up revival hook failed for ${jobId}: ${e.message}`);
      });
      // A cancelled / skipped street-level hold restored to a live status (a compensated
      // cancellation) gets its review card back — the close-on-cancel may have run first.
      // Gated on the card signal inside the helper; a no-op for every other visit.
      if (['cancelled', 'skipped'].includes(String(fromStatus || ''))) {
        void require('./street-level-hold').reopenHoldCardForRestoredVisit(jobId).catch((e) => {
          logger.warn(`[job-status] street-level hold reopen failed for ${jobId}: ${e.code || e.name || 'error'}`);
        });
      }
    }
  }

  if (trx) {
    // Caller-owned trx. Do the writes; defer both emits until the enclosing
    // transaction and savepoint settle (savepoint-safe via enclosingCommitPromise).
    const { customerId, customerPayload, adminPayload, cancelAutofillGeneration } = await doWrites(trx);
    const commitPromise = enclosingCommitPromise(trx);
    if (commitPromise) {
      commitPromise
        .then(() => {
          emitBoth(customerId, customerPayload, adminPayload);
          maybeReparkFollowupObligation();
          notifyTechOfCancel(adminPayload);
          runCancelAutofillHook(jobId, fromStatus, toStatus, { suppressCancelAutofill, generation: cancelAutofillGeneration });
          processCancelNoticeClaim();
          processLegacyOutboundActivation();
        })
        .catch(() => {
          // Rollback path. Caller will see the rejection on their
          // db.transaction() promise; we just suppress both emits.
        });
    } else {
      // Defensive: some Knex test harnesses may pass a bare object as
      // trx. Fall back to inline emit (caller is responsible for
      // commit ordering in that case).
      logger.warn('[job-status] trx.executionPromise missing — emitting inline (test harness?)');
      emitBoth(customerId, customerPayload, adminPayload);
    }
    return { customerPayload, adminPayload };
  }

  // No outer trx — own the lifecycle end-to-end.
  let captured;
  await db.transaction(async (innerTrx) => {
    captured = await doWrites(innerTrx);
  });
  // trx committed by here.
  emitBoth(captured.customerId, captured.customerPayload, captured.adminPayload);
  maybeReparkFollowupObligation();
  notifyTechOfCancel(captured.adminPayload);
  runCancelAutofillHook(jobId, fromStatus, toStatus, { suppressCancelAutofill, generation: captured.cancelAutofillGeneration });
  processCancelNoticeClaim();
  processLegacyOutboundActivation();
  return { customerPayload: captured.customerPayload, adminPayload: captured.adminPayload };
}

function emitToCustomer(customerId, payload) {
  // A status change (a cancel, a no-show, a completion) reaches the Lock Screen visit card too
  // (GATE_VISIT_LIVE_ACTIVITY; off = nothing).
  visitLiveActivity.poke(payload?.job_id);
  const io = getIo();
  if (!io) {
    logger.warn('[job-status] io not initialized; skipping customer broadcast');
    return;
  }
  io.to(customerRoom(customerId)).emit(CUSTOMER_EVENT, payload);
}

function emitToAdmins(payload) {
  const io = getIo();
  if (!io) {
    logger.warn('[job-status] io not initialized; skipping admin broadcast');
    return;
  }
  io.to(ADMIN_ROOM).emit(ADMIN_EVENT, payload);
  // GATE_TECH_LOGIN_PRIVACY: the visit's own technician hears a refetch ping,
  // ids and status only. The room above is office-only with the gate on.
  pingTechnicianRooms(io, ADMIN_EVENT, {
    payload: payload?.job_id ? { job_id: payload.job_id, status: payload.status, tech_id: payload.tech_id || null } : null,
    techIds: [payload?.tech_id],
  });
}

// Terminal visit statuses are one-way (#2717 server hardening). The status
// routes read fromStatus fresh from the row, and transitionJobStatus has no
// transition matrix — only the atomic WHERE guard — so without a route-level
// check a stale board on another device could flip a completed compliance
// visit to cancelled hours after the work was done. no_show keeps its own
// bespoke guards in the routes (distinct codes/messages predate this).
//
// Scope: this conflicts ONLY on a DIFFERENT target status. A same-status
// re-send deliberately passes through (returns null) so the route reruns
// its idempotent post-commit machinery — retrying `cancelled` after a
// partial failure must still re-drive invoice voiding / reminder handling /
// track cancellation, exactly as it did before this guard existed
// (Codex P2 on #2732). Reactivating a visit means booking a new one — no
// un-cancel flow exists in the portal.
const ONE_WAY_FROM_STATUSES = new Set(['completed', 'cancelled', 'skipped']);

function evaluateTerminalTransition(fromStatus, toStatus) {
  const from = String(fromStatus || '').toLowerCase();
  if (!ONE_WAY_FROM_STATUSES.has(from)) return null;
  if (String(toStatus || '').toLowerCase() === from) return null;
  return { conflict: true, status: from };
}

// Target statuses the two bare status routes (admin-schedule PUT /:id/status,
// admin-dispatch PUT /:serviceId/status) accept from ANY caller
// (r1-sched-routes-2; shared here after the pre-push fallback audit on PR
// #4673 found the dispatch route without it): 'pending' and 'rescheduled'
// are not among them — un-confirming or hand-stamping a reschedule outside
// the reschedule engine's side effects is not a supported transition on a
// bare status route (self-serve/staff reschedule always goes through
// SmartRebooker), and neither is any value outside the scheduled_services
// status enum. 'completed' / 'cancelled' / 'no_show' pass the allow-list so
// each route's own explicit guard can redirect or gate them.
const STATUS_ROUTE_ALLOWED_TARGETS = new Set([
  'confirmed', 'en_route', 'on_site', 'skipped', 'no_show', 'cancelled', 'completed',
]);

// Read-only preview of what processCancelNoticeClaim (above, inside
// transitionJobStatus) would do for THIS visit if it were cancelled right
// now — for a caller (the Intelligence Bar cancel_appointment confirmation
// card, appointment-cancel-impact.js) that needs to DISCLOSE the real
// hook's outcome before committing anything, never silently suppress it
// (the 2026-08-05 fix, GATE_CANCEL_NOTICE_HOOK, exists precisely so a
// cancellation surface can't go silent on the customer).
//
// Mirrors only the ONE condition that is a process-level value and
// therefore CANNOT change between this preview and the moment the cancel
// actually commits: whether the gate is on at all. Every DB-backed
// condition is mutable within that window and must never ground a 'none'
// (Codex round-2 P1: a "merged-slot survivor" can appear/disappear before
// commit; Codex round-3 P1: so can the `appointment_reminders` row itself —
// the reminder self-healer (server/services/appointment-reminders.js) can
// insert a missing row for this visit between ANY read here and the hook's
// own in-transaction claim, so "no row right now" is not evidence the hook
// has nothing to claim at commit time either). 'none' only when the gate
// is off (no claim is ever minted, in any transaction, ever); 'may_send'
// otherwise — this function never claims to know WHEN a text goes out, or
// whether any DB-backed condition will still read the same at commit, so a
// card showing 'may_send' can never under-disclose a real send.
async function previewCancellationNoticeVerdict(scheduledServiceId) {
  const { isEnabled } = require('../config/feature-gates');
  return isEnabled('cancelNoticeHook') ? 'may_send' : 'none';
}

module.exports = {
  nextClaimTs,
  transitionJobStatus,
  STATUS_ROUTE_ALLOWED_TARGETS,
  evaluateTerminalTransition,
  previewCancellationNoticeVerdict,
  CUSTOMER_EVENT,
  ADMIN_EVENT,
  ADMIN_ROOM,
  customerRoom,
  _test: {
    buildCustomerEta,
    emitToAdmins,
    runCancelAutofillHook,
  },
};
