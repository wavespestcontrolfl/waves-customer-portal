// admin-ui-standard: v1
import { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
import { WavesFace } from '../WavesIcons';
import MobileDayStrip from './MobileDayStrip';
import ScheduleClientSearch from './ScheduleClientSearch';
import './phoneSchedule.css';

export default function PhoneScheduleDay({ date, onSelect, onShiftDay, onWeek, onAppointment, children }) {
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
        <button type="button" onClick={onWeek}>Week</button>
        <button type="button" aria-label="Search appointments" aria-expanded={panel === 'search'} onClick={() => toggle('search')}>
          <WavesFace />
        </button>
      </div>
      {panel === 'search' && <ScheduleClientSearch autoFocus className="my-2" onSelect={(visit) => {
        setPanel(null);
        onAppointment(visit);
      }} />}
      <div className="my-2 flex gap-2 empty:hidden [&>button]:flex-1">{children}</div>
      <MobileDayStrip date={date} compact onSelect={onSelect} />
    </div>
  );
}
