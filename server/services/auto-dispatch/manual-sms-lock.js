'use strict';

/**
 * Deterministic ($0/mo) staff manual-SMS time-promise guard for day-replan.
 * Reuses `staff-contact.js`'s `operatorReplySql` and `excludeUnresolvedSendReservations`,
 * resolves relative day words and weekdays in `America/New_York`, and fails CLOSED on DB errors.
 */
const logger = require('../logger');
const { operatorReplySql } = require('../staff-contact');
const { excludeUnresolvedSendReservations } = require('../messaging/review-ask-reservation');
const { etDateString, parseETDateTime } = require('../../utils/datetime-et');
const { addDateOnlyDays, diffDateOnlyDays, validDateOnly } = require('../../utils/date-only');

const LOOKBACK_DAYS = 90;
const RELATIVE_PROMISE_HORIZON_DAYS = 14;
const EXCLUDED_SMS_STATUSES = ['failed', 'undelivered', 'blocked', 'canceled', 'cancelled'];

const MONTH_INDEX = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const WEEKDAY_INDEX = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};

const WEEKDAY_PATTERN = 'sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?';
const MONTH_PATTERN = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const UNIT_GUARD = '(?!\\s*(?:days?|hrs?|hours?|mins?|minutes?|weeks?|months?|years?|times?|stops?|visits?|ft|feet|foot|inches?|in\\.(?!\\w)|oz|lbs?|gal|gallons?|sq|miles?|%|percent|\\$|dollars?)\\b)';
const AM_PM_TIME_RE = /\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b/i;
const BETWEEN_RANGE_RE = new RegExp(`\\bbetween\\s+(?:1[0-2]|0?[1-9])(?::[0-5]\\d)?(?:\\s*(?:a\\.?m\\.?|p\\.?m\\.?))?\\s*(?:and|to|-|–)\\s*(?:1[0-2]|0?[1-9])(?::[0-5]\\d)?(?:\\s*(?:a\\.?m\\.?|p\\.?m\\.?))?${UNIT_GUARD}\\b`, 'i');
const HYPHEN_RANGE_RE = /\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:-|–|to)\s*(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b/i;
const BARE_RANGE_RE = new RegExp(`\\b(?:1[0-2]|0?[1-9])(?::[0-5]\\d)?\\s*(?:-|–|to)\\s*(?:1[0-2]|0?[1-9])(?::[0-5]\\d)?${UNIT_GUARD}\\b`, 'i');
const COLON_TIME_RE = new RegExp(`\\b(?:1[0-2]|0?[1-9]):[0-5]\\d${UNIT_GUARD}\\b`, 'i');
const NOON_RE = /\b(?:noon|midday)\b/i;
const PREP_CLOCK_RE = new RegExp(`\\b(?:at|around|by|before|after)\\s+(?:noon|midday|(?:1[0-2]|0?[1-9])(?::[0-5]\\d)?(?:\\s*(?:a\\.?m\\.?|p\\.?m\\.?))?${UNIT_GUARD})\\b`, 'i');
const APPT_CONTEXT_RE = new RegExp(`\\b(?:appointment|appt|visit|service|arrival|arrive|window|schedule|scheduled|reschedule|rescheduled|move|moved|moving|between|today|tomorrow|${WEEKDAY_PATTERN}|${MONTH_PATTERN})\\b`, 'i');
const CALLBACK_RE = /\b(?:call(?:ing)?\s+(?:you\s+)?back|call\s+you|give\s+you\s+a\s+call|phone\s+call|ring\s+you)\b/i;
const TIME_ATOM = '(?:noon|midday|(?:1[0-2]|0?[1-9])(?::[0-5]\\d)?(?:\\s*(?:a\\.?m\\.?|p\\.?m\\.?))?)';
const CALL_AT_TIME_RE = new RegExp(`\\b(?:call(?:ing)?(?:\\s+you)?(?:\\s+back)?|give\\s+you\\s+a\\s+call|phone\\s+call|ring\\s+you)\\s+(?:(?:today|tomorrow|this|next|${WEEKDAY_PATTERN})\\s+)*(?:at|around|by|before|after|between)\\s+${TIME_ATOM}(?:\\s*(?:and|to|-|–)\\s*${TIME_ATOM})?`, 'gi');
const OFFICE_HOURS_RE = new RegExp(`\\b(?:our\\s+)?(?:office|phone\\s+lines?|phones?)\\s+(?:open|opens|close|closes|are\\s+open|are\\s+closed|hours?)\\b(?:[^.!?;\\n]*?${TIME_ATOM}(?:\\s*(?:and|to|-|–)\\s*${TIME_ATOM})?)?|\\boffice\\s+hours\\b`, 'gi');
const NON_VISIT_ACTION_RE = /\b(?:water(?:ing)?|irrigat(?:e|ion|ing)|mow(?:ing)?|sprinklers?|keep\s+(?:pets?|kids?)\s+(?:in|inside|off)|(?:email(?:ing)?|send(?:ing)?)\s+(?:you\s+)?(?:the|an?|your)\s+(?:estimate|quote|invoice|receipt|link|report))\b/i;
const IMMEDIATE_ARRIVAL_RE = /\b(?:on\s+(?:the|my|our)\s+way|head(?:ed|ing)\s+(?:over|your\s+way)|pulling\s+up|just\s+left|en\s+route)\b/i;
const VISIT_ARRIVAL_RE = /\b(?:appointment|appt|visit|service|arrival|arrive|tech(?:nician)?|treat(?:ment)?|spray|window|on\s+(?:the|my|our)\s+way|head(?:ed|ing)\s+(?:over|your\s+way)|stop\s+by|come\s+by|(?:can|will|'ll)\s+come|be\s+there|see\s+you|outside|pulling\s+up|on[- ]?site|get(?:ting)?\s+there|at\s+(?:the|your)\s+(?:house|home|property|gate|door))\b/i;
const MONTH_DAY_RE = new RegExp(`\\b(${MONTH_PATTERN})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`, 'gi');
const SLASH_DATE_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g;
const SLASH_DATE_TEST_RE = /\b\d{1,2}\/\d{1,2}\b/;
const DAY_AFTER_TOMORROW_RE = /\b(?:the\s+)?day\s+after\s+tomorrow\b/i;
const ORDINAL_DAY_RE = new RegExp(`\\b(?:(?:on|for|in)\\s+the|(?:${WEEKDAY_PATTERN}),?\\s+(?:the\\s+)?)\\s*(\\d{1,2})(?:st|nd|rd|th)\\b`, 'gi');
const DATE_LABELED_WEEKDAY_RE = new RegExp(`\\b(?:(?:this|next)\\s+)?(?:${WEEKDAY_PATTERN}),?\\s+(?=(?:${MONTH_PATTERN})\\.?\\s+\\d{1,2}|\\d{1,2}\\/\\d{1,2}|(?:the\\s+)?\\d{1,2}(?:st|nd|rd|th)\\b)`, 'gi');
const QUALIFIED_WEEKDAY_RE = new RegExp(`\\b(?:(this|next)\\s+)?(${WEEKDAY_PATTERN})\\b`, 'gi');

function stripNonArrivalClauses(body) {
  if (typeof body !== 'string') return '';
  return body
    .split(/(?<=[.!?;\n])\s+|\n+|(?:,\s*|\s+)(?:but|however)\s+|,\s+(?:and|so)\s+/i)
    .map((c) => c
      .replace(CALL_AT_TIME_RE, (m, off, s) => (/^\s+when\b/i.test(s.slice(off + m.length)) ? m : ' '))
      .replace(OFFICE_HOURS_RE, ' '))
    .filter((c) => !((CALLBACK_RE.test(c) || NON_VISIT_ACTION_RE.test(c)) && !VISIT_ARRIVAL_RE.test(c)))
    .join(' ')
    .trim();
}

function mentionsClockTime(body) {
  if (typeof body !== 'string') return false;
  if (AM_PM_TIME_RE.test(body) || BETWEEN_RANGE_RE.test(body) || HYPHEN_RANGE_RE.test(body) || PREP_CLOCK_RE.test(body)) return true;
  return (BARE_RANGE_RE.test(body) || COLON_TIME_RE.test(body) || NOON_RE.test(body))
    && (APPT_CONTEXT_RE.test(body) || VISIT_ARRIVAL_RE.test(body) || SLASH_DATE_TEST_RE.test(body));
}

function extractExplicitDates(body) {
  const out = [];
  for (const m of body.matchAll(MONTH_DAY_RE)) {
    const month = MONTH_INDEX[m[1].toLowerCase()];
    const day = Number(m[2]);
    if (month && day >= 1 && day <= 31) out.push({ month, day });
  }
  for (const m of body.matchAll(SLASH_DATE_RE)) {
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) out.push({ month, day });
  }
  return out;
}

function etWeekday(dateStr) {
  const noon = parseETDateTime(`${dateStr}T12:00`);
  return Number.isNaN(noon.getTime()) ? null : noon.getUTCDay();
}

function resolveWeekdayDates(body, sentEt) {
  const stripped = body.replace(DATE_LABELED_WEEKDAY_RE, '');
  const sentDow = sentEt ? etWeekday(sentEt) : null;
  const out = [];
  for (const m of stripped.matchAll(QUALIFIED_WEEKDAY_RE)) {
    const qual = m[1] ? m[1].toLowerCase() : null;
    const dow = WEEKDAY_INDEX[m[2].toLowerCase()];
    if (dow == null) continue;
    if (sentDow == null) { out.push({ dow }); continue; }
    const delta = (dow - sentDow + 7) % 7;
    if (qual !== 'next') {
      out.push({ date: addDateOnlyDays(sentEt, delta) });
    } else if (delta === 0) {
      out.push({ date: addDateOnlyDays(sentEt, 7) });
    } else {
      out.push({ date: addDateOnlyDays(sentEt, delta) });
      if (dow > sentDow) out.push({ date: addDateOnlyDays(sentEt, delta + 7) });
    }
  }
  return out;
}

function ordinalMatchesDate(dd, dateStr, sentEt) {
  if (!sentEt) return true;
  const diff = diffDateOnlyDays(sentEt, dateStr);
  if (diff < 0 || diff > 31) return false;
  const [sy, sm, sd] = sentEt.split('-').map(Number);
  const [ty, tm] = dateStr.split('-').map(Number);
  return sd <= dd ? (ty === sy && tm === sm) : (ty * 12 + tm === sy * 12 + sm + 1);
}

function relativeDayMatches(body, dateStr, sentEt, allowUnqualified) {
  if (sentEt) {
    const diff = diffDateOnlyDays(sentEt, dateStr);
    if (diff < 0 || diff > RELATIVE_PROMISE_HORIZON_DAYS) return false;
  }
  const hasDayAfter = DAY_AFTER_TOMORROW_RE.test(body);
  const cleaned = hasDayAfter ? body.replace(new RegExp(DAY_AFTER_TOMORROW_RE.source, 'gi'), '') : body;
  const relOffsets = [];
  if (/\btoday\b/i.test(cleaned)) relOffsets.push(0);
  if (/\btomorrow\b/i.test(cleaned)) relOffsets.push(1);
  if (hasDayAfter) relOffsets.push(2);
  const weekdays = resolveWeekdayDates(cleaned, sentEt);
  if (!relOffsets.length && !weekdays.length) {
    if (!allowUnqualified || !VISIT_ARRIVAL_RE.test(body)) return false;
    return IMMEDIATE_ARRIVAL_RE.test(body) ? (!sentEt || dateStr === sentEt) : true;
  }
  if (relOffsets.some((off) => !sentEt || dateStr === addDateOnlyDays(sentEt, off))) return true;
  const targetDow = etWeekday(dateStr);
  return weekdays.some((w) => (w.date ? w.date === dateStr : w.dow === targetDow));
}

function manualSmsPromisesTimeForDate(messageBody, dateStr, sentAt) {
  if (!validDateOnly(dateStr)) return false;
  const body = stripNonArrivalClauses(messageBody);
  if (!mentionsClockTime(body)) return false;
  const [, mm, dd] = dateStr.split('-').map(Number);
  const sentDate = sentAt ? new Date(sentAt) : null;
  const sentEt = sentDate && !Number.isNaN(sentDate.getTime()) ? etDateString(sentDate) : null;
  const explicit = extractExplicitDates(body);
  if (explicit.some((d) => d.month === mm && d.day === dd)) return true;
  const ordinals = [...body.matchAll(ORDINAL_DAY_RE)].map((m) => Number(m[1])).filter((d) => d >= 1 && d <= 31);
  if (ordinals.includes(dd) && ordinalMatchesDate(dd, dateStr, sentEt)) return true;
  return relativeDayMatches(body, dateStr, sentEt, explicit.length === 0 && ordinals.length === 0);
}

function lockedCustomersFromTexts(texts, dateStr) {
  const lockedCustomers = new Set();
  for (const t of texts || []) {
    const pending = t.status === 'scheduled' || t.status === 'sending';
    const refAt = pending && t.scheduled_for ? t.scheduled_for : t.created_at;
    if (manualSmsPromisesTimeForDate(t.message_body, dateStr, refAt)) lockedCustomers.add(String(t.customer_id));
  }
  return lockedCustomers;
}

async function loadManualSmsTimePromiseIds(conn, rows, dateStr, now = new Date(), { throwOnError = false } = {}) {
  const list = rows || [];
  if (!list.length) return new Set();
  if (!validDateOnly(dateStr)) {
    if (throwOnError) throw new Error('manual-sms-lock requires a valid YYYY-MM-DD dateStr');
    return new Set(list.map((r) => r.id));
  }
  const customerIds = [...new Set(list.map((r) => r.customer_id).filter((id) => id != null))];
  if (!customerIds.length) return new Set();
  try {
    const cutoff = new Date(now.getTime() - LOOKBACK_DAYS * 86400000);
    const texts = await excludeUnresolvedSendReservations(conn('sms_log'))
      .whereIn('customer_id', customerIds)
      .where('direction', 'outbound')
      .whereNotIn('status', EXCLUDED_SMS_STATUSES)
      .whereRaw("CASE WHEN sms_log.status IN ('scheduled', 'sending') THEN COALESCE(sms_log.scheduled_for, sms_log.created_at) ELSE sms_log.created_at END >= ?", [cutoff])
      .whereNotNull('message_body')
      .whereRaw("COALESCE(sms_log.message_type, '') NOT LIKE 'rain_out_pick%'")
      .whereRaw(operatorReplySql('sms_log'))
      .select('customer_id', 'message_body', 'status', 'created_at', 'scheduled_for');
    const lockedCustomers = lockedCustomersFromTexts(texts, dateStr);
    return new Set(list.filter((r) => r.customer_id != null && lockedCustomers.has(String(r.customer_id))).map((r) => r.id));
  } catch (err) {
    logger.warn(`[day-replan] manual SMS promise read failed (${err.message}); locking stops fail-closed`);
    if (throwOnError) throw err;
    return new Set(list.map((r) => r.id));
  }
}

module.exports = { LOOKBACK_DAYS, RELATIVE_PROMISE_HORIZON_DAYS, EXCLUDED_SMS_STATUSES, mentionsClockTime, manualSmsPromisesTimeForDate, loadManualSmsTimePromiseIds };
