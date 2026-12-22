// admin-ui-standard: v1
import { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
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

export default function PhoneScheduleDay({ date, onSelect, onShiftDay, viewSwitch, onAppointment, children }) {
  const [panel, setPanel] = useState(null);
  const toggle = (key) => setPanel((current) => current === key ? null : key);
  return (
    <div className="admin-phone-days">
      <div className="phone-day-tools">
        <button type="button" title="Previous" aria-label="Previous day" onClick={() => onShiftDay(-1)}>
          <ChevronLeft size={20} aria-hidden />
        </button>
        <span className="u-nums text-center font-medium" aria-live="polite">
          <span className="min-[360px]:inline hidden">{formatETDateOnly(date, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
          <span className="min-[360px]:hidden">{formatETDateOnly(date, { month: 'numeric', day: 'numeric' })}<br />{date.slice(0, 4)}</span>
        </span>
        <button type="button" title="Next" aria-label="Next day" onClick={() => onShiftDay(1)}>
          <ChevronRight size={20} aria-hidden />
        </button>
        {date !== etDateString() && <button type="button" onClick={() => onSelect(etDateString())}>Today</button>}
        <button type="button" aria-label="Search appointments" aria-expanded={panel === 'search'} onClick={() => toggle('search')}>
          <WavesFace />
        </button>
      </div>
      {panel === 'search' && <ScheduleClientSearch autoFocus className="my-2" onSelect={(visit) => {
        setPanel(null);
        onAppointment(visit);
      }} />}
      <div className="my-2 flex gap-2 empty:hidden [&>button]:flex-1">{children}</div>
      {viewSwitch}
      <MobileDayStrip date={date} compact onSelect={onSelect} />
    </div>
  );
}
