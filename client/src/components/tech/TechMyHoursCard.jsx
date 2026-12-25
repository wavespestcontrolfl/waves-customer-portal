// admin-ui-standard: v1
// My hours (owner 2026-11-04, D5 A): the technician's own week, this week and past weeks. No pay, rates or revenue come from the
// route. Nothing is read until it is opened.
import { useCallback, useRef, useState } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { etDateString, formatETDateOnly, formatETTime } from '../../lib/timezone';
import { InfoSheet, OpenRow, RowCard } from '../protocols/SheetRows';
import { ActionFeedback, Button, UiSurface } from '../ui';

const API = import.meta.env.VITE_API_URL || '';

async function request(path) {
  const response = await fetch(`${API}/api/tech/timetracking${path}`, {
    headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Hours unavailable (${response.status})`);
  return data;
}

export function hoursLabel(minutes) {
  const total = Math.round(Number(minutes) || 0);
  return total >= 60 ? `${Math.floor(total / 60)} h ${total % 60} m` : `${total} m`;
}

const ENTRY = { shift: 'Shift', job: 'Job', break: 'Break', drive: 'Drive', admin_time: 'Admin time' };
const jobsLabel = (count) => `${count} ${count === 1 ? 'job' : 'jobs'}`;
const shortDay = (day, more) => formatETDateOnly(day, { month: 'short', day: 'numeric', ...more });
const dayName = (day) => shortDay(day, { weekday: 'short' });
const dayOf = (entry) => etDateString(new Date(entry.clockIn));

export function useMyHours() {
  const [open, setOpen] = useState(false);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const latest = useRef(0);
  const requestedWeekRef = useRef(undefined);

  const load = useCallback(async (weekStart) => {
    requestedWeekRef.current = weekStart;
    const mine = latest.current + 1;
    latest.current = mine;
    setLoading(true);
    setError('');
    try {
      const next = await request(`/my-hours${weekStart ? `?weekStart=${encodeURIComponent(weekStart)}` : ''}`);
      if (latest.current === mine) setData(next);
    } catch (err) {
      if (latest.current === mine) setError(err.message);
    } finally {
      if (latest.current === mine) setLoading(false);
    }
  }, []);

  const toggle = () => {
    // Every opening reads the shown week again: a shift closed on the time clock since the last look must appear.
    if (!open) load(data?.weekStart);
    setOpen(!open);
  };

  return { open, toggle, data, loading, error, load, retry: () => load(requestedWeekRef.current) };
}

// What the week adds up to. What is zero is left out, but not the two that pay goes by.
function totalsOf({ totals, week }) {
  return [
    ['On shift', totals.shiftMinutes],
    totals.jobCount > 0 && [jobsLabel(totals.jobCount), totals.jobMinutes],
    totals.driveMinutes > 0 && ['Drive', totals.driveMinutes],
    totals.breakMinutes > 0 && ['Breaks', totals.breakMinutes],
    totals.unpaidMealMinutes > 0 && ['Unpaid lunch', totals.unpaidMealMinutes],
    week && ['Regular', week.regularMinutes],
    week && ['Overtime', week.overtimeMinutes],
  ].filter(Boolean);
}

function dayNote({ firstClockIn, lastClockOut, jobCount }) {
  const hours = firstClockIn && (lastClockOut ? `${formatETTime(firstClockIn)} to ${formatETTime(lastClockOut)}` : `From ${formatETTime(firstClockIn)}`);
  return [hours, jobCount > 0 && jobsLabel(jobCount)].filter(Boolean).join(', ');
}

function EntryRow({ entry }) {
  const from = `${formatETTime(entry.clockIn)} to ${entry.clockOut ? formatETTime(entry.clockOut) : 'now'}`;
  return (
    <OpenRow name={(entry.type === 'job' && entry.serviceType) || ENTRY[entry.type] || 'Entry'} note={entry.edited ? `${from}, edited by the office` : from}
      value={entry.minutes == null ? null : hoursLabel(entry.minutes)} />
  );
}

function Days({ data, onOpen }) {
  const listed = new Set(data.entries.map(dayOf));
  return (
    <RowCard>
      {data.days.map((day) => (
        <OpenRow key={day.date} name={dayName(day.date)} note={dayNote(day)} value={hoursLabel(day.shiftMinutes)}
          onOpen={listed.has(day.date) ? () => onOpen(day.date) : undefined} />
      ))}
    </RowCard>
  );
}

// An approved week keeps its hours, also when its days no longer add up to them.
function Week({ data, onOpen }) {
  const anyDay = data.days.length > 0;
  if (!anyDay && !(data.week?.shiftMinutes > 0)) return <p className="m-0 text-ink-secondary">No hours this week.</p>;
  return (
    <>
      <RowCard>{totalsOf(data).map(([name, minutes]) => <OpenRow key={name} name={name} value={hoursLabel(minutes)} />)}</RowCard>
      {anyDay && <Days data={data} onOpen={onOpen} />}
      {data.entriesTruncated && <p className="m-0">Only the first entries of this week are listed.</p>}
    </>
  );
}

// One week of the technician's hours, with the weeks before it. A day opens what it is made of.
export function MyHoursWeek({ data, loading, error, load, retry }) {
  const [day, setDay] = useState(null);
  const entries = data?.entries.filter((entry) => dayOf(entry) === day) || [];
  return (
    <>
      {error && <ActionFeedback error onRetry={retry}>{error}</ActionFeedback>}
      {!data && loading && <ActionFeedback>Loading</ActionFeedback>}
      {data && (
        <div className="flex items-center justify-between gap-1">
          <Button variant="ghost" aria-label="Previous week" disabled={loading} onClick={() => load(data.prevWeekStart)}><ChevronLeft aria-hidden="true" size={18} /></Button>
          <span className="font-medium u-nums">{shortDay(data.weekStart)} to {shortDay(data.weekEnd)}</span>
          <Button variant="ghost" aria-label="Next week" disabled={loading || !data.nextWeekStart} onClick={() => load(data.nextWeekStart)}><ChevronRight aria-hidden="true" size={18} /></Button>
        </div>
      )}
      {data && <Week data={data} onOpen={setDay} />}
      {entries.length > 0 && (
        <InfoSheet title={dayName(day)} onClose={() => setDay(null)}>
          <RowCard>{entries.map((entry) => <EntryRow key={entry.id} entry={entry} />)}</RowCard>
        </InfoSheet>
      )}
    </>
  );
}

// On Today it opens under its own button.
export default function TechMyHoursCard({ children }) {
  const hours = useMyHours();
  const { open, toggle } = hours;
  return (
    <section aria-label="My hours">
      <div className="tf-card">
        <button type="button" onClick={toggle} aria-expanded={open} className="tf-tool" style={{ minHeight: 52, padding: '8px 14px' }}>
          <span><strong>My hours</strong></span>
          <ChevronDown size={20} aria-hidden="true" style={open ? { transform: 'rotate(180deg)' } : undefined} />
        </button>
      </div>
      {open && (
        <div className="tf-existing">
          <UiSurface density="comfortable" className="space-y-5 pb-3 text-16 text-zinc-900">
            <MyHoursWeek {...hours} />
            {children}
          </UiSurface>
        </div>
      )}
    </section>
  );
}
