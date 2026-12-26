import { AlertTriangle, CloudRain, HelpCircle, Package } from 'lucide-react';
import { cn } from '../ui';
import './phoneSchedule.css';

// Red is for holds only: a rain caution and a low stock reminder stay monochrome, each with its own icon.
function stripIcon(issues) {
  const has = status => issues.some(issue => issue.status === status);
  if (has('hold')) return AlertTriangle;
  if (has('caution')) return CloudRain;
  return has('low') ? Package : HelpCircle;
}

// Two or more products with one caution: the heading stays put and the names scroll past it, the Day ticker's own loop
// (owner 2026-12-26). It stops while pressed or hovered, and is a swipe under prefers-reduced-motion.
function StripWords({ issues, label, compact }) {
  const several = !compact && issues.find(issue => issue.names?.length > 1);
  if (!several) return <span className={compact ? 'truncate' : ''}>{label}</span>;
  const still = issues.filter(issue => issue !== several).map(issue => issue.label).join(' · ');
  const group = several.names.map(name => <span key={name} className="shrink-0 whitespace-nowrap">{name}</span>);
  return (
    <span className="flex-1 min-w-0">
      {still && <span className="block">{still}</span>}
      <span className="flex items-center gap-1">
        <span className="shrink-0">{several.heading} ·</span>
        <span className="schedule-status-ticker flex-1 min-w-0" data-testid="caution-names">
          <span className="schedule-status-ticker__track" style={{ '--ticker-duration': `${Math.max(10, several.names.length * 4)}s` }}>
            <span className="schedule-status-ticker__group">{group}</span>
            <span className="schedule-status-ticker__group schedule-status-ticker__clone" aria-hidden="true">{group}</span>
          </span>
        </span>
      </span>
    </span>
  );
}

export default function DispatchReadinessStrip({ readiness, onOpen, compact = false, iconOnly = false, className }) {
  if (!readiness || !onOpen) return null;
  // What makes it red is said first: on the desktop grid the end of a long strip is cut off.
  const issues = [...(readiness.issues || [])].sort((a, b) => (b.status === 'hold') - (a.status === 'hold'));
  const hasHold = issues.some(issue => issue.status === 'hold');
  const label = issues.length ? issues.map(issue => issue.label).join(' · ') : 'View Job Card';
  const Icon = stripIcon(issues);
  return (
    <button
      type="button"
      onPointerDown={event => event.stopPropagation()}
      onClick={event => {
        event.stopPropagation();
        event.currentTarget.focus({ preventScroll: true });
        onOpen();
      }}
      className={cn(
        'flex items-center gap-1 rounded-xs border-hairline px-1 text-14 leading-5 text-left u-focus-ring',
        hasHold ? 'bg-alert-bg text-alert-fg border-alert-fg' : 'bg-zinc-50 text-zinc-700 border-zinc-300',
        compact ? 'h-5 max-w-full' : 'min-h-11 w-full py-1',
        iconOnly && 'w-5 justify-center p-0',
        className,
      )}
      title={`${label}. Open Job Card for product and visit details. Company stock is not a truck count.`}
      aria-label={`${label}. Open Job Card`}
    >
      {(issues.length > 0 || iconOnly) && <Icon size={14} className="shrink-0" aria-hidden="true" />}
      {!iconOnly && <StripWords issues={issues} label={label} compact={compact} />}
    </button>
  );
}
