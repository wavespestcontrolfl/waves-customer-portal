const express = require('express');
const router = express.Router();
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const ReviewService = require('../services/review-request');
const db = require('../models/db');
const { isTechnicianRequest, technicianServicesCustomer, technicianCurrentVisitFilter } = require('../services/technician-visit-scope');
const { REVIEW_LINK_CLICKED_REASON } = require('../services/review-click-guard');

router.use(adminAuthenticate, requireTechOrAdmin);
// 2026-08-25 role lockdown: the review-request queue (reads return customer
// name/phone) is owner-only. Technician exemptions are the two field
// completion triggers only: POST /trigger (Dispatch surface) and
// POST /tech-trigger (deployed native tech app — breaking it is a P0).
const TECH_TRIGGER_PATHS = new Set(['/trigger', '/tech-trigger']);
router.use((req, res, next) => (
  req.method === 'POST' && TECH_TRIGGER_PATHS.has(req.path) ? next() : requireAdmin(req, res, next)
));

// GET /stats
// Technician's-voice review texts (GATE_REVIEW_ASK_TECH_VOICE, build plan
// PR 3): what the writer drafted, the record lines behind each sentence,
// repeats it held, touches that fell back to the fixed text, and cadences
// the payment hold is holding. Admin only (router-level requireAdmin).
router.get('/tech-voice-drafts', async (req, res, next) => {
  try {
    res.json(await require('../services/review-ask-drafts').listRecent({ days: req.query.days }));
  } catch (err) { next(err); }
});

router.get('/stats', async (req, res, next) => {
  try {
    const stats = await ReviewService.getStats();
    res.json(stats);
  } catch (err) { next(err); }
});

// GET / — list review requests
router.get('/', async (req, res, next) => {
  try {
    const { status, limit = 50, page = 1 } = req.query;
    const offset = (parseInt(page) - 1) * parseInt(limit);
    let query = db('review_requests')
      .leftJoin('customers', 'review_requests.customer_id', 'customers.id')
      .select('review_requests.*', 'customers.first_name', 'customers.last_name', 'customers.phone');
    if (status) query = query.where('review_requests.status', status);
    const requests = await query.orderBy('review_requests.created_at', 'desc').limit(parseInt(limit)).offset(offset);
    res.json({ requests });
  } catch (err) { next(err); }
});

// A technician's review ask is bound to a visit of their own, not just the
// customer (codex #5568 r15 P1): with two technicians on one customer, A must
// not trigger an ask attributed to B's record. A record linked to a visit is
// judged on that visit's current assignment; a legacy record with no visit
// on its own technician. Admins are unscoped.
async function technicianOwnsReviewSubject(req, { serviceRecord = null, scheduledServiceId = null } = {}) {
  if (!isTechnicianRequest(req)) return true;
  const visitId = serviceRecord ? serviceRecord.scheduled_service_id : scheduledServiceId;
  if (visitId) {
    const owned = await technicianCurrentVisitFilter(
      req,
      db('scheduled_services').where('scheduled_services.id', visitId),
    ).first('scheduled_services.id');
    return !!owned;
  }
  return !!serviceRecord && String(serviceRecord.technician_id || '') === String(req.technicianId || '');
}

function stripTechReviewResponse(request) {
  if (!request || typeof request !== 'object') return request;
  const { token: _token, reviewUrl: _reviewUrl, review_url: _reviewUrlSnake, ...safe } = request;
  if (safe.sendOutcome && typeof safe.sendOutcome === 'object') {
    const { token: _t, reviewUrl: _r, review_url: _rs, ...safeOutcome } = safe.sendOutcome;
    safe.sendOutcome = safeOutcome;
  }
  return safe;
}

async function resolveTriggerSubject(req, { customerId, serviceRecordId, scheduledServiceId }) {
  if (serviceRecordId) {
    const sr = await db('service_records').where({ id: serviceRecordId }).first();
    if (!sr) return { status: 404, error: 'serviceRecordId not found' };
    if (sr.customer_id !== customerId) {
      return { status: 409, error: 'serviceRecordId does not belong to customerId' };
    }
    if (!(await technicianOwnsReviewSubject(req, { serviceRecord: sr }))) {
      return { status: 404, error: 'serviceRecordId not found' };
    }
    return { serviceRecordId: sr.id, serviceContext: {} };
  }
  if (!scheduledServiceId) {
    return { serviceRecordId: null, serviceContext: {} };
  }
  if (!(await technicianOwnsReviewSubject(req, { scheduledServiceId }))) {
    return { status: 404, error: 'scheduledServiceId not found for customerId' };
  }
  const sr = await db('service_records')
    .where({ customer_id: customerId, scheduled_service_id: scheduledServiceId })
    .first();
  if (sr) return { serviceRecordId: sr.id, serviceContext: {} };
  const svc = await db('scheduled_services')
    .where({
      'scheduled_services.id': scheduledServiceId,
      'scheduled_services.customer_id': customerId,
    })
    .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
    .select('scheduled_services.*', 'technicians.name as tech_name')
    .first();
  if (!svc) return { status: 404, error: 'scheduledServiceId not found for customerId' };
  return {
    serviceRecordId: null,
    serviceContext: {
      techName: svc.tech_name || null,
      serviceType: svc.service_type || null,
      serviceDate: svc.scheduled_date || null,
      technicianId: svc.technician_id || null,
    },
  };
}

// POST /trigger — manually trigger a review request for a customer
router.post('/trigger', async (req, res, next) => {
  try {
    const { customerId, serviceRecordId, scheduledServiceId } = req.body;
    const isTech = isTechnicianRequest(req);
    // Allowlisted manual provenance only — NEVER the caller's raw string. A
    // request body claiming 'auto' would bypass the manual-trigger gate stack
    // in ReviewService.create and leave a scheduled ask processScheduled()
    // sends without rechecking (pre-push audit r1).
    // Technicians are always forced to 'tech' so they cannot forge admin/csr provenance.
    const triggeredBy = isTech
      ? 'tech'
      : (['admin', 'csr', 'tech'].includes(req.body.triggeredBy) ? req.body.triggeredBy : 'admin');
    if (!customerId) return res.status(400).json({ error: 'customerId required' });
    // A technician triggers a review ask only for a customer on their own
    // current/recent route (codex #5568 r3 P1). 404 so an id seen elsewhere
    // confirms nothing; admins are unscoped.
    if (!(await technicianServicesCustomer(req, customerId))) return res.status(404).json({ error: 'Customer not found' });
    // Technicians must bind the trigger to a specific visit/record they own so
    // Tech A cannot trigger an ask for Tech B's visit via bare { customerId }.
    if (isTech && !serviceRecordId && !scheduledServiceId) {
      return res.status(400).json({ error: 'serviceRecordId or scheduledServiceId required' });
    }

    const subject = await resolveTriggerSubject(req, { customerId, serviceRecordId, scheduledServiceId });
    if (subject.error) return res.status(subject.status).json({ error: subject.error });

    const request = await ReviewService.create({
      customerId,
      serviceRecordId: subject.serviceRecordId,
      triggeredBy,
      ...subject.serviceContext,
    });
    // The customer already tapped their Google review link: nothing was sent,
    // and the operator is told why rather than shown a generic suppression.
    if (request.sendOutcome?.failed === 'review_link_clicked') {
      return res.status(409).json({ error: REVIEW_LINK_CLICKED_REASON, code: 'review_link_clicked' });
    }
    res.json(isTech ? stripTechReviewResponse(request) : request);
  } catch (err) {
    // Gate refusals from ReviewService.create (at cap / cooldown / active
    // cadence / already queued / already reviewed) are 409s, not 500s.
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code || null });
    next(err);
  }
});

// POST /tech-trigger — tech triggers review from the field (simpler endpoint)
// Called from the tech app after completing a service
router.post('/tech-trigger', async (req, res, next) => {
  try {
    const { serviceRecordId } = req.body;
    if (!serviceRecordId) return res.status(400).json({ error: 'serviceRecordId required' });

    const sr = await db('service_records').where({ id: serviceRecordId }).first();
    if (!sr) return res.status(404).json({ error: 'Service record not found' });
    if (!(await technicianServicesCustomer(req, sr.customer_id))) return res.status(404).json({ error: 'Service record not found' });
    if (!(await technicianOwnsReviewSubject(req, { serviceRecord: sr }))) return res.status(404).json({ error: 'Service record not found' });

    const request = await ReviewService.create({
      customerId: sr.customer_id,
      serviceRecordId,
      triggeredBy: 'tech',
    });
    // A tap since the visit suppressed the ask: the same 409 as /trigger, and
    // no reviewUrl, so the tech app cannot hand the customer another link.
    if (request.sendOutcome?.failed === 'review_link_clicked') {
      return res.status(409).json({ error: REVIEW_LINK_CLICKED_REASON, code: 'review_link_clicked' });
    }

    // `sent` is the truth (codex #4141 r3 P2): an immediate ask held by the
    // 3-day rule, the send window or a provider retry is queued, not sent —
    // the tech app must not tell the customer it went. A send that failed
    // and could not be queued either says so (codex #4156 r1 P2): no job
    // will pick it up, so "will go out automatically" would be false.
    // Additive fields.
    const unsent = request.sendOutcome && request.sendOutcome.sent === false ? request.sendOutcome : null;
    // Delivered, but by an earlier attempt whose row never recorded it — say
    // so instead of implying a text just went out on this tap.
    const alreadyDelivered = request.sendOutcome?.alreadyDelivered === true;
    // A block or suppression (opt-out, no consented recipient) will not clear
    // by retrying; only the unqueued provider failure is worth another try.
    // Uncertain/claim-held outcomes (codex P1) are checked BEFORE the
    // generic deferred branch: sendSMS leaves those rows exactly as the
    // in-flight attempt found them — no scheduled_for — so processScheduled
    // can never select them. Promising "will go out automatically" there was
    // a promise no cron pass could keep; report the unresolved state instead.
    const unsentFields = !unsent ? {}
      : unsent.uncertain
        ? { uncertain: true, message: 'Delivery could not be confirmed — this review text may already be with the customer. Check the SMS delivery log before sending another.' }
        : unsent.failed === 'send_failed_unqueued'
          ? { failed: unsent.failed, message: 'The review text could not be sent. Try again in a few minutes.' }
          : unsent.failed
            ? { failed: unsent.failed, message: 'The review text was not sent: this customer cannot receive review texts right now.' }
            : { deferred: unsent.deferred, nextAllowedAt: unsent.nextAllowedAt, message: 'The review text is queued and will go out automatically' };
    res.json({
      sent: !unsent,
      ...unsentFields,
      ...(alreadyDelivered ? { alreadyDelivered: true, message: 'This review request was already texted to the customer — nothing new was sent.' } : {}),
      // The gate-respecting tokenized link — same helper the SMS paths use
      // (/go behind GATE_REVIEW_DIRECT_LINK; with the gate off /go is a rate-
      // page alias, so main's hardcoded /go form and this resolve identically
      // when on). Kept over main's literal so the kill switch governs every
      // emitted link through ONE helper.
      reviewUrl: ReviewService.unshortenedReviewUrl(request.token),
    });
  } catch (err) {
    // Same 409 mapping as /trigger — the tech app shows the message.
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message, code: err.code || null });
    next(err);
  }
});

module.exports = router;
