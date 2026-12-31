/**
 * Admin service-request management.
 *
 * Customers create service requests from the portal (POST /api/requests); this
 * router is the staff side — list them and move them through their lifecycle
 * (new → acknowledged → scheduled → resolved). A status change emails the
 * customer via account.request_updated so they know their request moved
 * forward (the companion to the request-received email sent on creation).
 */

const express = require('express');
const router = express.Router();
const Joi = require('joi');
const db = require('../models/db');
const { adminAuthenticate, requireAdmin, requireTechOrAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const { closeRequestAlertsOnResolve, isOfficeOnly } = require('../services/portal-inbox');
const { isTechnicianRequest } = require('../services/technician-visit-scope');
const { ownRouteOnly } = require('../services/tech-messages');
const { requestsForTechnician, requestOnRoute, lockRequestHome } = require('../services/customers/tech-customer-requests');
const { requestProperty } = require('../services/service-request-property');
const AccountMembershipEmail = require('../services/account-membership-email');
const { convertHeicToJpeg, MAX_HEIC_BYTES } = require('../services/heic-to-jpeg');

// What a technician may do here: read the requests and photos of a customer on their route, and close one with no email to the
// customer (Done on the customer's page). One who may use office messages (services/tech-messages.js) closes any request from the
// Portal tab. The rest is admin only.
const isQuietClose = (req) => req.method === 'PATCH' && req.body?.status === 'resolved' && req.body?.quiet === true
  && Object.keys(req.body).every((key) => ['status', 'quiet', 'seenAt'].includes(key));
router.use(adminAuthenticate, (req, res, next) => (req.method === 'GET' || isQuietClose(req) ? requireTechOrAdmin(req, res, next) : requireAdmin(req, res, next)));

// Lifecycle the customer portal already renders (PortalPage STATUS_ORDER).
const STATUSES = ['new', 'acknowledged', 'scheduled', 'resolved'];
// Terminal statuses that release the estimate add-on dedup index
// (uniq_service_requests_open_estimate_requested_service). `openOnly` excludes
// these so a paginated list can never bury an unresolved request.
const TERMINAL_STATUSES = ['resolved', 'closed', 'cancelled'];
const STATUS_LABELS = {
  new: 'New',
  acknowledged: 'Acknowledged',
  scheduled: 'Scheduled',
  resolved: 'Resolved',
};
const REQUEST_PHOTO_RE = /^data:image\/(jpeg|jpg|png|webp|heic|heif);base64,/i;

// Strip HTML-ish characters before storage so admin/UI surfaces can never
// render injected markup (mirrors routes/requests.js).
function stripHtml(value) {
  return String(value || '').replace(/[<>]/g, '');
}

const listSchema = Joi.object({
  status: Joi.string().valid(...STATUSES).optional(),
  openOnly: Joi.boolean().optional(),
  customerId: Joi.string().uuid().optional(),
  limit: Joi.number().integer().min(1).max(200).default(50),
  page: Joi.number().integer().min(1).default(1),
});
const requestIdSchema = Joi.string().uuid().required();

const updateSchema = Joi.object({
  status: Joi.string().valid(...STATUSES).optional(),
  adminNotes: Joi.string().trim().allow('').max(2000).optional(),
  assignedTechnicianId: Joi.string().uuid().allow(null).optional(),
  // The Portal tab's "Mark handled" asks for a status change that emails the customer nothing.
  quiet: Joi.boolean().optional(),
  // When the request last changed, as the technician's screen had it.
  seenAt: Joi.date().iso().optional(),
}).min(1);

// `quiet` alone changes nothing: it gets the answer an empty body always got.
function validateUpdate(body) {
  const result = updateSchema.validate(body, { stripUnknown: true });
  if (!result.error && Object.keys(result.value).every((key) => ['quiet', 'seenAt'].includes(key))) return updateSchema.validate({}, { stripUnknown: true });
  return result;
}

// Does this status change email the customer "Your Waves request was updated"? measurement_review rows
// are office-only (below). A quiet change (the Portal tab's Mark handled, which can
// close an item nobody answered, and any close by a technician) tells the customer nothing.
function shouldEmailRequestUpdate(updated, statusChanged, value) {
  return statusChanged && updated.category !== 'measurement_review' && value.quiet !== true;
}

// The request this login may change. One about a bill is unknown to a technician, as in their Portal list.
async function officeRequest(req) {
  const { id } = req.params;
  if (ownRouteOnly(req)) return requestOnRoute(req, id);
  if (isTechnicianRequest(req) && await isOfficeOnly('request', id)) return null;
  return db('service_requests').where({ id }).first();
}

// A technician's save, in the transaction that proves the customer, and the home it is about, are still on their route. One who may use
// office messages closes any, still only as their screen had it.
const onRoute = (req, request, seenAt, save) => db.transaction(async (trx) => {
  const refuse = (statusCode, message) => Object.assign(new Error(message), { statusCode, isOperational: true });
  if (ownRouteOnly(req) && !await lockRequestHome(trx, req, request)) throw refuse(404, 'Service request not found');
  // The customer can add to an open request (routes/schedule.js), so what is closed is what was read.
  const now = await trx('service_requests').where({ id: request.id }).forUpdate().first('updated_at');
  if (Number(now?.updated_at) !== Number(seenAt || request.updated_at)) throw refuse(409, 'This request just changed. Refresh and look again.');
  return save(trx);
});

// The saved row holds office notes, so a technician gets back only what changed.
const requestForLogin = (req, row) => (isTechnicianRequest(req) && row ? { id: row.id, status: row.status } : row);

// GET /api/admin/requests — list service requests for staff triage.
// A technician reads one customer's, on their route. Everyone's list is the office's.
async function listForTechnician(req, res, { customerId, limit, page }) {
  if (!customerId) return res.status(403).json({ error: 'Admin access required' });
  const list = await requestsForTechnician(req, customerId, { limit, offset: (page - 1) * limit });
  return list ? res.json({ ...list, limit, page }) : res.status(404).json({ error: 'Customer not found' });
}

router.get('/', async (req, res, next) => {
  try {
    const { value, error } = listSchema.validate(req.query, { stripUnknown: true });
    if (error) return res.status(400).json({ error: error.details[0].message });
    if (isTechnicianRequest(req)) return await listForTechnician(req, res, value);
    const { status, openOnly, customerId, limit, page } = value;
    const offset = (page - 1) * limit;

    let query = db('service_requests')
      .leftJoin('customers', 'service_requests.customer_id', 'customers.id')
      .leftJoin('technicians', 'service_requests.assigned_technician_id', 'technicians.id')
      .select(
        'service_requests.id',
        'service_requests.customer_id as customerId',
        'service_requests.category',
        'service_requests.subject',
        'service_requests.description',
        'service_requests.urgency',
        'service_requests.location_on_property as locationOnProperty',
        'service_requests.status',
        'service_requests.admin_notes as adminNotes',
        'service_requests.assigned_technician_id as assignedTechnicianId',
        'service_requests.created_at as createdAt',
        'service_requests.updated_at as updatedAt',
        'service_requests.resolved_at as resolvedAt',
        'customers.first_name as customerFirstName',
        'customers.last_name as customerLastName',
        'customers.email as customerEmail',
        'customers.phone as customerPhone',
        'technicians.name as assignedTechnician',
        'service_requests.metadata',
      );
    if (status) query = query.where('service_requests.status', status);
    if (openOnly) query = query.whereNotIn('service_requests.status', TERMINAL_STATUSES);
    if (customerId) query = query.where('service_requests.customer_id', customerId);

    const rows = await query
      .orderBy('service_requests.created_at', 'desc')
      .limit(limit)
      .offset(offset);
    // The saved property a portal ticket was filed under (POST /requests
    // persists it in metadata.property) is what tells two identical tickets
    // from two houses apart where staff mark them handled (uncapped codex
    // r2a P1). Surfaced as `property`; the raw metadata stays internal.
    const requests = rows.map(({ metadata, ...r }) => {
      const property = requestProperty(metadata);
      return property ? { ...r, property } : r;
    });

    let countQuery = db('service_requests');
    if (status) countQuery = countQuery.where({ status });
    if (openOnly) countQuery = countQuery.whereNotIn('status', TERMINAL_STATUSES);
    if (customerId) countQuery = countQuery.where({ customer_id: customerId });
    const total = await countQuery.count('id as count').first();

    res.json({ requests, total: parseInt(total?.count || 0, 10), limit, page });
  } catch (err) { next(err); }
});

// GET /api/admin/requests/:id/photos — load request evidence on demand.
// Keep base64 photo data out of the triage list; staff fetch it only when
// opening the attachment strip for one request.
router.get('/:id/photos', async (req, res, next) => {
  try {
    const { value: requestId, error } = requestIdSchema.validate(req.params.id);
    if (error) return res.status(400).json({ error: 'Invalid service request id' });
    const request = isTechnicianRequest(req) ? await requestOnRoute(req, requestId)
      : await db('service_requests').where({ id: requestId }).first('id', 'photos');
    if (!request) return res.status(404).json({ error: 'Service request not found' });

    let photos = request.photos;
    if (typeof photos === 'string') {
      try { photos = JSON.parse(photos); } catch { photos = []; }
    }
    const viewable = [];
    for (const photo of Array.isArray(photos) ? photos : []) {
      const match = typeof photo === 'string' && REQUEST_PHOTO_RE.exec(photo);
      if (!match) continue;
      if (!/^hei[cf]$/i.test(match[1])) {
        viewable.push(photo);
        continue;
      }
      // Only a viewing derivative changes: retain the stored original evidence.
      const encoded = photo.slice(match[0].length);
      if (encoded.length > Math.ceil(MAX_HEIC_BYTES / 3) * 4) continue;
      try {
        const jpeg = await convertHeicToJpeg(Buffer.from(encoded, 'base64'));
        viewable.push(`data:image/jpeg;base64,${jpeg.toString('base64')}`);
      } catch {
        // One corrupt/unsupported image must not hide the other evidence.
        logger.warn(`[admin-requests] HEIC preview unavailable for request ${requestId}`);
      }
    }
    res.set('Cache-Control', 'private, no-store');
    res.json({ photos: viewable, unavailableCount: Array.isArray(photos) ? photos.length - viewable.length : 0 });
  } catch (err) { next(err); }
});

// PATCH /api/admin/requests/:id — update status / notes / assignment.
// On a real status change, email the customer (fire-and-forget).
router.patch('/:id', async (req, res, next) => {
  try {
    const { value, error } = validateUpdate(req.body);
    if (error) return res.status(400).json({ error: error.details[0].message });

    const existing = await officeRequest(req);
    if (!existing) return res.status(404).json({ error: 'Service request not found' });

    const patch = { updated_at: new Date() };
    const statusChanged = value.status !== undefined && value.status !== existing.status;
    if (statusChanged) patch.status_version = db.raw('status_version + 1');
    if (value.status !== undefined) {
      patch.status = value.status;
      // Stamp resolved_at the first time it resolves; clear if reopened.
      if (value.status === 'resolved' && existing.status !== 'resolved') {
        patch.resolved_at = new Date();
      } else if (value.status !== 'resolved' && existing.resolved_at) {
        patch.resolved_at = null;
      }
    }
    if (value.adminNotes !== undefined) patch.admin_notes = stripHtml(value.adminNotes);
    if (value.assignedTechnicianId !== undefined) patch.assigned_technician_id = value.assignedTechnicianId;

    // For a status transition, gate the write on the status we observed so two
    // concurrent PATCHes to the same target can't both "win": only the writer
    // that actually flips the status from `existing.status` updates. The loser
    // matches zero rows, so it never re-stamps updated_at (which would change
    // the sender's idempotency key) nor sends a duplicate customer email.
    const save = async (conn) => {
      const updateQuery = conn('service_requests').where({ id: req.params.id });
      if (statusChanged) updateQuery.where({ status: existing.status });
      return (await updateQuery.update(patch).returning('*'))[0];
    };
    const updated = ownRouteOnly(req) || value.seenAt ? await onRoute(req, existing, value.seenAt, save) : await save(db);

    if (statusChanged && !updated) {
      // Another writer transitioned this request first; surface the current
      // row without re-notifying.
      const current = await db('service_requests').where({ id: req.params.id }).first();
      return res.json({ request: requestForLogin(req, current), statusChanged: false });
    }

    // The writer that won the move to resolved also closes this request's
    // open admin bell alerts, as the office does: a technician finishes the office's work here.
    await closeRequestAlertsOnResolve(updated, statusChanged, { technicianId: req.technicianId, role: 'admin' });

    // measurement_review rows (the estimate "does the lawn size look off?"
    // flow) are office-only by contract — the customer is NEVER auto-messaged
    // anywhere in that lane (owner rule: the owner sends all comms; the office
    // answers a challenge with a revised estimate, not a lifecycle email). A
    // staff "Mark handled" must not leak an automated status email (codex
    // #3376 r2 P1).
    if (shouldEmailRequestUpdate(updated, statusChanged, value)) {
      // Notify the customer their request moved forward. Fire-and-forget like
      // the request-received path — an email hiccup must not fail the staff
      // action. Idempotency on the sender keys to updated_at, so each distinct
      // status change emails exactly once.
      void AccountMembershipEmail.sendRequestUpdated({
        customerId: updated.customer_id,
        request: updated,
        statusLabel: STATUS_LABELS[updated.status] || updated.status,
      }).catch((err) => logger.error(`[admin-requests] request-updated email failed for ${updated.id}: ${err.message}`));
    }

    res.json({ request: requestForLogin(req, updated), statusChanged });
  } catch (err) { next(err); }
});

module.exports = router;
