// admin-ui-standard: v1
// What the week and month grids draw while they are read, at the size they will keep, so nothing under them moves.
import { HoldUntilFresh } from '../../hooks/usePhoneListReturn';
import { etDateString } from '../../lib/timezone';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function dayAfter(start, days) {
  const date = new Date(`${start}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date;
}

// `waiting`: the visits are not known yet, so no count is shown.
function blankDay(start, index) {
  const date = dayAfter(start, index);
  return { date: date.toISOString().slice(0, 10), dayOfWeek: DAYS[date.getUTCDay()], dayNum: date.getUTCDate(), services: [], waiting: true };
}

export const blankWeek = (monday) => Array.from({ length: 7 }, (_, index) => blankDay(monday, index));

const NOT_READ = '–';
export function blankMonth(yearMonth) {
  const [year, month] = yearMonth.split('-').map(Number);
  const before = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const length = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const today = etDateString();
  const week = (row) => Array.from({ length: 7 }, (_, index) => {
    const day = blankDay(`${yearMonth}-01`, row * 7 + index - before);
    return { ...day, isCurrentMonth: day.date.startsWith(yearMonth), isToday: day.date === today };
  });
  return {
    weeks: Array.from({ length: Math.ceil((before + length) / 7) }, (_, row) => week(row)),
    summary: { totalServices: NOT_READ, completed: NOT_READ, pending: NOT_READ, uniqueCustomers: NOT_READ, byCategory: {}, byTech: {} },
  };
}

// The grid in its place, locked until the server has answered. The note lies over it and takes no room.
export function GridHold({ held, blank, children }) {
  return (
    <div className="relative">
      <HoldUntilFresh held={held} noted>{children}</HoldUntilFresh>
      {held && (
        <div role="status" className="pointer-events-none absolute inset-x-0 top-48 z-40 text-center">
          <span className="inline-block rounded-md border border-hairline border-zinc-200 bg-white px-3 py-2 text-14 font-medium text-zinc-900">
            {blank ? 'Loading…' : 'Updating…'}
          </span>
        </div>
      )}
    </div>
  );
}
