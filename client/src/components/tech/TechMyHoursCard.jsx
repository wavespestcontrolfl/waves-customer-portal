import { useCallback, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { etDateString, formatETDateOnly, formatETTime } from '../../lib/timezone';

const API = import.meta.env.VITE_API_URL || '';

async function request(path) {
  const response = await fetch(`${API}/api/tech/timetracking${path}`, {
    headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Hours unavailable (${response.status})`);
  return data;
}

// ---------------------------------------------------------------------------
// My hours (owner 2026-11-04, D5 A): the technician's own week, this week and
// past weeks, read from GET /api/tech/timetracking/my-hours. Daily hours, the
// week's totals and the entries. No pay, rates or revenue come from the route.
// The card reads nothing until it is opened.
// ---------------------------------------------------------------------------
function hoursLabel(minutes) {
  const total = Math.round(Number(minutes) || 0);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h > 0 ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}m`;
}

const ENTRY_LABEL = { shift: 'Shift', job: 'Job', break: 'Break', drive: 'Drive', admin_time: 'Admin time' };

function weekLabel(weekStart, weekEnd) {
  const opts = { month: 'short', day: 'numeric' };
  return `${formatETDateOnly(weekStart, opts)} to ${formatETDateOnly(weekEnd, opts)}`;
}

function entryLine(entry) {
  const start = formatETTime(entry.clockIn);
  const end = entry.clockOut ? formatETTime(entry.clockOut) : 'now';
  const label = ENTRY_LABEL[entry.type] || 'Entry';
  const detail = entry.serviceType && entry.type === 'job' ? ` · ${entry.serviceType}` : '';
  const minutes = entry.minutes == null ? '' : ` · ${hoursLabel(entry.minutes)}`;
  const edited = entry.edited ? ' · edited by the office' : '';
  return `${label}${detail}: ${start} to ${end}${minutes}${edited}`;
}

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

// One week of the technician's hours, with the weeks before it.
export function MyHoursWeek({ data, loading, error, load, retry }) {
  const entriesOn = (date) => (data.entries || []).filter((entry) => etDateString(new Date(entry.clockIn)) === date);

  return (
    <>
      {error && (
        <div role="alert" className="tf-alert tf-error">
          <span>{error}</span>
          <button type="button" disabled={loading} onClick={retry} className="tf-button">Retry</button>
        </div>
      )}
      {loading && !data && <div role="status" className="tf-muted">Loading hours…</div>}
      {data && (
        <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
            <button type="button" disabled={loading} onClick={() => load(data.prevWeekStart)} className="tf-button tf-ghost">Earlier</button>
            <div style={{ flex: 1, textAlign: 'center', fontWeight: 600 }}>{weekLabel(data.weekStart, data.weekEnd)}</div>
            <button type="button" disabled={loading || !data.nextWeekStart} onClick={() => load(data.nextWeekStart)} className="tf-button tf-ghost">Later</button>
          </div>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>
            Week total: {hoursLabel(data.totals.shiftMinutes)} on shift · {data.totals.jobCount} jobs
          </div>
          <div className="tf-muted" style={{ marginBottom: 8 }}>
            Jobs {hoursLabel(data.totals.jobMinutes)} · Drive {hoursLabel(data.totals.driveMinutes)} · Breaks {hoursLabel(data.totals.breakMinutes)}
            {data.totals.unpaidMealMinutes > 0 ? ` · Unpaid lunch ${hoursLabel(data.totals.unpaidMealMinutes)}` : ''}
            {data.week ? ` · Regular ${hoursLabel(data.week.regularMinutes)} · Overtime ${hoursLabel(data.week.overtimeMinutes)}` : ''}
          </div>
          {data.days.length === 0 && <div className="tf-muted">No hours recorded this week.</div>}
          {data.days.map((day) => (
            <details key={day.date} style={{ borderTop: '1px solid var(--tf-line)', padding: '10px 0' }}>
              <summary style={{ cursor: 'pointer' }}>
                {formatETDateOnly(day.date, { weekday: 'short', month: 'short', day: 'numeric' })}: {hoursLabel(day.shiftMinutes)} · {day.jobCount} jobs
                {day.firstClockIn ? ` · ${formatETTime(day.firstClockIn)}${day.lastClockOut ? ` to ${formatETTime(day.lastClockOut)}` : ''}` : ''}
              </summary>
              <ul className="tf-muted" style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {entriesOn(day.date).map((entry) => <li key={entry.id}>{entryLine(entry)}</li>)}
                {entriesOn(day.date).length === 0 && <li>No entries.</li>}
              </ul>
            </details>
          ))}
          {data.entriesTruncated && <div className="tf-muted" style={{ marginTop: 8 }}>Only the first entries of this week are listed.</div>}
        </>
      )}
    </>
  );
}

export default function TechMyHoursCard({ children }) {
  const hours = useMyHours();
  const { open, toggle } = hours;
  return (
    <section className="tf-card" aria-label="My hours">
      <button type="button" onClick={toggle} aria-expanded={open} className="tf-tool" style={{ minHeight: 52, padding: '8px 14px' }}>
        <span><strong>My hours</strong></span>
        <ChevronDown size={20} aria-hidden="true" style={open ? { transform: 'rotate(180deg)' } : undefined} />
      </button>
      {open && (
        <div style={{ padding: '0 14px 14px' }}>
          <MyHoursWeek {...hours} />
          {children}
        </div>
      )}
    </section>
  );
}
