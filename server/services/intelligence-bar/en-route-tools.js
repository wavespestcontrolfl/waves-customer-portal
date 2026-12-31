/**
 * Intelligence Bar — mark a visit En route
 * server/services/intelligence-bar/en-route-tools.js
 *
 * Owner ruling 2026-12-24 (bar access to field work, office logins). mark_en_route runs the Schedule page's own En route
 * handler in process (PUT /admin/schedule/:id/status, admin-schedule.js markEnRouteFromBar), so the status, the live
 * tracker, the technician's board and the customer's on-the-way message are the page's own.
 *
 * It messages the customer, so it is always a confirm card (write-gates.js two-step), admin only, never owner-direct,
 * platform path only, dark behind GATE_IB_EN_ROUTE. Narrower than the page: today's visits only.
 *
 *   unconfirmed -> a PREVIEW: nothing is written or sent. `_version` pins the visit, the technician and the message setting.
 *   confirmed   -> re-derives the preview, refuses with preview_changed on any drift, then runs the handler once. The answer
 *                  uses the sender's own outcome for the message and reads every visit at the stop back.
 */
const db = require('../../models/db');
const logger = require('../logger');
const { UUID_RE } = require('./task-context');
const { dateOnlyString } = require('../../utils/date-only');
const { etDateString } = require('../../utils/datetime-et');

const EN_ROUTE_TOOLS = [
  {
    name: 'mark_en_route',
    description: `Mark ONE of today's visits En route: the Schedule page's En route button. IT MESSAGES THE CUSTOMER that their technician is on the way, with a live tracking link. The first call returns a PREVIEW and sends nothing; the operator approves on the confirmation card.
Find the visit first and pass its appointment_id. If the customer has more than one visit today, ask which. Never pick one.
Effects: the visit shows En route on the board and the customer's tracker, and other visits at the same stop move with it.
Refused: a visit on another day, one already en route, on site or finished, one on hold, and one waiting on an address check.
When the operator says that THEY are on the way ("I'm on my way to Dana", "heading to my next stop"), look up their own route first. Their next stop is the next visit of today that is not on site or finished.
Use for: "I'm on my way to the Smiths", "mark Dana en route", "Jose is heading to the Smith house", "tell her he's on the way".`,
    input_schema: {
      type: 'object',
      properties: { appointment_id: { type: 'string', format: 'uuid', description: "The visit's id, from a schedule lookup" } },
      required: ['appointment_id'],
    },
    _sideEffects: true,
  },
];

const refusal = (error, code, extra = {}) => ({ error, code, ...extra });
const nameOf = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ') || 'the customer';
const streetOf = (row) => row.service_address_line1 || row.address_line1 || null;
const OPEN_STATUSES = ['pending', 'confirmed', 'rescheduled'];

function loadVisit(id) {
  return db('scheduled_services as s').where('s.id', id)
    .leftJoin('customers as c', 's.customer_id', 'c.id')
    .leftJoin('technicians as t', 's.technician_id', 't.id')
    .first('s.id', 's.customer_id', 's.property_id', 's.technician_id', 's.visit_id', 's.status', 's.track_state', 's.scheduled_date', 's.window_start',
      's.service_type', 's.track_sms_sent_at', 's.service_address_line1', 'c.address_line1', 'c.first_name', 'c.last_name', 't.name as tech_name');
}

async function visitRefusal(visit) {
  if (!visit) return refusal('That visit was not found.', 'not_found');
  const day = dateOnlyString(visit.scheduled_date);
  if (day !== etDateString()) return refusal(`That visit is on ${day}, not today. Only today's visits can be marked En route.`, 'not_today');
  if (!OPEN_STATUSES.includes(visit.status) || visit.track_state !== 'scheduled') {
    return refusal(`That visit is already ${String(visit.status).replace(/_/g, ' ')}, so it can't be marked En route here.`, 'already_started');
  }
  if (await require('../street-level-hold').isStreetLevelHoldVisit(visit.id)) return refusal('The office must confirm the address for this visit first.', 'street_level_hold');
  if (await require('../visit-hold').isVisitHeld(visit.id)) return refusal('This visit is on hold at the customer’s request. Release the hold first.', 'visit_on_hold');
  return null;
}

// The customer's own answer to on-the-way messages (Settings), read as the sender reads it (twilio.js sendTechEnRoute).
async function messageSetting(visit) {
  if (visit.track_sms_sent_at && etDateString(new Date(visit.track_sms_sent_at)) === etDateString()) return 'already_sent';
  // A text already sent today covers this visit (one-text-per-day.js): the sender stands down, so nobody is told again.
  if (await require('../one-text-per-day').alreadyCovered(visit, 'en_route')) return 'already_sent';
  const prefs = await require('../twilio')._visitPrefsFor(visit.customer_id, visit.id, 'en_route');
  if (!prefs?.tech_en_route) return 'off';
  if (prefs.sms_enabled) return 'on';
  // Texts are off: the sender still reaches a customer who chose email or the app.
  const reminders = require('../appointment-reminders');
  const channels = await reminders.resolveChannelPrefsRow(visit.customer_id, prefs);
  return reminders.apptChannel(channels?.en_route_channel) === 'sms' ? 'off' : 'on';
}

// The other open visits linked with this one at the same home (same-driveway-siblings.js), or grouped with it, and whether the page moves each along (visit-groups.js fanOutLiveTransition):
// same technician and place, and not a booking still waiting for the office's approval.
async function sameStop(visit) {
  if (!visit.visit_id) return require('../same-driveway-siblings').linkedEnRouteSiblings(db, visit);
  const { isPendingOutboundReviewBooking } = require('../call-booking-source-actions');
  const rows = await db('scheduled_services').where({ visit_id: visit.visit_id }).whereNot('id', visit.id).whereIn('status', OPEN_STATUSES).orderBy('id')
    .select('id', 'service_type', 'status', 'source_action', 'customer_confirmed', 'technician_id', 'customer_id', 'property_id', 'scheduled_date');
  const same = (row) => ['technician_id', 'customer_id', 'property_id'].every((key) => String(row[key] || '') === String(visit[key] || ''))
    && dateOnlyString(row.scheduled_date) === dateOnlyString(visit.scheduled_date);
  return rows.map((row) => ({ id: row.id, service: row.service_type, moves: same(row) && !isPendingOutboundReviewBooking(row) }));
}

// The page asks before driving off from another customer's visit still marked On site.
async function openStopElsewhere(visit) {
  if (!visit.technician_id) return null;
  const rows = await db('scheduled_services as s').where({ 's.technician_id': visit.technician_id, 's.status': 'on_site', 's.scheduled_date': dateOnlyString(visit.scheduled_date) })
    .leftJoin('customers as c', 's.customer_id', 'c.id').orderBy('s.id').select('s.id', 's.customer_id', 's.property_id', 'c.first_name', 'c.last_name');
  const other = rows.find((row) => row.customer_id !== visit.customer_id || row.property_id !== visit.property_id);
  return other ? { id: other.id, customer: nameOf(other) } : null;
}

// The page's one-time app introduction email, sent on a new recurring customer's first En route when its own switch is on.
async function sendsAppIntro(visit) {
  const intro = require('../recurring-app-intro-email');
  return intro.isEnabled() && (await intro.appIntroEligibility(visit)).eligible === true;
}

async function buildPlan(input) {
  const id = String(input.appointment_id || '').trim();
  if (!UUID_RE.test(id)) return refusal('Find the visit first, then pass its appointment_id.', 'invalid_input');
  const visit = await loadVisit(id);
  const refused = await visitRefusal(visit);
  if (refused) return refused;
  const [message, stop, open, intro] = await Promise.all([messageSetting(visit), sameStop(visit), openStopElsewhere(visit), sendsAppIntro(visit)]);
  return {
    preview: true,
    tool: 'mark_en_route',
    appointment_id: visit.id,
    customer_name: nameOf(visit),
    service: visit.service_type,
    street: streetOf(visit),
    technician: visit.tech_name || null,
    starts: visit.window_start ? String(visit.window_start).slice(0, 5) : null,
    message,
    also_at_this_stop: stop.filter((row) => row.moves).map((row) => row.service),
    stays_behind: stop.filter((row) => !row.moves).map((row) => row.service),
    still_on_site: open?.customer || null,
    app_intro_email: intro,
    _version: { id: visit.id, customer: visit.customer_id, technician: visit.technician_id || null, visit: visit.visit_id || null, status: visit.status, day: dateOnlyString(visit.scheduled_date), start: visit.window_start || null, service: visit.service_type, street: streetOf(visit), message, stop: stop.map((row) => [row.id, row.moves]), open: open?.id || null, intro },
    note: 'PREVIEW ONLY: nothing was changed and nothing was sent.',
  };
}

const MESSAGE_LINES = {
  on: (p) => `Tells ${p.customer_name} now that ${p.technician || 'their Waves technician'} is on the way, with a live tracking link. It can’t be unsent.`,
  off: (p) => `${p.customer_name} has on-the-way messages turned off, so the usual message won’t go to them.`,
  already_sent: (p) => `${p.customer_name} already got today’s on-the-way message, so it isn’t sent again.`,
};

function cardLines(preview) {
  if (preview?.preview !== true) return [];
  const lines = [
    ['comms', MESSAGE_LINES[preview.message](preview)],
    ['comms', preview.app_intro_email && 'This is their first visit: they may also get the one-time email introducing the app.'],
    ['operational', `Marks today’s ${preview.service || 'visit'} for ${preview.customer_name} En route${preview.starts ? ` (starts ${preview.starts})` : ''}.`],
    ['operational', preview.technician ? `Technician: ${preview.technician}` : 'No technician is assigned to this visit.'],
    ['operational', preview.also_at_this_stop.length > 0 && `Also marks the other visits at this stop: ${preview.also_at_this_stop.join(', ')}`],
    ['operational', preview.stays_behind.length > 0 && `Not moved, needs its own approval or assignment first: ${preview.stays_behind.join(', ')}`],
    ['operational', preview.still_on_site && `${preview.still_on_site} is still marked On site for this technician and not closed yet.`],
  ];
  return lines.filter(([, text]) => text).map(([kind, text]) => ({ kind, text }));
}

const MESSAGE_ALOUD = {
  on: (p) => `${p.customer_name} is told now that ${p.technician || 'their Waves technician'} is on the way.`,
  off: (p) => `${p.customer_name} has these messages turned off and is not told.`,
  already_sent: (p) => `${p.customer_name} was told today already and is not told again.`,
};

/** The whole card for the ear, before two presses on the glasses confirm it (owner "Yes." 2026-12-28, "Don't have it
 * switched off."). Who and which street come first: a wrong one is a message to the wrong home. */
function cardAloud(preview) {
  return [`On the way to ${[preview.customer_name, preview.street].filter(Boolean).join(', ')}, ${preview.service || 'visit'}.`,
    MESSAGE_ALOUD[preview.message](preview),
    preview.app_intro_email && 'They may also get the email about the app.',
    !preview.technician && 'No technician is on this visit.',
    preview.also_at_this_stop.length > 0 && `Also for ${preview.also_at_this_stop.join(' and ')}.`,
    preview.stays_behind.length > 0 && `Not for ${preview.stays_behind.join(' and ')}.`,
    preview.still_on_site && `${preview.still_on_site} is still marked on site.`,
    'Press twice to confirm.'].filter(Boolean).join(' ');
}

const movingIds = (plan) => plan._version.stop.filter(([, moves]) => moves).map(([id]) => id);

// The visits the card said would move along but that did not.
async function leftBehind(plan) {
  const ids = movingIds(plan);
  if (!ids.length) return [];
  const rows = await db('scheduled_services').whereIn('id', ids).orderBy('id').select('id', 'service_type', 'status');
  return rows.filter((row) => row.status !== 'en_route').map((row) => row.service_type);
}

// messageOutcome is the sender's own (track-transitions.js smsOutcome). track_sms_sent_at is no proof: a stop is stamped even
// when the customer's settings stopped the message.
function messageResult(plan, visit, messageOutcome) {
  if (visit.track_state !== 'en_route') return { message_sent: false, warning: 'The live tracker did not start and the customer was not told. Tell them yourself.' };
  if (messageOutcome === 'sent') return { message_sent: true, note: `Marked En route, and ${plan.customer_name} was told.` };
  if (plan.message !== 'on') return { message_sent: false, note: `Marked En route. ${MESSAGE_LINES[plan.message](plan)}` };
  return messageOutcome === 'suppressed'
    ? { message_sent: false, warning: `${plan.customer_name} was not told: their settings or contact details stopped the message.` }
    : { message_sent: false, warning: `The message to ${plan.customer_name} is not confirmed as sent. Check their messages.` };
}

// The handler answers success before it knows about the message or the rest of the stop.
async function readBack(plan, messageOutcome) {
  const visit = await loadVisit(plan.appointment_id);
  if (visit?.status !== 'en_route') return { failed: true, code: 'not_marked', error: 'The visit was not marked En route.' };
  const message = messageResult(plan, visit, messageOutcome);
  const behind = await leftBehind(plan);
  const warning = [message.warning && `Marked En route, but: ${message.warning}`, behind.length > 0 && `Not moved with it: ${behind.join(', ')}.`].filter(Boolean).join(' ');
  // `said` and `aloud` are for the glasses (glasses-commands.js confirm): `aloud` = it went through, but he has to look.
  return { success: true, appointment_id: visit.id, customer_name: plan.customer_name, ...message, ...(warning ? { warning, aloud: warning }
    : { said: message.message_sent ? `Done. ${plan.customer_name} was told.` : 'Done. No message went out.' }) };
}

// The approved visit by column, which the handler compares again under the visit's row lock (admin-schedule.js lockApprovedVisit).
const approvedVisit = (v) => ({ customer_id: v.customer, technician_id: v.technician, visit_id: v.visit, scheduled_date: v.day, window_start: v.start, service_type: v.service });

async function commit(input, actionContext) {
  const pinned = input._verified_en_route_version;
  if (!pinned) return refusal('Use the confirmation card to approve this.', 'approval_required');
  const plan = await buildPlan(input);
  if (plan.error) return refusal(`Nothing was changed: ${plan.error}`, plan.code, { preview_changed: true });
  if (JSON.stringify(plan._version) !== JSON.stringify(pinned)) {
    return refusal('The visit changed after the card was shown, so nothing was changed or sent. Ask again for a fresh card.', 'preview_changed', { preview_changed: true });
  }
  let messageOutcome = null;
  try {
    const result = await require('../../routes/admin-schedule').markEnRouteFromBar({ visitId: plan.appointment_id, actor: actionContext.technicianId || null, approved: approvedVisit(plan._version), approvedSiblingIds: movingIds(plan) });
    if (result.status !== 200) return { failed: true, code: 'not_marked', error: `Nothing was changed: ${result.json?.error || 'the visit could not be marked En route'}` };
    messageOutcome = result.messageOutcome;
  } catch (err) {
    logger.error(`[intelligence-bar:en-route] handler threw (${err.code || err.name || 'error'})`);
  }
  return readBack(plan, messageOutcome).catch(() => ({ outcome_unknown: true, code: 'execution_interrupted', error: 'The visit may or may not be marked En route, and the customer may have been told. Check the schedule before trying again.' }));
}

async function executeEnRouteTool(toolName, input = {}, actionContext = {}) {
  if (toolName !== 'mark_en_route') return { error: `Unknown tool: ${toolName}` };
  if (actionContext?.isAdmin === false || (input.confirmed === true && actionContext?.isAdmin !== true)) return refusal('Marking a visit En route from the bar needs an office login.', 'permission_denied');
  if (!require('../../config/feature-gates').ibEnRouteLive()) return refusal('Marking visits En route from the bar is switched off.', 'gate_off');
  try {
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    return input.confirmed === true ? await commit(input, actionContext) : await buildPlan(input);
  } catch (err) {
    logger.error(`[intelligence-bar:en-route] failed (${err.code || err.name || 'error'})`);
    return input.confirmed === true
      ? { failed: true, code: 'en_route_failed', error: 'The visit could not be checked, so nothing was changed.' }
      : { error: 'Could not prepare this. Try again.' };
  }
}

module.exports = { EN_ROUTE_TOOLS, executeEnRouteTool, cardLines, cardAloud };
