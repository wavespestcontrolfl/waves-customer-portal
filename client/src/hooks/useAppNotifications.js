import { useCallback, useEffect, useRef, useState } from 'react';
import api from '../utils/api';
import { isNativeApp, nativePushConnectionState, requestNativePushPermission } from '../native/nativePush';

const STATUS_CACHE_TTL_MS = 15 * 1000;
const inflightByKey = new Map();
const cacheByKey = new Map();
let activeSubscribers = 0;

export function clearAppNotificationCache() {
  inflightByKey.clear();
  cacheByKey.clear();
}

function cacheKeyFor(customerId) {
  return `${customerId || 'anon'}:${isNativeApp() ? 'native' : 'web'}:${api.token || ''}`;
}

function getFreshCached(key) {
  const cached = cacheByKey.get(key);
  if (cached && Date.now() - cached.at < STATUS_CACHE_TTL_MS) return cached.value;
  return null;
}

function readAppNotificationStatus(customerId, { force = false } = {}) {
  const key = cacheKeyFor(customerId);
  if (force) {
    cacheByKey.delete(key);
    inflightByKey.delete(key);
  } else {
    const fresh = getFreshCached(key);
    if (fresh) return Promise.resolve(fresh);
    const pending = inflightByKey.get(key);
    if (pending) return pending;
  }

  const task = (async () => {
    const deviceState = isNativeApp() ? await nativePushConnectionState() : 'web';
    const status = await api.getCustomerPushStatus().catch(() => null);
    const value = { status, deviceState };
    if (inflightByKey.get(key) === task) {
      if (cacheByKey.size >= 8) cacheByKey.clear();
      cacheByKey.set(key, { at: Date.now(), value });
    }
    return value;
  })().finally(() => {
    if (inflightByKey.get(key) === task) inflightByKey.delete(key);
  });

  inflightByKey.set(key, task);
  return task;
}

// One readiness read at the settings-page boundary, shared by every row.
export default function useAppNotifications(available, customerId) {
  const [status, setStatus] = useState(null);
  const [deviceState, setDeviceState] = useState('checking');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const forceNextRef = useRef(false);

  const scheduleRead = useCallback((force = false) => {
    if (force) forceNextRef.current = true;
    setAttempt((n) => n + 1);
  }, []);
  const refresh = useCallback(() => scheduleRead(true), [scheduleRead]);

  useEffect(() => {
    if (!available) return undefined;
    activeSubscribers += 1;
    return () => {
      activeSubscribers = Math.max(0, activeSubscribers - 1);
      if (activeSubscribers === 0) clearAppNotificationCache();
    };
  }, [available]);

  useEffect(() => {
    if (!available) return undefined;
    let current = true;
    const force = forceNextRef.current;
    forceNextRef.current = false;
    const cached = force ? null : getFreshCached(cacheKeyFor(customerId));
    if (cached) {
      setStatus(cached.status);
      setDeviceState(cached.deviceState);
      return undefined;
    }
    setStatus(null);
    setDeviceState('checking');
    readAppNotificationStatus(customerId, { force })
      .then((next) => {
        if (!current) return;
        setStatus(next.status);
        setDeviceState(next.deviceState);
      })
      .catch(() => { if (current) setDeviceState('registration_unavailable'); });
    return () => { current = false; };
  }, [available, customerId, attempt]);

  useEffect(() => {
    if (!available) return undefined;
    let wasHidden = document.visibilityState === 'hidden';
    const onVisible = () => {
      if (document.visibilityState === 'hidden') { wasHidden = true; return; }
      if (document.visibilityState === 'visible') {
        const returnedFromBackground = wasHidden;
        wasHidden = false;
        scheduleRead(returnedFromBackground);
      }
    };
    const onFocus = () => scheduleRead(false);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [available, scheduleRead]);

  const enable = async () => {
    setBusy(true);
    clearAppNotificationCache();
    const result = await requestNativePushPermission();
    setDeviceState(result);
    setBusy(false);
    if (result === 'granted') refresh();
  };
  return { status, deviceState, busy, refresh, enable, ready: status?.enabled === true && status?.fresh === true && ['web', 'granted'].includes(deviceState) };
}
