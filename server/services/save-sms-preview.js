'use strict';

/**
 * Save-screen time-promise preview, clearer recurring-move copy, and
 * stranded series-confirmation burst dedupe (owner 2026-12-19 "build both",
 * GATE_SAVE_TIME_PROMISE_GUARD, $0/mo, dark by default).
 *
 * Strictly read-only preview rendering — uses the same time-promise,
 * arrivalWindowRange, and template rendering rules as the real senders so
 * operators see the exact outgoing text before tapping Save.
 */

const featureGates = require('../config/feature-gates');
const { formatETDay, formatETDate, parseETDateTime, etDateString } = require('../utils/datetime-et');
const { arrivalWindowRange, formatSmsTimeRange, spokenArrivalWindow } = require('../utils/sms-time-format');
const { shouldPromiseDayOnly } = require('./time-promise');
const { renderSmsTemplate } = require('./sms-template-renderer');
const { DAY_RESCHEDULED_KEY, renderDayRow } = require('./day-only-move-notice');

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^(\d{1,2}):(\d{2})/;
const PREVIEW_LINK_PLACEHOLDER = 'portal.wavespestcontrol.com/l/your-link';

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
 * Clearer recurring-move copy behind GATE_SAVE_TIME_PROMISE_GUARD.
 * Replaces "your recurring Waves visits now start ..." (which sounded like a plan restart)
 * while staying 100% GSM-7, saying "Waves" only, and keeping day-only vs agreed-window semantics exact.
 * Returns null when the gate is off or for placement notices (callers fall back byte-identically).
 */
function renderSeriesMoveCopy({ firstName, displayDate, windowText = '', dayOnly = false, isPlacement = false } = {}) {
  if (!saveGuardOn() || isPlacement) return null;
  const name = String(firstName || 'there').trim() || 'there';
  if (dayOnly) {
    return `Hi ${name}, your next Waves visit is now ${displayDate}.\n\nWe'll text your arrival window the day before each visit.`;
  }
  const slot = windowText ? String(windowText) : '';
  return `Hi ${name}, your next Waves visit is now ${displayDate}${slot}.\n\nFuture visits will follow this new schedule, and we'll text a reminder before each visit.`;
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

async function resolvePreviewContext(conn, input) {
  const svc = (input.serviceId && conn)
    ? await conn('scheduled_services').where({ id: input.serviceId }).first('customer_id', 'service_type', 'scheduled_date').catch(() => null)
    : null;
  const customerId = input.customerId || svc?.customer_id || null;
  const serviceLabel = String(input.serviceType || svc?.service_type || '').trim();
  const rawOriginal = DATE_RE.test(String(input.originalDate || '')) ? String(input.originalDate).slice(0, 10) : null;
  const originalDate = rawOriginal || (svc?.scheduled_date ? dateOnlyStr(svc.scheduled_date) : null);
  const firstName = await lookupFirstName(conn, input.firstName, customerId);
  return { firstName, serviceLabel: cleanServiceLabel(serviceLabel), customerId, originalDate };
}

async function renderCreatePreview({ firstName, serviceLabel, apptTime, start, dayOnly }) {
  const vars = {
    first_name: firstName,
    service_type: serviceLabel,
    day: formatETDay(apptTime),
    date: formatETDate(apptTime),
    window: start ? spokenArrivalWindow(start) : '',
    time: start ? formatSmsTimeRange(arrivalWindowRange(start)) : '',
    manage_line: `Everything about your visit: ${PREVIEW_LINK_PLACEHOLDER}`,
  };
  if (dayOnly) {
    const body = await renderSmsTemplate('appointment_confirmation_day_v2', vars, { workflow: 'save_sms_preview' }).catch(() => null);
    return {
      templateKey: 'appointment_confirmation_day_v2',
      body: body || `Hi ${firstName}, your Waves ${serviceLabel} is booked for ${vars.day}, ${vars.date}. We'll text your arrival window the day before.\n\n${vars.manage_line}`,
    };
  }
  const body = await renderSmsTemplate('appointment_confirmation', vars, { workflow: 'save_sms_preview' }).catch(() => null);
  const windowClause = vars.window ? `, ${vars.window}` : '';
  return {
    templateKey: 'appointment_confirmation',
    body: body || `Hi ${firstName}, your Waves ${serviceLabel} is booked for ${vars.day}, ${vars.date}${windowClause}.\n\n${vars.manage_line}`,
  };
}

async function renderSingleMovePreview({ firstName, serviceLabel, apptTime, start, dayOnly }) {
  const day = formatETDay(apptTime);
  const date = formatETDate(apptTime);
  const differentTimeLine = `Need a different day or time? ${PREVIEW_LINK_PLACEHOLDER}`;
  if (dayOnly) {
    const body = await renderDayRow(DAY_RESCHEDULED_KEY, {
      first_name: firstName,
      service_type: serviceLabel,
      day,
      date,
      different_time_line: differentTimeLine,
    }, { workflow: 'save_sms_preview' });
    return {
      templateKey: DAY_RESCHEDULED_KEY,
      body: body || `Hi ${firstName}, your Waves ${serviceLabel} is now ${day}, ${date}. We'll text your arrival window the day before.\n\n${differentTimeLine}`,
    };
  }
  const timeText = start ? formatSmsTimeRange(arrivalWindowRange(start)) : '';
  const windowText = start ? spokenArrivalWindow(start) : '';
  const body = await renderSmsTemplate('appointment_rescheduled', {
    first_name: firstName,
    service_type: serviceLabel,
    day,
    date,
    time: timeText,
    window: windowText,
    different_time_line: differentTimeLine,
  }, { workflow: 'save_sms_preview' }).catch(() => null);
  return {
    templateKey: 'appointment_rescheduled',
    body: body || `Hi ${firstName}, your ${serviceLabel} with Waves is now ${day}, ${date}, ${windowText}.\n\n${differentTimeLine}`,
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

function renderSeriesMovePreview({ firstName, dateStr, start, dayOnly, mode }) {
  const displayDate = formatSeriesDisplayDate(dateStr);
  const arrivalRange = arrivalWindowRange(start);
  const windowText = arrivalRange ? `, ${formatSmsTimeRange(arrivalRange)}` : '';
  const body = renderSeriesMoveCopy({ firstName, displayDate, windowText, dayOnly, isPlacement: false })
    || (dayOnly
      ? `Hi ${firstName}, your recurring Waves visits now start ${displayDate}.\n\nWe'll text the arrival window the day before each visit.`
      : `Hi ${firstName}, your recurring Waves visits now start ${displayDate}${windowText}.\n\nYou'll get a reminder before each visit.`);
  return {
    enabled: true,
    mode,
    dayOnly,
    locksTime: mode === 'agreed_time',
    templateKey: dayOnly ? 'appointment_series_rescheduled_day_v1' : 'appointment_series_rescheduled',
    body,
  };
}

/**
 * Renders the exact outgoing SMS preview for Edit, Reschedule, or Create modals.
 * Strictly read-only: sends nothing and writes nothing.
 */
async function buildSaveSmsPreview(conn, input = {}, now = new Date()) {
  const kind = ['move', 'series_move', 'create'].includes(input.kind) ? input.kind : 'move';
  const dateStr = String(input.date || '').slice(0, 10);
  if (!DATE_RE.test(dateStr)) return { enabled: true, error: 'Pick a valid date to preview the outgoing text.' };
  const start = normalizeStartHHMM(input.windowStart);
  if (!start) return { enabled: true, error: 'Pick a start time to preview the outgoing text.' };

  const mode = input.timePromiseMode === 'agreed_time' ? 'agreed_time' : 'day_only';
  const ctx = await resolvePreviewContext(conn, input);
  const apptTime = parseETDateTime(`${dateStr}T${start}:00`);
  if (!apptTime || Number.isNaN(apptTime.getTime())) return { enabled: true, error: 'Invalid date or time for preview.' };

  const reminder24hEnabled = await resolveReminder24hEnabled(conn, input, ctx.customerId);
  const sameDateMove = kind !== 'create' && ctx.originalDate === dateStr;
  const dayOnly = !sameDateMove && shouldPromiseDayOnly({
    startAt: apptTime, now, reminder24hEnabled, customerPicked: mode === 'agreed_time', level: 'none',
  });

  if (kind === 'series_move') {
    return renderSeriesMovePreview({ firstName: ctx.firstName, dateStr, start, dayOnly, mode });
  }

  const rendered = kind === 'create'
    ? await renderCreatePreview({ firstName: ctx.firstName, serviceLabel: ctx.serviceLabel, apptTime, start, dayOnly })
    : await renderSingleMovePreview({ firstName: ctx.firstName, serviceLabel: ctx.serviceLabel, apptTime, start, dayOnly });

  return { enabled: true, mode, dayOnly, locksTime: mode === 'agreed_time', templateKey: rendered.templateKey, body: rendered.body };
}

function splitSeriesGroup(group, confirmed, todayEt, toSendIds, toStampOnlyIds) {
  group.sort((a, b) => dateOnlyStr(a.scheduled_date).localeCompare(dateOnlyStr(b.scheduled_date))
    || String(a.id).localeCompare(String(b.id)));
  if (confirmed) {
    for (const item of group) toStampOnlyIds.push(item.id);
    return;
  }
  const upcomingIdx = group.findIndex((item) => dateOnlyStr(item.scheduled_date) >= todayEt);
  const winnerIdx = upcomingIdx >= 0 ? upcomingIdx : 0;
  group.forEach((item, idx) => (idx === winnerIdx ? toSendIds : toStampOnlyIds).push(item.id));
}

/**
 * Prevents recurring series confirmation bursts (e.g. 3 texts in 2 seconds
 * for upcoming visits of the same series during stranded-confirmation recovery).
 */
async function dedupeStrandedSeriesConfirmations(conn, strandedIds, now = new Date()) {
  const uniqueIds = [...new Set((strandedIds || []).filter(Boolean))];
  if (!uniqueIds.length || !saveGuardOn()) return { toSendIds: uniqueIds, toStampOnlyIds: [] };

  const rows = await conn('scheduled_services')
    .whereIn('id', uniqueIds)
    .select('id', 'recurring_parent_id', 'is_recurring', 'scheduled_date');
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const recurringGroups = new Map();
  const toSendIds = [];
  const toStampOnlyIds = [];

  for (const id of uniqueIds) {
    const row = byId.get(String(id));
    if (!row || (!row.is_recurring && !row.recurring_parent_id)) {
      toSendIds.push(id);
      continue;
    }
    const rootId = String(row.recurring_parent_id || row.id);
    if (!recurringGroups.has(rootId)) recurringGroups.set(rootId, []);
    recurringGroups.get(rootId).push(row);
  }
  if (!recurringGroups.size) return { toSendIds, toStampOnlyIds };

  const rootIds = [...recurringGroups.keys()];
  const confirmedRows = await conn('scheduled_services as ss')
    .join('appointment_reminders as ar', 'ar.scheduled_service_id', 'ss.id')
    .where('ar.confirmation_sent', true)
    .where('ar.cancelled', false)
    .where((q) => q.whereIn('ss.id', rootIds).orWhereIn('ss.recurring_parent_id', rootIds))
    .select('ss.id', 'ss.recurring_parent_id');
  const confirmedRoots = new Set(confirmedRows.map((r) => String(r.recurring_parent_id || r.id)));
  const todayEt = etDateString(now);

  for (const [rootId, group] of recurringGroups.entries()) {
    splitSeriesGroup(group, confirmedRoots.has(rootId), todayEt, toSendIds, toStampOnlyIds);
  }
  return { toSendIds, toStampOnlyIds };
}

async function recoverStrandedConfirmations(conn, strandedIds, now, sendConfirmationFn, logger) {
  const { toSendIds, toStampOnlyIds } = await dedupeStrandedSeriesConfirmations(conn, strandedIds, now);
  if (toStampOnlyIds.length) {
    await conn('appointment_reminders')
      .whereIn('scheduled_service_id', toStampOnlyIds)
      .where({ cancelled: false, confirmation_sent: false })
      .update({ confirmation_sent: true, confirmation_sent_at: now, updated_at: now });
    logger.info(`[appt-remind] Suppressed ${toStampOnlyIds.length} sibling recurring confirmation(s) during recovery`);
  }
  for (const serviceId of toSendIds) {
    try {
      await sendConfirmationFn(serviceId);
    } catch (e) {
      logger.error(`[appt-remind] Deferred confirmation recovery failed for ${serviceId}: ${e.message}`);
    }
  }
  if (toSendIds.length) logger.info(`[appt-remind] Recovered ${toSendIds.length} stranded confirmation(s)`);
}

module.exports = {
  saveGuardOn,
  renderSeriesMoveCopy,
  buildSaveSmsPreview,
  dedupeStrandedSeriesConfirmations,
  recoverStrandedConfirmations,
};
