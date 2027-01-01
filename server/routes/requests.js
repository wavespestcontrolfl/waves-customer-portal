const express = require('express');
const router = express.Router();
const Joi = require('joi');
const rateLimit = require('express-rate-limit');
const db = require('../models/db');
const { authenticate, authenticateAllowInactive, isCancelledCustomerRow } = require('../middleware/auth');
const logger = require('../services/logger');
// Fire ants the lawn plan covers book as the lawn re-service, whichever box the customer picked (owner 2027-01-01).
const { laneForFireAntReport } = require('../services/reservice-scheduler');
const { raiseAdminAlert, cutAtWord, firstSentence, MAX_HEADLINE_CHARS, MAX_WHY_CHARS } = require('../services/admin-alert-compose');
const { sendCustomerMessage } = require('../services/messaging/send-customer-message');
// A non-GSM first name (Á) would flip the whole confirmation text to UCS-2
// and past two segments — fold it before rendering (codex pre-push P1).
const { gsmSafeName } = require('../services/messaging/gsm-normalize');
const { renderRequiredSmsTemplate } = require('../services/sms-template-renderer');
const AccountMembershipEmail = require('../services/account-membership-email');
const { processCancellationRequest, PORTAL_CANCEL_REASON_PREFIX } = require('../services/cancellation-processor');
const { sendCancellationConfirmations } = require('../services/cancellation-confirmations');
const { onlyStaleVisitErrorsLeft } = require('../services/cancellation-stale-visit-verdict');
const { hasCancellableWork } = require('../services/cancellation-eligibility');
const { isSecondarySelection } = require('../services/account-properties');
const { sessionRecordScope } = require('../services/contact-session-projection');
const { rejectContactCancellation, shouldOfferReservicePicker } = require('../services/contact-access-grants');
const { contactSenderOf } = require('../services/service-contact-events');
const CancellationResolution = require('../services/cancellation-resolution');
const { REASON_CODE_VALUES } = require('../services/cancellation-resolution/reason-codes');
const { situationalHardStop } = require('../services/cancellation-resolution/resolve');
const { etDateString } = require('../utils/datetime-et');
const { isEnabled } = require('../config/feature-gates');
const { requestPhotoIdEvidence } = require('../services/customer-photo-id-evidence');

// Shape the portal reads to render the truthful post-submit state (H0).
// `processed` is true only when the processor reports a clean, churned run;
// `confirmation` names the channel that actually accepted the confirmation
// ('sms' | 'email') or null when none was sent from this response.
// `effectiveDate` is the ET calendar date the cancellation took effect —
// the ORIGINAL request's date on retries, so a next-day retry never says
// "as of today".
// `confirmationChannels` (additive) lists EVERY channel that accepted —
// a customer-initiated cancel sends both, and the portal copy must name
// only what was actually accepted (codex pre-push P1: "text and email"
// on an sms-only outcome).
// Scope a cancellation request was COMMITTED with — retries and repairs
// must never widen an empty response into a whole-account churn (codex r1
// P1: the 60s dedupe re-ran without families). The case row is the durable
// record (empty scope = whole account, exactly as committed); no case = unknown.
// Its reason_code is the pick the customer made THEN: a retry body's pick may
// differ or be missing, and it must not become the churn reason. A case a
// retry built is flagged (retryBuilt) — see retryInputs.
async function committedCaseFor(serviceRequestId) {
  try {
    const row = await db('cancellation_cases').where({ service_request_id: serviceRequestId }).first('scope', 'reason_code', 'snapshot');
    if (!row) return null; // case write failed or not yet landed — fail closed (codex P0)
    const scope = typeof row.scope === 'string' ? JSON.parse(row.scope) : row.scope;
    const snapshot = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : row.snapshot;
    return {
      scope: Array.isArray(scope) ? scope.filter(Boolean) : [],
      reasonCode: row.reason_code || null,
      // Inserted by a retry (the original writes were lost): its scope and
      // pick are retry input, not the customer's submission.
      retryBuilt: !!(snapshot && snapshot.written_on_retry === true),
    };
  } catch (err) {
    logger.warn(`[requests] scope recovery failed for request ${serviceRequestId}: ${err.message}`);
    return null; // unknown — caller must fail safe, never assume whole account
  }
}

// What the customer SUBMITTED with a cancel request: its scope ([] = whole
// account), reason pick (null = none) and incident flags, written to its
// metadata at creation. Retries and repairs read this, never their own body.
// null = a request from before submissions were recorded (all unknown).
function submittedCancel(requestRow) {
  let meta = null;
  try {
    meta = typeof requestRow.metadata === 'string' ? JSON.parse(requestRow.metadata) : requestRow.metadata;
  } catch { meta = null; }
  const sub = meta && meta.cancelSubmission;
  if (!sub || typeof sub !== 'object' || !Array.isArray(sub.scope)) return null;
  return {
    scope: sub.scope.filter(Boolean),
    reasonCode: sub.reasonCode || null,
    adverseEvent: sub.adverseEvent === true,
    safetyComplaint: sub.safetyComplaint === true,
  };
}

// The scope and churn pick a retry runs with, or null = unknown (the retry
// parks; never widen to the whole account — codex P0). The original case
// holds the scope the processor ran with. A case a retry built holds retry
// input, so only the recorded submission counts; an older request has none.
function retryInputs(committed, submitted) {
  if (!committed) return null;
  if (!committed.retryBuilt) return { scope: committed.scope, churnReasonCode: submitted ? submitted.reasonCode : committed.reasonCode };
  if (!submitted) return null;
  return { scope: submitted.scope, churnReasonCode: submitted.reasonCode };
}

// A case rebuilt on a retry: the original submission's scope, pick and
// incident verdict. An unknown submission gets none of them (the case is
// marked written_on_retry, so a later retry parks on it).
function rebuiltCaseInputs(value, submitted) {
  if (!submitted) return { families: [], value: { ...value, reasonCode: null }, resolution: null };
  return {
    families: submitted.scope,
    value: { ...value, reasonCode: submitted.reasonCode },
    resolution: situationalHardStop(submitted.reasonCode, { adverseEvent: submitted.adverseEvent, safetyComplaint: submitted.safetyComplaint }),
  };
}

// The ONE definition of "this cancellation is done": the processor reported
// ok and either churned the account or wound down the selected families.
// Every writer that depends on completion (case promotion, ticket close, the
// office alert) reads this, and the customer verdict below builds on it — a
// churn-only reading in one place let a clean
// scoped retry close its ticket while its case stayed 'open' (codex P1).
function cancellationCompleted(result) {
  return !!(result && result.ok && (result.churned || result.scopedWoundDown));
}

// What the CUSTOMER is told (the confirmation text + email and the post-submit
// screen): done when the cancel completed, and also when a WHOLE-PLAN cancel
// churned the account and the only errors are visits stuck "on site" from an
// earlier day (owner 2026-10-30, the rule the admin Cancel plan path uses).
// Whole-plan only here: a scoped cancel never churns, and its retry replies
// cannot always name the families that stopped and stay, so a scoped run with
// a stale visit keeps the by-hand copy. The office side still reads
// cancellationCompleted: the ticket stays 'new', the case stays open and the
// review alert still fires, so the stuck visit gets closed out.
function cancellationConfirmedToCustomer(result) {
  return cancellationCompleted(result) || !!(result && result.churned && onlyStaleVisitErrorsLeft(result));
}

// The account's state AFTER a retry ran: req.customer is the auth-time
// snapshot, and a whole-plan cancel may have committed since. A failed or
// empty read falls back to the snapshot.
async function accountCancelledNow(customer) {
  try {
    const row = await db('customers').where({ id: customer.id }).first('active', 'pipeline_stage');
    return isCancelledCustomerRow(row || customer);
  } catch (err) {
    logger.warn(`[requests] account state re-read failed: ${err.message}`);
    return isCancelledCustomerRow(customer);
  }
}

// accountCancelled: the route KNOWS the account is a processed cancellation
// (auth's isCancelledCustomerRow: active false + churned). A retry may replay
// an older SCOPED request whose result says churned:false, so the reply
// states the account's real state. An account inactive for another reason
// (not churned) is not reported as churned.
function cancellationOutcome(result, confirmation, effectiveAt, confirmationChannels = [], { accountCancelled = false } = {}) {
  let effectiveDate = null;
  try {
    const at = effectiveAt ? new Date(effectiveAt) : new Date();
    effectiveDate = Number.isNaN(at.getTime()) ? etDateString() : etDateString(at);
  } catch (err) {
    effectiveDate = null;
  }
  return {
    // Scoped cancels never churn — "processed" means the selected families'
    // visits are pulled AND the remaining plan repriced (codex r1 P2: the
    // portal showed the manual-closeout copy while the scoped SMS said done).
    // Same customer verdict as the confirmation text, so the screen and the
    // text agree on a run whose only errors are stale stuck visits.
    processed: cancellationConfirmedToCustomer(result),
    // The server's ACTUAL churn state, independent of `processed` (codex GH
    // #3671 r28 P1): the churn write runs FIRST, so a later best-effort
    // step failing (an in-progress visit needing manual handling) returns
    // churned:true, ok:false — the account is already inactive and the
    // portal must refresh its auth snapshot even though the request is
    // parked for office review.
    churned: !!(result && result.churned) || accountCancelled,
    visitsPulled: result ? Number(result.cancelledCount) || 0 : 0,
    confirmation: confirmation || null,
    confirmationChannels: Array.isArray(confirmationChannels) ? confirmationChannels.filter(Boolean) : [],
    effectiveDate,
    // Scoped cancels report exactly what stopped and what stays, on EVERY
    // reply: a dedupe retry without them rendered a one-service cancel as
    // "your plan is cancelled". A repair-only retry knows the scope but not
    // the continuing families (remaining []).
    scope: Array.isArray(result?.scope) ? result.scope : [],
    remaining: Array.isArray(result?.remaining) ? result.remaining : [],
    ...(result?.tierAfter !== undefined ? { tierBefore: result.tierBefore, tierAfter: result.tierAfter } : {}),
  };
}
const {
  MAX_PHOTOS,
  MAX_ENCODED_PHOTO_CHARS,
  validateRequestPhotos,
} = require('../utils/request-photo-validation');

const VALID_CATEGORIES = ['pest_issue', 'lawn_concern', 'add_service', 'schedule_change', 'billing', 'cancellation', 'pause', 'upgrade', 'other'];
const VALID_URGENCIES = ['routine', 'urgent'];
const VALID_LOCATIONS = ['front_yard', 'back_yard', 'side_yard', 'inside_home', 'garage_lanai', 'garden_beds', 'other'];

// Throttle creates per authenticated customer — POST fans out two SMS messages,
// so we want stricter scoping than the global /api limiter.
const createLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.customer && req.customer.id) || req.ip,
  message: { error: 'Too many service requests submitted. Please wait before sending another or call our office.' },
});

const createSchema = Joi.object({
  category: Joi.string().valid(...VALID_CATEGORIES).required(),
  subject: Joi.string().trim().min(1).max(200).required(),
  description: Joi.string().trim().allow('').max(500).optional(),
  urgency: Joi.string().valid(...VALID_URGENCIES).optional(),
  // The portal sends null when no location chip is tapped (it's optional in
  // the UI) — without .allow(null, '') that payload 400s and the request is
  // never created.
  locationOnProperty: Joi.string().valid(...VALID_LOCATIONS).allow(null, '').optional(),
  source: Joi.string().trim().max(50).optional(),
  type: Joi.string().trim().max(50).optional(),
  // The portal's own pricing assistant and tier explorer file their request through this endpoint with a GENERATED description that
  // holds prices; they name themselves here. Nothing else sets it.
  flow: Joi.string().valid('pricing_assistant', 'tier_explorer').optional(),
  // The saved property the customer SAW this ticket filed under
  // (GATE_APP_PROPERTY_SCOPE, uncapped codex r1o P1): the server refuses the
  // ticket when its resolved scope names a different house — the selected
  // house was retired after the overlay loaded and the middleware fell back
  // to the primary. Optional: older clients and profile-mode sessions send
  // nothing and keep today's path.
  expectedPropertyId: Joi.string().trim().max(64).allow(null, '').optional(),
  photos: Joi.array().items(Joi.string().max(MAX_ENCODED_PHOTO_CHARS)).max(MAX_PHOTOS).optional(),
  photoIdSource: Joi.object({
    type: Joi.string().valid('pest', 'lawn', 'tree_shrub').required(),
    id: Joi.string().guid().required(),
    photoIds: Joi.array().items(Joi.string().guid()).unique().max(MAX_PHOTOS).default([]),
  }).optional(),
  // Cancellation resolution engine (PR E, GATE_CANCEL_FLOW_V2) — additive,
  // all optional so every existing client payload validates unchanged. The
  // structured v2 reason + the card the customer saw and what they did with
  // it; recorded on the cancellation_cases row, never trusted for money
  // (offer grants re-derive eligibility server-side in C1).
  reasonCode: Joi.string().valid(...REASON_CODE_VALUES).optional(),
  resolutionTemplateId: Joi.string().trim().max(60).optional(),
  resolutionOutcome: Joi.string().valid('shown', 'accepted', 'declined').optional(),
  // The same scope/context the preview took, so the commit-time recompute
  // resolves the SAME situation the customer was shown (families intersect
  // server-derived ownership; the address is re-validated server-side).
  families: Joi.array().items(Joi.string().trim().max(64)).max(8).optional(),
  newAddress: Joi.string().trim().max(400).optional(),
  competitorQuote: Joi.boolean().optional(),
  adverseEvent: Joi.boolean().optional(),
  safetyComplaint: Joi.boolean().optional(),
});

// Strip any HTML-ish characters before storage so admin/UI surfaces can never
// render injected markup, regardless of the client renderer.
function stripHtml(s) {
  return String(s || '').replace(/[<>]/g, '');
}

// Cancellation moving-branch address verdict (PR E): the TRANSFER card only
// appears on a fully accepted in-area validation (validated_accept /
// corrected); an accepted OUT-of-area address is the clean-cancel hard stop;
// anything partial (ambiguous, missing component, confirm-needed,
// API-unavailable) resolves to null → no card, no hard stop. The rule lives in
// services/move-address-verdict.js, shared with the moving link flow.
const { cancelMoveAddressVerdict } = require('../services/move-address-verdict');

// Durable cancellation case (PR E) — idempotent per request id, best-effort:
// a case failure never blocks or un-reports a cancel. Called from the fresh
// create AND both retry branches, so a transient insert failure on the first
// submit is repaired by any retry.
async function recordCancellationCase({ customerId, requestId, value = {}, families = [], snapshot = null, resolution = null, resolutionOutcome = null, processed = false, reasonText = null }) {
  if (!CancellationResolution.cancelFlowV2Enabled()) return;
  try {
    await CancellationResolution.openCancellationCase({
      customerId,
      serviceRequestId: requestId,
      families,
      reasonCode: value.reasonCode || null,
      reasonText,
      resolution,
      resolutionOutcome,
      snapshot: snapshot || {},
      processed,
    });
  } catch (caseErr) {
    logger.warn(`Cancellation case write failed for request ${requestId}: ${caseErr.message}`);
  }
}

// A cleanly processed portal cancellation leaves nothing for the office to
// do, so the ticket closes itself — the same close the admin Cancel plan
// commit already makes on its own row. Without it the row sat 'new' forever
// and the end-of-day digest listed a handled cancel as a rotting ticket
// (2026-09-10: a cancel the processor finished in seconds showed as 19d
// unworked). A partial or errored run stays 'new' on purpose: that is the
// repairable row the dedupe/inactive retry paths and the office review need.
// Best-effort: a lost close only costs a stale digest line, never the cancel.
// Guarded on status='new' so a staff transition that already happened wins.
async function closeProcessedCancellation(requestId, result) {
  if (!cancellationCompleted(result) || (result.errors && result.errors.length)) return false;
  try {
    const now = new Date();
    const closed = await db('service_requests').where({ id: requestId, status: 'new' })
      .update({ status: 'resolved', resolved_at: now, updated_at: now });
    if (!closed) logger.warn(`Processed cancellation ${requestId} was not 'new' at close — left as is`);
    return !!closed;
  } catch (closeErr) {
    logger.warn(`Processed cancellation close failed for request ${requestId}: ${closeErr.message}`);
    return false;
  }
}

// =========================================================================
// POST /api/requests — Create a new service request
// =========================================================================
// authenticateAllowInactive (NOT authenticate): the cancellation auto-processor
// churns the account (active=false) mid-flight, so a client retry after a lost
// response would otherwise 401 before reaching the dedupe/repair sweep below.
// The gate right after validation keeps every OTHER category blocked for
// inactive accounts, matching the strict middleware's behavior.
function formatTicketProperty(p) {
  return {
    id: String(p.id),
    isPrimary: p.is_primary === true,
    label: p.label || null,
    address: [p.address_line1, p.address_line2].filter(Boolean).join(' ')
      + (p.city ? `, ${p.city}` : '') + (p.state || p.zip ? `, ${[p.state, p.zip].filter(Boolean).join(' ')}` : ''),
  };
}

function fallbackScopeFromRequest(req) {
  if (req.property && String(req.property.customer_id || req.customer.id) === String(req.customer.id)) {
    return {
      forbidden: false,
      requestScope: undefined,
      requestProperty: formatTicketProperty(req.property),
      resolvedPropertyId: String(req.property.id),
      secondarySelection: req.property.is_primary !== true,
    };
  }
  return { forbidden: false, requestScope: undefined, requestProperty: null, resolvedPropertyId: null, secondarySelection: false };
}

function contactScopeDenied(isContact, scope) {
  return isContact && (!scope || scope.closed || (scope.scoped && !scope.property));
}

async function resolveCreateRequestScope(req, value) {
  const isContact = Boolean(req.contactSession);
  try {
    const scope = await sessionRecordScope(req);
    if (contactScopeDenied(isContact, scope)) return { forbidden: true };
    const hasProp = Boolean(scope && scope.enabled && scope.property);
    return {
      forbidden: false,
      requestScope: scope,
      secondarySelection: isSecondarySelection(scope),
      resolvedPropertyId: hasProp ? String(scope.property.id) : null,
      requestProperty: hasProp && scope.scoped ? formatTicketProperty(scope.property) : null,
    };
  } catch (scopeErr) {
    if (isContact || value.photoIdSource) throw scopeErr;
    logger.warn(`Property scope check failed for ${req.customer.id}: ${scopeErr.message}`);
    return fallbackScopeFromRequest(req);
  }
}

router.post('/', authenticateAllowInactive, createLimiter, rejectContactCancellation, async (req, res, next) => {
  try {
    const { value, error } = createSchema.validate(req.body, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });

    const { category, subject, description, urgency, locationOnProperty, photos, expectedPropertyId } = value;

    if (req.customerInactive && category !== 'cancellation') {
      return res.status(401).json({ error: 'Customer not found or inactive' });
    }
    const validUrgency = urgency || 'routine';
    const validLocation = locationOnProperty || null;

    const cleanSubject = stripHtml(subject);
    const cleanDescription = stripHtml(description || '');
    // Families a scoped (per-service) cancel is limited to; [] = whole plan.
    let scopedFamilies = [];

    // Reject the whole submission when an attachment is unreadable or too
    // large. Silently dropping a photo makes the customer believe staff saw
    // evidence that was never persisted.
    const photoValidation = validateRequestPhotos(photos);
    if (!photoValidation.ok) {
      return res.status(photoValidation.status).json({
        error: photoValidation.error,
        ...(Number.isInteger(photoValidation.photoIndex)
          ? { photoIndex: photoValidation.photoIndex }
          : {}),
      });
    }
    let photoData = photoValidation.photos;

    const resolvedScope = await resolveCreateRequestScope(req, value);
    if (resolvedScope.forbidden) {
      return res.status(403).json({ error: 'Property is not available for this account' });
    }
    const { requestScope, secondarySelection, resolvedPropertyId, requestProperty } = resolvedScope;
    // The house the customer saw must be the house this ticket binds to
    // (uncapped codex r1o P1). Fail CLOSED on a mismatch: a schedule-change
    // ticket stored and announced for the fallback address is worse than a
    // retry. 409 (not 4xx-validation) so the client refreshes its selection.
    if (expectedPropertyId && String(expectedPropertyId) !== String(resolvedPropertyId || '')) {
      return res.status(409).json({
        error: 'Your property selection changed. Please check the property shown and try again.',
        code: 'property_selection_stale',
      });
    }
    if (value.photoIdSource && !isEnabled('customerPhotoId')) return res.status(404).json({ error: 'Photo ID not found.' });
    // Lightweight server-side dedupe — reject identical create within 60s
    const dupeWindow = new Date(Date.now() - 60 * 1000);
    const dupeQuery = db('service_requests')
      .where({ customer_id: req.customer.id, category, subject: cleanSubject });
    // Same subject at a DIFFERENT saved property is a different ticket
    // (only once a saved property is in play — single-home and gate-off
    // sessions keep today's exact dedupe).
    if (requestProperty) dupeQuery.whereRaw("COALESCE(metadata->>'propertyId', '') = ?", [requestProperty.id]);
    // Two different Photo IDs with the same prefilled subject are not retries.
    if (value.photoIdSource) dupeQuery.whereRaw("metadata->'photoIdSource'->>'id' = ?", [value.photoIdSource.id]);
    const dupe = await dupeQuery
      .where('created_at', '>=', dupeWindow)
      .first();
    if (dupe) {
      // A deduped CANCELLATION retry must still re-run the processor: the
      // first submit's best-effort processing may have partially failed, and
      // returning "success" here without re-running would leave visits/billing
      // in the failed state until staff intervene. The processor is idempotent
      // (already-cancelled visits and an already-churned account are no-ops),
      // so a clean first run makes this a cheap sweep. No new admin alert —
      // the original request's alert already carries the review flag.
      let retryOutcome = null;
      if (category === 'cancellation') {
        // The ORIGINAL submission, for the churn reason and a rebuilt case.
        const submitted = submittedCancel(dupe);
        try {
          const inputs = retryInputs(await committedCaseFor(dupe.id), submitted);
          if (inputs === null) throw new Error('scope unrecoverable — retry skipped');
          const recoveredScope = inputs.scope;
          const { acquireCancelCommitLock, adminCoverageBoundaryInForce } = require('../services/admin-cancellation');
          // Same customer-scoped lock as the admin commit: an unlocked
          // portal run racing an admin end_of_coverage confirm can pull the
          // paid visits the admin sweep is deliberately keeping. Busy or
          // unacquirable throws into this catch — the request parks for
          // review instead of processing unlocked.
          const releaseCancelLock = await acquireCancelCommitLock(req.customer.id);
          let retry;
          try {
            // Checked INSIDE the lock: an admin end_of_coverage decision
            // governs this account — its paid covered visits are
            // deliberately retained, and this replay carries no boundary.
            // The lock only serializes; a decision landing between this
            // request's reads and the lock, or a portal row parked behind
            // that commit, is reconciled here. Park (the durable row +
            // alert stand; staff already own the cancel).
            if (await adminCoverageBoundaryInForce(req.customer.id)) throw new Error('admin end-of-coverage cancellation in force — retry parked');
            retry = await processCancellationRequest({
              customerId: req.customer.id,
              reason: `${PORTAL_CANCEL_REASON_PREFIX} ${dupe.id}`,
              requestId: dupe.id,
              families: recoveredScope,
              churnReasonCode: inputs.churnReasonCode,
              churnReasonText: dupe.description || null,
            });
          } finally { await releaseCancelLock(); }
          retryOutcome = retry;
          logger.info(
            `Re-ran cancellation processing for deduped request ${dupe.id}: ok=${retry.ok}` +
              (retry.ok ? '' : ` (errors: ${retry.errors.join(', ')})`)
          );
        } catch (retryErr) {
          logger.error(`Deduped cancellation re-processing failed for ${dupe.id}: ${retryErr.message}`);
        }
        // Promote the original request's case to committed if this retry
        // completed the cancel. When the original writes BOTH failed and no
        // case row exists at all, the request's recorded submission rebuilds
        // it (scope, pick, incident verdict) — never this retry's body, which
        // a later retry would trust. openCancellationCase only fills MISSING
        // fields, so an intact original record is never overwritten.
        // The post-churn snapshot is marked degraded (tier/rate already
        // cleared, no card can be reconstructed) and written_on_retry.
        const rebuilt = rebuiltCaseInputs(value, submitted);
        await recordCancellationCase({
          customerId: req.customer.id,
          requestId: dupe.id,
          value: rebuilt.value,
          families: rebuilt.families, // the submission's; never retry input
          reasonText: dupe.description || null,
          // Situational hard stops (adverse event / safety complaint) are
          // derivable from reason+context alone — reconstruct them so a
          // repaired-from-nothing case still reaches the incident lane.
          resolution: rebuilt.resolution,
          snapshot: { written_on_retry: true, degraded: true },
          processed: cancellationCompleted(retryOutcome),
        });
        // A retry that completed a partial first run closes the ticket too.
        if (await closeProcessedCancellation(dupe.id, retryOutcome)) {
          dupe.status = 'resolved';
        }
      }
      return res.status(200).json({
        success: true,
        deduped: true,
        request: {
          id: dupe.id,
          category: dupe.category,
          subject: dupe.subject,
          description: dupe.description,
          urgency: dupe.urgency,
          locationOnProperty: dupe.location_on_property,
          status: dupe.status,
          photoCount: Array.isArray(dupe.photos) ? dupe.photos.length : 0,
          createdAt: dupe.created_at,
        },
        // A retry is still a truthful outcome (H0): the sweep above is the
        // authority on whether the plan is closed. No confirmation is sent
        // from this branch — the original request's already went out.
        // An account cancelled since the original submit says so
        // (accountCancelled), like the inactive-account branch below.
        ...(category === 'cancellation' ? { cancellation: cancellationOutcome(retryOutcome, null, dupe.created_at, [], { accountCancelled: await accountCancelledNow(req.customer) }) } : {}),
      });
    }

    // A retry already has copied evidence; only a new request needs storage.
    if (value.photoIdSource) {
      const evidence = await requestPhotoIdEvidence(req, value.photoIdSource, requestScope);
      if (evidence.error) return res.status(evidence.status).json({ error: evidence.error });
      if (evidence.missingPhotos && !photoData.length) {
        return res.status(409).json({ error: 'Original photos are unavailable. Please attach a new photo to your request.' });
      }
      const combined = validateRequestPhotos([...photoData, ...evidence.photos]);
      if (!combined.ok) return res.status(combined.status).json({ error: combined.error });
      photoData = combined.photos;
    }

    // An INACTIVE account never creates a fresh request: the allow-inactive
    // auth exists solely so a churned customer's retry can reach the
    // idempotent repair, and an unexpired portal JWT must not keep minting
    // service_requests rows / admin alerts / SMS for days after churn.
    // Outside the 60s dedupe window, re-run the repair against their most
    // recent cancellation request and answer with that row; with no prior
    // cancellation request on file there is nothing to repair — reject like
    // the strict middleware would have.
    if (req.customerInactive) {
      const priorCancellation = await db('service_requests')
        .where({ customer_id: req.customer.id, category: 'cancellation' })
        // PORTAL-originated only: after an admin end_of_coverage cancel the
        // account is inactive while its prepaid visits deliberately stay
        // scheduled — re-running the ADMIN request's whole-account scope
        // from here (without its keepThrough/keepVisitIds boundary) would
        // pull every retained paid visit. Admin repairs run through the
        // admin commit path, which restores the durable boundary.
        .where((qb) => { qb.whereNull('source').orWhereNot('source', 'admin'); })
        .orderBy('created_at', 'desc')
        .first();
      if (!priorCancellation) {
        return res.status(401).json({ error: 'Customer not found or inactive' });
      }
      let retryOutcome = null;
      // The ORIGINAL submission, for the churn reason and a rebuilt case.
      const submitted = submittedCancel(priorCancellation);
      try {
        // Fail closed exactly like the dedupe branch: an unrecoverable
        // scope must never widen into a whole-account churn (codex P0).
        const inputs = retryInputs(await committedCaseFor(priorCancellation.id), submitted);
        if (inputs === null) throw new Error('scope unrecoverable — retry skipped');
        const recoveredScope = inputs.scope;
        const { acquireCancelCommitLock, adminCoverageBoundaryInForce } = require('../services/admin-cancellation');
        // Locked like every other cancellation writer (see the dedupe
        // branch above) — never process unlocked beside an admin commit.
        const releaseCancelLock = await acquireCancelCommitLock(req.customer.id);
        let retry;
        try {
          // Inside the lock, like the dedupe branch: a PORTAL row accepted
          // beside an admin end_of_coverage run (parked on the busy lock,
          // or submitted just before it) must not replay without that
          // run's boundary.
          if (await adminCoverageBoundaryInForce(req.customer.id)) throw new Error('admin end-of-coverage cancellation in force — retry parked');
          retry = await processCancellationRequest({
            customerId: req.customer.id,
            reason: `${PORTAL_CANCEL_REASON_PREFIX} ${priorCancellation.id}`,
            requestId: priorCancellation.id,
            families: recoveredScope,
            churnReasonCode: inputs.churnReasonCode,
            churnReasonText: priorCancellation.description || null,
          });
        } finally { await releaseCancelLock(); }
        retryOutcome = retry;
        logger.info(
          `Re-ran cancellation processing for inactive-account retry ${priorCancellation.id}: ok=${retry.ok}` +
            (retry.ok ? '' : ` (errors: ${retry.errors.join(', ')})`)
        );
      } catch (retryErr) {
        logger.error(`Inactive-account cancellation re-processing failed for ${priorCancellation.id}: ${retryErr.message}`);
      }
      // Same semantics as the dedupe branch above: promote when a row
      // exists, reconstruct what little can be reconstructed when none does.
      const rebuilt = rebuiltCaseInputs(value, submitted);
      await recordCancellationCase({
        customerId: req.customer.id,
        requestId: priorCancellation.id,
        value: rebuilt.value,
        families: rebuilt.families, // the submission's; never retry input
        reasonText: priorCancellation.description || null,
        resolution: rebuilt.resolution,
        snapshot: { written_on_retry: true, degraded: true },
        processed: cancellationCompleted(retryOutcome),
      });
      if (await closeProcessedCancellation(priorCancellation.id, retryOutcome)) {
        priorCancellation.status = 'resolved';
      }
      return res.status(200).json({
        success: true,
        deduped: true,
        request: {
          id: priorCancellation.id,
          category: priorCancellation.category,
          subject: priorCancellation.subject,
          description: priorCancellation.description,
          urgency: priorCancellation.urgency,
          locationOnProperty: priorCancellation.location_on_property,
          status: priorCancellation.status,
          photoCount: 0,
          createdAt: priorCancellation.created_at,
        },
        cancellation: cancellationOutcome(retryOutcome, null, priorCancellation.created_at, [], { accountCancelled: await accountCancelledNow(req.customer) }),
      });
    }

    // Streamline (GATE_RESERVICE_STREAMLINE, owner ruling 2026-08-08): a
    // covered pest/lawn issue books through the /reservice/:token picker, not
    // a ticket — the notify-then-hand-send step is the one being deleted, and
    // the ticket queue is a proven black hole (14 requests, zero resolved).
    // Enforced server-side so an older cached client can't keep filing
    // tickets the overlay no longer offers. Only the customer's OWN granted
    // lane is refused; ineligible plans (mosquito/termite/tree&shrub/
    // one-time/lapsed) still file tickets — those genuinely are office calls.
    // Fail-open on lookup errors: a broken eligibility check must not block a
    // customer from reporting a problem.
    if ((category === 'pest_issue' || category === 'lawn_concern') && shouldOfferReservicePicker(req, secondarySelection)) {
      try {
        const { reserviceStreamlineAccess } = require('../services/reservice-link');
        const access = await reserviceStreamlineAccess(req.customer.id);
        const reportText = `${cleanSubject}. ${cleanDescription}. ${locationOnProperty}`.replace(/_/g, ' ');
        if (access && access.lanes.includes(laneForFireAntReport(reportText, category === 'pest_issue' ? 'pest' : 'lawn', access.lanes))) {
          return res.status(409).json({
            error: 'Good news — this is covered by your plan. Book your free re-service from the Schedule tab (or the link in your service texts) and it goes straight on the calendar.',
            code: 'use_reservice_picker',
            reserviceUrl: `/reservice/${access.token}`,
          });
        }
      } catch (eligibilityErr) {
        logger.warn(`Reservice eligibility check failed for ${req.customer.id}: ${eligibilityErr.message}`);
      }
    }

    // A cancellation must have something to cancel. The client gates the
    // Pause/Cancel controls, but the API accepts category 'cancellation' from
    // any authenticated customer — without this guard an account with no
    // recurring series, no upcoming visits and no billing (tier 'none',
    // one-time history only) could still churn itself account-wide, and the
    // processor's wind-down (autopay off, retries disarmed, churn stamps) is
    // not reversible from the portal. The predicate is the SHARED
    // hasCancellableWork verdict (cancellation-eligibility) — the same one
    // /api/schedule serves to the Plan tab, so client and server can't
    // drift. Deliberately NO repair re-run here: an ACTIVE account failing
    // this check has nothing safe to re-process — re-running against a
    // re-won customer with an old cancellation request would re-churn them;
    // the partial-failure repair paths are the 60s dedupe above and the
    // inactive-retry path, and a partial run already raised a review alert.
    if (category === 'cancellation') {
      // Scoped (per-family) cancellation (ruling C-3): the processor keeps
      // the account and winds down only the named families. Prove the
      // wind-down is attributable BEFORE the request row exists — a
      // fail-closed plan must not leave a "cancellation" ticket behind.
      // Gate off: families are ignored and the whole plan cancels (H0).
      if (CancellationResolution.cancelFlowV2Enabled() && Array.isArray(value.families) && value.families.length) {
        const { planScopedWindDown } = require('../services/cancellation-processor');
        const plan = await planScopedWindDown(req.customer.id, value.families);
        if (!plan.ok) {
          if (plan.error === 'scope_is_whole_account') {
            // Every owned family selected = a whole-account cancel; fall
            // through with no scope so the customer gets exactly that.
            scopedFamilies = [];
          } else {
            return res.status(409).json({
              error: plan.error === 'scope_not_owned'
                ? 'That service is not on your plan any more. Refresh and try again.'
                : 'We could not price the services that would stay. Cancel the whole plan here, or call our office and we will cancel just that service by hand.',
              code: plan.error === 'scope_not_owned' ? 'scope_not_owned' : 'scoped_cancellation_unattributed',
            });
          }
        } else {
          scopedFamilies = plan.inScope;
        }
      }
      if (!(await hasCancellableWork(req.customer.id))) {
        return res.status(400).json({
          error:
            'There is no active plan, recurring service, or upcoming visit on this account to cancel. Please call our office if you need help with your account.',
          code: 'nothing_to_cancel',
        });
      }
    }

    const isCancellation = category === 'cancellation';
    let caseSnapshot = null;
    let preChurnFacts = null;
    let serverResolution = null;

    // Cancellation ordering — FINAL form (codex rounds 27, 30, 38, 46):
    // MONEY OUTRANKS DURABILITY. The pre-churn snapshot/facts load and the
    // PURE resolve run BEFORE the acceptance persists (a crash here just
    // means the customer resubmits); the instant the acceptance persists,
    // the processor's billing wind-down runs with NOTHING between them —
    // no facts legs, no case writes, and certainly no external I/O. The
    // case write and the paid address validation both run after the
    // wind-down; retries reconstruct a lost case.
    if (isCancellation && CancellationResolution.cancelFlowV2Enabled()) {
      try {
        caseSnapshot = await db('customers')
          .where({ id: req.customer.id })
          .first('waveguard_tier', 'monthly_rate', 'billing_mode', 'pipeline_stage');
      } catch (snapErr) {
        logger.warn(`Cancellation case snapshot failed for ${req.customer.id}: ${snapErr.message}`);
      }
      if (value.reasonCode) {
        try {
          const { loadCancellationFacts } = require('../services/cancellation-resolution/facts');
          preChurnFacts = await loadCancellationFacts(req.customer.id);
        } catch (factsErr) {
          logger.warn(`Cancellation facts preload failed for ${req.customer.id}: ${factsErr.message}`);
        }
      }
      // Pure, I/O-free resolve from the preloaded pre-churn facts. The
      // moving address verdict is deliberately absent here (it needs the
      // paid external call, which must wait until after the billing
      // wind-down) — an out-of-area hard stop is added post-processor.
      if (preChurnFacts && value.reasonCode) {
        try {
          const { resolveCancellation } = require('../services/cancellation-resolution/resolve');
          serverResolution = resolveCancellation({
            facts: preChurnFacts,
            reasonCode: value.reasonCode,
            families: Array.isArray(value.families) ? value.families : [],
            context: {
              newAddressInServiceArea: null,
              hasCompetitorQuote: value.competitorQuote === true,
              adverseEvent: value.adverseEvent === true,
              safetyComplaint: value.safetyComplaint === true,
            },
          });
        } catch (resErr) {
          logger.warn(`Cancellation resolution recompute failed for ${req.customer.id}: ${resErr.message}`);
        }
      }
    }


    const [request] = await db('service_requests')
      .insert({
        customer_id: req.customer.id,
        category,
        subject: cleanSubject,
        description: cleanDescription,
        urgency: validUrgency,
        location_on_property: validLocation,
        photos: JSON.stringify(photoData),
        status: 'new',
        metadata: JSON.stringify({
          // The writer's mark, for the tech Visit Brief: 'portal_flow' only when the request names itself one of the portal's generated
          // pricing flows (the pricing assistant, the tier explorer), whose description holds prices; everything else is a typed
          // request, whose description is the customer's own words. The cancel flow's rows carry neither mark: their description is
          // office text.
          writer: value.flow ? 'portal_flow' : 'portal_form', contactSender: contactSenderOf(req.contactSession),
          ...(requestProperty ? { propertyId: requestProperty.id, property: requestProperty } : {}),
          ...(value.photoIdSource ? { photoIdSource: value.photoIdSource } : {}),
          // The submission as made: retries read it (submittedCancel).
          ...(isCancellation ? { cancelSubmission: {
            scope: scopedFamilies,
            reasonCode: value.reasonCode || null,
            adverseEvent: value.adverseEvent === true,
            safetyComplaint: value.safetyComplaint === true,
          } } : {}),
        }),
      })
      .returning('*');

    logger.info(`Service request created: ${request.id} by customer ${req.customer.id} [${validUrgency}]`);

    const customerName = `${req.customer.first_name} ${req.customer.last_name}`;
    const categoryLabel = category.replace(/_/g, ' ');
    const photoCount = photoData.length;
    const locationLabel = validLocation ? validLocation.replace(/_/g, ' ') : '';

    // A cancellation request is auto-processed: pull the customer's upcoming
    // visits off the calendar, stop any recurring series, and mark the account
    // churned. Best-effort — run it before the admin alert so the notification
    // can report what happened. The durable service_requests row and the alert
    // itself remain even if this fails.
    let cancellationResult = null;
    let cancellationProcessed = false;
    if (isCancellation) {
      try {
        // Locked like the admin commit (shared customer-scoped advisory
        // lock): a portal submission racing an admin end_of_coverage
        // confirm must never pull the paid visits the admin run keeps.
        // Busy throws into this catch — the durable request row + alert
        // remain and the repair paths pick it up.
        const { acquireCancelCommitLock, adminCoverageBoundaryInForce } = require('../services/admin-cancellation');
        const releaseCancelLock = await acquireCancelCommitLock(req.customer.id);
        try {
          // Re-validated INSIDE the lock: this request authenticated and
          // read the customer before the lock — an admin end_of_coverage
          // commit finishing in that gap leaves the account churned with
          // its paid visits deliberately retained, and this run carries no
          // boundary. Park (the durable row + alert stand).
          if (await adminCoverageBoundaryInForce(req.customer.id)) throw new Error('admin end-of-coverage cancellation in force — request parked');
          cancellationResult = await processCancellationRequest({
            customerId: req.customer.id,
            reason: `${PORTAL_CANCEL_REASON_PREFIX} ${request.id}`,
            requestId: request.id,
            families: scopedFamilies,
            // The customer's pick and words: the churn reason (the id
            // reason above stays the cancelled rows' marker).
            churnReasonCode: value.reasonCode || null,
            churnReasonText: cleanDescription || null,
          });
        } finally { await releaseCancelLock(); }
      } catch (cancelErr) {
        logger.error(`Failed to auto-process cancellation for request ${request.id}: ${cancelErr.message}`);
      }
      // Scoped: "processed" means the families' visits are pulled AND the
      // remaining plan repriced — not a churn.
      cancellationProcessed = cancellationCompleted(cancellationResult);
      if (await closeProcessedCancellation(request.id, cancellationResult)) {
        // The response and the confirmations read this row — reflect the close.
        request.status = 'resolved';
      }

      // Moving branch: the paid Google validation runs ONLY NOW — after
      // the billing wind-down — and only refines the audit verdict (an
      // accepted out-of-area address becomes the clean-cancel hard stop on
      // the case; nothing customer-facing depends on it at commit time).
      if (CancellationResolution.cancelFlowV2Enabled()
        && value.reasonCode === 'moving_or_property_change' && value.newAddress) {
        try {
          const { validateAddress, STATUSES } = require('../services/address-validation');
          const verdict = await validateAddress({ addressLines: [value.newAddress] });
          const inArea = cancelMoveAddressVerdict(verdict, STATUSES);
          if (inArea === false) {
            serverResolution = { kind: 'hard_stop', reasonCode: value.reasonCode, scope: serverResolution ? serverResolution.scope : [], reviewType: 'none' };
          } else if (inArea === true && preChurnFacts) {
            // Verified in-area: re-run the pure resolver with the verdict so
            // the case records the transfer card the preview showed (the
            // pre-churn resolve deliberately ran without the paid verdict).
            const { resolveCancellation } = require('../services/cancellation-resolution/resolve');
            serverResolution = resolveCancellation({
              facts: preChurnFacts,
              reasonCode: value.reasonCode,
              families: Array.isArray(value.families) ? value.families : [],
              context: {
                newAddressInServiceArea: true,
                hasCompetitorQuote: value.competitorQuote === true,
                adverseEvent: value.adverseEvent === true,
                safetyComplaint: value.safetyComplaint === true,
              },
            });
          }
        } catch (addrErr) {
          logger.warn(`Cancellation address validation failed for request ${request.id}: ${addrErr.message}`);
        }
      }

      // The SOLE case write, after the billing wind-down (codex r46: no
      // writes between acceptance and wind-down). Idempotent per request;
      // retries reconstruct a lost case. Caller input can never forge the
      // card — the resolution is the server's, computed pre-churn.
      if (CancellationResolution.cancelFlowV2Enabled()) {
        const serverCard = serverResolution && serverResolution.kind === 'card' ? serverResolution.card : null;
        // Same outcome rule as the pre-write above: explicit, matching,
        // never 'accepted' on this path.
        const outcome = serverCard && value.resolutionTemplateId === serverCard.templateId
          && ['shown', 'declined'].includes(value.resolutionOutcome)
          ? value.resolutionOutcome
          : null;
        await recordCancellationCase({
          customerId: req.customer.id,
          requestId: request.id,
          value,
          // The scope the processor actually RAN with is the durable record
          // (codex P0: a reason-less scoped cancel stored [] and a retry
          // then churned the whole account).
          // Whole-account = [] — NEVER the resolver's "all owned" list (codex
          // r2 P1: that made a retry look scoped and skip the repair).
          families: Array.isArray(cancellationResult?.scope) && cancellationResult.scope.length
            ? cancellationResult.scope
            : scopedFamilies,
          reasonText: cleanDescription || null,
          resolution: serverResolution,
          resolutionOutcome: outcome,
          snapshot: {
            tier_before: caseSnapshot ? caseSnapshot.waveguard_tier : null,
            monthly_rate_before: caseSnapshot ? caseSnapshot.monthly_rate : null,
            billing_mode: caseSnapshot ? caseSnapshot.billing_mode : null,
          },
          processed: cancellationProcessed,
        });
      }
    }

    // Internal admin alert only. Service requests should surface in the admin
    // notification feed, not text the office number. The notification is now
    // the primary triage surface (there is no dedicated Requests page), so the
    // full request description rides in `detail` — it's capped at 500 chars by
    // the create-request validation above.
    try {
      const requestSummary = firstSentence(cleanDescription || cleanSubject).replace(/!+/g, '.');
      const action = isCancellation
        ? `review ${customerName}'s cancellation`
        : `answer ${customerName}'s ${validUrgency === 'urgent' ? 'urgent ' : ''}${categoryLabel} request`;
      const cancelWhy = cancellationResult && cancellationResult.ok
        ? `Auto-processed: ${cancellationResult.cancelledCount} upcoming visit(s) pulled.`
        : 'Auto-processing did not finish; check the calendar and account.';
      const cancellationSummary = isCancellation
        ? (cancellationResult && cancellationResult.ok
            ? `\n\nAuto-processed: ${cancellationResult.cancelledCount} upcoming visit(s) pulled, ` +
              (Array.isArray(cancellationResult?.scope) && cancellationResult.scope.length
                ? `recurrence stopped for ${cancellationResult.scope.join(', ')}; account stays active with ${(cancellationResult.remaining || []).join(', ') || 'its other services'} (tier ${cancellationResult.tierBefore || '—'} → ${cancellationResult.tierAfter || '—'}).`
                : 'recurrence stopped, account churned + billing stopped.')
            : '\n\n⚠️ Auto-processing did not fully complete — review the calendar/account manually.' +
              (cancellationResult && cancellationResult.errors && cancellationResult.errors.length
                ? ` (failed: ${cancellationResult.errors.join(', ')})`
                : ''))
        : '';
      const notif = await raiseAdminAlert(
        'service',
        {
          area: 'Customers',
          action: cutAtWord(action, MAX_HEADLINE_CHARS - 'Customers — '.length),
          why: cutAtWord(isCancellation ? cancelWhy : requestSummary, MAX_WHY_CHARS),
          severity: 'needs-you',
          link: `/admin/customers?customerId=${encodeURIComponent(req.customer.id)}`,
          subject: { type: 'customer', id: req.customer.id },
          doneWhen: isCancellation ? 'cancellation_reviewed' : 'request_answered',
          who: 'person', contact: true, // declared customer contact so GATE_ADMIN_BELL_POLICY never silences bell/push
        },
        {
          detail: `Category: ${categoryLabel}\n` +
            `Subject: ${cleanSubject}` +
            (requestProperty ? `\nProperty: ${requestProperty.label ? `${requestProperty.label} — ` : ''}${requestProperty.address}${requestProperty.isPrimary ? '' : ' (not the primary address)'}` : '') +
            (locationLabel ? `\nLocation: ${locationLabel}` : '') +
            (photoCount > 0 ? `\n${photoCount} photo(s) attached` : '') +
            (cleanDescription ? `\n\n"${cleanDescription}"` : '') +
            cancellationSummary,
          icon: isCancellation ? '⚠️' : (validUrgency === 'urgent' ? '🚨' : '🏠'),
          metadata: {
            requestId: request.id,
            customerId: req.customer.id,
            ...(requestProperty ? { propertyId: requestProperty.id, propertyAddress: requestProperty.address } : {}),
            category,
            urgency: validUrgency,
            photoCount,
            ...(isCancellation
              ? {
                  autoProcessed: !!(cancellationResult && cancellationResult.ok),
                  visitsPulled: cancellationResult ? cancellationResult.cancelledCount : 0,
                  churned: cancellationResult ? cancellationResult.churned : false,
                  processingErrors: cancellationResult ? cancellationResult.errors : ['processor_threw'],
                }
              : {}),
          },
        }
      );
      // notifyAdmin swallows DB errors and returns null instead of throwing, so a
      // failed insert won't hit the catch below. With the dedicated Requests page
      // gone, this notification is the primary triage surface — a silent miss
      // would leave the request unsurfaced in the feed. The row is still durable
      // in service_requests (and reachable from the customer profile), so don't
      // fail the customer's submission; instead emit an explicit, recoverable
      // error so it pages through to Sentry and ops can re-surface it.
      if (!notif) {
        logger.error(
          `Admin notification did not persist for service request ${request.id} ` +
            `(customer ${req.customer.id}); request is durable in service_requests ` +
            `but may be unsurfaced in the admin feed.`
        );
      }
      // A customer's own submission (this route is customer-authenticated; the office makes
      // its requests through the admin routes) rings the admin phones once its bell row exists. A withheld bell
      // (demo account, policy) or a failed write rings nothing. The service-request insert is committed long before
      // this point. Not awaited: a slow push provider must not hold the customer's submission, and pushPortalAsk
      // never throws.
      if (notif?.id && !notif.suppressed) {
        const { pushPortalAsk, shortName } = require('../services/portal-ask-push');
        void pushPortalAsk({
          itemKey: `request:${request.id}`,
          title: isCancellation ? 'Review a cancellation request' : `Answer ${validUrgency === 'urgent' ? 'an urgent' : 'a'} portal request`,
          body: `${shortName(req.customer.first_name, req.customer.last_name)} ${isCancellation ? 'asked to cancel service' : `sent a ${categoryLabel} request`}`,
          link: `/admin/customers?customerId=${encodeURIComponent(req.customer.id)}`,
          customerId: req.customer.id,
        });
      }
    } catch (notifErr) {
      logger.error(`Failed to create admin notification for request ${request.id}: ${notifErr.message}`);
    }

    // Customer confirmations. A cancellation is auto-processed, so it gets
    // the dedicated truth-gated templates (SMS + email, both awaited so the
    // response names only the channels that actually accepted) — the ONE
    // helper the admin Cancel plan path (C3) also uses; the customer's
    // portal submit is a customer-action entry point, so no quiet-hours
    // hold applies (owner ruling 2026-08-29).
    const responseTime = AccountMembershipEmail.REQUEST_RESPONSE_TIME;
    let confirmationSmsSent = false;
    let confirmationEmailSent = false;
    if (isCancellation) {
      const confirmations = await sendCancellationConfirmations({
        customer: req.customer,
        request,
        result: cancellationResult,
        processed: cancellationConfirmedToCustomer(cancellationResult),
        urgency: validUrgency,
      });
      confirmationSmsSent = confirmations.smsSent;
      confirmationEmailSent = confirmations.emailSent;
    } else {
      try {
        const body = await renderRequiredSmsTemplate('service_request_confirmation', {
          first_name: gsmSafeName(req.customer.first_name),
          category: categoryLabel,
          response_time: responseTime,
        }, {
          workflow: 'service_request_confirmation',
          entity_type: 'service_request',
          entity_id: request.id,
        });
        const smsResult = await sendCustomerMessage({
          to: req.customer.phone,
          body,
          channel: 'sms',
          audience: 'customer',
          purpose: 'support_resolution',
          customerId: req.customer.id,
          identityTrustLevel: 'authenticated_portal',
          entryPoint: 'customer_service_request',
          metadata: {
            original_message_type: 'service_request_confirmation',
            service_request_id: request.id,
            urgency: validUrgency,
          },
        });
        // No quiet-hours requeue: customer_service_request is a
        // customer-action entry point (owner ruling 2026-08-29) — the
        // confirmation answers the customer's own portal submit immediately,
        // at any hour, so QUIET_HOURS_HOLD cannot surface here.
        confirmationSmsSent = !!smsResult.sent;
        if (!smsResult.sent) {
          logger.warn(`Request confirmation SMS blocked/failed for customer ${req.customer.id}: ${smsResult.code || smsResult.reason || 'unknown'}`);
        }
      } catch (smsErr) {
        logger.error(`Failed to send confirmation SMS for request ${request.id}: ${smsErr.message}`);
      }
      void AccountMembershipEmail.sendRequestReceived({
        customerId: req.customer.id,
        request,
        responseTime,
      }).catch((emailErr) => {
        logger.warn(`Failed to send confirmation email for request ${request.id}: ${emailErr.message}`);
      });
    }

    res.status(201).json({
      success: true,
      request: {
        id: request.id,
        category: request.category,
        subject: request.subject,
        description: request.description,
        urgency: request.urgency,
        locationOnProperty: request.location_on_property,
        status: request.status,
        photoCount: photoData.length,
        createdAt: request.created_at,
      },
      // Lets the portal render the truthful post-submit state (H0): the
      // account is already churned when `processed` is true.
      ...(isCancellation
        ? {
            cancellation: cancellationOutcome(
              cancellationResult,
              confirmationSmsSent ? 'sms' : (confirmationEmailSent ? 'email' : null),
              request.created_at,
              [confirmationSmsSent ? 'sms' : null, confirmationEmailSent ? 'email' : null]
            ),
          }
        : {}),
    });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// POST /api/requests/cancel-resolution — resolution preview (PR E, dark)
// =========================================================================
// Read-only despite the verb: reason + context → the ONE retention card (or
// hard-stop / nothing) the C1 flow will render. Writes nothing, sends
// nothing, and only ever quotes facts already on the customer's own
// account. POST because new_address is a street address — in a GET query
// string it would land verbatim in request logs and browser history
// (AGENTS.md PII-in-logs rule). 404 while GATE_CANCEL_FLOW_V2 is off so the
// surface simply does not exist dark.
const cancelResolutionSchema = Joi.object({
  reason: Joi.string().valid(...REASON_CODE_VALUES).optional(),
  families: Joi.array().items(Joi.string().trim().max(64)).max(8).optional(),
  new_address: Joi.string().trim().max(400).optional(),
  competitor_quote: Joi.boolean().optional(),
  adverse_event: Joi.boolean().optional(),
  safety_complaint: Joi.boolean().optional(),
});

// Per-customer limiter: the moving branch calls the paid Google Address
// Validation API, so an authed account must not be able to loop it for free.
const cancelResolutionLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => (req.customer && req.customer.id) || req.ip,
  message: { error: 'Too many requests. Please wait a moment and try again.' },
});

router.post('/cancel-resolution', authenticate, cancelResolutionLimiter, async (req, res, next) => {
  try {
    if (!CancellationResolution.cancelFlowV2Enabled()) return res.status(404).json({ error: 'Not found' });
    const { value, error } = cancelResolutionSchema.validate(req.body, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });

    const families = Array.isArray(value.families) ? value.families : [];

    // Moving: the transfer card only appears once the stated new address
    // verifies INSIDE the service area; a verified out-of-area address is a
    // clean-cancel hard stop; anything unverifiable resolves to no card.
    let newAddressInServiceArea = null;
    // Paid Google call — moving previews only (see the commit path).
    if (value.new_address && value.reason === 'moving_or_property_change') {
      const { validateAddress, STATUSES } = require('../services/address-validation');
      const verdict = await validateAddress({ addressLines: [value.new_address] });
      newAddressInServiceArea = cancelMoveAddressVerdict(verdict, STATUSES);
    }

    const preview = await CancellationResolution.previewCancellationResolution({
      customerId: req.customer.id,
      reasonCode: value.reason || null,
      families,
      context: {
        newAddressInServiceArea,
        hasCompetitorQuote: value.competitor_quote === true,
        adverseEvent: value.adverse_event === true,
        safetyComplaint: value.safety_complaint === true,
      },
    });
    if (!preview) return res.status(404).json({ error: 'Not found' });

    const { resolution } = preview;
    // C1: the screens render ONLY server facts — scope for the picker,
    // blockers for honesty, and the before/after impact table (the portal
    // computes no dollars client-side by design).
    let impact = null;
    try {
      const { buildCancellationImpact } = require('../services/cancellation-resolution/impact');
      impact = await buildCancellationImpact(req.customer.id, families);
      // The scheduled-visit fee the commit WILL charge on a pulled visit that
      // is already inside its late-cancellation window (card hold or /secure
      // appointment card) — the same preview the office cancel dialog shows,
      // so the customer sees it BEFORE confirming, not after.
      if (impact) {
        const { customerLateFeeFacts } = require('../services/cancellation-resolution/visit-fees');
        Object.assign(impact, await customerLateFeeFacts(impact.pulledVisitKeys));
      }
    } catch (impactErr) {
      logger.warn(`[cancel-resolution] impact build failed for ${req.customer.id}: ${impactErr.message}`);
    }
    res.json({
      kind: resolution.kind,
      reasonCode: resolution.reasonCode || null,
      scope: Array.isArray(resolution.scope) ? resolution.scope : [],
      ...(Array.isArray(resolution.offerBlockers) && resolution.offerBlockers.length ? { offerBlockers: resolution.offerBlockers } : {}),
      ...(resolution.kind === 'hard_stop' ? { reviewType: resolution.reviewType } : {}),
      ...(resolution.kind === 'card'
        ? { card: { templateId: resolution.card.templateId, headline: resolution.card.headline, body: resolution.card.body, action: resolution.card.action } }
        : {}),
      ...(impact ? { impact } : {}),
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/requests/restart-plan (C4, GATE_CANCEL_FLOW_V2) — a CANCELLED
// customer asks to restart. Mints (or reuses) a normal server-priced
// estimate for the families they cancelled and hands back its /estimate
// path; the customer reviews and accepts it through the existing public
// accept flow (card-first, unchanged). Customer-initiated only — nothing is
// sent. 404 dark; 409 for an account that is not cancelled or that has no
// plan to restart / cannot be priced online. `authenticate` admits the
// cancelled customer here through CANCELLED_READ_ROUTES (middleware/auth).
router.post('/restart-plan', authenticate, cancelResolutionLimiter, async (req, res, next) => {
  try {
    if (!CancellationResolution.cancelFlowV2Enabled()) return res.status(404).json({ error: 'Not found' });
    if (req.customerInactive !== true) {
      return res.status(409).json({ error: 'This plan is not cancelled.', code: 'not_cancelled' });
    }
    const { mintRestartEstimate } = require('../services/cancellation-resolution/restart');
    let minted;
    try {
      minted = await mintRestartEstimate({ customer: req.customer });
    } catch (err) {
      if (err && err.restartUnavailable) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      // Knex puts an insert's bound values (the customer's name, phone, email and street) in
      // err.message, and the error handler logs message + stack (AGENTS.md "PII in logs"): log
      // and forward the database code and the customer id only, as start-plan does.
      logger.error(`[plan-restart] mint failed for customer ${req.customerId}: ${err?.code || err?.name || 'error'}`);
      throw Object.assign(new Error('plan restart could not mint the estimate'), { code: err?.code });
    }
    res.json({ ok: true, url: minted.url, estimateId: minted.estimateId, reused: minted.reused === true });
  } catch (err) {
    next(err);
  }
});

// POST /api/requests/start-plan (GATE_PORTAL_PLAN_START, owner 2026-11-19) — a
// signed-in customer with NO live recurring plan taps the priced option on the
// portal pricing card. Mints (or reuses) a normal server-priced estimate for
// THAT option through the same mint core restart uses and hands back its
// /estimate path; they pick a time and save a card there, through the existing
// public accept flow. Nothing is sent, no request row, no bell. 404 dark; 409
// { error, code } for a member, a cancelled account, an option or price that
// changed, or anything that cannot be priced online (the card then files its
// ordinary request).
// `shown` carries every amount the card displayed for the option (the mint
// compares each with today's price, to the cent); null = not shown.
const shownAmount = Joi.number().min(0).max(100000).allow(null);
const startPlanSchema = Joi.object({
  serviceKey: Joi.string().valid('pest_control', 'lawn_care', 'tree_shrub', 'termite').required(),
  optionId: Joi.string().trim().max(60).required(),
  shown: Joi.object({
    monthly: Joi.number().greater(0).max(100000).required(),
    perVisit: shownAmount,
    dueAtStart: shownAmount,
    oneTime: shownAmount,
    setupFee: shownAmount,
  }).required(),
});

// Dark = 404 BEFORE the limiter (codex pre-push P1): calls while the gate is
// off never spend the customer's shared cancellation and restart allowance.
// Optional call: a whole-module feature-gates mock reads as off (dark).
const planStartLiveOr404 = (req, res, next) => (require('../config/feature-gates').portalPlanStartLive?.() === true
  ? next()
  : res.status(404).json({ error: 'Not found' }));

router.post('/start-plan', authenticate, planStartLiveOr404, cancelResolutionLimiter, async (req, res, next) => {
  try {
    const { value, error } = startPlanSchema.validate(req.body, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });
    const { mintPlanStartEstimate } = require('../services/cancellation-resolution/restart');
    let minted;
    try {
      minted = await mintPlanStartEstimate({
        customer: req.customer,
        serviceKey: value.serviceKey,
        optionId: value.optionId,
        shown: value.shown,
      });
    } catch (err) {
      if (err && err.restartUnavailable) {
        return res.status(409).json({ error: err.message, code: err.code });
      }
      // Knex puts an insert's bound values (the customer's name, phone, email and street) in
      // err.message (codex pre-push P1, AGENTS.md "PII in logs"): log and forward the database
      // code and the customer id only.
      logger.error(`[plan-start] mint failed for customer ${req.customerId}: ${err?.code || err?.name || 'error'}`);
      throw Object.assign(new Error('plan start could not mint the estimate'), { code: err?.code });
    }
    res.json({ ok: true, url: minted.url, estimateId: minted.estimateId, reused: minted.reused === true });
  } catch (err) {
    next(err);
  }
});

const cancelResolutionAcceptSchema = Joi.object({
  reasonCode: Joi.string().valid(...REASON_CODE_VALUES).required(),
  families: Joi.array().items(Joi.string().trim().max(64)).max(8).optional(),
  templateId: Joi.string().trim().max(60).required(),
  params: Joi.object({
    resumeDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).optional(),
    preferredDay: Joi.string().trim().max(40).optional(),
    preferredTime: Joi.string().trim().max(40).optional(),
    newAddress: Joi.string().trim().max(400).optional(),
    keepFamilies: Joi.array().items(Joi.string().trim().max(64)).max(8).optional(),
    note: Joi.string().trim().max(300).optional(),
  }).optional(),
});

// POST /api/requests/cancel-resolution/accept — the customer accepted the
// ONE card. The server re-resolves from its own facts, refuses a card it
// would not show right now (template mismatch = stale screen), mints the
// committed + accepted cancellation_cases row, executes the action, and
// confirms by text AND email. The cancel itself is NOT performed — accepting
// the card means the plan stays.
router.post('/cancel-resolution/accept', authenticate, cancelResolutionLimiter, async (req, res, next) => {
  try {
    if (!CancellationResolution.cancelFlowV2Enabled()) return res.status(404).json({ error: 'Not found' });
    const { value, error } = cancelResolutionAcceptSchema.validate(req.body, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });
    const families = Array.isArray(value.families) ? value.families : [];

    const { isAcceptableAction, executeAcceptedAction } = require('../services/cancellation-resolution/actions');

    // Double-tap / crash-retry idempotency (codex r1 P1): a prior accepted
    // case is REUSED only when it was the SAME accept — template, reason,
    // requested scope, and params (codex P1: a different family, resume
    // date, or preference must execute, not replay the old receipt). With
    // a receipt it returns; without one the action re-runs under the SAME
    // case id, so executor dedupe keys and the per-case grant guard hold.
    const acceptKey = JSON.stringify({
      t: value.templateId,
      r: value.reasonCode,
      f: [...families].sort(),
      p: value.params || {},
    });
    // Check + mint under a per-customer advisory lock (codex P1: two
    // concurrent taps both saw "no prior" and executed twice). The lock
    // covers only the durable claim; execution runs after it, protected by
    // per-case idempotency (executor dedupe keys + the grant's case guard).
    // The re-resolve is read-only and runs OUTSIDE the lock; the durable
    // claim (prior lookup + case mint) runs INSIDE it (codex r2 P1: the
    // lock must cover the insert, or two taps still mint two cases).
    const findPrior = async (dbh) => {
      const candidates = await dbh('cancellation_cases')
        .where({ customer_id: req.customer.id, resolution_template_id: value.templateId, resolution_outcome: 'accepted' })
        .where('created_at', '>=', new Date(Date.now() - 24 * 3600 * 1000))
        .orderBy('created_at', 'desc')
        .select('*');
      return (candidates || []).find((row) => {
        const snap = typeof row.snapshot === 'string' ? JSON.parse(row.snapshot) : (row.snapshot || {});
        return snap.accept_key === acceptKey;
      }) || null;
    };
    let priorCase = await findPrior(db);
    if (priorCase) {
      const receipt = priorCase.snapshot && priorCase.snapshot.accept_receipt;
      if (receipt) return res.json({ ok: true, deduped: true, receipt });
    }

    let caseRow = priorCase || null;
    let cardAction = null;
    let cardHeadline = null;
    let caseScope = [];
    const loadFromCase = (row) => {
      cardAction = typeof row.resolution_action === 'string' ? JSON.parse(row.resolution_action) : row.resolution_action;
      cardHeadline = null;
      caseScope = (typeof row.scope === 'string' ? JSON.parse(row.scope) : row.scope) || [];
    };
    if (caseRow) {
      loadFromCase(caseRow);
    } else {
      // The transfer card only exists behind a VERIFIED in-area address —
      // re-run the verdict from the submitted address or the accept can
      // never match the preview (codex r1 P1).
      let newAddressInServiceArea = null;
      if (value.params?.newAddress && value.reasonCode === 'moving_or_property_change') {
        const { validateAddress, STATUSES } = require('../services/address-validation');
        const verdict = await validateAddress({ addressLines: [value.params.newAddress] });
        newAddressInServiceArea = cancelMoveAddressVerdict(verdict, STATUSES);
      }
      const preview = await CancellationResolution.previewCancellationResolution({
        customerId: req.customer.id,
        reasonCode: value.reasonCode,
        families,
        context: {
          newAddressInServiceArea,
          hasCompetitorQuote: false,
          adverseEvent: false,
          safetyComplaint: false,
        },
      });
      if (!preview) return res.status(404).json({ error: 'Not found' });
      const { resolution } = preview;
      if (resolution.kind !== 'card' || resolution.card.templateId !== value.templateId) {
        return res.status(409).json({
          error: 'That option is no longer available. Review your plan again.',
          code: 'resolution_stale',
        });
      }
      if (!isAcceptableAction(resolution.card.action)) {
        return res.status(409).json({ error: 'That option is informational only.', code: 'action_not_acceptable' });
      }
      const minted = await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?))', [`cancel-accept:${req.customer.id}`]);
        const raced = await findPrior(trx);
        if (raced) return { row: raced, reused: true };
        const row = await CancellationResolution.openCancellationCase({
          customerId: req.customer.id,
          serviceRequestId: null,
          families: resolution.scope,
          reasonCode: value.reasonCode,
          reasonText: null,
          resolution,
          resolutionOutcome: 'accepted',
          snapshot: { accepted_at: new Date().toISOString(), accepted_params: value.params || {}, accept_key: acceptKey },
          // An accepted resolution IS final — committed, or the ledger's
          // grant guard rejects the very offer the card promised (codex r1 P1).
          processed: true,
        }, trx);
        return { row, reused: false };
      });
      caseRow = minted.row;
      if (minted.reused) {
        const receipt = caseRow.snapshot && (typeof caseRow.snapshot === 'string' ? JSON.parse(caseRow.snapshot) : caseRow.snapshot).accept_receipt;
        if (receipt) return res.json({ ok: true, deduped: true, receipt });
        loadFromCase(caseRow);
      } else {
        cardAction = resolution.card.action;
        cardHeadline = resolution.card.headline;
        caseScope = resolution.scope;
      }
    }
    if (!isAcceptableAction(cardAction)) {
      return res.status(409).json({ error: 'That option is informational only.', code: 'action_not_acceptable' });
    }

    let execution;
    try {
      execution = await executeAcceptedAction({
        customerId: req.customer.id,
        caseRow,
        action: cardAction,
        params: { ...(value.params || {}) },
        families: caseScope,
      });
    } catch (execErr) {
      logger.error(`[cancel-resolution] accepted action failed for case ${caseRow?.id}: ${execErr.message}`);
      // A pause with nothing inside the away dates (hold_not_needed), or one
      // whose schedule changed under the locked re-read (hold_visits_changed,
      // thrown before any write), is a pure precondition refusal: the case
      // must not stand as 'accepted', or it replays for 24 h and hides the
      // card for 12 months. Released only under the accept lock, from a fresh
      // read, while no receipt and no hold stand for this case — a concurrent
      // or retried execution of the same case that did succeed is never undone.
      if (['hold_not_needed', 'hold_visits_changed'].includes(execErr.code) && caseRow?.id) {
        try {
          await CancellationResolution.releaseUnappliedCase({ caseId: caseRow.id, customerId: req.customer.id, code: execErr.code });
        } catch (markErr) { logger.warn(`[cancel-resolution] refused case ${caseRow.id} not released: ${markErr.message}`); }
      }
      return res.status(execErr.code ? 409 : 500).json({
        error: execErr.code
          ? execErr.message
          : 'We could not set that up. Nothing about your plan has changed — call our office and we will do it by hand.',
        ...(execErr.code ? { code: execErr.code } : {}),
      });
    }

    const reference = String(caseRow.id).slice(0, 8).toUpperCase();
    const summary = execution.effects && execution.effects.length ? execution.effects[0] : (cardHeadline || 'Done');
    const receipt = {
      reference,
      actionType: execution.actionType,
      summary,
      effects: execution.effects || [],
      ...(execution.reserviceUrl ? { reserviceUrl: execution.reserviceUrl } : {}),
      confirmationChannels: [],
    };

    // Customer-initiated ⇒ text AND email (owner ruling 2026-08-31), each
    // fail-soft; the receipt names only the channels that accepted.
    try {
      const body = await renderRequiredSmsTemplate('service_resolution_confirmation', {
        first_name: gsmSafeName(req.customer.first_name),
        summary: String(summary).slice(0, 120),
        reference,
      }, { workflow: 'service_resolution_confirmation', entity_type: 'cancellation_case', entity_id: caseRow.id });
      const smsResult = await sendCustomerMessage({
        to: req.customer.phone,
        body,
        channel: 'sms',
        audience: 'customer',
        purpose: 'support_resolution',
        customerId: req.customer.id,
        identityTrustLevel: 'authenticated_portal',
        entryPoint: 'customer_service_request',
        metadata: { original_message_type: 'service_resolution_confirmation', cancellation_case_id: caseRow.id },
      });
      if (smsResult.sent) receipt.confirmationChannels.push('sms');
    } catch (smsErr) {
      logger.warn(`[cancel-resolution] accept SMS failed for case ${caseRow.id}: ${smsErr.message}`);
    }
    try {
      const emailResult = await AccountMembershipEmail.sendResolutionAccepted({
        customerId: req.customer.id,
        caseId: caseRow.id,
        reference,
        summary,
        effects: execution.effects || [],
      });
      if (emailResult && emailResult.ok) receipt.confirmationChannels.push('email');
    } catch (emailErr) {
      logger.warn(`[cancel-resolution] accept email failed for case ${caseRow.id}: ${emailErr.message}`);
    }

    // Stash the receipt on the case for the 24h idempotency window.
    try {
      await db('cancellation_cases').where({ id: caseRow.id }).update({
        snapshot: db.raw("COALESCE(snapshot, '{}'::jsonb) || ?::jsonb", [JSON.stringify({ accept_receipt: receipt })]),
        updated_at: new Date(),
      });
    } catch (stashErr) {
      logger.warn(`[cancel-resolution] receipt stash failed for case ${caseRow.id}: ${stashErr.message}`);
    }

    res.status(201).json({ ok: true, receipt });
  } catch (err) {
    next(err);
  }
});

// =========================================================================
// GET /api/requests — List current customer's service requests
// =========================================================================
const listSchema = Joi.object({
  requestId: Joi.string().uuid(),
  limit: Joi.number().integer().min(1).max(100).default(50),
  offset: Joi.number().integer().min(0).default(0),
});

function applyContactRequestsScope(query, scope) {
  if (!scope || !scope.scoped) return query;
  if (scope.closed || !scope.property?.id) return query.whereRaw('1 = 0');
  return query.whereRaw("service_requests.metadata->>'propertyId' = ?", [String(scope.property.id)]);
}

router.get('/', authenticate, async (req, res, next) => {
  try {
    const { value, error } = listSchema.validate(req.query, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });
    const { limit, offset, requestId } = value;
    const contactScope = req.contactSession ? await sessionRecordScope(req) : null;

    const requests = await applyContactRequestsScope(db('service_requests')
      .where({ customer_id: req.customer.id, ...(requestId ? { 'service_requests.id': requestId } : {}) })
      // Admin-originated rows (the C3 cancel acceptance) are internal ops
      // records: their subject embeds the staff actor and their description
      // is the operator's free-text note — neither is customer-facing.
      // NULL-safe: portal rows carry no source.
      .where((qb) => { qb.whereNull('service_requests.source').orWhereNot('service_requests.source', 'admin'); })
      .leftJoin('technicians', 'service_requests.assigned_technician_id', 'technicians.id')
      .select(
        'service_requests.id',
        'service_requests.category',
        'service_requests.subject',
        'service_requests.description',
        'service_requests.urgency',
        'service_requests.location_on_property as locationOnProperty',
        'service_requests.status',
        // photos intentionally omitted — up to 3×~6.7MB base64 strings per row
        // (50-row default page ≈ 1GB worst case) that the portal list never
        // renders. Anything that needs the attachments must fetch per-request.
        // admin_notes intentionally omitted — internal field, not customer-facing.
        'service_requests.created_at as createdAt',
        'service_requests.resolved_at as resolvedAt',
        'technicians.name as assignedTechnician'
      ), contactScope)
      .orderBy('service_requests.created_at', 'desc')
      .limit(limit)
      .offset(offset);

    const total = await applyContactRequestsScope(db('service_requests')
      .where({ customer_id: req.customer.id, ...(requestId ? { 'service_requests.id': requestId } : {}) })
      // Same admin-row exclusion as the page above — a total that counts
      // hidden rows produces empty or phantom pages (codex GH r28 P2).
      .where((qb) => { qb.whereNull('source').orWhereNot('source', 'admin'); }), contactScope)
      .count('id as count')
      .first();

    res.json({
      requests,
      total: parseInt(total?.count || 0),
      limit,
      offset,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
// Shared with server/routes/photo-id.js (request_prefill.location must name a
// value this router's own createSchema accepts).
module.exports.VALID_LOCATIONS = VALID_LOCATIONS;
