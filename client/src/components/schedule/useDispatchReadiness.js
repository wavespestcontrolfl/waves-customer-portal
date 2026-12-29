import { useEffect, useMemo, useState } from 'react';
import { keepLastList, readLastList } from '../../lib/adminReadCache';

const API_BASE = import.meta.env.VITE_API_URL || '/api';
const PENDING = { pending: true, issues: [{ kind: 'readiness', status: 'unknown', label: 'Checking readiness…' }] };
const UNAVAILABLE = { issues: [{ kind: 'readiness', status: 'unknown', label: 'Check unavailable' }] };
const CHECKED = new Set(['pending', 'confirmed', 'rescheduled', 'en_route', 'on_site']);
// Whether this company's visits carry checks at all, so a stop has its line from the first draw. No visit or person is in it.
const ON_KEY = 'waves_readiness_on';
// The checks are read every minute. An older one is not shown while it is read again.
const GOOD_FOR_MS = 2 * 60_000;
// A page back on screen gets several events at once. One read answers them all.
const SAME_RETURN_MS = 1000;

function rememberedOn() {
  try { return localStorage.getItem(ON_KEY) === '1'; } catch { return false; }
}
function rememberOn(enabled) {
  try { if (enabled) localStorage.setItem(ON_KEY, '1'); else localStorage.removeItem(ON_KEY); } catch { /* storage unavailable */ }
}

// A check belongs to a visit as it was booked: another day, technician, service, time or address is another check.
const checkKey = (service, date) => JSON.stringify([date, service.id, service.technicianId, service.serviceType, service.windowStart, service.address]);

function checksOf(services, date, { enabled, readings }) {
  if (!enabled || !services) return null;
  const since = Date.now() - GOOD_FOR_MS;
  return Object.fromEntries(services.filter((service) => CHECKED.has(service.status)).map((service) => {
    const reading = readings[checkKey(service, date)];
    return [service.id, reading?.at > since ? reading.visit : PENDING];
  }));
}

const stillGood = (readings) => Object.fromEntries(Object.entries(readings).filter(([, reading]) => reading.at > Date.now() - GOOD_FOR_MS));

const lastChecks = () => readLastList('readiness') || { enabled: rememberedOn(), readings: {} };

// A phone's day beside this one, with the lines its stops will have.
export function withLastReadiness(services, date) {
  const checks = checksOf(services, date, lastChecks());
  return checks ? services.map((service) => ({ ...service, readiness: checks[service.id] })) : services;
}

// One reader at the page boundary, shared by the desktop grid and phone list.
// Batches stay small. A check stays on its stop while it is read again, so no
// stop moves; old dates, assignments and late responses never show on another
// visit (checkKey). Kept in memory only.
// `held`: a phone shows the last copy of the day. Its checks show and none is read.
// `refreshKey`: bump it when a save elsewhere on the page changes what a check would say.
export default function useDispatchReadiness({ services, date, active, held = false, refreshKey = 0 }) {
  const [state, setState] = useState(lastChecks);

  useEffect(() => {
    if (!active || !services?.length) return;
    const visits = new Map(services.filter((service) => CHECKED.has(service.status)).map((service) => [service.id, service]));
    const ids = [...visits.keys()];
    if (!ids.length) return;
    let cancelled = false;
    let controller, timer, startedAt = 0;

    const publish = (enabledOf, batch, visitOf) => {
      const at = Date.now();
      setState((now) => {
        const enabled = enabledOf(now);
        const read = Object.fromEntries(batch.map((id) => [checkKey(visits.get(id), date), { at, visit: visitOf(id) }]));
        const readings = { ...stillGood(now.readings), ...read };
        const next = { enabled, readings: enabled ? readings : {} };
        keepLastList('readiness', next);
        return next;
      });
    };

    async function readBatch(batch, request) {
      const timeout = setTimeout(() => request.abort(), 30000);
      try {
        const response = await fetch(`${API_BASE}/admin/protocols/job-card/readiness?serviceIds=${batch.join(',')}`, {
          signal: request.signal,
          headers: { Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}` },
          cache: 'no-store',
        });
        if (!response.ok) throw new Error('Readiness unavailable');
        return await response.json();
      } finally {
        clearTimeout(timeout);
      }
    }

    // False once the gate is off: there is nothing more to read.
    async function readAll(request) {
      const stale = () => cancelled || controller !== request;
      for (let offset = 0; offset < ids.length; offset += 6) {
        const batch = ids.slice(offset, offset + 6);
        try {
          const body = await readBatch(batch, request);
          if (stale()) return false;
          const enabled = body.enabled === true;
          rememberOn(enabled);
          const returned = new Map((body.visits || []).map((visit) => [visit.serviceId, visit]));
          publish(() => enabled, enabled ? batch : [], (id) => returned.get(id) || UNAVAILABLE);
          if (!enabled) return false;
        } catch {
          if (stale()) return false;
          publish((now) => now.enabled, ids.slice(offset), () => UNAVAILABLE);
          return true;
        }
      }
      return true;
    }

    async function refresh() {
      clearTimeout(timer);
      controller?.abort();
      startedAt = Date.now();
      const request = new AbortController();
      controller = request;
      // A page back from the background may still show checks past their age.
      setState((now) => ({ ...now, readings: stillGood(now.readings) }));
      if (await readAll(request)) timer = setTimeout(onVisible, 60000);
    }

    function onVisible() {
      if (document.visibilityState !== 'hidden' && Date.now() - startedAt >= SAME_RETURN_MS) void refresh();
    }
    void refresh();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      cancelled = true;
      controller?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, [services, date, active, refreshKey]);

  const shown = active || held;
  return useMemo(() => (shown ? checksOf(services, date, state) : null), [shown, services, date, state]);
}
