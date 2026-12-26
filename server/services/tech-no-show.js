/**
 * A technician tells the office that nobody was home (owner 2026-12-26: "no-show, tell the office"). It rings the admins'
 * bell and writes the audit log. It never changes the visit, charges a card or tells the customer: the office marks the
 * no-show itself, because that can charge the customer's card.
 */
const db = require('../models/db');
const logger = require('./logger');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { recordAuditEvent } = require('./audit-log');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString } = require('../utils/datetime-et');

const refuse = (statusCode, message) => { throw Object.assign(new Error(message), { status: statusCode, statusCode, isOperational: true }); };

// Today's open visit on the caller's own route.
async function openVisitToday(req) {
  const own = db('scheduled_services').where({ 'scheduled_services.id': req.params.id });
  const visit = await technicianCurrentVisitFilter(req, require('./visit-hold').excludeHeld(own, 'scheduled_services'))
    .first('id', 'customer_id', 'service_type', 'scheduled_date', 'status');
  if (!visit) refuse(404, 'Service not found');
  if (visit.status === 'completed') refuse(409, 'This visit is already done.');
  if (dateOnlyString(visit.scheduled_date) !== etDateString()) refuse(409, 'Only a visit on today\'s route can be reported.');
  return visit;
}

/** POST /admin/schedule/:id/no-show-report */
async function reportNoShow(req) {
  const visit = await openVisitToday(req);
  const day = dateOnlyString(visit.scheduled_date);
  const { fitAction, lookupCustomerName } = require('./admin-alert-names');
  const receipt = await require('./admin-alert-compose').raiseAdminAlert('schedule', {
    area: 'Schedule',
    action: fitAction('Schedule', await lookupCustomerName(db, visit.customer_id), [(who) => `decide ${who}'s no-show`]),
    why: `${req.technician?.name || 'A technician'} went today and nobody was home.`,
    severity: 'needs-you',
    link: `/admin/schedule?date=${day}&appointment=${visit.id}`,
    subject: { type: 'visit', id: String(visit.id) },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    detail: `${visit.service_type || 'Visit'}. The visit is still open and the customer was not told.`,
    // One open notice per visit, however many taps.
    dedupeKey: `tech-no-show:${visit.id}:${day}`,
    dedupeOpenOnly: true,
    metadata: { technicianId: req.technicianId, customerId: visit.customer_id },
  });
  if (!receipt?.id) refuse(503, 'That did not reach the office. Call them.');
  await recordAuditEvent({
    actor_type: 'technician', actor_id: req.technicianId, action: 'visit.no_show_reported',
    resource_type: 'scheduled_service', resource_id: visit.id, metadata: {},
  }).catch((err) => logger.error(`[tech-no-show] audit failed for visit ${visit.id}: ${err.message}`));
  return { success: true };
}

module.exports = { reportNoShow };
