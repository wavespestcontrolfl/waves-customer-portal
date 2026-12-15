import React from 'react';
import { Bell, Check, ExternalLink, MapPin, X } from 'lucide-react';
import { cn } from '../ui';
import { formatReminderTime12, reminderMapsUrl } from './inlineReminders';

const DRIVE_BY_ACCENT = '#0284c7';
const REMINDER_ACCENT = '#52525b';

function kindMeta(item) {
  const isDriveBy = item?.kind === 'drive_by';
  return {
    isDriveBy,
    label: isDriveBy ? 'Drive-by' : 'Reminder',
    accent: isDriveBy ? DRIVE_BY_ACCENT : REMINDER_ACCENT,
    Icon: isDriveBy ? MapPin : Bell,
  };
}

function stopTitleTooltip(item, timeLabel) {
  return [
    `${item.kind === 'drive_by' ? 'Drive-by' : 'Reminder'}${timeLabel ? ` · ${timeLabel}` : ''}`,
    item.title,
    item.address,
    item.notes,
    'No close-out required',
  ].filter(Boolean).join('\n');
}

function ReminderActionButtons({ reminder, busy, onStatusChange, compact = false, mobile = false }) {
  if (!onStatusChange) return null;
  const doneClass = compact
    ? 'inline-flex h-6 items-center gap-0.5 rounded border border-emerald-600 bg-white px-1.5 text-14 font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50'
    : cn(
      'inline-flex items-center gap-1 rounded-lg border border-emerald-600 bg-white px-3 text-14 font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50',
      mobile ? 'min-h-[44px] py-2' : 'h-8 py-1',
    );
  const dismissClass = compact
    ? 'inline-flex h-6 w-6 items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-50 disabled:opacity-50'
    : cn(
      'inline-flex items-center justify-center rounded-lg border border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-50 disabled:opacity-50',
      mobile ? 'min-h-[44px] w-11' : 'h-8 w-8',
    );
  return (
    <div className={cn('flex items-center shrink-0', compact ? 'gap-1' : 'gap-1.5')}>
      <button
        type="button"
        disabled={busy}
        onClick={() => onStatusChange(reminder.id, 'completed')}
        aria-label={compact ? `Mark ${reminder.title} done` : undefined}
        title="Done (no close-out required)"
        className={doneClass}
      >
        <Check className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
        Done
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => onStatusChange(reminder.id, 'dismissed')}
        aria-label={`Dismiss ${reminder.title}`}
        title="Dismiss"
        className={dismissClass}
      >
        <X className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
      </button>
    </div>
  );
}

function ReminderAddressLine({ address, mobile }) {
  if (!address) return null;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-14 text-zinc-600">
      <span>{address}</span>
      <a
        href={reminderMapsUrl(address)}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(
          'inline-flex items-center gap-1 font-medium text-sky-700 underline underline-offset-2',
          mobile && 'min-h-[44px]',
        )}
      >
        Open Maps
        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
      </a>
    </div>
  );
}

export function TimeGridReminderBlock({
  reminder,
  top,
  height,
  laneIdx = 0,
  laneCount = 1,
  busy = false,
  onStatusChange,
}) {
  const { isDriveBy, label, accent, Icon } = kindMeta(reminder);
  const timeLabel = formatReminderTime12(reminder.reminderTime);
  const widthPct = 100 / Math.max(1, laneCount);

  return (
    <div
      data-testid="inline-reminder-block"
      title={stopTitleTooltip(reminder, timeLabel)}
      className={cn(
        'absolute z-[4] rounded-xs border border-dashed bg-white/95 shadow-xs overflow-hidden flex items-center justify-between gap-2 px-2 text-14 leading-none',
        isDriveBy ? 'border-sky-300 bg-sky-50/90' : 'border-zinc-300 bg-zinc-50/95',
      )}
      style={{
        top: top + 1,
        height: Math.max(28, height - 2),
        left: `calc(${laneIdx * widthPct}% + 4px)`,
        width: `calc(${widthPct}% - 8px)`,
        borderLeftStyle: 'solid',
        borderLeftWidth: 3,
        borderLeftColor: accent,
      }}
    >
      <div className="flex items-center gap-1.5 min-w-0 flex-1">
        <span
          className={cn(
            'inline-flex shrink-0 items-center gap-0.5 rounded-full px-1.5 py-0.5 text-14 font-medium leading-none',
            isDriveBy ? 'bg-sky-100 text-sky-900' : 'bg-zinc-200 text-zinc-800',
          )}
        >
          <Icon className="h-3.5 w-3.5" aria-hidden="true" />
          {label}
        </span>
        {timeLabel && <span className="u-nums shrink-0 text-14 text-zinc-600">{timeLabel}</span>}
        <span className="font-medium text-zinc-900 truncate min-w-0">{reminder.title}</span>
      </div>
      <ReminderActionButtons reminder={reminder} busy={busy} onStatusChange={onStatusChange} compact />
    </div>
  );
}

export function RouteReminderRow({ reminder, busy = false, onStatusChange, showGutter = false, mobile = false }) {
  const { isDriveBy, label, accent, Icon } = kindMeta(reminder);
  const fallback = reminder.placement === 'nearby' ? 'Nearby' : 'Along route';
  const timeLabel = formatReminderTime12(reminder.reminderTime) || fallback;

  return (
    <div
      data-testid="inline-reminder-row"
      className={cn('flex items-stretch border-b border-zinc-100 last:border-b-0', isDriveBy ? 'bg-sky-50/40' : 'bg-zinc-50/60')}
    >
      {showGutter && (
        <span className="shrink-0 w-8 pl-3 py-2.5 flex items-start text-zinc-500" aria-hidden="true">
          <Icon className="h-4 w-4 mt-0.5" />
        </span>
      )}
      <div
        className={cn('min-w-0 flex-1 flex flex-wrap items-center justify-between gap-2 border-l-[3px]', mobile ? 'px-3.5 py-2.5' : 'pl-2 pr-3 py-2')}
        style={{ borderLeftColor: accent }}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-14">
            <span className="u-nums shrink-0 font-medium text-zinc-800">{timeLabel}</span>
            <span className={cn('inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-14 font-medium', isDriveBy ? 'bg-sky-100 text-sky-900' : 'bg-zinc-200 text-zinc-800')}>
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {label}
            </span>
            <span className="text-14 text-zinc-500">No close-out</span>
            {mobile && reminder.assignedToName && <span className="text-14 text-zinc-600">For {reminder.assignedToName}</span>}
          </div>
          <p className="mt-0.5 text-[15px] font-medium text-zinc-900">{reminder.title}</p>
          <ReminderAddressLine address={reminder.address} mobile={mobile} />
          {reminder.notes && <p className="mt-0.5 text-14 text-zinc-600">{reminder.notes}</p>}
        </div>
        <ReminderActionButtons reminder={reminder} busy={busy} onStatusChange={onStatusChange} mobile={mobile} />
      </div>
    </div>
  );
}

export function TechRouteReminderCard({ reminder, busy = false, onStatusChange }) {
  const { isDriveBy, label, Icon } = kindMeta(reminder);
  const fallback = reminder.placement === 'nearby' ? 'Nearby stop' : 'Along route';
  const timeLabel = formatReminderTime12(reminder.reminderTime) || fallback;

  return (
    <div
      data-testid="tech-inline-reminder"
      className="tf-stop"
      style={{ cursor: 'default', borderLeft: `4px solid ${isDriveBy ? DRIVE_BY_ACCENT : REMINDER_ACCENT}`, alignItems: 'flex-start' }}
    >
      <span className="tf-stop-number" aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
        <Icon size={16} />
      </span>
      <span className="tf-stop-copy" style={{ flex: 1 }}>
        <span className="tf-muted">{timeLabel} · {label} · No close-out</span>
        <strong>{reminder.title}</strong>
        {reminder.address && <span className="tf-muted">{reminder.address}</span>}
        {reminder.notes && <span className="tf-muted">{reminder.notes}</span>}
        <span style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }}>
          {reminder.address && (
            <a href={reminderMapsUrl(reminder.address)} target="_blank" rel="noopener noreferrer" className="tf-button" style={{ minHeight: 44 }}>
              Open Maps
            </a>
          )}
          {onStatusChange && (
            <>
              <button type="button" className="tf-button" disabled={busy} onClick={() => onStatusChange(reminder.id, 'completed')} style={{ minHeight: 44 }}>
                <Check size={16} aria-hidden="true" />
                Done
              </button>
              <button type="button" className="tf-button" disabled={busy} aria-label={`Dismiss ${reminder.title}`} onClick={() => onStatusChange(reminder.id, 'dismissed')} style={{ minHeight: 44 }}>
                <X size={16} aria-hidden="true" />
              </button>
            </>
          )}
        </span>
      </span>
    </div>
  );
}
