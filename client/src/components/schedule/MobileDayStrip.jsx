// Mobile-only scrollable day strip for the Dispatch day view.
//
// Replaces the fixed 7-pill row (selected ±3) with a horizontally
// scrollable window of days that extends itself at either end, a month
// label that tracks whichever days are in view, and a heavier rule at
// each month boundary. Scrolling only browses — the selected date (and
// the schedule fetch behind it) changes on tap, and Prev / Next / Today /
// client-search jumps re-center the strip on the new date.
//
// All date math is ET-calendar via lib/timezone (noon-UTC anchors), the
// same convention the page's own helpers use.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { cn } from '../ui';
import { addETDays, etDateString } from '../../lib/timezone';

const DAYS_BACK = 60;
const DAYS_FORWARD = 120;
const EXTEND_BY = 30;
// Re-seed the window around the selection when a jump lands this close
// to an edge (or outside it) so there is always room to scroll both ways.
const EDGE_GUARD = 7;
const EXTEND_THRESHOLD_PX = 200;

function anchor(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
}

function shiftISO(iso, days) {
  return etDateString(addETDays(anchor(iso), days));
}

// One record per day in [start, end]; built once per range (the page
// re-renders on every fetch / modal / status change, and each record costs
// several Intl formats).
const weekdayFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short' });
const monthFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short' });
const labelFormat = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', dateStyle: 'full' });

function buildDays(start, end) {
  const out = [];
  // The endpoints already represent ET calendar days at noon UTC. Walk
  // those dates without reformatting time zones for every one of the 181 days.
  const d = anchor(start);
  const last = anchor(end);
  for (; d <= last; d.setUTCDate(d.getUTCDate() + 1)) {
    const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const dow = d.getUTCDay();
    out.push({
      iso,
      dayNum: d.getUTCDate(),
      weekend: dow === 0 || dow === 6,
      firstOfMonth: d.getUTCDate() === 1,
      weekday: weekdayFormat.format(d),
      monthShort: monthFormat.format(d),
      // Accessible name: "Fri 4" repeats every few weeks in a 181-day list,
      // so screen readers get the whole date.
      label: labelFormat.format(d),
    });
  }
  return out;
}

function monthLabel(iso) {
  return anchor(iso).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    month: 'long',
    year: 'numeric',
  });
}

const notBefore = (iso, min) => (min && iso < min ? min : iso);
function seedRange(iso, min) {
  return { start: notBefore(shiftISO(iso, -DAYS_BACK), min), end: shiftISO(iso, DAYS_FORWARD) };
}

// `tools` are the buttons that sit beside the month, above the days. `min`: the first day offered.
export default function MobileDayStrip({ date, onSelect, tools, min }) {
  const [range, setRange] = useState(() => seedRange(date, min));
  const [visibleMonth, setVisibleMonth] = useState(() => monthLabel(date));
  const listRef = useRef(null);
  // scrollWidth captured before a prepend so the viewport stays put.
  const prependWidthRef = useRef(null);
  const extendingRef = useRef(false);
  const mountedRef = useRef(false);
  const rafRef = useRef(0);
  const days = useMemo(() => buildDays(range.start, range.end), [range]);
  const today = etDateString();

  const updateVisibleMonth = useCallback(() => {
    const list = listRef.current;
    // No layout (jsdom, or not yet painted): nothing measurable, keep the
    // label pinned to the selected date.
    if (!list || list.clientWidth === 0) return;
    const left = list.getBoundingClientRect().left;
    const first = Array.from(list.children).find(
      (el) => el.getBoundingClientRect().left >= left - 1,
    );
    if (first?.dataset.iso) setVisibleMonth(monthLabel(first.dataset.iso));
  }, []);

  const centerOn = useCallback(
    (iso, smooth) => {
      const list = listRef.current;
      const el = list?.querySelector(`[data-iso="${iso}"]`);
      if (!list || !el) return;
      const left = el.offsetLeft - (list.clientWidth - el.offsetWidth) / 2;
      if (typeof list.scrollTo === 'function') {
        list.scrollTo({ left, behavior: smooth ? 'smooth' : 'auto' });
      } else {
        list.scrollLeft = left;
      }
      updateVisibleMonth();
    },
    [updateVisibleMonth],
  );

  // Selection changed (tap, Prev/Next, Today, search jump): keep it in
  // the window and bring it to the middle of the strip.
  useEffect(() => {
    const outside =
      (range.start !== min && date < shiftISO(range.start, EDGE_GUARD)) ||
      date > shiftISO(range.end, -EDGE_GUARD);
    setVisibleMonth(monthLabel(date));
    if (outside) {
      setRange(seedRange(date, min));
      return;
    }
    centerOn(date, mountedRef.current);
    mountedRef.current = true;
    // range is intentionally read, not tracked — re-seeding it triggers
    // the layout effect below, which re-centers without animation.
  }, [date, centerOn]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    if (prependWidthRef.current != null) {
      list.scrollLeft += list.scrollWidth - prependWidthRef.current;
      prependWidthRef.current = null;
      extendingRef.current = false;
      return;
    }
    if (extendingRef.current) {
      extendingRef.current = false;
      return;
    }
    // Fresh seed (mount or a jump outside the window): snap, no animation.
    centerOn(date, false);
    mountedRef.current = true;
  }, [range]);

  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

  // The strip's width can change without a remount (rotation, split view,
  // a resize that stays under the breakpoint); scrollLeft was computed for
  // the old width, so re-center the selection on a real size change.
  const dateRef = useRef(date);
  dateRef.current = date;
  useEffect(() => {
    const list = listRef.current;
    if (!list || typeof ResizeObserver === 'undefined') return undefined;
    let width = list.clientWidth;
    const ro = new ResizeObserver(() => {
      if (list.clientWidth === width) return;
      width = list.clientWidth;
      centerOn(dateRef.current, false);
    });
    ro.observe(list);
    return () => ro.disconnect();
  }, [centerOn]);

  const handleScroll = () => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(updateVisibleMonth);

    const list = listRef.current;
    if (!list || extendingRef.current) return;
    const nearStart = range.start !== min && list.scrollLeft < EXTEND_THRESHOLD_PX;
    const nearEnd =
      list.scrollWidth - list.clientWidth - list.scrollLeft < EXTEND_THRESHOLD_PX;
    if (nearStart) {
      extendingRef.current = true;
      prependWidthRef.current = list.scrollWidth;
      setRange((r) => ({ ...r, start: notBefore(shiftISO(r.start, -EXTEND_BY), min) }));
    } else if (nearEnd) {
      extendingRef.current = true;
      setRange((r) => ({ ...r, end: shiftISO(r.end, EXTEND_BY) }));
    }
  };

  // Roving focus: only the selected day sits in the tab order; arrows walk
  // the strip without leaving it.
  const handleKeyDown = (e) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    const current = e.target.closest?.('[data-iso]')?.dataset.iso;
    if (!current) return;
    const next = listRef.current?.querySelector(`[data-iso="${shiftISO(current, step)}"]`);
    if (!next) return;
    e.preventDefault();
    next.focus();
    next.scrollIntoView?.({ block: 'nearest', inline: 'center' });
  };

  return (
    <div className={tools ? undefined : 'mb-4'}>
      <div className={cn('flex items-center px-1', tools ? 'min-h-11' : 'pb-1.5')}>
        <span className={cn('flex-1 font-medium text-[color:var(--waves-navy)] u-nums', tools ? 'text-16' : 'text-14')} aria-live="polite">
          {visibleMonth}
        </span>
        {tools}
      </div>
      <div
        ref={listRef}
        onScroll={handleScroll}
        onKeyDown={handleKeyDown}
        className="relative flex gap-1.5 overflow-x-auto px-1 pt-0.5 pb-1.5 snap-x snap-proximity overscroll-x-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
        role="listbox"
        aria-label="Pick a day"
      >
        {days.map(({ iso, dayNum, weekend, firstOfMonth, weekday, monthShort, label }) => {
          const selected = iso === date;
          return (
            <button
              key={iso}
              type="button"
              role="option"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              aria-label={label}
              data-iso={iso}
              onClick={() => onSelect(iso)}
              className={cn(
                'relative snap-start flex-shrink-0 w-[46px] h-14 rounded-[9px] u-focus-ring transition-colors flex flex-col items-center justify-center gap-0.5',
                selected ? 'waves-pill-selected' : 'waves-seg-btn',
                // 16px month gap: the 14px sideways month label fits
                // between the two days without touching either border.
                firstOfMonth &&
                  !selected &&
                  'ml-4 border-l-[1.5px] border-l-[var(--border-strong)]',
                firstOfMonth && selected && 'ml-4',
              )}
            >
              {firstOfMonth && (
                <span
                  aria-hidden="true"
                  className="absolute -left-4 top-1/2 -translate-y-1/2 rotate-180 [writing-mode:vertical-rl] text-14 font-medium text-[color:var(--text-secondary)] leading-none"
                >
                  {monthShort}
                </span>
              )}
              <span
                className="text-14 font-medium leading-none"
              >
                {weekday}
              </span>
              <span
                className={cn(
                  'u-nums text-16 font-medium leading-none',
                  !selected && !weekend && 'text-[color:var(--text-primary)]',
                )}
              >
                {dayNum}
              </span>
              {iso === today && (
                <span
                  aria-hidden="true"
                  className="absolute bottom-1.5 w-1 h-1 rounded-full bg-current"
                />
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
