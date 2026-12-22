// A customer's Confirm on the public reschedule page that failed on our side (owner 2026-12-21, "do the page fix"):
// what the customer reads, and the one in-app office alert. Sends no text and no email.
const logger = require('./logger');
const { WAVES_SUPPORT_PHONE_DISPLAY } = require('../constants/business');
const { cutAtWord } = require('./admin-alert-compose');
const { dateOnlyString } = require('../utils/date-only');
const { etDateString, formatETDayDate, formatETTime, parseETDateTime } = require('../utils/datetime-et');

// The page shows the same words for a 5xx (client ScheduleFlowPage.jsx CONFIRM_FAILED_MESSAGE).
const FAILED_CONFIRM_MESSAGE = `Something went wrong on our end, so we can't confirm that time. Please call or text us at ${WAVES_SUPPORT_PHONE_DISPLAY} and we'll set it up.`;

const statusOf = (err) => Number(err?.statusCode || err?.status) || 500;

// A failure, not a normal refusal: an error with no status, a 5xx, or a refusal whose words are for staff. Staff
// words are a refusal with no code ("Cannot reschedule a ... job") and every grouped-visit code but the one written
// for the customer (visit-groups.js: "please call or text us to move it").
function isFailedConfirm(err) {
  if (statusOf(err) >= 500 || !err.code) return true;
  return String(err.code).startsWith('VISIT_') && err.code !== 'VISIT_CUSTOMER_MOVE_UNSUPPORTED';
}


// "Thu, Jan 7 at 11:00 AM"; a visit with no hour names the day only.
function dayAndTime(date, start) {
  const day = dateOnlyString(date);
  if (!day) return 'no date';
  const hour = start ? String(start).slice(0, 5) : null;
  const at = parseETDateTime(`${day}T${hour || '12:00'}`);
  return hour ? `${formatETDayDate(at)} at ${formatETTime(at)}` : `${formatETDayDate(at)}, no time set`;
}

async function recordAlert({ svc, date, startTime }) {
  const name = [svc.cust_first_name, svc.cust_last_name].filter(Boolean).join(' ') || 'Customer';
  // One row and one ring per visit per ET day, rewritten with the latest pick.
  return require('./owner-alerts').recordOwnerAlert('reschedule-failed', {
    action: "finish a move a customer couldn't confirm",
    why: `Check whether the visit moved: ${cutAtWord(name, 40)} couldn't confirm a new time online.`,
    subject: { type: 'visit', id: String(svc.id) },
    text: [
      "A customer's Confirm on the reschedule page failed.",
      name,
      svc.service_type || 'service',
      `On file when they tapped: ${dayAndTime(svc.scheduled_date, svc.window_start)}`,
      `Latest time picked: ${dayAndTime(date, startTime)}`,
      'The page asked them to call or text us. Check the schedule first: the visit may have moved before the error.',
    ].join('\n'),
    link: `/admin/customers?customerId=${encodeURIComponent(svc.customer_id)}`,
    dedupeKey: `owner-alert:reschedule-failed:${svc.id}:${etDateString()}`,
    itemKeys: [String(svc.id)],
    metadata: { customerId: svc.customer_id },
  });
}

// Called after the customer has the answer; not awaited, never throws. No visit loaded = nobody to name.
function alertOffice(err, { svc, date, startTime }) {
  if (!svc || !isFailedConfirm(err)) return;
  recordAlert({ svc, date, startTime }).catch((alertErr) => {
    logger.warn(`[reschedule-public] failed-confirm alert not recorded for ${svc.id}: ${alertErr.code || alertErr.name || 'error'}`);
  });
}

// The mover's refusal, answered with its own status and code. subcode (e.g. SERIES_PROJECTION) rides along so the
// page can explain a plan-level conflict honestly instead of the "that time was just taken" retry loop.
function answerRefusal(res, err, pick) {
  res.status(err.statusCode).json({
    error: isFailedConfirm(err) ? FAILED_CONFIRM_MESSAGE : err.message,
    code: err.code || null,
    ...(err.subcode ? { subcode: err.subcode } : {}),
  });
  alertOffice(err, pick);
}

module.exports = { FAILED_CONFIRM_MESSAGE, answerRefusal, alertOffice, dayAndTime };
