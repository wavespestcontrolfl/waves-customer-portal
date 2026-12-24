import { useCallback, useEffect, useRef, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { holdReloadWhileSending } from '../../lib/reloadHolds';
import { formatETTime } from '../../lib/timezone';
import TechMyHoursCard from './TechMyHoursCard';

const API = import.meta.env.VITE_API_URL || '';

async function currentPosition() {
  if (!navigator.geolocation) return {};
  // Hard deadline beyond the geolocation option timeout: when the permission
  // prompt is left undecided the browser fires NEITHER callback, which left
  // `busy` stuck and every time-clock button disabled until a page refresh.
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(deadline);
      resolve(value);
    };
    const deadline = window.setTimeout(() => done({}), 7000);
    navigator.geolocation.getCurrentPosition(
      (pos) => done({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      () => done({}),
      { enableHighAccuracy: false, timeout: 5000, maximumAge: 120000 },
    );
  });
}

export async function timeClockRequest(path, options = {}) {
  const response = await fetch(`${API}/api/tech/timetracking${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${getAdminAuthToken()}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Time tracking failed (${response.status})`);
  return data;
}

// One punch, from this card or from a clock alert (TechNoticeCards). The location can take up to 7 s before the request
// starts, so no save is open yet: the punch holds an out-of-date tab's reload until it settles (lib/reloadHolds.js).
export function punchClock(path, { location = false, after = null } = {}) {
  return holdReloadWhileSending('time-clock', async () => {
    const body = location ? await currentPosition() : {};
    await timeClockRequest(path, { method: 'POST', body: JSON.stringify(body) });
    await after?.();
    window.dispatchEvent(new CustomEvent('waves:time-clock-changed'));
  });
}

function customerLabel(service) {
  return service?.customerName || service?.customer_name || 'next stop';
}

export function hoursLabel(minutes) {
  const total = Math.round(Number(minutes) || 0);
  return total >= 60 ? `${Math.floor(total / 60)} h ${total % 60} m` : `${total} m`;
}

function shiftLine({ clockedIn, onBreak, shiftStart, todaySummary }, nextStop) {
  if (onBreak) return 'On break';
  if (clockedIn) return shiftStart ? `On shift since ${formatETTime(new Date(shiftStart))}` : 'On shift';
  if (!(Number(todaySummary?.shiftMinutes) > 0)) return 'Not on shift yet';
  return nextStop ? 'Clocked out' : 'Shift ended';
}

// The truck's GPS sets the shift for a technician whose own truck is linked. `action`
// is a step GPS cannot do for this person. `byHand` is the backup inside My hours, for
// work GPS cannot see: a shop or supplier stop, or a tracker fault.
export function clockSteps({ clockedIn, truckTracksMe, truckClockOutActive, todaySummary }, nextStop, visitDone) {
  // GPS closes a shift only after a completed visit (truck-end-apply), so a shop or supplier day keeps the button.
  if (clockedIn && truckTracksMe && truckClockOutActive && (nextStop || visitDone)) return { note: 'Truck GPS ends it after your last stop.', action: null, byHand: 'out' };
  if (clockedIn) return { note: 'Clock out when your work day is done.', action: 'out', byHand: null };
  const ended = Number(todaySummary?.shiftMinutes) > 0;
  // GPS starts one shift a day, so a stop left after clock-out takes a tap.
  if (ended && nextStop) return { note: 'Clock in again before your next stop.', action: 'in', byHand: null };
  if (!truckTracksMe) return { note: ended ? 'Clock in again if you go back to work.' : 'No truck GPS yet. Clock in when you start work.', action: 'in', byHand: null };
  // At the first stop with no shift: a tracker fault. A tap that comes before the GPS start is
  // saved is safe: truck-start-apply moves it back to the arrival.
  if (nextStop?.status === 'on_site') return { note: 'You are at your stop. Tap Clock in.', action: 'in', byHand: null };
  return { note: ended ? null : 'Truck GPS starts your shift at your first stop. Shop or supplier first? Clock in under My hours.', action: null, byHand: 'in' };
}

const CLOCK_ACTIONS = {
  in: { key: 'Clock in', path: '/clock-in', busyLabel: 'Clocking in…' },
  out: { key: 'Clock out', path: '/clock-out', busyLabel: 'Clocking out…' },
};

function ClockButton({ step, busy, act, primary = false }) {
  const action = CLOCK_ACTIONS[step];
  return (
    <div className="tf-actions">
      <button type="button" className={`tf-button${primary ? ' tf-primary' : ''}`} disabled={Boolean(busy)} onClick={() => act(action.key, action.path, { location: true })}>
        {busy === action.key ? action.busyLabel : action.key}
      </button>
    </div>
  );
}

export function LegacyActiveTimers({ clockedIn, onBreak, currentJob, nextStop, disabled, act }) {
  const nextStopIsCurrent = Boolean(currentJob && nextStop && String(currentJob.jobId) === String(nextStop.id));
  const showEndJob = clockedIn && !onBreak && Boolean(currentJob);
  return (
    <>
      {clockedIn && onBreak && (
        <div className="tf-actions">
          <button type="button" disabled={disabled} className="tf-button" onClick={() => act('Break ended', '/end-break')}>
            End break
          </button>
        </div>
      )}
      {showEndJob && (
        <div className="tf-actions">
          <button type="button" disabled={disabled} className="tf-button" onClick={() => act('Job ended', '/end-job', { location: true })}>
            End {nextStopIsCurrent ? customerLabel(nextStop) : 'current job'}
          </button>
        </div>
      )}
      {currentJob && !nextStopIsCurrent && (
        <p className="tf-alert">A different job timer is running. End it before closing out.</p>
      )}
    </>
  );
}

function ClockCardBody({ status, nextStop, visitDone, busy, feedback, act }) {
  const { note, action } = clockSteps(status, nextStop, visitDone);
  const disabled = Boolean(busy);
  const minutes = status.todaySummary?.shiftMinutes;
  return (
    <section className="tf-card tf-card-main" aria-label="Your shift" data-first={action === 'in' && (nextStop || !(minutes > 0)) ? 'true' : undefined}>
      <div className="flex items-center justify-between gap-2">
        <div>
          <strong className="tf-shift-line">{shiftLine(status, nextStop)}</strong>
          {note && <p className="tf-muted">{note}</p>}
        </div>
        {minutes > 0 && <span className="tf-tag shrink-0">{hoursLabel(minutes)}</span>}
      </div>
      {action && <ClockButton step={action} busy={busy} act={act} primary />}
      <LegacyActiveTimers
        clockedIn={status.clockedIn === true} onBreak={status.onBreak === true} currentJob={status.currentJob || null}
        nextStop={nextStop} disabled={disabled} act={act}
      />
      {feedback && <p role={feedback.isError ? 'alert' : 'status'} className={`tf-alert${feedback.isError ? ' tf-error' : ''}`}>{feedback.text}</p>}
    </section>
  );
}

function ClockCard({ loading, status, load, feedback, ...body }) {
  if (loading) return <section className="tf-card tf-card-main"><p role="status" className="tf-muted">Loading your shift…</p></section>;
  if (status) return <ClockCardBody status={status} feedback={feedback} {...body} />;
  return (
    <section className="tf-card tf-card-main">
      <p role="alert" className="tf-alert tf-error">{feedback?.text || 'Your shift status is unavailable.'}</p>
      <div className="tf-actions"><button type="button" className="tf-button" onClick={load}>Retry</button></div>
    </section>
  );
}

// The shift as the server has it, and a punch. The card on Today and the line on Schedule (ClockLine) share it.
export function useTimeClock() {
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');
  const [feedback, setFeedback] = useState(null);

  // Only the newest status read may land: an older one arriving last would
  // put back the pre-change controls (Codex #5786 P2).
  const latest = useRef(0);
  const load = useCallback(async () => {
    const mine = latest.current + 1;
    latest.current = mine;
    try {
      const next = await timeClockRequest('/status');
      if (latest.current !== mine) return;
      setStatus(next);
      setFeedback((value) => (value?.isError ? null : value));
    } catch (error) {
      if (latest.current !== mine) return;
      setFeedback({ text: error.message, isError: true });
    } finally {
      if (latest.current === mine) setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    // Window focus: the clock is long-lived on Today and on Schedule.
    // A clock alert above the page can punch too, so its change is read here.
    window.addEventListener('focus', load);
    window.addEventListener('waves:time-clock-changed', load);
    return () => {
      window.removeEventListener('focus', load);
      window.removeEventListener('waves:time-clock-changed', load);
    };
  }, [load]);

  const act = async (key, path, { location = false } = {}) => {
    if (busy) return;
    setBusy(key);
    setFeedback(null);
    try {
      await punchClock(path, { location, after: () => { setFeedback({ text: `${key} recorded`, isError: false }); return load(); } });
    } catch (error) {
      setFeedback({ text: error.message, isError: true });
    } finally {
      setBusy('');
    }
  };

  return { status, loading, busy, feedback, act, load };
}

export default function TechTimeTrackingCard({ nextStop, visitDone = false }) {
  const { status, loading, busy, feedback, act, load } = useTimeClock();
  const byHand = status ? clockSteps(status, nextStop, visitDone).byHand : null;
  return (
    <>
      <ClockCard loading={loading} status={status} nextStop={nextStop} visitDone={visitDone} busy={busy} feedback={feedback} act={act} load={load} />
      <TechMyHoursCard>
        {byHand && (
          <div className="tf-by-hand">
            <p className="tf-muted">Did GPS miss work time, such as a shop or supplier stop? Use the clock by hand.</p>
            <ClockButton step={byHand} busy={busy} act={act} />
          </div>
        )}
      </TechMyHoursCard>
    </>
  );
}
