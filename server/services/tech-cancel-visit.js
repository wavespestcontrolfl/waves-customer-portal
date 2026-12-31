/**
 * A technician cancels or skips a visit on their own route, or ends that visit's plan, and decides on the late-cancel
 * fee (GATE_TECH_CANCEL_VISITS, owner 2026-12-26: "give him availability to cancel or skip a visit and just get an
 * admin notification", "he can decide on the fee", "he should be able to cancel a plan with a customer on his route").
 *
 * The cancel is the office's own (PUT /admin/dispatch/:serviceId/status): same customer text, fee, invoice and plan
 * rules. This module says who may use it and rings the admins each time.
 */
const db = require('../models/db');
const logger = require('./logger');
const { techCancelVisitsLive } = require('../config/feature-gates');
const { isTechnicianRequest, lockOwnedLiveVisit } = require('./technician-visit-scope');
const { dateOnlyString } = require('../utils/date-only');

const mayCancelVisits = (req) => req.techRole === 'admin' || (isTechnicianRequest(req) && techCancelVisitsLive());
const waivesFee = (req) => mayCancelVisits(req) && req.body?.waiveCardHoldFee === true;

// Asked by the plan cancel under its locks: the visit it starts from may have moved to someone else meanwhile.
async function lostVisit(req, visitId, trx) {
  if (!isTechnicianRequest(req)) return null;
  try {
    await lockOwnedLiveVisit(trx, req, visitId, ['id']);
    return null;
  } catch (err) {
    if (err.code !== 'service_not_assigned') throw err;
    return 'This visit is no longer yours. Refresh the schedule.';
  }
}

// A refused plan cancel names the customer profile, which a technician does not have.
const OFFICE_ENDS_PLAN = new Set(['pending_prepay_invoice', 'BILLING_COVERED_VISIT']);
function planRefusal(req, body) {
  if (!isTechnicianRequest(req) || !OFFICE_ENDS_PLAN.has(body.code)) return body;
  return { ...body, error: 'A visit on this plan is already paid or billed. Ask the office to end the plan.' };
}

function whatHappened({ toStatus, planVisits, linkedVisits }, day) {
  if (toStatus === 'skipped') return { did: `skipped the ${day} visit`, check: 'skipped visit' };
  if (planVisits) return { did: `ended the plan and canceled ${planVisits} ${planVisits === 1 ? 'visit' : 'visits'}`, check: 'ended plan' };
  if (linkedVisits) return { did: `canceled ${linkedVisits} linked visits on ${day}`, check: 'canceled visits' };
  return { did: `canceled the ${day} visit`, check: 'canceled visit' };
}

const feeLine = (req) => (waivesFee(req) ? 'Late-cancel fee: waived.' : 'Late-cancel fee: not waived. It is charged only if one applied.');

function detailOf(req, visit, { toStatus, partlyWaived }, day) {
  const lines = [`${visit.service_type || 'Visit'}, ${day}.`];
  if (toStatus === 'cancelled') {
    lines.push(partlyWaived ? 'Late-cancel fee: waived for one home, not for the other.' : feeLine(req));
    lines.push(req.body?.notifyCustomer === false ? 'The technician chose not to text the customer.' : 'The customer gets the usual cancellation text.');
  }
  if (req.body?.notes) lines.push(`Note: ${req.body.notes}`);
  return lines.join('\n');
}

async function ringAdmins(req, visit, change) {
  const { fitAction, lookupCustomerName, shortDateET } = require('./admin-alert-names');
  const day = shortDateET(`${dateOnlyString(visit.scheduled_date)}T12:00:00Z`);
  const { did, check } = whatHappened(change, day);
  await require('./admin-alert-compose').raiseAdminAlert('schedule', {
    area: 'Schedule',
    action: fitAction('Schedule', await lookupCustomerName(db, visit.customer_id), [(who) => `check ${who}'s ${check}`]),
    why: `${req.technician?.name || 'A technician'} ${did}.`,
    severity: 'needs-you',
    link: `/admin/customers?customerId=${visit.customer_id}`,
    subject: { type: 'visit', id: String(visit.id) },
    doneWhen: 'admin_reviewed',
    who: 'person',
  }, {
    bell: true,
    detail: detailOf(req, visit, change, day),
    dedupeKey: `tech-cancel:${visit.id}:${change.toStatus}:${change.planVisits ? 'plan' : 'visit'}`,
    dedupeOpenOnly: true,
    metadata: { technicianId: req.technicianId, customerId: visit.customer_id },
  });
}

/** After the change is saved. `visit` is the row as it was before. A failed bell never fails the cancel. */
async function tellOfficeOfCancel(req, visit, change) {
  if (!isTechnicianRequest(req) || !['cancelled', 'skipped'].includes(change.toStatus) || visit.status === change.toStatus) return;
  await ringAdmins(req, visit, change)
    .catch((err) => logger.error(`[tech-cancel] bell failed for visit ${visit.id} by ${req.technicianId}: ${err.message}`));
}

module.exports = { mayCancelVisits, waivesFee, lostVisit, planRefusal, tellOfficeOfCancel };
