import { ChevronDown, Clock } from 'lucide-react';
import useLockedConfirm from '../../hooks/useLockedConfirm';
import { formatETTime } from '../../lib/timezone';
import { currentStopOf, groupServicesIntoStops } from '../../pages/tech/routeStops';
import { MyHoursWeek, useMyHours } from './TechMyHoursCard';
import { LegacyActiveTimers, clockSteps, hoursLabel, useTimeClock } from './TechTimeTrackingCard';

const PUNCH = {
  in: { key: 'Clock in', path: '/clock-in', label: 'Start', busyLabel: 'Starting…' },
  out: { key: 'Clock out', path: '/clock-out', label: 'End', busyLabel: 'Ending…' },
};

function lineText({ clockedIn, onBreak, shiftStart, todaySummary }) {
  if (onBreak) return 'On break';
  if (clockedIn) return shiftStart ? `Since ${formatETTime(new Date(shiftStart))}` : 'On the clock';
  return todaySummary?.shiftMinutes > 0 ? 'Clocked out' : 'Off the clock';
}

function PunchButton({ step, busy, punch }) {
  if (!step) return null;
  const { key, label, busyLabel } = PUNCH[step];
  return (
    <button type="button" aria-label={`${label} shift`} className={`tf-button${step === 'in' ? ' tf-primary' : ''}`} disabled={Boolean(busy)} onClick={() => punch(step)}>
      {busy === key ? busyLabel : label}
    </button>
  );
}

// `services` is today's route: undefined until it is read, then a list (empty when it could not be read, so the clock
// still works). What GPS does for this person depends on it, so no button shows before it is known.
function stepsFor(status, services) {
  if (!services) return { nextStop: null, note: null, action: null, byHand: null };
  const nextStop = currentStopOf(groupServicesIntoStops(services))?.primary || null;
  return { nextStop, ...clockSteps(status, nextStop, services.some((s) => s.status === 'completed')) };
}

function ClockFeedback({ feedback }) {
  if (!feedback) return null;
  return <p role={feedback.isError ? 'alert' : 'status'} className={`tf-alert${feedback.isError ? ' tf-error' : ''}`}>{feedback.text}</p>;
}

function ClockHours({ hours, note, children }) {
  return (
    <section className="tf-card tf-clock-hours" aria-label="My hours">
      {note && <p className="tf-muted">{note}</p>}
      <MyHoursWeek {...hours} />
      {children}
    </section>
  );
}

// The time clock as one line above the technician's route on Schedule (owner 2026-12-24). It opens to My hours. The
// rules and the punch are those of the card on Today (TechTimeTrackingCard).
export default function ClockLine({ services }) {
  const { status, loading, busy, feedback, act, load } = useTimeClock();
  const hours = useMyHours();
  const [, confirmDialog, confirm] = useLockedConfirm();
  if (!status) {
    if (loading) return <div className="tf-notice-line tf-clock-line" role="status"><Clock aria-hidden="true" /><span>Time clock</span></div>;
    return (
      <section aria-label="Time clock">
        <div className="tf-notice-line tf-clock-line"><Clock aria-hidden="true" /><span>Time clock</span><button type="button" className="tf-button" onClick={load}>Retry</button></div>
        <ClockFeedback feedback={feedback} />
      </section>
    );
  }
  const { nextStop, note, action, byHand } = stepsFor(status, services);
  const minutes = status.todaySummary?.shiftMinutes;
  // It sits by the route, and pay comes from it: a stray tap must not end the day.
  const punch = async (step) => {
    if (step === 'out' && !(await confirm('End your day?', { confirmLabel: 'End' }))) return;
    await act(PUNCH[step].key, PUNCH[step].path, { location: true });
  };
  return (
    <section aria-label="Time clock">
      <div className="tf-notice-line tf-clock-line">
        <button type="button" className="tf-clock-open" aria-expanded={hours.open} onClick={hours.toggle}>
          <Clock aria-hidden="true" />
          <span>{lineText(status)}</span>
          {minutes > 0 && <span className="tf-score-reviews">{hoursLabel(minutes)}</span>}
          <ChevronDown aria-hidden="true" />
        </button>
        <PunchButton step={action} busy={busy} punch={punch} />
      </div>
      <LegacyActiveTimers clockedIn={status.clockedIn === true} onBreak={status.onBreak === true} currentJob={status.currentJob || null}
        nextStop={nextStop} disabled={Boolean(busy)} act={act} />
      <ClockFeedback feedback={feedback} />
      {hours.open && (
        <ClockHours hours={hours} note={action ? null : note}>
          {byHand && (
            <div className="tf-by-hand">
              <p className="tf-muted">Did GPS miss work time, such as a shop or supplier stop? Use the clock by hand.</p>
              <div className="tf-actions"><PunchButton step={byHand} busy={busy} punch={punch} /></div>
            </div>
          )}
        </ClockHours>
      )}
      {confirmDialog}
    </section>
  );
}
