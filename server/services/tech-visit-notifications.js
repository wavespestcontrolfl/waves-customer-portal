/**
 * Tech visit notifications (Field Team Program, Phase 0 item 2).
 *
 * Tells the ASSIGNED FIELD TECHNICIAN — staff, never a customer — when a
 * visit lands on their route, leaves it, moves, or is cancelled. One entry
 * point, hung on the three writers every schedule change already passes
 * through (assignDispatchJob, the rebooker's single-visit move, and
 * transitionJobStatus → cancelled), plus the edit modal's own date write and
 * the two Intelligence Bar writers that bypass assignDispatchJob.
 *
 * Delivery = one `tech_notifications` row (the tech home feed polls it and
 * keeps the card until the tech clears it) + one best-effort push through
 * PushService. The push's first line is generic ("You have a new visit on
 * your route"); the lines below it name the visit: the customer's first and
 * last name and the service, then the day and time and the street on a line
 * of their own (owner 2026-11-18, replacing the one-line ruling of
 * 2026-09-05; two lines for easy reading, owner 2026-11-19; pushDetail below).
 *
 * Silent by design:
 *   - GATE_TECH_VISIT_NOTIFICATIONS is not exactly on → nothing (dark; unset
 *     is the kill switch; read at CALL time so a flip needs no redeploy).
 *   - the actor IS the recipient → nothing (Adam assigning himself).
 *   - the recipient is not assignable (prospective / inactive / office-only,
 *     technician-eligibility.js) → nothing.
 *   - a failure here never fails the write it follows: every hook runs after
 *     the caller's outermost commit and swallows its own errors.
 *
 * Ordering: the feed row is written under a FOR SHARE recheck of the visit
 * row (writeCard), so it is safe across app instances. The push is re-checked
 * at every device's final provider boundary (push-notifications.js
 * beforeHandoff — right before each leg, and after FCM's OAuth fetch): a push
 * the visit row now contradicts, or one a NEWER card for the same tech and
 * visit has overtaken, is skipped, and the newer change's own push is the one
 * that lands. Two app instances overlap during a deploy, so this is what
 * orders pushes across them; the in-process per-visit chain
 * (enqueueForVisit) orders them within one. No lock is held across the
 * provider round trip (owner, #5421 r3): the provider does not guarantee
 * delivery order past the handoff anyway, and a lock there pinned pool
 * connections and needed timeouts no bound could size.
 *
 * Not covered here (deliberately): route-order shuffles (whole tech-day
 * rewrites, see route-reorder.js's zero-communication note) — one card per
 * stop. A series move (rescheduleSeries) writes one card, for the visit that
 * was moved; its later visits get none.
 */
const db = require('../models/db');
const logger = require('./logger');
const { stampedLine2Sql } = require('./stamped-address');
const { gateEnvValue } = require('../config/feature-gates');
const { isAssignable } = require('./technician-eligibility');
const { parseETDateTime, TZ, etParts, etDateString, addETDays } = require('../utils/datetime-et');
const { VOICE_AGENT_BOOKING_SOURCE_ACTION } = require('./call-booking-source-actions');
const { awaitingCustomerPick } = require('./scheduling/self-serve-notice');
const { NOTICES_URL, noticesUrl, visitAlertUrl } = require('./field-links');

const GATE = 'GATE_TECH_VISIT_NOTIFICATIONS';
// Auto-dispatch moves many visits in one nightly run. Its cards are written
// one per visit, but their per-visit pushes are held and the run sends ONE
// push per tech instead (owner ruling 2026-10-03: "yes once is fine").
const AUTO_DISPATCH_ACTOR_TEXT = 'by auto-dispatch';
// A burst from any other mover — an office script, many single moves in a
// row — gets the same treatment (owner 2026-10-22: "the dispatch alerts need
// to be bundled in one alert", after one script's 17 moves sent 17 pushes).
// Every other card is still written at once, but its push is held, and the
// every-minute sweep (flushBundledPushes, scheduler.js) sends ONE push per
// tech once their changes go quiet.
// A tech's held pushes go out once no new card has landed for this long, or
// once the oldest has waited the longer bound even while cards keep coming.
const BUNDLE_QUIET_MS = 60 * 1000;
const BUNDLE_MAX_WAIT_MS = 5 * 60 * 1000;
// A bundle whose push keeps failing is retried each tick, then dropped once
// its oldest card is this old: a device that never accepts must not make the
// sweep retry forever.
const BUNDLE_GIVE_UP_MS = 60 * 60 * 1000;
// A claim a sweep took and never finished (the process died mid-send) is
// taken again after this long. Shorter than the run summary's lease, so a
// crash adds at most this to a change's wait; a send takes seconds.
const BUNDLE_CLAIM_LEASE_MS = 3 * 60 * 1000;

const KINDS = Object.freeze(['assigned', 'unassigned', 'rescheduled', 'cancelled']);
// Lifecycle states with nothing left to announce for an assignment/move card.
const TERMINAL_VISIT_STATUSES = new Set(['cancelled', 'completed', 'skipped', 'rescheduled', 'no_show']);
// How a moved-off card names an ended visit ("Now cancelled" instead of
// "Now with B"): the previous holder still learns the stop left their route
// even when the visit ended before their card landed.
const ENDED_LABELS = Object.freeze({ cancelled: 'cancelled', completed: 'completed', skipped: 'skipped', rescheduled: 'rescheduled', no_show: 'a no-show' });

// True when the caller's committed snapshot no longer matches the row — a
// later change moved the visit on. Only the fields the caller supplied are
// compared (an assignment hook may know the date alone).
// 'HH:MM' of a TIME value ('09:00:00' → '09:00'), or null.
const clockHHMM = (v) => (v ? String(v).slice(0, 5) : null);

function snapshotSuperseded(snapshot, row) {
  if (!snapshot) return false;
  if (snapshot.date !== undefined && dateOnly(snapshot.date) !== dateOnly(row.scheduled_date)) return true;
  if (snapshot.windowStart !== undefined && clockHHMM(snapshot.windowStart) !== clockHHMM(row.window_start)) return true;
  if (snapshot.windowEnd !== undefined && clockHHMM(snapshot.windowEnd) !== clockHHMM(row.window_end)) return true;
  return false;
}

const TYPE_BY_KIND = Object.freeze({
  assigned: 'visit_assigned',
  unassigned: 'visit_unassigned',
  rescheduled: 'visit_rescheduled',
  cancelled: 'visit_cancelled',
});

// The push's first line. The second names the visit (pushDetail).
const PUSH_TITLE_BY_KIND = Object.freeze({
  assigned: 'You have a new visit on your route',
  unassigned: 'A visit was moved off your route',
  rescheduled: 'A visit on your route moved',
  cancelled: 'A visit on your route was cancelled',
});

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// What a failed card write may put in the log. A Knex error message carries
// the SQL with its bound values — here the card text: the customer's name
// and street address — so only the driver's code / error name is logged,
// never the message (AGENTS.md: no PII in logs).
function errorTag(err) {
  return String((err && (err.code || err.name)) || 'error');
}

function enabled() {
  return gateEnvValue(GATE);
}

function dateOnly(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function clockLabel(hhmm) {
  if (!hhmm) return null;
  const [h, m] = String(hhmm).split(':').map(Number);
  if (!Number.isInteger(h)) return null;
  const hour12 = h % 12 === 0 ? 12 : h % 12;
  const minutes = Number.isInteger(m) && m > 0 ? `:${String(m).padStart(2, '0')}` : '';
  return { text: `${hour12}${minutes}`, meridiem: h < 12 ? 'AM' : 'PM' };
}

// Quick Move "let the customer pick a day": a visit handed to the customer has a
// placeholder date and no time until they pick, so its card says that instead
// ("the customer picks a day by Wed 8 PM", "... by Wed 8:15 PM"), never the
// parking date.
const PICK_WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
function visitWhen(visit) {
  if (!awaitingCustomerPick(visit)) return formatWhen(visit.scheduled_date, visit.window_start, visit.window_end);
  const { dayOfWeek, hour, minute } = etParts(new Date(visit.customer_pick_by));
  const { text, meridiem } = clockLabel(`${hour}:${minute}`);
  return `the customer picks a day by ${PICK_WEEKDAY[dayOfWeek]} ${text} ${meridiem}`;
}

/** "Thu Sep 10, 9–11 AM" / "Thu Sep 10, 11 AM–1 PM" / "Thu Sep 10". */
function formatWhen(date, windowStart, windowEnd) {
  const day = dateOnly(date);
  if (!day) return null;
  // "Thu, Sep 10" → "Thu Sep 10" (the card reads like a text, not a form).
  const dayLabel = parseETDateTime(`${day}T12:00`)
    .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: TZ })
    .replace(',', '');
  const start = clockLabel(windowStart);
  const end = clockLabel(windowEnd);
  if (!start) return dayLabel;
  if (!end) return `${dayLabel}, ${start.text} ${start.meridiem}`;
  const window = start.meridiem === end.meridiem
    ? `${start.text}–${end.text} ${end.meridiem}`
    : `${start.text} ${start.meridiem}–${end.text} ${end.meridiem}`;
  return `${dayLabel}, ${window}`;
}

// Same "day, window" text as formatWhen, but read off the PROMISED window
// (an ISO instant pair) instead of the visit's current, mutable
// scheduled_date/window_start/window_end. A stage-2 tracking card is
// enforced against the promise, so its "when" must render the promise too
// — an uncommunicated internal move (or a service block shorter than the
// arrival window) otherwise shows the wrong time next to a message that's
// judging the old one (codex P1).
function formatPromisedWindow(startAt, endAt) {
  if (!startAt) return null;
  const start = new Date(startAt);
  if (Number.isNaN(start.getTime())) return null;
  const clock = (iso) => {
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    const { hour, minute } = etParts(d);
    return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  };
  return formatWhen(etDateString(start), clock(startAt), clock(endAt));
}

// Who made the change, as the tech should read it. A technicians.id names
// the staff member; system callers pass the rebooker's initiatedBy labels.
async function describeActor(actor, conn) {
  if (!actor) return 'by the office';
  const label = String(actor);
  if (UUID_RE.test(label)) {
    try {
      const row = await conn('technicians').where({ id: label }).first('name');
      const first = row?.name ? String(row.name).trim().split(/\s+/)[0] : null;
      if (first) return `by ${first}`;
    } catch (err) {
      logger.warn(`[tech-visit-notifications] actor lookup failed: ${err.message}`);
    }
    return 'by the office';
  }
  // Text-reply movers first: reschedule-sms passes 'customer_sms', which the
  // generic customer branch below would otherwise claim as "online".
  // 'sms_offer_ai': the customer accepted an offered time by text
  // (sms-scheduling-act.js).
  if (label === 'sms' || label === 'reschedule_sms' || label === 'customer_sms' || label === 'sms_offer_ai') return 'by the customer by text';
  if (label.startsWith('customer')) return 'by the customer online';
  if (label === 'auto_dispatch') return AUTO_DISPATCH_ACTOR_TEXT;
  if (label.startsWith('rain')) return 'by the rain-out sweep';
  return 'by the office';
}

function customerLabel(visit) {
  return String(visit.cust_last_name || visit.cust_first_name || 'Customer').trim();
}

// Where the truck goes: the visit's stamped service address when the
// booking stamped one (phone bookings always do, and it may be a different
// property than the customer's address on file), else the customer's. The
// unit (line 2) rides along — the card has no details link, so a condo
// booking without it sends the tech to the building, not the door (codex
// r11 P2); `address_line2` is resolved by stampedLine2Sql (a diverging
// stamp never borrows the customer's unit).
function placeLabel(visit) {
  const stamped = visit.service_address_line1
    ? [visit.service_address_line1, visit.address_line2, visit.service_address_city].filter(Boolean)
    : [visit.cust_address, visit.address_line2, visit.cust_city].filter(Boolean);
  return stamped.join(', ') || null;
}

// The customer as a visit push names them: first and last name (owner
// 2026-11-18, "first and last name"). The card keeps its own short label.
function customerFullName(visit) {
  return [visit.cust_first_name, visit.cust_last_name]
    .map((part) => String(part || '').trim()).filter(Boolean).join(' ') || null;
}

// The street a visit push shows (owner 2026-11-18, "every visit push"): line 1
// of the address the truck goes to, by placeLabel's stamped-address-first rule.
function streetLine(visit) {
  return String(visit.service_address_line1 || visit.cust_address || '').trim() || null;
}

// What a visit push's detail lines say, from one of two sources: the visit
// row as it is now, or the card as it was written. A move keeps the slot it
// left (previousWhen) for its "Was …" line.
function partsFromVisit(visit, kind, previousWhen = null) {
  return {
    name: customerFullName(visit),
    service: visit.service_type || null,
    when: visitWhen(visit),
    previousWhen: kind === 'rescheduled' ? previousWhen : null,
    street: streetLine(visit),
    date: dateOnly(visit.scheduled_date),
    start: clockHHMM(visit.window_start),
  };
}

function partsFromCard(payload, kind) {
  return {
    // A card written before the full name was stored names the last name only.
    name: payload.customer_full_name || payload.customer_name || null,
    service: payload.service_type || null,
    when: payload.when || null,
    previousWhen: kind === 'rescheduled' ? payload.previous_when || null : null,
    street: payload.street || null,
    date: payload.date || null,
    start: payload.window_start || null,
  };
}

// "the customer picks a day by …" opens the line it starts.
const capitalized = (text) => (text ? `${text.charAt(0).toUpperCase()}${text.slice(1)}` : null);

// A visit's detail lines: who, then when and where on a line of their own
// (owner 2026-11-19, "easily readable"). A move adds the slot it left below.
//   Ana Ruiz · Pest Control
//   Thu Sep 10, 9–11 AM · 4312 Cortez Rd W
//   Was Wed Sep 9, 1–3 PM
const whoLine = (parts) => [parts.name, parts.service].filter(Boolean).join(' · ');
const whenWhereLine = (parts) => [capitalized(parts.when), parts.street].filter(Boolean).join(' · ');
function pushDetail(parts) {
  const was = parts.previousWhen && parts.when ? `Was ${parts.previousWhen}` : null;
  return [whoLine(parts), whenWhereLine(parts), was].filter(Boolean).join('\n');
}

function trackingPushBody({ name, service, when }) {
  return fitBody([name, service, when].filter(Boolean).join(' · '));
}
// The alert comes while leaving still makes the window (owner 2026-12-23), so it says to leave; after the window it says so.
// `name` only for a verified staff phone's title: every other device gets the title without it.
function trackingPushTitle(promisedWindow, name = null) {
  if (!(Date.parse(promisedWindow?.end_at) > Date.now())) return 'Arrival window passed';
  return name ? `Leave now for ${name}` : 'Leave now for your visit';
}
function trackingPushUrl(visitId, promisedWindow = null) {
  return visitAlertUrl(visitId, etDateString(new Date(promisedWindow?.start_at || Date.now())), 'arrival');
}
// A visit still on the route opens on its day. One moved off or cancelled has nothing to open: its card says what happened.
function visitPushUrl(kind, visitId, parts) {
  return ON_ROUTE_KINDS.has(kind) ? visitAlertUrl(visitId, parts?.date) : noticesUrl();
}

// A push's detail lines stay well inside the providers' 4 KB payload (APNs,
// FCM) with its title and keys: past the budget it is cut, with "…".
const BODY_BYTE_BUDGET = 1500;
function fitBody(text) {
  if (!text || Buffer.byteLength(text, 'utf8') <= BODY_BYTE_BUDGET) return text;
  let out = '';
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > BODY_BYTE_BUDGET - 3) break;
    out += ch;
    bytes += size;
  }
  return `${out}…`;
}

// The devices that may show this tech's visit details right now: the staff
// app's own sign-ups (an active iOS row with the staff app's topic and no
// customer on it, under the tech's current sign-in), as id → device token.
// A native token sits in one row only (a unique index), re-pointed whole to
// whoever signs in and released at sign-out; read at each device's own
// handoff, a phone a newer sign-in took over is no longer in it. A browser's
// web-push endpoint can stay active under two staff accounts on a shared
// browser, and its page shows a push whoever is signed in, so it is never in
// it; nor is a token a customer registration re-pointed. That index compares
// letter case, so a token another row holds in any case, active or not, is
// ambiguous and is not in it either (a sign-out of one row must not make the
// other count). The sender's two-step filter (staffMfaPushFilter) applies
// again here, as on its own lookup, and the sign-in that registered the
// phone must still stand (session_exp, stored at sign-up by admin-push). Each
// entry keeps the row's route data, so a device the sender routes by an
// older read of its row never counts.
const SIGN_IN_STANDS_SQL = "CASE WHEN jsonb_typeof(ps.subscription_data::jsonb->'session_exp') = 'number' "
  + "THEN (ps.subscription_data::jsonb->>'session_exp')::numeric > extract(epoch FROM clock_timestamp()) ELSE false END";
const routeData = (value) => (typeof value === 'string' ? value : JSON.stringify(value ?? null));
// `signInStands`: a caller with a longer sign-in of its own, which it checks itself, passes 'true' (glasses-commands.js).
function namedDeviceRows(technicianId, conn, signInStands = SIGN_IN_STANDS_SQL) {
  const { STAFF_APP_BUNDLE_ID } = require('./apns');
  const { staffMfaPushFilter } = require('./push-notifications');
  return staffMfaPushFilter(conn('push_subscriptions as ps')
    .join('technicians as t', 'ps.admin_user_id', 't.id')
    .where({ 'ps.admin_user_id': technicianId, 'ps.active': true, 'ps.platform': 'ios', 't.active': true })
    .whereIn('t.role', ['admin', 'technician'])
    .whereNull('ps.customer_id')
    .whereRaw('ps.staff_token_version = t.auth_token_version')
    .whereRaw("ps.subscription_data::jsonb->>'topic' = ?", [STAFF_APP_BUNDLE_ID])
    .whereRaw('NOT EXISTS (SELECT 1 FROM push_subscriptions o WHERE o.id <> ps.id AND lower(o.device_token) = lower(ps.device_token))')
    .whereRaw(signInStands))
    .select('ps.id', 'ps.device_token', 'ps.subscription_data');
}
const deviceMap = (rows = []) => new Map(rows.map((row) => [String(row.id), { token: row.device_token, data: routeData(row.subscription_data) }]));
const namedDevices = async (id, conn) => deviceMap(await namedDeviceRows(id, conn));

// What one device shows (sendToAdminUsers' per-device form, which the sender
// calls right after that device's recheck): the visit's details only on a
// device namedDevices verified at that recheck, with the same token and the
// same route data the sender sends by; any other, the first line only. A
// verified device gets `push` itself, so a recheck that clears its second
// line still reaches it.
const isNamed = (devices, sub) => {
  const seen = sub && sub.platform === 'ios' && sub.device_token ? devices.get(String(sub.id)) : null;
  return Boolean(seen && seen.token === sub.device_token && seen.data === routeData(sub.subscription_data));
};
const forDevice = (push, verifiedNow, fallback = null) => (_adminUserId, sub) => (
  isNamed(verifiedNow(), sub) ? push : fallback || { ...push, body: '' });

/** The devices above whose sign-in nobody has ended: signing out revokes the session, not the token version. */
const signedInDeviceRows = (technicianId, conn) => namedDeviceRows(technicianId, conn)
  .whereRaw("ps.subscription_data::jsonb->>'session_jti' IS NOT NULL")
  .whereRaw("NOT EXISTS (SELECT 1 FROM staff_revoked_tokens WHERE jti IN (ps.subscription_data::jsonb->>'session_jti', ps.subscription_data::jsonb->>'session_sid'))");

/** May this device show a visit's details, read right now? A read that fails is a no. */
async function onNamedDevice(sub) {
  try {
    return isNamed(deviceMap(await signedInDeviceRows(sub.admin_user_id, db)), sub);
  } catch (err) {
    logger.warn(`[tech-visit-notifications] device check failed (${errorTag(err)}); details left out`);
    return false;
  }
}

/**
 * Compose the card's headline / message / payload for one kind. Pure.
 * `previous` is { date, windowStart, windowEnd } for rescheduled;
 * `newTechnicianName` names who holds an unassigned visit NOW (read off
 * the locked row, never the hook's own destination).
 */
function composeCard({ kind, visit, actorText, previous, newTechnicianName, ended = null }) {
  const who = customerLabel(visit);
  const when = visitWhen(visit);
  const where = placeLabel(visit);
  const service = visit.service_type || 'Service';
  const lines = [];
  let headline;
  // formatWhen / dateOnly read a missing previous slot as null. Any kind may
  // carry it: a move that also changes the tech arrives as an assignment
  // pair, and the old day is what makes it a today/tomorrow change for the
  // tech who loses it (Codex #5783 P2).
  const prior = previous || {};
  const previousDate = dateOnly(prior.date);
  if (kind === 'assigned') {
    headline = 'New visit on your route';
    lines.push(`${service} · ${when}`);
    if (where) lines.push(where);
    lines.push(`Assigned ${actorText}`);
  } else if (kind === 'unassigned') {
    headline = 'Moved off your route';
    lines.push(`${service} · ${when}`);
    if (ended) lines.push(`Now ${ended}`);
    else lines.push(newTechnicianName ? `Now with ${newTechnicianName}` : 'Now unassigned');
    lines.push(`Reassigned ${actorText}`);
  } else if (kind === 'rescheduled') {
    headline = 'Visit moved';
    const before = formatWhen(prior.date, prior.windowStart, prior.windowEnd);
    lines.push(service);
    if (before) lines.push(`Was ${before}`);
    lines.push(`Now ${when}`);
    lines.push(`Moved ${actorText}`);
  } else {
    headline = 'Visit cancelled';
    lines.push(`${service} · ${when}`);
    lines.push(`Cancelled ${actorText}`);
  }
  return {
    message: `${headline}: ${who} — ${lines.join(' · ')}`,
    payload: {
      kind,
      visit_id: visit.id,
      headline,
      customer_name: who,
      service_type: visit.service_type || null,
      when,
      // ISO days beside the display text: the Today page keeps a change that
      // touches today or tomorrow as its own card and folds the rest into one
      // summary (routes/tech-notifications.js /schedule-changes).
      date: dateOnly(visit.scheduled_date),
      previous_date: previousDate,
      previous_when: kind === 'rescheduled' && previous
        ? formatWhen(previous.date, previous.windowStart, previous.windowEnd)
        : null,
      address: where,
      // The visit push's own words, as written (partsFromCard): a push that
      // must not read the visit as it is now still names the customer in full
      // and the street, and sorts by its start among other visits.
      customer_full_name: customerFullName(visit),
      street: streetLine(visit),
      window_start: clockHHMM(visit.window_start),
      now_with: kind === 'unassigned' && !ended ? (newTechnicianName || null) : null,
      ended: kind === 'unassigned' ? (ended || null) : null,
      actor: actorText,
    },
  };
}

// The visit + its customer. Inside the card transaction the visit row is
// locked FOR SHARE (of s only — the customer row stays free) so the
// contradiction check below and the feed insert see ONE committed state:
// a writer's UPDATE on the same row waits for the card to land, and a
// writer that already holds the row makes this read wait for its commit.
async function loadVisit(visitId, conn, { lock = false } = {}) {
  let q = conn('scheduled_services as s')
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .where('s.id', visitId);
  if (lock) q = q.forShare('s');
  return q.first(
    's.id', 's.service_type', 's.scheduled_date', 's.window_start', 's.window_end', 's.technician_id', 's.status',
    's.source_action', 's.service_address_line1', 's.service_address_city', 's.customer_pick_by',
    'c.first_name as cust_first_name', 'c.last_name as cust_last_name',
    'c.address_line1 as cust_address', 'c.city as cust_city',
    conn.raw(`${stampedLine2Sql('s', 'c')} as address_line2`),
  );
}

// Does the committed row still agree with the card? The per-visit queue
// orders notices within ONE process; during a deploy two app instances
// overlap (cron-lock.js), so an A→B card prepared on the old instance can
// run after B→C committed through the new one. A card the row already
// contradicts is dropped — the writer of the later change tells the tech
// the current state, and the newest feed row is never stale. The same rules
// gate the PUSH again at the provider boundary (pushStillCurrent). Returns the
// row's holder (technicians.id or null) when the card stands, else false.
function cardStands({ kind, technicianId, snapshot, previousStatus }, row) {
  // A voice-agent booking is silent until the office confirms it
  // (relay-booking.js: a pending office-review row is not yet real): a
  // reassignment, move, or cancel while it is still pending says nothing
  // to anyone — the confirm hook announces it to whoever holds it then. A
  // cancel reads `cancelled` by now, so the writer passes the status it
  // transitioned FROM.
  if (row.source_action === VOICE_AGENT_BOOKING_SOURCE_ACTION
    && (String(row.status) === 'pending' || String(previousStatus) === 'pending')) return false;
  const holder = row.technician_id ? String(row.technician_id) : null;
  const recipient = String(technicianId);
  if (kind === 'assigned' || kind === 'rescheduled') {
    if (holder !== recipient) return false;
    // A visit that has since ended (cancelled, completed, …) has no
    // "new visit" / "moved" card left to deliver.
    if (TERMINAL_VISIT_STATUSES.has(String(row.status))) return false;
    // The schedule this hook committed must still be the row's schedule:
    // two same-tech moves prepared out of order (deploy overlap, a
    // deferred hold notice) would otherwise leave the OLDER "Now …" as
    // the newest card. The later move's own card is the one that lands.
    if (snapshotSuperseded(snapshot, row)) return false;
  }
  if (kind === 'unassigned' && holder === recipient) return false;
  // A plan pause skips the visits inside it (cancellation-resolution/
  // holds.js applyHoldSkips): the stop leaves the route the same way.
  if (kind === 'cancelled' && !['cancelled', 'skipped'].includes(String(row.status))) return false;
  // A moved-off card after the visit ended (codex r10 P2 + pre-push audit):
  // a delayed A→B card across a deploy overlap must not say "Now with B"
  // about a visit B has since completed or cancelled — but A still has to
  // hear the stop left their route (the cancel card went to B alone), so
  // the card names the terminal state instead of being dropped.
  const ended = kind === 'unassigned' && TERMINAL_VISIT_STATUSES.has(String(row.status))
    ? (ENDED_LABELS[String(row.status)] || String(row.status).replace(/_/g, ' '))
    : null;
  return { holder, ended };
}

/**
 * Resolve the parts of one notice that do not depend on the visit row:
 * the silent rules, the recipient, who acted. Returns { ok: false, skipped }
 * or { ok: true, ...notice }; the row itself is read — and checked — under
 * lock when the card is written (writeCard). Never throws.
 */
async function prepareNotice({
  visitId, kind, technicianId, actorId = null, previous = null, snapshot = null, previousStatus = null, conn = db,
} = {}) {
  try {
    if (!enabled()) return { ok: false, skipped: 'gate_off' };
    if (!KINDS.includes(kind)) return { ok: false, skipped: 'unknown_kind' };
    if (!visitId || !technicianId) return { ok: false, skipped: 'no_recipient' };
    if (actorId && String(actorId) === String(technicianId)) return { ok: false, skipped: 'self' };

    const tech = await conn('technicians').where({ id: technicianId })
      .first('id', 'name', 'employment_status', 'field_dispatchable');
    if (!isAssignable(tech)) return { ok: false, skipped: 'not_assignable' };

    const actorText = await describeActor(actorId, conn);
    return {
      ok: true,
      visitId,
      kind,
      technicianId,
      actorText,
      previous,
      snapshot,
      previousStatus,
      type: TYPE_BY_KIND[kind],
      pushTitle: PUSH_TITLE_BY_KIND[kind],
    };
  } catch (err) {
    logger.error(`[tech-visit-notifications] ${kind} notice failed for visit ${visitId}: ${err.message}`);
    return { ok: false, skipped: 'error' };
  }
}

// The feed row (same columns the geofence prompts insert). The visit row
// is read under FOR SHARE and checked against the card in the SAME
// transaction as the insert, so no other transition can commit between
// the check and the card (deploy overlap, two instances): a stale card is
// dropped (returns false), never written as the newest row. The card
// describes the schedule the hook COMMITTED (the caller's snapshot), not
// whatever the row holds by delivery time; the row supplies the rest
// (customer, service, address) and — for a moved-off card — who holds the
// visit NOW, so rapid A→B→C never tells A "Now with B".
// A held card says so on the row itself, so the summary or the sweep claims
// it from the database and a crash never loses it (Codex #5786 P2): an
// auto-dispatch card names its run; a bundled card keeps what its own push
// is re-checked against, so a bundle of ONE visit sends exactly the push it
// would have sent.
function heldPayload(notice, payload) {
  if (notice.holdForRun) return { ...payload, push_held_run: notice.holdForRun };
  if (notice.holdForBundle) {
    return {
      ...payload,
      push_bundle: { kind: notice.kind, snapshot: notice.snapshot || null, previous_status: notice.previousStatus || null },
    };
  }
  return payload;
}

async function writeCard(notice) {
  return db.transaction(async (trx) => {
    const row = await loadVisit(notice.visitId, trx, { lock: true });
    if (!row) return false;
    const stands = cardStands(notice, row);
    if (!stands) return false;
    const visit = {
      ...row,
      ...(notice.snapshot?.date !== undefined ? { scheduled_date: notice.snapshot.date } : {}),
      ...(notice.snapshot?.windowStart !== undefined ? { window_start: notice.snapshot.windowStart } : {}),
      ...(notice.snapshot?.windowEnd !== undefined ? { window_end: notice.snapshot.windowEnd } : {}),
    };
    let newTechnicianName = null;
    if (notice.kind === 'unassigned' && stands.holder && !stands.ended) {
      const next = await trx('technicians').where({ id: stands.holder }).first('name');
      newTechnicianName = next?.name || null;
    }
    const card = composeCard({ kind: notice.kind, visit, actorText: notice.actorText, previous: notice.previous, newTechnicianName, ended: stands.ended || null });
    const [inserted] = await trx('tech_notifications').insert({
      technician_id: notice.technicianId,
      type: notice.type,
      message: card.message,
      payload: JSON.stringify(heldPayload(notice, card.payload)),
    }).returning('id');
    // The inserted row's id: the push recheck asks whether a NEWER card for
    // the same tech and visit exists (pushStillCurrent). The payload is what
    // the card's own push says.
    return { id: inserted && typeof inserted === 'object' ? inserted.id : inserted, payload: card.payload };
  });
}

// The visit row while it still satisfies cardStands for this visit_* notice
// (the same rules that admitted the card — reused, not forked), else null.
// Read plainly, never FOR SHARE: a push in flight must not block a schedule
// write. Rejects on a DB error (pushCard then sends anyway).
async function standingRow(notice, conn) {
  const row = await loadVisit(notice.visitId, conn);
  return row && cardStands(notice, row) ? row : null;
}

async function pushStillCurrent(notice, conn) {
  return !!(await standingRow(notice, conn));
}

// Every card type whose push shares the `visit-<id>` collapse tag: a newer
// one of ANY of them — a visit_* change or a follow-through tracking alert —
// owns the tech's lock screen for this visit (codex #5421 r2).
const VISIT_TAG_CARD_TYPES = [...Object.values(TYPE_BY_KIND), 'follow_through_tracking'];

// Has a NEWER card for this tech and visit been written than the one this
// notice wrote? Then that card's own push is the one to land. Compared
// against the row's own (created_at, id) in SQL — a JS Date would truncate
// the microseconds and mistake an older neighbour for a newer one. A revived
// tracking row refreshes created_at (recordTrackingNotice), so it counts as
// the new occurrence it is.
async function newerCardExists(notice, conn) {
  const newer = await conn('tech_notifications as n')
    .where('n.technician_id', notice.technicianId)
    .whereIn('n.type', VISIT_TAG_CARD_TYPES)
    .whereRaw("n.payload->>'visit_id' = ?", [String(notice.visitId)])
    .whereNot('n.id', notice.cardId)
    .whereRaw('(n.created_at, n.id) > (SELECT o.created_at, o.id FROM tech_notifications o WHERE o.id = ?)', [notice.cardId])
    .first('n.id');
  return !!newer;
}

// Best-effort push; the card is already durable when this runs. Re-checked
// at every device's final provider boundary (the sender's beforeHandoff):
// the notice's own rule — `checkCurrent(conn)`, pushStillCurrent for a
// visit_* card, the detector's still-overdue read for a tracking notice —
// and, for either, no newer card for this tech and visit. A clean "stale"
// skips the push; a recheck ERROR sends anyway (owner steer: a missed alert
// is worse than a rare misordered one), as its first line only: the visit's
// details go only to a device whose recheck passed, and only to one the
// same recheck verified as this tech's staff app (namedDevices). The sender
// builds each device's payload right after that device's recheck, so
// clearing the details there reaches that device and every later one.
// A tech who left field work since the card hears nothing (stillAssignable).
// `liveBody()`, when given, is the details as the visit reads at this
// recheck (the row checkCurrent just read), or null to keep the written one;
// { title, body } when a verified device's title names the customer.
// The push's kind (alert-sounds.js): a change that touches neither today nor tomorrow is its own, and starts on the list.
function visitAlertKind(kind, payloads) {
  const tomorrow = etDateString(addETDays(new Date(), 1));
  const soon = ({ date, previous_date: left, prior_day_unknown: unknown }) => !date || unknown || date <= tomorrow || (left && left <= tomorrow);
  return payloads.some(soon) ? `tech_visit_${kind}` : 'tech_visit_later';
}

// Technician alerts are off: the office hears of it instead (tech-alerts.js).
async function tellOfficeOfCard(notice, checkCurrent) {
  const office = require('./tech-alerts');
  if (!notice.kind) return void await office.tellOfficeOfLateStop(notice, checkCurrent);
  // A recheck that errors tells, as it does for a banner: a missed alert is worse.
  if (checkCurrent && (await checkCurrent(db).catch(() => null)) === false) return;
  const change = { visitId: notice.visitId, kind: notice.kind, parts: partsFromCard(notice.card || {}, notice.kind), url: notice.url };
  const changes = await office.realVisits([change]);
  if (changes.length) await office.tellOfficeOfVisits(notice.technicianId, changes, { key: office.keyOfCards([notice.cardId]), detail: notice.pushBody });
}

async function pushCard(notice, { checkCurrent = null, liveBody = null, failClosedOnError = false } = {}) {
  try {
    if (!require('./tech-alerts').techAlertsOn()) return void await tellOfficeOfCard(notice, checkCurrent);
    const PushService = require('./push-notifications');
    let stale = false;
    const push = {
      title: notice.pushTitle,
      body: notice.pushBody || '',
      url: notice.url || NOTICES_URL,
      tag: `visit-${notice.visitId}`,
      priority: 'high',
      techAlert: notice.kind ? visitAlertKind(notice.kind, [notice.card || {}]) : 'tech_leave_now', // no kind = the detector's tracking notice
      alertRef: require('./shown-alerts').alertRef('card', notice.cardId || []),
    };
    const firstLineOnly = { ...push, body: '' };
    let verified = new Map();
    const beforeHandoff = async () => {
      verified = new Map();
      try {
        if (checkCurrent && (await checkCurrent(db)) === false) stale = true;
        else if (notice.cardId && await newerCardExists(notice, db)) stale = true;
        else if (!(await stillAssignable(notice.technicianId, db))) stale = true;
        else {
          const live = liveBody ? await liveBody(db) : null;
          if (live !== null && live !== undefined) Object.assign(push, typeof live === 'string' ? { body: live } : live);
          if (push.body) verified = await namedDevices(notice.technicianId, db);
        }
      } catch (err) {
        push.body = '';
        if (failClosedOnError) {
          logger.warn(`[tech-visit-notifications] push recheck failed for visit ${notice.visitId} (${errorTag(err)}); skipping tracking push`);
          return false;
        }
        logger.warn(`[tech-visit-notifications] push recheck failed for visit ${notice.visitId} (${errorTag(err)}); sending the first line only`);
        return true;
      }
      return !stale;
    };
    await PushService.sendToAdminUser(notice.technicianId, forDevice(push, () => verified, firstLineOnly), { beforeHandoff });
    if (stale) logger.info(`[tech-visit-notifications] stale ${notice.kind || 'tracking'} push skipped for visit ${notice.visitId} (newer state)`);
  } catch (pushErr) {
    logger.warn(`[tech-visit-notifications] push failed for tech ${notice.technicianId} (card already written): ${pushErr.message}`);
  }
}

// The auto-dispatch run in progress in this process (runAutoDispatch →
// beginAutoDispatchRun). A run and every move it makes (rebooker →
// afterCommit → the per-visit queues) happen in one app instance, and runs are
// serialized (runExclusive), so a held card names exactly its own run.
let currentAutoDispatchRun = null;

// Every card in the batch is persisted BEFORE any push is awaited: a push
// can wait seconds per subscription, and two rapid reassignments (A→B,
// B→C) must never let B's stale "new visit" land after its "moved off".
async function deliver(notices) {
  const written = [];
  let dropped = 0;
  // An auto-dispatch card's push is held for the run's one summary push; the
  // decision is made once, before the write, and recorded on the row.
  const holdRun = currentAutoDispatchRun || null;
  // Every other card's push waits for its tech's bundle (same once-only rule).
  for (const raw of notices.filter((x) => x && x.ok)) {
    let n = raw;
    if (holdRun && raw.actorText === AUTO_DISPATCH_ACTOR_TEXT) n = { ...raw, holdForRun: holdRun };
    // An auto-dispatch move is never bundled: its run summary covers it
    // (Codex #6459 r1).
    else if (raw.actorText !== AUTO_DISPATCH_ACTOR_TEXT) n = { ...raw, holdForBundle: true };
    try {
      const card = await writeCard(n);
      // A push that goes out now says what its card was just written with.
      if (card) {
        const parts = partsFromCard(card.payload, n.kind);
        written.push({ ...n, cardId: card.id || null, card: card.payload, pushBody: fitBody(pushDetail(parts)), url: visitPushUrl(n.kind, n.visitId, parts),
          previousWhen: card.payload.previous_when || null });
      }
      else dropped += 1;
    } catch (err) {
      logger.error(`[tech-visit-notifications] ${n.kind} card not written for visit ${n.visitId} (${errorTag(err)})`);
    }
  }
  for (const n of written) {
    if (n.holdForRun || n.holdForBundle) continue;
    // A stop still on the route reads as the visit is at each handoff (the
    // row its recheck just read), as a bundled push does; a moved-off or
    // cancelled stop keeps what its card was written with (#7569).
    let row = null;
    await pushCard(n, {
      checkCurrent: async (conn) => { row = await standingRow(n, conn); return !!row; },
      liveBody: () => (row && ON_ROUTE_KINDS.has(n.kind) ? fitBody(pushDetail(partsFromVisit(row, n.kind, n.previousWhen))) : null),
    });
  }
  return { written: written.length, dropped };
}

/**
 * Notify ONE technician about ONE visit. Resolves to { sent: true } or
 * { sent: false, skipped: <reason> }; never throws.
 *
 * @param {object} args
 * @param {string} args.visitId          scheduled_services.id
 * @param {'assigned'|'unassigned'|'rescheduled'|'cancelled'} args.kind
 * @param {string} args.technicianId     the recipient
 * @param {string|null} [args.actorId]   technicians.id of who acted, or a
 *                                       system label ('auto_dispatch', …)
 * @param {object|null} [args.previous]  { date, windowStart, windowEnd } —
 *                                       rescheduled only
 * @param {string|null} [args.previousStatus]  cancelled only: the status the
 *                                       writer transitioned from
 */
async function runNotice(args = {}) {
  const notice = await prepareNotice(args);
  if (!notice.ok) return { sent: false, skipped: notice.skipped };
  const { written, dropped } = await deliver([notice]);
  if (written) return { sent: true };
  return { sent: false, skipped: dropped ? 'stale' : 'error' };
}

// Public single-notice entry (creation hooks call it directly): it rides
// the visit's queue like every batch, so a "new visit" card can never be
// overtaken by a reassignment that follows the creation seconds later.
// Skips are decided without queueing (nothing to order).
async function notifyTechVisitChange(args = {}) {
  if (!enabled()) return { sent: false, skipped: 'gate_off' };
  if (!args.visitId) return { sent: false, skipped: 'no_recipient' };
  // args.trx: a creator writing inside a caller-owned transaction hands it
  // over so the card waits for the OUTERMOST commit (same rule as the
  // assignment / move / cancel hooks); without one it queues now.
  const { trx = null, ...notice } = args;
  return afterCommit(trx, () => runNotice(notice), notice.visitId);
}

// Notices for one visit apply in the order their changes committed. Two
// hooks for the same visit (A→B, then B→C seconds later) each read the
// tech, the visit, and the actor before writing; without a queue the later
// change's reads can finish first and B would see "moved off" before its
// stale "new visit". A per-visit promise chain makes each visit's batch
// write, then push, before the next batch starts. The chain is IN-PROCESS: it
// orders notices within one app instance only. Across instances (two overlap
// during a deploy) the cards are protected by writeCard's FOR SHARE recheck
// and the pushes by pushCard's recheck at each device's provider boundary.
// Entries clear themselves when the chain drains.
const visitQueues = new Map();
function enqueueForVisit(visitId, fn) {
  const key = String(visitId);
  const prior = visitQueues.get(key) || Promise.resolve();
  const next = prior.then(fn, fn).catch((err) => {
    logger.warn(`[tech-visit-notifications] queued notice failed for visit ${key} (${errorTag(err)})`);
  });
  visitQueues.set(key, next);
  next.finally(() => { if (visitQueues.get(key) === next) visitQueues.delete(key); });
  return next;
}

// Run `fn` after the caller's OUTERMOST commit (a savepoint's own promise
// resolves at savepoint release — same rule as dispatch-assignment's
// broadcast hook); with no trx, start it now — in either case through the
// visit's queue. Errors never reach the caller, and callers do not await the
// returned promise: push delivery (APNs / FCM / web-push round trips) stays
// off every response path.
function afterCommit(trx, fn, visitId) {
  const { commitPromiseOf } = require('../utils/trx-commit-promise');
  const commitPromise = trx ? commitPromiseOf(trx) : null;
  const run = () => enqueueForVisit(visitId, fn);
  if (commitPromise) {
    // A rolled-back transaction has nothing to announce.
    commitPromise.then(run).catch(() => {});
    return null;
  }
  return run();
}

/**
 * A technician change on one visit: the previous holder hears it left, the
 * new holder hears it arrived. Post-commit, best-effort. No-op when nothing
 * changed.
 */
function notifyAssignmentChange({ visitId, fromTechId = null, toTechId = null, actorId = null, snapshot = null, previous = null, trx = null } = {}) {
  const from = fromTechId || null;
  const to = toTechId || null;
  if (!visitId || from === to) return null;
  if (!enabled()) return null;
  return afterCommit(trx, async () => {
    const notices = [];
    if (from) notices.push(await prepareNotice({ visitId, kind: 'unassigned', technicianId: from, actorId, snapshot, previous }));
    if (to) notices.push(await prepareNotice({ visitId, kind: 'assigned', technicianId: to, actorId, snapshot, previous }));
    await deliver(notices);
  }, visitId);
}

/** Same visit, same tech, new date or window. Post-commit, best-effort. */
function notifyVisitRescheduled({ visitId, technicianId, actorId = null, previous = null, snapshot = null, trx = null } = {}) {
  if (!visitId || !technicianId) return null;
  if (!enabled()) return null;
  return afterCommit(trx, () => runNotice({ visitId, kind: 'rescheduled', technicianId, actorId, previous, snapshot }), visitId);
}

/**
 * The visit is gone. Post-commit, best-effort. `technicianId` may be
 * omitted by a caller that only holds the visit id (the cancellation
 * processor, after its live-state compensation check) — the assigned tech
 * is read from the row.
 */
function notifyVisitCancelled({ visitId, technicianId = null, actorId = null, snapshot = null, previousStatus = null, trx = null } = {}) {
  if (!visitId) return null;
  if (!enabled()) return null;
  return afterCommit(trx, async () => {
    let recipient = technicianId;
    if (!recipient) {
      const row = await db('scheduled_services').where({ id: visitId }).first('technician_id');
      recipient = row?.technician_id || null;
    }
    if (!recipient) return;
    await runNotice({ visitId, kind: 'cancelled', technicianId: recipient, actorId, snapshot, previousStatus });
  }, visitId);
}

// ---------------------------------------------------------------------------
// HELD PUSHES: one mechanism for every push a card holds back.
//
// A held card says so on its own row, so a crash never loses it (Codex #5786
// P2): `push_held_run` (an auto-dispatch run's one summary, owner ruling
// 2026-10-03) or `push_bundle` (a burst from any other mover, one push per
// tech, owner 2026-10-22). Both are claimed, renewed, cleared, released and
// dropped by the helpers below, under ONE ownership rule: a claim stamps a
// time and a random token in ONE update (two instances never take the same
// card); an owner acts only on cards that still carry its token; a claim
// older than its lease is open again. The two kinds differ only in when they
// flush and what the push says: flushHeldAutoDispatchPushes at a run's start
// and end ("Auto-dispatch moved N visits"), flushBundledPushes every minute
// once a tech's changes go quiet (their own push, or one count). Codex #6459
// r3: one core, not two parallel claim protocols.
// ---------------------------------------------------------------------------
const HELD_TYPES = Object.values(TYPE_BY_KIND);
const HELD_MARK = Object.freeze({ run: 'push_held_run', bundle: 'push_bundle' });
const heldSql = (mark) => `payload->>'${HELD_MARK[mark]}' IS NOT NULL`;
const CLAIM_OPEN_SQL = "(payload->>'push_claimed_at' IS NULL OR (payload->>'push_claimed_at')::timestamptz < ?)";
// A run summary's claim lasts this long: a summary that died between its
// claim and the provider handoff leaves its rows recoverable after it.
const HELD_CLAIM_LEASE_MS = 10 * 60 * 1000;
const parsedPayload = (row) => ({ ...row, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : (row.payload || {}) });

// Claim held cards of one kind in ONE update, under `token`. `runId` /
// `technicianId` narrow it. Resolves to the claimed rows, payload parsed.
async function claimHeld({ mark, runId = null, technicianId = null, leaseMs, at, token }) {
  const rows = await db('tech_notifications')
    .whereIn('type', HELD_TYPES)
    .whereNull('dismissed_at')
    .whereRaw(heldSql(mark))
    .modify((q) => {
      if (runId) q.whereRaw("payload->>'push_held_run' = ?", [String(runId)]);
      if (technicianId) q.where('technician_id', technicianId);
    })
    .whereRaw(CLAIM_OPEN_SQL, [new Date(at.getTime() - leaseMs)])
    .update({
      payload: db.raw("payload || jsonb_build_object('push_claimed_at', ?::text, 'push_claim', ?::text)", [at.toISOString(), token]),
      updated_at: at,
    })
    .returning(['id', 'technician_id', 'type', 'payload', 'created_at']);
  return rows.filter((row) => row && row.technician_id).map(parsedPayload);
}

// Renew this owner's claim (a long fan-out keeps its lease) and say whether
// it still holds every card: past its lease a later sweep may have taken them
// over, and then that sweep owns their push and their cleanup.
async function renewHeld(ids, token) {
  const now = new Date();
  const rows = await db('tech_notifications').whereIn('id', ids).whereRaw("payload->>'push_claim' = ?", [token])
    .update({ payload: db.raw("jsonb_set(payload, '{push_claimed_at}', to_jsonb(?::text))", [now.toISOString()]), updated_at: now })
    .returning(['id']);
  return rows.length === ids.length;
}

// Clear (`done`: the push went out, or nothing is left to say) or release
// (another try) cards this owner still holds; a later owner's claim is never
// touched.
async function settleHeld(ids, token, { mark, done }) {
  if (!ids.length) return;
  await db('tech_notifications').whereIn('id', ids).whereRaw("payload->>'push_claim' = ?", [token])
    .update({
      payload: db.raw(done ? `payload - '${HELD_MARK[mark]}' - 'push_claimed_at' - 'push_claim'` : "payload - 'push_claimed_at' - 'push_claim'"),
      updated_at: new Date(),
    });
}

// Clear after a push went out. A failed clear is never a failed send: the
// cards are not released for another try (Codex #6459 r2); it is tried once
// more, and should that fail too the claim runs out after its lease and a
// later flush may push once more (the database was refusing writes; a second
// push beats a lost one).
async function clearAfterPush(ids, token, mark, who) {
  await settleHeld(ids, token, { mark, done: true })
    .catch(() => settleHeld(ids, token, { mark, done: true }))
    .catch((err) => logger.error(`[tech-visit-notifications] held push clear failed for ${who} (${errorTag(err)}) after its push`));
}

// The notifications kill switch DROPS held cards (no push now, none later
// when it comes back on) — the same outcome as a per-visit push under it
// (Codex #5786 P2).
async function dropHeld(mark, runId = null) {
  await db('tech_notifications')
    .whereIn('type', HELD_TYPES)
    .whereRaw(heldSql(mark))
    .modify((q) => { if (runId) q.whereRaw("payload->>'push_held_run' = ?", [String(runId)]); })
    .update({ payload: db.raw(`payload - '${HELD_MARK[mark]}' - 'push_claimed_at' - 'push_claim'`), updated_at: new Date() });
}

// A held push's provider outcome, one rule for both kinds: delivered to a
// device, or the tech has none (a retry could never land) = done; every
// device refused (the sender reports provider failures, it does not throw
// them) = throw, so the cards are released for a retry (pre-push audit P1).
function heldPushDelivered(result) {
  const total = Number(result?.subscriptions) || 0;
  if (total > 0 && !(Number(result?.sent) > 0)) throw new Error(`no device accepted the push (${total} tried)`);
  return total > 0;
}

// The run summary while technician alerts are off: one admin notification for each run that held cards (a recovery may pick
// up several).
async function tellOfficeOfHeldRuns(claimed, token) {
  const runOf = (row) => String(row.payload.push_held_run || row.id);
  for (const run of new Set(claimed.map(runOf))) await tellOfficeOfHeldRun(claimed.filter((row) => runOf(row) === run), token);
  return { pushed: 0 };
}

async function tellOfficeOfHeldRun(rows, token) {
  const office = require('./tech-alerts');
  // One line per visit: a visit moved between two technicians has two cards, and the new route's says where it is.
  const newRouteLast = [...rows].sort((a, b) => (b.type === TYPE_BY_KIND.unassigned) - (a.type === TYPE_BY_KIND.unassigned));
  const byVisit = new Map(newRouteLast.map((row) => [String(row.payload.visit_id), { visitId: row.payload.visit_id, technicianId: row.technician_id, parts: partsFromCard(row.payload, 'rescheduled') }]));
  const visits = await office.realVisits([...byVisit.values()]);
  const ids = rows.map((row) => row.id);
  const told = !visits.length || await office.tellOfficeOfRun(visits, { key: office.keyOfCards(ids), detail: fitBody(visits.map(({ parts }) => pushDetail(parts)).join('\n')) });
  if (told) await clearAfterPush(ids, token, 'run', 'the office');
  else await settleHeld(ids, token, { mark: 'run', done: false }).catch((err) => logger.warn(`[tech-visit-notifications] held claim release failed (${errorTag(err)}); it expires on its own`));
}

// The run summary: claim the held cards (all of them, or one run's) and send
// each tech one push counting theirs. The held marker stays until that tech's
// push is handed off; a failed send releases the claim, and a crash leaves it
// to expire, so the next run's start recovers the batch either way (Codex
// #5786 P2). A card the tech already cleared is not counted: they saw it.
// Only the notifications kill switch stops a held batch.
async function flushHeldAutoDispatchPushes({ runId = null, tag }) {
  if (!enabled()) {
    await dropHeld('run', runId);
    return { pushed: 0 };
  }
  const token = require('crypto').randomUUID();
  const claimed = await claimHeld({ mark: 'run', runId, leaseMs: HELD_CLAIM_LEASE_MS, at: new Date(), token });
  if (!require('./tech-alerts').techAlertsOn()) return tellOfficeOfHeldRuns(claimed, token);
  const byTech = new Map();
  for (const row of claimed) {
    const key = String(row.technician_id);
    byTech.set(key, [...(byTech.get(key) || []), row]);
  }
  const PushService = require('./push-notifications');
  let pushed = 0;
  for (const [technicianId, rows] of byTech) {
    const ids = rows.map((row) => row.id);
    let delivered;
    try {
      const quiet = await quietKinds(technicianId, rows);
      const told = rows.filter((row) => !quiet.has(heldAlert(row)));
      const n = told.length;
      delivered = n > 0 && heldPushDelivered(await PushService.sendToAdminUser(technicianId, {
        title: `Auto-dispatch moved ${n} visit${n === 1 ? '' : 's'}`,
        body: '',
        url: NOTICES_URL,
        tag,
        priority: 'high',
        techAlert: sharedAlert(told.map(heldAlert)),
        alertRef: require('./shown-alerts').alertRef('card', told.map((row) => row.id)),
      }));
    } catch (err) {
      logger.warn(`[tech-visit-notifications] auto-dispatch summary push failed for tech ${technicianId}: ${err.message}`);
      await settleHeld(ids, token, { mark: 'run', done: false })
        .catch((releaseErr) => logger.warn(`[tech-visit-notifications] held claim release failed (${errorTag(releaseErr)}); it expires on its own`));
      continue;
    }
    if (delivered) pushed += 1;
    await clearAfterPush(ids, token, 'run', `tech ${technicianId}`);
  }
  return { pushed };
}

/**
 * At an auto-dispatch run's start: cards an earlier run held but never
 * summarized (the process died first) get their own push now, then this run's
 * cards are held under its id. Best-effort; never throws.
 */
async function beginAutoDispatchRun(runId) {
  currentAutoDispatchRun = runId ? String(runId) : null;
  try {
    return await flushHeldAutoDispatchPushes({ tag: `auto-dispatch-recovered-${runId || 'run'}` });
  } catch (err) {
    logger.warn(`[tech-visit-notifications] held auto-dispatch recovery failed (${errorTag(err)})`);
    return { pushed: 0 };
  }
}

/**
 * After an auto-dispatch run: ONE push per tech for the cards that run held —
 * "Auto-dispatch moved 12 visits" — in place of the per-visit pushes. The
 * cards are written post-commit on the per-visit queues, so those drain
 * first. Best-effort; never throws.
 */
async function pushAutoDispatchSummary({ runId } = {}) {
  try {
    for (let i = 0; i < 5 && visitQueues.size; i += 1) {
      await Promise.allSettled([...visitQueues.values()]);
    }
    if (!runId) return { pushed: 0 };
    return await flushHeldAutoDispatchPushes({ runId, tag: `auto-dispatch-${runId}` });
  } catch (err) {
    logger.warn(`[tech-visit-notifications] auto-dispatch summary failed (${errorTag(err)})`);
    return { pushed: 0 };
  } finally {
    if (String(currentAutoDispatchRun) === String(runId)) currentAutoDispatchRun = null;
  }
}

// The count line; bundleDetail lists the visits under it.
function bundleTitle(kinds) {
  const n = kinds.length;
  const only = new Set(kinds).size === 1 ? kinds[0] : null;
  if (only === 'rescheduled') return `${n} visits on your route moved`;
  if (only === 'assigned') return `You have ${n} new visits on your route`;
  if (only === 'unassigned') return `${n} visits were moved off your route`;
  if (only === 'cancelled') return `${n} visits on your route were cancelled`;
  return `${n} visits on your route changed`;
}

// The kind a held card's banner follows on the notification settings (alert-sounds.js TECH_ALERT_SOUNDS). A card held for
// an auto-dispatch run is a move. A push for several takes one that touches today or tomorrow first.
const heldAlert = (row) => visitAlertKind(row.payload.push_bundle?.kind || 'rescheduled', [row.payload]);
const sharedAlert = (alerts) => alerts.find((alert) => alert !== 'tech_visit_later') || alerts[0];

// The kinds in this bundle whose banner the technician turned down: their cards stay in the feed, and no push names them.
async function quietKinds(technicianId, rows) {
  const quiet = new Set();
  // His own choices are about his banners; with those off, the office hears of every change.
  if (!require('./tech-alerts').techAlertsOn()) return quiet;
  for (const alert of new Set(rows.map(heldAlert))) {
    if (await require('./alert-choice-scope').turnedDown(technicianId, alert)) quiet.add(alert);
  }
  return quiet;
}

// A held card as the notice its own push would have carried.
function bundledNotice(technicianId, row) {
  const held = row.payload.push_bundle || {};
  return {
    visitId: row.payload.visit_id,
    kind: held.kind,
    technicianId,
    snapshot: held.snapshot || null,
    previousStatus: held.previous_status || null,
    cardId: row.id,
    alert: heldAlert(row),
    pushTitle: PUSH_TITLE_BY_KIND[held.kind],
    parts: partsFromCard(row.payload, held.kind),
  };
}

// When two cards of one visit both still stand (a new visit, then a time
// change on it), the push names the one that matters most to the tech.
const KIND_RANK = Object.freeze({ assigned: 0, unassigned: 1, cancelled: 2, rescheduled: 3 });

// The kinds cardStands admits only while the visit is on the recipient's
// route: their push reads the visit as it is now (visitNotice).
const ON_ROUTE_KINDS = new Set(['assigned', 'rescheduled']);

// What a bundle may still say about ONE visit, read fresh each time it is
// asked (when the push is composed, and again at each device's provider
// boundary). Nothing when a card for this tech and visit was written after
// the bundle's own (it speaks for itself: its own push, or the next bundle),
// or when none of the bundle's cards is still uncleared and still stands
// (pushStillCurrent). Otherwise the notice to announce. It never depends on
// the order of the bundle's own cards: a tie on created_at cannot pick the
// wrong one (Codex #6459 r1).
async function visitNotice(technicianId, visitId, cards, conn, quiet) {
  const ids = cards.map((card) => card.id);
  const later = await conn('tech_notifications as n')
    .where('n.technician_id', technicianId)
    .whereIn('n.type', VISIT_TAG_CARD_TYPES)
    .whereRaw("n.payload->>'visit_id' = ?", [String(visitId)])
    .whereNotIn('n.id', ids)
    .where('n.created_at', '>', conn('tech_notifications as o').whereIn('o.id', ids).max('o.created_at'))
    .first('n.id');
  if (later) return null;
  const open = new Set((await conn('tech_notifications').whereIn('id', ids).whereNull('dismissed_at').select('id')).map((row) => String(row.id)));
  const standing = [];
  for (const card of cards) {
    if (!open.has(String(card.id)) || quiet.has(heldAlert(card))) continue;
    const notice = bundledNotice(technicianId, card);
    const row = await standingRow(notice, conn);
    if (!row) continue;
    // A held push can wait minutes, so a stop still on this tech's route
    // reads as the visit is now (a pick-a-day deadline, a time a snapshot did
    // not carry). A moved-off or cancelled stop keeps what its card was
    // written with: its former holder reads nothing of the visit as it is
    // now (#7569).
    standing.push(ON_ROUTE_KINDS.has(notice.kind)
      ? { ...notice, parts: partsFromVisit(row, notice.kind, card.payload.previous_when || null) }
      : notice);
  }
  standing.sort((a, b) => (KIND_RANK[a.kind] ?? 9) - (KIND_RANK[b.kind] ?? 9));
  return standing[0] || null;
}

// The bundle as it stands now: one notice per visit still worth a push. A
// visit whose recheck ERRORS stays in (owner steer: a missed alert is worse
// than a rare stale one), unverified: the push then names no visit.
async function bundlePlan(technicianId, rows, conn) {
  const quiet = await quietKinds(technicianId, rows);
  const byVisit = new Map();
  for (const row of rows) {
    const key = String(row.payload.visit_id);
    byVisit.set(key, [...(byVisit.get(key) || []), row]);
  }
  const plan = [];
  for (const [visitId, cards] of byVisit) {
    const told = cards.filter((card) => !quiet.has(heldAlert(card)));
    const cardIds = told.map((card) => card.id);
    try {
      const notice = await visitNotice(technicianId, visitId, cards, conn, quiet);
      if (notice) plan.push({ ...notice, cardIds });
    } catch (err) {
      logger.warn(`[tech-visit-notifications] bundle recheck failed for visit ${visitId} (${errorTag(err)}); keeping it, unnamed`);
      if (told.length) plan.push({ ...bundledNotice(technicianId, told[told.length - 1]), cardIds, unverified: true });
    }
  }
  return plan;
}

// Several visits under one count line: two lines each (who, then when and
// where, as pushDetail), soonest first, at most BUNDLE_LISTED, then "+N more".
// A mixed bundle says what happened to each.
const BUNDLE_LISTED = 3;
const KIND_WORD = Object.freeze({ assigned: 'New', unassigned: 'Moved off', rescheduled: 'Moved', cancelled: 'Cancelled' });
const slotKey = ({ parts }) => `${parts.date || '9999-12-31'} ${parts.start || '99:99'}`;
function bundleDetail(plan) {
  const mixed = new Set(plan.map((notice) => notice.kind)).size > 1;
  const sorted = [...plan].sort((a, b) => slotKey(a).localeCompare(slotKey(b)));
  const lines = sorted.slice(0, BUNDLE_LISTED).map(({ kind, parts }) => {
    const who = mixed ? [`${KIND_WORD[kind]}:`, whoLine(parts)].filter(Boolean).join(' ') : whoLine(parts);
    return [who, whenWhereLine(parts)].filter(Boolean).join('\n');
  });
  if (sorted.length > BUNDLE_LISTED) lines.push(`+${sorted.length - BUNDLE_LISTED} more`);
  return lines.join('\n');
}

// The push for a plan: one visit = exactly its own per-visit push; more = one
// count. A plan with an unverified visit names none: its first line only.
function bundlePush(plan) {
  const named = plan.every((notice) => !notice.unverified);
  if (plan.length === 1) {
    return { title: plan[0].pushTitle, body: named ? fitBody(pushDetail(plan[0].parts)) : '', url: visitPushUrl(plan[0].kind, plan[0].visitId, plan[0].parts), tag: `visit-${plan[0].visitId}`, priority: 'high' };
  }
  return {
    title: bundleTitle(plan.map((notice) => notice.kind)),
    body: named ? fitBody(bundleDetail(plan)) : '',
    url: NOTICES_URL,
    tag: `route-changes-${[...plan].map((notice) => String(notice.cardId)).sort()[0]}`,
    priority: 'high',
  };
}

// What a device shows for a plan. Two plans that read the same are the same
// push; an empty plan shows nothing.
const pushCopy = (plan) => (plan.length ? JSON.stringify(bundlePush(plan)) : null);
// The same visits with the same kinds: the same first line.
const planSignature = (plan) => plan.map((notice) => `${notice.visitId}:${notice.kind}`).sort().join('|');

// A held push to send again on the next tick, composed afresh.
class BundleChanged extends Error {}
// A later sweep took the cards over: it owns their push and their cleanup.
class BundleLost extends Error {}

// A tech's bundle is due once no new card has landed for BUNDLE_QUIET_MS, or
// once its oldest card has waited BUNDLE_MAX_WAIT_MS.
function bundleSpan(rows) {
  const times = rows.map((row) => new Date(row.created_at).getTime());
  return { oldest: Math.min(...times), newest: Math.max(...times) };
}
const bundleDue = ({ oldest, newest }, now) => now.getTime() - newest >= BUNDLE_QUIET_MS || now.getTime() - oldest >= BUNDLE_MAX_WAIT_MS;

// The techs whose held bundle is due. Nothing is claimed here: each tech's
// cards are claimed right before their own push.
async function dueBundleTechs(now) {
  const held = await db('tech_notifications')
    .whereIn('type', HELD_TYPES)
    .whereNull('dismissed_at')
    .whereRaw(heldSql('bundle'))
    .whereRaw(CLAIM_OPEN_SQL, [new Date(now.getTime() - BUNDLE_CLAIM_LEASE_MS)])
    .select('id', 'technician_id', 'created_at');
  const byTech = new Map();
  for (const row of held) {
    if (!row || !row.technician_id) continue;
    const key = String(row.technician_id);
    byTech.set(key, [...(byTech.get(key) || []), row]);
  }
  return [...byTech].filter(([, rows]) => bundleDue(bundleSpan(rows), now)).map(([technicianId]) => technicianId);
}

// A held card of this tech that is not in the bundle: a change that landed
// after the claim (Codex #6459 r3).
async function heldOutsideBundle(technicianId, ids) {
  return !!(await db('tech_notifications')
    .where('technician_id', technicianId)
    .whereIn('type', HELD_TYPES)
    .whereNull('dismissed_at')
    .whereRaw(heldSql('bundle'))
    .whereNotIn('id', ids)
    .first('id'));
}

// A held push can wait minutes: its tech may have left field work since the
// card was written (office-only, inactive). Such a tech hears nothing, as at
// card time (isAssignable).
async function stillAssignable(technicianId, conn) {
  return isAssignable(await conn('technicians').where({ id: technicianId }).first('id', 'employment_status', 'field_dispatchable'));
}

// The bundle while technician alerts are off: one admin notification, with a banner unless every change is after tomorrow.
// Not on record = thrown, so the cards are released for a retry.
async function tellOfficeOfBundle(technicianId, bundle) {
  if (!(await stillAssignable(technicianId, db))) return false;
  const office = require('./tech-alerts');
  const plan = await office.realVisits(bundle);
  if (!plan.length) return false;
  // A visit whose recheck failed is told without its details, as on the banner.
  const changes = plan.map(({ visitId, customerId, kind, parts, unverified }) => ({ visitId, customerId, kind, parts: unverified ? {} : parts, url: visitPushUrl(kind, visitId, parts) }));
  const told = await office.tellOfficeOfVisits(technicianId, changes, {
    key: office.keyOfCards(plan.flatMap((notice) => notice.cardIds)), detail: bundlePush(plan).body, banner: plan.some((notice) => notice.alert !== 'tech_visit_later'),
  });
  if (!told) throw new Error('the admin notification was not saved');
  return true;
}

// ONE push for one tech's claimed cards. Resolves true when a device got it,
// false when nothing is left to say (the bundle closes). Throws when it must
// be tried again: the provider failed, every device refused, or the bundle
// changed before ANY device accepted the push — a visit went stale, was
// cleared or now reads differently, or a new change for the tech landed
// (unless the bundle is past its longest wait, which goes out as it is) — so
// the count, the kind or a visit's line would be wrong (Codex #6459 r1, r3; a
// device that failed is not one that has it). Each device's handoff first
// renews the claim, so a long fan-out keeps it, and stops if a later sweep
// took the cards over (BundleLost). Once a device has it, a later device gets
// it only while the fresh plan still reads the same: the push names each
// visit, so a changed copy would show a stale line, and a retry would push
// the first device twice; the rest are skipped, as for a per-visit push. A
// recheck ERROR, or a visit read that fails, sends, as the first line only
// (see pushCard).
async function sendBundle(technicianId, rows, token, { pastLongestWait }) {
  const plan = await bundlePlan(technicianId, rows, db);
  if (!plan.length) return false;
  const ids = rows.map((row) => row.id);
  if (!require('./tech-alerts').techAlertsOn()) {
    // The banner's own rules: only the sweep that holds the cards tells, and a change that landed meanwhile goes with them.
    if (!(await renewHeld(ids, token))) throw new BundleLost('a later sweep took the cards over');
    if (!pastLongestWait && await heldOutsideBundle(technicianId, ids)) throw new BundleChanged('the bundle changed before the office was told');
    return tellOfficeOfBundle(technicianId, plan);
  }
  // A mixed bundle is a change to the route: its soonest-written card's kind stands for it, one that touches today or tomorrow first.
  const push = { ...bundlePush(plan), techAlert: sharedAlert(plan.map((notice) => notice.alert)), alertRef: require('./shown-alerts').alertRef('card', plan.flatMap((notice) => notice.cardIds)) };
  const copy = pushCopy(plan);
  let delivered = 0;
  let changed = false;
  let lost = false;
  let dropped = false;
  let verified = new Map();
  const beforeHandoff = async () => {
    verified = new Map();
    try {
      if (!(await renewHeld(ids, token))) {
        lost = true;
        return false;
      }
      if (!(await stillAssignable(technicianId, db))) {
        dropped = true;
        return false;
      }
      const fresh = await bundlePlan(technicianId, rows, db);
      // A visit read failed (bundlePlan keeps the visit, unnamed): the push
      // still goes, as its first line only. A push showing its first line
      // only needs the same visits and kinds; one naming visits, the same words.
      if (fresh.some((notice) => notice.unverified)) push.body = '';
      const same = push.body ? pushCopy(fresh) === copy : planSignature(fresh) === planSignature(plan);
      if (delivered === 0 && (!same || (!pastLongestWait && await heldOutsideBundle(technicianId, ids)))) {
        changed = true;
        return false;
      }
      if (same && push.body) verified = await namedDevices(technicianId, db);
      return same;
    } catch (err) {
      push.body = '';
      logger.warn(`[tech-visit-notifications] bundle push recheck failed for tech ${technicianId} (${errorTag(err)}); sending the first line only`);
      return true;
    }
  };
  const PushService = require('./push-notifications');
  const result = await PushService.sendToAdminUser(technicianId, forDevice(push, () => verified), {
    beforeHandoff,
    onDelivered: () => { delivered += 1; },
  });
  if (lost) throw new BundleLost('a later sweep took the cards over');
  // No longer a field tech: nothing is left to say, and the bundle closes.
  if (dropped) return delivered > 0;
  if (changed) throw new BundleChanged('the bundle changed before any device had it');
  // Stopped part-way: done either way, and pushed when a device has it.
  if (result?.superseded) return delivered > 0;
  return heldPushDelivered(result);
}

/**
 * The every-minute sweep (scheduler.js) for bundled pushes. For each tech
 * whose bundle is due it claims EVERY held card of that tech right before
 * their push (a card that landed after the due read is in it; one that makes
 * the tech no longer quiet sends the claim back for the next tick), then
 * sends ONE push (sendBundle). No lock is held across a push (owner ruling
 * 2026-09-30, #5421). A push to try again releases the claim for the next
 * tick; a card that has waited BUNDLE_GIVE_UP_MS is dropped instead, alone —
 * a newer card in the same bundle keeps its retries (Codex #6459 r1). Only
 * the notifications kill switch drops held cards. Best-effort; never throws.
 */
async function flushBundledPushes({ now = new Date() } = {}) {
  try {
    if (!enabled()) {
      await dropHeld('bundle');
      return { pushed: 0 };
    }
    let pushed = 0;
    for (const technicianId of await dueBundleTechs(now)) {
      const token = require('crypto').randomUUID();
      let rows = [];
      try {
        rows = await claimHeld({ mark: 'bundle', technicianId, leaseMs: BUNDLE_CLAIM_LEASE_MS, at: new Date(Math.max(now.getTime(), Date.now())), token });
      } catch (err) {
        logger.warn(`[tech-visit-notifications] bundle claim failed for tech ${technicianId} (${errorTag(err)}); next tick`);
      }
      if (!rows.length) continue;
      const ids = rows.map((row) => row.id);
      const span = bundleSpan(rows);
      if (!bundleDue(span, now)) {
        // A change landed between the due read and the claim: not quiet any more.
        await settleHeld(ids, token, { mark: 'bundle', done: false })
          .catch((releaseErr) => logger.warn(`[tech-visit-notifications] bundle claim release failed (${errorTag(releaseErr)}); it expires on its own`));
        continue;
      }
      let delivered;
      try {
        delivered = await sendBundle(technicianId, rows, token, { pastLongestWait: now.getTime() - span.oldest >= BUNDLE_MAX_WAIT_MS });
      } catch (err) {
        if (err instanceof BundleLost) {
          logger.info(`[tech-visit-notifications] bundle for tech ${technicianId} was taken over by a later sweep`);
          continue;
        }
        const expired = rows.filter((row) => now.getTime() - new Date(row.created_at).getTime() >= BUNDLE_GIVE_UP_MS).map((row) => row.id);
        const retry = ids.filter((id) => !expired.includes(id));
        if (err instanceof BundleChanged) logger.info(`[tech-visit-notifications] bundle for tech ${technicianId} changed before sending; composing again next tick`);
        else logger.warn(`[tech-visit-notifications] bundled push failed for tech ${technicianId}: ${err.message}; ${retry.length} retried next tick, ${expired.length} dropped after an hour`);
        await settleHeld(expired, token, { mark: 'bundle', done: true })
          .catch((clearErr) => logger.warn(`[tech-visit-notifications] bundle drop failed (${errorTag(clearErr)}); retried next tick`));
        await settleHeld(retry, token, { mark: 'bundle', done: false })
          .catch((releaseErr) => logger.warn(`[tech-visit-notifications] bundle claim release failed (${errorTag(releaseErr)}); it expires on its own`));
        continue;
      }
      if (delivered) pushed += 1;
      await clearAfterPush(ids, token, 'bundle', `tech ${technicianId}`);
    }
    return { pushed };
  } catch (err) {
    logger.warn(`[tech-visit-notifications] bundled push sweep failed (${errorTag(err)})`);
    return { pushed: 0 };
  }
}

// Owner 2026-12-18: generic push title/URL; verified Waves Admin iOS devices get the customer (pushTrackingNotice).
function trackingNoticeMeta({ row, technicianId, visitId, stage, payload }) {
  if (!row) return null;
  const p = payload || {};
  const promisedWindow = p.promised_window || null;
  return {
    technicianId, visitId, stage, promisedWindow,
    promisedStartAt: promisedWindow ? promisedWindow.start_at || null : null,
    pushTitle: trackingPushTitle(promisedWindow),
    customer: p.customer_full_name || null,
    pushBody: trackingPushBody({ name: p.customer_full_name || null, service: p.service_type || null, when: p.when || null }),
    url: trackingPushUrl(visitId, promisedWindow),
    cardId: (typeof row === 'object' ? row.id : row) || null,
    revivedAt: row.created_at || null,
  };
}

// Follow-through shares the staff notification and push paths. Its live
// card is rendered by the shared feed, so it needs no separate Got it tap.
async function recordTrackingNotice(trx, { visitId, technicianId, stage, dedupeKey, message, payload }) {
  if (!gateEnvValue('GATE_NOSHOW_DETECTOR') || !technicianId) return null;
  const tech = await trx('technicians').where({ id: technicianId }).first('id', 'employment_status', 'field_dispatchable');
  if (!isAssignable(tech)) return null;
  const [inserted] = await trx('tech_notifications').insert({ technician_id: technicianId,
    type: 'follow_through_tracking', dedupe_key: dedupeKey, message, payload })
    .onConflict('dedupe_key').ignore().returning('id');
  let row = inserted;
  if (!row) {
    // dedupe_key carries a GLOBAL unique index (not scoped to dismissed_at
    // like dispatch_alerts' partial one), so a DISMISSED row under this
    // exact key permanently blocks a plain insert. trackingKey is
    // deterministic, so an A -> B -> A visit reassignment across sweeps
    // reuses A's original key — its own auto-dismissal from the B handover
    // (sweep()'s reconcile loop below) must not silence a fresh occurrence
    // forever. Revive that SAME row in place, but only when it was
    // dismissed by OUR OWN reconcile (payload.superseded_at stamped there) —
    // a row the tech actually acted on (routes/tech-notifications.js
    // /dismiss, /confirm-start — no stamp) stays quiet. Same
    // supersession-stamp discipline as the dispatch_alerts `already` check
    // (codex P1, pre-push audit on f32a48e35).
    const revivedAt = new Date();
    const [revived] = await trx('tech_notifications').where({ dedupe_key: dedupeKey })
      .whereNotNull('dismissed_at').whereRaw("payload->>'superseded_at' IS NOT NULL")
      // created_at is refreshed too (codex P1, pre-push audit on
      // bb2ff6752): the tech feed (routes/tech-notifications.js) classifies
      // freshness and orders its 20-row window by created_at — this IS a
      // new occurrence (a fresh sweep tick re-alerted the same visit under
      // the same key), and no other reader keys off this row's original
      // created_at, so a revived notice must not sit in the stale bucket
      // wearing its first occurrence's timestamp.
      .update({ technician_id: technicianId, message, payload, read: false, dismissed_at: null, created_at: revivedAt, updated_at: revivedAt })
      .returning(['id', 'created_at']);
    row = revived;
  }
  return trackingNoticeMeta({ row, technicianId, visitId, stage, payload });
}

// Tracking push delivery: re-runs checkCurrent at each device's provider
// boundary, fails CLOSED on recheck errors (never sends an unverified tracking
// push), and refreshes the verified-device title and body from the current visit row
// while keeping the immutable promised window text.
function pushTrackingNotice(notice, { checkCurrent = null, liveBody = null } = {}) {
  const refreshBody = liveBody || (notice?.promisedWindow
    ? async (conn) => {
      const row = await loadVisit(notice.visitId, conn);
      if (!row || String(row.technician_id || '') !== String(notice.technicianId || '')) return { title: notice.pushTitle, body: '' };
      const name = customerFullName(row);
      const title = trackingPushTitle(notice.promisedWindow, name);
      return {
        title,
        body: trackingPushBody({
          name: name && title.endsWith(name) ? null : name, // said once
          service: row.service_type || null,
          when: formatPromisedWindow(notice.promisedWindow.start_at, notice.promisedWindow.end_at),
        }),
      };
    }
    : null);
  return pushCard(notice, { checkCurrent, liveBody: refreshBody, failClosedOnError: true });
}

// ---------------------------------------------------------------------------
// Open cards read against the visit as it is now (owner 2026-11-04). A card's
// text is written once, when its change happens, and several later moves
// write no card: office scripts (suppressTechNotice), the tech's own moves,
// plan moves (rescheduleSeries) and the day re-plan. Old cards then showed
// old times (5 of 9 on the owner's Today page). Both feeds now:
//   - hide a card when a newer open card for the same visit exists, when the
//     visit's day is before today, or when the visit is on the tech's route
//     and the tech already arrived at it or it ended;
//   - re-read the rest from the visit row: its day and time now, who moved it
//     last (reschedule_log), a visit that left this tech, came back or was
//     cancelled, and how a new visit came in.
// Nothing is written; Got it / Clear all stay the only things that dismiss.
// ---------------------------------------------------------------------------
const VISIT_CARD_TYPES = Object.freeze(Object.values(TYPE_BY_KIND));
const VISIT_ID_PATTERN = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
// Statuses after which a new-visit or moved card has nothing left to say to
// the tech who holds the visit (an arrival is the other end: arrived_at).
const DONE_FOR_HOLDER = Object.freeze(['on_site', 'completed', 'skipped', 'no_show']);
// A new-visit card written this close to the visit row's insert is the
// booking itself, so the visit's own source says how it came in.
const BOOKED_WITH_CARD_MS = 15 * 60 * 1000;
const AI_CALL_SOURCES = new Set(['ai_call_pipeline', 'ai_call_pipeline_followup']);

// The visit row's uuid from a card alias's payload; a malformed id joins
// nothing instead of failing the read.
function cardVisitIdSql(alias) {
  return `CASE WHEN ${alias}.payload->>'visit_id' ~* '${VISIT_ID_PATTERN}' THEN (${alias}.payload->>'visit_id')::uuid END`;
}

const VISIT_TYPES_SQL = VISIT_CARD_TYPES.map((type) => `'${type}'`).join(', ');
// The key that groups a tech's open cards by visit (a card with no visit id
// is its own group).
const CARD_VISIT_KEY_SQL = (alias) => `COALESCE(${alias}.payload->>'visit_id', ${alias}.id::text)`;

// SQL that is true for a visit card whose visit no longer leaves it anything
// to say, for a query over tech_notifications under `alias`: on this tech's
// route, the visit's day has passed or the tech already arrived or it ended
// (a cancellation card stays until its visit is back and reached); on
// another route, the card's own day has passed. `today` is the ET date the
// read is judged against. Other card types never match it.
function staleVisitCardSql(alias, today) {
  const holderDone = DONE_FOR_HOLDER.map((status) => `'${status}'`).join(', ');
  const visitId = cardVisitIdSql(alias);
  return {
    sql: `(${alias}.type IN (${VISIT_TYPES_SQL}) AND (`
      + ` EXISTS (SELECT 1 FROM scheduled_services hv WHERE hv.id = ${visitId} AND (`
      // On this tech's route: the visit's day passed (a customer-pick
      // hand-off keeps a placeholder day until the customer picks, so it
      // never counts), or the tech reached it or it ended. A cancellation
      // card is the notice of that end (a plan pause skips the visit and
      // writes one, holds.js applyHoldSkips), so it goes only once the visit
      // is back and reached.
      + ` (hv.technician_id = ${alias}.technician_id AND (`
      + ` (hv.scheduled_date < ?::date AND NOT (hv.customer_pick_by IS NOT NULL AND hv.window_start IS NULL))`
      + ` OR (${alias}.type <> 'visit_cancelled' AND (hv.arrived_at IS NOT NULL OR hv.status IN (${holderDone})))`
      + ` OR (${alias}.type = 'visit_cancelled' AND hv.status IN ('on_site', 'completed'))))`
      // On another route (or none): the card's own day decides; a former
      // holder reads nothing of the visit's new schedule.
      + ` OR (hv.technician_id IS DISTINCT FROM ${alias}.technician_id AND ${alias}.payload->>'date' < ?)))`
      // No visit row left to read: the card's own day decides.
      + ` OR (${alias}.payload->>'date' < ? AND NOT EXISTS (SELECT 1 FROM scheduled_services gone WHERE gone.id = ${visitId}))`
      + '))',
    bindings: [today, today, today],
  };
}

// The stale rule plus one card per visit (the newest open one speaks for
// it), as one predicate for a query that is not ranked by visit (the main
// feed, which stops at 20 rows).
function hiddenVisitCardSql(alias, today) {
  const stale = staleVisitCardSql(alias, today);
  return {
    sql: `(${stale.sql} OR (${alias}.type IN (${VISIT_TYPES_SQL})`
      + ` AND EXISTS (SELECT 1 FROM tech_notifications newer WHERE newer.technician_id = ${alias}.technician_id`
      + ` AND newer.dismissed_at IS NULL AND newer.type IN (${VISIT_TYPES_SQL})`
      + ` AND ${CARD_VISIT_KEY_SQL('newer')} = ${CARD_VISIT_KEY_SQL(alias)}`
      + ` AND (newer.created_at, newer.id) > (${alias}.created_at, ${alias}.id))))`,
    bindings: stale.bindings,
  };
}

// One tech's open visit cards, each ranked within its visit, newest first
// (`visit_rank` 1 speaks for the visit): the Today read takes rank 1 in one
// pass instead of a per-card lookup (45 ms -> 10 ms on a 290-card account).
// `days` = [today, tomorrow] (ET) of the read. Every card also carries what
// the visit's OTHER open cards say about those days, so the card that speaks
// for the visit keeps an older card's news: `visit_touches_soon` (any card of
// the visit was on, or moved onto, today or tomorrow) and `visit_soon_when`
// (the newest such card's today/tomorrow slot, for the "Was" line).
function rankedVisitCards(conn, technicianId, days) {
  const [today, tomorrow] = days;
  const visit = `PARTITION BY ${CARD_VISIT_KEY_SQL('tn')}`;
  const touches = "(tn.payload->>'date' IN (?, ?) OR tn.payload->>'previous_date' IN (?, ?))";
  return conn('tech_notifications as tn')
    .where('tn.technician_id', technicianId)
    .whereNull('tn.dismissed_at')
    .whereIn('tn.type', VISIT_CARD_TYPES)
    .select(
      'tn.*',
      conn.raw(`row_number() OVER (${visit} ORDER BY tn.created_at DESC, tn.id DESC) AS visit_rank`),
      // prior_day_unknown: an old assignment card that never recorded the
      // slot it left (backfill 20261003150000) — kept on top, as before.
      conn.raw(`bool_or(${touches} OR tn.payload->>'prior_day_unknown' = 'true') OVER (${visit}) AS visit_touches_soon`, [today, tomorrow, today, tomorrow]),
      // A card's own day first (its newer slot), else the day it left.
      conn.raw(`(array_agg(CASE WHEN tn.payload->>'date' IN (?, ?) THEN tn.payload->>'when' ELSE tn.payload->>'previous_when' END)`
        + ` FILTER (WHERE ${touches}) OVER (${visit} ORDER BY tn.created_at DESC, tn.id DESC`
        + ' ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING))[1] AS visit_soon_when',
      [today, tomorrow, today, tomorrow, today, tomorrow]),
    );
}

// Who made a move, from reschedule_log.initiated_by (a label, never a staff
// id: the tech-facing "by Virginia" is not recoverable here).
function moverText(initiatedBy) {
  const label = String(initiatedBy || '');
  if (label === 'auto_dispatch') return AUTO_DISPATCH_ACTOR_TEXT;
  if (label === 'day_replan') return 'by the route re-plan';
  if (label === 'booking_make_room') return 'to fit a new booking';
  if (label === 'weather_auto' || label.startsWith('rain')) return 'by the rain-out sweep';
  if (label === 'system' || label === 'machine') return 'automatically';
  if (label === 'tech') return 'by the technician';
  if (label.startsWith('customer')) return 'by the customer';
  return 'by the office';
}

// How a new visit came in, for a card written with the booking itself. Only a
// generic actor is replaced; a named staff member stays as written.
function bookedLine(card, live) {
  if (card.type !== 'visit_assigned' || !live.created_at || !card.created_at) return null;
  if (Math.abs(new Date(card.created_at).getTime() - new Date(live.created_at).getTime()) > BOOKED_WITH_CARD_MS) return null;
  const actor = card.payload?.actor;
  if (actor === 'by the customer online') {
    if (live.source_estimate_id) return 'Customer accepted the estimate online';
    if (live.self_booking_id) return 'Customer booked online';
  }
  if (actor === 'by the office') {
    if (AI_CALL_SOURCES.has(live.source_action)) return 'Booked from a phone call (AI)';
    if (live.source_action === 'package_followup_auto') return 'Booked as a follow-up visit';
  }
  return null;
}

// The newest move of the visit logged after the card, as the card names it
// (who, and when), or nothing.
function moveSince(row, mover) {
  if (!mover || !row.created_at || new Date(mover.created_at) <= new Date(row.created_at)) return { actor: null, changedAt: null };
  return { actor: moverText(mover.initiated_by), changedAt: new Date(mover.created_at).toISOString() };
}

// The visit sits on another route now (or on none). The former holder reads
// nothing of it as it is now (Codex security review, #7569): no new time, no
// later mover, no new holder's name. A moved-off card stays as written while
// what it recorded still holds (the same holder, or the same end: "Now
// cancelled"); otherwise the card says only that the visit left, with its
// own time.
function movedOffCard(row, live) {
  const payload = row.payload || {};
  // The writer names the holder by technicians.name (composeCard now_with),
  // and an ended visit by ENDED_LABELS (cardStands).
  const holder = live.technician_id ? (live.holder_name || null) : null;
  const status = String(live.status);
  const ended = TERMINAL_VISIT_STATUSES.has(status) ? (ENDED_LABELS[status] || status.replace(/_/g, ' ')) : null;
  const asWritten = payload.ended ? payload.ended === ended : (payload.now_with || null) === holder;
  if (row.type === 'visit_unassigned' && asWritten) return row;
  return {
    ...row,
    type: 'visit_unassigned',
    payload: {
      ...payload, headline: 'Moved off your route', previous_when: null, actor: null, changed_at: null,
      now_with: null, ended: null, now_elsewhere: Boolean(live.technician_id),
    },
  };
}

// The visit was cancelled on the tech's own route, or skipped by a plan
// pause (which notifies it as a cancellation, holds.js applyHoldSkips). A
// card that already said so keeps its own headline and "Cancelled by …".
function cancelledCard(row, live, view) {
  const payload = row.payload || {};
  const own = row.type === 'visit_cancelled';
  return {
    ...row,
    type: 'visit_cancelled',
    payload: {
      ...payload, headline: (own && payload.headline) || 'Visit cancelled', when: view.when, date: view.date,
      actor: own ? payload.actor : null,
      changed_at: own || !live.cancelled_at ? null : new Date(live.cancelled_at).toISOString(),
    },
  };
}

// A visit this card said had left the route (moved off, or cancelled) is on
// it again, with no card of its own.
function backOnRouteCard(row, view) {
  return {
    ...row,
    type: 'visit_assigned',
    payload: {
      ...(row.payload || {}), headline: 'Back on your route', when: view.when, date: view.date,
      actor: view.actor, changed_at: view.changedAt, changed_again: true, now_with: null, ended: null,
    },
  };
}

// A new-visit or moved card whose visit is still open on the tech's route.
// `soonWhen` is the today/tomorrow slot an older open card of the same visit
// named (rankedVisitCards).
function onRouteCard(row, live, view, soonWhen) {
  const payload = row.payload || {};
  if (view.when !== payload.when) {
    // "Was" is the today/tomorrow slot the visit's cards named, when there is
    // one (why the card is on top), else what this card last told the tech;
    // "Now" is the visit today.
    const was = soonWhen || payload.when || null;
    return {
      ...row,
      type: 'visit_rescheduled',
      payload: {
        ...payload, previous_when: was, previous_date: was === payload.when ? (payload.date || null) : null,
        when: view.when, date: view.date, actor: view.actor, changed_at: view.changedAt, changed_again: true,
      },
    };
  }
  // Unchanged since this card, but an older card put the visit on (or took
  // it off) today or tomorrow: that slot is the "Was" the tech needs.
  if (soonWhen && soonWhen !== payload.when && soonWhen !== payload.previous_when) {
    return { ...row, type: 'visit_rescheduled', payload: { ...payload, previous_when: soonWhen, previous_date: null } };
  }
  const line = bookedLine(row, live);
  return line ? { ...row, payload: { ...payload, actor_line: line } } : row;
}

// One card against its visit row as it is now: where the visit sits (this
// tech's route, another route, cancelled) decides the card. `mover` is the
// newest reschedule_log move of the visit. Pure: returns a new row, never
// the input.
function liveCard(row, live, mover, soonWhen = null) {
  if (!live || !VISIT_CARD_TYPES.includes(row.type)) return row;
  if (String(live.technician_id || '') !== String(row.technician_id)) return movedOffCard(row, live);
  const view = { when: visitWhen(live), date: dateOnly(live.scheduled_date), ...moveSince(row, mover) };
  if (['cancelled', 'skipped'].includes(String(live.status))) return cancelledCard(row, live, view);
  if (row.type === 'visit_unassigned' || row.type === 'visit_cancelled') return backOnRouteCard(row, view);
  return onRouteCard(row, live, view, soonWhen);
}

/**
 * Re-read the visit cards among feed rows (each with `type`, `payload`,
 * `technician_id`, `created_at`) from their visits as they are now. Other
 * rows pass through untouched; order is kept. Two reads, whatever the count.
 */
async function refreshVisitCards(rows, conn = db) {
  const ids = [...new Set(rows
    .filter((row) => VISIT_CARD_TYPES.includes(row.type) && UUID_RE.test(String(row.payload?.visit_id || '')))
    .map((row) => String(row.payload.visit_id)))];
  if (!ids.length) return rows;
  const [visits, moves] = await Promise.all([
    conn('scheduled_services as s')
      .leftJoin('technicians as t', 't.id', 's.technician_id')
      .whereIn('s.id', ids)
      .select('s.id', 's.scheduled_date', 's.window_start', 's.window_end', 's.status', 's.technician_id',
        's.customer_pick_by', 's.cancelled_at', 's.created_at', 's.source_action', 's.source_estimate_id',
        's.self_booking_id', 't.name as holder_name'),
    // A move has a new day; the no-show sweep's rows (new_date NULL) are not moves.
    conn('reschedule_log')
      .distinctOn('scheduled_service_id')
      .whereIn('scheduled_service_id', ids)
      .whereNotNull('new_date')
      .orderBy([{ column: 'scheduled_service_id' }, { column: 'created_at', order: 'desc' }])
      .select('scheduled_service_id', 'initiated_by', 'created_at'),
  ]);
  const visitById = new Map(visits.map((visit) => [String(visit.id), visit]));
  const moveById = new Map(moves.map((move) => [String(move.scheduled_service_id), move]));
  return rows.map(({ visit_soon_when: soonWhen = null, ...row }) => {
    const id = String(row.payload?.visit_id || '');
    if (!VISIT_CARD_TYPES.includes(row.type) || !visitById.has(id)) return row;
    return liveCard(row, visitById.get(id), moveById.get(id) || null, soonWhen);
  });
}

module.exports = {
  namedDeviceRows, signedInDeviceRows, deviceMap, forDevice, onNamedDevice,
  // The per-visit ordering chain, shared with visit-prep-tech-alert.js so a
  // photo alert and a move/cancel notice for the same visit deliver in
  // commit order (one queue, not two).
  enqueueForVisit,
  recordTrackingNotice,
  // `checkCurrent(conn)`: the detector's still-overdue read, re-run at each
  // device's provider boundary so an arrival/completion/reassignment that
  // commits while the push is under way is never followed by a stale
  // tracking push.
  pushTrackingNotice,
  // Reused by no-show-detector.js so a tracking notice reads the same "who
  // / when" a visit_* card does, instead of a second date formatter.
  formatWhen,
  formatPromisedWindow,
  customerLabel,
  customerFullName,
  trackingPushBody,
  trackingPushUrl,
  GATE,
  KINDS,
  isEnabled: enabled,
  TYPE_BY_KIND,
  PUSH_TITLE_BY_KIND,
  notifyTechVisitChange,
  notifyAssignmentChange,
  notifyVisitRescheduled,
  notifyVisitCancelled,
  pushAutoDispatchSummary,
  beginAutoDispatchRun,
  flushBundledPushes,
  BUNDLE_QUIET_MS,
  BUNDLE_MAX_WAIT_MS,
  BUNDLE_GIVE_UP_MS,
  BUNDLE_CLAIM_LEASE_MS,
  // The feeds' read-time view of open cards (routes/tech-notifications.js).
  VISIT_CARD_TYPES,
  hiddenVisitCardSql,
  staleVisitCardSql,
  rankedVisitCards,
  refreshVisitCards,
  _test: { visitAlertKind, setCurrentAutoDispatchRun: (id) => { currentAutoDispatchRun = id; }, formatWhen, composeCard, describeActor, visitQueues, pushStillCurrent, newerCardExists, liveCard, moverText, pushDetail, partsFromVisit, fitBody, BODY_BYTE_BUDGET },
};
