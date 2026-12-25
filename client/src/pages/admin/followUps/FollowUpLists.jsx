// admin-ui-standard: v1
// The lists of the Follow-ups page, each a card of plain rows: the name opens the record, the button does what is left to do.
import { Link } from 'react-router-dom';
import { dayLabel } from '../../../components/admin/customer360/activity';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { ActionFeedback, Button, buttonStyles } from '../../../components/ui';
import { etDateString, formatETTime } from '../../../lib/timezone';

const usd = (amount) => Number(amount).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
const dayOf = (value) => (value ? dayLabel(String(value).slice(0, 10)) : null);
const dayOfTime = (value) => dayLabel(etDateString(new Date(value)));
// The same day after a word: "was yesterday".
const after = (word, label) => `${word} ${label.replace(/^(Today|Yesterday|Tomorrow)$/, (name) => name.toLowerCase())}`;
const facts = (...parts) => parts.filter(Boolean).join(', ');
// A note of several lines; a missing one takes no room.
const lines = (...parts) => parts.filter(Boolean).map((line) => <span key={line} className="block">{line}</span>);

function Rows({ title, rows, first, last, children }) {
  if (!rows.length) return null;
  return <RowCard title={title} className="mb-5 break-inside-avoid">{first}{rows.map(children)}{last}</RowCard>;
}

const STARTED = { en_route: 'en route', on_site: 'on site' };
const billed = (status) => status && status !== 'none' && `invoice ${status}`;
const closeLink = ({ id, day }) => `/admin/dispatch?${new URLSearchParams({ tab: 'schedule', date: day, completeService: id })}`;

export function VisitsToClose({ title, rows }) {
  return (
    <Rows title={title} rows={rows}>
      {(row) => (
        <OpenRow key={row.id} name={row.name || 'Customer'} to={row.href}
          note={lines(row.service, facts(dayOf(row.day), row.technician, STARTED[row.status], row.worth > 0 && usd(row.worth), billed(row.invoice)))}
          action={(
            <Link to={closeLink(row)} aria-label={`Close ${row.name || 'visit'}`}
              className={buttonStyles({ variant: 'primary', density: 'comfortable', className: 'shrink-0 no-underline' })}>Close</Link>
          )} />
      )}
    </Rows>
  );
}

const held = (days) => (days > 0 ? `Held ${days} ${days === 1 ? 'day' : 'days'}` : 'Held today');

// A visit goes back on its own day only while that day is not over. After that it needs a new one.
function HeldRow({ row, busy, failed, onMove, onRelease }) {
  const ahead = String(row.scheduledDate || '').slice(0, 10) >= etDateString();
  return (
    <OpenRow name={row.customerName || 'Customer'} expanded={failed}
      to={row.customerId ? `/admin/customers?customerId=${encodeURIComponent(row.customerId)}` : undefined}
      note={<>
        {lines(row.serviceType, facts(held(row.daysOnHold), row.scheduledDate && after('was', dayOf(row.scheduledDate))), row.holdNote)}
        {row.cancelRisk && <span className="block text-alert-fg">Likely to cancel</span>}
      </>}
      action={(
        <span className="flex shrink-0 flex-col gap-2">
          <Button aria-label={`Move ${row.customerName || 'visit'}`} onClick={() => onMove(row)}>Move</Button>
          {ahead && <Button aria-label={`Release ${row.customerName || 'visit'}`} loading={busy} onClick={() => onRelease(row)}>Release</Button>}
        </span>
      )}>
      <ActionFeedback error className="px-4 pb-3">{failed}</ActionFeedback>
    </OpenRow>
  );
}

export function HeldVisits({ rows, busyId, failed, onMove, onRelease }) {
  return (
    <Rows title="On hold" rows={rows}>
      {(row) => <HeldRow key={row.id} row={row} busy={busyId === row.id} failed={failed?.id === row.id && failed.message} onMove={onMove} onRelease={onRelease} />}
    </Rows>
  );
}

// The time agreed on the call.
const agreed = ({ confirmedStartAt, callAt }) => (
  confirmedStartAt ? facts(dayOfTime(confirmedStartAt), formatETTime(new Date(confirmedStartAt))) : callAt && after('Called', dayOfTime(callAt))
);

export function MissedBookings({ rows }) {
  return (
    <Rows title="Missed bookings" rows={rows}>
      {(row) => <OpenRow key={row.callLogId} name={row.callerName} to={row.link} note={lines(row.serviceName, agreed(row))} />}
    </Rows>
  );
}

export function QuotesToSend({ rows }) {
  return (
    <Rows title="Quotes to send" rows={rows}>
      {(row) => (
        <OpenRow key={row.callLogId} name={row.callerName} to={row.link}
          note={lines(row.serviceName, facts(row.callAt && after('Promised', dayOfTime(row.callAt)), row.hasDraftEstimate && 'has a draft'))} />
      )}
    </Rows>
  );
}

export function VisitsToBill({ rows }) {
  return (
    <Rows title="To bill" rows={rows} last={<OpenRow name="Billing recovery" to="/admin/billing-recovery" />}>
      {(row) => (
        <OpenRow key={row.id} name={row.customerName} to={row.href} note={lines(row.serviceType, dayOf(row.scheduledDate))}
          value={row.estimatedPrice > 0 && usd(row.estimatedPrice)} />
      )}
    </Rows>
  );
}

export function StuckCharges({ rows }) {
  const warning = <li className="px-4 py-3 text-14 text-alert-fg">Check Stripe before charging again. Nothing is retried on its own.</li>;
  return (
    <Rows title="Stuck charges" rows={rows} first={warning}>
      {(row) => <OpenRow key={row.id} name={row.customerName} to={row.href} note={lines(row.invoiceNumber)} value={usd(row.amount)} />}
    </Rows>
  );
}
