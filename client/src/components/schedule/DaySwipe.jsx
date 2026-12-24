// admin-ui-standard: v1
// The phone's day list follows a sideways finger to the next or previous day (owner 2026-12-24).
import { cloneElement, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import useSwipeSideways from '../../hooks/useSwipeSideways';
import { PhoneListLoading } from '../../hooks/usePhoneListReturn';
import { readLastList } from '../../lib/adminReadCache';
import { canIdlePrefetch } from '../../lib/adminRoutePreload';
import { addETDays, etDateString, isETToday } from '../../lib/timezone';
import { dayWeatherOf, finishTimeOf } from './dayFacts';
import { mergeScheduleFeedReminders } from './inlineReminders';
import { plannedMinutes, rangeTotals } from './rangeTotals';
import { selectRouteFocus } from './RouteFocus';
import { stopScopeOf } from './StopScope';

const SETTLE_MS = 180;
const WARM_AFTER_MS = 600;
// One day over: the list's width and the page's margin on both sides (.phone-day-swipe).
const daysOver = (step) => `calc(${step * 100}% + ${step * 32}px)`;

export const dayBeside = (date, step) => etDateString(addETDays(new Date(`${date}T17:00:00Z`), step));

// The list as that day will open, from its last copy. It is a picture: no part of it can be tapped or read aloud.
function previewOf(list, day, { date, stopScope, verifiedRole, staffId }) {
  const isAdminRole = verifiedRole === 'admin';
  const services = day.services || [];
  const scoped = stopScopeOf({ scope: stopScope, compactDay: true, isAdminRole, services, staffId });
  const range = rangeTotals({ services: scoped.services, minutesOf: plannedMinutes });
  return cloneElement(list, {
    date, services, outlet: null, place: null, held: false, dayReady: true, compactDay: true, offlineSnapshotAt: null,
    routeFocus: selectRouteFocus({ viewMode: 'day', activeTab: 'board', date, dataDate: day.date, loading: false,
      verifiedRole, isMobile: true, services: scoped.services }),
    onlyTechId: scoped.onlyTechId, technicians: day.technicians || [], bookingHours: day.bookingHours || null,
    dayPlan: { range, finishTime: isETToday(date) && finishTimeOf(range.remainingMin), showRevenue: isAdminRole },
    dayWeather: dayWeatherOf(day), scheduleBlocks: day.scheduleBlocks || [], dayDriveMinutes: day.dayDriveMinutes ?? null,
    reminders: mergeScheduleFeedReminders(list.props.reminders || [], day.calendarReminders || []),
  });
}

// Where the next day's list starts: level with this one, or, scrolled into a long day, just under the day picker,
// so a swipe always ends with the picked day in view.
function landingTop(box) {
  const top = box.getBoundingClientRect().top;
  const bar = document.querySelector('.admin-mobile-topbar')?.getBoundingClientRect().bottom || 0;
  const strip = document.querySelector('.admin-phone-days [role="listbox"]')?.parentElement.getBoundingClientRect().top ?? top;
  return Math.max(top, bar + top - strip);
}

// The parts above the list differ by day (the current visit's card is only on today). Keep the list where the finger
// left it. Outside the component: a fast second swipe draws the page anew while the first day is still loading.
let landing = null;

function useKeepPlace(boxRef, date, fresh) {
  useLayoutEffect(() => {
    if (landing?.date !== date) return;
    const off = boxRef.current.getBoundingClientRect().top - landing.top;
    if (Math.abs(off) >= 1) document.getElementById('admin-main')?.scrollBy({ top: off, behavior: 'instant' });
    if (fresh) landing = null;
  });
}

export default function DaySwipe({ date, fresh, onSelect, warmDay, stopScope, verifiedRole, staffId, children }) {
  const boxRef = useRef(null);
  const trackRef = useRef(null);
  const settling = useRef(0);
  const [beside, setBeside] = useState(null);
  useKeepPlace(boxRef, date, fresh);

  const move = useCallback((x, animated) => {
    trackRef.current.style.transition = animated ? `transform ${SETTLE_MS}ms ease-out` : '';
    trackRef.current.style.transform = x;
  }, []);
  const rest = useCallback(() => {
    clearTimeout(settling.current);
    settling.current = 0;
    if (trackRef.current) move('', false);
    setBeside(null);
  }, [move]);
  // A new day, by a swipe or a tap, is at rest before it is painted.
  useLayoutEffect(() => rest, [date, rest]);

  useSwipeSideways(boxRef, {
    // Any touch ends the hold on the list's place: from then on the scroll is the finger's.
    onTouch: () => { landing = null; },
    ready: () => !settling.current,
    onDrag: (dx) => {
      const step = dx < 0 ? 1 : -1;
      if (beside?.step !== step) {
        const top = landingTop(boxRef.current);
        setBeside({ step, top, offset: top - boxRef.current.getBoundingClientRect().top });
      }
      move(`translateX(${dx}px)`, false);
    },
    onEnd: (step) => {
      const still = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      move(step ? `translateX(${daysOver(-step)})` : 'translateX(0)', !still);
      settling.current = setTimeout(() => {
        if (!step) { rest(); return; }
        const next = dayBeside(date, step);
        // A day with no copy opens on the loading card, at the top.
        landing = beside && readLastList(`day:${next}`) ? { date: next, top: beside.top } : null;
        onSelect(next);
      }, still ? 0 : SETTLE_MS);
    },
  });

  // The days on both sides load once this one is here and the phone has had a moment.
  useEffect(() => {
    if (!fresh || !canIdlePrefetch()) return undefined;
    const timer = setTimeout(() => { warmDay(dayBeside(date, 1)); warmDay(dayBeside(date, -1)); }, WARM_AFTER_MS);
    return () => clearTimeout(timer);
  }, [date, fresh, warmDay]);

  const besideDate = beside && dayBeside(date, beside.step);
  const day = beside && readLastList(`day:${besideDate}`);
  return (
    <div ref={boxRef} className="phone-day-swipe">
      <div ref={trackRef} className="relative">
        {children}
        {beside && (
          <div aria-hidden="true" inert="" data-testid="day-beside" className="phone-day-beside"
            style={{ top: beside.offset, left: daysOver(beside.step) }}>
            {day ? previewOf(children, day, { date: besideDate, stopScope, verifiedRole, staffId })
              : <PhoneListLoading>Loading schedule…</PhoneListLoading>}
          </div>
        )}
      </div>
    </div>
  );
}
