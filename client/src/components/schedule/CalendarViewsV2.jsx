// admin-ui-standard: v1
import VisitDetailsButton from './VisitDetailsButton';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import { statusBlockClasses, statusBlockFill } from './visitBlockColors';
import { useState, useLayoutEffect, useCallback, useMemo } from 'react';
import { Button, Card, CardBody, cn } from '../ui';
import { BarRows, Exhibit } from '../dashboard/exhibits';
import { workloadHeadline } from '../../lib/teamHeadlines';
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  pointerWithin,
} from '@dnd-kit/core';
import { saveMove } from './linkedJobs';
import RescheduleConfirmModal from './RescheduleConfirmModal';
import { SERIES_ACK_REQUIRED, apiErrorMessage, parseSeriesAckError } from './seriesMove';
import useKeptRead from '../../hooks/useKeptRead';
import KeptRoom from '../KeptRoom';
import { blankMonth, GridHold } from './calendarWaiting';
import { requestReason } from '../../lib/requestReason';

function minutesToLabelMonth(min) {
  const h24 = Math.floor(min / 60);
  const m = min % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ap = h24 < 12 ? 'AM' : 'PM';
  return m === 0 ? `${h12} ${ap}` : `${h12}:${String(m).padStart(2, '0')} ${ap}`;
}

function serviceDisplayName(service) {
  return service?.serviceTypeDisplay || service?.serviceType || '';
}

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  }).then(async (r) => {
    if (r.status === 401) { window.location.href = '/admin/login'; throw new Error('Session expired'); }
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      throw Object.assign(new Error(requestReason(text, r.status, options.method)), { status: r.status });
    }
    return r.json();
  });
}

function parseHHMM(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}

function minutesToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// A month-grid drop changes only the date, so the visit keeps its stored
// span. The month feed's `duration` falls back to 30 when
// estimated_duration_minutes is null, so a 09:00-10:30 visit would land as
// 09:00-09:30; the stored window wins over that fallback.
function monthMoveDurationMinutes(svc) {
  const start = parseHHMM(svc?.windowStart);
  const end = parseHHMM(svc?.windowEnd);
  if (start != null && end != null && end > start) return end - start;
  return svc?.duration || 30;
}


// ─── VIEW MODE SELECTOR ──────────────────────────────────────────

const ALL_MODES = [
  { id: 'day', label: 'Day' },
  { id: '5day', label: '5-Day' },
  { id: 'week', label: 'Week' },
  { id: 'month', label: 'Month' },
  { id: 'list', label: 'List' },
];

export function ViewModeSelectorV2({ viewMode, onViewModeChange, allowed }) {
  const modes = allowed
    ? ALL_MODES.filter((m) => allowed.includes(m.id))
    : ALL_MODES;

  return (
    <div className="u-mobile-slider inline-flex flex-wrap gap-1.5">
      {modes.map((m) => (
        <button
          key={m.id}
          type="button"
          aria-pressed={viewMode === m.id}
          onClick={() => onViewModeChange(m.id)}
          className={cn(
            'min-h-11 px-3 text-14 font-medium rounded-sm u-focus-ring',
            viewMode === m.id ? 'waves-pill-selected' : 'waves-seg-btn',
          )}
        >
          {m.label}
        </button>
      ))}
    </div>
  );
}


// ─── FAILED-LOAD CARD ────────────────────────────────────────────

// A fetch error used to render a silent blank (data stayed null and the view
// returned null), which read as "no appointments scheduled". Show the failure
// and offer an in-place retry instead.
function CalendarLoadError({ label, onRetry }) {
  return (
    <div className="py-10 text-center">
      <div className="text-14 text-[color:var(--text-secondary)] mb-3">
        Couldn&rsquo;t load the {label}. Check your connection and try again.
      </div>
      <Button variant="primary" density="comfortable" className="min-h-11" onClick={onRetry}>Retry</Button>
    </div>
  );
}


// ─── MONTH VIEW ──────────────────────────────────────────────────

const NON_DRAGGABLE_CHIP_STATUSES = new Set(['completed', 'cancelled', 'skipped']);

function MonthServiceChip({ service, onViewCustomer }) {
  const completed = service.status === 'completed';
  const dragDisabled = NON_DRAGGABLE_CHIP_STATUSES.has(service.status);
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `msvc-${service.id}`,
    data: { service },
    disabled: dragDisabled,
  });
  const startMin = parseHHMM(service.windowStart);
  const time = startMin != null ? minutesToLabelMonth(startMin) : '';

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...(dragDisabled ? {} : listeners)}
      className={cn(
        'min-w-0 flex-1 text-14 truncate leading-tight select-none px-1.5 py-0.5 rounded-md font-medium',
        dragDisabled ? 'cursor-pointer' : 'cursor-grab active:cursor-grabbing',
        statusBlockClasses(service.status),
        completed && 'line-through',
        isDragging && 'opacity-60'
      )}
      style={{
        background: statusBlockFill(service.status) || undefined,
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        zIndex: isDragging ? 50 : undefined,
      }}
      title={`${service.customerName} · ${serviceDisplayName(service)} · ${service.windowStart || ''}${service.techName ? ' · ' + service.techName : ''}`}
      onClick={(e) => {
        e.stopPropagation();
        const customerId = service.customerId || service.customer_id;
        if (customerId) onViewCustomer?.(service);
      }}
    >
      {time && <span className="font-medium mr-1">{time}</span>}
      <span>{service.customerName || '—'}</span>
    </div>
  );
}

function MonthDayCell({ day, di, onDateClick, onViewCustomer }) {
  const { setNodeRef, isOver } = useDroppable({
    id: `mday-${day.date}`,
    data: { date: day.date },
  });
  return (
    <div
      ref={setNodeRef}
      role="button"
      tabIndex={0}
      onClick={() => onDateClick(day.date)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onDateClick(day.date); }
      }}
      className={cn(
        'min-w-0 text-left min-h-[120px] p-1.5 transition-colors u-focus-ring cursor-pointer',
        day.isToday ? 'bg-[var(--waves-ice)]' : 'bg-[var(--surface-primary)] hover:bg-[var(--surface-hover)]',
        !day.isCurrentMonth && 'opacity-40',
        isOver && 'ring-2 ring-[var(--waves-ocean)] ring-inset'
      )}
      style={di < 6 ? { borderRight: '1px solid var(--border-default)' } : undefined}
    >
      {/* Day number */}
      <div className="flex items-center justify-between gap-0.5 mb-1">
        <span
          className={cn(
            'u-nums text-14',
            day.isToday
              ? 'waves-pill-selected rounded-full w-6 h-6 inline-flex items-center justify-center'
              : 'text-[color:var(--text-primary)]'
          )}
        >
          {day.dayNum}
        </span>
        {day.count > 0 && (
          <span className="u-nums text-14 font-semibold text-[color:var(--waves-ocean)]">
            {day.count} <span className="sr-only">{day.count === 1 ? 'visit' : 'visits'}</span>
          </span>
        )}
      </div>

      <div className="space-y-1">
        {day.services.slice(0, 6).map((s) => (
          <div key={s.id} className="flex items-center gap-1">
            <MonthServiceChip service={{ ...s, scheduledDate: day.date }} onViewCustomer={onViewCustomer} />
            <VisitDetailsButton service={{ ...s, scheduledDate: day.date }} />
          </div>
        ))}
      </div>
      {day.count > 6 && (
        <div className="text-14 text-[color:var(--text-secondary)] mt-1">
          +{day.count - 6} more
        </div>
      )}
    </div>
  );
}

function TechWorkload({ summary, month }) {
  const rows = Object.entries(summary.byTech).sort(([, a], [, b]) => b - a).map(([tech, count]) => ({ key: tech, label: tech, amount: count, value: `${count}` }));
  return <Exhibit className="mt-4" headline={workloadHeadline(rows, month)}><BarRows rows={rows} max={summary.totalServices} /></Exhibit>;
}

export function MonthViewV2({ date, onDateClick, onViewCustomer, refreshKey = 0 }) {
  const [optimistic, setOptimistic] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(null);
  const [retrying, setRetrying] = useState(false);

  const yearMonth = date.slice(0, 7); // "2026-04"
  // refreshKey: host page bumps it after out-of-band reschedules (e.g. the
  // sidebar's Reschedule modal) so the month payload doesn't go stale.
  const read = useKeptRead(`schedule-month|${yearMonth}`, () => adminFetch(`/admin/schedule/month?month=${yearMonth}`), { again: refreshKey, anyWidth: true });
  const { value: data, reread } = read;
  const held = !read.fresh;
  // A dropped visit belongs to the month it was dropped in.
  useLayoutEffect(() => setOptimistic(null), [yearMonth, refreshKey]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  const onDragEnd = useCallback((event) => {
    const { active, over } = event;
    if (!over) return;
    const svc = active.data.current?.service;
    const drop = over.data.current;
    if (!svc || !drop?.date) return;

    const weeks = (optimistic?.weeks || data?.weeks || []);
    let fromDate = null;
    for (const w of weeks) {
      for (const d of w) {
        if (d.services?.some((s) => s.id === svc.id)) { fromDate = d.date; break; }
      }
      if (fromDate) break;
    }
    const toDate = drop.date;
    if (!fromDate || fromDate === toDate) return;

    const startMin = parseHHMM(svc.windowStart);
    const dur = monthMoveDurationMinutes(svc);
    // A windowless visit stays windowless on a date-only drop (newWindow
    // null) — synthesizing a window here would invent a booking time the
    // operator never chose.
    const newWindow = startMin != null
      ? `${minutesToHHMM(startMin)}-${minutesToHHMM(startMin + dur)}`
      : null;

    const source = optimistic || data;
    const nextWeeks = source.weeks.map((w) => w.map((d) => {
      if (d.date === fromDate) {
        const filtered = d.services.filter((s) => s.id !== svc.id);
        return { ...d, services: filtered, count: filtered.length };
      }
      if (d.date === toDate) {
        const added = [...d.services, svc];
        return { ...d, services: added, count: added.length };
      }
      return d;
    }));
    setOptimistic({ ...source, weeks: nextWeeks });

    setPending({
      svc,
      toDate,
      newWindow,
      fromDate,
      fromMinutes: startMin,
      toDateLabel: toDate,
      toMinutes: startMin,
    });
  }, [data, optimistic]);

  const commitReschedule = useCallback(async ({ notificationType, scope, lockFields, seriesAck, seriesAckIds, target, stamp }) => {
    if (!pending) return;
    const { svc } = pending;
    // A time tapped in the confirm's open-times list replaces the drop.
    const [toDate, newWindow] = target ? [target.date, target.window] : [pending.toDate, pending.newWindow];
    setBusy(true);
    try {
      const notifyCustomer = notificationType === 'sms';
      const result = await saveMove(svc.id, {
        newDate: toDate,
        newWindow,
        reasonCode: 'dispatch_drag',
        reasonText: 'Rescheduled via drag-and-drop on month grid',
        notifyCustomer,
        ...lockFields,
        scope: scope || 'this_only',
        // Collective-move ack (GATE_ADMIN_COLLECTIVE_MOVE): the modal showed the
        // previewed set; the server binds this move to it.
        ...(seriesAck === true ? { seriesAck: true, seriesAckIds } : {}),
        ...(stamp ? { stamp } : {}),
      }, (body) => adminFetch(`/admin/dispatch/${svc.id}/reschedule`, { method: 'POST', body: JSON.stringify(body) }));
      if (notifyCustomer && result?.notificationSent === false) {
        showScheduleSaveNotice(`Appointment moved, but SMS notification failed: ${result.notificationError || 'customer was not notified'}`);
      }
      // Advisory schedule-overlap notes — the move committed (conflicts no
      // longer block staff saves); say what now stacks.
      if (Array.isArray(result?.warnings) && result.warnings.length) {
        showScheduleSaveNotice(`Moved.\n\n${result.warnings.join('\n\n')}`);
      }
      // The visit stays where it was dropped until the month is read again.
      await reread();
      setOptimistic(null);
      setPending(null);
    } catch (err) {
      // A refused collective-move ack carries a refreshed preview — the modal
      // re-renders it and stays open; nothing moved, nothing to revert.
      if (parseSeriesAckError(err)?.code === SERIES_ACK_REQUIRED) throw err;
      showScheduleSaveNotice('Reschedule failed: ' + apiErrorMessage(err));
      if (err.code === 'jobs_changed') void reread();
      setOptimistic(null);
      setPending(null);
    } finally {
      setBusy(false);
    }
  }, [pending, reread]);

  const cancelReschedule = useCallback((stale) => {
    setOptimistic(null);
    setPending(null);
    if (stale === true) void reread();
  }, [reread]);

  const blank = useMemo(() => blankMonth(yearMonth), [yearMonth]);
  const viewData = optimistic || data || blank;
  const retry = () => { setRetrying(true); void reread().then(() => setRetrying(false)); };

  if (read.error && !retrying) return <CalendarLoadError label="calendar" onRetry={retry} />;

  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const { summary } = viewData;

  const SUMMARY_STATS = [
    { label: 'Total Services', value: summary.totalServices },
    { label: 'Completed', value: summary.completed },
    { label: 'Pending', value: summary.pending },
    { label: 'Unique Customers', value: summary.uniqueCustomers },
  ];

  return (
    <div>
      <GridHold held={held} blank={viewData === blank}>
      <div className="mb-4 grid grid-cols-4 gap-3">
        {SUMMARY_STATS.map((stat) => (
          <Card key={stat.label}>
            <CardBody className="p-4 text-center">
              <div className="u-nums text-22 font-medium tracking-tight text-[color:var(--text-primary)] leading-none">
                {stat.value}
              </div>
              <div className="text-14 font-medium text-[color:var(--text-secondary)] mt-2">{stat.label}</div>
            </CardBody>
          </Card>
        ))}
      </div>

      {/* Category breakdown */}
      <KeptRoom id="schedule-month-types" waiting={viewData === blank}>
      {Object.keys(summary.byCategory || {}).length > 0 && (
        <div className="mb-4 flex flex-wrap gap-2">
          {Object.entries(summary.byCategory)
            .sort(([, a], [, b]) => b - a)
            .map(([cat, count]) => (
              <span
                key={cat}
                className="inline-flex items-center gap-2 text-14 px-2.5 h-6 rounded-sm bg-[var(--surface-primary)] text-[color:var(--text-secondary)]"
                style={{ border: '1px solid var(--border-default)' }}
              >
                <span className="u-dot u-dot--filled" />
                <span className="lowercase">{cat}</span>
                <span className="u-nums text-[color:var(--text-primary)] font-medium">{count}</span>
              </span>
            ))}
        </div>
      )}

      </KeptRoom>

      {/* Calendar grid — drag blocks to reschedule across days */}
      <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={(event) => { if (!held) onDragEnd(event); }}>
        <Card className="overflow-hidden">
          {/* Day of week headers */}
          <div
            className="grid grid-cols-7 bg-[var(--surface-hover)]"
            style={{ borderBottom: '1px solid var(--border-default)' }}
          >
            {DOW.map((d) => (
              <div key={d} className="text-14 font-medium text-[color:var(--text-secondary)] py-2 text-center">
                {d}
              </div>
            ))}
          </div>

          {/* Weeks */}
          {viewData.weeks.map((week, wi) => (
            <KeptRoom key={wi} id={`schedule-month-week-${wi}`} waiting={viewData === blank}>
            <div
              className="grid grid-cols-7"
              style={wi < viewData.weeks.length - 1 ? { borderBottom: '1px solid var(--border-default)' } : undefined}
            >
              {week.map((day, di) => (
                <MonthDayCell key={day.date} day={day} di={di} onDateClick={onDateClick} onViewCustomer={onViewCustomer} />
              ))}
            </div>
            </KeptRoom>
          ))}
        </Card>
        {busy && (
          <div className="mt-2 text-14 text-[color:var(--text-secondary)] text-center">Saving…</div>
        )}
      </DndContext>
      </GridHold>

      <RescheduleConfirmModal
        open={!!pending}
        customerName={pending?.svc?.customerName}
        fromDate={pending?.fromDate || ''}
        fromMinutes={pending?.fromMinutes}
        toDate={pending?.toDateLabel || ''}
        toMinutes={pending?.toMinutes}
        isRecurring={!!pending?.svc?.isRecurring}
        service={pending?.svc}
        toWindow={pending?.newWindow}
        durationMinutes={pending?.svc ? monthMoveDurationMinutes(pending.svc) : undefined}
        technicianId={pending?.svc?.technicianId || pending?.svc?.technician_id || undefined}
        pickTimes
        onConfirm={commitReschedule}
        onCancel={cancelReschedule}
      />

      {/* Tech workload for the month */}
      {Object.keys(summary.byTech || {}).length > 0 && (
        <TechWorkload summary={summary} month={viewData.monthName} />
      )}
    </div>
  );
}
