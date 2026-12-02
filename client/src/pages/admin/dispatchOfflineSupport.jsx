import { useEffect } from 'react';
import { getAdminAuthToken, getAdminUser } from '../../lib/adminAuth';
import {
  SCHEDULE_FETCH_TIMEOUT_MS,
  formatOfflineSnapshotTime,
  isBrowserOffline,
  loadOfflineScheduleSnapshot,
  offlineBlockMessage,
  saveOfflineScheduleSnapshot,
} from '../../lib/adminOfflineCore';
import {
  applyOfflineOnSite,
  isOfflineNetworkError,
  loadOfflineOnSiteIds,
  replayOfflineOnSite,
} from '../tech/offlineOnSite';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

export function resolveDispatchStaff(outlet) {
  const user = outlet?.user?.id ? outlet.user : getAdminUser();
  return {
    staffId: user?.id ? String(user.id) : null,
    role: user?.role || null,
  };
}

function overlayQueuedOnSite(scheduleData, { staffId, date }) {
  if (!scheduleData || !staffId || !date) return scheduleData;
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

// Wraps Schedule's live load with a bounded timeout so dead-zone cellular never
// holds Schedule on a spinner forever, saving today/tomorrow stops + per-stop
// gate codes on success and falling back to the cached snapshot on network loss.
export async function fetchScheduleWithOfflineFallback({ date, staffId, role, loadLive }) {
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
    saveOfflineScheduleSnapshot({ staffId, role, date, scheduleData });
    return {
      scheduleData: overlayQueuedOnSite(scheduleData, { staffId, date }),
      products: catalogData?.products || [],
      offlineSnapshotAt: null,
    };
  } catch (err) {
    if (err?.status === undefined && isOfflineNetworkError(err)) {
      const cached = loadOfflineScheduleSnapshot({ staffId, role, date });
      if (cached) {
        return {
          scheduleData: overlayQueuedOnSite(cached.data, { staffId, date }),
          products: null,
          offlineSnapshotAt: cached.savedAt,
        };
      }
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function blockOfflineEnRoute() {
  if (!isBrowserOffline()) return false;
  if (typeof window !== 'undefined' && typeof window.alert === 'function') {
    window.alert(offlineBlockMessage('en_route'));
  }
  return true;
}

// Replays any queued Today/Schedule "On site" arrival taps as soon as signal
// returns and silently refreshes the displayed Schedule day.
export function useDispatchOnlineReplay({ staffId, date, onReplayed }) {
  useEffect(() => {
    if (typeof window === 'undefined' || !staffId || !date) return undefined;
    let active = true;
    const flush = async () => {
      if (isBrowserOffline()) return;
      const token = getAdminAuthToken();
      if (!token) return;
      const apiBase = API_BASE.replace(/\/api\/?$/, '');
      const { synced } = await replayOfflineOnSite({ apiBase, token, techId: staffId, date });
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
