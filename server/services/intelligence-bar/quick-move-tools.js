/**
 * Intelligence Bar — Quick Move one of today's visits
 * server/services/intelligence-bar/quick-move-tools.js
 *
 * `quick_move` (owner 2026-12-21, build 3 PR 3A: "qwuick move ... all actions should be avaialble") is the
 * Dispatch board's Quick Move sheet (client/src/components/schedule/RainOutSheet.jsx) as one bar action, for
 * ONE visit on today's route:
 *
 *   no time named → a refusal that lists up to 3 of the sheet's own open times (GET /:id/rain-out-options),
 *                   so the bar asks which one with its choice buttons. Nothing is proposed.
 *   time named    → a PREVIEW that changes nothing: who (first name, last initial), the address, the old and
 *                   new day and time, the technician, each overlap and shift-hours line the sheet shows (the
 *                   sheet's own check, RainOut.checkTarget), the later plan visits that move too (the
 *                   rebooker's own read-only plan preview), and whether a text goes out, with its words
 *                   (RainOut.previewMovedSms, the sheet's own text preview). `_version` hashes all of it.
 *   confirmed     → re-plans and refuses on any difference from the card (`_verified_quick_move_version`),
 *                   then runs the sheet's own commit handler ONCE, in process (admin-dispatch quickMoveReply
 *                   'commit' = POST /:id/rain-out as the office, scope 'job'). That handler owns every check,
 *                   the move, the text and the reminders; this module adds no writer.
 *
 * Text: OFF unless the operator asks for one in that message (notify_customer true). The sheet starts with
 * its text on, but every other bar move is silent and a spoken command must never text by surprise, so the
 * commit always sends notifyCustomer explicitly (the route treats a missing value as "text").
 * Left out on purpose: "rest of the route" (moves and texts every later stop), "let the customer pick a day",
 * the Custom reason (free text to the customer) and the no-show reason (it counts toward the missed-visit
 * outreach). Those stay on the sheet.
 *
 * Dark behind GATE_IB_QUICK_MOVE (ibQuickMoveLive, strict 'true'). Admin only, always a card, never owner-direct.
 */
const crypto = require('crypto');
const db = require('../../models/db');
const logger = require('../logger');
const { ibQuickMoveLive } = require('../../config/feature-gates');
const { etDateString, validScheduleDate, sameDayWindowElapsed, deriveWindowEnd, dateOnlyString } = require('../../utils/datetime-et');

const MAX_OPEN_TIMES = 3;
const REASONS = {
  weather_rain: 'Rain', weather_lightning: 'Thunderstorms & lightning', weather_flood: 'Flooding / flood watch',
  weather_tropical: 'Tropical storm', weather_hurricane: 'Hurricane', weather_wind: 'High winds', weather_heat: 'Extreme heat',
  running_late: 'Running late', equipment_issue: 'Equipment issue', tech_emergency: 'Tech emergency',
  tech_sick: 'Tech sick', tech_injury: 'Tech injury', gate_locked: 'Gate locked',
};
const NO_TEXT_LINE = 'No text to the customer.';
const UNKNOWN = {
  outcome_unknown: true,
  code: 'execution_interrupted',
  error: 'The Quick Move was interrupted, so it is not known whether the visit moved or a text went out. Check the visit on the Dispatch board before trying again.',
};

const QUICK_MOVE_TOOL = {
  name: 'quick_move',
  description: `Quick Move ONE visit on today's route to a new time today or another day, the way the Dispatch board's Quick Move sheet does it (its open times, its overlap check, its customer text). Use when the operator says "quick move", "push her to 3", "bump this stop to tomorrow at 10", "rain here, move this one", or a technician is running late. Today's visits only; one visit per call.
Leave time out to get up to ${MAX_OPEN_TIMES} of the sheet's open times, then ask which one with offer_choices (each choice is the time's label). With a time, the first call is a preview and changes nothing; it shows the old and new day and time, every overlap, the later plan visits that shift too, and whether a text goes out with its exact words.
notify_customer: false unless the operator asks in this message to text the customer. Never assume a text.
reason is required: rain or another weather reason, running late, equipment, a technician emergency, sickness or injury, or a locked gate. If none was given, ask.`,
  input_schema: {
    type: 'object',
    properties: {
      appointment_id: { type: 'string', format: 'uuid', description: 'scheduled_services.id of the visit on today\'s route' },
      reason: { type: 'string', enum: Object.keys(REASONS), description: 'Why it moves (the Quick Move sheet\'s reasons)' },
      new_date: { type: 'string', format: 'date', description: 'Optional YYYY-MM-DD. Leave out for a time later today.' },
      time: { type: 'string', description: 'Optional start on the hour, like "3:00 PM" or "15:00". Leave out to get the open times.' },
      notify_customer: { type: 'boolean', description: 'Default false. True only when the operator asks to text the customer.' },
    },
    required: ['appointment_id', 'reason'],
    additionalProperties: false,
  },
};

const QUICK_MOVE_TOOLS = [QUICK_MOVE_TOOL];

const refuse = (error, code, extra = {}) => ({ error: `${error} Nothing was moved.`, ...(code ? { code } : {}), ...extra });
const tools = () => require('./tools');
const dispatch = () => require('../../routes/admin-dispatch');
const RainOut = () => require('../rain-out');
const hashOf = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hhmm = (v) => (v ? String(v).slice(0, 5) : null);
const plusHour = (start) => deriveWindowEnd(start, 60);

function privateName(row) {
  const first = String(row.first_name || '').trim();
  const last = String(row.last_name || '').trim();
  return [first, last ? `${last[0].toUpperCase()}.` : ''].filter(Boolean).join(' ') || 'the customer';
}

function slotLabel(date, start, end) {
  const [y, m, d] = String(date).split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
  const from = tools().clockLabel(start);
  const to = end ? tools().clockLabel(end) : null;
  return `${day}${from ? `, ${from}${to ? ` to ${to}` : ''}` : ', no set time'}`;
}

// The visit, its customer and technician: what the card names. Reads only.
async function loadVisit(id) {
  return db('scheduled_services')
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .leftJoin('technicians', 'scheduled_services.technician_id', 'technicians.id')
    .where('scheduled_services.id', id)
    .first(
      'scheduled_services.id', 'scheduled_services.status', 'scheduled_services.scheduled_date', 'scheduled_services.window_start',
      'scheduled_services.window_end', 'scheduled_services.technician_id', 'scheduled_services.service_type',
      'scheduled_services.is_recurring', 'scheduled_services.recurring_pattern', 'scheduled_services.date_exception',
      'scheduled_services.date_exception_cadence_date', 'scheduled_services.visit_id',
      'scheduled_services.service_address_line1', 'scheduled_services.service_address_city',
      'customers.first_name', 'customers.last_name', 'customers.address_line1', 'customers.city', 'technicians.name as technician_name',
    );
}

const addressOf = (v) => [v.service_address_line1 || v.address_line1, v.service_address_city || v.city].filter(Boolean).join(', ') || null;

// The sheet's overlap line for each conflict (RainOutSheet conflictLabel): who, when, what.
function conflictLine(c) {
  const who = c.isRouteSelfCollision ? 'another stop on this route landing at the same time'
    : (c.customerName || (c.isHold ? 'an estimate-slot hold' : 'another appointment'));
  const start = tools().clockLabel(c.windowStart);
  const end = tools().clockLabel(c.windowEnd);
  const when = start ? `, ${start}${end ? `-${end}` : ''}` : '';
  const what = c.serviceType ? ` (${String(c.serviceType).toLowerCase()})` : '';
  return `This time overlaps ${who}${when}${what}`;
}

// The sheet's open times, in its order (later today, then the route-checked days): up to MAX_OPEN_TIMES.
function openTimes(options, dateStr) {
  return [...(options.sameDay || []), ...(options.days || [])]
    .filter((o) => o?.date && o.window?.start && (!dateStr || o.date === dateStr))
    .slice(0, MAX_OPEN_TIMES)
    .map((o) => ({
      label: slotLabel(o.date, o.window.start, o.window.end), date: o.date, time: tools().clockLabel(o.window.start),
      ...(Array.isArray(o.conflicts) && o.conflicts.length ? { overlaps: o.conflicts.map(conflictLine) } : {}),
    }));
}

// The later plan visits a day move shifts with this one (rain-out commit's collective anchoring), from the
// rebooker's read-only preview; null when the move shifts no series. A plan the card cannot fully show refuses.
async function seriesPlan(visit, target) {
  const from = dateOnlyString(visit.scheduled_date);
  const moves = process.env.GATE_COLLECTIVE_SERIES_ANCHOR === 'true' && !!visit.is_recurring
    && require('../lawn-rounds').datesMoveSeries(visit, from, target.date);
  if (!moves) return { plan: null };
  return require('./series-move').planSeriesMove({ appointmentId: visit.id, newDate: target.date, window: target.window });
}

// Steps 1-3: the visit, the reason, and the sheet's own options read (its refusals in its words).
async function readVisitAndOptions(c) {
  if (!ibQuickMoveLive()) return refuse('Quick Move from the bar is not switched on yet (GATE_IB_QUICK_MOVE).', 'quick_move_not_enabled');
  if (!REASONS[c.input.reason]) return refuse(`Pick a reason: ${Object.values(REASONS).join(', ')}.`, 'reason_required');
  c.visit = await loadVisit(c.id);
  if (!c.visit) return refuse('No visit with that id.', 'not_found');
  const reply = await dispatch().quickMoveReply('options', { serviceId: c.id, query: { reasonCode: c.input.reason }, actorTechnicianId: c.actorId });
  if (reply.status !== 200) return refuse(reply.json?.error || `Quick Move refused (${reply.status}).`, reply.json?.code || 'quick_move_refused');
  c.options = reply.json;
  // The sheet offers the non-weather reasons only while its options say so (GATE_QUICKMOVE_EXTRA_REASONS); the commit refuses the same way.
  if (!c.input.reason.startsWith('weather_') && c.options.extraReasonsEnabled !== true) {
    return refuse(`The Quick Move sheet does not offer "${REASONS[c.input.reason]}" right now. Pick a weather reason.`, 'bad_reason');
  }
  return null;
}

// Step 4: the target the operator named, or the open times to ask from.
function readTarget(c) {
  const dateStr = c.input.new_date == null ? etDateString() : validScheduleDate(c.input.new_date);
  if (!dateStr) return refuse(`new_date must be a valid YYYY-MM-DD date that is not in the past (got "${c.input.new_date}").`, 'invalid_date');
  if (c.input.time == null || String(c.input.time).trim() === '') return askForTime(c, dateStr);
  return readTime(c, dateStr);
}

// No time named: the sheet's open times to ask from (never a card).
function askForTime(c, dateStr) {
  const times = openTimes(c.options, c.input.new_date == null ? null : dateStr);
  if (!times.length) return refuse('The Quick Move sheet has no open time for that. Name a time.', 'time_required', { open_times: [] });
  return refuse('Which time? Ask with offer_choices, one button per open time label.', 'time_required', { open_times: times });
}

// A named time: on the hour, not past, not the visit's own slot. Books the sheet's one-hour block.
function readTime(c, dateStr) {
  const win = tools().parseTimeWindowStart(c.input.time);
  if (win.error || !win.start || /^(morning|afternoon)$/i.test(String(c.input.time).trim())) {
    return refuse(win.error || 'Name a start time on the hour, like "3:00 PM".', win.code || 'invalid_time');
  }
  const end = plusHour(win.start);
  if (!end) return refuse('That time would cross midnight. Pick an earlier start.', 'invalid_time');
  if (sameDayWindowElapsed(dateStr, win.start)) return refuse('That time has already passed today. Pick a later time.', 'window_elapsed');
  if (dateStr === dateOnlyString(c.visit.scheduled_date) && win.start === hhmm(c.visit.window_start)) {
    return refuse('The visit is already at that time.', 'same_slot');
  }
  c.target = { date: dateStr, window: { start: win.start, end } };
  return null;
}

// Step 5: the sheet's own check of the target, the later visits, and the text.
async function readEffects(c) {
  const check = await RainOut().checkTarget({
    serviceId: c.id, target: c.target, reasonCode: c.input.reason, caller: { isAdmin: true, technicianId: c.actorId },
  });
  if (!check.ok) return refuse(`The Quick Move check refused that time (${check.reason}).`, check.reason);
  c.conflicts = (check.conflicts || []).map(conflictLine);
  c.shiftWarning = check.shiftWarning ? `${check.shiftWarning} Shift hours alone do not block this move.` : null;
  const series = await seriesPlan(c.visit, c.target);
  if (series.refusal) return refuse(String(series.refusal.error || '').replace(/ Nothing was (proposed|moved)\.?$/, ''), series.refusal.code || 'plan_move_unsupported');
  c.series = series.plan;
  c.sms = null;
  if (c.notify) {
    if (!c.options.service?.hasPhone) return refuse('This customer has no phone number on file, so no text can go. Ask again without a text.', 'no_phone');
    const sms = await RainOut().previewMovedSms({ serviceId: c.id, reasonCode: c.input.reason, customMessage: null, target: c.target });
    if (!sms.ok || !sms.previewBody) return refuse(`The customer's text could not be prepared (${sms.reason || 'no body'}). Ask again without a text.`, sms.reason || 'text_unavailable');
    c.sms = sms.previewBody;
  }
  return null;
}

async function firstRefusal(c) {
  return (await readVisitAndOptions(c)) || readTarget(c) || (await readEffects(c));
}

// Everything the card judged, hashed into its _version. Confirm re-plans and refuses on any difference.
function pinsFor(c) {
  const v = c.visit;
  return {
    visit: {
      id: String(v.id), status: v.status, date: dateOnlyString(v.scheduled_date), start: hhmm(v.window_start), end: hhmm(v.window_end),
      technician_id: v.technician_id ? String(v.technician_id) : null, visit_id: v.visit_id ? String(v.visit_id) : null,
    },
    reason: c.input.reason,
    target: c.target,
    conflicts: c.conflicts,
    shift_warning: c.shiftWarning,
    series: c.series ? require('./series-move').seriesPlanFingerprint(c.series) : null,
    notify: c.notify,
    sms: c.sms,
  };
}

function cardFor(c) {
  const v = c.visit;
  return {
    preview: true,
    quick_move: true,
    appointment_id: String(v.id),
    customer_name: privateName(v),
    address: addressOf(v),
    service: v.service_type || null,
    reason: REASONS[c.input.reason],
    old_slot: slotLabel(dateOnlyString(v.scheduled_date), v.window_start, v.window_end),
    new_slot: slotLabel(c.target.date, c.target.window.start, c.target.window.end),
    technician: v.technician_name || null,
    overlaps: c.conflicts,
    ...(c.shiftWarning ? { shift_warning: c.shiftWarning } : {}),
    ...(c.series ? { series_move: c.series } : {}),
    notify_customer: c.notify,
    notifies_customer: c.notify,
    customer_text: c.sms,
    _version: hashOf(pinsFor(c)),
    // The exact target the commit books (inside the hashed pins).
    _target: c.target,
  };
}

// The full card, the open times to ask from, or { error, code } the model relays. Reads only.
async function planQuickMove(input, actionContext = {}) {
  const c = {
    input, id: String(input.appointment_id || '').trim().toLowerCase(), notify: input.notify_customer === true,
    actorId: actionContext?.technicianId || null,
  };
  if (!c.id) return refuse('appointment_id is required.', 'invalid_input');
  return (await firstRefusal(c)) || cardFor(c);
}

// Card lines (authorization-contract.js reads these for the curated card).
function cardLines(preview) {
  const lines = [
    { kind: 'customer', text: `Quick Move for ${preview.customer_name}${preview.address ? ` at ${preview.address}` : ''}` },
    { kind: 'operational', text: `${preview.service || 'Visit'}: ${preview.old_slot} → ${preview.new_slot}` },
    { kind: 'operational', text: `Technician: ${preview.technician || 'none assigned'} (unchanged)` },
    { kind: 'operational', text: `Reason: ${preview.reason}` },
  ];
  for (const o of preview.overlaps || []) lines.push({ kind: 'operational', text: `⚠️ ${o}. The move still saves, as on the Quick Move sheet.` });
  if (preview.shift_warning) lines.push({ kind: 'operational', text: `⚠️ ${preview.shift_warning}` });
  if (preview.series_move) {
    for (const l of require('./series-move').seriesCardLines(preview.series_move)) {
      // The Quick Move texts per the line below, not per the plan move's own silent line.
      if (!/^No customer text is sent/.test(l.text)) lines.push({ kind: 'operational', text: l.text });
    }
    lines.push({ kind: 'operational', text: 'If the plan cannot shift as shown, only this visit moves and the office gets a schedule conflict card for the plan, as on the Quick Move sheet.' });
  }
  if (preview.notify_customer) {
    lines.push({ kind: 'comms', text: `Text to the customer: "${preview.customer_text}"` });
    lines.push({ kind: 'comms', text: 'The link in the text is made when it sends.' });
  } else {
    lines.push({ kind: 'comms', text: NO_TEXT_LINE });
  }
  return lines;
}

// What Confirm answers once the handler ran; a reply the bar cannot read is unknown, never done.
function movedResult(plan, json) {
  const first = Array.isArray(json?.results) ? json.results.find((r) => String(r.id) === plan.appointment_id) : null;
  if (!first) return UNKNOWN;
  if (!first.ok) return refuse(`The Quick Move did not move the visit (${first.error || first.reason || 'refused'}).`, first.error || 'not_moved');
  const warnings = movedWarnings(first, json);
  const texted = first.smsSent === true;
  logger.info(`[intelligence-bar:quick-move] ${plan.appointment_id}: moved, texted=${texted}`);
  const text = textOutcome(plan, first, texted);
  return {
    success: true,
    quick_move: true,
    appointment_id: plan.appointment_id,
    new_slot: plan.new_slot,
    customer_text: text.field,
    ...(warnings.length ? { warning: warnings.join(' ') } : {}),
    message: `Quick Move: ${plan.customer_name}'s visit is now ${plan.new_slot}. ${text.sentence}`,
  };
}

// The moved stop's overlap warnings and the sheet's repair items (a grouped stop that moved only partly).
function movedWarnings(first, json) {
  const own = Array.isArray(first.warnings) ? first.warnings : [];
  const attention = Array.isArray(json.needsAttention) ? json.needsAttention.map((n) => n.message || n.code) : [];
  return [...own, ...attention].filter(Boolean);
}

function textOutcome(plan, first, texted) {
  if (!plan.notify_customer) return { field: 'none, as asked', sentence: 'No text was sent.' };
  if (texted) return { field: 'sent', sentence: 'The text went out.' };
  return { field: `not sent (${first.smsReason || 'the sheet did not send it'})`, sentence: 'The text did not go out.' };
}

// The card's plan, re-derived — or the refusal when anything changed since the card.
async function verifiedPlan(input, actionContext) {
  const pinned = input._verified_quick_move_version;
  if (!pinned) return { refusal: { error: 'Use the confirmation card to approve this Quick Move. Nothing was moved.' } };
  const plan = await planQuickMove(input, actionContext);
  if (plan.error) return { refusal: { ...plan, preview_changed: true } };
  if (plan._version !== pinned) {
    return { refusal: { error: 'The visit, its time, an overlap, the plan or the text changed after the card was shown. Nothing was moved. Ask again for a fresh card.', preview_changed: true } };
  }
  return { plan };
}

function handlerRefusal(reply) {
  const json = reply.json || {};
  return refuse(`The Quick Move sheet refused the move (${json.error || reply.status}).`, json.code || json.error || 'quick_move_refused', { status: reply.status });
}

async function commit(input, actionContext) {
  const { plan, refusal } = await verifiedPlan(input, actionContext);
  if (refusal) return refusal;
  let reply;
  try {
    reply = await dispatch().quickMoveReply('commit', {
      serviceId: plan.appointment_id,
      actorTechnicianId: actionContext?.technicianId || null,
      // notifyCustomer is ALWAYS sent: the route reads a missing value as "text the customer".
      body: { reasonCode: input.reason, scope: 'job', target: plan._target, notifyCustomer: plan.notify_customer === true },
    });
  } catch (err) {
    logger.error(`[intelligence-bar:quick-move] commit interrupted for ${plan.appointment_id}: ${err?.code || err?.name || 'error'}`);
    return UNKNOWN;
  }
  if (reply.status !== 200) return handlerRefusal(reply);
  return movedResult(plan, reply.json);
}

async function executeQuickMoveTool(toolName, input = {}, actionContext = {}) {
  // Same rule as book_plan_visits: an explicit non-admin is refused (the action policy already limits the tool to admins).
  if (actionContext?.isAdmin === false) return { error: 'Quick Move is limited to admin accounts', code: 'permission_denied' };
  try {
    if (toolName !== 'quick_move') return { error: `Unknown tool: ${toolName}` };
    // Only /confirm-action sets confirmed (route-derived, never a model param).
    if (input.confirmed !== true) return await planQuickMove(input, actionContext);
    if (!ibQuickMoveLive()) return { error: 'Quick Move from the bar is turned off (GATE_IB_QUICK_MOVE). Nothing was moved.', code: 'gate_off' };
    return await commit(input, actionContext);
  } catch (err) {
    logger.error(`[intelligence-bar:quick-move] ${toolName} failed (${err.code || err.name || 'error'}): ${err.message}`);
    return input.confirmed === true ? UNKNOWN : { error: 'Could not prepare the Quick Move card' };
  }
}

module.exports = { QUICK_MOVE_TOOLS, executeQuickMoveTool, cardLines, quickMoveLive: ibQuickMoveLive, _private: { planQuickMove, REASONS } };
