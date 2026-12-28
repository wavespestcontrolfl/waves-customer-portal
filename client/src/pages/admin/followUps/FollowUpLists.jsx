// admin-ui-standard: v1
// The lists of the Follow-ups page, each a card of plain rows: the name opens the record, the button does what is left to do.
import { Link } from 'react-router-dom';
import { dayLabel } from '../../../components/admin/customer360/activity';
import { OpenRow, RowCard } from '../../../components/protocols/SheetRows';
import { finishVisitUrl } from '../../../components/schedule/visitActions';
import { ActionFeedback, Button, buttonStyles, cn } from '../../../components/ui';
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

// A row whose buttons ask the server: one above the other, each also named after its row. Under them the other records it names, and
// what went wrong.
function WorkRow({ row, name = row.name, to = row.href, note, act, buttons, links = [] }) {
  const failed = act.failed?.id === row.id && act.failed.message;
  return (
    <OpenRow name={name || 'Customer'} to={to} note={note} expanded={Boolean(failed || links.length)}
      action={buttons.some(Boolean) && (
        <span className="flex w-24 shrink-0 flex-col gap-2">
          {buttons.filter(Boolean).map(([label, does], i) => (typeof does === 'string' ? (
            <Link key={label} to={does} aria-label={`${label} ${name || 'visit'}`}
              className={buttonStyles({ variant: i ? 'row' : 'primary', density: 'comfortable', className: 'no-underline' })}>{label}</Link>
          ) : (
            <Button key={label} variant={i ? 'row' : 'primary'} aria-label={`${label} ${name || 'visit'}`} loading={act.busy.includes(`${label} ${row.id}`)} onClick={() => does(row)}>{label}</Button>
          )))}
        </span>
      )}>
      {links.map(({ href, label }) => (
        <Link key={href} to={href} className="flex min-h-11 items-center px-4 text-14 text-zinc-900 underline underline-offset-2 u-focus-ring">{label}</Link>
      ))}
      {failed && <ActionFeedback error className="px-4 pb-3">{failed}</ActionFeedback>}
    </OpenRow>
  );
}

const STARTED = { en_route: 'set out', on_site: 'arrived' };
const billed = (status) => status && status !== 'none' && `invoice ${status}`;
// Close opens what the Complete button opens. The office keeps the full form for a day that is over: only it can record a late closeout
// quietly (no customer messages, no automatic charge). A technician has no such choice, so theirs always opens the usual way.
const closeLink = ({ id, day }, own) => (own || day >= etDateString()
  ? finishVisitUrl(id, day)
  : `/admin/dispatch?${new URLSearchParams({ tab: 'schedule', date: day, completeService: id })}`);

// The closeout is filled in already: it opens in the sheet it was made in. Over today, the day a phone still has with no signal; the
// visit's own day may not load then.
const unsentLink = ({ id }) => `/admin/dispatch?${new URLSearchParams({ tab: 'schedule', date: etDateString(), savedCloseout: id })}`;

// The New appointment form for this customer and property, with the same technician, on the day it is due. For a day that is over: today.
function bookLink({ customerId, propertyId, due, technicianId }) {
  const today = etDateString();
  return `/admin/dispatch?${new URLSearchParams({
    tab: 'schedule', date: due > today ? due : today, book: 1,
    ...(customerId && { customer: customerId, chooseTime: 1 }), ...(propertyId && { propertyId }), ...(technicianId && { techId: technicianId }),
  })}`;
}

// A technician closes their own visit; moving it and calling it missed are the office's. Any missed visit gets a new time, which settles it. A no-show is over: it is booked again, and a person says when that is done.
function visitButtons(row, act, onMove) {
  if (row.unsent) return [['Open', unsentLink(row)]];
  if (act.own) return [['Close', closeLink(row, true)]];
  const undecided = row.flag && !row.missed && ['Missed', act.miss];
  if (row.status === 'no_show') return [['Book', bookLink(row)], undecided, row.flag && ['Done', act.handled]];
  return row.missed ? [['Move', onMove], ['Undo', act.undo]] : [row.arrived === false && !row.flag && ['Move', onMove], ['Close', closeLink(row)], undecided];
}

export function VisitsToClose({ title, rows, act, onMove }) {
  return (
    <Rows title={title} rows={rows}>
      {(row) => (
        <WorkRow key={row.id} row={row} act={act} buttons={visitButtons(row, act, onMove)}
          note={<>
            {lines(row.service, facts(dayOf(row.day) || row.savedAt, row.technician, STARTED[row.status], row.worth > 0 && usd(row.worth), billed(row.invoice)))}
            {row.unsent && <span className="block text-alert-fg">Not sent</span>}
            {(row.missed || row.status === 'no_show') && <span className="block text-alert-fg">{row.status === 'no_show' ? 'No-show' : 'Missed'}</span>}
          </>} />
      )}
    </Rows>
  );
}

const when = ({ due, day, unfinished }) => (due || day) && after(unfinished ? 'Not finished' : due ? 'Due' : 'Visit was', dayOf(due || day));

// A technician books in one tap what the closeout offered. Any other day they book from the visit itself, or the office does.
const bookButtons = (row, act, offer) => (
  act.own ? [offer && ['Book', act.book]] : [['Book', offer ? act.book : bookLink(row)], ['Done', act.done]]
);

export function FollowUpsToBook({ rows, act }) {
  const refused = ({ id }) => act.failed?.refused && act.failed.id === id;
  return (
    <Rows title="Follow-ups to book" rows={rows}>
      {(row) => (
        <WorkRow key={row.id} row={row} act={act} note={lines(row.service, facts(when(row), row.technician), row.why, row.note)}
          buttons={bookButtons(row, act, Boolean(row.offered) && !refused(row))} />
      )}
    </Rows>
  );
}

const held = (days) => (days > 0 ? `Held ${days} ${days === 1 ? 'day' : 'days'}` : 'Held today');
// A visit goes back on its own day only while that day is not over. After that it needs a new one.
const ahead = ({ scheduledDate }) => String(scheduledDate || '').slice(0, 10) >= etDateString();

export function HeldVisits({ rows, act, onMove }) {
  return (
    <Rows title="On hold" rows={rows}>
      {(row) => (
        <WorkRow key={row.id} row={row} name={row.customerName} act={act} buttons={act.own ? [] : [['Move', onMove], ahead(row) && ['Release', act.release]]}
          to={row.customerId ? `/admin/customers?customerId=${encodeURIComponent(row.customerId)}` : undefined}
          note={<>
            {lines(row.serviceType, facts(held(row.daysOnHold), row.scheduledDate && after('was', dayOf(row.scheduledDate))), row.holdNote)}
            {row.cancelRisk && <span className="block text-alert-fg">Likely to cancel</span>}
          </>} />
      )}
    </Rows>
  );
}

export function AlertsToCheck({ rows, act }) {
  return (
    <Rows title="To check" rows={rows}>
      {(row) => (
        <WorkRow key={row.id} row={row} name={row.name || row.kind} act={act} buttons={[['Done', act.done]]} links={row.links}
          note={<>
            {row.name && <span className={cn('block', row.urgent && 'text-alert-fg')}>{row.kind}</span>}
            {lines(row.service, facts(dayOf(row.day), row.technician), ...row.lines)}
          </>} />
      )}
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
