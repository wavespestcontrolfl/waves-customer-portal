// admin-ui-standard: v1
// Quick Move, all of one customer's stops that day: the day and the time each one lands on (server/services/customer-day-move.js),
// so the office and the technician see them before they press Move.
import { formatTimeWindow } from './timeWindow';
import { dayOf, STOPS_DO_NOT_FIT } from './quickMoveStops';

const ROW = 'flex items-start justify-between gap-3 border-0 border-solid border-[color:var(--border-default)] py-2 text-16 text-[color:var(--text-primary)]';

// Shown only while that choice is on and a time is picked. `landing` is empty until the server has checked a picked time
// (`checking`), or when it could not.
const serviceOf = (stop) => (stop.movesPlan ? `${stop.service} and its later visits` : stop.service);

export default function CustomerDayStops({ target, landing, checking, staying, notify, noteFor, warnClassName }) {
  if (!target || !landing) return null;
  if (landing.fits === undefined && checking) return <p role="status" className="m-0 text-14 text-ink-secondary">Checking the new times…</p>;
  if (!landing.fits) {
    return <div role="alert" className={warnClassName}>{landing.fits === false ? STOPS_DO_NOT_FIT : 'The new times could not be checked. Close Quick Move and open it again.'}</div>;
  }
  const { oneText } = landing;
  const noted = landing.stops.find((stop) => stop.id === noteFor);
  return (
    <section aria-label="New times">
      <h3 className="m-0 mb-1 text-14 font-medium text-[color:var(--text-primary)]">{`New times, ${dayOf(target.date)}`}</h3>
      <ul className="m-0 list-none p-0">
        {landing.stops.map((stop, i) => (
          <li key={stop.id} className={`${ROW} ${i ? 'border-t' : ''}`}>
            <span className="min-w-0">
              <span className="block font-semibold">{stop.address || serviceOf(stop)}</span>
              {stop.address && <span className="block text-14 text-ink-secondary">{serviceOf(stop)}</span>}
            </span>
            <span className="shrink-0 whitespace-nowrap">{formatTimeWindow(stop.start, stop.end)}</span>
          </li>
        ))}
      </ul>
      {staying > 0 && <p className="mt-2 text-14 text-ink-secondary">{staying === 1 ? '1 other stop stays.' : `${staying} other stops stay.`}</p>}
      {notify && !oneText && (
        <p className="mt-2 text-14 text-ink-secondary">
          {`${landing.stops.length} texts go out, one for each stop.${noted ? ` The note goes with ${noted.address || noted.service}.` : ''}`}
        </p>
      )}
    </section>
  );
}
