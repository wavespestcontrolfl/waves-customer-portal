'use strict';
const { UUID_PATTERN } = require('./tech-notice-scope');
const { technicianCurrentVisitFilter } = require('./technician-visit-scope');
const { excludeHeld } = require('./visit-hold');
const { stampedLine2Sql } = require('./stamped-address');

const UUID_RE = new RegExp(UUID_PATTERN, 'i');

// Each writer names its scheduled_services row under its own key. On a photo card `visit_id` is the visit GROUP.
const VISIT_KEY = Object.freeze({
  storm_watch_alert: 'job_id',
  weather_safety_advisory: 'job_id',
  customer_visit_photos: 'scheduled_service_id',
  lawn_watering_tech_note: 'service_id',
  tech_line_sms: 'reply_visit_id',
});

function cardVisitIds({ type, payload = {} }) {
  const ids = type === 'tech_open_visit_nudge'
    ? [payload.visit_ids, payload.carryover_ids].flat()
    : [payload[VISIT_KEY[type] || 'visit_id']];
  return ids.filter((id) => UUID_RE.test(String(id || ''))).map((id) => String(id).toLowerCase());
}

const joined = (parts, by) => parts.filter(Boolean).join(by);

function visitFacts(row) {
  return {
    id: row.id, date: row.date, status: row.status, customerId: row.customer_id,
    customerName: joined([row.first_name, row.last_name], ' ') || null, customerFirstName: row.first_name || null,
    customerPhone: row.phone || null, serviceType: row.service_type, windowStart: row.window_start, windowEnd: row.window_end,
    address: joined([joined([row.line1, row.line2], ' '), row.city, joined([row.state, row.zip], ' ')], ', '),
  };
}

/**
 * What a card's buttons need of its visit as it is NOW: one read by primary key for the whole page of cards, because
 * every open phone polls the feed. Only the caller's own visits that the schedule still lets them open: another
 * technician's, an ended or held visit, or one waiting for the customer to pick a day adds nothing, so no button shows.
 * `customerPhone` is the customer's phone the schedule already gives this technician for the same visit (GET /admin/schedule);
 * an on-site contact's or unknown sender's number is never here, and the route still strips it from a text's payload.
 */
async function attachCardVisits(cards, technicianId, conn) {
  const idsByCard = cards.map(cardVisitIds);
  const ids = [...new Set(idsByCard.flat())];
  if (!ids.length) return cards;
  const rows = await excludeHeld(technicianCurrentVisitFilter({ techRole: 'technician', technicianId }, conn('scheduled_services')))
    .leftJoin('customers as c', 'c.id', 'scheduled_services.customer_id')
    .whereIn('scheduled_services.id', ids)
    .whereRaw('NOT (scheduled_services.customer_pick_by IS NOT NULL AND scheduled_services.window_start IS NULL)')
    .select(
      'scheduled_services.id', 'scheduled_services.status', 'scheduled_services.customer_id',
      'scheduled_services.service_type', 'scheduled_services.window_start', 'scheduled_services.window_end',
      'c.first_name', 'c.last_name', 'c.phone',
      conn.raw("to_char(scheduled_services.scheduled_date, 'YYYY-MM-DD') as date"),
      conn.raw('COALESCE(scheduled_services.service_address_line1, c.address_line1) as line1'),
      conn.raw(`${stampedLine2Sql('scheduled_services', 'c')} as line2`),
      conn.raw('COALESCE(scheduled_services.service_address_city, c.city) as city'),
      conn.raw('COALESCE(scheduled_services.service_address_state, c.state) as state'),
      conn.raw('COALESCE(scheduled_services.service_address_zip, c.zip) as zip'),
    );
  const byId = new Map(rows.map((row) => [row.id, visitFacts(row)]));
  return cards.map((card, i) => {
    const visits = idsByCard[i].map((id) => byId.get(id)).filter(Boolean);
    return visits.length ? { ...card, visits } : card;
  });
}

module.exports = { attachCardVisits };
