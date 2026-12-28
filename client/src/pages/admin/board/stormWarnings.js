// admin-ui-standard: v1
// The storm warnings of the National Weather Service in our counties, for the Board.
import { adminFetch } from '../../../utils/admin-fetch';
import useOfficeList from '../followUps/useOfficeList';
import { useClock } from './whereabouts';

const readWarnings = () => adminFetch('/admin/dispatch/storm-warnings').then(({ warnings }) => warnings);

const et = (time, options) => new Date(time).toLocaleString('en-US', { timeZone: 'America/New_York', ...options });
const dayOf = (time) => et(time, { weekday: 'long' });

// "Severe thunderstorm warning until 2:45 PM", with the day when it is not today's.
function wordsOf({ event, ends }, now) {
  const name = event.charAt(0) + event.slice(1).toLowerCase();
  if (!ends) return name;
  const day = dayOf(ends) === dayOf(now) ? '' : `${dayOf(ends)} `;
  return `${name} until ${day}${et(ends, { hour: 'numeric', minute: '2-digit' })}`;
}

/** { lines, areas, failed, read }: the words of each warning in force, the worst first, and their outlines. Read every minute; one that is over goes by itself. */
export function useStormWarnings() {
  const now = useClock();
  const { data, failed, read } = useOfficeList(readWarnings, now);
  const inForce = (data || []).filter(({ ends }) => !ends || new Date(ends) > now);
  return { lines: [...new Set(inForce.map((warning) => wordsOf(warning, now)))], areas: inForce.flatMap(({ areas }) => areas), failed, read };
}
