// admin-ui-standard: v1
// The drive into a stop, drawn between its card and the one before (owner
// 2026-10-05): "59 min drive from <previous stop>". The server stamps each
// leg on one card only (driveInShown) and names the stop it comes from, so
// the line stays right when techs' stops interleave. Absent fields (week
// view, older payload) and a leg without coordinates render nothing, never
// "0 min".
//
// When the tech would land past the customer's 2-hour arrival window
// (driveLateMin) it becomes a gauge (owner 2026-12-22, look "G"): the window
// in blue, the time past it in Waves yellow, a car at the end, and Message.
import { useState } from 'react';
import { Car } from 'lucide-react';
import { Button } from '../ui';
import SegmentBar, { SEGMENTS } from './SegmentBar';
import { customerMessageHref } from './customerMessageHref';
import { formatTimeWindow } from './timeWindow';

// Visits that can no longer run late: on the way, being worked, or done.
const ON_THE_WAY = new Set(['en_route', 'on_site', 'in_progress', 'completed']);

// "15 min" under an hour, else "2h 36m" (the day total's style).
function lateLabel(min) {
  const total = Math.round(min);
  if (total < 60) return `${total} min`;
  const h = Math.floor(total / 60);
  return total % 60 ? `${h}h ${total % 60}m` : `${h}h`;
}

// The visits that still make the stop late. The server names the unreached
// ones (driveLateServiceIds; a completed first card can sit on a stop still
// at risk). Marking them en route changes their status before the next
// refresh, so the stop stops reading late once every one is on the way.
function lateVisits(service, visitsById) {
  if (!(service.driveLateMin > 0)) return [];
  const ids = service.driveLateServiceIds?.length ? service.driveLateServiceIds : [service.id];
  return ids.map((id) => visitsById?.get(id) ?? service).filter((visit) => !ON_THE_WAY.has(visit.status));
}

// The visit whose customer the late line texts. Null when nobody can be
// texted, or when the stop's late visits belong to different customers: the
// line has one figure and must not send it to the wrong one.
export function lateMessageVisit(service, visitsById, { requireCustomerId = false } = {}) {
  if (!service.driveInShown || !Number.isFinite(service.driveFromPrevMin)) return null;
  const hrefs = lateVisits(service, visitsById).map((visit) => [visit, customerMessageHref(visit, { requireCustomerId })]);
  const [first] = hrefs;
  return first?.[1] && hrefs.every(([, href]) => href === first[1]) ? first[0] : null;
}

// What the late text says about a visit: the minutes and the window on the
// line that now carries it. Null once the visit is no longer late.
export function lateTextFigures(services, visitId) {
  const line = services.find((s) => s.driveLateMin > 0 && (s.driveLateServiceIds?.length ? s.driveLateServiceIds : [s.id]).includes(visitId));
  return line ? { minutes: line.driveLateMin, window: formatTimeWindow(line.driveLateWindowStart, line.driveLateWindowEnd) } : null;
}

function LateMessageButton({ onMessage }) {
  const [opening, setOpening] = useState(false);
  const open = async () => {
    setOpening(true);
    try { await onMessage(); } finally { setOpening(false); }
  };
  return (
    <Button variant="primary" className="shrink-0" disabled={opening} aria-busy={opening}
      aria-label="Message customer about running late" onClick={open}>
      Message
    </Button>
  );
}

const minutesOf = (hhmm) => {
  const [h, m] = String(hhmm || '').split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
};
const clockOf = (min) => formatTimeWindow(`${Math.floor(min / 60) % 24}:${String(min % 60).padStart(2, '0')}`);

// The missed window as the server measured it (a split visit's later member
// or a visit group's shared range, not always this card's own): when it was
// due, when the tech lands, and how many segments the window takes against
// the time past it. No window in the payload, no clock times.
function lateFigures({ driveLateMin, driveLateWindowStart, driveLateWindowEnd }) {
  const late = Math.round(driveLateMin);
  const start = minutesOf(driveLateWindowStart);
  const end = minutesOf(driveLateWindowEnd);
  if (start == null || end == null) return { due: 'the arrival window', arrival: '', windowSegments: SEGMENTS / 2 };
  const share = Math.round((SEGMENTS * (end - start)) / (end - start + late));
  return { due: clockOf(end), arrival: `, about ${clockOf(end + late)}`, windowSegments: Math.min(SEGMENTS - 1, Math.max(1, share)) };
}

// `prevName` is the card drawn just above: the line names where the drive
// starts only when that is some other stop (two techs' stops interleaved).
function LateLine({ service, prevName, onMessage }) {
  const { due, arrival, windowSegments } = lateFigures(service);
  const from = service.drivePrevName && service.drivePrevName !== prevName ? ` from ${service.drivePrevName}` : '';
  return (
    <div data-drive-line="true" data-drive-late="true" className="phone-drive-late flex items-center text-14 u-nums">
      <div className="min-w-0 flex-1">
        <div className="phone-gauge-title">{lateLabel(service.driveLateMin)} past {due}</div>
        <SegmentBar filled={windowSegments} rest="past" end={<span className="phone-drive-car"><Car size={16} /></span>} />
        <div className="text-ink-secondary">{service.driveFromPrevMin} min drive{from}{arrival}</div>
      </div>
      {onMessage && <LateMessageButton onMessage={onMessage} />}
    </div>
  );
}

export default function DriveLine({ service, visitsById, prevName, onMessage }) {
  if (!service.driveInShown || !Number.isFinite(service.driveFromPrevMin)) return null;
  if (lateVisits(service, visitsById).length) return <LateLine service={service} prevName={prevName} onMessage={onMessage} />;
  // A finished visit's drive is history (owner 2026-10-05, idea 6), unless
  // a later visit at the same stop is still at risk.
  if (service.status === 'completed') return null;
  const from = service.drivePrevName ? ` from ${service.drivePrevName}` : '';
  return (
    <div
      data-drive-line="true"
      className="phone-drive-line flex items-center justify-center text-center text-14 u-nums font-medium text-ink-secondary"
    >
      <span className="min-w-0">{service.driveFromPrevMin} min drive{from}</span>
    </div>
  );
}
