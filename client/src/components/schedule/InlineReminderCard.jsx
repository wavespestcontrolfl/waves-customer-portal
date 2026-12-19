import React, { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, MapPin, MoreHorizontal, X } from 'lucide-react';
import { Badge, cn } from '../ui';
import { directionsHref } from '../../lib/directionsHref';
import {
  formatReminderTime12,
  formatReminderWindow,
  reminderDurationMinutes,
} from './inlineReminders';

const DRIVE_BY_ACCENT = '#0284C7';
const REMINDER_ACCENT = '#475569';
const DONE_ACCENT = '#A1A1AA';

const ACTION_BTN_CLASS =
  'inline-flex flex-col items-center justify-center border-hairline border-solid border-zinc-300 rounded-xs text-zinc-900 bg-white hover:bg-zinc-50 active:bg-zinc-100 font-bold u-focus-ring disabled:opacity-50';
const PRIMARY_BTN_CLASS =
  'inline-flex flex-col items-center justify-center border-hairline border-solid border-[#065A8C] rounded-xs text-white bg-[#065A8C] hover:bg-[#054A73] font-bold u-focus-ring disabled:opacity-50';
const BTN_STYLE = { height: 56, gap: 2, flex: '0 0 auto', minWidth: 88, paddingInline: 14 };

function kindMeta(item) {
  const isDriveBy = item?.kind === 'drive_by';
  const done = item?.status === 'completed';
  const duration = reminderDurationMinutes(item);
  return {
    isDriveBy,
    done,
    duration,
    label: isDriveBy ? 'Drive-by' : 'Reminder',
    serviceLine: `${isDriveBy ? 'Drive-by' : 'Reminder'} · ${duration} min`,
    accent: done ? DONE_ACCENT : (isDriveBy ? DRIVE_BY_ACCENT : REMINDER_ACCENT),
  };
}

function stopTitleTooltip(item, timeLabel) {
  const { serviceLine } = kindMeta(item);
  return [
    `${serviceLine}${timeLabel ? ` · ${timeLabel}` : ''}`,
    item.title,
    item.address,
    item.notes,
  ].filter(Boolean).join('\n');
}

function showMissingPinHint(reminder) {
  return Boolean(reminder?.address && reminder.lat == null && reminder.geocodeAttemptedAt);
}

function ButtonLabel({ children }) {
  return <span className="block max-w-full text-center leading-tight" style={{ fontSize: 14 }}>{children}</span>;
}

const MENU_EDGE_GAP = 8;
const MENU_MIN_WIDTH = 180;

function reminderMenuStyle(rect) {
  if (!rect || (rect.width <= 0 && rect.height <= 0)) {
    return { position: 'absolute', left: 0, top: '100%', marginTop: 4, minWidth: MENU_MIN_WIDTH, maxWidth: `calc(100vw - ${MENU_EDGE_GAP * 2}px)` };
  }
  const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 0;
  if (!vw) return { position: 'fixed', top: rect.bottom + 4, left: rect.left, minWidth: MENU_MIN_WIDTH };
  const avail = Math.max(0, vw - MENU_EDGE_GAP * 2);
  if (rect.left > vw / 2) {
    const right = Math.min(Math.max(MENU_EDGE_GAP, vw - rect.right), Math.max(MENU_EDGE_GAP, vw - MENU_MIN_WIDTH - MENU_EDGE_GAP));
    const maxWidth = Math.min(avail, Math.max(0, vw - right - MENU_EDGE_GAP));
    return { position: 'fixed', top: rect.bottom + 4, right, minWidth: Math.min(MENU_MIN_WIDTH, maxWidth), maxWidth };
  }
  const left = Math.min(Math.max(MENU_EDGE_GAP, rect.left), Math.max(MENU_EDGE_GAP, vw - MENU_MIN_WIDTH - MENU_EDGE_GAP));
  const maxWidth = Math.min(avail, Math.max(0, vw - left - MENU_EDGE_GAP));
  return { position: 'fixed', top: rect.bottom + 4, left, minWidth: Math.min(MENU_MIN_WIDTH, maxWidth), maxWidth };
}

function ReminderTechMenu({ anchor, reminder, technicians, onReassign, onClose }) {
  const rect = anchor.current?.getBoundingClientRect();
  const hasLayoutRect = Boolean(rect && (rect.width > 0 || rect.height > 0));
  const menu = (
    <div
      role="menu"
      className="z-[9999] rounded-xs border border-zinc-200 bg-white py-1 shadow-lg"
      style={reminderMenuStyle(rect)}
      onClick={(e) => e.stopPropagation()}
    >
      {(technicians || []).map((t) => (
        <button
          key={t.id} type="button" role="menuitem" onClick={() => { onClose(); onReassign?.(reminder.id, t.id); }}
          className={cn('flex w-full items-center justify-between px-3 py-2 text-left text-14 hover:bg-zinc-50', String(t.id) === String(reminder.assignedToId) ? 'font-bold text-[#065A8C]' : 'text-zinc-900')}
        >
          <span>{t.name}</span>
          {String(t.id) === String(reminder.assignedToId) && <Check className="h-4 w-4" aria-hidden="true" />}
        </button>
      ))}
    </div>
  );
  return hasLayoutRect && typeof document !== 'undefined' ? createPortal(menu, document.body) : menu;
}

function ReminderTechPickerButton({ reminder, technicians, busy, onReassign }) {
  const [open, setOpen] = useState(false);
  const anchor = useRef(null);
  const techInitial = reminder.assignedToName ? String(reminder.assignedToName).trim().charAt(0).toUpperCase() : '';
  return (
    <div className="relative flex" style={{ flex: '0 0 auto', minWidth: 84 }} ref={anchor}>
      <button
        type="button" disabled={busy} onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
        className={PRIMARY_BTN_CLASS} style={{ ...BTN_STYLE, fontSize: 14 }}
        title={reminder.assignedToName ? `${reminder.assignedToName}, tap to reassign` : 'Assign teammate'}
        aria-label={reminder.assignedToName ? `Technician: ${reminder.assignedToName}` : 'Assign teammate'}
      >
        <span>{techInitial || '+'}</span>
        <ButtonLabel>{techInitial ? 'Tech' : 'Assign'}</ButtonLabel>
      </button>
      {open && <ReminderTechMenu anchor={anchor} reminder={reminder} technicians={technicians} onReassign={onReassign} onClose={() => setOpen(false)} />}
    </div>
  );
}

function editActionProps(onEdit, reminder) {
  if (!onEdit) return {};
  return {
    role: 'button',
    tabIndex: 0,
    onClick: () => onEdit(reminder),
    onKeyDown: (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onEdit(reminder);
      }
    },
  };
}

function ReminderStatusButtons({ reminder, busy, onStatusChange, compact = false }) {
  const h = compact ? 'h-6' : 'h-8';
  return (
    <span className={cn('inline-flex shrink-0 items-center', compact ? 'gap-1' : 'gap-1.5 self-center pr-3')} onClick={(e) => e.stopPropagation()}>
      <button
        type="button" disabled={busy} onClick={() => onStatusChange(reminder.id, 'completed')}
        aria-label={`Mark ${reminder.title} done`} title="Mark done"
        className={cn('inline-flex items-center rounded border border-zinc-300 bg-white text-14 font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50', h, compact ? 'gap-0.5 px-1.5' : 'gap-1 px-2.5')}
      >
        <Check className="h-3.5 w-3.5" aria-hidden="true" />
        Done
      </button>
      <button
        type="button" disabled={busy} onClick={() => onStatusChange(reminder.id, 'dismissed')}
        aria-label={`Dismiss ${reminder.title}`} title="Dismiss"
        className={cn('inline-flex items-center justify-center rounded border border-zinc-300 bg-white text-zinc-600 hover:bg-zinc-50 disabled:opacity-50', h, compact ? 'w-6' : 'w-8')}
      >
        <X className={compact ? 'h-3.5 w-3.5' : 'h-4 w-4'} aria-hidden="true" />
      </button>
    </span>
  );
}

function GridReminderBody({ reminder, serviceLine, windowLabel, done, multiLine }) {
  return (
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1.5 min-w-0">
        <span className={cn('font-medium truncate min-w-0', done ? 'text-ink-tertiary line-through' : 'text-zinc-900')}>
          {reminder.title}
        </span>
        {!multiLine && windowLabel && <span className="u-nums shrink-0 text-14 text-ink-tertiary">{windowLabel}</span>}
      </div>
      {multiLine && (
        <div className="flex items-center gap-1.5 truncate text-14 text-ink-secondary">
          <span>{serviceLine}</span>
          {windowLabel && <span className="u-nums text-ink-tertiary">· {windowLabel}</span>}
        </div>
      )}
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
  onEdit,
}) {
  const { accent, serviceLine, done } = kindMeta(reminder);
  const windowLabel = formatReminderWindow(reminder) || formatReminderTime12(reminder.reminderTime);
  const widthPct = 100 / Math.max(1, laneCount);
  const blockHeight = Math.max(28, height - 2);

  return (
    <div
      data-testid="inline-reminder-block"
      title={stopTitleTooltip(reminder, windowLabel)}
      {...editActionProps(onEdit, reminder)}
      className={cn(
        'absolute z-[4] rounded-xs border border-zinc-200 bg-white shadow-xs overflow-hidden flex items-center justify-between gap-2 px-2 text-14 leading-tight',
        onEdit && 'cursor-pointer hover:bg-zinc-50',
        done && 'bg-zinc-50 text-ink-tertiary',
      )}
      style={{
        top: top + 1,
        height: blockHeight,
        left: `calc(${laneIdx * widthPct}% + 4px)`,
        width: `calc(${widthPct}% - 8px)`,
        borderLeftStyle: 'solid',
        borderLeftWidth: 3,
        borderLeftColor: accent,
      }}
    >
      <GridReminderBody reminder={reminder} serviceLine={serviceLine} windowLabel={windowLabel} done={done} multiLine={blockHeight >= 48} />
      {onStatusChange && !done && <ReminderStatusButtons reminder={reminder} busy={busy} onStatusChange={onStatusChange} compact />}
    </div>
  );
}

function MobileReminderIconButtons({ reminder, busy, onEdit, onStatusChange, done }) {
  const showDismiss = Boolean(onStatusChange) && !done;
  return (
    <>
      {onEdit && (
        <button
          type="button" disabled={busy} onClick={(e) => { e.stopPropagation(); onEdit(reminder); }}
          className={ACTION_BTN_CLASS} style={{ height: 56, width: 44, flex: '0 0 44px' }} aria-label={`Edit ${reminder.title}`} title="Edit reminder"
        >
          <MoreHorizontal size={20} strokeWidth={2} aria-hidden />
        </button>
      )}
      {showDismiss && (
        <button
          type="button" disabled={busy} onClick={(e) => { e.stopPropagation(); onStatusChange(reminder.id, 'dismissed'); }}
          className={ACTION_BTN_CLASS} style={{ height: 56, width: 44, flex: '0 0 44px' }} aria-label={`Dismiss ${reminder.title}`} title="Dismiss"
        >
          <X size={18} strokeWidth={2} aria-hidden />
        </button>
      )}
    </>
  );
}

function MobileReminderActions({ reminder, busy, onStatusChange, onEdit, onReassign, technicians, canAssign, done }) {
  const canAssignTech = Boolean(canAssign && technicians?.length && onReassign);
  const showDone = Boolean(onStatusChange) && !done;
  const showMap = Boolean(reminder.address);
  if (![canAssignTech, showDone, showMap, Boolean(onEdit)].some(Boolean)) return null;
  return (
    <div className="u-mobile-slider flex items-stretch gap-2 md:flex-wrap" style={{ marginTop: 10 }}>
      {showMap && (
        <a
          href={directionsHref(reminder.address)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}
          className={`${PRIMARY_BTN_CLASS} box-border no-underline`} style={{ ...BTN_STYLE, minWidth: 112 }} title="Open in Google Maps" aria-label={`Open ${reminder.address} in Google Maps`}
        >
          <ButtonLabel>Map</ButtonLabel>
        </a>
      )}
      {showDone && (
        <button
          type="button" disabled={busy} onClick={(e) => { e.stopPropagation(); onStatusChange(reminder.id, 'completed'); }}
          className={ACTION_BTN_CLASS} style={BTN_STYLE}
        >
          <ButtonLabel>Done</ButtonLabel>
        </button>
      )}
      {canAssignTech && (
        <ReminderTechPickerButton reminder={reminder} technicians={technicians} busy={busy} onReassign={onReassign} />
      )}
      <MobileReminderIconButtons reminder={reminder} busy={busy} onEdit={onEdit} onStatusChange={onStatusChange} done={done} />
    </div>
  );
}

function MobileReminderCard({ reminder, busy = false, onStatusChange, onEdit, onReassign, technicians = [], canAssign = false }) {
  const { accent, serviceLine, done } = kindMeta(reminder);
  const windowLabel = formatReminderWindow(reminder) || (reminder.placement === 'nearby' ? 'Nearby' : 'Along route');

  return (
    <div data-testid="inline-reminder-row" className="flex items-stretch bg-white border-b border-hairline border-zinc-200">
      <span aria-hidden style={{ width: 4, background: accent, borderRadius: 2, flexShrink: 0 }} />
      <div className="flex-1 min-w-0" style={{ padding: '12px 14px' }}>
        <button type="button" onClick={() => onEdit?.(reminder)} className="block w-full border-0 text-left bg-white active:bg-zinc-50 u-focus-ring">
          <span className="flex items-baseline gap-2 flex-wrap">
            <span className={cn('font-bold', done ? 'text-ink-tertiary' : 'text-zinc-900')} style={{ fontSize: 16 }}>{reminder.title}</span>
            {done && <Badge tone="neutral" density="comfortable">Done</Badge>}
          </span>
          {reminder.address && <span className="block text-ink-secondary" style={{ fontSize: 14, marginTop: 2, wordBreak: 'break-word' }}>{reminder.address}</span>}
          <span className="block text-ink-secondary" style={{ fontSize: 14, marginTop: 1 }}>{serviceLine}</span>
          <span className="block u-nums text-ink-tertiary" style={{ fontSize: 14, marginTop: 3 }}>{windowLabel}</span>
          {reminder.notes && <span className="block text-ink-secondary" style={{ fontSize: 14, marginTop: 4, wordBreak: 'break-word' }}>{reminder.notes}</span>}
          {showMissingPinHint(reminder) && <span className="block text-amber-700" style={{ fontSize: 14, marginTop: 4 }}>No map pin — drive time not counted</span>}
        </button>
        <MobileReminderActions reminder={reminder} busy={busy} onStatusChange={onStatusChange} onEdit={onEdit} onReassign={onReassign} technicians={technicians} canAssign={canAssign} done={done} />
      </div>
    </div>
  );
}

function DesktopRouteReminderRow({ reminder, busy, onStatusChange, onEdit, showGutter }) {
  const { accent, serviceLine, done } = kindMeta(reminder);
  const timeLabel = formatReminderTime12(reminder.reminderTime) || (reminder.placement === 'nearby' ? 'Nearby' : 'Along route');
  const driveText = reminder.driveInShown && Number.isFinite(reminder.driveFromPrevMin) ? `${reminder.driveFromPrevMin} min drive` : null;

  return (
    <div data-testid="inline-reminder-row" className="flex items-stretch bg-white border-b border-zinc-100 last:border-b-0">
      {showGutter && <span className="shrink-0 w-8 pl-3 py-2 text-14 text-ink-tertiary" aria-hidden="true">·</span>}
      <div
        {...editActionProps(onEdit, reminder)}
        className={cn(
          'min-w-0 flex-1 text-left pl-2 pr-2 py-2 text-14 leading-tight border-l-[3px] bg-white',
          onEdit && 'cursor-pointer hover:bg-zinc-50 u-focus-ring',
          done && 'text-ink-tertiary',
        )}
        style={{ borderLeftColor: accent }}
      >
        <div className={cn('flex flex-wrap items-center gap-x-2 gap-y-0.5', done && 'line-through')}>
          <span className="u-nums shrink-0 text-zinc-900">{timeLabel}</span>
          <span className="font-medium truncate min-w-0 flex-1 basis-40 text-zinc-900">{reminder.title}</span>
          <span className="opacity-80 truncate min-w-0 basis-32 shrink text-ink-secondary">{serviceLine}</span>
          {driveText && <span className="u-nums shrink-0 opacity-70">{driveText}</span>}
        </div>
        {reminder.address && (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-14 text-ink-secondary break-words">
            <span>{reminder.address}</span>
            <a href={directionsHref(reminder.address)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} className="shrink-0 font-medium text-[#065A8C] underline hover:no-underline">Open Maps</a>
          </div>
        )}
        {reminder.notes && <div className="mt-0.5 text-14 text-ink-secondary break-words">{reminder.notes}</div>}
        {showMissingPinHint(reminder) && <div className="mt-0.5 text-14 text-amber-700">No map pin — drive time not counted</div>}
      </div>
      {onStatusChange && !done && <ReminderStatusButtons reminder={reminder} busy={busy} onStatusChange={onStatusChange} />}
    </div>
  );
}

export function RouteReminderRow({ reminder, busy = false, onStatusChange, onEdit, onReassign, technicians = [], canAssign = false, showGutter = false, mobile = false }) {
  if (mobile) {
    return <MobileReminderCard reminder={reminder} busy={busy} onStatusChange={onStatusChange} onEdit={onEdit} onReassign={onReassign} technicians={technicians} canAssign={canAssign} />;
  }
  return <DesktopRouteReminderRow reminder={reminder} busy={busy} onStatusChange={onStatusChange} onEdit={onEdit} showGutter={showGutter} />;
}

export function TechRouteReminderCard({ reminder, busy = false, onStatusChange, onEdit }) {
  const { accent, serviceLine, done } = kindMeta(reminder);
  const fallback = reminder.placement === 'nearby' ? 'Nearby stop' : 'Along route';
  const windowLabel = formatReminderWindow(reminder) || fallback;

  return (
    <div
      data-testid="tech-inline-reminder"
      className="tf-stop"
      style={{ cursor: onEdit ? 'pointer' : 'default', borderLeft: `4px solid ${accent}`, alignItems: 'flex-start' }}
      onClick={() => onEdit?.(reminder)}
    >
      <span className="tf-stop-number" aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>
        <MapPin size={16} />
      </span>
      <span className="tf-stop-copy" style={{ flex: 1 }}>
        <span className="tf-muted">{windowLabel} · {serviceLine}</span>
        <strong>{reminder.title}</strong>
        {reminder.address && <span className="tf-muted">{reminder.address}</span>}
        {reminder.notes && <span className="tf-muted">{reminder.notes}</span>}
        {showMissingPinHint(reminder) && <span className="tf-muted">No map pin — drive time not counted</span>}
        <span style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 6 }} onClick={(e) => e.stopPropagation()}>
          {reminder.address && (
            <a href={directionsHref(reminder.address)} target="_blank" rel="noopener noreferrer" className="tf-button" style={{ minHeight: 44 }}>
              Directions
            </a>
          )}
          {onStatusChange && !done && (
            <>
              <button type="button" className="tf-button" disabled={busy} onClick={() => onStatusChange(reminder.id, 'completed')} style={{ minHeight: 44 }}>
                <Check size={16} aria-hidden="true" />
                Done
              </button>
              <button type="button" className="tf-button" disabled={busy} onClick={() => onStatusChange(reminder.id, 'dismissed')} aria-label={`Dismiss ${reminder.title}`} style={{ minHeight: 44 }}>
                <X size={16} aria-hidden="true" />
                Dismiss
              </button>
            </>
          )}
        </span>
      </span>
    </div>
  );
}
