import { useState } from 'react';
import { ChevronLeft, ChevronRight, MoreHorizontal, Search } from 'lucide-react';
import { etDateString, formatETDateOnly } from '../../lib/timezone';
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
          <Search size={19} aria-hidden />
        </button>
        <button type="button" aria-label="Day tools" aria-expanded={panel === 'tools'} onClick={() => toggle('tools')}>
          <MoreHorizontal size={20} aria-hidden />
        </button>
      </div>
      {panel === 'search' && <ScheduleClientSearch autoFocus placeholder="Search by client name…" className="my-2" onSelect={(visit) => {
        setPanel(null);
        onAppointment(visit);
      }} />}
      {panel === 'tools' && <div className="my-2 u-mobile-slider flex items-center md:flex-wrap md:justify-end gap-2 [&_button]:min-h-11">{children}</div>}
      <MobileDayStrip date={date} compact onSelect={onSelect} />
    </div>
  );
}
