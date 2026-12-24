// admin-ui-standard: v1
import VisitDetailsButton from './VisitDetailsButton';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import { statusBlockClasses, statusBlockFill } from './visitBlockColors';
import { useState, useEffect, useCallback, useRef } from 'react';
import { Button, Card, CardBody, cn } from '../ui';
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  pointerWithin,
} from '@dnd-kit/core';
import RescheduleConfirmModal from './RescheduleConfirmModal';
import { SERIES_ACK_REQUIRED, apiErrorMessage, parseSeriesAckError } from './seriesMove';
import { etDateString } from '../../lib/timezone';

function formatDayLabel(isoDate) {
  if (!isoDate) return '';
  const d = new Date(isoDate + 'T12:00:00');
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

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
      throw new Error(text || `HTTP ${r.status}`);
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
      <Button variant="primary" density="comfortable" className="min-h-11 w-full sm:w-auto" onClick={onRetry}>Retry</Button>
    </div>
  );
}


// ─── WEEK VIEW ───────────────────────────────────────────────────

export function WeekViewV2({ startDate, onDateClick }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [retryTick, setRetryTick] = useState(0);

  useEffect(() => {
    // Cancelled flag: rapid week navigation fires overlapping fetches, and an
    // older response landing last would render the wrong week (or a stale
    // error over a fresh load).
    let cancelled = false;
    setLoading(true);
    setError(false);
    const d = new Date(startDate + 'T12:00:00');
    const day = d.getDay();
    const monday = new Date(d);
    monday.setDate(d.getDate() - (day === 0 ? 6 : day - 1));
    const mondayStr = etDateString(monday);

    adminFetch(`/admin/schedule/week?start=${mondayStr}`)
      .then((res) => { if (cancelled) return; setData(res); setLoading(false); })
      .catch(() => { if (cancelled) return; setError(true); setLoading(false); });
    return () => { cancelled = true; };
  }, [startDate, retryTick]);

  if (loading) return <div className="py-10 text-center text-14 text-[color:var(--text-secondary)]">Loading week…</div>;
  if (error) return <CalendarLoadError label="week" onRetry={() => setRetryTick((t) => t + 1)} />;
  if (!data?.days) return null;

  const today = etDateString(new Date());
  const totalServices = data.days.reduce((sum, d) => sum + d.count, 0);
  const completedServices = data.days.reduce(
    (sum, d) => sum + d.services.filter((s) => s.status === 'completed').length,
    0
  );

  return (
    <div>
      {/* Week grid — horizontal scroll on mobile (≤768px); 7 equal cols on desktop */}
      <div className="-mx-4 md:mx-0 overflow-x-auto mb-4">
        <div className="grid grid-cols-7 gap-2 px-4 md:px-0 min-w-[700px]">
        {data.days.map((day) => {
          const isToday = day.date === today;
          const isSelected = day.date === startDate;
          const isWeekend = new Date(day.date + 'T12:00:00').getDay() % 6 === 0;
          const dim = isWeekend && day.count === 0;

          return (
            <button
              key={day.date}
              onClick={() => onDateClick(day.date)}
              className={cn(
                'text-left rounded-[14px] p-3 transition-colors u-focus-ring min-h-[140px] border-hairline',
                isToday
                  ? 'bg-[var(--surface-primary)] border-[var(--waves-ocean)] ring-1 ring-[var(--waves-ocean)]'
                  : isSelected
                    ? 'border-[var(--waves-ice-border)] bg-[var(--waves-ice)]'
                    : 'border-[var(--border-default)] bg-[var(--surface-primary)] hover:bg-[var(--surface-hover)]',
                dim && 'opacity-60'
              )}
            >
              {/* Day header */}
              <div className="flex items-start justify-between mb-2">
                <div>
                  <div className="text-14 text-[color:var(--text-secondary)]">{day.dayOfWeek}</div>
                  <div className="u-nums text-22 font-medium tracking-tight mt-0.5 text-[color:var(--text-primary)] leading-none">
                    {day.dayNum}
                  </div>
                </div>
                {day.count > 0 && (
                  <span className="u-nums text-14 font-medium text-[color:var(--text-primary)]">
                    {day.count}
                  </span>
                )}
              </div>

              {/* Service list (compact) */}
              <div className="space-y-1">
                {day.services.slice(0, 5).map((s) => (
                  <div
                    key={s.id}
                    className={cn(
                      'text-14 truncate rounded-md px-1.5 py-0.5 font-medium',
                      statusBlockClasses(s.status),
                      s.status === 'completed' && 'line-through'
                    )}
                    style={{ background: statusBlockFill(s.status) || undefined }}
                  >
                    {s.windowStart ? `${minutesToLabelMonth(parseHHMM(s.windowStart) || 0)} ` : ''}{s.customerName?.split(' ')[0] || '—'}
                  </div>
                ))}
              </div>
              {day.count > 5 && (
                <div className="text-14 text-[color:var(--text-secondary)] mt-1">
                  +{day.count - 5} more
                </div>
              )}

              {/* Zone dots show density */}
              {Object.keys(day.zones || {}).length > 0 && (
                <div className="flex gap-1 mt-2 flex-wrap">
                  {Object.entries(day.zones).map(([zone, count]) => (
                    <span
                      key={zone}
                      title={`${zone}: ${count}`}
                      className="u-dot u-dot--filled"
                    />
                  ))}
                </div>
              )}
            </button>
          );
        })}
        </div>
      </div>

      {/* Week summary bar */}
      <Card>
        <CardBody className="py-3 px-5 flex items-center justify-center gap-6 text-14 text-[color:var(--text-secondary)]">
          <span>
            <strong className="u-nums text-[color:var(--text-primary)] font-medium">{totalServices}</strong>{' '}
            services this week
          </span>
          <span className="u-hairline w-px h-4 bg-[var(--border-default)]" aria-hidden />
          <span>
            <strong className="u-nums text-[color:var(--text-primary)] font-medium">{completedServices}</strong>{' '}
            completed
          </span>
        </CardBody>
      </Card>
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
        'min-w-0 text-left min-h-[60px] md:min-h-[120px] p-1 md:p-1.5 transition-colors u-focus-ring cursor-pointer',
        day.isToday ? 'bg-[var(--waves-ice)]' : 'bg-[var(--surface-primary)] hover:bg-[var(--surface-hover)]',
        !day.isCurrentMonth && 'opacity-40',
        isOver && 'ring-2 ring-[var(--waves-ocean)] ring-inset'
      )}
      style={di < 6 ? { borderRight: '1px solid var(--border-default)' } : undefined}
    >
      {/* Day number */}
      <div className="flex flex-col md:flex-row items-center justify-between gap-0.5 mb-1">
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

      {/* Phones show totals. Wider cells also show individual visits. */}
      <div className="hidden md:block space-y-1">
        {day.services.slice(0, 6).map((s) => (
          <div key={s.id} className="flex items-center gap-1">
            <MonthServiceChip service={{ ...s, scheduledDate: day.date }} onViewCustomer={onViewCustomer} />
            <VisitDetailsButton service={{ ...s, scheduledDate: day.date }} />
          </div>
        ))}
      </div>
      {day.count > 6 && (
        <div className="hidden md:block text-14 text-[color:var(--text-secondary)] mt-1">
          +{day.count - 6} more
        </div>
      )}
    </div>
  );
}

export function MonthViewV2({ date, onDateClick, onViewCustomer, refreshKey = 0 }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [optimistic, setOptimistic] = useState(null);
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(null);
  // Latest-wins guard: reload is also called after a reschedule commit, so
  // rapid month navigation (or a retry racing an in-flight fetch) can have
  // overlapping requests — only the newest one may write state.
  const reloadSeqRef = useRef(0);

  const yearMonth = date.slice(0, 7); // "2026-04"

  const reload = useCallback(() => {
    const seq = ++reloadSeqRef.current;
    setOptimistic(null);
    setError(false);
    return adminFetch(`/admin/schedule/month?month=${yearMonth}`)
      .then((res) => {
        if (reloadSeqRef.current !== seq) return res;
        setData(res); setLoading(false);
        return res;
      })
      .catch(() => {
        if (reloadSeqRef.current !== seq) return;
        setError(true); setLoading(false);
      });
  }, [yearMonth]);

  useEffect(() => {
    setLoading(true);
    reload();
    // refreshKey: host page bumps it after out-of-band reschedules (e.g. the
    // sidebar's Reschedule modal) so the month payload doesn't go stale.
  }, [reload, refreshKey]);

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

  const commitReschedule = useCallback(async ({ notificationType, scope, seriesAck, seriesAckIds, target }) => {
    if (!pending) return;
    const { svc } = pending;
    // A time tapped in the confirm's open-times list replaces the drop.
    const [toDate, newWindow] = target ? [target.date, target.window] : [pending.toDate, pending.newWindow];
    setBusy(true);
    try {
      const notifyCustomer = notificationType === 'sms';
      const result = await adminFetch(`/admin/dispatch/${svc.id}/reschedule`, {
        method: 'POST',
        body: JSON.stringify({
          newDate: toDate,
          newWindow,
          reasonCode: 'dispatch_drag',
          reasonText: 'Rescheduled via drag-and-drop on month grid',
          notifyCustomer,
          scope: scope || 'this_only',
          // Collective-move ack (GATE_ADMIN_COLLECTIVE_MOVE): the modal showed the
          // previewed set; the server binds this move to it.
          ...(seriesAck === true ? { seriesAck: true, seriesAckIds } : {}),
        }),
      });
      if (notifyCustomer && result?.notificationSent === false) {
        showScheduleSaveNotice(`Appointment moved, but SMS notification failed: ${result.notificationError || 'customer was not notified'}`);
      }
      // Advisory schedule-overlap notes — the move committed (conflicts no
      // longer block staff saves); say what now stacks.
      if (Array.isArray(result?.warnings) && result.warnings.length) {
        showScheduleSaveNotice(`Moved.\n\n${result.warnings.join('\n\n')}`);
      }
      await reload();
      setPending(null);
    } catch (err) {
      // A refused collective-move ack carries a refreshed preview — the modal
      // re-renders it and stays open; nothing moved, nothing to revert.
      if (parseSeriesAckError(err)?.code === SERIES_ACK_REQUIRED) throw err;
      showScheduleSaveNotice('Reschedule failed: ' + apiErrorMessage(err));
      setOptimistic(null);
      setPending(null);
    } finally {
      setBusy(false);
    }
  }, [pending, reload]);

  const cancelReschedule = useCallback(() => {
    setOptimistic(null);
    setPending(null);
  }, []);

  const viewData = optimistic || data;

  if (loading) return <div className="py-10 text-center text-14 text-[color:var(--text-secondary)]">Loading calendar…</div>;
  if (error) return <CalendarLoadError label="calendar" onRetry={() => { setLoading(true); reload(); }} />;
  if (!viewData?.weeks) return null;

  const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const { summary } = viewData;

  const SUMMARY_STATS = [
    { label: 'Total Services', value: summary.totalServices },
    { label: 'Completed', value: summary.completed },
    { label: 'Pending', value: summary.pending },
    { label: 'Unique Customers', value: summary.uniqueCustomers },
  ];

  return (
    // On a phone the calendar comes first and the summary follows it (order-1).
    <div className="flex flex-col">
      <div className="order-1 mt-4 grid grid-cols-2 gap-3 md:order-none md:mt-0 md:mb-4 md:grid-cols-4">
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
      {Object.keys(summary.byCategory || {}).length > 0 && (
        <div className="order-1 mt-4 flex flex-wrap gap-2 md:order-none md:mt-0 md:mb-4">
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

      {/* Calendar grid — drag blocks to reschedule across days */}
      <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={onDragEnd}>
        <div className="-mx-4 md:mx-0 md:overflow-visible overflow-x-auto">
        <Card className="overflow-hidden md:min-w-0">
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
            <div
              key={wi}
              className="grid grid-cols-7"
              style={wi < viewData.weeks.length - 1 ? { borderBottom: '1px solid var(--border-default)' } : undefined}
            >
              {week.map((day, di) => (
                <MonthDayCell key={day.date} day={day} di={di} onDateClick={onDateClick} onViewCustomer={onViewCustomer} />
              ))}
            </div>
          ))}
        </Card>
        </div>
        {busy && (
          <div className="mt-2 text-14 text-[color:var(--text-secondary)] text-center">Saving…</div>
        )}
      </DndContext>

      <RescheduleConfirmModal
        open={!!pending}
        customerName={pending?.svc?.customerName}
        fromDate={pending?.fromDate || ''}
        fromMinutes={pending?.fromMinutes}
        toDate={pending?.toDateLabel || ''}
        toMinutes={pending?.toMinutes}
        isRecurring={!!pending?.svc?.isRecurring}
        serviceId={pending?.svc?.id}
        toWindow={pending?.newWindow}
        customerId={pending?.svc?.customerId || pending?.svc?.customer_id}
        durationMinutes={pending?.svc ? monthMoveDurationMinutes(pending.svc) : undefined}
        technicianId={pending?.svc?.technicianId || pending?.svc?.technician_id || undefined}
        pickTimes
        onConfirm={commitReschedule}
        onCancel={cancelReschedule}
      />

      {/* Tech workload for the month */}
      {Object.keys(summary.byTech || {}).length > 0 && (
        <Card className="order-1 mt-4 md:order-none">
          <CardBody className="p-4">
            <div className="text-14 font-medium text-[color:var(--text-secondary)] mb-3">
              Tech Workload — {viewData.monthName}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {Object.entries(summary.byTech)
                .sort(([, a], [, b]) => b - a)
                .map(([tech, count]) => {
                  const pct = summary.totalServices
                    ? Math.round((count / summary.totalServices) * 100)
                    : 0;
                  return (
                    <div
                      key={tech}
                      className="rounded-sm bg-[var(--surface-primary)] p-3"
                      style={{ border: '1px solid var(--border-default)' }}
                    >
                      <div className="flex items-baseline justify-between">
                        <div className="text-14 font-medium text-[color:var(--text-primary)]">{tech}</div>
                        <span className="u-nums text-14 font-medium text-[color:var(--text-primary)]">
                          {count}
                        </span>
                      </div>
                      <div className="mt-2 h-1.5 waves-progress-track overflow-hidden">
                        <div
                          className="h-full waves-progress-fill transition-all"
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
            </div>
          </CardBody>
        </Card>
      )}
    </div>
  );
}

export default { ViewModeSelectorV2, WeekViewV2, MonthViewV2 };
