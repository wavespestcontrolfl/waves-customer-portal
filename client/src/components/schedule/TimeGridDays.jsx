// admin-ui-standard: v1
import VisitDetailsButton from './VisitDetailsButton';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
// Multi-day time grid (5-day or 7-day Week views).
// Each column is a calendar day; appointments stack inside their column at
// their windowStart time. Drag a block to a new (day, time) cell to
// reschedule. Click a block to open the existing edit modal.
//
// Uses the existing reschedule endpoint:
//   POST /admin/dispatch/:id/reschedule { newDate, newWindow, reasonCode, reasonText, notifyCustomer }
import { useMemo, useState, useCallback, useEffect, useRef } from 'react';
import {
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  useDndContext,
  pointerWithin,
} from '@dnd-kit/core';
import { Check, ChevronLeft, ChevronRight, CloudRain, Leaf } from 'lucide-react';
import { Button, cn } from '../ui';
import RescheduleConfirmModal from './RescheduleConfirmModal';
import { SERIES_ACK_REQUIRED, apiErrorMessage, parseSeriesAckError } from './seriesMove';
import { etStartOfWeek } from '../../lib/timezone';
import { useBoardOpenTimes, LitHours } from './BoardOpenTimes';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

// Grid runs 6am–8pm; every displayed row is bookable — on the hour, ending
// by DAY_END_HOUR, no earliest-start floor — same rules as TimeGridDay and
// the server's window validator (scheduling/window-rules.js).
const DAY_START_HOUR = 6;
const DAY_END_HOUR = 20;
const SLOT_MIN = 30;
const SLOT_HEIGHT = 32;
const SLOT_COUNT = ((DAY_END_HOUR - DAY_START_HOUR) * 60) / SLOT_MIN;
const GRID_HEIGHT = SLOT_COUNT * SLOT_HEIGHT;
const DAY_HEADER_HEIGHT = 36;
const ANYTIME_HEADER_HEIGHT = 60;
const COLUMN_HEADER_HEIGHT = DAY_HEADER_HEIGHT + ANYTIME_HEADER_HEIGHT;
// Tightened from 160 → 130 so the full Mon→Sun Week fits more often
// without horizontal scroll on a typical desktop viewport (sidebar +
// content padding + collapsed unassigned rail leave ~870px for 7
// columns + 64px time axis).
const COL_MIN_WIDTH = 130;
const TIME_AXIS_WIDTH = 64;

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      throw new Error(text || `${r.status} ${r.statusText}`);
    }
    return r.json();
  });
}

function parseHHMM(s) {
  if (!s || typeof s !== 'string') return null;
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  const hh = parseInt(m[1], 10);
  const mm = parseInt(m[2], 10);
  if (isNaN(hh) || isNaN(mm)) return null;
  return hh * 60 + mm;
}

function minutesToHHMM(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function minutesToLabel(min) {
  const h24 = Math.floor(min / 60);
  const m = min % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const ap = h24 < 12 ? 'AM' : 'PM';
  return m === 0 ? `${h12} ${ap}` : `${h12}:${String(m).padStart(2, '0')}`;
}

// "2026-04-21" → "04/21"  (zero-padded MM/DD for the day header).
function formatMonthDay(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return '';
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[2]}/${m[3]}` : '';
}

// Exception-based rain chip for the day header. Renders ONLY at ≥40% —
// amber below 50, alert-red at ≥50 (same thresholds as DispatchPageV2's
// weather bar: >40 rain alert, >50 spray hold). Below 40 / null → nothing.
function DayRainChip({ rainChance }) {
  if (rainChance == null || rainChance < 40) return null;
  return (
    <span
      className={cn(
        'inline-flex items-center gap-0.5 shrink-0 rounded-full px-1.5 py-px text-14 u-nums font-medium',
        rainChance >= 50 ? 'bg-alert-bg text-alert-fg' : 'bg-amber-50 text-amber-800',
      )}
      title={`${rainChance}% chance of rain`}
    >
      <CloudRain size={14} strokeWidth={1.75} aria-hidden="true" />
      {rainChance}%
    </span>
  );
}

function minutesToTopPx(min) {
  return ((min - DAY_START_HOUR * 60) / SLOT_MIN) * SLOT_HEIGHT;
}

// Prefer the actual window (windowEnd - windowStart) since the DB's
// estimated_duration_minutes column is often null. Falls back to 30.
function effectiveDuration(svc) {
  if (svc?.estimatedDuration && svc.estimatedDuration > 0) return svc.estimatedDuration;
  const start = parseHHMM(svc?.windowStart);
  const end = parseHHMM(svc?.windowEnd);
  if (start != null && end != null && end > start) return end - start;
  return 30;
}

// The week with `svc` moved from `fromDate` to `toDate` at `toMin`: what a
// drop shows before the save, and what a saved move shows until the refresh.
function weekWithMove(week, svc, fromDate, toDate, toMin) {
  const dur = effectiveDuration(svc);
  const updatedSvc = {
    ...svc,
    windowStart: minutesToHHMM(toMin),
    windowEnd: minutesToHHMM(toMin + dur),
  };
  const days = (week?.days || []).map((d) => {
    if (d.date === fromDate && d.date === toDate) {
      return {
        ...d,
        services: d.services.map((s) => (s.id === svc.id ? updatedSvc : s)),
      };
    }
    if (d.date === fromDate) {
      const filtered = d.services.filter((s) => s.id !== svc.id);
      return { ...d, services: filtered, count: filtered.length };
    }
    if (d.date === toDate) {
      const added = [...d.services, updatedSvc];
      return { ...d, services: added, count: added.length };
    }
    return d;
  });
  return { ...week, days };
}

// Flat-color appointment blocks. Mirrors TimeGridDay's palette so the
// week/5-day grid reads identically to the single-day swimlane view.
function statusBlockClasses(status) {
  switch (status) {
    case 'completed': return 'bg-zinc-200 text-zinc-500';
    case 'skipped':   return 'bg-alert-bg text-alert-fg';
    case 'on_site':   return 'bg-zinc-900 text-white';
    case 'en_route':  return 'text-white';
    case 'confirmed': return 'text-white';
    default:          return 'text-white';
  }
}

function statusBlockFill(status) {
  switch (status) {
    case 'en_route':  return '#1E40AF';
    case 'on_site':   return null;
    case 'completed': return null;
    case 'skipped':   return null;
    case 'confirmed': return '#3B82F6';
    default:          return '#3B82F6';
  }
}

function isLawnService(service) {
  return /lawn|turf/.test(String(service?.serviceType || '').toLowerCase());
}

function serviceDisplayName(service) {
  return service?.serviceTypeDisplay || service?.serviceType || '';
}

// Greedy interval-scheduling lane layout: overlapping services share a
// cluster; within a cluster each goes into the first lane whose last
// assigned service ends at or before this one starts.
function computeLanes(services) {
  const result = new Map();
  const items = services
    .map((s) => {
      const start = parseHHMM(s.windowStart);
      const endRaw = parseHHMM(s.windowEnd);
      const dur = effectiveDuration(s);
      const end = endRaw != null ? endRaw : (start != null ? start + dur : null);
      // Lanes are computed from the DISPLAYED interval (see the render
      // clip): a visit that starts before the grid's first row is clipped to
      // the part that falls inside the grid; one wholly before it collapses
      // to a compact block pinned on the first row. Two such pinned blocks
      // overlap on screen even when their real times don't, so they get
      // separate lanes.
      const rawStart = start ?? 0;
      const rawEnd = end ?? rawStart + 30;
      const dispStart = Math.max(rawStart, DAY_START_HOUR * 60);
      return { svc: s, start: dispStart, end: Math.max(rawEnd, dispStart + SLOT_MIN) };
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);

  const clusters = [];
  items.forEach((item) => {
    let cluster = clusters.find((c) =>
      c.items.some((x) => x.start < item.end && x.end > item.start)
    );
    if (!cluster) {
      cluster = { items: [] };
      clusters.push(cluster);
    }
    cluster.items.push(item);
  });

  clusters.forEach((cluster) => {
    const lanes = [];
    cluster.items.forEach((item) => {
      let laneIdx = lanes.findIndex((e) => e <= item.start);
      if (laneIdx === -1) { laneIdx = lanes.length; lanes.push(item.end); }
      else { lanes[laneIdx] = item.end; }
      result.set(item.svc.id, { laneIdx, laneCount: 0 });
    });
    const laneCount = lanes.length;
    cluster.items.forEach((item) => {
      result.get(item.svc.id).laneCount = laneCount;
    });
  });

  return result;
}

// Completed visit whose closeout (invoice / report / completion text) is
// still owed — the dispatch page's owesCompletion predicate decides. The
// block / rail item click already routes through the completion-aware
// onEdit, so the chip is the cue, not the control (Codex #3799 pre-push).
function CloseoutOwedChip() {
  return (
    <span className="inline-flex items-center h-4 px-1 rounded-xs bg-alert-bg text-alert-fg text-10 font-medium uppercase tracking-label whitespace-nowrap">
      Closeout owed
    </span>
  );
}

// The customer name (opens the profile), closeout-owed chip and prepaid chip,
// shared by the week-grid block and the unassigned-rail card. `showPrepaid` is
// off on blocks too short to carry the chip.
function VisitNameRow({ service, onViewCustomer, owesCompletion, showPrepaid = true }) {
  const customerId = service.customerId || service.customer_id;
  return (
    <div className="flex items-center gap-1 min-w-0">
      <button
        type="button"
        onPointerDown={(e) => e.stopPropagation()}
        onClick={(e) => {
          e.stopPropagation();
          if (customerId) onViewCustomer?.(service);
        }}
        className={cn(
          'text-left text-14 leading-tight font-medium truncate u-focus-ring rounded-[3px]',
          'text-inherit bg-transparent border-0 p-0 cursor-pointer'
        )}
        title={customerId ? 'Open customer profile' : undefined}
      >
        {service.customerName || 'Unassigned'}
      </button>
      <VisitDetailsButton service={service} />
      {owesCompletion?.(service) && <CloseoutOwedChip />}
      {showPrepaid && service.prepaidAmount != null && Number(service.prepaidAmount) > 0 && (
        <span
          className="inline-flex items-center shrink-0 rounded-full uppercase tracking-label font-medium"
          style={{ height: 18, padding: '0 6px', background: '#DCFCE7', color: '#166534', fontSize: 14 }}
          title="Prepaid"
        >$</span>
      )}
    </div>
  );
}

const OPEN_COMPLETE_BLOCKED_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show']);

function AppointmentQuickActions({ service, onComplete, onTreatmentPlan }) {
  const canComplete = Boolean(onComplete) && !OPEN_COMPLETE_BLOCKED_STATUSES.has(String(service?.status || ''));
  const showLawn = isLawnService(service) && Boolean(onTreatmentPlan);
  if (!canComplete && !showLawn) return null;
  return (
    <div className="absolute top-0.5 right-0.5 flex items-center gap-0.5">
      {canComplete && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onComplete(service);
          }}
          className="h-5 w-5 inline-flex items-center justify-center rounded-xs bg-zinc-900/90 text-white border-hairline border-white/25 u-focus-ring"
          title="Complete visit"
          aria-label={`Complete ${service.customerName || 'visit'}`}
        >
          <Check size={12} strokeWidth={2.2} />
        </button>
      )}
      {showLawn && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onTreatmentPlan(service);
          }}
          className="h-5 w-5 inline-flex items-center justify-center rounded-xs bg-white/90 text-zinc-800 border-hairline border-zinc-300 u-focus-ring"
          title="Treatment plan"
          aria-label="Open treatment plan"
        >
          <Leaf size={12} strokeWidth={1.75} />
        </button>
      )}
    </div>
  );
}

function AppointmentBlock({ service, top, height, laneIdx = 0, laneCount = 1, onEdit, onComplete, onTreatmentPlan, onViewCustomer, owesCompletion }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `svc-${service.id}`,
    data: { service },
  });

  const dragStyle = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : {};
  // Visit labels sit at the 14px readability floor. A block shorter than an
  // hour (under two 32px slots) cannot stack time / name / service at 14px
  // without clipping, so the time shares the name's row there; the full text
  // stays on the block's title either way. Hour-plus blocks stack as before.
  const compact = height < SLOT_HEIGHT * 2;

  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onClick={(e) => {
        if (isDragging) return;
        e.stopPropagation();
        onEdit?.(service);
      }}
      className={cn(
        'absolute px-1.5 py-0.5 rounded-[3px] cursor-grab active:cursor-grabbing select-none overflow-hidden text-14 leading-tight u-focus-ring',
        statusBlockClasses(service.status),
        isDragging && 'opacity-90 z-50 shadow-2xl ring-2 ring-zinc-900',
      )}
      style={{
        top,
        height: Math.max(height, SLOT_HEIGHT - 2),
        left: `calc(${laneIdx * (100 / laneCount)}% + 2px)`,
        width: `calc(${100 / laneCount}% - 4px)`,
        background: statusBlockFill(service.status) || undefined,
        ...dragStyle,
      }}
      title={`${service.customerName || 'Unassigned'} · ${serviceDisplayName(service)} · ${service.windowStart || ''}${service.technicianName ? ' · ' + service.technicianName : ''}`}
    >
      <div className={compact ? 'flex items-center gap-1' : undefined}>
        <div className={cn('opacity-90 truncate', compact && 'shrink-0')}>
          {(() => {
            const min = parseHHMM(service.windowStart);
            return min == null ? '' : minutesToLabel(min);
          })()}
        </div>
        <VisitNameRow
          service={service}
          onViewCustomer={onViewCustomer}
          owesCompletion={owesCompletion}
          showPrepaid={!compact}
        />
      </div>
      <AppointmentQuickActions service={service} onComplete={onComplete} onTreatmentPlan={onTreatmentPlan} />
      {height > SLOT_HEIGHT && (
        <div className="opacity-80 truncate">
          {serviceDisplayName(service)}{service.technicianName ? ` · ${service.technicianName}` : ''}
        </div>
      )}
    </div>
  );
}

// A drop on a half-hour visual row snaps DOWN to its hour.
export function snapSlotIdxToHourMin(slotIdx) {
  return DAY_START_HOUR * 60 + Math.floor((slotIdx * SLOT_MIN) / 60) * 60;
}

// Bookable only if a `durationMin` visit starting there ends by 8 PM.
export function isBookableSlotIdx(slotIdx, durationMin = 60) {
  const startMin = snapSlotIdxToHourMin(slotIdx);
  const dur = Number.isFinite(durationMin) && durationMin > 0 ? durationMin : 60;
  return startMin + dur <= DAY_END_HOUR * 60;
}

function SlotDroppable({ date, slotIdx, onCreateStart }) {
  const slotMin = snapSlotIdxToHourMin(slotIdx);
  const { active } = useDndContext();
  const activeSvc = active?.data?.current?.service;
  const bookable = isBookableSlotIdx(slotIdx, activeSvc ? effectiveDuration(activeSvc) : 60);
  const { setNodeRef, isOver } = useDroppable({
    id: `slot-${date}-${slotIdx}`,
    data: { date, slotMin },
    disabled: !bookable,
  });
  const isHour = slotIdx % 2 === 0;
  return (
    <div
      ref={bookable ? setNodeRef : undefined}
      onPointerDown={onCreateStart && bookable ? (e) => onCreateStart(e, slotIdx) : undefined}
      aria-disabled={bookable ? undefined : true}
      data-slot-min={slotMin}
      className={cn(
        'transition-colors',
        bookable && isOver && 'bg-zinc-100',
        bookable && onCreateStart && 'cursor-crosshair',
        !bookable && 'bg-zinc-50 cursor-not-allowed',
      )}
      style={{
        height: SLOT_HEIGHT,
        borderTop: `1px solid ${isHour ? '#E4E4E7' : '#F4F4F5'}`,
      }}
    />
  );
}

function AnytimeStrip({ services, dayLabel, scheduledDate, onEdit, onTreatmentPlan, onViewCustomer, owesCompletion }) {
  return (
    <div
      className="px-2 py-1.5 bg-zinc-50 flex flex-col gap-1 overflow-y-auto"
      style={{ height: ANYTIME_HEADER_HEIGHT, borderBottom: '1px solid #E4E4E7' }}
    >
      {services.length > 0 && (
        <div className="text-14 uppercase tracking-label text-ink-tertiary">
          Any time
        </div>
      )}
      {services.map((svc) => (
        <RailItem
          key={svc.id}
          service={{ ...svc, scheduledDate }}
          dayLabel={dayLabel}
          onEdit={onEdit}
          onTreatmentPlan={onTreatmentPlan}
          onViewCustomer={onViewCustomer} owesCompletion={owesCompletion}
        />
      ))}
    </div>
  );
}

function DayColumn({ day, onEdit, onComplete, onTreatmentPlan, onViewCustomer, owesCompletion, onCreateSlot, fits = null, best = null }) {
  // Unassigned services render in the UnassignedRail; assigned flexible
  // services render above the timed grid so they are still visible.
  const assignedServices = (day.services || []).filter((s) => s.technicianId);
  const services = assignedServices.filter((s) => parseHHMM(s.windowStart) != null);
  const anytimeServices = assignedServices.filter((s) => parseHHMM(s.windowStart) == null);
  const gridRef = useRef(null);
  const [sel, setSel] = useState(null); // { startIdx, endIdx } during drag-to-select
  const selRef = useRef(sel);
  useEffect(() => { selRef.current = sel; }, [sel]);

  const handleCreateStart = useCallback((e, slotIdx) => {
    if (e.button !== 0) return;
    if (!onCreateSlot) return;
    e.preventDefault();
    setSel({ startIdx: slotIdx, endIdx: slotIdx });
    const gridEl = gridRef.current;
    if (!gridEl) return;
    const onMove = (ev) => {
      const rect = gridEl.getBoundingClientRect();
      const y = Math.max(0, Math.min(rect.height - 1, ev.clientY - rect.top));
      const idx = Math.min(SLOT_COUNT - 1, Math.max(0, Math.floor(y / SLOT_HEIGHT)));
      setSel((prev) => (prev ? { ...prev, endIdx: idx } : prev));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      const cur = selRef.current;
      setSel(null);
      if (!cur) return;
      const lo = Math.min(cur.startIdx, cur.endIdx);
      const hi = Math.max(cur.startIdx, cur.endIdx);
      // Hour-aligned block clamped to the grid day (6 AM – 8 PM).
      const startMin = Math.max(snapSlotIdxToHourMin(lo), DAY_START_HOUR * 60);
      const endMin = Math.min(
        DAY_END_HOUR * 60,
        Math.max(startMin + 60, Math.ceil(((hi + 1) * SLOT_MIN) / 60) * 60 + DAY_START_HOUR * 60),
      );
      if (endMin - startMin < 60) return;
      onCreateSlot({
        date: day.date,
        windowStart: minutesToHHMM(startMin),
        windowEnd: minutesToHHMM(endMin),
      });
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }, [onCreateSlot, day.date]);

  const selTop = sel ? Math.min(sel.startIdx, sel.endIdx) * SLOT_HEIGHT : 0;
  const selHeight = sel
    ? (Math.max(sel.startIdx, sel.endIdx) - Math.min(sel.startIdx, sel.endIdx) + 1) * SLOT_HEIGHT
    : 0;

  return (
    <div
      className="flex-1 relative"
      style={{ minWidth: COL_MIN_WIDTH, borderRight: '1px solid #E4E4E7' }}
    >
      <div
        className="sticky top-0 z-10 bg-white px-3 py-2 text-14 text-zinc-500 flex items-center justify-between"
        style={{ height: DAY_HEADER_HEIGHT, borderBottom: '1px solid #E4E4E7' }}
      >
        <span className="flex items-center gap-1.5 min-w-0">
          <span className="truncate">
            {day.dayOfWeek} {formatMonthDay(day.date)}
          </span>
          <DayRainChip rainChance={day.rainChance} />
        </span>
        <span className="u-nums text-14 text-zinc-400">{assignedServices.length}</span>
      </div>
      <AnytimeStrip
        services={anytimeServices}
        dayLabel={`${day.dayOfWeek} ${day.dayNum}`}
        scheduledDate={day.date}
        onEdit={onEdit}
        onTreatmentPlan={onTreatmentPlan}
        onViewCustomer={onViewCustomer} owesCompletion={owesCompletion}
      />
      <div ref={gridRef} className="relative" style={{ height: GRID_HEIGHT }}>
        {Array.from({ length: SLOT_COUNT }).map((_, idx) => (
          <SlotDroppable
            key={idx}
            date={day.date}
            slotIdx={idx}
            onCreateStart={onCreateSlot ? handleCreateStart : undefined}
          />
        ))}
        {/* While a visit is dragged, the hours that fit it on its own route this day. */}
        {fits && <LitHours fits={fits} best={best} minutesToTopPx={minutesToTopPx} hourHeight={(60 / SLOT_MIN) * SLOT_HEIGHT} />}
        {sel && (
          <div
            className="absolute left-0 right-0 pointer-events-none"
            style={{
              top: selTop,
              height: selHeight,
              background: 'rgba(24, 24, 27, 0.08)',
              borderLeft: '2px solid #18181B',
            }}
          />
        )}
        {(() => {
          const lanes = computeLanes(services);
          return services.map((svc) => {
            const startMin = parseHHMM(svc.windowStart);
            if (startMin == null || startMin >= DAY_END_HOUR * 60) return null;
            // A visit timed before the grid's first row (there is no server
            // floor any more) is never dropped: one that CROSSES the first
            // row is clipped to its visible portion (05:00–07:00 draws as
            // 06:00–07:00, so it can't fake an overlap with a real 07:00
            // visit); one wholly before it is a compact block pinned on the
            // first row. The block still carries its real window label.
            const dur = effectiveDuration(svc);
            const dispStart = Math.max(startMin, DAY_START_HOUR * 60);
            const dispEnd = Math.max(startMin + dur, dispStart + SLOT_MIN);
            const top = minutesToTopPx(dispStart);
            const height = ((dispEnd - dispStart) / SLOT_MIN) * SLOT_HEIGHT;
            const lane = lanes.get(svc.id) || { laneIdx: 0, laneCount: 1 };
            return (
              <AppointmentBlock
                key={svc.id}
                service={{ ...svc, scheduledDate: day.date }}
                top={top}
                height={height}
                laneIdx={lane.laneIdx}
                laneCount={lane.laneCount}
                onEdit={onEdit} onComplete={onComplete}
                onTreatmentPlan={onTreatmentPlan}
                onViewCustomer={onViewCustomer} owesCompletion={owesCompletion}
              />
            );
          });
        })()}
      </div>
    </div>
  );
}

function TimeAxis({ headerHeight }) {
  return (
    <div
      className="bg-white sticky left-0 z-20"
      style={{ width: TIME_AXIS_WIDTH, borderRight: '1px solid #E4E4E7' }}
    >
      <div
        className="bg-white"
        style={{ height: headerHeight, borderBottom: '1px solid #E4E4E7' }}
      />
      <div className="relative" style={{ height: GRID_HEIGHT }}>
        {Array.from({ length: SLOT_COUNT }).map((_, idx) => {
          const min = DAY_START_HOUR * 60 + idx * SLOT_MIN;
          if (min % 60 !== 0) return null;
          return (
            <div
              key={idx}
              className="absolute right-0 pr-2 text-14 u-nums text-zinc-500"
              style={{ top: idx * SLOT_HEIGHT - 10, height: SLOT_HEIGHT }}
            >
              {minutesToLabel(min)}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function RailItem({ service, dayLabel, onEdit, onTreatmentPlan, onViewCustomer, owesCompletion }) {
  const { attributes, listeners, setNodeRef, transform, isDragging } = useDraggable({
    id: `svc-${service.id}`,
    data: { service },
  });
  const dragStyle = transform
    ? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
    : {};
  const startMin = parseHHMM(service.windowStart);
  const timeLabel = startMin != null ? minutesToLabel(startMin) : 'Any time';
  return (
    <div
      ref={setNodeRef}
      {...attributes}
      {...listeners}
      onClick={(e) => {
        if (isDragging) return;
        e.stopPropagation();
        onEdit?.(service);
      }}
      className={cn(
        'px-2 py-2 rounded-[3px] cursor-grab active:cursor-grabbing select-none text-14 leading-tight u-focus-ring',
        statusBlockClasses(service.status),
        isDragging && 'opacity-90 z-50 shadow-2xl ring-2 ring-zinc-900',
      )}
      style={{ background: statusBlockFill(service.status) || undefined, border: `1px solid ${statusBlockFill(service.status) || '#E4E4E7'}`, ...dragStyle }}
      title={`${service.customerName || 'Unassigned'} · ${serviceDisplayName(service)} · ${dayLabel} ${timeLabel}`}
    >
      <div className="u-nums opacity-90 mb-0.5">
        {dayLabel} · {timeLabel}
      </div>
      <VisitNameRow service={service} onViewCustomer={onViewCustomer} owesCompletion={owesCompletion} />
      {serviceDisplayName(service) && (
        <div className="truncate opacity-90">{serviceDisplayName(service)}</div>
      )}
      {isLawnService(service) && onTreatmentPlan && (
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onTreatmentPlan(service);
          }}
          className="mt-1 h-7 w-full inline-flex items-center justify-center gap-1 rounded-xs bg-zinc-900 text-white text-14 uppercase tracking-label u-focus-ring"
        >
          <Leaf size={12} strokeWidth={1.75} />
          Plan
        </button>
      )}
    </div>
  );
}

function UnassignedRail({ items, onEdit, onTreatmentPlan, onViewCustomer, owesCompletion, collapsed, onToggleCollapsed }) {
  const { setNodeRef, isOver } = useDroppable({
    id: 'rail-unassigned',
    data: { target: 'rail' },
  });
  return (
    <div
      ref={setNodeRef}
      className={cn(
        'bg-zinc-50 flex-shrink-0 sticky left-0 z-30 transition-all',
        isOver && 'bg-zinc-100',
      )}
      style={{ width: collapsed ? 36 : 180, borderRight: '1px solid #E4E4E7' }}
    >
      <div
        className="sticky top-0 z-10 bg-zinc-50 flex items-center justify-between gap-2"
        style={{
          height: 36,
          padding: collapsed ? '0' : '0 12px',
          borderBottom: '1px solid #E4E4E7',
        }}
      >
        {collapsed ? (
          <button
            type="button"
            onClick={onToggleCollapsed}
            className="w-full h-full flex items-center justify-center text-ink-tertiary hover:text-zinc-900 u-focus-ring"
            title={`Expand unassigned (${items.length})`}
            aria-label="Expand unassigned"
          >
            <ChevronRight size={14} />
          </button>
        ) : (
          <>
            <span className="uppercase tracking-label text-ink-tertiary font-medium text-14">Unassigned</span>
            <div className="flex items-center gap-2">
              {/* Count rendered in waves-blue + bold so the dispatcher can
                  spot a non-zero unassigned backlog at a glance. */}
              <span className="u-nums text-14 font-bold text-waves-blue" style={{ color: '#2E7DB3' }}>{items.length}</span>
              <button
                type="button"
                onClick={onToggleCollapsed}
                className="text-ink-tertiary hover:text-zinc-900 u-focus-ring p-0.5 -mr-1"
                title="Collapse unassigned"
                aria-label="Collapse unassigned"
              >
                <ChevronLeft size={14} />
              </button>
            </div>
          </>
        )}
      </div>
      {!collapsed && (
        items.length === 0 ? (
          <div className="px-3 py-6 text-14 text-ink-tertiary text-center">
            Drop here to unassign
          </div>
        ) : (
          <div className="px-2 py-2 flex flex-col gap-1.5">
            {items.map(({ service, dayLabel }) => (
              <RailItem
                key={service.id}
                service={service}
                dayLabel={dayLabel}
                onEdit={onEdit}
                onTreatmentPlan={onTreatmentPlan}
                onViewCustomer={onViewCustomer} owesCompletion={owesCompletion}
              />
            ))}
          </div>
        )
      )}
    </div>
  );
}

// Mon→Sun week start. ET-safe — see lib/timezone.etStartOfWeek.
const startOfWeek = etStartOfWeek;

export default function TimeGridDays({
  date,           // anchor date (any day in the visible range)
  dayCount = 7,   // 1 (Day) | 5 (Mon–Fri) | 7 (Mon–Sun)
  selectedDate,   // optional — highlight this day
  onEdit, onComplete,
  onTreatmentPlan,
  onViewCustomer,
  owesCompletion, // (service) => bool — completed visit still owing its closeout
  onChange,
  onDateClick,
  onCreateSlot,
  onStatsChange,  // receives aggregated stats (totalCount, completedCount, …) for the visible range
  refreshKey = 0, // bump to force a week-fetch refresh from the parent
  hideUnassignedRail = false,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const [retryKey, setRetryKey] = useState(0);
  const [optimistic, setOptimistic] = useState(null);
  // The one status line under the grid: { text, retry? }. 'Saving…' while a
  // write is in flight; after a write COMMITTED but the week read failed it
  // says so and offers a refresh-only retry (the committed result stays shown).
  const [status, setStatus] = useState(null);
  const [pending, setPending] = useState(null);
  const [unassignedCollapsed, setUnassignedCollapsed] = useState(false);

  const monday = useMemo(() => startOfWeek(date), [date]);

  // Request generation. The week load below owns one value per week/refreshKey/
  // retry; every post-write re-read (reloadWeek) bumps it; navigating away or
  // unmounting bumps it. An async continuation applies its result only while
  // the generation it captured is still current, so a late week, refresh or
  // POST response can never land on a week the grid no longer shows.
  const genRef = useRef(0);

  useEffect(() => {
    const gen = genRef.current;
    setLoading(true);
    setLoadError(null);
    setData(null);
    setOptimistic(null);
    setStatus(null);
    adminFetch(`/admin/schedule/week?start=${monday}`)
      .then((j) => {
        if (gen !== genRef.current) return;
        setData(j);
        setLoading(false);
      })
      .catch((err) => {
        if (gen !== genRef.current) return;
        console.error(err);
        setLoadError(err);
        setLoading(false);
      });
    return () => { genRef.current += 1; };
  }, [monday, refreshKey, retryKey]);

  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 4 } }));

  const days = useMemo(() => {
    // optimistic is `{ ...data, days: [...] }` (an object) — read its days
    // array, not the wrapper, or `.slice` / `.forEach` blow up downstream.
    const all = (optimistic?.days || data?.days || []);
    if (dayCount === 1) {
      // Day view — render the single column for the selected date. The
      // /admin/schedule/week fetch returns Mon→Sun for the anchor's week,
      // so the selected day is always present.
      const selected = all.find((d) => d.date === date);
      return selected ? [selected] : (all.length ? [all[0]] : []);
    }
    if (dayCount === 5) return all.slice(0, 5);
    return all;
  }, [data, optimistic, dayCount, date]);

  // The visit in flight, and the hours that fit it on its own route across
  // the shown days (a week drop keeps the technician).
  const [dragging, setDragging] = useState(null);
  const { fits: dragFits, best: bestFit } = useBoardOpenTimes({
    service: dragging,
    durationOf: effectiveDuration,
    dates: days.map((day) => day.date),
    ownRoute: true,
  });

  // Emit aggregated stats for the visible range whenever the data shifts.
  // DispatchPageV2 uses this to render the centered stats row (services /
  // done / left / total / ETA / revenue) accurately across Day / 5-Day /
  // Week — instead of the previous behavior where the row always reflected
  // a single day's services from /admin/schedule?date=X regardless of view.
  //
  // Skip emission while the week fetch is still loading, before any data
  // has loaded, OR when the data we *do* hold belongs to a previous range
  // (the fetch for `monday` is in flight or failed and `data.startDate`
  // still points at the prior successful week). The startDate guard is
  // what stops stale totals from leaking into the stats row after a
  // failed /admin/schedule/week request when the user scrolls weeks.
  useEffect(() => {
    if (typeof onStatsChange !== 'function') return;
    if (loading || !data || data.startDate !== monday) return;
    const allServices = days.flatMap((d) => d.services || []);
    const totalCount = allServices.length;
    const completedCount = allServices.filter((s) => s.status === 'completed').length;
    const skippedCount = allServices.filter((s) => s.status === 'skipped').length;
    // Sum only the actual planned figures from the visible services. A
    // service without an estimated price/duration contributes 0 — using
    // a fallback inflates the totals (e.g. 2 priced appts at $617 read
    // as $867 once two unpriced rows added a $125 placeholder each).
    const revenue = allServices.reduce(
      (sum, s) => sum + (typeof s.estimatedPrice === 'number' ? s.estimatedPrice : 0),
      0,
    );
    // Use effectiveDuration so the badge matches how blocks actually
    // render: prefer estimatedDuration, fall back to (windowEnd -
    // windowStart), then 30. The week feed leaves
    // estimated_duration_minutes nullable, so a raw sum would read 0
    // for services whose only signal is an explicit time window.
    const totalMin = allServices.reduce((sum, s) => sum + effectiveDuration(s), 0);
    const remainingMin = allServices.reduce((sum, s) => {
      if (s.status === 'completed' || s.status === 'skipped') return sum;
      return sum + effectiveDuration(s);
    }, 0);
    onStatsChange({
      // Range identity — DispatchPageV2 validates these against its
      // current date/viewMode before rendering, so a late emission from a
      // prior range never leaks into the new range's stats row.
      startDate: monday,
      dayCount,
      totalCount,
      completedCount,
      skippedCount,
      remainingCount: totalCount - completedCount - skippedCount,
      revenue,
      totalMin,
      remainingMin,
      isSingleDay: dayCount === 1,
      services: allServices,
    });
  }, [days, dayCount, onStatsChange, loading, data, monday]);

  const unassignedList = useMemo(() => {
    const items = [];
    days.forEach((day) => {
      (day.services || []).forEach((s) => {
        if (!s.technicianId) {
          items.push({
            service: { ...s, scheduledDate: day.date },
            dayLabel: `${day.dayOfWeek} ${day.dayNum}`,
          });
        }
      });
    });
    items.sort((a, b) => {
      const aMin = parseHHMM(a.service.windowStart) ?? Infinity;
      const bMin = parseHHMM(b.service.windowStart) ?? Infinity;
      return aMin - bMin;
    });
    return items;
  }, [days]);

  const onDragEnd = useCallback((event) => {
    setDragging(null);
    const { active, over } = event;
    if (!over) return;
    const svc = active.data.current?.service;
    const drop = over.data.current;
    if (!svc || !drop) return;

    const fromDate = (data?.days || []).find((d) =>
      d.services?.some((s) => s.id === svc.id),
    )?.date;
    const fromMin = parseHHMM(svc.windowStart);
    const fromTechName = svc.technicianName || null;

    // Case A: drop onto the rail → unassign (no date/time change).
    if (drop.target === 'rail') {
      if (!svc.technicianId) return; // already unassigned, no-op
      const updatedSvc = { ...svc, technicianId: null, technicianName: null };
      const nextDays = (data?.days || []).map((d) =>
        d.date === fromDate
          ? { ...d, services: d.services.map((s) => (s.id === svc.id ? updatedSvc : s)) }
          : d,
      );
      setOptimistic({ ...data, days: nextDays });
      setPending({
        mode: 'assign',
        svc,
        toDate: fromDate,
        newWindow: null,
        fromDate,
        fromMinutes: fromMin,
        toDateLabel: fromDate,
        toMinutes: fromMin,
        technicianChange: { fromName: fromTechName, toName: null },
      });
      return;
    }

    // Case B: drop onto a date slot → reschedule (existing behavior,
    // also works when source is from the rail — tech stays unchanged).
    const toDate = drop.date;
    const toMin = drop.slotMin != null ? Math.floor(drop.slotMin / 60) * 60 : drop.slotMin;
    if (fromDate === toDate && fromMin === toMin) return;

    const dur = effectiveDuration(svc);
    // Past-day-end landings are disabled droppables; belt and braces for a
    // stale drop payload (the server would 422 it anyway).
    if (toMin == null || toMin + dur > DAY_END_HOUR * 60) return;
    const newWindow = `${minutesToHHMM(toMin)}-${minutesToHHMM(toMin + dur)}`;

    setOptimistic(weekWithMove(data, svc, fromDate, toDate, toMin));
    setPending({
      mode: 'reschedule',
      svc,
      toDate,
      newWindow,
      fromDate,
      fromMinutes: fromMin,
      toDateLabel: toDate,
      toMinutes: toMin,
      technicianChange: null,
    });
  }, [data]);

  // The one week re-read after a committed write, used by the commit path and
  // the refresh-only retry. A failed read never undoes the committed result.
  const reloadWeek = useCallback(async () => {
    const gen = ++genRef.current;
    setStatus({ text: 'Refreshing…' });
    let next = null;
    try {
      next = await adminFetch(`/admin/schedule/week?start=${monday}`);
    } catch (err) {
      console.error(err);
    }
    // Navigated away or superseded by a newer re-read: drop everything.
    if (gen !== genRef.current) return;
    if (next) setData(next);
    setStatus(next ? null : { text: 'Moved. Could not refresh the schedule.', retry: true });
    onChange?.();
  }, [monday, onChange]);

  const commitReschedule = useCallback(async ({ notificationType, scope, seriesAck, seriesAckIds, target }) => {
    if (!pending) return;
    const { mode, svc } = pending;
    // A time tapped in the confirm's open-times list replaces the drop.
    const [toDate, newWindow] = target ? [target.date, target.window] : [pending.toDate, pending.newWindow];
    const gen = genRef.current;
    setStatus({ text: 'Saving…' });
    try {
      if (mode === 'assign') {
        await adminFetch(`/admin/schedule/${svc.id}/assign`, {
          method: 'PUT',
          body: JSON.stringify({ technicianId: null }),
        });
      } else {
        const notifyCustomer = notificationType === 'sms';
        const result = await adminFetch(`/admin/dispatch/${svc.id}/reschedule`, {
          method: 'POST',
          body: JSON.stringify({
            newDate: toDate,
            newWindow,
            reasonCode: 'dispatch_drag',
            reasonText: 'Rescheduled via drag-and-drop on multi-day grid',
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
        // Advisory schedule-overlap notes — the move committed (conflicts
        // no longer block staff saves); say what now stacks.
        if (Array.isArray(result?.warnings) && result.warnings.length) {
          showScheduleSaveNotice(`Moved.\n\n${result.warnings.join('\n\n')}`);
        }
      }
    } catch (err) {
      // A refused collective-move ack carries a refreshed preview — the modal
      // re-renders it and stays open; nothing moved, nothing to revert.
      setStatus(null);
      if (parseSeriesAckError(err)?.code === SERIES_ACK_REQUIRED) throw err;
      alert('Reschedule failed: ' + apiErrorMessage(err));
      setOptimistic(null);
      setPending(null);
      return;
    }

    // The write committed. From here a failure is a failed REFRESH, never a
    // failed move: promote the committed result into the baseline (a later
    // drag, or a cancelled one, starts from it; a good refresh replaces it
    // with server data), close the confirmation and tell the parent either
    // way (its own read may also fail).
    setPending(null);
    // The week changed while the write was in flight: the move is saved, but
    // this week's optimistic copy must not become the new week's baseline.
    if (gen !== genRef.current) return;
    // A time tapped in the confirm moved the visit off the dropped slot: the
    // saved move is placed from the last read, not from the drop's copy.
    setData(target ? weekWithMove(data, svc, pending.fromDate, toDate, parseHHMM(newWindow)) : (optimistic || data));
    setOptimistic(null);
    // Not awaited: the confirmation resolves once the write commits, so a slow
    // refresh never holds its busy state over the next drag (reloadWeek catches
    // its own failure and is generation-guarded).
    void reloadWeek();
  }, [pending, optimistic, data, reloadWeek]);

  const cancelReschedule = useCallback(() => {
    setOptimistic(null);
    setPending(null);
  }, []);

  if (loading) {
    return <div className="py-10 text-center text-14 text-ink-secondary">Loading…</div>;
  }
  if (loadError) {
    return (
      <div className="py-10 text-center text-14 text-alert-fg">
        <div>Failed to load this week: {loadError.message || String(loadError)}</div>
        <Button variant="primary" density="comfortable" type="button" className="min-h-11" onClick={() => setRetryKey((key) => key + 1)}>
          Retry
        </Button>
      </div>
    );
  }
  if (!days.length) {
    return (
      <div className="py-10 text-center text-14 text-ink-secondary">
        No services scheduled this week.
      </div>
    );
  }

  return (
    <div
      className="bg-white rounded-md overflow-hidden"
      style={{ border: '1px solid #E4E4E7' }}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={pointerWithin}
        onDragStart={(event) => setDragging(event.active?.data?.current?.service || null)}
        onDragCancel={() => setDragging(null)}
        onDragEnd={onDragEnd}
      >
        <div className="flex" style={{ maxHeight: '70vh' }}>
          {!hideUnassignedRail && (
            <UnassignedRail
              items={unassignedList}
              onEdit={onEdit}
              onTreatmentPlan={onTreatmentPlan}
              onViewCustomer={onViewCustomer} owesCompletion={owesCompletion}
              collapsed={unassignedCollapsed}
              onToggleCollapsed={() => setUnassignedCollapsed((v) => !v)}
            />
          )}
          {/* min-w-0 lets the flex item shrink below its intrinsic content
              width so overflow-auto can actually scroll horizontally; without
              it the inner grid pushes past the parent (which has overflow-
              hidden), and the user sees the week clipped at Friday with no
              scrollbar to reach Saturday/Sunday. */}
          <div className="overflow-auto flex-1 min-w-0">
            <div className="flex" style={{ minWidth: TIME_AXIS_WIDTH + days.length * COL_MIN_WIDTH }}>
              <TimeAxis headerHeight={COLUMN_HEADER_HEIGHT} />
              {days.map((day) => (
                <DayColumn
                  key={day.date}
                  day={day}
                  onEdit={onEdit} onComplete={onComplete}
                  onTreatmentPlan={onTreatmentPlan}
                  onViewCustomer={onViewCustomer} owesCompletion={owesCompletion}
                  onCreateSlot={onCreateSlot}
                  fits={dragFits && dragFits.filter((fit) => fit.date === day.date)}
                  best={bestFit}
                />
              ))}
            </div>
          </div>
        </div>
      </DndContext>
      {status && (
        <div
          role="status"
          className="px-3 py-2 text-14 text-ink-secondary flex flex-wrap items-center gap-3"
          style={{ borderTop: '1px solid #E4E4E7' }}
        >
          <span>{status.text}</span>
          <Button variant="primary" density="comfortable" type="button" className="min-h-11" hidden={!status.retry} onClick={reloadWeek}>
            Refresh
          </Button>
        </div>
      )}
      <RescheduleConfirmModal
        open={!!pending}
        customerName={pending?.svc?.customerName}
        fromDate={pending?.fromDate || ''}
        fromMinutes={pending?.fromMinutes}
        toDate={pending?.toDateLabel || ''}
        toMinutes={pending?.toMinutes}
        isRecurring={!!pending?.svc?.isRecurring && pending?.mode !== 'assign'}
        technicianChange={pending?.technicianChange}
        serviceId={pending?.svc?.id}
        toWindow={pending?.newWindow}
        customerId={pending?.svc?.customerId || pending?.svc?.customer_id}
        durationMinutes={pending?.svc ? effectiveDuration(pending.svc) : undefined}
        technicianId={pending?.mode === 'assign'
          ? undefined
          : (pending?.svc?.technicianId || pending?.svc?.technician_id || undefined)}
        pickTimes
        onConfirm={commitReschedule}
        onCancel={cancelReschedule}
      />
    </div>
  );
}
