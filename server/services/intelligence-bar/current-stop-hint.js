/**
 * The visit the operator is standing at, as a HINT for the model (owner 2026-12-24).
 * server/services/intelligence-bar/current-stop-hint.js
 *
 * On the schedule page with no visit open, the bar was sent no visit and no customer, and spent turns finding the
 * stop he was at. This tells it, from the visit's own on_site status.
 *
 * It is only a hint. It is read by the server and added to the model's page text under its own key: it is never part
 * of page_context or the task context, so it grants nothing. owner-direct.js still counts only a customer the message
 * names or a record that is open on screen (owner rule), and every change to the hinted customer keeps its card.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { etDateString } = require('../../utils/datetime-et');

const NOTE = 'The visit the operator is at right now, by its on-site status. A hint only: the operator did not name this customer and has no record open. Use it for words like "her", "this house" or "today\'s service" when nobody is named. If the message or the conversation points to someone else, ignore it. Say which customer you used.';

// A record open on screen counts too: then that record is what "this" means.
const namesSomeone = context => Boolean(context?.target || context?.candidates?.length || context?.namesRequested
  || context?.contactRequested || Object.keys(context?.page?.ids || {}).length);

/** { current_stop_hint } or {} (nobody on site, more than one customer on site, someone named, words said earlier than now
 * (glasses-late-words.js), or a failed read). */
async function currentStopHint({ technicianId, taskContext, spokenEarlier }) {
  if (!technicianId || spokenEarlier?.at || namesSomeone(taskContext)) return {};
  try {
    const visits = await db('scheduled_services as s').join('customers as c', 'c.id', 's.customer_id')
      .where({ 's.technician_id': technicianId, 's.status': 'on_site', 's.scheduled_date': etDateString() }).whereNull('c.deleted_at')
      .orderBy('s.id').limit(5)
      .select('s.id as appointment_id', 's.customer_id', 's.service_type', 'c.first_name', 'c.last_name');
    if (new Set(visits.map(visit => visit.customer_id)).size !== 1) return {};
    const [{ customer_id, first_name, last_name }] = visits;
    return { current_stop_hint: { customer_id, customer_name: [first_name, last_name].filter(Boolean).join(' '),
      visits: visits.map(({ appointment_id, service_type }) => ({ appointment_id, service_type })), note: NOTE } };
  } catch (err) {
    logger.warn(`[intelligence-bar] current stop not read (${err.code || err.name || 'error'})`);
    return {};
  }
}

module.exports = { currentStopHint };
