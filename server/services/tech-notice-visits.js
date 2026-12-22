'use strict';
const { UUID_PATTERN } = require('./tech-notice-scope');
const { TECH_DEAD_ASSIGNMENT_STATUSES, techAccessCutoff } = require('./technician-visit-scope');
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
 */
async function attachCardVisits(cards, technicianId, conn) {
  const idsByCard = cards.map(cardVisitIds);
  const ids = [...new Set(idsByCard.flat())];
  if (!ids.length) return cards;
  const rows = await excludeHeld(conn('scheduled_services as s'), 's')
    .leftJoin('customers as c', 'c.id', 's.customer_id')
    .whereIn('s.id', ids)
    .where('s.technician_id', technicianId)
    .whereNotIn('s.status', TECH_DEAD_ASSIGNMENT_STATUSES)
    .where('s.scheduled_date', '>=', techAccessCutoff())
    .whereRaw('NOT (s.customer_pick_by IS NOT NULL AND s.window_start IS NULL)')
    .select(
      's.id', 's.status', 's.customer_id', 's.service_type', 's.window_start', 's.window_end',
      'c.first_name', 'c.last_name', 'c.phone',
      conn.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as date"),
      conn.raw('COALESCE(s.service_address_line1, c.address_line1) as line1'),
      conn.raw(`${stampedLine2Sql('s', 'c')} as line2`),
      conn.raw('COALESCE(s.service_address_city, c.city) as city'),
      conn.raw('COALESCE(s.service_address_state, c.state) as state'),
      conn.raw('COALESCE(s.service_address_zip, c.zip) as zip'),
    );
  const byId = new Map(rows.map((row) => [row.id, visitFacts(row)]));
  return cards.map((card, i) => {
    const visits = idsByCard[i].map((id) => byId.get(id)).filter(Boolean);
    return visits.length ? { ...card, visits } : card;
  });
}

module.exports = { attachCardVisits };
