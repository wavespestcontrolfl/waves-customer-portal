// Pieces of the customer's Plan tab.
import { COLORS as B } from '../../theme-brand';
import { PortalRow } from './PortalRow';

const SERVICE_WORDS = {
  pest_control: 'pest control', lawn_care: 'lawn care', mosquito: 'mosquito control', tree_shrub: 'tree and shrub care',
  termite: 'termite bait monitoring', rodent_bait: 'rodent bait stations',
};

// "Pest control and lawn care"
export function planServicesLine(serviceIds) {
  const words = serviceIds.map((id) => SERVICE_WORDS[id]).filter(Boolean);
  if (!words.length) return '';
  const line = words.length < 3 ? words.join(' and ') : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
  return line.charAt(0).toUpperCase() + line.slice(1);
}

export function PlanFacts({ rows }) {
  return (
    <div style={{ marginTop: 14 }}>
      {rows.filter(Boolean).map((row, index) => <PortalRow key={row.label} first={index === 0} {...row} />)}
    </div>
  );
}

// A month with no appointment is only expected by the plan's cadence. It is
// never shown as booked or overdue.
export const CALENDAR_STATUS = { done: 'Completed', overdue: 'Pending or missed', booked: 'Scheduled', expected: 'Expected', none: 'No service' };
export function calendarState({ isCompleted, hasActualEvent, isScheduled, isPast }) {
  if (isCompleted) return 'done';
  if (hasActualEvent) return isPast ? 'overdue' : 'booked';
  return isScheduled ? 'expected' : 'none';
}

const DOT = {
  done: [B.green, 'rgba(255,255,255,0.55)'], booked: [B.wavesBlue, 'rgba(255,255,255,0.55)'], overdue: [B.orange, 'rgba(255,255,255,0.55)'],
  expected: ['transparent', B.wavesBlue], none: ['transparent', 'rgba(4,57,94,0.14)'],
};
export function CalendarDot({ state, size, style }) {
  const [fill, border] = DOT[state];
  return <span aria-hidden="true" style={{ display: 'block', boxSizing: 'border-box', width: size, height: size, borderRadius: 999, background: fill, border: `1.5px solid ${border}`, ...style }} />;
}

const KEY = [['Done', 'done'], ['Booked', 'booked'], ['Overdue', 'overdue'], ['Expected', 'expected']];
export function CalendarKey() {
  return (
    <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: '4px 14px', fontSize: 14, color: '#475569' }}>
      {KEY.map(([label, state]) => (
        <span key={state} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <CalendarDot state={state} size={12} />{label}
        </span>
      ))}
    </div>
  );
}
