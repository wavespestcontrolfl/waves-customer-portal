// admin-ui-standard: v1
import { appointmentUrl } from '../../../components/schedule/visitActions';
import { etDateString } from '../../../lib/timezone';

const dayOf = (value) => (value ? String(value).slice(0, 10) : null);

// The visit an alert is about, in the words the rows use.
function visitOf({ payload, ...alert }) {
  const day = dayOf(alert.scheduled_date);
  return {
    id: alert.job_id, day, href: day ? appointmentUrl(alert.job_id, day) : undefined,
    name: [alert.customer_first_name, alert.customer_last_name].filter(Boolean).join(' ') || payload?.customerName,
    customerId: alert.customer_id, service: alert.service_type || payload?.serviceType,
    technician: alert.tech_name, technicianId: alert.tech_id, status: alert.job_status,
    windowStart: alert.window_start, windowEnd: alert.window_end,
  };
}

const CLOSED = ['completed', 'cancelled', 'skipped'];
const flaggedVisit = (alert) => ({
  ...visitOf(alert), worth: alert.unbilled_arrived_amount, flag: alert.payload?.log_id, missed: alert.payload?.miss_confirmed === true,
});

// The closeout already offered this one with its day, its time and no charge, and the server books exactly that in one tap. It refuses a
// day that is over, and a project's follow-up was never offered that way.
const offered = ({ followupPolicy, source, suggestedFollowupDate: day }) => (
  followupPolicy && source !== 'project_completion' && day >= etDateString() ? day : null
);

function toBook(alert) {
  const payload = alert.payload || {};
  const unfinished = alert.type === 'visit_incomplete';
  return {
    ...visitOf(alert), id: alert.id, visitId: alert.job_id, unfinished, why: payload.incompleteReason, note: payload.note,
    due: unfinished ? null : alert.followup_due, offered: unfinished ? null : offered(payload),
  };
}

const TO_BOOK = ['follow_up_needed', 'visit_incomplete'];
const soonest = (a, b) => String(a.due || a.day).localeCompare(String(b.due || b.day));

/**
 * The office's open alerts by what is left to do. `flagged`: a visit nobody closed by the evening, or one marked as missed. `toBook`: a
 * visit that needs another one, unless that one is booked already.
 */
export default function openAlerts({ alerts = [] }) {
  return {
    flagged: alerts.filter(({ type, job_status: status }) => type === 'visit_not_closed_out' && !CLOSED.includes(status)).map(flaggedVisit),
    toBook: alerts.filter(({ type, followup_settled: settled }) => TO_BOOK.includes(type) && !settled).map(toBook).sort(soonest),
  };
}
