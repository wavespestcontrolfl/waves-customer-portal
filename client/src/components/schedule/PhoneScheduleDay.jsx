// admin-ui-standard: v1
import { CalendarDays } from 'lucide-react';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
import MobileDayStrip from './MobileDayStrip';
import ScheduleClientSearch from './ScheduleClientSearch';
import './phoneSchedule.css';

// The day's controls while its first visits load.
export function PendingDayControls({ date, onToday }) {
  return (
    <div className="route-date-controls">
      <button type="button" className="route-calendar" onClick={onToday} aria-label="Go to today">
        <CalendarDays aria-hidden="true" size={19} />
        <span>{formatETDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric' })}</span>
        Today
      </button>
    </div>
  );
}

// The phone's Schedule is one day (owner 2026-12-24): the search, then the days to slide and tap.
export default function PhoneScheduleDay({ date, onSelect, onAppointment }) {
  const today = etDateString();
  return (
    <>
      <ScheduleClientSearch className="mb-2" onSelect={onAppointment} />
      <div className="admin-phone-days mb-2 flex">
        {date !== today && (
          <button type="button" onClick={() => onSelect(today)}
            className="waves-seg-btn u-focus-ring mt-0.5 mr-0.5 h-14 min-w-[52px] shrink-0 rounded-[9px] px-1 text-14 font-medium">
            Today
          </button>
        )}
        <MobileDayStrip className="min-w-0 flex-1" date={date} onSelect={onSelect} />
      </div>
    </>
  );
}
