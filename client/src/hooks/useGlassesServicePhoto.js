// Meta glasses capture for the visit photo window. Runs only inside the Waves
// Admin iOS app: in a browser it adds no listener and no timer. The photo goes
// back through the window's own save path, so there is no second upload path.
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  base64ToBlob, captureGlassesPhoto, checkGlassesCapability, getGlassesStatus, setGlassesPhotoWindow, subscribeGlassesEvents,
} from '../native/wavesAdminGlasses';

const NOT_SAVED_MESSAGE = 'The glasses photo was not saved because this window was busy. Take it again.';
const DEFAULT_ERROR = 'The glasses camera did not start. Put the glasses on and try again. If it fails twice, restart the glasses.';
// First match wins. The app's own text is never shown.
const APP_ERRORS = [
  ['parked gps', 'Waiting for a parked GPS reading. Stand outside or near a window, then try again.'],
  ['driving', 'The glasses camera is off while you drive.'],
  ['camera permission', 'Allow the camera for Waves in the Meta AI app, then try again.'],
  ['cool down', 'The glasses are too hot. Let them cool, then try again.'],
];

export function glassesErrorText(message) {
  const text = String(message || '').toLowerCase();
  return APP_ERRORS.find(([needle]) => text.includes(needle))?.[1] || DEFAULT_ERROR;
}

// Resolves to { file } or { error }; it never rejects.
async function takeGlassesPhoto() {
  try {
    const res = await captureGlassesPhoto();
    const blob = res?.status === 'ok' ? base64ToBlob(res.dataBase64, 'image/jpeg') : null;
    if (!blob) return { error: glassesErrorText(res?.message) };
    const now = Date.now();
    return { file: new File([blob], `glasses-${now}.jpg`, { type: 'image/jpeg', lastModified: now }) };
  } catch {
    return { error: DEFAULT_ERROR };
  }
}

function useGlassesLink(onShortPress) {
  const [connected, setConnected] = useState(false);
  const pressRef = useRef(onShortPress);
  useEffect(() => { pressRef.current = onShortPress; }, [onShortPress]);
  useEffect(() => {
    let alive = true;
    let unsubscribe = null;
    const onEvent = (ev) => {
      if (ev.event === 'deviceState') setConnected(Boolean(ev.connected));
      if (ev.event === 'captureButton' && ev.press === 'shortPress' && !ev.handledByApp) pressRef.current();
    };
    (async () => {
      if (!(await checkGlassesCapability()) || !alive) return;
      unsubscribe = subscribeGlassesEvents(onEvent);
      setGlassesPhotoWindow(true);
      const status = await getGlassesStatus();
      if (alive && status?.status === 'ok') setConnected(Boolean(status.connected));
    })();
    return () => {
      alive = false;
      if (!unsubscribe) return;
      unsubscribe();
      setGlassesPhotoWindow(false);
    };
  }, []);
  return connected;
}

/**
 * `blocked` = the window cannot take a photo now (same conditions as Add Photos).
 * `onPhoto(file)` returns false when the window refused the photo.
 */
export default function useGlassesServicePhoto({ serviceId, blocked, onStart, onPhoto, onError }) {
  // The visit a running capture belongs to, or null. The camera stays busy
  // until the app answers, even after the window moves to another visit.
  const [captureVisit, setCaptureVisit] = useState(null);
  const busyRef = useRef(false);
  const visitEpoch = useRef(0);
  const latest = useRef(null);
  useEffect(() => { latest.current = { blocked, onStart, onPhoto, onError }; });
  // A close or a visit change drops any photo that is still on its way.
  useEffect(() => () => { visitEpoch.current += 1; }, [serviceId]);

  const take = useCallback(async () => {
    if (busyRef.current || latest.current.blocked) return;
    busyRef.current = true;
    const epoch = visitEpoch.current;
    setCaptureVisit(serviceId);
    latest.current.onStart();
    const { file, error } = await takeGlassesPhoto();
    busyRef.current = false;
    setCaptureVisit(null);
    if (epoch !== visitEpoch.current) return;
    if (error) latest.current.onError(error);
    else if (latest.current.blocked || !latest.current.onPhoto(file)) latest.current.onError(NOT_SAVED_MESSAGE);
  }, [serviceId]);

  const connected = useGlassesLink(take);
  return {
    connected,
    take,
    cameraBusy: captureVisit !== null,
    capturing: captureVisit !== null && captureVisit === serviceId,
  };
}
