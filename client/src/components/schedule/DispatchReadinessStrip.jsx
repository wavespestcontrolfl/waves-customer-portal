import { AlertTriangle, CloudRain, HelpCircle, Package } from 'lucide-react';
import { fieldName } from '../../lib/field-names';
import { cn } from '../ui';
import './phoneSchedule.css';

// Red is for holds only: a rain caution and a low stock reminder stay monochrome, each with its own icon.
function stripIcon(issues) {
  const has = status => issues.some(issue => issue.status === status);
  if (has('hold')) return AlertTriangle;
  if (has('caution')) return CloudRain;
  return has('low') ? Package : HelpCircle;
}

// Two or more products with a caution scroll past in the Day ticker's own loop (owner 2026-12-26). It stops while pressed or
// hovered, and is a swipe under prefers-reduced-motion. Words they all share follow the last name in the same type (owner
// 2026-12-26); else each carries its own.
function ScrollingProducts({ several, words }) {
  const shared = several.every((item) => item.words === words);
  const group = <>
    {several.map((item) => (
      <span key={item.product} className="shrink-0 whitespace-nowrap">
        <span className="phone-gauge-title block">{fieldName(item.product)}</span>
        {!shared && <span className="block text-14 text-alert-fg">{item.words}</span>}
      </span>
    ))}
    {shared && <span className="phone-gauge-title shrink-0 whitespace-nowrap">{words}</span>}
  </>;
  return (
    <span className="schedule-status-ticker block" data-testid="caution-products">
      <span className="schedule-status-ticker__track" style={{ '--ticker-duration': `${shared ? several.length * 5 + 10 : several.length * 8}s` }}>
        <span className="schedule-status-ticker__group">{group}</span>
        <span className="schedule-status-ticker__group schedule-status-ticker__clone" aria-hidden="true">{group}</span>
      </span>
    </span>
  );
}

// The weather's own sentence, in the shape of a low product's row: the short name, then small red words.
function WeatherWords({ issue, onOpen, className }) {
  return (
    <button type="button" onClick={(event) => { event.stopPropagation(); onOpen(); }}
      className={cn('phone-stock-info block w-full', className)}>
      {issue.several ? <ScrollingProducts several={issue.several} words={issue.words} /> : <>
        {issue.product && <span className="phone-gauge-title block">{fieldName(issue.product)}</span>}
        <span className="block text-14 text-alert-fg">{issue.words}</span>
      </>}
    </button>
  );
}

export default function DispatchReadinessStrip({ readiness, onOpen, ...props }) {
  const said = props.compact || props.iconOnly ? null : (readiness?.issues || []).find((issue) => issue.words);
  if (!said || !onOpen) return <ReadinessStrip readiness={readiness} onOpen={onOpen} {...props} />;
  const issues = readiness.issues.filter((issue) => issue !== said);
  return <>
    <WeatherWords issue={said} onOpen={onOpen} className={props.className} />
    {issues.length > 0 && <ReadinessStrip readiness={{ ...readiness, issues }} onOpen={onOpen} {...props} />}
  </>;
}

function ReadinessStrip({ readiness, onOpen, compact = false, iconOnly = false, className }) {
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
