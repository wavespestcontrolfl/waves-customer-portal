/**
 * Contacted leads whose customer booked (owner 2026-12-23).
 *
 * Booking wins a lead only when it is the customer's first deal (lead-estimate-link.js). Any other lead of that
 * customer stayed 'contacted' for good. This closes those as 'handled': the customer booked, so nobody has to work the
 * lead, and it counts as neither won nor lost, so no win rate or ad report moves (lead-statuses.js).
 *
 * It closes a lead only when ALL of these hold:
 *   - it is 'contacted', linked to a customer, with no follow-up scheduled ahead and no open quote of its own;
 *   - that customer booked a real visit after the lead came in: on the calendar or done, not a free callback, not a
 *     Waves Assessment, not the time-less placeholder an accepted quote leaves, not a later visit of an older
 *     plan, not a follow-up of another visit;
 *   - the visit is not clearly for another service than the lead asked about;
 *   - nothing the customer asked us is still waiting for an answer (the staleness sweep's own rule);
 *   - no later event can still win it: the conversion resolver refuses this customer's leads for good.
 *
 * Runs with the 6:35 AM staleness sweep. Sends nothing. Staff can reopen a closed lead from its status menu.
 */
const db = require('../models/db');
const logger = require('./logger');
const { excludeAssessmentBookings } = require('./assessment-booking');
const { isReService } = require('./re-service');
const { TERMINAL_UNBOOKED_STATUSES } = require('./accepted-unscheduled-estimates');
const { serviceLinesConflict } = require('./call-estimate-service-match');
const { whereCustomerAskUnanswered } = require('./lead-staleness');
const { requestedFamiliesIn } = require('../utils/lead-service-interest');

// The resolver's refusals that never change: the customer already had their first close, or has no lead it could win.
const NEVER_WON = new Set(['customer_link_established', 'customer_link_not_originating', 'no_open_lead']);

// One row per (lead, visit booked after it). A later series visit is dated by when its series was
// booked; a follow-up of another visit is left out, since the visit it belongs to counts by itself.
function bookedLeadRows(conn, now) {
  return excludeAssessmentBookings(
    conn('leads')
      .join('scheduled_services as ss', 'ss.customer_id', 'leads.customer_id')
      .leftJoin('services as sv', 'sv.id', 'ss.service_id')
      .leftJoin('scheduled_services as origin', 'origin.id', 'ss.recurring_parent_id')
      .where('leads.status', 'contacted')
      .whereNull('leads.converted_at')
      .whereNull('leads.deleted_at')
      .where((q) => q.whereNull('leads.next_follow_up_at').orWhere('leads.next_follow_up_at', '<=', now))
      .whereNotIn('ss.status', TERMINAL_UNBOOKED_STATUSES)
      .where((q) => q.whereNot('ss.status', 'pending').orWhereNotNull('ss.window_start'))
      .whereRaw('ss.is_callback IS NOT TRUE')
      .whereNull('ss.parent_service_id')
      .whereNull('ss.followup_source_service_id')
      .whereRaw('COALESCE(origin.created_at, ss.created_at) > leads.created_at')
      .whereNotExists(function openQuote() {
        this.select(1).from('estimates as le')
          .whereRaw("(le.id = leads.estimate_id OR le.estimate_data->>'lead_id' = leads.id::text)")
          .whereIn('le.status', ['sent', 'viewed'])
          .whereNull('le.archived_at')
          .where((q) => q.whereNull('le.expires_at').orWhere('le.expires_at', '>', now));
      })
      .modify((q) => whereCustomerAskUnanswered(q, { now })),
    'ss',
    'sv',
  ).select('leads.id', 'leads.customer_id', 'leads.service_interest', 'ss.id as visit_id', 'ss.service_type', 'sv.service_key', 'sv.name as service_name');
}

// Is the visit one that was sold, and not clearly for another service? Older free re-services were finished without the
// callback flag. A turf pest ("Lawn Pest Control") is lawn, not pest control.
function answersTheLead(row) {
  if (isReService({ serviceKey: row.service_key, serviceName: row.service_name, serviceType: row.service_type })) return false;
  const families = (name) => requestedFamiliesIn(name).map((family) => family.key);
  return !serviceLinesConflict(families(row.service_interest), families(row.service_type));
}

// Can nothing still win a lead of this customer? With several open leads the resolver only says "ambiguous"; a deal
// already won settles it. Anything else, a failed lookup included, leaves the lead open.
async function neverWon(customerId) {
  const { invoiceSentConversionTargets, customerHasWonLead } = require('./lead-estimate-link');
  const { reason } = await invoiceSentConversionTargets(customerId);
  return NEVER_WON.has(reason) || (reason === 'ambiguous_customer_link' && customerHasWonLead(db, customerId));
}

// The list was read before the slower checks, so the lead is locked and must still qualify: staff may have set a
// follow-up or corrected the service, or the visit may have been cancelled, since.
async function closeLead(row, now) {
  return db.transaction(async (trx) => {
    await trx('leads').where({ id: row.id }).forUpdate().first('id');
    const still = await bookedLeadRows(trx, now).where({ 'leads.id': row.id, 'leads.customer_id': row.customer_id, 'ss.id': row.visit_id }).first();
    if (!still || !answersTheLead(still)) return 0;
    await trx('leads').where({ id: row.id }).update({ status: 'handled', updated_at: now });
    await trx('lead_activities').insert({
      lead_id: row.id,
      activity_type: 'status_change',
      description: 'Closed on its own: the customer booked a visit',
      performed_by: 'system',
      metadata: JSON.stringify({ auto: true, reason: 'customer_booked', scheduled_service_id: row.visit_id }),
    });
    return 1;
  });
}

// Never throws: the staleness sweep runs after it. Returns how many leads it closed.
async function closeBookedLeads({ now = new Date() } = {}) {
  let closed = 0;
  try {
    const rows = (await bookedLeadRows(db, now)).filter(answersTheLead);
    for (const row of new Map(rows.map((r) => [r.id, r])).values()) {
      if (await neverWon(row.customer_id)) closed += await closeLead(row, now);
    }
  } catch (err) {
    // Never err.message: a Knex error carries the SQL with its bindings.
    logger.error(`[lead-booked-close] failed (${err?.code || 'no code'})`);
  }
  logger.info(`[lead-booked-close] closed=${closed}`);
  return closed;
}

module.exports = { closeBookedLeads };
