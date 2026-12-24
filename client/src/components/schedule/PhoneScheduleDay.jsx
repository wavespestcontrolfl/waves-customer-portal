// admin-ui-standard: v1
import { useState } from 'react';
import { CalendarDays } from 'lucide-react';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
import { WavesFace } from '../WavesIcons';
import { cn } from '../ui';
import MobileDayStrip from './MobileDayStrip';
import ScheduleClientSearch from './ScheduleClientSearch';
import './phoneSchedule.css';

const PHONE_VIEWS = [
  { id: 'day', label: 'Day' },
  { id: 'week', label: 'Week' },
  { id: 'month', label: 'Month' },
  { id: 'list', label: 'List' },
];

export const isPhoneView = (mode) => PHONE_VIEWS.some((view) => view.id === mode);

export function PhoneViewSwitch({ viewMode, onViewModeChange }) {
  return (
    <div role="group" aria-label="Schedule view" className="my-2 flex gap-1.5">
      {PHONE_VIEWS.map((view) => (
        <button type="button" key={view.id} aria-pressed={viewMode === view.id} onClick={() => onViewModeChange(view.id)}
          className={cn(
            'inline-flex h-11 flex-1 items-center justify-center rounded-sm border-hairline border-solid px-2 text-14 font-medium transition-colors u-focus-ring',
            viewMode === view.id ? 'waves-pill-selected' : 'waves-seg-btn',
          )}>
          {view.label}
        </button>
      ))}
    </div>
  );
}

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

export default function PhoneScheduleDay({ date, onSelect, viewSwitch, onAppointment, children }) {
  const [searching, setSearching] = useState(false);
  const tools = (
    <div className="phone-day-tools">
      {date !== etDateString() && <button type="button" onClick={() => onSelect(etDateString())}>Today</button>}
      <button type="button" aria-label="Search appointments" aria-expanded={searching} onClick={() => setSearching(!searching)}>
        <WavesFace />
      </button>
    </div>
  );
  return (
    <div className="admin-phone-days">
      <div className="my-2 flex gap-2 empty:hidden [&>button]:flex-1">{children}</div>
      {viewSwitch}
      <MobileDayStrip date={date} tools={tools} onSelect={onSelect} />
      {searching && <ScheduleClientSearch autoFocus className="my-2" onSelect={(visit) => {
        setSearching(false);
        onAppointment(visit);
      }} />}
    </div>
  );
}
