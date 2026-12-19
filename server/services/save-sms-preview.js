'use strict';

/**
 * Save-screen time-promise preview, clearer recurring-move copy, and
 * stranded series-confirmation burst dedupe (owner 2026-12-19 "build both",
 * GATE_SAVE_TIME_PROMISE_GUARD, $0/mo, dark by default).
 *
 * Strictly read-only preview rendering — delegates directly to the real
 * template renderers (renderConfirmationBody, renderDayRow, renderSmsTemplate)
 * and live link formatters (reschedule-link.js) with audit:false so disabled
 * templates and admin edits match live sends with zero audit writes.
 */

const featureGates = require('../config/feature-gates');
const { formatETDay, formatETDate, formatETTime, parseETDateTime, etDateString } = require('../utils/datetime-et');
const { arrivalWindowRange, formatSmsTimeRange, spokenArrivalWindow } = require('../utils/sms-time-format');
const { shouldPromiseDayOnly } = require('./time-promise');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { DAY_RESCHEDULED_KEY, DAY_SERIES_KEYS, renderDayRow } = require('./day-only-move-notice');
const { buildRescheduleLink, smsLineFor, dayOnlyLineFor, RESCHEDULED_REPLY_LINE } = require('./reschedule-link');
const { eligibility } = require('./reschedule-eligibility');
const { tooSoonToSelfServeMove } = require('./reschedule-link-promises');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(\d{1,2}):(\d{2})/;
const PREVIEW_LINK_PLACEHOLDER = 'portal.wavespestcontrol.com/l/your-link';
const PREVIEW_OPTS = Object.freeze({ audit: false });

function saveGuardOn() {
  return featureGates.saveTimePromiseGuardLive() === true;
}

function normalizeStartHHMM(raw) {
  const m = TIME_RE.exec(String(raw || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}

function formatSeriesDisplayDate(dateStr) {
  return new Date(`${dateStr}T12:00:00`)
    .toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'America/New_York' });
}

/**
 * Refines the seeded recurring-move phrasing AFTER template rendering, preserving
 * SMS template disable controls and custom administrator template edits.
 * Returns the original body unchanged when the gate is off or for placement notices.
 */
function applyGuardedSeriesCopy(body, templateKey = 'appointment_series_rescheduled') {
  if (!body || !saveGuardOn() || templateKey === 'appointment_recurring_placement_confirmed') return body;
  return String(body)
    .replace('your recurring Waves visits now start ', 'your next Waves visit is now ')
    .replace("We'll text the arrival window the day before each visit.", "We'll text your arrival window the day before each visit.");
}

function dateOnlyStr(value) {
  if (!value) return '';
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function cleanServiceLabel(serviceLabel) {
  const fallback = serviceLabel || 'service';
  if (!serviceLabel) return fallback;
  try {
    const AppointmentReminders = require('./appointment-reminders');
    return AppointmentReminders.smsServiceLabelStored(serviceLabel) || fallback;
  } catch { /* fallback */ }
  return fallback;
}

async function lookupFirstName(conn, inputFirstName, customerId) {
  const direct = String(inputFirstName || '').trim();
  if (direct) return direct;
  if (!customerId || !conn) return 'there';
  const cust = await conn('customers').where({ id: customerId }).first('first_name').catch(() => null);
  return String(cust?.first_name || '').trim() || 'there';
}

function startToMins(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + m;
}

function minsToHHMM(total) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, total));
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

async function resolveServiceLabel(conn, input, svc) {
  if (conn && input.serviceId && input.kind !== 'create') {
    const row = await conn('appointment_reminders').where({ scheduled_service_id: input.serviceId }).first('service_type').catch(() => null);
    if (row?.service_type) return cleanServiceLabel(String(row.service_type).trim());
  }
  return cleanServiceLabel(String(input.serviceType || svc?.service_type || '').trim());
}

async function resolvePreviewContext(conn, input) {
  const svc = (input.serviceId && conn)
    ? await conn('scheduled_services')
      .where({ id: input.serviceId })
      .first('id', 'customer_id', 'service_type', 'scheduled_date', 'window_start', 'window_end', 'visit_id', 'status', 'source_action', 'customer_confirmed', 'office_move_approved_for')
      .catch(() => null)
    : null;
  const customerId = input.customerId || svc?.customer_id || null;
  const serviceLabel = await resolveServiceLabel(conn, input, svc);
  const rawOriginal = DATE_RE.test(String(input.originalDate || '')) ? String(input.originalDate).slice(0, 10) : null;
  const originalDate = rawOriginal || (svc?.scheduled_date ? dateOnlyStr(svc.scheduled_date) : null);
  const firstName = await lookupFirstName(conn, input.firstName, customerId);
  return { firstName, serviceLabel, customerId, originalDate, serviceId: input.serviceId || null, svc };
}

async function resolveProjectedStopStart(conn, svc, requestedStart, comboMove) {
  if (!conn || !svc?.visit_id || comboMove === 'separate') return requestedStart;
  const svcStart = normalizeStartHHMM(svc.window_start);
  if (!svcStart) return requestedStart;
  const members = await conn('scheduled_services')
    .where({ visit_id: svc.visit_id })
    .whereNotIn('status', ['cancelled', 'completed', 'skipped', 'no_show'])
    .select('window_start')
    .catch(() => []);
  const starts = members.map((m) => normalizeStartHHMM(m.window_start)).filter(Boolean).sort();
  if (starts.length < 2 || starts[0] >= svcStart) return requestedStart;
  return minsToHHMM(startToMins(starts[0]) + (startToMins(requestedStart) - startToMins(svcStart)));
}

async function resolveMovePreviewUrl(svc, serviceId, customerId, dateStr, effectiveStart, now) {
  const projected = {
    ...(svc || { status: 'confirmed' }),
    status: svc?.status || 'confirmed',
    scheduled_date: dateStr,
    window_start: effectiveStart,
    window_end: null,
  };
  const verdict = eligibility(projected, now);
  if (!verdict.ok || tooSoonToSelfServeMove(projected, verdict, now)) return null;
  if (!serviceId) return PREVIEW_LINK_PLACEHOLDER;
  try {
    const res = await buildRescheduleLink(serviceId, { customerId, previewOnly: true });
    return res?.url || null;
  } catch {
    return null;
  }
}

/**
 * Reuses the real confirmation renderer (GATE_APPOINTMENT_PAGE v2/base ladder +
 * day-only fallback + active-template enforcement) with read-only preview vars
 * and audit:false.
 */
async function renderCreatePreview({ firstName, serviceLabel, apptTime, start, dayOnly, customerId }) {
  const AppointmentReminders = require('./appointment-reminders');
  const ladder = {};
  const body = await AppointmentReminders.renderConfirmationBody({
    scheduledServiceId: null,
    customerId,
    firstName,
    serviceLabel,
    day: formatETDay(apptTime),
    date: formatETDate(apptTime),
    time: formatETTime(apptTime),
    rescheduleLine: smsLineFor(PREVIEW_LINK_PLACEHOLDER),
    rescheduleUrl: PREVIEW_LINK_PLACEHOLDER,
    dayOnly,
    ladder,
    previewOverrides: {
      appointmentLine: `View and confirm your appointment: ${PREVIEW_LINK_PLACEHOLDER}`,
      window: start ? spokenArrivalWindow(start) : '',
    },
  });
  return {
    templateKey: ladder.templateKey || null,
    dayOnly: Boolean(ladder.dayOnly),
    body: body || null,
  };
}

async function renderSingleMovePreview({ firstName, serviceLabel, apptTime, start, dayOnly, serviceId, customerId, svc, dateStr, now }) {
  const day = formatETDay(apptTime);
  const date = formatETDate(apptTime);
  const url = await resolveMovePreviewUrl(svc, serviceId, customerId, dateStr, start, now);
  if (dayOnly) {
    const dayBody = await renderDayRow(DAY_RESCHEDULED_KEY, {
      first_name: firstName,
      service_type: serviceLabel,
      day,
      date,
      different_time_line: dayOnlyLineFor(url).trim(),
    }, { workflow: 'save_sms_preview' }, PREVIEW_OPTS);
    if (dayBody) return { templateKey: DAY_RESCHEDULED_KEY, dayOnly: true, body: dayBody };
  }
  const timeText = start ? formatSmsTimeRange(arrivalWindowRange(start)) : '';
  const windowText = start ? spokenArrivalWindow(start) : '';
  const differentTimeLine = url ? `Need a different time? Reschedule here: ${url}` : RESCHEDULED_REPLY_LINE;
  const body = await renderSmsTemplate('appointment_rescheduled', {
    first_name: firstName,
    service_type: serviceLabel,
    day,
    date,
    time: timeText,
    window: windowText,
    different_time_line: differentTimeLine,
  }, { workflow: 'save_sms_preview' }, PREVIEW_OPTS).catch(() => null);
  return { templateKey: body ? 'appointment_rescheduled' : null, dayOnly: false, body: body || null };
}

async function renderSeriesMovePreview({ firstName, dateStr, start, dayOnly }) {
  const displayDate = formatSeriesDisplayDate(dateStr);
  const arrivalRange = arrivalWindowRange(start);
  const windowText = arrivalRange ? `, ${formatSmsTimeRange(arrivalRange)}` : '';
  const baseKey = 'appointment_series_rescheduled';
  const dayKey = DAY_SERIES_KEYS[baseKey];

  if (dayOnly && dayKey) {
    const dayBody = await renderDayRow(dayKey, { first_name: firstName, start_date: displayDate }, { workflow: 'save_sms_preview' }, PREVIEW_OPTS);
    if (dayBody) {
      return { templateKey: dayKey, dayOnly: true, body: applyGuardedSeriesCopy(dayBody, baseKey) };
    }
  }
  const body = await renderSmsTemplate(baseKey, {
    first_name: firstName,
    start_date: displayDate,
    window_text: windowText,
  }, { workflow: 'save_sms_preview' }, PREVIEW_OPTS).catch(() => null);
  return {
    templateKey: body ? baseKey : null,
    dayOnly: false,
    body: body ? applyGuardedSeriesCopy(body, baseKey) : null,
  };
}

async function resolveReminder24hEnabled(conn, input, customerId) {
  if (input.reminder24hOn !== undefined) return input.reminder24hOn !== false;
  if (!customerId || !conn) return true;
  try {
    const reminders = require('./appointment-reminders');
    const prefs = await reminders.getReminderPrefs(customerId, { scheduledServiceId: input.serviceId || undefined });
    return reminders.reminder24hWillSend(prefs);
  } catch {
    return true;
  }
}

/**
 * Renders the exact outgoing SMS preview for Edit, Reschedule, or Create modals.
 * Strictly read-only: sends nothing, writes nothing, audits nothing.
 */
async function buildSaveSmsPreview(conn, input = {}, now = new Date()) {
  const kind = ['move', 'series_move', 'create'].includes(input.kind) ? input.kind : 'move';
  const dateStr = String(input.date || '').slice(0, 10);
  if (!DATE_RE.test(dateStr)) return { enabled: true, error: 'Pick a valid date to preview the outgoing text.' };
  const start = normalizeStartHHMM(input.windowStart);
  if (!start) return { enabled: true, error: 'Pick a start time to preview the outgoing text.' };

  const mode = input.timePromiseMode === 'agreed_time' ? 'agreed_time' : 'day_only';
  const ctx = await resolvePreviewContext(conn, input);
  const effectiveStart = kind === 'create' ? start : await resolveProjectedStopStart(conn, ctx.svc, start, input.comboMove);
  const apptTime = parseETDateTime(`${dateStr}T${effectiveStart}:00`);
  if (!apptTime || Number.isNaN(apptTime.getTime())) return { enabled: true, error: 'Invalid date or time for preview.' };

  const reminder24hEnabled = await resolveReminder24hEnabled(conn, input, ctx.customerId);
  const sameDateMove = kind !== 'create' && ctx.originalDate === dateStr;
  const dayOnly = !sameDateMove && shouldPromiseDayOnly({
    startAt: apptTime, now, reminder24hEnabled, customerPicked: mode === 'agreed_time', level: 'none',
  });

  let rendered;
  if (kind === 'series_move') {
    rendered = await renderSeriesMovePreview({ firstName: ctx.firstName, dateStr, start: effectiveStart, dayOnly });
  } else if (kind === 'create') {
    rendered = await renderCreatePreview({
      firstName: ctx.firstName, serviceLabel: ctx.serviceLabel, apptTime, start: effectiveStart, dayOnly, customerId: ctx.customerId,
    });
  } else {
    rendered = await renderSingleMovePreview({
      firstName: ctx.firstName, serviceLabel: ctx.serviceLabel, apptTime, start: effectiveStart, dayOnly,
      serviceId: ctx.serviceId, customerId: ctx.customerId, svc: ctx.svc, dateStr, now,
    });
  }

  return {
    enabled: true,
    mode,
    dayOnly: rendered.dayOnly,
    locksTime: mode === 'agreed_time',
    templateKey: rendered.templateKey,
    body: rendered.body,
    disabled: !rendered.body,
  };
}

function splitStrandedSeriesGroup(group, todayEt, plan) {
  group.sort((a, b) => dateOnlyStr(a.scheduled_date).localeCompare(dateOnlyStr(b.scheduled_date))
    || String(a.id).localeCompare(String(b.id)));
  const upcomingIdx = group.findIndex((item) => dateOnlyStr(item.scheduled_date) >= todayEt);
  const winnerIdx = upcomingIdx >= 0 ? upcomingIdx : 0;
  const winner = group[winnerIdx];
  const siblings = [];
  group.forEach((item, idx) => {
    if (idx === winnerIdx) {
      plan.toSendIds.push(item.id);
    } else {
      siblings.push({
        id: item.id,
        remId: item.rem_id || null,
        appointmentTime: item.rem_appointment_time || null,
        updatedAt: item.rem_updated_at || null,
      });
      plan.toStampOnlyIds.push(item.id);
    }
  });
  if (siblings.length) plan.siblingsByWinnerId.set(String(winner.id), siblings);
}

function isIndependentRescheduleNotice(row) {
  if (String(row.status || '').toLowerCase() === 'rescheduled') return true;
  if (row.move_hold_until) return true;
  if (row.rem_created_at && row.rem_updated_at) {
    const delta = new Date(row.rem_updated_at).getTime() - new Date(row.rem_created_at).getTime();
    if (Number.isFinite(delta) && delta > 5000) return true;
  }
  return false;
}

/**
 * Prevents recurring series confirmation bursts (e.g. 3 texts in 2 seconds
 * for upcoming visits of the same series during stranded-confirmation recovery).
 * Only deduplicates multiple fresh initial-booking confirmations in the SAME
 * recovery batch: recurring children with sendConfirmation:false never suppress
 * a pending parent, and independently re-armed reschedule notices (move_hold_until,
 * rescheduled status, or updated_at > created_at + 5s) are never suppressed.
 * Sibling suppression is deferred until the winner actually delivers.
 */
async function dedupeStrandedSeriesConfirmations(conn, strandedIds, now = new Date()) {
  const uniqueIds = [...new Set((strandedIds || []).filter(Boolean))];
  const plan = { toSendIds: [], toStampOnlyIds: [], siblingsByWinnerId: new Map() };
  if (uniqueIds.length <= 1 || !saveGuardOn()) {
    plan.toSendIds = uniqueIds;
    return plan;
  }

  const rows = await conn('scheduled_services as ss')
    .leftJoin('appointment_reminders as ar', 'ar.scheduled_service_id', 'ss.id')
    .whereIn('ss.id', uniqueIds)
    .select(
      'ss.id', 'ss.recurring_parent_id', 'ss.is_recurring', 'ss.scheduled_date', 'ss.status',
      'ar.id as rem_id', 'ar.appointment_time as rem_appointment_time',
      'ar.move_hold_until', 'ar.created_at as rem_created_at', 'ar.updated_at as rem_updated_at',
    );
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const recurringGroups = new Map();

  for (const id of uniqueIds) {
    const row = byId.get(String(id));
    if (!row || (!row.is_recurring && !row.recurring_parent_id) || isIndependentRescheduleNotice(row)) {
      plan.toSendIds.push(id);
      continue;
    }
    const rootId = String(row.recurring_parent_id || row.id);
    if (!recurringGroups.has(rootId)) recurringGroups.set(rootId, []);
    recurringGroups.get(rootId).push(row);
  }
  const todayEt = etDateString(now);
  for (const group of recurringGroups.values()) {
    splitStrandedSeriesGroup(group, todayEt, plan);
  }
  return plan;
}

async function stampSuppressedSiblings(conn, siblings, now, logger) {
  if (!siblings.length) return;
  let suppressed = 0;
  for (const sib of siblings) {
    let q = conn('appointment_reminders')
      .where({ scheduled_service_id: sib.id, cancelled: false, confirmation_sent: false })
      .whereNull('move_hold_until');
    if (sib.remId) q = q.where({ id: sib.remId });
    if (sib.appointmentTime) q = q.where({ appointment_time: sib.appointmentTime });
    if (sib.updatedAt) q = q.where({ updated_at: sib.updatedAt });
    const count = await q.update({ confirmation_sent: true, confirmation_sent_at: now, updated_at: now });
    suppressed += Number(count || 0);
  }
  if (suppressed > 0) logger.info(`[appt-remind] Suppressed ${suppressed} sibling recurring confirmation(s) during recovery`);
}

async function recoverStrandedConfirmations(conn, strandedIds, now, sendConfirmationFn, logger) {
  const { toSendIds, siblingsByWinnerId } = await dedupeStrandedSeriesConfirmations(conn, strandedIds, now);
  for (const serviceId of toSendIds) {
    try {
      const delivered = await sendConfirmationFn(serviceId);
      const siblings = siblingsByWinnerId.get(String(serviceId)) || [];
      if (delivered === true && siblings.length) {
        await stampSuppressedSiblings(conn, siblings, now, logger);
      }
    } catch (e) {
      logger.error(`[appt-remind] Deferred confirmation recovery failed for ${serviceId}: ${e.message}`);
    }
  }
  if (toSendIds.length) logger.info(`[appt-remind] Recovered ${toSendIds.length} stranded confirmation(s)`);
}

module.exports = {
  saveGuardOn,
  applyGuardedSeriesCopy,
  buildSaveSmsPreview,
  dedupeStrandedSeriesConfirmations,
  recoverStrandedConfirmations,
};
