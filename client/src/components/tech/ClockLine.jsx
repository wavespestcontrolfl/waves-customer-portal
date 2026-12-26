// admin-ui-standard: v1
import { ChevronRight, Clock } from 'lucide-react';
import { useAdminDialogs } from '../../hooks/useAdminDialogs';
import { useOfflineStatus } from '../../lib/adminOfflineCore';
import { formatETTime } from '../../lib/timezone';
import { currentStopOf, groupServicesIntoStops } from '../../pages/tech/routeStops';
import { InfoSheet } from '../protocols/SheetRows';
import { ActionFeedback, Button, Card } from '../ui';
import { MyHoursWeek, hoursLabel, useMyHours } from './TechMyHoursCard';
import { LegacyActiveTimers, clockSteps, useTimeClock } from './TechTimeTrackingCard';

const PUNCH = {
  in: { key: 'Clock in', path: '/clock-in', label: 'Start' },
  out: { key: 'Clock out', path: '/clock-out', label: 'End' },
};
const ROW = 'flex min-h-12 items-center gap-3 px-4 py-2 text-16 font-medium text-zinc-900';

function lineText({ clockedIn, onBreak, shiftStart, todaySummary }) {
  if (onBreak) return ['On break'];
  if (clockedIn) return [shiftStart ? `Since ${formatETTime(new Date(shiftStart))}` : 'On the clock'];
  return todaySummary?.shiftMinutes > 0 ? ['Clocked out', hoursLabel(todaySummary.shiftMinutes)] : ['Off the clock'];
}

function PunchButton({ step, busy, punch }) {
  const { key, label } = PUNCH[step];
  return <Button className="shrink-0" aria-label={`${label} shift`} loading={busy === key} disabled={Boolean(busy)} onClick={() => punch(step)}>{label}</Button>;
}

// `services` is today's route: undefined until it is read, then a list (empty when it could not be read, so the clock
// still works). What GPS does for this person depends on it, so no button shows before it is known.
function stepsFor(status, services) {
  if (!services) return { nextStop: null, note: null, action: null, byHand: null };
  const nextStop = currentStopOf(groupServicesIntoStops(services))?.primary || null;
  return { nextStop, ...clockSteps(status, nextStop, services.some((s) => s.status === 'completed')) };
}

// The clock before it is known, and when it could not be read. With no signal it stays away: a punch cannot be saved
// then, and Schedule says so once.
function UnknownRow({ loading, offline, load }) {
  if (offline) return null;
  return (
    <div className={ROW} role={loading ? 'status' : undefined}>
      <Clock size={18} aria-hidden="true" className="shrink-0" />
      <span className="flex-1">Time clock</span>
      {!loading && <Button className="shrink-0" onClick={load}>Retry</Button>}
    </div>
  );
}

function ClockRow({ status, onOpen, children }) {
  const [name, note] = lineText(status);
  // Safari does not focus a tapped button, and the pop-up gives focus back on closing.
  const open = (event) => { event.currentTarget.focus({ preventScroll: true }); onOpen(); };
  return (
    <div className={ROW}>
      <button type="button" aria-haspopup="dialog" onClick={open}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 border-0 bg-transparent p-0 text-left text-16 font-medium text-zinc-900 u-focus-ring">
        <Clock size={18} aria-hidden="true" className="shrink-0" />
        <span className="min-w-0 flex-1 break-words u-nums">{name}{note && <span className="block text-14 font-normal text-ink-secondary">{note}</span>}</span>
        {!children && <ChevronRight size={18} aria-hidden="true" className="shrink-0 text-ink-secondary" />}
      </button>
      {children}
    </div>
  );
}

// A break, or the timer of one job, that older versions of the app started.
function LegacyTimers({ status, ...rest }) {
  if (!status?.onBreak && !status?.currentJob) return null;
  return (
    <div className="tech-field px-4 pb-3" style={{ background: 'transparent' }}>
      <LegacyActiveTimers clockedIn={status.clockedIn === true} onBreak={status.onBreak === true} currentJob={status.currentJob || null} {...rest} />
    </div>
  );
}

// The technician's own week, and the clock by hand for a shift that GPS keeps.
function HoursSheet({ hours, note, byHand, failed }) {
  return (
    <InfoSheet title="My hours" onClose={hours.toggle}>
      {note && <p className="m-0">{note}</p>}
      <MyHoursWeek {...hours} />
      {byHand && (
        <div className="space-y-3">
          <p className="m-0">Did GPS miss work time, such as a shop or supplier stop? Use the clock by hand.</p>
          {byHand}
        </div>
      )}
      {failed}
    </InfoSheet>
  );
}

// The time clock as the first row of the card above the technician's route on Schedule (owner 2026-12-24); `children` are the
// rows under it. It opens My hours. The rules and the punch are those of the card on Today (TechTimeTrackingCard).
export default function ClockLine({ services, children }) {
  const { status, loading, busy, feedback, act, load } = useTimeClock();
  const hours = useMyHours();
  const offline = useOfflineStatus();
  const { ask, dialog } = useAdminDialogs();
  const { nextStop, note, action, byHand } = status ? stepsFor(status, services) : {};
  // It sits by the route, and pay comes from it: a stray tap must not end the day.
  const punch = async (step) => {
    if (step === 'out' && !(await ask('End your day?', { confirmLabel: 'End' }))) return;
    await act(PUNCH[step].key, PUNCH[step].path, { location: true });
    if (hours.open) hours.retry();
  };
  const button = (step) => step && <PunchButton step={step} busy={busy} punch={punch} />;
  // A punch that worked shows in the row itself. One that failed says so by the button that was tapped.
  const failed = feedback?.isError && (status || !offline) && <ActionFeedback error className={hours.open ? undefined : 'px-4 pb-3'}>{feedback.text}</ActionFeedback>;
  return (
    <section aria-label="Time clock">
      <Card className="overflow-hidden empty:hidden">
        {status ? <ClockRow status={status} onOpen={hours.toggle}>{button(action)}</ClockRow> : <UnknownRow loading={loading} offline={offline} load={load} />}
        <LegacyTimers status={status} nextStop={nextStop} disabled={Boolean(busy)} act={act} />
        {!hours.open && failed}
        {children}
      </Card>
      {hours.open && <HoursSheet hours={hours} note={action ? null : note} byHand={button(byHand)} failed={failed} />}
      {dialog}
    </section>
  );
}
