/**
 * A technician moves a recurring visit to another day and its later visits move with it, as when the office moves it
 * (GATE_TECH_MOVE_SERIES, owner 2026-12-26: "He should be able to move a whole recurring series", with an admin
 * notification each time). The visit it starts from must still be theirs under the move's locks; the later visits move
 * whoever has them. "Can move visits" (scheduling/tech-move-permission.js) still applies first.
 */
const db = require('../models/db');
const logger = require('./logger');
const { techMoveSeriesLive } = require('../config/feature-gates');
const { dateOnlyString } = require('../utils/date-only');

// `actor` is a request or { techRole, technicianId }.
const mayMoveSeries = (actor) => actor.techRole === 'admin' || (Boolean(actor.technicianId) && techMoveSeriesLive());

// The rebooker's fence for a technician's series move. The office's moves carry the pin alone.
function seriesFence(actor, pin) {
  if (actor.techRole === 'admin') return pin ? { expectAnchor: pin } : {};
  return { expectAnchor: { ...pin, technician_id: actor.technicianId }, movesWholePlan: true };
}

async function ringAdmins(req, visitId, { from, to, moveId }) {
  const { fitAction, lookupCustomerName, shortDateET } = require('./admin-alert-names');
  const visit = await db('scheduled_services').where({ id: visitId }).first('customer_id', 'service_type');
  const [was, now] = [from, to].map((date) => shortDateET(`${dateOnlyString(date)}T12:00:00Z`));
  await require('./admin-alert-compose').raiseAdminAlert('schedule', {
    area: 'Schedule',
    action: fitAction('Schedule', await lookupCustomerName(db, visit.customer_id), [(who) => `check ${who}'s moved plan`]),
    why: `${req.technician?.name || 'A technician'} moved the ${was} visit to ${now}, and the later visits with it.`,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${visit.customer_id}`,
    subject: { type: 'visit', id: String(visitId) },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    detail: `${visit.service_type || 'Visit'}.\n${req.body?.notifyCustomer === false ? 'The technician chose not to text the customer.' : 'The customer gets the usual text about the new day.'}`,
    dedupeKey: `tech-move-series:${moveId}`, // a retry answers with the same move
    metadata: { technicianId: req.technicianId, customerId: visit.customer_id },
  });
}

/**
 * After a move is saved. `results` is what the mover answered, one entry for each stop it moved: a stop that moved its
 * later visits too carries its series_moves id. A failed bell never fails the move.
 */
async function tellOfficeOfSeriesMove(req, visitId, from, results = []) {
  if (req.techRole === 'admin') return;
  // One bell for each plan that moved: a customer's whole day (scope 'customer') can shift several.
  for (const move of results.filter((entry) => entry.seriesMoveId)) {
    const id = move.id || visitId;
    await ringAdmins(req, id, { from, to: move.newDate, moveId: move.seriesMoveId })
      .catch((err) => logger.error(`[tech-move-series] bell failed for visit ${id} by ${req.technicianId}: ${err.message}`));
  }
}

module.exports = { mayMoveSeries, seriesFence, tellOfficeOfSeriesMove };
