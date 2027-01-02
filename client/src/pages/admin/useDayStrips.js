// What stands above the phone's stops and the computer's grid: reminders, and for the office the unbooked callers, the visits nobody
// has and the recurring plans to review. The page reads them beside the day, not after it, so they are there when the stops are (owner 2026-12-28).
import { useEffect, useState } from 'react';
import useKeptRead from '../../hooks/useKeptRead';
import { warmLastList } from '../../lib/adminReadCache';
import { preloadStopSheets } from '../../lib/adminRoutePreload';
import { adminFetch } from '../../utils/admin-fetch';
import { readRecurringAlerts, useRecurringAlerts } from '../../components/schedule/RecurringAlertsBannerV2';
import { readReminders, useReminders } from '../../components/schedule/CalendarRemindersStrip';
import { readUnassignedVisits, useUnassignedVisits } from './UnassignedVisits';

const readCallers = async (date) => {
  const res = await adminFetch(`/admin/schedule/held-visits?date=${date}`);
  return Array.isArray(res?.heldVisits) ? res.heldVisits : [];
};

// A phone's day before it is opened: the days on both sides, and today before its tab is tapped (`all`).
export function warmStrips(date, { isAdmin, all = false }) {
  void warmLastList(`reminders:${date}`, () => readReminders(adminFetch, date));
  if (!isAdmin) return;
  void warmLastList(`callers:${date}`, () => readCallers(date));
  if (!all) return;
  void warmLastList('unassigned', readUnassignedVisits);
  void warmLastList('recurring-alerts', readRecurringAlerts);
}

export default function useDayStrips({ date, onDayBoard, page }) {
  const enabled = onDayBoard && page.isAdminRole;
  // The unbooked callers of the "Needs someone" card (GATE_CALL_HELD_VISIT). Fail-soft: any error or an off gate leaves the
  // list empty and the page unchanged.
  const callers = useKeptRead(`callers:${date}`, () => readCallers(date), { enabled, again: page.refreshKey });
  const unassigned = useUnassignedVisits({ ...page, phoneDay: page.isMobile && onDayBoard });
  const alerts = useRecurringAlerts({ enabled });
  const reminders = useReminders({ date, request: adminFetch, refreshKey: page.refreshKey, enabled: onDayBoard && !page.offlineSnapshotAt });
  return {
    callers: callers.value || [],
    dropCaller: callers.change,
    unassigned: unassigned.unassigned,
    onAssign: unassigned.onAssign,
    // A caller just booked stays listed until the list is read again, and must not be booked twice.
    locked: (enabled && !callers.fresh && callers.value?.length > 0) || (!unassigned.known && unassigned.unassigned.length > 0),
    alerts,
    reminders,
    answered: reminders.answered && callers.answered && unassigned.answered && alerts.answered,
  };
}

const WAIT_MS = 500;

// Whether the day can be drawn. A day waits for what stands above it, at most half a second, and once drawn it stays.
// `reading`: there is no day to draw yet.
export function useSettledDay(date, { here, ready, reading = false }) {
  const [drawn, setDrawn] = useState(null);
  useEffect(() => {
    if (!here || drawn === date) return undefined;
    if (ready) { setDrawn(date); return undefined; }
    const timer = setTimeout(() => setDrawn(date), WAIT_MS);
    return () => clearTimeout(timer);
  }, [date, here, ready, drawn]);
  const shown = !reading && (ready || drawn === date);
  useEffect(() => (shown ? preloadStopSheets() : undefined), [shown]);
  return shown;
}
