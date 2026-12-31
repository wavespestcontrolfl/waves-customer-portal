/**
 * Tech rain-out flow — weather hits mid-route, the tech taps Rain Out,
 * picks where the visit (or the rest of today's route) goes, and the
 * customer gets a "we moved you" text.
 *
 * Design rule: the appointment NEVER goes unbooked. We move it first
 * (SmartRebooker.reschedule with allowLive — works from en_route /
 * on_site since PR #1555). The new slot is already booked, so the SMS
 * asks for nothing: if the time works the customer does nothing, and if
 * it doesn't they self-serve on the tokenized /reschedule/:token page —
 * the same link the 72h/24h reminders send. (The old reply-1/reply-2
 * flow is gone; replies to previously-sent texts still resolve via
 * reschedule-sms from their own reschedule_log rows.)
 *
 * Florida reality: storm cells roll in and roll back out, so the first
 * options offered are LATER TODAY (+2h / +4h), then SmartRebooker's
 * route-scored day options badged with NWS rain probabilities so the
 * tech doesn't reschedule into tomorrow's 65% thunderstorms.
 */

const Joi = require('joi');
const { NOT_A_ROUTE_STOP_STATUSES } = require('./stops-ahead');
const db = require('../models/db');
const logger = require('./logger');
const SmartRebooker = require('./rebooker');
const { quickMoveShiftsPlan } = require('./lawn-rounds');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { sendCustomerMessage } = require('./messaging/send-customer-message');
const { isRealProviderSend } = require('./sms-auto-send');
const { buildRescheduleLink, previewLink } = require('./reschedule-link');
const weatherForecast = require('./weather-forecast');
const { getDailyRainOutlook, getHourlyRainOutlook, forecastLinkForZip } = weatherForecast;
const { etParts, etDateString, deriveWindowEnd, dateOnlyString, addETDays } = require('../utils/datetime-et');
const { DAY_START_HOUR, DAY_END_HOUR } = require('./scheduling/find-time');
const { arrivalWindowRange, formatSmsTimeRange, ARRIVAL_WINDOW_MINUTES } = require('../utils/sms-time-format');

const QUICK_MOVE_ALERT_CATEGORIES = new Set(['flood_watch', 'heat_advisory', 'wind_advisory']);

const WEATHER_PHRASES = {
  weather_rain: 'rain',
  weather_lightning: 'thunderstorms and lightning',
  weather_flood: 'flood risk',
  weather_tropical: 'the tropical storm',
  weather_hurricane: 'the hurricane',
  weather_wind: 'high winds',
  weather_heat: 'extreme heat',
};

// Non-weather "Quick Move" reasons: the same move-first flow and SMS
// machinery, but the reason states the real operational cause and the copy
// makes no weather claims (no forecast fetch, no forecast link, no
// better-day/efficacy clauses).
// customer_noshow here is the SOFT path — visit rebooked + texted; the
// terminal no_show status flip (card-hold fee, invoice void, missed-you
// notice) stays on the appointment detail sheet. The rebooker's
// reschedule_log row (reason_code customer_noshow, customer_id) feeds the
// 2-in-90-days missed-appointment outreach counter automatically
// (workflows/missed-appointment.js counts rows by that reason code).
// All five are dark until the owner flips GATE_QUICKMOVE_EXTRA_REASONS:
// the chips are hidden in both sheets (options payload flag) and commit()
// rejects the codes, so the kill switch is a plain unset.
const EXTRA_REASON_LEADS = {
  running_late: "we're running behind today",
  equipment_issue: 'we had an equipment issue today',
  tech_emergency: 'your technician is unavailable today',
  tech_sick: 'your technician is unavailable today',
  tech_injury: 'your technician is unavailable today',
  customer_noshow: 'we missed you today',
  gate_locked: "we couldn't access your gate today",
};
const EXTRA_REASON_CLAUSES = {
  running_late: " because we're running behind today",
  equipment_issue: ' due to an equipment issue',
  tech_emergency: ' because your technician is unavailable today',
  tech_sick: ' because your technician is unavailable today',
  tech_injury: ' because your technician is unavailable today',
  customer_noshow: ' because we missed you today',
  gate_locked: " because we couldn't access your gate today",
};
// gate_locked reuses the reason_code vocabulary the reschedule_log schema
// and the admin Schedule page's manual-reschedule dropdown already carry —
// one code for "couldn't get in", whichever surface moved the visit.
// Like customer_noshow it is about THIS property only (route scope would
// text "your gate" to strangers), so commit() rejects route scope.
// Owner 2026-12-14 & 2026-12-15: guide customers to the Waves app instead of
// packing a second URL into the SMS (1 URL total, GSM-7 only).
const GATE_ACCESS_CLAUSE = ' Add your gate code in the Waves app.';
function extraReasonsEnabled() {
  return process.env.GATE_QUICKMOVE_EXTRA_REASONS === 'true';
}
function isExtraReason(reasonCode) {
  return Object.prototype.hasOwnProperty.call(EXTRA_REASON_LEADS, reasonCode);
}

// Custom reason (owner ask 2026-08-11, updated 2026-12-15): for a cause outside
// the preset list, the dispatcher's own words open the SMS and the templated
// move line + reschedule link close it. Single-stop only, hard-capped at 2
// segments. Leaving the box blank sends the plain move text with no opener.
const CUSTOM_REASON = 'custom';

// Public-safe Quick Move reason codes allowed in customer-facing API payloads
// and sms_log metadata. Internal employee-health reasons (`tech_sick`,
// `tech_injury`) project to `tech_emergency` before crossing any customer or
// SMS boundary; any unknown code fails closed to null.
const PUBLIC_MOVE_REASON_CODES = new Set([
  ...Object.keys(WEATHER_PHRASES),
  'running_late',
  'equipment_issue',
  'tech_emergency',
  'customer_noshow',
  'gate_locked',
  CUSTOM_REASON,
]);
const INTERNAL_TO_PUBLIC_REASON = {
  tech_sick: 'tech_emergency',
  tech_injury: 'tech_emergency',
};
function publicMoveReasonCode(rawReasonCode) {
  const normalized = String(rawReasonCode || '').trim().replace(/_series$/, '');
  const projected = INTERNAL_TO_PUBLIC_REASON[normalized] || normalized;
  return PUBLIC_MOVE_REASON_CODES.has(projected) ? projected : null;
}
const MOVED_TEMPLATE_KEY = 'rain_out_moved_v4';
const DAY_MOVED_TEMPLATE_KEY = 'rain_out_moved_day_v2';
const CUSTOM_TEMPLATE_KEY = 'rain_out_moved_custom_v2';
function customReasonEnabled() {
  return process.env.GATE_QUICKMOVE_CUSTOM_REASON === 'true';
}
function isValidReason(reasonCode) {
  return !!WEATHER_PHRASES[reasonCode]
    || (isExtraReason(reasonCode) && extraReasonsEnabled())
    || (reasonCode === CUSTOM_REASON && customReasonEnabled());
}

// Mirrors appointment-reminders.js ADMIN_PAREN_RE: strips only admin frequency/term
// suffixes like (Monthly) / (Every 30 Days) / (1-Year Term), preserving customer-facing
// service descriptions such as "WDO Inspection (Termite Letter)".
const ADMIN_PAREN_RE = /\s*\((?:[A-Z][a-z]+(?:-[A-Z][a-z]+)?|Every \d+ \w+|\d+-Year Term)\)/g;

// Catalog service label for Quick Move texts (owner 2026-11-01 & 2026-12-15):
// exact stored catalog casing with admin-only parentheticals stripped.
// Guards against bare appointment-reminders mocks that omit smsServiceLabelStored.
function formatQuickMoveServiceLabel(serviceType) {
  const reminders = require('./appointment-reminders');
  if (typeof reminders?.smsServiceLabelStored === 'function') {
    return reminders.smsServiceLabelStored(serviceType);
  }
  if (!serviceType) return 'service';
  const cleaned = String(serviceType)
    .replace(ADMIN_PAREN_RE, '')
    .replace(/\s+[—–]\s+[^&,]+?(?=\s+&\s+|,\s+|\s*$)/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || String(serviceType);
}

// Single link-clause helper across every concise Quick Move template so a
// missing URL never prints a dangling label (Fable 5.2 blocker #2).
// `dayLink`: the page that lists the whole day, in a text about several stops (aboutStops). It takes the place of the first
// stop's own link; when that stop cannot be changed online, the reminders' line for the same page follows the reply line.
function buildMoveLinkClause({ reasonCode, rescheduleUrl, dayOnly = false, dayLink = null } = {}) {
  const gateAccessClause = reasonCode === 'gate_locked' ? GATE_ACCESS_CLAUSE : '';
  if (rescheduleUrl) {
    return `${gateAccessClause} ${dayOnly ? 'Change day' : 'Change time'}: ${dayLink || rescheduleUrl}`;
  }
  const pageLine = ` ${require('./appointment-link').smsLineFor(dayLink)}`.trimEnd();
  return `${gateAccessClause} ${dayOnly ? 'Need another day? Reply here.' : 'Need another time? Reply here.'}${pageLine}`;
}

function customLinkClause(rescheduleUrl) {
  return buildMoveLinkClause({ reasonCode: CUSTOM_REASON, rescheduleUrl, dayOnly: false });
}

function formatCustomLead(customMessage) {
  const trimmed = String(customMessage == null ? '' : customMessage).trim();
  return trimmed ? `${trimmed}\n\n` : '';
}

// The custom rung's single render path — commit()'s pre-move segment check
// and sendMovedSms both call THIS, so the body the cap was checked against
// is the body that sends (same vars, same template row, same GSM
// normalization + portal scheme-strip inside renderSmsTemplate).
async function renderCustomMovedBody({ firstName, serviceType, date, window, customMessage, rescheduleUrl, serviceId, templateBody = null }) {
  const { REQUIRED_TEMPLATE_PLACEHOLDERS } = require('../routes/admin-sms-templates');
  return renderSmsTemplate(CUSTOM_TEMPLATE_KEY, {
    first_name: firstName || 'there',
    custom_lead: formatCustomLead(customMessage),
    service_type: formatQuickMoveServiceLabel(serviceType),
    new_option: customerArrivalOption(date, window),
    link_clause: customLinkClause(rescheduleUrl),
  }, {
    workflow: 'tech_rain_out',
    entity_type: 'scheduled_service',
    entity_id: serviceId,
  }, {
    noVariants: true,
    requiredVars: REQUIRED_TEMPLATE_PLACEHOLDERS[CUSTOM_TEMPLATE_KEY],
    ...(templateBody != null ? { templateBody } : {}),
  });
}

// Hard cap every Quick Move text is held to pre-move (owner requirement:
// 2 segments, never 3): the Custom rung's assembled body, and a preset
// reason's v3 body plus the dispatcher's appended note (owner ask
// 2026-09-07 — the note was the one path that could still bill a third
// segment). Encoding-aware: the counter reports UCS-2 budgets when any
// non-GSM char survives normalization.
const MOVED_SMS_MAX_SEGMENTS = 2;

// The dispatcher's note rides AFTER the templated copy on every preset
// rung — it decorates the notice, never replaces it. One composer so the
// pre-move cap counts the exact suffix the send appends.
function withTeamNote(body, note) {
  return note ? `${body}\n\nNote from our team: ${note}` : body;
}

// Segment math on the body AS IT SENDS: sendCustomerMessage strips the
// https:// scheme from links and GSM-normalizes smart punctuation before
// counting, so the cap must measure the same transform — a raw note's
// curly apostrophe would otherwise read as UCS-2 here (67-char segments)
// and reject a text that sends as GSM-7 in two (codex pre-push P1).
// Returns the counter's fields plus `sent`, the transformed body.
function measureAsSent(body) {
  const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
  const { normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
  const { countSegments } = require('./messaging/segment-counter');
  const sent = normalizeGsmPunctuation(stripSmsUrlScheme(body));
  return { sent, ...countSegments(sent) };
}

// Renders BOTH the linked and no-link variants of a Quick Move SMS through
// the SAME renderer, and reports the WORSE (larger) segment count of the
// two — a short-domain shortlink config, or a short legacy code, can make
// the linked clause SHORTER than the fixed no-link reply fallback, so "the
// no-link variant is always shorter" is not a safe assumption (codex round-3
// P2). commit() and previewMovedSms both call this ONE function so the
// sheet's advisory counter and the enforcer can never drift (codex round-4
// P2 on PR #5308: previewMovedSms measured only the linked body, so the
// sheet could green-light a boundary note that commit() then refused,
// after the dispatcher had already acted on "fits").
// `renderWithUrl(url)` is the caller's own render call shaped for its rung
// (Custom vs preset+note) — called once with the real/placeholder url and
// once with null. Returns { ok: false } if either render fails (caller
// decides the failure reason); otherwise both bodies plus each one's own
// measurement and `worst`, the measureAsSent() result for whichever body
// costs more — segment count first, then, on a tie, whichever actually
// used more of its last segment's capacity (codex round-5 P2: a bare
// segmentCount tie always kept the linked variant, so previewMovedSms's
// `remaining` could report the headroom of the variant with MORE room left,
// when a landed-state revocation is free to send the other one).
function usedCapacity(seg) {
  return seg.encoding === 'GSM_7' ? seg.gsmSlotCount : seg.sent.length;
}
async function measureWorstLinkVariant(renderWithUrl, url) {
  const withLinkBody = await renderWithUrl(url);
  if (!withLinkBody) return { ok: false };
  const noLinkBody = await renderWithUrl(null);
  if (!noLinkBody) return { ok: false };
  const withLinkSeg = measureAsSent(withLinkBody);
  const noLinkSeg = measureAsSent(noLinkBody);
  let worst = withLinkSeg;
  if (noLinkSeg.segmentCount > withLinkSeg.segmentCount) {
    worst = noLinkSeg;
  } else if (noLinkSeg.segmentCount === withLinkSeg.segmentCount
    && usedCapacity(noLinkSeg) > usedCapacity(withLinkSeg)) {
    worst = noLinkSeg;
  }
  return {
    ok: true, withLinkBody, noLinkBody, withLinkSeg, noLinkSeg, worst,
  };
}

// Concise moved-SMS single render path (rain_out_moved_v4) — sendMovedSms and
// commit()'s pre-move note cap both call THIS, so the body the cap measures
// matches the body that sends.
async function renderV3MovedBody({ firstName, serviceType, date, window, reasonClause, reasonCode, rescheduleUrl, serviceId, templateBody = null, dayText }) {
  const { REQUIRED_TEMPLATE_PLACEHOLDERS } = require('../routes/admin-sms-templates');
  return renderSmsTemplate(MOVED_TEMPLATE_KEY, {
    first_name: firstName || 'there',
    service_type: formatQuickMoveServiceLabel(serviceType),
    new_option: customerArrivalOption(date, window, dayText),
    reason_clause: reasonClause != null ? reasonClause : composeReasonClause({ reasonCode }),
    link_clause: buildMoveLinkClause({ reasonCode, rescheduleUrl, dayOnly: false, dayLink: dayText?.link }),
  }, { workflow: 'tech_rain_out', entity_type: 'scheduled_service', entity_id: serviceId }, {
    noVariants: true,
    requiredVars: REQUIRED_TEMPLATE_PLACEHOLDERS[MOVED_TEMPLATE_KEY],
    ...(templateBody != null ? { templateBody } : {}),
  });
}

// The Custom rung's row as it stands NOW — pinned onto prebuiltSms so the send
// renders from this snapshot and never re-reads the live row.
async function customTemplateSnapshot() {
  const row = await db('sms_templates').where({ template_key: CUSTOM_TEMPLATE_KEY }).first('body', 'is_active');
  if (!row) return { state: 'absent' };
  if (row.is_active === false || !row.body) return { state: 'disabled' };
  return { state: 'live', body: String(row.body) };
}

// The concise moved-SMS row (rain_out_moved_v4) as it stands NOW — the one
// observation both the pre-move cap and the send act on. Null = gate is dark.
async function v3TemplateSnapshot() {
  if (process.env.GATE_RAINOUT_MOVE_BANNER !== 'true') return null;
  const row = await db('sms_templates').where({ template_key: MOVED_TEMPLATE_KEY }).first('body', 'is_active');
  if (!row) return { state: 'absent' };
  if (row.is_active === false || !row.body) return { state: 'disabled' };
  return { state: 'live', body: String(row.body) };
}

// Pre-move body for a PRESET reason's notice + note, measured against the
// 2-segment cap using the longest possible arrival window label so a grouped
// stop's landed start can never grow past the measurement.
async function renderPresetMovedNotice({ service, reasonCode, target, note, rescheduleUrl, serviceId, templateBody }) {
  if (!templateBody) return null;
  const body = await renderV3MovedBody({
    firstName: service.first_name,
    serviceType: service.service_type,
    date: target.date,
    window: LONGEST_ARRIVAL_WINDOW,
    dayText: service.dayText,
    reasonClause: composeReasonClause({ reasonCode }),
    reasonCode,
    rescheduleUrl,
    serviceId,
    templateBody,
  });
  return body ? withTeamNote(body, note) : null;
}

// The reschedule URL a pre-move render measures — and the one the send
// then reuses (prebuiltSms.url). Built through the SAME link builder the
// send uses, so a grouped / frozen / dispatch-pending visit gets no link
// here either (a bare existing-code lookup skipped those refusals — codex
// pre-push P1), preferring the visit's EXISTING short code over a fresh
// mint: the sheet's counter estimated against the existing code, and a
// legacy 5-char code vs a fresh 10-char mint flips a boundary case
// (codex PR P2). Eligibility is judged on the row's LANDED state
// (assumeConfirmed): the rebooker confirms a dispatch-owned pending row
// as it moves it, so the post-move send WOULD build a link — measuring
// (and pinning) none here would text reply-only copy on a move with a
// note and a link on the same move without one (codex #4122 P2).
// A build FAILURE (not a refusal) throws: measuring "no link" and then
// sending one once the read recovers would grow the body past the
// measurement, so the caller fails the move closed (pre-push P1).
async function preMoveRescheduleUrl(serviceId, service) {
  const built = await buildRescheduleLink(serviceId, {
    customerId: service.cust_id || service.customer_id,
    reuseExisting: true,
    assumeConfirmed: true,
  });
  if (built.failed) throw new Error('reschedule link build failed');
  return built.url;
}

// A grouped stop's moved-SMS quotes the STOP's landed arrival start (the
// earliest member start after the move — visit-groups' visitStart), which
// is only known once the move lands. The customer label's length varies
// by at most two characters with the start (`1:00 PM - 3:00 PM` vs
// `10:00 AM - 12:00 PM`), so the pre-move cap measures EVERY stop at the
// LONGEST label any start can produce, never the tapped member's slot
// (codex pre-push P1) — every stop, not only one the service snapshot
// shows grouped, because a stop grouped between that snapshot and the
// move would otherwise be measured two slots short (codex #4122 r4 P2).
const LONGEST_ARRIVAL_WINDOW = { start: '10:00', end: null };

// Send-layer blockers the note guards can't see because they live in the
// TEMPLATE's static text (a broken-render marker like 'Invalid Date'): discovering them AFTER the move strands a moved visit with
// no SMS, so commit() runs the send layer's own checks on the assembled
// body pre-move (codex r9 P2).
function customBodySendBlocked(body) {
  const { validateOutbound } = require('./sms-guard');
  return !validateOutbound(body).ok;
}

/**
 * Server-side counter for the sheet's message box: renders the body
 * commit() would measure — the Custom rung's exact body, or a preset
 * reason's v3 notice with the note appended (renderPresetMovedNotice) —
 * through the same template row (base, noVariants), same
 * existing-short-code link selection, same renderer normalizations — and
 * returns the 2-segment math. The client keeps NO render mirrors (codex r9
 * P1: reimplementing gsm-normalize/segment-counter/sms-time-format/
 * substitution client-side meant any server-side change could silently
 * desync the advisory counter). Advisory + read-only: never mints a short
 * code, never moves anything; commit() re-renders and enforces. A preset
 * reason whose rung is uncapped (v3 gate dark) answers `uncapped` so the
 * sheet shows no counter rather than a wrong one.
 */
// The one text about several stops of a customer's day (customer-day-move.js) names their number and the first arrival, and
// links the page that lists them. That link rides on the visit's own record as `dayText`, never on the target: a request
// fills the target in. `dayText`: { ids: the stops the text stands for, link }; left out, the text is only measured.
function aboutStops(service, stops, dayText) {
  if (!(stops > 1)) return service;
  return { ...service, service_type: require('./service-phrase').countedServices(stops), dayText: dayText || { link: previewLink() } };
}

// Is the moved text the one that carries that number and that link? The older texts behind it (gate off, no row) have no place
// for the link, and either may be edited out of a text.
async function movedTextLinksDay() {
  const snap = await v3TemplateSnapshot();
  if (!snap || snap.state === 'absent') return false;
  const dayRow = await db('sms_templates').where({ template_key: DAY_MOVED_TEMPLATE_KEY }).first('body');
  return [snap.body, dayRow?.body].filter(Boolean).every((body) => ['{service_type}', '{link_clause}'].every((part) => body.includes(part)));
}

// `stops`: how many stops that one text would be about.
async function previewMovedSms({ serviceId, reasonCode, customMessage, target, stops }) {
  const isCustom = reasonCode === CUSTOM_REASON;
  if (!isValidReason(reasonCode)) return { ok: false, reason: 'bad_reason' };
  const loaded = await loadServiceWithCustomer(serviceId);
  if (!loaded) return { ok: false, reason: 'not_found' };
  if (!target?.date || !target.window?.start) return { ok: false, reason: 'bad_target' };
  // Count the message the commit path embeds: sanitizeCustomerNote
  // collapses whitespace runs, and a blank Custom box falls back to
  // CUSTOM_DEFAULT_MESSAGE exactly like commit() does — the counter must
  // measure the body that would actually send. The full guard suite stays
  // at commit — the preview only answers "how long".
  const message = String(customMessage == null ? '' : customMessage).replace(/\s+/g, ' ').trim();
  // The link the way commit() will build it — same eligibility checks
  // (a grouped / frozen / dispatch-pending visit gets NO link, so the
  // counter must not measure one — codex pre-push P1), same existing-code
  // preference — but read-only: a fresh-code-length placeholder where a
  // mint would happen.
  const built = await buildRescheduleLink(serviceId, {
    customerId: loaded.cust_id || loaded.customer_id,
    reuseExisting: true,
    previewOnly: true,
    assumeConfirmed: true,
  });
  // A read FAILURE is not "no link": measuring a link-less body would hand
  // the counter ~40 slots of headroom commit() will not honour — it refuses
  // the move on the same condition (preMoveRescheduleUrl), so the counter
  // hides rather than lies, exactly as the snapshot read below does.
  if (built.failed) return { ok: false, reason: 'note_cap_unavailable' };
  const service = aboutStops(loaded, stops);
  const effectiveTarget = bookedTarget(loaded, target, dateOnlyString(loaded.scheduled_date));
  const { url } = built;
  const dayOnlyPreview = await previewDayOnlyNotice({
    isCustom, message, service, reasonCode, target: effectiveTarget, url, serviceId,
  });
  if (dayOnlyPreview) return dayOnlyPreview;
  let templateBody = null;
  if (!isCustom) {
    try {
      const snap = await v3TemplateSnapshot();
      templateBody = snap?.state === 'live' ? snap.body : null;
    } catch (err) {
      logger.warn(`[rain-out] v3 template snapshot read failed for preview ${serviceId}: ${err.message}`);
      return { ok: false, reason: 'note_cap_unavailable' };
    }
  }
  // Measures BOTH the linked and no-link variants — the SAME shared helper
  // commit() uses, so the sheet's advisory counter and the enforcer can
  // never drift (codex round-4 P2 on PR #5308: this preview used to measure
  // only the linked body, so it could tell the sheet a boundary note fits
  // when commit() — which already checked both — would then refuse it,
  // after the dispatcher had already acted on "fits").
  // A grouped stop's Custom body quotes the projected stop start — measured
  // on the SAME window commit() renders, so the sheet and enforcer agree.
  const customWindow = isCustom ? await projectedStopWindow(service, effectiveTarget) : null;
  const measured = await measureWorstLinkVariant((rescheduleUrl) => (isCustom
    ? renderCustomMovedBody({
      firstName: service.first_name,
      serviceType: service.service_type,
      date: effectiveTarget.date,
      window: customWindow,
      customMessage: message,
      rescheduleUrl,
      serviceId,
    })
    : renderPresetMovedNotice({ service, reasonCode, target: effectiveTarget, note: message, rescheduleUrl, serviceId, templateBody })), url);
  if (!measured.ok) {
    return {
      ok: false,
      // A preset rung with a live snapshot that failed to render is a
      // transient error, not an uncapped rung — the sheet hides the counter
      // either way, and commit() refuses the move on the same condition.
      reason: isCustom ? 'custom_message_unavailable' : (templateBody ? 'note_cap_unavailable' : 'uncapped'),
    };
  }
  const previewBody = await buildMovedSmsPreviewBody({
    isCustom, service, reasonCode, target: effectiveTarget, customWindow, message, url, templateBody, measured,
  });
  return formatPreviewResult(measured.worst, previewBody);
}

function formatPreviewResult(seg, previewBody) {
  const perSegment = seg.encoding === 'GSM_7' ? 153 : 67;
  return {
    ok: true,
    segments: seg.segmentCount,
    maxSegments: MOVED_SMS_MAX_SEGMENTS,
    withinCap: seg.segmentCount <= MOVED_SMS_MAX_SEGMENTS,
    remaining: perSegment * MOVED_SMS_MAX_SEGMENTS - usedCapacity(seg),
    encoding: seg.encoding,
    previewBody,
  };
}

// Delivery checks dayRainRung ahead of v4/v2 whenever no note is typed and
// regardless of GATE_RAINOUT_MOVE_BANNER. Evaluate day-only previews in one
// place so both the preview text and its segment count reflect the day-only
// body that will actually send.
async function previewDayOnlyNotice({ isCustom, message, service, reasonCode, target, url, serviceId }) {
  if (isCustom || message) return null;
  const projectedWindow = await projectedStopWindow(service, target).catch(() => target.window);
  const dayOnly = await rainMoveDayOnly({
    job: service, customer: { id: service.cust_id || service.customer_id },
    chosen: { date: target.date, window: projectedWindow }, customerNote: '', isCustom: false,
    projectedStaffMove: true,
  });
  if (!dayOnly) return null;
  const effectiveUrl = (url && !previewLinkSuppressedByNoticeWindow(service, target, projectedWindow)) ? url : null;
  const maskedUrl = effectiveUrl ? placeholderOfLength(effectiveUrl) : null;
  const raw = await renderDayRainBody({
    firstName: service.first_name, serviceType: service.service_type, date: target.date,
    reasonClause: composeReasonClause({ reasonCode }), reasonCode, rescheduleUrl: maskedUrl, serviceId, dayText: service.dayText,
  });
  if (!raw) return null;
  const seg = measureAsSent(raw);
  return formatPreviewResult(seg, seg.sent);
}

function previewLinkSuppressedByNoticeWindow(service, target, projectedWindow, now = new Date()) {
  const landed = {
    ...service,
    status: 'confirmed',
    customer_confirmed: true,
    scheduled_date: target.date,
    window_start: projectedWindow?.start || target.window?.start || null,
    window_end: projectedWindow?.end || target.window?.end || null,
    office_move_approved_for: null,
    customer_pick_by: null,
  };
  const { eligibility } = require('./reschedule-eligibility');
  const { tooSoonToSelfServeMove } = require('./reschedule-link-promises');
  return !!tooSoonToSelfServeMove(landed, eligibility(landed, now), now);
}

// Read-only rendered SMS text for the Quick Move sheet preview box (owner
// 2026-12-15): masks any real shortlink code so the preview never exposes a
// live token and suppresses the link when the projected slot lands inside the
// self-serve move notice window (matching sendMovedSms). Never sends or writes.
async function buildMovedSmsPreviewBody({ isCustom, service, reasonCode, target, customWindow, message, url, templateBody, measured }) {
  const projectedWindow = isCustom
    ? customWindow
    : await projectedStopWindow(service, target).catch(() => target.window);
  const effectiveUrl = (url && !previewLinkSuppressedByNoticeWindow(service, target, projectedWindow)) ? url : null;
  const maskedUrl = effectiveUrl ? placeholderOfLength(effectiveUrl) : null;
  const raw = isCustom
    ? (effectiveUrl ? measured.withLinkBody : measured.noLinkBody)
    : await renderPresetPreviewBody({ service, reasonCode, target, projectedWindow, message, maskedUrl, templateBody });
  if (!raw) return null;
  let sent = measureAsSent(raw).sent;
  if (effectiveUrl && maskedUrl) {
    const { stripSmsUrlScheme } = require('./messaging/sms-link-policy');
    const sentUrl = stripSmsUrlScheme(effectiveUrl);
    const sentMasked = stripSmsUrlScheme(maskedUrl);
    if (sentUrl && sentUrl !== sentMasked) sent = sent.split(sentUrl).join(sentMasked);
    if (effectiveUrl !== maskedUrl) sent = sent.split(effectiveUrl).join(maskedUrl);
  }
  return sent;
}

async function renderPresetPreviewBody({ service, reasonCode, target, projectedWindow, message, maskedUrl, templateBody }) {
  const rendered = await renderV3MovedBody({
    firstName: service.first_name, serviceType: service.service_type, date: target.date, window: projectedWindow,
    reasonClause: composeReasonClause({ reasonCode }), reasonCode, rescheduleUrl: maskedUrl, serviceId: service.id, templateBody, dayText: service.dayText,
  });
  return rendered ? withTeamNote(rendered, message) : null;
}


// Dispatcher-typed note appended to the end of the moved SMS ("Gate code
// still works, see you Friday!"). Two hard limits, both re-checked here
// because the sheet's mirrors are advisory only:
//   - 200 chars — the templates already run 2-3 segments; an unbounded
//     note lets one tap send a novel.
//   - no link shorteners — a shortened URL in an A2P campaign message is
//     a carrier violation the campaign can NOT be resubmitted after.
// On a route-scope move the note rides the ANCHOR stop's SMS only — the
// canonical note is stop-specific (gate codes, pet warnings), and fanning
// it to every remaining customer would disclose one customer's access
// details to strangers (codex pre-push P1). Siblings get the standard text.
const CUSTOMER_NOTE_MAX_CHARS = 200;
// Host boundaries = any non-domain character (or start/end): catches
// `(bit.ly/abc)`, `[t.co/x]`, and the valid trailing-root-dot form
// `bit.ly./abc`, while still passing lookalike words like `habit.ly`
// whose match is preceded by a domain character (codex pre-push P1 ×2).
const NOTE_SHORTENER_RE = /(?:^|[^a-z0-9-])(?:bit\.ly|tinyurl\.com|goo\.gl|t\.co|ow\.ly|is\.gd|buff\.ly|rb\.gy|tiny\.cc|cutt\.ly|shorturl\.at|rebrand\.ly)(?:$|[^a-z0-9-])/i;

// A blocklist of shortener hosts can never be complete (codex r2 P1:
// tiny.one, v.gd, …), so the real rule is: NO URL of any kind in a note.
// The moved SMS already carries the tokenized /reschedule link — a note
// has no legitimate need for another one. Four clickable families, each
// its own alternative (codex r3 P1 widened this beyond http/www + path):
//   1. any scheme:// URL (https, ftp, anything)
//   2. www.-prefixed hosts
//   3. host.tld immediately followed by a path/query/fragment
//   4. bare host with NO path ("tiny.one", "example.xyz") — validated
//      against the real public-suffix list (psl, already a dependency),
//      not a hand-kept TLD subset (codex r3 P1); prose pairs off the
//      list ("orbit.lyric", "p.m.") stay prose
//   5. IPv4 with optional port/path
// The named-shortener regex above stays as an extra layer for naked
// shortener hosts. NOTE: this makes typo-prose on real ccTLDs like
// "late.Be there" block too — late.be IS a registrable Belgian domain,
// and under a carrier-safety ban the false positive (add a space) is the
// cheap side of the trade.
const NOTE_URL_RE = new RegExp([
  '\\b[a-z][a-z0-9+.-]*://\\S+',
  '(?:^|[^a-z0-9.-])www\\.\\S+',
  '(?:^|[^a-z0-9.-])[a-z0-9][a-z0-9-]*(?:\\.[a-z0-9-]+)*\\.[a-z]{2,}[/?#]\\S',
  '(?:^|[^0-9.])(?:\\d{1,3}\\.){3}\\d{1,3}(?:[:/?#]\\S*)?(?=$|[^0-9])',
].join('|'), 'i');

// Dot-joined tokens that could be a hostname; each candidate is confirmed
// against the public-suffix list before it counts as a link.
const HOST_TOKEN_RE = /(?:^|[^a-z0-9.-])([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+)(?=$|[^a-z0-9-])/gi;
// Unicode-label candidates for bare IDNs ("пример.рф", "例子.中国") — the
// ASCII regex above never sees them (codex r4 P1). Each is punycoded via
// WHATWG domainToASCII and checked against the same suffix list, so prose
// like "café.Bueno" (no real suffix) still passes.
const UNICODE_HOST_TOKEN_RE = /([\p{L}\p{N}][\p{L}\p{N}-]*(?:\.[\p{L}\p{N}-]+)+)/gu;
function containsBareHost(text) {
  const psl = require('psl');
  for (const m of String(text).matchAll(HOST_TOKEN_RE)) {
    if (psl.isValid(m[1].toLowerCase())) return true;
  }
  const { domainToASCII } = require('url');
  for (const m of String(text).matchAll(UNICODE_HOST_TOKEN_RE)) {
    if (/^[\x20-\x7F]+$/.test(m[1])) continue; // ASCII handled above
    const ascii = domainToASCII(m[1].toLowerCase());
    if (ascii && psl.isValid(ascii)) return true;
  }
  return false;
}

// Hosts hidden behind encodings that a URL parser (or a tapping thumb)
// canonicalizes back to the real hostname would slip the textual regex —
// the shared canonicalizer lives in messaging/sms-link-policy.js (single
// source with comms-lint; codex PR P1 provenance preserved there).
const { normalizeForLinkCheck } = require('./messaging/sms-link-policy');

// Compliance fold: compatibility normalization + default-ignorable
// characters (soft hyphen, joiners, directional marks, variation
// selectors, BOM) removed — keep in sync with the client's foldNote.
const DEFAULT_IGNORABLE_RE = /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/g;
function foldForCompliance(text) {
  return String(text).normalize('NFKC').replace(DEFAULT_IGNORABLE_RE, '');
}

function sanitizeCustomerNote(raw) {
  if (raw == null) return { note: null };
  if (typeof raw !== 'string') return { error: 'note_invalid' };
  const note = raw.replace(/\s+/g, ' ').trim();
  if (!note) return { note: null };
  if (note.length > CUSTOMER_NOTE_MAX_CHARS) return { error: 'note_too_long' };
  // Validate what the PROVIDER will see, not just what was typed: the send
  // path runs normalizeGsmPunctuation before its own guard, and that pass
  // deletes zero-width chars — "un​defined" fuses into "undefined" AFTER a raw-text
  // check would have passed (codex r4 P2). All content checks below run on
  // the GSM-normalized form (idempotent; ZWJ is preserved so emoji
  // detection is unaffected).
  const { normalizeGsmPunctuation } = require('./messaging/gsm-normalize');
  const gsm = normalizeGsmPunctuation(note);
  const canonical = normalizeForLinkCheck(gsm);
  if (NOTE_SHORTENER_RE.test(gsm) || NOTE_SHORTENER_RE.test(canonical)
    || NOTE_URL_RE.test(gsm) || NOTE_URL_RE.test(canonical)
    || containsBareHost(gsm) || containsBareHost(canonical)) {
    return { error: 'note_link_blocked' };
  }
  // The outbound sms-guard rejects bodies containing unsubstituted {vars},
  // "undefined"/"null" etc. AFTER assembly — a note like "the code is
  // null for now" would commit the move and then lose the SMS (codex
  // r2 P2). Run the same guard on the GSM-normalized note pre-move so it
  // fails loudly in the sheet instead. (empty-body/too-long can't trip
  // here: the note is non-blank and ≤200 chars.)
  const { validateOutbound } = require('./sms-guard');
  const guard = validateOutbound(gsm);
  if (!guard.ok) return { error: 'note_guard_blocked', guardReason: guard.reason };
  // Compliance-language hard rules (product-safety "safe" claims,
  // EPA-approved, fixed re-entry timing) apply to EVERY customer surface —
  // free-form notes included (codex pre-push r5/r6). This is the CANONICAL
  // clause-level checker from social-media.js (same regression matrix as
  // validateContent), not a parallel weaker copy: bare "safe once dry"
  // without technician-confirmed timing blocks here too.
  // impliedTreatmentContext: the note rides an SMS that is ALWAYS about a
  // treatment visit, so "Treatment today. Totally safe." and "We treated
  // the lawn. Stay off for 30 minutes." must block even though the claim
  // and its context sit in different sentences (codex pre-push r10) —
  // the social surfaces keep the same-sentence co-occurrence rule.
  // Validate a compliance-FOLDED copy: normalizeGsmPunctuation deliberately
  // preserves U+200C/U+200D (emoji joins), so "sa‍fe" would slip every
  // \b-anchored compliance regex while rendering as the banned word to the
  // customer (codex r24). NFKC + default-ignorable strip closes it; the
  // SENT text stays gsm.
  const folded = foldForCompliance(gsm);
  const { complianceLanguageIssues } = require('./social-media');
  const complianceIssues = complianceLanguageIssues(folded, { impliedTreatmentContext: true });
  if (complianceIssues.length) return { error: 'note_compliance_blocked', complianceIssues };
  return { note };
}

// Plain day word for day-before weather copy: "tomorrow" lowercase, proper
// capitalization for weekday names ("Thursday", never "thursday").
function dayBeforeWord(sourceDate, todayStr) {
  const label = (sourceDate && todayStr ? dayLabel(sourceDate, todayStr) : null) || 'Tomorrow';
  return label === 'Tomorrow' ? 'tomorrow' : label;
}

const TODAY_WEATHER_CLAUSES = {
  weather_rain: ' due to rain',
  weather_lightning: ' due to thunderstorms and lightning',
  weather_flood: ' due to flood risk',
  weather_tropical: ' due to the tropical storm',
  weather_hurricane: ' due to the hurricane',
  weather_wind: ' due to high winds',
  weather_heat: ' due to extreme heat',
};

const DAY_BEFORE_WEATHER_SUBJECTS = {
  weather_rain: 'rain is',
  weather_lightning: 'storms are',
  weather_flood: 'flood risk is',
  weather_tropical: 'a tropical storm is',
  weather_hurricane: 'a hurricane is',
  weather_wind: 'high winds are',
  weather_heat: 'extreme heat is',
};

// Concise, percentage-free reason clause for the unified Quick Move templates
// (owner 2026-12-15: "using percentages is stupid, it should be short, to the
// point, they know its raining" + "add swfl"). Carries its own leading space,
// or '' for blank Custom moves.
function composeReasonClause({ reasonCode, isDayBefore = false, sourceDate = null, todayStr = null } = {}) {
  if (reasonCode === CUSTOM_REASON) return '';
  if (EXTRA_REASON_CLAUSES[reasonCode]) return EXTRA_REASON_CLAUSES[reasonCode];
  if (isDayBefore) {
    const subject = DAY_BEFORE_WEATHER_SUBJECTS[reasonCode] || 'severe weather is';
    return ` because ${subject} expected ${dayBeforeWord(sourceDate, todayStr)}`;
  }
  return TODAY_WEATHER_CLAUSES[reasonCode] || ' due to weather';
}

// Percentage-free lead retained for the legacy v2 fallback rung so no
// fallback path can ever send rain percentages either.
function composeDayBeforeWeatherLead({ reasonCode, sourceDate, todayStr }) {
  const subject = DAY_BEFORE_WEATHER_SUBJECTS[reasonCode] || 'rain is';
  return `${subject} expected ${dayBeforeWord(sourceDate, todayStr)}`;
}

function composeWeatherLead({ reasonCode, isDayBefore = false, sourceDate = null, todayStr = null }) {
  if (EXTRA_REASON_LEADS[reasonCode]) return EXTRA_REASON_LEADS[reasonCode];
  if (isDayBefore) return composeDayBeforeWeatherLead({ reasonCode, sourceDate, todayStr });
  if (reasonCode === 'weather_wind') return 'high winds are affecting our route today';
  if (reasonCode === 'weather_lightning') return 'thunderstorms and lightning are in the area';
  if (reasonCode === 'weather_flood') return 'flood risk is affecting our route today';
  if (reasonCode === 'weather_tropical') return 'the tropical storm is affecting our route today';
  if (reasonCode === 'weather_hurricane') return 'the hurricane is affecting our route today';
  if (reasonCode === 'weather_heat') return 'extreme heat is affecting our route today';
  return 'rain is affecting our route today';
}

const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

// 'Tomorrow' when the chosen date is literally tomorrow, else the weekday
// name. Date-only strings are anchored at UTC noon so the weekday can't
// slip a day in either hemisphere of a DST change.
function dayLabel(dateStr, todayStr) {
  const chosen = new Date(`${dateStr}T12:00:00Z`);
  if (Number.isNaN(chosen.getTime())) return null;
  const tomorrow = new Date(`${todayStr}T12:00:00Z`);
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  if (tomorrow.toISOString().slice(0, 10) === String(dateStr)) return 'Tomorrow';
  return WEEKDAY_NAMES[chosen.getUTCDay()];
}

// Max precip chance across the customer-facing arrival window from NWS
// hourly periods — every hour the window touches, so a half-hour start
// like 11:30 samples 11, 12 AND 13 (understating the last hour let the
// SMS claim "looks better" into a stormy period). Null when the hourly
// feed has no coverage for those hours — callers fall back to the
// day-level number.
function windowRainChance(hours, dateStr, windowStartHHMM) {
  if (!Array.isArray(hours)) return null;
  const startMinutes = hhmmToMinutes(windowStartHHMM);
  if (startMinutes == null) return null;
  const firstHour = Math.floor(startMinutes / 60);
  const lastHour = Math.floor((startMinutes + ARRIVAL_WINDOW_MINUTES - 1) / 60);
  const wanted = [];
  for (let h = firstHour; h <= lastHour; h += 1) wanted.push(h);
  let max = null;
  for (const period of hours) {
    const start = String(period?.startTime || '');
    if (start.slice(0, 10) !== String(dateStr)) continue;
    const hour = parseInt(start.slice(11, 13), 10);
    if (!wanted.includes(hour) || period.rainChance == null) continue;
    if (max == null || period.rainChance > max) max = period.rainChance;
  }
  return max;
}

// Retired percentage-based better-day clause (owner 2026-12-15: never quote
// rain percentages in customer Quick Move texts). Kept exported as a no-op so
// legacy v2 fallback never sends forecast percentages.
function composeBetterDayClause() {
  return '';
}

// Explains WHY rain moves a spray visit. Dark until the owner flips
// GATE_RAINOUT_EFFICACY_NOTE; skipped for work rain doesn't wash away, and for
// any rain-OK service (rain-fit).
const EFFICACY_EXEMPT_SERVICE = /interior|granular|termite|wdo|inspection|bait/i;
function composeEfficacyClause({ reasonCode, serviceType, serviceKey = null }) {
  if (process.env.GATE_RAINOUT_EFFICACY_NOTE !== 'true') return '';
  if (reasonCode !== 'weather_rain') return '';
  if (EFFICACY_EXEMPT_SERVICE.test(String(serviceType || ''))) return '';
  if (require('./scheduling/rain-fit').rainClassOf({ name: serviceType, serviceKey }) === 'ok') return '';
  return '\n\nWhy the move? Treatments need a few rain-free hours to bond - applying right before rain washes them away before they can work.';
}

// Statuses a rain-out may move. Mirrors the rebooker's reschedulable +
// live-override sets; terminal rows are never touched.
const MOVABLE_STATUSES = ['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site'];

const SAME_DAY_OFFSETS_MINUTES = [120, 240];

// Reschedule slots are booked as a 1-hour, on-the-hour block — the internal
// job-duration window, matching how normal appointments are scheduled. The
// customer-facing 2-hour "arrival between" promise is derived separately from
// the start time (arrivalWindowRange in admin-dispatch.js), so a tight 1-hour
// internal block still texts the customer their usual leniency window. Rain-out
// used to offer 2-hour windows here, which drifted from the rest of the
// schedule; on-the-hour keeps dispatch times clean.
const RESCHEDULE_WINDOW_MINUTES = 60;

// Same-day presets live inside the service day the slot engine uses
// (find-time DAY_START_HOUR..DAY_END_HOUR, ET) — these are the OFFERED
// presets only, not a bound on what an operator may save — and the last
// allowed start must leave a full slot before day close
// (17:00 close → 16:00 is the last start; the old 17:00 cap let a slot run
// past close).
const SAME_DAY_FIRST_START_MINUTES = DAY_START_HOUR * 60;
const SAME_DAY_LAST_START_MINUTES = DAY_END_HOUR * 60 - RESCHEDULE_WINDOW_MINUTES;

function pad2(n) {
  return String(n).padStart(2, '0');
}

function minutesToHHMM(totalMinutes) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, totalMinutes));
  return `${pad2(Math.floor(clamped / 60))}:${pad2(clamped % 60)}`;
}

function hhmmToMinutes(value) {
  const m = String(value || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

// Postgres TIME columns come back as 'HH:MM:SS'; the rest of the rain-out
// flow and the reminder/SMS helpers speak 'HH:MM'. Trim, preserving null.
function toHHMM(value) {
  if (value == null) return value;
  const m = String(value).match(/^(\d{1,2}):(\d{2})/);
  return m ? `${pad2(parseInt(m[1], 10))}:${m[2]}` : value;
}

function displayTime(hhmm) {
  const minutes = hhmmToMinutes(hhmm);
  if (minutes == null) return hhmm;
  const h = Math.floor(minutes / 60);
  const mm = minutes % 60;
  const h12 = h % 12 || 12;
  return `${h12}:${pad2(mm)} ${h >= 12 ? 'PM' : 'AM'}`;
}

function displayWindow(window) {
  if (!window?.start || !window?.end) return '';
  return `${displayTime(window.start)}-${displayTime(window.end)}`;
}

function displayDate(dateStr) {
  return new Date(`${String(dateStr).split('T')[0]}T12:00:00`)
    .toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/New_York' });
}

// Customer-facing option label. The slot is BOOKED as a tight 1-hour on-the-hour
// block (window.start→end drives scheduling/overlap), but the customer is always
// quoted the 2-hour arrival window from the start — the owner directive encoded
// in arrivalWindowRange. So the moved-SMS and reply text promise the usual
// leniency even though the internal slot is 1 hour. Falls back to the raw window
// only if the start can't be parsed into an arrival range.
function customerArrivalLabel(window) {
  const range = arrivalWindowRange(window?.start);
  return range ? formatSmsTimeRange(range) : displayWindow(window);
}

function customerArrivalOption(dateStr, window, dayText) {
  // dayText: a text about several stops of one day (aboutStops), in the day reminders' words.
  const label = `${dayText ? 'first arrival ' : ''}${customerArrivalLabel(window) || ''}`;
  return label ? `${displayDate(dateStr)}, ${label}` : displayDate(dateStr);
}

// GATE_DAY_ONLY_PROMISE part B2: a rain move to a day more than 24.25 h out names only the day ("Thu, Nov 12") and says the
// arrival window comes the day before. The recorded/inferred intent decides (a customer's own set time keeps its window); the
// rain move records no intent itself. Inside the cutoff (most rain moves: tomorrow or the day after) the decision is false and
// the copy is today's. A dispatcher note, a custom message and a missing start keep today's copy. Never throws.
async function rainMoveDayOnly({ job, customer, chosen, customerNote, isCustom, projectedStaffMove = false, now = undefined }) {
  if (isCustom || customerNote || !chosen?.date || !chosen.window?.start) return false;
  const { parseETDateTime } = require('../utils/datetime-et');
  const newStartAt = parseETDateTime(`${String(chosen.date)}T${String(chosen.window.start).slice(0, 5)}`);
  return require('./day-only-move-notice').moveNoticeDayOnly({
    // dayText: every stop the text stands for must be one whose hour may wait for the day before.
    serviceId: job.id, ids: job.dayText?.ids, customerId: customer.id, newStartAt, oldDate: job.scheduled_date, newDate: String(chosen.date),
    projectedStaffMove,
    ...(now ? { now } : {}),
  });
}

// The slot a rain-out text is guarded on (its chosen date and window start), or undefined.
function chosenSlotMs(chosen) {
  const { parseETDateTime } = require('../utils/datetime-et');
  const at = chosen?.date ? parseETDateTime(`${String(chosen.date)}T${chosen.window?.start ? String(chosen.window.start).slice(0, 5) : '08:00'}`) : null;
  return at && !Number.isNaN(at.getTime()) ? at.getTime() : undefined;
}

// The ABA-guard slot of a rain-out text as sendCustomerMessage's renderedSlotMs argument (nothing when there is none).
function renderedSlotArg(chosen) {
  const ms = chosenSlotMs(chosen);
  return ms === undefined ? {} : { renderedSlotMs: ms };
}

// The day-only rung of the moved text (GATE_DAY_ONLY_PROMISE part B2): { body, sendArgs, metadata }. body is null when the
// rung does not apply (a body already rendered, a custom message or a dispatcher note, a move inside the cutoff or a set
// time, or a day row that is missing), so today's ladder renders; sendArgs and metadata then add nothing.
async function dayRainRung({ skip, job, customer, chosen, customerNote, isCustom, reasonClause, reasonCode, rescheduleUrl, serviceId, now = undefined }) {
  const none = { body: null, sendArgs: {}, metadata: {} };
  if (skip || !(await rainMoveDayOnly({ job, customer, chosen, customerNote, isCustom, now }))) return none;
  const body = await renderDayRainBody({
    firstName: customer.first_name, serviceType: job.service_type, date: chosen.date, reasonClause, reasonCode, rescheduleUrl, serviceId,
    dayText: job.dayText,
  });
  if (!body) return none;
  return { body, sendArgs: { promisedWindowUnknown: true }, metadata: require('./day-only-move-notice').dayMoveMeta(chosenSlotMs(chosen)) };
}

// The concise day-only Quick Move text (rain_out_moved_day_v2): v4's shape
// with the day in {new_option}, the day-before window note, and Change day.
async function renderDayRainBody({ firstName, serviceType, date, reasonClause, reasonCode, rescheduleUrl, serviceId, dayText }) {
  return require('./day-only-move-notice').renderDayRow(DAY_MOVED_TEMPLATE_KEY, {
    first_name: firstName || 'there',
    service_type: formatQuickMoveServiceLabel(serviceType),
    new_option: displayDate(date),
    reason_clause: reasonClause != null ? reasonClause : composeReasonClause({ reasonCode }),
    link_clause: buildMoveLinkClause({ reasonCode, rescheduleUrl, dayOnly: true, dayLink: dayText?.link }),
  }, { workflow: 'tech_rain_out', entity_type: 'scheduled_service', entity_id: serviceId }, { noVariants: true });
}

// Normalize a suggested start to an on-the-hour 1-hour block. The rebooker's
// findBestWindow returns 2-3h arrival-promise ranges shared with the SMS
// self-reschedule flow; rain-out books the tighter internal slot here without
// touching that shared helper. Falls back to a zero-length window if the start
// can't be parsed (day option renders its start with no end rather than crash).
function oneHourWindow(startHHMM) {
  const startMin = hhmmToMinutes(startHHMM);
  if (startMin == null) return { start: startHHMM, end: startHHMM };
  const onHour = Math.floor(startMin / 60) * 60;
  return {
    start: minutesToHHMM(onHour),
    end: minutesToHHMM(onHour + RESCHEDULE_WINDOW_MINUTES),
  };
}

// The target a move of `service` books: `target`, or the same day with its
// on-the-hour block. Owner rule: windows are ALWAYS on the hour. The series
// mover writes its anchor's start to every shifted occurrence, so an off-hour
// TECH-SUPPLIED target (custom input passes the routes' date-only validation)
// would mint a whole off-hour series — normalize through the same on-the-hour
// block the options sheet books (codex P1). Scoped to the rain-out's own
// anchor on a day move (`anchorDateStr` is the date it is on): route SIBLINGS
// keep their existing windows, and rounding a legacy half-hour window would
// silently shift that customer's time. commit() books this target; a read that
// says what the commit would state (checkTarget's shift line) asks about it too.
function bookedTarget(service, target, anchorDateStr) {
  const offHour = (hhmmToMinutes(target.window.start) ?? 0) % 60 !== 0;
  return process.env.GATE_COLLECTIVE_SERIES_ANCHOR === 'true' && !!service.is_recurring && String(target.date) !== anchorDateStr && offHour
    ? { ...target, window: oneHourWindow(target.window.start) }
    : target;
}

async function loadServiceWithCustomer(serviceId) {
  return db('scheduled_services')
    .where('scheduled_services.id', serviceId)
    .leftJoin('customers', 'scheduled_services.customer_id', 'customers.id')
    .select(
      'scheduled_services.*',
      'customers.first_name',
      'customers.phone',
      'customers.zip',
      'customers.latitude as customer_latitude',
      'customers.longitude as customer_longitude',
      'customers.id as cust_id',
      // The customer-pick hand-off texts only an active, not archived customer.
      'customers.active as customer_active',
      'customers.deleted_at as customer_deleted_at',
      // Auto-Dispatch's location rule (auto-dispatch/geo resolveGeo) reads the
      // customer address under these names, as loadEligibleServices selects it.
      'customers.address_line1 as customer_address_line1',
      'customers.city as customer_city',
      'customers.zip as customer_zip',
    )
    .first();
}

// Rain-out keeps rain-OK stops (owner 2026-11-01). The rain-OK list says rain
// does not spoil the work, so it answers only a RAIN move: for any other reason (running late, equipment, an emergency, a no-show,
// wind, lightning, heat) the tech cannot attend at all and the whole route
// moves. No reason yet (the options fetch comes before the sheet's reason
// pick) keeps the full list.
const RAIN_OK_REASONS = new Set(['weather_rain']);
function rainoutKeepRainOk(reasonCode = null) {
  return RAIN_OK_REASONS.has(reasonCode);
}

// Other not-yet-terminal jobs on this tech's plate today, ordered the
// way the route actually runs: COALESCE(route_order, 999) then window_start
// (the canonical dispatch order, admin-dispatch.js).
//
// `anchor` ({ route_order, window_start }) scopes "rest of route" to the
// anchor stop and everything AFTER it in that order — never an earlier
// stop. The tech sheet always anchors on the next stop, so this is a no-op
// there; but dispatch can rain-out an arbitrary mid-route stop, and a
// window-only bound would wrongly sweep stops that share the anchor's
// window or sit before it under a manual route_order.
//
// On a rain move (`reasonCode`), a stop whose services are all rain-OK is left
// out, so a Move neither moves nor texts it; the anchor's own visit group
// moves with the anchor and is never filtered.
async function remainingRouteJobs(technicianId, todayStr, excludeServiceId = null, anchor = null, reasonCode = null) {
  if (!technicianId) return [];
  const keepRainOk = rainoutKeepRainOk(reasonCode);
  const query = require('./visit-hold').excludeHeld(db('scheduled_services')
    .where({ technician_id: technicianId, scheduled_date: todayStr })
    .whereIn('status', MOVABLE_STATUSES), 'scheduled_services')
    .orderByRaw('COALESCE(route_order, 999), window_start NULLS LAST')
    .select(
      'id', 'status', 'scheduled_date', 'window_start', 'window_end', 'customer_id', 'service_type', 'route_order',
      // Feeds the route-scope simulation's effective-end derivation for
      // rows with a start but no stored end.
      'estimated_duration_minutes',
      // Stamped service-address fields feed the moved-SMS forecast copy.
      'lat', 'lng', 'service_address_zip',
      // Collective anchoring needs recurrence membership for EVERY route
      // stop, not just the anchor — omitting it silently routed recurring
      // siblings down the single-visit path (codex P1).
      'is_recurring',
      // The size rule for lawn rounds (datesMoveSeries) reads the pattern
      // and the regular (cadence) date of every stop it moves.
      'recurring_pattern', 'date_exception', 'date_exception_cadence_date',
      // Visit group: a route batch moves a grouped stop ONCE, through its
      // first member; later members of the same visit are skipped.
      'visit_id',
    );
  if (keepRainOk) query.select('service_key_snapshot');
  if (excludeServiceId) query.whereNot('id', excludeServiceId);
  if (anchor) {
    const anchorOrder = anchor.route_order == null ? 999 : anchor.route_order;
    // window_start sorts NULLS LAST, so a null ("anytime") window is the
    // GREATEST time. Map nulls to 24:00:00 on both sides so an anytime stop
    // after the anchor stays in "rest of route", and a timed stop before an
    // anytime anchor stays out — consistent with the ORDER BY above.
    const anchorWindow = anchor.window_start || '24:00:00';
    query.whereRaw(
      "(COALESCE(route_order, 999), COALESCE(window_start, '24:00:00'::time)) >= (?::int, ?::time)",
      [anchorOrder, anchorWindow],
    );
  }
  if (!keepRainOk) return query;
  let keepVisitId = anchor?.visit_id;
  if (keepVisitId === undefined && excludeServiceId) {
    keepVisitId = (await db('scheduled_services').where({ id: excludeServiceId }).first('visit_id'))?.visit_id;
  }
  return require('./scheduling/rain-fit').outdoorStopRows(await query, db, { keepVisitId });
}

// "Later today" candidates: now + 2h and now + 4h, snapped to the nearest
// hour, 1-hour on-the-hour windows, clamped to the service day: never before
// SAME_DAY_FIRST_START_MINUTES, none starting after SAME_DAY_LAST_START_MINUTES.
function sameDayOptions(now = new Date()) {
  const parts = etParts(now);
  const nowMinutes = parts.hour * 60 + parts.minute;
  const todayStr = etDateString(now);

  const options = [];
  const seenStarts = new Set();
  for (const offset of SAME_DAY_OFFSETS_MINUTES) {
    // Snap to the nearest hour so same-day slots land on the hour like the
    // rest of the schedule; the 2h/4h offset keeps them safely in the future.
    // A pre-dawn rain-out floors both offsets to day open — dedupe so the
    // sheet doesn't show the same 8 AM slot twice.
    const start = Math.max(Math.round((nowMinutes + offset) / 60) * 60, SAME_DAY_FIRST_START_MINUTES);
    if (start > SAME_DAY_LAST_START_MINUTES) continue;
    if (seenStarts.has(start)) continue;
    seenStarts.add(start);
    const window = {
      start: minutesToHHMM(start),
      end: minutesToHHMM(start + RESCHEDULE_WINDOW_MINUTES),
    };
    options.push({
      kind: 'same_day',
      date: todayStr,
      window,
      label: `Later today (+${offset / 60}h)`,
      display: `Today, ${displayWindow(window)}`,
    });
  }
  return options;
}

// Route-checked "later today" hours (owner 2026-10-28, "yes techs can move
// visits from their own app"). The tech sheet offers the hours the
// technician's route can actually keep, each with the minutes of drive it
// adds; now + 2h and now + 4h are only the fallback (sameDayChoices). The free
// straight-line estimate only: a technician's request never buys Google road
// times (those stay staff-only, the pickers' route check).
const TECH_MOVE_ROUTE_MAX_OPTIONS = 4;
const SAME_DAY_LEAD_MINUTES = 60;
// The stop the tech is at or driving to cannot be routed from itself
// (arrival-route resolvePlacementOrigin refuses an active target).
const ACTIVE_TARGET_STATUSES = new Set(['en_route', 'on_site']);

// Added drive of a finder slot in whole minutes; null when the finder has no
// number for it (such an hour sorts after every hour that has one).
function slotDriveMinutes(slot) {
  const drive = Number(slot.detour_minutes);
  return slot.detour_minutes == null || !Number.isFinite(drive) ? null : Math.round(drive);
}

// The feasible on-the-hour starts for today, one per hour (lowest added drive
// wins a shared hour), lowest drive first, ties earlier start, at most 4.
// `fits(start)` (optional) drops an hour before the cap, so an hour it drops
// does not take a place from the next-best hour.
function pickRouteHours(slots, { todayStr, firstStart, fits = null }) {
  const byStart = new Map();
  for (const slot of slots) {
    const start = hhmmToMinutes(slot.start_time);
    const inBounds = start != null && start % 60 === 0 && start >= firstStart && start <= SAME_DAY_LAST_START_MINUTES;
    if (slot.date !== todayStr || !inBounds) continue;
    const drive = slotDriveMinutes(slot);
    const kept = byStart.get(start);
    if (!kept || (drive ?? Infinity) < (kept.drive ?? Infinity)) byStart.set(start, { start, drive });
  }
  return [...byStart.values()]
    .filter(({ start }) => !fits || fits(start))
    .sort((a, b) => ((a.drive ?? Infinity) - (b.drive ?? Infinity)) || a.start - b.start)
    .slice(0, TECH_MOVE_ROUTE_MAX_OPTIONS);
}

function routeHourOption({ start, drive }, todayStr) {
  const window = { start: minutesToHHMM(start), end: minutesToHHMM(start + RESCHEDULE_WINDOW_MINUTES) };
  return {
    kind: 'same_day',
    date: todayStr,
    window,
    label: 'Later today',
    display: `Today, ${displayWindow(window)}`,
    ...(drive != null ? { driveMinutes: drive } : {}),
  };
}

// The visit's saved service location, by the staff finder's rule
// (day-stops serviceLocationSelects + resolveServiceLocation): its own pin,
// else its stamped service address (geocode cache only, never a paid lookup),
// else the customer's pin. A secondary property never searches from home.
async function visitServiceLocation(service) {
  if (!service.service_address_line1) {
    return { lat: service.lat ?? service.customer_latitude, lng: service.lng ?? service.customer_longitude };
  }
  const { resolveServiceLocation } = require('./scheduling/day-stops');
  return resolveServiceLocation({
    lat: service.lat, lng: service.lng, address_line1: service.service_address_line1,
    city: service.service_address_city, state: service.service_address_state, zip: service.service_address_zip,
  }, undefined, { cacheOnly: true });
}

// True when the finder judged today's route and refused every hour for a
// real reason (arrival window, return time, an overcommitted day); only
// route_unverified refusals (or none) mean it could not judge the route.
function routeJudgedFull(result, todayStr) {
  const reasons = Object.keys(result?.rejections_by_date?.[todayStr] || {});
  return reasons.some((reason) => reason !== 'route_unverified');
}

// null = no route answer (an active target, the finder threw or answered
// with an error, or it could not verify the route): the caller falls back to
// sameDayOptions(). [] = the route was judged and keeps no hour today, so the
// sheet offers no same-day hour rather than an unchecked guess. `holds`
// (keptShiftHolds, optional) drops an hour the technician's shift does not hold.
async function routeSameDayOptions(service, now = new Date(), holds = null) {
  if (ACTIVE_TARGET_STATUSES.has(service.status)) return null;
  const parts = etParts(now);
  const todayStr = etDateString(now);
  const firstStart = Math.max(
    Math.ceil((parts.hour * 60 + parts.minute + SAME_DAY_LEAD_MINUTES) / 60) * 60,
    SAME_DAY_FIRST_START_MINUTES,
  );
  try {
    const location = await visitServiceLocation(service);
    // No usable pin: the route cannot be judged, so the guesses stay.
    if (location?.lat == null || location?.lng == null) return null;
    const { findAvailableSlots } = require('./scheduling/find-time');
    const result = await findAvailableSlots({
      lat: location.lat,
      lng: location.lng,
      durationMinutes: RESCHEDULE_WINDOW_MINUTES,
      dateFrom: todayStr,
      dateTo: todayStr,
      ...(service.technician_id ? { technicianId: service.technician_id } : {}),
      excludeServiceIds: [service.id],
      // A shared stop is not asked as a whole visit (only the staff box asks
      // that, arrival-route-visit-unit wiring test): its route_unverified
      // answer keeps the +2h/+4h guesses below.
      arrivalWindow: { serviceId: service.id },
      // Today is the only date: a Sunday route is searched too (the blackout
      // check above already covers a closed day).
      includeWeekends: true,
      // The sheet commits on-the-hour one-hour blocks; rank every hour.
      slotStepMinutes: 60,
      everyStepStart: true,
      earliestStartMin: firstStart,
      topN: Number.POSITIVE_INFINITY,
      // A tech moves a visit mid-route: today's route continues from the
      // current stop (an active stop otherwise leaves every hour unverified).
      fromActiveStop: true,
      // No Google drive times for a technician's request, the model only.
      providerTravel: false,
    });
    if (result?.error) {
      logger.warn(`[rain-out] tech route hours unavailable for ${service.id}, using the +2h/+4h guesses: ${result.error}`);
      return null;
    }
    const slots = Array.isArray(result?.slots) ? result.slots : [];
    const fits = holds
      ? (start) => holds(todayStr, { start: minutesToHHMM(start), end: minutesToHHMM(start + RESCHEDULE_WINDOW_MINUTES) })
      : null;
    const picked = pickRouteHours(slots, { todayStr, firstStart, fits });
    if (picked.length) return picked.map((hour) => routeHourOption(hour, todayStr));
    // The route keeps hours and the shift holds none of them: no hour, not a guess.
    if (fits && pickRouteHours(slots, { todayStr, firstStart }).length) return [];
    return routeJudgedFull(result, todayStr) ? [] : null;
  } catch (err) {
    logger.warn(`[rain-out] tech route hours failed for ${service.id}, using the +2h/+4h guesses: ${err.message}`);
    return null;
  }
}

// The +2h/+4h guesses stand in only when there is no route answer
// (routeSameDayOptions returns null). A route judged full offers no hour.
// `shiftChecked`: the sheet's commit obeys the technician's shift hours (every
// commit but the office's), so its hours are held to the shift (keptShiftHolds).
async function sameDayChoices(service, { shiftChecked = true } = {}) {
  const holds = shiftChecked ? await keptShiftHolds(service) : null;
  const routed = await routeSameDayOptions(service, new Date(), holds);
  if (routed !== null) return routed;
  return sameDayOptions().filter((opt) => !holds || holds(opt.date, opt.window));
}

// GATE_TECH_SHIFT_HOURS: a technician's own move refuses an hour the visit's
// technician's shift does not hold (rebooker.js rescheduleOnce, shiftLive), so
// the sheet does not offer one. Answers (date, window) => true when the shift
// holds the commit's block: the offered hour, and the later of its end and the
// start plus the visit's stored length (rowBlockMinutes); the route check
// judges one hour only. null = no technician, nothing to judge. Gate off: no
// read, and every hour is held. A failed read of the hours fails the list.
async function keptShiftHolds(service) {
  // A grouped stop commits as one unit: every member's landing is judged on
  // that member's technician (visit-groups unitShiftTest; null when ungrouped).
  const unitRefuses = await require('./visit-groups').unitShiftTest(db, service);
  if (unitRefuses) return (date, window) => !unitRefuses(date, window.start, window.end);
  if (!service.technician_id) return null;
  const shiftOf = await require('./technician-eligibility').loadTechShifts(db, { technicianIds: [service.technician_id] });
  return (date, window) => shiftHoldsBlock(shiftOf(service.technician_id, date), service, window);
}

// True when `shift` (shiftOf's answer for the technician and the date; null = no set hours, or the gate
// off) holds `row` at `window`: the window, and the later of its end and the start plus the row's stored
// length (rowBlockMinutes), which is the block the mover judges. A window with no start is not judged.
// `blockOf` is the window-rules reader of the block: rowBlockMinutes, or the mover's own for a move it can
// refuse (shiftBlockMinutes: a bound it cannot read exactly is a block no shift holds).
function shiftHoldsBlock(shift, row, window, blockOf = 'rowBlockMinutes') {
  const { startMin, endMin } = require('./scheduling/window-rules')[blockOf]({
    window_start: window.start, window_end: window.end, estimated_duration_minutes: row.estimated_duration_minutes });
  if (startMin == null) return true;
  const held = require('./technician-eligibility').shiftBounds(shift, startMin, endMin);
  return held.openMin <= startMin && held.closeMin >= endMin;
}

// Advisory overlap probe for the Quick Move sheets (owner ask 2026-08-12:
// picking a time that overlaps another appointment gave no warning until
// commit's SLOT_TAKEN). Same tech-blind predicate — occupancy.js's own
// listOccupiedWindows/windowsOverlap pair, which is the range variant of
// the SQL findConflictingVisits runs — AND the same status exclusions the
// rebooker enforces at its commit gate (rebooker.js occupancyClash:
// cancelled + completed don't occupy) so the sheet warns
// on exactly what commit would reject — an offer/commit mismatch in either
// direction is how the /book 409 dead-end loop happened. Read-only, no
// rung-1 lock (offer surface — occupancy.js EXEMPT list); the rebooker's
// locked probe stays the enforcer, this only makes the rejection visible
// BEFORE the Move tap. Warn-only by design: the sheets never disable Move
// on this data (it can be seconds stale in either direction).
// nameScope gates WHO gets identified, and defaults to nobody (fail
// closed). The probe is tech-blind by design — it must see every
// technician's rows to mirror commit (with a second technician and
// GATE_MULTI_TECH_CONFIRM on, commit probes the visit's own technician's
// route and conflictsForTarget narrows the same way) — but the payload rides two very
// different trust levels: `checkTarget` is admin-only (requireAdmin) and
// passes NAME_ALL, while `getOptions` is reachable by an assigned tech
// (GET /api/tech/services/:id/rain-out-options), so it passes its own
// technician id and every other tech's row degrades to the sheets'
// "another appointment" fallback. Window + hold status stay on every row:
// non-identifying, and they're what makes the warning actionable.
const TARGET_CONFLICT_LIMIT = 3;
const NAME_ALL = Symbol('rain-out:name-all');
// WHO IS ASKING decides who gets named — never the row's own assignment.
// The admin dispatch options route is requireTechOrAdmin with NO
// assignment check by design ("any dispatcher may rain-out a stop on a
// tech's behalf"), so scoping names to the SERVICE's technician would let
// tech A read tech B's customers just by requesting B's service (codex
// #3375 P1). Admin sees every name; the assigned tech sees their own
// stops (already visible on their route) and nothing else; anyone else,
// and any caller that forgot to identify itself, gets no names at all.
function nameScopeFor(caller, service) {
  if (caller?.isAdmin) return NAME_ALL;
  const techId = caller?.technicianId;
  if (techId && service?.technician_id && String(techId) === String(service.technician_id)) {
    return String(techId);
  }
  return null;
}
// ONE occupancy snapshot per request, filtered in memory per candidate
// window — the per-window query was O(options x route stops) round trips on
// every sheet open (codex #3375 P1). This is still the canonical mechanism,
// not a parallel one: listOccupiedWindows is occupancy.js's own range
// variant of the SAME predicate (identical status/hold/windowless
// conventions, and it precomputes endMin with the same
// estimated_duration_minutes-or-60 fallback the SQL COALESCEs), and
// windowsOverlap is the exported half-open comparison the SQL implements.
async function loadOccupancy({
  dateFrom, dateTo, nameScope = null,
  // Same status exclusions the rebooker enforces at its commit gate. The
  // generic admin slot-check passes the admin set (skipped / no_show freed)
  // so its hints agree with the save-side probe (window-rules.js).
  excludeStatuses = [...NOT_A_ROUTE_STOP_STATUSES, 'completed'],
} = {}) {
  const { listOccupiedWindows } = require('./scheduling/occupancy');
  const rows = await listOccupiedWindows({
    dateFrom,
    dateTo,
    excludeStatuses,
  });
  const canName = (row) => (nameScope === NAME_ALL
    ? true
    : !!nameScope && String(row.technician_id) === String(nameScope));
  // One customer lookup for the whole response, and only for rows this
  // caller is allowed to see named.
  const customerIds = [...new Set(rows.filter(canName).map((r) => r.customer_id).filter(Boolean))];
  const customers = customerIds.length
    ? await db('customers').whereIn('id', customerIds).select('id', 'first_name', 'last_name')
    : [];
  const nameById = new Map(customers.map((c) => [
    String(c.id),
    [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || null,
  ]));
  return { rows, canName, nameById };
}

const EMPTY_OCCUPANCY = { rows: [], canName: () => false, nameById: new Map() };

function conflictsForTarget(occupancy, serviceId, date, window, {
  routeSiblingIds = null, excludeServiceIds = null, technicianId = null,
} = {}) {
  const { windowsOverlap, techScopedConfirmActive } = require('./scheduling/occupancy');
  // Second technician (GATE_MULTI_TECH_CONFIRM, dark; hour or capacity mode): with a
  // technician named, only that route's rows and unassigned rows count —
  // findConflictingVisits' applyTechScope predicate. Gate off = tech-blind.
  const scopeTechId = technicianId != null && technicianId !== '' && techScopedConfirmActive()
    ? String(technicianId) : null;
  const startMin = hhmmToMinutes(window.start);
  const endMin = hhmmToMinutes(window.end);
  if (startMin == null || endMin == null) return [];
  const excluded = new Set((excludeServiceIds || [serviceId]).map(String));
  const rows = occupancy.rows.filter((r) => r.date === date
    && !excluded.has(String(r.id))
    && (!scopeTechId || r.technician_id == null || String(r.technician_id) === scopeTechId)
    && windowsOverlap(r.startMin, r.endMin, startMin, endMin));
  if (!rows.length) return [];
  // Partition BEFORE the cap. The sheets drop flagged siblings while
  // scope=route, so slicing in query order could spend the whole cap on
  // rows that get filtered out and leave a definite conflict unshown —
  // the same offer/commit mismatch this advisory exists to close, just
  // reintroduced by the truncation. Non-siblings first (stable within
  // each group), cap second, so a definite conflict always outranks a
  // stop that's moving with the push.
  const isSibling = (row) => !!routeSiblingIds?.has(String(row.id));
  const kept = [...rows.filter((r) => !isSibling(r)), ...rows.filter(isSibling)]
    .slice(0, TARGET_CONFLICT_LIMIT);
  const { canName, nameById } = occupancy;
  return kept.map((row) => {
    // startMin/endMin come from listOccupiedWindows, which already applied
    // the predicate's own nullable-window_end fallback — so the warning
    // quotes the span that actually blocked.
    return {
      // Row id, not customer data — the sheets never render it; it exists
      // so the route-scope merge can dedupe one stop hit by two members.
      id: String(row.id),
      windowStart: minutesToHHMM(row.startMin),
      windowEnd: minutesToHHMM(row.endMin),
      customerName: (canName(row) && row.customer_id)
        ? (nameById.get(String(row.customer_id)) || null)
        : null,
      serviceType: canName(row) ? (row.service_type || null) : null,
      // customer-NULL rows with a live reservation stamp are estimate-slot
      // holds — real occupancy, but there's no customer name to show.
      isHold: !row.customer_id && !!row.reservation_expires_at,
      // A "rest of route" same-day push shifts every remaining route stop
      // by the anchor's delta (commit() moves tail-first, so a sibling
      // vacates its window before the anchor lands on it) — an overlap
      // with a stop that's moving too is NOT a definite failure. Flagged
      // so the sheets can drop these from the warning when scope=route
      // (codex #3375 P2). Only today's rows can carry the flag: the probe
      // is date-scoped and route siblings sit on today until commit.
      isRouteSibling: isSibling(row),
    };
  });
}

// A route-scope Move commits EVERY remaining stop, and the rebooker runs
// its occupancy gate per member — so a sibling's landing window can
// SLOT_TAKEN while the anchor's own target is clear, and the route ends up
// PARTIALLY moved (the stops before the straggler already booked and
// already texted). Probing only the anchor's window left that invisible
// until it happened (codex #3375 P2), which is the same offer/commit
// mismatch this advisory exists to close, in its most expensive form.
//
// Project each member's landing window exactly the way commit() does —
// same-day: shift both bounds by the anchor's delta, or fall back to the
// anchor's own window when the stop has no parseable pair (commit's
// windowless-mover fallback); day move: keep its own window on the target
// date, and a windowless stop stays inert to the predicate. EVERY swept id
// is excluded: members moving together aren't conflicts, the same
// reasoning isRouteSibling encodes for the anchor probe. Member-vs-member
// collisions are the shapes commit documents as deliberately loud
// (pre-overlapped pairs, inverted route_order, a windowless mover) and
// stay out of scope — they can't be judged from the pre-move schedule
// anyway, since commit moves tail-first and each stop vacates before the
// next lands.
function routeScopeConflicts({ occupancy, serviceId, service, route, target }) {
  if (!route.length) return [];
  const { targetDate, isSameDay, siblingDelta, windows } = routeLandings({ service, route, target });
  const sweptIds = [...new Set([String(serviceId), ...route.map((j) => String(j.id))])];
  // Member-vs-member collisions: simulate commit()'s own sweep. commit
  // probes each member's target against every OTHER member's row — it
  // excludes only the row it is moving — so a not-yet-processed member
  // still occupies its CURRENT window and an already-processed one
  // occupies its LANDED window. Walking that same order is the only way
  // to see the shapes a projection-only comparison misses (codex #3375
  // P1): with a manual route_order that inverts time order, tail-first no
  // longer implies "vacated first", and a sibling can land on the
  // ANCHOR's still-current row while their two landings never overlap
  // each other. It also subsumes the projected-landing cases — a
  // same-day WINDOWLESS mover takes `target.window` verbatim, and two
  // siblings sharing a window collide — because whichever is processed
  // second meets the first at its landed position. These are the shapes
  // commit() documents as deliberately loud; now they are loud BEFORE the
  // tap. The reported span is the INTERSECTION: the slice contested.
  // Mirror the predicate's EFFECTIVE end: window_end is nullable and
  // occupancy.js COALESCEs it to window_start + estimated_duration_minutes
  // (60 default). Treating a null end as "windowless" would drop a row the
  // predicate says is occupied, so a member could land on it unwarned
  // (codex #3375 P1). Same derivation conflictsForTarget uses.
  const cur = (row) => {
    const start = toHHMM(row?.window_start);
    if (!start) return null;
    const end = toHHMM(row?.window_end);
    if (end) return { start, end };
    const startMin = hhmmToMinutes(start);
    if (startMin == null) return null;
    const duration = Number(row.estimated_duration_minutes) > 0
      ? Number(row.estimated_duration_minutes)
      : 60;
    return { start, end: minutesToHHMM(startMin + duration) };
  };
  const members = [
    { id: String(serviceId), current: cur(service), landing: target.window },
    ...route.map((job, i) => ({ id: String(job.id), current: cur(job), landing: windows[i] })),
  ];
  // Same order commit uses: tail-first on a same-day forward push so each
  // target window is already clear, head-first otherwise.
  const ordered = (isSameDay && siblingDelta > 0) ? [...members].reverse() : members;
  const positions = new Map(members.map((m) => [m.id, m.current]));
  const moved = new Set();
  const overlapSpans = new Map();
  for (const m of ordered) {
    const landing = m.landing;
    const lStart = landing ? hhmmToMinutes(landing.start) : null;
    const lEnd = landing ? hhmmToMinutes(landing.end) : null;
    if (lStart != null && lEnd != null) {
      for (const other of members) {
        if (other.id === m.id) continue;
        // On a DAY move a not-yet-moved member is still sitting on the old
        // date, which a target-date probe cannot match at all.
        if (!moved.has(other.id) && !isSameDay) continue;
        const pos = positions.get(other.id);
        if (!pos) continue; // windowless rows are inert to the predicate
        const pStart = hhmmToMinutes(pos.start);
        const pEnd = hhmmToMinutes(pos.end);
        if (pStart == null || pEnd == null) continue;
        // Canonical half-open predicate (occupancy.js: window_start <
        // probeEnd AND effective_end > probeStart) — not key equality,
        // which would miss 14:00-15:00 against 14:30-15:30.
        if (!(pStart < lEnd && pEnd > lStart)) continue;
        const start = minutesToHHMM(Math.max(pStart, lStart));
        const end = minutesToHHMM(Math.min(pEnd, lEnd));
        overlapSpans.set(`${start}|${end}`, { start, end });
      }
    }
    positions.set(m.id, landing);
    moved.add(m.id);
  }
  const selfCollisions = [...overlapSpans.values()].map((w) => ({
    id: `route-collision:${w.start}|${w.end}`,
    windowStart: w.start,
    windowEnd: w.end,
    customerName: null,
    serviceType: null,
    isHold: false,
    isRouteSibling: false,
    // The sheets render dedicated copy: this is two of THIS route's own
    // stops, not someone else's booking.
    isRouteSelfCollision: true,
  }));

  const anchorKey = `${target.window.start}|${target.window.end}`;
  // One external probe per DISTINCT landing window — the anchor's own
  // window is already covered by the anchor probe.
  const distinctByKey = new Map();
  for (const w of windows) {
    if (!w) continue;
    const key = `${w.start}|${w.end}`;
    if (key !== anchorKey && !distinctByKey.has(key)) distinctByKey.set(key, w);
  }
  const distinct = [...distinctByKey.values()];
  const probed = distinct.map((w) => conflictsForTarget(
    occupancy, serviceId, targetDate, w, { excludeServiceIds: sweptIds, technicianId: service.technician_id },
  ));
  const byId = new Map();
  for (const conflict of probed.flat()) {
    if (!byId.has(conflict.id)) byId.set(conflict.id, conflict);
  }
  // Self-collisions first: they're certain, where a probe result can go
  // stale between here and the tap.
  return [...selfCollisions, ...byId.values()].slice(0, TARGET_CONFLICT_LIMIT);
}
// Where a rest-of-route move lands each remaining stop (`windows`, in `route` order; null = a windowless
// stop of a day move, which lands nowhere a check can read), projected the way commit() moves them: see
// routeScopeConflicts above.
function routeLandings({ service, route, target }) {
  const targetDate = String(target.date).split('T')[0];
  const anchorDateStr = service.scheduled_date
    ? String(service.scheduled_date instanceof Date
        ? service.scheduled_date.toISOString()
        : service.scheduled_date).slice(0, 10)
    : null;
  const isSameDay = targetDate === anchorDateStr;
  const anchorStartMin = hhmmToMinutes(toHHMM(service.window_start));
  const targetStartMin = hhmmToMinutes(target.window.start);
  const siblingDelta = (isSameDay && anchorStartMin != null && targetStartMin != null)
    ? targetStartMin - anchorStartMin
    : 0;
  const windows = route.map((job) => {
    if (isSameDay) {
      const startMin = hhmmToMinutes(toHHMM(job.window_start));
      const endMin = hhmmToMinutes(toHHMM(job.window_end));
      return (startMin != null && endMin != null)
        ? { start: minutesToHHMM(startMin + siblingDelta), end: minutesToHHMM(endMin + siblingDelta) }
        : target.window;
    }
    const start = toHHMM(job.window_start);
    if (!start) return null;
    const end = toHHMM(job.window_end);
    if (end) return { start, end };
    // A day-move row with a start but NO stored end now lands behind a
    // REAL commit gate: rebooker.reschedule derives its occupancy span via
    // the canonical deriveWindowEnd (duration-or-60, the read predicate's
    // own COALESCE) and probes it, so the advisory projects the SAME
    // helper's output. Keyed on the gate's kill switch: with
    // REBOOKER_NULL_END_OCCUPANCY=off commit skips the check again and a
    // warning here would be a false "the schedule will block this move" —
    // the advisory must never disagree with what commit enforces, in
    // either direction.
    if (process.env.REBOOKER_NULL_END_OCCUPANCY === 'off') return null;
    const duration = Number(job.estimated_duration_minutes) > 0
      ? Number(job.estimated_duration_minutes)
      : 60;
    const derived = deriveWindowEnd(start, duration);
    // null = the span would cross midnight. Commit REJECTS that move
    // outright (INVALID_WINDOW — deriveWindowEnd's null-means-validation-
    // failure contract), so there is no landing to overlap-check; the
    // dispatcher gets the clear rejection at the tap instead of an
    // occupancy warning.
    return derived ? { start, end: derived } : null;
  });
  return { targetDate, isSameDay, siblingDelta, windows };
}

// GATE_TECH_SHIFT_HOURS (D4): the stops a rest-of-route move would land outside the route technician's
// shift. The technician's own commit refuses each of them (rebooker.js: an automatic move obeys the shift)
// while the other stops move and text, so the route ends up partly moved. The office's commit moves them
// and is told a line for each afterwards. The sheet's answers carry the rows, so a sheet can say so
// before the tap.
// Answers (target) => { routeShiftConflicts: [{ windowStart, windowEnd }, ...] }: one row for each such
// stop, in route order. {} (no key, the answer main gives) when the shift holds every landing, with no
// set hours, and with the gate off (loadTechShifts then reads nothing).
// `office`: the sheet whose move commits as the office. The office is told the shift line on a day the
// technician works only (dayWarningsFor: the shift is not an off day's), so an off day gives it no row.
// The technician's own move is judged on the shift whatever the day, and so is its sheet.
// Each stop is judged on the route's technician, on the hours the move gives it (shiftLanding) and its
// own stored length, as the mover judges it. A member of a visit group is not judged. A row's windowEnd
// is null for a stop with no stored end. Advisory: a read that fails is logged and gives {}, and the sheet
// opens as before.
async function routeShiftRows(service, route, { office = false, landingsFor = routeLandings } = {}) {
  const none = () => ({});
  // No other stop on the route (a visit with no technician has none, remainingRouteJobs): nothing to read.
  if (!route.length) return none;
  const unread = (err) => {
    logger.info(`[rain-out] route-scope shift probe failed for ${service.id}: ${err.message}`);
    return {};
  };
  try {
    const { loadTechShifts, isOffDay } = require('./technician-eligibility');
    const shiftOf = await loadTechShifts(db, { technicianIds: [service.technician_id] });
    if (!shiftOf(service.technician_id, etDateString())) return none;
    const workDays = office ? await db('technicians').where({ id: service.technician_id }).first('id', 'work_days') : null;
    // The block each commit judges: the technician's move is refused on the mover's block, the office is
    // told on the block read to the minute (technician-eligibility.js dayWarningsFor).
    const blockOf = office ? 'rowBlockMinutes' : 'shiftBlockMinutes';
    return (target) => {
      try {
        const { targetDate, isSameDay, windows, pushes = isSameDay } = landingsFor({ service, route, target });
        const shift = isOffDay(workDays, targetDate) ? null : shiftOf(service.technician_id, targetDate);
        const outside = route.map((job, i) => shiftLanding(job, windows[i], pushes, targetDate))
          .filter((window, i) => window && !shiftHoldsBlock(shift, route[i], window, blockOf));
        return outside.length ? { routeShiftConflicts: outside.map((w) => ({ windowStart: w.start, windowEnd: w.end })) } : {};
      } catch (err) {
        return unread(err);
      }
    };
  } catch (err) {
    unread(err);
    return none;
  }
}

// The hours a rest-of-route move gives `job` for the shift check, as commit() writes them, or null when
// this advisory does not judge the stop:
//   - a member of a visit group. The group moves as a unit through its own planner (visit-groups.js
//     moveVisitAsUnit), which the flat projection here does not follow. No visit has been made since
//     2026-10-22 (owner: appointments are no longer grouped), so these are old stops only.
//   - a stop the move leaves on its own day and its own stored hours. The route is today's, and the tapped
//     stop can be another day's (an overdue visit moved to today): `isSameDay` is about the tapped stop, so
//     each stop's own day is compared with the target's, as the mover does (rebooker.js sameDayTarget).
//     "Its own hours" is the mover's test too (hoursChangedBy: a stored time with seconds is a change). A
//     stop the office placed outside the shift stays the office's.
// The hours are commit()'s: the push (`pushed`, routeLandings) when the target is the tapped stop's day, the
// stop's own hours when it is not. A start with no stored end is still judged, on the stored length,
// whatever the overlap advisory reads of that row (REBOOKER_NULL_END_OCCUPANCY is the occupancy check's
// switch, not the shift's). No start: no hours to judge (shiftHoldsBlock).
function shiftLanding(job, pushed, isSameDay, targetDate) {
  if (job.visit_id) return null;
  const landed = isSameDay ? pushed : { start: toHHMM(job.window_start), end: toHHMM(job.window_end) };
  const keepsDay = dateOnlyString(job.scheduled_date) === targetDate;
  const written = !keepsDay || require('./scheduling/window-rules').hoursChangedBy({ window_start: landed.start, window_end: landed.end }, job);
  return written ? landed : null;
}

/**
 * Advisory overlap check for a sheet-picked target (the admin sheet's
 * custom time re-checks on every date/hour change). Never blocks anything —
 * commit's locked probe is the enforcer.
 */
async function checkTarget({ serviceId, target, caller = null, reasonCode = null }) {
  if (!target?.date || !target.window?.start || !target.window?.end) {
    return { ok: false, reason: 'bad_target' };
  }
  const service = await db('scheduled_services')
    .where({ id: serviceId })
    // window_end too: the route-scope simulation needs the anchor's CURRENT
    // occupied span, not just its start — a sibling can land on the row the
    // anchor has not vacated yet.
    .first('id', 'technician_id', 'scheduled_date', 'window_start', 'window_end',
      'estimated_duration_minutes', 'route_order', 'is_recurring', 'customer_id');
  if (!service) return { ok: false, reason: 'not_found' };
  // Route siblings flagged (not excluded) so one response serves both
  // scopes — the sheet filters by its live scope toggle without refetching.
  const route = await remainingRouteJobs(service.technician_id, etDateString(), serviceId, service, reasonCode);
  const targetDate = String(target.date).split('T')[0];
  // Fail-open exactly as before: a snapshot failure hides the badges, it
  // never blocks the sheet.
  let occupancy = EMPTY_OCCUPANCY;
  try {
    occupancy = await loadOccupancy({
      dateFrom: targetDate, dateTo: targetDate, nameScope: nameScopeFor(caller, service),
    });
  } catch (err) {
    logger.info(`[rain-out] occupancy snapshot failed for ${serviceId} ${targetDate}: ${err.message}`);
  }
  const conflicts = conflictsForTarget(occupancy, serviceId, targetDate, target.window, {
    routeSiblingIds: new Set(route.map((j) => String(j.id))),
    // Commit keeps the visit's technician and probes that route (second
    // technician, gate-scoped in conflictsForTarget), so the warning does too.
    technicianId: service.technician_id,
  });
  // Returned alongside (not merged): the sheet shows these only while the
  // scope toggle is on "this + rest of route", the one case commit moves
  // them. Best-effort — a probe failure degrades to the anchor-only
  // warning rather than blocking the sheet.
  let routeConflicts = [];
  try {
    routeConflicts = routeScopeConflicts({ occupancy, serviceId, service, route, target });
  } catch (err) {
    logger.info(`[rain-out] route-scope conflict probe failed for ${serviceId}: ${err.message}`);
  }
  // The one caller is the office's sheet (admin-dispatch target-check), whose move commits as the office:
  // the tapped stop's own shift line, and the rows of the rest of the route. The line is about the window
  // the commit books (bookedTarget: a recurring visit's day move lands on the hour), as commit() reads it.
  const booked = bookedTarget(service, { date: targetDate, window: target.window }, dateOnlyString(service.scheduled_date) || etDateString());
  const [shiftWarning] = await pickedShiftLines([movedShiftAsk(service, targetDate, booked.window)], caller);
  const picked = { ...target };
  await require('./customer-day-move').addToSheet(service, [picked], { caller, occupancy, office: true, wholeDay: true });
  return {
    ok: true, conflicts, routeConflicts, ...(shiftWarning ? { shiftWarning } : {}),
    ...(await routeShiftRows(service, route, { office: true }))(target),
    customerDay: picked.customerDay,
  };
}

// GATE_TECH_SHIFT_HOURS (D4): the shift line an office save states, asked before the save for each hour
// the office picked or its sheet offers: "<Name>'s shift is 8:00 AM to 6:00 PM. This visit is outside those
// hours." `asks` is [{ technicianId, date, block }], `block` the visit as the save would leave it (pickedBlock);
// the answer has one entry for each ask, in order: the line, or null. It is the office reader's own answer
// (technician-eligibility.js shiftLinesFor): the shift line alone, none on a day the technician does not
// work (the shift is not that day's), none for a time it cannot read, no read with the gate off, and one
// pair of reads for each technician asked about. No technician: no line. Advisory: a failure is logged
// and gives no line. `caller` is who asks: an ask the caller may not make (mayAskShiftOf) reads nothing
// and has no line.
async function pickedShiftLines(asks, caller) {
  const lines = asks.map(() => null);
  const idOf = (ask) => (ask.technicianId && mayAskShiftOf(caller, ask.technicianId) ? String(ask.technicianId) : null);
  for (const technicianId of new Set(asks.map(idOf).filter(Boolean))) {
    const own = asks.map((_ask, i) => i).filter((i) => idOf(asks[i]) === technicianId);
    try {
      const told = await require('./technician-eligibility').shiftLinesFor(technicianId, own.map((i) => asks[i]));
      own.forEach((i, n) => { lines[i] = told[n] || null; });
    } catch (err) {
      logger.info(`[rain-out] picked-hour shift line failed for technician ${technicianId}: ${err.message}`);
    }
  }
  return lines;
}

// Whose shift a caller may ask about before a save: an admin any technician's, a technician its own.
// The line names the technician and the shift's hours (today's follow the clock-in), and these reads
// change nothing, so a technician-role login never learns another technician's hours from them,
// whatever GATE_TECH_LOGIN_PRIVACY says. No caller: no one's. The two ids are compared as uuids, not as
// text: slot-check takes an id in capitals, in braces or with no hyphens (Joi.guid), and so does PostgreSQL.
const uuidDigits = (id) => String(id).toLowerCase().replace(/[{}-]/g, '');
const mayAskShiftOf = (caller, technicianId) => caller?.isAdmin === true
  || (caller?.technicianId != null && uuidDigits(caller.technicianId) === uuidDigits(technicianId));

// A visit as a save of the picked window would leave it: that window, and the visit's length.
const pickedBlock = (window, minutes) => ({ window_start: window.start, window_end: window.end, estimated_duration_minutes: minutes });

// The ask about a visit a Quick Move would land on `date` at `window`: the visit's technician, and the
// window with the visit's stored length. A stop that keeps its day and its hours is not asked about (no
// technician, no line): the mover states no shift line for it either (rebooker: hoursChangedBy).
function movedShiftAsk(service, date, window) {
  const keeps = String(date) === dateOnlyString(service.scheduled_date)
    && !require('./scheduling/window-rules').hoursChangedBy({ window_start: window.start, window_end: window.end }, service);
  return { technicianId: keeps ? null : service.technician_id, date, block: pickedBlock(window, service.estimated_duration_minutes) };
}

// The office's sheet states the shift line of each hour it offers (pickedShiftLines), as `shiftWarning` on
// the option. A technician's own options are held to the shift already (sameDayChoices, findRescheduleOptions).
async function tellOfferedShiftLines(service, options, { initiatedBy, caller }) {
  if (initiatedBy !== 'admin') return;
  const lines = await pickedShiftLines(options.map((opt) => movedShiftAsk(service, opt.date, opt.window)), caller);
  options.forEach((opt, i) => { if (lines[i]) opt.shiftWarning = lines[i]; });
}

// The asks of the pickers' check: each picked slot with the length a save of it leaves the visit. A new
// appointment, and an edit of the length (`durationEdit`, the edit form: update-details writes the form's
// length; the same flag as on the best-times read), are judged on the length sent. A move of a visit that
// exists (`serviceId`) keeps the visit's stored length, and the calendars send the booked window's span as
// the length: a 90-minute visit in a one-hour window works past that window. So a move is judged on the
// stored length, and on its window alone when the visit has none, as the save judges it.
async function pickedSlotAsks(slots, caller) {
  const stored = await storedLengths(slots, caller);
  // The read of the lengths failed: a move's length is not known, so that slot is not asked about (no
  // technician, no line). A line on the length sent could disagree with the save.
  const unread = (p) => stored === null && !!p.serviceId && !p.durationEdit;
  const moved = (p) => !p.durationEdit && !!stored && stored.has(uuidDigits(p.serviceId));
  const lengthOf = (p) => (moved(p) ? stored.get(uuidDigits(p.serviceId)) : p.durationMinutes);
  return slots.map((p) => ({ technicianId: unread(p) ? null : p.technicianId, date: p.date, block: pickedBlock(p.window, lengthOf(p)) }));
}

// GATE_TECH_SHIFT_HOURS: the stored length of each visit a picked slot moves, keyed as uuidDigits reads its
// id. One read, and only for a slot that can get a line and is a move: it names a visit, it is no edit of
// the length, and it names a technician the caller may ask about. The gate off, or no such slot: no read.
// A failed read is logged and gives null: no move of the check gets a line (pickedSlotAsks). A technician
// caller gets the length of its own visits only (mayAskShiftOf on the visit's technician): a line that
// appears or not at a picked hour would tell the stored length of any visit whose id it sends. Another
// technician's visit is judged on the length sent, as a visit that is not found.
async function storedLengths(slots, caller) {
  const lengths = new Map();
  const ids = [...new Set(slots
    .filter((p) => p.serviceId && !p.durationEdit && p.technicianId && mayAskShiftOf(caller, p.technicianId))
    .map((p) => String(p.serviceId)))];
  if (!ids.length || !require('../config/feature-gates').techShiftHoursLive()) return lengths;
  try {
    const rows = await db('scheduled_services').whereIn('id', ids).select('id', 'technician_id', 'estimated_duration_minutes');
    rows.filter((row) => mayAskShiftOf(caller, row.technician_id))
      .forEach((row) => lengths.set(uuidDigits(row.id), row.estimated_duration_minutes));
  } catch (err) {
    logger.info(`[slot-check] stored visit lengths not read: ${err.message}`);
    return null;
  }
  return lengths;
}

// Batch advisory probe for the generic date/time pickers (edit, reschedule,
// create, bulk move) — the picker-agnostic sibling of checkTarget. No route
// simulation: each target is just a date + window checked against the same
// tech-blind occupancy snapshot commit enforces, minus the caller-supplied
// excludeServiceIds (the visit being edited, or a whole bulk selection so
// intra-selection overlap isn't reported). Warn-only everywhere it renders:
// none of these surfaces block saving on this data. Always on — the former
// GATE_SLOT_CONFLICT_HINTS dark gate was removed (owner ruling 2026-08-27:
// conflicts are advisory everywhere and nothing about them is gated).
const SLOT_CHECK_TARGET_CAP = 25;
const SLOT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const ARRIVAL_SLOT_FIELDS = Joi.object({
  serviceId: Joi.string().guid().allow(null),
  technicianId: Joi.string().guid().allow(null),
  customerId: Joi.string().guid().allow(null),
  propertyId: Joi.string().guid().allow(null),
  durationMinutes: Joi.number().positive().allow(null),
}).unknown(true).prefs({ convert: false });

async function checkSlots({ targets, caller = null } = {}) {
  if (!Array.isArray(targets) || targets.length === 0) return { ok: false, reason: 'bad_target' };
  if (targets.length > SLOT_CHECK_TARGET_CAP) return { ok: false, reason: 'too_many_targets' };
  const parsed = [];
  for (const t of targets) {
    const date = t?.date != null ? String(t.date).split('T')[0] : null;
    if (!date || !SLOT_DATE_RE.test(date)) return { ok: false, reason: 'bad_target' };
    // Same window requirement as checkTarget: both bounds, parseable HH:MM.
    if (hhmmToMinutes(t?.window?.start) == null || hhmmToMinutes(t?.window?.end) == null) {
      return { ok: false, reason: 'bad_target' };
    }
    if (ARRIVAL_SLOT_FIELDS.validate(t).error) return { ok: false, reason: 'bad_target' };
    parsed.push({
      date,
      window: { start: t.window.start, end: t.window.end },
      excludeServiceIds: Array.isArray(t?.excludeServiceIds) ? t.excludeServiceIds.map(String) : [],
      serviceId: t.serviceId,
      technicianId: t.technicianId,
      customerId: t.customerId,
      propertyId: t.propertyId,
      durationMinutes: t.durationMinutes,
      durationEdit: t.durationEdit === true,
    });
  }
  // No service in hand, so nameScopeFor degrades to admin-or-nobody: admins
  // see full names, everyone else (including techs) gets window-only rows.
  const nameScope = nameScopeFor(caller, null);
  // One snapshot per DISTINCT date, shared across every target on that day.
  const occupancyByDate = new Map();
  await Promise.all([...new Set(parsed.map((p) => p.date))].map(async (date) => {
    // Fail-open exactly like checkTarget: a snapshot failure hides the
    // hints for that date, it never fails the request.
    let occupancy = EMPTY_OCCUPANCY;
    try {
      // ADMIN_OCCUPANCY_EXCLUDE_STATUSES: a skipped / no-show row has freed
      // its slot on the save-side probe, so it must not draw a hint here.
      const { ADMIN_OCCUPANCY_EXCLUDE_STATUSES } = require('./scheduling/window-rules');
      occupancy = await loadOccupancy({
        dateFrom: date, dateTo: date, nameScope, excludeStatuses: ADMIN_OCCUPANCY_EXCLUDE_STATUSES,
      });
    } catch (err) {
      logger.info(`[slot-check] occupancy snapshot failed for ${date}: ${err.message}`);
    }
    occupancyByDate.set(date, occupancy);
  }));
  // results[i] answers targets[i] — the bulk bars rely on the alignment.
  const { arrivalWindowRoutingEnabled, checkArrivalPlacement } = require('./scheduling/arrival-route');
  // One Google budget for the whole batch (up to 25 checks at once), so an
  // admin's batch keeps the per-request limit and buys a shared leg once
  // (the pickers' route check). A technician's checks never use it.
  const batchBudget = require('./scheduling/hint-road-times').createPickerBudget();
  const results = await Promise.all(parsed.map(async (p) => {
    if (p.serviceId && arrivalWindowRoutingEnabled()) {
      try {
        const fit = await checkArrivalPlacement({
          serviceId: p.serviceId, date: p.date, technicianId: p.technicianId,
          windowStart: p.window.start, windowEnd: p.window.end,
          durationMinutes: p.durationMinutes, excludeServiceIds: p.excludeServiceIds,
          // The warning names the stop, window and minutes (no customer
          // name, so a technician's row reads the same).
          detail: true,
          // GATE_TECH_SHIFT_HOURS: the route's shift end is read only for a technician whose hours the
          // caller may ask about (mayAskShiftOf): an admin any, a technician its own and only when the
          // slot names it. Otherwise a `shift_end` answer would tell another technician's hours.
          shiftHours: caller?.isAdmin === true || (!!p.technicianId && mayAskShiftOf(caller, p.technicianId)),
          // The pickers' Google road times are staff-only: a technician's
          // check stays on the model. Counted against the admin who asked
          // (picker-road-spend.js).
          roads: caller?.isAdmin === true,
          roadSpender: caller?.isAdmin === true ? caller.technicianId || null : null,
          pickerBudget: batchBudget,
        });
        return { conflicts: fit.feasible ? [] : [{ id: p.serviceId, warning: fit.warning, reason: fit.reason }] };
      } catch (err) {
        logger.info(`[slot-check] arrival route snapshot failed: ${err.message}`);
        return { conflicts: [{ warning: 'Could not verify arrival windows. Review the route before driving it.', reason: 'route_unverified' }] };
      }
    }
    return {
      conflicts: conflictsForTarget(occupancyByDate.get(p.date), null, p.date, p.window, {
        excludeServiceIds: p.excludeServiceIds,
        technicianId: p.technicianId,
      }),
    };
  }));
  // The office's shift line and live Bad Pair advisory for each picked slot.
  const enriched = await attachSlotAdvisories(results, parsed, caller);
  return { ok: true, results: enriched };
}

async function attachSlotAdvisories(results, parsed, caller) {
  const [lines, badPairs] = await Promise.all([
    pickedShiftLines(await pickedSlotAsks(parsed, caller), caller),
    badPairWarningsForSlots(parsed, caller),
  ]);
  return results.map((result, i) => ({
    ...result,
    ...(lines[i] ? { shiftWarning: lines[i] } : {}),
    ...(badPairs[i] ? { badPairWarning: badPairs[i] } : {}),
  }));
}

async function badPairWarningsForSlots(parsed, caller) {
  const { sharedArrivalWindowsLive } = require('./scheduling/shared-arrival-windows');
  if (!sharedArrivalWindowsLive()) return parsed.map(() => null);
  const { checkBadPairWarning } = require('./scheduling/bad-pair-warning');
  const isAdmin = caller?.isAdmin === true;
  return Promise.all(parsed.map((p) => {
    const allowed = isAdmin || (Boolean(p.technicianId) && mayAskShiftOf(caller, p.technicianId));
    if (!allowed) return null;
    return checkBadPairWarning(db, {
      date: p.date,
      windowStart: p.window.start,
      windowEnd: p.window.end,
      serviceId: p.serviceId,
      technicianId: p.technicianId,
      customerId: isAdmin ? p.customerId : null,
      propertyId: isAdmin ? p.propertyId : null,
      durationMinutes: p.durationMinutes,
      durationEdit: p.durationEdit === true,
      excludeServiceIds: p.excludeServiceIds,
    }).catch(() => null);
  }));
}

/**
 * Everything the tech sheet needs in one fetch: same-day windows,
 * route-scored day options with rain badges, the remaining-route count
 * for the scope toggle, and today's outlook for the header. The sheet fetches
 * this before the dispatcher picks a reason, so `reasonCode` is optional; none
 * means the full route list (only a rain move is filtered). `initiatedBy` is the
 * actor the sheet's commit will record (as in commit(): 'tech', or 'admin' from
 * the dispatch board). The office's commit does not obey the technician's shift
 * hours, so only a sheet that commits as someone else is held to them.
 */
async function getOptions(serviceId, { caller = null, reasonCode, initiatedBy = 'tech', wholeDay } = {}) {
  const service = await loadServiceWithCustomer(serviceId);
  if (!service) return { ok: false, reason: 'not_found' };

  const todayStr = etDateString();
  // Owner blackout: when TODAY is blocked, the "later today" choices must
  // not be offered (findRescheduleOptions covers tomorrow onward; same-day
  // candidates are built here). Fail-open helper.
  const { isBlackoutDate } = require('./scheduling/blackout-dates');
  const sameDay = (await isBlackoutDate(todayStr)) ? [] : await sameDayChoices(service, { shiftChecked: initiatedBy !== 'admin' });

  // probeSpanMinutes: 60 — the sheet OFFERS what commit() actually BOOKS
  // (the on-the-hour one-hour block), not the visit's stored span: a 2h
  // stored window would hide bookable options and a sub-hour one would
  // offer slots the commit then SLOT_TAKENs (codex P2).
  const dayOptionsRaw = await SmartRebooker.findRescheduleOptions(serviceId, 'weather_rain', {
    probeSpanMinutes: 60,
    travelGap: true,
    // Route-checked day list: the route check buys Google road times
    // only for an admin caller; the tech route (isAdmin: false) and a call
    // with no caller stay on the estimate.
    caller,
    // GATE_TECH_SHIFT_HOURS: the options are held to the kept technician's
    // shift unless the commit is the office's.
    initiatedBy,
  });

  // Rain badges — best effort, never blocking. Customer coords first,
  // falling back to nothing (options render without percentages).
  // Each option shows the chance for ITS hour (the same hourly forecast and
  // window rule as New Appointment's chips, find-time-hints rainForWindow);
  // the whole-day number is only the fallback when the hourly feed has no
  // reading for that hour, and the header's "today" line.
  let outlook = null;
  let hourly = null;
  let weatherAlerts = [];
  try {
    const alertsPromise = typeof weatherForecast.getNwsActiveAlerts === 'function'
      ? weatherForecast.getNwsActiveAlerts(service.customer_latitude, service.customer_longitude).catch(() => null)
      : Promise.resolve(null);
    let rawAlerts = null;
    [outlook, hourly, rawAlerts] = await Promise.all([
      getDailyRainOutlook(service.customer_latitude, service.customer_longitude),
      getHourlyRainOutlook(service.customer_latitude, service.customer_longitude).catch(() => null),
      alertsPromise,
    ]);
    if (Array.isArray(rawAlerts)) {
      weatherAlerts = rawAlerts.filter((a) => a.moveTrigger || QUICK_MOVE_ALERT_CATEGORIES.has(a.category));
    }
  } catch (err) {
    logger.info(`[rain-out] outlook lookup failed for ${serviceId}: ${err.message}`);
  }
  // Required here, not at the top: find-time-hints loads this module.
  const { rainForWindow } = require('./scheduling/find-time-hints');
  const optionRain = (date, window) => {
    const hourChance = rainForWindow(hourly, date, window.start, window.end);
    if (hourChance != null) return { rainChance: hourChance, rainScope: 'hour' };
    const dayChance = outlook?.[date]?.rainChance ?? null;
    return { rainChance: dayChance, rainScope: dayChance == null ? null : 'day' };
  };
  // "Later today" has the header's whole-day number already: hourly or nothing.
  for (const opt of sameDay) {
    const rain = optionRain(opt.date, opt.window);
    opt.rainChance = rain.rainScope === 'hour' ? rain.rainChance : null;
  }

  const days = (dayOptionsRaw || []).slice(0, 3).map((opt) => {
    // Book the tighter on-the-hour slot, but re-derive the display string from
    // it so the pill matches what actually gets scheduled (the rebooker's own
    // suggestedWindow.display is the wider 2-3h arrival range).
    const window = oneHourWindow(opt.suggestedWindow.start);
    return {
      kind: 'day',
      date: opt.date,
      window,
      display: `${opt.displayDate}, ${displayWindow(window)}`,
      ...optionRain(opt.date, window),
      shortForecast: outlook?.[opt.date]?.shortForecast ?? null,
      ...(opt.dayAlreadyLate === true ? { dayAlreadyLate: true } : {}),
      // What the route-checked day adds to the drive (rebooker driveMinutes), shown as "+N min drive" on both
      // sheets like the same-day choices (route-dispatcher audit D). A day the check did not price has no key.
      ...(Number.isFinite(opt.driveMinutes) ? { driveMinutes: opt.driveMinutes } : {}),
    };
  });

  const route = await remainingRouteJobs(service.technician_id, todayStr, serviceId, service, reasonCode);

  // Overlap advisory on the same-day presets: +2h/+4h are pure clock
  // offsets with no occupancy input, so they can land on a booked stop.
  // Day options skip the ANCHOR probe — findRescheduleOptions already
  // filters its candidates against the same predicate (rebooker.js
  // candidate clash check), so the anchor's own window arrives
  // conflict-free — but that check only ever saw the anchor, so they still
  // need the route-scope probe below. Route siblings are flagged, not
  // dropped — the sheet filters by its scope toggle (a route-scope
  // same-day push shifts them too). Best-effort: a probe failure renders
  // the pill without a badge, never blocks the sheet (same fail-open
  // posture as the rain badges).
  const routeSiblingIds = new Set(route.map((j) => String(j.id)));
  // ONE snapshot covering every date this payload annotates — today's
  // presets plus the day options — instead of a query per option per route
  // stop (codex #3375 P1). Fail-open in one place: no snapshot, no badges.
  const annotatedDates = [todayStr, ...days.map((d) => d.date)].filter(Boolean).sort();
  let occupancy = EMPTY_OCCUPANCY;
  try {
    occupancy = await loadOccupancy({
      dateFrom: annotatedDates[0],
      dateTo: annotatedDates[annotatedDates.length - 1],
      nameScope: nameScopeFor(caller, service),
    });
  } catch (err) {
    logger.info(`[rain-out] occupancy snapshot failed for ${serviceId}: ${err.message}`);
  }
  // GATE_TECH_SHIFT_HOURS: the stops a rest-of-route move would land outside the shift (routeShiftRows).
  const shiftRows = await routeShiftRows(service, route, { office: initiatedBy === 'admin' });
  const withRoute = ({ date, window }) => ({
    routeConflicts: routeScopeConflicts({ occupancy, serviceId, service, route, target: { date, window } }), ...shiftRows({ date, window }),
  });
  for (const opt of sameDay) {
    opt.conflicts = conflictsForTarget(occupancy, serviceId, opt.date, opt.window, {
      routeSiblingIds, technicianId: service.technician_id,
    });
    // What the shifted rest-of-route would land on — shown only while the
    // sheet's scope toggle is on "rest of route".
    Object.assign(opt, withRoute(opt));
  }

  // Day options need the route-scope probe too (codex #3375 P1): the
  // rebooker's candidate filter cleared the ANCHOR's window on that date
  // and nothing else, but a route-scope day move carries every remaining
  // stop onto the same date keeping its own window — and that date is a
  // different day's schedule the candidate check never looked at. Without
  // this the tech picks a "clean" Thursday, commit moves and texts the
  // early stops, then SLOT_TAKENs on the sibling. Probed concurrently:
  // one batch per option instead of days × route round-trips.
  for (const opt of days) {
    Object.assign(opt, withRoute(opt));
  }
  await tellOfferedShiftLines(service, [...sameDay, ...days], { initiatedBy, caller });
  // "All of this customer's stops" (GATE_QUICKMOVE_CUSTOMER_DAY).
  const customerDay = await require('./customer-day-move').addToSheet(service, [...sameDay, ...days], { caller, occupancy, office: initiatedBy === 'admin', wholeDay });

  // Custom-reason availability for the sheet: the option renders only when
  // the gate is on AND the template row is live — a missing/disabled row
  // would send every Move into commit()'s custom_message_unavailable
  // rejection, so hide the option instead. The sheet's live 2-segment
  // counter is SERVER-rendered (previewMovedSms, called by the
  // sms-preview route) — the client keeps no render mirrors (codex r9
  // P1), so no compose payload is served here.
  let customCompose = null;
  if (customReasonEnabled()) {
    const row = await db('sms_templates')
      .where({ template_key: CUSTOM_TEMPLATE_KEY })
      .first('is_active');
    if (row && row.is_active !== false) {
      customCompose = { maxSegments: MOVED_SMS_MAX_SEGMENTS };
    }
  }

  return {
    ok: true,
    service: {
      id: service.id,
      serviceType: service.service_type,
      status: service.status,
      scheduledDate: service.scheduled_date,
      window: { start: service.window_start, end: service.window_end },
      customerFirstName: service.first_name || null,
      hasPhone: !!service.phone,
    },
    today: {
      date: todayStr,
      rainChance: outlook?.[todayStr]?.rainChance ?? null,
      shortForecast: outlook?.[todayStr]?.shortForecast ?? null,
      ...(weatherAlerts.length ? { weatherAlerts } : {}),
    },
    sameDay,
    days,
    remainingRouteCount: route.length, customerDay,
    // Both sheets render the non-weather reason chips only when the gate is
    // on — the server is still the enforcer (commit() rejects the codes).
    extraReasonsEnabled: extraReasonsEnabled(),
    customReasonEnabled: customReasonEnabled(),
    customCompose,
    // "Let the customer pick a day".
    customerPick: await customerPickOffer(service),
  };
}

// Forecast decoration gets this long per stop before the SMS goes out
// without it — the copy is optional, the tech's response is not.
const FORECAST_DECORATION_TIMEOUT_MS = 1500;

// The landed-state link re-check every notified Quick Move send runs before
// it renders anything (see sendMovedSms's own header comment, kept there):
// a prebuiltSms carrying a body (Custom) or a v3/url key (preset+note) —
// i.e. commit() pre-measured something — re-validates that MEASURED url
// through pinnedUrl (the builder's full eligibility, including the C3/C6
// dead-link move-window guard, judged on the POST-move/landed row); a call
// with no pre-move measurement at all mints/looks up fresh. Extracted
// verbatim out of sendMovedSms to keep its branching from growing past its
// pre-round-5 baseline (AGENTS.md: extract new decision paths into small
// named helpers rather than grow an already-flagged function) — no
// behavior change.
async function resolveLandedMovedSms(prebuiltSms, serviceId, customer) {
  if (prebuiltSms?.body || (prebuiltSms && 'url' in prebuiltSms)) {
    return prebuiltSms.url
      ? (await buildRescheduleLink(serviceId, { customerId: customer.id, pinnedUrl: prebuiltSms.url })).url
      : null;
  }
  return (await buildRescheduleLink(serviceId, { customerId: customer.id })).url;
}

function resolveMoveWeatherContext({ reasonCode, isSameDay, todayStr, sourceDate, outlook, now = new Date() }) {
  const sourceYmd = sourceDate ? require('../utils/date-only').dateOnlyString(sourceDate) : null;
  const isDayBefore = Boolean(sourceYmd && sourceYmd > todayStr);
  const todayChance = outlook?.[todayStr]?.rainChance ?? null;
  const sourceChance = isDayBefore ? (outlook?.[sourceYmd]?.rainChance ?? null) : todayChance;
  const weatherLead = composeWeatherLead({
    reasonCode,
    isSameDay: isDayBefore ? false : isSameDay,
    hour: etParts(now).hour,
    todayChance,
    isDayBefore,
    sourceDate: sourceYmd,
    sourceChance,
    todayStr,
  });
  const reasonClause = composeReasonClause({
    reasonCode,
    isDayBefore,
    sourceDate: sourceYmd,
    todayStr,
  });
  return { baseChance: sourceChance, weatherLead, reasonClause, isDayBefore };
}

async function deliverMovedSms({
  renderOnly, customer, body, serviceId, chosen, dayRung, operatorInitiated, renderedKey, reasonCode, actorUserId, legacyRendered, notificationEventKey = null, stamp, sendArgs,
}) {
  const metadata = {
    original_message_type: renderedKey,
    reason_code: publicMoveReasonCode(reasonCode),
    ...(actorUserId ? { adminUserId: actorUserId } : {}),
    ...(notificationEventKey ? { notificationEventKey } : {}),
    templateKey: legacyRendered ? 'rain_out_moved' : renderedKey,
    ...dayRung.metadata,
    ...stamp({ body, dayOnly: Boolean(dayRung.body) }),
  };
  if (renderOnly) {
    return {
      sent: false,
      rendered: true,
      body,
      renderedKey,
      templateKey: metadata.templateKey,
      metadata,
      chosen,
      dayRungSendArgs: dayRung.sendArgs,
    };
  }
  const result = await sendCustomerMessage({
    to: customer.phone,
    body,
    channel: 'sms',
    audience: 'customer',
    purpose: 'appointment',
    customerId: customer.id,
    appointmentId: String(serviceId),
    enforceMoveHold: true,
    ...renderedSlotArg(chosen),
    ...dayRung.sendArgs, ...sendArgs,
    identityTrustLevel: 'phone_matches_customer',
    ...(operatorInitiated ? { operatorInitiated: true } : {}),
    metadata,
  });
  if (result?.blocked || result?.sent === false) {
    return { sent: false, reason: result.code || result.reason || 'blocked' };
  }
  if (!isRealProviderSend(result)) {
    return { sent: false, reason: result?.providerMessageId || 'send_suppressed' };
  }
  return { sent: true, auditLogId: result.auditLogId };
}

// `day` (customer-day-move.js): its stamp records what each of several stops was told, its sendArgs go to the sender.
const ONE_STOP_TEXT = { stamp: () => ({}), sendArgs: {} };

async function sendMovedSms({ job, customer, reasonCode, chosen, serviceId, customerNote = null, actorUserId = null, forecastHealth = { degraded: false }, operatorInitiated = false, prebuiltSms = null, sourceDate = null, renderOnly = false, now = new Date(), notificationEventKey = null, day }) {
  if (!customer?.phone) return { sent: false, reason: 'no_phone' };

  const isCustom = reasonCode === CUSTOM_REASON;

  // Moved-first means the new slot is already booked — no confirmation
  // reply to ask for. Adjustments self-serve through the same tokenized
  // /reschedule link the 72h/24h reminders send. A capped move reuses what
  // commit() built for its pre-move segment check. The no-link fallback is
  // NOT always shorter than the linked clause (codex round-3 P2: a short-
  // domain shortlink config, or a short legacy code, can make the link
  // clause shorter than the fixed reply fallback) — commit() measures BOTH
  // variants against the cap before the move commits, so a revocation swap
  // below is safe in either direction; never re-derive that assumption
  // here. See resolveLandedMovedSms for the actual re-check.
  const { stamp, sendArgs } = { ...ONE_STOP_TEXT, ...day };
  const rescheduleUrl = await resolveLandedMovedSms(prebuiltSms, serviceId, customer);
  // gate_locked carries the portal fix-it nudge ahead of the reschedule
  // clause on whichever rung renders — the customer must hear how to fix
  // next time's access even when v3 is absent and v2 falls in.
  const gateAccessClause = reasonCode === 'gate_locked' ? GATE_ACCESS_CLAUSE : '';
  const altClause = gateAccessClause + (rescheduleUrl
    ? ` Need a different time? Reschedule online: ${rescheduleUrl}`
    : ' Need a different time? Reply to this message.');
  // Stamped service-address coordinates/zip beat the customer profile —
  // same precedence as track-transitions and gps-arrival-detector — so a
  // rain-out at a secondary property quotes THAT address's forecast.
  const lat = job.lat ?? customer.latitude;
  const lng = job.lng ?? customer.longitude;
  const zip = job.service_address_zip || customer.zip;

  // A non-weather move makes no weather claims: no forecast link and no
  // NWS decoration below — the fixed operational lead (or the dispatcher's
  // custom message) is the whole story.
  const forecastLink = (isExtraReason(reasonCode) || isCustom) ? null : forecastLinkForZip(zip);
  const forecastClause = forecastLink ? `\n\nYour local forecast: ${forecastLink}` : '';

  // Forecast decoration is fail-open (same rule as the options sheet):
  // any NWS problem renders the generic lead, never blocks the SMS.
  // Daily gives the lead its today-number; hourly scores the actual
  // booked arrival window so the better-day clause can say morning vs
  // afternoon. Fetched in parallel, capped by the per-commit decoration
  // budget: one slow pair marks the whole rain-out degraded so a
  // route-scope move never queues per-stop NWS waits in front of the
  // tech's response (the grid cache makes healthy repeats instant).
  const todayStr = etDateString(now);
  const isSameDay = String(chosen.date) === todayStr;
  let outlook = null;
  let hourly = null;
  if (lat != null && lng != null && !forecastHealth.degraded && !isExtraReason(reasonCode) && !isCustom) {
    const fetched = await Promise.race([
      Promise.all([
        getDailyRainOutlook(lat, lng).catch(() => null),
        getHourlyRainOutlook(lat, lng).catch(() => null),
      ]),
      new Promise((resolve) => { setTimeout(resolve, FORECAST_DECORATION_TIMEOUT_MS).unref?.(); }),
    ]);
    if (fetched) {
      [outlook, hourly] = fetched;
    } else {
      forecastHealth.degraded = true;
    }
  }
  const { baseChance: todayChance, weatherLead, reasonClause } = resolveMoveWeatherContext({
    reasonCode, isSameDay, todayStr, sourceDate, outlook, now,
  });
  const newChance = outlook?.[String(chosen.date)]?.rainChance ?? null;
  const windowChance = windowRainChance(hourly, String(chosen.date), chosen.window?.start);

  const sharedVars = {
    first_name: customer.first_name || 'there',
    service_type: formatQuickMoveServiceLabel(job.service_type),
    new_option: customerArrivalOption(chosen.date, chosen.window, job.dayText),
  };
  // v2/legacy only — v3's link_clause replaces both (the page the link
  // opens carries the forecast, so a second weather.gov URL is redundant).
  const longFormVars = { alt_clause: altClause, forecast_clause: forecastClause };
  const renderContext = {
    workflow: 'tech_rain_out',
    entity_type: 'scheduled_service',
    entity_id: serviceId,
  };

  // Template ladder, newest first. Each rung falls through ONLY when its
  // ROW is absent (a rolled-back migration) — an existing-but-disabled row
  // is the ops kill switch and must stop the send, not reroute it to older
  // copy. original_message_type must track whichever rung rendered, since
  // twilio.js keys its per-template kill switch on it (the #2891 lesson:
  // stamping a retired key suppresses every send as a sentinel "success").
  //
  //   v3 (GATE_RAINOUT_MOVE_BANNER) — short link-first copy; the detail
  //     (was/now slots, forecast, efficacy note) lives on the /reschedule
  //     page's weather banner, which the same gate turns on.
  //   v2 — forecast-grounded long copy; today's default while the gate is
  //     dark, and the fallback if the v3 migration is rolled back.
  //   legacy rain_out_moved — retired in prod (is_active=false) but the
  //     row is load-bearing as the absent-v2 fallback body; never delete.
  let body = null;
  let renderedKey = null;
  // The legacy rung keeps the v2 kill-switch key above (see the metadata
  // comment) but must record the row it really rendered as template_key.
  let legacyRendered = false;
  if (isCustom) {
    // Custom rung: the dispatcher's message IS the lead, the move line +
    // link close it out. The normal path uses the exact body commit()'s
    // pre-move segment check validated — UNLESS the landed-state re-check
    // above (rescheduleUrl, via pinnedUrl) just revoked the pre-move-
    // measured link: the visit's own slot now falls inside the move-notice
    // window, or it went grouped/frozen, since the pre-move build
    // (independent-reviewer finding on PR #5308 — the Custom rung's
    // pre-move build runs with assumeConfirmed, which the link builder
    // deliberately exempts from the move-window guard, so this send-time
    // re-check is the only place it can catch a visit that landed too soon
    // to move online again — including a plain read failure, {failed:true},
    // which also lands rescheduleUrl on null).
    if (prebuiltSms?.body && prebuiltSms.windowStart && chosen.window?.start
      && toHHMM(prebuiltSms.windowStart) !== toHHMM(chosen.window.start)) {
      // The pre-move body quotes a stop start that is not where the stop
      // landed (its members changed between the projection and the move):
      // never send an arrival time nobody holds. The sheet reports it.
      logger.warn(`[rain-out] Custom body for ${job.id} quoted ${prebuiltSms.windowStart}, the stop landed at ${chosen.window.start} — not sent`);
      return { sent: false, reason: 'stop_start_changed' };
    }
    if (prebuiltSms?.body && rescheduleUrl === prebuiltSms.url) {
      body = prebuiltSms.body;
    } else if (prebuiltSms?.body) {
      // Swap to noLinkBody — the SAME no-link render commit() already
      // produced and measured against the cap pre-move, alongside the
      // linked one (codex round-3 P2: the no-link fallback is not always
      // shorter, so both were checked; the naive "dropping the link only
      // shrinks it" assumption missed a short-domain/short-code case that
      // grows past the cap). A plain property swap — never a re-render,
      // never a live re-read of the template row, so an admin edit/
      // disable/placeholder removal/lengthening in the meantime cannot
      // strand the customer with no notice at all (codex round-2 P1) or
      // exceed a cap already proven to hold (codex round-3 P2).
      body = prebuiltSms.noLinkBody;
    } else {
      body = await renderCustomMovedBody({
        firstName: customer.first_name,
        serviceType: job.service_type,
        date: chosen.date,
        window: chosen.window,
        customMessage: customerNote || '',
        rescheduleUrl,
        serviceId,
      });
      if (!body) {
        logger.warn(`[rain-out] ${CUSTOM_TEMPLATE_KEY} missing/disabled — moved ${serviceId} without SMS`);
        return { sent: false, reason: 'missing_template' };
      }
      // Same cap belt commit()'s pre-check wears — an unvalidated caller's
      // render must not exceed it either. (Placeholder integrity is already
      // enforced inside the render via requiredVars: a gutted template
      // returns null above.)
      if (measureAsSent(body).segmentCount > MOVED_SMS_MAX_SEGMENTS) {
        logger.warn(`[rain-out] custom body for ${serviceId} exceeds ${MOVED_SMS_MAX_SEGMENTS} segments — no SMS`);
        return { sent: false, reason: 'too_many_segments' };
      }
    }
    renderedKey = CUSTOM_TEMPLATE_KEY;
  }
  // The day-only rung (GATE_DAY_ONLY_PROMISE part B2) goes ahead of v4/v2; any failure falls through to today's ladder.
  const dayRung = await dayRainRung({ skip: !!body, job, customer, chosen, customerNote, isCustom, reasonClause, reasonCode, rescheduleUrl, serviceId, now });
  if (dayRung.body) { body = dayRung.body; renderedKey = DAY_MOVED_TEMPLATE_KEY; }
  if (!body && process.env.GATE_RAINOUT_MOVE_BANNER === 'true') {
    const pinnedState = prebuiltSms?.v3 || null;
    if (pinnedState === 'disabled') {
      logger.warn(`[rain-out] ${MOVED_TEMPLATE_KEY} disabled — moved ${serviceId} without SMS`);
      return { sent: false, reason: 'missing_template' };
    }
    if (pinnedState !== 'absent') {
      body = await renderV3MovedBody({
        firstName: customer.first_name,
        serviceType: job.service_type,
        date: chosen.date,
        window: chosen.window,
        reasonClause,
        reasonCode,
        rescheduleUrl,
        serviceId,
        templateBody: prebuiltSms?.templateBody || null, dayText: job.dayText,
      });
      if (body) {
        renderedKey = MOVED_TEMPLATE_KEY;
      } else {
        const v4Row = await db('sms_templates').where({ template_key: MOVED_TEMPLATE_KEY }).first('id');
        if (v4Row) {
          logger.warn(`[rain-out] ${MOVED_TEMPLATE_KEY} disabled — moved ${serviceId} without SMS`);
          return { sent: false, reason: 'missing_template' };
        }
      }
    }
  }
  if (!body) {
    body = await renderSmsTemplate('rain_out_moved_v2', {
      ...sharedVars,
      ...longFormVars,
      weather_lead: weatherLead,
      better_day_clause: composeBetterDayClause({
        reasonCode, isSameDay, chosenDate: String(chosen.date), todayStr, todayChance, newChance,
        windowChance, windowStart: chosen.window?.start,
      }),
      efficacy_clause: composeEfficacyClause({ reasonCode, serviceType: job.service_type, serviceKey: job.service_key_snapshot }),
    }, renderContext);
    if (body) renderedKey = 'rain_out_moved_v2';
  }
  if (!body) {
    const v2Row = await db('sms_templates').where({ template_key: 'rain_out_moved_v2' }).first('id');
    // The legacy body's grammar is weather-only ("{weather_phrase} rolled
    // through your area") — a non-weather move can't render it honestly,
    // so that edge (v2 migration rolled back) falls through to the
    // missing-template path: visit moved, sheet reports the customer was
    // NOT texted, operator follows up manually.
    if (!v2Row && !isExtraReason(reasonCode)) {
      body = await renderSmsTemplate('rain_out_moved', {
        ...sharedVars,
        ...longFormVars,
        weather_phrase: WEATHER_PHRASES[reasonCode] || 'weather',
      }, renderContext);
      if (body) { renderedKey = 'rain_out_moved_v2'; legacyRendered = true; }
    }
  }
  if (!body) {
    logger.warn(`[rain-out] rain-out template missing/disabled — moved ${serviceId} without SMS`);
    return { sent: false, reason: 'missing_template' };
  }

  // Dispatcher note rides AFTER whichever rung rendered — it decorates the
  // templated copy, never replaces it (the reply-to-adjust link and weather
  // grounding stay intact). commit() already sanitized it and, on the v3
  // rung, held body + note to the segment cap pre-move (both the linked and
  // no-link variants — codex round-3 P2). The custom rung embeds the
  // message as its opening line, so no append there.
  if (!isCustom) body = withTeamNote(body, customerNote);

  return deliverMovedSms({
    renderOnly,
    customer,
    body,
    serviceId,
    chosen,
    dayRung,
    operatorInitiated,
    renderedKey,
    reasonCode,
    actorUserId,
    legacyRendered, notificationEventKey, stamp, sendArgs,
  });
}

/**
 * Commit a rain-out.
 *
 * @param {object} args
 * @param {string} args.serviceId       the job the tech is acting on
 * @param {string} args.technicianId    acting tech (route scope filter)
 * @param {string} args.reasonCode      weather_rain | weather_lightning | weather_flood | weather_tropical
 *                                       | weather_hurricane | weather_wind | weather_heat
 *                                       | running_late | equipment_issue | tech_emergency
 *                                       | tech_sick | tech_injury | customer_noshow | gate_locked
 *                                       (extra reasons need GATE_QUICKMOVE_EXTRA_REASONS;
 *                                       customer_noshow and gate_locked are single stop only;
 *                                       tech_sick and tech_injury text private technician-unavailable
 *                                       copy and project to tech_emergency on customer surfaces)
 *                                       | custom (needs GATE_QUICKMOVE_CUSTOM_REASON; single stop
 *                                       only; customerNote becomes the SMS's opening line and is
 *                                       required when notifying; assembled SMS capped at 2 segments)
 * @param {string} args.scope           'job' | 'route' (this job + the rest of today's route) | 'customer'
 *                                       (all of this customer's stops that day: customer-day-move.js)
 * @param {object[]} [args.shownStops]  scope 'customer': the stops the sheet showed ({ id, date, start })
 * @param {object} args.target          { date, window: {start, end} } — the ANCHOR books exactly
 *                                       this window (what the tech saw). On a same-day route push
 *                                       the siblings shift by the anchor's window delta so stop
 *                                       order survives; day moves keep each sibling's own window.
 * @param {boolean} [args.notifyCustomer=true]
 * @param {string}  [args.customerNote]       optional dispatcher-typed note appended
 *                                            to the ANCHOR stop's moved-SMS only
 *                                            (route siblings get the standard
 *                                            text — a stop-specific note must not
 *                                            fan out). ≤200 chars, no link
 *                                            shorteners — rejected as note_too_long
 *                                            / note_link_blocked / note_invalid.
 * @param {string} [args.initiatedBy='tech']  actor recorded on each reschedule
 *                                            for the audit log — 'admin' from the
 *                                            dispatch board, 'tech' from the app.
 * @param {string} [args.actorUserId]         acting user's id, stamped as
 *                                            metadata.adminUserId on each moved-SMS
 *                                            so sms_log.admin_user_id records who
 *                                            drove the send (and who authored a note).
 * @param {boolean} [args.operatorInitiated=false]  send-window exemption for the
 *                                            moved SMS. Only the authenticated
 *                                            tech/admin routes set it (an
 *                                            operator clicked the move and chose
 *                                            notifyCustomer); defaults fenced so
 *                                            a future autonomous caller can't
 *                                            text at night by omission.
 */
// How long a Quick Move series-text claim (series_moves.notified_at with
// customer_notified=false) stays exclusive before a retry may reclaim it.
const SERIES_TEXT_CLAIM_MS = 5 * 60 * 1000;

// commit()'s pre-move Custom-rung SMS preparation, extracted verbatim so
// commit() itself doesn't keep growing past its pre-round-5 baseline
// (AGENTS.md: extract new decision paths into small named helpers rather
// than grow an already-flagged function) — no behavior change. The
// dispatcher's message is the SMS's opening line (route scope would fan
// one customer's situation out to strangers — commit() itself still
// refuses that before calling in), and the assembled SMS must fit
// MOVED_SMS_MAX_SEGMENTS. A blank message is allowed (owner ruling
// 2026-08-24) — the template already carries the full notice, so
// CUSTOM_DEFAULT_MESSAGE fills the front instead of rejecting. The exact
// send body is rendered here, pre-move, through the same
// renderCustomMovedBody + link the send will use — reject BEFORE anything
// moves, never after. The template row is snapshotted FIRST
// (customTemplateSnapshot, mirroring the preset rung's v3TemplateSnapshot)
// and pinned onto prebuiltSms.templateBody: the send (and its own
// link-revoked re-render — see sendMovedSms) renders from THIS snapshot,
// never a live re-read, so a template disabled/edited/lengthened between
// this check and the send cannot strand an already-moved visit with no
// notice at all (codex round-2 P1 on PR #5308).
// Returns { ok: false, reason } to refuse the move, or { ok: true,
// prebuiltSms } — prebuiltSms is null when notifyCustomer is false.
// The window a grouped stop will START at once `service` moves to `target`:
// the unit mover's own read-only planner (visit-groups predictMemberWindows)
// over the visit's open members — the earliest landed start when it is
// earlier than the tapped service's own, else the target window unchanged.
// Ungrouped rows, or a plan the mover would refuse, keep the target window.
async function projectedStopWindow(service, target) {
  if (!service.visit_id || !target.window?.start) return target.window;
  const vg = require('./visit-groups');
  const members = await vg.openMembers(db, service.visit_id);
  if (members.length < 2) return target.window;
  const visit = await db('service_visits').where({ id: service.visit_id }).first('window_start');
  const predicted = vg.predictMemberWindows({
    members, primaryId: service.id, visitWindowStart: visit ? visit.window_start : null,
    requestedStart: target.window.start, requestedEnd: target.window.end, newDateStr: String(target.date),
  });
  if (!predicted.ok) return target.window;
  // Zero-padded HH:MM (toHHMM) so '9:00' never sorts after '10:00'.
  const earliest = predicted.targets.map((t) => t.start).filter(Boolean).map(toHHMM).sort()[0];
  return earliest && earliest < toHHMM(target.window.start) ? { start: earliest, end: null } : target.window;
}

async function prepareCustomRungSms({ serviceId, service, target, note, notifyCustomer }) {
  if (!notifyCustomer) return { ok: true, prebuiltSms: null };
  let snap;
  try {
    snap = await customTemplateSnapshot();
  } catch (err) {
    logger.warn(`[rain-out] ${CUSTOM_TEMPLATE_KEY} snapshot read failed for ${serviceId} — move refused: ${err.message}`);
    return { ok: false, reason: 'note_cap_unavailable' };
  }
  // No honest fallback rung for Custom (renderCustomMovedBody's own header:
  // "there is no honest fallback rung, the older bodies all render a reason
  // the dispatcher didn't pick") — a missing/disabled row is the SAME kill
  // switch a null render already reported; pinning the observation here
  // just moves it earlier so the send can never act on a DIFFERENT read of
  // the row than this check made.
  if (snap.state !== 'live') {
    logger.warn(`[rain-out] ${CUSTOM_TEMPLATE_KEY} ${snap.state} — move refused for ${serviceId}`);
    return { ok: false, reason: 'custom_message_unavailable' };
  }
  let url;
  try {
    url = await preMoveRescheduleUrl(serviceId, service);
  } catch (err) {
    logger.warn(`[rain-out] pre-move link build failed for ${serviceId} — move refused: ${err.message}`);
    return { ok: false, reason: 'note_cap_unavailable' };
  }
  // Renders and measures BOTH the linked and no-link variants — the SAME
  // shared helper previewMovedSms uses, so the sheet's advisory counter and
  // this enforcer can never drift (codex round-4 P2 on PR #5308). Null
  // render here means an admin edit deleted a required placeholder from the
  // row the snapshot above already confirmed live (renderCustomMovedBody
  // passes requiredVars — enforced inside getTemplate on the body that
  // renders, pre-substitution): the ONE remaining reason a live snapshot
  // fails to render (mirrors the preset rung's own "a live snapshot that
  // FAILS to render refuses the move" case). Either way the message that IS
  // the reason can't send, so fail the move here instead of silently moving
  // the visit messageless.
  const measured = await measureWorstLinkVariant((rescheduleUrl) => renderCustomMovedBody({
    firstName: service.first_name,
    serviceType: service.service_type,
    date: target.date,
    window: target.window,
    customMessage: note || '',
    rescheduleUrl,
    serviceId,
    templateBody: snap.body,
  }), url);
  if (!measured.ok) return { ok: false, reason: 'custom_message_unavailable' };
  const { withLinkBody: body, noLinkBody } = measured;
  // Template statics can carry send-layer blockers the note guards never
  // saw — reject pre-move, not after (codex r9 P2). Checked on BOTH
  // variants: only the link clause differs between them.
  if (customBodySendBlocked(body)) {
    logger.warn(`[rain-out] ${CUSTOM_TEMPLATE_KEY} assembled body trips the send guards for ${serviceId} — rejecting pre-move`);
    return { ok: false, reason: 'custom_message_unavailable' };
  }
  if (customBodySendBlocked(noLinkBody)) {
    logger.warn(`[rain-out] ${CUSTOM_TEMPLATE_KEY} no-link variant trips the send guards for ${serviceId} — rejecting pre-move`);
    return { ok: false, reason: 'custom_message_unavailable' };
  }
  // The NO-LINK variant is NOT always shorter (codex round-3 P2): on the
  // short-domain shortlink config, or a short legacy code, the link clause
  // (` New time & other options: ${url}`) can be SHORTER than the fixed
  // 46-char reply fallback (' Need a different time? Reply to this
  // message.') — so a landed-state revocation could GROW a boundary-sized
  // body past the cap AFTER the move. Refuse the move if EITHER variant
  // would exceed it: the send below can then swap link ⇄ no-link freely and
  // never re-check.
  if (measured.worst.segmentCount > MOVED_SMS_MAX_SEGMENTS) {
    return { ok: false, reason: 'note_too_many_segments' };
  }
  // The send reuses this exact { url, body } verbatim, or — if the
  // landed-state link re-check revokes url — swaps in noLinkBody, the SAME
  // no-link render just measured above (never a second render, never a
  // live re-read). Both variants are already proven to fit, so the swap can
  // never fail the cap post-move.
  return { ok: true, prebuiltSms: { url, body, noLinkBody, templateBody: snap.body } };
}

// commit()'s pre-move preset-reason-with-a-note SMS preparation, extracted
// verbatim for the same reason as prepareCustomRungSms above — no behavior
// change. The same 2-segment cap, measured on the v3 notice + the appended
// note (the note rides the anchor stop only, so route scope measures the
// anchor's text — siblings get the standard copy). Reject BEFORE the move
// so the dispatcher shortens the note instead of the customer paying for a
// third segment. An uncapped rung (v3 gate dark) skips the check. The send
// acts on what was OBSERVED here, never on a re-read: it renders the
// measured row snapshot (a row an admin edit grew in between could exceed
// the cap — codex pre-push P1), honours a disabled / absent row the way
// this check saw it (a row enabled in between would render a body the cap
// never saw — r2 P2), and rebuilds the link with the SAME existing code
// through the builder's post-move eligibility checks (a visit grouped or
// frozen in between must not be handed a link the page refuses — r2 P2).
// BOTH the linked and no-link bodies are measured here (codex round-3 P2):
// the no-link fallback is NOT always shorter — a short-domain shortlink
// config or a short legacy code can make the link clause shorter than the
// fixed reply fallback, so a landed-state revocation could otherwise GROW a
// boundary-sized body past the cap with no post-render check to catch it.
// The two moving parts the send re-renders — the weather lead and a
// grouped stop's landed window — were measured at their longest. Only
// called when notifyCustomer, note and service.phone are all already
// truthy (a customer with no phone is never held to the cap: nothing sends
// — sendMovedSms answers no_phone and the move proceeds un-texted, which
// the sheet reports — so a message that never goes out must not block the
// move, codex r5 P2).
// Returns { ok: false, reason } to refuse the move, or { ok: true,
// prebuiltSms } — prebuiltSms may be null (no v3 row at all) or carry only
// { v3: snap.state } (row present but not live).
async function prepareNoteRungSms({ serviceId, service, target, note, reasonCode }) {
  let snap;
  try {
    snap = await v3TemplateSnapshot();
  } catch (err) {
    // Fail closed: an unreadable row is not an uncapped rung.
    logger.warn(`[rain-out] v3 template snapshot read failed for ${serviceId} — move refused: ${err.message}`);
    return { ok: false, reason: 'note_cap_unavailable' };
  }
  if (!snap) return { ok: true, prebuiltSms: null };
  const prebuiltSms = { v3: snap.state };
  if (snap.state !== 'live') return { ok: true, prebuiltSms };
  let url;
  try {
    url = await preMoveRescheduleUrl(serviceId, service);
  } catch (err) {
    logger.warn(`[rain-out] pre-move link build failed for ${serviceId} — move refused: ${err.message}`);
    return { ok: false, reason: 'note_cap_unavailable' };
  }
  prebuiltSms.url = url;
  // Renders and measures BOTH the linked and no-link variants — the SAME
  // shared helper previewMovedSms uses, so the sheet's advisory counter and
  // this enforcer can never drift (codex round-4 P2 on PR #5308). This is
  // ONLY a pre-move cap measurement — unlike the Custom rung, the send
  // never reuses either body verbatim: it always re-renders (still from
  // this SAME pinned templateBody, no live read) with the LANDED
  // window/weather lead, which this worst-case pre-move measurement
  // deliberately does not carry (a grouped stop's window in particular can
  // differ by the time the send actually runs).
  const measured = await measureWorstLinkVariant((rescheduleUrl) => renderPresetMovedNotice({
    service, reasonCode, target, note, serviceId, rescheduleUrl, templateBody: snap.body,
  }), url);
  // A live snapshot that fails to render (a transient renderer error —
  // getTemplate swallows its own) is not an uncapped rung either.
  if (!measured.ok) return { ok: false, reason: 'note_cap_unavailable' };
  // See the header comment above: the no-link variant can be LONGER than
  // the linked one, so both must fit before the move commits.
  if (measured.worst.segmentCount > MOVED_SMS_MAX_SEGMENTS) {
    return { ok: false, reason: 'note_too_many_segments' };
  }
  prebuiltSms.templateBody = snap.body;
  return { ok: true, prebuiltSms };
}

// What an approved Intelligence Bar card binds the writer to (quick-move-tools.js approvedMove; in process only, no
// request can send it): the visit's shown slot, the shown plan visits and overlaps, and a guard, all judged by the
// rebooker under its own locks. Empty without a card: the sheet's move is unchanged. Throws when the visit now moves
// its plan and the card said it moves alone, or the reverse.
function cardPins(approved, wantsSeriesShift) {
  if (!approved) return {};
  if (Boolean(approved.occurrences) !== Boolean(wantsSeriesShift)) {
    throw Object.assign(new Error('Cannot reschedule — appointment changed concurrently'), { statusCode: 409, isOperational: true });
  }
  const { scheduled_date, window_start, window_end } = approved.expect;
  const bound = { expectConflictSnapshot: approved.conflictSnapshot, moveGuard: approved.moveGuard };
  return {
    // adminWindowRules: the card's plan preview judged every landing window by them, so the move does too.
    series: { ...bound, adminWindowRules: true, expectOccurrences: approved.occurrences },
    anchor: { scheduled_date, window_start, window_end },
    // The card refused a grouped stop: one grouped since must miss the write, never move its partners.
    single: { ...bound, visitPolicy: 'single' },
    expect: approved.expect,
  };
}

const ONE_STOP_REASON_REFUSALS = { customer_noshow: 'noshow_route_scope', gate_locked: 'gate_route_scope' };

async function commit({ serviceId, technicianId, reasonCode, scope, target, notifyCustomer = true, customerNote = null, actorUserId = null, initiatedBy = 'tech', operatorInitiated = false, requireAssignedTechnicianId = null, allowSeriesForAssignedTechnician = false, movesWholePlan, roadSpender = null, approved, shownStops, asShown = {} }) {
  const service = await loadServiceWithCustomer(serviceId);
  if (!service) return { ok: false, reason: 'not_found' };
  if (!isValidReason(reasonCode)) return { ok: false, reason: 'bad_reason' };
  const noteCheck = sanitizeCustomerNote(customerNote);
  if (noteCheck.error) return { ok: false, reason: noteCheck.error };
  const note = noteCheck.note;
  if (!target?.date || !target.window?.start || !target.window?.end) {
    return { ok: false, reason: 'bad_target' };
  }
  if (scope === 'customer') {
    const who = { actorUserId, initiatedBy, operatorInitiated, requireAssignedTechnicianId, allowSeriesForAssignedTechnician };
    return require('./customer-day-move').commitCustomerDay({ service, target, reasonCode, notifyCustomer, note, shownStops, movesWholePlan, roadSpender, ...who });
  }
  const todayStr = etDateString();
  // "Same day" compares against the ANCHOR's scheduled date (not the wall
  // clock) — a push is same-day when the jobs stay on the date they were
  // already on.
  const anchorDateStr = service.scheduled_date
    ? String(service.scheduled_date instanceof Date
        ? service.scheduled_date.toISOString()
        : service.scheduled_date).slice(0, 10)
    : todayStr;
  // The window that books (bookedTarget). Hoisted ABOVE the custom-move
  // pre-render: everything downstream — the prebuilt SMS body included —
  // must see the window that actually books, or the text quotes a time the
  // schedule doesn't hold (codex r2 P1).
  target = bookedTarget(service, target, anchorDateStr);
  // A no-show is about THIS customer only — route scope would move every
  // remaining stop, text each unrelated customer "we missed you", and stamp
  // each with a customer_noshow log row that counts toward the
  // missed-appointment outreach threshold (codex P1). The sheets hide the
  // scope toggle for this reason; the server is the enforcer.
  // Same one-customer logic for a locked gate: the SMS says "your gate",
  // and only the anchor stop's property was inaccessible.
  if (scope === 'route' && ONE_STOP_REASON_REFUSALS[reasonCode]) return { ok: false, reason: ONE_STOP_REASON_REFUSALS[reasonCode] };
  // Custom reason: single stop only (route scope would fan one customer's
  // situation out to strangers) — commit()'s pre-move SMS prep otherwise
  // lives in prepareCustomRungSms (see its own header comment for the
  // snapshot-pinning and dual-variant-measurement rationale). Preset
  // reason with a note delegates the same way to prepareNoteRungSms.
  let prebuiltSms = null;
  if (reasonCode === CUSTOM_REASON) {
    if (scope === 'route') return { ok: false, reason: 'custom_route_scope' };
    // A grouped stop's text quotes the STOP's landed start (its earliest
    // member — the unit mover's visitMove.visitStart, which the send
    // quotes), which can be earlier than the tapped service's own slot:
    // render the pre-move body against that projection and pin the start,
    // so the send can verify it against where the stop actually landed.
    const stopWindow = await projectedStopWindow(service, target);
    const prepared = await prepareCustomRungSms({
      serviceId, service, target: { ...target, window: stopWindow }, note, notifyCustomer,
    });
    if (!prepared.ok) return prepared;
    prebuiltSms = prepared.prebuiltSms && { ...prepared.prebuiltSms, windowStart: stopWindow.start || null };
  } else if (notifyCustomer && note && service.phone) {
    const prepared = await prepareNoteRungSms({
      serviceId, service, target, note, reasonCode,
    });
    if (!prepared.ok) return prepared;
    prebuiltSms = prepared.prebuiltSms;
  }
  // "Running behind" can only push a same-day visit LATER. The generic
  // same-day options are now+2h/+4h with no regard for the current window,
  // so a morning Quick Move on an afternoon visit could otherwise pull it
  // earlier while the SMS claims we ran behind (codex P2). Day moves are
  // exempt — landing earlier on a DIFFERENT day contradicts nothing. The
  // sheets filter their same-day presets to match; this is the enforcer.
  if (reasonCode === 'running_late') {
    const currentDateStr = service.scheduled_date
      ? String(service.scheduled_date instanceof Date
          ? service.scheduled_date.toISOString()
          : service.scheduled_date).slice(0, 10)
      : null;
    const currentStartMin = hhmmToMinutes(service.window_start);
    const targetStartMin = hhmmToMinutes(target.window.start);
    if (currentDateStr && String(target.date) === currentDateStr
        && currentStartMin != null && targetStartMin != null && targetStartMin <= currentStartMin) {
      return { ok: false, reason: 'target_not_later' };
    }
  }

  let jobs;
  if (scope === 'route') {
    const rest = await remainingRouteJobs(technicianId, todayStr, serviceId, service, reasonCode);
    jobs = [service, ...rest];
  } else {
    jobs = [service];
  }

  // Same-day route push: the anchor books exactly target.window (what
  // the tech saw in the sheet); siblings shift by the anchor's window
  // delta so the route's running order survives. Falls back to 0 (keep
  // own windows) when the anchor has no parseable window.
  const isSameDay = String(target.date) === anchorDateStr;
  const anchorStartMin = hhmmToMinutes(service.window_start);
  const targetStartMin = hhmmToMinutes(target.window.start);
  const siblingDelta = (isSameDay && anchorStartMin != null && targetStartMin != null)
    ? targetStartMin - anchorStartMin
    : 0;

  // Same-day forward pushes (positive delta) must move tail-first: the rebooker
  // checks the anchor's new window against the not-yet-moved next stop, so
  // moving the anchor first would SLOT_TAKEN against a sibling about to vacate
  // that slot. Process later stops first so each target window is already clear.
  // A backward pull (custom time earlier than the anchor — negative delta) is
  // the mirror image: process head-first (anchor first) so each stop vacates its
  // old slot before the next, earlier-shifted stop claims it. Day moves land on
  // a different (empty) date — order doesn't matter, and keeping anchor-first
  // there fires its reply-alt SMS first.
  // The anchor's OWN visit siblings are moved by the anchor's unit move
  // and must not represent the visit ahead of it (codex #3609 r4): under a
  // tail-first reversal a sibling would move the whole visit first and the
  // anchor — the only row that carries the operator's customerNote — would
  // be skipped as covered, dropping the note. They go last: covered by
  // then, or moved individually only if the anchor itself failed.
  const anchorVisitSiblings = service.visit_id
    ? jobs.filter((j) => j.id !== serviceId && String(j.visit_id || '') === String(service.visit_id))
    : [];
  const mainJobs = anchorVisitSiblings.length ? jobs.filter((j) => !anchorVisitSiblings.includes(j)) : jobs;
  const orderedJobs = [...((isSameDay && siblingDelta > 0) ? [...mainJobs].reverse() : mainJobs), ...anchorVisitSiblings];

  // Exclusion = ONLY the row being moved, per move. Its own pre-move
  // position must not clash against its own target (the rebooker also
  // self-excludes the moving row; passing it keeps the contract explicit).
  // EVERY other row stays visible to the rebooker's occupancy probe —
  // including batch members whose moves already COMMITTED:
  //   - An already-moved member's NEW position is real committed occupancy.
  //     Excluding it (the old accumulated moved-ids set) hid the race where
  //     another actor (customer /reschedule link, dispatch board)
  //     concurrently RE-MOVES that committed row INTO a later member's
  //     target window — the later probe sailed past the committed overlap
  //     purely because the id sat in the exclusion set, and no later
  //     bookkeeping could undo the double-book. If a moved member's
  //     committed position genuinely overlaps a later member's target, that
  //     is a REAL conflict → SLOT_TAKEN → the per-member failure path
  //     below.
  //   - A member still awaiting its move keeps its OLD row visible for the
  //     same reason: another actor may have already re-committed it
  //     anywhere. The rebooker's own gates work only on non-excluded rows:
  //     its tech-blind probe runs under the rung-1 date lock, so any
  //     committed position IS visible to it, and its status CAS re-checks
  //     the moving row's own state at write time.
  // Self-blocking is impossible in the proven shapes because the batch's
  // OWN targets never overlap one another — the ordering proof, per batch
  // shape:
  //   - Day move (target.date differs from the anchor's date): every member
  //     keeps its own window on the target date, so pairwise non-overlap on
  //     the old date carries over verbatim to members already landed there;
  //     members not yet moved still sit on the OLD date, which the
  //     TARGET-date-scoped probe cannot match at all.
  //   - Same-day forward push (delta > 0, processed tail-first): every
  //     member's target is its own window shifted LATER by the same delta —
  //     a time-ordered, non-overlapping route stays non-overlapping after
  //     the uniform shift (moved members' new positions included), and the
  //     current member's target moves AWAY from every not-yet-moved earlier
  //     stop's old window.
  //   - Same-day backward pull (delta < 0, processed head-first): the
  //     mirror image.
  //   - Windowless stops (window_start NULL) are inert to the occupancy
  //     predicate (scheduling/occupancy.js header) wherever they sit.
  // The shapes the order math does NOT cover — stops whose current windows
  // already overlap each other, a manual route_order that inverts time
  // order (sort position no longer implies time position), or a same-day
  // windowless sibling AS THE MOVER (its fallback target is the anchor's
  // window, not an order-preserving shift of its own): there a target CAN
  // land on another member's row — old position or committed new one — the
  // probe SEES it, and the move fails SLOT_TAKEN into the existing
  // per-member failure path below (recorded on the sheet; the tech re-runs
  // the straggler). Deliberate, and deliberately LOUD: the old exclusion
  // silently recreated a pre-overlapped pair's overlap at the new
  // positions; now the later member fails visibly instead.
  const results = [];
  // Shared across the whole rain-out: the first slow NWS pair degrades
  // forecast decoration for every remaining stop's SMS.
  const forecastHealth = { degraded: false };
  // One route-quality refresh for the whole batch instead of one per moved
  // job: passed into every rebooker call below as options.qualityDates, it
  // collects each move's old/new (and shifted follow-up) dates instead of
  // the rebooker refreshing inline per row (codex #4295 r2 P2) — the caller
  // flushes it once after this loop returns.
  const rebookerQualityDates = new Set();
  // Visit groups moved by an earlier member of this batch (codex #3609 r2):
  // the unit move already carried every member (rows, reminders, series),
  // so later members are recorded as covered — no second move, no second
  // notice, no second count.
  // Keyed by the member rows that actually MOVED (visitMove.moved) — a
  // sibling that failed inside the unit move is not covered: it is
  // reached individually below and recorded as its own failure/retry
  // (codex #3609 r6).
  const coveredIds = new Set();
  const partialStragglers = new Set();
  const coveredVisitOf = new Map();
  const coverMoved = (r, job) => {
    const vid = String((r && r.visitMove && r.visitMove.visitId) || (job && job.visit_id) || '') || null;
    for (const id of coveredIdsFrom(r)) { coveredIds.add(id); if (vid) coveredVisitOf.set(id, vid); }
  };
  for (const job of orderedJobs) {
    // A straggler of a PARTIAL unit move earlier in this batch: skipped
    // entirely — not moved, not texted, not recorded as covered. The
    // anchor's needsAttention names it for staff repair (codex r27 P1).
    if (partialStragglers.has(String(job.id))) continue;
    if (coveredIds.has(String(job.id))) {
      results.push({ id: job.id, ok: true, coveredByVisit: String(job.visit_id), newDate: target.date, smsSent: false, smsReason: 'covered_by_visit' });
      continue;
    }
    let newWindow;
    if (job.id === serviceId) {
      newWindow = target.window;
    } else if (isSameDay) {
      const startMin = hhmmToMinutes(job.window_start);
      const endMin = hhmmToMinutes(job.window_end);
      newWindow = (startMin != null && endMin != null)
        ? { start: minutesToHHMM(startMin + siblingDelta), end: minutesToHHMM(endMin + siblingDelta) }
        : target.window;
    } else {
      // Day move for the rest of the route: same new date, keep each
      // job's own window so the route's running order survives. DB TIME
      // values are 'HH:MM:SS'; trim to 'HH:MM' so the downstream reminder
      // helper (normalizeHHMM is strict) doesn't reject them and re-arm the
      // reminder to a default time.
      newWindow = { start: toHHMM(job.window_start), end: toHHMM(job.window_end) };
    }

    // Collective anchoring (owner ruling 2026-07-30, GATE_COLLECTIVE_SERIES_ANCHOR):
    // a DAY move of a series child shifts its whole future series by the
    // same delta, so the customer's next visit lands ~an interval after the
    // treatment that actually happened. Same-day time pushes have no date
    // delta and never touch the series; boosters (is_recurring=false) never
    // shift the base plan. A rain-out must never fail because a future
    // sibling collides: the atomic series shift is tried first, and when it
    // can't commit, the visit still moves alone while the un-shifted series
    // parks as a schedule_conflict admin card (hands-off + exception-based).
    // codex-review P0 (PR #4673 round 3): the ROUTE's own admin-only gate
    // decides from ITS pre-call read of the visit's scheduled_date, which
    // races this function's own re-read (loadServiceWithCustomer above) —
    // a concurrent date change landing in between could leave the route's
    // check believing no series-widening is possible while THIS read
    // disagrees, reaching the series branch with no ownership enforcement
    // at all (requireAssignedTechnicianId only fenced the single-job
    // fallback). So a restricted (technician) caller can never take the
    // series-shift branch by default: it is forced onto the single-job path
    // below, which is fenced by requireAssignedTechnicianId's CAS.
    //
    // The tech-portal Quick Move is the one exception (owner ruling
    // 2026-10-28: technicians move visits from their own app, and a recurring
    // date move shifts its series): it passes allowSeriesForAssignedTechnician,
    // and the series call is fenced to the same technician through
    // expectAnchor.technician_id (rebooker assertAnchorPin, judged on the
    // locked read), so no series write happens without the ownership check.
    const wantsSeriesShift = quickMoveShiftsPlan(job, target.date)
      && (!requireAssignedTechnicianId || allowSeriesForAssignedTechnician === true);
    // The anchor's on-the-hour normalization for this path lives at the
    // TOP of commit() (before the custom move's SMS pre-render) — by here
    // target.window is already the window that books.
    let shiftedOccurrences = null;
    // An operation_key REPLAY (a concurrent identical Quick Move lost the
    // unique-index race, or a retry) hands back the ORIGINAL move's
    // occurrences: the scheduling write is deduplicated, and so must these
    // in-memory effects be — the winner already ran (or is running) the
    // reminder sync, cards, board emits and the moved-SMS (codex r13 P1).
    let seriesReplayed = false;
    let seriesResultForEffects = null;
    // Staff surface (Quick Move / storm re-route): an occupancy clash COMMITS
    // with a warning instead of 409ing (owner ruling 2026-08-27, extending
    // the 2026-08-25 dispatch ruling — see rebooker.overlapAdvisory). The
    // warnings ride the per-member result so both sheets can say "moved,
    // overlaps another job". The expect/expectAnchor CAS still 409s on a
    // stale row — that is a concurrency guard, not a schedule conflict.
    const memberWarnings = [];
    // A grouped stop that moved only PARTLY (owner ruling 2026-08-30): the
    // customer is NOT texted — "your visit moved" would be wrong for the
    // sibling still at the old stop — and the result carries the straggler
    // ids as a hard needsAttention for the sheet.
    let unitMovePartial = null;
    // The grouped stop's landed arrival start (visitMove.visitStart): the
    // ONE moved-SMS quotes the STOP's window, not the tapped member's
    // requested slot (codex #3609 r27 P1).
    let unitVisitStart = null;
    try {
      const pins = cardPins(approved, wantsSeriesShift);
      if (wantsSeriesShift) {
        try {
          const seriesResult = await SmartRebooker.rescheduleSeries(job.id, target.date, newWindow, reasonCode, initiatedBy, {
            allowLive: true,
            ...(actorUserId ? { actorId: actorUserId } : {}),
            overlapAdvisory: true,
            // The day options came from the staff arrival check, so the move
            // numbers the day the way it checked.
            placeInRoute: true,
            // Save road buy: an admin's move buys its road times before
            // the series transaction (the dispatch route passes none for a technician).
            ...(roadSpender ? { roadSpender } : {}),
            sourceSurface: 'quick_move',
            // The scope this branch decided (wantsSeriesShift); the rebooker judges it again on the locked anchor.
            expectScope: 'series', movesWholePlan,
            qualityDates: rebookerQualityDates,
            // The intent is recorded WITH the operation (durable): the live
            // pass sends Quick Move's own moved-SMS (claimed on the row
            // below), and a pass that dies before claiming or sending is
            // recovered by the reconciler with the series confirmation
            // (codex r14 P1).
            notifyRequested: notifyCustomer === true,
            // Pin the anchor to the state this loop read — a concurrent
            // move means the delta is stale and the series must not shift.
            expectAnchor: {
              scheduled_date: job.scheduled_date, window_start: job.window_start,
              ...(requireAssignedTechnicianId ? { technician_id: requireAssignedTechnicianId } : {}),
              // asShown: one stop of a customer's day (customer-day-move.js) moves only as the sheet showed it.
              ...pins.anchor, ...asShown.slot,
            },
            ...pins.series, ...asShown.guard,
          });
          shiftedOccurrences = Array.isArray(seriesResult?.rescheduledOccurrences)
            ? seriesResult.rescheduledOccurrences
            : null;
          seriesResultForEffects = seriesResult;
          // A grouped recurring anchor's series shift carried its visit
          // siblings (moveVisitAsUnit) — mark the visit covered HERE too, not
          // only on the single fallback (codex #3609 r3).
          coverMoved(seriesResult);
          // A series result that moved a grouped stop reports where the stop
          // landed (the anchor occurrence's visitWindowStart): the moved-SMS
          // quotes that start, as the unit path quotes visitMove.visitStart.
          const anchorOcc = (shiftedOccurrences || []).find((o) => String(o.id) === String(job.id));
          if (anchorOcc?.visitWindowStart) unitVisitStart = String(anchorOcc.visitWindowStart);
          seriesReplayed = seriesResult?.replayed === true;
          if (seriesReplayed) logger.info(`[rain-out] series shift for ${job.id} replayed committed move ${seriesResult.seriesMoveId} — effects belong to the original request`);
          if (Array.isArray(seriesResult?.warnings) && seriesResult.warnings.length) {
            memberWarnings.push(...seriesResult.warnings);
          }
          // Accepted advisory overlaps ride on the operation itself
          // (result.overlapDates) and the shared effects pass rings their
          // schedule_conflict card, marker-fenced and reconciled — never an
          // in-memory alert this pass could die before filing (codex r15).
        } catch (err) {
          // An approved card showed the whole plan moving: never this visit alone instead.
          if (approved) throw err;
          logger.warn(`[rain-out] collective series shift failed for ${job.id} (${err.message}) — moving the visit alone and parking the series`);
        }
      }
      if (!shiftedOccurrences) {
        // excludeServiceIds = the CURRENT row only (see the exclusion
        // rationale above the loop). Every other member's row — old position
        // or committed new one — stays visible to the rebooker's occupancy
        // probe: an already-committed position is real occupancy, and hiding
        // it let another actor re-move a committed member into a later
        // member's target unseen.
        //
        // Fallback-after-series keeps the anchor CAS (codex P1): the series
        // call may have rejected precisely BECAUSE the anchor moved
        // concurrently (expectAnchor), and re-reading the now-current row
        // would let this fallback overwrite the newer choice. The same
        // expected-state predicate makes the single path 409 instead —
        // caught below as a per-member failure the tech re-runs.
        const casPin = {
          // A recurring job's single-versus-series decision (the size rule) was made on its pattern, date exception,
          // cadence date and date (the regular date of a row with no exception): a series re-anchor that changed any
          // of them since makes the write miss (the concurrent-change 409) instead of committing a stale single move.
          ...Object.fromEntries((job.is_recurring === true ? ['recurring_pattern', 'date_exception', 'date_exception_cadence_date', 'scheduled_date'] : [])
            .filter((col) => col in job)
            .map((col) => [col, (col.endsWith('_date') ? dateOnlyString(job[col]) : job[col]) ?? null])),
          ...(wantsSeriesShift ? { scheduled_date: job.scheduled_date, window_start: job.window_start } : {}),
          // codex-review P1 (PR #4673): a technician-initiated
          // rain-out fences the ACTUAL write, not just the route's
          // pre-check — a reassignment landing between that check
          // and this call now makes the write miss and 409, the
          // same concurrent-change fence every other CAS field in
          // rebooker.reschedule already gets. Admin-initiated
          // rain-outs (requireAssignedTechnicianId null) pin no
          // technician.
          ...(requireAssignedTechnicianId ? { technician_id: requireAssignedTechnicianId } : {}),
          ...pins.expect, ...asShown.slot,
        };
        const moveResult = await SmartRebooker.reschedule(job.id, target.date, newWindow, reasonCode, initiatedBy, {
          allowLive: true,
          // The acting staff row (Quick Move's actorUserId): a tech moving
          // their own visit must not be told about it.
          ...(actorUserId ? { actorId: actorUserId } : {}),
          overlapAdvisory: true,
          // Same as the series call above.
          placeInRoute: true,
          ...(roadSpender ? { roadSpender } : {}),
          excludeServiceIds: [job.id],
          qualityDates: rebookerQualityDates,
          // Quick Move's series behavior is owned by GATE_COLLECTIVE_SERIES_
          // ANCHOR and the explicit series branch above (its own sheet
          // disclosure, its own effects + parking path). This single call is
          // never widened by the rebooker's collective choke point: either
          // it is the fallback after a series attempt (the visit moves ALONE
          // by design) or the sheet asked for a single move.
          seriesPolicy: 'single',
          ...(Object.keys(casPin).length ? { expect: casPin } : {}),
          ...pins.single, ...asShown.guard,
        });
        if (Array.isArray(moveResult?.warnings)) memberWarnings.push(...moveResult.warnings);
        coverMoved(moveResult, job);
        if (moveResult?.visitMove?.visitStart) unitVisitStart = String(moveResult.visitMove.visitStart);
        if ((Array.isArray(moveResult?.visitMove?.failed) && moveResult.visitMove.failed.length) || moveResult?.visitMove?.parentRetargetFailed === true) {
          unitMovePartial = { visitId: moveResult.visitMove.visitId, memberIds: (moveResult.visitMove.failed || []).map((f) => f.id), failedMembers: moveResult.visitMove.failed || [], parentRetargetFailed: moveResult.visitMove.parentRetargetFailed === true };
          // Stragglers stay OUT of the rest of this batch (codex #3609 r27
          // P1): a queued sibling job retried individually could succeed and
          // text the customer even though this stop's result says nobody was
          // notified and staff repair is required. needsAttention carries
          // the ids; nothing else in this run touches them.
          for (const sid of unitMovePartial.memberIds) partialStragglers.add(String(sid));
          logger.error(`[rain-out] grouped move of visit ${unitMovePartial.visitId} for ${job.id} is INCOMPLETE — ${unitMovePartial.memberIds.length ? `${unitMovePartial.memberIds.length} member(s) still at the old stop (${unitMovePartial.memberIds.join(', ')})` : 'the visit record could not be retargeted'}; customer NOT texted`);
        }
        if (wantsSeriesShift) {
          // The visit moved but the series could not shift atomically —
          // park it for the office instead of failing the rain-out.
          try {
            const NotificationService = require('./notification-service');
            // notifyAdmin swallows DB errors and resolves null (codex P2) —
            // a falsy result means the cadence is intentionally broken with
            // NO card prompting repair. Log at error with full context (the
            // durable signal Sentry picks up); the moved visit itself is
            // committed and must not read as retryable.
            const card = await NotificationService.notifyAdmin(
              'schedule_conflict',
              'Rain-out series shift needs a look',
              `A rain-out moved a recurring visit to ${target.date} but its future visits could not shift with it (a later occurrence conflicts). The plan's cadence no longer follows the moved visit — adjust from dispatch.`,
              { link: `/admin/dispatch?tab=schedule&date=${String(target.date).split('T')[0]}&appointment=${encodeURIComponent(job.id)}`,
                metadata: { scheduledServiceId: job.id, customerId: job.customer_id || null, targetDate: target.date, reasonCode: publicMoveReasonCode(reasonCode) } }
            );
            if (!card) {
              logger.error(`[rain-out] schedule_conflict card insert FAILED for ${job.id} — series cadence broken with no admin card; targetDate=${target.date} reason=${publicMoveReasonCode(reasonCode)}`);
            }
          } catch (notifyErr) {
            logger.error(`[rain-out] schedule_conflict notification failed for ${job.id}: ${notifyErr.message}`);
          }
        }
      }
    } catch (err) {
      // One job racing to completed/cancelled must not strand the rest
      // of a bulk rain-out — record and continue. This member did NOT move:
      // its row is still live at its old position and (like every member's
      // row, moved or not) stays visible to every later member's occupancy
      // probe, which refuses to schedule on top of it.
      logger.warn(`[rain-out] reschedule failed for ${job.id}: ${err.message}`);
      results.push({ id: job.id, ok: false, error: err.message, statusCode: err.statusCode || 500 });
      continue;
    }

    // The move is COMMITTED past this point. Notification problems —
    // a throwing provider/audit wrapper, a failed forecast fetch —
    // must never mark the job failed, or the tech retries and
    // double-reschedules / double-texts an already-moved appointment.

    // Series shift committed: re-arm every shifted SIBLING's reminders as a
    // SILENT move — sendNotification:false WITHOUT coverDueWindows. The
    // rain-out sends only the anchor's SMS and no series notice, so a
    // sibling shifted inside its 24h window must keep that window pending
    // for the cron's normal day-before reminder; covering it would strand
    // the customer with no message at all (codex P1 — coverDueWindows is
    // reserved for callers that send their own notice). The anchor's
    // re-arm stays with the calling route.
    if (shiftedOccurrences) {
      // Sibling effects — reminder sync (anchor included, idempotent), board
      // broadcasts, the conflict card for windowless landings — run through
      // the shared durable pass: marker-fenced on the series_moves row (a
      // replay re-runs nothing that already landed) and finished by the
      // 15-minute reconciler when this pass dies after the commit
      // (quick_move is a reconciled surface). notify is OFF here on purpose:
      // Quick Move's own moved-SMS below carries the customer text (hook r25
      // P1 — the existing mechanism, not a parallel effects path).
      try {
        const { applySeriesMoveEffects } = require('../routes/admin-dispatch');
        await applySeriesMoveEffects({
          // The LIVE pass never texts through the shared pass — Quick Move's
          // own moved-SMS below is the customer notice; the recorded intent
          // stays on the row for recovery.
          result: { ...seriesResultForEffects, notifyRequested: false },
          serviceId: job.id,
          newDate: target.date,
          newWindow,
          notify: false,
          actorId: actorUserId || null,
          reasonText: null,
          // The batch owns the route-quality flush: every shifted series
          // collects into the same Set the rebooker calls use, and the route
          // refreshes once after this loop (codex #4295 r3 P2).
          qualityDates: rebookerQualityDates,
        });
      } catch (err) {
        logger.error(`[rain-out] series effects pass failed for ${job.id}: ${err.message} — the reconciler finishes it`);
      }
    }

    if (reasonCode === 'customer_noshow') {
      try {
        const MissedAppointment = require('./workflows/missed-appointment');
        await MissedAppointment.evaluateThreshold(
          job.customer_id || service.cust_id || service.customer_id,
          'quick_move_no_show',
        );
      } catch (err) {
        logger.warn(`[rain-out] no-show outreach evaluation failed for ${job.id}: ${err.message}`);
      }
    }

    const chosen = { date: target.date, window: unitVisitStart ? { start: unitVisitStart, end: null } : newWindow };
    let sms = { sent: false, reason: 'not_requested' };
    // Quick Move's own moved-SMS for a SERIES move is tracked on the
    // series_moves row with an EXPIRING claim: notified_at is the claim
    // time while customer_notified is false, and becomes the conclusion
    // once the text went out (customer_notified true). A retry sends only
    // when the text is unclaimed OR the claim is stale (a pass that died
    // between claiming and sending — SERIES_TEXT_CLAIM_MS, the effects
    // lease horizon), so a lost send is recovered and a sent one is never
    // duplicated (hook r26 + r27 P1). A definitive non-send releases the
    // claim. The effects pass above never texts for quick_move
    // (notify_requested is false), so these markers are this block's alone.
    const seriesMoveId = seriesResultForEffects?.seriesMoveId || null;
    let ownsSeriesText = !seriesMoveId;
    if (notifyCustomer && seriesMoveId) {
      try {
        const claimed = await db('series_moves')
          .where({ id: seriesMoveId })
          .where((q) => q
            .whereNull('notified_at')
            .orWhere((stale) => stale.where({ customer_notified: false }).where('notified_at', '<', new Date(Date.now() - SERIES_TEXT_CLAIM_MS))))
          .update({ notified_at: db.fn.now(), customer_notified: false });
        ownsSeriesText = Number(claimed) === 1;
        if (!ownsSeriesText) sms = { sent: false, reason: 'replayed' };
      } catch (err) {
        // Marker store unavailable: a fresh commit still texts (a possible
        // duplicate beats a silent skip); a replay stays quiet.
        logger.warn(`[rain-out] series text claim failed for ${seriesMoveId}: ${err.message}`);
        ownsSeriesText = !seriesReplayed;
        if (!ownsSeriesText) sms = { sent: false, reason: 'replayed' };
      }
    }
    if (unitMovePartial) sms = { sent: false, reason: 'grouped_move_incomplete' };
    if (notifyCustomer && ownsSeriesText && !unitMovePartial) {
      try {
        const customer = job.id === serviceId
          ? {
            id: service.cust_id || service.customer_id, phone: service.phone, first_name: service.first_name,
            zip: service.zip, latitude: service.customer_latitude, longitude: service.customer_longitude,
          }
          : await db('customers').where({ id: job.customer_id }).first('id', 'phone', 'first_name', 'zip', 'latitude', 'longitude');
        sms = await sendMovedSms({
          job, customer, reasonCode, chosen, serviceId: job.id,
          // Anchor only — a stop-specific note (gate code, pet warning)
          // must never fan out to the rest of the route's customers.
          customerNote: job.id === serviceId ? note : null,
          actorUserId,
          forecastHealth,
          operatorInitiated,
          // Capped move: send from what the pre-move segment check
          // observed — Custom: the exact { url, body }; preset: the v3 row
          // state + snapshot (see sendMovedSms header).
          ...(job.id === serviceId && prebuiltSms
            ? { prebuiltSms }
            : {}),
        });
      } catch (err) {
        logger.warn(`[rain-out] post-move notification failed for ${job.id}: ${err.message}`);
        sms = { sent: false, reason: err.message };
      }
      if (seriesMoveId && ownsSeriesText) {
        try {
          let closeOwed = false;
          if (sms.sent) {
            // The anchor's reminder close is PART of this claimed effect —
            // before the text concludes — so a pass that dies here leaves
            // the claim (retried), never a concluded text beside a still-
            // armed due reminder (codex r15 P1). The routes' later cover/
            // close is idempotent over this. markRescheduleNoticeSent
            // swallows its error and resolves null: then the TEXT is done
            // but the close is owed — recorded as customer_notified with
            // notified_at NULL, the state the reconciler's close-only
            // branch finishes without re-sending (codex r16 P1).
            const AppointmentReminders = require('./appointment-reminders');
            const closed = await AppointmentReminders.markRescheduleNoticeSent([job.id]);
            closeOwed = closed === null || closed === undefined;
          }
          if (closeOwed) {
            await db('series_moves').where({ id: seriesMoveId }).update({ customer_notified: true, notified_at: null });
            logger.warn(`[rain-out] series text sent for ${job.id} but the reminder close failed — left for the reconciler to redo the close`);
          } else if (sms.sent || sms.reason === 'QUIET_HOURS_HOLD') {
            // Sent — or QUEUED: a quiet-hours hold is a deferral the sender
            // delivers itself once the window opens, so the text is OWNED
            // and concluded here (customer_notified true). Leaving it as a
            // bare claim would read as an abandoned claim after the lease
            // horizon and the reconciler would send a second confirmation
            // beside the queued one (hook r29 P1).
            await db('series_moves').where({ id: seriesMoveId }).update({ customer_notified: true });
          } else {
            // Definitive non-send: release the claim so a retry may send.
            await db('series_moves').where({ id: seriesMoveId }).update({ notified_at: null, customer_notified: false });
          }
        } catch (err) {
          logger.warn(`[rain-out] series text marker update failed for ${seriesMoveId}: ${err.message}`);
        }
      }
    }

    results.push({
      id: job.id, ok: true, replayed: seriesReplayed, newDate: target.date, newWindow, smsSent: sms.sent, smsReason: sms.sent ? null : sms.reason,
      // applySeriesMoveEffects already broadcast this stop's board update; a
      // caller that emits one per moved stop must skip it (no double emit).
      ...(shiftedOccurrences ? { boardBroadcastBySeriesEffects: true, seriesMoveId } : {}),
      ...(memberWarnings.length ? { warnings: memberWarnings } : {}),
      // The repair the alert names must match the actual failure (codex
      // #3609 r34): a parent-retarget failure has ZERO stragglers — every
      // service moved but the visit record still describes the old stop —
      // so "fix the stragglers" would send staff hunting rows that are
      // fine. Re-saving the stop rewrites the visit record (and a full
      // success releases the retained reminder hold).
      ...(unitMovePartial ? {
        needsAttention: {
          code: 'VISIT_MOVE_INCOMPLETE',
          // Shared builder (codex r44) — same guidance rules as the
          // dispatch response, one mechanism.
          message: require('./visit-groups').incompleteMoveMessage(unitMovePartial.failedMembers || [], unitMovePartial.parentRetargetFailed === true),
          memberIds: unitMovePartial.memberIds,
        },
      } : {}),
    });
  }

  // Carried siblings that were NOT in this batch (a single-stop rain-out of
  // a grouped service, codex #3609 r22 P2): the unit move moved them, but
  // the loop had no job row of theirs to record — and the endpoint
  // broadcasts result.results only, so other open boards would keep them
  // stale until a full refresh. Record them as covered members.
  const recorded = new Set(results.map((r) => String(r.id)));
  for (const id of coveredIds) {
    if (recorded.has(id)) continue;
    results.push({ id, ok: true, coveredByVisit: coveredVisitOf.get(id) || 'visit', newDate: target.date, smsSent: false, smsReason: 'covered_by_visit' });
  }

  // Handed to the caller's own qualityDates set so ONE flush after its
  // per-job board-broadcast loop covers both — the caller no longer needs a
  // second flush for what the rebooker calls above already collected.
  return { ...summarizeCommitResults(results), qualityDates: [...rebookerQualityDates] };
}

// Members a unit move REPRESENTED: the rows it moved plus the rows the plan
// found already at the target (visitMove.unchanged — e.g. a windowless
// sibling on a same-day window move). Both are covered by that visit's
// move: never re-moved, never texted again as a second stop (codex #3609
// r19). Members the mover reported failed are not covered — the loop
// reaches them individually.
function coveredIdsFrom(r) {
  const vm = r && r.visitMove;
  if (!vm) return [];
  return [...(vm.moved || []), ...(vm.unchanged || [])].map(String);
}

// The commit summary the sheets render. A member already carried by its
// visit's unit move (coveredByVisit) is not a second physical stop (local
// codex audit): the tech sheet compares movedCount with texts sent, so
// covered rows never inflate it ("1/2 texted") — they are counted apart.
function summarizeCommitResults(results) {
  const moved = results.filter((r) => r.ok && !r.coveredByVisit);
  const covered = results.filter((r) => r.ok && r.coveredByVisit);
  // Every advisory overlap warning from every moved stop, flattened: a
  // series shift returns one dated warning per clashing occurrence, so the
  // count is per WARNING (per clashing date), never per stop, and the sheets
  // render the dated text rather than a bare count.
  const overlapWarnings = moved.flatMap((r) => (Array.isArray(r.warnings) ? r.warnings : []));
  // Hard attention items (a grouped stop that moved only partly — the
  // customer was NOT texted): surfaced top-level so the sheets render them
  // as repairs, never buried as a soft warning (owner ruling 2026-08-30).
  const needsAttention = moved.filter((r) => r.needsAttention).map((r) => ({ id: r.id, ...r.needsAttention }));
  return {
    ok: moved.length > 0,
    reason: moved.length === 0 ? (results[0]?.error || 'nothing_moved') : undefined,
    movedCount: moved.length,
    coveredCount: covered.length,
    failedCount: results.length - moved.length - covered.length,
    overlapCount: overlapWarnings.length,
    overlapWarnings,
    ...(needsAttention.length ? { needsAttention } : {}),
    results,
  };
}

// ── Quick Move "let the customer pick a day" ──
//
// Owner approved 2026-11-01. Instead of a new time, the technician or the
// office hands a recurring plan visit to its customer: the visit leaves
// today's route (scheduled_date moves to the due date, today + 8 days ET, with
// no window, and Auto-Dispatch's recurring_dispatch_due_date is that date),
// and the customer gets ONE text with their /reschedule/:token link. They may
// pick a route-fit time until customer_pick_by (24 hours after the hand-off,
// rounded up to the quarter hour); until then Auto-Dispatch skips the visit
// (migration 20261101163000). After it, the next 04:10 ET run (tomorrow's or
// the day after's) books the visit in [due - 3, due + 3], every day of which
// is more than 72 hours out, so the existing 72-hour reminder still tells the
// customer.
//
// Not commit(): commit() books a date AND a window, and the rebooker cannot
// clear a window. Every check runs before anything is written, and a refusal
// writes nothing: the visit never leaves the route unless its one text can go
// out (opt-out and consent, the template row, the link and the 2-segment cap
// are all judged first). A text that still fails after the write (a link
// build or provider failure) leaves the visit handed off and says so
// (textSent false + needsAttention), like a Quick Move whose moved-SMS did not
// send.
const PICK_TEMPLATE_KEY = 'rain_out_customer_pick_v2';
const PICK_DUE_DAYS = 8;
// The customer has 24 hours from the text to pick (owner 2026-11-02; the text
// goes out in the same request, seconds after the hand-off). The deadline is
// rounded UP to the quarter hour, so it is never less than 24 hours and reads
// as a plain clock time ("Tue 11 AM", "Tue 11:15 AM").
const PICK_WINDOW_MS = 24 * 60 * 60 * 1000;
const PICK_BY_STEP_MS = 15 * 60 * 1000;
// en_route is live: it lands on 'confirmed' with its tracker lifecycle
// rewound, as every live move does. on_site is not handed over.
const PICK_STATUSES = new Set(['pending', 'confirmed', 'en_route']);
// The one sentence the text drops when it is what bills a third segment. Only
// a row that kept the 2026-11-01 wording ends with it (the 2026-11-02 body,
// migration 20261102170000, has no optional sentence).
const PICK_OPTIONAL_TAIL = ' Questions? Reply here.';
// The hand-off's reschedule_log marker (in notes; reason_code is why the visit moved).
const PICK_LOG_MARKER = 'customer_pick';
const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

// The preset reasons a hand-off may name: weather, or an extra reason while
// GATE_QUICKMOVE_EXTRA_REASONS is on. Never 'custom' (the text has no slot for
// the dispatcher's own words).
function pickReasonCodes() {
  return [...Object.keys(WEATHER_PHRASES), ...(extraReasonsEnabled() ? Object.keys(EXTRA_REASON_LEADS) : [])];
}

// dueDate: the ET date the visit is parked on; pickBy: 24 hours from now,
// rounded up to the quarter hour, an instant. Epoch quarter hours are ET
// quarter hours (ET is a whole number of hours from UTC).
function pickDates(now = new Date()) {
  return {
    dueDate: etDateString(addETDays(now, PICK_DUE_DAYS)),
    pickBy: new Date(Math.ceil((now.getTime() + PICK_WINDOW_MS) / PICK_BY_STEP_MS) * PICK_BY_STEP_MS),
  };
}

// "Wed 8 PM" / "Wed 8:15 PM": the ET short weekday and clock, built from
// etParts so the label is plain GSM-7 whatever the runtime's Intl data puts
// before "PM". The minutes show only when not :00.
function pickByLabel(pickBy) {
  const { dayOfWeek, hour, minute } = etParts(pickBy);
  const clock = `${hour % 12 || 12}${minute ? `:${pad2(minute)}` : ''}`;
  return `${WEEKDAY_SHORT[dayOfWeek]} ${clock} ${hour >= 12 ? 'PM' : 'AM'}`;
}

// pending and confirmed keep their status; a live visit lands on 'confirmed'.
function pickLandedStatus(status) {
  return status === 'en_route' ? 'confirmed' : status;
}

// The first visit rule the row fails, or null. Judged on the loaded row and
// again on the locked row inside the write.
function pickVisitRefusal(row, now) {
  if (require('./visit-hold').rowIsHeld(row)) return 'visit_on_hold';
  if (row.is_recurring !== true || !row.recurring_parent_id) return 'not_recurring_plan_visit';
  if (row.visit_id) return 'grouped_stop';
  if (!PICK_STATUSES.has(String(row.status))) return 'status_not_eligible';
  if (dateOnlyString(row.scheduled_date) > etDateString(now)) return 'future_scheduled_date';
  // The text promises Auto-Dispatch books the visit when the customer does not
  // pick, and the hand-off keeps a staff lock or exclusion. Ask Auto-Dispatch's
  // own hold rule about the row as the hand-off leaves it (confirmation cleared).
  const { heldOutOfAutoDispatch } = require('./auto-dispatch/eligibility');
  if (heldOutOfAutoDispatch({ ...row, customer_confirmed: false })) return 'auto_dispatch_held';
  return null;
}

// The canonical send's own opt-out and consent verdict for this phone and
// visit (send-customer-message check_suppression + check_consent_for_purpose:
// STOP and non-mobile suppression, sms_enabled, the appointment flag and the
// property's own toggles), read before anything moves. An unreadable verdict
// refuses: the hand-off promises a text.
async function pickTextRefusal(service) {
  const { normalizeRecipient } = require('./messaging/send-customer-message');
  const { loadContactState, checkConsentForPurpose } = require('./messaging/validators/consent');
  const { loadSuppressionState, checkSuppression } = require('./messaging/validators/suppression');
  const input = {
    to: normalizeRecipient(service.phone),
    channel: 'sms',
    audience: 'customer',
    purpose: 'appointment',
    customerId: service.cust_id || service.customer_id,
    appointmentId: String(service.id),
  };
  const policy = require('./messaging/policy').resolvePolicy(input.audience, input.purpose);
  const state = await loadSuppressionState(input, await loadContactState(input));
  // The send fails open on an unreadable suppression read; a check that takes
  // the visit off the route must not (autopay-setup-link's preflight rule).
  if (state.lookupFailed || state.suppressionLookupFailed) return 'text_check_failed';
  for (const check of [checkSuppression, checkConsentForPurpose]) {
    const verdict = await check(input, policy, state);
    if (!verdict.ok) return /LOOKUP_FAILED$/.test(String(verdict.code || '')) ? 'text_check_failed' : 'customer_texts_off';
  }
  return null;
}

// The template row as it stands now: the one observation the pre-write
// measurement and the send both render (customTemplateSnapshot's rule).
// Null = absent or disabled (the ops kill switch).
async function pickTemplateSnapshot() {
  const row = await db('sms_templates').where({ template_key: PICK_TEMPLATE_KEY }).first('body', 'is_active');
  return row && row.is_active !== false && row.body ? String(row.body) : null;
}

// A placeholder of the link's real length: the code of the visit's existing
// short link (the one the send reuses) or of a fresh code's placeholder,
// masked, so a measured body or a staff preview never carries a working link.
function placeholderOfLength(url) {
  return String(url).replace(/(\/(?:l|reschedule)\/)([^/?#\s]+)$/, (_match, prefix, code) => `${prefix}${'x'.repeat(code.length)}`);
}

// Every check before the write except the reason's own text: the visit, the
// customer, Auto-Dispatch's customer fallback (the fallback the text
// promises), the office review, the text verdict, the template row and the
// link. previewUrl is a placeholder of the link the send will use (the
// visit's existing short code, or a fresh code's length); nothing is minted
// here. Throws on a read failure (callers refuse).
// The text promises Auto-Dispatch books the visit if the customer does not
// pick. Null when its run could; else the refusal. Each check is Auto-Dispatch's
// own rule (or the rebooker's, for the non-admin move it makes), asked about the
// row as the hand-off leaves it: parked on the due date, with no window. The
// staff lock and exclusion are pickVisitRefusal's (they are rechecked on the
// locked row); the day-move guard and the person-placed check never hold a
// windowless due-date row, and AUTO_DISPATCH_REQUIRE_PORTAL_PREFERENCES
// already turns isCustomerRecurringDispatchEnabled() off. The automatic-move
// limit is not asked: this row is a pick fallback row, which the night run may
// place at the limit (owner 2026-11-17; move-limit.js pickFallbackDue).
async function autoDispatchFallbackRefusal(service, now) {
  const adConfig = require('./auto-dispatch/config');
  if (!adConfig.isCustomerRecurringDispatchEnabled()) return 'auto_dispatch_off';
  // No usable location: MISSING_GEO.
  if (!require('./auto-dispatch/geo').resolveGeo(service)) return 'no_location';
  // The parked date must be one the plan's calendar allows a non-admin mover:
  // in season (OFF_SEASON) and inside the visit's own lawn round (OUT_OF_ROUND,
  // measured from the date it sits on now, before the hand-off moves it).
  const { dueDate } = pickDates(now);
  if (require('./recurring-appointment-seeder').clampDateToSeason(service.recurring_pattern, dueDate) !== dueDate) return 'out_of_season';
  if (SmartRebooker.leavesOwnRound(service.recurring_pattern, dateOnlyString(service.scheduled_date), dueDate, etDateString(now))) return 'out_of_round';
  // An unresolved plan_lapsed alert: RECURRING_PLAN_INACTIVE (same read, same fail-open rule).
  if (!(await require('./auto-dispatch/eligibility').isRecurringPlanActive(service, db)).active) return 'plan_lapsed';
  return null;
}

async function pickContext(service, now) {
  const refusal = pickVisitRefusal(service, now);
  if (refusal) return { ok: false, reason: refusal };
  // An active, not archived customer with a phone.
  if (service.customer_active !== true || service.customer_deleted_at) return { ok: false, reason: 'customer_inactive' };
  if (!service.phone) return { ok: false, reason: 'no_phone' };
  const fallbackRefusal = await autoDispatchFallbackRefusal(service, now);
  if (fallbackRefusal) return { ok: false, reason: fallbackRefusal };
  // The landed row (confirmation cleared) must stay one the customer may see
  // and move, or the link would open a refusal.
  const { isUnreviewedDispatchOwned } = require('./call-booking-source-actions');
  if (isUnreviewedDispatchOwned({ ...service, status: pickLandedStatus(service.status), customer_confirmed: false })) {
    return { ok: false, reason: 'office_review_pending' };
  }
  const textRefusal = await pickTextRefusal(service);
  if (textRefusal) return { ok: false, reason: textRefusal };
  const templateBody = await pickTemplateSnapshot();
  if (!templateBody) return { ok: false, reason: 'pick_template_unavailable' };
  const built = await buildRescheduleLink(service.id, {
    customerId: service.cust_id || service.customer_id,
    reuseExisting: true,
    previewOnly: true,
    assumeConfirmed: true,
  });
  if (built.failed) return { ok: false, reason: 'link_unavailable' };
  if (!built.url) return { ok: false, reason: 'no_reschedule_link' };
  return { ok: true, templateBody, previewUrl: placeholderOfLength(built.url) };
}

// The hand-off text for one reason (rain_out_customer_pick_v2): puts "Waves"
// up front and uses the same concise percentage-free reason clause as moved
// texts, with exact catalog service casing. Also supplies `reason_lead` so
// pre-deploy persisted v1 snapshots recovered by rain-out-batch.js render
// cleanly with zero unresolved placeholders and zero percentages.
async function renderPickBody({ service, reasonCode, url, templateBody, pickBy }) {
  const { REQUIRED_TEMPLATE_PLACEHOLDERS } = require('../routes/admin-sms-templates');
  return renderSmsTemplate(PICK_TEMPLATE_KEY, {
    first_name: service.first_name || 'there',
    reason_clause: composeReasonClause({ reasonCode }),
    reason_lead: composeWeatherLead({ reasonCode }),
    service_type: formatQuickMoveServiceLabel(service.service_type),
    pick_url: url,
    pick_by: pickByLabel(pickBy),
  }, { workflow: 'tech_rain_out', entity_type: 'scheduled_service', entity_id: service.id }, {
    noVariants: true,
    requiredVars: REQUIRED_TEMPLATE_PLACEHOLDERS[PICK_TEMPLATE_KEY],
    templateBody,
  });
}

// The text held to MOVED_SMS_MAX_SEGMENTS as it sends: the rendered body, or
// the body without its closing " Questions? Reply here." when that sentence
// is what bills the third segment; null when neither fits.
function fitPickBody(body) {
  if (!body) return null;
  if (measureAsSent(body).segmentCount <= MOVED_SMS_MAX_SEGMENTS) return body;
  if (!body.endsWith(PICK_OPTIONAL_TAIL)) return null;
  const shorter = body.slice(0, -PICK_OPTIONAL_TAIL.length);
  return measureAsSent(shorter).segmentCount <= MOVED_SMS_MAX_SEGMENTS ? shorter : null;
}

// The pre-write verdict for one reason: the context checks, then the reason's
// text, rendered with the preview link, must fit the cap and pass the send
// guards. Never throws: a failed read refuses.
async function preparePickText({ service, reasonCode, now, pickBy }) {
  try {
    const context = await pickContext(service, now);
    if (!context.ok) return context;
    const rendered = await renderPickBody({ service, reasonCode, url: context.previewUrl, templateBody: context.templateBody, now, pickBy });
    const body = fitPickBody(rendered);
    if (rendered && !body) return { ok: false, reason: 'pick_text_too_long' };
    if (!body || customBodySendBlocked(body)) return { ok: false, reason: 'pick_text_unavailable' };
    return { ok: true, templateBody: context.templateBody };
  } catch (err) {
    logger.warn(`[rain-out] customer-pick checks failed for ${service.id} — not handed off: ${err.message}`);
    return { ok: false, reason: 'pick_check_failed' };
  }
}

// True when the locked row is no longer the visit the checks judged: its date
// or start moved, it left the fenced technician, it was filed under another
// customer, or it stopped being eligible.
function handOffStateChanged(locked, read, requireAssignedTechnicianId, now) {
  if (!locked) return true;
  if (dateOnlyString(locked.scheduled_date) !== dateOnlyString(read.scheduled_date)) return true;
  if ((toHHMM(locked.window_start) || null) !== (toHHMM(read.window_start) || null)) return true;
  if (String(locked.customer_id || '') !== String(read.customer_id || '')) return true;
  if (requireAssignedTechnicianId && String(locked.technician_id || '') !== String(requireAssignedTechnicianId)) return true;
  return !!pickVisitRefusal(locked, now);
}

// The move's own log row, shaped like rescheduleOnce's (slot and occurrence
// scope frozen from the locked row). reschedule_log has no actor column; the
// text's sms_log row carries the acting user.
// The dispatch sheet's counter ("{remaining} left · 2-segment limit"): the
// tightest preview wins — the segments its text costs and the room it leaves
// under the 2-segment cap (same arithmetic as previewMovedSms).
function tighterPickSegments(prev, body) {
  const seg = measureAsSent(body);
  const remaining = (seg.encoding === 'GSM_7' ? 153 : 67) * MOVED_SMS_MAX_SEGMENTS - usedCapacity(seg);
  return prev && prev.remaining <= remaining ? prev : { count: seg.segmentCount, remaining };
}

function handOffLogRow(locked, dueDate, initiatedBy, reasonCode) {
  return {
    scheduled_service_id: locked.id,
    customer_id: locked.customer_id,
    original_date: locked.scheduled_date,
    new_date: dueDate,
    // The row a Quick Move to a set time writes: reason_code is why the visit
    // moved, so every reader of that code sees the hand-off too ("customer not
    // home" counts toward the 2-in-90 missed-visit outreach like a no-show Quick
    // Move). notes marks it as the hand-off for the pick page and its reports.
    reason_code: reasonCode,
    initiated_by: initiatedBy,
    notes: PICK_LOG_MARKER,
    original_window: locked.window_start ? `${locked.window_start}-${locked.window_end}` : null,
    new_window: null,
    occurrence_service_type: locked.service_type || null,
    occurrence_service_id: locked.service_id || null,
    occurrence_property_id: locked.property_id || null,
  };
}

// The hand-off write: one transaction on the locked row. Returns
// { ok: false, reason: 'state_changed' } with nothing written, or
// { ok: true, locked, status, rewound }.
async function writeHandOff({ service, dueDate, pickBy, initiatedBy, reasonCode, requireAssignedTechnicianId, now }) {
  const { handoffFields } = require('./scheduling/plan-taken-hour');
  const { scheduledServiceTrackTokenExpiry } = require('./track-token-expiry');
  return db.transaction(async (trx) => {
    const locked = await trx('scheduled_services').where({ id: service.id }).forUpdate().first();
    if (handOffStateChanged(locked, service, requireAssignedTechnicianId, now)) return { ok: false, reason: 'state_changed' };
    const status = pickLandedStatus(locked.status);
    // Every date move rewinds a live or tracker-stamped row (rescheduleOnce's rule).
    const rewound = SmartRebooker.needsLifecycleRewind(locked);
    await trx('scheduled_services').where({ id: locked.id }).update({
      ...handoffFields(dueDate),
      scheduled_date: dueDate,
      status,
      // The customer confirmed the old date, not the due date this hand-off sets.
      customer_confirmed: false,
      confirmed_at: null,
      customer_pick_by: pickBy,
      ...(rewound ? SmartRebooker.LIVE_LIFECYCLE_RESET : {}),
      // A this-visit-only date move of a cadence visit (see dateExceptionStamp).
      ...SmartRebooker.dateExceptionStamp(locked, initiatedBy),
      track_token_expires_at: scheduledServiceTrackTokenExpiry(trx, dueDate, null),
      updated_at: new Date(),
    });
    // The row just went windowless: pre-close its armed reminder in THIS
    // transaction, or the sync trigger leaves it armed for the 08:00
    // placeholder (the series sweep makes the same call).
    await require('./appointment-reminders').precloseWindowlessReminderInTx(trx, locked.id);
    if (status !== locked.status) await SmartRebooker.applyLiveMoveHistory(trx, locked);
    await trx('reschedule_log').insert(handOffLogRow(locked, dueDate, initiatedBy, reasonCode));
    // A flagged "not closed out" visit whose slot changes is rebooked
    // (rescheduleOnce's rule; savepoint-confined, never blocks the write).
    await require('./not-closed-out').resolveForService({ serviceId: locked.id, resolution: 'rebooked', resolvedBy: initiatedBy, trx });
    await require('./dispatch-alerts').autoResolveOverdueAlertsForReschedule({
      jobId: locked.id, newDate: dueDate, newWindowEnd: null, resolvedBy: null, arrivedAt: locked.arrived_at || locked.check_in_time || locked.actual_start_time, completedAt: locked.completed_at, trx,
    });
    return { ok: true, locked, status, rewound };
  });
}

// What a staff move does once it commits (rescheduleOnce): release a
// technician still pinned to a rewound visit and refresh its open tracker, and
// tell the assigned technician the visit left the route (skipped for their own
// hand-off). Best-effort: the hand-off already committed.
async function afterHandOffCommit({ written, dueDate, actorUserId, initiatedBy, reasonCode }) {
  const { locked, status, rewound } = written;
  try {
    if (rewound) {
      await SmartRebooker.applyLiveMovePostCommitEffects(
        { ...locked, scheduled_date: dueDate, window_start: null, window_end: null, status },
        { toStatus: status },
      );
    }
    if (locked.technician_id) {
      void require('./tech-visit-notifications').notifyVisitRescheduled({
        visitId: locked.id,
        technicianId: locked.technician_id,
        actorId: actorUserId || initiatedBy,
        previous: { date: locked.scheduled_date, windowStart: locked.window_start, windowEnd: locked.window_end },
        snapshot: { date: dueDate, windowStart: null, windowEnd: null },
      });
    }
  } catch (err) {
    logger.warn(`[rain-out] customer-pick follow-up effects failed for ${locked.id} (hand-off committed): ${err.message}`);
  }
  // A "customer not home" hand-off is a missed visit, as a no-show Quick Move is
  // (commit() runs the same check): its row counts, so weigh the 2-in-90 outreach.
  if (reasonCode === 'customer_noshow') {
    try {
      await require('./workflows/missed-appointment').evaluateThreshold(locked.customer_id, 'quick_move_no_show');
    } catch (err) {
      logger.warn(`[rain-out] no-show outreach evaluation failed for ${locked.id} (hand-off committed): ${err.message}`);
    }
  }
}

// The one hand-off text, sent like the moved-SMS (sendMovedSms): the visit's
// link built on the LANDED row (reusing its short code; the dead-link guard
// now applies), the snapshot rendered with it and held to the cap again, then
// the canonical send. { sent: true } only for a real provider send.
async function sendPickText({ service, reasonCode, templateBody, now, pickBy, actorUserId, operatorInitiated }) {
  const customerId = service.cust_id || service.customer_id;
  const built = await buildRescheduleLink(service.id, { customerId, reuseExisting: true });
  if (!built.url) return { sent: false, reason: built.failed ? 'link_failed' : 'no_link' };
  const body = fitPickBody(await renderPickBody({ service, reasonCode, url: built.url, templateBody, now, pickBy }));
  if (!body) return { sent: false, reason: 'text_unavailable' };
  const result = await sendCustomerMessage({
    to: service.phone,
    body,
    channel: 'sms',
    audience: 'customer',
    purpose: 'appointment',
    customerId,
    appointmentId: String(service.id),
    // A move hold another mover stamps stops this text as it stops the
    // moved-SMS. The text quotes no slot, so there is no rendered slot to pin.
    enforceMoveHold: true,
    identityTrustLevel: 'phone_matches_customer',
    // An operator's tap (sendMovedSms's send-window rule).
    ...(operatorInitiated ? { operatorInitiated: true } : {}),
    metadata: {
      // The per-template kill-switch key (twilio.js) and the row that rendered.
      original_message_type: PICK_TEMPLATE_KEY,
      reason_code: publicMoveReasonCode(reasonCode),
      ...(actorUserId ? { adminUserId: actorUserId } : {}),
      templateKey: PICK_TEMPLATE_KEY,
    },
  });
  if (result?.blocked || result?.sent === false) return { sent: false, reason: result.code || result.reason || 'blocked' };
  if (!isRealProviderSend(result)) return { sent: false, reason: result?.providerMessageId || 'send_suppressed' };
  return { sent: true };
}

// The sheets' reading of a hand-off: Quick Move's commit summary for the one
// moved stop (lib/quickMoveResult.js reads "customer NOT texted" from it as
// for any Quick Move) plus the hand-off's own fields. qualityDates: both days
// for the routes' one route-quality flush.
function handOffResult({ locked, dueDate, pickBy, text }) {
  const textSent = text.sent === true;
  const smsReason = textSent ? null : text.reason;
  return {
    ok: true,
    dueDate,
    pickBy: pickBy.toISOString(),
    pickByLabel: pickByLabel(pickBy),
    textSent,
    needsAttention: textSent ? [] : [{
      id: locked.id, code: 'CUSTOMER_NOT_TEXTED', message: 'Customer not texted — follow up manually', reason: smsReason,
    }],
    qualityDates: [dateOnlyString(locked.scheduled_date), dueDate].filter(Boolean),
    movedCount: 1,
    coveredCount: 0,
    failedCount: 0,
    overlapCount: 0,
    overlapWarnings: [],
    results: [{ id: locked.id, ok: true, newDate: dueDate, newWindow: null, smsSent: textSent, smsReason }],
  };
}

/**
 * Hand a recurring plan visit to its customer (see the section header).
 *
 * @param {object} args
 * @param {string} args.serviceId
 * @param {string} args.reasonCode  weather_* | an extra reason while GATE_QUICKMOVE_EXTRA_REASONS is on
 * @param {string} [args.initiatedBy='tech']  'tech' (tech app) | 'admin' (dispatch), for the audit rows
 * @param {string} [args.actorUserId]  stamped as the text's adminUserId
 * @param {string} [args.requireAssignedTechnicianId]  a technician caller: the write is fenced to them
 * @param {boolean} [args.operatorInitiated=false]  send-window exemption (authenticated routes only)
 * @returns {Promise<object>} { ok: false, reason } with nothing written, or handOffResult's shape.
 */
// What both customer-pick routes answer for a refused hand-off (nothing was
// written): the sheet shows `error`; `reason` stays the machine code.
const PICK_REFUSAL_COPY = {
  not_found: 'Visit not found.',
  bad_reason: 'Pick a weather or schedule reason to hand this visit off.',
  visit_on_hold: 'This visit is on hold — release the hold before handing it off.',
  not_recurring_plan_visit: 'Only recurring plan visits can be handed to the customer.',
  grouped_stop: 'This stop is grouped with another visit, so the customer cannot pick a day for it.',
  status_not_eligible: 'This visit can no longer be handed off.',
  future_scheduled_date: "Quick Move applies to today's route.",
  auto_dispatch_held: 'This visit is locked or excluded from Auto-Dispatch, so nothing would book it if the customer does not pick.',
  customer_inactive: 'This customer is not active.',
  no_phone: 'There is no phone number to text.',
  auto_dispatch_off: 'Auto-Dispatch is off, so nothing would book this visit if the customer does not pick.',
  no_location: 'This visit has no map location, so Auto-Dispatch could not book it if the customer does not pick.',
  plan_lapsed: 'This plan has lapsed, so Auto-Dispatch would not book this visit if the customer does not pick.',
  out_of_season: 'A week from now is outside this seasonal plan, so pick a day yourself.',
  out_of_round: 'A week from now is outside this lawn round, so pick a day yourself.',
  office_review_pending: 'This booking is waiting for office review.',
  customer_texts_off: 'This customer does not get texts.',
  text_check_failed: 'Could not check whether this customer gets texts. Try again.',
  pick_template_unavailable: 'The pick-a-day text is turned off.',
  pick_text_unavailable: 'The pick-a-day text could not be written for this visit.',
  pick_text_too_long: 'The pick-a-day text is too long for this service name.',
  no_reschedule_link: 'Could not make the pick link. Try again.',
  link_unavailable: 'Could not make the pick link. Try again.',
  pick_check_failed: 'Could not check this visit. Try again.',
  state_changed: 'This visit changed. Refresh and try again.',
};

function pickRefusalResponse(reason) {
  const status = reason === 'not_found' ? 404 : reason === 'bad_reason' ? 400 : 409;
  return { status, body: { error: PICK_REFUSAL_COPY[reason] || 'This visit cannot be handed off.', reason } };
}

async function handOffToCustomer({ serviceId, reasonCode, initiatedBy = 'tech', actorUserId = null, requireAssignedTechnicianId = null, operatorInitiated = false } = {}) {
  if (!pickReasonCodes().includes(reasonCode)) return { ok: false, reason: 'bad_reason' };
  const service = await loadServiceWithCustomer(serviceId);
  if (!service) return { ok: false, reason: 'not_found' };
  const now = new Date();
  const { dueDate, pickBy } = pickDates(now);
  const prepared = await preparePickText({ service, reasonCode, now, pickBy });
  if (!prepared.ok) return prepared;
  const written = await writeHandOff({ service, dueDate, pickBy, initiatedBy, reasonCode, requireAssignedTechnicianId, now });
  if (!written.ok) return written;
  await afterHandOffCommit({ written, dueDate, actorUserId, initiatedBy, reasonCode });
  let text;
  try {
    text = await sendPickText({
      service, reasonCode, templateBody: prepared.templateBody, now, pickBy, actorUserId, operatorInitiated,
    });
  } catch (err) {
    logger.warn(`[rain-out] customer-pick text failed for ${service.id} (hand-off committed): ${err.message}`);
    text = { sent: false, reason: 'send_failed' };
  }
  return handOffResult({ locked: written.locked, dueDate, pickBy, text });
}

// The sheets' offer (getOptions, and the options refusal of a technician
// whose switch is off): whether this visit can be handed to its customer, the
// deadline, and the exact text per preset reason with the link the hand-off
// measures. Never throws: a failed check
// reads as unavailable.
async function customerPickOffer(serviceOrId, now = new Date()) {
  const { pickBy } = pickDates(now);
  const offer = {
    available: false, unavailableReason: null, pickBy: pickBy.toISOString(), pickByLabel: pickByLabel(pickBy),
    previewByReason: {}, segments: null,
  };
  let failure = 'pick_text_unavailable';
  try {
    const service = serviceOrId && typeof serviceOrId === 'object' ? serviceOrId : await loadServiceWithCustomer(serviceOrId);
    const context = service ? await pickContext(service, now) : { ok: false, reason: 'not_found' };
    if (!context.ok) return { ...offer, unavailableReason: context.reason };
    for (const reasonCode of pickReasonCodes()) {
      const rendered = await renderPickBody({ service, reasonCode, url: context.previewUrl, templateBody: context.templateBody, now, pickBy });
      // A render failure is the template row's (every reason fails alike): one audit row, not one per reason.
      if (!rendered) break;
      const body = fitPickBody(rendered);
      if (!body) failure = 'pick_text_too_long';
      if (!body || customBodySendBlocked(body)) continue;
      offer.previewByReason[reasonCode] = body;
      offer.segments = tighterPickSegments(offer.segments, body);
    }
  } catch (err) {
    logger.warn(`[rain-out] customer-pick offer failed for ${serviceOrId?.id || serviceOrId}: ${err.message}`);
    return { ...offer, unavailableReason: 'pick_check_failed' };
  }
  const available = Object.keys(offer.previewByReason).length > 0;
  return { ...offer, available, unavailableReason: available ? null : failure };
}

module.exports = {
  getOptions,
  commit,
  // Quick Move "let the customer pick a day".
  handOffToCustomer,
  // The notes value on a hand-off's reschedule_log row (the visit sits on its due day with no time until the
  // customer picks one): visit-loops-facts.js reads it so a hand-off never counts as a booked move.
  PICK_LOG_MARKER,
  pickRefusalResponse,
  customerPickOffer,
  previewMovedSms,
  checkTarget,
  checkSlots,
  SLOT_CHECK_TARGET_CAP,
  // Tech-blind occupancy guard, consumed by the find-time hint path —
  // the slot engine walks per-technician routes, so technician-null rows
  // are invisible to it and only this predicate can veto those hours.
  loadOccupancy,
  conflictsForTarget,
  // Shared helpers consumed by services/rain-out-batch.js (GATE_RAINOUT_BATCH_MOVER).
  sendMovedSms,
  // Shared with services/customer-day-move.js (GATE_QUICKMOVE_CUSTOMER_DAY).
  bookedTarget, routeShiftRows, prepareNoteRungSms, summarizeCommitResults, aboutStops, movedTextLinksDay,
  MOVABLE_STATUSES,
  PICK_TEMPLATE_KEY,
  preparePickText,
  writeHandOff,
  afterHandOffCommit,
  renderPickBody,
  fitPickBody,
  pickDates,
  pickByLabel,
  loadServiceWithCustomer,
  PUBLIC_MOVE_REASON_CODES,
  publicMoveReasonCode,
  _test: {
    summarizeCommitResults,
    coveredIdsFrom,
    sameDayOptions, customerArrivalOption, minutesToHHMM, hhmmToMinutes, WEATHER_PHRASES,
    composeReasonClause, buildMoveLinkClause, formatQuickMoveServiceLabel, formatCustomLead,
    composeWeatherLead, composeDayBeforeWeatherLead, composeBetterDayClause, composeEfficacyClause, dayLabel, windowRainChance,
    EXTRA_REASON_LEADS, EXTRA_REASON_CLAUSES, GATE_ACCESS_CLAUSE, isValidReason, sanitizeCustomerNote,
    PUBLIC_MOVE_REASON_CODES, publicMoveReasonCode,
    MOVED_TEMPLATE_KEY, DAY_MOVED_TEMPLATE_KEY, CUSTOM_REASON, CUSTOM_TEMPLATE_KEY, customLinkClause, renderCustomMovedBody,
    conflictsForTarget,
    pickDates, pickByLabel,
  },
};
