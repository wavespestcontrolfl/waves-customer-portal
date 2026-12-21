import { useCallback, useEffect, useRef, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { holdReloadWhileSending } from '../../lib/reloadHolds';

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

async function request(path, options = {}) {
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

// The card draws in the admin look of the Today page (field workspace):
// neutral surfaces, monochrome secondary buttons, red only for an error.
const P = {
  card: 'var(--surface-primary, #ffffff)', border: 'var(--border-default, #e7e5e4)', text: 'var(--text-primary, #1c1917)',
  muted: 'var(--text-secondary, #57534e)', green: 'var(--text-primary, #1c1917)',
  amber: '#854D0E', red: '#A32D2D',
};

function actionStyle(disabled) {
  return {
    flex: 1,
    minHeight: 44,
    padding: '6px 12px',
    borderRadius: 4,
    border: '0.5px solid var(--border-strong, #d6d3d1)',
    background: 'transparent',
    color: disabled ? 'var(--text-quaternary, #a8a29e)' : P.text,
    // The live admin action style (ui-workspace .ui-action): 14px, sentence
    // case — the 14px readability floor on a tech's phone (Codex #5786).
    fontSize: 14,
    fontWeight: 500,
    cursor: disabled ? 'not-allowed' : 'pointer',
  };
}

const SECTION_STYLE = { background: P.card, border: `0.5px solid ${P.border}`, borderRadius: 6, padding: '12px 14px', marginBottom: 12 };
const TITLE_STYLE = { color: P.text, fontSize: 14, fontWeight: 500 };

function customerLabel(service) {
  return service?.customerName || service?.customer_name || 'next stop';
}

function statusSubtitle(clockedIn, onBreak, currentJob) {
  if (!clockedIn) return 'Clocked out';
  if (onBreak) return 'Clocked in · on break';
  return currentJob ? 'Clocked in · job running' : 'Clocked in';
}

function gpsClockGuidance(status) {
  if (!status?.truckClockInActive) return null;
  if (status.truckClockOutActive) {
    return 'Truck GPS handles normal route shifts. Use this for ride-alongs, shop/supplier starts, or extra work.';
  }
  return 'Truck GPS clocks you in at your first stop. Tap Clock out when your day ends, or Clock in for ride-alongs and shop starts.';
}

function primaryClockAction(clockedIn) {
  return clockedIn
    ? { key: 'Clock out', path: '/clock-out', busyLabel: 'Clocking out…', label: 'Clock out' }
    : { key: 'Clock in', path: '/clock-in', busyLabel: 'Clocking in…', label: 'Clock in' };
}

function LegacyActiveTimers({ clockedIn, onBreak, currentJob, nextStop, disabled, style, act }) {
  const nextStopIsCurrent = Boolean(currentJob && nextStop && String(currentJob.jobId) === String(nextStop.id));
  const showEndJob = clockedIn && !onBreak && Boolean(currentJob);
  return (
    <>
      {clockedIn && onBreak && (
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button type="button" disabled={disabled} onClick={() => act('Break ended', '/end-break')} style={style}>
            End break
          </button>
        </div>
      )}
      {showEndJob && (
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <button type="button" disabled={disabled} onClick={() => act('Job ended', '/end-job', { location: true })} style={style}>
            End {nextStopIsCurrent ? customerLabel(nextStop) : 'current job'}
          </button>
        </div>
      )}
      {currentJob && !nextStopIsCurrent && (
        <div style={{ color: P.amber, fontSize: 14, marginTop: 8 }}>
          A different job timer is running. End it before closing out.
        </div>
      )}
    </>
  );
}

function ClockCardBody({ status, nextStop, busy, feedback, act }) {
  const clockedIn = status.clockedIn === true;
  const currentJob = status.currentJob || null;
  const onBreak = status.onBreak === true;
  const jobCount = Number(status.todaySummary?.jobCount || 0);
  const gpsNote = gpsClockGuidance(status);
  const action = primaryClockAction(clockedIn);
  const disabled = Boolean(busy);
  const style = actionStyle(disabled);
  const subtitle = statusSubtitle(clockedIn, onBreak, currentJob);
  const shiftMinutes = Math.round(Number(status.todaySummary?.shiftMinutes || 0));

  return (
    <section style={SECTION_STYLE}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: gpsNote ? 6 : 10 }}>
        <div>
          <div style={TITLE_STYLE}>Time Clock</div>
          <div style={{ color: clockedIn ? P.green : P.muted, fontSize: 14, marginTop: 2 }}>{subtitle}</div>
        </div>
        <div style={{ color: P.muted, fontSize: 14, textAlign: 'right' }}>
          {shiftMinutes} shift min
          {jobCount > 0 && <><br />{jobCount} jobs</>}
        </div>
      </div>

      {gpsNote && (
        <div style={{ color: P.muted, fontSize: 14, lineHeight: 1.4, marginBottom: 10 }}>
          {gpsNote}
        </div>
      )}

      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" disabled={disabled} onClick={() => act(action.key, action.path, { location: true })} style={style}>
          {busy === action.key ? action.busyLabel : action.label}
        </button>
      </div>

      <LegacyActiveTimers
        clockedIn={clockedIn}
        onBreak={onBreak}
        currentJob={currentJob}
        nextStop={nextStop}
        disabled={disabled}
        style={style}
        act={act}
      />
      {feedback && (
        <div role={feedback.isError ? 'alert' : 'status'} style={{ color: feedback.isError ? P.red : P.green, fontSize: 14, marginTop: 8 }}>
          {feedback.text}
        </div>
      )}
    </section>
  );
}

export default function TechTimeTrackingCard({ nextStop }) {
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
      const next = await request('/status');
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
    // Window focus: the clock is a long-lived card on the Today page.
    window.addEventListener('focus', load);
    return () => {
      window.removeEventListener('focus', load);
    };
  }, [load]);

  const sendPunch = async (key, path, { location = false } = {}) => {
    if (busy) return;
    setBusy(key);
    setFeedback(null);
    try {
      const body = location ? await currentPosition() : {};
      await request(path, { method: 'POST', body: JSON.stringify(body) });
      setFeedback({ text: `${key} recorded`, isError: false });
      await load();
      window.dispatchEvent(new CustomEvent('waves:time-clock-changed'));
    } catch (error) {
      setFeedback({ text: error.message, isError: true });
    } finally {
      setBusy('');
    }
  };

  // A punch with the location waits up to 7 s for it before its request
  // starts, so no save is open yet: each punch holds an out-of-date tab's
  // reload until it settles, at any page move (lib/reloadHolds.js).
  const act = (...args) => holdReloadWhileSending('time-clock', () => sendPunch(...args));

  if (loading) {
    return (
      <section style={SECTION_STYLE}>
        <div style={TITLE_STYLE}>Time Clock</div>
        <div role="status" style={{ color: P.muted, fontSize: 14, marginTop: 4 }}>Loading time clock…</div>
      </section>
    );
  }
  if (!status) {
    return (
      <section style={SECTION_STYLE}>
        <div style={TITLE_STYLE}>Time Clock</div>
        <div role="alert" style={{ color: P.red, fontSize: 14, marginTop: 8 }}>
          {feedback?.text || 'Time clock status is unavailable.'}
        </div>
        <button type="button" onClick={load} style={{ ...actionStyle(false), marginTop: 10, width: '100%' }}>
          Retry
        </button>
      </section>
    );
  }
  return <ClockCardBody status={status} nextStop={nextStop} busy={busy} feedback={feedback} act={act} />;
}
