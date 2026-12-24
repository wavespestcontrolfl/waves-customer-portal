import { useEffect, useState, useSyncExternalStore } from 'react';
import { getAdminUser } from '../lib/adminAuth';
import { checkGlassesCapability, setGlassesActiveStop, subscribeGlassesEvents } from '../native/wavesAdminGlasses';
import { isFinishedVisit } from '../pages/tech/routeStops';
import { onStopPhotosChanged, readStopPhotoFile, uploadStopPhotos } from '../lib/glasses-stop-photos';

export function onReturnToApp(run) {
  const visible = () => { if (document.visibilityState !== 'hidden') run(); };
  document.addEventListener('visibilitychange', visible);
  window.addEventListener('online', visible);
  return () => {
    document.removeEventListener('visibilitychange', visible);
    window.removeEventListener('online', visible);
  };
}

// The visit on site while the Today page is open, for the glasses menu in the top bar.
let currentVisit = null;
const visitListeners = new Set();
function publishVisit(next) {
  currentVisit = next;
  visitListeners.forEach((listener) => listener());
}
const listenToVisit = (listener) => { visitListeners.add(listener); return () => visitListeners.delete(listener); };
/** { id, customerName } of the visit on site, or null (also when Today is not open). */
export const useCurrentGlassesVisit = () => useSyncExternalStore(listenToVisit, () => currentVisit);

/** The member of the current stop that is on site, or null. */
export function activeGlassesVisit(stop) {
  const onSite = (stop?.services || []).filter((service) => service.status === 'on_site');
  return onSite.find((service) => service.id === stop.primary?.id) || onSite[0] || null;
}

/** No other visit of the day is open: he is at the last stop, or everything is closed. A day without visits has no last stop. */
export function isLastVisitOfDay(stop, services) {
  const here = new Set(activeGlassesVisit(stop) ? stop.services.map((service) => service.id) : []);
  return services.length > 0 && services.every((service) => here.has(service.id) || isFinishedVisit(service));
}

/**
 * Tells the app which visit a glasses press belongs to, from start to finish.
 * A route that is loading or failed to load clears nothing. Returns the stop it was given.
 */
export function useGlassesActiveStop(stop, { loading, error, services = [] }) {
  const ready = !loading && !error;
  const visit = activeGlassesVisit(stop);
  const stopId = visit ? String(visit.id) : null;
  const stopLabel = visit?.customerName || null;
  const customerId = visit?.customerId || visit?.customer_id || null;
  const isLastOfDay = isLastVisitOfDay(stop, services);
  useEffect(() => {
    if (!ready) return undefined;
    publishVisit(stopId ? { id: stopId, customerName: stopLabel } : null);
    let alive = true;
    const send = async () => { if ((await checkGlassesCapability()) && alive) await setGlassesActiveStop({ stopId, stopLabel, customerId, staffId: getAdminUser()?.id || null, isLastOfDay }); };
    send();
    const off = onReturnToApp(send);
    return () => { alive = false; off(); };
  }, [ready, stopId, stopLabel, customerId, isLastOfDay]);
  useEffect(() => () => publishVisit(null), []);
  return stop;
}

/** Uploads saved presses on app open, on return and after each press. Answers how many still wait on the phone. */
export function useStopPhotoUploads(available) {
  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    if (!available) return undefined;
    let alive = true;
    const run = async () => {
      if (document.visibilityState === 'hidden') return;
      const left = await uploadStopPhotos();
      if (alive) setWaiting(left.length);
    };
    run();
    const offReturn = onReturnToApp(run);
    const offPress = subscribeGlassesEvents((ev) => { if (ev.event === 'stopPhoto' && ev.status === 'ok') run(); });
    return () => { alive = false; offReturn(); offPress(); };
  }, [available]);
  return waiting;
}

/** This visit's photos that are still on the phone, with a preview: [{ item, file, url }]. */
export function useStopPhotosOnPhone(serviceId) {
  const [photos, setPhotos] = useState([]);
  const [version, setVersion] = useState(0);
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    let alive = true;
    checkGlassesCapability().then((ok) => { if (alive) setAvailable(ok); });
    return () => { alive = false; };
  }, []);
  useEffect(() => {
    if (!available) return undefined;
    let alive = true;
    let urls = [];
    (async () => {
      const mine = (await uploadStopPhotos()).filter((item) => String(item.stopId) === String(serviceId));
      const next = [];
      for (const item of mine) {
        const file = await readStopPhotoFile(item);
        if (!alive) return;
        if (file) { const url = URL.createObjectURL(file); urls.push(url); next.push({ item, file, url }); }
      }
      if (alive) setPhotos(next);
    })();
    return () => { alive = false; urls.forEach((url) => URL.revokeObjectURL(url)); urls = []; };
  }, [available, serviceId, version]);
  useEffect(() => {
    if (!available) return undefined;
    const reload = () => setVersion((n) => n + 1);
    const offPress = subscribeGlassesEvents((ev) => { if (ev.event === 'stopPhoto' && ev.status === 'ok') reload(); });
    const offUpload = onStopPhotosChanged(serviceId, reload);
    return () => { offPress(); offUpload(); };
  }, [available, serviceId]);
  return { photos, reload: () => setVersion((n) => n + 1) };
}
