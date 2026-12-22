import { AlertTriangle, CloudRain, HelpCircle, Package } from 'lucide-react';
import { cn } from '../ui';

// Red is for holds only: a rain caution and a low stock reminder stay monochrome, each with its own icon.
function stripIcon(issues) {
  const has = status => issues.some(issue => issue.status === status);
  if (has('hold')) return AlertTriangle;
  if (has('caution')) return CloudRain;
  return has('low') ? Package : HelpCircle;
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
      {!iconOnly && <span className={compact ? 'truncate' : ''}>{label}</span>}
    </button>
  );
}
