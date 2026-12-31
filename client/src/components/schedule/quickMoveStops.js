import { formatETDateOnly, isETToday } from '../../lib/timezone';
import { formatTimeWindow } from './timeWindow';

// Quick Move's "Which stops to move" choices: what each one moves, and what that runs into. `source` is a listed time or
// the live check of a picked one (server/services/rain-out.js getOptions, checkTarget).
const none = () => [];
export const STOPS_DO_NOT_FIT = 'These stops can\u2019t all move there. Pick another time, or move them one at a time.';
const rows = (list) => list || [];

export const dayOf = (date) => (isETToday(date) ? 'today' : formatETDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric' }));

// How a finished move reads: what did move and where it starts, never the tapped stop's time when that one stayed; and
// which stops stayed.
function dayResultWords(landing, { date }, data) {
  const ids = rows(data.results).filter((r) => r.ok).map((r) => r.id);
  const moved = rows(landing.stops).filter((stop) => ids.includes(stop.id));
  const [first] = moved;
  const at = first && formatTimeWindow(first.start, first.end);
  return {
    oneCustomer: true,
    display: [dayOf(date), at && (moved.length > 1 ? `first at ${at}` : at)].filter(Boolean).join(', '),
    stopName: (id) => rows(landing.stops).filter((stop) => stop.id === id).map((stop) => [stop.address, stop.service].filter(Boolean).join(', '))[0],
  };
}
const tappedWords = (_source, selected) => ({ display: selected.display });

export function stopsMoved(scope, { options, routeStale }) {
  // The rest of the route shifts by the same delta, so an overlap with a stop that moves too is not one; what the shifted
  // stops land on is (codex #3375 P2). A list made for another reason (`routeStale`) counts for nothing and locks Move.
  if (scope === 'route') {
    const current = (list) => (routeStale ? [] : rows(list));
    return {
      count: routeStale ? 0 : options.remainingRouteCount + 1,
      blocked: () => routeStale,
      overlaps: (source) => [...rows(source?.conflicts).filter((c) => !c.isRouteSibling), ...current(source?.routeConflicts)],
      shiftRows: (source) => current(source?.routeShiftConflicts),
      landing: () => null,
      resultWords: tappedWords,
    };
  }
  // All of this customer's stops that day (server/services/customer-day-move.js).
  if (scope === 'customer') {
    const { stops } = options.customerDay;
    // The new times and the stops sent back can come from two answers. Times that name other stops count as not checked.
    const ids = (list) => rows(list).map((stop) => stop.id).join();
    const landingOf = (source) => {
      const landing = source?.customerDay || {};
      return landing.fits && ids(landing.stops) !== ids(stops) ? {} : landing;
    };
    return {
      count: stops.length,
      shownStops: stops,
      who: 'this customer\u2019s stops',
      // Until the server has said where each stop lands, there is nothing to agree to.
      blocked: (source) => !landingOf(source).fits,
      overlaps: (source) => rows(source?.customerDay?.conflicts),
      shiftRows: (source) => rows(source?.customerDay?.shiftConflicts),
      landing: landingOf,
      resultWords: (source, selected, data) => dayResultWords(source.customerDay, selected, data),
    };
  }
  return { count: 1, blocked: () => false, overlaps: (source) => rows(source?.conflicts), shiftRows: none, landing: () => null, resultWords: tappedWords };
}
