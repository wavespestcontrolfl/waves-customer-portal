// A customer stuck on a public booking page (reschedule, re-service, assessment): one ringing in-app office alert
// (owner 2026-12-21, "ok build"). Sends no text and no email. The reschedule page's failed Confirm has its own kind
// (reschedule-failed-confirm.js).
const logger = require('./logger');
const { cutAtWord } = require('./admin-alert-compose');
const { shouldRecord } = require('./customer-page-views');
const { dayAndTime } = require('./reschedule-failed-confirm');
const { etDateString } = require('../utils/datetime-et');

// page -> what the customer was trying to do.
const PAGES = Object.freeze({
  reschedule: 'move a visit',
  reservice: 'book a free re-service',
  inspection: 'book an assessment',
  assessment: 'book an assessment from an estimate',
});

const REASONS = Object.freeze({
  confirm_failed: 'Confirm failed on our side. Check the schedule first: the visit may have been saved before the error.',
  address_unverified: 'County records could not confirm the house number. Verify the address, then book the visit.',
  address_review: 'The service address needs a review before a visit can be booked online.',
  other_address: 'Their plan covers a different address from the one on their account. Confirm which home needs the visit.',
  plan_check_failed: 'The page could not check their plan. They were asked to call or text us.',
  times_failed: 'The page could not load any open times.',
  no_times: 'The page had no open times to offer.',
});

const linkFor = ({ customerId, subject }) => {
  if (customerId) return `/admin/customers?customerId=${encodeURIComponent(customerId)}`;
  return subject.type === 'lead' ? `/admin/leads?lead=${encodeURIComponent(subject.id)}` : '/admin/dispatch';
};

async function record({ page, reason, subject, customerId = null, person = {}, pick = null }) {
  const name = [person.first_name, person.last_name].filter(Boolean).join(' ') || 'A customer';
  const goal = PAGES[page];
  return require('./owner-alerts').recordOwnerAlert('booking-stuck', {
    action: 'help a customer stuck on a booking page',
    why: `${cutAtWord(name, 40)} couldn't ${goal} online.`,
    subject: { type: subject.type, id: String(subject.id) },
    text: [
      `${name} tried to ${goal} online and could not.`,
      REASONS[reason],
      ...(pick ? [`Time picked: ${dayAndTime(pick.date, pick.startTime)}`] : []),
    ].join('\n'),
    link: linkFor({ customerId, subject }),
    // One row and one ring per page and person per ET day, rewritten with the latest reason.
    dedupeKey: `owner-alert:booking-stuck:${page}:${subject.id}:${etDateString()}`,
    itemKeys: [`${page}:${subject.id}`],
    metadata: customerId ? { customerId } : {},
  });
}

// Never throws and is never awaited by a caller. `req` marks a page open: bots, link previews and staff browsers
// open pages too, so those opens tell nobody. A Confirm passes no `req`. No reason or no subject: nothing to tell.
function alertStuck({ req = null, ...facts }) {
  try {
    if (!facts.reason || !facts.subject?.id || (req && !shouldRecord(req))) return;
    record(facts).catch((err) => {
      logger.warn(`[booking-page-alert] ${facts.page} alert not recorded for ${facts.subject.id}: ${err.code || err.name || 'error'}`);
    });
  } catch (err) {
    logger.warn(`[booking-page-alert] skipped: ${err.code || err.name || 'error'}`);
  }
}

// Why a page's list is empty, or null when it offers a time.
function emptyTimesReason(availability) {
  if (!availability) return 'times_failed';
  return (availability.days || []).some((d) => d.slots?.length) ? null : 'no_times';
}

// A Confirm answered with this status failed on our side; a 4xx is a normal refusal (null).
const failedStatusReason = (status) => ((Number(status) || 500) >= 500 ? 'confirm_failed' : null);

module.exports = { alertStuck, emptyTimesReason, failedStatusReason, REASONS };
