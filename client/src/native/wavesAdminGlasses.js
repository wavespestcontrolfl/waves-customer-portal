/**
 * Native bridge between Waves Admin web pages and ios/WavesPay GlassesBridge.
 * Safe no-op outside the Waves Admin iOS app.
 */
const CAPABILITIES_EVENT = 'wavesadmin:capabilities';
const GLASSES_EVENT = 'wavesadmin:glasses';
let nextReqSeq = 1;

function nativeHandler() {
  if (typeof window === 'undefined') return null;
  const h = window.webkit?.messageHandlers?.wavesAdmin;
  return h && typeof h.postMessage === 'function' ? h : null;
}

export const isGlassesBridgeAvailable = () => Boolean(nativeHandler());

function requestNative(eventName, payload, timeoutMs = 20000) {
  const handler = nativeHandler();
  if (!handler) return Promise.resolve({ status: 'unavailable', message: 'Waves Admin iOS app is required for Meta glasses.' });
  const requestId = `wv-g-${Date.now()}-${nextReqSeq++}`;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (detail) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      window.removeEventListener(eventName, onEvent);
      resolve(detail);
    };
    const onEvent = (ev) => {
      if (ev?.detail?.requestId === requestId) finish(ev.detail);
    };
    window.addEventListener(eventName, onEvent);
    timer = setTimeout(() => finish({ status: 'failed', message: 'Timed out waiting for Waves Admin glasses bridge.' }), timeoutMs);
    try {
      handler.postMessage({ ...payload, requestId });
    } catch (err) {
      finish({ status: 'failed', message: err?.message || 'Could not reach Waves Admin glasses bridge.' });
    }
  });
}

export async function checkGlassesCapability() {
  if (!nativeHandler()) return false;
  const res = await requestNative(CAPABILITIES_EVENT, { type: 'capabilities' }, 5000);
  return Array.isArray(res?.capabilities) && res.capabilities.includes('glasses');
}

export const getGlassesStatus = () => requestNative(GLASSES_EVENT, { type: 'glassesStatus' }, 6000);
export const pairGlasses = () => requestNative(GLASSES_EVENT, { type: 'glassesPair' }, 30000);
export const speakOnGlasses = (text) => requestNative(GLASSES_EVENT, { type: 'glassesSpeak', text: String(text || '') }, 6000);
export const stopGlassesSpeech = () => requestNative(GLASSES_EVENT, { type: 'glassesStopSpeaking' }, 4000);
export const stopGlassesClip = () => requestNative(GLASSES_EVENT, { type: 'glassesStopClip' }, 25000);
export const setGlassesInCase = (inCase) => requestNative(GLASSES_EVENT, { type: 'glassesSetInCase', inCase: Boolean(inCase) }, 5000);
export const setGlassesActiveStop = ({ stopId = null, stopLabel = null } = {}) => requestNative(GLASSES_EVENT, { type: 'glassesSetActiveStop', stopId, stopLabel }, 5000);
export const clearGlassesLastSeen = () => requestNative(GLASSES_EVENT, { type: 'glassesClearLastSeen' }, 5000);

export function captureGlassesPhoto() {
  return requestNative(GLASSES_EVENT, { type: 'glassesCapturePhoto' }, 65000);
}

export function startGlassesClip({ maxSeconds = 15, resolution = 'standard', backgroundSafeHEVC = false } = {}) {
  return requestNative(GLASSES_EVENT, {
    type: 'glassesStartClip',
    maxSeconds,
    resolution,
    backgroundSafeHEVC: Boolean(backgroundSafeHEVC),
  }, 65000);
}

export function subscribeGlassesEvents(listener) {
  if (typeof window === 'undefined' || typeof listener !== 'function') return () => {};
  const onEvent = (ev) => {
    if (ev?.detail && !ev.detail.requestId) listener(ev.detail);
  };
  window.addEventListener(GLASSES_EVENT, onEvent);
  return () => window.removeEventListener(GLASSES_EVENT, onEvent);
}
