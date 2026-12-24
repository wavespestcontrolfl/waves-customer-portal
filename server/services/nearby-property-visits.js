// server/services/nearby-property-visits.js
//
// Booking-screen 14-day heads-up (owner ruling 2026-12-01): when office staff
// book a visit for a customer, list open upcoming visits at the SAME property
// within ±14 days so staff can pair the new visit at the partner's exact
// arrival start hour with one tap (separate visits & invoices, one arrival
// window & one reminder, $0/mo, read-only & non-blocking).

const { addDateOnlyDays, diffDateOnlyDays } = require('../utils/date-only');
const { etDateString, sameDayWindowElapsed } = require('../utils/datetime-et');
const { arrivalStartForService } = require('./reservation-arrival');
const { excludeHeld } = require('./visit-hold');

const NEARBY_WINDOW_DAYS = 14;
const INACTIVE_STATUSES = ['cancelled', 'completed', 'rescheduled', 'skipped', 'no_show'];
// A visit someone is driving to or working on cannot take on another one.
const UNDER_WAY_STATUSES = ['en_route', 'on_site'];
const QUERY_LIMIT = 50;
const RETURN_LIMIT = 5;

function normalizeWholeHour(timeStr) {
  if (!timeStr) return null;
  const m = String(timeStr).trim().match(/^(\d{2}):(\d{2})/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (Number.isNaN(h) || Number.isNaN(min) || min !== 0 || h < 7 || h > 18) return null;
  return `${String(h).padStart(2, '0')}:00`;
}

const STAMP_COLUMNS = [
  'ss.id',
  'ss.property_id',
  'ss.technician_id',
  'ss.service_type',
  'ss.status',
  'ss.window_start',
  'ss.window_end',
  'ss.reservation_service_mix',
  'ss.estimated_duration_minutes',
  'ss.service_address_line1',
  'ss.service_address_line2',
  'ss.service_address_city',
  'ss.service_address_zip',
];

async function soleActivePropertyIdReadOnly(db, customerId) {
  const rows = await db('customer_properties')
    .where({ customer_id: customerId, active: true })
    .limit(2)
    .select('id');
  return rows.length === 1 ? rows[0].id : null;
}

async function formatNearbyVisit(db, r, anchor) {
  const resolvedStart = await arrivalStartForService(db, r);
  const start = resolvedStart ? String(resolvedStart).slice(0, 5) : null;
  const diff = diffDateOnlyDays(anchor, r.scheduled_day);
  return {
    id: r.id,
    date: r.scheduled_day,
    daysApart: diff == null ? 0 : Math.abs(diff),
    windowStart: start,
    wholeHourStart: normalizeWholeHour(start),
    serviceType: r.service_type || 'Scheduled Service',
    status: r.status || 'pending',
    technicianId: r.technician_id || null,
    technicianName: r.technician_name || null,
    estimatedDurationMinutes: Number(r.estimated_duration_minutes) || null,
  };
}

/**
 * Active upcoming visits for one customer at one premise within ±14 days of
 * `date` (never earlier than today in ET, never one under way or whose
 * arrival hour has started). When `technicianId` is passed
 * (operator explicitly chose a technician), limits matches to that same
 * technician or unassigned visits so two-tech lines are never paired onto
 * different trucks. Read-only and advisory.
 */
async function nearbyPropertyVisits(db, customerId, {
  date = null,
  propertyId = null,
  technicianId = null,
  today = etDateString(),
  premiseMatcher,
} = {}) {
  const anchor = date || today;
  const rawSince = addDateOnlyDays(anchor, -NEARBY_WINDOW_DAYS);
  const through = addDateOnlyDays(anchor, NEARBY_WINDOW_DAYS);
  const since = !rawSince || rawSince < today ? today : rawSince;
  if (!rawSince || !through || through < since) {
    return { windowDays: NEARBY_WINDOW_DAYS, anchor, since, through: through || since, count: 0, visits: [] };
  }

  const inPremise = premiseMatcher
    || await require('./review-request').trappingPremiseMatcher(customerId, {
      property_id: propertyId || await soleActivePropertyIdReadOnly(db, customerId),
    });

  const dayCol = db.raw("to_char(ss.scheduled_date, 'YYYY-MM-DD') as scheduled_day");
  const q = excludeHeld(
    db('scheduled_services as ss')
      .leftJoin('technicians as tech', 'ss.technician_id', 'tech.id')
      .where('ss.customer_id', customerId)
      .where((s) => s.whereNotIn('ss.status', [...INACTIVE_STATUSES, ...UNDER_WAY_STATUSES]).orWhereNull('ss.status'))
      .whereNull('ss.reservation_expires_at')
      .where('ss.scheduled_date', '>=', since)
      .where('ss.scheduled_date', '<=', through),
    'ss',
  );
  if (technicianId) {
    q.where((t) => t.where('ss.technician_id', technicianId).orWhereNull('ss.technician_id'));
  }

  const rows = await q
    .orderBy('ss.scheduled_date', 'asc')
    .orderBy('ss.window_start', 'asc')
    .limit(QUERY_LIMIT)
    .select(...STAMP_COLUMNS, 'tech.name as technician_name', dayCol);

  const matched = (rows || []).filter((row) => inPremise(row));
  const formatted = await Promise.all(matched.map((r) => formatNearbyVisit(db, r, anchor)));
  const visits = formatted
    // Today's visit is offered only until its arrival hour starts (owner 2026-12-24).
    .filter((v) => !sameDayWindowElapsed(v.date, v.windowStart))
    .sort((a, b) => a.daysApart - b.daysApart
      || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)
      || String(a.windowStart || '99:99').localeCompare(String(b.windowStart || '99:99')))
    .slice(0, RETURN_LIMIT);

  return {
    windowDays: NEARBY_WINDOW_DAYS,
    anchor,
    since,
    through,
    count: visits.length,
    visits,
  };
}

module.exports = {
  NEARBY_WINDOW_DAYS,
  INACTIVE_STATUSES,
  normalizeWholeHour,
  nearbyPropertyVisits,
};
