// admin-ui-standard: v1
import { useEffect } from 'react';
import {
  etDateString,
  getAdminAuthToken,
  getAdminUser,
  getStaffDeviceDataEpoch,
  isSameStaffSessionRenewal,
} from '../../lib/adminAuth';
import {
  SCHEDULE_FETCH_TIMEOUT_MS,
  formatOfflineSnapshotTime,
  isBrowserOffline,
  loadOfflineScheduleSnapshot,
  offlineBlockMessage,
  saveOfflineScheduleSnapshot,
} from '../../lib/adminOfflineCore';
import { adminFetch } from '../../utils/admin-fetch';
import { findOtherOpenOnSiteStop } from '../../components/schedule/DispatchStagedHoldStrip';
import { showScheduleSaveNotice } from '../../components/schedule/ScheduleSaveNotice';
import {
  applyOfflineOnSite,
  isOfflineNetworkError,
  loadOfflineOnSiteIds,
  replayOfflineOnSite,
  queueOfflineOnSite,
} from '../tech/offlineOnSite';
import { stopDirectionsHref } from '../../lib/directionsHref';
import { openExternalUrl } from '../../native/nativeLinks';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

export function resolveDispatchStaff(outlet) {
  const user = outlet?.user?.id ? outlet.user : getAdminUser();
  return {
    staffId: user?.id ? String(user.id) : null,
    role: user?.role || null,
  };
}

function overlayQueuedOnSite(scheduleData, { staffId, date }) {
  // offlineOnSite.js deletes its stored queue when read with a mismatched date;
  // only read/overlay on today's ET date so viewing tomorrow never wipes today's
  // queued arrivals.
  if (!scheduleData || !staffId || !date || date !== etDateString()) return scheduleData;
  const queuedIds = loadOfflineOnSiteIds({ techId: staffId, date });
  if (!queuedIds.length) return scheduleData;
  const services = applyOfflineOnSite(scheduleData.services, queuedIds);
  const techSummary = Array.isArray(scheduleData.techSummary)
    ? scheduleData.techSummary.map((tech) => ({
      ...tech,
      services: applyOfflineOnSite(tech.services, queuedIds),
    }))
    : scheduleData.techSummary;
  return { ...scheduleData, services, techSummary };
}

function hasSessionEndedOrSwitched({ startToken, startEpoch, staffId, role }) {
  if (getStaffDeviceDataEpoch() !== startEpoch) return true;
  if (!startToken) return false;
  const liveToken = getAdminAuthToken();
  if (!liveToken) return true;
  // waves_admin_user is optional (useStaffSession removes it when localStorage
  // is full while keeping the verified identity in React context). Only reject
  // on an explicit cached-profile mismatch.
  const cachedUser = getAdminUser();
  if (cachedUser?.id && staffId && String(cachedUser.id) !== String(staffId)) return true;
  if (cachedUser?.role && role && cachedUser.role !== role) return true;
  if (liveToken === startToken) return false;
  const verifiedUser = staffId ? { id: staffId } : cachedUser;
  return !isSameStaffSessionRenewal(startToken, liveToken, verifiedUser);
}

// Wraps Schedule's live load with a bounded timeout so dead-zone cellular never
// holds Schedule on a spinner forever, saving today/tomorrow stops + per-stop
// gate alerts on success and falling back to the cached snapshot on network loss.
// Bound to the initiating staff session so late responses after sign-out,
// account switches, or 401/MFA device-data clears never recreate cached stops.
export async function fetchScheduleWithOfflineFallback({ date, staffId, role, loadLive }) {
  const startToken = getAdminAuthToken();
  const startEpoch = getStaffDeviceDataEpoch();
  const sessionInvalid = () => hasSessionEndedOrSwitched({ startToken, startEpoch, staffId, role });
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller?.abort();
      reject(Object.assign(new Error('Schedule request timed out'), { name: 'AbortError' }));
    }, SCHEDULE_FETCH_TIMEOUT_MS);
  });
  try {
    const [scheduleData, catalogData] = await Promise.race([
      loadLive(controller ? { signal: controller.signal } : undefined),
      timeoutPromise,
    ]);
    if (sessionInvalid()) {
      return { scheduleData: null, products: null, offlineSnapshotAt: null, sessionEnded: true };
    }
    if (startToken && staffId && role) {
      saveOfflineScheduleSnapshot({ staffId, role, date, scheduleData });
    }
    return {
      scheduleData: overlayQueuedOnSite(scheduleData, { staffId, date }),
      products: catalogData?.products || [],
      offlineSnapshotAt: null,
      sessionEnded: false,
    };
  } catch (err) {
    if (sessionInvalid()) {
      return { scheduleData: null, products: null, offlineSnapshotAt: null, sessionEnded: true };
    }
    if (startToken && err?.status === undefined && isOfflineNetworkError(err)) {
      const cached = loadOfflineScheduleSnapshot({ staffId, role, date });
      if (cached) {
        return {
          scheduleData: overlayQueuedOnSite(cached.data, { staffId, date }),
          products: null,
          offlineSnapshotAt: cached.savedAt,
          sessionEnded: false,
        };
      }
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function blockOfflineEnRoute(notify) {
  if (!isBrowserOffline()) return false;
  notify(offlineBlockMessage('en_route'), { title: 'Offline', confirmLabel: 'OK', cancelLabel: null });
  return true;
}

// A person's own stop goes en route through the same route as Today, which also moves their other visits in that driveway;
// the office marks someone else's stop on the schedule. Go leaves for Maps while this saves (keepalive).
export function sendEnRoute(service, staffId, onOthersMoved) {
  return staffId && String(service.technicianId ?? '') === staffId
    ? adminFetch(`/tech/services/${encodeURIComponent(service.id)}/en-route`, { method: 'POST', keepalive: true }).then(onOthersMoved)
    : adminFetch(`/admin/schedule/${service.id}/status`, { method: 'PUT', body: JSON.stringify({ status: 'en_route' }), keepalive: true });
}

// The current stop's On site. A person's own stop goes through the same route as Today, which also moves the other
// visits at that door and keeps the tap when there is no signal; the office marks someone else's stop on the schedule.
// Resolves to the notice to show, if any.
async function sendOnSite(service, staffId) {
  if (String(service.technicianId ?? '') !== staffId) {
    await adminFetch(`/admin/schedule/${service.id}/status`, { method: 'PUT', body: JSON.stringify({ status: 'on_site' }) });
    return null;
  }
  try {
    await adminFetch(`/tech/services/${encodeURIComponent(service.id)}/on-site`, { method: 'POST' });
    return null;
  } catch (err) {
    if (err?.status !== undefined || !isOfflineNetworkError(err)) throw err;
    if (!queueOfflineOnSite({ techId: staffId, date: etDateString(), serviceId: service.id }).saved) throw err;
    return 'Saved. On site will send when signal returns.';
  }
}

// What the current stop's main button does on the way to it.
export function stopStepsOf({ data, staffId, markEnRoute, onStatus, onRefresh }) {
  return {
    // The tap itself opens Maps, unless a question has to be answered here first: then the answer opens it.
    onGo: async (service, event) => {
      const asksFirst = isBrowserOffline() || findOtherOpenOnSiteStop(data, service);
      if (asksFirst) event.preventDefault();
      const marked = await markEnRoute(service);
      if (asksFirst && marked && service.address) openExternalUrl(stopDirectionsHref(service));
    },
    onArrive: async (service) => {
      try {
        const notice = await sendOnSite(service, staffId);
        onStatus(service.id, 'on_site');
        if (notice) showScheduleSaveNotice(notice);
        else onRefresh();
      } catch (err) {
        showScheduleSaveNotice(`On site failed: ${err.message}`);
      }
    },
  };
}

// Replays today's queued Today/Schedule "On site" arrival taps as soon as
// signal returns and silently refreshes the displayed Schedule day. Always uses
// today's ET date so viewing tomorrow never wipes today's queued arrivals.
export function useDispatchOnlineReplay({ staffId, date, onReplayed }) {
  useEffect(() => {
    if (typeof window === 'undefined' || !staffId || !date) return undefined;
    let active = true;
    const flush = async () => {
      if (isBrowserOffline()) return;
      const token = getAdminAuthToken();
      if (!token) return;
      const apiBase = API_BASE.replace(/\/api\/?$/, '');
      const todayEt = etDateString();
      const { synced } = await replayOfflineOnSite({ apiBase, token, techId: staffId, date: todayEt });
      if (active && synced > 0) onReplayed?.();
    };
    const onOnline = () => {
      void flush();
      onReplayed?.();
    };
    window.addEventListener('online', onOnline);
    void flush();
    return () => {
      active = false;
      window.removeEventListener('online', onOnline);
    };
  }, [staffId, date, onReplayed]);
}

export function DispatchOfflineBanner({ savedAt }) {
  if (!savedAt) return null;
  const timeText = formatOfflineSnapshotTime(savedAt);
  return (
    <div
      role="status"
      data-testid="dispatch-offline-banner"
      className="mb-3 rounded-sm border border-hairline border-zinc-300 bg-zinc-50 px-3 py-2 text-14 text-zinc-900"
    >
      <span className="font-bold">Offline mode: </span>
      Showing cached schedule{timeText ? ` from ${timeText} ET` : ''} (today and tomorrow stops only). On my way alerts, texts, and card charges require a live connection.
    </div>
  );
}
