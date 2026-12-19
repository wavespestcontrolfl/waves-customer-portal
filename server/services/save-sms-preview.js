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

async function resolvePreviewContext(conn, input) {
  const svc = (input.serviceId && conn)
    ? await conn('scheduled_services').where({ id: input.serviceId }).first('customer_id', 'service_type', 'scheduled_date').catch(() => null)
    : null;
  const customerId = input.customerId || svc?.customer_id || null;
  const serviceLabel = String(input.serviceType || svc?.service_type || '').trim();
  const rawOriginal = DATE_RE.test(String(input.originalDate || '')) ? String(input.originalDate).slice(0, 10) : null;
  const originalDate = rawOriginal || (svc?.scheduled_date ? dateOnlyStr(svc.scheduled_date) : null);
  const firstName = await lookupFirstName(conn, input.firstName, customerId);
  return { firstName, serviceLabel: cleanServiceLabel(serviceLabel), customerId, originalDate, serviceId: input.serviceId || null };
}

async function resolveMovePreviewUrl(serviceId, customerId) {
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

async function renderSingleMovePreview({ firstName, serviceLabel, apptTime, start, dayOnly, serviceId, customerId }) {
  const day = formatETDay(apptTime);
  const date = formatETDate(apptTime);
  const url = await resolveMovePreviewUrl(serviceId, customerId);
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
  const apptTime = parseETDateTime(`${dateStr}T${start}:00`);
  if (!apptTime || Number.isNaN(apptTime.getTime())) return { enabled: true, error: 'Invalid date or time for preview.' };

  const reminder24hEnabled = await resolveReminder24hEnabled(conn, input, ctx.customerId);
  const sameDateMove = kind !== 'create' && ctx.originalDate === dateStr;
  const dayOnly = !sameDateMove && shouldPromiseDayOnly({
    startAt: apptTime, now, reminder24hEnabled, customerPicked: mode === 'agreed_time', level: 'none',
  });

  let rendered;
  if (kind === 'series_move') {
    rendered = await renderSeriesMovePreview({ firstName: ctx.firstName, dateStr, start, dayOnly });
  } else if (kind === 'create') {
    rendered = await renderCreatePreview({
      firstName: ctx.firstName, serviceLabel: ctx.serviceLabel, apptTime, start, dayOnly, customerId: ctx.customerId,
    });
  } else {
    rendered = await renderSingleMovePreview({
      firstName: ctx.firstName, serviceLabel: ctx.serviceLabel, apptTime, start, dayOnly,
      serviceId: ctx.serviceId, customerId: ctx.customerId,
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
      siblings.push(item.id);
      plan.toStampOnlyIds.push(item.id);
    }
  });
  if (siblings.length) plan.siblingsByWinnerId.set(String(winner.id), siblings);
}

/**
 * Prevents recurring series confirmation bursts (e.g. 3 texts in 2 seconds
 * for upcoming visits of the same series during stranded-confirmation recovery).
 * Only deduplicates multiple stranded occurrences in the SAME recovery batch so
 * recurring children registered with sendConfirmation:false never suppress a
 * pending parent confirmation. Sibling suppression is deferred until the winner
 * actually delivers (sendConfirmationFn returns true).
 */
async function dedupeStrandedSeriesConfirmations(conn, strandedIds, now = new Date()) {
  const uniqueIds = [...new Set((strandedIds || []).filter(Boolean))];
  const plan = { toSendIds: [], toStampOnlyIds: [], siblingsByWinnerId: new Map() };
  if (uniqueIds.length <= 1 || !saveGuardOn()) {
    plan.toSendIds = uniqueIds;
    return plan;
  }

  const rows = await conn('scheduled_services')
    .whereIn('id', uniqueIds)
    .select('id', 'recurring_parent_id', 'is_recurring', 'scheduled_date');
  const byId = new Map(rows.map((r) => [String(r.id), r]));
  const recurringGroups = new Map();

  for (const id of uniqueIds) {
    const row = byId.get(String(id));
    if (!row || (!row.is_recurring && !row.recurring_parent_id)) {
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

async function stampSuppressedSiblings(conn, ids, now, logger) {
  if (!ids.length) return;
  await conn('appointment_reminders')
    .whereIn('scheduled_service_id', ids)
    .where({ cancelled: false, confirmation_sent: false })
    .update({ confirmation_sent: true, confirmation_sent_at: now, updated_at: now });
  logger.info(`[appt-remind] Suppressed ${ids.length} sibling recurring confirmation(s) during recovery`);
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
