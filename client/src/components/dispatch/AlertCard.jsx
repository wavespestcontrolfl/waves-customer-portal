// admin-ui-standard: v1
/**
 * <AlertCard> — single action queue card. Type-aware rendering
 * (tech_late / missed_photo / moa_violation get pretty layouts;
 * everything else falls back to the payload's own sentences and plain
 * facts).
 *
 * Severity drives the left-edge color stripe + icon tone:
 *   info     → zinc accent (informational)
 *   warn     → waves-gold (action needed soon)
 *   critical → alert-fg red (immediate attention)
 *
 * Tier 1 V2 styling: Card / Badge / Button primitives, light surface,
 * zinc ramp, fontWeight 400/500 only.
 *
 * Resolve flow: when the dispatcher clicks Resolve, the card calls
 * `onResolve(alert.id)` (passed in from <ActionQueuePane> via
 * useDispatchAlerts). The hook PATCHes the resolve endpoint, drops
 * the row optimistically on success, and the dispatch:alert_resolved
 * broadcast removes it from every other connected dispatcher's pane.
 * While the PATCH is in flight the button is disabled + shows
 * "Resolving…". On failure the button re-enables for retry. If no
 * `onResolve` prop is passed, the button is omitted (read-only mode).
 *
 * Job action: when an `onOpenJob(jobId)` prop is passed AND the alert
 * carries a `job_id`, a secondary "Open job" button appears in the
 * footer next to Resolve, calling onOpenJob(alert.job_id). Implemented
 * once in the shared footer (not per-type body) so every alert type
 * with a job_id gets it for free, not just tech_out_overflow.
 */
import React, { useState } from 'react';
import AdminLink from '../admin/AdminLink';
import { Card, Button, cn } from '../ui';
import { formatETTime, formatETDate } from '../../lib/timezone';

// `!`: the shell's `.ui-card` border color outranks a plain utility, which left every stripe grey.
const SEVERITY = {
  info: { label: 'Info', border: '!border-l-[var(--text-tertiary)]', color: 'text-zinc-600' },
  warn: { label: 'Warning', border: '!border-l-[var(--waves-gold)]', color: 'text-ink-primary' },
  critical: { label: 'Critical', border: '!border-l-[var(--waves-ring-alert)]', color: 'text-alert-fg' },
};

function timeAgo(dateStr) {
  if (!dateStr) return '';
  const ms = Date.now() - new Date(dateStr).getTime();
  const min = Math.floor(ms / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.floor(hr / 24);
  return `${d}d ago`;
}

function customerLine(alert) {
  if (!alert.customer_first_name) return null;
  const last = (alert.customer_last_name || '').charAt(0).toUpperCase();
  return last ? `${alert.customer_first_name} ${last}.` : alert.customer_first_name;
}

// Per-type pretty rendering. Each returns the body content for the
// card (under the header row). Generic fallback handles unknown types
// and any new type a future generator adds without a UI update.
function TechLateBody({ alert }) {
  const delay = alert.payload && alert.payload.delay_minutes;
  return (
    <div className="text-14 text-ink-primary">
      {alert.tech_name ? (
        <span className="font-medium">{alert.tech_name}</span>
      ) : (
        <span className="text-ink-tertiary italic">Unknown tech</span>
      )}{' '}
      running{' '}
      {delay != null ? (
        <span className="font-medium">{delay} min</span>
      ) : (
        'late'
      )}{' '}
      behind schedule
      {customerLine(alert) && (
        <>
          {' '}— heading to <span className="font-medium">{customerLine(alert)}</span>
        </>
      )}
    </div>
  );
}

function UnassignedOverdueBody({ alert }) {
  const delay = alert.payload && alert.payload.delay_minutes;
  return (
    <div className="text-14 text-ink-primary">
      <span className="font-medium">Unassigned job</span>{' '}
      {delay != null ? (
        <>
          overdue by <span className="font-medium">{delay} min</span>
        </>
      ) : (
        'past its window'
      )}
      {customerLine(alert) && (
        <>
          {' '}— <span className="font-medium">{customerLine(alert)}</span>
        </>
      )}
    </div>
  );
}

function MissedPhotoBody({ alert }) {
  return (
    <div className="text-14 text-ink-primary">
      {alert.tech_name && (
        <span className="font-medium">{alert.tech_name} </span>
      )}
      marked job complete without a required photo
      {customerLine(alert) && (
        <>
          {' '}— <span className="font-medium">{customerLine(alert)}</span>
        </>
      )}
    </div>
  );
}

function MoaViolationBody({ alert }) {
  const moa = alert.payload && alert.payload.moa_group;
  return (
    <div className="text-14 text-ink-primary">
      MOA rotation conflict
      {moa && (
        <>
          {' '}— same group <span className="font-medium">{moa}</span>
        </>
      )}
      {alert.tech_name && (
        <>
          {' '}for <span className="font-medium">{alert.tech_name}</span>
        </>
      )}
      {customerLine(alert) && (
        <>
          {' '}at <span className="font-medium">{customerLine(alert)}</span>
        </>
      )}
    </div>
  );
}

// "review_enrollment_unrecorded" / "limitType" -> "Review enrollment unrecorded" / "Limit type".
function plainWords(code) {
  const words = String(code || '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/_/g, ' ').trim().toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Payload fields the generators write as sentences for the office, in reading order.
const SENTENCE_KEYS = ['message', 'detail', 'action', 'note'];
const RECORD_ID_KEY = /(?:^id|_ids?|Ids?)$/;
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE_VALUE = /^[a-z0-9]+(?:_[a-z0-9]+)+$/;

const MONEY_KEY = /^(?:amount|feeAmount)$/;
const invoiceHref = (id) => `/admin/invoices?invoice=${encodeURIComponent(id)}`;

function isReadableKey(key, value) {
  if (key === 'source' || SENTENCE_KEYS.includes(key) || RECORD_ID_KEY.test(key)) return false;
  return value !== null && value !== undefined && value !== '' && !UUID_VALUE.test(String(value));
}

// One payload value in words: dollars for an amount, plain words for a code, and a nested value's own readable parts.
function factText(key, value) {
  if (Array.isArray(value)) return value.filter((v) => isReadableKey('', v)).map((v) => factText(key, v)).filter(Boolean).join('; ');
  if (value && typeof value === 'object') {
    return Object.entries(value).filter(([k, v]) => isReadableKey(k, v))
      .map(([k, v]) => `${plainWords(k)} ${factText(k, v)}`).join(', ');
  }
  if (MONEY_KEY.test(key) && Number.isFinite(Number(value))) return `$${Number(value).toFixed(2)}`;
  return CODE_VALUE.test(value) ? plainWords(value) : String(value);
}

// Setup-fee money the office must bill by hand, and what is already billed (setup-fee-obligation.js): one line each.
const MONEY_LIST_LABEL = { setupFeeParked: 'Setup fee to bill', existingSetupCharges: 'Setup fee already billed' };

function payloadFacts(payload) {
  return Object.entries(payload).filter(([key, value]) => isReadableKey(key, value)).flatMap(([key, value]) => {
    if (MONEY_LIST_LABEL[key] && Array.isArray(value)) {
      return value.map((row) => ({
        label: MONEY_LIST_LABEL[key], text: factText('amount', row?.amount), href: row?.invoiceId ? invoiceHref(row.invoiceId) : null,
      }));
    }
    return [{ label: plainWords(key), text: factText(key, value) }];
  }).filter(({ text }) => text);
}

function payloadSentences(payload) {
  return SENTENCE_KEYS.map((key) => payload[key])
    .filter((text) => typeof text === 'string' && text.trim())
    .map((text) => (CODE_VALUE.test(text) ? plainWords(text) : text));
}

// The records a payload names by id, as links: the id itself says nothing to a dispatcher.
function payloadRecordLinks(alert) {
  const { invoiceId, invoiceIds, customerId } = alert.payload || {};
  const invoices = [...new Set([invoiceId, ...(Array.isArray(invoiceIds) ? invoiceIds : [])].filter(Boolean))];
  const links = invoices.map((id, i) => ({
    href: invoiceHref(id),
    label: invoices.length > 1 ? `Open invoice ${i + 1}` : 'Open invoice',
  }));
  if (customerId) links.push({ href: `/admin/customers?customerId=${encodeURIComponent(customerId)}`, label: 'Open customer' });
  return links;
}

function GenericBody({ alert }) {
  // Last-resort renderer for unknown types, so a new generator type isn't
  // invisible until the UI catches up: its sentences first, then its plain
  // facts, then links to the records it names.
  const payload = alert.payload || {};
  const sentences = payloadSentences(payload);
  const facts = payloadFacts(payload);
  const links = payloadRecordLinks(alert);
  return (
    <div className="text-14 text-ink-primary">
      <div>
        {alert.tech_name && <span className="font-medium">{alert.tech_name}</span>}
        {alert.tech_name && customerLine(alert) && ' · '}
        {customerLine(alert) && (
          <span className="text-ink-secondary">{customerLine(alert)}</span>
        )}
      </div>
      {sentences.map((text) => <p key={text} className="[overflow-wrap:anywhere]">{text}</p>)}
      {facts.length > 0 && (
        <dl className="mt-1 text-ink-secondary">
          {facts.map(({ label, text, href }, i) => (
            <div key={`${label}-${i}`} className="flex flex-wrap items-center gap-x-2">
              <dt>{label}:</dt>
              <dd className="min-w-0 [overflow-wrap:anywhere]">{text}</dd>
              {href && <dd><a href={href} className="inline-flex min-h-11 items-center text-ink-primary underline underline-offset-2">Open invoice</a></dd>}
            </div>
          ))}
        </dl>
      )}
      {links.length > 0 && (
        <div className="flex flex-wrap gap-x-4">
          {links.map(({ href, label }) => (
            <a key={href} href={href} className="inline-flex min-h-11 items-center text-ink-primary underline underline-offset-2">{label}</a>
          ))}
        </div>
      )}
    </div>
  );
}

function RouteQualityBody({ alert }) {
  const { date, issues = [], departureMinutes, techName } = alert.payload || {};
  const departure = Number.isFinite(departureMinutes)
    ? `${String(Math.floor(departureMinutes / 60)).padStart(2, '0')}:${String(departureMinutes % 60).padStart(2, '0')}` : null;
  // The dispatch:alert broadcast carries the bare row, so a live card has no
  // joined tech_name — the generator puts the name in the payload and this
  // renderer prefers it, keeping same-day route cards distinguishable
  // without waiting for the next board hydration.
  const tech = techName || alert.tech_name;
  return (
    <div className="text-14 text-ink-primary space-y-2">
      <p className="font-medium">{date}{tech ? ` · ${tech}` : ''}</p>
      {issues.map(issue => <p key={issue}>{issue}</p>)}
      {departure && <p className="text-ink-secondary">Timing assumes departure from base at {departure} ET. This is a forecast.</p>}
      {date && (
        <AdminLink className="inline-flex min-h-11 items-center text-ink-primary underline underline-offset-2" href={`/admin/dispatch?tab=schedule&date=${encodeURIComponent(date)}`}>
          Review this day
        </AdminLink>
      )}
    </div>
  );
}

// Missing-departure/arrival tracking cards reuse the existing tech_late /
// unassigned_overdue alert types (same Action Queue lifecycle — resolve,
// auto-clear on status change) and are distinguished only by
// payload.source. They still need their own body: the generic
// TechLateBody/UnassignedOverdueBody read payload.delay_minutes, which
// this generator never sets, so without this renderer a tracking card
// would show "Unknown tech running late" with no way to tell which visit
// needs attention (codex P1 — af4925f71).
// "9:00–11:00 AM" (shared meridiem compressed onto the end time only) /
// "11:00 AM–1:00 PM" (both kept when they differ) — same compression style
// tech-visit-notifications.js's formatPromisedWindow uses server-side.
function formatWindowRange(startAt, endAt) {
  if (!startAt) return null;
  const start = formatETTime(startAt);
  if (!endAt) return start;
  const end = formatETTime(endAt);
  const meridiem = (s) => s.slice(-2);
  const clock = (s) => s.slice(0, -3);
  return meridiem(start) === meridiem(end) ? `${clock(start)}–${end}` : `${start}–${end}`;
}

function TrackingBody({ alert }) {
  const payload = alert.payload || {};
  const window = payload.promised_window;
  // Read the PROMISED window, not alert.scheduled_date/window_* — those
  // are the visit's current, mutable fields, and stage 2 is enforced
  // against the promise. A shorter service block or an uncommunicated
  // internal move must not repaint the card with a different date/time
  // than the one the message is judging (codex P1). Both ends of the
  // window render — a bare start time doesn't tell the dispatcher how
  // long the promised arrival slot actually runs (codex P2).
  const windowLabel = formatWindowRange(window?.start_at, window?.end_at);
  const dateLabel = window?.start_at ? formatETDate(window.start_at) : null;
  const when = [dateLabel, windowLabel].filter(Boolean).join(' · ');
  // The dispatch:alert socket broadcast carries the bare inserted row (no
  // tech_name/customer join) until the board's next /alerts hydration — an
  // admin with the board already open would otherwise see "Unassigned" on
  // an assigned stage-2 card and a blank customer name (codex P1). The
  // generator puts these in the payload too; prefer the row-level (joined)
  // field when present, same pattern as RouteQualityBody's techName.
  const techName = alert.tech_name || payload.tech_name;
  const customer = customerLine(alert) || customerLine({
    customer_first_name: payload.customer_first_name, customer_last_name: payload.customer_last_name,
  });
  return (
    <div className="text-14 text-ink-primary space-y-1">
      <div>
        {techName ? (
          <span className="font-medium">{techName}</span>
        ) : (
          <span className="text-ink-tertiary italic">Unassigned</span>
        )}
        {customer && (
          <>
            {' '}— <span className="font-medium">{customer}</span>
          </>
        )}
        {when && <span className="text-ink-secondary"> ({when})</span>}
      </div>
      <p className="text-ink-secondary">{payload.message}</p>
    </div>
  );
}

const TECH_OUT_REASON_LABEL = {
  sick: 'sick',
  emergency: 'emergency',
  no_show: 'no-show',
  other: 'other',
};

// tech_out_overflow payload carries its own date/window/reason/near_miss
// fields as a fallback for the same bare-live-socket-row gap TrackingBody
// handles above — the row-level (joined) field wins when both are present.
function formatRawWindow(start, end) {
  if (!start && !end) return null;
  const s = (start || '').slice(0, 5);
  const e = (end || '').slice(0, 5);
  if (s && e) return `${s}–${e}`;
  return s || e;
}

// payload.auto_attempt.reason (PR B, GATE_TECH_OUT_AUTO_MOVE) — the auto-move
// chokepoint's own refusal reasons (services/tech-out-auto-move.js), in
// plain words for the dispatcher. Only ever set when auto-move actually
// tried and left the card open; a bare 'move_failed: <mover message>' falls
// back to the generic line rather than surfacing the mover's raw error text.
function autoAttemptReasonLabel(reason) {
  if (!reason) return null;
  if (reason === 'grouped_visit_manual') return 'Part of a grouped visit — needs a manual decision';
  if (reason === 'office_review_pending') return 'Booking still awaiting office review — needs a manual decision';
  if (reason === 'live_status') return 'Stop is already in progress — needs a manual decision';
  if (reason === 'no_eligible_candidate') return 'No eligible technician was free to take it automatically';
  if (reason === 'completion_in_progress') return 'Visit is being completed right now — no reassignment needed';
  if (reason === 'auto_move_error') return 'Automatic move hit an error — try again or decide manually';
  if (reason === 'window_occupied') return 'Another stop already holds that window — needs a manual decision';
  if (reason === 'no_job_reference') return "Couldn't identify the stop to move automatically";
  return 'Automatic move was refused — needs a manual decision';
}

function TechOutOverflowBody({ alert }) {
  const payload = alert.payload || {};
  const techName = alert.tech_name || payload.absent_tech_name;
  const reasonLabel = TECH_OUT_REASON_LABEL[payload.reason] || payload.reason;
  const customer = customerLine(alert) || payload.customer_name || null;
  const serviceType = alert.service_type || payload.service_type;
  const windowLabel = formatRawWindow(
    alert.window_start || payload.window_start,
    alert.window_end || payload.window_end
  );
  const detailLine = [customer, serviceType].filter(Boolean).join(' · ')
    + (windowLabel ? ` (${windowLabel})` : '');
  return (
    <div className="text-14 text-ink-primary space-y-1">
      <div>
        {techName ? (
          <span className="font-medium">{techName}</span>
        ) : (
          <span className="text-ink-tertiary italic">Unknown tech</span>
        )}
        {' '}is out{reasonLabel ? ` (${reasonLabel})` : ''}
        {payload.bump_order != null && payload.bump_total != null && (
          <> · bump #{payload.bump_order} of {payload.bump_total}</>
        )}
      </div>
      {detailLine && <div className="text-ink-secondary">{detailLine}</div>}
      {payload.bump_reason && (
        <p className="text-ink-secondary">{payload.bump_reason}</p>
      )}
      {payload.auto_attempt?.reason && (
        <p className="text-ink-secondary italic">{autoAttemptReasonLabel(payload.auto_attempt.reason)}</p>
      )}
    </div>
  );
}

// 'visit_not_closed_out' — a visit the 6 PM check found still open
// (services/not-closed-out.js). The card states only what is known: the visit
// was not closed out. Whether it was a miss is the dispatcher's call (the two
// decision buttons in the footer); rebooking or closing it out goes through
// Open job. The slot shown is the one that was flagged (payload), not wherever
// the visit sits now.
function formatRawDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(ymd || ''));
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return d.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
}

function formatUsd(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n <= 0) return null;
  return `$${n.toFixed(2)}`;
}

function NotClosedOutBody({ alert }) {
  const payload = alert.payload || {};
  const customer = customerLine(alert);
  const serviceType = payload.service_type || alert.service_type;
  const dateLabel = formatRawDate(payload.scheduled_date || alert.scheduled_date);
  const windowLabel = formatRawWindow(payload.window_start, payload.window_end);
  const what = [customer, serviceType].filter(Boolean).join(' · ') || 'A visit';
  const when = [dateLabel, windowLabel].filter(Boolean).join(', ');
  const unbilledLabel = formatUsd(alert.unbilled_arrived_amount);
  return (
    <div className="text-14 text-ink-primary space-y-1">
      <div>
        <span className="font-medium">{what}</span>
        {when ? ` (${when})` : ''} was still open at 6 PM.
      </div>
      {unbilledLabel && (
        <div className="font-medium text-alert-fg tabular-nums">
          {unbilledLabel} unbilled — tech arrived
        </div>
      )}
      <p className="text-ink-secondary">
        {payload.miss_confirmed
          ? 'Marked as a miss. Rebook the customer, then press Done.'
          : unbilledLabel
            ? 'Open closeout to finish and bill this visit, or say whether it was a miss.'
            : 'Open the job to rebook it or close it out, or say whether it was a miss.'}
      </p>
    </div>
  );
}

const NOT_CLOSED_OUT_TYPE = 'visit_not_closed_out';

const TYPE_RENDERERS = {
  [NOT_CLOSED_OUT_TYPE]: NotClosedOutBody,
  tech_late: TechLateBody,
  unassigned_overdue: UnassignedOverdueBody,
  missed_photo: MissedPhotoBody,
  moa_violation: MoaViolationBody,
  schedule_route_quality: RouteQualityBody,
  tech_out_overflow: TechOutOverflowBody,
};

// Header label per type. Any other type shows its code in plain words.
const PRETTY_HEADER_LABEL = {
  tech_late: 'Running late',
  unassigned_overdue: 'No tech assigned',
  missed_photo: 'Missing photo',
  moa_violation: 'Product rotation conflict',
  follow_up_needed: 'Follow-up needed',
  visit_closeout_review: 'Closeout needs review',
  collection_hold_invoice_queue_failed: 'Held invoice not queued',
  setup_fee_office_billing: 'Setup fee needs billing',
  track_transition_failed: 'Visit status did not save',
  [NOT_CLOSED_OUT_TYPE]: 'Visit not closed out',
  schedule_route_quality: 'Route needs review',
  tech_out_overflow: 'Needs a decision',
};

const isTrackingAlert = (alert) => alert?.payload?.source === 'no_show_detector';

function alertHeaderLabel(alert) {
  return isTrackingAlert(alert) ? 'Missing tracking' : PRETTY_HEADER_LABEL[alert?.type] || plainWords(alert?.type);
}

// The words a card shows, so the Alerts page search finds it by what is on screen.
export function alertCardWords(alert) {
  const payload = alert?.payload || {};
  const words = [alertHeaderLabel(alert), ...payloadSentences(payload)];
  // Only the fallback body prints the payload's facts.
  if (!isTrackingAlert(alert) && !TYPE_RENDERERS[alert?.type]) words.push(...payloadFacts(payload).map(({ label, text }) => `${label}: ${text}`));
  return words.join(' ');
}

function buildAlertCardButtons({
  alert, isNotClosedOut, showOpenJob, showOpenCloseout, canDecide,
  resolving, deciding, onOpenJob, onOpenCloseout, onDecide, onResolve,
}, btnClass) {
  const buttons = [];
  if (showOpenCloseout) {
    buttons.push(
      <Button key="closeout" variant="primary" className={btnClass} onClick={() => onOpenCloseout(alert)}>
        Open closeout
      </Button>,
    );
  }
  if (showOpenJob) {
    buttons.push(
      <Button key="job" variant="primary" className={btnClass} onClick={() => onOpenJob(alert.job_id)}>
        Open job
      </Button>,
    );
  }
  if (canDecide) {
    const primaryDecision = alert.payload?.miss_confirmed
      ? { action: 'done', label: 'Done' }
      : { action: 'confirm_miss', label: 'This was a miss' };
    buttons.push(
      <Button key="primary-decision" variant="primary" className={btnClass} onClick={() => onDecide(primaryDecision.action)} disabled={!!deciding}>
        {deciding === primaryDecision.action ? 'Saving…' : primaryDecision.label}
      </Button>,
      <Button key="dismiss" variant="ghost" className={btnClass} onClick={() => onDecide('dismiss')} disabled={!!deciding}>
        {deciding === 'dismiss' ? 'Saving…' : 'Not a miss'}
      </Button>,
    );
  }
  if (onResolve && !isNotClosedOut) {
    buttons.push(
      <Button key="resolve" variant="primary" className={btnClass} onClick={onResolve} disabled={resolving}>
        {resolving ? 'Resolving…' : 'Resolve'}
      </Button>,
    );
  }
  return buttons;
}

function AlertCardFooter(props) {
  const { resolveError } = props;
  const count = Number(Boolean(props.showOpenCloseout))
    + Number(Boolean(props.showOpenJob))
    + (props.canDecide ? 2 : 0)
    + Number(Boolean(props.onResolve && !props.isNotClosedOut));
  if (!count) return null;

  const btnClass = count <= 2
    ? 'w-full min-w-0 h-auto min-h-11 whitespace-normal px-2 sm:w-auto'
    : 'w-auto shrink-0 min-h-11 whitespace-nowrap';
  const buttons = buildAlertCardButtons(props, btnClass);
  const layoutClass = count === 2
    ? 'grid grid-cols-2 gap-2 sm:flex sm:flex-wrap sm:justify-end'
    : count >= 3
      ? 'u-scroll-strip flex items-center gap-2 overflow-x-auto pb-1 justify-start'
      : 'flex items-center justify-end gap-2';

  return (
    <div className="mt-3 space-y-1.5">
      {resolveError && <div className="text-14 text-alert-fg">{resolveError}</div>}
      <div className={layoutClass}>{buttons}</div>
    </div>
  );
}

export default function AlertCard({ alert, onResolve, onOpenJob, onOpenCloseout, onDecide }) {
  const severity = SEVERITY[alert.severity] || { ...SEVERITY.info, label: alert.severity };
  const tracking = isTrackingAlert(alert);
  const Body = tracking ? TrackingBody : (TYPE_RENDERERS[alert.type] || GenericBody);
  const [resolving, setResolving] = useState(false);
  const [resolveError, setResolveError] = useState(null);
  const showOpenJob = !!(alert.job_id && onOpenJob);
  // A not-closed-out card is settled by a decision, never a bare Resolve (which
  // would close the card and record nothing): `onDecide(alert, 'confirm_miss' |
  // 'dismiss' | 'done')` posts the dispatcher's call; the card drops when it lands.
  const isNotClosedOut = alert.type === NOT_CLOSED_OUT_TYPE;
  const showOpenCloseout = isNotClosedOut && Number(alert.unbilled_arrived_amount) > 0 && !!(alert.job_id && onOpenCloseout);
  const canDecide = isNotClosedOut && !!onDecide && !!alert.payload?.log_id;
  const [deciding, setDeciding] = useState(null);

  async function handleDecide(action) {
    if (!canDecide || deciding) return;
    setDeciding(action);
    setResolveError(null);
    try {
      await onDecide(alert, action);
    } catch (err) {
      setDeciding(null);
      setResolveError(err?.message || 'That did not save. Try again.');
    }
  }

  async function handleResolve() {
    if (!onResolve || resolving) return;
    setResolving(true);
    setResolveError(null);
    try {
      await onResolve(alert.id);
      // On success the hook drops this card from state, so this
      // component unmounts before any state-setter would re-render.
      // No need to flip `resolving` back.
    } catch (err) {
      setResolving(false);
      setResolveError(err?.message || 'Resolve failed');
    }
  }

  return (
    <Card
      className={cn(
        'border-l-4 p-3 mb-2',
        severity.border
      )}
    >
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={cn(
              'text-14 font-bold',
              severity.color
            )}
          >
            {severity.label}
          </span>
          <span className="text-14 font-bold text-ink-secondary break-words">
            {alertHeaderLabel(alert)}
          </span>
        </div>
        <span className="text-14 text-ink-secondary flex-shrink-0 u-nums">
          {timeAgo(alert.created_at)}
        </span>
      </div>
      <Body alert={alert} />
      <AlertCardFooter
        alert={alert}
        isNotClosedOut={isNotClosedOut}
        showOpenJob={showOpenJob}
        showOpenCloseout={showOpenCloseout}
        canDecide={canDecide}
        resolving={resolving}
        deciding={deciding}
        resolveError={resolveError}
        onOpenJob={onOpenJob}
        onOpenCloseout={onOpenCloseout}
        onDecide={handleDecide}
        onResolve={onResolve ? handleResolve : null}
      />
    </Card>
  );
}
