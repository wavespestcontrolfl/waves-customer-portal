/**
 * Tech open-visit nudge: one evening reminder to each technician who still has
 * open visits from TODAY.
 *
 * Owner request 2026-09-28: about a third of visits each week are left open
 * past their day, because arrival / on_site is set by the geofence and nothing
 * reminds the tech to tap Complete.
 *
 * When (owner 2026-12-23, "more precision"): not at a fixed time. The 2-minute
 * job (time-tracking-crons.js) asks evening-nudge-timing.js from 6 PM to 10 PM
 * ET, and the reminder goes out once the truck is parked (at home or the shop,
 * or 10 minutes anywhere else), no service is under way and no stop is left to
 * run. From 9:30 PM a technician still not free gets the card with no push. It
 * replaces the 6:05 PM and 7 PM sends.
 *
 * Gate: GATE_TECH_OPEN_VISIT_NUDGE allows the owner's paid text fallback only,
 * off unless exactly 'true', read at CALL time. Cards and pushes are free and
 * always on.
 *
 * Dedupe: exactly one reminder per technician per ET day, durable across
 * restarts and instances: before sending, this claims a `tech_notifications`
 * row keyed on `dedupe_key = "tech_open_visit_nudge:<technicianId>:<etDate>"`
 * (GLOBAL UNIQUE index, migration 20260911000020_follow_through_alerts.js).
 * The claim goes back only when nothing was tried (nothing left to nudge, a
 * failed read). A refused send keeps it: the job runs every 2 minutes, and
 * would otherwise try the same send all evening.
 *
 * Channel: the owner gets a banner or a text; every other tech gets a
 * tech-home card (kept until "Got it") plus a push. sendSMS
 * writes sms_log + a conversations thread for every text, and only owner
 * phones are filtered out of the communications views, so a hired tech's
 * cell would land in the customer inbox (Codex r2) — card + push is the
 * staff channel tech-line.js and tech-visit-notifications.js already use. The
 * owner's technicians.phone is the office line, so the text goes to
 * ADAM_PHONE (ownerCell); usableCell keeps a Waves line from ever being the
 * recipient. messageType 'internal_alert' with `allowOwnerSms`, because an
 * owner-phone internal_alert is otherwise redirected into the admin bell;
 * OWNER_SMS_DISABLED still applies. A tech marked out for today
 * (technician_absences) is skipped, and members of one visit group count as
 * one stop.
 *
 * Owner banner (owner 2026-11-04, "banner"): the owner gets the same words as a
 * Waves Admin phone banner (the open_visits_nudge trigger, pushOnly to his own
 * admin user, a tap opens Schedule) instead of the text. The banner counts only
 * when a device accepted it (push sent > 0); otherwise the same text goes out,
 * so the nudge is never lost. Never both. Both open the same card every technician gets, with a Finish button per visit:
 * until 2026-12-26 his row was saved as a dismissed marker, so his tap opened Schedule with nothing to finish.
 *
 * Carry-over (owner 2026-11-02): the reminder also names every re-service
 * (callback or pest/lawn re-service) still open from the last 30 days before
 * today, until it is closed. The dedupe key stays one claim per technician per
 * ET day.
 */
const db = require('../models/db');
const logger = require('./logger');
const TwilioService = require('./twilio');
const { isAssignable, absentTechDays } = require('./technician-eligibility');
const { usableCell } = require('./tech-line');
const { eveningTiming, inEveningHours } = require('./evening-nudge-timing');
const { etDateString, etParts } = require('../utils/datetime-et');
const { publicPortalUrl } = require('../utils/portal-url');
const { noticesUrl } = require('./field-links');

const GATE = 'GATE_TECH_OPEN_VISIT_NUDGE';
const CARRYOVER_DAYS = 30;
const RESERVICE_KEYS = ['pest_re_service', 'lawn_re_service'];
// Same allowlist the stale-visit sweep rings the admin about — every status
// that still means "not done." completed/cancelled/skipped/rescheduled/
// no_show are excluded on purpose; a visit that ended has nothing left to
// nudge.
const OPEN_STATUSES = ['pending', 'confirmed', 'en_route', 'on_site'];
// Never tapped En Route — listed too (a third of the 2026-09-28 backlog was
// never started), but marked so the tech knows it needs closing, not finishing.
const NOT_STARTED = new Set(['pending', 'confirmed']);
const NOTIFICATION_TYPE = 'tech_open_visit_nudge';
const MAX_LISTED = 5;

function enabled() {
  // Strict '===' (not the permissive gateEnvValue '1'/'true'/'on' parse):
  // this gate texts a tech's personal phone, so it ships dark until the
  // owner sets the literal string 'true'.
  return process.env[GATE] === 'true';
}

const VISIT_COLUMNS = [
  's.id as visit_id',
  's.visit_id as stop_id',
  's.status',
  's.arrived_at',
  's.window_start',
  's.service_type',
  's.technician_id',
  't.name as tech_name',
  't.employment_status',
  't.field_dispatchable',
  't.phone as tech_phone',
  'c.first_name as cust_first_name',
  'c.last_name as cust_last_name',
];

// An uncommitted slot hold (public-estimate reservation: no customer + a
// reservation stamp) is not a booking — same filter as occupancy.js.
function notSlotHold(q) {
  return q.whereNotNull('s.customer_id').orWhereNull('s.reservation_expires_at');
}

// Today's open visits with a technician assigned, joined to the technician
// and customer rows the message needs. Ordered by window so a tech's list
// reads chronologically and the "+N more" tail drops the latest stops. A
// visit whose window starts after the send time (an evening stop) hasn't
// happened yet, so it is left out; a visit with no window is kept.
async function findOpenVisitsToday(now, technicianId = null) {
  const today = etDateString(now);
  const { hour, minute } = etParts(now);
  const nowHHMM = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const { heldVisitSubquery } = require('./street-level-hold');
  const { isInternalTestCustomerId } = require('./internal-test-customers');
  let query = require('./visit-hold').excludeHeld(db('scheduled_services as s')
    .join('technicians as t', 's.technician_id', 't.id')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .where('s.scheduled_date', today)
    .whereIn('s.status', OPEN_STATUSES)
    .whereNotNull('s.technician_id')
    .where((q) => q.whereNull('s.window_start').orWhere('s.window_start', '<=', nowHHMM))
    .where(notSlotHold)
    .whereNotExists(function unclearedAddressHold() { heldVisitSubquery(this, 's'); }), 's')
    .orderBy('s.window_start', 'asc');
  if (technicianId) query = query.where('s.technician_id', technicianId);
  const rows = await query.select(...VISIT_COLUMNS, 's.customer_id');
  return rows.filter((row) => !isInternalTestCustomerId(row.customer_id));
}

// "today minus 30 days" from the ET date string itself, so a DST change never
// shifts the floor by a day.
function carryoverFloor(today) {
  const d = new Date(`${today}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - CARRYOVER_DAYS);
  return d.toISOString().slice(0, 10);
}

// Re-services AND stuck en_route/on_site visits still open from an earlier day
// (last 30 ET days) so unclosed stops never disappear after day 0 (P1-16).
async function findCarryoverVisits(now, technicianId = null) {
  const today = etDateString(now);
  const { heldVisitSubquery } = require('./street-level-hold');
  const { isInternalTestCustomerId } = require('./internal-test-customers');
  let query = require('./visit-hold').excludeHeld(db('scheduled_services as s')
    .join('technicians as t', 's.technician_id', 't.id')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('services', 's.service_id', 'services.id')
    .where('s.scheduled_date', '<', today)
    .where('s.scheduled_date', '>=', carryoverFloor(today))
    .whereIn('s.status', OPEN_STATUSES)
    .whereNotNull('s.technician_id')
    .where((q) => q
      .where('s.is_callback', true)
      .orWhereIn('services.service_key', RESERVICE_KEYS)
      .orWhereIn('s.status', ['en_route', 'on_site']))
    .where((q) => q.whereNull('s.track_state').orWhereNotIn('s.track_state', ['complete', 'cancelled']))
    .where(notSlotHold)
    .whereNotExists(function unclearedAddressHold() { heldVisitSubquery(this, 's'); }), 's')
    .orderBy('s.scheduled_date', 'asc')
    .orderBy('s.window_start', 'asc');
  if (technicianId) query = query.where('s.technician_id', technicianId);
  const rows = await query.select(
    ...VISIT_COLUMNS,
    's.customer_id',
    's.is_callback',
    'services.service_key',
    db.raw("to_char(s.scheduled_date, 'YYYY-MM-DD') as scheduled_day"),
  );
  return rows.filter((row) => !isInternalTestCustomerId(row.customer_id));
}

function isReserviceRow(row) {
  if (row.is_callback === true || RESERVICE_KEYS.includes(row.service_key)) return true;
  // Real Postgres rows always populate is_callback (boolean) or service_key;
  // never expand paid SMS eligibility from free-text service_type labels.
  if (row.is_callback !== undefined || row.service_key !== undefined) return false;
  return /\bre-?service\b/i.test(String(row.service_type || ''));
}

// Flat rows -> one entry per technician, in first-seen (= earliest window)
// order. Members of one visit group (shared scheduled_services.visit_id) are
// ONE stop with one closeout in the tech portal, so they collapse into one
// line: service types joined, "not started" only if no member has started.
function groupByTechnician(rows) {
  const order = [];
  const byId = new Map();
  for (const row of rows) {
    const id = String(row.technician_id);
    if (!byId.has(id)) {
      byId.set(id, {
        tech: {
          id,
          name: row.tech_name,
          employment_status: row.employment_status,
          field_dispatchable: row.field_dispatchable,
          phone: row.tech_phone,
        },
        visits: [],
        stops: new Map(),
      });
      order.push(id);
    }
    const group = byId.get(id);
    const stopKey = String(row.stop_id || row.visit_id);
    const isReservice = isReserviceRow(row);
    const existing = group.stops.get(stopKey);
    if (existing) {
      existing.ids.push(row.visit_id);
      if (row.service_type && !existing.serviceTypes.includes(row.service_type)) existing.serviceTypes.push(row.service_type);
      if (!NOT_STARTED.has(row.status)) existing.status = row.status;
      if (isReservice) existing.isReservice = true;
      continue;
    }
    const stop = {
      id: row.visit_id,
      ids: [row.visit_id],
      status: row.status,
      windowStart: row.window_start,
      day: row.scheduled_day,
      arrivedAt: row.arrived_at,
      serviceTypes: row.service_type ? [row.service_type] : [],
      customerFirst: row.cust_first_name,
      customerLast: row.cust_last_name,
      isReservice,
    };
    group.stops.set(stopKey, stop);
    group.visits.push(stop);
  }
  return order.map((id) => {
    const { tech, visits } = byId.get(id);
    return { tech, visits };
  });
}

// "Maria S." — first name + last initial ONLY. Never the full last name
// (this text can sit on a lock screen).
function customerLabel(visit) {
  const first = String(visit.customerFirst || '').trim();
  const lastInitial = String(visit.customerLast || '').trim().slice(0, 1);
  if (first && lastInitial) return `${first} ${lastInitial}.`;
  if (first) return first;
  return 'Customer';
}

// window_start is a TIME column ('HH:MM' / 'HH:MM:SS') — "2:00 PM", ET
// wall-clock, no timezone math needed (the column IS the ET wall clock).
function clock12(value) {
  if (!value) return null;
  const [hStr, mStr] = String(value).split(':');
  const h = Number(hStr);
  const m = Number(mStr || 0);
  if (!Number.isInteger(h)) return null;
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const meridiem = h < 12 ? 'AM' : 'PM';
  return `${hour12}:${String(m).padStart(2, '0')} ${meridiem}`;
}

// Plain " - " separators: a middle dot or em dash is outside GSM-7 and would
// force the whole text into UCS-2 (twice the segments, and long UCS-2 texts
// have gone missing on handsets — see the GSM normalizer's notes).
function visitLine(visit) {
  const time = clock12(visit.windowStart) || 'No time';
  const services = (visit.serviceTypes || []).join(' + ') || 'Service';
  const line = `${time} - ${customerLabel(visit)} - ${services}`;
  return NOT_STARTED.has(visit.status) ? `${line} (not started)` : line;
}

// "Waves: 3 visits from today are still open. Tap to close out: <link>" then
// up to MAX_LISTED lines, then "+N more". One plain-text message, no
// signature (owner ruling: brand is just "Waves").
function visitLines(visits) {
  const shown = visits.slice(0, MAX_LISTED);
  const lines = shown.map(visitLine);
  const overflow = visits.length - shown.length;
  if (overflow > 0) lines.push(`+${overflow} more`);
  return lines;
}

// "Mon Oct 27" from a YYYY-MM-DD string. Built from noon UTC and formatted in
// UTC, so no timezone can move the day.
function dayLabel(day) {
  const d = new Date(`${day}T12:00:00Z`);
  if (!day || Number.isNaN(d.getTime())) return 'Earlier';
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
      .formatToParts(d).map((p) => [p.type, p.value]),
  );
  return `${parts.weekday} ${parts.month} ${parts.day}`;
}

function carryoverLine(stop) {
  const services = (stop.serviceTypes || []).join(' + ') || 'Service';
  const line = `${dayLabel(stop.day)} - ${customerLabel(stop)} - ${services}`;
  return NOT_STARTED.has(stop.status) ? `${line} (not started)` : line;
}

function carryoverLines(stops) {
  const shown = stops.slice(0, MAX_LISTED);
  const lines = shown.map(carryoverLine);
  const overflow = stops.length - shown.length;
  if (overflow > 0) lines.push(`+${overflow} more`);
  return lines;
}

function allReserviceCarryovers(carryovers) {
  return Array.isArray(carryovers) && carryovers.length > 0 && carryovers.every((c) => c.isReservice !== false);
}

// Body under the header: today's lines, then (when both exist) the
// carry-over sub-header and its lines.
function bodyLines(visits, carryovers) {
  if (!carryovers.length) return visitLines(visits);
  if (!visits.length) return carryoverLines(carryovers);
  const label = allReserviceCarryovers(carryovers)
    ? 'Re-services still open from earlier days:'
    : 'Visits still open from earlier days:';
  return [...visitLines(visits), label, ...carryoverLines(carryovers)];
}

// "3 visits from today are still open" / "2 re-services from earlier days are still open": the sentence the text and
// the owner's banner both lead with.
function headlineText(visits, carryovers = []) {
  if (visits.length) return `${visits.length} visit${visits.length === 1 ? '' : 's'} from today are still open`;
  const n = carryovers.length;
  const noun = allReserviceCarryovers(carryovers) ? 're-service' : 'visit';
  return `${n} ${noun}${n === 1 ? '' : 's'} from earlier days ${n === 1 ? 'is' : 'are'} still open`;
}

function buildMessage(visits, carryovers = []) {
  const link = `${publicPortalUrl()}${noticesUrl()}`;
  const header = `Waves: ${headlineText(visits, carryovers)}. Tap to close out: ${link}`;
  return [header, ...bodyLines(visits, carryovers)].join('\n');
}

// Stored with the claim row and the card: the stop ids behind the text.
function nudgePayload(visits, carryovers) {
  const payload = { visit_ids: visits.flatMap((v) => v.ids), count: visits.length };
  if (carryovers) {
    payload.carryover_ids = carryovers.flatMap((v) => v.ids);
    payload.carryover_count = carryovers.length;
  }
  return payload;
}

function dedupeKeyFor(technicianId, etDate) {
  return `${NOTIFICATION_TYPE}:${technicianId}:${etDate}`;
}

// The SMS target, for the owner only. sendSMS writes sms_log + a
// conversations thread for every text, and only owner phones are filtered
// out of the communications views — a hired tech's cell would land in the
// customer inbox as an unknown contact (Codex r2), so other techs get a push
// instead. The owner's technicians.phone is the office line (tech-line.js
// usableCell note), so the text goes to ADAM_PHONE, the cell owner alerts
// already use. usableCell guards both: a Waves line is never the recipient.
function ownerCell(tech) {
  if (!tech.phone || !TwilioService.isKnownOwnerPhone(tech.phone)) return null;
  return usableCell(tech) || usableCell({ id: tech.id, phone: process.env.ADAM_PHONE });
}

// Log tag for a caught error: never err.message, which can carry the bound
// SQL values (the message body names customers) or a recipient number.
function errTag(err) {
  return err?.code || err?.name || 'error';
}

// Claims today's slot for this technician. Returns true when THIS call won
// the claim (the row was inserted) — false when a dedupe_key collision means
// either an earlier run today already claimed it, or a concurrent replica
// just did. onConflict/ignore is the same idempotent-insert shape
// tech-visit-notifications.js's recordTrackingNotice uses against the same
// column. The row is born read + dismissed: it is the send marker, not a
// card — GET /api/tech/notifications skips dismissed rows, so the tech home
// never renders the SMS body (raw link included) as a second notice.
async function claimToday(technicianId, etDate, message, payload) {
  const now = new Date();
  const inserted = await db('tech_notifications')
    .insert({
      technician_id: technicianId,
      type: NOTIFICATION_TYPE,
      dedupe_key: dedupeKeyFor(technicianId, etDate),
      message,
      payload: JSON.stringify(payload),
      read: true,
      dismissed_at: now,
    })
    .onConflict('dedupe_key')
    .ignore()
    .returning('id');
  return inserted.length > 0;
}

// Undo a claim with nothing sent or tried. Best-effort: a failed delete only
// means no reminder today, never a duplicate.
async function releaseClaim(technicianId, etDate) {
  try {
    await db('tech_notifications')
      .where({ dedupe_key: dedupeKeyFor(technicianId, etDate), type: NOTIFICATION_TYPE })
      .del();
  } catch (err) {
    logger.warn(`[tech-open-visit-nudge] claim release failed for ${technicianId}: ${errTag(err)}`);
  }
}

// The owner's banner: the same words as the text, minus the link (a tap opens the same page). pushOnly
// to the owner's own admin user (technicians.id is the admin user id, as cardNudge's push relies on), so no bell row and
// no other admin's phone. True only when a device accepted it (push sent > 0): a Push Settings switch off, no device, a
// policy silence or any error is false, and the caller falls back to the text. Never throws.
async function bannerNudge(tech, visits, carryovers, etDate) {
  try {
    const { triggerNotification } = require('./notification-triggers');
    const result = await triggerNotification('open_visits_nudge', {
      headline: headlineText(visits, carryovers),
      lines: bodyLines(visits, carryovers),
      day: etDate,
    }, { pushOnly: true, adminOnly: true, onlyUserIds: [tech.id] });
    if (result?.push?.sent > 0) return true;
    logger.info(`[tech-open-visit-nudge] banner not accepted for ${tech.id}, sending the text`);
    return false;
  } catch (err) {
    logger.warn(`[tech-open-visit-nudge] banner failed for ${tech.id}, sending the text: ${errTag(err)}`);
    return false;
  }
}

// The owner: one text, tried once a day whatever the answer.
async function smsNudge(tech, cell, message) {
  try {
    const result = await TwilioService.sendSMS(cell, message, {
      messageType: 'internal_alert',
      // `cell` is always a known owner phone (ownerCell), so no
      // unknown-recipient override is needed. Without allowOwnerSms,
      // twilio.js redirects an owner-phone internal_alert into the admin
      // bell instead of texting it — the channel this nudge replaces.
      // OWNER_SMS_DISABLED still silences it (checked separately).
      allowOwnerSms: true,
    });
    // Delivered only on a provider accept, or the push-routing layer's
    // in-app delivery. Every other answer is not: success:false, and the
    // success:true sentinels (suppressed for OWNER_SMS_DISABLED, gateBlocked
    // for the SMS gate, templateDisabled).
    if (result?.deliveryOutcome === 'accepted' || result?.pushRouted === true) return true;
    logger.warn(`[tech-open-visit-nudge] text not delivered for ${tech.id}: ${result?.code || result?.sid || 'refused'}`);
    return false;
  } catch (err) {
    logger.error(`[tech-open-visit-nudge] send threw for ${tech.id}: ${errTag(err)}`);
    return false;
  }
}

// Their shift is still running: the card then says to clock out too, and the 9 PM reminder stays away (owner 2026-12-24,
// one evening card). A read that fails says nothing about the clock, so the 9 PM reminder still goes.
const VISITS_ONLY = Object.freeze({ lines: [], payload: {}, pushBody: 'Tap to close them out.' });
const VISITS_AND_CLOCK = Object.freeze({
  lines: ['You are still clocked in. Clock out when you are done.'], payload: { clock_out: true }, pushBody: 'Close them out, then clock out.',
});
async function clockPart(technicianId) {
  try {
    const shift = await db('time_entries').where({ technician_id: technicianId, entry_type: 'shift', status: 'active' }).first('id');
    return shift ? VISITS_AND_CLOCK : VISITS_ONLY;
  } catch (err) {
    logger.warn(`[tech-open-visit-nudge] shift check failed for ${technicianId}: ${errTag(err)}`);
    return VISITS_ONLY;
  }
}

/** Today's evening card already told this technician to clock out. */
async function toldToClockOut(technicianId, etDate) {
  const row = await db('tech_notifications').where({ dedupe_key: dedupeKeyFor(technicianId, etDate) })
    .whereRaw("payload->>'clock_out' = 'true'").first('id');
  return Boolean(row);
}

function cardHeadline(visits, carry) {
  const count = visits.length;
  const carryNoun = allReserviceCarryovers(carry) ? 're-service' : 'visit';
  return count
    ? `${count} visit${count === 1 ? '' : 's'} from today still open`
    : `${carry.length} ${carryNoun}${carry.length === 1 ? '' : 's'} from earlier days still open`;
}

// The day truckTimesForVisits reads for a visit: when it was arrived at, else its own day.
const truckDaySql = (t) => `COALESCE((COALESCE(${t}.arrived_at, ${t}.actual_start_time, ${t}.check_in_time) AT TIME ZONE 'America/New_York')::date, ${t}.scheduled_date)`;

// When the truck was at each visit (bouncie-visit-proof.js), so the card can say it and Finish can fill in the minutes.
// Two visits of one customer whose truck time is read from the same day share it, so neither gets it as its own minutes.
// Best effort.
// Today's visits and those arrived at today are read; what an earlier card knew is kept for a visit still listed.
async function truckTimes(techId, now, visits, carry) {
  const etDate = etDateString(now);
  try {
    const listed = [...visits, ...carry].flatMap((stop) => stop.ids);
    const fresh = [...visits, ...carry.filter((stop) => stop.arrivedAt && etDateString(new Date(stop.arrivedAt)) === etDate)].flatMap((stop) => stop.ids);
    const earlier = await db('tech_notifications').where({ technician_id: techId, type: NOTIFICATION_TYPE })
      .whereRaw("payload->'truck' IS NOT NULL").orderBy('created_at', 'desc').first('payload');
    const known = Object.fromEntries(Object.entries(earlier?.payload?.truck || {}).filter(([id]) => listed.includes(id)));
    const read = await require('./bouncie-visit-proof').truckTimesForVisits(fresh, { now });
    const shared = Object.keys(read).length ? await db('scheduled_services as s')
      .join('scheduled_services as o', function sameDoorSameDay() {
        this.on('o.customer_id', 's.customer_id').andOn('o.id', '<>', 's.id');
      })
      .whereRaw(`${truckDaySql('o')} = ${truckDaySql('s')}`)
      .whereIn('s.id', Object.keys(read)).whereNotIn('o.status', ['cancelled', 'skipped', 'rescheduled', 'no_show'])
      .whereRaw('(s.visit_id IS NULL OR o.visit_id IS DISTINCT FROM s.visit_id)')
      .distinct('s.id') : [];
    for (const { id } of shared) read[id].shared = true;
    return { ...known, ...read };
  } catch (err) {
    logger.warn(`[tech-open-visit-nudge] truck times not read for ${techId}: ${errTag(err)}`);
    return {};
  }
}

// The day's marker row becomes the card a tapped reminder opens.
async function writeCard(tech, visits, now, carryovers, clock) {
  const etDate = etDateString(now);
  const carry = carryovers || [];
  const headline = cardHeadline(visits, carry);
  const truck = await truckTimes(tech.id, now, visits, carry);
  return db('tech_notifications')
    .where({ dedupe_key: dedupeKeyFor(tech.id, etDate), type: NOTIFICATION_TYPE })
    .update({
      message: [`${headline}.`, ...bodyLines(visits, carry), ...clock.lines].join('\n'),
      payload: JSON.stringify({ headline, ...nudgePayload(visits, carryovers), ...(Object.keys(truck).length && { truck }), ...clock.payload }),
      read: false,
      dismissed_at: null,
      updated_at: new Date(),
    });
}

// Technician alerts are off (tech-alerts.js): the office's notification in place of the card. Not on record = the day's slot is
// given back, so a later run tries again.
async function tellOfficeOfNudge(tech, visits, carry, { etDate, banner }) {
  const n = visits.length + carry.length;
  const told = await require('./tech-alerts').tellOffice({
    technicianId: tech.id, key: dedupeKeyFor(tech.id, etDate), banner, detail: bodyLines(visits, carry).join('\n'),
    say: (_who, name) => `${name} has ${n} open visit${n === 1 ? '' : 's'}`, why: () => cardHeadline(visits, carry),
  });
  if (!told) await releaseClaim(tech.id, etDate);
  return told;
}

// Every tech but the owner (tech-line.js / tech-visit-notifications.js
// pattern — staff-only, never a customer thread): the day's marker row
// becomes a tech-home card, kept until "Got it", then one best-effort push.
// The card is the durable copy, so a push that reaches no device still
// leaves the reminder on the tech home. `quiet` leaves out the push.
async function cardNudge(tech, visits, now, carryovers = null, { quiet = false } = {}) {
  const etDate = etDateString(now);
  const carry = carryovers || [];
  const headline = cardHeadline(visits, carry);
  const clock = await clockPart(tech.id);
  try {
    if (!await writeCard(tech, visits, now, carryovers, clock)) return false;
    // Sent after 9 PM: this card takes over from the clock-out reminder already on Today.
    if (clock.payload.clock_out) {
      await db('tech_notifications').where({ dedupe_key: `tech_clock_out_reminder:${tech.id}:${etDate}` })
        .whereNull('dismissed_at').update({ dismissed_at: new Date() });
    }
  } catch (err) {
    logger.error(`[tech-open-visit-nudge] card write failed for ${tech.id}: ${errTag(err)}`);
    await releaseClaim(tech.id, etDate);
    return false;
  }
  if (!require('./tech-alerts').techAlertsOn()) {
    return tellOfficeOfNudge(tech, visits, carry, { etDate, banner: !quiet });
  }
  if (quiet) return true;
  try {
    const PushService = require('./push-notifications');
    await PushService.sendToAdminUser(tech.id, {
      title: headline,
      body: clock.pushBody,
      url: require('./field-links').NOTICES_URL,
      tag: `${NOTIFICATION_TYPE}-${etDate}`,
      techAlert: 'tech_evening',
      alertRef: await require('./shown-alerts').cardRefByKey(dedupeKeyFor(tech.id, etDate)),
    });
  } catch (err) {
    logger.warn(`[tech-open-visit-nudge] push failed for ${tech.id} (card already written): ${errTag(err)}`);
  }
  return true;
}

// Today's stops and the carry-over stops one technician holds right now.
// Null when both are empty.
async function readLiveStops(techId, now) {
  const pick = (rows) => groupByTechnician(rows).find((g) => g.tech.id === String(techId));
  const today = pick(await findOpenVisitsToday(now, techId));
  const carry = pick(await findCarryoverVisits(now, techId));
  const base = today || carry;
  if (!base) return null;
  return { tech: base.tech, visits: today ? today.visits : [], carryovers: carry ? carry.visits : [] };
}

// Re-read at the send boundary: a visit finished or reassigned, a phone
// changed, or the tech marked out (tech-out.js leaves an absent tech's stops
// assigned for redistribution) after the sweep read must not be listed or
// sent. Nothing to nudge gives the slot back. Both today's stops and the
// carry-over stops are re-read.
async function deliverNudge(techId, etDate, now, { quiet = false } = {}) {
  let live;
  let absent;
  try {
    live = await readLiveStops(techId, now);
    // includeOffDays: false - an open visit a technician really holds on a day
    // they do not work (an office placement) still gets its nudge.
    absent = await absentTechDays(db, { dateFrom: etDate, dateTo: etDate, technicianIds: [techId], includeOffDays: false });
  } catch (err) {
    // One tech's failed re-read must not end the run for the rest, nor keep
    // a claim for a nudge that never went out.
    logger.error(`[tech-open-visit-nudge] send-time re-read failed for ${techId}: ${errTag(err)}`);
    await releaseClaim(techId, etDate);
    return false;
  }
  if (!live || !isAssignable(live.tech) || absent.size > 0) {
    logger.info(`[tech-open-visit-nudge] skip ${techId}: nothing to nudge at send time`);
    await releaseClaim(techId, etDate);
    return false;
  }
  const cell = ownerCell(live.tech);
  if (quiet || !cell) return cardNudge(live.tech, live.visits, now, live.carryovers, { quiet });
  // What the tap opens. A reminder with no card behind it still goes out. The owner's banner does not mention the time
  // clock, so neither does his card, and his 9 PM clock-out reminder stays.
  await writeCard(live.tech, live.visits, now, live.carryovers, VISITS_ONLY)
    .catch((err) => logger.error(`[tech-open-visit-nudge] card write failed for ${techId}: ${errTag(err)}`));
  // The banner first; the text only when no device took it. Never both.
  if (await bannerNudge(live.tech, live.visits, live.carryovers, etDate)) return true;
  // No phone took it, and there is no card to find it on.
  if (!require('./tech-alerts').techAlertsOn()) return tellOfficeOfNudge(live.tech, live.visits, live.carryovers, { etDate, banner: false });
  if (!enabled()) return false;
  // Paid SMS fallback stays strictly scoped to today's open visits + re-service
  // carryovers ($0 new SMS spend); ordinary stuck carryover visits are surfaced
  // via the free push banner and Action Queue only.
  const smsCarryovers = live.carryovers.filter((v) => v.isReservice !== false);
  if (!live.visits.length && !smsCarryovers.length) return false;
  return smsNudge(live.tech, cell, buildMessage(live.visits, smsCarryovers));
}

// One entry per technician: today's stops first, then technicians who only
// have carry-over stops. Each entry is { tech, visits, carryovers }.
function mergeGroups(todayGroups, carryGroups) {
  const byId = new Map(todayGroups.map((g) => [g.tech.id, { ...g, carryovers: [] }]));
  for (const g of carryGroups) {
    const entry = byId.get(g.tech.id);
    if (entry) entry.carryovers = g.visits;
    else byId.set(g.tech.id, { tech: g.tech, visits: [], carryovers: g.visits });
  }
  return [...byId.values()];
}

// The dedupe keys already claimed today: nothing more to ask about those technicians.
async function claimedKeys(groups, etDate) {
  if (!groups.length) return new Set();
  const rows = await db('tech_notifications')
    .whereIn('dedupe_key', groups.map(({ tech }) => dedupeKeyFor(tech.id, etDate)))
    .select('dedupe_key');
  return new Set(rows.map((row) => row.dedupe_key));
}

// One technician: 'sent', 'skipped' (not today) or 'waiting' (not parked yet; the next run asks again).
async function nudgeOne({ tech, visits, carryovers }, etDate, now) {
  const timing = await eveningTiming(tech.id, now);
  if (timing === 'wait') return 'waiting';
  const claimed = await claimToday(tech.id, etDate, buildMessage(visits, carryovers), nudgePayload(visits, carryovers));
  if (!claimed) return 'skipped';
  return await deliverNudge(tech.id, etDate, now, { quiet: timing === 'quiet' }) ? 'sent' : 'skipped';
}

/**
 * One run of the 2-minute job: today's open visits and the carry-over grouped
 * by technician, then, for each one who is free to read it, the day's claim
 * and one banner or text (owner) or tech-home card + push (everyone else). A
 * per-technician failure is logged and counted as skipped; the run keeps going
 * for the rest.
 */
async function runTechOpenVisitNudge({ now = new Date() } = {}) {
  if (!inEveningHours(now)) return { status: 'off_hours' };
  const etDate = etDateString(now);
  const rows = await findOpenVisitsToday(now);
  const carryRows = await findCarryoverVisits(now);
  const groups = mergeGroups(groupByTechnician(rows), groupByTechnician(carryRows));
  const claimed = await claimedKeys(groups, etDate);
  const counts = { sent: 0, skipped: 0, waiting: 0 };
  for (const group of groups) {
    let outcome = 'skipped';
    if (isAssignable(group.tech) && !claimed.has(dedupeKeyFor(group.tech.id, etDate))) {
      try {
        outcome = await nudgeOne(group, etDate, now);
      } catch (err) {
        logger.error(`[tech-open-visit-nudge] failed for ${group.tech.id}: ${errTag(err)}`);
      }
    }
    counts[outcome] += 1;
  }
  return { status: 'ok', techs: groups.length, ...counts, visits: rows.length, carryover: carryRows.length };
}

module.exports = {
  GATE,
  NOTIFICATION_TYPE,
  dedupeKeyFor,
  findOpenVisitsToday,
  toldToClockOut,
  runTechOpenVisitNudge,
  _test: {
    findOpenVisitsToday,
    findCarryoverVisits,
    dayLabel,
    groupByTechnician,
    customerLabel,
    clock12,
    visitLine,
    buildMessage,
    dedupeKeyFor,
    claimToday,
    releaseClaim,
    ownerCell,
    cardNudge,
    visitLines,
    smsNudge,
    bannerNudge,
    headlineText,
    deliverNudge,
  },
};
