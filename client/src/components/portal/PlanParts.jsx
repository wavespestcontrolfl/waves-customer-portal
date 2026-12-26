// Pieces of the customer's Plan tab.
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

const KEY = [['Done', 'done'], ['Booked', 'booked'], ['Overdue', 'overdue']];
export function CalendarKey({ colors }) {
  return (
    <div style={{ marginTop: 6, display: 'flex', flexWrap: 'wrap', gap: 14, fontSize: 14, color: '#475569' }}>
      {KEY.map(([label, state]) => (
        <span key={state} style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          <span aria-hidden="true" style={{ width: 11, height: 11, borderRadius: 999, background: colors[state] }} />{label}
        </span>
      ))}
    </div>
  );
}
