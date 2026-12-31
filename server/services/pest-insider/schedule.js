/**
 * Waves Pest Insider issue schedule: when a planned issue sends, and the link between a send and
 * its pest_insider_issues row. The planner that built each issue was retired 2026-12-15 and removed
 * 2026-12-31; the sender and the proof step still read the rows it left.
 *
 * Issues went out on the 1st and 3rd Thursday of each month at 7:00 AM ET. Calendar dates here are
 * 'YYYY-MM-DD' strings; the table's CHECK also enforces the 1st-and-3rd-Thursday rule.
 */
'use strict';

const { etDateString, etNthWeekdayOfMonth, validCalendarDate, parseETDateTime } = require('../../utils/datetime-et');
const { dateOnlyString } = require('../../utils/date-only');

/** etParts().dayOfWeek numbering: Sunday = 0. */
const THURSDAY = 4;

function calendarDate(value) {
  const date = validCalendarDate(value);
  if (!date) throw new Error(`pest-insider: "${value}" is not a real calendar date (YYYY-MM-DD)`);
  return date;
}

/** The two issue dates of a month (1-based; 13 is next January): its 1st and 3rd Thursday. */
function issueDatesInMonth(year, month) {
  return [1, 3].map((nth) => etDateString(etNthWeekdayOfMonth(year, month, nth, THURSDAY)));
}

function isIssueDate(dateET) {
  const date = calendarDate(dateET);
  const [year, month] = date.split('-').map(Number);
  return issueDatesInMonth(year, month).includes(date);
}

/** An issue sends at 7:00 AM ET on its issue date. */
const SEND_TIME_ET = '07:00:00';
/** A queued issue goes out only in the three hours after its send time; later it is stale and stays unsent. */
const SEND_WINDOW_MS = 3 * 60 * 60 * 1000;

/** When the issue for `issueDate` sends: 7:00 AM ET that day. */
const issueSendAt = (issueDate) => parseETDateTime(`${calendarDate(issueDate)}T${SEND_TIME_ET}`);

/** True from 7:00 AM ET on the issue date until 10:00 AM ET. */
function inSendWindow(issueDate, now = new Date()) {
  const start = issueSendAt(issueDate).getTime();
  return now.getTime() >= start && now.getTime() < start + SEND_WINDOW_MS;
}

/**
 * The planned issue behind a send (pest_insider_issues.send_id), with its send time, or null when
 * the send has none: a Pest Insider draft made by hand in the composer keeps the old approval path.
 * `valid` = a real issue date whose 7:00 AM ET send time is still ahead of `now`.
 */
async function issueContextForSend(send, { database, now = new Date() } = {}) {
  if (!send || !send.id) return null;
  const db = database || require('../../models/db');
  const issue = await db('pest_insider_issues').where({ send_id: send.id }).first();
  if (!issue) return null;
  const issueDate = dateOnlyString(issue.issue_date);
  const scheduledFor = issueSendAt(issueDate);
  return { issue, issueDate, scheduledFor, valid: isIssueDate(issueDate) && scheduledFor.getTime() > now.getTime() };
}

/**
 * Moves the planned issue linked to a send from one of the `from` statuses to `to`, with the reason.
 * Returns whether a row moved. The send row stays the record of what was mailed; this one is a
 * record beside it, so callers log a failure here and carry on. The one exception is the proof step's
 * queueing (queueAutoSendIssue), which queues the send only together with this row.
 */
async function moveIssueForSend(sendId, from, to, { reason, database } = {}) {
  const db = database || require('../../models/db');
  const moved = await db('pest_insider_issues')
    .where({ send_id: sendId })
    .whereIn('status', from)
    .update({ status: to, ...(reason ? { reason } : {}), updated_at: new Date() });
  return Number(moved) > 0;
}

module.exports = {
  issueDatesInMonth, isIssueDate, issueSendAt, inSendWindow, issueContextForSend, moveIssueForSend,
  SEND_WINDOW_MS,
};
