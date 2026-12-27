// admin-ui-standard: v1
import { appointmentUrl, scheduleDayUrl } from '../../../components/schedule/visitActions';
import { etDateString } from '../../../lib/timezone';
import { alertKind, alertSays } from './alertWords';

const dayOf = (value) => (value ? String(value).slice(0, 10) : null);

// The visit an alert is about, in the words the rows use. An old one no longer opens for a technician (`closed_to_tech`).
function visitOf({ payload, ...alert }) {
  const day = dayOf(alert.scheduled_date);
  return {
    id: alert.job_id, day, href: day && !alert.closed_to_tech ? appointmentUrl(alert.job_id, day) : undefined,
    name: [alert.customer_first_name, alert.customer_last_name].filter(Boolean).join(' ') || payload?.customerName,
    customerId: alert.customer_id, propertyId: alert.property_id, service: alert.service_type || payload?.serviceType,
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
    due: unfinished ? null : alert.followup_due, offered: unfinished || alert.closed_to_tech ? null : offered(payload),
  };
}

// A route to review is about a technician's day, not one visit.
const routeOf = ({ job_id: visitId, tech_name: name }, { date, techName }) => (
  date && !visitId ? { day: date, technician: techName || name, href: scheduleDayUrl(date) } : {}
);

// The setup fee has no invoice yet: the office makes it on the customer's page. Everything else is about one invoice, visit or day.
function toCheck(alert) {
  const payload = alert.payload || {};
  const visit = { ...visitOf(alert), ...routeOf(alert, payload) };
  const customerId = visit.customerId || payload.customerId;
  const customer = customerId && `/admin/customers?customerId=${encodeURIComponent(customerId)}`;
  const { lines, invoice, links } = alertSays(alert.type, payload);
  return {
    ...visit, id: alert.id, kind: alertKind(alert.type), urgent: alert.severity === 'critical', lines, links,
    href: invoice || (alert.type === 'setup_fee_office_billing' && customer) || visit.href || customer,
  };
}

const TO_BOOK = ['follow_up_needed', 'visit_incomplete'];
const FLAGGED = 'visit_not_closed_out';
// These two ring while the day can still be saved, and close by themselves.
const RINGING = ['tech_late', 'unassigned_overdue'];
const soonest = (a, b) => String(a.due || a.day).localeCompare(String(b.due || b.day));

/**
 * The office's open alerts by what is left to do. `flagged`: a visit nobody closed by the evening, or one marked as missed. `toBook`: a
 * visit that needs another one, unless that one is booked already. `toCheck`: every other kind, also one this page does not know.
 */
export default function openAlerts({ alerts = [] }) {
  return {
    flagged: alerts.filter(({ type, job_status: status }) => type === FLAGGED && !CLOSED.includes(status)).map(flaggedVisit),
    toBook: alerts.filter(({ type, followup_settled: settled }) => TO_BOOK.includes(type) && !settled).map(toBook).sort(soonest),
    toCheck: alerts.filter(({ type }) => ![FLAGGED, ...TO_BOOK, ...RINGING].includes(type)).map(toCheck),
  };
}
