'use strict';

/**
 * Deterministic ($0/mo) staff manual-SMS time-promise guard for day-replan.
 * Reuses `staff-contact.js`'s `operatorReplySql` and `excludeUnresolvedSendReservations`,
 * resolves relative day words in `America/New_York`, and fails CLOSED on DB errors.
 */
const logger = require('../logger');
const { operatorReplySql } = require('../staff-contact');
const { excludeUnresolvedSendReservations } = require('../messaging/review-ask-reservation');
const { etDateString, addETDays, parseETDateTime } = require('../../utils/datetime-et');
const { diffDateOnlyDays, validDateOnly } = require('../../utils/date-only');

const LOOKBACK_DAYS = 45;
const RELATIVE_PROMISE_HORIZON_DAYS = 14;
const EXCLUDED_SMS_STATUSES = ['failed', 'undelivered', 'blocked', 'cancelled', 'scheduled'];

const MONTH_INDEX = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
  may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
  sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const WEEKDAY_INDEX = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
  wed: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};

const AM_PM_TIME_RE = /\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b/i;
const BETWEEN_RANGE_RE = /\bbetween\s+(?:1[0-2]|0?[1-9])(?::[0-5]\d)?(?:\s*(?:a\.?m\.?|p\.?m\.?))?\s*(?:and|to|-|–)\s*(?:1[0-2]|0?[1-9])(?::[0-5]\d)?(?:\s*(?:a\.?m\.?|p\.?m\.?))?\b/i;
const HYPHEN_RANGE_RE = /\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:-|–|to)\s*(?:1[0-2]|0?[1-9])(?::[0-5]\d)?\s*(?:a\.?m\.?|p\.?m\.?)\b/i;
const PREP_CLOCK_RE = /\b(?:at|around|by|before|after)\s+(?:noon|midday|(?:1[0-2]|0?[1-9])(?::[0-5]\d)?(?:\s*(?:a\.?m\.?|p\.?m\.?))?(?!\s*(?:days?|hrs?|hours?|mins?|minutes?|weeks?|months?|years?|times?|stops?|visits?|ft|feet|oz|lbs?|gal|gallons?|sq|%|percent|\$|dollars?)\b))\b/i;
const MONTH_DAY_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
const SLASH_DATE_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g;
const ORDINAL_DAY_RE = /\b(?:on|for|in)\s+the\s+(\d{1,2})(?:st|nd|rd|th)\b/gi;
const WEEKDAY_RE = /\b(sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:r(?:s(?:day)?)?)?|fri(?:day)?|sat(?:urday)?)\b/gi;

const mentionsClockTime = (body) => typeof body === 'string' && (
  AM_PM_TIME_RE.test(body) || BETWEEN_RANGE_RE.test(body) || HYPHEN_RANGE_RE.test(body) || PREP_CLOCK_RE.test(body)
);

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

function isTomorrowMatch(dateStr, sentEt) {
  return !sentEt || dateStr === etDateString(addETDays(parseETDateTime(`${sentEt}T12:00`), 1));
}

function relativeDayMatches(body, dateStr, sentEt) {
  const diff = sentEt ? diffDateOnlyDays(sentEt, dateStr) : null;
  if (diff != null && (diff < 0 || diff > RELATIVE_PROMISE_HORIZON_DAYS)) return false;
  const hasToday = /\btoday\b/i.test(body);
  const hasTomorrow = /\btomorrow\b/i.test(body);
  const weekdays = [...body.matchAll(WEEKDAY_RE)].map((m) => WEEKDAY_INDEX[m[1].toLowerCase()]).filter((w) => w != null);
  if (!hasToday && !hasTomorrow && weekdays.length === 0) return true;
  if (hasToday && (!sentEt || dateStr === sentEt)) return true;
  if (hasTomorrow && isTomorrowMatch(dateStr, sentEt)) return true;
  if (!weekdays.length) return false;
  const noon = parseETDateTime(`${dateStr}T12:00`);
  return Number.isNaN(noon.getTime()) || weekdays.includes(noon.getUTCDay());
}

function manualSmsPromisesTimeForDate(messageBody, dateStr, sentAt) {
  if (!validDateOnly(dateStr) || !mentionsClockTime(messageBody)) return false;
  const [, mm, dd] = dateStr.split('-').map(Number);
  const explicit = extractExplicitDates(messageBody);
  if (explicit.length > 0) return explicit.some((d) => d.month === mm && d.day === dd);
  const ordinals = [...messageBody.matchAll(ORDINAL_DAY_RE)].map((m) => Number(m[1])).filter((d) => d >= 1 && d <= 31);
  if (ordinals.length > 0) return ordinals.includes(dd);
  const sentDate = sentAt ? new Date(sentAt) : null;
  const sentEt = sentDate && !Number.isNaN(sentDate.getTime()) ? etDateString(sentDate) : null;
  return relativeDayMatches(messageBody, dateStr, sentEt);
}

async function loadManualSmsTimePromiseIds(conn, rows, dateStr, now = new Date()) {
  const list = rows || [];
  if (!list.length) return new Set();
  if (!validDateOnly(dateStr)) return new Set(list.map((r) => r.id));
  const customerIds = [...new Set(list.map((r) => r.customer_id).filter((id) => id != null))];
  if (!customerIds.length) return new Set();
  try {
    const cutoff = new Date(now.getTime() - LOOKBACK_DAYS * 86400000);
    const texts = await excludeUnresolvedSendReservations(conn('sms_log'))
      .whereIn('customer_id', customerIds)
      .where('direction', 'outbound')
      .whereNotIn('status', EXCLUDED_SMS_STATUSES)
      .where('created_at', '>=', cutoff)
      .whereNotNull('message_body')
      .whereRaw("COALESCE(sms_log.message_type, '') NOT LIKE 'rain_out_pick%'")
      .whereRaw(operatorReplySql('sms_log'))
      .select('customer_id', 'message_body', 'created_at');
    const lockedCustomers = new Set();
    for (const t of texts || []) {
      if (manualSmsPromisesTimeForDate(t.message_body, dateStr, t.created_at)) lockedCustomers.add(String(t.customer_id));
    }
    return new Set(list.filter((r) => r.customer_id != null && lockedCustomers.has(String(r.customer_id))).map((r) => r.id));
  } catch (err) {
    logger.warn(`[day-replan] manual SMS promise read failed (${err.message}); locking stops fail-closed`);
    return new Set(list.map((r) => r.id));
  }
}

module.exports = { LOOKBACK_DAYS, RELATIVE_PROMISE_HORIZON_DAYS, EXCLUDED_SMS_STATUSES, mentionsClockTime, manualSmsPromisesTimeForDate, loadManualSmsTimePromiseIds };
